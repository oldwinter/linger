import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { useState, type ContextType, type ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { InterfaceContext } from "@/features/rooms/interface-mode/workspace-context";
import type { TeamHubApi } from "@/features/teamhub/teamhub-api";
import zhCatalog from "@/i18n/locales/lingerx/herdr-core-ux.zh-CN.json";

import { createHerdrCoreClient, HerdrCoreApiError } from "../api";
import { HerdrCoreCockpitCard } from "../herdr-core-cockpit-card";
import { applyHerdrCoreEvent } from "../herdr-core-events";
import { HerdrCoreWorkbench } from "../herdr-core-workbench";
import { TerminalLightView } from "../terminal-light-view";
import { TerminalSidebarList } from "../terminal-sidebar-list";
import { createMockClient, sampleTerminal } from "../terminal-test-fixtures";
import type {
  HerdrCoreSessionRepairResponse,
  HerdrCoreTerminal,
  HerdrCoreTerminalHealthWindowKind,
  HerdrCoreWorktreeStatusResponse,
} from "../types";
import { TerminalWorkspace } from "../terminal-workspace";
import { WorktreeDiffStepInView } from "../worktree-diff-view";
import { areTerminalPaneFieldsEqual } from "./conversation-stability";
import {
  addFileQuoteItem,
  FileQuoteTray,
  formatQuoteLocation,
  removeFileQuoteItem,
  serializeFileQuotesWithDraft,
  type FileQuoteItem,
} from "./file-quote-tray";
import { herdrCoreUxMessages } from "./herdr-core-ux.messages";
import { PaneHealthBanner, SidebarHealthBadge } from "./pane-health-banner";
import {
  computeRemainingSecondsFromIso,
  detectInteractiveSlashCommand,
  formatCountdownDuration,
  hasPaneHealthFeature,
  INTERACTIVE_TUI_SLASH_COMMANDS,
  isPtyCapacityLow,
  isPtyExhaustedError,
  needsLoginSessionRepair,
} from "./session-health-helpers";
import { PtyCapacityAlert, SessionRepairBar } from "./session-repair-bar";

function renderWithProviders(
  ui: ReactNode,
  options?: { readonly simple?: boolean },
) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 } },
  });
  const content =
    options?.simple !== undefined ? (
      <InterfaceContext.Provider
        value={
          {
            simple: options.simple,
            completed: vi.fn(),
          } as unknown as ContextType<typeof InterfaceContext>
        }
      >
        {ui}
      </InterfaceContext.Provider>
    ) : (
      ui
    );
  return {
    queryClient,
    ...render(
      <QueryClientProvider client={queryClient}>{content}</QueryClientProvider>,
    ),
  };
}

function sampleWorktreeStatus(): HerdrCoreWorktreeStatusResponse {
  return {
    worktree: {
      id: "wt-2a",
      repo_path: "/workspace/linger",
      path: "/workspace/linger/.worktrees/wave-2a",
      branch: "neon/alma-herdr-ux-w2a",
      dirty_count: 1,
      is_main: false,
      managed: true,
    },
    is_git: true,
    branch: "neon/alma-herdr-ux-w2a",
    head_sha: "d7ced99",
    head_subject: "feat: wave b1",
    ahead: 1,
    behind: 0,
    dirty_count: 1,
    files: [
      {
        path: "src/session.ts",
        index_status: ".",
        worktree_status: "M",
        staged: false,
        untracked: false,
        additions: 2,
        deletions: 1,
      },
    ],
    diff_path: "src/session.ts",
    staged: false,
    diff: [
      "diff --git a/src/session.ts b/src/session.ts",
      "--- a/src/session.ts",
      "+++ b/src/session.ts",
      "@@ -10,2 +10,3 @@",
      "-const mode = 'legacy';",
      "+const mode = 'aqua';",
      "+export const ready = true;",
    ].join("\n"),
    diff_truncated: false,
  };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("Wave 2A: B1 Session Repair Bar & Client Transport", () => {
  it("supports both TeamHub relay and Desktop direct bridge POST .../session/repair endpoints", async () => {
    const teamHubPost = vi.fn(async () => ({
      data: { repaired: true, handed_off_holders: 1 },
    }));
    const relayClient = createHerdrCoreClient({
      computerId: "comp-mac",
      teamHubApi: { POST: teamHubPost } as unknown as TeamHubApi,
    });
    const relayRes = await relayClient.repairSession!();
    expect(relayRes).toEqual({ repaired: true, handed_off_holders: 1 });
    expect(teamHubPost).toHaveBeenCalledWith(
      "/api/v1/computers/{computerId}/herdr-core/session/repair",
      { params: { path: { computerId: "comp-mac" } }, signal: undefined },
    );

    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({ repaired: true, handed_off_holders: 2 }),
          {
            status: 200,
            headers: { "content-type": "application/json" },
          },
        ),
    );
    const directClient = createHerdrCoreClient({
      computerId: "comp-mac",
      directBridge: {
        running: true,
        baseUrl: "http://127.0.0.1:49999/v1/herdr-core",
        wsBaseUrl: "ws://127.0.0.1:49999/v1/herdr-core",
        token: "secret-tok",
        detection: {
          installed: true,
          running: true,
          binaryPath: "/usr/local/bin/hc",
          socketPath: "/tmp/hc.sock",
          session: "default",
          platform: "darwin",
          sharedCore: false,
          version: "0.1.21",
          installHint: "",
        },
      },
      fetchImpl: fetchMock,
    });
    const directRes = await directClient.repairSession!();
    expect(directRes).toEqual({ repaired: true, handed_off_holders: 2 });
    expect(fetchMock).toHaveBeenCalledWith(
      "http://127.0.0.1:49999/v1/herdr-core/session/repair",
      expect.objectContaining({ method: "POST" }),
    );
  });

  it("silently skips when older daemon omits login_session and features", () => {
    expect(hasPaneHealthFeature(undefined)).toBe(false);
    expect(needsLoginSessionRepair(undefined)).toBe(false);
    expect(
      needsLoginSessionRepair({
        gui: true,
        manager_name: "Aqua",
        retired_ssh_holders: 0,
      }),
    ).toBe(false);
    const client = createMockClient();
    const { container } = renderWithProviders(
      <SessionRepairBar client={client} loginSession={undefined} />,
    );
    expect(container.firstChild).toBeNull();
  });

  it("obeys Everyday zero-jargon copy vs Engineering metadata and handles 200 repaired (with/without holders), already_healthy, and honest repaired:false branches", async () => {
    const onRepaired = vi.fn();
    const repairSession =
      vi.fn<() => Promise<HerdrCoreSessionRepairResponse>>();
    const client = createMockClient({ repairSession });

    // Everyday mode hides manager_name and retired_ssh_holders jargon
    const { unmount } = renderWithProviders(
      <SessionRepairBar
        client={client}
        loginSession={{
          gui: false,
          manager_name: "Background",
          retired_ssh_holders: 2,
        }}
        onRepaired={onRepaired}
      />,
      { simple: true },
    );
    const bar = screen.getByTestId("herdr-session-repair-bar");
    expect(bar.textContent).not.toMatch(
      /Background|Aqua|SSH holder|herdr-core/i,
    );
    expect(screen.queryByTestId("herdr-session-repair-expert-meta")).toBeNull();
    const btn = screen.getByTestId("herdr-session-repair-btn");
    expect(btn.getAttribute("data-voice-risk")).toBe("never");

    // 200 repaired with handed_off_holders = 2
    repairSession.mockResolvedValueOnce({
      repaired: true,
      handed_off_holders: 2,
    });
    fireEvent.click(btn);
    await waitFor(() => {
      expect(
        screen.getByTestId("herdr-session-repair-feedback").textContent,
      ).toContain("2 sessions handed off smoothly");
    });
    expect(onRepaired).toHaveBeenCalledTimes(1);

    // 200 repaired without handed_off_holders
    repairSession.mockResolvedValueOnce({
      repaired: true,
      handed_off_holders: 0,
    });
    fireEvent.click(btn);
    await waitFor(() => {
      expect(
        screen.getByTestId("herdr-session-repair-feedback").textContent,
      ).toContain("Desktop terminal session restored.");
    });
    expect(onRepaired).toHaveBeenCalledTimes(2);

    // 200 already_healthy
    repairSession.mockResolvedValueOnce({
      repaired: false,
      already_healthy: true,
    });
    fireEvent.click(btn);
    await waitFor(() => {
      expect(
        screen.getByTestId("herdr-session-repair-feedback").textContent,
      ).toContain("already healthy");
    });
    expect(onRepaired).toHaveBeenCalledTimes(3);

    // 200 repaired: false branches MUST NOT fake healthy, MUST NOT trigger
    // onRepaired, and MUST NEVER leak raw backend jargon in Everyday mode
    for (const [reason, rawMessage, expectedFragment] of [
      [
        "unverified_holders_skipped",
        "herdr-core skipped unverified SSH holder in Background session",
        "could not be verified",
      ],
      [
        "unconfirmed_session",
        "Could not confirm Aqua login session for herdr-core",
        "Could not confirm",
      ],
      [
        "verification_failed",
        "Socket restart timed out verifying Aqua session in herdr-core.",
        "could not be verified as healthy",
      ],
      [
        "still_background",
        "herdr-core is still running in Background manager instead of Aqua",
        "still outside a desktop graphical session",
      ],
      [
        "holders_remaining",
        "2 retired SSH holder processes remain attached to Background",
        "could not be transferred yet",
      ],
    ] as const) {
      repairSession.mockResolvedValueOnce({
        repaired: false,
        reason,
        message: rawMessage,
      });
      fireEvent.click(btn);
      await waitFor(() => {
        const text =
          screen.getByTestId("herdr-session-repair-feedback").textContent ?? "";
        expect(text).toContain(expectedFragment);
        expect(text).not.toMatch(/herdr-core|Aqua|Background|SSH holder/i);
      });
    }
    // Non-409/429 raw backend error also stays sanitized in Everyday mode
    repairSession.mockRejectedValueOnce(
      new HerdrCoreApiError({
        status: 501,
        kind: "not_implemented",
        code: "HERDR_CORE_SESSION_REPAIR_UNSUPPORTED",
        message: "herdr-core session repair is unsupported on this daemon",
      }),
    );
    fireEvent.click(btn);
    await waitFor(() => {
      const text =
        screen.getByTestId("herdr-session-repair-feedback").textContent ?? "";
      expect(text).toContain("Could not repair the desktop terminal session");
      expect(text).not.toMatch(/herdr-core|daemon/i);
    });
    expect(onRepaired).toHaveBeenCalledTimes(3);
    unmount();

    // Engineering mode shows manager_name + retired_ssh_holders and technical
    // server details for incomplete repairs
    renderWithProviders(
      <SessionRepairBar
        client={client}
        loginSession={{
          gui: false,
          manager_name: "Background",
          retired_ssh_holders: 3,
        }}
      />,
      { simple: false },
    );
    const meta = screen.getByTestId("herdr-session-repair-expert-meta");
    expect(meta.textContent).toContain("Background");
    expect(meta.textContent).toContain("3");
    expect(meta.className).toContain("tabular-nums");

    // Responsive mobile stacking classes (P3-1)
    const repairInnerRow = screen.getByTestId("herdr-session-repair-bar")
      .firstElementChild as HTMLElement | null;
    expect(repairInnerRow?.className).toContain("flex-col");
    expect(repairInnerRow?.className).toContain("sm:flex-row");

    repairSession.mockResolvedValueOnce({
      repaired: false,
      reason: "still_background",
      message: "herdr-core stayed in Background manager",
    });
    fireEvent.click(screen.getByTestId("herdr-session-repair-btn"));
    await waitFor(() => {
      expect(
        screen.getByTestId("herdr-session-repair-feedback-detail").textContent,
      ).toContain("herdr-core stayed in Background manager");
    });
  });

  it("handles 409 HERDR_CORE_NON_GUI_SESSION, 429 HERDR_CORE_REPAIR_COOLDOWN countdown + unmount cleanup, and synchronous double-click guard", async () => {
    let rejectRepair!: (reason?: unknown) => void;
    const inFlightPromise = new Promise<HerdrCoreSessionRepairResponse>(
      (_, reject) => {
        rejectRepair = reject;
      },
    );
    const repairSession = vi.fn(() => inFlightPromise);
    const client = createMockClient({ repairSession });

    renderWithProviders(
      <SessionRepairBar
        client={client}
        loginSession={{
          gui: false,
          manager_name: "Background",
          retired_ssh_holders: 1,
        }}
      />,
    );

    const btn = screen.getByTestId("herdr-session-repair-btn");
    // Synchronous double-click fires only ONE request thanks to useRef guard
    fireEvent.click(btn);
    fireEvent.click(btn);
    expect(repairSession).toHaveBeenCalledTimes(1);

    await act(async () => {
      rejectRepair(
        new HerdrCoreApiError({
          status: 409,
          kind: "conflict",
          code: "HERDR_CORE_NON_GUI_SESSION",
          message: "Current host session is not an Aqua GUI login session.",
        }),
      );
    });
    await waitFor(() => {
      expect(
        screen.getByTestId("herdr-session-repair-feedback").textContent,
      ).toContain("Open LingerX Desktop inside an active Mac desktop session");
    });

    // 429 cooldown with fake timers + unmount cleanup
    vi.useFakeTimers();
    repairSession.mockRejectedValueOnce(
      new HerdrCoreApiError({
        status: 429,
        kind: "rate_limited",
        code: "HERDR_CORE_REPAIR_COOLDOWN",
        message: "Session repair cooldown active; retry in 4s.",
        retryAfterSeconds: 4,
      }),
    );

    const { unmount } = renderWithProviders(
      <SessionRepairBar
        client={client}
        loginSession={{
          gui: false,
          manager_name: "Background",
          retired_ssh_holders: 0,
        }}
      />,
    );
    const buttons = screen.getAllByTestId("herdr-session-repair-btn");
    const secondBtn = buttons[buttons.length - 1]!;
    await act(async () => {
      fireEvent.click(secondBtn);
    });
    expect(secondBtn).toBeDisabled();
    expect(secondBtn.textContent).toContain("Retry in 4s");
    expect(vi.getTimerCount()).toBeGreaterThan(0);

    await act(async () => {
      vi.advanceTimersByTime(2_000);
    });
    expect(secondBtn.textContent).toContain("Retry in 2s");

    // Reaching 0 clears cooldown feedback instead of bouncing back to "Wait 60s..." (P2-3)
    await act(async () => {
      vi.advanceTimersByTime(2_000);
    });
    expect(secondBtn).not.toBeDisabled();
    expect(
      screen.queryByText(/please wait \d+s before trying again/i),
    ).toBeNull();
    expect(vi.getTimerCount()).toBe(0);

    // Unmount cleans up interval with zero lingering timers
    unmount();
    expect(vi.getTimerCount()).toBe(0);
    vi.useRealTimers();
  });

  it("isolates SessionRepairBar requests and cooldown across computer switches (P1-2)", async () => {
    let rejectA!: (reason?: unknown) => void;
    const repairA = vi.fn(
      () =>
        new Promise<HerdrCoreSessionRepairResponse>((_, reject) => {
          rejectA = reject;
        }),
    );
    const repairB = vi.fn(async () => ({
      repaired: true,
      handed_off_holders: 1,
    }));
    const onRepairedA = vi.fn();
    const onRepairedB = vi.fn();

    const clientA = createMockClient({
      computerId: "comp-a",
      repairSession: repairA,
    });
    const clientB = createMockClient({
      computerId: "comp-b",
      repairSession: repairB,
    });

    const { rerender } = renderWithProviders(
      <SessionRepairBar
        client={clientA}
        loginSession={{
          gui: false,
          manager_name: "Background",
          retired_ssh_holders: 1,
        }}
        onRepaired={onRepairedA}
      />,
    );

    fireEvent.click(screen.getByTestId("herdr-session-repair-btn"));
    expect(repairA).toHaveBeenCalledTimes(1);

    // Switch to Computer B while Computer A's repair is still in flight
    rerender(
      <QueryClientProvider client={new QueryClient()}>
        <SessionRepairBar
          client={clientB}
          loginSession={{
            gui: false,
            manager_name: "Background",
            retired_ssh_holders: 2,
          }}
          onRepaired={onRepairedB}
        />
      </QueryClientProvider>,
    );

    // Computer A rejects late with 429 cooldown — MUST NOT lock or pollute B!
    await act(async () => {
      rejectA(
        new HerdrCoreApiError({
          status: 429,
          kind: "rate_limited",
          code: "HERDR_CORE_REPAIR_COOLDOWN",
          message: "cooldown",
          retryAfterSeconds: 60,
        }),
      );
    });

    const btnB = screen.getByTestId("herdr-session-repair-btn");
    expect(btnB).not.toBeDisabled();
    expect(screen.queryByTestId("herdr-session-repair-feedback")).toBeNull();
    expect(onRepairedA).not.toHaveBeenCalled();
    expect(onRepairedB).not.toHaveBeenCalled();

    // Computer B can still trigger its own repair cleanly
    fireEvent.click(btnB);
    await waitFor(() => {
      expect(onRepairedB).toHaveBeenCalledTimes(1);
    });
  });
});

describe("Wave 2A: PTY Capacity Watermark & 503 pty_exhausted Translation", () => {
  it("evaluates pty_usage watermark threshold and detects nested 503 pty_exhausted payloads", () => {
    expect(isPtyCapacityLow(undefined)).toBe(false);
    expect(isPtyCapacityLow({ used: 10, max: 0, reserve: 96 })).toBe(false);
    expect(isPtyCapacityLow({ used: 414, max: 511, reserve: 96 })).toBe(false);
    expect(isPtyCapacityLow({ used: 415, max: 511, reserve: 96 })).toBe(true);
    expect(isPtyCapacityLow({ used: 511, max: 511, reserve: 96 })).toBe(true);

    expect(
      isPtyExhaustedError(
        new HerdrCoreApiError({
          status: 503,
          kind: "unavailable",
          code: "pty_exhausted",
          message: "ENXIO os error 6",
        }),
      ),
    ).toBe(true);
    expect(
      isPtyExhaustedError({
        response: {
          status: 503,
          data: { error: { code: "PTY_EXHAUSTED", message: "ENOSPC" } },
        },
      }),
    ).toBe(true);
    expect(
      isPtyExhaustedError(
        new HerdrCoreApiError({
          status: 503,
          kind: "unavailable",
          code: "HERDR_CORE_UNAVAILABLE",
          message: "offline",
        }),
      ),
    ).toBe(false);
  });

  it("renders restrained amber capacity pill/banner in CockpitCard and translates 503 pty_exhausted cleanly in Everyday vs Engineering mode", async () => {
    const onViewTerminals = vi.fn();
    renderWithProviders(
      <PtyCapacityAlert
        onViewTerminals={onViewTerminals}
        ptyUsage={{ used: 415, max: 511, reserve: 96 }}
        variant="banner"
      />,
      { simple: true },
    );
    const banner = screen.getByTestId("herdr-pty-capacity-banner");
    expect(banner.textContent).toContain("415 / 511");
    expect(banner.textContent).not.toMatch(/PTY|ENXIO|ENOSPC|os error 6/i);
    expect(banner.className).toContain("tabular-nums");
    fireEvent.click(screen.getByTestId("herdr-pty-view-terminals-btn"));
    expect(onViewTerminals).toHaveBeenCalledTimes(1);

    cleanup();

    // Launch 503 pty_exhausted in HerdrCoreWorkbench (Everyday mode)
    const client = createMockClient({
      getStatus: vi.fn(async () => ({
        available: true,
        version: "0.1.21",
        core_id: "core-1",
        core_name: "mac-studio",
        pid: 1234,
        uptime_ms: 42_000,
        live_count: 1,
        finished_count: 0,
        blocked_count: 0,
        working_count: 0,
        machines: [],
        features: ["herdr_core_v1", "herdr_core_pane_health_v1"],
        pty_usage: { used: 420, max: 511, reserve: 96 },
      })),
      launchTerminal: vi.fn(async () => {
        throw new HerdrCoreApiError({
          status: 503,
          kind: "unavailable",
          code: "pty_exhausted",
          message: "posix_openpt failed: ENXIO (os error 6)",
        });
      }),
    });

    renderWithProviders(
      <HerdrCoreWorkbench client={client} computerId="comp-1" />,
      { simple: true },
    );

    await waitFor(() => {
      expect(
        screen.getByTestId("herdr-pty-capacity-pill").textContent,
      ).toContain("420 / 511");
    });

    fireEvent.click(screen.getByRole("button", { name: /new terminal/i }));
    await waitFor(() => {
      expect(screen.getByTestId("launcher-open-terminal")).toBeInTheDocument();
    });
    fireEvent.click(screen.getByTestId("launcher-open-terminal"));

    await waitFor(() => {
      const errBox = screen.getByTestId("launch-terminal-error");
      expect(errBox.textContent).toContain("Too many terminals are open");
      expect(errBox.textContent).not.toMatch(/ENXIO|ENOSPC|os error 6|PTY/i);
    });
    const jumpBtn = screen.getByTestId("launch-terminal-error-action");
    expect(jumpBtn.getAttribute("data-voice-risk")).toBeNull();
    fireEvent.click(jumpBtn);
    await waitFor(() => {
      expect(screen.queryByTestId("launch-terminal-error")).toBeNull();
    });
  });

  it("mounts SessionRepairBar and PtyCapacityAlert cleanly inside HerdrCoreCockpitCard and calls onStatusRefresh for external status (P3-2)", async () => {
    const repairSession = vi.fn(async () => ({
      repaired: true,
      handed_off_holders: 0,
    }));
    const onStatusRefresh = vi.fn();
    const getStatus = vi.fn();
    const client = createMockClient({ repairSession, getStatus });
    renderWithProviders(
      <HerdrCoreCockpitCard
        client={client}
        computerId="comp-1"
        onStatusRefresh={onStatusRefresh}
        status={{
          available: true,
          version: "0.1.21",
          core_id: "core-1",
          core_name: "mac-studio",
          pid: 123,
          uptime_ms: 1000,
          live_count: 1,
          finished_count: 0,
          blocked_count: 0,
          working_count: 0,
          machines: [],
          login_session: {
            gui: false,
            manager_name: "Background",
            retired_ssh_holders: 1,
          },
          pty_usage: { used: 430, max: 511, reserve: 96 },
        }}
        terminals={[]}
      />,
      { simple: false },
    );
    expect(screen.getByTestId("herdr-session-repair-bar")).toBeInTheDocument();
    expect(screen.getByTestId("herdr-pty-capacity-pill").textContent).toContain(
      "430 / 511",
    );
    fireEvent.click(screen.getByTestId("herdr-session-repair-btn"));
    await waitFor(() => {
      expect(onStatusRefresh).toHaveBeenCalledTimes(1);
    });
    expect(getStatus).not.toHaveBeenCalled();
  });

  it("clears sidebar filters and focuses the sidebar container when clicking View open terminals on desktop (P2-5)", async () => {
    const t1 = sampleTerminal({
      address: "t-open-1",
      name: "alpha-agent",
    });
    const t2 = sampleTerminal({
      address: "t-open-2",
      name: "beta-agent",
    });
    const client = createMockClient({
      getStatus: vi.fn(async () => ({
        available: true,
        version: "0.1.21",
        core_id: "core-1",
        core_name: "mac-studio",
        pid: 1234,
        uptime_ms: 42_000,
        live_count: 2,
        finished_count: 0,
        blocked_count: 0,
        working_count: 0,
        machines: [],
        features: ["herdr_core_v1", "herdr_core_pane_health_v1"],
        pty_usage: { used: 450, max: 511, reserve: 96 },
      })),
      listTerminals: vi.fn(async () => ({
        terminals: [t1, t2],
        machines: [],
      })),
    });

    renderWithProviders(
      <HerdrCoreWorkbench client={client} computerId="comp-1" />,
      { simple: false },
    );

    await waitFor(() => {
      expect(
        screen.getByTestId("herdr-pty-view-terminals-btn"),
      ).toBeInTheDocument();
    });

    // Apply a restrictive search filter that hides beta-agent
    const searchInput = screen.getByPlaceholderText(/search terminals/i);
    fireEvent.change(searchInput, { target: { value: "alpha" } });
    expect((searchInput as HTMLInputElement).value).toBe("alpha");

    const aside = screen.getByTestId("herdr-sidebar-aside");
    const focusSpy = vi.spyOn(aside, "focus");

    fireEvent.click(screen.getByTestId("herdr-pty-view-terminals-btn"));

    await waitFor(() => {
      expect((searchInput as HTMLInputElement).value).toBe("");
      expect(focusSpy).toHaveBeenCalled();
    });
  });
});

describe("Wave 2A: Pane Health Banner, Sidebar Health Badges, SSE & Equality", () => {
  it("renders disconnected banner with Everyday plain text vs Engineering resume_cmd fold/copy", () => {
    const onReconnect = vi.fn();
    const { unmount } = renderWithProviders(
      <PaneHealthBanner
        health={{
          kind: "disconnected",
          resume_cmd: "claude --resume sess-99",
          message: "PTY socket EOF",
        }}
        onReconnect={onReconnect}
      />,
      { simple: true },
    );
    expect(
      screen.getByTestId("herdr-pane-health-banner").textContent,
    ).toContain("This terminal lost its connection");
    expect(screen.queryByTestId("herdr-pane-health-resume-details")).toBeNull();
    const reconnectBtn = screen.getByTestId("herdr-pane-health-reconnect");
    expect(reconnectBtn.getAttribute("data-voice-risk")).toBe("never");
    fireEvent.click(reconnectBtn);
    expect(onReconnect).toHaveBeenCalledTimes(1);
    unmount();

    // Engineering mode exposes collapsible/copyable resume_cmd
    renderWithProviders(
      <PaneHealthBanner
        health={{
          kind: "disconnected",
          resume_cmd: "claude --resume sess-99",
          message: "SSH transport closed",
        }}
        onReconnect={onReconnect}
      />,
      { simple: false },
    );
    const details = screen.getByTestId("herdr-pane-health-resume-details");
    expect(details.textContent).toContain("claude --resume sess-99");
    const copyBtn = screen.getByTestId("herdr-pane-health-copy-resume");
    expect(copyBtn.getAttribute("data-voice-risk")).toBeNull();
  });

  it("renders usage_limit banner across all window_kind values with live reset_at countdown and cleans up timer on unmount", () => {
    vi.useFakeTimers();
    const baseNow = new Date("2026-12-25T10:00:00Z").getTime();
    vi.setSystemTime(baseNow);

    const cases: readonly [HerdrCoreTerminalHealthWindowKind, string][] = [
      ["session", "Session window"],
      ["5h", "5-hour window"],
      ["daily", "Daily window"],
      ["weekly", "Weekly window"],
      ["monthly", "Monthly window"],
    ];

    for (const [windowKind, expectedLabel] of cases) {
      vi.setSystemTime(baseNow);
      const { unmount } = renderWithProviders(
        <PaneHealthBanner
          health={{
            kind: "usage_limit",
            window_kind: windowKind,
            reset_at: "2026-12-25T10:02:05Z",
            message: "Quota reached",
          }}
        />,
      );
      const countdown = screen.getByTestId("herdr-pane-health-countdown");
      expect(countdown.textContent).toContain(expectedLabel);
      expect(countdown.textContent).toContain("2m 05s");
      expect(countdown.className).toContain("tabular-nums");
      expect(vi.getTimerCount()).toBeGreaterThan(0);

      if (windowKind === "5h") {
        act(() => {
          vi.advanceTimersByTime(5_000);
        });
        expect(countdown.textContent).toContain("2m 00s");
      }

      unmount();
      expect(vi.getTimerCount()).toBe(0);
    }

    vi.useRealTimers();
    expect(formatCountdownDuration(7_500)).toBe("2h 5m");
    expect(
      computeRemainingSecondsFromIso("2026-12-25T09:00:00Z", baseNow),
    ).toBe(0);

    // Everyday mode hides raw JSONL/error health.message in PaneHealthBanner & SidebarHealthBadge (P1-3)
    const rawErrorLine =
      '{"type":"error","message":"ECONNRESET PTY socket EOF"}';
    const { unmount: unmountSimpleLimit } = renderWithProviders(
      <>
        <PaneHealthBanner
          health={{
            kind: "usage_limit",
            window_kind: "5h",
            message: rawErrorLine,
          }}
        />
        <SidebarHealthBadge
          health={{
            kind: "usage_limit",
            window_kind: "5h",
            message: rawErrorLine,
          }}
        />
      </>,
      { simple: true },
    );
    expect(
      screen.getByTestId("herdr-pane-health-banner").textContent,
    ).not.toContain("ECONNRESET");
    expect(
      screen.getByTestId("herdr-pane-health-banner").textContent,
    ).not.toContain("PTY socket");
    expect(
      screen
        .getByTestId("herdr-sidebar-health-usage_limit")
        .getAttribute("title"),
    ).not.toContain("ECONNRESET");
    unmountSimpleLimit();

    // Engineering mode shows raw health.message
    renderWithProviders(
      <>
        <PaneHealthBanner
          health={{
            kind: "usage_limit",
            window_kind: "5h",
            message: rawErrorLine,
          }}
        />
        <SidebarHealthBadge
          health={{
            kind: "usage_limit",
            window_kind: "5h",
            message: rawErrorLine,
          }}
        />
      </>,
      { simple: false },
    );
    expect(
      screen.getByTestId("herdr-pane-health-banner").textContent,
    ).toContain("ECONNRESET");
    expect(
      screen
        .getByTestId("herdr-sidebar-health-usage_limit")
        .getAttribute("title"),
    ).toContain("ECONNRESET");
  });

  it("renders static SidebarHealthBadge (zero pulsing/breathing classes) and detects health transitions in areTerminalPaneFieldsEqual & SSE", () => {
    const tDisconnected = sampleTerminal({
      address: "t-disc",
      name: "agent-a",
      health: { kind: "disconnected", resume_cmd: "codex resume" },
    });
    const tLimit = sampleTerminal({
      address: "t-lim",
      name: "agent-b",
      health: {
        kind: "usage_limit",
        window_kind: "5h",
        reset_at: "2026-12-25T15:00:00Z",
      },
    });
    const tOk = sampleTerminal({
      address: "t-ok",
      name: "agent-c",
      health: { kind: "ok" },
    });

    renderWithProviders(
      <TerminalSidebarList
        filters={{
          machine: "all",
          roomOnly: false,
          workItemId: "",
          status: "all",
          search: "",
          showFinished: false,
        }}
        groupBySpace={false}
        herdrAppDoc={{ spaces: [], raw: {} }}
        machines={[]}
        onFiltersChange={vi.fn()}
        onGroupBySpaceChange={vi.fn()}
        onSelect={vi.fn()}
        onSyncToSpace={vi.fn()}
        selectedAddress={null}
        terminals={[tDisconnected, tLimit, tOk]}
      />,
    );

    const discBadge = screen.getByTestId("herdr-sidebar-health-disconnected");
    const limitBadge = screen.getByTestId("herdr-sidebar-health-usage_limit");
    expect(discBadge.innerHTML).not.toMatch(
      /animate-pulse|animate-ping|animate-bounce/,
    );
    expect(limitBadge.innerHTML).not.toMatch(
      /animate-pulse|animate-ping|animate-bounce/,
    );
    expect(screen.queryByTestId("herdr-sidebar-health-ok")).toBeNull();

    // Direct SidebarHealthBadge check for ok
    const { container } = renderWithProviders(
      <SidebarHealthBadge health={{ kind: "ok" }} />,
    );
    expect(container.firstChild).toBeNull();

    // areTerminalPaneFieldsEqual checks every health field
    const sameCopy: HerdrCoreTerminal = {
      ...tLimit,
      health: { ...tLimit.health! },
    };
    expect(areTerminalPaneFieldsEqual(tLimit, sameCopy)).toBe(true);
    expect(
      areTerminalPaneFieldsEqual(tLimit, {
        ...tLimit,
        health: { ...tLimit.health!, kind: "disconnected" },
      }),
    ).toBe(false);
    expect(
      areTerminalPaneFieldsEqual(tLimit, {
        ...tLimit,
        health: { ...tLimit.health!, reset_at: "2026-12-25T16:00:00Z" },
      }),
    ).toBe(false);
    expect(
      areTerminalPaneFieldsEqual(tLimit, {
        ...tLimit,
        health: { ...tLimit.health!, window_kind: "daily" },
      }),
    ).toBe(false);
    expect(
      areTerminalPaneFieldsEqual(tLimit, {
        ...tLimit,
        health: { ...tLimit.health!, resume_cmd: "claude --resume" },
      }),
    ).toBe(false);
    expect(
      areTerminalPaneFieldsEqual(tLimit, {
        ...tLimit,
        health: { ...tLimit.health!, message: "Updated msg" },
      }),
    ).toBe(false);

    // SSE status event patches health cleanly
    const patched = applyHerdrCoreEvent(
      { terminals: [tOk], machines: [] },
      {
        seq: 42,
        terminal: "t-ok",
        type: "status",
        data: {
          status: { state: "idle" },
          health: {
            kind: "usage_limit",
            window_kind: "daily",
            reset_at: "2026-12-26T00:00:00Z",
          },
        },
      },
      { includeFinished: false },
    );
    expect(patched.next?.terminals[0]?.health).toEqual({
      kind: "usage_limit",
      window_kind: "daily",
      reset_at: "2026-12-26T00:00:00Z",
    });

    // SSE turn event consumes Desktop LocalBridge data.status to clear stale blocked state (P2-4)
    const tBlocked = sampleTerminal({
      address: "t-blk",
      name: "agent-blk",
      status: {
        state: "blocked",
        kind: "permission",
        msg: "Approve command",
      },
    });
    const turnCleared = applyHerdrCoreEvent(
      { terminals: [tBlocked], machines: [] },
      {
        seq: 43,
        terminal: "t-blk",
        type: "turn",
        data: {
          turn: 7,
          status: { state: "idle" },
        },
      },
      { includeFinished: false },
    );
    expect(turnCleared.next?.terminals[0]?.status?.state).toBe("idle");
    expect(turnCleared.next?.terminals[0]?.status?.kind).toBeUndefined();
  });
});

describe("Wave 2A: Alma Multi-File Quote Tray & Interactive Slash Command Bridge", () => {
  it("stacks Quote + Reference cards, expands preview, jumps to source, removes individually, and serializes cleanly", () => {
    let items: readonly FileQuoteItem[] = [];
    items = addFileQuoteItem(items, {
      kind: "quote",
      filePath: "src/session.ts",
      startLine: 10,
      endLine: 12,
      snippet: "+const mode = 'aqua';\n+export const ready = true;",
    });
    items = addFileQuoteItem(items, {
      kind: "reference",
      filePath: "src/pty.ts",
      startLine: 44,
      endLine: 52,
    });
    expect(items).toHaveLength(2);
    expect(formatQuoteLocation(items[0]!)).toBe("src/session.ts:10-12");
    expect(formatQuoteLocation(items[1]!)).toBe("src/pty.ts:44-52");

    const serialized = serializeFileQuotesWithDraft(
      items,
      "Please review both changes",
    );
    expect(serialized).toContain("Quote (src/session.ts:10-12):");
    expect(serialized).toContain("const mode = 'aqua'");
    expect(serialized).toContain("Reference: src/pty.ts:44-52");
    expect(serialized).toContain("Please review both changes");

    // Dynamic backtick fence length handles snippets containing both ``` and ~~~~ (P2-1)
    const trickyItems = addFileQuoteItem([], {
      kind: "quote",
      filePath: "docs/example.md",
      startLine: 1,
      endLine: 4,
      snippet: "```ts\nconst x = 1;\n```\n~~~~\nend",
    });
    const trickySerialized = serializeFileQuotesWithDraft(trickyItems, "");
    expect(trickySerialized).toContain("````\n```ts");
    expect(trickySerialized).toContain("\n~~~~\nend\n````");

    const onRemove = vi.fn();
    const onJump = vi.fn();
    renderWithProviders(
      <FileQuoteTray
        items={items}
        onJumpToSource={onJump}
        onRemove={onRemove}
      />,
    );

    const quoteId = items[0]!.id;
    const refId = items[1]!.id;
    const toggleBtn = screen.getByTestId(`herdr-quote-toggle-${quoteId}`);
    expect(toggleBtn.getAttribute("data-voice-risk")).toBeNull();
    expect(screen.queryByTestId(`herdr-quote-preview-${quoteId}`)).toBeNull();
    fireEvent.click(toggleBtn);
    expect(
      screen.getByTestId(`herdr-quote-preview-${quoteId}`).textContent,
    ).toContain("const mode = 'aqua'");

    const jumpBtn = screen.getByTestId(`herdr-quote-jump-${refId}`);
    expect(jumpBtn.getAttribute("data-voice-risk")).toBeNull();
    fireEvent.click(jumpBtn);
    expect(onJump).toHaveBeenCalledWith(items[1]);

    const removeBtn = screen.getByTestId(`herdr-quote-remove-${quoteId}`);
    expect(removeBtn.hasAttribute("data-voice-close")).toBe(true);
    fireEvent.click(removeBtn);
    expect(onRemove).toHaveBeenCalledWith(quoteId);
    expect(removeFileQuoteItem(items, quoteId)).toHaveLength(1);
  });

  it("stages Quote + Reference from WorktreeDiffStepInView without overwriting draft, preserves cards & draft on failed send, and clears only on success", async () => {
    const sendPrompt = vi
      .fn()
      .mockRejectedValueOnce(new Error("transient network error"))
      .mockResolvedValueOnce({ started: true, turn: 5 });

    const term = sampleTerminal({
      address: "t-quote",
      name: "coder",
      coding_assistant: true,
    });
    const client = createMockClient({
      sendPrompt,
      getWorktreeStatus: vi.fn(async () => sampleWorktreeStatus()),
      readTerminal: vi.fn(async () => ({
        text: "",
        complete: true,
        conversation: {
          agent: "claude" as const,
          entries: [{ id: "e1", kind: "assistant" as const, text: "Ready." }],
        },
      })),
    });

    function Harness() {
      const [quotes, setQuotes] = useState<readonly FileQuoteItem[]>([]);
      return (
        <div>
          <WorktreeDiffStepInView
            client={client}
            isDesktopLocalComputer={false}
            onRefreshWorkbench={vi.fn()}
            onStageQuote={(input) =>
              setQuotes((prev) => addFileQuoteItem(prev, input))
            }
            terminal={term}
          />
          <TerminalLightView
            canWrite
            client={client}
            onClearQuotes={() => setQuotes([])}
            onRefreshList={vi.fn()}
            onRemoveQuote={(id) =>
              setQuotes((prev) => removeFileQuoteItem(prev, id))
            }
            onToggleWrite={vi.fn()}
            stagedQuotes={quotes}
            terminal={term}
          />
        </div>
      );
    }

    renderWithProviders(<Harness />);

    await waitFor(() => {
      expect(
        screen.getByTestId("diff-file-quote-src/session.ts"),
      ).toBeInTheDocument();
    });

    // Type user draft first — staging quotes must NOT overwrite it
    const composer = screen.getByRole("textbox");
    fireEvent.change(composer, { target: { value: "Keep my draft intact" } });

    const quoteBtn = screen.getByTestId("diff-file-quote-src/session.ts");
    const refBtn = screen.getByTestId("diff-file-ref-src/session.ts");
    expect(quoteBtn.getAttribute("data-voice-risk")).toBeNull();
    expect(refBtn.getAttribute("data-voice-risk")).toBeNull();
    fireEvent.click(quoteBtn);
    fireEvent.click(refBtn);

    expect(screen.getByTestId("herdr-file-quote-tray")).toBeInTheDocument();
    expect((composer as HTMLInputElement).value).toBe("Keep my draft intact");

    // First send fails -> BOTH cards and draft MUST stay preserved
    fireEvent.submit(composer.closest("form")!);
    await waitFor(() => {
      expect(sendPrompt).toHaveBeenCalledTimes(1);
    });
    expect(screen.getByTestId("herdr-file-quote-tray")).toBeInTheDocument();
    expect((composer as HTMLInputElement).value).toBe("Keep my draft intact");

    // Second send succeeds -> clears both cards and draft
    fireEvent.submit(composer.closest("form")!);
    await waitFor(() => {
      expect(sendPrompt).toHaveBeenCalledTimes(2);
      expect(screen.queryByTestId("herdr-file-quote-tray")).toBeNull();
    });
    expect((composer as HTMLInputElement).value).toBe("");
    const sentPayload = sendPrompt.mock.calls[1]![0] as { text: string };
    expect(sentPayload.text).toContain("Quote (src/session.ts:10-11):");
    expect(sentPayload.text).toContain("Reference: src/session.ts:10-11");
    expect(sentPayload.text).toContain("Keep my draft intact");
  });

  it("detects interactive TUI slash commands and offers Live Terminal bridge while preserving /help and normal text", async () => {
    for (const cmd of INTERACTIVE_TUI_SLASH_COMMANDS) {
      expect(detectInteractiveSlashCommand(cmd)).toBe(cmd);
      expect(detectInteractiveSlashCommand(`  ${cmd} arg1 `)).toBe(cmd);
    }
    expect(detectInteractiveSlashCommand("/help")).toBeNull();
    expect(detectInteractiveSlashCommand("/usr/local/bin/model")).toBeNull();
    expect(detectInteractiveSlashCommand("please run /model")).toBeNull();

    const onSwitch = vi.fn();
    const term = sampleTerminal({
      address: "t-slash",
      name: "claude-pane",
      coding_assistant: true,
    });
    const client = createMockClient({
      readTerminal: vi.fn(async () => ({
        text: "",
        complete: true,
        conversation: {
          agent: "claude" as const,
          entries: [{ id: "e1", kind: "assistant" as const, text: "Hello" }],
        },
      })),
    });

    renderWithProviders(
      <TerminalLightView
        canWrite
        client={client}
        onRefreshList={vi.fn()}
        onSwitchToLiveTerminal={onSwitch}
        onToggleWrite={vi.fn()}
        terminal={term}
      />,
    );

    const composer = screen.getByRole("textbox");
    fireEvent.change(composer, { target: { value: "/help" } });
    expect(screen.queryByTestId("herdr-slash-bridge-notice")).toBeNull();

    fireEvent.change(composer, { target: { value: "/model" } });
    const notice = screen.getByTestId("herdr-slash-bridge-notice");
    expect(notice.textContent).toContain("/model");

    const switchBtn = screen.getByTestId("herdr-slash-bridge-switch");
    expect(switchBtn.getAttribute("data-voice-risk")).toBeNull();
    const sendBtn = screen.getByTestId("herdr-slash-bridge-send");
    expect(sendBtn.getAttribute("data-voice-risk")).toBe("never");

    fireEvent.click(switchBtn);
    expect(onSwitch).toHaveBeenCalledTimes(1);
  });

  it("computes exact diff quote ranges for truncated multi-hunk files, hides Quote on binary diffs, and consumes Jump-to-Source lineNumber + stagedOnly override (P2-1 & P2-2)", async () => {
    const stagedQuotes: Array<{
      kind: string;
      filePath: string;
      startLine?: number | null;
      endLine?: number | null;
      snippet?: string;
    }> = [];
    const onFocusConsumed = vi.fn();

    // Build a multi-hunk diff (>20 code lines across lines 10..460) + a binary file
    const firstHunkLines = Array.from(
      { length: 22 },
      (_, idx) => `+const line${10 + idx} = ${10 + idx};`,
    );
    const multiHunkDiff = [
      "diff --git a/src/long.ts b/src/long.ts",
      "--- a/src/long.ts",
      "+++ b/src/long.ts",
      "@@ -10,0 +10,22 @@",
      ...firstHunkLines,
      "@@ -460,1 +482,1 @@",
      "-const tail = 0;",
      "+const tail = 1;",
      "diff --git a/assets/icon.png b/assets/icon.png",
      "Binary files a/assets/icon.png and b/assets/icon.png differ",
    ].join("\n");

    const term = sampleTerminal({ address: "t-diff", name: "diff-agent" });
    const client = createMockClient({
      getWorktreeStatus: vi.fn(async () => ({
        ...sampleWorktreeStatus(),
        files: [
          {
            path: "src/staged.ts",
            index_status: "M",
            worktree_status: ".",
            staged: true,
            untracked: false,
            additions: 1,
            deletions: 0,
          },
          {
            path: "src/long.ts",
            index_status: ".",
            worktree_status: "M",
            staged: false,
            untracked: false,
            additions: 23,
            deletions: 1,
          },
          {
            path: "assets/icon.png",
            index_status: ".",
            worktree_status: "M",
            staged: false,
            untracked: false,
            additions: 0,
            deletions: 0,
          },
        ],
        diff: multiHunkDiff,
      })),
    });

    const scrollSpy = vi.fn();
    const originalScrollIntoView = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = scrollSpy;
    try {
      const { queryClient, rerender } = renderWithProviders(
        <WorktreeDiffStepInView
          client={client}
          isDesktopLocalComputer={false}
          onFocusTargetConsumed={onFocusConsumed}
          onRefreshWorkbench={vi.fn()}
          onStageQuote={(input) => stagedQuotes.push(input)}
          terminal={term}
        />,
      );

      await waitFor(() => {
        expect(
          screen.getByTestId("diff-file-quote-src/long.ts"),
        ).toBeInTheDocument();
      });

      // Binary file hides Quote button while keeping Reference button
      expect(
        screen.queryByTestId("diff-file-quote-assets/icon.png"),
      ).toBeNull();
      expect(
        screen.getByTestId("diff-file-ref-assets/icon.png"),
      ).toBeInTheDocument();

      // Multi-hunk >20 lines: Quote range strictly matches the 20 collected lines (10..29, NOT 10..482)
      fireEvent.click(screen.getByTestId("diff-file-quote-src/long.ts"));
      expect(stagedQuotes[0]).toMatchObject({
        kind: "quote",
        filePath: "src/long.ts",
        startLine: 10,
        endLine: 29,
      });

      // Line annotation Quote on line 12 (centered radius 2 => lines 10..14)
      const line12Annotate = document.querySelector<HTMLButtonElement>(
        '[data-diff-line="12"] button',
      );
      expect(line12Annotate).not.toBeNull();
      fireEvent.click(line12Annotate!);
      fireEvent.click(screen.getByTestId("diff-line-quote-btn"));
      expect(stagedQuotes[1]).toMatchObject({
        kind: "quote",
        filePath: "src/long.ts",
        startLine: 10,
        endLine: 14,
      });

      // Enable Staged filter, then jump to unstaged src/long.ts line 15 -> disables stagedOnly, highlights line 15, calls scrollIntoView & onFocusTargetConsumed
      fireEvent.click(screen.getByRole("button", { name: /^staged$/i }));
      rerender(
        <QueryClientProvider client={queryClient}>
          <WorktreeDiffStepInView
            client={client}
            focusTarget={{
              filePath: "src/long.ts",
              lineNumber: 15,
              nonce: 99,
            }}
            isDesktopLocalComputer={false}
            onFocusTargetConsumed={onFocusConsumed}
            onRefreshWorkbench={vi.fn()}
            onStageQuote={(input) => stagedQuotes.push(input)}
            terminal={term}
          />
        </QueryClientProvider>,
      );

      await waitFor(() => {
        expect(onFocusConsumed).toHaveBeenCalledTimes(1);
        const focusedRow = document.querySelector<HTMLElement>(
          '[data-diff-line="15"][data-diff-line-focused="true"]',
        );
        expect(focusedRow).not.toBeNull();
        expect(scrollSpy).toHaveBeenCalled();
      });
    } finally {
      HTMLElement.prototype.scrollIntoView = originalScrollIntoView;
    }
  });

  it("preserves write permission on slash-bridge switch and wires real onReconnect in HerdrCoreWorkbench & TerminalWorkspace (P1-4 & P3-2)", async () => {
    const term = sampleTerminal({
      address: "t-live-1",
      name: "claude-live",
      coding_assistant: true,
      health: { kind: "disconnected", resume_cmd: "claude --resume abc" },
    });
    const listTerminals = vi.fn(async () => ({
      terminals: [term],
      machines: [],
    }));
    const client = createMockClient({
      listTerminals,
      readTerminal: vi.fn(async () => ({
        text: "",
        complete: true,
        conversation: {
          agent: "claude" as const,
          entries: [{ id: "e1", kind: "assistant" as const, text: "Ready." }],
        },
      })),
    });

    const { unmount } = renderWithProviders(
      <HerdrCoreWorkbench client={client} computerId="comp-1" />,
      { simple: false },
    );

    await waitFor(() => {
      expect(
        screen.getByTestId("herdr-pane-health-reconnect"),
      ).toBeInTheDocument();
    });

    const callsBeforeReconnect = listTerminals.mock.calls.length;
    // Click Reconnect on PaneHealthBanner -> refreshes state AND enters writable Live Terminal (NOT Observe)
    fireEvent.click(screen.getByTestId("herdr-pane-health-reconnect"));
    await waitFor(() => {
      expect(listTerminals.mock.calls.length).toBeGreaterThan(
        callsBeforeReconnect,
      );
      expect(
        screen.getByRole("button", { name: /^terminal$/i }),
      ).toHaveAttribute("aria-pressed", "true");
      expect(screen.getByTestId("herdr-xterm-view")).toBeInTheDocument();
    });
    expect(screen.queryByTestId("herdr-observe-banner")).toBeNull();

    // Switch back to Conversation, take over write access, trigger slash bridge (/model -> Switch to Live Terminal) -> still writable (NOT Observe)
    fireEvent.click(screen.getByRole("button", { name: /conversation/i }));
    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: /take over/i }),
      ).toBeInTheDocument();
    });
    fireEvent.click(screen.getByRole("button", { name: /take over/i }));
    await waitFor(() => {
      expect(screen.getByRole("textbox")).toBeInTheDocument();
    });
    fireEvent.change(screen.getByRole("textbox"), {
      target: { value: "/model" },
    });
    fireEvent.click(screen.getByTestId("herdr-slash-bridge-switch"));
    await waitFor(() => {
      expect(screen.getByTestId("herdr-xterm-view")).toBeInTheDocument();
    });
    expect(screen.queryByTestId("herdr-observe-banner")).toBeNull();
    unmount();

    // Verify TerminalWorkspace wires onReconnect into TerminalLightView
    const refresh = vi.fn();
    renderWithProviders(
      <TerminalWorkspace
        client={client}
        coreId="core-1"
        dialogOpen
        error={false}
        eventsConnected
        initialTarget={{ address: term.address }}
        isDesktopLocalComputer={false}
        launchOpen={false}
        onLaunchOpen={vi.fn()}
        refresh={refresh}
        renderLaunch={() => null}
        renderList={() => null}
        status={{
          available: true,
          version: "0.1.21",
          core_id: "core-1",
          core_name: "mac-studio",
          pid: 1,
          uptime_ms: 1000,
          live_count: 1,
          finished_count: 0,
          blocked_count: 0,
          working_count: 0,
          machines: [],
        }}
        terminals={[term]}
        visible={[term]}
      />,
      { simple: false },
    );
    // Switch pane to Conversation mode to see PaneHealthBanner inside TerminalLightView
    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: /conversation/i }),
      ).toBeInTheDocument();
    });
    fireEvent.click(screen.getByRole("button", { name: /conversation/i }));
    await waitFor(() => {
      expect(
        screen.getAllByTestId("herdr-pane-health-reconnect").length,
      ).toBeGreaterThanOrEqual(2);
    });
    const reconnectButtons = screen.getAllByTestId(
      "herdr-pane-health-reconnect",
    );
    // Last button belongs to TerminalLightView (Conversation mode)
    fireEvent.click(reconnectButtons[reconnectButtons.length - 1]!);
    expect(refresh).toHaveBeenCalled();

    // P3-2: replyLocked disables slash-bridge send button when a blocked prompt was already answered
    cleanup();
    const blockedTerm = sampleTerminal({
      address: "t-blocked-lock",
      name: "claude-blocked",
      coding_assistant: true,
      turn: 1,
      status_ms: 1_000,
      status: {
        state: "blocked",
        kind: "question",
        msg: "Continue?",
      },
    });
    const sendPromptLock = vi.fn(async () => ({ started: true, turn: 1 }));
    const blockedClient = createMockClient({
      getTerminal: vi.fn(async () => ({ terminal: blockedTerm })),
      sendPrompt: sendPromptLock,
      readTerminal: vi.fn(async () => ({
        text: "",
        complete: true,
        conversation: {
          agent: "claude" as const,
          entries: [
            { id: "e1", kind: "assistant" as const, text: "Continue?" },
          ],
        },
      })),
    });
    renderWithProviders(
      <TerminalLightView
        canWrite
        client={blockedClient}
        draft="/model"
        onDraftChange={vi.fn()}
        onRefreshList={vi.fn()}
        onSwitchToLiveTerminal={vi.fn()}
        onToggleWrite={vi.fn()}
        terminal={blockedTerm}
      />,
    );
    await waitFor(() => {
      expect(screen.getByTestId("herdr-slash-bridge-send")).not.toBeDisabled();
    });
    // Submit the first reply for this blocked since_ms -> replyLocked becomes true
    fireEvent.submit(screen.getByRole("textbox").closest("form")!);
    await waitFor(() => {
      expect(sendPromptLock).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId("herdr-slash-bridge-send")).toBeDisabled();
    });
  });
});

describe("Wave 2A: Strict 1:1 i18n Key Parity (herdr-core-ux)", () => {
  it("keeps exact 1:1 key parity between herdr-core-ux.messages.ts and herdr-core-ux.zh-CN.json with zero dead or missing keys", () => {
    const enKeys = Object.keys(herdrCoreUxMessages).sort();
    const zhKeys = Object.keys(zhCatalog.herdrCoreUx).sort();
    expect(zhKeys).toEqual(enKeys);

    const placeholderRe = /\{(\w+)\}/gu;
    for (const key of enKeys) {
      const enSource = herdrCoreUxMessages[
        key as keyof typeof herdrCoreUxMessages
      ].source as string | Record<string, string>;
      const zhSource = zhCatalog.herdrCoreUx[
        key as keyof typeof zhCatalog.herdrCoreUx
      ] as string | Record<string, string>;

      const enForms =
        typeof enSource === "string" ? [enSource] : Object.values(enSource);
      const zhForms =
        typeof zhSource === "string" ? [zhSource] : Object.values(zhSource);

      const enVars = [
        ...new Set(
          enForms.flatMap((f) =>
            [...f.matchAll(placeholderRe)].map((m) => m[1]),
          ),
        ),
      ].sort();
      const zhVars = [
        ...new Set(
          zhForms.flatMap((f) =>
            [...f.matchAll(placeholderRe)].map((m) => m[1]),
          ),
        ),
      ].sort();
      expect(zhVars, `placeholders mismatch for ${key}`).toEqual(enVars);
      for (const form of zhForms) {
        expect(form, `formal pronoun in ${key}`).not.toContain("\u60a8");
        expect(form, `ASCII ellipsis in ${key}`).not.toContain("...");
      }
    }
  });
});
