import { describe, expect, it } from "vitest";

import {
  addFrontmatterProperty,
  canonicalPropertyKey,
  deleteFrontmatterProperty,
  formatYamlKey,
  formatYamlScalar,
  isValidIsoDate,
  isValidPropertyKey,
  parseFrontmatterDocument,
  renameFrontmatterProperty,
  replaceFrontmatterBody,
  serializeFrontmatterDocument,
  updateFrontmatterPropertyType,
  updateFrontmatterPropertyValue,
} from "../frontmatter-codec";

// Unicode-escaped CJK strings to keep repository source English-only while
// thoroughly testing Chinese + emoji + special-character YAML round-trips.
const CJK_TITLE =
  "\u672c\u5730\u7b14\u8bb0\uff1a\u9884\u89c8\u76f4\u7f16 \ud83d\ude80";
const CJK_TAG_A = "\u4ea7\u54c1\u8bbe\u8ba1";
const CJK_TAG_B = "\u6548\u7387\u5de5\u5177";
const CJK_COMMENT = "# \u4fdd\u7559\u539f\u59cb\u6ce8\u91ca";

describe("frontmatter-codec lossless round-trip and safety", () => {
  it("preserves untouched fields, comments, blank lines, ordering, CJK, emoji, and CRLF byte-for-byte", () => {
    const original = [
      "\uFEFF---",
      CJK_COMMENT,
      `title: ${CJK_TITLE}`,
      'custom_id: "00123" # keep trailing comment',
      "",
      "date: 2026-12-22",
      "published: true",
      "tags:",
      `  - ${CJK_TAG_A}`,
      `  - ${CJK_TAG_B}`,
      "---",
      "",
      "# Heading",
      "",
      "Body text with [[WikiLink]].",
    ].join("\r\n");

    const parsed = parseFrontmatterDocument(original);
    expect(parsed.status).toBe("editable");
    expect(parsed.hasBom).toBe(true);
    expect(parsed.lineEnding).toBe("\r\n");
    expect(serializeFrontmatterDocument(parsed)).toBe(original);

    // Edit only `published` boolean; every other line (comment, quoting, trailing comment, order, BOM, CRLF) stays intact.
    const publishedEntry = parsed.entries.find(
      (entry) => entry.kind === "property" && entry.key === "published",
    );
    expect(publishedEntry?.kind).toBe("property");

    const updated = updateFrontmatterPropertyValue(
      original,
      publishedEntry!.id,
      false,
    );
    expect(updated).toBe(
      original.replace("published: true", "published: false"),
    );
  });

  it("handles inline flow lists, block lists, empty list keys, and special YAML characters safely", () => {
    const inlineDoc = [
      "---",
      `tags: [${CJK_TAG_A}, "alpha, beta"]`,
      "aliases:",
      "---",
      "",
      "Body",
    ].join("\n");

    const parsed = parseFrontmatterDocument(inlineDoc);
    expect(parsed.status).toBe("editable");

    const tags = parsed.entries.find(
      (entry) => entry.kind === "property" && entry.key === "tags",
    );
    const aliases = parsed.entries.find(
      (entry) => entry.kind === "property" && entry.key === "aliases",
    );
    expect(tags?.kind === "property" && tags.valueType).toBe("list");
    expect(tags?.kind === "property" && tags.value).toEqual([
      CJK_TAG_A,
      "alpha, beta",
    ]);
    expect(aliases?.kind === "property" && aliases.valueType).toBe("list");
    expect(aliases?.kind === "property" && aliases.value).toEqual([]);

    const withNewTag = updateFrontmatterPropertyValue(inlineDoc, tags!.id, [
      CJK_TAG_A,
      "alpha, beta",
      "colon: value",
    ]);
    expect(withNewTag).toContain(
      `tags: [${CJK_TAG_A}, "alpha, beta", "colon: value"]`,
    );

    const reparsed = parseFrontmatterDocument(withNewTag);
    const reparsedTags = reparsed.entries.find(
      (entry) => entry.kind === "property" && entry.key === "tags",
    );
    expect(reparsedTags?.kind === "property" && reparsedTags.value).toEqual([
      CJK_TAG_A,
      "alpha, beta",
      "colon: value",
    ]);
  });

  it("supports adding frontmatter to a plain document, renaming keys, changing types, and removing the last property", () => {
    const plain = "# Hello\n\nPlain body.";
    expect(parseFrontmatterDocument(plain).status).toBe("none");

    const added = addFrontmatterProperty(plain, "title", "text", "Draft Note");
    expect(added).toBe("---\ntitle: Draft Note\n---\n\n# Hello\n\nPlain body.");

    const parsed1 = parseFrontmatterDocument(added);
    const titleEntry = parsed1.entries.find(
      (entry) => entry.kind === "property" && entry.key === "title",
    )!;
    const renamed = renameFrontmatterProperty(added, titleEntry.id, "subject");
    expect(renamed).toContain("subject: Draft Note");
    expect(renamed).not.toContain("title:");

    const parsed2 = parseFrontmatterDocument(renamed);
    const subjectEntry = parsed2.entries.find(
      (entry) => entry.kind === "property" && entry.key === "subject",
    )!;
    const coercedToList = updateFrontmatterPropertyType(
      renamed,
      subjectEntry.id,
      "list",
    );
    expect(coercedToList).toContain("subject:\n  - Draft Note");

    const parsed3 = parseFrontmatterDocument(coercedToList);
    const listEntry = parsed3.entries.find(
      (entry) => entry.kind === "property" && entry.key === "subject",
    )!;
    const deletedAll = deleteFrontmatterProperty(coercedToList, listEntry.id);
    expect(deletedAll).toBe("# Hello\n\nPlain body.");
  });

  it("gracefully degrades partial complex YAML (nested objects, multiline block scalars, complex lists) while preserving them byte-for-byte", () => {
    const doc = [
      "---",
      "title: Design Spec",
      "meta:",
      "  owner: Alice",
      "  nested:",
      "    tier: 2",
      "summary: |-",
      "  line one",
      "  line two",
      "reviewers:",
      "  - name: Bob",
      "    role: lead",
      "inline_obj: { a: 1, b: 2 }",
      "published: true",
      "---",
      "",
      "# Design Spec",
    ].join("\n");

    const parsed = parseFrontmatterDocument(doc);
    expect(parsed.status).toBe("partial-complex");

    const complexKeys = parsed.entries
      .filter((entry) => entry.kind === "complex")
      .map((entry) => entry.key);
    expect(complexKeys).toEqual(["meta", "summary", "reviewers", "inline_obj"]);

    const titleEntry = parsed.entries.find(
      (entry) => entry.kind === "property" && entry.key === "title",
    )!;
    const updated = updateFrontmatterPropertyValue(
      doc,
      titleEntry.id,
      "Design Spec v2",
    );

    expect(updated).toContain("title: Design Spec v2");
    expect(updated).toContain("meta:\n  owner: Alice\n  nested:\n    tier: 2");
    expect(updated).toContain("summary: |-\n  line one\n  line two");
    expect(updated).toContain("reviewers:\n  - name: Bob\n    role: lead");
    expect(updated).toContain("inline_obj: { a: 1, b: 2 }");
    expect(updated).toContain("published: true");
  });

  it("never crashes or corrupts malformed YAML frontmatter and preserves it verbatim during body edits", () => {
    const brokenClosed = [
      "---",
      "tags: [unclosed, bracket",
      "not valid yaml line without colon",
      "---",
      "",
      "# Safe Body",
    ].join("\n");

    const parsedBroken = parseFrontmatterDocument(brokenClosed);
    expect(parsedBroken.status).toBe("malformed");
    expect(parsedBroken.body).toBe("\n# Safe Body");
    expect(serializeFrontmatterDocument(parsedBroken)).toBe(brokenClosed);

    const editedBody = replaceFrontmatterBody(brokenClosed, "\n# Updated Body");
    expect(editedBody).toBe(
      [
        "---",
        "tags: [unclosed, bracket",
        "not valid yaml line without colon",
        "---",
        "",
        "# Updated Body",
      ].join("\n"),
    );

    const unclosed = "---\ntitle: missing closer\n\n# Still here";
    const parsedUnclosed = parseFrontmatterDocument(unclosed);
    expect(parsedUnclosed.status).toBe("malformed");
    expect(serializeFrontmatterDocument(parsedUnclosed)).toBe(unclosed);
  });

  it("validates ISO dates, property keys, and YAML scalar quoting rules", () => {
    expect(isValidIsoDate("2026-12-22")).toBe(true);
    expect(isValidIsoDate("2026-02-29")).toBe(false);
    expect(isValidIsoDate("2024-02-29")).toBe(true);
    expect(isValidIsoDate("not-a-date")).toBe(false);

    expect(isValidPropertyKey("tags")).toBe(true);
    expect(isValidPropertyKey("due_date")).toBe(true);
    expect(isValidPropertyKey("bad:key")).toBe(false);
    expect(isValidPropertyKey("#comment")).toBe(false);
    expect(isValidPropertyKey("")).toBe(false);

    expect(formatYamlScalar("true")).toBe('"true"');
    expect(formatYamlScalar("hello: world")).toBe('"hello: world"');
    expect(formatYamlScalar("plain text # note")).toBe('"plain text # note"');
    expect(formatYamlScalar(CJK_TITLE)).toBe(CJK_TITLE);
  });

  it("P1-7: preserves comment-only frontmatter on body edits, treats anchors/comments/escaped newlines as complex, and renames keys surgically without re-encoding values", () => {
    // 1. Pure comment-only frontmatter must survive body edits intact.
    const commentOnly = ["---", CJK_COMMENT, "---", "", "Original body"].join(
      "\n",
    );
    const updatedBody = replaceFrontmatterBody(commentOnly, "\nEdited body");
    expect(updatedBody).toBe(
      ["---", CJK_COMMENT, "---", "", "Edited body"].join("\n"),
    );

    // 2. Lists with YAML anchors/aliases, comments inside block lists, and
    //    escaped newlines in double-quoted scalars must degrade to complex.
    const complexDoc = [
      "---",
      "title: 'Keep Single Quotes' # preserve me",
      'multiline_note: "First line\\nSecond line"',
      "anchored_list:",
      "  - &core primary",
      "  - *core",
      "flow_anchor: [&a alpha, *a]",
      "commented_list:",
      "  # inline list comment",
      "  - item1 # item comment",
      "---",
      "",
      "Body",
    ].join("\n");

    const parsed = parseFrontmatterDocument(complexDoc);
    expect(parsed.status).toBe("partial-complex");
    const complexKeys = parsed.entries
      .filter((entry) => entry.kind === "complex")
      .map((entry) => entry.key);
    expect(complexKeys).toEqual([
      "multiline_note",
      "anchored_list",
      "flow_anchor",
      "commented_list",
    ]);

    // 3. Surgical key rename preserves untouched single-quoted value & comment byte-for-byte.
    const titleEntry = parsed.entries.find(
      (entry) => entry.kind === "property" && entry.key === "title",
    )!;
    const renamed = renameFrontmatterProperty(
      complexDoc,
      titleEntry.id,
      "subject",
    );
    expect(renamed).toContain("subject: 'Keep Single Quotes' # preserve me");
    expect(renamed).toContain('multiline_note: "First line\\nSecond line"');
    expect(renamed).toContain("  - &core primary\n  - *core");
    expect(renamed).toContain(
      "  # inline list comment\n  - item1 # item comment",
    );
  });

  it("P1-8: deduplicates quoted keys canonically, rejects control/newline keys, and safely quotes keys containing #", () => {
    const quotedDoc = [
      "---",
      '"title": Existing Quoted',
      "'author': Alice",
      "---",
      "",
      "Body",
    ].join("\n");

    const parsed = parseFrontmatterDocument(quotedDoc);
    expect(parsed.status).toBe("editable");
    const keys = parsed.entries
      .filter((entry) => entry.kind === "property")
      .map((entry) => entry.key);
    expect(keys).toEqual(["title", "author"]);
    expect(canonicalPropertyKey("Title")).toBe("title");

    // Duplicate against quoted key must be rejected (no-op).
    expect(addFrontmatterProperty(quotedDoc, "title", "text", "Dup")).toBe(
      quotedDoc,
    );
    expect(addFrontmatterProperty(quotedDoc, "AUTHOR", "text", "Dup")).toBe(
      quotedDoc,
    );

    // Control characters and newlines rejected.
    expect(isValidPropertyKey("bad\nkey")).toBe(false);
    expect(isValidPropertyKey("bad\rkey")).toBe(false);
    expect(isValidPropertyKey("bad\u0007key")).toBe(false);

    // Keys containing `#` must be safely quoted so `: value` never turns into a comment.
    expect(isValidPropertyKey("foo #bar")).toBe(true);
    expect(formatYamlKey("foo #bar")).toBe('"foo #bar"');
    const withHashKey = addFrontmatterProperty(
      quotedDoc,
      "foo #bar",
      "text",
      "safe value",
    );
    expect(withHashKey).toContain('"foo #bar": safe value');
    const reparsed = parseFrontmatterDocument(withHashKey);
    expect(reparsed.status).toBe("editable");
    const hashEntry = reparsed.entries.find(
      (entry) => entry.kind === "property" && entry.key === "foo #bar",
    );
    expect(hashEntry?.kind === "property" && hashEntry.value).toBe(
      "safe value",
    );
  });

  it("Round 2 P1-7: preserves indented comments following inline flow lists (tags: [a]) when adding tags", () => {
    const doc = [
      "---",
      "tags: [a]",
      "  # keep this indented comment",
      "title: Demo",
      "---",
      "",
      "Body",
    ].join("\n");

    const parsed = parseFrontmatterDocument(doc);
    expect(parsed.status).toBe("editable");
    const tagsEntry = parsed.entries.find(
      (entry) => entry.kind === "property" && entry.key === "tags",
    );
    expect(tagsEntry?.kind).toBe("property");
    expect(tagsEntry?.kind === "property" && tagsEntry.value).toEqual(["a"]);

    const updated = updateFrontmatterPropertyValue(doc, tagsEntry!.id, [
      "a",
      "b",
    ]);
    expect(updated).toBe(
      [
        "---",
        "tags: [a, b]",
        "  # keep this indented comment",
        "title: Demo",
        "---",
        "",
        "Body",
      ].join("\n"),
    );

    // Blank line followed by indented comment after inline flow list also stays preserved.
    const withBlankComment = [
      "---",
      "tags: [a]",
      "",
      "  # comment after blank line",
      "title: Demo",
      "---",
      "",
      "Body",
    ].join("\n");
    const parsedBlank = parseFrontmatterDocument(withBlankComment);
    const blankTags = parsedBlank.entries.find(
      (entry) => entry.kind === "property" && entry.key === "tags",
    )!;
    const updatedBlank = updateFrontmatterPropertyValue(
      withBlankComment,
      blankTags.id,
      ["a", "b"],
    );
    expect(updatedBlank).toContain(
      "tags: [a, b]\n\n  # comment after blank line\ntitle: Demo",
    );
  });

  it("Round 2 P1-7/8: classifies anchored keys (&k title: A) as complex read-only, blocks duplicate canonical keys, and rejects reserved merge key <<", () => {
    const anchoredDoc = [
      "---",
      "&k title: A",
      "ref: *k",
      "author: Alice",
      "---",
      "",
      "Body",
    ].join("\n");

    const parsed = parseFrontmatterDocument(anchoredDoc);
    expect(parsed.status).toBe("partial-complex");

    const titleEntry = parsed.entries.find(
      (entry) => entry.kind === "complex" && entry.key === "title",
    );
    expect(titleEntry?.kind).toBe("complex");
    expect(titleEntry?.kind === "complex" && titleEntry.rawLines).toEqual([
      "&k title: A",
    ]);

    // Adding duplicate `title` (or uppercase `TITLE`) must be blocked.
    expect(addFrontmatterProperty(anchoredDoc, "title", "text", "Dup")).toBe(
      anchoredDoc,
    );
    expect(addFrontmatterProperty(anchoredDoc, "TITLE", "text", "Dup")).toBe(
      anchoredDoc,
    );

    // Renaming another property to `title` must be blocked.
    const authorEntry = parsed.entries.find(
      (entry) => entry.kind === "property" && entry.key === "author",
    )!;
    expect(
      renameFrontmatterProperty(anchoredDoc, authorEntry.id, "title"),
    ).toBe(anchoredDoc);

    // Renaming the anchored complex key itself is a no-op so `&k` stays intact.
    expect(
      renameFrontmatterProperty(anchoredDoc, titleEntry!.id, "subject"),
    ).toBe(anchoredDoc);

    // Reserved YAML merge key `<<` is explicitly rejected.
    expect(isValidPropertyKey("<<")).toBe(false);
    expect(addFrontmatterProperty(anchoredDoc, "<<", "text", "*base")).toBe(
      anchoredDoc,
    );
  });

  it("Round 2 P2-3 & P1-6/10: preserves whitespace before colon on key rename and normalizes CRLF body updates", () => {
    const spacedDoc = [
      "---",
      "title   : Hello",
      '"author"  : Alice',
      "---",
      "",
      "Body",
    ].join("\n");
    const parsed = parseFrontmatterDocument(spacedDoc);
    const titleEntry = parsed.entries.find(
      (entry) => entry.kind === "property" && entry.key === "title",
    )!;
    const authorEntry = parsed.entries.find(
      (entry) => entry.kind === "property" && entry.key === "author",
    )!;

    const renamedTitle = renameFrontmatterProperty(
      spacedDoc,
      titleEntry.id,
      "subject",
    );
    expect(renamedTitle).toContain("subject   : Hello");

    const renamedAuthor = renameFrontmatterProperty(
      renamedTitle,
      authorEntry.id,
      "owner",
    );
    expect(renamedAuthor).toContain("owner  : Alice");

    // CRLF frontmatter + single-line body receiving LF newline normalizes to CRLF.
    const crlfDoc = "---\r\ntitle: CRLF\r\n---\r\n\r\nSingle line";
    const updatedBody = replaceFrontmatterBody(
      crlfDoc,
      "\nSingle line\nSecond",
    );
    expect(updatedBody).toBe(
      "---\r\ntitle: CRLF\r\n---\r\n\r\nSingle line\r\nSecond",
    );
  });
});
