import type { AddressInfo } from "node:net";
import { afterAll, describe, expect, it } from "vitest";
import { anchorChanges, storeAnchor, verifyPassage } from "../src/anchors.js";
import { keysTaken } from "../src/citekeys.js";
import { now } from "../src/db.js";
import { formatAuthorsForInput, parseAuthorName, splitAuthorsInput } from "../src/extract/types.js";
import { ingestFile } from "../src/files.js";
import { fileReading, filingIdent, intakeWorklist } from "../src/filing.js";
import { indexReadings } from "../src/indexer.js";
import { stopPdfWorkers } from "../src/pdf.js";
import { readingsStatus, resolveReading } from "../src/readings.js";
import { refresh } from "../src/refresh.js";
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

      // 2. Readings filter (format=pdf & FTS query) + Pages column header
      const onlyPdf = await fetch(`${baseUrl}/admin/readings?format=pdf&coverage=excerpt`);
      const onlyPdfHtml = await onlyPdf.text();
      expect(onlyPdfHtml).toContain('<th class="num">Pages</th>');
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

      // 8. Archiving a linked reading excludes it from readingsStatus().linked_to_zotero (no negative unlinked count)
      expect(readingsStatus(env.stores).linked_to_zotero).toBe(1);
      const archLinked = await fetch(`${baseUrl}/admin/readings/${pdfIng.uuid}/archive`, {
        method: "POST",
        redirect: "manual",
        headers: sameOriginHeaders,
        body: "",
      });
      expect(archLinked.status).toBe(303);
      const stAfter = readingsStatus(env.stores);
      expect(stAfter.readings).toBe(0);
      expect(stAfter.linked_to_zotero).toBe(0);
      expect(stAfter.unlinked).toBe(0);
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
      env.cleanup();
    }
  });

  it("serializes forced refreshes behind in-flight syncs and coalesces queued forced refreshes", async () => {
    const env = makeTestEnv();
    let activeFetches = 0;
    let maxConcurrent = 0;
    let firstBlocked = false;
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((r) => {
      releaseFirst = r;
    });

    env.stores.config.zotero.apiBase = "http://zotero.test/zotero";
    env.stores.fetchFn = (async () => {
      activeFetches += 1;
      maxConcurrent = Math.max(maxConcurrent, activeFetches);
      if (!firstBlocked) {
        firstBlocked = true;
        await firstGate;
      }
      activeFetches -= 1;
      return new Response("[]", { status: 200, headers: { "last-modified-version": "1" } });
    }) as typeof fetch;

    try {
      const p1 = refresh(env.stores, { trigger: "timer", skipUploads: true });
      await Promise.resolve();
      expect(activeFetches).toBe(1);

      const p2 = refresh(env.stores, { trigger: "admin", force: true, skipUploads: true });
      const p3 = refresh(env.stores, { trigger: "admin", force: true, skipUploads: true });

      // Forced refresh must not enter fetchFn while p1 is still in flight
      await Promise.resolve();
      expect(activeFetches).toBe(1);
      expect(maxConcurrent).toBe(1);

      releaseFirst();
      const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
      expect(r1.trigger).toBe("timer");
      expect(r2.trigger).toBe("admin");
      expect(r3).toBe(r2);
      expect(maxConcurrent).toBe(1);

      const runCount = Number(env.stores.index.prepare("SELECT COUNT(*) FROM refresh_runs").pluck().get());
      expect(runCount).toBe(2);
    } finally {
      env.cleanup();
    }
  });

  it("blocks archiving while a Zotero filing is sending or stalled, and releases citekey on prepared archive", async () => {
    const env = makeTestEnv();
    const ing = ingestFile(env.stores.data, env.stores.config.filesDir, {
      bytes: Buffer.from("---\ntitle: Careful Filing\nauthor: Grace Hopper\ndate: 2024-05-01\n---\n\nCompilers translate specifications.\n", "utf8"),
      filename: "careful.md",
      sourceKind: "cli",
    });
    await indexReadings(env.stores.data, env.stores.index, { filesDir: env.stores.config.filesDir });

    const prep = fileReading(env.stores, { readings: [ing.uuid] });
    expect(prep.readings[0].action).toBe("prepared");
    const ident = filingIdent(ing.uuid);
    const reservedKey = String(prep.readings[0].citekey);
    expect(keysTaken(env.stores).has(reservedKey.toLowerCase())).toBe(true);

    const srv = createHttpServer(env.stores);
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const { port } = srv.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${port}`;
    const sameOriginHeaders = { origin: baseUrl, "content-type": "application/x-www-form-urlencoded" };

    try {
      // 1. In-flight sending blocks archive
      env.stores.data.prepare("UPDATE intake SET status = 'sending', updated_at = ? WHERE ident = ?").run(now(), ident);
      const resSending = await fetch(`${baseUrl}/admin/readings/${ing.uuid}/archive`, {
        method: "POST",
        redirect: "manual",
        headers: sameOriginHeaders,
        body: "",
      });
      expect(resSending.status).toBe(303);
      expect(resSending.headers.get("location")).toContain("error=");
      expect(resolveReading(env.stores, ing.uuid).reading.status).toBe("active");

      // 2. Stalled blocks archive
      env.stores.data.prepare("UPDATE intake SET status = 'stalled', updated_at = ? WHERE ident = ?").run(now(), ident);
      const resStalled = await fetch(`${baseUrl}/admin/readings/${ing.uuid}/archive`, {
        method: "POST",
        redirect: "manual",
        headers: sameOriginHeaders,
        body: "",
      });
      expect(resStalled.status).toBe(303);
      expect(resStalled.headers.get("location")).toContain("error=");
      expect(resolveReading(env.stores, ing.uuid).reading.status).toBe("active");

      // 3. Prepared can be archived and releases its reserved citekey
      env.stores.data.prepare("UPDATE intake SET status = 'prepared', updated_at = ? WHERE ident = ?").run(now(), ident);
      const resPrepared = await fetch(`${baseUrl}/admin/readings/${ing.uuid}/archive`, {
        method: "POST",
        redirect: "manual",
        headers: sameOriginHeaders,
        body: "",
      });
      expect(resPrepared.status).toBe(303);
      expect(resPrepared.headers.get("location")).toContain("/admin/readings?notice=");
      expect(keysTaken(env.stores).has(reservedKey.toLowerCase())).toBe(false);
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
      env.cleanup();
    }
  });

  it("does not truncate FTS search results in /admin/readings at 500 matches", async () => {
    const env = makeTestEnv();
    const ts = now();
    const insertReading = env.stores.data.prepare(`
      INSERT INTO readings (uuid, status, item_type, title, authors, format, sha256, file_path, bytes, source_kind, created_at, updated_at)
      VALUES (?, 'active', 'webpage', ?, '[]', 'md', ?, ?, 10, 'cli', ?, ?)
    `);
    const insertFile = env.stores.index.prepare(`
      INSERT INTO files (reading_uuid, sha256, format, status, page_count, page_kind, label_source, text_chars, checked_at, indexed_at)
      VALUES (?, ?, 'md', 'indexed', 1, 'location', 'unpaginated', 24, ?, ?)
    `);
    const insertPassage = env.stores.index.prepare(
      "INSERT INTO passages (text, reading_uuid, page_index) VALUES (?, ?, 0)",
    );

    const totalMatches = 505;
    env.stores.data.transaction(() => {
      for (let i = 0; i < totalMatches; i++) {
        const uuid = `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`;
        const sha = String(i).padStart(64, "0");
        insertReading.run(uuid, `Reading Item ${i}`, sha, `00/${sha}.md`, ts, ts);
      }
    })();
    env.stores.index.transaction(() => {
      for (let i = 0; i < totalMatches; i++) {
        const uuid = `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`;
        const sha = String(i).padStart(64, "0");
        insertFile.run(uuid, sha, ts, ts);
        insertPassage.run(`distinctivequasarword body ${i}`, uuid);
      }
    })();

    const srv = createHttpServer(env.stores);
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const { port } = srv.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      const res = await fetch(`${baseUrl}/admin/readings?q=distinctivequasarword&page=11`);
      expect(res.status).toBe(200);
      const html = await res.text();
      expect(html).toContain("Readings (505)");
      expect(html).toContain("Page 11 of 11");
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
      env.cleanup();
    }
  });

  it("does not restore index rows when a reading is archived while indexReadings is mid-extraction", async () => {
    const env = makeTestEnv();
    const pdfIng = ingestFile(env.stores.data, env.stores.config.filesDir, {
      bytes: makePdf([
        ["Transient page text that must not be re-indexed after archiving."],
        ["Second page of the archived PDF."],
      ]),
      filename: "race-archive.pdf",
      sourceKind: "cli",
      title: "Race Archive PDF",
    });

    try {
      // indexReadings synchronously snapshots active readings and suspends at `await extractReading(...)`
      const indexing = indexReadings(env.stores.data, env.stores.index, {
        filesDir: env.stores.config.filesDir,
        force: true,
      });

      // Simulate admin archiving while extraction is in flight
      env.stores.data.prepare("UPDATE readings SET status = 'archived', updated_at = ? WHERE uuid = ?").run(now(), pdfIng.uuid);
      env.stores.index.transaction(() => {
        env.stores.index.prepare("DELETE FROM passages WHERE reading_uuid = ?").run(pdfIng.uuid);
        env.stores.index.prepare("DELETE FROM pages WHERE reading_uuid = ?").run(pdfIng.uuid);
        env.stores.index.prepare("DELETE FROM outline WHERE reading_uuid = ?").run(pdfIng.uuid);
        env.stores.index.prepare("DELETE FROM files WHERE reading_uuid = ?").run(pdfIng.uuid);
      })();

      const summary = await indexing;
      expect(summary.indexed).toBe(0);
      expect(env.stores.index.prepare("SELECT COUNT(*) FROM files WHERE reading_uuid = ?").pluck().get(pdfIng.uuid)).toBe(0);
      expect(env.stores.index.prepare("SELECT COUNT(*) FROM pages WHERE reading_uuid = ?").pluck().get(pdfIng.uuid)).toBe(0);
      expect(env.stores.index.prepare("SELECT COUNT(*) FROM passages WHERE reading_uuid = ?").pluck().get(pdfIng.uuid)).toBe(0);
    } finally {
      env.cleanup();
    }
  });

  it("immediately orphans anchors and logs an orphaned anchor_change when a reading is archived", async () => {
    const env = makeTestEnv();
    const ing = ingestFile(env.stores.data, env.stores.config.filesDir, {
      bytes: Buffer.from("---\ntitle: Archived Anchor Test\nauthor: Ada Lovelace\n---\n\nCivic institutions depend on shared trust.\n", "utf8"),
      filename: "trust.md",
      sourceKind: "cli",
    });
    await indexReadings(env.stores.data, env.stores.index, { filesDir: env.stores.config.filesDir });

    const ver = verifyPassage(env.stores, { reading: ing.key, text: "Civic institutions depend on shared trust." });
    expect(ver.status).toBe(200);
    const stored = storeAnchor(env.stores, { quote_id: 77, anchor: (ver.body as { anchor: unknown }).anchor });
    expect(stored.status).toBe(201);

    const srv = createHttpServer(env.stores);
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const { port } = srv.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      const archRes = await fetch(`${baseUrl}/admin/readings/${ing.uuid}/archive`, {
        method: "POST",
        redirect: "manual",
        headers: { origin: baseUrl, "content-type": "application/x-www-form-urlencoded" },
        body: "",
      });
      expect(archRes.status).toBe(303);

      // Anchor is immediately orphaned without waiting for refresh()
      const status = env.stores.data.prepare("SELECT status FROM anchors WHERE quote_id = 77").pluck().get();
      expect(status).toBe("orphaned");

      const changes = anchorChanges(env.stores, "0").body as { changes: { quote_id: number; kind: string; status: string | null }[] };
      expect(changes.changes.some((c) => c.quote_id === 77 && c.kind === "orphaned" && c.status === "orphaned")).toBe(true);

      const quotesHtml = await (await fetch(`${baseUrl}/admin/quotes`)).text();
      expect(quotesHtml).toContain("1 orphaned");
      expect(quotesHtml).toContain(">orphaned<");
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
      env.cleanup();
    }
  });

  it("parses institutional authors, round-trips explicit {literal} authors in admin UI, and infers year from date", async () => {
    expect(parseAuthorName("Native American Rights Fund")).toEqual({ literal: "Native American Rights Fund" });
    expect(parseAuthorName("The New York Times")).toEqual({ literal: "The New York Times" });
    expect(parseAuthorName("{Amnesty International}")).toEqual({ literal: "Amnesty International" });
    expect(parseAuthorName('"World Bank, Development Research Group"')).toEqual({ literal: "World Bank, Development Research Group" });
    expect(parseAuthorName("Theodor Adorno")).toEqual({ family: "Adorno", given: "Theodor" });

    expect(formatAuthorsForInput([{ literal: "Native American Rights Fund" }])).toBe("Native American Rights Fund");
    expect(formatAuthorsForInput([{ literal: "Amnesty International" }])).toBe("{Amnesty International}");
    expect(formatAuthorsForInput([{ literal: "World Bank, Development Research Group" }])).toBe("{World Bank, Development Research Group}");
    expect(formatAuthorsForInput([{ literal: "Department of Health; Social Division" }, { family: "Doe", given: "Jane" }])).toBe(
      "{Department of Health; Social Division}; Jane Doe",
    );
    expect(splitAuthorsInput("{Department of Health; Social Division}; Jane Doe")).toEqual([
      "{Department of Health; Social Division}",
      "Jane Doe",
    ]);

    const env = makeTestEnv();
    const ing = ingestFile(env.stores.data, env.stores.config.filesDir, {
      bytes: Buffer.from("---\ntitle: Peacemaking Protocols of the Haudenosaunee people\n---\n\nConsensus protocols.\n", "utf8"),
      filename: "narf.md",
      sourceKind: "cli",
    });
    await indexReadings(env.stores.data, env.stores.index, { filesDir: env.stores.config.filesDir });

    const srv = createHttpServer(env.stores);
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const baseUrl = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
    const headers = { origin: baseUrl, "content-type": "application/x-www-form-urlencoded" };

    try {
      // Save with institutional author and date only (blank year -> inferred 2016)
      const save1 = await fetch(`${baseUrl}/admin/readings/${ing.uuid}/edit`, {
        method: "POST",
        redirect: "manual",
        headers,
        body: new URLSearchParams({
          title: "Peacemaking Protocols of the Haudenosaunee people",
          authors: "Native American Rights Fund",
          date: "2016-04-01",
          year: "",
        }).toString(),
      });
      expect(save1.status).toBe(303);
      const r1 = resolveReading(env.stores, ing.uuid);
      expect(r1.effective.authors).toEqual([{ literal: "Native American Rights Fund" }]);
      expect(r1.effective.year).toBe(2016);
      expect(r1.effective.citekey).toBe("narf2016peacemaking");

      // Explicit {Amnesty International} preserves literal status cleanly across edit display and re-save
      const save2 = await fetch(`${baseUrl}/admin/readings/${ing.uuid}/edit`, {
        method: "POST",
        redirect: "manual",
        headers,
        body: new URLSearchParams({
          title: "Peacemaking Protocols of the Haudenosaunee people",
          authors: "{Amnesty International}",
          date: "2016",
          year: "2016",
        }).toString(),
      });
      expect(save2.status).toBe(303);
      expect(resolveReading(env.stores, ing.uuid).effective.authors).toEqual([{ literal: "Amnesty International" }]);

      const detailHtml = await (await fetch(`${baseUrl}/admin/readings/${ing.uuid}`)).text();
      expect(detailHtml).toContain('value="{Amnesty International}"');
      expect(detailHtml).toContain("Amnesty International · 2016");

      // Semicolon inside {...} literal author survives admin form save and re-display intact
      const save3 = await fetch(`${baseUrl}/admin/readings/${ing.uuid}/edit`, {
        method: "POST",
        redirect: "manual",
        headers,
        body: new URLSearchParams({
          title: "Peacemaking Protocols of the Haudenosaunee people",
          authors: "{Department of Health; Social Division}; Jane Doe",
          date: "2016",
          year: "2016",
        }).toString(),
      });
      expect(save3.status).toBe(303);
      expect(resolveReading(env.stores, ing.uuid).effective.authors).toEqual([
        { literal: "Department of Health; Social Division" },
        { family: "Doe", given: "Jane" },
      ]);
      const detailSemiHtml = await (await fetch(`${baseUrl}/admin/readings/${ing.uuid}`)).text();
      expect(detailSemiHtml).toContain('value="{Department of Health; Social Division}; Jane Doe"');
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
      env.cleanup();
    }
  });

  it("surfaces no_text PDFs with OCR guidance across overview, readings filter, detail page, and intake", async () => {
    const env = makeTestEnv();
    env.stores.config.paperless = {
      url: "http://paperless-ngx.localdomain:8000",
      token: "test-token",
      tag: "reading",
    };

    const scanned = ingestFile(env.stores.data, env.stores.config.filesDir, {
      bytes: makePdf([[""]]),
      filename: "scanned-essay.pdf",
      sourceKind: "upload",
      title: "Scanned Book Chapter",
    });
    const emptyMd = ingestFile(env.stores.data, env.stores.config.filesDir, {
      bytes: Buffer.from("---\ntitle: Empty Markdown Stub\n---\n\n", "utf8"),
      filename: "empty.md",
      sourceKind: "cli",
    });
    const textReading = ingestFile(env.stores.data, env.stores.config.filesDir, {
      bytes: Buffer.from("---\ntitle: Searchable Essay\n---\n\nReadable prose.\n", "utf8"),
      filename: "searchable.md",
      sourceKind: "cli",
    });
    await indexReadings(env.stores.data, env.stores.index, { filesDir: env.stores.config.filesDir });

    const scannedFile = env.stores.index.prepare("SELECT status FROM files WHERE reading_uuid = ?").pluck().get(scanned.uuid);
    expect(scannedFile).toBe("no_text");
    const emptyMdFile = env.stores.index.prepare("SELECT status FROM files WHERE reading_uuid = ?").pluck().get(emptyMd.uuid);
    expect(emptyMdFile).toBe("no_text");

    const wl = intakeWorklist(env.stores);
    expect(wl.readings.find((r) => r.uuid === scanned.uuid)?.index_status).toBe("no_text");
    expect(wl.readings.find((r) => r.uuid === textReading.uuid)?.index_status).toBe("indexed");

    const srv = createHttpServer(env.stores);
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const baseUrl = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;

    try {
      const overviewHtml = await (await fetch(`${baseUrl}/admin`)).text();
      expect(overviewHtml).toContain("<span>No text</span>");
      expect(overviewHtml).toContain("/admin/readings?index_status=no_text");

      const filteredHtml = await (await fetch(`${baseUrl}/admin/readings?index_status=no_text`)).text();
      expect(filteredHtml).toContain("Scanned Book Chapter");
      expect(filteredHtml).toContain("Empty Markdown Stub");
      expect(filteredHtml).not.toContain("Searchable Essay");
      expect(filteredHtml).toContain("no text");

      const detailHtml = await (await fetch(`${baseUrl}/admin/readings/${scanned.uuid}`)).text();
      expect(detailHtml).toContain("No embedded text layer");
      expect(detailHtml).toContain("Paperless-ngx");
      expect(detailHtml).toContain("<code>reading</code>");

      // Non-PDF no_text reading shows format-specific message, not scanned-PDF / OCR wording
      const emptyMdHtml = await (await fetch(`${baseUrl}/admin/readings/${emptyMd.uuid}`)).text();
      expect(emptyMdHtml).toContain("No extractable text found.");
      expect(emptyMdHtml).toContain("<code>MD</code>");
      expect(emptyMdHtml).not.toContain("scanned images only");
      expect(emptyMdHtml).not.toContain("Paperless-ngx");

      const intakeHtml = await (await fetch(`${baseUrl}/admin/intake`)).text();
      expect(intakeHtml).toContain("Scanned Book Chapter");
      expect(intakeHtml).toContain("no text");
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
      env.cleanup();
    }
  });
});
