// OS service definition generator & installer for pimon daemon:
// - Linux:   systemd user unit (~/.config/systemd/user/pimon.service)
// - macOS:   launchd user agent (~/Library/LaunchAgents/dev.pimon.plist)
// - Windows: .cmd launcher + Scheduled Task (PimonDaemon) via schtasks.exe
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { isLoopbackHost, parsePort } from "../sdk/client-node.ts";
import { errorMessage } from "../shared/errors.ts";

export interface ServiceConfig {
  repoRoot: string;
  home: string;
  nodePath: string;
  port?: number;
  host?: string;
  /** PIMON_ALLOW_REMOTE=1: needed for a non-loopback host. */
  allowRemote?: boolean;
  platform?: NodeJS.Platform;
  /** `nodePath` is Bun (default: this process is): it runs .ts itself, so no `--import tsx`. */
  bun?: boolean;
}

export interface RenderedService {
  platform: NodeJS.Platform;
  kind: "systemd" | "launchd" | "windows-task";
  path: string;
  content: string;
  installHint: string;
}

function assertNoControlChars(value: string, label: string): void {
  if (/[\r\n\0]/.test(value)) {
    throw new Error(`Invalid ${label}: control characters and newlines are not allowed`);
  }
}

function escapeXml(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function escapeCmdPercent(value: string): string {
  return value.replace(/%/g, "%%");
}

function quoteCmd(value: string, label = "value"): string {
  assertNoControlChars(value, label);
  if (value.includes('"')) {
    throw new Error(`Invalid ${label}: double quotes are not allowed in Windows service commands`);
  }
  return `"${escapeCmdPercent(value)}"`;
}

function shellQuotePosix(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** Renders the OS-specific service definition file and manual registration command for `cfg`. */
export function renderService(cfg: ServiceConfig): RenderedService {
  assertNoControlChars(cfg.repoRoot, "repoRoot");
  assertNoControlChars(cfg.home, "home");
  assertNoControlChars(cfg.nodePath, "nodePath");
  if (cfg.host !== undefined) assertNoControlChars(cfg.host, "host");
  if (cfg.port !== undefined) parsePort(cfg.port, "port");

  const platform = cfg.platform ?? process.platform;
  const envEntries: Array<[string, string]> = [["PIMON_HOME", cfg.home]];
  if (cfg.port !== undefined) envEntries.push(["PIMON_PORT", String(cfg.port)]);
  if (cfg.host) envEntries.push(["PIMON_HOST", cfg.host]);
  if (cfg.allowRemote) envEntries.push(["PIMON_ALLOW_REMOTE", "1"]);
  // Node needs tsx for .ts plugins under node_modules (no type stripping there); Bun does not.
  const bun = cfg.bun ?? Boolean(process.versions.bun);
  const tsx = bun ? "" : " --import tsx";

  if (platform === "darwin") {
    const plistPath = path.join(os.homedir(), "Library", "LaunchAgents", "dev.pimon.plist");
    const envXml = envEntries
      .map(([k, v]) => `    <key>${escapeXml(k)}</key>\n    <string>${escapeXml(v)}</string>`)
      .join("\n");
    const content = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>dev.pimon</string>
  <key>WorkingDirectory</key>
  <string>${escapeXml(cfg.repoRoot)}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${escapeXml(cfg.nodePath)}</string>
${bun ? "" : "    <string>--import</string>\n    <string>tsx</string>\n"}    <string>${escapeXml(path.join(cfg.repoRoot, "daemon", "main.ts"))}</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
${envXml}
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>StandardOutPath</key>
  <string>/dev/null</string>
  <key>StandardErrorPath</key>
  <string>${escapeXml(path.join(cfg.home, "logs", "service-stderr.log"))}</string>
</dict>
</plist>
`;
    return {
      platform,
      kind: "launchd",
      path: plistPath,
      content,
      installHint: `launchctl bootstrap gui/$(id -u) ${shellQuotePosix(plistPath)}`,
    };
  }

  if (platform === "win32") {
    const launcherPath = path.join(cfg.home, "service-launcher.cmd");
    const envLines = envEntries
      .map(([k, v]) => {
        if (v.includes('"')) throw new Error(`Invalid ${k}: double quotes are not allowed in Windows service environment`);
        return `set "${k}=${escapeCmdPercent(v)}"`;
      })
      .join("\r\n");
    const content = [
      "@echo off",
      "setlocal",
      `cd /d ${quoteCmd(cfg.repoRoot, "repoRoot")}`,
      envLines,
      `${quoteCmd(cfg.nodePath, "nodePath")}${tsx} ${quoteCmd(path.join(cfg.repoRoot, "daemon", "main.ts"), "entry")}`,
      "",
    ].join("\r\n");
    return {
      platform,
      kind: "windows-task",
      path: launcherPath,
      content,
      installHint: `schtasks /Create /TN PimonDaemon /SC ONLOGON /RL LIMITED /F /TR ${quoteCmd(launcherPath, "launcherPath")}`,
    };
  }

  // Linux (and other Unix): systemd user service
  const unitPath = path.join(os.homedir(), ".config", "systemd", "user", "pimon.service");
  const envLines = envEntries.map(([k, v]) => `Environment=${quoteSystemd(`${k}=${v}`)}`).join("\n");
  const content = `[Unit]
Description=pimon AI agent daemon
After=network-online.target

[Service]
Type=simple
WorkingDirectory=${cfg.repoRoot.replace(/%/g, "%%")}
${envLines}
ExecStart=${quoteSystemdExec(cfg.nodePath)}${tsx} ${quoteSystemdExec(path.join(cfg.repoRoot, "daemon", "main.ts"))}
Restart=on-failure
RestartSec=2
KillSignal=SIGTERM
TimeoutStopSec=30

[Install]
WantedBy=default.target
`;
  return {
    platform,
    kind: "systemd",
    path: unitPath,
    content,
    installHint: "systemctl --user daemon-reload && systemctl --user enable --now pimon.service",
  };
}

/** Writes the OS service definition and registers/starts it with the platform's service manager. */
export function installService(cfg: ServiceConfig): { rendered: RenderedService; registered: boolean; detail: string } {
  // The daemon refuses a non-loopback bind without it: an installed service would only crash-loop.
  if (cfg.host && !isLoopbackHost(cfg.host) && !cfg.allowRemote) {
    throw new Error(`--host ${cfg.host} is reachable from other machines: pass --allow-remote too (the token grants full shell/file access: use TLS, a VPN or an SSH tunnel)`);
  }
  const rendered = renderService(cfg);
  mkdirSync(path.dirname(rendered.path), { recursive: true });
  mkdirSync(path.join(cfg.home, "logs"), { recursive: true });
  writeFileSync(rendered.path, rendered.content, "utf8");

  try {
    if (rendered.kind === "windows-task") {
      execFileSync(
        "schtasks",
        ["/Create", "/TN", "PimonDaemon", "/SC", "ONLOGON", "/RL", "LIMITED", "/F", "/TR", `"${rendered.path}"`],
        { stdio: "pipe", windowsHide: true },
      );
      // Remove the default 72-hour execution limit and battery-stop policies so the daemon stays resident.
      try {
        execFileSync(
          "powershell.exe",
          [
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            "$s = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Seconds 0); Set-ScheduledTask -TaskName 'PimonDaemon' -Settings $s | Out-Null",
          ],
          { stdio: "pipe", windowsHide: true, timeout: 15_000 },
        );
      } catch {
        // Best effort: the task is still created even if PowerShell ScheduledTasks module is unavailable.
      }
      return { rendered, registered: true, detail: `Installed Windows Scheduled Task "PimonDaemon" -> ${rendered.path}` };
    }
    if (rendered.kind === "launchd") {
      const uid = typeof process.getuid === "function" ? process.getuid() : 0;
      // Idempotent reinstall: unload an already-loaded agent before bootstrapping the updated plist.
      try {
        execFileSync("launchctl", ["bootout", `gui/${uid}`, rendered.path], { stdio: "pipe" });
      } catch {
        // Not loaded yet.
      }
      execFileSync("launchctl", ["bootstrap", `gui/${uid}`, rendered.path], { stdio: "pipe" });
      return { rendered, registered: true, detail: `Loaded launchd agent ${rendered.path}` };
    }
    execFileSync("systemctl", ["--user", "daemon-reload"], { stdio: "pipe" });
    execFileSync("systemctl", ["--user", "enable", "--now", "pimon.service"], { stdio: "pipe" });
    // Re-applying updated unit settings (e.g. port/host) needs a restart if already running.
    try {
      execFileSync("systemctl", ["--user", "restart", "pimon.service"], { stdio: "pipe" });
    } catch {
      // Already started above.
    }
    return { rendered, registered: true, detail: `Enabled and started systemd user service ${rendered.path}` };
  } catch (error) {
    const msg = errorMessage(error);
    return {
      rendered,
      registered: false,
      detail: `Wrote ${rendered.path}, but automatic registration failed (${msg}). Run manually:\n  ${rendered.installHint}`,
    };
  }
}

/** Unregisters the OS service and removes its generated definition/launcher file. */
export function uninstallService(cfg: ServiceConfig): { removed: boolean; detail: string } {
  const rendered = renderService(cfg);
  const notes: string[] = [];
  try {
    if (rendered.kind === "windows-task") {
      execFileSync("schtasks", ["/Delete", "/TN", "PimonDaemon", "/F"], { stdio: "pipe", windowsHide: true });
      notes.push(`Deleted Scheduled Task "PimonDaemon"`);
    } else if (rendered.kind === "launchd") {
      const uid = typeof process.getuid === "function" ? process.getuid() : 0;
      execFileSync("launchctl", ["bootout", `gui/${uid}`, rendered.path], { stdio: "pipe" });
      notes.push("Unloaded launchd agent");
    } else {
      execFileSync("systemctl", ["--user", "disable", "--now", "pimon.service"], { stdio: "pipe" });
      notes.push("Disabled systemd user service");
    }
  } catch {
    // May not be registered yet.
  }
  const existed = existsSync(rendered.path);
  if (existed) {
    rmSync(rendered.path, { force: true });
    notes.push(`Removed ${rendered.path}`);
  }
  return { removed: existed || notes.length > 0, detail: notes.join("; ") || "Service was not installed" };
}

/** Queries whether the OS service is installed and currently active (locale-independent on Windows). */
export function serviceStatus(cfg: ServiceConfig): { installed: boolean; active: boolean; detail: string; path: string } {
  const rendered = renderService(cfg);
  const installed = existsSync(rendered.path);
  if (rendered.kind === "windows-task") {
    try {
      const out = execFileSync("schtasks", ["/Query", "/TN", "PimonDaemon", "/FO", "LIST"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
      // `schtasks` localizes the Status text (e.g. "実行中" on Japanese Windows); query the enum state via PowerShell first.
      let active: boolean | undefined;
      try {
        const state = execFileSync(
          "powershell.exe",
          ["-NoProfile", "-NonInteractive", "-Command", "(Get-ScheduledTask -TaskName 'PimonDaemon' -ErrorAction Stop).State"],
          { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], windowsHide: true, timeout: 10_000 },
        ).trim();
        if (state) active = state === "Running";
      } catch {
        // Fall back to schtasks output matching.
      }
      if (active === undefined) active = /(?:^|\r?\n)[^:\r\n]+:\s*(?:Running|実行中)\s*(?:\r?\n|$)/i.test(out);
      return { installed: true, active, detail: out.trim(), path: rendered.path };
    } catch {
      return { installed, active: false, detail: installed ? "Launcher file exists, task not registered" : "Not installed", path: rendered.path };
    }
  }
  if (rendered.kind === "launchd") {
    try {
      const out = execFileSync("launchctl", ["list", "dev.pimon"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
      // `launchctl list <label>` exits 0 even when loaded-but-stopped; a live process reports a numeric PID.
      const active = /"PID"\s*=\s*\d+/.test(out);
      return { installed: true, active, detail: out.trim(), path: rendered.path };
    } catch {
      return { installed, active: false, detail: installed ? "Plist exists, not loaded" : "Not installed", path: rendered.path };
    }
  }
  try {
    const out = execFileSync("systemctl", ["--user", "is-active", "pimon.service"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
    return { installed, active: out === "active", detail: out, path: rendered.path };
  } catch {
    return { installed, active: false, detail: installed ? "Unit exists, inactive" : "Not installed", path: rendered.path };
  }
}

/**
 * One systemd value in double quotes (`%` doubled: systemd expands `%x` specifiers). WorkingDirectory
 * takes its path verbatim (no unquoting), so it only gets the `%` escape.
 */
export function quoteSystemd(value: string): string {
  assertNoControlChars(value, "systemd value");
  return `"${value.replace(/%/g, "%%").replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

/** Systemd `ExecStart` argument: also doubles `$` so paths containing `$` are not expanded as env vars. */
function quoteSystemdExec(value: string): string {
  return quoteSystemd(value).replace(/\$/g, () => "$$");
}
