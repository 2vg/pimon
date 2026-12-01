// Node.js convenience helpers for connecting to a local pimon daemon home (`$PIMON_HOME` or `~/.pimon`).
import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { PimonClient, type PimonClientOptions } from "./client.ts";

export * from "./client.ts";

/** The daemon's port when neither `PIMON_PORT` nor `settings.port` says otherwise. */
export const DEFAULT_PORT = 18720;

/** Resolves the pimon home directory: explicit arg > PIMON_HOME > `~/.pimon` (an empty variable counts as unset). */
export function defaultPimonHome(explicit?: string): string {
  return path.resolve(explicit || process.env.PIMON_HOME || path.join(os.homedir(), ".pimon"));
}

/** A TCP port, strictly: digits only, 1..65535. `what` names the source in the error. */
export function parsePort(value: string | number, what: string): number {
  const text = String(value).trim();
  const n = /^\d+$/.test(text) ? Number(text) : NaN;
  if (!Number.isInteger(n) || n < 1 || n > 65535) throw new Error(`Invalid ${what} ${JSON.stringify(value)}: expected an integer 1..65535`);
  return n;
}

/** Hosts that only this machine can reach. */
export function isLoopbackHost(host: string): boolean {
  const bare = host.trim().toLowerCase().replace(/^\[|\]$/g, "");
  return bare === "127.0.0.1" || bare === "::1" || bare === "localhost";
}

/** Where and how to reach the local daemon, from `readLocalConnection`. */
export interface LocalConnectionInfo {
  /** The pimon home directory. */
  home: string;
  /** Host to connect to (`0.0.0.0` / `::` become `127.0.0.1`). */
  host: string;
  port: number;
  /** `http://<host>:<port>`. */
  baseUrl: string;
  /** Bearer token from `<home>/token`. */
  token: string;
}

/**
 * Reads host, port, and bearer token from a local pimon home directory. Precedence: options, then
 * `PIMON_HOST` / `PIMON_PORT`, then `settings.json`, then `127.0.0.1:18720`. Throws when there is no token.
 */
export function readLocalConnection(options?: { home?: string; host?: string; port?: number }): LocalConnectionInfo {
  const home = defaultPimonHome(options?.home);
  const settingsPath = path.join(home, "settings.json");
  let settings: { host?: unknown; port?: unknown } = {};
  if (existsSync(settingsPath)) {
    try {
      const rawText = readFileSync(settingsPath, "utf8");
      const parsed: unknown = JSON.parse(rawText.charCodeAt(0) === 0xfeff ? rawText.slice(1) : rawText);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        settings = parsed as { host?: unknown; port?: unknown };
      }
    } catch (error) {
      throw new Error(`Cannot read ${settingsPath}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  const rawHost = (options?.host || process.env.PIMON_HOST || (typeof settings.host === "string" && settings.host) || "127.0.0.1")
    .trim()
    .replace(/^\[|\]$/g, "");
  // When the daemon listens on 0.0.0.0 or ::, a local client connects via loopback.
  const host = rawHost === "0.0.0.0" || rawHost === "::" ? "127.0.0.1" : rawHost;
  const port =
    options?.port !== undefined
      ? parsePort(options.port, "port")
      : process.env.PIMON_PORT
        ? parsePort(process.env.PIMON_PORT, "PIMON_PORT")
        : settings.port !== undefined
          ? parsePort(settings.port as number, `settings.port in ${settingsPath}`)
          : DEFAULT_PORT;
  const tokenPath = path.join(home, "token");
  if (!existsSync(tokenPath)) {
    throw new Error(`No token found at ${tokenPath}. Start the daemon first (pimon start).`);
  }
  const token = readFileSync(tokenPath, "utf8").trim();
  if (!token) {
    throw new Error(`Token file ${tokenPath} is empty. Restart the daemon after deleting it.`);
  }
  const baseUrl = `http://${host.includes(":") ? `[${host}]` : host}:${port}`;
  return { home, host, port, baseUrl, token };
}

/** Creates a `PimonClient` for the local daemon home; throws synchronously when there is no token. */
export function connectLocal(
  options?: { home?: string; host?: string; port?: number } & Omit<PimonClientOptions, "baseUrl" | "token">,
): PimonClient {
  const conn = readLocalConnection(options);
  return new PimonClient({
    baseUrl: conn.baseUrl,
    token: conn.token,
    fetch: options?.fetch,
    timeoutMs: options?.timeoutMs,
    onParseError: options?.onParseError,
  });
}
