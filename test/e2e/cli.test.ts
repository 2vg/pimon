// E2E tests for the `pimon` CLI: init, start -d, status, plugin add/list/disable/enable/reload/remove,
// service print, and graceful stop.
import { execFile, spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeAll, describe, expect, it } from "vitest";

const execFileAsync = promisify(execFile);
const ROOT = path.resolve(import.meta.dirname, "../..");
const dirs: string[] = [];
const homesToStop: Array<{ home: string; port: number }> = [];

type Runner = (args: string[]) => Promise<{ stdout: string; stderr: string }>;
const runner =
  (argv: string[], env: NodeJS.ProcessEnv = {}): Runner =>
  (args) =>
    execFileAsync(process.execPath, [...argv, ...args], { cwd: ROOT, timeout: 25_000, env: { ...process.env, ...env } });
const runCli = runner(["--import", "tsx", path.join(ROOT, "cli", "pimon.ts")]);
// cli/bin.mjs on the fresh bundle (built in beforeAll), never the tsx fallback.
const runBin = runner([path.join(ROOT, "cli", "bin.mjs")], { PIMON_CLI_DEV: "" });

beforeAll(async () => {
  await execFileAsync(process.execPath, [path.join(ROOT, "scripts", "build-cli.mjs")], { cwd: ROOT, timeout: 25_000 });
}, 30_000);

afterEach(async () => {
  for (const target of homesToStop.splice(0)) {
    await runCli(["stop", "--force", "--home", target.home, "--port", String(target.port)]).catch(() => {});
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  await new Promise((resolve) => server.close(resolve));
  return port;
}

describe("pimon CLI", { timeout: 45_000 }, () => {
  it.each([
    ["tsx", runCli],
    ["bundled bin.mjs", runBin],
  ] as const)("initializes, starts detached daemon, manages plugins + hot reload, renders service, and stops cleanly (%s)", async (_name, runCli) => {
    const home = mkdtempSync(path.join(os.tmpdir(), "pimon-cli-"));
    dirs.push(home);
    const port = await freePort();
    homesToStop.push({ home, port });

    // 1. init
    const initRes = await runCli(["init", "--home", home, "--port", String(port), "--name", "cli-node", "--json"]);
    const initJson = JSON.parse(initRes.stdout);
    expect(initJson.settings).toMatchObject({ port, nodeName: "cli-node", plugins: [] });

    // 2. service print (pure template check, does not modify OS)
    const svcRes = await runCli(["service", "print", "--home", home, "--port", String(port), "--json"]);
    const svcJson = JSON.parse(svcRes.stdout);
    expect(svcJson.content).toContain(home);
    expect(svcJson.content).toContain("daemon");

    // 3. start -d (detached)
    const startRes = await runCli(["start", "-d", "--home", home, "--json"]);
    const startJson = JSON.parse(startRes.stdout);
    expect(startJson.node.name).toBe("cli-node");

    // 4. status
    const statusRes = await runCli(["status", "--home", home, "--json"]);
    const statusJson = JSON.parse(statusRes.stdout);
    expect(statusJson.running).toBe(true);
    expect(statusJson.node.name).toBe("cli-node");

    // 5. starting again finds the running daemon instead of spawning a second one
    const againRes = await runCli(["start", "-d", "--home", home, "--json"]);
    expect(JSON.parse(againRes.stdout)).toMatchObject({ alreadyRunning: true, pid: startJson.pid });

    // 6. core works with zero plugins: the model list
    const modelsRes = await runCli(["models", "--home", home, "--json"]);
    expect(Array.isArray(JSON.parse(modelsRes.stdout))).toBe(true);

    // 7. live plugin add/list/reload/disable/enable/remove
    const modFile = path.join(home, "sample.mjs");
    writeFileSync(modFile, `export default { name: "sample", apiVersion: 1, version: "1.0.0", start() { return {}; } };\n`);
    const addRes = await runCli(["plugin", "add", modFile, "--home", home, "--json"]);
    expect(JSON.parse(addRes.stdout)).toMatchObject({ name: "sample", loaded: true, version: "1.0.0" });

    writeFileSync(modFile, `export default { name: "sample", apiVersion: 1, version: "1.1.0", start() { return {}; } };\n`);
    const reloadRes = await runCli(["plugin", "reload", "sample", "--home", home, "--json"]);
    expect(JSON.parse(reloadRes.stdout)).toMatchObject({ name: "sample", version: "1.1.0", reloads: 1 });

    const disRes = await runCli(["plugin", "disable", "sample", "--home", home, "--json"]);
    expect(JSON.parse(disRes.stdout)).toMatchObject({ name: "sample", enabled: false, loaded: false });

    const enRes = await runCli(["plugin", "enable", "sample", "--home", home, "--json"]);
    expect(JSON.parse(enRes.stdout)).toMatchObject({ name: "sample", enabled: true, loaded: true });

    const rmRes = await runCli(["plugin", "remove", "sample", "--home", home, "--json"]);
    expect(JSON.parse(rmRes.stdout)).toEqual({ removed: true });

    // 6. stop
    const stopRes = await runCli(["stop", "--home", home, "--json"]);
    expect(JSON.parse(stopRes.stdout).stopped).toBe(true);
    expect(existsSync(path.join(home, "daemon.lock"))).toBe(false);
  });
});

describe("pimon start -d", { timeout: 30_000 }, () => {
  it("fails fast with the daemon's own error when it exits during start", async () => {
    const home = mkdtempSync(path.join(os.tmpdir(), "pimon-cli-early-"));
    dirs.push(home);
    const started = Date.now();
    const failure = await runCli(["start", "-d", "--home", home, "--host", "0.0.0.0", "--port", String(await freePort())]).then(
      () => null,
      (error: { stderr: string }) => error,
    );
    expect(failure?.stderr).toContain("Daemon exited during start");
    expect(failure?.stderr).toContain("Refusing to listen on 0.0.0.0");
    // Not the 15 s health timeout.
    expect(Date.now() - started).toBeLessThan(12_000);
  });

  it("refuses a bad init --port", async () => {
    const home = mkdtempSync(path.join(os.tmpdir(), "pimon-cli-port-"));
    dirs.push(home);
    for (const port of ["0", "70000", "1.5", "abc"]) {
      await expect(runCli(["init", "--home", home, "--port", port])).rejects.toMatchObject({ stderr: expect.stringContaining("Invalid --port") });
    }
    expect(existsSync(path.join(home, "settings.json"))).toBe(false);
  });

  it("stop --force never kills a live process a stale lock names", async () => {
    const home = mkdtempSync(path.join(os.tmpdir(), "pimon-cli-stale-"));
    dirs.push(home);
    // Started after the lock was taken: the lock's pid was reused by another program.
    const other = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60_000)"], { stdio: "ignore" });
    try {
      await new Promise((resolve) => other.once("spawn", resolve));
      writeFileSync(path.join(home, "daemon.lock"), JSON.stringify({ pid: other.pid, startedAt: new Date(Date.now() - 60_000).toISOString() }));
      const { stdout } = await runCli(["stop", "--force", "--home", home, "--port", String(await freePort())]);
      expect(stdout).toContain("stale lock");
      expect(other.exitCode).toBeNull();
      expect(other.signalCode).toBeNull();
    } finally {
      other.kill();
    }
  });
});

describe("pimon CLI with zero plugins", { timeout: 60_000 }, () => {
  it("creates an agent with a relative --cwd, shows and watches it, and answers its permission request", async () => {
    const home = mkdtempSync(path.join(os.tmpdir(), "pimon-cli-agent-"));
    const work = mkdtempSync(path.join(os.tmpdir(), "pimon-cli-work-"));
    dirs.push(home, work);
    const port = await freePort();
    homesToStop.push({ home, port });
    const brains = path.join(home, "brains.mjs");
    writeFileSync(
      brains,
      `import { pathToFileURL } from "node:url";
const { call, say } = await import(pathToFileURL(${JSON.stringify(path.join(ROOT, "host", "scripted-models.ts"))}).href);
export const brains = {
  asker: (view) => (view.last.role === "toolResult" ? say("RESULT " + view.last.text.slice(0, 40)) : call("write", { path: "note.txt", content: "hi" })),
};\n`,
    );
    const cli = runner(["--import", "tsx", path.join(ROOT, "cli", "pimon.ts")], { PIMON_BRAINS: brains });
    await cli(["init", "--home", home, "--port", String(port)]);
    await cli(["start", "-d", "--home", home]);

    const rel = path.relative(ROOT, work);
    const created = JSON.parse((await cli(["agent", "create", "--home", home, "--model", "faux/asker", "--cwd", rel, "--json"])).stdout);
    expect(created).toMatchObject({ id: expect.stringMatching(/^agent-/), cwd: path.resolve(ROOT, rel), model: "faux/asker" });

    const watch = spawn(process.execPath, ["--import", "tsx", path.join(ROOT, "cli", "pimon.ts"), "agent", "watch", created.id, "--home", home], {
      cwd: ROOT,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let watched = "";
    watch.stdout!.on("data", (chunk) => (watched += chunk));
    watch.stderr!.on("data", (chunk) => (watched += chunk));
    const until = async (check: () => boolean, what: string) => {
      const deadline = Date.now() + 15_000;
      while (!check()) {
        if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}; watch output:\n${watched}`);
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    };
    try {
      await until(() => watched.includes("Watching"), "watch to start");
      await cli(["agent", "send", created.id, "go", "--home", home]);
      let shown: { pendingPermissions: Array<{ id: string }> } = { pendingPermissions: [] };
      await until(() => watched.includes("[permission]"), "the permission request");
      shown = JSON.parse((await cli(["agent", "show", created.id, "--home", home, "--json"])).stdout);
      const requestId = shown.pendingPermissions[0]!.id;
      const human = (await cli(["agent", "show", created.id, "--home", home])).stdout;
      expect(human).toContain("pending permission requests:");
      expect(human).toContain(`pimon agent approve ${created.id} ${requestId}`);
      // A watch started later shows the request already waiting; an unknown id fails at once.
      const late = await new Promise<string>((resolve, reject) => {
        const child = spawn(process.execPath, ["--import", "tsx", path.join(ROOT, "cli", "pimon.ts"), "agent", "watch", created.id, "--home", home], {
          cwd: ROOT,
          stdio: ["ignore", "pipe", "pipe"],
        });
        let out = "";
        const timer = setTimeout(() => (child.kill(), reject(new Error(`no pending request in:\n${out}`))), 15_000);
        child.stdout!.on("data", (chunk) => {
          out += chunk;
          if (out.includes(`[permission] ${requestId}`)) {
            clearTimeout(timer);
            child.kill();
            resolve(out);
          }
        });
      });
      expect(late).toContain(`pimon agent approve|deny ${created.id} ${requestId}`);
      await expect(cli(["agent", "watch", "agent-nope", "--home", home])).rejects.toMatchObject({ stderr: expect.stringContaining("No such agent agent-nope") });

      await expect(cli(["agent", "deny", created.id, "req-bogus", "--home", home])).rejects.toMatchObject({ stderr: expect.stringContaining("HTTP 404") });
      // `answer` must never approve a tool request (it would send `allow`).
      await expect(cli(["agent", "answer", created.id, requestId, "X=y", "--home", home])).rejects.toMatchObject({ stderr: expect.stringContaining("is not a question") });
      await expect(cli(["agent", "answer", created.id, "req-bogus", "X=y", "--home", home])).rejects.toMatchObject({ stderr: expect.stringContaining("No pending question req-bogus") });
      const stillPending = JSON.parse((await cli(["agent", "show", created.id, "--home", home, "--json"])).stdout);
      expect(stillPending.pendingPermissions.map((p: { id: string }) => p.id)).toEqual([requestId]);
      expect(existsSync(path.join(work, "note.txt"))).toBe(false);
      expect((await cli(["agent", "approve", created.id, requestId, "--home", home])).stdout).toContain(`Approved ${requestId}`);
      await until(() => /\[turn\] \S+ completed/.test(watched), "the turn to complete");
      expect(existsSync(path.join(work, "note.txt"))).toBe(true);
      expect(watched).toContain("[tool] write");
      const after = (await cli(["agent", "show", created.id, "--home", home])).stdout;
      expect(after).toContain("[assistant] RESULT");
    } finally {
      watch.kill();
    }
  });

  it("shows an ask_user question, refuses a bare approve over HTTP (400), and answers it with Header=value", async () => {
    const home = mkdtempSync(path.join(os.tmpdir(), "pimon-cli-ask-"));
    dirs.push(home);
    const port = await freePort();
    homesToStop.push({ home, port });
    const brains = path.join(home, "brains.mjs");
    const questions = [
      { question: "Which filter?", header: "Filter", options: [{ label: "all", description: "everything" }, { label: "mine" }] },
      { question: "Anything else?", header: "Note" },
    ];
    writeFileSync(
      brains,
      `import { pathToFileURL } from "node:url";
const { call, say } = await import(pathToFileURL(${JSON.stringify(path.join(ROOT, "host", "scripted-models.ts"))}).href);
export const brains = {
  questioner: (view) => (view.last.role === "toolResult" ? say("GOT " + view.last.text.replace(/\\n/g, " | ")) : call("ask_user", { questions: ${JSON.stringify(questions)} })),
};\n`,
    );
    const cli = runner(["--import", "tsx", path.join(ROOT, "cli", "pimon.ts")], { PIMON_BRAINS: brains });
    await cli(["init", "--home", home, "--port", String(port)]);
    await cli(["start", "-d", "--home", home]);
    const created = JSON.parse((await cli(["agent", "create", "--home", home, "--model", "faux/questioner", "--json"])).stdout);
    await cli(["agent", "send", created.id, "go", "--home", home]);
    let requestId = "";
    const deadline = Date.now() + 15_000;
    while (!requestId) {
      if (Date.now() > deadline) throw new Error("no question request");
      const shown = JSON.parse((await cli(["agent", "show", created.id, "--home", home, "--json"])).stdout);
      requestId = shown.pendingPermissions[0]?.id ?? "";
      if (requestId) expect(shown.pendingPermissions[0]).toMatchObject({ kind: "question", name: "ask_user", title: "Which filter?" });
      else await new Promise((resolve) => setTimeout(resolve, 100));
    }
    const human = (await cli(["agent", "show", created.id, "--home", home])).stdout;
    expect(human).toContain("[Filter] Which filter?");
    expect(human).toContain("  - all: everything");
    expect(human).toContain(`pimon agent answer ${created.id} ${requestId} "<header>=<answer>"`);

    await expect(cli(["agent", "approve", created.id, requestId, "--home", home])).rejects.toMatchObject({ stderr: expect.stringContaining("HTTP 400") });
    await expect(cli(["agent", "answer", created.id, requestId, "--home", home])).rejects.toMatchObject({ stderr: expect.stringContaining("Usage: pimon agent answer") });
    const still = JSON.parse((await cli(["agent", "show", created.id, "--home", home, "--json"])).stdout);
    expect(still.pendingPermissions.map((p: { id: string }) => p.id)).toEqual([requestId]);

    expect((await cli(["agent", "answer", created.id, requestId, "Filter=mine", "Note=a=b", "--home", home])).stdout).toContain(`Answered ${requestId}`);
    const until = Date.now() + 15_000;
    let text = "";
    while (!text.includes("[assistant] GOT")) {
      if (Date.now() > until) throw new Error(`no answer in:\n${text}`);
      await new Promise((resolve) => setTimeout(resolve, 100));
      text = (await cli(["agent", "show", created.id, "--home", home])).stdout;
    }
    expect(text).toContain("Filter (Which filter?): mine | Note (Anything else?): a=b");
  });
});

describe("pimon CLI entry points", { timeout: 60_000 }, () => {
  const run = (args: string[], env: NodeJS.ProcessEnv = {}, cwd = ROOT) =>
    execFileAsync(process.execPath, args, { cwd, timeout: 25_000, env: { ...process.env, ...env } }).then((r) => r.stdout);

  it("bundled dist/pimon-cli.mjs, bin.mjs (fresh bundle and PIMON_CLI_DEV=1) and tsx agree on REPO_ROOT paths", async () => {
    const home = mkdtempSync(path.join(os.tmpdir(), "pimon-cli-entry-"));
    dirs.push(home);
    const entries: Array<[string, string[], NodeJS.ProcessEnv]> = [
      ["tsx", ["--import", "tsx", path.join(ROOT, "cli", "pimon.ts")], {}],
      ["bundle", [path.join(ROOT, "dist", "pimon-cli.mjs")], {}],
      ["bin", [path.join(ROOT, "cli", "bin.mjs")], { PIMON_CLI_DEV: "" }],
      ["bin-dev", [path.join(ROOT, "cli", "bin.mjs")], { PIMON_CLI_DEV: "1" }],
    ];
    // Sequential: every `init` rewrites the same settings.json.
    const outputs: Array<{ service: string; init: string }> = [];
    for (const [, argv, env] of entries) {
      outputs.push({
        service: await run([...argv, "service", "print", "--home", home, "--port", "7777", "--json"], env),
        init: await run([...argv, "init", "--home", home, "--port", "7777"], env),
      });
    }
    const service = JSON.parse(outputs[0]!.service);
    expect(service.content).toContain(path.join(ROOT, "daemon", "main.ts"));
    expect(outputs[0]!.init).not.toContain("built-in plugins");
    expect(outputs[0]!.init).toContain("pimon plugin add <path-or-package>");
    for (const [i, [name]] of entries.entries()) expect(outputs[i], name).toEqual(outputs[0]);
  });

  it("bin.mjs runs a fresh bundle in-process and spawns tsx only for PIMON_CLI_DEV=1", async () => {
    // --permission without --allow-child-process: only the in-process path can succeed.
    const sandboxed = [`--permission`, `--allow-fs-read=*`, path.join(ROOT, "cli", "bin.mjs"), "--help"];
    await expect(run(sandboxed, { PIMON_CLI_DEV: "" })).resolves.toContain("Usage:");
    await expect(run(sandboxed, { PIMON_CLI_DEV: "1" })).rejects.toThrow(/ERR_ACCESS_DENIED|ChildProcess/i);
  });

  it.each([
    ["bundled", ""],
    ["tsx fallback", "1"],
  ])("bin.mjs works from a cwd outside the package (%s)", async (_name, dev) => {
    const cwd = mkdtempSync(path.join(os.tmpdir(), "pimon-cli-cwd-"));
    dirs.push(cwd);
    await expect(run([path.join(ROOT, "cli", "bin.mjs"), "--help"], { PIMON_CLI_DEV: dev }, cwd)).resolves.toContain("Usage:");
  });
});
