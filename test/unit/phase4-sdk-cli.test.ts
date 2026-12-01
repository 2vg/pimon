// Regression tests for Phase 4 (SDK client / client-node) and Phase 5 (CLI) hardening.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseArgs, portFlag, readTailLines } from "../../cli/args.ts";
import { createTokenChecker, globMatch, parseWebhookPort, partialMatch } from "../../daemon/http-protocol.ts";
import { readLocalConnection } from "../../sdk/client-node.ts";
import { parseSseStream, PimonClient, PimonClientError } from "../../sdk/client.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function tmp(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "pimon-p4-"));
  dirs.push(dir);
  return dir;
}

describe("sdk/client SSE cancellation and error parsing", () => {
  it("cancels the underlying stream reader when consumer breaks early", async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('data: {"n":1}\n\ndata: {"n":2}\n\n'));
      },
      cancel() {
        cancelled = true;
      },
    });
    for await (const frame of parseSseStream(body)) {
      expect(frame.data).toBe('{"n":1}');
      break;
    }
    expect(cancelled).toBe(true);
  });

  it("parses JSON error bodies from failed SSE responses into PimonClientError", async () => {
    const client = new PimonClient({
      baseUrl: "http://127.0.0.1:1",
      token: "tok",
      fetch: async () => new Response(JSON.stringify({ error: "invalid topic pattern" }), { status: 400 }),
    });
    const iter = client.streamSse("/events/stream");
    await expect(iter.next()).rejects.toMatchObject({
      name: "PimonClientError",
      status: 400,
      message: "invalid topic pattern",
      body: { error: "invalid topic pattern" },
    } satisfies Partial<PimonClientError>);
  });

  it("clamps Infinity timeoutMs without overflowing setTimeout to 1ms", async () => {
    const client = new PimonClient({
      baseUrl: "http://127.0.0.1:1",
      token: "tok",
      fetch: async (_url, init) => {
        await new Promise((r) => setTimeout(r, 15));
        expect(init?.signal?.aborted).toBe(false);
        return new Response('{"ok":true}', { status: 200 });
      },
    });
    expect(await client.request("GET", "/ok", undefined, { timeoutMs: Number.POSITIVE_INFINITY })).toEqual({ ok: true });
  });
});

describe("sdk/client-node local connection hardening", () => {
  it("normalizes bracketed IPv6 hosts without double-bracketing and tolerates null settings.json", () => {
    const home = tmp();
    writeFileSync(path.join(home, "token"), "secret-token\n");
    writeFileSync(path.join(home, "settings.json"), "null");
    expect(readLocalConnection({ home, host: "[::1]", port: 18720 }).baseUrl).toBe("http://[::1]:18720");
    expect(readLocalConnection({ home, host: "[::]", port: 18720 }).baseUrl).toBe("http://127.0.0.1:18720");
  });

  it("rejects an empty token file with a clear error", () => {
    const home = tmp();
    writeFileSync(path.join(home, "token"), "   \n");
    expect(() => readLocalConnection({ home })).toThrow(/empty/i);
  });
});

describe("cli/args parsing and log tailing", () => {
  it("parses hyphen-prefixed values for value flags, bundled short flags, and attached values", () => {
    expect(parseArgs(["agent", "create", "--prompt", "- list tasks", "--model", "mock/a"])).toEqual({
      positionals: ["agent", "create"],
      flags: { prompt: "- list tasks", model: "mock/a" },
    });
    expect(parseArgs(["logs", "-fn", "25"])).toEqual({
      positionals: ["logs"],
      flags: { follow: true, lines: "25" },
    });
    expect(parseArgs(["logs", "-fn50"])).toEqual({
      positionals: ["logs"],
      flags: { follow: true, lines: "50" },
    });
    expect(portFlag({ port: "18720" })).toBe(18720);
    expect(() => portFlag({ port: "0" })).toThrow();
  });

  it("readTailLines handles zero lines, small files, and multi-chunk files (>64KB)", () => {
    const dir = tmp();
    const file = path.join(dir, "daemon.log");
    const lines = Array.from({ length: 2000 }, (_, i) => `line-${String(i).padStart(4, "0")}-${"x".repeat(60)}`);
    writeFileSync(file, `${lines.join("\n")}\n`);
    expect(readTailLines(file, 0)).toEqual([]);
    expect(readTailLines(file, 3)).toEqual(lines.slice(-3));
    expect(readTailLines(file, 1500)).toEqual(lines.slice(-1500));
  });
});

describe("daemon/http-protocol helpers", () => {
  it("validates webhookPort, token checking, and profile matchers", () => {
    expect(parseWebhookPort(undefined)).toBeNull();
    expect(parseWebhookPort(0)).toBeNull();
    expect(parseWebhookPort("0")).toBeNull();
    expect(parseWebhookPort("8080")).toBe(8080);
    expect(() => parseWebhookPort("70000")).toThrow();

    expect(globMatch("anthropic/*", "anthropic/claude-sonnet")).toBe(true);
    expect(globMatch("anthropic/*", "openai/gpt-5")).toBe(false);
    expect(partialMatch({ a: { b: 1 } }, { a: { b: 1, c: 2 }, d: 3 })).toBe(true);
    expect(partialMatch({ a: { b: 1 } }, { a: { b: 2 } })).toBe(false);

    const check = createTokenChecker("my-secret");
    expect(check({ headers: { authorization: "Bearer my-secret" } } as never)).toBe(true);
    expect(check({ headers: { authorization: "Bearer wrong" } } as never)).toBe(false);
    expect(check({ headers: {} } as never)).toBe(false);
  });
});
