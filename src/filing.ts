import { labelStyle } from "@jmajerus/pdf-text";
import { blockersOf, citekeyCall, keysTaken, mintAndReserveCitekey, releaseCitekey, reserveCitekey } from "./citekeys.js";
import { buildLocalCsl, formatAuthorsDisplay, resolveEffectiveReading } from "./csl.js";
import { now, recordChange, type ReadingRow } from "./db.js";
import { paperlessStatus } from "./paperless.js";
import { pinCitekey, pinPageLabels, resolveReading, type Stores, ToolError } from "./readings.js";
import { uploadFolderStatus } from "./uploads.js";
import { ADDED_KEY, type Call, preparedCalls, sendState } from "./zoteroMcp.js";

/**
 * Unified intake worklist (`intake_worklist`) and Zotero filing preparation (`file_reading`).
 *
 * readings-mcp never writes to Zotero directly: `file_reading` prepares the exact `zotero-mcp` calls
 * (`zotero_add_item` with inline CSL JSON and `attach_mode: "none"`, `zotero_batch_update` setting
 * `Reading-ID: reading:<uuid>` in Extra, and `zotero_update_item` setting a minted/pinned `citation_key`)
 * for an agent to execute after owner approval, OR for the owner to trigger with one click on `/admin/intake`.
 */

export const filingIdent = (uuid: string) => `file:${uuid.toLowerCase()}`;

export type FilingState =
  | "unfiled"
  | "needs_metadata"
  | "prepared"
  | "sending"
  | "stalled"
  | "sent"
  | "filed"
  | "skipped";

interface IntakeRow {
  ident: string;
  kind: string;
  input: string;
  status: string;
  reading_uuid: string | null;
  item_key: string | null;
  title: string | null;
  detail: string | null;
  updated_by: string | null;
  created_at: string;
  updated_at: string;
}

export interface WorklistReadingEntry {
  key: string;
  uuid: string;
  ident: string;
  title: string;
  authors: string;
  year: number | null;
  venue: string | null;
  item_type: string;
  format: string;
  index_status: string;
  coverage: string;
  excerpt_range: string | null;
  source_kind: string;
  citekey: string;
  citekey_source: string;
  state: FilingState;
  needs_review: boolean;
  blockers: string[];
  prepared_citekey: string | null;
  prepared_error: string | null;
  item_key: string | null;
  created_at: string;
}

export function intakeWorklist(
  s: Stores,
  params: { state?: FilingState | "review"; source_kind?: string; limit?: number } = {},
) {
  const limit = Math.max(1, Math.min(200, params.limit ?? 50));
  const active = s.data.prepare("SELECT * FROM readings WHERE status = 'active' ORDER BY created_at DESC").all() as ReadingRow[];
  const intakeRows = s.data.prepare("SELECT * FROM intake").all() as IntakeRow[];
  const fileStatusByUuid = new Map(
    (s.index.prepare("SELECT reading_uuid, status FROM files").all() as { reading_uuid: string; status: string }[]).map((f) => [
      f.reading_uuid.toLowerCase(),
      f.status,
    ]),
  );

  const filingByIdent = new Map<string, IntakeRow>();
  const reviewByUuid = new Set<string>();
  const failedUrls: { ident: string; url: string; title: string | null; error: string; updated_at: string }[] = [];

  for (const row of intakeRows) {
    if (row.kind === "zotero_filing") filingByIdent.set(row.ident.toLowerCase(), row);
    if ((row.kind === "upload" || row.kind === "url" || row.kind === "paperless") && row.status === "review" && row.reading_uuid) {
      reviewByUuid.add(row.reading_uuid.toLowerCase());
    }
    if (row.kind === "url" && row.status === "failed") {
      let err = "Capture failed";
      if (row.detail) {
        try { err = String((JSON.parse(row.detail) as { error?: string }).error ?? err); } catch { /* ignore */ }
      }
      failedUrls.push({ ident: row.ident, url: row.input, title: row.title, error: err, updated_at: row.updated_at });
    }
  }

  const entries: WorklistReadingEntry[] = [];
  const counts: Record<string, number> = {
    unfiled: 0,
    needs_metadata: 0,
    review: 0,
    prepared: 0,
    sending: 0,
    stalled: 0,
    sent: 0,
    skipped: 0,
    filed: 0,
    failed_urls: failedUrls.length,
  };

  for (const r of active) {
    if (params.source_kind && r.source_kind !== params.source_kind) continue;
    const eff = resolveEffectiveReading(s.data, s.index, r);
    const ident = filingIdent(r.uuid);
    const fRow = filingByIdent.get(ident);
    const needsReview = reviewByUuid.has(r.uuid.toLowerCase());
    const csl = buildLocalCsl(eff);
    const blockers = blockersOf(csl);

    let state: FilingState;
    if (eff.links.length > 0) {
      state = "filed";
    } else if (fRow?.status === "skipped") {
      state = "skipped";
    } else {
      const send = fRow ? sendState(fRow) : null;
      if (send) state = send;
      else if (fRow?.status === "sent") state = "sent";
      else if (fRow?.status === "prepared") state = "prepared";
      else if (blockers.length && eff.citekeySource !== "pinned") state = "needs_metadata";
      else state = "unfiled";
    }

    counts[state] = (counts[state] ?? 0) + 1;
    if (needsReview) counts.review += 1;

    // Exclude already-filed items unless explicitly requested (or still flagged for review)
    if (state === "filed" && params.state !== "filed" && !(params.state === "review" && needsReview)) {
      if (!needsReview) continue;
    }

    const pending = fRow && ["prepared", "sending", "stalled"].includes(state) ? preparedCalls(fRow.detail) : null;
    entries.push({
      key: eff.key,
      uuid: r.uuid,
      ident,
      title: eff.title,
      authors: formatAuthorsDisplay(eff.authors),
      year: eff.year,
      venue: eff.venue,
      item_type: eff.itemType,
      format: r.format,
      index_status: fileStatusByUuid.get(r.uuid.toLowerCase()) ?? "unindexed",
      coverage: r.coverage,
      excerpt_range: r.excerpt_range,
      source_kind: r.source_kind,
      citekey: eff.citekey,
      citekey_source: eff.citekeySource,
      state,
      needs_review: needsReview,
      blockers,
      prepared_citekey: pending?.citekey ?? null,
      prepared_error: pending?.error ?? null,
      item_key: fRow?.item_key ?? null,
      created_at: r.created_at,
    });
  }

  const filtered = params.state
    ? params.state === "review"
      ? entries.filter((e) => e.needs_review)
      : entries.filter((e) => e.state === params.state)
    : entries.filter((e) => e.state !== "skipped" || e.needs_review);

  const paperlessErrors = s.index
    .prepare("SELECT paperless_id, title, error, checked_at FROM paperless_docs WHERE error IS NOT NULL ORDER BY checked_at DESC LIMIT 20")
    .all() as { paperless_id: number; title: string; error: string; checked_at: string }[];

  return {
    staging_collection: s.config.stagingCollection,
    zotero_mcp_enabled: Boolean(s.config.zoteroMcpUrl),
    counts,
    uploads: uploadFolderStatus(s),
    paperless: paperlessStatus(s),
    paperless_errors: paperlessErrors,
    failed_urls: failedUrls.slice(0, 20),
    total: filtered.length,
    readings: filtered.slice(0, limit),
    next: "Use file_reading with a list of reading keys to prepare zotero-mcp calls for approval, or open /admin/intake to capture URLs, drop files, configure Paperless scans as shelf-book excerpts, and click 'File in Zotero'. For shelf-book excerpts, use pin_citekey(..., zotero_key, relation: 'excerpt_of') instead of creating a new Zotero item.",
  };
}

export interface FileReadingParams {
  readings: string[];
  collection?: string;
  skip?: boolean;
  reason?: string;
  force?: boolean;
  actor?: string | null;
}

/**
 * Prepares `zotero-mcp` filing calls for one or more readings (never writes to Zotero directly).
 * Saves prepared calls in `data.intake` (`ident = file:<uuid>`, `kind = zotero_filing`, `status = prepared`).
 */
export function fileReading(s: Stores, params: FileReadingParams) {
  if (!params.readings?.length) throw new ToolError("Provide at least one reading reference.", "empty_list");
  const collection = params.collection?.trim() || s.config.stagingCollection;
  const taken = keysTaken(s);

  const upsertIntake = s.data.prepare(`
    INSERT INTO intake (ident, kind, input, status, reading_uuid, item_key, title, detail, updated_by, created_at, updated_at)
    VALUES (?, 'zotero_filing', ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(ident) DO UPDATE SET
      status = excluded.status,
      item_key = COALESCE(excluded.item_key, item_key),
      title = COALESCE(excluded.title, title),
      detail = excluded.detail,
      updated_by = excluded.updated_by,
      updated_at = excluded.updated_at
  `);
  const getIntake = s.data.prepare("SELECT * FROM intake WHERE ident = ?");

  const results: Record<string, unknown>[] = [];
  const batch: { key: string; ident: string; title: string; calls: Call[] }[] = [];
  const seenUuids = new Set<string>();

  for (const ref of params.readings) {
    const resolved = resolveReading(s, ref);
    const { reading, effective } = resolved;
    if (seenUuids.has(reading.uuid.toLowerCase())) continue;
    seenUuids.add(reading.uuid.toLowerCase());

    const ident = filingIdent(reading.uuid);
    const existing = getIntake.get(ident) as IntakeRow | undefined;
    const base = { key: effective.key, ident, title: effective.title };

    if (params.skip) {
      const send = existing ? sendState(existing) : null;
      if (effective.links.length > 0 || send || existing?.status === "sent") {
        results.push({ ...base, action: "unchanged", note: "Already linked to Zotero or filing is in flight/sent." });
        continue;
      }
      // Release any citekey reserved when this reading was previously prepared
      if (existing?.status === "prepared") {
        const prevKey = preparedCalls(existing.detail).citekey;
        if (prevKey) {
          releaseCitekey(s, prevKey);
          taken.delete(prevKey.toLowerCase());
        }
      }
      const ts = now();
      upsertIntake.run(
        ident, effective.key, "skipped", reading.uuid, null, effective.title,
        params.reason ? JSON.stringify({ reason: params.reason }) : null,
        params.actor ?? null, ts, ts,
      );
      results.push({ ...base, action: "skipped" });
      continue;
    }

    if (effective.links.length > 0) {
      results.push({
        ...base,
        action: "already_linked",
        zotero_links: effective.links.map((l) => ({ library: l.zotero_library, key: l.zotero_key, relation: l.relation })),
        note: "Already linked to Zotero.",
      });
      continue;
    }

    const send = existing ? sendState(existing) : null;
    if (send === "sending") {
      results.push({ ...base, action: "sending", note: "Currently being filed from /admin/intake." });
      continue;
    }
    if (send === "stalled") {
      results.push({ ...base, action: "stalled", note: "A previous send stalled mid-flight. Check Zotero, then retry or mark sent on /admin/intake." });
      continue;
    }
    if (existing?.status === "sent") {
      results.push({ ...base, action: "sent", item_key: existing.item_key, note: "Already sent to Zotero; run refresh to sync." });
      continue;
    }

    // Idempotent reuse of already-prepared calls unless force: true (and never if already started)
    if (existing?.status === "prepared" && (!params.force || preparedCalls(existing.detail).started)) {
      const prev = preparedCalls(existing.detail);
      batch.push({ key: effective.key, ident, title: effective.title, calls: prev.calls });
      results.push({
        ...base,
        action: "prepared",
        citekey: prev.citekey ?? null,
        note: "Prepared earlier; returning the same calls so retries cannot create duplicates.",
      });
      continue;
    }

    // Re-preparing with force: true replaces an unstarted prepared filing — release its old reservation first.
    if (existing?.status === "prepared" && params.force) {
      const prevKey = preparedCalls(existing.detail).citekey;
      if (prevKey) {
        releaseCitekey(s, prevKey);
        taken.delete(prevKey.toLowerCase());
      }
    }

    // Build CSL JSON for zotero_add_item (attach_mode: "none" — readings-mcp owns the files)
    const csl = buildLocalCsl(effective);
    const blockers = blockersOf(csl);

    let mintedKey: string | null = null;
    if (effective.citekeySource === "pinned") {
      // Reject if an existing non-trashed Zotero item or another reading/pending filing already holds this citekey.
      const inZotero = s.index
        .prepare("SELECT key FROM zotero_items WHERE lower(citekey) = lower(?) AND trashed = 0 LIMIT 1")
        .get(effective.citekey) as { key: string } | undefined;
      if (inZotero) {
        throw new ToolError(
          `Pinned citekey "${effective.citekey}" is already used by Zotero item ${inZotero.key}. Choose a unique citekey with pin_citekey.`,
          "citekey_conflict",
        );
      }
      const otherPinned = s.data
        .prepare("SELECT reading_uuid FROM citekeys WHERE lower(citekey) = lower(?) AND lower(reading_uuid) != lower(?) LIMIT 1")
        .get(effective.citekey, reading.uuid) as { reading_uuid: string } | undefined;
      if (otherPinned) {
        throw new ToolError(
          `Pinned citekey "${effective.citekey}" is already pinned to reading:${otherPinned.reading_uuid}.`,
          "citekey_conflict",
        );
      }
      if (!reserveCitekey(s, effective.citekey, reading.uuid)) {
        throw new ToolError(`Pinned citekey "${effective.citekey}" is already reserved by another pending filing.`, "citekey_conflict");
      }
      mintedKey = effective.citekey;
      taken.add(mintedKey.toLowerCase());
    } else if (!blockers.length) {
      mintedKey = mintAndReserveCitekey(s, csl, reading.uuid, taken);
    }

    const { id: _omitId, ...cslPayload } = csl;
    const calls: Call[] = [
      {
        tool: "zotero_add_item",
        arguments: {
          source: JSON.stringify(cslPayload),
          source_type: "csl_json",
          collections: [collection],
          create_missing_collections: true,
          if_exists: "file",
          attach_mode: "none",
        },
      },
      {
        tool: "zotero_batch_update",
        arguments: {
          item_keys: [ADDED_KEY],
          set_keys: { "Reading-ID": effective.key },
        },
      },
    ];
    if (mintedKey) calls.push(citekeyCall(mintedKey, ADDED_KEY));

    const ts = now();
    upsertIntake.run(
      ident,
      effective.key,
      "prepared",
      reading.uuid,
      null,
      effective.title,
      JSON.stringify({ calls, citekey: mintedKey }),
      params.actor ?? null,
      ts,
      ts,
    );
    recordChange(s.data, {
      kind: "filing_prepared",
      source: "agent",
      reading_uuid: reading.uuid,
      title: effective.title,
      detail: `collection=${collection}${mintedKey ? `, citekey=${mintedKey}` : ""}`,
      actor: params.actor ?? null,
    });

    batch.push({ key: effective.key, ident, title: effective.title, calls });
    results.push({
      ...base,
      action: "prepared",
      item_type: effective.itemType,
      coverage: reading.coverage,
      citekey: mintedKey,
      ...(blockers.length ? { blockers, note: `Prepared without a minted citekey (${blockers.join(", ")}); add metadata or pin_citekey if desired.` } : {}),
      ...(reading.coverage === "excerpt"
        ? { excerpt_note: "This reading has coverage='excerpt'. If it is an excerpt of a shelf book already in Zotero, link it with pin_citekey(..., zotero_key, relation: 'excerpt_of') instead of creating a new Zotero item." }
        : {}),
    });
  }

  return {
    collection,
    readings: results,
    batch,
    then: batch.length
      ? "Show the owner the batch; once approved, make each reading's calls in order with zotero-mcp, substituting the item key zotero_add_item returned for \"<the key zotero_add_item returned>\" (skip calls marked when: \"added\" if zotero_add_item reports Already in library). Or click 'File in Zotero' on /admin/intake. Then run refresh to link the Zotero item."
      : "Nothing to file in this batch.",
  };
}

/** Dismisses the metadata review flag on upload/url/paperless intake rows for a reading, or clears a failed URL row. */
export function dismissIntake(s: Stores, target: string, actor?: string | null): number {
  const clean = target.trim();
  const uuid = clean.toLowerCase().startsWith("reading:") ? clean.slice(8) : clean;
  const ts = now();
  const r1 = s.data.prepare(
    "UPDATE intake SET status = 'dismissed', updated_by = ?, updated_at = ? WHERE (ident = ? OR lower(reading_uuid) = lower(?)) AND status IN ('review', 'failed')",
  ).run(actor ?? null, ts, clean, uuid);
  return r1.changes;
}

export interface ConfigureExcerptParams {
  reading: string;
  excerpt_range?: string | null;
  zotero_key?: string | null;
  zotero_library?: string;
  file_page?: number | null;
  page_label?: string | null;
  unpaginated?: boolean;
  actor?: string | null;
}

/**
 * One-step shelf-book excerpt setup (used from `/admin/intake` for Paperless scans and PDF excerpts):
 * marks `coverage = 'excerpt'`, records `excerpt_range`, optionally links to a parent shelf `book`
 * in Zotero (`relation = 'excerpt_of'`), optionally pins printed PDF page labels, and dismisses the
 * intake `review` flag.
 */
export function configureExcerpt(s: Stores, params: ConfigureExcerptParams) {
  const resolved = resolveReading(s, params.reading);
  const rawKey = params.zotero_key?.trim().toUpperCase() || null;
  if (rawKey && !/^[A-Z0-9]{8}$/.test(rawKey)) {
    throw new ToolError(`Invalid Zotero item key "${rawKey}" (expected an 8-character key).`, "invalid_zotero_key");
  }
  if (rawKey) {
    const book = s.index
      .prepare("SELECT key, item_type, trashed FROM zotero_items WHERE key = ?")
      .get(rawKey) as { key: string; item_type: string; trashed: number } | undefined;
    if (!book) {
      throw new ToolError(
        `Zotero item "${rawKey}" was not found in the local Zotero mirror. Sync Zotero first if it was recently added.`,
        "zotero_item_not_found",
      );
    }
    if (book.trashed) {
      throw new ToolError(`Zotero item "${rawKey}" is in the Zotero trash.`, "zotero_item_trashed");
    }
    if (book.item_type !== "book") {
      throw new ToolError(
        `Zotero item "${rawKey}" is a "${book.item_type}", not a shelf "book". Link non-book items from the reading detail page instead.`,
        "not_a_book",
      );
    }
  }
  const cleanRange = params.excerpt_range?.trim() || null;
  const cleanLabel = params.page_label?.trim() || null;
  const filePage = params.file_page ?? 1;

  if ((cleanLabel || params.unpaginated) && resolved.reading.format !== "pdf") {
    throw new ToolError("PDF page labels can only be pinned on PDF readings.", "not_pdf");
  }
  if (cleanLabel) {
    const pageCount = resolved.file?.page_count ?? 0;
    if (!Number.isInteger(filePage) || filePage < 1 || (pageCount > 0 && filePage > pageCount)) {
      throw new ToolError(`Invalid file_page ${filePage} (must be 1..${pageCount || "?"}).`, "invalid_pin");
    }
    if (!labelStyle(cleanLabel)) {
      throw new ToolError(`Invalid page_label "${cleanLabel}" (must be arabic like "82" or roman like "xii").`, "invalid_pin");
    }
  }

  // If this reading had a prepared (not sending/stalled) standalone Zotero filing and is now
  // being linked to a parent shelf book, release its reserved citekey and dismiss that filing.
  if (rawKey) {
    const fRow = s.data
      .prepare("SELECT status, detail, updated_at FROM intake WHERE ident = ?")
      .get(filingIdent(resolved.reading.uuid)) as { status: string; detail: string | null; updated_at: string } | undefined;
    const send = fRow ? sendState(fRow) : null;
    if (send === "sending" || send === "stalled") {
      throw new ToolError(
        `Cannot convert to a shelf-book excerpt while a standalone Zotero filing is ${send}; resolve it first.`,
        "filing_in_flight",
      );
    }
    if (fRow?.status === "prepared") {
      const prevKey = preparedCalls(fRow.detail).citekey;
      if (prevKey) releaseCitekey(s, prevKey);
      s.data.prepare("DELETE FROM citekey_reservations WHERE lower(reading_uuid) = lower(?)").run(resolved.reading.uuid);
      s.data
        .prepare("UPDATE intake SET status = 'dismissed', updated_by = ?, updated_at = ? WHERE ident = ?")
        .run(params.actor ?? null, now(), filingIdent(resolved.reading.uuid));
    }
  }

  const citeRes = pinCitekey(s, {
    reading: resolved.reading.uuid,
    coverage: "excerpt",
    excerpt_range: cleanRange,
    ...(rawKey ? { zotero_key: rawKey, zotero_library: params.zotero_library, relation: "excerpt_of" as const } : {}),
    actor: params.actor ?? null,
  });

  let labelRes: ReturnType<typeof pinPageLabels> | null = null;
  if (params.unpaginated) {
    labelRes = pinPageLabels(s, { reading: resolved.reading.uuid, unpaginated: true, actor: params.actor ?? null });
  } else if (cleanLabel) {
    labelRes = pinPageLabels(s, {
      reading: resolved.reading.uuid,
      ranges: [{ file_page: filePage, page_label: cleanLabel }],
      actor: params.actor ?? null,
    });
  }

  dismissIntake(s, resolved.reading.uuid, params.actor ?? null);
  return { reading: citeRes, labels: labelRes };
}
