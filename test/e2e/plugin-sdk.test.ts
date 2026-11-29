// A third-party plugin on the public SDK alone (test/fixtures/hello-plugin.ts), loaded the way the
// daemon loads settings.json `plugins`, and the loader's checks.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { createPluginRuntime, importPlugin, loadPlugins, pluginRoutePath, resolveExceptions } from "../../daemon/plugin-loader.ts";
import { HELLO_PROMPT } from "../fixtures/hello-plugin.ts";
import { call, createHarness, say, type View } from "../support/core-harness.ts";
import type { PluginContext } from "../../sdk/plugin.ts";

const FIXTURES = path.resolve(import.meta.dirname, "../fixtures");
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
  const dir = mkdtempSync(path.join(os.tmpdir(), "pimon-plugin-"));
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

const greeter = (view: View) => (view.last.role === "user" ? call("hello_greet", { name: "pimon" }) : say("greeted"));

describe("a plugin on the SDK", { timeout: 20_000 }, () => {
  it("creates an agent with its own system prompt and tool, and sees hooks, events, RPCs and routes", async () => {
    const h = await createHarness({
      brains: { hello: greeter },
      plugins: ["./hello-plugin.ts"],
      pluginBaseDir: FIXTURES,
    });
    harnesses.push(h);
    expect(h.pluginRuntime.names()).toEqual(["hello"]);
    const { id } = (await h.rpc("hello.start", { cwd: h.repo, model: "faux/hello", prompt: "greet pimon" })) as { id: string };
    await waitFor(() => h.viewsOf("hello").some((v) => v.last.text === "Hello, pimon!"));
    await h.host.settle();
    const [first] = h.viewsOf("hello");
    // `replace`: the plugin's prompt is the whole system prompt.
    expect(first!.systemPrompt).toBe(HELLO_PROMPT);
    expect(first!.toolNames).toContain("hello_greet");
    const state = (await h.rpc("hello.state")) as { seen: string[]; greetings: string[]; deltas: string; dataDir: string };
    // Live state for UIs: status changes and streamed text.
    expect(state.seen).toEqual(expect.arrayContaining([`status ${id} idle`, `status ${id} running`]));
    expect(state.deltas).toContain("greeted");
    expect(state.greetings).toEqual([`${id}:pimon`]);
    expect(state.seen).toEqual(
      expect.arrayContaining([`create ${id}`, `turn ${id} completed durable`, `event ${id} completed`, "bus agent/turn/completed internal"]),
    );
    expect(state.dataDir).toBe(path.join(h.root, "home", "plugins", "hello"));
    expect(h.events.bus.recent("hello/#")).toMatchObject([{ topic: "hello/greeted", trust: "internal", payload: { name: "pimon" } }]);
    expect(h.agents.get(id)).toMatchObject({ metadata: { hello: true }, currentModeId: "full", parentId: null });
    // Unknown RPCs fail; the plugin's are taken.
    await expect(h.rpc("hello.nope")).rejects.toThrow("No RPC hello.nope");
    expect(await h.routes.get("GET /plugins/hello/status")!({} as never)).toEqual({ status: 200, body: { ok: true, greetings: [`${id}:pimon`] } });
  });

  it("serves its routes under /plugins/<name>/", async () => {
    const routes = new Map<string, (r: unknown) => unknown>();
    const h = await createHarness({ brains: {} });
    harnesses.push(h);
    const runtime = createPluginRuntime({
      host: h.host,
      events: h.events,
      pluginsDir: path.join(h.root, "home", "plugins"),
      http: {
        route: (method, pathname, handler) => {
          routes.set(`${method} ${pathname}`, handler as never);
          return () => routes.delete(`${method} ${pathname}`);
        },
      },
    });
    await runtime.start(await importPlugin("./hello-plugin.ts", FIXTURES));
    expect([...routes.keys()]).toEqual(["GET /plugins/hello/status"]);
    expect(await routes.get("GET /plugins/hello/status")!({})).toEqual({ status: 200, body: { ok: true, greetings: [] } });
    await runtime.stop();
    expect(routes.size).toBe(0);
  });

  it("lets agents use the plugin's declared directory inside the daemon home, and nothing else there", async () => {
    const tools = (view: View) => {
      if (view.last.role !== "user") return say("done");
      return call("read", { path: view.last.text });
    };
    const root = tmp();
    const home = path.join(root, "home");
    const h = await createHarness({
      brains: { tools },
      root,
      plugins: ["./hello-plugin.ts"],
      pluginBaseDir: FIXTURES,
      // The whole home protected, as the daemon does.
      hostOptions: { protectedDirs: [home] },
    });
    harnesses.push(h);
    const notes = path.join(home, "plugins", "hello", "notes");
    writeFileSync(path.join(notes, "a.txt"), "inside");
    writeFileSync(path.join(home, "plugins", "hello", "secret.txt"), "outside");
    const agent = await h.host.createChat({ cwd: h.repo, model: "faux/tools", modeId: "full" });
    await h.host.send(agent.id, path.join(notes, "a.txt"));
    await h.host.settle();
    await h.host.send(agent.id, path.join(home, "plugins", "hello", "secret.txt"));
    await h.host.settle();
    const results = h.viewsOf("tools").filter((v) => v.last.role === "toolResult").map((v) => v.last);
    expect(results[0]).toMatchObject({ isError: false, text: expect.stringContaining("inside") });
    expect(results[1]).toMatchObject({ isError: true, text: expect.stringContaining("daemon's own data directory") });
  });
});

describe("a failing plugin start", { timeout: 20_000 }, () => {
  it("stops the plugins already started and removes what the failing one registered", async () => {
    const dir = tmp();
    // Plugin a starts; plugin b registers one of everything, then throws.
    writeFileSync(
      path.join(dir, "a.mjs"),
      `export default { name: "a", apiVersion: 1, start(ctx) {
        ctx.hooks.on("agent.create.after", () => {});
        ctx.rpc.handle("a.ping", () => "pong");
        return { stop() { globalThis.__pimonStopped = [...(globalThis.__pimonStopped ?? []), "a"]; } };
      } };`,
    );
    writeFileSync(
      path.join(dir, "b.mjs"),
      `export default { name: "b", apiVersion: 1, start(ctx) {
        ctx.hooks.on("agent.create.after", () => {});
        ctx.hooks.on("agent.open.before", () => {});
        ctx.rpc.handle("b.ping", () => "pong");
        ctx.http.route("GET", "/x", () => ({ status: 200, body: {} }), { auth: "admin" });
        ctx.events.subscribe("#", () => {});
        ctx.events.reserveTopics(["b/"]);
        ctx.events.grantTools(() => true);
        ctx.agents.subscribe(() => {});
        throw new Error("b breaks");
      } };`,
    );
    const h = await createHarness({ brains: {} });
    harnesses.push(h);
    const hooks = (name: string) => ((h.host as any).hooks.get(name) ?? []).length;
    const before = { create: hooks("agent.create.after"), open: hooks("agent.open.before"), listeners: (h.host as any).eventListeners.size };
    const routes = new Map<string, unknown>();
    const runtime = createPluginRuntime({
      host: h.host,
      events: h.events,
      pluginsDir: path.join(h.root, "home", "plugins"),
      http: {
        route: (method, pathname, handler) => {
          routes.set(`${method} ${pathname}`, handler);
          return () => routes.delete(`${method} ${pathname}`);
        },
      },
    });
    (globalThis as { __pimonStopped?: string[] }).__pimonStopped = [];
    await expect(loadPlugins(["./a.mjs", "./b.mjs"], runtime, dir)).rejects.toThrow("plugin ./b.mjs failed to start: b breaks");
    expect((globalThis as { __pimonStopped?: string[] }).__pimonStopped).toEqual(["a"]);
    expect(runtime.names()).toEqual([]);
    await expect(runtime.rpc.call("a.ping")).rejects.toThrow("No RPC a.ping");
    await expect(runtime.rpc.call("b.ping")).rejects.toThrow("No RPC b.ping");
    expect(routes.size).toBe(0);
    expect(hooks("agent.create.after")).toBe(before.create);
    expect(hooks("agent.open.before")).toBe(before.open);
    expect((h.host as any).eventListeners.size).toBe(before.listeners);
    expect(h.events.reservedTopics()).not.toContain("b/");
    // The grant is gone too: a new agent gets no bus tools.
    const request = { tools: [] } as never;
    for (const handler of (h.host as any).hooks.get("agent.open.before") ?? []) {
      const next = await handler({ request });
      expect(next?.tools ?? []).toEqual([]);
    }
  });

  it("removes what a plugin forgot to remove in its own stop", async () => {
    const h = await createHarness({ brains: {} });
    harnesses.push(h);
    const runtime = createPluginRuntime({ host: h.host, events: h.events, pluginsDir: path.join(h.root, "home", "plugins") });
    await runtime.start({
      name: "sloppy",
      apiVersion: 1,
      start(ctx) {
        ctx.rpc.handle("sloppy.ping", () => "pong");
        ctx.events.reserveTopics(["sloppy/"]);
        return {};
      },
    });
    expect(await runtime.rpc.call("sloppy.ping")).toBe("pong");
    await runtime.stop();
    await expect(runtime.rpc.call("sloppy.ping")).rejects.toThrow("No RPC");
    expect(h.events.reservedTopics()).not.toContain("sloppy/");
  });

  it("undoes at once what a plugin registers after it was stopped", async () => {
    const h = await createHarness({ brains: {} });
    harnesses.push(h);
    const runtime = createPluginRuntime({ host: h.host, events: h.events, pluginsDir: path.join(h.root, "home", "plugins") });
    let late: PluginContext | undefined;
    await runtime.start({
      name: "late",
      apiVersion: 1,
      start(ctx) {
        late = ctx;
        return {};
      },
    });
    await runtime.stopOne("late");
    // e.g. an async `sources.start` resolving after the stop
    late!.rpc.handle("late.ping", () => "pong");
    late!.events.reserveTopics(["late/"]);
    await expect(runtime.rpc.call("late.ping")).rejects.toThrow("No RPC");
    expect(h.events.reservedTopics()).not.toContain("late/");
  });
});

describe("plugin loader checks", { timeout: 20_000 }, () => {
  it("keeps plugin routes under /plugins/<name>/", () => {
    expect(pluginRoutePath("p", "/status")).toBe("/plugins/p/status");
    expect(pluginRoutePath("p", "a//b/")).toBe("/plugins/p/a/b");
    for (const bad of ["", "/", "../x", "a/../../x", "./x", "a?b", "a#b", "a\\b", "a\0b"]) {
      expect(() => pluginRoutePath("p", bad), bad).toThrow("bad route path");
    }
  });

  it("loads a package installed next to the settings, and a relative file without ./", async () => {
    const dir = tmp();
    mkdirSync(path.join(dir, "node_modules", "pimon-test-pkg"), { recursive: true });
    writeFileSync(path.join(dir, "node_modules", "pimon-test-pkg", "package.json"), JSON.stringify({ name: "pimon-test-pkg", main: "index.mjs" }));
    writeFileSync(path.join(dir, "node_modules", "pimon-test-pkg", "index.mjs"), 'export default { name: "pkg", apiVersion: 1, start: () => ({}) };');
    expect((await importPlugin("pimon-test-pkg", dir)).name).toBe("pkg");
    writeFileSync(path.join(dir, "local.mjs"), 'export default { name: "local", apiVersion: 1, start: () => ({}) };');
    expect((await importPlugin("local.mjs", dir)).name).toBe("local");
  });

  it("re-imports a CommonJS entry on bustCache (require.cache, not only the ESM query)", () => {
    // A real Node child: vitest's module runner re-evaluates a .cjs on its own and would hide the bug.
    const dir = tmp();
    const loader = pathToFileURL(path.resolve(import.meta.dirname, "../../daemon/plugin-loader.ts")).href;
    const script = [
      'import { writeFileSync } from "node:fs";',
      `import { importPlugin } from ${JSON.stringify(loader)};`,
      `const dir = ${JSON.stringify(dir)};`,
      'const write = (v) => writeFileSync(dir + "/p.cjs", "module.exports = { name: \\"cjs\\", apiVersion: 1, start: () => ({}), v: " + v + " };");',
      "write(1);",
      'const a = await importPlugin("./p.cjs", dir);',
      "write(2);",
      'const b = await importPlugin("./p.cjs", dir, { bustCache: true });',
      "console.log(a.v, b.v);",
    ].join("\n");
    expect(execFileSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8" }).trim()).toBe("1 2");
  }, 30_000);

  it("refuses protected exceptions that leave the plugin's data directory", () => {
    const dir = tmp();
    const data = path.join(dir, "plugins", "x");
    mkdirSync(data, { recursive: true });
    expect(resolveExceptions(data, ["shared", "a/b"])).toEqual([path.join(data, "shared"), path.join(data, "a", "b")]);
    expect(() => resolveExceptions(data, ["../y"])).toThrow("outside the plugin's data directory");
    expect(() => resolveExceptions(data, ["a/../../y"])).toThrow("outside");
    expect(() => resolveExceptions(data, [dir])).toThrow("outside");
    expect(() => resolveExceptions(data, "shared")).toThrow("array");
    expect(() => resolveExceptions(data, [""])).toThrow("bad path");
    // The whole data directory is not an exception.
    expect(() => resolveExceptions(data, ["."])).toThrow("outside");
    expect(() => resolveExceptions(data, ["a/.."])).toThrow("outside");
    // A symlink inside that points out of it.
    symlinkSync(dir, path.join(data, "link"), process.platform === "win32" ? "junction" : "dir");
    expect(() => resolveExceptions(data, ["link/home"])).toThrow("outside");
  });

  it("fails the start of a plugin whose exception escapes, and of one that throws or is malformed", async () => {
    await expect(
      createHarness({ brains: {}, plugins: [{ module: "./hello-plugin.ts", options: { exceptions: ["../../token"] } }], pluginBaseDir: FIXTURES }),
    ).rejects.toThrow("plugin ./hello-plugin.ts failed to start: protectedExceptions: ../../token is outside the plugin's data directory");
    await expect(
      createHarness({ brains: {}, plugins: [{ module: "./hello-plugin.ts", options: { failStart: true } }], pluginBaseDir: FIXTURES }),
    ).rejects.toThrow("hello refuses to start");
    await expect(
      createHarness({ brains: {}, plugins: ["./hello-plugin.ts", "./hello-plugin.ts"], pluginBaseDir: FIXTURES }),
    ).rejects.toThrow("loaded twice");
    await expect(
      createHarness({ brains: {}, plugins: ["./missing.ts"], pluginBaseDir: FIXTURES }),
    ).rejects.toThrow("no such file");
    // A disabled entry is skipped.
    const h = await createHarness({ brains: {}, plugins: [{ module: "./missing.ts", enabled: false }], pluginBaseDir: FIXTURES });
    harnesses.push(h);
    expect(h.pluginRuntime.names()).toEqual([]);
  });

  it("checks apiVersion, name and start", async () => {
    const dir = tmp();
    const write = (name: string, body: string) => {
      writeFileSync(path.join(dir, name), body);
      return `./${name}`;
    };
    await expect(importPlugin(write("v2.mjs", 'export default { name: "a", apiVersion: 2, start() {} };'), dir)).rejects.toThrow("apiVersion must be 1");
    await expect(importPlugin(write("noname.mjs", 'export default { name: "", apiVersion: 1, start() {} };'), dir)).rejects.toThrow("bad plugin name");
    await expect(importPlugin(write("bad.mjs", 'export default { name: "../x", apiVersion: 1, start() {} };'), dir)).rejects.toThrow("bad plugin name");
    for (const name of ["x.", "x-", "con", "NUL", "nul", "com1", "lpt9.txt"]) {
      await expect(importPlugin(write(`n-${name}.mjs`, `export default { name: ${JSON.stringify(name)}, apiVersion: 1, start() {} };`), dir)).rejects.toThrow("bad plugin name");
    }
    await expect(importPlugin(write("nostart.mjs", 'export default { name: "a", apiVersion: 1 };'), dir)).rejects.toThrow("start is not a function");
    await expect(importPlugin(write("none.mjs", "export const x = 1;"), dir)).rejects.toThrow("no plugin export");
    const named = await importPlugin(write("named.mjs", 'export const plugin = { name: "named", apiVersion: 1, start: () => ({}) };'), dir);
    expect(named.name).toBe("named");
  });
});
