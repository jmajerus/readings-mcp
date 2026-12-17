import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { now, recordChange } from "./db.js";
import type { Stores } from "./readings.js";

/**
 * Executes prepared zotero-mcp filing calls on behalf of the owner when they click "File in Zotero"
 * on /admin/intake (matching papers-mcp/src/zoteroMcp.ts). readings-mcp never holds Zotero credentials;
 * zotero-mcp remains the sole writer.
 *
 * Calls execute in order; the item key returned by zotero_add_item substitutes for ADDED_KEY in later
 * calls, and remaining calls are persisted after every step so a mid-flight failure resumes safely.
 */

export const ADDED_KEY = "<the key zotero_add_item returned>";

/** Claim TTL without progress; older claims are treated as stalled for owner inspection. */
const SENDING_LAPSE = 15 * 60_000;

export interface Call {
  tool: string;
  arguments: Record<string, unknown>;
  when?: "added";
}

export interface ZoteroCaller {
  call(tool: string, args: Record<string, unknown>): Promise<string>;
  close(): Promise<void>;
}

export class ZoteroMcpError extends Error {}
export class ToolRefused extends ZoteroMcpError {}
class CutOff extends ZoteroMcpError {}

async function connect(url: string): Promise<ZoteroCaller> {
  const client = new Client({ name: "readings-mcp", version: "1" });
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(url)));
  } catch (error) {
    throw new ZoteroMcpError(`zotero-mcp at ${url} can't be reached: ${(error as Error).message}`);
  }
  return {
    async call(tool, args) {
      const result = await client.callTool({ name: tool, arguments: args }, undefined, { timeout: 180_000 });
      const text = ((result.content ?? []) as { type: string; text?: string }[])
        .filter((c) => c.type === "text")
        .map((c) => c.text ?? "")
        .join("\n");
      if (result.isError || /^\s*Error\b/.test(text)) {
        throw new ToolRefused(text.trim().slice(0, 500) || `${tool} failed.`);
      }
      return text;
    },
    close: () => client.close(),
  };
}

let connector: (url: string) => Promise<ZoteroCaller> = connect;

/** Tests replace the zotero-mcp MCP connection. */
export function setZoteroConnector(fn: ((url: string) => Promise<ZoteroCaller>) | null): void {
  connector = fn ?? connect;
}

/** Extracts the 8-character item key from zotero_add_item's report (`Item key: \`KEY\``). */
export function addedKey(text: string): string | null {
  return text.match(/Item key:\s*`?([A-Z0-9]{8})`?/i)?.[1]?.toUpperCase() ?? null;
}

export function preparedCalls(detail: string | null): {
  calls: Call[];
  error?: string;
  started?: boolean;
  may_have_added?: boolean;
  citekey?: string | null;
} {
  if (!detail) return { calls: [] };
  try {
    const d = JSON.parse(detail) as
      | Call[]
      | { calls?: Call[]; error?: string; started?: boolean; may_have_added?: boolean; citekey?: string | null };
    return Array.isArray(d)
      ? { calls: d }
      : { calls: d.calls ?? [], error: d.error, started: d.started, may_have_added: d.may_have_added, citekey: d.citekey };
  } catch {
    return { calls: [] };
  }
}

const hasPlaceholder = (v: unknown): boolean => v === ADDED_KEY || (Array.isArray(v) && v.includes(ADDED_KEY));

const fill = (call: Call, key: string): Call => ({
  ...call,
  arguments: Object.fromEntries(
    Object.entries(call.arguments).map(([k, v]) => [
      k,
      v === ADDED_KEY ? key : Array.isArray(v) ? v.map((x) => (x === ADDED_KEY ? key : x)) : v,
    ]),
  ),
});

export function sendState(row: { status: string; updated_at?: string | null }): "sending" | "stalled" | null {
  if (row.status === "stalled") return "stalled";
  if (row.status !== "sending") return null;
  return row.updated_at && Date.parse(row.updated_at) < Date.now() - SENDING_LAPSE ? "stalled" : "sending";
}

export interface SentResult {
  ident: string;
  reading_uuid: string | null;
  ok: boolean;
  item_key?: string | null;
  error?: string;
  stalled?: boolean;
}

/**
 * Sends prepared zotero-mcp calls for the given intake `idents` (`file:<uuid>`), transitioning
 * prepared → sending → sent (or back to prepared on refusal, or stalled on mid-flight cut-off).
 * Once sent, records the Zotero link in `data.zotero_links` immediately.
 */
export async function sendPrepared(
  s: Stores,
  idents: string[],
  by?: string,
  options: { retry?: boolean; confirmNotAdded?: boolean; reconcileItemKeys?: Record<string, string> } = {},
): Promise<SentResult[]> {
  if (!s.config.zoteroMcpUrl) {
    throw new ZoteroMcpError("Filing from /admin/intake is off (READINGS_ZOTERO_MCP_URL); ask an agent to make the calls instead.");
  }
  const get = s.data.prepare("SELECT ident, reading_uuid, title, status, item_key, detail, updated_at FROM intake WHERE ident = ?");
  const claim = s.data.prepare(`
    UPDATE intake SET status = 'sending', updated_by = ?, updated_at = ?
    WHERE ident = ? AND (status = 'prepared' OR (? AND (status = 'stalled' OR (status = 'sending' AND updated_at < ?))))
  `);
  const save = s.data.prepare(
    "UPDATE intake SET status = ?, item_key = COALESCE(?, item_key), detail = ?, updated_by = ?, updated_at = ? WHERE ident = ?",
  );
  const linkZotero = s.data.prepare(`
    INSERT INTO zotero_links (reading_uuid, zotero_library, zotero_key, relation, linked_by, linked_at)
    VALUES (?, ?, ?, 'same', ?, ?)
    ON CONFLICT(reading_uuid, zotero_library, zotero_key) DO NOTHING
  `);

  type Row = {
    ident: string;
    reading_uuid: string | null;
    title: string | null;
    status: string;
    item_key: string | null;
    detail: string | null;
    updated_at: string;
  };

  const out: SentResult[] = [];
  let zotero: ZoteroCaller | null = null;
  try {
    for (const ident of [...new Set(idents)]) {
      const before = get.get(ident) as Row | undefined;
      if (!before) continue;
      const beforeDetail = preparedCalls(before.detail);
      const reconciledKey = options.reconcileItemKeys?.[ident]?.trim().toUpperCase() || null;

      // Guard against blindly replaying zotero_add_item when a previous send stalled during or right
      // after zotero_add_item without returning a confirmed item key (would risk creating a duplicate!).
      if (
        options.retry &&
        sendState(before) === "stalled" &&
        beforeDetail.may_have_added &&
        !reconciledKey &&
        !options.confirmNotAdded
      ) {
        out.push({
          ident,
          reading_uuid: before.reading_uuid,
          ok: false,
          stalled: true,
          error:
            "zotero_add_item may have already created an item before stalling. Check Zotero: either provide its item key to finish linking, mark sent, or explicitly confirm it was not added before replaying.",
        });
        continue;
      }

      const lapsed = new Date(Date.now() - SENDING_LAPSE).toISOString();
      if (!claim.run(by ?? null, now(), ident, options.retry ? 1 : 0, lapsed).changes) {
        const st = sendState(before);
        if (st === "sending") out.push({ ident, reading_uuid: before.reading_uuid, ok: false, error: "Being filed already." });
        else if (st === "stalled") {
          out.push({
            ident,
            reading_uuid: before.reading_uuid,
            ok: false,
            stalled: true,
            error: "Last send was cut off: check Zotero, then retry or mark sent.",
          });
        }
        continue;
      }

      if (!zotero) {
        try {
          zotero = await connector(s.config.zoteroMcpUrl);
        } catch (error) {
          save.run(before.status === "sending" ? "stalled" : before.status, before.item_key, before.detail, by ?? null, now(), ident);
          throw error;
        }
      }

      let { calls, started = false, citekey } = beforeDetail;
      let key = reconciledKey ?? before.item_key;
      if (reconciledKey && calls[0]?.tool === "zotero_add_item") {
        // Owner confirmed the item exists in Zotero under reconciledKey; skip add and finish remaining calls.
        calls = calls.slice(1).map((c) => fill(c, reconciledKey));
      }
      let currentTool: string | null = null;
      try {
        while (calls.length) {
          const call = key ? fill(calls[0], key) : calls[0];
          currentTool = call.tool;
          if (Object.values(call.arguments).some(hasPlaceholder)) {
            throw new ToolRefused(`${call.tool} needs the key zotero_add_item returns, and there isn't one.`);
          }
          let text: string;
          try {
            text = await zotero.call(call.tool, call.arguments);
          } catch (error) {
            if (error instanceof ToolRefused) throw error;
            throw new CutOff(`${call.tool} was cut off (${(error as Error).message}); it may have been made.`);
          }
          let rest = calls.slice(1);
          if (call.tool === "zotero_add_item") {
            key = addedKey(text);
            if (!key) throw new CutOff(`zotero_add_item made or found an item but didn't return an item key: ${text.slice(0, 300)}`);
            if (/Already in library/i.test(text)) rest = rest.filter((c) => c.when !== "added");
          }
          calls = rest.map((c) => (key ? fill(c, key) : c));
          started = true;
          save.run("sending", key, JSON.stringify({ calls, started, citekey }), by ?? null, now(), ident);
        }
        const ts = now();
        s.data.transaction(() => {
          save.run("sent", key, JSON.stringify({ sent_at: ts, citekey }), by ?? null, ts, ident);
          if (before.reading_uuid && key) {
            linkZotero.run(before.reading_uuid, s.config.zotero.library, key, by ?? "zotero-mcp", ts);
            recordChange(s.data, {
              kind: "reading_filed",
              source: "admin",
              reading_uuid: before.reading_uuid,
              title: before.title,
              detail: `${s.config.zotero.library}/${key}`,
              actor: by ?? null,
            });
          }
        })();
        out.push({ ident, reading_uuid: before.reading_uuid, ok: true, item_key: key });
      } catch (error) {
        const message = (error as Error).message;
        const stalled = error instanceof CutOff;
        const mayHaveAdded = stalled && currentTool === "zotero_add_item" && !key;
        save.run(
          stalled ? "stalled" : "prepared",
          key,
          JSON.stringify({
            calls,
            error: message,
            started: started || stalled,
            ...(mayHaveAdded ? { may_have_added: true } : {}),
            citekey,
          }),
          by ?? null,
          now(),
          ident,
        );
        out.push({ ident, reading_uuid: before.reading_uuid, ok: false, item_key: key, error: message, ...(stalled ? { stalled } : {}) });
        if (!(error instanceof ToolRefused || error instanceof CutOff)) throw error;
      }
    }
  } finally {
    await zotero?.close().catch(() => undefined);
  }
  return out;
}

/** Marks a stalled filing as sent once a person confirmed it completed in Zotero. */
export function markSent(s: Stores, idents: string[], by?: string): number {
  const mark = s.data.prepare(`
    UPDATE intake SET status = 'sent', detail = ?, updated_by = ?, updated_at = ?
    WHERE ident = ? AND (status = 'stalled' OR (status = 'sending' AND updated_at < ?))
  `);
  const lapsed = new Date(Date.now() - SENDING_LAPSE).toISOString();
  return idents.reduce((n, ident) => n + mark.run(JSON.stringify({ sent_at: now(), marked: true }), by ?? null, now(), ident, lapsed).changes, 0);
}
