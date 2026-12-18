import { createHash } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";

/**
 * Shared frame and styling for the readings-mcp admin area, matching papers-mcp and corpus-mcp's
 * light/dark theme tokens so @jmajerus/reader inherits the host palette automatically.
 */

export const FAVICON = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">
  <title>Readings</title>
  <rect width="64" height="64" rx="14" fill="#1f6f68"/>
  <path d="M18 14H46V52L32 43L18 52Z" fill="#f8fafc"/>
  <path d="M24 23H40M24 30H40M24 37H34" stroke="#1f6f68" stroke-width="3" stroke-linecap="round"/>
</svg>`;

export const CSS = `
:root {
  --bg: #f7f7f5; --surface: #ffffff; --text: #1d1d1b; --muted: #6b6b66; --border: #dedcd6; --grid: #ecebe7;
  --bar: #f0efeb;
  --accent: #1f6f68; --accent-text: #ffffff; --ok: #2e7d4f; --warn: #a15c07; --danger: #b3261e;
  --ok-bg: #e6f3eb; --warn-bg: #fdf1e0; --danger-bg: #fbeae8; --chip: #e6f2f0; --chip-text: #154e49; --code: #f0efeb;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #161615; --surface: #1f1f1d; --text: #ecebe6; --muted: #a3a29b; --border: #3a3935; --grid: #2c2c29;
    --bar: #262624;
    --accent: #6dc5bc; --accent-text: #0e1e1c; --ok: #6cc290; --warn: #e0a85a; --danger: #f08a82;
    --ok-bg: #1d3326; --warn-bg: #3a2c18; --danger-bg: #3a2220; --chip: #1e3330; --chip-text: #bce8e3; --code: #262624;
  }
}
* { box-sizing: border-box; }
body { margin: 0; background: var(--bg); color: var(--text); font: 15px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif; }
a { color: var(--accent); }
.topbar { background: var(--surface); border-bottom: 1px solid var(--border); }
.topbar-inner { max-width: 1200px; margin: 0 auto; padding: 10px 16px; display: flex; flex-wrap: wrap; align-items: center; gap: 6px 16px; }
.brand { font-weight: 700; margin-right: 8px; color: inherit; text-decoration: none; }
.nav { display: flex; flex-wrap: wrap; gap: 2px; flex: 1; }
.nav a { color: var(--text); text-decoration: none; padding: 4px 10px; border-radius: 6px; font-size: 0.92rem; }
.nav a:hover { background: var(--bg); }
.nav a[aria-current="page"] { background: var(--chip); color: var(--chip-text); font-weight: 600; }
.who { font-size: 0.85rem; color: var(--muted); }
main { max-width: 1200px; margin: 0 auto; padding: 20px 16px 64px; }
h1 { font-size: 1.35rem; margin: 0 0 4px; }
h2 { font-size: 1.04rem; margin: 24px 0 10px; }
.sub { color: var(--muted); margin: 0 0 16px; font-size: 0.92rem; }
.note { color: var(--muted); font-size: 0.86rem; }
.grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(210px, 1fr)); gap: 12px; }
.two-col { display: grid; grid-template-columns: 1fr 1fr; gap: 16px; }
@media (max-width: 800px) { .two-col { grid-template-columns: 1fr; } }
.card { background: var(--surface); border: 1px solid var(--border); border-radius: 10px; padding: 14px 16px; margin-bottom: 14px; }
.card h3 { font-size: 0.78rem; text-transform: uppercase; letter-spacing: 0.04em; color: var(--muted); margin: 0 0 6px; font-weight: 600; }
.big { font-size: 1.6rem; font-weight: 600; font-variant-numeric: tabular-nums; }
.rows { font-size: 0.88rem; margin-top: 6px; }
.rows div { display: flex; justify-content: space-between; gap: 8px; }
.scroll { overflow-x: auto; }
table { width: 100%; border-collapse: collapse; font-size: 0.88rem; background: var(--surface); border: 1px solid var(--border); border-radius: 10px; overflow: hidden; }
th, td { text-align: left; padding: 8px 10px; border-bottom: 1px solid var(--border); vertical-align: top; }
th { color: var(--muted); font-weight: 600; white-space: nowrap; }
td.num, th.num { text-align: right; font-variant-numeric: tabular-nums; }
tr:last-child td { border-bottom: 0; }
code { font-size: 0.85rem; background: var(--code); padding: 1px 4px; border-radius: 4px; }
.chip { display: inline-block; background: var(--chip); color: var(--chip-text); border-radius: 6px; padding: 1px 8px; margin: 1px 4px 1px 0; font-size: 0.8rem; }
.badge { display: inline-block; border-radius: 6px; padding: 1px 8px; font-size: 0.78rem; white-space: nowrap; border: 1px solid var(--border); }
.badge.good { background: var(--ok-bg); color: var(--ok); border-color: transparent; }
.badge.warn { background: var(--warn-bg); color: var(--warn); border-color: transparent; }
.badge.bad { background: var(--danger-bg); color: var(--danger); border-color: transparent; }
.banner { padding: 10px 14px; border-radius: 8px; margin-bottom: 16px; font-size: 0.92rem; }
.banner.ok { background: var(--ok-bg); color: var(--ok); }
.banner.warn { background: var(--warn-bg); color: var(--warn); }
.banner.err { background: var(--danger-bg); color: var(--danger); }
.filters { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin: 14px 0; }
input[type=search], input[type=text], input[type=url], input[type=number], select, textarea {
  border: 1px solid var(--border); border-radius: 6px; padding: 6px 9px; background: var(--bg); color: var(--text); font: inherit; font-size: 0.9rem; min-width: 0;
}
input[type=search] { flex: 1; min-width: 180px; max-width: 30rem; }
.form-grid { display: grid; grid-template-columns: 140px 1fr; gap: 8px 12px; align-items: start; }
@media (max-width: 640px) { .form-grid { grid-template-columns: 1fr; } }
.form-grid label { color: var(--muted); font-size: 0.88rem; padding-top: 6px; }
.form-grid input, .form-grid select, .form-grid textarea { width: 100%; }
a.button, button { display: inline-block; border: 1px solid var(--border); border-radius: 6px; padding: 6px 13px; cursor: pointer; font: inherit; font-size: 0.88rem; background: var(--surface); color: var(--text); text-decoration: none; }
a.button.primary, button.primary { background: var(--accent); color: var(--accent-text); border-color: var(--accent); }
button.danger { color: var(--danger); border-color: var(--danger); }
button:disabled { opacity: 0.5; cursor: not-allowed; }
.actions { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin: 10px 0; }
dl.entry { display: grid; grid-template-columns: max-content 1fr; gap: 6px 16px; margin: 12px 0; }
dl.entry dt { color: var(--muted); }
dl.entry dd { margin: 0; overflow-wrap: anywhere; }
.empty { color: var(--muted); padding: 18px 0; }
.pager { display: flex; gap: 12px; align-items: center; margin: 14px 0; font-size: 0.9rem; }
pre.log { background: var(--code); padding: 10px 12px; border-radius: 6px; overflow-x: auto; font-size: 0.82rem; margin: 6px 0 0; }
#dropzone { border: 2px dashed var(--border); border-radius: 8px; padding: 18px; text-align: center; background: var(--bg); color: var(--muted); }
#dropzone.over { border-color: var(--accent); color: var(--accent); background: var(--chip); }
`;

export const esc = (v: unknown): string =>
  String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] as string);

export const num = (n: number): string => n.toLocaleString("en");

export function shortTitle(title: string | null | undefined, max = 56): string {
  const t = String(title ?? "").replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim();
  if (!t) return "(untitled)";
  return t.length <= max ? t : `${t.slice(0, max).replace(/\s+\S*$/, "")}…`;
}

export function scriptHash(script: string): string {
  return `'sha256-${createHash("sha256").update(script).digest("base64")}'`;
}

export function badge(label: string, tone?: "good" | "warn" | "bad"): string {
  const t =
    tone ??
    (["indexed", "pinned", "pdf", "inferred", "zotero_pages", "filed", "sent", "ok"].includes(label)
      ? "good"
      : ["file", "unpaginated", "no_text", "review", "needs_metadata", "prepared", "sending", "excerpt"].includes(label)
        ? "warn"
        : ["failed", "missing", "stalled", "error"].includes(label)
          ? "bad"
          : undefined);
  return `<span class="badge${t ? ` ${t}` : ""}">${esc(label)}</span>`;
}

export const ADMIN_NAV: [label: string, href: string][] = [
  ["Overview", "/admin"],
  ["Readings", "/admin/readings"],
  ["Intake", "/admin/intake"],
  ["Quotes", "/admin/quotes"],
  ["Sync", "/admin/sync"],
  ["Changes", "/admin/changes"],
  ["Health", "/admin/health"],
  ["About", "/admin/about"],
];

export const DEFAULT_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:; form-action 'self'; frame-ancestors 'none'";

export function cspWithScript(script: string): string {
  return `default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:; script-src ${scriptHash(script)}; connect-src 'self'; form-action 'self'; frame-ancestors 'none'`;
}

export interface PageOptions {
  title: string;
  current: string;
  actor: string;
  notice?: string | null;
  error?: string | null;
  css?: string;
  script?: string;
}

export function renderAdminPage(opts: PageOptions, body: string): string {
  const nav = ADMIN_NAV.map(
    ([label, href]) => `<a href="${href}"${href === opts.current ? ' aria-current="page"' : ""}>${esc(label)}</a>`,
  ).join("");
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <link rel="icon" type="image/svg+xml" href="/favicon.svg">
  <title>${esc(opts.title)} · readings-mcp</title>
  <style>${CSS}${opts.css ?? ""}</style>
</head>
<body>
  <header class="topbar">
    <div class="topbar-inner">
      <a class="brand" href="/admin">readings-mcp</a>
      <nav class="nav" aria-label="Admin">${nav}</nav>
      <span class="who">${esc(opts.actor)}</span>
    </div>
  </header>
  <main>
    ${opts.notice ? `<div class="banner ok">${esc(opts.notice)}</div>` : ""}
    ${opts.error ? `<div class="banner err">${esc(opts.error)}</div>` : ""}
    ${body}
  </main>
  ${opts.script ? `<script>${opts.script}</script>` : ""}
</body>
</html>`;
}

export function sendHtml(res: ServerResponse, status: number, html: string, csp = DEFAULT_CSP): void {
  res.writeHead(status, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "content-security-policy": csp,
  });
  res.end(html);
}

export function redirect(res: ServerResponse, location: string): void {
  res.writeHead(303, { location, "cache-control": "no-store" });
  res.end();
}

export function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
}

/**
 * Whether a POST came from this server's own pages, by `Sec-Fetch-Site`, else by `Origin` against
 * `Host` (identical to papers-mcp/src/server.ts). Rejects missing headers and cross-site posts with
 * zero crypto or session state.
 */
export function sameOrigin(req: IncomingMessage): boolean {
  const site = req.headers["sec-fetch-site"];
  if (typeof site === "string") return site === "same-origin";
  const origin = req.headers.origin;
  if (typeof origin !== "string" || !req.headers.host) return false;
  try {
    return new URL(origin).host.toLowerCase() === req.headers.host.toLowerCase();
  } catch {
    return false;
  }
}

export async function readForm(req: IncomingMessage): Promise<URLSearchParams> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buf.length;
    if (size > 2 * 1024 * 1024) throw new Error("Form body too large.");
    chunks.push(buf);
  }
  return new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
}
