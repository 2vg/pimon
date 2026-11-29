import { describe, expect, it } from "vitest";
import { Semaphore } from "../../host/pi-agent-host.ts";

describe("Semaphore", () => {
  it("never hands a slot to an already aborted caller, even with one free", async () => {
    const slots = new Semaphore(1);
    const controller = new AbortController();
    controller.abort();
    expect(await slots.acquire(controller.signal)).toBe(false);
    // The slot is still free.
    expect(await slots.acquire()).toBe(true);
  });

  it("drops a waiter aborted while queued, and serves the rest in order", async () => {
    const slots = new Semaphore(1);
    expect(await slots.acquire()).toBe(true);
    const controller = new AbortController();
    const order: string[] = [];
    const aborted = slots.acquire(controller.signal).then((ok) => (order.push(`a:${ok}`), ok));
    const next = slots.acquire().then((ok) => (order.push(`b:${ok}`), ok));
    controller.abort();
    expect(await aborted).toBe(false);
    slots.release();
    expect(await next).toBe(true);
    expect(order).toEqual(["a:false", "b:true"]);
    // b holds the only slot: one more waits until it is released.
    let third = false;
    const pending = slots.acquire().then(() => (third = true));
    await Promise.resolve();
    expect(third).toBe(false);
    slots.release();
    await pending;
    expect(third).toBe(true);
  });
});
