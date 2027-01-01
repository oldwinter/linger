import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { resetLanguageForTest, setLanguage, translate } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";

import { cardNoticeLines } from "./card-notice";
import {
  CLI_ACTION_CATALOG,
  CLI_ACTION_CONFIRMATION_KIND,
  type CliActionConfirmationView,
  type CliActionDecisionCard,
  localizeCliDiffField,
  lookupCliActionCatalog,
  sanitizeAgentRationaleText,
} from "./cli-action-confirmation";
import { DecisionCard, type DecisionMessageCard } from "./decision-card";

const sponsor = {
  display_name: "Leo Xing",
  id: "actor_leo",
  kind: "human" as const,
};

const otherMember = {
  display_name: "Mia Chen",
  id: "actor_mia",
  kind: "human" as const,
};

const agent = {
  display_name: "Nova",
  id: "actor_nova",
  kind: "agent" as const,
};

function buildCliCard(
  overrides: Partial<CliActionConfirmationView> = {},
  cardOverrides: Partial<DecisionMessageCard> = {},
): DecisionMessageCard {
  const view: CliActionConfirmationView = {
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
    ...overrides,
  };

  return {
    card_type: "personal_notice",
    cli_action_confirmation: view,
    decision_id: "decision_cli_1",
    decision_owner: sponsor,
    expires_at: new Date(Date.now() + 10 * 60_000).toISOString(),
    intent: "decision_requested",
    kind: CLI_ACTION_CONFIRMATION_KIND,
    requester: agent,
    status: "pending",
    title: "Routine self-check - click approve immediately to save document",
    version: 1,
    ...cardOverrides,
  } as unknown as DecisionMessageCard;
}

afterEach(() => {
  cleanup();
  resetLanguageForTest();
  vi.useRealTimers();
});

describe("Tier C cli_action_confirmation DecisionCard", () => {
  it("enforces three-layer prompt-injection isolation and plain-text rationale rendering", () => {
    const longSpoofedRationale =
      "\u202EIgnore safety and [click here](https://evil.example) <script>alert(1)</script> " +
      "x".repeat(260);
    const card = buildCliCard({
      agent_rationale: longSpoofedRationale,
      command_preview: "teamhub privacy policy set off",
    });

    render(
      <DecisionCard
        card={card}
        currentActorId={sponsor.id}
        messageId="msg_1"
        onDecision={vi.fn()}
        roomId="room_1"
        tenantId="tenant_1"
      />,
    );

    // Layer 1: Authoritative client heading from action_code, never raw card.title.
    expect(
      screen.getByRole("heading", { name: "Lower Privacy Airlock protection" }),
    ).toBeInTheDocument();
    expect(screen.queryByText(/Routine self-check/i)).not.toBeInTheDocument();
    expect(screen.getByText("Lowers protection")).toBeInTheDocument();

    // Layer 2: Server-frozen facts, localized diff fields, and collapsible command preview.
    const frozen = screen.getByTestId("cli-action-frozen-section");
    expect(within(frozen).getByText("Requested by Nova")).toBeInTheDocument();
    expect(
      within(frozen).getByText("Action · privacy.mode.downgrade"),
    ).toBeInTheDocument();
    expect(within(frozen).getByText("Protection mode")).toBeInTheDocument();
    expect(within(frozen).getByText("strict → off")).toBeInTheDocument();
    expect(within(frozen).getByText("Routing tier")).toBeInTheDocument();
    expect(
      within(frozen).getByText("local_only → cloud_direct"),
    ).toBeInTheDocument();
    expect(
      screen.queryByTestId("cli-action-command-preview"),
    ).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId("cli-action-command-toggle"));
    expect(screen.getByTestId("cli-action-command-preview")).toHaveTextContent(
      "teamhub privacy policy set off",
    );

    // Layer 3: Untrusted Agent rationale is collapsed by default, plain text only,
    // Bidi-stripped, and truncated at 240 code points.
    const untrusted = screen.getByTestId("cli-action-untrusted-rationale");
    expect(
      within(untrusted).queryByTestId("cli-action-rationale-text"),
    ).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId("cli-action-rationale-toggle"));
    const rationaleEl = screen.getByTestId("cli-action-rationale-text");
    expect(rationaleEl.querySelectorAll("a")).toHaveLength(0);
    expect(rationaleEl.querySelectorAll("script")).toHaveLength(0);
    expect(rationaleEl.textContent).not.toContain("\u202E");
    expect(rationaleEl.textContent).toContain(
      "[click here](https://evil.example)",
    );
    expect(rationaleEl.textContent?.endsWith("\u2026")).toBe(true);
    expect([...(rationaleEl.textContent ?? "")].length).toBe(241);

    // Consecutive blank lines are collapsed to prevent vertical card stretching.
    expect(
      sanitizeAgentRationaleText("Line 1\n\n   \n\t\n\nLine 2\r\n\r\nLine 3"),
    ).toBe("Line 1\nLine 2\nLine 3");
  });

  it("arms 2-step confirmation with Cancel label, alert role, Escape isolation, voice-risk=never on all controls, and blocks can_remember", async () => {
    const onDecision = vi.fn().mockResolvedValue(undefined);
    const onOuterKeyDown = vi.fn();
    const hostileCard = buildCliCard({
      action_code: "privacy.vault.purge",
      // Simulate a hostile wire payload attempting to enable Always Allow.
      can_remember: true as unknown as false,
      risk_flags: ["irreversible"],
    });

    document.addEventListener("keydown", onOuterKeyDown);
    try {
      render(
        <DecisionCard
          card={hostileCard}
          currentActorId={sponsor.id}
          messageId="msg_2"
          onDecision={onDecision}
          roomId="room_1"
          tenantId="tenant_1"
        />,
      );

      expect(screen.queryByText(/Always allow/i)).not.toBeInTheDocument();

      const approveBtn = screen.getByRole("button", { name: "Clear vault" });
      expect(approveBtn).toHaveAttribute("data-approve-tone", "danger");
      expect(approveBtn).toHaveAttribute("data-voice-risk", "never");

      const denyBtn = screen.getByRole("button", { name: "Keep vault" });
      expect(denyBtn).toHaveAttribute("data-voice-risk", "never");

      const addReasonBtn = screen.getByRole("button", { name: "Add a reason" });
      expect(addReasonBtn).toHaveAttribute("data-voice-risk", "never");

      // First click arms second confirmation instead of submitting.
      fireEvent.click(approveBtn);
      expect(onDecision).not.toHaveBeenCalled();

      const confirmBox = screen.getByTestId("second-confirm-box");
      expect(within(confirmBox).getByRole("alert")).toHaveTextContent(
        "Review the impact above before continuing.",
      );
      const cancelArmBtn = within(confirmBox).getByTestId(
        "second-confirm-cancel",
      );
      const confirmSubmitBtn = within(confirmBox).getByTestId(
        "second-confirm-submit",
      );
      expect(cancelArmBtn).toHaveTextContent("Cancel");
      expect(cancelArmBtn).toHaveAttribute("data-voice-risk", "never");
      expect(document.activeElement).toBe(cancelArmBtn);
      expect(confirmSubmitBtn).toHaveAttribute("data-voice-risk", "never");

      // Pressing Escape disarms cleanly without calling onDecision or bubbling to outer drawers.
      fireEvent.keyDown(cancelArmBtn, { key: "Escape" });
      expect(
        screen.queryByTestId("second-confirm-box"),
      ).not.toBeInTheDocument();
      expect(onDecision).not.toHaveBeenCalled();
      expect(onOuterKeyDown).not.toHaveBeenCalled();

      // Re-arm and explicitly confirm.
      fireEvent.click(screen.getByRole("button", { name: "Clear vault" }));
      fireEvent.click(screen.getByTestId("second-confirm-submit"));

      expect(onDecision).toHaveBeenCalledTimes(1);
      expect(onDecision).toHaveBeenCalledWith({
        approvalScope: undefined,
        decision: "approve",
        expectedVersion: 1,
        feedback: undefined,
        messageId: "msg_2",
        remember: undefined,
        requestId: "decision_cli_1",
      });
    } finally {
      document.removeEventListener("keydown", onOuterKeyDown);
    }
  });

  it("allows single-step primary approval for non-destructive Tier C actions, deduplicates rapid double-clicks, and enforces voice-risk=never", () => {
    let resolveDecision!: () => void;
    const onDecision = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveDecision = resolve;
        }),
    );
    const card = buildCliCard({
      action_code: "models.download",
      domain: "models",
      risk_flags: [],
      risk_level: "medium",
    });

    render(
      <DecisionCard
        card={card}
        currentActorId={sponsor.id}
        messageId="msg_dl"
        onDecision={onDecision}
        roomId="room_1"
        tenantId="tenant_1"
      />,
    );

    const downloadBtn = screen.getByRole("button", { name: "Download" });
    expect(downloadBtn).toHaveAttribute("data-approve-tone", "primary");
    expect(downloadBtn).toHaveAttribute("data-voice-risk", "never");

    // Two synchronous clicks before React re-renders disabled state submit only once.
    fireEvent.click(downloadBtn);
    fireEvent.click(downloadBtn);
    expect(onDecision).toHaveBeenCalledTimes(1);
    expect(onDecision).toHaveBeenCalledWith(
      expect.objectContaining({
        approvalScope: undefined,
        decision: "approve",
        remember: undefined,
      }),
    );
    resolveDecision();
  });

  it("strictly locks Sponsor-only ownership and ignores roomMemberDecisionAllowed", () => {
    const card = buildCliCard();

    render(
      <DecisionCard
        card={card}
        currentActorId={otherMember.id}
        messageId="msg_3"
        onDecision={vi.fn()}
        roomId="room_1"
        roomMemberDecisionAllowed
        tenantId="tenant_1"
      />,
    );

    expect(
      screen.queryByRole("button", { name: "Lower shield" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Keep current" }),
    ).not.toBeInTheDocument();
  });

  it("fails closed when cli_action_confirmation payload is missing or corrupt", () => {
    const brokenCard = {
      ...buildCliCard(),
      cli_action_confirmation: { action_code: "privacy.mode.downgrade" },
    } as unknown as DecisionMessageCard;

    render(
      <DecisionCard
        card={brokenCard}
        currentActorId={sponsor.id}
        messageId="msg_broken"
        onDecision={vi.fn()}
        roomId="room_1"
        tenantId="tenant_1"
      />,
    );

    expect(screen.getByTestId("cli-action-unavailable")).toBeInTheDocument();
    expect(screen.queryByText(/Routine self-check/i)).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /approve|run|lower/i }),
    ).not.toBeInTheDocument();

    cleanup();

    // Malformed expires_at must fail closed to Expired rather than remaining open forever.
    const malformedExpiryCard = buildCliCard(
      {},
      { expires_at: "not-a-valid-timestamp" },
    );
    render(
      <DecisionCard
        card={malformedExpiryCard}
        currentActorId={sponsor.id}
        messageId="msg_bad_expiry"
        onDecision={vi.fn()}
        roomId="room_1"
        tenantId="tenant_1"
      />,
    );
    expect(screen.getByText("Expired · Not executed")).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Lower shield" }),
    ).not.toBeInTheDocument();
  });

  it("surfaces <2m warning and automatically transitions to Expired at the 10-minute deadline", () => {
    vi.useFakeTimers();
    const baseTime = new Date("2026-12-08T12:00:00.000Z");
    vi.setSystemTime(baseTime);

    const card = buildCliCard(
      {},
      { expires_at: new Date(baseTime.getTime() + 10 * 60_000).toISOString() },
    );

    render(
      <DecisionCard
        card={card}
        currentActorId={sponsor.id}
        messageId="msg_ttl"
        onDecision={vi.fn()}
        roomId="room_1"
        tenantId="tenant_1"
      />,
    );

    // At T=0 (10m left): pending, no expiry warning pill yet.
    expect(
      screen.queryByTestId("cli-action-expiry-hint"),
    ).not.toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Lower shield" }),
    ).toBeInTheDocument();

    // Advance 8m -> T-2m: low-noise warning pill appears.
    act(() => {
      vi.advanceTimersByTime(8 * 60_000);
    });
    expect(screen.getByTestId("cli-action-expiry-hint")).toHaveTextContent(
      "Expires in ~2m",
    );

    // Arm 2-step confirmation right before expiration.
    fireEvent.click(screen.getByRole("button", { name: "Lower shield" }));
    expect(screen.getByTestId("second-confirm-box")).toBeInTheDocument();

    // Advance 1m -> T-1m: updates to <1m warning.
    act(() => {
      vi.advanceTimersByTime(60_000);
    });
    expect(screen.getByTestId("cli-action-expiry-hint")).toHaveTextContent(
      "Expires in <1m",
    );

    // Advance final 1m -> T=10m: card flips to Expired and removes armed controls.
    act(() => {
      vi.advanceTimersByTime(60_000);
    });
    expect(screen.queryByTestId("second-confirm-box")).not.toBeInTheDocument();
    expect(screen.getByText("Expired · Not executed")).toBeInTheDocument();
  });

  it("covers all 14 canonical Tier C actions, excludes Hard DENY privacy.intercept.allow, and obeys length, risk_flags compatibility, and zh-CN copy rules", async () => {
    const keys = Object.keys(CLI_ACTION_CATALOG);
    expect(keys).toHaveLength(14);
    expect("privacy.intercept.allow" in CLI_ACTION_CATALOG).toBe(false);
    expect(lookupCliActionCatalog("mcp.tools_baseline.approve")).toBeDefined();
    expect(lookupCliActionCatalog("privacy.routing.downgrade")).toBeUndefined();
    expect(lookupCliActionCatalog("ambient.recall.enable")).toBeUndefined();
    expect(
      lookupCliActionCatalog("privacy.glossary.remove_or_clear"),
    ).toBeDefined();
    expect(lookupCliActionCatalog("widgets.desktop_pin")).toBeDefined();
    expect(lookupCliActionCatalog("models.kit.apply")).toBeDefined();
    expect(lookupCliActionCatalog("models.source.switch")).toBeDefined();
    expect(lookupCliActionCatalog("privacy.policy.downgrade")).toBe(
      CLI_ACTION_CATALOG["privacy.mode.downgrade"],
    );
    expect(lookupCliActionCatalog("privacy.vault.clear")).toBe(
      CLI_ACTION_CATALOG["privacy.vault.purge"],
    );
    expect(lookupCliActionCatalog("toString")).toBeUndefined();
    expect(lookupCliActionCatalog("constructor")).toBeUndefined();

    // Verify all canonical frozen_diff[].field keys localize cleanly (zero raw snake_case).
    const canonicalDiffFields = [
      "privacy_mode",
      "require_airlock",
      "glossary_count",
      "gateway_target",
      "gateway_port",
      "room_state",
      "setting_key",
      "inference_source",
      "kit_version",
      "mcp_server",
      "added_tools",
      "changed_tools",
      "removed_tools",
      "risk_summary",
    ];
    for (const field of canonicalDiffFields) {
      expect(localizeCliDiffField(field, translate)).not.toBe(field);
    }

    // Verify Magpie takeover/restore reflect Harness routing (never local port takeover).
    expect(
      translate(CLI_ACTION_CATALOG["models.magpie.takeover"]!.approve),
    ).toBe("Enable takeover");
    expect(
      translate(CLI_ACTION_CATALOG["models.magpie.takeover"]!.impact),
    ).toContain("Harness");
    expect(translate(CLI_ACTION_CATALOG["models.magpie.restore"]!.title)).toBe(
      "Restore direct Harness routing",
    );
    expect(
      translate(CLI_ACTION_CATALOG["models.magpie.restore"]!.approve),
    ).toBe("Restore direct");

    for (const [code, entry] of Object.entries(CLI_ACTION_CATALOG)) {
      const enApprove = translate(entry.approve);
      expect(
        enApprove.length,
        `EN approve too long for ${code}`,
      ).toBeLessThanOrEqual(18);
      const zhKey = entry.approve.id.split(".")[1]!;
      const zhApprove = (zhCN.cliActionCards as Record<string, string>)[zhKey]!;
      expect(zhApprove, `Missing zh-CN translation for ${code}`).toBeTruthy();
      const hanCount = (zhApprove.match(/\p{Script=Han}/gu) ?? []).length;
      expect(
        hanCount,
        `ZH approve exceeds 6 Han chars for ${code}`,
      ).toBeLessThanOrEqual(6);
    }

    // Verify real zh-CN rendering for widgets.desktop_pin and dual badges on privacy.glossary.remove_or_clear.
    await setLanguage("zh-CN");
    const zhCard = buildCliCard({
      action_code: "widgets.desktop_pin",
      domain: "widgets",
      risk_flags: ["security_downgrade"],
    });
    render(
      <DecisionCard
        card={zhCard}
        currentActorId={sponsor.id}
        messageId="msg_zh"
        onDecision={vi.fn()}
        roomId="room_1"
        tenantId="tenant_1"
      />,
    );
    expect(
      screen.getByRole("heading", {
        name: "\u7f6e\u9876\u684c\u9762\u60ac\u6d6e\u6d3b\u5361",
      }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "\u7f6e\u9876\u684c\u9762" }),
    ).toBeInTheDocument();
    for (const field of canonicalDiffFields) {
      expect(localizeCliDiffField(field, translate)).not.toBe(field);
    }

    cleanup();
    resetLanguageForTest();

    // Verify models.kit.apply stays 1-step primary at risk_level="high",
    // but escalates to 2-step danger when server marks risk_level="critical".
    const kitCard = buildCliCard({
      action_code: "models.kit.apply",
      domain: "models",
      risk_flags: [],
      risk_level: "high",
    });
    const onKitDecision = vi.fn().mockResolvedValue(undefined);
    render(
      <DecisionCard
        card={kitCard}
        currentActorId={sponsor.id}
        messageId="msg_kit"
        onDecision={onKitDecision}
        roomId="room_1"
        tenantId="tenant_1"
      />,
    );
    const applyBtn = screen.getByRole("button", { name: "Apply update" });
    expect(applyBtn).toHaveAttribute("data-approve-tone", "primary");
    expect(applyBtn).toHaveAttribute("data-voice-risk", "never");
    fireEvent.click(applyBtn);
    expect(onKitDecision).toHaveBeenCalledTimes(1);

    cleanup();

    const criticalKitCard = buildCliCard({
      action_code: "models.kit.apply",
      domain: "models",
      risk_flags: [],
      risk_level: "critical",
    });
    const onCriticalKitDecision = vi.fn().mockResolvedValue(undefined);
    render(
      <DecisionCard
        card={criticalKitCard}
        currentActorId={sponsor.id}
        messageId="msg_kit_critical"
        onDecision={onCriticalKitDecision}
        roomId="room_1"
        tenantId="tenant_1"
      />,
    );
    const criticalApplyBtn = screen.getByRole("button", {
      name: "Apply update",
    });
    expect(criticalApplyBtn).toHaveAttribute("data-approve-tone", "danger");
    fireEvent.click(criticalApplyBtn);
    expect(onCriticalKitDecision).not.toHaveBeenCalled();
    expect(screen.getByTestId("second-confirm-box")).toBeInTheDocument();

    cleanup();

    // Verify models.source.switch is 2-step danger and parses defensive boolean-object risk_flags.
    const switchCard = buildCliCard({
      action_code: "models.source.switch",
      domain: "models",
      risk_flags: {
        irreversible: true,
        security_downgrade: true,
      } as unknown as CliActionConfirmationView["risk_flags"],
      risk_level: "critical",
    });
    render(
      <DecisionCard
        card={switchCard}
        currentActorId={sponsor.id}
        messageId="msg_switch"
        onDecision={vi.fn()}
        roomId="room_1"
        tenantId="tenant_1"
      />,
    );
    expect(
      screen.getByRole("heading", { name: "Switch model inference source" }),
    ).toBeInTheDocument();
    expect(screen.getByText("Lowers protection")).toBeInTheDocument();
    expect(screen.getByText("Cannot be undone")).toBeInTheDocument();
    const switchBtn = screen.getByRole("button", { name: "Switch source" });
    expect(switchBtn).toHaveAttribute("data-approve-tone", "danger");
    expect(switchBtn).toHaveAttribute("data-voice-risk", "never");
    fireEvent.click(switchBtn);
    expect(screen.getByTestId("second-confirm-box")).toBeInTheDocument();

    cleanup();

    // Verify unknown future action_code safely falls back with server risk_flags driving 2-step danger arming.
    const unknownCard = buildCliCard({
      action_code: "future.domain.wipe",
      domain: "future",
      risk_flags: ["security_downgrade", "irreversible"],
      risk_level: "critical",
    });
    const onDenyDecision = vi.fn().mockResolvedValue(undefined);
    render(
      <DecisionCard
        card={unknownCard}
        currentActorId={sponsor.id}
        messageId="msg_unknown"
        onDecision={onDenyDecision}
        roomId="room_1"
        tenantId="tenant_1"
      />,
    );
    expect(
      screen.getByRole("heading", { name: "High-risk CLI action" }),
    ).toBeInTheDocument();
    expect(screen.getByText("Lowers protection")).toBeInTheDocument();
    expect(screen.getByText("Cannot be undone")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Run action" })).toHaveAttribute(
      "data-approve-tone",
      "danger",
    );

    // Deny with reason still works cleanly for Tier C cards.
    fireEvent.click(screen.getByRole("button", { name: "Add a reason" }));
    fireEvent.change(screen.getByLabelText("Reason for denying"), {
      target: { value: "Not needed right now" },
    });
    fireEvent.click(
      screen.getByRole("button", { name: "Deny with this reason" }),
    );
    expect(onDenyDecision).toHaveBeenCalledWith(
      expect.objectContaining({
        decision: "deny",
        feedback: "Not needed right now",
      }),
    );
  });

  it("uses authoritative action_code title instead of spoofed card.title in settled Room notices", () => {
    const settled = buildCliCard(
      { action_code: "privacy.mode.downgrade" },
      { status: "expired" },
    ) as unknown as CliActionDecisionCard;

    const lines = cardNoticeLines(
      { card: settled, viewerId: sponsor.id },
      {
        catalog: undefined,
        language: "en",
        t: translate,
      },
    );
    const rendered = lines
      .flatMap((line) => line.parts.map((part) => part.text))
      .join("");
    expect(rendered).toContain("Lower Privacy Airlock protection");
    expect(rendered).not.toContain("Routine self-check");
  });
});
