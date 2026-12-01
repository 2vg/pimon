// Pure helpers and Pi session utilities extracted from host/pi-agent-host.ts.
import { rmSync, statSync } from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { type AgentSession, formatSkillsForPrompt } from "@earendil-works/pi-coding-agent";
import { SYSTEM_PROMPT_BASES, type SystemPromptBase } from "../sdk/plugin.ts";
import { PimonError } from "../shared/errors.ts";
import { checkMcpServers, type McpServers } from "./mcp-servers.ts";
import { isInside } from "./tool-requests.ts";

/** Minimal, harness-neutral default system prompt (omits Pi's verbose `<docs>`/`<tools>` boilerplate). */
export const DEFAULT_MINIMAL_SYSTEM_PROMPT =
  "You are a helpful coding assistant. Use the available tools to inspect files, run commands, and make accurate changes. Be concise and show file paths clearly when working with files.";

/** A caller's mistake (bad input, not a host failure): the HTTP API answers it with 400. */
export class AgentInputError extends PimonError {
  constructor(message: string) {
    super(400, message, "agent_input_error");
  }
}

/** A change the agent's current state does not allow (e.g. while a turn runs): the HTTP API answers 409. */
export class AgentConflictError extends PimonError {
  constructor(message: string) {
    super(409, message, "agent_conflict_error");
  }
}

export function isPromptBase(value: unknown): value is SystemPromptBase {
  return (SYSTEM_PROMPT_BASES as readonly unknown[]).includes(value);
}

/** Sanitized `mcpServers`, or an `AgentInputError`. */
export function mcpServersOf(value: unknown): McpServers {
  const checked = checkMcpServers(value);
  if (typeof checked === "string") throw new AgentInputError(checked);
  return checked;
}

/** An absolute path to an existing directory, or an `AgentInputError`. */
export function checkCwd(cwd: string): void {
  if (typeof cwd !== "string" || !path.isAbsolute(cwd)) {
    throw new AgentInputError(`cwd must be an absolute path: ${JSON.stringify(cwd)}`);
  }
  let dir = false;
  try {
    dir = statSync(cwd).isDirectory();
  } catch {
    // Missing or unreadable: reported below.
  }
  if (!dir) throw new AgentInputError(`cwd is not an existing directory: ${cwd}`);
}

/**
 * Pi's auth errors point at its TUI's `/login`, which pimon does not have: the same message with
 * pimon's ways to add credentials instead.
 */
export function authHint(message: string): string {
  if (!/\/login\b/.test(message)) return message;
  const head = message.split(/\s*(?:Use \/login|Run '\/login)/)[0]!.trim();
  return `${head} Set the provider's API key in the daemon's environment (e.g. ANTHROPIC_API_KEY, OPENAI_API_KEY) or store credentials in $PIMON_HOME/auth.json, then restart the daemon and send again.`;
}

/** Ends a bound session's extension lifecycle (closes its MCP connections), then disposes it. */
export async function disposeSession(session: AgentSession, bound: boolean): Promise<void> {
  if (bound) {
    // Bounded: a stuck server must not hang reload, archive, delete or shutdown.
    const shutdown = Promise.resolve(session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" })).catch(() => undefined);
    const timer = new AbortController();
    try {
      await Promise.race([shutdown, delay(5_000, undefined, { ref: false, signal: timer.signal }).catch(() => undefined)]);
    } finally {
      timer.abort();
    }
  }
  session.dispose();
}

/**
 * `<skills>` for a `replace` prompt, which skips Pi's sections: the session's skills, with Pi's own
 * rule for the tool that reads them (none without `read`/`bash`). Empty when there are none.
 */
export function replaceModeSkills(options: {
  selectedTools: string[];
  hiddenTools: string[];
  skills: Parameters<typeof formatSkillsForPrompt>[0];
}): string {
  const declared = options.selectedTools.filter((name) => !options.hiddenTools.includes(name));
  const readers = ["read", "bash"] as const;
  const reader =
    readers.find((tool) => declared.includes(tool)) ??
    (readers.some((tool) => options.selectedTools.includes(tool)) ? "indirect" : undefined);
  const text = reader && options.skills.length > 0 ? formatSkillsForPrompt(options.skills, reader).trim() : "";
  return text ? `<skills>\n${text}\n</skills>` : "";
}

/** Extracts plain text from a Pi message's `content` (string or content-block array). */
export function textOf(message: unknown): string {
  const content = (message as { content?: unknown })?.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((part): part is { type: "text"; text: string } => part?.type === "text")
    .map((part) => part.text)
    .join("\n");
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** `over` wins; nested plain objects merge, everything else (including arrays, Date, RegExp) is replaced. */
export function deepMerge(base: Record<string, unknown>, over: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(over)) {
    out[key] = isPlainObject(value) && isPlainObject(out[key]) ? deepMerge(out[key], value) : value;
  }
  return out;
}

/**
 * Safely deletes `sessionFile` if it resides under `sessionsDir` and is not referenced by any other agent.
 * Uses Windows-friendly retries (`maxRetries: 5`) to handle transient antivirus/indexer locks.
 */
export function removeUnreferencedSessionFile(
  sessionFile: string | null | undefined,
  sessionsDir: string,
  agents: Iterable<{ sessionFile: string | null }>,
  ignore?: { sessionFile: string | null },
): void {
  if (!sessionFile || !isInside(sessionFile, sessionsDir)) return;
  for (const agent of agents) {
    if (agent !== ignore && agent.sessionFile === sessionFile) return;
  }
  rmSync(sessionFile, { force: true, maxRetries: 5, retryDelay: 50 });
}
