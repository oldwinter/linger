import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";

import type {
  GlossaryEntry,
  PendingAirlockDecision,
  PrivacyPolicyState,
  SessionAuditSummary,
} from "./api";
import { PrivacyShieldPopover } from "./privacy-shield-popover";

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

describe("PrivacyShieldPopover", () => {
  it("opens audit popover showing category counts, never raw secrets, and closes on Escape", () => {
    const onPurgeSession = vi.fn();
    render(
      <PrivacyShieldPopover
        glossary={sampleGlossary()}
        onPolicyModeChange={vi.fn()}
        onPurgeSession={onPurgeSession}
        onUpdateGlossary={vi.fn()}
        pendingDecisions={[]}
        policy={samplePolicy()}
        sessionAudit={sampleAudit()}
      />,
    );

    const trigger = screen.getByRole("button", { name: /Privacy Shield/i });
    expect(trigger).toHaveTextContent("7 masked");
    expect(screen.queryByRole("dialog")).toBeNull();

    fireEvent.click(trigger);

    const dialog = screen.getByRole("dialog", {
      name: "Session Privacy Shield",
    });
    expect(dialog).toBeInTheDocument();
    expect(dialog).toHaveTextContent("7 masked · 5 restored");
    expect(dialog).toHaveTextContent("API Keys");
    expect(dialog).toHaveTextContent("Emails");
    expect(dialog).toHaveTextContent("Internal IPs");
    expect(dialog).toHaveTextContent("volatile local RAM");

    fireEvent.click(
      screen.getByRole("button", { name: /Purge session vault/i }),
    );
    // Requires explicit confirmation before purging the session vault.
    expect(onPurgeSession).not.toHaveBeenCalled();
    const confirmDialog = screen.getByRole("dialog", {
      name: "Purge session vault?",
    });
    expect(confirmDialog).toHaveTextContent("volatile RAM");
    // Cancel leaves the vault intact and keeps the popover open.
    fireEvent.click(
      within(confirmDialog).getByRole("button", { name: "Cancel" }),
    );
    expect(onPurgeSession).not.toHaveBeenCalled();
    expect(
      screen.getByRole("dialog", { name: "Session Privacy Shield" }),
    ).toBeInTheDocument();

    // Confirm triggers the purge callback.
    fireEvent.click(
      screen.getByRole("button", { name: /Purge session vault/i }),
    );
    const secondConfirm = screen.getByRole("dialog", {
      name: "Purge session vault?",
    });
    fireEvent.click(
      within(secondConfirm).getByRole("button", { name: "Purge vault" }),
    );
    expect(onPurgeSession).toHaveBeenCalledWith("sess-alpha");

    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("adds and removes custom glossary terms and updates 3-tier policy mode", async () => {
    const onUpdateGlossary = vi.fn();
    const onPolicyModeChange = vi.fn();

    render(
      <PrivacyShieldPopover
        glossary={sampleGlossary()}
        onPolicyModeChange={onPolicyModeChange}
        onPurgeSession={vi.fn()}
        onUpdateGlossary={onUpdateGlossary}
        pendingDecisions={[]}
        policy={samplePolicy()}
        sessionAudit={sampleAudit()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /Privacy Shield/i }));

    // Add a custom glossary term.
    const input = screen.getByLabelText("Protected term");
    fireEvent.change(input, { target: { value: "Helios Core" } });
    fireEvent.click(screen.getByRole("button", { name: /Add term/i }));

    expect(onUpdateGlossary).toHaveBeenCalledWith([
      { term: "Project Nightingale", category: "COMPANY", whole_word: true },
      { term: "Helios Core", category: "COMPANY", whole_word: true },
    ]);

    // Remove an existing term.
    fireEvent.click(
      screen.getByRole("button", {
        name: "Remove glossary term Project Nightingale",
      }),
    );
    expect(onUpdateGlossary).toHaveBeenLastCalledWith([]);

    // Switch 3-tier policy mode via Select.
    const policySelect = screen.getByRole("combobox", {
      name: "Select privacy airlock policy mode",
    });
    fireEvent.click(policySelect);
    const strictOption = await waitFor(() =>
      screen.getByRole("option", { name: /Strict/i }),
    );
    fireEvent.click(strictOption);
    expect(onPolicyModeChange).toHaveBeenCalledWith("strict");
  });

  it("renders pending Decision Card actions when a high-risk request is blocked", () => {
    const onSubmitDecision = vi.fn();
    render(
      <PrivacyShieldPopover
        glossary={[]}
        onPolicyModeChange={vi.fn()}
        onPurgeSession={vi.fn()}
        onSubmitDecision={onSubmitDecision}
        onUpdateGlossary={vi.fn()}
        pendingDecisions={[samplePendingDecision()]}
        policy={samplePolicy()}
        sessionAudit={sampleAudit()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /Privacy Shield/i }));
    expect(screen.getByText("Decision required")).toBeInTheDocument();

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

  it("localizes policy badge in zh-CN and provides an accessible close button inside the viewport-safe popover", async () => {
    await setLanguage("zh-CN");
    render(
      <PrivacyShieldPopover
        glossary={sampleGlossary()}
        onPolicyModeChange={vi.fn()}
        onPurgeSession={vi.fn()}
        onUpdateGlossary={vi.fn()}
        pendingDecisions={[]}
        policy={samplePolicy()}
        sessionAudit={sampleAudit()}
      />,
    );

    const trigger = screen.getByRole("button", {
      name: new RegExp(zhCN.privacyRouter.shieldBadgeLabel),
    });
    fireEvent.click(trigger);

    const dialog = screen.getByRole("dialog", {
      name: zhCN.privacyRouter.shieldPopoverTitle,
    });
    expect(dialog).toHaveClass("fixed", "inset-x-4", "sm:absolute");
    expect(
      within(dialog).getByText(zhCN.privacyRouter.policyModeBadgeStandard),
    ).toBeVisible();
    expect(within(dialog).queryByText("STANDARD")).toBeNull();

    fireEvent.click(
      within(dialog).getByRole("button", { name: zhCN.common.close }),
    );
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("keeps the popover open when interacting with a portaled Select listbox and ignores prevented Escape events", () => {
    render(
      <div>
        <button type="button">Outside control</button>
        <PrivacyShieldPopover
          glossary={sampleGlossary()}
          onPolicyModeChange={vi.fn()}
          onPurgeSession={vi.fn()}
          onUpdateGlossary={vi.fn()}
          pendingDecisions={[]}
          policy={samplePolicy()}
          sessionAudit={sampleAudit()}
        />
      </div>,
    );

    const trigger = screen.getByRole("button", { name: /Privacy Shield/i });
    fireEvent.click(trigger);

    const portal = document.createElement("div");
    portal.setAttribute("data-select-portal", "");
    const option = document.createElement("button");
    portal.append(option);
    document.body.append(portal);
    try {
      fireEvent.mouseDown(option);
      expect(
        screen.getByRole("dialog", { name: "Session Privacy Shield" }),
      ).toBeInTheDocument();
    } finally {
      portal.remove();
    }

    const preventedEscape = new KeyboardEvent("keydown", {
      bubbles: true,
      cancelable: true,
      key: "Escape",
    });
    preventedEscape.preventDefault();
    document.dispatchEvent(preventedEscape);
    expect(
      screen.getByRole("dialog", { name: "Session Privacy Shield" }),
    ).toBeInTheDocument();

    fireEvent.mouseDown(
      screen.getByRole("button", { name: "Outside control" }),
    );
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("ignores Enter and Escape during IME composition in the custom glossary input", () => {
    const onUpdateGlossary = vi.fn();

    render(
      <PrivacyShieldPopover
        glossary={sampleGlossary()}
        onPolicyModeChange={vi.fn()}
        onPurgeSession={vi.fn()}
        onUpdateGlossary={onUpdateGlossary}
        pendingDecisions={[]}
        policy={samplePolicy()}
        sessionAudit={sampleAudit()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /Privacy Shield/i }));
    const input = screen.getByLabelText("Protected term");
    fireEvent.change(input, { target: { value: "tianshuxiangmu" } });

    fireEvent.keyDown(input, { key: "Enter", isComposing: true });
    fireEvent.keyDown(input, {
      key: "Enter",
      isComposing: false,
      keyCode: 229,
    });
    fireEvent.keyDown(input, { key: "Escape", isComposing: true });
    fireEvent.keyDown(input, {
      key: "Escape",
      isComposing: false,
      keyCode: 229,
    });

    expect(onUpdateGlossary).not.toHaveBeenCalled();
    expect(input).toHaveValue("tianshuxiangmu");
    expect(
      screen.getByRole("dialog", { name: "Session Privacy Shield" }),
    ).toBeInTheDocument();

    // Non-composing Enter commits the term cleanly.
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onUpdateGlossary).toHaveBeenCalledWith([
      { term: "Project Nightingale", category: "COMPANY", whole_word: true },
      { term: "tianshuxiangmu", category: "COMPANY", whole_word: true },
    ]);
  });
});
