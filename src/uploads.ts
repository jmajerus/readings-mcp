import { createHash, randomBytes } from "node:crypto";
import {
  copyFileSync,
  createWriteStream,
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
} from "node:fs";
import os from "node:os";
import { basename, dirname, extname, join, relative, resolve } from "node:path";
import type { Readable } from "node:stream";
import { getMeta, now, recordChange, setMeta, type ReadingFormat } from "./db.js";
import { detectFormat, ingestFile, ingestFileFromPath, sha256, storeFileFromPath } from "./files.js";
import { indexReadings } from "./indexer.js";
import { isOcrRunning } from "./ocr.js";
import { publishSnapshot } from "./public/snapshot.js";
import { type Stores, ToolError, resolveReading } from "./readings.js";

/**
 * Upload drop folder (`READINGS_UPLOAD_DIR`, e.g. /mnt/upload-reading) & browser drag-and-drop uploads.
 *
 * Confirmed decision #1 (PLAN.md): every new supported file (.pdf, .html/.htm, .md/.markdown, .epub, .docx)
 * is auto-ingested immediately into `files/` + `data.db` and indexed so it is searchable, readable, and
 * quotable right away, flagged in `intake` (`status = 'review'`) for quick metadata review on `/admin/intake`.
 * Clearing the drop folder stays the owner's — readings-mcp never deletes files from READINGS_UPLOAD_DIR.
 */

export const MAX_UPLOAD_BYTES = 200 * 1024 * 1024;
const SETTLE_MS = 60_000;

export interface UploadScanSummary {
  scanned: number;
  ingested: number;
  deduplicated: number;
  errors: { path: string; error: string }[];
  error?: string;
}

function walkSupported(root: string, out: string[] = [], depth = 0): string[] {
  if (depth > 4) return out;
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (entry.name.startsWith(".") || entry.name.startsWith("#")) continue;
    const full = join(root, entry.name);
    if (entry.isDirectory()) {
      walkSupported(full, out, depth + 1);
    } else if (entry.isFile() && detectFormat(entry.name) !== null) {
      out.push(full);
    }
  }
  return out;
}

function recordUploadIntake(
  s: Stores,
  sha: string,
  relPath: string,
  readingUuid: string,
  title: string,
  format: ReadingFormat,
  actor?: string | null,
): void {
  const ts = now();
  s.data.prepare(`
    INSERT INTO intake (ident, kind, input, status, reading_uuid, title, detail, updated_by, created_at, updated_at)
    VALUES (?, 'upload', ?, 'review', ?, ?, ?, ?, ?, ?)
    ON CONFLICT(ident) DO UPDATE SET
      reading_uuid = COALESCE(reading_uuid, excluded.reading_uuid),
      title = COALESCE(excluded.title, title),
      updated_at = excluded.updated_at
  `).run(
    `upload:${sha}`,
    relPath,
    readingUuid,
    title,
    JSON.stringify({ format, path: relPath }),
    actor ?? "upload-scan",
    ts,
    ts,
  );
}

/**
 * Scans `READINGS_UPLOAD_DIR`: hashes new or changed files, auto-ingests them into `files/` + `data.db`,
 * indexes newly ingested readings immediately, and updates `index.upload_files`.
 */
export async function scanUploads(
  s: Stores,
  options: { fresh?: string[]; skipSettle?: boolean; skipIndex?: boolean; actor?: string | null } = {},
): Promise<UploadScanSummary> {
  const root = s.config.uploadDir;
  if (!root) {
    s.index.prepare("DELETE FROM upload_files").run();
    setMeta(s.index, "uploads_error", null);
    return { scanned: 0, ingested: 0, deduplicated: 0, errors: [] };
  }

  const fail = (error: string): UploadScanSummary => {
    setMeta(s.index, "uploads_error", error);
    return { scanned: 0, ingested: 0, deduplicated: 0, errors: [], error };
  };

  if (!existsSync(root)) return fail(`${root} isn't mounted`);

  let paths: string[];
  try {
    paths = walkSupported(root);
  } catch (err) {
    return fail(`${root} can't be read: ${(err as Error).message}`);
  }
  setMeta(s.index, "uploads_error", null);

  const known = new Map(
    (s.index.prepare("SELECT path, size, mtime, sha256 FROM upload_files").all() as {
      path: string;
      size: number;
      mtime: number;
      sha256: string;
    }[]).map((r) => [r.path, r]),
  );

  const fresh = new Set(options.fresh ?? []);
  const seen = new Set<string>();
  const upsertScan = s.index.prepare(`
    INSERT OR REPLACE INTO upload_files (path, size, mtime, sha256, format, title, error, scanned_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const summary: UploadScanSummary = { scanned: 0, ingested: 0, deduplicated: 0, errors: [] };
  const newlyIngestedUuids: string[] = [];

  for (const full of paths) {
    const rel = relative(root, full);
    seen.add(rel);
    let st;
    try {
      st = statSync(full);
    } catch {
      continue;
    }
    const mtime = Math.floor(st.mtimeMs);
    const before = known.get(rel);
    if (before && before.size === st.size && before.mtime === mtime) continue;
    if (!options.skipSettle && !fresh.has(rel) && Date.now() - st.mtimeMs < SETTLE_MS) continue;

    let hash = "";
    let fmt: ReadingFormat | null = null;
    let title: string | null = null;
    let error: string | null = null;

    try {
      if (st.size > MAX_UPLOAD_BYTES) throw new Error(`larger than ${MAX_UPLOAD_BYTES / 1024 / 1024} MB`);
      if (st.size === 0) throw new Error("empty file");
      const bytes = new Uint8Array(readFileSync(full));
      hash = sha256(bytes);
      fmt = detectFormat(rel, bytes);
      if (!fmt) throw new Error("unsupported reading format");

      const ing = ingestFile(s.data, s.config.filesDir, {
        bytes,
        format: fmt,
        filename: basename(rel),
        sourceKind: "upload",
        sourceRef: rel,
        createdBy: options.actor ?? "upload-scan",
      });
      const row = s.data.prepare("SELECT title FROM readings WHERE uuid = ?").get(ing.uuid) as { title: string } | undefined;
      title = row?.title ?? basename(rel);
      if (ing.deduplicated) {
        summary.deduplicated += 1;
      } else {
        summary.ingested += 1;
        newlyIngestedUuids.push(ing.uuid);
        recordUploadIntake(s, hash, rel, ing.uuid, title, fmt, options.actor);
      }
    } catch (err) {
      error = (err as Error).message;
      if (!hash) hash = `unread:${rel}`;
      summary.errors.push({ path: rel, error });
    }

    upsertScan.run(rel, st.size, mtime, hash, fmt, title, error, now());
    summary.scanned += 1;
  }

  for (const oldPath of known.keys()) {
    if (!seen.has(oldPath)) s.index.prepare("DELETE FROM upload_files WHERE path = ?").run(oldPath);
  }

  if (newlyIngestedUuids.length && !options.skipIndex) {
    await indexReadings(s.data, s.index, {
      filesDir: s.config.filesDir,
      pandocPath: s.config.pandocPath,
      uuids: newlyIngestedUuids,
    });
    const getReading = s.data.prepare("SELECT sha256, title FROM readings WHERE uuid = ?");
    const updIntake = s.data.prepare("UPDATE intake SET title = ? WHERE ident = ?");
    const updScan = s.index.prepare("UPDATE upload_files SET title = ? WHERE sha256 = ?");
    for (const uuid of newlyIngestedUuids) {
      const r = getReading.get(uuid) as { sha256: string; title: string } | undefined;
      if (r) {
        updIntake.run(r.title, `upload:${r.sha256}`);
        updScan.run(r.title, r.sha256);
      }
    }
  }

  setMeta(s.index, "uploads_scanned_at", now());
  return summary;
}

/** Sanitizes a browser upload filename, preserving its supported extension. */
export function safeUploadFilename(raw: string): string {
  const base = basename(raw.replace(/\\/g, "/"))
    .replace(/[\u0000-\u001f\u007f/]/g, "")
    .replace(/^[.#\s]+/, "")
    .trim();
  const ext = extname(base).toLowerCase();
  const stem = base.slice(0, base.length - ext.length).slice(0, 150).trim() || "reading";
  return `${stem}${ext}`;
}

/**
 * Publishes a completed temporary file into `dir` under a unique non-colliding filename without
 * ever exposing partial bytes to `scanUploads`:
 * 1. Ensures the completed file lives at a hidden `.part` path inside `dir` (dot-files are
 *    ignored by `walkSupported`), copying first if `partPath` is on another directory/filesystem.
 * 2. Uses atomic kernel `linkSync(staged, dest)` + `unlinkSync(staged)` (retrying with ` (n)` on
 *    `EEXIST`), so the destination appears complete in one operation and never overwrites.
 * 3. Only on filesystems that disallow hard links (`EPERM`/`ENOTSUP`/`EOPNOTSUPP`), performs a
 *    synchronous check + atomic same-directory `renameSync(staged, dest)` so partial bytes are
 *    never visible and concurrent uploads in this process cannot interleave.
 */
function placeAtomicallyInDir(dir: string, partPath: string, filename: string): string {
  const ext = extname(filename);
  const stem = filename.slice(0, filename.length - ext.length);
  const sameDir = resolve(dirname(partPath)) === resolve(dir);
  let staged = partPath;
  let ownsStaged = false;

  if (!sameDir) {
    staged = join(dir, `.upload-${randomBytes(6).toString("hex")}.part`);
    copyFileSync(partPath, staged);
    ownsStaged = true;
  }

  try {
    let hardLinksSupported = true;
    for (let n = 1; n < 10_000; n++) {
      const target = n === 1 ? filename : `${stem} (${n})${ext}`;
      const dest = join(dir, target);
      if (hardLinksSupported) {
        try {
          linkSync(staged, dest);
          unlinkSync(staged);
          if (ownsStaged) rmSync(partPath, { force: true });
          return target;
        } catch (err) {
          const code = (err as NodeJS.ErrnoException).code;
          if (code === "EEXIST") continue;
          if (code === "EPERM" || code === "ENOTSUP" || code === "EOPNOTSUPP") {
            hardLinksSupported = false;
            // Fall through to synchronous same-dir atomic rename for this candidate
          } else {
            throw err;
          }
        }
      }
      // Fallback for mounts without hard links: `staged` is already complete in `dir`, and this
      // check+rename runs synchronously with no await in between.
      if (existsSync(dest)) continue;
      renameSync(staged, dest);
      if (ownsStaged) rmSync(partPath, { force: true });
      return target;
    }
    throw new ToolError(`Could not allocate a unique filename for "${filename}" in ${dir}.`, "filename_collision");
  } catch (err) {
    if (ownsStaged) rmSync(staged, { force: true });
    throw err;
  }
}

export interface SaveUploadResult {
  key: string;
  uuid: string;
  title: string;
  format: ReadingFormat;
  deduplicated: boolean;
  path: string | null;
  message: string;
}

async function finalizeUploadedFile(
  s: Stores,
  filename: string,
  tempPath: string,
  hash: string,
  size: number,
  head: Uint8Array,
  actor?: string | null,
): Promise<SaveUploadResult> {
  const format = detectFormat(filename, head);
  if (!format) {
    throw new ToolError(`Unsupported file type "${filename}". Accepted: .pdf, .html, .htm, .md, .epub, .docx.`, "unsupported_format");
  }

  let dropPath: string | null = null;
  const root = s.config.uploadDir;
  let ingestSourcePath = tempPath;

  if (root && existsSync(root)) {
    dropPath = placeAtomicallyInDir(root, tempPath, filename);
    ingestSourcePath = join(root, dropPath);
  }

  const ing = ingestFileFromPath(s.data, s.config.filesDir, ingestSourcePath, hash, size, {
    format,
    filename,
    sourceKind: "upload",
    sourceRef: dropPath ?? `browser:${filename}`,
    createdBy: actor ?? "admin",
  });

  if (!ing.deduplicated) {
    await indexReadings(s.data, s.index, {
      filesDir: s.config.filesDir,
      pandocPath: s.config.pandocPath,
      uuids: [ing.uuid],
    });
  }

  const row = s.data.prepare("SELECT title FROM readings WHERE uuid = ?").get(ing.uuid) as { title: string };
  if (!ing.deduplicated) {
    recordUploadIntake(s, ing.sha256, dropPath ?? `browser:${filename}`, ing.uuid, row.title, format, actor ?? "admin");
  }
  if (dropPath && root) {
    const st = statSync(join(root, dropPath));
    s.index.prepare(`
      INSERT OR REPLACE INTO upload_files (path, size, mtime, sha256, format, title, error, scanned_at)
      VALUES (?, ?, ?, ?, ?, ?, NULL, ?)
    `).run(dropPath, st.size, Math.floor(st.mtimeMs), ing.sha256, format, row.title, now());
  }

  return {
    key: ing.key,
    uuid: ing.uuid,
    title: row.title,
    format,
    deduplicated: ing.deduplicated,
    path: dropPath,
    message: ing.deduplicated
      ? `Already in readings-mcp as ${ing.key} ("${row.title}").`
      : `Ingested and indexed "${row.title}" (${ing.key}).`,
  };
}

function stagingDir(s: Stores): string {
  if (s.config.uploadDir && existsSync(s.config.uploadDir)) return s.config.uploadDir;
  mkdirSync(s.config.filesDir, { recursive: true });
  return existsSync(s.config.filesDir) ? s.config.filesDir : os.tmpdir();
}

/** Browser upload from an in-memory buffer (e.g. multipart form submit). */
export async function saveUploadBytes(
  s: Stores,
  rawName: string,
  bytes: Uint8Array,
  actor?: string | null,
): Promise<SaveUploadResult> {
  if (bytes.length === 0) throw new ToolError("Uploaded file is empty.", "empty_upload");
  if (bytes.length > MAX_UPLOAD_BYTES) {
    throw new ToolError(`File exceeds ${MAX_UPLOAD_BYTES / 1024 / 1024} MB limit.`, "too_large");
  }
  const filename = safeUploadFilename(rawName);
  const part = join(stagingDir(s), `.upload-${randomBytes(6).toString("hex")}.part`);
  try {
    await new Promise<void>((resolve, reject) => {
      const ws = createWriteStream(part, { flags: "wx" });
      ws.on("error", reject);
      ws.on("finish", resolve);
      ws.end(bytes);
    });
    const hash = sha256(bytes);
    return await finalizeUploadedFile(s, filename, part, hash, bytes.length, bytes.subarray(0, 512), actor);
  } finally {
    rmSync(part, { force: true });
  }
}

/**
 * Streams an HTTP upload body directly to a bounded temporary `.part` file on disk while hashing
 * incrementally (O(1) RAM regardless of file size, up to 200 MB) and ingests without buffering.
 */
export async function saveUploadStream(
  s: Stores,
  rawName: string,
  stream: Readable,
  actor?: string | null,
): Promise<SaveUploadResult> {
  const filename = safeUploadFilename(rawName);
  const part = join(stagingDir(s), `.upload-${randomBytes(6).toString("hex")}.part`);
  const hash = createHash("sha256");
  const headChunks: Buffer[] = [];
  let headBytes = 0;
  let total = 0;

  try {
    await new Promise<void>((resolve, reject) => {
      const ws = createWriteStream(part, { flags: "wx" });
      let failed = false;
      const fail = (err: Error) => {
        if (failed) return;
        failed = true;
        stream.destroy();
        ws.destroy();
        reject(err);
      };
      ws.on("error", fail);
      ws.on("finish", () => { if (!failed) resolve(); });
      stream.on("error", fail);
      stream.on("data", (rawChunk: Buffer | Uint8Array) => {
        if (failed) return;
        const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
        total += chunk.length;
        if (total > MAX_UPLOAD_BYTES) {
          fail(new ToolError(`File exceeds ${MAX_UPLOAD_BYTES / 1024 / 1024} MB limit.`, "too_large"));
          return;
        }
        if (headBytes < 512) {
          const take = chunk.subarray(0, 512 - headBytes);
          headChunks.push(take);
          headBytes += take.length;
        }
        hash.update(chunk);
        if (!ws.write(chunk)) {
          stream.pause();
          ws.once("drain", () => stream.resume());
        }
      });
      stream.on("end", () => {
        if (!failed) ws.end();
      });
    });

    if (total === 0) throw new ToolError("Uploaded file is empty.", "empty_upload");
    const head = new Uint8Array(Buffer.concat(headChunks, headBytes));
    return await finalizeUploadedFile(s, filename, part, hash.digest("hex"), total, head, actor);
  } finally {
    rmSync(part, { force: true });
  }
}

export interface ReplaceFileResult {
  uuid: string;
  format: ReadingFormat;
  old_sha256: string;
  sha256: string;
  bytes: number;
  changed: boolean;
  anchors_reanchored: number;
  anchors_orphaned: number;
  public_error?: string;
}

const replacingUuids = new Set<string>();

/**
 * Replaces an existing active reading's stored file in place (keeping the same UUID, metadata,
 * Zotero links, citekey, and permalink), immediately re-indexes it (re-anchoring any quotes),
 * and refreshes the public snapshot. Original bytes remain untouched in content-addressed storage.
 */
export async function replaceReadingFileStream(
  s: Stores,
  ref: string,
  rawName: string,
  stream: Readable,
  actor?: string | null,
): Promise<ReplaceFileResult> {
  const resolved = resolveReading(s, ref);
  const r = resolved.reading;
  const uuidKey = r.uuid.toLowerCase();
  if (r.status !== "active") {
    stream.destroy();
    throw new ToolError("Only active readings can have their file replaced.", "not_active");
  }
  if (isOcrRunning(r.uuid)) {
    stream.destroy();
    throw new ToolError("Cannot replace file while OCR is currently running for this reading; wait for it to finish first.", "ocr_in_flight");
  }
  if (replacingUuids.has(uuidKey)) {
    stream.destroy();
    throw new ToolError("A file replacement is already in progress for this reading; wait for it to finish first.", "replace_in_flight");
  }
  replacingUuids.add(uuidKey);

  const filename = safeUploadFilename(rawName);
  const part = join(stagingDir(s), `.replace-${randomBytes(6).toString("hex")}.part`);
  const hash = createHash("sha256");
  const headChunks: Buffer[] = [];
  let headBytes = 0;
  let total = 0;

  try {
    await new Promise<void>((resolveWrite, rejectWrite) => {
      const ws = createWriteStream(part, { flags: "wx" });
      let failed = false;
      const fail = (err: Error) => {
        if (failed) return;
        failed = true;
        stream.destroy();
        ws.destroy();
        rejectWrite(err);
      };
      ws.on("error", fail);
      ws.on("finish", () => { if (!failed) resolveWrite(); });
      stream.on("error", fail);
      stream.on("data", (rawChunk: Buffer | Uint8Array) => {
        if (failed) return;
        const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
        total += chunk.length;
        if (total > MAX_UPLOAD_BYTES) {
          fail(new ToolError(`File exceeds ${MAX_UPLOAD_BYTES / 1024 / 1024} MB limit.`, "too_large"));
          return;
        }
        if (headBytes < 512) {
          const take = chunk.subarray(0, 512 - headBytes);
          headChunks.push(take);
          headBytes += take.length;
        }
        hash.update(chunk);
        if (!ws.write(chunk)) {
          stream.pause();
          ws.once("drain", () => stream.resume());
        }
      });
      stream.on("end", () => {
        if (!failed) ws.end();
      });
    });

    if (total === 0) throw new ToolError("Uploaded file is empty.", "empty_upload");
    const head = new Uint8Array(Buffer.concat(headChunks, headBytes));
    const fmt = detectFormat(filename, head);
    if (!fmt) {
      throw new ToolError(`Unsupported file type (${extname(filename) || "unknown"}). Accepted: PDF, HTML, Markdown, EPUB, DOCX.`, "unsupported_format");
    }

    const newSha = hash.digest("hex");
    if (isOcrRunning(r.uuid)) {
      throw new ToolError("Cannot replace file while OCR is currently running for this reading.", "ocr_in_flight");
    }

    const oldSha = r.sha256;
    const oldFormat = r.format;
    const preCheck = s.data.prepare("SELECT status, sha256 FROM readings WHERE uuid = ?").get(r.uuid) as
      | { status: string; sha256: string }
      | undefined;
    if (!preCheck || preCheck.status !== "active") {
      throw new ToolError("Reading was archived while the replacement file was uploading.", "not_active");
    }
    if (preCheck.sha256 !== oldSha) {
      throw new ToolError("Reading file changed while the replacement file was uploading; retry with the current reading.", "concurrent_change");
    }

    const stored = storeFileFromPath(s.config.filesDir, part, newSha, total, fmt);
    const changed = newSha !== oldSha || fmt !== oldFormat;

    s.data.transaction(() => {
      const cur = s.data.prepare("SELECT status, sha256, title FROM readings WHERE uuid = ?").get(r.uuid) as
        | { status: string; sha256: string; title: string }
        | undefined;
      if (!cur || cur.status !== "active") {
        throw new ToolError("Reading was archived while the replacement file was uploading.", "not_active");
      }
      if (cur.sha256 !== oldSha) {
        throw new ToolError("Reading file changed while the replacement file was uploading; retry with the current reading.", "concurrent_change");
      }
      const ts = now();
      s.data
        .prepare("UPDATE readings SET format = ?, sha256 = ?, file_path = ?, original_filename = ?, bytes = ?, updated_at = ? WHERE uuid = ?")
        .run(fmt, newSha, stored.filePath, filename, total, ts, r.uuid);
      if (fmt !== "pdf") {
        s.data.prepare("DELETE FROM label_pins WHERE reading_uuid = ?").run(r.uuid);
      }
      recordChange(s.data, {
        kind: "reading_replaced",
        source: "admin",
        reading_uuid: r.uuid,
        title: cur.title,
        detail: `old_sha=${oldSha.slice(0, 12)}, new_sha=${newSha.slice(0, 12)}, format=${oldFormat}->${fmt}, file=${filename}`,
        actor: actor ?? null,
      });
    })();

    const idx = await indexReadings(s.data, s.index, {
      filesDir: s.config.filesDir,
      pandocPath: s.config.pandocPath,
      force: true,
      uuids: [r.uuid],
    });
    if (idx.errors.length > 0) {
      throw new ToolError(`Replaced file, but indexing failed: ${idx.errors[0].message}`, "index_failed");
    }

    let publicError: string | undefined;
    if (s.config.public) {
      try {
        await publishSnapshot(s, s.config.public);
      } catch (err) {
        publicError = err instanceof Error ? err.message : String(err);
      }
    }

    return {
      uuid: r.uuid,
      format: fmt,
      old_sha256: oldSha,
      sha256: newSha,
      bytes: total,
      changed,
      anchors_reanchored: idx.anchors.reanchored,
      anchors_orphaned: idx.anchors.orphaned,
      ...(publicError ? { public_error: publicError } : {}),
    };
  } finally {
    replacingUuids.delete(uuidKey);
    rmSync(part, { force: true });
  }
}

export function uploadFolderStatus(s: Stores) {
  const rows = s.index.prepare("SELECT path, size, format, title, sha256, error, scanned_at FROM upload_files ORDER BY path").all() as {
    path: string;
    size: number;
    format: string | null;
    title: string | null;
    sha256: string;
    error: string | null;
    scanned_at: string;
  }[];
  return {
    folder: s.config.uploadDir ?? "off",
    scanned_at: getMeta(s.index, "uploads_scanned_at") ?? null,
    error: getMeta(s.index, "uploads_error") ?? null,
    files: rows,
  };
}
