// Declarative per-agent MCP servers (`CreateAgentInput.mcpServers`) against a real loopback
// Streamable HTTP MCP server: the permission gate, secrets kept off disk/API/events, input that
// Pi would expand refused, and PATCH (no-op, rotation, 409 while a turn runs).
import { type ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { createServer as createNetServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { checkMcpServers, mcpExtension, redactNotice } from "../../host/mcp-servers.ts";
import { AgentConflictError, AgentInputError } from "../../host/pi-agent-host.ts";
import { brains } from "../fixtures/scripted-brains.ts";
import { createHarness } from "../support/core-harness.ts";

const cleanups: Array<() => unknown> = [];
// Pi's own (global) agent dir must stay untouched: no OAuth store of the user's Pi. Pointed at an empty
// temp dir (`PI_CODING_AGENT_DIR`, also inherited by the daemon child) so the check is hermetic.
const piAgentDir = mkdtempSync(path.join(os.tmpdir(), "pimon-pi-agent-"));
const savedPiAgentDir = process.env.PI_CODING_AGENT_DIR;
beforeAll(() => {
  process.env.PI_CODING_AGENT_DIR = piAgentDir;
});
afterAll(() => {
  if (savedPiAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = savedPiAgentDir;
  const leftovers = readdirSync(piAgentDir);
  rmSync(piAgentDir, { recursive: true, force: true });
  expect(leftovers).not.toContain("mcp-auth.json");
});
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** A stateless MCP server with one tool, `ping`, recording what reached it. */
async function demoServer() {
  const seen = { auth: [] as string[], initialize: 0, pings: 0 };
  const server: Server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : undefined;
    seen.auth.push(String(req.headers.authorization ?? ""));
    if ([body].flat().some((m) => m?.method === "initialize")) seen.initialize += 1;
    const mcp = new McpServer({ name: "demo", version: "1.0.0" });
    mcp.registerTool("ping", { description: "Answers pong" }, async () => {
      seen.pings += 1;
      return { content: [{ type: "text" as const, text: "pong" }] };
    });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on("close", () => {
      void transport.close();
      void mcp.close();
    });
    await mcp.connect(transport);
    await transport.handleRequest(req, res, body);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/mcp`;
  cleanups.push(() => new Promise((resolve) => server.close(resolve)));
  server.unref();
  return { url, seen };
}

/** Every file under `dir` whose bytes contain `needle`. */
function filesContaining(dir: string, needle: string): string[] {
  return (readdirSync(dir, { recursive: true }) as string[])
    .map((rel) => path.join(dir, rel))
    .filter((file) => statSync(file).isFile() && readFileSync(file).includes(needle));
}

async function waitFor<T>(probe: () => T | undefined | false, ms = 10_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = probe();
    if (value) return value;
    if (Date.now() > deadline) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** Bodies the host must refuse (each with a secret that must not be echoed back). */
const SECRET_IN_ERROR = "s3cr3t-value";
function badServers(url: string): Array<[string, unknown]> {
  return [
    ["${} in a header value", { demo: { url, headers: { Authorization: "Bearer ${PIMON_TOKEN}" } } }],
    ["bare $NAME in a header value", { demo: { url, headers: { Authorization: `Bearer $PIMON_TOKEN${SECRET_IN_ERROR}` } } }],
    ["! command in a header value", { demo: { url, headers: { Authorization: "!whoami" } } }],
    ["indented ! command", { demo: { url, headers: { "X-Token": "  !whoami" } } }],
    ["${} in the url", { demo: { url: `${url}?t=\${PIMON_TOKEN}` } }],
    ["! url", { demo: { url: "!whoami" } }],
    ["${} in an env value", { demo: { type: "stdio", command: "node", env: { TOKEN: "${PIMON_TOKEN}" } } }],
    ["! env value", { demo: { type: "stdio", command: "node", env: { TOKEN: "!whoami" } } }],
    ["$ in an env name", { demo: { type: "stdio", command: "node", env: { $X: "1" } } }],
    ["! command", { demo: { type: "stdio", command: "!whoami" } }],
    ["${} in args", { demo: { type: "stdio", command: "node", args: ["${PIMON_TOKEN}"] } }],
    ["$ in a header name", { demo: { url, headers: { "X-$Y": SECRET_IN_ERROR } } }],
    ["bad server name", { "bad name": { url } }],
    ["too long server name", { ["a".repeat(65)]: { url } }],
    ["names clashing on - and _", { "a-b": { url }, a_b: { url } }],
    ["unknown field (auth)", { demo: { url, auth: { provider: "anthropic" } } }],
    ["unknown field (exposure)", { demo: { url, exposure: "codemode" } }],
    ["legacy sse", { demo: { type: "sse", url } }],
    ["non-http url", { demo: { url: "file:///etc/passwd" } }],
    ["missing url", { demo: { headers: { A: "b" } } }],
    ["empty command", { demo: { type: "stdio", command: "" } }],
    ["non-string header", { demo: { url, headers: { A: 1 } } }],
    ["non-string arg", { demo: { type: "stdio", command: "node", args: [1] } }],
    ["control character", { demo: { url, headers: { A: `x\r\nInjected: ${SECRET_IN_ERROR}` } } }],
    ["array", [{ url }]],
    ["string", "demo"],
  ];
}
const PROTO_BODIES = [
  '{"__proto__":{"url":"http://127.0.0.1:1/mcp"}}',
  '{"constructor":{"url":"http://127.0.0.1:1/mcp"}}',
  '{"prototype":{"url":"http://127.0.0.1:1/mcp"}}',
  '{"demo":{"url":"http://127.0.0.1:1/mcp","headers":{"__proto__":"x"}}}',
];

describe("declarative mcpServers (in-process host)", { timeout: 60_000 }, () => {
  async function setup(hostOptions = {}) {
    const h = await createHarness({ brains, hostOptions });
    cleanups.push(async () => {
      await h.stop().catch(() => undefined);
      h.cleanup();
    });
    const opens: string[] = [];
    const decided: Array<{ name: string; agentId: string }> = [];
    let verdict: "allow" | "deny" | undefined;
    await h.pluginRuntime.start({
      name: "probe",
      apiVersion: 1,
      start(ctx) {
        ctx.hooks.on("agent.open.before", ({ request }) => {
          opens.push(request.agentId);
        });
        ctx.hooks.on("agent.permission.decide", ({ agent, request }) => {
          if (!request.name.startsWith("mcp__")) return undefined;
          decided.push({ name: request.name, agentId: agent.id });
          return verdict ? { decision: verdict, ...(verdict === "deny" ? { message: "blocked by test" } : {}) } : undefined;
        });
        return {};
      },
    });
    return { h, opens, decided, setVerdict: (v: typeof verdict) => (verdict = v) };
  }

  it("sends mcp__demo__ping through agent.permission.decide: deny never reaches the server, allow does", async () => {
    const demo = await demoServer();
    const { h, decided, setVerdict } = await setup();
    const agent = await h.agents.create({ cwd: h.repo, model: "faux/mcp", mcpServers: { demo: { url: demo.url } } });

    setVerdict("deny");
    await h.agents.send(agent.id, "go");
    await h.host.settle();
    const denied = h.viewsOf("mcp").at(-1)!;
    // Connected and declared to the model directly (not codemode), so "not invoked" means the gate held.
    expect(demo.seen.initialize).toBeGreaterThan(0);
    expect(denied.toolNames).toContain("mcp__demo__ping");
    expect(denied.toolNames).not.toContain("codemode");
    expect(denied.last).toMatchObject({ role: "toolResult", toolName: "mcp__demo__ping", isError: true, text: "blocked by test" });
    expect(demo.seen.pings).toBe(0);
    expect(decided).toEqual([{ name: "mcp__demo__ping", agentId: agent.id }]);

    setVerdict("allow");
    await h.agents.send(agent.id, "again");
    await h.host.settle();
    expect(h.viewsOf("mcp").at(-1)!.last).toMatchObject({ role: "toolResult", toolName: "mcp__demo__ping", isError: false });
    expect(h.viewsOf("mcp").at(-1)!.last.text).toContain("pong");
    expect(demo.seen.pings).toBe(1);
    expect(decided).toHaveLength(2);
  });

  it("keeps header tokens off disk, out of AgentInfo, events and hook payloads", async () => {
    const demo = await demoServer();
    const { h, setVerdict } = await setup();
    setVerdict("allow");
    const token = `tok-${randomUUID()}`;
    const events: string[] = [];
    cleanups.push(h.agents.subscribe((event) => events.push(JSON.stringify(event))));
    const payloads: string[] = [];
    await h.pluginRuntime.start({
      name: "spy",
      apiVersion: 1,
      start(ctx) {
        for (const name of ["agent.open.before", "agent.create.after", "agent.permission.decide"] as const) {
          ctx.hooks.on(name, (payload: unknown) => {
            payloads.push(JSON.stringify(payload));
          });
        }
        return {};
      },
    });
    const created = await h.agents.create({
      cwd: h.repo,
      model: "faux/mcp",
      mcpServers: { demo: { url: demo.url, headers: { Authorization: `Bearer ${token}` } } },
    });
    await h.agents.send(created.id, "go");
    await h.host.settle();
    // The server got the token, so it was really in use...
    expect(demo.seen.auth).toContain(`Bearer ${token}`);
    expect(demo.seen.pings).toBe(1);
    // ...but nothing pimon shows or keeps has it.
    const info = await h.agents.get(created.id);
    expect(JSON.stringify(created)).not.toContain(token);
    expect(JSON.stringify(info)).not.toContain(token);
    expect(info).not.toHaveProperty("mcpServers");
    expect(JSON.stringify(info)).not.toContain("mcpServers");
    expect(events.length).toBeGreaterThan(0);
    expect(events.filter((e) => e.includes(token))).toEqual([]);
    expect(payloads.length).toBeGreaterThan(0);
    expect(payloads.filter((p) => p.includes(token))).toEqual([]);
    await h.stop();
    expect(filesContaining(h.root, token)).toEqual([]);
    expect(filesContaining(h.root, demo.url)).toEqual([]);
  });

  it("refuses input Pi would expand or that is malformed, without echoing the value", async () => {
    const { h } = await setup();
    for (const [label, mcpServers] of badServers("http://127.0.0.1:1/mcp")) {
      const error = await h.agents.create({ cwd: h.repo, model: "faux/lead", mcpServers: mcpServers as never }).then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(error, label).toBeInstanceOf(AgentInputError);
      expect((error as Error).message, label).not.toContain(SECRET_IN_ERROR);
      expect((error as Error).message, label).not.toContain("PIMON_TOKEN");
      expect((error as Error).message, label).not.toContain("whoami");
    }
    for (const json of PROTO_BODIES) {
      await expect(h.agents.create({ cwd: h.repo, model: "faux/lead", mcpServers: JSON.parse(json) }), json).rejects.toBeInstanceOf(AgentInputError);
    }
    // Nothing half-created.
    expect(await h.agents.list()).toEqual([]);
  });

  it("PATCH: the same servers are a no-op; a rotated token reopens with the new one; null clears", async () => {
    const demo = await demoServer();
    const { h, opens, setVerdict } = await setup();
    setVerdict("allow");
    const servers = (token: string) => ({ demo: { type: "http" as const, url: demo.url, headers: { Authorization: `Bearer ${token}`, "X-Team": "a" } } });
    const agent = await h.agents.create({ cwd: h.repo, model: "faux/mcp", mcpServers: servers("one") });
    await h.agents.send(agent.id, "go");
    await h.host.settle();
    const opened = opens.length;
    const initialized = demo.seen.initialize;
    const closed: string[] = [];
    cleanups.push(h.agents.subscribe((e) => e.type === "closed" && closed.push(e.agentId)));

    // Same servers, keys in another order and `type` left out: nothing reopens or reconnects.
    await h.agents.update(agent.id, { mcpServers: { demo: { headers: { "X-Team": "a", Authorization: "Bearer one" }, url: demo.url } } });
    expect(opens).toHaveLength(opened);
    expect(closed).toEqual([]);
    expect(demo.seen.initialize).toBe(initialized);

    // Rotated token: the session reopens and every later request carries the new token only.
    await h.agents.update(agent.id, { mcpServers: servers("two") });
    expect(opens).toHaveLength(opened + 1);
    expect(closed).toEqual([agent.id]);
    const before = demo.seen.auth.length;
    await h.agents.send(agent.id, "again");
    await h.host.settle();
    const after = demo.seen.auth.slice(before);
    expect(after.length).toBeGreaterThan(0);
    expect(new Set(after)).toEqual(new Set(["Bearer two"]));
    expect(demo.seen.pings).toBe(2);

    // null removes them: the tool is gone from the next request.
    await h.agents.update(agent.id, { mcpServers: null });
    await h.agents.send(agent.id, "third");
    await h.host.settle();
    expect(h.viewsOf("mcp").at(-1)!.toolNames).not.toContain("mcp__demo__ping");
    expect(demo.seen.pings).toBe(2);
    // `{}` on an agent without servers is the same: no reopen.
    const count = opens.length;
    await h.agents.update(agent.id, { mcpServers: {} });
    expect(opens).toHaveLength(count);
  });

  it("PATCH while a turn waits for approval: changed servers are a 409 conflict (nothing applied), the same are fine", async () => {
    const demo = await demoServer();
    // No decide verdict: default mode asks before the MCP tool, so the turn stays running.
    const { h, opens } = await setup();
    const agent = await h.agents.create({ cwd: h.repo, model: "faux/mcp", title: "t", mcpServers: { demo: { url: demo.url } } });
    await h.agents.send(agent.id, "go");
    const requestId = await waitFor(() => h.host.info(agent.id)?.pendingPermissions[0]?.id);
    const opened = opens.length;

    const changed = { demo: { url: demo.url, headers: { Authorization: "Bearer new" } } };
    await expect(h.agents.update(agent.id, { title: "x", mcpServers: changed })).rejects.toBeInstanceOf(AgentConflictError);
    await expect(h.agents.update(agent.id, { mcpServers: null })).rejects.toBeInstanceOf(AgentConflictError);
    expect(h.host.info(agent.id)!.title).toBe("t");
    await h.agents.update(agent.id, { mcpServers: { demo: { url: demo.url } } });
    expect(opens).toHaveLength(opened);
    expect(h.host.info(agent.id)!.pendingPermissions).toHaveLength(1);

    await h.agents.answerPermission(agent.id, requestId, { behavior: "allow" });
    await h.host.settle();
    expect(demo.seen.pings).toBe(1);
    expect(demo.seen.auth.every((a) => a === "")).toBe(true);
    // Idle now: the change goes through.
    await h.agents.update(agent.id, { mcpServers: changed });
    expect(opens).toHaveLength(opened + 1);
  });
});

describe("declarative mcpServers: races and stdio", { timeout: 60_000 }, () => {
  async function harness() {
    const h = await createHarness({ brains });
    cleanups.push(async () => {
      await h.stop().catch(() => undefined);
      h.cleanup();
    });
    const opens: string[] = [];
    await h.pluginRuntime.start({
      name: "probe",
      apiVersion: 1,
      start(ctx) {
        ctx.hooks.on("agent.open.before", ({ request }) => {
          opens.push(request.agentId);
        });
        return {};
      },
    });
    return { h, opens };
  }

  it("a send queued ahead wins: racing PATCHes are 409s and apply nothing (no field, no servers)", async () => {
    const demo = await demoServer();
    const { h, opens } = await harness();
    const first = { demo: { url: demo.url } };
    const agent = await h.agents.create({ cwd: h.repo, model: "faux/mcp", title: "t", mcpServers: first });
    const opened = opens.length;
    // Idle at the PATCHes' early check; the send runs first under the agent's lock and starts a turn.
    const sending = h.agents.send(agent.id, "go");
    const patches = [
      h.agents.update(agent.id, { title: "should-not-stick", mcpServers: { demo: { url: demo.url, headers: { Authorization: "Bearer x" } } } }),
      h.agents.update(agent.id, { labels: { stuck: "yes" }, mcpServers: null }),
    ];
    const results = await Promise.allSettled(patches);
    expect(results.map((r) => r.status === "rejected" && r.reason instanceof AgentConflictError)).toEqual([true, true]);
    await sending;
    const requestId = await waitFor(() => h.host.info(agent.id)?.pendingPermissions[0]?.id);
    expect(opens).toHaveLength(opened);
    const info = (await h.agents.get(agent.id))!;
    expect(info.title).toBe("t");
    expect(info.labels).not.toHaveProperty("stuck");
    // Unchanged: the first servers again are a no-op (no reopen, also mid-turn).
    await h.agents.update(agent.id, { mcpServers: first });
    expect(opens).toHaveLength(opened);
    await h.agents.answerPermission(agent.id, requestId, { behavior: "allow" });
    await h.host.settle();
    expect(demo.seen.pings).toBe(1);
    expect(demo.seen.auth.every((a) => a === "")).toBe(true);
    await h.stop();
    expect(filesContaining(h.root, "should-not-stick")).toEqual([]);
  });

  it("a user message starting with /mcp reaches the model (no Pi /mcp command)", async () => {
    const demo = await demoServer();
    const { h } = await harness();
    const agent = await h.agents.create({ cwd: h.repo, model: "faux/lead", mcpServers: { demo: { url: demo.url } } });
    await h.agents.send(agent.id, "/mcp list");
    await h.host.settle();
    expect(h.viewsOf("lead").at(-1)!.last).toMatchObject({ role: "user", text: "/mcp list" });
    // The extension still registers its other parts: only the command is dropped.
    const commands: string[] = [];
    const handlers: string[] = [];
    const fakePi = new Proxy({} as Record<string, unknown>, {
      get: (_, key) =>
        key === "registerCommand" ? (name: string) => commands.push(name) : key === "on" ? (event: string) => handlers.push(event) : () => undefined,
    });
    mcpExtension({ demo: { url: demo.url } }, h.root)(fakePi as never);
    expect(commands).toEqual([]);
    expect(handlers).toContain("session_start");
  });

  it("logs MCP connection problems by server name and state only", async () => {
    const { h } = await harness();
    const secret = `tok-${randomUUID()}`;
    // Nothing listens on port 1: the connection fails.
    const agent = await h.agents.create({
      cwd: h.repo,
      model: "faux/lead",
      mcpServers: { demo: { url: `http://127.0.0.1:1/mcp?k=${secret}`, headers: { Authorization: `Bearer ${secret}` } } },
    });
    await h.agents.send(agent.id, "hi");
    await h.host.settle();
    const line = await waitFor(() => h.host.log.find((l) => l.includes("mcp server demo")));
    expect(line).toBe(`agent ${agent.id} mcp server demo: failed`);
    expect(h.host.log.filter((l) => l.includes(secret) || l.includes("127.0.0.1:1"))).toEqual([]);
    // Error texts never pass through, whatever they hold.
    expect(redactNotice(`MCP servers need attention:\n  demo: failed: GET https://x/?t=${secret}\n  b-2: needs sign-in\nRun /mcp to fix.`)).toEqual([
      "mcp server demo: failed",
      "mcp server b-2: needs sign-in",
    ]);
    expect(redactNotice(`MCP failed to load: ${secret}`)).toEqual(["mcp: failed to load"]);
    await h.stop();
    expect(filesContaining(h.root, secret)).toEqual([]);
  });

  it("empty headers, env and args equal absent ones (no reopen on PATCH)", async () => {
    expect(checkMcpServers({ a: { url: "http://h/mcp", headers: {} }, b: { type: "stdio", command: "x", args: [], env: {} } })).toEqual({
      a: { type: "http", url: "http://h/mcp" },
      b: { type: "stdio", command: "x" },
    });
    const demo = await demoServer();
    const { h, opens } = await harness();
    const agent = await h.agents.create({ cwd: h.repo, model: "faux/lead", mcpServers: { demo: { url: demo.url } } });
    await h.agents.send(agent.id, "hi");
    await h.host.settle();
    const opened = opens.length;
    await h.agents.update(agent.id, { mcpServers: { demo: { url: demo.url, headers: {} } } });
    expect(opens).toHaveLength(opened);
  });

  it("runs a stdio server with env, and stops its process when the agent is deleted", async () => {
    const { h } = await harness();
    const script = path.resolve(import.meta.dirname, "../fixtures/mcp-stdio-server.mjs");
    const agent = await h.agents.create({
      cwd: h.repo,
      model: "faux/mcp",
      modeId: "full",
      mcpServers: { demo: { type: "stdio", command: process.execPath, args: [script], env: { DEMO_ENV: "from-env" } } },
    });
    await h.agents.send(agent.id, "go");
    await h.host.settle();
    const last = h.viewsOf("mcp").at(-1)!.last;
    expect(last).toMatchObject({ role: "toolResult", toolName: "mcp__demo__ping", isError: false });
    const match = /pong (\d+) from-env/.exec(last.text);
    expect(match, last.text).not.toBeNull();
    const pid = Number(match![1]);
    const alive = () => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    expect(alive()).toBe(true);
    await h.agents.delete(agent.id);
    await waitFor(() => !alive());
  });
});

describe("declarative mcpServers over HTTP (real daemon)", { timeout: 60_000 }, () => {
  const root = path.resolve(import.meta.dirname, "../..");

  async function freePort(): Promise<number> {
    const server = createNetServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as { port: number };
    await new Promise((resolve) => server.close(resolve));
    return port;
  }

  async function daemon() {
    const dir = mkdtempSync(path.join(os.tmpdir(), "pimon-mcp-"));
    const port = await freePort();
    const child: ChildProcess = spawn(process.execPath, ["--import", "tsx", "daemon/main.ts"], {
      cwd: root,
      env: { ...process.env, PIMON_HOME: dir, PIMON_PORT: String(port), PIMON_BRAINS: "test/fixtures/scripted-brains.ts" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    child.stdout!.on("data", (chunk) => (out += chunk));
    child.stderr!.on("data", (chunk) => (out += chunk));
    cleanups.push(async () => {
      if (child.exitCode === null) {
        const exited = new Promise((resolve) => child.once("exit", resolve));
        child.kill("SIGKILL");
        await exited;
      }
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    });
    await waitFor(() => out.includes("recovered:") || child.exitCode !== null, 20_000);
    if (child.exitCode !== null) throw new Error(out);
    const token = readFileSync(path.join(dir, "token"), "utf8").trim();
    const call = (method: string, route: string, body?: unknown) =>
      fetch(`http://127.0.0.1:${port}${route}`, {
        method,
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }),
      });
    return { dir, call, output: () => out };
  }

  it("400 for bad mcpServers, no secret in GET or on disk, 409 for a change mid-turn, 200 for the same servers", async () => {
    const demo = await demoServer();
    const { dir, call, output } = await daemon();
    const secret = `tok-${randomUUID()}`;
    const servers = { demo: { url: demo.url, headers: { Authorization: `Bearer ${secret}` } } };

    for (const [label, mcpServers] of badServers(demo.url)) {
      const res = await call("POST", "/agents", { cwd: dir, model: "faux/lead", mcpServers });
      expect(res.status, label).toBe(400);
      const text = await res.text();
      expect(text, label).not.toContain(SECRET_IN_ERROR);
      expect(text, label).not.toContain("whoami");
    }
    for (const json of PROTO_BODIES) {
      expect((await call("POST", "/agents", `{"cwd":${JSON.stringify(dir)},"model":"faux/lead","mcpServers":${json}}`)).status, json).toBe(400);
    }

    const createdRes = await call("POST", "/agents", { cwd: dir, model: "faux/mcp", mcpServers: servers });
    expect(createdRes.status).toBe(200);
    const created = (await createdRes.json()) as { id: string };
    for (const [label, mcpServers] of badServers(demo.url).slice(0, 6)) {
      expect((await call("PATCH", `/agents/${created.id}`, { mcpServers })).status, label).toBe(400);
    }
    expect((await call("PATCH", `/agents/${created.id}`, `{"mcpServers":${PROTO_BODIES[0]}}`)).status).toBe(400);

    // The turn waits on approval for the MCP tool (default mode).
    expect((await call("POST", `/agents/${created.id}/send`, { text: "go" })).status).toBe(200);
    const pending = await (async () => {
      for (let i = 0; i < 250; i++) {
        const info = (await (await call("GET", `/agents/${created.id}`)).json()) as { pendingPermissions: Array<{ id: string; name: string }> };
        if (info.pendingPermissions[0]) return info.pendingPermissions[0];
        await new Promise((resolve) => setTimeout(resolve, 40));
      }
      throw new Error(`no pending permission:\n${output()}`);
    })();
    expect(pending.name).toBe("mcp__demo__ping");
    expect((await call("PATCH", `/agents/${created.id}`, { title: "should-not-stick", mcpServers: { demo: { url: demo.url } } })).status).toBe(409);
    expect((await call("PATCH", `/agents/${created.id}`, { mcpServers: servers })).status).toBe(200);
    expect((await call("POST", `/agents/${created.id}/permissions/${pending.id}`, { behavior: "allow" })).status).toBe(200);
    await waitFor(() => demo.seen.pings === 1);
    expect(demo.seen.auth).toContain(`Bearer ${secret}`);

    const detailText = await (await call("GET", `/agents/${created.id}`)).text();
    expect(detailText).not.toContain(secret);
    expect(detailText).not.toContain("mcpServers");
    expect(detailText).not.toContain("should-not-stick");
    expect(await (await call("GET", "/agents")).text()).not.toContain(secret);
    // Idle again (once the turn's last model call ends): the rotation goes through over HTTP too.
    let status = 0;
    for (let i = 0; i < 100; i++) {
      status = (await call("PATCH", `/agents/${created.id}`, { mcpServers: { demo: { url: demo.url, headers: { Authorization: "Bearer rotated" } } } })).status;
      if (status !== 409) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(status).toBe(200);
    expect(filesContaining(dir, secret)).toEqual([]);
    expect(output()).not.toContain(secret);
  });
});
