import { now } from "./db.js";
import { indexReadings, type IndexSummary } from "./indexer.js";
import { pollPaperless, type PaperlessPollSummary } from "./paperless.js";
import { publishSnapshot } from "./public/snapshot.js";
import { tellQuotes } from "./quoteMcp.js";
import type { Stores } from "./readings.js";
import { scanUploads, type UploadScanSummary } from "./uploads.js";
import { syncZoteroMirror, type ZoteroSyncSummary } from "./zotero.js";

export interface RefreshSummary {
  trigger: string;
  started_at: string;
  finished_at: string;
  ms: number;
  failed: number;
  zotero: ZoteroSyncSummary | { skipped: true; error?: string };
  uploads: UploadScanSummary;
  paperless: PaperlessPollSummary;
  index: IndexSummary;
  public_error?: string;
}

let inFlight: Promise<RefreshSummary> | null = null;
let queuedForce: Promise<RefreshSummary> | null = null;

/**
 * Runs one full refresh pass:
 * 1. Syncs the Zotero mirror slice from holdings-mcp (non-fatal if unreachable).
 * 2. Scans `READINGS_UPLOAD_DIR` and auto-ingests any settled new files.
 * 3. Polls Paperless-ngx (when configured) and ingests matching archived PDF/A scans.
 * 4. Indexes all active readings whose files or extractor versions changed.
 * 5. Logs the run in `refresh_runs`.
 *
 * Non-forced calls coalesce onto any in-flight refresh. Forced calls serialize behind
 * any active refresh (coalescing redundant queued forced calls) so two refresh passes
 * never mutate SQLite or index state concurrently.
 */
export async function refresh(
  stores: Stores,
  options: { trigger?: string; force?: boolean; skipZotero?: boolean; skipUploads?: boolean; skipPaperless?: boolean } = {},
): Promise<RefreshSummary> {
  if (!options.force && inFlight) return inFlight;
  if (options.force && queuedForce) return queuedForce;

  const run = async (): Promise<RefreshSummary> => {
    const trigger = options.trigger ?? "manual";
    const startedAt = now();
    const t0 = Date.now();
    const logs: string[] = [];

    let zotero: ZoteroSyncSummary | { skipped: true; error?: string } = { skipped: true };
    let zoteroError: string | null = null;

    if (!options.skipZotero && stores.config.zotero.apiBase && stores.config.zotero.apiBase.toLowerCase() !== "off") {
      try {
        zotero = await syncZoteroMirror(stores.data, stores.index, {
          apiBase: stores.config.zotero.apiBase,
          library: stores.config.zotero.library,
          apiKey: stores.config.zotero.apiKey,
          fetchFn: stores.fetchFn,
        });
        logs.push(
          `zotero: v${zotero.fromVersion}->v${zotero.toVersion}, upserted=${zotero.upserted}, deleted=${zotero.deleted}, linked=${zotero.linked}`,
        );
        if (zotero.linked) tellQuotes(stores);
      } catch (err) {
        zoteroError = err instanceof Error ? err.message : String(err);
        zotero = { skipped: true, error: zoteroError };
        logs.push(`zotero: error (${zoteroError})`);
      }
    }

    let uploads: UploadScanSummary = { scanned: 0, ingested: 0, deduplicated: 0, errors: [] };
    if (!options.skipUploads) {
      uploads = await scanUploads(stores, { skipIndex: true });
      if (uploads.error) logs.push(`uploads: error (${uploads.error})`);
      else if (uploads.scanned > 0) {
        logs.push(`uploads: scanned=${uploads.scanned}, ingested=${uploads.ingested}, dedup=${uploads.deduplicated}, errors=${uploads.errors.length}`);
      }
    }

    let paperless: PaperlessPollSummary = {
      configured: Boolean(stores.config.paperless),
      polled: 0,
      ingested: 0,
      deduplicated: 0,
      skipped: 0,
      errors: [],
    };
    if (!options.skipPaperless) {
      paperless = await pollPaperless(stores, { skipIndex: true });
      if (paperless.error) logs.push(`paperless: error (${paperless.error})`);
      else if (paperless.configured) {
        logs.push(
          `paperless: polled=${paperless.polled}, ingested=${paperless.ingested}, dedup=${paperless.deduplicated}, skipped=${paperless.skipped}, errors=${paperless.errors.length}`,
        );
      }
    }

    const index = await indexReadings(stores.data, stores.index, {
      filesDir: stores.config.filesDir,
      pandocPath: stores.config.pandocPath,
      force: options.force,
    });
    logs.push(
      `index: total=${index.total}, indexed=${index.indexed}, skipped=${index.skipped}, relabeled=${index.relabeled}, pruned=${index.pruned}, errors=${index.errors.length}`,
    );

    let publicError: string | null = null;
    if (stores.config.public) {
      try {
        const pub = await publishSnapshot(stores, stores.config.public, (line) => logs.push(line));
        logs.push(`public: readings=${pub.readings}, changed=${pub.changed}, link_errors=${pub.link_errors.length}`);
      } catch (err) {
        publicError = err instanceof Error ? err.message : String(err);
        logs.push(`public: error (${publicError})`);
      }
    }

    const finishedAt = now();
    const ms = Date.now() - t0;
    const zoteroFetched = "upserted" in zotero ? zotero.upserted : 0;
    const failed =
      index.errors.length +
      uploads.errors.length +
      paperless.errors.length +
      (zoteroError ? 1 : 0) +
      (uploads.error ? 1 : 0) +
      (paperless.error ? 1 : 0) +
      (publicError ? 1 : 0);

    const firstError =
      zoteroError ??
      uploads.error ??
      paperless.error ??
      (publicError ? `public: ${publicError}` : null) ??
      (uploads.errors[0] ? `upload ${uploads.errors[0].path}: ${uploads.errors[0].error}` : null) ??
      (paperless.errors[0] ? `paperless:${paperless.errors[0].paperless_id}: ${paperless.errors[0].error}` : null) ??
      (index.errors[0] ? `index ${index.errors[0].uuid}: ${index.errors[0].message}` : null);

    stores.index.prepare(`
      INSERT INTO refresh_runs (trigger, started_at, finished_at, ms, zotero_fetched, indexed, ingested, failed, error, log)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      trigger,
      startedAt,
      finishedAt,
      ms,
      zoteroFetched,
      index.indexed,
      uploads.ingested + paperless.ingested,
      failed,
      firstError,
      logs.join("\n"),
    );

    return {
      trigger,
      started_at: startedAt,
      finished_at: finishedAt,
      ms,
      failed,
      zotero,
      uploads,
      paperless,
      index,
      ...(publicError ? { public_error: publicError } : {}),
    };
  };

  const prev = inFlight;
  let promise!: Promise<RefreshSummary>;
  promise = (async (): Promise<RefreshSummary> => {
    if (prev) await prev.catch(() => undefined);
    if (queuedForce === promise) queuedForce = null;
    return run();
  })().finally(() => {
    if (inFlight === promise) inFlight = null;
    if (queuedForce === promise) queuedForce = null;
  });
  inFlight = promise;
  if (options.force && prev) queuedForce = promise;
  return promise;
}

export function startRefreshLoop(stores: Stores, intervalSeconds: number): () => void {
  if (!intervalSeconds || intervalSeconds <= 0) return () => {};
  const timer = setInterval(() => {
    refresh(stores, { trigger: "timer" }).catch((err) => {
      console.error("[readings-mcp] scheduled refresh failed:", err);
    });
  }, intervalSeconds * 1000);
  timer.unref();
  return () => clearInterval(timer);
}
