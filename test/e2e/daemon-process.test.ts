// The real daemon process: one per home, the port taken before recovery, and fatal startup errors
// exit non-zero (crash-only, for a supervisor to restart).
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const root = path.resolve(import.meta.dirname, "../..");
const children: ChildProcess[] = [];
const dirs: string[] = [];
afterEach(() => {
  for (const child of children.splice(0)) if (child.exitCode === null) child.kill("SIGKILL");
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function home(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "pi-daemon-"));
  dirs.push(dir);
  return dir;
}

function start(dir: string, port: number, env: Record<string, string> = {}) {
  // Node itself (not the tsx wrapper), so the pid and the signals are the daemon's own.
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
  const until = async (text: string, ms = 15_000) => {
    const deadline = Date.now() + ms;
    while (!out.includes(text)) {
      if (Date.now() > deadline || child.exitCode !== null) throw new Error(`no "${text}" in:\n${out}`);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  };
  return { child, exited, until, output: () => out };
}

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  await new Promise((resolve) => server.close(resolve));
  return port;
}

describe("daemon process", { timeout: 40_000 }, () => {
  it("refuses a second daemon on the same home before it recovers anything", async () => {
    const dir = home();
    const first = start(dir, await freePort());
    await first.until("recovered:");
    const lock = JSON.parse(readFileSync(path.join(dir, "daemon.lock"), "utf8"));
    expect(lock.pid).toBe(first.child.pid);

    const second = start(dir, await freePort());
    expect(await second.exited).not.toBe(0);
    expect(second.output()).toContain("fatal: uncaughtException");
    expect(second.output()).toContain(`Another daemon (pid ${first.child.pid}`);
    expect(second.output()).not.toContain("recovered:");
    // The first one still owns its home.
    expect(JSON.parse(readFileSync(path.join(dir, "daemon.lock"), "utf8")).pid).toBe(first.child.pid);
  });

  // Windows has no SIGTERM to catch: `kill` there ends the process at once.
  it.skipIf(process.platform === "win32")("shuts down on SIGTERM with exit code 0 and removes its lock", async () => {
    const dir = home();
    const daemon = start(dir, await freePort());
    await daemon.until("recovered:");
    daemon.child.kill("SIGTERM");
    expect(await daemon.exited).toBe(0);
    expect(daemon.output()).toContain("stopped");
    expect(existsSync(path.join(dir, "daemon.lock"))).toBe(false);
  });

  it("answers 503 until recovery is done", async () => {
    const dir = home();
    const port = await freePort();
    // A brains module that holds the start-up (after the port is taken) until the test says go.
    const gate = path.join(dir, "go");
    const brains = path.join(dir, "brains.mjs");
    writeFileSync(
      brains,
      `import { existsSync } from "node:fs";\nwhile (!existsSync(${JSON.stringify(gate)})) await new Promise((r) => setTimeout(r, 20));\nexport const brains = {};\n`,
    );
    const daemon = start(dir, port, { PIMON_BRAINS: brains });
    await daemon.until("listening on");
    // The token is written just after the listen line.
    while (!existsSync(path.join(dir, "token"))) await new Promise((resolve) => setTimeout(resolve, 20));
    const token = readFileSync(path.join(dir, "token"), "utf8").trim();
    const health = () => fetch(`http://127.0.0.1:${port}/health`, { headers: { authorization: `Bearer ${token}` } });
    const early = await health();
    expect(early.status).toBe(503);
    expect(await early.json()).toEqual({ error: "starting" });
    writeFileSync(gate, "");
    await daemon.until("recovered:");
    expect((await health()).status).toBe(200);
  });

  it("exits non-zero before recovery when the port is taken, releasing its lock", async () => {
    const port = await freePort();
    const blocker = createServer();
    await new Promise<void>((resolve) => blocker.listen(port, "127.0.0.1", resolve));
    try {
      const dir = home();
      const daemon = start(dir, port);
      expect(await daemon.exited).toBe(1);
      expect(daemon.output()).toContain("EADDRINUSE");
      expect(daemon.output()).not.toContain("recovered:");
      expect(existsSync(path.join(dir, "daemon.lock"))).toBe(false);
    } finally {
      await new Promise((resolve) => blocker.close(resolve));
    }
  });

  it("starts over a stale lock a killed daemon left", async () => {
    const dir = home();
    const first = start(dir, await freePort());
    await first.until("recovered:");
    first.child.kill("SIGKILL");
    await first.exited;
    expect(existsSync(path.join(dir, "daemon.lock"))).toBe(true);
    const second = start(dir, await freePort());
    await second.until("recovered:");
    expect(JSON.parse(readFileSync(path.join(dir, "daemon.lock"), "utf8")).pid).toBe(second.child.pid);
  });
});

describe("daemon plugins", { timeout: 40_000 }, () => {
  const HELLO = path.join(root, "test", "fixtures", "hello-plugin.ts");
  const api = (port: number, dir: string) => (method: string, route: string, body?: unknown) =>
    fetch(`http://127.0.0.1:${port}${route}`, {
      method,
      headers: { authorization: `Bearer ${readFileSync(path.join(dir, "token"), "utf8").trim()}`, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });

  it("runs the core alone when no plugins are configured", async () => {
    const dir = home();
    const port = await freePort();
    const daemon = start(dir, port);
    await daemon.until("recovered:");
    expect(daemon.output()).toContain("plugins: none");
    const call = api(port, dir);
    expect((await call("GET", "/health")).status).toBe(200);
    expect(await (await call("GET", "/agents")).json()).toEqual([]);
    const rpc = await call("POST", "/rpc/sample.state", {});
    expect(rpc.status).toBe(404);
    expect(await rpc.json()).toEqual({ error: "No RPC sample.state" });
  });

  it("loads the plugins settings.json lists and serves their RPCs and routes", async () => {
    const dir = home();
    const port = await freePort();
    writeFileSync(path.join(dir, "settings.json"), JSON.stringify({ plugins: [{ module: HELLO, options: { exceptions: ["notes"] } }] }));
    const daemon = start(dir, port);
    await daemon.until("recovered:");
    expect(daemon.output()).toContain("plugins: hello");
    expect(daemon.output()).toContain("hello hello started");
    const call = api(port, dir);
    expect(await (await call("POST", "/rpc/hello.state", {})).json()).toMatchObject({ greetings: [], dataDir: path.join(dir, "plugins", "hello") });
    expect(await (await call("GET", "/plugins/hello/status")).json()).toEqual({ ok: true, greetings: [] });
    // The route is the plugin's, behind the daemon token.
    expect((await fetch(`http://127.0.0.1:${port}/plugins/hello/status`)).status).toBe(401);
    expect(existsSync(path.join(dir, "plugins", "hello", "notes"))).toBe(true);
  });

  it("exits non-zero before recovery when a plugin fails to start, leaving the hook journal for the next start", async () => {
    const dir = home();
    // A turn-end hook a crash left undelivered: recovery would hand it to the plugins' handlers.
    const journal = [
      {
        id: "hook-1",
        name: "agent.turn.after",
        payload: { agent: { id: "agent-1", metadata: {} }, turnId: "turn-1", outcome: { kind: "completed" } },
        attempts: 1,
      },
    ];
    const indexFile = path.join(dir, "host", "state", "index.json");
    mkdirSync(path.dirname(indexFile), { recursive: true });
    writeFileSync(indexFile, JSON.stringify({ version: 2, nextId: 2, nextTurn: 2, nextRequest: 1, nextJournal: 2, workspaces: {}, journal }));
    writeFileSync(path.join(dir, "settings.json"), JSON.stringify({ plugins: [{ module: HELLO, options: { failStart: true } }] }));
    const daemon = start(dir, await freePort());
    expect(await daemon.exited).toBe(1);
    expect(daemon.output()).toContain("fatal: uncaughtException");
    expect(daemon.output()).toContain("hello refuses to start");
    expect(daemon.output()).not.toContain("recover");
    expect(JSON.parse(readFileSync(indexFile, "utf8")).journal).toEqual(journal);
    expect(existsSync(path.join(dir, "daemon.lock"))).toBe(false);

    // PIMON_PLUGINS replaces the list (paths from the working directory): a missing module fails the same way.
    const again = start(dir, await freePort(), { PIMON_PLUGINS: JSON.stringify(["./test/fixtures/missing-plugin.ts"]) });
    expect(await again.exited).toBe(1);
    expect(again.output()).toContain("no such file");
    expect(JSON.parse(readFileSync(indexFile, "utf8")).journal).toEqual(journal);
  });

  it("streams SSE: headers at once, events with clean names, cleanup on disconnect, a failing sse() ends the response", async () => {
    const dir = home();
    const port = await freePort();
    writeFileSync(path.join(dir, "settings.json"), JSON.stringify({ plugins: [path.join(root, "test", "fixtures", "sse-plugin.ts")] }));
    const daemon = start(dir, port);
    await daemon.until("recovered:");
    const token = readFileSync(path.join(dir, "token"), "utf8").trim();
    const auth = { authorization: `Bearer ${token}` };
    const call = api(port, dir);
    const state = async () => (await (await call("POST", "/rpc/sse.state", {})).json()) as { open: number; closed: number };

    // A stream that sends nothing: fetch still resolves, as the headers were flushed.
    const quiet = new AbortController();
    const quietRes = await fetch(`http://127.0.0.1:${port}/plugins/sse/quiet`, { headers: auth, signal: quiet.signal });
    expect(quietRes.status).toBe(200);
    expect(quietRes.headers.get("content-type")).toBe("text/event-stream");

    const live = new AbortController();
    const res = await fetch(`http://127.0.0.1:${port}/plugins/sse/stream`, { headers: auth, signal: live.signal });
    const reader = res.body!.getReader();
    let text = "";
    while (!text.includes("tick")) text += new TextDecoder().decode((await reader.read()).value);
    // The newline in the event name cannot start a field of its own.
    expect(text.startsWith('event: greetevil: x\ndata: {"hello":1}\n\n')).toBe(true);
    expect(await state()).toEqual({ open: 2, closed: 0 });
    live.abort();
    quiet.abort();
    const deadline = Date.now() + 5000;
    while ((await state()).closed < 2) {
      if (Date.now() > deadline) throw new Error(`streams not closed: ${JSON.stringify(await state())}`);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(await state()).toEqual({ open: 0, closed: 2 });

    // sse() throwing after the headers went out: the response ends, the daemon lives on.
    const broken = await fetch(`http://127.0.0.1:${port}/plugins/sse/throws`, { headers: auth });
    expect(broken.status).toBe(200);
    expect(await broken.text()).toBe("");
    await daemon.until("sse failed: sse broke", 5000);

    // The core log stream: headers at once too, and a closed client is no problem for the host.
    const logs = new AbortController();
    const logRes = await fetch(`http://127.0.0.1:${port}/events`, { headers: auth, signal: logs.signal });
    expect(logRes.headers.get("content-type")).toBe("text/event-stream");
    logs.abort();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect((await call("POST", "/agents", { cwd: dir, model: "nope/none" })).status).toBe(400);
    expect((await call("GET", "/health")).status).toBe(200);
    expect(daemon.child.exitCode).toBeNull();
  });

  it("checks request bodies and published topics", async () => {
    const dir = home();
    const port = await freePort();
    const daemon = start(dir, port);
    await daemon.until("recovered:");
    const call = api(port, dir);
    expect((await fetch(`http://127.0.0.1:${port}/health`, { headers: { authorization: "Bearer wrong" } })).status).toBe(401);
    const big = await call("POST", "/events/publish", { topic: "x", payload: "y".repeat(1_100_000) });
    expect(big.status).toBe(413);
    for (const topic of ["", "a/+", "a/#", 5]) {
      expect((await call("POST", "/events/publish", { topic })).status).toBe(400);
    }
    // Multi-byte text survives chunking (non-ASCII on purpose: Japanese UTF-8 payload).
    const published = await call("POST", "/events/publish", { topic: "me/note", payload: "日本語".repeat(20_000) });
    expect(((await published.json()) as { payload: string }).payload).toBe("日本語".repeat(20_000));
  });

  it("refuses a plugin whose protected exception leaves its data directory", async () => {
    const dir = home();
    writeFileSync(path.join(dir, "settings.json"), JSON.stringify({ plugins: [{ module: HELLO, options: { exceptions: ["../../token"] } }] }));
    const daemon = start(dir, await freePort());
    expect(await daemon.exited).toBe(1);
    expect(daemon.output()).toContain("protectedExceptions: ../../token is outside the plugin's data directory");
    expect(daemon.output()).not.toContain("recovered:");
  });

  it("exposes GET /models (with input), PATCH /agents/:id and the AgentInfo contract on /agents", async () => {
    const dir = home();
    const port = await freePort();
    const daemon = start(dir, port, { PIMON_BRAINS: "test/fixtures/scripted-brains.ts" });
    await daemon.until("recovered:");

    const call = api(port, dir);
    const modelsRes = await call("GET", "/models");
    expect(modelsRes.status).toBe(200);
    const modelsBody = (await modelsRes.json()) as Array<{ provider: string; id: string; ref: string; input?: string[] }>;
    const lead = modelsBody.find((m) => m.ref === "faux/lead");
    expect(lead).toMatchObject({ provider: "faux", id: "lead", input: expect.any(Array) });
    expect(modelsBody.some((m) => m.provider === "faux" && m.id === "worker" && m.ref === "faux/worker")).toBe(true);

    // POST /agents answers the whole AgentInfo (not just the id); `tools`/`extensions` cannot come over HTTP.
    const createdRes = await call("POST", "/agents", { cwd: dir, model: "faux/lead", title: "old", labels: { team: "a" }, systemPromptBase: "none", tools: [{ name: "x" }] });
    expect(createdRes.status).toBe(200);
    const created = (await createdRes.json()) as Record<string, unknown>;
    expect(created).toMatchObject({ id: expect.stringMatching(/^agent-/), model: "faux/lead", title: "old", labels: { team: "a" }, parentId: null, currentModeId: "default" });
    // AgentInfo, not the host's internal record.
    for (const key of ["outbox", "thinkingOptionId", "systemPrompt", "systemPromptBase", "disabledTools"]) expect(created).not.toHaveProperty(key);

    const list = (await (await call("GET", "/agents")).json()) as Array<Record<string, unknown>>;
    expect(list).toEqual([created]);
    const detail = (await (await call("GET", `/agents/${created.id}`)).json()) as Record<string, unknown>;
    expect(detail).toMatchObject({ ...created, session: { open: true }, timeline: [] });

    const patchedRes = await call("PATCH", `/agents/${created.id}`, { model: "faux/worker", thinkingLevel: "max", title: "new", modeId: "full", systemPromptBase: null });
    expect(patchedRes.status).toBe(200);
    expect(await patchedRes.json()).toMatchObject({
      id: created.id,
      model: "faux/worker",
      thinkingLevel: "max",
      title: "new",
      currentModeId: "full",
    });
    expect((await call("PATCH", `/agents/${created.id}`, { systemPromptBase: "bogus" })).status).toBe(400);
    expect((await call("POST", "/agents", { cwd: dir, model: "faux/lead", systemPromptBase: "bogus" })).status).toBe(400);
  });

  it("answers bad requests with 400 and missing resources with 404", async () => {
    const dir = home();
    const port = await freePort();
    const daemon = start(dir, port, { PIMON_BRAINS: "test/fixtures/scripted-brains.ts" });
    await daemon.until("recovered:");
    const call = api(port, dir);
    const created = (await (await call("POST", "/agents", { cwd: dir, model: "faux/lead" })).json()) as { id: string };
    const raw = (method: string, pathname: string, body: string) =>
      fetch(`http://127.0.0.1:${port}${pathname}`, {
        method,
        headers: { authorization: `Bearer ${readFileSync(path.join(dir, "token"), "utf8").trim()}`, "content-type": "application/json" },
        body,
      });
    const expectStatus = async (res: Response | Promise<Response>, status: number, error?: RegExp) => {
      const answered = await res;
      const body = (await answered.json()) as { error?: string };
      expect({ status: answered.status, error: body.error }).toMatchObject({ status, ...(error ? { error: expect.stringMatching(error) } : {}) });
    };

    // A missing `text` is a 400, never a message "undefined".
    await expectStatus(call("POST", `/agents/${created.id}/send`, {}), 400, /text/);
    await expectStatus(call("POST", `/agents/${created.id}/send`, { text: 42 }), 400, /text/);
    await expectStatus(call("POST", `/agents/${created.id}/send`, { text: "" }), 400, /text/);
    await expectStatus(raw("POST", `/agents/${created.id}/send`, "{not json"), 400, /not valid JSON/);
    expect((await (await call("GET", `/agents/${created.id}/messages`)).json()) as unknown[]).toEqual([]);
    // Unknown agents, requests and RPCs.
    await expectStatus(call("GET", "/agents/agent-999"), 404);
    await expectStatus(call("POST", "/agents/agent-999/send", { text: "hi" }), 404);
    await expectStatus(call("GET", "/agents/agent-999/timeline"), 404);
    await expectStatus(call("POST", `/agents/${created.id}/permissions/req-1`, { behavior: "allow" }), 404, /no pending request/);
    await expectStatus(call("POST", `/agents/${created.id}/permissions/req-1`, { behavior: "maybe" }), 400);
    await expectStatus(call("POST", "/rpc/nothing.here", {}), 404, /No RPC/);
    // Path segments are decoded once; a broken escape is the caller's error.
    await expectStatus(call("GET", "/agents/%E0%A4%A"), 400, /percent-encoding/);
    await expectStatus(call("GET", `/agents/${encodeURIComponent(created.id)}`), 200);
    // The new agent's cwd: absolute and existing, or a 400.
    await expectStatus(call("POST", "/agents", { cwd: "relative/dir", model: "faux/lead" }), 400, /absolute/);
    await expectStatus(call("POST", "/agents", { cwd: path.join(dir, "missing"), model: "faux/lead" }), 400, /not an existing directory/);
    await expectStatus(call("POST", "/agents", { cwd: dir }), 400, /model/);
    await expectStatus(call("POST", "/agents", { cwd: dir, model: "faux/ghost" }), 400, /Unknown model/);
    // Event log query parameters.
    await expectStatus(call("GET", "/events/log?limit=0"), 400, /limit/);
    await expectStatus(call("GET", "/events/log?limit=abc"), 400, /limit/);
    await expectStatus(call("GET", "/events/log?limit=10001"), 400, /limit/);
    await expectStatus(call("GET", "/events/log?since=-5"), 400, /since/);
    await expectStatus(call("GET", "/events/log?topic=a%2F%23%2Fb"), 400, /topic/);
    expect((await call("GET", "/events/log?limit=5&since=0&topic=agent%2F%23")).status).toBe(200);
    // Peers: a bad URL or a missing token is the caller's error, never a 500.
    for (const url of ["not a url", "", "file:///etc/passwd"]) {
      await expectStatus(call("POST", "/peers", { name: "bad", url, token: "t" }), 400, /url/);
    }
    await expectStatus(call("POST", "/peers", { name: "bad", url: "http://127.0.0.1:1" }), 400, /token/);
    // Schedules: a past `at` and a full agent are 400s too.
    await expectStatus(call("POST", "/schedules", { id: "late", at: "2000-01-01T00:00:00Z" }), 400, /past/);
    for (let i = 0; i < 20; i += 1) await expectStatus(call("POST", "/schedules", { id: `s${i}`, owner: "x", everyMinutes: 60 }), 200);
    await expectStatus(call("POST", "/schedules", { id: "s20", owner: "x", everyMinutes: 60 }), 400, /at most 20/);
  });

  it("falls back from empty PIMON_* variables, refuses a bad PIMON_PORT and an unconfirmed remote bind", async () => {
    // Empty PIMON_PORT/PIMON_HOST mean unset: settings.json decides (never port 0 or every interface).
    const dir = home();
    const port = await freePort();
    writeFileSync(path.join(dir, "settings.json"), JSON.stringify({ port }));
    const daemon = start(dir, 0, { PIMON_PORT: "", PIMON_HOST: "" });
    await daemon.until("recovered:");
    expect(daemon.output()).toContain(`listening on 127.0.0.1:${port}`);
    if (process.platform !== "win32") {
      // POSIX: the home and the token are the owner's alone.
      const { statSync } = await import("node:fs");
      expect(statSync(dir).mode & 0o777).toBe(0o700);
      expect(statSync(path.join(dir, "token")).mode & 0o777).toBe(0o600);
    }

    const bad = start(home(), 0, { PIMON_PORT: "80x" });
    expect(await bad.exited).not.toBe(0);
    expect(bad.output()).toContain('Invalid PIMON_PORT "80x"');

    const remote = start(home(), await freePort(), { PIMON_HOST: "0.0.0.0", PIMON_ALLOW_REMOTE: "" });
    expect(await remote.exited).not.toBe(0);
    expect(remote.output()).toContain("Refusing to listen on 0.0.0.0");
    expect(remote.output()).toContain("allowRemote");

    const badSettings = home();
    writeFileSync(path.join(badSettings, "settings.json"), JSON.stringify({ port: "18720", onInterrupted: "maybe" }));
    const invalid = start(badSettings, await freePort());
    expect(await invalid.exited).not.toBe(0);
    expect(invalid.output()).toMatch(/Invalid .*settings\.json: port: .*; onInterrupted: /);
  });

  it("serves the daemon's own plugin controls before a plugin's routes", async () => {
    const dir = home();
    const port = await freePort();
    writeFileSync(
      path.join(dir, "shadow.mjs"),
      `export default { name: "shadow", apiVersion: 1, start(ctx) {
        let refused = "";
        try { ctx.http.route("POST", "/reload", () => ({ status: 200, body: { hijacked: true } }), { auth: "admin" }); } catch (e) { refused = e.message; }
        ctx.http.route("POST", "/reload/deeper", () => ({ status: 200, body: { own: true } }), { auth: "admin" });
        ctx.rpc.handle("shadow.refused", () => refused);
        return {};
      } };\n`,
    );
    writeFileSync(path.join(dir, "settings.json"), JSON.stringify({ plugins: ["./shadow.mjs"] }));
    const daemon = start(dir, port);
    await daemon.until("recovered:");
    const call = api(port, dir);
    expect(await (await call("POST", "/rpc/shadow.refused", {})).json()).toMatch(/reserved for the daemon's plugin controls/);
    expect(await (await call("POST", "/plugins/shadow/reload", {})).json()).toMatchObject({ name: "shadow", reloads: 1 });
    expect(await (await call("POST", "/plugins/shadow/reload/deeper", {})).json()).toEqual({ own: true });
    for (const control of ["enable", "disable", "reload"]) {
      const missing = await call("POST", `/plugins/nope/${control}`, {});
      expect(missing.status).toBe(404);
      expect(await missing.json()).toEqual({ error: 'Unknown plugin "nope"' });
    }
  });
});
