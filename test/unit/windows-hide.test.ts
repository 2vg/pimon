import { execFile, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { installWindowsHide, withWindowsHide } from "../../daemon/windows-hide.ts";

const H = { windowsHide: true };
const cb = () => {};

describe("withWindowsHide", () => {
  it.each([
    ["(cmd)", ["c"], ["c", H]],
    ["(cmd, args)", ["c", ["a"]], ["c", ["a"], H]],
    ["(cmd, opts)", ["c", { cwd: "x" }], ["c", { cwd: "x", ...H }]],
    ["(cmd, args, opts)", ["c", ["a"], { cwd: "x" }], ["c", ["a"], { cwd: "x", ...H }]],
    ["(cmd, cb)", ["c", cb], ["c", H, cb]],
    ["(cmd, args, cb)", ["c", ["a"], cb], ["c", ["a"], H, cb]],
    ["(cmd, opts, cb)", ["c", { cwd: "x" }, cb], ["c", { cwd: "x", ...H }, cb]],
    ["(cmd, args, opts, cb)", ["c", ["a"], { cwd: "x" }, cb], ["c", ["a"], { cwd: "x", ...H }, cb]],
    ["(cmd, undefined, opts)", ["c", undefined, { cwd: "x" }], ["c", undefined, { cwd: "x", ...H }]],
    ["(cmd, args, undefined, cb)", ["c", ["a"], undefined, cb], ["c", ["a"], H, cb]],
    ["(cmd, null, cb)", ["c", null, cb], ["c", null, H, cb]],
    ["explicit windowsHide: false", ["c", ["a"], { windowsHide: false }, cb], ["c", ["a"], { windowsHide: false }, cb]],
    ["windowsHide: undefined defaults to true", ["c", { windowsHide: undefined }], ["c", H]],
  ])("%s", (_, input, expected) => {
    expect(withWindowsHide(input)).toEqual(expected);
  });

  it("does not mutate the caller's options", () => {
    const opts = { cwd: "x" };
    withWindowsHide(["c", opts]);
    expect(opts).toEqual({ cwd: "x" });
  });
});

describe("installWindowsHide", () => {
  it("routes calls on the patched object through the defaults, keeps promisify.custom, and undoes", async () => {
    const calls: unknown[][] = [];
    const record = (...args: unknown[]) => calls.push(args);
    const execFileFake = Object.assign(record.bind(null), { [promisify.custom]: async (...args: unknown[]) => ({ args }) });
    const cp: Record<string, unknown> = { spawn: record, spawnSync: record, execFile: execFileFake, execFileSync: record };
    const undo = installWindowsHide(cp);
    (cp.spawn as Function)("c", ["a"]);
    (cp.execFile as Function)("c", cb);
    expect(calls).toEqual([["c", ["a"], H], ["c", H, cb]]);
    expect(await promisify(cp.execFile as Function)("c", ["a"])).toEqual({ args: ["c", ["a"], H] });
    undo();
    expect(cp.execFile).toBe(execFileFake);
  });

  it("wraps execSync and fork, skips non-function keys, is idempotent, and undo runs once", () => {
    const calls: unknown[][] = [];
    const record = (...args: unknown[]) => calls.push(args);
    const cp: Record<string, unknown> = { execSync: record, fork: record };
    const undo = installWindowsHide(cp);
    const wrappedFork = cp.fork;
    const noop = installWindowsHide(cp);
    expect(cp.fork).toBe(wrappedFork);
    expect("spawn" in cp).toBe(false);
    (cp.execSync as Function)("cmd");
    (cp.fork as Function)("m.js", ["a"], { windowsHide: undefined });
    expect(calls).toEqual([["cmd", H], ["m.js", ["a"], H]]);
    noop();
    expect(cp.fork).toBe(wrappedFork);
    undo();
    expect(cp.fork).toBe(record);
    cp.fork = wrappedFork;
    undo();
    expect(cp.fork).toBe(wrappedFork);
    cp.fork = record;
    const again = installWindowsHide(cp);
    expect(cp.fork).not.toBe(record);
    again();
    expect(cp.fork).toBe(record);
  });

  it("reaches named ESM imports of node:child_process taken before install", async () => {
    const before = spawnSync;
    const undo = installWindowsHide(createRequire(import.meta.url)("node:child_process"));
    try {
      expect(spawnSync).not.toBe(before);
      expect(spawnSync(process.execPath, ["-e", "process.stdout.write('ok')"], { encoding: "utf8" }).stdout).toBe("ok");
      expect(await promisify(execFile)(process.execPath, ["-e", "process.stdout.write('ok')"])).toMatchObject({ stdout: "ok" });
    } finally {
      undo();
    }
    expect(spawnSync).toBe(before);
  });
});
