import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { now, recordChange } from "./db.js";
import { absoluteFilePath, storeFileFromPath } from "./files.js";
import { indexReadings } from "./indexer.js";
import { publishSnapshot } from "./public/snapshot.js";
import { type Stores, ToolError, resolveReading } from "./readings.js";

/**
 * In-place local PDF OCR via `ocrmypdf`, triggered on demand from the Admin UI for scanned
 * image-only PDFs (`files.status = 'no_text'`).
 *
 * Replaces `readings.sha256` / `file_path` / `bytes` in place so the reading keeps the same
 * UUID, metadata, Zotero links, citekey, and public permalink, while leaving the original
 * content-addressed file untouched on disk. Jobs execute one at a time in the background so
 * web requests never hit gateway timeouts and concurrent clicks cannot exhaust LXC memory.
 */

export interface OcrJobState {
  uuid: string;
  engine: "ocrmypdf" | "gemini";
  model?: string;
  status: "running" | "done" | "error";
  started_at: string;
  finished_at?: string;
  actor: string;
  progress?: string;
  message?: string;
  public_error?: string;
  error?: string;
}

const OCR_TIMEOUT_MS = 10 * 60 * 1000;
const MAX_STDERR_BYTES = 4096;
const MAX_TRACKED_JOBS = 100;
const VALID_LANG = /^[a-z0-9][a-z0-9_+.-]*$/i;

const availabilityCache = new Map<string, boolean>();
const activeOps = new Map<string, string>();
const jobs = new Map<string, OcrJobState>();
const jobPromises = new Map<string, Promise<OcrJobState>>();
let ocrQueue: Promise<void> = Promise.resolve();

/** Returns the label of an in-flight exclusive operation (OCR, replacement, clear) for this reading, if any. */
export function activeReadingOp(uuid: string): string | null {
  return activeOps.get(uuid.toLowerCase()) ?? (jobs.get(uuid.toLowerCase())?.status === "running" ? "OCR" : null);
}

/**
 * Synchronously acquires an exclusive per-reading operation lock covering OCR, Vision OCR,
 * file replacement, and transcription clearing so none of those paths (nor archiving) can
 * mutate `data.db` or `index.db` concurrently for the same reading.
 */
export function acquireReadingOp(uuid: string, label: string, busyCode = "op_in_flight"): () => void {
  const key = uuid.toLowerCase();
  const existing = activeReadingOp(key);
  if (existing) {
    throw new ToolError(`Cannot start ${label} while ${existing} is currently in progress for this reading; wait for it to finish first.`, busyCode);
  }
  activeOps.set(key, label);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (activeOps.get(key) === label) activeOps.delete(key);
  };
}

/** Probes whether the configured `ocrmypdf` binary is executable (cached per path). */
export function isOcrAvailable(ocrPath: string | null | undefined): boolean {
  if (!ocrPath) return false;
  const cached = availabilityCache.get(ocrPath);
  if (cached !== undefined) return cached;
  let ok = false;
  try {
    execFileSync(ocrPath, ["--version"], { stdio: "ignore", timeout: 3000 });
    ok = true;
  } catch {
    ok = false;
  }
  availabilityCache.set(ocrPath, ok);
  return ok;
}

export function resetOcrStateForTests(): void {
  availabilityCache.clear();
  activeOps.clear();
  jobs.clear();
  jobPromises.clear();
  ocrQueue = Promise.resolve();
}

export function getOcrJob(uuid: string): OcrJobState | null {
  return jobs.get(uuid.toLowerCase()) ?? null;
}

export function isOcrRunning(uuid: string): boolean {
  return jobs.get(uuid.toLowerCase())?.status === "running";
}

export function waitForOcrJob(uuid: string): Promise<OcrJobState | null> {
  return jobPromises.get(uuid.toLowerCase()) ?? Promise.resolve(getOcrJob(uuid));
}

function pruneOldJobs(): void {
  if (jobs.size <= MAX_TRACKED_JOBS) return;
  for (const [k, v] of jobs) {
    if (jobs.size <= MAX_TRACKED_JOBS) break;
    if (v.status !== "running") {
      jobs.delete(k);
      jobPromises.delete(k);
    }
  }
}

async function sha256File(filePath: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(filePath)) {
    hash.update(chunk as Buffer);
  }
  return hash.digest("hex");
}

function runOcrCommand(ocrPath: string, lang: string, inputPath: string, outputPath: string): Promise<void> {
  return new Promise((resolveRun, rejectRun) => {
    const args = ["--skip-text", "--deskew", "--output-type", "pdfa", "-l", lang, "--jobs", "2", resolve(inputPath), resolve(outputPath)];
    const child = spawn(ocrPath, args, { stdio: ["ignore", "pipe", "pipe"] });
    let stderr = "";
    let timedOut = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      killTimer = setTimeout(() => child.kill("SIGKILL"), 5000);
      killTimer.unref();
    }, OCR_TIMEOUT_MS);
    timer.unref();

    const capture = (chunk: Buffer) => {
      if (stderr.length < MAX_STDERR_BYTES) {
        stderr += chunk.toString("utf8").slice(0, MAX_STDERR_BYTES - stderr.length);
      }
    };
    child.stderr?.on("data", capture);
    child.stdout?.on("data", capture);

    child.once("error", (err) => {
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      rejectRun(err);
    });

    child.once("close", (code, signal) => {
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      if (timedOut) {
        rejectRun(new Error(`ocrmypdf timed out after ${Math.round(OCR_TIMEOUT_MS / 60000)} minutes.`));
        return;
      }
      if (code === 0) {
        resolveRun();
        return;
      }
      const lines = stderr
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
      const detail = lines[lines.length - 1] ?? (signal ? `killed by ${signal}` : `exit code ${code}`);
      rejectRun(new Error(`ocrmypdf failed (${code ?? signal}): ${detail}`));
    });
  });
}

async function executeOcrJob(
  stores: Stores,
  uuid: string,
  originalSha: string,
  inputPath: string,
  ocrPath: string,
  ocrLang: string,
  actor: string,
  job: OcrJobState,
): Promise<OcrJobState> {
  const tmpDir = mkdtempSync(join(tmpdir(), "readings-ocr-"));
  const outPath = join(tmpDir, "ocr.pdf");
  try {
    await runOcrCommand(ocrPath, ocrLang, inputPath, outPath);
    if (!existsSync(outPath)) {
      throw new Error("ocrmypdf completed without producing an output PDF.");
    }
    const stat = statSync(outPath);
    if (stat.size === 0) {
      throw new Error("ocrmypdf produced an empty PDF.");
    }
    const newSha = await sha256File(outPath);

    const preCheck = stores.data
      .prepare("SELECT status, sha256 FROM readings WHERE uuid = ?")
      .get(uuid) as { status: string; sha256: string } | undefined;
    if (!preCheck || preCheck.status !== "active") {
      throw new Error("Reading was archived or removed while OCR was running.");
    }
    if (preCheck.sha256 !== originalSha) {
      throw new Error("Reading file changed while OCR was running.");
    }

    let storedRelPath: string | null = null;
    if (newSha !== originalSha) {
      const stored = storeFileFromPath(stores.config.filesDir, outPath, newSha, stat.size, "pdf");
      storedRelPath = stored.filePath;
    }

    const updated = stores.data.transaction(() => {
      const cur = stores.data
        .prepare("SELECT status, sha256, title FROM readings WHERE uuid = ?")
        .get(uuid) as { status: string; sha256: string; title: string } | undefined;
      if (!cur || cur.status !== "active") {
        throw new Error("Reading was archived or removed while OCR was running.");
      }
      if (cur.sha256 !== originalSha) {
        throw new Error("Reading file changed while OCR was running.");
      }
      if (storedRelPath && newSha !== originalSha) {
        const ts = now();
        stores.data
          .prepare("UPDATE readings SET sha256 = ?, file_path = ?, bytes = ?, updated_at = ? WHERE uuid = ?")
          .run(newSha, storedRelPath, stat.size, ts, uuid);
        // OCR preserves page count and order; carry forward any page-label pin tied to the old hash.
        stores.data
          .prepare("UPDATE label_pins SET sha256 = ? WHERE reading_uuid = ? AND sha256 = ?")
          .run(newSha, uuid, originalSha);
        recordChange(stores.data, {
          kind: "reading_ocr",
          source: "admin",
          reading_uuid: uuid,
          title: cur.title,
          detail: `old_sha=${originalSha.slice(0, 12)}, new_sha=${newSha.slice(0, 12)}, bytes=${stat.size}`,
          actor,
        });
        return true;
      }
      return false;
    })();

    const idx = await indexReadings(stores.data, stores.index, {
      filesDir: stores.config.filesDir,
      pandocPath: stores.config.pandocPath,
      force: true,
      uuids: [uuid],
    });
    if (idx.errors.length > 0) {
      throw new Error(`Re-indexing after OCR failed: ${idx.errors[0].message}`);
    }

    const fileRow = stores.index
      .prepare("SELECT status, page_count, text_chars, error FROM files WHERE reading_uuid = ?")
      .get(uuid) as { status: string; page_count: number | null; text_chars: number | null; error: string | null } | undefined;

    if (fileRow?.status === "indexed") {
      let publicError: string | null = null;
      if (stores.config.public) {
        try {
          await publishSnapshot(stores, stores.config.public);
        } catch (err) {
          publicError = err instanceof Error ? err.message : String(err);
        }
      }
      job.status = "done";
      job.finished_at = now();
      job.message = `OCR complete: indexed ${fileRow.page_count ?? 0} page(s) (${fileRow.text_chars ?? 0} chars).${
        publicError ? ` Public catalogue refresh failed: ${publicError}` : ""
      }`;
      if (publicError) job.public_error = publicError;
    } else if (fileRow?.status === "no_text") {
      job.status = "done";
      job.finished_at = now();
      job.message = updated
        ? "OCR finished, but no text could be recognized from the page images."
        : "OCR produced no changes and the PDF still has no extractable text.";
    } else {
      throw new Error(fileRow?.error ?? `Unexpected index status after OCR: ${fileRow?.status ?? "missing"}`);
    }
    return job;
  } catch (err) {
    job.status = "error";
    job.finished_at = now();
    job.error = err instanceof Error ? err.message : String(err);
    return job;
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
    pruneOldJobs();
  }
}

/**
 * Shared sequential job queue and per-reading lock used by both local `ocrmypdf` and
 * frontier Gemini Vision OCR so only one OCR job runs at a time and archive/replace guards
 * cover both engines uniformly.
 */
export function queueOcrJob(
  uuid: string,
  meta: { engine: "ocrmypdf" | "gemini"; model?: string; actor: string; progress?: string },
  runner: (job: OcrJobState) => Promise<OcrJobState>,
): OcrJobState {
  const key = uuid.toLowerCase();
  const release = acquireReadingOp(key, "OCR", "ocr_in_flight");

  const job: OcrJobState = {
    uuid,
    engine: meta.engine,
    ...(meta.model ? { model: meta.model } : {}),
    status: "running",
    started_at: now(),
    actor: meta.actor,
    ...(meta.progress ? { progress: meta.progress } : {}),
  };
  jobs.set(key, job);

  const runPromise = ocrQueue.then(async () => {
    try {
      return await runner(job);
    } finally {
      release();
      pruneOldJobs();
    }
  });
  jobPromises.set(key, runPromise);
  ocrQueue = runPromise.then(
    () => undefined,
    () => undefined,
  );
  return job;
}

/**
 * Validates preconditions and queues an in-place `ocrmypdf` job for an active PDF reading.
 * Returns immediately with `{ status: "running", ... }` while OCR runs sequentially in the background.
 */
export function startReadingOcr(stores: Stores, ref: string, actor: string): OcrJobState {
  const ocrPath = stores.config.ocrPath;
  if (!ocrPath || !isOcrAvailable(ocrPath)) {
    throw new ToolError("Local OCR is not available on this server (ocrmypdf is not installed or READINGS_OCR_PATH=off).", "ocr_unavailable");
  }
  const ocrLang = stores.config.ocrLang;
  if (!VALID_LANG.test(ocrLang)) {
    throw new ToolError(`Invalid READINGS_OCR_LANG value: ${ocrLang}`, "invalid_ocr_lang");
  }

  const resolved = resolveReading(stores, ref);
  const r = resolved.reading;
  if (r.status !== "active") {
    throw new ToolError("Only active readings can be OCR'd.", "not_active");
  }
  if (r.format !== "pdf") {
    throw new ToolError(`OCR applies only to PDF readings (this reading is ${r.format}).`, "not_pdf");
  }
  if (resolved.file?.status !== "no_text") {
    const curStatus = resolved.file?.status ?? "unindexed";
    throw new ToolError(
      curStatus === "indexed"
        ? "This PDF already has indexed text; OCR is only needed for image-only (no_text) PDFs."
        : `OCR is only available for PDFs with index status no_text (current status: ${curStatus}).`,
      curStatus === "indexed" ? "already_indexed" : "not_no_text",
    );
  }
  const inputPath = absoluteFilePath(stores.config.filesDir, r.file_path);
  if (!existsSync(inputPath)) {
    throw new ToolError("Stored PDF file is missing on disk.", "missing_file");
  }

  return queueOcrJob(r.uuid, { engine: "ocrmypdf", actor }, (job) =>
    executeOcrJob(stores, r.uuid, r.sha256, inputPath, ocrPath, ocrLang, actor, job),
  );
}
