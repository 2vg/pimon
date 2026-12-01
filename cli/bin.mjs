#!/usr/bin/env node
// Static imports below are node: builtins that exist in every Node version; the version check runs
// before anything that needs Node 24 (the bundle, tsx, type stripping).
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const nodeMajor = Number(process.versions.node.split(".")[0]);
if (!process.versions.bun && !(nodeMajor >= 24)) {
  console.error(`pimon needs Node.js 24 or newer, or Bun (this is ${process.version}). Install a current Node.js and try again.`);
  process.exit(1);
}

// realpath: under --preserve-symlinks-main a linked bin's URL is the symlink, not the package.
const self = realpathSync(fileURLToPath(import.meta.url));
const dir = path.dirname(self);
const root = path.dirname(dir);
const bundle = path.join(root, "dist", "pimon-cli.mjs");

// The bundle (`npm run build:cli`) is used only while every source file still matches its recorded fingerprint.
function freshBundle() {
  if (process.env.PIMON_CLI_DEV === "1") return false;
  try {
    const built = statSync(bundle).mtimeMs;
    const meta = JSON.parse(readFileSync(path.join(root, "dist", "pimon-cli.meta.json"), "utf8"));
    if (Array.isArray(meta.entries) && meta.entries.length > 0) {
      return meta.entries.every((e) => {
        const st = statSync(path.join(root, e.file));
        return st.mtimeMs === e.mtimeMs && st.size === e.size;
      });
    }
    return Array.isArray(meta.inputs) && meta.inputs.length > 0 && meta.inputs.every((input) => statSync(path.join(root, input)).mtimeMs <= built);
  } catch {
    return false;
  }
}

if (freshBundle()) {
  await import(pathToFileURL(bundle).href);
} else if (process.versions.bun) {
  // Bun runs .ts itself (and its --import rejects the file: URL below).
  await import(pathToFileURL(path.join(dir, "pimon.ts")).href);
} else {
  // Resolve tsx from this package (real path), not process.cwd(): global / bun link installs run from anywhere.
  const tsx = pathToFileURL(createRequire(self).resolve("tsx")).href;
  // Let the child process own SIGINT (e.g. `pimon start` or `pimon logs -f`) instead of killing the wrapper first.
  const ignoreSigint = () => {};
  process.on("SIGINT", ignoreSigint);
  const res = spawnSync(process.execPath, ["--import", tsx, path.join(dir, "pimon.ts"), ...process.argv.slice(2)], {
    stdio: "inherit",
  });
  process.off("SIGINT", ignoreSigint);
  if (res.error) {
    console.error(`Failed to launch pimon CLI: ${res.error.message}`);
    process.exit(1);
  }
  process.exit(res.status ?? 1);
}
