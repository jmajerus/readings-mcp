import { afterAll, describe, expect, it } from "vitest";
import { extractHtml } from "../src/extract/html.js";
import { extractMarkdown } from "../src/extract/markdown.js";
import { extractWithPandoc } from "../src/extract/pandoc.js";
import { extractReading } from "../src/extract/index.js";
import { renderPdfPage, stopPdfWorkers } from "../src/pdf.js";
import { makePandocDoc, makePdf } from "./fixtures.js";

afterAll(async () => {
  await stopPdfWorkers();
});

describe("multi-format extractors", () => {
  it("extracts HTML / SingleFile metadata, Readability body, outline, and 1-based paraNum", () => {
    const html = `<!--
 Page saved with SingleFile
 url: https://example.org/essays/quiet-tools
 saved date: Thu Dec 17 2026 00:00:00 GMT
-->
<!doctype html>
<html>
<head>
  <title>Quiet Tools | Example Review</title>
  <meta property="og:title" content="On Quiet Tools" />
  <meta property="og:site_name" content="Example Review" />
  <meta property="article:published_time" content="2025-03-14T10:00:00Z" />
  <meta name="author" content="Jane Doe" />
  <link rel="canonical" href="https://example.org/essays/quiet-tools" />
  <script type="application/ld+json">
    {"@context":"https://schema.org","@type":"BlogPosting","headline":"On Quiet Tools","author":{"@type":"Person","name":"Jane Doe"},"datePublished":"2025-03-14","publisher":{"@type":"Organization","name":"Example Review"}}
  </script>
</head>
<body>
  <nav><a href="/">Home</a> <a href="/about">About</a></nav>
  <article>
    <h1>On Quiet Tools</h1>
    <p>Good software gets out of the reader's way and lets an argument breathe across long sessions of attentive study.</p>
    <h2>Why Locators Matter</h2>
    <p>When a web essay has no printed page numbers, stable section headings and paragraph counts prevent fabricated page citations.</p>
    <p>Every paragraph carries its own sequential body index so quotes remain anchored even after minor layout shifts.</p>
  </article>
  <footer>Subscribe to our newsletter</footer>
</body>
</html>`;

    const res = extractHtml(Buffer.from(html, "utf8"));
    expect(res.pageKind).toBe("location");
    expect(res.metadata.title).toBe("On Quiet Tools");
    expect(res.metadata.authors).toEqual([{ family: "Doe", given: "Jane" }]);
    expect(res.metadata.year).toBe(2025);
    expect(res.metadata.date).toBe("2025-03-14");
    expect(res.metadata.venue).toBe("Example Review");
    expect(res.metadata.url).toBe("https://example.org/essays/quiet-tools");
    expect(res.metadata.itemType).toBe("blogPost");

    expect(res.outline.some((o) => o.title === "Why Locators Matter")).toBe(true);
    const bodyPages = res.pages.filter((p) => p.paraNum !== null);
    expect(bodyPages.length).toBeGreaterThanOrEqual(3);
    expect(bodyPages[0].paraNum).toBe(1);
    expect(bodyPages[1].paraNum).toBe(2);
    expect(bodyPages[2].paraNum).toBe(3);
    expect(bodyPages[1].section).toContain("Why Locators Matter");
  });

  it("extracts Markdown frontmatter, headings, inline stripping, and paraNum", () => {
    const md = `---
title: Notes on Institutional Memory
authors:
  - Ursula K. Le Guin
  - Herbert Simon
date: 2024-11-02
venue: Personal Notebook
url: https://notes.example.org/memory
---

# Introduction

Institutions preserve **craft knowledge** through [living archives](https://example.org) rather than static binders.

## Field Observations

> Archives fail quietly when no one verifies their links.

The second body paragraph stays cleanly numbered.
`;
    const res = extractMarkdown(Buffer.from(md, "utf8"));
    expect(res.pageKind).toBe("location");
    expect(res.metadata.title).toBe("Notes on Institutional Memory");
    expect(res.metadata.authors).toHaveLength(2);
    expect(res.metadata.authors?.[0]).toEqual({ family: "Guin", given: "Ursula K. Le" });
    expect(res.metadata.year).toBe(2024);
    expect(res.metadata.venue).toBe("Personal Notebook");

    expect(res.outline.map((o) => o.path)).toEqual(["Introduction", "Introduction › Field Observations"]);
    const headings = res.pages.filter((p) => p.paraNum === null);
    const paras = res.pages.filter((p) => p.paraNum !== null);
    expect(headings).toHaveLength(2);
    expect(paras.map((p) => p.paraNum)).toEqual([1, 2, 3]);
    expect(paras[0].text).toBe("Institutions preserve craft knowledge through living archives rather than static binders.");
    expect(paras[1].section).toBe("Introduction › Field Observations");
  });

  it("extracts DOCX and EPUB via Pandoc --sandbox", () => {
    const md = `# Chapter One

First paragraph of the document with clear prose.

## Deeper Section

Second paragraph under the deeper section heading.
`;
    const docx = makePandocDoc(md, "docx", "Sample DOCX Reading");
    const docxRes = extractWithPandoc(docx, "docx");
    expect(docxRes.pageKind).toBe("location");
    expect(docxRes.outline.map((o) => o.path)).toEqual(["Chapter One", "Chapter One › Deeper Section"]);
    const docxBody = docxRes.pages.filter((p) => p.paraNum !== null);
    expect(docxBody.map((p) => p.paraNum)).toEqual([1, 2]);
    expect(docxBody[1].section).toBe("Chapter One › Deeper Section");

    const epub = makePandocDoc(md, "epub", "Sample EPUB Reading");
    const epubRes = extractWithPandoc(epub, "epub");
    expect(epubRes.pageKind).toBe("location");
    expect(epubRes.metadata.title).toBe("Sample EPUB Reading");
    expect(epubRes.outline.some((o) => o.title === "Deeper Section")).toBe(true);
    expect(epubRes.pages.some((p) => p.text.includes("Second paragraph under the deeper section heading."))).toBe(true);
  });

  it("extracts PDF pages via worker thread and renders PNG", async () => {
    const pdf = makePdf(
      [
        ["The opening page discusses urban transit networks and municipal planning across mid-sized cities."],
        ["The second page turns to fare integration and regional governance models."],
      ],
      { firstFolio: 82, head: "Transit Planning" },
    );
    const extracted = await extractReading(pdf, "pdf");
    expect(extracted.pageKind).toBe("page");
    expect(extracted.pages).toHaveLength(2);
    expect(extracted.pages[0].text).toContain("urban transit networks");

    const rendered = await renderPdfPage(pdf, 1, 1.5);
    expect(rendered.width).toBeGreaterThan(100);
    expect(rendered.height).toBeGreaterThan(100);
    // PNG magic header after base64 decode
    const pngBytes = Buffer.from(rendered.png, "base64");
    expect(pngBytes[0]).toBe(0x89);
    expect(pngBytes[1]).toBe(0x50);
  });
});
