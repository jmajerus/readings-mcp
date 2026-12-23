import type { PublicSite, QuotePublic, ReaderAdjustRequest, ReaderQuote } from "@jmajerus/reader";
import type { Stores } from "./readings.js";

/**
 * quote-mcp, where quotes are kept (PLAN.md Stage 5), as papers-mcp's src/quoteMcp.ts talks to it. The Reader shows a
 * reading's quotes from it and saves new ones to it, through its LAN-only /api/readings/quotes. A browser that came
 * through the tunnel can't reach those routes, so this server calls them for the page. Where each quote is comes from
 * the anchors kept here (src/anchors.ts), which follow every re-index and pin.
 */

interface QuoteMcpQuote { id: number; comment: string | null; tags: string[]; flags: string[]; public?: QuotePublic; not_adjustable?: string | null }

interface LocalAnchor { quote_id: number; reading_uuid: string; start_page: number; start_offset: number; end_page: number; end_offset: number }

export class QuoteMcpError extends Error {}

async function call(base: string, method: "GET" | "POST", path: string, body?: unknown, fetchFn: typeof fetch = fetch, timeoutMs = 15_000): Promise<{ status: number; body: Record<string, unknown> }> {
  let res: Response;
  try {
    res = await fetchFn(base + path, {
      method, signal: AbortSignal.timeout(timeoutMs),
      ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
    });
  } catch (error) {
    throw new QuoteMcpError(`quote-mcp can't be reached (${(error as Error).message}).`);
  }
  return { status: res.status, body: (await res.json().catch(() => ({}))) as Record<string, unknown> };
}

/**
 * Tells quote-mcp a reading was filed in Zotero, or linked to an item there, by asking it to refresh: the reading's
 * quotes then move to the Zotero item's work now, rather than at quote-mcp's next import (every 30 minutes). Nothing
 * waits for it, and a failure is only logged, since that import does the same later.
 */
export function tellQuotes(s: Stores): void {
  const base = s.config.quoteMcpUrl;
  if (!base) return;
  const later = "its next import picks the reading up";
  void call(base, "POST", "/api/refresh", undefined, s.fetchFn, 90_000).then(({ status, body }) => {
    if (status !== 200) console.error(`[readings-mcp] quote-mcp answered ${status} to the refresh after a filing; ${later}.`);
    // It answers 200 with what it couldn't refresh in errors.
    else if (Array.isArray(body.errors) && body.errors.length) console.error(`[readings-mcp] quote-mcp couldn't refresh everything after a filing (${body.errors.join("; ")}); ${later}.`);
  }).catch((error: Error) => console.error(`[readings-mcp] ${error.message} It wasn't told of a filing; ${later}.`));
}

const work = (uuid: string) => `reading:${uuid}`;

/** Every quote quote-mcp has checked against the reading, and how much its public site shows. */
async function readingQuotes(s: Stores, base: string, uuid: string): Promise<{ all: QuoteMcpQuote[]; site: unknown }> {
  const r = await call(base, "GET", `/api/readings/quotes?reading=${encodeURIComponent(work(uuid))}`, undefined, s.fetchFn);
  if (r.status !== 200 || !Array.isArray(r.body.quotes)) throw new QuoteMcpError(`quote-mcp answered ${r.status} for this reading's quotes.`);
  return { all: r.body.quotes as QuoteMcpQuote[], site: r.body.public_site };
}

/**
 * The reading's quotes on stored pages from–to (0-based). quote-mcp says which quotes there are, with their notes and
 * tags; the anchors here say where. A quote whose anchor is orphaned isn't highlighted. tags are those on all the
 * reading's quotes, for the save bar's suggestions.
 */
export async function readerQuotes(s: Stores, base: string, uuid: string, from: number, to: number): Promise<{ quotes: ReaderQuote[]; tags: string[]; site?: PublicSite }> {
  const { all, site } = await readingQuotes(s, base, uuid);
  const anchor = s.data.prepare("SELECT * FROM anchors WHERE quote_id = ? AND status = 'verified'");
  const quotes: ReaderQuote[] = [];
  for (const q of all) {
    const a = anchor.get(q.id) as LocalAnchor | undefined;
    if (!a || a.reading_uuid.toLowerCase() !== uuid.toLowerCase() || a.start_page > to || a.end_page < from || q.flags.includes("anchor_lost")) continue;
    quotes.push({
      id: q.id, start_page: a.start_page + 1, start_offset: a.start_offset, end_page: a.end_page + 1, end_offset: a.end_offset,
      comment: q.comment, tags: q.tags, flags: q.flags, ...(q.public ? { public: q.public } : {}), ...(q.not_adjustable ? { not_adjustable: q.not_adjustable } : {}),
    });
  }
  return {
    quotes, tags: [...new Set(all.flatMap((q) => q.tags))].sort((a, b) => a.localeCompare(b)),
    ...(site === "quotes" || site === "catalogue" || site === "none" ? { site } : {}),
  };
}

export interface ReaderSave { text: string; page?: number; comment?: string; tags?: string[]; request_id?: string }

/** Saves the Reader's selection with quote-mcp's add_quote, recorded as the person saving it. */
export async function saveReaderQuote(s: Stores, base: string, uuid: string, save: ReaderSave, by: string) {
  const { page, ...rest } = save;
  return readerAnswer(await call(base, "POST", "/api/readings/quotes", { work: work(uuid), ...rest, ...(page ? { file_page: page } : {}), by }, s.fetchFn));
}

/**
 * Moves the ends of one of the reading's quotes to where the Reader's handles were dragged. quote-mcp goes by the
 * quote's number alone, so another work's quote is refused here: null.
 */
export async function adjustReaderQuote(s: Stores, base: string, uuid: string, quote: number, adjust: ReaderAdjustRequest, by: string) {
  const { all } = await readingQuotes(s, base, uuid);
  if (!all.some((q) => q.id === quote)) return null;
  return readerAnswer(await call(base, "POST", `/api/readings/quotes/${quote}/adjust`, { ...adjust, by }, s.fetchFn));
}

/** quote-mcp's answer to a save or an adjustment, as the page shows it. */
function readerAnswer(r: { status: number; body: Record<string, unknown> }) {
  const b = r.body;
  if ((r.status === 200 && b.saved === true) || r.status === 201) return { saved: true, quote: b.quote, warnings: (b.warnings as string[] | undefined) ?? [] };
  if (r.status === 200) return { saved: false, already: true, reason: (b.reason as string | undefined) ?? "Already saved.", quote: b.quote };
  if (r.status === 422) {
    const closest = ((b.closest as { file_page?: number; page?: number }[] | undefined) ?? []).map((c) => ({ ...c, page: c.page ?? c.file_page }));
    return { saved: false, reason: (b.message as string | undefined) ?? "Not found in the reading.", closest };
  }
  if (r.status === 502 || r.status === 503) throw new QuoteMcpError("quote-mcp couldn't check the passage against this reading.");
  throw new QuoteMcpError(`quote-mcp answered ${r.status}${typeof b.error === "string" ? ` (${b.error})` : ""}.`);
}

/** What quote-mcp's public site shows: its level, when it was last built, and each quote's decision. */
export interface PublicFlags { site: PublicSite; builtAt: string | null; quotes: Map<number, QuotePublic> }

/**
 * quote-mcp's public decision for these quotes (POST /api/readings/public), asked on each view of /admin/quotes so it
 * is never a stale copy. Null when quote-mcp can't say within 2 seconds: the page shows the quotes without it.
 */
export async function publicFlags(s: Stores, base: string, ids: number[]): Promise<PublicFlags | null> {
  try {
    const res = await (s.fetchFn ?? fetch)(`${base}/api/readings/public`, {
      method: "POST", signal: AbortSignal.timeout(2_000), headers: { "content-type": "application/json" }, body: JSON.stringify({ ids }),
    });
    if (res.status !== 200) {
      await res.body?.cancel().catch(() => {});
      return null;
    }
    const b = (await res.json()) as { site?: unknown; site_built_at?: unknown; quotes?: unknown };
    if ((b.site !== "quotes" && b.site !== "catalogue" && b.site !== "none") || !Array.isArray(b.quotes)) return null;
    const quotes = new Map<number, QuotePublic>();
    for (const q of b.quotes as { quote_id?: unknown; shown?: unknown; held?: unknown; promoted?: unknown }[]) {
      if (Number.isSafeInteger(q.quote_id) && typeof q.shown === "boolean") {
        quotes.set(q.quote_id as number, { shown: q.shown, held: typeof q.held === "string" ? q.held : null, ...(q.promoted === true ? { promoted: true } : {}) });
      }
    }
    return { site: b.site, builtAt: typeof b.site_built_at === "string" ? b.site_built_at : null, quotes };
  } catch {
    return null;
  }
}
