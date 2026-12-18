import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { ingestFile } from "../src/files.js";
import { indexReadings } from "../src/indexer.js";
import { stopPdfWorkers } from "../src/pdf.js";
import { publishSnapshot } from "../src/public/snapshot.js";
import { citePassage, cslAnswer, pinCitekey, readingsFeed } from "../src/readings.js";
import { createHttpServer, createPublicServer } from "../src/server.js";
import { makeTestEnv } from "./fixtures.js";

afterAll(async () => {
  await stopPdfWorkers();
});

describe("Public catalogue (readings.majerus.us) and archival permalink contract (readings.linkcite.org)", () => {
  it("builds a metadata-only public.db snapshot, serves port 8001 with ETag/304, excludes private readings, and never leaks full text or notes", async () => {
    const env = makeTestEnv();
    const publicDbPath = join(env.dir, "public.db");
    env.stores.config.archiveUrl = "https://readings.linkcite.org";
    env.stores.config.public = {
      level: "catalogue",
      title: "Readings",
      url: "https://readings.majerus.us",
      holdings: "https://holdings.majerus.us",
      links: ["https://quotes.majerus.us"],
      file: publicDbPath,
      port: 8001,
      excludeTags: ["private"],
    };

    const pubReading = ingestFile(env.stores.data, env.stores.config.filesDir, {
      bytes: Buffer.from(`---
title: Public Domain Civic Essay
author: Jane Addams
date: 1902-01-01
venue: Civic Review
---

# Democracy and Social Ethics

SECRET_BODY_PHRASE_MUST_NOT_APPEAR_IN_PUBLIC_CATALOGUE.

## Charitable Effort

Another private body sentence that stays out of public.db.
`, "utf8"),
      filename: "addams.md",
      sourceKind: "cli",
      notes: "PRIVATE_OWNER_NOTE_NEVER_PUBLIC",
    });

    const excludedLocal = ingestFile(env.stores.data, env.stores.config.filesDir, {
      bytes: Buffer.from("---\ntitle: Private Diary Draft\n---\n\nPersonal reflections.\n", "utf8"),
      filename: "private.md",
      sourceKind: "cli",
    });
    env.stores.data.prepare("UPDATE readings SET public_exclude = 1 WHERE uuid = ?").run(excludedLocal.uuid);

    const excludedZotero = ingestFile(env.stores.data, env.stores.config.filesDir, {
      bytes: Buffer.from("---\ntitle: Zotero Private Tagged Essay\n---\n\nTagged private in Zotero.\n", "utf8"),
      filename: "zot-private.md",
      sourceKind: "cli",
    });
    env.stores.index
      .prepare(
        "INSERT INTO zotero_items (key, version, item_type, title, creators, year, citekey, trashed, data) VALUES ('PRIV0001', 1, 'webpage', 'Zotero Private Tagged Essay', '[]', 2025, 'priv2025', 0, ?)",
      )
      .run(JSON.stringify({ tags: [{ tag: "Private" }] }));
    pinCitekey(env.stores, { reading: excludedZotero.uuid, zotero_key: "PRIV0001", relation: "same" });

    // Seed a shelf book and an excerpt linked to it
    env.stores.index
      .prepare(
        "INSERT INTO zotero_items (key, version, item_type, title, creators, year, citekey, trashed, data) VALUES ('BOOK0001', 1, 'book', 'Classic Anthology', '[]', 1960, 'anthology1960', 0, '{}')",
      )
      .run();
    const excerptReading = ingestFile(env.stores.data, env.stores.config.filesDir, {
      bytes: Buffer.from("---\ntitle: Chapter Four Excerpt\nauthor: Alan Stevenson\ndate: 1960\n---\n\n# Lighthouse Optics\n\nBody text of chapter four.\n", "utf8"),
      filename: "ch4.md",
      sourceKind: "cli",
      coverage: "excerpt",
      excerptRange: "ch. 4, pp. 82–95",
    });
    pinCitekey(env.stores, { reading: excerptReading.uuid, zotero_key: "BOOK0001", relation: "excerpt_of" });

    // Add an alias for pubReading to verify 301 redirect on the public site
    const oldUuid = "11111111-1111-4111-8111-111111111111";
    env.stores.data
      .prepare("INSERT INTO reading_aliases (old_uuid, uuid, reason, at) VALUES (?, ?, 'merged', '2026-12-17T00:00:00Z')")
      .run(oldUuid, pubReading.uuid);

    await indexReadings(env.stores.data, env.stores.index, { filesDir: env.stores.config.filesDir });

    // Mock sibling public site (quotes.majerus.us)
    let siblingOnline = true;
    env.stores.fetchFn = (async (input: string | URL | Request) => {
      const u = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
      if (!siblingOnline) throw new Error("ECONNREFUSED");
      if (u.origin === "https://quotes.majerus.us" && u.pathname === "/site.json") {
        return Response.json({ version: 1, name: "Quotes", kind: "quotes", url: "https://quotes.majerus.us", level: "quotes", citekeys: "/api/public/citekeys" });
      }
      if (u.origin === "https://quotes.majerus.us" && u.pathname === "/api/public/citekeys") {
        return Response.json({
          citekeys: { addams1902public: "/works/addams1902public" },
          zotero_keys: {},
        });
      }
      return new Response("Not found", { status: 404 });
    }) as typeof fetch;

    const pubSrv = createPublicServer(publicDbPath);
    await new Promise<void>((r) => pubSrv.listen(0, "127.0.0.1", r));
    const pubBase = `http://127.0.0.1:${(pubSrv.address() as AddressInfo).port}`;

    try {
      // 1. Before first snapshot, public server answers 503 cleanly
      const before = await fetch(`${pubBase}/`);
      expect(before.status).toBe(503);

      // 2. Build snapshot -> publishes pubReading + excerptReading only (2 readings)
      const snap1 = await publishSnapshot(env.stores, env.stores.config.public!);
      expect(snap1.changed).toBe(true);
      expect(snap1.readings).toBe(2);
      expect(snap1.link_errors).toEqual([]);

      // Unchanged second build is a no-op
      const snap2 = await publishSnapshot(env.stores, env.stores.config.public!);
      expect(snap2.changed).toBe(false);

      // 3. Home, list, entry, ETag + 304, outline titles, zero body text / notes leak
      const home = await fetch(`${pubBase}/`);
      expect(home.status).toBe(200);
      const homeEtag = home.headers.get("etag");
      expect(homeEtag).toMatch(/^"[a-f0-9]{32}"$/);
      const homeHtml = await home.text();
      expect(homeHtml).toContain("Public Domain Civic Essay");
      expect(homeHtml).toContain("Chapter Four Excerpt");
      expect(homeHtml).not.toContain("Private Diary Draft");
      expect(homeHtml).not.toContain("Zotero Private Tagged Essay");
      expect(homeHtml).not.toContain("SECRET_BODY_PHRASE");
      expect(homeHtml).not.toContain("PRIVATE_OWNER_NOTE");

      const home304 = await fetch(`${pubBase}/`, { headers: { "if-none-match": homeEtag! } });
      expect(home304.status).toBe(304);

      const entryRes = await fetch(`${pubBase}/readings/${pubReading.uuid}`);
      expect(entryRes.status).toBe(200);
      const entryHtml = await entryRes.text();
      expect(entryHtml).toContain("Democracy and Social Ethics");
      expect(entryHtml).toContain("Charitable Effort");
      expect(entryHtml).toContain("https://quotes.majerus.us/works/addams1902public");
      expect(entryHtml).toContain("https://holdings.majerus.us/?key=reading:");
      expect(entryHtml).not.toContain("SECRET_BODY_PHRASE");
      expect(entryHtml).not.toContain("PRIVATE_OWNER_NOTE");

      // Search matches outline chapter titles
      const searchOutline = await (await fetch(`${pubBase}/readings?q=Charitable+Effort`)).text();
      expect(searchOutline).toContain("Public Domain Civic Essay");
      expect(searchOutline).not.toContain("Chapter Four Excerpt");

      // Alias redirects 301 permanently to canonical /readings/<uuid>
      const aliasRes = await fetch(`${pubBase}/readings/${oldUuid}`, { redirect: "manual" });
      expect(aliasRes.status).toBe(301);
      expect(aliasRes.headers.get("location")).toBe(`/readings/${pubReading.uuid}`);

      // /site.json and /api/public/citekeys
      const siteJson = (await (await fetch(`${pubBase}/site.json`)).json()) as { version: number; kind: string; level: string; citekeys: string };
      expect(siteJson).toMatchObject({ version: 1, kind: "readings", level: "catalogue", citekeys: "/api/public/citekeys" });

      const keysJson = (await (await fetch(`${pubBase}/api/public/citekeys`)).json()) as {
        citekeys: Record<string, string>;
        zotero_keys: Record<string, string>;
        reading_keys: Record<string, string>;
      };
      expect(keysJson.citekeys.addams1902public).toBe(`/readings/${pubReading.uuid}`);
      // excerpt_of must not claim parent shelf book's zotero_key or citekey
      expect(keysJson.zotero_keys["users/827407/BOOK0001"]).toBeUndefined();
      expect(keysJson.reading_keys[`reading:${excerptReading.uuid}`]).toBe(`/readings/${excerptReading.uuid}`);

      // 4. Private/admin/MCP/LAN endpoints are strictly 404 on the public server; POST is 405
      for (const blocked of ["/admin", "/mcp", "/health", "/api/holdings/readings", "/api/csl"]) {
        expect((await fetch(`${pubBase}${blocked}`)).status, blocked).toBe(404);
      }
      expect((await fetch(`${pubBase}/`, { method: "POST" })).status).toBe(405);

      // 5. Sibling site going down keeps previous cached links
      siblingOnline = false;
      const snapOffline = await publishSnapshot(env.stores, env.stores.config.public!);
      expect(snapOffline.link_errors).toHaveLength(1);
      const entryStillLinked = await (await fetch(`${pubBase}/readings/${pubReading.uuid}`)).text();
      expect(entryStillLinked).toContain("https://quotes.majerus.us/works/addams1902public");
    } finally {
      await new Promise<void>((r) => pubSrv.close(() => r()));
      env.cleanup();
    }
  });

  it("enforces rights_note on public_archive opt-in in admin UI and exposes archive_url across feeds, CSL, cite_passage, and catalogue", async () => {
    const env = makeTestEnv();
    const publicDbPath = join(env.dir, "public.db");
    env.stores.config.archiveUrl = "https://readings.linkcite.org";
    env.stores.config.public = {
      level: "catalogue",
      title: "Readings",
      url: "https://readings.majerus.us",
      holdings: null,
      links: [],
      file: publicDbPath,
      port: 8001,
      excludeTags: ["private"],
    };

    const ing = ingestFile(env.stores.data, env.stores.config.filesDir, {
      bytes: Buffer.from("---\ntitle: Rare 1910 Pamphlet\nauthor: Jane Addams\ndate: 1910\n---\n\nCivic settlements began in neighborhoods.\n", "utf8"),
      filename: "pamphlet.md",
      sourceKind: "cli",
    });
    await indexReadings(env.stores.data, env.stores.index, { filesDir: env.stores.config.filesDir });

    const adminSrv = createHttpServer(env.stores);
    await new Promise<void>((r) => adminSrv.listen(0, "127.0.0.1", r));
    const adminBase = `http://127.0.0.1:${(adminSrv.address() as AddressInfo).port}`;
    const headers = { origin: adminBase, "content-type": "application/x-www-form-urlencoded" };

    const pubSrv = createPublicServer(publicDbPath);
    await new Promise<void>((r) => pubSrv.listen(0, "127.0.0.1", r));
    const pubBase = `http://127.0.0.1:${(pubSrv.address() as AddressInfo).port}`;

    try {
      // Before opt-in: archive_url is null/absent everywhere
      expect(readingsFeed(env.stores).payload.readings[0].archive_url).toBeNull();
      expect((await cslAnswer(env.stores, ing.key)).payload.archive_url).toBeUndefined();

      // Reject public_archive without rights_note
      const noRights = await fetch(`${adminBase}/admin/readings/${ing.uuid}/edit`, {
        method: "POST",
        redirect: "manual",
        headers,
        body: new URLSearchParams({ title: "Rare 1910 Pamphlet", authors: "Jane Addams", year: "1910", public_archive: "1" }).toString(),
      });
      expect(noRights.status).toBe(303);
      expect(noRights.headers.get("location")).toContain("error=");

      // Reject conflicting public_exclude + public_archive
      const conflict = await fetch(`${adminBase}/admin/readings/${ing.uuid}/edit`, {
        method: "POST",
        redirect: "manual",
        headers,
        body: new URLSearchParams({
          title: "Rare 1910 Pamphlet",
          authors: "Jane Addams",
          year: "1910",
          public_exclude: "1",
          public_archive: "1",
          rights_note: "Public domain (1910)",
        }).toString(),
      });
      expect(conflict.status).toBe(303);
      expect(conflict.headers.get("location")).toContain("error=");

      // Valid opt-in with rights_note
      const ok = await fetch(`${adminBase}/admin/readings/${ing.uuid}/edit`, {
        method: "POST",
        redirect: "manual",
        headers,
        body: new URLSearchParams({
          title: "Rare 1910 Pamphlet",
          authors: "Jane Addams",
          year: "1910",
          public_archive: "1",
          rights_note: "Public domain (1910)",
        }).toString(),
      });
      expect(ok.status).toBe(303);
      expect(ok.headers.get("location")).toContain("notice=");

      const expectedArchiveUrl = `https://readings.linkcite.org/readings/${ing.uuid}/`;
      expect(readingsFeed(env.stores).payload.readings[0].archive_url).toBe(expectedArchiveUrl);

      const csl = await cslAnswer(env.stores, ing.key);
      expect(csl.payload.archive_url).toBe(expectedArchiveUrl);
      expect(csl.payload.item.URL).toBe(expectedArchiveUrl);

      const cited = await citePassage(env.stores, { reading: ing.key, quote: "Civic settlements began in neighborhoods." });
      expect(cited.archive_url).toBe(expectedArchiveUrl);

      // Rebuild public.db and verify public catalogue entry links to readings.linkcite.org with rights_note
      await publishSnapshot(env.stores, env.stores.config.public!);
      const entryHtml = await (await fetch(`${pubBase}/readings/${ing.uuid}`)).text();
      expect(entryHtml).toContain(expectedArchiveUrl);
      expect(entryHtml).toContain("Public domain (1910)");

      // /admin/health displays public catalogue and archive URL settings
      const healthHtml = await (await fetch(`${adminBase}/admin/health`)).text();
      expect(healthHtml).toContain("https://readings.majerus.us");
      expect(healthHtml).toContain("https://readings.linkcite.org");
    } finally {
      await new Promise<void>((r) => adminSrv.close(() => r()));
      await new Promise<void>((r) => pubSrv.close(() => r()));
      env.cleanup();
    }
  });
});
