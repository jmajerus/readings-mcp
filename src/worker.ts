import {
  type ExtractedDocument,
  extractPages,
  flattenOutline,
  openDocument,
  pdfMetadata,
  renderPage,
  servePdfTasks,
} from "@jmajerus/pdf-text";
import type { PdfInfoMetadata } from "./extract/pdfMeta.js";

/** MuPDF work run in a worker thread by src/pdf.ts so a slow or damaged PDF can be timed out cleanly. */
export type PdfTask =
  | { kind: "extract"; data: Uint8Array }
  | { kind: "render"; data: Uint8Array; page: number; scale: number };

export interface ExtractedPdfWithInfo extends ExtractedDocument {
  info: PdfInfoMetadata;
}

function extractPdfWithInfo(data: Uint8Array): ExtractedPdfWithInfo {
  const doc = openDocument(data, "pdf");
  try {
    const field = (key: string) => doc.getMetaData(key)?.replace(/\s+/g, " ").trim() || null;
    return {
      reflowable: false,
      outline: flattenOutline(doc),
      pages: extractPages(doc, false, { margins: true }),
      metadata: pdfMetadata(doc),
      info: {
        title: field("info:Title"),
        author: field("info:Author"),
        subject: field("info:Subject"),
      },
    };
  } finally {
    doc.destroy();
  }
}

servePdfTasks<PdfTask>((task) =>
  task.kind === "extract"
    ? extractPdfWithInfo(task.data)
    : renderPage(task.data, "pdf", task.page, task.scale));
