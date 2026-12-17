import { createHash, randomBytes, randomUUID } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, extname, join } from "node:path";
import { type Coverage, type DB, type ReadingFormat, type SourceKind, type StoredAuthor, now, recordChange } from "./db.js";

/**
 * Canonical content-addressed file storage under READINGS_FILES:
 *   <filesDir>/<sha[0..1]>/<sha256>.<ext>
 * Originals are stored untouched so re-extraction on extractor upgrades never loses fidelity,
 * and identical files ingested from any path deduplicate by SHA-256.
 */

export const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

const EXT_FORMAT: Record<string, ReadingFormat> = {
  ".pdf": "pdf",
  ".html": "html",
  ".htm": "html",
  ".xhtml": "html",
  ".md": "md",
  ".markdown": "md",
  ".epub": "epub",
  ".docx": "docx",
};

export function detectFormat(filename: string | null | undefined, bytes?: Uint8Array): ReadingFormat | null {
  if (filename) {
    const ext = extname(filename).toLowerCase();
    if (ext in EXT_FORMAT) return EXT_FORMAT[ext];
  }
  if (bytes && bytes.length >= 5) {
    if (bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46 && bytes[4] === 0x2d) return "pdf";
    const head = Buffer.from(bytes.subarray(0, 512)).toString("utf8").trimStart().toLowerCase();
    if (head.startsWith("<!doctype html") || head.startsWith("<html") || head.includes("<body")) return "html";
  }
  return null;
}

export const relativeFilePath = (hash: string, format: ReadingFormat): string => `${hash.slice(0, 2)}/${hash}.${format}`;

export const absoluteFilePath = (filesDir: string, relPath: string): string => join(filesDir, relPath);

/** Writes bytes atomically to the content-addressed path if not already present. */
export function storeFile(filesDir: string, bytes: Uint8Array, format: ReadingFormat): { sha256: string; filePath: string; bytes: number } {
  const hash = sha256(bytes);
  const rel = relativeFilePath(hash, format);
  const abs = absoluteFilePath(filesDir, rel);
  if (!existsSync(abs)) {
    mkdirSync(join(filesDir, hash.slice(0, 2)), { recursive: true });
    const tmp = `${abs}.${randomBytes(6).toString("hex")}.tmp`;
    try {
      writeFileSync(tmp, bytes);
      renameSync(tmp, abs);
    } catch (error) {
      rmSync(tmp, { force: true });
      throw error;
    }
  }
  return { sha256: hash, filePath: rel, bytes: bytes.length };
}

/** Atomically places a pre-hashed file on disk into the content-addressed store without buffering it in RAM. */
export function storeFileFromPath(
  filesDir: string,
  sourcePath: string,
  hash: string,
  size: number,
  format: ReadingFormat,
): { sha256: string; filePath: string; bytes: number } {
  const rel = relativeFilePath(hash, format);
  const abs = absoluteFilePath(filesDir, rel);
  if (!existsSync(abs)) {
    mkdirSync(join(filesDir, hash.slice(0, 2)), { recursive: true });
    const tmp = `${abs}.${randomBytes(6).toString("hex")}.tmp`;
    try {
      copyFileSync(sourcePath, tmp);
      renameSync(tmp, abs);
    } catch (error) {
      rmSync(tmp, { force: true });
      throw error;
    }
  }
  return { sha256: hash, filePath: rel, bytes: size };
}

export function readStoredFile(filesDir: string, relPath: string): Uint8Array | null {
  const abs = absoluteFilePath(filesDir, relPath);
  if (!existsSync(abs)) return null;
  return new Uint8Array(readFileSync(abs));
}

export interface IngestInput {
  bytes: Uint8Array;
  format?: ReadingFormat;
  filename?: string | null;
  sourceKind: SourceKind;
  sourceRef?: string | null;
  itemType?: string;
  title?: string;
  authors?: StoredAuthor[];
  date?: string | null;
  year?: number | null;
  venue?: string | null;
  url?: string | null;
  accessedAt?: string | null;
  pagesRange?: string | null;
  notes?: string | null;
  coverage?: Coverage;
  excerptRange?: string | null;
  createdBy?: string | null;
}

export interface IngestResult {
  uuid: string;
  key: string;
  deduplicated: boolean;
  sha256: string;
  filePath: string;
  format: ReadingFormat;
  bytes: number;
}

const yearFromDate = (date: string | null | undefined): number | null => {
  const m = /\b(\d{4})\b/.exec(date ?? "");
  return m ? Number(m[1]) : null;
};

const defaultItemType = (format: ReadingFormat, coverage: Coverage): string => {
  if (coverage === "excerpt") return "bookSection";
  if (format === "html") return "webpage";
  return "document";
};

const titleFromFilename = (filename: string | null | undefined): string => {
  if (!filename) return "";
  return basename(filename, extname(filename)).replace(/[_]+/g, " ").replace(/\s+/g, " ").trim();
};

/**
 * Archives a pre-hashed file on disk into files/ without buffering the whole file in memory,
 * and creates (or deduplicates) a reading record in data.db.
 */
export function ingestFileFromPath(
  data: DB,
  filesDir: string,
  sourcePath: string,
  hash: string,
  size: number,
  input: Omit<IngestInput, "bytes"> & { format: ReadingFormat },
): IngestResult {
  const stored = storeFileFromPath(filesDir, sourcePath, hash, size, input.format);
  return upsertReadingRow(data, stored, input.format, input);
}

/**
 * Archives original bytes into files/ and creates (or deduplicates) a reading record in data.db.
 * Deduplication checks active readings with the same SHA-256 so the same file is never ingested twice.
 */
export function ingestFile(data: DB, filesDir: string, input: IngestInput): IngestResult {
  const format = input.format ?? detectFormat(input.filename, input.bytes);
  if (!format) throw new Error(`Unsupported or unrecognized reading format${input.filename ? ` (${input.filename})` : ""}. Supported: pdf, html, md, epub, docx.`);
  const stored = storeFile(filesDir, input.bytes, format);
  return upsertReadingRow(data, stored, format, input);
}

function upsertReadingRow(
  data: DB,
  stored: { sha256: string; filePath: string; bytes: number },
  format: ReadingFormat,
  input: Omit<IngestInput, "bytes">,
): IngestResult {
  const existing = data.prepare("SELECT uuid, file_path, format, bytes FROM readings WHERE sha256 = ? AND status = 'active' LIMIT 1")
    .get(stored.sha256) as { uuid: string; file_path: string; format: ReadingFormat; bytes: number } | undefined;
  if (existing) {
    return {
      uuid: existing.uuid,
      key: `reading:${existing.uuid}`,
      deduplicated: true,
      sha256: stored.sha256,
      filePath: existing.file_path,
      format: existing.format,
      bytes: existing.bytes,
    };
  }
  const uuid = randomUUID();
  const coverage: Coverage = input.coverage ?? "full";
  const title = input.title?.trim() || titleFromFilename(input.filename) || "(untitled)";
  const year = input.year ?? yearFromDate(input.date);
  const at = now();
  data.transaction(() => {
    data.prepare(`
      INSERT INTO readings (
        uuid, status, item_type, title, authors, date, year, venue, url, accessed_at, pages_range, notes,
        coverage, excerpt_range, format, sha256, file_path, original_filename, bytes,
        source_kind, source_ref, created_by, created_at, updated_at
      ) VALUES (
        @uuid, 'active', @item_type, @title, @authors, @date, @year, @venue, @url, @accessed_at, @pages_range, @notes,
        @coverage, @excerpt_range, @format, @sha256, @file_path, @original_filename, @bytes,
        @source_kind, @source_ref, @created_by, @at, @at
      )
    `).run({
      uuid,
      item_type: input.itemType ?? defaultItemType(format, coverage),
      title,
      authors: JSON.stringify(input.authors ?? []),
      date: input.date ?? null,
      year,
      venue: input.venue ?? null,
      url: input.url ?? null,
      accessed_at: input.accessedAt ?? null,
      pages_range: input.pagesRange ?? null,
      notes: input.notes ?? null,
      coverage,
      excerpt_range: input.excerptRange ?? null,
      format,
      sha256: stored.sha256,
      file_path: stored.filePath,
      original_filename: input.filename ?? null,
      bytes: stored.bytes,
      source_kind: input.sourceKind,
      source_ref: input.sourceRef ?? null,
      created_by: input.createdBy ?? null,
      at,
    });
    recordChange(data, {
      kind: "reading_ingested",
      source: input.sourceKind === "cli" ? "cli" : "agent",
      reading_uuid: uuid,
      title,
      detail: `${format} (${input.sourceKind}${input.sourceRef ? `: ${input.sourceRef}` : ""})`,
      actor: input.createdBy ?? null,
    });
  })();
  return {
    uuid,
    key: `reading:${uuid}`,
    deduplicated: false,
    sha256: stored.sha256,
    filePath: stored.filePath,
    format,
    bytes: stored.bytes,
  };
}
