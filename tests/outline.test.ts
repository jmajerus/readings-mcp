import { describe, expect, it } from "vitest";
import { cleanOutline } from "../src/extract/index.js";
import { isFileNameTitle, structuralLocator } from "../src/locators.js";

describe("outline titles that are file names", () => {
  it("recognizes file names and temp files, not headings", () => {
    for (const t of ["tmp.1613509527.pdf.fH3ur", "Sibley 1965.pdf", "draft_v2.docx", "~$tmp-1234", "article.html"]) {
      expect(isFileNameTitle(t), t).toBe(true);
    }
    for (const t of ["Recommended Citation", "On Political Obligation and Civil Disobedience", "1.2 Methods", "Chapter 3. The pdf format", "Temporary Measures"]) {
      expect(isFileNameTitle(t), t).toBe(false);
    }
  });

  it("drops them from the outline and ends their section at their kept parents", () => {
    // A bepress cover page: the article's bookmark, its cover sheet, then the merged file's temp name.
    const outline = [
      { ord: 0, level: 1, title: "On Political Obligation", path: "On Political Obligation", startPage: 0 },
      { ord: 1, level: 2, title: "Recommended Citation", path: "On Political Obligation › Recommended Citation", startPage: 0 },
      { ord: 2, level: 2, title: "tmp.1613509527.pdf.fH3ur", path: "On Political Obligation › tmp.1613509527.pdf.fH3ur", startPage: 1 },
      { ord: 3, level: 3, title: "I. Obligation", path: "On Political Obligation › tmp.1613509527.pdf.fH3ur › I. Obligation", startPage: 3 },
    ];
    const { outline: kept, sections } = cleanOutline(outline, 5);
    expect(kept.map((o) => [o.ord, o.level, o.path])).toEqual([
      [0, 1, "On Political Obligation"],
      [1, 2, "On Political Obligation › Recommended Citation"],
      [2, 2, "On Political Obligation › I. Obligation"],
    ]);
    expect(sections).toEqual([
      "On Political Obligation › Recommended Citation",
      "On Political Obligation",
      "On Political Obligation",
      "On Political Obligation › I. Obligation",
      "On Political Obligation › I. Obligation",
    ]);
  });

  it("gives no section where only a file name covered the pages", () => {
    const { outline, sections } = cleanOutline([{ ord: 0, level: 1, title: "tmp.99.pdf.x", path: "tmp.99.pdf.x", startPage: 0 }], 2);
    expect(outline).toEqual([]);
    expect(sections).toEqual([null, null]);
  });

  it("never cites a file name as a section", () => {
    expect(structuralLocator("tmp.1613509527.pdf.fH3ur")).toBeNull();
    expect(structuralLocator("On Political Obligation › tmp.1613509527.pdf.fH3ur")).toEqual({ kind: "section", value: "On Political Obligation" });
  });
});
