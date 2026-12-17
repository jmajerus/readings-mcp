import type Database from "better-sqlite3";
import { getMeta, now, setMeta, type StoredAuthor } from "./db.js";

export interface ZoteroSyncOptions {
  apiBase: string;
  library: string;
  apiKey?: string;
  fetchFn?: typeof fetch;
  pageSize?: number;
}

export interface ZoteroSyncSummary {
  library: string;
  fromVersion: number;
  toVersion: number;
  upserted: number;
  deleted: number;
  linked: number;
  collections: number;
  skipped?: boolean;
}

interface RawZoteroCreator {
  creatorType?: string;
  firstName?: string;
  lastName?: string;
  name?: string;
}

interface RawZoteroItem {
  key: string;
  version: number;
  data: {
    key?: string;
    version?: number;
    itemType?: string;
    title?: string;
    creators?: RawZoteroCreator[];
    date?: string;
    publicationTitle?: string;
    blogTitle?: string;
    websiteTitle?: string;
    bookTitle?: string;
    proceedingsTitle?: string;
    publisher?: string;
    institution?: string;
    url?: string;
    DOI?: string;
    ISBN?: string;
    pages?: string;
    citationKey?: string;
    extra?: string;
    collections?: string[];
    tags?: { tag: string }[];
    dateAdded?: string;
    dateModified?: string;
    deleted?: boolean | number;
  };
}

interface RawZoteroCollection {
  key: string;
  version?: number;
  data: {
    key?: string;
    name?: string;
    parentCollection?: string | false;
  };
}

/** Parses `Reading-ID: reading:<uuid>` or `Reading-ID: <uuid>` from a Zotero Extra field, returning bare lowercase UUID. */
export function parseReadingUuidFromExtra(extra: string | null | undefined): string | null {
  if (!extra) return null;
  const m = /^\s*Reading-ID\s*:\s*(?:reading:)?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\s*$/im.exec(extra);
  return m ? m[1].toLowerCase() : null;
}

export function parseCitationKey(data: RawZoteroItem["data"]): string | null {
  if (typeof data.citationKey === "string" && data.citationKey.trim()) return data.citationKey.trim();
  const extra = data.extra ?? "";
  const m = /^\s*Citation Key\s*:\s*(\S+)\s*$/im.exec(extra);
  return m ? m[1].trim() : null;
}

export function parseReplaces(extra: string | null | undefined): string[] {
  if (!extra) return [];
  const out: string[] = [];
  for (const line of extra.split(/\r?\n/)) {
    const m = /^\s*dc:replaces\s*:\s*(\S+)\s*$/i.exec(line);
    if (m) out.push(m[1].trim());
  }
  return out;
}

function parseCreators(creators: RawZoteroCreator[] | undefined): StoredAuthor[] {
  if (!creators?.length) return [];
  const preferred = creators.filter((c) => c.creatorType === "author");
  const list = preferred.length ? preferred : creators;
  const out: StoredAuthor[] = [];
  for (const c of list) {
    if (c.name?.trim()) out.push({ literal: c.name.trim(), ...(c.creatorType ? { role: c.creatorType } : {}) });
    else if (c.lastName?.trim()) out.push({
      family: c.lastName.trim(),
      ...(c.firstName?.trim() ? { given: c.firstName.trim() } : {}),
      ...(c.creatorType ? { role: c.creatorType } : {}),
    });
    else if (c.firstName?.trim()) out.push({ literal: c.firstName.trim(), ...(c.creatorType ? { role: c.creatorType } : {}) });
  }
  return out;
}

function parseYear(date: string | undefined): number | null {
  const m = /\b(1\d{3}|20\d{2})\b/.exec(date ?? "");
  return m ? Number(m[1]) : null;
}

function venueOf(d: RawZoteroItem["data"]): string | null {
  const raw = d.publicationTitle || d.blogTitle || d.websiteTitle || d.bookTitle || d.proceedingsTitle || d.publisher || d.institution;
  return raw?.trim() || null;
}

async function fetchJson<T>(fetchFn: typeof fetch, url: string, apiKey?: string): Promise<{ data: T; headers: Headers }> {
  const headers: Record<string, string> = { accept: "application/json", "Zotero-API-Version": "3" };
  if (apiKey) headers["Zotero-API-Key"] = apiKey;
  const res = await fetchFn(url, { headers });
  if (!res.ok) throw new Error(`Zotero API ${res.status} on ${url}`);
  const data = (await res.json()) as T;
  return { data, headers: res.headers };
}

/**
 * Incrementally mirrors top-level Zotero items, deletions, and collections from `apiBase`
 * (holdings-mcp's LAN mirror by default) into `index.db`, and automatically records
 * `zotero_links` when an item's Extra field carries `Reading-ID: reading:<uuid>` matching
 * an active reading in `data.db`.
 */
export async function syncZoteroMirror(
  data: Database.Database,
  index: Database.Database,
  opts: ZoteroSyncOptions,
): Promise<ZoteroSyncSummary> {
  const fetchFn = opts.fetchFn ?? fetch;
  const base = opts.apiBase.replace(/\/+$/, "");
  const lib = opts.library.replace(/^\/+|\/+$/g, "");
  const pageSize = opts.pageSize ?? 100;
  const versionKey = `zotero_version:${lib}`;
  const fromVersion = Number(getMeta(index, versionKey) ?? "0") || 0;

  if (!base || base.toLowerCase() === "off") {
    return { library: lib, fromVersion, toVersion: fromVersion, upserted: 0, deleted: 0, linked: 0, collections: 0, skipped: true };
  }

  let toVersion = fromVersion;
  const items: RawZoteroItem[] = [];
  let start = 0;

  while (true) {
    const qs = new URLSearchParams({
      format: "json",
      includeTrashed: "1",
      limit: String(pageSize),
      start: String(start),
    });
    if (fromVersion > 0) qs.set("since", String(fromVersion));
    const url = `${base}/${lib}/items/top?${qs}`;
    const { data: batch, headers } = await fetchJson<RawZoteroItem[]>(fetchFn, url, opts.apiKey);
    const lmv = Number(headers.get("last-modified-version") ?? "0") || 0;
    if (lmv > toVersion) toVersion = lmv;
    items.push(...batch);
    const total = Number(headers.get("total-results") ?? "0") || 0;
    start += batch.length;
    if (batch.length < pageSize || (total > 0 && start >= total)) break;
  }

  let deletedKeys: string[] = [];
  if (fromVersion > 0) {
    const delUrl = `${base}/${lib}/deleted?since=${fromVersion}`;
    try {
      const { data: del, headers } = await fetchJson<{ items?: string[] }>(fetchFn, delUrl, opts.apiKey);
      const lmv = Number(headers.get("last-modified-version") ?? "0") || 0;
      if (lmv > toVersion) toVersion = lmv;
      if (Array.isArray(del.items)) deletedKeys = del.items;
    } catch {
      // Proxy may omit /deleted; trashed items still arrive via includeTrashed=1.
    }
  }

  let collections: RawZoteroCollection[] = [];
  try {
    const colUrl = `${base}/${lib}/collections?format=json&limit=100`;
    const { data: cols } = await fetchJson<RawZoteroCollection[]>(fetchFn, colUrl, opts.apiKey);
    if (Array.isArray(cols)) collections = cols;
  } catch {
    // Non-fatal if collections endpoint is unavailable.
  }

  const upsertItem = index.prepare(`
    INSERT INTO zotero_items (
      key, version, item_type, title, creators, year, date, venue, url, pages,
      citekey, reading_uuid, replaces, trashed, data
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET
      version = excluded.version, item_type = excluded.item_type, title = excluded.title,
      creators = excluded.creators, year = excluded.year, date = excluded.date,
      venue = excluded.venue, url = excluded.url, pages = excluded.pages,
      citekey = excluded.citekey, reading_uuid = excluded.reading_uuid,
      replaces = excluded.replaces, trashed = excluded.trashed, data = excluded.data
  `);
  const deleteItem = index.prepare("DELETE FROM zotero_items WHERE key = ?");
  const deleteCollections = index.prepare("DELETE FROM collections");
  const insertCollection = index.prepare("INSERT INTO collections (key, name, parent_key) VALUES (?, ?, ?)");

  const readingLinksToEnsure: { readingUuid: string; zoteroKey: string; itemType: string }[] = [];

  index.transaction(() => {
    for (const item of items) {
      const d = item.data ?? {};
      const key = item.key || d.key;
      if (!key) continue;
      const itemType = d.itemType ?? "document";
      if (itemType === "attachment" || itemType === "note") continue;
      const readingUuid = parseReadingUuidFromExtra(d.extra);
      const citekey = parseCitationKey(d);
      const replaces = parseReplaces(d.extra);
      const creators = parseCreators(d.creators);
      const year = parseYear(d.date);
      const trashed = d.deleted ? 1 : 0;

      upsertItem.run(
        key,
        item.version ?? d.version ?? 0,
        itemType,
        d.title ?? "",
        JSON.stringify(creators),
        year,
        d.date ?? null,
        venueOf(d),
        d.url?.trim() || null,
        d.pages?.trim() || null,
        citekey,
        readingUuid,
        JSON.stringify(replaces),
        trashed,
        JSON.stringify(d),
      );
      if (readingUuid && !trashed) {
        readingLinksToEnsure.push({ readingUuid, zoteroKey: key, itemType });
      }
    }
    for (const key of deletedKeys) deleteItem.run(key);
    if (collections.length) {
      deleteCollections.run();
      for (const c of collections) {
        const key = c.key || c.data?.key;
        if (!key) continue;
        insertCollection.run(key, c.data?.name ?? "", typeof c.data?.parentCollection === "string" ? c.data.parentCollection : null);
      }
    }
    if (toVersion > fromVersion) setMeta(index, versionKey, String(toVersion));
  })();

  let linked = 0;
  if (readingLinksToEnsure.length) {
    const readingExists = data.prepare("SELECT coverage FROM readings WHERE uuid = ? AND status = 'active'");
    const linkExists = data.prepare("SELECT 1 FROM zotero_links WHERE reading_uuid = ? AND zotero_library = ? AND zotero_key = ?");
    const insertLink = data.prepare(
      "INSERT INTO zotero_links (reading_uuid, zotero_library, zotero_key, relation, linked_by, linked_at) VALUES (?, ?, ?, ?, 'zotero-sync', ?)",
    );
    const ts = now();
    data.transaction(() => {
      for (const row of readingLinksToEnsure) {
        const r = readingExists.get(row.readingUuid) as { coverage: string } | undefined;
        if (!r) continue;
        if (linkExists.get(row.readingUuid, lib, row.zoteroKey)) continue;
        const relation = row.itemType === "book" && r.coverage === "excerpt" ? "excerpt_of" : "same";
        insertLink.run(row.readingUuid, lib, row.zoteroKey, relation, ts);
        linked += 1;
      }
    })();
  }

  return {
    library: lib,
    fromVersion,
    toVersion,
    upserted: items.length,
    deleted: deletedKeys.length,
    linked,
    collections: collections.length,
  };
}
