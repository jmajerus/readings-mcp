import { extractDocument, renderPage, servePdfTasks } from "@jmajerus/pdf-text";

/** MuPDF work run in a worker thread by src/pdf.ts so a slow or damaged PDF can be timed out cleanly. */
export type PdfTask =
  | { kind: "extract"; data: Uint8Array }
  | { kind: "render"; data: Uint8Array; page: number; scale: number };

servePdfTasks<PdfTask>((task) =>
  task.kind === "extract"
    ? extractDocument(task.data, "pdf", { margins: true })
    : renderPage(task.data, "pdf", task.page, task.scale));
