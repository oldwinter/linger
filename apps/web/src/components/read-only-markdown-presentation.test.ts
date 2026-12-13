import { describe, expect, it } from "vitest";

import {
  extractReadOnlyKnowledgeMetadata,
  isKnowledgeChangeLogHeading,
  isSafeProvenanceHref,
  MAX_READ_ONLY_LINT_WARNINGS,
  parseProvenanceLineAnchor,
  prepareReadOnlyMarkdown,
  resolveProvenanceTargetHref,
  stripKnowledgeCitations,
} from "./read-only-markdown-presentation";

describe("prepareReadOnlyMarkdown", () => {
  it("hides Room source links in report prose and source-only lists without changing ordinary links", () => {
    const markdown = [
      "## Daily Work",
      "- The plan is ready.[Chat](teamhub://rooms/room_1/messages)[Team](teamhub://rooms/room_2/messages)",
      "- See [the project](../projects/plan.md).",
      "",
      "## Source Sessions",
      "- [Chat](teamhub://rooms/room_1/messages)",
      "- [Task](teamhub://rooms/room_2/messages/message_1)",
      "",
      "## Next",
      "Continue.",
    ].join("\n");
    expect(prepareReadOnlyMarkdown(markdown, "knowledge")).toBe(
      "## Daily Work\n- The plan is ready.\n- See [the project](../projects/plan.md).\n\n## Next\nContinue.",
    );
    expect(prepareReadOnlyMarkdown(markdown)).toBe(markdown);
  });
  it("hides the Sources section including its nested file list", () => {
    const markdown = [
      "# Project",
      "",
      "Keep the summary.",
      "",
      "## Sources",
      "",
      "- [Internal transcript](../sources/session.md)",
      "",
      "### Source details",
      "",
      "Private source path.",
      "",
      "### Internal files",
      "",
      "Another private source path.",
      "",
      "## Next steps",
      "",
      "Keep the action.",
    ].join("\n");
    expect(prepareReadOnlyMarkdown(markdown, "knowledge", "Project")).toBe(
      "Keep the summary.\n\n## Next steps\n\nKeep the action.",
    );
    expect(prepareReadOnlyMarkdown(markdown)).toBe(markdown);
  });

  it.each(["Source Links", "Source", "sources", "**Sources:**"])(
    "keeps a %j section, which the generator never writes as the source marker",
    (heading) => {
      const markdown = `## ${heading}\n\n- [Plan](plan.md)`;
      expect(prepareReadOnlyMarkdown(markdown, "knowledge")).toBe(markdown);
    },
  );

  it.each(["```", "~~~~"])(
    "preserves source headings in %s code fences",
    (fence) => {
      const markdown = [
        `${fence}md`,
        "## Sources",
        "generated: example",
        "sample.md",
        fence,
        "",
        "## Source code",
        "",
        "Sources of uncertainty remain.",
        "",
        "## Evidence Notes",
        "",
        "A supported business fact.",
      ].join("\n");
      expect(prepareReadOnlyMarkdown(markdown, "knowledge")).toBe(markdown);
    },
  );

  it("does not let code headings end a hidden source section", () => {
    const markdown = [
      "## Sources",
      "",
      "```md",
      "# Example",
      "```",
      "",
      "- hidden-source.md",
      "",
      "## Actions",
      "",
      "Visible action.",
    ].join("\n");
    expect(prepareReadOnlyMarkdown(markdown, "knowledge")).toBe(
      "## Actions\n\nVisible action.",
    );
  });

  it("keeps one list item per related page", () => {
    const markdown = [
      "## Related",
      "",
      "- [Realtime Voice Interaction](realtime-voice-interaction.md): Live and Recording concerns.",
      "- [Kickoff](../sessions/2026-10-21/capture_session_cd34.md): meeting stays.",
      "- [Realtime Voice Interaction](realtime-voice-interaction.md#scope): context capture.",
      "- [Beer Selection](beer-selection.md): a separate concept.",
      "  - [Realtime Voice Interaction](realtime-voice-interaction.md): nested detail stays.",
      "",
      "## Notes",
      "",
    ].join("\n");
    expect(prepareReadOnlyMarkdown(markdown, "knowledge")).toBe(
      [
        "## Related",
        "",
        "- [Realtime Voice Interaction](realtime-voice-interaction.md): Live and Recording concerns.",
        "- [Kickoff](../sessions/2026-10-21/capture_session_cd34.md): meeting stays.",
        "- [Beer Selection](beer-selection.md): a separate concept.",
        "  - [Realtime Voice Interaction](realtime-voice-interaction.md): nested detail stays.",
        "",
        "## Notes",
      ].join("\n"),
    );
  });

  it("hides source citations in knowledge previews while retaining code", () => {
    const markdown = [
      "---",
      JSON.stringify({
        type: "Session",
        sources: [
          {
            id: "R1",
            resource: "teamhub://rooms/room_launch/messages/message_a",
          },
          {
            id: "R2",
            resource: "teamhub://documents/document_t/versions/version_t",
          },
        ],
      }),
      "---",
      "",
      "## Meeting Summary",
      "",
      "We ship Friday [R1]. The transcript agrees [R2].",
      "",
      "- Decision: ship",
      "  - Evidence: [R1]",
      "",
      "```",
      "literal [R1]",
      "```",
    ].join("\n");
    const prepared = prepareReadOnlyMarkdown(markdown, "knowledge");

    expect(prepared).toContain("We ship Friday. The transcript agrees.");
    expect(prepared).not.toContain("Evidence: [R1]");
    expect(prepared).toContain("literal [R1]");
    expect(prepared).not.toContain("teamhub://");
  });

  it("keeps the original Markdown for the default presentation", () => {
    const markdown = "---\ntitle: Internal\n---\n# Body";

    expect(prepareReadOnlyMarkdown(markdown)).toBe(markdown);
  });

  it("hides selected internal sections and their children from knowledge previews", () => {
    const markdown = [
      "# Meeting summary",
      "",
      "Keep the summary.",
      "",
      "## CRM Evidence Cache",
      "",
      "Internal CRM explanation.",
      "",
      "### Client Candidates",
      "",
      "None observed.",
      "",
      "## Workflow Evidence Cache",
      "",
      "Internal workflow explanation.",
      "",
      "## Runtime Evidence",
      "",
      "- No runtime evidence in bundle.",
      "",
      "## Subject Relation Note",
      "",
      "Internal authorization explanation.",
      "",
      "## Decisions",
      "",
      "Keep this decision.",
    ].join("\n");

    expect(
      prepareReadOnlyMarkdown(markdown, "knowledge", undefined, [
        "CRM Evidence Cache",
        "Workflow Evidence Cache",
        "Runtime Evidence",
        "Subject Relation Note",
      ]),
    ).toBe(
      "# Meeting summary\n\nKeep the summary.\n\n## Decisions\n\nKeep this decision.",
    );
    expect(prepareReadOnlyMarkdown(markdown)).toBe(markdown);
  });

  it("removes frontmatter, generated metadata, and Sources for knowledge views", () => {
    const markdown = [
      "---",
      "type: Person Context",
      "title: Casey Example",
      "graph:",
      "  id: casey-example",
      "---",
      "",
      "# generated: { by: openwiki, at: 2026-09-15 }",
      "",
      "# Casey Example",
      "",
      "Human-readable details.",
      "",
      "## Sources",
      "",
      "- internal.md",
      "",
      "## Preferences",
      "",
      "Compact status reports.",
    ].join("\n");

    expect(prepareReadOnlyMarkdown(markdown, "knowledge")).toBe(
      [
        "# Casey Example",
        "",
        "Human-readable details.",
        "",
        "## Preferences",
        "",
        "Compact status reports.",
      ].join("\n"),
    );
  });

  it("removes a duplicated document title and restores inline links", () => {
    const markdown = [
      "# Project Memory: Hardware Prototype Development",
      "",
      "- `[Prototype validation](#direction-prototype-validation)`: Validate the prototype.",
    ].join("\n");

    expect(
      prepareReadOnlyMarkdown(
        markdown,
        "knowledge",
        "Project Memory: Hardware Prototype Development",
      ),
    ).toBe(
      "- [Prototype validation](#direction-prototype-validation): Validate the prototype.",
    );
  });

  it.each([
    "# A different title\n\nBody.",
    "## Project\n\nBody.",
    "Introduction.\n\n# Project\n\nBody.",
    "```md\n# Project\n```",
  ])(
    "preserves headings that are not a duplicate leading title: %s",
    (markdown) => {
      expect(prepareReadOnlyMarkdown(markdown, "knowledge", "Project")).toBe(
        markdown,
      );
    },
  );

  it("only removes the leading repeated title after metadata", () => {
    const markdown =
      "---\ntitle: Project\n---\n\n# PROJECT\n\nBody.\n\n## Project\n\nMore.";
    expect(prepareReadOnlyMarkdown(markdown, "knowledge", "Project")).toBe(
      "Body.\n\n## Project\n\nMore.",
    );
  });

  it.each(["```", "~~~~"])(
    "leaves real code and %s fenced examples intact",
    (fence) => {
      const markdown = [
        `${fence}md`,
        "- `[Example](#example)`: documentation example",
        fence,
        "",
        "Use `[Example](#example)` or `pnpm dev`.",
        "",
        "- `[External](https://example.test)`: a code sample",
      ].join("\n");
      expect(prepareReadOnlyMarkdown(markdown, "knowledge", "Example")).toBe(
        markdown,
      );
    },
  );
});

describe("OpenWiki human-readable evidence", () => {
  it("hides citation-only evidence lines and labels, not evidence prose or code", () => {
    const markdown = [
      "---",
      'okf_version: "0.2"',
      "---",
      "",
      "# Meeting",
      "",
      "Readable summary.",
      "",
      "Evidence: [R1]",
      "",
      "- Decision: Ship the beta.",
      "  - Evidence: [R2], [R3]",
      "",
      "Evidence: [R1] confirms this decision.",
      "",
      "```md",
      "Evidence: [R4]",
      "```",
      "",
      "`Evidence: [R5]`",
    ].join("\n");
    expect(prepareReadOnlyMarkdown(markdown, "knowledge", "Meeting")).toBe(
      "Readable summary.\n\n- Decision: Ship the beta.\n\nEvidence: confirms this decision.\n\n```md\nEvidence: [R4]\n```\n\n`Evidence: [R5]`",
    );
    expect(prepareReadOnlyMarkdown(markdown)).toBe(markdown);
  });
});

describe("Wiki citation labels", () => {
  it.each([
    ["Casey leads hardware [R1].", "Casey leads hardware."],
    ["Casey leads hardware [R1, R2] today.", "Casey leads hardware today."],
    ["Casey leads hardware [R1][R3].", "Casey leads hardware."],
    ["Casey leads [R1], [R2]; then ships.", "Casey leads; then ships."],
    ["Range [R1-R3] covered.", "Range covered."],
    ["Casey leads (R2).", "Casey leads."],
    ["ハードのしさくをたんとう[R1]。", "ハードのしさくをたんとう。"],
    [
      "ハードのしさくをたんとう（R1、R2），フォローする。",
      "ハードのしさくをたんとう，フォローする。",
    ],
    [
      "ハードのしさくをたんとう [R1]，フォローする。",
      "ハードのしさくをたんとう，フォローする。",
    ],
    ["Decided to ship. Evidence: [R1].", "Decided to ship."],
    ["Decided. Evidence: [R2], [R3]. Next step.", "Decided. Next step."],
    ["けつろんはせいりつ。[R1]、[R2]", "けつろんはせいりつ。"],
    ["[R1] Leading label.", "Leading label."],
    ["Escaped \\[R4\\] label.", "Escaped label."],
    // Memory file references from Daily and Weekly reports.
    [
      "みつもりはみてい。[2026-08-25 ハードウェアのぎろん](agent_4b82b28dc268374361479ba8e9c35b2a/evidence/2026-08-25/sessions/room_2116.md)",
      "みつもりはみてい。",
    ],
    [
      "Still open. [memory://timeline/daily/2026-09-09.md; memory://timeline/daily/2026-08-31.md]",
      "Still open.",
    ],
    [
      "Shipped the beta [Daily 2026-10-13](memory://timeline/daily/2026-10-13.md), [Daily 2026-10-20](memory://timeline/daily/2026-10-20.md).",
      "Shipped the beta.",
    ],
  ])("strips %j", (text, expected) => {
    expect(stripKnowledgeCitations(text)).toBe(expected);
  });

  it.each([
    "Model R1 ships.",
    "See [R1](https://example.com/r1).",
    "Footnote [R1]: defined elsewhere.",
    "Room [Q1] stays.",
    "Read [the plan](../projects/plan.md) first.",
    "See [Daily 2026-10-13](https://example.com/daily).",
    "[Daily source](memory://timeline/daily/2026-10-13.md)",
  ])("keeps %j", (text) => {
    expect(stripKnowledgeCitations(text)).toBe(text);
  });

  it("strips list and prose labels but keeps code", () => {
    const markdown = [
      "- 2026-10-01: Added owner [R1].",
      "1. Shipped `[R2]` marker [R3].",
      "",
      "```md",
      "Keep [R4]",
      "```",
    ].join("\n");
    expect(prepareReadOnlyMarkdown(markdown, "knowledge")).toBe(
      [
        "- 2026-10-01: Added owner.",
        "1. Shipped `[R2]` marker.",
        "",
        "```md",
        "Keep [R4]",
        "```",
      ].join("\n"),
    );
    expect(prepareReadOnlyMarkdown(markdown)).toBe(markdown);
  });
});

describe("Wiki Change Log heading", () => {
  it.each(["Change Log", " Change Log "])("recognizes %j", (title) =>
    expect(isKnowledgeChangeLogHeading(title)).toBe(true),
  );
  it.each([
    "Changelog",
    "change log",
    "**Change Log:**",
    "Journal des modifications",
    "Change Logs of others",
    "Recent changes",
  ])("ignores %j", (title) =>
    expect(isKnowledgeChangeLogHeading(title)).toBe(false),
  );

  it("strips Change Log and empty entity sections in knowledge previews while keeping Pattern", () => {
    const markdown = [
      "# Linger Voice",
      "",
      "## Project Summary",
      "",
      "Voice collaboration.",
      "",
      "## Closed Items",
      "",
      "None observed.",
      "",
      "## Pattern",
      "",
      "None observed.",
      "",
      "## Change Log",
      "",
      "- 2026-12-10 Created.",
    ].join("\n");

    expect(prepareReadOnlyMarkdown(markdown, "knowledge")).toBe(
      [
        "# Linger Voice",
        "",
        "## Project Summary",
        "",
        "Voice collaboration.",
        "",
        "## Pattern",
        "",
        "None observed.",
      ].join("\n"),
    );
    expect(prepareReadOnlyMarkdown(markdown)).toBe(markdown);
  });

  it("does not strip H1 page titles named Change Log or Overview", () => {
    const markdown = [
      "# Change Log",
      "",
      "## Overview",
      "",
      "Tracked release history.",
      "",
      "## Change Log",
      "",
      "- 2026-12-10 Internal write log.",
    ].join("\n");
    expect(prepareReadOnlyMarkdown(markdown, "knowledge")).toBe(
      ["# Change Log", "", "## Overview", "", "Tracked release history."].join(
        "\n",
      ),
    );
  });

  it("orders appended Open Items and Closed Items newest-first without reversing already descending sections", () => {
    const appended = [
      "## Open Items",
      "",
      "- 2026-11-01: Older item.",
      "- 2026-12-08: Newer item.",
      "",
      "## Closed Items",
      "",
      "- 2026-12-10: Already newest first.",
      "- 2026-11-05: Already older second.",
    ].join("\n");

    expect(prepareReadOnlyMarkdown(appended, "knowledge")).toBe(
      [
        "## Open Items",
        "",
        "- 2026-12-08: Newer item.",
        "- 2026-11-01: Older item.",
        "",
        "## Closed Items",
        "",
        "- 2026-12-10: Already newest first.",
        "- 2026-11-05: Already older second.",
      ].join("\n"),
    );
  });
});

describe("Meeting note Main Topics", () => {
  it("drops topic time ranges only from Main Topics headings", () => {
    const markdown = [
      "## Meeting Summary",
      "",
      "### Launch [00:01:00 - 00:02:00]",
      "",
      "## Main Topics",
      "",
      "### リリースけいかく [00:01:12 - 00:05:30]",
      "",
      "Discussed at [00:02:00 - 00:03:00].",
      "",
      "#### よさん （00:03 – 00:04）",
      "",
      "### Review [00:06 to 00:07]",
      "",
      "### Hiring [じかんみてい]",
      "",
      "```md",
      "### Code [00:01:00 - 00:02:00]",
      "```",
      "",
      "## Action Items",
      "",
      "### Follow up [00:09:00 - 00:10:00]",
    ].join("\n");
    expect(prepareReadOnlyMarkdown(markdown, "knowledge")).toBe(
      [
        "## Meeting Summary",
        "",
        "### Launch [00:01:00 - 00:02:00]",
        "",
        "## Main Topics",
        "",
        "### リリースけいかく",
        "",
        "Discussed at [00:02:00 - 00:03:00].",
        "",
        "#### よさん",
        "",
        "### Review [00:06 to 00:07]",
        "",
        "### Hiring [じかんみてい]",
        "",
        "```md",
        "### Code [00:01:00 - 00:02:00]",
        "```",
        "",
        "## Action Items",
        "",
        "### Follow up [00:09:00 - 00:10:00]",
      ].join("\n"),
    );
    expect(prepareReadOnlyMarkdown(markdown)).toBe(markdown);
  });
});

describe("extractReadOnlyKnowledgeMetadata and provenance chips", () => {
  it("extracts sources, pageResource, and defensively capped <= 2 lintWarnings from YAML frontmatter", () => {
    const markdown = [
      "---",
      'type: "Project"',
      'title: "Alpha"',
      'resource: "projects/alpha.md"',
      "sources:",
      "  - id: R1",
      '    href: "architecture-lessons.md:L18-27"',
      '    label: "Architecture Lessons"',
      "  - id: R2",
      '    href: "/t/tenant_1/rooms/room_1/chat?message=msg_42"',
      '    label: "Launch Chat"',
      "  - id: R3",
      '    href: "javascript:alert(1)"',
      '    label: "Blocked XSS"',
      "lint_warnings:",
      "  - id: lint_medium_1",
      '    claim: "Medium mismatch"',
      '    concern: "Minor wording conflict"',
      '    source_ref: "projects/alpha.md:L10"',
      "    severity: medium",
      '    checked_by: "llama-3.3-8b (heterogeneous)"',
      "  - id: lint_high_1",
      '    claim: "Ships May 1 vs July 9"',
      '    concern: "Two conflicting launch dates"',
      '    source_ref: "projects/alpha.md:L18-27"',
      "    source_line: 18",
      "    severity: high",
      '    checked_by: "llama-3.3-8b (heterogeneous)"',
      "  - id: lint_high_2",
      '    claim: "Budget discrepancy"',
      '    concern: "Summary and table disagree"',
      '    source_ref: "R1"',
      "    severity: high",
      '    checked_by: "llama-3.3-8b (heterogeneous)"',
      "  - id: lint_xss",
      '    claim: "Malicious ref"',
      '    concern: "Should be dropped"',
      '    source_ref: "javascript:alert(1)"',
      "    severity: high",
      '    checked_by: "llama-3.3-8b"',
      "---",
      "",
      "# Alpha",
      "",
      "Decision recorded [R1, R2]. See ^[architecture-lessons.md:L18-27].",
    ].join("\n");

    const meta = extractReadOnlyKnowledgeMetadata(markdown);
    expect(meta.pageResource).toBe("projects/alpha.md");
    expect(meta.sources).toEqual({
      R1: {
        id: "R1",
        label: "Architecture Lessons",
        href: "architecture-lessons.md#L18-27",
        line: 18,
        endLine: 27,
      },
      R2: {
        id: "R2",
        label: "Launch Chat",
        href: "/t/tenant_1/rooms/room_1/chat?message=msg_42",
      },
    });
    expect(meta.sources.R3).toBeUndefined();
    expect(meta.lintWarnings).toHaveLength(MAX_READ_ONLY_LINT_WARNINGS);
    expect(meta.lintWarnings.map((item) => item.id)).toEqual([
      "lint_high_1",
      "lint_high_2",
    ]);
    expect(meta.lintWarnings[0]).toMatchObject({
      sourceRef: "projects/alpha.md:L18-27",
      sourceLine: 18,
      sourceEndLine: 27,
      severity: "high",
      checkedBy: "llama-3.3-8b (heterogeneous)",
    });
  });

  it("extracts nested YAML source maps, JSON frontmatter, and ## Sources section entries", () => {
    const nestedYaml = [
      "---",
      "sources:",
      "  R1:",
      "    href: architecture-lessons.md:L5",
      "    label: Architecture",
      "---",
      "",
      "Body text [R1] and [R2].",
      "",
      "## Sources",
      "",
      "- [R2] [Design Doc](projects/design.md#L12-16)",
      "- [R3] [Unsafe](data:text/html;base64,PHNjcmlwdD4=)",
    ].join("\n");

    const nestedMeta = extractReadOnlyKnowledgeMetadata(nestedYaml);
    expect(nestedMeta.sources.R1).toEqual({
      id: "R1",
      label: "Architecture",
      href: "architecture-lessons.md#L5",
      line: 5,
    });
    expect(nestedMeta.sources.R2).toEqual({
      id: "R2",
      label: "Design Doc",
      href: "projects/design.md#L12-16",
      line: 12,
      endLine: 16,
    });
    expect(nestedMeta.sources.R3).toBeUndefined();

    const jsonFm = [
      "---",
      JSON.stringify(
        {
          type: "Project",
          resource: "projects/alpha.md",
          lint_warnings: [
            {
              id: "lint_json_1",
              claim: "Claim in JSON frontmatter",
              concern: "Conflicting date",
              source_ref: "projects/alpha.md:L4",
              severity: "high",
              checked_by: "gemma-3 (heterogeneous)",
            },
          ],
        },
        null,
        2,
      ),
      "---",
      "",
      "Body.",
    ].join("\n");

    const jsonMeta = extractReadOnlyKnowledgeMetadata(jsonFm);
    expect(jsonMeta.pageResource).toBe("projects/alpha.md");
    expect(jsonMeta.lintWarnings).toHaveLength(1);
    expect(jsonMeta.lintWarnings[0]?.id).toBe("lint_json_1");
  });

  it("fails safely without crashing on malformed frontmatter", () => {
    const broken = "---\n{ not valid json\n---\n# Broken\n";
    expect(extractReadOnlyKnowledgeMetadata(broken)).toEqual({
      sources: {},
      lintWarnings: [],
    });
  });

  it("converts resolvable [R1] and ^[page:L18-27] provenance anchors when provenanceChips is enabled and strips unsafe schemes", () => {
    const markdown = [
      "---",
      "sources:",
      "  R1: architecture-lessons.md:L18-27",
      "  R2: /t/t1/rooms/r1/chat?message=m9",
      "---",
      "",
      "Local routing [R1, R2] is preferred ^[projects/beta.md:L4-9] and same-page ^[#L12].",
      "Malicious ^[javascript:alert(1)] ^[data:text/html,hi] ^[../../etc/passwd] and unmapped [R9] stay safe.",
      "",
      "```md",
      "Keep [R1] and ^[projects/beta.md:L4-9] literal in code",
      "```",
    ].join("\n");

    const withChips = prepareReadOnlyMarkdown(
      markdown,
      "knowledge",
      undefined,
      [],
      { provenanceChips: true },
    );

    expect(withChips).toContain(
      "Local routing [R1](architecture-lessons.md#L18-27) [R2](/t/t1/rooms/r1/chat?message=m9) is preferred [projects/beta.md:L4-9](projects/beta.md#L4-9) and same-page [L12](#L12).",
    );
    expect(withChips).not.toContain("javascript:");
    expect(withChips).not.toContain("data:");
    expect(withChips).not.toContain("../../etc/passwd");
    expect(withChips).not.toContain("[R9]");
    expect(withChips).toContain(
      "Keep [R1] and ^[projects/beta.md:L4-9] literal in code",
    );

    // Default knowledge mode without provenanceChips keeps legacy stripping behavior.
    const legacy = prepareReadOnlyMarkdown(markdown, "knowledge");
    expect(legacy).not.toContain("[R1](");
  });

  it("validates provenance hrefs and line anchors strictly", () => {
    expect(parseProvenanceLineAnchor("#L18-27")).toEqual({
      startLine: 18,
      endLine: 27,
    });
    expect(parseProvenanceLineAnchor("projects/alpha.md:L5")).toEqual({
      startLine: 5,
    });
    expect(parseProvenanceLineAnchor("#L27-18")).toBeNull();
    expect(parseProvenanceLineAnchor("#L0")).toBeNull();

    expect(isSafeProvenanceHref("architecture-lessons.md#L18-27")).toBe(true);
    expect(isSafeProvenanceHref("#L18")).toBe(true);
    expect(isSafeProvenanceHref("/t/t1/rooms/r1/chat?message=m1")).toBe(true);
    expect(isSafeProvenanceHref("javascript:alert(1)")).toBe(false);
    expect(isSafeProvenanceHref("data:text/html,<svg>")).toBe(false);
    expect(isSafeProvenanceHref("file:///etc/passwd")).toBe(false);
    expect(isSafeProvenanceHref("../../etc/passwd")).toBe(false);
    expect(isSafeProvenanceHref("https://evil.example.test")).toBe(false);

    expect(
      resolveProvenanceTargetHref(
        "R1:L30-35",
        {
          R1: {
            id: "R1",
            label: "Lessons",
            href: "architecture-lessons.md",
          },
        },
        undefined,
      ),
    ).toBe("architecture-lessons.md#L30-35");
  });

  it("guards lightweight YAML and JSON frontmatter parsing against prototype pollution", () => {
    const yamlAttack = [
      "---",
      "__proto__:",
      "  polluted: true",
      "constructor:",
      "  prototype:",
      "    polluted: true",
      "sources:",
      "  __proto__:",
      "    polluted: true",
      "  R1:",
      "    __proto__: polluted",
      "    href: topics/architecture.md:L18-27",
      "    label: Architecture",
      "lint_warnings:",
      "  - __proto__: polluted",
      "    constructor: bad",
      "    prototype: bad",
      "    id: lint_safe",
      '    claim: "Valid claim"',
      '    concern: "Valid concern"',
      '    source_ref: "#L18-27"',
      "    severity: high",
      '    checked_by: "llama-3.3-8b (heterogeneous)"',
      "---",
      "",
      "# Safe",
    ].join("\n");

    const meta = extractReadOnlyKnowledgeMetadata(yamlAttack);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(
      Object.prototype.hasOwnProperty.call(Object.prototype, "polluted"),
    ).toBe(false);
    expect(meta.sources.R1?.href).toBe("topics/architecture.md#L18-27");
    expect(meta.lintWarnings).toHaveLength(1);
    expect(meta.lintWarnings[0]).toMatchObject({
      id: "lint_safe",
      sourceRef: "#L18-27",
      sourceLine: 18,
      sourceEndLine: 27,
    });

    const jsonAttack = [
      "---",
      '{"__proto__":{"pollutedJson":true},"lint_warnings":[{"__proto__":{"pollutedJson":true},"id":"j1","claim":"C","concern":"D","source_ref":"#L2","severity":"medium","checked_by":"qwen"}]}',
      "---",
      "",
      "# Safe JSON",
    ].join("\n");
    const jsonMeta = extractReadOnlyKnowledgeMetadata(jsonAttack);
    expect(({} as Record<string, unknown>).pollutedJson).toBeUndefined();
    expect(jsonMeta.lintWarnings).toHaveLength(1);
    expect(jsonMeta.lintWarnings[0]?.sourceRef).toBe("#L2");
  });

  it("parses Obsidian-style 0-indent YAML lists for lint_warnings and sources", () => {
    const obsidianYaml = [
      "---",
      'type: "Project"',
      "sources:",
      "- id: R1",
      '  href: "topics/architecture.md:L4-9"',
      '  label: "Architecture"',
      "lint_warnings:",
      "- id: lint_zero_1",
      '  claim: "Ships May 1 vs July 9"',
      '  concern: "Two conflicting dates"',
      '  source_ref: "#L4-9"',
      "  severity: high",
      '  checked_by: "llama-3.3-8b (heterogeneous)"',
      "- id: lint_zero_2",
      '  claim: "Owner mismatch"',
      '  concern: "Alice vs Bob"',
      '  source_ref: "R1"',
      "  severity: medium",
      '  checked_by: "qwen3-14b (single-model fallback)"',
      'resource: "projects/alpha.md"',
      "---",
      "",
      "# Alpha",
    ].join("\n");

    const meta = extractReadOnlyKnowledgeMetadata(obsidianYaml);
    expect(meta.pageResource).toBe("projects/alpha.md");
    expect(meta.sources.R1).toEqual({
      id: "R1",
      label: "Architecture",
      href: "topics/architecture.md#L4-9",
      line: 4,
      endLine: 9,
    });
    expect(meta.lintWarnings).toHaveLength(2);
    expect(meta.lintWarnings[0]).toMatchObject({
      id: "lint_zero_1",
      sourceRef: "#L4-9",
      sourceLine: 4,
      sourceEndLine: 9,
    });
    expect(meta.lintWarnings[1]?.id).toBe("lint_zero_2");
  });

  it("accepts Unicode and single-space relative Markdown lint source_refs while blocking unsafe phrases", () => {
    const markdown = [
      "---",
      'type: "Project"',
      "lint_warnings:",
      "  - id: lint_space",
      '    claim: "Date mismatch"',
      '    concern: "Conflicts with people note"',
      '    source_ref: "people/Alice Smith.md:L5"',
      "    severity: high",
      '    checked_by: "qwen3-14b (heterogeneous)"',
      "  - id: lint_cjk",
      '    claim: "Scope mismatch"',
      '    concern: "Conflicts with roadmap"',
      '    source_ref: "projects/\u9879\u76ee\u89c4\u5212.md:L12-18"',
      "    severity: medium",
      '    checked_by: "qwen3-14b (heterogeneous)"',
      "  - id: lint_freeform",
      '    claim: "Ignored"',
      '    concern: "Non-markdown phrase with space must fail closed"',
      '    source_ref: "not a markdown path"',
      "    severity: high",
      '    checked_by: "qwen3-14b (heterogeneous)"',
      "---",
      "",
      "# Project",
    ].join("\n");

    const meta = extractReadOnlyKnowledgeMetadata(markdown);
    expect(meta.lintWarnings).toHaveLength(2);
    expect(meta.lintWarnings[0]).toMatchObject({
      id: "lint_space",
      sourceRef: "people/Alice Smith.md:L5",
      sourceLine: 5,
    });
    expect(meta.lintWarnings[1]).toMatchObject({
      id: "lint_cjk",
      sourceRef: "projects/\u9879\u76ee\u89c4\u5212.md:L12-18",
      sourceLine: 12,
      sourceEndLine: 18,
    });
  });
});
