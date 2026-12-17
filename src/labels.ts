import { type LabelDecision, type LabelPage, type LabelPin, type ProducerInfo, decideLabels as decide } from "@jmajerus/pdf-text";

export { type LabelDecision, type LabelPin, type LabelSource, type ProducerInfo, PRINTED_SOURCES, labelToSend, zoteroRange } from "@jmajerus/pdf-text";

/**
 * Page label decision for PDF readings, wrapping @jmajerus/pdf-text's unified decideLabels:
 *   pinned → pdf → inferred → zotero_pages → unpaginated (Tier 1 converter) → file (Tier 2 hint or raw positions)
 *
 * Non-PDF formats (HTML, Markdown, EPUB, DOCX) never call decideLabels; they are always label_source = "unpaginated".
 * Offsets allow scanned chapters and magazine clips whose first printed page starts mid-book/mid-issue (e.g. p. 82 or p. 347).
 */

export const READING_OFFSETS = { min: -9999, max: 40 };

export const LABEL_RULES = "pdf-text-1.3.0";

export interface DecideArgs {
  zoteroPages: string | null;
  pin: LabelPin | null;
  metadata?: ProducerInfo;
}

export function decideLabels(pages: LabelPage[], { zoteroPages, pin, metadata }: DecideArgs): LabelDecision {
  return decide(pages, { pin, zoteroPages, metadata, offsets: READING_OFFSETS, autoUnpaginated: true });
}

export const numberingOf = (d: LabelDecision) => JSON.stringify({
  inferred: d.inferred,
  zotero_pages: d.zotero_pages,
  detected: d.detected,
  unpaginated_hint: d.unpaginated_hint,
  notes: d.notes,
});
