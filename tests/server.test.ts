import type { AddressInfo } from "node:net";
import { afterAll, describe, expect, it } from "vitest";
import { ingestFile } from "../src/files.js";
import { indexReadings } from "../src/indexer.js";
import { stopPdfWorkers } from "../src/pdf.js";
import { createHttpServer } from "../src/server.js";
import { makeTestEnv } from "./fixtures.js";

afterAll(async () => {
  await stopPdfWorkers();
});

async function startServer(env: ReturnType<typeof makeTestEnv>) {
  const server = createHttpServer(env.stores);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

describe("HTTP endpoints and Streamable HTTP /mcp", () => {
  it("serves /health, /api/holdings/readings with ETag+304, /api/csl, LAN gate, and /mcp tools", async () => {
    const env = makeTestEnv();
    const ing = ingestFile(env.stores.data, env.stores.config.filesDir, {
      bytes: Buffer.from(`---
title: Public Libraries and Quiet Spaces
author: Eric Klinenberg
date: 2018-09-10
venue: Palaces for the People
---

# Social Infrastructure

Public libraries welcome everyone without requiring a purchase.
`, "utf8"),
      filename: "libraries.md",
      sourceKind: "cli",
    });
    await indexReadings(env.stores.data, env.stores.index, { filesDir: env.stores.config.filesDir });

    const srv = await startServer(env);
    try {
      // 1. /health
      const health = await fetch(`${srv.baseUrl}/health`);
      expect(health.status).toBe(200);
      const hJson = (await health.json()) as { ok: boolean; readings: number; files: number };
      expect(hJson.ok).toBe(true);
      expect(hJson.readings).toBe(1);
      expect(hJson.files).toBe(1);

      // 2. /api/holdings/readings + ETag + 304
      const feed1 = await fetch(`${srv.baseUrl}/api/holdings/readings`);
      expect(feed1.status).toBe(200);
      const etag = feed1.headers.get("etag");
      expect(etag).toMatch(/^"[a-f0-9]{32}"$/);
      const feedBody = (await feed1.json()) as { version: number; readings: { reading_uuid: string; former_uuids: string[]; has_text: boolean; zotero: unknown; authors: unknown[] }[] };
      expect(feedBody.version).toBe(1);
      expect(feedBody.readings).toHaveLength(1);
      expect(`reading:${feedBody.readings[0].reading_uuid}`).toBe(ing.key);
      expect(feedBody.readings[0].has_text).toBe(true);
      expect(feedBody.readings[0].former_uuids).toEqual([]);
      expect(feedBody.readings[0].zotero).toBeNull();
      expect(feedBody.readings[0].authors.every((a) => typeof a === "string")).toBe(true);

      const feed304 = await fetch(`${srv.baseUrl}/api/holdings/readings`, { headers: { "if-none-match": etag! } });
      expect(feed304.status).toBe(304);

      // 3. /api/csl + strong ETag + 304 + invalidation on metadata edit
      const cslRes = await fetch(`${srv.baseUrl}/api/csl?key=${encodeURIComponent(ing.key)}`);
      expect(cslRes.status).toBe(200);
      const cslEtag = cslRes.headers.get("etag");
      expect(cslEtag).toMatch(/^"[a-f0-9]{32}"$/);
      expect(cslRes.headers.get("cache-control")).toBe("no-cache");
      const cslBody = (await cslRes.json()) as { key: string; item: { title: string; note: string } };
      expect(cslBody.item.title).toBe("Public Libraries and Quiet Spaces");
      expect(cslBody.item.note).toContain(ing.key);

      const cslByReading = await fetch(`${srv.baseUrl}/api/csl?reading=${encodeURIComponent(ing.key)}`);
      expect(cslByReading.status).toBe(200);
      expect(cslByReading.headers.get("etag")).toBe(cslEtag);

      const csl304 = await fetch(`${srv.baseUrl}/api/csl?reading=${encodeURIComponent(ing.key)}`, {
        headers: { "if-none-match": cslEtag! },
      });
      expect(csl304.status).toBe(304);
      expect(csl304.headers.get("etag")).toBe(cslEtag);

      env.stores.data.prepare("UPDATE readings SET title = 'Public Libraries (Revised)' WHERE uuid = ?").run(ing.uuid);
      const cslUpdated = await fetch(`${srv.baseUrl}/api/csl?reading=${encodeURIComponent(ing.key)}`, {
        headers: { "if-none-match": cslEtag! },
      });
      expect(cslUpdated.status).toBe(200);
      expect(cslUpdated.headers.get("etag")).not.toBe(cslEtag);
      const cslUpdatedBody = (await cslUpdated.json()) as { item: { title: string } };
      expect(cslUpdatedBody.item.title).toBe("Public Libraries (Revised)");
      env.stores.data.prepare("UPDATE readings SET title = 'Public Libraries and Quiet Spaces' WHERE uuid = ?").run(ing.uuid);

      const csl404 = await fetch(`${srv.baseUrl}/api/csl?key=nonexistent`);
      expect(csl404.status).toBe(404);

      // 4. Proxied Cloudflare header without Access JWT is rejected on /api/*
      const blocked = await fetch(`${srv.baseUrl}/api/holdings/readings`, { headers: { "cf-ray": "fake-edge" } });
      expect(blocked.status).toBe(401);

      // 5. POST /api/refresh
      const ref = await fetch(`${srv.baseUrl}/api/refresh`, { method: "POST" });
      expect(ref.status).toBe(200);
      const refBody = (await ref.json()) as { trigger: string; index: { total: number } };
      expect(refBody.trigger).toBe("api");
      expect(refBody.index.total).toBe(1);

      // 6. Streamable HTTP /mcp: initialize -> tools/list -> tools/call
      const mcpHeaders = { "content-type": "application/json", accept: "application/json, text/event-stream" };
      const listRes = await fetch(`${srv.baseUrl}/mcp`, {
        method: "POST",
        headers: mcpHeaders,
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
      });
      expect(listRes.status).toBe(200);
      const listJson = (await listRes.json()) as { result: { tools: { name: string }[] } };
      const names = listJson.result.tools.map((t) => t.name);
      expect(names).toEqual(
        expect.arrayContaining([
          "search_readings",
          "get_reading_outline",
          "read_reading",
          "render_page",
          "cite_passage",
          "pin_page_labels",
          "pin_citekey",
          "capture_url",
          "intake_worklist",
          "file_reading",
          "refresh",
          "status",
        ]),
      );

      const citeRes = await fetch(`${srv.baseUrl}/mcp`, {
        method: "POST",
        headers: mcpHeaders,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: {
            name: "cite_passage",
            arguments: { reading: ing.key, quote: "Public libraries welcome everyone without requiring a purchase." },
          },
        }),
      });
      expect(citeRes.status).toBe(200);
      const citeJson = (await citeRes.json()) as { result: { content: { text: string }[]; isError?: boolean } };
      expect(citeJson.result.isError).toBeFalsy();
      const parsed = JSON.parse(citeJson.result.content[0].text) as {
        position: { page_label: string | null; paragraph: number; section: string };
        locator: { label: string; locator: string } | null;
      };
      expect(parsed.position.page_label).toBeNull();
      expect(parsed.position.section).toBe("Social Infrastructure");
      expect(parsed.position.paragraph).toBe(1);
      expect(parsed.locator).toEqual({ label: "section", locator: "Social Infrastructure" });
    } finally {
      await srv.close();
      env.cleanup();
    }
  });
});
