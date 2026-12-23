# readings-mcp

An [MCP](https://modelcontextprotocol.io/) server that lets an AI agent search, read, and cite
non-scholarly short digital readings and shelf-book excerpts by their text: magazine and newspaper
articles, essays, web pages and newsletters, standalone chapters, and scanned chapters from print
books on the shelves.

It is part of an authoring suite with
[corpus-mcp](https://github.com/jmajerus/corpus-mcp) (books in Calibre),
[papers-mcp](https://github.com/jmajerus/papers-mcp) (scholarly papers in Zotero),
[holdings-mcp](https://github.com/jmajerus/holdings-mcp) (what is held, in what form),
and [quote-mcp](https://github.com/jmajerus/quote-mcp) (quotes).
Unlike papers-mcp, readings-mcp owns the files: HTML snapshots, scans, and excerpts stay in its
canonical store and are never pushed to Zotero WebDAV. Every reading gets a stable
`reading:<uuid>` on ingest and is searchable, readable, and quotable at once; filing a bibliographic
record in Zotero is optional, and goes through [zotero-mcp](https://github.com/jmajerus/zotero-mcp)
once the owner approves.

The readings are other people's, mostly still under copyright. readings-mcp never publishes a
reading's text or files: everything answers on the LAN and through Cloudflare Access only, and its
tests use made-up files. See [PLAN.md](PLAN.md) for the plan.

## Tools

| Tool | |
|---|---|
| `search_readings` | Full-text search with author, venue, type, year, format, and coverage filters; ranked passages with printed page, section, or paragraph |
| `get_reading_outline` | Metadata, outline, and where its page labels come from |
| `read_reading` | Text by file range, printed page, section, or paragraph |
| `render_page` | A PDF page as a PNG, for figures, scans, and to check a printed number |
| `cite_passage` | CSL JSON (from Zotero through holdings-mcp when filed, else built here) and a locator: printed page, else section, else paragraph |
| `pin_citekey` | Record a reading's citekey and its Zotero item, or link a scanned chapter to a shelf book (`excerpt_of`) |
| `pin_page_labels` | Record a PDF's printed numbering when the labels are wrong, or that it has none (`unpaginated: true`) |
| `capture_url` | Fetch a public URL, archive the page, extract metadata, and index it |
| `file_reading` | The zotero-mcp calls that file readings in the staging collection (`attach_mode: "none"`) |
| `intake_worklist` | Unfiled readings, uploads and Paperless scans waiting on review, and stalled filings |
| `refresh` | Sync and index now |
| `status` | Readings, what couldn't be read and why, and the last sync and index |

A reading is named `reading:<uuid>` (as search and holdings-mcp's `find_work` give it), a bare UUID,
a Zotero item key or `zotero:<library>/<key>`, or a citekey. A shelf book's Zotero key names every
chapter scanned from it.

## Locators

A scanned chapter's first page is often printed 82, so the file position is rarely the page to cite.
PDF labels are decided by [@jmajerus/pdf-text](https://github.com/jmajerus/corpus-mcp/tree/main/packages/pdf-text)'s
`decideLabels`, the decision papers-mcp and corpus-mcp make too: a pinned numbering (or a pin that
the PDF has no printed pages); the PDF's own labels; numbering inferred from contents and folios;
Zotero's page range when it spans the file; unpaginated, when a converter made it from reflowable
text; else file positions, which the tools flag. `cite_passage` never cites a file position as a
printed page: for `label_source` `file` or `unpaginated`, and for HTML, Markdown, EPUB, and DOCX,
the locator is the section or the paragraph (`para. N`).

A chapter linked to a shelf book (`relation: "excerpt_of"`) is cited as the book.

## Intake

readings-mcp never writes to Zotero itself: zotero-mcp does. `file_reading` returns `zotero_add_item`
calls (into `Readings MCP/Staging`, with inline CSL JSON and `attach_mode: "none"` so the file stays
here) and a `Reading-ID: reading:<uuid>` in Extra. An agent shows the owner what will be filed and
makes the calls. The intake page (`/admin/intake`) does the same through zotero-mcp's MCP endpoint
on the LAN (`READINGS_ZOTERO_MCP_URL`; `off` leaves the calls to an agent). Pressing **File in
Zotero** is the owner's approval. Each filing is claimed before its calls are made, so a second
press can't make them again.

Whenever a reading is filed or linked to a Zotero item (`pin_citekey`, these pages, or a sync that finds
its `Reading-ID`), quote-mcp is asked to refresh (`POST /api/refresh`), so quotes saved from it earlier
move to the Zotero item then. Nothing waits for that; if it fails it's logged, and quote-mcp's import,
every 30 minutes, does it instead.

Readings come in four ways, all SHA-256 deduplicated into `files/`:

- **Upload.** Files dropped in `upload-reading` (`READINGS_UPLOAD_DIR`) or on the intake page.
- **URL capture.** `capture_url` or the intake form: SSRF-safe fetch, raw HTML archived, Readability
  and OpenGraph metadata.
- **Paperless-ngx.** A read-only poll of documents with the configured tag (`READINGS_PAPERLESS_TAG`,
  default `reading`) and/or document type; the archived OCR PDF/A is ingested. Never writes back.
- **CLI.** `readings-mcp ingest <file>`.

A scan of a shelf-book chapter can be marked `coverage: "excerpt"` with an `excerpt_range`
(e.g. `"chap. 4, pp. 82–115"`) and linked to the parent book.

## Pages

| | Where | What |
|---|---|---|
| Admin | `/admin` on port 8000 (LAN or Cloudflare Access) | Tabs: Overview, Readings, Intake, Quotes, Sync, Changes, Health, About |
| Reading | `/admin/readings`, `/admin/readings/<uuid>`, `/admin/readings/<uuid>/read` (same access) | The readings list, a reading's page (metadata, Zotero link, citekey, page labels), and the shared Reader over its text |

There is no public catalogue. Filed items already appear on holdings-mcp.

The Reader is [`@jmajerus/reader`](https://github.com/jmajerus/corpus-mcp/tree/main/packages/reader),
shared with papers-mcp and corpus-mcp: a few pages (or locations) at a time, jumps by page and
section. It highlights the reading's quotes from quote-mcp (click one to open the quote in
quote-mcp's admin, or drag its ends to lengthen or trim it), and saves a selection there as a new
quote, checked against the reading and recorded as the person signed in
(`READINGS_QUOTE_MCP_URL`, `off` to turn it off). Its page is the only one with a script, allowed
by its hash in that page's CSP.

## Sources

- **Files** in `READINGS_FILES`, archived untouched at `files/<ab>/<sha256>.<ext>`, one copy per
  digest. `data.db` (`READINGS_DATA_DB`, backed up nightly) holds the readings, aliases, Zotero
  links, pinned citekeys and labels, intake, and quote anchors. `index.db` (`READINGS_DB`) is the
  full-text index and rebuilds from the files.
- **Zotero items** through holdings-mcp's read-only mirror of the Zotero Web API on the LAN
  (`READINGS_ZOTERO_API`), only what changed since the last library version. An item's Extra
  `Reading-ID:` is how a filed reading finds its record after a rebuild.

Settings are listed in [src/config.ts](src/config.ts).

## Running

Requires Node.js 22 or later. `better-sqlite3` compiles natively, so you also need a C++ toolchain
and Python. EPUB and DOCX extraction need **Pandoc 3.1 or later** (`pandoc` on `PATH`, or
`READINGS_PANDOC_PATH`).

```bash
npm install
npm run index    # sync and index once, into data/
npm run serve    # MCP at http://localhost:8000/mcp, refreshing every 10 minutes
npm test
```

## Deploying

On its own LXC (`readings-mcp.localdomain`, port 8000), on papers-mcp's pattern:

```bash
npm run deploy -- --provision   # once: Node 22, Pandoc, the readings user, directories, default settings
npm run deploy -- --env         # copy READINGS_PAPERLESS_TOKEN and the other settings from .env
npm run deploy                  # build, test, install a release, health-check, roll back on failure
```

On the server, log in as `authoring` and run `readings-mcp status`, `readings-mcp index`, or
`readings-mcp reindex`. A nightly timer backs up `data.db` (the readings, pins, intake queue, and
quote-mcp's anchors; the index rebuilds). On the LAN, `GET /api/holdings/readings` is holdings-mcp's
feed of readings with text (with an ETag), `GET /api/csl?reading=` is a reading's CSL item, and
`POST /api/refresh` syncs and indexes now. For quote-mcp, on the LAN too, `POST /api/verify` checks
a quote's words against a reading, `POST /api/anchors` and `DELETE /api/anchors/<quote_id>` keep
where a quote is, `GET /api/anchors/changes?since=N` numbers every move, and `GET /api/readings/items`
lists the readings with text (src/anchors.ts). Verify and every anchor carry `label_source`; for
`file` and `unpaginated` their `page_label` and `locator` are null, so a file position is never
cited as a printed page. An anchor names its reading by `reading_uuid` and has no `zotero` field,
so quote-mcp can tell it from papers-mcp's. `/admin` is the admin area (on the LAN or through
Access). After the first deploy, add a Cloudflare Access application for the host and add it to the
Authoring MCP portal.

## License

[PolyForm Noncommercial 1.0.0](LICENSE.md)
