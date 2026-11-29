// Timers are an event source like any other: each one publishes `timer/<id>` and rules
// decide what happens. Nothing here wakes an agent by itself.
import { z } from "zod";
import type { EventBus } from "./bus.ts";
import { parseCron } from "./cron.ts";
import { type Clock, systemClock } from "./rules.ts";

export const TimerSchema = z
  .object({
    /** Publishes `timer/<id>`. */
    id: z.string().regex(/^[a-z0-9][a-z0-9._-]*$/),
    enabled: z.boolean().default(true),
    /** Fixed interval, at least a minute so a typo cannot spin the bus. */
    everyMs: z.number().int().min(60_000).optional(),
    /** Five-field cron in the daemon's local time, e.g. "0 9 * * 1-5". */
    cron: z.string().optional(),
  })
  .refine((timer) => (timer.everyMs === undefined) !== (timer.cron === undefined), {
    message: "A timer needs exactly one of everyMs or cron",
  })
  .refine((timer) => timer.cron === undefined || isValidCron(timer.cron), {
    message: "Invalid cron expression",
  });

export type Timer = z.output<typeof TimerSchema>;

function isValidCron(expression: string): boolean {
  try {
    parseCron(expression);
    return true;
  } catch {
    return false;
  }
}

const MINUTE_MS = 60_000;
/** setTimeout's 32-bit cap; a longer delay would fire after 1 ms. */
const MAX_TIMER_MS = 2_147_483_647;

// shortcut: no catch-up; a cron minute missed while the daemon was down does not fire later.
// Persist the last fire per timer if missed runs start to matter.
export class TimerSource {
  private handles: unknown[] = [];
  /** Bumped by dispose(): a tick already running (a subscriber reloaded mid-fire) must not re-arm. */
  private generation = 0;

  private readonly bus: EventBus;
  private readonly clock: Clock;

  constructor(bus: EventBus, clock: Clock = systemClock) {
    this.bus = bus;
    this.clock = clock;
  }

  load(timers: readonly Timer[]): void {
    this.dispose();
    for (const timer of timers) {
      if (!timer.enabled) continue;
      if (timer.everyMs !== undefined) this.every(timer.id, timer.everyMs);
      else if (timer.cron !== undefined) this.cron(timer.id, parseCron(timer.cron));
    }
  }

  dispose(): void {
    this.generation += 1;
    for (const handle of this.handles) this.clock.clearTimeout(handle);
    this.handles = [];
  }

  private fire(id: string): void {
    this.bus.publish({
      topic: `timer/${id}`,
      source: "timer",
      payload: { id, firedAt: new Date(this.clock.now()).toISOString() },
    });
  }

  /** Waits `ms` in chunks under the 32-bit cap. */
  private schedule(slot: number, ms: number, run: () => void, gen = this.generation): void {
    if (gen !== this.generation) return;
    const chunk = Math.min(ms, MAX_TIMER_MS);
    this.handles[slot] = this.clock.setTimeout(() => (ms > chunk ? this.schedule(slot, ms - chunk, run, gen) : run()), chunk);
  }

  private every(id: string, everyMs: number): void {
    const slot = this.handles.length;
    const gen = this.generation;
    const tick = () => {
      this.fire(id);
      this.schedule(slot, everyMs, tick, gen);
    };
    this.schedule(slot, everyMs, tick, gen);
  }

  private cron(id: string, matches: (date: Date) => boolean): void {
    const slot = this.handles.length;
    const gen = this.generation;
    // Wake at each minute boundary; a fixed interval would drift off it.
    const untilNextMinute = () => MINUTE_MS - (this.clock.now() % MINUTE_MS);
    // A wake-up a millisecond early lands in the previous minute; never fire one minute twice.
    let lastMinute = -1;
    const tick = () => {
      const now = this.clock.now();
      const minute = Math.floor(now / MINUTE_MS);
      if (minute !== lastMinute && matches(new Date(now))) {
        lastMinute = minute;
        this.fire(id);
      }
      this.schedule(slot, untilNextMinute(), tick, gen);
    };
    this.schedule(slot, untilNextMinute(), tick, gen);
  }
}
