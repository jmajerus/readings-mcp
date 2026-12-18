import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import Database from "better-sqlite3";
import { archiveUrlFor, type PublicConfig } from "../config.js";
import { type EffectiveReading, resolveEffectiveReading } from "../csl.js";
import type { ReadingRow } from "../db.js";
import { isFileNameTitle } from "../locators.js";
import type { Stores } from "../readings.js";

/**
 * The public catalogue's snapshot (`readings.majerus.us`): the single place that decides what's public
 * on the catalogue site (mirroring `papers-mcp/src/public/snapshot.ts`).
 *
 * It copies only bibliographic metadata, sanitized chapter/section titles, and cross-site links into a
 * separate database (`READINGS_PUBLIC_DB`, default `public.db`). The public pages read ONLY that file,
 * so they can never leak reading text, files, private notes, page labels, intake, or anchors.
 *
 * Readings with `public_exclude = 1` or whose linked Zotero item carries an excluded tag
 * (`READINGS_EXCLUDE_TAGS`, default `private`) are omitted.
 *
 * Public-domain / openly licensed readings opted into `readings.linkcite.org` (`public_archive = 1` +
 * non-empty `rights_note` + configured `READINGS_ARCHIVE_URL`) carry an `archive_url` link to their
 * archival copy on `readings.linkcite.org`.
 */

export const SNAPSHOT_VERSION = 1;

const SCHEMA = `
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE readings (
  uuid TEXT PRIMARY KEY,
  citekey TEXT,
  item_type TEXT NOT NULL,
  title TEXT NOT NULL,
  authors TEXT NOT NULL,
  year INTEGER,
  date TEXT,
  venue TEXT,
  url TEXT,
  accessed_at TEXT,
  pages TEXT,
  coverage TEXT NOT NULL,
  excerpt_range TEXT,
  outline TEXT NOT NULL,
  zotero_key TEXT,
  zotero_relation TEXT,
  archive_url TEXT,
  rights_note TEXT,
  added TEXT,
  sort TEXT NOT NULL
);
CREATE TABLE aliases (old_uuid TEXT PRIMARY KEY, uuid TEXT NOT NULL);
CREATE TABLE sites (url TEXT PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL, fetched_at TEXT NOT NULL, keys TEXT NOT NULL);
CREATE TABLE links (reading_uuid TEXT NOT NULL, site_url TEXT NOT NULL, path TEXT NOT NULL, PRIMARY KEY (reading_uuid, site_url));
`;

/** Another public site, as its `/site.json` and key list describe it. */
export interface LinkedSite {
  url: string;
  name: string;
  kind: string;
  fetched_at: string;
  keys: {
    citekeys: Record<string, string>;
    zotero_keys: Record<string, string>;
    reading_keys?: Record<string, string>;
  };
}

export interface PublicReadingRow {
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
  sort: string;
}

function safeHttpUrl(raw: string | null | undefined): string | null {
  if (!raw?.trim()) return null;
  try {
    const u = new URL(raw.trim());
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    if (u.username || u.password) return null;
    return u.toString();
  } catch {
    return null;
  }
}

/** Whether any linked Zotero item carries a tag listed in `excludeTags` (case-insensitive). */
export function isExcludedByZoteroTag(links: EffectiveReading["links"], excludeTags: string[]): boolean {
  if (!excludeTags.length) return false;
  const excluded = new Set(excludeTags.map((t) => t.toLowerCase()));
  for (const l of links) {
    if (!l.item?.data) continue;
    try {
      const parsed = JSON.parse(l.item.data) as { tags?: { tag?: string }[] };
      if (parsed.tags?.some((t) => t.tag && excluded.has(t.tag.toLowerCase()))) return true;
    } catch {
      /* ignore malformed Zotero JSON */
    }
  }
  return false;
}

/** The rows the public catalogue publishes, sorted by author/year/title. Metadata + outline titles only. */
export function publicReadings(s: Stores, excludeTags: string[]): PublicReadingRow[] {
  const active = s.data
    .prepare("SELECT * FROM readings WHERE status = 'active' AND public_exclude = 0 ORDER BY uuid ASC")
    .all() as ReadingRow[];
  const getOutline = s.index.prepare("SELECT level, title FROM outline WHERE reading_uuid = ? ORDER BY ord ASC");

  const out: PublicReadingRow[] = [];
  for (const r of active) {
    const eff = resolveEffectiveReading(s.data, s.index, r);
    if (isExcludedByZoteroTag(eff.links, excludeTags)) continue;

    const primaryLink = eff.links.find((l) => l.relation === "same") ?? eff.links.find((l) => l.relation === "excerpt_of") ?? null;
    const authors = eff.authors
      .map((a) => (a.literal ? a.literal : [a.given, a.family].filter(Boolean).join(" ")))
      .filter(Boolean);
    const rawOutline = getOutline.all(r.uuid) as { level: number; title: string }[];
    const outline = rawOutline
      .filter((o) => o.title.trim() && !isFileNameTitle(o.title))
      .slice(0, 200)
      .map((o) => ({ level: Math.max(0, Math.min(6, o.level)), title: o.title.trim() }));

    const archiveUrl = archiveUrlFor(s.config.archiveUrl, r);

    out.push({
      uuid: r.uuid,
      citekey: eff.citekey || null,
      item_type: eff.itemType,
      title: eff.title || "(untitled)",
      authors: JSON.stringify(authors),
      year: eff.year,
      date: eff.date,
      venue: eff.venue,
      url: safeHttpUrl(eff.url),
      accessed_at: r.accessed_at,
      pages: eff.pages,
      coverage: r.coverage,
      excerpt_range: r.excerpt_range,
      outline: JSON.stringify(outline),
      zotero_key: primaryLink?.zotero_key ?? null,
      zotero_relation: primaryLink?.relation ?? null,
      archive_url: archiveUrl,
      rights_note: archiveUrl ? (r.rights_note?.trim() ?? null) : null,
      added: r.created_at,
      sort: `${(authors[0] ?? "").toLowerCase()}\u0000${eff.year ?? ""}\u0000${(eff.title ?? "").toLowerCase()}`,
    });
  }

  return out.sort((a, b) => (a.sort < b.sort ? -1 : a.sort > b.sort ? 1 : 0));
}

const own = (map: Record<string, string> | undefined, k: string) => (map && Object.hasOwn(map, k) ? map[k] : undefined);

/**
 * Writes the public catalogue snapshot to `p.file` atomically via `.tmp` + rename,
 * skipping the write when the content hash is unchanged.
 */
export function buildSnapshot(s: Stores, p: PublicConfig, sites: LinkedSite[]): { changed: boolean; readings: number } {
  const readings = publicReadings(s, p.excludeTags);
  const publishedIds = new Set(readings.map((r) => r.uuid.toLowerCase()));
  const aliases = (s.data.prepare("SELECT old_uuid, uuid FROM reading_aliases ORDER BY old_uuid").all() as { old_uuid: string; uuid: string }[]).filter(
    (a) => publishedIds.has(a.uuid.toLowerCase()),
  );

  const library = s.config.zotero.library;
  const links: { reading_uuid: string; site_url: string; path: string }[] = [];
  for (const site of sites) {
    for (const r of readings) {
      const path =
        (r.zotero_key && r.zotero_relation === "same" ? own(site.keys.zotero_keys, `${library}/${r.zotero_key}`) : undefined) ??
        (r.citekey && r.zotero_relation !== "excerpt_of" ? own(site.keys.citekeys, r.citekey) : undefined) ??
        own(site.keys.reading_keys, `reading:${r.uuid}`);
      if (path) links.push({ reading_uuid: r.uuid, site_url: site.url, path });
    }
  }

  const meta: Record<string, string> = {
    version: String(SNAPSHOT_VERSION),
    title: p.title,
    url: safeHttpUrl(p.url) ?? "",
    library,
    holdings: safeHttpUrl(p.holdings) ?? "",
    archive_url: safeHttpUrl(s.config.archiveUrl) ?? "",
  };
  const siteRows = sites.map((x) => ({ url: x.url, name: x.name, kind: x.kind, keys: JSON.stringify(x.keys) }));
  // fetched_at changes on every poll, so exclude it from the content hash.
  const hash = createHash("sha256").update(JSON.stringify([meta, readings, aliases, siteRows, links])).digest("hex");

  if (p.file === ":memory:") {
    throw new Error("READINGS_PUBLIC_DB must be a file path, not :memory:.");
  }
  if (existsSync(p.file)) {
    try {
      const old = new Database(p.file, { readonly: true });
      const was = old.prepare("SELECT value FROM meta WHERE key = 'hash'").pluck().get();
      old.close();
      if (was === hash) return { changed: false, readings: readings.length };
    } catch {
      /* Unreadable snapshot: rebuild it. */
    }
  }

  mkdirSync(dirname(p.file), { recursive: true });
  const tmp = `${p.file}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    const db = new Database(tmp);
    try {
      db.exec(SCHEMA);
      db.transaction(() => {
        const m = db.prepare("INSERT INTO meta (key, value) VALUES (?, ?)");
        for (const [k, v] of Object.entries({ ...meta, hash, built_at: new Date().toISOString() })) m.run(k, v);
        const ins = db.prepare(`
          INSERT INTO readings (
            uuid, citekey, item_type, title, authors, year, date, venue, url, accessed_at, pages,
            coverage, excerpt_range, outline, zotero_key, zotero_relation, archive_url, rights_note, added, sort
          ) VALUES (
            @uuid, @citekey, @item_type, @title, @authors, @year, @date, @venue, @url, @accessed_at, @pages,
            @coverage, @excerpt_range, @outline, @zotero_key, @zotero_relation, @archive_url, @rights_note, @added, @sort
          )
        `);
        for (const r of readings) ins.run(r);
        const insAlias = db.prepare("INSERT INTO aliases (old_uuid, uuid) VALUES (?, ?)");
        for (const a of aliases) insAlias.run(a.old_uuid, a.uuid);
        const insSite = db.prepare("INSERT INTO sites (url, name, kind, fetched_at, keys) VALUES (?, ?, ?, ?, ?)");
        for (const x of sites) insSite.run(x.url, x.name, x.kind, x.fetched_at, JSON.stringify(x.keys));
        const insLink = db.prepare("INSERT INTO links (reading_uuid, site_url, path) VALUES (?, ?, ?)");
        for (const l of links) insLink.run(l.reading_uuid, l.site_url, l.path);
      })();
    } finally {
      db.close();
    }
    renameSync(tmp, p.file);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
  return { changed: true, readings: readings.length };
}

/** The linked sites as the snapshot at `file` last had them, kept when a site is unreachable. */
function previousSites(file: string): Map<string, LinkedSite> {
  const out = new Map<string, LinkedSite>();
  if (!existsSync(file)) return out;
  try {
    const db = new Database(file, { readonly: true });
    for (const r of db.prepare("SELECT url, name, kind, fetched_at, keys FROM sites").all() as (Omit<LinkedSite, "keys"> & { keys: string })[]) {
      out.set(r.url, { ...r, keys: JSON.parse(r.keys) });
    }
    db.close();
  } catch {
    /* No usable previous snapshot. */
  }
  return out;
}

/**
 * A path on the linked site itself: starts with one slash, has no backslash (which URL parsing
 * interprets as a slash), no control chars, and resolves to the same origin.
 */
export function sitePath(p: unknown): p is string {
  if (typeof p !== "string" || !p.startsWith("/") || p.startsWith("//") || p.includes("\\") || /[\u0000-\u001f]/.test(p)) return false;
  try {
    return new URL(p, "https://site.invalid/").origin === "https://site.invalid";
  } catch {
    return false;
  }
}

const keyMap = (v: unknown): Record<string, string> => {
  const out: Record<string, string> = {};
  if (v && typeof v === "object") {
    for (const [k, p] of Object.entries(v)) {
      if (sitePath(p)) out[k] = p;
    }
  }
  return out;
};

const MAX_REDIRECTS = 3;

/**
 * Fetches each linked site's `/site.json` and key list. Stays strictly on each site's own origin
 * across redirects, and preserves the last snapshot's cached links when a site is unreachable.
 */
export async function fetchSites(
  urls: string[],
  file: string,
  fetchFn: typeof fetch = fetch,
): Promise<{ sites: LinkedSite[]; errors: string[] }> {
  const previous = previousSites(file);
  const sites: LinkedSite[] = [];
  const errors: string[] = [];
  for (const raw of urls) {
    const url = raw.replace(/\/+$/, "");
    try {
      const base = new URL(`${url}/`);
      if (base.protocol !== "https:" && base.protocol !== "http:") throw new Error("not an http(s) URL");
      const get = async (path: string) => {
        let target = new URL(path, base);
        for (let hops = 0; ; hops++) {
          if (target.origin !== base.origin) throw new Error(`${path}: leads off the site, to ${target.origin}`);
          const res = await fetchFn(target, {
            signal: AbortSignal.timeout(15_000),
            headers: { accept: "application/json" },
            redirect: "manual",
          });
          const location = res.headers.get("location");
          if (res.status >= 300 && res.status < 400 && location && hops < MAX_REDIRECTS) {
            await res.body?.cancel().catch(() => {});
            target = new URL(location, target);
            continue;
          }
          if (!res.ok) throw new Error(`${path}: HTTP ${res.status}`);
          return (await res.json()) as Record<string, unknown>;
        }
      };
      const site = await get("site.json");
      const keysPath = site.citekeys;
      if (site.version !== 1 || typeof site.name !== "string" || !sitePath(keysPath)) {
        throw new Error("site.json isn't version 1");
      }
      const keys = await get(keysPath.slice(1));
      sites.push({
        url,
        name: site.name,
        kind: typeof site.kind === "string" ? site.kind : "site",
        fetched_at: new Date().toISOString(),
        keys: {
          citekeys: keyMap(keys.citekeys),
          zotero_keys: keyMap(keys.zotero_keys),
          reading_keys: keyMap(keys.reading_keys),
        },
      });
    } catch (error) {
      errors.push(`${url}: ${(error as Error).message}`);
      const kept = previous.get(url);
      if (kept) sites.push(kept);
    }
  }
  return { sites, errors };
}

/** Fetches linked sites and rebuilds the public catalogue snapshot. */
export async function publishSnapshot(
  s: Stores,
  p: PublicConfig,
  log: (line: string) => void = () => {},
): Promise<{ changed: boolean; readings: number; link_errors: string[] }> {
  const { sites, errors } = await fetchSites(p.links, p.file, s.fetchFn);
  for (const e of errors) log(`public site link warning: ${e}`);
  const built = buildSnapshot(s, p, sites);
  return { ...built, link_errors: errors };
}
