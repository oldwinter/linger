import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import {
  TeamHubRuntimeProvider,
  type TeamHubRuntime,
} from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubActorRef,
  TeamHubRoutine,
} from "@/features/teamhub/teamhub-types";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import {
  meetingRoutineDismissKey,
  meetingRoutineStorageKey,
} from "../../interface-mode/meeting-routine-visibility";
import {
  arbitrateRoomComposerEave,
  ComposerEaveHost,
  useMeetingRoutineEaveState,
} from "./composer-eave-host";

const ACCOUNT_ID = "account-jenny";
const TENANT_ID = "tenant-northstar";
const ROOM_ID = "room-dm-codex";
const AGENT: TeamHubActorRef = {
  id: "actor-codex",
  tenant_id: TENANT_ID,
  display_name: "Codex",
  kind: "agent",
};

function makeServerRoutine(
  id: string,
  cadence: TeamHubRoutine["cadence"],
): TeamHubRoutine {
  return {
    id,
    room_id: ROOM_ID,
    created_by_actor_id: "actor-jenny",
    mention_actor_id: AGENT.id,
    name: `Automation ${id}`,
    instruction: "Check workspace status",
    cadence,
    enabled: true,
    revision: 1,
    created_at: "2026-07-21T12:00:00Z",
    updated_at: "2026-07-21T12:00:00Z",
  };
}

function Harness({
  client,
  offerRoutine,
  pendingOutboxReviewClientId,
}: {
  readonly client: TeamHubClient;
  readonly offerRoutine: boolean;
  readonly pendingOutboxReviewClientId?: string;
}) {
  const meetingRoutineEave = useMeetingRoutineEaveState({
    accountId: ACCOUNT_ID,
    busy: false,
    client,
    enabled: true,
    offerRoutine,
    roomId: ROOM_ID,
    tenantId: TENANT_ID,
  });

  const arbitration = arbitrateRoomComposerEave({
    activeGoalError: null,
    agentDirectoryErrorUpdatedAt: 0,
    canComposeInRoom: true,
    computerNoticeActive: false,
    computerNoticeKey: "",
    cycleOffset: 0,
    deferredDraftBody: "",
    dismissedTokens: new Set(),
    hasActiveGoal: false,
    hasAirlockDecision: false,
    hasHighRiskSendGuard: false,
    hasLocalQueueItems: false,
    hasMeetingRoutine: meetingRoutineEave.active,
    hasModelRecovery: false,
    hasModelSetup: false,
    hasQueuedMessages: false,
    highRiskSendMessage: null,
    highRiskSendNoticeActive: false,
    manualContinueActive: false,
    pendingOutboxReviewClientId,
    privacyChannelKind: "local",
    privacyHoldActive: false,
    queuedActionError: null,
    queuedMessageIds: [],
    quoteExpiredActive: false,
    recoveredEditActive: false,
    runtimeSlashNotice: null,
    savedRoutineId: meetingRoutineEave.savedId,
    shareableDocumentsErrorUpdatedAt: 0,
    showAgentDirectoryError: false,
    showLiveAirlockBar: false,
    showShareableDocumentsError: false,
  });

  return (
    <ComposerEaveHost
      accountId={ACCOUNT_ID}
      activeEave={arbitration.activeEave}
      activeGoal={{
        activeGoal: null,
        dismissErrorNotice: vi.fn(),
        dismissTerminalState: vi.fn(),
        errorNotice: null,
        forceStopEscalated: false,
        forceStopPending: false,
        requestForceStop: vi.fn(),
        requestSoftCancel: vi.fn(),
        showForceStop: false,
        softCancelPending: false,
      }}
      actorDisplayNames={{}}
      agentDirectoryError={{
        dismissed: false,
        errorKey: 0,
        isError: false,
        onDismiss: vi.fn(),
        onRetry: vi.fn(),
      }}
      airlockOverview={undefined}
      busy={false}
      client={client}
      computerNotice={null}
      currentActorId="actor-jenny"
      deferredDraftBody=""
      directAgentPeer={AGENT}
      hasCorrectionRule={false}
      highRiskSendNotice={null}
      isDirectRoom
      isRoomOwner
      liveDraftBody=""
      localQueueScopeKey={`${ACCOUNT_ID}:${TENANT_ID}:${ROOM_ID}`}
      manualContinueNotice={null}
      meetingRoutine={{
        busy: false,
        enabled: true,
        onDismiss: meetingRoutineEave.markDismissed,
        onEditingChange: meetingRoutineEave.setEditing,
        onSavedIdChange: meetingRoutineEave.setSavedId,
        roomName: "Codex",
        suggest: offerRoutine,
      }}
      modelRecoveryHasPrivacyReview={false}
      modelRecoveryNode={null}
      onAutoResumeAfterDecision={vi.fn(async () => ({ resumed: false }))}
      onConfirmHighRiskSend={vi.fn()}
      onCycleNextEave={vi.fn()}
      onDeferCurrentEave={vi.fn()}
      onDismissManualContinue={vi.fn()}
      onDismissQuoteExpired={vi.fn()}
      onDismissShareableDocumentsError={vi.fn()}
      onEditHighRiskDraft={vi.fn()}
      onManualContinueRequired={vi.fn()}
      onNavigateToRoom={vi.fn()}
      onReplaceDraftBody={vi.fn()}
      onRetryShareableDocuments={vi.fn()}
      orderedMessages={[]}
      outboxReviewNode={
        pendingOutboxReviewClientId ? (
          <div data-testid="fake-outbox-review">Review recipients</div>
        ) : null
      }
      pendingAirlockDecisions={[]}
      pendingHighRiskSend={null}
      privacyBannerNode={null}
      privacyChannel={{ kind: "local" }}
      privacyHeld={false}
      queuedCount={arbitration.queuedCount}
      queuedMessages={{
        actionError: null,
        cancelMessage: vi.fn(),
        dismissError: vi.fn(),
        pendingActionByMessageId: {},
        steerMessage: vi.fn(),
        visibleItems: [],
      }}
      recoveredEditBanner={null}
      roomId={ROOM_ID}
      roomSharingText=""
      runtimeSlash={{
        confirmFreshChat: vi.fn(),
        dismissNotice: vi.fn(),
        notice: null,
      }}
      shouldMountRecovery={false}
      showRoomSharing={false}
      simpleMode={false}
      suggestionBusy={false}
      tenantId={TENANT_ID}
    />
  );
}

function renderHarness(
  runtime: TeamHubRuntime,
  options: {
    readonly offerRoutine: boolean;
    readonly pendingOutboxReviewClientId?: string;
  },
) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <TeamHubRuntimeProvider runtime={runtime}>
        <Harness
          client={runtime.client}
          offerRoutine={options.offerRoutine}
          pendingOutboxReviewClientId={options.pendingOutboxReviewClientId}
        />
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
}

afterEach(() => {
  localStorage.clear();
  vi.restoreAllMocks();
});

describe("ComposerEaveHost + MeetingRoutine visibility integration", () => {
  it.each([
    [
      "weekly",
      makeServerRoutine("routine-weekly", {
        kind: "weekly",
        weekdays: ["friday"],
        hour: 17,
        minute: 0,
        timezone: "UTC",
      }),
    ],
    [
      "cron",
      makeServerRoutine("routine-cron", {
        kind: "cron",
        cron_expression: "0 9 * * 1-5",
        timezone: "UTC",
      }),
    ],
  ])(
    "renders Manage for a saved server-shaped %s routine (no top-level kind) when suggest=false and dismissed=true",
    async (_label, routine) => {
      const runtime = createTestTeamHubRuntime();
      localStorage.setItem(
        meetingRoutineStorageKey(ACCOUNT_ID, TENANT_ID, ROOM_ID),
        routine.id,
      );
      localStorage.setItem(
        meetingRoutineDismissKey(ACCOUNT_ID, TENANT_ID, ROOM_ID),
        "1",
      );
      runtime.server.on("GET", "/v0/rooms/{roomId}/routines", () => ({
        items: [routine],
      }));

      renderHarness(runtime, { offerRoutine: false });

      const manageButton = await screen.findByRole("button", {
        name: "Manage",
      });
      expect(manageButton).toBeVisible();
      const strips = screen.getAllByTestId("composer-eave-strip");
      expect(strips).toHaveLength(1);
      expect(strips[0]?.textContent?.trim().length ?? 0).toBeGreaterThan(0);
    },
  );

  it("renders zero empty composer-eave-strip nodes when saved routine is non-editable (quota_reset) and suggest=false", async () => {
    const runtime = createTestTeamHubRuntime();
    const quotaReset = makeServerRoutine("routine-quota", {
      kind: "once_wait",
      wait_event_source: "quota_reset",
      run_at: "2026-08-01T00:00:00Z",
      timezone: "UTC",
    });
    localStorage.setItem(
      meetingRoutineStorageKey(ACCOUNT_ID, TENANT_ID, ROOM_ID),
      quotaReset.id,
    );
    runtime.server.on("GET", "/v0/rooms/{roomId}/routines", () => ({
      items: [quotaReset],
    }));

    renderHarness(runtime, { offerRoutine: false });

    await waitFor(() => {
      expect(screen.queryByTestId("composer-eave-strip")).toBeNull();
    });
  });

  it("renders zero empty composer-eave-strip nodes when dismissed with no saved routine", async () => {
    const runtime = createTestTeamHubRuntime();
    localStorage.setItem(
      meetingRoutineDismissKey(ACCOUNT_ID, TENANT_ID, ROOM_ID),
      "1",
    );

    renderHarness(runtime, { offerRoutine: true });

    await waitFor(() => {
      expect(screen.queryByTestId("composer-eave-strip")).toBeNull();
    });
  });

  it("shows a read-only +N indicator when a non-deferrable tier-1 eave preempts queued eaves", async () => {
    const runtime = createTestTeamHubRuntime();
    const weekly = makeServerRoutine("routine-weekly", {
      kind: "weekly",
      weekdays: ["monday"],
      hour: 9,
      minute: 0,
      timezone: "UTC",
    });
    localStorage.setItem(
      meetingRoutineStorageKey(ACCOUNT_ID, TENANT_ID, ROOM_ID),
      weekly.id,
    );
    runtime.server.on("GET", "/v0/rooms/{roomId}/routines", () => ({
      items: [weekly],
    }));

    renderHarness(runtime, {
      offerRoutine: false,
      pendingOutboxReviewClientId: "outbox-1",
    });

    expect(await screen.findByTestId("fake-outbox-review")).toBeVisible();
    await waitFor(() => {
      expect(
        screen.getByTestId("composer-eave-queued-indicator"),
      ).toHaveTextContent("+1 more");
    });
    expect(screen.queryByTestId("composer-eave-next")).toBeNull();
    expect(screen.queryByTestId("composer-eave-defer")).toBeNull();
  });
});
