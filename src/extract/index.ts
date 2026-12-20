import { EXTRACTOR_VERSION as BASE_PDF_EXTRACTOR_VERSION, sectionPaths } from "@jmajerus/pdf-text";
import type { ReadingFormat } from "../db.js";
import { isFileNameTitle } from "../locators.js";
import { extractPdf } from "../pdf.js";
import { HTML_EXTRACTOR_VERSION, extractHtml } from "./html.js";
import { MARKDOWN_EXTRACTOR_VERSION, extractMarkdown } from "./markdown.js";
import { PANDOC_EXTRACTOR_VERSION, extractWithPandoc } from "./pandoc.js";
import { extractPdfFrontmatter } from "./pdfMeta.js";
import type { ExtractedReading } from "./types.js";

/**
 * Combines @jmajerus/pdf-text's version with readings-mcp's own PDF version: 1 the frontmatter
 * metadata parser, 2 outline titles that are file names dropped, 3 OCR text-health quality and
 * canonical page_transcriptions overlay.
 */
export const PDF_EXTRACTOR_VERSION = BASE_PDF_EXTRACTOR_VERSION * 100 + 3;

export type { ExtractedBlock, ExtractedMetadata, ExtractedOutline, ExtractedReading } from "./types.js";

export function currentExtractorVersion(format: ReadingFormat): number {
  switch (format) {
    case "pdf": return PDF_EXTRACTOR_VERSION;
    case "html": return HTML_EXTRACTOR_VERSION;
    case "md": return MARKDOWN_EXTRACTOR_VERSION;
    case "docx":
    case "epub": return PANDOC_EXTRACTOR_VERSION;
  }
}

type Entry = { ord: number; level: number; title: string; path: string; startPage: number | null };

/**
 * A PDF's outline with entries titled by a file name taken out (a repository's cover page often
 * bookmarks the merged file's temp name), and each page's section path. `outline` keeps the other
 * entries, each path rebuilt from the entries kept above it and its level raised by one for each
 * removed entry above it; a removed entry still ends the section
 * before it, so its pages fall under its kept parents, or no section.
 */
export function cleanOutline(outline: Entry[], pageCount: number): { outline: Entry[]; sections: (string | null)[] } {
  if (!outline.some((o) => isFileNameTitle(o.title))) return { outline, sections: sectionPaths(outline, pageCount) };
  const kept: Entry[] = [];
  const marks: Entry[] = [];
  const stack: { level: number; title: string; drop: boolean }[] = [];
  for (const o of outline) {
    while (stack.length && stack[stack.length - 1].level >= o.level) stack.pop();
    const drop = isFileNameTitle(o.title);
    stack.push({ level: o.level, title: o.title, drop });
    const path = stack.filter((e) => !e.drop).map((e) => e.title).join(" › ");
    marks.push({ ...o, path });
    if (!drop) kept.push({ ...o, ord: kept.length, level: o.level - stack.filter((e) => e.drop).length, path });
  }
  return { outline: kept, sections: sectionPaths(marks, pageCount).map((p) => p || null) };
}

export async function extractReading(
  bytes: Uint8Array,
  format: ReadingFormat,
  options: { pandocPath?: string; sourceUrl?: string | null } = {},
): Promise<ExtractedReading> {
  if (format === "pdf") {
    const doc = await extractPdf(bytes);
    const { outline, sections } = cleanOutline(doc.outline, doc.pages.length);
    return {
      pageKind: "page",
      pages: doc.pages.map((p, i) => ({
        index: p.index,
        label: p.label,
        text: p.paragraphs.join("\n\n"),
        paragraphs: p.paragraphs,
        section: sections[i] ?? null,
        paraNum: null,
        separatorBefore: null,
        margins: p.margins,
      })),
      outline: outline.map((o) => ({
        ord: o.ord,
        level: o.level,
        title: o.title,
        path: o.path,
        startPage: o.startPage,
      })),
      metadata: extractPdfFrontmatter(doc.pages, doc.info),
      pdfMetadata: doc.metadata ?? { producer: null, creator: null },
      extractorVersion: PDF_EXTRACTOR_VERSION,
    };
  }
  if (format === "html") return extractHtml(bytes, options.sourceUrl);
  if (format === "md") return extractMarkdown(bytes);
  return extractWithPandoc(bytes, format, options.pandocPath ?? "pandoc");
}
