import { StrictMode, useState } from "react";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { setLanguage } from "@/i18n/language";
import approvalUxZhCnShard from "@/i18n/locales/lingerx/approval-ux-lingerx.zh-CN.json";
import { useTranslation } from "@/i18n/use-translation";

import { MessageComposer } from "../../chat/message-composer";
import { RoomMessageCard } from "../room-message-card";
import type { DecisionMessageCard } from "../room-message-card-contract";
import { ApprovalKeyboardHost } from "./approval-keyboard-host";
import {
  APPROVAL_COOLDOWN_MS,
  getActiveApprovalCard,
  makeApprovalUxScopeKey,
  resetApprovalUxStoreForTest,
} from "./approval-ux-store";
import {
  countTextLines,
  detectApprovalPayloadTruncation,
  hasEllipsisTruncation,
} from "./payload-truncation";

beforeAll(async () => {
  await Promise.all([
    import("../decision-card"),
    import("../decision-agent-change-view"),
    import("../decision-room-creation-view"),
    import("../decision-runtime-permission-view"),
    import("../decision-connector-write-view"),
    import("../decision-cli-action-view"),
    import("./approval-keyboard-shortcuts"),
  ]);
});

const sponsor = {
  display_name: "Alex Rivera",
  id: "actor_alex",
  kind: "human" as const,
};

const agent = {
  display_name: "Nova",
  id: "actor_nova",
  kind: "agent" as const,
};

function futureIso(ms = 3_600_000): string {
  return new Date(Date.now() + ms).toISOString();
}

function makeShortCommandCard(
  overrides: Partial<DecisionMessageCard> = {},
): DecisionMessageCard {
  return {
    card_type: "personal_notice",
    decision_id: "dec_short_cmd",
    decision_owner: sponsor,
    expires_at: futureIso(),
    intent: "decision_requested",
    kind: "runtime_permission",
    requester: agent,
    runtime_permission: {
      input: '{"command":"pnpm test"}',
      kind: "code",
      rationale: "Run the unit tests.",
      title: "Run unit tests",
      tool: "Bash",
    },
    status: "pending",
    title: "Run unit tests",
    version: 1,
    ...overrides,
  };
}

function makeTruncatedCommandCard(
  overrides: Partial<DecisionMessageCard> = {},
): DecisionMessageCard {
  const longCmd =
    "rsync -avz --delete --exclude=.git ./build/artifacts/ release@prod-01.internal:/srv/app/current && systemctl restart app.service";
  return {
    card_type: "personal_notice",
    decision_id: "dec_long_cmd",
    decision_owner: sponsor,
    expires_at: futureIso(),
    intent: "decision_requested",
    kind: "runtime_permission",
    requester: agent,
    runtime_permission: {
      input: JSON.stringify({ command: longCmd }),
      kind: "code",
      rationale: "Sync production artifacts.",
      title: "Deploy release bundle",
      tool: "Bash",
    },
    status: "pending",
    title: "Deploy release bundle",
    version: 1,
    ...overrides,
  };
}

function makeTruncatedDiffCard(
  overrides: Partial<DecisionMessageCard> = {},
): DecisionMessageCard {
  return {
    card_type: "personal_notice",
    decision_id: "dec_diff_1",
    decision_owner: sponsor,
    expires_at: futureIso(),
    intent: "decision_requested",
    kind: "runtime_permission",
    requester: agent,
    runtime_permission: {
      input: '{"patch":"..."}',
      kind: "code",
      patch: [
        "*** Update File: deploy/prod/values.yaml",
        "@@ -1,6 +1,6 @@",
        "-  replicas: 2",
        "+  replicas: 6",
        "-  image: app:1.0.0",
        "+  image: app:1.1.0",
        "-  timeout: 30s",
        "+  timeout: 10s",
      ].join("\n"),
      rationale: "Update production deployment settings.",
      title: "Update deploy/prod/values.yaml",
      tool: "apply_patch",
    },
    status: "pending",
    title: "Update deploy/prod/values.yaml",
    version: 1,
    ...overrides,
  };
}

function makeShortEmailCard(
  overrides: Partial<DecisionMessageCard> = {},
): DecisionMessageCard {
  return {
    card_type: "personal_notice",
    connector_write: {
      account: "alex@example.com",
      app: "gmail",
      input: '{"recipient_email":"sam@example.com","subject":"Quick note"}',
      kind: "message",
      message: {
        body: "Hi Sam, looks good to ship.",
        format: "text",
        subject: "Quick note",
        to: ["sam@example.com"],
      },
      title: "Send an email to sam@example.com",
      tool: "GMAIL_SEND_EMAIL",
    },
    decision_id: "dec_short_email",
    decision_owner: sponsor,
    expires_at: futureIso(),
    intent: "decision_requested",
    kind: "connector_write",
    requester: agent,
    status: "pending",
    title: "Send an email to sam@example.com",
    version: 1,
    ...overrides,
  };
}

function makeLongOutboundDraftCard(
  overrides: Partial<DecisionMessageCard> = {},
): DecisionMessageCard {
  return {
    card_type: "personal_notice",
    connector_write: {
      account: "alex@example.com",
      app: "gmail",
      editable_body: true,
      input: '{"recipient_email":"sam@example.com","subject":"Release update"}',
      kind: "message",
      message: {
        body: [
          "Hi Sam,",
          "Line 2: migration finished across cluster east-1.",
          "Line 3: rollback snapshots verified.",
          "Line 4: final sign-off required before flipping traffic.",
          "Line 5: let us know if anything should hold.",
        ].join("\n"),
        format: "text",
        subject: "Release update",
        to: ["sam@example.com"],
      },
      title: "Send an email to sam@example.com",
      tool: "GMAIL_SEND_EMAIL",
    },
    decision_id: "dec_long_draft",
    decision_owner: sponsor,
    expires_at: futureIso(),
    intent: "decision_requested",
    kind: "connector_write",
    payload_digest:
      "sha256:9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08",
    requester: agent,
    status: "pending",
    title: "Send an email to sam@example.com",
    trigger_source: "foreground",
    version: 1,
    ...overrides,
  };
}

function makeCliActionCard(
  overrides: Partial<DecisionMessageCard> = {},
): DecisionMessageCard {
  return {
    card_type: "personal_notice",
    cli_action_confirmation: {
      action_code: "privacy.mode.downgrade",
      action_digest: "a".repeat(64),
      agent_rationale: "Need to inspect logs quickly.",
      can_remember: false,
      command_preview: "teamhub privacy policy set off",
      domain: "privacy",
      frozen_diff: [
        { after: "off", before: "strict", field: "mode" },
        { after: "cloud_direct", before: "local_only", field: "route_tier" },
      ],
      risk_flags: ["security_downgrade"],
      risk_level: "high",
      target_summary: "Applies to cloud requests in this workspace.",
    },
    decision_id: "dec_cli_tier_c",
    decision_owner: sponsor,
    expires_at: futureIso(10 * 60_000),
    intent: "decision_requested",
    kind: "cli_action_confirmation",
    requester: agent,
    status: "pending",
    title: "Lower privacy shield",
    version: 1,
    ...overrides,
  } as unknown as DecisionMessageCard;
}

function makeRememberCard(
  overrides: Partial<DecisionMessageCard> = {},
): DecisionMessageCard {
  return {
    card_type: "personal_notice",
    decision_id: "dec_remember_1",
    decision_owner: sponsor,
    expires_at: futureIso(),
    intent: "decision_requested",
    kind: "runtime_permission",
    requester: agent,
    runtime_permission: {
      autonomy: {
        action_category: "shell.workspace_command",
        can_remember: true,
        clean_approval_streak: 3,
        local_zero_egress: true,
        required_streak: 3,
        review_engine: "local_model",
        risk_tier: "medium",
        suggest_auto_allow: false,
      },
      computer_app: {
        app_name: "Finder",
        bundle_id: "com.apple.finder",
        can_remember: true,
        computer_id: "comp_1",
      },
      input: "{}",
      kind: "gui",
      rationale: "Inspect Downloads folder.",
      title: "Allow Finder",
      tool: "gui",
    },
    status: "pending",
    title: "Allow Finder",
    version: 1,
    ...overrides,
  };
}

async function flushTimers(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

async function flushLazyCard() {
  for (let i = 0; i < 4; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

afterEach(async () => {
  cleanup();
  resetApprovalUxStoreForTest();
  vi.restoreAllMocks();
  vi.useRealTimers();
  await setLanguage("en");
});

describe("payload-truncation pure detector", () => {
  it("detects ellipsis markers and line counts in a single pass", () => {
    expect(hasEllipsisTruncation("echo hello")).toBe(false);
    expect(hasEllipsisTruncation("echo hello...")).toBe(true);
    expect(hasEllipsisTruncation("echo hello\u2026")).toBe(true);
    expect(hasEllipsisTruncation("payload [...] more")).toBe(true);
    expect(countTextLines("")).toBe(0);
    expect(countTextLines("one")).toBe(1);
    expect(countTextLines("a\nb\nc\nd")).toBe(4);
  });

  it("allows short complete payloads without extra expand clicks", () => {
    expect(
      detectApprovalPayloadTruncation({
        card: makeShortCommandCard(),
        guardedSurface: false,
        isExpanded: false,
      }),
    ).toEqual({ isTruncatedOrCollapsed: false, reason: "none" });

    expect(
      detectApprovalPayloadTruncation({
        card: makeShortEmailCard(),
        guardedSurface: false,
        isExpanded: false,
      }),
    ).toEqual({ isTruncatedOrCollapsed: false, reason: "none" });
  });

  it("flags truncated commands, diffs, outbound bodies, and CLI command previews until expanded", () => {
    expect(
      detectApprovalPayloadTruncation({
        card: makeTruncatedCommandCard(),
        guardedSurface: false,
        isExpanded: false,
      }).isTruncatedOrCollapsed,
    ).toBe(true);

    expect(
      detectApprovalPayloadTruncation({
        card: makeTruncatedDiffCard(),
        guardedSurface: false,
        isExpanded: false,
      }).isTruncatedOrCollapsed,
    ).toBe(true);

    expect(
      detectApprovalPayloadTruncation({
        card: makeLongOutboundDraftCard(),
        guardedSurface: true,
        isExpanded: false,
      }).isTruncatedOrCollapsed,
    ).toBe(true);

    expect(
      detectApprovalPayloadTruncation({
        card: makeCliActionCard(),
        guardedSurface: true,
        isExpanded: false,
      }).isTruncatedOrCollapsed,
    ).toBe(true);

    expect(
      detectApprovalPayloadTruncation({
        card: makeTruncatedCommandCard(),
        guardedSurface: false,
        isExpanded: true,
      }),
    ).toEqual({ isTruncatedOrCollapsed: false, reason: "none" });
  });
});

describe("Pillar 1: 500ms mount & sequential anti-misclick cooldown (StrictMode)", () => {
  it("locks Approve for 500ms on mount, unlocks at 500ms, and never locks Reject", async () => {
    vi.useFakeTimers();
    const onDecision = vi.fn().mockResolvedValue(undefined);
    render(
      <StrictMode>
        <ApprovalKeyboardHost roomId="room_1" tenantId="tenant_1">
          <RoomMessageCard
            card={makeShortCommandCard()}
            currentActorId={sponsor.id}
            messageId="msg_1"
            onDecision={onDecision}
            roomId="room_1"
            tenantId="tenant_1"
          />
        </ApprovalKeyboardHost>
      </StrictMode>,
    );

    await flushLazyCard();
    const approveBtn = screen.getByRole("button", {
      name: "Allow once",
    });
    const denyBtn = screen.getByRole("button", { name: "Don't allow" });

    // Locked at t = 0ms; Reject immediately available.
    expect(approveBtn).toBeDisabled();
    expect(approveBtn).toHaveAttribute("data-approval-cooldown", "active");
    expect(approveBtn).toHaveAttribute("data-voice-risk", "never");
    expect(denyBtn).toBeEnabled();
    expect(denyBtn).toHaveAttribute("data-voice-risk", "never");

    fireEvent.click(approveBtn);
    expect(onDecision).not.toHaveBeenCalled();

    // Still locked at 499ms.
    await flushTimers(APPROVAL_COOLDOWN_MS - 1);
    expect(approveBtn).toBeDisabled();
    fireEvent.click(approveBtn);
    expect(onDecision).not.toHaveBeenCalled();

    // Unlocked at 500ms.
    await flushTimers(1);
    expect(approveBtn).toBeEnabled();
    expect(approveBtn).not.toHaveAttribute("data-approval-cooldown");

    fireEvent.click(approveBtn);
    expect(onDecision).toHaveBeenCalledTimes(1);
    expect(onDecision).toHaveBeenCalledWith(
      expect.objectContaining({
        decision: "approve",
        requestId: "dec_short_cmd",
      }),
    );
  });

  it("allows instant Reject at t = 0ms during cooldown", async () => {
    vi.useFakeTimers();
    const onDecision = vi.fn().mockResolvedValue(undefined);
    render(
      <StrictMode>
        <ApprovalKeyboardHost roomId="room_1" tenantId="tenant_1">
          <RoomMessageCard
            card={makeShortCommandCard()}
            currentActorId={sponsor.id}
            messageId="msg_1"
            onDecision={onDecision}
            roomId="room_1"
            tenantId="tenant_1"
          />
        </ApprovalKeyboardHost>
      </StrictMode>,
    );

    await flushLazyCard();
    const denyBtn = screen.getByRole("button", { name: "Don't allow" });
    expect(denyBtn).toBeEnabled();
    fireEvent.click(denyBtn);
    expect(onDecision).toHaveBeenCalledWith(
      expect.objectContaining({ decision: "deny", requestId: "dec_short_cmd" }),
    );
  });

  it("preserves the full 500ms functional lock under prefers-reduced-motion: reduce", async () => {
    vi.useFakeTimers();
    const originalDescriptor = Object.getOwnPropertyDescriptor(
      window,
      "matchMedia",
    );
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        addEventListener: vi.fn(),
        addListener: vi.fn(),
        dispatchEvent: vi.fn(),
        matches: query === "(prefers-reduced-motion: reduce)",
        media: query,
        onchange: null,
        removeEventListener: vi.fn(),
        removeListener: vi.fn(),
      })),
    });
    try {
      render(
        <StrictMode>
          <ApprovalKeyboardHost roomId="room_rm" tenantId="tenant_1">
            <RoomMessageCard
              card={makeShortCommandCard({ decision_id: "dec_rm" })}
              currentActorId={sponsor.id}
              messageId="msg_rm"
              onDecision={vi.fn().mockResolvedValue(undefined)}
              roomId="room_rm"
              tenantId="tenant_1"
            />
          </ApprovalKeyboardHost>
        </StrictMode>,
      );
      await flushLazyCard();
      const approveBtn = screen.getByRole("button", {
        name: "Allow once",
      });
      expect(approveBtn).toBeDisabled();
      await flushTimers(APPROVAL_COOLDOWN_MS - 1);
      expect(approveBtn).toBeDisabled();
      await flushTimers(1);
      expect(approveBtn).toBeEnabled();
    } finally {
      if (originalDescriptor) {
        Object.defineProperty(window, "matchMedia", originalDescriptor);
      }
    }
  });

  it("re-arms a fresh 500ms sequential cooldown on the next card in the same room after settling the first", async () => {
    vi.useFakeTimers();
    const onDecisionA = vi.fn().mockResolvedValue(undefined);
    const onDecisionB = vi.fn().mockResolvedValue(undefined);

    function SequentialDeck() {
      const [firstSettled, setFirstSettled] = useState(false);
      return (
        <ApprovalKeyboardHost roomId="room_seq" tenantId="tenant_1">
          {!firstSettled ? (
            <div data-testid="card-a">
              <RoomMessageCard
                card={makeShortCommandCard({ decision_id: "dec_seq_a" })}
                currentActorId={sponsor.id}
                messageId="msg_a"
                onDecision={async (decision) => {
                  await onDecisionA(decision);
                  setFirstSettled(true);
                }}
                roomId="room_seq"
                tenantId="tenant_1"
              />
            </div>
          ) : null}
          <div data-testid="card-b">
            <RoomMessageCard
              card={makeShortCommandCard({ decision_id: "dec_seq_b" })}
              currentActorId={sponsor.id}
              messageId="msg_b"
              onDecision={onDecisionB}
              roomId="room_seq"
              tenantId="tenant_1"
            />
          </div>
        </ApprovalKeyboardHost>
      );
    }

    render(
      <StrictMode>
        <SequentialDeck />
      </StrictMode>,
    );

    await flushLazyCard();
    const cardA = screen.getByTestId("card-a");
    const cardB = screen.getByTestId("card-b");
    await flushTimers(APPROVAL_COOLDOWN_MS + 50);

    const approveA = within(cardA).getByRole("button", { name: "Allow once" });
    const approveB = within(cardB).getByRole("button", { name: "Allow once" });
    const denyB = within(cardB).getByRole("button", { name: "Don't allow" });
    expect(approveA).toBeEnabled();
    expect(approveB).toBeEnabled();

    await act(async () => {
      fireEvent.click(approveA);
    });
    expect(onDecisionA).toHaveBeenCalledTimes(1);

    // Card B immediately enters a fresh 500ms sequential cooldown; Reject stays enabled.
    expect(approveB).toBeDisabled();
    expect(approveB).toHaveAttribute("data-approval-cooldown", "active");
    expect(denyB).toBeEnabled();

    fireEvent.click(approveB);
    expect(onDecisionB).not.toHaveBeenCalled();

    await flushTimers(APPROVAL_COOLDOWN_MS - 1);
    expect(approveB).toBeDisabled();

    await flushTimers(1);
    expect(approveB).toBeEnabled();
    fireEvent.click(approveB);
    expect(onDecisionB).toHaveBeenCalledTimes(1);
  });
});

describe("Pillar 2: Collapsed / truncated payload one-click approve guard (StrictMode)", () => {
  it("guards truncated command, diff, outbound draft, and CLI confirmation until expanded, while keeping short cards 1-click", async () => {
    vi.useFakeTimers();

    // 1. Truncated shell command
    const onCmdDecision = vi.fn().mockResolvedValue(undefined);
    const cmdView = render(
      <StrictMode>
        <ApprovalKeyboardHost roomId="room_trunc" tenantId="tenant_1">
          <RoomMessageCard
            card={makeTruncatedCommandCard()}
            currentActorId={sponsor.id}
            messageId="msg_cmd"
            onDecision={onCmdDecision}
            roomId="room_trunc"
            tenantId="tenant_1"
          />
        </ApprovalKeyboardHost>
      </StrictMode>,
    );

    await flushLazyCard();
    const cmdApprove = screen.getByRole("button", {
      name: "Allow once",
    });
    const cmdDeny = screen.getByRole("button", { name: "Don't allow" });
    await flushTimers(APPROVAL_COOLDOWN_MS + 50);

    // Still locked after cooldown because command is truncated.
    expect(cmdApprove).toBeDisabled();
    expect(cmdApprove).toHaveAttribute("data-approval-expand-guard", "active");
    expect(cmdDeny).toBeEnabled();
    expect(screen.getByTestId("approval-expand-guard")).toBeVisible();

    // Keyboard approval is also blocked while truncated.
    fireEvent.keyDown(window, { key: "1" });
    fireEvent.keyDown(window, { key: "Enter" });
    expect(onCmdDecision).not.toHaveBeenCalled();

    // Expanding via inline prompt immediately clears guard and unlocks Approve.
    fireEvent.click(screen.getByTestId("approval-expand-to-review-btn"));
    expect(screen.queryByTestId("approval-expand-guard")).toBeNull();
    expect(cmdApprove).toBeEnabled();
    cmdView.unmount();

    // 2. Truncated diff
    const diffView = render(
      <StrictMode>
        <ApprovalKeyboardHost roomId="room_diff" tenantId="tenant_1">
          <RoomMessageCard
            card={makeTruncatedDiffCard()}
            currentActorId={sponsor.id}
            messageId="msg_diff"
            onDecision={vi.fn().mockResolvedValue(undefined)}
            roomId="room_diff"
            tenantId="tenant_1"
          />
        </ApprovalKeyboardHost>
      </StrictMode>,
    );
    await flushLazyCard();
    const diffApprove = screen.getByRole("button", {
      name: "Allow once",
    });
    await flushTimers(APPROVAL_COOLDOWN_MS + 50);
    expect(diffApprove).toBeDisabled();
    fireEvent.click(screen.getByTestId("approval-expand-to-review-btn"));
    expect(diffApprove).toBeEnabled();
    diffView.unmount();

    // 3. Long outbound draft (Send guarded; Edit body & Discard enabled)
    const draftView = render(
      <StrictMode>
        <ApprovalKeyboardHost roomId="room_draft" tenantId="tenant_1">
          <RoomMessageCard
            card={makeLongOutboundDraftCard()}
            currentActorId={sponsor.id}
            messageId="msg_draft"
            onDecision={vi.fn().mockResolvedValue(undefined)}
            roomId="room_draft"
            tenantId="tenant_1"
          />
        </ApprovalKeyboardHost>
      </StrictMode>,
    );
    await flushLazyCard();
    const sendBtn = screen.getByRole("button", { name: "Send" });
    const discardBtn = screen.getByRole("button", { name: "Discard" });
    const editBtn = screen.getByRole("button", { name: "Edit body" });
    await flushTimers(APPROVAL_COOLDOWN_MS + 50);
    expect(sendBtn).toBeDisabled();
    expect(editBtn).toBeEnabled();
    expect(discardBtn).toBeEnabled();
    fireEvent.click(screen.getByTestId("approval-expand-to-review-btn"));
    expect(sendBtn).toBeEnabled();
    draftView.unmount();

    // 4. Tier C cli_action_confirmation with collapsed command_preview
    const cliView = render(
      <StrictMode>
        <ApprovalKeyboardHost roomId="room_cli" tenantId="tenant_1">
          <RoomMessageCard
            card={makeCliActionCard()}
            currentActorId={sponsor.id}
            messageId="msg_cli"
            onDecision={vi.fn().mockResolvedValue(undefined)}
            roomId="room_cli"
            tenantId="tenant_1"
          />
        </ApprovalKeyboardHost>
      </StrictMode>,
    );
    await flushLazyCard();
    const cliApprove = screen.getByRole("button", {
      name: "Lower shield",
    });
    await flushTimers(APPROVAL_COOLDOWN_MS + 50);
    expect(cliApprove).toBeDisabled();
    fireEvent.click(screen.getByTestId("approval-expand-to-review-btn"));
    expect(screen.getByTestId("cli-action-command-preview")).toBeVisible();
    expect(cliApprove).toBeEnabled();
    cliView.unmount();

    // 5. Short, complete email needs zero extra expand click
    render(
      <StrictMode>
        <ApprovalKeyboardHost roomId="room_short" tenantId="tenant_1">
          <RoomMessageCard
            card={makeShortEmailCard()}
            currentActorId={sponsor.id}
            messageId="msg_short_email"
            onDecision={vi.fn().mockResolvedValue(undefined)}
            roomId="room_short"
            tenantId="tenant_1"
          />
        </ApprovalKeyboardHost>
      </StrictMode>,
    );
    await flushLazyCard();
    const shortSend = screen.getByRole("button", { name: "Send" });
    await flushTimers(APPROVAL_COOLDOWN_MS + 50);
    expect(screen.queryByTestId("approval-expand-guard")).toBeNull();
    expect(shortSend).toBeEnabled();
  });
});

describe("Pillar 3: Empty-composer 1–4 / Enter fast keyboard approval & all 8 guardrails (StrictMode)", () => {
  it("coalesces overlay scans per frame and cancels pending scans on unmount", async () => {
    vi.useFakeTimers();
    const { unmount, container } = render(
      <ApprovalKeyboardHost roomId="room_frame" tenantId="tenant_1">
        <RoomMessageCard
          card={makeRememberCard()}
          currentActorId={sponsor.id}
          messageId="msg_frame"
          onDecision={vi.fn()}
          roomId="room_frame"
          tenantId="tenant_1"
        />
      </ApprovalKeyboardHost>,
    );
    await flushLazyCard();
    await flushTimers(APPROVAL_COOLDOWN_MS + 100);
    const query = vi.spyOn(document, "querySelectorAll");
    const scans = () =>
      query.mock.calls.filter(([selector]) => selector.includes("alertdialog"))
        .length;
    const frame = vi.spyOn(window, "requestAnimationFrame");
    const cancel = vi.spyOn(window, "cancelAnimationFrame");
    container.append("streamed text");
    await Promise.resolve();
    expect(frame).not.toHaveBeenCalled();
    for (let i = 0; i < 10; ++i) {
      container.append(document.createElement("span"));
    }
    await Promise.resolve();
    container.append(document.createElement("div"));
    await Promise.resolve();
    expect(scans()).toBe(0);
    expect(frame).toHaveBeenCalledTimes(1);
    await flushTimers(17);
    expect(scans()).toBe(1);
    container.append(document.createElement("div"));
    await Promise.resolve();
    expect(frame).toHaveBeenCalledTimes(2);
    unmount();
    expect(cancel).toHaveBeenCalledWith(frame.mock.results[1]!.value);
    await flushTimers(17);
    expect(scans()).toBe(1);
  });

  it("shows desktop-only kbd hints when ready and approves/denies via 1–3 and Enter while enforcing all guardrails", async () => {
    vi.useFakeTimers();
    const onDecision = vi.fn().mockResolvedValue(undefined);
    const onSend = vi.fn();

    render(
      <StrictMode>
        <ApprovalKeyboardHost roomId="room_kbd" tenantId="tenant_1">
          <RoomMessageCard
            card={makeRememberCard()}
            currentActorId={sponsor.id}
            messageId="msg_kbd"
            onDecision={onDecision}
            roomId="room_kbd"
            tenantId="tenant_1"
          />
          <MessageComposer onSend={onSend} placeholder="Message this Room" />
          <input aria-label="Unrelated filter" type="text" />
        </ApprovalKeyboardHost>
      </StrictMode>,
    );

    await flushLazyCard();
    const approveBtn = screen.getByRole("button", {
      name: "Allow for this task",
    });
    const denyBtn = screen.getByRole("button", { name: "Don't allow" });
    const composer = screen.getByPlaceholderText("Message this Room");

    // During cooldown: kbd hints hidden, keyboard approve blocked.
    expect(screen.queryByTestId("approval-kbd-1")).toBeNull();
    composer.focus();
    fireEvent.keyDown(composer, { key: "1" });
    fireEvent.keyDown(composer, { key: "Enter" });
    expect(onDecision).not.toHaveBeenCalled();

    // After 500ms cooldown: kbd hints appear with desktop-only classes.
    await flushTimers(APPROVAL_COOLDOWN_MS + 50);
    const kbd1 = screen.getByTestId("approval-kbd-1");
    const kbdEnter = screen.getByTestId("approval-kbd-enter");
    const kbd2 = screen.getByTestId("approval-kbd-2");
    const kbd3 = screen.getByTestId("approval-kbd-3");
    expect(kbd1).toHaveClass("hidden", "sm:inline-flex");
    expect(kbdEnter).toHaveClass("hidden", "sm:inline-flex");
    expect(kbd2).toBeInTheDocument();
    expect(kbd3).toBeInTheDocument();
    expect(approveBtn).toBeEnabled();

    // Guardrail 2: IME composition blocked.
    fireEvent.keyDown(composer, { isComposing: true, key: "1" });
    fireEvent.keyDown(composer, { key: "Enter", keyCode: 229 });
    expect(onDecision).not.toHaveBeenCalled();

    // Guardrail 3: Modifiers blocked.
    fireEvent.keyDown(composer, { key: "1", metaKey: true });
    fireEvent.keyDown(composer, { ctrlKey: true, key: "1" });
    fireEvent.keyDown(composer, { altKey: true, key: "1" });
    fireEvent.keyDown(composer, { key: "Enter", shiftKey: true });
    expect(onDecision).not.toHaveBeenCalled();

    // Guardrail 4: Open modal / dialog / menu / listbox blocks shortcuts and hides kbd hints.
    const modal = document.createElement("div");
    modal.setAttribute("role", "dialog");
    modal.setAttribute("aria-modal", "true");
    document.body.appendChild(modal);
    // Keydown must check the live overlay before the next frame updates the hints.
    fireEvent.keyDown(composer, { key: "1" });
    fireEvent.keyDown(composer, { key: "Enter" });
    expect(onDecision).not.toHaveBeenCalled();
    await flushTimers(17);
    expect(screen.queryByTestId("approval-kbd-1")).toBeNull();
    modal.remove();
    await flushTimers(17);
    expect(screen.getByTestId("approval-kbd-1")).toBeInTheDocument();

    // Guardrail 5: Non-empty composer draft blocks shortcuts and hides kbd hints.
    fireEvent.change(composer, { target: { value: "Wait a moment" } });
    expect(screen.queryByTestId("approval-kbd-1")).toBeNull();
    fireEvent.keyDown(composer, { key: "1" });
    expect(onDecision).not.toHaveBeenCalled();
    fireEvent.change(composer, { target: { value: "" } });
    expect(screen.getByTestId("approval-kbd-1")).toBeInTheDocument();

    // Guardrail 6a: Focus in unrelated input never triggers approval shortcuts.
    const unrelatedInput = screen.getByLabelText("Unrelated filter");
    unrelatedInput.focus();
    fireEvent.keyDown(unrelatedInput, { key: "1" });
    fireEvent.keyDown(unrelatedInput, { key: "Enter" });
    expect(onDecision).not.toHaveBeenCalled();

    // Guardrail 6b (CRITICAL A11y): Focusing Reject button and pressing Enter MUST NOT approve!
    denyBtn.focus();
    const enterOnDeny = new KeyboardEvent("keydown", {
      bubbles: true,
      cancelable: true,
      key: "Enter",
    });
    denyBtn.dispatchEvent(enterOnDeny);
    expect(enterOnDeny.defaultPrevented).toBe(false);
    expect(onDecision).not.toHaveBeenCalled();

    // Slot 2 triggers Remember ("Always allow Finder") when composer is focused and empty.
    composer.focus();
    fireEvent.keyDown(composer, { key: "2" });
    expect(onDecision).toHaveBeenCalledTimes(1);
    expect(onDecision).toHaveBeenLastCalledWith(
      expect.objectContaining({
        approvalScope: "always",
        decision: "approve",
      }),
    );

    // Wait out sequential cooldown, then verify Enter approves and 3 denies.
    await flushTimers(APPROVAL_COOLDOWN_MS + 50);
    fireEvent.keyDown(composer, { key: "Enter" });
    expect(onDecision).toHaveBeenCalledTimes(2);
    expect(onDecision).toHaveBeenLastCalledWith(
      expect.objectContaining({
        approvalScope: "task",
        decision: "approve",
      }),
    );

    await flushTimers(APPROVAL_COOLDOWN_MS + 50);
    fireEvent.keyDown(composer, { key: "3" });
    expect(onDecision).toHaveBeenCalledTimes(3);
    expect(onDecision).toHaveBeenLastCalledWith(
      expect.objectContaining({ decision: "deny" }),
    );
  });

  it("blocks keyboard shortcuts when attachments or voice mode are active", async () => {
    vi.useFakeTimers();
    const onDecision = vi.fn().mockResolvedValue(undefined);
    const { rerender } = render(
      <StrictMode>
        <ApprovalKeyboardHost
          roomId="room_voice"
          tenantId="tenant_1"
          voiceActive
        >
          <RoomMessageCard
            card={makeShortCommandCard({ decision_id: "dec_voice" })}
            currentActorId={sponsor.id}
            messageId="msg_voice"
            onDecision={onDecision}
            roomId="room_voice"
            tenantId="tenant_1"
          />
          <MessageComposer
            attachmentEnabled
            onSend={vi.fn()}
            placeholder="Message this Room"
          />
        </ApprovalKeyboardHost>
      </StrictMode>,
    );

    await flushLazyCard();
    screen.getByRole("button", { name: "Allow once" });
    await flushTimers(APPROVAL_COOLDOWN_MS + 50);

    // Voice active -> blocked.
    expect(screen.queryByTestId("approval-kbd-1")).toBeNull();
    fireEvent.keyDown(window, { key: "1" });
    expect(onDecision).not.toHaveBeenCalled();

    // Disable voice, attach a file -> still blocked.
    rerender(
      <StrictMode>
        <ApprovalKeyboardHost
          roomId="room_voice"
          tenantId="tenant_1"
          voiceActive={false}
        >
          <RoomMessageCard
            card={makeShortCommandCard({ decision_id: "dec_voice" })}
            currentActorId={sponsor.id}
            messageId="msg_voice"
            onDecision={onDecision}
            roomId="room_voice"
            tenantId="tenant_1"
          />
          <MessageComposer
            attachmentEnabled
            onSend={vi.fn()}
            placeholder="Message this Room"
          />
        </ApprovalKeyboardHost>
      </StrictMode>,
    );
    const fileInput = document.querySelector(
      'input[type="file"]',
    ) as HTMLInputElement;
    fireEvent.change(fileInput, {
      target: {
        files: [new File(["hello"], "notes.txt", { type: "text/plain" })],
      },
    });
    expect(screen.queryByTestId("approval-kbd-1")).toBeNull();
    fireEvent.keyDown(window, { key: "1" });
    expect(onDecision).not.toHaveBeenCalled();
  });

  it("never bypasses Tier C SecondConfirmBox via 1 or Enter", async () => {
    vi.useFakeTimers();
    const onDecision = vi.fn().mockResolvedValue(undefined);
    render(
      <StrictMode>
        <ApprovalKeyboardHost roomId="room_tier_c" tenantId="tenant_1">
          <RoomMessageCard
            card={makeCliActionCard()}
            currentActorId={sponsor.id}
            messageId="msg_tier_c"
            onDecision={onDecision}
            roomId="room_tier_c"
            tenantId="tenant_1"
          />
          <MessageComposer onSend={vi.fn()} placeholder="Message this Room" />
        </ApprovalKeyboardHost>
      </StrictMode>,
    );

    await flushLazyCard();
    screen.getByRole("button", { name: "Lower shield" });
    await flushTimers(APPROVAL_COOLDOWN_MS + 50);

    // Expand command preview first to unlock Tier C primary button.
    fireEvent.click(screen.getByTestId("approval-expand-to-review-btn"));
    const composer = screen.getByPlaceholderText("Message this Room");
    composer.focus();

    // Pressing 1 opens SecondConfirmBox without executing the Tier C decision.
    fireEvent.keyDown(composer, { key: "1" });
    expect(screen.getByTestId("second-confirm-box")).toBeVisible();
    expect(screen.getByTestId("second-confirm-cancel")).toHaveFocus();
    expect(onDecision).not.toHaveBeenCalled();

    // While SecondConfirmBox is open, pressing 1 or Enter does NOT auto-confirm.
    fireEvent.keyDown(window, { key: "1" });
    fireEvent.keyDown(window, { key: "Enter" });
    expect(onDecision).not.toHaveBeenCalled();
  });
});

describe("Pillar 4: Post-rejection composer correction placeholder & cross-room/tenant isolation (StrictMode)", () => {
  it("shows localized correction placeholder after rejection and auto-clears on typing, sending, room switch, or new card", async () => {
    vi.useFakeTimers();
    const onDecision = vi.fn().mockResolvedValue(undefined);
    const onSend = vi.fn();

    function RoomHarness({
      cards,
      roomId,
      tenantId,
    }: {
      cards: DecisionMessageCard[];
      roomId: string;
      tenantId: string;
    }) {
      return (
        <ApprovalKeyboardHost roomId={roomId} tenantId={tenantId}>
          {cards.map((card) => (
            <RoomMessageCard
              card={card}
              currentActorId={sponsor.id}
              key={card.decision_id}
              messageId={`msg_${card.decision_id}`}
              onDecision={onDecision}
              roomId={roomId}
              tenantId={tenantId}
            />
          ))}
          <MessageComposer onSend={onSend} placeholder="Message this Room" />
        </ApprovalKeyboardHost>
      );
    }

    const firstCard = makeShortCommandCard({ decision_id: "dec_rej_1" });
    const view = render(
      <StrictMode>
        <RoomHarness cards={[firstCard]} roomId="room_1" tenantId="tenant_a" />
      </StrictMode>,
    );

    await flushLazyCard();
    const denyBtn = screen.getByRole("button", { name: "Don't allow" });
    const composer =
      screen.getByPlaceholderText<HTMLTextAreaElement>("Message this Room");
    expect(composer.placeholder).toBe("Message this Room");

    // Reject card -> post-rejection placeholder appears immediately.
    await act(async () => {
      fireEvent.click(denyBtn);
    });
    expect(composer.placeholder).toBe(
      "Tell the helper what to change or try instead\u2026",
    );
    expect(composer).toHaveAttribute(
      "data-approval-rejection-placeholder",
      "true",
    );

    // Switch locale to zh-CN -> localized Chinese placeholder renders cleanly.
    await act(async () => {
      await setLanguage("zh-CN");
    });
    expect(composer.placeholder).toBe(
      approvalUxZhCnShard.approvalUxLingerx.postRejectionPlaceholder,
    );
    await act(async () => {
      await setLanguage("en");
    });

    // Typing any character clears the hint and NEVER overwrites user input.
    fireEvent.change(composer, { target: { value: "Use staging instead" } });
    expect(composer.value).toBe("Use staging instead");
    expect(composer).not.toHaveAttribute("data-approval-rejection-placeholder");

    // Clearing text does NOT resurrect the already-consumed rejection hint.
    fireEvent.change(composer, { target: { value: "" } });
    expect(composer.placeholder).toBe("Message this Room");

    // Existing non-empty draft is NEVER overwritten when rejecting another card.
    fireEvent.change(composer, { target: { value: "Keep my draft" } });
    await act(async () => {
      fireEvent.click(denyBtn);
    });
    expect(composer.value).toBe("Keep my draft");
    expect(composer).not.toHaveAttribute("data-approval-rejection-placeholder");

    // Clear draft, reject again, then verify arriving new card clears placeholder.
    fireEvent.change(composer, { target: { value: "" } });
    await act(async () => {
      fireEvent.click(denyBtn);
    });
    expect(composer).toHaveAttribute(
      "data-approval-rejection-placeholder",
      "true",
    );

    view.rerender(
      <StrictMode>
        <RoomHarness
          cards={[
            { ...firstCard, status: "denied", version: 2 },
            makeShortCommandCard({ decision_id: "dec_rej_2" }),
          ]}
          roomId="room_1"
          tenantId="tenant_a"
        />
      </StrictMode>,
    );
    await flushLazyCard();
    screen.getByRole("button", { name: "Allow once" });
    expect(composer.placeholder).toBe("Message this Room");
    expect(composer).not.toHaveAttribute("data-approval-rejection-placeholder");

    // Reject again, then verify switching rooms clears the rejection hint.
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Don't allow" }));
    });
    expect(composer).toHaveAttribute(
      "data-approval-rejection-placeholder",
      "true",
    );

    view.rerender(
      <StrictMode>
        <RoomHarness cards={[]} roomId="room_2" tenantId="tenant_a" />
      </StrictMode>,
    );
    expect(composer.placeholder).toBe("Message this Room");
    expect(composer).not.toHaveAttribute("data-approval-rejection-placeholder");

    // Returning to room_1 also has cleared hint.
    view.rerender(
      <StrictMode>
        <RoomHarness cards={[]} roomId="room_1" tenantId="tenant_a" />
      </StrictMode>,
    );
    expect(composer.placeholder).toBe("Message this Room");
  });

  it("strictly isolates cooldown, keyboard shortcuts, and rejection placeholder across tenantA:room1, tenantA:room2, and tenantB:room1", async () => {
    vi.useFakeTimers();
    expect(makeApprovalUxScopeKey("tenantA", "room1")).not.toBe(
      makeApprovalUxScopeKey("tenantA", "room2"),
    );
    expect(makeApprovalUxScopeKey("tenantA", "room1")).not.toBe(
      makeApprovalUxScopeKey("tenantB", "room1"),
    );

    const onA1 = vi.fn().mockResolvedValue(undefined);
    const onA2 = vi.fn().mockResolvedValue(undefined);
    const onB1 = vi.fn().mockResolvedValue(undefined);

    render(
      <StrictMode>
        <div data-testid="room-a1">
          <ApprovalKeyboardHost roomId="room1" tenantId="tenantA">
            <RoomMessageCard
              card={makeShortCommandCard({ decision_id: "dec_a1" })}
              currentActorId={sponsor.id}
              messageId="msg_a1"
              onDecision={onA1}
              roomId="room1"
              tenantId="tenantA"
            />
            <MessageComposer onSend={vi.fn()} placeholder="Composer A1" />
          </ApprovalKeyboardHost>
        </div>
        <div data-testid="room-a2">
          <ApprovalKeyboardHost roomId="room2" tenantId="tenantA">
            <RoomMessageCard
              card={makeShortCommandCard({ decision_id: "dec_a2" })}
              currentActorId={sponsor.id}
              messageId="msg_a2"
              onDecision={onA2}
              roomId="room2"
              tenantId="tenantA"
            />
            <MessageComposer onSend={vi.fn()} placeholder="Composer A2" />
          </ApprovalKeyboardHost>
        </div>
        <div data-testid="room-b1">
          <ApprovalKeyboardHost roomId="room1" tenantId="tenantB">
            <RoomMessageCard
              card={makeShortCommandCard({ decision_id: "dec_b1" })}
              currentActorId={sponsor.id}
              messageId="msg_b1"
              onDecision={onB1}
              roomId="room1"
              tenantId="tenantB"
            />
            <MessageComposer onSend={vi.fn()} placeholder="Composer B1" />
          </ApprovalKeyboardHost>
        </div>
      </StrictMode>,
    );

    const roomA1 = screen.getByTestId("room-a1");
    const roomA2 = screen.getByTestId("room-a2");
    const roomB1 = screen.getByTestId("room-b1");

    await flushLazyCard();
    const approveA1 = within(roomA1).getByRole("button", {
      name: "Allow once",
    });
    const approveA2 = within(roomA2).getByRole("button", {
      name: "Allow once",
    });
    const approveB1 = within(roomB1).getByRole("button", {
      name: "Allow once",
    });
    await flushTimers(APPROVAL_COOLDOWN_MS + 50);

    expect(approveA1).toBeEnabled();
    expect(approveA2).toBeEnabled();
    expect(approveB1).toBeEnabled();

    // Pressing 1 in Room A1 composer triggers ONLY Room A1.
    const composerA1 =
      within(roomA1).getByPlaceholderText<HTMLTextAreaElement>("Composer A1");
    const composerA2 =
      within(roomA2).getByPlaceholderText<HTMLTextAreaElement>("Composer A2");
    const composerB1 =
      within(roomB1).getByPlaceholderText<HTMLTextAreaElement>("Composer B1");

    composerA1.focus();
    await act(async () => {
      fireEvent.keyDown(composerA1, { key: "1" });
    });
    expect(onA1).toHaveBeenCalledTimes(1);
    expect(onA2).not.toHaveBeenCalled();
    expect(onB1).not.toHaveBeenCalled();

    // Sequential cooldown applies to Room A1 only; A2 and B1 stay unlocked!
    expect(approveA1).toBeDisabled();
    expect(approveA2).toBeEnabled();
    expect(approveB1).toBeEnabled();

    // Rejecting in Room A1 sets placeholder ONLY on Composer A1, never A2 or B1!
    await act(async () => {
      fireEvent.click(
        within(roomA1).getByRole("button", { name: "Don't allow" }),
      );
    });
    expect(composerA1).toHaveAttribute(
      "data-approval-rejection-placeholder",
      "true",
    );
    expect(composerA2).not.toHaveAttribute(
      "data-approval-rejection-placeholder",
    );
    expect(composerB1).not.toHaveAttribute(
      "data-approval-rejection-placeholder",
    );
  });
});

describe("Gate Round 1 P1/P2 regressions (StrictMode)", () => {
  it("P1-1: reschedules cleanly instead of deadlocking when setTimeout fires 1ms early before deadline", async () => {
    let fakeNow = 10_000;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => fakeNow);
    const queuedTimers: { id: number; fn: () => void; delay: number }[] = [];
    let nextTimerId = 1;
    const setTimeoutSpy = vi.spyOn(window, "setTimeout").mockImplementation(((
      fn: TimerHandler,
      delay?: number,
    ) => {
      const id = nextTimerId++;
      if (typeof fn === "function") {
        queuedTimers.push({
          delay: Number(delay ?? 0),
          fn: () => {
            fn();
          },
          id,
        });
      }
      return id;
    }) as unknown as typeof window.setTimeout);
    const clearTimeoutSpy = vi
      .spyOn(window, "clearTimeout")
      .mockImplementation((id) => {
        const idx = queuedTimers.findIndex((entry) => entry.id === Number(id));
        if (idx >= 0) queuedTimers.splice(idx, 1);
      });

    try {
      render(
        <StrictMode>
          <ApprovalKeyboardHost roomId="room_early_timer" tenantId="tenant_1">
            <RoomMessageCard
              card={makeShortCommandCard({
                decision_id: "dec_early_timer",
                expires_at: new Date(fakeNow + 3_600_000).toISOString(),
              })}
              currentActorId={sponsor.id}
              messageId="msg_early"
              onDecision={vi.fn().mockResolvedValue(undefined)}
              roomId="room_early_timer"
              tenantId="tenant_1"
            />
          </ApprovalKeyboardHost>
        </StrictMode>,
      );

      await flushLazyCard();
      const approveBtn = screen.getByRole("button", { name: "Allow once" });
      expect(approveBtn).toBeDisabled();
      expect(approveBtn).toHaveAttribute("data-approval-cooldown", "active");

      // Simulate browser timer waking 1ms BEFORE deadline (499ms elapsed).
      const initialTimers = queuedTimers.splice(0, queuedTimers.length);
      expect(initialTimers.length).toBeGreaterThan(0);
      fakeNow += APPROVAL_COOLDOWN_MS - 1;
      await act(async () => {
        for (const timer of initialTimers) {
          timer.fn();
        }
      });

      // Still locked at deadline - 1ms, AND a follow-up timer MUST be scheduled (no deadlock).
      expect(approveBtn).toBeDisabled();
      expect(queuedTimers.length).toBeGreaterThan(0);
      expect(queuedTimers.some((timer) => timer.delay === 1)).toBe(true);

      // Advance the final 1ms and fire the rescheduled timer -> unlocks cleanly!
      const followupTimers = queuedTimers.splice(0, queuedTimers.length);
      fakeNow += 1;
      await act(async () => {
        for (const timer of followupTimers) {
          timer.fn();
        }
      });
      expect(approveBtn).toBeEnabled();
      expect(approveBtn).not.toHaveAttribute("data-approval-cooldown");
    } finally {
      nowSpy.mockRestore();
      setTimeoutSpy.mockRestore();
      clearTimeoutSpy.mockRestore();
    }
  });

  it("P1-2: preserves post-rejection placeholder and keyboard target order across >=2 remaining cards during metadata/cooldown updates", async () => {
    vi.useFakeTimers();
    const onDecisionA = vi.fn().mockResolvedValue(undefined);
    const onDecisionB = vi.fn().mockResolvedValue(undefined);
    const onDecisionC = vi.fn().mockResolvedValue(undefined);

    function MultiCardRoom() {
      const [deniedA, setDeniedA] = useState(false);
      return (
        <ApprovalKeyboardHost roomId="room_multi" tenantId="tenant_1">
          {!deniedA ? (
            <div data-testid="multi-card-a">
              <RoomMessageCard
                card={makeShortCommandCard({ decision_id: "dec_multi_a" })}
                currentActorId={sponsor.id}
                messageId="msg_multi_a"
                onDecision={async (d) => {
                  await onDecisionA(d);
                  setDeniedA(true);
                }}
                roomId="room_multi"
                tenantId="tenant_1"
              />
            </div>
          ) : null}
          <div data-testid="multi-card-b">
            <RoomMessageCard
              card={makeShortCommandCard({ decision_id: "dec_multi_b" })}
              currentActorId={sponsor.id}
              messageId="msg_multi_b"
              onDecision={onDecisionB}
              roomId="room_multi"
              tenantId="tenant_1"
            />
          </div>
          <div data-testid="multi-card-c">
            <RoomMessageCard
              card={makeShortCommandCard({ decision_id: "dec_multi_c" })}
              currentActorId={sponsor.id}
              messageId="msg_multi_c"
              onDecision={onDecisionC}
              roomId="room_multi"
              tenantId="tenant_1"
            />
          </div>
          <MessageComposer onSend={vi.fn()} placeholder="Message Multi Room" />
        </ApprovalKeyboardHost>
      );
    }

    render(
      <StrictMode>
        <MultiCardRoom />
      </StrictMode>,
    );

    await flushLazyCard();
    await flushTimers(APPROVAL_COOLDOWN_MS + 50);

    const scopeKey = makeApprovalUxScopeKey("tenant_1", "room_multi");
    // Card C was registered last, so it is the active keyboard target.
    expect(getActiveApprovalCard(scopeKey)?.decisionId).toBe("dec_multi_c");

    const composer =
      screen.getByPlaceholderText<HTMLTextAreaElement>("Message Multi Room");
    const cardA = screen.getByTestId("multi-card-a");

    // Reject Card A -> triggers sequential cooldown on Card B and Card C + rejection placeholder.
    await act(async () => {
      fireEvent.click(
        within(cardA).getByRole("button", { name: "Don't allow" }),
      );
    });

    // Rejection placeholder MUST remain alive even as Card B & Card C update cooldown metadata!
    expect(composer.placeholder).toBe(
      "Tell the helper what to change or try instead\u2026",
    );
    expect(composer).toHaveAttribute(
      "data-approval-rejection-placeholder",
      "true",
    );

    // Wait out sequential 500ms cooldown on B and C -> placeholder stays alive and order does NOT invert!
    await flushTimers(APPROVAL_COOLDOWN_MS + 50);
    expect(composer.placeholder).toBe(
      "Tell the helper what to change or try instead\u2026",
    );
    expect(getActiveApprovalCard(scopeKey)?.decisionId).toBe("dec_multi_c");

    // Pressing 1 targets Card C (NOT inverted to Card B).
    composer.focus();
    fireEvent.keyDown(composer, { key: "1" });
    expect(onDecisionC).toHaveBeenCalledTimes(1);
    expect(onDecisionB).not.toHaveBeenCalled();
  });

  it("P1-3: blocks keyboard deny/secondary while collapsed or during cooldown and blocks shortcuts on disabled textarea", async () => {
    vi.useFakeTimers();
    const onDecisionTrunc = vi.fn().mockResolvedValue(undefined);
    const truncView = render(
      <StrictMode>
        <ApprovalKeyboardHost roomId="room_p13_trunc" tenantId="tenant_1">
          <RoomMessageCard
            card={makeLongOutboundDraftCard({ decision_id: "dec_p13_draft" })}
            currentActorId={sponsor.id}
            messageId="msg_p13_draft"
            onDecision={onDecisionTrunc}
            roomId="room_p13_trunc"
            tenantId="tenant_1"
          />
          <MessageComposer onSend={vi.fn()} placeholder="Composer P13" />
        </ApprovalKeyboardHost>
      </StrictMode>,
    );

    await flushLazyCard();
    await flushTimers(APPROVAL_COOLDOWN_MS + 50);
    const composer =
      screen.getByPlaceholderText<HTMLTextAreaElement>("Composer P13");
    composer.focus();

    // Collapsed / truncated -> digits 1, 2 (Edit body), 3 (Discard) MUST NOT be intercepted
    // so users can type numbers normally; Enter also MUST NOT approve/discard.
    for (const key of ["1", "2", "3"]) {
      const ev = new KeyboardEvent("keydown", {
        bubbles: true,
        cancelable: true,
        key,
      });
      composer.dispatchEvent(ev);
      expect(ev.defaultPrevented).toBe(false);
    }
    fireEvent.keyDown(composer, { key: "Enter" });
    expect(onDecisionTrunc).not.toHaveBeenCalled();
    expect(screen.queryByTestId("draft-outbound-editor")).toBeNull();
    // Mouse Discard remains immediately clickable while collapsed.
    expect(screen.getByRole("button", { name: "Discard" })).toBeEnabled();
    truncView.unmount();

    // Cooldown active -> 2 (deny) and 3 (deny) MUST NOT fire via keyboard, while mouse Deny still works at 0ms.
    const onDecisionCool = vi.fn().mockResolvedValue(undefined);
    const coolView = render(
      <StrictMode>
        <ApprovalKeyboardHost roomId="room_p13_cool" tenantId="tenant_1">
          <RoomMessageCard
            card={makeRememberCard({ decision_id: "dec_p13_cool" })}
            currentActorId={sponsor.id}
            messageId="msg_p13_cool"
            onDecision={onDecisionCool}
            roomId="room_p13_cool"
            tenantId="tenant_1"
          />
          <MessageComposer onSend={vi.fn()} placeholder="Composer Cool" />
        </ApprovalKeyboardHost>
      </StrictMode>,
    );
    await flushLazyCard();
    const coolComposer =
      screen.getByPlaceholderText<HTMLTextAreaElement>("Composer Cool");
    coolComposer.focus();
    fireEvent.keyDown(coolComposer, { key: "1" });
    fireEvent.keyDown(coolComposer, { key: "2" });
    fireEvent.keyDown(coolComposer, { key: "3" });
    fireEvent.keyDown(coolComposer, { key: "Enter" });
    expect(onDecisionCool).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Don't allow" })).toBeEnabled();
    coolView.unmount();

    // Disabled textarea -> shortcuts and `<kbd>` hints MUST NOT activate.
    const onDecisionDisabled = vi.fn().mockResolvedValue(undefined);
    render(
      <StrictMode>
        <ApprovalKeyboardHost roomId="room_p13_dis" tenantId="tenant_1">
          <RoomMessageCard
            card={makeShortCommandCard({ decision_id: "dec_p13_dis" })}
            currentActorId={sponsor.id}
            messageId="msg_p13_dis"
            onDecision={onDecisionDisabled}
            roomId="room_p13_dis"
            tenantId="tenant_1"
          />
          <MessageComposer
            disabled
            onSend={vi.fn()}
            placeholder="Disabled Composer"
          />
        </ApprovalKeyboardHost>
      </StrictMode>,
    );
    await flushLazyCard();
    await flushTimers(APPROVAL_COOLDOWN_MS + 50);
    expect(screen.queryByTestId("approval-kbd-1")).toBeNull();
    fireEvent.keyDown(window, { key: "1" });
    fireEvent.keyDown(window, { key: "Enter" });
    expect(onDecisionDisabled).not.toHaveBeenCalled();
  });

  it("P1-4a: never clobbers a newly switched room placeholder or newly switched locale placeholder", async () => {
    vi.useFakeTimers();

    function LocaleRoomComposer({
      card,
      roomId,
      roomName,
    }: {
      card: DecisionMessageCard | null;
      roomId: string;
      roomName: string;
    }) {
      const { language } = useTranslation();
      const basePlaceholder =
        language === "zh-CN" ? `ZH:${roomName}` : `EN:${roomName}`;
      return (
        <ApprovalKeyboardHost roomId={roomId} tenantId="tenant_p14">
          {card ? (
            <RoomMessageCard
              card={card}
              currentActorId={sponsor.id}
              messageId={`msg_${card.decision_id}`}
              onDecision={vi.fn().mockResolvedValue(undefined)}
              roomId={roomId}
              tenantId="tenant_p14"
            />
          ) : null}
          <MessageComposer onSend={vi.fn()} placeholder={basePlaceholder} />
        </ApprovalKeyboardHost>
      );
    }

    const view = render(
      <StrictMode>
        <LocaleRoomComposer
          card={makeShortCommandCard({ decision_id: "dec_p14_1" })}
          roomId="room_alpha"
          roomName="Alpha"
        />
      </StrictMode>,
    );
    await flushLazyCard();
    const composer = screen.getByRole<HTMLTextAreaElement>("textbox");
    expect(composer.placeholder).toBe("EN:Alpha");

    // Reject in Room Alpha -> rejection placeholder activates.
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Don't allow" }));
    });
    expect(composer.placeholder).toBe(
      "Tell the helper what to change or try instead\u2026",
    );

    // Switch locale en -> zh-CN while rejection placeholder is active.
    await act(async () => {
      await setLanguage("zh-CN");
    });
    expect(composer.placeholder).toBe(
      approvalUxZhCnShard.approvalUxLingerx.postRejectionPlaceholder,
    );

    // Clear rejection placeholder by typing and emptying -> restores zh-CN base, NOT stale English!
    fireEvent.change(composer, { target: { value: "x" } });
    fireEvent.change(composer, { target: { value: "" } });
    expect(composer.placeholder).toBe("ZH:Alpha");

    // Reject again in zh-CN, then switch room Alpha -> Beta -> Room Beta keeps its own placeholder!
    await act(async () => {
      await setLanguage("en");
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Don't allow" }));
    });
    expect(composer.placeholder).toBe(
      "Tell the helper what to change or try instead\u2026",
    );

    view.rerender(
      <StrictMode>
        <LocaleRoomComposer card={null} roomId="room_beta" roomName="Beta" />
      </StrictMode>,
    );
    expect(composer.placeholder).toBe("EN:Beta");
    expect(composer).not.toHaveAttribute("data-approval-rejection-placeholder");
  });

  it("P1-4b: disables GraduatedAutonomyBanner Upgrade to auto-allow during cooldown and truncation and unlocks after expanding", async () => {
    vi.useFakeTimers();
    const onDecision = vi.fn().mockResolvedValue(undefined);
    const autonomyCard: DecisionMessageCard = {
      card_type: "personal_notice",
      decision_id: "dec_grad_1",
      decision_owner: sponsor,
      expires_at: futureIso(),
      intent: "decision_requested",
      kind: "runtime_permission",
      requester: agent,
      runtime_permission: {
        autonomy: {
          action_category: "shell.workspace_command",
          can_remember: true,
          clean_approval_streak: 3,
          local_zero_egress: true,
          required_streak: 3,
          review_engine: "local_model",
          risk_tier: "medium",
          suggest_auto_allow: true,
        },
        input: JSON.stringify({
          command:
            "rsync -avz --delete ./dist/ deploy@staging-01.internal:/srv/app/current",
        }),
        kind: "code",
        rationale: "Run workspace command.",
        title: "Deploy staging bundle",
        tool: "Bash",
      },
      status: "pending",
      title: "Deploy staging bundle",
      version: 1,
    };

    render(
      <StrictMode>
        <ApprovalKeyboardHost roomId="room_grad" tenantId="tenant_1">
          <RoomMessageCard
            card={autonomyCard}
            currentActorId={sponsor.id}
            messageId="msg_grad_1"
            onDecision={onDecision}
            roomId="room_grad"
            tenantId="tenant_1"
          />
        </ApprovalKeyboardHost>
      </StrictMode>,
    );

    await flushLazyCard();
    const upgradeBtn = screen.getByTestId("graduated-autonomy-upgrade-button");

    // During 500ms cooldown -> disabled with cooldown attribute & title.
    expect(upgradeBtn).toBeDisabled();
    expect(upgradeBtn).toHaveAttribute("data-approval-cooldown", "active");
    expect(upgradeBtn).toHaveAttribute("title", "Ready in a moment\u2026");
    fireEvent.click(upgradeBtn);
    expect(onDecision).not.toHaveBeenCalled();

    // After 500ms cooldown, payload is still collapsed -> STILL disabled with expand guard tooltip.
    await flushTimers(APPROVAL_COOLDOWN_MS + 50);
    expect(upgradeBtn).toBeDisabled();
    expect(upgradeBtn).toHaveAttribute("data-approval-expand-guard", "active");
    expect(upgradeBtn).toHaveAttribute(
      "title",
      "Expand to review full details before approving",
    );
    fireEvent.click(upgradeBtn);
    expect(onDecision).not.toHaveBeenCalled();

    // Expand details -> unlocks cleanly and submits remember=true approval.
    fireEvent.click(screen.getByTestId("approval-expand-to-review-btn"));
    expect(upgradeBtn).toBeEnabled();
    expect(upgradeBtn).not.toHaveAttribute("title");
    fireEvent.click(upgradeBtn);
    expect(onDecision).toHaveBeenCalledWith(
      expect.objectContaining({
        decision: "approve",
        remember: true,
        requestId: "dec_grad_1",
      }),
    );
  });

  it("P2-1 & P2-2: skips DOM observers when idle and keeps outbound draft unlocked after editing and returning to preview", async () => {
    vi.useFakeTimers();

    // P2-1: Zero focusin listeners / MutationObserver when room has no pending approvals.
    const observeSpy = vi.spyOn(MutationObserver.prototype, "observe");
    const addDocListenerSpy = vi.spyOn(document, "addEventListener");
    const idleView = render(
      <StrictMode>
        <ApprovalKeyboardHost roomId="room_idle" tenantId="tenant_1">
          <div data-testid="idle-room">No pending cards</div>
        </ApprovalKeyboardHost>
      </StrictMode>,
    );
    expect(observeSpy).not.toHaveBeenCalled();
    expect(
      addDocListenerSpy.mock.calls.filter(([type]) => type === "focusin"),
    ).toHaveLength(0);
    idleView.unmount();
    observeSpy.mockRestore();
    addDocListenerSpy.mockRestore();

    // P2-2: Editing a long outbound draft marks payload reviewed so returning to preview keeps Send unlocked.
    render(
      <StrictMode>
        <ApprovalKeyboardHost roomId="room_p22" tenantId="tenant_1">
          <RoomMessageCard
            card={makeLongOutboundDraftCard({ decision_id: "dec_p22" })}
            currentActorId={sponsor.id}
            messageId="msg_p22"
            onDecision={vi.fn().mockResolvedValue(undefined)}
            roomId="room_p22"
            tenantId="tenant_1"
          />
        </ApprovalKeyboardHost>
      </StrictMode>,
    );
    await flushLazyCard();
    await flushTimers(APPROVAL_COOLDOWN_MS + 50);

    const sendBtn = screen.getByRole("button", { name: "Send" });
    expect(sendBtn).toBeDisabled();
    expect(screen.getByTestId("approval-expand-guard")).toBeVisible();

    // Enter Edit body, then return to Preview draft -> Send stays UNLOCKED without re-locking!
    fireEvent.click(screen.getByRole("button", { name: "Edit body" }));
    expect(screen.getByTestId("draft-outbound-editor")).toBeVisible();
    expect(sendBtn).toBeEnabled();

    fireEvent.click(screen.getByRole("button", { name: "Preview draft" }));
    expect(screen.queryByTestId("approval-expand-guard")).toBeNull();
    expect(sendBtn).toBeEnabled();
  });

  it("Gate R2: never swallows Enter during 500ms cooldown for non-empty draft, open modal, unrelated input, or focused Don't allow button", async () => {
    vi.useFakeTimers();
    const onDecision = vi.fn().mockResolvedValue(undefined);
    const onSend = vi.fn().mockResolvedValue(true);

    render(
      <StrictMode>
        <ApprovalKeyboardHost roomId="room_r2_cooldown" tenantId="tenant_1">
          <RoomMessageCard
            card={makeShortCommandCard({ decision_id: "dec_r2_cooldown" })}
            currentActorId={sponsor.id}
            messageId="msg_r2_cooldown"
            onDecision={onDecision}
            roomId="room_r2_cooldown"
            tenantId="tenant_1"
          />
          <MessageComposer onSend={onSend} placeholder="Composer R2" />
          <input aria-label="Other search input" type="text" />
        </ApprovalKeyboardHost>
      </StrictMode>,
    );

    await flushLazyCard();
    const approveBtn = screen.getByRole("button", { name: "Allow once" });
    const denyBtn = screen.getByRole("button", { name: "Don't allow" });
    const composer =
      screen.getByPlaceholderText<HTMLTextAreaElement>("Composer R2");
    const otherInput =
      screen.getByLabelText<HTMLInputElement>("Other search input");

    // Verify we are strictly inside the 500ms cooldown window.
    expect(approveBtn).toBeDisabled();
    expect(approveBtn).toHaveAttribute("data-approval-cooldown", "active");

    // 1. Non-empty composer draft: capture host MUST NOT swallow Enter (defaultPrevented === false at textarea, onSend fires).
    fireEvent.change(composer, { target: { value: "Hold on a second" } });
    composer.focus();
    let preventedBeforeComposerHandler: boolean | null = null;
    const captureArrivalCheck = (event: KeyboardEvent) => {
      preventedBeforeComposerHandler = event.defaultPrevented;
    };
    composer.addEventListener("keydown", captureArrivalCheck);
    const nonEmptyEnter = new KeyboardEvent("keydown", {
      bubbles: true,
      cancelable: true,
      key: "Enter",
    });
    await act(async () => {
      composer.dispatchEvent(nonEmptyEnter);
    });
    composer.removeEventListener("keydown", captureArrivalCheck);
    expect(preventedBeforeComposerHandler).toBe(false);
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(onDecision).not.toHaveBeenCalled();

    // Ensure composer is empty for the remaining overlay/focus checks.
    fireEvent.change(composer, { target: { value: "" } });

    // 2. Open role="dialog" aria-modal="true" overlay: Enter MUST NOT be prevented.
    const dialog = document.createElement("div");
    dialog.setAttribute("role", "dialog");
    dialog.setAttribute("aria-modal", "true");
    const dialogButton = document.createElement("button");
    dialogButton.type = "button";
    dialogButton.textContent = "Confirm inside dialog";
    dialog.appendChild(dialogButton);
    document.body.appendChild(dialog);
    dialogButton.focus();
    const dialogEnter = new KeyboardEvent("keydown", {
      bubbles: true,
      cancelable: true,
      key: "Enter",
    });
    dialogButton.dispatchEvent(dialogEnter);
    expect(dialogEnter.defaultPrevented).toBe(false);
    expect(onDecision).not.toHaveBeenCalled();
    dialog.remove();

    // 3. Focus in unrelated <input>: Enter MUST NOT be prevented.
    otherInput.focus();
    const inputEnter = new KeyboardEvent("keydown", {
      bubbles: true,
      cancelable: true,
      key: "Enter",
    });
    otherInput.dispatchEvent(inputEnter);
    expect(inputEnter.defaultPrevented).toBe(false);
    expect(onDecision).not.toHaveBeenCalled();

    // 4. Focus on the "Don't allow" button (native interactive target): Enter MUST NOT be prevented.
    denyBtn.focus();
    const denyEnter = new KeyboardEvent("keydown", {
      bubbles: true,
      cancelable: true,
      key: "Enter",
    });
    denyBtn.dispatchEvent(denyEnter);
    expect(denyEnter.defaultPrevented).toBe(false);
    expect(onDecision).not.toHaveBeenCalled();

    // Sanity check: when composer IS empty & focused with no overlay during cooldown, Enter IS suppressed.
    composer.focus();
    const emptyCooldownEnter = new KeyboardEvent("keydown", {
      bubbles: true,
      cancelable: true,
      key: "Enter",
    });
    composer.dispatchEvent(emptyCooldownEnter);
    expect(emptyCooldownEnter.defaultPrevented).toBe(true);
    expect(onDecision).not.toHaveBeenCalled();
  });

  it("handles null and non-array elements in agent_change.changes and room_creation.initial_message_segments without crashing (#2751)", async () => {
    const agentChangeWithNull = {
      agent_change: {
        action: "update",
        agent_name: "Nova",
        changes: [null, { after: "b", before: "a", field: "prompt" }],
      },
      card_type: "personal_notice",
      decision_id: "dec_agent_null_2751",
      decision_owner: sponsor,
      expires_at: futureIso(),
      intent: "decision_requested",
      kind: "agent_change",
      payload_digest:
        "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      requester: agent,
      status: "pending",
      title: "Update Nova instructions",
      version: 1,
    } as unknown as DecisionMessageCard;

    const agentChangeOnlyNull = {
      ...agentChangeWithNull,
      agent_change: {
        action: "update",
        agent_name: "Nova",
        changes: [null],
      },
      decision_id: "dec_agent_only_null_2751",
    } as unknown as DecisionMessageCard;

    const agentChangeNonArray = {
      ...agentChangeWithNull,
      agent_change: {
        action: "update",
        agent_name: "Nova",
        changes: "malformed",
      },
      decision_id: "dec_agent_non_array_2751",
    } as unknown as DecisionMessageCard;

    const roomCreationWithNull = {
      card_type: "personal_notice",
      decision_id: "dec_room_null_2751",
      decision_owner: sponsor,
      expires_at: futureIso(),
      intent: "decision_requested",
      kind: "room_creation",
      payload_digest:
        "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      requester: agent,
      room_creation: {
        initial_message_segments: [null, { content: "hi", type: "text" }],
        member_ids: [null, sponsor.id],
        name: "Launch Ops",
      },
      status: "pending",
      title: "Create Launch Ops room",
      version: 1,
    } as unknown as DecisionMessageCard;

    const roomCreationOnlyNull = {
      ...roomCreationWithNull,
      decision_id: "dec_room_only_null_2751",
      room_creation: {
        initial_message_segments: [null],
        member_ids: [sponsor.id],
        name: "Empty Ops",
      },
    } as unknown as DecisionMessageCard;

    const roomCreationNonArray = {
      ...roomCreationWithNull,
      decision_id: "dec_room_non_array_2751",
      room_creation: {
        initial_message_segments: "malformed",
        member_ids: "malformed",
        name: "Malformed Ops",
      },
    } as unknown as DecisionMessageCard;

    // Pure detector preserves valid truncation detection and never throws on null/non-array payloads.
    expect(
      detectApprovalPayloadTruncation({
        card: agentChangeWithNull,
        guardedSurface: true,
        isExpanded: false,
      }),
    ).toEqual({
      isTruncatedOrCollapsed: true,
      reason: "collapsed_details",
    });
    expect(
      detectApprovalPayloadTruncation({
        card: agentChangeOnlyNull,
        guardedSurface: true,
        isExpanded: false,
      }),
    ).toEqual({ isTruncatedOrCollapsed: false, reason: "none" });
    expect(
      detectApprovalPayloadTruncation({
        card: agentChangeNonArray,
        guardedSurface: true,
        isExpanded: false,
      }),
    ).toEqual({ isTruncatedOrCollapsed: false, reason: "none" });

    expect(
      detectApprovalPayloadTruncation({
        card: roomCreationWithNull,
        guardedSurface: true,
        isExpanded: false,
      }),
    ).toEqual({
      isTruncatedOrCollapsed: true,
      reason: "collapsed_details",
    });
    expect(
      detectApprovalPayloadTruncation({
        card: roomCreationOnlyNull,
        guardedSurface: true,
        isExpanded: false,
      }),
    ).toEqual({ isTruncatedOrCollapsed: false, reason: "none" });
    expect(
      detectApprovalPayloadTruncation({
        card: roomCreationNonArray,
        guardedSurface: true,
        isExpanded: false,
      }),
    ).toEqual({ isTruncatedOrCollapsed: false, reason: "none" });

    // Full RoomMessageCard rendering in StrictMode (both guarded and non-guarded surfaces).
    const unguardedAgentChange = {
      ...agentChangeWithNull,
      decision_id: "dec_agent_unguarded_2751",
      payload_digest: undefined,
    } as unknown as DecisionMessageCard;
    const unguardedRoomCreation = {
      ...roomCreationWithNull,
      decision_id: "dec_room_unguarded_2751",
      payload_digest: undefined,
    } as unknown as DecisionMessageCard;

    render(
      <StrictMode>
        <ApprovalKeyboardHost roomId="room_2751" tenantId="tenant_1">
          <RoomMessageCard
            card={agentChangeWithNull}
            currentActorId={sponsor.id}
            messageId="msg_agent_guarded_2751"
            onDecision={vi.fn().mockResolvedValue(undefined)}
            roomId="room_2751"
            tenantId="tenant_1"
          />
          <RoomMessageCard
            card={unguardedAgentChange}
            currentActorId={sponsor.id}
            messageId="msg_agent_unguarded_2751"
            onDecision={vi.fn().mockResolvedValue(undefined)}
            roomId="room_2751"
            tenantId="tenant_1"
          />
          <RoomMessageCard
            card={roomCreationWithNull}
            currentActorId={sponsor.id}
            messageId="msg_room_guarded_2751"
            onDecision={vi.fn().mockResolvedValue(undefined)}
            roomId="room_2751"
            tenantId="tenant_1"
          />
          <RoomMessageCard
            actorDisplayNames={{ [sponsor.id]: sponsor.display_name }}
            card={unguardedRoomCreation}
            currentActorId={sponsor.id}
            messageId="msg_room_unguarded_2751"
            onDecision={vi.fn().mockResolvedValue(undefined)}
            roomId="room_2751"
            tenantId="tenant_1"
          />
        </ApprovalKeyboardHost>
      </StrictMode>,
    );

    await flushLazyCard();
    expect(screen.getAllByText(/Nova/i).length).toBeGreaterThan(0);
    expect(screen.getByText("hi")).toBeVisible();
  });
});
