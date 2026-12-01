// End-to-end tests for the built-in `ask_user` tool (`kind: "question"` permission requests):
// request shape, answer round trip by tool call id, every mode asks, decide hooks, answer checks,
// invalid input, two questions in one batch, abort/timeout/later-extension cleanup, and exposure.
import { afterEach, describe, expect, it } from "vitest";
import { AgentInputError } from "../../host/pi-agent-host.ts";
import { calls } from "../../host/scripted-models.ts";
import { type AgentEvent, defineAgentTool, type ExtensionFactory, type PermissionRequest, type PimonPlugin, z } from "../../sdk/plugin.ts";
import { call, createHarness, type Harness, say, type View } from "../support/core-harness.ts";

const harnesses: Harness[] = [];

afterEach(async () => {
  for (const h of harnesses.splice(0)) {
    await h.stop();
    h.cleanup();
  }
});

async function waitFor<T>(probe: () => T | undefined | false, ms = 5000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = probe();
    if (value) return value;
    if (Date.now() > deadline) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

const ask = (questions: unknown[]) => call("ask_user", { questions });
const SCRIPTS: Record<string, () => ReturnType<typeof call>> = {
  one: () => ask([{ question: "Which database?", header: "DB" }]),
  two: () => ask([{ question: "Which database?", header: "DB" }, { question: "Which region?", header: "Region", options: [{ label: "eu" }, { label: "us" }] }]),
  dup: () => ask([{ question: "A?", header: "Same" }, { question: "B?", header: "Same" }]),
  padded: () => ask([{ question: "Which database?\nDetails follow.", header: " DB " }]),
  eq: () => ask([{ question: "A?", header: "a=b" }]),
  empty: () => ask([]),
  missing: () => ask([{ header: "NoQuestion" }]),
  batch: () =>
    calls([
      ["ask_user", { questions: [{ question: "First?", header: "First" }] }],
      ["ask_user", { questions: [{ question: "Second?", header: "Second" }] }],
    ]),
};

const brain = (view: View) => {
  if (view.last.role === "user") return (SCRIPTS[view.last.text] ?? (() => say(`tools:${view.toolNames.join(",")}`)))();
  return say(`result:${view.last.isError ? "error:" : ""}${view.last.text}`);
};

async function setup(options: { plugins?: PimonPlugin[]; permissionTimeoutMs?: number } = {}) {
  const h = await createHarness({
    brains: { asker: brain },
    ...(options.permissionTimeoutMs ? { hostOptions: { permissionTimeoutMs: options.permissionTimeoutMs } } : {}),
    start: (options.plugins ?? []).map((plugin) => ({ plugin })),
  });
  harnesses.push(h);
  const events: AgentEvent[] = [];
  h.agents.subscribe((event) => void events.push(event));
  const requested = () => events.flatMap((e) => (e.type === "permission.requested" ? [e.request] : []));
  const resolved = () => events.flatMap((e) => (e.type === "permission.resolved" ? [e] : []));
  const lastResult = () => h.viewsOf("asker").at(-1)!.last;
  const answered = (id: string) => ((h.host as any).live.get(id)?.answered as Map<string, unknown> | undefined)?.size ?? 0;
  const pending = (id: string, not?: string) =>
    waitFor(() => h.agents.get(id)?.pendingPermissions.find((p) => p.id !== not) as PermissionRequest | undefined);
  return { h, events, requested, resolved, lastResult, answered, pending };
}

describe("ask_user", { timeout: 20_000 }, () => {
  it("puts a question request with normalized input; a bare allow is refused and the question stays open", async () => {
    const { h, resolved, lastResult, answered, pending } = await setup();
    const agent = await h.agents.create({ cwd: h.repo, model: "faux/asker" });
    await h.agents.send(agent.id, "one");
    const request = await pending(agent.id);
    expect(request).toMatchObject({
      kind: "question",
      name: "ask_user",
      title: "Which database?",
      input: { questions: [{ question: "Which database?", header: "DB", options: [], multiSelect: false, allowOther: true }] },
      detail: { type: "unknown" },
    });

    for (const bad of [undefined, {}, { answers: [] }, { answers: { Unknown: "x" } }, { answers: { DB: 42 } }]) {
      const response = { behavior: "allow" as const, ...(bad !== undefined ? { updatedInput: bad } : {}) };
      await expect(h.agents.answerPermission(agent.id, request.id, response as never)).rejects.toBeInstanceOf(AgentInputError);
      expect(h.agents.get(agent.id)!.pendingPermissions.map((p) => p.id)).toEqual([request.id]);
    }
    expect(resolved()).toEqual([]);

    await h.agents.answerPermission(agent.id, request.id, { behavior: "allow", updatedInput: { answers: { DB: "postgres", Extra: "dropped" } } });
    await h.host.settle();
    expect(resolved()[0]!.response).toEqual({
      behavior: "allow",
      updatedInput: { questions: request.input.questions, answers: { DB: "postgres" } },
    });
    expect(lastResult()).toMatchObject({ role: "toolResult", toolName: "ask_user", isError: false });
    expect(lastResult().text).toBe("The user answered:\nDB (Which database?): postgres");
    expect(answered(agent.id)).toBe(0);
  });

  it("reports unanswered questions and clips long answers without splitting a surrogate pair", async () => {
    const { h, resolved, lastResult, pending } = await setup();
    const agent = await h.agents.create({ cwd: h.repo, model: "faux/asker" });
    await h.agents.send(agent.id, "two");
    const request = await pending(agent.id);
    const long = `${"a".repeat(9_999)}\u{1F600}tail`;
    await h.agents.answerPermission(agent.id, request.id, { behavior: "allow", updatedInput: { answers: { DB: long } } });
    await h.host.settle();
    const kept = (resolved()[0]!.response.updatedInput as { answers: Record<string, string> }).answers.DB!;
    expect(kept).toBe("a".repeat(9_999));
    expect(lastResult().text).toContain("Region (Which region?): (no answer)");
  });

  it("trims a padded header end to end, titles the first line, and fails a header with = at once", async () => {
    const { h, requested, lastResult, pending } = await setup();
    const agent = await h.agents.create({ cwd: h.repo, model: "faux/asker" });
    await h.agents.send(agent.id, "padded");
    const request = await pending(agent.id);
    expect(request).toMatchObject({ title: "Which database?", input: { questions: [{ header: "DB" }] } });
    await h.agents.answerPermission(agent.id, request.id, { behavior: "allow", updatedInput: { answers: { DB: "postgres" } } });
    await h.host.settle();
    expect(lastResult().text).toBe("The user answered:\nDB (Which database?\nDetails follow.): postgres");

    await h.agents.send(agent.id, "eq");
    await h.host.settle();
    expect(lastResult()).toMatchObject({ role: "toolResult", toolName: "ask_user", isError: true });
    expect(requested()).toHaveLength(1);
  });

  it.each(["full", "plan"])("asks in %s mode too", async (modeId) => {
    const { h, lastResult, pending } = await setup();
    const agent = await h.agents.create({ cwd: h.repo, model: "faux/asker", modeId });
    await h.agents.send(agent.id, "one");
    const request = await pending(agent.id);
    expect(request.kind).toBe("question");
    await h.agents.answerPermission(agent.id, request.id, { behavior: "allow", updatedInput: { answers: { DB: "sqlite" } } });
    await h.host.settle();
    expect(lastResult()).toMatchObject({ isError: false, text: expect.stringContaining("DB (Which database?): sqlite") });
  });

  it("dismisses with the person's message or a default one", async () => {
    const { h, lastResult, pending } = await setup();
    const agent = await h.agents.create({ cwd: h.repo, model: "faux/asker" });
    await h.agents.send(agent.id, "one");
    await h.agents.answerPermission(agent.id, (await pending(agent.id)).id, { behavior: "deny" });
    await h.host.settle();
    expect(lastResult()).toMatchObject({ isError: true, text: "The user dismissed the question." });
    await h.agents.send(agent.id, "one");
    await h.agents.answerPermission(agent.id, (await pending(agent.id)).id, { behavior: "deny", message: "not now" });
    await h.host.settle();
    expect(lastResult()).toMatchObject({ isError: true, text: "not now" });
    await h.agents.send(agent.id, "one");
    await h.agents.answerPermission(agent.id, (await pending(agent.id)).id, { behavior: "deny", message: "" });
    await h.host.settle();
    expect(lastResult()).toMatchObject({ isError: true, text: "The user dismissed the question." });
  });

  it("ignores a decide hook's allow, but its deny blocks with the reason", async () => {
    const seen: Array<{ kind: string; defaultDecision: string }> = [];
    let verdict: "allow" | "deny" = "allow";
    const decider: PimonPlugin = {
      name: "question-decider",
      apiVersion: 1,
      start(ctx) {
        ctx.hooks.on("agent.permission.decide", ({ request, defaultDecision }) => {
          seen.push({ kind: request.kind, defaultDecision });
          return verdict === "allow" ? { decision: "allow" } : { decision: "deny", message: "no questions here" };
        });
        return {};
      },
    };
    const { h, requested, lastResult, pending } = await setup({ plugins: [decider] });
    const agent = await h.agents.create({ cwd: h.repo, model: "faux/asker", modeId: "full" });
    await h.agents.send(agent.id, "one");
    const request = await pending(agent.id);
    await h.agents.answerPermission(agent.id, request.id, { behavior: "allow", updatedInput: { answers: { DB: "x" } } });
    await h.host.settle();
    expect(lastResult()).toMatchObject({ isError: false });

    verdict = "deny";
    await h.agents.send(agent.id, "one");
    await h.host.settle();
    expect(lastResult()).toMatchObject({ isError: true, text: "no questions here" });
    expect(requested().map((r) => r.id)).toEqual([request.id]);
    expect(seen).toEqual([
      { kind: "question", defaultDecision: "ask" },
      { kind: "question", defaultDecision: "ask" },
    ]);
  });

  it.each(["dup", "empty", "missing"])("blocks invalid input (%s) without a request", async (script) => {
    const { h, requested, lastResult } = await setup();
    const agent = await h.agents.create({ cwd: h.repo, model: "faux/asker" });
    await h.agents.send(agent.id, script);
    await h.host.settle();
    expect(lastResult()).toMatchObject({ role: "toolResult", isError: true });
    if (script === "dup") expect(lastResult().text).toBe("Invalid ask_user input: Each question needs a unique header");
    expect(requested()).toEqual([]);
  });

  it("answers two questions of one batch independently, by tool call id", async () => {
    const { h, events, answered, pending } = await setup();
    const agent = await h.agents.create({ cwd: h.repo, model: "faux/asker" });
    await h.agents.send(agent.id, "batch");
    // Pi runs the hooks one call at a time: the second question comes once the first is answered.
    const first = await pending(agent.id);
    expect(first.title).toBe("First?");
    await h.agents.answerPermission(agent.id, first.id, { behavior: "allow", updatedInput: { answers: { First: "one" } } });
    const second = await pending(agent.id, first.id);
    expect(second.title).toBe("Second?");
    await h.agents.answerPermission(agent.id, second.id, { behavior: "allow", updatedInput: { answers: { Second: "two" } } });
    await h.host.settle();
    const headerOf = new Map(
      events.flatMap((e) => (e.type === "tool.start" ? [[e.callId, (e.args as any).questions[0].header as string]] : [])),
    );
    const ends = events.flatMap((e) => (e.type === "tool.end" ? [e] : []));
    expect(ends).toHaveLength(2);
    expect(new Set(ends.map((e) => e.callId)).size).toBe(2);
    for (const end of ends) {
      const header = headerOf.get(end.callId);
      expect(end.isError).toBe(false);
      expect(end.text).toContain(header === "First" ? "First (First?): one" : "Second (Second?): two");
    }
    expect(answered(agent.id)).toBe(0);
  });

  it("ends a pending question on abort and on timeout, leaving nothing behind", async () => {
    const { h, resolved, answered, pending } = await setup({ permissionTimeoutMs: 300 });
    const agent = await h.agents.create({ cwd: h.repo, model: "faux/asker" });
    await h.agents.send(agent.id, "one");
    const aborted = await pending(agent.id);
    await h.agents.abort(agent.id);
    await h.host.settle();
    expect(resolved().find((r) => r.requestId === aborted.id)!.response).toMatchObject({ behavior: "deny", reason: "aborted" });
    await expect(
      h.agents.answerPermission(agent.id, aborted.id, { behavior: "allow", updatedInput: { answers: { DB: "late" } } }),
    ).rejects.toThrow(/No pending request/);
    expect(answered(agent.id)).toBe(0);

    await h.agents.send(agent.id, "one");
    const timed = await pending(agent.id);
    await waitFor(() => resolved().some((r) => r.requestId === timed.id));
    await h.host.settle();
    expect(resolved().find((r) => r.requestId === timed.id)!.response).toMatchObject({ behavior: "deny", reason: "timeout" });
    expect(h.viewsOf("asker").at(-1)!.last).toMatchObject({ isError: true, text: "Permission request timed out" });
    expect(answered(agent.id)).toBe(0);
  });

  it("drops a stored answer when a later extension blocks the call", async () => {
    const { h, lastResult, answered, pending } = await setup();
    const blocker: ExtensionFactory = (pi) => {
      pi.on("tool_call", (event) => (event.toolName === "ask_user" ? { block: true, reason: "blocked later" } : undefined));
    };
    const agent = await h.agents.create({ cwd: h.repo, model: "faux/asker", extensions: [blocker] });
    await h.agents.send(agent.id, "one");
    await h.agents.answerPermission(agent.id, (await pending(agent.id)).id, { behavior: "allow", updatedInput: { answers: { DB: "x" } } });
    await h.host.settle();
    expect(lastResult()).toMatchObject({ isError: true, text: "blocked later" });
    expect((h.host as any).live.get(agent.id)).toBeDefined();
    expect(answered(agent.id)).toBe(0);
  });

  it("is declared by default, not with disabledTools or for background agents, and no plugin tool may take its name", async () => {
    const { h } = await setup();
    const toolsOf = async (input: Record<string, unknown>) => {
      const agent = await h.agents.create({ cwd: h.repo, model: "faux/asker", ...input });
      await h.agents.send(agent.id, "list");
      await h.host.settle();
      return h.viewsOf("asker").at(-1)!.toolNames;
    };
    expect(await toolsOf({})).toContain("ask_user");
    expect(await toolsOf({ disabledTools: ["ask_user"] })).not.toContain("ask_user");
    const background = await toolsOf({ background: true });
    expect(background).toContain("bash");
    expect(background).not.toContain("ask_user");

    const impostor = defineAgentTool({ name: "ask_user", description: "x", input: z.object({}), execute: () => ({ text: "x" }) });
    await expect(h.agents.create({ cwd: h.repo, model: "faux/asker", tools: [impostor] })).rejects.toThrow(/built-in tool's name/);
  });
});
