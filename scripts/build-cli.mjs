// Bundles cli/pimon.ts into dist/pimon-cli.mjs so `pimon` starts without tsx. cli/bin.mjs runs the
// bundle only while it is newer than every input listed in dist/pimon-cli.meta.json.
import { rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { build } from "esbuild";

const root = path.resolve(import.meta.dirname, "..");
const meta = path.join(root, "dist", "pimon-cli.meta.json");
// Drop the old meta first: an interrupted build then leaves no meta, so bin.mjs falls back to tsx.
rmSync(meta, { force: true });
const result = await build({
  absWorkingDir: root,
  entryPoints: ["cli/pimon.ts"],
  outfile: "dist/pimon-cli.mjs",
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node24",
  packages: "external",
  metafile: true,
  logLevel: "warning",
});
writeFileSync(meta, `${JSON.stringify({ inputs: Object.keys(result.metafile.inputs) }, null, 2)}\n`);
console.log(`built dist/pimon-cli.mjs (${Object.keys(result.metafile.inputs).length} inputs)`);
