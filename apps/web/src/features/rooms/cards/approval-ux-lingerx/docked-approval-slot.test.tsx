import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import type { PrivacyRouterOverview } from "@/features/privacy-router/api";
import type {
  TeamHubActorRef,
  TeamHubMessage,
  TeamHubRoomQueuedMessage,
} from "@/features/teamhub/teamhub-types";
import { resetLanguageForTest, setLanguage, translate } from "@/i18n/language";
import approvalUxZhCnShard from "@/i18n/locales/lingerx/approval-ux-lingerx.zh-CN.json";

import {
  arbitrateRoomComposerEave,
  ComposerEaveHost,
  useComposerEaveControls,
} from "../../chat/composer-arbiter-lingerx/composer-eave-host";
import { ComposerEaveStrip } from "../../chat/composer-arbiter-lingerx/composer-eave-strip";
import { RoomMessageCard } from "../room-message-card";
import type {
  DecisionMessageCard,
  RoomCardDecision,
} from "../room-message-card-contract";
import {
  ApprovalKeyboardHost,
  DockedApprovalSlot,
  useDockedApprovalEaveAvailability,
} from "./approval-keyboard-host";
import { approvalUxMessages } from "./approval-ux.messages";
import {
  APPROVAL_COOLDOWN_MS,
  makeApprovalUxScopeKey,
  resetApprovalUxStoreForTest,
  setRoomComposerApprovalState,
  upsertPendingApprovalCard,
  type ApprovalShortcutAction,
} from "./approval-ux-store";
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
    import("@/features/local-jury/composer-privacy-shield"),
    import("../decision-card"),
    import("../decision-runtime-permission-view"),
    import("../decision-cli-action-view"),
    import("./approval-keyboard-shortcuts"),
    import("./docked-approval-view"),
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
    readonly version?: number;
  } = {},
) {
  const actions: ApprovalShortcutAction[] = [
    {
      disabled: false,
      id: "approve",
      invoke: options.approveSpy ?? vi.fn(),
      kind: "approve",
      caption: "Allow once",
      opensSecondConfirm: options.opensSecondConfirm,
    },
    {
      disabled: false,
      id: "deny",
      invoke: options.denySpy ?? vi.fn(),
      kind: "deny",
      caption: "Don't allow",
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

function passDockCooldown() {
  act(() => {
    vi.advanceTimersByTime(APPROVAL_COOLDOWN_MS);
  });
}

async function flushLazyShortcuts() {
  for (let i = 0; i < 4; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

function stubPointerMedia(coarse: boolean) {
  vi.stubGlobal(
    "matchMedia",
    vi.fn((query: string) => ({
      addEventListener: vi.fn(),
      matches: coarse ? query === "(hover: none), (pointer: coarse)" : false,
      media: query,
      removeEventListener: vi.fn(),
    })),
  );
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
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
    vi.useFakeTimers();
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

    // Matching version 2 unlocks cleanly once the dock's own cooldown ends.
    act(() => {
      registerMockInlineCard(scopeKey, {
        decisionId: "dec-dock-1",
        version: 2,
      });
    });
    expect(approveBtn).toBeDisabled();
    expect(denyBtn).toBeEnabled();
    passDockCooldown();
    expect(approveBtn).toBeEnabled();
    expect(denyBtn).toBeEnabled();
  });

  it("enforces cooldown, expand-before-approve, and Tier C second-confirm without bypassing", () => {
    vi.useFakeTimers();
    const scopeKey = makeApprovalUxScopeKey(TENANT_ID, ROOM_ID);
    const approveSpy = vi.fn();
    const onViewInThread = vi.fn();
    const msg = makeApprovalMessage("msg-1", makeApprovalCard());

    const { container } = render(
      <HookHarness atBottom messages={[msg]} onViewInThread={onViewInThread} />,
    );
    passDockCooldown();

    // 1. Inline cooldown active -> Approve disabled.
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

    // 2. Expand-before-approve stays gated on the inline card: the dock only
    //    offers "Review in thread", and opening its summary unlocks nothing.
    act(() => {
      registerMockInlineCard(scopeKey, {
        approveSpy,
        cooldownActive: false,
        requiresExpandBeforeApprove: true,
      });
    });
    fireEvent.click(
      container.querySelector(
        '[data-docked-approval-details-toggle="true"]',
      ) as HTMLButtonElement,
    );
    expect(approveBtn).toHaveTextContent("Review in thread");
    expect(approveBtn).toHaveAttribute("data-voice-risk", "never");
    fireEvent.click(approveBtn);
    expect(approveSpy).not.toHaveBeenCalled();
    expect(onViewInThread).toHaveBeenCalledTimes(1);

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
    expect(onViewInThread).toHaveBeenCalledTimes(2);
  });

  it("starts its own 500ms cooldown whenever the dock appears or reappears", () => {
    vi.useFakeTimers();
    const scopeKey = makeApprovalUxScopeKey(TENANT_ID, ROOM_ID);
    const approveSpy = vi.fn();
    const msg = makeApprovalMessage("msg-1", makeApprovalCard());
    act(() => {
      registerMockInlineCard(scopeKey, { approveSpy });
    });

    const { container, rerender } = render(
      <HookHarness atBottom messages={[msg]} />,
    );
    const approveOf = () =>
      container.querySelector(
        '[data-docked-approval-approve="true"]',
      ) as HTMLButtonElement;
    expect(approveOf()).toBeDisabled();
    fireEvent.click(approveOf());
    expect(approveSpy).not.toHaveBeenCalled();
    act(() => {
      vi.advanceTimersByTime(APPROVAL_COOLDOWN_MS - 1);
    });
    expect(approveOf()).toBeDisabled();
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(approveOf()).toBeEnabled();

    // Hide (scrolled back to history) and reappear: the window restarts.
    rerender(<HookHarness atBottom={false} messages={[msg]} />);
    rerender(<HookHarness atBottom messages={[msg]} />);
    expect(approveOf()).toBeDisabled();
    fireEvent.click(approveOf());
    expect(approveSpy).not.toHaveBeenCalled();
    passDockCooldown();
    fireEvent.click(approveOf());
    expect(approveSpy).toHaveBeenCalledTimes(1);
  });

  it("mirrors the inline action labels and offers exactly one dismiss control", () => {
    vi.useFakeTimers();
    const scopeKey = makeApprovalUxScopeKey(TENANT_ID, ROOM_ID);
    const msg = makeApprovalMessage("msg-1", makeApprovalCard());
    const { container } = render(<HookHarness atBottom messages={[msg]} />);
    act(() => {
      registerMockInlineCard(scopeKey);
    });

    expect(
      container.querySelector('[data-docked-approval-approve="true"]'),
    ).toHaveTextContent("Allow once");
    expect(
      container.querySelector('[data-docked-approval-deny="true"]'),
    ).toHaveTextContent("Don't allow");
    expect(
      container.querySelectorAll('[data-docked-approval-dismiss="true"]'),
    ).toHaveLength(1);
    expect(
      container.querySelector('[data-docked-approval-skip="true"]'),
    ).toBeNull();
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
    // The collapsed inline payload must be reviewed inline: the dock's
    // summary never unlocks expand-before-approve.
    expect(approveBtn).toHaveTextContent("Review in thread");
    fireEvent.click(
      container.querySelector(
        '[data-docked-approval-details-toggle="true"]',
      ) as HTMLButtonElement,
    );
    expect(approveBtn).toHaveTextContent("Review in thread");

    fireEvent.click(screen.getByTestId("approval-expand-to-review-btn"));
    // Expanding inline restores the inline labels behind the 500ms cooldown.
    expect(approveBtn).toHaveTextContent("Allow once");
    expect(approveBtn).toBeDisabled();
    await act(async () => {
      vi.advanceTimersByTime(APPROVAL_COOLDOWN_MS + 50);
    });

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

  it("resets detailsOpen cleanly across consecutive approvals via decisionKey and gates Enter hint on keyboardEligible", async () => {
    vi.useFakeTimers();
    stubPointerMedia(false);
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
    await flushLazyShortcuts();
    passDockCooldown();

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
    vi.useFakeTimers();
    stubPointerMedia(false);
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
    await flushLazyShortcuts();
    passDockCooldown();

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

class FakeIntersectionObserver {
  static instances: FakeIntersectionObserver[] = [];
  readonly targets = new Set<Element>();
  constructor(readonly callback: IntersectionObserverCallback) {
    FakeIntersectionObserver.instances.push(this);
  }
  observe(target: Element) {
    this.targets.add(target);
  }
  unobserve(target: Element) {
    this.targets.delete(target);
  }
  disconnect() {
    this.targets.clear();
  }
  takeRecords() {
    return [];
  }
  static report(ratio: number) {
    for (const observer of FakeIntersectionObserver.instances) {
      const entries = [...observer.targets].map(
        (target) =>
          ({
            intersectionRatio: ratio,
            intersectionRect: { height: ratio * 100 },
            isIntersecting: ratio > 0,
            rootBounds: { height: 800 },
            target,
          }) as unknown as IntersectionObserverEntry,
      );
      if (entries.length) {
        observer.callback(entries, observer as unknown as IntersectionObserver);
      }
    }
  }
}

describe("DockedApprovalCard inline visibility, shortcut gating & room scope", () => {
  afterEach(() => {
    FakeIntersectionObserver.instances = [];
    vi.unstubAllGlobals();
  });

  it("renders no docked Approve while the inline card is visible and docks it once scrolled away", async () => {
    vi.stubGlobal("IntersectionObserver", FakeIntersectionObserver);
    const card = makeApprovalCard({
      runtime_permission: {
        input: '{"command":"pnpm test"}',
        kind: "code",
        rationale: "Short safe test run.",
        title: "Run tests",
        tool: "Bash",
      },
    });
    const msg = makeApprovalMessage("msg-visible-1", card);
    const { container } = render(
      <ApprovalKeyboardHost roomId={ROOM_ID} tenantId={TENANT_ID}>
        <RoomMessageCard
          card={card}
          currentActorId={HUMAN.id}
          messageId={msg.id}
          onDecision={vi.fn()}
          roomId={ROOM_ID}
          roomMemberDecisionAllowed
          tenantId={TENANT_ID}
        />
        <HookHarness atBottom messages={[msg]} />
      </ApprovalKeyboardHost>,
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(FakeIntersectionObserver.instances.length).toBeGreaterThan(0);

    // Inline card 80% visible: only the inline Allow once / Don't allow remain.
    act(() => FakeIntersectionObserver.report(0.8));
    expect(
      container.querySelector('[data-docked-approval-approve="true"]'),
    ).toBeNull();
    expect(screen.getAllByRole("button", { name: "Allow once" })).toHaveLength(
      1,
    );

    // Scrolled away: the dock appears with the inline card's labels.
    act(() => FakeIntersectionObserver.report(0));
    const docked = container.querySelector(
      '[data-docked-approval-approve="true"]',
    );
    expect(docked).not.toBeNull();
    expect(
      container.querySelector('[data-docked-approval-deny="true"]'),
    ).toHaveTextContent("Don't allow");

    // Scrolled back: the dock hides again.
    act(() => FakeIntersectionObserver.report(0.6));
    expect(
      container.querySelector('[data-docked-approval-approve="true"]'),
    ).toBeNull();
  });

  it("hides the shortcut bar without keyboard eligibility or on touch pointers and shows it on fine pointers", () => {
    vi.useFakeTimers();
    stubPointerMedia(false);
    const scopeKey = makeApprovalUxScopeKey(TENANT_ID, ROOM_ID);
    const msg = makeApprovalMessage("msg-1", makeApprovalCard());
    act(() => {
      registerMockInlineCard(scopeKey);
    });
    const ineligible = render(
      <DockedApprovalCard
        card={msg.card as DecisionMessageCard}
        keyboardEligible={false}
        onDismiss={vi.fn()}
        registeredCard={null}
        scopeKey={scopeKey}
      />,
    );
    expect(
      ineligible.container.querySelector(
        '[data-docked-approval-shortcuts="true"]',
      ),
    ).toBeNull();
    ineligible.unmount();

    const fine = render(
      <DockedApprovalCard
        card={msg.card as DecisionMessageCard}
        keyboardEligible
        onDismiss={vi.fn()}
        registeredCard={null}
        scopeKey={scopeKey}
      />,
    );
    expect(
      fine.container.querySelector('[data-docked-approval-shortcuts="true"]'),
    ).not.toBeNull();
    fine.unmount();

    stubPointerMedia(true);
    const touch = render(
      <DockedApprovalCard
        card={msg.card as DecisionMessageCard}
        keyboardEligible
        onDismiss={vi.fn()}
        registeredCard={null}
        scopeKey={scopeKey}
      />,
    );
    expect(
      touch.container.querySelector('[data-docked-approval-shortcuts="true"]'),
    ).toBeNull();
  });

  it("forwards Enter from a docked card only to the keyboard host of the same room", async () => {
    const scopeA = makeApprovalUxScopeKey(TENANT_ID, "room-a");
    const scopeB = makeApprovalUxScopeKey(TENANT_ID, "room-b");
    const approveA = vi.fn();
    const approveB = vi.fn();
    const clean = {
      disabled: false,
      hasAttachments: false,
      hasQuoteOrReference: false,
      isEmpty: true,
      pickerOpen: false,
      submitting: false,
      textareaElement: null,
      voiceModeActive: false,
    };
    render(
      <>
        <ApprovalKeyboardHost roomId="room-a" tenantId={TENANT_ID}>
          <div />
        </ApprovalKeyboardHost>
        <ApprovalKeyboardHost roomId="room-b" tenantId={TENANT_ID}>
          <section
            data-approval-scope-key={scopeB}
            data-docked-approval-card="true"
            data-testid="dock-b"
            tabIndex={-1}
          />
        </ApprovalKeyboardHost>
      </>,
    );
    act(() => {
      setRoomComposerApprovalState(scopeA, clean);
      setRoomComposerApprovalState(scopeB, clean);
      registerMockInlineCard(scopeA, { approveSpy: approveA });
      registerMockInlineCard(scopeB, { approveSpy: approveB });
    });
    await flushLazyShortcuts();

    const dockB = screen.getByTestId("dock-b");
    dockB.focus();
    fireEvent.keyDown(dockB, { key: "Enter" });
    expect(approveB).toHaveBeenCalledTimes(1);
    expect(approveA).not.toHaveBeenCalled();
  });

  it("arbitrates DockedApprovalSlot inside ComposerEaveHost with zero double-stacking, +N more count, and fresh cooldown after Tier-1 safety clears", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("IntersectionObserver", FakeIntersectionObserver);
    stubPointerMedia(false);

    const card = makeApprovalCard({
      runtime_permission: {
        input: '{"command":"pnpm test"}',
        kind: "code",
        rationale: "Short safe test run.",
        title: "Run tests",
        tool: "Bash",
      },
    });
    const msg = makeApprovalMessage("msg-arbiter-1", card);
    const queuedItem: TeamHubRoomQueuedMessage = {
      author: HUMAN,
      can_steer: true,
      created_at: "2026-12-20T10:01:00Z",
      message_id: "queued-1",
      raw_message: "Follow-up task once tests finish",
      room_id: ROOM_ID,
      run_ids: [],
      target_agents: [AGENT],
    };

    function ArbiterHarness({
      hasOutboxReview = false,
      hasQueued = true,
    }: {
      readonly hasOutboxReview?: boolean;
      readonly hasQueued?: boolean;
    }) {
      const scopeKey = `${TENANT_ID}:${ROOM_ID}`;
      const availability = useDockedApprovalEaveAvailability(scopeKey);
      const dockedActive = Boolean(availability.reported?.active);
      const arbitration = arbitrateRoomComposerEave({
        activeGoalError: null,
        agentDirectoryErrorUpdatedAt: 0,
        canComposeInRoom: true,
        computerNoticeActive: false,
        computerNoticeKey: "",
        cycleOffset: 0,
        deferredDraftBody: "",
        dismissedTokens: new Set(),
        dockedApprovalActive: dockedActive,
        dockedApprovalDecisionKey: dockedActive
          ? availability.reported?.decisionKey
          : null,
        hasActiveGoal: false,
        hasAirlockDecision: false,
        hasHighRiskSendGuard: false,
        hasLocalQueueItems: false,
        hasMeetingRoutine: false,
        hasModelRecovery: false,
        hasModelSetup: false,
        hasQueuedMessages: hasQueued,
        highRiskSendMessage: null,
        highRiskSendNoticeActive: false,
        manualContinueActive: false,
        pendingOutboxReviewClientId: hasOutboxReview
          ? "outbox-client-1"
          : undefined,
        privacyChannelKind: "local",
        privacyHoldActive: false,
        queuedActionError: null,
        queuedMessageIds: hasQueued ? [queuedItem.message_id] : [],
        quoteExpiredActive: false,
        recoveredEditActive: false,
        runtimeSlashNotice: null,
        savedRoutineId: null,
        shareableDocumentsErrorUpdatedAt: 0,
        showAgentDirectoryError: false,
        showLiveAirlockBar: false,
        showShareableDocumentsError: false,
      });

      const slotActions = {
        actorDisplayNames: { [AGENT.id]: AGENT.display_name },
        workspaceAgentIds: new Set([AGENT.id]),
      } as never;
      const slotData = { roomId: ROOM_ID, tenantId: TENANT_ID } as never;
      const slotState = {
        currentActorId: HUMAN.id,
        orderedMessages: [msg],
        timeline: { awayFromLatest: false, timelineElement: null },
      } as never;

      return (
        <ApprovalKeyboardHost roomId={ROOM_ID} tenantId={TENANT_ID}>
          <RoomMessageCard
            card={card}
            currentActorId={HUMAN.id}
            messageId={msg.id}
            onDecision={vi.fn()}
            roomId={ROOM_ID}
            roomMemberDecisionAllowed
            tenantId={TENANT_ID}
          />
          <ComposerEaveHost
            accountId="acc-1"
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
            actorDisplayNames={{
              [AGENT.id]: AGENT.display_name,
              [HUMAN.id]: HUMAN.display_name,
            }}
            agentDirectoryError={{
              dismissed: false,
              errorKey: 0,
              isError: false,
              onDismiss: vi.fn(),
              onRetry: vi.fn(),
            }}
            airlockOverview={undefined}
            busy={false}
            canCycleEave={arbitration.canCycle}
            client={{} as never}
            computerNotice={null}
            currentActorId={HUMAN.id}
            deferredDraftBody=""
            directAgentPeer={AGENT}
            hasCorrectionRule={false}
            highRiskSendNotice={null}
            isDirectRoom
            isRoomOwner
            liveDraftBody=""
            localQueueScopeKey={scopeKey}
            manualContinueNotice={null}
            meetingRoutine={{
              busy: false,
              enabled: false,
              onDismiss: vi.fn(),
              onEditingChange: vi.fn(),
              onSavedIdChange: vi.fn(),
              roomName: "Nova",
              suggest: false,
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
            orderedMessages={[msg]}
            outboxReviewNode={
              <div data-testid="mock-outbox-review">
                Review recipient change
              </div>
            }
            pendingAirlockDecisions={[]}
            pendingHighRiskSend={null}
            privacyBannerNode={null}
            privacyChannel={{ kind: "local" } as never}
            privacyHeld={false}
            queuedCount={arbitration.queuedCount}
            queuedMessages={{
              actionError: null,
              cancelMessage: vi.fn(),
              dismissError: vi.fn(),
              pendingActionByMessageId: {},
              steerMessage: vi.fn(),
              visibleItems: hasQueued ? [queuedItem] : [],
            }}
            recoveredEditBanner={null}
            renderDockedApproval={(controls) => (
              <DockedApprovalSlot
                actions={slotActions}
                data={slotData}
                eaveControls={controls}
                onAvailabilityChange={availability.onAvailabilityChange}
                state={slotState}
                visible={arbitration.activeEave?.kind === "docked_approval"}
              />
            )}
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
            suggestionBusy
            tenantId={TENANT_ID}
          />
        </ApprovalKeyboardHost>
      );
    }

    const { container, rerender } = render(<ArbiterHarness />);
    await flushLazyShortcuts();

    // 1. Inline card visible: queued_messages owns the single slot, no dock, no empty strip.
    act(() => FakeIntersectionObserver.report(0.8));
    expect(screen.getAllByTestId("composer-eave-strip")).toHaveLength(1);
    expect(screen.getByTestId("composer-eave-strip")).toHaveAttribute(
      "data-composer-eave-kind",
      "queued_messages",
    );
    expect(
      container.querySelector('[data-docked-approval-card="true"]'),
    ).toBeNull();

    // 2. Inline card scrolled away: docked_approval wins the single slot with +1 more and zero stacking.
    act(() => FakeIntersectionObserver.report(0));
    expect(screen.getAllByTestId("composer-eave-strip")).toHaveLength(1);
    const activeStrip = screen.getByTestId("composer-eave-strip");
    expect(activeStrip).toHaveAttribute(
      "data-composer-eave-kind",
      "docked_approval",
    );
    expect(activeStrip).toHaveAttribute("data-composer-eave-queued-count", "1");
    expect(
      container.querySelector('[data-docked-approval-card="true"]'),
    ).not.toBeNull();
    expect(
      screen.getByTestId("composer-eave-queued-indicator"),
    ).toHaveTextContent("+1 more");
    expect(screen.queryByText("Follow-up task once tests finish")).toBeNull();

    // 3. Higher Tier-1 safety gate (outbox_review) preempts dock and counts both waiting eaves (+2 more).
    rerender(<ArbiterHarness hasOutboxReview />);
    expect(screen.getAllByTestId("composer-eave-strip")).toHaveLength(1);
    expect(screen.getByTestId("composer-eave-strip")).toHaveAttribute(
      "data-composer-eave-kind",
      "outbox_review",
    );
    expect(screen.getByTestId("mock-outbox-review")).toBeInTheDocument();
    expect(
      screen.getByTestId("composer-eave-queued-indicator"),
    ).toHaveTextContent("+2 more");
    expect(
      container.querySelector('[data-docked-approval-card="true"]'),
    ).toBeNull();

    // 4. Outbox review clears: dock resurfaces with a fresh 500ms cooldown.
    rerender(<ArbiterHarness hasOutboxReview={false} />);
    expect(screen.getAllByTestId("composer-eave-strip")).toHaveLength(1);
    expect(screen.getByTestId("composer-eave-strip")).toHaveAttribute(
      "data-composer-eave-kind",
      "docked_approval",
    );
    // Expand inline so Approve button is gated only on the dock's fresh 500ms cooldown.
    fireEvent.click(screen.getByTestId("approval-expand-to-review-btn"));
    const dockedApprove = container.querySelector(
      '[data-docked-approval-approve="true"]',
    ) as HTMLButtonElement;
    expect(dockedApprove).toBeDisabled();
    act(() => {
      vi.advanceTimersByTime(APPROVAL_COOLDOWN_MS + 50);
    });
    expect(dockedApprove).toBeEnabled();

    // 5. Dismissing dock immediately restores queued_messages in the single slot.
    fireEvent.click(
      container.querySelector(
        '[data-docked-approval-dismiss="true"]',
      ) as HTMLButtonElement,
    );
    expect(screen.getAllByTestId("composer-eave-strip")).toHaveLength(1);
    expect(screen.getByTestId("composer-eave-strip")).toHaveAttribute(
      "data-composer-eave-kind",
      "queued_messages",
    );
    expect(
      container.querySelector('[data-docked-approval-card="true"]'),
    ).toBeNull();
  });

  it("renders a read-only +N more count paired with dismiss when ComposerEaveStrip sits directly above a blocking item (canCycle=false)", () => {
    const onCycle = vi.fn();
    const onDefer = vi.fn();
    render(
      <ComposerEaveStrip
        activeEave={{
          deferrable: true,
          kind: "live_airlock_bar",
          tier: "privacy_airlock",
          token: "live_airlock_bar:live-1",
        }}
        canCycle={false}
        onCycleNext={onCycle}
        onDeferCurrent={onDefer}
        queuedCount={1}
      >
        <span>Privacy masking available</span>
      </ComposerEaveStrip>,
    );

    expect(screen.queryByTestId("composer-eave-next")).toBeNull();
    expect(
      screen.getByTestId("composer-eave-queued-indicator"),
    ).toHaveTextContent("+1 more");
    const dismissBtn = screen.getByTestId("composer-eave-defer");
    expect(dismissBtn).toHaveAttribute("data-voice-close", "");
    fireEvent.click(dismissBtn);
    expect(onDefer).toHaveBeenCalledTimes(1);
    expect(onCycle).not.toHaveBeenCalled();
  });

  it("keeps live_airlock_bar non-cyclable above docked_approval + queued_messages and reveals docked_approval with a fresh 500ms cooldown on defer", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("IntersectionObserver", FakeIntersectionObserver);
    stubPointerMedia(false);

    const card = makeApprovalCard({
      runtime_permission: {
        input: '{"command":"pnpm test"}',
        kind: "code",
        rationale: "Short safe test run.",
        title: "Run tests",
        tool: "Bash",
      },
    });
    const msg = makeApprovalMessage("msg-live-airlock-1", card);
    const queuedItem: TeamHubRoomQueuedMessage = {
      author: HUMAN,
      can_steer: true,
      created_at: "2026-12-20T10:02:00Z",
      message_id: "queued-live-airlock-1",
      raw_message: "Queued follow-up after approval",
      room_id: ROOM_ID,
      run_ids: [],
      target_agents: [AGENT],
    };
    const airlockOverview = {
      policy: { mode: "standard" },
    } as PrivacyRouterOverview;
    const draftBody = "Email alex@example.com with the deployment details";

    function LiveAirlockHarness() {
      const scopeKey = `${TENANT_ID}:${ROOM_ID}`;
      const availability = useDockedApprovalEaveAvailability(scopeKey);
      const eaveControls = useComposerEaveControls(scopeKey);
      const dockedActive = Boolean(availability.reported?.active);
      const arbitration = arbitrateRoomComposerEave({
        activeGoalError: null,
        agentDirectoryErrorUpdatedAt: 0,
        airlockPolicyMode: "standard",
        canComposeInRoom: true,
        computerNoticeActive: false,
        computerNoticeKey: "",
        cycleOffset: eaveControls.cycleOffset,
        deferredDraftBody: draftBody,
        dismissedTokens: eaveControls.dismissedTokens,
        dockedApprovalActive: dockedActive,
        dockedApprovalDecisionKey: dockedActive
          ? availability.reported?.decisionKey
          : null,
        hasActiveGoal: false,
        hasAirlockDecision: false,
        hasHighRiskSendGuard: false,
        hasLocalQueueItems: false,
        hasMeetingRoutine: false,
        hasModelRecovery: false,
        hasModelSetup: false,
        hasQueuedMessages: true,
        highRiskSendMessage: null,
        highRiskSendNoticeActive: false,
        manualContinueActive: false,
        privacyChannelKind: "protected",
        privacyHoldActive: false,
        queuedActionError: null,
        queuedMessageIds: [queuedItem.message_id],
        quoteExpiredActive: false,
        recoveredEditActive: false,
        runtimeSlashNotice: null,
        savedRoutineId: null,
        shareableDocumentsErrorUpdatedAt: 0,
        showAgentDirectoryError: false,
        showLiveAirlockBar: true,
        showShareableDocumentsError: false,
      });

      const slotActions = {
        actorDisplayNames: { [AGENT.id]: AGENT.display_name },
        workspaceAgentIds: new Set([AGENT.id]),
      } as never;
      const slotData = { roomId: ROOM_ID, tenantId: TENANT_ID } as never;
      const slotState = {
        currentActorId: HUMAN.id,
        orderedMessages: [msg],
        timeline: { awayFromLatest: false, timelineElement: null },
      } as never;

      return (
        <ApprovalKeyboardHost roomId={ROOM_ID} tenantId={TENANT_ID}>
          <RoomMessageCard
            card={card}
            currentActorId={HUMAN.id}
            messageId={msg.id}
            onDecision={vi.fn()}
            roomId={ROOM_ID}
            roomMemberDecisionAllowed
            tenantId={TENANT_ID}
          />
          <ComposerEaveHost
            accountId="acc-1"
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
            actorDisplayNames={{
              [AGENT.id]: AGENT.display_name,
              [HUMAN.id]: HUMAN.display_name,
            }}
            agentDirectoryError={{
              dismissed: false,
              errorKey: 0,
              isError: false,
              onDismiss: vi.fn(),
              onRetry: vi.fn(),
            }}
            airlockOverview={airlockOverview}
            busy={false}
            canCycleEave={arbitration.canCycle}
            client={{} as never}
            computerNotice={null}
            currentActorId={HUMAN.id}
            deferredDraftBody={draftBody}
            directAgentPeer={AGENT}
            hasCorrectionRule={false}
            highRiskSendNotice={null}
            isDirectRoom
            isRoomOwner
            liveDraftBody={draftBody}
            localQueueScopeKey={scopeKey}
            manualContinueNotice={null}
            meetingRoutine={{
              busy: false,
              enabled: false,
              onDismiss: vi.fn(),
              onEditingChange: vi.fn(),
              onSavedIdChange: vi.fn(),
              roomName: "Nova",
              suggest: false,
            }}
            modelRecoveryHasPrivacyReview={false}
            modelRecoveryNode={null}
            onAutoResumeAfterDecision={vi.fn(async () => ({ resumed: false }))}
            onConfirmHighRiskSend={vi.fn()}
            onCycleNextEave={eaveControls.cycleNext}
            onDeferCurrentEave={eaveControls.deferCurrent}
            onDismissManualContinue={vi.fn()}
            onDismissQuoteExpired={vi.fn()}
            onDismissShareableDocumentsError={vi.fn()}
            onEditHighRiskDraft={vi.fn()}
            onManualContinueRequired={vi.fn()}
            onNavigateToRoom={vi.fn()}
            onReplaceDraftBody={vi.fn()}
            onRetryShareableDocuments={vi.fn()}
            orderedMessages={[msg]}
            outboxReviewNode={null}
            pendingAirlockDecisions={[]}
            pendingHighRiskSend={null}
            privacyBannerNode={null}
            privacyChannel={{ kind: "protected", via: "byok" }}
            privacyHeld={false}
            queuedCount={arbitration.queuedCount}
            queuedMessages={{
              actionError: null,
              cancelMessage: vi.fn(),
              dismissError: vi.fn(),
              pendingActionByMessageId: {},
              steerMessage: vi.fn(),
              visibleItems: [queuedItem],
            }}
            recoveredEditBanner={null}
            renderDockedApproval={(controls) => (
              <DockedApprovalSlot
                actions={slotActions}
                data={slotData}
                eaveControls={controls}
                onAvailabilityChange={availability.onAvailabilityChange}
                state={slotState}
                visible={arbitration.activeEave?.kind === "docked_approval"}
              />
            )}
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
            suggestionBusy
            tenantId={TENANT_ID}
          />
        </ApprovalKeyboardHost>
      );
    }

    const { container } = render(<LiveAirlockHarness />);
    await flushLazyShortcuts();

    // Scroll inline approval card offscreen so docked_approval queues behind live_airlock_bar.
    act(() => FakeIntersectionObserver.report(0));
    await flushLazyShortcuts();

    expect(screen.getAllByTestId("composer-eave-strip")).toHaveLength(1);
    const liveStrip = screen.getByTestId("composer-eave-strip");
    expect(liveStrip).toHaveAttribute(
      "data-composer-eave-kind",
      "live_airlock_bar",
    );
    expect(screen.queryByTestId("composer-eave-next")).toBeNull();
    expect(
      screen.getByTestId("composer-eave-queued-indicator"),
    ).toHaveTextContent("+2 more");
    expect(
      container.querySelector('[data-docked-approval-card="true"]'),
    ).toBeNull();

    // Advance past an initial cooldown window while live_airlock_bar is covering the slot.
    act(() => {
      vi.advanceTimersByTime(APPROVAL_COOLDOWN_MS + 100);
    });

    // Deferring live_airlock_bar reveals docked_approval with a fresh 500ms cooldown.
    const deferBtn = screen.getByTestId("composer-eave-defer");
    expect(deferBtn).toHaveAttribute("data-voice-close", "");
    fireEvent.click(deferBtn);

    expect(screen.getAllByTestId("composer-eave-strip")).toHaveLength(1);
    expect(screen.getByTestId("composer-eave-strip")).toHaveAttribute(
      "data-composer-eave-kind",
      "docked_approval",
    );
    expect(
      screen.getByTestId("composer-eave-queued-indicator"),
    ).toHaveTextContent("+1 more");
    fireEvent.click(screen.getByTestId("approval-expand-to-review-btn"));
    const dockedApprove = container.querySelector(
      '[data-docked-approval-approve="true"]',
    ) as HTMLButtonElement;
    expect(dockedApprove).toBeDisabled();
    act(() => {
      vi.advanceTimersByTime(APPROVAL_COOLDOWN_MS - 1);
    });
    expect(dockedApprove).toBeDisabled();
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(dockedApprove).toBeEnabled();
  });
});
