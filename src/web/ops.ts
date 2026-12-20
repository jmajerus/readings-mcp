import { existsSync, readFileSync, statSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { dirname, join } from "node:path";
import { intakeWorklist } from "../filing.js";
import { SERVER_VERSION } from "../mcp.js";
import { isOcrAvailable } from "../ocr.js";
import { parseQualityReport } from "../quality.js";
import { type Stores, readingsStatus } from "../readings.js";
import { refresh } from "../refresh.js";
import {
  badge,
  esc,
  num,
  readForm,
  redirect,
  renderAdminPage,
  sameOrigin,
  sendHtml,
  sendJson,
  shortTitle,
} from "./layout.js";

function fileSizeLabel(p: string): string {
  if (!existsSync(p)) return "not created";
  try {
    const b = statSync(p).size;
    if (b < 1024) return `${b} B`;
    if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KB`;
    return `${(b / (1024 * 1024)).toFixed(2)} MB`;
  } catch {
    return "unreadable";
  }
}

function readDeployed(dataDbPath: string): Record<string, unknown> | null {
  for (const p of [join(dirname(dataDbPath), "deployed.json"), "/var/lib/readings-mcp/deployed.json"]) {
    if (existsSync(p)) {
      try {
        return JSON.parse(readFileSync(p, "utf8")) as Record<string, unknown>;
      } catch {
        /* ignore */
      }
    }
  }
  return null;
}

function renderOverview(stores: Stores, url: URL, actor: string): string {
  const st = readingsStatus(stores);
  const wl = intakeWorklist(stores, { limit: 1 });
  const excerpts = Number(stores.data.prepare("SELECT COUNT(*) FROM readings WHERE status = 'active' AND coverage = 'excerpt'").pluck().get());
  const indexed = st.by_index_status.indexed ?? 0;
  const noText = st.by_index_status.no_text ?? 0;
  const qualityRows = stores.index.prepare("SELECT quality FROM files WHERE status = 'indexed' AND quality IS NOT NULL").pluck().all() as string[];
  let noisyCount = 0;
  let fairCount = 0;
  for (const raw of qualityRows) {
    const q = parseQualityReport(raw);
    if (q?.rating === "noisy") noisyCount += 1;
    else if (q?.rating === "fair") fairCount += 1;
  }

  const kvRows = (obj: Record<string, number>) => {
    const entries = Object.entries(obj).sort((a, b) => b[1] - a[1]);
    return entries.length
      ? entries.map(([k, v]) => `<div><span>${esc(k)}</span><strong>${num(v)}</strong></div>`).join("")
      : `<div class="note">None yet</div>`;
  };

  const failuresSection = st.failures.length
    ? `<section class="card">
        <h2>Extraction Problems (${st.failures.length})</h2>
        <table>
          <thead><tr><th>Reading</th><th>Format</th><th>Status</th><th>Error</th></tr></thead>
          <tbody>
            ${st.failures
              .map(
                (f) => `<tr>
                  <td><a href="/admin/readings/${encodeURIComponent(f.key.replace(/^reading:/, ""))}"><code>${esc(f.key)}</code></a></td>
                  <td><code>${esc(f.format)}</code></td>
                  <td>${badge(f.status, "bad")}</td>
                  <td>${esc(f.error ?? "")}</td>
                </tr>`,
              )
              .join("")}
          </tbody>
        </table>
      </section>`
    : "";

  const last = st.last_refresh as { started_at?: string; trigger?: string; ms?: number; error?: string | null } | null;

  const body = `<div style="display:flex;justify-content:space-between;align-items:baseline;flex-wrap:wrap;gap:12px">
      <div>
        <h1>Overview</h1>
        <p class="sub">Personal short readings and shelf-book excerpts archive.</p>
      </div>
      <form method="post" action="/admin/sync">
        <button type="submit" class="primary">Sync &amp; index now</button>
      </form>
    </div>

    <div class="grid">
      <div class="card">
        <h3>Active readings</h3>
        <div class="big">${num(st.readings)}</div>
        <div class="rows">
          <div><span>Searchable</span><strong>${num(indexed)}</strong></div>
          ${noText > 0 ? `<div><span>No text</span><strong><a href="/admin/readings?index_status=no_text">${num(noText)}</a></strong></div>` : ""}
          ${noisyCount > 0 ? `<div><span>Noisy text</span><strong><a href="/admin/readings?quality=noisy">${num(noisyCount)}</a></strong></div>` : ""}
          ${fairCount > 0 ? `<div><span>Fair text</span><strong><a href="/admin/readings?quality=fair">${num(fairCount)}</a></strong></div>` : ""}
          <div><span>Excerpts</span><strong>${num(excerpts)}</strong></div>
        </div>
      </div>

      <div class="card">
        <h3>Zotero filing</h3>
        <div class="big">${num(st.linked_to_zotero)}</div>
        <div class="rows">
          <div><span>Unfiled</span><strong><a href="/admin/intake">${num(st.unlinked)}</a></strong></div>
          <div><span>Needs review</span><strong>${num(wl.counts.review)}</strong></div>
          <div><span>Stalled</span><strong>${num(wl.counts.stalled)}</strong></div>
        </div>
      </div>

      <div class="card">
        <h3>Zotero mirror</h3>
        <div class="big">${num(st.zotero.items)}</div>
        <div class="rows">
          <div><span>Library</span><code>${esc(st.zotero.library)}</code></div>
          <div><span>Version</span><strong>v${num(st.zotero.version)}</strong></div>
        </div>
      </div>

      <div class="card">
        <h3>Last refresh</h3>
        <div class="big">${last ? `${num(last.ms ?? 0)} ms` : "—"}</div>
        <div class="rows">
          <div><span>Trigger</span><span>${esc(last?.trigger ?? "none")}</span></div>
          <div><span>At</span><span class="note">${esc(last?.started_at?.slice(0, 19).replace("T", " ") ?? "never")}</span></div>
        </div>
      </div>
    </div>

    <div class="two-col" style="margin-top:16px">
      <section class="card">
        <h3>By format</h3>
        <div class="rows">${kvRows(st.by_format)}</div>
      </section>
      <section class="card">
        <h3>By label source</h3>
        <div class="rows">${kvRows(st.by_label_source)}</div>
      </section>
    </div>

    ${failuresSection}`;

  return renderAdminPage({
    title: "Overview",
    current: "/admin",
    actor,
    notice: url.searchParams.get("notice"),
    error: url.searchParams.get("error"),
  }, body);
}

function renderSyncPage(stores: Stores, url: URL, actor: string): string {
  const runs = stores.index
    .prepare("SELECT * FROM refresh_runs ORDER BY id DESC LIMIT 50")
    .all() as {
    id: number;
    trigger: string;
    started_at: string;
    finished_at: string;
    ms: number;
    zotero_fetched: number | null;
    indexed: number | null;
    ingested: number | null;
    failed: number | null;
    error: string | null;
    log: string;
  }[];

  const rows = runs.length
    ? runs
        .map(
          (r) => `<tr>
            <td class="num">#${r.id}</td>
            <td><code>${esc(r.trigger)}</code></td>
            <td>${esc(r.started_at.replace("T", " ").slice(0, 19))}</td>
            <td class="num">${num(r.ms)} ms</td>
            <td class="num">${num(r.zotero_fetched ?? 0)}</td>
            <td class="num">${num(r.ingested ?? 0)}</td>
            <td class="num">${num(r.indexed ?? 0)}</td>
            <td class="num">${r.failed ? badge(String(r.failed), "bad") : "0"}</td>
            <td>${r.error || (r.failed ?? 0) > 0 ? badge("error", "bad") + (r.error ? ` <span class="note">${esc(r.error)}</span>` : "") : badge("ok", "good")}
              ${r.log ? `<details style="margin-top:4px"><summary class="note">log</summary><pre class="log">${esc(r.log)}</pre></details>` : ""}
            </td>
          </tr>`,
        )
        .join("")
    : `<tr><td colspan="9" class="empty">No refresh runs recorded yet.</td></tr>`;

  const body = `<div style="display:flex;justify-content:space-between;align-items:baseline;flex-wrap:wrap;gap:12px">
      <div>
        <h1>Sync &amp; Index Runs</h1>
        <p class="sub">Background interval: ${stores.config.refreshSeconds > 0 ? `${stores.config.refreshSeconds}s` : "startup only"}.</p>
      </div>
      <div class="actions">
        <form method="post" action="/admin/sync"><button type="submit" class="primary">Sync now</button></form>
        <form method="post" action="/admin/sync"><input type="hidden" name="force" value="1"><button type="submit">Force reindex</button></form>
      </div>
    </div>
    <div class="scroll">
      <table>
        <thead><tr><th class="num">Run</th><th>Trigger</th><th>Started (UTC)</th><th class="num">Duration</th><th class="num">Zotero</th><th class="num">Ingested</th><th class="num">Indexed</th><th class="num">Failed</th><th>Status</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
    </div>`;

  return renderAdminPage({
    title: "Sync",
    current: "/admin/sync",
    actor,
    notice: url.searchParams.get("notice"),
    error: url.searchParams.get("error"),
  }, body);
}

function renderChangesPage(stores: Stores, url: URL, actor: string): string {
  const kind = url.searchParams.get("kind")?.trim() ?? "";
  const kinds = stores.data.prepare("SELECT DISTINCT kind FROM changes ORDER BY kind").pluck().all() as string[];
  const rows = (kind
    ? stores.data.prepare("SELECT * FROM changes WHERE kind = ? ORDER BY id DESC LIMIT 100").all(kind)
    : stores.data.prepare("SELECT * FROM changes ORDER BY id DESC LIMIT 100").all()) as {
    id: number;
    at: string;
    kind: string;
    source: string;
    reading_uuid: string | null;
    title: string | null;
    detail: string | null;
    actor: string | null;
  }[];

  const filter = `<form method="get" action="/admin/changes" class="filters">
    <select name="kind">
      <option value="">All change kinds</option>
      ${kinds.map((k) => `<option value="${esc(k)}"${k === kind ? " selected" : ""}>${esc(k)}</option>`).join("")}
    </select>
    <button type="submit">Filter</button>
    ${kind ? `<a href="/admin/changes">Reset</a>` : ""}
  </form>`;

  const tableRows = rows.length
    ? rows
        .map(
          (c) => `<tr>
            <td>${esc(c.at.replace("T", " ").slice(0, 19))}</td>
            <td><code>${esc(c.kind)}</code></td>
            <td><code>${esc(c.source)}</code></td>
            <td>${c.reading_uuid ? `<a href="/admin/readings/${encodeURIComponent(c.reading_uuid)}">${esc(shortTitle(c.title || c.reading_uuid, 48))}</a>` : esc(c.title ?? "—")}</td>
            <td class="note">${esc(c.detail ?? "")}</td>
            <td class="note">${esc(c.actor ?? "")}</td>
          </tr>`,
        )
        .join("")
    : `<tr><td colspan="6" class="empty">No audit changes recorded yet.</td></tr>`;

  const body = `<h1>Audit Log</h1>
    <p class="sub">Recent changes written to <code>data.db</code> (ingests, edits, label pins, citekeys, Zotero links, archives).</p>
    ${filter}
    <div class="scroll">
      <table>
        <thead><tr><th>When (UTC)</th><th>Kind</th><th>Source</th><th>Reading</th><th>Detail</th><th>Actor</th></tr></thead>
        <tbody>${tableRows}</tbody>
      </table>
    </div>`;

  return renderAdminPage({ title: "Changes", current: "/admin/changes", actor }, body);
}

function renderHealthPage(stores: Stores, actor: string): string {
  const st = readingsStatus(stores);
  const deployed = readDeployed(stores.config.dataDbPath);
  const cfg = stores.config;

  const body = `<h1>Health &amp; Configuration</h1>
    <p class="sub">Live runtime state of <code>readings-mcp</code> v${esc(SERVER_VERSION)}.</p>

    <div class="two-col">
      <section class="card">
        <h2>Stores</h2>
        <dl class="entry">
          <dt>data.db (primary)</dt><dd><code>${esc(cfg.dataDbPath)}</code> (${fileSizeLabel(cfg.dataDbPath)})</dd>
          <dt>index.db (rebuildable)</dt><dd><code>${esc(cfg.dbPath)}</code> (${fileSizeLabel(cfg.dbPath)})</dd>
          <dt>Canonical files/</dt><dd><code>${esc(cfg.filesDir)}</code></dd>
          <dt>Upload drop folder</dt><dd><code>${esc(cfg.uploadDir ?? "off")}</code></dd>
          <dt>Pandoc binary</dt><dd><code>${esc(cfg.pandocPath)}</code></dd>
          <dt>Local OCR</dt><dd>${
            cfg.ocrPath
              ? `<code>${esc(cfg.ocrPath)}</code> (lang: <code>${esc(cfg.ocrLang)}</code>) ${isOcrAvailable(cfg.ocrPath) ? badge("available", "good") : badge("not installed", "warn")}`
              : `<code>off</code>`
          }</dd>
          <dt>Gemini Vision OCR</dt><dd>${
            cfg.gemini
              ? `<code>${esc(cfg.gemini.model)}</code> ${badge("configured", "good")}`
              : `<code>off</code>`
          }</dd>
        </dl>
      </section>

      <section class="card">
        <h2>Suite Connections &amp; Deploy</h2>
        <dl class="entry">
          <dt>Zotero mirror API</dt><dd><code>${esc(cfg.zotero.apiBase)}/${esc(cfg.zotero.library)}</code> (v${st.zotero.version}, ${num(st.zotero.items)} items)</dd>
          <dt>holdings-mcp</dt><dd><code>${esc(cfg.holdingsUrl ?? "off")}</code></dd>
          <dt>zotero-mcp</dt><dd><code>${esc(cfg.zoteroMcpUrl ?? "off")}</code></dd>
          <dt>quote-mcp</dt><dd><code>${esc(cfg.quoteMcpUrl ?? "off")}</code></dd>
          <dt>Paperless-ngx</dt><dd>${
            cfg.paperless
              ? `<code>${esc(cfg.paperless.url)}</code> (${esc(
                  [cfg.paperless.tag ? `tag: ${cfg.paperless.tag}` : null, cfg.paperless.docType ? `type: ${cfg.paperless.docType}` : null]
                    .filter(Boolean)
                    .join(", ") || "unfiltered",
                )}, ${num(st.paperless.docs_total)} docs${st.paperless.last_poll ? `, polled ${esc(st.paperless.last_poll.slice(0, 19).replace("T", " "))}` : ""})${
                  st.paperless.error ? ` ${badge(st.paperless.error, "bad")}` : ""
                }${st.paperless.errors_count > 0 ? ` ${badge(`${st.paperless.errors_count} scan error(s)`, "bad")}` : ""}`
              : `<code>off</code>`
          }</dd>
          <dt>Staging collection</dt><dd><code>${esc(cfg.stagingCollection)}</code></dd>
          <dt>Public catalogue</dt><dd>${
            cfg.public
              ? `<code>${esc(cfg.public.url || "catalogue")}</code> (port ${cfg.public.port ?? "off"}, ${esc(cfg.public.file)})`
              : `<code>off</code>`
          }</dd>
          <dt>Public archive URL</dt><dd><code>${esc(cfg.archiveUrl ?? "off")}</code></dd>
          <dt>Deployed</dt><dd>${deployed ? `<code>${esc(deployed.branch)}</code> @ <code>${esc(String(deployed.commit ?? "").slice(0, 10))}</code> (${esc(deployed.at)})` : "local dev"}</dd>
        </dl>
      </section>
    </div>

    <section class="card">
      <h2>Diagnostics</h2>
      ${(() => {
        const totalErrors = st.errors + st.paperless.errors_count + (st.paperless.error ? 1 : 0);
        const anchors = stores.data.prepare("SELECT status, COUNT(*) AS n FROM anchors GROUP BY status").all() as { status: string; n: number }[];
        const verified = anchors.find((a) => a.status === "verified")?.n ?? 0;
        const orphaned = anchors.find((a) => a.status === "orphaned")?.n ?? 0;
        return `<p>Overall status: ${totalErrors === 0 ? badge("ok", "good") : badge(`${totalErrors} error(s)`, "bad")} · JSON endpoint: <a href="/health"><code>/health</code></a></p>
        <p>Quote anchors: ${num(verified)} found${orphaned ? ` · ${badge(`${num(orphaned)} orphaned`, "bad")}` : ""} · <a href="/admin/quotes">Quotes</a>${cfg.quoteMcpUrl ? "" : ` · ${badge("quote-mcp off", "warn")}`}</p>`;
      })()}
    </section>`;

  return renderAdminPage({ title: "Health", current: "/admin/health", actor }, body);
}

function renderAboutPage(actor: string): string {
  const body = `<h1>About readings-mcp</h1>
    <p class="sub">Part of the Authoring Suite alongside <code>corpus-mcp</code>, <code>papers-mcp</code>, <code>holdings-mcp</code>, <code>quote-mcp</code>, and <code>zotero-mcp</code>.</p>

    <section class="card">
      <h2>Ownership &amp; Scope</h2>
      <p><code>readings-mcp</code> archives, extracts, indexes, and serves personal short digital readings (magazine &amp; newspaper articles, essays, blog posts, newsletters, DOCX/EPUB/Markdown documents) and partial scanned chapters or excerpts from print shelf books.</p>
      <ul>
        <li><strong>Canonical files:</strong> stored untouched by SHA-256 under <code>READINGS_FILES</code> (never pushed to Zotero WebDAV).</li>
        <li><strong>Identity:</strong> every reading gets a stable <code>reading:&lt;uuid&gt;</code> immediately; filing a lightweight bibliographic record in Zotero (<code>attach_mode: "none"</code>) or linking an excerpt to a parent shelf <code>book</code> is optional at ingest.</li>
        <li><strong>Honest locators:</strong> PDFs use <code>@jmajerus/pdf-text</code> label inference and pins; unpaginated formats (HTML, Markdown, EPUB, DOCX) use section headings and 1-based paragraph numbers and never invent printed page numbers.</li>
        <li><strong>Private only:</strong> reading text and page images are served only on the LAN and through Cloudflare Access.</li>
      </ul>
    </section>

    <section class="card">
      <h2>Endpoints</h2>
      <dl class="entry">
        <dt>MCP (Streamable HTTP)</dt><dd><code>POST /mcp</code> (12 tools)</dd>
        <dt>Holdings feed (LAN)</dt><dd><code>GET /api/holdings/readings</code> (strong ETag)</dd>
        <dt>CSL JSON (LAN)</dt><dd><code>GET /api/csl?reading=&lt;ref&gt;</code></dd>
        <dt>quote-mcp (LAN)</dt><dd><code>GET /api/readings/items</code> (strong ETag), <code>POST /api/verify</code>, <code>POST /api/anchors</code>, <code>DELETE /api/anchors/&lt;quote_id&gt;</code>, <code>GET /api/anchors/changes?since=N</code></dd>
        <dt>Reader quotes</dt><dd><code>POST /admin/readings/&lt;uuid&gt;/quotes</code> (save a selection) and <code>/quotes/&lt;id&gt;</code> (move its ends), through quote-mcp's <code>/api/readings/quotes</code>; <a href="/admin/quotes">Quotes</a> lists the anchored ones</dd>
        <dt>Refresh trigger (LAN)</dt><dd><code>POST /api/refresh</code></dd>
        <dt>Health</dt><dd><code>GET /health</code></dd>
      </dl>
    </section>`;

  return renderAdminPage({ title: "About", current: "/admin/about", actor }, body);
}

/** Handles `/admin`, `/admin/sync`, `/admin/changes`, `/admin/health`, and `/admin/about`. */
export async function handleOpsRoute(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  stores: Stores,
  actor: string,
): Promise<boolean> {
  const pathname = url.pathname;
  const method = (req.method ?? "GET").toUpperCase();

  if (pathname === "/admin" && method === "GET") {
    sendHtml(res, 200, renderOverview(stores, url, actor));
    return true;
  }
  if (pathname === "/admin/sync" && method === "GET") {
    sendHtml(res, 200, renderSyncPage(stores, url, actor));
    return true;
  }
  if (pathname === "/admin/sync" && method === "POST") {
    if (!sameOrigin(req)) {
      sendJson(res, 403, { error: "Cross-site or non-same-origin POST rejected." });
      return true;
    }
    const form = await readForm(req);
    const force = form.get("force") === "1";
    const summary = await refresh(stores, { trigger: "admin", force });
    const ingested = summary.uploads.ingested + summary.paperless.ingested;
    const msg = `Refresh complete in ${summary.ms}ms (indexed ${summary.index.indexed}, ingested ${ingested}, errors ${summary.failed}).`;
    const firstErr =
      ("error" in summary.zotero ? summary.zotero.error : undefined) ??
      summary.uploads.error ??
      summary.paperless.error ??
      (summary.public_error ? `public: ${summary.public_error}` : undefined) ??
      (summary.uploads.errors[0] ? `upload ${summary.uploads.errors[0].path}: ${summary.uploads.errors[0].error}` : undefined) ??
      (summary.paperless.errors[0] ? `paperless:${summary.paperless.errors[0].paperless_id}: ${summary.paperless.errors[0].error}` : undefined) ??
      (summary.index.errors[0] ? `index ${summary.index.errors[0].uuid}: ${summary.index.errors[0].message}` : undefined);
    const qs = firstErr
      ? `notice=${encodeURIComponent(msg)}&error=${encodeURIComponent(firstErr)}`
      : `notice=${encodeURIComponent(msg)}`;
    redirect(res, `/admin/sync?${qs}`);
    return true;
  }
  if (pathname === "/admin/changes" && method === "GET") {
    sendHtml(res, 200, renderChangesPage(stores, url, actor));
    return true;
  }
  if (pathname === "/admin/health" && method === "GET") {
    sendHtml(res, 200, renderHealthPage(stores, actor));
    return true;
  }
  if (pathname === "/admin/about" && method === "GET") {
    sendHtml(res, 200, renderAboutPage(actor));
    return true;
  }
  return false;
}
