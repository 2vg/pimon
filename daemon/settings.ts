// `$PIMON_HOME/settings.json`: the core keys are checked at start; keys Core does not know (a
// plugin's or the person's own) pass through untouched. `plugins` and `peers` entries are checked
// where they load (plugin-loader.ts, peers.ts).
import { existsSync, readFileSync } from "node:fs";
import { z } from "zod";
import { SYSTEM_PROMPT_BASES } from "../sdk/plugin.ts";
import { THINKING_LEVELS } from "../shared/constants.ts";
import { errorMessage } from "../shared/errors.ts";
import { stripBom } from "../shared/fs.ts";

export { THINKING_LEVELS };
export const ThinkingLevelSchema = z.enum(THINKING_LEVELS);

const msSetting = z.number().int().min(0);
const record = z.record(z.string(), z.unknown());

/** One entry of `profiles`: every profile whose `match` fits an agent applies, in order. */
export const ProfileSchema = z
  .object({
    /** Which agents it applies to; omitted: all. */
    match: z
      .object({
        /** Glob on the agent's model ref, e.g. `anthropic/*`. */
        model: z.string().optional(),
        /** Partial match on the agent's metadata. */
        metadata: record.optional(),
      })
      .optional(),
    /** Pi settings merged over the top-level `pi` for these agents. */
    pi: record.optional(),
    /** Send reads (read / grep / find / ls) to `agent.permission.before` too; the last matching profile that sets it wins. */
    gateReads: z.boolean().optional(),
  })
  .passthrough();

export const SettingsSchema = z
  .object({
    /** Admin API bind address. Default `127.0.0.1`; `PIMON_HOST` overrides. */
    host: z.string().trim().min(1).optional(),
    /** Admin API port. Default `18720`; `PIMON_PORT` overrides. */
    port: z.number().int().min(1).max(65535).optional(),
    /** Binding `host` to anything but loopback needs this (or PIMON_ALLOW_REMOTE=1 / `--allow-remote`). */
    allowRemote: z.boolean().optional(),
    /** This daemon's name to peers. Default: the hostname. */
    nodeName: z.string().optional(),
    // Checked by daemon.ts's parseWebhookPort (numbers or digit strings; unset/null/false/""/0 mean off).
    /** Port of a separate listener serving only `/hook/*`: `1..65535` (number or digit string); `0`/unset: disabled. */
    webhookPort: z.unknown().optional(),
    /** Bind address of the webhook listener. Default `127.0.0.1`. */
    webhookHost: z.string().trim().min(1).optional(),
    /** Default thinking level for agents; `PIMON_THINKING` overrides. */
    thinkingLevel: ThinkingLevelSchema.optional(),
    /** Text of the `minimal` prompt base (default: pimon's short prompt). `"pi"`: legacy alias for `defaultSystemPromptBase: "pi"`. */
    defaultSystemPrompt: z.string().optional(),
    /** Prompt base for agents that don't set `systemPromptBase`. Default `minimal`. */
    defaultSystemPromptBase: z.enum(SYSTEM_PROMPT_BASES).optional(),
    /** Pi settings for every agent, e.g. `{ "compaction": { "enabled": true } }`. */
    pi: record.optional(),
    /** Per-agent overrides chosen by model and metadata. */
    profiles: z.array(ProfileSchema).optional(),
    /** Close a session idle this long; it reopens on the next send. Default 30 min; `0`: never. */
    idleCloseMs: msSetting.optional(),
    /** Fail-fast cap on non-archived delegated agents. Unset: no cap. */
    maxActiveChildren: z.number().int().min(0).optional(),
    /** Turns running at once; a turn waiting on approval frees its slot. Unset: no cap. */
    maxRunningTurns: z.number().int().min(0).optional(),
    /** A turn the daemon died in: `fail` (default) ends it, `resume` asks the agent to pick up. */
    onInterrupted: z.enum(["fail", "resume"]).optional(),
    /** Archived agents kept on disk. Default 500; `0`: no cap. */
    maxArchivedAgents: z.number().int().min(0).optional(),
    /** Archived agents older than this are dropped. Default 30 days; `0`: kept forever. */
    archivedRetentionMs: msSetting.optional(),
    /** Deny a permission request unanswered this long. Default `0`: wait forever. */
    permissionTimeoutMs: msSetting.optional(),
    /** Plugins to load (paths relative to `$PIMON_HOME`, or package names); checked by the plugin loader. */
    plugins: z.array(z.unknown()).optional(),
    /** Peer daemons; checked where peers load. */
    peers: z.array(z.unknown()).optional(),
  })
  .passthrough();

export type Settings = z.infer<typeof SettingsSchema>;

/** The parsed, checked settings file (`{}` when absent); errors name the file and every bad key. */
export function readSettings(file: string): Settings {
  if (!existsSync(file)) return {};
  let raw: unknown;
  try {
    raw = JSON.parse(stripBom(readFileSync(file, "utf8")));
  } catch (error) {
    throw new Error(`${file} is not valid JSON: ${errorMessage(error)}`);
  }
  const parsed = SettingsSchema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`).join("; ");
    throw new Error(`Invalid ${file}: ${issues}`);
  }
  return parsed.data;
}

/** `PIMON_THINKING`: one of the Pi thinking levels, or a clear error. */
export function parseThinkingLevel(value: string, what: string): z.infer<typeof ThinkingLevelSchema> {
  const parsed = ThinkingLevelSchema.safeParse(value.trim());
  if (!parsed.success) throw new Error(`Invalid ${what} ${JSON.stringify(value)}: expected one of ${THINKING_LEVELS.join(", ")}`);
  return parsed.data;
}
