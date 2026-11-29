// Pure plugin-path resolution (fs/path only). The CLI imports this instead of plugin-loader.ts so its
// startup never loads host/, @earendil-works/pi-* or zod (see test/unit/architecture-boundary.test.ts).
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

export const NAME = /^[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?$/;

// Both daemon/plugin-resolve.ts and the bundled dist/pimon-cli.mjs sit one level under the repo.
export const REPO_ROOT = path.resolve(import.meta.dirname, "..");

/**
 * Resolves a plugin specifier: a relative/absolute file or directory, a `file:` URL, or a package
 * (resolved from `baseDir`, including ESM-only packages under `baseDir/node_modules`). There are no
 * built-in shortcut names: Core ships no plugins.
 */
export function resolvePluginFile(spec: string, baseDir: string): { kind: "file" | "url" | "package"; target: string } {
  if (spec.startsWith("file:")) return { kind: "url", target: spec };
  const file = path.resolve(baseDir, spec);
  const isExplicitPath = spec.startsWith(".") || path.isAbsolute(spec) || path.win32.isAbsolute(spec);
  if (isExplicitPath || existsSync(file)) {
    if (!existsSync(file)) throw new Error(`plugin ${spec}: no such file ${file}`);
    return { kind: "file", target: statSync(file).isDirectory() ? resolvePluginDir(file) : file };
  }
  try {
    const resolved = createRequire(path.join(baseDir, "package.json")).resolve(spec);
    return { kind: "file", target: resolved };
  } catch {
    // An ESM-only package (`exports` without a `require` condition) is not resolvable by require():
    // its directory under baseDir/node_modules still names its entry.
    const modules = path.join(baseDir, "node_modules");
    const dir = path.join(modules, ...spec.split("/"));
    const inside = path.relative(modules, dir);
    if (isBarePackageName(spec) && inside && !inside.startsWith("..") && !path.isAbsolute(inside) && existsSync(path.join(dir, "package.json"))) {
      try {
        return { kind: "file", target: packageEntry(dir) };
      } catch {
        // No usable entry: left to the runtime's own resolution below.
      }
    }
    return { kind: "package", target: spec };
  }
}

/** `pkg` or `@scope/pkg` only: no empty, `.`/`..` or backslash segments. */
function isBarePackageName(spec: string): boolean {
  const parts = spec.split("/");
  const valid = (s: string) => s !== "" && s !== "." && s !== ".." && !s.includes("\\") && !s.includes(":");
  return parts.length === 1 ? valid(parts[0]!) && !spec.startsWith("@") : parts.length === 2 && parts[0]!.startsWith("@") && parts[0]!.length > 1 && parts.every(valid);
}

/** An installed package's ESM entry: `exports` (".", `import`/`default`), then `module`/`main` and plugin entries. */
function packageEntry(dir: string): string {
  const pkg = readJsonObject(path.join(dir, "package.json"));
  let exp: unknown = pkg.exports;
  if (exp && typeof exp === "object" && !Array.isArray(exp) && "." in exp) exp = (exp as Record<string, unknown>)["."];
  for (let depth = 0; exp && typeof exp === "object" && !Array.isArray(exp) && depth < 4; depth += 1) {
    const conditions = exp as Record<string, unknown>;
    exp = conditions.import ?? conditions.node ?? conditions.default;
  }
  if (typeof exp === "string") {
    const file = fileInside(dir, exp);
    if (file) return file;
  }
  if (typeof pkg.module === "string") {
    const file = fileInside(dir, pkg.module);
    if (file) return file;
  }
  return resolvePluginDir(dir);
}

const DEFAULT_ENTRIES = ["plugin.ts", "plugin.mts", "plugin.js", "plugin.mjs", "index.ts", "index.mts", "index.js", "index.mjs"];

/** Returns `rel` resolved under `dir` when it is an existing file strictly inside `dir` (symlinks resolved). */
function fileInside(dir: string, rel: string): string | undefined {
  // `C:foo` is drive-relative on Windows (resolves against that drive's cwd), so reject it too.
  if (!rel.trim() || path.isAbsolute(rel) || path.win32.isAbsolute(rel) || /^[A-Za-z]:/.test(rel)) return undefined;
  const full = path.resolve(dir, rel);
  if (!existsSync(full) || !statSync(full).isFile()) return undefined;
  const inside = path.relative(realpathSync(dir), realpathSync(full));
  return inside && inside !== ".." && !inside.startsWith(`..${path.sep}`) && !path.isAbsolute(inside) ? full : undefined;
}

/** `main` may omit its extension or name the built `.js` of a `.ts` source. */
function mainCandidates(main: string): string[] {
  const swapped = main.replace(/\.(m?)js$/, ".$1ts");
  const bare = main.replace(/\/+$/, "");
  return [main, ...(swapped !== main ? [swapped] : []), ...[".ts", ".mts", ".js", ".mjs"].map((ext) => bare + ext), ...DEFAULT_ENTRIES.map((f) => `${bare}/${f}`)];
}

/**
 * Resolves the entry file of a plugin directory: `pimon-plugin.json` `entry`, then `package.json`
 * `pimon` / `pimon.entry`, then `main`, then the default `plugin.*` / `index.*` files. The entry must
 * stay inside the directory.
 */
/** Parses a JSON object file; `null`, arrays and other non-objects are a clear error. */
function readJsonObject(file: string): Record<string, unknown> {
  const value: unknown = JSON.parse(readFileSync(file, "utf8"));
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error(`${file}: expected a JSON object`);
  return value as Record<string, unknown>;
}

export function resolvePluginDir(dir: string): string {
  const manifest = path.join(dir, "pimon-plugin.json");
  if (existsSync(manifest)) {
    const entry = readJsonObject(manifest).entry;
    const file = typeof entry === "string" ? fileInside(dir, entry) : undefined;
    if (!file) throw new Error(`plugin ${dir}: pimon-plugin.json "entry" must name an existing file inside the plugin directory`);
    return file;
  }
  const pkgFile = path.join(dir, "package.json");
  if (existsSync(pkgFile)) {
    const pkg = readJsonObject(pkgFile);
    if (pkg.pimon !== undefined) {
      const entry = typeof pkg.pimon === "string" ? pkg.pimon : (pkg.pimon as { entry?: unknown } | null)?.entry;
      const file = typeof entry === "string" ? fileInside(dir, entry) : undefined;
      if (!file) throw new Error(`plugin ${dir}: package.json "pimon" entry must name an existing file inside the plugin directory`);
      return file;
    }
    // An unbuilt or unrelated `main` falls through to the default entry files.
    if (typeof pkg.main === "string" && pkg.main.trim()) {
      for (const candidate of mainCandidates(pkg.main)) {
        const file = fileInside(dir, candidate);
        if (file) return file;
      }
    }
  }
  for (const name of DEFAULT_ENTRIES) {
    const file = fileInside(dir, name);
    if (file) return file;
  }
  throw new Error(
    `plugin ${dir}: no entry file found. Add pimon-plugin.json {"entry": "..."}, package.json "pimon": {"entry": "..."} or "main", or a plugin.ts / index.ts (also .mts/.js/.mjs)`,
  );
}
