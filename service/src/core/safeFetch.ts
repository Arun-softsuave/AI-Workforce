import dns from "node:dns/promises";
import net from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * 21 Nov (links in Teams): read a PUBLIC web page you linked, safely.
 *  - https only; never this computer or the local network: every address the name resolves to is checked (private,
 *    loopback, link-local, cloud-metadata, CGNAT, multicast, IPv6 unique-local and IPv4-mapped forms are refused), and
 *    again after each redirect (at most 3, followed by hand);
 *  - 10 s timeout, 2 MB cap, only HTML / text / JSON / PDF;
 *  - HTML becomes plain text; a PDF is read with the same extractor as product documents.
 * What it returns is DATA for an agent – callers wrap it with untrusted() / wrapUntrusted().
 * AIW_NO_WEB_FETCH=1 turns it off (the test suite does this; the tests inject their own fetch).
 */

export const MAX_PAGE_BYTES = 2 * 1024 * 1024;
const TIMEOUT_MS = 10_000;
const MAX_REDIRECTS = 3;

export interface FetchedPage { url: string; title: string; text: string; contentType: string; truncated: boolean }

/** The part of fetch this module uses (tests inject one). */
export type PageFetch = (url: string, init: { redirect: "manual"; signal: AbortSignal; headers: Record<string, string> }) => Promise<{
  status: number; headers: { get(name: string): string | null }; body?: any; arrayBuffer(): Promise<ArrayBuffer>;
}>;
export type Lookup = (host: string) => Promise<string[]>;

export interface SafeFetchDeps { fetch?: PageFetch; lookup?: Lookup }

export class PageRefused extends Error {
  constructor(message: string, readonly reason: "address" | "scheme" | "type" | "size" | "private" | "status" | "off") { super(message); this.name = "PageRefused"; }
}

/** Is this IP address on this computer, the local network or otherwise not the public internet? */
export function isPrivateAddress(ip: string): boolean {
  let a = ip.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (a.startsWith("::ffff:")) a = a.slice(7);                     // IPv4-mapped IPv6
  if (net.isIPv4(a)) {
    const [p, q] = a.split(".").map(Number);
    return p === 0 || p === 10 || p === 127 || (p === 100 && q >= 64 && q <= 127) || (p === 169 && q === 254)
      || (p === 172 && q >= 16 && q <= 31) || (p === 192 && q === 168) || (p === 192 && q === 0) || (p === 198 && (q === 18 || q === 19))
      || p >= 224;                                                    // multicast and reserved
  }
  if (net.isIPv6(a)) {
    if (a === "::" || a === "::1") return true;
    const first = parseInt(a.split(":")[0] || "0", 16);
    return (first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80 || (first & 0xff00) === 0xff00;   // ULA, link-local, multicast
  }
  return true;                                                        // not an address we understand: refuse
}

const defaultLookup: Lookup = async (host) => (await dns.lookup(host, { all: true, verbatim: true })).map((x) => x.address);

/** Refuse anything that is not https to a public address. */
export async function checkPublicUrl(raw: string, lookup: Lookup = defaultLookup): Promise<URL> {
  let u: URL;
  try { u = new URL(raw); } catch { throw new PageRefused("not a valid link", "scheme"); }
  if (u.protocol !== "https:") throw new PageRefused("only https links are read", "scheme");
  if (u.username || u.password) throw new PageRefused("links with a user name or password are not read", "scheme");
  const host = u.hostname.replace(/^\[|\]$/g, "");
  if (/^(localhost|.*\.localhost|.*\.local|.*\.internal|.*\.lan|.*\.home\.arpa)$/i.test(host)) throw new PageRefused("this computer or the local network is never read", "address");
  const addrs = net.isIP(host) ? [host] : await lookup(host).catch(() => { throw new PageRefused(`could not find ${host}`, "address"); });
  if (!addrs.length || addrs.some(isPrivateAddress)) throw new PageRefused("this computer or the local network is never read", "address");
  return u;
}

/** HTML → readable text (scripts, styles and tags removed; entities for the common characters). */
export function htmlToText(html: string): { title: string; text: string } {
  const title = (/<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1] ?? "").replace(/\s+/g, " ").trim();
  const text = html
    .replace(/<(script|style|noscript|svg|template)[^>]*>[\s\S]*?<\/\1>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(br|\/p|\/div|\/li|\/h[1-6]|\/tr)[^>]*>/gi, "\n")
    .replace(/<li[^>]*>/gi, "- ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, "\"").replace(/&#39;|&apos;/g, "'")
    .replace(/[ \t\f\v]+/g, " ").replace(/\s*\n\s*/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  return { title: decodeTitle(title), text };
}
const decodeTitle = (s: string) => s.replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, "\"").replace(/&#39;/g, "'");

/** Read up to `max` bytes of the body; `truncated` when there was more. */
async function readCapped(res: { body?: any; arrayBuffer(): Promise<ArrayBuffer> }, max: number): Promise<{ bytes: Buffer; truncated: boolean }> {
  const reader = res.body?.getReader?.();
  if (!reader) {
    const all = Buffer.from(await res.arrayBuffer());
    return { bytes: all.subarray(0, max), truncated: all.length > max };
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    const b = Buffer.from(value);
    if (size + b.length > max) { chunks.push(b.subarray(0, max - size)); size = max; try { await reader.cancel(); } catch { /* fine */ } return { bytes: Buffer.concat(chunks), truncated: true }; }
    chunks.push(b); size += b.length;
  }
  return { bytes: Buffer.concat(chunks), truncated: false };
}

/** Read a public page as text. Throws PageRefused (with a plain reason) when it can't or mustn't be read. */
export async function safeFetchText(raw: string, deps: SafeFetchDeps = {}): Promise<FetchedPage> {
  if (process.env.AIW_NO_WEB_FETCH === "1" && !deps.fetch) throw new PageRefused("reading web pages is turned off here", "off");
  const f: PageFetch = deps.fetch ?? (globalThis.fetch as unknown as PageFetch);
  const lookup = deps.lookup ?? defaultLookup;
  let url = (await checkPublicUrl(raw, lookup)).toString();
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    for (let hop = 0; ; hop++) {
      const res = await f(url, { redirect: "manual", signal: ctrl.signal, headers: { "user-agent": "ai-workforce-link-reader", accept: "text/html,text/plain,application/json,application/pdf;q=0.9,*/*;q=0.1" } });
      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers.get("location");
        if (!loc || hop >= MAX_REDIRECTS) throw new PageRefused("too many redirects", "status");
        const next = new URL(loc, url).toString();
        // a sign-in page means the document is private
        if (/accounts\.google\.com|login\.microsoftonline\.com|\/login\b|\/signin\b|\/sso\b/i.test(next)) throw new PageRefused("it is private (it asks to sign in)", "private");
        url = (await checkPublicUrl(next, lookup)).toString();
        continue;
      }
      if (res.status === 401 || res.status === 403) throw new PageRefused("it is private (access refused)", "private");
      if (res.status === 404) throw new PageRefused("the page does not exist (404)", "status");
      if (res.status < 200 || res.status >= 300) throw new PageRefused(`the site answered ${res.status}`, "status");
      const type = (res.headers.get("content-type") ?? "").toLowerCase();
      const declared = Number(res.headers.get("content-length") ?? 0);
      const isPdf = type.includes("application/pdf");
      if (!isPdf && !/text\/html|application\/xhtml|text\/plain|text\/markdown|application\/json|text\/csv/.test(type)) throw new PageRefused(`that kind of file is not read (${type.split(";")[0] || "unknown type"})`, "type");
      if (isPdf && declared > MAX_PAGE_BYTES * 5) throw new PageRefused("the PDF is too big to read", "size");
      const { bytes, truncated } = await readCapped(res, isPdf ? MAX_PAGE_BYTES * 5 : MAX_PAGE_BYTES);
      if (isPdf) {
        if (truncated) throw new PageRefused("the PDF is too big to read", "size");
        const tmp = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "aiw-page-")), "page.pdf");
        try {
          fs.writeFileSync(tmp, bytes);
          const { extractText } = await import("../brain/docs.js");
          const text = await extractText(tmp);
          return { url, title: decodeURIComponent(new URL(url).pathname.split("/").pop() || "PDF"), text, contentType: "application/pdf", truncated: false };
        } finally { try { fs.rmSync(path.dirname(tmp), { recursive: true, force: true }); } catch { /* temp */ } }
      }
      const body = bytes.toString("utf8");
      if (/text\/html|application\/xhtml/.test(type)) {
        const { title, text } = htmlToText(body);
        // a sign-in wall served as a normal page
        if (/^(sign in|log ?in)\b|google (docs|drive).*sign in/i.test(title) && text.length < 4000) throw new PageRefused("it is private (it asks to sign in)", "private");
        return { url, title, text, contentType: "text/html", truncated };
      }
      return { url, title: new URL(url).pathname.split("/").pop() || new URL(url).hostname, text: body, contentType: type.split(";")[0], truncated };
    }
  } catch (e: any) {
    if (e instanceof PageRefused) throw e;
    if (e?.name === "AbortError") throw new PageRefused("the site took too long to answer", "status");
    throw new PageRefused(`could not read it (${String(e?.message ?? e).slice(0, 120)})`, "status");
  } finally { clearTimeout(timer); }
}
