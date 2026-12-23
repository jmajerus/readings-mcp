import { createReadStream, existsSync, statSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { basename } from "node:path";
import { labelToSend } from "@jmajerus/pdf-text";
import { type ReaderAdjustRequest, type ReaderPagesResponse, readerParts, readerRange } from "@jmajerus/reader";
import { reanchorAnchors } from "../anchors.js";
import { releaseCitekey } from "../citekeys.js";
import { archiveUrlFor } from "../config.js";
import { formatAuthorsDisplay, resolveEffectiveReading } from "../csl.js";
import {
  type Coverage,
  type FileRow,
  type ReadingRow,
  type ZoteroRelation,
  now,
  recordChange,
} from "../db.js";
import { extractYear, formatAuthorsForInput, parseAuthorName, splitAuthorsInput } from "../extract/types.js";
import { absoluteFilePath } from "../files.js";
import { filingIdent } from "../filing.js";
import { activeReadingOp, getOcrJob, isOcrAvailable, startReadingOcr } from "../ocr.js";
import { isExcludedByZoteroTag } from "../public/snapshot.js";
import { parseQualityReport, type QualityRating } from "../quality.js";
import {
  type Stores,
  ToolError,
  buildFtsQuery,
  pinCitekey,
  pinPageLabels,
  resolveReading,
} from "../readings.js";
import { QuoteMcpError, adjustReaderQuote, readerQuotes, saveReaderQuote, tellQuotes } from "../quoteMcp.js";
import { replaceReadingFileStream } from "../uploads.js";
import { RECOMMENDED_GEMINI_MODELS, clearVisionTranscription, startVisionOcr } from "../visionOcr.js";
import { preparedCalls, sendState } from "../zoteroMcp.js";
import { streamMultipartFile } from "./intake.js";
import {
  badge,
  cspWithScript,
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

/**
 * Admin library browser, reading detail + inline metadata/Zotero/label editor, and the shared @jmajerus/reader
 * web reader, with quote-mcp's quotes as highlights (Stage 5, src/quoteMcp.ts):
 *   POST /admin/readings/<uuid>/quotes        saves a selection to quote-mcp
 *   POST /admin/readings/<uuid>/quotes/<id>   moves a quote's ends to where its highlight's handles were dragged
 * A highlight opens the quote in quote-mcp's admin (/admin/quotes/<id> redirects there), to edit or delete.
 */

const READER = readerParts({
  path: "^/admin/readings/([^/]+)/read$",
  pagesUrl: "/admin/readings/{id}/pages",
  backUrl: "/admin/readings/{id}",
  saveUrl: "/admin/readings/{id}/quotes",
  adjustUrl: "/admin/readings/{id}/quotes/{quote}",
  quoteUrl: "/admin/quotes/{quote}",
});
const READER_CSP = cspWithScript(READER.script);

const ITEM_TYPES = [
  "webpage",
  "blogPost",
  "magazineArticle",
  "newspaperArticle",
  "bookSection",
  "document",
  "forumPost",
  "report",
  "manuscript",
  "journalArticle",
  "book",
];

const zoteroLibraryPath = (lib: string) => (lib.startsWith("groups/") ? lib : "library");
const zoteroSelectUrl = (s: Stores, key: string) =>
  `zotero://select/${zoteroLibraryPath(s.config.zotero.library)}/items/${encodeURIComponent(key)}`;

const FORMAT_MIME: Record<string, string> = {
  pdf: "application/pdf",
  html: "text/html; charset=utf-8",
  md: "text/markdown; charset=utf-8",
  epub: "application/epub+zip",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
};

function safeDownloadFilename(raw: string | null | undefined, uuid: string, format: string): string {
  const base = raw ? basename(raw).replace(/[^\x20-\x7e]+/g, "_").replace(/["\\;]/g, "_").trim() : "";
  return base && base !== "." && base !== ".." ? base : `${uuid}.${format}`;
}

function qualityBadge(rating: QualityRating): string {
  if (rating === "clean") return badge("clean", "good");
  if (rating === "fair") return badge("fair", "warn");
  return badge("noisy", "bad");
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function renderReadingsList(stores: Stores, url: URL, actor: string): string {
  const q = url.searchParams.get("q")?.trim() ?? "";
  const fmt = url.searchParams.get("format")?.trim() ?? "";
  const itemType = url.searchParams.get("item_type")?.trim() ?? "";
  const venue = url.searchParams.get("venue")?.trim() ?? "";
  const coverage = url.searchParams.get("coverage")?.trim() ?? "";
  const linked = url.searchParams.get("linked")?.trim() ?? "";
  const labelSource = url.searchParams.get("label_source")?.trim() ?? "";
  const indexStatus = url.searchParams.get("index_status")?.trim() ?? "";
  const qualityFilter = url.searchParams.get("quality")?.trim() ?? "";
  const yearParam = url.searchParams.get("year")?.trim() ?? "";
  const pageNum = Math.max(1, Number(url.searchParams.get("page") ?? "1") || 1);
  const perPage = 50;

  const active = stores.data
    .prepare("SELECT * FROM readings WHERE status = 'active' ORDER BY updated_at DESC")
    .all() as ReadingRow[];
  const filesMap = new Map(
    (stores.index.prepare("SELECT * FROM files").all() as FileRow[]).map((f) => [f.reading_uuid.toLowerCase(), f]),
  );

  // Optional FTS5 match set when q is provided
  let ftsHits: Set<string> | null = null;
  if (q) {
    const expr = buildFtsQuery(q);
    if (expr) {
      const uuids = stores.index
        .prepare("SELECT DISTINCT reading_uuid FROM passages WHERE passages MATCH ?")
        .pluck()
        .all(expr) as string[];
      ftsHits = new Set(uuids.map((u) => u.toLowerCase()));
    }
  }

  const allVenues = new Set<string>();
  const allTypes = new Set<string>();
  const allYears = new Set<number>();

  const rows = active
    .map((r) => {
      const eff = resolveEffectiveReading(stores.data, stores.index, r);
      const file = filesMap.get(r.uuid.toLowerCase()) ?? null;
      const quality = parseQualityReport(file?.quality);
      if (eff.venue) allVenues.add(eff.venue);
      allTypes.add(eff.itemType);
      if (eff.year) allYears.add(eff.year);
      return { r, eff, file, quality };
    })
    .filter(({ r, eff, file, quality }) => {
      if (fmt && r.format !== fmt) return false;
      if (itemType && eff.itemType !== itemType) return false;
      if (venue && (eff.venue ?? "") !== venue) return false;
      if (coverage && r.coverage !== coverage) return false;
      if (linked === "filed" && eff.links.length === 0) return false;
      if (linked === "unfiled" && eff.links.length > 0) return false;
      if (labelSource && (file?.label_source ?? "none") !== labelSource) return false;
      if (indexStatus && (file?.status ?? "unindexed") !== indexStatus) return false;
      if (qualityFilter && (quality?.rating ?? "") !== qualityFilter) return false;
      if (yearParam && String(eff.year ?? "") !== yearParam) return false;
      if (q) {
        const ql = q.toLowerCase();
        const metaHay = `${eff.title} ${formatAuthorsDisplay(eff.authors)} ${eff.venue ?? ""} ${eff.citekey} ${r.uuid}`.toLowerCase();
        if (!metaHay.includes(ql) && !ftsHits?.has(r.uuid.toLowerCase())) return false;
      }
      return true;
    });

  const total = rows.length;
  const totalPages = Math.max(1, Math.ceil(total / perPage));
  const clampedPage = Math.min(pageNum, totalPages);
  const slice = rows.slice((clampedPage - 1) * perPage, clampedPage * perPage);

  const option = (val: string, label: string, selected: string) =>
    `<option value="${esc(val)}"${val === selected ? " selected" : ""}>${esc(label)}</option>`;

  const filterBar = `<form method="get" action="/admin/readings" class="filters">
    <input type="search" name="q" value="${esc(q)}" placeholder="Search text, title, author, venue, citekey…">
    <select name="format">
      ${option("", "All formats", fmt)}
      ${["pdf", "html", "md", "epub", "docx"].map((f) => option(f, f.toUpperCase(), fmt)).join("")}
    </select>
    <select name="item_type">
      ${option("", "All types", itemType)}
      ${[...allTypes].sort().map((t) => option(t, t, itemType)).join("")}
    </select>
    ${allVenues.size ? `<select name="venue">
      ${option("", "All venues", venue)}
      ${[...allVenues].sort().map((v) => option(v, shortTitle(v, 36), venue)).join("")}
    </select>` : ""}
    <select name="coverage">
      ${option("", "Full & excerpts", coverage)}
      ${option("full", "Full works", coverage)}
      ${option("excerpt", "Excerpts", coverage)}
    </select>
    <select name="linked">
      ${option("", "Filed & unfiled", linked)}
      ${option("filed", "Linked in Zotero", linked)}
      ${option("unfiled", "Unfiled", linked)}
    </select>
    <select name="label_source">
      ${option("", "All label sources", labelSource)}
      ${["pinned", "pdf", "inferred", "zotero_pages", "file", "unpaginated", "none"].map((s) => option(s, s, labelSource)).join("")}
    </select>
    <select name="index_status">
      ${option("", "All index states", indexStatus)}
      ${["indexed", "no_text", "failed", "missing", "unindexed"].map((s) => option(s, s, indexStatus)).join("")}
    </select>
    <select name="quality">
      ${option("", "All quality", qualityFilter)}
      ${["noisy", "fair", "clean"].map((s) => option(s, s, qualityFilter)).join("")}
    </select>
    <select name="year">
      ${option("", "All years", yearParam)}
      ${[...allYears].sort((a, b) => b - a).map((y) => option(String(y), String(y), yearParam)).join("")}
    </select>
    <button type="submit" class="primary">Filter</button>
    ${q || fmt || itemType || venue || coverage || linked || labelSource || indexStatus || qualityFilter || yearParam ? `<a href="/admin/readings">Reset</a>` : ""}
  </form>`;

  const tableRows = slice.length
    ? slice
        .map(({ r, eff, file, quality }) => {
          const readable = file?.status === "indexed" && (file.page_count ?? 0) > 0;
          return `<tr>
            <td>
              <a href="/admin/readings/${encodeURIComponent(r.uuid)}"><strong>${esc(shortTitle(eff.title, 72))}</strong></a>
              <div class="note">${esc(formatAuthorsDisplay(eff.authors) || "No author")}${eff.year ? ` · ${eff.year}` : ""}${eff.venue ? ` · ${esc(eff.venue)}` : ""}</div>
              <div class="note"><code>${esc(eff.citekey)}</code> (${esc(eff.citekeySource)})${r.coverage === "excerpt" ? ` · ${badge("excerpt")}${r.excerpt_range ? ` ${esc(r.excerpt_range)}` : ""}` : ""}</div>
            </td>
            <td><code>${esc(r.format)}</code><div class="note">${esc(eff.itemType)}</div></td>
            <td class="num">${file?.page_count !== null && file?.page_count !== undefined ? num(file.page_count) : "—"}<div class="note">${esc(file?.page_kind ?? "")}</div></td>
            <td>${file?.label_source ? badge(file.label_source) : badge(file?.status ?? "unindexed", "warn")}</td>
            <td>${quality ? `${qualityBadge(quality.rating)}<div class="note">${quality.score}/100${quality.ocr_provenance ? ` · ${esc(quality.ocr_provenance)}` : ""}</div>` : `<span class="note">—</span>`}</td>
            <td>${eff.links.length ? eff.links.map((l) => `${badge(l.relation === "excerpt_of" ? "excerpt_of" : "filed", "good")} <code>${esc(l.zotero_key)}</code>`).join("<br>") : badge("unfiled", "warn")}</td>
            <td>${readable ? `<a href="/admin/readings/${encodeURIComponent(r.uuid)}/read">Read</a>` : file?.status === "no_text" ? badge("no text", "warn") : file?.status === "failed" || file?.status === "missing" ? badge(file.status, "bad") : `<span class="note">${esc(file?.status ?? "unindexed")}</span>`}</td>
          </tr>`;
        })
        .join("")
    : `<tr><td colspan="7" class="empty">No readings match these filters.</td></tr>`;

  const pageHref = (p: number) => {
    const next = new URLSearchParams(url.searchParams);
    next.set("page", String(p));
    return `/admin/readings?${next}`;
  };
  const pager =
    totalPages > 1
      ? `<div class="pager">
          ${clampedPage > 1 ? `<a href="${esc(pageHref(clampedPage - 1))}">← Previous</a>` : ""}
          <span>Page ${clampedPage} of ${totalPages} (${num(total)} readings)</span>
          ${clampedPage < totalPages ? `<a href="${esc(pageHref(clampedPage + 1))}">Next →</a>` : ""}
        </div>`
      : "";

  const body = `<h1>Readings (${num(total)})</h1>
    <p class="sub">Archived short readings and book excerpts searchable via readings-mcp.</p>
    ${filterBar}
    <div class="scroll">
      <table>
        <thead><tr><th>Reading</th><th>Format</th><th class="num">Pages</th><th>Labels</th><th>Quality</th><th>Zotero</th><th></th></tr></thead>
        <tbody>${tableRows}</tbody>
      </table>
    </div>
    ${pager}`;

  return renderAdminPage({
    title: "Readings",
    current: "/admin/readings",
    actor,
    notice: url.searchParams.get("notice"),
    error: url.searchParams.get("error"),
  }, body);
}

function renderReadingDetail(stores: Stores, uuid: string, url: URL, actor: string): string | null {
  let resolved;
  try {
    resolved = resolveReading(stores, uuid);
  } catch (err) {
    if (err instanceof ToolError) return null;
    throw err;
  }
  const { reading: r, effective: eff, file } = resolved;
  const readable = file?.status === "indexed" && (file.page_count ?? 0) > 0;
  const pinnedCite = stores.data.prepare("SELECT citekey FROM citekeys WHERE reading_uuid = ?").pluck().get(r.uuid) as string | undefined;
  const pinRow = stores.data.prepare("SELECT ranges, unpaginated FROM label_pins WHERE reading_uuid = ?").get(r.uuid) as
    | { ranges: string; unpaginated: number }
    | undefined;
  const numbering = file?.numbering ? (JSON.parse(file.numbering) as { inferred?: { suggested_pin?: { file_page: number; page_label: string } }; unpaginated_hint?: boolean; notes?: string[] }) : null;
  const quality = parseQualityReport(file?.quality);

  // Recent/searchable Zotero items for autocomplete datalist (books & articles)
  const zotChoices = stores.index
    .prepare("SELECT key, item_type, title, year, citekey FROM zotero_items WHERE trashed = 0 ORDER BY version DESC LIMIT 300")
    .all() as { key: string; item_type: string; title: string; year: number | null; citekey: string | null }[];

  const zotDatalist = `<datalist id="zotero-items">${zotChoices
    .map((z) => `<option value="${esc(z.key)}">${esc(`[${z.item_type}] ${shortTitle(z.title, 60)}${z.year ? ` (${z.year})` : ""}${z.citekey ? ` · ${z.citekey}` : ""}`)}</option>`)
    .join("")}</datalist>`;

  const localAuthors = JSON.parse(r.authors || "[]") as { family?: string; given?: string; literal?: string }[];
  const authorsText = formatAuthorsForInput(localAuthors);

  const outlineRows = stores.index
    .prepare("SELECT level, title, start_page FROM outline WHERE reading_uuid = ? ORDER BY ord LIMIT 80")
    .all(r.uuid) as { level: number; title: string; start_page: number | null }[];

  const labelsCard =
    r.format === "pdf"
      ? `<section class="card">
          <h2>PDF Page Labels</h2>
          <p class="note">
            Current source: ${badge(file?.label_source ?? "none")}
            ${pinRow ? (pinRow.unpaginated ? " · pinned unpaginated" : ` · pinned ranges: <code>${esc(pinRow.ranges)}</code>`) : ""}
            ${numbering?.unpaginated_hint ? " · <strong>unpaginated_hint</strong> (check a page before pinning)" : ""}
          </p>
          ${numbering?.inferred?.suggested_pin ? `<p class="note">Inferred suggestion: file page <code>${numbering.inferred.suggested_pin.file_page}</code> = printed <code>${esc(numbering.inferred.suggested_pin.page_label)}</code></p>` : ""}
          <form method="post" action="/admin/readings/${encodeURIComponent(r.uuid)}/labels" class="actions">
            <label class="note">File page <input type="number" name="file_page" min="1" max="${file?.page_count ?? 9999}" value="${numbering?.inferred?.suggested_pin?.file_page ?? 1}" style="width:80px"></label>
            <label class="note">Printed label <input type="text" name="page_label" value="${esc(numbering?.inferred?.suggested_pin?.page_label ?? "1")}" placeholder="e.g. 82 or xii" style="width:110px"></label>
            <button type="submit" name="mode" value="pin" class="primary">Pin labels</button>
            <button type="submit" name="mode" value="unpaginated">Mark unpaginated</button>
            ${pinRow ? `<button type="submit" name="mode" value="clear">Clear pin</button>` : ""}
          </form>
        </section>`
      : "";

  const archiveUrl = archiveUrlFor(stores.config.archiveUrl, r);
  const catalogueUrl =
    stores.config.public?.url &&
    !r.public_exclude &&
    !isExcludedByZoteroTag(eff.links, stores.config.public.excludeTags)
      ? `${stores.config.public.url}/readings/${encodeURIComponent(r.uuid)}`
      : null;

  const ocrJob = getOcrJob(r.uuid);
  const ocrAvailable = r.format === "pdf" && isOcrAvailable(stores.config.ocrPath);
  const geminiCfg = stores.config.gemini;
  const geminiModels = geminiCfg
    ? Array.from(new Set([geminiCfg.model, ...RECOMMENDED_GEMINI_MODELS]))
    : [];

  const ocrBanner =
    ocrJob?.status === "running"
      ? `<div class="banner warn">
          <strong>${ocrJob.engine === "gemini" ? `Gemini Vision OCR (${esc(ocrJob.model ?? "gemini")})` : "Local OCR"} is running in the background</strong>${ocrJob.progress ? ` — ${esc(ocrJob.progress)}` : ""} (started ${esc(ocrJob.started_at.slice(11, 19))} UTC).
          Refresh this page in a few seconds to check progress.
          <div style="margin-top:8px"><a class="button" href="/admin/readings/${encodeURIComponent(r.uuid)}">Refresh status</a></div>
        </div>`
      : ocrJob?.status === "error"
        ? `<div class="banner err"><strong>Last OCR run failed:</strong> ${esc(ocrJob.error ?? "Unknown error")}</div>`
        : ocrJob?.status === "done" && ocrJob.message && !url.searchParams.get("notice")
          ? `<div class="banner ${file?.status === "indexed" && !ocrJob.public_error ? "ok" : "warn"}">${esc(ocrJob.message)}</div>`
          : "";

  const qualityCard =
    quality || (r.format === "pdf" && geminiCfg)
      ? `<section class="card">
          <h2>Text Quality &amp; Transcription</h2>
          ${
            quality
              ? `<p class="note">
                  ${qualityBadge(quality.rating)} <strong>${quality.score}/100</strong>
                  ${quality.ocr_provenance ? ` · source: <code>${esc(quality.ocr_provenance)}</code>` : ""}
                  · ${num(quality.words_checked)} words checked, ${num(quality.suspect_count)} suspect (${(quality.suspect_rate * 100).toFixed(1)}%)
                  ${quality.unreadable_chars ? ` · ${num(quality.unreadable_chars)} unreadable chars` : ""}
                  ${quality.dropped_ligature_words ? ` · ${num(quality.dropped_ligature_words)} dropped-ligature words` : ""}
                </p>
                ${
                  quality.worst_pages.length
                    ? `<p class="note">Noisiest pages: ${quality.worst_pages
                        .map((p) => `p.&nbsp;${p.page}${p.label ? ` (${esc(p.label)})` : ""}: ${p.suspects}`)
                        .join(" · ")}</p>`
                    : ""
                }
                ${
                  quality.suspect_samples.length
                    ? `<p class="note">Sample suspect tokens: ${quality.suspect_samples
                        .map((s) => `<code>${esc(s.token)}</code> (p.&nbsp;${s.page})`)
                        .join(", ")}</p>`
                    : ""
                }`
              : `<p class="note">No indexed text yet.</p>`
          }
          ${
            quality?.transcription
              ? `<p class="note">
                  Active canonical transcription: <code>${esc(quality.transcription.engine)}${quality.transcription.model ? ` / ${esc(quality.transcription.model)}` : ""}</code>
                  (${num(quality.transcription.pages)} pages, saved ${esc(quality.transcription.created_at.slice(0, 16).replace("T", " "))} UTC).
                </p>
                <form method="post" action="/admin/readings/${encodeURIComponent(r.uuid)}/clear-transcription" class="actions">
                  <button type="submit"${ocrJob?.status === "running" ? " disabled" : ""}>Revert to PDF text</button>
                </form>`
              : ""
          }
          ${
            r.format === "pdf" && geminiCfg && ocrJob?.status !== "running"
              ? `<form method="post" action="/admin/readings/${encodeURIComponent(r.uuid)}/vision-ocr" class="actions" style="margin-top:10px">
                  <select name="model" aria-label="Gemini model">
                    ${geminiModels.map((m) => `<option value="${esc(m)}"${m === geminiCfg.model ? " selected" : ""}>${esc(m)}</option>`).join("")}
                  </select>
                  <button type="submit" class="${quality?.rating === "noisy" || quality?.rating === "fair" || file?.status === "no_text" ? "primary" : ""}">Transcribe with Gemini Vision</button>
                </form>
                <p class="note">Renders each PDF page as an image and transcribes verbatim into <code>data.db</code>, preserving printed page boundaries and keeping the original PDF untouched.</p>`
              : r.format === "pdf" && !geminiCfg && (quality?.rating === "noisy" || quality?.rating === "fair")
                ? `<p class="note">Set <code>GEMINI_API_KEY</code> (or <code>READINGS_GEMINI_API_KEY</code>) to enable one-click Gemini Vision transcription, or upload a cleaner copy under File &amp; Provenance below.</p>`
                : ""
          }
        </section>`
      : "";

  const noTextNotice =
    file?.status === "no_text" && ocrJob?.status !== "running"
      ? r.format === "pdf"
        ? `<div class="banner warn">
            <strong>No embedded text layer (scanned images only).</strong>
            This PDF cannot be searched, quoted, opened in the Reader, or included in <code>holdings-mcp</code>'s indexed feed until it has OCR text.
            ${
              ocrAvailable
                ? `${
                    stores.config.paperless
                      ? `Run local OCR in place (keeps this reading's UUID, metadata, and links), or send it through Paperless-ngx (tagged <code>${esc(stores.config.paperless.tag)}</code>).`
                      : `Run local OCR in place (keeps this reading's UUID, metadata, and links), or upload an OCR copy and archive this one.`
                  }
                  <form method="post" action="/admin/readings/${encodeURIComponent(r.uuid)}/ocr" style="margin-top:8px">
                    <button type="submit" class="primary">Run OCR now</button>
                  </form>`
                : stores.config.paperless
                  ? `Send it through Paperless-ngx (tagged <code>${esc(stores.config.paperless.tag)}</code>) to produce an OCR PDF/A automatically, or run <code>ocrmypdf</code> locally, upload the OCR copy, and archive this one.`
                  : `Run <code>ocrmypdf</code> locally, upload the OCR copy, and archive this one.`
            }
          </div>`
        : `<div class="banner warn">
            <strong>No extractable text found.</strong>
            This <code>${esc(r.format.toUpperCase())}</code> file yielded no body text during extraction, so it cannot be searched, quoted, opened in the Reader, or included in <code>holdings-mcp</code>'s indexed feed. Check the source file, upload a complete copy, and archive this one.
          </div>`
      : "";

  const body = `<p class="sub"><a href="/admin/readings">← Readings</a></p>
    <h1>${esc(eff.title)}</h1>
    <p class="sub">
      ${esc(formatAuthorsDisplay(eff.authors) || "No authors")}${eff.year ? ` · ${eff.year}` : ""}${eff.venue ? ` · ${esc(eff.venue)}` : ""}
      · <code>${esc(eff.key)}</code>
    </p>
    ${ocrBanner}
    ${noTextNotice}
    <div class="actions">
      ${readable ? `<a class="button primary" href="/admin/readings/${encodeURIComponent(r.uuid)}/read">Open in Reader</a>` : ""}
      ${eff.links.map((l) => `<a class="button" href="${esc(zoteroSelectUrl(stores, l.zotero_key))}">Show ${esc(l.zotero_key)} in Zotero</a>`).join("")}
      ${eff.url && /^https?:\/\//i.test(eff.url) ? `<a class="button" href="${esc(eff.url)}" target="_blank" rel="noopener noreferrer">Source URL ↗</a>` : ""}
      ${catalogueUrl ? `<a class="button" href="${esc(catalogueUrl)}" target="_blank" rel="noopener noreferrer">Catalogue ↗</a>` : ""}
      ${archiveUrl ? `<a class="button" href="${esc(archiveUrl)}" target="_blank" rel="noopener noreferrer">Public archive ↗</a>` : ""}
    </div>

    <div class="two-col">
      <section class="card">
        <h2>Metadata</h2>
        <form method="post" action="/admin/readings/${encodeURIComponent(r.uuid)}/edit" class="form-grid">
          <label for="f-title">Title</label>
          <input id="f-title" type="text" name="title" value="${esc(r.title)}" required>

          <label for="f-authors">Authors</label>
          <input id="f-authors" type="text" name="authors" value="${esc(authorsText)}" placeholder="Jane Doe; {Organization Name}">

          <label for="f-date">Date</label>
          <input id="f-date" type="text" name="date" value="${esc(r.date ?? "")}" placeholder="YYYY-MM-DD or YYYY">

          <label for="f-year">Year</label>
          <input id="f-year" type="number" name="year" value="${r.year ?? ""}" placeholder="2025">

          <label for="f-venue">Venue / Book</label>
          <input id="f-venue" type="text" name="venue" value="${esc(r.venue ?? "")}" placeholder="Publication, site, or parent book">

          <label for="f-url">URL</label>
          <input id="f-url" type="url" name="url" value="${esc(r.url ?? "")}">

          <label for="f-type">Item type</label>
          <select id="f-type" name="item_type">
            ${ITEM_TYPES.map((t) => `<option value="${t}"${t === r.item_type ? " selected" : ""}>${t}</option>`).join("")}
          </select>

          <label for="f-cov">Coverage</label>
          <select id="f-cov" name="coverage">
            <option value="full"${r.coverage === "full" ? " selected" : ""}>full</option>
            <option value="excerpt"${r.coverage === "excerpt" ? " selected" : ""}>excerpt (shelf-book scan / partial)</option>
          </select>

          <label for="f-exr">Excerpt range</label>
          <input id="f-exr" type="text" name="excerpt_range" value="${esc(r.excerpt_range ?? "")}" placeholder="e.g. chap. 4, pp. 82–115">

          <label for="f-pgr">Pages range</label>
          <input id="f-pgr" type="text" name="pages_range" value="${esc(r.pages_range ?? "")}" placeholder="e.g. 82-115">

          <label for="f-notes">Notes</label>
          <textarea id="f-notes" name="notes" rows="3">${esc(r.notes ?? "")}</textarea>

          <label>Public sites</label>
          <div style="display:flex;flex-direction:column;gap:6px;padding-top:4px;font-size:0.88rem">
            <label style="padding:0;color:var(--text)"><input type="checkbox" name="public_exclude" value="1"${r.public_exclude ? " checked" : ""} style="width:auto;margin-right:6px">Exclude from public catalogue (<code>readings.majerus.us</code>)</label>
            <label style="padding:0;color:var(--text)"><input type="checkbox" name="public_archive" value="1"${r.public_archive ? " checked" : ""} style="width:auto;margin-right:6px">Opt into public-domain / open-license archive (<code>readings.linkcite.org</code>)</label>
          </div>

          <label for="f-rights">Rights / license</label>
          <input id="f-rights" type="text" name="rights_note" value="${esc(r.rights_note ?? "")}" placeholder="Required for public archive (e.g. Public domain, CC BY 4.0)">

          <span></span>
          <div><button type="submit" class="primary">Save metadata</button></div>
        </form>
      </section>

      <div>
        <section class="card">
          <h2>Citekey &amp; Zotero Links</h2>
          <p class="note">Effective citekey: <code>${esc(eff.citekey)}</code> (${esc(eff.citekeySource)})</p>
          <form method="post" action="/admin/readings/${encodeURIComponent(r.uuid)}/zotero" class="actions">
            <input type="text" name="citekey" value="${esc(pinnedCite ?? "")}" placeholder="Pin citekey (e.g. doe2025notes)" style="flex:1">
            <button type="submit" name="action" value="pin_citekey" class="primary">Pin</button>
            ${pinnedCite ? `<button type="submit" name="action" value="clear_citekey">Clear</button>` : ""}
          </form>

          <h3 style="margin-top:16px">Linked Zotero Items</h3>
          ${
            eff.links.length
              ? `<ul>${eff.links
                  .map(
                    (l) => `<li>
                      <code>${esc(l.zotero_key)}</code> ${badge(l.relation)}
                      ${l.item ? `— ${esc(l.item.title)}${l.item.citekey ? ` (<code>${esc(l.item.citekey)}</code>)` : ""}` : ""}
                      <form method="post" action="/admin/readings/${encodeURIComponent(r.uuid)}/zotero" style="display:inline;margin-left:6px">
                        <input type="hidden" name="unlink_key" value="${esc(l.zotero_key)}">
                        <button type="submit" name="action" value="unlink" style="padding:2px 7px;font-size:12px">Unlink</button>
                      </form>
                    </li>`,
                  )
                  .join("")}</ul>`
              : `<p class="note">Not linked to Zotero yet. File it on <a href="/admin/intake">Intake</a> or link an existing item (including a parent shelf <code>book</code>) below.</p>`
          }

          <form method="post" action="/admin/readings/${encodeURIComponent(r.uuid)}/zotero" class="actions">
            ${zotDatalist}
            <input type="text" name="zotero_key" list="zotero-items" placeholder="Zotero key (8 chars)" style="flex:1" required>
            <select name="relation">
              <option value="same">same work</option>
              <option value="excerpt_of"${r.coverage === "excerpt" ? " selected" : ""}>excerpt_of (parent book)</option>
            </select>
            <button type="submit" name="action" value="link">Link</button>
          </form>
        </section>

        ${labelsCard}

        ${qualityCard}

        <section class="card">
          <h2>File &amp; Provenance</h2>
          <dl class="entry">
            <dt>Format</dt><dd><code>${esc(r.format)}</code> (${formatBytes(r.bytes)})</dd>
            <dt>Index</dt><dd>${badge(file?.status ?? "unindexed")}${file?.page_count ? ` · ${num(file.page_count)} ${esc(file.page_kind)}s` : ""}${file?.error ? ` · <span style="color:var(--danger)">${esc(file.error)}</span>` : ""}</dd>
            <dt>Label source</dt><dd>${file?.label_source ? badge(file.label_source) : "—"}</dd>
            <dt>SHA-256</dt><dd><code>${esc(r.sha256)}</code></dd>
            <dt>Original file</dt><dd>${esc(r.original_filename ?? r.file_path)}</dd>
            <dt>Source</dt><dd><code>${esc(r.source_kind)}</code>${r.source_ref ? ` · ${esc(r.source_ref)}` : ""}</dd>
            <dt>Created</dt><dd>${esc(r.created_at)}</dd>
          </dl>
          <div class="actions" style="margin-top:12px">
            <a class="button" href="/admin/readings/${encodeURIComponent(r.uuid)}/file">Download file</a>
          </div>
          <form method="post" action="/admin/readings/${encodeURIComponent(r.uuid)}/replace" enctype="multipart/form-data" class="actions" style="margin-top:10px">
            <input type="file" name="file" accept=".pdf,.html,.htm,.md,.markdown,.epub,.docx" required style="flex:1;min-width:180px">
            <button type="submit"${ocrJob?.status === "running" ? " disabled" : ""}>Replace file in place</button>
          </form>
          <p class="note">Replaces this reading's file while keeping its UUID, metadata, Zotero links, and permalink, then re-indexes and re-anchors quotes.</p>
          <form method="post" action="/admin/readings/${encodeURIComponent(r.uuid)}/archive" style="margin-top:12px">
            <button type="submit" class="danger"${ocrJob?.status === "running" ? " disabled" : ""}>Archive reading</button>
          </form>
        </section>
      </div>
    </div>

    ${
      outlineRows.length
        ? `<section class="card">
            <h2>Outline (${outlineRows.length})</h2>
            <ul style="list-style:none;padding-left:0;margin:0;font-size:0.9rem">
              ${outlineRows
                .map(
                  (o) => `<li style="padding:2px 0 2px ${(Math.max(1, o.level) - 1) * 16}px">
                    ${readable && o.start_page !== null ? `<a href="/admin/readings/${encodeURIComponent(r.uuid)}/read#p=${o.start_page + 1}">${esc(o.title)}</a>` : esc(o.title)}
                  </li>`,
                )
                .join("")}
            </ul>
          </section>`
        : ""
    }`;

  return renderAdminPage({
    title: shortTitle(eff.title, 48),
    current: "/admin/readings",
    actor,
    notice: url.searchParams.get("notice"),
    error: url.searchParams.get("error"),
  }, body);
}

async function buildReaderPages(stores: Stores, uuid: string, params: URLSearchParams): Promise<ReaderPagesResponse | null> {
  let resolved;
  try {
    resolved = resolveReading(stores, uuid);
  } catch (err) {
    if (err instanceof ToolError) return null;
    throw err;
  }
  const { reading: r, effective: eff, file } = resolved;
  if (!file || file.status !== "indexed" || !file.page_count) return null;

  const pageCount = file.page_count;
  const defaultCount = file.page_kind === "location" ? 40 : 4;
  const maxCount = file.page_kind === "location" ? 120 : 20;
  const { start, end } = readerRange(pageCount, params.get("start"), params.get("count") ?? defaultCount, maxCount);

  const pageRows = stores.index
    .prepare(
      "SELECT page_index, label, section, separator_before, text FROM pages WHERE reading_uuid = ? AND page_index BETWEEN ? AND ? ORDER BY page_index ASC",
    )
    .all(r.uuid, start - 1, end - 1) as {
    page_index: number;
    label: string | null;
    section: string | null;
    separator_before: string | null;
    text: string;
  }[];

  const outlineRows = stores.index
    .prepare("SELECT level, title, start_page FROM outline WHERE reading_uuid = ? AND start_page IS NOT NULL ORDER BY ord ASC")
    .all(r.uuid) as { level: number; title: string; start_page: number }[];

  return {
    title: eff.title,
    authors: eff.authors.map((a) => (a.literal ? a.literal : [a.given, a.family].filter(Boolean).join(" "))).filter(Boolean),
    page_count: pageCount,
    page_kind: file.page_kind,
    outline: outlineRows.map((o) => ({ level: o.level, title: o.title, page: o.start_page + 1 })),
    start,
    end,
    pages: pageRows.map((p) => ({
      page: p.page_index + 1,
      label: labelToSend(p.label, file.label_source),
      section: p.section,
      text: p.text,
      ...(p.separator_before !== null ? { separator_before: p.separator_before } : {}),
    })),
    ...(await quotesFor(stores, r.uuid, start - 1, end - 1)),
    citekey: eff.citekey,
    format: r.format,
    label_source: file.label_source,
  };
}

/** The Reader's highlights: the reading's quotes from quote-mcp, or none, with why, when it can't be asked. */
async function quotesFor(stores: Stores, uuid: string, from: number, to: number) {
  const base = stores.config.quoteMcpUrl;
  if (!base) return { quotes: [], quote_tags: [], quotes_error: "quote-mcp isn't set up here (READINGS_QUOTE_MCP_URL)." };
  try {
    const { quotes, tags, site } = await readerQuotes(stores, base, uuid, from, to);
    return { quotes, quote_tags: tags, ...(site ? { public_site: site } : {}) };
  } catch (error) {
    if (error instanceof QuoteMcpError) return { quotes: [], quote_tags: [], quotes_error: error.message };
    throw error;
  }
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buf.length;
    if (size > 64 * 1024) return null;
    chunks.push(buf);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    return null;
  }
}

/** Whether these are a quote's ends: whole pages from 1, and whole offsets from 0. */
function isEnds(at: unknown): at is ReaderAdjustRequest["at"] {
  if (typeof at !== "object" || at === null) return false;
  const { start_page, start_offset, end_page, end_offset } = at as Record<string, unknown>;
  const from = (n: unknown, least: number) => Number.isSafeInteger(n) && (n as number) >= least;
  return from(start_page, 1) && from(start_offset, 0) && from(end_page, 1) && from(end_offset, 0);
}

/**
 * The Reader's save (no quote id) or its move of a saved quote's ends (quote id): checked and saved by quote-mcp as
 * the person signed in, as papers-mcp's Reader does.
 */
async function readerQuoteAction(stores: Stores, id: string, quote: number | null, body: unknown, by: string): Promise<{ status: number; body: unknown }> {
  const no = (status: number, reason: string) => ({ status, body: { saved: false, reason, error: reason } });
  const base = stores.config.quoteMcpUrl;
  if (!base) return no(503, "Saving quotes needs quote-mcp (READINGS_QUOTE_MCP_URL).");
  let uuid: string;
  try {
    const resolved = resolveReading(stores, id);
    if (resolved.file?.status !== "indexed") return no(404, "This reading has no indexed text.");
    uuid = resolved.reading.uuid;
  } catch (err) {
    if (err instanceof ToolError) return no(404, "Reading not found.");
    throw err;
  }
  const b = (typeof body === "object" && body !== null ? body : {}) as Record<string, unknown>;
  try {
    if (quote === null) {
      if (typeof b.text !== "string" || !b.text.trim()) return no(400, "Send the text to save.");
      return {
        status: 200,
        body: await saveReaderQuote(stores, base, uuid, {
          text: b.text, ...(Number.isInteger(b.page) ? { page: b.page as number } : {}), ...(typeof b.comment === "string" && b.comment ? { comment: b.comment } : {}),
          ...(Array.isArray(b.tags) ? { tags: b.tags.map(String) } : {}), ...(typeof b.request_id === "string" ? { request_id: b.request_id } : {}),
        }, by),
      };
    }
    if (typeof b.text !== "string" || !b.text.trim() || typeof b.was !== "string" || !b.was.trim()) return no(400, "Send text and was: the words between the new ends, and those highlighted before.");
    if (!isEnds(b.at)) return no(400, "Send at: { start_page, start_offset, end_page, end_offset }, pages from 1.");
    const answer = await adjustReaderQuote(stores, base, uuid, quote, { text: b.text, was: b.was, at: b.at, request_id: typeof b.request_id === "string" ? b.request_id : "" }, by);
    return answer ? { status: 200, body: answer } : no(404, `Quote ${quote} isn't one of this reading's quotes.`);
  } catch (error) {
    if (error instanceof QuoteMcpError) return no(502, error.message);
    throw error;
  }
}

/** Handles `/admin/readings`, `/admin/readings/<uuid>`, `/read`, `/pages`, and edit POST routes. */
export async function handleReadingsRoute(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  stores: Stores,
  actor: string,
): Promise<boolean> {
  const pathname = url.pathname;
  const method = (req.method ?? "GET").toUpperCase();

  if (pathname === "/admin/readings" && method === "GET") {
    sendHtml(res, 200, renderReadingsList(stores, url, actor));
    return true;
  }

  const mRead = /^\/admin\/readings\/([^/]+)\/read$/.exec(pathname);
  if (mRead && method === "GET") {
    const id = decodeURIComponent(mRead[1]);
    let resolved;
    try {
      resolved = resolveReading(stores, id);
    } catch {
      sendHtml(res, 404, renderAdminPage({ title: "Not found", current: "/admin/readings", actor }, `<p class="empty">Reading not found: <code>${esc(id)}</code></p>`));
      return true;
    }
    if (!resolved.file || resolved.file.status !== "indexed" || !resolved.file.page_count) {
      sendHtml(
        res,
        404,
        renderAdminPage(
          { title: "Not readable", current: "/admin/readings", actor },
          `<p class="empty">This reading has no indexed text yet (status: ${esc(resolved.file?.status ?? "unindexed")}). <a href="/admin/readings/${encodeURIComponent(resolved.reading.uuid)}">Back to reading</a></p>`,
        ),
      );
      return true;
    }
    if (resolved.reading.uuid !== id) {
      redirect(res, `/admin/readings/${encodeURIComponent(resolved.reading.uuid)}/read`);
      return true;
    }
    const html = renderAdminPage(
      {
        title: shortTitle(resolved.effective.title, 48),
        current: "/admin/readings",
        actor,
        css: READER.css,
        script: READER.script,
      },
      READER.body,
    );
    sendHtml(res, 200, html, READER_CSP);
    return true;
  }

  const mQuote = /^\/admin\/readings\/([^/]+)\/quotes(?:\/(\d{1,15}))?$/.exec(pathname);
  if (mQuote) {
    if (method !== "POST") {
      sendJson(res, 405, { error: "POST a quote." });
      return true;
    }
    // Only from the Reader's own page, as JSON.
    if (!sameOrigin(req)) {
      sendJson(res, 403, { error: "Save from the Reader." });
      return true;
    }
    if (!String(req.headers["content-type"] ?? "").startsWith("application/json")) {
      sendJson(res, 415, { error: "Send JSON." });
      return true;
    }
    const answer = await readerQuoteAction(stores, decodeURIComponent(mQuote[1]), mQuote[2] ? Number(mQuote[2]) : null, await readJson(req), actor);
    sendJson(res, answer.status, answer.body);
    return true;
  }

  const mPages = /^\/admin\/readings\/([^/]+)\/pages$/.exec(pathname);
  if (mPages && method === "GET") {
    const id = decodeURIComponent(mPages[1]);
    const data = await buildReaderPages(stores, id, url.searchParams);
    if (!data) {
      sendJson(res, 404, { error: "Reading not found or not indexed." });
      return true;
    }
    sendJson(res, 200, data);
    return true;
  }

  const mFile = /^\/admin\/readings\/([^/]+)\/file$/.exec(pathname);
  if (mFile && method === "GET") {
    const id = decodeURIComponent(mFile[1]);
    let resolved;
    try {
      resolved = resolveReading(stores, id);
    } catch {
      sendHtml(res, 404, renderAdminPage({ title: "Not found", current: "/admin/readings", actor }, `<p class="empty">Reading not found: <code>${esc(id)}</code></p>`));
      return true;
    }
    const r = resolved.reading;
    const abs = absoluteFilePath(stores.config.filesDir, r.file_path);
    if (!existsSync(abs)) {
      sendHtml(res, 404, renderAdminPage({ title: "Missing file", current: "/admin/readings", actor }, `<p class="empty">Stored file is missing on disk.</p>`));
      return true;
    }
    const stat = statSync(abs);
    const dlName = safeDownloadFilename(r.original_filename, r.uuid, r.format);
    res.writeHead(200, {
      "content-type": FORMAT_MIME[r.format] ?? "application/octet-stream",
      "content-length": String(stat.size),
      "content-disposition": `attachment; filename="${dlName}"`,
      "x-content-type-options": "nosniff",
      "cache-control": "no-store",
    });
    const rs = createReadStream(abs);
    rs.on("error", () => {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
    rs.pipe(res);
    return true;
  }

  const mReplace = /^\/admin\/readings\/([^/]+)\/replace$/.exec(pathname);
  if (mReplace && method === "POST") {
    if (!sameOrigin(req)) {
      sendJson(res, 403, { error: "Cross-site or non-same-origin POST rejected." });
      return true;
    }
    const uuid = decodeURIComponent(mReplace[1]);
    const back = `/admin/readings/${encodeURIComponent(uuid)}`;
    try {
      const ct = String(req.headers["content-type"] ?? "");
      if (!ct.toLowerCase().includes("multipart/form-data")) {
        throw new ToolError("Expected multipart/form-data file upload.", "bad_upload");
      }
      const replaced = await streamMultipartFile(req, ct, (filename, stream) =>
        replaceReadingFileStream(stores, uuid, filename, stream, actor),
      );
      const canonicalBack = `/admin/readings/${encodeURIComponent(replaced.uuid)}`;
      const parts = [
        replaced.changed ? `Replaced file (${replaced.format.toUpperCase()}, ${formatBytes(replaced.bytes)}) and re-indexed.` : "Uploaded file matches current bytes; re-indexed.",
      ];
      if (replaced.anchors_reanchored > 0) parts.push(`${replaced.anchors_reanchored} quote anchor(s) re-anchored.`);
      if (replaced.anchors_orphaned > 0) parts.push(`${replaced.anchors_orphaned} quote anchor(s) orphaned.`);
      if (replaced.public_error) parts.push(`Public catalogue refresh failed: ${replaced.public_error}`);
      const qKey = replaced.public_error ? "error" : "notice";
      redirect(res, `${canonicalBack}?${qKey}=${encodeURIComponent(parts.join(" "))}`);
    } catch (err) {
      redirect(res, `${back}?error=${encodeURIComponent(err instanceof Error ? err.message : String(err))}`);
    }
    return true;
  }

  const mDetail = /^\/admin\/readings\/([^/]+)$/.exec(pathname);
  if (mDetail && method === "GET") {
    const id = decodeURIComponent(mDetail[1]);
    const html = renderReadingDetail(stores, id, url, actor);
    if (!html) {
      sendHtml(res, 404, renderAdminPage({ title: "Not found", current: "/admin/readings", actor }, `<p class="empty">Reading not found: <code>${esc(id)}</code></p>`));
      return true;
    }
    sendHtml(res, 200, html);
    return true;
  }

  const mAction = /^\/admin\/readings\/([^/]+)\/(edit|zotero|labels|archive|ocr|vision-ocr|clear-transcription)$/.exec(pathname);
  if (mAction && method === "POST") {
    if (!sameOrigin(req)) {
      sendJson(res, 403, { error: "Cross-site or non-same-origin POST rejected." });
      return true;
    }
    const uuid = decodeURIComponent(mAction[1]);
    const action = mAction[2];
    const back = `/admin/readings/${encodeURIComponent(uuid)}`;

    try {
      const form = await readForm(req);

      if (action === "edit") {
        const resolved = resolveReading(stores, uuid);
        const title = form.get("title")?.trim();
        if (!title) throw new ToolError("Title is required.");
        const rawAuthors = splitAuthorsInput(form.get("authors") ?? "");
        const authors = rawAuthors.map(parseAuthorName).filter((a): a is NonNullable<typeof a> => a !== null);
        const date = form.get("date")?.trim() || null;
        const yearStr = form.get("year")?.trim() ?? "";
        const year = yearStr ? Number(yearStr) : extractYear(date);
        if (year !== null && (!Number.isInteger(year) || year < 1000 || year > 2100)) {
          throw new ToolError(`Invalid year: ${yearStr}`);
        }
        const venue = form.get("venue")?.trim() || null;
        const itemUrl = form.get("url")?.trim() || null;
        if (itemUrl) {
          let parsed: URL;
          try { parsed = new URL(itemUrl); } catch { throw new ToolError(`Invalid URL: ${itemUrl}`); }
          if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
            throw new ToolError("URL must use http:// or https://.");
          }
        }
        const itemType = form.get("item_type")?.trim() || resolved.reading.item_type;
        const coverage = (form.get("coverage")?.trim() === "excerpt" ? "excerpt" : "full") as Coverage;
        const excerptRange = coverage === "excerpt" ? form.get("excerpt_range")?.trim() || null : null;
        const pagesRange = form.get("pages_range")?.trim() || null;
        const notes = form.get("notes")?.trim() || null;
        const publicExclude = form.get("public_exclude") === "1" ? 1 : 0;
        const publicArchive = form.get("public_archive") === "1" ? 1 : 0;
        const rightsNote = form.get("rights_note")?.trim() || null;
        if (publicArchive && publicExclude) {
          throw new ToolError("Cannot both exclude from public sites and opt into the public-domain archive.");
        }
        if (publicArchive && !rightsNote) {
          throw new ToolError("Provide a rights / license note before opting a reading into the public-domain archive.");
        }
        const ts = now();

        stores.data.transaction(() => {
          stores.data
            .prepare(`
              UPDATE readings SET
                title = ?, authors = ?, date = ?, year = ?, venue = ?, url = ?, item_type = ?,
                coverage = ?, excerpt_range = ?, pages_range = ?, notes = ?,
                public_exclude = ?, public_archive = ?, rights_note = ?, updated_at = ?
              WHERE uuid = ?
            `)
            .run(
              title,
              JSON.stringify(authors),
              date,
              year,
              venue,
              itemUrl,
              itemType,
              coverage,
              excerptRange,
              pagesRange,
              notes,
              publicExclude,
              publicArchive,
              rightsNote,
              ts,
              resolved.reading.uuid,
            );
          recordChange(stores.data, {
            kind: "reading_edited",
            source: "admin",
            reading_uuid: resolved.reading.uuid,
            title,
            detail: `type=${itemType}, coverage=${coverage}${publicExclude ? ", public_exclude=1" : ""}${publicArchive ? ", public_archive=1" : ""}`,
            actor,
          });
        })();
        redirect(res, `${back}?notice=${encodeURIComponent("Saved metadata.")}`);
        return true;
      }

      if (action === "zotero") {
        const sub = form.get("action") ?? "";
        if (sub === "pin_citekey") {
          const ck = form.get("citekey")?.trim();
          if (!ck) throw new ToolError("Enter a citekey to pin.");
          pinCitekey(stores, { reading: uuid, citekey: ck, actor });
          redirect(res, `${back}?notice=${encodeURIComponent(`Pinned citekey ${ck}.`)}`);
          return true;
        }
        if (sub === "clear_citekey") {
          pinCitekey(stores, { reading: uuid, clear: true, actor });
          redirect(res, `${back}?notice=${encodeURIComponent("Cleared pinned citekey.")}`);
          return true;
        }
        if (sub === "link") {
          const zKey = form.get("zotero_key")?.trim();
          if (!zKey) throw new ToolError("Enter a Zotero item key.");
          const relation = (form.get("relation") === "excerpt_of" ? "excerpt_of" : "same") as ZoteroRelation;
          pinCitekey(stores, { reading: uuid, zotero_key: zKey, relation, actor });
          tellQuotes(stores);
          redirect(res, `${back}?notice=${encodeURIComponent(`Linked Zotero item ${zKey.toUpperCase()} (${relation}).`)}`);
          return true;
        }
        if (sub === "unlink") {
          const zKey = form.get("unlink_key")?.trim();
          if (!zKey) throw new ToolError("Missing Zotero key to unlink.");
          pinCitekey(stores, { reading: uuid, unlink_zotero_key: zKey, actor });
          redirect(res, `${back}?notice=${encodeURIComponent(`Unlinked Zotero item ${zKey}.`)}`);
          return true;
        }
        throw new ToolError("Unknown Zotero action.");
      }

      if (action === "labels") {
        const mode = form.get("mode") ?? "";
        if (mode === "unpaginated") {
          pinPageLabels(stores, { reading: uuid, unpaginated: true, actor });
          redirect(res, `${back}?notice=${encodeURIComponent("Marked PDF unpaginated.")}`);
          return true;
        }
        if (mode === "clear") {
          pinPageLabels(stores, { reading: uuid, clear: true, actor });
          redirect(res, `${back}?notice=${encodeURIComponent("Cleared page-label pin.")}`);
          return true;
        }
        const filePage = Number(form.get("file_page"));
        const pageLabel = form.get("page_label")?.trim() ?? "";
        pinPageLabels(stores, { reading: uuid, ranges: [{ file_page: filePage, page_label: pageLabel }], actor });
        redirect(res, `${back}?notice=${encodeURIComponent(`Pinned file page ${filePage} = "${pageLabel}".`)}`);
        return true;
      }

      if (action === "ocr") {
        const job = startReadingOcr(stores, uuid, actor);
        redirect(
          res,
          `/admin/readings/${encodeURIComponent(job.uuid)}?notice=${encodeURIComponent("Started OCR in the background. Refresh this page in a few seconds.")}`,
        );
        return true;
      }

      if (action === "vision-ocr") {
        const model = form.get("model")?.trim() || undefined;
        const job = startVisionOcr(stores, uuid, actor, { model });
        redirect(
          res,
          `/admin/readings/${encodeURIComponent(job.uuid)}?notice=${encodeURIComponent(`Started Gemini Vision OCR (${job.model ?? "gemini"}) in the background. Refresh this page to check progress.`)}`,
        );
        return true;
      }

      if (action === "clear-transcription") {
        const cleared = await clearVisionTranscription(stores, uuid, actor);
        const msg = cleared.cleared > 0
          ? `Cleared ${cleared.cleared} transcribed page(s) and reverted to native PDF text.${cleared.public_error ? ` Public catalogue refresh failed: ${cleared.public_error}` : ""}`
          : "No active transcription to clear.";
        redirect(res, `/admin/readings/${encodeURIComponent(cleared.uuid)}?${cleared.public_error ? "error" : "notice"}=${encodeURIComponent(msg)}`);
        return true;
      }

      if (action === "archive") {
        const resolved = resolveReading(stores, uuid);
        const busyOp = activeReadingOp(resolved.reading.uuid);
        if (busyOp) {
          throw new ToolError(`Cannot archive while ${busyOp} is currently in progress for this reading; wait for it to finish first.`, "op_in_flight");
        }
        const ts = now();
        stores.data.transaction(() => {
          const fRow = stores.data
            .prepare("SELECT status, detail, updated_at FROM intake WHERE ident = ?")
            .get(filingIdent(resolved.reading.uuid)) as { status: string; detail: string | null; updated_at: string } | undefined;
          const send = fRow ? sendState(fRow) : null;
          if (send === "sending") {
            throw new ToolError("Cannot archive while a Zotero filing is currently in progress; wait for it to finish first.", "filing_in_flight");
          }
          if (send === "stalled") {
            throw new ToolError("Cannot archive while a Zotero filing is stalled; resolve it on /admin/intake (retry or mark sent) first.", "filing_stalled");
          }
          if (fRow?.status === "prepared") {
            const prevKey = preparedCalls(fRow.detail).citekey;
            if (prevKey) releaseCitekey(stores, prevKey);
          }
          stores.data.prepare("DELETE FROM citekey_reservations WHERE lower(reading_uuid) = lower(?)").run(resolved.reading.uuid);
          stores.data
            .prepare("UPDATE intake SET status = 'dismissed', updated_by = ?, updated_at = ? WHERE lower(reading_uuid) = lower(?) AND status IN ('review', 'prepared', 'pending')")
            .run(actor, ts, resolved.reading.uuid);
          stores.data.prepare("UPDATE readings SET status = 'archived', updated_at = ? WHERE uuid = ?").run(ts, resolved.reading.uuid);
          recordChange(stores.data, {
            kind: "reading_archived",
            source: "admin",
            reading_uuid: resolved.reading.uuid,
            title: resolved.effective.title,
            actor,
          });
        })();
        stores.index.transaction(() => {
          stores.index.prepare("DELETE FROM passages WHERE reading_uuid = ?").run(resolved.reading.uuid);
          stores.index.prepare("DELETE FROM pages WHERE reading_uuid = ?").run(resolved.reading.uuid);
          stores.index.prepare("DELETE FROM outline WHERE reading_uuid = ?").run(resolved.reading.uuid);
          stores.index.prepare("DELETE FROM files WHERE reading_uuid = ?").run(resolved.reading.uuid);
        })();
        reanchorAnchors(stores.data, stores.index, [resolved.reading.uuid]);
        redirect(res, `/admin/readings?notice=${encodeURIComponent(`Archived "${resolved.effective.title}".`)}`);
        return true;
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      redirect(res, `${back}?error=${encodeURIComponent(msg)}`);
      return true;
    }
  }

  return false;
}
