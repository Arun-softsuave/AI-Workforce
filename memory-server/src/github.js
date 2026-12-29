// GitHub sign-in for the memory server: the caller sends its own GitHub token (`Authorization: Bearer gh:<token>` or
// `X-GitHub-Token: <token>`); the server asks GitHub who it is (GET /user) and what it may do in a repository
// (GET /repos/{owner}/{repo} → permissions.pull / permissions.push). The token is used only in memory for those calls:
// never stored, never logged. Decisions are cached per (sha256(token), repo) for ~10 minutes. When GitHub cannot answer
// (rate limit, network, 5xx) the request is DENIED with a 503 – access is never granted on an error.
import { createHash } from "node:crypto";

export const GITHUB_CACHE_MS = 10 * 60 * 1000;

/** "owner/name" lowercase, or null when it is not a GitHub repository id. */
export function normRepo(s) {
  const m = /^([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))\/([A-Za-z0-9_.-]{1,100})$/.exec(String(s || "").trim());
  if (!m || m[2] === "." || m[2] === ".." || m[2].endsWith(".git")) return null;
  return `${m[1]}/${m[2]}`.toLowerCase();
}

/** Space / project folder id for a repository: "owner__name" (GitHub owners never contain "_", so the first "__" splits). */
export function repoSpaceId(repo) { const r = normRepo(repo); return r ? r.replace("/", "__") : null; }

/** The repository a repo-style space id names ("owner__name" → "owner/name"), or null. */
export function spaceRepo(space) {
  const i = String(space || "").indexOf("__");
  if (i < 1) return null;
  return normRepo(`${space.slice(0, i)}/${space.slice(i + 2)}`);
}

/** The GitHub token in a request, or null. Invite keys (aiwm_…) are not GitHub tokens. */
export function githubToken(headers) {
  const x = headers["x-github-token"];
  if (typeof x === "string" && x.trim()) return x.trim();
  const m = /^Bearer\s+gh:(\S+)$/i.exec(headers.authorization || "");
  return m ? m[1] : null;
}

export class GitHubError extends Error { constructor(status, msg) { super(msg); this.status = status; } }

export class GitHubAuth {
  /** @param {{api?: string, cacheMs?: number, fetch?: typeof fetch, timeoutMs?: number}} [o] */
  constructor(o = {}) {
    this.api = (o.api || process.env.GITHUB_API_URL || "https://api.github.com").replace(/\/+$/, "");
    this.cacheMs = o.cacheMs ?? GITHUB_CACHE_MS;
    this.fetch = o.fetch || fetch;
    this.timeoutMs = o.timeoutMs ?? 10_000;
    /** @type {Map<string, {v: any, exp: number}>} */ this.cache = new Map();
    this.calls = 0;
  }

  key(token) { return createHash("sha256").update(token).digest("hex"); }

  cached(k) { const c = this.cache.get(k); if (c && c.exp > Date.now()) return c; if (c) this.cache.delete(k); return null; }
  remember(k, v) {
    if (this.cache.size > 5000) for (const [kk, c] of this.cache) if (c.exp <= Date.now()) this.cache.delete(kk);
    this.cache.set(k, { v, exp: Date.now() + this.cacheMs });
    return v;
  }

  async get(token, path) {
    this.calls++;
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), this.timeoutMs);
    let r;
    try {
      r = await this.fetch(this.api + path, { signal: ctrl.signal, headers: {
        authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", "user-agent": "aiw-memory-server" } });
    } catch { throw new GitHubError(503, "GitHub could not be reached – try again shortly (access is not granted while GitHub cannot be checked)"); }
    finally { clearTimeout(t); }
    const limited = r.status === 429 || (r.status === 403 && (r.headers.get("x-ratelimit-remaining") === "0" || r.headers.get("retry-after")));
    if (limited) throw new GitHubError(503, "GitHub rate limit reached – try again later (access is not granted while GitHub cannot be checked)");
    if (r.status >= 500) throw new GitHubError(503, `GitHub answered ${r.status} – try again later`);
    const body = await r.json().catch(() => ({}));
    return { status: r.status, body };
  }

  /** The GitHub login of a token (401 when GitHub rejects it). */
  async login(token) {
    const k = `u|${this.key(token)}`;
    const c = this.cached(k);
    if (c) { if (!c.v) throw new GitHubError(401, "GitHub token rejected"); return c.v; }
    const r = await this.get(token, "/user");
    if (r.status === 401 || r.status === 403) { this.remember(k, null); throw new GitHubError(401, "GitHub token rejected"); }
    const login = r.status === 200 && typeof r.body?.login === "string" ? r.body.login : null;
    if (!login) throw new GitHubError(503, `GitHub /user answered ${r.status}`);
    return this.remember(k, login);
  }

  /**
   * {pull, push} of the token's user in one repository (both false when it cannot see it), and – when it can – GitHub's
   * permanent id, the current name (a renamed repository answers under its new one) and what a fork was made from.
   */
  async permission(token, repo) {
    const n = normRepo(repo);
    if (!n) return { pull: false, push: false };
    const k = `r|${this.key(token)}|${n}`;
    const c = this.cached(k);
    if (c) return c.v;
    const r = await this.get(token, `/repos/${n}`);
    let v = { pull: false, push: false };
    if (r.status === 200) {
      const p = r.body?.permissions || {};
      const push = !!(p.push || p.admin || p.maintain);
      // a PUBLIC repository is readable by every GitHub user: team notes are not, so reading one needs push there
      v = { pull: r.body?.private === false ? push : !!(p.pull || p.triage || push), push };
      const name = normRepo(r.body?.full_name), source = r.body?.fork ? normRepo(r.body?.source?.full_name) : null;
      if (v.pull) Object.assign(v, { name: name || n, ...(Number.isInteger(r.body?.id) ? { id: r.body.id } : {}), ...(source ? { source } : {}) });
    } else if (r.status !== 404 && r.status !== 403 && r.status !== 401) throw new GitHubError(503, `GitHub /repos answered ${r.status}`);
    return this.remember(k, v);
  }
}
