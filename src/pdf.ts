import { PdfRunner, type RenderedPage } from "@jmajerus/pdf-text";
import type { ExtractedPdfWithInfo, PdfTask } from "./worker.js";

/**
 * Two MuPDF worker runners so render_page never queues behind a long PDF extraction.
 * Under tsx (dev/tests) the worker is worker.ts; when built it is dist/worker.js.
 */
const source = import.meta.url.endsWith(".ts");
const module = {
  url: new URL(source ? "./worker.ts" : "./worker.js", import.meta.url),
  ...(source ? { execArgv: ["--import", "tsx"] } : {}),
};

let runners: { extract: PdfRunner<PdfTask>; render: PdfRunner<PdfTask> } | null = null;

function get() {
  runners ??= {
    extract: new PdfRunner<PdfTask>(module, 180_000),
    render: new PdfRunner<PdfTask>(module, 60_000),
  };
  return runners;
}

export const extractPdf = (data: Uint8Array) => get().extract.run<ExtractedPdfWithInfo>({ kind: "extract", data });
export const renderPdfPage = (data: Uint8Array, page: number, scale: number) => get().render.run<RenderedPage>({ kind: "render", data, page, scale });

export function stopPdfWorkers(): void {
  runners?.extract.close();
  runners?.render.close();
  runners = null;
}
