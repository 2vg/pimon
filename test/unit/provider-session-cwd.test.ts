// Per-session `cwd` propagation to native Pi providers registered through `ctx.models.registerNativeProvider`.
import { mkdirSync } from "node:fs";
import path from "node:path";
import { createAssistantMessageEventStream, createProvider, type AssistantMessage, type Model } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { withSessionCwd } from "../../daemon/plugin-loader.ts";
import type { PimonPlugin } from "../../sdk/plugin.ts";
import { createHarness } from "../support/core-harness.ts";

const harnesses: Array<Awaited<ReturnType<typeof createHarness>>> = [];

afterEach(async () => {
  for (const h of harnesses.splice(0)) {
    await h.stop();
    h.cleanup();
  }
});

function fakeAssistant(model: Model<any>, text: string): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: Date.now(),
  };
}

describe("provider session cwd propagation", () => {
  it("scopes process.cwd() and forwards options.cwd synchronously, then restores process.cwd()", async () => {
    const realCwd = process.cwd();
    const targetCwd = path.resolve(realCwd, "..");
    let capturedSyncProcCwd = "";
    let capturedAsyncProcCwd = "";
    let capturedOptionCwd: unknown;

    const base = {
      id: "dummy",
      streamSimple(_model: unknown, _ctx: unknown, options?: Record<string, unknown>) {
        capturedOptionCwd = options?.cwd;
        void (async () => {
          // Mirrors a native provider that reads `process.cwd()` synchronously before its first `await`.
          capturedSyncProcCwd = process.cwd();
          await Promise.resolve();
          capturedAsyncProcCwd = process.cwd();
        })();
        return "ok";
      },
      stream(_model: unknown, _ctx: unknown, _options?: Record<string, unknown>) {
        throw new Error("boom");
      },
    };

    const wrapped = withSessionCwd(base, (sessionId) => (sessionId === "sess-1" ? targetCwd : undefined));

    expect(wrapped.streamSimple({}, {}, { sessionId: "sess-1" })).toBe("ok");
    expect(process.cwd()).toBe(realCwd);
    await Promise.resolve();
    expect(capturedSyncProcCwd).toBe(targetCwd);
    expect(capturedOptionCwd).toBe(targetCwd);
    expect(capturedAsyncProcCwd).toBe(realCwd);

    // Unknown session leaves options and process.cwd() untouched.
    capturedOptionCwd = "sentinel";
    wrapped.streamSimple({}, {}, { sessionId: "other" });
    expect(capturedOptionCwd).toBeUndefined();
    expect(capturedSyncProcCwd).toBe(realCwd);

    // Throwing synchronously still restores process.cwd().
    expect(() => wrapped.stream({}, {}, { sessionId: "sess-1" })).toThrow("boom");
    expect(process.cwd()).toBe(realCwd);
  });

  it("delivers each agent's cwd to native provider plugins registered via PluginContext, including after cwd updates", async () => {
    const h = await createHarness({ brains: {} });
    harnesses.push(h);
    const dirA = path.join(h.root, "proj-a");
    const dirB = path.join(h.root, "proj-b");
    mkdirSync(dirA, { recursive: true });
    mkdirSync(dirB, { recursive: true });

    const seen: Array<{ procCwd: string; optionCwd?: string }> = [];
    const probePlugin: PimonPlugin = {
      name: "cwd-probe",
      apiVersion: 1,
      start(ctx) {
        const provider = createProvider({
          id: "cwd-probe",
          name: "Cwd Probe",
          baseUrl: "process://cwd-probe",
          auth: {
            apiKey: {
              name: "Probe",
              async check() {
                return { type: "api_key", source: "probe" };
              },
              async resolve() {
                return { auth: { apiKey: "probe" }, source: "probe" };
              },
            },
          },
          models: [
            {
              id: "echo",
              name: "Echo",
              api: "cwd-probe",
              provider: "cwd-probe",
              baseUrl: "process://cwd-probe",
              reasoning: false,
              input: ["text"],
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              contextWindow: 128_000,
              maxTokens: 4_096,
            },
          ],
          api: {
            stream: (model, _context, options) => {
              const stream = createAssistantMessageEventStream();
              const procCwd = process.cwd();
              const optionCwd = typeof (options as { cwd?: unknown } | undefined)?.cwd === "string"
                ? (options as { cwd: string }).cwd
                : undefined;
              seen.push({ procCwd, optionCwd });
              const msg = fakeAssistant(model, JSON.stringify({ procCwd, optionCwd }));
              queueMicrotask(() => {
                stream.push({ type: "start", partial: msg });
                stream.push({ type: "done", reason: "stop", message: msg });
                stream.end();
              });
              return stream;
            },
            streamSimple: (model, _context, options) => {
              const stream = createAssistantMessageEventStream();
              const procCwd = process.cwd();
              const optionCwd = typeof (options as { cwd?: unknown } | undefined)?.cwd === "string"
                ? (options as { cwd: string }).cwd
                : undefined;
              seen.push({ procCwd, optionCwd });
              const msg = fakeAssistant(model, JSON.stringify({ procCwd, optionCwd }));
              queueMicrotask(() => {
                stream.push({ type: "start", partial: msg });
                stream.push({ type: "done", reason: "stop", message: msg });
                stream.end();
              });
              return stream;
            },
          },
        });
        const unregister = ctx.models.registerNativeProvider(provider);
        return { stop: unregister };
      },
    };

    await h.pluginRuntime.start(probePlugin);
    const realDaemonCwd = process.cwd();

    const agentA = await h.agents.create({ model: "cwd-probe/echo", cwd: dirA, modeId: "full" });
    const agentB = await h.agents.create({ model: "cwd-probe/echo", cwd: dirB, modeId: "full" });

    await h.agents.send(agentA.id, "ping A");
    await h.host.waitIdle(agentA.id);
    await h.agents.send(agentB.id, "ping B");
    await h.host.waitIdle(agentB.id);

    expect(seen[0]).toEqual({ procCwd: dirA, optionCwd: dirA });
    expect(seen[1]).toEqual({ procCwd: dirB, optionCwd: dirB });
    expect(process.cwd()).toBe(realDaemonCwd);

    await h.agents.update(agentA.id, { cwd: dirB });
    await h.agents.send(agentA.id, "ping A after move");
    await h.host.waitIdle(agentA.id);

    expect(seen[2]).toEqual({ procCwd: dirB, optionCwd: dirB });
    expect(process.cwd()).toBe(realDaemonCwd);
  });
});
