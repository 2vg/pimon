// Bundles cli/pimon.ts into dist/pimon-cli.mjs so `pimon` starts without tsx. cli/bin.mjs runs the
// bundle only while every recorded input still matches its exact mtime and size.
import { rmSync, statSync, writeFileSync } from "node:fs";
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
const inputs = Object.keys(result.metafile.inputs);
const tracked = [...new Set([...inputs, "scripts/build-cli.mjs"])];
const entries = tracked.map((file) => {
  const st = statSync(path.join(root, file));
  return { file, mtimeMs: st.mtimeMs, size: st.size };
});
writeFileSync(meta, `${JSON.stringify({ inputs, entries }, null, 2)}\n`);
console.log(`built dist/pimon-cli.mjs (${inputs.length} inputs)`);
