import { describe, expect, it } from "vitest";

import {
  isSkillFilterActive,
  matchesSkillFilter,
  parseSkillFilterQuery,
  type SkillFilterTarget,
} from "./skill-filter";

const pdfSkill: SkillFilterTarget = {
  fields: [
    "Read, create, or change PDF files with Python.",
    "simplexai_builtin_pdf",
  ],
  slashNames: ["pdf"],
};

const docxSkill: SkillFilterTarget = {
  fields: [
    "Create, inspect, or edit Word DOCX files with Python.",
    "simplexai_builtin_docx",
  ],
  slashNames: ["docx"],
};

const magiSkill: SkillFilterTarget = {
  fields: [
    "Run a 3-Sage reading club over queued papers, PDFs, or repositories.",
    "simplexai_magi_reading_club",
  ],
  slashNames: ["magi-reading-club"],
};

const lev8Skill: SkillFilterTarget = {
  fields: [
    "Entity search and social/GitHub/web extraction under scripts/ folder.",
    "simplexai_lev8_search",
  ],
  slashNames: ["lev8-search"],
};

const pdfMergeSkill: SkillFilterTarget = {
  fields: ["Merge multiple PDF files.", "skill_pdf_merge"],
  slashNames: ["pdf-merge"],
};

const myPdfSkill: SkillFilterTarget = {
  fields: ["Personal PDF helper.", "skill_my_pdf"],
  slashNames: ["my-pdf"],
};

describe("skill-filter", () => {
  it("treats empty and whitespace-only queries as inactive and matches everything", () => {
    for (const raw of ["", "   ", "\t\n"]) {
      const parsed = parseSkillFilterQuery(raw);
      expect(parsed).toEqual({ kind: "empty" });
      expect(isSkillFilterActive(parsed)).toBe(false);
      expect(matchesSkillFilter(parsed, pdfSkill)).toBe(true);
      expect(matchesSkillFilter(parsed, docxSkill)).toBe(true);
    }
  });

  it("matches leading-slash display names case-insensitively with trimmed whitespace", () => {
    expect(matchesSkillFilter("/pdf", pdfSkill)).toBe(true);
    expect(matchesSkillFilter(" /PDF ", pdfSkill)).toBe(true);
    expect(matchesSkillFilter("/pdf", pdfMergeSkill)).toBe(true);
    expect(matchesSkillFilter("/docx", docxSkill)).toBe(true);
    expect(matchesSkillFilter("/doc", docxSkill)).toBe(true);

    // Leading-slash queries scope to slash display names and do not match unrelated descriptions or non-prefix names.
    expect(matchesSkillFilter("/pdf", docxSkill)).toBe(false);
    expect(matchesSkillFilter("/pdf", magiSkill)).toBe(false);
    expect(matchesSkillFilter("/pdf", myPdfSkill)).toBe(false);
    expect(matchesSkillFilter("/github", lev8Skill)).toBe(false);
  });

  it("treats bare slash, repeated slashes, and unknown slash names as active with zero matches", () => {
    for (const raw of ["/", " / ", "//", "//pdf", "/ pdf", "/nonexistent"]) {
      const parsed = parseSkillFilterQuery(raw);
      expect(isSkillFilterActive(parsed)).toBe(true);
      expect(matchesSkillFilter(parsed, pdfSkill)).toBe(false);
      expect(matchesSkillFilter(parsed, docxSkill)).toBe(false);
      expect(matchesSkillFilter(parsed, lev8Skill)).toBe(false);
    }
  });

  it("preserves non-slash matching across names, descriptions, IDs, and non-prefix slashes", () => {
    expect(matchesSkillFilter("pdf", pdfSkill)).toBe(true);
    expect(matchesSkillFilter("pdf", magiSkill)).toBe(true);
    expect(matchesSkillFilter("pdf", myPdfSkill)).toBe(true);
    expect(matchesSkillFilter("docx", docxSkill)).toBe(true);
    expect(matchesSkillFilter("word", docxSkill)).toBe(true);
    expect(matchesSkillFilter("simplexai_builtin_docx", docxSkill)).toBe(true);

    // Non-prefix slash text inside descriptions/paths continues to match normally.
    expect(matchesSkillFilter("social/github", lev8Skill)).toBe(true);
    expect(matchesSkillFilter("scripts/", lev8Skill)).toBe(true);
  });

  it("normalizes slash names defensively when raw names already include a leading slash or blank entries", () => {
    const target: SkillFilterTarget = {
      fields: [null, undefined, "Custom description"],
      slashNames: [null, undefined, "", " /Code-Audit "],
    };
    expect(matchesSkillFilter("/code-audit", target)).toBe(true);
    expect(matchesSkillFilter("/code", target)).toBe(true);
    expect(matchesSkillFilter("/", target)).toBe(false);
  });
});
