import { createHash } from "node:crypto";
import type Database from "better-sqlite3";
import { CSS, FAVICON, badge, esc, num } from "../web/layout.js";
import { sitePath } from "./snapshot.js";

/**
 * The public catalogue of readings (`readings.majerus.us`), read ONLY from the filtered snapshot
 * database (`src/public/snapshot.ts`) so it can show only bibliographic metadata, chapter/section
 * titles, cross-site links, and opt-in links to public-domain archival copies on `readings.linkcite.org`.
 * Never exposes reading text, files, private notes, or admin/API/MCP routes.
 *
 *   /                                      counts, search box, latest additions, linked sites
 *   /readings[?q=&type=&coverage=&sort=]   searchable, filterable reading catalogue
 *   /readings/<uuid>                       one reading's bibliographic entry, outline titles, & links
 *   /site.json                             site descriptor for cross-site linking (version 1)
 *   /api/public/citekeys                   citekey / Zotero / reading key → path map
 */

export interface PublicResponse {
  status: number;
  type: string;
  body: string;
  etag?: string;
  headers?: Record<string, string>;
}

interface SnapshotReading {
  uuid: string;
  citekey: string | null;
  item_type: string;
  title: string;
  authors: string;
  year: number | null;
  date: string | null;
  venue: string | null;
  url: string | null;
  accessed_at: string | null;
  pages: string | null;
  coverage: string;
  excerpt_range: string | null;
  outline: string;
  zotero_key: string | null;
  zotero_relation: string | null;
  archive_url: string | null;
  rights_note: string | null;
  added: string | null;
}

const PAGE = 50;

const TYPES: Record<string, string> = {
  magazineArticle: "Magazine article",
  newspaperArticle: "Newspaper article",
  blogPost: "Blog post",
  webpage: "Web page",
  forumPost: "Forum post",
  bookSection: "Book chapter / excerpt",
  journalArticle: "Journal article",
  report: "Report",
  document: "Document",
};

const SORTS: Record<string, [string, string]> = {
  author: ["Author", "sort"],
  year: ["Year", "year DESC NULLS LAST, sort"],
  added: ["Recently added", "added DESC NULLS LAST, sort"],
};

const PUBLIC_EXTRA_CSS = `
ul.readings { list-style: none; padding: 0; margin: 12px 0; }
ul.readings li { padding: 10px 0; border-bottom: 1px solid var(--border); }
ul.readings li:last-child { border-bottom: 0; }
.by { color: var(--muted); font-size: 0.88rem; margin-top: 2px; }
.count { color: var(--muted); font-size: 0.88rem; font-variant-numeric: tabular-nums; }
.archive-box { background: var(--ok-bg); color: var(--text); border: 1px solid var(--border); border-radius: 8px; padding: 12px 14px; margin: 14px 0; }
.outline-list { list-style: none; padding-left: 0; margin: 8px 0; font-size: 0.9rem; }
.outline-list li { padding: 2px 0; }
`;

const authorsOf = (r: Pick<SnapshotReading, "authors">) => JSON.parse(r.authors) as string[];
const byline = (r: SnapshotReading) => {
  const a = authorsOf(r);
  return a.length > 3 ? `${a.slice(0, 3).join("; ")} et al.` : a.join("; ");
};
const readingHref = (uuid: string) => `/readings/${encodeURIComponent(uuid)}`;

function meta(db: Database.Database, key: string): string {
  return (db.prepare("SELECT value FROM meta WHERE key = ?").pluck().get(key) as string | undefined) ?? "";
}

function renderPublicPage(db: Database.Database, title: string | null, current: string, body: string): string {
  const site = meta(db, "title") || "Readings";
  const pageTitle = title ? `${title} · ${site}` : site;
  const nav: [string, string][] = [
    ["Home", "/"],
    ["Readings", "/readings"],
  ];
  const navHtml = nav
    .map(([label, href]) => `<a href="${href}"${current === href ? ' aria-current="page"' : ""}>${esc(label)}</a>`)
    .join("");
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>${esc(pageTitle)}</title>
  <link rel="icon" type="image/svg+xml" href="/favicon.svg">
  <style>${CSS}${PUBLIC_EXTRA_CSS}</style>
</head>
<body>
  <header class="topbar">
    <div class="topbar-inner">
      <a class="brand" href="/">${esc(site)}</a>
      <nav class="nav">${navHtml}</nav>
    </div>
  </header>
  <main>${body}</main>
</body>
</html>`;
}

const searchForm = (q = "", type = "", coverage = "", sort = "") => `<form class="filters" method="get" action="/readings">
  <input type="search" name="q" value="${esc(q)}" placeholder="Title, author, publication, chapter, or citekey" aria-label="Search the readings">
  <select name="type" aria-label="Type">
    <option value="">All types</option>
    ${Object.entries(TYPES)
      .map(([k, v]) => `<option value="${k}"${k === type ? " selected" : ""}>${esc(v)}</option>`)
      .join("")}
  </select>
  <select name="coverage" aria-label="Coverage">
    <option value="">Full &amp; excerpts</option>
    <option value="full"${coverage === "full" ? " selected" : ""}>Full works</option>
    <option value="excerpt"${coverage === "excerpt" ? " selected" : ""}>Shelf-book excerpts</option>
  </select>
  ${sort ? `<input type="hidden" name="sort" value="${esc(sort)}">` : ""}
  <button type="submit" class="primary">Search</button>
</form>`;

function renderList(rows: SnapshotReading[]): string {
  if (!rows.length) return '<p class="empty">No readings.</p>';
  return `<ul class="readings">${rows
    .map(
      (r) => `<li>
        <a href="${readingHref(r.uuid)}"><strong>${esc(r.title)}</strong></a>${r.year ? ` <span class="count">(${r.year})</span>` : ""}
        ${r.coverage === "excerpt" ? ` ${badge("excerpt")}` : ""}
        ${r.archive_url ? ` ${badge("open archive", "good")}` : ""}
        <div class="by">${esc(byline(r) || "No author")}${r.venue ? ` · <em>${esc(r.venue)}</em>` : ""}${r.coverage === "excerpt" && r.excerpt_range ? ` · ${esc(r.excerpt_range)}` : ""}</div>
      </li>`,
    )
    .join("")}</ul>`;
}

function renderHome(db: Database.Database): string {
  const total = db.prepare("SELECT COUNT(*) FROM readings").pluck().get() as number;
  const types = db
    .prepare("SELECT item_type, COUNT(*) AS n FROM readings GROUP BY item_type ORDER BY n DESC")
    .all() as { item_type: string; n: number }[];
  const archivedCount = db.prepare("SELECT COUNT(*) FROM readings WHERE archive_url IS NOT NULL").pluck().get() as number;
  const latest = db.prepare("SELECT * FROM readings ORDER BY added DESC NULLS LAST LIMIT 10").all() as SnapshotReading[];
  const sites = db.prepare("SELECT url, name FROM sites ORDER BY name").all() as { url: string; name: string }[];
  const holdings = meta(db, "holdings");
  const archiveBase = meta(db, "archive_url");

  const breakdown = types.length
    ? `: ${types
        .map(
          (t) =>
            `<a href="/readings?type=${encodeURIComponent(t.item_type)}">${num(t.n)} ${esc((TYPES[t.item_type] ?? t.item_type).toLowerCase())}${t.n === 1 ? "" : "s"}</a>`,
        )
        .join(", ")}`
    : "";

  const elsewhereItems = [
    ...(holdings ? [`<li><a href="${esc(holdings)}">Holdings</a>: every work in the library, in whatever form</li>`] : []),
    ...(archiveBase && archivedCount > 0
      ? [`<li><a href="${esc(archiveBase)}">Public-domain &amp; open-license archive</a> (${num(archivedCount)} ${archivedCount === 1 ? "reading" : "readings"})</li>`]
      : []),
    ...sites.map((x) => `<li><a href="${esc(x.url)}">${esc(x.name)}</a></li>`),
  ];

  const body = `<h1>${esc(meta(db, "title") || "Readings")}</h1>
    <p class="sub">Bibliographic catalogue of ${num(total)} ${total === 1 ? "reading" : "readings"}${breakdown}. Bibliographic details and chapter titles only; full texts are never hosted here.</p>
    ${searchForm()}
    <h2>Recently added</h2>
    ${renderList(latest)}
    <p><a href="/readings">All readings</a></p>
    ${elsewhereItems.length ? `<h2>Elsewhere</h2><ul>${elsewhereItems.join("")}</ul>` : ""}`;
  return renderPublicPage(db, null, "/", body);
}

function renderReadings(db: Database.Database, params: URLSearchParams): string {
  const q = (params.get("q") ?? "").trim().slice(0, 200);
  const type = TYPES[params.get("type") ?? ""] ? params.get("type")! : "";
  const coverage = params.get("coverage") === "full" || params.get("coverage") === "excerpt" ? params.get("coverage")! : "";
  const sort = SORTS[params.get("sort") ?? ""] ? params.get("sort")! : "author";
  const offset = Math.max(0, Math.floor(Number(params.get("offset")) || 0));

  const where: string[] = [];
  const args: unknown[] = [];
  for (const word of q.split(/\s+/).filter(Boolean).slice(0, 8)) {
    const like = `%${word.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    where.push("(title LIKE ? ESCAPE '\\' OR authors LIKE ? ESCAPE '\\' OR venue LIKE ? ESCAPE '\\' OR citekey LIKE ? ESCAPE '\\' OR outline LIKE ? ESCAPE '\\')");
    args.push(like, like, like, like, like);
  }
  if (type) {
    where.push("item_type = ?");
    args.push(type);
  }
  if (coverage) {
    where.push("coverage = ?");
    args.push(coverage);
  }
  const clause = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const total = db.prepare(`SELECT COUNT(*) FROM readings ${clause}`).pluck().get(...args) as number;
  const rows = db.prepare(`SELECT * FROM readings ${clause} ORDER BY ${SORTS[sort][1]} LIMIT ? OFFSET ?`).all(...args, PAGE, offset) as SnapshotReading[];

  const link = (changes: Record<string, string | number>) => {
    const p = new URLSearchParams();
    for (const [k, v] of Object.entries({ q, type, coverage, sort, offset: 0, ...changes })) {
      if (v && !(k === "sort" && v === "author")) p.set(k, String(v));
    }
    return `/readings${p.size ? `?${p}` : ""}`;
  };
  const sorts = Object.entries(SORTS)
    .map(([k, [label]]) => (k === sort ? `<strong>${label}</strong>` : `<a href="${esc(link({ sort: k }))}">${label}</a>`))
    .join(" · ");
  const pager =
    total > PAGE
      ? `<div class="pager">
          ${offset > 0 ? `<a href="${esc(link({ offset: Math.max(0, offset - PAGE) }))}">← Previous</a>` : ""}
          <span class="count">${num(offset + 1)}–${num(Math.min(total, offset + PAGE))} of ${num(total)}</span>
          ${offset + PAGE < total ? `<a href="${esc(link({ offset: offset + PAGE }))}">Next →</a>` : ""}
        </div>`
      : "";

  const body = `<h1>Readings</h1>
    <p class="sub">${num(total)} ${q || type || coverage ? "matching" : "in all"}. Sort: ${sorts}</p>
    ${searchForm(q, type, coverage, sort === "author" ? "" : sort)}
    ${renderList(rows)}
    ${pager}`;
  return renderPublicPage(db, "Readings", "/readings", body);
}

function renderEntry(db: Database.Database, uuid: string): string | null {
  const r = db.prepare("SELECT * FROM readings WHERE lower(uuid) = lower(?)").get(uuid) as SnapshotReading | undefined;
  if (!r) return null;

  const links = db
    .prepare("SELECT s.name, s.url, l.path FROM links l JOIN sites s ON s.url = l.site_url WHERE lower(l.reading_uuid) = lower(?) ORDER BY s.name")
    .all(r.uuid) as { name: string; url: string; path: string }[];
  const holdings = meta(db, "holdings");
  const library = meta(db, "library");
  const outline = JSON.parse(r.outline) as { level: number; title: string }[];

  const rows: [string, string][] = [
    ["Authors", esc(authorsOf(r).join("; ")) || "–"],
    ["Type", esc(TYPES[r.item_type] ?? r.item_type)],
    ...(r.venue ? [["Published in", `<em>${esc(r.venue)}</em>`] as [string, string]] : []),
    ...(r.date ? [["Date", esc(r.date)] as [string, string]] : r.year ? [["Year", String(r.year)] as [string, string]] : []),
    ...(r.pages ? [["Pages", esc(r.pages)] as [string, string]] : []),
    ...(r.coverage === "excerpt"
      ? [["Coverage", `Excerpt${r.excerpt_range ? ` (${esc(r.excerpt_range)})` : ""}`] as [string, string]]
      : []),
    ...(r.url ? [["Source URL", `<a href="${esc(r.url)}" rel="noopener noreferrer">${esc(r.url)}</a>`] as [string, string]] : []),
    ...(r.accessed_at ? [["Accessed", esc(r.accessed_at.slice(0, 10))] as [string, string]] : []),
    ...(r.citekey ? [["Citekey", `<code>${esc(r.citekey)}</code>`] as [string, string]] : []),
  ];

  const archiveBox = r.archive_url
    ? `<div class="archive-box">
        <strong>Archival copy available:</strong>
        <a href="${esc(r.archive_url)}">${esc(r.archive_url)}</a>
        ${r.rights_note ? `<div class="note" style="margin-top:4px">Rights: ${esc(r.rights_note)}</div>` : ""}
      </div>`
    : "";

  const outlineHtml = outline.length
    ? `<h2>Contents</h2>
      <ul class="outline-list">
        ${outline.map((o) => `<li style="padding-left:${Math.max(0, o.level) * 16}px">${esc(o.title)}</li>`).join("")}
      </ul>`
    : "";

  const holdingsKey =
    r.zotero_key && library ? `zotero:${library}/${r.zotero_key}` : `reading:${r.uuid}`;
  const elsewhere = [
    ...(holdings
      ? [
          `<li><a href="${esc(`${holdings.replace(/\/$/, "")}/?key=${encodeURIComponent(holdingsKey).replace(/%3A/g, ":").replace(/%2F/g, "/")}`)}">Holdings</a>: ${r.zotero_relation === "excerpt_of" ? "parent book and holdings" : "every copy of this work"}</li>`,
        ]
      : []),
    ...links
      .filter((l) => sitePath(l.path))
      .map((l) => `<li><a href="${esc(new URL(l.path, `${l.url}/`).toString())}">${esc(l.name)}</a></li>`),
  ];

  const body = `<p class="note"><a href="/readings">← Readings</a></p>
    <h1>${esc(r.title)}</h1>
    ${archiveBox}
    <dl class="entry">${rows.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join("")}</dl>
    ${outlineHtml}
    ${elsewhere.length ? `<h2>Elsewhere</h2><ul>${elsewhere.join("")}</ul>` : ""}`;
  return renderPublicPage(db, r.title, "/readings", body);
}

const html = (body: string): PublicResponse => ({ status: 200, type: "text/html; charset=utf-8", body });
const json = (value: unknown): PublicResponse => ({
  status: 200,
  type: "application/json",
  body: JSON.stringify(value),
  headers: { "access-control-allow-origin": "*" },
});

/** Renders one public catalogue request from the read-only snapshot, or null when the path isn't a public route. */
export function renderPublic(db: Database.Database | null, url: URL): PublicResponse | null {
  const path = url.pathname.replace(/\/+$/, "") || "/";
  if (path === "/favicon.svg") {
    return { status: 200, type: "image/svg+xml", body: FAVICON, headers: { "cache-control": "public, max-age=86400" } };
  }
  const isRoute =
    path === "/" ||
    path === "/readings" ||
    path.startsWith("/readings/") ||
    path === "/site.json" ||
    path === "/api/public/citekeys";
  if (!isRoute) return null;
  if (!db) {
    return {
      status: 503,
      type: "text/plain; charset=utf-8",
      body: "The catalogue hasn't been built yet.",
      headers: { "cache-control": "no-store" },
    };
  }

  let out: PublicResponse;
  if (path === "/") {
    out = html(renderHome(db));
  } else if (path === "/readings") {
    out = html(renderReadings(db, url.searchParams));
  } else if (path === "/site.json") {
    out = json({
      version: 1,
      name: meta(db, "title") || "Readings",
      kind: "readings",
      url: meta(db, "url"),
      level: "catalogue",
      citekeys: "/api/public/citekeys",
    });
  } else if (path === "/api/public/citekeys") {
    const rows = db
      .prepare("SELECT uuid, citekey, zotero_key, zotero_relation FROM readings")
      .all() as { uuid: string; citekey: string | null; zotero_key: string | null; zotero_relation: string | null }[];
    const library = meta(db, "library");
    out = json({
      citekeys: Object.fromEntries(
        rows.filter((r) => r.citekey && r.zotero_relation !== "excerpt_of").map((r) => [r.citekey!, readingHref(r.uuid)]),
      ),
      zotero_keys: Object.fromEntries(
        rows
          .filter((r) => r.zotero_key && r.zotero_relation === "same" && library)
          .map((r) => [`${library}/${r.zotero_key!}`, readingHref(r.uuid)]),
      ),
      reading_keys: Object.fromEntries(rows.map((r) => [`reading:${r.uuid}`, readingHref(r.uuid)])),
    });
  } else {
    let rawId: string;
    try {
      rawId = decodeURIComponent(path.slice("/readings/".length));
    } catch {
      rawId = "";
    }
    const cleanId = rawId.replace(/^reading:/i, "");
    const alias = db
      .prepare("SELECT uuid FROM aliases WHERE lower(old_uuid) = lower(?)")
      .pluck()
      .get(cleanId) as string | undefined;
    if (alias) {
      return {
        status: 301,
        type: "text/plain; charset=utf-8",
        body: `Moved to ${readingHref(alias)}`,
        headers: { location: readingHref(alias), "cache-control": "public, max-age=300" },
      };
    }
    const body = renderEntry(db, cleanId);
    out = body
      ? html(body)
      : {
          status: 404,
          type: "text/html; charset=utf-8",
          body: renderPublicPage(db, "Not found", "", '<h1>Not found</h1><p>No such reading. <a href="/readings">All readings</a></p>'),
        };
  }

  const etag = `"${createHash("sha256").update(`${meta(db, "hash")}\u0000${url.pathname}${url.search}`).digest("hex").slice(0, 32)}"`;
  return { ...out, etag };
}
