// Core v0.1 pure pieces: the SSE parser and client streams, local connection settings, the
// settings.json schema, plugin route reservation, PluginManager.enable rollback, peer URL checks,
// and systemd quoting.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { PeerManager } from "../../daemon/peers.ts";
import { pluginRoutePath, PluginManager } from "../../daemon/plugin-loader.ts";
import { parseThinkingLevel, readSettings } from "../../daemon/settings.ts";
import { installService, quoteSystemd, renderService } from "../../cli/service.ts";
import type { ScheduleInput as SchedulerInput } from "../../events/scheduler.ts";
import { parseSseStream, PimonClient, PimonClientError } from "../../sdk/client.ts";
import type { ScheduleInput as SdkScheduleInput } from "../../sdk/plugin.ts";
import { isLoopbackHost, parsePort, readLocalConnection } from "../../sdk/client-node.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function tmp(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "pimon-v01-"));
  dirs.push(dir);
  return dir;
}

function streamOf(text: string): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(text));
      controller.close();
    },
  });
}

async function collect<T>(iterable: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const item of iterable) out.push(item);
  return out;
}

describe("SSE parsing and client streams", () => {
  it("drops a frame cut off before its blank line", async () => {
    const frames = await collect(parseSseStream(streamOf('id: 1\nevent: a\ndata: {"x":1}\n\n: keepalive\n\ndata: {"half"')));
    expect(frames).toEqual([{ id: "1", event: "a", data: '{"x":1}' }]);
  });

  it("reports unparsable frames to onParseError and keeps streaming", async () => {
    const bad: string[] = [];
    const client = new PimonClient({
      baseUrl: "http://x",
      token: "t",
      fetch: async () => new Response(streamOf('data: {"type":"status"}\n\ndata: nope\n\ndata: {"type":"created"}\n\n'), { status: 200 }),
      onParseError: (frame) => bad.push(frame.data),
    });
    const events = await collect(client.agents.stream());
    expect(events.map((e) => e.type)).toEqual(["status", "created"]);
    expect(bad).toEqual(["nope"]);
  });

  it("does not leave a listener on a long-lived caller signal per request", async () => {
    const outer = new AbortController();
    let added = 0;
    let removed = 0;
    const add = outer.signal.addEventListener.bind(outer.signal);
    const remove = outer.signal.removeEventListener.bind(outer.signal);
    outer.signal.addEventListener = ((...args: Parameters<typeof add>) => (added++, add(...args))) as typeof add;
    outer.signal.removeEventListener = ((...args: Parameters<typeof remove>) => (removed++, remove(...args))) as typeof remove;
    const client = new PimonClient({ baseUrl: "http://x", token: "t", fetch: async () => new Response("{}", { status: 200 }) });
    for (let i = 0; i < 3; i += 1) await client.request("GET", "/health", undefined, { signal: outer.signal });
    await expect(
      new PimonClient({ baseUrl: "http://x", token: "t", fetch: async () => new Response('{"error":"nope"}', { status: 404 }) }).request("GET", "/x", undefined, {
        signal: outer.signal,
      }),
    ).rejects.toBeInstanceOf(PimonClientError);
    expect(added).toBe(4);
    expect(removed).toBe(4);
  });

  it("PimonClientError keeps status and body as plain fields", () => {
    const error = new PimonClientError(418, "teapot", { error: "teapot" });
    expect(error).toMatchObject({ status: 418, body: { error: "teapot" }, message: "teapot", name: "PimonClientError" });
    expect(Object.keys(error)).toEqual(expect.arrayContaining(["status", "body"]));
  });
});

describe("local connection settings", () => {
  const saved = { port: process.env.PIMON_PORT, host: process.env.PIMON_HOST };
  afterEach(() => {
    for (const [key, value] of [["PIMON_PORT", saved.port], ["PIMON_HOST", saved.host]] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  it("parses ports strictly and knows loopback hosts", () => {
    expect(parsePort("18720", "p")).toBe(18720);
    expect(parsePort(1, "p")).toBe(1);
    for (const bad of ["", "0", "65536", "80x", "-1", "1.5", " "]) expect(() => parsePort(bad, "PIMON_PORT")).toThrow("Invalid PIMON_PORT");
    expect(["127.0.0.1", "::1", "[::1]", "localhost", "LOCALHOST"].every(isLoopbackHost)).toBe(true);
    expect(["0.0.0.0", "::", "192.168.1.2", "example.com"].some(isLoopbackHost)).toBe(false);
  });

  it("treats empty PIMON_* variables as unset and names a corrupt settings.json", () => {
    const home = tmp();
    writeFileSync(path.join(home, "token"), "tok");
    writeFileSync(path.join(home, "settings.json"), JSON.stringify({ port: 18999 }));
    process.env.PIMON_PORT = "";
    process.env.PIMON_HOST = "";
    expect(readLocalConnection({ home })).toMatchObject({ host: "127.0.0.1", port: 18999, baseUrl: "http://127.0.0.1:18999", token: "tok" });
    process.env.PIMON_PORT = "abc";
    expect(() => readLocalConnection({ home })).toThrow('Invalid PIMON_PORT "abc"');
    delete process.env.PIMON_PORT;
    writeFileSync(path.join(home, "settings.json"), "{ broken");
    expect(() => readLocalConnection({ home })).toThrow(path.join(home, "settings.json"));
  });
});

describe("settings.json", () => {
  it("checks core keys, keeps unknown ones, and names every bad key", () => {
    const home = tmp();
    const file = path.join(home, "settings.json");
    expect(readSettings(file)).toEqual({});
    writeFileSync(file, JSON.stringify({ port: 1234, allowRemote: true, webhookPort: "18721", myPlugin: { x: 1 }, plugins: ["./a.ts"] }));
    expect(readSettings(file)).toMatchObject({ port: 1234, allowRemote: true, webhookPort: "18721", myPlugin: { x: 1 } });
    writeFileSync(file, JSON.stringify({ port: 0, allowRemote: "yes", thinkingLevel: "loud" }));
    expect(() => readSettings(file)).toThrow(/port: .*allowRemote: .*thinkingLevel: /);
    writeFileSync(file, "{");
    expect(() => readSettings(file)).toThrow("is not valid JSON");
    expect(parseThinkingLevel(" high ", "PIMON_THINKING")).toBe("high");
    expect(() => parseThinkingLevel("loud", "PIMON_THINKING")).toThrow("expected one of off, minimal");
  });
});

describe("plugin routes and management", () => {
  it("reserves the daemon's single-segment plugin controls", () => {
    for (const control of ["enable", "disable", "reload", "/reload/"]) expect(() => pluginRoutePath("p", control)).toThrow("reserved");
    expect(pluginRoutePath("p", "/reload/deeper")).toBe("/plugins/p/reload/deeper");
    expect(pluginRoutePath("p", "/status")).toBe("/plugins/p/status");
  });

  it("rolls an entry back to disabled, with the error, when enable fails to start it", async () => {
    const home = tmp();
    writeFileSync(path.join(home, "p.mjs"), `export default { name: "p", apiVersion: 1, start() { return {}; } };\n`);
    writeFileSync(path.join(home, "settings.json"), JSON.stringify({ plugins: [{ module: "./p.mjs", enabled: false }] }));
    const runtime = {
      start: async () => {
        throw new Error("boom");
      },
      has: () => false,
      list: () => [],
      stopOne: async () => false,
      names: () => [],
    };
    const manager = new PluginManager({ home, runtime: runtime as never, baseDir: home });
    await expect(manager.enable("p")).rejects.toThrow("boom");
    expect(manager.list()).toEqual([expect.objectContaining({ name: "p", enabled: false, loaded: false, error: "boom" })]);
  });
});

describe("peers", () => {
  it("accepts only http(s) peer URLs and warns about plain http beyond this machine", () => {
    const lines: string[] = [];
    const manager = new PeerManager({ home: tmp(), localNodeId: "n", host: {} as never, events: {} as never, log: (line) => lines.push(line) });
    for (const url of ["file:///etc/passwd", "ftp://example.com", "javascript:alert(1)"]) {
      expect(() => manager.add({ name: "bad", url, token: "t" })).toThrow("http: or https:");
    }
    // Zod 4 still runs the protocol refinement when `.url()` failed: it must not throw a TypeError.
    for (const url of ["not a url", ""]) {
      expect(() => manager.add({ name: "bad", url, token: "t" })).toThrow(z.ZodError);
    }
    expect(() => manager.add({ name: "bad", url: "http://127.0.0.1:1" })).toThrow(z.ZodError);
    manager.add({ name: "local", url: "http://127.0.0.1:1", token: "t", enabled: false });
    expect(lines).toEqual([]);
    manager.add({ name: "far", url: "http://10.0.0.5:18720", token: "t", enabled: false });
    expect(lines).toEqual([expect.stringContaining("peer far uses plain http")]);
    manager.add({ name: "safe", url: "https://10.0.0.5:18720", token: "t", enabled: false });
    expect(lines).toHaveLength(1);
  });
});

describe("systemd unit", () => {
  it("quotes paths and values (and doubles %)", () => {
    expect(quoteSystemd('C:\\a "b" 100%')).toBe('"C:\\\\a \\"b\\" 100%%"');
    const unit = renderService({ repoRoot: "/opt/my pimon", home: "/home/u/.pimon dir", nodePath: "/usr/bin/node", platform: "linux" } as never);
    if (unit.kind === "systemd") {
      // path.join: the test may render a Linux unit on Windows.
      expect(unit.content).toContain(`ExecStart="/usr/bin/node" --import tsx ${quoteSystemd(path.join("/opt/my pimon", "daemon", "main.ts"))}`);
      expect(unit.content).toContain('Environment="PIMON_HOME=/home/u/.pimon dir"');
      expect(unit.content).toContain("WorkingDirectory=/opt/my pimon\n");
    }
    // Bun runs .ts itself: no tsx loader in any template.
    for (const platform of ["linux", "darwin", "win32"] as const) {
      const bun = renderService({ repoRoot: "/opt/p", home: "/h", nodePath: "/usr/bin/bun", platform, bun: true }).content;
      const node = renderService({ repoRoot: "/opt/p", home: "/h", nodePath: "/usr/bin/node", platform, bun: false }).content;
      expect(bun).not.toContain("tsx");
      expect(node).toContain("tsx");
      expect(bun).toContain("main.ts");
    }
  });

  it("carries --allow-remote, and install refuses a non-loopback host without it", () => {
    const cfg = { repoRoot: "/opt/p", home: "/home/u/.pimon", nodePath: "/usr/bin/node", platform: "linux" as const, host: "0.0.0.0" };
    expect(renderService({ ...cfg, allowRemote: true }).content).toContain("PIMON_ALLOW_REMOTE=1");
    expect(renderService(cfg).content).not.toContain("PIMON_ALLOW_REMOTE");
    // Throws before writing or registering anything.
    expect(() => installService(cfg)).toThrow("--allow-remote");
  });
});

describe("ScheduleInput", () => {
  it("matches the scheduler's own input type both ways (drift is a tsc error)", () => {
    type Mutual<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
    const same: Mutual<SdkScheduleInput, SchedulerInput> = true;
    expect(same).toBe(true);
  });
});
