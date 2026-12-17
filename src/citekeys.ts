import { type CslItem as CitekeyCslItem, proposeCitekey } from "@jmajerus/citekey";
import { now } from "./db.js";
import type { Stores } from "./readings.js";
import { ADDED_KEY, type Call } from "./zoteroMcp.js";

/**
 * Citekey minting and reservation for readings filed in Zotero (matching papers-mcp/src/citekeys.ts).
 * Uses @jmajerus/citekey's `author-year-word` preset (e.g. `nye2011future`) and keeps keys unique
 * across Zotero items, pinned reading citekeys, active reservations, and pending filings with a–z suffixes.
 */

const RESERVATION_DAYS = 30;

export const CITEKEY_SHAPE = /^[A-Za-z0-9_][A-Za-z0-9_:.\-+]{0,79}$/;

/**
 * Every citekey currently taken or promised: Zotero items in index.db, pinned reading citekeys
 * in data.db, active reservations (auto-pruning expired or already-indexed ones), and citation_key
 * values inside prepared/sending/stalled intake filings.
 */
export function keysTaken(s: Stores): Set<string> {
  const taken = new Set<string>();
  for (const k of s.index.prepare("SELECT lower(citekey) FROM zotero_items WHERE citekey IS NOT NULL AND trashed = 0").pluck().all() as string[]) {
    taken.add(k);
  }
  for (const k of s.data.prepare("SELECT lower(citekey) FROM citekeys").pluck().all() as string[]) {
    taken.add(k);
  }

  const cutoff = new Date(Date.now() - RESERVATION_DAYS * 86_400_000).toISOString();
  const drop = s.data.prepare("DELETE FROM citekey_reservations WHERE citekey = ?");
  for (const r of s.data.prepare("SELECT citekey, reserved_at FROM citekey_reservations").all() as { citekey: string; reserved_at: string }[]) {
    if (taken.has(r.citekey.toLowerCase()) || r.reserved_at < cutoff) {
      drop.run(r.citekey);
    } else {
      taken.add(r.citekey.toLowerCase());
    }
  }

  for (const detail of s.data.prepare("SELECT detail FROM intake WHERE status IN ('prepared', 'sending', 'stalled') AND detail LIKE '%citation_key%'").pluck().all() as string[]) {
    for (const m of detail.matchAll(/"citation_key"\s*:\s*"([^"]+)"/g)) {
      taken.add(m[1].toLowerCase());
    }
  }
  return taken;
}

/** Holds a citekey atomically until Zotero sync indexes it (or 30 days elapse). False when held for a different reading. */
export function reserveCitekey(s: Stores, key: string, readingUuid: string | null = null, itemKey: string | null = null): boolean {
  const inserted = s.data.prepare(
    "INSERT OR IGNORE INTO citekey_reservations (citekey, reading_uuid, item_key, reserved_at) VALUES (?, ?, ?, ?)",
  ).run(key, readingUuid, itemKey, now()).changes;
  if (inserted > 0) return true;
  const held = s.data.prepare("SELECT reading_uuid, item_key FROM citekey_reservations WHERE citekey = ?").get(key) as
    | { reading_uuid: string | null; item_key: string | null }
    | undefined;
  if (!held) return false;
  if (readingUuid && held.reading_uuid?.toLowerCase() === readingUuid.toLowerCase()) return true;
  if (itemKey && held.item_key === itemKey) return true;
  return false;
}

/** Atomically mints and reserves a unique citekey under a write transaction, retrying on reservation conflict. */
export function mintAndReserveCitekey(
  s: Stores,
  csl: CitekeyCslItem,
  readingUuid: string,
  taken: Set<string> = keysTaken(s),
): string | null {
  return s.data.transaction(() => {
    for (let attempt = 0; attempt < 28; attempt++) {
      const candidate = mintCitekey(s, csl, taken);
      if (!candidate) return null;
      taken.add(candidate.toLowerCase());
      if (reserveCitekey(s, candidate, readingUuid)) return candidate;
    }
    return null;
  })();
}

export function releaseCitekey(s: Stores, key: string): void {
  s.data.prepare("DELETE FROM citekey_reservations WHERE citekey = ?").run(key);
}

/** What keeps @jmajerus/citekey from minting a reliable key unasked: missing author/editor or missing year. */
export function blockersOf(csl: CitekeyCslItem): string[] {
  const blockers: string[] = [];
  if (!csl.author?.length && !csl.editor?.length) blockers.push("no author");
  if (!csl.issued?.["date-parts"]?.[0]?.[0]) blockers.push("no year");
  return blockers;
}

/** Mints a unique citekey against `taken` (adding an a–z suffix if the base key is already used). */
export function mintCitekey(s: Stores, csl: CitekeyCslItem, taken: Set<string> = keysTaken(s)): string | null {
  const base = proposeCitekey(csl);
  if (!base) return null;
  if (!taken.has(base.toLowerCase())) return base;
  for (const suffix of "abcdefghijklmnopqrstuvwxyz") {
    const candidate = `${base}${suffix}`;
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
  return null;
}

/**
 * The zotero_update_item call that writes a minted/pinned citekey. For newly added items it waits
 * for zotero_add_item's key and carries `when: "added"` so an existing Zotero item keeps its own key.
 */
export function citekeyCall(key: string, itemKey: string = ADDED_KEY): Call {
  return {
    tool: "zotero_update_item",
    arguments: { item_key: itemKey, fields: { citation_key: key } },
    ...(itemKey === ADDED_KEY ? { when: "added" } : {}),
  };
}
