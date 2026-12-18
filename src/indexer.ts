import path from "node:path";
import type Database from "better-sqlite3";
import { textQuality, type LabelPage, type LabelPin, type LabelSource, type ProducerInfo } from "@jmajerus/pdf-text";
import { now, type ReadingRow, type StoredAuthor } from "./db.js";
import { currentExtractorVersion, extractReading } from "./extract/index.js";
import { readStoredFile } from "./files.js";
import { reanchorAnchors } from "./anchors.js";
import { LABEL_RULES, decideLabels, numberingOf } from "./labels.js";
import { analyzeTextHealth, type TranscriptionMeta } from "./quality.js";

export interface IndexSummary {
  total: number;
  indexed: number;
  skipped: number;
  relabeled: number;
  pruned: number;
  /** Quote anchors kept in step with the new text and labels (reanchorAnchors). */
  anchors: { reanchored: number; orphaned: number; found: number };
  errors: { uuid: string; message: string }[];
}

export interface IndexOptions {
  filesDir: string;
  pandocPath?: string;
  force?: boolean;
  uuids?: string[];
  onProgress?: (done: number, total: number, uuid: string) => void;
}

export function pinFor(data: Database.Database, uuid: string, sha256?: string): LabelPin | null {
  const row = data.prepare("SELECT sha256, ranges, unpaginated FROM label_pins WHERE reading_uuid = ?").get(uuid) as
    | { sha256: string | null; ranges: string; unpaginated: number }
    | undefined;
  if (!row) return null;
  if (sha256 && row.sha256 && row.sha256 !== sha256) return null;
  if (row.unpaginated) return "unpaginated";
  try {
    const ranges = JSON.parse(row.ranges);
    return Array.isArray(ranges) && ranges.length ? ranges : null;
  } catch {
    return null;
  }
}

export function zoteroPagesFor(data: Database.Database, index: Database.Database, uuid: string): string | null {
  const link = data.prepare(`
    SELECT zotero_key FROM zotero_links
    WHERE reading_uuid = ?
    ORDER BY CASE relation WHEN 'same' THEN 0 WHEN 'excerpt_of' THEN 1 ELSE 2 END, linked_at ASC
    LIMIT 1
  `).get(uuid) as { zotero_key: string } | undefined;
  if (!link) return null;
  const item = index.prepare("SELECT pages FROM zotero_items WHERE key = ? AND trashed = 0")
    .get(link.zotero_key) as { pages: string | null } | undefined;
  return item?.pages?.trim() || null;
}

export function readMetadata(index: Database.Database, uuid: string): ProducerInfo {
  const row = index.prepare("SELECT pdf_producer, pdf_creator FROM files WHERE reading_uuid = ?").get(uuid) as
    | { pdf_producer: string | null; pdf_creator: string | null }
    | undefined;
  return { producer: row?.pdf_producer ?? null, creator: row?.pdf_creator ?? null };
}

function decideForReading(
  data: Database.Database,
  index: Database.Database,
  uuid: string,
  sha256: string,
  pages: LabelPage[],
  meta: ProducerInfo,
) {
  const pin = pinFor(data, uuid, sha256);
  const zoteroPages = zoteroPagesFor(data, index, uuid);
  return decideLabels(pages, { pin, zoteroPages, metadata: meta });
}

function looksLikeFilenameStub(title: string, reading: ReadingRow): boolean {
  if (!title.trim() || title === "(untitled)") return true;
  if (reading.original_filename) {
    const base = path.basename(reading.original_filename, path.extname(reading.original_filename)).replace(/[_]+/g, " ").replace(/\s+/g, " ").trim();
    if (title.trim().toLowerCase() === base.toLowerCase()) return true;
  }
  return false;
}

function backfillMetadata(
  data: Database.Database,
  reading: ReadingRow,
  extracted: {
    title?: string;
    authors?: StoredAuthor[];
    date?: string | null;
    year?: number | null;
    venue?: string | null;
    url?: string | null;
    pagesRange?: string | null;
    itemType?: string;
  },
): void {
  const updates: string[] = [];
  const params: unknown[] = [];

  if (extracted.title && looksLikeFilenameStub(reading.title, reading)) {
    updates.push("title = ?");
    params.push(extracted.title);
  }
  const currentAuthors = JSON.parse(reading.authors || "[]") as StoredAuthor[];
  if (!currentAuthors.length && extracted.authors?.length) {
    updates.push("authors = ?");
    params.push(JSON.stringify(extracted.authors));
  }
  if (!reading.date && extracted.date) {
    updates.push("date = ?");
    params.push(extracted.date);
  }
  if (!reading.year && extracted.year) {
    updates.push("year = ?");
    params.push(extracted.year);
  }
  if (!reading.venue && extracted.venue) {
    updates.push("venue = ?");
    params.push(extracted.venue);
  }
  if (!reading.url && extracted.url) {
    updates.push("url = ?");
    params.push(extracted.url);
  }
  if (!reading.pages_range && extracted.pagesRange) {
    updates.push("pages_range = ?");
    params.push(extracted.pagesRange);
  }
  if ((reading.item_type === "document" || reading.item_type === "webpage") && extracted.itemType && extracted.itemType !== "document") {
    updates.push("item_type = ?");
    params.push(extracted.itemType);
  }
  if (!updates.length) return;
  updates.push("updated_at = ?");
  params.push(now(), reading.uuid);
  data.prepare(`UPDATE readings SET ${updates.join(", ")} WHERE uuid = ? AND status = 'active'`).run(...params);
}

/**
 * Recomputes page labels for a single indexed PDF reading from its stored `pdf_label`,
 * `margins`, `pdf_producer`/`pdf_creator`, any `label_pins`, and any linked Zotero `pages`.
 */
export function relabelReading(data: Database.Database, index: Database.Database, uuid: string): {
  source: LabelSource;
  labels: (string | null)[];
  numbering: string | null;
  changed: boolean;
} | null {
  const statusRow = data.prepare("SELECT status FROM readings WHERE uuid = ?").get(uuid) as { status: string } | undefined;
  if (statusRow?.status !== "active") return null;

  const file = index.prepare("SELECT sha256, format, label_source, numbering, pdf_producer, pdf_creator FROM files WHERE reading_uuid = ?")
    .get(uuid) as {
      sha256: string;
      format: string;
      label_source: string | null;
      numbering: string | null;
      pdf_producer: string | null;
      pdf_creator: string | null;
    } | undefined;
  if (!file) return null;

  const pageRows = index.prepare("SELECT page_index, label, pdf_label, margins, text FROM pages WHERE reading_uuid = ? ORDER BY page_index")
    .all(uuid) as { page_index: number; label: string | null; pdf_label: string | null; margins: string | null; text: string }[];

  if (file.format !== "pdf") {
    const changed = file.label_source !== "unpaginated";
    if (changed) {
      index.transaction(() => {
        index.prepare("UPDATE files SET label_source = 'unpaginated', numbering = NULL, checked_at = ? WHERE reading_uuid = ?")
          .run(now(), uuid);
        index.prepare("UPDATE pages SET label = NULL WHERE reading_uuid = ?").run(uuid);
      })();
    }
    return { source: "unpaginated", labels: pageRows.map(() => null), numbering: null, changed };
  }

  const sources: LabelPage[] = pageRows.map((p) => {
    let margins: string[] = [];
    if (p.margins) {
      try { margins = JSON.parse(p.margins); } catch { margins = []; }
    }
    return { page_index: p.page_index, label: p.pdf_label, text: p.text, margins };
  });

  const decision = decideForReading(data, index, uuid, file.sha256, sources, {
    producer: file.pdf_producer,
    creator: file.pdf_creator,
  });
  const numbering = numberingOf(decision);

  const labelsChanged =
    file.label_source !== decision.source ||
    file.numbering !== numbering ||
    pageRows.some((p, i) => (p.label ?? null) !== (decision.labels[i] ?? null));

  if (labelsChanged) {
    const updatePage = index.prepare("UPDATE pages SET label = ? WHERE reading_uuid = ? AND page_index = ?");
    index.transaction(() => {
      for (let i = 0; i < pageRows.length; i++) {
        updatePage.run(decision.labels[i] ?? null, uuid, pageRows[i].page_index);
      }
      index.prepare("UPDATE files SET label_source = ?, numbering = ?, checked_at = ? WHERE reading_uuid = ?")
        .run(decision.source, numbering, now(), uuid);
    })();
  }
  return { source: decision.source, labels: decision.labels, numbering, changed: labelsChanged };
}

/**
 * Indexes all active readings whose stored bytes or extractor version changed, and prunes
 * removed/archived readings from `index.db`. Also refreshes labels for PDFs whose pins or
 * Zotero `pages` changed.
 */
export async function indexReadings(
  data: Database.Database,
  index: Database.Database,
  opts: IndexOptions,
): Promise<IndexSummary> {
  const active = (opts.uuids?.length
    ? data.prepare(`SELECT * FROM readings WHERE status = 'active' AND uuid IN (${opts.uuids.map(() => "?").join(",")})`)
        .all(...opts.uuids)
    : data.prepare("SELECT * FROM readings WHERE status = 'active' ORDER BY created_at ASC").all()) as ReadingRow[];

  let pruned = 0;
  if (!opts.uuids?.length) {
    const activeIds = new Set(active.map((r) => r.uuid.toLowerCase()));
    const indexedIds = (index.prepare("SELECT reading_uuid FROM files").all() as { reading_uuid: string }[]).map((r) => r.reading_uuid);
    const toPrune = indexedIds.filter((id) => !activeIds.has(id.toLowerCase()));
    if (toPrune.length) {
      const delPassages = index.prepare("DELETE FROM passages WHERE reading_uuid = ?");
      const delPages = index.prepare("DELETE FROM pages WHERE reading_uuid = ?");
      const delOutline = index.prepare("DELETE FROM outline WHERE reading_uuid = ?");
      const delFile = index.prepare("DELETE FROM files WHERE reading_uuid = ?");
      index.transaction(() => {
        for (const id of toPrune) {
          delPassages.run(id);
          delPages.run(id);
          delOutline.run(id);
          delFile.run(id);
        }
      })();
      pruned = toPrune.length;
    }
  }

  const getStatus = data.prepare("SELECT status FROM readings WHERE uuid = ?");
  const isStillActive = (uuid: string): boolean =>
    (getStatus.get(uuid) as { status: string } | undefined)?.status === "active";
  const getFile = index.prepare("SELECT sha256, extractor_version, status, error FROM files WHERE reading_uuid = ?");
  const upsertFile = index.prepare(`
    INSERT INTO files (
      reading_uuid, sha256, format, status, error, bytes, extractor_version, page_count, page_kind,
      label_source, numbering, quality, pdf_producer, pdf_creator, pdf_metadata_read, text_chars, checked_at, indexed_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(reading_uuid) DO UPDATE SET
      sha256 = excluded.sha256, format = excluded.format, status = excluded.status, error = excluded.error,
      bytes = excluded.bytes, extractor_version = excluded.extractor_version, page_count = excluded.page_count,
      page_kind = excluded.page_kind, label_source = excluded.label_source, numbering = excluded.numbering,
      quality = excluded.quality, pdf_producer = excluded.pdf_producer, pdf_creator = excluded.pdf_creator,
      pdf_metadata_read = excluded.pdf_metadata_read, text_chars = excluded.text_chars,
      checked_at = excluded.checked_at, indexed_at = excluded.indexed_at
  `);
  const delPassages = index.prepare("DELETE FROM passages WHERE reading_uuid = ?");
  const delPages = index.prepare("DELETE FROM pages WHERE reading_uuid = ?");
  const delOutline = index.prepare("DELETE FROM outline WHERE reading_uuid = ?");
  const insertPage = index.prepare(`
    INSERT INTO pages (reading_uuid, page_index, label, pdf_label, section, para_num, separator_before, margins, text)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const insertPassage = index.prepare("INSERT INTO passages (text, reading_uuid, page_index) VALUES (?, ?, ?)");
  const insertOutline = index.prepare(
    "INSERT INTO outline (reading_uuid, ord, level, title, path, start_page) VALUES (?, ?, ?, ?, ?, ?)",
  );

  const summary: IndexSummary = {
    total: active.length,
    indexed: 0,
    skipped: 0,
    relabeled: 0,
    anchors: { reanchored: 0, orphaned: 0, found: 0 },
    pruned,
    errors: [],
  };

  for (let idx = 0; idx < active.length; idx++) {
    const reading = active[idx];
    if (!isStillActive(reading.uuid)) {
      opts.onProgress?.(idx + 1, active.length, reading.uuid);
      continue;
    }
    const expectedVersion = currentExtractorVersion(reading.format);
    const existing = getFile.get(reading.uuid) as
      | { sha256: string; extractor_version: number | null; status: string; error: string | null }
      | undefined;

    if (
      !opts.force &&
      existing &&
      existing.sha256 === reading.sha256 &&
      existing.extractor_version === expectedVersion &&
      (existing.status === "indexed" || existing.status === "no_text")
    ) {
      if (reading.format === "pdf") {
        const rel = relabelReading(data, index, reading.uuid);
        if (rel?.changed) summary.relabeled += 1;
      }
      summary.skipped += 1;
      opts.onProgress?.(idx + 1, active.length, reading.uuid);
      continue;
    }

    const ts = now();
    const bytes = readStoredFile(opts.filesDir, reading.file_path);
    if (!bytes) {
      if (!isStillActive(reading.uuid)) {
        opts.onProgress?.(idx + 1, active.length, reading.uuid);
        continue;
      }
      upsertFile.run(
        reading.uuid, reading.sha256, reading.format, "missing", `Stored file missing: ${reading.file_path}`,
        reading.bytes, expectedVersion, 0, reading.format === "pdf" ? "page" : "location",
        null, null, null, null, null, 0, 0, ts, null,
      );
      summary.errors.push({ uuid: reading.uuid, message: `Stored file missing: ${reading.file_path}` });
      opts.onProgress?.(idx + 1, active.length, reading.uuid);
      continue;
    }

    try {
      const extracted = await extractReading(bytes, reading.format, {
        pandocPath: opts.pandocPath,
        sourceUrl: reading.url,
      });

      // Re-check after async extraction: an admin may have archived this reading while
      // extraction was in flight, so do not restore its rows in index.db or backfill metadata.
      if (!isStillActive(reading.uuid)) {
        opts.onProgress?.(idx + 1, active.length, reading.uuid);
        continue;
      }

      let labelSource: LabelSource = "unpaginated";
      let numbering: string | null = null;
      let qualityJson: string | null = null;
      let labels: (string | null)[] = extracted.pages.map(() => null);
      const pdfMeta: ProducerInfo = extracted.pdfMetadata ?? { producer: null, creator: null };
      let transcriptionMeta: TranscriptionMeta | null = null;

      if (reading.format === "pdf") {
        // Overlay canonical per-page transcriptions (e.g. Gemini Vision OCR) stored in data.db
        const trRows = data
          .prepare(
            "SELECT page_index, text, margins, engine, model, created_at FROM page_transcriptions WHERE reading_uuid = ? AND sha256 = ? ORDER BY page_index ASC",
          )
          .all(reading.uuid, reading.sha256) as {
          page_index: number;
          text: string;
          margins: string | null;
          engine: string;
          model: string | null;
          created_at: string;
        }[];
        if (trRows.length > 0) {
          const byIdx = new Map(trRows.map((tr) => [tr.page_index, tr]));
          for (const p of extracted.pages) {
            const tr = byIdx.get(p.index);
            if (!tr) continue;
            p.text = tr.text;
            p.paragraphs = tr.text
              .split(/\n{2,}/)
              .map((s) => s.trim())
              .filter(Boolean);
            if (tr.margins) {
              try {
                const parsedMargins = JSON.parse(tr.margins);
                if (Array.isArray(parsedMargins)) p.margins = parsedMargins.map(String);
              } catch {
                /* ignore malformed margins */
              }
            }
          }
          transcriptionMeta = {
            engine: trRows[0].engine,
            model: trRows[0].model,
            pages: trRows.length,
            created_at: trRows[0].created_at,
          };
        }

        const sources: LabelPage[] = extracted.pages.map((p) => ({
          page_index: p.index,
          label: p.label,
          text: p.text,
          margins: p.margins ?? [],
        }));
        const decision = decideForReading(data, index, reading.uuid, reading.sha256, sources, pdfMeta);
        labelSource = decision.source;
        numbering = numberingOf(decision);
        labels = decision.labels;

        const textCharsPdf = extracted.pages.reduce((acc, p) => acc + p.text.trim().length, 0);
        if (textCharsPdf > 0 || transcriptionMeta) {
          const q = textQuality(sources);
          const hasLocalOcr = Boolean(
            data
              .prepare("SELECT 1 FROM changes WHERE reading_uuid = ? AND kind = 'reading_ocr' LIMIT 1")
              .get(reading.uuid),
          );
          const health = analyzeTextHealth(
            extracted.pages.map((p, i) => ({ page_index: p.index, label: labels[i] ?? null, text: p.text })),
            {
              pdfQuality: q,
              pdfMetadata: pdfMeta,
              transcription: transcriptionMeta,
              hasLocalOcrHistory: hasLocalOcr,
            },
          );
          qualityJson = JSON.stringify(health);
        }
      } else {
        const textCharsNonPdf = extracted.pages.reduce((acc, p) => acc + p.text.trim().length, 0);
        if (textCharsNonPdf > 0) {
          const health = analyzeTextHealth(
            extracted.pages.map((p) => ({ page_index: p.index, label: null, text: p.text })),
          );
          qualityJson = JSON.stringify(health);
        }
      }

      const textChars = extracted.pages.reduce((acc, p) => acc + p.text.trim().length, 0);
      const fileStatus = textChars === 0 ? "no_text" : "indexed";

      index.transaction(() => {
        delPassages.run(reading.uuid);
        delPages.run(reading.uuid);
        delOutline.run(reading.uuid);

        upsertFile.run(
          reading.uuid,
          reading.sha256,
          reading.format,
          fileStatus,
          null,
          reading.bytes,
          extracted.extractorVersion,
          extracted.pages.length,
          extracted.pageKind,
          labelSource,
          numbering,
          qualityJson,
          pdfMeta.producer,
          pdfMeta.creator,
          reading.format === "pdf" ? 1 : 0,
          textChars,
          ts,
          ts,
        );

        for (let i = 0; i < extracted.pages.length; i++) {
          const p = extracted.pages[i];
          insertPage.run(
            reading.uuid,
            p.index,
            labels[i] ?? null,
            reading.format === "pdf" ? (p.label ?? null) : null,
            p.section,
            p.paraNum,
            p.separatorBefore,
            p.margins ? JSON.stringify(p.margins) : null,
            p.text,
          );
          if (p.text.trim()) {
            insertPassage.run(p.text, reading.uuid, p.index);
          }
        }

        for (const o of extracted.outline) {
          insertOutline.run(reading.uuid, o.ord, o.level, o.title, o.path, o.startPage);
        }
      })();

      backfillMetadata(data, reading, extracted.metadata);
      summary.indexed += 1;
    } catch (err) {
      if (!isStillActive(reading.uuid)) {
        opts.onProgress?.(idx + 1, active.length, reading.uuid);
        continue;
      }
      const message = err instanceof Error ? err.message : String(err);
      upsertFile.run(
        reading.uuid, reading.sha256, reading.format, "failed", message,
        reading.bytes, expectedVersion, 0, reading.format === "pdf" ? "page" : "location",
        null, null, null, null, null, 0, 0, ts, null,
      );
      summary.errors.push({ uuid: reading.uuid, message });
    }
    opts.onProgress?.(idx + 1, active.length, reading.uuid);
  }

  // Record label rules version so future upgrades know when to relabel.
  index.prepare("INSERT INTO meta (key, value) VALUES ('label_rules', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
    .run(LABEL_RULES);

  // Quote anchors follow the text: a re-extracted file or new labels move them, and quote-mcp follows the changes.
  summary.anchors = reanchorAnchors(data, index);

  return summary;
}
