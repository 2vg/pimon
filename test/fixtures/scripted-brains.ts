// Scripted models for daemon process tests (loaded by the daemon via PIMON_BRAINS): `faux/lead` and
// `faux/worker` both just answer "ok"; `faux/mcp` calls the declared MCP tool `mcp__demo__ping`.
import { type Brain, call, say } from "../../host/scripted-models.ts";

export const brains: Record<string, Brain> = {
  lead: () => say("ok"),
  worker: () => say("ok"),
  mcp: (view) => (view.last.role === "user" ? call("mcp__demo__ping", {}) : say(`done:${view.last.isError ? "error:" : ""}${view.last.text}`)),
};
