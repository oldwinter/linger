import { describe, expect, it, vi } from "vitest";
import {
  composeActivationFeatures,
  composeContextFeatures,
} from "../../../../src/agent/agent-features/compose.js";
import {
  applyExplicitForget,
  MemoryTurnGuard,
  reconcileSilentMemoryDeletions,
  type SilentDeleteEvent,
} from "../../../../src/agent/agent-features/agent-memory/guardrail.js";
import { createAgentMemoryFeature } from "../../../../src/agent/agent-features/agent-memory/feature.js";
import {
  applyMemoryEdits,
  extractExplicitForgetsFromEdits,
} from "../../../../src/agent/agent-features/agent-memory/sections.js";
import { createMemoryProjection } from "../../../../src/agent/agent-features/agent-memory/projection.js";
import { makeTestActivationView, makeTestFeatureContext } from "../fixtures.js";

const baseline = [
  "# Agent memory",
  "",
  "## Preferences",
  "",
  "- Prefer concise diffs.",
  "- Never push to origin.",
  "",
  "## Releases",
  "",
  "- Orchard ships lantern-482.",
  "",
].join("\n");

describe("Agent memory anti-silent-delete guardrail", () => {
  it("automatically restores silently deleted lines during section rewrites", () => {
    const edited = applyMemoryEdits(baseline, [
      {
        op: "replace",
        heading: "Preferences",
        content: "- Prefer concise diffs.\n- Run tests before commit.",
      },
    ]);
    const guarded = reconcileSilentMemoryDeletions(baseline, edited);
    expect(guarded.restored).toBe(true);
    expect(guarded.restoredEntries).toEqual([
      { section: "Preferences", line: "- Never push to origin." },
    ]);
    expect(guarded.markdown).toContain("- Run tests before commit.");
    expect(guarded.markdown).toContain("- Never push to origin.");
    expect(guarded.markdown).toContain("- Orchard ships lantern-482.");
  });

  it("automatically restores an entire section silently deleted without explicit forget", () => {
    const edited = applyMemoryEdits(baseline, [
      { op: "delete", heading: "Releases", content: "" },
    ]);
    const guarded = reconcileSilentMemoryDeletions(baseline, edited);
    expect(guarded.restored).toBe(true);
    expect(guarded.restoredHeadings).toEqual(["Releases"]);
    expect(guarded.markdown).toContain("## Releases");
    expect(guarded.markdown).toContain("- Orchard ships lantern-482.");
  });

  it("allows explicit forget of specific lines or an entire section without triggering restoration", () => {
    const edits = [
      {
        op: "forget",
        heading: "Preferences",
        content: "- Never push to origin.",
      },
      {
        op: "forget",
        heading: "Releases",
        content: "*",
      },
    ];
    const edited = applyMemoryEdits(baseline, edits);
    const explicitForgets = extractExplicitForgetsFromEdits(edits);
    const guarded = reconcileSilentMemoryDeletions(
      baseline,
      edited,
      explicitForgets,
    );
    expect(guarded.restored).toBe(false);
    expect(guarded.markdown).toContain("- Prefer concise diffs.");
    expect(guarded.markdown).not.toContain("- Never push to origin.");
    expect(guarded.markdown).not.toContain("## Releases");
  });

  it("supports direct applyExplicitForget for user/tool forget operations", () => {
    const result = applyExplicitForget(baseline, {
      forgottenLines: ["- Never push to origin."],
    });
    expect(result.removedEntries).toEqual([
      { section: "Preferences", line: "- Never push to origin." },
    ]);
    expect(result.markdown).not.toContain("- Never push to origin.");
    expect(result.markdown).toContain("- Prefer concise diffs.");
  });

  it("reconciles turn-level memory edits on run convergence, restores silent deletes, and records events", async () => {
    const events: SilentDeleteEvent[] = [];
    const logger = { log: vi.fn() };
    const guard = new MemoryTurnGuard({
      logger,
      onSilentDeleteRestored: (event) => events.push(event),
    });
    let fileContent = baseline;
    const memoryFileStore = {
      read: vi.fn(async () => fileContent),
      write: vi.fn(async (_agentId: string, next: string) => {
        fileContent = next;
      }),
    };
    const feature = createAgentMemoryFeature({
      agentMemory: {
        recordRun: vi.fn(async () => {}),
        wake: vi.fn(async () => {}),
      },
      agentMemoryProjection: {
        prepare: vi.fn(async () => ({
          summary: "index",
          mapping: {
            kind: "memory" as const,
            targetPath: "/workspace/agent-memory",
            access: "read_only" as const,
            inlineFiles: Object.freeze({
              "summary.md": "index",
              "MEMORY.md": baseline,
            }),
          },
        })),
      },
      memoryTurnGuard: guard,
      memoryFileStore,
    });

    const { context } = makeTestFeatureContext();
    const composedContext = composeContextFeatures({
      context,
      features: [feature],
    });
    const composedActivation = composeActivationFeatures({
      view: makeTestActivationView({ ref: context.ref }),
      features: [feature],
    });
    try {
      await composedActivation.prepare({
        newSession: true,
        signal: new AbortController().signal,
      });

      // Simulate an Agent turn silently deleting a durable line without `forget`.
      fileContent = baseline.replace("- Never push to origin.\n", "");
      composedContext.onRunTerminal({
        runId: "run-silent",
        terminal: { type: "succeeded" },
      });
      await vi.waitFor(() =>
        expect(memoryFileStore.write).toHaveBeenCalledTimes(1),
      );
      expect(fileContent).toContain("- Never push to origin.");
      expect(events).toHaveLength(1);
      expect(events[0]!.restoredCount).toBe(1);
      expect(logger.log).toHaveBeenCalledWith(
        "warn",
        "agent_memory.silent_delete_restored",
        expect.objectContaining({ restoredCount: 1 }),
      );
      const warnFields = logger.log.mock.calls.find(
        ([level, name]) =>
          level === "warn" && name === "agent_memory.silent_delete_restored",
      )?.[2] as Record<string, unknown> | undefined;
      expect(warnFields?.restoredLines).toBeUndefined();
      expect(JSON.stringify(warnFields)).not.toContain("Never push to origin");

      // Now authorize an explicit forget and remove the line: must stay removed.
      guard.recordExplicitForget(context.ref.agentId, {
        forgottenLines: ["- Never push to origin."],
      });
      fileContent = fileContent.replace("- Never push to origin.\n", "");
      composedContext.onRunTerminal({
        runId: "run-forget",
        terminal: { type: "succeeded" },
      });
      await Promise.resolve();
      await Promise.resolve();
      expect(memoryFileStore.write).toHaveBeenCalledTimes(1);
      expect(fileContent).not.toContain("- Never push to origin.");
    } finally {
      await composedActivation.release();
      await composedContext.release();
    }
  });

  it("projects deterministic monthly journals and rejects unsafe month keys", async () => {
    const projection = createMemoryProjection({
      read: async () => ({
        revision: 0,
        summary: "",
        memory: "",
        sessions: {},
        cursors: {},
        journals: {
          "2026-12":
            "# Work Journal 2026-12\n\n- 2026-12-04 [workitem #9] Done\n",
        },
      }),
      commit: vi.fn(),
    });
    const prepared = await projection.prepare(
      "agent-1",
      new AbortController().signal,
    );
    expect(prepared.mapping?.inlineFiles?.["journal/2026-12.md"]).toContain(
      "workitem #9",
    );

    const unsafeProjection = createMemoryProjection({
      read: async () => ({
        revision: 0,
        summary: "",
        memory: "",
        sessions: {},
        cursors: {},
        journals: {
          "../escape": "bad",
        },
      }),
      commit: vi.fn(),
    });
    await expect(
      unsafeProjection.prepare("agent-1", new AbortController().signal),
    ).rejects.toThrow("Invalid memory journal month key");
  });

  it("scopes explicit forgets per section so forgetting a line in one section cannot silently delete it from another", () => {
    const sharedBaseline = [
      "# Agent memory",
      "",
      "## Preferences",
      "",
      "- Never push to origin.",
      "- Prefer concise diffs.",
      "",
      "## Deployment",
      "",
      "- Never push to origin.",
      "- Tag releases on main.",
      "",
    ].join("\n");

    const edits = [
      {
        op: "forget",
        heading: "Preferences",
        content: "- Never push to origin.",
      },
      {
        op: "replace",
        heading: "Deployment",
        content: "- Tag releases on main.",
      },
    ];
    const edited = applyMemoryEdits(sharedBaseline, edits);
    const explicitForgets = extractExplicitForgetsFromEdits(edits);
    const guarded = reconcileSilentMemoryDeletions(
      sharedBaseline,
      edited,
      explicitForgets,
    );
    expect(guarded.restored).toBe(true);
    expect(guarded.restoredEntries).toEqual([
      { section: "Deployment", line: "- Never push to origin." },
    ]);
    // Stays forgotten in Preferences, restored in Deployment.
    const preferencesPart = guarded.markdown.split("## Deployment")[0]!;
    const deploymentPart = guarded.markdown.split("## Deployment")[1]!;
    expect(preferencesPart).not.toContain("- Never push to origin.");
    expect(deploymentPart).toContain("- Never push to origin.");

    // When Deployment keeps its copy and only Preferences forgets it, no duplicate is restored.
    const keptOther = applyMemoryEdits(sharedBaseline, [
      {
        op: "forget",
        heading: "Preferences",
        content: "- Never push to origin.",
      },
    ]);
    const clean = reconcileSilentMemoryDeletions(
      sharedBaseline,
      keptOther,
      extractExplicitForgetsFromEdits([
        {
          op: "forget",
          heading: "Preferences",
          content: "- Never push to origin.",
        },
      ]),
    );
    expect(clean.restored).toBe(false);
    expect(clean.markdown.match(/- Never push to origin\./gu)).toHaveLength(1);
  });

  it("serializes turn-guard reconciliations, isolates store errors, and forgets agent state on context teardown", async () => {
    const logger = { log: vi.fn() };
    const guard = new MemoryTurnGuard({ logger });
    let releaseFirstRead!: () => void;
    const firstReadGate = new Promise<void>((resolve) => {
      releaseFirstRead = resolve;
    });
    let readCount = 0;
    let fileContent = baseline;
    const memoryFileStore = {
      read: vi.fn(async () => {
        readCount += 1;
        if (readCount === 1) {
          await firstReadGate;
          throw new Error("transient disk read error");
        }
        return fileContent;
      }),
      write: vi.fn(async (_agentId: string, next: string) => {
        fileContent = next;
      }),
    };
    const feature = createAgentMemoryFeature({
      agentMemory: {
        recordRun: vi.fn(async () => {}),
        wake: vi.fn(async () => {}),
      },
      agentMemoryProjection: {
        prepare: vi.fn(async () => ({
          summary: "index",
          mapping: {
            kind: "memory" as const,
            targetPath: "/workspace/agent-memory",
            access: "read_only" as const,
            inlineFiles: Object.freeze({
              "summary.md": "index",
              "MEMORY.md": baseline,
            }),
          },
        })),
      },
      memoryTurnGuard: guard,
      memoryFileStore,
      logger,
    });

    const { context, scope } = makeTestFeatureContext();
    const composedContext = composeContextFeatures({
      context,
      features: [feature],
    });
    const composedActivation = composeActivationFeatures({
      view: makeTestActivationView({ ref: context.ref }),
      features: [feature],
    });
    await composedContext.bindSources({ bootstrap: "new" });
    await composedActivation.prepare({
      newSession: true,
      signal: new AbortController().signal,
    });
    expect(guard.getBaseline(context.ref.agentId)).toBe(baseline);

    // Queue two back-to-back run terminals: first fails read, second reconciles cleanly.
    fileContent = baseline.replace("- Never push to origin.\n", "");
    composedContext.onRunTerminal({
      runId: "run-1",
      terminal: { type: "succeeded" },
    });
    composedContext.onRunTerminal({
      runId: "run-2",
      terminal: { type: "succeeded" },
    });
    releaseFirstRead();
    await composedContext.flush();

    expect(logger.log).toHaveBeenCalledWith(
      "warn",
      "agent_memory.turn_guard_reconcile_failed",
      expect.objectContaining({ agentId: context.ref.agentId }),
    );
    expect(memoryFileStore.write).toHaveBeenCalledTimes(1);
    expect(fileContent).toContain("- Never push to origin.");

    // Tearing down the last Context for this Agent calls forgetAgent.
    scope.abort();
    await composedActivation.release();
    await composedContext.release();
    expect(guard.getBaseline(context.ref.agentId)).toBeUndefined();
  });

  it("populates restoredHeadings for within-section silent deletions and avoids false-positive restores on bullet-marker normalization", () => {
    const edited = applyMemoryEdits(baseline, [
      {
        op: "replace",
        heading: "Preferences",
        content: "- Prefer concise diffs.",
      },
      {
        op: "replace",
        heading: "Releases",
        content: "- New release note.",
      },
    ]);
    const guarded = reconcileSilentMemoryDeletions(baseline, edited);
    expect(guarded.restored).toBe(true);
    expect(guarded.restoredEntries).toEqual([
      { section: "Preferences", line: "- Never push to origin." },
      { section: "Releases", line: "- Orchard ships lantern-482." },
    ]);
    expect(guarded.restoredHeadings).toEqual(["Preferences", "Releases"]);

    // Switching unordered list marker `* ` <-> `- ` without altering text is
    // not a silent deletion and must not duplicate lines.
    const asteriskBaseline = [
      "# Agent memory",
      "",
      "## Preferences",
      "",
      "* Prefer concise diffs.",
      "* Never push to origin.",
      "",
    ].join("\n");
    const normalizedOnly = applyMemoryEdits(asteriskBaseline, [
      {
        op: "replace",
        heading: "Preferences",
        content: "- Prefer concise diffs.\n- Never push to origin.",
      },
    ]);
    const noFalsePositive = reconcileSilentMemoryDeletions(
      asteriskBaseline,
      normalizedOnly,
    );
    expect(noFalsePositive.restored).toBe(false);
    expect(noFalsePositive.restoredEntries).toEqual([]);
    expect(noFalsePositive.restoredHeadings).toEqual([]);

    // Real semantic drop/alteration on an asterisk bullet is STILL restored 100%.
    const alteredRule = applyMemoryEdits(asteriskBaseline, [
      {
        op: "replace",
        heading: "Preferences",
        content: "- Prefer concise diffs.\n- Always push to origin.",
      },
    ]);
    const restoredRealDelete = reconcileSilentMemoryDeletions(
      asteriskBaseline,
      alteredRule,
    );
    expect(restoredRealDelete.restored).toBe(true);
    expect(restoredRealDelete.restoredEntries).toEqual([
      { section: "Preferences", line: "* Never push to origin." },
    ]);
    expect(restoredRealDelete.restoredHeadings).toEqual(["Preferences"]);
    expect(restoredRealDelete.markdown).toContain("* Never push to origin.");
    // The untouched bullet normalized from `* ` to `- ` is not duplicated.
    expect(
      restoredRealDelete.markdown.match(/Prefer concise diffs\./gu),
    ).toHaveLength(1);
  });

  it("preserves indentation hierarchy and never expands top-level deletion authorization to nested child bullets or extra duplicate copies (P1-3)", () => {
    const nestedBaseline = [
      "# Agent memory",
      "",
      "## Checks",
      "",
      "- Always run checks.",
      "  * Always run checks.",
      "- Keep **bold** formatting.",
      "",
    ].join("\n");

    // 1. Authorizing removal of ONLY top-level `- Always run checks.` via
    //    `forgottenSectionLines` must still restore omitted nested `  * Always run checks.`.
    const candidateDroppedBoth = applyMemoryEdits(nestedBaseline, [
      {
        op: "replace",
        heading: "Checks",
        content: "- Keep **bold** formatting.",
      },
    ]);
    const guardedScoped = reconcileSilentMemoryDeletions(
      nestedBaseline,
      candidateDroppedBoth,
      {
        forgottenSectionLines: [
          { section: "Checks", line: "- Always run checks." },
        ],
      },
    );
    expect(guardedScoped.restored).toBe(true);
    expect(guardedScoped.restoredEntries).toEqual([
      { section: "Checks", line: "  * Always run checks." },
    ]);
    expect(guardedScoped.restoredHeadings).toEqual(["Checks"]);
    expect(guardedScoped.markdown).toContain("  * Always run checks.");
    expect(
      guardedScoped.markdown.split("\n").includes("- Always run checks."),
    ).toBe(false);

    // 2. Authorizing removal of 1 exact top-level line via `authorizedExactSectionLines`
    //    must restore both nested child bullets AND any 2nd identical top-level copy.
    const dupBaseline = [
      "# Agent memory",
      "",
      "## Checks",
      "",
      "- Always run checks.",
      "- Always run checks.",
      "  * Always run checks.",
      "",
    ].join("\n");
    const candidateEmpty = applyMemoryEdits(dupBaseline, [
      { op: "replace", heading: "Checks", content: "- New note." },
    ]);
    const guardedCounted = reconcileSilentMemoryDeletions(
      dupBaseline,
      candidateEmpty,
      {
        authorizedExactSectionLines: [
          { section: "Checks", line: "- Always run checks." },
        ],
      },
    );
    expect(guardedCounted.restored).toBe(true);
    expect(guardedCounted.restoredEntries).toEqual([
      { section: "Checks", line: "- Always run checks." },
      { section: "Checks", line: "  * Always run checks." },
    ]);

    // 3. `**bold**` and indentation changes (`  - Item` -> `- Item`) are not falsely equated.
    const indentAndBoldBaseline = [
      "# Agent memory",
      "",
      "## Notes",
      "",
      "**Important note**",
      "  * Indented child item.",
      "",
    ].join("\n");
    const alteredIndentAndBold = applyMemoryEdits(indentAndBoldBaseline, [
      {
        op: "replace",
        heading: "Notes",
        content: "- Important note\n- Indented child item.",
      },
    ]);
    const guardedStrict = reconcileSilentMemoryDeletions(
      indentAndBoldBaseline,
      alteredIndentAndBold,
    );
    expect(guardedStrict.restored).toBe(true);
    expect(guardedStrict.restoredEntries).toEqual([
      { section: "Notes", line: "**Important note**" },
      { section: "Notes", line: "  * Indented child item." },
    ]);
  });

  it("preserves internal spaces in guardrail comparison/authorization, handles explicit nested forget without mis-deleting top-level items, and avoids duplicating mixed bullets on valid demote (R2 P1-3, P1-4, P2-2)", () => {
    // R2 P1-3: Double-space literal inside inline code must NOT collapse to single space.
    const codeSpaceBaseline = [
      "# Agent memory",
      "",
      "## Literals",
      "",
      "- Keep `\u03b1  \u03b2`.",
      "- Keep `\u03b1 \u03b2`.",
      "",
    ].join("\n");
    const singleOnly = applyMemoryEdits(codeSpaceBaseline, [
      {
        op: "replace",
        heading: "Literals",
        content: "- Keep `\u03b1 \u03b2`.",
      },
    ]);
    const restoredDouble = reconcileSilentMemoryDeletions(
      codeSpaceBaseline,
      singleOnly,
    );
    expect(restoredDouble.restored).toBe(true);
    expect(restoredDouble.restoredEntries).toEqual([
      { section: "Literals", line: "- Keep `\u03b1  \u03b2`." },
    ]);

    // Authorizing deletion of ONLY the single-space line when both lines are omitted
    // must restore the double-space line (not let double-space consume single-space auth).
    const droppedBothLiterals = applyMemoryEdits(codeSpaceBaseline, [
      { op: "replace", heading: "Literals", content: "- New note." },
    ]);
    const guardedLiteralAuth = reconcileSilentMemoryDeletions(
      codeSpaceBaseline,
      droppedBothLiterals,
      {
        authorizedExactSectionLines: [
          { section: "Literals", line: "- Keep `\u03b1 \u03b2`." },
        ],
      },
    );
    expect(guardedLiteralAuth.restored).toBe(true);
    expect(guardedLiteralAuth.restoredEntries).toEqual([
      { section: "Literals", line: "- Keep `\u03b1  \u03b2`." },
    ]);
    expect(guardedLiteralAuth.markdown).toContain("- Keep `\u03b1  \u03b2`.");
    expect(guardedLiteralAuth.markdown).not.toContain(
      "- Keep `\u03b1 \u03b2`.",
    );

    // R2 P1-4: Explicit nested `forget` via sections.ts + guardrail and MemoryTurnGuard.
    const nestedOnlyBaseline = [
      "# Agent memory",
      "",
      "## Tasks",
      "",
      "  - Nested child task.",
      "- Top-level task.",
      "",
    ].join("\n");
    const forgetNestedEdits = [
      { op: "forget", heading: "Tasks", content: "  - Nested child task." },
    ];
    const afterNestedForget = applyMemoryEdits(
      nestedOnlyBaseline,
      forgetNestedEdits,
    );
    const guardedNestedOnly = reconcileSilentMemoryDeletions(
      nestedOnlyBaseline,
      afterNestedForget,
      extractExplicitForgetsFromEdits(forgetNestedEdits),
    );
    expect(guardedNestedOnly.restored).toBe(false);
    expect(guardedNestedOnly.markdown).not.toContain("Nested child task.");
    expect(guardedNestedOnly.markdown).toContain("- Top-level task.");

    // Same text at both top-level and nested indent: forgetting nested must keep top-level!
    const sameTextBaseline = [
      "# Agent memory",
      "",
      "## Tasks",
      "",
      "- Same task.",
      "  - Same task.",
      "",
    ].join("\n");
    const forgetInnerOnly = [
      { op: "forget", heading: "Tasks", content: "  - Same task." },
    ];
    const afterInnerForget = applyMemoryEdits(
      sameTextBaseline,
      forgetInnerOnly,
    );
    const guardedInnerForget = reconcileSilentMemoryDeletions(
      sameTextBaseline,
      afterInnerForget,
      extractExplicitForgetsFromEdits(forgetInnerOnly),
    );
    expect(guardedInnerForget.restored).toBe(false);
    expect(guardedInnerForget.markdown.split("\n")).toContain("- Same task.");
    expect(guardedInnerForget.markdown.split("\n")).not.toContain(
      "  - Same task.",
    );

    // Same check through MemoryTurnGuard.recordExplicitForget + reconcileTurn.
    const turnGuard = new MemoryTurnGuard();
    turnGuard.captureBaseline("agent-nested", sameTextBaseline);
    turnGuard.recordExplicitForget("agent-nested", {
      forgottenSectionLines: [{ section: "Tasks", line: "  - Same task." }],
    });
    const turnAfterInner = turnGuard.reconcileTurn(
      "agent-nested",
      afterInnerForget,
    );
    expect(turnAfterInner.restored).toBe(false);
    expect(turnAfterInner.markdown.split("\n")).toContain("- Same task.");
    expect(turnAfterInner.markdown.split("\n")).not.toContain("  - Same task.");

    // R2 P2-2: Coexisting `- note` and `* note` in either order: legitimately removing
    // one must NOT duplicate the surviving sibling.
    for (const [firstLine, secondLine, removedLine, keptLine] of [
      ["- note", "* note", "- note", "* note"],
      ["* note", "- note", "- note", "* note"],
      ["- note", "* note", "* note", "- note"],
    ] as const) {
      const mixedBulletDoc = `# Agent memory\n\n## Notes\n\n${firstLine}\n${secondLine}\n`;
      const afterDemote = `# Agent memory\n\n## Notes\n\n${keptLine}\n`;
      const res = reconcileSilentMemoryDeletions(mixedBulletDoc, afterDemote, {
        authorizedExactSectionLines: [{ section: "Notes", line: removedLine }],
      });
      expect(res.restored).toBe(false);
      expect(
        res.markdown.split("\n").filter((l) => l === keptLine),
      ).toHaveLength(1);
    }
  });

  it("reserves exact baseline lines before anti-resurrection so forgotten spacing/indent/bullet variants never evict surviving baseline lines in MemoryTurnGuard (R3 P1-B)", async () => {
    const { makeRetiredMemoryEntry } =
      await import("../../../../src/agent/agent-features/agent-memory/anti-resurrection.js");
    const now = Date.UTC(2026, 11, 25, 10, 0, 0);

    // 1. Double-space baseline survives when forgotten single-space variant appears first.
    const spaceBaseline = [
      "## Notes",
      "",
      "- Parent",
      "- [pinned] Keep `\u03b1  \u03b2`",
      "- [pinned] Keep `\u03b1 \u03b2`",
      "",
    ].join("\n");
    const guard1 = new MemoryTurnGuard();
    guard1.captureBaseline("agent-space", spaceBaseline);
    guard1.recordExplicitForget("agent-space", {
      forgottenSectionLines: [
        { section: "Notes", line: "- [pinned] Keep `\u03b1 \u03b2`" },
      ],
    });
    guard1.recordRetiredEntries("agent-space", [
      makeRetiredMemoryEntry(
        "- [pinned] Keep `\u03b1 \u03b2`",
        "forgotten",
        now,
      ),
    ]);
    const afterForget1 = guard1.reconcileTurn(
      "agent-space",
      "## Notes\n\n- Parent\n- [pinned] Keep `\u03b1  \u03b2`\n",
      { nowMs: now },
    );
    expect(afterForget1.restored).toBe(false);
    expect(afterForget1.markdown.split("\n")).toContain(
      "- [pinned] Keep `\u03b1  \u03b2`",
    );
    expect(afterForget1.markdown.split("\n")).not.toContain(
      "- [pinned] Keep `\u03b1 \u03b2`",
    );

    // Turn 2: replace drops double-space and puts forgotten single-space first.
    const turn2Space = guard1.reconcileTurn(
      "agent-space",
      "## Notes\n\n- Parent\n- [pinned] Keep `\u03b1 \u03b2`\n",
      { freshEvidence: [], nowMs: now + 60_000 },
    );
    expect(turn2Space.restored).toBe(true);
    expect(turn2Space.blockedResurrections).toHaveLength(1);
    expect(turn2Space.markdown.split("\n")).toContain(
      "- [pinned] Keep `\u03b1  \u03b2`",
    );
    expect(turn2Space.markdown.split("\n")).not.toContain(
      "- [pinned] Keep `\u03b1 \u03b2`",
    );

    // 2. Indented vs top-level child swap in both directions.
    for (const { forgottenLine, survivingLine } of [
      {
        forgottenLine: "- [pinned] child",
        survivingLine: "  - [pinned] child",
      },
      {
        forgottenLine: "  - [pinned] child",
        survivingLine: "- [pinned] child",
      },
    ]) {
      const initial = `## Notes\n\n- Parent\n${survivingLine}\n${forgottenLine}\n`;
      const guard = new MemoryTurnGuard();
      guard.captureBaseline("agent-indent", initial);
      guard.recordExplicitForget("agent-indent", {
        forgottenSectionLines: [{ section: "Notes", line: forgottenLine }],
      });
      guard.recordRetiredEntries("agent-indent", [
        makeRetiredMemoryEntry(forgottenLine, "forgotten", now),
      ]);
      const t1 = guard.reconcileTurn(
        "agent-indent",
        `## Notes\n\n- Parent\n${survivingLine}\n`,
        { nowMs: now },
      );
      expect(t1.restored).toBe(false);

      const t2 = guard.reconcileTurn(
        "agent-indent",
        `## Notes\n\n- Parent\n${forgottenLine}\n`,
        { freshEvidence: [], nowMs: now + 60_000 },
      );
      expect(t2.blockedResurrections).toHaveLength(1);
      expect(t2.markdown.split("\n")).toContain(survivingLine);
      expect(t2.markdown.split("\n")).not.toContain(forgottenLine);
    }

    // 3. Bullet-equivalent rewrite to a forgotten bullet variant still keeps baseline intact.
    const bulletGuard = new MemoryTurnGuard();
    bulletGuard.captureBaseline(
      "agent-bullet",
      "## Notes\n\n- Parent\n* [pinned] Keep foo\n",
    );
    bulletGuard.captureRetiredEntries("agent-bullet", [
      makeRetiredMemoryEntry("- [pinned] Keep foo", "forgotten", now),
    ]);
    const bulletTurn = bulletGuard.reconcileTurn(
      "agent-bullet",
      "## Notes\n\n- Parent\n- [pinned] Keep foo\n",
      { freshEvidence: [], nowMs: now + 60_000 },
    );
    expect(bulletTurn.blockedResurrections).toHaveLength(1);
    expect(bulletTurn.markdown.split("\n")).toContain("* [pinned] Keep foo");
    expect(bulletTurn.markdown.split("\n")).not.toContain(
      "- [pinned] Keep foo",
    );
  });
});
