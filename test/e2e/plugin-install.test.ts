// E2E (offline): `pimon plugin add ./dir` from an outside cwd, then `plugin install file://<git repo>`
// with an npm file: dependency, `plugin update` after a new commit, and `plugin remove --purge`.
import { execFile, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { connectLocal } from "../../sdk/client-node.ts";

const execFileAsync = promisify(execFile);
const ROOT = path.resolve(import.meta.dirname, "../..");
const dirs: string[] = [];
const homesToStop: string[] = [];

// bin.mjs, not `--import tsx`: tsx would resolve from the outside cwd and fail. PIMON_CLI_DEV=1 skips
// dist/, which cli.test.ts may be rebuilding in parallel.
const runCli = (args: string[], cwd: string) =>
  execFileAsync(process.execPath, [path.join(ROOT, "cli", "bin.mjs"), ...args], {
    cwd,
    timeout: 60_000,
    env: { ...process.env, PIMON_CLI_DEV: "1" },
  }).then((r) => r.stdout);

afterEach(async () => {
  for (const home of homesToStop.splice(0)) await runCli(["stop", "--force", "--home", home], ROOT).catch(() => {});
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  await new Promise((resolve) => server.close(resolve));
  return port;
}

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=pimon-test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd, stdio: "pipe" });

const pluginSource = (v: number) =>
  `import dep from "local-dep";\nexport default { name: "ext", apiVersion: 1, version: "${v}.0.0", start(ctx) { ctx.rpc.handle("ext.version", () => ({ v: ${v}, dep })); return {}; } };\n`;

describe("pimon plugin install/update/remove --purge", { timeout: 120_000 }, () => {
  it("adds a relative directory, installs from git, updates, and purges", async () => {
    const work = mkdtempSync(path.join(os.tmpdir(), "pimon-install-"));
    const home = path.join(work, "home");
    dirs.push(work);

    // Local npm dependency (offline) and the git-hosted plugin.
    const dep = path.join(work, "local-dep");
    mkdirSync(dep);
    writeFileSync(path.join(dep, "package.json"), JSON.stringify({ name: "local-dep", version: "1.0.0", type: "module", main: "index.js" }));
    writeFileSync(path.join(dep, "index.js"), `export default "dep-ok";\n`);
    const src = path.join(work, "src-plugin");
    mkdirSync(path.join(src, "src"), { recursive: true });
    writeFileSync(
      path.join(src, "package.json"),
      JSON.stringify({ name: "ext-plugin", type: "module", pimon: { entry: "src/plugin.mjs" }, dependencies: { "local-dep": `file:${dep.replaceAll("\\", "/")}` } }),
    );
    writeFileSync(path.join(src, ".gitignore"), "node_modules/\n");
    writeFileSync(path.join(src, "src", "plugin.mjs"), pluginSource(1));
    git(src, "init", "-q");
    git(src, "add", ".");
    git(src, "commit", "-q", "-m", "v1");
    git(src, "tag", "v1");
    git(src, "branch", "stable");

    // In-place directory plugin, added by a path relative to an outside cwd.
    mkdirSync(path.join(work, "rel-plugin"));
    writeFileSync(path.join(work, "rel-plugin", "index.mjs"), `export default { name: "rel", apiVersion: 1, version: "0.1.0", start() { return {}; } };\n`);

    const port = await freePort();
    homesToStop.push(home);
    await runCli(["init", "--home", home, "--port", String(port)], work);
    await runCli(["start", "-d", "--home", home], work);

    const added = JSON.parse(await runCli(["plugin", "add", "./rel-plugin", "--home", home, "--json"], work));
    expect(added).toMatchObject({ name: "rel", loaded: true, spec: path.join(work, "rel-plugin") });

    const installed = JSON.parse(await runCli(["plugin", "install", pathToFileURL(src).href, "--home", home, "--json"], work));
    const dir = path.join(home, "plugins-src", "src-plugin");
    expect(installed).toMatchObject({ name: "ext", loaded: true, version: "1.0.0", dir });
    expect(existsSync(path.join(dir, "node_modules", "local-dep"))).toBe(true);
    expect(existsSync(path.join(dir, "package-lock.json"))).toBe(false); // keeps later `git pull` clean

    const client = connectLocal({ home });
    expect(await client.rpc("ext.version")).toEqual({ v: 1, dep: "dep-ok" });

    // Installing again without --force is refused and leaves the checkout alone.
    await expect(runCli(["plugin", "install", pathToFileURL(src).href, "--home", home], work)).rejects.toThrow(/already exists/);
    expect(existsSync(path.join(dir, "src", "plugin.mjs"))).toBe(true);

    writeFileSync(path.join(src, "src", "plugin.mjs"), pluginSource(2));
    git(src, "commit", "-q", "-am", "v2");
    const updated = JSON.parse(await runCli(["plugin", "update", "src-plugin", "--home", home, "--json"], work));
    expect(updated).toMatchObject({ name: "ext", version: "2.0.0", reloads: 1 });
    expect(await client.rpc("ext.version")).toEqual({ v: 2, dep: "dep-ok" });

    // --force with a bad --ref fails in staging: the working plugin and its checkout stay as they were.
    await expect(runCli(["plugin", "install", pathToFileURL(src).href, "--force", "--ref", "no-such-ref", "--home", home], work)).rejects.toThrow(/git checkout/);
    expect(await client.rpc("ext.version")).toEqual({ v: 2, dep: "dep-ok" });
    expect(existsSync(path.join(dir, "node_modules", "local-dep"))).toBe(true);
    expect(readdirSync(path.join(home, "plugins-src"))).toEqual(["src-plugin"]);

    // `update <declared name>` works although the directory is "src-plugin".
    writeFileSync(path.join(src, "src", "plugin.mjs"), pluginSource(3));
    git(src, "commit", "-q", "-am", "v3");
    const byName = JSON.parse(await runCli(["plugin", "update", "ext", "--home", home, "--json"], work));
    expect(byName).toMatchObject({ name: "ext", version: "3.0.0", reloads: 2, dir });

    // --force unregisters and replaces the existing checkout.
    const forced = JSON.parse(await runCli(["plugin", "install", pathToFileURL(src).href, "--force", "--home", home, "--json"], work));
    expect(forced).toMatchObject({ name: "ext", loaded: true, version: "3.0.0", dir });
    expect(readdirSync(path.join(home, "plugins-src"))).toEqual(["src-plugin"]); // backup cleaned up

    // The plugin's declared name ("ext") differs from its directory ("src-plugin").
    const removed = JSON.parse(await runCli(["plugin", "remove", "--purge", "ext", "--home", home, "--json"], work));
    expect(removed).toEqual({ removed: true, purged: true });
    expect(existsSync(dir)).toBe(false);
    expect(existsSync(path.join(dep, "index.js"))).toBe(true); // npm's file: link must not be followed by the purge
    await expect(runCli(["plugin", "remove", "--purge", "../x", "--home", home], work)).rejects.toThrow(/Invalid plugin name/);

    // --ref <tag> with --name: pinned to v1, so update refuses.
    const url = pathToFileURL(src).href;
    const pinned = JSON.parse(await runCli(["plugin", "install", url, "--ref", "v1", "--name", "pinned", "--home", home, "--json"], work));
    expect(pinned).toMatchObject({ name: "ext", version: "1.0.0", dir: path.join(home, "plugins-src", "pinned") });
    // Refused before `git pull`: no raw git output.
    const pinnedErr = await runCli(["plugin", "update", "pinned", "--home", home], work).then(() => undefined, (e: { stderr: string }) => e.stderr);
    expect(pinnedErr).toMatch(/pinned to a detached --ref/);
    expect(pinnedErr).not.toMatch(/fatal:|not currently on a branch/i);
    await runCli(["plugin", "remove", "ext", "--purge", "--home", home], work);
    expect(existsSync(path.join(home, "plugins-src", "pinned"))).toBe(false);

    // --ref <branch> (non-default) tracks that branch.
    const branch = JSON.parse(await runCli(["plugin", "install", url, "--ref", "stable", "--name", "stable", "--home", home, "--json"], work));
    expect(branch).toMatchObject({ name: "ext", version: "1.0.0" });
    expect(String(git(path.join(home, "plugins-src", "stable"), "rev-parse", "--abbrev-ref", "HEAD")).trim()).toBe("stable");
    // `remove <dir-name> --purge` must not treat a checkout still registered as "ext" as an orphan.
    await expect(runCli(["plugin", "remove", "stable", "--purge", "--home", home], work)).rejects.toThrow(/still registered as plugin "ext"/);
    expect(existsSync(path.join(home, "plugins-src", "stable", "package.json"))).toBe(true);
    expect(await client.rpc("ext.version")).toEqual({ v: 1, dep: "dep-ok" });
    await runCli(["plugin", "remove", "ext", "--purge", "--home", home], work);

    const list = JSON.parse(await runCli(["plugin", "list", "--home", home, "--json"], work));
    expect(list.map((p: { name: string }) => p.name)).toEqual(["rel"]);

    // Local directories are used in place: --name is refused, and update refuses non-git plugins.
    await expect(runCli(["plugin", "install", "./rel-plugin", "--name", "x", "--home", home], work)).rejects.toThrow(/--name needs a git source/);
    await expect(runCli(["plugin", "update", "rel", "--home", home], work)).rejects.toThrow(/not a git-installed plugin/);

    // Purging a non-git plugin never deletes an unrelated plugins-src/<same name> checkout.
    mkdirSync(path.join(home, "plugins-src", "rel"));
    writeFileSync(path.join(home, "plugins-src", "rel", "marker"), "keep");
    const relRemoved = JSON.parse(await runCli(["plugin", "remove", "rel", "--purge", "--home", home, "--json"], work));
    expect(relRemoved).toEqual({ removed: true, purged: false });
    expect(existsSync(path.join(home, "plugins-src", "rel", "marker"))).toBe(true);
  });
});
