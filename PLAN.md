# readings-mcp plan

`readings-mcp` lets an agent search, read, cite, and quote non-scholarly short
digital content and excerpts: magazine and newspaper articles, essays, web
pieces and newsletters, standalone book chapters, and scanned chapters or
excerpts from print books on the shelves.

It sits alongside `corpus-mcp` (full-length e-books in Calibre) and
`papers-mcp` (scholarly papers in Zotero + WebDAV). Unlike `papers-mcp`,
`readings-mcp` owns its canonical file store on its own LXC or NAS mount so
heavy HTML snapshots, scanned PDFs, and excerpts never fill Zotero WebDAV,
and uses `corpus-mcp`'s optional-at-ingest identity model: every reading gets
a stable UUID (`reading:<uuid>`) and is immediately searchable, readable, and
quotable, with lightweight bibliographic filing in Zotero (no attachment)
whenever the owner wants it.

## Who owns what

This adds a row to `holdings-mcp`'s ownership table:

| Service | Owns | Does not own |
|---|---|---|
| **readings-mcp** | Canonical `files/` store for non-scholarly short works and book excerpts; multi-format text extraction and FTS5 index; reading, PDF page rendering, and passage verification; reading metadata/overrides, pinned page labels, and pinned citekeys; intake (upload folder / browser drop, URL capture, Paperless-ngx scans); quote anchors and their change log | Full-length e-books (`corpus-mcp`); scholarly papers in Zotero WebDAV (`papers-mcp`); Zotero bibliographic records and writes (through `zotero-mcp`); quotes (`quote-mcp`); cross-suite work resolution (`holdings-mcp`) |

### Scope & dividing line

- **`corpus-mcp`**: full-length e-books in Calibre (PDF, EPUB, MOBI, AZW3).
- **`papers-mcp`**: scholarly papers published in scholarly venues (`journalArticle`, `conferencePaper`, `report`, `preprint`, `thesis`, and scholarly `bookSection` items with a stored PDF on Zotero WebDAV).
- **`readings-mcp`**: non-scholarly short digital content and excerpts — `magazineArticle`, `newspaperArticle`, `blogPost`, `webpage`, `forumPost`, `document` (essays, newsletters, op-eds, white papers, transcripts), standalone `bookSection` chapters not on Zotero WebDAV, and partial/excerpt scans from shelf `book` items (`coverage: "excerpt"`).
- **`quote-mcp`**: sole quote store across every medium (shelf books, `corpus-mcp`, `papers-mcp`, `readings-mcp`).
- **`holdings-mcp`**: single front door (`find_work`, `get_work`) across every work.

## Decisions

| | |
|---|---|
| **Name** | `readings-mcp`. Portal server id: `readings` (so portal-prefixed tools are `readings_search_readings`, etc., matching `papers-mcp` → `papers` and `corpus-mcp` → `corpus`). |
| **Canonical files** | Owned by `readings-mcp` in `READINGS_FILES` (`/var/lib/readings-mcp/files` on the LXC or a mounted NAS dataset). Originals are archived untouched by SHA-256 (`files/ab/<sha256>.<ext>`), deduplicated on ingest. Never pushed to Zotero WebDAV. |
| **Two-DB split** | Mirrors `papers-mcp` and `corpus-mcp`: `data.db` (`READINGS_DATA_DB`, backed up nightly) holds canonical reading records, overrides, Zotero links, pinned citekeys, `label_pins`, intake queue, and quote anchors; `index.db` (`READINGS_DB`, 100% rebuildable from `files/` + `data.db` + `holdings-mcp`'s `/zotero` mirror) holds the Zotero mirror slice, extracted pages/locations, outlines, FTS5 passages, scan caches, and refresh logs. |
| **Identity** | Every ingested reading receives a UUID v4 (`reading:<uuid>`) and is immediately searchable, readable, and quotable. Filing in Zotero is optional at ingest. When filed or linked, Zotero holds only the bibliographic record (`attach_mode: "none"`) with `Reading-ID: reading:<uuid>` in `Extra`, and `holdings-mcp` folds `reading:<uuid>` into `zotero:<library>/<key>` via `former_keys`. |
| **Shelf-book excerpts** | A reading may be a full short work (`coverage: "full"`) or a partial excerpt (`coverage: "excerpt"`, with `excerpt_range` such as `"chap. 4, pp. 82–115"`). Excerpts can link either to a standalone `bookSection` Zotero item or directly to a parent `book` item, allowing `holdings-mcp` to surface partial searchable text alongside shelf quotes without claiming the whole book is indexed. Multiple excerpts can link to one parent `book`. |
| **Never published** | Most readings are under copyright. `readings-mcp` never exposes text, page images, or archived files publicly. Everything answers on the LAN and through Cloudflare Access (`ACCESS_TEAM_DOMAIN`), using `papers-mcp`'s `http-access.ts` gate. Tests use synthetic fixtures. |
| **Writes to Zotero** | None directly. `readings-mcp` holds no Zotero credentials. `file_reading` prepares `zotero-mcp` calls (`zotero_add_item` with `source_type: "csl_json"` and `attach_mode: "none"`, `zotero_batch_update` for `Reading-ID: reading:<uuid>`, `zotero_update_item` for a minted `citation_key`) for an agent to execute after owner approval, or executes them via `zotero-mcp`'s LAN MCP endpoint (`http://zotero-mcp.localdomain:8000/mcp`) when the owner clicks "File in Zotero" on `/admin/intake` (mirroring `papers-mcp/src/zoteroMcp.ts`). |
| **Shared packages** | Reuses `@jmajerus/pdf-text` (`v1.3.0`), `@jmajerus/reader` (`v1.2.0`), and `@jmajerus/citekey` (`v1.1.0`) from `corpus-mcp` GitHub release tarballs — never copying PDF extraction, label inference, matching, or Reader code. |
| **Locators & `label_source`** | Honors the unified `LabelSource` enum (`pinned \| pdf \| inferred \| zotero_pages \| file \| unpaginated`) from `quote-mcp/docs/dev-briefs/unpaginated-locators.md`. PDFs run `@jmajerus/pdf-text`'s `decideLabels(..., { autoUnpaginated: true })`. HTML, SingleFile, Markdown, EPUB, and DOCX always get `label_source: "unpaginated"`, `page_label: null`, and structural/paragraph locators (`sec.`, `para.`). |
| **Runtime & stack** | TypeScript on Node 22, `better-sqlite3`, `@modelcontextprotocol/sdk`, `zod`, `jose`, `vitest`, `tsx`, `PolyForm-Noncommercial-1.0.0`. Streamable HTTP (`/mcp`, stateless JSON) + stdio CLI. Systemd service on its own LXC (`readings-mcp.localdomain`, port 8000) with nightly online backup (`readings-backup.timer`) and release-directory rollback deploy (`tools/deploy.mjs`). |

---

## Multi-format extraction & locators

Originals are stored untouched in `files/<sha[0..1]>/<sha256>.<ext>` so re-extraction on extractor upgrades never loses fidelity.

| Format | Extensions | Extractor | `label_source` | `page_kind` | Locators |
|---|---|---|---|---|---|
| **PDF** | `.pdf` | `@jmajerus/pdf-text` (`v1.3.0`, MuPDF WASM in worker threads via `PdfRunner`, with margins read for label inference) | `pinned \| pdf \| inferred \| zotero_pages \| file \| unpaginated` via `decideLabels(..., { autoUnpaginated: true })` | `"page"` | Printed `p. N` / `pp. N–M` when trusted (`pinned`, `pdf`, `inferred`, `zotero_pages`); structural `chap.` / `sec.` or `none` when `file` or `unpaginated` |
| **HTML / SingleFile** | `.html`, `.htm` | `@mozilla/readability` + `linkedom` (strips nav/ads/scripts, extracts metadata + clean article DOM, walks headings and block elements into logical paragraphs) | `"unpaginated"` | `"location"` | Heading path (`section`, e.g. `sec. The Problem of Scale`) and 1-based paragraph index (`para. N`) |
| **Markdown** | `.md`, `.markdown` | Native parser (YAML frontmatter metadata + heading hierarchy + block paragraphs) or Pandoc `--sandbox` | `"unpaginated"` | `"location"` | Heading path (`sec.`) + 1-based paragraph index (`para. N`) |
| **EPUB** | `.epub` | Pandoc `>= 3.1` (`--sandbox`, same Lua block writer pattern as `corpus-mcp/src/pandoc.ts`) or `@jmajerus/pdf-text` MuPDF fallback | `"unpaginated"` | `"location"` | Heading path (`chap.` / `sec.`) + location/paragraph index |
| **DOCX** | `.docx` | Pandoc `>= 3.1` (`--sandbox`, `--from=docx` with Lua block writer extracting headings and paragraphs) | `"unpaginated"` | `"location"` | Heading path (`sec.`) + 1-based paragraph index (`para. N`) |

### Unpaginated coordinate design (paragraphs & sections)

For non-PDF formats (HTML, Markdown, EPUB, DOCX):
- Each extracted logical block (paragraph, blockquote, list item, heading) is stored as a `pages` row (`page_index` 0-based, `separator_before: "\n\n"`), matching `corpus-mcp`'s Pandoc profile.
- Each `pages` row also carries `para_num` (1-based body paragraph number within the reading, `NULL` on headings and PDFs).
- `section` holds the active heading path (`"Part I › The New Guilds"`), derived from `outline`.
- This gives three benefits with zero special-casing:
  1. `@jmajerus/reader` (`v1.2.0`) renders continuous prose seamlessly with `page_kind: "location"`, outline jump links, highlight ranges, and drag-to-adjust handles.
  2. `@jmajerus/pdf-text`'s `locate()` and `reanchorAnchors()` work identically for PDFs and non-PDFs.
  3. `cite_passage` and `POST /api/verify` can report both `section` and `paragraph` (`para. 12`) — especially valuable for magazine/newspaper articles and short essays that have no subheadings (`section: null`).

---

## Database schemas

### `data.db` (`READINGS_DATA_DB` — primary, backed up nightly)

`DATA_SCHEMA = 1`. Holds everything that cannot be reconstructed from `files/` and Zotero.

```sql
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- Canonical reading records. Every ingested work gets one row and a stable UUID.
CREATE TABLE IF NOT EXISTS readings (
  uuid TEXT PRIMARY KEY COLLATE NOCASE,          -- UUID v4; external key is reading:<uuid>
  status TEXT NOT NULL DEFAULT 'active'
    CHECK (status IN ('active', 'archived', 'merged')),
  -- Bibliographic metadata (populated at ingest from file/URL/Paperless; editable by owner/admin).
  -- When linked to a Zotero item, Zotero metadata takes precedence unless overridden.
  item_type TEXT NOT NULL DEFAULT 'webpage',     -- Zotero itemType: magazineArticle, newspaperArticle, blogPost, webpage, bookSection, document, etc.
  title TEXT NOT NULL DEFAULT '',
  authors TEXT NOT NULL DEFAULT '[]',            -- JSON [{ family?, given?, literal?, role? }]
  date TEXT,                                     -- ISO partial or full date ("2026-03-14", "2026-03", "2026")
  year INTEGER,
  venue TEXT,                                    -- Publication / site / newspaper / book title (for bookSection)
  url TEXT,                                      -- Canonical source URL (for web captures / articles)
  accessed_at TEXT,                              -- ISO date URL was captured
  pages_range TEXT,                              -- Printed page range if known ("82-115")
  notes TEXT,                                    -- Owner notes (non-quote context, e.g. provenance)
  -- Coverage & shelf-book excerpt metadata
  coverage TEXT NOT NULL DEFAULT 'full'
    CHECK (coverage IN ('full', 'excerpt')),
  excerpt_range TEXT,                            -- e.g. "chap. 4, pp. 82–115" (NULL when coverage = 'full')
  -- Canonical file pointer
  format TEXT NOT NULL
    CHECK (format IN ('pdf', 'html', 'md', 'epub', 'docx')),
  sha256 TEXT NOT NULL,                          -- SHA-256 of canonical archived file in files/
  file_path TEXT NOT NULL,                       -- Relative path under READINGS_FILES, e.g. "ab/<sha256>.pdf"
  original_filename TEXT,
  bytes INTEGER NOT NULL,
  -- Provenance
  source_kind TEXT NOT NULL
    CHECK (source_kind IN ('upload', 'url', 'paperless', 'cli')),
  source_ref TEXT,                               -- Upload relative path, captured URL, or "paperless:<id>"
  created_by TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS readings_sha256 ON readings (sha256);
CREATE INDEX IF NOT EXISTS readings_status ON readings (status);

-- Old reading UUIDs merged into a keeper (dedupe/replacement), so reading:<old> keeps resolving.
CREATE TABLE IF NOT EXISTS reading_aliases (
  old_uuid TEXT PRIMARY KEY COLLATE NOCASE,
  uuid TEXT NOT NULL COLLATE NOCASE,
  reason TEXT NOT NULL,
  at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS reading_aliases_uuid ON reading_aliases (uuid);

-- Explicit Zotero links (manual link or confirmed filing). Also matched automatically via
-- "Reading-ID: reading:<uuid>" (or a bare <uuid>) in Zotero Extra during sync; explicit links handle shelf-book parent links
-- (where a parent `book` item may have multiple excerpts, so Extra cannot hold just one Reading-ID).
CREATE TABLE IF NOT EXISTS zotero_links (
  reading_uuid TEXT NOT NULL COLLATE NOCASE,
  zotero_library TEXT NOT NULL,                  -- e.g. "users/827407"
  zotero_key TEXT NOT NULL,
  relation TEXT NOT NULL DEFAULT 'same'
    CHECK (relation IN ('same', 'excerpt_of')),  -- 'same' = standalone Zotero item; 'excerpt_of' = parent shelf book
  linked_by TEXT,
  linked_at TEXT NOT NULL,
  PRIMARY KEY (reading_uuid, zotero_library, zotero_key)
);
CREATE INDEX IF NOT EXISTS zotero_links_item ON zotero_links (zotero_library, zotero_key);

-- Pinned citekeys for unfiled readings (same semantics as corpus-mcp's citekeys table).
CREATE TABLE IF NOT EXISTS citekeys (
  reading_uuid TEXT PRIMARY KEY COLLATE NOCASE,
  citekey TEXT NOT NULL UNIQUE COLLATE NOCASE,
  pinned_at TEXT NOT NULL,
  pinned_by TEXT
);

-- Citekeys minted for pending Zotero filings, held until the index sees them (mirrors papers-mcp).
CREATE TABLE IF NOT EXISTS citekey_reservations (
  citekey TEXT PRIMARY KEY COLLATE NOCASE,
  reading_uuid TEXT,
  item_key TEXT,
  reserved_at TEXT NOT NULL
);

-- Pinned PDF page labels (mirrors papers-mcp/corpus-mcp, including unpaginated = 1).
CREATE TABLE IF NOT EXISTS label_pins (
  reading_uuid TEXT PRIMARY KEY COLLATE NOCASE,
  sha256 TEXT,                                   -- File hash the pin was checked against
  ranges TEXT NOT NULL,                          -- JSON [{ file_page, page_label }]
  unpaginated INTEGER NOT NULL DEFAULT 0,
  pinned_by TEXT,
  pinned_at TEXT NOT NULL
);

-- Intake & Zotero filing queue (mirrors papers-mcp's intake table and zoteroMcp.ts state machine).
-- ident: "upload:<sha256>", "url:<normalized-url>", "paperless:<doc-id>", or "file:<reading_uuid>".
-- status: pending | review | prepared | sending | stalled | sent | filed | skipped | failed.
CREATE TABLE IF NOT EXISTS intake (
  ident TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('upload', 'url', 'paperless', 'zotero_filing')),
  input TEXT NOT NULL,
  status TEXT NOT NULL,
  reading_uuid TEXT,
  item_key TEXT,
  title TEXT,
  detail TEXT,                                   -- JSON: prepared zotero-mcp calls, error, metadata preview
  updated_by TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS intake_status ON intake (kind, status);

-- quote-mcp anchors (identical contract to papers-mcp & corpus-mcp, keyed by reading_uuid + optional zotero).
CREATE TABLE IF NOT EXISTS anchors (
  quote_id INTEGER PRIMARY KEY,
  reading_uuid TEXT NOT NULL COLLATE NOCASE,
  zotero_library TEXT,
  zotero_key TEXT,
  sha256 TEXT,
  start_page INTEGER NOT NULL,                   -- 0-based page_index (or location index)
  start_offset INTEGER NOT NULL,
  end_page INTEGER NOT NULL,
  end_offset INTEGER NOT NULL,
  page_label TEXT,
  end_page_label TEXT,
  label_source TEXT,
  section TEXT,
  para_num INTEGER,                              -- 1-based paragraph number for unpaginated works (nullable)
  prefix TEXT NOT NULL,
  suffix TEXT NOT NULL,
  text TEXT NOT NULL,
  reading TEXT,                                  -- Restored ligature reading when text dropped ligature letters
  status TEXT NOT NULL CHECK (status IN ('verified', 'orphaned')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS anchors_reading ON anchors (reading_uuid);
CREATE INDEX IF NOT EXISTS anchors_zotero ON anchors (zotero_library, zotero_key);

-- Numbered anchor change log for quote-mcp (GET /api/anchors/changes?since=N).
-- meta.anchor_log stores a UUID that changes only if data.db is recreated.
CREATE TABLE IF NOT EXISTS anchor_changes (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  quote_id INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('stored', 'replaced', 'reanchored', 'orphaned', 'found', 'deleted')),
  status TEXT,
  anchor TEXT,                                   -- JSON Anchor payload, NULL on deleted
  at TEXT NOT NULL
);

-- Admin audit log (for /admin/changes).
CREATE TABLE IF NOT EXISTS changes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,
  kind TEXT NOT NULL,
  source TEXT NOT NULL,                          -- agent | admin | cli | refresh | zotero
  reading_uuid TEXT,
  title TEXT,
  detail TEXT,
  actor TEXT
);
CREATE INDEX IF NOT EXISTS changes_at ON changes (at);
```

### `index.db` (`READINGS_DB` — 100% rebuildable)

`INDEX_SCHEMA = 1`. Deleting `index.db` loses nothing; the next refresh rebuilds it from `files/`, `data.db`, and `holdings-mcp`'s `/zotero` mirror.

```sql
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- Read-only Zotero mirror slice (synced from holdings-mcp /zotero/<library>/items/top & /deleted).
-- Mirrors top-level works (articles, web pages, bookSections, books for excerpt parenting) so
-- readings-mcp resolves Reading-ID links, Zotero metadata, citekeys, and parent books locally.
CREATE TABLE IF NOT EXISTS zotero_items (
  key TEXT PRIMARY KEY,
  version INTEGER NOT NULL,
  item_type TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  creators TEXT NOT NULL DEFAULT '[]',           -- JSON [{ type, name }]
  year INTEGER,
  date TEXT,
  venue TEXT,
  url TEXT,
  pages TEXT,
  citekey TEXT COLLATE NOCASE,
  reading_uuid TEXT COLLATE NOCASE,              -- Parsed from "Reading-ID: reading:<uuid>" (or bare <uuid>) in Extra
  replaces TEXT NOT NULL DEFAULT '[]',           -- JSON keys from dc:replaces (merged Zotero items)
  trashed INTEGER NOT NULL DEFAULT 0,
  data TEXT NOT NULL                             -- Raw Zotero item JSON
);
CREATE INDEX IF NOT EXISTS zotero_items_citekey ON zotero_items (citekey);
CREATE INDEX IF NOT EXISTS zotero_items_reading ON zotero_items (reading_uuid);

-- Zotero collections (when served by API; optional).
CREATE TABLE IF NOT EXISTS collections (
  key TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  parent_key TEXT
);

-- Extraction state per active reading.
CREATE TABLE IF NOT EXISTS files (
  reading_uuid TEXT PRIMARY KEY COLLATE NOCASE,
  sha256 TEXT NOT NULL,
  format TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('indexed', 'no_text', 'missing', 'failed')),
  error TEXT,
  bytes INTEGER,
  extractor_version INTEGER,
  page_count INTEGER,
  page_kind TEXT NOT NULL DEFAULT 'page'         -- 'page' for PDF, 'location' for HTML/MD/EPUB/DOCX
    CHECK (page_kind IN ('page', 'location')),
  label_source TEXT,                             -- pinned | pdf | inferred | zotero_pages | file | unpaginated
  numbering TEXT,                                -- JSON LabelDecision evidence (PDFs)
  quality TEXT,                                  -- JSON TextQuality (PDFs)
  pdf_producer TEXT,
  pdf_creator TEXT,
  pdf_metadata_read INTEGER,
  text_chars INTEGER,
  checked_at TEXT NOT NULL,
  indexed_at TEXT
);

-- Extracted pages (PDF) or logical blocks/locations (HTML/MD/EPUB/DOCX).
CREATE TABLE IF NOT EXISTS pages (
  reading_uuid TEXT NOT NULL COLLATE NOCASE,
  page_index INTEGER NOT NULL,                   -- 0-based
  label TEXT,                                    -- Printed page label (PDF only; NULL for unpaginated)
  pdf_label TEXT,                                -- Raw MuPDF /PageLabels entry (PDF only)
  section TEXT,                                  -- Active outline path ("Part I › Section 2")
  para_num INTEGER,                              -- 1-based paragraph number (non-PDF body blocks; NULL for PDFs/headings)
  separator_before TEXT,                         -- "\n\n" for reflowable blocks; NULL for PDF pages
  margins TEXT,                                  -- JSON running heads/folios (PDF only, for relabeling)
  text TEXT NOT NULL,
  PRIMARY KEY (reading_uuid, page_index)
);

CREATE TABLE IF NOT EXISTS outline (
  reading_uuid TEXT NOT NULL COLLATE NOCASE,
  ord INTEGER NOT NULL,
  level INTEGER NOT NULL,
  title TEXT NOT NULL,
  path TEXT NOT NULL,
  start_page INTEGER,                            -- 0-based page_index
  PRIMARY KEY (reading_uuid, ord)
);

CREATE VIRTUAL TABLE IF NOT EXISTS passages USING fts5(
  text,
  reading_uuid UNINDEXED,
  page_index UNINDEXED,
  tokenize = 'porter unicode61 remove_diacritics 2'
);

-- Scan cache for upload-reading folder (mirrors papers-mcp upload_files).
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

-- Poll cache for Paperless-ngx documents matching the configured tag/document-type.
CREATE TABLE IF NOT EXISTS paperless_docs (
  paperless_id INTEGER PRIMARY KEY,
  title TEXT NOT NULL DEFAULT '',
  correspondent TEXT,
  document_type TEXT,
  created TEXT,
  modified TEXT,
  checksum TEXT,                                 -- Paperless archive_checksum (MD5)
  archive_serial_number INTEGER,
  tags TEXT NOT NULL DEFAULT '[]',
  reading_uuid TEXT,                             -- Populated once copied & ingested into files/
  error TEXT,
  checked_at TEXT NOT NULL
);

-- Refresh run log (last 500 kept, for /admin/sync).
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
```

---

## Intake paths & Zotero filing

All three intake paths land in the same canonical place: the original bytes archived in `files/<ab>/<sha256>.<ext>`, a `readings` row in `data.db` with a stable `reading:<uuid>`, and immediate extraction + FTS5 indexing in `index.db`.

1. **NAS upload folder + `/admin/intake` browser upload**
   - Mounts sibling folder `READINGS_UPLOAD_DIR` (`/mnt/upload-reading`; off when unset/`off`).
   - Browser drag-and-drop on `/admin/intake` (or `/admin/upload`) streams uploads atomically via `.part` files into `READINGS_UPLOAD_DIR` (mirroring `papers-mcp/src/uploads.ts`), accepting `.pdf`, `.html`/`.htm` (SingleFile web snapshots), `.md`/`.markdown`, `.epub`, `.docx` (capped at 200 MB).
   - Deduplicated by SHA-256 against `readings.sha256`.
   - Extracts initial metadata from PDF info/first page, HTML `<title>` / OpenGraph / JSON-LD / Readability, Markdown YAML frontmatter, or EPUB/DOCX core properties.
   - Leaves clearing `upload-reading` to the owner (never deletes from the drop folder).

2. **URL capture (`capture_url` MCP tool + `/admin/intake` form)**
   - Validates URL (`http:` / `https:` only) and blocks SSRF targets (private/loopback/link-local/RFC1918/ULA IPs resolved before connect, redirect hops re-checked, response body cap e.g. 25 MB, timeout 30s).
   - Fetches HTML, runs Readability + OpenGraph / JSON-LD / `<meta>` / `<time>` / `rel="canonical"` extraction for `title`, `authors`, `date`, `venue` (`og:site_name`), and canonical `url`.
   - Saves raw HTML untouched into `files/<ab>/<sha256>.html`, creates `reading:<uuid>`, and indexes clean sections/paragraphs immediately.
   - Deduplicates by canonical URL (returning existing reading unless `force: true` to archive a new snapshot) and by SHA-256.
   - If a page is paywalled, JS-only, or returns 401/403/empty Readability text, returns a clear message pointing the owner to SingleFile browser drop via `/admin/intake`.

3. **Paperless-ngx scans (Stage 4)**
   - Read-only REST API client (`READINGS_PAPERLESS_URL`, `READINGS_PAPERLESS_TOKEN`, `READINGS_PAPERLESS_TAG` or `READINGS_PAPERLESS_DOC_TYPE` — distinct from `papers-mcp`).
   - Polls matching documents on refresh (never touches untagged documents; never writes back to Paperless).
   - Downloads `/api/documents/<id>/download/` (the archived PDF/A with OCR text layer), deduplicates by SHA-256, copies into `files/`, creates `reading:<uuid>` (pre-populating title, correspondent, date), and records `paperless_docs.reading_uuid`.
   - Surfaces new scans on `/admin/intake` with a one-step option to set `coverage: "excerpt"` + `excerpt_range` and link to a parent shelf `book` in Zotero.

### Optional Zotero filing (`file_reading` & `/admin/intake`)

- A reading is fully usable before it is filed in Zotero (keyed as `reading:<uuid>`, with a proposed or pinned citekey).
- When the owner chooses to file a reading in Zotero:
  - **Standalone work (`coverage: "full"` or standalone `bookSection`)**: prepares:
    1. `zotero_add_item` with `source_type: "csl_json"`, inline CSL JSON built from the reading's metadata (`type`: `article-magazine`, `article-newspaper`, `post-weblog`, `webpage`, `chapter`, `document`, etc.), `collections: [stagingCollection]` (`Readings MCP/Staging`), `create_missing_collections: true`, `if_exists: "file"`, `attach_mode: "none"` (no WebDAV attachment).
    2. `zotero_batch_update` with `set_keys: { "Reading-ID": "reading:<uuid>" }` on the returned item key.
    3. `zotero_update_item` with `fields: { citation_key: "<key>" }` (`when: "added"`), using the pinned citekey or a newly minted unique key from `@jmajerus/citekey` (`author-year-word`).
  - **Shelf-book excerpt linked to an existing `book` item**: no new Zotero item is created — instead `link_zotero` (or `/admin/readings/<uuid>`) records `(reading_uuid, library, parent_book_key, 'excerpt_of')` in `zotero_links`, `coverage = 'excerpt'`, and `excerpt_range`.
  - Executed either by an agent after owner approval or by the owner clicking "File in Zotero" on `/admin/intake` (via `zoteroMcp.ts` over LAN `http://zotero-mcp.localdomain:8000/mcp`).

---

## MCP tools & portal placement

All tools accept a reading by `reading:<uuid>`, bare UUID, Zotero item key (`ABCD1234` or `zotero:<library>/<key>`), or citekey (with or without `@`). When a parent `book` Zotero key has multiple excerpts, tools either accept `reading` to disambiguate or list the excerpts cleanly.

Stage 5 harmonized these tools with `papers-mcp` and `corpus-mcp` (the owner's harmonization note in the Stage 5 brief: prefer the suite's established conventions to this plan's first draft). Shapes below are as built.

### `authoring` portal (`core`)

| Tool | Read-only | Summary |
|---|---|---|
| `search_readings` | Yes | Full-text FTS5 search, answering as `search_corpus` / `search_papers` do: ranked passages, each with `reading` (`reading:<uuid>`), `citekey`, `title`, `authors`, `year`, `venue`, `coverage`, `excerpt_range`, `zotero_key`, `file_page`, `page_kind`, `page_label` (trusted printed labels only), `label_source`, `section`, `paragraph`, and `snippet` (matches in «»). `has_more` / `next_offset` page through results (`offset`). Filters: `reading` (search inside one reading), `title`, `author`, `venue`, `year` / `year_from` / `year_to`, `item_type`, `format`, `coverage`, `source_kind`, `collection`, `zotero_key`; `advanced` passes the query to FTS5 unchanged. Without `query`, lists the readings the filters select. |
| `get_reading_outline` | Yes | Metadata (effective Zotero + local overrides), `coverage`/`excerpt_range`, format, `page_count`, `page_kind`, outline with `file_page`/`page_label`, `page_labels` block (`source`, `first`, `last`, `inferred` with `suggested_pin`, `zotero_pages`, `unpaginated_hint`, `notes`, `warning`/`note`, matching `papers-mcp`/`corpus-mcp`), and PDF `text_quality`. |
| `read_reading` | Yes | Contiguous text by `file_page`/`end_file_page`, `page_label`/`end_page_label` (PDFs with printed labels), `section`, or `paragraph`/`end_paragraph` (reflowable formats), bounded by `max_chars` (default 12,000); `next_file_page` says where to continue. Each block names `file_page`, `page_label`, `section`, `paragraph`. (`start_page`/`end_page` accepted for one release.) |
| `cite_passage` | Yes | As `papers-mcp`'s `cite_passage`: CSL JSON item (`csl`; from `holdings-mcp` `/api/bibliography` when filed, else synthesized locally with the proposed citekey), a CSL `locator`, `locator_text`, `position` (`file_page`, `end_file_page`, `page_label`, `end_page_label`, `label_source`, `section`, `paragraph`, `end_paragraph`, `coverage`, `excerpt_range`), and `warnings`. The place is named by `file_page`/`page_label` range, `section`, `paragraph` range, or `quote` (whose `anchor` is also returned). The locator follows `quote-mcp`'s ladder (`unpaginated-locators.md` §2, `structuralLocator` copied into `src/locators.ts`): a trusted printed page (`{ label: "page" }`); else the section path's chapter or section; else the paragraph; else `null`. A file position is never cited as a page. |
| `pin_citekey` | No | Moved from `authoring-ext` (harmonized with `corpus-mcp`, whose `pin_citekey` is core: the last step of filing an unfiled work from the base portal). Pins or clears a citekey, links/unlinks a Zotero item (`zotero_key`, `relation: "same" \| "excerpt_of"`), sets `coverage`/`excerpt_range`; when a citekey or item is given, refreshes the Zotero mirror through `holdings-mcp` and answers like `corpus-mcp`: `zotero` (`{ library, key, citekey, relation, matched_by }`), `zotero_state` (`matched` \| `citekey_differs` \| `not_matched` \| `not_checked`), `zotero_note`. |

### `authoring` portal (`reading`)

| Tool | Read-only | Summary |
|---|---|---|
| `render_page` | Yes | Renders one page of a PDF reading as PNG (`scale` default 1.5, as `papers-mcp`/`corpus-mcp`; `dpi` accepted for one release) via MuPDF worker thread. Returns a clear `ToolError` on non-PDF formats (`html`, `md`, `epub`, `docx`). |

### `authoring-ext` portal

| Tool | Group | Summary |
|---|---|---|
| `pin_page_labels` | `curation` | Pins printed numbering (`file_page` + `page_label`, or `ranges`), marks `unpaginated: true`, or `clear: true` on PDF readings (refused on natively unpaginated formats). Recomputes `pages.label` and runs `reanchorAnchors()` immediately. |
| `capture_url` | `intake` | Fetches a web URL (SSRF-safe), archives raw HTML in `files/`, extracts Readability + OpenGraph/JSON-LD metadata, indexes immediately, and returns the new `reading:<uuid>` (or existing reading if already captured). |
| `intake_worklist` | `intake` | Unified queue across all intake paths: unfiled readings, `upload-reading` folder status, Paperless-ngx pending scans, URL capture failures, and readings needing metadata review or Zotero filing. |
| `file_reading` | `intake` | Prepares `zotero-mcp` calls (`zotero_add_item` CSL JSON + `attach_mode: "none"`, `Reading-ID: reading:<uuid>`, minted citekey) for one or a batch of readings (or `skip: true`). Never writes to Zotero directly; returns calls for agent/owner approval. |
| `refresh` | `intake` | Triggers an immediate refresh (Zotero mirror sync, upload-reading scan, Paperless-ngx poll, pending extractions, `reanchorAnchors()`) and returns `status`. |
| `status` | `ops` | Reading counts (by format, item type, coverage, Zotero link status), extraction states (`indexed`, `no_text`, `missing`, `failed`) with problem list, `page_labels` distribution, Zotero/Paperless/upload sync timestamps and errors, and intake queue counts. |

---

## Suite LAN wire contracts

All `/api/*` routes are LAN-only (`who.via === "lan"`, 404 through Cloudflare Access), matching `papers-mcp`, `corpus-mcp`, and `holdings-mcp`.

### 1. Health & operations

- **`GET /health`** (LAN + Access):
  ```json
  {
    "ok": true,
    "version": "0.1.0",
    "readings": { "total": 42, "searchable": 40, "filed": 25, "excerpts": 6 },
    "files": { "indexed": 40, "no_text": 1, "failed": 1 },
    "errors": [],
    "deployed": { "branch": "main", "commit": "…", "at": "…" }
  }
  ```
- **`POST /api/refresh`** (LAN only): runs an immediate refresh and returns `/health`.
- **`GET /api/csl?reading=<key>`** (LAN only): returns `{ item: <CSL JSON>, warnings: [...] }` for bibliography builders (`iasp-mcp` / `holdings-mcp`) on unfiled readings, mirroring `corpus-mcp`'s `GET /api/csl`.

### 2. `holdings-mcp` feed: `GET /api/holdings/readings`

Strong ETag (`If-None-Match` → `304`), `{ version: 1, readings: [...] }`. Includes indexed active readings only.

```json
{
  "version": 1,
  "readings": [
    {
      "reading_uuid": "9c3f8a1e-4b2c-4d7e-8a1b-2c3d4e5f6a7b",
      "former_uuids": [],
      "title": "The Tyranny of Metrics in Everyday Life",
      "authors": ["Jane Doe"],
      "year": 2025,
      "date": "2025-11-12",
      "venue": "The Atlantic",
      "url": "https://www.theatlantic.com/...",
      "item_type": "magazineArticle",
      "format": "html",
      "has_text": true,
      "coverage": "full",
      "excerpt_range": null,
      "page_count": 48,
      "page_kind": "location",
      "label_source": "unpaginated",
      "citekey": "doe2025tyranny",
      "citekey_source": "zotero",
      "proposed_citekey": "doe2025tyranny",
      "zotero": {
        "library": "users/827407",
        "key": "ABCD1234",
        "matched_by": "reading_id",
        "relation": "same"
      }
    }
  ]
}
```

**How `holdings-mcp` folds readings into `works` (Stage 1 / Stage 5 coordination):**
- If `zotero` is present with `relation: "same"`: attaches a `text` holding (`source: "readings"`, `reading_uuid`, `format`, `coverage`, `excerpt_range`, `tools: ["search_readings", "read_reading", "get_reading_outline", "cite_passage", ...("render_page" if format === "pdf")]`) to `zotero:<library>/<key>`, aliases `reading:<uuid>` (and `former_uuids`), and records `reading:<uuid>` in `former_keys` when it graduates from an unfiled `reading` work.
- If `zotero` is present with `relation: "excerpt_of"` (shelf-book excerpt): attaches a `text` holding (`source: "readings"`, `coverage: "excerpt"`, `excerpt_range`, `reading_uuid`, `format`) to the parent `book` work alongside its shelf `quotes` holding — clearly marked `coverage: "excerpt"` so agents know only that chapter/range is indexed, and allowing multiple excerpts on one parent `book`.
- If `zotero` is `null`: creates a `kind: "reading"` work keyed as `reading:<uuid>` with `blockers: ["not_in_zotero"]` (and `"no_citekey"` if neither pinned nor Zotero citekey exists), just as `holdings-mcp` does for unfiled `calibre:<uuid>` books.

### 3. `quote-mcp` contract

As built in Stage 5 (`src/anchors.ts`), the same API `papers-mcp/src/anchors.ts` answers, keyed by reading, and honoring `quote-mcp/docs/dev-briefs/unpaginated-locators.md`. Where this differs from the first draft, the suite's convention won (the Stage 5 harmonization note).

- **`GET /api/readings/items`** (strong ETag, `If-None-Match` → `304`): active, indexed readings only.
  ```json
  { "version": 1, "items": [{ "reading_uuid": "9c3f8a1e-…", "key": "reading:9c3f8a1e-…", "former_uuids": [],
      "zotero": { "library": "users/827407", "key": "ABCD1234", "relation": "same" },
      "citekey": "doe2025tyranny", "citekey_source": "zotero", "title": "…", "format": "html",
      "coverage": "full", "excerpt_range": null, "sha256": "…", "indexed_at": "2026-12-17T06:00:00.000Z" }] }
  ```
- **`POST /api/verify`** `{ reading, text, file_page? }` (`item` and `book` accepted as aliases for `reading`).
  - `reading` resolves `reading:<uuid>`, bare UUID, `zotero:<library>/<key>`, Zotero item key, or citekey. A Zotero item's key (or its Zotero citekey) names every reading linked to it, so a shelf `book` key searches all its indexed excerpts; the passage must be in exactly one (`409 ambiguous` when it is in more).
  - Match → `200 { match: true, exact, text, restored?, locator, file_page, end_file_page, page_label, end_page_label, label_source, section, paragraph, end_paragraph, anchor, reading }`. `locator` is the printed-page text (`"p. 84"` / `"pp. 84–85"`) or `null`, as `papers-mcp` gives it: `null` whenever `label_source` is `file` or `unpaginated` (as are `page_label` and `end_page_label`); `section` and 1-based `paragraph` then say where, and `quote-mcp` builds `sec.` / `chap.` / `para. N` from them.
  - No match → `200 { match: false, closest, reading }`.
  - `reading` (ReadingRef) = `{ reading_uuid, key, zotero: { library, key, relation } | null, title, authors, year, citekey, citekey_source, format, coverage, excerpt_range }`.
  - Errors: `400 { error }`, `404 { error: "no-reading" }`, `404 { error: "no-text", reading }`, `409 { error: "ambiguous", readings }`.
- **Anchor** = `{ reading_uuid, sha256, start_page, start_offset, end_page, end_offset, page_label, end_page_label, label_source, section, paragraph, end_paragraph, prefix, suffix, text, reading? }` (pages 0-based and opaque; `reading` is the ligature-restored wording, as `papers-mcp`/`corpus-mcp` anchors carry it). **No `zotero` field**: `quote-mcp` tells `papers-mcp` anchors by their `zotero` object, so a readings anchor routes on `reading_uuid` alone.
- **`POST /api/anchors`** `{ quote_id, anchor }`: checks the file (`sha256`), the wording at the offsets, and any ligature `reading`; `201` stored, `200` unchanged or `replaced: true`, `404` `no-reading`/`no-text`, `409` `stale-anchor`.
- **`DELETE /api/anchors/<quote_id>`**: `204` or `404 { error: "no-anchor" }`.
- **`GET /api/anchors/changes?since=N`**: `{ log, changes: [{ seq, quote_id, kind, status, anchor, at }], last }`; kinds `stored`, `replaced`, `reanchored`, `orphaned`, `found`, `deleted`. `reanchorAnchors()` runs at the end of every `indexReadings()` (refresh, uploads, URL capture, Paperless) and after every `pin_page_labels` and Zotero link change.
- **Reader** (`src/quoteMcp.ts`, `src/web/readings.ts`): highlights from `quote-mcp`'s `GET /api/readings/quotes?reading=reading:<uuid>` placed by the anchors here; select-to-save `POST /admin/readings/<uuid>/quotes` → `quote-mcp` `POST /api/readings/quotes` (`work: "reading:<uuid>"`); drag-to-adjust `POST /admin/readings/<uuid>/quotes/<id>` → `POST /api/readings/quotes/<id>/adjust`; `/admin/quotes` lists anchors with `quote-mcp`'s `POST /api/readings/public` flags; `/admin/quotes/<id>` redirects to `quote-mcp`'s admin.

---

## Configuration (environment)

Stored in `/etc/readings-mcp/env` (mode `0640`, group `readings`) in production, `.env` in development.

| Variable | Default | Purpose |
|---|---|---|
| `READINGS_DB` | `data/index.db` | Rebuildable index SQLite DB |
| `READINGS_DATA_DB` | `data/data.db` | Primary SQLite DB (backed up nightly) |
| `READINGS_FILES` | `data/files` | Canonical archived original files |
| `READINGS_ZOTERO_API` | `http://holdings-mcp.localdomain:8000/zotero` | Read-only Zotero mirror API base |
| `READINGS_ZOTERO_LIBRARY` | `users/827407` | Zotero library path |
| `READINGS_ZOTERO_API_KEY` | *(unset)* | Only if pointing directly at `api.zotero.org` |
| `READINGS_HOLDINGS_URL` | `http://holdings-mcp.localdomain:8000` | For CSL JSON (`/api/bibliography`) & mirror refresh |
| `READINGS_QUOTE_MCP_URL` | `http://quote-mcp.localdomain:8000` | For Reader quotes & highlights, and told when a reading is filed (`off` disables) |
| `READINGS_ZOTERO_MCP_URL` | `http://zotero-mcp.localdomain:8000/mcp` | For `/admin/intake` button-click Zotero filing (`off` disables) |
| `READINGS_UPLOAD_DIR` | `/mnt/upload-reading` | NAS drop folder + browser upload target (`off` disables) |
| `READINGS_STAGING_COLLECTION` | `Readings MCP/Staging` | Default Zotero collection for `file_reading` |
| `READINGS_PAPERLESS_URL` | *(off)* | Paperless-ngx base URL (Stage 4) |
| `READINGS_PAPERLESS_TOKEN` | *(unset)* | Paperless-ngx read-only API token (Stage 4) |
| `READINGS_PAPERLESS_TAG` | `reading` | Paperless-ngx tag filter (or `READINGS_PAPERLESS_DOC_TYPE`) |
| `READINGS_PANDOC_PATH` | `pandoc` | Pandoc `>= 3.1` binary for DOCX/EPUB extraction |
| `READINGS_HOST`, `READINGS_PORT` | `0.0.0.0`, `8000` | Main HTTP listener |
| `READINGS_REFRESH_SECONDS` | `600` | Background refresh interval (`0` = start only) |
| `ACCESS_TEAM_DOMAIN` | *(unset)* | Cloudflare Access issuer URL |

---

## Stages (1–5)

### Stage 1: Core store, multi-format extraction, search/read/cite, and holdings feed

- **Scaffold**: TypeScript + Node 22 repo (`package.json` with `@jmajerus/pdf-text@1.3.0`, `@jmajerus/reader@1.2.0`, `@jmajerus/citekey@1.1.0`, `better-sqlite3`, `@modelcontextprotocol/sdk`, `zod`, `jose`, `@mozilla/readability`, `linkedom`, `vitest`, `tsx`; `tsconfig.json`, `tsconfig.build.json`, `LICENSE` PolyForm-Noncommercial-1.0.0).
- **Storage & DBs**: `src/db.ts` (`data.db` + `index.db` migrations, WAL mode, online backup), canonical `files/<ab>/<sha256>.<ext>` store (`src/files.ts`).
- **Extractors (`src/extract/`)**:
  - PDF worker pool (`PdfRunner` + MuPDF WASM, `decideLabels(..., { autoUnpaginated: true })`, margins read for folio/contents inference, `render_page`).
  - HTML / SingleFile (`@mozilla/readability` + `linkedom` metadata & paragraph/heading extraction, `label_source: "unpaginated"`).
  - Markdown (YAML frontmatter + heading/paragraph block extractor).
  - EPUB & DOCX (Pandoc `>= 3.1` `--sandbox` Lua block writer; graceful error when Pandoc is absent in dev).
- **Zotero mirror sync**: `src/zotero.ts` reading top-level items & deletions from `holdings-mcp`'s `/zotero` mirror, parsing `Reading-ID:` in `Extra`, `citationKey`, and `dc:replaces`.
- **MCP tools & HTTP**: `search_readings`, `get_reading_outline`, `read_reading`, `cite_passage`, `render_page`, `pin_page_labels`, `pin_citekey`, `refresh`, `status`; Streamable HTTP `/mcp` + stdio CLI (`ingest`, `index`, `serve`, `backup`); `/health`, `POST /api/refresh`, `GET /api/holdings/readings` (ETag), `GET /api/csl`; `http-access.ts` LAN/Access gate.
- **Deploy**: `deploy/provision.sh` (Node 22, build tools, Pandoc `>= 3.1`, `readings` user, `/var/lib/readings-mcp`), systemd `readings-mcp.service` + `readings-backup.timer`, `tools/deploy.mjs` with rollback.
- **Tests**: Unit & integration tests with synthetic PDF, HTML/SingleFile, Markdown, EPUB, and DOCX fixtures.

### Stage 2: Intake paths & Zotero filing

- **Upload folder & browser drop (`src/uploads.ts`)**: scans `READINGS_UPLOAD_DIR` (`/mnt/upload-reading`), SHA-256 deduplicates, ingests supported formats into `files/` + `data.db` with extracted metadata, and serves atomic browser uploads (`POST /admin/intake/upload`).
- **URL capture (`src/capture.ts`)**: SSRF-safe fetcher (private IP block, redirect validation, size/timeout caps), OpenGraph / JSON-LD / Readability metadata extraction, raw HTML archival in `files/`, immediate indexing, duplicate URL detection, and `capture_url` MCP tool.
- **Zotero filing (`src/filing.ts`, `src/zoteroMcp.ts`, `src/citekeys.ts`)**:
  - `intake_worklist` across all queues (unfiled readings, uploads, URL captures, metadata-review items).
  - `file_reading` preparing `zotero_add_item` (`source_type: "csl_json"`, `attach_mode: "none"`), `zotero_batch_update` (`Reading-ID: reading:<uuid>`), and `zotero_update_item` (minted citekey via `@jmajerus/citekey` + `citekey_reservations`).
  - Shelf-book excerpt linking (`coverage: "excerpt"`, `excerpt_range`, `relation: "excerpt_of"`).
  - `/admin/intake` page with URL capture form, drag-and-drop file upload, worklist table, and button-click "File in Zotero" through `zotero-mcp`'s LAN MCP endpoint (`prepared` → `sending` → `sent`/`stalled` state machine).

### Stage 3: Admin UI & Web Reader

- **Admin area (`/admin`, LAN + Cloudflare Access, never public)**:
  - `/admin`: dashboard (counts by format/coverage/Zotero status, last refresh, errors, "Sync now" button).
  - `/admin/readings`: searchable, filterable list (format, `item_type`, venue, `coverage`, filed/unfiled, `label_source`, year).
  - `/admin/readings/<uuid>`: detail view with inline metadata edit form (title, authors, date, venue, URL, `item_type`, `coverage`, `excerpt_range`), Zotero link/unlink picker (including parent shelf-book search), citekey pin, PDF label pin summary, and "Open in Reader" / "Show in Zotero" links.
  - `/admin/readings/<uuid>/read` & `/admin/readings/<uuid>/pages`: shared `@jmajerus/reader` (`v1.2.0`) over both paginated PDFs (`page_kind: "page"`) and unpaginated HTML/MD/EPUB/DOCX (`page_kind: "location"`), read-only until Stage 5 wires `quote-mcp`.
  - `/admin/sync`, `/admin/changes`, `/admin/health`, `/admin/about`: operational tabs matching `papers-mcp`.

### Stage 4: Paperless-ngx scan intake

- **Paperless client (`src/paperless.ts`)**: read-only REST API polling of `READINGS_PAPERLESS_URL` filtered strictly by configured tag or document type (distinct from `papers-mcp`).
- **Ingest flow**: downloads archived PDF/A (preserving OCR text layer), deduplicates by SHA-256 against `readings`, copies into `files/`, creates `reading:<uuid>` with correspondent/date/title metadata, tracks `paperless_docs.paperless_id` for idempotency.
- **Shelf-book excerpt workflow**: flags Paperless scans in `intake_worklist` and `/admin/intake` with a quick action to mark `coverage: "excerpt"`, enter `excerpt_range` (e.g. `"chap. 4, pp. 82–115"`), link to a parent shelf `book` Zotero item, and pin printed page labels (using `render_page` / `pin_page_labels`).

### Stage 5: Quote verification, anchors, Reader highlights & suite integration

- **`readings-mcp` quote API (`src/anchors.ts`, `src/quoteMcp.ts`)**:
  - `GET /api/readings/items` (ETag), `POST /api/verify`, `POST /api/anchors`, `DELETE /api/anchors/<quote_id>`, `GET /api/anchors/changes?since=N`.
  - `reanchorAnchors()` run on every refresh and every `pin_page_labels` call (handling `label_source` transitions per `unpaginated-locators.md`).
  - Reader highlights, select-to-save (`POST /admin/readings/<uuid>/quotes`), and drag-to-adjust (`POST /admin/readings/<uuid>/quotes/<id>`) proxied to `quote-mcp`, plus `/admin/quotes` overview.
- **Cross-repo suite coordination (separate PRs in sibling repos)**:
  - **`holdings-mcp`**: add `readings` feed (`HOLDINGS_READINGS_URL`, `GET /api/holdings/readings`), `reading:<uuid>` works + `former_keys` graduation on Zotero filing, `coverage: "excerpt"` + `excerpt_range` display on parent `book` works, and overlap check (flagging any Zotero item indexed by both `papers-mcp` and `readings-mcp`).
  - **`quote-mcp`**: add `src/readings.ts` client (`READINGS_BASE`, `reading_items` mirror, `isReadingAnchor` checking `reading_uuid`), `add_quote` routing to `readings-mcp`, `/api/readings/quotes` + `/api/readings/quotes/:id/adjust` Reader routes, and `paragraph` (`para. N`) fallback when `section` is null on unpaginated readings.
  - **`authoring-ops-mcp`**: add `readings-mcp` to `suites/authoring.json` (service health/MCP/admin + Gatus check + portal tool assignments for `authoring` and `authoring-ext`).
  - **`authoring-skills`**: update `source-survey`, `library.md`, `cited-article`, and `quote-harvest` to include `readings-mcp` alongside `corpus-mcp` and `papers-mcp`.

---

## Confirmed decisions & remaining open questions

**Confirmed 2026-12-17:**
1. **`upload-reading` ingest mode**: auto-ingest immediately on scan into `files/` + `data.db` (searchable, readable, and quotable right away, with a "needs metadata review" flag on `/admin/intake`); leave clearing `/mnt/upload-reading` to the owner.
2. **`bookSection` boundary with `papers-mcp`**: feed-based routing (`papers-mcp` for WebDAV PDFs, `readings-mcp` for items in `readings-mcp`'s `files/`) plus a `holdings-mcp` overlap check.
3. **Multiple excerpts per parent shelf `book`**: each excerpt is its own `reading:<uuid>` (own file, `excerpt_range`, `label_pins`) linked via `zotero_links(relation = 'excerpt_of')`, surfaced together under the parent book's `holdings.text` in `holdings-mcp`.
4. **Unpaginated block granularity**: one logical paragraph/block per `pages` row (`page_kind: "location"`, 1-based `para_num` on body paragraphs) for HTML/Markdown/EPUB/DOCX.
5. **Public catalogue**: omitted for now (no public port/listener; filed items already appear on `holdings.majerus.us`).
6. **Infrastructure**: LXC `readings-mcp.localdomain` on the LAN (port 8000, `authoring` login for deploy, `/var/lib/readings-mcp/files` local store, `Readings MCP/Staging`, Zotero library `users/827407`).

**Remaining (for Stage 4):**
- **Paperless-ngx filter**: tag or document type name on `paperless-ngx.localdomain` (distinct from `papers-mcp`) and read-only API token.
