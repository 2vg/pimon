// Shared atomic filesystem helpers used across daemon/, host/, events/ and cli/.
// Zero external dependencies so CLI startup stays fast.
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeSync } from "node:fs";
import path from "node:path";

let atomicSeq = 0;

/** Windows antivirus/indexers briefly lock freshly written files; retry atomic rename on transient codes. */
const TRANSIENT_FS_CODES: ReadonlySet<string> = new Set(["EPERM", "EBUSY", "EACCES"]);
const RENAME_RETRIES = 4;

/** Blocks briefly between sync retry attempts (avoids making crash-only sync writes async). */
function syncBackoff(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Strips a leading UTF-8 BOM (e.g. files edited with Windows Notepad) before JSON parsing. */
export function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

export interface WriteAtomicOptions {
  /** POSIX file mode applied on creation (e.g. 0o600 for secrets/tokens). */
  mode?: number;
  /** Flush file data to disk before renaming (`fsyncSync`); use for durable state/journals. */
  fsync?: boolean;
}

/**
 * Writes `text` to a unique sibling temp file and renames it into place.
 * Retries transient Windows lock errors (`EPERM`/`EBUSY`/`EACCES`) and cleans up the temp file on failure.
 */
export function writeAtomicFile(file: string, text: string, options: WriteAtomicOptions = {}): void {
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${++atomicSeq}.tmp`;
  const data = Buffer.from(text, "utf8");
  for (let attempt = 0; ; attempt += 1) {
    let fd: number | undefined;
    try {
      fd = openSync(tmp, "w", options.mode);
      let written = 0;
      while (written < data.length) {
        written += writeSync(fd, data, written, data.length - written);
      }
      if (options.fsync) fsyncSync(fd);
      closeSync(fd);
      fd = undefined;
      renameSync(tmp, file);
      return;
    } catch (error) {
      if (fd !== undefined) {
        try {
          closeSync(fd);
        } catch {
          // Best-effort close before cleanup/retry.
        }
      }
      rmSync(tmp, { force: true });
      const code = (error as NodeJS.ErrnoException).code;
      if (attempt >= RENAME_RETRIES || !code || !TRANSIENT_FS_CODES.has(code)) throw error;
      syncBackoff(25 * (attempt + 1));
    }
  }
}

export interface WriteAtomicJsonOptions extends WriteAtomicOptions {
  /** Pretty-print with 2-space indentation and a trailing newline (default: true). */
  pretty?: boolean;
}

/** Serializes `value` as JSON and writes it atomically via `writeAtomicFile`. */
export function writeAtomicJson(file: string, value: unknown, options: WriteAtomicJsonOptions = {}): void {
  const pretty = options.pretty ?? true;
  const text = pretty ? `${JSON.stringify(value, null, 2)}\n` : JSON.stringify(value);
  writeAtomicFile(file, text, options);
}

/** Reads and parses a UTF-8 JSON file (BOM-tolerant). Returns `undefined` when the file does not exist. */
export function readJsonFile(file: string): unknown {
  try {
    return JSON.parse(stripBom(readFileSync(file, "utf8")));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}
