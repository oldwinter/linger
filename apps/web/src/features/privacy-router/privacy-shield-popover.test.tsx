import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import privacyPausedBadgeZhCN from "@/i18n/locales/lingerx/privacy-paused-badge-lingerx.zh-CN.json";
import zhCN from "@/i18n/locales/zh-CN.json";

import type {
  GlossaryEntry,
  PendingAirlockDecision,
  PrivacyClassifierStatus,
  PrivacyPolicyState,
  SessionAuditSummary,
} from "./api";
import { PrivacyAirlockSettingsPanel } from "./privacy-shield-popover";

afterEach(() => {
  cleanup();
  resetLanguageForTest();
});

function sampleAudit(): SessionAuditSummary {
  return {
    session_id: "sess-alpha",
    total_requests: 6,
    pseudonymized_count: 4,
    blocked_count: 1,
    allowed_count: 1,
    total_masked: 7,
    total_rehydrated: 5,
    entity_counts: {
      API_KEY: 2,
      EMAIL: 3,
      INTERNAL_IP: 1,
      COMPANY: 1,
    },
    last_activity: "2026-12-02T16:00:00Z",
  };
}

function samplePolicy(): PrivacyPolicyState {
  return {
    mode: "standard",
    block_categories: ["PRIVATE_KEY", "CONTRACT", "SOURCE_CODE"],
    max_high_risk_before_block: 0,
    local_classifier_enabled: true,
    classifier_engine: "hot_llm",
  };
}

function sampleClassifierStatus(): PrivacyClassifierStatus {
  return {
    active_engine: "hot_llm",
    hot_llm_available: true,
    hot_llm_model: "qwen3-8b-mlx",
  };
}

function sampleGlossary(): GlossaryEntry[] {
  return [
    { term: "Project Nightingale", category: "COMPANY", whole_word: true },
  ];
}

function samplePendingDecision(): PendingAirlockDecision {
  return {
    decision_id: "dec-1",
    session_id: "sess-alpha",
    endpoint: "/v1/messages",
    reason: "blocked_category:PRIVATE_KEY",
    entity_counts: { PRIVATE_KEY: 1 },
    choices: ["pseudonymize_and_send", "fallback_local", "abort"],
    created_at: "2026-12-02T16:01:00Z",
  };
}

describe("PrivacyAirlockSettingsPanel", () => {
  it("renders session audit category counts, requires confirm before vault purge, and supports hot local model semantic toggle", () => {
    const onPurgeSession = vi.fn();
    const onLocalClassifierChange = vi.fn();
    render(
      <PrivacyAirlockSettingsPanel
        classifierStatus={sampleClassifierStatus()}
        glossary={sampleGlossary()}
        onLocalClassifierChange={onLocalClassifierChange}
        onPolicyModeChange={vi.fn()}
        onPurgeSession={onPurgeSession}
        onUpdateGlossary={vi.fn()}
        pendingDecisions={[]}
        policy={samplePolicy()}
        sessionAudit={sampleAudit()}
      />,
    );

    expect(screen.getByText("7 masked · 5 restored")).toBeInTheDocument();
    expect(screen.getByText("API Keys")).toBeInTheDocument();
    expect(screen.getByText("Emails")).toBeInTheDocument();
    expect(screen.getByText("Internal IPs")).toBeInTheDocument();
    expect(screen.getByText(/Hot model ready · qwen3-8b-mlx/)).toBeVisible();

    const hotToggleContainer = document.querySelector(
      "[data-privacy-hot-llm-toggle]",
    ) as HTMLElement;
    fireEvent.click(within(hotToggleContainer).getByRole("button"));
    expect(onLocalClassifierChange).toHaveBeenCalledWith(false);

    fireEvent.click(
      screen.getByRole("button", { name: /Purge session vault/i }),
    );
    expect(onPurgeSession).not.toHaveBeenCalled();

    const confirmDialog = screen.getByRole("dialog", {
      name: "Purge session vault?",
    });
    fireEvent.click(
      within(confirmDialog).getByRole("button", { name: "Cancel" }),
    );
    expect(onPurgeSession).not.toHaveBeenCalled();

    fireEvent.click(
      screen.getByRole("button", { name: /Purge session vault/i }),
    );
    const confirmAgain = screen.getByRole("dialog", {
      name: "Purge session vault?",
    });
    fireEvent.click(
      within(confirmAgain).getByRole("button", { name: "Purge vault" }),
    );
    expect(onPurgeSession).toHaveBeenCalledWith("sess-alpha");
  });

  it("renders pending Decision Card actions and forwards chosen resolution", () => {
    const onSubmitDecision = vi.fn();
    render(
      <PrivacyAirlockSettingsPanel
        glossary={sampleGlossary()}
        onPolicyModeChange={vi.fn()}
        onPurgeSession={vi.fn()}
        onSubmitDecision={onSubmitDecision}
        onUpdateGlossary={vi.fn()}
        pendingDecisions={[samplePendingDecision()]}
        policy={samplePolicy()}
        sessionAudit={sampleAudit()}
      />,
    );

    expect(screen.getByText("Decision required")).toBeInTheDocument();
    expect(screen.getByText("/v1/messages")).toBeInTheDocument();

    fireEvent.click(
      screen.getByRole("button", { name: "Pseudonymize & send" }),
    );
    expect(onSubmitDecision).toHaveBeenCalledWith(
      "dec-1",
      "pseudonymize_and_send",
    );

    fireEvent.click(screen.getByRole("button", { name: "Fallback to local" }));
    expect(onSubmitDecision).toHaveBeenCalledWith("dec-1", "fallback_local");

    fireEvent.click(screen.getByRole("button", { name: "Abort" }));
    expect(onSubmitDecision).toHaveBeenCalledWith("dec-1", "abort");
  });

  it("adds, removes, and undoes custom glossary entries", () => {
    const onUpdateGlossary = vi.fn();
    const { rerender } = render(
      <PrivacyAirlockSettingsPanel
        glossary={sampleGlossary()}
        onPolicyModeChange={vi.fn()}
        onPurgeSession={vi.fn()}
        onUpdateGlossary={onUpdateGlossary}
        pendingDecisions={[]}
        policy={samplePolicy()}
        sessionAudit={sampleAudit()}
      />,
    );

    const input = screen.getByPlaceholderText("e.g. Project Nightingale");
    fireEvent.change(input, { target: { value: "Orion Core" } });
    fireEvent.click(screen.getByRole("button", { name: /Add term/i }));

    expect(onUpdateGlossary).toHaveBeenCalledWith([
      { term: "Project Nightingale", category: "COMPANY", whole_word: true },
      { term: "Orion Core", category: "COMPANY", whole_word: true },
    ]);

    fireEvent.click(
      screen.getByRole("button", {
        name: "Remove glossary term Project Nightingale",
      }),
    );
    expect(onUpdateGlossary).toHaveBeenLastCalledWith([]);

    rerender(
      <PrivacyAirlockSettingsPanel
        glossary={[]}
        onPolicyModeChange={vi.fn()}
        onPurgeSession={vi.fn()}
        onUpdateGlossary={onUpdateGlossary}
        pendingDecisions={[]}
        policy={samplePolicy()}
        sessionAudit={sampleAudit()}
      />,
    );

    const undoBanner = document.querySelector("[data-privacy-glossary-undo]");
    expect(undoBanner).not.toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    expect(onUpdateGlossary).toHaveBeenLastCalledWith([
      { term: "Project Nightingale", category: "COMPANY", whole_word: true },
    ]);
  });

  it("requires confirmation before downgrading policy to off or permissive", async () => {
    const onPolicyModeChange = vi.fn();
    render(
      <PrivacyAirlockSettingsPanel
        glossary={[]}
        onPolicyModeChange={onPolicyModeChange}
        onPurgeSession={vi.fn()}
        onUpdateGlossary={vi.fn()}
        pendingDecisions={[]}
        policy={samplePolicy()}
        sessionAudit={sampleAudit()}
      />,
    );

    const policySelect = screen.getByRole("combobox", {
      name: "Select privacy airlock policy mode",
    });
    fireEvent.click(policySelect);
    fireEvent.click(
      await screen.findByRole("option", {
        name: "Off (Allow direct passthrough)",
      }),
    );
    expect(onPolicyModeChange).not.toHaveBeenCalled();

    const dialog = screen.getByRole("dialog", {
      name: "Turn off Privacy Airlock?",
    });
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Turn off airlock" }),
    );
    expect(onPolicyModeChange).toHaveBeenCalledWith("off");
  });

  it("renders Chinese copy cleanly when locale is zh-CN", async () => {
    await setLanguage("zh-CN");
    render(
      <PrivacyAirlockSettingsPanel
        glossary={sampleGlossary()}
        onPolicyModeChange={vi.fn()}
        onPurgeSession={vi.fn()}
        onUpdateGlossary={vi.fn()}
        pendingDecisions={[]}
        policy={samplePolicy()}
        sessionAudit={sampleAudit()}
      />,
    );

    expect(
      screen.getByText(zhCN.privacyRouter.glossaryHeading),
    ).toBeInTheDocument();
  });

  it.each(["en", "zh-CN"] as const)(
    "shows paused audit notice when policy mode is off and preserves empty notice when active (%s)",
    async (lang) => {
      if (lang === "zh-CN") {
        await setLanguage("zh-CN");
      }
      const emptyAudit: SessionAuditSummary = {
        ...sampleAudit(),
        total_masked: 0,
        total_rehydrated: 0,
        entity_counts: {},
      };
      const expectedPausedText =
        lang === "zh-CN"
          ? zhCN.privacyRouter.policyDescOff
          : "Protection paused. Content is sent as-is until you turn protection back on.";
      const expectedEmptyText =
        lang === "zh-CN"
          ? zhCN.privacyRouter.shieldNoEntities
          : "No sensitive entities masked in this session yet.";

      const { rerender } = render(
        <PrivacyAirlockSettingsPanel
          glossary={[]}
          onPolicyModeChange={vi.fn()}
          onPurgeSession={vi.fn()}
          onUpdateGlossary={vi.fn()}
          pendingDecisions={[]}
          policy={{ ...samplePolicy(), mode: "off" }}
          sessionAudit={emptyAudit}
        />,
      );

      expect(screen.getByText(expectedPausedText)).toBeVisible();
      expect(screen.queryByText(expectedEmptyText)).toBeNull();

      rerender(
        <PrivacyAirlockSettingsPanel
          glossary={[]}
          onPolicyModeChange={vi.fn()}
          onPurgeSession={vi.fn()}
          onUpdateGlossary={vi.fn()}
          pendingDecisions={[]}
          policy={{ ...samplePolicy(), mode: "standard" }}
          sessionAudit={emptyAudit}
        />,
      );

      expect(screen.getByText(expectedEmptyText)).toBeVisible();
      expect(screen.queryByText(expectedPausedText)).toBeNull();
    },
  );

  it.each(["en", "zh-CN"] as const)(
    "exposes localized accessible name and aria-pressed on hot local model semantic toggle across on, off, and disabled states (%s)",
    async (lang) => {
      if (lang === "zh-CN") {
        await setLanguage("zh-CN");
      }
      const expectedLabel =
        lang === "zh-CN"
          ? zhCN.privacyRouter.localClassifierLabel
          : "Hot local model semantic check";
      const expectedOnText =
        lang === "zh-CN" ? zhCN.privacyRouter.localClassifierOn : "On";
      const expectedOffText =
        lang === "zh-CN" ? zhCN.privacyRouter.localClassifierOff : "Off";

      const { rerender } = render(
        <PrivacyAirlockSettingsPanel
          classifierStatus={sampleClassifierStatus()}
          glossary={[]}
          onLocalClassifierChange={vi.fn()}
          onPolicyModeChange={vi.fn()}
          onPurgeSession={vi.fn()}
          onUpdateGlossary={vi.fn()}
          pendingDecisions={[]}
          policy={{
            ...samplePolicy(),
            mode: "standard",
            local_classifier_enabled: true,
            classifier_engine: "hot_llm",
          }}
          sessionAudit={sampleAudit()}
        />,
      );

      const onToggle = screen.getByRole("button", { name: expectedLabel });
      expect(onToggle).toHaveTextContent(expectedOnText);
      expect(onToggle).toHaveAttribute("aria-pressed", "true");
      expect(onToggle).toBeEnabled();

      rerender(
        <PrivacyAirlockSettingsPanel
          classifierStatus={sampleClassifierStatus()}
          glossary={[]}
          onLocalClassifierChange={vi.fn()}
          onPolicyModeChange={vi.fn()}
          onPurgeSession={vi.fn()}
          onUpdateGlossary={vi.fn()}
          pendingDecisions={[]}
          policy={{
            ...samplePolicy(),
            mode: "standard",
            local_classifier_enabled: false,
            classifier_engine: "l1_only",
          }}
          sessionAudit={sampleAudit()}
        />,
      );

      const offToggle = screen.getByRole("button", { name: expectedLabel });
      expect(offToggle).toHaveTextContent(expectedOffText);
      expect(offToggle).toHaveAttribute("aria-pressed", "false");
      expect(offToggle).toBeEnabled();

      rerender(
        <PrivacyAirlockSettingsPanel
          classifierStatus={sampleClassifierStatus()}
          glossary={[]}
          onLocalClassifierChange={vi.fn()}
          onPolicyModeChange={vi.fn()}
          onPurgeSession={vi.fn()}
          onUpdateGlossary={vi.fn()}
          pendingDecisions={[]}
          policy={{
            ...samplePolicy(),
            mode: "off",
            local_classifier_enabled: true,
            classifier_engine: "hot_llm",
          }}
          sessionAudit={sampleAudit()}
        />,
      );

      const disabledToggle = screen.getByRole("button", {
        name: expectedLabel,
      });
      expect(disabledToggle).toHaveTextContent(expectedOnText);
      expect(disabledToggle).toHaveAttribute("aria-pressed", "true");
      expect(disabledToggle).toBeDisabled();
    },
  );

  it.each(["en", "zh-CN"] as const)(
    "shows neutral paused hot-model badge instead of L1 rules active or ready when policy mode is off (%s)",
    async (lang) => {
      if (lang === "zh-CN") {
        await setLanguage("zh-CN");
      }
      const expectedPausedBadge =
        lang === "zh-CN"
          ? privacyPausedBadgeZhCN.privacyPausedBadgeLingerx.hotLlmPausedBadge
          : "Protection paused";
      const expectedColdBadge =
        lang === "zh-CN"
          ? zhCN.privacyRouter.hotLlmColdBadge
          : "No hot model loaded · L1 rules active";
      const expectedReadyBadge =
        lang === "zh-CN"
          ? zhCN.privacyRouter.hotLlmReadyBadge.replace(
              "{model}",
              "qwen3-8b-mlx",
            )
          : "Hot model ready · qwen3-8b-mlx";

      const coldStatus: PrivacyClassifierStatus = {
        active_engine: "l1_only",
        hot_llm_available: false,
      };
      const readyStatus = sampleClassifierStatus();

      const { rerender } = render(
        <PrivacyAirlockSettingsPanel
          classifierStatus={coldStatus}
          glossary={[]}
          onLocalClassifierChange={vi.fn()}
          onPolicyModeChange={vi.fn()}
          onPurgeSession={vi.fn()}
          onUpdateGlossary={vi.fn()}
          pendingDecisions={[]}
          policy={{ ...samplePolicy(), mode: "off" }}
          sessionAudit={sampleAudit()}
        />,
      );

      const getHotBadge = () =>
        document.querySelector(
          "[data-privacy-hot-llm-toggle] .town-badge",
        ) as HTMLElement;

      expect(getHotBadge()).toHaveTextContent(expectedPausedBadge);
      expect(getHotBadge()).toHaveClass("town-badge-neutral");
      expect(getHotBadge()).not.toHaveClass("town-badge-success");
      expect(screen.queryByText(expectedColdBadge)).toBeNull();

      // Even when a hot local model is loaded in memory, paused mode stays neutral.
      rerender(
        <PrivacyAirlockSettingsPanel
          classifierStatus={readyStatus}
          glossary={[]}
          onLocalClassifierChange={vi.fn()}
          onPolicyModeChange={vi.fn()}
          onPurgeSession={vi.fn()}
          onUpdateGlossary={vi.fn()}
          pendingDecisions={[]}
          policy={{ ...samplePolicy(), mode: "off" }}
          sessionAudit={sampleAudit()}
        />,
      );

      expect(getHotBadge()).toHaveTextContent(expectedPausedBadge);
      expect(getHotBadge()).toHaveClass("town-badge-neutral");
      expect(getHotBadge()).not.toHaveClass("town-badge-success");
      expect(screen.queryByText(expectedReadyBadge)).toBeNull();

      // Restoring active protection restores cold L1 and ready hot-model badges.
      rerender(
        <PrivacyAirlockSettingsPanel
          classifierStatus={coldStatus}
          glossary={[]}
          onLocalClassifierChange={vi.fn()}
          onPolicyModeChange={vi.fn()}
          onPurgeSession={vi.fn()}
          onUpdateGlossary={vi.fn()}
          pendingDecisions={[]}
          policy={{ ...samplePolicy(), mode: "standard" }}
          sessionAudit={sampleAudit()}
        />,
      );

      expect(getHotBadge()).toHaveTextContent(expectedColdBadge);
      expect(getHotBadge()).toHaveClass("town-badge-neutral");

      rerender(
        <PrivacyAirlockSettingsPanel
          classifierStatus={readyStatus}
          glossary={[]}
          onLocalClassifierChange={vi.fn()}
          onPolicyModeChange={vi.fn()}
          onPurgeSession={vi.fn()}
          onUpdateGlossary={vi.fn()}
          pendingDecisions={[]}
          policy={{ ...samplePolicy(), mode: "standard" }}
          sessionAudit={sampleAudit()}
        />,
      );

      expect(getHotBadge()).toHaveTextContent(expectedReadyBadge);
      expect(getHotBadge()).toHaveClass("town-badge-success");
    },
  );

  it.each(["en", "zh-CN"] as const)(
    "replaces green lock volatile notice with neutral paused notice when policy mode is off (%s)",
    async (lang) => {
      if (lang === "zh-CN") {
        await setLanguage("zh-CN");
      }
      const expectedPausedNotice =
        lang === "zh-CN"
          ? privacyPausedBadgeZhCN.privacyPausedBadgeLingerx
              .shieldVolatileNoticePaused
          : "Protection is paused; new requests pass through as-is. Any previously masked session mappings stay strictly in volatile local RAM and are never logged or written to disk.";
      const expectedActiveNotice =
        lang === "zh-CN"
          ? zhCN.privacyRouter.shieldVolatileNotice
          : "Raw secrets stay strictly in volatile local RAM and are never logged or written to disk.";

      const { rerender } = render(
        <PrivacyAirlockSettingsPanel
          glossary={[]}
          onPolicyModeChange={vi.fn()}
          onPurgeSession={vi.fn()}
          onUpdateGlossary={vi.fn()}
          pendingDecisions={[]}
          policy={{ ...samplePolicy(), mode: "off" }}
          sessionAudit={sampleAudit()}
        />,
      );

      const pausedNotice = document.querySelector(
        '[data-privacy-volatile-notice="paused"]',
      ) as HTMLElement;
      expect(pausedNotice).not.toBeNull();
      expect(pausedNotice).toHaveTextContent(expectedPausedNotice);
      expect(screen.queryByText(expectedActiveNotice)).toBeNull();
      const pausedIcon = pausedNotice.querySelector("svg");
      expect(pausedIcon).not.toBeNull();
      expect(pausedIcon).toHaveClass("text-muted-foreground");
      expect(pausedIcon).not.toHaveClass("text-app-success");

      for (const activeMode of ["standard", "strict", "permissive"] as const) {
        rerender(
          <PrivacyAirlockSettingsPanel
            glossary={[]}
            onPolicyModeChange={vi.fn()}
            onPurgeSession={vi.fn()}
            onUpdateGlossary={vi.fn()}
            pendingDecisions={[]}
            policy={{ ...samplePolicy(), mode: activeMode }}
            sessionAudit={sampleAudit()}
          />,
        );

        const activeNotice = document.querySelector(
          '[data-privacy-volatile-notice="active"]',
        ) as HTMLElement;
        expect(activeNotice).not.toBeNull();
        expect(activeNotice).toHaveTextContent(expectedActiveNotice);
        expect(screen.queryByText(expectedPausedNotice)).toBeNull();
        const activeIcon = activeNotice.querySelector("svg");
        expect(activeIcon).not.toBeNull();
        expect(activeIcon).toHaveClass("text-app-success");
      }
    },
  );
});
