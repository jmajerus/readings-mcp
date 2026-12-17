import type { AddressInfo } from "node:net";
import { afterAll, describe, expect, it } from "vitest";
import { ingestFile } from "../src/files.js";
import { indexReadings } from "../src/indexer.js";
import { stopPdfWorkers } from "../src/pdf.js";
import { resolveReading } from "../src/readings.js";
import { createHttpServer } from "../src/server.js";
import { makePdf, makeTestEnv } from "./fixtures.js";

afterAll(async () => {
  await stopPdfWorkers();
});

describe("Stage 3: Admin UI, metadata/Zotero/label editors, and @jmajerus/reader", () => {
  it("serves all admin tabs, filters readings, edits metadata/Zotero/labels, archives, and serves Reader pages for PDF + unpaginated formats", async () => {
    const env = makeTestEnv();
    const pdfIng = ingestFile(env.stores.data, env.stores.config.filesDir, {
      bytes: makePdf([
        ["Chapter Four opens with an empirical study of coastal lighthouses."],
        ["Fresnel lenses concentrated oil-lamp beams across the North Atlantic."],
      ]),
      filename: "lighthouse-ch4.pdf",
      sourceKind: "cli",
      title: "Lighthouse Chapter",
      coverage: "excerpt",
      excerptRange: "ch. 4, pp. 82-83",
    });
    const mdIng = ingestFile(env.stores.data, env.stores.config.filesDir, {
      bytes: Buffer.from(`---
title: Quiet Essays on Bridges
author: Ada Lovelace
date: 2025-04-12
venue: Engineering Weekly
---

# Suspension Spans

Cable tension distributes loads evenly across both towers.

## Anchors

Granite anchorages resist horizontal pull for centuries.
`, "utf8"),
      filename: "bridges.md",
      sourceKind: "cli",
    });
    await indexReadings(env.stores.data, env.stores.index, { filesDir: env.stores.config.filesDir });

    // Seed a Zotero book item in the mirror to test linking from the UI
    env.stores.index.prepare(
      "INSERT INTO zotero_items (key, version, item_type, title, creators, year, citekey, trashed, data) VALUES ('SHELF001', 1, 'book', 'North Atlantic Beacons', '[]', 1998, 'stevenson1998beacons', 0, '{}')",
    ).run();

    const srv = createHttpServer(env.stores);
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const { port } = srv.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${port}`;
    const sameOriginHeaders = {
      origin: baseUrl,
      "content-type": "application/x-www-form-urlencoded",
    };

    try {
      // 1. Root redirect + favicon + all operational admin tabs
      const root = await fetch(`${baseUrl}/`, { redirect: "manual" });
      expect(root.status).toBe(302);
      expect(root.headers.get("location")).toBe("/admin");

      const fav = await fetch(`${baseUrl}/favicon.svg`);
      expect(fav.status).toBe(200);
      expect(fav.headers.get("content-type")).toContain("image/svg+xml");

      for (const route of ["/admin", "/admin/readings", "/admin/intake", "/admin/sync", "/admin/changes", "/admin/health", "/admin/about"]) {
        const r = await fetch(`${baseUrl}${route}`);
        expect(r.status, `GET ${route}`).toBe(200);
        const body = await r.text();
        expect(body).toContain("readings-mcp");
      }

      // 2. Readings filter (format=pdf & FTS query)
      const onlyPdf = await fetch(`${baseUrl}/admin/readings?format=pdf&coverage=excerpt`);
      const onlyPdfHtml = await onlyPdf.text();
      expect(onlyPdfHtml).toContain("Lighthouse Chapter");
      expect(onlyPdfHtml).not.toContain("Quiet Essays on Bridges");

      const ftsSearch = await fetch(`${baseUrl}/admin/readings?q=Granite+anchorages`);
      const ftsHtml = await ftsSearch.text();
      expect(ftsHtml).toContain("Quiet Essays on Bridges");
      expect(ftsHtml).not.toContain("Lighthouse Chapter");

      // 3. Reading detail + sameOrigin guard + metadata edit
      const detail = await fetch(`${baseUrl}/admin/readings/${pdfIng.uuid}`);
      expect(detail.status).toBe(200);
      expect(await detail.text()).toContain("PDF Page Labels");

      const blockedEdit = await fetch(`${baseUrl}/admin/readings/${pdfIng.uuid}/edit`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ title: "Blocked" }).toString(),
      });
      expect(blockedEdit.status).toBe(403);

      const editRes = await fetch(`${baseUrl}/admin/readings/${pdfIng.uuid}/edit`, {
        method: "POST",
        redirect: "manual",
        headers: sameOriginHeaders,
        body: new URLSearchParams({
          title: "Lighthouse Chapter (Edited)",
          authors: "Alan Stevenson",
          year: "1850",
          venue: "North Atlantic Beacons",
          item_type: "bookSection",
          coverage: "excerpt",
          excerpt_range: "ch. 4, pp. 82–83",
          notes: "Scanned from library copy.",
        }).toString(),
      });
      expect(editRes.status).toBe(303);
      const afterEdit = resolveReading(env.stores, pdfIng.uuid);
      expect(afterEdit.effective.title).toBe("Lighthouse Chapter (Edited)");
      expect(afterEdit.reading.notes).toBe("Scanned from library copy.");

      // 4. Link to parent shelf book & pin citekey via /zotero
      const linkRes = await fetch(`${baseUrl}/admin/readings/${pdfIng.uuid}/zotero`, {
        method: "POST",
        redirect: "manual",
        headers: sameOriginHeaders,
        body: new URLSearchParams({ action: "link", zotero_key: "SHELF001", relation: "excerpt_of" }).toString(),
      });
      expect(linkRes.status).toBe(303);
      expect(resolveReading(env.stores, pdfIng.uuid).effective.parentZotero?.key).toBe("SHELF001");

      // 5. Reader HTML + pages JSON (PDF before and after label pinning, and Markdown unpaginated)
      const readPdf = await fetch(`${baseUrl}/admin/readings/${pdfIng.uuid}/read`);
      expect(readPdf.status).toBe(200);
      expect(readPdf.headers.get("content-security-policy")).toContain("script-src 'sha256-");

      const pdfPagesBefore = await (await fetch(`${baseUrl}/admin/readings/${pdfIng.uuid}/pages?start=1&count=4`)).json() as {
        page_kind: string;
        page_count: number;
        pages: { page: number; label: string | null; text: string }[];
      };
      expect(pdfPagesBefore.page_kind).toBe("page");
      expect(pdfPagesBefore.page_count).toBe(2);
      // Unpinned "file" PDF must send label: null
      expect(pdfPagesBefore.pages[0].label).toBeNull();

      // Pin PDF labels starting at 82 via UI endpoint
      const pinRes = await fetch(`${baseUrl}/admin/readings/${pdfIng.uuid}/labels`, {
        method: "POST",
        redirect: "manual",
        headers: sameOriginHeaders,
        body: new URLSearchParams({ mode: "pin", file_page: "1", page_label: "82" }).toString(),
      });
      expect(pinRes.status).toBe(303);

      const pdfPagesAfter = await (await fetch(`${baseUrl}/admin/readings/${pdfIng.uuid}/pages?start=1&count=4`)).json() as {
        pages: { page: number; label: string | null }[];
      };
      expect(pdfPagesAfter.pages.map((p) => p.label)).toEqual(["82", "83"]);

      // Unpaginated Markdown Reader pages
      const mdPages = await (await fetch(`${baseUrl}/admin/readings/${mdIng.uuid}/pages`)).json() as {
        page_kind: string;
        outline: { title: string; page: number }[];
        pages: { page: number; label: string | null; separator_before?: string | null; text: string }[];
      };
      expect(mdPages.page_kind).toBe("location");
      expect(mdPages.outline.map((o) => o.title)).toEqual(["Suspension Spans", "Anchors"]);
      expect(mdPages.pages.every((p) => p.label === null)).toBe(true);
      expect(mdPages.pages.some((p) => p.separator_before === "\n\n")).toBe(true);

      // 6. POST /admin/sync runs refresh & logs in refresh_runs
      const syncRes = await fetch(`${baseUrl}/admin/sync`, {
        method: "POST",
        redirect: "manual",
        headers: sameOriginHeaders,
        body: "",
      });
      expect(syncRes.status).toBe(303);
      expect(await (await fetch(`${baseUrl}/admin/sync`)).text()).toContain("admin");

      // 7. Archive reading removes it from active list & index
      const archRes = await fetch(`${baseUrl}/admin/readings/${mdIng.uuid}/archive`, {
        method: "POST",
        redirect: "manual",
        headers: sameOriginHeaders,
        body: "",
      });
      expect(archRes.status).toBe(303);
      expect((await fetch(`${baseUrl}/admin/readings/${mdIng.uuid}`)).status).toBe(404);
      expect(await (await fetch(`${baseUrl}/admin/changes`)).text()).toContain("reading_archived");
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
      env.cleanup();
    }
  });
});
