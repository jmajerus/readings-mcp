---

### Handoff brief for `readings-mcp`

> We are designing and building **`readings-mcp`**, a new sibling MCP server in the Authoring Suite (alongside `corpus-mcp`, `papers-mcp`, `holdings-mcp`, `quote-mcp`, `terminology-mcp`, `zotero-mcp`, and `authoring-ops-mcp`).
>
> **Scope & dividing line**
> - `corpus-mcp` = full-length e-books (Calibre).
> - `papers-mcp` = scholarly papers published in known scholarly venues (Zotero + WebDAV).
> - `readings-mcp` = non-scholarly short digital content and excerpts: magazine/newspaper articles, essays, web pieces/newsletters, standalone book chapters, and scanned chapters/excerpts from print books on the shelves.
> - `quote-mcp` remains the sole quote store (covering books on the shelf as well as all digital full-text servers).
> - `holdings-mcp` remains the single front door across every work.
>
> **Agreed architectural decisions**
> 1. **Self-hosted file storage (keeps heavy content off Zotero / WebDAV).** `readings-mcp` owns its canonical `files/` store on its own LXC (`readings-mcp.localdomain`, port 8000) or mounted NAS dataset — never pushing heavy HTML snapshots or scanned PDFs to Zotero WebDAV.
> 2. **Two-DB split (mirroring `papers-mcp`):**
>    - `data.db` (backed up nightly): canonical reading records (`reading:<uuid>`), metadata/overrides, Zotero link / pinned citekey, `coverage` (`full` | `excerpt`) and `excerpt_range`, PDF `label_pins` (including `unpaginated: true`), intake queue, and `quote-mcp` anchors + numbered anchor-change log.
>    - `index.db` (100% rebuildable from `files/` + `data.db`): Zotero mirror slice (read from `holdings-mcp`'s LAN `/zotero` mirror), extracted pages/sections/paragraphs, outlines, and FTS5 passages.
> 3. **Optional-at-ingest Zotero filing (`corpus-mcp` identity model).** Every reading gets a stable UUID (`reading:<uuid>`) and is immediately searchable, readable, and quotable. Filing in Zotero is lightweight (bibliographic record only, no attachment, linked via `Reading-ID: <uuid>` in `Extra` or pinned citekey) and goes through `zotero-mcp` (`http://zotero-mcp.localdomain:8000/mcp`) with owner approval — `readings-mcp` never writes to Zotero directly and holds no Zotero credentials. Once filed, `holdings-mcp` folds `reading:<uuid>` into `zotero:<lib>/<key>` via `former_keys`.
> 4. **Shelf-book excerpts.** Support both standalone `bookSection` Zotero items and excerpts linked to a parent `book` item with `coverage: "excerpt"` + `excerpt_range` (e.g., `"chap. 4, pp. 82–115"`), so `holdings-mcp` can surface partial text alongside shelf quotes without implying the entire book is indexed.
> 5. **Multi-format extraction & locators:**
>    - **PDFs** (scans, magazine clips, excerpts, print-to-PDF): reuse `@jmajerus/pdf-text` (v1.3.0), `@jmajerus/reader` (v1.2.0), and `@jmajerus/citekey` (v1.1.0) from `corpus-mcp` releases, honoring the unified `label_source` enum (`pinned | pdf | inferred | zotero_pages | file | unpaginated`) from `quote-mcp/docs/dev-briefs/unpaginated-locators.md`.
>    - **HTML / SingleFile web snapshots, Markdown, EPUB, DOCX:** archive the original untouched in `files/`, extract clean logical sections/paragraphs (e.g., Readability + Pandoc) with `label_source: "unpaginated"` and heading/paragraph locators (`sec.`, `para.`).
> 6. **Three intake paths:**
>    - NAS upload folder (sibling to `upload-paper` / `upload-book`, e.g., `upload-reading`) + `/admin/intake` browser upload (PDF, SingleFile `.html`, Markdown, EPUB, DOCX; deduplicated by SHA-256).
>    - URL capture (`capture_url` + `/admin/intake` form: fetch, extract OpenGraph/JSON-LD/Readability metadata, save archived HTML + clean text; SingleFile drop handles paywalled/JS-heavy pages).
>    - Paperless-ngx scans (read-only REST API, pulling documents with a dedicated tag/type distinct from `papers-mcp`, copying the archived PDF/A into `files/`).
> 7. **Parallel MCP tools (same idioms as `corpus-mcp` and `papers-mcp`):**
>    - `authoring` portal (`core`): `search_readings`, `get_reading_outline`, `read_reading`, `cite_passage`.
>    - `authoring` portal (`reading`): `render_page` (PDFs only).
>    - `authoring-ext` portal: `pin_page_labels`, `pin_citekey` / link to Zotero item, `capture_url`, `intake_worklist`, `file_reading`, `refresh`, `status`.
> 8. **Stack & conventions:** TypeScript on Node 22, `better-sqlite3`, `@modelcontextprotocol/sdk`, `zod`, `jose`, `vitest`, `tsx`, `PolyForm-Noncommercial-1.0.0`, Streamable HTTP + stdio, `/health` + `/admin` (LAN / Cloudflare Access), never publishing copyrighted text publicly.
> 9. **Suite LAN contracts (inspect sibling repos `papers-mcp`, `corpus-mcp`, `holdings-mcp`, and `quote-mcp` for exact wire shapes):**
>    - `holdings-mcp`: `GET /api/holdings/readings` (ETag).
>    - `quote-mcp`: `GET /api/readings/items` (ETag), `POST /api/verify`, `POST /api/anchors`, `DELETE /api/anchors/<quote_id>`, `GET /api/anchors/changes?since=N` (all carrying `label_source`, `page_label`, `end_page_label`, `section`, `prefix`, `suffix`, `reading`, `sha256` — identical to `papers-mcp`'s `src/anchors.ts` contract, keyed by `reading_uuid` plus optional `zotero: { library, key }`).
>
> **First step:** Inspect `../papers-mcp` and `../corpus-mcp` for exact conventions, then draft `PLAN.md` (with stages 1–5, schema, wire contracts, and any open questions) for owner review before scaffolding code.

---

