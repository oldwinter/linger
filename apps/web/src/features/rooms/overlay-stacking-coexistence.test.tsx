// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { type RefObject, useRef } from "react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  resetLiveAtmosphereForTest,
  setLiveAtmosphereEnabled,
} from "@/app/live-atmosphere";
import {
  DeveloperModeProvider,
  useDeveloperMode,
} from "@/features/developer-mode/developer-mode-context";
import { resetDeveloperModeStoreForTest } from "@/features/developer-mode/developer-mode-store";
import { DebugPanelDrawer } from "@/features/developer-mode/debug-panel/debug-panel-drawer";
import { LiveCenterFilterPopover } from "@/features/rooms/action-center/live-center-controls";
import { DEFAULT_LIVE_CENTER_FILTER } from "@/features/rooms/action-center/live-center-model";
import { ActivityPopoverShell } from "@/features/rooms/action-center/popover-lingerx/activity-popover-shell";
import PocketNotePanel from "@/features/rooms/pocket-notes/pocket-note-panel";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

function numericZIndexFromClass(el: Element): number {
  const match = el.className
    .toString()
    .match(/(?:^|\s)z-(?:\[(\d+)\]|(\d+))(?=\s|$)/u);
  if (!match) {
    throw new Error(`No Tailwind z-index utility on element: ${el.className}`);
  }
  return Number(match[1] ?? match[2]);
}

function createRuntimeWithPocketNotes() {
  const runtime = createTestTeamHubRuntime();
  runtime.server.on("GET", "/v0/tenants/{tenantId}/me/pocket-notes", () => ({
    items: [],
    page: { has_more: false },
    today: "2026-12-23",
  }));
  runtime.server.on("GET", "/v0/tenants/{tenantId}/rooms", () => ({
    items: [],
    page: { has_more: false },
  }));
  return runtime;
}

function DebugDrawerOpener() {
  const dev = useDeveloperMode();
  return (
    <button onClick={() => dev.openDebugPanel()} type="button">
      Open debug drawer
    </button>
  );
}

describe("Overlay stacking coexistence with Live Atmosphere (P1-1, P2-1, P2-4)", () => {
  beforeEach(() => {
    window.localStorage.clear();
    Object.defineProperty(window, "innerWidth", {
      configurable: true,
      value: 1440,
      writable: true,
    });
    Object.defineProperty(window, "innerHeight", {
      configurable: true,
      value: 900,
      writable: true,
    });
    resetDeveloperModeStoreForTest();
    resetLiveAtmosphereForTest();
  });

  afterEach(() => {
    resetDeveloperModeStoreForTest();
    resetLiveAtmosphereForTest();
    delete (window as { lingerDesktop?: unknown }).lingerDesktop;
    vi.restoreAllMocks();
  });

  it.each(["on", "off"] as const)(
    "keeps non-modal PocketNotePanel strictly below wide-screen anchored ActivityPopoverShell when data-atmosphere=%s",
    async (atmosphereState) => {
      setLiveAtmosphereEnabled(atmosphereState === "on");
      expect(document.documentElement.dataset.atmosphere).toBe(atmosphereState);

      const runtime = createRuntimeWithPocketNotes();
      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });

      const sidebarAnchor = document.createElement("aside");
      sidebarAnchor.getBoundingClientRect = () => new DOMRect(0, 0, 340, 900);
      document.body.appendChild(sidebarAnchor);
      const sidebarAnchorRef: RefObject<HTMLElement | null> = {
        current: sidebarAnchor,
      };

      const pocketAnchor = document.createElement("button");
      pocketAnchor.getBoundingClientRect = () => new DOMRect(240, 8, 28, 28);
      document.body.appendChild(pocketAnchor);
      const closeRef: RefObject<(() => void) | undefined> = {
        current: undefined,
      };

      render(
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <PocketNotePanel
              anchor={pocketAnchor}
              closeRef={closeRef}
              onClose={vi.fn()}
              tenantId={runtime.seed.tenant.id}
            />
            <ActivityPopoverShell
              anchorRef={sidebarAnchorRef}
              onClose={vi.fn()}
              panelMode="sidebar"
              targetKey="work-item-1"
              titleId="activity-title-1"
            >
              <h2 id="activity-title-1">Anchored activity detail</h2>
            </ActivityPopoverShell>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );

      const pocketDialog = await screen.findByRole("dialog", {
        name: "Pocket notes",
      });
      const activityBackdrop = screen.getByTestId("activity-popover-backdrop");
      const activityPanel = screen.getByTestId("activity-popover-panel");

      expect(activityBackdrop).toHaveAttribute(
        "data-popover-backdrop",
        "anchored",
      );
      expect(activityPanel).toHaveAttribute("data-popover-mode", "anchored");

      const pocketZ = numericZIndexFromClass(pocketDialog);
      const backdropZ = numericZIndexFromClass(activityBackdrop);
      const panelZ = numericZIndexFromClass(activityPanel);

      expect(pocketZ).toBe(47);
      expect(backdropZ).toBe(48);
      expect(panelZ).toBe(49);
      expect(backdropZ).toBeGreaterThan(pocketZ);
      expect(panelZ).toBeGreaterThan(backdropZ);

      sidebarAnchor.remove();
      pocketAnchor.remove();
    },
  );

  it.each(["on", "off"] as const)(
    "keeps modal DebugPanelDrawer strictly above body-portaled PocketNotePanel when data-atmosphere=%s",
    async (atmosphereState) => {
      setLiveAtmosphereEnabled(atmosphereState === "on");
      expect(document.documentElement.dataset.atmosphere).toBe(atmosphereState);

      const runtime = createRuntimeWithPocketNotes();
      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });

      const pocketAnchor = document.createElement("button");
      pocketAnchor.getBoundingClientRect = () => new DOMRect(240, 8, 28, 28);
      document.body.appendChild(pocketAnchor);
      const closeRef: RefObject<(() => void) | undefined> = {
        current: undefined,
      };

      const devState = {
        enabled: true,
        cdpEnabled: false,
        cdpPort: 9222,
        savedCdpAddress: "127.0.0.1:9222",
        clientId: "client-desktop-1",
        cdpRuntime: {
          active: false,
          host: "127.0.0.1" as const,
          source: "disabled" as const,
          bindState: "inactive" as const,
        },
        restartRequired: false,
        devToolsAvailable: true,
      };
      (window as { lingerDesktop?: unknown }).lingerDesktop = {
        developerMode: {
          getState: vi.fn(async () => ({ ...devState })),
          update: vi.fn(async (patch: { enabled?: boolean }) => ({
            ...devState,
            ...patch,
          })),
          onState: () => () => {},
          openDevTools: vi.fn(async () => ({ ok: true as const })),
        },
      };

      render(
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <MemoryRouter
              initialEntries={[
                `/t/${runtime.seed.tenant.id}/rooms/room-1/chat`,
              ]}
            >
              <Routes>
                <Route
                  element={
                    <DeveloperModeProvider>
                      <DebugDrawerOpener />
                      <PocketNotePanel
                        anchor={pocketAnchor}
                        closeRef={closeRef}
                        onClose={vi.fn()}
                        tenantId={runtime.seed.tenant.id}
                      />
                      <DebugPanelDrawer />
                    </DeveloperModeProvider>
                  }
                  path="/t/:tenantId/rooms/:roomId/chat"
                />
              </Routes>
            </MemoryRouter>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );

      const pocketDialog = await screen.findByRole("dialog", {
        name: "Pocket notes",
      });
      await waitFor(() => {
        fireEvent.click(
          screen.getByRole("button", { name: "Open debug drawer" }),
        );
        expect(screen.getByTestId("developer-debug-panel")).toBeInTheDocument();
      });
      const debugDrawer = screen.getByTestId("developer-debug-panel");

      // Even though PocketNotePanel is appended to document.body after #root,
      // DebugPanelDrawer's z-50 sits strictly above PocketNotePanel's z-[47].
      expect(
        Boolean(
          debugDrawer.compareDocumentPosition(pocketDialog) &
          Node.DOCUMENT_POSITION_FOLLOWING,
        ),
      ).toBe(true);
      expect(numericZIndexFromClass(pocketDialog)).toBe(47);
      expect(numericZIndexFromClass(debugDrawer)).toBe(50);
      expect(numericZIndexFromClass(debugDrawer)).toBeGreaterThan(
        numericZIndexFromClass(pocketDialog),
      );

      pocketAnchor.remove();
    },
  );

  it("portals LiveCenterFilterPopover out of z-40 sidebar into document.body (or enclosing open dialog) at fixed z-50", () => {
    function SidebarFilterHarness() {
      const triggerRef = useRef<HTMLButtonElement>(null);
      const popoverRef = useRef<HTMLDivElement>(null);
      return (
        <aside className="app-navigation relative z-40" data-testid="z40-nav">
          <button
            data-testid="filter-trigger"
            ref={(el) => {
              triggerRef.current = el;
              if (el) {
                el.getBoundingClientRect = () => new DOMRect(280, 10, 28, 28);
              }
            }}
            type="button"
          >
            Filter
          </button>
          <LiveCenterFilterPopover
            agentOptions={[]}
            anchorRef={triggerRef}
            counts={{
              closed: 0,
              inProgress: 1,
              needsYou: 1,
              planned: 0,
              totalOpen: 2,
              waiting: 0,
            }}
            filter={DEFAULT_LIVE_CENTER_FILTER}
            filterActive={false}
            popoverRef={popoverRef}
            setFilter={vi.fn()}
          />
        </aside>
      );
    }

    const { unmount } = render(<SidebarFilterHarness />);
    const sidebar = screen.getByTestId("z40-nav");
    const popover = screen.getByTestId("live-center-filter-popover");

    // Must escape the z-40 sidebar stacking context into document.body at fixed z-50.
    expect(sidebar.contains(popover)).toBe(false);
    expect(popover.parentElement).toBe(document.body);
    expect(popover).toHaveClass("fixed", "z-50");
    expect(popover.style.top).toBe("44px");
    expect(popover.style.left).toBe("52px");
    unmount();

    // Inside an open native <dialog open> (e.g., mobile navigation drawer),
    // the portal must attach to the open dialog so top-layer hit-testing works.
    function DialogFilterHarness() {
      const triggerRef = useRef<HTMLButtonElement>(null);
      const popoverRef = useRef<HTMLDivElement>(null);
      return (
        <dialog data-testid="open-dialog-host" open>
          <button ref={triggerRef} type="button">
            Filter
          </button>
          <LiveCenterFilterPopover
            agentOptions={[]}
            anchorRef={triggerRef}
            counts={{
              closed: 0,
              inProgress: 0,
              needsYou: 0,
              planned: 0,
              totalOpen: 0,
              waiting: 0,
            }}
            filter={DEFAULT_LIVE_CENTER_FILTER}
            filterActive={false}
            popoverRef={popoverRef}
            setFilter={vi.fn()}
          />
        </dialog>
      );
    }

    render(<DialogFilterHarness />);
    const dialogHost = screen.getByTestId("open-dialog-host");
    const dialogPopover = screen.getByTestId("live-center-filter-popover");
    expect(dialogPopover.parentElement).toBe(dialogHost);
    expect(dialogPopover).toHaveClass("fixed", "z-50");
  });
});
