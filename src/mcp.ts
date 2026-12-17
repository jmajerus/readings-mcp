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
  commitPin,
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
        "Full-text search over the text of the owner's readings: saved web pages, articles, essays, reports, Markdown/DOCX/EPUB documents, uploaded PDFs, and scanned shelf-book chapters (coverage \"excerpt\", with excerpt_range). Returns ranked passages, each with its reading (reading:<uuid>, for read_reading and cite_passage), citekey, file_page (a position in the file: for reflowable formats a location, one paragraph or heading, never a page to cite), page_kind, page_label (the printed page number, only when it is a trusted printed number), label_source, section, paragraph (1-based body paragraph, reflowable formats), and a snippet with matches in «». has_more says whether more results follow; pass next_offset as offset for them. reading limits the search to one reading. Words are ANDed and match their other forms; put a phrase in double quotes. Without query, lists the readings the filters select, newest first.",
      inputSchema: {
        query: z.string().optional().describe('Words or "quoted phrases" to find. Omit to list readings by the filters.'),
        reading: z.string().optional().describe("Only this reading (reading:<uuid>, UUID, Zotero key, or citekey)."),
        title: z.string().optional().describe("Only readings whose title contains this text."),
        author: z.string().optional().describe("Only readings whose author contains this text."),
        venue: z.string().optional().describe("Only readings whose publication, site or publisher contains this text."),
        year: z.number().int().optional().describe("Only readings from this year."),
        year_from: z.number().int().optional().describe("Only readings from this year or later."),
        year_to: z.number().int().optional().describe("Only readings from this year or earlier."),
        item_type: z.string().optional().describe("Only this Zotero item type (webpage, blogPost, magazineArticle, newspaperArticle, bookSection, report, document, ...)."),
        format: z.enum(["pdf", "html", "md", "epub", "docx"]).optional().describe("Only this file format."),
        coverage: z.enum(["full", "excerpt"]).optional().describe("full: whole works; excerpt: chapters scanned from shelf books."),
        source_kind: z.enum(["upload", "url", "paperless", "cli"]).optional().describe("Only readings that came in this way."),
        collection: z.string().optional().describe("Only readings in this Zotero collection (key or name)."),
        zotero_key: z.string().optional().describe("Only readings linked to this Zotero item (a shelf book's key finds its excerpts)."),
        limit: z.number().int().min(1).max(50).optional().describe("Results to return (default 10)."),
        offset: z.number().int().min(0).optional().describe("Results to skip, for the next page: the previous result's next_offset (default 0)."),
        advanced: z.boolean().optional().describe("Pass query to SQLite FTS5 unchanged (OR, NOT, NEAR(), prefix*)."),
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
        "A reading's metadata (its Zotero record's, with local corrections), citekey, format, coverage and excerpt_range, Zotero links, page_count and page_kind, its outline (each entry with file_page and page_label), page_labels (as papers-mcp's and corpus-mcp's outlines give it: where page labels come from, first and last, inferred numbering with a suggested pin, and what to do when they are only file positions), and text_quality for PDFs.",
      inputSchema: {
        reading: z.string().describe("A reading: reading:<uuid> (as search_readings and holdings-mcp's find_work give it), a bare UUID, a Zotero item key or zotero:<library>/<key>, or a citekey."),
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
        "Contiguous text from a reading: a file_page range (for reflowable formats, locations: one paragraph or heading each), a printed page_label range (PDFs with printed numbers), one outline section, or a paragraph range (reflowable formats). Each block names its file_page, page_label (trusted printed numbers only), section and paragraph. Stops at max_chars on a block boundary; next_file_page says where to continue.",
      inputSchema: {
        reading: z.string().describe("A reading: reading:<uuid> (as search_readings and holdings-mcp's find_work give it), a bare UUID, a Zotero item key or zotero:<library>/<key>, or a citekey."),
        file_page: z.number().int().min(1).optional().describe("Where to start: a 1-based file page or location (default 1)."),
        end_file_page: z.number().int().min(1).optional().describe("Where to stop (default: the end, or the start for page_label)."),
        page_label: z.string().min(1).optional().describe("The printed page number to start at (PDFs with printed numbers), instead of file_page."),
        end_page_label: z.string().min(1).optional().describe("The printed page number to stop at."),
        section: z.string().optional().describe("An outline section's title or path to read, instead of a range."),
        paragraph: z.number().int().min(1).optional().describe("The 1-based body paragraph to start at (reflowable formats)."),
        end_paragraph: z.number().int().min(1).optional().describe("The paragraph to stop at."),
        max_chars: z.number().int().min(500).max(40000).optional().describe("Default 12000."),
        start_page: z.number().int().min(1).optional().describe("Former name of file_page, for one release."),
        end_page: z.number().int().min(1).optional().describe("Former name of end_file_page, for one release."),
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
        "One page of a PDF reading as a PNG image: to read a figure, table or scan, or to check the number printed on a page before pinning the numbering with pin_page_labels (in another portal). Not for reflowable formats (HTML, Markdown, EPUB, DOCX), which have no pages; read_reading reads them.",
      inputSchema: {
        reading: z.string().describe("A reading: reading:<uuid> (as search_readings and holdings-mcp's find_work give it), a bare UUID, a Zotero item key or zotero:<library>/<key>, or a citekey."),
        file_page: z.number().int().min(1).optional().describe("The 1-based file page (default 1)."),
        page_label: z.string().min(1).optional().describe("The printed page number, instead of file_page."),
        scale: z.number().min(1).max(4).optional().describe("Zoom: 1 is 72 dpi (default 1.5)."),
        dpi: z.number().int().min(72).max(300).optional().describe("Former way to set the zoom, for one release."),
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
        "A reading's citation, as papers-mcp's and corpus-mcp's cite_passage give it: the CSL JSON item (csl; id is the citekey; from Zotero through holdings-mcp when the reading is filed, else built here with a proposed citekey), a CSL locator, locator_text, the position, and warnings. Name the place by file_page (from search_readings or read_reading) or page_label range, by section, by paragraph range, or by the passage's words (quote, which also returns its anchor). The locator follows quote-mcp's ladder: a trusted printed page ({ label: \"page\" }); else the section path's chapter or section ({ label: \"chapter\" | \"section\" }); else the paragraph ({ label: \"paragraph\" }); else null. A file position is never cited as a page: PDFs whose labels are only file positions (label_source file) or that are unpaginated, and reflowable formats, are cited by section or paragraph. A chapter scanned from a shelf book and linked to it (relation excerpt_of) is cited as the book: the answer's book ({ zotero, citekey, title }) names it; cite book.citekey with this locator and never file the chapter. To save a quote, use quote-mcp's add_quote with this reading as the work.",
      inputSchema: {
        reading: z.string().describe("A reading: reading:<uuid> (as search_readings and holdings-mcp's find_work give it), a bare UUID, a Zotero item key or zotero:<library>/<key>, or a citekey."),
        file_page: z.number().int().min(1).optional().describe("Where the cited passage starts (a file page or location)."),
        end_file_page: z.number().int().min(1).optional().describe("Where it ends, if it spans pages or paragraphs."),
        page_label: z.string().min(1).optional().describe("The printed page number where it starts (PDFs with printed numbers)."),
        end_page_label: z.string().min(1).optional().describe("The printed page number where it ends."),
        section: z.string().optional().describe("An outline section's title or path, to cite the section as a whole."),
        paragraph: z.number().int().min(1).optional().describe("The 1-based body paragraph where it starts (reflowable formats)."),
        end_paragraph: z.number().int().min(1).optional().describe("The paragraph where it ends."),
        quote: z.string().optional().describe("The passage's words, to find its place instead of naming it (file_page or page_label narrows the search)."),
        ligatures: z.boolean().optional().describe("Tolerate ligature damage in PDF text when finding quote (default true)."),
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
        "Record a reading's citekey and its Zotero item: the last step of filing a reading (after zotero_add_item, and zotero_update_item putting \"Reading-ID: reading:<uuid>\" in Extra and setting citation_key). Give citekey and zotero_key (relation \"same\"), or for a chapter scanned from a shelf book, the book's zotero_key with relation \"excerpt_of\" (the book's citekey is left alone). Then it refreshes the Zotero mirror through holdings-mcp and answers with the match: zotero ({ library, key, citekey, relation, matched_by } or null), zotero_state (matched, citekey_differs, not_matched, or not_checked), and zotero_note saying what to fix when it isn't matched. A failed or slow refresh never undoes the pin; calling again re-checks. Also clears a pin (clear), unlinks an item (unlink_zotero_key), and sets coverage/excerpt_range.",
      inputSchema: {
        reading: z.string().describe("A reading: reading:<uuid> (as search_readings and holdings-mcp's find_work give it), a bare UUID, a Zotero item key or zotero:<library>/<key>, or a citekey."),
        citekey: z.string().optional().describe("The citekey to pin: the one set as the Zotero item's citation_key."),
        clear: z.boolean().optional().describe("Remove the pinned citekey."),
        zotero_key: z.string().optional().describe("The Zotero item to link (its 8-character key)."),
        zotero_library: z.string().optional().describe("Its Zotero library (default: this server's library)."),
        relation: z.enum(["same", "excerpt_of"]).optional().describe("same (default): the item is this reading; excerpt_of: the item is the shelf book this reading is a chapter of."),
        unlink_zotero_key: z.string().optional().describe("A Zotero item to unlink."),
        coverage: z.enum(["full", "excerpt"]).optional().describe("Whether the reading is the whole work or an excerpt."),
        excerpt_range: z.string().nullable().optional().describe("What an excerpt covers, e.g. \"chap. 4, pp. 82–104\"."),
      },
    },
    async (args) => {
      try {
        return jsonResult(await commitPin(stores, { ...args, actor: options.actor }));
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
