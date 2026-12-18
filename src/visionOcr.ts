import { existsSync } from "node:fs";
import { now, recordChange } from "./db.js";
import { absoluteFilePath, readStoredFile } from "./files.js";
import { indexReadings } from "./indexer.js";
import { type OcrJobState, acquireReadingOp, queueOcrJob } from "./ocr.js";
import { extractPdf, renderPdfPage } from "./pdf.js";
import { publishSnapshot } from "./public/snapshot.js";
import { type Stores, ToolError, resolveReading } from "./readings.js";

/**
 * Case-by-case frontier Vision OCR using the Google Gemini API (`generateContent`).
 *
 * Renders each PDF page to a high-DPI PNG via the existing MuPDF worker, transcribes
 * it verbatim with Gemini (separating running headers / printed folios into `margins`),
 * and stores the result in `data.db`'s canonical `page_transcriptions` table so:
 *   - the original PDF bytes remain untouched for visual `render_page` verification,
 *   - exact printed page boundaries and page labels are preserved,
 *   - transcriptions survive `index.db` rebuilds and nightly backups, and
 *   - any transcription can be reverted back to native PDF text in one click.
 */

export const MAX_VISION_OCR_PAGES = 120;
export const RECOMMENDED_GEMINI_MODELS = ["gemini-2.5-flash", "gemini-2.5-pro"] as const;

const VALID_MODEL = /^[a-z0-9][a-z0-9._-]*$/i;
const PAGE_TIMEOUT_MS = 90_000;
const RENDER_SCALE = 2.0;

const TRANSCRIBE_PROMPT = `Transcribe all visible text on this scanned document page faithfully and verbatim.
Rules:
1. Preserve the author's exact wording, spelling (including British or historical spelling), punctuation, footnotes, quotation marks, and section headings.
2. Separate paragraphs with a single blank line (\\n\\n). Rejoin words hyphenated across line breaks.
3. Put running headers, footers, and printed page numbers (folios) in the "margins" array — do NOT mix them into the body "text".
4. Do NOT summarize, modernize, translate, explain, or add commentary. If a page is blank or purely decorative, return an empty string for "text".
5. Return strictly valid JSON matching the requested schema: {"text": "...", "margins": ["..."]}.`;

interface GeminiPageResult {
  text: string;
  margins: string[];
}

function parseGeminiJson(raw: string): GeminiPageResult {
  const cleaned = raw
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/, "")
    .trim();
  const parsed = JSON.parse(cleaned) as { text?: unknown; margins?: unknown };
  const text = typeof parsed.text === "string" ? parsed.text.replace(/\r\n?/g, "\n").trim() : "";
  const margins = Array.isArray(parsed.margins)
    ? parsed.margins.map((m) => String(m ?? "").trim()).filter(Boolean)
    : [];
  return { text, margins };
}

async function transcribePageWithGemini(
  fetchFn: typeof fetch,
  cfg: { apiKey: string; baseUrl: string },
  model: string,
  pngBase64: string,
  pageNumber: number,
): Promise<GeminiPageResult> {
  const url = `${cfg.baseUrl}/models/${encodeURIComponent(model)}:generateContent`;
  const payload = {
    contents: [
      {
        role: "user",
        parts: [
          { inlineData: { mimeType: "image/png", data: pngBase64 } },
          { text: TRANSCRIBE_PROMPT },
        ],
      },
    ],
    generationConfig: {
      temperature: 0,
      responseMimeType: "application/json",
      responseSchema: {
        type: "OBJECT",
        properties: {
          text: {
            type: "STRING",
            description: "Verbatim body prose of the page with paragraphs separated by blank lines.",
          },
          margins: {
            type: "ARRAY",
            items: { type: "STRING" },
            description: "Running header, footer, or printed page folio lines in the margins.",
          },
        },
        required: ["text", "margins"],
      },
    },
  };

  let lastErr: Error | null = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    let res: Response;
    try {
      res = await fetchFn(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-goog-api-key": cfg.apiKey,
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(PAGE_TIMEOUT_MS),
      });
    } catch (err) {
      lastErr = err instanceof Error ? err : new Error(String(err));
      if (attempt === 1) throw lastErr;
      await new Promise((r) => setTimeout(r, 1000));
      continue;
    }

    if ((res.status === 429 || res.status === 503) && attempt === 0) {
      await res.body?.cancel();
      await new Promise((r) => setTimeout(r, 1500));
      continue;
    }

    if (!res.ok) {
      const bodyText = (await res.text().catch(() => "")).slice(0, 300);
      let detail = bodyText;
      try {
        const errJson = JSON.parse(bodyText) as { error?: { message?: string } };
        if (errJson.error?.message) detail = errJson.error.message;
      } catch {
        /* keep raw snippet */
      }
      throw new Error(`Gemini HTTP ${res.status} on page ${pageNumber}: ${detail || res.statusText}`);
    }

    const data = (await res.json()) as {
      candidates?: {
        finishReason?: string;
        content?: { parts?: { text?: string }[] };
      }[];
      promptFeedback?: { blockReason?: string };
    };
    const candidate = data.candidates?.[0];
    if (!candidate) {
      const reason = data.promptFeedback?.blockReason ?? "no candidates returned";
      throw new Error(`Gemini returned no transcription for page ${pageNumber} (${reason}).`);
    }
    const textPart = candidate.content?.parts?.map((p) => p.text ?? "").join("").trim() ?? "";
    if (!textPart) {
      throw new Error(`Gemini returned empty content for page ${pageNumber} (${candidate.finishReason ?? "unknown"}).`);
    }
    return parseGeminiJson(textPart);
  }
  throw lastErr ?? new Error(`Gemini failed on page ${pageNumber}`);
}

async function executeVisionOcrJob(
  stores: Stores,
  uuid: string,
  originalSha: string,
  filePath: string,
  model: string,
  actor: string,
  job: OcrJobState,
): Promise<OcrJobState> {
  const gemini = stores.config.gemini;
  if (!gemini) {
    job.status = "error";
    job.finished_at = now();
    job.error = "Gemini Vision OCR is not configured.";
    return job;
  }

  try {
    const bytes = readStoredFile(stores.config.filesDir, filePath);
    if (!bytes) {
      throw new Error("Stored PDF file is missing on disk.");
    }

    const fileRow = stores.index
      .prepare("SELECT page_count FROM files WHERE reading_uuid = ? AND sha256 = ?")
      .get(uuid, originalSha) as { page_count: number | null } | undefined;
    let pageCount = fileRow?.page_count ?? 0;
    if (pageCount <= 0) {
      const doc = await extractPdf(bytes);
      pageCount = doc.pages.length;
    }
    if (pageCount <= 0) {
      throw new Error("PDF has no pages to transcribe.");
    }
    if (pageCount > MAX_VISION_OCR_PAGES) {
      throw new Error(`PDF has ${pageCount} pages, exceeding the ${MAX_VISION_OCR_PAGES}-page Vision OCR safety limit.`);
    }

    const fetchFn = stores.fetchFn ?? fetch;
    const results: { pageIndex: number; text: string; margins: string[] }[] = [];

    for (let i = 0; i < pageCount; i++) {
      // Bail early if the reading was archived or replaced mid-run so we don't waste API calls.
      const still = stores.data
        .prepare("SELECT status, sha256 FROM readings WHERE uuid = ?")
        .get(uuid) as { status: string; sha256: string } | undefined;
      if (!still || still.status !== "active") {
        throw new Error("Reading was archived or removed while Vision OCR was running.");
      }
      if (still.sha256 !== originalSha) {
        throw new Error("Reading file changed while Vision OCR was running.");
      }

      job.progress = `Page ${i + 1} of ${pageCount}`;
      const rendered = await renderPdfPage(bytes, i + 1, RENDER_SCALE);
      const transcribed = await transcribePageWithGemini(fetchFn, gemini, model, rendered.png, i + 1);
      results.push({ pageIndex: i, text: transcribed.text, margins: transcribed.margins });
    }

    const ts = now();
    const totalChars = results.reduce((acc, r) => acc + r.text.length, 0);

    stores.data.transaction(() => {
      const cur = stores.data
        .prepare("SELECT status, sha256, title FROM readings WHERE uuid = ?")
        .get(uuid) as { status: string; sha256: string; title: string } | undefined;
      if (!cur || cur.status !== "active") {
        throw new Error("Reading was archived or removed while Vision OCR was running.");
      }
      if (cur.sha256 !== originalSha) {
        throw new Error("Reading file changed while Vision OCR was running.");
      }

      stores.data.prepare("DELETE FROM page_transcriptions WHERE reading_uuid = ? AND sha256 = ?").run(uuid, originalSha);
      const insertTr = stores.data.prepare(`
        INSERT INTO page_transcriptions (reading_uuid, sha256, page_index, text, margins, engine, model, created_by, created_at)
        VALUES (?, ?, ?, ?, ?, 'gemini', ?, ?, ?)
      `);
      for (const r of results) {
        insertTr.run(uuid, originalSha, r.pageIndex, r.text, JSON.stringify(r.margins), model, actor, ts);
      }
      stores.data.prepare("UPDATE readings SET updated_at = ? WHERE uuid = ?").run(ts, uuid);
      recordChange(stores.data, {
        kind: "reading_vision_ocr",
        source: "admin",
        reading_uuid: uuid,
        title: cur.title,
        detail: `engine=gemini, model=${model}, pages=${results.length}, chars=${totalChars}`,
        actor,
      });
    })();

    job.progress = "Indexing transcribed pages";
    const idx = await indexReadings(stores.data, stores.index, {
      filesDir: stores.config.filesDir,
      pandocPath: stores.config.pandocPath,
      force: true,
      uuids: [uuid],
    });
    if (idx.errors.length > 0) {
      throw new Error(`Re-indexing after Vision OCR failed: ${idx.errors[0].message}`);
    }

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
    job.progress = undefined;
    job.message = `Gemini Vision OCR (${model}) complete: transcribed ${results.length} page(s) (${totalChars} chars).${
      publicError ? ` Public catalogue refresh failed: ${publicError}` : ""
    }`;
    if (publicError) job.public_error = publicError;
    return job;
  } catch (err) {
    job.status = "error";
    job.finished_at = now();
    job.progress = undefined;
    job.error = err instanceof Error ? err.message : String(err);
    return job;
  }
}

/**
 * Queues a case-by-case Gemini Vision OCR transcription for an active PDF reading (works on
 * both `no_text` image scans and noisy Tesseract PDFs).
 */
export function startVisionOcr(
  stores: Stores,
  ref: string,
  actor: string,
  options: { model?: string } = {},
): OcrJobState {
  const gemini = stores.config.gemini;
  if (!gemini) {
    throw new ToolError("Gemini Vision OCR is not configured (set READINGS_GEMINI_API_KEY or GEMINI_API_KEY).", "vision_ocr_unavailable");
  }
  const model = options.model?.trim() || gemini.model;
  if (!VALID_MODEL.test(model)) {
    throw new ToolError(`Invalid Gemini model name: ${model}`, "invalid_model");
  }

  const resolved = resolveReading(stores, ref);
  const r = resolved.reading;
  if (r.status !== "active") {
    throw new ToolError("Only active readings can be transcribed.", "not_active");
  }
  if (r.format !== "pdf") {
    throw new ToolError(`Vision OCR applies only to PDF readings (this reading is ${r.format}).`, "not_pdf");
  }
  const inputPath = absoluteFilePath(stores.config.filesDir, r.file_path);
  if (!existsSync(inputPath)) {
    throw new ToolError("Stored PDF file is missing on disk.", "missing_file");
  }
  const pageCount = resolved.file?.page_count ?? 0;
  if (pageCount > MAX_VISION_OCR_PAGES) {
    throw new ToolError(`PDF has ${pageCount} pages, exceeding the ${MAX_VISION_OCR_PAGES}-page Vision OCR safety limit.`, "too_many_pages");
  }

  return queueOcrJob(
    r.uuid,
    {
      engine: "gemini",
      model,
      actor,
      progress: pageCount > 0 ? `Queued (${pageCount} pages)` : "Queued",
    },
    (job) => executeVisionOcrJob(stores, r.uuid, r.sha256, r.file_path, model, actor, job),
  );
}

/**
 * Deletes canonical `page_transcriptions` for the reading's current PDF and re-indexes from
 * the PDF's native embedded text layer.
 */
export async function clearVisionTranscription(
  stores: Stores,
  ref: string,
  actor: string,
): Promise<{ uuid: string; cleared: number; public_error?: string }> {
  const resolved = resolveReading(stores, ref);
  const r = resolved.reading;
  const releaseOp = acquireReadingOp(r.uuid, "clearing transcription", "ocr_in_flight");
  try {
    const ts = now();
    const cleared = stores.data.transaction(() => {
      const cur = stores.data.prepare("SELECT status, sha256 FROM readings WHERE uuid = ?").get(r.uuid) as
        | { status: string; sha256: string }
        | undefined;
      if (!cur || cur.status !== "active") {
        throw new ToolError("Only active readings can have transcriptions cleared.", "not_active");
      }
      const info = stores.data
        .prepare("DELETE FROM page_transcriptions WHERE reading_uuid = ? AND sha256 = ?")
        .run(r.uuid, cur.sha256);
      if (info.changes > 0) {
        stores.data.prepare("UPDATE readings SET updated_at = ? WHERE uuid = ?").run(ts, r.uuid);
        recordChange(stores.data, {
          kind: "reading_transcription_cleared",
          source: "admin",
          reading_uuid: r.uuid,
          title: resolved.effective.title,
          detail: `pages=${info.changes}`,
          actor,
        });
      }
      return info.changes;
    })();

    await indexReadings(stores.data, stores.index, {
      filesDir: stores.config.filesDir,
      pandocPath: stores.config.pandocPath,
      force: true,
      uuids: [r.uuid],
    });

    let publicError: string | undefined;
    if (stores.config.public) {
      try {
        await publishSnapshot(stores, stores.config.public);
      } catch (err) {
        publicError = err instanceof Error ? err.message : String(err);
      }
    }
    return { uuid: r.uuid, cleared, ...(publicError ? { public_error: publicError } : {}) };
  } finally {
    releaseOp();
  }
}
