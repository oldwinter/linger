// @vitest-environment jsdom
import { QueryClient } from "@tanstack/react-query";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";

import {
  addRecentDocument,
  clearAllRecentDocuments,
  clearRecentDocuments,
  hasRecentDocuments,
  readRecentDocuments,
  recordRecentDocument,
  removeRecentDocument,
  writeRecentDocuments,
  type RecentDocument,
} from "@/features/library/recent-documents";
import { RECENT_DOCUMENTS_PREFIX } from "@/features/library/recent-documents-storage";
import { writeLastModelsComputer } from "@/features/local-models/last-models-computer";
import {
  carryMeeting,
  carriedMeetingSnapshot,
  currentMeetingPlaybackSession,
} from "@/features/memory/meeting-carry";
import {
  clearMeetingPlaybackSpeed,
  DEFAULT_MEETING_PLAYBACK_RATE,
  hasMeetingPlaybackSpeed,
  MEETING_PLAYBACK_RATES,
  readMeetingPlaybackSpeed,
  writeMeetingPlaybackSpeed,
  type MeetingPlaybackRate,
} from "@/features/memory/meeting-playback-speed";
import { dismissBackgroundFailure } from "@/features/rooms/chat/chat-notice-dismissal";
import {
  hasRoomDrafts,
  writeRoomComposerDraft,
} from "@/features/rooms/room-drafts";
import {
  clearRoomMentionPreferences,
  hasRoomMentionPreferences,
  muteRoomMention,
  readRoomMentionMute,
  readRoomMentionSnooze,
  writeRoomMentionMute,
  writeRoomMentionSnooze,
} from "@/features/rooms/room-mention-snooze";
import {
  clearRoomSnoozes,
  hasRoomSnoozes,
  readRoomSnooze,
  writeRoomSnooze,
} from "@/features/rooms/room-snooze";
import {
  clearRoomUnreadFilter,
  hasRoomUnreadFilter,
  readRoomFilterMode,
  writeRoomFilterMode,
  type RoomFilterMode,
} from "@/features/rooms/room-unread-filter";
import {
  clearGlobalSearchHistory,
  clearGlobalSearchQueries,
  hasGlobalSearchHistory,
  readGlobalSearchStore,
  recordGlobalSearchQuery,
  removeGlobalSearchQuery,
} from "@/features/search/global-search-recent";
import { GLOBAL_SEARCH_RECENT_PREFIX } from "@/features/search/global-search-recent-storage";
import {
  addRecentWikiPage,
  clearAllRecentWikiPages,
  clearRecentWikiPages,
  hasRecentWikiPages,
  readRecentWikiPages,
  recordRecentWikiPage,
  removeRecentWikiPage,
  writeRecentWikiPages,
  type RecentWikiPage,
} from "@/features/wiki/recent-wiki-pages";
import { RECENT_WIKI_PAGES_PREFIX } from "@/features/wiki/recent-wiki-pages-storage";
import { WIKI_DISPLAY_PREFIX } from "@/features/wiki/wiki-display-storage";
import { dismissWikiRefreshFailure } from "@/features/wiki/wiki-refresh-dismissal";
import {
  ACCOUNT_PREFERENCE_KEY_PREFIXES,
  storedPreferenceKeys,
} from "@/lib/local-preference-keys";

import { clearLocalAuthenticatedState } from "./local-authenticated-state";

const idArb = fc.stringMatching(/^[a-z0-9][a-z0-9_-]{0,10}$/);
const accountIdArb = fc.constantFrom("acct-a", "acct-b", "acct-c");
const tenantIdArb = fc.constantFrom("tenant-1", "tenant-2", "tenant-3");
const nonEmptyTextArb = fc
  .string({ minLength: 1, maxLength: 20 })
  .filter((value) => value.trim().length > 0);

// Covers commit 934421bba across all 8 browser preference & logout scrubbing invariants.
describe("browser preference key pruning, tenant isolation, and logout scrubbing [934421bba]", () => {
  it("recent-documents: enforces per-(account, tenant) isolation, cap=5, dedup, and empty-key pruning", () => {
    const usableDocArb: fc.Arbitrary<RecentDocument> = fc.record({
      formatLabel: fc.constantFrom("Markdown", "PDF", ""),
      id: idArb,
      name: nonEmptyTextArb,
      openedAt: fc.constant("2026-06-01T00:00:00Z"),
    });
    const unusableDocArb: fc.Arbitrary<RecentDocument> = fc.oneof(
      fc.record({
        formatLabel: fc.constant(""),
        id: fc.constantFrom("", "   "),
        name: nonEmptyTextArb,
        openedAt: fc.constant(""),
      }),
      fc.record({
        formatLabel: fc.constant(""),
        id: idArb,
        name: fc.constantFrom("", "   "),
        openedAt: fc.constant(""),
      }),
    );

    type Op =
      | { account: string; doc: RecentDocument; kind: "record"; tenant: string }
      | { account: string; docId: string; kind: "remove"; tenant: string }
      | {
          account: string;
          docs: RecentDocument[];
          kind: "write";
          tenant: string;
        }
      | { account: string; kind: "clear"; tenant: string };

    const opArb: fc.Arbitrary<Op> = fc.oneof(
      fc.record({
        account: accountIdArb,
        doc: fc.oneof(usableDocArb, unusableDocArb),
        kind: fc.constant("record" as const),
        tenant: tenantIdArb,
      }),
      fc.record({
        account: accountIdArb,
        docId: idArb,
        kind: fc.constant("remove" as const),
        tenant: tenantIdArb,
      }),
      fc.record({
        account: accountIdArb,
        docs: fc.array(fc.oneof(usableDocArb, unusableDocArb), {
          maxLength: 8,
        }),
        kind: fc.constant("write" as const),
        tenant: tenantIdArb,
      }),
      fc.record({
        account: accountIdArb,
        kind: fc.constant("clear" as const),
        tenant: tenantIdArb,
      }),
    );

    fc.assert(
      fc.property(fc.array(opArb, { maxLength: 30 }), (ops) => {
        localStorage.clear();
        const model = new Map<string, RecentDocument[]>();
        const keyOf = (a: string, t: string) => `${a}.${t}`;

        for (const op of ops) {
          const k = keyOf(op.account, op.tenant);
          const prev = model.get(k) ?? [];
          if (op.kind === "record") {
            recordRecentDocument(op.account, op.tenant, op.doc);
            const next = addRecentDocument(prev, op.doc);
            if (next.length === 0) model.delete(k);
            else model.set(k, next);
          } else if (op.kind === "remove") {
            removeRecentDocument(op.account, op.tenant, op.docId);
            if (prev.some((item) => item.id === op.docId)) {
              const next = prev.filter((item) => item.id !== op.docId);
              if (next.length === 0) model.delete(k);
              else model.set(k, next);
            }
          } else if (op.kind === "write") {
            writeRecentDocuments(op.account, op.tenant, op.docs);
            const next = op.docs
              .filter((d) => d.id.trim() !== "" && d.name.trim() !== "")
              .slice(0, 5);
            if (next.length === 0) model.delete(k);
            else model.set(k, next);
          } else {
            clearRecentDocuments(op.account, op.tenant);
            model.delete(k);
          }

          // Verify tenant/account isolation, cap=5, unique ids, and empty-key pruning
          for (const a of ["acct-a", "acct-b", "acct-c"]) {
            for (const t of ["tenant-1", "tenant-2", "tenant-3"]) {
              const actual = readRecentDocuments(a, t);
              const expected = model.get(keyOf(a, t)) ?? [];
              expect(actual).toEqual(expected);
              expect(actual.length).toBeLessThanOrEqual(5);
              if (expected.length === 0) {
                expect(
                  localStorage.getItem(`${RECENT_DOCUMENTS_PREFIX}${a}.${t}`),
                ).toBeNull();
              }
            }
          }
          expect(hasRecentDocuments()).toBe(model.size > 0);
        }

        clearAllRecentDocuments();
        expect(hasRecentDocuments()).toBe(false);
        expect(storedPreferenceKeys([RECENT_DOCUMENTS_PREFIX])).toEqual([]);
      }),
      { numRuns: 50 },
    );
  });

  it("recent-wiki-pages: enforces per-(account, tenant) isolation, cap=5, dedup, and empty-key pruning", () => {
    const usablePageArb: fc.Arbitrary<RecentWikiPage> = fc.record({
      id: idArb,
      name: nonEmptyTextArb,
      openedAt: fc.constant("2026-06-01T00:00:00Z"),
      path: idArb.map((slug) => `/t/t1/wiki/${slug}`),
    });
    const unusablePageArb: fc.Arbitrary<RecentWikiPage> = fc.record({
      id: idArb,
      name: nonEmptyTextArb,
      openedAt: fc.constant(""),
      path: fc.constantFrom("", "   "),
    });

    type Op =
      | {
          account: string;
          kind: "record";
          page: RecentWikiPage;
          tenant: string;
        }
      | { account: string; kind: "remove"; pageId: string; tenant: string }
      | {
          account: string;
          kind: "write";
          pages: RecentWikiPage[];
          tenant: string;
        }
      | { account: string; kind: "clear"; tenant: string };

    const opArb: fc.Arbitrary<Op> = fc.oneof(
      fc.record({
        account: accountIdArb,
        kind: fc.constant("record" as const),
        page: fc.oneof(usablePageArb, unusablePageArb),
        tenant: tenantIdArb,
      }),
      fc.record({
        account: accountIdArb,
        kind: fc.constant("remove" as const),
        pageId: idArb,
        tenant: tenantIdArb,
      }),
      fc.record({
        account: accountIdArb,
        kind: fc.constant("write" as const),
        pages: fc.array(fc.oneof(usablePageArb, unusablePageArb), {
          maxLength: 8,
        }),
        tenant: tenantIdArb,
      }),
      fc.record({
        account: accountIdArb,
        kind: fc.constant("clear" as const),
        tenant: tenantIdArb,
      }),
    );

    fc.assert(
      fc.property(fc.array(opArb, { maxLength: 30 }), (ops) => {
        localStorage.clear();
        const model = new Map<string, RecentWikiPage[]>();
        const keyOf = (a: string, t: string) => `${a}.${t}`;

        for (const op of ops) {
          const k = keyOf(op.account, op.tenant);
          const prev = model.get(k) ?? [];
          if (op.kind === "record") {
            recordRecentWikiPage(op.account, op.tenant, op.page);
            const next = addRecentWikiPage(prev, op.page);
            if (next.length === 0) model.delete(k);
            else model.set(k, next);
          } else if (op.kind === "remove") {
            removeRecentWikiPage(op.account, op.tenant, op.pageId);
            if (prev.some((item) => item.id === op.pageId)) {
              const next = prev.filter((item) => item.id !== op.pageId);
              if (next.length === 0) model.delete(k);
              else model.set(k, next);
            }
          } else if (op.kind === "write") {
            writeRecentWikiPages(op.account, op.tenant, op.pages);
            const next = op.pages
              .filter(
                (p) =>
                  p.id.trim() !== "" &&
                  p.name.trim() !== "" &&
                  p.path.trim() !== "",
              )
              .slice(0, 5);
            if (next.length === 0) model.delete(k);
            else model.set(k, next);
          } else {
            clearRecentWikiPages(op.account, op.tenant);
            model.delete(k);
          }

          for (const a of ["acct-a", "acct-b", "acct-c"]) {
            for (const t of ["tenant-1", "tenant-2", "tenant-3"]) {
              const actual = readRecentWikiPages(a, t);
              const expected = model.get(keyOf(a, t)) ?? [];
              expect(actual).toEqual(expected);
              expect(actual.length).toBeLessThanOrEqual(5);
              if (expected.length === 0) {
                expect(
                  localStorage.getItem(`${RECENT_WIKI_PAGES_PREFIX}${a}.${t}`),
                ).toBeNull();
              }
            }
          }
          expect(hasRecentWikiPages()).toBe(model.size > 0);
        }

        clearAllRecentWikiPages();
        expect(hasRecentWikiPages()).toBe(false);
        expect(storedPreferenceKeys([RECENT_WIKI_PAGES_PREFIX])).toEqual([]);
      }),
      { numRuns: 50 },
    );
  });

  it("global-search-recent: caps at 8 deduplicated queries per tenant and prunes empty storage keys", () => {
    const queryArb = fc.oneof(
      fc.constantFrom("", "   ", "\t\n"),
      fc.stringMatching(/^[A-Za-z0-9 ]{1,12}$/),
    );
    type Op =
      | { kind: "record"; query: string; tenant: string }
      | { kind: "remove"; query: string; tenant: string }
      | { kind: "clear"; tenant: string };

    const opArb: fc.Arbitrary<Op> = fc.oneof(
      fc.record({
        kind: fc.constant("record" as const),
        query: queryArb,
        tenant: tenantIdArb,
      }),
      fc.record({
        kind: fc.constant("remove" as const),
        query: queryArb,
        tenant: tenantIdArb,
      }),
      fc.record({
        kind: fc.constant("clear" as const),
        tenant: tenantIdArb,
      }),
    );

    fc.assert(
      fc.property(fc.array(opArb, { maxLength: 30 }), (ops) => {
        localStorage.clear();
        for (const op of ops) {
          if (op.kind === "record") {
            recordGlobalSearchQuery(op.tenant, op.query);
          } else if (op.kind === "remove") {
            removeGlobalSearchQuery(op.tenant, op.query);
          } else {
            clearGlobalSearchQueries(op.tenant);
          }

          let anyNonEmpty = false;
          for (const tenant of ["tenant-1", "tenant-2", "tenant-3"]) {
            const store = readGlobalSearchStore(tenant);
            expect(store.queries.length).toBeLessThanOrEqual(8);
            const lowered = store.queries.map((q) => q.toLocaleLowerCase());
            expect(new Set(lowered).size).toBe(lowered.length);
            if (store.queries.length === 0) {
              expect(
                localStorage.getItem(`${GLOBAL_SEARCH_RECENT_PREFIX}${tenant}`),
              ).toBeNull();
            } else {
              anyNonEmpty = true;
            }
          }
          expect(hasGlobalSearchHistory()).toBe(anyNonEmpty);
        }

        clearGlobalSearchHistory();
        expect(hasGlobalSearchHistory()).toBe(false);
        expect(storedPreferenceKeys([GLOBAL_SEARCH_RECENT_PREFIX])).toEqual([]);
      }),
      { numRuns: 60 },
    );
  });

  it("meeting-playback-speed: deletes key on default rate, ignores invalid rates, and clears all", () => {
    const rateInputArb = fc.oneof(
      fc.constantFrom<number>(...MEETING_PLAYBACK_RATES),
      fc.double({ min: -5, max: 10, noNaN: false }),
    );

    fc.assert(
      fc.property(
        fc.array(fc.tuple(accountIdArb, rateInputArb), { maxLength: 25 }),
        (writes) => {
          localStorage.clear();
          const expected = new Map<string, MeetingPlaybackRate>();

          for (const [accountId, rate] of writes) {
            writeMeetingPlaybackSpeed(accountId, rate as MeetingPlaybackRate);
            const valid = (
              MEETING_PLAYBACK_RATES as readonly number[]
            ).includes(rate);
            if (valid) {
              if (rate === DEFAULT_MEETING_PLAYBACK_RATE) {
                expected.delete(accountId);
              } else {
                expected.set(accountId, rate as MeetingPlaybackRate);
              }
            }

            for (const account of ["acct-a", "acct-b", "acct-c"]) {
              const exp =
                expected.get(account) ?? DEFAULT_MEETING_PLAYBACK_RATE;
              expect(readMeetingPlaybackSpeed(account)).toBe(exp);
              if (!expected.has(account)) {
                expect(
                  localStorage.getItem(
                    `${ACCOUNT_PREFERENCE_KEY_PREFIXES.meetingPlaybackSpeed}${account}`,
                  ),
                ).toBeNull();
              }
            }
            expect(hasMeetingPlaybackSpeed()).toBe(expected.size > 0);
          }

          clearMeetingPlaybackSpeed();
          expect(hasMeetingPlaybackSpeed()).toBe(false);
        },
      ),
      { numRuns: 60 },
    );
  });

  it("room-mention-snooze & mute: prunes empty maps/sets and avoids zombie snooze key on muteRoomMention", () => {
    const now = new Date("2026-06-01T12:00:00Z");
    const futureIso = new Date(now.getTime() + 3_600_000).toISOString();
    const pastIso = new Date(now.getTime() - 3_600_000).toISOString();

    fc.assert(
      fc.property(
        accountIdArb,
        fc.array(
          fc.record({
            expired: fc.boolean(),
            roomId: fc.constantFrom("room-1", "room-2", "room-3"),
          }),
          { maxLength: 6 },
        ),
        fc.array(fc.constantFrom("room-1", "room-2", "room-3", "room-4"), {
          maxLength: 5,
        }),
        (accountId, snoozeEntries, muteRooms) => {
          localStorage.clear();
          const snoozeMap: Record<string, string> = {};
          for (const entry of snoozeEntries) {
            snoozeMap[entry.roomId] = entry.expired ? pastIso : futureIso;
          }

          writeRoomMentionSnooze(accountId, snoozeMap);
          if (Object.keys(snoozeMap).length === 0) {
            expect(
              localStorage.getItem(
                `${ACCOUNT_PREFERENCE_KEY_PREFIXES.roomMentionSnooze}${accountId}`,
              ),
            ).toBeNull();
          }

          const readSnoozes = readRoomMentionSnooze(accountId, now);
          for (const [roomId, until] of Object.entries(snoozeMap)) {
            if (until === futureIso) {
              expect(readSnoozes[roomId]).toBe(futureIso);
            } else {
              expect(readSnoozes[roomId]).toBeUndefined();
            }
          }

          // Writing empty snooze & mute deletes both keys.
          writeRoomMentionSnooze(accountId, {});
          writeRoomMentionMute(accountId, new Set());
          expect(
            localStorage.getItem(
              `${ACCOUNT_PREFERENCE_KEY_PREFIXES.roomMentionSnooze}${accountId}`,
            ),
          ).toBeNull();
          expect(
            localStorage.getItem(
              `${ACCOUNT_PREFERENCE_KEY_PREFIXES.roomMentionMute}${accountId}`,
            ),
          ).toBeNull();
          expect(hasRoomMentionPreferences()).toBe(false);

          // Muting unsnoozed rooms never creates a zombie snooze key.
          for (const roomId of muteRooms) {
            muteRoomMention(accountId, roomId, now);
          }
          expect(
            localStorage.getItem(
              `${ACCOUNT_PREFERENCE_KEY_PREFIXES.roomMentionSnooze}${accountId}`,
            ),
          ).toBeNull();
          expect([...readRoomMentionMute(accountId)].sort()).toEqual(
            [...new Set(muteRooms)].sort(),
          );

          clearRoomMentionPreferences();
          expect(hasRoomMentionPreferences()).toBe(false);
        },
      ),
      { numRuns: 60 },
    );
  });

  it("room-snooze: deletes key when emptied, filters expired entries, and clears all", () => {
    const now = new Date("2026-06-01T12:00:00Z");
    const futureIso = new Date(now.getTime() + 3_600_000).toISOString();
    const pastIso = new Date(now.getTime() - 3_600_000).toISOString();

    fc.assert(
      fc.property(
        fc.array(
          fc.tuple(
            accountIdArb,
            fc.dictionary(
              fc.constantFrom("room-1", "room-2", "room-3"),
              fc.constantFrom(futureIso, pastIso),
            ),
          ),
          { maxLength: 15 },
        ),
        (writes) => {
          localStorage.clear();
          const storedKeys = new Set<string>();
          for (const [accountId, map] of writes) {
            writeRoomSnooze(accountId, map);
            if (Object.keys(map).length === 0) {
              storedKeys.delete(accountId);
              expect(
                localStorage.getItem(
                  `${ACCOUNT_PREFERENCE_KEY_PREFIXES.roomSnooze}${accountId}`,
                ),
              ).toBeNull();
            } else {
              storedKeys.add(accountId);
            }
            const active = readRoomSnooze(accountId, now);
            for (const [roomId, until] of Object.entries(map)) {
              expect(active[roomId]).toBe(
                until === futureIso ? futureIso : undefined,
              );
            }
            expect(hasRoomSnoozes()).toBe(storedKeys.size > 0);
          }

          clearRoomSnoozes();
          expect(hasRoomSnoozes()).toBe(false);
        },
      ),
      { numRuns: 60 },
    );
  });

  it("room-unread-filter: removes key on 'all', round-trips non-default modes, and clears all", () => {
    const modeArb = fc.constantFrom<RoomFilterMode>(
      "all",
      "unread",
      "mentions",
      "running",
    );

    fc.assert(
      fc.property(
        fc.array(fc.tuple(accountIdArb, modeArb), { maxLength: 25 }),
        (writes) => {
          localStorage.clear();
          const expected = new Map<string, RoomFilterMode>();

          for (const [accountId, mode] of writes) {
            writeRoomFilterMode(accountId, mode);
            if (mode === "all") {
              expected.delete(accountId);
            } else {
              expected.set(accountId, mode);
            }
            for (const account of ["acct-a", "acct-b", "acct-c"]) {
              expect(readRoomFilterMode(account)).toBe(
                expected.get(account) ?? "all",
              );
              if (!expected.has(account)) {
                expect(
                  localStorage.getItem(
                    `${ACCOUNT_PREFERENCE_KEY_PREFIXES.roomUnreadFilter}${account}`,
                  ),
                ).toBeNull();
              }
            }
            expect(hasRoomUnreadFilter()).toBe(expected.size > 0);
          }

          clearRoomUnreadFilter();
          expect(hasRoomUnreadFilter()).toBe(false);
        },
      ),
      { numRuns: 60 },
    );
  });

  it("logout scrubbing: clearLocalAuthenticatedState wipes every authenticated prefix, cache, and carried meeting", () => {
    fc.assert(
      fc.property(
        fc.array(accountIdArb, { minLength: 1, maxLength: 3 }),
        fc.array(tenantIdArb, { minLength: 1, maxLength: 3 }),
        fc.array(nonEmptyTextArb, { minLength: 1, maxLength: 5 }),
        (accounts, tenants, texts) => {
          localStorage.clear();
          sessionStorage.clear();

          const queryClient = new QueryClient();
          queryClient.setQueryData(["rooms", "list"], [{ id: "r1" }]);

          for (const accountId of accounts) {
            writeMeetingPlaybackSpeed(accountId, 1.5);
            writeRoomFilterMode(accountId, "unread");
            writeRoomSnooze(accountId, {
              "room-1": "2099-01-01T00:00:00Z",
            });
            writeRoomMentionSnooze(accountId, {
              "room-2": "2099-01-01T00:00:00Z",
            });
            writeRoomMentionMute(accountId, new Set(["room-3"]));

            for (const tenantId of tenants) {
              for (let i = 0; i < texts.length; i += 1) {
                const label = texts[i]!;
                recordRecentDocument(accountId, tenantId, {
                  formatLabel: "Markdown",
                  id: `doc-${i}`,
                  name: label,
                  openedAt: "2026-06-01T00:00:00Z",
                });
                recordRecentWikiPage(accountId, tenantId, {
                  id: `wiki-${i}`,
                  name: label,
                  openedAt: "2026-06-01T00:00:00Z",
                  path: `/t/${tenantId}/wiki/wiki-${i}`,
                });
                recordGlobalSearchQuery(tenantId, label);
              }
              writeRoomComposerDraft(
                { accountId, roomId: "room-1", tenantId },
                {
                  body: texts[0]!,
                  documentContexts: [],
                  documentReferences: [],
                  mentions: [],
                  skillReferences: [],
                },
              );
              writeLastModelsComputer(tenantId, "comp-1");
              localStorage.setItem(
                `${WIKI_DISPLAY_PREFIX}${tenantId}`,
                JSON.stringify({ mode: "compact" }),
              );
              dismissBackgroundFailure(tenantId, "room-1", "timeout");
              dismissWikiRefreshFailure(tenantId, "sig-1");
            }
          }

          const disposeCarried = vi.fn();
          carryMeeting(
            {
              dispose: disposeCarried,
              filename: "standup.mp3",
              href: "/t/t1/meetings/m-1",
              mediaType: "audio/mpeg",
              meetingId: "m-1",
              rate: 1.25,
              seconds: 12,
              src: "blob:meeting-1",
              title: "Standup",
            },
            currentMeetingPlaybackSession(),
          );
          expect(carriedMeetingSnapshot()).toBeDefined();

          clearLocalAuthenticatedState(queryClient);

          expect(hasRecentDocuments()).toBe(false);
          expect(hasRecentWikiPages()).toBe(false);
          expect(hasGlobalSearchHistory()).toBe(false);
          expect(hasMeetingPlaybackSpeed()).toBe(false);
          expect(hasRoomSnoozes()).toBe(false);
          expect(hasRoomMentionPreferences()).toBe(false);
          expect(hasRoomUnreadFilter()).toBe(false);
          expect(hasRoomDrafts()).toBe(false);
          expect(carriedMeetingSnapshot()).toBeUndefined();
          expect(disposeCarried).toHaveBeenCalledTimes(1);
          expect(queryClient.getQueryCache().getAll()).toHaveLength(0);

          const scrubbedPrefixes = [
            ...Object.values(ACCOUNT_PREFERENCE_KEY_PREFIXES),
            RECENT_DOCUMENTS_PREFIX,
            RECENT_WIKI_PAGES_PREFIX,
            GLOBAL_SEARCH_RECENT_PREFIX,
            WIKI_DISPLAY_PREFIX,
            "linger.models.lastComputer:",
            "linger.room-composer-draft:",
            "linger.room-composer-history:",
          ];
          expect(storedPreferenceKeys(scrubbedPrefixes)).toEqual([]);
          expect(sessionStorage.length).toBe(0);
        },
      ),
      { numRuns: 25 },
    );
  });
});
