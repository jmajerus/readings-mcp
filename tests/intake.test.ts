import fs from "node:fs";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { captureUrl, isPrivateIp, validatePublicUrl } from "../src/capture.js";
import { dismissIntake, fileReading, filingIdent, intakeWorklist } from "../src/filing.js";
import { stopPdfWorkers } from "../src/pdf.js";
import { citePassage, resolveReading } from "../src/readings.js";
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
  it("blocks private IPs, LAN hostnames, non-HTTP schemes, DNS rebinding to RFC1918, and redirects to loopback", async () => {
    expect(isPrivateIp("127.0.0.1")).toBe(true);
    expect(isPrivateIp("10.1.2.3")).toBe(true);
    expect(isPrivateIp("169.254.169.254")).toBe(true);
    expect(isPrivateIp("172.16.0.1")).toBe(true);
    expect(isPrivateIp("192.168.1.1")).toBe(true);
    expect(isPrivateIp("::1")).toBe(true);
    expect(isPrivateIp("fc00::1")).toBe(true);
    expect(isPrivateIp("::ffff:127.0.0.1")).toBe(true);
    expect(isPrivateIp("93.184.216.34")).toBe(false);

    await expect(validatePublicUrl("file:///etc/passwd", publicResolver)).rejects.toThrow(/Only http/);
    await expect(validatePublicUrl("http://localhost:8000/health", publicResolver)).rejects.toThrow(/local\/LAN/);
    await expect(validatePublicUrl("http://holdings-mcp.localdomain:8000/api", publicResolver)).rejects.toThrow(/local\/LAN/);
    await expect(validatePublicUrl("http://169.254.169.254/latest/meta-data", publicResolver)).rejects.toThrow(/private IP/);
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
        if (u.includes("js-shell")) return new Response("<!doctype html><html><body><div id='app'></div></body></html>", { status: 200, headers: { "content-type": "text/html" } });
        return new Response(articleHtml, { status: 200, headers: { "content-type": "text/html; charset=utf-8" } });
      };

      const cap = await captureUrl(env.stores, { url: "https://example.org/craftsmanship", resolver: publicResolver });
      expect(cap.deduplicated).toBe(false);
      expect(cap.title).toBe("On Quiet Craftsmanship");
      expect(cap.venue).toBe("The Essayist");
      expect(cap.year).toBe(2025);
      expect(cap.label_source).toBe("unpaginated");

      // Immediately citable with section + para_num and null page_label
      const cited = await citePassage(env.stores, {
        reading: cap.key,
        quote: "keeping the raw HTML snapshot guarantees the words never drift away",
      });
      expect(cited.anchor.page_label).toBeNull();
      expect(cited.anchor.section).toContain("The Second Movement");
      expect(cited.anchor.para_num).toBe(2);

      // Repeat URL deduplicates
      const dup = await captureUrl(env.stores, { url: "https://example.org/craftsmanship", resolver: publicResolver });
      expect(dup.deduplicated).toBe(true);
      expect(dup.key).toBe(cap.key);

      // Paywall & empty JS shell fail clearly and record in failed_urls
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
  it("auto-ingests upload-reading drops untouched, deduplicates, prepares Zotero calls with unique citekeys, and executes via zotero-mcp", async () => {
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
      fs.writeFileSync(path.join(dropDir, "rag-paper.md"), md1, "utf8");
      fs.writeFileSync(path.join(dropDir, "preservation.md"), md2, "utf8");

      const scan = await scanUploads(env.stores, { skipSettle: true });
      expect(scan.scanned).toBe(2);
      expect(scan.ingested).toBe(2);
      expect(scan.errors).toEqual([]);
      // Drop folder stays untouched for owner to clear
      expect(fs.existsSync(path.join(dropDir, "rag-paper.md"))).toBe(true);

      const wl = intakeWorklist(env.stores);
      expect(wl.counts.unfiled).toBe(2);
      expect(wl.counts.review).toBe(2);

      // Prepare filings for both: second should get an 'a' suffix if base citekeys collide (doe2025notes vs doe2025notesa)
      const keys = wl.readings.map((r) => r.key);
      const prep = fileReading(env.stores, { readings: keys });
      expect(prep.batch).toHaveLength(2);
      const mintedKeys = prep.readings.map((r) => r.citekey as string);
      expect(mintedKeys[0]).toBe("doe2025notes");
      expect(mintedKeys[1]).toBe("doe2025notesa");

      // Verify exact zotero-mcp call contract (attach_mode: "none", csl_json, Reading-ID, citation_key when: "added")
      const firstCalls = prep.batch[0].calls;
      expect(firstCalls.map((c) => c.tool)).toEqual(["zotero_add_item", "zotero_batch_update", "zotero_update_item"]);
      expect(firstCalls[0].arguments.source_type).toBe("csl_json");
      expect(firstCalls[0].arguments.attach_mode).toBe("none");
      expect(firstCalls[1].arguments.item_keys).toEqual([ADDED_KEY]);
      expect((firstCalls[1].arguments.set_keys as Record<string, string>)["Reading-ID"]).toBe(keys[0]);
      expect(firstCalls[2].when).toBe("added");

      // Mock zotero-mcp connector: first succeeds, second stalls after zotero_add_item
      const recorded: { tool: string; args: Record<string, unknown> }[] = [];
      let failNext = false;
      setZoteroConnector(async () => ({
        async call(tool, args) {
          recorded.push({ tool, args });
          if (failNext) throw new Error("network reset");
          if (tool === "zotero_add_item") {
            const idx = recorded.filter((r) => r.tool === "zotero_add_item").length;
            if (idx === 2) failNext = true;
            return idx === 1 ? "Added item. Item key: `ZOT00001`" : "Added item. Item key: `ZOT00002`";
          }
          return "OK";
        },
        async close() {},
      }));

      const idents = wl.readings.map((r) => filingIdent(r.uuid));
      const sent = await sendPrepared(env.stores, idents, "owner");
      expect(sent[0]).toMatchObject({ ok: true, item_key: "ZOT00001" });
      expect(sent[1]).toMatchObject({ ok: false, stalled: true, item_key: "ZOT00002" });

      // First reading is immediately linked to ZOT00001 in zotero_links!
      const resolved1 = resolveReading(env.stores, "ZOT00001");
      expect(resolved1.effective.key).toBe(keys[0]);

      // Retry the stalled second reading: resumes at zotero_batch_update (does NOT re-call zotero_add_item!)
      failNext = false;
      const beforeRetryAdds = recorded.filter((r) => r.tool === "zotero_add_item").length;
      const retried = await sendPrepared(env.stores, [idents[1]], "owner", { retry: true });
      expect(retried[0]).toMatchObject({ ok: true, item_key: "ZOT00002" });
      expect(recorded.filter((r) => r.tool === "zotero_add_item").length).toBe(beforeRetryAdds);

      // Test markSent helper on a synthetic stalled row
      env.stores.data.prepare(
        "INSERT INTO intake (ident, kind, input, status, created_at, updated_at) VALUES ('file:deadbeef', 'zotero_filing', 'reading:deadbeef', 'stalled', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')",
      ).run();
      expect(markSent(env.stores, ["file:deadbeef"], "owner")).toBe(1);

      // Test /admin/intake GET and drag-and-drop POST /admin/intake/upload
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

        const up = await fetch(`${baseUrl}/admin/intake/upload`, {
          method: "POST",
          headers: { "x-filename": encodeURIComponent("browser-drop.md"), "content-type": "text/markdown" },
          body: "# Dropped from Browser\n\nA freshly uploaded note.",
        });
        expect(up.status).toBe(200);
        const upJson = (await up.json()) as { key: string; title: string; deduplicated: boolean };
        expect(upJson.deduplicated).toBe(false);
        expect(upJson.title).toBe("Dropped from Browser");
      } finally {
        await new Promise<void>((r) => srv.close(() => r()));
      }
    } finally {
      env.cleanup();
    }
  });
});
