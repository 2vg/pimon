// Scripted models for daemon process tests (loaded by the daemon via PIMON_BRAINS): `faux/lead` and
// `faux/worker` both just answer "ok".
import { type Brain, say } from "../../host/scripted-models.ts";

export const brains: Record<string, Brain> = {
  lead: () => say("ok"),
  worker: () => say("ok"),
};
