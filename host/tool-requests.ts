// Pi tool calls as permission requests for `agent.permission.before`, in the common shape coding
// agents use (name, detail.type, input path keys), so a plugin's guard can classify them.
import { constants, createReadStream, lstatSync, readlinkSync, realpathSync } from "node:fs";
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import nodePath from "node:path";
import {
  createEditToolDefinition,
  createReadToolDefinition,
  createWriteToolDefinition,
  detectSupportedImageMimeTypeFromFile,
} from "@earendil-works/pi-coding-agent";
import { z } from "zod";

export type Json = Record<string, unknown>;

/** The built-in tool an agent uses to ask the person questions (a `kind: "question"` request). */
export const ASK_USER_TOOL = "ask_user";

/** `ask_user`'s input: 1-4 questions, each with a unique `header` that keys its answer. */
export const AskUserInput = z.object({
  questions: z
    .array(
      z.object({
        /** The full question. */
        question: z.string().min(1).max(2_000).describe("The full question to ask the user."),
        /** A short label for the question; the answer is keyed by it (one line, no `=`). */
        header: z
          .string()
          .trim()
          .min(1)
          .max(40)
          .regex(/^[^=\r\n]*$/, "A header is one line without =")
          .describe("A short unique label (max 40 chars, one line, no '='); the answer is keyed by it."),
        /** Choices to offer; none for a free-text question. */
        options: z
          .array(
            z.object({
              label: z.string().min(1).max(200).describe("The choice as shown to the user."),
              description: z.string().max(1_000).optional().describe("What picking this choice means."),
            }),
          )
          .max(8)
          .default([])
          .describe("Choices to offer (max 8); omit for a free-text question."),
        /** Several options may be picked. */
        multiSelect: z.boolean().default(false).describe("Whether several options may be picked."),
        /** The person may answer with their own text instead of an option. */
        allowOther: z.boolean().default(true).describe("Whether the user may type their own answer instead of an option."),
      }),
    )
    .min(1)
    .max(4)
    .refine((questions) => new Set(questions.map((q) => q.header)).size === questions.length, {
      message: "Each question needs a unique header",
    })
    .describe("1-4 questions to ask the user, each with a unique header."),
});

/** A tool call waiting for the person's answer (`AgentApi.answerPermission`). */
export interface PermissionRequest {
  /** `perm-<n>`; answer with this id. */
  id: string;
  /** Always `pi`. */
  provider: string;
  /** Display name of the tool, e.g. `Bash`, `Edit`; `ask_user` for a question. */
  name: string;
  /**
   * `tool`: allow or deny the call. `question`: the agent asks the person (`input.questions`, each
   * with `question`, `header`, `options`, `multiSelect`, `allowOther`); allow with
   * `updatedInput: { answers: { [header]: string } }`, or deny to dismiss it.
   */
  kind: "tool" | "question";
  /** One line for a prompt, e.g. `Bash: npm test`; a question's first line (at most 160 characters). */
  title: string;
  /** The tool's arguments, normalized (e.g. `{ command }`, `{ file_path }`, `{ questions }`). */
  input: Json;
  /** A typed summary for UIs: `{ type: "shell" | "read" | "edit" | ..., ... }`. */
  detail: Json;
  /** Extra answer buttons; empty for plain allow/deny. */
  actions: Array<{ id: string; label: string; behavior: "allow" | "deny" }>;
  /** `source: "plugin"` on a plugin tool's call (`detail.type` is then `"unknown"`). */
  metadata?: Json;
}

/** Pi's built-in tools that only read (ungated unless an agent's reads are gated). */
export const READ_ONLY_BUILTINS: ReadonlySet<string> = new Set(["read", "grep", "find", "ls"]);

function str(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

/** Longest question `title` (UTF-16 code units). */
const MAX_TITLE_CHARS = 160;

/** The first line of a text, trimmed and cut to `MAX_TITLE_CHARS` with `...`. */
function oneLine(text: string): string {
  const line = text.trim().split(/\r\n|\r|\n/)[0]!.trim();
  if (line.length <= MAX_TITLE_CHARS) return line;
  return `${line.slice(0, MAX_TITLE_CHARS - 3).replace(/[\uD800-\uDBFF]$/, "")}...`;
}

/** The permission request for one Pi tool call. */
export function permissionRequestOf(id: string, toolName: string, input: Json): PermissionRequest {
  const path = str(input.path) ?? str(input.file_path);
  const base = { id, provider: "pi", kind: "tool" as const, actions: [] };
  switch (toolName) {
    case "bash":
    case "powershell": {
      const command = str(input.command) ?? "";
      const name = toolName === "powershell" ? "PowerShell" : "Bash";
      return {
        ...base,
        name,
        title: `${name}: ${command}`,
        input: { command },
        detail: { type: "shell", command },
      };
    }
    case "read":
      return {
        ...base,
        name: "Read",
        title: `Read ${path ?? ""}`,
        input: { file_path: path ?? "" },
        detail: { type: "read", filePath: path ?? "" },
      };
    case "ls":
      return {
        ...base,
        name: "LS",
        title: `LS ${path ?? "."}`,
        input: { path: path ?? "." },
        detail: { type: "read", filePath: path ?? "." },
      };
    case "edit":
      return {
        ...base,
        name: "Edit",
        title: `Edit ${path ?? ""}`,
        input: { file_path: path ?? "" },
        detail: { type: "edit", filePath: path ?? "" },
      };
    case "write":
      return {
        ...base,
        name: "Write",
        title: `Write ${path ?? ""}`,
        input: { file_path: path ?? "" },
        detail: { type: "write", filePath: path ?? "" },
      };
    case "grep":
    case "find": {
      const query = str(input.pattern) ?? "";
      return {
        ...base,
        name: toolName === "grep" ? "Grep" : "Glob",
        title: `${toolName}: ${query}`,
        input: { pattern: query, ...(path ? { path } : {}) },
        detail: { type: "search", query, toolName },
      };
    }
    case ASK_USER_TOOL: {
      // Malformed input (the timeline sees calls before validation) falls through to the generic shape.
      const parsed = AskUserInput.safeParse(input);
      if (!parsed.success) break;
      const { questions } = parsed.data;
      return {
        ...base,
        kind: "question",
        name: ASK_USER_TOOL,
        title: oneLine(questions[0]!.question),
        input: { questions },
        detail: { type: "unknown" },
      };
    }
  }
  return {
    ...base,
    name: toolName,
    title: toolName,
    input,
    detail: { type: "unknown" },
  };
}

/** Longest answer kept per question (UTF-16 code units). */
const MAX_ANSWER_CHARS = 10_000;

const isPlainObject = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * The answers in a question request's `updatedInput`: only its questions' headers with string
 * values, each clipped without splitting a surrogate pair; null when none is left.
 */
export function questionAnswers(request: PermissionRequest, updatedInput: unknown): Record<string, string> | null {
  if (!isPlainObject(updatedInput) || !isPlainObject(updatedInput.answers)) return null;
  const given = updatedInput.answers;
  const answers: Record<string, string> = {};
  for (const { header } of (request.input.questions ?? []) as Array<{ header: string }>) {
    const value = Object.hasOwn(given, header) ? given[header] : undefined;
    if (typeof value !== "string") continue;
    let clipped = value.slice(0, MAX_ANSWER_CHARS);
    if (clipped.length < value.length && /[\uD800-\uDBFF]$/.test(clipped)) clipped = clipped.slice(0, -1);
    // defineProperty: a `__proto__` header stays an own key instead of setting the prototype.
    Object.defineProperty(answers, header, { value: clipped, enumerable: true, writable: true, configurable: true });
  }
  return Object.keys(answers).length > 0 ? answers : null;
}

/** What `ask_user` tells the model: each question's header and the person's answer. */
export function formatAnswers(questions: Array<{ header: string; question: string }>, answers: Record<string, string>): string {
  const lines = questions.map(({ header, question }) =>
    Object.hasOwn(answers, header) ? `${header} (${question}): ${answers[header]}` : `${header} (${question}): (no answer)`,
  );
  return `The user answered:\n${lines.join("\n")}`;
}

/** The running-tool item on an agent's timeline (activity lines read it). */
export function timelineToolItem(toolName: string, input: Json): Json {
  const request = permissionRequestOf("timeline", toolName, input);
  return { type: "tool_call", status: "running", name: request.name, detail: request.detail };
}

/** Input keys that name a file or directory, in Pi's tools and in tools like them. */
const PATH_KEYS = ["path", "file_path", "filePath", "paths", "directory", "dir", "cwd"];
/** Tools that search the cwd when they name no path. */
const CWD_DEFAULT_TOOLS: ReadonlySet<string> = new Set(["grep", "find", "ls"]);

/** The raw paths a tool call names. */
export function toolPaths(toolName: string, input: Json): string[] {
  const found: string[] = [];
  for (const key of PATH_KEYS) {
    const value = input[key];
    if (typeof value === "string") found.push(value);
    else if (Array.isArray(value)) found.push(...value.filter((v): v is string => typeof v === "string"));
  }
  if (found.length === 0 && CWD_DEFAULT_TOOLS.has(toolName)) found.push(".");
  return found;
}

// Pi's own path resolution (`core/tools/path-utils.js`, not exported from the package root), so the
// guard resolves a tool path exactly as the tool will: `@`, `~`, `file://`, Unicode spaces, Git Bash /
// WSL drive paths on Windows, and the read tool's macOS fallbacks (NFD, curly quote, AM/PM). A
// separate copy of those rules would drift. Fails closed: the host does not load without it.
const piPaths = (await import(
  new URL("./core/tools/path-utils.js", import.meta.resolve("@earendil-works/pi-coding-agent")).href
)) as { resolveToCwd(path: string, cwd: string): string; resolveReadPath(path: string, cwd: string): string };

/** A tool path as Pi's tool resolves it (the read tool also tries its macOS filename variants). */
export function resolveToolPath(raw: string, cwd: string, toolName = ""): string {
  return toolName === "read" ? piPaths.resolveReadPath(raw, cwd) : piPaths.resolveToCwd(raw, cwd);
}

/** How many symlinks one path may pass through (Linux's MAXSYMLINKS). */
const MAX_LINKS = 40;

/**
 * The real location of an absolute path, through symlinks, also when it does not exist yet (the
 * nearest existing ancestor is resolved) and when it is a dangling symlink (its target is).
 */
export function realLocation(target: string, links = 0): string {
  try {
    return realpathSync.native(target);
  } catch {
    // Missing, or a dangling link.
  }
  let link: string | null = null;
  try {
    if (lstatSync(target).isSymbolicLink()) link = readlinkSync(target);
  } catch {
    // Missing.
  }
  if (link !== null) {
    // A link loop: refuse to say where it goes rather than guess.
    if (links >= MAX_LINKS) throw new Error(`Too many symbolic links: ${target}`);
    return realLocation(nodePath.resolve(nodePath.dirname(target), link), links + 1);
  }
  const parent = nodePath.dirname(target);
  if (parent === target) return target;
  // Climbing to the parent is not a link hop: any number of missing segments is fine.
  return nodePath.join(realLocation(parent, links), nodePath.basename(target));
}

/** `\\?\C:\x`, `\\.\C:\x`, `\\?\Global\C:\x` and `\\?\UNC\server\share` name the same files as `C:\x` and `\\server\share`. */
function stripWin32Namespace(value: string): string {
  const unc = /^[\\/]{2}[?.][\\/](?:Global[\\/])?UNC[\\/]/i.exec(value);
  if (unc) return `\\\\${value.slice(unc[0].length)}`;
  return value.replace(/^[\\/]{2}[?.][\\/](?:Global[\\/])?/i, "");
}

/**
 * `target` is `dir` or inside it (both absolute). Case-insensitive where file systems usually are;
 * on macOS also Unicode-normalization-insensitive (APFS and HFS+ are).
 */
export function isInside(target: string, dir: string, platform: NodeJS.Platform = process.platform): boolean {
  const p = platform === "win32" ? nodePath.win32 : nodePath.posix;
  const fold = (value: string) => {
    if (platform === "win32") return p.resolve(stripWin32Namespace(value)).toLowerCase();
    return platform === "darwin" ? p.resolve(value).normalize("NFC").toLowerCase() : p.resolve(value);
  };
  const relative = p.relative(fold(dir), fold(target));
  if (relative === "") return true;
  // Another drive or UNC share comes back absolute.
  return !(relative === ".." || relative.startsWith(`..${p.sep}`) || p.isAbsolute(relative));
}

/** Tools that read everything below their path. */
const RECURSIVE_TOOLS: ReadonlySet<string> = new Set(["grep", "find"]);

/**
 * Whether an absolute path a tool is about to use is in one of `protectedDirs` (through symlinks)
 * and not inside one of `allowedDirs`, or, for a recursive search, would descend into one of them.
 */
export function deniedLocation(
  target: string,
  protectedDirs: string[],
  allowedDirs: string[] = [],
  recursive = false,
): boolean {
  if (protectedDirs.length === 0) return false;
  let denied: string[];
  let location: string;
  try {
    denied = protectedDirs.map((dir) => realLocation(nodePath.resolve(dir)));
    location = realLocation(target);
  } catch {
    return true; // A symlink loop: where it leads is unknown (fail closed).
  }
  const allowed: string[] = [];
  for (const dir of allowedDirs) {
    try {
      allowed.push(realLocation(nodePath.resolve(dir)));
    } catch {
      // Unresolvable exception dir is ignored rather than opening a bypass or crashing.
    }
  }
  if (denied.some((dir) => isInside(location, dir)) && !allowed.some((dir) => isInside(location, dir))) return true;
  return recursive && denied.some((dir) => isInside(dir, location));
}

/**
 * The first path of a tool call that lands in one of `protectedDirs` (through `..`, `~` or symlinks),
 * unless it is inside one of `allowedDirs`, or that a recursive search would descend into one of
 * them from above; null when there is none. `cwd` is the one the tool resolves against.
 */
export function protectedTarget(
  toolName: string,
  input: Json,
  cwd: string,
  protectedDirs: string[],
  allowedDirs: string[] = [],
): string | null {
  if (protectedDirs.length === 0) return null;
  const recursive = RECURSIVE_TOOLS.has(toolName);
  for (const raw of toolPaths(toolName, input)) {
    let target: string;
    try {
      target = resolveToolPath(raw, cwd, toolName);
    } catch {
      return raw; // Pi could not resolve it either (a malformed file:// URL); refuse rather than guess.
    }
    if (deniedLocation(target, protectedDirs, allowedDirs, recursive)) return raw;
  }
  return null;
}

/**
 * Pi's read, write and edit tools with every file operation checked on the final absolute path,
 * right before the I/O: the second line of defence behind `protectedTarget` in `tool_call`.
 * (grep / find / ls are not wrapped: they are not among Pi's default tools, and their search runs in
 * ripgrep / fd, past any operation hook; `protectedTarget` covers them.)
 */
export function guardedFileTools(
  cwd: string,
  protectedDirs: string[],
  allowedDirs: string[] = [],
  read: { autoResizeImages?: boolean } = {},
) {
  const check = (target: string) => {
    if (deniedLocation(target, protectedDirs, allowedDirs)) {
      throw new Error(`Access denied: ${target} is inside the daemon's own data directory.`);
    }
    return target;
  };
  return [
    createReadToolDefinition(cwd, {
      ...read,
      operations: {
        readFile: async (p) => readFile(check(p)),
        access: async (p) => access(check(p), constants.R_OK),
        detectImageMimeType: async (p) => detectSupportedImageMimeTypeFromFile(check(p)),
        createReadStream: (p, { signal }) => createReadStream(check(p), { signal }),
      },
    }),
    createWriteToolDefinition(cwd, {
      operations: {
        writeFile: async (p, content) => writeFile(check(p), content, "utf-8"),
        mkdir: async (dir) => {
          await mkdir(check(dir), { recursive: true });
        },
      },
    }),
    createEditToolDefinition(cwd, {
      operations: {
        readFile: async (p) => readFile(check(p)),
        writeFile: async (p, content) => writeFile(check(p), content, "utf-8"),
        access: async (p) => access(check(p), constants.R_OK | constants.W_OK),
      },
    }),
  ];
}
