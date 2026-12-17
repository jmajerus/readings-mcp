import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";
import { now, type ReadingFormat, type StoredAuthor } from "./db.js";
import { extractHtml } from "./extract/html.js";
import { ingestFile } from "./files.js";
import { indexReadings } from "./indexer.js";
import { resolveReading, type Stores, ToolError } from "./readings.js";

/**
 * SSRF-safe web URL capture (`capture_url` MCP tool + `/admin/intake` form).
 * Validates scheme, blocks private/loopback/link-local/RFC1918/ULA IPs before every connect
 * (including every redirect hop), enforces 30s timeout and 25 MB response cap, archives raw
 * bytes untouched in `files/`, extracts Readability + OpenGraph/JSON-LD metadata, and indexes immediately.
 */

export const MAX_CAPTURE_BYTES = 25 * 1024 * 1024;
const MAX_REDIRECTS = 5;
const CAPTURE_TIMEOUT_MS = 30_000;
const USER_AGENT = "readings-mcp/0.1 (+https://readings-mcp.localdomain; personal archival reader)";

export type HostResolver = (hostname: string) => Promise<{ address: string }[]>;

const defaultResolver: HostResolver = (hostname) => dnsLookup(hostname, { all: true, verbatim: true });

/** True if an IPv4 or IPv6 literal is loopback, private, link-local, CGNAT, multicast, or unspecified. */
export function isPrivateIp(raw: string): boolean {
  const ip = raw.toLowerCase().replace(/^\[|\]$/g, "");
  const mapped = ip.startsWith("::ffff:") ? ip.slice(7) : null;
  if (mapped && isIP(mapped) === 4) return isPrivateIp(mapped);

  const family = isIP(ip);
  if (family === 4) {
    const [a, b] = ip.split(".").map(Number);
    if (a === 0) return true; // 0.0.0.0/8
    if (a === 10) return true; // 10.0.0.0/8
    if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
    if (a === 127) return true; // 127.0.0.0/8 loopback
    if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local / cloud metadata
    if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
    if (a === 192 && b === 0 && (ip.startsWith("192.0.0.") || ip.startsWith("192.0.2."))) return true;
    if (a === 192 && b === 168) return true; // 192.168.0.0/16
    if (a === 198 && (b === 18 || b === 19)) return true; // benchmark
    if (a >= 224) return true; // multicast / reserved
    return false;
  }
  if (family === 6) {
    if (ip === "::" || ip === "::1") return true;
    if (/^(fc|fd)[0-9a-f]{2}:/i.test(ip)) return true; // ULA fc00::/7
    if (/^fe[89ab][0-9a-f]:/i.test(ip)) return true; // link-local fe80::/10
    if (/^ff[0-9a-f]{2}:/i.test(ip)) return true; // multicast
    return false;
  }
  return true;
}

/** Validates that a URL is public http/https and resolves strictly to public IP addresses. */
export async function validatePublicUrl(rawUrl: string, resolver: HostResolver = defaultResolver): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new ToolError(`Invalid URL: ${rawUrl}`, "invalid_url");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new ToolError(`Only http:// and https:// URLs can be captured (got ${parsed.protocol}).`, "invalid_url");
  }
  if (parsed.username || parsed.password) {
    throw new ToolError("URLs with embedded credentials are not allowed.", "invalid_url");
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (!host || host === "localhost" || host.endsWith(".local") || host.endsWith(".localdomain") || host.endsWith(".internal")) {
    throw new ToolError(`Refusing to capture local/LAN host "${host}".`, "ssrf_blocked");
  }
  if (isIP(host)) {
    if (isPrivateIp(host)) throw new ToolError(`Refusing to capture private IP "${host}".`, "ssrf_blocked");
    return parsed;
  }
  let addrs: { address: string }[];
  try {
    addrs = await resolver(host);
  } catch (err) {
    throw new ToolError(`Could not resolve host "${host}": ${(err as Error).message}`, "dns_error");
  }
  if (!addrs.length) throw new ToolError(`Host "${host}" resolved to no addresses.`, "dns_error");
  for (const a of addrs) {
    if (isPrivateIp(a.address)) {
      throw new ToolError(`Refusing to capture "${host}": resolved to non-public address.`, "ssrf_blocked");
    }
  }
  return parsed;
}

export function normalizeUrl(raw: string): string {
  const u = new URL(raw.trim());
  u.hash = "";
  if ((u.protocol === "http:" && u.port === "80") || (u.protocol === "https:" && u.port === "443")) u.port = "";
  if (u.pathname.length > 1 && u.pathname.endsWith("/")) u.pathname = u.pathname.slice(0, -1);
  return u.toString();
}

function formatFromContentType(ct: string, url: URL): ReadingFormat | null {
  const mime = ct.split(";")[0].trim().toLowerCase();
  if (mime === "application/pdf") return "pdf";
  if (mime === "text/html" || mime === "application/xhtml+xml") return "html";
  if (mime === "text/markdown" || mime === "text/x-markdown" || mime === "text/plain") return "md";
  const p = url.pathname.toLowerCase();
  if (p.endsWith(".pdf")) return "pdf";
  if (p.endsWith(".md") || p.endsWith(".markdown")) return "md";
  if (p.endsWith(".html") || p.endsWith(".htm")) return "html";
  return null;
}

function filenameFromUrl(url: URL, format: ReadingFormat): string {
  const last = url.pathname.split("/").filter(Boolean).pop() ?? url.hostname;
  const clean = last.replace(/[^a-zA-Z0-9._-]+/g, "_").slice(0, 120) || "capture";
  return clean.toLowerCase().endsWith(`.${format}`) ? clean : `${clean}.${format}`;
}

async function readBoundedBytes(res: Response, maxBytes: number): Promise<Uint8Array> {
  const cl = Number(res.headers.get("content-length") ?? "0");
  if (cl > maxBytes) {
    throw new ToolError(`Response size (${Math.round(cl / 1024 / 1024)} MB) exceeds ${maxBytes / 1024 / 1024} MB capture limit.`, "too_large");
  }
  const reader = res.body?.getReader();
  if (!reader) return new Uint8Array(await res.arrayBuffer());
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new ToolError(`Response exceeded ${maxBytes / 1024 / 1024} MB capture limit.`, "too_large");
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

function recordUrlIntake(
  s: Stores,
  normUrl: string,
  status: "filed" | "review" | "failed",
  info: { readingUuid?: string | null; title?: string | null; detail?: unknown; actor?: string | null },
) {
  const ts = now();
  s.data.prepare(`
    INSERT INTO intake (ident, kind, input, status, reading_uuid, title, detail, updated_by, created_at, updated_at)
    VALUES (?, 'url', ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(ident) DO UPDATE SET
      status = excluded.status,
      reading_uuid = COALESCE(excluded.reading_uuid, reading_uuid),
      title = COALESCE(excluded.title, title),
      detail = excluded.detail,
      updated_by = excluded.updated_by,
      updated_at = excluded.updated_at
  `).run(
    `url:${normUrl}`,
    normUrl,
    status,
    info.readingUuid ?? null,
    info.title ?? null,
    info.detail === undefined ? null : JSON.stringify(info.detail),
    info.actor ?? null,
    ts,
    ts,
  );
}

export interface CaptureUrlParams {
  url: string;
  title?: string;
  authors?: StoredAuthor[];
  date?: string | null;
  venue?: string | null;
  item_type?: string;
  force?: boolean;
  actor?: string | null;
  resolver?: HostResolver;
}

export async function captureUrl(stores: Stores, params: CaptureUrlParams) {
  const fetchFn = stores.fetchFn ?? fetch;
  const resolver = params.resolver ?? defaultResolver;

  const initial = await validatePublicUrl(params.url, resolver);
  const normInitial = normalizeUrl(initial.toString());

  // Duplicate URL check (unless force: true to archive a fresh snapshot)
  if (!params.force) {
    const existing = stores.data.prepare(
      "SELECT uuid FROM readings WHERE status = 'active' AND (url = ? OR url = ? OR source_ref = ?) LIMIT 1",
    ).get(normInitial, initial.toString(), normInitial) as { uuid: string } | undefined;
    if (existing) {
      const resolved = resolveReading(stores, existing.uuid);
      return {
        deduplicated: true,
        reason: "url_exists",
        key: resolved.effective.key,
        uuid: resolved.reading.uuid,
        citekey: resolved.effective.citekey,
        citekey_source: resolved.effective.citekeySource,
        title: resolved.effective.title,
        authors: resolved.effective.authors,
        year: resolved.effective.year,
        date: resolved.effective.date,
        venue: resolved.effective.venue,
        url: resolved.effective.url,
        item_type: resolved.effective.itemType,
        format: resolved.reading.format,
        page_count: resolved.file?.page_count ?? null,
        page_kind: resolved.file?.page_kind ?? (resolved.reading.format === "pdf" ? "page" : "location"),
        label_source: resolved.file?.label_source ?? null,
        message: `Already captured as ${resolved.effective.key} ("${resolved.effective.title}"). Pass force: true to archive a new snapshot.`,
      };
    }
  }

  // Follow redirects manually so every hop is SSRF-checked
  let currentUrl = initial;
  let response: Response | null = null;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    try {
      response = await fetchFn(currentUrl.toString(), {
        method: "GET",
        redirect: "manual",
        headers: {
          "user-agent": USER_AGENT,
          accept: "text/html,application/xhtml+xml,text/markdown,application/pdf;q=0.9,*/*;q=0.5",
        },
        signal: AbortSignal.timeout(CAPTURE_TIMEOUT_MS),
      });
    } catch (err) {
      const msg = `Fetch failed for ${currentUrl}: ${(err as Error).message}`;
      recordUrlIntake(stores, normInitial, "failed", { detail: { error: msg }, actor: params.actor });
      throw new ToolError(msg, "fetch_failed");
    }

    if (response.status >= 300 && response.status < 400) {
      const loc = response.headers.get("location");
      if (!loc) break;
      if (hop === MAX_REDIRECTS) {
        const msg = `Too many redirects (>${MAX_REDIRECTS}) capturing ${params.url}.`;
        recordUrlIntake(stores, normInitial, "failed", { detail: { error: msg }, actor: params.actor });
        throw new ToolError(msg, "too_many_redirects");
      }
      const next = new URL(loc, currentUrl);
      currentUrl = await validatePublicUrl(next.toString(), resolver);
      continue;
    }
    break;
  }

  if (!response) throw new ToolError("No response received.", "fetch_failed");

  if (response.status === 401 || response.status === 403) {
    const msg = `HTTP ${response.status} from ${currentUrl.hostname} (likely paywalled or bot-gated). Save the page with SingleFile in your browser and upload it on /admin/intake.`;
    recordUrlIntake(stores, normInitial, "failed", { detail: { error: msg, status: response.status }, actor: params.actor });
    throw new ToolError(msg, "paywalled");
  }
  if (!response.ok) {
    const msg = `HTTP ${response.status} fetching ${currentUrl}`;
    recordUrlIntake(stores, normInitial, "failed", { detail: { error: msg, status: response.status }, actor: params.actor });
    throw new ToolError(msg, "http_error");
  }

  const contentType = response.headers.get("content-type") ?? "";
  const format = formatFromContentType(contentType, currentUrl);
  if (!format) {
    const msg = `Unsupported content-type "${contentType || "unknown"}" at ${currentUrl}. Supported: HTML, Markdown, PDF.`;
    recordUrlIntake(stores, normInitial, "failed", { detail: { error: msg, content_type: contentType }, actor: params.actor });
    throw new ToolError(msg, "unsupported_content_type");
  }

  const bytes = await readBoundedBytes(response, MAX_CAPTURE_BYTES);
  if (bytes.length === 0) {
    const msg = `Empty response body from ${currentUrl}.`;
    recordUrlIntake(stores, normInitial, "failed", { detail: { error: msg }, actor: params.actor });
    throw new ToolError(msg, "empty_response");
  }

  // For HTML, verify Readability extracted real readable text (not a JS shell / captcha wall)
  let preMeta: { title?: string; authors?: StoredAuthor[]; date?: string | null; year?: number | null; venue?: string | null; url?: string | null; itemType?: string } = {};
  if (format === "html") {
    const preview = extractHtml(bytes, currentUrl.toString());
    const textChars = preview.pages.reduce((sum, p) => sum + p.text.trim().length, 0);
    if (textChars < 80) {
      const msg = `Extracted only ${textChars} characters from ${currentUrl.hostname} (likely JS-rendered, paywalled, or blocked). Save the rendered page with SingleFile and drop it on /admin/intake.`;
      recordUrlIntake(stores, normInitial, "failed", { title: preview.metadata.title ?? null, detail: { error: msg, text_chars: textChars }, actor: params.actor });
      throw new ToolError(msg, "unreadable_page");
    }
    preMeta = preview.metadata;
  }

  const finalUrl = normalizeUrl(preMeta.url ?? currentUrl.toString());
  const today = new Date().toISOString().slice(0, 10);

  const ing = ingestFile(stores.data, stores.config.filesDir, {
    bytes,
    format,
    filename: filenameFromUrl(currentUrl, format),
    sourceKind: "url",
    sourceRef: finalUrl,
    title: params.title?.trim() || preMeta.title,
    authors: params.authors?.length ? params.authors : preMeta.authors,
    date: params.date ?? preMeta.date ?? null,
    year: preMeta.year ?? null,
    venue: params.venue ?? preMeta.venue ?? currentUrl.hostname.replace(/^www\./, ""),
    url: finalUrl,
    accessedAt: today,
    itemType: params.item_type ?? preMeta.itemType ?? (format === "html" ? "webpage" : "document"),
    createdBy: params.actor ?? "capture_url",
  });

  if (!ing.deduplicated) {
    await indexReadings(stores.data, stores.index, {
      filesDir: stores.config.filesDir,
      pandocPath: stores.config.pandocPath,
      uuids: [ing.uuid],
    });
  }

  const resolved = resolveReading(stores, ing.uuid);
  recordUrlIntake(stores, normInitial, "review", {
    readingUuid: resolved.reading.uuid,
    title: resolved.effective.title,
    detail: { url: finalUrl, format, deduplicated: ing.deduplicated },
    actor: params.actor,
  });

  return {
    deduplicated: ing.deduplicated,
    ...(ing.deduplicated ? { reason: "sha256_exists" } : {}),
    key: resolved.effective.key,
    uuid: resolved.reading.uuid,
    citekey: resolved.effective.citekey,
    citekey_source: resolved.effective.citekeySource,
    title: resolved.effective.title,
    authors: resolved.effective.authors,
    year: resolved.effective.year,
    date: resolved.effective.date,
    venue: resolved.effective.venue,
    url: resolved.effective.url,
    item_type: resolved.effective.itemType,
    format: resolved.reading.format,
    page_count: resolved.file?.page_count ?? null,
    page_kind: resolved.file?.page_kind ?? (resolved.reading.format === "pdf" ? "page" : "location"),
    label_source: resolved.file?.label_source ?? null,
  };
}
