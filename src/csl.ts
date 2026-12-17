import type Database from "better-sqlite3";
import { proposeCitekey } from "@jmajerus/citekey";
import type { ReadingRow, StoredAuthor, ZoteroItemRow, ZoteroLinkRow } from "./db.js";

export interface CslAuthor {
  family?: string;
  given?: string;
  literal?: string;
}

export interface CslItem {
  id: string;
  type: string;
  title?: string;
  author?: CslAuthor[];
  issued?: { "date-parts": (string | number)[][] };
  "container-title"?: string;
  publisher?: string;
  URL?: string;
  DOI?: string;
  ISBN?: string;
  page?: string;
  note?: string;
}

export type CitekeySource = "pinned" | "zotero" | "proposed";

export interface EffectiveReading {
  reading: ReadingRow;
  key: string; // reading:<uuid>
  title: string;
  authors: StoredAuthor[];
  year: number | null;
  date: string | null;
  venue: string | null;
  url: string | null;
  doi: string | null;
  isbn: string | null;
  pages: string | null;
  itemType: string;
  citekey: string;
  citekeySource: CitekeySource;
  links: (ZoteroLinkRow & { item?: ZoteroItemRow })[];
  primaryZotero: ZoteroItemRow | null;
  parentZotero: ZoteroItemRow | null;
  collections: string[];
  tags: string[];
}

const ZOTERO_TO_CSL_TYPE: Record<string, string> = {
  article: "article",
  blogPost: "post-weblog",
  book: "book",
  bookSection: "chapter",
  conferencePaper: "paper-conference",
  document: "document",
  journalArticle: "article-journal",
  magazineArticle: "article-magazine",
  manuscript: "manuscript",
  newspaperArticle: "article-newspaper",
  preprint: "article",
  report: "report",
  thesis: "thesis",
  webpage: "webpage",
};

export function cslTypeFor(itemType: string): string {
  return ZOTERO_TO_CSL_TYPE[itemType] ?? "document";
}

function parseJsonArray<T>(raw: string | null | undefined): T[] {
  if (!raw) return [];
  try {
    const v = JSON.parse(raw);
    return Array.isArray(v) ? (v as T[]) : [];
  } catch {
    return [];
  }
}

function parseRawZoteroData(item: ZoteroItemRow | null): Record<string, unknown> {
  if (!item?.data) return {};
  try {
    return JSON.parse(item.data) as Record<string, unknown>;
  } catch {
    return {};
  }
}

export function formatAuthorsDisplay(authors: StoredAuthor[]): string {
  return authors
    .map((a) => (a.literal ? a.literal : [a.given, a.family].filter(Boolean).join(" ") || a.family || ""))
    .filter(Boolean)
    .join("; ");
}

function datePartsFrom(date: string | null, year: number | null): number[][] | undefined {
  if (date) {
    const iso = /^(\d{4})(?:-(\d{2})(?:-(\d{2}))?)?/.exec(date.trim());
    if (iso) {
      const parts = [Number(iso[1])];
      if (iso[2]) parts.push(Number(iso[2]));
      if (iso[3]) parts.push(Number(iso[3]));
      return [parts];
    }
  }
  if (year) return [[year]];
  return undefined;
}

/**
 * Resolves a reading's effective bibliographic metadata by combining `data.readings`,
 * pinned `data.citekeys`, and any linked `index.zotero_items`.
 */
export function resolveEffectiveReading(
  data: Database.Database,
  index: Database.Database,
  reading: ReadingRow,
): EffectiveReading {
  const linkRows = data.prepare(
    "SELECT * FROM zotero_links WHERE reading_uuid = ? ORDER BY CASE relation WHEN 'same' THEN 0 WHEN 'excerpt_of' THEN 1 ELSE 2 END, linked_at ASC",
  ).all(reading.uuid) as ZoteroLinkRow[];

  const getItem = index.prepare("SELECT * FROM zotero_items WHERE key = ? AND trashed = 0");
  const links = linkRows.map((l) => ({
    ...l,
    item: getItem.get(l.zotero_key) as ZoteroItemRow | undefined,
  }));

  const primaryZotero = links.find((l) => l.relation === "same" && l.item)?.item ?? null;
  const parentZotero = links.find((l) => l.relation === "excerpt_of" && l.item)?.item ?? null;
  const primaryRaw = parseRawZoteroData(primaryZotero);
  const parentRaw = parseRawZoteroData(parentZotero);

  const localAuthors = parseJsonArray<StoredAuthor>(reading.authors);
  const zotAuthors = primaryZotero
    ? parseJsonArray<StoredAuthor>(primaryZotero.creators)
    : parentZotero
      ? parseJsonArray<StoredAuthor>(parentZotero.creators)
      : [];

  const title = primaryZotero?.title?.trim() || reading.title || parentZotero?.title?.trim() || "(Untitled reading)";
  const authors = zotAuthors.length ? zotAuthors : localAuthors;
  const year = primaryZotero?.year ?? reading.year ?? parentZotero?.year ?? null;
  const date = primaryZotero?.date ?? reading.date ?? parentZotero?.date ?? null;
  const venue =
    primaryZotero?.venue ??
    reading.venue ??
    (parentZotero ? parentZotero.title || parentZotero.venue : null) ??
    null;
  const url = primaryZotero?.url ?? reading.url ?? parentZotero?.url ?? null;
  const doi = (typeof primaryRaw.DOI === "string" && primaryRaw.DOI.trim()) || (typeof parentRaw.DOI === "string" && parentRaw.DOI.trim()) || null;
  const isbn = (typeof primaryRaw.ISBN === "string" && primaryRaw.ISBN.trim()) || (typeof parentRaw.ISBN === "string" && parentRaw.ISBN.trim()) || null;
  const pages = primaryZotero?.pages ?? reading.pages_range ?? reading.excerpt_range ?? null;
  const itemType = primaryZotero?.item_type || (parentZotero ? "bookSection" : reading.item_type) || "document";

  const collections = Array.from(
    new Set(
      links.flatMap((l) => {
        const raw = parseRawZoteroData(l.item ?? null);
        return Array.isArray(raw.collections) ? raw.collections.map(String) : [];
      }),
    ),
  );
  const tags = Array.from(
    new Set(
      links.flatMap((l) => {
        const raw = parseRawZoteroData(l.item ?? null);
        return Array.isArray(raw.tags)
          ? raw.tags.map((t) => (t && typeof t === "object" && "tag" in t ? String((t as { tag: unknown }).tag) : "")).filter(Boolean)
          : [];
      }),
    ),
  );

  // Citekey priority: pinned in data.citekeys -> primary Zotero item citekey -> proposed via @jmajerus/citekey.
  const pinned = data.prepare("SELECT citekey FROM citekeys WHERE reading_uuid = ?").get(reading.uuid) as
    | { citekey: string }
    | undefined;
  let citekey: string;
  let citekeySource: CitekeySource;
  if (pinned?.citekey) {
    citekey = pinned.citekey;
    citekeySource = "pinned";
  } else if (primaryZotero?.citekey) {
    citekey = primaryZotero.citekey;
    citekeySource = "zotero";
  } else {
    const proposed = proposeCitekey({
      author: authors.map((a) => (a.literal ? { literal: a.literal } : { family: a.family ?? "", given: a.given ?? "" })),
      issued: year ? { "date-parts": [[year]] } : undefined,
      publisher: venue ?? undefined,
      title,
    });
    citekey = proposed || reading.uuid.slice(0, 12);
    citekeySource = "proposed";
  }

  return {
    reading,
    key: `reading:${reading.uuid}`,
    title,
    authors,
    year,
    date,
    venue,
    url,
    doi,
    isbn,
    pages,
    itemType,
    citekey,
    citekeySource,
    links,
    primaryZotero,
    parentZotero,
    collections,
    tags,
  };
}

export function buildLocalCsl(eff: EffectiveReading): CslItem {
  const item: CslItem = {
    id: eff.citekey,
    type: cslTypeFor(eff.itemType),
    title: eff.title,
  };
  if (eff.authors.length) {
    item.author = eff.authors.map((a) => (a.literal ? { literal: a.literal } : { family: a.family, ...(a.given ? { given: a.given } : {}) }));
  }
  const issued = datePartsFrom(eff.date, eff.year);
  if (issued) item.issued = { "date-parts": issued };
  if (eff.venue) {
    if (item.type === "book" || item.type === "report") item.publisher = eff.venue;
    else item["container-title"] = eff.venue;
  }
  if (eff.url) item.URL = eff.url;
  if (eff.doi) item.DOI = eff.doi;
  if (eff.isbn) item.ISBN = eff.isbn;
  if (eff.pages) item.page = eff.pages;
  item.note = `Reading-ID: ${eff.key}`;
  return item;
}

/**
 * Fetches authoritative CSL JSON from `holdings-mcp`'s `/api/bibliography` if available,
 * falling back to `buildLocalCsl()` when holdings is unreachable or doesn't know the citekey.
 */
export async function resolveCsl(
  eff: EffectiveReading,
  holdingsUrl: string | null,
  fetchFn: typeof fetch = fetch,
): Promise<{ csl: CslItem; source: "holdings" | "local" }> {
  const local = buildLocalCsl(eff);
  if (holdingsUrl && (eff.primaryZotero || eff.citekeySource === "zotero" || eff.citekeySource === "pinned")) {
    try {
      const url = `${holdingsUrl.replace(/\/+$/, "")}/api/bibliography?keys=${encodeURIComponent(eff.citekey)}`;
      const res = await fetchFn(url, { headers: { accept: "application/json" } });
      if (res.ok) {
        const body = (await res.json()) as { items?: Record<string, CslItem> } | CslItem[];
        const found = Array.isArray(body) ? body[0] : body.items?.[eff.citekey];
        if (found && found.title) {
          return { csl: { ...found, id: eff.citekey }, source: "holdings" };
        }
      }
    } catch {
      // Fall back to locally synthesized CSL
    }
  }
  return { csl: local, source: "local" };
}
