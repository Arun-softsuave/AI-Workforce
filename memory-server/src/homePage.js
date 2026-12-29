// The public front page ("/"): says what this address is and how to see a project's brain. It is served WITHOUT a sign-in,
// so it must never name a project, a repository, a person or a note – only the total count that /health already gives.
export const HOME_CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

/** @param {number} notes how many notes the server holds */
export function homeHtml(notes) {
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow"><title>AI Workforce Shared Brain</title>
<style>
:root{--bg:#F3F4F7;--surface:#fff;--line:#DFE3EA;--fg:#141821;--muted:#5D6575;--accent:#1E4FD8;--ok:#147A3D;color-scheme:light dark}
@media(prefers-color-scheme:dark){:root{--bg:#0D1015;--surface:#141922;--line:#262E3B;--fg:#E6E9EF;--muted:#9BA3B3;--accent:#86A8FF;--ok:#5BD58A}}
*{box-sizing:border-box}body{margin:0;min-height:100vh;background:var(--bg);color:var(--fg);font:16px/1.6 ui-sans-serif,system-ui,"Segoe UI",Roboto,Arial,sans-serif}
main{max-width:640px;margin:0 auto;padding:clamp(40px,12vh,120px) 20px 48px}
svg{display:block;margin-bottom:28px;color:var(--accent)}
h1{font-size:clamp(28px,6vw,38px);line-height:1.15;letter-spacing:-.02em;margin:0 0 14px;text-wrap:balance}
p{margin:0 0 14px;max-width:60ch}.state{color:var(--muted);font-size:14px;margin-bottom:32px}.state b{color:var(--ok)}
h2{font-size:17px;margin:0 0 10px}section{background:var(--surface);border:1px solid var(--line);border-radius:12px;padding:22px 24px}
ol{margin:0;padding-left:20px}li{margin:6px 0}
code{font:14px ui-monospace,"Cascadia Code",Menlo,Consolas,monospace;background:var(--bg);border:1px solid var(--line);border-radius:6px;padding:2px 7px;overflow-wrap:anywhere}
.foot{color:var(--muted);font-size:14px;margin-top:24px}
</style></head><body><main>
<svg width="64" height="52" viewBox="0 0 64 52" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M12 14 32 26M52 10 32 26M32 26 18 44M32 26 50 42M12 14 18 44" opacity=".45"/><g fill="currentColor" stroke="none"><circle cx="32" cy="26" r="7"/><circle cx="12" cy="14" r="4.5"/><circle cx="52" cy="10" r="4"/><circle cx="18" cy="44" r="4"/><circle cx="50" cy="42" r="4.5"/></g></svg>
<h1>AI Workforce Shared Brain</h1>
<p>This server keeps what your team knows about its projects: requirements, decisions, answers, rules and lessons. The AI Workforce plugin reads it before every ticket and adds to it as the team works.</p>
<p class="state"><b>Online</b>, holding ${Number(notes) || 0} notes</p>
<section><h2>See your project's brain</h2>
<ol><li>Install the AI Workforce plugin in Claude Code and add your project's repository.</li>
<li>Run <code>/ai-workforce:aiw-brain-view</code></li></ol></section>
<p class="foot">The view opens on your own computer. You see a project only if your GitHub account has access to its repository, so nothing from the brain is shown on this page.</p>
</main></body></html>`;
}
