import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { absoluteFilePath, ingestFile } from "../src/files.js";
import { indexReadings } from "../src/indexer.js";
import { resetOcrStateForTests, waitForOcrJob } from "../src/ocr.js";
import { stopPdfWorkers } from "../src/pdf.js";
import { pinPageLabels, resolveReading } from "../src/readings.js";
import { createHttpServer } from "../src/server.js";
import { makePdf, makeTestEnv } from "./fixtures.js";

afterAll(async () => {
  await stopPdfWorkers();
});

beforeEach(() => {
  resetOcrStateForTests();
});

function writeFakeOcr(dir: string, name: string, scriptBody: string): string {
  const p = join(dir, name);
  writeFileSync(p, `#!/usr/bin/env node\n${scriptBody}\n`, "utf8");
  chmodSync(p, 0o755);
  return p;
}

describe("On-demand local PDF OCR (ocrmypdf)", () => {
  it("runs OCR in place, preserves UUID and label pins, guards archive/duplicate runs, and re-indexes into Reader", async () => {
    const env = makeTestEnv();
    const ocrPdfBytes = makePdf([["True self and false self emerge in early development."]]);
    const ocrPdfFixture = join(env.dir, "ocr-output.pdf");
    writeFileSync(ocrPdfFixture, ocrPdfBytes);
    const gateFile = join(env.dir, "ocr-gate");

    // Fake ocrmypdf that waits briefly until gateFile appears so we can test in-flight guards deterministically.
    const fakeOcr = writeFakeOcr(
      env.dir,
      "fake-ocrmypdf.mjs",
      `
import { copyFileSync, existsSync } from "node:fs";
const args = process.argv.slice(2);
if (args.includes("--version")) { console.log("16.0.0"); process.exit(0); }
const outPath = args[args.length - 1];
const start = Date.now();
while (!existsSync(${JSON.stringify(gateFile)}) && Date.now() - start < 5000) {
  await new Promise((r) => setTimeout(r, 20));
}
copyFileSync(${JSON.stringify(ocrPdfFixture)}, outPath);
`,
    );

    env.stores.config.ocrPath = fakeOcr;
    env.stores.config.ocrLang = "eng";

    const ing = ingestFile(env.stores.data, env.stores.config.filesDir, {
      bytes: makePdf([[""]]),
      filename: "winnicott-scan.pdf",
      sourceKind: "upload",
      title: "Ego Distortion in Terms of True and False Self",
    });
    await indexReadings(env.stores.data, env.stores.index, { filesDir: env.stores.config.filesDir });
    pinPageLabels(env.stores, { reading: ing.uuid, ranges: [{ file_page: 1, page_label: "140" }], actor: "owner" });
    await indexReadings(env.stores.data, env.stores.index, { filesDir: env.stores.config.filesDir });

    const origFilePath = absoluteFilePath(env.stores.config.filesDir, resolveReading(env.stores, ing.uuid).reading.file_path);
    const origSha = ing.sha256;

    const srv = createHttpServer(env.stores);
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const baseUrl = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
    const headers = { origin: baseUrl, "content-type": "application/x-www-form-urlencoded" };

    try {
      // Before OCR: detail page shows Run OCR button and /admin/health reports OCR available
      const beforeHtml = await (await fetch(`${baseUrl}/admin/readings/${ing.uuid}`)).text();
      expect(beforeHtml).toContain("No embedded text layer");
      expect(beforeHtml).toContain(`/admin/readings/${ing.uuid}/ocr`);
      expect(beforeHtml).toContain("Run OCR now");

      const healthHtml = await (await fetch(`${baseUrl}/admin/health`)).text();
      expect(healthHtml).toContain("Local OCR");
      expect(healthHtml).toContain("available");

      // Trigger OCR via POST -> returns 303 immediately while running in background
      const startRes = await fetch(`${baseUrl}/admin/readings/${ing.uuid}/ocr`, {
        method: "POST",
        redirect: "manual",
        headers,
        body: "",
      });
      expect(startRes.status).toBe(303);
      expect(startRes.headers.get("location")).toContain("notice=");

      // While running: detail shows in-progress banner, duplicate POST /ocr and POST /archive are blocked
      const runningHtml = await (await fetch(`${baseUrl}/admin/readings/${ing.uuid}`)).text();
      expect(runningHtml).toContain("OCR is running in the background");
      expect(runningHtml).not.toContain("Run OCR now");

      const dupRes = await fetch(`${baseUrl}/admin/readings/${ing.uuid}/ocr`, {
        method: "POST",
        redirect: "manual",
        headers,
        body: "",
      });
      expect(dupRes.status).toBe(303);
      expect(dupRes.headers.get("location")).toContain("error=");

      const archiveBlocked = await fetch(`${baseUrl}/admin/readings/${ing.uuid}/archive`, {
        method: "POST",
        redirect: "manual",
        headers,
        body: "",
      });
      expect(archiveBlocked.status).toBe(303);
      expect(archiveBlocked.headers.get("location")).toContain("error=");

      // Release fake ocrmypdf and wait for completion
      writeFileSync(gateFile, "go");
      const done = await waitForOcrJob(ing.uuid);
      expect(done?.status).toBe("done");
      expect(done?.message).toContain("OCR complete");

      // Same UUID, updated sha256, original file untouched, label pin preserved, indexed text searchable
      const after = resolveReading(env.stores, ing.uuid);
      expect(after.reading.uuid).toBe(ing.uuid);
      expect(after.reading.sha256).not.toBe(origSha);
      expect(existsSync(origFilePath)).toBe(true);
      expect(after.file?.status).toBe("indexed");
      expect(after.file?.label_source).toBe("pinned");
      const pageLabel = env.stores.index.prepare("SELECT label FROM pages WHERE reading_uuid = ? AND page_index = 0").pluck().get(ing.uuid);
      expect(pageLabel).toBe("140");

      const changeKind = env.stores.data
        .prepare("SELECT kind FROM changes WHERE reading_uuid = ? AND kind = 'reading_ocr'")
        .pluck()
        .get(ing.uuid);
      expect(changeKind).toBe("reading_ocr");

      const afterHtml = await (await fetch(`${baseUrl}/admin/readings/${ing.uuid}`)).text();
      expect(afterHtml).toContain("Open in Reader");
      expect(afterHtml).toContain("OCR complete");
      expect(afterHtml).not.toContain("No embedded text layer");

      // Replayed POST /ocr on the now-indexed PDF is rejected cleanly without touching its hash
      const shaAfterOcr = after.reading.sha256;
      const replayRes = await fetch(`${baseUrl}/admin/readings/${ing.uuid}/ocr`, {
        method: "POST",
        redirect: "manual",
        headers,
        body: "",
      });
      expect(replayRes.status).toBe(303);
      expect(decodeURIComponent(replayRes.headers.get("location") ?? "")).toContain("already has indexed text");
      expect(resolveReading(env.stores, ing.uuid).reading.sha256).toBe(shaAfterOcr);
    } finally {
      writeFileSync(gateFile, "go");
      await waitForOcrJob(ing.uuid);
      await new Promise<void>((r) => srv.close(() => r()));
      env.cleanup();
    }
  });

  it("reports ocrmypdf failures cleanly, rejects non-PDF readings, and hides button when OCR is disabled", async () => {
    const env = makeTestEnv();
    const failingOcr = writeFakeOcr(
      env.dir,
      "fail-ocrmypdf.mjs",
      `
const args = process.argv.slice(2);
if (args.includes("--version")) { console.log("16.0.0"); process.exit(0); }
console.error("EncryptedPdfError: PDF is password-protected");
process.exit(8);
`,
    );
    env.stores.config.ocrPath = failingOcr;

    const scanned = ingestFile(env.stores.data, env.stores.config.filesDir, {
      bytes: makePdf([[""]]),
      filename: "encrypted.pdf",
      sourceKind: "upload",
      title: "Encrypted Scan",
    });
    const md = ingestFile(env.stores.data, env.stores.config.filesDir, {
      bytes: Buffer.from("---\ntitle: Markdown Essay\n---\n\nText.\n", "utf8"),
      filename: "essay.md",
      sourceKind: "cli",
    });
    await indexReadings(env.stores.data, env.stores.index, { filesDir: env.stores.config.filesDir });

    const srv = createHttpServer(env.stores);
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const baseUrl = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
    const headers = { origin: baseUrl, "content-type": "application/x-www-form-urlencoded" };

    try {
      // Non-PDF reading rejected cleanly
      const nonPdf = await fetch(`${baseUrl}/admin/readings/${md.uuid}/ocr`, {
        method: "POST",
        redirect: "manual",
        headers,
        body: "",
      });
      expect(nonPdf.status).toBe(303);
      expect(nonPdf.headers.get("location")).toContain("error=");

      // Failing ocrmypdf leaves file untouched and surfaces error on detail page
      const res = await fetch(`${baseUrl}/admin/readings/${scanned.uuid}/ocr`, {
        method: "POST",
        redirect: "manual",
        headers,
        body: "",
      });
      expect(res.status).toBe(303);
      const job = await waitForOcrJob(scanned.uuid);
      expect(job?.status).toBe("error");
      expect(job?.error).toContain("password-protected");
      expect(resolveReading(env.stores, scanned.uuid).reading.sha256).toBe(scanned.sha256);

      const errHtml = await (await fetch(`${baseUrl}/admin/readings/${scanned.uuid}`)).text();
      expect(errHtml).toContain("Last OCR run failed:");
      expect(errHtml).toContain("password-protected");

      // When OCR is disabled (ocrPath = null), Run OCR button is hidden and /admin/health shows off
      env.stores.config.ocrPath = null;
      const offHtml = await (await fetch(`${baseUrl}/admin/readings/${scanned.uuid}`)).text();
      expect(offHtml).not.toContain("Run OCR now");
      const healthOff = await (await fetch(`${baseUrl}/admin/health`)).text();
      expect(healthOff).toContain("<dt>Local OCR</dt><dd><code>off</code></dd>");
    } finally {
      await waitForOcrJob(scanned.uuid);
      await new Promise<void>((r) => srv.close(() => r()));
      env.cleanup();
    }
  });

  it("surfaces public catalogue snapshot refresh failures in the OCR job result and warning banner", async () => {
    const env = makeTestEnv();
    const ocrPdfFixture = join(env.dir, "ocr-pub.pdf");
    writeFileSync(ocrPdfFixture, makePdf([["Recognized OCR text for public snapshot test."]]));
    const fakeOcr = writeFakeOcr(
      env.dir,
      "pub-ocrmypdf.mjs",
      `
import { copyFileSync } from "node:fs";
const args = process.argv.slice(2);
if (args.includes("--version")) { console.log("16.0.0"); process.exit(0); }
copyFileSync(${JSON.stringify(ocrPdfFixture)}, args[args.length - 1]);
`,
    );
    const badPublicTarget = join(env.dir, "public-db-dir");
    mkdirSync(badPublicTarget, { recursive: true });
    env.stores.config.ocrPath = fakeOcr;
    env.stores.config.public = {
      level: "catalogue",
      title: "Readings",
      url: "https://readings.majerus.us",
      holdings: null,
      links: [],
      file: badPublicTarget,
      port: 8001,
      excludeTags: ["private"],
    };

    const scanned = ingestFile(env.stores.data, env.stores.config.filesDir, {
      bytes: makePdf([[""]]),
      filename: "scan-pub-fail.pdf",
      sourceKind: "upload",
      title: "Scan With Public Failure",
    });
    await indexReadings(env.stores.data, env.stores.index, { filesDir: env.stores.config.filesDir });

    const srv = createHttpServer(env.stores);
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const baseUrl = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;

    try {
      const startRes = await fetch(`${baseUrl}/admin/readings/${scanned.uuid}/ocr`, {
        method: "POST",
        redirect: "manual",
        headers: { origin: baseUrl, "content-type": "application/x-www-form-urlencoded" },
        body: "",
      });
      expect(startRes.status).toBe(303);

      const job = await waitForOcrJob(scanned.uuid);
      expect(job?.status).toBe("done");
      expect(job?.public_error).toBeTruthy();
      expect(job?.message).toContain("Public catalogue refresh failed:");

      const detailHtml = await (await fetch(`${baseUrl}/admin/readings/${scanned.uuid}`)).text();
      expect(detailHtml).toContain('<div class="banner warn">');
      expect(detailHtml).toContain("Public catalogue refresh failed:");
    } finally {
      await waitForOcrJob(scanned.uuid);
      await new Promise<void>((r) => srv.close(() => r()));
      env.cleanup();
    }
  });
});
