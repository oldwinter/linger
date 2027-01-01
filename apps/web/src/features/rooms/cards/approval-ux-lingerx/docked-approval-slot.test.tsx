import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import type {
  TeamHubActorRef,
  TeamHubMessage,
} from "@/features/teamhub/teamhub-types";
import { resetLanguageForTest, setLanguage, translate } from "@/i18n/language";
import approvalUxZhCnShard from "@/i18n/locales/lingerx/approval-ux-lingerx.zh-CN.json";

import { RoomMessageCard } from "../room-message-card";
import type {
  DecisionMessageCard,
  RoomCardDecision,
} from "../room-message-card-contract";
import { ApprovalKeyboardHost } from "./approval-keyboard-host";
import { approvalUxMessages } from "./approval-ux.messages";
import {
  APPROVAL_COOLDOWN_MS,
  makeApprovalUxScopeKey,
  resetApprovalUxStoreForTest,
  setRoomComposerApprovalState,
  upsertPendingApprovalCard,
  type ApprovalShortcutAction,
} from "./approval-ux-store";
import { DockedApprovalSlot } from "./docked-approval-slot";
import { DockedApprovalCard } from "./docked-approval-view";
import {
  extractDockedApprovalSummary,
  selectSinglePendingApprovalCard,
  useDockedApprovalCard,
} from "./use-docked-approval-card";

const TENANT_ID = "tenant-dock";
const ROOM_ID = "room-dock";

const HUMAN = {
  display_name: "Alex Rivera",
  id: "actor-human",
  kind: "human" as const,
  tenant_id: TENANT_ID,
} satisfies TeamHubActorRef;

const AGENT = {
  display_name: "Nova",
  id: "actor-agent",
  kind: "agent" as const,
  tenant_id: TENANT_ID,
} satisfies TeamHubActorRef;

beforeAll(async () => {
  await Promise.all([
    import("../decision-card"),
    import("../decision-runtime-permission-view"),
    import("../decision-cli-action-view"),
  ]);
});

function futureIso(ms = 3_600_000): string {
  return new Date(Date.now() + ms).toISOString();
}

function makeApprovalCard(
  overrides: Partial<DecisionMessageCard> = {},
): DecisionMessageCard {
  return {
    card_type: "personal_notice",
    decision_id: "dec-dock-1",
    decision_owner: HUMAN,
    expires_at: futureIso(),
    intent: "decision_requested",
    kind: "runtime_permission",
    payload_digest: "sha256:locked-payload-digest-1234",
    requester: AGENT,
    runtime_permission: {
      input: '{"command":"pnpm --filter @linger/web test"}',
      kind: "code",
      patch:
        "--- a/styles.css\n+++ b/styles.css\n-  width: 142px;\n+  width: 0px;",
      rationale: "Verify reading-flow unit tests pass cleanly.",
      title: "Run web unit tests",
      tool: "Bash",
    },
    status: "pending",
    title: "Run web unit tests",
    version: 1,
    ...overrides,
  };
}

function makeApprovalMessage(
  id: string,
  card: DecisionMessageCard,
): TeamHubMessage {
  return {
    attachments: [],
    author: AGENT,
    card,
    created_at: "2026-12-20T10:00:00Z",
    id,
    message_kind: "conversation",
    raw_message: card.title,
    room_id: ROOM_ID,
    segments: [],
    tenant_id: TENANT_ID,
  };
}

function registerMockInlineCard(
  scopeKey: string,
  options: {
    readonly approveSpy?: () => void;
    readonly cooldownActive?: boolean;
    readonly decisionId?: string;
    readonly denySpy?: () => void;
    readonly opensSecondConfirm?: boolean;
    readonly requiresExpandBeforeApprove?: boolean;
    readonly secondConfirmOpen?: boolean;
    readonly triggerExpand?: () => void;
    readonly version?: number;
  } = {},
) {
  const actions: ApprovalShortcutAction[] = [
    {
      disabled: false,
      id: "approve",
      invoke: options.approveSpy ?? vi.fn(),
      kind: "approve",
      opensSecondConfirm: options.opensSecondConfirm,
    },
    {
      disabled: false,
      id: "deny",
      invoke: options.denySpy ?? vi.fn(),
      kind: "deny",
    },
  ];
  upsertPendingApprovalCard({
    actions,
    cooldownActive: options.cooldownActive ?? false,
    decisionId: options.decisionId ?? "dec-dock-1",
    denyReasonComposing: false,
    draftEditing: false,
    element: null,
    requiresExpandBeforeApprove: options.requiresExpandBeforeApprove ?? false,
    scopeKey,
    secondConfirmOpen: options.secondConfirmOpen ?? false,
    triggerExpand: options.triggerExpand,
    version: options.version ?? 1,
  });
}

function HookHarness({
  atBottom,
  messages,
  onViewInThread = vi.fn(),
}: {
  readonly atBottom: boolean;
  readonly messages: readonly TeamHubMessage[];
  readonly onViewInThread?: () => void;
}) {
  const state = useDockedApprovalCard({
    atBottom,
    currentActorId: HUMAN.id,
    messages,
    roomId: ROOM_ID,
    tenantId: TENANT_ID,
    workspaceAgentIds: new Set([AGENT.id]),
  });

  if (!state.active || !state.candidate) {
    return <div data-testid="dock-inactive" />;
  }

  return (
    <DockedApprovalCard
      card={state.candidate.card}
      key={state.candidate.decisionKey}
      keyboardEligible={state.keyboardEligible}
      onDismiss={state.dismiss}
      onViewInThread={onViewInThread}
      registeredCard={state.registeredCard}
      requesterName={AGENT.display_name}
      scopeKey={state.scopeKey}
    />
  );
}

afterEach(() => {
  vi.useRealTimers();
  resetLanguageForTest();
  resetApprovalUxStoreForTest();
});

describe("DockedApprovalSlot gate & selector activation rules", () => {
  it("renders safely as null when partial test harnesses omit state.timeline", () => {
    const { container } = render(
      <DockedApprovalSlot
        actions={
          {
            actorDisplayNames: {},
            workspaceAgentIds: new Set(),
          } as never
        }
        data={{ roomId: ROOM_ID, tenantId: TENANT_ID } as never}
        state={{ currentActorId: HUMAN.id, orderedMessages: [] } as never}
      />,
    );
    expect(container.firstChild).toBeNull();
  });

  it("activates strictly when a single actionable pending approval exists and the user is at the bottom", () => {
    const first = makeApprovalMessage("msg-1", makeApprovalCard());
    const second = makeApprovalMessage(
      "msg-2",
      makeApprovalCard({ decision_id: "dec-dock-2", title: "Deploy staging" }),
    );
    const expired = makeApprovalMessage(
      "msg-3",
      makeApprovalCard({
        decision_id: "dec-expired",
        expires_at: "2020-01-01T00:00:00Z",
      }),
    );

    expect(
      selectSinglePendingApprovalCard({
        currentActorId: HUMAN.id,
        messages: [],
        workspaceAgentIds: new Set([AGENT.id]),
      }),
    ).toBeNull();

    expect(
      selectSinglePendingApprovalCard({
        currentActorId: HUMAN.id,
        messages: [first],
        workspaceAgentIds: new Set([AGENT.id]),
      })?.card.decision_id,
    ).toBe("dec-dock-1");

    // Multiple actionable pending approval cards suppress docking.
    expect(
      selectSinglePendingApprovalCard({
        currentActorId: HUMAN.id,
        messages: [first, second],
        workspaceAgentIds: new Set([AGENT.id]),
      }),
    ).toBeNull();

    // Expired cards are ignored so one live + one expired still activates.
    expect(
      selectSinglePendingApprovalCard({
        currentActorId: HUMAN.id,
        messages: [first, expired],
        workspaceAgentIds: new Set([AGENT.id]),
      })?.card.decision_id,
    ).toBe("dec-dock-1");
  });

  it("hides when scrolled away from bottom and leaves dock automatically upon expiry", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-20T10:00:00.000Z"));
    const msg = makeApprovalMessage(
      "msg-1",
      makeApprovalCard({ expires_at: "2026-12-20T10:00:05.000Z" }),
    );

    const { rerender } = render(
      <HookHarness atBottom={false} messages={[msg]} />,
    );
    expect(screen.getByTestId("dock-inactive")).toBeInTheDocument();

    rerender(<HookHarness atBottom messages={[msg]} />);
    expect(
      document.querySelector('[data-docked-approval-card="true"]'),
    ).not.toBeNull();

    act(() => {
      vi.advanceTimersByTime(5_100);
    });
    expect(screen.getByTestId("dock-inactive")).toBeInTheDocument();
  });

  it("extracts parsed command preview & localized fallback titles without dumping raw JSON", async () => {
    const summary = extractDockedApprovalSummary(makeApprovalCard(), translate);
    expect(summary.title).toBe("Run web unit tests");
    expect(summary.toolName).toBe("Bash");
    expect(summary.commandPreview).toBe("pnpm --filter @linger/web test");
    expect(summary.detailText).toBe("pnpm --filter @linger/web test");
    expect(summary.rationale).toBe(
      "Verify reading-flow unit tests pass cleanly.",
    );
    expect(summary.diffText).toContain("+  width: 0px;");

    await setLanguage("zh-CN");
    const fallbackSummary = extractDockedApprovalSummary(
      makeApprovalCard({
        runtime_permission: {
          input: "{}",
          kind: "code",
          rationale: "",
          title: "",
          tool: "Bash",
        },
        title: "",
      }),
      translate,
    );
    expect(fallbackSummary.title).toBe(
      approvalUxZhCnShard.approvalUxLingerx.dockedFallbackApprovalTitle,
    );
  });
});

describe("DockedApprovalCard fail-closed security & guardrail enforcement", () => {
  it("disables Approve and Deny when inline card is unregistered or version-mismatched", () => {
    const scopeKey = makeApprovalUxScopeKey(TENANT_ID, ROOM_ID);
    const msg = makeApprovalMessage("msg-1", makeApprovalCard({ version: 2 }));

    const { container } = render(<HookHarness atBottom messages={[msg]} />);
    const approveBtn = container.querySelector(
      '[data-docked-approval-approve="true"]',
    ) as HTMLButtonElement;
    const denyBtn = container.querySelector(
      '[data-docked-approval-deny="true"]',
    ) as HTMLButtonElement;
    expect(approveBtn).toBeDisabled();
    expect(denyBtn).toBeDisabled();
    expect(
      container.querySelector('[data-docked-approval-syncing="true"]'),
    ).not.toBeNull();
    // Enter hint must NOT appear while card cannot be approved.
    expect(
      container.querySelector('[data-docked-shortcut-enter="true"]'),
    ).toBeNull();

    // Register stale version 1: still fail closed for version 2.
    act(() => {
      registerMockInlineCard(scopeKey, {
        decisionId: "dec-dock-1",
        version: 1,
      });
    });
    expect(approveBtn).toBeDisabled();
    expect(denyBtn).toBeDisabled();

    // Matching version 2 unlocks cleanly.
    act(() => {
      registerMockInlineCard(scopeKey, {
        decisionId: "dec-dock-1",
        version: 2,
      });
    });
    expect(approveBtn).toBeEnabled();
    expect(denyBtn).toBeEnabled();
  });

  it("enforces cooldown, expand-before-approve, and Tier C second-confirm without bypassing", () => {
    const scopeKey = makeApprovalUxScopeKey(TENANT_ID, ROOM_ID);
    const approveSpy = vi.fn();
    const triggerExpandSpy = vi.fn();
    const onViewInThread = vi.fn();
    const msg = makeApprovalMessage("msg-1", makeApprovalCard());

    const { container } = render(
      <HookHarness atBottom messages={[msg]} onViewInThread={onViewInThread} />,
    );

    // 1. Cooldown active -> Approve disabled.
    act(() => {
      registerMockInlineCard(scopeKey, {
        approveSpy,
        cooldownActive: true,
        requiresExpandBeforeApprove: false,
      });
    });
    const approveBtn = container.querySelector(
      '[data-docked-approval-approve="true"]',
    ) as HTMLButtonElement;
    expect(approveBtn).toBeDisabled();

    // 2. Requires expand before approve -> clicking Details triggers inline expand.
    act(() => {
      registerMockInlineCard(scopeKey, {
        approveSpy,
        cooldownActive: false,
        requiresExpandBeforeApprove: true,
        triggerExpand: triggerExpandSpy,
      });
    });
    expect(approveBtn).toBeDisabled();
    const detailsBtn = container.querySelector(
      '[data-docked-approval-details-toggle="true"]',
    ) as HTMLButtonElement;
    fireEvent.click(detailsBtn);
    expect(triggerExpandSpy).toHaveBeenCalledTimes(1);

    // 3. Tier C cli_action_confirmation (`opensSecondConfirm: true`) arms inline
    //    SecondConfirmBox and jumps to thread with `data-voice-risk="never"`.
    act(() => {
      registerMockInlineCard(scopeKey, {
        approveSpy,
        cooldownActive: false,
        opensSecondConfirm: true,
        requiresExpandBeforeApprove: false,
      });
    });
    expect(approveBtn).toBeEnabled();
    expect(approveBtn).toHaveAttribute("data-voice-risk", "never");
    expect(approveBtn).toHaveTextContent("Review in thread");
    fireEvent.click(approveBtn);
    expect(approveSpy).toHaveBeenCalledTimes(1);
    expect(onViewInThread).toHaveBeenCalledTimes(1);
  });

  it("forwards expectedPayloadDigest through the real registered inline RoomMessageCard", async () => {
    vi.useFakeTimers();
    const onDecision =
      vi.fn<(decision: RoomCardDecision) => Promise<void> | void>();
    const card = makeApprovalCard({
      payload_digest: "sha256:verified-lock-999",
      runtime_permission: {
        input: '{"command":"pnpm test"}',
        kind: "code",
        rationale: "Short safe test run.",
        title: "Run tests",
        tool: "Bash",
      },
    });
    const msg = makeApprovalMessage("msg-real-1", card);

    const { container } = render(
      <ApprovalKeyboardHost roomId={ROOM_ID} tenantId={TENANT_ID}>
        <RoomMessageCard
          card={card}
          currentActorId={HUMAN.id}
          messageId={msg.id}
          onDecision={onDecision}
          roomId={ROOM_ID}
          roomMemberDecisionAllowed
          tenantId={TENANT_ID}
        />
        <HookHarness atBottom messages={[msg]} />
      </ApprovalKeyboardHost>,
    );

    // Flush lazy inline RoomMessageCard / ApprovalUxCardProvider mount first.
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const approveBtn = container.querySelector(
      '[data-docked-approval-approve="true"]',
    ) as HTMLButtonElement;
    // Immediately after registration, the 500ms anti-misclick cooldown must hold.
    expect(approveBtn).toBeDisabled();

    // Advance past the 500ms anti-misclick cooldown.
    await act(async () => {
      vi.advanceTimersByTime(APPROVAL_COOLDOWN_MS + 50);
    });

    // If the inline card enforces expand-before-approve, clicking Details in
    // the docked card must expand the inline card and unlock Approve.
    if (approveBtn.disabled) {
      expect(approveBtn).toHaveAttribute(
        "title",
        approvalUxMessages.expandToReviewHint.source,
      );
      const detailsBtn = container.querySelector(
        '[data-docked-approval-details-toggle="true"]',
      ) as HTMLButtonElement;
      fireEvent.click(detailsBtn);
    }

    expect(approveBtn).toBeEnabled();

    fireEvent.click(approveBtn);
    expect(onDecision).toHaveBeenCalledWith(
      expect.objectContaining({
        decision: "approve",
        expectedPayloadDigest: "sha256:verified-lock-999",
        expectedVersion: 1,
        messageId: "msg-real-1",
        requestId: "dec-dock-1",
      }),
    );
  });
});

describe("DockedApprovalCard scoped keyboard shortcuts, state reset & i18n", () => {
  it("scopes Esc and Space to dock/clean composer so outside inputs and page scrolling are never hijacked", () => {
    const scopeKey = makeApprovalUxScopeKey(TENANT_ID, ROOM_ID);
    const msg = makeApprovalMessage("msg-1", makeApprovalCard());
    const { container } = render(
      <div>
        <input aria-label="Search rooms" type="text" />
        <textarea aria-label="Room composer" />
        <HookHarness atBottom messages={[msg]} />
      </div>,
    );

    const searchInput = screen.getByLabelText("Search rooms");
    const composer =
      screen.getByLabelText<HTMLTextAreaElement>("Room composer");
    act(() => {
      setRoomComposerApprovalState(scopeKey, {
        disabled: false,
        hasAttachments: false,
        hasQuoteOrReference: false,
        isEmpty: true,
        pickerOpen: false,
        submitting: false,
        textareaElement: composer,
        voiceModeActive: false,
      });
    });

    // Space outside the dock must NOT toggle details (preserves page scrolling).
    document.body.focus();
    fireEvent.keyDown(window, { code: "Space", key: " " });
    expect(
      container.querySelector('[data-docked-approval-details="true"]'),
    ).toBeNull();

    // Esc inside an unrelated search input must NOT dismiss the dock.
    searchInput.focus();
    fireEvent.keyDown(searchInput, { key: "Escape" });
    expect(
      container.querySelector('[data-docked-approval-card="true"]'),
    ).not.toBeNull();

    // Focusing the docked card and pressing Space toggles Details.
    const cardEl = container.querySelector(
      '[data-docked-approval-card="true"]',
    ) as HTMLElement;
    cardEl.focus();
    fireEvent.keyDown(cardEl, { code: "Space", key: " " });
    expect(
      container.querySelector('[data-docked-approval-details="true"]'),
    ).not.toBeNull();

    // Esc from clean empty room composer dismisses the dock cleanly.
    composer.focus();
    fireEvent.keyDown(composer, { key: "Escape" });
    expect(screen.getByTestId("dock-inactive")).toBeInTheDocument();
  });

  it("resets detailsOpen cleanly across consecutive approvals via decisionKey and gates Enter hint on keyboardEligible", () => {
    const scopeKey = makeApprovalUxScopeKey(TENANT_ID, ROOM_ID);
    const firstMsg = makeApprovalMessage(
      "msg-1",
      makeApprovalCard({ decision_id: "dec-1", version: 1 }),
    );
    const secondMsg = makeApprovalMessage(
      "msg-2",
      makeApprovalCard({
        decision_id: "dec-2",
        title: "Second action",
        version: 1,
      }),
    );

    const { container, rerender } = render(
      <ApprovalKeyboardHost roomId={ROOM_ID} tenantId={TENANT_ID}>
        <HookHarness atBottom messages={[firstMsg]} />
      </ApprovalKeyboardHost>,
    );

    act(() => {
      setRoomComposerApprovalState(scopeKey, {
        disabled: false,
        hasAttachments: false,
        hasQuoteOrReference: false,
        isEmpty: true,
        pickerOpen: false,
        submitting: false,
        textareaElement: null,
        voiceModeActive: false,
      });
      registerMockInlineCard(scopeKey, { decisionId: "dec-1", version: 1 });
    });

    // Enter hint appears when keyboardEligible and ready.
    expect(
      container.querySelector('[data-docked-shortcut-enter="true"]'),
    ).not.toBeNull();

    // Expand details on dec-1.
    fireEvent.click(
      container.querySelector(
        '[data-docked-approval-details-toggle="true"]',
      ) as HTMLButtonElement,
    );
    expect(
      container.querySelector('[data-docked-approval-details="true"]'),
    ).not.toBeNull();

    // Swap to dec-2: detailsOpen must reset cleanly to collapsed.
    rerender(
      <ApprovalKeyboardHost roomId={ROOM_ID} tenantId={TENANT_ID}>
        <HookHarness atBottom messages={[secondMsg]} />
      </ApprovalKeyboardHost>,
    );
    expect(
      container.querySelector('[data-docked-approval-details="true"]'),
    ).toBeNull();
  });

  it("renders zh-CN copy and preserves complete EN + zh-CN parity in approvalUxMessages", async () => {
    await setLanguage("zh-CN");
    const scopeKey = makeApprovalUxScopeKey(TENANT_ID, ROOM_ID);
    const msg = makeApprovalMessage("msg-1", makeApprovalCard());
    const { container } = render(
      <ApprovalKeyboardHost roomId={ROOM_ID} tenantId={TENANT_ID}>
        <HookHarness atBottom messages={[msg]} />
      </ApprovalKeyboardHost>,
    );
    act(() => {
      setRoomComposerApprovalState(scopeKey, {
        disabled: false,
        hasAttachments: false,
        hasQuoteOrReference: false,
        isEmpty: true,
        pickerOpen: false,
        submitting: false,
        textareaElement: null,
        voiceModeActive: false,
      });
      registerMockInlineCard(scopeKey, {
        decisionId: "dec-dock-1",
        version: 1,
      });
    });

    const shortcutBar = container.querySelector(
      '[data-docked-approval-shortcuts="true"]',
    );
    expect(shortcutBar).toHaveTextContent(
      approvalUxZhCnShard.approvalUxLingerx.dockedShortcutApprove,
    );
    expect(shortcutBar).toHaveTextContent(
      approvalUxZhCnShard.approvalUxLingerx.dockedShortcutSkip,
    );
    expect(shortcutBar).toHaveTextContent(
      approvalUxZhCnShard.approvalUxLingerx.dockedShortcutDetails,
    );

    const zhNamespace = approvalUxZhCnShard.approvalUxLingerx as Record<
      string,
      unknown
    >;
    for (const [key, entry] of Object.entries(approvalUxMessages)) {
      expect(
        zhNamespace[key],
        `Missing zh-CN translation for ${key}`,
      ).toBeDefined();
      if (typeof entry.source === "string") {
        expect(typeof zhNamespace[key]).toBe("string");
        expect((zhNamespace[key] as string).trim().length).toBeGreaterThan(0);
      }
    }
  });
});
