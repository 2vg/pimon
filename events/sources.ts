// Outside event sources: a source type is a module that starts a source from its options and
// publishes what it hears on the bus under `<type>/<name>`. Everything a source reports carries
// trust `external` unless the type vouches for who is on the other end (`owner` trust). Rules
// decide what wakes whom.
//
// Built in: `webhook` (POST /hook/<name> with a per-hook secret and/or an HMAC signature of the raw
// body, e.g. GitHub's `x-hub-signature-256`). Telegram, mail, feeds... are more types on the same contract.
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { CORE_RESERVED_TOPICS } from "../shared/constants.ts";
import { errorMessage } from "../shared/errors.ts";
import { readJsonFile } from "../shared/fs.ts";
import type { EventBus, JsonValue } from "./bus.ts";

/** An HTTP request as a route handler sees it. */
export interface RouteRequest {
  method: string;
  /** The full path, without the query. */
  path: string;
  /** Lower-case header names. */
  headers: Record<string, string | string[] | undefined>;
  query: URLSearchParams;
  /** The body as UTF-8 text. */
  body: string;
  /** The body's exact bytes (signatures are over these, not the decoded text). */
  rawBody?: Buffer;
}

/** A JSON reply, or a server-sent event stream that runs until the client goes away. */
export type RouteResponse =
  | { status: number; body: unknown }
  | { status?: number; sse(send: (data: unknown, event?: string, id?: string) => void, signal: AbortSignal): void };

/** Adds an HTTP route to the daemon's API. `auth: "none"` routes check their own credentials. */
export interface RouteRegistrar {
  route(
    method: string,
    pathname: string,
    handler: (request: RouteRequest) => Promise<RouteResponse> | RouteResponse,
    options: { auth: "admin" | "none" },
  ): () => void;
}

export interface SourceApi {
  name: string;
  options: Record<string, unknown>;
  /** Publishes `<type>/<name>[/<subtopic>]` with trust `external` unless the type vouches (`owner`). */
  publish(payload: Record<string, JsonValue>, options?: { subtopic?: string; trust?: "external" | "owner" }): void;
  http: RouteRegistrar;
  dataDir: string;
  log(line: string): void;
}

/** A kind of outside source (`ctx.events.sources.registerType`). */
export interface SourceType {
  /** The `type` in `sources.json` and the topic root, `[a-z0-9][a-z0-9_-]*`. */
  type: string;
  /** One line describing what it listens to. */
  summary: string;
  /** Zod schema each source's `options` are parsed with. */
  options: z.ZodType;
  /** Starts one source; `stop` runs when it is removed or the daemon stops. */
  start(api: SourceApi): { stop(): void } | Promise<{ stop(): void }>;
}

export const SourceConfigSchema = z.object({
  /** The source publishes `<type>/<name>`. */
  name: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,40}$/),
  /** A registered source type; `webhook` is built in. */
  type: z.string(),
  enabled: z.boolean().default(true),
  /** Checked by the source type's `options` schema. */
  options: z.record(z.string(), z.unknown()).default({}),
});
/** One `sources.json` entry after parsing. */
export type SourceConfig = z.output<typeof SourceConfigSchema>;

const MAX_BODY = 64 * 1024;

/** Constant-time secret equality without leaking the secret's byte length via short-circuiting. */
function sameSecret(given: unknown, expected: string): boolean {
  if (typeof given !== "string" || !given) return false;
  const a = createHash("sha256").update(given).digest();
  const b = createHash("sha256").update(expected).digest();
  return timingSafeEqual(a, b);
}

const HmacSchema = z
  .object({
    /** The signature header, e.g. `x-hub-signature-256`. */
    header: z.string().min(1).transform((h) => h.toLowerCase()),
    /** The HMAC key. */
    secret: z.string().min(16).optional(),
    /** The environment variable holding the secret (read when the source starts). */
    secretEnv: z.string().min(1).optional(),
    algorithm: z.enum(["sha256", "sha1"]).default("sha256"),
    /** Before the hex digest, e.g. `sha256=`. */
    prefix: z.string().default(""),
  })
  .refine((h) => h.secret || h.secretEnv, { message: "hmac needs secret or secretEnv" });

/** At least one check: an unauthenticated webhook would let anyone publish on the bus. */
const WebhookOptions = z
  .object({
    /** Expected in the `x-hook-secret` header. */
    secret: z.string().min(16).optional(),
    /** The environment variable holding the `x-hook-secret` (read when the source starts). */
    secretEnv: z.string().min(1).optional(),
    hmac: HmacSchema.optional(),
  })
  .refine((o) => o.secret || o.secretEnv || o.hmac, { message: "a webhook needs secret, secretEnv or hmac" });

/** An inline secret or the value of its environment variable, held to the same 16-character minimum. */
function resolveSecret(secret: string | undefined, secretEnv: string | undefined, what: string): string | undefined {
  if (secret || !secretEnv) return secret;
  const value = process.env[secretEnv];
  if (!value) throw new Error(`${what}: environment variable ${secretEnv} is not set`);
  if (value.length < 16) throw new Error(`${what}: environment variable ${secretEnv} must hold at least 16 characters`);
  return value;
}

/** `given` is `prefix` + the hex HMAC of `raw`; prefix and hex compare case-insensitively, in constant time. */
export function validSignature(given: unknown, raw: Buffer, hmac: { secret: string; algorithm: string; prefix: string }): boolean {
  if (typeof given !== "string" || !given) return false;
  const expected = `${hmac.prefix}${createHmac(hmac.algorithm, hmac.secret).update(raw).digest("hex")}`.toLowerCase();
  return sameSecret(given.trim().toLowerCase(), expected);
}

export const webhookSource: SourceType = {
  type: "webhook",
  summary:
    "POST `/hook/<name>` with header x-hook-secret and/or an HMAC signature header; publishes `webhook/<name>` with the JSON or text body",
  options: WebhookOptions,
  start(api) {
    const options = WebhookOptions.parse(api.options);
    const { hmac } = options;
    const secret = resolveSecret(options.secret, options.secretEnv, "secret");
    const hmacSecret = hmac && resolveSecret(hmac.secret, hmac.secretEnv, "hmac secret");
    const remove = api.http.route(
      "POST",
      `/hook/${api.name}`,
      ({ headers, body, rawBody }) => {
        // Before any crypto: an oversized body must not cost an HMAC over it.
        if ((rawBody?.length ?? Buffer.byteLength(body)) > MAX_BODY) return { status: 413, body: { error: "too large" } };
        if (secret && !sameSecret(headers["x-hook-secret"] as string | undefined, secret)) {
          return { status: 401, body: { error: "bad secret" } };
        }
        if (hmac && !validSignature(headers[hmac.header], rawBody ?? Buffer.from(body), { ...hmac, secret: hmacSecret! })) {
          return { status: 401, body: { error: "bad signature" } };
        }
        let data: JsonValue = body;
        try {
          data = JSON.parse(body) as JsonValue;
        } catch {}
        const pick = (name: string) => (typeof headers[name] === "string" ? (headers[name] as string) : null);
        api.publish({
          body: data,
          headers: { contentType: pick("content-type"), userAgent: pick("user-agent"), githubEvent: pick("x-github-event") },
        });
        return { status: 202, body: { ok: true } };
      },
      { auth: "none" },
    );
    return { stop: remove };
  },
};

export class SourceHost {
  private readonly types = new Map<string, SourceType>();
  private readonly running = new Map<string, { stop(): void | Promise<void> }>();
  private readonly starting = new Set<string>();
  private stopped = false;

  private readonly bus: EventBus;
  private readonly http: RouteRegistrar;
  private readonly dataDir: string;
  private readonly log: (line: string) => void;

  constructor(bus: EventBus, http: RouteRegistrar, dataDir: string, log: (line: string) => void = () => {}) {
    this.bus = bus;
    this.http = http;
    this.dataDir = dataDir;
    this.log = log;
    this.types.set(webhookSource.type, webhookSource);
  }

  /** The type name is the topic root its sources publish under, so it cannot be a core root. */
  registerType(type: SourceType): () => void {
    if (!/^[a-z0-9][a-z0-9_-]*$/.test(type.type)) throw new Error(`Invalid source type name ${JSON.stringify(type.type)}`);
    if (CORE_RESERVED_TOPICS.includes(`${type.type}/`)) throw new Error(`Source type ${type.type} is a core topic root`);
    this.types.set(type.type, type);
    return () => {
      if (this.types.get(type.type) === type) this.types.delete(type.type);
    };
  }

  /** Starts every enabled source in `<dataDir>/sources.json`; a broken one is reported, not fatal. */
  async loadFile(): Promise<void> {
    const file = path.join(this.dataDir, "sources.json");
    let list: unknown;
    try {
      const raw = readJsonFile(file);
      if (raw === undefined) return;
      list = (raw as { sources?: unknown } | null)?.sources ?? [];
      if (!Array.isArray(list)) throw new Error("`sources` must be an array");
    } catch (error) {
      const message = `sources.json: ${errorMessage(error)}`;
      this.log(message);
      this.bus.publish({ topic: "source/failed", source: "sources", payload: { key: "sources.json", message } });
      return;
    }
    // Entry by entry: one malformed source is reported by start(), the rest still start.
    for (const entry of list as unknown[]) {
      if ((entry as { enabled?: unknown } | null)?.enabled !== false) await this.start(entry as SourceConfig);
    }
  }

  /** Starts a source; returns an idempotent stop for it (a no-op when it failed to start). */
  async start(input: SourceConfig): Promise<() => void> {
    const key = `${input?.type}/${input?.name}`;
    let claimed = false;
    try {
      if (this.stopped) throw new Error("source host is stopped");
      const config = SourceConfigSchema.parse(input);
      const type = this.types.get(config.type);
      if (!type) throw new Error(`unknown source type ${config.type}`);
      if (this.running.has(key) || this.starting.has(key)) throw new Error(`source ${key} already runs`);
      this.starting.add(key);
      claimed = true;
      const options = type.options.parse(config.options) as Record<string, unknown>;
      const dataDir = path.join(this.dataDir, "sources", config.type, config.name);
      mkdirSync(dataDir, { recursive: true });
      let active = true;
      const handle = await type.start({
        name: config.name,
        options,
        http: this.http,
        dataDir,
        log: (line) => this.log(`source ${key}: ${line}`),
        publish: (payload, publishOptions = {}) => {
          if (!active || this.stopped) return;
          this.bus.publish({
            topic: publishOptions.subtopic ? `${key}/${publishOptions.subtopic}` : key,
            source: `source:${key}`,
            trust: publishOptions.trust ?? "external",
            payload,
          });
        },
      });
      if (this.stopped) {
        active = false;
        this.stopOne(key, handle);
        return () => {};
      }
      const wrapped = {
        stop: () => {
          active = false;
          return handle.stop();
        },
      };
      this.running.set(key, wrapped);
      this.bus.publish({ topic: "source/started", source: "sources", payload: { key } });
      return () => {
        if (this.running.get(key) !== wrapped) return;
        this.running.delete(key);
        this.stopOne(key, wrapped);
      };
    } catch (error) {
      const message = errorMessage(error);
      this.log(`source ${key} failed to start: ${message}`);
      this.bus.publish({ topic: "source/failed", source: "sources", payload: { key, message } });
      return () => {};
    } finally {
      if (claimed) this.starting.delete(key);
    }
  }

  stop(): void {
    this.stopped = true;
    const handles = [...this.running];
    this.running.clear();
    for (const [key, handle] of handles) this.stopOne(key, handle);
  }

  /** One failing source must not leave the others running; catches both sync throws and async rejections. */
  private stopOne(key: string, handle: { stop(): void | Promise<void> }): void {
    try {
      const result = handle.stop() as unknown as PromiseLike<void> | undefined;
      if (typeof result?.then === "function") {
        result.then(undefined, (error) => this.log(`source ${key} failed to stop: ${errorMessage(error)}`));
      }
    } catch (error) {
      this.log(`source ${key} failed to stop: ${errorMessage(error)}`);
    }
  }
}
