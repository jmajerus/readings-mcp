import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { StoredAuthor } from "../db.js";
import {
  type ExtractedMetadata,
  type ExtractedReading,
  buildOutlineAndSections,
  extractYear,
  normalizeIsoDate,
  parseAuthorName,
} from "./types.js";

export const PANDOC_EXTRACTOR_VERSION = 1;

// Pandoc Lua writer adapting document blocks + metadata to readings-mcp's location format,
// matching corpus-mcp/src/pandoc.ts (--sandbox, no shell or remote fetches).
const WRITER = `
function Writer(doc, opts)
  local blocks = {}
  local function collect(list)
    for _, block in ipairs(list) do
      if block.t == 'Div' then
        collect(block.content)
      else
        local text = pandoc.write(pandoc.Pandoc({block}), 'plain', {wrap_text = 'none'})
        text = text:gsub('\\n+$', '')
        if text:match('%S') then
          table.insert(blocks, {text = text, heading = block.t == 'Header' and block.level or 0})
        end
      end
    end
  end
  collect(doc.blocks)

  local title = doc.meta.title and pandoc.utils.stringify(doc.meta.title) or nil
  local date = doc.meta.date and pandoc.utils.stringify(doc.meta.date) or nil
  local authors = {}
  if doc.meta.author then
    if doc.meta.author.t == 'MetaList' then
      for _, a in ipairs(doc.meta.author) do
        local s = pandoc.utils.stringify(a)
        if s:match('%S') then table.insert(authors, s) end
      end
    else
      local s = pandoc.utils.stringify(doc.meta.author)
      if s:match('%S') then table.insert(authors, s) end
    end
  end

  return pandoc.json.encode({
    version = tostring(PANDOC_VERSION),
    meta = { title = title, date = date, authors = authors },
    blocks = blocks
  })
end
`;

export function extractWithPandoc(bytes: Uint8Array, format: "docx" | "epub", pandocPath = "pandoc"): ExtractedReading {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "readings-pandoc-"));
  try {
    const input = path.join(dir, `reading.${format}`);
    const writer = path.join(dir, "blocks.lua");
    fs.writeFileSync(input, bytes);
    fs.writeFileSync(writer, WRITER);
    const result = spawnSync(pandocPath, [
      "--sandbox",
      `--from=${format}`,
      `--to=${writer}`,
      "--wrap=none",
      input,
    ], { encoding: "utf8", timeout: 120_000, maxBuffer: 64 * 1024 * 1024, cwd: dir });
    if (result.error || result.status !== 0) {
      const reason = result.error?.message || result.stderr.trim().slice(0, 1000) || `exit ${result.status}`;
      throw new Error(`Pandoc ${format.toUpperCase()} extraction failed: ${reason}. Install Pandoc >= 3.1 or set READINGS_PANDOC_PATH.`);
    }
    const parsed = JSON.parse(result.stdout) as {
      version: string;
      meta?: { title?: string | null; date?: string | null; authors?: string[] };
      blocks: { text: string; heading: number }[];
    };
    const v = /^(\d+)\.(\d+)/.exec(parsed.version ?? "");
    if (!v || Number(v[1]) < 3 || (Number(v[1]) === 3 && Number(v[2]) < 1)) {
      throw new Error(`Unsupported Pandoc version ${JSON.stringify(parsed.version)}; install Pandoc >= 3.1.`);
    }
    const rawBlocks = (parsed.blocks ?? []).map((b) => ({ text: b.text, headingLevel: b.heading }));
    const { pages, outline } = buildOutlineAndSections(rawBlocks);
    const authors: StoredAuthor[] = (parsed.meta?.authors ?? []).map(parseAuthorName).filter((a): a is StoredAuthor => a !== null);
    const date = normalizeIsoDate(parsed.meta?.date);
    const year = extractYear(date ?? parsed.meta?.date);
    const metadata: ExtractedMetadata = {
      ...(parsed.meta?.title?.trim() ? { title: parsed.meta.title.trim() } : {}),
      ...(authors.length ? { authors } : {}),
      ...(date ? { date } : {}),
      ...(year ? { year } : {}),
      itemType: "document",
    };
    return {
      pageKind: "location",
      pages,
      outline,
      metadata,
      extractorVersion: PANDOC_EXTRACTOR_VERSION,
    };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
