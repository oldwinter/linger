import fc from "fast-check";
import { describe, expect, it } from "vitest";

import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import type { TeamHubWorkItem } from "@/features/teamhub/teamhub-types";
import { translate } from "@/i18n/language";

import { loadNoteFromThatDay, noteFromThatDay } from "./note-from-that-day";
import {
  clearWorkItemDashboardFilters,
  createWorkItemDashboardFilters,
  EMPTY_WORK_ITEM_DASHBOARD_FILTERS,
  hasWorkItemDashboardFilters,
  hasWorkItemDashboardNarrowingFilters,
  WORK_ITEM_DASHBOARD_ASSIGNMENTS,
  WORK_ITEM_DASHBOARD_EXECUTION_STATUSES,
  WORK_ITEM_DASHBOARD_PRIORITIES,
  WORK_ITEM_DASHBOARD_STATES,
  workItemDashboardFiltersSearch,
  workItemDashboardListQuery,
  type WorkItemDashboardFilters,
} from "./work-item-dashboard-filters";
import {
  formatExternalLinkStatus,
  formatWakeSource,
  safeExternalHttpUrl,
} from "./work-item-external-links";
import {
  sanitizeWorkItemBoardSearch,
  workItemPairPath,
} from "./work-item-pair";
import {
  dashboardColumnFor,
  workItemTransitionForColumn,
  type DashboardColumnId,
} from "./work-item-transitions";

// Covers commits:
// - 4b9bda805 (web-external-link-chips-safe-http-url)
// - ff21d182c (work-item-external-url-sanitization-and-wake-formatting, work-item-dashboard-filters-url-roundtrip, work-item-dashboard-column-transition-bijection)
// - 3321f332c (work-item-board-search-sanitization, note-from-that-day-pagination-termination)
// - 6da1dc729 (work-item-dashboard-filters-clear-and-roundtrip)

describe("work-item external URL sanitization and wake/status formatting [4b9bda805, ff21d182c]", () => {
  const urlCandidateArb = fc.oneof(
    fc.constant(undefined),
    fc.string({ maxLength: 60 }),
    fc.webUrl({ validSchemes: ["http", "https"] }),
    fc.webUrl({ validSchemes: ["http", "https"] }).map((u) => `  ${u}  `),
    fc.constantFrom(
      "",
      "   ",
      "https:///hostless",
      "http:///",
      "https://",
      "HTTP://EXAMPLE.COM/path",
      "javascript:alert(1)",
      "data:text/html,hi",
      "file:///etc/passwd",
      "vbscript:msgbox(1)",
      "https://example.com/has space",
      "https://example.com/\nline",
      "/relative/path",
    ),
  );

  it("safeExternalHttpUrl accepts only trimmed parseable http(s) URLs with non-empty hostnames and zero internal whitespace", () => {
    fc.assert(
      fc.property(urlCandidateArb, (raw) => {
        const result = safeExternalHttpUrl(raw);
        let expected: string | undefined;
        if (typeof raw === "string") {
          const trimmed = raw.trim();
          if (/^https?:\/\/[^/\s]\S*$/iu.test(trimmed)) {
            try {
              const parsed = new URL(trimmed);
              if (
                (parsed.protocol === "http:" || parsed.protocol === "https:") &&
                parsed.hostname
              ) {
                expected = trimmed;
              }
            } catch {
              expected = undefined;
            }
          }
        }
        expect(result).toBe(expected);
        if (result !== undefined) {
          expect(result).toBe(raw!.trim());
          expect(/\s/.test(result)).toBe(false);
          const parsed = new URL(result);
          expect(["http:", "https:"]).toContain(parsed.protocol);
          expect(parsed.hostname.length).toBeGreaterThan(0);
        }
      }),
      { numRuns: 150 },
    );
  });

  it("formatWakeSource and formatExternalLinkStatus never throw and return empty iff trimmed input is empty", () => {
    const tokenArb = fc.oneof(
      fc.constantFrom(
        "",
        "   ",
        "quota_reset",
        "approval",
        "github:pr#402",
        "linear:issue/ENG-12",
        "custom:ref-1",
        "checks_pending",
        "checks_passed",
        "checks_failed",
        "in_progress",
        "changes_requested",
        "unknown_custom_status",
      ),
      fc.stringMatching(/^[a-zA-Z0-9:#/_ -]{0,30}$/),
    );

    fc.assert(
      fc.property(tokenArb, (token) => {
        const wake = formatWakeSource(token, translate);
        const status = formatExternalLinkStatus(token, translate);

        expect(typeof wake).toBe("string");
        expect(typeof status).toBe("string");

        if (token.trim() === "") {
          expect(wake).toBe("");
          expect(status).toBe("");
        } else if (/^[a-zA-Z0-9]/.test(token.trim())) {
          expect(wake.length).toBeGreaterThan(0);
          expect(status.length).toBeGreaterThan(0);
        }
      }),
      { numRuns: 100 },
    );
  });
});

describe("work-item dashboard filters URL roundtrip, clear, and list query [ff21d182c, 6da1dc729]", () => {
  const validFiltersArb: fc.Arbitrary<WorkItemDashboardFilters> = fc.record({
    archived: fc.boolean(),
    assignment: fc.constantFrom(...WORK_ITEM_DASHBOARD_ASSIGNMENTS),
    execution: fc.constantFrom("", ...WORK_ITEM_DASHBOARD_EXECUTION_STATUSES),
    goal: fc.oneof(fc.constant(""), fc.stringMatching(/^goal_[a-z0-9]{4,10}$/)),
    priority: fc.constantFrom("", ...WORK_ITEM_DASHBOARD_PRIORITIES),
    room: fc.oneof(fc.constant(""), fc.stringMatching(/^[a-z0-9_-]{1,12}$/)),
    state: fc.constantFrom("", ...WORK_ITEM_DASHBOARD_STATES),
    text: fc.oneof(
      fc.constant(""),
      fc.stringMatching(/^[a-zA-Z0-9][a-zA-Z0-9 ]{0,15}$/),
    ),
  });

  it("round-trips canonical filters via URLSearchParams, aligns narrowing/clear helpers, and emits only allowlisted list query fields", () => {
    fc.assert(
      fc.property(
        validFiltersArb,
        fc.option(fc.stringMatching(/^actor-[0-9]{1,3}$/), { nil: undefined }),
        (filters, actorId) => {
          const search = workItemDashboardFiltersSearch(filters);
          const roundTripped = createWorkItemDashboardFilters(
            new URLSearchParams(search),
          );
          expect(roundTripped).toEqual(filters);

          // Narrowing predicate equals overall filters predicate (including room)
          expect(hasWorkItemDashboardNarrowingFilters(filters)).toBe(
            hasWorkItemDashboardFilters(filters),
          );

          // Clear resets EVERY field including room
          const cleared = clearWorkItemDashboardFilters(filters);
          expect(cleared).toEqual(EMPTY_WORK_ITEM_DASHBOARD_FILTERS);
          expect(hasWorkItemDashboardFilters(cleared)).toBe(false);
          expect(hasWorkItemDashboardNarrowingFilters(cleared)).toBe(false);
          expect(workItemDashboardFiltersSearch(cleared)).toBe("");

          // List query contains only allowlisted non-empty keys
          const query = workItemDashboardListQuery(filters, actorId);
          const allowedKeys = new Set([
            "archived",
            "assignee_actor_id",
            "execution_status",
            "priority",
            "state",
          ]);
          for (const key of Object.keys(query)) {
            expect(allowedKeys.has(key)).toBe(true);
          }
          expect(query.archived).toBe(filters.archived ? true : undefined);
          expect(query.state).toBe(filters.state || undefined);
          expect(query.priority).toBe(filters.priority || undefined);
          expect(query.execution_status).toBe(filters.execution || undefined);
          expect(query.assignee_actor_id).toBe(
            filters.assignment === "mine" && actorId ? actorId : undefined,
          );
        },
      ),
      { numRuns: 100 },
    );
  });

  it("sanitizes arbitrary malformed URLSearchParams to valid allowlisted enum values", () => {
    fc.assert(
      fc.property(
        fc.dictionary(
          fc.constantFrom(
            "state",
            "priority",
            "assignment",
            "execution",
            "archived",
            "room",
            "q",
            "evil",
          ),
          fc.string({ maxLength: 24 }),
        ),
        (rawDict) => {
          const params = new URLSearchParams(rawDict);
          const parsed = createWorkItemDashboardFilters(params);

          expect(["", ...WORK_ITEM_DASHBOARD_STATES]).toContain(parsed.state);
          expect(["", ...WORK_ITEM_DASHBOARD_PRIORITIES]).toContain(
            parsed.priority,
          );
          expect([...WORK_ITEM_DASHBOARD_ASSIGNMENTS]).toContain(
            parsed.assignment,
          );
          expect(["", ...WORK_ITEM_DASHBOARD_EXECUTION_STATUSES]).toContain(
            parsed.execution,
          );
          expect(typeof parsed.archived).toBe("boolean");
          expect(parsed.room).toBe(parsed.room.trim());
        },
      ),
      { numRuns: 100 },
    );
  });
});

describe("work-item dashboard column transition bijection [ff21d182c]", () => {
  const columns: readonly DashboardColumnId[] = [
    "todo",
    "in-progress",
    "waiting",
    "done",
    "closed",
  ];

  const makeWorkItem = (
    state: TeamHubWorkItem["state"],
    resolution?: TeamHubWorkItem["resolution"],
    executionStatus?: NonNullable<TeamHubWorkItem["task_execution"]>["status"],
  ): TeamHubWorkItem =>
    ({
      assignees: [],
      created_at: "2026-06-01T00:00:00Z",
      id: "wi-1",
      origin_room_id: "room-1",
      priority: "medium",
      ...(resolution ? { resolution } : {}),
      state,
      ...(executionStatus
        ? {
            task_execution: {
              run_id: "run-1",
              status: executionStatus,
              updated_at: "2026-06-01T00:00:00Z",
            },
          }
        : {}),
      tenant_id: "tenant-1",
      title: "Item",
      updated_at: "2026-06-01T00:00:00Z",
      version: 1,
    }) as unknown as TeamHubWorkItem;

  it("is total over all valid state/resolution pairs and any permitted transition maps directly to the target column", () => {
    fc.assert(
      fc.property(
        fc.constantFrom<TeamHubWorkItem["state"]>(
          ...WORK_ITEM_DASHBOARD_STATES,
        ),
        fc.option(
          fc.constantFrom<NonNullable<TeamHubWorkItem["resolution"]>>(
            "completed",
            "not_planned",
            "duplicate",
            "failed",
          ),
          { nil: undefined },
        ),
        fc.option(
          fc.constantFrom<
            NonNullable<TeamHubWorkItem["task_execution"]>["status"]
          >(...WORK_ITEM_DASHBOARD_EXECUTION_STATUSES),
          { nil: undefined },
        ),
        fc.constantFrom<DashboardColumnId>(...columns),
        (state, resolution, execStatus, targetCol) => {
          const item = makeWorkItem(state, resolution, execStatus);
          const currentCol = dashboardColumnFor(item);
          expect(columns).toContain(currentCol);

          const transition = workItemTransitionForColumn(item, targetCol);
          if (currentCol === targetCol) {
            expect(transition).toBeNull();
            return;
          }

          // For unmanaged non-resolved items, EVERY other column including 'waiting' has a transition
          if (!execStatus && state !== "resolved") {
            expect(transition).not.toBeNull();
          }

          if (transition !== null) {
            const updated: TeamHubWorkItem = {
              ...item,
              resolution: transition.resolution,
              state: transition.state,
            };
            expect(dashboardColumnFor(updated)).toBe(targetCol);
          }
        },
      ),
      { numRuns: 150 },
    );
  });
});

describe("sanitizeWorkItemBoardSearch and workItemPairPath [3321f332c]", () => {
  const ALLOWED_KEYS = new Set([
    "room",
    "q",
    "state",
    "priority",
    "assignment",
    "execution",
    "archived",
    "sort",
  ]);

  it("strips non-allowlisted keys/invalid values, is idempotent, never throws, and encodes pair paths safely", () => {
    const rawSearchArb = fc.oneof(
      fc.constant(undefined),
      fc.constant(null),
      fc.string({ maxLength: 80 }),
      fc
        .array(
          fc.tuple(
            fc.constantFrom(
              "state",
              "priority",
              "sort",
              "assignment",
              "execution",
              "archived",
              "room",
              "q",
              "redirect",
              "next",
              "javascript",
              "__proto__",
            ),
            fc.constantFrom(
              "open",
              "waiting",
              "high",
              "priority",
              "newest",
              "mine",
              "true",
              "false",
              "bogus",
              "https://evil.test",
              "<script>alert(1)</script>",
              "room-1",
            ),
          ),
          { maxLength: 8 },
        )
        .chain((pairs) =>
          fc.boolean().map((withQuestion) => {
            const qs = new URLSearchParams(pairs).toString();
            return withQuestion ? `?${qs}` : qs;
          }),
        ),
    );

    const idSegmentArb = fc
      .array(fc.constantFrom("a", "1", "/", "?", "&", "#", "%", " ", "-"), {
        minLength: 1,
        maxLength: 12,
      })
      .map((parts) => parts.join(""));

    fc.assert(
      fc.property(
        rawSearchArb,
        idSegmentArb,
        idSegmentArb,
        idSegmentArb,
        (rawSearch, tenantId, leftId, rightId) => {
          const sanitized = sanitizeWorkItemBoardSearch(rawSearch);
          // Idempotence
          expect(sanitizeWorkItemBoardSearch(sanitized)).toBe(sanitized);
          expect(sanitizeWorkItemBoardSearch(`?${sanitized}`)).toBe(sanitized);

          const params = new URLSearchParams(sanitized);
          for (const key of params.keys()) {
            expect(ALLOWED_KEYS.has(key)).toBe(true);
          }

          const pairPath = workItemPairPath(
            tenantId,
            leftId,
            rightId,
            rawSearch ?? undefined,
          );
          expect(
            pairPath.startsWith(
              `/t/${encodeURIComponent(tenantId)}/dashboard/side-by-side?`,
            ),
          ).toBe(true);
          const parsedUrl = new URL(pairPath, "https://app.invalid");
          expect(parsedUrl.searchParams.get("left")).toBe(leftId);
          expect(parsedUrl.searchParams.get("right")).toBe(rightId);
          expect(parsedUrl.searchParams.get("from")).toBe(
            sanitized ? sanitized : null,
          );
        },
      ),
      { numRuns: 100 },
    );
  });
});

describe("loadNoteFromThatDay pagination termination and non-undefined contract [3321f332c]", () => {
  const dayArb = fc.constantFrom(
    "2026-06-05",
    "2026-06-04",
    "2026-06-03",
    "2026-06-02",
    "2026-06-01",
  );

  const pageSpecArb = fc.record({
    hasMore: fc.boolean(),
    items: fc.array(
      fc.record({
        date: dayArb,
        text: fc.oneof(
          fc.constant(""),
          fc.constant("   "),
          fc.constantFrom("Daily note", "  Trimmed note  "),
        ),
      }),
      { maxLength: 4 },
    ),
    nextCursor: fc.option(fc.constantFrom("cur-1", "cur-2", "cur-3", ""), {
      nil: undefined,
    }),
  });

  it("always terminates in bounded steps even with cyclic cursors and resolves strictly to non-empty string or null (never undefined)", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(pageSpecArb, { minLength: 1, maxLength: 6 }),
        dayArb,
        async (pages, targetDay) => {
          let calls = 0;
          const client = {
            api: {
              GET: async () => {
                const page = pages[calls % pages.length]!;
                calls += 1;
                return {
                  data: {
                    items: page.items,
                    page: {
                      has_more: page.hasMore,
                      next_cursor: page.nextCursor,
                    },
                  },
                };
              },
            },
          } as unknown as TeamHubClient;

          const result = await loadNoteFromThatDay(
            client,
            "tenant-1",
            targetDay,
          );

          // Must never resolve to undefined (TanStack Query invariant)
          expect(result).not.toBeUndefined();
          expect(
            result === null ||
              (typeof result === "string" && result.trim().length > 0),
          ).toBe(true);
          // Must terminate in bounded calls (at most distinct non-empty cursors + 1 = 4)
          expect(calls).toBeLessThanOrEqual(5);

          // Sanity check noteFromThatDay pure helper on first page
          const firstMatch = noteFromThatDay(pages[0]!.items, targetDay);
          if (firstMatch !== undefined) {
            expect(firstMatch.trim().length).toBeGreaterThan(0);
          }
        },
      ),
      { numRuns: 80 },
    );
  });
});
