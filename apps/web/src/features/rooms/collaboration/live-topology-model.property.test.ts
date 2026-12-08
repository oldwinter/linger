import fc from "fast-check";
import { describe, expect, it } from "vitest";

import type {
  TeamHubActorRef,
  TeamHubTeamMdDocument,
  TeamHubWorkItem,
} from "@/features/teamhub/teamhub-types";

import {
  buildLiveTopologyGraph,
  isSafeExternalHttpUrl,
  type NeedsYouInboxSnapshot,
} from "./live-topology-model";

// Covers commits 4b9bda805 (web-topology-safe-external-http-url),
// a592335e3 (live-topology-malformed-needs-you-and-assignees),
// and ceacfbc65 (live-topology-safe-external-url-dedup).

function makeTeamDoc(): TeamHubTeamMdDocument {
  return {
    collaborate_pattern: "classify-and-act",
    members: [
      {
        actor_id: "agent-2",
        name: "Builder",
        receive_from: ["agent-1"],
        report_to: ["agent-1"],
        role: "Builds code",
      },
    ],
    orchestrator: {
      actor_id: "agent-1",
      name: "Coordinator",
      receive_from: [],
      report_to: [],
      role: "Coordinates",
    },
    raw_markdown: "",
    revision: 1,
    task_goal: "Ship cleanly",
    updated_at: "2026-06-01T00:00:00Z",
  };
}

function makeActors(): TeamHubActorRef[] {
  return [
    {
      display_name: "Human",
      id: "human-1",
      kind: "human",
      tenant_id: "tenant-1",
    },
    {
      display_name: "Coordinator",
      id: "agent-1",
      kind: "agent",
      tenant_id: "tenant-1",
    },
    {
      display_name: "Builder",
      id: "agent-2",
      kind: "agent",
      tenant_id: "tenant-1",
    },
  ];
}

describe("isSafeExternalHttpUrl property invariants [4b9bda805, ceacfbc65]", () => {
  const adversarialUrlArb = fc.oneof(
    fc.string({ maxLength: 60 }),
    fc.webUrl({ validSchemes: ["http", "https"] }),
    fc.webUrl({ validSchemes: ["http", "https"] }).map((u) => `  ${u}  `),
    fc.constantFrom(
      "",
      "   ",
      "https:///hostless",
      "http:///hostless",
      "http:///",
      "https://",
      "http://",
      "HTTP://EXAMPLE.COM/path",
      "HTTPS://example.com/a?b=1#c",
      "javascript:alert(1)",
      "JAVASCRIPT:alert(1)",
      "data:text/html,<script>alert(1)</script>",
      "file:///etc/passwd",
      "vbscript:msgbox(1)",
      "ftp://example.com/file",
      "/relative/path",
      "//protocol-relative.example.com",
      "https://example.com/with space",
      "https://example.com/\tnewline",
      "https://example.com/\nfoo",
    ),
  );

  it("matches exact strict http(s) non-hostless non-whitespace URL specification", () => {
    fc.assert(
      fc.property(
        fc.option(adversarialUrlArb, { nil: undefined }),
        (candidate) => {
          const actual = isSafeExternalHttpUrl(candidate);
          let expected = false;
          if (typeof candidate === "string") {
            const trimmed = candidate.trim();
            if (/^https?:\/\/[^/\s]\S*$/iu.test(trimmed)) {
              try {
                const parsed = new URL(trimmed);
                expected =
                  (parsed.protocol === "http:" ||
                    parsed.protocol === "https:") &&
                  Boolean(parsed.hostname);
              } catch {
                expected = false;
              }
            }
          }
          expect(actual).toBe(expected);
          if (actual) {
            expect(candidate).toBeDefined();
            const parsed = new URL(candidate.trim());
            expect(["http:", "https:"]).toContain(parsed.protocol);
            expect(parsed.hostname.length).toBeGreaterThan(0);
          }
        },
      ),
      { numRuns: 150 },
    );
  });
});

describe("buildLiveTopologyGraph malformed needsYou & external URL dedup invariants [a592335e3, ceacfbc65]", () => {
  const malformedNeedsYouArb = fc.oneof(
    fc.constant(undefined),
    fc.constant(null),
    fc.constant("invalid"),
    fc.record({
      counts: fc.oneof(
        fc.constant(null),
        fc.constant({ needs_you: 1, snoozed: 0, waiting: 0 }),
      ),
      decisions: fc.oneof(
        fc.constant(null),
        fc.constant("bad"),
        fc.array(
          fc.oneof(
            fc.constant(null),
            fc.record({
              card: fc.oneof(
                fc.constant(null),
                fc.constant(undefined),
                fc.record({
                  decision_owner: fc.oneof(
                    fc.constant(undefined),
                    fc.constant(null),
                    fc.record({
                      id: fc.constantFrom(
                        "human-1",
                        "agent-1",
                        "unknown-actor",
                      ),
                    }),
                  ),
                  requester: fc.oneof(
                    fc.constant(undefined),
                    fc.constant(null),
                    fc.record({
                      id: fc.constantFrom(
                        "agent-1",
                        "agent-2",
                        "unknown-actor",
                      ),
                    }),
                  ),
                  status: fc.constantFrom("pending", "approved", "denied"),
                }),
              ),
              parent_room_id: fc.option(fc.constantFrom("room-1", "room-2"), {
                nil: undefined,
              }),
              room_id: fc.constantFrom("room-1", "room-2", "room-other"),
            }),
          ),
          { maxLength: 6 },
        ),
      ),
      herdr_terminals: fc.oneof(
        fc.constant(null),
        fc.array(
          fc.oneof(
            fc.constant(null),
            fc.record({ room_id: fc.constantFrom("room-1", "room-2") }),
          ),
          { maxLength: 4 },
        ),
      ),
      waiting_work_items: fc.oneof(
        fc.constant(null),
        fc.constant("not-array"),
        fc.array(
          fc.oneof(
            fc.constant(null),
            fc.record({ work_item: fc.constant(null) }),
            fc.record({
              work_item: fc.record({
                assignees: fc.oneof(
                  fc.constant(null),
                  fc.constant("not-array"),
                  fc.array(
                    fc.oneof(
                      fc.constant(null),
                      fc.record({ actor: fc.constant(null) }),
                      fc.record({
                        actor: fc.record({
                          id: fc.constantFrom("agent-1", "agent-2", "unknown"),
                        }),
                      }),
                    ),
                    { maxLength: 4 },
                  ),
                ),
                origin_room_id: fc.constantFrom("room-1", "room-2"),
                work_room_id: fc.option(fc.constantFrom("room-1", "room-2"), {
                  nil: undefined,
                }),
              }),
            }),
          ),
          { maxLength: 5 },
        ),
      ),
    }),
  );

  it("never throws on malformed needsYou/assignees and produces finite node coordinates and room-scoped needsYou counts", () => {
    fc.assert(
      fc.property(
        malformedNeedsYouArb,
        fc.constantFrom("room-1", "room-2", "room-empty"),
        fc.integer({ min: 100, max: 1600 }),
        (rawNeedsYou, roomId, width) => {
          const graph = buildLiveTopologyGraph({
            actors: makeActors(),
            backgroundTasks: [],
            document: makeTeamDoc(),
            needsYou: rawNeedsYou as NeedsYouInboxSnapshot | undefined,
            roomId,
            runStatuses: [],
            width,
            workItems: [],
          });

          expect(Number.isFinite(graph.width)).toBe(true);
          expect(Number.isFinite(graph.height)).toBe(true);
          expect(graph.nodes.length).toBeGreaterThanOrEqual(1);

          for (const node of graph.nodes) {
            expect(Number.isFinite(node.x)).toBe(true);
            expect(Number.isFinite(node.y)).toBe(true);
            expect(node.needsYouCount).toBeGreaterThanOrEqual(0);
            if (roomId === "room-empty") {
              expect(node.needsYouCount).toBe(0);
            }
          }
        },
      ),
      { numRuns: 100 },
    );
  });

  it("filters unsafe external_links, deduplicates normalized URLs per task, and preserves non-empty labels", () => {
    const linkCandidateArb = fc.record({
      kind: fc.constantFrom(
        "pr" as const,
        "issue" as const,
        "worktree" as const,
        "url" as const,
      ),
      label: fc.oneof(
        fc.constant(""),
        fc.constant("   "),
        fc.constant("PR #42"),
      ),
      ref: fc.oneof(fc.constant(""), fc.constant("   "), fc.constant("ref-1")),
      url: fc.oneof(
        fc.constant("https://github.com/org/repo/pull/1"),
        fc.constant("  https://github.com/org/repo/pull/1  "),
        fc.constant("http://example.test/item/2"),
        fc.constant("https:///hostless"),
        fc.constant("javascript:alert(1)"),
        fc.constant("data:text/html,hi"),
        fc.constant("file:///etc/passwd"),
        fc.constant("/relative/url"),
        fc.constant(""),
      ),
    });

    fc.assert(
      fc.property(fc.array(linkCandidateArb, { maxLength: 10 }), (rawLinks) => {
        const workItem = {
          assignees: [
            {
              actor: {
                display_name: "Builder",
                id: "agent-2",
                kind: "agent" as const,
                tenant_id: "tenant-1",
              },
              assigned_at: "2026-06-01T00:00:00Z",
              assigned_by: {
                display_name: "Human",
                id: "human-1",
                kind: "human" as const,
                tenant_id: "tenant-1",
              },
            },
          ],
          created_at: "2026-06-01T00:00:00Z",
          external_links: rawLinks.map((link) => ({
            kind: link.kind,
            label: link.label,
            ref: link.ref || undefined,
            url: link.url || undefined,
          })),
          id: "wi-1",
          origin_room_id: "room-1",
          priority: "medium" as const,
          state: "in_progress" as const,
          tenant_id: "tenant-1",
          title: "Ship feature",
          updated_at: "2026-06-01T00:00:00Z",
        } as unknown as TeamHubWorkItem;

        const graph = buildLiveTopologyGraph({
          actors: makeActors(),
          backgroundTasks: [],
          document: makeTeamDoc(),
          roomId: "room-1",
          runStatuses: [],
          width: 800,
          workItems: [workItem],
        });

        const builderNode = graph.nodes.find((n) => n.actorId === "agent-2")!;
        expect(builderNode.tasks).toHaveLength(1);
        const task = builderNode.tasks[0]!;

        if (task.externalUrl !== undefined) {
          expect(isSafeExternalHttpUrl(task.externalUrl)).toBe(true);
          expect(task.externalUrl).toBe(task.externalUrl.trim());
        }

        const links = task.externalLinks ?? [];
        const seenUrls = new Set<string>();
        for (const link of links) {
          expect(isSafeExternalHttpUrl(link.url)).toBe(true);
          expect(link.url).toBe(link.url.trim());
          expect(seenUrls.has(link.url)).toBe(false);
          seenUrls.add(link.url);
          expect(link.label.trim().length).toBeGreaterThan(0);
        }

        const expectedSafeUrls = new Set(
          rawLinks
            .map((l) => l.url)
            .filter((u) => isSafeExternalHttpUrl(u))
            .map((u) => u.trim()),
        );
        expect(seenUrls).toEqual(expectedSafeUrls);
      }),
      { numRuns: 100 },
    );
  });
});
