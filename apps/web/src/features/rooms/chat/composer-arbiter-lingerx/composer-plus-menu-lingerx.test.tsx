// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router";

import {
  setVoiceModeSessionForTest,
  type VoiceModeSession,
} from "../voice-mode/voice-mode-session";
import {
  ComposerActiveSelectionChips,
  ComposerPlusMenuLingerx,
} from "../composer-plus-menu-lingerx";
import { useState } from "react";

import {
  computeComposerPrivacyShieldStatus,
  INITIAL_PRIVACY_SHIELD_STATUS,
} from "@/features/local-jury/composer-privacy-shield-status";
import { translate } from "@/i18n/language";
import { RoomChatComposerNotices } from "../room-chat-composer-notices";
import { arbitrateComposerEave } from "./composer-eave-arbiter";
import { buildComposerActiveChipsNode } from "./composer-eave-host";
import { ComposerEaveStrip } from "./composer-eave-strip";
import { ShellTopBannerHost } from "./shell-banner-host";

afterEach(() => {
  cleanup();
});

describe("ComposerPlusMenuLingerx", () => {
  it("groups attachments, doc reference, templates, target computer, privacy shield, jury, expand writing, and prompt optimize into one menu", () => {
    const onAttachFiles = vi.fn();
    const onReferenceDocument = vi.fn();
    const onOpenTemplates = vi.fn();
    const onSelectComputer = vi.fn();
    const onOpenPrivacy = vi.fn();
    const onOpenJury = vi.fn();
    const onExpandWriting = vi.fn();
    const onOptimize = vi.fn();

    render(
      <ComposerPlusMenuLingerx
        computer={{
          automaticLabel: "Use the Agent’s computer",
          items: [
            {
              id: "comp_studio_1234",
              label: "Mac Studio",
              onSelect: onSelectComputer,
              online: true,
              selected: false,
              shortId: "dio_1234",
            },
          ],
          offlineLabel: "Offline",
          onSelectAutomatic: vi.fn(),
          onlineLabel: "Online",
        }}
        onAttachFiles={onAttachFiles}
        onExpandWriting={onExpandWriting}
        onOpenJury={onOpenJury}
        onOpenTemplates={onOpenTemplates}
        onReferenceDocument={onReferenceDocument}
        privacy={{
          attention: false,
          available: true,
          isDirect: false,
          isPaused: false,
          isStrict: true,
          onOpen: onOpenPrivacy,
        }}
        promptOptimize={{
          available: true,
          canUndo: false,
          disabled: false,
          hasDraft: true,
          onOptimize,
          onUndo: vi.fn(),
          optimizing: false,
        }}
      />,
    );

    const trigger = screen.getByTestId("composer-plus-menu-trigger");
    fireEvent.click(trigger);

    const menu = screen.getByRole("menu");
    expect(
      within(menu).getByRole("menuitem", { name: "Upload files or images" }),
    ).toBeVisible();
    expect(
      within(menu).getByRole("menuitem", { name: /Reference a document/ }),
    ).toBeVisible();
    expect(
      within(menu).getByRole("menuitem", { name: /Insert a template/ }),
    ).toBeVisible();
    expect(
      within(menu).getByRole("menuitem", { name: /Target computer/ }),
    ).toBeVisible();
    expect(
      within(menu).getByRole("menuitem", { name: /Privacy Shield & Airlock/ }),
    ).toBeVisible();
    expect(
      within(menu).getByRole("menuitem", { name: "Ask Local Jury" }),
    ).toBeVisible();
    expect(
      within(menu).getByRole("menuitem", { name: "Expand writing" }),
    ).toBeVisible();
    expect(
      within(menu).getByRole("menuitem", { name: "Refine wording" }),
    ).toBeVisible();

    fireEvent.click(
      within(menu).getByRole("menuitem", { name: "Upload files or images" }),
    );
    expect(onAttachFiles).toHaveBeenCalledTimes(1);

    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole("menuitem", { name: "Expand writing" }));
    expect(onExpandWriting).toHaveBeenCalledTimes(1);

    fireEvent.click(trigger);
    fireEvent.click(
      screen.getByRole("menuitem", { name: /Privacy Shield & Airlock/ }),
    );
    expect(onOpenPrivacy).toHaveBeenCalledTimes(1);
  });
});

describe("ComposerActiveSelectionChips", () => {
  it("stays unmounted at rest and renders removable chips for non-default selections", () => {
    const { container, rerender } = render(<ComposerActiveSelectionChips />);
    expect(container.firstChild).toBeNull();

    const onClearComputer = vi.fn();
    const onOpenPrivacy = vi.fn();
    const onUndoOptimize = vi.fn();

    rerender(
      <ComposerActiveSelectionChips
        privacyChip={{
          label: "Privacy: Strict",
          onOpen: onOpenPrivacy,
          tone: "success",
        }}
        promptOptimizeUndo={{ onUndo: onUndoOptimize }}
        targetComputer={{
          id: "comp_mbp_travel",
          label: "MacBook Pro",
          onClear: onClearComputer,
          shortId: "p_travel",
        }}
      />,
    );

    expect(screen.getByTestId("composer-active-computer-chip")).toBeVisible();
    const privacyChip = screen.getByRole("button", {
      name: "Privacy protection status and controls",
    });
    expect(privacyChip).toBe(
      screen.getByTestId("composer-active-privacy-chip"),
    );
    expect(privacyChip).toBeVisible();
    expect(
      screen.getByTestId("composer-active-undo-optimize-chip"),
    ).toBeVisible();

    fireEvent.click(screen.getByTestId("composer-active-computer-chip-clear"));
    expect(onClearComputer).toHaveBeenCalledTimes(1);

    fireEvent.click(privacyChip);
    expect(onOpenPrivacy).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByTestId("composer-active-undo-optimize-chip"));
    expect(onUndoOptimize).toHaveBeenCalledTimes(1);
  });

  it("stays silent on idle standard drafts and surfaces the Privacy protection status and controls chip on direct and protected draft matches", () => {
    const onOpenPrivacy = vi.fn();
    const overview = {
      computer_id: "comp-1",
      glossary: [],
      pending_decisions: [],
      policy: {
        block_categories: [],
        local_classifier_enabled: false,
        max_high_risk_before_block: 0,
        mode: "standard" as const,
      },
      pricing_models: [],
      recent_events: [],
      savings: {
        local_offload_ratio_pct: 0,
        monthKey: "2026-11",
        month_cloud_spent_usd: 0,
        month_saved_usd: 0,
        per_task: [],
        referenceModelId: "gpt-5",
        total_cloud_calls: 0,
        total_escalated_calls: 0,
        total_local_calls: 0,
        total_saved_tokens: 0,
        updated_at: "2026-11-01T00:00:00Z",
      },
      session_audit: {
        allowed_count: 0,
        blocked_count: 0,
        entity_counts: {},
        last_activity: "",
        pseudonymized_count: 0,
        session_id: "",
        total_masked: 0,
        total_rehydrated: 0,
        total_requests: 0,
      },
    };
    const emptyPreview = {
      blockedCount: 0,
      entityCounts: {},
      policyMode: "standard" as const,
      redactedText: "",
      segments: [],
      totalMasked: 0,
      truncatedScan: false,
    };
    const matchedPreview = {
      ...emptyPreview,
      entityCounts: { EMAIL: 1 },
      redactedText: "Reach [EMAIL_1] for details",
      totalMasked: 1,
    };

    const idleStatus = computeComposerPrivacyShieldStatus({
      channel: { kind: "direct", runtimeLabel: "Codex" },
      draftPreview: emptyPreview,
      overview,
      t: translate,
    });
    expect(
      buildComposerActiveChipsNode({
        computerBlocked: false,
        computerCopyLabel: "Computer",
        onClearComputer: vi.fn(),
        onOpenPrivacy,
        privacyStatus: idleStatus,
        t: translate,
      }),
    ).toBeUndefined();

    const directStatus = computeComposerPrivacyShieldStatus({
      channel: { kind: "direct", runtimeLabel: "Codex" },
      draftPreview: matchedPreview,
      overview,
      t: translate,
    });
    const { rerender } = render(
      <>
        {buildComposerActiveChipsNode({
          computerBlocked: false,
          computerCopyLabel: "Computer",
          onClearComputer: vi.fn(),
          onOpenPrivacy,
          privacyStatus: directStatus,
          t: translate,
        })}
      </>,
    );
    const directChip = screen.getByRole("button", {
      name: "Privacy protection status and controls",
    });
    expect(directChip).toBeVisible();
    expect(directChip).toHaveTextContent("Direct · 1 found");

    const protectedStatus = computeComposerPrivacyShieldStatus({
      channel: { kind: "protected", via: "gateway" },
      draftPreview: matchedPreview,
      overview,
      t: translate,
    });
    rerender(
      <>
        {buildComposerActiveChipsNode({
          computerBlocked: false,
          computerCopyLabel: "Computer",
          onClearComputer: vi.fn(),
          onOpenPrivacy,
          privacyStatus: protectedStatus,
          t: translate,
        })}
      </>,
    );
    const protectedChip = screen.getByRole("button", {
      name: "Privacy protection status and controls",
    });
    expect(protectedChip).toBeVisible();
    expect(protectedChip).toHaveTextContent("1 protected");

    rerender(
      <>
        {buildComposerActiveChipsNode({
          computerBlocked: false,
          computerCopyLabel: "Computer",
          onClearComputer: vi.fn(),
          onOpenPrivacy,
          privacyStatus: INITIAL_PRIVACY_SHIELD_STATUS,
          t: translate,
        })}
      </>,
    );
    expect(
      screen.queryByRole("button", {
        name: "Privacy protection status and controls",
      }),
    ).toBeNull();
  });
});

describe("ComposerEaveStrip", () => {
  it("separates cycle (+N more) from dismiss (x with data-voice-close) and hides controls on blocking privacy guards", () => {
    const onCycle = vi.fn();
    const onDefer = vi.fn();
    const { rerender } = render(
      <ComposerEaveStrip
        activeEave={{
          deferrable: true,
          kind: "queued_messages",
          tier: "queued_messages",
          token: "queued_messages:q1",
        }}
        onCycleNext={onCycle}
        onDeferCurrent={onDefer}
        queuedCount={2}
      >
        <span>2 queued messages</span>
      </ComposerEaveStrip>,
    );

    const strip = screen.getByTestId("composer-eave-strip");
    expect(strip).toHaveAttribute("data-composer-eave-kind", "queued_messages");
    expect(strip).toHaveAttribute("data-composer-eave-queued-count", "2");
    const nextBtn = screen.getByTestId("composer-eave-next");
    const dismissBtn = screen.getByTestId("composer-eave-defer");
    expect(nextBtn).toHaveTextContent("+2 more");
    expect(dismissBtn).toHaveAttribute("data-voice-close", "");

    fireEvent.click(nextBtn);
    expect(onCycle).toHaveBeenCalledTimes(1);
    expect(onDefer).not.toHaveBeenCalled();

    fireEvent.click(dismissBtn);
    expect(onDefer).toHaveBeenCalledTimes(1);

    rerender(
      <ComposerEaveStrip
        activeEave={{
          deferrable: false,
          kind: "high_risk_send_guard",
          tier: "privacy_airlock",
          token: "high_risk_send_guard",
        }}
        onCycleNext={onCycle}
        onDeferCurrent={onDefer}
        queuedCount={3}
      >
        <span>High-risk secret detected</span>
      </ComposerEaveStrip>,
    );
    expect(screen.queryByTestId("composer-eave-next")).toBeNull();
    expect(screen.queryByTestId("composer-eave-defer")).toBeNull();
  });

  it("renders a read-only +N more count paired with dismiss when a deferrable notice sits directly above a blocking item (canCycle=false)", () => {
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

  it("removes the composer-eave-strip completely when a dismissible child notice is dismissed (zero empty eave strips)", () => {
    function Harness() {
      const [dismissedKey, setDismissedKey] = useState<number | undefined>();
      const errorKey = 42;
      const isDismissed = dismissedKey === errorKey;
      const arbitration = arbitrateComposerEave([
        {
          kind: "agent_directory_error",
          active: !isDismissed,
          token: String(errorKey),
        },
      ]);
      if (!arbitration.activeEave) return null;
      return (
        <ComposerEaveStrip
          activeEave={arbitration.activeEave}
          queuedCount={arbitration.queuedCount}
        >
          <RoomChatComposerNotices
            agentDirectoryError
            dismissed={isDismissed}
            errorKey={errorKey}
            onDismiss={() => setDismissedKey(errorKey)}
            onRetryAgents={vi.fn()}
          />
        </ComposerEaveStrip>
      );
    }

    render(<Harness />);
    expect(screen.getByTestId("composer-eave-strip")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(screen.queryByTestId("composer-eave-strip")).toBeNull();
  });
});

describe("ShellTopBannerHost", () => {
  it("keeps the active voice call capsule and hangup control visible while disconnect_read_only wins top banner arbitration", async () => {
    const activeSession = {
      closing: false,
      muted: false,
      replySoundOff: false,
      startedAt: new Date().toISOString(),
      state: { microphoneActive: true },
      target: {
        accountId: "acct-1",
        recipient: {
          display_name: "Codex",
          id: "actor-codex",
          kind: "agent",
        },
        roomId: "room-dm-codex",
        roomName: "Codex",
        tenantId: "tenant-1",
      },
    } as unknown as VoiceModeSession;

    setVoiceModeSessionForTest({ session: activeSession });
    try {
      const queryClient = new QueryClient();
      render(
        <QueryClientProvider client={queryClient}>
          <MemoryRouter initialEntries={["/t/tenant-1/rooms/room-all/chat"]}>
            <ShellTopBannerHost
              activeBanner="disconnect_read_only"
              logoutError={false}
              logoutPending={false}
              onConnectComputer={vi.fn()}
              onRetryLogout={vi.fn()}
              tenantId="tenant-1"
            />
          </MemoryRouter>
        </QueryClientProvider>,
      );

      expect(screen.getByTestId("shell-top-banner-slot")).toHaveAttribute(
        "data-active-shell-banner",
        "disconnect_read_only",
      );
      expect(
        await screen.findByTestId("voice-call-shell-capsule"),
      ).toBeVisible();
      expect(screen.getByTestId("voice-call-capsule-hangup")).toBeVisible();
    } finally {
      setVoiceModeSessionForTest(null);
    }
  });
});
