import { lookup as dnsLookup } from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import { isIP } from "node:net";
import { now, type ReadingFormat, type StoredAuthor } from "./db.js";
import { extractHtml } from "./extract/html.js";
import { ingestFile } from "./files.js";
import { indexReadings } from "./indexer.js";
import { resolveReading, type Stores, ToolError } from "./readings.js";

/**
 * SSRF-safe web URL capture (`capture_url` MCP tool + `/admin/intake` form).
 * Validates scheme, blocks private/loopback/link-local/RFC1918/ULA IPs (including all IPv6
 * IPv4-mapped/hex/NAT64/6to4 encodings), pins every HTTP/HTTPS connection to the exact
 * validated IP address (preventing DNS-rebinding TOCTOU) across every redirect hop, enforces
 * 30s timeout and 25 MB response cap, archives raw bytes untouched in `files/`, extracts
 * Readability + OpenGraph/JSON-LD metadata, and indexes immediately.
 */

export const MAX_CAPTURE_BYTES = 25 * 1024 * 1024;
const MAX_REDIRECTS = 5;
const CAPTURE_TIMEOUT_MS = 30_000;
const USER_AGENT = "readings-mcp/0.1 (+https://readings-mcp.localdomain; personal archival reader)";

export interface ResolvedAddress {
  address: string;
  family?: number;
}

export type HostResolver = (hostname: string) => Promise<ResolvedAddress[]>;

const defaultResolver: HostResolver = (hostname) => dnsLookup(hostname, { all: true, verbatim: true });

function isPrivateIpv4Octets(a: number, b: number, c: number, _d: number): boolean {
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true; // 192.0.0.0/24, 192.0.2.0/24
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 benchmark
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24 TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24 TEST-NET-3
  if (a >= 224) return true; // multicast / reserved
  return false;
}

/** Expands any valid IPv6 string (including `::` and embedded dotted IPv4) into 8 16-bit groups. */
function parseIpv6Groups(raw: string): number[] | null {
  const noZone = raw.split("%")[0].toLowerCase();
  // Replace trailing dotted IPv4 (e.g. ::ffff:127.0.0.1) with two hex groups
  const normalized = noZone.replace(/(\d+)\.(\d+)\.(\d+)\.(\d+)$/, (_m, a, b, c, d) => {
    const hi = ((Number(a) & 0xff) << 8) | (Number(b) & 0xff);
    const lo = ((Number(c) & 0xff) << 8) | (Number(d) & 0xff);
    return `${hi.toString(16)}:${lo.toString(16)}`;
  });

  const halves = normalized.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":").map((g) => Number.parseInt(g, 16)) : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":").map((g) => Number.parseInt(g, 16)) : [];
  if ([...left, ...right].some((n) => Number.isNaN(n) || n < 0 || n > 0xffff)) return null;

  if (halves.length === 1) return left.length === 8 ? left : null;
  const missing = 8 - left.length - right.length;
  if (missing < 1) return null;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

function isPrivateIpv4FromGroups(hi: number, lo: number): boolean {
  return isPrivateIpv4Octets((hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff);
}

/** True if an IPv4 or IPv6 literal is loopback, private, link-local, CGNAT, multicast, or unspecified. */
export function isPrivateIp(raw: string): boolean {
  const ip = raw.trim().toLowerCase().replace(/^\[|\]$/g, "");
  const clean = ip.split("%")[0];
  const family = isIP(clean);

  if (family === 4) {
    const [a, b, c, d] = clean.split(".").map(Number);
    return isPrivateIpv4Octets(a, b, c, d);
  }
  if (family === 6) {
    const g = parseIpv6Groups(clean);
    if (!g) return true;
    const allZeroPrefix6 = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0;
    // Unspecified (::) and loopback (::1)
    if (allZeroPrefix6 && g[6] === 0 && (g[7] === 0 || g[7] === 1)) return true;
    // Deprecated IPv4-compatible (::a.b.c.d)
    if (allZeroPrefix6) return isPrivateIpv4FromGroups(g[6], g[7]);
    // IPv4-mapped (::ffff:0:0/96) — handles BOTH ::ffff:127.0.0.1 AND ::ffff:7f00:1!
    if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0xffff) {
      return isPrivateIpv4FromGroups(g[6], g[7]);
    }
    // IPv4-translated (::ffff:0:0:0/96)
    if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0xffff && g[5] === 0) {
      return isPrivateIpv4FromGroups(g[6], g[7]);
    }
    // NAT64 well-known prefix (64:ff9b::/96) & local-use (64:ff9b:1::/48)
    if (g[0] === 0x0064 && g[1] === 0xff9b && ((g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) || g[2] === 1)) {
      return isPrivateIpv4FromGroups(g[6], g[7]);
    }
    // 6to4 (2002::/16) embeds IPv4 in groups 1..2
    if (g[0] === 0x2002) return isPrivateIpv4FromGroups(g[1], g[2]);
    // Teredo (2001:0000::/32)
    if (g[0] === 0x2001 && g[1] === 0x0000) return true;
    // Discard-Only (100::/64)
    if (g[0] === 0x0100 && g[1] === 0 && g[2] === 0 && g[3] === 0) return true;
    // Documentation (2001:db8::/32)
    if (g[0] === 0x2001 && g[1] === 0x0db8) return true;
    // ULA (fc00::/7)
    if ((g[0] & 0xfe00) === 0xfc00) return true;
    // Link-local (fe80::/10)
    if ((g[0] & 0xffc0) === 0xfe80) return true;
    // Site-local deprecated (fec0::/10)
    if ((g[0] & 0xffc0) === 0xfec0) return true;
    // Multicast (ff00::/8)
    if ((g[0] & 0xff00) === 0xff00) return true;
    return false;
  }
  return true;
}

export interface ValidatedTarget {
  url: URL;
  address: string;
  family: 4 | 6;
}

/** Validates that a URL is public http/https and returns the parsed URL + pinned public IP to connect to. */
export async function validatePublicUrl(rawUrl: string, resolver: HostResolver = defaultResolver): Promise<ValidatedTarget> {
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
  const literalFamily = isIP(host);
  if (literalFamily === 4 || literalFamily === 6) {
    if (isPrivateIp(host)) throw new ToolError(`Refusing to capture private IP "${host}".`, "ssrf_blocked");
    return { url: parsed, address: host, family: literalFamily };
  }
  let addrs: ResolvedAddress[];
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
  const first = addrs[0];
  const family = (isIP(first.address) === 6 ? 6 : 4) as 4 | 6;
  return { url: parsed, address: first.address, family };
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

interface HttpHopResponse {
  status: number;
  headers: Headers;
  bytes: Uint8Array;
}

/**
 * Connects strictly to the already-validated `target.address` via Node's http/https client
 * (preserving Host header & TLS SNI) so a DNS rebinding attack between validation and connect
 * cannot redirect the socket to a private IP. Enforces `CAPTURE_TIMEOUT_MS` and `MAX_CAPTURE_BYTES`.
 */
export function fetchPinnedTarget(target: ValidatedTarget, maxBytes = MAX_CAPTURE_BYTES, timeoutMs = CAPTURE_TIMEOUT_MS): Promise<HttpHopResponse> {
  return new Promise((resolve, reject) => {
    const isHttps = target.url.protocol === "https:";
    const mod = isHttps ? https : http;
    const pinnedLookup: http.ClientRequestArgs["lookup"] = (_hostname, options, cb) => {
      if (typeof options === "object" && options?.all) {
        (cb as (err: NodeJS.ErrnoException | null, addresses: { address: string; family: number }[]) => void)(
          null,
          [{ address: target.address, family: target.family }],
        );
      } else {
        (cb as (err: NodeJS.ErrnoException | null, address: string, family: number) => void)(
          null,
          target.address,
          target.family,
        );
      }
    };

    const req = mod.request(
      {
        protocol: target.url.protocol,
        hostname: target.url.hostname.replace(/^\[|\]$/g, ""),
        port: target.url.port || (isHttps ? 443 : 80),
        path: `${target.url.pathname}${target.url.search}`,
        method: "GET",
        lookup: pinnedLookup,
        timeout: timeoutMs,
        headers: {
          "user-agent": USER_AGENT,
          accept: "text/html,application/xhtml+xml,text/markdown,application/pdf;q=0.9,*/*;q=0.5",
        },
        ...(isHttps && !isIP(target.url.hostname.replace(/^\[|\]$/g, "")) ? { servername: target.url.hostname } : {}),
      },
      (res) => {
        const headers = new Headers();
        for (const [k, v] of Object.entries(res.headers)) {
          if (Array.isArray(v)) {
            for (const item of v) headers.append(k, item);
          } else if (v !== undefined) {
            headers.set(k, v);
          }
        }
        const status = res.statusCode ?? 0;
        // Redirects don't need their body buffered
        if (status >= 300 && status < 400) {
          res.resume();
          resolve({ status, headers, bytes: new Uint8Array(0) });
          return;
        }
        const cl = Number(headers.get("content-length") ?? "0");
        if (cl > maxBytes) {
          res.destroy();
          reject(new ToolError(`Response size (${Math.round(cl / 1024 / 1024)} MB) exceeds ${maxBytes / 1024 / 1024} MB capture limit.`, "too_large"));
          return;
        }
        const chunks: Buffer[] = [];
        let total = 0;
        res.on("data", (chunk: Buffer) => {
          total += chunk.length;
          if (total > maxBytes) {
            res.destroy();
            reject(new ToolError(`Response exceeded ${maxBytes / 1024 / 1024} MB capture limit.`, "too_large"));
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", () => {
          resolve({ status, headers, bytes: new Uint8Array(Buffer.concat(chunks, total)) });
        });
        res.on("error", reject);
      },
    );

    req.on("timeout", () => {
      req.destroy(new Error(`Timed out after ${timeoutMs}ms`));
    });
    req.on("error", reject);
    req.end();
  });
}

async function fetchViaInjected(fetchFn: typeof fetch, target: ValidatedTarget): Promise<HttpHopResponse> {
  const res = await fetchFn(target.url.toString(), {
    method: "GET",
    redirect: "manual",
    headers: {
      "user-agent": USER_AGENT,
      accept: "text/html,application/xhtml+xml,text/markdown,application/pdf;q=0.9,*/*;q=0.5",
    },
    signal: AbortSignal.timeout(CAPTURE_TIMEOUT_MS),
  });
  if (res.status >= 300 && res.status < 400) {
    return { status: res.status, headers: res.headers, bytes: new Uint8Array(0) };
  }
  const cl = Number(res.headers.get("content-length") ?? "0");
  if (cl > MAX_CAPTURE_BYTES) {
    throw new ToolError(`Response size (${Math.round(cl / 1024 / 1024)} MB) exceeds ${MAX_CAPTURE_BYTES / 1024 / 1024} MB capture limit.`, "too_large");
  }
  const reader = res.body?.getReader();
  if (!reader) return { status: res.status, headers: res.headers, bytes: new Uint8Array(await res.arrayBuffer()) };
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_CAPTURE_BYTES) {
      await reader.cancel().catch(() => {});
      throw new ToolError(`Response exceeded ${MAX_CAPTURE_BYTES / 1024 / 1024} MB capture limit.`, "too_large");
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    bytes.set(c, off);
    off += c.byteLength;
  }
  return { status: res.status, headers: res.headers, bytes };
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
  const resolver = params.resolver ?? defaultResolver;

  const initial = await validatePublicUrl(params.url, resolver);
  const normInitial = normalizeUrl(initial.url.toString());

  if (!params.force) {
    const existing = stores.data.prepare(
      "SELECT uuid FROM readings WHERE status = 'active' AND (url = ? OR url = ? OR source_ref = ?) LIMIT 1",
    ).get(normInitial, initial.url.toString(), normInitial) as { uuid: string } | undefined;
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

  let current = initial;
  let response: HttpHopResponse | null = null;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    try {
      response = stores.fetchFn ? await fetchViaInjected(stores.fetchFn, current) : await fetchPinnedTarget(current);
    } catch (err) {
      if (err instanceof ToolError) {
        recordUrlIntake(stores, normInitial, "failed", { detail: { error: err.message }, actor: params.actor });
        throw err;
      }
      const msg = `Fetch failed for ${current.url}: ${(err as Error).message}`;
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
      const next = new URL(loc, current.url);
      current = await validatePublicUrl(next.toString(), resolver);
      continue;
    }
    break;
  }

  if (!response) throw new ToolError("No response received.", "fetch_failed");

  if (response.status === 401 || response.status === 403) {
    const msg = `HTTP ${response.status} from ${current.url.hostname} (likely paywalled or bot-gated). Save the page with SingleFile in your browser and upload it on /admin/intake.`;
    recordUrlIntake(stores, normInitial, "failed", { detail: { error: msg, status: response.status }, actor: params.actor });
    throw new ToolError(msg, "paywalled");
  }
  if (response.status < 200 || response.status >= 300) {
    const msg = `HTTP ${response.status} fetching ${current.url}`;
    recordUrlIntake(stores, normInitial, "failed", { detail: { error: msg, status: response.status }, actor: params.actor });
    throw new ToolError(msg, "http_error");
  }

  const contentType = response.headers.get("content-type") ?? "";
  const format = formatFromContentType(contentType, current.url);
  if (!format) {
    const msg = `Unsupported content-type "${contentType || "unknown"}" at ${current.url}. Supported: HTML, Markdown, PDF.`;
    recordUrlIntake(stores, normInitial, "failed", { detail: { error: msg, content_type: contentType }, actor: params.actor });
    throw new ToolError(msg, "unsupported_content_type");
  }

  const bytes = response.bytes;
  if (bytes.length === 0) {
    const msg = `Empty response body from ${current.url}.`;
    recordUrlIntake(stores, normInitial, "failed", { detail: { error: msg }, actor: params.actor });
    throw new ToolError(msg, "empty_response");
  }

  let preMeta: { title?: string; authors?: StoredAuthor[]; date?: string | null; year?: number | null; venue?: string | null; url?: string | null; itemType?: string } = {};
  if (format === "html") {
    const preview = extractHtml(bytes, current.url.toString());
    const textChars = preview.pages.reduce((sum, p) => sum + p.text.trim().length, 0);
    if (textChars < 80) {
      const msg = `Extracted only ${textChars} characters from ${current.url.hostname} (likely JS-rendered, paywalled, or blocked). Save the rendered page with SingleFile and drop it on /admin/intake.`;
      recordUrlIntake(stores, normInitial, "failed", { title: preview.metadata.title ?? null, detail: { error: msg, text_chars: textChars }, actor: params.actor });
      throw new ToolError(msg, "unreadable_page");
    }
    preMeta = preview.metadata;
  }

  const finalUrl = normalizeUrl(preMeta.url ?? current.url.toString());
  const today = new Date().toISOString().slice(0, 10);

  // Also deduplicate if the redirect/canonical finalUrl already exists as an active reading
  if (!params.force && finalUrl !== normInitial) {
    const existingFinal = stores.data.prepare(
      "SELECT uuid FROM readings WHERE status = 'active' AND (url = ? OR source_ref = ?) LIMIT 1",
    ).get(finalUrl, finalUrl) as { uuid: string } | undefined;
    if (existingFinal) {
      const resolved = resolveReading(stores, existingFinal.uuid);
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

  // Keep `normInitial` in source_ref and canonical `finalUrl` in url so re-capturing either
  // the original redirecting URL or the canonical URL deduplicates cleanly.
  const ing = ingestFile(stores.data, stores.config.filesDir, {
    bytes,
    format,
    filename: filenameFromUrl(current.url, format),
    sourceKind: "url",
    sourceRef: normInitial,
    title: params.title?.trim() || preMeta.title,
    authors: params.authors?.length ? params.authors : preMeta.authors,
    date: params.date ?? preMeta.date ?? null,
    year: preMeta.year ?? null,
    venue: params.venue ?? preMeta.venue ?? current.url.hostname.replace(/^www\./, ""),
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
