// HTTP protocol helpers, request body validation, SSE framing, auth checking, and config matchers
// shared by the daemon control API and webhook listener.
import { createHash, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import { type McpServerSpec, SYSTEM_PROMPT_BASES } from "../sdk/plugin.ts";

export const MAX_BODY_BYTES = 1_000_000;
/** The unauthenticated webhook listener reads at most this much of a body. */
export const MAX_WEBHOOK_BODY_BYTES = 64 * 1024;
/** A comment line this often keeps idle streams open through proxies and tunnels. */
export const SSE_KEEPALIVE_MS = 20_000;
/** Bytes a stream may have queued for a slow client before it is cut. */
export const SSE_MAX_BUFFERED = 1_000_000;
/** Events a reconnecting `/events/stream` client gets replayed at most. */
export const REPLAY_LIMIT = 1000;
/** `GET /events/log?limit=` at most. */
export const EVENT_LOG_MAX = 10_000;

export class TooLarge extends Error {}

/** A request the caller got wrong (status 400/404), answered with its message. */
export class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export type SseWrite = (data: unknown, event?: string, id?: string) => void;

/** 1..65535 (a number or digits-only string); unset, null, false, "" and 0 mean off, like every `0 = off` setting. */
export function parseWebhookPort(value: unknown): number | null {
  if (value === undefined || value === null || value === false) return null;
  let n = value;
  if (typeof value === "string") {
    const text = value.trim();
    if (text === "") return null;
    if (!/^\d+$/.test(text)) throw new Error(`Invalid webhookPort ${JSON.stringify(value)}`);
    n = Number(text);
  }
  if (typeof n !== "number" || !Number.isInteger(n) || n < 0 || n > 65535) throw new Error(`Invalid webhookPort ${JSON.stringify(value)}`);
  return n === 0 ? null : n;
}

export function globMatch(pattern: string, value: string): boolean {
  const regex = new RegExp(`^${pattern.split("*").map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`);
  return regex.test(value);
}

/** Every key of `want` is in `have` with an equal value; nested objects compare the same way. */
export function partialMatch(want: unknown, have: unknown): boolean {
  if (want && typeof want === "object" && !Array.isArray(want)) {
    if (!have || typeof have !== "object") return false;
    return Object.entries(want).every(([key, value]) => partialMatch(value, (have as Record<string, unknown>)[key]));
  }
  return want === have;
}

/** Constant-time `Authorization: Bearer <token>` verifier using fixed-length SHA-256 digests. */
export function createTokenChecker(token: string): (req: IncomingMessage) => boolean {
  const tokenDigest = createHash("sha256").update(`Bearer ${token}`).digest();
  return (req: IncomingMessage): boolean => {
    const given = req.headers.authorization;
    if (typeof given !== "string" || !given) return false;
    return timingSafeEqual(createHash("sha256").update(given).digest(), tokenDigest);
  };
}

/**
 * The request body's bytes, at most `maxBytes`. A larger one is read to its end and discarded (up to
 * 8x the limit, so the 413 reaches a client still sending), past that the connection is destroyed.
 */
export async function readBody(req: IncomingMessage, maxBytes = MAX_BODY_BYTES): Promise<Buffer> {
  const cl = Number(req.headers["content-length"]);
  if (Number.isFinite(cl) && cl > maxBytes * 8) {
    req.destroy();
    throw new TooLarge("too large");
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > maxBytes * 8) {
      chunks.length = 0;
      req.destroy();
      throw new TooLarge("too large");
    }
    if (size <= maxBytes) chunks.push(chunk);
    else if (chunks.length > 0) chunks.length = 0;
  }
  if (size > maxBytes) throw new TooLarge("too large");
  return Buffer.concat(chunks);
}

/** The JSON body (`{}` when empty); malformed JSON is a 400. */
export async function body(req: IncomingMessage): Promise<unknown> {
  // One decode: a multi-byte character split across chunks stays whole.
  const raw = (await readBody(req)).toString("utf8");
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    throw new HttpError(400, "request body is not valid JSON");
  }
}

export function zodMessage(error: z.ZodError): string {
  return error.issues.map((issue) => `${issue.path.join(".") || "body"}: ${issue.message}`).join("; ");
}

/** The JSON body checked against `schema`; a mismatch is a 400 naming the bad fields. */
export async function bodyOf<T extends z.ZodType>(req: IncomingMessage, schema: T): Promise<z.output<T>> {
  const parsed = schema.safeParse(await body(req));
  if (!parsed.success) throw new HttpError(400, zodMessage(parsed.error));
  return parsed.data;
}

export const JsonObject = z.record(z.string(), z.unknown());
const Images = z.array(z.object({ mimeType: z.string().min(1), data: z.string() })).optional();

export const CreateAgentBody = z.object({
  model: z.string().min(1),
  cwd: z.string().min(1).optional(),
  workspaceId: z.string().min(1).optional(),
  parentId: z.string().optional(),
  title: z.string().nullable().optional(),
  background: z.boolean().optional(),
  prompt: z.string().optional(),
  metadata: JsonObject.optional(),
  labels: z.record(z.string(), z.string()).optional(),
  modeId: z.string().min(1).optional(),
  thinkingLevel: z.string().min(1).optional(),
  systemPrompt: z.object({ mode: z.enum(["replace", "append"]), text: z.string() }).optional(),
  systemPromptBase: z.enum(SYSTEM_PROMPT_BASES).optional(),
  compaction: z.boolean().optional(),
  gateReads: z.boolean().optional(),
  disabledTools: z.array(z.string()).optional(),
  skillPaths: z.array(z.string()).optional(),
  // Checked (and sanitized) by the host, which plugin callers reach without this schema.
  mcpServers: z.custom<Record<string, McpServerSpec>>(() => true).optional(),
  options: JsonObject.optional(),
  // `tools` / `extensions` are functions and cannot arrive over HTTP: unknown keys are dropped.
});

// Only the fields checked here; the host validates the rest (`passthrough` keeps them).
export const UpdateAgentBody = z.object({ systemPromptBase: z.enum(SYSTEM_PROMPT_BASES).nullable().optional() }).passthrough();

export const SendBody = z.object({
  text: z.string().min(1, "text must be a non-empty string"),
  behavior: z.enum(["steer", "queue", "interrupt"]).optional(),
  images: Images,
});

/** Extra keys pass through: `updatedInput` (`{ answers }`, to allow a `kind: "question"` request) is checked by the host. */
export const PermissionBody = z.object({ behavior: z.enum(["allow", "deny"]), message: z.string().optional() }).passthrough();

export const AddPluginBody = z.object({
  module: z.string().trim().min(1, "module is required"),
  options: JsonObject.optional(),
  enabled: z.boolean().optional(),
});

/** An SSE stream on `res`; writes after the client left or the daemon stops are dropped. Returns the abort signal. */
export function openSse(
  res: ServerResponse,
  daemonAbortSignal: AbortSignal,
  status = 200,
): { write: SseWrite; signal: AbortSignal } {
  res.writeHead(status, { "content-type": "text/event-stream", "cache-control": "no-cache" });
  // Headers out now: a client waits for them before it sees the stream at all.
  res.flushHeaders();
  const closed = new AbortController();
  const raw = (text: string) => {
    if (closed.signal.aborted || res.destroyed || res.writableEnded) return;
    // A client that does not read: drop it rather than buffer without bound (it reconnects with Last-Event-ID).
    if (res.writableLength > SSE_MAX_BUFFERED) {
      res.destroy();
      closed.abort();
      return;
    }
    try {
      res.write(text);
    } catch {
      closed.abort();
    }
  };
  const keepalive = setInterval(() => raw(": keepalive\n\n"), SSE_KEEPALIVE_MS);
  keepalive.unref();
  const onDaemonStop = () => {
    closed.abort();
    if (!res.destroyed && !res.writableEnded) res.end();
  };
  if (daemonAbortSignal.aborted) onDaemonStop();
  else daemonAbortSignal.addEventListener("abort", onDaemonStop, { once: true });
  closed.signal.addEventListener(
    "abort",
    () => {
      clearInterval(keepalive);
      daemonAbortSignal.removeEventListener("abort", onDaemonStop);
    },
    { once: true },
  );
  // `res` close/error, not `req`: the request closes as soon as its body has been read.
  res.on("close", () => closed.abort());
  res.on("error", () => closed.abort());
  if (res.destroyed || res.writableEnded) closed.abort();
  // A newline in the event name or id would start a new SSE field; stripped before the emptiness check.
  const field = (name: string, value?: string) => {
    const clean = value?.replace(/[\r\n\0]/g, "");
    return clean ? `${name}: ${clean}\n` : "";
  };
  const write: SseWrite = (data, event, id) => {
    if (closed.signal.aborted || res.destroyed || res.writableEnded) return;
    raw(`${field("id", id)}${field("event", event)}data: ${JSON.stringify(data)}\n\n`);
  };
  return { write, signal: closed.signal };
}

export function send(res: ServerResponse, status: number, value: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(value));
}

/** `?name=` as an integer within [min, max], or `fallback` when absent. */
export function intParam(params: URLSearchParams, name: string, fallback: number, min: number, max: number): number {
  const text = params.get(name);
  if (text === null) return fallback;
  const n = /^\d+$/.test(text.trim()) ? Number(text) : NaN;
  if (!Number.isInteger(n) || n < min || n > max) throw new HttpError(400, `${name} must be an integer ${min}..${max}`);
  return n;
}

/** `?since=` as epoch ms (finite, not negative), or undefined when absent. */
export function epochParam(params: URLSearchParams, name: string): number | undefined {
  const text = params.get(name);
  if (text === null) return undefined;
  const n = text.trim() === "" ? NaN : Number(text);
  if (!Number.isFinite(n) || n < 0 || Number.isNaN(new Date(n).getTime())) throw new HttpError(400, `${name} must be epoch ms`);
  return n;
}
