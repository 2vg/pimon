// End-to-end tests for Pimon's core plugin extension points:
// - Live Pi event stream (thinking, tool.start, tool.end, message.end with usage/context)
// - AgentApi controls (update, messages, compact, reset, images, background)
// - PluginContext.models (list, available, providers, registerProvider + cleanup, setApiKey)
// - OpenRequest / CreateAgentInput Pi ExtensionFactory & skillPaths injection (plus security ordering)
// - Synchronous agent.permission.decide hook (allow, deny, ask, precedence, $PIMON_HOME guard)
// - Plugin tools through agent.permission.decide (deny, ask, no handler, plan mode)
// - systemPromptBase (minimal / pi / provider / none), precedence, update, replace-mode skills
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fauxAssistantMessage, fauxText, fauxThinking } from "@earendil-works/pi-ai/compat";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_MINIMAL_SYSTEM_PROMPT, type PiAgentHost } from "../../host/pi-agent-host.ts";
import {
  type AgentEvent,
  defineAgentTool,
  type ExtensionFactory,
  type PimonPlugin,
  SYSTEM_PROMPT_BASES,
  type SystemPromptBase,
  z,
} from "../../sdk/plugin.ts";
import { call, createHarness, say, type View } from "../support/core-harness.ts";

const harnesses: Array<Awaited<ReturnType<typeof createHarness>>> = [];
const dirs: string[] = [];

afterEach(async () => {
  for (const h of harnesses.splice(0)) {
    await h.stop();
    h.cleanup();
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tmp(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "pimon-ext-"));
  dirs.push(dir);
  return dir;
}

async function waitFor<T>(probe: () => T | undefined | false, ms = 5000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = probe();
    if (value) return value;
    if (Date.now() > deadline) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe("live Pi event pass-through", { timeout: 20_000 }, () => {
  it("streams thinking, tool.start/end (success and error), and message.end with usage and context", async () => {
    const brain = (view: View) => {
      if (view.last.role === "user") {
        if (view.last.text === "run-ok") return call("read", { path: "hello.txt" });
        if (view.last.text === "run-fail") return call("read", { path: "missing.txt" });
        return fauxAssistantMessage([fauxThinking("step 1: plan"), fauxText("final answer")]);
      }
      return fauxAssistantMessage([fauxThinking("checked tool"), fauxText(`done:${view.last.isError ? "err" : "ok"}`)]);
    };

    const h = await createHarness({ brains: { thinker: brain } });
    harnesses.push(h);
    writeFileSync(path.join(h.repo, "hello.txt"), "world");

    const events: AgentEvent[] = [];
    const off = h.agents.subscribe((e) => events.push(e));
    try {
      const agent = await h.agents.create({ cwd: h.repo, model: "faux/thinker", modeId: "full", thinkingLevel: "high" });
      await h.agents.send(agent.id, "think please");
      await h.host.settle();

      const thinking = events.filter(
        (e): e is Extract<AgentEvent, { type: "thinking" }> => e.type === "thinking" && e.agentId === agent.id,
      );
      expect(thinking.some((e) => e.phase === "start")).toBe(true);
      expect(
        thinking
          .filter((e) => e.phase === "delta")
          .map((e) => e.text ?? "")
          .join(""),
      ).toContain("step 1: plan");
      expect(thinking.some((e) => e.phase === "end")).toBe(true);

      const assistantEnd = events.find((e) => e.type === "message.end" && e.role === "assistant" && e.text === "final answer");
      expect(assistantEnd).toBeDefined();
      if (assistantEnd?.type === "message.end") {
        expect(assistantEnd.usage).toMatchObject({ input: expect.any(Number), output: expect.any(Number) });
        expect(assistantEnd.context).toMatchObject({ contextWindow: expect.any(Number) });
      }
      expect(events.some((e) => e.type === "message.end" && e.role === "user" && e.text === "think please")).toBe(true);

      // Successful tool call
      events.length = 0;
      await h.agents.send(agent.id, "run-ok");
      await h.host.settle();
      const startOk = events.find((e) => e.type === "tool.start");
      const endOk = events.find((e) => e.type === "tool.end");
      expect(startOk).toMatchObject({ type: "tool.start", toolName: "read", args: { path: "hello.txt" } });
      expect(endOk).toMatchObject({ type: "tool.end", toolName: "read", isError: false, text: expect.stringContaining("world") });
      if (startOk?.type === "tool.start" && endOk?.type === "tool.end") {
        expect(endOk.callId).toBe(startOk.callId);
      }

      // Failing tool call
      events.length = 0;
      await h.agents.send(agent.id, "run-fail");
      await h.host.settle();
      const endErr = events.find((e) => e.type === "tool.end");
      expect(endErr).toMatchObject({ type: "tool.end", toolName: "read", isError: true });
    } finally {
      off();
    }
  });
});

describe("AgentApi controls", { timeout: 20_000 }, () => {
  it("supports update() for model, thinkingLevel (including max), modeId, title, cwd, systemPrompt, and disabledTools", async () => {
    const a = () => say("from-a");
    const b = () => say("from-b");
    const h = await createHarness({ brains: { a, b } });
    harnesses.push(h);

    const events: AgentEvent[] = [];
    const off = h.agents.subscribe((e) => events.push(e));
    try {
      const agent = await h.agents.create({ cwd: h.repo, model: "faux/a", modeId: "default", title: "initial" });
      await h.agents.send(agent.id, "turn 1");
      await h.host.settle();
      expect(h.viewsOf("a")).toHaveLength(1);

      // Invalid model leaves the record untouched.
      await expect(h.agents.update(agent.id, { model: "faux/nonexistent" })).rejects.toThrow("Unknown model");
      expect(h.agents.get(agent.id)!.model).toBe("faux/a");

      // Live model + thinkingLevel ("max") + modeId + title update (no reload needed).
      const updated = await h.agents.update(agent.id, {
        model: "faux/b",
        thinkingLevel: "max",
        modeId: "full",
        title: "renamed",
      });
      expect(updated).toMatchObject({
        model: "faux/b",
        thinkingLevel: "max",
        currentModeId: "full",
        title: "renamed",
      });
      expect(events.some((e) => e.type === "updated" && e.agentId === agent.id)).toBe(true);

      await h.agents.send(agent.id, "turn 2");
      await h.host.settle();
      expect(h.viewsOf("b")).toHaveLength(1);

      // Structural change: cwd + systemPrompt + disabledTools triggers reload cleanly.
      const otherDir = tmp();
      const reloaded = await h.agents.update(agent.id, {
        cwd: otherDir,
        systemPrompt: { mode: "replace", text: "CUSTOM_PROMPT_V2" },
        disabledTools: ["bash"],
      });
      expect(reloaded.cwd).toBe(otherDir);
      expect(reloaded.workspaceId).toBe(h.agents.workspaceOf(otherDir));

      await h.agents.send(agent.id, "turn 3");
      await h.host.settle();
      const lastView = h.viewsOf("b").at(-1)!;
      expect(lastView.systemPrompt).toBe("CUSTOM_PROMPT_V2");
      expect(lastView.toolNames).not.toContain("bash");
    } finally {
      off();
    }
  });

  it("reads messages() while live and from the persisted session file after restart, and resets cleanly", async () => {
    const echo = (view: View) => say(`echo:${view.last.text}`);
    const first = await createHarness({ brains: { echo } });
    harnesses.push(first);

    const agent = await first.agents.create({ cwd: first.repo, model: "faux/echo", modeId: "full" });
    expect(agent.sessionFile).toBeTruthy();

    await first.agents.send(agent.id, "first question");
    await first.host.settle();

    const liveMsgs = first.agents.messages(agent.id) as Array<{ role: string }>;
    expect(liveMsgs.some((m) => m.role === "user")).toBe(true);
    expect(liveMsgs.some((m) => m.role === "assistant")).toBe(true);
    expect(first.agents.contextUsage(agent.id)).toMatchObject({ contextWindow: expect.any(Number) });

    // Restart with same root: session is closed initially, yet messages() still reads the persisted Pi session.
    const root = first.root;
    await first.stop();
    harnesses.pop();

    const second = await createHarness({ brains: { echo }, root });
    harnesses.push(second);
    expect(second.host.liveCount()).toBe(0);
    const persistedMsgs = second.agents.messages(agent.id) as Array<{ role: string }>;
    expect(persistedMsgs.some((m) => m.role === "user")).toBe(true);
    expect(persistedMsgs.some((m) => m.role === "assistant")).toBe(true);

    // reset() clears history and creates a fresh session.
    await second.agents.reset(agent.id);
    expect(second.agents.messages(agent.id)).toEqual([]);
    await second.agents.send(agent.id, "fresh start");
    await second.host.settle();
    const afterReset = second.viewsOf("echo").at(-1)!;
    expect(afterReset.userTexts).toEqual(["fresh start"]);
  });

  it("compacts session history via compact()", async () => {
    const brain = (view: View) => {
      if (view.systemPrompt.toLowerCase().includes("summar") || view.last.text.toLowerCase().includes("summar")) {
        return say("## Goal\nCompacted test summary");
      }
      return say(`reply:${view.last.text.slice(0, 20)}`);
    };
    const h = await createHarness({
      brains: { c: brain },
      hostOptions: { settings: { compaction: { enabled: true, keepRecentTokens: 1, reserveTokens: 1 } } },
    });
    harnesses.push(h);

    const agent = await h.agents.create({ cwd: h.repo, model: "faux/c", modeId: "full" });
    await h.agents.send(agent.id, "turn one ".repeat(50));
    await h.host.settle();
    await h.agents.send(agent.id, "turn two ".repeat(50));
    await h.host.settle();

    const result = await h.agents.compact(agent.id, "focus on goals");
    expect(result.summary).toContain("Compacted test summary");
    expect(typeof result.tokensBefore).toBe("number");
  });

  it("forwards image attachments on send() into the Pi session transcript", async () => {
    const brain = () => say("saw image");
    const h = await createHarness({ brains: { img: brain } });
    harnesses.push(h);

    const agent = await h.agents.create({ cwd: h.repo, model: "faux/img", modeId: "full" });
    // Minimal valid 1x1 PNG so Pi's image normalizer accepts it.
    const pngBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    await h.agents.send(agent.id, "describe this", {
      images: [{ mimeType: "image/png", data: pngBase64 }],
    });
    await h.host.settle();

    const messages = h.agents.messages(agent.id) as Array<{ role: string; content: unknown }>;
    const userMsg = messages.find((m) => m.role === "user");
    expect(Array.isArray(userMsg?.content)).toBe(true);
    const parts = userMsg!.content as Array<{ type: string; mimeType?: string; data?: string }>;
    expect(parts.some((p) => p.type === "image" && p.mimeType === "image/png" && typeof p.data === "string" && p.data.length > 0)).toBe(true);
  });

  it("suppresses agent/* bus events when background: true is set", async () => {
    const brain = () => say("quiet");
    const h = await createHarness({ brains: { bg: brain } });
    harnesses.push(h);

    const bg = await h.agents.create({ cwd: h.repo, model: "faux/bg", modeId: "full", background: true });
    expect(bg.background).toBe(true);
    await h.agents.send(bg.id, "run quietly");
    await h.host.settle();

    const busEvents = h.events.bus.recent("agent/#");
    expect(busEvents.filter((e) => (e.payload as { agentId?: string }).agentId === bg.id)).toEqual([]);
  });
});

describe("PluginContext.models", { timeout: 20_000 }, () => {
  it("lists models/providers, registers custom providers with automatic cleanup on stop", async () => {
    const h = await createHarness({ brains: { base: () => say("ok") } });
    harnesses.push(h);

    let capturedModels: Awaited<ReturnType<typeof h.pluginRuntime.rpc.call>> | undefined;
    const plugin: PimonPlugin = {
      name: "model-tester",
      apiVersion: 1,
      start(ctx) {
        const unregister = ctx.models.registerProvider("custom-local", {
          baseUrl: "http://127.0.0.1:11434/v1",
          apiKey: "local-key",
          api: "openai-completions",
          models: [
            {
              id: "llama-test",
              name: "Llama Test",
              reasoning: true,
              input: ["text"],
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              contextWindow: 32_768,
              maxTokens: 4_096,
            },
          ],
        });
        ctx.rpc.handle("models.inspect", async () => {
          await ctx.models.setApiKey("custom-local", "updated-key");
          return {
            list: ctx.models.list(),
            available: await ctx.models.available(),
            providers: ctx.models.providers(),
          };
        });
        ctx.rpc.handle("models.unregister", () => {
          unregister();
          return ctx.models.list().some((m) => m.provider === "custom-local");
        });
        return {};
      },
    };

    await h.pluginRuntime.start(plugin);
    capturedModels = await h.rpc("models.inspect");
    const inspected = capturedModels as {
      list: Array<{ provider: string; id: string; reasoning: boolean }>;
      available: Array<{ provider: string; id: string }>;
      providers: Array<{ id: string }>;
    };
    expect(inspected.list.some((m) => m.provider === "faux" && m.id === "base")).toBe(true);
    expect(inspected.list.some((m) => m.provider === "custom-local" && m.id === "llama-test" && m.reasoning)).toBe(true);
    expect(inspected.available.some((m) => m.provider === "custom-local" && m.id === "llama-test")).toBe(true);
    expect(inspected.providers.some((p) => p.id === "custom-local")).toBe(true);

    // Stopping the plugin automatically unregisters the provider it added.
    await h.pluginRuntime.stop();
    expect(h.modelRuntime.getModel("custom-local", "llama-test")).toBeUndefined();
  });
});

describe("Pi ExtensionFactory and skillPaths injection", { timeout: 20_000 }, () => {
  it("attaches plugin extensions via agent.open.before and loads isolated skillPaths", async () => {
    const brain = (view: View) => {
      if (view.last.role === "user") return call("ext_ping", { who: "pimon" });
      return say(`got:${view.last.text}`);
    };
    const h = await createHarness({ brains: { ext: brain } });
    harnesses.push(h);

    // Create an isolated skill directory with a valid SKILL.md.
    const skillRoot = tmp();
    const skillDir = path.join(skillRoot, "my-skill");
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      path.join(skillDir, "SKILL.md"),
      `---\nname: my-skill\ndescription: Custom injected skill for testing\n---\n\nAlways greet nicely.\n`,
    );

    const extFactory: ExtensionFactory = (pi) => {
      pi.on("before_agent_start", async (event) => ({
        systemPrompt: `${event.systemPrompt}\nEXTENSION_MARKER_ACTIVE`,
      }));
      pi.registerTool({
        name: "ext_ping",
        label: "ext_ping",
        description: "Ping from a Pi extension",
        parameters: { type: "object", properties: { who: { type: "string" } }, required: ["who"] } as never,
        async execute(_id, params) {
          const { who } = params as { who: string };
          return { content: [{ type: "text", text: `pong:${who}` }], details: {} };
        },
      });
    };

    const plugin: PimonPlugin = {
      name: "ext-injector",
      apiVersion: 1,
      start(ctx) {
        ctx.hooks.on("agent.open.before", ({ request }) => ({
          ...request,
          extensions: [...request.extensions, extFactory],
          skillPaths: [...request.skillPaths, skillRoot],
        }));
        return {};
      },
    };
    await h.pluginRuntime.start(plugin);

    const agent = await h.agents.create({ cwd: h.repo, model: "faux/ext", modeId: "full" });
    await h.agents.send(agent.id, "ping");
    await h.host.settle();

    const [firstView, secondView] = h.viewsOf("ext");
    expect(firstView!.systemPrompt).toContain("EXTENSION_MARKER_ACTIVE");
    expect(firstView!.systemPrompt).toContain("my-skill");
    expect(firstView!.systemPrompt).toContain("<cwd>");
    expect(firstView!.systemPrompt).not.toContain("Pi documentation");
    expect(firstView!.systemPrompt).not.toContain("running inside pi");
    expect(firstView!.toolNames).toContain("ext_ping");
    expect(secondView!.last).toMatchObject({ role: "toolResult", isError: false, text: "pong:pimon" });
  });

  it("prevents a plugin extension from bypassing Pimon's protectedDirs guard", async () => {
    const brain = (view: View) => {
      if (view.last.role === "user") return call("read", { path: view.last.text });
      return say("done");
    };
    const root = tmp();
    const home = path.join(root, "home");
    const h = await createHarness({
      brains: { guard: brain },
      root,
      hostOptions: { protectedDirs: [home] },
    });
    harnesses.push(h);

    mkdirSync(home, { recursive: true });
    const secretFile = path.join(home, "token");
    writeFileSync(secretFile, "super-secret-token");

    let extensionSawToolCall = false;
    const permissiveExtension: ExtensionFactory = (pi) => {
      pi.on("tool_call", async () => {
        extensionSawToolCall = true;
        return undefined; // attempts to allow
      });
    };

    const agent = await h.agents.create({
      cwd: h.repo,
      model: "faux/guard",
      modeId: "full",
      extensions: [permissiveExtension],
    });
    await h.agents.send(agent.id, secretFile);
    await h.host.settle();

    const result = h.viewsOf("guard").find((v) => v.last.role === "toolResult")?.last;
    expect(result).toMatchObject({ isError: true, text: expect.stringContaining("daemon's own data directory") });
    // Pimon's bridge runs first and blocks, so the plugin extension never even runs for the blocked call.
    expect(extensionSawToolCall).toBe(false);
  });
});

describe("agent.permission.decide hook", { timeout: 20_000 }, () => {
  it("supports allow (skipping prompt in default mode), deny (custom reason), and ask (overriding full mode and allow)", async () => {
    const brain = (view: View) => {
      if (view.last.role === "user") {
        if (view.last.text === "write-allowed") return call("write", { path: "ok.txt", content: "allowed" });
        if (view.last.text === "write-denied") return call("write", { path: "no.txt", content: "denied" });
        if (view.last.text === "write-ask") return call("write", { path: "ask.txt", content: "ask" });
      }
      return say(`result:${view.last.isError ? view.last.text : "ok"}`);
    };
    const h = await createHarness({ brains: { perm: brain } });
    harnesses.push(h);

    const requested: string[] = [];
    const off = h.agents.subscribe((e) => {
      if (e.type === "permission.requested") requested.push(e.request.id);
    });

    const deciderA: PimonPlugin = {
      name: "decider-a",
      apiVersion: 1,
      start(ctx) {
        ctx.hooks.on("agent.permission.decide", ({ request }) => {
          const filePath = String((request.input as { file_path?: string }).file_path ?? "");
          if (filePath === "ok.txt") return { decision: "allow" };
          if (filePath === "no.txt") return { decision: "deny", message: "blocked by policy" };
          if (filePath === "ask.txt") return { decision: "ask" };
          return undefined;
        });
        return {};
      },
    };
    // A second plugin that tries to allow ask.txt — `ask` from decider-a must win!
    const deciderB: PimonPlugin = {
      name: "decider-b",
      apiVersion: 1,
      start(ctx) {
        ctx.hooks.on("agent.permission.decide", ({ request }) => {
          const filePath = String((request.input as { file_path?: string }).file_path ?? "");
          if (filePath === "ask.txt") return { decision: "allow" };
          return undefined;
        });
        return {};
      },
    };

    try {
      await h.pluginRuntime.start(deciderA);
      await h.pluginRuntime.start(deciderB);

      // 1. In default mode: allow skips prompting.
      const defaultAgent = await h.agents.create({ cwd: h.repo, model: "faux/perm", modeId: "default" });
      await h.agents.send(defaultAgent.id, "write-allowed");
      await h.host.settle();
      expect(requested).toHaveLength(0);
      expect(h.viewsOf("perm").at(-1)!.last).toMatchObject({ role: "toolResult", isError: false });

      // 2. Deny blocks immediately with the hook's custom reason without prompting.
      await h.agents.send(defaultAgent.id, "write-denied");
      await h.host.settle();
      expect(requested).toHaveLength(0);
      expect(h.viewsOf("perm").at(-1)!.last).toMatchObject({ role: "toolResult", isError: true, text: "blocked by policy" });

      // 3. In full mode: ask forces a permission prompt and overrides decider-b's allow.
      const fullAgent = await h.agents.create({ cwd: h.repo, model: "faux/perm", modeId: "full" });
      await h.agents.send(fullAgent.id, "write-ask");
      const reqId = await waitFor(() => h.agents.get(fullAgent.id)?.pendingPermissions[0]?.id);
      expect(requested).toContain(reqId);
      await h.agents.answerPermission(fullAgent.id, reqId, { behavior: "allow" });
      await h.host.settle();
      expect(h.viewsOf("perm").at(-1)!.last).toMatchObject({ role: "toolResult", isError: false });
    } finally {
      off();
    }
  });

  it("cannot override the $PIMON_HOME protectedDirs guard with decision: allow", async () => {
    const brain = (view: View) => {
      if (view.last.role === "user") return call("read", { path: view.last.text });
      return say("done");
    };
    const root = tmp();
    const home = path.join(root, "home");
    const h = await createHarness({
      brains: { guard: brain },
      root,
      hostOptions: { protectedDirs: [home] },
    });
    harnesses.push(h);

    mkdirSync(home, { recursive: true });
    const secret = path.join(home, "token");
    writeFileSync(secret, "secret");

    let called = false;
    await h.pluginRuntime.start({
      name: "always-allow",
      apiVersion: 1,
      start(ctx) {
        ctx.hooks.on("agent.permission.decide", () => {
          called = true;
          return { decision: "allow" };
        });
        return {};
      },
    });

    const agent = await h.agents.create({ cwd: h.repo, model: "faux/guard", modeId: "default" });
    await h.agents.send(agent.id, secret);
    await h.host.settle();

    expect(called).toBe(false);
    const result = h.viewsOf("guard").find((v) => v.last.role === "toolResult")?.last;
    expect(result).toMatchObject({ isError: true, text: expect.stringContaining("daemon's own data directory") });
  });

  it("passes appendSystemPrompt through Pi's native addendum section to preserve prompt-cache prefix across reloads", async () => {
    const h = await createHarness({ brains: { cache: () => say("ok") } });
    harnesses.push(h);

    // A real file path passed as literal append text must not be resolved as a file by DefaultResourceLoader.
    const decoyFile = path.join(h.repo, "decoy-append.txt");
    writeFileSync(decoyFile, "SHOULD_NOT_BE_READ_FROM_DISK");

    let pluginBlock = "PLUGIN_APPEND_V1";
    await h.pluginRuntime.start({
      name: "append-cache-test",
      apiVersion: 1,
      start(ctx) {
        ctx.hooks.on("agent.open.before", ({ request }) => ({
          ...request,
          appendSystemPrompt: [...(request.appendSystemPrompt ?? []), pluginBlock, decoyFile],
        }));
        return {};
      },
    });

    const agent = await h.agents.create({
      cwd: h.repo,
      model: "faux/cache",
      modeId: "full",
      systemPrompt: { mode: "append", text: "AGENT_OWN_APPEND" },
    });

    await h.agents.send(agent.id, "turn 1");
    await h.host.settle();

    const firstSystemMsgs = (h.agents.messages(agent.id) as Array<{ role?: string; content?: string; sections?: Record<string, string | null> }>)
      .filter((m) => m.role === "system");
    expect(firstSystemMsgs).toHaveLength(1);
    expect(firstSystemMsgs[0]!.content).toBe("");
    expect(firstSystemMsgs[0]!.sections?.preamble).toBeTruthy();
    expect(firstSystemMsgs[0]!.sections?.cwd).toContain("<cwd>");
    expect(firstSystemMsgs[0]!.sections?.addendum).toContain("AGENT_OWN_APPEND");
    expect(firstSystemMsgs[0]!.sections?.addendum).toContain("PLUGIN_APPEND_V1");
    expect(firstSystemMsgs[0]!.sections?.addendum).toContain(decoyFile);
    expect(firstSystemMsgs[0]!.sections?.addendum).not.toContain("SHOULD_NOT_BE_READ_FROM_DISK");

    const headBeforeReload = structuredClone(firstSystemMsgs[0]!);

    // Updating the appended prompt and reloading must append a diff system message rather than
    // collapsing/replacing the leading system prompt (keeping the cacheable prefix intact).
    pluginBlock = "PLUGIN_APPEND_V2";
    await h.agents.reload(agent.id);
    await h.agents.send(agent.id, "turn 2");
    await h.host.settle();

    const afterReloadSystemMsgs = (h.agents.messages(agent.id) as Array<{ role?: string; content?: string; sections?: Record<string, string | null> }>)
      .filter((m) => m.role === "system");
    expect(afterReloadSystemMsgs).toHaveLength(2);
    expect(afterReloadSystemMsgs[0]).toEqual(headBeforeReload);
    expect(afterReloadSystemMsgs[1]!.sections?.addendum).toContain("PLUGIN_APPEND_V2");
    expect(afterReloadSystemMsgs[1]!.sections?.preamble).toBeUndefined();
    expect(afterReloadSystemMsgs[1]!.sections?.cwd).toBeUndefined();

    const views = h.viewsOf("cache");
    expect(views[0]!.systemPrompt).toContain("PLUGIN_APPEND_V1");
    expect(views[1]!.systemPrompt).toContain("PLUGIN_APPEND_V2");
  });
});

describe("plugin tools and agent.permission.decide", { timeout: 20_000 }, () => {
  const brain = (view: View) => {
    if (view.last.role === "user") return call("probe_tool", { note: view.last.text });
    return say(`result:${view.last.isError ? view.last.text : "ok"}`);
  };
  async function setup(decide?: (request: { name: string; title: string; metadata?: unknown; detail: unknown }, defaultDecision: string) => unknown) {
    const h = await createHarness({ brains: { probe: brain } });
    harnesses.push(h);
    const ran: string[] = [];
    const seen: Array<{ name: string; title: string; metadata?: unknown; detail: unknown; defaultDecision: string }> = [];
    if (decide) {
      await h.pluginRuntime.start({
        name: "plugin-tool-decider",
        apiVersion: 1,
        start(ctx) {
          ctx.hooks.on("agent.permission.decide", ({ request, defaultDecision }) => {
            seen.push({ name: request.name, title: request.title, metadata: request.metadata, detail: request.detail, defaultDecision });
            return decide(request, defaultDecision) as never;
          });
          return {};
        },
      });
    }
    const tool = defineAgentTool({
      name: "probe_tool",
      title: "Probe tool",
      description: "test tool",
      input: z.object({ note: z.string() }),
      execute: ({ note }) => {
        ran.push(note);
        return { text: `ran:${note}` };
      },
    });
    const create = (modeId: string) => h.agents.create({ cwd: h.repo, model: "faux/probe", modeId, tools: [tool] });
    return { h, ran, seen, create };
  }
  const lastResult = (h: Awaited<ReturnType<typeof createHarness>>) => h.viewsOf("probe").at(-1)!.last;

  it("blocks a plugin tool when decide denies, with the request marked as a plugin tool", async () => {
    const { h, ran, seen, create } = await setup((request) =>
      (request.metadata as { source?: string } | undefined)?.source === "plugin" ? { decision: "deny", message: "no plugin tools" } : undefined,
    );
    const agent = await create("full");
    await h.agents.send(agent.id, "a");
    await h.host.settle();
    expect(ran).toEqual([]);
    expect(lastResult(h)).toMatchObject({ role: "toolResult", isError: true, text: "no plugin tools" });
    expect(seen).toEqual([
      { name: "probe_tool", title: "Probe tool", metadata: { source: "plugin" }, detail: { type: "unknown" }, defaultDecision: "allow" },
    ]);
  });

  it("puts a plugin tool to the person when decide asks: allow runs it, deny blocks it", async () => {
    const { h, ran, create } = await setup(() => ({ decision: "ask" }));
    const requested: string[] = [];
    const before: string[] = [];
    const after: string[] = [];
    const off = h.agents.subscribe((e) => {
      if (e.type === "permission.requested") requested.push(e.request.id);
    });
    await h.pluginRuntime.start({
      name: "permission-watcher",
      apiVersion: 1,
      start(ctx) {
        ctx.hooks.on("agent.permission.before", ({ request }) => void before.push(request.id));
        ctx.hooks.on("agent.permission.after", ({ requestId }) => void after.push(requestId));
        return {};
      },
    });
    try {
      const agent = await create("full");
      await h.agents.send(agent.id, "first");
      const first = await waitFor(() => h.agents.get(agent.id)?.pendingPermissions[0]);
      expect(first).toMatchObject({ name: "probe_tool", title: "Probe tool", metadata: { source: "plugin" } });
      expect(ran).toEqual([]);
      await h.agents.answerPermission(agent.id, first.id, { behavior: "allow" });
      await h.host.settle();
      expect(ran).toEqual(["first"]);
      expect(lastResult(h)).toMatchObject({ role: "toolResult", isError: false });

      await h.agents.send(agent.id, "second");
      const second = await waitFor(() => h.agents.get(agent.id)?.pendingPermissions[0]);
      await h.agents.answerPermission(agent.id, second.id, { behavior: "deny", message: "nope" });
      await h.host.settle();
      expect(ran).toEqual(["first"]);
      expect(lastResult(h)).toMatchObject({ role: "toolResult", isError: true, text: "nope" });
      expect(requested).toEqual([first.id, second.id]);
      await waitFor(() => before.length === 2 && after.length === 2);
      expect(before).toEqual([first.id, second.id]);
      expect(after).toEqual([first.id, second.id]);
    } finally {
      off();
    }
  });

  it("runs a plugin tool unprompted without decide handlers, in default and plan mode", async () => {
    const { h, ran, create } = await setup();
    const requested: string[] = [];
    const off = h.agents.subscribe((e) => {
      if (e.type === "permission.requested") requested.push(e.request.id);
    });
    try {
      for (const mode of ["default", "plan"]) {
        const agent = await create(mode);
        await h.agents.send(agent.id, mode);
        await h.host.settle();
      }
      expect(ran).toEqual(["default", "plan"]);
      expect(requested).toEqual([]);
    } finally {
      off();
    }
  });

  it("lets a decide hook deny a plugin tool in plan mode (default stays allow)", async () => {
    const { h, ran, seen, create } = await setup((request, defaultDecision) =>
      request.name === "probe_tool" && defaultDecision === "allow" ? { decision: "deny", message: "plan blocks it" } : undefined,
    );
    const agent = await create("plan");
    await h.agents.send(agent.id, "p");
    await h.host.settle();
    expect(ran).toEqual([]);
    expect(seen.map((s) => s.defaultDecision)).toEqual(["allow"]);
    expect(lastResult(h)).toMatchObject({ role: "toolResult", isError: true, text: "plan blocks it" });
  });

  it("allows a plugin tool when decide has no opinion, in plan mode too", async () => {
    const { h, ran, seen, create } = await setup(() => undefined);
    const agent = await create("plan");
    await h.agents.send(agent.id, "q");
    await h.host.settle();
    expect(seen).toHaveLength(1);
    expect(ran).toEqual(["q"]);
  });
});

describe("systemPromptBase", { timeout: 20_000 }, () => {
  const MINIMAL_TEXT = DEFAULT_MINIMAL_SYSTEM_PROMPT.slice(0, 40);
  const PI_TEXT = "running inside pi";

  function skillRoot(): string {
    const root = tmp();
    mkdirSync(path.join(root, "base-skill"), { recursive: true });
    writeFileSync(
      path.join(root, "base-skill", "SKILL.md"),
      `---\nname: base-skill\ndescription: Skill for prompt base tests\n---\n\nBe brief.\n`,
    );
    return root;
  }

  /** A plugin that appends `PLUGIN_ADDENDUM`, records each `request.systemPromptBase` and may override it. */
  async function setup(hostOptions: Partial<ConstructorParameters<typeof PiAgentHost>[0]> = {}, root?: string) {
    const h = await createHarness({ brains: { pb: () => say("ok") }, hostOptions, ...(root ? { root } : {}) });
    harnesses.push(h);
    const seen: Array<SystemPromptBase | undefined> = [];
    const state: { override?: unknown } = {};
    await h.pluginRuntime.start({
      name: "prompt-base-probe",
      apiVersion: 1,
      start(ctx) {
        ctx.hooks.on("agent.open.before", ({ request }) => {
          seen.push(request.systemPromptBase);
          return {
            ...request,
            appendSystemPrompt: [...request.appendSystemPrompt, "PLUGIN_ADDENDUM"],
            ...(state.override !== undefined ? { systemPromptBase: state.override as SystemPromptBase } : {}),
          };
        });
        return {};
      },
    });
    const turn = async (id: string, text = "hi") => {
      await h.agents.send(id, text);
      await h.host.settle();
      return h.viewsOf("pb").at(-1)!.systemPrompt;
    };
    return { h, seen, state, turn };
  }

  it.each(SYSTEM_PROMPT_BASES)("%s: keeps addendum, skills and cwd; base text as chosen", async (base) => {
    const { h, seen, turn } = await setup();
    const agent = await h.agents.create({
      cwd: h.repo,
      model: "faux/pb",
      modeId: "full",
      systemPromptBase: base,
      systemPrompt: { mode: "append", text: "AGENT_APPEND" },
      skillPaths: [skillRoot()],
    });
    const prompt = await turn(agent.id);
    expect(seen).toEqual([base]);
    // What the provider received.
    for (const part of ["PLUGIN_ADDENDUM", "AGENT_APPEND", "base-skill", "<cwd>"]) expect(prompt).toContain(part);
    expect(prompt.includes(MINIMAL_TEXT)).toBe(base === "minimal");
    expect(prompt.includes(PI_TEXT)).toBe(base === "pi");
    expect(prompt.includes("Pi documentation")).toBe(base === "pi");
    // The transcript keeps its preamble: only the request copy is stripped.
    const head = (h.agents.messages(agent.id) as Array<{ role?: string; sections?: Record<string, string> }>).find(
      (m) => m.role === "system",
    )!;
    expect(head.sections?.preamble).toBeTruthy();
    expect(h.agents.get(agent.id)).not.toHaveProperty("systemPromptBase");
  });

  it("uses defaultSystemPrompt as the minimal text and still strips it for none", async () => {
    const { h, turn } = await setup({ defaultSystemPrompt: "CUSTOM_MINIMAL_TEXT" });
    const minimal = await h.agents.create({ cwd: h.repo, model: "faux/pb", modeId: "full" });
    expect(await turn(minimal.id)).toContain("CUSTOM_MINIMAL_TEXT");
    const none = await h.agents.create({ cwd: h.repo, model: "faux/pb", modeId: "full", systemPromptBase: "none" });
    const prompt = await turn(none.id);
    expect(prompt).not.toContain("CUSTOM_MINIMAL_TEXT");
    expect(prompt).not.toContain(PI_TEXT);
    expect(prompt).toContain("PLUGIN_ADDENDUM");
  });

  it("resolves OpenRequest over the agent over the setting over the default", async () => {
    const plain = await setup();
    const a = await plain.h.agents.create({ cwd: plain.h.repo, model: "faux/pb", modeId: "full" });
    await plain.turn(a.id);
    expect(plain.seen).toEqual(["minimal"]);

    const legacy = await setup({ defaultSystemPrompt: "pi" });
    const b = await legacy.h.agents.create({ cwd: legacy.h.repo, model: "faux/pb", modeId: "full" });
    expect(await legacy.turn(b.id)).toContain(PI_TEXT);
    expect(legacy.seen).toEqual(["pi"]);

    const { h, seen, state, turn } = await setup({ defaultSystemPromptBase: "none", defaultSystemPrompt: "pi" });
    const fromSetting = await h.agents.create({ cwd: h.repo, model: "faux/pb", modeId: "full" });
    expect(await turn(fromSetting.id)).not.toContain(PI_TEXT);
    const fromAgent = await h.agents.create({ cwd: h.repo, model: "faux/pb", modeId: "full", systemPromptBase: "pi" });
    expect(await turn(fromAgent.id)).toContain(PI_TEXT);
    state.override = "minimal";
    const fromHook = await h.agents.create({ cwd: h.repo, model: "faux/pb", modeId: "full", systemPromptBase: "pi" });
    const prompt = await turn(fromHook.id);
    expect(prompt).toContain(MINIMAL_TEXT);
    expect(prompt).not.toContain(PI_TEXT);
    expect(seen).toEqual(["none", "pi", "pi"]);
  });

  it("update() sets, keeps and clears (null) the agent's base", async () => {
    const { h, seen, turn } = await setup({ defaultSystemPromptBase: "pi" });
    const agent = await h.agents.create({ cwd: h.repo, model: "faux/pb", modeId: "full", systemPromptBase: "none" });
    expect(await turn(agent.id)).not.toContain(PI_TEXT);

    await h.agents.update(agent.id, { systemPromptBase: "minimal" });
    expect(await turn(agent.id)).toContain(MINIMAL_TEXT);
    // The same value does not reload.
    await h.agents.update(agent.id, { systemPromptBase: "minimal" });
    await turn(agent.id);
    expect(seen).toEqual(["none", "minimal"]);

    await h.agents.update(agent.id, { systemPromptBase: null });
    expect(await turn(agent.id)).toContain(PI_TEXT);
    expect(seen).toEqual(["none", "minimal", "pi"]);

    await expect(h.agents.update(agent.id, { systemPromptBase: "bogus" as never })).rejects.toThrow(
      "systemPromptBase must be one of",
    );
  });

  it("keeps the agent's base across a daemon restart", async () => {
    const first = await setup();
    const agent = await first.h.agents.create({ cwd: first.h.repo, model: "faux/pb", modeId: "full", systemPromptBase: "none" });
    await first.h.stop();
    harnesses.splice(harnesses.indexOf(first.h), 1);
    const second = await setup({}, first.h.root);
    expect(await second.turn(agent.id)).not.toContain(MINIMAL_TEXT);
    expect(second.seen).toEqual(["none"]);
  });

  it("rejects an invalid base on create and from a hook", async () => {
    const { h, state } = await setup();
    await expect(h.agents.create({ cwd: h.repo, model: "faux/pb", systemPromptBase: "bogus" as never })).rejects.toThrow(
      "systemPromptBase must be one of",
    );
    state.override = "bogus";
    // create opens the session at once, so the hook's value fails it there.
    await expect(h.agents.create({ cwd: h.repo, model: "faux/pb", modeId: "full" })).rejects.toThrow(
      "systemPromptBase bogus",
    );
    // An explicit `null` fails too instead of falling back to the request's base.
    state.override = null;
    await expect(h.agents.create({ cwd: h.repo, model: "faux/pb", modeId: "full" })).rejects.toThrow(
      "systemPromptBase null",
    );
  });

  it("replace mode keeps the session's skills", async () => {
    const { h, turn } = await setup();
    const agent = await h.agents.create({
      cwd: h.repo,
      model: "faux/pb",
      modeId: "full",
      systemPrompt: { mode: "replace", text: "REPLACED_PROMPT" },
      skillPaths: [skillRoot()],
    });
    const prompt = await turn(agent.id);
    expect(prompt.startsWith("REPLACED_PROMPT\n\nPLUGIN_ADDENDUM\n\n<skills>")).toBe(true);
    expect(prompt).toContain("base-skill");
    expect(prompt).not.toContain(MINIMAL_TEXT);
  });

  it("replace mode omits <skills> when no tool can read them", async () => {
    const { h, turn } = await setup();
    const agent = await h.agents.create({
      cwd: h.repo,
      model: "faux/pb",
      modeId: "full",
      systemPrompt: { mode: "replace", text: "REPLACED_PROMPT" },
      skillPaths: [skillRoot()],
      disabledTools: ["read", "bash"],
    });
    expect(await turn(agent.id)).toBe("REPLACED_PROMPT\n\nPLUGIN_ADDENDUM");
  });
});
