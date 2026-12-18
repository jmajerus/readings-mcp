# Public sites & archival permalinks

`readings-mcp` separates two distinct public surfaces by editorial and legal purpose:

1. **Personal library catalogue (`readings.majerus.us`)** — bibliographic details and chapter/section titles only (harmonized with `corpus.majerus.us`, `papers.majerus.us`, `quotes.majerus.us`, and `holdings.majerus.us`). Never serves reading text, snippets, or archived files. Off unless enabled (`READINGS_PUBLIC=catalogue`).
2. **Public-domain / open-license archival corroboration (`readings.linkcite.org`)** — dedicated exclusively to works explicitly opted in by the owner (`public_archive = 1`) with a recorded rights/license note (`rights_note`, e.g. `"Public domain (pre-1931)"`, `"U.S. Government work"`, `"CC BY 4.0"`). Its permanent URL contract is `https://readings.linkcite.org/readings/<uuid>/` (with `/readings/<uuid>/file.<ext>` for the archived original), decoupled from storage so it can live on Cloudflare Pages / R2 or a dedicated static mirror without ever breaking reference links placed by the authoring portal.

---

## What is public on `readings.majerus.us`

| Public | Never public on `readings.majerus.us` |
|---|---|
| Title, authors, item type, publication/venue, date/year, page range | Full text, passages, snippets, or PDF page images |
| Canonical source URL (`http:`/`https:` only) and `accessed_at` date | Archived original files (`files/`) or SHA-256 paths |
| Coverage (`full` / `excerpt`) and `excerpt_range` | Owner private `notes`, `label_pins`, `intake`, or `anchors` |
| Sanitized chapter/section outline titles (filename stubs filtered out) | `/admin`, `/api/*` (except `/api/public/citekeys`), `/mcp`, `/health` |
| Citekey, links to `holdings.majerus.us` and linked sibling sites | Any reading with `public_exclude = 1` or an excluded Zotero tag (`private`) |
| Opt-in `archive_url` link to `readings.linkcite.org` + `rights_note` | |

What is public is decided in one place: the snapshot builder ([`src/public/snapshot.ts`](../src/public/snapshot.ts)) copies only those fields into a separate SQLite file (`public.db`). The public catalogue server ([`src/public/site.ts`](../src/public/site.ts)) reads **only** `public.db` in read-only mode, so it cannot leak anything else.

## Pages & discovery endpoints

| Path | What it shows |
|---|---|
| `/` | Counts by type, search box, latest additions, and links to Holdings / sibling sites / public archive |
| `/readings[?q=&type=&coverage=&sort=&offset=]` | Searchable, filterable reading list (`q` matches title, authors, venue, citekey, and outline titles) |
| `/readings/<uuid>` | Bibliographic entry, chapter/section outline titles, optional link to `readings.linkcite.org`, and cross-site links (`301` redirect for merged `reading_aliases`) |
| `/site.json` | Site descriptor for cross-site linking (`version: 1`, `kind: "readings"`, `level: "catalogue"`, `citekeys: "/api/public/citekeys"`) |
| `/api/public/citekeys` | Maps `citekeys`, `zotero_keys` (`same` links), and `reading_keys` (`reading:<uuid>`) to `/readings/<uuid>` |

Pages carry strong ETags (answering `304 Not Modified`) and `cache-control: public, max-age=300`.

## Archival permalink contract (`readings.linkcite.org`)

When `READINGS_ARCHIVE_URL` is set (e.g. `https://readings.linkcite.org`) and a reading has:
- `public_archive = 1`
- `public_exclude = 0`
- a non-empty `rights_note`

`readings-mcp` exposes `archive_url: "https://readings.linkcite.org/readings/<uuid>/"` in:
- `GET /api/holdings/readings`
- `GET /api/csl` (also filling CSL `URL` when the reading has no original `url`)
- `cite_passage`
- the reading's entry on `readings.majerus.us`

## Configuration

Set in `.env` on the workstation, push with `npm run deploy -- --env`, and deploy with `npm run deploy`:

| Variable | Example | Purpose |
|---|---|---|
| `READINGS_PUBLIC` | `catalogue` | Turns the public catalogue on (default `none`) |
| `READINGS_PUBLIC_TITLE` | `Readings` | Site title (default `Readings`) |
| `READINGS_PUBLIC_URL` | `https://readings.majerus.us` | Canonical URL advertised in `/site.json` |
| `READINGS_PUBLIC_HOLDINGS` | `https://holdings.majerus.us` | Holdings site linked from each reading |
| `READINGS_SITE_LINKS` | `https://corpus.majerus.us,https://papers.majerus.us,https://quotes.majerus.us` | Sibling public sites for cross-linking |
| `READINGS_PUBLIC_DB` | `/var/lib/readings-mcp/public.db` | Snapshot SQLite path (defaults next to `READINGS_DB`) |
| `READINGS_PUBLIC_PORT` | `8001` | Dedicated public HTTP port (`off` disables listener) |
| `READINGS_EXCLUDE_TAGS` | `private` | Comma-separated Zotero tags omitted from the catalogue |
| `READINGS_ARCHIVE_URL` | `https://readings.linkcite.org` | Public-domain / open-license archive base URL (`off` by default) |

The snapshot rebuilds automatically at the end of every refresh, and on demand via `readings-mcp publish`. Point Cloudflare Zero Trust → Networks → Tunnels at `http://readings-mcp.localdomain:8001` for `readings.majerus.us` (with no Access application); port `8000` stays behind Cloudflare Access.
