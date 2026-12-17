import type { StoredAuthor } from "../db.js";
import {
  type ExtractedMetadata,
  type ExtractedReading,
  buildOutlineAndSections,
  extractYear,
  normalizeIsoDate,
  parseAuthorName,
} from "./types.js";

export const MARKDOWN_EXTRACTOR_VERSION = 1;

function stripQuotes(s: string): string {
  const t = s.trim();
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) return t.slice(1, -1).trim();
  return t;
}

function parseFrontmatter(text: string): { meta: Record<string, string | string[]>; body: string } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
  if (!match) return { meta: {}, body: text };
  const meta: Record<string, string | string[]> = {};
  let currentKey: string | null = null;
  for (const line of match[1].split(/\r?\n/)) {
    const listItem = /^\s*-\s+(.*)$/.exec(line);
    if (listItem && currentKey) {
      const existing = meta[currentKey];
      const val = stripQuotes(listItem[1]);
      if (val) meta[currentKey] = Array.isArray(existing) ? [...existing, val] : [val];
      continue;
    }
    const kv = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line);
    if (!kv) { currentKey = null; continue; }
    const key = kv[1].toLowerCase();
    const rawVal = kv[2].trim();
    currentKey = key;
    if (!rawVal) {
      meta[key] = [];
    } else if (rawVal.startsWith("[") && rawVal.endsWith("]")) {
      meta[key] = rawVal.slice(1, -1).split(",").map(stripQuotes).filter(Boolean);
    } else {
      meta[key] = stripQuotes(rawVal);
    }
  }
  return { meta, body: text.slice(match[0].length) };
}

/** Strips inline markdown formatting while keeping natural prose intact for FTS5 and locate(). */
function plainInline(text: string): string {
  return text
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/(\*\*|__)(.*?)\1/g, "$2")
    .replace(/(\*|_)(.*?)\1/g, "$2")
    .replace(/~~(.*?)~~/g, "$1")
    .replace(/\\([\\`*_{}[\]()#+\-.!])/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

export function extractMarkdown(bytes: Uint8Array): ExtractedReading {
  const raw = Buffer.from(bytes).toString("utf8").replace(/^\uFEFF/, "");
  const { meta, body } = parseFrontmatter(raw);
  const lines = body.replace(/\r\n?/g, "\n").split("\n");

  const blocks: { text: string; headingLevel: number }[] = [];
  let para: string[] = [];
  let inFence = false;
  let fenceChar = "";
  let fenceLines: string[] = [];

  const flushPara = () => {
    if (!para.length) return;
    const text = plainInline(para.join(" "));
    if (text) blocks.push({ text, headingLevel: 0 });
    para = [];
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fence = /^(`{3,}|~{3,})/.exec(line.trimStart());
    if (inFence) {
      if (fence && fence[1][0] === fenceChar) {
        const text = fenceLines.join("\n").trim();
        if (text) blocks.push({ text, headingLevel: 0 });
        fenceLines = [];
        inFence = false;
      } else {
        fenceLines.push(line);
      }
      continue;
    }
    if (fence) {
      flushPara();
      inFence = true;
      fenceChar = fence[1][0];
      fenceLines = [];
      continue;
    }
    if (!line.trim()) {
      flushPara();
      continue;
    }
    // Horizontal rule
    if (/^\s*(?:[-*_]\s*){3,}$/.test(line)) {
      flushPara();
      continue;
    }
    // ATX heading
    const atx = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line.trimStart());
    if (atx) {
      flushPara();
      const text = plainInline(atx[2]);
      if (text) blocks.push({ text, headingLevel: atx[1].length });
      continue;
    }
    // Setext heading (lookahead)
    if (i + 1 < lines.length && /^(?:={2,}|-{2,})\s*$/.test(lines[i + 1]) && !para.length) {
      const level = lines[i + 1].trimStart().startsWith("=") ? 1 : 2;
      const text = plainInline(line);
      if (text) blocks.push({ text, headingLevel: level });
      i += 1;
      continue;
    }
    // Blockquote
    if (/^\s*>/.test(line)) {
      flushPara();
      const quoted: string[] = [];
      while (i < lines.length && /^\s*>/.test(lines[i])) {
        quoted.push(lines[i].replace(/^\s*>\s?/, ""));
        i += 1;
      }
      i -= 1;
      const text = plainInline(quoted.join(" "));
      if (text) blocks.push({ text, headingLevel: 0 });
      continue;
    }
    // List item
    const listItem = /^\s*(?:[-*+]|\d+[.)])\s+(.+)$/.exec(line);
    if (listItem) {
      flushPara();
      const itemLines = [listItem[1]];
      while (i + 1 < lines.length && /^\s{2,}\S/.test(lines[i + 1]) && !/^\s*(?:[-*+]|\d+[.)])\s+/.test(lines[i + 1])) {
        i += 1;
        itemLines.push(lines[i].trim());
      }
      const text = plainInline(itemLines.join(" "));
      if (text) blocks.push({ text, headingLevel: 0 });
      continue;
    }
    para.push(line.trim());
  }
  flushPara();
  if (inFence && fenceLines.length) {
    const text = fenceLines.join("\n").trim();
    if (text) blocks.push({ text, headingLevel: 0 });
  }

  const { pages, outline } = buildOutlineAndSections(blocks);

  const str = (k: string) => (typeof meta[k] === "string" ? meta[k] : undefined);
  const rawAuthors = meta.authors ?? meta.author;
  const authorStrings = Array.isArray(rawAuthors) ? rawAuthors : typeof rawAuthors === "string" ? rawAuthors.split(/\s*(?:;|\band\b)\s*/i) : [];
  const authors: StoredAuthor[] = authorStrings.map(parseAuthorName).filter((a): a is StoredAuthor => a !== null);

  const firstHeading = outline.find((o) => o.level === 1)?.title;
  const title = str("title") ?? firstHeading;
  const date = normalizeIsoDate(str("date") ?? str("published"));
  const year = extractYear(date ?? str("year") ?? str("date"));
  const venue = str("venue") ?? str("publication") ?? str("site") ?? str("journal");
  const url = str("url") ?? str("source");
  const itemType = str("item_type") ?? str("type") ?? "document";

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
    extractorVersion: MARKDOWN_EXTRACTOR_VERSION,
  };
}
