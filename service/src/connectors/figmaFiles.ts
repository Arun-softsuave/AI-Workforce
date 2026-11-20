/**
 * A project's Figma design files (project.figma.fileKeys). 21 Nov (C2): nothing ever set them, so a ticket without a
 * Figma link never found its design. They are set with `aiw project set <id> --figma <link|key>` (or on `project add`),
 * in Teams with "design file for <project> is <figma link>", and the onboarding asks for each frontend's file.
 */
import { audit } from "../core/db.js";
import { getProject, loadProjects, upsertProject, type ProjectConfig } from "../core/config.js";
import { figmaKeyFromText } from "./docs.js";

/** The file key of a Figma link (design / file / proto) or a bare key; undefined for anything else. */
export function figmaFileKey(input: string): string | undefined {
  const s = String(input ?? "").trim().replace(/^<|>$/g, "");
  return figmaKeyFromText(s) ?? (/^[A-Za-z0-9]{10,}$/.test(s) ? s : undefined);
}

/** Several links or keys (comma or space separated) as file keys, de-duplicated; the ones that are not Figma are returned too. */
export function figmaFileKeys(inputs: string[]): { keys: string[]; bad: string[] } {
  const keys: string[] = [], bad: string[] = [];
  for (const raw of inputs.flatMap((x) => String(x ?? "").split(/[\s,]+/)).filter(Boolean)) {
    const k = figmaFileKey(raw);
    if (!k) bad.push(raw);
    else if (!keys.includes(k)) keys.push(k);
  }
  return { keys, bad };
}

/** Add design files to a project (kept, de-duplicated, several allowed). */
export function addProjectFigmaFiles(p: ProjectConfig, inputs: string[]): { project: ProjectConfig; added: string[]; bad: string[] } {
  const { keys, bad } = figmaFileKeys(inputs);
  const have = p.figma?.fileKeys ?? [];
  const added = keys.filter((k) => !have.includes(k));
  const project: ProjectConfig = { ...p, figma: { ...(p.figma ?? {}), fileKeys: [...have, ...added] } };
  if (added.length) { upsertProject(project); audit("user", "project.figma", p.id, { added }); }
  return { project, added, bad };
}

/**
 * "design file for web-app is https://www.figma.com/design/…" – a project id, or a group whose frontend repositories
 * get the file. Returns the confirmation to echo.
 */
export async function designFileReply(projectRef: string, link: string, who: string): Promise<string> {
  const key = figmaFileKey(link);
  if (!key) return `That doesn't look like a Figma link – paste the file's link (https://www.figma.com/design/…).`;
  const ref = projectRef.trim().toLowerCase();
  const exact = getProject(projectRef) ?? loadProjects().find((p) => p.id.toLowerCase() === ref);
  let targets = exact ? [exact] : loadProjects().filter((p) => (p.group ?? "").toLowerCase() === ref);
  if (targets.length > 1) {
    const { isFrontendProject } = await import("../engine/steps.js");
    const front = targets.filter((p) => isFrontendProject(p));
    if (front.length) targets = front;
  }
  if (!targets.length) return `I have no project "${projectRef}". Projects: ${loadProjects().map((p) => p.id).join(", ") || "none"}.`;
  const done = targets.map((p) => ({ id: p.id, ...addProjectFigmaFiles(p, [key]) }));
  audit(`user:${who}`, "project.figma.teams", targets[0].id, { key });
  const fresh = done.filter((d) => d.added.length).map((d) => d.id);
  return fresh.length
    ? `🎨 Design file set for ${fresh.join(", ")} (${key}). New tickets look for their frame there; the design check compares the app with it.`
    : `🎨 ${done.map((d) => d.id).join(", ")} already use that design file (${key}).`;
}
