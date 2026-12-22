import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { useRef, useState } from "react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { clearToasts } from "@/components/ui/toast-store";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubNeedsYouTrackingItem,
  TeamHubRoomListItem,
  TeamHubWorkItem,
} from "@/features/teamhub/teamhub-types";
import { setLanguage } from "@/i18n/language";
import zhPopover from "@/i18n/locales/lingerx/activity-popover.zh-CN.json";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { resetComposerAttachmentDraftsForTest } from "../../chat/composer-attachment-drafts";
import type { VoiceModeEvent } from "../../chat/voice-mode/voice-mode-controller";
import { TeamHubEventSync } from "../../event-sync";
import { InterfaceContext } from "../../interface-mode/workspace-context";
import {
  VoiceControlContext,
  type VoiceControlContextValue,
} from "../../voice-control/voice-control-context";
import {
  buildLiveCenterModel,
  type LiveCenterModel,
} from "../live-center-model";
import { useLiveCenterActions } from "../use-live-center-actions";
import {
  type NeedsYouInboxController,
  useNeedsYouInbox,
} from "../use-needs-you-inbox";
import { ActivityPopoverComposer } from "./activity-popover-composer";
import { ActivityPopoverShell } from "./activity-popover-shell";
import {
  getActivityPopoverDraft,
  resetActivityPopoverDraftsForTest,
} from "./activity-popover-drafts";
import { ActivityPopoverHost } from "./activity-popover-host";
import type { ActivityPopoverTarget } from "./activity-popover-types";
import { appendDictationText } from "./use-popover-dictation";
import { TrackingPopoverView } from "./views/tracking-view";
import { WorkItemPopoverView } from "./views/work-item-view";

interface MockVoiceConnectionHandle {
  readonly acquireMicrophone: () => Promise<() => Promise<void>>;
  readonly close: ReturnType<typeof vi.fn<() => Promise<void>>>;
  readonly fail: (error: unknown) => void;
  readonly level: (level: number) => void;
  readonly receive: (event: VoiceModeEvent) => void;
  readonly releaseMic: ReturnType<typeof vi.fn<() => Promise<void>>>;
  readonly roomId: string;
  readonly signal: AbortSignal;
}

const voiceTransportMock = vi.hoisted(() => ({
  connections: [] as MockVoiceConnectionHandle[],
  openVoiceMode: vi.fn(),
}));

const voiceModeSessionMock = vi.hoisted(() => ({
  session: undefined as { readonly sourceId: string } | undefined,
}));

vi.mock("../../chat/voice-mode/voice-mode-transport", () => ({
  openVoiceMode: voiceTransportMock.openVoiceMode,
}));

vi.mock("../../chat/voice-mode/voice-mode-session", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("../../chat/voice-mode/voice-mode-session")
    >();
  return {
    ...actual,
    useOptionalVoiceModeSession: () =>
      voiceModeSessionMock.session
        ? { session: voiceModeSessionMock.session }
        : undefined,
  };
});

function makeQueryClient() {
  return new QueryClient({
    defaultOptions: {
      mutations: { retry: false },
      queries: { retry: false },
    },
  });
}

function makeRoom(
  tenantId: string,
  ownerActor: TeamHubRoomListItem["created_by"],
  overrides: Partial<TeamHubRoomListItem> & { id: string; name: string },
): TeamHubRoomListItem {
  return {
    created_at: "2026-12-01T00:00:00Z",
    created_by: ownerActor,
    kind: "room",
    latest_room_seq: 5,
    read_through_room_seq: 5,
    tenant_id: tenantId,
    unread_mention_count: 0,
    unread_message_count: 0,
    updated_at: "2026-12-12T10:00:00Z",
    ...overrides,
  };
}

function makeWorkItem(
  tenantId: string,
  ownerActor: TeamHubWorkItem["created_by"],
  overrides: Partial<TeamHubWorkItem> & { id: string; number: number },
): TeamHubWorkItem {
  return {
    assignees: [],
    created_at: "2026-12-12T08:00:00Z",
    created_by: ownerActor,
    description: "Phase 2 work item",
    explicit_access_grants: [],
    external_links: [],
    kind: "issue",
    origin_room_id: undefined,
    priority: "medium",
    referenced_actors: [],
    state: "open",
    tenant_id: tenantId,
    title: `Work Item #${overrides.number}`,
    updated_at: "2026-12-12T11:00:00Z",
    updated_by: ownerActor,
    version: 1,
    ...overrides,
  };
}

function makeEmptyInbox(): NeedsYouInboxController["data"] {
  return {
    counts: { needs_you: 0, snoozed: 0, waiting: 0 },
    decisions: [],
    due_tracking_items: [],
    generated_at: "2026-12-22T10:00:00Z",
    herdr_terminals: [],
    waiting_work_items: [],
  };
}

function makeMockInbox(): NeedsYouInboxController {
  return {
    data: makeEmptyInbox(),
    error: null,
    isAvailable: false,
    isLoading: false,
    isRefreshing: false,
    pendingKeys: new Set(),
    refresh: vi.fn(),
    resumeWorkItem: vi.fn(),
    sendTerminalReply: vi.fn(),
    snoozeItem: vi.fn(),
    unsnoozeItem: vi.fn(),
  };
}

function makeModel(overrides: Partial<LiveCenterModel> = {}): LiveCenterModel {
  const base = buildLiveCenterModel({
    failedRoomIds: [],
    filter: {
      agentActorId: null,
      kind: "all",
      query: "",
      showSnoozed: true,
      snoozedOnly: false,
      status: "all",
    },
    inbox: makeEmptyInbox(),
    nowMs: Date.parse("2026-12-22T10:00:00Z"),
    rooms: [],
    runningRoomIds: [],
    runningTasks: [],
    workItems: [],
  });
  return { ...base, ...overrides };
}

function makeVoiceControlStub(
  overrides: Partial<VoiceControlContextValue> = {},
): VoiceControlContextValue {
  return {
    acquireComposerMicrophone: vi.fn(async () => async () => undefined),
    captureState: { status: "idle" },
    captureSyncStatus: "idle",
    composerMicrophoneActive: false,
    connectDevice: vi.fn(async () => undefined),
    devices: [],
    disable: vi.fn(async () => undefined),
    disconnectDevice: vi.fn(async () => undefined),
    discoverDevices: vi.fn(async () => []),
    enable: vi.fn(async () => undefined),
    listenerStatus: "disabled",
    microphoneMuted: false,
    selectDevice: vi.fn(async () => undefined),
    selectedDeviceId: "",
    setMicrophoneMuted: vi.fn(async () => undefined),
    startCapture: vi.fn(async () => undefined),
    startNewCapture: vi.fn(async () => undefined),
    stopCapture: vi.fn(async () => undefined),
    transcriptItems: [],
    transcriptStatus: "idle",
    ...overrides,
  };
}

function setupDefaultVoiceTransportMock() {
  voiceTransportMock.connections.length = 0;
  voiceTransportMock.openVoiceMode
    .mockReset()
    .mockImplementation(async (input) => {
      const release = await input.acquireMicrophone();
      const releaseMic = vi.fn(async () => {
        await release();
      });
      input.microphone?.({ setMuted: vi.fn(async () => undefined) });
      const close = vi.fn(async () => {
        await releaseMic();
      });
      const handle: MockVoiceConnectionHandle = {
        acquireMicrophone: input.acquireMicrophone,
        close,
        fail: input.fail,
        level: input.level,
        receive: input.receive,
        releaseMic,
        roomId: input.roomId,
        signal: input.signal,
      };
      voiceTransportMock.connections.push(handle);
      return {
        close,
        commit: async () => undefined,
        setMuted: async () => undefined,
      };
    });
}

describe("Activity Popover Phase 2 — SSE comments, inline tracking revision, and voice dictation", () => {
  beforeEach(async () => {
    await setLanguage("en");
    clearToasts();
    resetActivityPopoverDraftsForTest();
    resetComposerAttachmentDraftsForTest();
    voiceModeSessionMock.session = undefined;
    setupDefaultVoiceTransportMock();
    Object.defineProperty(window, "innerWidth", {
      configurable: true,
      value: 1280,
      writable: true,
    });
    Object.defineProperty(navigator, "onLine", {
      configurable: true,
      value: true,
    });
  });

  afterEach(async () => {
    vi.useRealTimers();
    clearToasts();
    resetActivityPopoverDraftsForTest();
    resetComposerAttachmentDraftsForTest();
    voiceModeSessionMock.session = undefined;
    await setLanguage("en");
  });

  it("appendDictationText preserves existing draft text and script spacing rules", () => {
    expect(appendDictationText("", "hello world")).toBe("hello world");
    expect(appendDictationText("Check PR #42", "please")).toBe(
      "Check PR #42 please",
    );
    expect(
      appendDictationText(
        "\u8bf7\u5e2e\u6211\u770b\u4e00\u4e0b",
        "\u53d1\u5e03\u8fdb\u5ea6",
      ),
    ).toBe("\u8bf7\u5e2e\u6211\u770b\u4e00\u4e0b\u53d1\u5e03\u8fdb\u5ea6");
    expect(appendDictationText("Line 1\n", "Line 2")).toBe("Line 1\nLine 2");
    expect(appendDictationText("Keep existing", "   ")).toBe("Keep existing");
  });

  it("refreshes WorkItemPopoverView comments immediately on SSE work_item.changed without 8s hot polling", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const owner = runtime.seed.identity.actors[0]!;
    const item = makeWorkItem(tenantId, owner, {
      id: "wi-sse-live",
      number: 99,
      origin_room_id: "room-origin-sse",
      title: "SSE live comment refresh",
    });

    let timelineFetchCount = 0;
    let comments: Array<Record<string, unknown>> = [];

    runtime.server
      .on("GET", "/v0/work-items/{workItemId}", () => item)
      .on("GET", "/v0/work-items/{workItemId}/timeline", () => {
        timelineFetchCount += 1;
        return { items: comments, page: { has_more: false } };
      })
      .on("GET", "/v0/rooms/{roomId}/messages", () => ({
        items: [],
        page: { has_more: false },
      }));

    const queryClient = makeQueryClient();
    const roomsById = new Map([
      [
        "room-origin-sse",
        makeRoom(tenantId, owner, {
          id: "room-origin-sse",
          name: "Engineering",
        }),
      ],
    ]);

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <TeamHubEventSync />
            <WorkItemPopoverView
              decisions={[]}
              fallbackItem={item}
              itemKey="work_item:wi-sse-live"
              nowMs={Date.parse("2026-12-22T10:00:00Z")}
              onJumpToRoom={vi.fn()}
              onOpenWorkItem={vi.fn()}
              roomsById={roomsById}
              tenantId={tenantId}
              workItemId={item.id}
            />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    await waitFor(() => expect(timelineFetchCount).toBe(1));
    expect(
      screen.queryByTestId("activity-popover-comment-cmt-live-1"),
    ).toBeNull();

    // Another client posts a comment and TeamHub emits work_item.changed over SSE.
    comments = [
      {
        comment: {
          author: owner,
          body: "Fresh comment pushed via SSE",
          created_at: "2026-12-22T10:00:05Z",
          id: "cmt-live-1",
          segments: [{ content: "Fresh comment pushed via SSE", type: "text" }],
          tenant_id: tenantId,
          updated_at: "2026-12-22T10:00:05Z",
          version: 1,
          work_item_id: item.id,
        },
        occurred_at: "2026-12-22T10:00:05Z",
        type: "comment",
      },
    ];

    act(() => {
      runtime.events.emitSignal({
        event: {
          event_id: "evt-wi-comment-1",
          event_type: "work_item.changed",
          occurred_at: "2026-12-22T10:00:05Z",
          payload: {
            kind: "work_item.changed",
            version: 1,
            work_item_id: item.id,
          },
          room_id: "room-origin-sse",
          room_seq: 6,
          tenant_id: tenantId,
        },
        type: "room.event",
      });
    });

    expect(
      await screen.findByTestId("activity-popover-comment-cmt-live-1"),
    ).toHaveTextContent("Fresh comment pushed via SSE");
    expect(timelineFetchCount).toBeGreaterThanOrEqual(2);

    // Room-less work item invalidation (`work-items`) also refreshes comments live.
    comments = [
      ...comments,
      {
        comment: {
          author: owner,
          body: "Second comment via work-items hint",
          created_at: "2026-12-22T10:00:10Z",
          id: "cmt-live-2",
          segments: [
            { content: "Second comment via work-items hint", type: "text" },
          ],
          tenant_id: tenantId,
          updated_at: "2026-12-22T10:00:10Z",
          version: 1,
          work_item_id: item.id,
        },
        occurred_at: "2026-12-22T10:00:10Z",
        type: "comment",
      },
    ];

    act(() => {
      runtime.events.emitSignal({
        hint: {
          id: tenantId,
          resource: "work-items",
          tenant_id: tenantId,
        },
        type: "resource.invalidated",
      });
    });

    expect(
      await screen.findByTestId("activity-popover-comment-cmt-live-2"),
    ).toHaveTextContent("Second comment via work-items hint");
  });

  it("enables Mark done & Move to tomorrow directly for due tracking items #51–100 via inbox revision with 409/503/404 defenses intact", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;

    let actionHomeRequests = 0;
    const postedActs: Array<{
      action: string;
      expected_revision: number;
      trackingItemId: string;
    }> = [];

    const items100: TeamHubNeedsYouTrackingItem[] = Array.from(
      { length: 100 },
      (_, i) => ({
        content: `Due follow-up #${i + 1}`,
        created_at: "2026-12-20T09:00:00Z",
        due_at: "2026-12-22T09:00:00Z",
        id: `trk-100-${i + 1}`,
        kind: "todo",
        overdue: true,
        revision: i + 2,
        snoozed: i === 91,
        ...(i === 91 ? { snoozed_until: "2026-12-23T09:00:00Z" } : {}),
        source_ref: "/library/wiki",
        updated_at: "2026-12-22T09:00:00Z",
      }),
    );

    let inboxMode: "ok" | "503" | "rev_bumped" = "ok";
    let conflictOnce = true;

    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/action-home", () => {
        actionHomeRequests += 1;
        return { counts: { due_followup: 100, total: 100 }, items: [] };
      })
      .on("GET", "/v0/tenants/{tenantId}/inbox/needs-you", () => {
        if (inboxMode === "503") {
          return Response.json(
            { error: { code: "UNAVAILABLE", message: "inbox 503" } },
            { status: 503 },
          );
        }
        return {
          counts: { needs_you: 99, snoozed: 1, waiting: 0 },
          decisions: [],
          due_tracking_items: items100.map((entry) =>
            entry.id === "trk-100-75" && inboxMode === "rev_bumped"
              ? { ...entry, revision: 77 }
              : entry,
          ),
          generated_at: "2026-12-22T10:00:00Z",
          herdr_terminals: [],
          waiting_work_items: [],
        };
      })
      .on(
        "POST",
        "/v0/tenants/{tenantId}/action-home/tracking-items/{trackingItemId}/act",
        ({ body, params }) => {
          const payload = body as {
            action: string;
            expected_revision: number;
          };
          postedActs.push({
            action: payload.action,
            expected_revision: payload.expected_revision,
            trackingItemId: params.trackingItemId!,
          });
          if (params.trackingItemId === "trk-100-75" && conflictOnce) {
            conflictOnce = false;
            return Response.json(
              { error: { code: "CONFLICT", message: "stale revision" } },
              { status: 409 },
            );
          }
          return {
            revision: payload.expected_revision + 1,
            status: payload.action === "complete" ? "done" : "open",
            tracking_item_id: params.trackingItemId!,
          };
        },
      );

    const queryClient = makeQueryClient();
    const onClose = vi.fn();

    function ConnectedTracking({ itemId }: { readonly itemId: string }) {
      const inbox = useNeedsYouInbox(tenantId, true);
      const actions = useLiveCenterActions({
        canFetch: true,
        inbox,
        markIgnoredTask: vi.fn(),
        queryClient,
        refetchWorkItems: vi.fn(async () => undefined),
        runtime,
        tenantId,
        unignoreTask: vi.fn(),
      });
      const item = inbox.data.due_tracking_items?.find(
        (entry) => entry.id === itemId,
      );
      if (!item) return null;
      return (
        <TrackingPopoverView
          item={item}
          itemKey={`tracking:${item.id}`}
          nowMs={Date.parse("2026-12-22T10:00:00Z")}
          onClose={onClose}
          onNavigate={vi.fn()}
          onSnooze={actions.handleSnooze("tracking_item", item.id)}
          onUnsnooze={actions.handleUnsnooze("tracking_item", item.id)}
          presentInInbox
          roomsById={new Map()}
          tenantId={tenantId}
        />
      );
    }

    // 1. Item #75 (revision 76) is immediately actionable with ZERO GET /action-home calls!
    const view75 = render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <ConnectedTracking itemId="trk-100-75" />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const completeBtn = await screen.findByTestId(
      "activity-popover-tracking-complete",
    );
    expect(completeBtn).not.toBeDisabled();
    expect(
      screen.getByTestId("activity-popover-tracking-reschedule"),
    ).not.toBeDisabled();
    expect(
      screen.queryByTestId("activity-popover-tracking-window-limit"),
    ).toBeNull();
    expect(actionHomeRequests).toBe(0);

    // 2. Click Mark done -> 409 Conflict + inbox 503 -> monotonic floor rejects 76
    //    and does NOT falsely latch windowExhausted or resend 76!
    inboxMode = "503";
    fireEvent.click(completeBtn);
    expect(
      await screen.findByTestId("activity-popover-tracking-error"),
    ).toHaveTextContent(/Could not refresh/i);
    expect(
      screen.queryByTestId("activity-popover-tracking-window-limit"),
    ).toBeNull();
    expect(postedActs).toEqual([
      {
        action: "complete",
        expected_revision: 76,
        trackingItemId: "trk-100-75",
      },
    ]);

    // Clicking again while inbox still returns 503 refuses to resend rejected rev 76!
    fireEvent.click(completeBtn);
    await waitFor(() =>
      expect(
        screen.getByTestId("activity-popover-tracking-error"),
      ).toBeVisible(),
    );
    expect(postedActs).toHaveLength(1);

    // 3. Once inbox recovers with rev 77 (> rejectedFloor 76), Mark done sends 77 & succeeds!
    inboxMode = "rev_bumped";
    fireEvent.click(completeBtn);
    await waitFor(() =>
      expect(postedActs).toEqual([
        {
          action: "complete",
          expected_revision: 76,
          trackingItemId: "trk-100-75",
        },
        {
          action: "complete",
          expected_revision: 77,
          trackingItemId: "trk-100-75",
        },
      ]),
    );
    expect(onClose).toHaveBeenCalledTimes(1);
    view75.unmount();

    // 4. Snoozed item #92 (revision 93) can ALSO Move to tomorrow directly!
    const view92 = render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <MemoryRouter>
            <ConnectedTracking itemId="trk-100-92" />
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );
    const rescheduleBtn = await screen.findByTestId(
      "activity-popover-tracking-reschedule",
    );
    expect(rescheduleBtn).not.toBeDisabled();
    fireEvent.click(rescheduleBtn);
    await waitFor(() =>
      expect(postedActs).toContainEqual({
        action: "reschedule",
        expected_revision: 93,
        trackingItemId: "trk-100-92",
      }),
    );
    expect(actionHomeRequests).toBe(0);
    view92.unmount();
  });

  it("dictates into the active draft without losing typed text, shows Recording/Transcribing states, and bumps draft version", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const releaseMicSpy = vi.fn(async () => undefined);
    const hardware = makeVoiceControlStub({
      acquireComposerMicrophone: vi.fn(async () => releaseMicSpy),
    });

    render(
      <QueryClientProvider client={makeQueryClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <VoiceControlContext value={hardware}>
            <ActivityPopoverComposer
              canSendToRoom
              itemKey="work_item:wi-dictate-1"
              onSubmit={vi.fn(async () => undefined)}
              placeholder="Reply…"
              targetRoomId="room-dictate-1"
              tenantId={tenantId}
            />
          </VoiceControlContext>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    // Pre-existing typed draft must never be lost by dictation
    fireEvent.change(screen.getByTestId("activity-popover-input"), {
      target: { value: "Existing note:" },
    });
    const versionBefore = getActivityPopoverDraft(
      "work_item:wi-dictate-1",
    ).version;

    const micBtn = screen.getByTestId("activity-popover-dictate");
    await waitFor(() => expect(micBtn).not.toBeDisabled());

    fireEvent.click(micBtn);
    await waitFor(() => expect(voiceTransportMock.connections).toHaveLength(1));
    const conn = voiceTransportMock.connections[0]!;
    expect(conn.roomId).toBe("room-dictate-1");

    // Recording status bar + Send button disabled while dictating
    expect(
      await screen.findByTestId("activity-popover-dictation-bar"),
    ).toHaveAttribute("data-dictation-status", "recording");
    expect(screen.getByTestId("activity-popover-send")).toBeDisabled();

    // Live partial text appears in the compact status strip
    await act(async () => {
      conn.receive({
        endOffsetMs: 400,
        kind: "partial",
        text: "ship phase two",
      });
    });
    expect(
      screen.getByTestId("activity-popover-dictation-live-text"),
    ).toHaveTextContent("ship phase two");

    // Finalized turn appends cleanly to existing draft and bumps version
    await act(async () => {
      conn.receive({
        endOffsetMs: 900,
        id: "turn-1",
        kind: "turn",
        text: "ship phase two",
      });
    });
    expect(screen.getByTestId("activity-popover-input")).toHaveValue(
      "Existing note: ship phase two",
    );
    expect(
      getActivityPopoverDraft("work_item:wi-dictate-1").version,
    ).toBeGreaterThan(versionBefore);

    // Trailing words in speech buffer are drained on Stop (showing Transcribing…)
    let resolveClose: (() => void) | undefined;
    conn.close.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveClose = () => {
            void conn.releaseMic().then(() => resolve());
          };
        }),
    );

    await act(async () => {
      conn.receive({
        endOffsetMs: 1400,
        id: "speech-tail",
        kind: "speech",
        text: "today",
      });
    });

    fireEvent.click(screen.getByTestId("activity-popover-dictation-stop"));
    expect(
      screen.getByTestId("activity-popover-dictation-bar"),
    ).toHaveAttribute("data-dictation-status", "transcribing");
    expect(
      screen.getByTestId("activity-popover-dictation-stop"),
    ).toBeDisabled();

    await act(async () => {
      resolveClose?.();
    });

    await waitFor(() =>
      expect(screen.queryByTestId("activity-popover-dictation-bar")).toBeNull(),
    );
    expect(screen.getByTestId("activity-popover-input")).toHaveValue(
      "Existing note: ship phase two today",
    );
    expect(releaseMicSpy).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("activity-popover-send")).not.toBeDisabled();
  });

  it("aborts recording, releases mic lease, and invalidates late callbacks on Cancel, Note-only toggle, item switch (A->B->A), and popover close (Esc/backdrop/x)", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;
    const owner = runtime.seed.identity.actors[0]!;
    const roomA = makeRoom(tenantId, owner, { id: "room-a", name: "Room A" });
    const roomB = makeRoom(tenantId, owner, { id: "room-b", name: "Room B" });
    const itemA = makeWorkItem(tenantId, owner, {
      id: "wi-a",
      number: 101,
      origin_room_id: roomA.id,
      title: "Item A",
    });
    const itemB = makeWorkItem(tenantId, owner, {
      id: "wi-b",
      number: 102,
      origin_room_id: roomB.id,
      title: "Item B",
    });

    runtime.server
      .on("GET", "/v0/work-items/{workItemId}", ({ params }) =>
        params.workItemId === itemB.id ? itemB : itemA,
      )
      .on("GET", "/v0/work-items/{workItemId}/timeline", () => ({
        items: [],
        page: { has_more: false },
      }))
      .on("GET", "/v0/rooms/{roomId}/messages", () => ({
        items: [],
        page: { has_more: false },
      }));

    const releasedCount = vi.fn();
    const hardware = makeVoiceControlStub({
      acquireComposerMicrophone: vi.fn(async () => async () => {
        releasedCount();
      }),
    });

    const queryClient = makeQueryClient();
    const roomsById = new Map([
      [roomA.id, roomA],
      [roomB.id, roomB],
    ]);

    function HostHarness() {
      const [target, setTarget] = useState<ActivityPopoverTarget | null>({
        fallbackItem: itemA,
        kind: "work_item",
        workItemId: itemA.id,
      });
      return (
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <VoiceControlContext value={hardware}>
              <MemoryRouter>
                <button
                  data-testid="switch-to-a"
                  onClick={() =>
                    setTarget({
                      fallbackItem: itemA,
                      kind: "work_item",
                      workItemId: itemA.id,
                    })
                  }
                  type="button"
                >
                  Open A
                </button>
                <button
                  data-testid="switch-to-b"
                  onClick={() =>
                    setTarget({
                      fallbackItem: itemB,
                      kind: "work_item",
                      workItemId: itemB.id,
                    })
                  }
                  type="button"
                >
                  Open B
                </button>
                {target ? (
                  <ActivityPopoverHost
                    actions={{
                      actionError: null,
                      actionStatus: null,
                      busyWorkItemIds: new Set(),
                      dismissedRunIds: new Set(),
                      dismissingAllFailed: false,
                      dismissingRunIds: new Set(),
                      handleDecisionSubmitted: vi.fn(),
                      handleDismissFailedRun: vi.fn(),
                      handleDismissFailedRuns: vi.fn(),
                      handleMarkRoomRead: vi.fn(),
                      handleQuickSnoozeWorkItem: vi.fn(),
                      handleQuickTransition: vi.fn(),
                      handleRefreshAll: vi.fn(),
                      handleSnooze: () => vi.fn(),
                      handleStopBackgroundTask: vi.fn(),
                      handleStopRoomRuns: vi.fn(),
                      handleUnsnooze: () => vi.fn(),
                      markingReadRoomIds: new Set(),
                      refreshing: false,
                      stoppingRoomIds: new Set(),
                      stoppingTaskIds: new Set(),
                    }}
                    activeRoomId={roomA.id}
                    inbox={makeMockInbox()}
                    mode="sidebar"
                    model={makeModel()}
                    nowMs={Date.parse("2026-12-22T10:00:00Z")}
                    onClose={() => setTarget(null)}
                    onExplicitJump={vi.fn()}
                    onJumpToRoom={vi.fn()}
                    onOpenFailedRunLogs={vi.fn()}
                    onSelectTarget={setTarget}
                    roomsById={roomsById}
                    routines={[]}
                    selectableTargets={[
                      {
                        fallbackItem: itemA,
                        kind: "work_item",
                        workItemId: itemA.id,
                      },
                      {
                        fallbackItem: itemB,
                        kind: "work_item",
                        workItemId: itemB.id,
                      },
                    ]}
                    sinceByRoomId={{}}
                    target={target}
                    tenantId={tenantId}
                    workItems={[itemA, itemB]}
                    workingNow={Date.parse("2026-12-22T10:00:00Z")}
                  />
                ) : null}
              </MemoryRouter>
            </VoiceControlContext>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      );
    }

    render(<HostHarness />);

    // 1. Toggle "Note only" while recording -> immediately aborts & drops late words!
    const micBtn1 = await screen.findByTestId("activity-popover-dictate");
    await waitFor(() => expect(micBtn1).not.toBeDisabled());
    fireEvent.click(micBtn1);
    await waitFor(() => expect(voiceTransportMock.connections).toHaveLength(1));
    const conn1 = voiceTransportMock.connections[0]!;
    await screen.findByTestId("activity-popover-dictation-bar");

    fireEvent.click(screen.getByTestId("activity-popover-note-only-toggle"));
    expect(conn1.signal.aborted).toBe(true);
    await waitFor(() => expect(conn1.close).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId("activity-popover-dictation-bar")).toBeNull();
    // Late turn from aborted conn1 must NOT pollute draft!
    await act(async () => {
      conn1.receive({
        endOffsetMs: 500,
        id: "late-after-note-toggle",
        kind: "turn",
        text: "SHOULD NOT APPEAR",
      });
    });
    expect(getActivityPopoverDraft("work_item:wi-a").text).toBe("");

    // 2. Switch item A -> B while transcribing (Stop in flight!) ->
    //    aborts A, releases mic, and late drain from A NEVER leaks into B OR reopened A!
    const micBtn2 = screen.getByTestId("activity-popover-dictate");
    await waitFor(() => expect(micBtn2).not.toBeDisabled());
    fireEvent.click(micBtn2);
    await waitFor(() => expect(voiceTransportMock.connections).toHaveLength(2));
    const conn2 = voiceTransportMock.connections[1]!;
    let resolveConn2Close: (() => void) | undefined;
    conn2.close.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveConn2Close = () => {
            void conn2.releaseMic().then(() => resolve());
          };
        }),
    );
    await act(async () => {
      conn2.receive({
        endOffsetMs: 600,
        id: "speech-a-tail",
        kind: "speech",
        text: "secret from item A",
      });
    });
    fireEvent.click(screen.getByTestId("activity-popover-dictation-stop"));
    expect(
      screen.getByTestId("activity-popover-dictation-bar"),
    ).toHaveAttribute("data-dictation-status", "transcribing");

    // Switch to Item B while A's transcription drain is still pending!
    fireEvent.click(screen.getByTestId("switch-to-b"));
    await waitFor(() =>
      expect(
        within(screen.getByTestId("activity-popover-panel")).getByText(
          "Item B",
        ),
      ).toBeVisible(),
    );

    // Late drain from Item A settles now
    await act(async () => {
      resolveConn2Close?.();
      conn2.receive({
        endOffsetMs: 900,
        id: "turn-a-late",
        kind: "turn",
        text: "late turn from item A",
      });
    });
    expect(getActivityPopoverDraft("work_item:wi-b").text).toBe("");
    expect(getActivityPopoverDraft("work_item:wi-a").text).toBe("");

    // Switching back to Item A (A -> B -> A) must stay idle and never
    // resurrect a zombie recording/transcribing bar from the aborted session.
    fireEvent.click(screen.getByTestId("switch-to-a"));
    await waitFor(() =>
      expect(
        within(screen.getByTestId("activity-popover-panel")).getByText(
          "Item A",
        ),
      ).toBeVisible(),
    );
    expect(screen.queryByTestId("activity-popover-dictation-bar")).toBeNull();
    expect(screen.getByTestId("activity-popover-dictate")).toHaveAttribute(
      "data-dictation-status",
      "idle",
    );

    // Return to Item B for close-trigger checks.
    fireEvent.click(screen.getByTestId("switch-to-b"));
    await waitFor(() =>
      expect(
        within(screen.getByTestId("activity-popover-panel")).getByText(
          "Item B",
        ),
      ).toBeVisible(),
    );

    // 3. Close popover via Esc while recording on Item B -> aborts, releases mic,
    //    and reopening Item B NEVER receives late speech from the closed session!
    const micBtn3 = await screen.findByTestId("activity-popover-dictate");
    await waitFor(() => expect(micBtn3).not.toBeDisabled());
    fireEvent.click(micBtn3);
    await waitFor(() => expect(voiceTransportMock.connections).toHaveLength(3));
    const conn3 = voiceTransportMock.connections[2]!;
    await screen.findByTestId("activity-popover-dictation-bar");

    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByTestId("activity-popover-panel")).toBeNull();
    expect(conn3.signal.aborted).toBe(true);
    await waitFor(() => expect(conn3.close).toHaveBeenCalledTimes(1));

    // Reopen Item B immediately and emit late speech on aborted conn3
    fireEvent.click(screen.getByTestId("switch-to-b"));
    await screen.findByTestId("activity-popover-panel");
    await act(async () => {
      conn3.receive({
        endOffsetMs: 1200,
        id: "turn-b-after-esc",
        kind: "turn",
        text: "ghost words after close",
      });
    });
    expect(getActivityPopoverDraft("work_item:wi-b").text).toBe("");

    // 4. Close via backdrop click while recording -> aborts, releases mic, drops late turn
    const micBtn4 = await screen.findByTestId("activity-popover-dictate");
    await waitFor(() => expect(micBtn4).not.toBeDisabled());
    fireEvent.click(micBtn4);
    await waitFor(() => expect(voiceTransportMock.connections).toHaveLength(4));
    const conn4 = voiceTransportMock.connections[3]!;
    await screen.findByTestId("activity-popover-dictation-bar");

    fireEvent.click(screen.getByTestId("activity-popover-backdrop"));
    expect(screen.queryByTestId("activity-popover-panel")).toBeNull();
    expect(conn4.signal.aborted).toBe(true);
    await waitFor(() => expect(conn4.close).toHaveBeenCalledTimes(1));
    await act(async () => {
      conn4.receive({
        endOffsetMs: 1300,
        id: "turn-b-after-backdrop",
        kind: "turn",
        text: "ghost after backdrop",
      });
    });
    expect(getActivityPopoverDraft("work_item:wi-b").text).toBe("");

    // 5. Close via header close button (×) while recording -> aborts, releases mic, drops late turn
    fireEvent.click(screen.getByTestId("switch-to-b"));
    const micBtn5 = await screen.findByTestId("activity-popover-dictate");
    await waitFor(() => expect(micBtn5).not.toBeDisabled());
    fireEvent.click(micBtn5);
    await waitFor(() => expect(voiceTransportMock.connections).toHaveLength(5));
    const conn5 = voiceTransportMock.connections[4]!;
    await screen.findByTestId("activity-popover-dictation-bar");

    fireEvent.click(screen.getByTestId("activity-popover-close"));
    expect(screen.queryByTestId("activity-popover-panel")).toBeNull();
    expect(conn5.signal.aborted).toBe(true);
    await waitFor(() => expect(conn5.close).toHaveBeenCalledTimes(1));
    await act(async () => {
      conn5.receive({
        endOffsetMs: 1400,
        id: "turn-b-after-close-btn",
        kind: "turn",
        text: "ghost after close button",
      });
    });
    expect(getActivityPopoverDraft("work_item:wi-b").text).toBe("");

    // 6. Clicking Cancel during "Transcribing…" discards pending drain completely
    fireEvent.click(screen.getByTestId("switch-to-a"));
    const micBtn6 = await screen.findByTestId("activity-popover-dictate");
    await waitFor(() => expect(micBtn6).not.toBeDisabled());
    fireEvent.click(micBtn6);
    await waitFor(() => expect(voiceTransportMock.connections).toHaveLength(6));
    const conn6 = voiceTransportMock.connections[5]!;
    let resolveConn6Close: (() => void) | undefined;
    conn6.close.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveConn6Close = () => {
            void conn6.releaseMic().then(() => resolve());
          };
        }),
    );
    await act(async () => {
      conn6.receive({
        endOffsetMs: 1500,
        id: "speech-a-cancel-drain",
        kind: "speech",
        text: "canceled during transcribing",
      });
    });
    fireEvent.click(screen.getByTestId("activity-popover-dictation-stop"));
    expect(
      screen.getByTestId("activity-popover-dictation-bar"),
    ).toHaveAttribute("data-dictation-status", "transcribing");
    fireEvent.click(screen.getByTestId("activity-popover-dictation-cancel"));
    expect(screen.queryByTestId("activity-popover-dictation-bar")).toBeNull();
    await act(async () => {
      resolveConn6Close?.();
    });
    expect(getActivityPopoverDraft("work_item:wi-a").text).toBe("");
    expect(releasedCount).toHaveBeenCalledTimes(6);
  });

  it("enforces mic exclusivity, offline/unsupported graceful disable, permission-denied notice, Simple Mode redaction, and jargon-free Chinese copy", async () => {
    const runtime = createTestTeamHubRuntime();
    const tenantId = runtime.seed.tenant.id;

    // 1. Active main-chat VoiceModeSession disables popover dictation cleanly
    voiceModeSessionMock.session = { sourceId: "call-1" };
    const busyView = render(
      <QueryClientProvider client={makeQueryClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <ActivityPopoverComposer
            canSendToRoom
            itemKey="work_item:wi-busy"
            onSubmit={vi.fn(async () => undefined)}
            placeholder="Reply…"
            targetRoomId="room-1"
            tenantId={tenantId}
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );
    const busyMic = screen.getByTestId("activity-popover-dictate");
    expect(busyMic).toBeDisabled();
    expect(busyMic.getAttribute("title")).toMatch(/another voice session/i);
    fireEvent.click(busyMic);
    expect(voiceTransportMock.openVoiceMode).not.toHaveBeenCalled();
    busyView.unmount();
    voiceModeSessionMock.session = undefined;

    // 2. STT unsupported (voice_media_supported: false) disables cleanly
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/voice-media-policy",
      () => ({
        voice_media_supported: false,
      }),
    );
    const unsupportedView = render(
      <QueryClientProvider client={makeQueryClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <ActivityPopoverComposer
            canSendToRoom
            itemKey="work_item:wi-no-stt"
            onSubmit={vi.fn(async () => undefined)}
            placeholder="Reply…"
            targetRoomId="room-1"
            tenantId={tenantId}
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );
    expect(screen.getByTestId("activity-popover-dictate")).toBeDisabled();
    expect(
      screen.getByTestId("activity-popover-dictate").getAttribute("title"),
    ).toMatch(/not enabled yet/i);
    unsupportedView.unmount();

    // 3. Offline disables cleanly
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/voice-media-policy",
      () => ({
        voice_media_supported: true,
      }),
    );
    Object.defineProperty(navigator, "onLine", {
      configurable: true,
      value: false,
    });
    const offlineView = render(
      <QueryClientProvider client={makeQueryClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <ActivityPopoverComposer
            canSendToRoom
            itemKey="work_item:wi-offline"
            onSubmit={vi.fn(async () => undefined)}
            placeholder="Reply…"
            targetRoomId="room-1"
            tenantId={tenantId}
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );
    expect(screen.getByTestId("activity-popover-dictate")).toBeDisabled();
    expect(
      screen.getByTestId("activity-popover-dictate").getAttribute("title"),
    ).toMatch(/offline/i);
    offlineView.unmount();
    Object.defineProperty(navigator, "onLine", {
      configurable: true,
      value: true,
    });

    // 4. Permission denied shows friendly notice; Simple Mode redacts raw backend failure
    voiceTransportMock.openVoiceMode.mockRejectedValueOnce(
      new DOMException("Permission denied", "NotAllowedError"),
    );
    const permView = render(
      <QueryClientProvider client={makeQueryClient()}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <InterfaceContext
            value={{
              busy: false,
              choose: vi.fn(),
              completed: vi.fn(),
              ComposerTools: () => null,
              createRoom: vi.fn(),
              direct: true,
              explore: vi.fn(),
              inChat: true,
              invitation: undefined,
              Invitation: () => null,
              invite: vi.fn(),
              markExplored: vi.fn(),
              openActions: vi.fn(),
              openSearch: vi.fn(),
              openSettings: vi.fn(),
              pending: 0,
              preview: false,
              reason: undefined,
              request: undefined,
              returnToChat: vi.fn(),
              rooms: [],
              setRequest: vi.fn(),
              showExplore: false,
              simple: true,
            }}
          >
            <ActivityPopoverComposer
              canSendToRoom
              itemKey="work_item:wi-perm"
              onSubmit={vi.fn(async () => undefined)}
              placeholder="Reply…"
              targetRoomId="room-1"
              tenantId={tenantId}
            />
          </InterfaceContext>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );
    const permMic = screen.getByTestId("activity-popover-dictate");
    await waitFor(() => expect(permMic).not.toBeDisabled());
    fireEvent.click(permMic);
    expect(
      await screen.findByTestId("activity-popover-dictation-error"),
    ).toHaveTextContent(/microphone permission/i);

    // Raw internal error is redacted in Simple Mode
    voiceTransportMock.openVoiceMode.mockRejectedValueOnce(
      new Error("ASR_TOKEN_502 LiveKit room_xyz failed"),
    );
    fireEvent.click(permMic);
    const simpleErr = await screen.findByTestId(
      "activity-popover-dictation-error",
    );
    expect(simpleErr).toHaveTextContent(/could not finish/i);
    expect(simpleErr.textContent).not.toMatch(/ASR_TOKEN_502|LiveKit|room_xyz/);
    permView.unmount();

    // 5. Chinese localization contains zero developer jargon
    const zhDictationKeys = Object.entries(zhPopover.activityPopover).filter(
      ([key]) => key.startsWith("dictation"),
    );
    expect(zhDictationKeys.length).toBeGreaterThanOrEqual(10);
    for (const [, text] of zhDictationKeys) {
      expect(text).not.toMatch(/\b(STT|ASR|API|LiveKit|SSE|Session|Token)\b/i);
    }
  });

  it("portals mobile bottom sheet inside an enclosing open top-layer <dialog> and closes cleanly on Escape", () => {
    const onClose = vi.fn();

    function MobileTopLayerHarness() {
      const anchorRef = useRef<HTMLDivElement>(null);
      return (
        <dialog data-testid="mobile-nav-dialog" open>
          <div ref={anchorRef}>Mobile Live Center</div>
          <ActivityPopoverShell
            anchorRef={anchorRef}
            onClose={onClose}
            panelMode="sidebar"
            targetKey="work_item:wi-mobile-1"
            titleId="mobile-popover-title"
          >
            <h2 id="mobile-popover-title">Mobile Popover</h2>
          </ActivityPopoverShell>
        </dialog>
      );
    }

    render(<MobileTopLayerHarness />);

    const mobileDialog = screen.getByTestId("mobile-nav-dialog");
    const panel = screen.getByTestId("activity-popover-panel");
    // Must portal inside the enclosing open <dialog> so top-layer hit-testing
    // never lets the mobile sidebar intercept taps meant for the bottom sheet.
    expect(mobileDialog.contains(panel)).toBe(true);

    // Pressing Escape closes the popover cleanly (ancestor <dialog> must not be
    // mistaken for a nested dialog opened on top of the popover).
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
