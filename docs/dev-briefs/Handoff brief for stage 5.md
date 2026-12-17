You are continuing work on `readings-mcp` in `/home/john/Workspace/readings-mcp` (GitHub: `jmajerus/readings-mcp`), a sibling MCP server in the Authoring Suite alongside `../papers-mcp`, `../corpus-mcp`, `../holdings-mcp`, `../quote-mcp`, `../authoring-ops-mcp`, `../authoring-skills`, and `zotero-mcp`.

Read `PLAN.md` first — it is the authoritative architectural plan, two-DB schema spec, wire-contract reference, and 5-stage roadmap.

## Current State

- **Git branch & merged PRs (`main` @ `307352a`, clean except untracked dev-briefs):**
  - **Stage 1 + Stage 2 (PR #1 merged):** Core two-DB store (`src/db.ts`), canonical SHA-256 `files/` store (`src/files.ts`), multi-format extractors (PDF via `@jmajerus/pdf-text`, HTML/SingleFile, Markdown, EPUB/DOCX via Pandoc `--sandbox`), Zotero mirror sync (`src/zotero.ts`), SSRF-safe URL capture (`src/capture.ts`), `upload-reading` auto-ingest (`src/uploads.ts`), Zotero filing + `zotero-mcp` state machine (`src/filing.ts`, `src/zoteroMcp.ts`, `src/citekeys.ts`), 12 MCP tools, LAN APIs (`/health`, `POST /api/refresh`, `GET /api/holdings/readings`, `GET /api/csl`), deploy/backup scripts.
  - **Stage 3 (PR #2 merged, `3359f79`):** Admin UI tabs (`/admin`, `/admin/readings`, `/admin/readings/<uuid>` metadata/Zotero/PDF-label editor + archive, shared `@jmajerus/reader` at `/admin/readings/<uuid>/read` + `/pages`, `/admin/sync`, `/admin/changes`, `/admin/health`, `/admin/about`), serialized forced refreshes (`src/refresh.ts`), and archive/reindex race guard (`src/indexer.ts`).
  - **Stage 4 (PR #3 merged, `b8bf7aa`):** Read-only Paperless-ngx scan intake (`src/paperless.ts`) with strict tag/doc-type filter enforcement, safe same-origin pagination, OCR PDF/A archival, durable deduplication tracking in `data.intake`, `refresh.ts` + `intake_worklist` + `status` integration, `/admin/health` diagnostics, and one-step **Quick Shelf-Book Excerpt** workflow (`POST /admin/intake/excerpt`, `configureExcerpt()` in `src/filing.ts`).
  - **PDF Frontmatter Metadata (PR #4 merged, `307352a`):** Purely local, offline 3-layer PDF metadata extractor (`src/extract/pdfMeta.ts`) + single-pass MuPDF `info:Title`/`info:Author` extraction (`src/worker.ts`), covering Digital Commons / bepress (`Recommended Citation` + cover-page full author upgrade), JSTOR / MUSE / SSRN labeled cover sheets, and junk-filtered PDF Info fallback, plus `pages_range` backfill in `src/indexer.ts` (`PDF_EXTRACTOR_VERSION = BASE * 100 + 1`).
- **Verification:** `npm run typecheck && npm run build && npm test` all pass (**7 test files, 26 tests**).
- **Live LXC (`readings-mcp.localdomain`, port 8000):**
  - Running `main` @ `307352a` (release `20261217-202130`), Debian 13, Node `v22.24.0`, Pandoc `3.1.11.1`, `readings` system user, `/var/lib/readings-mcp/{files,backups,data.db,index.db}`, `/etc/readings-mcp/env` (mode `0640`), `readings-mcp.service`, nightly `readings-backup.timer`.
  - Deploy via `npm run deploy` (`tools/deploy.mjs`, uses `authoring@readings-mcp.localdomain` and `AUTHORING_DEPLOY_PASSWORD` in `.env`, with health check and automatic rollback; `npm run deploy -- --env` pushes env vars).
  - Synced to Zotero mirror `http://holdings-mcp.localdomain:8000/zotero/users/827407` (v4251) and live-verified with 1 uploaded PDF (`reading:0048fc2d-7eec-4888-9219-b5a6c9e00578`, auto-backfilled as `sibley1965political`).
- **Live Paperless-ngx (`paperless-ngx.localdomain`, port 8000):**
  - Dedicated read-only user `readings-mcp` (unusable password, view-only permissions: `view_document`, `view_tag`, `view_documenttype`, `view_correspondent`).
  - Unowned tag `reading` (`id=1`) + Paperless workflow `"Share reading-tagged docs with readings-mcp"` (`id=1`, triggers on Document Added & Document Updated with tag `reading` → grants `view` permission to `readings-mcp`; untagged docs remain invisible to `readings-mcp`).
  - Configured in `/etc/readings-mcp/env`: `READINGS_PAPERLESS_URL=http://paperless-ngx.localdomain:8000`, `READINGS_PAPERLESS_TAG=reading`, `READINGS_PAPERLESS_TOKEN` (live-verified via `POST /api/refresh`, `failed: 0`).

## Key Conventions & Owner Preferences (Do Not Re-Litigate)

1. **Two-DB split (`src/db.ts`):** `data.db` (`READINGS_DATA_DB`, backed up nightly) holds canonical `readings`, `reading_aliases`, `zotero_links`, `citekeys`, `citekey_reservations`, `label_pins`, `intake`, `anchors`, `anchor_changes`, `changes`. `index.db` (`READINGS_DB`, 100% rebuildable) holds `zotero_items`, `collections`, `files`, `pages`, `outline`, FTS5 `passages`, `upload_files`, `paperless_docs`, `refresh_runs`. Note: `anchors` and `anchor_changes` tables already exist in `data.db` schema (`DATA_SCHEMA = 1`).
2. **Canonical file ownership (`src/files.ts`):** Originals stored untouched at `<filesDir>/<sha[0..1]>/<sha256>.<ext>` (SHA-256 deduplicated). Never pushed to Zotero WebDAV.
3. **Never write to Zotero directly:** `readings-mcp` holds no Zotero credentials. Filing uses `zotero-mcp` (`attach_mode: "none"`, inline `csl_json`, `Reading-ID: reading:<uuid>` in Extra, minted citekey via `@jmajerus/citekey` with `when: "added"`).
4. **Honest locators (`unpaginated-locators` invariant):** `label_source` is `pinned | pdf | inferred | zotero_pages | file | unpaginated`. Always gate printed labels through `labelToSend(label, label_source)` so `file` and `unpaginated` emit `page_label: null`, `end_page_label: null`, and `locator: null`. Reflowable formats (HTML/MD/EPUB/DOCX) use `page_kind: "location"` with 1-based `para_num` on body paragraphs.
5. **Admin POST check (`src/web/layout.ts`):** Uses `papers-mcp`'s 9-line `sameOrigin()` check (`Sec-Fetch-Site === "same-origin"`, else `Origin === Host`). Do **not** add intra-cluster HMAC/CSRF secrets or session cookies — this is a single-owner Proxmox LAN LXC behind Cloudflare Access.
6. **Multiple shelf-book excerpts:** Each excerpt is its own `reading:<uuid>` linked to the parent shelf `book` via `zotero_links(relation = 'excerpt_of')` with `coverage = 'excerpt'` and `excerpt_range`.
7. **Shared packages:** Uses `@jmajerus/pdf-text@1.3.0`, `@jmajerus/reader@1.2.0`, and `@jmajerus/citekey@1.1.0` from `corpus-mcp` GitHub release tarballs.
8. **LAN-only APIs:** All `/api/*` routes require `who.via === "lan"` (404 via Cloudflare Access).
9. **PR workflow:** Owner uses GitHub Copilot automatic PR review and merges PRs on GitHub after addressing valid findings.

## Stage 5 Scope (Cross-Repo Plan)

> **Harmonization note:** Treat the Stage 5 endpoints, payload shapes, and UI routes below (and in `PLAN.md`) as a starting blueprint, not a rigid spec. Where `papers-mcp`, `corpus-mcp`, `holdings-mcp`, `quote-mcp`, `authoring-ops-mcp`, and `authoring-skills` already share established conventions (field names, anchor/verify contracts, Reader routes, portal tool groupings, skill phrasing), prefer harmonizing `readings-mcp` with the rest of the suite — including adjusting `readings-mcp`'s existing `GET /api/holdings/readings` feed if needed — rather than deviating unless `readings-mcp`'s domain (non-scholarly formats, unfiled UUID works, multiple shelf-book excerpts) genuinely requires it.

Stage 5 has two coordinated halves: `readings-mcp` itself, and 4 sibling repos. Start a `stage-5` branch in `readings-mcp` first (the LAN contracts are outlined in `PLAN.md` §§ "Suite LAN wire contracts" & "Stage 5").

### 1. `readings-mcp` (`stage-5` branch)
Mirror `../papers-mcp/src/anchors.ts` and `../papers-mcp/src/quoteMcp.ts` (and `../corpus-mcp/src/anchors.ts` for unpaginated works):
- **`src/anchors.ts`:**
  - `GET /api/readings/items` (strong ETag, `If-None-Match` → `304`): active indexed readings with `reading_uuid`, `zotero` (`{ library, key, relation } | null`), `citekey`, `title`, `format`, `coverage`, `excerpt_range`, `sha256`, `indexed_at`.
  - `POST /api/verify` `{ reading, text, file_page? }` (also accept `item` or `book` as alias for `reading`):
    - Resolves `reading:<uuid>`, bare UUID, `zotero:<library>/<key>`, Zotero key, or citekey.
    - When a parent shelf `book` Zotero key has multiple `excerpt_of` readings, search across all of its indexed excerpts (returning `match: true` for the matching excerpt, or `409 ambiguous` only if two distinct excerpts match identically).
    - Honors `unpaginated-locators` invariant (`page_label`, `end_page_label`, `locator` = `null` when `label_source` is `"file"` or `"unpaginated"`; populates `section` and 1-based `paragraph` from `pages.para_num`).
    - Anchor payload includes `reading_uuid` (plus optional `zotero`), unambiguously distinguishing `readings-mcp` anchors from `corpus-mcp` (`calibre_uuid`) and `papers-mcp` (`zotero` + `attachment`, no `reading_uuid`).
  - `POST /api/anchors` `{ quote_id, anchor }`: validates `reading_uuid`, `sha256`, offsets, wording, and optional ligature `reading`; returns `201` (stored), `200` (unchanged or `replaced: true`), `404` (`no-reading`/`no-text`), or `409` (`stale-anchor`).
  - `DELETE /api/anchors/<quote_id>`: `204` or `404 { error: "no-anchor" }`.
  - `GET /api/anchors/changes?since=N`: `{ log, changes: [{ seq, quote_id, kind, status, anchor, at }], last }` using `meta.anchor_log` UUID in `data.db`.
  - `reanchorAnchors(stores, uuids?)`: called on every `refresh()` / `indexReadings()` and every `pin_page_labels` call (handling `label_source` transitions and logging `reanchored` / `orphaned` / `found` in `anchor_changes`).
- **`src/quoteMcp.ts` & Reader UI integration (`src/web/readings.ts`, `src/web/ops.ts`):**
  - Client to `READINGS_QUOTE_MCP_URL` (`http://quote-mcp.localdomain:8000`; off disables).
  - Wire existing quotes into `buildReaderPages()` (`quotes: [...]` in `/admin/readings/<uuid>/pages`) so `@jmajerus/reader` renders highlights.
  - Select-to-save (`POST /admin/readings/<uuid>/quotes`) and drag-to-adjust (`POST /admin/readings/<uuid>/quotes/<id>`) proxied to `quote-mcp`, plus `/admin/quotes` overview tab.
  - Update `/admin/about` endpoints list and `/admin/health` diagnostics.
- **Note on `GET /api/holdings/readings` field alignment:** Before wiring `holdings-mcp`, compare `readingsFeed()` in `src/readings.ts` (lines 830–869) against `PLAN.md` lines 477–514 and `holdings-mcp`'s existing `corpus`/`papers` feed parsers so field names (`uuid` vs `reading_uuid`, `zotero_links` vs `zotero`, `former_uuids`, `indexed` vs `has_text`) match cleanly on both sides!

### 2. Sibling Repo PRs (Coordinated with `readings-mcp`)
- **`../holdings-mcp`:**
  - Add `readings` feed (`HOLDINGS_READINGS_URL=http://readings-mcp.localdomain:8000`, `GET /api/holdings/readings` with ETag).
  - Fold `relation: "same"` readings into `zotero:<library>/<key>` (`holdings.text` with `source: "readings"`, `reading_uuid`, `format`, `coverage`, `tools`, and `former_keys` graduation from `reading:<uuid>`).
  - Fold `relation: "excerpt_of"` readings onto the parent shelf `book` work (multiple excerpts supported, clearly marked `coverage: "excerpt"` + `excerpt_range`).
  - Surface unfiled readings as `kind: "reading"` works keyed `reading:<uuid>` (`blockers: ["not_in_zotero"]`, `"no_citekey"`).
  - Add overlap check flagging any Zotero item indexed by both `papers-mcp` and `readings-mcp`.
- **`../quote-mcp`:**
  - Add `src/readings.ts` client (`READINGS_BASE=http://readings-mcp.localdomain:8000`, `reading_items` mirror, `isReadingAnchor` checking `reading_uuid`, anchor change polling via `GET /api/anchors/changes?since=N`).
  - Route `add_quote` verification/anchoring to `readings-mcp` when work is held there (including unfiled `reading:<uuid>` works and shelf-book excerpts).
  - Add `/api/readings/quotes` and `/api/readings/quotes/:id/adjust` Reader routes.
  - Honor `paragraph` (`para. N`) fallback when `section` is null on unpaginated readings.
- **`../authoring-ops-mcp`:**
  - Register `readings-mcp` in `suites/authoring.json` (service health, MCP, admin, Gatus check, portal server id `readings`, tool groups across `authoring` and `authoring-ext` per `PLAN.md` lines 428–453).
- **`../authoring-skills`:**
  - Update `source-survey`, `library.md`, `cited-article`, `quote-harvest` (and `book-brief` / `reading-gaps` where relevant) to include `readings-mcp` (`search_readings`, `get_reading_outline`, `read_reading`, `cite_passage`, `render_page`) alongside `corpus-mcp` and `papers-mcp`.

## Suggested Starting Point

1. Check `../papers-mcp/src/anchors.ts`, `../papers-mcp/src/quoteMcp.ts`, `../holdings-mcp` feeds, and `../quote-mcp` clients to lock the exact JSON contracts across all three repos before coding.
2. Implement `readings-mcp` Stage 5 on branch `stage-5`, test, PR, merge, and deploy to `readings-mcp.localdomain`.
3. Roll out coordinated PRs in `holdings-mcp`, `quote-mcp`, `authoring-ops-mcp`, and `authoring-skills`, then verify an end-to-end quote save + Reader highlight + `holdings-mcp` `find_work` round-trip against the live `sibley1965political` reading on `readings-mcp.localdomain`.
