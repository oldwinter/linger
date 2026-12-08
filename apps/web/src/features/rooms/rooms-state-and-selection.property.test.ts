import fc from "fast-check";
import { describe, expect, it } from "vitest";

import type {
  TeamHubDocument,
  TeamHubMessage,
  TeamHubRoomListItem,
} from "@/features/teamhub/teamhub-types";

import { SAME_MOMENT_MS, sameMomentStarts } from "./chat/same-moment";
import {
  createAgentAvatarStatusStore,
  type AgentAvatarStatus,
} from "./members/agent-avatar-status-context";
import {
  isSameLocalPiModel,
  normalizeLocalPiModel,
} from "./members/use-agent-model-selection";
import {
  AWAY_BEFORE_RETURN_MS,
  roomToOpenOnReturn,
  type RoomReturnFact,
} from "./return-to-arrived-room";
import { canAddDocumentToRoom } from "./room-add-document";
import {
  registerTeamHubCacheCleaner,
  runTeamHubCacheCleaners,
} from "./teamhub-cache-cleanup";
import { workingNowRooms } from "./working-now";

// Covers commits:
// - a592335e3 (room-add-document-non-array-from)
// - d0013207a (local-pi-model-empty-selector-guard)
// - 4316f2f17 (working-now-rooms-filtering)
// - 6da1dc729 (same-moment-excluded-indices-grouping, return-to-arrived-room-selection)
// - fd65469fe (agent-avatar-status-store-selective-notifications)
// - 34cf41fcb (teamhub-cache-cleaner-registry-lifecycle)

describe("canAddDocumentToRoom non-array from boundary [a592335e3]", () => {
  const bindingArb = fc.record({
    binding_kind: fc.constantFrom(
      "wiki_page",
      "wiki_source",
      "room_attachment",
      "library_upload",
      "other",
    ),
    id: fc.stringMatching(/^b-[0-9]{1,3}$/),
  });

  const fromFieldArb = fc.oneof(
    fc.constant(undefined),
    fc.constant(null),
    fc.constant("invalid"),
    fc.constant(42),
    fc.constant({ binding_kind: "wiki_page" }),
    fc.array(bindingArb, { maxLength: 6 }),
  );

  it("never throws on missing/null/non-array from and blocks only when manage=false and every binding is wiki", () => {
    fc.assert(
      fc.property(fc.boolean(), fromFieldArb, (manage, rawFrom) => {
        const doc = {
          capabilities: { manage },
          from: rawFrom,
          id: "doc-1",
        } as unknown as TeamHubDocument;

        const actual = canAddDocumentToRoom(doc);
        const bindings = Array.isArray(rawFrom) ? rawFrom : [];
        const allWiki =
          bindings.length > 0 &&
          bindings.every(
            (b) =>
              b.binding_kind === "wiki_page" ||
              b.binding_kind === "wiki_source",
          );
        const expected = manage || !allWiki;
        expect(actual).toBe(expected);
      }),
      { numRuns: 100 },
    );
  });
});

describe("isSameLocalPiModel empty selector guard [d0013207a]", () => {
  const selectorArb = fc.oneof(
    fc.constant(undefined),
    fc.constant(null),
    fc.constant(""),
    fc.constant("   "),
    fc.constant("localmodels-library/"),
    fc.constant("pi/"),
    fc.constantFrom(
      "localmodels-library/inkling-2-mini",
      "  localmodels-library/inkling-2-mini  ",
      "localmodels-lib-abc",
      "qwen3-30b",
      "pi/qwen3-30b",
    ),
    fc.string({ maxLength: 32 }),
  );

  it("always returns false when either side normalizes to empty, and forms an equivalence relation on non-empty selectors", () => {
    fc.assert(
      fc.property(selectorArb, selectorArb, selectorArb, (a, b, c) => {
        const na = normalizeLocalPiModel(a);
        const nb = normalizeLocalPiModel(b);
        const sameAB = isSameLocalPiModel(a, b);
        const sameBA = isSameLocalPiModel(b, a);

        // Symmetry always holds
        expect(sameAB).toBe(sameBA);

        // Empty selector guard: even when a === b, empty normalized selector never matches
        if (!na || !nb) {
          expect(sameAB).toBe(false);
          if (!na) expect(isSameLocalPiModel(a, a)).toBe(false);
        } else {
          // Reflexive on non-empty normalized selectors
          expect(isSameLocalPiModel(a, a)).toBe(true);
          expect(sameAB).toBe(na === nb);
          // Invariant under re-normalizing arguments
          expect(isSameLocalPiModel(na, nb)).toBe(sameAB);
        }

        // Transitivity
        if (sameAB && isSameLocalPiModel(b, c)) {
          expect(isSameLocalPiModel(a, c)).toBe(true);
        }
      }),
      { numRuns: 150 },
    );
  });
});

describe("workingNowRooms filtering and preview bounds [4316f2f17]", () => {
  const roomArb: fc.Arbitrary<TeamHubRoomListItem> = fc
    .record({
      authorKind: fc.constantFrom(
        "human" as const,
        "agent" as const,
        undefined,
      ),
      body: fc.oneof(
        fc.constant(""),
        fc.stringMatching(/^[a-zA-Z0-9 *#_-]{1,180}$/),
      ),
      id: fc.stringMatching(/^r-[0-9]{1,3}$/),
      kind: fc.constantFrom(
        "room" as const,
        "direct" as const,
        "thread" as const,
      ),
      name: fc.constantFrom("Alpha", "Beta", "Gamma"),
    })
    .map((spec) => ({
      created_at: "2026-06-01T00:00:00Z",
      created_by: {
        display_name: "Owner",
        id: "owner-1",
        kind: "human" as const,
        tenant_id: "tenant-1",
      },
      id: spec.id,
      kind: spec.kind,
      ...(spec.authorKind !== undefined
        ? {
            latest_message: {
              author: {
                display_name: "Author",
                id: "actor-1",
                kind: spec.authorKind,
                tenant_id: "tenant-1",
              },
              created_at: "2026-06-01T00:00:00Z",
              id: `m-${spec.id}`,
              raw_message: spec.body,
              room_seq: 1,
            },
          }
        : {}),
      latest_room_seq: 0,
      name: spec.name,
      read_through_room_seq: 0,
      tenant_id: "tenant-1",
      unread_mention_count: 0,
      unread_message_count: 0,
      updated_at: "2026-06-01T00:00:00Z",
    }));

  it("preserves room order, excludes threads and activeRoomId, bounds previews <= 81 chars, and maps phases deterministically", () => {
    fc.assert(
      fc.property(
        fc.uniqueArray(roomArb, { maxLength: 10, selector: (r) => r.id }),
        fc.array(fc.stringMatching(/^r-[0-9]{1,3}$/), { maxLength: 12 }),
        fc.option(fc.stringMatching(/^r-[0-9]{1,3}$/), { nil: undefined }),
        (rooms, runningIds, activeRoomId) => {
          const result = workingNowRooms(rooms, runningIds, activeRoomId);
          const runningSet = new Set(runningIds);
          const expectedIds = rooms
            .filter(
              (room) =>
                room.kind !== "thread" &&
                room.id !== activeRoomId &&
                runningSet.has(room.id),
            )
            .map((room) => room.id);

          expect(result.map((r) => r.id)).toEqual(expectedIds);

          const byId = new Map(rooms.map((r) => [r.id, r]));
          for (const entry of result) {
            const room = byId.get(entry.id)!;
            expect(room.kind).not.toBe("thread");
            expect(entry.id).not.toBe(activeRoomId);
            expect(entry.preview.length).toBeLessThanOrEqual(81);
            const expectedPhase =
              room.latest_message?.author.kind === "human"
                ? "on-your-message"
                : room.latest_message?.author.kind === "agent"
                  ? "replying"
                  : "working";
            expect(entry.phase).toBe(expectedPhase);
          }
        },
      ),
      { numRuns: 100 },
    );
  });
});

describe("sameMomentStarts excluded indices and non-overlapping pairing [6da1dc729]", () => {
  const baseEpoch = Date.UTC(2026, 5, 1, 10, 0, 0);

  const msgSpecArb = fc.record({
    authorId: fc.constantFrom("u1", "u2", "a1"),
    deltaMs: fc.integer({ min: -500, max: 6000 }),
    kind: fc.constantFrom(
      "conversation" as const,
      "room_notice" as const,
      "agent_runtime" as const,
    ),
  });

  it("never pairs excluded indices, produces strictly non-overlapping pairs, and satisfies SAME_MOMENT_MS & distinct-author rules", () => {
    fc.assert(
      fc.property(
        fc.array(msgSpecArb, { maxLength: 16 }),
        fc.array(fc.integer({ min: 0, max: 16 }), { maxLength: 8 }),
        (specs, excludedList) => {
          let t = baseEpoch;
          const messages: TeamHubMessage[] = specs.map((spec, index) => {
            t += spec.deltaMs;
            return {
              attachments: [],
              author: {
                display_name: spec.authorId,
                id: spec.authorId,
                kind: spec.authorId.startsWith("a") ? "agent" : "human",
                tenant_id: "tenant-1",
              },
              created_at: new Date(t).toISOString(),
              id: `msg-${index}`,
              message_kind: spec.kind,
              raw_message: `Hello ${index}`,
              room_id: "room-1",
              segments: [{ content: `Hello ${index}`, type: "text" }],
              tenant_id: "tenant-1",
            };
          });

          const excluded = new Set(excludedList);
          const starts = sameMomentStarts(messages, excluded);

          for (let k = 0; k < starts.length; k += 1) {
            const idx = starts[k]!;
            expect(idx).toBeGreaterThanOrEqual(0);
            expect(idx).toBeLessThan(messages.length - 1);
            expect(excluded.has(idx)).toBe(false);
            expect(excluded.has(idx + 1)).toBe(false);
            if (k > 0) {
              expect(idx).toBeGreaterThanOrEqual(starts[k - 1]! + 2);
            }
            const first = messages[idx]!;
            const second = messages[idx + 1]!;
            expect(first.message_kind).not.toBe("room_notice");
            expect(second.message_kind).not.toBe("room_notice");
            expect(first.author.id).not.toBe(second.author.id);
            const gap =
              Date.parse(second.created_at) - Date.parse(first.created_at);
            expect(gap).toBeGreaterThanOrEqual(0);
            expect(gap).toBeLessThanOrEqual(SAME_MOMENT_MS);
          }
        },
      ),
      { numRuns: 100 },
    );
  });
});

describe("roomToOpenOnReturn selection and ignored-room guards [6da1dc729]", () => {
  const factArb: fc.Arbitrary<RoomReturnFact> = fc.record({
    id: fc.constantFrom("r1", "r2", "r3", "r4", "t1"),
    kind: fc.constantFrom("room", "direct", "thread"),
    seq: fc.integer({ min: 0, max: 20 }),
  });

  it("blocks when dialogOpen/writing/short-away, skips ignored & thread & active rooms, and opens iff exactly one eligible room advanced", () => {
    fc.assert(
      fc.property(
        fc.uniqueArray(factArb, { maxLength: 5, selector: (r) => r.id }),
        fc.uniqueArray(factArb, { maxLength: 5, selector: (r) => r.id }),
        fc.array(fc.constantFrom("r1", "r2", "r3", "r4", "t1"), {
          maxLength: 3,
        }),
        fc.option(fc.constantFrom("r1", "r2", "r3"), { nil: undefined }),
        fc.integer({ min: 0, max: AWAY_BEFORE_RETURN_MS * 2 }),
        fc.boolean(),
        fc.boolean(),
        (
          before,
          after,
          ignoredList,
          activeRoomId,
          hiddenForMs,
          dialogOpen,
          writing,
        ) => {
          const ignored = new Set<string>(ignoredList);
          const selected = roomToOpenOnReturn({
            activeRoomId,
            after,
            before,
            dialogOpen,
            hiddenForMs,
            ignoredRoomIds: ignored,
            writing,
          });

          if (
            dialogOpen ||
            writing ||
            hiddenForMs < AWAY_BEFORE_RETURN_MS ||
            before.length === 0
          ) {
            expect(selected).toBeUndefined();
            return;
          }

          const prior = new Map(before.map((r) => [r.id, r.seq]));
          const changed = after.filter((r) => {
            if (r.kind === "thread" || ignored.has(r.id)) return false;
            const prev = prior.get(r.id);
            return prev === undefined ? r.seq > 0 : r.seq > prev;
          });

          if (changed.length === 1 && changed[0]!.id !== activeRoomId) {
            expect(selected).toBe(changed[0]!.id);
          } else {
            expect(selected).toBeUndefined();
          }

          if (selected !== undefined) {
            expect(ignored.has(selected)).toBe(false);
            expect(selected).not.toBe(activeRoomId);
          }
        },
      ),
      { numRuns: 150 },
    );
  });
});

describe("createAgentAvatarStatusStore selective notifications [fd65469fe]", () => {
  const actorIds = ["a1", "a2", "a3", "a4"] as const;
  const activityArb = fc.record({
    detail: fc.option(fc.constantFrom("src/a.ts", "src/b.ts"), {
      nil: undefined,
    }),
    id: fc.constantFrom("act-1", "act-2"),
    label: fc.constantFrom("Reading", "Editing", "Testing"),
  });
  const statusArb: fc.Arbitrary<AgentAvatarStatus> = fc.record({
    activities: fc.array(activityArb, { maxLength: 3 }),
    status: fc.constantFrom("thinking", "working", "waiting"),
  });

  function structurallyEqual(
    left: AgentAvatarStatus | undefined,
    right: AgentAvatarStatus | undefined,
  ): boolean {
    if (left === right) return true;
    if (!left || !right) return false;
    if (left.status !== right.status) return false;
    if (left.activities.length !== right.activities.length) return false;
    return left.activities.every(
      (a, idx) =>
        a.id === right.activities[idx]!.id &&
        a.label === right.activities[idx]!.label &&
        a.detail === right.activities[idx]!.detail,
    );
  }

  it("notifies only subscribed actors whose status structurally changed and preserves object identity for unchanged actors", () => {
    const mapSpecArb = fc.array(
      fc.tuple(fc.constantFrom(...actorIds), statusArb),
      { maxLength: 4 },
    );

    fc.assert(
      fc.property(
        fc.array(mapSpecArb, { minLength: 1, maxLength: 12 }),
        fc.constantFrom(...actorIds),
        (updates, unsubActor) => {
          const store = createAgentAvatarStatusStore();
          const counts = new Map<string, number>();
          const unsubs = new Map<string, () => void>();

          for (const actorId of actorIds) {
            counts.set(actorId, 0);
            unsubs.set(
              actorId,
              store.subscribe(actorId, () => {
                counts.set(actorId, (counts.get(actorId) ?? 0) + 1);
              }),
            );
          }

          let unsubscribed = false;

          for (let step = 0; step < updates.length; step += 1) {
            if (step === Math.floor(updates.length / 2) && !unsubscribed) {
              // Unsubscribe twice to verify idempotence
              unsubs.get(unsubActor)!();
              unsubs.get(unsubActor)!();
              unsubscribed = true;
            }

            const prevSnapshots = new Map<
              string,
              AgentAvatarStatus | undefined
            >(actorIds.map((id) => [id, store.getStatus(id)]));
            const prevCounts = new Map(counts);

            const nextMap = new Map<string, AgentAvatarStatus>(updates[step]);
            store.update(nextMap);

            for (const actorId of actorIds) {
              const prev = prevSnapshots.get(actorId);
              const incoming = nextMap.get(actorId);
              const changed = !structurallyEqual(prev, incoming);
              const isSubscribed = !(unsubscribed && actorId === unsubActor);

              if (!changed) {
                expect(counts.get(actorId)).toBe(prevCounts.get(actorId));
                // Reference identity preserved when unchanged
                expect(store.getStatus(actorId)).toBe(prev);
              } else {
                expect(counts.get(actorId)).toBe(
                  prevCounts.get(actorId)! + (isSubscribed ? 1 : 0),
                );
                expect(store.getStatus(actorId)).toEqual(incoming);
              }
            }
          }

          // Empty update clears every status
          store.update(new Map());
          for (const actorId of actorIds) {
            expect(store.getStatus(actorId)).toBeUndefined();
          }

          for (const unsub of unsubs.values()) unsub();
        },
      ),
      { numRuns: 80 },
    );
  });
});

describe("teamhub-cache-cleanup registry lifecycle [34cf41fcb]", () => {
  type CleanerOp =
    | { kind: "register"; selfUnregister: boolean }
    | { kind: "unregister"; index: number }
    | { kind: "run" };

  const opArb: fc.Arbitrary<CleanerOp> = fc.oneof(
    fc.record({
      kind: fc.constant("register" as const),
      selfUnregister: fc.boolean(),
    }),
    fc.record({
      index: fc.integer({ min: 0, max: 10 }),
      kind: fc.constant("unregister" as const),
    }),
    fc.constant({ kind: "run" as const }),
  );

  it("runs every registered cleaner once per invocation, honors duplicate/self unregisters, and snapshots iteration safely", () => {
    fc.assert(
      fc.property(fc.array(opArb, { maxLength: 30 }), (ops) => {
        const entries: {
          active: boolean;
          calls: number;
          selfUnregister: boolean;
          unregister: () => void;
        }[] = [];

        try {
          for (const op of ops) {
            if (op.kind === "register") {
              const entry = {
                active: true,
                calls: 0,
                selfUnregister: op.selfUnregister,
                unregister: () => {},
              };
              entry.unregister = registerTeamHubCacheCleaner(() => {
                entry.calls += 1;
                if (entry.selfUnregister) {
                  entry.unregister();
                  entry.active = false;
                }
              });
              entries.push(entry);
            } else if (op.kind === "unregister") {
              if (entries.length === 0) continue;
              const target = entries[op.index % entries.length]!;
              target.unregister();
              target.unregister(); // idempotent duplicate unregister
              target.active = false;
            } else {
              const expectedCalls = entries.map(
                (entry) => entry.calls + (entry.active ? 1 : 0),
              );
              runTeamHubCacheCleaners();
              entries.forEach((entry, idx) => {
                expect(entry.calls).toBe(expectedCalls[idx]);
              });
            }
          }
        } finally {
          for (const entry of entries) {
            entry.unregister();
          }
        }
      }),
      { numRuns: 80 },
    );
  });
});
