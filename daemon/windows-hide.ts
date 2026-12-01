// Windows: a detached daemon has no console, so every console child (e.g. `claude auth status` from
// a provider package) would flash its own CMD window. Default `windowsHide: true` on the
// child_process exports; an explicit `windowsHide` (even false) is kept. Installed by
// ./windows-hide-install.ts, the first import of daemon/main.ts.
import { createRequire, syncBuiltinESMExports } from "node:module";
import { promisify } from "node:util";

type Fn = (...args: unknown[]) => unknown;
const WRAPPED_WITH_ARGS = ["spawn", "spawnSync", "execFile", "execFileSync", "fork"] as const;
const WRAPPED_NO_ARGS = ["exec", "execSync"] as const;
const WRAPPED = [...WRAPPED_WITH_ARGS, ...WRAPPED_NO_ARGS] as const;
const NO_ARGS_SET: ReadonlySet<string> = new Set(WRAPPED_NO_ARGS);
const installed = new WeakSet<object>();

/**
 * The call's arguments with `windowsHide: true` defaulted into its options (never mutated).
 * Set `hasArgsArray` to `false` for `exec` / `execSync`, whose second argument is always options or callback.
 */
export function withWindowsHide(args: readonly unknown[], hasArgsArray = true): unknown[] {
  const out = [...args];
  // Options follow the optional args array (for spawn/execFile/fork); a null/undefined placeholder holds that slot too.
  const i = hasArgsArray && (Array.isArray(out[1]) || (out[1] == null && out.length > 2)) ? 2 : 1;
  const at = out[i];
  if (at == null) out[i] = { windowsHide: true };
  else if (typeof at === "function") out.splice(i, 0, { windowsHide: true });
  else if (typeof at === "object" && !Array.isArray(at) && (at as Record<string, unknown>).windowsHide === undefined) {
    out[i] = { ...at, windowsHide: true };
  }
  return out;
}

/** Patches `cp` (default: node:child_process, and its ESM named exports); returns the undo. */
export function installWindowsHide(cp: Record<string, unknown> = createRequire(import.meta.url)("node:child_process")): () => void {
  if (installed.has(cp)) return () => {};
  installed.add(cp);
  const originals = WRAPPED.filter((name) => typeof cp[name] === "function").map((name) => [name, cp[name] as Fn] as const);
  for (const [name, original] of originals) {
    const hasArgsArray = !NO_ARGS_SET.has(name);
    const wrapped: Fn = function (this: unknown, ...args) {
      return original.apply(this, withWindowsHide(args, hasArgsArray));
    };
    // `promisify(exec)` / `promisify(execFile)` resolve `{ stdout, stderr }` through this.
    const custom = (original as unknown as Record<symbol, Fn | undefined>)[promisify.custom];
    if (custom) {
      Object.defineProperty(wrapped, promisify.custom, {
        value: function (this: unknown, ...args: unknown[]) {
          return custom.apply(this, withWindowsHide(args, hasArgsArray));
        },
      });
    }
    cp[name] = wrapped;
  }
  syncBuiltinESMExports();
  let undone = false;
  return () => {
    if (undone) return;
    undone = true;
    installed.delete(cp);
    for (const [name, original] of originals) cp[name] = original;
    syncBuiltinESMExports();
  };
}
