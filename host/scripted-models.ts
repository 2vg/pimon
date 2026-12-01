// Scripted models for tests and soak runs: each model id has a "brain", a function from the
// transcript so far to the next assistant message. Built on Pi's faux provider; no network.
import {
  type AssistantMessage,
  fauxAssistantMessage,
  fauxText,
  fauxToolCall,
  registerFauxProvider,
} from "@earendil-works/pi-ai/compat";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";

export interface View {
  /** The last message's role and text; for a tool result, its tool and whether it failed. */
  last: { role: string; text: string; toolName?: string; isError?: boolean };
  /** Every user message's text, oldest first. */
  userTexts: string[];
  /** User messages since the last assistant message (several when sends queued up meanwhile). */
  pending: string[];
  systemPrompt: string;
  toolNames: string[];
}

export type Brain = (view: View) => AssistantMessage;

export const say = (text: string) => fauxAssistantMessage(fauxText(text));
export const call = (name: string, args: Record<string, unknown>) =>
  fauxAssistantMessage(fauxToolCall(name, args as never), { stopReason: "toolUse" });
/** Several tool calls in one assistant message. */
export const calls = (list: Array<[string, Record<string, unknown>]>) =>
  fauxAssistantMessage(
    list.map(([name, args]) => fauxToolCall(name, args as never)),
    { stopReason: "toolUse" },
  );

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((part) => part?.type === "text")
    .map((part) => part.text)
    .join("\n");
}

// Pi carries the system prompt and tool declarations in the transcript's system messages.
export function viewOf(context: any): View {
  const all: any[] = context.messages ?? [];
  const system = all.filter((m) => m.role === "system");
  const messages = all.filter((m) => m.role !== "system");
  const tools = new Set<string>();
  const prompt: string[] = [];
  for (const message of system) {
    prompt.push(textOf(message.content), ...Object.values(message.sections ?? {}).filter(Boolean).map(String));
    for (const tool of message.toolsAdded ?? []) tools.add(tool.name);
    for (const tool of message.toolsRemoved ?? []) tools.delete(tool.name ?? tool);
  }
  const last = messages.at(-1) ?? { role: "none", content: "" };
  const lastAssistant = messages.findLastIndex((m) => m.role === "assistant");
  const pending = messages
    .slice(lastAssistant + 1)
    .filter((m) => m.role === "user")
    .map((m) => textOf(m.content));
  return {
    pending,
    last: {
      role: last.role,
      text: textOf(last.content),
      ...(last.role === "toolResult" ? { toolName: last.toolName, isError: !!last.isError } : {}),
    },
    userTexts: messages.filter((m) => m.role === "user").map((m) => textOf(m.content)),
    systemPrompt: prompt.join("\n"),
    toolNames: [...tools],
  };
}

/**
 * Registers provider `faux` with one model per brain on `modelRuntime`. `seen` collects every
 * call. The faux queue is refilled as it drains, so a long run never runs out of responses.
 */
export async function registerScripted(
  modelRuntime: ModelRuntime,
  brains: Record<string, Brain>,
  seen?: Array<{ model: string; view: View }>,
) {
  const ids = Object.keys(brains);
  const faux = registerFauxProvider({ provider: "faux", models: ids.map((id) => ({ id, reasoning: true })) });
  if (ids.length === 0) return faux;
  const dispatch = (context: unknown, _options: unknown, _state: unknown, model: { id: string }) => {
    const brain = brains[model.id];
    if (!brain) throw new Error(`No brain for ${model.id}`);
    const view = viewOf(context);
    seen?.push({ model: model.id, view });
    if (faux.getPendingResponseCount() < 100) faux.appendResponses(Array.from({ length: 1000 }, () => dispatch as never));
    return brain(view);
  };
  faux.setResponses(Array.from({ length: 1000 }, () => dispatch as never));
  modelRuntime.registerProvider("faux", {
    baseUrl: faux.getModel().baseUrl,
    apiKey: "faux-key",
    api: faux.api,
    models: faux.models.map((m) => ({
      id: m.id,
      name: m.name,
      api: m.api,
      reasoning: m.reasoning,
      input: m.input,
      cost: m.cost,
      contextWindow: m.contextWindow,
      maxTokens: m.maxTokens,
      baseUrl: m.baseUrl,
    })),
  } as never);
  await modelRuntime.setRuntimeApiKey("faux", "faux-key");
  return faux;
}
