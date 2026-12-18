import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as mupdf from "mupdf";
import { loadConfig } from "../src/config.js";
import { openData, openIndex } from "../src/db.js";
import type { Stores } from "../src/readings.js";

export interface TestEnv {
  dir: string;
  stores: Stores;
  cleanup: () => void;
}

export function makeTestEnv(overrides: Record<string, string> = {}): TestEnv {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "readings-mcp-test-"));
  const config = loadConfig({
    READINGS_DB: path.join(dir, "index.db"),
    READINGS_DATA_DB: path.join(dir, "data.db"),
    READINGS_FILES: path.join(dir, "files"),
    READINGS_ZOTERO_API: "off",
    READINGS_HOLDINGS_URL: "off",
    READINGS_QUOTE_MCP_URL: "off",
    READINGS_ZOTERO_MCP_URL: "off",
    READINGS_UPLOAD_DIR: "off",
    READINGS_REFRESH_SECONDS: "0",
    ...overrides,
  });
  const data = openData(config.dataDbPath);
  const index = openIndex(config.dbPath);
  return {
    dir,
    stores: { data, index, config },
    cleanup: () => {
      index.close();
      data.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** Synthesizes a multi-page PDF via MuPDF, optionally with running heads and printed folios. */
export function makePdf(pages: string[][], options: { firstFolio?: number; head?: string } = {}): Uint8Array {
  const doc = new mupdf.PDFDocument();
  const font = doc.addSimpleFont(new mupdf.Font("Times-Roman"));
  const resources = doc.addObject({ Font: { F1: font } });
  const esc = (t: string) => t.replace(/[\\()]/g, (c) => `\\${c}`);
  pages.forEach((paragraphs, i) => {
    let y = 700;
    const ops: string[] = [];
    if (options.head) ops.push(`BT /F1 9 Tf 72 760 Td (${esc(options.head)}) Tj ET`);
    for (const paragraph of paragraphs) {
      const words = paragraph.split(" ");
      let line = "";
      for (const w of words) {
        if ((line + " " + w).length > 80) {
          ops.push(`BT /F1 11 Tf 72 ${y} Td (${esc(line.trim())}) Tj ET`);
          y -= 14;
          line = "";
        }
        line += " " + w;
      }
      if (line.trim()) {
        ops.push(`BT /F1 11 Tf 72 ${y} Td (${esc(line.trim())}) Tj ET`);
        y -= 14;
      }
      y -= 14;
    }
    if (options.firstFolio !== undefined) {
      ops.push(`BT /F1 10 Tf 300 30 Td (${options.firstFolio + i}) Tj ET`);
    }
    const page = doc.addPage([0, 0, 612, 792], 0, resources, ops.join("\n"));
    doc.insertPage(-1, page);
  });
  return doc.saveToBuffer("").asUint8Array().slice();
}

/** Generates a real DOCX or EPUB via local Pandoc for end-to-end extractor testing. */
export function makePandocDoc(markdown: string, format: "docx" | "epub", title = "Test Document"): Uint8Array {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "readings-fixture-"));
  try {
    const input = path.join(dir, "in.md");
    const output = path.join(dir, `out.${format}`);
    fs.writeFileSync(input, markdown, "utf8");
    const res = spawnSync("pandoc", [
      "--from=markdown",
      `--to=${format}`,
      `--metadata=title:${title}`,
      "--metadata=author:Ada Lovelace",
      "--metadata=date:2025-06-15",
      "-o",
      output,
      input,
    ], { encoding: "utf8" });
    if (res.status !== 0) throw new Error(`pandoc fixture failed: ${res.stderr}`);
    return new Uint8Array(fs.readFileSync(output));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
