import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ingestFile } from "../src/files.js";
import { filingIdent } from "../src/filing.js";
import { commitPin, resolveReading } from "../src/readings.js";
import { refresh } from "../src/refresh.js";
import { createHttpServer } from "../src/server.js";
import { setZoteroConnector } from "../src/zoteroMcp.js";
import { type TestEnv, makeTestEnv } from "./fixtures.js";

// quote-mcp keeps a reading's quotes on a work of their own until the reading is filed. Whatever files or links it,
// quote-mcp is asked to refresh, so the quotes move to the Zotero item then rather than at its next import.
describe("telling quote-mcp a reading was filed", () => {
  let env: TestEnv;
  let uuid: string;
  let zoteroItems: unknown[];
  let told: { method?: string; path: string; link: string | undefined }[];
  let answer: () => Promise<Response>;

  beforeEach(() => {
    env = makeTestEnv({
      READINGS_ZOTERO_API: "http://holdings.test/zotero", READINGS_HOLDINGS_URL: "http://holdings.test", READINGS_QUOTE_MCP_URL: "http://quotes.test",
      READINGS_ZOTERO_MCP_URL: "http://zotero.test/mcp",
    });
    uuid = ingestFile(env.stores.data, env.stores.config.filesDir, {
      bytes: Buffer.from("# Essay\n\nA web essay about lighthouses.", "utf8"), filename: "essay.md", sourceKind: "cli", title: "Lighthouses", year: 2025,
      authors: [{ family: "Doe", given: "Jane" }],
    }).uuid;
    zoteroItems = [];
    told = [];
    answer = async () => Response.json({ folded: [], errors: [] });
    env.stores.fetchFn = async (input, init) => {
      const url = new URL(String(input));
      if (url.host === "quotes.test") {
        told.push({ method: init?.method, path: url.pathname, link: resolveReading(env.stores, uuid).effective.links[0]?.zotero_key });
        return answer();
      }
      if (url.pathname.endsWith("/items/top")) return new Response(JSON.stringify(zoteroItems), { headers: { "last-modified-version": "5" } });
      return Response.json([]);
    };
  });
  afterEach(() => {
    setZoteroConnector(null);
    vi.restoreAllMocks();
    env.cleanup();
  });

  const essay = (extra = "") => ({ key: "ESSAY001", version: 5, data: { itemType: "blogPost", title: "Lighthouses", creators: [], citationKey: "doe2025lighthouses", extra } });
  const asked = { method: "POST", path: "/api/refresh", link: "ESSAY001" };

  /** Posts one of the admin pages' forms, as the page itself does. */
  async function post(path: string, form: Record<string, string>) {
    const server = createHttpServer(env.stores);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const res = await fetch(base + path, { method: "POST", redirect: "manual", headers: { origin: base, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(form).toString() });
      expect(res.headers.get("location")).toMatch(/notice=/);
      expect(res.headers.get("location")).not.toMatch(/error=/);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  }

  it("after pin_citekey, which doesn't wait for the answer", async () => {
    zoteroItems = [essay(`Reading-ID: reading:${uuid}`)];
    answer = () => new Promise(() => {});
    expect(await commitPin(env.stores, { reading: uuid, zotero_key: "ESSAY001", citekey: "doe2025lighthouses" })).toMatchObject({ zotero_state: "matched", zotero_note: null });
    expect(told).toEqual([asked]);
    // Unlinking files nothing.
    await commitPin(env.stores, { reading: uuid, unlink_zotero_key: "ESSAY001" });
    expect(told).toHaveLength(1);
  });

  it("after pin_citekey where this server doesn't mirror Zotero, since the link is saved all the same", async () => {
    env.stores.config.zotero.apiBase = "off";
    expect(await commitPin(env.stores, { reading: uuid, zotero_key: "ESSAY001" })).toMatchObject({ zotero_state: "not_checked" });
    expect(told).toEqual([asked]);
  });

  it("after a sync links a reading by the Reading-ID in Zotero, and not when a sync links none", async () => {
    await refresh(env.stores);
    expect(told).toEqual([]);
    zoteroItems = [essay(`Reading-ID: reading:${uuid}`)];
    await refresh(env.stores);
    expect(told).toEqual([asked]);
    await refresh(env.stores);
    expect(told).toHaveLength(1);
  });

  it("after the intake page files it in Zotero", async () => {
    setZoteroConnector(async () => ({ call: async (tool) => (tool === "zotero_add_item" ? "Added item. Item key: `ESSAY001`" : "OK"), close: async () => {} }));
    await post("/admin/intake/send", { reading: uuid });
    expect(env.stores.data.prepare("SELECT status FROM intake WHERE ident = ?").pluck().get(filingIdent(uuid))).toBe("sent");
    expect(told).toEqual([asked]);
    // The refresh the page starts carries on after its answer; let it end before the stores close.
    await refresh(env.stores);
  });

  it("after an admin page links it to a Zotero item, or makes it a shelf book's excerpt", async () => {
    env.stores.index.prepare("INSERT INTO zotero_items (key, version, item_type, title, creators, trashed, data) VALUES ('BOOK0001', 1, 'book', 'Signal Towers', '[]', 0, '{}')").run();
    await post(`/admin/readings/${uuid}/zotero`, { action: "link", zotero_key: "ESSAY001", relation: "same" });
    expect(told).toEqual([asked]);
    await post(`/admin/readings/${uuid}/zotero`, { action: "unlink", unlink_key: "ESSAY001" });
    await post("/admin/intake/excerpt", { target: uuid, reading: uuid, excerpt_range: "chap. 4" });
    expect(told).toHaveLength(1);
    await post("/admin/intake/excerpt", { target: uuid, reading: uuid, excerpt_range: "chap. 4", zotero_key: "BOOK0001" });
    expect(told.slice(1)).toEqual([{ ...asked, link: "BOOK0001" }]);
  });

  it("logs a refusal, what quote-mcp couldn't refresh, and no answer, and says nothing in the pin's answer", async () => {
    zoteroItems = [essay(`Reading-ID: reading:${uuid}`)];
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const cases: [() => Promise<Response>, RegExp][] = [
      [async () => new Response(null, { status: 503 }), /quote-mcp answered 503/],
      [async () => Response.json({ folded: [], errors: ["readings-mcp's items: no answer"] }), /couldn't refresh everything.*readings-mcp's items: no answer/],
      [async () => { throw new Error("connection refused"); }, /can't be reached \(connection refused\)/],
    ];
    for (const [reply, line] of cases) {
      logged.mockClear();
      answer = reply;
      expect(await commitPin(env.stores, { reading: uuid, zotero_key: "ESSAY001", citekey: "doe2025lighthouses" })).toMatchObject({ zotero_state: "matched", zotero_note: null });
      await vi.waitFor(() => expect(logged.mock.calls.flat().join(" ")).toMatch(line));
    }
  });

  it("asks nothing with READINGS_QUOTE_MCP_URL off", async () => {
    env.stores.config.quoteMcpUrl = null;
    await commitPin(env.stores, { reading: uuid, zotero_key: "ESSAY001", citekey: "doe2025lighthouses" });
    expect(told).toEqual([]);
  });
});
