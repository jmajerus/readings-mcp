import { Readability } from "@mozilla/readability";
import { parseHTML } from "linkedom";
import type { StoredAuthor } from "../db.js";
import {
  type ExtractedMetadata,
  type ExtractedReading,
  buildOutlineAndSections,
  extractYear,
  normalizeIsoDate,
  parseAuthorName,
} from "./types.js";

export const HTML_EXTRACTOR_VERSION = 1;

interface JsonLdMeta {
  title?: string;
  authors: string[];
  date?: string;
  venue?: string;
  url?: string;
  itemType?: string;
}

function collectJsonLd(doc: Document): JsonLdMeta {
  const out: JsonLdMeta = { authors: [] };
  const scripts = doc.querySelectorAll('script[type="application/ld+json"]');
  const visit = (node: unknown) => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) { for (const x of node) visit(x); return; }
    const obj = node as Record<string, unknown>;
    if (Array.isArray(obj["@graph"])) visit(obj["@graph"]);
    const rawType = Array.isArray(obj["@type"]) ? obj["@type"].map(String) : obj["@type"] ? [String(obj["@type"])] : [];
    const articleType = rawType.find((t) => /Article|BlogPosting|NewsArticle|Report|Essay|WebPage/i.test(t));
    if (articleType) {
      if (!out.itemType) {
        if (/NewsArticle/i.test(articleType)) out.itemType = "newspaperArticle";
        else if (/BlogPosting/i.test(articleType)) out.itemType = "blogPost";
        else if (/Article|Essay/i.test(articleType)) out.itemType = "magazineArticle";
      }
      if (!out.title && typeof obj.headline === "string") out.title = obj.headline.trim();
      if (!out.title && typeof obj.name === "string") out.title = obj.name.trim();
      if (!out.date && typeof obj.datePublished === "string") out.date = obj.datePublished.trim();
      if (!out.url && typeof obj.url === "string") out.url = obj.url.trim();
      if (!out.url && typeof obj.mainEntityOfPage === "string") out.url = obj.mainEntityOfPage.trim();
      if (!out.url && obj.mainEntityOfPage && typeof obj.mainEntityOfPage === "object") {
        const id = (obj.mainEntityOfPage as Record<string, unknown>)["@id"];
        if (typeof id === "string") out.url = id.trim();
      }
      if (!out.venue && obj.publisher && typeof obj.publisher === "object") {
        const name = (obj.publisher as Record<string, unknown>).name;
        if (typeof name === "string") out.venue = name.trim();
      }
      const rawAuthors = Array.isArray(obj.author) ? obj.author : obj.author ? [obj.author] : [];
      for (const a of rawAuthors) {
        if (typeof a === "string" && a.trim()) out.authors.push(a.trim());
        else if (a && typeof a === "object" && typeof (a as Record<string, unknown>).name === "string") {
          out.authors.push(String((a as Record<string, unknown>).name).trim());
        }
      }
    }
  };
  for (const script of scripts) {
    try { visit(JSON.parse(script.textContent ?? "")); } catch { /* ignore malformed JSON-LD */ }
  }
  return out;
}

function metaContent(doc: Document, selectors: string[]): string | undefined {
  for (const sel of selectors) {
    const el = doc.querySelector(sel);
    const val = el?.getAttribute("content")?.trim();
    if (val) return val;
  }
  return undefined;
}

/** SingleFile browser extension stamps `<!-- Page saved with SingleFile url: https://... saved date: ... -->`. */
function singleFileHeader(html: string): { url?: string; savedDate?: string } {
  const m = /<!--[\s\S]{0,400}?Page saved with SingleFile[\s\S]{0,400}?-->/i.exec(html.slice(0, 2048));
  if (!m) return {};
  const url = /\burl:\s*(https?:\/\/\S+)/i.exec(m[0])?.[1];
  const savedDate = /\bsaved date:\s*([^\n\r]+?)(?:\s*-->|$)/i.exec(m[0])?.[1]?.trim();
  return { url, savedDate };
}

function splitAuthorList(raw: string): string[] {
  const cleaned = raw.replace(/^by\s+/i, "").trim();
  if (!cleaned) return [];
  // Split on "; ", " and ", " & " without breaking "Last, First".
  return cleaned.split(/\s*(?:;|\band\b|&)\s*/i).map((s) => s.trim()).filter(Boolean);
}

const cleanText = (s: string): string => s.replace(/\u00a0/g, " ").replace(/[ \t\f\v]+/g, " ").replace(/\s*\n\s*/g, " ").trim();

const HEADING_TAGS = new Set(["H1", "H2", "H3", "H4", "H5", "H6"]);
const BLOCK_TAGS = new Set(["P", "BLOCKQUOTE", "LI", "PRE", "FIGCAPTION", "DT", "DD", "H1", "H2", "H3", "H4", "H5", "H6"]);
const CONTAINER_TAGS = new Set(["DIV", "SECTION", "ARTICLE", "MAIN", "UL", "OL", "DL", "FIGURE", "HEADER", "BODY", "ASIDE", "BLOCKQUOTE", "TABLE", "TBODY", "THEAD", "TR", "TD", "TH"]);

function hasNestedBlock(el: Element): boolean {
  for (const child of el.children) {
    const tag = child.tagName.toUpperCase();
    if (BLOCK_TAGS.has(tag) || hasNestedBlock(child)) return true;
  }
  return false;
}

function walkBlocks(root: Element, out: { text: string; headingLevel: number }[]): void {
  for (const child of root.children) {
    const tag = child.tagName.toUpperCase();
    if (tag === "SCRIPT" || tag === "STYLE" || tag === "NOSCRIPT" || tag === "SVG" || tag === "NAV") continue;
    if (HEADING_TAGS.has(tag)) {
      const text = cleanText(child.textContent ?? "");
      if (text) out.push({ text, headingLevel: Number(tag.slice(1)) });
      continue;
    }
    if (tag === "PRE") {
      const text = (child.textContent ?? "").replace(/\r\n?/g, "\n").trim();
      if (text) out.push({ text, headingLevel: 0 });
      continue;
    }
    if (BLOCK_TAGS.has(tag) && !hasNestedBlock(child)) {
      const text = cleanText(child.textContent ?? "");
      if (text) out.push({ text, headingLevel: 0 });
      continue;
    }
    if (CONTAINER_TAGS.has(tag) || BLOCK_TAGS.has(tag)) {
      if (hasNestedBlock(child)) {
        walkBlocks(child, out);
      } else {
        const text = cleanText(child.textContent ?? "");
        if (text) out.push({ text, headingLevel: 0 });
      }
    }
  }
}

export function extractHtml(bytes: Uint8Array, sourceUrl?: string | null): ExtractedReading {
  const html = Buffer.from(bytes).toString("utf8");
  const sf = singleFileHeader(html);
  const { document } = parseHTML(html);

  const ld = collectJsonLd(document);
  const canonical = document.querySelector('link[rel="canonical"]')?.getAttribute("href")?.trim();
  const timeEl = document.querySelector("article time[datetime], time[datetime]")?.getAttribute("datetime")?.trim();

  const ogTitle = metaContent(document, ['meta[property="og:title"]', 'meta[name="twitter:title"]', 'meta[name="citation_title"]']);
  const docTitle = cleanText(document.querySelector("title")?.textContent ?? "");
  const venue = ld.venue ?? metaContent(document, ['meta[property="og:site_name"]', 'meta[name="application-name"]', 'meta[name="publisher"]']);
  const rawDocUrl = canonical ?? metaContent(document, ['meta[property="og:url"]']) ?? ld.url ?? sf.url ?? null;
  let url: string | null = sourceUrl ?? null;
  if (rawDocUrl) {
    try {
      const resolved = sourceUrl ? new URL(rawDocUrl, sourceUrl) : new URL(rawDocUrl);
      if (resolved.protocol === "http:" || resolved.protocol === "https:") {
        url = resolved.toString();
      }
    } catch {
      // Ignore malformed canonical/og:url and fall back to sourceUrl
    }
  }
  const rawDate = ld.date ?? metaContent(document, [
    'meta[property="article:published_time"]', 'meta[name="publish-date"]', 'meta[name="date"]',
    'meta[name="citation_publication_date"]', 'meta[name="dc.date"]', 'meta[name="dcterms.issued"]',
  ]) ?? timeEl;

  const metaAuthors: string[] = [...ld.authors];
  for (const el of document.querySelectorAll('meta[name="author"], meta[name="citation_author"], meta[name="dc.creator"], meta[property="article:author"]')) {
    const val = el.getAttribute("content")?.trim();
    if (val && !/^https?:\/\//i.test(val)) metaAuthors.push(...splitAuthorList(val));
  }

  // Run Readability on a fresh DOM so metadata queries above are untouched.
  const { document: readerDoc } = parseHTML(html);
  let article: ReturnType<Readability["parse"]> = null;
  try {
    article = new Readability(readerDoc).parse();
  } catch {
    article = null;
  }

  const title = (ld.title || ogTitle || article?.title?.trim() || docTitle || "").trim();
  if (!metaAuthors.length && article?.byline) {
    metaAuthors.push(...splitAuthorList(article.byline));
  }
  const seenAuthors = new Set<string>();
  const authors: StoredAuthor[] = [];
  for (const name of metaAuthors) {
    const key = name.toLowerCase();
    if (seenAuthors.has(key)) continue;
    seenAuthors.add(key);
    const parsed = parseAuthorName(name);
    if (parsed) authors.push(parsed);
  }

  const date = normalizeIsoDate(rawDate);
  const year = extractYear(date ?? rawDate);
  const itemType = ld.itemType ?? (metaContent(document, ['meta[property="og:type"]']) === "article" ? "magazineArticle" : "webpage");

  const blocks: { text: string; headingLevel: number }[] = [];
  if (article?.content) {
    const { document: contentDoc } = parseHTML(`<!doctype html><html><body>${article.content}</body></html>`);
    if (contentDoc.body) walkBlocks(contentDoc.body, blocks);
  }
  if (!blocks.length) {
    const fallback = document.querySelector("article") ?? document.querySelector("main") ?? document.body;
    if (fallback) walkBlocks(fallback, blocks);
  }
  if (!blocks.length && article?.textContent) {
    for (const para of article.textContent.split(/\n\s*\n/)) {
      const t = cleanText(para);
      if (t) blocks.push({ text: t, headingLevel: 0 });
    }
  }

  const { pages, outline } = buildOutlineAndSections(blocks);
  const metadata: ExtractedMetadata = {
    ...(title ? { title } : {}),
    ...(authors.length ? { authors } : {}),
    ...(date ? { date } : {}),
    ...(year ? { year } : {}),
    ...(venue ? { venue } : {}),
    ...(url ? { url } : {}),
    itemType,
  };

  return {
    pageKind: "location",
    pages,
    outline,
    metadata,
    extractorVersion: HTML_EXTRACTOR_VERSION,
  };
}
