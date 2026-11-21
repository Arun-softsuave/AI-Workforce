/**
 * Screen widths for every browser run (1.3 F0): desktop, tablet and phone – one constant, used by the screenshotter's
 * prompt, the design check and the live checks. A project can override them (project.screenshots.viewports); the
 * repository's own breakpoints (tailwind screens, CSS @media widths) are read so a check can tell "missing below xl".
 *
 * The probes in the capture helper (screenshots.ts SETTLE_HELPER) log two kinds of lines that parseProbeLines() reads:
 *   OVERFLOW <view> <selector>   the page scrolls sideways, or a cell's content is clipped (scrollWidth > clientWidth)
 *   CONTROLS <view> <json>       the accessible names of the visible buttons, links-as-buttons and inputs
 */
import fs from "node:fs";
import path from "node:path";

export type ViewName = "desktop" | "tablet" | "phone";
export interface Viewport { width: number; height: number }

export const VIEWPORTS: Readonly<Record<ViewName, Viewport>> = Object.freeze({
  desktop: { width: 1440, height: 900 },
  tablet: { width: 820, height: 1180 },
  phone: { width: 390, height: 844 },
});
export const VIEW_NAMES: readonly ViewName[] = ["desktop", "tablet", "phone"];

/** Old names still on disk and in saved data ("mobile" pictures) → the view they are. */
export function viewOf(name: string | undefined): ViewName | undefined {
  const n = String(name ?? "").toLowerCase();
  if (n === "mobile" || n === "phone") return "phone";
  if (n === "tablet" || n === "ipad") return "tablet";
  if (n === "desktop") return "desktop";
  return undefined;
}

export interface Breakpoint { name: string; px: number; source: string }

const toPx = (v: string): number | undefined => {
  const m = /^\s*(\d+(?:\.\d+)?)\s*(px|rem|em)?\s*$/.exec(v);
  if (!m) return undefined;
  const n = Number(m[1]);
  return m[2] === "rem" || m[2] === "em" ? Math.round(n * 16) : Math.round(n);
};

/** Tailwind's default screens (used when the repository uses tailwind without its own screens). */
const TAILWIND_DEFAULT: Breakpoint[] = [["sm", 640], ["md", 768], ["lg", 1024], ["xl", 1280], ["2xl", 1536]].map(([name, px]) => ({ name: String(name), px: Number(px), source: "tailwind default" }));

/**
 * The breakpoints a frontend uses, from its own files: tailwind.config screens (or tailwind's defaults when tailwind is
 * a dependency), tailwind v4 `--breakpoint-*` theme variables, and the min/max-width of CSS @media rules. Sorted.
 */
export function breakpointsOf(dir: string): Breakpoint[] {
  const out: Breakpoint[] = [];
  let tailwind = false;
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
    tailwind = !!({ ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) }).tailwindcss;
  } catch { /* not a node project */ }
  for (const f of ["tailwind.config.ts", "tailwind.config.js", "tailwind.config.cjs", "tailwind.config.mjs"]) {
    let text = "";
    try { text = fs.readFileSync(path.join(dir, f), "utf8"); } catch { continue; }
    tailwind = true;
    const screens = /screens\s*:\s*\{([^}]*)\}/.exec(text);
    if (screens) for (const m of screens[1].matchAll(/["']?([\w-]+)["']?\s*:\s*["'`](\d+(?:\.\d+)?(?:px|rem|em)?)["'`]/g)) {
      const px = toPx(m[2]);
      if (px) out.push({ name: m[1], px, source: f });
    }
  }
  // CSS: tailwind v4 theme variables and @media widths (a few folders deep, small files only)
  const css: string[] = [];
  const walk = (d: string, depth: number) => {
    if (depth > 4 || css.length > 200) return;
    let ents: fs.Dirent[] = [];
    try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      if (e.isDirectory()) { if (!/^(node_modules|\.|dist|build|out|coverage)/.test(e.name)) walk(path.join(d, e.name), depth + 1); }
      else if (/\.(css|scss|sass|less)$/.test(e.name)) css.push(path.join(d, e.name));
    }
  };
  walk(dir, 0);
  const media = new Map<number, string>();
  for (const f of css) {
    let text = "";
    try { if (fs.statSync(f).size > 300_000) continue; text = fs.readFileSync(f, "utf8"); } catch { continue; }
    const rel = path.relative(dir, f).replace(/\\/g, "/");
    for (const m of text.matchAll(/--breakpoint-([\w-]+)\s*:\s*([\d.]+(?:px|rem|em)?)/g)) { const px = toPx(m[2]); if (px) out.push({ name: m[1], px, source: rel }); }
    for (const m of text.matchAll(/@media[^{]*\((?:min|max)-width\s*:\s*([\d.]+(?:px|rem|em))\s*\)/g)) { const px = toPx(m[1]); if (px && !media.has(px)) media.set(px, rel); }
    if (/@import\s+["']tailwindcss["']|@tailwind\s/.test(text)) tailwind = true;
  }
  for (const [px, source] of media) if (!out.some((b) => b.px === px)) out.push({ name: `${px}px`, px, source });
  if (tailwind && !out.some((b) => /tailwind/.test(b.source) || b.source.startsWith("tailwind.config"))) {
    for (const b of TAILWIND_DEFAULT) if (!out.some((x) => x.name === b.name)) out.push(b);
  }
  const seen = new Set<string>();
  return out.filter((b) => (seen.has(b.name) ? false : (seen.add(b.name), true))).sort((a, b) => a.px - b.px);
}

/**
 * The widths to check for one frontend: the defaults, a project override, and the desktop width raised to the
 * repository's largest breakpoint when that is wider (so "desktop" really is the widest layout).
 */
export function viewportsFor(dir: string | undefined, override?: Partial<Record<ViewName, Partial<Viewport>>>): { views: Record<ViewName, Viewport>; breakpoints: Breakpoint[] } {
  const views = { desktop: { ...VIEWPORTS.desktop }, tablet: { ...VIEWPORTS.tablet }, phone: { ...VIEWPORTS.phone } };
  for (const n of VIEW_NAMES) {
    const o = override?.[n];
    if (o?.width && o.width > 0) views[n].width = Math.round(o.width);
    if (o?.height && o.height > 0) views[n].height = Math.round(o.height);
  }
  const breakpoints = dir ? breakpointsOf(dir) : [];
  const widest = breakpoints.at(-1)?.px ?? 0;
  if (!override?.desktop?.width && widest > views.desktop.width && widest <= 2560) views.desktop.width = widest;
  return { views, breakpoints };
}

/** The breakpoint a width falls under ("below xl"): the smallest breakpoint wider than the width. */
export function belowBreakpoint(width: number, breakpoints: Breakpoint[]): Breakpoint | undefined {
  return breakpoints.find((b) => b.px > width);
}

// ------------------------------------------------------------------ the probes' log lines

export interface ProbeResult {
  /** per view: the selectors that scroll sideways or clip their content */
  overflow: Record<string, string[]>;
  /** per view: the accessible names of the controls */
  controls: Record<string, string[]>;
}

/** Read OVERFLOW / CONTROLS lines from a browser run's output (other lines are ignored; a view may be missing). */
export function parseProbeLines(output: string): ProbeResult {
  const res: ProbeResult = { overflow: {}, controls: {} };
  for (const raw of String(output ?? "").split(/\r?\n/)) {
    const l = raw.replace(/^.*?(?=\b(OVERFLOW|CONTROLS)\b)/, "").trim();
    let m = /^OVERFLOW\s+(\S+)(?:\s+(.+))?$/.exec(l);
    if (m) {
      // "OVERFLOW <view> <selector>", or "OVERFLOW <selector>" (no view named)
      const v = viewOf(m[1]) ?? (m[2] ? undefined : "any");
      const view = v ?? "any";
      const sel = (v && v !== "any" ? m[2] : m[2] ? `${m[1]} ${m[2]}` : m[1])?.trim();
      if (sel) { (res.overflow[view] ??= []); if (!res.overflow[view].includes(sel)) res.overflow[view].push(sel); }
      continue;
    }
    m = /^CONTROLS\s+(\S+)\s+(.+)$/.exec(l);
    if (m) {
      const view = viewOf(m[1]) ?? m[1];
      try {
        const names = JSON.parse(m[2]);
        if (Array.isArray(names)) res.controls[view] = [...new Set([...(res.controls[view] ?? []), ...names.map((x) => String(x).trim()).filter(Boolean)])];
      } catch { /* a cut-off line */ }
    }
  }
  return res;
}

/** Controls seen at the widest view that a narrower view does not have (by accessible name). */
export function missingControls(p: ProbeResult, from: ViewName = "desktop"): { view: string; missing: string[] }[] {
  const base = new Set(p.controls[from] ?? []);
  if (!base.size) return [];
  return Object.entries(p.controls).filter(([v]) => v !== from).map(([view, names]) => ({ view, missing: [...base].filter((n) => !names.includes(n)) })).filter((x) => x.missing.length);
}
