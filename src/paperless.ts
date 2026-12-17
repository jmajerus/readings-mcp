import { getMeta, now, setMeta, type ReadingRow } from "./db.js";
import { parseAuthorName } from "./extract/types.js";
import { ingestFile } from "./files.js";
import { indexReadings } from "./indexer.js";
import type { Stores } from "./readings.js";

/**
 * Read-only Paperless-ngx REST API client for scan intake (Stage 4).
 *
 * Strictly filters by the configured tag (`READINGS_PAPERLESS_TAG`) and/or document type
 * (`READINGS_PAPERLESS_DOC_TYPE`), downloads the archived PDF/A (preserving the OCR text layer),
 * SHA-256 deduplicates into `files/`, creates `reading:<uuid>` with correspondent/date/title
 * metadata, flags new scans for metadata/excerpt review in `data.intake`, and tracks seen
 * documents in `index.paperless_docs` for idempotency. Never writes back to Paperless-ngx.
 */

export const MAX_PAPERLESS_BYTES = 200 * 1024 * 1024;
const API_TIMEOUT_MS = 30_000;
const DOWNLOAD_TIMEOUT_MS = 120_000;
const MAX_PAGES = 100;

export interface PaperlessPollSummary {
  configured: boolean;
  polled: number;
  ingested: number;
  deduplicated: number;
  skipped: number;
  errors: { paperless_id: number; title: string; error: string }[];
  error?: string;
}

export interface PaperlessStatus {
  configured: boolean;
  url: string | null;
  tag: string | null;
  doc_type: string | null;
  docs_total: number;
  linked: number;
  errors_count: number;
  error: string | null;
  last_poll: string | null;
}

interface PaperlessListResponse<T> {
  count?: number;
  next?: string | null;
  results?: T[];
}

interface PaperlessNamed {
  id: number;
  name: string;
}

interface PaperlessDocument {
  id: number;
  title?: string | null;
  correspondent?: number | null;
  document_type?: number | null;
  created?: string | null;
  created_date?: string | null;
  modified?: string | null;
  checksum?: string | null;
  archive_checksum?: string | null;
  archive_serial_number?: number | null;
  archived_file_name?: string | null;
  original_file_name?: string | null;
  tags?: number[];
}

/**
 * Resolves a Paperless pagination `next` URL strictly against the configured Paperless origin
 * (keeping only `pathname + search`) so an upstream proxy scheme/host mismatch works reliably
 * and the API token can never be forwarded to a third-party host.
 */
function resolveNextUrl(
  baseUrl: string,
  currentUrl: string,
  nextUrl: string,
  expectedPath: string,
  requiredParams?: Record<string, string>,
): string {
  const base = new URL(baseUrl);
  const parsed = new URL(nextUrl, currentUrl);
  if (parsed.pathname !== expectedPath) {
    throw new Error(`Paperless pagination redirected to unexpected path "${parsed.pathname}" (expected "${expectedPath}").`);
  }
  if (requiredParams) {
    for (const [k, v] of Object.entries(requiredParams)) {
      if (parsed.searchParams.get(k) !== v) {
        throw new Error(`Paperless pagination dropped or altered required filter "${k}=${v}" — refusing unfiltered page.`);
      }
    }
  }
  return `${base.origin}${parsed.pathname}${parsed.search}`;
}

async function fetchJson<T>(
  fetchFn: typeof fetch,
  url: string,
  token: string,
): Promise<T> {
  const res = await fetchFn(url, {
    method: "GET",
    headers: {
      authorization: `Token ${token}`,
      accept: "application/json",
    },
    redirect: "error",
    signal: AbortSignal.timeout(API_TIMEOUT_MS),
  });
  if (!res.ok) {
    const snippet = (await res.text().catch(() => "")).slice(0, 200);
    throw new Error(`Paperless HTTP ${res.status} on ${new URL(url).pathname}${snippet ? `: ${snippet}` : ""}`);
  }
  return (await res.json()) as T;
}

async function fetchAllPages<T>(
  fetchFn: typeof fetch,
  baseUrl: string,
  pathAndQuery: string,
  token: string,
  requiredParams?: Record<string, string>,
): Promise<T[]> {
  const out: T[] = [];
  const visited = new Set<string>();
  const initialUrl = `${baseUrl}${pathAndQuery}`;
  const expectedPath = new URL(initialUrl).pathname;
  let nextUrl: string | null = initialUrl;
  for (let page = 0; page < MAX_PAGES && nextUrl; page++) {
    if (visited.has(nextUrl)) {
      throw new Error(`Paperless pagination loop detected on ${pathAndQuery}`);
    }
    visited.add(nextUrl);
    const currentUrl: string = nextUrl;
    const data: PaperlessListResponse<T> = await fetchJson<PaperlessListResponse<T>>(fetchFn, currentUrl, token);
    if (Array.isArray(data.results)) out.push(...data.results);
    nextUrl = data.next ? resolveNextUrl(baseUrl, currentUrl, data.next, expectedPath, requiredParams) : null;
  }
  if (nextUrl) {
    if (visited.has(nextUrl)) {
      throw new Error(`Paperless pagination loop detected on ${pathAndQuery}`);
    }
    throw new Error(`Paperless pagination exceeded ${MAX_PAGES} pages on ${pathAndQuery}`);
  }
  return out;
}

async function downloadArchivedPdf(
  fetchFn: typeof fetch,
  baseUrl: string,
  docId: number,
  token: string,
): Promise<Buffer> {
  const url = `${baseUrl}/api/documents/${docId}/download/`;
  const res = await fetchFn(url, {
    method: "GET",
    headers: {
      authorization: `Token ${token}`,
      accept: "application/pdf, application/octet-stream;q=0.9",
    },
    redirect: "error",
    signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
  });
  if (!res.ok) {
    throw new Error(`Download HTTP ${res.status} for Paperless #${docId}`);
  }
  const lenHeader = Number(res.headers.get("content-length") ?? "0");
  if (lenHeader > MAX_PAPERLESS_BYTES) {
    throw new Error(`Paperless #${docId} exceeds ${Math.round(MAX_PAPERLESS_BYTES / 1024 / 1024)} MB limit`);
  }

  if (!res.body) {
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > MAX_PAPERLESS_BYTES) {
      throw new Error(`Paperless #${docId} exceeds ${Math.round(MAX_PAPERLESS_BYTES / 1024 / 1024)} MB limit`);
    }
    return buf;
  }

  const chunks: Buffer[] = [];
  let total = 0;
  const reader = res.body.getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = Buffer.from(value);
      total += chunk.length;
      if (total > MAX_PAPERLESS_BYTES) {
        await reader.cancel().catch(() => undefined);
        throw new Error(`Paperless #${docId} exceeds ${Math.round(MAX_PAPERLESS_BYTES / 1024 / 1024)} MB limit`);
      }
      chunks.push(chunk);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total);
}

function isPdfBytes(buf: Buffer): boolean {
  // Accept only an optional UTF-8 BOM and/or leading ASCII whitespace immediately before %PDF-.
  let i = 0;
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) i = 3;
  while (i < buf.length && i < 64 && (buf[i] === 0x20 || buf[i] === 0x09 || buf[i] === 0x0a || buf[i] === 0x0d)) {
    i += 1;
  }
  return buf.subarray(i, i + 5).toString("latin1") === "%PDF-";
}

function parseIsoDate(raw: string | null | undefined): { date: string | null; year: number | null } {
  if (!raw?.trim()) return { date: null, year: null };
  const m = /^(\d{4})(?:-(\d{2})(?:-(\d{2}))?)?/.exec(raw.trim());
  if (!m) return { date: null, year: null };
  const year = Number(m[1]);
  const date = m[3] ? `${m[1]}-${m[2]}-${m[3]}` : m[2] ? `${m[1]}-${m[2]}` : m[1];
  return { date, year: Number.isFinite(year) ? year : null };
}

function recordPaperlessIntake(
  s: Stores,
  docId: number,
  readingUuid: string,
  title: string,
  detail: Record<string, unknown>,
  status: "review" | "deduplicated",
  actor?: string | null,
): void {
  const ts = now();
  s.data.prepare(`
    INSERT INTO intake (ident, kind, input, status, reading_uuid, title, detail, updated_by, created_at, updated_at)
    VALUES (?, 'paperless', ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(ident) DO UPDATE SET
      reading_uuid = COALESCE(reading_uuid, excluded.reading_uuid),
      title = COALESCE(excluded.title, title),
      detail = excluded.detail,
      updated_at = excluded.updated_at
  `).run(
    `paperless:${docId}`,
    `paperless:${docId}`,
    status,
    readingUuid,
    title,
    JSON.stringify(detail),
    actor ?? "paperless-poll",
    ts,
    ts,
  );
}

/**
 * Polls Paperless-ngx for documents matching the configured tag and/or document type,
 * downloads archived PDF/As for any unseen documents, ingests them into `files/` + `data.db`,
 * and records their state in `index.paperless_docs`.
 */
export async function pollPaperless(
  s: Stores,
  options: { skipIndex?: boolean; actor?: string | null } = {},
): Promise<PaperlessPollSummary> {
  const cfg = s.config.paperless;
  if (!cfg) {
    s.index.prepare("DELETE FROM paperless_docs").run();
    setMeta(s.index, "paperless_error", null);
    return { configured: false, polled: 0, ingested: 0, deduplicated: 0, skipped: 0, errors: [] };
  }

  const fail = (error: string): PaperlessPollSummary => {
    setMeta(s.index, "paperless_error", error);
    return { configured: true, polled: 0, ingested: 0, deduplicated: 0, skipped: 0, errors: [], error };
  };

  if (!cfg.tag?.trim() && !cfg.docType?.trim()) {
    return fail("Configure READINGS_PAPERLESS_TAG or READINGS_PAPERLESS_DOC_TYPE; unfiltered Paperless polling is disabled.");
  }

  const fetchFn = s.fetchFn ?? fetch;
  const baseUrl = cfg.url.replace(/\/+$/, "");

  let tagMap: Map<number, string>;
  let docTypeMap: Map<number, string>;
  let corrMap: Map<number, string>;
  let requiredTagId: number | null = null;
  let requiredDocTypeId: number | null = null;
  let docs: PaperlessDocument[];

  try {
    const [tags, docTypes, correspondents] = await Promise.all([
      fetchAllPages<PaperlessNamed>(fetchFn, baseUrl, "/api/tags/?page_size=200", cfg.token),
      fetchAllPages<PaperlessNamed>(fetchFn, baseUrl, "/api/document_types/?page_size=200", cfg.token),
      fetchAllPages<PaperlessNamed>(fetchFn, baseUrl, "/api/correspondents/?page_size=200", cfg.token),
    ]);
    tagMap = new Map(tags.map((t) => [t.id, t.name]));
    docTypeMap = new Map(docTypes.map((d) => [d.id, d.name]));
    corrMap = new Map(correspondents.map((c) => [c.id, c.name]));

    const query = new URLSearchParams({ page_size: "100" });
    const requiredParams: Record<string, string> = {};
    if (cfg.tag?.trim()) {
      const target = cfg.tag.trim().toLowerCase();
      const match = tags.find((t) => t.name.trim().toLowerCase() === target);
      if (!match) {
        return fail(`Paperless tag "${cfg.tag}" not found — refusing to poll unfiltered documents.`);
      }
      requiredTagId = match.id;
      query.set("tags__id__all", String(match.id));
      requiredParams.tags__id__all = String(match.id);
    }
    if (cfg.docType?.trim()) {
      const target = cfg.docType.trim().toLowerCase();
      const match = docTypes.find((d) => d.name.trim().toLowerCase() === target);
      if (!match) {
        return fail(`Paperless document type "${cfg.docType}" not found — refusing to poll unfiltered documents.`);
      }
      requiredDocTypeId = match.id;
      query.set("document_type__id", String(match.id));
      requiredParams.document_type__id = String(match.id);
    }

    const rawDocs = await fetchAllPages<PaperlessDocument>(
      fetchFn,
      baseUrl,
      `/api/documents/?${query.toString()}`,
      cfg.token,
      requiredParams,
    );
    // Defense-in-depth: also enforce tag/doc-type filter client-side on every returned document.
    docs = rawDocs.filter((d) => {
      if (requiredTagId !== null && !(d.tags ?? []).includes(requiredTagId)) return false;
      if (requiredDocTypeId !== null && d.document_type !== requiredDocTypeId) return false;
      return true;
    });
  } catch (err) {
    return fail(err instanceof Error ? err.message : String(err));
  }

  setMeta(s.index, "paperless_error", null);

  const existingBySourceRef = new Map<string, Pick<ReadingRow, "uuid" | "status">>();
  for (const row of s.data
    .prepare("SELECT uuid, status, source_ref FROM readings WHERE source_kind = 'paperless' AND source_ref IS NOT NULL")
    .all() as { uuid: string; status: string; source_ref: string }[]) {
    existingBySourceRef.set(row.source_ref.toLowerCase(), { uuid: row.uuid, status: row.status as ReadingRow["status"] });
  }
  // Also include durable paperless:<id> associations recorded in data.intake (including SHA-deduplicated
  // scans linked to upload/CLI readings) so wiping index.db never re-downloads or resurrects archived scans.
  for (const row of s.data
    .prepare(
      `SELECT i.ident, r.uuid, r.status
       FROM intake i
       JOIN readings r ON r.uuid = i.reading_uuid
       WHERE i.kind = 'paperless' AND i.reading_uuid IS NOT NULL`,
    )
    .all() as { ident: string; uuid: string; status: string }[]) {
    const key = row.ident.toLowerCase();
    if (!existingBySourceRef.has(key)) {
      existingBySourceRef.set(key, { uuid: row.uuid, status: row.status as ReadingRow["status"] });
    }
  }

  const existingDocRows = new Map<number, { reading_uuid: string | null; checksum: string | null }>();
  for (const row of s.index.prepare("SELECT paperless_id, reading_uuid, checksum FROM paperless_docs").all() as {
    paperless_id: number;
    reading_uuid: string | null;
    checksum: string | null;
  }[]) {
    existingDocRows.set(row.paperless_id, { reading_uuid: row.reading_uuid, checksum: row.checksum });
  }

  const readingExists = s.data.prepare("SELECT uuid, status FROM readings WHERE uuid = ?");
  const upsertDoc = s.index.prepare(`
    INSERT INTO paperless_docs (
      paperless_id, title, correspondent, document_type, created, modified,
      checksum, archive_serial_number, tags, reading_uuid, error, checked_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(paperless_id) DO UPDATE SET
      title = excluded.title,
      correspondent = excluded.correspondent,
      document_type = excluded.document_type,
      created = excluded.created,
      modified = excluded.modified,
      checksum = excluded.checksum,
      archive_serial_number = excluded.archive_serial_number,
      tags = excluded.tags,
      reading_uuid = COALESCE(excluded.reading_uuid, paperless_docs.reading_uuid),
      error = excluded.error,
      checked_at = excluded.checked_at
  `);

  const ts = now();
  const seenIds = new Set<number>();
  const newUuids: string[] = [];
  const errors: { paperless_id: number; title: string; error: string }[] = [];
  let ingested = 0;
  let deduplicated = 0;
  let skipped = 0;

  for (const doc of docs) {
    seenIds.add(doc.id);
    const title = doc.title?.trim() || `Paperless #${doc.id}`;
    const correspondent = doc.correspondent != null ? (corrMap.get(doc.correspondent) ?? null) : null;
    const docType = doc.document_type != null ? (docTypeMap.get(doc.document_type) ?? null) : null;
    const tagNames = (doc.tags ?? []).map((id) => tagMap.get(id)).filter((n): n is string => Boolean(n));
    const checksum = doc.archive_checksum ?? doc.checksum ?? null;
    const createdRaw = doc.created_date ?? doc.created ?? null;
    const sourceRef = `paperless:${doc.id}`;

    // Idempotency: check canonical data.db first (survives index.db rebuilds and prevents
    // resurrecting archived Paperless scans), then check cached paperless_docs.reading_uuid.
    const fromData = existingBySourceRef.get(sourceRef);
    const cached = existingDocRows.get(doc.id);
    let knownUuid: string | null = fromData?.uuid ?? null;
    if (!knownUuid && cached?.reading_uuid) {
      const stillInData = readingExists.get(cached.reading_uuid) as { uuid: string; status: string } | undefined;
      if (stillInData) knownUuid = stillInData.uuid;
    }

    if (knownUuid) {
      upsertDoc.run(
        doc.id,
        title,
        correspondent,
        docType,
        createdRaw,
        doc.modified ?? null,
        checksum,
        doc.archive_serial_number ?? null,
        JSON.stringify(tagNames),
        knownUuid,
        null,
        ts,
      );
      skipped += 1;
      continue;
    }

    try {
      const pdfBytes = await downloadArchivedPdf(fetchFn, baseUrl, doc.id, cfg.token);
      if (!isPdfBytes(pdfBytes)) {
        throw new Error(`Paperless #${doc.id} did not return a PDF (archived PDF/A may still be processing).`);
      }

      const { date, year } = parseIsoDate(createdRaw);
      const parsedAuthor = correspondent ? parseAuthorName(correspondent) : null;
      const noteParts = [`Paperless #${doc.id}`];
      if (doc.archive_serial_number != null) noteParts.push(`ASN ${doc.archive_serial_number}`);
      if (docType) noteParts.push(`type: ${docType}`);

      const rawName = doc.archived_file_name || doc.original_file_name || `paperless-${doc.id}.pdf`;
      const filename = rawName.toLowerCase().endsWith(".pdf") ? rawName : `${rawName}.pdf`;

      const ing = ingestFile(s.data, s.config.filesDir, {
        bytes: pdfBytes,
        filename,
        format: "pdf",
        sourceKind: "paperless",
        sourceRef,
        title,
        authors: parsedAuthor ? [parsedAuthor] : [],
        date,
        year,
        itemType: "document",
        notes: noteParts.join(" · "),
        createdBy: options.actor ?? "paperless-poll",
      });

      upsertDoc.run(
        doc.id,
        title,
        correspondent,
        docType,
        createdRaw,
        doc.modified ?? null,
        checksum,
        doc.archive_serial_number ?? null,
        JSON.stringify(tagNames),
        ing.uuid,
        null,
        ts,
      );
      existingBySourceRef.set(sourceRef, { uuid: ing.uuid, status: "active" });

      const intakeDetail = {
        paperless_id: doc.id,
        correspondent,
        document_type: docType,
        tags: tagNames,
        archive_serial_number: doc.archive_serial_number ?? null,
      };
      if (ing.deduplicated) {
        recordPaperlessIntake(s, doc.id, ing.uuid, title, intakeDetail, "deduplicated", options.actor ?? "paperless-poll");
        deduplicated += 1;
      } else {
        recordPaperlessIntake(s, doc.id, ing.uuid, title, intakeDetail, "review", options.actor ?? "paperless-poll");
        ingested += 1;
        newUuids.push(ing.uuid);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      upsertDoc.run(
        doc.id,
        title,
        correspondent,
        docType,
        createdRaw,
        doc.modified ?? null,
        checksum,
        doc.archive_serial_number ?? null,
        JSON.stringify(tagNames),
        null,
        msg,
        ts,
      );
      errors.push({ paperless_id: doc.id, title, error: msg });
    }
  }

  // Remove docs that no longer match the Paperless filter from the poll cache (readings in data.db stay untouched)
  const delDoc = s.index.prepare("DELETE FROM paperless_docs WHERE paperless_id = ?");
  for (const id of existingDocRows.keys()) {
    if (!seenIds.has(id)) delDoc.run(id);
  }

  if (newUuids.length && !options.skipIndex) {
    await indexReadings(s.data, s.index, {
      filesDir: s.config.filesDir,
      pandocPath: s.config.pandocPath,
      uuids: newUuids,
    });
  }

  setMeta(s.index, "paperless_last_poll", now());
  return {
    configured: true,
    polled: docs.length,
    ingested,
    deduplicated,
    skipped,
    errors,
  };
}

export function paperlessStatus(s: Stores): PaperlessStatus {
  const cfg = s.config.paperless;
  if (!cfg) {
    return {
      configured: false,
      url: null,
      tag: null,
      doc_type: null,
      docs_total: 0,
      linked: 0,
      errors_count: 0,
      error: null,
      last_poll: null,
    };
  }
  const counts = s.index
    .prepare(
      `SELECT
         COUNT(*) AS total,
         SUM(CASE WHEN reading_uuid IS NOT NULL THEN 1 ELSE 0 END) AS linked,
         SUM(CASE WHEN error IS NOT NULL THEN 1 ELSE 0 END) AS errs
       FROM paperless_docs`,
    )
    .get() as { total: number; linked: number | null; errs: number | null };
  return {
    configured: true,
    url: cfg.url,
    tag: cfg.tag ?? null,
    doc_type: cfg.docType ?? null,
    docs_total: counts.total,
    linked: counts.linked ?? 0,
    errors_count: counts.errs ?? 0,
    error: getMeta(s.index, "paperless_error") ?? null,
    last_poll: getMeta(s.index, "paperless_last_poll") ?? null,
  };
}
