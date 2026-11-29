import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  guardedFileTools,
  isInside,
  protectedTarget,
  realLocation,
  resolveToolPath,
  toolPaths,
} from "../../host/tool-requests.ts";

// Pi's own resolver, the one its tools call: the guard must agree with it on every input.
const pi = (await import(
  new URL("./core/tools/path-utils.js", import.meta.resolve("@earendil-works/pi-coding-agent")).href
)) as { resolveToCwd(p: string, cwd: string): string; resolveReadPath(p: string, cwd: string): string };

const symlinks = process.platform !== "win32";

/** A temp dir with a protected `home` (token, auth, plugin data) and a workspace `work`. */
function layout() {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "pi-paths-")));
  dirs.push(root);
  const home = path.join(root, "home");
  const work = path.join(root, "work");
  mkdirSync(path.join(home, "plugins", "sample", "shared", "e1"), { recursive: true });
  mkdirSync(work);
  writeFileSync(path.join(home, "token"), "SECRET");
  writeFileSync(path.join(home, "plugins", "sample", "config.json"), "{}");
  writeFileSync(path.join(home, "plugins", "sample", "shared", "e1", "memory.md"), "memory");
  writeFileSync(path.join(work, "notes.txt"), "notes");
  const allowed = [path.join(home, "plugins", "sample", "shared")];
  const check = (tool: string, input: Record<string, unknown>, cwd = work) => protectedTarget(tool, input, cwd, [home], allowed);
  return { root, home, work, allowed, check };
}

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("isInside", () => {
  it("compares POSIX paths by segment, not by prefix", () => {
    expect(isInside("/home/pi", "/home/pi", "linux")).toBe(true);
    expect(isInside("/home/pi/token", "/home/pi", "linux")).toBe(true);
    expect(isInside("/home/pi-other/token", "/home/pi", "linux")).toBe(false);
    expect(isInside("/home/..pi", "/home", "linux")).toBe(true);
    expect(isInside("/home", "/home/pi", "linux")).toBe(false);
    expect(isInside("/home/PI/token", "/home/pi", "linux")).toBe(false);
    expect(isInside("/Users/Me/Home/token", "/users/me/home", "darwin")).toBe(true);
  });

  it("handles drive letters, case, backslashes and UNC shares on Windows", () => {
    expect(isInside("C:\\Users\\Me\\.pimon-test\\token", "c:\\users\\me\\.pimon-test", "win32")).toBe(true);
    expect(isInside("C:/Users/Me/.pimon-test/auth.json", "C:\\Users\\Me\\.pimon-test", "win32")).toBe(true);
    expect(isInside("C:\\Users\\Me\\.pimon-test\\..\\.pimon-test\\token", "C:\\Users\\Me\\.pimon-test", "win32")).toBe(true);
    expect(isInside("D:\\Users\\Me\\.pimon-test\\token", "C:\\Users\\Me\\.pimon-test", "win32")).toBe(false);
    expect(isInside("C:\\Users\\Me\\.pimon-test-2\\token", "C:\\Users\\Me\\.pimon-test", "win32")).toBe(false);
    expect(isInside("\\\\server\\share\\home\\token", "\\\\SERVER\\share\\home", "win32")).toBe(true);
    expect(isInside("\\\\server\\other\\token", "\\\\server\\share", "win32")).toBe(false);
  });
});

describe("tool paths", () => {
  it("collects the paths a call names; searches default to the cwd", () => {
    expect(toolPaths("read", { path: "a" })).toEqual(["a"]);
    expect(toolPaths("custom", { file_path: "b", paths: ["c", 1] })).toEqual(["b", "c"]);
    expect(toolPaths("grep", { pattern: "x" })).toEqual(["."]);
    expect(toolPaths("bash", { command: "cat token" })).toEqual([]);
  });

  it("resolves like Pi: @ prefix, ~ and relative paths", () => {
    expect(resolveToolPath("@/etc/hosts", "/work")).toBe(path.resolve("/etc/hosts"));
    expect(resolveToolPath("~/x", "/work")).toBe(path.join(os.homedir(), "x"));
    expect(resolveToolPath("../y", "/work/z")).toBe(path.resolve("/work/y"));
    expect(resolveToolPath("../y", "/w/z")).toBe(pi.resolveToCwd("../y", "/w/z"));
  });

  it.skipIf(!symlinks)("follows symlinks, dangling ones and missing tails, and honours exceptions", () => {
    const { root, home, work, check } = layout();
    symlinkSync(home, path.join(work, "h"));
    symlinkSync(path.join(home, "new", "file"), path.join(work, "dangling"));
    expect(realLocation(path.join(work, "h", "missing", "deeper"))).toBe(path.join(home, "missing", "deeper"));
    expect(realLocation(path.join(work, "dangling"))).toBe(path.join(home, "new", "file"));

    expect(check("read", { path: "h/token" })).toBe("h/token");
    expect(check("write", { path: "dangling" })).toBe("dangling");
    expect(check("read", { path: "h/plugins/sample/shared/e1/memory.md" })).toBeNull();
    // Plugin state outside its shared documents stays protected.
    expect(check("read", { path: "h/plugins/sample/config.json" })).toBe("h/plugins/sample/config.json");
    expect(check("ls", { path: "h/plugins" })).toBe("h/plugins");
    void root;
  });

  it("honours exceptions and searches from above without symlinks", () => {
    const { root, home, check } = layout();
    expect(check("ls", { path: "../home" })).toBe("../home");
    expect(check("grep", { pattern: "x" }, home)).toBe(".");
    // A search from above would descend into the home; a listing of the parent shows names only.
    expect(check("find", { pattern: "*", path: root })).toBe(root);
    expect(check("grep", { pattern: "x", path: ".." })).toBe("..");
    expect(check("ls", { path: root })).toBeNull();
    expect(check("grep", { pattern: "x", path: "." })).toBeNull();
    expect(check("read", { path: path.join(home, "plugins", "sample", "shared", "e1", "memory.md") })).toBeNull();
    expect(check("read", { path: path.join(home, "plugins", "sample", "config.json") })).not.toBeNull();
    expect(check("read", { path: "own.txt" })).toBeNull();
    expect(protectedTarget("read", { path: "/anything" }, root, [])).toBeNull();
  });
});

describe("no parser differential with Pi", () => {
  /** Inputs that once resolved differently in the guard than in Pi's tools. */
  function vectors(home: string) {
    const token = path.join(home, "token");
    const up = "../".repeat(40);
    const fromRoot = path.relative(path.parse(token).root, token).replace(/\\/g, "/");
    return [
      pathToFileURL(token).href,
      `@${pathToFileURL(token).href}`,
      ` /${up}${fromRoot}`, // leading space: relative to the cwd for Pi, not trimmed
      `\u00A0/${up}${fromRoot}`, // a no-break space Pi turns into a plain one
      `${home}\u2003/../${path.basename(home)}/token`,
      `@${token}`,
      `~/${path.relative(os.homedir(), token)}`,
    ];
  }

  it("blocks every vector into the home", () => {
    const { home, work, check } = layout();
    for (const raw of vectors(home)) {
      for (const tool of ["read", "write", "edit"]) {
        expect(check(tool, { path: raw }), `${tool} ${JSON.stringify(raw)}`).toBe(raw);
      }
      // And Pi itself lands in the home with each of them, so the vector is a real one.
      expect(isInside(realLocation(pi.resolveToCwd(raw, work)), home), JSON.stringify(raw)).toBe(true);
    }
  });

  it("matches Pi's resolveToCwd and resolveReadPath, also when the platform is Windows", () => {
    const { home, work } = layout();
    const inputs = [
      ...vectors(home),
      "notes.txt",
      "./a/../b",
      "/c/Users/Me/.pimon-test/token",
      "/mnt/c/Users/Me/.pimon-test/token",
      "/cygdrive/c/Users/Me/.pimon-test/token",
      "\\\\?\\C:\\Users\\Me\\.pimon-test\\token",
      "~",
      "@~/x",
      "Capture d'e\u0301cran 10.00.00 AM.png",
    ];
    const compare = () => {
      for (const raw of inputs) {
        expect(resolveToolPath(raw, work), raw).toBe(pi.resolveToCwd(raw, work));
        expect(resolveToolPath(raw, work, "read"), raw).toBe(pi.resolveReadPath(raw, work));
      }
    };
    compare();
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { value: "win32" });
    try {
      compare();
    } finally {
      Object.defineProperty(process, "platform", platform);
    }
  });

  it.skipIf(process.platform !== "win32")("blocks Git Bash, WSL and Cygwin drive paths on Windows", () => {
    const { home, check } = layout();
    const drive = home[0]!.toLowerCase();
    const rest = home.slice(3).replace(/\\/g, "/");
    for (const prefix of [`/${drive}/`, `/mnt/${drive}/`, `/cygdrive/${drive}/`]) {
      expect(check("read", { path: `${prefix}${rest}/token` })).not.toBeNull();
    }
    expect(check("read", { path: `\\\\?\\${home}\\token` })).not.toBeNull();
  });

  // On Windows a file URL with a host is a UNC path, not an error.
  it.skipIf(process.platform === "win32")("refuses a file:// URL Pi cannot resolve either", () => {
    const { check } = layout();
    expect(check("read", { path: "file://remote-host/etc/passwd" })).toBe("file://remote-host/etc/passwd");
  });

  it("sees through Windows namespace prefixes and macOS Unicode normalization", () => {
    const dir = "C:\\Users\\Me\\.pimon-test";
    expect(isInside("\\\\?\\C:\\Users\\Me\\.pimon-test\\token", dir, "win32")).toBe(true);
    expect(isInside("\\\\.\\c:\\users\\me\\.pimon-test\\auth.json", dir, "win32")).toBe(true);
    expect(isInside("//?/C:/Users/Me/.pimon-test/token", dir, "win32")).toBe(true);
    expect(isInside("\\\\?\\UNC\\server\\share\\home\\token", "\\\\server\\share\\home", "win32")).toBe(true);
    expect(isInside("\\\\?\\D:\\Users\\Me\\.pimon-test\\token", dir, "win32")).toBe(false);
    expect(isInside("/Users/me/cafe\u0301/token", "/Users/me/caf\u00e9", "darwin")).toBe(true);
    expect(isInside("/home/me/cafe\u0301/token", "/home/me/caf\u00e9", "linux")).toBe(false);
  });

  it.skipIf(!symlinks)("follows a no-break-space name to its symlink, and Pi's read fallbacks", () => {
    const { home, work, check } = layout();
    symlinkSync(home, path.join(work, "h l"));
    expect(check("read", { path: "h\u00A0l/token" })).toBe("h\u00A0l/token");
    // Pi's read tries the NFD form of a name it cannot find (macOS stores names that way).
    symlinkSync(home, path.join(work, "cafe\u0301"));
    expect(check("read", { path: "caf\u00e9/token" })).toBe("caf\u00e9/token");
  });

  it.skipIf(!symlinks)("follows a dangling symlink below any number of missing segments, and refuses link loops", () => {
    const { home, work, check } = layout();
    symlinkSync(path.join(home, "planted"), path.join(work, "dangling"));
    const deep = ["dangling", ...Array.from({ length: 45 }, (_, i) => `d${i}`), "file"].join("/");
    expect(realLocation(path.join(work, deep)).startsWith(path.join(home, "planted"))).toBe(true);
    expect(check("write", { path: deep })).toBe(deep);
    symlinkSync(path.join(work, "loop-b"), path.join(work, "loop-a"));
    symlinkSync(path.join(work, "loop-a"), path.join(work, "loop-b"));
    expect(() => realLocation(path.join(work, "loop-a", "x"))).toThrow(/symbolic links/);
    expect(check("write", { path: "loop-a/x" })).toBe("loop-a/x");
  });
});

describe("file operations checked right before the I/O", () => {
  type Run = (id: string, params: unknown, signal?: AbortSignal, onUpdate?: unknown, ctx?: unknown) => Promise<{ content: Array<{ text?: string }> }>;
  function tools(work: string, home: string, allowed: string[]) {
    const [read, write, edit] = guardedFileTools(work, [home], allowed) as unknown as Array<{ execute: Run }>;
    const ctx = { cwd: work };
    return {
      read: (p: string) => read!.execute("t", { path: p }, undefined, undefined, ctx),
      write: (p: string, content: string) => write!.execute("t", { path: p, content }, undefined, undefined, ctx),
      edit: (p: string) => edit!.execute("t", { path: p, edits: [{ oldText: "SECRET", newText: "x" }] }, undefined, undefined, ctx),
    };
  }

  it("denies the home to read, write and edit even when called directly", async () => {
    const { home, work, allowed } = layout();
    const t = tools(work, home, allowed);
    await expect(t.read(path.join(home, "token"))).rejects.toThrow("daemon's own data directory");
    await expect(t.edit(path.join(home, "token"))).rejects.toThrow("daemon's own data directory");
    await expect(t.write(path.join(home, "planted"), "x")).rejects.toThrow("daemon's own data directory");
    expect(readFileSync(path.join(home, "token"), "utf8")).toBe("SECRET");
    expect(existsSync(path.join(home, "planted"))).toBe(false);
    // The workspace and the plugin's shared documents work as before.
    expect((await t.read("notes.txt")).content[0]!.text).toContain("notes");
    await t.write("out.txt", "ok");
    expect(readFileSync(path.join(work, "out.txt"), "utf8")).toBe("ok");
    expect((await t.read(path.join(allowed[0]!, "e1", "memory.md"))).content[0]!.text).toContain("memory");
  });

  it.skipIf(!symlinks)("denies through a symlink and Pi's NFD fallback", async () => {
    const { home, work, allowed } = layout();
    symlinkSync(home, path.join(work, "cafe\u0301"));
    symlinkSync(path.join(home, "planted"), path.join(work, "dangling"));
    const t = tools(work, home, allowed);
    await expect(t.read("caf\u00e9/token")).rejects.toThrow("daemon's own data directory");
    await expect(t.write("dangling", "x")).rejects.toThrow("daemon's own data directory");
    expect(existsSync(path.join(home, "planted"))).toBe(false);
  });
});
