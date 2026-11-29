import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { EventBus } from "./bus.ts";
import { type RouteRegistrar, type RouteRequest, type RouteResponse, SourceHost, type SourceType } from "./sources.ts";

const dirs: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function harness() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "sources-"));
  dirs.push(dir);
  const routes = new Map<string, (request: RouteRequest) => RouteResponse | Promise<RouteResponse>>();
  const http: RouteRegistrar = {
    route(method, pathname, handler) {
      routes.set(`${method} ${pathname}`, handler);
      return () => routes.delete(`${method} ${pathname}`);
    },
  };
  const bus = new EventBus({ load: () => ({}), save: () => {} });
  const host = new SourceHost(bus, http, dir);
  const seen: Array<{ topic: string; payload: unknown }> = [];
  bus.subscribe("#", (event) => void seen.push({ topic: event.topic, payload: event.payload }));
  async function post(name: string, body: string, headers: Record<string, string> = {}) {
    const handler = routes.get(`POST /hook/${name}`)!;
    return (await handler({ method: "POST", path: `/hook/${name}`, headers, query: new URLSearchParams(), body })) as {
      status: number;
    };
  }
  return { dir, host, routes, seen, post };
}

const SECRET = "0123456789abcdef";

describe("webhook source", () => {
  it("refuses an oversized body before checking its signature", async () => {
    const { host, post } = harness();
    await host.start({ name: "gh", type: "webhook", enabled: true, options: { hmac: { header: "x-sig", secret: SECRET } } });
    // A bad signature on a huge body: 413, so no HMAC was run over it.
    expect((await post("gh", "x".repeat(64 * 1024 + 1), { "x-sig": "nope" })).status).toBe(413);
    const body = "{}";
    const sig = createHmac("sha256", SECRET).update(body).digest("hex");
    expect((await post("gh", body, { "x-sig": sig })).status).toBe(202);
  });

  it("reads the x-hook-secret from secretEnv and holds env secrets to 16 characters", async () => {
    const { host, seen, post } = harness();
    vi.stubEnv("TEST_HOOK_SECRET", SECRET);
    vi.stubEnv("TEST_SHORT_SECRET", "short");
    await host.start({ name: "a", type: "webhook", enabled: true, options: { secretEnv: "TEST_HOOK_SECRET" } });
    expect((await post("a", "{}", { "x-hook-secret": "wrong-wrong-wrong" })).status).toBe(401);
    expect((await post("a", "{}", { "x-hook-secret": SECRET })).status).toBe(202);
    await host.start({ name: "b", type: "webhook", enabled: true, options: { secretEnv: "TEST_SHORT_SECRET" } });
    await host.start({ name: "c", type: "webhook", enabled: true, options: { hmac: { header: "x-sig", secretEnv: "TEST_SHORT_SECRET" } } });
    await host.start({ name: "d", type: "webhook", enabled: true, options: { secretEnv: "TEST_UNSET_SECRET_XYZ" } });
    const failed = seen.filter((event) => event.topic === "source/failed").map((event) => event.payload as { key: string; message: string });
    expect(failed.map((f) => f.key)).toEqual(["webhook/b", "webhook/c", "webhook/d"]);
    expect(failed[0]!.message).toContain("16 characters");
    expect(failed[2]!.message).toContain("not set");
  });
});

describe("SourceHost", () => {
  const counting = (name: string, stops: string[], fail = false): SourceType => ({
    type: name,
    summary: "t",
    options: z.object({}),
    start: (api) => ({
      stop() {
        stops.push(`${name}/${api.name}`);
        if (fail) throw new Error("stop failed");
      },
    }),
  });

  it("loads sources.json entry by entry, so one bad entry does not stop the rest", async () => {
    const { dir, host, seen } = harness();
    host.registerType(counting("feed", []));
    writeFileSync(
      path.join(dir, "sources.json"),
      JSON.stringify({ sources: [{ name: "Bad Name!", type: "feed" }, null, { name: "ok", type: "feed" }, { name: "off", type: "feed", enabled: false }] }),
    );
    await host.loadFile();
    expect(seen.filter((e) => e.topic === "source/started").map((e) => e.payload)).toEqual([{ key: "feed/ok" }]);
    expect(seen.filter((e) => e.topic === "source/failed")).toHaveLength(2);
  });

  it("reports a broken sources.json instead of throwing", async () => {
    const { dir, host, seen } = harness();
    writeFileSync(path.join(dir, "sources.json"), "{ nope");
    await expect(host.loadFile()).resolves.toBeUndefined();
    expect(seen.map((e) => e.topic)).toEqual(["source/failed"]);
  });

  it("start() returns an idempotent stop handle for that source", async () => {
    const { host } = harness();
    const stops: string[] = [];
    host.registerType(counting("feed", stops));
    const stop = await host.start({ name: "one", type: "feed", enabled: true, options: {} });
    stop();
    stop();
    expect(stops).toEqual(["feed/one"]);
    // Stopped sources can start again; stop() of the host does not stop it twice.
    await host.start({ name: "one", type: "feed", enabled: true, options: {} });
    host.stop();
    stop();
    expect(stops).toEqual(["feed/one", "feed/one"]);
    // A failed start hands back a no-op.
    expect(await host.start({ name: "x", type: "missing", enabled: true, options: {} })).toBeTypeOf("function");
  });

  it("stops every source even when one stop throws", async () => {
    const { host } = harness();
    const stops: string[] = [];
    host.registerType(counting("bad", stops, true));
    host.registerType(counting("good", stops));
    await host.start({ name: "a", type: "bad", enabled: true, options: {} });
    await host.start({ name: "b", type: "good", enabled: true, options: {} });
    expect(() => host.stop()).not.toThrow();
    expect(stops).toEqual(["bad/a", "good/b"]);
  });
});
