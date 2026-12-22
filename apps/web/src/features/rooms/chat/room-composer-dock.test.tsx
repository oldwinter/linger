// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type {
  TeamHubRoom,
  TeamHubTenantAgent,
  TeamHubTenantAgentAvailabilitySnapshot,
} from "@/features/teamhub/teamhub-types";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import zhDiagnosticShard from "@/i18n/locales/lingerx/runtime-diagnostics-lingerx.zh-CN.json";
import zhCN from "@/i18n/locales/zh-CN.json";
import { createTeamHubTestSeed } from "@/test/teamhub-seed";

import { clearAllChatNoticeDismissals } from "./chat-notice-dismissal";
import { projectDirectPeerState, RoomComposerDock } from "./room-composer-dock";

const zhDiag = zhDiagnosticShard.runtimeDiagnosticsLingerx;
const zhAntigravityCopy = zhDiag.emptyCatalogWithApp.replace(
  "{app}",
  "Antigravity",
);
const enAntigravityCopy =
  "Antigravity hasn't returned any available models yet. Try again shortly or check model settings.";

afterEach(() => {
  cleanup();
  clearAllChatNoticeDismissals();
  localStorage.clear();
  sessionStorage.clear();
  resetLanguageForTest();
});

function createAntigravityFixtures() {
  const seed = createTeamHubTestSeed();
  const baseAgent = seed.tenantAgents[0]!;
  const agent: TeamHubTenantAgent = {
    ...baseAgent,
    actor: {
      ...baseAgent.actor,
      display_name: "Antigravity Assistant",
      id: "actor-antigravity",
    },
    runtime: {
      model: "google/gemini-3-pro",
      placement: {
        computer_id: "computer-demo-mac",
        runtime_type: "antigravity",
        type: "local",
        workspace_grant_id: "grant-demo",
      },
    },
  };
  const room: TeamHubRoom = {
    ...seed.rooms[0]!,
    direct_peer: {
      display_name: "Antigravity Assistant",
      id: "actor-antigravity",
      kind: "agent",
      tenant_id: seed.tenant.id,
    },
    direct_peer_active: true,
    id: "room-dm-antigravity",
    kind: "direct",
    name: "Antigravity Assistant",
  };
  return { agent, room };
}

function makeSnapshot(
  overrides: Partial<
    NonNullable<TeamHubTenantAgentAvailabilitySnapshot["local_runtime_status"]>
  >,
): TeamHubTenantAgentAvailabilitySnapshot {
  const status = overrides.status ?? "error";
  return {
    actor_id: "actor-antigravity",
    availability: {
      active_task_count: 0,
      label: status === "ready" ? "Online" : "Needs attention",
      reason: status === "ready" ? "online" : "runtime_error",
      status: status === "ready" ? "online" : "error",
    },
    local_runtime_status: {
      computer_id: "computer-demo-mac",
      computer_status: "online",
      connection_status: "connected",
      display_name: "Demo MacBook",
      error_code: "RUNTIME_DIAGNOSTIC_FAILED",
      message: "Antigravity returned no selectable models",
      runtime_type: "antigravity",
      status,
      ...overrides,
    },
  };
}

describe("RoomComposerDock empty-catalog diagnostic localization", () => {
  it("renders localized zh-CN copy, aligned accessible name, focus-preserving toggle without dangling aria-controls, and clears on recovery", async () => {
    await setLanguage("zh-CN");
    const { agent, room } = createAntigravityFixtures();
    const errorState = projectDirectPeerState(
      room,
      [agent],
      [makeSnapshot({})],
    );

    const { rerender } = render(
      <RoomComposerDock onRetry={vi.fn()} state={errorState}>
        <div>Composer slot</div>
      </RoomComposerDock>,
    );

    const notice = screen.getByRole("status", { name: zhAntigravityCopy });
    expect(notice).toBeVisible();
    expect(notice).toHaveTextContent(zhAntigravityCopy);
    expect(notice).toHaveAttribute("title", zhAntigravityCopy);
    expect(
      screen.queryByText("Antigravity returned no selectable models"),
    ).not.toBeInTheDocument();

    const toggle = screen.getByRole("button", {
      name: zhDiag.showDiagnosticDetailsAria,
    });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(toggle).not.toHaveAttribute("aria-controls");

    // Focus toggle button and activate it: DOM node must stay mounted and retain focus.
    toggle.focus();
    expect(document.activeElement).toBe(toggle);
    fireEvent.click(toggle);

    expect(document.activeElement).toBe(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    const controlsId = toggle.getAttribute("aria-controls");
    expect(controlsId).toBeTruthy();
    expect(document.getElementById(controlsId!)).toBe(
      screen.getByTestId("runtime-diagnostic-details-panel"),
    );
    expect(screen.getByText(zhDiag.diagnosticDetailsHeading)).toBeVisible();
    expect(
      screen.getByText("Antigravity returned no selectable models"),
    ).toBeVisible();

    // Collapsing retains focus on the same button and removes aria-controls.
    fireEvent.click(toggle);
    expect(document.activeElement).toBe(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(toggle).not.toHaveAttribute("aria-controls");
    expect(
      screen.queryByText("Antigravity returned no selectable models"),
    ).not.toBeInTheDocument();

    // Re-expand, recover to ready, then recur: fresh notice starts collapsed.
    fireEvent.click(toggle);
    expect(
      screen.getByText("Antigravity returned no selectable models"),
    ).toBeVisible();

    const recoveredState = projectDirectPeerState(
      room,
      [agent],
      [
        makeSnapshot({
          error_code: undefined,
          message: undefined,
          status: "ready",
        }),
      ],
    );
    rerender(
      <RoomComposerDock onRetry={vi.fn()} state={recoveredState}>
        <div>Composer slot</div>
      </RoomComposerDock>,
    );

    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    expect(screen.queryByText(zhAntigravityCopy)).not.toBeInTheDocument();
    expect(
      screen.queryByText("Antigravity returned no selectable models"),
    ).not.toBeInTheDocument();

    rerender(
      <RoomComposerDock onRetry={vi.fn()} state={errorState}>
        <div>Composer slot</div>
      </RoomComposerDock>,
    );
    const recurredToggle = screen.getByRole("button", {
      name: zhDiag.showDiagnosticDetailsAria,
    });
    expect(recurredToggle).toHaveAttribute("aria-expanded", "false");
    expect(recurredToggle).not.toHaveAttribute("aria-controls");
    expect(
      screen.queryByText("Antigravity returned no selectable models"),
    ).not.toBeInTheDocument();
  });

  it("resets expanded detail state across diagnostic switches and computer changes without auto-reopening", async () => {
    await setLanguage("zh-CN");
    const { agent, room } = createAntigravityFixtures();
    const emptyCatalogComputerA = projectDirectPeerState(
      room,
      [agent],
      [makeSnapshot({ computer_id: "computer-a" })],
    );
    const timeoutComputerA = projectDirectPeerState(
      room,
      [agent],
      [
        makeSnapshot({
          computer_id: "computer-a",
          message: "Antigravity authentication check timed out",
        }),
      ],
    );
    const emptyCatalogComputerB = projectDirectPeerState(
      room,
      [agent],
      [makeSnapshot({ computer_id: "computer-b" })],
    );

    const { rerender } = render(
      <RoomComposerDock onRetry={vi.fn()} state={emptyCatalogComputerA}>
        <div>Composer slot</div>
      </RoomComposerDock>,
    );

    // Expand on computer-a empty catalog.
    fireEvent.click(
      screen.getByRole("button", { name: zhDiag.showDiagnosticDetailsAria }),
    );
    expect(
      screen.getByText("Antigravity returned no selectable models"),
    ).toBeVisible();

    // Switch to auth probe timeout, then back to identical empty catalog on computer-a.
    rerender(
      <RoomComposerDock onRetry={vi.fn()} state={timeoutComputerA}>
        <div>Composer slot</div>
      </RoomComposerDock>,
    );
    expect(
      screen.getByText("Antigravity authentication check timed out"),
    ).toBeVisible();

    rerender(
      <RoomComposerDock onRetry={vi.fn()} state={emptyCatalogComputerA}>
        <div>Composer slot</div>
      </RoomComposerDock>,
    );
    const toggleAfterSwitch = screen.getByRole("button", {
      name: zhDiag.showDiagnosticDetailsAria,
    });
    expect(toggleAfterSwitch).toHaveAttribute("aria-expanded", "false");
    expect(
      screen.queryByText("Antigravity returned no selectable models"),
    ).not.toBeInTheDocument();

    // Re-expand on computer-a, then switch to computer-b with identical empty catalog error.
    fireEvent.click(toggleAfterSwitch);
    expect(
      screen.getByText("Antigravity returned no selectable models"),
    ).toBeVisible();

    rerender(
      <RoomComposerDock onRetry={vi.fn()} state={emptyCatalogComputerB}>
        <div>Composer slot</div>
      </RoomComposerDock>,
    );
    const toggleOnComputerB = screen.getByRole("button", {
      name: zhDiag.showDiagnosticDetailsAria,
    });
    expect(toggleOnComputerB).toHaveAttribute("aria-expanded", "false");
    expect(
      screen.queryByText("Antigravity returned no selectable models"),
    ).not.toBeInTheDocument();
  });

  it("stores only raw structured fields in sessionStorage dismissal signature without English-derived empty_model_catalog", async () => {
    await setLanguage("zh-CN");
    const { agent, room } = createAntigravityFixtures();
    const state = projectDirectPeerState(room, [agent], [makeSnapshot({})]);

    render(
      <RoomComposerDock onRetry={vi.fn()} state={state}>
        <div>Composer slot</div>
      </RoomComposerDock>,
    );

    fireEvent.click(screen.getByRole("button", { name: zhCN.common.close }));
    expect(screen.queryByRole("status")).not.toBeInTheDocument();

    const stored = window.sessionStorage.getItem(
      `linger.chat.dismissed:runtimeNotice:${state.scopeId}`,
    );
    expect(stored).toBeTruthy();
    expect(stored).not.toContain("empty_model_catalog");
  });

  it("renders localized English copy and keeps observed_at tooltip while aligning accessible name", () => {
    const { agent, room } = createAntigravityFixtures();
    const state = projectDirectPeerState(
      room,
      [agent],
      [makeSnapshot({ observed_at: "2026-12-22T08:00:00Z" })],
    );

    render(
      <RoomComposerDock onRetry={vi.fn()} state={state}>
        <div>Composer slot</div>
      </RoomComposerDock>,
    );

    const notice = screen.getByRole("status", { name: enAntigravityCopy });
    expect(notice).toBeVisible();
    expect(notice).toHaveTextContent(enAntigravityCopy);
    expect(notice).toHaveAttribute(
      "title",
      expect.stringMatching(/^Last confirmed at /u),
    );
    expect(
      screen.queryByText("Antigravity returned no selectable models"),
    ).not.toBeInTheDocument();

    const toggle = screen.getByRole("button", {
      name: "Show original diagnostic details",
    });
    expect(toggle).not.toHaveAttribute("aria-controls");
    fireEvent.click(toggle);
    expect(
      screen.getByText("Antigravity returned no selectable models"),
    ).toBeVisible();
  });

  it("keeps non-empty-catalog diagnostics untouched without adding a details toggle", async () => {
    await setLanguage("zh-CN");
    const { agent, room } = createAntigravityFixtures();
    const state = projectDirectPeerState(
      room,
      [agent],
      [
        makeSnapshot({
          message: "Antigravity authentication check timed out",
        }),
      ],
    );

    render(
      <RoomComposerDock onRetry={vi.fn()} state={state}>
        <div>Composer slot</div>
      </RoomComposerDock>,
    );

    expect(
      screen.getByRole("status", {
        name: "Antigravity authentication check timed out",
      }),
    ).toBeVisible();
    expect(
      screen.queryByTestId("runtime-diagnostic-details-toggle"),
    ).not.toBeInTheDocument();
  });
});
