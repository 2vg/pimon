// Git install / update / purge of third-party plugins under <PIMON_HOME>/plugins-src/<name>.
// Node built-ins + ./plugin-resolve.ts only: the CLI imports this (boundary rule e).
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import { WINDOWS_RESERVED } from "../shared/constants.ts";
import { NAME, resolvePluginDir } from "./plugin-resolve.ts";

export type PluginSource = { kind: "git"; url: string } | { kind: "local"; dir: string };

const GITHUB_PART = /^[A-Za-z0-9._-]+$/;

/** Throws unless `name` is a safe plugins-src directory name. */
export function validatePluginDirName(name: string): string {
  if (!NAME.test(name) || WINDOWS_RESERVED.test(name)) throw new Error(`Invalid plugin name "${name}" (use lowercase letters, digits, ".", "_", "-")`);
  return name;
}

/** Derives a directory name from a git URL / path basename (strips `.git`, lowercases, sanitizes). */
export function deriveDirName(url: string): string {
  const base = url.replace(/[\\/]+$/, "").split(/[\\/:]/).pop() ?? "";
  const name = base
    .replace(/\.git$/i, "")
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, "");
  if (!name) throw new Error(`Cannot derive a plugin name from "${url}"; pass --name <name>`);
  return validatePluginDirName(name);
}

/**
 * `github:owner/repo`, a git URL (https/http/ssh/file/git@), a path ending in `.git` or any path with
 * `git: true` → clone; otherwise an existing local directory used in place.
 */
export function parsePluginSource(source: string, options: { cwd: string; git?: boolean }): PluginSource {
  if (!source || source.startsWith("-")) throw new Error(`Invalid plugin source "${source}"`);
  if (source.startsWith("github:")) {
    const parts = source.slice("github:".length).replace(/\.git$/i, "").split("/");
    const valid = parts.length === 2 && parts.every((p) => GITHUB_PART.test(p) && p !== "." && p !== "..");
    if (!valid) throw new Error(`Invalid GitHub source "${source}" (expected github:owner/repo)`);
    const url = `https://github.com/${parts[0]}/${parts[1]}.git`;
    return { kind: "git", url };
  }
  // A host starting with "-" could be read by ssh as an option.
  if (/^ssh:\/\/(?:[^@/]*@)?-/i.test(source)) throw new Error(`Invalid plugin source "${source}"`);
  if (/^(?:https?|ssh|file|git):\/\//i.test(source) || /^[A-Za-z0-9._-]+@[A-Za-z0-9][^:/]*:/.test(source)) {
    return { kind: "git", url: source };
  }
  const dir = path.resolve(options.cwd, source);
  if (options.git || /\.git[\\/]?$/i.test(source)) return { kind: "git", url: dir };
  if (!existsSync(dir) || !statSync(dir).isDirectory()) throw new Error(`Plugin source "${source}" is not a directory, git URL or github:owner/repo`);
  return { kind: "local", dir };
}

/** `<home>/plugins-src/<name>`, validated to stay inside plugins-src. */
export function pluginSrcDir(home: string, name: string): string {
  validatePluginDirName(name);
  const root = path.resolve(home, "plugins-src");
  const dir = path.resolve(root, name);
  if (path.dirname(dir) !== root) throw new Error(`Invalid plugin name "${name}"`);
  return dir;
}

/** True when `dir` is a direct child of `<home>/plugins-src`. */
export function isInPluginsSrc(home: string, dir: string): boolean {
  // A bare spec is a package name, not a path (it would resolve against cwd).
  if (!path.isAbsolute(dir)) return false;
  return path.relative(path.resolve(home, "plugins-src"), path.resolve(dir)).match(/^[^\\/.][^\\/]*$/) !== null;
}

function run(cmd: string, args: string[], cwd: string, what: string): void {
  // Child output goes to our stderr so `--json` stdout stays parseable.
  const res = spawnSync(cmd, args, { cwd, stdio: ["inherit", 2, 2], windowsHide: true });
  if (res.error) throw new Error(`${what} failed: ${res.error.message}`);
  if (res.status !== 0) throw new Error(`${what} failed (exit ${res.status ?? res.signal})`);
}

/** Locates npm's own JS entry so npm runs as `node npm-cli.js`: no shell, no `.cmd` (EINVAL on Node 24). */
export function findNpmCli(): string | undefined {
  const bin = path.dirname(process.execPath);
  const candidates = [
    process.env.npm_execpath,
    path.join(bin, "node_modules", "npm", "bin", "npm-cli.js"),
    path.join(bin, "..", "lib", "node_modules", "npm", "bin", "npm-cli.js"),
  ];
  return candidates.find((c): c is string => !!c && /npm-cli\.js$/.test(c) && existsSync(c));
}

export interface InstallerEnv {
  /** `process.versions.bun`: set when pimon itself runs under Bun. */
  bun?: string;
  npmCli?: string;
  bunOnPath: () => boolean;
  platform: NodeJS.Platform;
  execPath: string;
}

/** A `bun` that runs: a broken shim spawns fine but exits non-zero. */
export function bunOnPath(run: typeof spawnSync = spawnSync): boolean {
  const res = run("bun", ["--version"], { stdio: "ignore", windowsHide: true });
  return !res.error && res.status === 0;
}

/**
 * Picks the command that installs `dir`'s production deps: Bun when pimon runs under Bun, else npm via
 * node's own npm-cli.js, else a `bun` on PATH, else `npm` (not on Windows: `npm.cmd` needs a shell).
 * Neither path may write a lockfile: an untracked lock blocks a later `git pull` that adds one.
 */
export function pickInstaller(
  dir: string,
  env: InstallerEnv = { bun: process.versions.bun, npmCli: findNpmCli(), bunOnPath: () => bunOnPath(), platform: process.platform, execPath: process.execPath },
): { cmd: string; args: string[]; what: string } {
  const bunArgs = ["install", "--production", existsSync(path.join(dir, "bun.lock")) ? "--frozen-lockfile" : "--no-save"];
  const npmArgs = [...(existsSync(path.join(dir, "package-lock.json")) ? ["ci"] : ["install", "--no-package-lock"]), "--omit=dev", "--no-audit", "--no-fund"];
  if (env.bun) return { cmd: env.execPath, args: bunArgs, what: "bun install" };
  if (env.npmCli) return { cmd: env.execPath, args: [env.npmCli, ...npmArgs], what: `npm ${npmArgs[0]}` };
  if (env.bunOnPath()) return { cmd: "bun", args: bunArgs, what: "bun install" };
  if (env.platform === "win32") throw new Error("Neither npm-cli.js next to node nor bun on PATH was found; install dependencies manually or rerun with --no-install");
  return { cmd: "npm", args: npmArgs, what: `npm ${npmArgs[0]}` };
}

/** Installs production dependencies when package.json declares any. Returns whether an installer ran. */
export function installPluginDeps(dir: string): boolean {
  const pkgFile = path.join(dir, "package.json");
  if (!existsSync(pkgFile)) return false;
  const deps = (JSON.parse(readFileSync(pkgFile, "utf8")) as { dependencies?: Record<string, unknown> }).dependencies;
  if (!deps || Object.keys(deps).length === 0) return false;
  const { cmd, args, what } = pickInstaller(dir);
  run(cmd, args, dir, what);
  return true;
}

/** Removes a plugins-src directory (Windows: retries for briefly locked files). */
export function removePluginSrc(dir: string): void {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}

export interface GitInstallOptions {
  home: string;
  url: string;
  name: string;
  ref?: string;
  install?: boolean;
}

/**
 * Clones `url` into a staging directory under plugins-src, checks out `ref`, validates the entry and
 * installs deps. Returns the staging directory; nothing is left behind on failure.
 */
export function stagePluginFromGit(opts: GitInstallOptions): string {
  const dir = pluginSrcDir(opts.home, opts.name);
  if (opts.ref !== undefined && (!opts.ref || opts.ref.startsWith("-"))) throw new Error(`Invalid --ref "${opts.ref}"`);
  mkdirSync(path.dirname(dir), { recursive: true });
  // Leading "." keeps staging dirs from ever matching NAME (or a plugin dir).
  const staging = path.join(path.dirname(dir), `.staging-${opts.name}-${randomBytes(4).toString("hex")}`);
  try {
    // `--` keeps a source starting with "-" from ever being read as a git option.
    run("git", ["clone", ...(opts.ref ? [] : ["--depth", "1"]), "--", opts.url, staging], path.dirname(dir), "git clone");
    if (opts.ref) run("git", ["checkout", opts.ref, "--"], staging, `git checkout ${opts.ref}`);
    resolvePluginDir(staging);
    if (opts.install !== false) installPluginDeps(staging);
    return staging;
  } catch (error) {
    removePluginSrc(staging);
    throw error;
  }
}

/**
 * Moves `staging` to `dir`. An existing `dir` is renamed aside first and its backup path returned
 * (undefined when there was none); if the move fails, the old checkout is put back.
 */
export function swapPluginSrc(staging: string, dir: string): string | undefined {
  const backup = existsSync(dir) ? `${staging}.old` : undefined;
  if (backup) renameSync(dir, backup);
  try {
    renameSync(staging, dir);
  } catch (error) {
    if (backup) renameSync(backup, dir);
    removePluginSrc(staging);
    throw error;
  }
  return backup;
}

/** Undoes `swapPluginSrc`: deletes the new checkout and puts the backup (if any) back. */
export function restorePluginSrc(dir: string, backup: string | undefined): void {
  removePluginSrc(dir);
  if (backup) renameSync(backup, dir);
}

/** Clones `url` into `<home>/plugins-src/<name>` (must not exist yet) via a staging directory. */
export function installPluginFromGit(opts: GitInstallOptions): string {
  const dir = pluginSrcDir(opts.home, opts.name);
  if (existsSync(dir)) throw new Error(`${dir} already exists (use --force to replace it)`);
  swapPluginSrc(stagePluginFromGit(opts), dir);
  return dir;
}

/** `git pull --ff-only` in an installed plugin, then refreshes deps. Returns the plugin directory. */
export function updatePluginFromGit(opts: { home: string; name: string; install?: boolean }): string {
  const dir = pluginSrcDir(opts.home, opts.name);
  if (!existsSync(path.join(dir, ".git"))) throw new Error(`"${opts.name}" is not a git-installed plugin (no ${path.join(dir, ".git")})`);
  const headCheck = spawnSync("git", ["symbolic-ref", "-q", "HEAD"], { cwd: dir, windowsHide: true });
  if (headCheck.error) throw new Error(`Failed to run git: ${headCheck.error.message}`);
  if (headCheck.status !== 0) {
    throw new Error(`"${opts.name}" is pinned to a detached --ref (tag or commit); reinstall with --force --ref <ref> to move it`);
  }
  run("git", ["pull", "--ff-only"], dir, "git pull --ff-only");
  resolvePluginDir(dir);
  if (opts.install !== false) installPluginDeps(dir);
  return dir;
}
