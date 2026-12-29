// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import type {
  TeamHubLocalComputer,
  TeamHubLocalComputerPlugin,
  TeamHubRoom,
  TeamHubTenantAgent,
  TeamHubTenantAgentAvailabilitySnapshot,
} from "@/features/teamhub/teamhub-types";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import zhDiagnosticShard from "@/i18n/locales/lingerx/runtime-diagnostics-lingerx.zh-CN.json";
import zhCN from "@/i18n/locales/zh-CN.json";
import { createTeamHubTestSeed } from "@/test/teamhub-seed";

import { clearAllChatNoticeDismissals } from "./chat-notice-dismissal";
import {
  directPeerCanCompose,
  projectDirectPeerState,
  RoomComposerDock,
} from "./room-composer-dock";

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

  it("renders scrollable selectable details panel for single-line, multiline, and very long structured diagnostics", async () => {
    await setLanguage("zh-CN");
    const { agent, room } = createAntigravityFixtures();
    const longMultiline = [
      "Antigravity local proxy unreachable: proxyconnect tcp: dial tcp 127.0.0.1:64268: connect: connection refused",
      "stage=catalog_retry attempt=2 endpoint=https://cloudcode-pa.googleapis.com/v1internal:fetchAvailableModels",
      "detail=" + "x".repeat(320),
    ].join("\n");
    const state = projectDirectPeerState(
      room,
      [agent],
      [
        makeSnapshot({
          error_code: "RUNTIME_PROXY_UNREACHABLE",
          message: longMultiline,
          status: "error",
        }),
      ],
    );

    render(
      <RoomComposerDock onRetry={vi.fn()} state={state}>
        <div>Composer slot</div>
      </RoomComposerDock>,
    );

    const notice = screen.getByRole("status", {
      name: zhDiag.proxyUnreachable,
    });
    expect(notice).toBeVisible();
    expect(notice).toHaveTextContent(zhDiag.proxyUnreachable);

    fireEvent.click(screen.getByTestId("runtime-diagnostic-details-toggle"));
    const panel = screen.getByTestId("runtime-diagnostic-details-panel");
    expect(panel).toHaveClass("max-h-36", "overflow-y-auto", "select-text");
    const body = panel.querySelector("p.font-mono");
    expect(body).not.toBeNull();
    expect(body).toHaveClass(
      "leading-5",
      "whitespace-pre-wrap",
      "[overflow-wrap:anywhere]",
    );
    expect(body?.textContent).toBe(longMultiline);
  });

  it("wires Retry button with re-entrancy guard and loading state, and renders Settings link inside and outside Router", async () => {
    await setLanguage("zh-CN");
    const { agent, room } = createAntigravityFixtures();
    const state = projectDirectPeerState(
      room,
      [agent],
      [
        makeSnapshot({
          error_code: "RUNTIME_CATALOG_TIMEOUT",
          message: "Antigravity catalog fetch timed out",
        }),
      ],
    );

    let resolveRetry!: () => void;
    const onRetry = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveRetry = resolve;
        }),
    );

    const { rerender } = render(
      <MemoryRouter>
        <RoomComposerDock onRetry={onRetry} state={state}>
          <div>Composer slot</div>
        </RoomComposerDock>
      </MemoryRouter>,
    );

    const settingsLink = screen.getByTestId("runtime-diagnostic-settings-link");
    expect(settingsLink).toHaveAttribute(
      "href",
      `/t/${encodeURIComponent(room.tenant_id)}/settings/models?computer=computer-demo-mac`,
    );

    const retryBtn = screen.getByTestId("runtime-diagnostic-retry-button");
    expect(retryBtn).not.toBeDisabled();
    expect(retryBtn).toHaveTextContent(zhDiag.retryAction);

    // First click invokes callback and enters loading state.
    fireEvent.click(retryBtn);
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(retryBtn).toBeDisabled();
    expect(retryBtn).toHaveAttribute("aria-busy", "true");
    expect(retryBtn).toHaveTextContent(zhDiag.retryingAction);

    // Duplicate concurrent click while loading is ignored.
    fireEvent.click(retryBtn);
    expect(onRetry).toHaveBeenCalledTimes(1);

    // Completing retry re-enables button for subsequent clicks.
    resolveRetry();
    await waitFor(() => expect(retryBtn).not.toBeDisabled());
    expect(retryBtn).toHaveTextContent(zhDiag.retryAction);

    fireEvent.click(retryBtn);
    expect(onRetry).toHaveBeenCalledTimes(2);
    resolveRetry();
    await waitFor(() => expect(retryBtn).not.toBeDisabled());

    // Outside Router: fallback <a> link still renders valid href.
    rerender(
      <RoomComposerDock onRetry={vi.fn()} state={state}>
        <div>Composer slot</div>
      </RoomComposerDock>,
    );
    expect(
      screen.getByTestId("runtime-diagnostic-settings-link"),
    ).toHaveAttribute(
      "href",
      `/t/${encodeURIComponent(room.tenant_id)}/settings/models?computer=computer-demo-mac`,
    );
  });

  it("recovers Retry loading state cleanly when Promise.all([agentDirectory, agentAvailability]) rejects without unhandled rejections", async () => {
    await setLanguage("zh-CN");
    const { agent, room } = createAntigravityFixtures();
    const state = projectDirectPeerState(
      room,
      [agent],
      [
        makeSnapshot({
          error_code: "RUNTIME_PROXY_UNREACHABLE",
          message: "Antigravity local proxy unreachable",
        }),
      ],
    );

    let rejectAvailability!: (reason?: unknown) => void;
    const refetchDirectory = vi.fn(() => Promise.resolve({ data: [] }));
    const refetchAvailability = vi.fn(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectAvailability = reject;
        }),
    );
    const onRetry = vi.fn(() =>
      Promise.all([refetchDirectory(), refetchAvailability()]),
    );

    render(
      <MemoryRouter>
        <RoomComposerDock onRetry={onRetry} state={state}>
          <div>Composer slot</div>
        </RoomComposerDock>
      </MemoryRouter>,
    );

    const retryBtn = screen.getByTestId("runtime-diagnostic-retry-button");
    fireEvent.click(retryBtn);
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(refetchDirectory).toHaveBeenCalledTimes(1);
    expect(refetchAvailability).toHaveBeenCalledTimes(1);
    expect(retryBtn).toBeDisabled();

    // Duplicate click while Promise.all is pending is blocked.
    fireEvent.click(retryBtn);
    expect(onRetry).toHaveBeenCalledTimes(1);

    // Rejecting availability refetch must NOT stick the button in loading state.
    rejectAvailability(new Error("transient network error"));
    await waitFor(() => expect(retryBtn).not.toBeDisabled());
    expect(retryBtn).not.toHaveAttribute("aria-busy");
    expect(retryBtn).toHaveTextContent(zhDiag.retryAction);

    // Subsequent retry works normally after rejection recovery.
    refetchAvailability.mockImplementationOnce(() => Promise.resolve());
    fireEvent.click(retryBtn);
    expect(onRetry).toHaveBeenCalledTimes(2);
    expect(refetchDirectory).toHaveBeenCalledTimes(2);
    expect(refetchAvailability).toHaveBeenCalledTimes(2);
    await waitFor(() => expect(retryBtn).not.toBeDisabled());
  });

  it("renders non-blocking dismissible warning notice for LKG stale state while keeping composer unblocked", async () => {
    await setLanguage("zh-CN");
    const { agent, room } = createAntigravityFixtures();
    const staleState = projectDirectPeerState(
      room,
      [agent],
      [
        makeSnapshot({
          error_code: "RUNTIME_CATALOG_STALE",
          message: "Antigravity upstream model service failed: unexpected EOF",
          status: "ready",
        }),
      ],
    );

    expect(directPeerCanCompose(staleState)).toBe(true);
    expect(staleState.runtimeHealthy).toBe(false);
    expect(staleState.runtimeIssue?.error_code).toBe("RUNTIME_CATALOG_STALE");

    render(
      <RoomComposerDock onRetry={vi.fn()} state={staleState}>
        <div data-testid="composer-slot">Composer slot</div>
      </RoomComposerDock>,
    );

    const expectedStaleCopy = zhDiag.catalogStaleWithApp.replace(
      "{app}",
      "Antigravity",
    );
    const notice = screen.getByRole("status", { name: expectedStaleCopy });
    expect(notice).toBeVisible();
    expect(screen.getByTestId("composer-slot")).toBeVisible();

    // Dismissing hides the warning without affecting composer availability.
    fireEvent.click(screen.getByRole("button", { name: zhCN.common.close }));
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    expect(screen.getByTestId("composer-slot")).toBeVisible();
  });
});

describe("direct chat with a runtime plugin", () => {
  const pluginRoom = {
    id: "room",
    tenant_id: "tenant",
    kind: "direct",
    direct_peer: { id: "agent", kind: "agent" },
  } as unknown as TeamHubRoom;
  const pluginAgent = {
    actor: { id: "agent" },
    runtime: {
      model: "demo/default",
      placement: { type: "local", computer_id: "mac", runtime_type: "acp" },
    },
  } as unknown as TeamHubTenantAgent;

  function projectPlugin(plugin?: Partial<TeamHubLocalComputerPlugin>) {
    const computer = {
      computer_id: "mac",
      status: "online",
      local_plugins: plugin ? [{ id: "demo", enabled: true, ...plugin }] : [],
    } as unknown as TeamHubLocalComputer;
    return projectDirectPeerState(pluginRoom, [pluginAgent], undefined, [
      computer,
    ]);
  }

  it("allows sending only when the Computer can start the plugin", () => {
    expect(projectPlugin({ status: "ready" }).blockedPlugin).toBeUndefined();
    const blocked = [
      undefined,
      { enabled: false, status: "ready" },
      { status: "authentication_required" },
      { status: "not_installed" },
      { status: "error" },
    ] satisfies (Partial<TeamHubLocalComputerPlugin> | undefined)[];
    for (const plugin of blocked)
      expect(projectPlugin(plugin).blockedPlugin).toBeDefined();
  });

  it("links an enabled plugin that needs attention without telling the owner to enable it", () => {
    render(
      <MemoryRouter>
        <RoomComposerDock
          onRetry={() => {}}
          state={projectPlugin({ status: "authentication_required" })}
        />
      </MemoryRouter>,
    );
    expect(screen.getByRole("status")).toHaveTextContent(
      /runtime plugin is not ready/,
    );
    expect(screen.getByRole("status")).not.toHaveTextContent(/enable/i);
    expect(
      screen.getByRole("link", { name: "Manage plugins" }),
    ).toHaveAttribute("href", "/t/tenant/settings/plugins?computer=mac");
  });
});
