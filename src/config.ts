import { dirname, join } from "node:path";

/**
 * Settings, from the environment (on the server, /etc/readings-mcp/env; in development, .env).
 *
 *   READINGS_DB                  the rebuildable index (data/index.db)
 *   READINGS_DATA_DB             primary store, backed up nightly (data/data.db)
 *   READINGS_FILES               canonical archived original files (data/files)
 *   READINGS_ZOTERO_API          Zotero Web API base: holdings-mcp's LAN mirror by default, or
 *                                https://api.zotero.org with READINGS_ZOTERO_API_KEY
 *   READINGS_ZOTERO_LIBRARY      users/<id> (users/827407)
 *   READINGS_ZOTERO_API_KEY      only for zotero.org
 *   READINGS_HOLDINGS_URL        holdings-mcp, for CSL JSON & mirror refresh (http://holdings-mcp.localdomain:8000; off)
 *   READINGS_QUOTE_MCP_URL       quote-mcp, for Reader highlights & saves (http://quote-mcp.localdomain:8000; off)
 *   READINGS_ZOTERO_MCP_URL      zotero-mcp's LAN MCP endpoint for filing (http://zotero-mcp.localdomain:8000/mcp; off)
 *   READINGS_UPLOAD_DIR          the upload-reading drop folder (/mnt/upload-reading; off)
 *   READINGS_STAGING_COLLECTION  where filed readings go in Zotero (Readings MCP/Staging)
 *   READINGS_PAPERLESS_URL       Paperless-ngx base URL (off)
 *   READINGS_PAPERLESS_TOKEN     Paperless-ngx read-only API token
 *   READINGS_PAPERLESS_TAG       Paperless-ngx tag filter (reading)
 *   READINGS_PAPERLESS_DOC_TYPE  optional Paperless-ngx document type filter
 *   READINGS_PANDOC_PATH         Pandoc >= 3.1 binary for DOCX/EPUB extraction (pandoc)
 *   READINGS_OCR_PATH            ocrmypdf binary for on-demand in-place PDF OCR (ocrmypdf; off)
 *   READINGS_OCR_LANG            Tesseract language(s) passed to ocrmypdf -l (eng)
 *   READINGS_GEMINI_API_KEY      Google Gemini API key for case-by-case Vision OCR (or GEMINI_API_KEY; off)
 *   READINGS_GEMINI_MODEL        default Gemini model for Vision OCR (gemini-2.5-flash)
 *   READINGS_GEMINI_BASE_URL     optional Gemini API base URL override (https://generativelanguage.googleapis.com/v1beta)
 *   READINGS_HOST, READINGS_PORT where serve listens (0.0.0.0:8000)
 *   READINGS_REFRESH_SECONDS     how often serve syncs and indexes (600; 0 for only at start)
 *   READINGS_PUBLIC              public catalogue level: none (default) | catalogue
 *   READINGS_PUBLIC_TITLE        public catalogue site title (Readings)
 *   READINGS_PUBLIC_URL          public catalogue canonical URL (e.g. https://readings.majerus.us)
 *   READINGS_PUBLIC_HOLDINGS     public holdings site URL linked from entries (e.g. https://holdings.majerus.us)
 *   READINGS_SITE_LINKS          comma-separated sibling public site URLs for cross-linking
 *   READINGS_PUBLIC_DB           snapshot SQLite path for the public catalogue (<dir of READINGS_DB>/public.db)
 *   READINGS_PUBLIC_PORT         public catalogue listener port (8001; off disables listener)
 *   READINGS_EXCLUDE_TAGS        comma-separated Zotero tags excluded from public catalogue (private)
 *   READINGS_ARCHIVE_URL         public-domain archival corroboration base URL (e.g. https://readings.linkcite.org; off)
 *   ACCESS_TEAM_DOMAIN           Cloudflare Access team, to verify tokens through the tunnel
 */

export interface PaperlessConfig {
  url: string;
  token: string;
  tag?: string;
  docType?: string;
}

export interface PublicConfig {
  level: "catalogue";
  title: string;
  url: string;
  holdings: string | null;
  links: string[];
  file: string;
  port: number | null;
  excludeTags: string[];
}

export interface GeminiConfig {
  apiKey: string;
  model: string;
  baseUrl: string;
}

export interface Config {
  dbPath: string;
  dataDbPath: string;
  filesDir: string;
  zotero: { apiBase: string; library: string; apiKey?: string };
  holdingsUrl: string | null;
  quoteMcpUrl: string | null;
  zoteroMcpUrl: string | null;
  uploadDir: string | null;
  stagingCollection: string;
  paperless: PaperlessConfig | null;
  public: PublicConfig | null;
  archiveUrl: string | null;
  pandocPath: string;
  ocrPath: string | null;
  ocrLang: string;
  gemini: GeminiConfig | null;
  host: string;
  port: number;
  refreshSeconds: number;
}

const value = (env: NodeJS.ProcessEnv, name: string): string | undefined => env[name]?.trim() || undefined;
const offable = (raw: string | undefined, fallback: string): string | null => {
  const v = raw ?? fallback;
  return v.toLowerCase() === "off" ? null : v.replace(/\/+$/, "");
};

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const dbPath = value(env, "READINGS_DB") ?? "data/index.db";
  const paperlessUrl = value(env, "READINGS_PAPERLESS_URL");
  const paperlessToken = value(env, "READINGS_PAPERLESS_TOKEN");
  const zoteroMcp = value(env, "READINGS_ZOTERO_MCP_URL") ?? "http://zotero-mcp.localdomain:8000/mcp";
  const uploadDir = value(env, "READINGS_UPLOAD_DIR") ?? "/mnt/upload-reading";
  const publicLevel = (value(env, "READINGS_PUBLIC") ?? "none").toLowerCase();
  const publicPortRaw = value(env, "READINGS_PUBLIC_PORT") ?? "8001";
  const publicPort = publicPortRaw.toLowerCase() === "off" ? null : Number(publicPortRaw);
  const archiveUrlRaw = value(env, "READINGS_ARCHIVE_URL");
  const archiveUrl = archiveUrlRaw && archiveUrlRaw.toLowerCase() !== "off" ? archiveUrlRaw.replace(/\/+$/, "") : null;
  const csv = (raw: string | undefined, fallback: string[]): string[] =>
    raw === undefined ? fallback : raw.split(",").map((s) => s.trim()).filter(Boolean);

  return {
    dbPath,
    dataDbPath: value(env, "READINGS_DATA_DB") ?? "data/data.db",
    filesDir: value(env, "READINGS_FILES") ?? "data/files",
    zotero: {
      apiBase: (value(env, "READINGS_ZOTERO_API") ?? "http://holdings-mcp.localdomain:8000/zotero").replace(/\/+$/, ""),
      library: value(env, "READINGS_ZOTERO_LIBRARY") ?? "users/827407",
      apiKey: value(env, "READINGS_ZOTERO_API_KEY"),
    },
    holdingsUrl: offable(value(env, "READINGS_HOLDINGS_URL"), "http://holdings-mcp.localdomain:8000"),
    quoteMcpUrl: offable(value(env, "READINGS_QUOTE_MCP_URL"), "http://quote-mcp.localdomain:8000"),
    zoteroMcpUrl: zoteroMcp.toLowerCase() === "off" ? null : zoteroMcp,
    uploadDir: uploadDir.toLowerCase() === "off" ? null : uploadDir,
    stagingCollection: value(env, "READINGS_STAGING_COLLECTION") ?? "Readings MCP/Staging",
    paperless: paperlessUrl && paperlessUrl.toLowerCase() !== "off" && paperlessToken
      ? {
          url: paperlessUrl.replace(/\/+$/, ""),
          token: paperlessToken,
          tag: value(env, "READINGS_PAPERLESS_TAG") ?? (value(env, "READINGS_PAPERLESS_DOC_TYPE") ? undefined : "reading"),
          docType: value(env, "READINGS_PAPERLESS_DOC_TYPE"),
        }
      : null,
    public: publicLevel === "catalogue"
      ? {
          level: "catalogue",
          title: value(env, "READINGS_PUBLIC_TITLE") ?? "Readings",
          url: (value(env, "READINGS_PUBLIC_URL") ?? "").replace(/\/+$/, ""),
          holdings: value(env, "READINGS_PUBLIC_HOLDINGS")?.replace(/\/+$/, "") || null,
          links: csv(value(env, "READINGS_SITE_LINKS"), []).map((u) => u.replace(/\/+$/, "")),
          file: value(env, "READINGS_PUBLIC_DB") ?? (dbPath === ":memory:" ? ":memory:" : join(dirname(dbPath), "public.db")),
          port: publicPort !== null && Number.isInteger(publicPort) && publicPort > 0 ? publicPort : null,
          excludeTags: csv(value(env, "READINGS_EXCLUDE_TAGS"), ["private"]),
        }
      : null,
    archiveUrl,
    pandocPath: value(env, "READINGS_PANDOC_PATH") ?? "pandoc",
    ocrPath: (() => {
      const raw = value(env, "READINGS_OCR_PATH") ?? "ocrmypdf";
      return raw.toLowerCase() === "off" ? null : raw;
    })(),
    ocrLang: value(env, "READINGS_OCR_LANG") ?? "eng",
    gemini: (() => {
      const apiKey = value(env, "READINGS_GEMINI_API_KEY") ?? value(env, "GEMINI_API_KEY");
      if (!apiKey || apiKey.toLowerCase() === "off") return null;
      return {
        apiKey,
        model: value(env, "READINGS_GEMINI_MODEL") ?? "gemini-2.5-flash",
        baseUrl: (value(env, "READINGS_GEMINI_BASE_URL") ?? "https://generativelanguage.googleapis.com/v1beta").replace(/\/+$/, ""),
      };
    })(),
    host: value(env, "READINGS_HOST") ?? "0.0.0.0",
    port: Number(value(env, "READINGS_PORT") ?? 8000),
    refreshSeconds: Number(value(env, "READINGS_REFRESH_SECONDS") ?? 600),
  };
}

/**
 * Canonical archival corroboration URL on `readings.linkcite.org` (or configured `READINGS_ARCHIVE_URL`)
 * when a reading is explicitly opted into the public-domain / openly licensed archive with a rights note.
 */
export function archiveUrlFor(
  archiveBase: string | null | undefined,
  r: { uuid: string; public_archive?: number | null; public_exclude?: number | null; rights_note?: string | null },
): string | null {
  if (!archiveBase || !r.public_archive || r.public_exclude || !r.rights_note?.trim()) return null;
  return `${archiveBase.replace(/\/+$/, "")}/readings/${encodeURIComponent(r.uuid)}/`;
}
