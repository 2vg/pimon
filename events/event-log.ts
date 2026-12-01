// Every bus event appended to a JSONL file per day, kept for `retentionDays`. The bus's own ring
// holds only recent events in memory; this is the record to audit and
// replay from. Behind a small interface so it can move to SQLite later.
import { appendFileSync, closeSync, existsSync, fstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, rmSync } from "node:fs";
import path from "node:path";
import type { BusEvent, EventBus } from "./bus.ts";
import { topicMatches } from "./topic.ts";

export interface EventQuery {
  /** MQTT-style pattern, e.g. `schedule/#`. */
  topic?: string;
  /** Epoch ms; events at or after it. */
  since?: number;
  limit?: number;
}

const DAY = 24 * 60 * 60 * 1000;
const DAY_FILE = /^\d{4}-\d{2}-\d{2}\.jsonl$/;
/** How often a long-running daemon drops day files past the retention. */
const PRUNE_INTERVAL_MS = 60 * 60 * 1000;

export class EventLog {
  private readonly unsubscribe: () => void;
  private readonly pruneTimer: ReturnType<typeof setInterval>;

  private readonly dir: string;
  private readonly retentionDays: number;
  private readonly now: () => number;

  constructor(dir: string, bus: EventBus, retentionDays = 30, now: () => number = Date.now) {
    this.dir = dir;
    this.retentionDays = retentionDays;
    this.now = now;
    mkdirSync(dir, { recursive: true });
    this.endTornLine();
    this.prune();
    this.unsubscribe = bus.subscribe("#", (event) => this.append(event));
    this.pruneTimer = setInterval(() => {
      try {
        this.prune();
      } catch (error) {
        console.error("[events] could not prune the event log:", error);
      }
    }, PRUNE_INTERVAL_MS);
    this.pruneTimer.unref?.();
  }

  private fileFor(timestamp: number): string {
    return path.join(this.dir, `${new Date(timestamp).toISOString().slice(0, 10)}.jsonl`);
  }

  private append(event: BusEvent): void {
    try {
      appendFileSync(this.fileFor(event.timestamp), `${JSON.stringify(event)}\n`);
    } catch (error) {
      console.error("[events] could not append to the event log:", error);
    }
  }

  /**
   * A crash mid-append can leave today's file without its final newline; the next event would then
   * be glued to the torn line and lost with it. End that line first.
   */
  private endTornLine(): void {
    // The newest day file is the one the next append may land in. Not `fileFor(now)`: appends follow
    // each event's own (bus clock) timestamp, which need not be this log's clock.
    const newest = this.dayFiles().at(-1);
    if (!newest) return;
    const file = path.join(this.dir, newest);
    let fd: number;
    try {
      fd = openSync(file, "r");
    } catch {
      return;
    }
    let needsNewline = false;
    try {
      const size = fstatSync(fd).size;
      const last = Buffer.alloc(1);
      if (size > 0 && readSync(fd, last, 0, 1, size - 1) === 1 && last[0] !== 0x0a) needsNewline = true;
    } catch (error) {
      console.error("[events] could not inspect event log tail:", error);
    } finally {
      closeSync(fd);
    }
    if (needsNewline) {
      try {
        appendFileSync(file, "\n");
      } catch (error) {
        console.error("[events] could not end a torn event log line:", error);
      }
    }
  }

  /** Removes day files older than the retention; returns how many went. */
  prune(): number {
    const cutoff = new Date(this.now() - this.retentionDays * DAY).toISOString().slice(0, 10);
    let removed = 0;
    for (const name of readdirSync(this.dir)) {
      if (DAY_FILE.test(name) && name.slice(0, 10) < cutoff) {
        rmSync(path.join(this.dir, name), { force: true });
        removed += 1;
      }
    }
    return removed;
  }

  /** Matching events, oldest first, at most `limit` (the newest ones). Reads newest first and stops once it has them. */
  query({ topic, since = 0, limit = 200 }: EventQuery = {}): BusEvent[] {
    if (!Number.isFinite(limit) || limit <= 0) return [];
    const safeSince = Number.isFinite(since) && since >= 0 && !Number.isNaN(new Date(since).getTime()) ? since : 0;
    const sinceDay = new Date(safeSince).toISOString().slice(0, 10);
    const out: BusEvent[] = [];
    for (const name of this.dayFiles().reverse()) {
      if (name.slice(0, 10) < sinceDay) break;
      const events = this.readDay(name);
      for (let index = events.length - 1; index >= 0; index -= 1) {
        const event = events[index]!;
        if (event.timestamp < safeSince) continue;
        if (topic && !topicMatches(topic, event.topic)) continue;
        out.push(event);
        if (out.length >= limit) return out.reverse();
      }
    }
    return out.reverse();
  }

  /**
   * The matching events logged after the event `id` (an SSE `Last-Event-ID`), oldest first, at most
   * `limit` (the newest ones; `truncated` says older ones were left out). Only the last `days` day
   * files are searched, newest first; null when `id` is not among them (or `limit`/`days` allow no search).
   */
  sinceId(
    id: string,
    { topic, limit = 1000, days = 7 }: { topic?: string; limit?: number; days?: number } = {},
  ): { events: BusEvent[]; truncated: boolean } | null {
    if (!Number.isFinite(days) || days <= 0 || !Number.isFinite(limit) || limit <= 0) return null;
    const dayCap = Math.max(1, Math.ceil(days));
    const eventCap = Math.max(1, Math.ceil(limit));
    let later: BusEvent[] = [];
    let truncated = false;
    for (const name of this.dayFiles().slice(-dayCap).reverse()) {
      const events = this.readDay(name);
      const at = events.findIndex((event) => event.id === id);
      const tail = (at >= 0 ? events.slice(at + 1) : events).filter((event) => !topic || topicMatches(topic, event.topic));
      const merged = [...tail, ...later];
      if (merged.length > eventCap) truncated = true;
      later = merged.slice(-eventCap);
      if (at >= 0) return { events: later, truncated };
    }
    return null;
  }

  private dayFiles(): string[] {
    return readdirSync(this.dir).filter((name) => DAY_FILE.test(name)).sort();
  }

  private readDay(name: string): BusEvent[] {
    const file = path.join(this.dir, name);
    if (!existsSync(file)) return [];
    const out: BusEvent[] = [];
    for (const line of readFileSync(file, "utf8").split("\n")) {
      if (!line) continue;
      let event: BusEvent;
      try {
        event = JSON.parse(line) as BusEvent;
      } catch {
        // A line torn by a crash mid-append; the rest of the log is still good.
        continue;
      }
      if (typeof event?.id !== "string" || typeof event.timestamp !== "number" || typeof event.topic !== "string") continue;
      out.push(event);
    }
    return out;
  }

  close(): void {
    clearInterval(this.pruneTimer);
    this.unsubscribe();
  }
}
