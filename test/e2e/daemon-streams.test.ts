// The real daemon's structured streams (`/events/stream` with Last-Event-ID replay, `/agents/stream`)
// and its separate webhook listener with HMAC-signed GitHub-style hooks.
import { type ChildProcess, spawn } from "node:child_process";
import { createHmac } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { connect, createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const root = path.resolve(import.meta.dirname, "../..");
const children: ChildProcess[] = [];
const dirs: string[] = [];
const streams: AbortController[] = [];
afterEach(() => {
  for (const stream of streams.splice(0)) stream.abort();
  for (const child of children.splice(0)) if (child.exitCode === null) child.kill("SIGKILL");
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function home(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "pi-streams-"));
  dirs.push(dir);
  return dir;
}

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function start(dir: string, env: Record<string, string> = {}) {
  const port = await freePort();
  const child = spawn(process.execPath, ["--import", "tsx", "daemon/main.ts"], {
    cwd: root,
    env: { ...process.env, PIMON_HOME: dir, PIMON_PORT: String(port), ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  children.push(child);
  let out = "";
  child.stdout!.on("data", (chunk) => (out += chunk));
  child.stderr!.on("data", (chunk) => (out += chunk));
  const exited = new Promise<number | null>((resolve) => child.once("exit", (code) => resolve(code)));
  const deadline = Date.now() + 15_000;
  while (!out.includes("recovered:")) {
    if (Date.now() > deadline || child.exitCode !== null) throw new Error(`daemon did not start:\n${out}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  const token = readFileSync(path.join(dir, "token"), "utf8").trim();
  const auth = { authorization: `Bearer ${token}` };
  const call = async (method: string, route: string, body?: unknown) => {
    const res = await fetch(`http://127.0.0.1:${port}${route}`, {
      method,
      headers: { ...auth, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: res.status, json: (await res.json()) as any };
  };
  return { child, port, auth, call, exited, output: () => out };
}

interface SseMessage {
  id?: string;
  event?: string;
  data: any;
}

/** Opens an SSE stream and collects its messages (comments skipped). */
async function sse(url: string, headers: Record<string, string>) {
  const controller = new AbortController();
  streams.push(controller);
  const res = await fetch(url, { headers, signal: controller.signal });
  const messages: SseMessage[] = [];
  let buffer = "";
  const reading = (async () => {
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) return;
        buffer += decoder.decode(value, { stream: true });
        for (let end = buffer.indexOf("\n\n"); end >= 0; end = buffer.indexOf("\n\n")) {
          const block = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          const message: Partial<SseMessage> = {};
          for (const line of block.split("\n")) {
            if (line.startsWith("id: ")) message.id = line.slice(4);
            else if (line.startsWith("event: ")) message.event = line.slice(7);
            else if (line.startsWith("data: ")) message.data = JSON.parse(line.slice(6));
          }
          if ("data" in message) messages.push(message as SseMessage);
        }
      }
    } catch {
      // Aborted.
    }
  })();
  const until = async (check: (all: SseMessage[]) => boolean, ms = 8000) => {
    const deadline = Date.now() + ms;
    while (!check(messages)) {
      if (Date.now() > deadline) throw new Error(`stream timed out with ${JSON.stringify(messages)}`);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  };
  return { res, messages, until, close: () => controller.abort(), reading };
}

describe("structured streams", { timeout: 40_000 }, () => {
  it("streams bus events by topic, and replays what a reconnecting client missed exactly once", async () => {
    const dir = home();
    const d = await start(dir);
    const base = `http://127.0.0.1:${d.port}`;
    expect((await fetch(`${base}/events/stream`)).status).toBe(401);
    expect((await fetch(`${base}/events/stream?topic=a/%23/b`, { headers: d.auth })).status).toBe(400);
    for (const bad of ["soon", "", "-1", "Infinity", "9e99"]) {
      expect((await fetch(`${base}/events/stream?since=${bad}`, { headers: d.auth })).status, `since=${bad}`).toBe(400);
    }

    const live = await sse(`${base}/events/stream?topic=me/%23`, d.auth);
    expect(live.res.headers.get("content-type")).toBe("text/event-stream");
    const published: string[] = [];
    for (const topic of ["me/1", "other/x", "me/2", "me/3"]) published.push((await d.call("POST", "/events/publish", { topic, payload: topic })).json.id);
    await live.until((all) => all.length >= 3);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(live.messages.map((m) => [m.event, m.id, m.data.topic])).toEqual([
      ["bus", published[0], "me/1"],
      ["bus", published[2], "me/2"],
      ["bus", published[3], "me/3"],
    ]);
    expect(live.messages[0]!.data).toMatchObject({ source: "api", trust: "owner", payload: "me/1" });
    live.close();

    // Reconnect from me/1: me/2 and me/3 from the log, then live events, no duplicates.
    const resumed = await sse(`${base}/events/stream?topic=me/%23`, { ...d.auth, "last-event-id": published[0]! });
    await resumed.until((all) => all.length >= 2);
    const later = (await d.call("POST", "/events/publish", { topic: "me/4" })).json.id;
    await resumed.until((all) => all.some((m) => m.id === later));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(resumed.messages.map((m) => m.data.topic)).toEqual(["me/2", "me/3", "me/4"]);

    // ?after= does the same; ?since= replays by time.
    const after = await sse(`${base}/events/stream?topic=me/%23&after=${published[2]}`, d.auth);
    await after.until((all) => all.length >= 2);
    expect(after.messages.map((m) => m.data.topic)).toEqual(["me/3", "me/4"]);
    const since = await sse(`${base}/events/stream?topic=me/%23&since=0`, d.auth);
    await since.until((all) => all.length >= 4);
    expect(since.messages.map((m) => m.data.topic)).toEqual(["me/1", "me/2", "me/3", "me/4"]);
    // An unknown id: a `gap` first, then live events only.
    const unknown = await sse(`${base}/events/stream?topic=me/%23`, { ...d.auth, "last-event-id": "nope" });
    const fifth = (await d.call("POST", "/events/publish", { topic: "me/5" })).json.id;
    await unknown.until((all) => all.some((m) => m.id === fifth));
    expect(unknown.messages.map((m) => [m.event, m.data.reason ?? m.data.topic])).toEqual([
      ["gap", "unknown-id"],
      ["bus", "me/5"],
    ]);
  });

  it("marks a replay that cannot be complete with a gap event", async () => {
    const d = await start(home());
    const base = `http://127.0.0.1:${d.port}`;
    const first = (await d.call("POST", "/events/publish", { topic: "t/x" })).json.id;
    // More than the replay limit (1000) and than the in-memory ring (500): the log is read, and cut.
    for (let i = 0; i < 1100; i++) await d.call("POST", "/events/publish", { topic: "t/x", payload: i });
    const truncated = await sse(`${base}/events/stream?topic=t/%23&after=${first}`, d.auth);
    await truncated.until((all) => all.length >= 1001);
    expect(truncated.messages[0]).toMatchObject({ event: "gap", data: { reason: "truncated" } });
    expect(truncated.messages.slice(1).every((m) => m.event === "bus")).toBe(true);
    const since = await sse(`${base}/events/stream?topic=t/%23&since=0`, d.auth);
    await since.until((all) => all.length >= 1001);
    expect(since.messages[0]).toMatchObject({ event: "gap", data: { reason: "truncated" } });
  });

  it("streams agent events, optionally for one agent, and lets clients leave", async () => {
    const dir = home();
    const d = await start(dir, { PIMON_BRAINS: path.join(root, "test", "fixtures", "scripted-brains.ts") });
    const base = `http://127.0.0.1:${d.port}`;
    expect((await fetch(`${base}/agents/stream`)).status).toBe(401);
    const a = (await d.call("POST", "/agents", { cwd: dir, model: "faux/worker" })).json.id;
    const b = (await d.call("POST", "/agents", { cwd: dir, model: "faux/worker" })).json.id;

    const all = await sse(`${base}/agents/stream`, d.auth);
    const onlyA = await sse(`${base}/agents/stream?agentId=${a}`, d.auth);
    const leaving = await sse(`${base}/agents/stream`, d.auth);
    leaving.close();
    await leaving.reading;

    expect((await d.call("POST", `/agents/${b}/send`, { text: "hi" })).status).toBe(200);
    expect((await d.call("POST", `/agents/${a}/send`, { text: "hi" })).status).toBe(200);
    await all.until((m) => [a, b].every((id) => m.some((e) => e.event === "turn.ended" && e.data.agentId === id)));
    await onlyA.until((m) => m.some((e) => e.event === "turn.ended"));
    expect(new Set(onlyA.messages.map((m) => m.data.agentId))).toEqual(new Set([a]));
    expect(onlyA.messages.map((m) => m.event)).toEqual(expect.arrayContaining(["turn.started", "timeline", "turn.ended"]));
    // The event name is the agent event's type.
    for (const m of all.messages) expect(m.event).toBe(m.data.type);

    // The departed client broke nothing; the daemon goes on.
    expect((await d.call("GET", "/health")).status).toBe(200);
    expect(d.output()).not.toContain("agent event listener failed");
    expect(d.child.exitCode).toBeNull();
  });
});

// Twelve daemon starts in a row: ~35 s alone, more under a full parallel run.
describe("webhookPort setting", { timeout: 120_000 }, () => {
  it("treats 0, empty and false as off, and refuses an invalid port at start", async () => {
    for (const value of [0, "", "  ", false, null]) {
      const dir = home();
      writeFileSync(path.join(dir, "settings.json"), JSON.stringify({ webhookPort: value }));
      const d = await start(dir);
      expect(d.output(), JSON.stringify(value)).not.toContain("webhooks listening");
      d.child.kill("SIGKILL");
    }
    const off = await start(home(), { PIMON_WEBHOOK_PORT: "0" });
    expect(off.output()).not.toContain("webhooks listening");
    off.child.kill("SIGKILL");
    for (const value of [-1, 70000, "abc", [], true, 1.5]) {
      const dir = home();
      writeFileSync(path.join(dir, "settings.json"), JSON.stringify({ webhookPort: value }));
      await expect(start(dir), JSON.stringify(value)).rejects.toThrow(/Invalid webhookPort/);
    }
  });
});

describe("webhook listener", { timeout: 40_000 }, () => {
  it("serves only signed /hook/* on its own port, not on the admin port, and closes on shutdown", async () => {
    const dir = home();
    const secret = "gh-secret-for-the-test";
    mkdirSync(path.join(dir, "events"), { recursive: true });
    writeFileSync(
      path.join(dir, "events", "sources.json"),
      JSON.stringify({
        sources: [{ name: "gh", type: "webhook", options: { hmac: { header: "x-hub-signature-256", secretEnv: "GH_HOOK_SECRET", prefix: "sha256=" } } }],
      }),
    );
    const hookPort = await freePort();
    const d = await start(dir, { PIMON_WEBHOOK_PORT: String(hookPort), GH_HOOK_SECRET: secret });
    expect(d.output()).toContain(`webhooks listening on 127.0.0.1:${hookPort}`);
    const hooks = `http://127.0.0.1:${hookPort}`;
    // Non-ASCII title on purpose: the signature must cover the raw UTF-8 bytes.
    const raw = Buffer.from(JSON.stringify({ action: "opened", title: "ウェブフック ✓" }));
    const signature = `sha256=${createHmac("sha256", secret).update(raw).digest("hex")}`;
    const post = (base: string, body: Buffer, headers: Record<string, string>) =>
      fetch(`${base}/hook/gh`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: new Uint8Array(body) });

    expect((await post(hooks, raw, {})).status).toBe(401);
    // The unauthenticated listener reads at most 64 KB of a body, before any handler (or signature check) runs.
    expect((await post(hooks, Buffer.alloc(64 * 1024 + 1, 0x20), { "x-hub-signature-256": signature })).status).toBe(413);
    expect((await post(hooks, raw, { "x-hub-signature-256": `sha256=${"0".repeat(64)}` })).status).toBe(401);
    expect((await post(hooks, Buffer.from('{"action":"closed"}'), { "x-hub-signature-256": signature })).status).toBe(401);
    expect((await post(hooks, raw, { "x-hub-signature-256": signature, "x-github-event": "issues" })).status).toBe(202);
    const logged = (await d.call("GET", "/events/log?topic=webhook/gh")).json;
    expect(logged.map((e: any) => [e.trust, e.payload.body, e.payload.headers.githubEvent])).toEqual([
      ["external", { action: "opened", title: "ウェブフック ✓" }, "issues"],
    ]);

    // Nothing else on the webhook port, not even with the admin token.
    for (const [method, route] of [["GET", "/health"], ["GET", "/agents"], ["POST", "/rpc/x"], ["GET", "/events"], ["GET", "/events/stream"], ["POST", "/events/publish"], ["GET", "/hook/gh"]] as const) {
      const res = await fetch(`${hooks}${route}`, { method, headers: d.auth });
      expect(res.status, `${method} ${route}`).toBe(404);
    }
    // And the hook is not on the admin port any more.
    expect((await post(`http://127.0.0.1:${d.port}`, raw, { "x-hub-signature-256": signature })).status).toBe(401);
    expect((await d.call("GET", "/events/log?topic=webhook/gh")).json).toHaveLength(1);

    d.child.kill("SIGTERM");
    expect(await d.exited).toBe(process.platform === "win32" ? null : 0);
    const refused = await new Promise<boolean>((resolve) => {
      const socket = connect(hookPort, "127.0.0.1");
      socket.once("connect", () => (socket.destroy(), resolve(false)));
      socket.once("error", () => resolve(true));
    });
    expect(refused).toBe(true);
  });
});
