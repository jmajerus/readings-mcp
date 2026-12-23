import { createHash } from "node:crypto";
import {
  type LabelRange,
  type MatchPage,
  labelStyle,
  labelToSend,
  locate,
} from "@jmajerus/pdf-text";
import { archiveUrlFor, type Config } from "./config.js";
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
import { reanchorAnchors } from "./anchors.js";
import { relabelReading } from "./indexer.js";
import { paperlessStatus } from "./paperless.js";
import { tellQuotes } from "./quoteMcp.js";
import { syncZoteroMirror } from "./zotero.js";
import { type CslLocator, citeLocator, locatorText } from "./locators.js";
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

export interface SearchParams {
  query?: string;
  /** Only this reading: reading:<uuid>, bare UUID, Zotero key, zotero:<library>/<key>, or citekey. */
  reading?: string;
  title?: string;
  author?: string;
  venue?: string;
  year?: number;
  year_from?: number;
  year_to?: number;
  item_type?: string;
  format?: string;
  coverage?: Coverage;
  source_kind?: string;
  collection?: string;
  zotero_key?: string;
  limit?: number;
  offset?: number;
  /** Pass query to SQLite FTS5 unchanged (OR, NOT, NEAR(), prefix*). */
  advanced?: boolean;
}

/** How search_readings and the feed name a reading's authors: one display string each. */
const authorList = (eff: EffectiveReading) => eff.authors.map((a) => formatAuthorsDisplay([a])).filter(Boolean);

/**
 * Full-text search, as corpus-mcp's search_corpus and papers-mcp's search_papers answer: ranked passages, each
 * naming its reading and where it is (file_page, page_label for trusted labels only, section, paragraph), with a
 * snippet whose matches are in «». has_more/next_offset page through them. Without a query, lists the readings
 * the filters select, newest first, paged the same way.
 */
export function searchReadings(stores: Stores, params: SearchParams = {}) {
  const limit = Math.max(1, Math.min(50, params.limit ?? 10));
  const offset = Math.max(0, params.offset ?? 0);

  let only: string | null = null;
  if (params.reading?.trim()) only = resolveReading(stores, params.reading).reading.uuid.toLowerCase();

  let collectionKey: string | null = null;
  if (params.collection?.trim()) {
    const q = params.collection.trim();
    const col = stores.index.prepare("SELECT key FROM collections WHERE key = ? OR lower(name) = lower(?) LIMIT 1").get(q, q) as
      | { key: string }
      | undefined;
    collectionKey = col?.key ?? q;
  }

  const active = stores.data.prepare("SELECT * FROM readings WHERE status = 'active' ORDER BY updated_at DESC").all() as ReadingRow[];
  const allowed = new Map<string, ResolvedReading>();
  for (const r of active) {
    if (only && r.uuid.toLowerCase() !== only) continue;
    const resolved = loadResolved(stores, r);
    const eff = resolved.effective;
    if (params.title && !eff.title.toLowerCase().includes(params.title.toLowerCase())) continue;
    if (params.author && !formatAuthorsDisplay(eff.authors).toLowerCase().includes(params.author.toLowerCase())) continue;
    if (params.venue && !(eff.venue ?? "").toLowerCase().includes(params.venue.toLowerCase())) continue;
    if (params.year !== undefined && eff.year !== params.year) continue;
    if (params.year_from !== undefined && (eff.year === null || eff.year < params.year_from)) continue;
    if (params.year_to !== undefined && (eff.year === null || eff.year > params.year_to)) continue;
    if (params.item_type && eff.itemType.toLowerCase() !== params.item_type.toLowerCase()) continue;
    if (params.format && r.format.toLowerCase() !== params.format.toLowerCase()) continue;
    if (params.coverage && r.coverage !== params.coverage) continue;
    if (params.source_kind && r.source_kind !== params.source_kind) continue;
    if (collectionKey && !eff.collections.includes(collectionKey)) continue;
    if (params.zotero_key && !eff.links.some((l) => l.zotero_key.toUpperCase() === params.zotero_key!.toUpperCase())) continue;
    allowed.set(r.uuid.toLowerCase(), resolved);
  }

  const describe = (res: ResolvedReading) => ({
    reading: res.effective.key,
    citekey: res.effective.citekey,
    citekey_source: res.effective.citekeySource,
    title: res.effective.title,
    authors: authorList(res.effective),
    year: res.effective.year,
    venue: res.effective.venue,
    item_type: res.effective.itemType,
    format: res.reading.format,
    coverage: res.reading.coverage,
    excerpt_range: res.reading.excerpt_range,
    zotero_key: (res.effective.links.find((l) => l.relation === "same") ?? res.effective.links[0])?.zotero_key ?? null,
  });
  const paged = <T>(items: T[], more: boolean) => ({
    results: items,
    has_more: more,
    ...(more ? { next_offset: offset + items.length } : {}),
  });

  const q = params.query?.trim();
  if (!q) {
    const list = Array.from(allowed.values());
    const page = list.slice(offset, offset + limit).map((res) => ({
      ...describe(res),
      page_count: res.file?.page_count ?? null,
      page_kind: res.file?.page_kind ?? (res.reading.format === "pdf" ? "page" : "location"),
      label_source: res.file?.label_source ?? null,
      status: res.file?.status ?? "unindexed",
    }));
    return paged(page, offset + limit < list.length);
  }

  const fts = params.advanced ? q : buildFtsQuery(q);
  if (!fts) return { ...paged([], false), note: "The query has no searchable words." };

  let rows: Iterable<{
    reading_uuid: string;
    page_index: number;
    label: string | null;
    section: string | null;
    para_num: number | null;
    snippet: string;
  }>;
  try {
    rows = stores.index.prepare(`
      SELECT p.reading_uuid, p.page_index, pg.label, pg.section, pg.para_num,
        snippet(passages, 0, '«', '»', '…', 32) AS snippet
      FROM passages p
      JOIN pages pg ON pg.reading_uuid = p.reading_uuid AND pg.page_index = p.page_index
      WHERE passages MATCH ?${only ? " AND p.reading_uuid = ?" : ""}
      ORDER BY bm25(passages) ASC
    `).iterate(...(only ? [fts, only] : [fts])) as Iterable<never>;
  } catch (err) {
    throw new ToolError(`FTS5 refused the query: ${(err as Error).message}`, "bad_query");
  }

  const results: Record<string, unknown>[] = [];
  let seen = 0;
  let more = false;
  try {
    for (const row of rows) {
      const res = allowed.get(row.reading_uuid.toLowerCase());
      if (!res) continue;
      if (seen++ < offset) continue;
      if (results.length === limit) {
        more = true;
        break;
      }
      const labelSource = res.file?.label_source ?? null;
      results.push({
        ...describe(res),
        file_page: row.page_index + 1,
        page_kind: res.file?.page_kind ?? (res.reading.format === "pdf" ? "page" : "location"),
        page_label: labelToSend(row.label, labelSource),
        label_source: labelSource,
        section: row.section,
        paragraph: row.para_num,
        snippet: row.snippet,
      });
    }
  } catch (err) {
    if (params.advanced) throw new ToolError(`FTS5 refused the query: ${(err as Error).message}`, "bad_query");
    throw err;
  }

  return {
    ...paged(results, more),
    ...(results.length || offset
      ? {}
      : { note: `Nothing found in the text of ${allowed.size} reading(s). Titles, authors and venues are filters (title, author, venue), not query words.` }),
  };
}

interface Numbering {
  inferred?: { offset: number; evidence: unknown; suggested_pin: LabelRange } | null;
  zotero_pages?: string | null;
  detected?: { tier: 1 | 2; producer: string | null } | null;
  unpaginated_hint?: boolean;
  notes?: string[];
}

/**
 * Where a reading's page labels come from, as papers-mcp's and corpus-mcp's outlines say it (page_labels): the
 * source, the first and last labels, inferred numbering with its suggested pin, and what to do about file labels.
 */
function pageLabelInfo(stores: Stores, reading: ReadingRow, file: FileRow | null, edges: { first: string | null; last: string | null }) {
  if (reading.format !== "pdf") {
    return {
      source: "unpaginated" as const,
      first: null,
      last: null,
      note: `A reflowable ${reading.format.toUpperCase()} reading has no pages: file_page is a location (one paragraph or heading). Cite it by section, or by paragraph when it has no headings.`,
    };
  }
  const source = file?.label_source ?? null;
  const numbering = file?.numbering ? (JSON.parse(file.numbering) as Numbering) : null;
  const made = file?.pdf_producer || file?.pdf_creator ? { pdf_producer: file?.pdf_producer ?? null, pdf_creator: file?.pdf_creator ?? null } : {};
  let unpaginated: string | undefined;
  if (source === "unpaginated") {
    const pin = stores.data.prepare("SELECT unpaginated FROM label_pins WHERE reading_uuid = ?").get(reading.uuid) as { unpaginated: number } | undefined;
    unpaginated = pin?.unpaginated
      ? "Pinned as unpaginated (pin_page_labels unpaginated: true, in another portal): the PDF has no printed page numbers, so its pages have no page_label and passages from it are cited by section. pin_page_labels clear: true (in another portal) undoes it."
      : `Detected as unpaginated: ${numbering?.detected?.producer ?? "a converter"} made it from a reflowable text and no printed page numbers were found, so its pages have no page_label and passages from it are cited by section. If it does print page numbers, check one with render_page and pin them with pin_page_labels (in another portal).`;
  }
  return {
    source,
    first: edges.first,
    last: edges.last,
    ...made,
    inferred: numbering?.inferred
      ? { first_page_printed: String(1 - numbering.inferred.offset), evidence: numbering.inferred.evidence, suggested_pin: numbering.inferred.suggested_pin }
      : null,
    zotero_pages: numbering?.zotero_pages ?? null,
    ...(numbering?.unpaginated_hint ? { unpaginated_hint: true } : {}),
    ...(numbering?.notes?.length ? { notes: numbering.notes } : {}),
    ...(source === "file"
      ? { warning: `page_label is the file position, not a printed number${numbering?.unpaginated_hint ? ", and the PDF may print no page numbers at all" : ""}: check a page with render_page, then pin the numbering with pin_page_labels (in another portal; ranges of file_page and page_label), or pin it unpaginated: true if the PDF has no printed page numbers. Until then no page label is sent for it.` }
      : {}),
    ...(unpaginated ? { note: unpaginated } : {}),
  };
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
  const edge = (idx: number) =>
    idx < 0
      ? null
      : labelToSend(
        (stores.index.prepare("SELECT label FROM pages WHERE reading_uuid = ? AND page_index = ?").get(reading.uuid, idx) as { label: string | null } | undefined)?.label ?? null,
        labelSource,
      );
  const firstLast = { first: edge(file?.page_count ? 0 : -1), last: edge((file?.page_count ?? 0) - 1) };

  return {
    reading: effective.key,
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
    page_labels: pageLabelInfo(stores, reading, file, {
      first: firstLast.first,
      last: firstLast.last,
    }),
    text_quality: file?.quality ? JSON.parse(file.quality) : null,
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
  file_page?: number;
  end_file_page?: number;
  page_label?: string;
  end_page_label?: string;
  section?: string;
  paragraph?: number;
  end_paragraph?: number;
  max_chars?: number;
  /** Former names of file_page / end_file_page, kept for one release. */
  start_page?: number;
  end_page?: number;
}

/** The first file page (0-based) printed with this label; a label printed on several pages is refused. */
function pageIndexByLabel(stores: Stores, uuid: string, key: string, label: string, labelSource: string | null): number {
  if (labelSource === "file" || labelSource === "unpaginated") {
    throw new ToolError(`${key} has no printed page labels (label_source: ${labelSource}); name the place by file_page or section.`, "no_labels");
  }
  const rows = stores.index.prepare("SELECT page_index FROM pages WHERE reading_uuid = ? AND lower(label) = lower(?) ORDER BY page_index ASC")
    .all(uuid, label.trim()) as { page_index: number }[];
  if (!rows.length) throw new ToolError(`Page label "${label}" not found in ${key} (label_source: ${labelSource ?? "none"}).`, "label_not_found");
  if (rows.length > 1) {
    throw new ToolError(`Page label "${label}" is printed on ${rows.length} file pages of ${key} (${rows.map((r) => r.page_index + 1).join(", ")}); name the place by file_page.`, "ambiguous_label");
  }
  return rows[0].page_index;
}

/** The location (0-based page_index) of a reflowable reading's 1-based body paragraph. */
function pageIndexByParagraph(stores: Stores, uuid: string, key: string, paragraph: number): number {
  const row = stores.index.prepare("SELECT page_index FROM pages WHERE reading_uuid = ? AND para_num = ?").get(uuid, paragraph) as
    | { page_index: number }
    | undefined;
  if (!row) throw new ToolError(`${key} has no paragraph ${paragraph} (paragraphs are numbered only in reflowable readings).`, "paragraph_not_found");
  return row.page_index;
}

/**
 * Contiguous text, as papers-mcp's read_paper and corpus-mcp's read_book read it: by file_page range, printed
 * page_label range (PDFs with printed labels), section, or paragraph range (reflowable readings). Stops at
 * max_chars on a page or paragraph boundary; next_file_page says where to continue.
 */
export function readReading(stores: Stores, params: ReadParams) {
  const { reading, effective, file } = resolveReading(stores, params.reading);
  if (!file || (file.status !== "indexed" && file.status !== "no_text")) {
    throw new ToolError(`Reading ${effective.key} is not indexed yet (status: ${file?.status ?? "unindexed"}). Run refresh first.`, "not_indexed");
  }
  const totalPages = file.page_count ?? 0;
  if (totalPages === 0) {
    throw new ToolError(`Reading ${effective.key} has no extracted pages/locations.`, "empty");
  }
  const filePage = params.file_page ?? params.start_page;
  const endFilePage = params.end_file_page ?? params.end_page;

  let startIdx: number;
  let endIdx: number;
  if (params.section?.trim()) {
    const q = params.section.trim().toLowerCase();
    const outline = stores.index.prepare("SELECT ord, level, title, path, start_page FROM outline WHERE reading_uuid = ? ORDER BY ord ASC")
      .all(reading.uuid) as { ord: number; level: number; title: string; path: string; start_page: number | null }[];
    const idx = outline.findIndex((o) => o.path.toLowerCase() === q || o.title.toLowerCase() === q);
    const at = idx >= 0 ? idx : outline.findIndex((o) => o.path.toLowerCase().includes(q) || o.title.toLowerCase().includes(q));
    if (at < 0 || outline[at].start_page === null) {
      throw new ToolError(`Section "${params.section}" not found in ${effective.key}; get_reading_outline lists them.`, "section_not_found");
    }
    startIdx = outline[at].start_page!;
    const level = outline[at].level;
    const next = outline.slice(at + 1).find((o) => o.level <= level && o.start_page !== null && o.start_page! > startIdx);
    endIdx = next ? next.start_page! - 1 : totalPages - 1;
  } else if (params.paragraph !== undefined) {
    startIdx = pageIndexByParagraph(stores, reading.uuid, effective.key, params.paragraph);
    endIdx = params.end_paragraph !== undefined ? pageIndexByParagraph(stores, reading.uuid, effective.key, params.end_paragraph) : startIdx;
  } else if (params.page_label?.trim()) {
    startIdx = pageIndexByLabel(stores, reading.uuid, effective.key, params.page_label, file.label_source);
    endIdx = params.end_page_label?.trim()
      ? pageIndexByLabel(stores, reading.uuid, effective.key, params.end_page_label, file.label_source)
      : endFilePage !== undefined ? endFilePage - 1 : startIdx;
  } else {
    const first = filePage ?? 1;
    if (first < 1 || first > totalPages) {
      throw new ToolError(`file_page ${first} is outside 1–${totalPages} for ${effective.key}.`, "out_of_range");
    }
    startIdx = first - 1;
    endIdx = endFilePage !== undefined ? endFilePage - 1 : totalPages - 1;
  }
  if (endIdx < startIdx) {
    throw new ToolError(`The range ends (file_page ${endIdx + 1}) before it starts (file_page ${startIdx + 1}).`, "out_of_range");
  }
  endIdx = Math.min(endIdx, totalPages - 1);

  const maxChars = Math.max(500, Math.min(40_000, params.max_chars ?? 12_000));
  const rows = stores.index.prepare(`
    SELECT page_index, label, section, para_num, text
    FROM pages
    WHERE reading_uuid = ? AND page_index BETWEEN ? AND ?
    ORDER BY page_index ASC
  `).all(reading.uuid, startIdx, endIdx) as Pick<PageRow, "page_index" | "label" | "section" | "para_num" | "text">[];

  const pages: { file_page: number; page_label: string | null; section: string | null; paragraph: number | null; text: string }[] = [];
  let chars = 0;
  let stoppedAt: number | null = null;
  for (const r of rows) {
    if (pages.length > 0 && chars + r.text.length > maxChars) {
      stoppedAt = r.page_index + 1;
      break;
    }
    pages.push({
      file_page: r.page_index + 1,
      page_label: labelToSend(r.label, file.label_source),
      section: r.section,
      paragraph: r.para_num,
      text: r.text,
    });
    chars += r.text.length;
  }

  return {
    reading: effective.key,
    citekey: effective.citekey,
    citekey_source: effective.citekeySource,
    title: effective.title,
    format: reading.format,
    page_kind: file.page_kind,
    page_count: totalPages,
    label_source: file.label_source,
    ...(file.status === "no_text" ? { note: "This PDF has (almost) no text layer: it is a scan. render_page shows its pages." } : {}),
    truncated: stoppedAt !== null,
    next_file_page: stoppedAt,
    pages,
  };
}

export async function renderReadingPage(
  stores: Stores,
  params: { reading: string; file_page?: number; page_label?: string; scale?: number; dpi?: number },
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

  // scale as papers-mcp and corpus-mcp take it (1 = 72 dpi); dpi, the former name, still works for one release.
  const scale = Math.max(1, Math.min(300 / 72, params.scale ?? (params.dpi !== undefined ? params.dpi / 72 : 1.5)));
  const rendered = await renderPdfPage(bytes, pageIndex + 1, scale);
  const pageRow = stores.index.prepare("SELECT label FROM pages WHERE reading_uuid = ? AND page_index = ?").get(reading.uuid, pageIndex) as
    | { label: string | null }
    | undefined;

  return {
    reading: effective.key,
    citekey: effective.citekey,
    title: effective.title,
    file_page: pageIndex + 1,
    page_label: labelToSend(pageRow?.label ?? null, file?.label_source ?? null),
    label_source: file?.label_source ?? null,
    scale,
    width: rendered.width,
    height: rendered.height,
    pngBase64: rendered.png,
  };
}

export interface CiteParams {
  reading: string;
  file_page?: number;
  end_file_page?: number;
  page_label?: string;
  end_page_label?: string;
  section?: string;
  paragraph?: number;
  end_paragraph?: number;
  /** Instead of a position: the passage's words, found in the reading (near file_page/page_label when given). */
  quote?: string;
  ligatures?: boolean;
}

/**
 * A reading's citation, as papers-mcp's and corpus-mcp's cite_passage give it: the CSL JSON item (csl, id = the
 * citekey), a CSL locator for the place, the position, and warnings. The place is named by file_page or
 * page_label range, section, paragraph range, or by the passage's words (quote). The locator follows quote-mcp's
 * ladder: a trusted printed page; else the section path's chapter or section; else the paragraph; else null. A
 * file position is never cited as a page (labelToSend).
 */
export async function citePassage(stores: Stores, params: CiteParams) {
  const { reading, effective, file } = resolveReading(stores, params.reading);
  if (!file || file.status !== "indexed") {
    throw new ToolError(`Reading ${effective.key} is not indexed (status: ${file?.status ?? "unindexed"}).`, "not_indexed");
  }
  const labelSource = file.label_source;
  const warnings: string[] = [];
  const pageRow = stores.index.prepare("SELECT page_index, label, section, para_num FROM pages WHERE reading_uuid = ? AND page_index = ?");
  type Place = { page_index: number; label: string | null; section: string | null; para_num: number | null };
  const at = (idx: number): Place => {
    const row = pageRow.get(reading.uuid, idx) as Place | undefined;
    if (!row) throw new ToolError(`file_page ${idx + 1} is outside 1–${file.page_count ?? 0} for ${effective.key}.`, "out_of_range");
    return row;
  };

  let startIdx: number | null = null;
  let endIdx: number | null = null;
  let anchor: Record<string, unknown> | null = null;
  let sectionOnly: string | null = null;

  if (params.quote?.trim()) {
    const needle = params.quote.trim();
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
    let hintIdx: number | null = null;
    if (params.file_page !== undefined) hintIdx = params.file_page - 1;
    else if (params.page_label?.trim()) {
      const found = allPages.find((p) => (p.label ?? "").toLowerCase() === params.page_label!.trim().toLowerCase());
      if (found) hintIdx = found.page_index;
    }
    let hit = hintIdx !== null
      ? locate(allPages.filter((p) => p.page_index >= hintIdx! - 2 && p.page_index <= hintIdx! + 2).map(toMatchPage), needle, { ligatures })
      : null;
    if (!hit) hit = locate(allPages.map(toMatchPage), needle, { ligatures });
    if (!hit) throw new ToolError(`Quote not found in ${effective.key}. Check the exact wording with read_reading.`, "quote_not_found");
    startIdx = hit.start_page;
    endIdx = hit.end_page;
    anchor = {
      file_page: hit.start_page + 1,
      start_offset: hit.start_offset,
      end_file_page: hit.end_page + 1,
      end_offset: hit.end_offset,
      prefix: hit.prefix,
      suffix: hit.suffix,
      text: hit.text,
      ...(hit.reading ? { reading: hit.reading, restored: hit.restored } : {}),
    };
  } else if (params.paragraph !== undefined) {
    startIdx = pageIndexByParagraph(stores, reading.uuid, effective.key, params.paragraph);
    endIdx = params.end_paragraph !== undefined ? pageIndexByParagraph(stores, reading.uuid, effective.key, params.end_paragraph) : startIdx;
  } else if (params.page_label?.trim()) {
    startIdx = pageIndexByLabel(stores, reading.uuid, effective.key, params.page_label, labelSource);
    endIdx = params.end_page_label?.trim() ? pageIndexByLabel(stores, reading.uuid, effective.key, params.end_page_label, labelSource) : startIdx;
  } else if (params.file_page !== undefined) {
    startIdx = params.file_page - 1;
    endIdx = params.end_file_page !== undefined ? params.end_file_page - 1 : startIdx;
  } else if (params.section?.trim()) {
    const q = params.section.trim().toLowerCase();
    const row = stores.index.prepare("SELECT path, start_page FROM outline WHERE reading_uuid = ? AND (lower(path) = ? OR lower(title) = ?) ORDER BY ord LIMIT 1")
      .get(reading.uuid, q, q) as { path: string; start_page: number | null } | undefined;
    if (!row) throw new ToolError(`Section "${params.section}" not found in ${effective.key}; get_reading_outline lists them.`, "section_not_found");
    sectionOnly = row.path;
  }
  if (startIdx !== null && endIdx !== null && endIdx < startIdx) {
    throw new ToolError(`The range ends (file_page ${endIdx + 1}) before it starts (file_page ${startIdx + 1}).`, "out_of_range");
  }

  let locator: CslLocator | null = null;
  let position: Record<string, unknown> | null = null;
  if (startIdx !== null) {
    const a = at(startIdx);
    const b = at(endIdx ?? startIdx);
    const pageLabel = labelToSend(a.label, labelSource);
    const endPageLabel = labelToSend(b.label, labelSource);
    locator = citeLocator({ pageLabel, endPageLabel, section: a.section, paragraph: a.para_num });
    position = {
      file_page: a.page_index + 1,
      end_file_page: b.page_index + 1,
      page_label: pageLabel,
      end_page_label: endPageLabel,
      label_source: labelSource,
      section: a.section,
      paragraph: a.para_num,
      end_paragraph: b.para_num,
      coverage: reading.coverage,
      excerpt_range: reading.excerpt_range,
    };
    if (reading.format === "pdf" && !pageLabel) {
      if (labelSource === "unpaginated") warnings.push("The PDF is unpaginated (get_reading_outline says whether pinned or detected): it has no printed page numbers, so it is cited by section.");
      else if (labelSource === "file") warnings.push("The PDF's page labels are only file positions, so no page is cited. Check a page with render_page, then pin the printed numbering with pin_page_labels (in another portal), or pin it unpaginated: true if it has no printed page numbers; until then it is cited by section.");
      else warnings.push("The page has no label, so no page is cited.");
    }
    if (labelSource === "inferred" && pageLabel) warnings.push("The printed page was read from the folios; render_page shows the page if the citation needs checking.");
  } else if (sectionOnly !== null) {
    locator = citeLocator({ pageLabel: null, endPageLabel: null, section: sectionOnly, paragraph: null });
    position = { section: sectionOnly, label_source: labelSource, coverage: reading.coverage, excerpt_range: reading.excerpt_range };
  }
  if (!locator && position) warnings.push("This place has no printed page, section or paragraph number, so the citation has no locator.");
  if (reading.coverage === "excerpt") {
    warnings.push(`This reading is an excerpt${reading.excerpt_range ? ` (${reading.excerpt_range})` : ""} of a larger work; the locator is within that work only if its printed pages are pinned.`);
  }

  const { csl, source: cslSource } = await resolveCsl(effective, stores.config.holdingsUrl, stores.fetchFn);
  const bookLink = reading.coverage === "excerpt" ? effective.links.find((l) => l.relation === "excerpt_of" && l.item) : undefined;
  const book = bookLink?.item
    ? { zotero: `zotero:${bookLink.zotero_library}/${bookLink.zotero_key}`, citekey: bookLink.item.citekey ?? null, title: bookLink.item.title }
    : null;
  if (book) {
    warnings.push(
      book.citekey
        ? `This is a chapter scanned from the book "${book.title}": cite the book (citekey "${book.citekey}", ${book.zotero}) with this locator, not the chapter. Don't file the chapter in Zotero.`
        : `This is a chapter scanned from the book "${book.title}" (${book.zotero}), which has no citekey in Zotero yet: give the book one there, then cite it with this locator. Don't file the chapter.`,
    );
  } else if (reading.coverage === "excerpt" && effective.citekeySource === "proposed") {
    warnings.push(`The citekey "${effective.citekey}" is only proposed. This excerpt isn't linked to its book: if the book is in Zotero, link it with pin_citekey(..., zotero_key: <the book's key>, relation: "excerpt_of") and cite the book, rather than filing the excerpt.`);
  } else if (effective.citekeySource === "proposed") {
    warnings.push(`The citekey "${effective.citekey}" is only proposed: the reading isn't filed in Zotero. File it (file_reading, or zotero_add_item then pin_citekey) before the citekey is relied on.`);
  }

  const archiveUrl = archiveUrlFor(stores.config.archiveUrl, reading);
  return {
    reading: effective.key,
    citekey: effective.citekey,
    citekey_source: effective.citekeySource,
    title: effective.title,
    format: reading.format,
    page_kind: file.page_kind,
    csl_source: cslSource,
    csl,
    locator,
    locator_text: locatorText(locator),
    position,
    ...(archiveUrl ? { archive_url: archiveUrl } : {}),
    ...(book ? { book } : {}),
    ...(anchor ? { anchor } : {}),
    ...(warnings.length ? { warnings } : {}),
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
  const anchors = reanchorAnchors(stores.data, stores.index, [reading.uuid]);
  const sample = (rel?.labels ?? []).slice(0, 10).map((label, i) => ({
    file_page: i + 1,
    page_label: labelToSend(label, rel?.source ?? null),
  }));

  return {
    reading: effective.key,
    title: effective.title,
    label_source: rel?.source ?? null,
    page_count: pageCount,
    sample,
    anchors,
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
    reanchorAnchors(stores.data, stores.index, [reading.uuid]);
  }

  return pinCitekeyView(stores, reading.uuid);
}

/** A reading's citekey and Zotero links, as pin_citekey answers. */
function pinCitekeyView(stores: Stores, ref: string) {
  const updated = resolveReading(stores, ref);
  return {
    reading: updated.effective.key,
    citekey: updated.effective.citekey,
    citekey_source: updated.effective.citekeySource,
    coverage: updated.reading.coverage,
    excerpt_range: updated.reading.excerpt_range,
    zotero_links: updated.effective.links.map((l) => ({ library: l.zotero_library, key: l.zotero_key, relation: l.relation })),
  };
}

export type FilingState = "matched" | "citekey_differs" | "not_matched" | "not_checked";

/**
 * Asks holdings-mcp to refresh its Zotero mirror, then syncs ours from it, within a deadline: so a reading filed a
 * moment ago (zotero_add_item) is in the mirror when its match is checked. Returns what went wrong, if anything;
 * null when this server doesn't mirror Zotero.
 */
async function refreshForFiling(stores: Stores, deadlineMs = 45_000): Promise<{ notes: string[]; pending: boolean } | null> {
  const api = stores.config.zotero.apiBase;
  if (!api || api.toLowerCase() === "off") {
    // The link is saved all the same, and quote-mcp has a mirror of its own.
    tellQuotes(stores);
    return null;
  }
  const fetchFn = stores.fetchFn ?? fetch;
  const notes: string[] = [];
  const work = (async () => {
    if (stores.config.holdingsUrl) {
      try {
        const res = await fetchFn(new URL("/api/refresh", stores.config.holdingsUrl), { method: "POST", signal: AbortSignal.timeout(30_000) });
        await res.body?.cancel();
        if (!res.ok) notes.push(`holdings-mcp answered ${res.status} to the refresh`);
      } catch (err) {
        notes.push(`holdings-mcp didn't answer the refresh (${(err as Error).message})`);
      }
    }
    try {
      await syncZoteroMirror(stores.data, stores.index, {
        apiBase: api,
        library: stores.config.zotero.library,
        apiKey: stores.config.zotero.apiKey,
        fetchFn: stores.fetchFn,
      });
    } catch (err) {
      notes.push(`the Zotero mirror sync failed (${(err as Error).message})`);
    }
    tellQuotes(stores);
    return false;
  })();
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(true), deadlineMs); });
  try {
    const pending = await Promise.race([work, late]);
    return { notes, pending };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Where a reading stands in Zotero after a pin, as corpus-mcp's pin_citekey answers: the linked item, and
 * zotero_state matched (linked, in the mirror, and for a `same` link carrying the reading's citekey),
 * citekey_differs, not_matched, or not_checked, with zotero_note saying why when it isn't matched.
 */
export function filingState(stores: Stores, ref: string, refresh: { notes: string[]; pending: boolean } | null) {
  if (!refresh) {
    return { zotero: null, zotero_state: "not_checked" as FilingState, zotero_note: "This server doesn't mirror Zotero (READINGS_ZOTERO_API is off), so the match wasn't checked." };
  }
  const { reading, effective } = resolveReading(stores, ref);
  const trouble = refresh.pending
    ? "The refresh from Zotero is taking longer than expected and carries on in the background; the pin is saved, and pinning again re-checks."
    : refresh.notes.length ? `${refresh.notes.join("; ")}; the pin is saved, and pinning again re-checks.` : "";
  const link = effective.links.find((l) => l.relation === "same") ?? effective.links.find((l) => l.relation === "excerpt_of") ?? null;
  if (!link) {
    const byKey = stores.index.prepare("SELECT key FROM zotero_items WHERE citekey = ? COLLATE NOCASE AND trashed = 0 ORDER BY key").pluck().all(effective.citekey) as string[];
    const why = byKey.length
      ? `Zotero item ${byKey.join(", ")} has the citekey "${effective.citekey}" but isn't linked to this reading: pin_citekey with zotero_key, or add "Reading-ID: reading:${reading.uuid}" to its Extra.`
      : `No Zotero item is linked to this reading or carries "Reading-ID: reading:${reading.uuid}" in Extra: pass the new item's zotero_key.`;
    return { zotero: null, zotero_state: "not_matched" as FilingState, zotero_note: [why, trouble].filter(Boolean).join(" ") };
  }
  const item = link.item && !link.item.trashed ? link.item : null;
  const zotero = {
    library: link.zotero_library,
    key: link.zotero_key,
    citekey: item?.citekey ?? null,
    relation: link.relation,
    matched_by: matchedBy(link, reading.uuid),
  };
  if (!item) {
    const why = link.item?.trashed
      ? `Zotero item ${link.zotero_key} is in Zotero's trash.`
      : `Zotero item ${link.zotero_key} isn't in the mirror yet (holdings-mcp refreshes every few minutes).`;
    return { zotero, zotero_state: "not_matched" as FilingState, zotero_note: [why, trouble].filter(Boolean).join(" ") };
  }
  if (link.relation === "same" && item.citekey?.toLowerCase() !== effective.citekey.toLowerCase()) {
    const why = item.citekey
      ? `Zotero item ${item.key} is this reading, but its citekey is "${item.citekey}", not "${effective.citekey}". Pin "${item.citekey}", or change the key in Zotero (zotero_update_item citation_key).`
      : `Zotero item ${item.key} is this reading but has no citekey: set its citation_key to "${effective.citekey}" (zotero_update_item), then pin again.`;
    return { zotero, zotero_state: "citekey_differs" as FilingState, zotero_note: why };
  }
  const notes: string[] = [];
  if (zotero.matched_by !== "reading_id" && link.relation === "same") {
    notes.push(`Add "Reading-ID: reading:${reading.uuid}" to the item's Extra so the link survives a rebuild of readings-mcp's data.`);
  }
  return { zotero, zotero_state: "matched" as FilingState, zotero_note: notes.length ? notes.join(" ") : null };
}

/**
 * pin_citekey as the commit point of filing a reading: records the pin and link (pinCitekey), then, when a citekey
 * or Zotero item was given, refreshes the Zotero mirror through holdings-mcp, tells quote-mcp, and answers with the
 * match. A failed or slow refresh never undoes the pin.
 */
export async function commitPin(stores: Stores, params: Parameters<typeof pinCitekey>[1], deadlineMs?: number) {
  const pinned = pinCitekey(stores, params);
  if (params.clear || params.unlink_zotero_key || !(params.citekey?.trim() || params.zotero_key?.trim())) return pinned;
  const refresh = await refreshForFiling(stores, deadlineMs);
  const after = pinCitekeyView(stores, pinned.reading);
  return { ...after, ...filingState(stores, pinned.reading, refresh) };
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
 * How a Zotero link was made, for holdings-mcp's matched_by: "reading_id" when the mirrored item carries this
 * reading's "Reading-ID:" in Extra (the link survives a rebuild of data.db), else "pinned" (pin_citekey or the admin
 * page linked it explicitly). Not linked_by, which records who made the link.
 */
function matchedBy(link: { item?: { reading_uuid: string | null; trashed: number } }, uuid: string): "reading_id" | "pinned" {
  return link.item && !link.item.trashed && link.item.reading_uuid?.toLowerCase() === uuid.toLowerCase() ? "reading_id" : "pinned";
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
      authors: authorList(effective),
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
        ? { library: link.zotero_library, key: link.zotero_key, relation: link.relation, matched_by: matchedBy(link, r.uuid) }
        : null,
      archive_url: archiveUrlFor(stores.config.archiveUrl, r),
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
  const { reading, effective } = resolveReading(stores, ref);
  const { csl, source } = await resolveCsl(effective, stores.config.holdingsUrl, stores.fetchFn);
  const archiveUrl = archiveUrlFor(stores.config.archiveUrl, reading);
  const item = archiveUrl && !csl.URL ? { ...csl, URL: archiveUrl } : csl;
  const payload = {
    key: effective.key,
    citekey: effective.citekey,
    citekey_source: effective.citekeySource,
    csl_source: source,
    ...(archiveUrl ? { archive_url: archiveUrl } : {}),
    item,
  };
  const body = JSON.stringify(payload);
  const etag = `"${createHash("sha256").update(body).digest("hex").slice(0, 32)}"`;
  return { payload, body, etag };
}
