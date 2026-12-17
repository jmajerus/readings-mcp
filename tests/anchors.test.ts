import type { AddressInfo } from "node:net";
import { afterAll, describe, expect, it } from "vitest";
import { anchorChanges, deleteAnchor, itemsFeed, reanchorAnchors, storeAnchor, verifyPassage } from "../src/anchors.js";
import { ingestFile } from "../src/files.js";
import { indexReadings } from "../src/indexer.js";
import { stopPdfWorkers } from "../src/pdf.js";
import { pinCitekey, pinPageLabels } from "../src/readings.js";
import { createHttpServer } from "../src/server.js";
import { makePdf, makeTestEnv } from "./fixtures.js";

afterAll(async () => {
  await stopPdfWorkers();
});

type Body = Record<string, unknown> & { anchor: Record<string, unknown>; reading: Record<string, unknown> };

const essayMd = `---
title: The Quiet Shift
author: Jane Doe
date: 2025-11-12
venue: The Atlantic
---

Opening paragraph about metrics and the people who keep them.

## The Problem of Scale

Counting everything is not the same as understanding anything at all.

A second thought on scale, which follows from the first.
`;

describe("quote-mcp API: verify, anchors, change log, re-anchoring", () => {
  it("verifies, stores, follows label pins, orphans, and deletes, as papers-mcp does", async () => {
    const env = makeTestEnv();
    try {
      const md = ingestFile(env.stores.data, env.stores.config.filesDir, { bytes: Buffer.from(essayMd, "utf8"), filename: "quiet.md", sourceKind: "cli" });
      const pdf = ingestFile(env.stores.data, env.stores.config.filesDir, {
        bytes: makePdf([
          ["Signal towers stood along the ridge for a century of watchful nights."],
          ["Bell Rock masonry withstood winter gales that toppled lesser towers."],
        ]),
        filename: "towers.pdf",
        sourceKind: "cli",
      });
      await indexReadings(env.stores.data, env.stores.index, { filesDir: env.stores.config.filesDir });

      // Items feed: both readings, keyed by reading_uuid, with an ETag
      const feed = itemsFeed(env.stores);
      const items = (JSON.parse(feed.body) as { version: number; items: { reading_uuid: string; key: string; zotero: unknown; sha256: string }[] }).items;
      expect(items.map((i) => i.key).sort()).toEqual([md.key, pdf.key].sort());
      expect(items.every((i) => i.zotero === null && i.sha256)).toBe(true);
      expect(feed.etag).toMatch(/^"[a-f0-9]{32}"$/);

      // Reflowable: no page label or locator; section and paragraph say where
      const v = verifyPassage(env.stores, { reading: md.key, text: "Counting everything is not the same as understanding anything" });
      expect(v.status).toBe(200);
      const vb = v.body as Body;
      expect(vb).toMatchObject({ match: true, exact: true, locator: null, page_label: null, label_source: "unpaginated", section: "The Problem of Scale", paragraph: 2 });
      expect(vb.reading).toMatchObject({ reading_uuid: md.uuid, key: md.key, zotero: null, format: "md", coverage: "full" });
      expect(vb.anchor.reading_uuid).toBe(md.uuid);
      expect(vb.anchor).not.toHaveProperty("zotero");
      expect(vb.anchor.paragraph).toBe(2);

      // A passage across two paragraphs: the anchor carries both ends, and storing it keeps them
      const span = verifyPassage(env.stores, { reading: md.key, text: "understanding anything at all. A second thought on scale" }).body as Body;
      expect(span).toMatchObject({ match: true, paragraph: 2, end_paragraph: 3 });
      expect(span.anchor).toMatchObject({ paragraph: 2, end_paragraph: 3 });
      expect(storeAnchor(env.stores, { quote_id: 11, anchor: span.anchor }).status).toBe(201);
      expect((storeAnchor(env.stores, { quote_id: 11, anchor: span.anchor }).body as { anchor: Record<string, unknown> }).anchor.end_paragraph).toBe(3);
      expect(deleteAnchor(env.stores, 11).status).toBe(204);
      expect(items.every((i) => Array.isArray((i as { former_uuids?: unknown }).former_uuids))).toBe(true);

      // item and book are aliases for reading
      expect((verifyPassage(env.stores, { item: md.uuid, text: "second thought on scale" }).body as Body).match).toBe(true);

      // No match: closest passages; errors as papers-mcp answers them
      const miss = verifyPassage(env.stores, { reading: md.key, text: "Counting sheep is the same as understanding sleep" });
      expect(miss.status).toBe(200);
      expect((miss.body as Body).match).toBe(false);
      expect(Array.isArray((miss.body as { closest: unknown[] }).closest)).toBe(true);
      expect(verifyPassage(env.stores, { reading: "reading:00000000-0000-4000-8000-000000000000", text: "x" })).toMatchObject({ status: 404, body: { error: "no-reading" } });
      expect(verifyPassage(env.stores, { text: "x" }).status).toBe(400);
      expect(verifyPassage(env.stores, { reading: md.key, text: "x".repeat(2001) }).status).toBe(400);

      // Store: 201, then 200 unchanged; tampered wording is stale
      expect(storeAnchor(env.stores, { quote_id: 7, anchor: vb.anchor }).status).toBe(201);
      expect(storeAnchor(env.stores, { quote_id: 7, anchor: vb.anchor })).toMatchObject({ status: 200 });
      expect((storeAnchor(env.stores, { quote_id: 7, anchor: vb.anchor }).body as { replaced?: boolean }).replaced).toBeUndefined();
      expect(storeAnchor(env.stores, { quote_id: 8, anchor: { ...vb.anchor, text: "Counting nothing" } })).toMatchObject({ status: 409, body: { error: "stale-anchor" } });
      expect(storeAnchor(env.stores, { quote_id: 8, anchor: { ...vb.anchor, sha256: "0".repeat(64) } }).status).toBe(409);
      expect(storeAnchor(env.stores, { quote_id: 0, anchor: vb.anchor }).status).toBe(400);
      // prefix and suffix are recomputed from the text, never taken from the request; a malformed reading is a 400
      const { prefix: _p, suffix: _s, ...bare } = vb.anchor;
      const recomputed = storeAnchor(env.stores, { quote_id: 12, anchor: bare });
      expect(recomputed.status).toBe(201);
      expect((recomputed.body as { anchor: Record<string, unknown> }).anchor.prefix).toBe(vb.anchor.prefix);
      expect(storeAnchor(env.stores, { quote_id: 13, anchor: { ...vb.anchor, reading: 42 } }).status).toBe(400);
      expect(deleteAnchor(env.stores, 12).status).toBe(204);

      // PDF with file labels: page_label null; after a pin the anchor is re-anchored with the printed label
      const pv = verifyPassage(env.stores, { reading: pdf.key, text: "Bell Rock masonry withstood winter gales", file_page: 2 }).body as Body;
      expect(pv).toMatchObject({ match: true, file_page: 2, page_label: null, locator: null, label_source: "file" });
      expect(storeAnchor(env.stores, { quote_id: 9, anchor: pv.anchor }).status).toBe(201);
      const pin = pinPageLabels(env.stores, { reading: pdf.key, ranges: [{ file_page: 1, page_label: "82" }] });
      expect(pin.anchors.reanchored).toBe(1);
      const afterPin = verifyPassage(env.stores, { reading: pdf.key, text: "Bell Rock masonry withstood winter gales" }).body as Body;
      expect(afterPin).toMatchObject({ page_label: "83", locator: "p. 83", label_source: "pinned" });

      // Change log: stored, stored, reanchored, numbered, with a stable log id
      const changes = anchorChanges(env.stores, "0").body as { log: string; changes: { seq: number; quote_id: number; kind: string; anchor: { page_label: string | null } }[]; last: number };
      expect(changes.changes.map((c) => [c.quote_id, c.kind])).toEqual([[11, "stored"], [11, "deleted"], [7, "stored"], [12, "stored"], [12, "deleted"], [9, "stored"], [9, "reanchored"]]);
      expect(changes.changes[6].anchor.page_label).toBe("83");
      expect(changes.last).toBe(changes.changes[6].seq);
      const later = anchorChanges(env.stores, String(changes.last)).body as { log: string; changes: unknown[] };
      expect(later.changes).toEqual([]);
      expect(later.log).toBe(changes.log);
      expect(anchorChanges(env.stores, "-1").status).toBe(400);

      // Words gone from the text: orphaned once, then left alone
      env.stores.index.prepare("UPDATE pages SET text = 'Entirely different words now.' WHERE reading_uuid = ? AND para_num = 2").run(md.uuid);
      expect(reanchorAnchors(env.stores.data, env.stores.index)).toEqual({ reanchored: 0, orphaned: 1, found: 0 });
      expect(reanchorAnchors(env.stores.data, env.stores.index)).toEqual({ reanchored: 0, orphaned: 0, found: 0 });

      // Delete: 204, then 404 no-anchor
      expect(deleteAnchor(env.stores, 7)).toEqual({ status: 204 });
      expect(deleteAnchor(env.stores, 7)).toMatchObject({ status: 404, body: { error: "no-anchor" } });
      const all = anchorChanges(env.stores, "0").body as { changes: { kind: string }[] };
      expect(all.changes.map((c) => c.kind)).toEqual(["stored", "deleted", "stored", "stored", "deleted", "stored", "reanchored", "orphaned", "deleted"]);
    } finally {
      env.cleanup();
    }
  });

  it("searches every excerpt of a shelf book, and refuses a passage in two of them", async () => {
    const env = makeTestEnv();
    try {
      const ch4 = ingestFile(env.stores.data, env.stores.config.filesDir, {
        bytes: Buffer.from("# Chapter 4\n\nThe keeper's log recorded every passing ship.\n\nA shared closing line.", "utf8"),
        filename: "ch4.md", sourceKind: "cli", coverage: "excerpt", excerptRange: "chap. 4",
      });
      const ch9 = ingestFile(env.stores.data, env.stores.config.filesDir, {
        bytes: Buffer.from("# Chapter 9\n\nStorms closed the harbour for a fortnight.\n\nA shared closing line.", "utf8"),
        filename: "ch9.md", sourceKind: "cli", coverage: "excerpt", excerptRange: "chap. 9",
      });
      await indexReadings(env.stores.data, env.stores.index, { filesDir: env.stores.config.filesDir });
      pinCitekey(env.stores, { reading: ch4.key, zotero_key: "BOOK1234", relation: "excerpt_of" });
      pinCitekey(env.stores, { reading: ch9.key, zotero_key: "BOOK1234", relation: "excerpt_of" });

      const hit = verifyPassage(env.stores, { book: "BOOK1234", text: "Storms closed the harbour for a fortnight" }).body as Body;
      expect(hit.match).toBe(true);
      expect(hit.reading).toMatchObject({ reading_uuid: ch9.uuid, coverage: "excerpt", excerpt_range: "chap. 9", zotero: { key: "BOOK1234", relation: "excerpt_of" } });
      expect(hit.section).toBe("Chapter 9");

      const viaZotero = verifyPassage(env.stores, { reading: `zotero:${env.stores.config.zotero.library}/BOOK1234`, text: "keeper's log recorded" }).body as Body;
      expect(viaZotero.reading.reading_uuid).toBe(ch4.uuid);

      const twice = verifyPassage(env.stores, { reading: "BOOK1234", text: "A shared closing line." });
      expect(twice.status).toBe(409);
      expect((twice.body as { error: string; readings: { reading_uuid: string }[] }).readings.map((r) => r.reading_uuid).sort()).toEqual([ch4.uuid, ch9.uuid].sort());

      expect(verifyPassage(env.stores, { reading: "zotero:groups/1/BOOK1234", text: "x" }).status).toBe(404);
    } finally {
      env.cleanup();
    }
  });

  it("serves the API on the LAN: items with ETag and 304, verify, anchors, changes, delete", async () => {
    const env = makeTestEnv();
    const md = ingestFile(env.stores.data, env.stores.config.filesDir, { bytes: Buffer.from(essayMd, "utf8"), filename: "quiet.md", sourceKind: "cli" });
    await indexReadings(env.stores.data, env.stores.index, { filesDir: env.stores.config.filesDir });
    const server = createHttpServer(env.stores);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const post = (path: string, body: unknown) => fetch(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    try {
      const items = await fetch(`${base}/api/readings/items`);
      expect(items.status).toBe(200);
      const etag = items.headers.get("etag")!;
      expect((await fetch(`${base}/api/readings/items`, { headers: { "if-none-match": etag } })).status).toBe(304);

      const v = await post("/api/verify", { reading: md.key, text: "A second thought on scale" });
      expect(v.status).toBe(200);
      const vb = (await v.json()) as Body;
      expect((await post("/api/anchors", { quote_id: 3, anchor: vb.anchor })).status).toBe(201);
      expect((await fetch(`${base}/api/verify`, { method: "POST", body: "not json" })).status).toBe(400);

      const ch = (await (await fetch(`${base}/api/anchors/changes?since=0`)).json()) as { changes: { kind: string }[] };
      expect(ch.changes.map((c) => c.kind)).toEqual(["stored"]);
      expect((await fetch(`${base}/api/anchors/3`, { method: "DELETE" })).status).toBe(204);
      expect((await fetch(`${base}/api/anchors/3`, { method: "DELETE" })).status).toBe(404);
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
      env.cleanup();
    }
  });
});

describe("Reader quotes through quote-mcp", () => {
  it("highlights anchored quotes, saves selections as the signed-in person, lists them on /admin/quotes, and redirects to quote-mcp", async () => {
    const env = makeTestEnv({ READINGS_QUOTE_MCP_URL: "http://mock-quote" });
    const md = ingestFile(env.stores.data, env.stores.config.filesDir, { bytes: Buffer.from(essayMd, "utf8"), filename: "quiet.md", sourceKind: "cli" });
    await indexReadings(env.stores.data, env.stores.index, { filesDir: env.stores.config.filesDir });
    const v = verifyPassage(env.stores, { reading: md.key, text: "A second thought on scale" }).body as Body;
    expect(storeAnchor(env.stores, { quote_id: 3, anchor: v.anchor }).status).toBe(201);

    const sent: { url: string; method: string; body: unknown }[] = [];
    env.stores.fetchFn = async (input, init) => {
      const url = String(input);
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      sent.push({ url, method: init?.method ?? "GET", body });
      if (url.startsWith("http://mock-quote/api/readings/quotes?")) {
        return Response.json({ reading: md.key, quotes: [{ id: 3, comment: "note", tags: ["scale"], flags: [] }], public_site: "quotes" });
      }
      if (url === "http://mock-quote/api/readings/quotes") return Response.json({ saved: true, quote: { id: 4 }, warnings: [] }, { status: 201 });
      if (url === "http://mock-quote/api/readings/public") {
        return Response.json({ site: "quotes", site_built_at: "2026-12-01T00:00:00Z", quotes: [{ quote_id: 3, shown: true, held: null }] });
      }
      return new Response("{}", { status: 404 });
    };

    const server = createHttpServer(env.stores);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const pages = (await (await fetch(`${base}/admin/readings/${md.uuid}/pages?start=1&count=40`)).json()) as { quotes: { id: number; start_page: number; tags: string[] }[]; quote_tags: string[]; public_site: string };
      expect(pages.quotes).toEqual([expect.objectContaining({ id: 3, start_page: (v.anchor.start_page as number) + 1, tags: ["scale"] })]);
      expect(pages.quote_tags).toEqual(["scale"]);
      expect(pages.public_site).toBe("quotes");

      const save = (headers: Record<string, string>) => fetch(`${base}/admin/readings/${md.uuid}/quotes`, {
        method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify({ text: "Opening paragraph about metrics", page: 1, tags: ["x"] }),
      });
      expect((await save({})).status).toBe(403);
      const saved = await save({ "sec-fetch-site": "same-origin" });
      expect(saved.status).toBe(200);
      expect(await saved.json()).toMatchObject({ saved: true, quote: { id: 4 } });
      expect(sent.find((s) => s.method === "POST" && s.url.endsWith("/api/readings/quotes"))?.body).toMatchObject({ work: md.key, text: "Opening paragraph about metrics", file_page: 1, tags: ["x"], by: "lan" });

      const adjustOther = await fetch(`${base}/admin/readings/${md.uuid}/quotes/99`, {
        method: "POST", headers: { "content-type": "application/json", "sec-fetch-site": "same-origin" },
        body: JSON.stringify({ text: "a", was: "b", at: { start_page: 1, start_offset: 0, end_page: 1, end_offset: 1 } }),
      });
      expect(adjustOther.status).toBe(404);

      const list = await fetch(`${base}/admin/quotes`);
      expect(list.status).toBe(200);
      const html = await list.text();
      expect(html).toContain("#3");
      expect(html).toContain("The Quiet Shift");
      expect(html).toContain("1 on quote-mcp's public site");

      const redirect = await fetch(`${base}/admin/quotes/3`, { redirect: "manual" });
      expect(redirect.status).toBe(302);
      expect(redirect.headers.get("location")).toBe("http://mock-quote/admin/quotes/3");

      const health = (await (await fetch(`${base}/health`)).json()) as { service: string; anchors: Record<string, number>; dependencies: unknown[] };
      expect(health).toMatchObject({ service: "readings-mcp", anchors: { verified: 1 }, dependencies: [] });
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
      env.cleanup();
    }
  });
});
