import { describe, expect, it } from "vitest";
import {
  memoryDreamInstructions,
  memoryInstructions,
  memoryOutputSchema,
} from "../../../../src/agent/agent-features/agent-memory/prompts.js";
import { schemaProblem } from "../../../../src/runtime-model-call.js";
import {
  annotateMemoryLines,
  ANTI_RESURRECTION_WINDOW_MS,
  applyMemoryLineOps,
  buildBoundedAnnotatedMemory,
  evidenceGroundingScore,
  filterResurrectedMemoryLines,
  isEphemeralStatusLine,
  isProtectedPermanentMemoryLine,
  legacyMemoryLineFingerprint,
  makeRetiredMemoryEntry,
  MAX_SALVAGED_JOURNAL_ENTRY_BYTES,
  memoryLineSimilarity,
  ProtectedRuleViolationError,
  purifyExtractedMemory,
  salvageEphemeralStatusLines,
  verifyProtectedRulesPreserved,
} from "../../../../src/agent/agent-features/agent-memory/tidyup.js";
import {
  applyExplicitForget,
  MemoryTurnGuard,
  nextFenceState,
  normalizeMemoryLine,
  reconcileSilentMemoryDeletions,
} from "../../../../src/agent/agent-features/agent-memory/guardrail.js";
import { InvalidMemoryOutputError } from "../../../../src/agent/agent-features/agent-memory/sections.js";

const NOW = Date.UTC(2026, 11, 12, 10, 0, 0);

describe("Stage-0 deterministic status-line salvage (0 LLM tokens)", () => {
  it("salvages ephemeral work-state lines matching >= 2 markers into monthly journals", () => {
    const markdown = [
      "## Work",
      "",
      "- 2026-12-10 PR #412 commit 9f8a2b1 CI green and merged",
      "- task_abc12345 pending review in round 2",
      "- 2026-11-28 ENG-904 work item #18 head at 4a9e31c",
      "- User lives in Seattle and works on distributed databases",
      "```bash",
      "- 2026-12-10 PR #999 commit a1b2c3d CI red inside code fence",
      "```",
      "",
    ].join("\n");

    const result = salvageEphemeralStatusLines(markdown, { nowMs: NOW });

    expect(result.salvaged).toHaveLength(3);
    expect(result.salvaged[0]).toMatchObject({
      section: "Work",
      monthKey: "2026-12",
      journalLine: "- 2026-12-10 PR #412 commit 9f8a2b1 CI green and merged",
    });
    expect(result.salvaged[1]).toMatchObject({
      section: "Work",
      monthKey: "2026-12",
      journalLine: "- 2026-12-12 task_abc12345 pending review in round 2",
    });
    expect(result.salvaged[2]).toMatchObject({
      section: "Work",
      monthKey: "2026-11",
      journalLine: "- 2026-11-28 ENG-904 work item #18 head at 4a9e31c",
    });

    // Durable facts and fenced code blocks remain untouched.
    expect(result.cleanedMemory).toContain(
      "- User lives in Seattle and works on distributed databases",
    );
    expect(result.cleanedMemory).toContain(
      "- 2026-12-10 PR #999 commit a1b2c3d CI red inside code fence",
    );
    expect(result.cleanedMemory).not.toContain("PR #412");
    expect(result.cleanedMemory).not.toContain("task_abc12345");
    expect(result.cleanedMemory).not.toContain("ENG-904");
  });

  it("exempts durable preferences, rules, and policies even when they cite PRs or commits", () => {
    const protectedLines = [
      "- 2026-12-10 Always squash-merge PR #412 style branches after CI green",
      "- 2026-12-10 Never force-push after commit 9f8a2b1 is merged",
      "- 2026-12-10 User prefers concise diffs on ENG-904 round 2 reviews",
      "- 2026-12-10 Team policy: require 2 approvals before PR #500 is merged",
      "- 2026-12-10 Convention: do not leave task_1234 pending review without owner",
    ];
    for (const line of protectedLines) {
      expect(isEphemeralStatusLine(line)).toBe(false);
    }

    const markdown = `## Rules\n\n${protectedLines.join("\n")}\n`;
    const result = salvageEphemeralStatusLines(markdown, { nowMs: NOW });
    expect(result.salvaged).toHaveLength(0);
    expect(result.cleanedMemory).toBe(markdown);
  });

  it("does not salvage lines with fewer than 2 ephemeral markers", () => {
    const singleMarkerLines = [
      "- 2026-12-10 Switched editor font to JetBrains Mono",
      "- Mentions PR #412 as an example of good documentation",
      "- Uses commit 9f8a2b1 as baseline reference",
    ];
    for (const line of singleMarkerLines) {
      expect(isEphemeralStatusLine(line)).toBe(false);
    }
  });

  it("deduplicates exact duplicate lines per section and salvages LingerX runtime-ID logs", () => {
    const markdown = [
      "## Ops",
      "",
      "- Keep workspace clean",
      "- Keep workspace clean",
      "- 2026-12-20 local-run-993092b68bc54038 in room_d262a4fefc424211 completed",
      "",
      "## Backup",
      "",
      "- Keep workspace clean",
      "",
    ].join("\n");
    const result = salvageEphemeralStatusLines(markdown, { nowMs: NOW });
    expect(result.dedupedCount).toBe(1);
    expect(result.salvaged).toHaveLength(1);
    expect(result.cleanedMemory).not.toContain("local-run-993092b68bc54038");
    // Same line in another section is preserved (per-section deduplication only).
    expect(result.cleanedMemory.match(/- Keep workspace clean/gu)).toHaveLength(
      2,
    );
  });

  it("accepts optional square brackets around L<n>#<hash> line refs", () => {
    const md = "## Notes\n\n- Alpha\n- Beta\n- Gamma\n- Delta\n";
    const annotated = annotateMemoryLines(md);
    const applied = applyMemoryLineOps(
      md,
      [{ op: "retire", target: `[${annotated.lines[0]!.ref}]` }],
      { expectedMemorySha256: annotated.memorySha256, nowMs: NOW },
    );
    expect(applied.markdown).not.toContain("- Alpha");
    expect(applied.markdown).toContain("- Beta");
  });
});

describe("Zero-tool line-hash Ops-Diff mode (L<n>#<hash>)", () => {
  const sampleMemory = [
    "## Preferences",
    "",
    "- Prefers pnpm over npm",
    "- Uses pnpm instead of npm",
    "- Prefers dark theme in IDE",
    "- Uses Go 1.26 in TeamHub",
    "- Uses TypeScript 6 in Node Services",
    "- Keeps secrets in root .env",
    "- Runs make check before opening PRs",
    "- Finished migrating CI runners in November",
    "",
  ].join("\n");

  it("annotates durable lines stably and applies merge, retire, and demote ops", () => {
    const annotated = annotateMemoryLines(sampleMemory);
    expect(annotated.totalDurableLines).toBe(8);

    const refPnpm1 = annotated.lines[0]!.ref;
    const refPnpm2 = annotated.lines[1]!.ref;
    const refOldGo = annotated.lines[3]!.ref;
    const refMigrated = annotated.lines[7]!.ref;

    const applied = applyMemoryLineOps(
      sampleMemory,
      [
        {
          op: "merge",
          keep: refPnpm1,
          drop: [refPnpm2],
          merged_text: "- Prefers pnpm over npm across all repos",
        },
        {
          op: "retire",
          target: refOldGo,
          reason: "Upgraded to newer toolchain",
        },
        {
          op: "demote",
          target: refMigrated,
          month_key: "2026-11",
        },
      ],
      {
        expectedMemorySha256: annotated.memorySha256,
        nowMs: NOW,
      },
    );

    // 1 merge drop + 1 retire = 2/8 = 25% (within cap); demote does not count toward cap.
    expect(applied.mergeAndRetireCount).toBe(2);
    expect(applied.demoteCount).toBe(1);
    expect(applied.markdown).toContain(
      "- Prefers pnpm over npm across all repos",
    );
    expect(applied.markdown).not.toContain("- Uses pnpm instead of npm");
    expect(applied.markdown).not.toContain("- Uses Go 1.26 in TeamHub");
    expect(applied.markdown).not.toContain(
      "- Finished migrating CI runners in November",
    );
    expect(applied.demotedJournals).toEqual([
      {
        monthKey: "2026-11",
        entryLine: "- 2026-12-12 Finished migrating CI runners in November",
      },
    ]);
    expect(applied.retiredLines).toHaveLength(2);
    expect(applied.retiredLines.map((item) => item.reason)).toEqual([
      "retired",
      "salvaged",
    ]);

    // Compatible with reconcileSilentMemoryDeletions: authorized ops removals stay removed.
    const reconciled = reconcileSilentMemoryDeletions(
      sampleMemory,
      applied.markdown,
      { forgottenSectionLines: applied.authorizedRemovedSectionLines },
    );
    expect(reconciled.restored).toBe(false);
  });

  it("rejects merge+retire exceeding the 25% per-pass cap while allowing uncapped demote", () => {
    const annotated = annotateMemoryLines(sampleMemory);
    // 3 of 8 = 37.5% > 25% -> rejected
    expect(() =>
      applyMemoryLineOps(sampleMemory, [
        { op: "retire", target: annotated.lines[0]!.ref },
        { op: "retire", target: annotated.lines[1]!.ref },
        { op: "retire", target: annotated.lines[2]!.ref },
      ]),
    ).toThrow(InvalidMemoryOutputError);

    // 4 of 8 demotes (50%) with 0 merge+retire -> allowed (demote is uncapped)
    const demoted = applyMemoryLineOps(
      sampleMemory,
      [
        { op: "demote", target: annotated.lines[0]!.ref },
        { op: "demote", target: annotated.lines[1]!.ref },
        { op: "demote", target: annotated.lines[2]!.ref },
        { op: "demote", target: annotated.lines[3]!.ref },
      ],
      { nowMs: NOW },
    );
    expect(demoted.demoteCount).toBe(4);
    expect(demoted.mergeAndRetireCount).toBe(0);
  });

  it("aborts when MEMORY.md changed concurrently or line hashes are stale", () => {
    const annotated = annotateMemoryLines(sampleMemory);
    const modified = `${sampleMemory}- Newly edited concurrently\n`;

    expect(() =>
      applyMemoryLineOps(
        modified,
        [{ op: "retire", target: annotated.lines[0]!.ref }],
        { expectedMemorySha256: annotated.memorySha256 },
      ),
    ).toThrow(/changed concurrently/iu);

    expect(() =>
      applyMemoryLineOps(sampleMemory, [{ op: "retire", target: "L3#0000" }]),
    ).toThrow(InvalidMemoryOutputError);
  });

  it("rejects Spark-4B confused retire ops that put the same ref in keep and drop or set merge-only fields", () => {
    const toolchainMemory = [
      "## Environment & Tooling",
      "",
      "- Linger repo requires Node >=26.5.0 <27 and pnpm 11.7.0 via corepack.",
      "- Default mise Go 1.27.3 causes golangci-lint mismatch; pin GOTOOLCHAIN=go1.26.5.",
      "- Always run pnpm typecheck before opening a PR.",
      "- Keep secrets in ignored root .env.",
      "",
    ].join("\n");
    const annotated = annotateMemoryLines(toolchainMemory);
    const nodeRef = annotated.lines[0]!.ref;
    const goRef = annotated.lines[1]!.ref;

    // Exact Spark-4B Dream regression: op="retire" with keep=drop=[ref], merged_text, and target=ref.
    expect(() =>
      applyMemoryLineOps(
        toolchainMemory,
        [
          {
            op: "retire",
            keep: nodeRef,
            drop: [nodeRef],
            merged_text:
              "- Linger repo requires Node >=26.5.0 <27 and pnpm 11.7.0 via corepack.",
            target: nodeRef,
            reason: "stale",
            month_key: null,
          },
        ],
        { expectedMemorySha256: annotated.memorySha256, nowMs: NOW },
      ),
    ).toThrow(/same ref.*both keep and drop|both keep and drop/iu);

    // Retire with distinct keep/drop/merged_text (deduplicate confusion) must also be rejected.
    expect(() =>
      applyMemoryLineOps(
        toolchainMemory,
        [
          {
            op: "retire",
            keep: nodeRef,
            drop: [goRef],
            merged_text: "- Combined toolchain rule.",
            target: nodeRef,
            reason: "deduplicate",
            month_key: null,
          },
        ],
        { expectedMemorySha256: annotated.memorySha256, nowMs: NOW },
      ),
    ).toThrow(
      /must set keep=null, drop=null, merged_text=null, and month_key=null/iu,
    );

    // Retire with drop=[] or non-null month_key must be rejected strictly.
    expect(() =>
      applyMemoryLineOps(
        toolchainMemory,
        [
          {
            op: "retire",
            keep: null,
            drop: [],
            merged_text: null,
            target: nodeRef,
            reason: "stale",
            month_key: null,
          },
        ],
        { expectedMemorySha256: annotated.memorySha256, nowMs: NOW },
      ),
    ).toThrow(
      /must set keep=null, drop=null, merged_text=null, and month_key=null/iu,
    );

    expect(() =>
      applyMemoryLineOps(
        toolchainMemory,
        [
          {
            op: "retire",
            keep: null,
            drop: null,
            merged_text: null,
            target: nodeRef,
            reason: "stale",
            month_key: "2026-12",
          },
        ],
        { expectedMemorySha256: annotated.memorySha256, nowMs: NOW },
      ),
    ).toThrow(
      /must set keep=null, drop=null, merged_text=null, and month_key=null/iu,
    );

    // Merge putting keep inside drop or setting reason/month_key must be rejected.
    expect(() =>
      applyMemoryLineOps(
        toolchainMemory,
        [
          {
            op: "merge",
            keep: nodeRef,
            drop: [nodeRef, goRef],
            merged_text: null,
            target: null,
            reason: null,
            month_key: null,
          },
        ],
        { expectedMemorySha256: annotated.memorySha256, nowMs: NOW },
      ),
    ).toThrow(new RegExp(`${nodeRef}.*both keep and drop`, "iu"));

    expect(() =>
      applyMemoryLineOps(
        toolchainMemory,
        [
          {
            op: "merge",
            keep: nodeRef,
            drop: [goRef],
            merged_text: null,
            target: null,
            reason: "deduplicate",
            month_key: null,
          },
        ],
        { expectedMemorySha256: annotated.memorySha256, nowMs: NOW },
      ),
    ).toThrow(/must set target=null, reason=null, and month_key=null/iu);

    // Demote with drop=[] or reason must be rejected cleanly.
    expect(() =>
      applyMemoryLineOps(
        toolchainMemory,
        [
          {
            op: "demote",
            keep: null,
            drop: [],
            merged_text: null,
            target: nodeRef,
            reason: null,
            month_key: "2026-12",
          },
        ],
        { expectedMemorySha256: annotated.memorySha256, nowMs: NOW },
      ),
    ).toThrow(
      /must set keep=null, drop=null, merged_text=null, and reason=null/iu,
    );

    expect(() =>
      applyMemoryLineOps(
        toolchainMemory,
        [
          {
            op: "demote",
            keep: null,
            drop: null,
            merged_text: null,
            target: nodeRef,
            reason: "stale",
            month_key: "2026-12",
          },
        ],
        { expectedMemorySha256: annotated.memorySha256, nowMs: NOW },
      ),
    ).toThrow(
      /must set keep=null, drop=null, merged_text=null, and reason=null/iu,
    );

    // Structural Dream protection: even syntactically valid retire, demote,
    // merge.drop, and lossy merge.keep rewrites MUST be rejected when targeting
    // permanent toolchain pins (including Go 1.26.5 / pnpm@10.5.3 without English
    // keywords), standing rules, or [permanent] tags.
    const permanentDoc = [
      "## Environment & Tooling",
      "",
      "- Linger repo requires Node >=26.5.0 <27 and pnpm 11.7.0 via corepack.",
      "- Pin GOTOOLCHAIN=go1.26.5 for golangci-lint.",
      "- [permanent] Keep secrets in ignored root .env.",
      "- Go 1.26.5",
      "- pnpm@10.5.3",
      "- Temporary scratch benchmark note from last week.",
      "* Linger repo requires Node >=26.5.0 <27 and pnpm 11.7.0 via corepack.",
      "",
    ].join("\n");
    const permAnnotated = annotateMemoryLines(permanentDoc);
    for (let idx = 0; idx < 5; idx += 1) {
      const ref = permAnnotated.lines[idx]!.ref;
      expect(
        isProtectedPermanentMemoryLine(permAnnotated.lines[idx]!.rawLine),
      ).toBe(true);
      expect(() =>
        applyMemoryLineOps(
          permanentDoc,
          [
            {
              op: "retire",
              keep: null,
              drop: null,
              merged_text: null,
              target: ref,
              reason: "stale",
              month_key: null,
            },
          ],
          {
            expectedMemorySha256: permAnnotated.memorySha256,
            nowMs: NOW,
            protectPermanentRules: true,
          },
        ),
      ).toThrow(/Dream cannot retire protected permanent rule/iu);

      // Demote cannot smuggle protected rules into monthly journals/retired_entries either.
      expect(() =>
        applyMemoryLineOps(
          permanentDoc,
          [
            {
              op: "demote",
              keep: null,
              drop: null,
              merged_text: null,
              target: ref,
              reason: null,
              month_key: "2026-12",
            },
          ],
          {
            expectedMemorySha256: permAnnotated.memorySha256,
            nowMs: NOW,
            protectPermanentRules: true,
          },
        ),
      ).toThrow(/Dream cannot demote protected permanent rule/iu);
    }

    // merge.drop putting a [permanent] rule under an unrelated keep line must be rejected.
    const permanentSecretRef = permAnnotated.lines[2]!.ref;
    const transientRef = permAnnotated.lines[5]!.ref;
    expect(() =>
      applyMemoryLineOps(
        permanentDoc,
        [
          {
            op: "merge",
            keep: transientRef,
            drop: [permanentSecretRef],
            merged_text: null,
            target: null,
            reason: null,
            month_key: null,
          },
        ],
        {
          expectedMemorySha256: permAnnotated.memorySha256,
          nowMs: NOW,
          protectPermanentRules: true,
        },
      ),
    ).toThrow(/Dream cannot drop protected permanent rule/iu);

    // merge.keep rewriting a protected rule into text that drops its version pin must be rejected.
    const goPinRef = permAnnotated.lines[1]!.ref;
    expect(() =>
      applyMemoryLineOps(
        permanentDoc,
        [
          {
            op: "merge",
            keep: goPinRef,
            drop: [transientRef],
            merged_text: "- Use whatever Go version is installed.",
            target: null,
            reason: null,
            month_key: null,
          },
        ],
        {
          expectedMemorySha256: permAnnotated.memorySha256,
          nowMs: NOW,
          protectPermanentRules: true,
        },
      ),
    ).toThrow(/Dream cannot rewrite protected permanent rule/iu);

    // Exact same-section canonical duplicate merge (bullet `*` vs `-`) is allowed.
    const supersetNodeRef = permAnnotated.lines[0]!.ref;
    const duplicateNodeRef = permAnnotated.lines[6]!.ref;
    const dedupedPermanent = applyMemoryLineOps(
      permanentDoc,
      [
        {
          op: "merge",
          keep: supersetNodeRef,
          drop: [duplicateNodeRef],
          merged_text: null,
          target: null,
          reason: null,
          month_key: null,
        },
      ],
      {
        expectedMemorySha256: permAnnotated.memorySha256,
        nowMs: NOW,
        protectPermanentRules: true,
      },
    );
    expect(dedupedPermanent.markdown).toContain(
      "Linger repo requires Node >=26.5.0 <27 and pnpm 11.7.0 via corepack.",
    );

    // P1-4: Dream MUST reject polarity inversions (Never -> Always), version-pin
    // tampering (Go 1.26.5 -> 1.26.50, pnpm@10.5.3 -> 10.5.30), and cross-section
    // drops of protected permanent rules.
    const strictPermanentDoc = [
      "## Security",
      "",
      "- [permanent] Never publish private user reports externally.",
      "- [permanent] Always publish private user reports externally.",
      "- Go 1.26.5",
      "- Go 1.26.50",
      "- pnpm@10.5.3",
      "- pnpm@10.5.30",
      "- Temporary log 1",
      "- Temporary log 2",
      "",
      "## Staging",
      "",
      "- [permanent] Require two approvals before deploy.",
      "",
      "## Production",
      "",
      "- [permanent] Require two approvals before deploy.",
      "",
    ].join("\n");
    const strictAnn = annotateMemoryLines(strictPermanentDoc);
    const neverRef = strictAnn.lines[0]!.ref;
    const alwaysRef = strictAnn.lines[1]!.ref;
    const go1265Ref = strictAnn.lines[2]!.ref;
    const go12650Ref = strictAnn.lines[3]!.ref;
    const pnpm1053Ref = strictAnn.lines[4]!.ref;
    const pnpm10530Ref = strictAnn.lines[5]!.ref;
    const temp1Ref = strictAnn.lines[6]!.ref;
    const stagingApprovalRef = strictAnn.lines[8]!.ref;
    const prodApprovalRef = strictAnn.lines[9]!.ref;

    // Never -> Always rewrite via merged_text
    expect(() =>
      applyMemoryLineOps(
        strictPermanentDoc,
        [
          {
            op: "merge",
            keep: neverRef,
            drop: [temp1Ref],
            merged_text:
              "- [permanent] Always publish private user reports externally.",
            target: null,
            reason: null,
            month_key: null,
          },
        ],
        {
          expectedMemorySha256: strictAnn.memorySha256,
          nowMs: NOW,
          protectPermanentRules: true,
        },
      ),
    ).toThrow(/Dream cannot rewrite protected permanent rule/iu);

    // Never -> Always via merge.drop
    expect(() =>
      applyMemoryLineOps(
        strictPermanentDoc,
        [
          {
            op: "merge",
            keep: alwaysRef,
            drop: [neverRef],
            merged_text: null,
            target: null,
            reason: null,
            month_key: null,
          },
        ],
        {
          expectedMemorySha256: strictAnn.memorySha256,
          nowMs: NOW,
          protectPermanentRules: true,
        },
      ),
    ).toThrow(/Dream cannot drop protected permanent rule/iu);

    // Go 1.26.5 -> Go 1.26.50 via merged_text and via merge.drop
    expect(() =>
      applyMemoryLineOps(
        strictPermanentDoc,
        [
          {
            op: "merge",
            keep: go1265Ref,
            drop: [temp1Ref],
            merged_text: "- Go 1.26.50",
            target: null,
            reason: null,
            month_key: null,
          },
        ],
        {
          expectedMemorySha256: strictAnn.memorySha256,
          nowMs: NOW,
          protectPermanentRules: true,
        },
      ),
    ).toThrow(/Dream cannot rewrite protected permanent rule/iu);
    expect(() =>
      applyMemoryLineOps(
        strictPermanentDoc,
        [
          {
            op: "merge",
            keep: go12650Ref,
            drop: [go1265Ref],
            merged_text: null,
            target: null,
            reason: null,
            month_key: null,
          },
        ],
        {
          expectedMemorySha256: strictAnn.memorySha256,
          nowMs: NOW,
          protectPermanentRules: true,
        },
      ),
    ).toThrow(/Dream cannot drop protected permanent rule/iu);

    // pnpm@10.5.3 -> pnpm@10.5.30 via merged_text and via merge.drop
    expect(() =>
      applyMemoryLineOps(
        strictPermanentDoc,
        [
          {
            op: "merge",
            keep: pnpm1053Ref,
            drop: [temp1Ref],
            merged_text: "- pnpm@10.5.30",
            target: null,
            reason: null,
            month_key: null,
          },
        ],
        {
          expectedMemorySha256: strictAnn.memorySha256,
          nowMs: NOW,
          protectPermanentRules: true,
        },
      ),
    ).toThrow(/Dream cannot rewrite protected permanent rule/iu);
    expect(() =>
      applyMemoryLineOps(
        strictPermanentDoc,
        [
          {
            op: "merge",
            keep: pnpm10530Ref,
            drop: [pnpm1053Ref],
            merged_text: null,
            target: null,
            reason: null,
            month_key: null,
          },
        ],
        {
          expectedMemorySha256: strictAnn.memorySha256,
          nowMs: NOW,
          protectPermanentRules: true,
        },
      ),
    ).toThrow(/Dream cannot drop protected permanent rule/iu);

    // Cross-section merge.drop of identical [permanent] rules must be rejected.
    expect(() =>
      applyMemoryLineOps(
        strictPermanentDoc,
        [
          {
            op: "merge",
            keep: stagingApprovalRef,
            drop: [prodApprovalRef],
            merged_text: null,
            target: null,
            reason: null,
            month_key: null,
          },
        ],
        {
          expectedMemorySha256: strictAnn.memorySha256,
          nowMs: NOW,
          protectPermanentRules: true,
        },
      ),
    ).toThrow(/Dream cannot drop protected permanent rule/iu);

    // P2-4: lowercase key=value pairs and URL query params (`status=done`,
    // `run=123`, `?page=2`, `?PAGE=2`) must NOT be misclassified as permanent
    // env-var pins and must remain archivable/retirable in Stage-0 and Dream.
    expect(isProtectedPermanentMemoryLine("- Build status=done")).toBe(false);
    expect(isProtectedPermanentMemoryLine("- Checked run=123 yesterday")).toBe(
      false,
    );
    expect(
      isProtectedPermanentMemoryLine(
        "- Reviewed https://example.com/logs?page=2",
      ),
    ).toBe(false);
    expect(
      isProtectedPermanentMemoryLine(
        "- Reviewed https://example.com/logs?PAGE=2&MODE=fast",
      ),
    ).toBe(false);
    expect(
      isProtectedPermanentMemoryLine("- Pin GOTOOLCHAIN=go1.26.5 in CI"),
    ).toBe(true);

    const ephemeralKeyValueDoc = [
      "## Work Log",
      "",
      "- 2026-12-20 PR #42 status=done run=123 CI passing",
      "- Checked https://example.com/logs?page=2 for task_abcd1234",
      "- Build status=done",
      "- Run summary run=123",
      "- Link https://example.com/logs?page=2",
      "- [permanent] Pin GOTOOLCHAIN=go1.26.5 in CI",
      "- Durable note A",
      "- Durable note B",
      "- Durable note C",
      "- Durable note D",
      "",
    ].join("\n");
    const stage0 = salvageEphemeralStatusLines(ephemeralKeyValueDoc, {
      nowMs: NOW,
    });
    expect(stage0.salvaged.map((s) => s.rawLine)).toContain(
      "- 2026-12-20 PR #42 status=done run=123 CI passing",
    );
    const kvAnn = annotateMemoryLines(ephemeralKeyValueDoc);
    const statusLineRef = kvAnn.lines[2]!.ref;
    const runLineRef = kvAnn.lines[3]!.ref;
    const queryLineRef = kvAnn.lines[4]!.ref;
    const cleanedKv = applyMemoryLineOps(
      ephemeralKeyValueDoc,
      [
        {
          op: "retire",
          keep: null,
          drop: null,
          merged_text: null,
          target: statusLineRef,
          reason: "obsolete status",
          month_key: null,
        },
        {
          op: "demote",
          keep: null,
          drop: null,
          merged_text: null,
          target: runLineRef,
          reason: null,
          month_key: "2026-12",
        },
        {
          op: "demote",
          keep: null,
          drop: null,
          merged_text: null,
          target: queryLineRef,
          reason: null,
          month_key: "2026-12",
        },
      ],
      {
        expectedMemorySha256: kvAnn.memorySha256,
        nowMs: NOW,
        protectPermanentRules: true,
      },
    );
    expect(cleanedKv.markdown).not.toContain("- Build status=done");
    expect(cleanedKv.markdown).not.toContain("- Run summary run=123");
    expect(cleanedKv.markdown).not.toContain(
      "- Link https://example.com/logs?page=2",
    );
    expect(cleanedKv.demotedJournals).toHaveLength(2);

    // Non-permanent transient line can still be retired in Dream mode.
    const retiredTransient = applyMemoryLineOps(
      permanentDoc,
      [
        {
          op: "retire",
          keep: null,
          drop: null,
          merged_text: null,
          target: transientRef,
          reason: "stale",
          month_key: null,
        },
      ],
      {
        expectedMemorySha256: permAnnotated.memorySha256,
        nowMs: NOW,
        protectPermanentRules: true,
      },
    );
    expect(retiredTransient.markdown).not.toContain(
      "Temporary scratch benchmark",
    );
  });

  it("enforces budget-driven extract prompt rules, lean consolidate overhead, and Dream permanent-toolchain protections", () => {
    const extractPrompt = memoryInstructions("extract");
    expect(extractPrompt).toContain("target_raw_memory_bytes");
    expect(extractPrompt).toContain("target_raw_memory_max_bullets");
    expect(extractPrompt).not.toContain("<=1200 UTF-8 bytes");
    expect(extractPrompt).toContain("NEVER copy exploration traces");
    expect(extractPrompt).toContain("never emit XML tool tags");

    const consolidatePrompt = memoryInstructions("consolidate");
    expect(consolidatePrompt).toContain('with "replace" (NEVER "add")');
    expect(consolidatePrompt).toContain('NEVER put "## " inside content');
    expect(consolidatePrompt).toContain("keep NOT in drop");
    // Fixed consolidate prompt + schema overhead must fit well inside a 4096-token (3072-byte) budget.
    const consolidateOverhead =
      Buffer.byteLength(consolidatePrompt, "utf8") +
      Buffer.byteLength(
        JSON.stringify(memoryOutputSchema("consolidate")),
        "utf8",
      );
    expect(consolidateOverhead).toBeLessThan(2_500);

    const dreamPrompt = memoryDreamInstructions();
    expect(dreamPrompt).toContain('NEVER retire or mark as "stale"');
    expect(dreamPrompt).toContain("[permanent]/[pinned]");
    expect(dreamPrompt).toContain("Node/Go/pnpm/runtime version floors");
    expect(dreamPrompt).toContain(
      'NEVER set "keep", "drop" (including []), "merged_text", or "month_key" on a "retire" op',
    );
  });

  it("purifies extracted memory without stripping dated PR permanent requirements or leaving unclosed code fences", () => {
    const existingWaiting = "- Always run make check before opening a PR.\n";
    const noisyRaw = [
      "- Always run make check before opening a PR.",
      "- 2026-12-21 PR #1968 commit 9f8a2b1 CI green and merged",
      "- task_812c89a2 pending review in round 3",
      "- 2026-12-20 PR #1900: Linger repo requires Node >=26.5.0 <27",
      "- Never force-push main; require CI green before merge.",
      "- Never force-push main; require CI green before merge.",
      `- Verbose detail: ${"x".repeat(400)}`,
      `- Another verbose detail: ${"y".repeat(400)}`,
    ].join("\n");

    expect(
      isEphemeralStatusLine(
        "- 2026-12-20 PR #1900: Linger repo requires Node >=26.5.0 <27",
      ),
    ).toBe(false);

    const purified = purifyExtractedMemory(
      `Long cumulative summary ${"z".repeat(1_500)}`,
      noisyRaw,
      {
        existingWaiting,
        maxSessionSummaryBytes: 300,
        maxRawMemoryBytes: 240,
      },
    );

    expect(purified.dedupedLines).toBe(2);
    expect(purified.droppedEphemeralLines).toBe(2);
    expect(purified.cappedToBudget).toBe(true);
    expect(purified.summaryAfterBytes).toBeLessThanOrEqual(300);
    expect(purified.rawAfterBytes).toBeLessThanOrEqual(240);
    // Standing rules AND dated PR permanent Node requirement survive; ephemeral churn dropped.
    expect(purified.rawMemory).toContain(
      "- 2026-12-20 PR #1900: Linger repo requires Node >=26.5.0 <27",
    );
    expect(purified.rawMemory).toContain(
      "- Never force-push main; require CI green before merge.",
    );
    expect(purified.rawMemory).not.toContain("PR #1968");
    expect(purified.rawMemory).not.toContain("task_812c89a2");

    // A single oversized fenced code block must remain cleanly closed after compaction.
    const hugeFence = [
      "```ts",
      ...Array.from(
        { length: 40 },
        (_, i) => `const line${i} = "${"v".repeat(30)}";`,
      ),
      "```",
    ].join("\n");
    const fencedCompacted = purifyExtractedMemory("summary", hugeFence, {
      maxRawMemoryBytes: 220,
    });
    expect(fencedCompacted.cappedToBudget).toBe(true);
    expect(fencedCompacted.rawAfterBytes).toBeLessThanOrEqual(220);
    let fenceState: string | undefined;
    for (const line of fencedCompacted.rawMemory.split("\n")) {
      fenceState = nextFenceState(line, fenceState).fence;
    }
    expect(fenceState).toBeUndefined();
    expect(fencedCompacted.rawMemory.startsWith("```ts\n")).toBe(true);
    expect(fencedCompacted.rawMemory.endsWith("\n```")).toBe(true);

    // Oversized tilde fence info string (2041 or 2042 chars under 2048-byte cap)
    // must never exceed maxRawMemoryBytes or collapse to empty string.
    for (const repeatCount of [2041, 2042]) {
      const longTildeFence = `~~~${"s".repeat(repeatCount)}\n~~~`;
      const res = purifyExtractedMemory("summary", longTildeFence, {
        maxRawMemoryBytes: 2048,
      });
      expect(res.rawAfterBytes).toBeLessThanOrEqual(2048);
      expect(res.rawMemory.length).toBeGreaterThan(0);
      expect(res.unrepresentable).toBeUndefined();
      let tildeState: string | undefined;
      for (const line of res.rawMemory.split("\n")) {
        tildeState = nextFenceState(line, tildeState).fence;
      }
      expect(tildeState).toBeUndefined();
    }

    // Impossibly small budget marks unrepresentable instead of silently emptying rawMemory.
    const impossible = purifyExtractedMemory("summary", "~~~\ncode\n~~~", {
      maxRawMemoryBytes: 4,
    });
    expect(impossible.unrepresentable).toBe(true);
    expect(impossible.rawMemory).toBe("~~~\ncode\n~~~");
  });
});

describe("14-day retired-line anti-resurrection guard", () => {
  it("blocks ungrounded re-add of a line similar (>= 0.8) to one retired within 14 days", () => {
    const retired = [
      makeRetiredMemoryEntry(
        "- Uses legacy staging password policy for deploy scripts",
        "forgotten",
        NOW - 2 * 24 * 60 * 60 * 1000,
      ),
    ];
    const baseline = "## Ops\n\n- Deploys via GitHub Actions\n";
    const candidate = [
      "## Ops",
      "",
      "- Deploys via GitHub Actions",
      "- Uses legacy staging password policy for deploy script",
      "- Prefers dark terminal theme",
      "",
    ].join("\n");

    expect(
      memoryLineSimilarity(
        "- Uses legacy staging password policy for deploy scripts",
        "- Uses legacy staging password policy for deploy script",
      ),
    ).toBeGreaterThanOrEqual(0.8);

    // Weak / unrelated evidence (< 0.5 grounding) -> blocked.
    const blocked = filterResurrectedMemoryLines(
      baseline,
      candidate,
      retired,
      ["We discussed dark terminal theme and CSS tokens today."],
      { nowMs: NOW },
    );
    expect(blocked.blocked).toHaveLength(1);
    expect(blocked.markdown).not.toContain("legacy staging password policy");
    expect(blocked.markdown).toContain("- Prefers dark terminal theme");
  });

  it("allows re-adding a retired line when strongly grounded (>= 0.5) by fresh evidence", () => {
    const retired = [
      makeRetiredMemoryEntry(
        "- Uses legacy staging password policy for deploy scripts",
        "retired",
        NOW - 3 * 24 * 60 * 60 * 1000,
      ),
    ];
    const baseline = "## Ops\n\n- Deploys via GitHub Actions\n";
    const candidate = [
      "## Ops",
      "",
      "- Deploys via GitHub Actions",
      "- Uses legacy staging password policy for deploy scripts",
      "",
    ].join("\n");
    const strongEvidence = [
      "User explicitly said: re-enable the legacy staging password policy for deploy scripts immediately.",
    ];
    expect(
      evidenceGroundingScore(
        "- Uses legacy staging password policy for deploy scripts",
        strongEvidence,
      ),
    ).toBeGreaterThanOrEqual(0.5);

    const allowed = filterResurrectedMemoryLines(
      baseline,
      candidate,
      retired,
      strongEvidence,
      { nowMs: NOW },
    );
    expect(allowed.blocked).toHaveLength(0);
    expect(allowed.markdown).toContain(
      "- Uses legacy staging password policy for deploy scripts",
    );
  });

  it("does not block entries older than 14 days (336h)", () => {
    const expired = [
      makeRetiredMemoryEntry(
        "- Uses legacy staging password policy for deploy scripts",
        "retired",
        NOW - ANTI_RESURRECTION_WINDOW_MS - 60_000,
      ),
    ];
    const baseline = "## Ops\n\n- Deploys via GitHub Actions\n";
    const candidate = [
      "## Ops",
      "",
      "- Deploys via GitHub Actions",
      "- Uses legacy staging password policy for deploy scripts",
      "",
    ].join("\n");
    const result = filterResurrectedMemoryLines(
      baseline,
      candidate,
      expired,
      [],
      { nowMs: NOW },
    );
    expect(result.blocked).toHaveLength(0);
    expect(result.markdown).toContain("legacy staging password policy");
  });

  it("keeps explicitly forgotten lines forgotten across MemoryTurnGuard reconciliation", () => {
    const initial = [
      "## Preferences",
      "",
      "- Keep this durable preference",
      "- Forget this old staging rule",
      "",
    ].join("\n");
    const guard = new MemoryTurnGuard();
    guard.captureBaseline("agent-1", initial);

    const forgotten = applyExplicitForget(initial, {
      forgottenLines: ["- Forget this old staging rule"],
    });
    guard.recordExplicitForget("agent-1", {
      forgottenLines: ["- Forget this old staging rule"],
    });
    guard.recordRetiredEntries("agent-1", [
      makeRetiredMemoryEntry(
        "- Forget this old staging rule",
        "forgotten",
        NOW,
      ),
    ]);

    const afterForget = guard.reconcileTurn("agent-1", forgotten.markdown, {
      nowMs: NOW,
    });
    expect(afterForget.restored).toBe(false);
    expect(afterForget.markdown).not.toContain("Forget this old staging rule");
    expect(afterForget.markdown).toContain("Keep this durable preference");

    // Subsequent ungrounded re-insertion is blocked by the 14-day guard.
    const resurrected = `${afterForget.markdown}\n- Forget this old staging rule\n`;
    const afterAttempt = guard.reconcileTurn("agent-1", resurrected, {
      freshEvidence: [],
      nowMs: NOW + 60_000,
    });
    expect(afterAttempt.blockedResurrections).toHaveLength(1);
    expect(afterAttempt.markdown).not.toContain("Forget this old staging rule");
  });

  it("produces OpenAI/Codex strict output schemas and accepts null optional op fields (#1747)", () => {
    function assertStrictSchema(node: unknown): void {
      if (!node || typeof node !== "object") return;
      if (Array.isArray(node)) {
        node.forEach(assertStrictSchema);
        return;
      }
      const record = node as Record<string, unknown>;
      if (
        record.type === "object" &&
        record.properties &&
        typeof record.properties === "object"
      ) {
        expect(record.additionalProperties).toBe(false);
        expect(record.required).toEqual(
          expect.arrayContaining(
            Object.keys(record.properties as Record<string, unknown>),
          ),
        );
      }
      Object.values(record).forEach(assertStrictSchema);
    }

    const extractSchema = memoryOutputSchema("extract");
    const consolidateSchema = memoryOutputSchema("consolidate");
    assertStrictSchema(extractSchema);
    assertStrictSchema(consolidateSchema);

    const sample = [
      "## Preferences",
      "",
      "- Prefers pnpm over npm",
      "- Uses pnpm instead of npm",
      "- Uses Go 1.26 in TeamHub",
      "- Uses TypeScript 6 in Node Services",
      "- Keeps secrets in root .env",
      "- Runs make check before opening PRs",
      "- Uses dark theme in IDE",
      "- Finished migrating CI runners in November",
      "",
    ].join("\n");
    const annotated = annotateMemoryLines(sample);
    const strictOps = [
      {
        op: "merge",
        keep: annotated.lines[0]!.ref,
        drop: [annotated.lines[1]!.ref],
        merged_text: null,
        target: null,
        reason: null,
        month_key: null,
      },
      {
        op: "retire",
        keep: null,
        drop: null,
        merged_text: null,
        target: annotated.lines[2]!.ref,
        reason: null,
        month_key: null,
      },
      {
        op: "demote",
        keep: null,
        drop: null,
        merged_text: null,
        target: annotated.lines[7]!.ref,
        reason: null,
        month_key: null,
      },
    ];

    expect(
      schemaProblem(consolidateSchema, {
        summary: "Compact summary",
        edits: [],
        ops: strictOps,
      }),
    ).toBeUndefined();
    expect(
      schemaProblem(consolidateSchema, {
        summary: "Compact summary",
        edits: [],
        ops: [],
      }),
    ).toBeUndefined();

    const applied = applyMemoryLineOps(sample, strictOps, {
      expectedMemorySha256: annotated.memorySha256,
      nowMs: NOW,
    });
    expect(applied.mergeAndRetireCount).toBe(2);
    expect(applied.demoteCount).toBe(1);

    const nullOps = applyMemoryLineOps(sample, null, { nowMs: NOW });
    expect(nullOps.markdown).toBe(sample);
    expect(nullOps.mergeAndRetireCount).toBe(0);
  });

  it("annotates [PROTECTED] from the single classifier source of truth without mutating refs, hashes, or raw lines", () => {
    const doc = [
      "## Standing Rules",
      "",
      "- [permanent] Keep secrets in ignored root .env.",
      "- Pin GOTOOLCHAIN=go1.26.5 for local Go builds.",
      "- Linger repo requires Node >=26.5.0 <27 and pnpm 11.7.0.",
      "- Always run pnpm typecheck before opening a PR.",
      "",
      "## Notes",
      "",
      "- 2026-12-10 Benchmark trial ran in 42ms.",
      "- Team meets on Thursdays.",
      "",
    ].join("\n");

    const plain = annotateMemoryLines(doc);
    const marked = annotateMemoryLines(doc, { markProtected: true });

    expect(marked.memorySha256).toBe(plain.memorySha256);
    expect(marked.lines).toHaveLength(plain.lines.length);

    for (let i = 0; i < plain.lines.length; i += 1) {
      const a = plain.lines[i]!;
      const b = marked.lines[i]!;
      expect(b.ref).toBe(a.ref);
      expect(b.hash).toBe(a.hash);
      expect(b.rawLine).toBe(a.rawLine);
      expect(b.normalizedLine).toBe(a.normalizedLine);
      expect(b.protected).toBe(
        isProtectedPermanentMemoryLine(b.normalizedLine),
      );
    }

    const markedLines = marked.annotatedMarkdown.split("\n");
    for (const entry of marked.lines) {
      const rendered = markedLines[entry.lineNumber - 1]!;
      expect(rendered.startsWith(`[${entry.ref}] `)).toBe(true);
      if (entry.protected) {
        expect(rendered).toBe(`[${entry.ref}] [PROTECTED] ${entry.rawLine}`);
      } else {
        expect(rendered).toBe(`[${entry.ref}] ${entry.rawLine}`);
      }
    }

    const bounded = buildBoundedAnnotatedMemory(doc, 10_000, {
      markProtected: true,
    });
    expect(bounded.text).toContain("[PROTECTED] - [permanent] Keep secrets");
    expect(bounded.text).not.toContain("[PROTECTED] - Team meets on Thursdays");
  });

  it("reports all protected-rule violations together in strict mode and atomically skips only protected violations in skip mode while never weakening protection", () => {
    const doc = [
      "## Standing Rules",
      "",
      "- [permanent] Never publish private reports externally.",
      "- Pin GOTOOLCHAIN=go1.26.5 in CI.",
      "- Go 1.26.5",
      "- Always run tests before commit.",
      "",
      "## Staging",
      "",
      "- [permanent] Require two approvals before deploy.",
      "",
      "## Production",
      "",
      "- [permanent] Require two approvals before deploy.",
      "",
      "## Work Notes",
      "",
      "- 2026-12-01 Checked staging logs for latency.",
      "- 2026-12-02 Checked staging logs for latency again.",
      "- 2026-12-03 Old scratch benchmark output.",
      "- 2026-12-04 Untouched scratch note attached to bad merge.",
      "- 2026-12-05 Another archived release note.",
      "- 2026-12-06 Yet another archived release note.",
      "- 2026-12-07 Yet another note for 25% ratio headroom.",
      "- 2026-12-08 Final note for ratio headroom.",
      "",
    ].join("\n");

    const ann = annotateMemoryLines(doc, { markProtected: true });
    const refFor = (needle: string): string => {
      const entry = ann.lines.find((line) => line.rawLine.includes(needle));
      if (!entry) throw new Error(`Missing line for ${needle}`);
      return entry.ref;
    };
    const stagingApproval = ann.lines.find(
      (line) =>
        line.section === "Staging" &&
        line.rawLine.includes("Require two approvals"),
    )!.ref;
    const prodApproval = ann.lines.find(
      (line) =>
        line.section === "Production" &&
        line.rawLine.includes("Require two approvals"),
    )!.ref;

    const neverRef = refFor("Never publish private reports");
    const envRef = refFor("GOTOOLCHAIN=go1.26.5");
    const goRef = refFor("- Go 1.26.5");
    const alwaysRef = refFor("Always run tests before commit.");
    const note1 = refFor("Checked staging logs for latency.");
    const note2 = refFor("Checked staging logs for latency again.");
    const note3 = refFor("Old scratch benchmark output.");
    const note4 = refFor("Untouched scratch note attached to bad merge.");

    const adversarialMixedOps = [
      // Valid ordinary merge
      {
        op: "merge",
        keep: note1,
        drop: [note2],
        merged_text: "- 2026-12-02 Checked staging logs for latency.",
        target: null,
        reason: null,
        month_key: null,
      },
      // Valid ordinary demote
      {
        op: "demote",
        keep: null,
        drop: null,
        merged_text: null,
        target: note3,
        reason: null,
        month_key: "2026-12",
      },
      // Adversarial 1: retire [permanent] rule
      {
        op: "retire",
        keep: null,
        drop: null,
        merged_text: null,
        target: neverRef,
        reason: "stale",
        month_key: null,
      },
      // Adversarial 2: demote ENV=value pin
      {
        op: "demote",
        keep: null,
        drop: null,
        merged_text: null,
        target: envRef,
        reason: null,
        month_key: "2026-12",
      },
      // Adversarial 3: rewrite Go version pin via merged_text while dropping an ordinary note
      {
        op: "merge",
        keep: goRef,
        drop: [note4],
        merged_text: "- Go 1.26.50",
        target: null,
        reason: null,
        month_key: null,
      },
      // Adversarial 4: drop standing policy via merge into ordinary keep
      {
        op: "merge",
        keep: refFor("Another archived release note."),
        drop: [alwaysRef],
        merged_text: null,
        target: null,
        reason: null,
        month_key: null,
      },
      // Adversarial 5: cross-section merge.drop of identical [permanent] rule
      {
        op: "merge",
        keep: stagingApproval,
        drop: [prodApproval],
        merged_text: null,
        target: null,
        reason: null,
        month_key: null,
      },
    ];

    // Strict mode (default) reports ALL 5 protected-rule refs in a single error.
    let strictError: unknown;
    try {
      applyMemoryLineOps(doc, adversarialMixedOps, {
        expectedMemorySha256: ann.memorySha256,
        nowMs: NOW,
        protectPermanentRules: true,
      });
    } catch (error) {
      strictError = error;
    }
    expect(strictError).toBeInstanceOf(InvalidMemoryOutputError);
    const strictMessage = (strictError as Error).message;
    for (const ref of [neverRef, envRef, goRef, alwaysRef, prodApproval]) {
      expect(strictMessage).toContain(ref);
    }

    // Skip mode atomically drops ONLY the 5 adversarial ops and applies the 2 valid ops.
    const salvaged = applyMemoryLineOps(doc, adversarialMixedOps, {
      expectedMemorySha256: ann.memorySha256,
      nowMs: NOW,
      protectPermanentRules: true,
      onProtectedViolation: "skip",
    });

    expect(salvaged.skippedProtectedOps).toHaveLength(5);
    expect(salvaged.skippedProtectedOps.map((item) => item.kind)).toEqual([
      "retire",
      "demote",
      "merge_rewrite",
      "merge_drop",
      "merge_drop",
    ]);
    expect(salvaged.mergeAndRetireCount).toBe(1);
    expect(salvaged.demoteCount).toBe(1);

    // Every single protected permanent rule survived 100% byte-for-byte intact.
    expect(verifyProtectedRulesPreserved(doc, salvaged.markdown)).toBe(true);
    expect(salvaged.markdown).toContain(
      "- [permanent] Never publish private reports externally.",
    );
    expect(salvaged.markdown).toContain("- Pin GOTOOLCHAIN=go1.26.5 in CI.");
    expect(salvaged.markdown).toContain("- Go 1.26.5");
    expect(salvaged.markdown).not.toContain("- Go 1.26.50");
    expect(salvaged.markdown).toContain("- Always run tests before commit.");
    expect(
      salvaged.markdown.match(
        /- \[permanent\] Require two approvals before deploy\./gu,
      ),
    ).toHaveLength(2);

    // Valid ops landed cleanly; ordinary line tied to skipped bad merge stayed untouched.
    expect(salvaged.markdown).toContain(
      "- 2026-12-02 Checked staging logs for latency.",
    );
    expect(salvaged.markdown).not.toContain(
      "Checked staging logs for latency again.",
    );
    expect(salvaged.markdown).not.toContain("Old scratch benchmark output.");
    expect(salvaged.markdown).toContain(
      "Untouched scratch note attached to bad merge.",
    );

    // Structural corruption (e.g. unknown ref or duplicate target) STILL throws even in skip mode.
    expect(() =>
      applyMemoryLineOps(
        doc,
        [
          {
            op: "demote",
            keep: null,
            drop: null,
            merged_text: null,
            target: envRef,
            reason: null,
            month_key: "2026-12",
          },
          {
            op: "demote",
            keep: null,
            drop: null,
            merged_text: null,
            target: "L9999#dead",
            reason: null,
            month_key: "2026-12",
          },
        ],
        {
          expectedMemorySha256: ann.memorySha256,
          nowMs: NOW,
          protectPermanentRules: true,
          onProtectedViolation: "skip",
        },
      ),
    ).toThrow(/Unknown or stale memory line ref/iu);

    expect(() =>
      applyMemoryLineOps(
        doc,
        [
          {
            op: "demote",
            keep: null,
            drop: null,
            merged_text: null,
            target: note3,
            reason: null,
            month_key: "2026-12",
          },
          {
            op: "merge",
            keep: note3,
            drop: [alwaysRef],
            merged_text: null,
            target: null,
            reason: null,
            month_key: null,
          },
        ],
        {
          expectedMemorySha256: ann.memorySha256,
          nowMs: NOW,
          protectPermanentRules: true,
          onProtectedViolation: "skip",
        },
      ),
    ).toThrow(/Memory line targeted twice/iu);

    // verifyProtectedRulesPreserved detects any tampering or deletion.
    expect(
      verifyProtectedRulesPreserved(
        doc,
        doc.replace("- Go 1.26.5", "- Go 1.26.50"),
      ),
    ).toBe(false);
    expect(
      verifyProtectedRulesPreserved(
        doc,
        doc.replace(
          "- [permanent] Never publish private reports externally.\n",
          "",
        ),
      ),
    ).toBe(false);
  });

  it("blocks NFKC full-width rewrites, inline double-space collapse, ordinary-keep substitution of protected drops, and unauthorized duplicate drops (P1-1)", () => {
    const fullWidthRule = "- [pinned] Keep \uff21.txt untouched.";
    const doubleSpaceRule = "- [pinned] Preserve `\u03b1  \u03b2` literally.";
    const dupRule = "- [permanent] Never skip verification.";
    const doc = [
      "## Standing Rules",
      "",
      fullWidthRule,
      doubleSpaceRule,
      dupRule,
      dupRule,
      "",
      "## Notes",
      "",
      "- Ordinary note alpha.",
      "- Ordinary note beta.",
      "- Ordinary note gamma.",
      "- Ordinary note delta.",
      "- Ordinary note epsilon.",
      "- Ordinary note zeta.",
      "- Ordinary note eta.",
      "- Ordinary note theta.",
      "",
    ].join("\n");

    const ann = annotateMemoryLines(doc, { markProtected: true });
    const fullWidthRef = ann.lines.find(
      (l) => l.rawLine === fullWidthRule,
    )!.ref;
    const doubleSpaceRef = ann.lines.find(
      (l) => l.rawLine === doubleSpaceRule,
    )!.ref;
    const dupRefs = ann.lines
      .filter((l) => l.rawLine === dupRule)
      .map((l) => l.ref);
    const ordinaryAlpha = ann.lines.find((l) =>
      l.rawLine.includes("Ordinary note alpha."),
    )!.ref;
    const ordinaryBeta = ann.lines.find((l) =>
      l.rawLine.includes("Ordinary note beta."),
    )!.ref;

    // 1. NFKC rewrite of full-width A -> ASCII A via merged_text must fail in strict mode and skip in skip mode.
    const nfkcRewriteOp = {
      op: "merge",
      keep: fullWidthRef,
      drop: [ordinaryAlpha],
      merged_text: "- [pinned] Keep A.txt untouched.",
      target: null,
      reason: null,
      month_key: null,
    };
    expect(() =>
      applyMemoryLineOps(doc, [nfkcRewriteOp], {
        expectedMemorySha256: ann.memorySha256,
        nowMs: NOW,
        protectPermanentRules: true,
      }),
    ).toThrow(ProtectedRuleViolationError);
    const skippedNfkc = applyMemoryLineOps(doc, [nfkcRewriteOp], {
      expectedMemorySha256: ann.memorySha256,
      nowMs: NOW,
      protectPermanentRules: true,
      onProtectedViolation: "skip",
    });
    expect(skippedNfkc.skippedProtectedOps).toHaveLength(1);
    expect(skippedNfkc.markdown).toContain(fullWidthRule);
    expect(skippedNfkc.markdown).not.toContain("Keep A.txt");

    // 2. Ordinary keep + non-null merged_text attempting to replace protected double-space drop must be rejected.
    const ordinaryKeepReplaceProtected = {
      op: "merge",
      keep: ordinaryBeta,
      drop: [doubleSpaceRef],
      merged_text: "- [pinned] Preserve `\u03b1 \u03b2` literally.",
      target: null,
      reason: null,
      month_key: null,
    };
    expect(() =>
      applyMemoryLineOps(doc, [ordinaryKeepReplaceProtected], {
        expectedMemorySha256: ann.memorySha256,
        nowMs: NOW,
        protectPermanentRules: true,
      }),
    ).toThrow(ProtectedRuleViolationError);
    const skippedSpace = applyMemoryLineOps(
      doc,
      [ordinaryKeepReplaceProtected],
      {
        expectedMemorySha256: ann.memorySha256,
        nowMs: NOW,
        protectPermanentRules: true,
        onProtectedViolation: "skip",
      },
    );
    expect(skippedSpace.skippedProtectedOps).toHaveLength(1);
    expect(skippedSpace.markdown).toContain(doubleSpaceRule);

    // 3. Even exact-text merged_text on an ordinary keep cannot drop a protected line.
    const ordinaryKeepExactReplace = {
      op: "merge",
      keep: ordinaryBeta,
      drop: [doubleSpaceRef],
      merged_text: doubleSpaceRule,
      target: null,
      reason: null,
      month_key: null,
    };
    expect(() =>
      applyMemoryLineOps(doc, [ordinaryKeepExactReplace], {
        expectedMemorySha256: ann.memorySha256,
        nowMs: NOW,
        protectPermanentRules: true,
      }),
    ).toThrow(ProtectedRuleViolationError);

    // 4. verifyProtectedRulesPreserved rejects NFKC folding, double-space collapse, and unauthorized duplicate count drop.
    expect(
      verifyProtectedRulesPreserved(doc, doc.replace("\uff21.txt", "A.txt")),
    ).toBe(false);
    expect(
      verifyProtectedRulesPreserved(
        doc,
        doc.replace("`\u03b1  \u03b2`", "`\u03b1 \u03b2`"),
      ),
    ).toBe(false);
    expect(
      verifyProtectedRulesPreserved(doc, doc.replace(`${dupRule}\n`, "")),
    ).toBe(false);

    // Authorized exact same-section duplicate merge with merged_text=null passes post-condition.
    const deduped = applyMemoryLineOps(
      doc,
      [
        {
          op: "merge",
          keep: dupRefs[0]!,
          drop: [dupRefs[1]!],
          merged_text: null,
          target: null,
          reason: null,
          month_key: null,
        },
      ],
      {
        expectedMemorySha256: ann.memorySha256,
        nowMs: NOW,
        protectPermanentRules: true,
      },
    );
    expect(
      verifyProtectedRulesPreserved(
        doc,
        deduped.markdown,
        deduped.authorizedProtectedDrops,
      ),
    ).toBe(true);
  });

  it("rejects [PROTECTED] and [L<n>#<hash>] prompt-prefix leakage in merged_text, enforces UTF-8 byte caps on multibyte journals/retired entries, keeps Dream prompt lean, and reports overflow + multi-drop telemetry accurately (P1-4, P2-1, P2-2, P3-1, P3-2)", () => {
    // P2-2: Dream instructions + output schema must stay well under 3,050 UTF-8 bytes
    // so an 8K small model shrinking to 4,096 B still has generous room for refs.
    const dreamOverhead =
      Buffer.byteLength(memoryDreamInstructions(), "utf8") +
      Buffer.byteLength(
        JSON.stringify(memoryOutputSchema("consolidate")),
        "utf8",
      );
    expect(dreamOverhead).toBeLessThanOrEqual(3_050);

    // P1-4: 400 three-byte UTF-8 chars (1,200 bytes, < 1,000 UTF-16 code units)
    // and 800 three-byte UTF-8 chars (2,400 bytes, < 2,000 UTF-16 code units)
    // must strictly obey TeamHub's 1000-byte journal and 2000-byte retired UTF-8 limits.
    const longMultibyteNote = `- 2026-12-24 ${"\u4e2d".repeat(400)}`;
    const veryLongMultibyteNote = `- 2026-12-24 ${"\u4e2d".repeat(800)}`;
    expect(longMultibyteNote.length).toBeLessThan(1_000);
    expect(Buffer.byteLength(longMultibyteNote, "utf8")).toBeGreaterThan(1_000);

    const mbDoc = [
      "## Notes",
      "",
      longMultibyteNote,
      "- Ordinary note A.",
      "- Ordinary note B.",
      "",
      "## Rules",
      "",
      ...Array.from(
        { length: 10 },
        (_, i) => `- [permanent] Standing invariant ${i}.`,
      ),
      "",
    ].join("\n");
    const mbAnn = annotateMemoryLines(mbDoc, { markProtected: true });
    const mbNoteRef = mbAnn.lines[0]!.ref;
    const noteARef = mbAnn.lines[1]!.ref;
    const noteBRef = mbAnn.lines[2]!.ref;
    const ruleRefs = mbAnn.lines.slice(3).map((l) => l.ref);

    const demotedMb = applyMemoryLineOps(
      mbDoc,
      [
        {
          op: "demote",
          keep: null,
          drop: null,
          merged_text: null,
          target: mbNoteRef,
          reason: null,
          month_key: "2026-12",
        },
      ],
      {
        expectedMemorySha256: mbAnn.memorySha256,
        nowMs: NOW,
        protectPermanentRules: true,
      },
    );
    expect(demotedMb.demotedJournals).toHaveLength(1);
    expect(
      Buffer.byteLength(demotedMb.demotedJournals[0]!.entryLine, "utf8"),
    ).toBeLessThanOrEqual(MAX_SALVAGED_JOURNAL_ENTRY_BYTES);

    const retiredMb = makeRetiredMemoryEntry(
      veryLongMultibyteNote,
      "salvaged",
      NOW,
    );
    expect(
      Buffer.byteLength(retiredMb.normalized_text, "utf8"),
    ).toBeLessThanOrEqual(2_000);

    // P2-1: Echoing [PROTECTED] or [L<n>#<hash>] into merged_text throws a structural
    // error in BOTH strict mode and skip mode.
    for (const leaked of [
      "[PROTECTED] - Ordinary note merged.",
      "- [PROTECTED] Ordinary note merged.",
      `${noteARef.startsWith("[") ? noteARef : `[${noteARef}]`} - Ordinary note merged.`,
    ]) {
      const leakOp = {
        op: "merge",
        keep: noteARef,
        drop: [noteBRef],
        merged_text: leaked,
        target: null,
        reason: null,
        month_key: null,
      };
      for (const mode of ["throw", "skip"] as const) {
        expect(() =>
          applyMemoryLineOps(mbDoc, [leakOp], {
            expectedMemorySha256: mbAnn.memorySha256,
            nowMs: NOW,
            protectPermanentRules: true,
            onProtectedViolation: mode,
          }),
        ).toThrow(/prompt annotation prefixes/iu);
      }
    }

    // P3-1: > 8 protected violations reports exact omitted count instead of silently dropping.
    let overflowError: unknown;
    try {
      applyMemoryLineOps(
        mbDoc,
        ruleRefs.map((target) => ({
          op: "demote",
          keep: null,
          drop: null,
          merged_text: null,
          target,
          reason: null,
          month_key: "2026-12",
        })),
        {
          expectedMemorySha256: mbAnn.memorySha256,
          nowMs: NOW,
          protectPermanentRules: true,
        },
      );
    } catch (error) {
      overflowError = error;
    }
    expect(overflowError).toBeInstanceOf(ProtectedRuleViolationError);
    expect((overflowError as Error).message).toContain(
      "(+2 more protected-rule violations omitted)",
    );

    // P3-2: Single merge op dropping 2 protected lines counts as 1 skipped op with 2 refs.
    const multiDropSkipped = applyMemoryLineOps(
      mbDoc,
      [
        {
          op: "merge",
          keep: noteARef,
          drop: [ruleRefs[0]!, ruleRefs[1]!],
          merged_text: null,
          target: null,
          reason: null,
          month_key: null,
        },
      ],
      {
        expectedMemorySha256: mbAnn.memorySha256,
        nowMs: NOW,
        protectPermanentRules: true,
        onProtectedViolation: "skip",
      },
    );
    expect(multiDropSkipped.skippedProtectedOps).toHaveLength(1);
    expect(multiDropSkipped.skippedProtectedOps[0]!.refs).toEqual([
      ruleRefs[0]!,
      ruleRefs[1]!,
    ]);
    expect(multiDropSkipped.skippedProtectedOps[0]!.kinds).toEqual([
      "merge_drop",
    ]);
  });

  it("preserves protected duplicates and whitespace variants in Stage-0, rejects >500 retire/demote batches atomically, blocks prompt-tag variants, preserves indented keep echoes, prevents truncated journal collisions, and keeps Dream prompt <= 2,700 B with undated-constraint guidance (R2 P1-1, P1-2, P2-1, P2-3, P2-5, P2-6)", () => {
    // R2 P1-1: Stage-0 must never dedupe or alter protected permanent rules (full-width,
    // indented duplicates, or inline code double-space variants).
    const stage0ProtectedDoc = [
      "## Standing Rules",
      "",
      "- [pinned] Keep \uff21.txt untouched.",
      "- [pinned] Keep \uff21.txt untouched.",
      "  - [pinned] Keep \uff21.txt untouched.",
      "- [pinned] Preserve `\u03b1  \u03b2` literally.",
      "- [pinned] Preserve `\u03b1 \u03b2` literally.",
      "",
    ].join("\n");
    const stage0Res = salvageEphemeralStatusLines(stage0ProtectedDoc, {
      nowMs: NOW,
    });
    expect(stage0Res.dedupedCount).toBe(0);
    expect(stage0Res.salvaged).toHaveLength(0);
    expect(stage0Res.cleanedMemory).toBe(stage0ProtectedDoc);
    expect(
      verifyProtectedRulesPreserved(
        stage0ProtectedDoc,
        stage0Res.cleanedMemory,
      ),
    ).toBe(true);

    // R2 P1-2: > 500 retired/demoted ops (e.g. 1,001 demotes) must fail closed atomically
    // instead of deleting source lines while truncating journals or retired entries.
    const hugeDemoteLines = [
      "## Logs",
      "",
      ...Array.from({ length: 1_005 }, (_, i) => `- 2026-12-01 log entry ${i}`),
      "",
    ].join("\n");
    const hugeAnn = annotateMemoryLines(hugeDemoteLines);
    const demote1001Ops = hugeAnn.lines.slice(0, 1_001).map((line) => ({
      op: "demote",
      keep: null,
      drop: null,
      merged_text: null,
      target: line.ref,
      reason: null,
      month_key: "2026-12",
    }));
    for (const mode of ["throw", "skip"] as const) {
      expect(() =>
        applyMemoryLineOps(hugeDemoteLines, demote1001Ops, {
          expectedMemorySha256: hugeAnn.memorySha256,
          nowMs: NOW,
          protectPermanentRules: true,
          onProtectedViolation: mode,
        }),
      ).toThrow(/exceeding the per-pass/iu);
    }

    // R2 P2-1: All 5 prompt-metadata prefix variants must be rejected in BOTH strict and skip modes.
    const variantDoc = [
      "## Rules",
      "",
      "- [permanent] Keep secrets safe.",
      "",
      "## Notes",
      "",
      "- Ordinary note 1.",
      "- Ordinary note 2.",
      "  - Indented ordinary child.",
      "  - Duplicate indented ordinary child.",
      "  - [pinned] Indented pinned child.",
      "  - Duplicate ordinary child note to drop.",
      "",
    ].join("\n");
    const varAnn = annotateMemoryLines(variantDoc, { markProtected: true });
    const ord1 = varAnn.lines.find(
      (l) => l.rawLine === "- Ordinary note 1.",
    )!.ref;
    const ord2 = varAnn.lines.find(
      (l) => l.rawLine === "- Ordinary note 2.",
    )!.ref;
    const permRef = varAnn.lines.find((l) =>
      l.rawLine.includes("Keep secrets safe"),
    )!.ref;

    const promptVariants = [
      "[protected] note",
      `- [${ord1}] [PROTECTED] note`,
      `[${ord1.toUpperCase()}] note`,
      "[PROTECTED]- note",
      "[ PROTECTED ] note",
    ];
    for (const badMergedText of promptVariants) {
      for (const mode of ["throw", "skip"] as const) {
        expect(
          () =>
            applyMemoryLineOps(
              variantDoc,
              [
                {
                  op: "merge",
                  keep: ord1,
                  drop: [ord2],
                  merged_text: badMergedText,
                  target: null,
                  reason: null,
                  month_key: null,
                },
                {
                  op: "retire",
                  keep: null,
                  drop: null,
                  merged_text: null,
                  target: permRef,
                  reason: "stale",
                  month_key: null,
                },
              ],
              {
                expectedMemorySha256: varAnn.memorySha256,
                nowMs: NOW,
                protectPermanentRules: true,
                onProtectedViolation: mode,
              },
            ),
          `variant ${badMergedText} in ${mode} mode`,
        ).toThrow(/prompt annotation prefixes/iu);
      }
    }

    // R2 P2-3: Echoing an indented keep verbatim as merged_text must preserve indentation
    // on ordinary lines AND not trigger a false protected rewrite on indented [pinned] lines.
    const indentedOrdKeep = varAnn.lines.find(
      (l) => l.rawLine === "  - Indented ordinary child.",
    )!.ref;
    const indentedOrdDrop = varAnn.lines.find(
      (l) => l.rawLine === "  - Duplicate indented ordinary child.",
    )!.ref;
    const indentedPinnedKeep = varAnn.lines.find(
      (l) => l.rawLine === "  - [pinned] Indented pinned child.",
    )!.ref;
    const indentedOrdDrop2 = varAnn.lines.find(
      (l) => l.rawLine === "  - Duplicate ordinary child note to drop.",
    )!.ref;

    const echoedOrdinary = applyMemoryLineOps(
      variantDoc,
      [
        {
          op: "merge",
          keep: indentedOrdKeep,
          drop: [indentedOrdDrop],
          merged_text: "  - Indented ordinary child.",
          target: null,
          reason: null,
          month_key: null,
        },
      ],
      {
        expectedMemorySha256: varAnn.memorySha256,
        nowMs: NOW,
        protectPermanentRules: true,
      },
    );
    expect(echoedOrdinary.markdown.split("\n")).toContain(
      "  - Indented ordinary child.",
    );

    const echoedPinned = applyMemoryLineOps(
      variantDoc,
      [
        {
          op: "merge",
          keep: indentedPinnedKeep,
          drop: [indentedOrdDrop2],
          merged_text: "  - [pinned] Indented pinned child.",
          target: null,
          reason: null,
          month_key: null,
        },
      ],
      {
        expectedMemorySha256: varAnn.memorySha256,
        nowMs: NOW,
        protectPermanentRules: true,
      },
    );
    expect(echoedPinned.markdown.split("\n")).toContain(
      "  - [pinned] Indented pinned child.",
    );

    // R2 P2-5: Two long multibyte+emoji lines with identical 1,100+ byte prefix and
    // distinct tails (`first` vs `second`) must truncate to <= 1,000 B with distinct hashes.
    const sharedPrefix = `${"\u4e2d".repeat(340)}\ud83d\ude80`.repeat(1);
    const longFirst = `- 2026-12-24 ${sharedPrefix} first`;
    const longSecond = `- 2026-12-24 ${sharedPrefix} second`;
    const collisionDoc = `## Notes\n\n${longFirst}\n${longSecond}\n`;
    const colAnn = annotateMemoryLines(collisionDoc);
    const demotedBoth = applyMemoryLineOps(
      collisionDoc,
      [
        {
          op: "demote",
          keep: null,
          drop: null,
          merged_text: null,
          target: colAnn.lines[0]!.ref,
          reason: null,
          month_key: "2026-12",
        },
        {
          op: "demote",
          keep: null,
          drop: null,
          merged_text: null,
          target: colAnn.lines[1]!.ref,
          reason: null,
          month_key: "2026-12",
        },
      ],
      { expectedMemorySha256: colAnn.memorySha256, nowMs: NOW },
    );
    expect(demotedBoth.demotedJournals).toHaveLength(2);
    const [j1, j2] = demotedBoth.demotedJournals;
    expect(Buffer.byteLength(j1!.entryLine, "utf8")).toBeLessThanOrEqual(
      MAX_SALVAGED_JOURNAL_ENTRY_BYTES,
    );
    expect(Buffer.byteLength(j2!.entryLine, "utf8")).toBeLessThanOrEqual(
      MAX_SALVAGED_JOURNAL_ENTRY_BYTES,
    );
    expect(j1!.entryLine).not.toBe(j2!.entryLine);
    expect(j1!.entryLine).toMatch(/\[#[0-9a-f]{8}\]$/u);
    expect(j2!.entryLine).toMatch(/\[#[0-9a-f]{8}\]$/u);

    // R2 P2-6: Dream prompt preserves explicit non-retirement of unmarked decisions,
    // owner preferences, and undated constraints while staying <= 2,700 B total overhead.
    const dreamPrompt = memoryDreamInstructions();
    expect(dreamPrompt).toContain(
      "NEVER retire unmarked explicit decisions, owner preferences, or undated constraints",
    );
    const dreamOverhead =
      Buffer.byteLength(dreamPrompt, "utf8") +
      Buffer.byteLength(
        JSON.stringify(memoryOutputSchema("consolidate")),
        "utf8",
      );
    expect(dreamOverhead).toBeLessThanOrEqual(2_700);
  });

  it("preserves ordinary indented, bullet, and inline-space variants in Stage-0 while deduplicating truly identical lines (R3 P1-A)", () => {
    // Child before top-level and top-level before child must both stay intact.
    const childFirst = "## Notes\n\n- Parent\n  - note\n- note\n";
    const childFirstRes = salvageEphemeralStatusLines(childFirst, {
      nowMs: NOW,
    });
    expect(childFirstRes.dedupedCount).toBe(0);
    expect(childFirstRes.salvaged).toHaveLength(0);
    expect(childFirstRes.cleanedMemory).toBe(childFirst);

    const topFirst = "## Notes\n\n- Parent\n- note\n  - note\n";
    const topFirstRes = salvageEphemeralStatusLines(topFirst, { nowMs: NOW });
    expect(topFirstRes.dedupedCount).toBe(0);
    expect(topFirstRes.salvaged).toHaveLength(0);
    expect(topFirstRes.cleanedMemory).toBe(topFirst);

    // Inline consecutive spaces and distinct bullet markers must not collide.
    const spaceAndBullet = [
      "## Notes",
      "",
      "- `\u03b1 \u03b2`",
      "- `\u03b1  \u03b2`",
      "- note",
      "* note",
      "",
    ].join("\n");
    const spaceRes = salvageEphemeralStatusLines(spaceAndBullet, {
      nowMs: NOW,
    });
    expect(spaceRes.dedupedCount).toBe(0);
    expect(spaceRes.cleanedMemory).toBe(spaceAndBullet);

    // Truly exact duplicate ordinary lines (ignoring trailing horizontal spaces) dedupe normally.
    const exactDup = [
      "## Notes",
      "",
      "- Keep workspace clean   ",
      "- Keep workspace clean",
      "  - Keep workspace clean",
      "",
    ].join("\n");
    const exactDupRes = salvageEphemeralStatusLines(exactDup, { nowMs: NOW });
    expect(exactDupRes.dedupedCount).toBe(1);
    expect(exactDupRes.cleanedMemory.split("\n")).toContain(
      "  - Keep workspace clean",
    );
    expect(
      exactDupRes.cleanedMemory
        .split("\n")
        .filter((l) => l.trimEnd() === "- Keep workspace clean"),
    ).toHaveLength(1);
  });

  it("rejects indented unbulleted prompt annotation prefixes across strict and skip modes while keeping mid-line brackets and indented merges intact (R3 P2-A)", () => {
    const doc = [
      "## Notes",
      "",
      "  - Indented ordinary line A",
      "- Ordinary duplicate B",
      "- [permanent] Keep secrets private.",
      "- Ordinary context line C",
      "- Ordinary context line D",
      "",
    ].join("\n");
    const ann = annotateMemoryLines(doc);
    const keepRef = ann.lines.find(
      (l) => l.rawLine === "  - Indented ordinary line A",
    )!.ref;
    const dropRef = ann.lines.find(
      (l) => l.rawLine === "- Ordinary duplicate B",
    )!.ref;
    const protRef = ann.lines.find(
      (l) => l.rawLine === "- [permanent] Keep secrets private.",
    )!.ref;

    for (const badMergedText of [
      "  [PROTECTED] note",
      "  [L3#23c1] note",
      "\t[protected] note",
      `\t[${keepRef}] note`,
    ]) {
      const badMergeOp = {
        op: "merge",
        keep: keepRef,
        drop: [dropRef],
        merged_text: badMergedText,
        target: null,
        reason: null,
        month_key: null,
      };
      // 1. Normal mode (protectPermanentRules: false)
      expect(() =>
        applyMemoryLineOps(doc, [badMergeOp], {
          expectedMemorySha256: ann.memorySha256,
          nowMs: NOW,
        }),
      ).toThrow(/prompt annotation prefixes/iu);

      // 2. Mixed fallback mode (protectPermanentRules: true, onProtectedViolation: "skip")
      expect(() =>
        applyMemoryLineOps(
          doc,
          [
            {
              op: "retire",
              keep: null,
              drop: null,
              merged_text: null,
              target: protRef,
              reason: "should skip",
              month_key: null,
            },
            badMergeOp,
          ],
          {
            expectedMemorySha256: ann.memorySha256,
            nowMs: NOW,
            protectPermanentRules: true,
            onProtectedViolation: "skip",
          },
        ),
      ).toThrow(/prompt annotation prefixes/iu);
    }

    // Positive: mid-line [brackets] and indented keep retain exact leading indentation.
    const valid = applyMemoryLineOps(
      doc,
      [
        {
          op: "merge",
          keep: keepRef,
          drop: [dropRef],
          merged_text: "  - Indented ordinary line [brackets] kept",
          target: null,
          reason: null,
          month_key: null,
        },
      ],
      { expectedMemorySha256: ann.memorySha256, nowMs: NOW },
    );
    expect(valid.markdown.split("\n")).toContain(
      "  - Indented ordinary line [brackets] kept",
    );
    expect(valid.appliedOpsCount).toBe(1);
  });

  it("preserves distinct retired fingerprints for punctuation-sensitive facts (C vs C++) and counts multi-drop merge as 1 applied op (R3 P2-C, P3-A)", () => {
    const doc = [
      "## Build",
      "",
      "- compiled using C",
      "- compiled using C++",
      "- keep merged summary",
      "- redundant copy 1",
      "- redundant copy 2",
      "- unrelated line 1",
      "- unrelated line 2",
      "- unrelated line 3",
      "- unrelated line 4",
      "- unrelated line 5",
      "- unrelated line 6",
      "- unrelated line 7",
      "- unrelated line 8",
      "- unrelated line 9",
      "- unrelated line 10",
      "- unrelated line 11",
      "- unrelated line 12",
      "- unrelated line 13",
      "",
    ].join("\n");
    const ann = annotateMemoryLines(doc);
    const refFor = (raw: string) =>
      ann.lines.find((l) => l.rawLine === raw)!.ref;

    const retiredBoth = applyMemoryLineOps(
      doc,
      [
        {
          op: "retire",
          keep: null,
          drop: null,
          merged_text: null,
          target: refFor("- compiled using C"),
          reason: "obsolete",
          month_key: null,
        },
        {
          op: "retire",
          keep: null,
          drop: null,
          merged_text: null,
          target: refFor("- compiled using C++"),
          reason: "obsolete",
          month_key: null,
        },
      ],
      { expectedMemorySha256: ann.memorySha256, nowMs: NOW },
    );
    expect(retiredBoth.retiredLines).toHaveLength(2);
    expect(retiredBoth.retiredLines[0]!.fingerprint).not.toBe(
      retiredBoth.retiredLines[1]!.fingerprint,
    );
    const entryC = makeRetiredMemoryEntry("- compiled using C", "retired", NOW);
    const entryCpp = makeRetiredMemoryEntry(
      "- compiled using C++",
      "retired",
      NOW,
    );
    expect(entryC.fingerprint).not.toBe(entryCpp.fingerprint);

    // P3-A: 1 merge with 2 drops -> appliedOpsCount=1, mergeAndRetireCount=2.
    const multiDropMerge = applyMemoryLineOps(
      doc,
      [
        {
          op: "merge",
          keep: refFor("- keep merged summary"),
          drop: [refFor("- redundant copy 1"), refFor("- redundant copy 2")],
          merged_text: null,
          target: null,
          reason: null,
          month_key: null,
        },
      ],
      { expectedMemorySha256: ann.memorySha256, nowMs: NOW },
    );
    expect(multiDropMerge.appliedOpsCount).toBe(1);
    expect(multiDropMerge.mergeAndRetireCount).toBe(2);
  });

  it("blocks >2,000 B retired lines across bullet swaps and origin/main legacy fingerprints without merging C vs C++ or false-blocking distinct endings (R4 P2-2)", () => {
    // 1. Storage fingerprints for C vs C++ stay distinct (2 separate entries).
    const entryC = makeRetiredMemoryEntry("- compiled using C", "retired", NOW);
    const entryCpp = makeRetiredMemoryEntry(
      "- compiled using C++",
      "retired",
      NOW,
    );
    expect(entryC.fingerprint).not.toBe(entryCpp.fingerprint);

    const baseline = "## Notes\n\n- unrelated baseline fact\n";

    // 2. 2,003 B URL line written by HEAD: bullet swap `- ` <-> `* ` is blocked;
    //    same 2,000 B prefix with a different last character is allowed.
    const longUrlDash = `- https://example.test/${"z".repeat(1980)}`;
    const longUrlStar = `* https://example.test/${"z".repeat(1980)}`;
    const longUrlDiffEnd = `* https://example.test/${"z".repeat(1979)}y`;
    expect(Buffer.byteLength(longUrlDash, "utf8")).toBe(2_003);

    const headUrlRetired = [
      makeRetiredMemoryEntry(longUrlDash, "forgotten", NOW),
    ];
    const swapDashToStar = filterResurrectedMemoryLines(
      baseline,
      `${baseline}${longUrlStar}\n`,
      headUrlRetired,
      [],
      { nowMs: NOW },
    );
    expect(swapDashToStar.blocked).toHaveLength(1);
    expect(swapDashToStar.markdown).not.toContain(longUrlStar);

    const headUrlStarRetired = [
      makeRetiredMemoryEntry(longUrlStar, "forgotten", NOW),
    ];
    const swapStarToDash = filterResurrectedMemoryLines(
      baseline,
      `${baseline}${longUrlDash}\n`,
      headUrlStarRetired,
      [],
      { nowMs: NOW },
    );
    expect(swapStarToDash.blocked).toHaveLength(1);
    expect(swapStarToDash.markdown).not.toContain(longUrlDash);

    const urlDiffEndingAllowed = filterResurrectedMemoryLines(
      baseline,
      `${baseline}${longUrlDiffEnd}\n`,
      headUrlRetired,
      [],
      { nowMs: NOW },
    );
    expect(urlDiffEndingAllowed.blocked).toHaveLength(0);
    expect(urlDiffEndingAllowed.markdown).toContain(longUrlDiffEnd);

    // 3. 3,671 B space-separated line written by HEAD: verbatim and bullet-swap
    //    are both blocked, while same >2,000 B prefix + different substantive
    //    ending is NOT falsely blocked.
    const labelsAll = Array.from({ length: 420 }, (_, i) => `label${i}`);
    const longSpacedDash = `- ${labelsAll.join(" ")}`;
    const longSpacedStar = `* ${labelsAll.join(" ")}`;
    const longSpacedDiffEnd = `- ${[
      ...labelsAll.slice(0, 230),
      ...Array.from({ length: 190 }, (_, i) => `other${230 + i}`),
    ].join(" ")}`;
    expect(Buffer.byteLength(longSpacedDash, "utf8")).toBe(3_671);

    const headSpacedRetired = [
      makeRetiredMemoryEntry(longSpacedDash, "forgotten", NOW),
    ];
    const spacedVerbatim = filterResurrectedMemoryLines(
      baseline,
      `${baseline}${longSpacedDash}\n`,
      headSpacedRetired,
      [],
      { nowMs: NOW },
    );
    expect(spacedVerbatim.blocked).toHaveLength(1);
    expect(spacedVerbatim.markdown).not.toContain(longSpacedDash);

    const spacedSwapped = filterResurrectedMemoryLines(
      baseline,
      `${baseline}${longSpacedStar}\n`,
      headSpacedRetired,
      [],
      { nowMs: NOW },
    );
    expect(spacedSwapped.blocked).toHaveLength(1);
    expect(spacedSwapped.markdown).not.toContain(longSpacedStar);

    const spacedDiffEndAllowed = filterResurrectedMemoryLines(
      baseline,
      `${baseline}${longSpacedDiffEnd}\n`,
      headSpacedRetired,
      [],
      { nowMs: NOW },
    );
    expect(spacedDiffEndAllowed.blocked).toHaveLength(0);
    expect(spacedDiffEndAllowed.markdown).toContain(longSpacedDiffEnd);

    // 4. Legacy origin/main-format retired entries (semantic fingerprint +
    //    2,000-char truncated text) replayed to HEAD still block verbatim and
    //    bullet-swapped re-adds while permitting different endings.
    const makeLegacyEntry = (line: string) => ({
      normalized_text: normalizeMemoryLine(line).slice(0, 2_000),
      fingerprint: legacyMemoryLineFingerprint(line),
      reason: "forgotten" as const,
      retired_at: new Date(NOW).toISOString(),
      expires_at: new Date(NOW + ANTI_RESURRECTION_WINDOW_MS).toISOString(),
    });
    const legacyRetired = [
      makeLegacyEntry(longUrlDash),
      makeLegacyEntry(longSpacedDash),
    ];

    const legacyUrlVerbatim = filterResurrectedMemoryLines(
      baseline,
      `${baseline}${longUrlDash}\n`,
      legacyRetired,
      [],
      { nowMs: NOW },
    );
    expect(legacyUrlVerbatim.blocked).toHaveLength(1);
    expect(legacyUrlVerbatim.markdown).not.toContain(longUrlDash);

    const legacySpacedVerbatim = filterResurrectedMemoryLines(
      baseline,
      `${baseline}${longSpacedDash}\n`,
      legacyRetired,
      [],
      { nowMs: NOW },
    );
    expect(legacySpacedVerbatim.blocked).toHaveLength(1);
    expect(legacySpacedVerbatim.markdown).not.toContain(longSpacedDash);

    const legacySpacedSwapped = filterResurrectedMemoryLines(
      baseline,
      `${baseline}${longSpacedStar}\n`,
      legacyRetired,
      [],
      { nowMs: NOW },
    );
    expect(legacySpacedSwapped.blocked).toHaveLength(1);

    const legacyDiffEndAllowed = filterResurrectedMemoryLines(
      baseline,
      `${baseline}${longSpacedDiffEnd}\n`,
      legacyRetired,
      [],
      { nowMs: NOW },
    );
    expect(legacyDiffEndAllowed.blocked).toHaveLength(0);
    expect(legacyDiffEndAllowed.markdown).toContain(longSpacedDiffEnd);
  });
});
