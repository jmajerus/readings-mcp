import { existsSync, readFileSync } from "node:fs";
import type { ProducerInfo } from "@jmajerus/pdf-text";

/**
 * Offline OCR and text-health analyzer for indexed readings.
 *
 * Complements `@jmajerus/pdf-text`'s born-digital font checks (`unreadable_chars`,
 * `dropped_ligatures`) by detecting OCR provenance (`OCRmyPDF`, `Tesseract`, `ABBYY`, etc.)
 * and surfacing Tesseract-style ASCII substitution noise (`necds`, `carc`, `ts`, `T like`,
 * digit-letter blends, stray punctuation) via structural heuristics + an optional system
 * English word list (`/usr/share/dict/words`).
 */

export type QualityRating = "clean" | "fair" | "noisy";

export interface QualitySuspectSample {
  token: string;
  page: number; // 1-based file page
  label: string | null;
}

export interface QualityPageSummary {
  page: number; // 1-based file page
  label: string | null;
  suspects: number;
  words: number;
}

export interface TranscriptionMeta {
  engine: string;
  model: string | null;
  pages: number;
  created_at: string;
}

export interface ReadingQualityReport {
  rating: QualityRating;
  score: number; // 0..100
  ocr_provenance: string | null;
  unreadable_chars: number;
  dropped_ligatures: { ligature: string; words_affected: number }[];
  dropped_ligature_words: number;
  words_checked: number;
  suspect_count: number;
  suspect_rate: number;
  suspect_samples: QualitySuspectSample[];
  worst_pages: QualityPageSummary[];
  dictionary_used: boolean;
  transcription: TranscriptionMeta | null;
}

const DICT_PATHS = [
  "/usr/share/dict/words",
  "/usr/share/dict/american-english",
  "/usr/share/dict/british-english",
];

let cachedDict: Set<string> | null | undefined;

/** Lazily loads the system English word list once per process (null if none is installed). */
export function loadSystemDictionary(): Set<string> | null {
  if (cachedDict !== undefined) return cachedDict;
  for (const p of DICT_PATHS) {
    if (!existsSync(p)) continue;
    try {
      const raw = readFileSync(p, "utf8");
      const set = new Set<string>();
      for (const line of raw.split(/\r?\n/)) {
        const w = line.trim();
        if (!w || w.includes("'")) continue;
        // Include lowercase words (skip proper nouns starting with uppercase unless short? Lowercase all ASCII words).
        if (/^[a-z]{2,}$/.test(w)) set.add(w);
      }
      if (set.size > 10_000) {
        cachedDict = set;
        return set;
      }
    } catch {
      /* try next path */
    }
  }
  cachedDict = null;
  return null;
}

const OCR_PRODUCERS: [RegExp, string][] = [
  [/ocrmypdf/i, "OCRmyPDF"],
  [/tesseract/i, "Tesseract"],
  [/abbyy|finereader/i, "ABBYY FineReader"],
  [/omnipage/i, "OmniPage"],
  [/paper\s*capture|clearscan/i, "Acrobat OCR"],
  [/paperless/i, "Paperless-ngx"],
  [/scantailor|k2pdfopt/i, "Scan OCR"],
];

export function detectOcrProvenance(
  meta: ProducerInfo | null | undefined,
  transcription: TranscriptionMeta | null,
  hasLocalOcrHistory: boolean,
): string | null {
  if (transcription) {
    const label = transcription.engine === "gemini" ? "Gemini" : transcription.engine;
    return transcription.model ? `${label} (${transcription.model})` : label;
  }
  const combined = `${meta?.producer ?? ""} ${meta?.creator ?? ""}`.trim();
  for (const [re, label] of OCR_PRODUCERS) {
    if (re.test(combined)) return label;
  }
  if (hasLocalOcrHistory) return "OCRmyPDF";
  return null;
}

// Common valid 2-letter English words & abbreviations (Latin/academic included)
const VALID_TWO_LETTER = new Set([
  "am", "an", "as", "at", "be", "by", "do", "ed", "eg", "em", "en", "et", "ex",
  "go", "ha", "he", "hi", "id", "ie", "if", "in", "is", "it", "la", "le", "lo",
  "ma", "me", "mr", "ms", "my", "no", "of", "oh", "ok", "on", "op", "or", "ox",
  "pp", "re", "so", "st", "to", "un", "up", "us", "vs", "we", "ye", "dr", "jr",
  "sr", "cf", "ch", "fn", "no", "pt", "sq", "tr", "vi", "iv", "ix", "xi", "ii",
]);

// High-precision OCR glitch two-letter tokens (almost never valid English prose)
const OCR_TWO_LETTER_GLITCH = new Set([
  "ts", "rn", "cl", "vv", "li", "tl", "ht", "nd", "nt", "th", "wh", "lc", "rc", "cd", "ct", "lr", "rl", "ti", "il",
]);

// Valid standalone single-letter tokens in English prose
const VALID_SINGLE_LETTER = new Set(["a", "A", "I", "O"]);

// Common suffixes for dictionary stem checks + UK↔US spelling normalization
function inDictionary(word: string, dict: Set<string>): boolean {
  if (dict.has(word)) return true;

  // Normalize UK spellings to US dictionary forms (e.g. paediatrician, aetiology, behaviour, organise)
  const variants = new Set<string>([word]);
  if (word.includes("ae")) variants.add(word.replace(/ae/g, "e"));
  if (word.includes("oe")) variants.add(word.replace(/oe/g, "e"));
  if (word.endsWith("ise") || word.endsWith("ised") || word.endsWith("ising") || word.endsWith("isation")) {
    variants.add(word.replace(/is(e|ed|ing|ation)$/, "iz$1"));
  }
  if (word.endsWith("our") || word.endsWith("ours") || word.endsWith("oured") || word.endsWith("ouring")) {
    variants.add(word.replace(/our(s|ed|ing)?$/, "or$1"));
  }
  if (word.endsWith("re") && word.length >= 5) {
    variants.add(`${word.slice(0, -2)}er`);
  }
  if (word.endsWith("lled") || word.endsWith("lling") || word.endsWith("ller")) {
    variants.add(word.replace(/ll(ed|ing|er)$/, "l$1"));
  }

  for (const v of variants) {
    if (dict.has(v)) return true;
    // Basic morphological inflections
    if (v.length >= 4 && v.endsWith("s") && dict.has(v.slice(0, -1))) return true;
    if (v.length >= 5 && v.endsWith("es") && dict.has(v.slice(0, -2))) return true;
    if (v.length >= 5 && v.endsWith("ies") && dict.has(`${v.slice(0, -3)}y`)) return true;
    if (v.length >= 5 && v.endsWith("ed") && (dict.has(v.slice(0, -2)) || dict.has(v.slice(0, -1)))) return true;
    if (v.length >= 5 && v.endsWith("ied") && dict.has(`${v.slice(0, -3)}y`)) return true;
    if (v.length >= 6 && v.endsWith("ing") && (dict.has(v.slice(0, -3)) || dict.has(`${v.slice(0, -3)}e`))) return true;
    if (v.length >= 5 && v.endsWith("ly") && dict.has(v.slice(0, -2))) return true;
    if (v.length >= 5 && v.endsWith("er") && (dict.has(v.slice(0, -2)) || dict.has(v.slice(0, -1)))) return true;
    if (v.length >= 6 && v.endsWith("est") && (dict.has(v.slice(0, -3)) || dict.has(v.slice(0, -2)))) return true;
    if (v.length >= 6 && v.endsWith("ness") && dict.has(v.slice(0, -4))) return true;
    if (v.length >= 6 && v.endsWith("ment") && dict.has(v.slice(0, -4))) return true;
    if (v.length >= 6 && v.endsWith("al") && (dict.has(v.slice(0, -2)) || dict.has(`${v.slice(0, -2)}y`))) return true;
    if (v.length >= 7 && v.endsWith("ical") && (dict.has(`${v.slice(0, -4)}y`) || dict.has(v.slice(0, -2)))) return true;
    if (v.length >= 5 && v.startsWith("non") && dict.has(v.slice(3))) return true;
    if (v.length >= 5 && v.startsWith("pre") && dict.has(v.slice(3))) return true;
    if (v.length >= 5 && v.startsWith("sub") && dict.has(v.slice(3))) return true;
    if (v.length >= 5 && v.startsWith("un") && dict.has(v.slice(2))) return true;
    if (v.length >= 5 && v.startsWith("re") && dict.has(v.slice(2))) return true;
  }
  return false;
}

const ORDINAL_OR_UNIT = /^(?:\d+(?:st|nd|rd|th|s|px|pt|em|mm|cm|km|kg|mg|ml|hz|kb|mb|gb|d)|pp?\d+|ch\d+|v\d+|h2o|co2|u2|b2b|g20|g7)$/i;
const SAFE_INTERNAL_CAPS = /^(?:Mc|Mac|De|La|Le|Van|Von|O'|iPhone|iPad|JavaScript|TypeScript|GitHub|YouTube|LinkedIn|WordPress|PostgreSQL|MySQL|SQLite|PhD|MSc|BSc|LLB)/;
const IMPOSSIBLE_CLUSTER = /(?:cds$|aiy|vv[a-z]|[a-z]vv|^[bcdfghjklmnpqrstvwxyz]{5,}|[bcdfghjklmnpqrstvwxyz]{6,})/i;

function isStructuralGlitch(rawToken: string, prevChar: string, nextChar: string): boolean {
  // Ignore URLs, emails, and Roman numerals
  if (/^(?:https?:|www\.|[ivxlcdm]+$)/i.test(rawToken)) return false;

  // 1. Mixed digit + letter inside an ordinary word (e.g. w0rd, A1so, 1n, t0)
  if (/\d/.test(rawToken) && /[a-zA-Z]/.test(rawToken) && !ORDINAL_OR_UNIT.test(rawToken)) {
    if (/^[a-zA-Z0-9]+$/.test(rawToken) && rawToken.length >= 2 && rawToken.length <= 18) {
      // Skip obvious codes like "ISO9001" or "UTF8" or "A1" (all-caps prefix + trailing digits)
      if (!/^[A-Z]{1,6}\d+$/.test(rawToken)) return true;
    }
  }

  // 2. Stray single-letter token in prose (e.g. "T like to compare"), excluding initials ("M."), list markers ("(b)"), a/A/I/O
  if (/^[A-Za-z]$/.test(rawToken)) {
    if (VALID_SINGLE_LETTER.has(rawToken)) return false;
    if (nextChar === "." || nextChar === ")" || prevChar === "(" || prevChar === "." || prevChar === "-") return false;
    return true;
  }

  // 3. Two-letter OCR glitch tokens (e.g. "ts", "rn", "cl") when lowercase and not abbreviated with "."
  if (/^[a-z]{2}$/.test(rawToken) && OCR_TWO_LETTER_GLITCH.has(rawToken) && nextChar !== ".") {
    return true;
  }

  // 4. Suspicious internal uppercase inside a lowercase word (e.g. "tHe", "wiTh")
  if (/^[a-z]+[A-Z][a-z]+$/.test(rawToken) && !SAFE_INTERNAL_CAPS.test(rawToken)) {
    return true;
  }

  // 5. Impossible English consonant / OCR clusters (e.g. "necds", "Anaiytic")
  if (/^[A-Za-z]{4,}$/.test(rawToken) && IMPOSSIBLE_CLUSTER.test(rawToken)) {
    return true;
  }

  return false;
}

export interface AnalyzeHealthOptions {
  pdfQuality?: { unreadable_chars: number; dropped_ligatures: { ligature: string; words_affected: number }[] } | null;
  pdfMetadata?: ProducerInfo | null;
  transcription?: TranscriptionMeta | null;
  hasLocalOcrHistory?: boolean;
  /** Optional explicit dictionary override (primarily for deterministic tests). */
  dictionary?: Set<string> | null;
}

/**
 * Computes a combined text/OCR quality report across all pages of a reading.
 */
export function analyzeTextHealth(
  pages: { page_index: number; label: string | null; text: string }[],
  opts: AnalyzeHealthOptions = {},
): ReadingQualityReport {
  const dict = opts.dictionary !== undefined ? opts.dictionary : loadSystemDictionary();
  const unreadableChars = opts.pdfQuality?.unreadable_chars ?? 0;
  const droppedLigatures = opts.pdfQuality?.dropped_ligatures ?? [];
  const droppedLigatureWords = droppedLigatures.reduce((acc, d) => acc + d.words_affected, 0);
  const ocrProvenance = detectOcrProvenance(opts.pdfMetadata, opts.transcription ?? null, Boolean(opts.hasLocalOcrHistory));

  // Pass 1: count unknown lowercase words across the whole doc so valid domain jargon repeated 4+ times isn't flagged.
  const unknownFreq = new Map<string, number>();
  interface PageScan {
    page: number;
    label: string | null;
    words: number;
    structuralSuspects: string[];
    dictCandidates: string[];
  }
  const scans: PageScan[] = [];

  for (const p of pages) {
    const text = p.text ?? "";
    const structuralSuspects: string[] = [];
    const dictCandidates: string[] = [];
    let words = 0;

    // Count isolated stray punctuation floating between spaces (e.g. "function? : (3)")
    const strayPunct = text.match(/(?:^|\s)[|:~^](?:\s|$)/g);
    if (strayPunct) {
      for (const s of strayPunct.slice(0, 6)) {
        structuralSuspects.push(s.trim());
      }
    }

    const tokenRe = /[A-Za-z0-9]+(?:[-'’][A-Za-z0-9]+)*/g;
    let m: RegExpExecArray | null;
    while ((m = tokenRe.exec(text)) !== null) {
      const tok = m[0];
      const prevChar = m.index > 0 ? text[m.index - 1] : " ";
      const nextChar = m.index + tok.length < text.length ? text[m.index + tok.length] : " ";

      // Skip pure numbers
      if (/^\d+$/.test(tok)) continue;
      words += 1;

      if (isStructuralGlitch(tok, prevChar, nextChar)) {
        structuralSuspects.push(tok);
        continue;
      }

      if (dict) {
        // Check lowercase alphabetic words (and hyphenated subwords) against the English dictionary.
        // Skip capitalized proper nouns so author/place names don't cause false alarms.
        if (/^[a-z]+(?:-[a-z]+)*$/.test(tok)) {
          const subs = tok.split("-");
          for (const sub of subs) {
            if (sub.length < 2) continue;
            if (sub.length === 2) {
              if (!VALID_TWO_LETTER.has(sub) && nextChar !== ".") {
                dictCandidates.push(sub);
                unknownFreq.set(sub, (unknownFreq.get(sub) ?? 0) + 1);
              }
              continue;
            }
            if (!inDictionary(sub, dict)) {
              dictCandidates.push(sub);
              unknownFreq.set(sub, (unknownFreq.get(sub) ?? 0) + 1);
            }
          }
        }
      }
    }

    scans.push({
      page: p.page_index + 1,
      label: p.label ?? null,
      words,
      structuralSuspects,
      dictCandidates,
    });
  }

  let totalWords = 0;
  let totalSuspects = 0;
  const sampleSeen = new Set<string>();
  const samples: QualitySuspectSample[] = [];
  const pageSummaries: QualityPageSummary[] = [];

  for (const s of scans) {
    totalWords += s.words;
    const filteredDict = s.dictCandidates.filter((w) => (unknownFreq.get(w) ?? 0) < 4);
    const pageSuspects = [...s.structuralSuspects, ...filteredDict];
    totalSuspects += pageSuspects.length;

    if (pageSuspects.length > 0) {
      pageSummaries.push({
        page: s.page,
        label: s.label,
        suspects: pageSuspects.length,
        words: s.words,
      });
      for (const tok of pageSuspects) {
        const key = `${s.page}:${tok.toLowerCase()}`;
        if (!sampleSeen.has(key) && samples.length < 12) {
          sampleSeen.add(key);
          samples.push({ token: tok, page: s.page, label: s.label });
        }
      }
    }
  }

  pageSummaries.sort((a, b) => b.suspects - a.suspects || a.page - b.page);
  const suspectRate = totalWords > 0 ? totalSuspects / totalWords : 0;
  const effectiveRate = totalWords > 0 ? (totalSuspects + unreadableChars * 2 + droppedLigatureWords) / totalWords : 0;
  const score = totalWords === 0 ? 0 : Math.max(0, Math.min(100, Math.round(100 - effectiveRate * 1000)));

  let rating: QualityRating;
  if (score < 70 || unreadableChars >= 10 || droppedLigatureWords >= 15) {
    rating = "noisy";
  } else if (
    score < 92 ||
    unreadableChars > 0 ||
    droppedLigatureWords > 0 ||
    (Boolean(ocrProvenance) && totalSuspects >= 3)
  ) {
    rating = "fair";
  } else {
    rating = "clean";
  }

  return {
    rating,
    score,
    ocr_provenance: ocrProvenance,
    unreadable_chars: unreadableChars,
    dropped_ligatures: droppedLigatures,
    dropped_ligature_words: droppedLigatureWords,
    words_checked: totalWords,
    suspect_count: totalSuspects,
    suspect_rate: Number(suspectRate.toFixed(4)),
    suspect_samples: samples,
    worst_pages: pageSummaries.slice(0, 5),
    dictionary_used: Boolean(dict),
    transcription: opts.transcription ?? null,
  };
}

/** Parses `files.quality` JSON safely (tolerating legacy `{ unreadable_chars, dropped_ligatures }` rows). */
export function parseQualityReport(raw: string | null | undefined): ReadingQualityReport | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<ReadingQualityReport>;
    if (parsed.rating === "clean" || parsed.rating === "fair" || parsed.rating === "noisy") {
      return parsed as ReadingQualityReport;
    }
    // Legacy format before PDF_EXTRACTOR_VERSION +3
    const unreadable = Number(parsed.unreadable_chars ?? 0);
    const ligs = Array.isArray(parsed.dropped_ligatures) ? parsed.dropped_ligatures : [];
    const ligWords = ligs.reduce((a, b) => a + Number(b.words_affected ?? 0), 0);
    return {
      rating: unreadable >= 10 || ligWords >= 15 ? "noisy" : unreadable > 0 || ligWords > 0 ? "fair" : "clean",
      score: unreadable > 0 || ligWords > 0 ? 80 : 100,
      ocr_provenance: null,
      unreadable_chars: unreadable,
      dropped_ligatures: ligs,
      dropped_ligature_words: ligWords,
      words_checked: 0,
      suspect_count: 0,
      suspect_rate: 0,
      suspect_samples: [],
      worst_pages: [],
      dictionary_used: false,
      transcription: null,
    };
  } catch {
    return null;
  }
}
