import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { RuleFiles } from "./rule-files.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

it("ensures rules.json and manages per-owner agent rules cleanly", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "rule-files-"));
  dirs.push(dir);
  const files = new RuleFiles(dir);
  files.ensure();
  expect(JSON.parse(readFileSync(files.userFile, "utf8"))).toEqual({ rules: [] });
  files.addAgentRule("a", { id: "a.w", on: "agent/turn/completed", do: [{ type: "state.set", key: "k", value: 1 }] });
  expect(files.loadAll().map((rule) => rule.on)).toEqual(["agent/turn/completed"]);
  expect(files.removeAgentRulesOf("a")).toBe(1);
  expect(files.agentRules()).toEqual([]);
});

it("does not throw at startup on a broken rules.json; loading reports it", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "rule-files-"));
  dirs.push(dir);
  const files = new RuleFiles(dir);
  writeFileSync(files.userFile, "{ not json");
  expect(() => files.ensure()).not.toThrow();
  expect(readFileSync(files.userFile, "utf8")).toBe("{ not json");
  expect(() => files.loadAll()).toThrow();
});
