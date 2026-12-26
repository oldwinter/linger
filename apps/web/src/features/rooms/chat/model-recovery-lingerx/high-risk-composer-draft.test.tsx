// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { type ComponentProps, useEffect } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { PrivacyChannelStatus } from "@/features/local-jury/privacy-channel";
import type { AirlockRedactionPreview } from "@/features/local-jury/redaction-preview";

import type { MessageComposition } from "../message-composer";
import {
  readRoomComposerDraft,
  writeRoomComposerDraft,
} from "../../room-drafts";
import { RoomChatComposerSection } from "../room-chat-composer-section";

const testState = vi.hoisted(() => ({
  clearDraftSpy: vi.fn(),
  liveDraftBody: "Unsaved draft C",
  onSendFromComposer: null as
    | ((composition: MessageComposition) => unknown)
    | null,
  onSendGuardedFromSlot: null as
    | ((
        composition: MessageComposition,
        options?: {
          readonly bypassLocalQueueRouting?: boolean;
          readonly clearComposerDraft?: boolean;
          readonly confirmStillValid?: () => boolean;
          readonly targetIsLocalOverride?: boolean;
          readonly targetRuntimeLabel?: string;
        },
      ) => unknown)
    | null,
  shieldSynced: false,
  privacyAllowed: true,
}));

vi.mock("@/features/rooms/privacy-hold-lingerx/use-privacy-hold", () => ({
  usePrivacyHold: () => ({
    allowed: () => testState.privacyAllowed,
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
    useChannelRuntimeStatusMap: () => new Map(),
  }),
);

vi.mock("@/features/rooms/use-room-presence", () => ({
  useRoomComposeWarmup: () => ({ onUserDraftChange: () => undefined }),
}));

vi.mock("@/features/rooms/chat/use-room-queued-messages", () => ({
  useRoomQueuedMessages: () => ({
    cancelItem: vi.fn(),
    pendingActionByMessageId: {},
    steerItem: vi.fn(),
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
  ComposerPrivacyShield: ({
    onChannelSync,
    onDraftCheckerSync,
  }: {
    onChannelSync?: (channel: PrivacyChannelStatus) => void;
    onDraftCheckerSync?: (
      checker:
        | ((
            body: string,
            channelOverride?: PrivacyChannelStatus,
          ) => AirlockRedactionPreview)
        | null,
    ) => void;
  }) => {
    useEffect(() => {
      onChannelSync?.({ kind: "direct", runtimeLabel: "OpenAI" });
      onDraftCheckerSync?.((body: string) => {
        const hasSecret = body.includes("secret@example.com");
        const entityCounts: Record<string, number> = hasSecret
          ? { EMAIL: 1 }
          : {};
        return {
          blockedCount: hasSecret ? 1 : 0,
          entityCounts,
          policyMode: "strict",
          redactedText: body.replace("secret@example.com", "[EMAIL]"),
          segments: [],
          totalMasked: hasSecret ? 1 : 0,
          truncatedScan: false,
          warnCount: 0,
        };
      });
      testState.shieldSynced = true;
    }, [onChannelSync, onDraftCheckerSync]);
    return null;
  },
}));

vi.mock("@/features/local-jury/airlock-room-feedback", () => ({
  ComposerHighRiskSendGuard: ({
    onMaskAndSend,
    onSendOriginal,
  }: {
    onMaskAndSend: () => void;
    onSendOriginal: () => void;
  }) => (
    <div data-testid="mock-high-risk-dialog">
      <button
        data-testid="confirm-send-original"
        onClick={onSendOriginal}
        type="button"
      >
        Send original
      </button>
      <button
        data-testid="confirm-mask-send"
        onClick={onMaskAndSend}
        type="button"
      >
        Mask and send
      </button>
    </div>
  ),
  RoomAirlockDecisionBanner: () => null,
}));

vi.mock("@/features/rooms/chat/message-composer", () => ({
  MessageComposer: ({
    onSend,
    toolbarAddon,
  }: {
    onSend: (composition: MessageComposition) => unknown;
    toolbarAddon?: React.ReactNode;
  }) => {
    useEffect(() => {
      testState.onSendFromComposer = onSend;
    }, [onSend]);
    return (
      <div data-testid="mock-composer">
        {testState.liveDraftBody}
        {toolbarAddon}
      </div>
    );
  },
}));

vi.mock("./model-recovery-composer-slot", () => ({
  ModelRecoveryComposerSlot: ({
    onSendGuardedMessage,
  }: {
    onSendGuardedMessage: typeof testState.onSendGuardedFromSlot;
  }) => {
    useEffect(() => {
      testState.onSendGuardedFromSlot = onSendGuardedMessage;
    }, [onSendGuardedMessage]);
    return <div data-testid="mock-recovery-slot" />;
  },
}));

vi.mock("@/features/rooms/chat/room-chat-composer-notices", () => ({
  RoomChatComposerNotices: () => null,
}));

vi.mock("@/features/rooms/chat/queued-messages-bar", () => ({
  QueuedMessagesBar: () => null,
}));

vi.mock("@/features/rooms/chat/message-timeline", () => ({
  RoomExecutionDock: () => null,
}));

vi.mock("@/features/rooms/chat/room-composer-dock", () => ({
  RoomComposerDock: ({ children }: { children?: React.ReactNode }) => (
    <div>{children}</div>
  ),
}));

vi.mock("@/features/rooms/chat/direct-agent-model-switch", () => ({
  DirectAgentModelSwitch: () => null,
}));

vi.mock("@/features/rooms/chat/composer-network", () => ({
  default: () => null,
}));

vi.mock("@/features/rooms/chat/composer-context-gauge", () => ({
  ComposerContextGauge: () => null,
}));

describe("RoomChatComposerSection high-risk draft clearing invariant (R8 P1-2)", () => {
  afterEach(() => {
    cleanup();
    window.localStorage.clear();
    testState.clearDraftSpy.mockReset();
    testState.liveDraftBody = "Unsaved draft C";
    testState.onSendFromComposer = null;
    testState.onSendGuardedFromSlot = null;
    testState.shieldSynced = false;
    testState.privacyAllowed = true;
  });

  it("preserves live Unsaved draft C on high-risk confirmation of queued item A and recovery resend A, while clearing draft on explicit live composer submit", async () => {
    const draftScope = {
      accountId: "acct-1",
      roomId: "room-1",
      tenantId: "tenant-1",
    };
    writeRoomComposerDraft(draftScope, {
      body: "Unsaved draft C",
      documentContexts: [],
      documentReferences: [],
      mentions: [],
      skillReferences: [],
    });

    const clearDraft = vi.fn(() => {
      testState.clearDraftSpy();
      testState.liveDraftBody = "";
      writeRoomComposerDraft(draftScope, {
        body: "",
        documentContexts: [],
        documentReferences: [],
        mentions: [],
        skillReferences: [],
      });
    });

    const sendMessage = vi.fn(async (composition: MessageComposition) => {
      composition.onCommitted?.("msg-confirmed", new Date().toISOString());
    });

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const props = {
      actions: {
        actorDisplayNames: new Map<string, string>(),
        directAgentRegistration: undefined,
        directPeerState: { deleted: false, directoryUnavailable: false },
        focusComposerOnEntry: false,
        openActorProfile: vi.fn(),
        sendMessage,
      },
      data: {
        client: {
          api: { GET: vi.fn(), PATCH: vi.fn(), POST: vi.fn() },
          listTenantLocalComputers: vi.fn(async () => ({ items: [] })),
        },
        draftDocumentIssues: [],
        members: { items: [] },
        messages: { data: { pages: [{ items: [] }] } },
        navigate: vi.fn(),
        navigation: { openAgentInfo: vi.fn() },
        onDocumentQueryChange: vi.fn(),
        onLoadMoreDocuments: vi.fn(),
        queryClient,
        room: {
          archived_at: null,
          direct_peer: {
            display_name: "Sol",
            id: "actor-sol",
            kind: "agent",
          },
          id: "room-1",
          kind: "direct",
          participation: "member",
          side_chat_of_room_id: null,
        },
        roomDocuments: [],
        roomId: "room-1",
        shareableDocuments: [],
        tenantId: "tenant-1",
      },
      onStarterAvailabilityChange: vi.fn(),
      state: {
        admittableAgentIds: new Set<string>(),
        agentAvailability: { data: { items: [] } },
        agentComputerByActorId: new Map(),
        agentDirectory: { data: { items: [] } },
        agentStreaming: {
          runStatuses: [
            {
              agent: { display_name: "Sol", id: "actor-sol", kind: "agent" },
              created_at: new Date().toISOString(),
              id: "rs-aborted-1",
              replied: false,
              revision: 1,
              room_id: "room-1",
              run_id: "run-aborted-1",
              status: "aborted",
              stop_reason: "error",
              updated_at: new Date().toISOString(),
            },
          ],
          synchronized: true,
        },
        backgroundTasks: [],
        conversation: { pendingMessages: [] },
        currentActorId: "actor-user",
        delivery: { outgoing: [] },
        dock: { runtimePresentationEventsByRunStatusId: {} },
        dockVisible: false,
        documentOptions: [],
        draftScope,
        initialDraft: {
          body: "Unsaved draft C",
          documentContexts: [],
          documentReferences: [],
          mentions: [],
          skillReferences: [],
        },
        interactions: {
          composerRef: {
            current: {
              clearDraft,
              focus: vi.fn(),
              replaceBody: vi.fn(),
            },
          },
          selectedContextMessages: [],
        },
        memberMentionOptions: [],
        mentionOptions: [],
        orderedMessages: [],
        reserveDockSlot: false,
        roomNamesById: new Map<string, string>(),
        skillOptions: [],
        updateVoiceLiveDraft: vi.fn(),
      },
    };

    render(
      <QueryClientProvider client={queryClient}>
        <RoomChatComposerSection
          {...(props as unknown as ComponentProps<
            typeof RoomChatComposerSection
          >)}
        />
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(testState.onSendGuardedFromSlot).not.toBeNull();
      expect(testState.onSendFromComposer).not.toBeNull();
      expect(testState.shieldSynced).toBe(true);
    });

    // 1. High-risk queued item A (omits clearComposerDraft) -> confirm send -> Unsaved draft C MUST stay intact!
    act(() => {
      const res = testState.onSendGuardedFromSlot!(
        {
          body: "Queued A with secret@example.com",
          files: [],
          mentions: [],
        },
        {
          bypassLocalQueueRouting: true,
          confirmStillValid: () => true,
        },
      );
      expect(res).toBe("blocked_high_risk");
    });

    await waitFor(() =>
      expect(screen.getByTestId("mock-high-risk-dialog")).toBeTruthy(),
    );
    fireEvent.click(screen.getByTestId("confirm-send-original"));

    await waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(1));
    expect(clearDraft).not.toHaveBeenCalled();
    expect(readRoomComposerDraft(draftScope).body).toBe("Unsaved draft C");

    // 2. High-risk recovery resend A (omits clearComposerDraft) -> confirm mask & send -> Unsaved draft C MUST stay intact!
    act(() => {
      const res = testState.onSendGuardedFromSlot!(
        {
          body: "Recovery resend secret@example.com",
          files: [],
          mentions: [],
        },
        {
          bypassLocalQueueRouting: true,
          confirmStillValid: () => true,
          targetIsLocalOverride: false,
          targetRuntimeLabel: "OpenAI",
        },
      );
      expect(res).toBe("blocked_high_risk");
    });

    await waitFor(() =>
      expect(screen.getByTestId("mock-high-risk-dialog")).toBeTruthy(),
    );
    fireEvent.click(screen.getByTestId("confirm-mask-send"));

    await waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(2));
    expect(sendMessage).toHaveBeenLastCalledWith(
      expect.objectContaining({ body: "Recovery resend [EMAIL]" }),
    );
    expect(clearDraft).not.toHaveBeenCalled();
    expect(readRoomComposerDraft(draftScope).body).toBe("Unsaved draft C");

    // 3. Explicit live composer submit (sets clearComposerDraft: true) -> confirm send -> DOES clear composer draft!
    act(() => {
      const res = testState.onSendFromComposer!({
        body: "Live composer secret@example.com",
        files: [],
        mentions: [],
      });
      expect(res).toBe(false);
    });

    await waitFor(() =>
      expect(screen.getByTestId("mock-high-risk-dialog")).toBeTruthy(),
    );
    fireEvent.click(screen.getByTestId("confirm-send-original"));

    await waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(3));
    expect(clearDraft).toHaveBeenCalledTimes(1);
    expect(readRoomComposerDraft(draftScope).body).toBe("");
  });

  it("closes a high-risk confirmation when the privacy hold expires", async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const sendMessage = vi.fn(async () => undefined);
    const props = {
      actions: {
        actorDisplayNames: new Map<string, string>(),
        directAgentRegistration: undefined,
        directPeerState: { deleted: false, directoryUnavailable: false },
        focusComposerOnEntry: false,
        openActorProfile: vi.fn(),
        sendMessage,
      },
      data: {
        client: {
          api: { GET: vi.fn(), PATCH: vi.fn(), POST: vi.fn() },
          listTenantLocalComputers: vi.fn(async () => ({ items: [] })),
        },
        draftDocumentIssues: [],
        members: { items: [] },
        messages: { data: { pages: [{ items: [] }] } },
        navigate: vi.fn(),
        navigation: { openAgentInfo: vi.fn() },
        onDocumentQueryChange: vi.fn(),
        onLoadMoreDocuments: vi.fn(),
        queryClient,
        room: {
          archived_at: null,
          direct_peer: {
            display_name: "Sol",
            id: "actor-sol",
            kind: "agent",
          },
          id: "room-1",
          kind: "direct",
          participation: "member",
          side_chat_of_room_id: null,
        },
        roomDocuments: [],
        roomId: "room-1",
        shareableDocuments: [],
        tenantId: "tenant-1",
      },
      onStarterAvailabilityChange: vi.fn(),
      state: {
        admittableAgentIds: new Set<string>(),
        agentAvailability: { data: { items: [] } },
        agentComputerByActorId: new Map(),
        agentDirectory: { data: { items: [] } },
        agentStreaming: {
          runStatuses: [
            {
              agent: { display_name: "Sol", id: "actor-sol", kind: "agent" },
              created_at: new Date().toISOString(),
              id: "run-status-aborted",
              replied: false,
              revision: 1,
              room_id: "room-1",
              run_id: "run-aborted",
              status: "aborted",
              stop_reason: "error",
              updated_at: new Date().toISOString(),
            },
          ],
          synchronized: true,
        },
        backgroundTasks: [],
        conversation: { pendingMessages: [] },
        currentActorId: "actor-user",
        delivery: { outgoing: [] },
        dock: { runtimePresentationEventsByRunStatusId: {} },
        dockVisible: false,
        documentOptions: [],
        draftScope: {
          accountId: "acct-1",
          roomId: "room-1",
          tenantId: "tenant-1",
        },
        initialDraft: {
          body: "",
          documentContexts: [],
          documentReferences: [],
          mentions: [],
          skillReferences: [],
        },
        interactions: {
          composerRef: { current: { focus: vi.fn(), replaceBody: vi.fn() } },
          selectedContextMessages: [],
        },
        memberMentionOptions: [],
        mentionOptions: [],
        orderedMessages: [],
        reserveDockSlot: false,
        roomNamesById: new Map<string, string>(),
        skillOptions: [],
        updateVoiceLiveDraft: vi.fn(),
      },
    };

    render(
      <QueryClientProvider client={queryClient}>
        <RoomChatComposerSection
          {...(props as unknown as ComponentProps<
            typeof RoomChatComposerSection
          >)}
        />
      </QueryClientProvider>,
    );
    await waitFor(() => {
      expect(testState.onSendGuardedFromSlot).not.toBeNull();
      expect(testState.shieldSynced).toBe(true);
    });
    act(() => {
      expect(
        testState.onSendGuardedFromSlot!({
          body: "Queued secret@example.com",
          files: [],
          mentions: [],
        }),
      ).toBe("blocked_high_risk");
    });
    await screen.findByTestId("mock-high-risk-dialog");
    testState.privacyAllowed = false;
    fireEvent.click(screen.getByTestId("confirm-send-original"));
    await waitFor(() =>
      expect(screen.queryByTestId("mock-high-risk-dialog")).toBeNull(),
    );
    expect(sendMessage).not.toHaveBeenCalled();
  });
});
