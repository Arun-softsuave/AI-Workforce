/**
 * 3.8 (E2): the project's own rules – things the user said that hold for every ticket ("always …", "never …"). Found by
 * the retrospective (Claude) as PROPOSED rules; a rule reaches the briefs only after the user confirms it once (Teams /
 * dashboard). Stored as ~/.ai-workforce/projects/<id>/rules.json and rendered into rules.md for people to read.
 */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { paths } from "../core/paths.js";
import { v38On } from "../core/config.js";
import { fireShare } from "./shared/hook.js";
import { noteRead } from "./shared/gate.js";

export interface ProjectRule { id: string; rule: string; from: string; ticket?: string; state: "proposed" | "confirmed" | "rejected"; at: string; decidedAt?: string }

const jsonFile = (pid: string) => path.join(paths.projectDir(pid), "rules.json");
const mdFile = (pid: string) => path.join(paths.projectDir(pid), "rules.md");

/** 3.9.4 (B3): readers go through brain/shared/knowledge.ts (counted otherwise); the writers below use loadRules. */
export function readRules(pid: string): ProjectRule[] { noteRead("readRules"); return loadRules(pid); }
function loadRules(pid: string): ProjectRule[] { try { return JSON.parse(fs.readFileSync(jsonFile(pid), "utf8")); } catch { return []; } }
function save(pid: string, rules: ProjectRule[]): void {
  fs.mkdirSync(paths.projectDir(pid), { recursive: true });
  fs.writeFileSync(jsonFile(pid), JSON.stringify(rules, null, 2));
  const ok = rules.filter((r) => r.state === "confirmed");
  fs.writeFileSync(mdFile(pid), `# Project rules (${pid})\n\nConfirmed by you; every ticket's brief carries them.\n\n${ok.map((r) => `- ${r.rule}`).join("\n") || "(none yet)"}\n`);
}

const norm = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();

/** Propose a rule (a repeat of an existing one is ignored). Returns the rule. */
export function proposeRule(pid: string, r: { rule: string; from: string; ticket?: string }): ProjectRule {
  const rules = loadRules(pid);
  const have = rules.find((x) => norm(x.rule) === norm(r.rule));
  if (have) return have;
  const rec: ProjectRule = { id: `rule_${crypto.randomBytes(4).toString("hex")}`, rule: r.rule.trim().slice(0, 300), from: r.from.slice(0, 200), ticket: r.ticket, state: "proposed", at: new Date().toISOString() };
  save(pid, [...rules, rec]);
  return rec;
}

/** Confirm or reject a proposed rule (the user's decision). */
export function decideRule(pid: string, id: string, state: "confirmed" | "rejected"): ProjectRule | undefined {
  const rules = loadRules(pid);
  const r = rules.find((x) => x.id === id);
  if (!r) return undefined;
  const was = r.state;
  r.state = state; r.decidedAt = new Date().toISOString();
  save(pid, rules);
  // 3.9.3 (G1): only a CONFIRMED rule is project knowledge for the team; un-confirming it retires the shared note
  const rr = { ...r };
  if (state === "confirmed" && was !== "confirmed") fireShare(async () => (await import("./shared/project.js")).shareRule(pid, rr));
  if (state !== "confirmed" && was === "confirmed") fireShare(async () => (await import("./shared/project.js")).retireRule(pid, rr.rule));
  return r;
}

export function deleteRule(pid: string, id: string): boolean {
  const rules = loadRules(pid);
  const rest = rules.filter((x) => x.id !== id);
  if (rest.length === rules.length) return false;
  save(pid, rest);
  const gone = rules.find((x) => x.id === id);
  if (gone?.state === "confirmed") fireShare(async () => (await import("./shared/project.js")).retireRule(pid, gone.rule));
  return true;
}

/** The confirmed rules block for briefs ("" when none or switched off). */
export function projectRulesBlock(pid: string): string {
  if (!v38On("projectRules")) return "";
  noteRead("projectRulesBlock");
  const ok = loadRules(pid).filter((r) => r.state === "confirmed");
  return ok.length ? `## Project rules you gave (always follow)\n${ok.map((r) => `- ${r.rule}`).join("\n")}` : "";
}
