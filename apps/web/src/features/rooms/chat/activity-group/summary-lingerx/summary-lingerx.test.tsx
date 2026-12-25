import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubActorRef,
  TeamHubMessage,
  TeamHubWorkItem,
} from "@/features/teamhub/teamhub-types";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import {
  type ActivityEntry,
  workItemStatusGlyph,
} from "../activity-group-model";
import { AgentActivityGroup } from "../agent-activity-group";
import type { RoomWorkItemStatusKind } from "../../use-room-work-items";
import {
  activitySummaryStore,
  notifyRoomActivitySummariesReady,
} from "./activity-summary-store";
import {
  buildActivitySummaryRequestItem,
  isActivityGroupSettled,
} from "./payload-builder";
import {
  computeActivityEntrySignature,
  computeActivitySegmentKey,
} from "./segment-key";

const TENANT_ID = "tenant-1";
const ROOM_ID = "room-1";

const SCOUT: TeamHubActorRef = {
  display_name: "Scout",
  id: "agent-scout",
  kind: "agent",
  tenant_id: TENANT_ID,
};

const BUILDER: TeamHubActorRef = {
  display_name: "Builder",
  id: "agent-builder",
  kind: "agent",
  tenant_id: TENANT_ID,
};

const DISPLAY_NAMES: Record<string, string> = {
  [SCOUT.id]: SCOUT.display_name,
  [BUILDER.id]: BUILDER.display_name,
};

function makeCommEntry(
  id: string,
  subject: string,
  sender: TeamHubActorRef = SCOUT,
): ActivityEntry {
  const message: TeamHubMessage = {
    attachments: [],
    author: sender,
    created_at: "2026-12-26T01:00:00Z",
    id,
    message_kind: "conversation",
    raw_message: `${subject}\nFull raw secret stdout with sk-live-secret9876543210`,
    room_id: ROOM_ID,
    segments: [{ content: subject, type: "text" }],
    tenant_id: TENANT_ID,
  };
  return {
    clickable: true,
    createdAt: message.created_at,
    id,
    kind: "agent_progress",
    message,
    messageIndex: 0,
    recipients: [BUILDER],
    sender,
    subject,
  };
}

describe("activity-group summary-lingerx", () => {
  afterEach(() => {
    vi.useRealTimers();
    activitySummaryStore.reset();
    resetLanguageForTest();
  });

  it("computes deterministic order-sensitive segment keys matching Go golden vector", () => {
    const golden = computeActivitySegmentKey(["msg-1", "msg-2"], "linger");
    expect(golden).toBe("linger:f5ae7ce76d1ae8bf");

    const trimmed = computeActivitySegmentKey(
      ["  msg-1 ", "", "   ", "msg-2\t"],
      "linger",
    );
    expect(trimmed).toBe(golden);

    const swapped = computeActivitySegmentKey(["msg-2", "msg-1"], "linger");
    expect(swapped).not.toBe(golden);

    const otherScope = computeActivitySegmentKey(["msg-1", "msg-2"], "herdr");
    expect(otherScope).not.toBe(golden);
    expect(otherScope.startsWith("herdr:")).toBe(true);

    expect(computeActivitySegmentKey(["", "   "])).toBe("");

    // Cross-tier BOM (U+FEFF) and NEL (U+0085) whitespace parity with Go.
    const bomAndNel = computeActivitySegmentKey(
      ["\uFEFFmsg-1\u0085", "\uFEFF\u0085", "\u0085msg-2\uFEFF"],
      "\uFEFFlinger\u0085",
    );
    expect(bomAndNel).toBe(golden);
    expect(
      computeActivitySegmentKey(["\uFEFF", "\u0085", "\uFEFF \u0085"]),
    ).toBe("");

    const sigBase = computeActivityEntrySignature([
      { id: "msg-1", kind: "agent_progress", status: "completed" },
    ]);
    const sigBomNel = computeActivityEntrySignature([
      {
        id: "\uFEFFmsg-1\u0085",
        kind: "\u0085agent_progress\uFEFF",
        status: "\uFEFFcompleted\u0085",
      },
    ]);
    expect(sigBase).not.toBe("");
    expect(sigBomNel).toBe(sigBase);
  });

  it("builds minimal-disclosure payloads and scrubs inline secrets", () => {
    const entries = [
      makeCommEntry(
        "msg-1",
        "Inspecting login timeout with Bearer abcdef12345678",
      ),
      makeCommEntry("msg-2", "Updating retry config sk-live-secret9876543210"),
    ];
    const item = buildActivitySummaryRequestItem(entries, DISPLAY_NAMES);
    expect(item).not.toBeNull();
    expect(item!.segment_key).toBe("linger:f5ae7ce76d1ae8bf");
    expect(item!.entries).toHaveLength(2);
    const serialized = JSON.stringify(item);
    expect(serialized).not.toContain("abcdef12345678");
    expect(serialized).not.toContain("sk-live-secret9876543210");
    expect(serialized).not.toContain("Full raw secret stdout");
  });

  it("batches multiple settled groups in 40ms, hydrates on SSE ready, preserves expanded timeline, and localizes zh-CN/en", async () => {
    vi.useFakeTimers();
    const entriesA = [
      makeCommEntry("msg-1", "Investigated login timeout"),
      makeCommEntry("msg-2", "Finished step 2"),
    ];
    const entriesB = [
      makeCommEntry("msg-3", "Audited retry logic"),
      makeCommEntry("msg-4", "Finished step 4"),
    ];
    const keyA = computeActivitySegmentKey(["msg-1", "msg-2"]);
    const keyB = computeActivitySegmentKey(["msg-3", "msg-4"]);

    const postMock = vi
      .fn()
      // First 40ms coalesced batch: both groups combined in 1 HTTP call, returns pending.
      .mockResolvedValueOnce({
        data: { summaries: {}, pending: [keyA, keyB] },
        response: new Response(null, { status: 200 }),
      })
      // Read-only refetch triggered by SSE room-activity-summaries invalidation.
      .mockResolvedValueOnce({
        data: {
          summaries: {
            [keyA]: {
              zh: "\u6838\u67e5\u767b\u5f55\u8d85\u65f6\u539f\u56e0\u5e76\u66f4\u65b0\u6d4b\u8bd5\u914d\u7f6e",
              en: "Investigated login timeout and updated test config",
              model: "local/qwen-fast",
            },
            [keyB]: {
              zh: "\u5b8c\u6210\u91cd\u8bd5\u903b\u8f91\u5ba1\u8ba1\u4e0e\u56de\u5f52\u9a8c\u8bc1",
              en: "Audited retry logic and verified regression checks",
              model: "local/qwen-fast",
            },
          },
          pending: [],
        },
        response: new Response(null, { status: 200 }),
      });

    const runtime = createTestTeamHubRuntime();
    runtime.client.api.POST = postMock as typeof runtime.client.api.POST;

    const { container } = render(
      <TeamHubRuntimeProvider runtime={runtime}>
        <AgentActivityGroup
          actorDisplayNames={DISPLAY_NAMES}
          entries={entriesA}
          groupKey="g-a"
          onInspectEntry={vi.fn()}
          onOpenProfile={vi.fn()}
          roomId={ROOM_ID}
          settled
        />
        <AgentActivityGroup
          actorDisplayNames={DISPLAY_NAMES}
          entries={entriesB}
          groupKey="g-b"
          onInspectEntry={vi.fn()}
          onOpenProfile={vi.fn()}
          roomId={ROOM_ID}
          settled
        />
      </TeamHubRuntimeProvider>,
    );

    // Before 40ms batch resolves, deterministic latestSummary is shown with zero flash.
    const previewsBefore = container.querySelectorAll(
      '[data-activity-group-preview="true"]',
    );
    expect(previewsBefore[0]).toHaveTextContent("Scout: Finished step 2");
    expect(previewsBefore[0]).toHaveAttribute(
      "data-activity-group-summary-source",
      "fallback",
    );

    // Advance 40ms to flush the single coalesced batch request.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(45);
    });
    expect(postMock).toHaveBeenCalledTimes(1);
    const firstCallBody = postMock.mock.calls[0]![1].body as {
      items: { segment_key: string }[];
      read_only: boolean;
    };
    expect(firstCallBody.read_only).toBe(false);
    expect(firstCallBody.items.map((i) => i.segment_key)).toEqual([keyA, keyB]);

    // Simulate SSE room-activity-summaries invalidation push.
    await act(async () => {
      notifyRoomActivitySummariesReady(ROOM_ID);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(postMock).toHaveBeenCalledTimes(2);
    expect(postMock.mock.calls[1]![1].body.read_only).toBe(true);

    const previewsAfter = container.querySelectorAll(
      '[data-activity-group-preview="true"]',
    );
    expect(previewsAfter[0]).toHaveTextContent(
      "Investigated login timeout and updated test config",
    );
    expect(previewsAfter[0]).toHaveAttribute(
      "data-activity-group-summary-source",
      "ai",
    );
    expect(previewsAfter[0]).toHaveAttribute(
      "title",
      "Latest step: Scout: Finished step 2",
    );

    // Expanding preserves every underlying activity entry untouched.
    const firstToggle = container.querySelector(
      '[data-activity-group-toggle="true"]',
    ) as HTMLButtonElement;
    fireEvent.click(firstToggle);
    expect(
      container.querySelectorAll(
        '[data-activity-group-timeline="true"] [role="listitem"]',
      ),
    ).toHaveLength(2);

    // Switching language to zh-CN immediately switches header to the cached Chinese summary.
    await act(async () => {
      await setLanguage("zh-CN");
    });
    expect(
      container.querySelectorAll('[data-activity-group-preview="true"]')[0],
    ).toHaveTextContent(
      "\u6838\u67e5\u767b\u5f55\u8d85\u65f6\u539f\u56e0\u5e76\u66f4\u65b0\u6d4b\u8bd5\u914d\u7f6e",
    );
  });

  it("silently degrades on 404 or Air-Gapped empty pending with zero fallback polls", async () => {
    vi.useFakeTimers();
    const entries = [
      makeCommEntry("msg-airgap-1", "Checked local cache"),
      makeCommEntry("msg-airgap-2", "Completed check"),
    ];
    const postMock = vi.fn().mockResolvedValueOnce({
      data: { summaries: {}, pending: [] },
      response: new Response(null, { status: 200 }),
    });
    const runtime = createTestTeamHubRuntime();
    runtime.client.api.POST = postMock as typeof runtime.client.api.POST;

    const { container } = render(
      <TeamHubRuntimeProvider runtime={runtime}>
        <AgentActivityGroup
          actorDisplayNames={DISPLAY_NAMES}
          entries={entries}
          groupKey="g-airgap"
          onInspectEntry={vi.fn()}
          onOpenProfile={vi.fn()}
          roomId={ROOM_ID}
          settled
        />
      </TeamHubRuntimeProvider>,
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(12_000);
    });
    // Only 1 initial check, 0 fallback polls because pending was empty.
    expect(postMock).toHaveBeenCalledTimes(1);
    expect(
      container.querySelector('[data-activity-group-preview="true"]'),
    ).toHaveTextContent("Scout: Completed check");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("auto-disables cleanly when an older TeamHub answers 404", async () => {
    vi.useFakeTimers();
    const postMock = vi.fn().mockResolvedValue({
      data: undefined,
      response: new Response(null, { status: 404 }),
    });
    const runtime = createTestTeamHubRuntime();
    runtime.client.api.POST = postMock as typeof runtime.client.api.POST;

    const firstEntries = [
      makeCommEntry("m-404-a", "Step A"),
      makeCommEntry("m-404-b", "Step B"),
    ];
    const secondEntries = [
      makeCommEntry("m-404-c", "Step C"),
      makeCommEntry("m-404-d", "Step D"),
    ];

    const { rerender } = render(
      <TeamHubRuntimeProvider runtime={runtime}>
        <AgentActivityGroup
          actorDisplayNames={DISPLAY_NAMES}
          entries={firstEntries}
          groupKey="g-404"
          onInspectEntry={vi.fn()}
          onOpenProfile={vi.fn()}
          roomId={ROOM_ID}
          settled
        />
      </TeamHubRuntimeProvider>,
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(50);
    });
    expect(postMock).toHaveBeenCalledTimes(1);

    rerender(
      <TeamHubRuntimeProvider runtime={runtime}>
        <AgentActivityGroup
          actorDisplayNames={DISPLAY_NAMES}
          entries={secondEntries}
          groupKey="g-404"
          onInspectEntry={vi.fn()}
          onOpenProfile={vi.fn()}
          roomId={ROOM_ID}
          settled
        />
      </TeamHubRuntimeProvider>,
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });
    // Endpoint is disabled after 404 so no further requests are sent.
    expect(postMock).toHaveBeenCalledTimes(1);
  });

  it("treats groups with running background tasks, active work items, or active room runs as unsettled", () => {
    const settledEntries = [
      makeCommEntry("s1", "Step 1"),
      makeCommEntry("s2", "Step 2"),
    ];
    expect(isActivityGroupSettled(settledEntries, false)).toBe(true);
    expect(isActivityGroupSettled(settledEntries, true)).toBe(false);
    expect(isActivityGroupSettled([settledEntries[0]!], false)).toBe(false);

    const makeWorkItemEntry = (
      id: string,
      statusKind: RoomWorkItemStatusKind,
    ): ActivityEntry => {
      const workItem: TeamHubWorkItem = {
        assignees: [],
        created_at: "2026-12-26T01:00:00Z",
        created_by: SCOUT,
        description: `Work item ${statusKind}`,
        explicit_access_grants: [],
        id,
        kind: "task",
        number: 1,
        origin_room_id: ROOM_ID,
        priority: "medium",
        referenced_actors: [],
        state:
          statusKind === "completed" ||
          statusKind === "failed" ||
          statusKind === "canceled"
            ? "resolved"
            : "in_progress",
        tenant_id: TENANT_ID,
        title: `Work item ${statusKind}`,
        updated_at: "2026-12-26T01:00:00Z",
        updated_by: SCOUT,
        version: 1,
      };
      return {
        clickable: true,
        createdAt: "2026-12-26T01:00:00Z",
        id,
        kind: "work_item",
        statusGlyph: workItemStatusGlyph(statusKind),
        statusKind,
        workItem,
      };
    };

    for (const activeStatus of [
      "open",
      "running",
      "in_progress",
      "waiting",
      "waiting_for_approval",
    ] as const) {
      expect(
        isActivityGroupSettled(
          [
            makeCommEntry("w-pre", "Prep"),
            makeWorkItemEntry("wi-1", activeStatus),
          ],
          false,
        ),
        `work_item status ${activeStatus} must remain unsettled`,
      ).toBe(false);
    }

    for (const terminalStatus of ["completed", "failed", "canceled"] as const) {
      expect(
        isActivityGroupSettled(
          [
            makeCommEntry("w-pre", "Prep"),
            makeWorkItemEntry("wi-2", terminalStatus),
          ],
          false,
        ),
        `work_item status ${terminalStatus} should be settled`,
      ).toBe(true);
    }
  });

  it("clears pending room state and timers once fallback polling exhausts", async () => {
    vi.useFakeTimers();
    const entries = [
      makeCommEntry("poll-1", "Step 1"),
      makeCommEntry("poll-2", "Step 2"),
    ];
    const key = computeActivitySegmentKey(["poll-1", "poll-2"]);

    const postMock = vi.fn().mockResolvedValue({
      data: { summaries: {}, pending: [key] },
      response: new Response(null, { status: 200 }),
    });
    const runtime = createTestTeamHubRuntime();
    runtime.client.api.POST = postMock as typeof runtime.client.api.POST;

    const item = buildActivitySummaryRequestItem(entries, DISPLAY_NAMES)!;
    activitySummaryStore.request(runtime.client.api, ROOM_ID, item);

    // 40ms initial batch -> enters pending and schedules poll 1 (3500ms).
    await act(async () => {
      await vi.advanceTimersByTimeAsync(45);
    });
    expect(postMock).toHaveBeenCalledTimes(1);
    expect(activitySummaryStore.pendingCount(ROOM_ID)).toBe(1);
    expect(activitySummaryStore.trackedRoomCount()).toBe(1);

    // Poll 1 (3500ms) -> still pending, schedules poll 2 (6000ms).
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3500);
    });
    expect(postMock).toHaveBeenCalledTimes(2);
    expect(activitySummaryStore.pendingCount(ROOM_ID)).toBe(1);

    // Poll 2 (6000ms) -> exhausted, must clear pending state and release room entry.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(6000);
    });
    expect(postMock).toHaveBeenCalledTimes(3);
    expect(activitySummaryStore.pendingCount(ROOM_ID)).toBe(0);
    expect(activitySummaryStore.trackedRoomCount()).toBe(0);

    // Subsequent SSE notifications or extra elapsed time must not trigger leaks or calls.
    await act(async () => {
      notifyRoomActivitySummariesReady(ROOM_ID);
      await vi.advanceTimersByTimeAsync(30_000);
    });
    expect(postMock).toHaveBeenCalledTimes(3);
    expect(activitySummaryStore.pendingCount(ROOM_ID)).toBe(0);
    expect(activitySummaryStore.trackedRoomCount()).toBe(0);
  });
});
