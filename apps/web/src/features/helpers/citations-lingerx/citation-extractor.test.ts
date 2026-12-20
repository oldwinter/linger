import { describe, expect, it } from "vitest";

import type { TeamHubMessage } from "@/features/teamhub/teamhub-types";

import {
  extractMessageCitations,
  formatSanitizedUrlDisplay,
  MAX_CITATIONS,
} from "./citation-extractor";

const PAGE = new URL("https://app.linger.example/t/demo/rooms/r1");

function makeMessage(overrides: Partial<TeamHubMessage> = {}): TeamHubMessage {
  return {
    attachments: [],
    author: {
      display_name: "Helper",
      id: "actor_agent",
      kind: "agent",
      tenant_id: "tenant_1",
    },
    created_at: "2026-12-20T10:00:00Z",
    id: "msg_1",
    message_kind: "conversation",
    raw_message: "",
    room_id: "room_1",
    segments: [],
    tenant_id: "tenant_1",
    ...overrides,
  };
}

describe("citation-extractor", () => {
  it("extracts inline document segments, excludes cards/files/attachments, and attaches contextual excerpt", () => {
    const message = makeMessage({
      raw_message:
        "According to @Q2 Launch Plan, the rollout starts Monday. Other details are unchanged.",
      segments: [
        {
          content: "@Q2 Launch Plan",
          document_id: "doc_q2",
          presentation: "inline",
          type: "document",
        },
        {
          content: "@Q2 Launch Plan",
          document_id: "doc_q2",
          type: "document",
        },
        {
          content: "Architecture.md",
          document_id: "doc_card",
          presentation: "card",
          type: "document",
        },
        {
          content: "notes.txt",
          document_id: "doc_file",
          document_version_id: "ver_1",
          filename: "notes.txt",
          type: "file",
        },
      ],
    });

    expect(extractMessageCitations(message, { page: PAGE })).toEqual([
      {
        documentId: "doc_q2",
        excerpt: "According to @Q2 Launch Plan, the rollout starts Monday.",
        id: "doc:doc_q2",
        kind: "document",
        title: "Q2 Launch Plan",
      },
    ]);
  });

  it("extracts mixed Room documents, Markdown links with balanced parens, and bare URLs with trailing punctuation trimmed", () => {
    const message = makeMessage({
      raw_message: [
        'Based on @Design Spec, check [React Memo](https://www.react.dev/reference/react/useMemo "React docs") for caching.',
        "Also see [Memoization](https://en.wikipedia.org/wiki/Memoization_(computing)) and (bare https://vite.dev/guide/migration.).",
        "Fullwidth punctuation test: see https://tailwindcss.com/docs/upgrade-guide\u3002",
      ].join("\n"),
      segments: [
        {
          content: "@Design Spec",
          document_id: "doc_spec",
          presentation: "inline",
          type: "document",
        },
      ],
    });

    const citations = extractMessageCitations(message, { page: PAGE });
    expect(citations).toHaveLength(5);

    expect(citations[0]).toMatchObject({
      documentId: "doc_spec",
      id: "doc:doc_spec",
      kind: "document",
      title: "Design Spec",
    });

    expect(citations[1]).toMatchObject({
      host: "react.dev",
      kind: "web",
      title: "React Memo",
      url: "https://www.react.dev/reference/react/useMemo",
    });
    expect(citations[1]?.excerpt).toContain("React Memo");
    expect(citations[1]?.excerpt).not.toContain("https://");

    expect(citations[2]).toMatchObject({
      host: "en.wikipedia.org",
      kind: "web",
      title: "Memoization",
      url: "https://en.wikipedia.org/wiki/Memoization_(computing)",
    });

    expect(citations[3]).toMatchObject({
      host: "vite.dev",
      kind: "web",
      title: "vite.dev/guide/migration",
      url: "https://vite.dev/guide/migration",
    });

    expect(citations[4]).toMatchObject({
      host: "tailwindcss.com",
      kind: "web",
      title: "tailwindcss.com/docs/upgrade-guide",
      url: "https://tailwindcss.com/docs/upgrade-guide",
    });
  });

  it("trims fullwidth and ASCII trailing punctuation on bare URLs accurately", () => {
    const message = makeMessage({
      raw_message:
        "Guide at https://tailwindcss.com/docs/upgrade-guide\u3002Next reference at https://web.dev/articles/focus!)\uff09",
    });

    const citations = extractMessageCitations(message, { page: PAGE });
    expect(citations.map((c) => c.url)).toEqual([
      "https://tailwindcss.com/docs/upgrade-guide",
      "https://web.dev/articles/focus",
    ]);
  });

  it("deduplicates web URLs by normalized URL without hash or trailing slash", () => {
    const message = makeMessage({
      raw_message: [
        "First [Vite Guide](https://vite.dev/guide/#overview).",
        "Duplicate slash https://vite.dev/guide/ and hash https://vite.dev/guide#build.",
      ].join(" "),
    });

    const citations = extractMessageCitations(message, { page: PAGE });
    expect(citations).toHaveLength(1);
    expect(citations[0]).toMatchObject({
      host: "vite.dev",
      kind: "web",
      title: "Vite Guide",
    });
  });

  it("ignores URLs inside fenced code blocks, inline code spans, images, and vault markers", () => {
    const message = makeMessage({
      raw_message: [
        "Inline code `https://inline.example.com/ignored` and double ``https://double.example.com/ignored``.",
        "Vault marker [vault:lvlt_obsidian_01|Notes/https://vault.example.com|L1-L4] stays handled by LocalVaultCitationsCard.",
        "Image ![diagram](https://images.example.com/chart.png) is ignored.",
        "```ts",
        'const url = "https://fenced-backtick.example.com/ignored";',
        "```",
        "~~~bash",
        "curl https://fenced-tilde.example.com/ignored",
        "~~~",
        "Real source: [MDN](https://developer.mozilla.org/en-US/docs/Web/API/Clipboard).",
      ].join("\n"),
    });

    const citations = extractMessageCitations(message, { page: PAGE });
    expect(citations).toHaveLength(1);
    expect(citations[0]).toMatchObject({
      host: "developer.mozilla.org",
      kind: "web",
      title: "MDN",
      url: "https://developer.mozilla.org/en-US/docs/Web/API/Clipboard",
    });
  });

  it("blocks dangerous schemes, embedded credentials, same-origin links, and control chars", () => {
    const message = makeMessage({
      raw_message: [
        "[XSS](javascript:alert(1))",
        "[Local](file:///etc/passwd)",
        "[Data](data:text/html;base64,SGk=)",
        "[Creds](https://alice:secret@private.example.com/doc)",
        "[SameOrigin](https://app.linger.example/t/demo/settings)",
        "Valid: [Spec](https://www.w3.org/WAI/ARIA/apg/).",
      ].join(" "),
    });

    const citations = extractMessageCitations(message, { page: PAGE });
    expect(citations).toHaveLength(1);
    expect(citations[0]?.url).toBe("https://www.w3.org/WAI/ARIA/apg/");
  });

  it("truncates long excerpts to at most 120 characters and caps total citations at MAX_CITATIONS", () => {
    const longSentence =
      "This is a deliberately very long contextual explanation sentence describing how the architecture review covers multiple subsystems and edge cases before referencing [Spec Doc](https://docs.example.org/spec) in production deployments across regions.";
    const manyLinks = Array.from(
      { length: 18 },
      (_, idx) =>
        `[Source ${idx + 1}](https://source-${idx + 1}.example.org/page)`,
    ).join(" ");

    const message = makeMessage({
      raw_message: `${longSentence}\n${manyLinks}`,
    });

    const citations = extractMessageCitations(message, { page: PAGE });
    expect(citations).toHaveLength(MAX_CITATIONS);
    expect(citations[0]?.excerpt).toBeDefined();
    expect(citations[0]!.excerpt!.length).toBeLessThanOrEqual(120);
    expect(citations[0]!.excerpt!.endsWith("…")).toBe(true);
  });

  it("formats sanitized host and path for expert display without scheme or trailing slash", () => {
    expect(
      formatSanitizedUrlDisplay(
        "https://www.react.dev/reference/react/useMemo/",
      ),
    ).toBe("react.dev/reference/react/useMemo");
    expect(formatSanitizedUrlDisplay("https://example.org/")).toBe(
      "example.org",
    );
  });

  it("handles long unclosed Markdown links in linear time without ReDoS backtracking", () => {
    const unclosedWithValid = `[label](${"a".repeat(5000)} (note) see [Valid](https://example.org/fast)`;
    const pureUnclosed = `[label](${"a".repeat(5000)} https://example.org/bare`;

    const start = performance.now();
    const first = extractMessageCitations(
      makeMessage({ raw_message: unclosedWithValid }),
      { page: PAGE },
    );
    const second = extractMessageCitations(
      makeMessage({ raw_message: pureUnclosed }),
      { page: PAGE },
    );
    const elapsedMs = performance.now() - start;

    expect(elapsedMs).toBeLessThan(50);
    expect(first).toHaveLength(1);
    expect(first[0]?.url).toBe("https://example.org/fast");
    expect(second).toHaveLength(1);
    expect(second[0]?.url).toBe("https://example.org/bare");
  });

  it("masks fenced code blocks, inline code, and vault markers accurately after multi-emoji non-BMP prefixes", () => {
    const emojiPrefix = "\u{1F680}\u{1F525}\u{2728}\u{1F389}\u{1F680}";
    const message = makeMessage({
      raw_message: [
        `${emojiPrefix} Summary with inline code \`https://inline-after-emoji.example.com/ignored\`.`,
        "```bash",
        "curl https://fenced-after-emoji.example.com/ignored",
        "```",
        `${emojiPrefix} Notes [vault:lvlt_obsidian_01|Docs/Plan.md|L1-L8] and real source [Guide](https://docs.example.org/after-emoji).`,
      ].join("\n"),
    });

    const citations = extractMessageCitations(message, { page: PAGE });
    expect(citations).toHaveLength(1);
    expect(citations[0]).toMatchObject({
      host: "docs.example.org",
      kind: "web",
      title: "Guide",
      url: "https://docs.example.org/after-emoji",
    });
    expect(citations[0]?.excerpt).toContain("real source Guide");
    expect(citations[0]?.excerpt).not.toContain("lvlt_obsidian_01");
  });

  it("never splits UTF-16 surrogate pairs when truncating long excerpts", () => {
    const prefix = "A".repeat(118);
    const rocket = "\u{1F680}";
    const message = makeMessage({
      raw_message: `${prefix}${rocket} trailing details about [Launch](https://launch.example.org/guide).`,
    });

    const citations = extractMessageCitations(message, { page: PAGE });
    expect(citations).toHaveLength(1);
    const excerpt = citations[0]?.excerpt ?? "";
    expect(excerpt.length).toBeLessThanOrEqual(120);
    expect(excerpt.endsWith("\u2026")).toBe(true);
    const beforeEllipsis = excerpt.charCodeAt(excerpt.length - 2);
    expect(beforeEllipsis >= 0xd800 && beforeEllipsis <= 0xdbff).toBe(false);
  });
});
