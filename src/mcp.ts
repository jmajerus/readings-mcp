import { readFileSync } from "node:fs";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { captureUrl } from "./capture.js";
import { parseAuthorName } from "./extract/types.js";
import { fileReading, intakeWorklist } from "./filing.js";
import {
  type Stores,
  ToolError,
  citePassage,
  pinCitekey,
  pinPageLabels,
  readReading,
  readingOutline,
  readingsStatus,
  renderReadingPage,
  searchReadings,
} from "./readings.js";
import { refresh } from "./refresh.js";

const PKG = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
  name: string;
  version: string;
};

export const SERVER_VERSION = PKG.version;

function jsonResult(value: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }] };
}

function errorResult(err: unknown) {
  const message = err instanceof ToolError ? err.message : err instanceof Error ? err.message : String(err);
  return { isError: true, content: [{ type: "text" as const, text: message }] };
}

export function createMcpServer(stores: Stores, options: { actor?: string | null } = {}): McpServer {
  const server = new McpServer({ name: "readings-mcp", version: SERVER_VERSION });

  server.registerTool(
    "search_readings",
    {
      description:
        "Search readings (essays, blog posts, magazine/newspaper clips, scanned chapters, reports, DOCX/EPUB/Markdown/HTML/PDF documents) by full-text query and/or metadata filters. Omit query to browse/list readings.",
      inputSchema: {
        query: z.string().optional().describe("Full-text search query (supports quoted phrases)."),
        title: z.string().optional().describe("Filter by title substring."),
        author: z.string().optional().describe("Filter by author substring."),
        venue: z.string().optional().describe("Filter by publication/site/publisher substring."),
        year: z.number().int().optional().describe("Filter by publication year."),
        item_type: z.string().optional().describe("Filter by Zotero itemType (e.g. webpage, blogPost, magazineArticle, bookSection, document)."),
        format: z.enum(["pdf", "html", "md", "epub", "docx"]).optional().describe("Filter by archived file format."),
        coverage: z.enum(["full", "excerpt"]).optional().describe("Filter by full reading vs excerpt."),
        source_kind: z.enum(["upload", "url", "paperless", "cli"]).optional().describe("Filter by ingest source."),
        collection: z.string().optional().describe("Filter by Zotero collection key or name."),
        zotero_key: z.string().optional().describe("Filter by linked Zotero item key."),
        limit: z.number().int().min(1).max(50).optional().describe("Maximum results to return (default 15)."),
      },
    },
    async (args) => {
      try {
        return jsonResult(searchReadings(stores, args));
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    "get_reading_outline",
    {
      description:
        "Get a reading's bibliographic metadata, Zotero links, page/location count, label_source, text quality notes, and hierarchical section outline.",
      inputSchema: {
        reading: z.string().describe("Reading reference: reading:<uuid>, bare UUID, citekey, or Zotero key."),
      },
    },
    async ({ reading }) => {
      try {
        return jsonResult(readingOutline(stores, reading));
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    "read_reading",
    {
      description:
        "Read pages (for PDFs) or logical blocks/locations (for HTML, Markdown, EPUB, DOCX) from a reading by 1-based page range, printed page_label, or section heading.",
      inputSchema: {
        reading: z.string().describe("Reading reference: reading:<uuid>, bare UUID, citekey, or Zotero key."),
        start_page: z.number().int().min(1).optional().describe("1-based file page or location index to start reading."),
        end_page: z.number().int().min(1).optional().describe("1-based file page or location index to stop reading."),
        page_label: z.string().optional().describe("Printed page label (PDFs only, e.g. '14' or 'xii')."),
        section: z.string().optional().describe("Section title or outline path substring."),
        max_chars: z.number().int().min(500).max(40000).optional().describe("Maximum characters to return (default 16000)."),
      },
    },
    async (args) => {
      try {
        return jsonResult(readReading(stores, args));
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    "render_page",
    {
      description:
        "Render a single page of a PDF reading as a PNG image (e.g. to inspect figures, tables, scans, or printed page numbers before pinning labels).",
      inputSchema: {
        reading: z.string().describe("Reading reference: reading:<uuid>, bare UUID, citekey, or Zotero key."),
        file_page: z.number().int().min(1).optional().describe("1-based PDF file page (default 1)."),
        page_label: z.string().optional().describe("Printed page label to render."),
        dpi: z.number().int().min(72).max(300).optional().describe("Render resolution in DPI (default 150)."),
      },
    },
    async (args) => {
      try {
        const res = await renderReadingPage(stores, args);
        const { pngBase64, ...meta } = res;
        return {
          content: [
            { type: "image" as const, data: pngBase64, mimeType: "image/png" },
            { type: "text" as const, text: JSON.stringify(meta, null, 2) },
          ],
        };
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    "cite_passage",
    {
      description:
        "Verify a verbatim passage inside a reading and return its exact quote anchor, CSL JSON item, citekey, and safe locator hint. Never cites file positions as printed pages when label_source is 'file' or 'unpaginated'.",
      inputSchema: {
        reading: z.string().describe("Reading reference: reading:<uuid>, bare UUID, citekey, or Zotero key."),
        quote: z.string().describe("Exact or near-verbatim passage text to anchor."),
        file_page: z.number().int().min(1).optional().describe("Optional 1-based file page/location hint."),
        page_label: z.string().optional().describe("Optional printed page label hint."),
        ligatures: z.boolean().optional().describe("Allow ligature-tolerant matching on PDFs (default true)."),
      },
    },
    async (args) => {
      try {
        return jsonResult(await citePassage(stores, args));
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    "pin_page_labels",
    {
      description:
        "Pin printed page numbering ranges for a PDF reading (e.g. [{ file_page: 1, page_label: '82' }]), mark a PDF explicitly unpaginated, or clear an existing pin.",
      inputSchema: {
        reading: z.string().describe("Reading reference: reading:<uuid>, bare UUID, citekey, or Zotero key."),
        ranges: z
          .array(
            z.object({
              file_page: z.number().int().min(1),
              page_label: z.string().min(1),
            }),
          )
          .optional()
          .describe("Ordered list of { file_page, page_label } range starts."),
        unpaginated: z.boolean().optional().describe("Set true if this PDF has no printed page numbers to cite."),
        clear: z.boolean().optional().describe("Set true to remove an existing pin and re-run automatic label detection."),
      },
    },
    async (args) => {
      try {
        return jsonResult(pinPageLabels(stores, { ...args, actor: options.actor }));
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    "pin_citekey",
    {
      description:
        "Pin or clear a reading's canonical citekey, link/unlink it to a Zotero item (same work or excerpt_of a book), and optionally set coverage/excerpt_range.",
      inputSchema: {
        reading: z.string().describe("Reading reference: reading:<uuid>, bare UUID, citekey, or Zotero key."),
        citekey: z.string().optional().describe("Canonical citekey to pin."),
        clear: z.boolean().optional().describe("Clear an existing pinned citekey."),
        zotero_key: z.string().optional().describe("Zotero item key to link (8-char key)."),
        zotero_library: z.string().optional().describe("Zotero library path (defaults to READINGS_ZOTERO_LIBRARY)."),
        relation: z.enum(["same", "excerpt_of"]).optional().describe("Link relation: 'same' (default) or 'excerpt_of' (for book excerpts)."),
        unlink_zotero_key: z.string().optional().describe("Zotero item key to unlink."),
        coverage: z.enum(["full", "excerpt"]).optional().describe("Whether the reading is the full work or an excerpt."),
        excerpt_range: z.string().nullable().optional().describe("Human description of excerpt span (e.g. 'ch. 4, pp. 82–104')."),
      },
    },
    async (args) => {
      try {
        return jsonResult(pinCitekey(stores, { ...args, actor: options.actor }));
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    "capture_url",
    {
      description:
        "Fetch a public http/https web URL (SSRF-safe), archive its raw HTML/Markdown/PDF untouched in readings-mcp, extract Readability + OpenGraph/JSON-LD metadata, and index immediately for reading and citing.",
      inputSchema: {
        url: z.string().url().describe("Public http:// or https:// URL to capture."),
        title: z.string().optional().describe("Optional title override."),
        authors: z.array(z.string()).optional().describe("Optional author names override."),
        date: z.string().optional().describe("Optional publication date override (ISO YYYY-MM-DD or YYYY)."),
        venue: z.string().optional().describe("Optional publication/site name override."),
        item_type: z.string().optional().describe("Optional Zotero itemType override (e.g. blogPost, magazineArticle, webpage)."),
        force: z.boolean().optional().describe("Archive a fresh snapshot even if this URL was captured previously."),
      },
    },
    async (args) => {
      try {
        const authors = args.authors?.map(parseAuthorName).filter((a): a is NonNullable<typeof a> => a !== null);
        return jsonResult(
          await captureUrl(stores, {
            url: args.url,
            title: args.title,
            authors,
            date: args.date ?? null,
            venue: args.venue ?? null,
            item_type: args.item_type,
            force: args.force,
            actor: options.actor,
          }),
        );
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    "intake_worklist",
    {
      description:
        "List unfiled readings, auto-ingested upload drops and Paperless-ngx scans awaiting review, prepared/stalled Zotero filings, upload/Paperless status, and failed URL captures.",
      inputSchema: {
        state: z
          .enum(["unfiled", "needs_metadata", "review", "prepared", "sending", "stalled", "sent", "filed", "skipped"])
          .optional()
          .describe("Filter worklist by state."),
        source_kind: z.enum(["upload", "url", "paperless", "cli"]).optional().describe("Filter by ingest source."),
        limit: z.number().int().min(1).max(200).optional().describe("Maximum readings to return (default 50)."),
      },
    },
    async (args) => {
      try {
        return jsonResult(intakeWorklist(stores, args));
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    "file_reading",
    {
      description:
        "Prepare zotero-mcp calls (zotero_add_item with inline CSL JSON + attach_mode='none', Reading-ID in Extra, and minted/pinned citekey) for one or more readings. Never writes to Zotero directly; returns the calls for owner approval or /admin/intake.",
      inputSchema: {
        readings: z.array(z.string()).min(1).describe("List of reading references (reading:<uuid>, bare UUID, or citekey)."),
        collection: z.string().optional().describe("Target Zotero collection (defaults to READINGS_STAGING_COLLECTION)."),
        skip: z.boolean().optional().describe("Set true to mark these readings as skipped from Zotero filing."),
        reason: z.string().optional().describe("Optional reason when skip=true."),
        force: z.boolean().optional().describe("Re-prepare calls even if already prepared (ignored if sending/sent)."),
      },
    },
    async (args) => {
      try {
        return jsonResult(fileReading(stores, { ...args, actor: options.actor }));
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    "refresh",
    {
      description: "Sync the Zotero mirror slice from holdings-mcp, scan upload-reading, poll Paperless-ngx (if configured), and index any new or updated readings.",
      inputSchema: {
        force: z.boolean().optional().describe("Force re-extraction of all readings even if unchanged."),
        skip_zotero: z.boolean().optional().describe("Skip Zotero mirror sync and only index local files."),
        skip_paperless: z.boolean().optional().describe("Skip polling Paperless-ngx during this refresh."),
      },
    },
    async ({ force, skip_zotero, skip_paperless }) => {
      try {
        return jsonResult(
          await refresh(stores, {
            trigger: "mcp",
            force,
            skipZotero: skip_zotero,
            skipPaperless: skip_paperless,
          }),
        );
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    "status",
    {
      description: "Show readings-mcp inventory counts, index status, Zotero mirror sync version, label_source breakdown, and any extraction failures.",
      inputSchema: {},
    },
    async () => {
      try {
        return jsonResult(readingsStatus(stores));
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  return server;
}
