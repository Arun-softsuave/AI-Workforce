// sample-notes web – a tiny dependency-free frontend: serves the page and passes /api calls on to the backend
// (BACKEND_ORIGIN), with the session cookie turned into "Authorization: Bearer" like a real app's server would.
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ACCESS_TOKEN_COOKIE } from "./session.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const pub = path.join(here, "..", "public");
const arg = process.argv.indexOf("--port");
const port = Number(arg > 0 ? process.argv[arg + 1] : process.env.PORT || 3000);
const backend = (process.env.BACKEND_ORIGIN || "http://127.0.0.1:8000").replace(/\/$/, "");
const types = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8" };

function cookie(req, name) {
  for (const part of (req.headers.cookie || "").split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return decodeURIComponent(v.join("="));
  }
  return undefined;
}

const handler = async (req, res) => {
  try {
    if (req.url.startsWith("/api/")) {
      const token = cookie(req, ACCESS_TOKEN_COOKIE);
      // a save (PATCH / POST / PUT) passes its JSON body on as it came
      const chunks = [];
      if (!["GET", "HEAD"].includes(req.method)) for await (const c of req) chunks.push(c);
      const body = chunks.length ? Buffer.concat(chunks) : undefined;
      const r = await fetch(`${backend}${req.url}`, { method: req.method, body, headers: { Accept: "application/json", ...(body ? { "Content-Type": req.headers["content-type"] || "application/json" } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}) } });
      res.writeHead(r.status, { "Content-Type": r.headers.get("content-type") || "application/json" });
      res.end(Buffer.from(await r.arrayBuffer()));
      return;
    }
    const file = path.join(pub, req.url === "/" ? "index.html" : path.normalize(req.url).replace(/^([/\\])+/, ""));
    if (!file.startsWith(pub) || !fs.existsSync(file)) { res.writeHead(404); res.end("not found"); return; }
    res.writeHead(200, { "Content-Type": types[path.extname(file)] || "application/octet-stream" });
    res.end(fs.readFileSync(file));
  } catch (e) {
    res.writeHead(502, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: { code: "BAD_GATEWAY", message: String(e?.message || e) } }));
  }
};
// "localhost" may be either address family: answer on both loopback addresses (only on this computer)
http.createServer(handler).listen(port, "127.0.0.1", () => console.log(`sample-notes web on http://localhost:${port} (API: ${backend})`));
http.createServer(handler).on("error", () => { /* no IPv6 loopback here */ }).listen(port, "::1");
