import { afterAll, describe, expect, it } from "vitest";
import { ingestFile } from "../src/files.js";
import { indexReadings } from "../src/indexer.js";
import { stopPdfWorkers } from "../src/pdf.js";
import {
  ToolError,
  citePassage,
  commitPin,
  pinCitekey,
  pinPageLabels,
  readReading,
  readingOutline,
  readingsFeed,
  readingsStatus,
  renderReadingPage,
  resolveReading,
  searchReadings,
} from "../src/readings.js";
import { syncZoteroMirror } from "../src/zotero.js";
import { makePdf, makeTestEnv } from "./fixtures.js";

afterAll(async () => {
  await stopPdfWorkers();
});

describe("readings ingest, indexing, search, cite, labels, and Zotero sync", () => {
  it("deduplicates by SHA-256, indexes PDF + Markdown, enforces unpaginated-locators invariant, and supports label pinning", async () => {
    const env = makeTestEnv();
    try {
      const pdfBytes = makePdf([
        ["Chapter Four opens with an empirical study of coastal lighthouses along the North Atlantic shoreline."],
        ["Fresnel lenses transformed nineteenth-century maritime navigation by concentrating oil-lamp beams."],
      ]);
      const ing1 = ingestFile(env.stores.data, env.stores.config.filesDir, {
        bytes: pdfBytes,
        filename: "lighthouses-ch4.pdf",
        sourceKind: "cli",
        title: "Coastal Lighthouses (Ch. 4)",
        authors: [{ family: "Stevenson", given: "Alan" }],
        year: 1850,
        coverage: "excerpt",
        excerptRange: "ch. 4, pp. 82-83",
      });
      expect(ing1.deduplicated).toBe(false);

      // Re-ingesting identical bytes deduplicates cleanly
      const ingDup = ingestFile(env.stores.data, env.stores.config.filesDir, {
        bytes: pdfBytes,
        filename: "duplicate-copy.pdf",
        sourceKind: "upload",
      });
      expect(ingDup.deduplicated).toBe(true);
      expect(ingDup.uuid).toBe(ing1.uuid);

      const mdBytes = Buffer.from(`---
title: Field Notes on Lenses
author: Clara Barton
date: 2025-05-01
venue: Optical Journal
---

# Optics Overview

Prismatic rings bend stray rays into a coherent horizontal beam.

## Maintenance

Keepers trimmed wicks every four hours through winter storms.
`, "utf8");
      const ingMd = ingestFile(env.stores.data, env.stores.config.filesDir, {
        bytes: mdBytes,
        filename: "optics.md",
        sourceKind: "cli",
      });

      const idx1 = await indexReadings(env.stores.data, env.stores.index, {
        filesDir: env.stores.config.filesDir,
      });
      expect(idx1.indexed).toBe(2);
      expect(idx1.errors).toEqual([]);

      // Second pass skips unchanged files
      const idx2 = await indexReadings(env.stores.data, env.stores.index, {
        filesDir: env.stores.config.filesDir,
      });
      expect(idx2.indexed).toBe(0);
      expect(idx2.skipped).toBe(2);

      // Search finds FTS5 matches across formats
      const search = searchReadings(env.stores, { query: "Fresnel lenses" });
      expect(search.results).toHaveLength(1);
      expect(search.has_more).toBe(false);
      const hit = search.results[0] as Record<string, unknown>;
      expect(hit.reading).toBe(ing1.key);
      expect(hit.file_page).toBe(2);
      expect(hit.snippet).toContain("«");
      // Unpinned PDF with no folios has label_source = "file" -> MUST NOT expose file_page as page_label!
      expect(hit.label_source).toBe("file");
      expect(hit.page_label).toBeNull();

      // reading limits the search to one reading; offset/has_more page through hits
      expect(searchReadings(env.stores, { query: "Fresnel lenses", reading: ingMd.key }).results).toHaveLength(0);
      const browse = searchReadings(env.stores, { limit: 1 });
      expect(browse.has_more).toBe(true);
      expect((browse as { next_offset?: number }).next_offset).toBe(1);
      expect(searchReadings(env.stores, { limit: 1, offset: 1 }).has_more).toBe(false);

      // cite_passage on unpinned "file" PDF MUST return page_label: null
      const unpinnedCite = await citePassage(env.stores, {
        reading: ing1.key,
        quote: "Fresnel lenses transformed nineteenth-century maritime navigation",
      });
      expect(unpinnedCite.position?.label_source).toBe("file");
      expect(unpinnedCite.position?.page_label).toBeNull();
      expect(unpinnedCite.position?.end_page_label).toBeNull();
      expect(unpinnedCite.position?.file_page).toBe(2);
      expect(unpinnedCite.anchor?.file_page).toBe(2);
      // Never a page locator for file labels
      expect(unpinnedCite.locator?.label).not.toBe("page");
      expect(unpinnedCite.warnings?.some((w) => w.includes("only file positions"))).toBe(true);

      // Pin printed page labels starting at 82 -> now page 2 is p. 83!
      const pinned = pinPageLabels(env.stores, {
        reading: ing1.key,
        ranges: [{ file_page: 1, page_label: "82" }],
        actor: "test",
      });
      expect(pinned.reading).toBe(ing1.key);
      expect(pinned.label_source).toBe("pinned");
      expect(pinned.sample).toEqual([
        { file_page: 1, page_label: "82" },
        { file_page: 2, page_label: "83" },
      ]);

      const pinnedCite = await citePassage(env.stores, {
        reading: ing1.key,
        quote: "Fresnel lenses transformed nineteenth-century maritime navigation",
      });
      expect(pinnedCite.position?.label_source).toBe("pinned");
      expect(pinnedCite.position?.page_label).toBe("83");
      expect(pinnedCite.locator).toEqual({ label: "page", locator: "83" });
      expect(pinnedCite.locator_text).toBe("p. 83");

      // Positional cite_passage, as papers-mcp takes it: a page_label range
      const byLabels = await citePassage(env.stores, { reading: ing1.key, page_label: "82", end_page_label: "83" });
      expect(byLabels.locator).toEqual({ label: "page", locator: "82–83" });
      expect(byLabels.locator_text).toBe("pp. 82–83");
      expect(byLabels.anchor).toBeUndefined();

      // Read by printed page label
      const readByLabel = readReading(env.stores, { reading: ing1.key, page_label: "83" });
      expect(readByLabel.pages).toHaveLength(1);
      expect(readByLabel.pages[0].file_page).toBe(2);
      expect(readByLabel.pages[0].page_label).toBe("83");

      // Pin unpaginated -> label_source becomes "unpaginated", page_label returns to null
      const unpag = pinPageLabels(env.stores, { reading: ing1.key, unpaginated: true });
      expect(unpag.label_source).toBe("unpaginated");
      const unpagCite = await citePassage(env.stores, {
        reading: ing1.key,
        quote: "Fresnel lenses transformed nineteenth-century maritime navigation",
      });
      expect(unpagCite.position?.page_label).toBeNull();
      expect(unpagCite.locator?.label).not.toBe("page");

      // Clear pin -> reverts to "file"
      const cleared = pinPageLabels(env.stores, { reading: ing1.key, clear: true });
      expect(cleared.label_source).toBe("file");

      // Markdown reading: unpaginated, section + para_num locator
      const mdOutline = readingOutline(env.stores, ingMd.key);
      expect(mdOutline.title).toBe("Field Notes on Lenses");
      expect(mdOutline.label_source).toBe("unpaginated");
      expect(mdOutline.page_kind).toBe("location");
      expect(mdOutline.reading).toBe(ingMd.key);
      expect(mdOutline.page_labels.source).toBe("unpaginated");

      const mdSection = readReading(env.stores, { reading: ingMd.key, section: "Maintenance" });
      expect(mdSection.pages.some((p) => p.text.includes("Keepers trimmed wicks"))).toBe(true);

      const mdCite = await citePassage(env.stores, {
        reading: ingMd.key,
        quote: "Keepers trimmed wicks every four hours",
      });
      expect(mdCite.position?.label_source).toBe("unpaginated");
      expect(mdCite.position?.page_label).toBeNull();
      expect(mdCite.position?.section).toBe("Optics Overview › Maintenance");
      expect(mdCite.position?.paragraph).toBe(2);
      // quote-mcp's ladder: the deepest section title, as quote-mcp's structuralLocator gives it
      expect(mdCite.locator).toEqual({ label: "section", locator: "Maintenance" });
      expect(mdCite.locator_text).toBe("sec. Maintenance");

      // By paragraph: read and cite
      const mdPara = readReading(env.stores, { reading: ingMd.key, paragraph: 2 });
      expect(mdPara.pages).toHaveLength(1);
      expect(mdPara.pages[0].paragraph).toBe(2);
      expect(mdPara.pages[0].text).toContain("Keepers trimmed wicks");
      const paraCite = await citePassage(env.stores, { reading: ingMd.key, paragraph: 2 });
      expect(paraCite.position?.file_page).toBe(mdCite.position?.file_page);

      // render_page works on PDF and rejects Markdown
      const png = await renderReadingPage(env.stores, { reading: ing1.key, file_page: 1, scale: 1.25 });
      expect(png.scale).toBe(1.25);
      const pngHeader = Buffer.from(png.pngBase64, "base64");
      expect(pngHeader[0]).toBe(0x89);
      expect(pngHeader[1]).toBe(0x50);
      await expect(renderReadingPage(env.stores, { reading: ingMd.key, file_page: 1 })).rejects.toThrow(ToolError);
    } finally {
      env.cleanup();
    }
  });

  it("syncs Zotero mirror, auto-links Reading-ID, and supports multiple excerpts linked to one book", async () => {
    const env = makeTestEnv();
    try {
      const ch4 = ingestFile(env.stores.data, env.stores.config.filesDir, {
        bytes: Buffer.from("# Chapter 4\n\nFirst excerpt from the shelf book.", "utf8"),
        filename: "book-ch4.md",
        sourceKind: "cli",
        title: "Chapter 4 Excerpt",
        coverage: "excerpt",
        excerptRange: "ch. 4, pp. 80-95",
      });
      const ch9 = ingestFile(env.stores.data, env.stores.config.filesDir, {
        bytes: Buffer.from("# Chapter 9\n\nSecond excerpt from the same shelf book.", "utf8"),
        filename: "book-ch9.md",
        sourceKind: "cli",
        title: "Chapter 9 Excerpt",
        coverage: "excerpt",
        excerptRange: "ch. 9, pp. 210-228",
      });
      const essay = ingestFile(env.stores.data, env.stores.config.filesDir, {
        bytes: Buffer.from("# Essay\n\nStandalone web essay.", "utf8"),
        filename: "essay.md",
        sourceKind: "cli",
      });

      // Mock holdings-mcp's Zotero proxy
      const mockFetch: typeof fetch = async (input) => {
        const url = String(input);
        if (url.includes("/items/top")) {
          return new Response(
            JSON.stringify([
              {
                key: "BOOK1234",
                version: 10,
                data: {
                  itemType: "book",
                  title: "The Craft of Printing",
                  creators: [{ creatorType: "author", firstName: "Elizabeth", lastName: "Eisenstein" }],
                  date: "1979",
                  publisher: "Cambridge University Press",
                  citationKey: "eisenstein1979craft",
                },
              },
              {
                key: "ESSAY567",
                version: 11,
                data: {
                  itemType: "blogPost",
                  title: "A Standalone Web Essay",
                  creators: [{ creatorType: "author", firstName: "Robin", lastName: "Sloan" }],
                  date: "2025-02-10",
                  blogTitle: "Notes",
                  citationKey: "sloan2025standalone",
                  extra: `Reading-ID: ${essay.key}`,
                },
              },
            ]),
            {
              status: 200,
              headers: { "content-type": "application/json", "last-modified-version": "11", "total-results": "2" },
            },
          );
        }
        if (url.includes("/collections")) {
          return new Response(
            JSON.stringify([{ key: "COL00001", data: { name: "Readings MCP/Staging", parentCollection: false } }]),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(JSON.stringify({ items: [] }), { status: 200 });
      };

      const sync = await syncZoteroMirror(env.stores.data, env.stores.index, {
        apiBase: "http://mock-holdings/zotero",
        library: "users/827407",
        fetchFn: mockFetch,
      });
      expect(sync.upserted).toBe(2);
      expect(sync.linked).toBe(1);
      expect(sync.toVersion).toBe(11);

      // Essay auto-linked via `Reading-ID:` in Extra and resolves by Zotero citekey
      const resolvedEssay = resolveReading(env.stores, "sloan2025standalone");
      expect(resolvedEssay.reading.uuid).toBe(essay.uuid);
      expect(resolvedEssay.effective.title).toBe("A Standalone Web Essay");
      expect(resolvedEssay.effective.citekeySource).toBe("zotero");

      // Link both excerpts to the same parent book via relation = 'excerpt_of'
      pinCitekey(env.stores, { reading: ch4.key, zotero_key: "BOOK1234", relation: "excerpt_of" });
      pinCitekey(env.stores, { reading: ch9.key, zotero_key: "BOOK1234", relation: "excerpt_of" });

      // Resolving by parent book key detects ambiguity and directs caller to reading:<uuid>
      expect(() => resolveReading(env.stores, "BOOK1234")).toThrow(/Multiple readings link to Zotero item BOOK1234/);
      // Each excerpt resolves cleanly by its own reading:<uuid> and inherits parent book metadata
      const r4 = resolveReading(env.stores, ch4.key);
      expect(r4.effective.venue).toBe("The Craft of Printing");
      expect(r4.effective.year).toBe(1979);
      expect(r4.effective.itemType).toBe("bookSection");

      // The feed says how each link was made: Reading-ID in Extra, or pinned
      await indexReadings(env.stores.data, env.stores.index, { filesDir: env.stores.config.filesDir });
      const feed = readingsFeed(env.stores).payload.readings;
      expect(feed.find((r) => r.reading_uuid === essay.uuid)?.zotero?.matched_by).toBe("reading_id");
      expect(feed.find((r) => r.reading_uuid === ch4.uuid)?.zotero).toMatchObject({ key: "BOOK1234", relation: "excerpt_of", matched_by: "pinned" });

      // A linked chapter is cited as its book: cite_passage names the book's citekey and never says to file the chapter
      const chCite = await citePassage(env.stores, { reading: ch4.key, file_page: 1 });
      expect(chCite.book).toEqual({ zotero: "zotero:users/827407/BOOK1234", citekey: "eisenstein1979craft", title: "The Craft of Printing" });
      expect(chCite.warnings?.join(" ")).toMatch(/cite the book \(citekey "eisenstein1979craft"/);
      expect(chCite.warnings?.join(" ")).not.toMatch(/file_reading/);
      const essayCite = await citePassage(env.stores, { reading: essay.key, file_page: 1 });
      expect(essayCite).not.toHaveProperty("book");

      // Status reports counts cleanly
      const st = readingsStatus(env.stores);
      expect(st.readings).toBe(3);
      expect(st.linked_to_zotero).toBe(3);
      expect(st.zotero.version).toBe(11);
    } finally {
      env.cleanup();
    }
  });
  it("pin_citekey commits filing: refreshes the mirror and reports zotero_state as corpus-mcp does", async () => {
    const env = makeTestEnv({ READINGS_ZOTERO_API: "http://mock-holdings/zotero", READINGS_HOLDINGS_URL: "http://mock-holdings" });
    try {
      const essay = ingestFile(env.stores.data, env.stores.config.filesDir, {
        bytes: Buffer.from("# Essay\n\nA web essay about lighthouses.", "utf8"),
        filename: "essay.md",
        sourceKind: "cli",
      });
      const chapter = ingestFile(env.stores.data, env.stores.config.filesDir, {
        bytes: Buffer.from("# Chapter 4\n\nA scanned chapter.", "utf8"),
        filename: "ch4.md",
        sourceKind: "cli",
        coverage: "excerpt",
        excerptRange: "chap. 4",
      });

      // What the mirror holds changes between pins: first the new item without a citekey, then with one.
      let version = 1;
      let essayItem: Record<string, unknown> = { itemType: "blogPost", title: "Lighthouses", creators: [] };
      const refreshes: string[] = [];
      env.stores.fetchFn = async (input, init) => {
        const url = String(input);
        if (url.endsWith("/api/refresh")) {
          refreshes.push(init?.method ?? "GET");
          return new Response("{}", { status: 200 });
        }
        if (url.includes("/items/top")) {
          return new Response(JSON.stringify([
            { key: "ESSAY001", version, data: essayItem },
            { key: "BOOK0001", version, data: { itemType: "book", title: "Signal Towers", creators: [], citationKey: "stevenson1950signal" } },
          ]), { status: 200, headers: { "content-type": "application/json", "last-modified-version": String(version), "total-results": "2" } });
        }
        return new Response("[]", { status: 200, headers: { "content-type": "application/json" } });
      };

      // Linked, but Zotero's item has no citekey yet: citekey_differs, saying to set citation_key.
      const first = await commitPin(env.stores, { reading: essay.key, zotero_key: "ESSAY001", citekey: "doe2025lighthouses" });
      expect(refreshes).toEqual(["POST"]);
      expect(first).toMatchObject({ zotero_state: "citekey_differs", zotero: { key: "ESSAY001", relation: "same", matched_by: "pinned" } });
      expect((first as unknown as { zotero_note: string }).zotero_note).toContain("citation_key");

      // After zotero_update_item (citation_key + Reading-ID in Extra): matched, by reading_id.
      version = 2;
      essayItem = { ...essayItem, citationKey: "doe2025lighthouses", extra: `Reading-ID: ${essay.key}` };
      const second = await commitPin(env.stores, { reading: essay.key, zotero_key: "ESSAY001", citekey: "doe2025lighthouses" });
      expect(second).toMatchObject({ zotero_state: "matched", zotero_note: null, zotero: { citekey: "doe2025lighthouses", matched_by: "reading_id" } });

      // An excerpt matches its shelf book whatever the book's citekey.
      const excerpt = await commitPin(env.stores, { reading: chapter.key, zotero_key: "BOOK0001", relation: "excerpt_of" });
      expect(excerpt).toMatchObject({ zotero_state: "matched", zotero: { key: "BOOK0001", relation: "excerpt_of" } });

      // An item the mirror doesn't have: not_matched, and the pin stands.
      const missing = await commitPin(env.stores, { reading: essay.key, unlink_zotero_key: "ESSAY001" });
      expect(missing).not.toHaveProperty("zotero_state");
      const ghost = await commitPin(env.stores, { reading: essay.key, zotero_key: "GHOST001" });
      expect(ghost).toMatchObject({ zotero_state: "not_matched" });
      expect(resolveReading(env.stores, essay.key).effective.links.some((l) => l.zotero_key === "GHOST001")).toBe(true);
    } finally {
      env.cleanup();
    }

    const off = makeTestEnv();
    try {
      const r = ingestFile(off.stores.data, off.stores.config.filesDir, { bytes: Buffer.from("# A\n\nB.", "utf8"), filename: "a.md", sourceKind: "cli" });
      expect(await commitPin(off.stores, { reading: r.key, citekey: "a2025a" })).toMatchObject({ zotero_state: "not_checked" });
    } finally {
      off.cleanup();
    }
  });
});
