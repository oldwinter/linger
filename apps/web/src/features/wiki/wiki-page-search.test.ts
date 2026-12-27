import { describe, expect, it } from "vitest";

import {
  formatWikiCollectionSlug,
  matchWikiPage,
  mergeWikiSearchResults,
  WIKI_SEARCH_BODY_LIMIT,
  wikiSearchText,
} from "./wiki-page-search";

describe("Wiki page search", () => {
  it("strips Markdown down to the words a reader sees", () => {
    const text = wikiSearchText(
      [
        "---",
        '{"type":"Project","title":"Atlas"}',
        "---",
        "# Heading",
        "",
        "> A quote with **bold** and _emphasis_ and `code`.",
        "",
        "- first item",
        "1. second item",
        "| kind | value |",
        "[link text](https://example.test) ![alt text](image.png)",
      ].join("\n"),
    );
    expect(text).toContain("Heading");
    expect(text).toContain("A quote with bold and _emphasis_ and code.");
    expect(text).toContain("first item");
    expect(text).toContain("second item");
    expect(text).toContain("kind value");
    expect(text).toContain("link text alt text");
    expect(text).not.toContain("#");
    expect(text).not.toContain("**");
    expect(text).not.toContain("https://");
    expect(text).not.toContain("type");
  });

  it("matches case-insensitively and returns the body snippet", () => {
    const body = wikiSearchText("The quarterly Launch Plan is ready.");
    expect(
      matchWikiPage({ body, description: "", title: "Atlas" }, "launch PLAN"),
    ).toEqual({ snippet: "The quarterly Launch Plan is ready." });
  });

  it("keeps a name or description match stronger than the body", () => {
    const match = matchWikiPage(
      { body: "budget", description: "", title: "Budget review" },
      "budget",
    );
    expect(match).toEqual({});
    expect(match).not.toHaveProperty("snippet");
  });

  it("bounds the snippet around the first body match", () => {
    const body = `${"start ".repeat(40)}needle ${"tail ".repeat(40)}`;
    const snippet = matchWikiPage(
      { body, description: "", title: "Page" },
      "needle",
    )?.snippet;
    expect(snippet).toBeDefined();
    expect(snippet!.length).toBeLessThanOrEqual(60 + "needle".length + 60 + 2);
    expect(snippet!.startsWith("…")).toBe(true);
    expect(snippet!.endsWith("…")).toBe(true);
    expect(snippet).toContain("needle");
  });

  it("reports no match for absent text or an empty query", () => {
    expect(
      matchWikiPage(
        { body: "nothing here", description: "", title: "Page" },
        "absent",
      ),
    ).toBeUndefined();
    expect(
      matchWikiPage(
        { body: "anything", description: "", title: "Page" },
        "   ",
      ),
    ).toBeUndefined();
  });

  it("does not scan a body beyond the search limit", () => {
    const markdown = `${"x".repeat(WIKI_SEARCH_BODY_LIMIT)}beyond`;
    const body = wikiSearchText(markdown);
    expect(body).not.toContain("beyond");
    expect(
      matchWikiPage({ body, description: "", title: "Page" }, "beyond"),
    ).toBeUndefined();
  });

  it("merges local instant matches with server hybrid semantic hits, deduplicates, filters hidden pages, and preserves custom collections", () => {
    const merged = mergeWikiSearchResults({
      isHidden: (key) => key === "topics/hidden-note",
      labelForCollection: (collection) =>
        collection === "projects"
          ? "Projects"
          : collection === "topics"
            ? "Topics"
            : formatWikiCollectionSlug(collection),
      localItems: [
        {
          collection: "projects",
          href: "/t/tenant/documents/doc-atlas",
          key: "projects/atlas",
          snippet: "Local description",
          title: "Project Atlas",
        },
        {
          collection: "topics",
          href: "/t/tenant/documents/doc-hidden",
          key: "topics/hidden-note",
          snippet: "Hidden",
          title: "Hidden Note",
        },
      ],
      resolveServerHref: (hit) =>
        hit.document_id ? `/t/tenant/documents/${hit.document_id}` : undefined,
      serverHits: [
        {
          collection: "projects",
          document_id: "doc-atlas",
          heading: "Deployment > Rollout",
          match_source: "hybrid",
          page_key: "projects/atlas.md",
          score: 0.94,
          snippet: "Server semantic rollout snippet",
          title: "Project Atlas",
        },
        {
          collection: "decisions",
          document_id: "doc-adr",
          heading: "Cache Guardrails",
          match_source: "semantic",
          page_key: "decisions/adr-001.md",
          score: 0.89,
          snippet: "Semantic match across custom collection",
          title: "ADR-001",
        },
        {
          collection: "topics",
          document_id: "doc-hidden",
          match_source: "semantic",
          page_key: "topics/hidden-note.md",
          score: 0.8,
          snippet: "Should stay hidden",
          title: "Hidden Note",
        },
      ],
    });

    expect(merged.totalMatches).toBe(2);
    expect(merged.groups.map((group) => group.label)).toEqual([
      "Projects",
      "Decisions",
    ]);
    expect(merged.flatItems[0]).toMatchObject({
      key: "projects/atlas",
      matchSource: "hybrid",
      heading: "Deployment > Rollout",
      snippet: "Server semantic rollout snippet",
    });
    expect(merged.flatItems[1]).toMatchObject({
      key: "decisions/adr-001",
      collection: "decisions",
      matchSource: "semantic",
      href: "/t/tenant/documents/doc-adr",
    });
  });

  it("ignores malformed or null-field server search hits without throwing", () => {
    const merged = mergeWikiSearchResults({
      labelForCollection: (collection) =>
        formatWikiCollectionSlug(collection) || "Other pages",
      localItems: [],
      resolveServerHref: (hit) =>
        hit.document_id ? `/t/tenant/documents/${hit.document_id}` : undefined,
      serverHits: [
        null as unknown as never,
        {
          collection: null as unknown as string,
          document_id: "doc-null-hit",
          match_source: null as unknown as "lexical",
          page_key: "topics/null-hit.md",
          score: 0.5,
          snippet: null as unknown as string,
          title: null as unknown as string,
        },
      ],
    });

    expect(merged.totalMatches).toBe(1);
    expect(merged.flatItems[0]).toMatchObject({
      collection: "",
      href: "/t/tenant/documents/doc-null-hit",
      key: "topics/null-hit",
      matchSource: "lexical",
      snippet: "",
      title: "topics/null-hit.md",
    });
  });
});
