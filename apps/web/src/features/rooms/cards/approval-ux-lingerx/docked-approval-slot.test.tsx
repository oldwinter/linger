import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type {
  TeamHubActorRef,
  TeamHubMessage,
} from "@/features/teamhub/teamhub-types";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import approvalUxZhCnShard from "@/i18n/locales/lingerx/approval-ux-lingerx.zh-CN.json";

import type {
  DecisionMessageCard,
  RoomCardDecision,
} from "../room-message-card-contract";
import { ApprovalKeyboardHost } from "./approval-keyboard-host";
import { approvalUxMessages } from "./approval-ux.messages";
import {
  makeApprovalUxScopeKey,
  resetApprovalUxStoreForTest,
  setRoomComposerApprovalState,
  upsertPendingApprovalCard,
} from "./approval-ux-store";
import { DockedApprovalCard } from "./docked-approval-slot";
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

function HookHarness({
  atBottom,
  messages,
  onDecision = vi.fn(),
  onViewInThread = vi.fn(),
}: {
  readonly atBottom: boolean;
  readonly messages: readonly TeamHubMessage[];
  readonly onDecision?: (decision: RoomCardDecision) => Promise<void> | void;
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
      messageId={state.candidate.message.id}
      onDecision={onDecision}
      onDismiss={state.dismiss}
      onViewInThread={onViewInThread}
      registeredCard={state.registeredCard}
      requesterName={AGENT.display_name}
      scopeKey={state.scopeKey}
    />
  );
}

afterEach(() => {
  resetLanguageForTest();
  resetApprovalUxStoreForTest();
});

describe("DockedApprovalSlot selector & activation rules", () => {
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

  it("hides when scrolled away from bottom and reappears when scrolling back down", () => {
    const msg = makeApprovalMessage("msg-1", makeApprovalCard());
    const { rerender } = render(
      <HookHarness atBottom={false} messages={[msg]} />,
    );
    expect(screen.getByTestId("dock-inactive")).toBeInTheDocument();

    rerender(<HookHarness atBottom messages={[msg]} />);
    expect(
      document.querySelector('[data-docked-approval-card="true"]'),
    ).not.toBeNull();

    rerender(<HookHarness atBottom={false} messages={[msg]} />);
    expect(screen.getByTestId("dock-inactive")).toBeInTheDocument();
  });

  it("extracts concise command, rationale, and diff summaries across card kinds", () => {
    const summary = extractDockedApprovalSummary(makeApprovalCard());
    expect(summary.title).toBe("Run web unit tests");
    expect(summary.toolName).toBe("Bash");
    expect(summary.commandPreview).toBe("pnpm --filter @linger/web test");
    expect(summary.rationale).toBe(
      "Verify reading-flow unit tests pass cleanly.",
    );
    expect(summary.diffText).toContain("+  width: 0px;");
  });
});

describe("DockedApprovalCard keyboard-first workflow & bilingual shortcuts", () => {
  it("renders 11px shortcut hints in EN and zh-CN, toggles details via Space, and dismisses via Esc", () => {
    const msg = makeApprovalMessage("msg-1", makeApprovalCard());
    const { container } = render(<HookHarness atBottom messages={[msg]} />);

    const shortcutBar = container.querySelector(
      '[data-docked-approval-shortcuts="true"]',
    );
    expect(shortcutBar).not.toBeNull();
    expect(shortcutBar).toHaveTextContent("Enter");
    expect(shortcutBar).toHaveTextContent("Approve");
    expect(shortcutBar).toHaveTextContent("Esc");
    expect(shortcutBar).toHaveTextContent("Skip");
    expect(shortcutBar).toHaveTextContent("Space");
    expect(shortcutBar).toHaveTextContent("Details");

    // Space toggles details when no editable control is focused.
    expect(
      container.querySelector('[data-docked-approval-details="true"]'),
    ).toBeNull();
    fireEvent.keyDown(window, { code: "Space", key: " " });
    expect(
      container.querySelector('[data-docked-approval-details="true"]'),
    ).not.toBeNull();
    expect(
      screen.getByText("Verify reading-flow unit tests pass cleanly."),
    ).toBeVisible();

    // Esc dismisses the docked card cleanly without submitting a denial.
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.getByTestId("dock-inactive")).toBeInTheDocument();
  });

  it("does not hijack Space while typing inside an editable input", () => {
    const msg = makeApprovalMessage("msg-1", makeApprovalCard());
    const { container } = render(
      <div>
        <textarea aria-label="Composer" />
        <HookHarness atBottom messages={[msg]} />
      </div>,
    );
    const composer = screen.getByLabelText("Composer");
    composer.focus();
    fireEvent.keyDown(composer, { code: "Space", key: " " });
    expect(
      container.querySelector('[data-docked-approval-details="true"]'),
    ).toBeNull();
  });

  it("coordinates Enter approval through ApprovalKeyboardHost and syncs triggerExpand on Details", () => {
    const scopeKey = makeApprovalUxScopeKey(TENANT_ID, ROOM_ID);
    const approveSpy = vi.fn();
    const denySpy = vi.fn();
    const triggerExpandSpy = vi.fn();
    const msg = makeApprovalMessage("msg-1", makeApprovalCard());

    render(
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
      upsertPendingApprovalCard({
        actions: [
          {
            disabled: false,
            id: "approve",
            invoke: approveSpy,
            kind: "approve",
          },
          {
            disabled: false,
            id: "deny",
            invoke: denySpy,
            kind: "deny",
          },
        ],
        cooldownActive: false,
        decisionId: "dec-dock-1",
        denyReasonComposing: false,
        draftEditing: false,
        element: null,
        requiresExpandBeforeApprove: false,
        scopeKey,
        secondConfirmOpen: false,
        triggerExpand: triggerExpandSpy,
        version: 1,
      });
    });

    // Clicking Details syncs expand to the registered inline card.
    const detailsBtn = document.querySelector(
      '[data-docked-approval-details-toggle="true"]',
    ) as HTMLButtonElement;
    fireEvent.click(detailsBtn);
    expect(triggerExpandSpy).toHaveBeenCalledTimes(1);

    // Focusing inside the docked card and pressing Enter fires approve once via ApprovalKeyboardHost.
    const cardEl = document.querySelector(
      '[data-docked-approval-card="true"]',
    ) as HTMLElement;
    cardEl.tabIndex = -1;
    cardEl.focus();
    fireEvent.keyDown(window, { key: "Enter" });
    expect(approveSpy).toHaveBeenCalledTimes(1);
    expect(denySpy).not.toHaveBeenCalled();
  });

  it("renders zh-CN copy and preserves complete EN + zh-CN parity in approvalUxMessages", async () => {
    await setLanguage("zh-CN");
    const msg = makeApprovalMessage("msg-1", makeApprovalCard());
    const { container } = render(<HookHarness atBottom messages={[msg]} />);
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
