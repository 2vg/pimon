// Daemon logging and fatal-exit helpers. Before the single-instance lock is acquired, logs go only
// to stdout (and stderr on fatal startup errors); once the lock is held, attachFile() rotates and
// opens `$PIMON_HOME/logs/daemon.log`.
import { createWriteStream, mkdirSync, renameSync, statSync, type WriteStream } from "node:fs";
import path from "node:path";

/** At start, a log past this size moves to `daemon.log.1` (replacing the previous one). */
const LOG_ROTATE_BYTES = 5 * 1024 * 1024;

export interface DaemonLogger {
  log(line: string): void;
  attachFile(home: string): void;
  fatal(what: string, error: unknown): void;
  flushAndExit(code?: number): void;
}

export function createDaemonLogger(): DaemonLogger {
  let logFile: WriteStream | undefined;
  let stdoutOpen = true;
  let exiting = false;

  process.stdout.on("error", () => {
    stdoutOpen = false;
  });

  function log(line: string): void {
    const stamped = `${new Date().toISOString()} ${line}\n`;
    logFile?.write(stamped);
    if (!stdoutOpen) return;
    try {
      process.stdout.write(stamped);
    } catch {
      stdoutOpen = false;
    }
  }

  function attachFile(home: string): void {
    mkdirSync(path.join(home, "logs"), { recursive: true });
    const logPath = path.join(home, "logs", "daemon.log");
    try {
      if (statSync(logPath).size > LOG_ROTATE_BYTES) renameSync(logPath, `${logPath}.1`);
    } catch {
      // No log yet, or it cannot be moved (held open on Windows): keep appending.
    }
    logFile = createWriteStream(logPath, { flags: "a" });
    logFile.on("error", () => {});
  }

  function flushAndExit(code?: number): void {
    const exit = () => (code === undefined ? process.exit() : process.exit(code));
    if (!logFile || logFile.destroyed || logFile.writableEnded) {
      exit();
      return;
    }
    logFile.end(exit);
    // Never hang on the log either.
    setTimeout(exit, 2000).unref();
  }

  /** Logs and exits non-zero; the state on disk is what a restart recovers from. */
  function fatal(what: string, error: unknown): void {
    // Non-zero whatever ends the process from here on (also a second fatal, or a shutdown racing it).
    process.exitCode = 1;
    if (exiting) return;
    exiting = true;
    const line = `fatal: ${what}: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`;
    log(line);
    // Before the lock/logFile exist (e.g. `pimon start -d` capturing stderr only), also write to stderr.
    if (!logFile) {
      try {
        process.stderr.write(`${new Date().toISOString()} ${line}\n`);
      } catch {}
      process.exit(1);
    }
    flushAndExit(1);
  }

  return { log, attachFile, fatal, flushAndExit };
}
