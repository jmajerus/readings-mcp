import type { AddressInfo } from "node:net";
import { afterAll, describe, expect, it } from "vitest";
import { ingestFile } from "../src/files.js";
import { fileReading, intakeWorklist } from "../src/filing.js";
import { paperlessStatus, pollPaperless } from "../src/paperless.js";
import { stopPdfWorkers } from "../src/pdf.js";
import { citePassage, readingsStatus, resolveReading, searchReadings } from "../src/readings.js";
import { refresh } from "../src/refresh.js";
import { createHttpServer } from "../src/server.js";
import { makePdf, makeTestEnv } from "./fixtures.js";

afterAll(async () => {
  await stopPdfWorkers();
});

interface MockPaperlessDoc {
  id: number;
  title: string;
  correspondent: number | null;
  document_type: number | null;
  created_date: string;
  modified: string;
  archive_checksum: string;
  archive_serial_number: number | null;
  archived_file_name: string;
  tags: number[];
  pdfBytes: Uint8Array;
}

function makeMockPaperlessFetch(opts: {
  expectedToken: string;
  expectedOrigin: string;
  tags: { id: number; name: string }[];
  docTypes: { id: number; name: string }[];
  correspondents: { id: number; name: string }[];
  docs: MockPaperlessDoc[];
  pageSize?: number;
  proxyNextOrigin?: string;
}) {
  const requests: string[] = [];
  const downloads: number[] = [];

  const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
    const urlStr = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const u = new URL(urlStr);
    if (u.origin !== opts.expectedOrigin) {
      throw new Error(`Token leak guard: unexpected origin ${u.origin}`);
    }
    const headers = new Headers(init?.headers);
    if (headers.get("authorization") !== `Token ${opts.expectedToken}`) {
      return new Response("Unauthorized", { status: 401 });
    }
    requests.push(`${u.pathname}${u.search}`);

    if (u.pathname === "/api/tags/") {
      return Response.json({ count: opts.tags.length, next: null, results: opts.tags });
    }
    if (u.pathname === "/api/document_types/") {
      return Response.json({ count: opts.docTypes.length, next: null, results: opts.docTypes });
    }
    if (u.pathname === "/api/correspondents/") {
      return Response.json({ count: opts.correspondents.length, next: null, results: opts.correspondents });
    }
    if (u.pathname === "/api/documents/") {
      const tagFilter = u.searchParams.get("tags__id__all");
      const typeFilter = u.searchParams.get("document_type__id");
      const filtered = opts.docs.filter((d) => {
        if (tagFilter && !d.tags.includes(Number(tagFilter))) return false;
        if (typeFilter && d.document_type !== Number(typeFilter)) return false;
        return true;
      });
      const pageSize = opts.pageSize ?? 100;
      const page = Math.max(1, Number(u.searchParams.get("page") ?? "1"));
      const slice = filtered.slice((page - 1) * pageSize, page * pageSize);
      let next: string | null = null;
      if (page * pageSize < filtered.length) {
        const nextParams = new URLSearchParams(u.searchParams);
        nextParams.set("page", String(page + 1));
        const nextOrigin = opts.proxyNextOrigin ?? u.origin;
        next = `${nextOrigin}/api/documents/?${nextParams.toString()}`;
      }
      return Response.json({
        count: filtered.length,
        next,
        results: slice.map(({ pdfBytes: _omit, ...meta }) => meta),
      });
    }

    const mDl = /^\/api\/documents\/(\d+)\/download\/$/.exec(u.pathname);
    if (mDl) {
      const id = Number(mDl[1]);
      downloads.push(id);
      const doc = opts.docs.find((d) => d.id === id);
      if (!doc) return new Response("Not found", { status: 404 });
      return new Response(Buffer.from(doc.pdfBytes), {
        status: 200,
        headers: { "content-type": "application/pdf" },
      });
    }

    return new Response("Not found", { status: 404 });
  }) as typeof fetch;

  return { fetchFn, requests, downloads };
}

describe("Stage 4: Paperless-ngx scan intake & shelf-book excerpt workflow", () => {
  it("no-ops cleanly when unconfigured and refuses unfiltered polling when tag/doc_type is missing", async () => {
    const env = makeTestEnv();
    try {
      const offRes = await pollPaperless(env.stores);
      expect(offRes.configured).toBe(false);
      expect(paperlessStatus(env.stores).configured).toBe(false);

      const mock = makeMockPaperlessFetch({
        expectedToken: "secret-ro-token",
        expectedOrigin: "http://paperless.test",
        tags: [{ id: 1, name: "other-tag" }],
        docTypes: [{ id: 2, name: "Invoice" }],
        correspondents: [],
        docs: [],
      });
      env.stores.config.paperless = {
        url: "http://paperless.test",
        token: "secret-ro-token",
        tag: "reading",
      };
      env.stores.fetchFn = mock.fetchFn;

      const missingTag = await pollPaperless(env.stores);
      expect(missingTag.configured).toBe(true);
      expect(missingTag.error).toContain('tag "reading" not found');
      // Must never have hit /api/documents/ unfiltered!
      expect(mock.requests.some((r) => r.startsWith("/api/documents/"))).toBe(false);
      expect(paperlessStatus(env.stores).error).toContain('tag "reading" not found');
    } finally {
      env.cleanup();
    }
  });

  it("polls filtered paginated docs safely, archives OCR PDF/A, deduplicates, stays idempotent across rebuilds/archives, and handles per-doc errors", async () => {
    const env = makeTestEnv();
    const pdf1 = makePdf([
      ["Chapter Four examines coastal signal towers in nineteenth-century Scotland."],
      ["Iron lanterns with catoptric reflectors replaced coal braziers."],
    ]);
    const pdf2 = makePdf([
      ["Appendix B collects archival harbor soundings from 1842."],
    ]);
    const dupPdf = makePdf([
      ["Already uploaded manually before Paperless polling ran."],
    ]);

    // Pre-ingest dupPdf via CLI to test SHA-256 deduplication across sources
    const existingManual = ingestFile(env.stores.data, env.stores.config.filesDir, {
      bytes: dupPdf,
      filename: "manual.pdf",
      sourceKind: "cli",
      title: "Manual Copy",
    });

    const docs: MockPaperlessDoc[] = [
      {
        id: 101,
        title: "Signal Towers Chapter 4",
        correspondent: 10,
        document_type: 5,
        created_date: "1998-06-15",
        modified: "2026-12-17T10:00:00Z",
        archive_checksum: "md5-101",
        archive_serial_number: 42,
        archived_file_name: "101-signal-towers.pdf",
        tags: [7],
        pdfBytes: pdf1,
      },
      {
        id: 102,
        title: "Harbor Soundings Appendix",
        correspondent: null,
        document_type: 5,
        created_date: "1842-01-01",
        modified: "2026-12-17T10:01:00Z",
        archive_checksum: "md5-102",
        archive_serial_number: null,
        archived_file_name: "102-soundings.pdf",
        tags: [7],
        pdfBytes: pdf2,
      },
      {
        id: 103,
        title: "Duplicate Manual PDF",
        correspondent: 10,
        document_type: 5,
        created_date: "2024-03-01",
        modified: "2026-12-17T10:02:00Z",
        archive_checksum: "md5-103",
        archive_serial_number: null,
        archived_file_name: "103-dup.pdf",
        tags: [7],
        pdfBytes: dupPdf,
      },
      {
        id: 104,
        title: "Still Processing OCR",
        correspondent: null,
        document_type: 5,
        created_date: "2026-12-17",
        modified: "2026-12-17T10:03:00Z",
        archive_checksum: "md5-104",
        archive_serial_number: null,
        archived_file_name: "104-bad.pdf",
        tags: [7],
        // Even an HTML error page that mentions "%PDF-" in its body must be rejected as non-PDF
        pdfBytes: Buffer.from("<html><body>Error: expected %PDF-1.4 archive</body></html>", "utf8"),
      },
      {
        id: 999,
        title: "Unrelated Tax Return",
        correspondent: null,
        document_type: 9,
        created_date: "2026-04-15",
        modified: "2026-12-17T10:04:00Z",
        archive_checksum: "md5-999",
        archive_serial_number: null,
        archived_file_name: "999-tax.pdf",
        tags: [1],
        pdfBytes: pdf2,
      },
    ];

    const mock = makeMockPaperlessFetch({
      expectedToken: "ro-token-xyz",
      expectedOrigin: "http://paperless.test",
      tags: [
        { id: 1, name: "finance" },
        { id: 7, name: "Reading" },
      ],
      docTypes: [
        { id: 5, name: "Book Excerpt" },
        { id: 9, name: "Tax" },
      ],
      correspondents: [{ id: 10, name: "Robert Stevenson" }],
      docs,
      pageSize: 2,
      // Simulate reverse proxy returning an internal host in `next` — must rewrite safely to expectedOrigin!
      proxyNextOrigin: "http://internal-untrusted-host:9999",
    });

    env.stores.config.paperless = {
      url: "http://paperless.test",
      token: "ro-token-xyz",
      tag: "reading",
      docType: "book excerpt",
    };
    env.stores.fetchFn = mock.fetchFn;

    try {
      // 1. Run via refresh() so Paperless polling + indexing + refresh_runs logging are all exercised together
      const summary = await refresh(env.stores, { trigger: "test", skipZotero: true, skipUploads: true });
      expect(summary.paperless.configured).toBe(true);
      expect(summary.paperless.polled).toBe(4);
      expect(summary.paperless.ingested).toBe(2);
      expect(summary.paperless.deduplicated).toBe(1);
      expect(summary.paperless.errors).toHaveLength(1);
      expect(summary.paperless.errors[0].paperless_id).toBe(104);
      expect(mock.downloads).toEqual([101, 102, 103, 104]);

      // Verify FTS indexed OCR text from doc 101
      const hits = searchReadings(env.stores, { query: "catoptric reflectors" });
      expect(hits.results).toHaveLength(1);
      expect(hits.results[0].title).toBe("Signal Towers Chapter 4");
      const doc101Uuid = (hits.results[0].reading as string).replace(/^reading:/, "");
      const doc101 = resolveReading(env.stores, doc101Uuid);
      expect(doc101.reading.source_kind).toBe("paperless");
      expect(doc101.reading.source_ref).toBe("paperless:101");
      expect(doc101.reading.year).toBe(1998);
      expect(doc101.reading.date).toBe("1998-06-15");
      expect(doc101.reading.notes).toContain("Paperless #101");
      expect(doc101.reading.notes).toContain("ASN 42");
      expect(doc101.effective.authors[0]?.family).toBe("Stevenson");

      // Duplicate doc 103 linked to existing manual UUID in paperless_docs
      const row103 = env.stores.index.prepare("SELECT reading_uuid FROM paperless_docs WHERE paperless_id = 103").get() as {
        reading_uuid: string;
      };
      expect(row103.reading_uuid).toBe(existingManual.uuid);

      // Worklist flags Paperless scans for review and exposes Paperless errors
      const wl = intakeWorklist(env.stores, { source_kind: "paperless" });
      expect(wl.readings).toHaveLength(2);
      expect(wl.readings.every((r) => r.needs_review)).toBe(true);
      expect(wl.paperless.configured).toBe(true);
      expect(wl.paperless.docs_total).toBe(4);
      expect(wl.paperless.errors_count).toBe(1);
      expect(wl.paperless_errors).toHaveLength(1);
      expect(readingsStatus(env.stores).paperless.docs_total).toBe(4);

      // Verify refresh_runs persisted per-doc error text (so /admin/sync does not show green ok)
      const firstRun = env.stores.index
        .prepare("SELECT failed, error FROM refresh_runs ORDER BY id DESC LIMIT 1")
        .get() as { failed: number; error: string | null };
      expect(firstRun.failed).toBe(1);
      expect(firstRun.error).toContain("paperless:104");

      // Verify /admin/health and /admin/sync surface the per-document Paperless failure
      const diagSrv = createHttpServer(env.stores);
      await new Promise<void>((r) => diagSrv.listen(0, "127.0.0.1", r));
      try {
        const diagPort = (diagSrv.address() as AddressInfo).port;
        const hHtml = await (await fetch(`http://127.0.0.1:${diagPort}/admin/health`)).text();
        expect(hHtml).toContain("1 scan error(s)");
        expect(hHtml).toContain("1 error(s)");
        const sHtml = await (await fetch(`http://127.0.0.1:${diagPort}/admin/sync`)).text();
        expect(sHtml).toContain("paperless:104");
      } finally {
        await new Promise<void>((r) => diagSrv.close(() => r()));
      }

      // 2. Re-poll is idempotent: docs 101, 102, 103 are NOT re-downloaded; only failed doc 104 retries
      mock.downloads.length = 0;
      const repoll = await pollPaperless(env.stores, { skipIndex: true });
      expect(repoll.skipped).toBe(3);
      expect(repoll.ingested).toBe(0);
      expect(mock.downloads).toEqual([104]);

      // 3. Simulate index.db wipe (clear paperless_docs) + archive BOTH doc 101 (paperless) AND
      // existingManual (CLI reading that doc 103 SHA-deduplicated onto) -> neither is re-downloaded or resurrected!
      env.stores.data.prepare("UPDATE readings SET status = 'archived' WHERE uuid IN (?, ?)").run(doc101Uuid, existingManual.uuid);
      env.stores.index.prepare("DELETE FROM paperless_docs").run();
      // Remove doc 104 from Paperless filter to verify pruning too
      docs.splice(
        docs.findIndex((d) => d.id === 104),
        1,
      );
      mock.downloads.length = 0;
      const afterWipe = await pollPaperless(env.stores, { skipIndex: true });
      // 101 (archived paperless), 102 (active paperless), and 103 (archived SHA-deduplicated via data.intake) all skipped!
      expect(afterWipe.skipped).toBe(3);
      expect(afterWipe.deduplicated).toBe(0);
      expect(afterWipe.ingested).toBe(0);
      expect(mock.downloads).toEqual([]);
      // Neither 101 nor the deduplicated manual reading was resurrected
      expect(env.stores.data.prepare("SELECT status FROM readings WHERE uuid = ?").pluck().get(doc101Uuid)).toBe("archived");
      expect(env.stores.data.prepare("SELECT status FROM readings WHERE uuid = ?").pluck().get(existingManual.uuid)).toBe("archived");
      expect(env.stores.data.prepare("SELECT COUNT(*) FROM readings WHERE status = 'active'").pluck().get()).toBe(1);
      // Doc 104 was pruned from paperless_docs
      expect(env.stores.index.prepare("SELECT COUNT(*) FROM paperless_docs WHERE paperless_id = 104").pluck().get()).toBe(0);
    } finally {
      env.cleanup();
    }
  });

  it("supports one-step shelf-book excerpt setup on /admin/intake and hides Paperless token on /admin/health", async () => {
    const env = makeTestEnv();
    const pdfBytes = makePdf([
      ["Chapter Four introduces the northern lighthouse commissioners."],
      ["Bell Rock masonry withstood winter gales for two centuries."],
    ]);

    const mock = makeMockPaperlessFetch({
      expectedToken: "super-secret-paperless-token",
      expectedOrigin: "http://paperless.test",
      tags: [{ id: 3, name: "reading" }],
      docTypes: [],
      correspondents: [{ id: 1, name: "Alan Stevenson" }],
      docs: [
        {
          id: 201,
          title: "Bell Rock Chapter 4",
          correspondent: 1,
          document_type: null,
          created_date: "1848-01-01",
          modified: "2026-12-17T11:00:00Z",
          archive_checksum: "md5-201",
          archive_serial_number: 7,
          archived_file_name: "bell-rock-ch4.pdf",
          tags: [3],
          pdfBytes,
        },
      ],
    });

    env.stores.config.paperless = {
      url: "http://paperless.test",
      token: "super-secret-paperless-token",
      tag: "reading",
    };
    env.stores.fetchFn = mock.fetchFn;

    // Seed parent shelf book in Zotero mirror
    env.stores.index
      .prepare(
        "INSERT INTO zotero_items (key, version, item_type, title, creators, year, citekey, trashed, data) VALUES ('BOOK1848', 1, 'book', 'Account of the Skerryvore Lighthouse', '[]', 1848, 'stevenson1848skerryvore', 0, '{}')",
      )
      .run();

    await pollPaperless(env.stores);
    const scanUuid = (env.stores.index.prepare("SELECT reading_uuid FROM paperless_docs WHERE paperless_id = 201").pluck().get() as string);
    // Prepare a standalone filing first to verify converting to shelf-book excerpt releases the prepared filing cleanly
    fileReading(env.stores, { readings: [scanUuid] });

    const srv = createHttpServer(env.stores);
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const { port } = srv.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${port}`;
    const sameOriginHeaders = {
      origin: baseUrl,
      "content-type": "application/x-www-form-urlencoded",
    };

    try {
      // 1. /admin/intake renders quick shelf-book excerpt form + parent book datalist
      const intakeHtml = await (await fetch(`${baseUrl}/admin/intake`)).text();
      expect(intakeHtml).toContain("Paperless Scans · Quick Shelf-Book Excerpt");
      expect(intakeHtml).toContain("Bell Rock Chapter 4");
      expect(intakeHtml).toContain("BOOK1848");
      expect(intakeHtml).not.toContain("super-secret-paperless-token");

      // 2. /admin/health displays Paperless-ngx status without leaking the API token
      const healthHtml = await (await fetch(`${baseUrl}/admin/health`)).text();
      expect(healthHtml).toContain("http://paperless.test");
      expect(healthHtml).toContain("tag: reading");
      expect(healthHtml).not.toContain("super-secret-paperless-token");

      // 3. Cross-origin POST to /admin/intake/excerpt is rejected
      const blocked = await fetch(`${baseUrl}/admin/intake/excerpt`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ reading: scanUuid, excerpt_range: "ch. 4" }).toString(),
      });
      expect(blocked.status).toBe(403);

      // 3b. Invalid page_label and invalid/non-book/trashed parent Zotero keys fail upfront without mutating
      env.stores.index
        .prepare(
          "INSERT INTO zotero_items (key, version, item_type, title, creators, year, citekey, trashed, data) VALUES ('ART12345', 1, 'magazineArticle', 'Some Article', '[]', 2024, 'art2024', 0, '{}'), ('TRASH001', 1, 'book', 'Trashed Book', '[]', 2020, 'trash2020', 1, '{}')",
        )
        .run();

      const badBodies: Record<string, string>[] = [
        { reading: scanUuid, excerpt_range: "chap. 4", zotero_key: "BOOK1848", file_page: "1", page_label: "not-a-label" },
        { reading: scanUuid, excerpt_range: "chap. 4", zotero_key: "NOEXIST1" },
        { reading: scanUuid, excerpt_range: "chap. 4", zotero_key: "ART12345" },
        { reading: scanUuid, excerpt_range: "chap. 4", zotero_key: "TRASH001" },
      ];
      for (const badBody of badBodies) {
        const badRes = await fetch(`${baseUrl}/admin/intake/excerpt`, {
          method: "POST",
          redirect: "manual",
          headers: sameOriginHeaders,
          body: new URLSearchParams(badBody).toString(),
        });
        expect(badRes.status).toBe(303);
        expect(badRes.headers.get("location")).toContain("error=");
        const unchanged = resolveReading(env.stores, scanUuid);
        expect(unchanged.reading.coverage).toBe("full");
        expect(unchanged.effective.links).toHaveLength(0);
      }

      // 4. One-step excerpt setup: sets coverage='excerpt', links parent book, pins printed page 82, clears review
      const res = await fetch(`${baseUrl}/admin/intake/excerpt`, {
        method: "POST",
        redirect: "manual",
        headers: sameOriginHeaders,
        body: new URLSearchParams({
          reading: scanUuid,
          excerpt_range: "chap. 4, pp. 82–83",
          zotero_key: "BOOK1848",
          file_page: "1",
          page_label: "82",
        }).toString(),
      });
      expect(res.status).toBe(303);
      expect(res.headers.get("location")).toContain("notice=");

      const updated = resolveReading(env.stores, scanUuid);
      expect(updated.reading.coverage).toBe("excerpt");
      expect(updated.reading.excerpt_range).toBe("chap. 4, pp. 82–83");
      expect(updated.effective.parentZotero?.key).toBe("BOOK1848");
      expect(updated.file?.label_source).toBe("pinned");

      // Cite a passage on page 2 -> must return pinned printed page "83"
      const cited = await citePassage(env.stores, {
        reading: scanUuid,
        quote: "Bell Rock masonry withstood winter gales",
      });
      expect(cited.position?.page_label).toBe("83");
      expect(cited.position?.label_source).toBe("pinned");
      expect(cited.locator_text).toBe("p. 83");

      // Review flag cleared and reading no longer sits in unlinked Paperless scans
      const wlAfter = intakeWorklist(env.stores, { source_kind: "paperless" });
      expect(wlAfter.counts.review).toBe(0);
      expect(wlAfter.readings).toHaveLength(0);
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
      env.cleanup();
    }
  });

  it("rejects pagination that drops filter params or loops, preserves cache, and counts global Paperless errors in refresh_runs and /admin/sync", async () => {
    const env = makeTestEnv();
    env.stores.config.paperless = {
      url: "http://paperless.test",
      token: "tok",
      tag: "reading",
    };

    // Seed a cached paperless_docs row to verify error paths never prune the cache
    env.stores.index
      .prepare(
        "INSERT INTO paperless_docs (paperless_id, title, tags, checked_at) VALUES (55, 'Cached Scan', '[\"reading\"]', '2026-12-17T00:00:00Z')",
      )
      .run();

    // 1. Pagination `next` drops required `tags__id__all=7` filter -> must error and never fetch page 2
    let page2Fetched = false;
    env.stores.fetchFn = (async (input: string | URL | Request) => {
      const u = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
      if (u.pathname === "/api/tags/") return Response.json({ results: [{ id: 7, name: "reading" }], next: null });
      if (u.pathname === "/api/document_types/") return Response.json({ results: [], next: null });
      if (u.pathname === "/api/correspondents/") return Response.json({ results: [], next: null });
      if (u.pathname === "/api/documents/") {
        if (u.searchParams.get("page") === "2") page2Fetched = true;
        return Response.json({
          results: [],
          next: "http://paperless.test/api/documents/?page=2",
        });
      }
      return new Response("Not found", { status: 404 });
    }) as typeof fetch;

    const dropped = await pollPaperless(env.stores, { skipIndex: true });
    expect(dropped.error).toContain("dropped or altered required filter");
    expect(page2Fetched).toBe(false);
    expect(env.stores.index.prepare("SELECT COUNT(*) FROM paperless_docs WHERE paperless_id = 55").pluck().get()).toBe(1);

    // 2. Pagination loop (`next` repeats current URL) -> must error and preserve cache
    env.stores.fetchFn = (async (input: string | URL | Request) => {
      const u = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
      if (u.pathname === "/api/tags/") return Response.json({ results: [{ id: 7, name: "reading" }], next: null });
      if (u.pathname === "/api/document_types/") return Response.json({ results: [], next: null });
      if (u.pathname === "/api/correspondents/") return Response.json({ results: [], next: null });
      if (u.pathname === "/api/documents/") {
        return Response.json({
          results: [],
          next: u.toString(),
        });
      }
      return new Response("Not found", { status: 404 });
    }) as typeof fetch;

    const looped = await pollPaperless(env.stores, { skipIndex: true });
    expect(looped.error).toContain("pagination loop");
    expect(env.stores.index.prepare("SELECT COUNT(*) FROM paperless_docs WHERE paperless_id = 55").pluck().get()).toBe(1);

    // 3. Global Paperless failure is counted in refresh_runs.failed and surfaced in POST /admin/sync redirect
    const srv = createHttpServer(env.stores);
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const { port } = srv.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${port}`;
    try {
      const syncRes = await fetch(`${baseUrl}/admin/sync`, {
        method: "POST",
        redirect: "manual",
        headers: { origin: baseUrl, "content-type": "application/x-www-form-urlencoded" },
        body: "",
      });
      expect(syncRes.status).toBe(303);
      const loc = decodeURIComponent(syncRes.headers.get("location") ?? "");
      expect(loc).toContain("errors 1");
      expect(loc).toContain("error=");
      expect(loc).toContain("pagination loop");

      const runRow = env.stores.index
        .prepare("SELECT failed, error FROM refresh_runs ORDER BY id DESC LIMIT 1")
        .get() as { failed: number; error: string | null };
      expect(runRow.failed).toBe(1);
      expect(runRow.error).toContain("pagination loop");
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
      env.cleanup();
    }
  });
});
