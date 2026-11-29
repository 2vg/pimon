// E2E tests for SDK version compatibility, built-in plugin shortcuts, live plugin management &
// hot reload (ESM cache busting + safe rollback on syntax error), PimonClient, and graceful API shutdown.
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { compareSemver, importPlugin, resolvePluginFile } from "../../daemon/plugin-loader.ts";
import { PimonClient, PimonClientError } from "../../sdk/client.ts";
import { connectLocal } from "../../sdk/client-node.ts";
import { PLUGIN_SDK_VERSION } from "../../sdk/plugin.ts";

const ROOT = path.resolve(import.meta.dirname, "../..");
const children: ChildProcess[] = [];
const dirs: string[] = [];

afterEach(() => {
  for (const child of children.splice(0)) if (child.exitCode === null) child.kill("SIGKILL");
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tmpDir(prefix = "pimon-hotreload-"): string {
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

async function startDaemon(home: string, port: number, env: Record<string, string> = {}) {
  const child = spawn(process.execPath, ["--import", "tsx", "daemon/main.ts"], {
    cwd: ROOT,
    env: { ...process.env, PIMON_HOME: home, PIMON_PORT: String(port), ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  children.push(child);
  let out = "";
  child.stdout!.on("data", (c) => (out += c));
  child.stderr!.on("data", (c) => (out += c));
  const exited = new Promise<number | null>((resolve) => child.once("exit", (code) => resolve(code)));
  const deadline = Date.now() + 15_000;
  while (!out.includes("recovered:")) {
    if (Date.now() > deadline || child.exitCode !== null) throw new Error(`Daemon failed to start:\n${out}`);
    await new Promise((r) => setTimeout(r, 50));
  }
  const token = readFileSync(path.join(home, "token"), "utf8").trim();
  const client = new PimonClient({ baseUrl: `http://127.0.0.1:${port}`, token });
  return { child, exited, client, token, output: () => out };
}

describe("SDK version compatibility & plugin resolution", () => {
  it("compares semver correctly and enforces minSdkVersion during importPlugin", async () => {
    expect(PLUGIN_SDK_VERSION).toBe("0.1.0");
    expect(compareSemver("1.1.0", "1.0.0")).toBe(1);
    expect(compareSemver("1.1.0", "1.1.0")).toBe(0);
    expect(compareSemver("1.1.0", "1.2.0")).toBe(-1);
    // Prereleases sort before their release, field by field (numeric < alphanumeric).
    expect(compareSemver("0.1.0-alpha.1", "0.1.0")).toBe(-1);
    expect(compareSemver("0.1.0", "0.1.0-alpha.1")).toBe(1);
    expect(compareSemver("0.1.0-alpha.1", "0.1.0-alpha.2")).toBe(-1);
    expect(compareSemver("0.1.0-alpha.10", "0.1.0-alpha.2")).toBe(1);
    expect(compareSemver("0.1.0-alpha", "0.1.0-alpha.1")).toBe(-1);
    expect(compareSemver("0.1.0-1", "0.1.0-alpha")).toBe(-1);
    expect(compareSemver("0.1.0-beta", "0.1.0-alpha.9")).toBe(1);
    expect(compareSemver("0.1.0+build.5", "0.1.0")).toBe(0);

    const dir = tmpDir();
    const okFile = path.join(dir, "ok-plugin.mjs");
    writeFileSync(
      okFile,
      `export default { name: "ok-ver", apiVersion: 1, version: "0.1.0", minSdkVersion: "0.1.0-alpha.1", start() { return {}; } };\n`,
    );
    const loaded = await importPlugin(okFile, dir);
    expect(loaded.name).toBe("ok-ver");
    expect(loaded.version).toBe("0.1.0");

    const futureFile = path.join(dir, "future-plugin.mjs");
    writeFileSync(
      futureFile,
      `export default { name: "future", apiVersion: 1, minSdkVersion: "9.9.9", start() { return {}; } };\n`,
    );
    await expect(importPlugin(futureFile, dir)).rejects.toThrow(`requires pimon SDK >= 9.9.9, but running SDK is ${PLUGIN_SDK_VERSION}`);
  });

  it("has no built-in shortcut names: plugins resolve by path or package", () => {
    // A bare name is a package specifier, even where <base>/plugins/<name> exists.
    const base = tmpDir();
    mkdirSync(path.join(base, "plugins", "demo"), { recursive: true });
    writeFileSync(path.join(base, "plugins", "demo", "plugin.ts"), "export default {};\n");
    expect(resolvePluginFile("demo", base)).toEqual({ kind: "package", target: "demo" });
    const byPath = resolvePluginFile("./plugins/demo", base);
    expect(byPath.kind).toBe("file");
    expect(byPath.target).toMatch(/plugins[\\/]demo[\\/]plugin\.ts$/);
  });

  it("resolves an ESM-only package installed under baseDir/node_modules", () => {
    const dir = tmpDir();
    const pkg = path.join(dir, "node_modules", "@acme", "esm-plugin");
    mkdirSync(path.join(pkg, "dist"), { recursive: true });
    writeFileSync(
      path.join(pkg, "package.json"),
      JSON.stringify({ name: "@acme/esm-plugin", type: "module", exports: { ".": { import: "./dist/index.js" } } }),
    );
    writeFileSync(path.join(pkg, "dist", "index.js"), "export default {};\n");
    const resolved = resolvePluginFile("@acme/esm-plugin", dir);
    expect(resolved.kind).toBe("file");
    expect(resolved.target).toBe(path.join(pkg, "dist", "index.js"));
  });
});

describe("PimonClient, live plugin management, hot reload & graceful shutdown", { timeout: 35_000 }, () => {
  it("supports live add/disable/enable/hot-reload/remove and keeps old plugin on broken reload", async () => {
    const home = tmpDir();
    const port = await freePort();
    const pluginFile = path.join(home, "dynamic-plugin.mjs");
    writeFileSync(
      pluginFile,
      `export default {
  name: "dyn",
  apiVersion: 1,
  version: "1.0.0",
  description: "dynamic test plugin",
  start(ctx) {
    ctx.rpc.handle("dyn.version", () => ({ v: 1, sdk: ctx.sdkVersion, node: ctx.node.name }));
    ctx.http.route("GET", "/ping", () => ({ status: 200, body: { v: 1 } }), { auth: "admin" });
    return { protectedExceptions: ["notes"] };
  },
};\n`,
    );

    const daemon = await startDaemon(home, port);
    const localClient = connectLocal({ home, port });

    // Node metadata + catalog
    const node = await localClient.node();
    expect(node.sdkVersion).toBe(PLUGIN_SDK_VERSION);
    expect(node.apiVersion).toBe(1);
    expect(node.plugins).toEqual([]);

    // Live add (persists to settings.json and starts immediately without restart)
    const added = await daemon.client.plugins.add({ module: "./dynamic-plugin.mjs" });
    expect(added).toMatchObject({ name: "dyn", enabled: true, loaded: true, version: "1.0.0", reloads: 0 });
    expect(await daemon.client.rpc("dyn.version")).toMatchObject({ v: 1, sdk: PLUGIN_SDK_VERSION });
    expect(await daemon.client.request("GET", "/plugins/dyn/ping")).toEqual({ v: 1 });

    // Hot reload: edit file on disk to v2 and reload without restarting daemon
    writeFileSync(
      pluginFile,
      `export default {
  name: "dyn",
  apiVersion: 1,
  version: "2.0.0",
  start(ctx) {
    ctx.rpc.handle("dyn.version", () => ({ v: 2, sdk: ctx.sdkVersion }));
    ctx.http.route("GET", "/ping", () => ({ status: 200, body: { v: 2 } }), { auth: "admin" });
    return {};
  },
};\n`,
    );
    const reloaded = await daemon.client.plugins.reload("dyn");
    expect(reloaded).toMatchObject({ name: "dyn", loaded: true, version: "2.0.0", reloads: 1 });
    expect(await daemon.client.rpc("dyn.version")).toEqual({ v: 2, sdk: PLUGIN_SDK_VERSION });
    expect(await daemon.client.request("GET", "/plugins/dyn/ping")).toEqual({ v: 2 });

    // Broken reload: syntax error must NOT tear down the running v2 plugin
    writeFileSync(pluginFile, `export default {{{ broken syntax\n`);
    await expect(daemon.client.plugins.reload("dyn")).rejects.toBeInstanceOf(PimonClientError);
    expect(await daemon.client.rpc("dyn.version")).toEqual({ v: 2, sdk: PLUGIN_SDK_VERSION });

    // Disable & re-enable
    const disabled = await daemon.client.plugins.disable("dyn");
    expect(disabled).toMatchObject({ name: "dyn", enabled: false, loaded: false });
    await expect(daemon.client.rpc("dyn.version")).rejects.toThrow(/No RPC dyn\.version/);

    // Restore valid file, re-enable
    writeFileSync(
      pluginFile,
      `export default { name: "dyn", apiVersion: 1, version: "3.0.0", start(ctx) { ctx.rpc.handle("dyn.version", () => ({ v: 3 })); return {}; } };\n`,
    );
    const enabled = await daemon.client.plugins.enable("dyn");
    expect(enabled).toMatchObject({ name: "dyn", enabled: true, loaded: true, version: "3.0.0" });
    expect(await daemon.client.rpc("dyn.version")).toEqual({ v: 3 });

    // Remove
    expect(await daemon.client.plugins.remove("dyn")).toEqual({ removed: true });
    expect(await daemon.client.plugins.list()).toEqual([]);

    // Graceful shutdown via POST /shutdown works on Windows too (exit code 0, lock removed)
    expect(await daemon.client.shutdown()).toEqual({ ok: true });
    expect(await daemon.exited).toBe(0);
    expect(existsSync(path.join(home, "daemon.lock"))).toBe(false);
  });
});
