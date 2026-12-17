import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { captureUrl, fetchPinnedTarget, isPrivateIp, validatePublicUrl } from "../src/capture.js";
import { reserveCitekey } from "../src/citekeys.js";
import { dismissIntake, fileReading, filingIdent, intakeWorklist } from "../src/filing.js";
import { stopPdfWorkers } from "../src/pdf.js";
import { citePassage, pinCitekey, resolveReading } from "../src/readings.js";
import { createHttpServer } from "../src/server.js";
import { scanUploads } from "../src/uploads.js";
import { ADDED_KEY, markSent, sendPrepared, setZoteroConnector } from "../src/zoteroMcp.js";
import { makeTestEnv } from "./fixtures.js";

afterEach(() => {
  setZoteroConnector(null);
});

afterAll(async () => {
  await stopPdfWorkers();
});

const publicResolver = async () => [{ address: "93.184.216.34" }];

describe("Stage 2: SSRF-safe URL capture", () => {
  it("blocks private IPs, all IPv6 IPv4-mapped/hex/NAT64/6to4 encodings, LAN hostnames, non-HTTP schemes, and redirects to loopback", async () => {
    expect(isPrivateIp("127.0.0.1")).toBe(true);
    expect(isPrivateIp("10.1.2.3")).toBe(true);
    expect(isPrivateIp("169.254.169.254")).toBe(true);
    expect(isPrivateIp("172.16.0.1")).toBe(true);
    expect(isPrivateIp("192.168.1.1")).toBe(true);
    expect(isPrivateIp("::1")).toBe(true);
    expect(isPrivateIp("0:0:0:0:0:0:0:1")).toBe(true);
    expect(isPrivateIp("fc00::1")).toBe(true);
    expect(isPrivateIp("fe80::1")).toBe(true);
    // IPv4-mapped IPv6 in BOTH dotted AND hex forms
    expect(isPrivateIp("::ffff:127.0.0.1")).toBe(true);
    expect(isPrivateIp("::ffff:7f00:1")).toBe(true);
    expect(isPrivateIp("0:0:0:0:0:ffff:7f00:1")).toBe(true);
    expect(isPrivateIp("::ffff:a00:1")).toBe(true); // 10.0.0.1
    expect(isPrivateIp("::ffff:a9fe:a9fe")).toBe(true); // 169.254.169.254
    // NAT64, 6to4, IPv4-compatible embedding loopback
    expect(isPrivateIp("64:ff9b::7f00:1")).toBe(true);
    expect(isPrivateIp("2002:7f00:1::1")).toBe(true);
    expect(isPrivateIp("::7f00:1")).toBe(true);
    // Public IPv4 and IPv6 pass
    expect(isPrivateIp("93.184.216.34")).toBe(false);
    expect(isPrivateIp("::ffff:5db8:d822")).toBe(false); // 93.184.216.34
    expect(isPrivateIp("2606:2800:220:1:248:1893:25c8:1946")).toBe(false);

    await expect(validatePublicUrl("file:///etc/passwd", publicResolver)).rejects.toThrow(/Only http/);
    await expect(validatePublicUrl("http://localhost:8000/health", publicResolver)).rejects.toThrow(/local\/LAN/);
    await expect(validatePublicUrl("http://holdings-mcp.localdomain:8000/api", publicResolver)).rejects.toThrow(/local\/LAN/);
    await expect(validatePublicUrl("http://169.254.169.254/latest/meta-data", publicResolver)).rejects.toThrow(/private IP/);
    await expect(validatePublicUrl("http://[::ffff:7f00:1]:8000/health", publicResolver)).rejects.toThrow(/private IP/);
    await expect(
      validatePublicUrl("https://evil.example.org/rebind", async () => [{ address: "192.168.1.20" }]),
    ).rejects.toThrow(/non-public address/);

    // Redirect hop to loopback is blocked
    const env = makeTestEnv();
    try {
      env.stores.fetchFn = async () =>
        new Response(null, { status: 302, headers: { location: "http://127.0.0.1:8000/api/holdings/readings" } });
      await expect(
        captureUrl(env.stores, { url: "https://example.org/jump", resolver: publicResolver }),
      ).rejects.toThrow(/private IP/);
    } finally {
      env.cleanup();
    }
  });

  it("pins HTTP socket connection strictly to the validated IP address without re-resolving DNS", async () => {
    let seenHostHeader = "";
    const srv = http.createServer((req, res) => {
      seenHostHeader = req.headers.host ?? "";
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("pinned-ok");
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const { port } = srv.address() as AddressInfo;
    try {
      // Hostname `nonexistent.invalid` would fail DNS if re-resolved, proving socket uses pinned `127.0.0.1`.
      const res = await fetchPinnedTarget({
        url: new URL(`http://nonexistent.invalid:${port}/test`),
        address: "127.0.0.1",
        family: 4,
      });
      expect(res.status).toBe(200);
      expect(Buffer.from(res.bytes).toString("utf8")).toBe("pinned-ok");
      expect(seenHostHeader).toBe(`nonexistent.invalid:${port}`);
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
    }
  });

  it("captures an HTML essay, indexes it immediately, deduplicates repeat URLs, and flags paywalls", async () => {
    const env = makeTestEnv();
    try {
      const articleHtml = `<!doctype html><html><head>
        <title>On Craftsmanship</title>
        <meta property="og:title" content="On Quiet Craftsmanship" />
        <meta property="og:site_name" content="The Essayist" />
        <meta name="author" content="Elena Ferrante" />
        <meta property="article:published_time" content="2025-07-04" />
      </head><body><article>
        <h1>On Quiet Craftsmanship</h1>
        <p>Durable tools reward sustained attention over many years of disciplined use in workshops and studies alike.</p>
        <h2>The Second Movement</h2>
        <p>When a reader quotes a web essay, keeping the raw HTML snapshot guarantees the words never drift away.</p>
      </article></body></html>`;

      env.stores.fetchFn = async (input) => {
        const u = String(input);
        if (u.includes("paywalled")) return new Response("Forbidden", { status: 403 });
        if (u.includes("js-shell")) {
          return new Response("<!doctype html><html><body><div id='app'></div></body></html>", {
            status: 200,
            headers: { "content-type": "text/html" },
          });
        }
        return new Response(articleHtml, { status: 200, headers: { "content-type": "text/html; charset=utf-8" } });
      };

      const cap = await captureUrl(env.stores, { url: "https://example.org/craftsmanship", resolver: publicResolver });
      expect(cap.deduplicated).toBe(false);
      expect(cap.title).toBe("On Quiet Craftsmanship");
      expect(cap.venue).toBe("The Essayist");
      expect(cap.year).toBe(2025);
      expect(cap.label_source).toBe("unpaginated");

      const cited = await citePassage(env.stores, {
        reading: cap.key,
        quote: "keeping the raw HTML snapshot guarantees the words never drift away",
      });
      expect(cited.position?.page_label).toBeNull();
      expect(cited.position?.section).toContain("The Second Movement");
      expect(cited.position?.paragraph).toBe(2);
      expect(cited.locator?.label).toBe("section");

      const dup = await captureUrl(env.stores, { url: "https://example.org/craftsmanship", resolver: publicResolver });
      expect(dup.deduplicated).toBe(true);
      expect(dup.key).toBe(cap.key);

      // Redirecting URL: initial short URL redirects to a different canonical URL; re-capturing EITHER deduplicates!
      env.stores.fetchFn = async (input) => {
        const u = String(input);
        if (u === "https://example.org/short-link") {
          return new Response(null, { status: 302, headers: { location: "https://example.org/canonical-article" } });
        }
        return new Response(
          `<!doctype html><html><head><title>Canonical Essay</title></head><body><article><h1>Canonical Essay</h1><p>A long enough body paragraph so Readability extracts full clean text from this redirected article without issue.</p></article></body></html>`,
          { status: 200, headers: { "content-type": "text/html; charset=utf-8" } },
        );
      };
      const redir1 = await captureUrl(env.stores, { url: "https://example.org/short-link", resolver: publicResolver });
      expect(redir1.deduplicated).toBe(false);
      expect(redir1.url).toBe("https://example.org/canonical-article");
      const redirDupInitial = await captureUrl(env.stores, { url: "https://example.org/short-link", resolver: publicResolver });
      expect(redirDupInitial.deduplicated).toBe(true);
      expect(redirDupInitial.key).toBe(redir1.key);
      const redirDupCanonical = await captureUrl(env.stores, { url: "https://example.org/canonical-article", resolver: publicResolver });
      expect(redirDupCanonical.deduplicated).toBe(true);
      expect(redirDupCanonical.key).toBe(redir1.key);

      // HTML <link rel="canonical"> takes precedence over fetched URL with tracking params
      env.stores.fetchFn = async () =>
        new Response(
          `<!doctype html><html><head><title>Tracked Essay</title><link rel="canonical" href="https://example.org/clean-canonical" /></head><body><article><h1>Tracked Essay</h1><p>A long enough body paragraph so Readability extracts full clean text and honors the rel=canonical URL declared in the document head.</p></article></body></html>`,
          { status: 200, headers: { "content-type": "text/html; charset=utf-8" } },
        );
      const tracked = await captureUrl(env.stores, {
        url: "https://example.org/clean-canonical?utm_source=newsletter",
        resolver: publicResolver,
      });
      expect(tracked.deduplicated).toBe(false);
      expect(tracked.url).toBe("https://example.org/clean-canonical");
      const trackedDupClean = await captureUrl(env.stores, {
        url: "https://example.org/clean-canonical",
        resolver: publicResolver,
      });
      expect(trackedDupClean.deduplicated).toBe(true);
      expect(trackedDupClean.key).toBe(tracked.key);

      // Restore paywall/js-shell mock
      env.stores.fetchFn = async (input) => {
        const u = String(input);
        if (u.includes("paywalled")) return new Response("Forbidden", { status: 403 });
        return new Response("<!doctype html><html><body><div id='app'></div></body></html>", {
          status: 200,
          headers: { "content-type": "text/html" },
        });
      };

      await expect(captureUrl(env.stores, { url: "https://example.org/paywalled", resolver: publicResolver })).rejects.toThrow(/SingleFile/);
      await expect(captureUrl(env.stores, { url: "https://example.org/js-shell", resolver: publicResolver })).rejects.toThrow(/SingleFile/);

      const wl = intakeWorklist(env.stores);
      expect(wl.counts.failed_urls).toBe(2);
      expect(dismissIntake(env.stores, "url:https://example.org/paywalled")).toBe(1);
    } finally {
      env.cleanup();
    }
  });
});

describe("Stage 2: upload-reading auto-ingest, Zotero filing, and /admin/intake", () => {
  it("auto-ingests upload drops untouched, handles citekey reservation conflicts, guards stalled adds, and streams browser uploads atomically", async () => {
    const env = makeTestEnv({ READINGS_ZOTERO_MCP_URL: "http://zotero-mcp.localdomain:8000/mcp" });
    const dropDir = path.join(env.dir, "upload-reading");
    fs.mkdirSync(dropDir, { recursive: true });
    env.stores.config.uploadDir = dropDir;

    try {
      const md1 = `---
title: Notes on Paper
author: Jane Doe
date: 2025-01-15
venue: Print Quarterly
---

# Rag Paper

Cotton rag paper outlasts wood pulp by centuries.
`;
      const md2 = `---
title: Notes on Paper Preservation
author: Jane Doe
date: 2025-03-20
venue: Print Quarterly
---

# Humidity

Stable humidity prevents foxing and brittle spines.
`;
      const md3 = `---
title: Notes on Binding
author: Jane Doe
date: 2025-06-01
venue: Print Quarterly
---

# Sewing

Linen thread holds signatures square under repeated opening.
`;
      fs.writeFileSync(path.join(dropDir, "rag-paper.md"), md1, "utf8");
      fs.writeFileSync(path.join(dropDir, "preservation.md"), md2, "utf8");
      fs.writeFileSync(path.join(dropDir, "binding.md"), md3, "utf8");

      const scan = await scanUploads(env.stores, { skipSettle: true });
      expect(scan.scanned).toBe(3);
      expect(scan.ingested).toBe(3);
      expect(scan.errors).toEqual([]);
      expect(fs.existsSync(path.join(dropDir, "rag-paper.md"))).toBe(true);

      const wl = intakeWorklist(env.stores);
      expect(wl.counts.unfiled).toBe(3);
      expect(wl.counts.review).toBe(3);

      // Simulate a pre-existing reservation by another reading on "doe2025notes" -> fileReading must skip it!
      expect(reserveCitekey(env.stores, "doe2025notes", "00000000-0000-0000-0000-000000000000")).toBe(true);
      expect(reserveCitekey(env.stores, "doe2025notes", "11111111-1111-1111-1111-111111111111")).toBe(false);

      const keys = wl.readings.map((r) => r.key);
      const prep = fileReading(env.stores, { readings: keys });
      expect(prep.batch).toHaveLength(3);
      const mintedKeys = prep.readings.map((r) => r.citekey as string);
      expect(mintedKeys).toEqual(["doe2025notesa", "doe2025notesb", "doe2025notesc"]);

      // Skipping a prepared reading releases its citekey reservation, and force re-prepare reuses it cleanly
      fileReading(env.stores, { readings: [keys[2]], skip: true, reason: "testing release" });
      const stillReserved = env.stores.data.prepare("SELECT 1 FROM citekey_reservations WHERE citekey = 'doe2025notesc'").get();
      expect(stillReserved).toBeUndefined();
      // Re-prepare keys[2] (was skipped, now gets doe2025notesc back!)
      const reprep = fileReading(env.stores, { readings: [keys[2]] });
      expect(reprep.readings[0].citekey).toBe("doe2025notesc");
      // Force re-prepare releases and reclaims doe2025notesc without bumping to suffix 'd'
      const forceReprep = fileReading(env.stores, { readings: [keys[2]], force: true });
      expect(forceReprep.readings[0].citekey).toBe("doe2025notesc");

      // A pinned citekey that collides with an existing Zotero item must be rejected before preparing
      env.stores.index.prepare(
        "INSERT INTO zotero_items (key, version, item_type, title, creators, citekey, trashed, data) VALUES ('EXIST999', 1, 'webpage', 'Existing', '[]', 'takenInZotero2025', 0, '{}')",
      ).run();
      pinCitekey(env.stores, { reading: keys[2], citekey: "takenInZotero2025" });
      expect(() => fileReading(env.stores, { readings: [keys[2]], force: true })).toThrow(/already used by Zotero item EXIST999/);
      pinCitekey(env.stores, { reading: keys[2], clear: true });
      // Re-prepare keys[2] cleanly so the sendPrepared test below runs with doe2025notesc
      fileReading(env.stores, { readings: [keys[2]], force: true });

      const firstCalls = prep.batch[0].calls;
      expect(firstCalls.map((c) => c.tool)).toEqual(["zotero_add_item", "zotero_batch_update", "zotero_update_item"]);
      expect(firstCalls[0].arguments.source_type).toBe("csl_json");
      expect(firstCalls[0].arguments.attach_mode).toBe("none");
      expect(firstCalls[1].arguments.item_keys).toEqual([ADDED_KEY]);
      expect((firstCalls[1].arguments.set_keys as Record<string, string>)["Reading-ID"]).toBe(keys[0]);
      expect(firstCalls[2].when).toBe("added");

      // Mock zotero-mcp connector:
      // 1st succeeds cleanly, 2nd stalls after zotero_add_item returned key, 3rd returns unparseable zotero_add_item reply (may_have_added!)
      const recorded: { tool: string; args: Record<string, unknown> }[] = [];
      let mode: "ok" | "fail-after-add" | "no-key" = "ok";
      setZoteroConnector(async () => ({
        async call(tool, args) {
          recorded.push({ tool, args });
          if (tool === "zotero_add_item") {
            const idx = recorded.filter((r) => r.tool === "zotero_add_item").length;
            if (idx === 1) {
              mode = "ok";
              return "Added item. Item key: `ZOT00001`";
            }
            if (idx === 2) {
              mode = "fail-after-add";
              return "Added item. Item key: `ZOT00002`";
            }
            mode = "no-key";
            return "Added item (key missing from response)";
          }
          if (mode === "fail-after-add") throw new Error("network reset");
          return "OK";
        },
        async close() {},
      }));

      const idents = wl.readings.map((r) => filingIdent(r.uuid));
      const sent = await sendPrepared(env.stores, idents, "owner");
      expect(sent[0]).toMatchObject({ ok: true, item_key: "ZOT00001" });
      expect(sent[1]).toMatchObject({ ok: false, stalled: true, item_key: "ZOT00002" });
      expect(sent[2]).toMatchObject({ ok: false, stalled: true, item_key: null });

      const resolved1 = resolveReading(env.stores, "ZOT00001");
      expect(resolved1.effective.key).toBe(keys[0]);

      // Retry 2nd (item_key already known): resumes at zotero_batch_update without re-calling zotero_add_item
      mode = "ok";
      const addsBefore = recorded.filter((r) => r.tool === "zotero_add_item").length;
      const retried2 = await sendPrepared(env.stores, [idents[1]], "owner", { retry: true });
      expect(retried2[0]).toMatchObject({ ok: true, item_key: "ZOT00002" });
      expect(recorded.filter((r) => r.tool === "zotero_add_item").length).toBe(addsBefore);

      // Retry 3rd blindly (may_have_added = true): REFUSED to prevent duplicate Zotero item!
      const blindRetry3 = await sendPrepared(env.stores, [idents[2]], "owner", { retry: true });
      expect(blindRetry3[0]).toMatchObject({ ok: false, stalled: true });
      expect(blindRetry3[0].error).toMatch(/may have already created an item/);
      expect(recorded.filter((r) => r.tool === "zotero_add_item").length).toBe(addsBefore);

      // Reconcile 3rd with the item key found in Zotero: skips zotero_add_item and completes cleanly!
      const reconciled3 = await sendPrepared(env.stores, [idents[2]], "owner", {
        retry: true,
        reconcileItemKeys: { [idents[2]]: "ZOT00003" },
      });
      expect(reconciled3[0]).toMatchObject({ ok: true, item_key: "ZOT00003" });
      expect(recorded.filter((r) => r.tool === "zotero_add_item").length).toBe(addsBefore);
      expect(resolveReading(env.stores, "ZOT00003").effective.key).toBe(keys[2]);

      // Test markSent helper on a synthetic stalled row
      env.stores.data.prepare(
        "INSERT INTO intake (ident, kind, input, status, created_at, updated_at) VALUES ('file:deadbeef', 'zotero_filing', 'reading:deadbeef', 'stalled', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')",
      ).run();
      expect(markSent(env.stores, ["file:deadbeef"], "owner")).toBe(1);

      // Test /admin/intake GET and streaming POST /admin/intake/upload (including filename collision handling!)
      const srv = createHttpServer(env.stores);
      await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
      const { port } = srv.address() as AddressInfo;
      const baseUrl = `http://127.0.0.1:${port}`;
      try {
        const page = await fetch(`${baseUrl}/admin/intake`);
        expect(page.status).toBe(200);
        const html = await page.text();
        expect(html).toContain("readings-mcp · Intake");
        expect(html).toContain("Capture web URL");

        // POST lacking Sec-Fetch-Site / same-origin Origin (or with cross-site header) is rejected with 403
        const noOrigin = await fetch(`${baseUrl}/admin/intake/upload`, {
          method: "POST",
          headers: { "x-filename": encodeURIComponent("blocked.md"), "content-type": "text/markdown" },
          body: "# Blocked\n\nMissing origin headers.",
        });
        expect(noOrigin.status).toBe(403);
        const crossSite = await fetch(`${baseUrl}/admin/intake/upload`, {
          method: "POST",
          headers: { "x-filename": encodeURIComponent("blocked.md"), "sec-fetch-site": "cross-site", "content-type": "text/markdown" },
          body: "# Blocked\n\nCross-site post.",
        });
        expect(crossSite.status).toBe(403);

        const up1 = await fetch(`${baseUrl}/admin/intake/upload`, {
          method: "POST",
          headers: {
            "x-filename": encodeURIComponent("browser-drop.md"),
            "sec-fetch-site": "same-origin",
            "content-type": "text/markdown",
          },
          body: "# Dropped from Browser\n\nA freshly uploaded note.",
        });
        expect(up1.status).toBe(200);
        const up1Json = (await up1.json()) as { key: string; title: string; deduplicated: boolean; path: string };
        expect(up1Json.deduplicated).toBe(false);
        expect(up1Json.title).toBe("Dropped from Browser");
        expect(up1Json.path).toBe("browser-drop.md");

        // Second distinct file with the SAME filename gets " (2)" atomically without EEXIST!
        const up2 = await fetch(`${baseUrl}/admin/intake/upload`, {
          method: "POST",
          headers: {
            "x-filename": encodeURIComponent("browser-drop.md"),
            origin: baseUrl,
            "content-type": "text/markdown",
          },
          body: "# Second Drop\n\nDifferent bytes with the same filename.",
        });
        expect(up2.status).toBe(200);
        const up2Json = (await up2.json()) as { path: string; title: string };
        expect(up2Json.path).toBe("browser-drop (2).md");
        expect(up2Json.title).toBe("Second Drop");

        // Streaming multipart/form-data upload fallback (no JS)
        const boundary = "----ReadingsTestBoundary7MA4YWxkTrZu0gW";
        const multipartBody =
          `--${boundary}\r\n` +
          `Content-Disposition: form-data; name="file"; filename="form-note.md"\r\n` +
          `Content-Type: text/markdown\r\n\r\n` +
          `# Multipart Essay\n\nStreamed straight from a browser form without buffering.\r\n` +
          `--${boundary}--\r\n`;
        const upMp = await fetch(`${baseUrl}/admin/intake/upload`, {
          method: "POST",
          redirect: "manual",
          headers: {
            origin: baseUrl,
            "content-type": `multipart/form-data; boundary=${boundary}`,
          },
          body: multipartBody,
        });
        expect(upMp.status).toBe(303);
        expect(decodeURIComponent(upMp.headers.get("location") ?? "")).toContain("Multipart Essay");
      } finally {
        await new Promise<void>((r) => srv.close(() => r()));
      }
    } finally {
      env.cleanup();
    }
  });
});
