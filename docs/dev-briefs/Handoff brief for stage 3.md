```markdown
You are continuing work on `readings-mcp` in `/home/john/Workspace/readings-mcp` (GitHub: `jmajerus/readings-mcp`), a sibling MCP server in the Authoring Suite alongside `../papers-mcp`, `../corpus-mcp`, `../holdings-mcp`, `../quote-mcp`, and `zotero-mcp`.

Read `PLAN.md` first — it is the up-to-date architectural plan, two-DB schema spec, wire-contract reference, and 5-stage roadmap.

## Current State

- **Git branches & PRs:**
  - `main`: Stage 1 (core store, multi-format extractors, Zotero mirror, 9 MCP tools, LAN APIs, deploy scripts) + Stage 2 (SSRF-safe URL capture, `upload-reading` auto-ingest, Zotero filing + `zotero-mcp` state machine, `/admin/intake`, 3 MCP tools — PR #1 merged).
  - `stage-3` (currently checked out, clean, pushed at `50247e7`): Stage 3 (Admin UI tabs `/admin`, `/admin/readings`, `/admin/readings/<uuid>` metadata/Zotero/PDF-label editor, shared `@jmajerus/reader` at `/read` + `/pages`, `/admin/sync`, `/admin/changes`, `/admin/health`, `/admin/about`). Open PR: https://github.com/jmajerus/readings-mcp/pull/2 against `main`.
- **Verification:** `npm run typecheck && npm run build && npm test` all pass (5 test files, 12 tests).
- **Live LXC (`readings-mcp.localdomain`, port 8000):**
  - Provisioned on Debian 13 (Node `v22.24.0`, Pandoc `3.1.11.1`, `readings` system user, `/var/lib/readings-mcp/{files,backups,data.db,index.db}`, `/etc/readings-mcp/env`, `readings-mcp.service`, nightly `readings-backup.timer`).
  - Deploy via `npm run deploy` (`tools/deploy.mjs`, uses `authoring@readings-mcp.localdomain` and `AUTHORING_DEPLOY_PASSWORD` in `.env`, with health check and automatic rollback).
  - Currently running Stage 2; synced 1,172 Zotero items from `http://holdings-mcp.localdomain:8000/zotero/users/827407`. Needs redeploy once Stage 3 is ready/merged.

## Key Conventions & Owner Preferences (Do Not Re-Litigate)

1. **Two-DB split (`src/db.ts`):** `data.db` (`READINGS_DATA_DB`, backed up nightly) holds canonical `readings`, `reading_aliases`, `zotero_links`, `citekeys`, `citekey_reservations`, `label_pins`, `intake`, `anchors`, `anchor_changes`, `changes`. `index.db` (`READINGS_DB`, 100% rebuildable) holds `zotero_items`, `collections`, `files`, `pages`, `outline`, FTS5 `passages`, `upload_files`, `paperless_docs`, `refresh_runs`.
2. **Canonical file ownership (`src/files.ts`):** Originals stored untouched at `<filesDir>/<sha[0..1]>/<sha256>.<ext>` (SHA-256 deduplicated). Never pushed to Zotero WebDAV.
3. **Never write to Zotero directly:** `readings-mcp` holds no Zotero credentials. Filing uses `zotero-mcp` (`attach_mode: "none"`, inline `csl_json`, `Reading-ID: reading:<uuid>` in Extra, minted citekey via `@jmajerus/citekey` with `when: "added"`).
4. **Honest locators (`unpaginated-locators` invariant):** `label_source` is `pinned | pdf | inferred | zotero_pages | file | unpaginated`. Always gate printed labels through `labelToSend(label, label_source)` so `file` and `unpaginated` emit `page_label: null` and `end_page_label: null`. Reflowable formats (HTML/MD/EPUB/DOCX) use `page_kind: "location"` with 1-based `para_num` on body paragraphs.
5. **Admin POST check (`src/web/layout.ts`):** Uses `papers-mcp`'s 9-line `sameOrigin()` check (`Sec-Fetch-Site === "same-origin"`, else `Origin === Host`). Do **not** add intra-cluster HMAC/CSRF secrets or session cookies — this is a single-owner Proxmox LAN LXC behind Cloudflare Access.
6. **Multiple shelf-book excerpts:** Each excerpt is its own `reading:<uuid>` linked to the parent shelf `book` via `zotero_links(relation = 'excerpt_of')` with `coverage = 'excerpt'` and `excerpt_range`.
7. **Shared packages:** Uses `@jmajerus/pdf-text@1.3.0`, `@jmajerus/reader@1.2.0`, and `@jmajerus/citekey@1.1.0` from `corpus-mcp` GitHub release tarballs.
8. **LAN-only APIs:** All `/api/*` routes require `who.via === "lan"` (404 via Cloudflare Access).

## Next Steps

1. **Finish PR #2 (Stage 3):** Check if Copilot left review comments on https://github.com/jmajerus/readings-mcp/pull/2 (`gh api repos/jmajerus/readings-mcp/pulls/2/comments`), address valid findings, and once merged, run `npm run deploy` to deploy Stage 3 to `readings-mcp.localdomain`.
2. **Stage 4 — Paperless-ngx scan intake (`src/paperless.ts`):**
   - Ask the owner for the Paperless-ngx base URL, read-only API token, and tag or document-type filter (distinct from `papers-mcp`) before live testing/configuring `/etc/readings-mcp/env`.
   - Implement read-only REST polling of Paperless-ngx, download archived PDF/A (preserving OCR text layer), SHA-256 deduplicate into `files/`, track `paperless_docs`, integrate into `refresh.ts`, `intake_worklist`, and `/admin/intake` (including quick shelf-book excerpt workflow: `coverage = 'excerpt'`, `excerpt_range`, parent `book` link, and PDF label pinning).
3. **Stage 5 — Quote verification, anchors, Reader highlights & suite integration:**
   - Implement `src/anchors.ts` and `src/quoteMcp.ts` mirroring `../papers-mcp/src/anchors.ts` and `../papers-mcp/src/quoteMcp.ts`: `GET /api/readings/items` (ETag), `POST /api/verify`, `POST /api/anchors`, `DELETE /api/anchors/<quote_id>`, `GET /api/anchors/changes?since=N`, `reanchorAnchors()` on refresh & `pin_page_labels`, plus Reader highlights/save/adjust (`POST /admin/readings/<uuid>/quotes`, `/quotes/<id>`) and `/admin/quotes`.
   - Coordinate separate PRs in `../holdings-mcp`, `../quote-mcp`, `../authoring-ops-mcp`, and `../authoring-skills` per `PLAN.md` Stage 5.

Start by checking PR #2 status/comments and asking how I'd like to proceed.
```
