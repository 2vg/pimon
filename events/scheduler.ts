// Schedules: a schedule fires at cron times, every N
// minutes, or once at a set time. Firing publishes `schedule/<id>` (`schedule/<id>@<agent>` for an
// agent's own); a schedule with a task also wakes the agent it belongs to with that task, through
// the same wake path as bus rules, so the bus's chain/hop loop guard covers it.
//
// The rule file's timers (rules.json `timers`) stay as they are; these add per-agent schedules,
// one-shot `at`, a late note, and an optional catch-up.
import { z } from "zod";
import { MAX_TIMER_MS } from "../shared/async.ts";
import { PimonError } from "../shared/errors.ts";
import type { BusEvent, EventBus } from "./bus.ts";
import { isValidCron, parseCron } from "./cron.ts";
import { readJsonFile, writeJsonFile } from "./json-file.ts";

const MINUTE = 60_000;
/** A runaway agent cannot fill the scheduler. */
export const MAX_SCHEDULES_PER_AGENT = 20;
/** How far back a catch-up looks for a missed cron run. */
const CATCH_UP_WINDOW = 7 * 24 * 60 * MINUTE;

export const ScheduleSchema = z
  .object({
    /** Unique per owner; the topic is `schedule/<id>` (`schedule/<id>@<owner>`). */
    id: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,63}$/),
    /** The agent the schedule belongs to and wakes; absent for the person's own schedules. */
    owner: z.string().optional(),
    /** Five-field cron in the daemon's local time. */
    cron: z.string().optional(),
    /** Interval, counted from when the schedule was added. */
    everyMinutes: z.number().int().min(1).optional(),
    /** ISO time; fires once, then the schedule is removed. */
    at: z.string().datetime({ offset: true }).optional(),
    /** Sent to the owner when the schedule fires. Without it the schedule only publishes. */
    task: z.string().min(1).max(4_000).optional(),
    /** Replay one cron run missed while the daemon was down (within a week). */
    catchUp: z.boolean().default(false),
    enabled: z.boolean().default(true),
  })
  .refine((s) => [s.cron, s.everyMinutes, s.at].filter((v) => v !== undefined).length === 1, {
    message: "A schedule needs exactly one of cron, everyMinutes or at",
  })
  .refine((s) => s.cron === undefined || isValidCron(s.cron), { message: "Invalid cron expression" })
  .refine((s) => s.task === undefined || s.owner !== undefined, { message: "Only an agent's schedule can carry a task" });

/** A schedule the caller got wrong (the daemon answers 400). */
export class ScheduleInputError extends PimonError {
  constructor(message: string) {
    super(400, message, "schedule_input_error");
  }
}

/** A schedule after parsing (defaults filled in). */
export type Schedule = z.output<typeof ScheduleSchema>;
export type ScheduleInput = z.input<typeof ScheduleSchema>;

interface State {
  schedules: Schedule[];
  /** Last fire per schedule key, in epoch minutes (cron) or ms (every). */
  last: Record<string, number>;
}

/** Local wall-clock minute key (`YYYY-M-D H:M`) so DST fall-back does not double-fire the repeated hour. */
function localMinuteKey(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()} ${d.getHours()}:${d.getMinutes()}`;
}

export interface Wake {
  (input: { agentId: string; text: string; ruleId: string; cause: BusEvent }): Promise<void>;
}

export class Scheduler {
  private state: State = { schedules: [], last: {} };
  private timer: ReturnType<typeof setInterval> | undefined;
  private atTimer: ReturnType<typeof setTimeout> | undefined;
  private running = false;
  /** The tick in progress; the next one waits for it, so two never interleave. */
  private ticking: Promise<void> = Promise.resolve();
  private readonly crons = new Map<string, (date: Date) => boolean>();
  /** Last local wall-clock minute fired per cron key (guards DST fall-back within a running process). */
  private readonly lastLocalMinute = new Map<string, string>();

  private readonly file: string;
  private readonly bus: EventBus;
  private readonly wake: Wake;
  private readonly now: () => number;

  constructor(file: string, bus: EventBus, wake: Wake, now: () => number = Date.now) {
    this.file = file;
    this.bus = bus;
    this.wake = wake;
    this.now = now;
    const raw = readJsonFile(file) as Partial<State> | undefined;
    if (raw) {
      this.state = {
        schedules: (raw.schedules ?? []).map((s) => ScheduleSchema.parse(s)),
        last: raw.last && typeof raw.last === "object" && !Array.isArray(raw.last) ? raw.last : {},
      };
    }
  }

  static key(schedule: Pick<Schedule, "id" | "owner">): string {
    return schedule.owner ? `${schedule.id}@${schedule.owner}` : schedule.id;
  }

  list(owner?: string): Schedule[] {
    return this.state.schedules.filter((s) => owner === undefined || s.owner === owner);
  }

  add(input: unknown): Schedule {
    const schedule = ScheduleSchema.parse(input);
    const others = this.state.schedules.filter((s) => Scheduler.key(s) !== Scheduler.key(schedule));
    if (schedule.owner && others.filter((s) => s.owner === schedule.owner).length >= MAX_SCHEDULES_PER_AGENT) {
      throw new ScheduleInputError(`An agent can hold at most ${MAX_SCHEDULES_PER_AGENT} schedules; remove one first`);
    }
    if (schedule.at && Date.parse(schedule.at) <= this.now()) throw new ScheduleInputError("`at` is in the past");
    const previous = this.state.schedules.find((s) => Scheduler.key(s) === Scheduler.key(schedule));
    const key = Scheduler.key(schedule);
    this.state.schedules = [...others, schedule];
    // `last` is epoch minutes for cron and ms for intervals: a replaced schedule of another kind starts afresh.
    const sameKind =
      previous !== undefined &&
      Boolean(previous.cron) === Boolean(schedule.cron) &&
      Boolean(previous.everyMinutes) === Boolean(schedule.everyMinutes) &&
      Boolean(previous.at) === Boolean(schedule.at);
    if (previous && !sameKind) {
      delete this.state.last[key];
      this.lastLocalMinute.delete(key);
    }
    // An interval counts from when it was set up.
    if (schedule.everyMinutes) this.state.last[key] = this.now();
    // A catch-up cron counts from now (this minute still due), so a first run missed while the daemon is down still replays.
    // Only when unset: re-adding one that already fired this minute must not fire it again.
    if (schedule.cron && schedule.catchUp) this.state.last[key] ??= Math.floor(this.now() / MINUTE) - 1;
    this.save();
    this.armNextAt();
    return schedule;
  }

  remove(id: string, owner?: string): boolean {
    const key = Scheduler.key({ id, owner });
    const before = this.state.schedules.length;
    this.state.schedules = this.state.schedules.filter((s) => Scheduler.key(s) !== key);
    if (this.state.schedules.length === before) return false;
    delete this.state.last[key];
    this.lastLocalMinute.delete(key);
    this.pruneCronCache();
    this.save();
    this.armNextAt();
    return true;
  }

  /** Drops every schedule an agent owns (it was archived) in a single atomic save. */
  removeOwnedBy(owner: string): number {
    const mine = this.state.schedules.filter((s) => s.owner === owner);
    if (mine.length === 0) return 0;
    const keys = new Set(mine.map((s) => Scheduler.key(s)));
    this.state.schedules = this.state.schedules.filter((s) => s.owner !== owner);
    for (const key of keys) {
      delete this.state.last[key];
      this.lastLocalMinute.delete(key);
    }
    this.pruneCronCache();
    this.save();
    this.armNextAt();
    return mine.length;
  }

  private pruneCronCache(): void {
    const active = new Set(this.state.schedules.map((s) => s.cron).filter((c): c is string => Boolean(c)));
    for (const expr of this.crons.keys()) {
      if (!active.has(expr)) this.crons.delete(expr);
    }
  }

  /** Catch-up first, then a check every 15 seconds (cron has minute resolution). */
  start(intervalMs = 15_000): void {
    clearInterval(this.timer);
    clearTimeout(this.atTimer);
    this.running = true;
    this.catchUp();
    this.tickLogged();
    this.timer = setInterval(() => this.tickLogged(), intervalMs);
    this.timer.unref?.();
    this.armNextAt();
  }

  stop(): void {
    this.running = false;
    clearInterval(this.timer);
    clearTimeout(this.atTimer);
    this.timer = undefined;
    this.atTimer = undefined;
  }

  /** One-shot schedules fire on time, not at the next 15-second check. */
  private armNextAt(): void {
    clearTimeout(this.atTimer);
    this.atTimer = undefined;
    if (!this.running) return;
    const next = Math.min(...this.state.schedules.filter((s) => s.enabled && s.at).map((s) => Date.parse(s.at!)));
    if (!Number.isFinite(next)) return;
    // A timeout cannot exceed about 24 days; one further away is looked at again then.
    const wait = Math.min(Math.max(0, next - this.now()), MAX_TIMER_MS);
    this.atTimer = setTimeout(() => void this.tickLogged().then(() => this.armNextAt()), wait);
    this.atTimer.unref?.();
  }

  private match(expression: string): (date: Date) => boolean {
    let matcher = this.crons.get(expression);
    if (!matcher) this.crons.set(expression, (matcher = parseCron(expression)));
    return matcher;
  }

  /** Runs ahead of the first tick, on the same chain, so the two never interleave. */
  private catchUp(): void {
    const nowMinute = Math.floor(this.now() / MINUTE);
    const due: Array<{ s: Schedule; minute: number }> = [];
    for (const s of this.state.schedules) {
      const key = Scheduler.key(s);
      const last = this.state.last[key];
      if (!s.enabled || !s.cron || !s.catchUp || last === undefined) continue;
      const from = Math.max(last + 1, nowMinute - CATCH_UP_WINDOW / MINUTE);
      // The latest missed run only; the older ones are passed over for good.
      for (let minute = nowMinute - 1; minute >= from; minute -= 1) {
        if (!this.match(s.cron)(new Date(minute * MINUTE))) continue;
        // Recorded as up to the minute before now: no later start replays a run missed before this one.
        this.state.last[key] = nowMinute - 1;
        due.push({ s, minute });
        break;
      }
    }
    if (due.length === 0) return;
    // Saved before anything fires: a crash mid-fire must not replay it on the next start.
    this.save();
    const run = this.ticking.then(async () => {
      for (const { s, minute } of due) {
        await this.fire(s, minute * MINUTE, true);
      }
    });
    this.ticking = run.catch((error) => console.error("[scheduler] catch-up failed:", error));
  }

  /** Timer-driven ticks: a failure is logged, never an unhandled rejection. */
  private tickLogged(): Promise<void> {
    return this.tick().catch((error) => console.error("[scheduler] tick failed:", error));
  }

  /** Fires whatever is due at `now()`, after any tick still running. Public so tests can drive the clock. */
  tick(): Promise<void> {
    const run = this.ticking.then(() => this.tickOnce());
    this.ticking = run.catch(() => {});
    return run;
  }

  private async tickOnce(): Promise<void> {
    const now = this.now();
    const nowMinute = Math.floor(now / MINUTE);
    const wallMinute = localMinuteKey(now);
    let changed = false;
    for (const s of [...this.state.schedules]) {
      if (!s.enabled) continue;
      const key = Scheduler.key(s);
      // Each fire is saved before it runs: a crash mid-fire must not fire it again on restart.
      if (s.cron) {
        const lastMin = this.state.last[key];
        const dueMinute = lastMin === undefined || nowMinute > lastMin;
        if (dueMinute && this.lastLocalMinute.get(key) !== wallMinute && this.match(s.cron)(new Date(now))) {
          this.state.last[key] = nowMinute;
          this.lastLocalMinute.set(key, wallMinute);
          this.save();
          await this.fire(s, now, false);
        }
      } else if (s.everyMinutes) {
        const last = this.state.last[key];
        if (last === undefined) {
          // No start recorded (a hand-edited file): count from now instead of never firing.
          this.state.last[key] = now;
          changed = true;
          continue;
        }
        const period = s.everyMinutes * MINUTE;
        if (now - last >= period) {
          // One that came late fires once; the next keeps the cadence, counted ahead of now.
          this.state.last[key] = last + period * Math.floor((now - last) / period);
          this.save();
          await this.fire(s, last + period, now - (last + period) > MINUTE);
        }
      } else if (s.at) {
        const at = Date.parse(s.at);
        if (now >= at) {
          this.remove(s.id, s.owner);
          await this.fire(s, at, now - at > MINUTE);
        }
      }
    }
    if (changed) this.save();
  }

  private async fire(s: Schedule, scheduled: number, late: boolean): Promise<void> {
    const key = Scheduler.key(s);
    const event = this.bus.publish({
      topic: `schedule/${key}`,
      source: "scheduler",
      // An agent's schedule carries the task it wrote; the person's are theirs.
      trust: s.owner ? "agent" : "owner",
      payload: {
        id: s.id,
        owner: s.owner ?? null,
        scheduled: new Date(scheduled).toISOString(),
        late,
        ...(s.task ? { task: s.task } : {}),
      },
    });
    if (!s.task || !s.owner) return;
    const note = late ? `\n\n(This was due at ${new Date(scheduled).toISOString()} and comes late: the daemon was not running then.)` : "";
    const text = `[Your schedule "${s.id}" fired. You set it up yourself; this is the task you left for now. If there is nothing to do, say so in one line.]\n\n${s.task}${note}`;
    try {
      await this.wake({ agentId: s.owner, text, ruleId: `schedule:${key}`, cause: event });
    } catch (error) {
      this.bus.publish({
        topic: "schedule/failed",
        source: "scheduler",
        // The failure carries the schedule event's trust (agent for an agent's schedule).
        trust: event.trust,
        payload: { key, message: error instanceof Error ? error.message : String(error) },
        causationId: event.id,
      });
    }
  }

  private save(): void {
    writeJsonFile(this.file, this.state);
  }
}
