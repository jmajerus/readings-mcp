/**
 * Citation locators for readings, matching quote-mcp so cite_passage and quote-mcp's cite_quote name the same
 * place the same way (quote-mcp docs/dev-briefs/unpaginated-locators.md §2 and §6.3). The structural part
 * (structuralLocator and its helpers) is copied from quote-mcp src/queries.ts; keep the two in step.
 *
 * Ladder: a trusted printed page (p. 44 / pp. 44–45); else the section path's chapter or section
 * (chap. 7, sec. 7.2, sec. Introduction); else the 1-based body paragraph (para. 12); else none.
 */

const NUMBER_WORDS = ["one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve", "thirteen", "fourteen",
  "fifteen", "sixteen", "seventeen", "eighteen", "nineteen"];
const TENS_WORDS = ["twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety"];

/** A number written in words, one to ninety-nine: "seven", "Twenty-Two", "thirty one". Null for anything else. */
function wordNumber(words: string): number | null {
  const m = /^([a-z]+)(?:[-\s]+([a-z]+))?$/i.exec(words.trim());
  if (!m) return null;
  const first = m[1].toLowerCase(), second = m[2]?.toLowerCase();
  const tens = TENS_WORDS.indexOf(first);
  if (tens >= 0) {
    if (!second) return (tens + 2) * 10;
    const unit = NUMBER_WORDS.indexOf(second);
    return unit >= 0 && unit < 9 ? (tens + 2) * 10 + unit + 1 : null;
  }
  const n = NUMBER_WORDS.indexOf(first);
  return n >= 0 && !second ? n + 1 : null;
}

/**
 * A named number ("Chapter 7.2", "Chapter IV", "Chapter Twenty-Two", "Part One"): digits as they are, roman
 * numerals in capitals, words as digits. Words may run to two ("Chapter Twenty Two"); when two don't make a
 * number, the first alone may ("Chapter Twenty Questions" is 20). Null when it isn't a number.
 */
function namedNumber(n: string): string | null {
  if (/^\d/.test(n)) return n;
  if (/^[ivxlc]+$/i.test(n)) return n.toUpperCase();
  const words = wordNumber(n) ?? wordNumber(n.split(/[-\s]+/)[0]);
  return words === null ? null : String(words);
}

/** What follows "Chapter", "Section" or "Part": a number in digits, roman numerals, or up to two words. */
const NAMED_NUMBER = String.raw`(\d+(?:\.\d+)*|[ivxlc]+(?=$|[\s.:,;–—-])|[a-z]+(?:[-\s][a-z]+)?)`;

const CHAPTER_NAMED = new RegExp(String.raw`^(?:chapter|chap\.?|ch\.?)\s+${NAMED_NUMBER}(?=$|[\s.:,;–—-])`, "i");

/** A chapter's number in one outline title: "7.2 Watching", "Chapter 1: If We Succeed", "CHAPTER SEVEN", "Chapter IV". */
function chapterNumber(title: string): string | null {
  const t = title.trim();
  const named = CHAPTER_NAMED.exec(t);
  if (named) return namedNumber(named[1]);
  // A number in words leads the title, set off by a dash or colon: "Seven - Reconciliation", "Three: Breathing",
  // "Twenty-Two: The Mother's Contribution to Society".
  const spelled = /^([a-z]+(?:[-\s][a-z]+)?)\s*[-–—:]\s+\S/i.exec(t);
  const word = spelled ? wordNumber(spelled[1]) : null;
  if (word !== null) return String(word);
  // A bare number leads the title: "7.2 Watching", "1. If We Succeed". A year ("1984") isn't a chapter.
  const bare = /^(\d{1,3}(?:\.\d+)*)\.?(?=$|[\s:–—-])/.exec(t);
  return bare ? bare[1] : null;
}

/** A place in a source's outline, for a source with no printed pages: a chapter, or a section (numbered or titled). */
export interface Structural { kind: "chapter" | "section"; value: string }

const SECTION_NAMED = new RegExp(String.raw`^(?:section|sect?\.|§+)\s*${NAMED_NUMBER}(?=$|[\s.:,;–—-])`, "i");
const PART_NAMED = new RegExp(String.raw`^(?:part|pt\.)\s*${NAMED_NUMBER}(?=$|[\s.:,;–—-])`, "i");

/**
 * A section's number in one outline title: "7.2 Watching", "Section 3", "§ 4"; with parts, "Part II" too (a part
 * is the place only when nothing deeper is: "Part One › Introduction" is the Introduction).
 */
function sectionNumber(title: string, parts = false): string | null {
  const t = title.trim();
  const named = SECTION_NAMED.exec(t) ?? (parts ? PART_NAMED.exec(t) : null);
  if (named) return namedNumber(named[1]);
  // A dotted number leads the title: "7.2 Watching", "2.3.1 Scope". A chapter of its own ("Chapter 7.2") stays a chapter.
  const dotted = /^(\d{1,3}(?:\.\d+)+)\.?(?=$|[\s:–—-])/.exec(t);
  return dotted && !/^(?:chapter|chap\.?|ch\.?)\s/i.test(t) ? dotted[1] : null;
}

/**
 * The locator for a place in a source with no printed pages, from its section path (outline titles joined with
 * " › "): the deepest numbered title's number, as a section ("sec. 7.2", "Section 3", "Part II") or a chapter
 * ("chap. 7", "Chapter IV", "Seven - …"); or, when no title is numbered, the deepest title as a section
 * ("sec. Introduction"). Null for no section. docs/dev-briefs/unpaginated-locators.md §6.3.
 */
export function structuralLocator(section: string | null | undefined): Structural | null {
  const titles = titlesOf(section).filter((t) => !isFileNameTitle(t));
  if (!titles.length) return null;
  for (let i = titles.length - 1; i >= 0; i--) {
    const sec = sectionNumber(titles[i], i === titles.length - 1);
    if (sec) return { kind: "section", value: sec };
    const chap = chapterNumber(titles[i]);
    if (chap) return { kind: "chapter", value: chap };
  }
  return { kind: "section", value: titles.at(-1)!.replace(/[\s.:;,]+$/, "").slice(0, 200) };
}

const FILE_EXT = "pdf|docx?|odt|rtf|txt|tex|indd|qxd|epub|mobi|html?|ps";

/**
 * Whether an outline title is a file name rather than a heading: "Sibley 1965.pdf", or a temp file
 * a publishing pipeline left behind, such as "tmp.1613509527.pdf.fH3ur". Such a title is no place to cite.
 */
export function isFileNameTitle(title: string): boolean {
  const t = title.trim();
  if (new RegExp(`\\.(${FILE_EXT})$`, "i").test(t)) return true;
  if (/\s/.test(t)) return false;
  return /^~?\$?tmp[._-]/i.test(t) || new RegExp(`\\.(${FILE_EXT})\\.`, "i").test(t);
}

/** A section path's titles, without the invisible break hints EPUB titles carry. */
function titlesOf(section: string | null | undefined): string[] {
  return (section ?? "").replace(/[\u00ad\u200b-\u200d\u2060\ufeff]/g, "").split(" › ").map((t) => t.trim()).filter(Boolean);
}

/** A CSL locator, as papers-mcp, corpus-mcp and quote-mcp's cite_quote give it. */
export interface CslLocator {
  label: "page" | "chapter" | "section" | "paragraph";
  locator: string;
}

const TEXT_PREFIX: Record<CslLocator["label"], string> = { page: "p.", chapter: "chap.", section: "sec.", paragraph: "para." };

/** "p. 44", "pp. 44–45", "chap. 7", "sec. Introduction", "para. 12": what quote-mcp's locator_text shows. */
export function locatorText(loc: CslLocator | null): string | null {
  if (!loc) return null;
  if (loc.label === "page" && /[–-]/.test(loc.locator)) return `pp. ${loc.locator}`;
  return `${TEXT_PREFIX[loc.label]} ${loc.locator}`;
}

/**
 * The locator for a cited place. pageLabel/endPageLabel must already be gated by labelToSend (null for file and
 * unpaginated label sources): a file position is never cited as a page, and such a place is cited by its
 * section, as papers-mcp and corpus-mcp advise.
 */
export function citeLocator(place: {
  pageLabel: string | null;
  endPageLabel: string | null;
  section: string | null;
  paragraph: number | null;
}): CslLocator | null {
  if (place.pageLabel) {
    const range = place.endPageLabel && place.endPageLabel !== place.pageLabel ? `${place.pageLabel}–${place.endPageLabel}` : place.pageLabel;
    return { label: "page", locator: range };
  }
  const structural = structuralLocator(place.section);
  if (structural) return { label: structural.kind, locator: structural.value };
  if (place.paragraph !== null && place.paragraph !== undefined) return { label: "paragraph", locator: String(place.paragraph) };
  return null;
}
