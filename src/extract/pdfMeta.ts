import type { StoredAuthor } from "../db.js";
import { type ExtractedMetadata, extractYear, normalizeIsoDate, parseAuthorName } from "./types.js";

/**
 * Purely local, offline PDF frontmatter and embedded Info-dictionary metadata parser.
 *
 * Extracts bibliographic metadata in three conservative layers:
 * 1. Repository cover sheets & citation blocks on pages 1–2 (Digital Commons / bepress
 *    "Recommended Citation" + header full-name upgrade, generic "Cite as:" blocks).
 * 2. Labeled cover sheets (JSTOR, Project MUSE, SSRN, ProQuest, HeinOnline: Author(s),
 *    Source, Published, Stable URL, Pages).
 * 3. Embedded PDF Info dictionary (`info:Title`, `info:Author`) with strict junk filtering.
 *
 * Never uses PDF `CreationDate` as publication year (scans and exports carry export dates),
 * and makes zero outbound network requests.
 */

export interface PdfInfoMetadata {
  title?: string | null;
  author?: string | null;
  subject?: string | null;
}

export interface PdfFrontmatterPage {
  paragraphs: string[];
  margins?: string[];
}

const PLACEHOLDER_TITLE =
  /^(?:untitled(?:\s*\d+)?|document\s*\d*|microsoft\s+word|powerpoint(?:\s+presentation)?|excel|slide\s*\d+|scan\s*\d*|img[_-]?\d+|page\s*\d+|acrobat|adobe|pdf|full\s*text|article\s*\d*|download\s*\d*|paper\s*\d*|file\s*\d*|print|output|temp|tmp)$/i;

const EXPORT_STUB_TITLE = /^(?:microsoft\s+word\s*[-–—:]|powerpoint\s+presentation\s*[-–—:]|acrobat\s+distiller)/i;

const FILE_EXT_TITLE = /\.(?:pdf|docx?|pptx?|xlsx?|indd|tex|ps|eps|html?|txt|rtf|jpe?g|png|tiff?)$/i;

const JUNK_AUTHOR =
  /^(?:admin|administrator|user|owner|author|default|guest|root|unknown|scanner|hp|canon|epson|brother|ricoh|xerox|fujitsu|scansnap|adobe|microsoft|windows|mac|apple|pdf|system|staff|library|digital\s*commons)$/i;

const INSTITUTION_LINE =
  /\b(?:university|college|institute|institution|department|school\s+of|faculty\s+of|center\s+for|centre\s+for|laboratory|hospital|press|academy|foundation|commons|repository|library|digital\s+well)\b/i;

const CITATION_STOP =
  /^(?:retrieved\s+from|available\s+at|stable\s+url|url\s*:|doi\s*:|https?:\/\/|this\s+(?:article|paper|work|chapter|document|essay)\s+is\s+brought|follow\s+this|part\s+of\s+the|copyright|©)/i;

function cleanUrl(raw: string): string | null {
  const cleaned = raw.trim().replace(/[.,;:)\]]+$/, "");
  try {
    const u = new URL(cleaned);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    return u.toString();
  } catch {
    return null;
  }
}

function normalizePages(raw: string): string | null {
  const m = /(\d{1,5})\s*[-–—]\s*(\d{1,5})/.exec(raw);
  if (m) {
    const a = Number(m[1]);
    const b = Number(m[2]);
    if (a > 0 && b >= a) return `${a}-${b}`;
  }
  const single = /\bpp?\.?\s*(\d{1,5})\b/i.exec(raw);
  if (single && Number(single[1]) > 0) return single[1];
  return null;
}

/**
 * Splits APA/Chicago citation author lists such as:
 * - `"Sibley, M. Q."`
 * - `"Doe, J., & Smith, A. B."`
 * - `"Doe, J., Smith, A., and Lee, C."`
 * - `"Jane Doe and John Smith"`
 */
export function parseCitationAuthors(raw: string): StoredAuthor[] {
  const cleaned = raw
    .replace(/\s+/g, " ")
    .replace(/[,;:\s]+$/, "")
    .replace(/(?<=\p{L}{2})\.$/u, "")
    .trim();
  if (!cleaned) return [];

  let parts: string[];
  if (cleaned.includes(";")) {
    parts = cleaned.split(/\s*;\s*/);
  } else if (/,/.test(cleaned)) {
    // Handle "Last, F. M., & Last2, F." or "Last, F. M., Last2, F., and Last3, G."
    // Split at ", &" / ", and " / " & " / " and " first, then split remaining "Last, F. M., Last2, F."
    const primary = cleaned.split(/\s*(?:,\s*(?:&|and)\s+|\s+(?:&|and)\s+)/i);
    parts = [];
    for (const seg of primary) {
      // Split between an initial/given name ending with "." (or word) and a following "Surname, Initial"
      const sub = seg.split(/(?<=\.)\s*,\s*(?=[A-Z\p{Lu}][^,]+,)/u);
      parts.push(...sub);
    }
  } else {
    parts = cleaned.split(/\s*(?:,\s*(?:&|and)\s+|\s+(?:&|and)\s+)/i);
  }

  const out: StoredAuthor[] = [];
  for (const part of parts) {
    const p = part.trim().replace(/^[,;&\s]+|[,;&\s]+$/g, "");
    if (!p || /^et\s+al\.?$/i.test(p)) continue;
    const parsed = parseAuthorName(p);
    if (parsed) out.push(parsed);
  }
  return out;
}

function isCleanTitle(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const s = raw.replace(/\s+/g, " ").trim();
  if (s.length < 3 || s.length > 300) return null;
  if (!/\p{L}{2,}/u.test(s)) return null;
  if (PLACEHOLDER_TITLE.test(s) || EXPORT_STUB_TITLE.test(s) || FILE_EXT_TITLE.test(s)) return null;
  // Reject opaque single-token slugs like "article_14_final" or "00123ab4"
  if (!/\s/.test(s) && /[_0-9]/.test(s)) return null;
  return s;
}

function isCleanInfoAuthor(raw: string | null | undefined): StoredAuthor[] {
  if (!raw) return [];
  const s = raw.replace(/\s+/g, " ").trim();
  if (!s || s.length > 200) return [];
  if (JUNK_AUTHOR.test(s) || /@|https?:\/\//i.test(s)) return [];
  return parseCitationAuthors(s);
}

/** Splits a citation tail `<Title>. <Venue>, Vol. ...` at the title/venue boundary. */
function splitTitleAndVenue(rest: string): { title: string; tail: string } | null {
  const s = rest.trim();
  if (!s) return null;

  // Collect all candidate sentence boundaries followed by an uppercase/quote start,
  // skipping common abbreviations ("St.", "Dr.", "U.S.", "Vol.", "No.") and initials ("Q.").
  const candidates: { title: string; tail: string }[] = [];
  const re = /([.?!])\s+(?=[A-Z\p{Lu}"“'‘])/gu;
  let m: RegExpExecArray | null;
  while ((m = re.exec(s)) !== null) {
    const endIdx = m.index;
    const before = s.slice(0, endIdx + 1);
    if (/(?:^|\s)(?:[A-Z]|St|Dr|Mr|Mrs|Ms|Prof|Rev|Jr|Sr|Vol|No|Ed|Eds|Trans|U\.S|U\.K)\.$/i.test(before)) {
      continue;
    }
    const title = s.slice(0, m[1] === "." ? endIdx : endIdx + 1).replace(/^["“'‘]+|["”'’]+$/g, "").trim();
    const tail = s.slice(endIdx + 1).trim();
    if (title.length >= 3 && tail.length >= 3) {
      candidates.push({ title, tail });
    }
  }
  if (!candidates.length) return null;
  if (candidates.length === 1) return candidates[0];

  // Prefer the rightmost boundary whose tail carries citation venue/volume/page cues (so internal
  // title punctuation like "Why? A Reconsideration. Journal of ..., Vol. 12, 45-60." keeps the full title).
  const hasVenueCue = (tail: string) => {
    const parsed = parseVenueTail(tail);
    return Boolean(parsed.venue && (parsed.itemType || parsed.pagesRange || parsed.year));
  };
  for (let i = candidates.length - 1; i >= 0; i--) {
    if (hasVenueCue(candidates[i].tail)) return candidates[i];
  }
  return candidates[candidates.length - 1];
}

/** Parses venue, pages range, and item type from the post-title portion of a citation or JSTOR Source line. */
function parseVenueTail(tail: string): {
  venue: string | null;
  year: number | null;
  pagesRange: string | null;
  itemType: string | null;
} {
  const cleaned = tail.replace(/\s+/g, " ").trim();
  if (!cleaned) return { venue: null, year: null, pagesRange: null, itemType: null };

  const pagesRange = normalizePages(cleaned);
  const parenYearMatch = /\([^)]*\b((?:1[5-9]|20)\d{2})\b[^)]*\)/.exec(cleaned);
  const year = parenYearMatch ? Number(parenYearMatch[1]) : null;

  const isJournal = /\b(?:Vol\.?|Volume|No\.?|Number|Iss\.?|Issue|Journal|Review|Quarterly|Proceedings|Transactions|Annals|Bulletin)\b/i.test(
    cleaned,
  ) || /\b\d+\s*\(\d+\)\s*[,:]/.test(cleaned);

  // Venue is the text before volume/issue/year/pages markers
  const venueCut = cleaned
    .replace(
      /,?\s*(?:\b(?:Vol\.?|Volume|No\.?|Number|Iss\.?|Issue)\b|\d+\s*\(\d+\)|\d+\s*:\s*\d+|\bpp?\.?\s*\d+|\(\s*(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec|[A-Z][a-z]+\.?|\d{4})).*$/i,
      "",
    )
    .replace(/,?\s*\d{1,5}\s*[-–—]\s*\d{1,5}\s*\.?$/, "")
    .replace(/[.,;:\s]+$/, "")
    .trim();

  const venue = venueCut.length >= 2 && !/^https?:\/\//i.test(venueCut) ? venueCut : null;
  return {
    venue,
    year,
    pagesRange,
    itemType: isJournal ? "journalArticle" : null,
  };
}

function pageLines(page: PdfFrontmatterPage): string[] {
  const out: string[] = [];
  for (const block of page.paragraphs) {
    for (const line of block.split(/\r?\n/)) {
      const t = line.replace(/\s+/g, " ").trim();
      if (t) out.push(t);
    }
  }
  return out;
}

function allSearchLines(pages: PdfFrontmatterPage[]): { bodyLines: string[]; extraMarginLines: string[] } {
  const slice = pages.slice(0, 2);
  const bodyLines: string[] = [];
  const extraMarginLines: string[] = [];
  for (const p of slice) {
    bodyLines.push(...pageLines(p));
    for (const m of p.margins ?? []) {
      for (const line of m.split(/\r?\n/)) {
        const t = line.replace(/\s+/g, " ").trim();
        if (t) extraMarginLines.push(t);
      }
    }
  }
  return { bodyLines, extraMarginLines };
}

/**
 * When a Digital Commons citation abbreviates given names (`Sibley, M. Q.`), look above the
 * citation for the cover-page author line right beneath the title (`Mulford Q. Sibley`) and
 * upgrade matching surnames to their full given names.
 */
function upgradeAuthorsFromHeader(
  authors: StoredAuthor[],
  title: string,
  headerLines: string[],
): StoredAuthor[] {
  if (!authors.length || !title) return authors;
  const norm = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  const titleNorm = norm(title);
  if (!titleNorm) return authors;

  let titleEndIdx = -1;
  for (let i = 0; i < headerLines.length; i++) {
    const lineNorm = norm(headerLines[i]);
    if (lineNorm === titleNorm || (titleNorm.length >= 15 && lineNorm.includes(titleNorm))) {
      titleEndIdx = i;
      break;
    }
    // Check 2-line wrapped title
    if (i + 1 < headerLines.length) {
      const joined = norm(`${headerLines[i]} ${headerLines[i + 1]}`);
      if (joined === titleNorm || (titleNorm.length >= 15 && joined.includes(titleNorm))) {
        titleEndIdx = i + 1;
        break;
      }
    }
  }
  if (titleEndIdx < 0) return authors;

  const candidates: StoredAuthor[] = [];
  for (let i = titleEndIdx + 1; i < Math.min(headerLines.length, titleEndIdx + 7); i++) {
    const line = headerLines[i];
    if (CITATION_STOP.test(line) || /^recommended\s+citation/i.test(line)) break;
    if (INSTITUTION_LINE.test(line) || /\d{4}/.test(line) || line.length > 80) continue;
    for (const parsed of parseCitationAuthors(line)) {
      if (parsed.family && parsed.given) candidates.push(parsed);
    }
  }
  if (!candidates.length) return authors;

  return authors.map((a) => {
    if (!a.family) return a;
    const match = candidates.find(
      (c) =>
        c.family?.toLowerCase() === a.family!.toLowerCase() &&
        c.given &&
        c.given.replace(/\./g, "").length > (a.given ?? "").replace(/\./g, "").length,
    );
    return match ?? a;
  });
}

function extractUrlFromLines(lines: string[]): string | null {
  // Prefer specific article URLs ("Retrieved from", "Stable URL", "Available at") over generic repository home URLs.
  for (const line of lines) {
    const m = /(?:retrieved\s+from|stable\s+url|available\s+at|article\s+url|url)\s*:?\s*(https?:\/\/\S+)/i.exec(line);
    if (m) {
      const u = cleanUrl(m[1]);
      if (u) return u;
    }
  }
  for (const line of lines) {
    const m = /follow\s+this\s+and\s+additional\s+works\s+at\s*:?\s*(https?:\/\/\S+)/i.exec(line);
    if (m) {
      const u = cleanUrl(m[1]);
      if (u) return u;
    }
  }
  return null;
}

/** Layer 1: Digital Commons / bepress "Recommended Citation" & generic "Cite as:" blocks. */
function parseRecommendedCitation(bodyLines: string[], allLines: string[]): ExtractedMetadata | null {
  const citeIdx = bodyLines.findIndex((l) => /^(?:recommended\s+citation|suggested\s+citation|cite\s+as)\s*:?/i.test(l));
  if (citeIdx < 0) return null;

  const firstMatch = /^(?:recommended\s+citation|suggested\s+citation|cite\s+as)\s*:?\s*(.*)$/i.exec(bodyLines[citeIdx]);
  const collected: string[] = [];
  if (firstMatch?.[1]?.trim()) collected.push(firstMatch[1].trim());
  for (let i = citeIdx + 1; i < Math.min(bodyLines.length, citeIdx + 7); i++) {
    const line = bodyLines[i];
    if (CITATION_STOP.test(line)) break;
    collected.push(line);
  }
  const citation = collected
    .join(" ")
    .replace(/\s+/g, " ")
    .replace(/\s+(?:retrieved\s+from|available\s+at|stable\s+url|doi\s*:|https?:\/\/).*$/i, "")
    .trim();
  if (!citation) return null;

  const m = /^(.+?)\s*\(\s*((?:1[5-9]|20)\d{2})(?:[^)]*)\)\s*\.?\s+(.+)$/.exec(citation);
  if (!m) return null;

  const rawAuthors = m[1].trim();
  const year = Number(m[2]);
  const rest = m[3].trim();

  const split = splitTitleAndVenue(rest);
  const title = split ? split.title : rest.replace(/\.$/, "").trim();
  const cleanT = isCleanTitle(title);
  if (!cleanT) return null;

  let authors = parseCitationAuthors(rawAuthors);
  authors = upgradeAuthorsFromHeader(authors, cleanT, bodyLines.slice(0, citeIdx));

  const venueInfo = split ? parseVenueTail(split.tail) : { venue: null, year: null, pagesRange: null, itemType: null };
  const url = extractUrlFromLines(allLines);

  return {
    title: cleanT,
    ...(authors.length ? { authors } : {}),
    year,
    date: String(year),
    ...(venueInfo.venue ? { venue: venueInfo.venue } : {}),
    ...(venueInfo.pagesRange ? { pagesRange: venueInfo.pagesRange } : {}),
    ...(url ? { url } : {}),
    ...(venueInfo.itemType ? { itemType: venueInfo.itemType } : {}),
  };
}

/** Layer 2: Labeled cover sheets (JSTOR, Project MUSE, SSRN, ProQuest, HeinOnline). */
function parseLabeledCoverSheet(bodyLines: string[], allLines: string[]): ExtractedMetadata | null {
  let authorIdx = -1;
  let rawAuthor: string | null = null;
  let rawTitle: string | null = null;
  let rawSource: string | null = null;
  let rawDate: string | null = null;
  let rawPages: string | null = null;
  let labelsFound = 0;

  for (let i = 0; i < Math.min(bodyLines.length, 40); i++) {
    const line = bodyLines[i];
    const mTitle = /^title\s*:\s*(.+)$/i.exec(line);
    if (mTitle && !rawTitle) {
      rawTitle = mTitle[1].trim();
      labelsFound++;
      continue;
    }
    const mAuthor = /^author(?:\(s\)|s)?\s*:\s*(.+)$/i.exec(line);
    if (mAuthor && !rawAuthor) {
      rawAuthor = mAuthor[1].trim();
      authorIdx = i;
      labelsFound++;
      continue;
    }
    const mSource = /^(?:source|journal|publication|published\s+in)\s*:\s*(.+)$/i.exec(line);
    if (mSource && !rawSource) {
      rawSource = mSource[1].trim();
      labelsFound++;
      continue;
    }
    const mDate = /^(?:published|date|publication\s+date|year)\s*:\s*(.+)$/i.exec(line);
    if (mDate && !rawDate) {
      rawDate = mDate[1].trim();
      labelsFound++;
      continue;
    }
    const mPages = /^pages?\s*:\s*(.+)$/i.exec(line);
    if (mPages && !rawPages) {
      rawPages = mPages[1].trim();
      labelsFound++;
      continue;
    }
  }

  const url = extractUrlFromLines(allLines);
  if (url && /jstor\.org|muse\.jhu\.edu|ssrn\.com|heinonline|proquest|digitalcommons/i.test(url)) {
    labelsFound++;
  }

  // Require at least 2 cover-sheet signals so ordinary prose with "Source:" doesn't trigger.
  if (labelsFound < 2) return null;

  // On JSTOR cover sheets, the title sits directly above "Author(s):" without a "Title:" label.
  if (!rawTitle && authorIdx > 0) {
    const titleLines: string[] = [];
    for (let i = authorIdx - 1; i >= Math.max(0, authorIdx - 3); i--) {
      const l = bodyLines[i];
      if (/^(?:review|reviewed\s+work|jstor|published\s+by|stable\s+url|your\s+use)/i.test(l) || l.includes(":")) {
        if (titleLines.length) break;
        continue;
      }
      titleLines.unshift(l);
      if (titleLines.join(" ").length >= 40) break;
    }
    if (titleLines.length) rawTitle = titleLines.join(" ");
  }

  const title = isCleanTitle(rawTitle);
  const authors = rawAuthor ? parseCitationAuthors(rawAuthor) : [];
  const venueInfo = rawSource ? parseVenueTail(rawSource) : { venue: null, year: null, pagesRange: null, itemType: null };
  const normDate = normalizeIsoDate(rawDate);
  const year = extractYear(normDate ?? rawDate) ?? venueInfo.year;
  const pagesRange = (rawPages ? normalizePages(rawPages) : null) ?? venueInfo.pagesRange;

  if (!title && !authors.length && !venueInfo.venue) return null;

  return {
    ...(title ? { title } : {}),
    ...(authors.length ? { authors } : {}),
    ...(normDate ? { date: normDate } : year ? { date: String(year) } : {}),
    ...(year ? { year } : {}),
    ...(venueInfo.venue ? { venue: venueInfo.venue } : {}),
    ...(pagesRange ? { pagesRange } : {}),
    ...(url ? { url } : {}),
    ...(venueInfo.itemType ? { itemType: venueInfo.itemType } : {}),
  };
}

/**
 * Extracts bibliographic metadata from a PDF's opening pages (cover sheet / citation block)
 * and embedded PDF Info dictionary (`info:Title`, `info:Author`).
 */
export function extractPdfFrontmatter(
  pages: PdfFrontmatterPage[],
  info?: PdfInfoMetadata | null,
): ExtractedMetadata {
  const { bodyLines, extraMarginLines } = allSearchLines(pages);
  const allLines = [...bodyLines, ...extraMarginLines];

  const cover = parseRecommendedCitation(bodyLines, allLines) ?? parseLabeledCoverSheet(bodyLines, allLines);
  const out: ExtractedMetadata = cover ? { ...cover } : {};

  // Layer 3: Fall back to clean embedded PDF Info dictionary fields for anything still missing
  if (!out.title) {
    const infoTitle = isCleanTitle(info?.title);
    if (infoTitle) out.title = infoTitle;
  }
  if (!out.authors?.length) {
    const infoAuthors = isCleanInfoAuthor(info?.author);
    if (infoAuthors.length) out.authors = infoAuthors;
  }

  return out;
}
