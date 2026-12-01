// Turn-slot semaphore and per-agent permission-wait slot suspension tracking.
// Prevents slot leaks and deadlocks when multiple tool calls wait on approval in parallel.

/** A counting semaphore; waiters are served in FIFO order. */
export class Semaphore {
  private free: number;
  private readonly waiters: Array<() => void> = [];

  constructor(size: number) {
    this.free = size;
  }

  /** Resolves true once a slot is held, or false if `signal` aborts first (no slot taken). */
  acquire(signal?: AbortSignal): Promise<boolean> {
    if (signal?.aborted) return Promise.resolve(false);
    if (this.free > 0) {
      this.free -= 1;
      return Promise.resolve(true);
    }
    return new Promise((resolve) => {
      const grant = () => {
        signal?.removeEventListener("abort", onAbort);
        resolve(true);
      };
      const onAbort = () => {
        const at = this.waiters.indexOf(grant);
        if (at >= 0) this.waiters.splice(at, 1);
        resolve(false);
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.waiters.push(grant);
    });
  }

  release(): void {
    const next = this.waiters.shift();
    if (next) next();
    else this.free += 1;
  }
}

/**
 * Coordinates turn-slot ownership per agent on top of an optional `Semaphore`.
 * Tracks concurrent permission waits per agent so a slot is released once when the first tool
 * blocks on approval and re-acquired only when ALL pending approvals for that agent settle.
 */
export class TurnSlotTracker {
  readonly semaphore: Semaphore | null;
  /** Agents currently holding a turn slot. */
  private readonly holding = new Set<string>();
  /** Number of concurrent permission waits that suspended this agent's slot. */
  private readonly suspendedWaits = new Map<string, number>();

  constructor(maxRunningTurns?: number) {
    this.semaphore = maxRunningTurns ? new Semaphore(maxRunningTurns) : null;
  }

  get enabled(): boolean {
    return this.semaphore !== null;
  }

  get inUse(): number {
    return this.holding.size;
  }

  has(agentId: string): boolean {
    return this.holding.has(agentId);
  }

  /** Marks an already-acquired semaphore permit as owned by `agentId`. Releases excess if already held. */
  claimAcquired(agentId: string): void {
    if (!this.semaphore) return;
    if (this.holding.has(agentId)) {
      // Defensive: never leak a permit if the agent already holds one.
      this.semaphore.release();
      return;
    }
    this.holding.add(agentId);
  }

  /** Releases `agentId`'s slot if currently held and clears any suspension counter. */
  release(agentId: string): boolean {
    this.suspendedWaits.delete(agentId);
    if (!this.holding.delete(agentId)) return false;
    this.semaphore?.release();
    return true;
  }

  /**
   * Called right before a tool blocks on permission approval.
   * Returns `true` if this wait participates in slot suspension (caller must call `resumeAfterPermission`).
   */
  suspendForPermission(agentId: string): boolean {
    if (!this.semaphore) return false;
    const prev = this.suspendedWaits.get(agentId) ?? 0;
    if (prev > 0) {
      this.suspendedWaits.set(agentId, prev + 1);
      return true;
    }
    if (!this.holding.delete(agentId)) return false;
    this.suspendedWaits.set(agentId, 1);
    this.semaphore.release();
    return true;
  }

  /**
   * Called after a permission wait finishes (whether approved, denied, or aborted).
   * Decrements the suspension counter and re-acquires the slot only when no other approvals are
   * still pending for `agentId` (and `isGone()` is false). Returns `false` if stopped while waiting.
   */
  async resumeAfterPermission(
    agentId: string,
    signal: AbortSignal | undefined,
    isGone: () => boolean,
  ): Promise<boolean> {
    if (!this.semaphore) return !isGone();
    const prev = this.suspendedWaits.get(agentId) ?? 0;
    const next = Math.max(0, prev - 1);
    if (next > 0) {
      this.suspendedWaits.set(agentId, next);
      return !isGone();
    }
    this.suspendedWaits.delete(agentId);
    if (isGone()) return false;
    if (!(await this.semaphore.acquire(signal))) return false;
    if (isGone()) {
      this.semaphore.release();
      return false;
    }
    this.claimAcquired(agentId);
    return true;
  }
}
