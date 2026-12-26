import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { type ComponentProps, StrictMode, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AirgapProvider } from "@/features/airgap/airgap-context";
import { clearLocalAuthenticatedState } from "@/features/auth/local-authenticated-state";
import {
  DecisionCard,
  type DecisionMessageCard,
} from "@/features/rooms/cards/decision-card";
import { DraftOutboundEditor } from "@/features/rooms/cards/draft-outbound-card";
import {
  notifyCommittedIdempotencyKey,
  readRoomComposerDraft,
  writeRoomComposerDraft,
} from "@/features/rooms/room-drafts";

import { LocalQueueBar } from "../model-recovery-lingerx/local-queue-bar";
import {
  clearAllLocalQueuedPrompts,
  enqueueLocalQueueItem,
  getLocalQueueRuntimeState,
  getLocalQueueSnapshot,
  localQueueStorageKey,
  type LocalQueueScope,
  setLocalQueuePauseReason,
  tryRemoveLocalQueueItem,
  updateLocalQueueRuntimeState,
} from "../model-recovery-lingerx/local-queue-storage";
import { RoomChatComposerSection } from "../room-chat-composer-section";
import {
  clearEditTargetRecoveryState,
  EDIT_TARGET_RECOVERY_STORAGE_KEY,
  type EditRecoveryScope,
  getRecoveredEditDraft,
  registerActiveEditComposerContext,
  resetEditTargetRecoveryMemoryForTest,
} from "./edit-target-recovery-store";
import { RecoveredEditDraftBanner } from "./recovered-edit-draft-banner";
import { useEditTargetLossGuard } from "./use-edit-target-loss-guard";

const composerMocks = vi.hoisted(() => ({
  focusSpy: vi.fn(),
  replaceBodySpy: vi.fn(),
  sendSpy: vi.fn(),
}));

vi.mock("@/features/rooms/privacy-hold-lingerx/use-privacy-hold", () => ({
  usePrivacyHold: () => ({
    allowed: () => true,
    audience: undefined,
    banner: null,
    held: false,
  }),
}));

vi.mock("react-router", () => ({
  Link: ({ children }: { children: React.ReactNode }) => (
    <span>{children}</span>
  ),
}));

vi.mock("@/features/core-modules", () => ({
  useCoreModuleEnabled: () => false,
}));

vi.mock("@/features/labs/use-labs", () => ({
  useExperimentalFeature: () => false,
}));

vi.mock("@/features/onboarding-lx/bridge", () => ({
  useOptionalOnboardingLx: () => null,
}));

vi.mock("@/features/teach-task/teach-task-context-value", () => ({
  useRoomTeachTask: () => null,
}));

vi.mock("@/features/local-jury/use-room-airlock-receipts", () => ({
  useRoomAirlockReceiptAttribution: () => undefined,
}));

vi.mock("@/features/skills/skills-queries", () => ({
  useRoomLocalSkillOptions: () => [],
}));

vi.mock(
  "@/features/rooms/side-chat/another-me-channels-lingerx/use-channel-runtime-status",
  () => ({
    useChannelRuntimeStatusMap: () => ({ byProvider: new Map() }),
  }),
);

vi.mock("@/features/rooms/use-room-presence", () => ({
  useRoomComposeWarmup: () => ({ onUserDraftChange: () => undefined }),
}));

vi.mock("@/features/rooms/chat/use-room-queued-messages", () => ({
  useRoomQueuedMessages: () => ({
    actionError: null,
    cancelMessage: vi.fn(),
    dismissError: vi.fn(),
    pendingActionByMessageId: {},
    steerMessage: vi.fn(),
    visibleItems: [],
  }),
}));

vi.mock("@/features/rooms/interface-mode/workspace-context", () => ({
  useInterfaceMode: () => null,
}));

vi.mock("@/features/rooms/room-connectivity", () => ({
  noopOpenPanelTab: () => undefined,
  useRoomOutletContext: () => ({
    onRequestRestoreHelper: undefined,
    openBtwCabin: undefined,
    openPanelTab: () => undefined,
    reportMainRunSteerable: undefined,
    status: "connected",
  }),
}));

vi.mock("@/features/local-jury/composer-privacy-shield", () => ({
  ComposerLiveAirlockBar: () => null,
  ComposerPrivacyShield: () => null,
}));

vi.mock("../message-composer", () => ({
  MessageComposer: ({
    initialValue,
    onDraftStateChange,
  }: {
    initialValue?: string;
    onDraftStateChange?: (draft: {
      body: string;
      documentContexts: [];
      documentReferences: [];
      mentions: [];
      skillReferences: [];
    }) => void;
  }) => {
    const [val, setVal] = useState(initialValue ?? "");
    return (
      <textarea
        data-testid="mock-composer-textarea"
        onChange={(event) => {
          setVal(event.target.value);
          onDraftStateChange?.({
            body: event.target.value,
            documentContexts: [],
            documentReferences: [],
            mentions: [],
            skillReferences: [],
          });
        }}
        value={val}
      />
    );
  },
}));

vi.mock("../message-timeline", () => ({
  RoomExecutionDock: () => null,
}));

vi.mock("../queued-messages-bar", () => ({
  QueuedMessagesBar: () => null,
}));

vi.mock("../privacy-hold-lingerx/outbox-review", () => ({
  OutboxReview: () => null,
}));

vi.mock("../room-chat-composer-notices", () => ({
  RoomChatComposerNotices: () => null,
}));

vi.mock("../room-archived-banner", () => ({
  RoomArchivedBanner: () => (
    <div data-testid="mock-room-archived-banner">Archived</div>
  ),
}));

const QUEUE_SCOPE: LocalQueueScope = {
  accountId: "acct-alice",
  roomId: "room-alpha",
  sideChatId: null,
  tenantId: "tenant-northstar",
};

const RECOVERY_SCOPE: EditRecoveryScope = {
  accountId: "acct-alice",
  roomId: "room-alpha",
  tenantId: "tenant-northstar",
  threadId: "",
};

const SPONSOR = {
  display_name: "Leo Xing",
  id: "actor_leo",
  kind: "human" as const,
};

const AGENT = {
  display_name: "Nova",
  id: "actor_nova",
  kind: "agent" as const,
};

function makeEditableEmailCard(
  overrides: Partial<DecisionMessageCard> = {},
): DecisionMessageCard {
  return {
    card_type: "personal_notice",
    connector_write: {
      account: "alice@example.com",
      app: "gmail",
      editable_body: true,
      input: '{"recipient_email":"bob@example.com","subject":"Launch update"}',
      kind: "message",
      message: {
        body: "Original launch email body.",
        format: "text",
        subject: "Launch update",
        to: ["bob@example.com"],
      },
      title: "Send an email to bob@example.com",
      tool: "GMAIL_SEND_EMAIL",
    },
    decision_id: "decision_f11_1",
    decision_owner: SPONSOR,
    intent: "decision_requested",
    kind: "connector_write",
    payload_digest:
      "sha256:9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08",
    requester: AGENT,
    status: "pending",
    title: "Send an email to bob@example.com",
    trigger_source: "foreground",
    version: 1,
    ...overrides,
  };
}

function buildComposerSectionProps(options: {
  accountId?: string;
  archivedAt?: string;
  initialDraftBody?: string;
  participation?: "active" | "left";
  roomId?: string;
  tenantId?: string;
  threadId?: string;
}) {
  const accountId = options.accountId ?? RECOVERY_SCOPE.accountId;
  const tenantId = options.tenantId ?? RECOVERY_SCOPE.tenantId;
  const roomId = options.roomId ?? RECOVERY_SCOPE.roomId;
  const draftScope = {
    accountId,
    roomId,
    tenantId,
    ...(options.threadId ? { threadId: options.threadId } : {}),
  };

  if (options.initialDraftBody !== undefined) {
    writeRoomComposerDraft(draftScope, {
      body: options.initialDraftBody,
      documentContexts: [],
      documentReferences: [],
      mentions: [],
      skillReferences: [],
    });
  }

  const composerRef = {
    current: {
      addFiles: () => false,
      canAcceptFiles: () => false,
      clearCommittedBody: () => undefined,
      clearDraft: () => undefined,
      focus: composerMocks.focusSpy,
      insertEveryoneMention: () => undefined,
      insertMention: () => undefined,
      insertMentionQuietly: () => undefined,
      replaceAttachment: () => false,
      replaceBody: composerMocks.replaceBodySpy,
      restoreDraft: () => undefined,
      stageQuoteReply: () => undefined,
    },
  };

  const props = {
    actions: {
      actorDisplayNames: {},
      directAgentRegistration: undefined,
      directPeerState: {
        deleted: false,
        directoryUnavailable: false,
        runtimeHealthy: true,
        runtimeIssue: undefined,
        runtimeStatusUnavailable: false,
        scopeId: `${tenantId}:${roomId}`,
      },
      focusComposerOnEntry: false,
      openActorProfile: () => undefined,
      sendMessage: composerMocks.sendSpy,
    },
    data: {
      client: { api: { GET: vi.fn(), POST: vi.fn(), PUT: vi.fn() } },
      draftDocumentIssues: new Map(),
      members: { items: [] },
      messages: { data: { pages: [{ items: [] }] } },
      navigate: vi.fn(),
      navigation: {
        openAgentInfo: vi.fn(),
        openDocument: vi.fn(),
        openDocumentContext: vi.fn(),
      },
      onDocumentQueryChange: vi.fn(),
      onLoadMoreDocuments: vi.fn(),
      queryClient: new QueryClient(),
      room: {
        archived_at: options.archivedAt ?? null,
        channel: null,
        direct_peer: null,
        direct_peer_active: true,
        direct_peer_archived: false,
        id: roomId,
        kind: "room",
        name: "Alpha Room",
        parent_room_id: null,
        participation: options.participation ?? "active",
        side_chat_of_room_id: null,
        supports_chat_sharing: false,
        tenant_id: tenantId,
      },
      roomDocuments: { data: { items: [] }, isSuccess: true },
      roomId,
      shareableDocuments: {
        errorUpdatedAt: 0,
        isError: false,
        refetch: vi.fn(),
      },
      tenantId,
    },
    onStarterAvailabilityChange: vi.fn(),
    state: {
      admittableAgentIds: new Set<string>(),
      agentAvailability: { data: { items: [] }, refetch: vi.fn() },
      agentComputerByActorId: new Map(),
      agentDirectory: {
        data: { items: [] },
        errorUpdatedAt: 0,
        isError: false,
        isSuccess: true,
        refetch: vi.fn(),
      },
      agentStreaming: { runStatuses: [], synchronized: true },
      backgroundTasks: [],
      conversation: { pendingMessages: [] },
      currentActorId: SPONSOR.id,
      delivery: {
        cancelAttachment: vi.fn(),
        outboxError: undefined,
        outgoing: [],
        stageAttachment: vi.fn(),
      },
      dock: { runtimePresentationEventsByRunStatusId: {} },
      dockVisible: false,
      documentOptions: [],
      draftScope,
      initialDraft: readRoomComposerDraft(draftScope),
      interactions: {
        attachComposer: () => undefined,
        clearContext: vi.fn(),
        composerRef,
        removeContext: vi.fn(),
        selectedContextMessages: [],
      },
      linkedPresentedMessage: undefined,
      memberMentionOptions: [],
      mentionOptions: [],
      orderedMessages: [],
      reserveDockSlot: false,
      roomNamesById: {},
      skillOptions: [],
      timeline: { timelineElement: null },
      updateVoiceLiveDraft: vi.fn(),
    },
  } as unknown as ComponentProps<typeof RoomChatComposerSection>;

  return { draftScope, props };
}

describe("F11 edit-target loss auto-exit & lossless draft recovery", () => {
  beforeEach(() => {
    vi.useRealTimers();
    composerMocks.focusSpy.mockReset();
    composerMocks.replaceBodySpy.mockReset();
    composerMocks.sendSpy.mockReset();
    window.localStorage.clear();
    window.sessionStorage.clear();
    clearAllLocalQueuedPrompts();
    clearEditTargetRecoveryState();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.useRealTimers();
    clearAllLocalQueuedPrompts();
    clearEditTargetRecoveryState();
  });

  it.each(["", "Existing draft"])(
    "keeps a retry replacement in the same editor until a real switch or removal (composer %j)",
    async (initialDraftBody) => {
      const first = enqueueLocalQueueItem(QUEUE_SCOPE, { body: "Original" });
      const other = enqueueLocalQueueItem(QUEUE_SCOPE, { body: "Other" });
      if (!first.ok || !other.ok) throw new Error("expected enqueue ok");
      setLocalQueuePauseReason(QUEUE_SCOPE, "send_failed");
      const { draftScope, props } = buildComposerSectionProps({
        initialDraftBody,
      });
      render(
        <QueryClientProvider client={new QueryClient()}>
          <AirgapProvider>
            <RoomChatComposerSection {...props} />
          </AirgapProvider>
        </QueryClientProvider>,
      );
      fireEvent.click(
        await screen.findByTestId(`local-queue-edit-${first.item.id}`),
      );
      const editor = screen.getByTestId<HTMLTextAreaElement>(
        "local-queue-edit-textarea",
      );
      fireEvent.change(editor, { target: { value: "Unconfirmed edit" } });
      editor.setSelectionRange(2, 5);
      const receipt = {
        idempotencyKey: first.item.idempotencyKey,
        roomId: QUEUE_SCOPE.roomId,
      };
      act(() =>
        notifyCommittedIdempotencyKey({ ...receipt, kind: "retry_started" }),
      );
      act(() =>
        notifyCommittedIdempotencyKey({
          ...receipt,
          messageId: "original-committed",
        }),
      );

      const { items, pauseReason } = getLocalQueueSnapshot(QUEUE_SCOPE);
      const [replacement] = items;
      if (!replacement) throw new Error("expected paused replacement");
      expect(replacement.id).not.toBe(first.item.id);
      expect(replacement.idempotencyKey).not.toBe(first.item.idempotencyKey);
      expect(replacement.body).toBe("Unconfirmed edit");
      expect(pauseReason).toBe("send_failed");
      expect(readRoomComposerDraft(draftScope).body).toBe(initialDraftBody);
      expect(getRecoveredEditDraft(RECOVERY_SCOPE)).toBeNull();
      expect(screen.queryByTestId("recovered-edit-draft-banner")).toBeNull();
      expect(composerMocks.replaceBodySpy).not.toHaveBeenCalled();
      expect(editor).toHaveFocus();
      expect(editor).toHaveValue("Unconfirmed edit");
      expect([editor.selectionStart, editor.selectionEnd]).toEqual([2, 5]);

      if (initialDraftBody) {
        act(() => {
          tryRemoveLocalQueueItem(QUEUE_SCOPE, replacement.id);
        });
        expect(screen.queryByTestId("local-queue-edit-textarea")).toBeNull();
        expect(
          await screen.findByTestId("edit-recovery-preview"),
        ).toHaveTextContent("Unconfirmed edit");
        expect(readRoomComposerDraft(draftScope).body).toBe(initialDraftBody);
      } else {
        fireEvent.change(editor, { target: { value: "Latest edit" } });
        fireEvent.click(
          screen.getByTestId(`local-queue-edit-${other.item.id}`),
        );
        expect(screen.getByTestId("local-queue-edit-textarea")).toHaveValue(
          "Other",
        );
        expect(readRoomComposerDraft(draftScope).body).toBe("Latest edit");
        expect(composerMocks.replaceBodySpy).toHaveBeenCalledTimes(1);
      }
      expect(composerMocks.sendSpy).not.toHaveBeenCalled();
    },
  );

  it("Tier 1 (LocalQueueBar): cross-tab removal while editing exits edit, auto-backfills empty composer, shows dismissible notice, and never sends", async () => {
    const added = enqueueLocalQueueItem(QUEUE_SCOPE, {
      body: "Original queued prompt",
    });
    if (!added.ok) throw new Error("expected enqueue ok");
    setLocalQueuePauseReason(QUEUE_SCOPE, "restored_after_reload");

    const { draftScope, props } = buildComposerSectionProps({
      initialDraftBody: "",
    });
    const queryClient = new QueryClient();

    render(
      <QueryClientProvider client={queryClient}>
        <AirgapProvider>
          <RoomChatComposerSection {...props} />
        </AirgapProvider>
      </QueryClientProvider>,
    );

    fireEvent.click(
      await screen.findByTestId(`local-queue-edit-${added.item.id}`),
    );
    const editTextarea = screen.getByTestId("local-queue-edit-textarea");
    fireEvent.change(editTextarea, {
      target: { value: "Edited follow-up with extra context" },
    });

    // Simulate another tab removing the queued item and firing a storage event.
    act(() => {
      const storageKey = localQueueStorageKey(QUEUE_SCOPE);
      window.localStorage.removeItem(storageKey);
      window.dispatchEvent(
        new StorageEvent("storage", { key: storageKey, newValue: null }),
      );
    });

    // Inline editor must exit immediately.
    expect(
      screen.queryByTestId("local-queue-edit-textarea"),
    ).not.toBeInTheDocument();

    // Tier 1 auto-backfill populates the origin composer draft (0 send calls!).
    const banner = await screen.findByTestId("recovered-edit-draft-banner");
    expect(banner).toHaveAttribute("data-recovery-tier", "tier1");
    expect(banner).toHaveTextContent(
      "Original message was removed — exited editing and kept your changes as a draft",
    );
    expect(readRoomComposerDraft(draftScope).body).toBe(
      "Edited follow-up with extra context",
    );
    expect(composerMocks.replaceBodySpy).toHaveBeenCalledWith(
      "Edited follow-up with extra context",
    );
    expect(composerMocks.sendSpy).not.toHaveBeenCalled();

    // Voice-risk marker on Tier 1 dismiss button.
    const dismissButton = screen.getByTestId("edit-recovery-dismiss");
    expect(dismissButton).toHaveAttribute("data-voice-close", "");
    expect(dismissButton).not.toHaveAttribute("data-voice-risk");

    fireEvent.click(dismissButton);
    expect(
      screen.queryByTestId("recovered-edit-draft-banner"),
    ).not.toBeInTheDocument();
    // Backfilled draft stays safely in the composer after dismissing the notice.
    expect(readRoomComposerDraft(draftScope).body).toBe(
      "Edited follow-up with extra context",
    );
    expect(composerMocks.sendSpy).not.toHaveBeenCalled();
  });

  it("Tier 2 (LocalQueueBar): preserves existing composer draft untouched and appends losslessly on click with 0 sends", async () => {
    const added = enqueueLocalQueueItem(QUEUE_SCOPE, {
      body: "Original queued item",
    });
    if (!added.ok) throw new Error("expected enqueue ok");
    setLocalQueuePauseReason(QUEUE_SCOPE, "restored_after_reload");

    const { draftScope, props } = buildComposerSectionProps({
      initialDraftBody: "Existing composer draft already typed",
    });
    const queryClient = new QueryClient();

    render(
      <QueryClientProvider client={queryClient}>
        <AirgapProvider>
          <RoomChatComposerSection {...props} />
        </AirgapProvider>
      </QueryClientProvider>,
    );

    fireEvent.click(
      await screen.findByTestId(`local-queue-edit-${added.item.id}`),
    );
    fireEvent.change(screen.getByTestId("local-queue-edit-textarea"), {
      target: { value: "Unsaved queued edit to rescue" },
    });

    // External removal of the queued item.
    act(() => {
      tryRemoveLocalQueueItem(QUEUE_SCOPE, added.item.id);
    });

    const banner = await screen.findByTestId("recovered-edit-draft-banner");
    expect(banner).toHaveAttribute("data-recovery-tier", "tier2");
    expect(banner).toHaveAttribute("data-recovery-readonly", "false");
    expect(screen.getByTestId("edit-recovery-preview")).toHaveTextContent(
      "Unsaved queued edit to rescue",
    );

    // Existing composer draft MUST NOT be overwritten!
    expect(readRoomComposerDraft(draftScope).body).toBe(
      "Existing composer draft already typed",
    );
    expect(composerMocks.replaceBodySpy).not.toHaveBeenCalled();

    // Voice-risk assertions: Append & Copy have NO data-voice-risk; Discard has never.
    const appendBtn = screen.getByTestId("edit-recovery-append");
    const copyBtn = screen.getByTestId("edit-recovery-copy");
    const discardBtn = screen.getByTestId("edit-recovery-discard");
    expect(appendBtn).not.toHaveAttribute("data-voice-risk");
    expect(copyBtn).not.toHaveAttribute("data-voice-risk");
    expect(discardBtn).toHaveAttribute("data-voice-risk", "never");

    // Clicking Append combines existing + recovered text losslessly without sending.
    fireEvent.click(appendBtn);
    expect(readRoomComposerDraft(draftScope).body).toBe(
      "Existing composer draft already typed\n\nUnsaved queued edit to rescue",
    );
    expect(composerMocks.replaceBodySpy).toHaveBeenCalledWith(
      "Existing composer draft already typed\n\nUnsaved queued edit to rescue",
    );
    expect(
      screen.queryByTestId("recovered-edit-draft-banner"),
    ).not.toBeInTheDocument();
    expect(composerMocks.sendSpy).not.toHaveBeenCalled();
  });

  it("DraftOutboundCard expiry & remote resolution: recovers unsaved edits into Tier 1 (empty) and Tier 2 (existing draft) with 0 sends", async () => {
    const onDecision = vi.fn();
    const { draftScope, props } = buildComposerSectionProps({
      initialDraftBody: "",
    });
    const queryClient = new QueryClient();

    const { rerender } = render(
      <QueryClientProvider client={queryClient}>
        <DecisionCard
          card={makeEditableEmailCard()}
          currentActorId={SPONSOR.id}
          messageId="msg-outbound-1"
          onDecision={onDecision}
          roomId={RECOVERY_SCOPE.roomId}
          tenantId={RECOVERY_SCOPE.tenantId}
        />
        <RoomChatComposerSection {...props} />
      </QueryClientProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Edit body" }));
    const editor = screen.getByTestId("draft-outbound-editor");
    fireEvent.change(within(editor).getByLabelText("Message body"), {
      target: { value: "Revised launch email with Monday schedule." },
    });

    // Remote client resolves the card while user is editing.
    rerender(
      <QueryClientProvider client={queryClient}>
        <DecisionCard
          card={makeEditableEmailCard({ status: "expired", version: 2 })}
          currentActorId={SPONSOR.id}
          messageId="msg-outbound-1"
          onDecision={onDecision}
          roomId={RECOVERY_SCOPE.roomId}
          tenantId={RECOVERY_SCOPE.tenantId}
        />
        <RoomChatComposerSection {...props} />
      </QueryClientProvider>,
    );

    await waitFor(() =>
      expect(
        screen.queryByTestId("draft-outbound-editor"),
      ).not.toBeInTheDocument(),
    );
    const banner = await screen.findByTestId("recovered-edit-draft-banner");
    expect(banner).toHaveAttribute("data-recovery-tier", "tier1");
    expect(readRoomComposerDraft(draftScope).body).toBe(
      "Revised launch email with Monday schedule.",
    );
    expect(onDecision).not.toHaveBeenCalled();
    expect(composerMocks.sendSpy).not.toHaveBeenCalled();

    // Now test Tier 2 when composer already holds a draft and another outbound card resolves remotely.
    fireEvent.click(screen.getByTestId("edit-recovery-dismiss"));
    rerender(
      <QueryClientProvider client={queryClient}>
        <DecisionCard
          card={makeEditableEmailCard({ decision_id: "decision_f11_2" })}
          currentActorId={SPONSOR.id}
          messageId="msg-outbound-2"
          onDecision={onDecision}
          roomId={RECOVERY_SCOPE.roomId}
          tenantId={RECOVERY_SCOPE.tenantId}
        />
        <RoomChatComposerSection {...props} />
      </QueryClientProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Edit body" }));
    const editor2 = screen.getByTestId("draft-outbound-editor");
    fireEvent.change(within(editor2).getByLabelText("Message body"), {
      target: { value: "Second revised outbound note." },
    });

    rerender(
      <QueryClientProvider client={queryClient}>
        <DecisionCard
          card={makeEditableEmailCard({
            decision_id: "decision_f11_2",
            status: "succeeded",
            version: 2,
          })}
          currentActorId={SPONSOR.id}
          messageId="msg-outbound-2"
          onDecision={onDecision}
          roomId={RECOVERY_SCOPE.roomId}
          tenantId={RECOVERY_SCOPE.tenantId}
        />
        <RoomChatComposerSection {...props} />
      </QueryClientProvider>,
    );

    const tier2Banner = await screen.findByTestId(
      "recovered-edit-draft-banner",
    );
    expect(tier2Banner).toHaveAttribute("data-recovery-tier", "tier2");
    expect(screen.getByTestId("edit-recovery-preview")).toHaveTextContent(
      "Second revised outbound note.",
    );
    // Existing composer draft stays untouched!
    expect(readRoomComposerDraft(draftScope).body).toBe(
      "Revised launch email with Monday schedule.",
    );
    expect(onDecision).not.toHaveBeenCalled();
    expect(composerMocks.sendSpy).not.toHaveBeenCalled();
  });

  it("ignores blank or unmodified edits when the target disappears (zero noisy banner)", async () => {
    const added = enqueueLocalQueueItem(QUEUE_SCOPE, {
      body: "Untouched queued body",
    });
    const added2 = enqueueLocalQueueItem(QUEUE_SCOPE, {
      body: "Another queued body",
    });
    if (!added.ok || !added2.ok) throw new Error("expected enqueue ok");
    setLocalQueuePauseReason(QUEUE_SCOPE, "restored_after_reload");

    const { props } = buildComposerSectionProps({ initialDraftBody: "" });
    const queryClient = new QueryClient();

    render(
      <QueryClientProvider client={queryClient}>
        <AirgapProvider>
          <RoomChatComposerSection {...props} />
        </AirgapProvider>
      </QueryClientProvider>,
    );

    // Case 1: Enter edit without changing text, then remove remotely.
    fireEvent.click(
      await screen.findByTestId(`local-queue-edit-${added.item.id}`),
    );
    act(() => {
      tryRemoveLocalQueueItem(QUEUE_SCOPE, added.item.id);
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(getRecoveredEditDraft(RECOVERY_SCOPE)).toBeNull();
    expect(
      screen.queryByTestId("recovered-edit-draft-banner"),
    ).not.toBeInTheDocument();

    // Case 2: Clear edit text to whitespace, then remove remotely.
    const editBtn2 = await screen.findByTestId(
      `local-queue-edit-${added2.item.id}`,
    );
    fireEvent.click(editBtn2);
    fireEvent.change(screen.getByTestId("local-queue-edit-textarea"), {
      target: { value: "    \n  " },
    });
    act(() => {
      tryRemoveLocalQueueItem(QUEUE_SCOPE, added2.item.id);
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(getRecoveredEditDraft(RECOVERY_SCOPE)).toBeNull();
    expect(
      screen.queryByTestId("recovered-edit-draft-banner"),
    ).not.toBeInTheDocument();
  });

  it("stores cross-room and cross-thread navigation recoveries strictly under origin 4-tuple and never bleeds into destination", async () => {
    const added = enqueueLocalQueueItem(QUEUE_SCOPE, {
      body: "Room Alpha original",
    });
    if (!added.ok) throw new Error("expected enqueue ok");
    setLocalQueuePauseReason(QUEUE_SCOPE, "restored_after_reload");

    const roomB = buildComposerSectionProps({
      initialDraftBody: "",
      roomId: "room-beta",
      threadId: "thread-b",
    });
    const scopeB: LocalQueueScope = {
      ...QUEUE_SCOPE,
      roomId: "room-beta",
    };
    const queryClient = new QueryClient();

    const { rerender } = render(
      <QueryClientProvider client={queryClient}>
        <AirgapProvider>
          <LocalQueueBar
            agentWorking={false}
            canCompose
            onSendMessage={vi.fn()}
            roomId="room-alpha"
            runStatuses={[]}
            scope={QUEUE_SCOPE}
            threadId="thread-a"
          />
        </AirgapProvider>
      </QueryClientProvider>,
    );

    fireEvent.click(screen.getByTestId(`local-queue-edit-${added.item.id}`));
    fireEvent.change(screen.getByTestId("local-queue-edit-textarea"), {
      target: { value: "Room Alpha private edit" },
    });

    // Navigate to Room B / Thread B mid-edit!
    rerender(
      <QueryClientProvider client={queryClient}>
        <AirgapProvider>
          <LocalQueueBar
            agentWorking={false}
            canCompose
            onSendMessage={vi.fn()}
            roomId="room-beta"
            runStatuses={[]}
            scope={scopeB}
            threadId="thread-b"
          />
          <RoomChatComposerSection {...roomB.props} />
        </AirgapProvider>
      </QueryClientProvider>,
    );

    await act(async () => {
      await Promise.resolve();
    });

    // Destination Room B / Thread B MUST stay completely clean!
    expect(
      screen.queryByTestId("recovered-edit-draft-banner"),
    ).not.toBeInTheDocument();
    expect(readRoomComposerDraft(roomB.draftScope).body).toBe("");
    expect(
      getRecoveredEditDraft({
        ...RECOVERY_SCOPE,
        roomId: "room-beta",
        threadId: "thread-b",
      }),
    ).toBeNull();

    // Origin Room A / Thread A holds the recovered draft strictly under its 4-tuple.
    const originEntry = getRecoveredEditDraft({
      ...RECOVERY_SCOPE,
      roomId: "room-alpha",
      threadId: "thread-a",
    });
    expect(originEntry?.editedText).toBe("Room Alpha private edit");
    expect(
      getRecoveredEditDraft({
        ...RECOVERY_SCOPE,
        roomId: "room-alpha",
        threadId: "",
      }),
    ).toBeNull();
    expect(composerMocks.sendSpy).not.toHaveBeenCalled();
  });

  it("read-only room downgrade exits edit mode immediately, leaves composer draft untouched, and shows Copy + Discard only", async () => {
    const added = enqueueLocalQueueItem(QUEUE_SCOPE, {
      body: "Queued before archive",
    });
    if (!added.ok) throw new Error("expected enqueue ok");
    setLocalQueuePauseReason(QUEUE_SCOPE, "restored_after_reload");

    const writable = buildComposerSectionProps({ initialDraftBody: "" });
    const archived = buildComposerSectionProps({
      archivedAt: "2026-12-25T12:00:00Z",
    });
    const queryClient = new QueryClient();

    const { rerender } = render(
      <QueryClientProvider client={queryClient}>
        <AirgapProvider>
          <RoomChatComposerSection {...writable.props} />
        </AirgapProvider>
      </QueryClientProvider>,
    );

    fireEvent.click(
      await screen.findByTestId(`local-queue-edit-${added.item.id}`),
    );
    fireEvent.change(screen.getByTestId("local-queue-edit-textarea"), {
      target: { value: "Unsaved edit before read-only downgrade" },
    });

    // Room downgrades to read-only (archived -> composer unmounts & canCompose -> false).
    rerender(
      <QueryClientProvider client={queryClient}>
        <AirgapProvider>
          <RoomChatComposerSection {...archived.props} />
        </AirgapProvider>
      </QueryClientProvider>,
    );

    // Inline editing exits immediately.
    expect(
      screen.queryByTestId("local-queue-edit-textarea"),
    ).not.toBeInTheDocument();

    // Composer draft is NOT mutated in read-only mode.
    expect(readRoomComposerDraft(writable.draftScope).body).toBe("");
    expect(composerMocks.replaceBodySpy).not.toHaveBeenCalled();

    // Tier 2 read-only banner renders Copy & Discard ONLY (no Append to draft).
    const banner = await screen.findByTestId("recovered-edit-draft-banner");
    expect(banner).toHaveAttribute("data-recovery-tier", "tier2");
    expect(banner).toHaveAttribute("data-recovery-readonly", "true");
    expect(
      screen.queryByTestId("edit-recovery-append"),
    ).not.toBeInTheDocument();
    expect(screen.getByTestId("edit-recovery-copy")).toBeVisible();
    expect(screen.getByTestId("edit-recovery-discard")).toHaveAttribute(
      "data-voice-risk",
      "never",
    );
    expect(composerMocks.sendSpy).not.toHaveBeenCalled();
  });

  it("triggers clipboard write SYNCHRONOUSLY inside Copy click before await Promise.resolve()", () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });

    render(
      <RecoveredEditDraftBanner
        canCompose={false}
        entry={{
          createdAt: Date.now(),
          editedText: "Sync clipboard recovery text",
          id: "er-sync-1",
          reason: "read_only",
          scope: RECOVERY_SCOPE,
          status: "needs_action",
          targetId: "lq-sync",
          targetKind: "queued_message",
        }}
        onDiscard={vi.fn()}
        onDismissNotice={vi.fn()}
      />,
    );

    const copyButton = screen.getByTestId("edit-recovery-copy");
    expect(copyButton).not.toHaveAttribute("data-voice-risk");

    // Click and assert BEFORE any await / microtask flush!
    fireEvent.click(copyButton);
    expect(writeText).toHaveBeenCalledTimes(1);
    expect(writeText).toHaveBeenCalledWith("Sync clipboard recovery text");
  });

  it("React <StrictMode> double-mount never falsely triggers target loss or exits active editing", async () => {
    const added = enqueueLocalQueueItem(QUEUE_SCOPE, {
      body: "StrictMode original",
    });
    if (!added.ok) throw new Error("expected enqueue ok");
    setLocalQueuePauseReason(QUEUE_SCOPE, "restored_after_reload");

    const unregister = registerActiveEditComposerContext(RECOVERY_SCOPE, true);
    const onExitEdit = vi.fn();

    render(
      <StrictMode>
        <AirgapProvider>
          <LocalQueueBar
            agentWorking={false}
            canCompose
            onSendMessage={vi.fn()}
            runStatuses={[]}
            scope={QUEUE_SCOPE}
          />
          <DraftOutboundEditor
            body="StrictMode edited body"
            disabled={false}
            hasEdits
            onBodyChange={vi.fn()}
            onExitEdit={onExitEdit}
            onReset={vi.fn()}
            onSubjectChange={vi.fn()}
            originalBody="StrictMode original body"
            recoveryScope={RECOVERY_SCOPE}
            subject="Subject"
            supportsSubject={false}
          />
        </AirgapProvider>
      </StrictMode>,
    );

    fireEvent.click(screen.getByTestId(`local-queue-edit-${added.item.id}`));
    fireEvent.change(screen.getByTestId("local-queue-edit-textarea"), {
      target: { value: "StrictMode edited queue item" },
    });

    await act(async () => {
      await Promise.resolve();
    });

    // Both editors remain active and zero false recovery entries were recorded.
    expect(screen.getByTestId("local-queue-edit-textarea")).toHaveValue(
      "StrictMode edited queue item",
    );
    expect(screen.getByTestId("draft-outbound-editor")).toBeVisible();
    expect(onExitEdit).not.toHaveBeenCalled();
    expect(getRecoveredEditDraft(RECOVERY_SCOPE)).toBeNull();
    unregister();
  });

  it("degrades seamlessly to in-memory recovery when both localStorage and sessionStorage throw SecurityError", async () => {
    const securityError = new DOMException("Blocked", "SecurityError");
    const unregister = registerActiveEditComposerContext(RECOVERY_SCOPE, true);
    const onExitEdit = vi.fn();

    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw securityError;
    });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw securityError;
    });
    vi.spyOn(Storage.prototype, "removeItem").mockImplementation(() => {
      throw securityError;
    });
    resetEditTargetRecoveryMemoryForTest();

    const { rerender } = render(
      <DraftOutboundEditor
        body="Draft rescued despite SecurityError"
        disabled={false}
        hasEdits
        onBodyChange={vi.fn()}
        onExitEdit={onExitEdit}
        onReset={vi.fn()}
        onSubjectChange={vi.fn()}
        originalBody="Original outbound text"
        recoveryScope={RECOVERY_SCOPE}
        subject="Subject"
        supportsSubject={false}
        targetAvailable
        targetId="decision-sec-err"
      />,
    );

    rerender(
      <DraftOutboundEditor
        body="Draft rescued despite SecurityError"
        disabled={false}
        hasEdits
        onBodyChange={vi.fn()}
        onExitEdit={onExitEdit}
        onReset={vi.fn()}
        onSubjectChange={vi.fn()}
        originalBody="Original outbound text"
        recoveryScope={RECOVERY_SCOPE}
        subject="Subject"
        supportsSubject={false}
        targetAvailable={false}
        targetId="decision-sec-err"
      />,
    );

    expect(onExitEdit).toHaveBeenCalledTimes(1);
    expect(getRecoveredEditDraft(RECOVERY_SCOPE)?.editedText).toBe(
      "Draft rescued despite SecurityError",
    );
    unregister();
  });

  it("logout via clearLocalAuthenticatedState wipes storage & memory and prevents unmount resurrection", async () => {
    const added = enqueueLocalQueueItem(QUEUE_SCOPE, {
      body: "Before logout",
    });
    if (!added.ok) throw new Error("expected enqueue ok");
    setLocalQueuePauseReason(QUEUE_SCOPE, "restored_after_reload");

    const { unmount } = render(
      <AirgapProvider>
        <LocalQueueBar
          agentWorking={false}
          canCompose
          onSendMessage={vi.fn()}
          runStatuses={[]}
          scope={QUEUE_SCOPE}
        />
      </AirgapProvider>,
    );

    fireEvent.click(screen.getByTestId(`local-queue-edit-${added.item.id}`));
    fireEvent.change(screen.getByTestId("local-queue-edit-textarea"), {
      target: { value: "Sensitive pre-logout draft" },
    });

    // Logout clears state and bumps epoch BEFORE React unmounts the room tree.
    act(() => {
      clearLocalAuthenticatedState(new QueryClient());
    });
    unmount();

    await act(async () => {
      await Promise.resolve();
    });

    expect(getRecoveredEditDraft(RECOVERY_SCOPE)).toBeNull();
    expect(
      window.sessionStorage.getItem(EDIT_TARGET_RECOVERY_STORAGE_KEY),
    ).toBeNull();
  });

  it("P1-1: clears stale editingItemId when edited q1 is removed externally so remaining q2 resumes and sends without deadlock", async () => {
    const q1 = enqueueLocalQueueItem(QUEUE_SCOPE, { body: "Queued item q1" });
    const q2 = enqueueLocalQueueItem(QUEUE_SCOPE, { body: "Queued item q2" });
    if (!q1.ok || !q2.ok) throw new Error("expected enqueue ok");
    setLocalQueuePauseReason(QUEUE_SCOPE, "restored_after_reload");

    const queueSendSpy = vi.fn(async (composition) => {
      composition.onCommitted?.("msg-q2-committed");
      return "committed" as const;
    });

    render(
      <AirgapProvider>
        <LocalQueueBar
          agentWorking={false}
          canCompose
          onSendMessage={queueSendSpy}
          runStatuses={[]}
          scope={QUEUE_SCOPE}
        />
      </AirgapProvider>,
    );

    fireEvent.click(screen.getByTestId(`local-queue-edit-${q1.item.id}`));
    fireEvent.change(screen.getByTestId("local-queue-edit-textarea"), {
      target: { value: "Edited q1 draft before external removal" },
    });
    expect(getLocalQueueRuntimeState(QUEUE_SCOPE).editingItemId).toBe(
      q1.item.id,
    );

    // Simulate external removal of q1 while leaving q2 AND simulating a stale
    // non-null editingItemId in runtime state (e.g. target disappeared before
    // runtime state cleared).
    act(() => {
      const storageKey = localQueueStorageKey(QUEUE_SCOPE);
      const persisted = JSON.parse(
        window.localStorage.getItem(storageKey) ?? "{}",
      ) as { items: Array<{ id: string }> };
      persisted.items = persisted.items.filter(
        (item) => item.id !== q1.item.id,
      );
      window.localStorage.setItem(storageKey, JSON.stringify(persisted));
      // Re-inject stale editingItemId for q1 right before the storage event
      // triggers rerender so LocalQueueBar sees isEditing=false while
      // runtimeState.editingItemId is still stale non-null.
      updateLocalQueueRuntimeState(QUEUE_SCOPE, (current) => ({
        ...current,
        editingDraft: "Edited q1 draft before external removal",
        editingItemId: q1.item.id,
      }));
      window.dispatchEvent(
        new StorageEvent("storage", {
          key: storageKey,
          newValue: JSON.stringify(persisted),
        }),
      );
    });

    // Guard MUST unconditionally clear stale editingItemId & editingDraft!
    await waitFor(() => {
      expect(getLocalQueueRuntimeState(QUEUE_SCOPE).editingItemId).toBeNull();
      expect(getLocalQueueRuntimeState(QUEUE_SCOPE).editingDraft).toBe("");
    });
    expect(getRecoveredEditDraft(RECOVERY_SCOPE)?.editedText).toBe(
      "Edited q1 draft before external removal",
    );
    expect(queueSendSpy).not.toHaveBeenCalled();

    // Remaining q2 MUST resume and send cleanly without deadlock!
    const resumeButton = screen.getByTestId("local-queue-resume");
    expect(resumeButton).toBeEnabled();
    fireEvent.click(resumeButton);
    await waitFor(() => expect(queueSendSpy).toHaveBeenCalledTimes(1));
    expect(queueSendSpy.mock.calls[0]?.[0].body).toBe("Queued item q2");

    // Also prove useEditTargetLossGuard invokes onForceExitEdit even when
    // isEditing drops to false on the same render targetAvailable becomes false.
    const onForceExitEdit = vi.fn();
    function GuardHarness({
      isEditing,
      targetAvailable,
    }: {
      isEditing: boolean;
      targetAvailable: boolean;
    }) {
      useEditTargetLossGuard({
        canCompose: true,
        editedText: "Revised text",
        isEditing,
        onForceExitEdit,
        originalText: "Original text",
        scope: RECOVERY_SCOPE,
        targetAvailable,
        targetId: isEditing ? "q1" : null,
        targetKind: "queued_message",
      });
      return null;
    }

    const { rerender } = render(<GuardHarness isEditing targetAvailable />);
    rerender(<GuardHarness isEditing={false} targetAvailable={false} />);
    expect(onForceExitEdit).toHaveBeenCalledTimes(1);
  });

  it("P1-2: recovers unsaved outbound draft edits when card expires or settles while in Preview mode with 0 auto-sends", async () => {
    const onDecision = vi.fn();
    const { draftScope, props } = buildComposerSectionProps({
      initialDraftBody: "",
    });
    const queryClient = new QueryClient();

    // Case A: Edit -> Preview draft -> Card expires.
    const { rerender } = render(
      <QueryClientProvider client={queryClient}>
        <DecisionCard
          card={makeEditableEmailCard({ decision_id: "decision_preview_exp" })}
          currentActorId={SPONSOR.id}
          messageId="msg-preview-1"
          onDecision={onDecision}
          roomId={RECOVERY_SCOPE.roomId}
          tenantId={RECOVERY_SCOPE.tenantId}
        />
        <RoomChatComposerSection {...props} />
      </QueryClientProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Edit body" }));
    const editor = screen.getByTestId("draft-outbound-editor");
    fireEvent.change(within(editor).getByLabelText("Message body"), {
      target: { value: "Previewed revision before card expiry." },
    });

    // Switch back to preview mode (editing=false, hasEdits=true).
    fireEvent.click(screen.getByRole("button", { name: "Preview draft" }));
    expect(
      screen.queryByTestId("draft-outbound-editor"),
    ).not.toBeInTheDocument();
    await act(async () => {
      await Promise.resolve();
    });
    // Switching to preview must NOT falsely trigger recovery while card is still pending.
    expect(getRecoveredEditDraft(RECOVERY_SCOPE)).toBeNull();

    // Card expires while user is viewing preview -> DraftOutboundActions unmounts detached!
    rerender(
      <QueryClientProvider client={queryClient}>
        <DecisionCard
          card={makeEditableEmailCard({
            decision_id: "decision_preview_exp",
            status: "expired",
            version: 2,
          })}
          currentActorId={SPONSOR.id}
          messageId="msg-preview-1"
          onDecision={onDecision}
          roomId={RECOVERY_SCOPE.roomId}
          tenantId={RECOVERY_SCOPE.tenantId}
        />
        <RoomChatComposerSection {...props} />
      </QueryClientProvider>,
    );

    const banner = await screen.findByTestId("recovered-edit-draft-banner");
    expect(banner).toHaveAttribute("data-recovery-tier", "tier1");
    expect(readRoomComposerDraft(draftScope).body).toBe(
      "Previewed revision before card expiry.",
    );
    expect(onDecision).not.toHaveBeenCalled();
    expect(composerMocks.sendSpy).not.toHaveBeenCalled();

    // Case B: Edit -> Preview draft -> Card settles remotely as succeeded while composer already holds text (Tier 2).
    fireEvent.click(screen.getByTestId("edit-recovery-dismiss"));
    rerender(
      <QueryClientProvider client={queryClient}>
        <DecisionCard
          card={makeEditableEmailCard({ decision_id: "decision_preview_ok" })}
          currentActorId={SPONSOR.id}
          messageId="msg-preview-2"
          onDecision={onDecision}
          roomId={RECOVERY_SCOPE.roomId}
          tenantId={RECOVERY_SCOPE.tenantId}
        />
        <RoomChatComposerSection {...props} />
      </QueryClientProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Edit body" }));
    const editor2 = screen.getByTestId("draft-outbound-editor");
    fireEvent.change(within(editor2).getByLabelText("Message body"), {
      target: { value: "Previewed revision before remote approval." },
    });
    fireEvent.click(screen.getByRole("button", { name: "Preview draft" }));

    rerender(
      <QueryClientProvider client={queryClient}>
        <DecisionCard
          card={makeEditableEmailCard({
            decision_id: "decision_preview_ok",
            status: "succeeded",
            version: 2,
          })}
          currentActorId={SPONSOR.id}
          messageId="msg-preview-2"
          onDecision={onDecision}
          roomId={RECOVERY_SCOPE.roomId}
          tenantId={RECOVERY_SCOPE.tenantId}
        />
        <RoomChatComposerSection {...props} />
      </QueryClientProvider>,
    );

    const tier2Banner = await screen.findByTestId(
      "recovered-edit-draft-banner",
    );
    expect(tier2Banner).toHaveAttribute("data-recovery-tier", "tier2");
    expect(screen.getByTestId("edit-recovery-preview")).toHaveTextContent(
      "Previewed revision before remote approval.",
    );
    expect(readRoomComposerDraft(draftScope).body).toBe(
      "Previewed revision before card expiry.",
    );
    expect(onDecision).not.toHaveBeenCalled();
    expect(composerMocks.sendSpy).not.toHaveBeenCalled();
  });
});
