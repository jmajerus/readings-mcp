import type { IncomingMessage, ServerResponse } from "node:http";
import { PUBLIC_WORDS, publicLabel } from "@jmajerus/reader";
import { type PublicFlags, publicFlags } from "../quoteMcp.js";
import { type Stores, resolveReading } from "../readings.js";
import { esc, num, renderAdminPage, shortTitle } from "./layout.js";

/**
 * /admin/quotes: every quote-mcp quote anchored in a reading here (src/anchors.ts), 200 to a page, orphaned ones first:
 * their words aren't in the reading's text any more, so quote-mcp can't show where they are. Each opens the Reader at
 * its place, and its quote in quote-mcp's admin (/admin/quotes/<id> redirects there). Read-only: quotes are edited in
 * quote-mcp. Whether quote-mcp's public site shows a quote is asked of quote-mcp on each view, as papers-mcp's
 * Quotes tab asks it, in @jmajerus/reader's publicLabel words.
 */

interface AnchorRow {
  quote_id: number; reading_uuid: string; start_page: number; page_label: string | null; end_page_label: string | null;
  section: string | null; para_num: number | null; text: string; status: string; updated_at: string;
}

const QUOTES_CSS = `
:root { --public-bg: #f1f6fb; }
@media (prefers-color-scheme: dark) { :root { --public-bg: #1f2a36; } }
tr.public td { background: var(--public-bg); }`;

const option = (value: string, label: string, selected: boolean) => `<option value="${esc(value)}"${selected ? " selected" : ""}>${esc(label)}</option>`;

function labelOf(pub: PublicFlags | null, id: number): { text: string; isPublic: boolean } | null {
  return pub ? publicLabel(pub.quotes.get(id) ?? null, pub.site) : null;
}
const isPrivate = (l: { text: string } | null) => !!l && l.text.startsWith(`${PUBLIC_WORDS.private} `);

export function renderQuotes(stores: Stores, params: URLSearchParams, actor: string, pub: PublicFlags | null): string {
  const status = ["verified", "orphaned"].includes(params.get("status") ?? "") ? params.get("status")! : "";
  const vis = pub && ["public", "private"].includes(params.get("vis") ?? "") ? params.get("vis")! : "";
  const q = (params.get("q") ?? "").trim().slice(0, 200);
  const reading = (params.get("reading") ?? "").trim().slice(0, 40).toLowerCase();
  const all = stores.data.prepare(`SELECT quote_id, reading_uuid, start_page, page_label, end_page_label, section, para_num, text, status, updated_at
    FROM anchors ORDER BY status = 'orphaned' DESC, updated_at DESC`).all() as AnchorRow[];
  // The effective title (Zotero's, with local corrections), as the Readings tab shows it.
  const titles = new Map<string, string>();
  const titleOf = (uuid: string) => {
    const k = uuid.toLowerCase();
    if (!titles.has(k)) {
      try {
        titles.set(k, resolveReading(stores, k).effective.title);
      } catch {
        titles.set(k, "");
      }
    }
    return titles.get(k)!;
  };
  const list = all.filter((a) => (!status || a.status === status) && (!reading || a.reading_uuid.toLowerCase() === reading)
    && (!vis || (vis === "public" ? labelOf(pub, a.quote_id)?.isPublic : isPrivate(labelOf(pub, a.quote_id))))
    && (!q || a.text.toLowerCase().includes(q.toLowerCase()) || titleOf(a.reading_uuid).toLowerCase().includes(q.toLowerCase())));
  const orphaned = all.filter((a) => a.status === "orphaned").length;
  const readings = new Set(all.map((a) => a.reading_uuid.toLowerCase())).size;
  const PER_PAGE = 200;
  const pages = Math.max(1, Math.ceil(list.length / PER_PAGE));
  const at = Math.min(pages, Math.max(1, Number.parseInt(params.get("page") ?? "1", 10) || 1));
  const shown = list.slice((at - 1) * PER_PAGE, at * PER_PAGE);
  const keep = (extra: Record<string, string>) => `/admin/quotes?${esc(new URLSearchParams({ ...(status ? { status } : {}), ...(vis ? { vis } : {}), ...(q ? { q } : {}), ...extra }).toString())}`;
  const shownPublic = pub?.site === "quotes" ? all.filter((a) => labelOf(pub, a.quote_id)?.isPublic).length : 0;
  const publicNote = !pub ? "Whether each is on the public site: quote-mcp didn't say."
    : pub.site !== "quotes" ? (pub.builtAt ? "quote-mcp's public site shows no quotes' words." : "quote-mcp's public site isn't built yet.")
      : `${num(shownPublic)} on quote-mcp's public site (shaded)${pub.builtAt ? `, as of its last build, ${esc(pub.builtAt.slice(0, 10))}` : ""}.`;
  const pager = () => (pages > 1 ? ` Page ${num(at)} of ${num(pages)}:${at > 1 ? ` <a href="${keep({ ...(reading ? { reading } : {}), page: String(at - 1) })}">earlier</a>` : ""}${at < pages ? ` <a href="${keep({ ...(reading ? { reading } : {}), page: String(at + 1) })}">later</a>` : ""}` : "");
  const body = `<h1>Quotes</h1><p class="sub">${num(all.length)} quotes from quote-mcp anchored in ${num(readings)} readings; ${num(orphaned)} orphaned (their words aren't in the reading's text any more). ${publicNote}
Quotes are saved from the Reader or with quote-mcp's add_quote, and edited in quote-mcp.</p>
<form class="filters" method="get"><input type="search" name="q" value="${esc(q)}" placeholder="Words in the quote or the reading's title" aria-label="Search">
<select name="status" aria-label="State">${option("", "Every quote", !status)}${option("orphaned", "Orphaned", status === "orphaned")}${option("verified", "Found in the text", status === "verified")}</select>
${pub?.site === "quotes" ? `<select name="vis" aria-label="Public site">${option("", "Public or not", !vis)}${option("public", "On the public site", vis === "public")}${option("private", "Not on it", vis === "private")}</select>` : ""}
${reading ? `<input type="hidden" name="reading" value="${esc(reading)}">` : ""}<button>Show</button>${reading ? ` <a href="${keep({})}">Every reading</a>` : ""}</form>
${list.length ? `<p class="note">${list.length > PER_PAGE ? `${num((at - 1) * PER_PAGE + 1)}–${num((at - 1) * PER_PAGE + shown.length)} of ` : ""}${num(list.length)} shown.${pager()}</p>
<div class="scroll"><table><thead><tr><th>Quote</th><th>Reading</th><th>Words</th><th>State</th></tr></thead><tbody>${shown.map((a) => {
    const title = titleOf(a.reading_uuid);
    const uuid = encodeURIComponent(a.reading_uuid);
    const place = a.page_label
      ? `p. ${esc(a.page_label)}${a.end_page_label && a.end_page_label !== a.page_label ? `–${esc(a.end_page_label)}` : ""}`
      : a.para_num !== null ? `para. ${a.para_num}` : `file p. ${a.start_page + 1}`;
    const label = labelOf(pub, a.quote_id);
    return `<tr${label?.isPublic ? ' class="public"' : ""}><td><a href="/admin/quotes/${a.quote_id}">#${a.quote_id}</a></td>
<td><a href="/admin/readings/${uuid}">${title ? esc(shortTitle(title, 60)) : `<span class="note">not here (${esc(a.reading_uuid)})</span>`}</a><div class="note"><a href="${keep({ reading: a.reading_uuid.toLowerCase() })}">its quotes</a></div></td>
<td>“${esc(a.text.length > 400 ? `${a.text.slice(0, 400)}…` : a.text)}”
<div class="note"><a href="/admin/readings/${uuid}/read?page=${a.start_page + 1}">${place}</a>${a.section ? ` · ${esc(a.section)}` : ""}</div></td>
<td>${a.status === "orphaned" ? '<span class="badge bad">orphaned</span>' : '<span class="badge good">found</span>'}${label ? `<div class="note">${esc(label.text)}</div>` : ""}<div class="note">${esc(a.updated_at.slice(0, 10))}</div></td></tr>`;
  }).join("")}</tbody></table></div>${pages > 1 ? `<p class="note">${pager()}</p>` : ""}` : '<p class="empty">No quotes match.</p>'}`;
  return renderAdminPage({ title: "Quotes", current: "/admin/quotes", actor, css: QUOTES_CSS }, body);
}

/** Handles `/admin/quotes` and `/admin/quotes/<id>` (a redirect to the quote in quote-mcp's admin). */
export async function handleQuotesRoute(req: IncomingMessage, res: ServerResponse, url: URL, stores: Stores, actor: string): Promise<boolean> {
  const method = (req.method ?? "GET").toUpperCase();
  if (url.pathname === "/admin/quotes" && method === "GET") {
    const base = stores.config.quoteMcpUrl;
    const ids = stores.data.prepare("SELECT quote_id FROM anchors").pluck().all() as number[];
    const pub = base && ids.length ? await publicFlags(stores, base, ids) : null;
    const html = renderQuotes(stores, url.searchParams, actor, pub);
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
    res.end(html);
    return true;
  }
  const one = /^\/admin\/quotes\/(\d+)$/.exec(url.pathname);
  if (one && method === "GET") {
    const base = stores.config.quoteMcpUrl;
    if (!base) {
      res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
      res.end("Quotes are kept in quote-mcp, which isn't set up here (READINGS_QUOTE_MCP_URL).");
      return true;
    }
    // quote-mcp's admin, on this request's host with quote-mcp's name when it came through the tunnel.
    const host = String(req.headers.host ?? "");
    const scheme = String(req.headers["x-forwarded-proto"] ?? "").split(",")[0].trim() || "http";
    const target = /^readings-mcp\.(?!localdomain)/.test(host) ? `${scheme}://${host.replace(/^readings-mcp/, "quote-mcp")}` : base;
    res.writeHead(302, { location: `${target}/admin/quotes/${one[1]}` });
    res.end();
    return true;
  }
  return false;
}
