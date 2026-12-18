import type { StoredAuthor } from "../db.js";

export interface ExtractedBlock {
  index: number;
  label: string | null;
  text: string;
  paragraphs: string[];
  section: string | null;
  paraNum: number | null;
  separatorBefore: string | null;
  margins?: string[];
}

export interface ExtractedOutline {
  ord: number;
  level: number;
  title: string;
  path: string;
  startPage: number | null;
}

export interface ExtractedMetadata {
  title?: string;
  authors?: StoredAuthor[];
  date?: string | null;
  year?: number | null;
  venue?: string | null;
  url?: string | null;
  pagesRange?: string | null;
  itemType?: string;
}

export interface ExtractedReading {
  pageKind: "page" | "location";
  pages: ExtractedBlock[];
  outline: ExtractedOutline[];
  metadata: ExtractedMetadata;
  pdfMetadata?: { producer: string | null; creator: string | null };
  extractorVersion: number;
}

/**
 * Converts a sequence of logical document blocks (headings + body blocks) into uniform
 * pages (one block per location), hierarchical outline entries, active section paths,
 * and 1-based body paragraph numbers (`paraNum`, null on headings).
 */
export function buildOutlineAndSections(raw: { text: string; headingLevel: number }[]): {
  pages: ExtractedBlock[];
  outline: ExtractedOutline[];
} {
  const pages: ExtractedBlock[] = [];
  const outline: ExtractedOutline[] = [];
  const stack: { level: number; title: string }[] = [];
  let paraNum = 0;

  for (const item of raw) {
    const text = item.text.replace(/\r\n?/g, "\n").trim();
    if (!text) continue;
    const index = pages.length;
    if (item.headingLevel > 0) {
      while (stack.length && stack[stack.length - 1].level >= item.headingLevel) stack.pop();
      stack.push({ level: item.headingLevel, title: text });
      const path = stack.map((s) => s.title).join(" › ");
      outline.push({ ord: outline.length, level: item.headingLevel, title: text, path, startPage: index });
      pages.push({
        index,
        label: null,
        text,
        paragraphs: [text],
        section: path,
        paraNum: null,
        separatorBefore: index > 0 ? "\n\n" : "",
      });
    } else {
      paraNum += 1;
      const section = stack.length ? stack.map((s) => s.title).join(" › ") : null;
      pages.push({
        index,
        label: null,
        text,
        paragraphs: [text],
        section,
        paraNum,
        separatorBefore: index > 0 ? "\n\n" : "",
      });
    }
  }
  return { pages, outline };
}

const GROUP_WORDS = /\b(organi[sz]ation|association|society|institute|institution|consortium|collaboration|group|committee|council|commission|foundation|fund|trust|project|coalition|league|academy|university|college|library|museum|archive|agency|authority|department|ministry|parliament|congress|senate|government|nation|tribe|tribal|cent(?:er|re)|network|team|board|federation|initiative|programme|program|alliance|office|bureau|panel|union|collective|forum|laboratory|observatory|campaign|conference|symposium|corporation|company|service|press|times|post|journal|magazine|review|atlantic|economist|guardian|editorial|staff|editors)s?\b/i;

export function parseAuthorName(raw: string): StoredAuthor | null {
  const trimmed = raw.replace(/\s+/g, " ").trim();
  if (!trimmed) return null;
  // Explicit literal/institutional syntax: `{Organization Name}` or `"Organization Name"`
  const explicit = /^(?:\{([^}]+)\}|"([^"]+)")$/.exec(trimmed);
  if (explicit) {
    const inner = (explicit[1] ?? explicit[2] ?? "").replace(/\s+/g, " ").trim();
    return inner ? { literal: inner } : null;
  }
  const n = trimmed.replace(/^by\s+/i, "").trim();
  if (!n) return null;
  if (!n.includes(",") && (GROUP_WORDS.test(n) || /^the\s+/i.test(n))) return { literal: n };
  if (n.includes(",")) {
    const [family, ...rest] = n.split(",");
    const given = rest.join(",").trim();
    return family.trim() ? { family: family.trim(), ...(given ? { given } : {}) } : { literal: n };
  }
  const parts = n.split(/\s+/);
  if (parts.length === 1) return { literal: n };
  return { family: parts[parts.length - 1], given: parts.slice(0, -1).join(" ") };
}

/**
 * Formats stored authors for the admin metadata `<input name="authors">` field so institutional
 * (`literal`) names that wouldn't auto-detect via `GROUP_WORDS` round-trip safely in `{...}` form.
 */
export function formatAuthorsForInput(authors: StoredAuthor[]): string {
  return authors
    .map((a) => {
      if (a.literal) {
        const reparsed = parseAuthorName(a.literal);
        if (reparsed?.literal === a.literal) return a.literal;
        return `{${a.literal}}`;
      }
      return [a.given, a.family].filter(Boolean).join(" ") || a.family || "";
    })
    .filter(Boolean)
    .join("; ");
}

export function extractYear(date: string | null | undefined): number | null {
  const m = /\b(1\d{3}|20\d{2})\b/.exec(String(date ?? ""));
  return m ? Number(m[1]) : null;
}

export function normalizeIsoDate(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const s = raw.trim();
  const iso = /^(\d{4}(?:-\d{2}(?:-\d{2})?)?)/.exec(s);
  if (iso) return iso[1];
  const parsed = Date.parse(s);
  if (!Number.isNaN(parsed)) return new Date(parsed).toISOString().slice(0, 10);
  return null;
}
