import { afterAll, describe, expect, it } from "vitest";
import { extractPdfFrontmatter, parseCitationAuthors } from "../src/extract/pdfMeta.js";
import { ingestFile } from "../src/files.js";
import { indexReadings } from "../src/indexer.js";
import { stopPdfWorkers } from "../src/pdf.js";
import { resolveReading } from "../src/readings.js";
import { makePdf, makeTestEnv } from "./fixtures.js";

afterAll(async () => {
  await stopPdfWorkers();
});

describe("PDF frontmatter & Info metadata extraction", () => {
  it("parses Digital Commons / bepress cover pages and upgrades abbreviated citation initials to full author names", () => {
    const meta = extractPdfFrontmatter([
      {
        paragraphs: [
          "Journal of the Minnesota Academy of Science",
          "Volume 33\nNumber 1\nArticle 14\n1965",
          "On Political Obligation and Civil Disobedience",
          "Mulford Q. Sibley",
          "University of Minnesota",
          "Follow this and additional works at: https://digitalcommons.morris.umn.edu/jmas",
          "Part of the Political Science Commons",
          "Recommended Citation",
          "Sibley, M. Q. (1965). On Political Obligation and Civil Disobedience. Journal of the Minnesota Academy of\nScience, Vol. 33 No.1, 67-72.",
          "Retrieved from https://digitalcommons.morris.umn.edu/jmas/vol33/iss1/14",
          "This Article is brought to you for free and open access by the Journals at University of Minnesota Morris Digital Well.",
        ],
      },
    ]);

    expect(meta.title).toBe("On Political Obligation and Civil Disobedience");
    expect(meta.authors).toEqual([{ family: "Sibley", given: "Mulford Q." }]);
    expect(meta.year).toBe(1965);
    expect(meta.date).toBe("1965");
    expect(meta.venue).toBe("Journal of the Minnesota Academy of Science");
    expect(meta.pagesRange).toBe("67-72");
    expect(meta.url).toBe("https://digitalcommons.morris.umn.edu/jmas/vol33/iss1/14");
    expect(meta.itemType).toBe("journalArticle");
  });

  it("parses multi-author APA/Chicago citation lists", () => {
    expect(parseCitationAuthors("Doe, J., & Smith, A. B.")).toEqual([
      { family: "Doe", given: "J." },
      { family: "Smith", given: "A. B." },
    ]);
    expect(parseCitationAuthors("Doe, J., Smith, A., and Lee, C.")).toEqual([
      { family: "Doe", given: "J." },
      { family: "Smith", given: "A." },
      { family: "Lee", given: "C." },
    ]);
    expect(parseCitationAuthors("Jane Doe and John Smith")).toEqual([
      { family: "Doe", given: "Jane" },
      { family: "Smith", given: "John" },
    ]);
  });

  it("parses JSTOR-style labeled cover sheets", () => {
    const meta = extractPdfFrontmatter([
      {
        paragraphs: [
          "The Ethics of Civic Dissent",
          "Author(s): Jane Doe and John Smith",
          "Source: Ethics, Vol. 75, No. 2 (Jan., 1965), pp. 81-95",
          "Published by: The University of Chicago Press",
          "Stable URL: https://www.jstor.org/stable/2379000",
        ],
      },
    ]);

    expect(meta.title).toBe("The Ethics of Civic Dissent");
    expect(meta.authors).toEqual([
      { family: "Doe", given: "Jane" },
      { family: "Smith", given: "John" },
    ]);
    expect(meta.venue).toBe("Ethics");
    expect(meta.year).toBe(1965);
    expect(meta.pagesRange).toBe("81-95");
    expect(meta.url).toBe("https://www.jstor.org/stable/2379000");
    expect(meta.itemType).toBe("journalArticle");
  });

  it("falls back to clean embedded PDF Info fields and rejects junk placeholders", () => {
    const junk = extractPdfFrontmatter(
      [{ paragraphs: ["Just regular article prose.", "Source: internal notes."] }],
      { title: "Microsoft Word - draft_v2.docx", author: "admin" },
    );
    expect(junk).toEqual({});

    const placeholder = extractPdfFrontmatter(
      [{ paragraphs: ["Plain text."] }],
      { title: "Article 14", author: "Scanner" },
    );
    expect(placeholder).toEqual({});

    // Titles merely starting with "Article" or "Paper" must NOT be dropped as junk
    const articleTitle = extractPdfFrontmatter(
      [{ paragraphs: ["Plain text."] }],
      { title: "Article on Political Obligation", author: "Ada Lovelace" },
    );
    expect(articleTitle.title).toBe("Article on Political Obligation");
    expect(articleTitle.authors).toEqual([{ family: "Lovelace", given: "Ada" }]);

    const clean = extractPdfFrontmatter(
      [{ paragraphs: ["An essay opening paragraph without a repository cover sheet."] }],
      { title: "Notes on Civic Architecture", author: "Ada Lovelace" },
    );
    expect(clean.title).toBe("Notes on Civic Architecture");
    expect(clean.authors).toEqual([{ family: "Lovelace", given: "Ada" }]);
  });

  it("preserves internal punctuation in citation titles such as 'Why? A Reconsideration.'", () => {
    const meta = extractPdfFrontmatter([
      {
        paragraphs: [
          "Recommended Citation",
          "Doe, J. (2021). Why? A Reconsideration. Journal of Civic Studies, Vol. 12 No. 3, 45-60.",
          "Retrieved from https://example.edu/jcs/vol12/iss3/4",
        ],
      },
    ]);
    expect(meta.title).toBe("Why? A Reconsideration");
    expect(meta.venue).toBe("Journal of Civic Studies");
    expect(meta.pagesRange).toBe("45-60");
    expect(meta.year).toBe(2021);
  });

  it("backfills cover-page metadata into readings on PDF indexing without overwriting manual edits", async () => {
    const env = makeTestEnv();
    try {
      const pdfBytes = makePdf([
        [
          "Journal of the Minnesota Academy of Science",
          "Volume 33",
          "Number 1",
          "1965",
          "On Political Obligation and Civil Disobedience",
          "Mulford Q. Sibley",
          "University of Minnesota",
          "Follow this and additional works at: https://digitalcommons.morris.umn.edu/jmas",
          "Recommended Citation",
          "Sibley, M. Q. (1965). On Political Obligation and Civil Disobedience. Journal of the Minnesota Academy of",
          "Science, Vol. 33 No.1, 67-72.",
          "Retrieved from https://digitalcommons.morris.umn.edu/jmas/vol33/iss1/14",
        ],
        ["The question of political obligation remains central to democratic theory."],
      ]);

      const ing = ingestFile(env.stores.data, env.stores.config.filesDir, {
        bytes: pdfBytes,
        filename: "jmas_vol33_iss1_14.pdf",
        sourceKind: "upload",
      });

      await indexReadings(env.stores.data, env.stores.index, {
        filesDir: env.stores.config.filesDir,
      });

      const resolved = resolveReading(env.stores, ing.uuid);
      expect(resolved.reading.title).toBe("On Political Obligation and Civil Disobedience");
      expect(resolved.effective.authors).toEqual([{ family: "Sibley", given: "Mulford Q." }]);
      expect(resolved.reading.year).toBe(1965);
      expect(resolved.reading.venue).toBe("Journal of the Minnesota Academy of Science");
      expect(resolved.reading.pages_range).toBe("67-72");
      expect(resolved.reading.url).toBe("https://digitalcommons.morris.umn.edu/jmas/vol33/iss1/14");
      expect(resolved.reading.item_type).toBe("journalArticle");

      // Manual edit is preserved across forced reindex
      env.stores.data.prepare("UPDATE readings SET title = 'Custom Title' WHERE uuid = ?").run(ing.uuid);
      await indexReadings(env.stores.data, env.stores.index, {
        filesDir: env.stores.config.filesDir,
        force: true,
      });
      expect(resolveReading(env.stores, ing.uuid).reading.title).toBe("Custom Title");
    } finally {
      env.cleanup();
    }
  });
});
