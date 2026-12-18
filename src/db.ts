import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import Database from "better-sqlite3";

/**
 * Two stores (PLAN.md, Database schemas):
 * - index.db (READINGS_DB): Zotero mirror slice, extracted pages/locations, outlines, FTS5 passages,
 *   upload & Paperless scan caches, and refresh logs. 100% rebuildable from files/ + data.db + holdings-mcp.
 * - data.db (READINGS_DATA_DB): canonical reading records, overrides, Zotero links, pinned citekeys,
 *   pinned page labels, intake queue, quote anchors + numbered anchor-change log, and admin audit log.
 *   Backed up nightly.
 */

export type DB = Database.Database;

export const READING_FORMATS = ["pdf", "html", "md", "epub", "docx"] as const;
export type ReadingFormat = (typeof READING_FORMATS)[number];
export type Coverage = "full" | "excerpt";
export type SourceKind = "upload" | "url" | "paperless" | "cli";
export type ZoteroRelation = "same" | "excerpt_of";

export interface StoredAuthor {
  family?: string;
  given?: string;
  literal?: string;
  role?: string;
}

export interface ReadingRow {
  uuid: string;
  status: "active" | "archived" | "merged";
  item_type: string;
  title: string;
  authors: string;
  date: string | null;
  year: number | null;
  venue: string | null;
  url: string | null;
  accessed_at: string | null;
  pages_range: string | null;
  notes: string | null;
  coverage: Coverage;
  excerpt_range: string | null;
  format: ReadingFormat;
  sha256: string;
  file_path: string;
  original_filename: string | null;
  bytes: number;
  source_kind: SourceKind;
  source_ref: string | null;
  public_exclude: number;
  public_archive: number;
  rights_note: string | null;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

export interface ZoteroItemRow {
  key: string;
  version: number;
  item_type: string;
  title: string;
  creators: string;
  year: number | null;
  date: string | null;
  venue: string | null;
  url: string | null;
  pages: string | null;
  citekey: string | null;
  reading_uuid: string | null;
  replaces: string;
  trashed: number;
  data: string;
}

export interface ZoteroLinkRow {
  reading_uuid: string;
  zotero_library: string;
  zotero_key: string;
  relation: ZoteroRelation;
  linked_by: string | null;
  linked_at: string;
}

export interface FileRow {
  reading_uuid: string;
  sha256: string;
  format: ReadingFormat;
  status: "indexed" | "no_text" | "missing" | "failed";
  error: string | null;
  bytes: number | null;
  extractor_version: number | null;
  page_count: number | null;
  page_kind: "page" | "location";
  label_source: string | null;
  numbering: string | null;
  quality: string | null;
  pdf_producer: string | null;
  pdf_creator: string | null;
  pdf_metadata_read: number | null;
  text_chars: number | null;
  checked_at: string;
  indexed_at: string | null;
}

export interface PageRow {
  reading_uuid: string;
  page_index: number;
  label: string | null;
  pdf_label: string | null;
  section: string | null;
  para_num: number | null;
  separator_before: string | null;
  margins: string | null;
  text: string;
}

export const INDEX_SCHEMA = 1;
export const DATA_SCHEMA = 1;

const INDEX = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);

CREATE TABLE IF NOT EXISTS zotero_items (
  key TEXT PRIMARY KEY,
  version INTEGER NOT NULL,
  item_type TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  creators TEXT NOT NULL DEFAULT '[]',
  year INTEGER,
  date TEXT,
  venue TEXT,
  url TEXT,
  pages TEXT,
  citekey TEXT COLLATE NOCASE,
  reading_uuid TEXT COLLATE NOCASE,
  replaces TEXT NOT NULL DEFAULT '[]',
  trashed INTEGER NOT NULL DEFAULT 0,
  data TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS zotero_items_citekey ON zotero_items (citekey);
CREATE INDEX IF NOT EXISTS zotero_items_reading ON zotero_items (reading_uuid);

CREATE TABLE IF NOT EXISTS collections (
  key TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  parent_key TEXT
);

CREATE TABLE IF NOT EXISTS files (
  reading_uuid TEXT PRIMARY KEY COLLATE NOCASE,
  sha256 TEXT NOT NULL,
  format TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('indexed', 'no_text', 'missing', 'failed')),
  error TEXT,
  bytes INTEGER,
  extractor_version INTEGER,
  page_count INTEGER,
  page_kind TEXT NOT NULL DEFAULT 'page' CHECK (page_kind IN ('page', 'location')),
  label_source TEXT,
  numbering TEXT,
  quality TEXT,
  pdf_producer TEXT,
  pdf_creator TEXT,
  pdf_metadata_read INTEGER,
  text_chars INTEGER,
  checked_at TEXT NOT NULL,
  indexed_at TEXT
);

CREATE TABLE IF NOT EXISTS pages (
  reading_uuid TEXT NOT NULL COLLATE NOCASE,
  page_index INTEGER NOT NULL,
  label TEXT,
  pdf_label TEXT,
  section TEXT,
  para_num INTEGER,
  separator_before TEXT,
  margins TEXT,
  text TEXT NOT NULL,
  PRIMARY KEY (reading_uuid, page_index)
);

CREATE TABLE IF NOT EXISTS outline (
  reading_uuid TEXT NOT NULL COLLATE NOCASE,
  ord INTEGER NOT NULL,
  level INTEGER NOT NULL,
  title TEXT NOT NULL,
  path TEXT NOT NULL,
  start_page INTEGER,
  PRIMARY KEY (reading_uuid, ord)
);

CREATE VIRTUAL TABLE IF NOT EXISTS passages USING fts5(
  text,
  reading_uuid UNINDEXED,
  page_index UNINDEXED,
  tokenize = 'porter unicode61 remove_diacritics 2'
);

CREATE TABLE IF NOT EXISTS upload_files (
  path TEXT PRIMARY KEY,
  size INTEGER NOT NULL,
  mtime INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  format TEXT,
  title TEXT,
  error TEXT,
  scanned_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS upload_files_sha ON upload_files (sha256);

CREATE TABLE IF NOT EXISTS paperless_docs (
  paperless_id INTEGER PRIMARY KEY,
  title TEXT NOT NULL DEFAULT '',
  correspondent TEXT,
  document_type TEXT,
  created TEXT,
  modified TEXT,
  checksum TEXT,
  archive_serial_number INTEGER,
  tags TEXT NOT NULL DEFAULT '[]',
  reading_uuid TEXT,
  error TEXT,
  checked_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS refresh_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  trigger TEXT NOT NULL,
  started_at TEXT NOT NULL,
  finished_at TEXT NOT NULL,
  ms INTEGER NOT NULL,
  zotero_fetched INTEGER,
  indexed INTEGER,
  ingested INTEGER,
  failed INTEGER,
  error TEXT,
  log TEXT NOT NULL
);
`;

const DATA = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);

CREATE TABLE IF NOT EXISTS readings (
  uuid TEXT PRIMARY KEY COLLATE NOCASE,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived', 'merged')),
  item_type TEXT NOT NULL DEFAULT 'webpage',
  title TEXT NOT NULL DEFAULT '',
  authors TEXT NOT NULL DEFAULT '[]',
  date TEXT,
  year INTEGER,
  venue TEXT,
  url TEXT,
  accessed_at TEXT,
  pages_range TEXT,
  notes TEXT,
  coverage TEXT NOT NULL DEFAULT 'full' CHECK (coverage IN ('full', 'excerpt')),
  excerpt_range TEXT,
  format TEXT NOT NULL CHECK (format IN ('pdf', 'html', 'md', 'epub', 'docx')),
  sha256 TEXT NOT NULL,
  file_path TEXT NOT NULL,
  original_filename TEXT,
  bytes INTEGER NOT NULL,
  source_kind TEXT NOT NULL CHECK (source_kind IN ('upload', 'url', 'paperless', 'cli')),
  source_ref TEXT,
  public_exclude INTEGER NOT NULL DEFAULT 0,
  public_archive INTEGER NOT NULL DEFAULT 0,
  rights_note TEXT,
  created_by TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS readings_sha256 ON readings (sha256);
CREATE INDEX IF NOT EXISTS readings_status ON readings (status);

CREATE TABLE IF NOT EXISTS reading_aliases (
  old_uuid TEXT PRIMARY KEY COLLATE NOCASE,
  uuid TEXT NOT NULL COLLATE NOCASE,
  reason TEXT NOT NULL,
  at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS reading_aliases_uuid ON reading_aliases (uuid);

CREATE TABLE IF NOT EXISTS zotero_links (
  reading_uuid TEXT NOT NULL COLLATE NOCASE,
  zotero_library TEXT NOT NULL,
  zotero_key TEXT NOT NULL,
  relation TEXT NOT NULL DEFAULT 'same' CHECK (relation IN ('same', 'excerpt_of')),
  linked_by TEXT,
  linked_at TEXT NOT NULL,
  PRIMARY KEY (reading_uuid, zotero_library, zotero_key)
);
CREATE INDEX IF NOT EXISTS zotero_links_item ON zotero_links (zotero_library, zotero_key);

CREATE TABLE IF NOT EXISTS citekeys (
  reading_uuid TEXT PRIMARY KEY COLLATE NOCASE,
  citekey TEXT NOT NULL UNIQUE COLLATE NOCASE,
  pinned_at TEXT NOT NULL,
  pinned_by TEXT
);

CREATE TABLE IF NOT EXISTS citekey_reservations (
  citekey TEXT PRIMARY KEY COLLATE NOCASE,
  reading_uuid TEXT,
  item_key TEXT,
  reserved_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS label_pins (
  reading_uuid TEXT PRIMARY KEY COLLATE NOCASE,
  sha256 TEXT,
  ranges TEXT NOT NULL,
  unpaginated INTEGER NOT NULL DEFAULT 0,
  pinned_by TEXT,
  pinned_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS page_transcriptions (
  reading_uuid TEXT NOT NULL COLLATE NOCASE,
  sha256 TEXT NOT NULL,
  page_index INTEGER NOT NULL,
  text TEXT NOT NULL,
  margins TEXT,
  engine TEXT NOT NULL,
  model TEXT,
  created_by TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY (reading_uuid, sha256, page_index)
);
CREATE INDEX IF NOT EXISTS page_transcriptions_reading ON page_transcriptions (reading_uuid, sha256);

CREATE TABLE IF NOT EXISTS intake (
  ident TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('upload', 'url', 'paperless', 'zotero_filing')),
  input TEXT NOT NULL,
  status TEXT NOT NULL,
  reading_uuid TEXT,
  item_key TEXT,
  title TEXT,
  detail TEXT,
  updated_by TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS intake_status ON intake (kind, status);

CREATE TABLE IF NOT EXISTS anchors (
  quote_id INTEGER PRIMARY KEY,
  reading_uuid TEXT NOT NULL COLLATE NOCASE,
  zotero_library TEXT,
  zotero_key TEXT,
  sha256 TEXT,
  start_page INTEGER NOT NULL,
  start_offset INTEGER NOT NULL,
  end_page INTEGER NOT NULL,
  end_offset INTEGER NOT NULL,
  page_label TEXT,
  end_page_label TEXT,
  label_source TEXT,
  section TEXT,
  para_num INTEGER,
  end_para_num INTEGER,
  prefix TEXT NOT NULL,
  suffix TEXT NOT NULL,
  text TEXT NOT NULL,
  reading TEXT,
  status TEXT NOT NULL CHECK (status IN ('verified', 'orphaned')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS anchors_reading ON anchors (reading_uuid);
CREATE INDEX IF NOT EXISTS anchors_zotero ON anchors (zotero_library, zotero_key);

CREATE TABLE IF NOT EXISTS anchor_changes (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  quote_id INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('stored', 'replaced', 'reanchored', 'orphaned', 'found', 'deleted')),
  status TEXT,
  anchor TEXT,
  at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS changes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,
  kind TEXT NOT NULL,
  source TEXT NOT NULL,
  reading_uuid TEXT,
  title TEXT,
  detail TEXT,
  actor TEXT
);
CREATE INDEX IF NOT EXISTS changes_at ON changes (at);
`;

const ADDED: Record<string, [table: string, column: string, type: string][]> = {
  index: [],
  // Stage 5+: end_para_num for multi-paragraph anchors; public catalogue exclusion and public-domain archive opt-in.
  data: [
    ["anchors", "end_para_num", "INTEGER"],
    ["readings", "public_exclude", "INTEGER NOT NULL DEFAULT 0"],
    ["readings", "public_archive", "INTEGER NOT NULL DEFAULT 0"],
    ["readings", "rights_note", "TEXT"],
  ],
};

function open(path: string, schema: string, version: number, added: [string, string, string][] = []): DB {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path);
  db.pragma("journal_mode = WAL");
  const found = Number(db.pragma("user_version", { simple: true }));
  if (found > version) throw new Error(`${path} has schema ${found}; this build knows ${version}.`);
  for (const [table, column, type] of added) {
    const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
    const has = exists && (db.prepare(`SELECT name FROM pragma_table_info('${table}')`).pluck().all() as string[]).includes(column);
    if (exists && !has) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
  }
  db.exec(schema);
  db.pragma(`user_version = ${version}`);
  return db;
}

export const openIndex = (path: string): DB => open(path, INDEX, INDEX_SCHEMA, ADDED.index);
export const openData = (path: string): DB => open(path, DATA, DATA_SCHEMA, ADDED.data);

export function getMeta(db: DB, key: string): string | undefined {
  return db.prepare("SELECT value FROM meta WHERE key = ?").pluck().get(key) as string | undefined;
}

export function setMeta(db: DB, key: string, value: string | null): void {
  if (value === null) db.prepare("DELETE FROM meta WHERE key = ?").run(key);
  else db.prepare("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value").run(key, value);
}

export const now = () => new Date().toISOString();

export function recordChange(
  data: DB,
  change: { kind: string; source: string; reading_uuid?: string | null; title?: string | null; detail?: string | null; actor?: string | null },
): void {
  data.prepare("INSERT INTO changes (at, kind, source, reading_uuid, title, detail, actor) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .run(now(), change.kind, change.source, change.reading_uuid ?? null, change.title ?? null, change.detail ?? null, change.actor ?? null);
}
