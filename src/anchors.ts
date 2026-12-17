import { createHash, randomUUID } from "node:crypto";
import { CONTEXT, HAS_LIGATURE, type MatchPage, type QuoteAnchor, damagedSpellings, joinedPageText, locate, normalizeQuote } from "@jmajerus/pdf-text";
import { type DB, type ReadingRow, getMeta, now, setMeta } from "./db.js";
import { labelToSend } from "./labels.js";
import { type ResolvedReading, type Stores, resolveReading, ToolError } from "./readings.js";

/**
 * Verify and anchors for quote-mcp (PLAN.md "Suite LAN wire contracts" §3 and Stage 5), the same API papers-mcp's
 * src/anchors.ts answers (after corpus-mcp's for books), keyed by reading rather than Zotero item. quote-mcp owns the
 * quote; readings-mcp checks its words against a reading's text (POST /api/verify), keeps where they are (POST and
 * DELETE /api/anchors), and finds them again after a re-index or a page-label pin, numbering every change so
 * quote-mcp can follow them (GET /api/anchors/changes). GET /api/readings/items lists the readings with text, so
 * quote-mcp knows which works to send here.
 *
 * An anchor names its reading by reading_uuid and carries no `zotero` field: quote-mcp tells papers-mcp's anchors
 * (zotero + attachment) from corpus-mcp's (calibre_uuid) by that field, so a readings anchor must not have it.
 * Pages are 0-based page_index values, opaque to callers; for reflowable formats each is one paragraph or heading.
 */

export const MAX_QUOTE = 2000;

/** A reading as verify and the items feed name it. */
export interface ReadingRef {
  reading_uuid: string;
  key: string;
  zotero: { library: string; key: string; relation: string } | null;
  title: string;
  authors: string[];
  year: number | null;
  citekey: string;
  citekey_source: string;
  format: string;
  coverage: string;
  excerpt_range: string | null;
}

/** An anchor as the API sends it. */
export interface Anchor {
  reading_uuid: string;
  sha256: string | null;
  start_page: number; start_offset: number; end_page: number; end_offset: number;
  /** Printed page labels: null unless label_source is printed numbering (pinned, pdf, inferred, zotero_pages). */
  page_label: string | null; end_page_label: string | null;
  label_source: string | null;
  section: string | null;
  /** The 1-based body paragraphs the quote starts and ends in (reflowable formats); null for PDFs and headings. */
  paragraph: number | null;
  end_paragraph: number | null;
  prefix: string; suffix: string; text: string;
  /** The printed reading, when the stored text lost letters to ligatures. */
  reading?: string;
}

interface AnchorRow {
  quote_id: number; reading_uuid: string; sha256: string | null;
  start_page: number; start_offset: number; end_page: number; end_offset: number;
  page_label: string | null; end_page_label: string | null; label_source: string | null; section: string | null; para_num: number | null; end_para_num: number | null;
  prefix: string; suffix: string; text: string; reading: string | null; status: "verified" | "orphaned"; created_at: string; updated_at: string;
}

type ChangeKind = "stored" | "replaced" | "reanchored" | "orphaned" | "found" | "deleted";

/** An answer for the HTTP layer: a status and a JSON body (none for 204). */
export interface ApiAnswer { status: number; body?: unknown }

/** A reading's indexed text file: one per reading. */
interface TextFile { reading_uuid: string; sha256: string | null; page_count: number; label_source: string | null }

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const bad = (error: string): ApiAnswer => ({ status: 400, body: { error } });
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ZOTERO_KEY = /^zotero:(?:([^/]+\/[^/]+)\/)?([A-Z0-9]{8})$/i;

export function readingRef(res: ResolvedReading): ReadingRef {
  const eff = res.effective;
  const link = eff.links.find((l) => l.relation === "same") ?? eff.links.find((l) => l.relation === "excerpt_of") ?? null;
  return {
    reading_uuid: res.reading.uuid,
    key: eff.key,
    zotero: link ? { library: link.zotero_library, key: link.zotero_key, relation: link.relation } : null,
    title: eff.title,
    authors: eff.authors.map((a) => (a.literal ? a.literal : [a.given, a.family].filter(Boolean).join(" "))).filter(Boolean),
    year: eff.year,
    citekey: eff.citekey,
    citekey_source: eff.citekeySource,
    format: res.reading.format,
    coverage: res.reading.coverage,
    excerpt_range: res.reading.excerpt_range,
  };
}

/** The canonical UUID an alias names (reading_aliases), as resolveReading follows it. */
function canonicalUuid(data: DB, uuid: string): string {
  let cur = uuid.toLowerCase();
  for (let i = 0; i < 8; i++) {
    const row = data.prepare("SELECT uuid FROM reading_aliases WHERE old_uuid = ?").get(cur) as { uuid: string } | undefined;
    if (!row || row.uuid.toLowerCase() === cur) break;
    cur = row.uuid.toLowerCase();
  }
  return cur;
}

/**
 * The readings a key names. A Zotero item's key (or zotero:<library>/<key>, or its Zotero citekey) names every reading
 * linked to it: the reading filed as it, or each chapter scanned from a shelf book (excerpt_of). Anything else
 * (reading:<uuid>, a bare UUID, a pinned or proposed citekey) names one reading, as resolveReading finds it.
 */
export function readingsFor(stores: Stores, rawKey: string): ResolvedReading[] {
  const key = rawKey.trim().replace(/^@/, "");
  const linked = (zKey: string, library?: string) => {
    const rows = stores.data.prepare(`SELECT DISTINCT reading_uuid FROM zotero_links WHERE zotero_key = ?${library ? " AND zotero_library = ?" : ""}
      ORDER BY CASE relation WHEN 'same' THEN 0 ELSE 1 END, linked_at`).all(...(library ? [zKey, library] : [zKey])) as { reading_uuid: string }[];
    const fromMirror = stores.index.prepare("SELECT reading_uuid FROM zotero_items WHERE key = ? AND trashed = 0 AND reading_uuid IS NOT NULL").pluck().get(zKey) as string | undefined;
    const uuids = [...new Set([...rows.map((r) => r.reading_uuid), ...(fromMirror ? [fromMirror] : [])].map((u) => canonicalUuid(stores.data, u)))];
    return uuids.flatMap((u) => {
      try {
        return [resolveReading(stores, u)];
      } catch {
        return [];
      }
    });
  };
  if (UUID.test(key.replace(/^reading:/i, ""))) return safeResolve(stores, key);
  const zot = ZOTERO_KEY.exec(key);
  if (zot) {
    if (zot[1] && zot[1] !== stores.config.zotero.library) return [];
    return linked(zot[2].toUpperCase(), zot[1]);
  }
  if (/^[A-Z0-9]{8}$/.test(key)) {
    const found = linked(key);
    if (found.length) return found;
  }
  // A Zotero citekey that a shelf book carries names its excerpts; a pinned citekey wins over it.
  const pinned = stores.data.prepare("SELECT reading_uuid FROM citekeys WHERE citekey = ?").pluck().get(key) as string | undefined;
  if (!pinned) {
    const items = stores.index.prepare("SELECT key FROM zotero_items WHERE citekey = ? COLLATE NOCASE AND trashed = 0").pluck().all(key) as string[];
    const viaItems = items.flatMap((k) => linked(k));
    if (viaItems.length) return viaItems;
  }
  return safeResolve(stores, key);
}

function safeResolve(stores: Stores, key: string): ResolvedReading[] {
  try {
    return [resolveReading(stores, key)];
  } catch (err) {
    if (err instanceof ToolError && err.code === "not_found") return [];
    throw err;
  }
}

/** A reading's indexed text, or null when it has none. */
function textFile(index: DB, uuid: string): TextFile | null {
  return (index.prepare("SELECT reading_uuid, sha256, page_count, label_source FROM files WHERE reading_uuid = ? AND status = 'indexed' AND page_count > 0")
    .get(uuid) as TextFile | undefined) ?? null;
}

function pagesOf(db: DB, uuid: string, from: number, to: number): MatchPage[] {
  return db.prepare("SELECT page_index, label, section AS section_path, separator_before, text FROM pages WHERE reading_uuid = ? AND page_index BETWEEN ? AND ? ORDER BY page_index")
    .all(uuid, Math.max(0, from), to) as MatchPage[];
}

/** Words of a quote worth looking up: the longest, those without ligature runs first (they are indexed as written). */
function lookupWords(text: string, max: number): string[] {
  const all = [...new Set(normalizeQuote(text).split(/[^\p{L}\p{N}']+/u).filter(Boolean))];
  const long = all.filter((w) => w.length > 3);
  return (long.length ? long : all)
    .sort((a, b) => Number(HAS_LIGATURE.test(a)) - Number(HAS_LIGATURE.test(b)) || b.length - a.length).slice(0, max);
}

/** Each word as any of its spellings in a text that lost ligature letters ("afer", "dierent"). */
const spellings = (w: string) => {
  const forms = [...new Set([w, ...damagedSpellings(w)])].map((v) => `"${v.replace(/"/g, '""')}"`);
  return forms.length > 1 ? `(${forms.join(" OR ")})` : forms[0];
};

/**
 * The quote's place in one reading, searched outward from the given page (0-based): that page, a page either side,
 * two either side, then the pages the full-text index suggests, as papers-mcp searches a PDF. For reflowable formats
 * a "page" is a paragraph, so the windows are wider.
 */
export function findIn(db: DB, uuid: string, page: number | undefined, text: string, reflowable = false): QuoteAnchor | null {
  const tried = new Set<string>();
  const attempt = (from: number, to: number) => {
    const key = `${from}-${to}`;
    if (tried.has(key)) return null;
    tried.add(key);
    const pages = pagesOf(db, uuid, from, to);
    return pages.length ? locate(pages, text, { ligatures: true }) : null;
  };
  const w = reflowable ? 6 : 1;
  if (page !== undefined) {
    for (const [from, to] of [[page, page], [page, page + w], [page - w, page], [page - 2 * w, page + 2 * w]]) {
      const hit = attempt(from, to);
      if (hit) return hit;
    }
  }
  const words = lookupWords(text, 4);
  if (!words.length) return null;
  const pages = db.prepare("SELECT DISTINCT page_index FROM passages WHERE passages MATCH ? AND reading_uuid = ? ORDER BY bm25(passages) LIMIT 6").pluck();
  for (const joiner of [" AND ", " OR "]) {
    for (const q of pages.all(words.map(spellings).join(joiner), uuid) as number[]) {
      const hit = attempt(q - w, q + w);
      if (hit) return hit;
    }
  }
  return null;
}

/** A printed page or range ("p. 211–212"); null when the page has no printed label, as papers-mcp gives it. */
function locator(start: string | null, end: string | null): string | null {
  return start ? `p. ${start}${end && end !== start ? `–${end}` : ""}` : null;
}

/** Passages near the quote's words, for one that couldn't be found as written. */
function closest(db: DB, files: TextFile[], text: string) {
  const words = lookupWords(text, 8);
  if (!words.length || !files.length) return [];
  const rows = db.prepare(`SELECT p.reading_uuid, p.page_index, pg.label, pg.section, pg.para_num, f.label_source, snippet(passages, 0, '«', '»', '…', 30) AS snippet
    FROM passages p JOIN pages pg ON pg.reading_uuid = p.reading_uuid AND pg.page_index = p.page_index
    JOIN files f ON f.reading_uuid = p.reading_uuid
    WHERE passages MATCH ? AND p.reading_uuid IN (SELECT value FROM json_each(?)) ORDER BY bm25(passages) LIMIT 3`)
    .all(words.map(spellings).join(" OR "), JSON.stringify(files.map((f) => f.reading_uuid))) as
    { reading_uuid: string; page_index: number; label: string | null; section: string | null; para_num: number | null; label_source: string | null; snippet: string }[];
  return rows.map((r) => {
    const label = labelToSend(r.label, r.label_source);
    return {
      reading_uuid: r.reading_uuid, file_page: r.page_index + 1, page_label: label, label_source: r.label_source,
      section: r.section, paragraph: r.para_num, locator: locator(label, null), snippet: r.snippet,
    };
  });
}

function anchorOf(db: DB, file: TextFile, a: QuoteAnchor): Anchor {
  const page = db.prepare<[string, number], { label: string | null; section: string | null; para_num: number | null }>(
    "SELECT label, section, para_num FROM pages WHERE reading_uuid = ? AND page_index = ?",
  );
  const s = page.get(file.reading_uuid, a.start_page);
  const e = page.get(file.reading_uuid, a.end_page);
  return {
    reading_uuid: file.reading_uuid, sha256: file.sha256,
    start_page: a.start_page, start_offset: a.start_offset, end_page: a.end_page, end_offset: a.end_offset,
    page_label: labelToSend(s?.label ?? null, file.label_source), end_page_label: labelToSend(e?.label ?? null, file.label_source),
    label_source: file.label_source, section: s?.section ?? null, paragraph: s?.para_num ?? null, end_paragraph: e?.para_num ?? null,
    prefix: a.prefix, suffix: a.suffix, text: a.text,
    ...(a.reading && a.reading !== a.text ? { reading: a.reading } : {}),
  };
}

const fromRow = (r: AnchorRow): Anchor => ({
  reading_uuid: r.reading_uuid, sha256: r.sha256,
  start_page: r.start_page, start_offset: r.start_offset, end_page: r.end_page, end_offset: r.end_offset,
  page_label: r.page_label, end_page_label: r.end_page_label, label_source: r.label_source, section: r.section, paragraph: r.para_num, end_paragraph: r.end_para_num ?? null,
  prefix: r.prefix, suffix: r.suffix, text: r.text, ...(r.reading ? { reading: r.reading } : {}),
});

/**
 * POST /api/verify { reading, text, file_page? } (item and book are accepted for reading): is this text in this
 * reading, and where? A shelf book's Zotero key names all its excerpts, and each is searched; the passage must be
 * in exactly one of them (409 ambiguous when it is in more). For label_source "file" or "unpaginated", page_label,
 * end_page_label, and locator are null, so a file position is never cited as a printed page; section and paragraph
 * say where the passage is.
 */
export function verifyPassage(stores: Stores, body: unknown): ApiAnswer {
  if (!isObject(body)) return bad("Send { reading, text, file_page? }.");
  const raw = [body.reading, body.item, body.book].find((v) => typeof v === "string" && v.trim()) as string | undefined;
  const wanted = typeof body.text === "string" ? body.text.trim() : "";
  if (!raw) return bad("Send the reading: reading:<uuid>, a Zotero item key or zotero:<library>/<key>, or a citekey.");
  if (!wanted) return bad("Send the text to verify.");
  if (wanted.length > MAX_QUOTE) return bad(`Quotes are limited to ${MAX_QUOTE} characters; this one has ${wanted.length}.`);
  const hint = body.file_page ?? undefined;
  if (hint !== undefined && hint !== null && !(Number.isInteger(hint) && (hint as number) >= 1)) return bad("file_page is a position in the file, from 1.");
  const page = hint === undefined || hint === null ? undefined : (hint as number) - 1;

  let candidates: ResolvedReading[];
  try {
    candidates = readingsFor(stores, raw);
  } catch (err) {
    if (err instanceof ToolError && err.code === "ambiguous") return { status: 409, body: { error: "ambiguous", message: err.message, readings: [] } };
    throw err;
  }
  if (!candidates.length) return { status: 404, body: { error: "no-reading" } };
  const withText = candidates.map((res) => ({ res, file: textFile(stores.index, res.reading.uuid) })).filter((c) => c.file) as
    { res: ResolvedReading; file: TextFile }[];
  if (!withText.length) return { status: 404, body: { error: "no-text", reading: readingRef(candidates[0]) } };

  const hits = withText.flatMap((c) => {
    const found = findIn(stores.index, c.file.reading_uuid, page, wanted, c.res.reading.format !== "pdf");
    return found ? [{ ...c, found }] : [];
  });
  if (hits.length > 1) return { status: 409, body: { error: "ambiguous", readings: hits.map((h) => readingRef(h.res)) } };
  if (!hits.length) {
    const near = closest(stores.index, withText.map((c) => c.file), wanted);
    const best = withText.find((c) => c.file.reading_uuid === near[0]?.reading_uuid) ?? withText[0];
    return { status: 200, body: { match: false, closest: near, reading: readingRef(best.res) } };
  }
  const { res, file, found } = hits[0];
  const anchor = anchorOf(stores.index, file, found);
  const text = found.reading ?? anchor.text;
  const restored = found.reading ? {
    restored: {
      kind: "dropped-ligatures", letters: found.restored, stored_text: anchor.text,
      note: "The reading's PDF text drops letters set as ligatures (\"Te\" for \"The\", \"afer\" for \"after\"). text is the reading's wording with them put back from the quote; stored_text is the extracted text as it is.",
    },
  } : {};
  return {
    status: 200,
    body: {
      match: true, exact: wanted === text, text, ...restored, locator: locator(anchor.page_label, anchor.end_page_label),
      file_page: anchor.start_page + 1, end_file_page: anchor.end_page + 1, page_label: anchor.page_label, end_page_label: anchor.end_page_label,
      label_source: anchor.label_source, section: anchor.section, paragraph: anchor.paragraph,
      end_paragraph: anchor.end_paragraph,
      anchor, reading: readingRef(res),
    },
  };
}

/** The anchor log's id: it changes only when the numbering starts again (a new data.db). */
function logId(data: DB): string {
  const id = getMeta(data, "anchor_log");
  if (id) return id;
  const fresh = randomUUID();
  setMeta(data, "anchor_log", fresh);
  return fresh;
}

function recordChange(data: DB, quoteId: number, kind: ChangeKind, status: string | null, anchor: Anchor | null, at: string): void {
  logId(data);
  data.prepare("INSERT INTO anchor_changes (quote_id, kind, status, anchor, at) VALUES (?, ?, ?, ?, ?)")
    .run(quoteId, kind, status, anchor ? JSON.stringify(anchor) : null, at);
}

function writeAnchor(data: DB, quoteId: number, a: Anchor, status: "verified" | "orphaned", at: string): void {
  data.prepare(`
    INSERT INTO anchors (quote_id, reading_uuid, sha256, start_page, start_offset, end_page, end_offset, page_label, end_page_label,
      label_source, section, para_num, end_para_num, prefix, suffix, text, reading, status, created_at, updated_at)
    VALUES (@quote_id, @reading_uuid, @sha256, @start_page, @start_offset, @end_page, @end_offset, @page_label, @end_page_label,
      @label_source, @section, @paragraph, @end_paragraph, @prefix, @suffix, @text, @reading, @status, @at, @at)
    ON CONFLICT (quote_id) DO UPDATE SET reading_uuid = excluded.reading_uuid, sha256 = excluded.sha256,
      start_page = excluded.start_page, start_offset = excluded.start_offset, end_page = excluded.end_page, end_offset = excluded.end_offset,
      page_label = excluded.page_label, end_page_label = excluded.end_page_label, label_source = excluded.label_source,
      section = excluded.section, para_num = excluded.para_num, end_para_num = excluded.end_para_num, prefix = excluded.prefix, suffix = excluded.suffix, text = excluded.text,
      reading = excluded.reading, status = excluded.status, updated_at = excluded.updated_at`)
    .run({
      quote_id: quoteId, reading_uuid: a.reading_uuid, sha256: a.sha256,
      start_page: a.start_page, start_offset: a.start_offset, end_page: a.end_page, end_offset: a.end_offset,
      page_label: a.page_label, end_page_label: a.end_page_label, label_source: a.label_source, section: a.section, paragraph: a.paragraph, end_paragraph: a.end_paragraph,
      prefix: a.prefix, suffix: a.suffix, text: a.text, reading: a.reading ?? null, status, at,
    });
}

const sameAnchor = (a: Anchor, b: Anchor) => JSON.stringify(a) === JSON.stringify(b);

/** The wording stored at an anchor's offsets now, assembled as locate() assembles it, with its context; null when the pages aren't there. */
function wordingAt(db: DB, uuid: string, a: { start_page: number; start_offset: number; end_page: number; end_offset: number }) {
  const pages = pagesOf(db, uuid, a.start_page, a.end_page);
  if (pages.length !== a.end_page - a.start_page + 1 || a.start_offset > pages[0].text.length || a.end_offset > pages[pages.length - 1].text.length) return null;
  return {
    text: joinedPageText(pages, a.start_offset, a.end_offset).trim(),
    prefix: pages[0].text.slice(Math.max(0, a.start_offset - CONTEXT), a.start_offset),
    suffix: pages[pages.length - 1].text.slice(a.end_offset, a.end_offset + CONTEXT),
  };
}

/** The active reading an anchor's reading_uuid names (following aliases), or null. */
function activeReading(data: DB, uuid: string): ReadingRow | null {
  return (data.prepare("SELECT * FROM readings WHERE uuid = ? AND status = 'active'").get(canonicalUuid(data, uuid)) as ReadingRow | undefined) ?? null;
}

/**
 * POST /api/anchors { quote_id, anchor }: stores the anchor a verify returned, for a quote-mcp quote. It is checked
 * against the reading first: the same file, and the same wording at those offsets; otherwise 409 stale-anchor, and
 * the caller verifies again. Storing the same anchor again changes nothing.
 */
export function storeAnchor(stores: Stores, body: unknown): ApiAnswer {
  if (!isObject(body) || !isObject(body.anchor)) return bad("Send { quote_id, anchor }.");
  const quoteId = body.quote_id;
  if (!Number.isSafeInteger(quoteId) || (quoteId as number) < 1) return bad("quote_id is quote-mcp's id, a positive integer.");
  const a = body.anchor;
  const int = (k: string) => Number.isSafeInteger(a[k]) && (a[k] as number) >= 0;
  if (typeof a.reading_uuid !== "string" || !UUID.test(a.reading_uuid) || typeof a.text !== "string" || !a.text
    || !["start_page", "start_offset", "end_page", "end_offset"].every(int) || (a.end_page as number) < (a.start_page as number)) {
    return bad("The anchor is malformed: post it back as /api/verify returned it.");
  }
  const reading = activeReading(stores.data, a.reading_uuid);
  if (!reading) return { status: 404, body: { error: "no-reading" } };
  const file = textFile(stores.index, reading.uuid);
  if (!file) return { status: 404, body: { error: "no-text" } };
  const stale: ApiAnswer = { status: 409, body: { error: "stale-anchor" } };
  if (reading.uuid.toLowerCase() !== a.reading_uuid.toLowerCase() || a.sha256 !== file.sha256) return stale;
  const at = { start_page: a.start_page as number, start_offset: a.start_offset as number, end_page: a.end_page as number, end_offset: a.end_offset as number };
  const there = wordingAt(stores.index, file.reading_uuid, at);
  if (!there || there.text !== a.text) return stale;
  let restoredReading: string | undefined;
  if (a.reading !== undefined && a.reading !== null && a.reading !== there.text) {
    if (typeof a.reading !== "string" || a.reading.length > MAX_QUOTE) return bad("The anchor's reading is malformed: post the anchor back as /api/verify returned it.");
    const restored = locate([{ page_index: 0, label: null, section_path: null, text: there.text }], a.reading, { ligatures: true });
    if (!restored?.reading || restored.text !== there.text) return bad("The anchor's reading isn't its text with ligature letters restored: post the anchor back as /api/verify returned it.");
    restoredReading = a.reading;
  }
  const anchor = anchorOf(stores.index, file, { ...at, text: there.text, prefix: there.prefix, suffix: there.suffix, ...(restoredReading ? { reading: restoredReading } : {}) } as QuoteAnchor);
  const id = quoteId as number;
  const existing = stores.data.prepare("SELECT * FROM anchors WHERE quote_id = ?").get(id) as AnchorRow | undefined;
  const answer = { quote_id: id, status: "verified", anchor };
  if (existing && existing.status === "verified" && sameAnchor(fromRow(existing), anchor)) return { status: 200, body: answer };
  const when = now();
  stores.data.transaction(() => {
    writeAnchor(stores.data, id, anchor, "verified", when);
    recordChange(stores.data, id, existing ? "replaced" : "stored", "verified", anchor, when);
  })();
  return existing ? { status: 200, body: { ...answer, replaced: true } } : { status: 201, body: answer };
}

/** DELETE /api/anchors/<quote_id>: the quote was deleted, or moved off this reading. */
export function deleteAnchor(stores: Stores, quoteId: number): ApiAnswer {
  const at = now();
  const deleted = stores.data.transaction(() => {
    if (!stores.data.prepare("DELETE FROM anchors WHERE quote_id = ?").run(quoteId).changes) return false;
    recordChange(stores.data, quoteId, "deleted", null, null, at);
    return true;
  })();
  return deleted ? { status: 204 } : { status: 404, body: { error: "no-anchor" } };
}

/** GET /api/anchors/changes?since=N: changes after N, oldest first, a page at a time. */
export function anchorChanges(stores: Stores, since: string | null, limit = 500): ApiAnswer {
  const after = since === null || since === "" ? 0 : Number(since);
  if (!Number.isSafeInteger(after) || after < 0) return bad("since is a change number from 0.");
  const log = logId(stores.data);
  const rows = stores.data.prepare("SELECT * FROM anchor_changes WHERE seq > ? ORDER BY seq LIMIT ?").all(after, limit) as
    { seq: number; quote_id: number; kind: ChangeKind; status: string | null; anchor: string | null; at: string }[];
  const last = rows.length ? rows[rows.length - 1].seq : ((stores.data.prepare("SELECT MAX(seq) FROM anchor_changes").pluck().get() as number | null) ?? 0);
  return { status: 200, body: { log, changes: rows.map((r) => ({ ...r, anchor: r.anchor ? (JSON.parse(r.anchor) as Anchor) : null })), last } };
}

/**
 * After a refresh or a page-label pin: each anchor still at its place keeps it, with its page labels, label_source,
 * section, and paragraph brought up to date. One whose words moved (a replaced file, or a new extractor) is found
 * again by its wording, near the old place, then anywhere in the reading; one that isn't is orphaned, and tried again
 * when its file changes. Each outcome is a change quote-mcp follows. uuids limits it to those readings.
 */
export function reanchorAnchors(data: DB, index: DB, uuids?: string[]): { reanchored: number; orphaned: number; found: number } {
  const counts = { reanchored: 0, orphaned: 0, found: 0 };
  const only = uuids?.length ? new Set(uuids.map((u) => canonicalUuid(data, u))) : null;
  const backfill = data.prepare("UPDATE anchors SET label_source = ?, page_label = ?, end_page_label = ? WHERE quote_id = ?");
  const orphanLabels = (r: AnchorRow, file: TextFile) => {
    const labels = [file.label_source, labelToSend(r.page_label, file.label_source), labelToSend(r.end_page_label, file.label_source)] as const;
    if (labels[0] !== r.label_source || labels[1] !== r.page_label || labels[2] !== r.end_page_label) backfill.run(...labels, r.quote_id);
  };
  for (const r of data.prepare("SELECT * FROM anchors ORDER BY quote_id").all() as AnchorRow[]) {
    const reading = activeReading(data, r.reading_uuid);
    if (only && !only.has(canonicalUuid(data, r.reading_uuid))) continue;
    const file = reading ? textFile(index, reading.uuid) : null;
    const sameFile = file && file.sha256 === r.sha256 && file.reading_uuid.toLowerCase() === r.reading_uuid.toLowerCase();
    if (r.status === "orphaned" && sameFile) {
      orphanLabels(r, file);
      continue;
    }
    if (r.status === "verified" && sameFile) {
      const there = wordingAt(index, file.reading_uuid, r);
      if (there && there.text === r.text) {
        const anchor = anchorOf(index, file, {
          start_page: r.start_page, start_offset: r.start_offset, end_page: r.end_page, end_offset: r.end_offset,
          text: r.text, prefix: there.prefix, suffix: there.suffix, ...(r.reading ? { reading: r.reading } : {}),
        } as QuoteAnchor);
        if (sameAnchor(fromRow(r), anchor)) continue;
        const at = now();
        data.transaction(() => {
          writeAnchor(data, r.quote_id, anchor, "verified", at);
          recordChange(data, r.quote_id, "reanchored", "verified", anchor, at);
        })();
        counts.reanchored++;
        continue;
      }
    }
    if (r.status === "orphaned" && !file) continue;
    const search = (needle: string) => {
      if (!file) return null;
      const near = file.reading_uuid.toLowerCase() === r.reading_uuid.toLowerCase();
      const ranges: [number, number][] = near
        ? [[r.start_page, r.end_page], [r.start_page - 10, r.end_page + 10], [0, file.page_count - 1]]
        : [[0, file.page_count - 1]];
      for (const [from, to] of ranges) {
        const hit = locate(pagesOf(index, file.reading_uuid, from, to), needle, { ligatures: true });
        if (hit) return hit;
      }
      return null;
    };
    const byText = search(r.text);
    const hit = byText ? { ...byText, ...(r.reading ? { reading: r.reading } : {}) } : r.reading ? search(r.reading) : null;
    const at = now();
    data.transaction(() => {
      if (hit && file) {
        const anchor = anchorOf(index, file, hit);
        writeAnchor(data, r.quote_id, anchor, "verified", at);
        const kind = r.status === "orphaned" ? "found" : "reanchored";
        recordChange(data, r.quote_id, kind, "verified", anchor, at);
        counts[kind]++;
      } else {
        // Remember which file it failed against, so the next refresh doesn't search the same file again.
        data.prepare("UPDATE anchors SET status = 'orphaned', sha256 = ?, updated_at = ? WHERE quote_id = ?").run(file?.sha256 ?? null, at, r.quote_id);
        if (file) orphanLabels(r, file);
        if (r.status !== "orphaned") {
          recordChange(data, r.quote_id, "orphaned", "orphaned", fromRow(r), at);
          counts.orphaned++;
        }
      }
    })();
  }
  return counts;
}

/**
 * GET /api/readings/items: quote-mcp's list of the readings with text here, so add_quote sends a work's quotes to
 * readings-mcp when it is listed, with a strong ETag.
 */
export function itemsFeed(stores: Stores): { body: string; etag: string } {
  const rows = stores.data.prepare("SELECT uuid FROM readings WHERE status = 'active' ORDER BY uuid").pluck().all() as string[];
  const items = rows.flatMap((uuid) => {
    const file = stores.index.prepare("SELECT sha256, indexed_at FROM files WHERE reading_uuid = ? AND status = 'indexed' AND page_count > 0").get(uuid) as
      | { sha256: string; indexed_at: string | null }
      | undefined;
    if (!file) return [];
    const ref = readingRef(resolveReading(stores, uuid));
    const former = stores.data.prepare("SELECT old_uuid FROM reading_aliases WHERE uuid = ? ORDER BY old_uuid").pluck().all(uuid) as string[];
    return [{
      reading_uuid: ref.reading_uuid, key: ref.key, former_uuids: former, zotero: ref.zotero, citekey: ref.citekey, citekey_source: ref.citekey_source,
      title: ref.title, format: ref.format, coverage: ref.coverage, excerpt_range: ref.excerpt_range,
      sha256: file.sha256, indexed_at: file.indexed_at,
    }];
  });
  const body = JSON.stringify({ version: 1, items });
  return { body, etag: `"${createHash("sha256").update(body).digest("hex").slice(0, 32)}"` };
}
