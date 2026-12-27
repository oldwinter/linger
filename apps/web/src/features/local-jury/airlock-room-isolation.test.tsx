// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { type ComponentProps, useEffect } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { clearToasts, getToastsSnapshot } from "@/components/ui/toast-store";
import {
  createPrivacyRouterClient,
  type AirlockDecisionReceipt,
  type PendingAirlockDecision,
  type PrivacyRouterClient,
  type PrivacyRouterOverview,
} from "@/features/privacy-router/api";
import { RoomChatComposerSection } from "@/features/rooms/chat/room-chat-composer-section";

import {
  evaluateAirlockAutoResumeGate,
  filterAirlockDecisionsForRoom,
} from "./airlock-decision-scope";
import { RoomAirlockDecisionBanner } from "./airlock-room-feedback";

const testState = vi.hoisted(() => ({
  overview: undefined as PrivacyRouterOverview | undefined,
  submitDecisionMock: vi.fn(),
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
    onOverviewSync,
  }: {
    onOverviewSync?: (overview: PrivacyRouterOverview | undefined) => void;
  }) => {
    useEffect(() => {
      onOverviewSync?.(testState.overview);
    });
    return <div data-testid="mock-privacy-shield" />;
  },
}));

vi.mock("@/features/rooms/chat/message-composer", () => ({
  MessageComposer: ({ toolbarAddon }: { toolbarAddon?: React.ReactNode }) => (
    <div data-testid="mock-composer">{toolbarAddon}</div>
  ),
}));

vi.mock(
  "@/features/rooms/chat/model-recovery-lingerx/model-recovery-composer-slot",
  () => ({
    ModelRecoveryComposerSlot: () => null,
  }),
);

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

vi.mock("@/features/system-monitor/composer-network", () => ({
  default: () => null,
}));

vi.mock("@/features/rooms/chat/composer-context-gauge", () => ({
  ComposerContextGauge: () => null,
}));

function makeOverview(
  decisions: readonly PendingAirlockDecision[],
): PrivacyRouterOverview {
  return {
    computer_id: "computer-jenny-mac",
    policy: {
      mode: "standard",
      block_categories: ["PRIVATE_KEY"],
      max_high_risk_before_block: 0,
      local_classifier_enabled: false,
      classifier_engine: "l1_only",
    },
    glossary: [],
    session_audit: {
      session_id: "session-dm-codex",
      total_requests: 1,
      pseudonymized_count: 0,
      blocked_count: 1,
      allowed_count: 0,
      total_masked: 0,
      total_rehydrated: 0,
      entity_counts: { PRIVATE_KEY: 1 },
      last_activity: "2026-12-26T03:00:00Z",
    },
    pending_decisions: decisions,
    recent_events: [],
    savings: {
      monthKey: "2026-12",
      referenceModelId: "claude-sonnet-4-5",
      month_saved_usd: 0,
      total_saved_tokens: 0,
      local_offload_ratio_pct: 0,
      month_cloud_spent_usd: 0,
      total_local_calls: 0,
      total_cloud_calls: 0,
      total_escalated_calls: 0,
      per_task: [],
      updated_at: "2026-12-26T03:00:00Z",
    },
    pricing_models: [],
  };
}

function makeVerifiedDmDecision(
  overrides: Partial<PendingAirlockDecision> = {},
): PendingAirlockDecision {
  return {
    decision_id: "dec-key-1",
    session_id: "session-dm-codex",
    room_id: "room-dm-codex",
    run_id: "run-dm-codex-blocked",
    task_id: "op-dm-codex-1",
    origin_verified: true,
    endpoint: "/v1/responses",
    reason: "blocked_category:PRIVATE_KEY",
    entity_counts: { PRIVATE_KEY: 1 },
    choices: ["pseudonymize_and_send", "fallback_local", "abort"],
    in_flight: false,
    created_at: "2026-12-26T03:00:00Z",
    ...overrides,
  };
}

function makeVerifiedReceipt(
  overrides: Partial<AirlockDecisionReceipt> = {},
): AirlockDecisionReceipt {
  return {
    decision_id: "dec-key-1",
    choice: "pseudonymize_and_send",
    in_flight: false,
    room_id: "room-dm-codex",
    run_id: "run-dm-codex-blocked",
    task_id: "op-dm-codex-1",
    session_id: "session-dm-codex",
    origin_verified: true,
    auto_resume_allowed: true,
    auto_resume_reason: "verified_origin",
    ...overrides,
  };
}

function makeComposerProps(options: {
  readonly roomId: string;
  readonly roomKind: "direct" | "room";
  readonly runStatuses: readonly Record<string, unknown>[];
  readonly redeliverRoomRun: ReturnType<typeof vi.fn>;
  readonly sendMessage: ReturnType<typeof vi.fn>;
  readonly navigate: ReturnType<typeof vi.fn>;
  readonly queryClient: QueryClient;
}) {
  const draftScope = {
    accountId: "acct-1",
    roomId: options.roomId,
    tenantId: "tenant-northstar",
  };
  return {
    actions: {
      actorDisplayNames: {},
      directAgentRegistration: undefined,
      directPeerState: { deleted: false, directoryUnavailable: false },
      focusComposerOnEntry: false,
      openActorProfile: vi.fn(),
      sendMessage: options.sendMessage,
    },
    data: {
      client: {
        api: { GET: vi.fn(), PATCH: vi.fn(), POST: vi.fn() },
        listTenantLocalComputers: vi.fn(async () => ({ items: [] })),
      },
      draftDocumentIssues: [],
      members: {
        items: [
          {
            actor: { id: "actor-codex", kind: "agent", display_name: "Codex" },
            role: "member",
          },
        ],
      },
      messages: { data: { pages: [{ items: [] }] } },
      navigate: options.navigate,
      navigation: { openAgentInfo: vi.fn() },
      onDocumentQueryChange: vi.fn(),
      onLoadMoreDocuments: vi.fn(),
      queryClient: options.queryClient,
      room: {
        archived_at: null,
        direct_peer:
          options.roomKind === "direct"
            ? { display_name: "Codex", id: "actor-codex", kind: "agent" }
            : null,
        id: options.roomId,
        kind: options.roomKind,
        name: options.roomKind === "direct" ? "Codex" : "all",
        participation: "member",
        side_chat_of_room_id: null,
      },
      roomDocuments: { data: { items: [] } },
      roomId: options.roomId,
      shareableDocuments: { isError: false },
      tenantId: "tenant-northstar",
    },
    onStarterAvailabilityChange: vi.fn(),
    state: {
      admittableAgentIds: new Set<string>(),
      agentAvailability: { data: { items: [] }, refetch: vi.fn() },
      agentComputerByActorId: new Map(),
      agentDirectory: {
        data: { items: [] },
        isError: false,
        isSuccess: true,
        refetch: vi.fn(),
      },
      agentStreaming: {
        runStatuses: options.runStatuses,
        synchronized: true,
      },
      backgroundTasks: [],
      conversation: { pendingMessages: [] },
      currentActorId: "actor-user",
      delivery: { outgoing: [], outboxError: undefined },
      dock: {
        redeliverRoomRun: options.redeliverRoomRun,
        runtimePresentationEventsByRunStatusId: {},
      },
      dockVisible: false,
      documentOptions: [],
      draftScope,
      initialDraft: {
        body: "",
        documentContexts: [],
        documentReferences: [],
        mentions: [],
        skillReferences: [],
      },
      interactions: {
        composerRef: {
          current: {
            clearDraft: vi.fn(),
            focus: vi.fn(),
            replaceBody: vi.fn(),
          },
        },
        selectedContextMessages: [],
      },
      memberMentionOptions: [
        { display_name: "Codex", id: "actor-codex", kind: "agent" },
      ],
      mentionOptions: [
        { display_name: "Codex", id: "actor-codex", kind: "agent" },
      ],
      orderedMessages: [],
      reserveDockSlot: false,
      roomNamesById: {
        "room-all": "all",
        "room-dm-codex": "Codex",
      },
      skillOptions: [],
      updateVoiceLiveDraft: vi.fn(),
    },
  };
}

afterEach(() => {
  cleanup();
  clearToasts();
  testState.overview = undefined;
  testState.submitDecisionMock.mockReset();
  vi.unstubAllGlobals();
});

describe("Privacy Shield Room Isolation & Decision Receipt Fail-Closed Guards (#2411)", () => {
  it("parses 200 structured decision receipts and fails closed on bare 204 or incomplete payloads", async () => {
    const fetch204 = vi.fn(async () => new Response(null, { status: 204 }));
    const legacyClient = createPrivacyRouterClient({
      baseUrl: "http://127.0.0.1:8080",
      computerId: "computer-jenny-mac",
      fetchImpl: fetch204,
      tenantId: "tenant-northstar",
    });

    const receipt204 = await legacyClient.submitDecision(
      "dec-key-1",
      "pseudonymize_and_send",
    );
    expect(receipt204).toEqual(
      expect.objectContaining({
        decision_id: "dec-key-1",
        choice: "pseudonymize_and_send",
        in_flight: false,
        origin_verified: false,
        auto_resume_allowed: false,
        auto_resume_reason: "legacy_no_receipt",
      }),
    );

    const fetch200 = vi.fn(async () =>
      Response.json(makeVerifiedReceipt(), { status: 200 }),
    );
    const modernClient = createPrivacyRouterClient({
      baseUrl: "http://127.0.0.1:8080",
      computerId: "computer-jenny-mac",
      fetchImpl: fetch200,
      tenantId: "tenant-northstar",
    });

    const receipt200 = await modernClient.submitDecision(
      "dec-key-1",
      "pseudonymize_and_send",
    );
    expect(receipt200).toEqual(makeVerifiedReceipt());

    const fetchMissingRun = vi.fn(async () =>
      Response.json(
        {
          decision_id: "dec-key-1",
          choice: "pseudonymize_and_send",
          room_id: "room-dm-codex",
          session_id: "session-dm-codex",
          origin_verified: true,
          auto_resume_allowed: true,
          auto_resume_reason: "verified_origin",
        },
        { status: 200 },
      ),
    );
    const partialClient = createPrivacyRouterClient({
      baseUrl: "http://127.0.0.1:8080",
      computerId: "computer-jenny-mac",
      fetchImpl: fetchMissingRun,
      tenantId: "tenant-northstar",
    });
    const receiptPartial = await partialClient.submitDecision(
      "dec-key-1",
      "pseudonymize_and_send",
    );
    expect(receiptPartial?.auto_resume_allowed).toBe(false);
    expect(receiptPartial?.auto_resume_reason).toBe("missing_origin_context");
  });

  it("strictly filters pending decisions by room_id and excludes legacy roomless decisions from Room banners", () => {
    const dmDecision = makeVerifiedDmDecision();
    const legacyRoomless: PendingAirlockDecision = {
      decision_id: "dec-legacy-no-room",
      session_id: "session-legacy",
      endpoint: "/v1/messages",
      reason: "blocked_category:PRIVATE_KEY",
      entity_counts: { PRIVATE_KEY: 1 },
      choices: ["pseudonymize_and_send", "abort"],
      in_flight: false,
      created_at: "2026-12-26T03:00:00Z",
    };

    expect(
      filterAirlockDecisionsForRoom([dmDecision, legacyRoomless], "room-all"),
    ).toEqual([]);
    expect(
      filterAirlockDecisionsForRoom(
        [dmDecision, legacyRoomless],
        "room-dm-codex",
      ),
    ).toEqual([dmDecision]);
  });

  it("aborts auto-resume when user switches Rooms mid-approval and reports originRoomId", async () => {
    let resolveSubmit!: (receipt: AirlockDecisionReceipt) => void;
    const submitDecision = vi.fn(
      () =>
        new Promise<AirlockDecisionReceipt>((resolve) => {
          resolveSubmit = resolve;
        }),
    );
    const onAutoResume = vi.fn();
    const onManualContinueRequired = vi.fn();
    const client: PrivacyRouterClient = {
      getOverview: vi.fn(),
      updatePrivacyPolicy: vi.fn(),
      updateGlossary: vi.fn(),
      purgeSessionVault: vi.fn(),
      submitDecision,
      setReferenceModel: vi.fn(),
    };

    const queryClient = new QueryClient({
      defaultOptions: {
        queries: { retry: false },
        mutations: { retry: false },
      },
    });
    const decision = makeVerifiedDmDecision();

    const { rerender } = render(
      <QueryClientProvider client={queryClient}>
        <RoomAirlockDecisionBanner
          client={client}
          computerId="computer-jenny-mac"
          currentRoomId="room-dm-codex"
          decisions={[decision]}
          onAutoResume={onAutoResume}
          onManualContinueRequired={onManualContinueRequired}
          tenantId="tenant-northstar"
        />
      </QueryClientProvider>,
    );

    fireEvent.click(
      screen.getByRole("button", { name: /Mask & auto-resume/i }),
    );
    await waitFor(() => expect(submitDecision).toHaveBeenCalledTimes(1));

    // Switch Rooms while approval POST is still in-flight!
    rerender(
      <QueryClientProvider client={queryClient}>
        <RoomAirlockDecisionBanner
          client={client}
          computerId="computer-jenny-mac"
          currentRoomId="room-all"
          decisions={[decision]}
          onAutoResume={onAutoResume}
          onManualContinueRequired={onManualContinueRequired}
          tenantId="tenant-northstar"
        />
      </QueryClientProvider>,
    );

    resolveSubmit(makeVerifiedReceipt());

    await waitFor(() =>
      expect(onManualContinueRequired).toHaveBeenCalledWith(
        expect.objectContaining({
          decisionId: "dec-key-1",
          originRoomId: "room-dm-codex",
          reason: "room_switched",
        }),
      ),
    );
    expect(onAutoResume).not.toHaveBeenCalled();
  });

  it("never renders room-dm-codex pending banner in group chat room-all and never calls sendMessage or redeliverRoomRun", async () => {
    testState.overview = makeOverview([makeVerifiedDmDecision()]);
    const sendMessage = vi.fn();
    const redeliverRoomRun = vi.fn();
    const navigate = vi.fn();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const props = makeComposerProps({
      roomId: "room-all",
      roomKind: "room",
      runStatuses: [
        {
          agent: { display_name: "Codex", id: "actor-codex", kind: "agent" },
          id: "run-status-checklist-review",
          run_id: "run-status-checklist-review",
          status: "completed",
        },
      ],
      redeliverRoomRun,
      sendMessage,
      navigate,
      queryClient,
    });

    render(
      <QueryClientProvider client={queryClient}>
        <RoomChatComposerSection
          {...(props as unknown as ComponentProps<
            typeof RoomChatComposerSection
          >)}
        />
      </QueryClientProvider>,
    );

    await waitFor(() =>
      expect(screen.getByTestId("mock-privacy-shield")).toBeInTheDocument(),
    );
    expect(
      document.querySelector("[data-room-airlock-decision-banner='true']"),
    ).toBeNull();
    expect(redeliverRoomRun).not.toHaveBeenCalled();
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it("redelivers ONLY the exact verified run_id in room-dm-codex and never falls back to sendMessage on 204 or redeliver failure", async () => {
    const decision = makeVerifiedDmDecision();
    testState.overview = makeOverview([decision]);

    const sendMessage = vi.fn();
    const redeliverRoomRun = vi
      .fn()
      .mockResolvedValueOnce({ status: "redelivered" })
      .mockResolvedValueOnce({ status: "no_unconfirmed_inputs" });
    const navigate = vi.fn();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    // Stub fetch for createPrivacyRouterClient inside RoomAirlockDecisionBanner
    const fetchMock = vi
      .fn()
      // 1. Verified 200 receipt -> exact redeliverRoomRun succeeds
      .mockResolvedValueOnce(
        Response.json(makeVerifiedReceipt(), { status: 200 }),
      )
      // 2. Bare 204 -> fail-closed manual continue notice, 0 redeliver, 0 sendMessage
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      // 3. Verified 200 receipt where redeliverRoomRun returns no_unconfirmed_inputs -> 0 sendMessage
      .mockResolvedValueOnce(
        Response.json(makeVerifiedReceipt({ decision_id: "dec-key-3" }), {
          status: 200,
        }),
      );
    vi.stubGlobal("fetch", fetchMock);

    const props = makeComposerProps({
      roomId: "room-dm-codex",
      roomKind: "direct",
      runStatuses: [
        {
          agent: { display_name: "Codex", id: "actor-codex", kind: "agent" },
          id: "run-dm-codex-blocked",
          run_id: "run-dm-codex-blocked",
          status: "aborted",
        },
        {
          agent: { display_name: "Codex", id: "actor-codex", kind: "agent" },
          id: "run-unrelated-older",
          run_id: "run-unrelated-older",
          status: "completed",
        },
      ],
      redeliverRoomRun,
      sendMessage,
      navigate,
      queryClient,
    });

    const { rerender } = render(
      <QueryClientProvider client={queryClient}>
        <RoomChatComposerSection
          {...(props as unknown as ComponentProps<
            typeof RoomChatComposerSection
          >)}
        />
      </QueryClientProvider>,
    );

    const approveBtn = await screen.findByRole("button", {
      name: /Mask & auto-resume/i,
    });
    fireEvent.click(approveBtn);

    await waitFor(() =>
      expect(redeliverRoomRun).toHaveBeenCalledWith("run-dm-codex-blocked"),
    );
    expect(redeliverRoomRun).toHaveBeenCalledTimes(1);
    expect(sendMessage).not.toHaveBeenCalled();

    // Case 2: Bare 204 response -> never calls redeliverRoomRun or sendMessage, shows manual continue banner!
    clearToasts();
    testState.overview = makeOverview([
      makeVerifiedDmDecision({ decision_id: "dec-key-2" }),
    ]);
    rerender(
      <QueryClientProvider client={queryClient}>
        <RoomChatComposerSection
          {...(props as unknown as ComponentProps<
            typeof RoomChatComposerSection
          >)}
          data={{
            ...(props.data as unknown as ComponentProps<
              typeof RoomChatComposerSection
            >["data"]),
          }}
        />
      </QueryClientProvider>,
    );
    // Sync updated overview by clicking a fresh banner mounted with dec-key-2
    const approveBtn2 = await screen.findByRole("button", {
      name: /Mask & auto-resume/i,
    });
    fireEvent.click(approveBtn2);

    await waitFor(() =>
      expect(
        document.querySelector(
          "[data-room-airlock-manual-continue-notice='true']",
        ),
      ).not.toBeNull(),
    );
    expect(redeliverRoomRun).toHaveBeenCalledTimes(1);
    expect(sendMessage).not.toHaveBeenCalled();
    expect(getToastsSnapshot()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          message: expect.stringMatching(
            /original chat could not be confirmed/i,
          ),
        }),
      ]),
    );

    // Dismiss notice and test Case 3: redeliver fails / returns no_unconfirmed_inputs -> NEVER sends synthetic message!
    fireEvent.click(
      screen.getByRole("button", {
        name: /Close privacy continuation notice/i,
      }),
    );
    testState.overview = makeOverview([
      makeVerifiedDmDecision({ decision_id: "dec-key-3" }),
    ]);
    rerender(
      <QueryClientProvider client={queryClient}>
        <RoomChatComposerSection
          {...(props as unknown as ComponentProps<
            typeof RoomChatComposerSection
          >)}
        />
      </QueryClientProvider>,
    );
    const approveBtn3 = await screen.findByRole("button", {
      name: /Mask & auto-resume/i,
    });
    fireEvent.click(approveBtn3);

    await waitFor(() => expect(redeliverRoomRun).toHaveBeenCalledTimes(2));
    await waitFor(() =>
      expect(
        document.querySelector(
          "[data-room-airlock-manual-continue-notice='true']",
        ),
      ).not.toBeNull(),
    );
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it("rejects mismatched run_id and session_id in evaluateAirlockAutoResumeGate", () => {
    const decision = makeVerifiedDmDecision();
    const receipt = makeVerifiedReceipt();

    expect(
      evaluateAirlockAutoResumeGate({
        decision,
        receipt,
        initiatedRoomId: "room-dm-codex",
        currentRoomId: "room-dm-codex",
        resumableRunIds: new Set(["run-status-checklist-review"]),
      }),
    ).toEqual(
      expect.objectContaining({
        allowed: false,
        reason: "run_not_matched",
        originRoomId: "room-dm-codex",
      }),
    );

    expect(
      evaluateAirlockAutoResumeGate({
        decision,
        receipt: makeVerifiedReceipt({ session_id: "session-other" }),
        initiatedRoomId: "room-dm-codex",
        currentRoomId: "room-dm-codex",
        resumableRunIds: new Set(["run-dm-codex-blocked"]),
      }),
    ).toEqual(
      expect.objectContaining({
        allowed: false,
        reason: "session_mismatch",
      }),
    );
  });

  it("shows a same-tenant jump link to the origin Room when switching Rooms mid-approval without sending any message", async () => {
    const decision = makeVerifiedDmDecision({ decision_id: "dec-switch-1" });
    testState.overview = makeOverview([decision]);

    let resolveFetch!: (res: Response) => void;
    const fetchMock = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          resolveFetch = resolve;
        }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const sendMessage = vi.fn();
    const redeliverRoomRun = vi.fn();
    const navigate = vi.fn();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const dmProps = makeComposerProps({
      roomId: "room-dm-codex",
      roomKind: "direct",
      runStatuses: [
        {
          agent: { display_name: "Codex", id: "actor-codex", kind: "agent" },
          id: "run-dm-codex-blocked",
          run_id: "run-dm-codex-blocked",
          status: "aborted",
        },
      ],
      redeliverRoomRun,
      sendMessage,
      navigate,
      queryClient,
    });

    const { rerender } = render(
      <QueryClientProvider client={queryClient}>
        <RoomChatComposerSection
          {...(dmProps as unknown as ComponentProps<
            typeof RoomChatComposerSection
          >)}
        />
      </QueryClientProvider>,
    );

    const approveBtn = await screen.findByRole("button", {
      name: /Mask & auto-resume/i,
    });
    fireEvent.click(approveBtn);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));

    // User switches to group room-all before the decision POST finishes.
    const allProps = makeComposerProps({
      roomId: "room-all",
      roomKind: "room",
      runStatuses: [
        {
          agent: { display_name: "Codex", id: "actor-codex", kind: "agent" },
          id: "run-status-checklist-review",
          run_id: "run-status-checklist-review",
          status: "completed",
        },
      ],
      redeliverRoomRun,
      sendMessage,
      navigate,
      queryClient,
    });
    rerender(
      <QueryClientProvider client={queryClient}>
        <RoomChatComposerSection
          {...(allProps as unknown as ComponentProps<
            typeof RoomChatComposerSection
          >)}
        />
      </QueryClientProvider>,
    );

    resolveFetch(
      Response.json(makeVerifiedReceipt({ decision_id: "dec-switch-1" }), {
        status: 200,
      }),
    );

    const goOriginBtn = await screen.findByRole("button", {
      name: /Return to original chat Codex/i,
    });
    expect(redeliverRoomRun).not.toHaveBeenCalled();
    expect(sendMessage).not.toHaveBeenCalled();

    fireEvent.click(goOriginBtn);
    expect(navigate).toHaveBeenCalledWith(
      "/t/tenant-northstar/rooms/room-dm-codex/chat",
    );
  });
});
