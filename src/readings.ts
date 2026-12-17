import { createHash } from "node:crypto";
import {
  type LabelRange,
  type MatchPage,
  labelStyle,
  labelToSend,
  locate,
} from "@jmajerus/pdf-text";
import type { Config } from "./config.js";
import {
  type Coverage,
  type DB,
  type FileRow,
  type PageRow,
  type ReadingRow,
  type ZoteroRelation,
  getMeta,
  now,
  recordChange,
} from "./db.js";
import { type EffectiveReading, formatAuthorsDisplay, resolveCsl, resolveEffectiveReading } from "./csl.js";
import { readStoredFile } from "./files.js";
import { relabelReading } from "./indexer.js";
import { paperlessStatus } from "./paperless.js";
import { renderPdfPage } from "./pdf.js";

export class ToolError extends Error {
  readonly code: string;
  constructor(message: string, code = "tool_error") {
    super(message);
    this.name = "ToolError";
    this.code = code;
  }
}

export interface Stores {
  data: DB;
  index: DB;
  config: Config;
  fetchFn?: typeof fetch;
}

export interface ResolvedReading {
  reading: ReadingRow;
  effective: EffectiveReading;
  file: FileRow | null;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function normalizeUuidRef(ref: string): string | null {
  const s = ref.trim();
  const stripped = s.toLowerCase().startsWith("reading:") ? s.slice(8).trim() : s;
  return UUID_RE.test(stripped) ? stripped.toLowerCase() : null;
}

function resolveAlias(data: DB, uuid: string): string {
  let cur = uuid;
  const seen = new Set<string>([cur.toLowerCase()]);
  for (let i = 0; i < 8; i++) {
    const row = data.prepare("SELECT uuid FROM reading_aliases WHERE old_uuid = ?").get(cur) as { uuid: string } | undefined;
    if (!row || seen.has(row.uuid.toLowerCase())) break;
    cur = row.uuid;
    seen.add(cur.toLowerCase());
  }
  return cur;
}

function loadResolved(stores: Stores, reading: ReadingRow): ResolvedReading {
  const effective = resolveEffectiveReading(stores.data, stores.index, reading);
  const file = (stores.index.prepare("SELECT * FROM files WHERE reading_uuid = ?").get(reading.uuid) as FileRow | undefined) ?? null;
  return { reading, effective, file };
}

/**
 * Resolves a reading by `reading:<uuid>`, bare UUID, alias UUID, `zotero:<lib>/<key>`,
 * bare Zotero item key, pinned citekey, Zotero citekey (including dc:replaces), or proposed citekey.
 */
export function resolveReading(stores: Stores, ref: string): ResolvedReading {
  const raw = ref.trim();
  if (!raw) throw new ToolError("Reading reference is required.", "invalid_ref");

  const getActive = stores.data.prepare("SELECT * FROM readings WHERE uuid = ? AND status = 'active'");

  // 1. UUID or reading:<uuid> (following reading_aliases)
  const uuid = normalizeUuidRef(raw);
  if (uuid) {
    const canonical = resolveAlias(stores.data, uuid);
    const row = getActive.get(canonical) as ReadingRow | undefined;
    if (row) return loadResolved(stores, row);
    throw new ToolError(`Reading not found: ${raw}`, "not_found");
  }

  // 2. Pinned citekey
  const pinned = stores.data.prepare("SELECT reading_uuid FROM citekeys WHERE citekey = ?").get(raw) as
    | { reading_uuid: string }
    | undefined;
  if (pinned) {
    const row = getActive.get(resolveAlias(stores.data, pinned.reading_uuid)) as ReadingRow | undefined;
    if (row) return loadResolved(stores, row);
  }

  // 3. Explicit zotero:<library>/<key> or zotero:<key>
  const zotMatch = /^zotero:(?:([^/]+)\/)?([A-Z0-9]{8})$/i.exec(raw);
  const zotKey = zotMatch ? zotMatch[2].toUpperCase() : /^[A-Z0-9]{8}$/.test(raw) ? raw : null;
  if (zotKey) {
    const links = stores.data.prepare(`
      SELECT reading_uuid FROM zotero_links
      WHERE zotero_key = ?
      ORDER BY CASE relation WHEN 'same' THEN 0 ELSE 1 END, linked_at ASC
    `).all(zotKey) as { reading_uuid: string }[];
    if (links.length === 1) {
      const row = getActive.get(resolveAlias(stores.data, links[0].reading_uuid)) as ReadingRow | undefined;
      if (row) return loadResolved(stores, row);
    } else if (links.length > 1) {
      const ids = links.map((l) => `reading:${l.reading_uuid}`).join(", ");
      throw new ToolError(`Multiple readings link to Zotero item ${zotKey}: ${ids}. Pass the reading:<uuid> directly.`, "ambiguous");
    }
    const mirror = stores.index.prepare("SELECT reading_uuid FROM zotero_items WHERE key = ? AND trashed = 0").get(zotKey) as
      | { reading_uuid: string | null }
      | undefined;
    if (mirror?.reading_uuid) {
      const row = getActive.get(resolveAlias(stores.data, mirror.reading_uuid)) as ReadingRow | undefined;
      if (row) return loadResolved(stores, row);
    }
  }

  // 4. Zotero citekey or dc:replaces
  const byCitekey = stores.index.prepare("SELECT key, reading_uuid FROM zotero_items WHERE citekey = ? AND trashed = 0").all(raw) as {
    key: string;
    reading_uuid: string | null;
  }[];
  for (const item of byCitekey) {
    if (item.reading_uuid) {
      const row = getActive.get(resolveAlias(stores.data, item.reading_uuid)) as ReadingRow | undefined;
      if (row) return loadResolved(stores, row);
    }
    const link = stores.data.prepare("SELECT reading_uuid FROM zotero_links WHERE zotero_key = ? ORDER BY CASE relation WHEN 'same' THEN 0 ELSE 1 END LIMIT 1")
      .get(item.key) as { reading_uuid: string } | undefined;
    if (link) {
      const row = getActive.get(resolveAlias(stores.data, link.reading_uuid)) as ReadingRow | undefined;
      if (row) return loadResolved(stores, row);
    }
  }

  // 5. Fallback scan for proposed citekey or dc:replaces
  const active = stores.data.prepare("SELECT * FROM readings WHERE status = 'active'").all() as ReadingRow[];
  const lower = raw.toLowerCase();
  const matches: ResolvedReading[] = [];
  for (const r of active) {
    const resolved = loadResolved(stores, r);
    if (resolved.effective.citekey.toLowerCase() === lower) matches.push(resolved);
  }
  if (matches.length === 1) return matches[0];
  if (matches.length > 1) {
    throw new ToolError(`Multiple readings share proposed citekey "${raw}": ${matches.map((m) => m.effective.key).join(", ")}.`, "ambiguous");
  }

  throw new ToolError(`Reading not found: ${raw}`, "not_found");
}

/** Turns a user query into a safe FTS5 MATCH expression (preserving explicit quoted phrases). */
export function buildFtsQuery(raw: string): string {
  const parts: string[] = [];
  const re = /"([^"]+)"|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(raw)) !== null) {
    const phrase = (m[1] ?? m[2]).replace(/"/g, " ").trim();
    if (!phrase) continue;
    if (m[1]) {
      parts.push(`"${phrase}"`);
    } else {
      // Strip bare FTS operators / punctuation that break MATCH
      const clean = phrase.replace(/[^\p{L}\p{N}_'-]/gu, " ").trim();
      if (!clean) continue;
      if (/^(AND|OR|NOT|NEAR)$/i.test(clean)) continue;
      parts.push(`"${clean}"`);
    }
  }
  return parts.join(" ");
}

function clipSnippet(text: string, query: string, maxLen = 280): string {
  const flat = text.replace(/\s+/g, " ").trim();
  if (flat.length <= maxLen) return flat;
  const terms = query
    .toLowerCase()
    .split(/[^a-z0-9]+/i)
    .filter((w) => w.length >= 3);
  const lower = flat.toLowerCase();
  let hit = -1;
  for (const t of terms) {
    const pos = lower.indexOf(t);
    if (pos >= 0 && (hit < 0 || pos < hit)) hit = pos;
  }
  if (hit < 0) return `${flat.slice(0, maxLen - 1)}…`;
  const start = Math.max(0, hit - 80);
  const end = Math.min(flat.length, start + maxLen);
  return `${start > 0 ? "…" : ""}${flat.slice(start, end)}${end < flat.length ? "…" : ""}`;
}

export interface SearchParams {
  query?: string;
  title?: string;
  author?: string;
  venue?: string;
  year?: number;
  item_type?: string;
  format?: string;
  coverage?: Coverage;
  source_kind?: string;
  collection?: string;
  zotero_key?: string;
  limit?: number;
}

export function searchReadings(stores: Stores, params: SearchParams = {}) {
  const limit = Math.max(1, Math.min(50, params.limit ?? 15));
  const active = stores.data.prepare("SELECT * FROM readings WHERE status = 'active' ORDER BY updated_at DESC").all() as ReadingRow[];

  // Resolve collection name/key filter if provided
  let collectionKey: string | null = null;
  if (params.collection?.trim()) {
    const q = params.collection.trim();
    const col = stores.index.prepare("SELECT key FROM collections WHERE key = ? OR lower(name) = lower(?) LIMIT 1").get(q, q) as
      | { key: string }
      | undefined;
    collectionKey = col?.key ?? q;
  }

  const byUuid = new Map<string, ResolvedReading>();
  for (const r of active) {
    const resolved = loadResolved(stores, r);
    const eff = resolved.effective;
    if (params.title && !eff.title.toLowerCase().includes(params.title.toLowerCase())) continue;
    if (params.author && !formatAuthorsDisplay(eff.authors).toLowerCase().includes(params.author.toLowerCase())) continue;
    if (params.venue && !(eff.venue ?? "").toLowerCase().includes(params.venue.toLowerCase())) continue;
    if (params.year !== undefined && eff.year !== params.year) continue;
    if (params.item_type && eff.itemType.toLowerCase() !== params.item_type.toLowerCase()) continue;
    if (params.format && r.format.toLowerCase() !== params.format.toLowerCase()) continue;
    if (params.coverage && r.coverage !== params.coverage) continue;
    if (params.source_kind && r.source_kind !== params.source_kind) continue;
    if (collectionKey && !eff.collections.includes(collectionKey)) continue;
    if (params.zotero_key && !eff.links.some((l) => l.zotero_key.toUpperCase() === params.zotero_key!.toUpperCase())) continue;
    byUuid.set(r.uuid.toLowerCase(), resolved);
  }

  const summarize = (res: ResolvedReading, matches: {
    file_page: number;
    page_label: string | null;
    section: string | null;
    para_num: number | null;
    excerpt: string;
  }[] = []) => ({
    key: res.effective.key,
    citekey: res.effective.citekey,
    citekey_source: res.effective.citekeySource,
    title: res.effective.title,
    authors: formatAuthorsDisplay(res.effective.authors),
    year: res.effective.year,
    venue: res.effective.venue,
    item_type: res.effective.itemType,
    format: res.reading.format,
    coverage: res.reading.coverage,
    excerpt_range: res.reading.excerpt_range,
    source_kind: res.reading.source_kind,
    page_count: res.file?.page_count ?? null,
    page_kind: res.file?.page_kind ?? (res.reading.format === "pdf" ? "page" : "location"),
    label_source: res.file?.label_source ?? null,
    status: res.file?.status ?? "unindexed",
    zotero_links: res.effective.links.map((l) => ({ library: l.zotero_library, key: l.zotero_key, relation: l.relation })),
    ...(matches.length ? { matches } : {}),
  });

  const q = params.query?.trim();
  if (!q) {
    const items = Array.from(byUuid.values()).slice(0, limit).map((r) => summarize(r));
    return { total: byUuid.size, returned: items.length, results: items };
  }

  const fts = buildFtsQuery(q);
  const grouped = new Map<string, {
    rank: number;
    matches: { file_page: number; page_label: string | null; section: string | null; para_num: number | null; excerpt: string }[];
  }>();

  if (fts) {
    const rows = stores.index.prepare(`
      SELECT p.reading_uuid, p.page_index, pg.label, pg.section, pg.para_num, pg.text, bm25(passages) AS score
      FROM passages p
      JOIN pages pg ON pg.reading_uuid = p.reading_uuid AND pg.page_index = p.page_index
      WHERE passages MATCH ?
      ORDER BY score ASC
      LIMIT 200
    `).all(fts) as {
      reading_uuid: string;
      page_index: number;
      label: string | null;
      section: string | null;
      para_num: number | null;
      text: string;
      score: number;
    }[];

    for (const row of rows) {
      const id = row.reading_uuid.toLowerCase();
      const resolved = byUuid.get(id);
      if (!resolved) continue;
      let bucket = grouped.get(id);
      if (!bucket) {
        bucket = { rank: row.score, matches: [] };
        grouped.set(id, bucket);
      }
      if (bucket.matches.length < 3) {
        bucket.matches.push({
          file_page: row.page_index + 1,
          page_label: labelToSend(row.label, resolved.file?.label_source ?? null),
          section: row.section,
          para_num: row.para_num,
          excerpt: clipSnippet(row.text, q),
        });
      }
    }
  }

  // Also surface metadata-only hits (title/author/venue/citekey) if they didn't hit body text
  const qLower = q.toLowerCase();
  for (const [id, res] of byUuid) {
    if (grouped.has(id)) continue;
    const hay = `${res.effective.title} ${formatAuthorsDisplay(res.effective.authors)} ${res.effective.venue ?? ""} ${res.effective.citekey}`.toLowerCase();
    if (hay.includes(qLower)) {
      grouped.set(id, { rank: 1000, matches: [] });
    }
  }

  const ordered = Array.from(grouped.entries())
    .sort((a, b) => a[1].rank - b[1].rank)
    .slice(0, limit)
    .map(([id, b]) => summarize(byUuid.get(id)!, b.matches));

  return { total: grouped.size, returned: ordered.length, results: ordered };
}

export function readingOutline(stores: Stores, ref: string) {
  const { reading, effective, file } = resolveReading(stores, ref);
  const labelSource = file?.label_source ?? null;
  const rows = stores.index.prepare("SELECT ord, level, title, path, start_page FROM outline WHERE reading_uuid = ? ORDER BY ord ASC")
    .all(reading.uuid) as { ord: number; level: number; title: string; path: string; start_page: number | null }[];
  const labelByIdx = new Map<number, string | null>();
  if (rows.length) {
    const pageLabels = stores.index.prepare("SELECT page_index, label FROM pages WHERE reading_uuid = ?").all(reading.uuid) as {
      page_index: number;
      label: string | null;
    }[];
    for (const p of pageLabels) labelByIdx.set(p.page_index, labelToSend(p.label, labelSource));
  }

  return {
    key: effective.key,
    citekey: effective.citekey,
    citekey_source: effective.citekeySource,
    title: effective.title,
    authors: formatAuthorsDisplay(effective.authors),
    year: effective.year,
    date: effective.date,
    venue: effective.venue,
    url: effective.url,
    item_type: effective.itemType,
    format: reading.format,
    coverage: reading.coverage,
    excerpt_range: reading.excerpt_range,
    source_kind: reading.source_kind,
    status: file?.status ?? "unindexed",
    page_count: file?.page_count ?? 0,
    page_kind: file?.page_kind ?? (reading.format === "pdf" ? "page" : "location"),
    label_source: labelSource,
    numbering: file?.numbering ? JSON.parse(file.numbering) : null,
    quality: file?.quality ? JSON.parse(file.quality) : null,
    zotero_links: effective.links.map((l) => ({
      library: l.zotero_library,
      key: l.zotero_key,
      relation: l.relation,
      title: l.item?.title ?? null,
      citekey: l.item?.citekey ?? null,
    })),
    outline: rows.map((r) => ({
      ord: r.ord,
      level: r.level,
      title: r.title,
      path: r.path,
      file_page: r.start_page !== null ? r.start_page + 1 : null,
      page_label: r.start_page !== null ? (labelByIdx.get(r.start_page) ?? null) : null,
    })),
  };
}

export interface ReadParams {
  reading: string;
  start_page?: number;
  end_page?: number;
  page_label?: string;
  section?: string;
  max_chars?: number;
}

export function readReading(stores: Stores, params: ReadParams) {
  const { reading, effective, file } = resolveReading(stores, params.reading);
  if (!file || (file.status !== "indexed" && file.status !== "no_text")) {
    throw new ToolError(`Reading ${effective.key} is not indexed yet (status: ${file?.status ?? "unindexed"}). Run refresh first.`, "not_indexed");
  }
  const totalPages = file.page_count ?? 0;
  if (totalPages === 0) {
    throw new ToolError(`Reading ${effective.key} has no extracted pages/locations.`, "empty");
  }

  let startIdx = 0;
  let endIdx = totalPages - 1;

  if (params.page_label?.trim()) {
    const target = params.page_label.trim();
    const matches = stores.index.prepare("SELECT page_index FROM pages WHERE reading_uuid = ? AND lower(label) = lower(?) ORDER BY page_index ASC")
      .all(reading.uuid, target) as { page_index: number }[];
    if (!matches.length) {
      throw new ToolError(`Page label "${target}" not found in ${effective.key} (label_source: ${file.label_source ?? "none"}).`, "label_not_found");
    }
    startIdx = matches[0].page_index;
    endIdx = params.end_page !== undefined ? Math.min(totalPages - 1, Math.max(startIdx, params.end_page - 1)) : matches[matches.length - 1].page_index;
  } else if (params.section?.trim()) {
    const q = params.section.trim().toLowerCase();
    const outline = stores.index.prepare("SELECT ord, level, title, path, start_page FROM outline WHERE reading_uuid = ? ORDER BY ord ASC")
      .all(reading.uuid) as { ord: number; level: number; title: string; path: string; start_page: number | null }[];
    const idx = outline.findIndex((o) => o.path.toLowerCase().includes(q) || o.title.toLowerCase().includes(q));
    if (idx < 0 || outline[idx].start_page === null) {
      throw new ToolError(`Section "${params.section}" not found in ${effective.key}.`, "section_not_found");
    }
    startIdx = outline[idx].start_page!;
    const level = outline[idx].level;
    const next = outline.slice(idx + 1).find((o) => o.level <= level && o.start_page !== null && o.start_page! > startIdx);
    endIdx = next ? next.start_page! - 1 : totalPages - 1;
  } else {
    const startPage = params.start_page ?? 1;
    if (startPage < 1 || startPage > totalPages) {
      throw new ToolError(`start_page ${startPage} is out of range (1..${totalPages}) for ${effective.key}.`, "out_of_range");
    }
    startIdx = startPage - 1;
    if (params.end_page !== undefined) {
      endIdx = Math.min(totalPages - 1, Math.max(startIdx, params.end_page - 1));
    }
  }

  const maxChars = Math.max(500, Math.min(40_000, params.max_chars ?? 16_000));
  const rows = stores.index.prepare(`
    SELECT page_index, label, section, para_num, text
    FROM pages
    WHERE reading_uuid = ? AND page_index BETWEEN ? AND ?
    ORDER BY page_index ASC
  `).all(reading.uuid, startIdx, endIdx) as Pick<PageRow, "page_index" | "label" | "section" | "para_num" | "text">[];

  const pages: { file_page: number; page_label: string | null; section: string | null; para_num: number | null; text: string }[] = [];
  let chars = 0;
  let truncated = false;
  for (const r of rows) {
    if (pages.length > 0 && chars + r.text.length > maxChars) {
      truncated = true;
      break;
    }
    pages.push({
      file_page: r.page_index + 1,
      page_label: labelToSend(r.label, file.label_source),
      section: r.section,
      para_num: r.para_num,
      text: r.text,
    });
    chars += r.text.length;
  }

  const lastFilePage = pages.length ? pages[pages.length - 1].file_page : startIdx + 1;
  const nextPage = lastFilePage < totalPages ? lastFilePage + 1 : null;

  return {
    key: effective.key,
    citekey: effective.citekey,
    citekey_source: effective.citekeySource,
    title: effective.title,
    format: reading.format,
    page_kind: file.page_kind,
    page_count: totalPages,
    label_source: file.label_source,
    truncated,
    next_page: nextPage,
    pages,
  };
}

export async function renderReadingPage(
  stores: Stores,
  params: { reading: string; file_page?: number; page_label?: string; dpi?: number },
) {
  const { reading, effective, file } = resolveReading(stores, params.reading);
  if (reading.format !== "pdf") {
    throw new ToolError(`render_page is only supported for PDF readings (${effective.key} is ${reading.format}). Use read_reading instead.`, "not_pdf");
  }
  const bytes = readStoredFile(stores.config.filesDir, reading.file_path);
  if (!bytes) throw new ToolError(`Stored PDF missing on disk for ${effective.key}.`, "missing_file");

  const totalPages = file?.page_count ?? 0;
  let pageIndex: number;
  if (params.page_label?.trim()) {
    const row = stores.index.prepare("SELECT page_index FROM pages WHERE reading_uuid = ? AND lower(label) = lower(?) ORDER BY page_index ASC LIMIT 1")
      .get(reading.uuid, params.page_label.trim()) as { page_index: number } | undefined;
    if (!row) throw new ToolError(`Page label "${params.page_label}" not found in ${effective.key}.`, "label_not_found");
    pageIndex = row.page_index;
  } else {
    const fp = params.file_page ?? 1;
    if (fp < 1 || (totalPages > 0 && fp > totalPages)) {
      throw new ToolError(`file_page ${fp} is out of range (1..${totalPages || "?"}) for ${effective.key}.`, "out_of_range");
    }
    pageIndex = fp - 1;
  }

  const dpi = Math.max(72, Math.min(300, params.dpi ?? 150));
  const rendered = await renderPdfPage(bytes, pageIndex + 1, dpi / 72);
  const pageRow = stores.index.prepare("SELECT label FROM pages WHERE reading_uuid = ? AND page_index = ?").get(reading.uuid, pageIndex) as
    | { label: string | null }
    | undefined;

  return {
    key: effective.key,
    citekey: effective.citekey,
    title: effective.title,
    file_page: pageIndex + 1,
    page_label: labelToSend(pageRow?.label ?? null, file?.label_source ?? null),
    label_source: file?.label_source ?? null,
    dpi,
    width: rendered.width,
    height: rendered.height,
    pngBase64: rendered.png,
  };
}

export async function citePassage(
  stores: Stores,
  params: { reading: string; quote: string; file_page?: number; page_label?: string; ligatures?: boolean },
) {
  const { reading, effective, file } = resolveReading(stores, params.reading);
  if (!file || file.status !== "indexed") {
    throw new ToolError(`Reading ${effective.key} is not indexed (status: ${file?.status ?? "unindexed"}).`, "not_indexed");
  }
  const needle = params.quote.trim();
  if (!needle) throw new ToolError("quote text is required.", "invalid_quote");

  const allPages = stores.index.prepare(
    "SELECT page_index, label, section, para_num, separator_before, text FROM pages WHERE reading_uuid = ? ORDER BY page_index ASC",
  ).all(reading.uuid) as Pick<PageRow, "page_index" | "label" | "section" | "para_num" | "separator_before" | "text">[];

  const toMatchPage = (p: (typeof allPages)[number]): MatchPage => ({
    page_index: p.page_index,
    label: p.label,
    section_path: p.section,
    text: p.text,
    separator_before: p.separator_before,
  });

  const ligatures = params.ligatures ?? true;
  let anchor = null;

  // Try hinted page window first if given
  let hintIdx: number | null = null;
  if (params.file_page !== undefined) hintIdx = params.file_page - 1;
  else if (params.page_label?.trim()) {
    const found = allPages.find((p) => (p.label ?? "").toLowerCase() === params.page_label!.trim().toLowerCase());
    if (found) hintIdx = found.page_index;
  }

  if (hintIdx !== null) {
    const windowPages = allPages.filter((p) => p.page_index >= hintIdx! - 2 && p.page_index <= hintIdx! + 2).map(toMatchPage);
    anchor = locate(windowPages, needle, { ligatures });
  }
  if (!anchor) {
    anchor = locate(allPages.map(toMatchPage), needle, { ligatures });
  }
  if (!anchor) {
    throw new ToolError(`Quote not found in ${effective.key}. Check the exact wording with read_reading.`, "quote_not_found");
  }

  const startRow = allPages.find((p) => p.page_index === anchor!.start_page)!;
  const endRow = allPages.find((p) => p.page_index === anchor!.end_page)!;

  // Suite invariant: never send file_page as page_label when label_source is "file" or "unpaginated".
  const pageLabel = labelToSend(startRow.label, file.label_source);
  const endPageLabel = labelToSend(endRow.label, file.label_source);

  let locatorHint: string;
  if (pageLabel) {
    locatorHint = endPageLabel && endPageLabel !== pageLabel ? `pp. ${pageLabel}–${endPageLabel}` : `p. ${pageLabel}`;
  } else if (startRow.section && startRow.para_num !== null) {
    locatorHint = `§ ${startRow.section}, ¶ ${startRow.para_num}`;
  } else if (startRow.section) {
    locatorHint = `§ ${startRow.section}`;
  } else if (startRow.para_num !== null) {
    locatorHint = `¶ ${startRow.para_num}`;
  } else {
    locatorHint = "(unpaginated — cite without page number, or pin_page_labels if the PDF has printed folios)";
  }

  const { csl, source: cslSource } = await resolveCsl(effective, stores.config.holdingsUrl, stores.fetchFn);

  return {
    key: effective.key,
    citekey: effective.citekey,
    citekey_source: effective.citekeySource,
    title: effective.title,
    format: reading.format,
    page_kind: file.page_kind,
    csl_source: cslSource,
    csl,
    locator_hint: locatorHint,
    anchor: {
      start_page: anchor.start_page + 1,
      start_offset: anchor.start_offset,
      end_page: anchor.end_page + 1,
      end_offset: anchor.end_offset,
      page_label: pageLabel,
      end_page_label: endPageLabel,
      label_source: file.label_source,
      section: startRow.section,
      para_num: startRow.para_num,
      prefix: anchor.prefix,
      suffix: anchor.suffix,
      text: anchor.text,
      ...(anchor.reading ? { reading: anchor.reading, restored: anchor.restored } : {}),
    },
  };
}

export function pinPageLabels(
  stores: Stores,
  params: { reading: string; ranges?: LabelRange[]; unpaginated?: boolean; clear?: boolean; actor?: string | null },
) {
  const { reading, effective, file } = resolveReading(stores, params.reading);
  if (reading.format !== "pdf") {
    throw new ToolError(`pin_page_labels applies only to PDF readings (${effective.key} is ${reading.format}, which is always unpaginated).`, "not_pdf");
  }
  const pageCount = file?.page_count ?? 0;

  if (params.clear) {
    stores.data.prepare("DELETE FROM label_pins WHERE reading_uuid = ?").run(reading.uuid);
    recordChange(stores.data, {
      kind: "labels_pin_cleared",
      source: "agent",
      reading_uuid: reading.uuid,
      title: effective.title,
      actor: params.actor ?? null,
    });
  } else if (params.unpaginated) {
    stores.data.prepare(`
      INSERT INTO label_pins (reading_uuid, sha256, ranges, unpaginated, pinned_by, pinned_at)
      VALUES (?, ?, '[]', 1, ?, ?)
      ON CONFLICT(reading_uuid) DO UPDATE SET
        sha256 = excluded.sha256, ranges = '[]', unpaginated = 1, pinned_by = excluded.pinned_by, pinned_at = excluded.pinned_at
    `).run(reading.uuid, reading.sha256, params.actor ?? null, now());
    recordChange(stores.data, {
      kind: "labels_pinned_unpaginated",
      source: "agent",
      reading_uuid: reading.uuid,
      title: effective.title,
      actor: params.actor ?? null,
    });
  } else {
    const ranges = params.ranges ?? [];
    if (!ranges.length) throw new ToolError("Provide ranges, unpaginated: true, or clear: true.", "invalid_pin");
    for (const r of ranges) {
      if (!Number.isInteger(r.file_page) || r.file_page < 1 || (pageCount > 0 && r.file_page > pageCount)) {
        throw new ToolError(`Invalid file_page ${r.file_page} (must be 1..${pageCount || "?"}).`, "invalid_pin");
      }
      if (!labelStyle(r.page_label)) {
        throw new ToolError(`Invalid page_label "${r.page_label}" (must be arabic like "15" or roman like "xii").`, "invalid_pin");
      }
    }
    const sorted = [...ranges].sort((a, b) => a.file_page - b.file_page);
    stores.data.prepare(`
      INSERT INTO label_pins (reading_uuid, sha256, ranges, unpaginated, pinned_by, pinned_at)
      VALUES (?, ?, ?, 0, ?, ?)
      ON CONFLICT(reading_uuid) DO UPDATE SET
        sha256 = excluded.sha256, ranges = excluded.ranges, unpaginated = 0, pinned_by = excluded.pinned_by, pinned_at = excluded.pinned_at
    `).run(reading.uuid, reading.sha256, JSON.stringify(sorted), params.actor ?? null, now());
    recordChange(stores.data, {
      kind: "labels_pinned",
      source: "agent",
      reading_uuid: reading.uuid,
      title: effective.title,
      detail: JSON.stringify(sorted),
      actor: params.actor ?? null,
    });
  }

  const rel = relabelReading(stores.data, stores.index, reading.uuid);
  const sample = (rel?.labels ?? []).slice(0, 10).map((label, i) => ({
    file_page: i + 1,
    page_label: labelToSend(label, rel?.source ?? null),
  }));

  return {
    key: effective.key,
    title: effective.title,
    label_source: rel?.source ?? null,
    page_count: pageCount,
    sample,
  };
}

export function pinCitekey(
  stores: Stores,
  params: {
    reading: string;
    citekey?: string;
    clear?: boolean;
    zotero_key?: string;
    zotero_library?: string;
    relation?: ZoteroRelation;
    unlink_zotero_key?: string;
    coverage?: Coverage;
    excerpt_range?: string | null;
    actor?: string | null;
  },
) {
  const { reading, effective } = resolveReading(stores, params.reading);
  const ts = now();
  let relabelNeeded = false;

  stores.data.transaction(() => {
    if (params.clear) {
      stores.data.prepare("DELETE FROM citekeys WHERE reading_uuid = ?").run(reading.uuid);
      recordChange(stores.data, { kind: "citekey_cleared", source: "agent", reading_uuid: reading.uuid, title: effective.title, actor: params.actor ?? null });
    } else if (params.citekey?.trim()) {
      const ck = params.citekey.trim();
      const clash = stores.data.prepare("SELECT reading_uuid FROM citekeys WHERE citekey = ? AND reading_uuid != ?").get(ck, reading.uuid) as
        | { reading_uuid: string }
        | undefined;
      if (clash) throw new ToolError(`Citekey "${ck}" is already pinned to reading:${clash.reading_uuid}.`, "citekey_conflict");
      stores.data.prepare(`
        INSERT INTO citekeys (reading_uuid, citekey, pinned_at, pinned_by)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(reading_uuid) DO UPDATE SET citekey = excluded.citekey, pinned_at = excluded.pinned_at, pinned_by = excluded.pinned_by
      `).run(reading.uuid, ck, ts, params.actor ?? null);
      recordChange(stores.data, { kind: "citekey_pinned", source: "agent", reading_uuid: reading.uuid, title: effective.title, detail: ck, actor: params.actor ?? null });
    }

    if (params.zotero_key?.trim()) {
      const lib = params.zotero_library?.trim() || stores.config.zotero.library;
      const zKey = params.zotero_key.trim().toUpperCase();
      const relation: ZoteroRelation = params.relation ?? "same";
      stores.data.prepare(`
        INSERT INTO zotero_links (reading_uuid, zotero_library, zotero_key, relation, linked_by, linked_at)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(reading_uuid, zotero_library, zotero_key) DO UPDATE SET
          relation = excluded.relation, linked_by = excluded.linked_by, linked_at = excluded.linked_at
      `).run(reading.uuid, lib, zKey, relation, params.actor ?? null, ts);
      recordChange(stores.data, { kind: "zotero_linked", source: "agent", reading_uuid: reading.uuid, title: effective.title, detail: `${lib}/${zKey} (${relation})`, actor: params.actor ?? null });
      relabelNeeded = true;
    }

    if (params.unlink_zotero_key?.trim()) {
      const zKey = params.unlink_zotero_key.trim().toUpperCase();
      stores.data.prepare("DELETE FROM zotero_links WHERE reading_uuid = ? AND zotero_key = ?").run(reading.uuid, zKey);
      recordChange(stores.data, { kind: "zotero_unlinked", source: "agent", reading_uuid: reading.uuid, title: effective.title, detail: zKey, actor: params.actor ?? null });
      relabelNeeded = true;
    }

    if (params.coverage !== undefined || params.excerpt_range !== undefined) {
      const cov = params.coverage ?? reading.coverage;
      const range = params.excerpt_range !== undefined ? params.excerpt_range : reading.excerpt_range;
      stores.data.prepare("UPDATE readings SET coverage = ?, excerpt_range = ?, updated_at = ? WHERE uuid = ?")
        .run(cov, range, ts, reading.uuid);
    }
  })();

  if (relabelNeeded && reading.format === "pdf") {
    relabelReading(stores.data, stores.index, reading.uuid);
  }

  const updated = resolveReading(stores, reading.uuid);
  return {
    key: updated.effective.key,
    citekey: updated.effective.citekey,
    citekey_source: updated.effective.citekeySource,
    coverage: updated.reading.coverage,
    excerpt_range: updated.reading.excerpt_range,
    zotero_links: updated.effective.links.map((l) => ({ library: l.zotero_library, key: l.zotero_key, relation: l.relation })),
  };
}

export function readingsStatus(stores: Stores) {
  const activeCount = Number(stores.data.prepare("SELECT COUNT(*) FROM readings WHERE status = 'active'").pluck().get());
  const byFormat = stores.data.prepare("SELECT format, COUNT(*) AS n FROM readings WHERE status = 'active' GROUP BY format").all() as { format: string; n: number }[];
  const byStatus = stores.index.prepare("SELECT status, COUNT(*) AS n FROM files GROUP BY status").all() as { status: string; n: number }[];
  const byLabelSource = stores.index.prepare("SELECT COALESCE(label_source, 'none') AS source, COUNT(*) AS n FROM files GROUP BY source").all() as { source: string; n: number }[];
  const linkedCount = Number(
    stores.data
      .prepare("SELECT COUNT(DISTINCT zl.reading_uuid) FROM zotero_links zl JOIN readings r ON r.uuid = zl.reading_uuid WHERE r.status = 'active'")
      .pluck()
      .get(),
  );
  const zoteroItems = Number(stores.index.prepare("SELECT COUNT(*) FROM zotero_items WHERE trashed = 0").pluck().get());
  const zoteroVersion = Number(getMeta(stores.index, `zotero_version:${stores.config.zotero.library}`) ?? "0") || 0;
  const failures = stores.index.prepare("SELECT reading_uuid, format, status, error FROM files WHERE status IN ('failed', 'missing') ORDER BY checked_at DESC LIMIT 20").all() as {
    reading_uuid: string;
    format: string;
    status: string;
    error: string | null;
  }[];
  const lastRefresh = stores.index.prepare(
    "SELECT id, trigger, started_at, finished_at, ms, zotero_fetched, indexed, ingested, failed, error FROM refresh_runs ORDER BY id DESC LIMIT 1",
  ).get() as Record<string, unknown> | undefined;

  return {
    readings: activeCount,
    linked_to_zotero: linkedCount,
    unlinked: activeCount - linkedCount,
    by_format: Object.fromEntries(byFormat.map((r) => [r.format, r.n])),
    by_index_status: Object.fromEntries(byStatus.map((r) => [r.status, r.n])),
    by_label_source: Object.fromEntries(byLabelSource.map((r) => [r.source, r.n])),
    zotero: {
      library: stores.config.zotero.library,
      version: zoteroVersion,
      items: zoteroItems,
    },
    paperless: paperlessStatus(stores),
    errors: failures.length,
    failures: failures.map((f) => ({ key: `reading:${f.reading_uuid}`, format: f.format, status: f.status, error: f.error })),
    last_refresh: lastRefresh ?? null,
  };
}

/**
 * Feed for holdings-mcp (`GET /api/holdings/readings`, PLAN.md "Suite LAN wire contracts" §2), with a strong
 * SHA-256 ETag. Lists active, indexed readings only. `zotero` is the reading's one Zotero link (a `same` link wins
 * over `excerpt_of`) or null; `citekey` is set only for a pinned or Zotero citekey, otherwise `proposed_citekey`.
 */
export function readingsFeed(stores: Stores) {
  const active = stores.data.prepare("SELECT * FROM readings WHERE status = 'active' ORDER BY uuid ASC").all() as ReadingRow[];
  const aliases = stores.data.prepare("SELECT old_uuid FROM reading_aliases WHERE uuid = ? ORDER BY old_uuid ASC");
  const readings = active.flatMap((r) => {
    const { effective, file } = loadResolved(stores, r);
    if (file?.status !== "indexed") return [];
    const link = effective.links.find((l) => l.relation === "same") ?? effective.links.find((l) => l.relation === "excerpt_of") ?? null;
    const proposed = effective.citekeySource === "proposed";
    return [{
      reading_uuid: r.uuid,
      former_uuids: (aliases.all(r.uuid) as { old_uuid: string }[]).map((a) => a.old_uuid),
      title: effective.title,
      authors: effective.authors.map((a) => formatAuthorsDisplay([a])).filter(Boolean),
      year: effective.year,
      date: effective.date,
      venue: effective.venue,
      url: effective.url,
      doi: effective.doi,
      isbn: effective.isbn,
      item_type: effective.itemType,
      format: r.format,
      has_text: true,
      coverage: r.coverage,
      excerpt_range: r.excerpt_range,
      page_count: file.page_count ?? null,
      page_kind: file.page_kind ?? (r.format === "pdf" ? "page" : "location"),
      label_source: file.label_source ?? null,
      citekey: proposed ? null : effective.citekey,
      citekey_source: proposed ? null : effective.citekeySource,
      proposed_citekey: proposed ? effective.citekey : null,
      zotero: link
        ? { library: link.zotero_library, key: link.zotero_key, relation: link.relation, matched_by: link.linked_by ?? null }
        : null,
      sha256: r.sha256,
      updated_at: r.updated_at,
    }];
  });
  const payload = { version: 1, readings };
  const body = JSON.stringify(payload);
  const etag = `"${createHash("sha256").update(body).digest("hex").slice(0, 32)}"`;
  return { payload, body, etag };
}

export async function cslAnswer(stores: Stores, ref: string) {
  const { effective } = resolveReading(stores, ref);
  const { csl, source } = await resolveCsl(effective, stores.config.holdingsUrl, stores.fetchFn);
  return {
    key: effective.key,
    citekey: effective.citekey,
    citekey_source: effective.citekeySource,
    csl_source: source,
    item: csl,
  };
}
