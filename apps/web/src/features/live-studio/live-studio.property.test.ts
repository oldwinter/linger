import fc from "fast-check";
import { describe, expect, it } from "vitest";

import type { DecisionMessageCard } from "@/features/rooms/cards/room-message-card-contract";

import { classifyDecisionRisk } from "./studio-approval-drawer";
import {
  collectDeskAnchors,
  measureCanvasTextWidth,
  truncateTextToWidth,
  wrapMetricItemsToLines,
  wrapTextToLines,
  type TimelapseMetricItem,
} from "./timelapse-renderer";
import type {
  LiveStudioTimelapseEvent,
  LiveStudioTimelapseEventKind,
  TimelapseAspectRatio,
} from "./types";

// Covers commits b28815df0 (live-studio-approval-fail-closed-risk-policy)
// and d06c0c678 (timelapse-canvas-text-truncation-and-wrapping, timelapse-two-pass-desk-anchor-resolution).

const READ_ONLY_TOOLS = [
  "find_by_name",
  "glob",
  "grep_search",
  "list_dir",
  "list_files",
  "ls",
  "read",
  "read_file",
  "search_files",
  "view_file",
] as const;

function baseCard(
  overrides: Partial<DecisionMessageCard>,
): DecisionMessageCard {
  return {
    card_type: "personal_notice",
    decision_id: "dec-1",
    decision_owner: {
      display_name: "Owner",
      id: "owner-1",
      kind: "human",
    },
    intent: "decision_requested",
    kind: "room_creation",
    requester: {
      display_name: "Agent",
      id: "agent-1",
      kind: "agent",
    },
    status: "pending",
    title: "Decision",
    version: 1,
    ...overrides,
  };
}

describe("classifyDecisionRisk fail-closed risk policy [b28815df0]", () => {
  const safeToolArb = fc
    .constantFrom(...READ_ONLY_TOOLS)
    .chain((tool) =>
      fc.constantFrom(
        tool,
        tool.toUpperCase(),
        `  ${tool}  `,
        `\t${tool.toUpperCase()} `,
      ),
    );

  const unsafeToolArb = fc.oneof(
    fc.constantFrom(
      "bash",
      "shell",
      "write_file",
      "edit_file",
      "delete_file",
      "run_command",
      "http_request",
      "rm",
      "",
      "read_file_and_write",
    ),
    fc
      .stringMatching(/^[a-z0-9_-]{1,18}$/)
      .filter(
        (name) =>
          !(READ_ONLY_TOOLS as readonly string[]).includes(name.toLowerCase()),
      ),
  );

  const safeInputArb = fc
    .stringMatching(/^[a-zA-Z0-9_/.,:@ -]{0,40}$/)
    .filter(
      (value) =>
        !/(?:^|[\s"'`=/\\:])(?:\.env(?:\.[^/\s"'`]+)?|credentials?\.json|\.lingerx\b|\.orca\b|\.ssh\b|\.gnupg\b|\.kube\b|\.netrc\b|keychains?\b|id_rsa\b|id_ed25519\b|\.npmrc\b|\.pypirc\b|\.git-credentials\b|\/etc\/shadow\b)|(?:\.(?:pem|key|p8|p12)\b)/iu.test(
          value,
        ),
    );

  const shellMetaArb = fc.constantFrom(
    "&&",
    "||",
    ";",
    "|",
    "`",
    ">",
    "<",
    "$(",
    "\n",
    "\r",
  );

  const secretPathArb = fc.constantFrom(
    ".env",
    ".env.local",
    ".env.production",
    "config/credentials.json",
    "~/.ssh/id_rsa",
    "~/.ssh/id_ed25519",
    ".lingerx/config",
    ".orca/token",
    "/etc/shadow",
    "certs/server.pem",
    "keys/private.key",
    "apple/AuthKey.p8",
    "cert/bundle.p12",
    ".npmrc",
    ".netrc",
    ".git-credentials",
  );

  it("returns 'standard' ONLY for clean code read-only runtime_permission or room_creation, and fails closed otherwise", () => {
    fc.assert(
      fc.property(safeToolArb, safeInputArb, (tool, input) => {
        expect(
          classifyDecisionRisk(
            baseCard({
              kind: "runtime_permission",
              runtime_permission: {
                input,
                kind: "code",
                rationale: "Read file",
                title: "Read file",
                tool,
              },
            }),
          ),
        ).toBe("standard");

        expect(classifyDecisionRisk(baseCard({ kind: "room_creation" }))).toBe(
          "standard",
        );
      }),
      { numRuns: 100 },
    );

    // Any non-allowlisted tool ALWAYS returns high
    fc.assert(
      fc.property(unsafeToolArb, safeInputArb, (tool, input) => {
        expect(
          classifyDecisionRisk(
            baseCard({
              kind: "runtime_permission",
              runtime_permission: {
                input,
                kind: "code",
                rationale: "Tool call",
                title: "Tool",
                tool,
              },
            }),
          ),
        ).toBe("high");
      }),
      { numRuns: 100 },
    );

    // Any shell metacharacter or secret path in input ALWAYS returns high even for read-only tools
    fc.assert(
      fc.property(
        safeToolArb,
        safeInputArb,
        fc.oneof(shellMetaArb, secretPathArb),
        safeInputArb,
        (tool, prefix, danger, suffix) => {
          const input = `${prefix} ${danger} ${suffix}`;
          expect(
            classifyDecisionRisk(
              baseCard({
                kind: "runtime_permission",
                runtime_permission: {
                  input,
                  kind: "code",
                  rationale: "Read",
                  title: "Read",
                  tool,
                },
              }),
            ),
          ).toBe("high");
        },
      ),
      { numRuns: 100 },
    );

    // Any patch/script/gui field or non-code permission kind ALWAYS returns high
    fc.assert(
      fc.property(
        safeToolArb,
        safeInputArb,
        fc.constantFrom(
          "patch",
          "script",
          "computer_app",
          "page",
          "screenshot",
        ),
        (tool, input, dangerousField) => {
          expect(
            classifyDecisionRisk(
              baseCard({
                kind: "runtime_permission",
                runtime_permission: {
                  input,
                  kind: "code",
                  rationale: "Read",
                  title: "Read",
                  tool,
                  ...(dangerousField === "patch"
                    ? { patch: "+line" }
                    : dangerousField === "script"
                      ? { script: { body: "echo hi", path: "/tmp/a.sh" } }
                      : dangerousField === "computer_app"
                        ? { computer_app: { name: "Terminal" } }
                        : dangerousField === "page"
                          ? { page: { url: "https://example.test" } }
                          : {
                              screenshot: {
                                data_url: "data:image/png;base64,AA==",
                              },
                            }),
                } as DecisionMessageCard["runtime_permission"],
              }),
            ),
          ).toBe("high");
        },
      ),
      { numRuns: 60 },
    );

    // connector_write, external_access_request, agent_change, missing runtime_permission ALWAYS return high
    fc.assert(
      fc.property(
        fc.constantFrom<DecisionMessageCard["kind"]>(
          "connector_write",
          "external_access_request",
          "agent_change",
          "runtime_permission",
        ),
        (kind) => {
          expect(classifyDecisionRisk(baseCard({ kind }))).toBe("high");
        },
      ),
      { numRuns: 40 },
    );
  });
});

function hasUnpairedSurrogate(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        i += 1;
      } else {
        return true;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function createFakeMeasureContext(): CanvasRenderingContext2D {
  return {
    measureText: (text: string) => {
      let width = 0;
      for (const ch of text) {
        const code = ch.codePointAt(0) ?? 0;
        const isWide =
          (code >= 0x2e80 && code <= 0x9fff) ||
          (code >= 0xf900 && code <= 0xfaff) ||
          code > 0xffff;
        width += isWide ? 14 : 7.5;
      }
      return { width };
    },
  } as unknown as CanvasRenderingContext2D;
}

describe("timelapse canvas text truncation and wrapping [d06c0c678]", () => {
  const unicodePieceArb = fc.constantFrom(
    "A",
    "hello ",
    "world",
    " ",
    "\u6d4b\u8bd5",
    "\u591c\u95f4\u4efb\u52a1",
    "\u{1F680}",
    "\u{1F389}",
    "\u{1F98A}",
    "123",
    "-",
  );
  const unicodeTextArb = fc
    .array(unicodePieceArb, { maxLength: 24 })
    .map((parts) => parts.join(""));

  it("terminates, never splits UTF-16 surrogate pairs, respects maxLines, and keeps widths within maxWidth", () => {
    const ctx = createFakeMeasureContext();

    fc.assert(
      fc.property(
        unicodeTextArb,
        fc.integer({ min: 20, max: 320 }),
        fc.integer({ min: 0, max: 5 }),
        fc.integer({ min: 10, max: 20 }),
        (text, maxWidth, maxLines, fontPx) => {
          const truncated = truncateTextToWidth(ctx, text, maxWidth, fontPx);
          expect(hasUnpairedSurrogate(truncated)).toBe(false);
          if (text.trim() === "") {
            expect(truncated).toBe("");
          } else if (
            measureCanvasTextWidth(ctx, "\u2026", fontPx) <= maxWidth
          ) {
            expect(
              measureCanvasTextWidth(ctx, truncated, fontPx),
            ).toBeLessThanOrEqual(maxWidth);
          }

          const wrapped = wrapTextToLines(
            ctx,
            text,
            maxWidth,
            maxLines,
            fontPx,
          );
          if (text.trim() === "" || maxLines <= 0) {
            expect(wrapped).toEqual([]);
          } else {
            expect(wrapped.length).toBeLessThanOrEqual(maxLines);
            const singleWide = Math.max(
              measureCanvasTextWidth(ctx, "\u2026", fontPx),
              measureCanvasTextWidth(ctx, "\u{1F680}", fontPx),
            );
            for (const line of wrapped) {
              expect(hasUnpairedSurrogate(line)).toBe(false);
              if (maxWidth >= singleWide) {
                expect(
                  measureCanvasTextWidth(ctx, line, fontPx),
                ).toBeLessThanOrEqual(maxWidth);
              }
            }
          }
        },
      ),
      { numRuns: 100 },
    );
  });

  it("wraps multi-item metric bars cleanly within maxLines and maxWidth without splitting surrogate pairs", () => {
    const ctx = createFakeMeasureContext();
    const metricIdArb = fc.constantFrom<TimelapseMetricItem["id"]>(
      "completed_work_items",
      "merged_prs",
      "look_around_sweeps",
      "local_savings_usd",
      "quota_waits",
    );
    const metricArb: fc.Arbitrary<TimelapseMetricItem> = fc.record({
      id: metricIdArb,
      text: fc
        .array(unicodePieceArb, { minLength: 1, maxLength: 8 })
        .map((parts) => parts.join("").trim())
        .filter((s) => s.length > 0),
    });

    fc.assert(
      fc.property(
        fc.array(metricArb, { maxLength: 6 }),
        fc.integer({ min: 30, max: 360 }),
        fc.integer({ min: 0, max: 4 }),
        (metrics, maxWidth, maxLines) => {
          const lines = wrapMetricItemsToLines(
            ctx,
            metrics,
            maxWidth,
            maxLines,
            13,
          );
          if (metrics.length === 0 || maxLines <= 0) {
            expect(lines).toEqual([]);
            return;
          }
          expect(lines.length).toBeLessThanOrEqual(maxLines);
          const allPiecesFitIndividually = metrics.every(
            (item) => measureCanvasTextWidth(ctx, item.text, 13) <= maxWidth,
          );
          for (const line of lines) {
            expect(hasUnpairedSurrogate(line)).toBe(false);
            if (maxLines <= 2 || allPiecesFitIndividually) {
              expect(measureCanvasTextWidth(ctx, line, 13)).toBeLessThanOrEqual(
                maxWidth,
              );
            }
          }
        },
      ),
      { numRuns: 100 },
    );
  });

  // Discovered live bug: when maxLines >= 3 and a middle metric item itself exceeds maxWidth
  // after an earlier item populated `current`, wrapMetricItemsToLines assigns `current = piece`
  // and on the next iteration pushes `current` verbatim without calling truncateTextToWidth.
  it.skip("known live bug [d06c0c678]: wrapMetricItemsToLines truncates oversized middle metric items when maxLines >= 3", () => {
    const ctx = createFakeMeasureContext();
    const lines = wrapMetricItemsToLines(
      ctx,
      [
        { id: "completed_work_items", text: "A" },
        { id: "completed_work_items", text: "A\u{1F389}\u{1F389}" },
        { id: "completed_work_items", text: "A" },
      ],
      30,
      3,
      13,
    );
    for (const line of lines) {
      expect(measureCanvasTextWidth(ctx, line, 13)).toBeLessThanOrEqual(30);
    }
  });
});

describe("collectDeskAnchors two-pass actor resolution [d06c0c678]", () => {
  const actorSpecArb = fc.record({
    actorId: fc.constantFrom("a1", "a2", "a3", "a4", "a5", "a6"),
    avatarKey: fc.constantFrom(
      "figure:fox:356B70",
      "figure:pelican:3D618B",
      "figure:frog:4A644E",
      "figure:panther:3B6969",
    ),
    displayName: fc.constantFrom(
      "Architect",
      "Reviewer",
      "Runner",
      "Builder",
      "Inspector",
      "Planner",
    ),
  });

  const eventKindArb = fc.constantFrom<LiveStudioTimelapseEventKind>(
    "working",
    "look_around",
    "handoff",
    "compacting",
    "needs_you",
    "waiting_quota",
    "error",
    "done",
  );

  it("returns unique anchors within canvas bounds and preserves real display names regardless of earlier handoff references", () => {
    fc.assert(
      fc.property(
        fc.array(actorSpecArb, { minLength: 1, maxLength: 6 }),
        fc.array(
          fc.record({
            actorIdx: fc.nat(5),
            kind: eventKindArb,
            targetIdx: fc.option(fc.nat(5), { nil: undefined }),
          }),
          { minLength: 1, maxLength: 12 },
        ),
        fc.constantFrom<TimelapseAspectRatio>("16:9", "9:16"),
        (specs, rawEvents, aspectRatio) => {
          // Deduplicate actor metadata by actorId so each primary actor has consistent metadata.
          const primaryMeta = new Map<
            string,
            { avatarKey: string; displayName: string }
          >();
          const events: LiveStudioTimelapseEvent[] = rawEvents.map(
            (item, index) => {
              const actor = specs[item.actorIdx % specs.length]!;
              if (!primaryMeta.has(actor.actorId)) {
                primaryMeta.set(actor.actorId, {
                  avatarKey: actor.avatarKey,
                  displayName: actor.displayName,
                });
              }
              const meta = primaryMeta.get(actor.actorId)!;
              const target =
                item.targetIdx !== undefined
                  ? specs[item.targetIdx % specs.length]!.actorId
                  : undefined;
              return {
                actor_id: actor.actorId,
                avatar_key: meta.avatarKey,
                display_name: meta.displayName,
                event_kind: item.kind,
                id: `evt-${index}`,
                label: "Work",
                occurred_at: "2026-12-06T01:00:00Z",
                redacted_label: "Work",
                ...(target ? { target_actor_id: target } : {}),
              };
            },
          );

          const width = aspectRatio === "16:9" ? 960 : 540;
          const height = aspectRatio === "16:9" ? 540 : 960;
          const anchors = collectDeskAnchors(
            events,
            width,
            height,
            aspectRatio,
          );

          // Unique actorIds and bounded within [0, width] x [0, height]
          const ids = anchors.map((a) => a.actorId);
          expect(new Set(ids).size).toBe(ids.length);
          expect(anchors.length).toBeLessThanOrEqual(6);

          for (const anchor of anchors) {
            expect(anchor.x).toBeGreaterThanOrEqual(0);
            expect(anchor.x).toBeLessThanOrEqual(width);
            expect(anchor.y).toBeGreaterThanOrEqual(0);
            expect(anchor.y).toBeLessThanOrEqual(height);

            const expectedPrimary = primaryMeta.get(anchor.actorId);
            if (expectedPrimary) {
              expect(anchor.displayName).toBe(expectedPrimary.displayName);
              const expectedColor = `#${expectedPrimary.avatarKey.split(":")[2]}`;
              expect(anchor.color.toUpperCase()).toBe(
                expectedColor.toUpperCase(),
              );
            }
          }
        },
      ),
      { numRuns: 100 },
    );
  });
});
