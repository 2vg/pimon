// Architecture boundary, checked both ways on the import graph (TypeScript AST, not regexes):
//   a. core (daemon/, host/, events/, sdk/) imports nothing from plugins/;
//   b. non-test plugin files import no daemon/, host/ or events/, and from sdk/ only sdk/plugin
//      (skipped when the checkout has no plugins/ directory);
//   e. cli/ never loads host/, @earendil-works/pi-* or zod at runtime, even transitively (CLI startup time).
// Rules about individual plugins live next to those plugins.
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import {
  inside,
  noExt,
  rel,
  ROOT,
  runtimeSpecifiersIn,
  sourceFiles,
  specifiersIn,
  targetOf,
  TEST,
  violations,
} from "../support/import-graph.ts";

const CORE = ["shared", "daemon", "host", "events", "sdk"];
const HAS_PLUGINS = existsSync(path.join(ROOT, "plugins"));
const ALL_ROOTS = [...CORE, "plugins", "cli", "test", "soak", "live"].filter((dir) => existsSync(path.join(ROOT, dir)));

const coreViolations = (file: string, text: string) =>
  specifiersIn(file, text).filter((spec) => inside(noExt(targetOf(file, spec)), "plugins"));

const pluginViolations = (file: string, text: string) =>
  specifiersIn(file, text).filter((spec) => {
    const t = noExt(targetOf(file, spec));
    return ["shared", "daemon", "host", "events"].some((dir) => inside(t, dir)) || (inside(t, "sdk") && t !== "sdk/plugin");
  });

const heavyForCli = (t: string) => inside(t, "host") || t.startsWith("@earendil-works/pi-") || t === "zod" || t.startsWith("zod/");

// Follows relative runtime imports from `entry`; returns "chain -> heavy" for every heavy module reached.
function cliHeavyReach(entry: string, read: (abs: string) => string | undefined = (abs) => (existsSync(abs) ? readFileSync(abs, "utf8") : undefined)): string[] {
  const found: string[] = [];
  const seen = new Set<string>();
  const walk = (abs: string, chain: string[]): void => {
    const text = read(abs);
    if (text === undefined || seen.has(abs)) return;
    seen.add(abs);
    for (const spec of runtimeSpecifiersIn(abs, text)) {
      const t = noExt(targetOf(abs, spec));
      if (heavyForCli(t)) found.push(`${[...chain, rel(abs)].join(" -> ")} -> ${spec}`);
      else if (spec.startsWith(".")) {
        const base = noExt(path.resolve(path.dirname(abs), spec));
        for (const ext of [".ts", ".mts", ".cts", ".js", ".mjs", ".cjs"]) {
          if (read(base + ext) !== undefined) {
            walk(base + ext, [...chain, rel(abs)]);
            break;
          }
        }
      }
    }
  };
  walk(entry, []);
  return found;
}

const pluginFiles = () => sourceFiles(path.join(ROOT, "plugins")).filter((file) => !TEST.test(file));

describe("architecture boundary", () => {
  it("walker finds files in every checked dir, so the checks cannot pass vacuously", () => {
    for (const dir of ALL_ROOTS) expect(sourceFiles(path.join(ROOT, dir)).length, dir).toBeGreaterThan(0);
  });

  it("core imports nothing from plugins", () => {
    const files = CORE.flatMap((dir) => sourceFiles(path.join(ROOT, dir)));
    expect(violations(files, coreViolations)).toEqual([]);
  });

  it.skipIf(!HAS_PLUGINS)("non-test plugins import no daemon, host or events, and from sdk only sdk/plugin", () => {
    const files = pluginFiles();
    expect(files.length, "non-test plugin files").toBeGreaterThan(0);
    expect(violations(files, pluginViolations)).toEqual([]);
  });

  it("cli/ never loads host/, @earendil-works/pi-* or zod at runtime, even transitively", () => {
    const entries = sourceFiles(path.join(ROOT, "cli")).filter((file) => !TEST.test(file));
    expect(entries.length).toBeGreaterThan(0);
    expect(entries.flatMap((file) => cliHeavyReach(file))).toEqual([]);
  });

  it("the cli reach walker follows relative runtime imports and skips type-only ones", () => {
    const files: Record<string, string> = {
      "cli/a.ts": `import type { X } from "../host/x.js";
import "../daemon/b.js";
export type { Y } from "zod";
export { e } from "../daemon/e.ts";
import f = require("../daemon/f.cjs");
import type g = require("zod");`,
      "daemon/b.ts": `import { z } from "zod";
const h = await import("../host/h.js");
import "@earendil-works/pi-ai";`,
      "daemon/e.ts": `export * from "../host/e.js";`,
      "daemon/f.cts": `import z = require("zod/v4");`,
    };
    const read = (abs: string) => files[rel(abs)];
    expect(cliHeavyReach(path.join(ROOT, "cli/a.ts"), read)).toEqual([
      "cli/a.ts -> daemon/b.ts -> zod",
      "cli/a.ts -> daemon/b.ts -> ../host/h.js",
      "cli/a.ts -> daemon/b.ts -> @earendil-works/pi-ai",
      "cli/a.ts -> daemon/e.ts -> ../host/e.js",
      "cli/a.ts -> daemon/f.cts -> zod/v4",
    ]);
  });

  it("daemon/main.ts statically imports only windows-hide-install.ts (Bun links the whole static graph first)", () => {
    const file = path.join(ROOT, "daemon", "main.ts");
    const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest);
    const statics = source.statements.filter((s) => ts.isImportDeclaration(s) || ts.isExportDeclaration(s) || ts.isImportEqualsDeclaration(s));
    expect(statics.map((s) => s.getText(source))).toEqual(['import "./windows-hide-install.ts";']);
  });

  it("the parser sees every import form, and the rules flag what they should", () => {
    const file = path.join(ROOT, "daemon/sample.ts");
    const sample = [
      `import type { A } from "../plugins/sample/a.js";`,
      `export { y } from "some-package/server";`,
      `const m = await import("../plugins/sample/b.js");`,
      `import c = require("../host/c.js");`,
      `const d = require("../events/d.js");`,
      `type T = typeof import("../plugins/t.js");`,
    ].join("\n");
    expect(specifiersIn(file, sample)).toEqual([
      "../plugins/sample/a.js",
      "some-package/server",
      "../plugins/sample/b.js",
      "../host/c.js",
      "../events/d.js",
      "../plugins/t.js",
    ]);
    expect(coreViolations(file, sample)).toEqual(["../plugins/sample/a.js", "../plugins/sample/b.js", "../plugins/t.js"]);

    const plugin = path.join(ROOT, "plugins/sample/sample.ts");
    const pluginSample = `import "../../sdk/plugin.js";\nimport "../../sdk/other.js";\nimport "../../events/x.js";`;
    expect(pluginViolations(plugin, pluginSample)).toEqual(["../../sdk/other.js", "../../events/x.js"]);
  });
});
