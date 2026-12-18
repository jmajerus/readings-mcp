import { existsSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { PassThrough } from "node:stream";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { absoluteFilePath, ingestFile } from "../src/files.js";
import { indexReadings } from "../src/indexer.js";
import { queueOcrJob, resetOcrStateForTests, waitForOcrJob } from "../src/ocr.js";
import { stopPdfWorkers } from "../src/pdf.js";
import { analyzeTextHealth, parseQualityReport } from "../src/quality.js";
import { resolveReading } from "../src/readings.js";
import { createHttpServer } from "../src/server.js";
import { replaceReadingFileStream } from "../src/uploads.js";
import { clearVisionTranscription, startVisionOcr } from "../src/visionOcr.js";
import { makePdf, makeTestEnv } from "./fixtures.js";

afterAll(async () => {
  await stopPdfWorkers();
});

beforeEach(() => {
  resetOcrStateForTests();
});

function buildMultipart(fieldName: string, filename: string, contentType: string, content: Uint8Array): { boundary: string; body: Buffer } {
  const boundary = "----ReadingsReplaceTestBoundary12345";
  const head = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="${fieldName}"; filename="${filename}"\r\nContent-Type: ${contentType}\r\n\r\n`,
    "utf8",
  );
  const foot = Buffer.from(`\r\n--${boundary}--\r\n`, "utf8");
  return { boundary, body: Buffer.concat([head, Buffer.from(content), foot]) };
}

describe("Text/OCR quality indicator, file download/replace, and Gemini Vision OCR", () => {
  it("flags Tesseract-style ASCII OCR errors while treating clean US and UK academic prose as clean", () => {
    const miniDict = new Set([
      "one", "recent", "development", "in", "psycho", "analysis", "has", "been", "the", "increasing",
      "use", "of", "concept", "false", "self", "this", "carries", "with", "it", "idea", "true",
      "pediatrician", "etiology", "behavior", "color", "organize", "mother", "infant", "needs",
      "care", "analytic", "patients", "hour", "feed", "like", "compare", "my", "position", "good",
      "management", "during", "what", "function", "work", "clinical", "state", "exists", "study",
      "and", "ego", "its",
    ]);

    const cleanReport = analyzeTextHealth(
      [
        {
          page_index: 0,
          label: "140",
          text: "One recent development in psycho-analysis has been the increasing use of the concept of the False Self. As a paediatrician studying aetiology, behaviour, and colour, I organise clinical study of infant needs and ego care.",
        },
      ],
      { dictionary: miniDict },
    );
    expect(cleanReport.rating).toBe("clean");
    expect(cleanReport.score).toBe(100);
    expect(cleanReport.suspect_count).toBe(0);

    const noisyReport = analyzeTextHealth(
      [
        {
          page_index: 0,
          label: "140",
          text: "What is its function? : T like to compare my position. Anaiytic patients with infant necds and ego carc during this hour ts a feed.",
        },
      ],
      {
        dictionary: miniDict,
        pdfMetadata: { producer: "OCRmyPDF 16.0.0 / Tesseract", creator: null },
      },
    );
    expect(noisyReport.ocr_provenance).toBe("OCRmyPDF");
    expect(noisyReport.rating).toBe("noisy");
    expect(noisyReport.suspect_count).toBeGreaterThanOrEqual(5);
    const tokens = noisyReport.suspect_samples.map((s) => s.token);
    expect(tokens).toContain("necds");
    expect(tokens).toContain("carc");
    expect(tokens).toContain("ts");
    expect(tokens).toContain("T");
    expect(tokens).toContain("Anaiytic");

    // Even without a system dictionary, structural heuristics still catch key OCR glitches
    const noDictReport = analyzeTextHealth(
      [
        {
          page_index: 0,
          label: "140",
          text: "T like to compare Anaiytic patients with infant necds during this hour ts a feed w0rd.",
        },
      ],
      { dictionary: null },
    );
    expect(noDictReport.dictionary_used).toBe(false);
    expect(noDictReport.rating).toBe("noisy");
    expect(noDictReport.suspect_samples.map((s) => s.token)).toEqual(expect.arrayContaining(["T", "Anaiytic", "necds", "ts", "w0rd"]));
  });

  it("downloads stored files safely and replaces a noisy file in place while preserving UUID and history", async () => {
    const env = makeTestEnv();
    const noisyPdf = makePdf([
      ["T like to compare Anaiytic patients with infant necds during this hour ts a feed w0rd."],
    ]);
    const cleanPdf = makePdf([
      ["I like to compare analytic patients with infant needs during this hour is a feed word."],
    ]);

    const ing = ingestFile(env.stores.data, env.stores.config.filesDir, {
      bytes: noisyPdf,
      filename: "winnicott-noisy.pdf",
      sourceKind: "upload",
      title: "Ego Distortion in Terms of True and False Self",
    });
    await indexReadings(env.stores.data, env.stores.index, { filesDir: env.stores.config.filesDir });

    const origFilePath = absoluteFilePath(env.stores.config.filesDir, resolveReading(env.stores, ing.uuid).reading.file_path);

    const srv = createHttpServer(env.stores);
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const baseUrl = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;

    try {
      // 1. Quality shows up in /admin/readings filter and detail page
      const noisyList = await (await fetch(`${baseUrl}/admin/readings?quality=noisy`)).text();
      expect(noisyList).toContain("Ego Distortion in Terms of True and False Self");

      // 2. Download original stored PDF
      const dlRes = await fetch(`${baseUrl}/admin/readings/${ing.uuid}/file`);
      expect(dlRes.status).toBe(200);
      expect(dlRes.headers.get("content-type")).toBe("application/pdf");
      expect(dlRes.headers.get("content-disposition")).toContain("winnicott-noisy.pdf");
      expect(dlRes.headers.get("x-content-type-options")).toBe("nosniff");
      const dlBytes = new Uint8Array(await dlRes.arrayBuffer());
      expect(Buffer.compare(Buffer.from(dlBytes), Buffer.from(noisyPdf))).toBe(0);

      // 3. Replace file in place via multipart upload
      const { boundary, body } = buildMultipart("file", "winnicott-clean.pdf", "application/pdf", cleanPdf);
      const repRes = await fetch(`${baseUrl}/admin/readings/${ing.uuid}/replace`, {
        method: "POST",
        redirect: "manual",
        headers: { origin: baseUrl, "content-type": `multipart/form-data; boundary=${boundary}` },
        body: new Uint8Array(body),
      });
      expect(repRes.status).toBe(303);
      expect(repRes.headers.get("location")).toContain("notice=");

      const after = resolveReading(env.stores, ing.uuid);
      expect(after.reading.uuid).toBe(ing.uuid);
      expect(after.reading.sha256).not.toBe(ing.sha256);
      expect(after.reading.original_filename).toBe("winnicott-clean.pdf");
      expect(existsSync(origFilePath)).toBe(true); // old bytes untouched
      const qAfter = parseQualityReport(after.file?.quality);
      expect(qAfter?.rating).toBe("clean");

      const replacedChange = env.stores.data
        .prepare("SELECT kind FROM changes WHERE reading_uuid = ? AND kind = 'reading_replaced'")
        .pluck()
        .get(ing.uuid);
      expect(replacedChange).toBe("reading_replaced");
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
      env.cleanup();
    }
  });

  it("transcribes a PDF page-by-page with Gemini Vision OCR, persists across index rebuilds, and supports reverting", async () => {
    const env = makeTestEnv();
    env.stores.config.gemini = {
      apiKey: "test-gemini-secret-key",
      model: "gemini-2.5-flash",
      baseUrl: "https://generativelanguage.googleapis.com/v1beta",
    };

    const noisyPdf = makePdf([
      ["T like to compare Anaiytic patients with infant necds during this hour ts a feed w0rd."],
      ["Second noisy page with tHe w0rd and necds and ts."],
    ]);
    const ing = ingestFile(env.stores.data, env.stores.config.filesDir, {
      bytes: noisyPdf,
      filename: "winnicott-scan.pdf",
      sourceKind: "upload",
      title: "Ego Distortion in Terms of True and False Self",
    });
    await indexReadings(env.stores.data, env.stores.index, { filesDir: env.stores.config.filesDir });

    const seenRequests: { url: string; apiKeyHeader: string | null; hasInlinePng: boolean }[] = [];
    let callCount = 0;
    env.stores.fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
      callCount += 1;
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const headers = new Headers(init?.headers);
      const parsedBody = JSON.parse(String(init?.body ?? "{}")) as {
        contents?: { parts?: { inlineData?: { mimeType?: string; data?: string } }[] }[];
      };
      const inline = parsedBody.contents?.[0]?.parts?.[0]?.inlineData;
      seenRequests.push({
        url,
        apiKeyHeader: headers.get("x-goog-api-key"),
        hasInlinePng: inline?.mimeType === "image/png" && Boolean(inline.data && inline.data.length > 50),
      });

      // Return clean verbatim transcription + margin folio for each page
      const pageOut =
        callCount === 1
          ? { text: "I like to compare analytic patients with infant needs during this hour is a feed.", margins: ["140"] }
          : { text: "The second page continues the clinical discussion clearly and accurately.", margins: ["141"] };
      return Response.json({
        candidates: [{ finishReason: "STOP", content: { parts: [{ text: JSON.stringify(pageOut) }] } }],
      });
    }) as typeof fetch;

    const srv = createHttpServer(env.stores);
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const baseUrl = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
    const headers = { origin: baseUrl, "content-type": "application/x-www-form-urlencoded" };

    try {
      // /admin/health shows Gemini Vision OCR configured, detail shows Transcribe button
      const healthHtml = await (await fetch(`${baseUrl}/admin/health`)).text();
      expect(healthHtml).toContain("Gemini Vision OCR");
      expect(healthHtml).toContain("gemini-2.5-flash");
      expect(healthHtml).toContain("configured");

      const beforeHtml = await (await fetch(`${baseUrl}/admin/readings/${ing.uuid}`)).text();
      expect(beforeHtml).toContain("Transcribe with Gemini Vision");

      // Start Gemini Vision OCR with gemini-2.5-pro
      const startRes = await fetch(`${baseUrl}/admin/readings/${ing.uuid}/vision-ocr`, {
        method: "POST",
        redirect: "manual",
        headers,
        body: new URLSearchParams({ model: "gemini-2.5-pro" }).toString(),
      });
      expect(startRes.status).toBe(303);
      expect(startRes.headers.get("location")).toContain("notice=");

      const job = await waitForOcrJob(ing.uuid);
      expect(job?.status).toBe("done");
      expect(job?.engine).toBe("gemini");
      expect(job?.model).toBe("gemini-2.5-pro");
      expect(job?.message).toContain("transcribed 2 page(s)");

      // Verify API key was sent via header (never URL query string) and both pages sent PNGs
      expect(seenRequests).toHaveLength(2);
      for (const req of seenRequests) {
        expect(req.url).toContain("/models/gemini-2.5-pro:generateContent");
        expect(req.url).not.toContain("test-gemini-secret-key");
        expect(req.apiKeyHeader).toBe("test-gemini-secret-key");
        expect(req.hasInlinePng).toBe(true);
      }

      // Original PDF file SHA unchanged, canonical transcription stored in data.db, quality upgraded to clean
      const after = resolveReading(env.stores, ing.uuid);
      expect(after.reading.sha256).toBe(ing.sha256);
      const qAfter = parseQualityReport(after.file?.quality);
      expect(qAfter?.rating).toBe("clean");
      expect(qAfter?.ocr_provenance).toBe("Gemini (gemini-2.5-pro)");
      expect(qAfter?.transcription?.pages).toBe(2);

      const page0Text = env.stores.index
        .prepare("SELECT text FROM pages WHERE reading_uuid = ? AND page_index = 0")
        .pluck()
        .get(ing.uuid) as string;
      expect(page0Text).toContain("I like to compare analytic patients with infant needs");

      // Survives a full index.db wipe + rebuild
      env.stores.index.exec("DELETE FROM passages; DELETE FROM pages; DELETE FROM outline; DELETE FROM files;");
      await indexReadings(env.stores.data, env.stores.index, { filesDir: env.stores.config.filesDir, force: true });
      const rebuiltText = env.stores.index
        .prepare("SELECT text FROM pages WHERE reading_uuid = ? AND page_index = 0")
        .pluck()
        .get(ing.uuid) as string;
      expect(rebuiltText).toContain("I like to compare analytic patients with infant needs");

      // Detail page shows active transcription provenance + Revert button
      const afterHtml = await (await fetch(`${baseUrl}/admin/readings/${ing.uuid}`)).text();
      expect(afterHtml).toContain("Active canonical transcription:");
      expect(afterHtml).toContain("Revert to PDF text");

      // Revert restores original noisy PDF text cleanly
      const clearRes = await fetch(`${baseUrl}/admin/readings/${ing.uuid}/clear-transcription`, {
        method: "POST",
        redirect: "manual",
        headers,
        body: "",
      });
      expect(clearRes.status).toBe(303);
      expect(clearRes.headers.get("location")).toContain("notice=");

      const revertedText = env.stores.index
        .prepare("SELECT text FROM pages WHERE reading_uuid = ? AND page_index = 0")
        .pluck()
        .get(ing.uuid) as string;
      expect(revertedText).toContain("Anaiytic patients with infant necds");
      expect(parseQualityReport(resolveReading(env.stores, ing.uuid).file?.quality)?.transcription).toBeNull();
    } finally {
      await waitForOcrJob(ing.uuid);
      await new Promise<void>((r) => srv.close(() => r()));
      env.cleanup();
    }
  });

  it("keeps transcription metadata/Revert UI on empty Gemini output, rejects mid-OCR multipart replace without hanging, and guards sha256 races", async () => {
    const env = makeTestEnv();
    env.stores.config.gemini = {
      apiKey: "test-gemini-key",
      model: "gemini-2.5-flash",
      baseUrl: "https://generativelanguage.googleapis.com/v1beta",
    };

    const blankPdf = makePdf([[""]]);
    const ing = ingestFile(env.stores.data, env.stores.config.filesDir, {
      bytes: blankPdf,
      filename: "blank.pdf",
      sourceKind: "upload",
      title: "Decorative Blank Scan",
    });
    await indexReadings(env.stores.data, env.stores.index, { filesDir: env.stores.config.filesDir });

    // 1. Gemini returns empty text on every page -> transcription metadata and Revert button still render
    env.stores.fetchFn = (async () =>
      Response.json({
        candidates: [{ finishReason: "STOP", content: { parts: [{ text: JSON.stringify({ text: "", margins: [] }) }] } }],
      })) as typeof fetch;

    const srv = createHttpServer(env.stores);
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const baseUrl = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;

    try {
      const startRes = await fetch(`${baseUrl}/admin/readings/${ing.uuid}/vision-ocr`, {
        method: "POST",
        redirect: "manual",
        headers: { origin: baseUrl, "content-type": "application/x-www-form-urlencoded" },
        body: "",
      });
      expect(startRes.status).toBe(303);
      const job = await waitForOcrJob(ing.uuid);
      expect(job?.status).toBe("done");

      const qEmpty = parseQualityReport(resolveReading(env.stores, ing.uuid).file?.quality);
      expect(qEmpty?.transcription?.engine).toBe("gemini");
      const detailHtml = await (await fetch(`${baseUrl}/admin/readings/${ing.uuid}`)).text();
      expect(detailHtml).toContain("Active canonical transcription:");
      expect(detailHtml).toContain("Revert to PDF text");

      // 2. Large (>16 KB PassThrough HWM) multipart POST /replace while OCR is in flight returns 303 error immediately without hanging
      let releaseOcr!: () => void;
      const ocrGate = new Promise<void>((r) => { releaseOcr = r; });
      queueOcrJob(ing.uuid, { engine: "gemini", model: "gemini-2.5-flash", actor: "owner" }, async (j) => {
        await ocrGate;
        j.status = "done";
        return j;
      });

      const bigBody = Buffer.concat([Buffer.from(blankPdf), Buffer.alloc(64 * 1024, 0x20)]);
      const { boundary, body } = buildMultipart("file", "replacement.pdf", "application/pdf", bigBody);
      const blockedRes = await fetch(`${baseUrl}/admin/readings/${ing.uuid}/replace`, {
        method: "POST",
        redirect: "manual",
        headers: { origin: baseUrl, "content-type": `multipart/form-data; boundary=${boundary}` },
        body: new Uint8Array(body),
      });
      expect(blockedRes.status).toBe(303);
      expect(decodeURIComponent(blockedRes.headers.get("location") ?? "")).toContain("OCR is currently in progress");

      releaseOcr();
      await waitForOcrJob(ing.uuid);

      // 3. While replacement is streaming, Vision OCR, clearVisionTranscription, and archive are all blocked by the shared lock
      const stream = new PassThrough();
      const repPromise = replaceReadingFileStream(env.stores, ing.uuid, "late.pdf", stream, "owner");
      expect(() => startVisionOcr(env.stores, ing.uuid, "owner")).toThrow(/file replacement is currently in progress/i);
      await expect(clearVisionTranscription(env.stores, ing.uuid, "owner")).rejects.toThrow(/file replacement is currently in progress/i);
      const archBlocked = await fetch(`${baseUrl}/admin/readings/${ing.uuid}/archive`, {
        method: "POST",
        redirect: "manual",
        headers: { origin: baseUrl, "content-type": "application/x-www-form-urlencoded" },
        body: "",
      });
      expect(archBlocked.status).toBe(303);
      expect(decodeURIComponent(archBlocked.headers.get("location") ?? "")).toContain("file replacement is currently in progress");

      // Simulate another update changing sha256 before the stream finishes
      env.stores.data.prepare("UPDATE readings SET sha256 = ? WHERE uuid = ?").run("f".repeat(64), ing.uuid);
      stream.end(Buffer.from(makePdf([["Replacement text."]])));
      await expect(repPromise).rejects.toThrow(/changed while the replacement file was uploading/i);

      // Restore sha256 so clearVisionTranscription can run and verify it holds the lock while awaiting indexReadings
      env.stores.data.prepare("UPDATE readings SET sha256 = ? WHERE uuid = ?").run(ing.sha256, ing.uuid);
      const clearPromise = clearVisionTranscription(env.stores, ing.uuid, "owner");
      expect(() => startVisionOcr(env.stores, ing.uuid, "owner")).toThrow(/clearing transcription is currently in progress/i);
      await clearPromise;
    } finally {
      await waitForOcrJob(ing.uuid);
      await new Promise<void>((r) => srv.close(() => r()));
      env.cleanup();
    }
  });
});
