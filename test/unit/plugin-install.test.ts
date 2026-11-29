// Plugin install helpers: source parsing, directory naming, plugins-src containment, npm runner.
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  bunOnPath,
  deriveDirName,
  findNpmCli,
  installPluginFromGit,
  isInPluginsSrc,
  parsePluginSource,
  pickInstaller,
  pluginSrcDir,
  restorePluginSrc,
  stagePluginFromGit,
  swapPluginSrc,
  updatePluginFromGit,
  validatePluginDirName,
} from "../../daemon/plugin-install.ts";

const cwd = os.tmpdir();

describe("parsePluginSource", () => {
  it("expands github:owner/repo", () => {
    expect(parsePluginSource("github:Acme/My.Plugin", { cwd })).toEqual({ kind: "git", url: "https://github.com/Acme/My.Plugin.git" });
  });

  it.each(["github:owner", "github:owner/repo/extra", "github:own er/repo", "github:../repo", "github:owner/..", "github:owner/re;po", "github:owner/$(x)"])(
    "rejects bad GitHub spec %s",
    (spec) => {
      expect(() => parsePluginSource(spec, { cwd })).toThrow(/Invalid GitHub source/);
    },
  );

  it("strips a .git suffix from github:owner/repo.git", () => {
    expect(parsePluginSource("github:acme/foo.git", { cwd })).toEqual({ kind: "git", url: "https://github.com/acme/foo.git" });
  });

  it("rejects ssh hosts starting with -", () => {
    expect(() => parsePluginSource("ssh://-oProxyCommand=x/repo", { cwd })).toThrow(/Invalid plugin source/);
    expect(() => parsePluginSource("ssh://git@-oProxyCommand=x/repo", { cwd })).toThrow(/Invalid plugin source/);
    // Not SCP-like (host starts with "-"), so it is treated as a (missing) local path.
    expect(() => parsePluginSource("git@-oProxyCommand=x:repo", { cwd })).toThrow(/not a directory/);
  });

  it("rejects flag-looking sources", () => {
    expect(() => parsePluginSource("-uevil", { cwd })).toThrow(/Invalid plugin source/);
    expect(() => parsePluginSource("--upload-pack=x", { cwd })).toThrow(/Invalid plugin source/);
  });

  it("recognizes git URLs", () => {
    for (const url of ["https://example.com/a/Foo-Bar.git", "ssh://git@host/x/foo-bar", "git@github.com:x/foo-bar.git", "file:///tmp/foo-bar"]) {
      expect(parsePluginSource(url, { cwd })).toEqual({ kind: "git", url });
      expect(deriveDirName(url)).toBe("foo-bar");
    }
  });

  it("treats *.git paths and --git as clone sources, other directories as in-place", () => {
    expect(parsePluginSource("./repo.git", { cwd })).toEqual({ kind: "git", url: path.join(cwd, "repo.git") });
    expect(parsePluginSource(".", { cwd: path.join(cwd), git: true })).toMatchObject({ kind: "git", url: cwd });
    expect(parsePluginSource(".", { cwd })).toEqual({ kind: "local", dir: cwd });
    expect(() => parsePluginSource("./definitely-missing-dir", { cwd })).toThrow(/not a directory/);
  });
});

describe("names and containment", () => {
  it("derives sanitized names", () => {
    expect(deriveDirName("https://x/y/My Plugin!.git")).toBe("my-plugin");
    expect(deriveDirName("https://github.com/Acme/My.Plugin.git")).toBe("my.plugin");
    expect(() => deriveDirName("https://x/y/---.git")).toThrow(/pass --name/);
    // A non-ASCII (Japanese) repo name sanitizes to nothing.
    expect(() => deriveDirName("https://x/y/プラグイン.git")).toThrow(/pass --name/);
    expect(() => deriveDirName("https://x/y/con.git")).toThrow(/Invalid plugin name/);
  });

  it.each(["con", "NUL", "com1", "lpt9.txt", "../x", "a/b", "A", "-x", ""])("rejects %s", (name) => {
    expect(() => validatePluginDirName(name)).toThrow(/Invalid plugin name/);
  });

  it("keeps plugin dirs directly under plugins-src", () => {
    const home = path.join(cwd, "home");
    expect(pluginSrcDir(home, "foo")).toBe(path.join(home, "plugins-src", "foo"));
    expect(() => pluginSrcDir(home, "..")).toThrow();
    expect(isInPluginsSrc(home, path.join(home, "plugins-src", "foo"))).toBe(true);
    expect(isInPluginsSrc(home, path.join(home, "plugins-src"))).toBe(false);
    expect(isInPluginsSrc(home, path.join(home, "plugins-src", "foo", "bar"))).toBe(false);
    expect(isInPluginsSrc(home, path.join(home, "other"))).toBe(false);
  });

  it("never treats a bare spec as a plugins-src path, even with cwd = plugins-src", () => {
    const home = mkdtempSync(path.join(os.tmpdir(), "pimon-cwd-"));
    const src = path.join(home, "plugins-src");
    mkdirSync(src);
    const prev = process.cwd();
    try {
      process.chdir(src);
      expect(isInPluginsSrc(home, "sample-plugin")).toBe(false);
    } finally {
      process.chdir(prev);
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("npm runner", () => {
  it("finds npm-cli.js and runs it through node without a shell", () => {
    const cli = findNpmCli();
    expect(cli).toMatch(/npm-cli\.js$/);
    const res = spawnSync(process.execPath, [cli!, "--version"], { encoding: "utf8", windowsHide: true });
    expect(res.status).toBe(0);
    expect(res.stdout.trim()).toMatch(/^\d+\.\d+\.\d+/);
  });

  it("picks bun under Bun, npm-cli.js under Node, then bun on PATH, and never writes a lockfile", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "pimon-installer-"));
    try {
      const env = { npmCli: "/n/npm-cli.js", bunOnPath: () => true, platform: "linux" as const, execPath: "/x/runtime" };
      expect(pickInstaller(dir, { ...env, bun: "1.3.0" })).toEqual({ cmd: "/x/runtime", args: ["install", "--production", "--no-save"], what: "bun install" });
      expect(pickInstaller(dir, env)).toEqual({
        cmd: "/x/runtime",
        args: ["/n/npm-cli.js", "install", "--no-package-lock", "--omit=dev", "--no-audit", "--no-fund"],
        what: "npm install",
      });
      expect(pickInstaller(dir, { ...env, npmCli: undefined }).cmd).toBe("bun");
      const none = { ...env, npmCli: undefined, bunOnPath: () => false };
      expect(pickInstaller(dir, none).cmd).toBe("npm");
      expect(() => pickInstaller(dir, { ...none, platform: "win32" })).toThrow(/bun on PATH/);
      // Committed lockfiles are honored, never rewritten.
      writeFileSync(path.join(dir, "bun.lock"), "{}");
      writeFileSync(path.join(dir, "package-lock.json"), "{}");
      expect(pickInstaller(dir, { ...env, bun: "1.3.0" }).args).toEqual(["install", "--production", "--frozen-lockfile"]);
      expect(pickInstaller(dir, env).args.slice(1, 2)).toEqual(["ci"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("counts bun as on PATH only when `bun --version` spawns and exits 0", () => {
    const fake = (res: object) => (() => res) as unknown as typeof spawnSync;
    expect(bunOnPath(fake({ status: 0 }))).toBe(true);
    expect(bunOnPath(fake({ status: 1 }))).toBe(false); // a broken shim spawns but fails
    expect(bunOnPath(fake({ status: null, error: new Error("ENOENT") }))).toBe(false);
  });
});

describe("git staging, swap and update", () => {
  const git = (dir: string, ...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd: dir, stdio: "pipe" });

  function setup() {
    const work = mkdtempSync(path.join(os.tmpdir(), "pimon-stage-"));
    const src = path.join(work, "src");
    mkdirSync(src);
    writeFileSync(path.join(src, "plugin.mjs"), "export default 1;\n");
    git(src, "init", "-q");
    git(src, "add", ".");
    git(src, "commit", "-q", "-m", "v1");
    git(src, "tag", "v1");
    return { work, src, home: path.join(work, "home") };
  }

  it("a failed stage leaves the existing checkout and no staging dirs", () => {
    const { work, src, home } = setup();
    try {
      const dir = installPluginFromGit({ home, url: src, name: "foo", install: false });
      writeFileSync(path.join(dir, "marker"), "old");
      expect(() => stagePluginFromGit({ home, url: src, name: "foo", ref: "no-such-ref", install: false })).toThrow(/git checkout/);
      expect(readFileSync(path.join(dir, "marker"), "utf8")).toBe("old");
      expect(readdirSync(path.join(home, "plugins-src"))).toEqual(["foo"]);
    } finally {
      rmSync(work, { recursive: true, force: true, maxRetries: 5 });
    }
  });

  it("swaps in a staged checkout and restores the old one on demand", () => {
    const { work, src, home } = setup();
    try {
      const dir = installPluginFromGit({ home, url: src, name: "foo", install: false });
      writeFileSync(path.join(dir, "marker"), "old");
      const backup = swapPluginSrc(stagePluginFromGit({ home, url: src, name: "foo", install: false }), dir);
      expect(backup && existsSync(path.join(backup, "marker"))).toBe(true);
      expect(existsSync(path.join(dir, "marker"))).toBe(false);
      restorePluginSrc(dir, backup);
      expect(readFileSync(path.join(dir, "marker"), "utf8")).toBe("old");
      expect(readdirSync(path.join(home, "plugins-src"))).toEqual(["foo"]);
    } finally {
      rmSync(work, { recursive: true, force: true, maxRetries: 5 });
    }
  });

  it("refuses to update a detached HEAD before pulling", () => {
    const { work, src, home } = setup();
    try {
      installPluginFromGit({ home, url: src, name: "pinned", ref: "v1", install: false });
      rmSync(src, { recursive: true, force: true, maxRetries: 5 }); // a pull would now fail with a git error
      expect(() => updatePluginFromGit({ home, name: "pinned", install: false })).toThrow(/pinned to a detached --ref/);
    } finally {
      rmSync(work, { recursive: true, force: true, maxRetries: 5 });
    }
  });
});
