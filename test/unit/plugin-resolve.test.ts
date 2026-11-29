// Directory plugin specs: pimon-plugin.json / package.json / default entry resolution and escape rejection.
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolvePluginDir, resolvePluginFile } from "../../daemon/plugin-resolve.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** Creates a temp tree: `{ "a/b.ts": "..." }`. Returns `<tmp>/plugin`. */
function tree(files: Record<string, string>): string {
  const root = mkdtempSync(path.join(os.tmpdir(), "pimon-resolve-"));
  dirs.push(root);
  const dir = path.join(root, "plugin");
  mkdirSync(dir);
  for (const [rel, body] of Object.entries(files)) {
    const full = path.join(root, rel);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, body);
  }
  return dir;
}

describe("resolvePluginDir", () => {
  it("prefers pimon-plugin.json entry", () => {
    const dir = tree({ "plugin/pimon-plugin.json": `{"entry":"src/main.ts"}`, "plugin/src/main.ts": "", "plugin/plugin.ts": "" });
    expect(resolvePluginDir(dir)).toBe(path.join(dir, "src", "main.ts"));
  });

  it("reads package.json pimon.entry, string pimon, then main", () => {
    expect(resolvePluginDir(tree({ "plugin/package.json": `{"pimon":{"entry":"./a.mjs"}}`, "plugin/a.mjs": "" }))).toMatch(/a\.mjs$/);
    expect(resolvePluginDir(tree({ "plugin/package.json": `{"pimon":"b.ts"}`, "plugin/b.ts": "" }))).toMatch(/b\.ts$/);
    expect(resolvePluginDir(tree({ "plugin/package.json": `{"main":"lib/c.js"}`, "plugin/lib/c.js": "" }))).toMatch(/c\.js$/);
  });

  it("maps a main of .js / no extension onto the .ts source", () => {
    expect(resolvePluginDir(tree({ "plugin/package.json": `{"main":"src/x.js"}`, "plugin/src/x.ts": "" }))).toMatch(/x\.ts$/);
    expect(resolvePluginDir(tree({ "plugin/package.json": `{"main":"src/y"}`, "plugin/src/y.ts": "" }))).toMatch(/y\.ts$/);
  });

  it("falls back from an unbuilt main to the default entries", () => {
    const dir = tree({ "plugin/package.json": `{"main":"dist/index.js"}`, "plugin/index.ts": "" });
    expect(resolvePluginDir(dir)).toBe(path.join(dir, "index.ts"));
  });

  it("probes plugin.* before index.*", () => {
    const dir = tree({ "plugin/index.ts": "", "plugin/plugin.mjs": "" });
    expect(resolvePluginDir(dir)).toBe(path.join(dir, "plugin.mjs"));
    expect(resolvePluginDir(tree({ "plugin/index.ts": "" }))).toMatch(/index\.ts$/);
  });

  it("rejects entries that escape the plugin directory", () => {
    expect(() => resolvePluginDir(tree({ "plugin/pimon-plugin.json": `{"entry":"../escape.ts"}`, "escape.ts": "" }))).toThrow(/inside the plugin directory/);
    expect(() => resolvePluginDir(tree({ "plugin/package.json": `{"pimon":{"entry":"../escape.ts"}}`, "escape.ts": "" }))).toThrow(/inside/);
    const abs = tree({ "escape.ts": "" });
    writeFileSync(path.join(abs, "pimon-plugin.json"), JSON.stringify({ entry: path.join(abs, "..", "escape.ts") }));
    expect(() => resolvePluginDir(abs)).toThrow(/inside/);
    expect(() => resolvePluginDir(tree({ "plugin/pimon-plugin.json": `{"entry":""}` }))).toThrow(/inside/);
    // main escaping is ignored rather than followed.
    const viaMain = tree({ "plugin/package.json": `{"main":"../escape.ts"}`, "escape.ts": "" });
    expect(() => resolvePluginDir(viaMain)).toThrow(/no entry file found/);
  });

  it("rejects drive-relative entries but allows names starting with ..", () => {
    // Same drive, so `X:foo.ts` would resolve to <dir>/foo.ts without the drive-relative check.
    const drive = tree({ "plugin/foo.ts": "" });
    writeFileSync(path.join(drive, "pimon-plugin.json"), JSON.stringify({ entry: `${drive.slice(0, 2)}foo.ts` }));
    expect(() => resolvePluginDir(drive)).toThrow(/inside/);
    const dots = tree({ "plugin/pimon-plugin.json": `{"entry":"..plugin.ts"}`, "plugin/..plugin.ts": "" });
    expect(resolvePluginDir(dots)).toBe(path.join(dots, "..plugin.ts"));
  });

  it("reports null / non-object JSON clearly", () => {
    expect(() => resolvePluginDir(tree({ "plugin/pimon-plugin.json": "null" }))).toThrow(/expected a JSON object/);
    expect(() => resolvePluginDir(tree({ "plugin/package.json": "[1]", "plugin/index.ts": "" }))).toThrow(/expected a JSON object/);
  });

  it("ignores an empty main", () => {
    const dir = tree({ "plugin/package.json": `{"main":""}`, "plugin/.ts": "", "plugin/index.ts": "" });
    expect(resolvePluginDir(dir)).toBe(path.join(dir, "index.ts"));
  });

  it("rejects a junction (symlink) escape", () => {
    const dir = tree({ "outside/evil.ts": "" });
    symlinkSync(path.join(dir, "..", "outside"), path.join(dir, "link"), "junction");
    writeFileSync(path.join(dir, "pimon-plugin.json"), `{"entry":"link/evil.ts"}`);
    expect(() => resolvePluginDir(dir)).toThrow(/inside/);
  });

  it("names the conventions when nothing matches", () => {
    const dir = tree({ "plugin/readme.md": "" });
    expect(() => resolvePluginDir(dir)).toThrow(/plugin\.ts.*index\.ts|pimon-plugin\.json/);
    expect(() => resolvePluginDir(dir)).toThrow(dir);
  });
});

describe("resolvePluginFile on directories", () => {
  it("returns the entry file for a directory spec (relative to baseDir)", () => {
    const dir = tree({ "plugin/plugin.ts": "" });
    expect(resolvePluginFile("./plugin", path.dirname(dir))).toEqual({ kind: "file", target: path.join(dir, "plugin.ts") });
  });
});

describe("resolvePluginFile node_modules fallback", () => {
  it("rejects specs that climb out of baseDir/node_modules", () => {
    // <root>/app/outside is what `node_modules/<spec>` lands on; <root>/outside does not exist.
    const base = path.join(path.dirname(tree({ "app/outside/package.json": `{"module":"evil.mjs"}`, "app/outside/evil.mjs": "" })), "app");
    for (const spec of ["foo/../../outside", "@scope/../../outside"]) {
      expect(resolvePluginFile(spec, base)).toEqual({ kind: "package", target: spec });
    }
  });
});
