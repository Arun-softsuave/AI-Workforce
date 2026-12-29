import crypto from "node:crypto";

/**
 * Questions with options, shown in Teams the way Claude Code shows choices:
 *
 *   ❓ **Question**
 *   The ticket says "limit the upload size" but gives no number.
 *
 *   1️⃣  10 MB   ⭐ recommended
 *
 *   2️⃣  25 MB
 *
 *   ↩️ Reply with a number, or write your own answer.
 *
 * Agents return { question, options[] } with the recommended option FIRST. Older agents (and tests) may still
 * return plain strings; those become questions without options.
 */
export interface Question {
  question: string;
  /** the option labels, the recommended one FIRST */
  options: string[];
  /** 3.10: a short title, why it is asked, and what each option leads to (same order as options) */
  title?: string; why?: string; effects?: string[];
  /** several options may be chosen */
  multi?: boolean;
  /** no option is recommended (the asker really has no preference) – no ⭐ */
  noPick?: boolean;
  /** only the user may answer: leaving out part of the ticket, accepting a failure or a gap, anything that affects other people */
  mustAsk?: boolean;
}

/** Choices for an approval. The number the user types maps to the action. */
export const APPROVAL_CHOICES: Record<string, string[]> = {
  implement_plan: ["Approve the plan and build it", "Change something (tell me what)", "Cancel this task"],
  create_pr: ["Raise the PR", "Change something (tell me what)", "Cancel this task"],
  confirm_requirements: ["Confirm and plan it", "Change something (tell me what)", "Cancel this request"],
  post_jira_comment: ["Post it to Jira", "Change something (tell me what)", "Cancel this task"],
  post_review: ["Post all the comments to the PR", "Change something (tell me what)", "Don't post – cancel this review"],
  push_fixes: ["Push the fixes and post the replies", "Change something (tell me what)", "Don't push – cancel"],
  create_issues: ["Create the issue drafts and post the QA report", "Change something (tell me what)", "Don't post anything"],
  // 21 Nov (C1): the ticket's work is already in the code – your three replies (the Teams fast path reads 1 / 2 / 3)
  confirm_existing: ["Close it – post the evidence on the Jira ticket and move it to Done", "Add tests only – prove the existing behaviour", "Build anyway – plan and build it as usual"],
  // 1.3 F2: criteria not proven / gaps the change admits – accept them (listed in the PR) or have them fixed
  accept_gaps: ["Accept the gaps – list them in the PR and go on", "Fix them (tell me what)", "Cancel this task"],
};
export const approvalChoices = (action: string) => APPROVAL_CHOICES[action] ?? ["Approve", "Change something (tell me what)", "Cancel this task"];

export const QUESTION_SCHEMA = {
  type: "array",
  items: {
    type: "object",
    properties: {
      question: { type: "string" },
      options: { type: "array", items: { type: "string" } },
    },
    required: ["question", "options"],
    additionalProperties: false,
  },
};

export function normaliseQuestions(raw: unknown, max = 4): Question[] {
  if (!Array.isArray(raw)) return [];
  const out: Question[] = [];
  for (const q of raw) {
    if (typeof q === "string" && q.trim()) out.push({ question: q.trim(), options: [] });
    else if (q && typeof q === "object" && typeof (q as any).question === "string" && (q as any).question.trim()) {
      out.push(normaliseOne(q as any));
    }
  }
  return out.slice(0, max);
}

const words = (x: unknown): string => (typeof x === "string" ? x.trim() : "");
/** 3.10: options as plain strings or { label, effect }; the option named (or numbered, 1-based) in `recommended` moves to the front. */
function normaliseOne(q: Record<string, any>): Question {
  const given: string[] | undefined = Array.isArray(q.effects) ? q.effects.map(words) : undefined;
  let opts = (Array.isArray(q.options) ? q.options : []).map((o: any, i: number) => ({
    label: words(typeof o === "string" ? o : o?.label ?? o?.text), effect: words(typeof o === "string" ? given?.[i] : o?.effect) || (given?.[i] ?? ""),
  })).filter((o: { label: string }) => o.label);
  const rec = q.recommended;
  const at = typeof rec === "number" ? rec - 1 : words(rec) ? opts.findIndex((o: { label: string }) => sameOption(o.label, words(rec))) : -1;
  if (at > 0 && at < opts.length) opts = [opts[at], ...opts.filter((_: unknown, i: number) => i !== at)];
  opts = opts.slice(0, 4);
  const out: Question = { question: words(q.question), options: opts.map((o: { label: string }) => o.label) };
  if (words(q.title)) out.title = words(q.title).slice(0, 80);
  if (words(q.why)) out.why = words(q.why);
  if (opts.some((o: { effect: string }) => o.effect)) out.effects = opts.map((o: { effect: string }) => o.effect);
  if (q.multi === true && opts.length > 1) out.multi = true;
  if (q.noPick === true) out.noPick = true;
  if (q.mustAsk === true) out.mustAsk = true;
  return out;
}
/** "Use X" / "Use X – because it is shorter" name the same option. */
export function sameOption(label: string, rec: string): boolean {
  const n = (x: string) => x.toLowerCase().replace(/\s+/g, " ").replace(/[.!]+$/, "").trim();
  const a = n(label), b = n(rec);
  if (!a || !b) return false;
  return a === b || (b.startsWith(a) && /^[\s–—:;,.(-]/.test(b.slice(a.length)));
}

export const questionTexts = (qs: unknown) => normaliseQuestions(qs, 10).map((q) => q.question);

/** "1️⃣" … "9️⃣", then "**10.**" – easy to see in a chat. */
export const optionNumber = (i: number) => (i < 9 ? `${i + 1}️⃣` : `**${i + 1}.**`);
/** "1️⃣" typed or pasted back by the user means "1". */
export const plainNumbers = (text: string) => text.replace(/(\d)️?⃣/g, "$1");

/** Options, one per block (a blank line between them gives a visible gap in Teams); the recommended one is marked. */
function optionBlocks(options: string[], effects?: string[], noPick?: boolean): string[] {
  return options.map((o, i) => {
    const drops = dropsOf(o);
    return `${optionNumber(i)}  ${optionText(o)}${i === 0 && options.length > 1 && !drops.length && !noPick ? "   ⭐ recommended" : ""}${effects?.[i] ? `\n   → ${effects[i]}` : ""}${drops.length ? `\n   ⚠ leaves out part of the ticket (${drops.join(", ")}) – only you can choose this` : ""}`;
  });
}

export function formatQuestions(qs: Question[]): string {
  if (!qs.length) return "";
  const blocks: string[] = [];
  qs.forEach((q, i) => {
    const head = qs.length > 1 ? `Question ${i + 1} of ${qs.length}` : "Question";
    blocks.push(`❓ **${q.title ? (qs.length > 1 ? `${head}: ${q.title}` : q.title) : head}**\n${q.question}${q.why ? `\n_Why I ask:_ ${q.why}` : ""}${q.multi ? "\n(You can choose more than one.)" : ""}`);
    blocks.push(...optionBlocks(q.options, q.effects, q.noPick));
  });
  const anyOptions = qs.some((q) => q.options.length);
  if (qs.length > 1) blocks.push(anyOptions ? `↩️ Reply with one number per question, in order (e.g. "${qs.map(() => 1).join(", ")}"), or write your own answers.` : "↩️ Reply with your answers.");
  else if (qs[0].multi) blocks.push("↩️ Reply with one or more numbers (e.g. \"1, 3\"), or write your own answer.");
  else blocks.push(anyOptions ? "↩️ Reply with a number, or write your own answer." : "↩️ Reply with your answer.");
  return blocks.join("\n\n");
}

/** Extra reply forms for some approvals (shown under the numbered choices). */
const CHOICE_HINTS: Record<string, string> = {
  post_review: "You can also reply:\n- post 1, 3 – post only those comments\n- drop 2 – remove comment 2\n- change 2: <new text> – rewrite comment 2",
  create_issues: "You can also reply:\n- create 1, 3 – only those issues (plus the report)\n- create all – every product bug\n- report only – the QA report, no issues",
  push_fixes: "Or tell me what to change, e.g. \"for comment 2 disagree – the field is required by the API\".",
};

export function formatChoices(action: string): string {
  return [
    "**What would you like to do?**",
    ...approvalChoices(action).map((c, i) => `${optionNumber(i)}  ${c}`),
    CHOICE_HINTS[action] ?? "",
    "↩️ Reply with a number, or just write what you want changed.",
  ].filter(Boolean).join("\n\n");
}

/**
 * Turn the user's reply into the answer text the agents see.
 *  - one question:  "2" -> option 2; "25 mb" -> that option; anything else -> their own words
 *  - several:       "1, 3" -> option 1 for Q1 and option 3 for Q2; anything else -> their own words for all
 * A number that matches no option is never guessed – the user is asked again.
 */
export function resolveReply(qs: Question[], reply: string): { ok: true; answer: string } | { ok: false; message: string } {
  const text = plainNumbers(reply).trim();
  if (!text) return { ok: false, message: "Please include your answer." };
  if (!qs.length) return { ok: true, answer: text };
  const pick = (q: Question, token: string): string | undefined => {
    const t = token.trim().replace(/[.)]$/, "");
    if (/^\d+$/.test(t)) { const n = Number(t); return n >= 1 && n <= q.options.length ? q.options[n - 1] : undefined; }
    return q.options.find((o) => o.toLowerCase() === t.toLowerCase() || o.toLowerCase().split(/\s[–-]\s/)[0] === t.toLowerCase());
  };
  const isNumberList = /^\d+(\s*[,;/ ]\s*\d+)*$/.test(text);
  /** 3.10: "1, 3" on a question that allows several choices */
  const pickMany = (q: Question, token: string): string | undefined => {
    if (!q.multi) return undefined;
    const nums = token.trim().split(/[\s,;/&+]+|\band\b/i).filter(Boolean);
    if (nums.length < 2 || !nums.every((n) => /^\d+$/.test(n))) return undefined;
    const labels = [...new Set(nums)].map((n) => q.options[Number(n) - 1]);
    return labels.every(Boolean) ? labels.join(" + ") : undefined;
  };
  if (qs.length === 1) {
    const q = qs[0];
    const chosen = pick(q, text) ?? pickMany(q, text);
    if (chosen) return { ok: true, answer: `${q.question} → ${chosen}` };
    if (isNumberList) return { ok: false, message: q.options.length ? `Please reply with a number from 1 to ${q.options.length}, or write your own answer.` : "Please write your answer in words." };
    return { ok: true, answer: `${q.question} → ${text}` };
  }
  const parts = text.split(/\s*[,;\n]\s*|\s+(?=\d+\s*$)/).filter(Boolean);
  if (isNumberList || parts.every((p) => /^\d+$/.test(p.trim()))) {
    const nums = text.split(/[^\d]+/).filter(Boolean);
    if (nums.length !== qs.length) return { ok: false, message: `There are ${qs.length} questions – reply with ${qs.length} numbers in order (e.g. "${qs.map(() => 1).join(", ")}"), or write your answers.` };
    const chosen = qs.map((q, i) => pick(q, nums[i]));
    const bad = chosen.findIndex((c) => !c);
    if (bad >= 0) return { ok: false, message: `Question ${bad + 1} has options 1 to ${qs[bad].options.length}. Please reply again.` };
    return { ok: true, answer: qs.map((q, i) => `${q.question} → ${chosen[i]}`).join("\n") };
  }
  const split = splitNumberedReply(text, qs.length);
  if (split) return { ok: true, answer: qs.map((q, i) => `${q.question} → ${pick(q, split[i]) ?? pickMany(q, split[i]) ?? split[i]}`).join("\n") };
  return { ok: true, answer: `${qs.map((q) => q.question).join(" / ")} → ${text}` };
}

/** 3.11: one question's answer from the dashboard form: the chosen option numbers (1-based), own words or a note, or "you decide". */
export interface FormAnswer { options?: number[]; text?: string; decide?: boolean }

/** Which questions a form showed: an answer to other questions than the ones waiting now is refused. */
export const questionsKey = (qs: Question[]): string =>
  crypto.createHash("sha256").update(JSON.stringify(qs.map((q) => [q.question, q.options]))).digest("hex").slice(0, 16);

/** The user's own words as one line that can never be read as an option's "[drops: …]" mark or as another "question → answer". */
const ownWords = (x: unknown) => String(x ?? "").replace(/\s*\n\s*/g, " · ").replace(/\s+/g, " ").replace(/→/g, "->").replace(/\[(\s*drops?\s*:)/gi, "($1").trim();

/** One form answer in words; undefined when it is empty. */
function formAnswer(q: Question, a: FormAnswer): { ok: true; answer: string } | { ok: false; message: string } | undefined {
  const nums = [...new Set((Array.isArray(a.options) ? a.options : []).map(Number))];
  const text = ownWords(a.text);
  if (nums.some((n) => !Number.isInteger(n) || n < 1 || n > q.options.length)) return { ok: false, message: `has ${q.options.length ? `options 1 to ${q.options.length}` : "no options – write your answer"}` };
  if (nums.length > 1 && !q.multi) return { ok: false, message: "takes one option" };
  const chosen = nums.sort((x, y) => x - y).map((n) => q.options[n - 1]).join(" + ");
  if (chosen) return { ok: true, answer: text ? `${chosen} – note: ${text}` : chosen };
  return text ? { ok: true, answer: text } : undefined;
}

/**
 * One answer per question (the dashboard's per-question boxes): each answer is an option number, an option's text or the
 * user's own words. An empty answer means "you decide" for that question (its recommended option, else the agent decides).
 */
export function resolveEach(qs: Question[], answers: (string | FormAnswer)[], fallback: string): { ok: true; answer: string; /** the questions left to the plugin */ decided?: string[] } | { ok: false; message: string } {
  if (!qs.length) return { ok: false, message: "There is no question to answer." };
  if (answers.length !== qs.length) return { ok: false, message: `There are ${qs.length} questions – please answer each one.` };
  const lines: string[] = [], decided: string[] = [];
  for (const [i, q] of qs.entries()) {
    const form = answers[i];
    if (form && typeof form === "object" && !form.decide) {
      const r = formAnswer(q, form);
      if (!r) return { ok: false, message: `Question ${i + 1} has no answer yet.` };
      if (!r.ok) return { ok: false, message: `Question ${i + 1} ${r.message}.` };
      lines.push(`${q.question} → ${r.answer}`); continue;
    }
    const raw = form && typeof form === "object" ? "" : plainNumbers(String(answers[i] ?? "")).trim();
    if (!raw) {
      // 3.7 (G-10): an empty box is "you decide" – never an option that drops part of the ticket
      const keep = q.options.find((o) => !dropsOf(o).length);
      if (!keep && q.options.length) return { ok: false, message: `Question ${i + 1}: every option leaves out part of the ticket – only you can choose; please pick one.` };
      decided.push(q.question); lines.push(`${q.question} → ${keep ?? fallback}`); continue;
    }
    const many = q.multi && /^\d+(\s*,\s*\d+)+$/.test(raw) ? raw.split(",").map((x) => q.options[Number(x.trim()) - 1]) : undefined;
    if (many?.every(Boolean)) { lines.push(`${q.question} → ${many.join(" + ")}`); continue; }
    const n = /^\d+$/.test(raw) ? Number(raw) : NaN;
    if (Number.isFinite(n)) {
      if (n < 1 || n > q.options.length) return { ok: false, message: `Question ${i + 1} has ${q.options.length ? `options 1 to ${q.options.length}` : "no options – write your answer"}.` };
      lines.push(`${q.question} → ${q.options[n - 1]}`);
    } else {
      lines.push(`${q.question} → ${q.options.find((o) => o.toLowerCase() === raw.toLowerCase()) ?? raw}`);
    }
  }
  return { ok: true, answer: lines.join("\n"), ...(decided.length ? { decided } : {}) };
}

/**
 * 3.7 (G-10): an option that leaves out part of the ticket says so – the lead writes "[drops: R3, R5]" (the ticket-map
 * rows it drops) into the option text. The row ids it names; [] for an option that keeps the whole ticket.
 */
export function dropsOf(option: string): string[] {
  const m = /\[\s*drops?\s*:\s*([^\]]*)\]/i.exec(String(option ?? ""));
  return m ? m[1].split(/[,;\s]+/).map((x) => x.trim()).filter(Boolean) : [];
}
/** The option text without its "[drops: …]" marker (what the user reads next to the ⚠ line). */
export const optionText = (option: string) => String(option ?? "").replace(/\s*\[\s*drops?\s*:[^\]]*\]\s*/i, " ").trim();

/**
 * "You decide": the plugin takes ITS OWN recommendation – the first option of every question (the one shown as
 * ⭐ recommended) – instead of sending the question back to an agent to think again (19 Nov: a click on "You decide"
 * started a new investigation that could end somewhere else than the outlined choice). A question without options
 * keeps `fallback` (the agent decides and says why). `picked` lists what was chosen, for the reply and the log.
 * 3.7 (G-10): with scopeGuard on, an option that drops part of the ticket is NEVER picked for the user: the first option
 * that keeps the whole ticket is taken instead, and a question whose every option drops something is `held` – only the
 * user can answer it.
 */
export function recommendedAnswer(qs: Question[], fallback: string, scopeGuard = true): { answer: string; picked: string[]; allChosen: boolean; held: Question[]; byQuestion: { question: string; answer: string }[] } {
  const picked: string[] = [];
  const held: Question[] = [];
  const byQuestion: { question: string; answer: string }[] = [];
  const parts: string[] = [];
  for (const q of qs) {
    const opt = scopeGuard ? q.options?.find((o) => !dropsOf(o).length) : q.options?.[0];
    if (opt) { picked.push(opt); byQuestion.push({ question: q.question, answer: opt }); parts.push(qs.length > 1 ? `${q.question} → ${opt}` : opt); continue; }
    if (q.options?.length) { held.push(q); continue; }                 // every option cuts scope – the user must choose
    byQuestion.push({ question: q.question, answer: fallback });
    parts.push(qs.length > 1 ? `${q.question} → ${fallback}` : fallback);
  }
  const answered = qs.length - held.length;
  const allChosen = answered > 0 && picked.length === answered;
  const answer = parts.join("\n") + (allChosen ? "\n(The user left this to you; this is the option you recommended.)" : "");
  return { answer, picked, allChosen, held, byQuestion };
}

/**
 * 3.7 (G-12): one free-text reply that answers several questions by number ("Question 1: …  Question 2: …", "Q1 …",
 * "1) …") is split per question. Undefined when the reply doesn't address every question by its number.
 */
export function splitNumberedReply(reply: string, n: number): string[] | undefined {
  if (n < 2) return undefined;
  const text = String(reply ?? "");
  const re = /(?:^|\s)(?:question\s*|q\s*)?(\d{1,2})\s*(?:[:.)\-–]|\s*\(|\s+of\s+\d+)/gi;
  const hits: { num: number; at: number; end: number }[] = [];
  for (let m = re.exec(text); m; m = re.exec(text)) {
    const num = Number(m[1]);
    if (num >= 1 && num <= n && !hits.some((h) => h.num === num)) hits.push({ num, at: m.index, end: m.index + m[0].length });
  }
  if (hits.length !== n) return undefined;
  hits.sort((a, b) => a.at - b.at);
  if (hits.some((h, i) => h.num !== i + 1)) return undefined;
  const out = hits.map((h, i) => text.slice(h.end, i + 1 < hits.length ? hits[i + 1].at : undefined).trim().replace(/^[^\w"(]+/, "").trim());
  return out.every(Boolean) ? out : undefined;
}
