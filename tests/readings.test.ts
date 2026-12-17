import { afterAll, describe, expect, it } from "vitest";
import { ingestFile } from "../src/files.js";
import { indexReadings } from "../src/indexer.js";
import { stopPdfWorkers } from "../src/pdf.js";
import {
  ToolError,
  citePassage,
  pinCitekey,
  pinPageLabels,
  readReading,
  readingOutline,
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
      expect(search.total).toBe(1);
      expect(search.results[0].key).toBe(ing1.key);
      expect(search.results[0].matches?.[0].file_page).toBe(2);
      // Unpinned PDF with no folios has label_source = "file" -> MUST NOT expose file_page as page_label!
      expect(search.results[0].label_source).toBe("file");
      expect(search.results[0].matches?.[0].page_label).toBeNull();

      // cite_passage on unpinned "file" PDF MUST return page_label: null
      const unpinnedCite = await citePassage(env.stores, {
        reading: ing1.key,
        quote: "Fresnel lenses transformed nineteenth-century maritime navigation",
      });
      expect(unpinnedCite.anchor.label_source).toBe("file");
      expect(unpinnedCite.anchor.page_label).toBeNull();
      expect(unpinnedCite.anchor.end_page_label).toBeNull();
      expect(unpinnedCite.anchor.start_page).toBe(2);

      // Pin printed page labels starting at 82 -> now page 2 is p. 83!
      const pinned = pinPageLabels(env.stores, {
        reading: ing1.key,
        ranges: [{ file_page: 1, page_label: "82" }],
        actor: "test",
      });
      expect(pinned.label_source).toBe("pinned");
      expect(pinned.sample).toEqual([
        { file_page: 1, page_label: "82" },
        { file_page: 2, page_label: "83" },
      ]);

      const pinnedCite = await citePassage(env.stores, {
        reading: ing1.key,
        quote: "Fresnel lenses transformed nineteenth-century maritime navigation",
      });
      expect(pinnedCite.anchor.label_source).toBe("pinned");
      expect(pinnedCite.anchor.page_label).toBe("83");
      expect(pinnedCite.locator_hint).toBe("p. 83");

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
      expect(unpagCite.anchor.page_label).toBeNull();

      // Clear pin -> reverts to "file"
      const cleared = pinPageLabels(env.stores, { reading: ing1.key, clear: true });
      expect(cleared.label_source).toBe("file");

      // Markdown reading: unpaginated, section + para_num locator
      const mdOutline = readingOutline(env.stores, ingMd.key);
      expect(mdOutline.title).toBe("Field Notes on Lenses");
      expect(mdOutline.label_source).toBe("unpaginated");
      expect(mdOutline.page_kind).toBe("location");

      const mdSection = readReading(env.stores, { reading: ingMd.key, section: "Maintenance" });
      expect(mdSection.pages.some((p) => p.text.includes("Keepers trimmed wicks"))).toBe(true);

      const mdCite = await citePassage(env.stores, {
        reading: ingMd.key,
        quote: "Keepers trimmed wicks every four hours",
      });
      expect(mdCite.anchor.label_source).toBe("unpaginated");
      expect(mdCite.anchor.page_label).toBeNull();
      expect(mdCite.anchor.section).toBe("Optics Overview › Maintenance");
      expect(mdCite.anchor.para_num).toBe(2);
      expect(mdCite.locator_hint).toBe("§ Optics Overview › Maintenance, ¶ 2");

      // render_page works on PDF and rejects Markdown
      const png = await renderReadingPage(env.stores, { reading: ing1.key, file_page: 1, dpi: 96 });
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

      // Status reports counts cleanly
      const st = readingsStatus(env.stores);
      expect(st.readings).toBe(3);
      expect(st.linked_to_zotero).toBe(3);
      expect(st.zotero.version).toBe(11);
    } finally {
      env.cleanup();
    }
  });
});
