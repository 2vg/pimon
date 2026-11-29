// E2E tests for daemon-to-daemon federation:
// - Peer registration, ping, token redaction
// - Transparent remote proxy for agents, models, RPCs, and SSE streams
// - Federated views (/federation/agents, /federation/models)
// - EventBus bridging (`peer/<name>/<topic>`) with loop prevention
// - A local plugin driving a peer through `ctx.peers` (list/ping/models/agents/rpc/publish)
import { type ChildProcess, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { PimonClient } from "../../sdk/client.ts";

const ROOT = path.resolve(import.meta.dirname, "../..");
const children: ChildProcess[] = [];
const dirs: string[] = [];

afterEach(() => {
  for (const child of children.splice(0)) if (child.exitCode === null) child.kill("SIGKILL");
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tmpDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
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

async function waitFor<T>(probe: () => Promise<T | undefined | false> | T | undefined | false, ms = 10_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const val = await probe();
    if (val) return val;
    if (Date.now() > deadline) throw new Error("Timed out waiting for condition");
    await new Promise((r) => setTimeout(r, 60));
  }
}

async function startDaemon(
  home: string,
  port: number,
  env: Record<string, string> = {},
): Promise<{ child: ChildProcess; client: PimonClient; token: string; url: string; output: () => string }> {
  const child = spawn(process.execPath, ["--import", "tsx", "daemon/main.ts"], {
    cwd: ROOT,
    env: { ...process.env, PIMON_HOME: home, PIMON_PORT: String(port), ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  children.push(child);
  let out = "";
  child.stdout!.on("data", (c) => (out += c));
  child.stderr!.on("data", (c) => (out += c));
  const deadline = Date.now() + 15_000;
  while (!out.includes("recovered:")) {
    if (Date.now() > deadline || child.exitCode !== null) throw new Error(`Daemon failed to start:\n${out}`);
    await new Promise((r) => setTimeout(r, 50));
  }
  const token = readFileSync(path.join(home, "token"), "utf8").trim();
  const url = `http://127.0.0.1:${port}`;
  return { child, client: new PimonClient({ baseUrl: url, token }), token, url, output: () => out };
}

describe("daemon-to-daemon federation", { timeout: 45_000 }, () => {
  it("proxies remote agents/models/RPCs, bridges events without loops, drives remote agents, and serves ctx.peers", async () => {
    const localHome = tmpDir("pimon-fed-local-");
    const remoteHome = tmpDir("pimon-fed-remote-");
    const remoteWork = tmpDir("pimon-fed-work-");

    const scriptedModelsUrl = new URL("../../host/scripted-models.ts", import.meta.url).href;

    // Remote scripted brain: simply echoes with a remote tag.
    const remoteBrains = path.join(remoteHome, "brains.mjs");
    writeFileSync(
      remoteBrains,
      `import { say } from ${JSON.stringify(scriptedModelsUrl)};
export const brains = {
  worker(view) {
    return say("REMOTE_RESULT:" + view.last.text);
  },
};\n`,
    );

    // Remote plugin exposing a custom RPC to verify cross-daemon RPC proxying.
    const remotePlugin = path.join(remoteHome, "echo-plugin.mjs");
    writeFileSync(
      remotePlugin,
      `export default {
  name: "echo",
  apiVersion: 1,
  start(ctx) {
    ctx.rpc.handle("echo.ping", (input) => ({ echoed: input, fromNode: ctx.node.name }));
    return {};
  },
};\n`,
    );
    writeFileSync(
      path.join(remoteHome, "settings.json"),
      JSON.stringify({ nodeName: "gpu-box", plugins: ["./echo-plugin.mjs"] }),
    );

    // Local scripted brain: plain agent so the federated agents view has a local entry.
    const localBrains = path.join(localHome, "brains.mjs");
    writeFileSync(
      localBrains,
      `import { say } from ${JSON.stringify(scriptedModelsUrl)};
export const brains = {
  coordinator(view) {
    return say("LOCAL:" + view.last.text);
  },
};
`,
    );

    // Local plugin exercising the full `ctx.peers` surface; results come back through one RPC.
    writeFileSync(
      path.join(localHome, "peerprobe-plugin.mjs"),
      `export default {
  name: "peerprobe",
  apiVersion: 1,
  start(ctx) {
    ctx.rpc.handle("peerprobe.run", async () => {
      const list = ctx.peers.list();
      const got = ctx.peers.get("gpu-box");
      const missing = ctx.peers.get("nope");
      const pinged = await ctx.peers.ping("gpu-box");
      const models = await ctx.peers.models("gpu-box");
      const agents = await ctx.peers.agents("gpu-box").list();
      const rpc = await ctx.peers.rpc("gpu-box", "echo.ping", { via: "plugin" });
      const published = await ctx.peers.publish("gpu-box", "probe/hello", { n: 1 });
      return { list, got, missing, pinged, models, agents, rpc, published };
    });
    return {};
  },
};
`,
    );
    writeFileSync(
      path.join(localHome, "settings.json"),
      JSON.stringify({ nodeName: "laptop", plugins: ["./peerprobe-plugin.mjs"] }),
    );

    const [localPort, remotePort] = [await freePort(), await freePort()];
    const [local, remote] = await Promise.all([
      startDaemon(localHome, localPort, { PIMON_BRAINS: localBrains }),
      startDaemon(remoteHome, remotePort, { PIMON_BRAINS: remoteBrains }),
    ]);

    // 1. Register remote as a peer on local with event bridging
    const added = await local.client.peers.add({
      name: "gpu-box",
      url: remote.url,
      token: remote.token,
      bridgeEvents: ["work/#", "peer/#"],
    });
    expect(added.name).toBe("gpu-box");
    expect((added as unknown as Record<string, unknown>).token).toBeUndefined();

    // 2. Ping peer & verify node identity and token redaction
    const pinged = await local.client.peers.ping("gpu-box");
    expect(pinged).toMatchObject({ name: "gpu-box", status: "online", nodeName: "gpu-box" });
    expect(pinged.latencyMs).toBeGreaterThanOrEqual(0);
    expect(JSON.stringify(await local.client.peers.list())).not.toContain(remote.token);

    // 3. Proxy RPC & federation model discovery
    const rpcRes = await local.client.peers.rpc<{ echoed: { hello: string }; fromNode: string }>("gpu-box", "echo.ping", {
      hello: "world",
    });
    expect(rpcRes).toEqual({ echoed: { hello: "world" }, fromNode: "gpu-box" });

    const fedModels = await local.client.peers.federationModels();
    expect(fedModels.errors).toEqual({});
    expect(fedModels.models.some((m) => m.peer === "local" && m.model.ref === "faux/coordinator")).toBe(true);
    expect(fedModels.models.some((m) => m.peer === "gpu-box" && m.model.ref === "faux/worker")).toBe(true);

    // 4. Event bridge: remote event arrives on local bus under `peer/gpu-box/...` with trust "external";
    //    `peer/...` events on remote are ignored (loop prevention).
    await new Promise((r) => setTimeout(r, 250));
    await remote.client.events.publish("work/done", { job: 42 });
    await remote.client.events.publish("peer/other/loop", { shouldSkip: true });
    const bridged = await waitFor(async () => {
      const log = await local.client.events.log({ topic: "peer/gpu-box/#" });
      return log.find((e) => e.topic === "peer/gpu-box/work/done");
    });
    expect(bridged.trust).toBe("external");
    expect(bridged.payload).toMatchObject({ peer: "gpu-box", remoteTopic: "work/done", payload: { job: 42 } });
    const loopEvents = await local.client.events.log({ topic: "peer/gpu-box/peer/#" });
    expect(loopEvents).toHaveLength(0);

    // 5. Drive a remote agent directly through the peers API and wait for its output.
    const viaPeer = local.client.peers.agents("gpu-box");
    const remoteCreated = await viaPeer.create({
      model: "faux/worker",
      cwd: remoteWork,
      title: "remote-task",
      prompt: "build-feature-x",
      modeId: "full",
    });
    const remoteOut = await waitFor(async () => {
      const info = await viaPeer.get(remoteCreated.id);
      if (!info || info.status !== "idle") return false;
      const timeline = info.timeline ?? [];
      return ([...timeline].reverse().find((t) => t.item?.type === "assistant_message")?.item?.text as string | undefined) || false;
    });
    expect(remoteOut).toContain("REMOTE_RESULT:build-feature-x");

    // A plain local agent, so the federated view has both sides.
    const localAgent = await local.client.agents.create({
      model: "faux/coordinator",
      cwd: localHome,
      modeId: "full",
      prompt: "hi",
    });

    // 6. Federated agents view shows the local agent and the remote worker
    const fedAgents = await local.client.peers.federationAgents();
    expect(fedAgents.errors).toEqual({});
    expect(fedAgents.agents.some((a) => a.peer === "local" && a.agent.id === localAgent.id)).toBe(true);
    expect(fedAgents.agents.some((a) => a.peer === "gpu-box" && a.agent.id === remoteCreated.id && a.agent.title === "remote-task")).toBe(
      true,
    );

    // 6a. A local plugin reaches the peer through `ctx.peers` (list/get/ping/models/agents/rpc/publish).
    //     Runs before 6b deletes the remote worker so `agents` still sees it.
    const probe = await local.client.rpc<{
      list: Array<{ name: string; status: string; enabled: boolean }>;
      got: { name: string; nodeName?: string } | null;
      missing: unknown;
      pinged: { name: string; status: string; nodeName?: string };
      models: Array<{ ref: string }>;
      agents: Array<{ id: string; title?: string }>;
      rpc: { echoed: { via: string }; fromNode: string };
      published: { topic: string; payload: unknown };
    }>("peerprobe.run", {});
    expect(probe.list).toHaveLength(1);
    expect(probe.list[0]).toMatchObject({ name: "gpu-box", enabled: true });
    expect(JSON.stringify(probe)).not.toContain(remote.token);
    expect(probe.got).toMatchObject({ name: "gpu-box" });
    expect(probe.missing).toBeNull();
    expect(probe.pinged).toMatchObject({ name: "gpu-box", status: "online", nodeName: "gpu-box" });
    expect(probe.models.some((m) => m.ref === "faux/worker")).toBe(true);
    expect(probe.agents.some((a) => a.id === remoteCreated.id && a.title === "remote-task")).toBe(true);
    expect(probe.rpc).toEqual({ echoed: { via: "plugin" }, fromNode: "gpu-box" });
    expect(probe.published).toMatchObject({ topic: "probe/hello", payload: { n: 1 } });
    const onRemote = await waitFor(async () => (await remote.client.events.log({ topic: "probe/hello" })).find((e) => e.topic === "probe/hello"));
    expect(onRemote.payload).toEqual({ n: 1 });

    // 6b. SDK 1.2 routes, locally and through /peers/:name: archive → unarchive → delete.
    const remoteWorker = remoteCreated;
    await viaPeer.archive(remoteWorker.id);
    expect((await viaPeer.unarchive(remoteWorker.id)).archivedAt).toBeNull();
    expect(await viaPeer.delete(remoteWorker.id)).toEqual({ deleted: true });
    expect(await viaPeer.delete(remoteWorker.id)).toEqual({ deleted: false });
    expect(await viaPeer.get(remoteWorker.id)).toBeNull();
    expect(await local.client.agents.delete("agent-nope")).toEqual({ deleted: false });
    await expect(local.client.agents.unarchive("agent-nope")).rejects.toThrow("not found");

    // Clean shutdown
    await Promise.all([local.client.shutdown(), remote.client.shutdown()]);
  });
});
