// A small in-process event bus: topics with MQTT wildcards, a recent-event
// ring, and shared state whose changes are events too. It knows nothing about agents.
import { randomUUID } from "node:crypto";
import { topicMatches } from "./topic.ts";

/** Any JSON-serializable value. */
export type JsonValue =
  | string
  | number
  | boolean
  | null
  | JsonValue[]
  | { [key: string]: JsonValue };

/**
 * Who stands behind an event, set by whoever publishes it (never read from the payload):
 * `internal` the daemon and its plugins, `owner` the person (API, their schedules), `agent` an
 * agent through a tool, `external` an outside source (webhooks). Rules' events inherit their cause's.
 */
export type EventTrust = "internal" | "owner" | "agent" | "external";

/** One event on the bus, as listeners, the event log and the HTTP stream see it. */
export interface BusEvent {
  /** Random UUID. */
  id: string;
  /** Slash-separated, no wildcards. */
  topic: string;
  /** Who published it: `host`, a plugin module, `agent:<id>`, `rule:<id>`, `source:<key>`, `state`. */
  source: string;
  trust: EventTrust;
  /** Epoch milliseconds. */
  timestamp: number;
  /** `null` when the publisher gave none. */
  payload: JsonValue;
  /** The event that led to this one, when known. */
  causationId?: string;
  /** How many rule or agent steps separate this event from an outside cause. */
  hop: number;
  /** Ids of the rules whose actions led here, oldest first. A rule never fires on its own chain. */
  chain?: string[];
}

/** What `publish` takes; the bus adds `id` and `timestamp`. */
export interface PublishInput {
  /** Slash-separated, no wildcards. */
  topic: string;
  /** See `BusEvent.source`; plugins use their name. */
  source: string;
  /** Default `internal`. */
  trust?: EventTrust;
  payload?: JsonValue;
  /** Copy `id`, `hop + 1` and `chain` from the event you react to, so rules see the cause. */
  causationId?: string;
  hop?: number;
  chain?: string[];
}

/** An async listener's rejection is logged like a throw. */
export type BusListener = (event: BusEvent) => void;

export interface StateStore {
  load(): Record<string, JsonValue>;
  save(state: Record<string, JsonValue>): void;
}

const RECENT_LIMIT = 500;
/** Events one drain delivers before it gives up: a listener loop publishing forever must not hang the daemon. */
const MAX_DRAIN_EVENTS = 10_000;
const MAX_STATE_KEYS = 1_000;
const MAX_STATE_BYTES = 256 * 1024;

export class EventBus {
  private readonly listeners = new Set<{ pattern: string; listener: BusListener }>();
  private readonly recentEvents: BusEvent[] = [];
  private readonly state: Map<string, JsonValue>;
  private readonly pending: BusEvent[] = [];
  private dispatching = false;

  private readonly stateStore: StateStore;
  private readonly now: () => number;

  constructor(stateStore: StateStore, now: () => number = Date.now) {
    this.stateStore = stateStore;
    this.now = now;
    this.state = new Map(Object.entries(stateStore.load()));
  }

  publish(input: PublishInput): BusEvent {
    const event: BusEvent = {
      id: randomUUID(),
      topic: input.topic,
      source: input.source,
      trust: input.trust ?? "internal",
      timestamp: this.now(),
      payload: input.payload ?? null,
      ...(input.causationId ? { causationId: input.causationId } : {}),
      hop: input.hop ?? 0,
      ...(input.chain?.length ? { chain: input.chain } : {}),
    };
    this.recentEvents.push(event);
    if (this.recentEvents.length > RECENT_LIMIT) this.recentEvents.shift();
    // An event published by a listener waits until the current one reached every listener, so
    // everyone sees causes before effects.
    this.pending.push(event);
    if (!this.dispatching) this.drain();
    return event;
  }

  private drain(): void {
    this.dispatching = true;
    try {
      let delivered = 0;
      for (let head = 0; head < this.pending.length; head += 1) {
        const event = this.pending[head]!;
        if (++delivered > MAX_DRAIN_EVENTS) {
          console.error(`[bus] over ${MAX_DRAIN_EVENTS} events in one drain; dropping ${this.pending.length - head} (a publish loop?)`);
          break;
        }
        // A snapshot: a listener added while dispatching starts with the next event.
        for (const { pattern, listener } of Array.from(this.listeners)) {
          if (!topicMatches(pattern, event.topic)) continue;
          const failed = (error: unknown) => console.error(`[bus] listener for ${pattern} failed`, error);
          try {
            const result = listener(event) as unknown as PromiseLike<void> | undefined;
            if (typeof result?.then === "function") result.then(undefined, failed);
          } catch (error) {
            // One broken listener must not stop delivery to the others.
            failed(error);
          }
        }
      }
      this.pending.length = 0;
    } finally {
      this.dispatching = false;
    }
  }

  subscribe(pattern: string, listener: BusListener): () => void {
    const entry = { pattern, listener };
    this.listeners.add(entry);
    return () => this.listeners.delete(entry);
  }

  recent(pattern = "#", limit = 50): BusEvent[] {
    const cap = Math.floor(limit);
    if (!Number.isFinite(limit) || cap <= 0) return [];
    return this.recentEvents.filter((event) => topicMatches(pattern, event.topic)).slice(-cap);
  }

  /** A copy: changing it does not change the stored value. */
  getState(key: string): JsonValue | undefined {
    this.checkKey(key);
    const value = this.state.get(key);
    return value === undefined ? undefined : structuredClone(value);
  }

  /** The key becomes the topic `state/<key>`, so a wildcard in it would publish a pattern. */
  private checkKey(key: string): void {
    if (!key || /[+#]/.test(key)) throw new Error(`Invalid state key ${JSON.stringify(key)}`);
  }

  /**
   * Sets (or with `undefined`, deletes) a key and publishes `state/<key>` when it changed. The
   * event carries the cause's ancestry and trust (`internal` without one).
   */
  setState(
    key: string,
    value: JsonValue | undefined,
    cause?: Partial<Pick<BusEvent, "id" | "hop" | "chain" | "trust">>,
  ): void {
    this.checkKey(key);
    const previous = this.state.get(key);
    const text = JSON.stringify(value);
    if (JSON.stringify(previous) === text) return;
    const stored = value === undefined ? undefined : structuredClone(value);
    if (stored !== undefined) {
      if (Buffer.byteLength(text) > MAX_STATE_BYTES) throw new Error(`State value for ${key} exceeds ${MAX_STATE_BYTES} bytes`);
      if (previous === undefined && this.state.size >= MAX_STATE_KEYS) throw new Error(`State holds at most ${MAX_STATE_KEYS} keys`);
    }
    // Persist BEFORE mutating in-memory state so a disk failure leaves memory and disk consistent.
    const nextState = Object.fromEntries(this.state);
    if (stored === undefined) delete nextState[key];
    else nextState[key] = stored;
    this.stateStore.save(nextState);
    if (stored === undefined) this.state.delete(key);
    else this.state.set(key, stored);
    this.publish({
      topic: `state/${key}`,
      source: "state",
      payload: { key, value: stored ?? null, previous: previous ?? null },
      trust: cause?.trust ?? "internal",
      ...(cause ? { causationId: cause.id, hop: cause.hop, chain: cause.chain } : {}),
    });
  }
}
