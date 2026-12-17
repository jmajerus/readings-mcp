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
 *   READINGS_HOST, READINGS_PORT where serve listens (0.0.0.0:8000)
 *   READINGS_REFRESH_SECONDS     how often serve syncs and indexes (600; 0 for only at start)
 *   ACCESS_TEAM_DOMAIN           Cloudflare Access team, to verify tokens through the tunnel
 */

export interface PaperlessConfig {
  url: string;
  token: string;
  tag?: string;
  docType?: string;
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
  pandocPath: string;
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
  const paperlessUrl = value(env, "READINGS_PAPERLESS_URL");
  const paperlessToken = value(env, "READINGS_PAPERLESS_TOKEN");
  const zoteroMcp = value(env, "READINGS_ZOTERO_MCP_URL") ?? "http://zotero-mcp.localdomain:8000/mcp";
  const uploadDir = value(env, "READINGS_UPLOAD_DIR") ?? "/mnt/upload-reading";
  return {
    dbPath: value(env, "READINGS_DB") ?? "data/index.db",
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
    pandocPath: value(env, "READINGS_PANDOC_PATH") ?? "pandoc",
    host: value(env, "READINGS_HOST") ?? "0.0.0.0",
    port: Number(value(env, "READINGS_PORT") ?? 8000),
    refreshSeconds: Number(value(env, "READINGS_REFRESH_SECONDS") ?? 600),
  };
}
