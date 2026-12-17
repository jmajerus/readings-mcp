import { EXTRACTOR_VERSION as PDF_EXTRACTOR_VERSION, sectionPaths } from "@jmajerus/pdf-text";
import type { ReadingFormat } from "../db.js";
import { extractPdf } from "../pdf.js";
import { HTML_EXTRACTOR_VERSION, extractHtml } from "./html.js";
import { MARKDOWN_EXTRACTOR_VERSION, extractMarkdown } from "./markdown.js";
import { PANDOC_EXTRACTOR_VERSION, extractWithPandoc } from "./pandoc.js";
import type { ExtractedReading } from "./types.js";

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

export async function extractReading(
  bytes: Uint8Array,
  format: ReadingFormat,
  options: { pandocPath?: string; sourceUrl?: string | null } = {},
): Promise<ExtractedReading> {
  if (format === "pdf") {
    const doc = await extractPdf(bytes);
    const sections = sectionPaths(doc.outline, doc.pages.length);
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
      outline: doc.outline.map((o) => ({
        ord: o.ord,
        level: o.level,
        title: o.title,
        path: o.path,
        startPage: o.startPage,
      })),
      metadata: {},
      pdfMetadata: doc.metadata ?? { producer: null, creator: null },
      extractorVersion: PDF_EXTRACTOR_VERSION,
    };
  }
  if (format === "html") return extractHtml(bytes, options.sourceUrl);
  if (format === "md") return extractMarkdown(bytes);
  return extractWithPandoc(bytes, format, options.pandocPath ?? "pandoc");
}
