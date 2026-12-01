// Shared async/timer primitives: keyed serialization, leak-free abortable sleep, and 32-bit-safe timers.
// Zero external dependencies.

/** Node/Bun `setTimeout` maximum delay (2^31 - 1 ms, ~24.8 days); larger values wrap to 1ms. */
export const MAX_TIMER_MS = 2_147_483_647;

/**
 * Serializes async work per key in FIFO order, automatically pruning idle keys.
 * A rejection in one task never blocks subsequent tasks for the same key.
 */
export class KeyedMutex {
  private readonly tails = new Map<string, Promise<unknown>>();

  /** Runs `task` after all previously queued tasks for `key` have settled. */
  run<T>(key: string, task: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(key) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(task);
    const tail = next.catch(() => undefined);
    this.tails.set(key, tail);
    void tail.then(() => {
      if (this.tails.get(key) === tail) this.tails.delete(key);
    });
    return next;
  }

  /** Whether `key` currently has a running or queued task. */
  has(key: string): boolean {
    return this.tails.has(key);
  }
}

/**
 * Waits `ms` milliseconds (clamped under `MAX_TIMER_MS`) or resolves early if `signal` aborts.
 * Always removes the abort listener on timer completion so long-lived signals never leak listeners.
 */
export function sleep(ms: number, signal?: AbortSignal, options?: { unref?: boolean }): Promise<void> {
  if (signal?.aborted || ms <= 0) return Promise.resolve();
  const wait = Math.min(ms, MAX_TIMER_MS);
  return new Promise<void>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, wait);
    if (options?.unref) timer.unref?.();
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export interface TimerClock {
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

/**
 * Schedules `run` after `ms` milliseconds, chunking delays longer than `MAX_TIMER_MS`.
 * Returns a disposer that cancels any pending chunk.
 */
export function scheduleLongTimeout(
  run: () => void,
  ms: number,
  clock?: TimerClock,
  options?: { unref?: boolean },
): () => void {
  let cancelled = false;
  let handle: unknown;
  const arm = (remaining: number) => {
    if (cancelled) return;
    const delay = Math.min(Math.max(0, remaining), MAX_TIMER_MS);
    const fire = () => {
      if (cancelled) return;
      if (remaining > delay) arm(remaining - delay);
      else run();
    };
    if (clock) {
      handle = clock.setTimeout(fire, delay);
    } else {
      const t = setTimeout(fire, delay);
      if (options?.unref) t.unref?.();
      handle = t;
    }
  };
  arm(ms);
  return () => {
    if (cancelled) return;
    cancelled = true;
    if (handle !== undefined) {
      if (clock) clock.clearTimeout(handle);
      else clearTimeout(handle as ReturnType<typeof setTimeout>);
    }
  };
}
