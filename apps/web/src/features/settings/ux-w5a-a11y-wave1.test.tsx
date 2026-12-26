import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ActionHomeFeed } from "@/features/action-home/action-home-feed";
import type { ActionHomeController } from "@/features/action-home/action-home-queries";
import { AirgapProvider } from "@/features/airgap/airgap-context";
import { CoreModulesProvider } from "@/features/core-modules";
import { LocalCredentialVaultSection } from "@/features/credential-vault/local-credential-vault-section";
import { DebugPanelDrawer } from "@/features/developer-mode/debug-panel/debug-panel-drawer";
import {
  DeveloperModeProvider,
  useDeveloperMode,
} from "@/features/developer-mode/developer-mode-context";
import { resetDeveloperModeStoreForTest } from "@/features/developer-mode/developer-mode-store";
import { setExperimentalFeatureEnabled } from "@/features/labs/experimental-features-store";
import { ComputerCanDoPage } from "@/features/local-computer/computer-can-do-page";
import { ComputerDetail } from "@/features/local-computer/computer-detail";
import { ServerConnection } from "@/features/local-computer/server-connection";
import { SegmentedBar } from "@/features/local-models/viz/segmented-bar";
import { DeepLinkAirgapConfirmBanner } from "@/features/local-vaults/deep-link-ask-banner";
import {
  dismissPendingDeepLinkAirgapConfirmation,
  setPendingDeepLinkAirgapConfirmation,
} from "@/features/local-vaults/deep-link-store";
import { LocalVaultsSettingsPage } from "@/features/local-vaults/local-vaults-settings-page";
import { closeTearOff, openTearOff } from "@/features/pinned-widgets/tear-off";
import { TearOffHost } from "@/features/pinned-widgets/tear-off-host";
import {
  DEFAULT_RESOURCE_POLICY,
  type ResourceHealth,
  type ResourceSnapshot,
} from "@/features/resource-manager/resource-manager-client";
import { ResourceHealthCapsule } from "@/features/resource-manager/resource-health-capsule";
import { LocalSkillsPanel } from "@/features/skills/local-skills-panel";
import { SkillUploadDialog } from "@/features/skills/skill-upload-dialog";
import { StorageOverviewHeader } from "@/features/storage-manager-lingerx/storage-overview-header";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubLocalComputerPage,
  TeamHubTenantUsageDailyBucket,
} from "@/features/teamhub/teamhub-types";
import { DailyTokenBarChart } from "@/features/usage-telemetry/daily-token-bar-chart";
import {
  renderWikiSurfaces,
  serveWikiDocuments,
  wikiDocument,
} from "@/features/wiki/wiki.test-support";
import { defineGlobalProperty } from "@/test/global-properties";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { ChannelCard } from "./channel-card";
import { ChannelsSettingsPage } from "./channels-settings-page";
import { PhonesSettingsPage } from "./phones-settings-page";
import { PointChatLivePreview } from "./point-chat-live-preview";
import { PointChatQuickActionsSection } from "./point-chat-quick-actions-section";
import {
  DEFAULT_POINT_CHAT_QUICK_ACTIONS,
  normalizePointChatSettings,
} from "./point-chat-settings-model";
import { ToolBrowserPanel } from "./tools-lingerx/panels/tool-browser-panel";
import { ToolComputerUsePanel } from "./tools-lingerx/panels/tool-computer-use-panel";
import { ToolDshExtensionsPanel } from "./tools-lingerx/panels/tool-dsh-extensions-panel";

function makeQueryClient() {
  return new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
}

afterEach(() => {
  cleanup();
  closeTearOff();
  dismissPendingDeepLinkAirgapConfirmation();
  resetDeveloperModeStoreForTest();
  window.localStorage?.clear();
  vi.restoreAllMocks();
});

describe("UX Wave 5A — Accessibility & Keyboard Wave 1", () => {
  describe("Group 1: Nameless icon buttons & mislabeled controls", () => {
    it("gives all Point & Chat icon-picker buttons and row actions accessible names", () => {
      render(
        <PointChatQuickActionsSection
          actions={[
            ...DEFAULT_POINT_CHAT_QUICK_ACTIONS.slice(0, 1),
            {
              id: "custom-review",
              kind: "prompt",
              label: "Review PR",
              icon: "code",
              enabled: true,
              prompt: "Review this diff",
              submitMode: "send",
            },
          ]}
          agents={[]}
          onToggleSmartOrdering={vi.fn()}
          onUpdateActions={vi.fn()}
          saving={false}
          smartOrdering
        />,
      );

      expect(
        screen.getByRole("button", { name: "Move Review PR up" }),
      ).toBeVisible();
      expect(
        screen.getByRole("button", { name: "Edit Review PR" }),
      ).toBeVisible();
      const deleteBtn = screen.getByRole("button", {
        name: "Delete Review PR",
      });
      expect(deleteBtn).toHaveAttribute("data-voice-risk", "never");

      fireEvent.click(screen.getByTestId("point-chat-add-action"));
      const iconGroup = screen.getByRole("group", {
        name: "Quick action icon",
      });
      const iconButtons = within(iconGroup).getAllByRole("button");
      expect(iconButtons.length).toBeGreaterThanOrEqual(10);
      for (const button of iconButtons) {
        expect(button.getAttribute("aria-label")?.trim()).toBeTruthy();
      }
    });

    it("gives LocalVaultsSettingsPage CLI PATH copy button a localized accessible name", async () => {
      const runtime = createTestTeamHubRuntime();
      runtime.server.on(
        "GET",
        "/v0/tenants/{tenantId}/local-computers",
        () => ({
          items: [],
        }),
      );
      defineGlobalProperty(window, "lingerDesktop", {
        value: {
          localVaults: {
            getCliStatus: async () => ({
              installed: true,
              onPath: false,
              supported: true,
              shellSnippet: 'export PATH="$HOME/.local/bin:$PATH"',
            }),
            installCli: async () => ({
              ok: true,
              installed: true,
              onPath: true,
              supported: true,
              shellSnippet: "",
            }),
            list: async () => ({ items: [] }),
            pickAndMount: async () => null,
            unmount: async () => ({ ok: true }),
            search: async () => ({ hits: [], duration_ms: 1 }),
            openInObsidian: async () => undefined,
            revealFile: async () => undefined,
            readFile: async () => ({ content: "" }),
          },
        },
      });

      render(
        <QueryClientProvider client={makeQueryClient()}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <MemoryRouter initialEntries={["/t/t1/settings/knowledge-vaults"]}>
              <Routes>
                <Route
                  element={<LocalVaultsSettingsPage />}
                  path="/t/:tenantId/settings/knowledge-vaults"
                />
              </Routes>
            </MemoryRouter>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );

      expect(
        await screen.findByRole("button", { name: "Copy CLI PATH command" }),
      ).toBeVisible();
    });

    it("names the ResourceHealthCapsule dialog container via aria-labelledby", async () => {
      const health: ResourceHealth = {
        sampledAtMs: Date.now(),
        daemonReachable: true,
        hostMemoryPressure: "critical",
        hostRamTotalBytes: 24 * 1024 ** 3,
        hostRamAvailableBytes: 0.9 * 1024 ** 3,
        hostRamUsedBytes: 23.1 * 1024 ** 3,
        hostSwapUsedBytes: 9.0 * 1024 ** 3,
        hostSwapTotalBytes: 12 * 1024 ** 3,
        hostCompressedBytes: 0,
        loadAvg: [1.2, 1.0, 0.9],
        activeOperationsCount: 0,
        parkedResidentsCount: 0,
        loadedModelsCount: 0,
        knownOrphanCount: 1,
        knownOrphanBytes: 512 * 1024 ** 2,
        reclaimableEstimateBytes: 512 * 1024 ** 2,
        backpressureActive: false,
        electronMemoryBytes: 150 * 1024 ** 2,
        nativeServicesMemoryBytes: 150 * 1024 ** 2,
        totalLingerXMemoryBytes: 812 * 1024 ** 2,
      };
      const snapshot: ResourceSnapshot = {
        sampledAtMs: health.sampledAtMs,
        daemonReachable: true,
        host: {
          platform: "darwin",
          ramTotalBytes: health.hostRamTotalBytes,
          ramUsedBytes: health.hostRamUsedBytes,
          ramAvailableBytes: health.hostRamAvailableBytes,
          compressedBytes: 0,
          swapUsedBytes: 0,
          swapTotalBytes: health.hostSwapTotalBytes,
          memoryPressure: "warning",
          backpressureActive: false,
          loadAvg: health.loadAvg,
          cpuCores: 8,
        },
        summary: {
          totalLingerXMemoryBytes: health.totalLingerXMemoryBytes,
          activeTasksBytes: 0,
          localModelsBytes: 0,
          parkedResidentsBytes: 0,
          coreEngineBytes: 300 * 1024 ** 2,
          orphanBytes: 512 * 1024 ** 2,
          reclaimableEstimateBytes: 512 * 1024 ** 2,
          activeOperationsCount: 0,
          orphanCount: 1,
          parkedResidentsCount: 0,
          loadedModelsCount: 0,
          totalProcessCount: 2,
        },
        groups: [],
        coreServices: [],
        tasks: [],
        models: [],
        processes: [],
        policy: DEFAULT_RESOURCE_POLICY,
      };

      render(
        <MemoryRouter>
          <ResourceHealthCapsule
            client={{
              getHealth: async () => health,
              getSnapshot: async () => snapshot,
              runAction: async (request) => ({
                ok: true,
                action: request.action,
                affectedCount: 0,
                reclaimedBytesEstimate: 0,
              }),
              exportSnapshot: async () => ({
                ok: true,
                path: "/tmp/snapshot.json",
                filename: "snapshot.json",
                sizeBytes: 128,
              }),
              getPolicy: async () => DEFAULT_RESOURCE_POLICY,
              setPolicy: async (policy) => policy,
            }}
            defaultOpen
            modeOverride="expert"
            tenantId="t1"
          />
        </MemoryRouter>,
      );

      const dialog = await screen.findByRole("dialog");
      expect(dialog).toHaveAccessibleName();
      expect(dialog.getAttribute("aria-labelledby")).toBeTruthy();
    });

    it("labels ActionHomeFeed receipt dismiss button as Dismiss notice rather than Collapse", () => {
      const dismissReceipt = vi.fn();
      const controller: ActionHomeController = {
        items: [],
        mutedRules: [],
        busyItemIds: new Set(),
        isLoading: false,
        isRefreshing: false,
        error: null,
        undoing: false,
        receipt: {
          id: "receipt-1",
          message: "Rule saved",
          tone: "success",
        },
        dismissReceipt,
        executeVerb: vi.fn(),
        ignoreOnce: vi.fn(),
        muteSimilar: vi.fn(),
        refresh: vi.fn(),
        runUndo: vi.fn(),
      };

      render(
        <MemoryRouter>
          <ActionHomeFeed
            controller={controller}
            tenantId="t1"
            variant="home"
          />
        </MemoryRouter>,
      );

      const dismissButton = screen.getByRole("button", {
        name: "Dismiss notice",
      });
      expect(dismissButton).toBeVisible();
      expect(screen.queryByRole("button", { name: "Collapse" })).toBeNull();
      fireEvent.click(dismissButton);
      expect(dismissReceipt).toHaveBeenCalledTimes(1);
    });

    it("labels ServerConnection token copy button as Copy token", async () => {
      const runtime = createTestTeamHubRuntime();
      runtime.server.on(
        "POST",
        "/v0/tenants/{tenantId}/local-computer-enrollments",
        () => ({
          authorization_code: "a".repeat(43),
          computer_id: "comp-1",
          enrollment_id: "enr-1",
          expires_at: "2099-12-31T23:59:59Z",
        }),
      );

      render(
        <TeamHubRuntimeProvider runtime={runtime}>
          <ServerConnection
            originOverride="https://hub.example.test"
            tenantId="t1"
          />
        </TeamHubRuntimeProvider>,
      );

      fireEvent.click(screen.getByText(/Connect a server/));
      fireEvent.change(screen.getByLabelText("Server name"), {
        target: { value: "Build Server" },
      });
      fireEvent.click(
        screen.getByRole("button", { name: "Generate connection token" }),
      );

      expect(
        await screen.findByRole("button", { name: "Copy token" }),
      ).toBeVisible();
      expect(
        screen.getByRole("button", { name: "Copy command" }),
      ).toBeVisible();
    });
  });

  describe("Group 2: Focus traps, Escape boundaries & semantic landmarks", () => {
    it("traps Tab and root-container Shift+Tab in DebugPanelDrawer, respects defaultPrevented Escape, and restores opener focus", async () => {
      const devState = {
        enabled: true,
        cdpEnabled: false,
        cdpPort: 9222,
        savedCdpAddress: "127.0.0.1:9222",
        clientId: "client-test-1",
        cdpRuntime: {
          active: false,
          host: "127.0.0.1" as const,
          port: 9222,
          address: "127.0.0.1:9222",
          source: "disabled" as const,
          bindState: "inactive" as const,
        },
        restartRequired: false,
        devToolsAvailable: true,
      };
      defineGlobalProperty(window, "lingerDesktop", {
        value: {
          developerMode: {
            getState: async () => devState,
            update: async () => devState,
            onState: () => () => undefined,
            openDevTools: async () => ({ ok: true as const }),
          },
        },
      });
      const runtime = createTestTeamHubRuntime();

      function Harness() {
        const { debugPanelOpen, openDebugPanel, state } = useDeveloperMode();
        return (
          <>
            <button
              data-ready={state.enabled ? "1" : "0"}
              data-testid="outside-opener"
              onClick={() => openDebugPanel("runtime")}
              type="button"
            >
              Open debug
            </button>
            {debugPanelOpen ? <DebugPanelDrawer /> : null}
          </>
        );
      }

      render(
        <QueryClientProvider client={makeQueryClient()}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <AirgapProvider>
              <DeveloperModeProvider>
                <MemoryRouter initialEntries={["/t/t1/rooms/r1"]}>
                  <Routes>
                    <Route
                      element={<Harness />}
                      path="/t/:tenantId/rooms/:roomId"
                    />
                  </Routes>
                </MemoryRouter>
              </DeveloperModeProvider>
            </AirgapProvider>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
        { reactStrictMode: true },
      );

      const opener = screen.getByTestId("outside-opener");
      await waitFor(() => {
        expect(opener).toHaveAttribute("data-ready", "1");
      });
      opener.focus();
      fireEvent.click(opener);

      const drawer = await screen.findByRole("dialog");
      expect(drawer).toHaveAttribute("aria-modal", "true");

      // Collect visible focusables inside the drawer (excluding tabIndex=-1 backdrop)
      const focusables = Array.from(
        drawer.querySelectorAll<HTMLElement>(
          'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
        ),
      ).filter((el) => el.tabIndex >= 0);
      expect(focusables.length).toBeGreaterThanOrEqual(2);
      const first = focusables[0]!;
      const last = focusables[focusables.length - 1]!;

      // Critical: root-container Shift+Tab MUST wrap to last and never escape
      drawer.focus();
      expect(document.activeElement).toBe(drawer);
      fireEvent.keyDown(window, { key: "Tab", shiftKey: true });
      expect(document.activeElement).toBe(last);

      // Tab from last wraps to first
      fireEvent.keyDown(window, { key: "Tab" });
      expect(document.activeElement).toBe(first);

      // Shift+Tab from first wraps to last
      fireEvent.keyDown(window, { key: "Tab", shiftKey: true });
      expect(document.activeElement).toBe(last);

      // Default-prevented Escape (e.g. from nested dialog) must NOT close drawer
      const preventedEscape = new KeyboardEvent("keydown", {
        key: "Escape",
        cancelable: true,
      });
      preventedEscape.preventDefault();
      act(() => {
        window.dispatchEvent(preventedEscape);
      });
      expect(screen.getByRole("dialog")).toBeInTheDocument();

      // A native modal consumes Escape via cancel, after keydown bubbles.
      const foreground = document.createElement("dialog");
      foreground.open = true;
      foreground.dataset.modal = "true";
      const action = document.createElement("button");
      foreground.append(action);
      document.body.append(foreground);
      try {
        action.focus();
        expect(fireEvent.keyDown(action, { key: "Tab" })).toBe(true);
        expect(action).toHaveFocus();
        expect(fireEvent.keyDown(action, { key: "Escape" })).toBe(true);
        expect(drawer).toBeInTheDocument();
      } finally {
        foreground.remove();
      }
      last.focus();

      // Unhandled Escape closes drawer and restores focus to opener via microtask
      fireEvent.keyDown(window, { key: "Escape" });
      await waitFor(() => {
        expect(screen.queryByRole("dialog")).toBeNull();
      });
      await waitFor(() => {
        expect(document.activeElement).toBe(opener);
      });
    });

    it("closes TearOffHost on Escape only when no foreground modal is open and restores focus to opener", async () => {
      setExperimentalFeatureEnabled(undefined, "tear-off-pinned-cards", true);
      vi.spyOn(window, "open").mockReturnValue(null);
      const runtime = createTestTeamHubRuntime();
      const queryClient = makeQueryClient();
      const { rerender } = render(
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <button data-testid="tear-off-opener" type="button">
              Open card
            </button>
            <TearOffHost rooms={[]} tenantId="t1" />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );

      const opener = screen.getByTestId("tear-off-opener");
      opener.focus();
      act(() => {
        openTearOff({
          messageId: "m1",
          roomId: "r1",
          tenantId: "t1",
          text: "Pinned draft",
        });
      });

      const aside = await screen.findByRole("complementary");
      expect(aside).toBeVisible();
      expect(
        aside === document.activeElement ||
          aside.contains(document.activeElement),
      ).toBe(true);

      // Foreground modal mounted AFTER TearOffHost must not have its Escape hijacked
      rerender(
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <button data-testid="tear-off-opener" type="button">
              Open card
            </button>
            <TearOffHost rooms={[]} tenantId="t1" />
            <div aria-label="Foreground modal" aria-modal="true" role="dialog">
              <button type="button">Modal action</button>
            </div>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );
      fireEvent.keyDown(window, { key: "Escape" });
      expect(screen.getByRole("complementary")).toBeVisible();

      // Once foreground modal unmounts, Escape dismisses TearOffHost and restores opener focus
      rerender(
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <button data-testid="tear-off-opener" type="button">
              Open card
            </button>
            <TearOffHost rooms={[]} tenantId="t1" />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );
      fireEvent.keyDown(window, { key: "Escape" });
      await waitFor(() => {
        expect(screen.queryByRole("complementary")).toBeNull();
      });
      await waitFor(() => {
        expect(document.activeElement).toBe(opener);
      });
    });

    it("focuses safe cancel button in DeepLinkAirgapConfirmBanner, yields Escape to foreground modals, and restores focus", async () => {
      const runtime = createTestTeamHubRuntime();
      const queryClient = makeQueryClient();
      const { rerender } = render(
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <AirgapProvider>
              <button data-testid="airgap-opener" type="button">
                Trigger
              </button>
              <DeepLinkAirgapConfirmBanner onOpenSettings={vi.fn()} />
            </AirgapProvider>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );

      const opener = screen.getByTestId("airgap-opener");
      opener.focus();
      act(() => {
        setPendingDeepLinkAirgapConfirmation({
          id: "confirm-1",
          action: "off",
          receivedAt: new Date().toISOString(),
        });
      });

      const alertDialog = await screen.findByRole("alertdialog");
      expect(alertDialog).toHaveAccessibleName();
      // P2: initial focus lands on the safe close/cancel button, NOT the primary data-voice-risk="never" button
      const safeCloseButton = alertDialog.querySelector<HTMLElement>(
        "button[data-voice-close]",
      );
      expect(safeCloseButton).toBeTruthy();
      expect(document.activeElement).toBe(safeCloseButton);
      expect(document.activeElement).not.toHaveAttribute(
        "data-voice-risk",
        "never",
      );

      // P1-2: foreground modal mounted AFTER banner must not have its Escape hijacked
      rerender(
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <AirgapProvider>
              <button data-testid="airgap-opener" type="button">
                Trigger
              </button>
              <DeepLinkAirgapConfirmBanner onOpenSettings={vi.fn()} />
              <div
                aria-label="Foreground modal"
                aria-modal="true"
                role="dialog"
              >
                <button type="button">Modal action</button>
              </div>
            </AirgapProvider>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );
      fireEvent.keyDown(window, { key: "Escape" });
      expect(screen.getByRole("alertdialog")).toBeVisible();

      // Once foreground modal unmounts, Escape dismisses banner and restores opener focus
      rerender(
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <AirgapProvider>
              <button data-testid="airgap-opener" type="button">
                Trigger
              </button>
              <DeepLinkAirgapConfirmBanner onOpenSettings={vi.fn()} />
            </AirgapProvider>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );
      fireEvent.keyDown(window, { key: "Escape" });
      await waitFor(() => {
        expect(screen.queryByRole("alertdialog")).toBeNull();
      });
      await waitFor(() => {
        expect(document.activeElement).toBe(opener);
      });
    });

    it("exposes <main> landmark in ComputerCanDoPage and <h1> in Desktop Phones Remote/Relay tab", async () => {
      const runtime = createTestTeamHubRuntime();
      runtime.server.on(
        "GET",
        "/v0/tenants/{tenantId}/local-computers",
        () => ({
          items: [
            {
              computer_id: "c1",
              display_name: "Studio Mac",
              platform: "darwin",
              status: "online",
              runtimes: [],
            },
          ],
        }),
      );
      runtime.server.on(
        "GET",
        "/v0/tenants/{tenantId}/local-computers/{computerId}/permissions",
        () => ({
          host: "desktop",
          platform: "darwin",
          subjects: [],
        }),
      );
      runtime.server.on(
        "GET",
        "/v0/tenants/{tenantId}/local-computers/{computerId}/app-grants",
        () => ({ items: [] }),
      );

      const canDoView = render(
        <QueryClientProvider client={makeQueryClient()}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <MemoryRouter
              initialEntries={["/t/t1/settings/computers/c1/can-do"]}
            >
              <Routes>
                <Route
                  element={<ComputerCanDoPage />}
                  path="/t/:tenantId/settings/computers/:computerId/can-do"
                />
              </Routes>
            </MemoryRouter>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );
      expect(screen.getByRole("main")).toBeVisible();
      canDoView.unmount();

      // Desktop Phones Remote/Relay tab exposes an <h1>
      runtime.server.on("GET", "/v0/me/phones", () => ({ items: [] }));
      runtime.server.on("GET", "/v0/mobile/relays", () => ({
        enabled: false,
        items: [],
        links_off: false,
      }));
      defineGlobalProperty(window, "lingerDesktop", {
        value: {
          platform: "darwin",
          mobileCompanion: {
            getState: async () => ({
              running: false,
              hostName: "Demo Mac",
              addresses: { lan: [], tailscale: [] },
              config: {
                enabled: false,
                port: 48210,
                tls: true,
                advertiseMdns: false,
              },
              devices: [],
            }),
            onState: () => () => undefined,
            run: vi.fn(),
            openWindow: vi.fn(),
          },
        },
      });

      render(
        <QueryClientProvider client={makeQueryClient()}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <PhonesSettingsPage />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );
      fireEvent.click(
        screen.getByRole("button", { name: "Remote Relay (Away from Wi-Fi)" }),
      );
      const heading = await screen.findByRole("heading", { level: 1 });
      expect(heading).toBeVisible();
    });
  });

  describe("Group 3: Zero nested interactives, zero role=img/progressbar traps, and roving Tab", () => {
    it("renders zero nested interactive elements across tool panels, ChannelCard, and SkillUploadDialog", async () => {
      const runtime = createTestTeamHubRuntime();
      runtime.server.on(
        "GET",
        "/v0/tenants/{tenantId}/local-computers",
        () => ({
          items: [],
        }),
      );
      runtime.server.on("GET", "/v0/web-search/site-authorizations", () => ({
        items: [
          {
            id: "grant-1",
            site_domain: "docs.example.test",
            agent_display_name: "Nova",
            scope: "always",
          },
        ],
      }));

      const onToggleExpanded = vi.fn();
      const { container, unmount } = render(
        <QueryClientProvider client={makeQueryClient()}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <CoreModulesProvider>
              <MemoryRouter initialEntries={["/t/t1/settings/tools/browser"]}>
                <Routes>
                  <Route
                    element={
                      <>
                        <ToolBrowserPanel />
                        <ToolComputerUsePanel />
                        <ToolDshExtensionsPanel />
                        <ChannelCard
                          collapsible
                          enabled
                          expanded={false}
                          icon={<span>icon</span>}
                          onToggle={vi.fn()}
                          onToggleExpanded={onToggleExpanded}
                          switchLabel="Use Telegram"
                          title="Telegram"
                        >
                          <div>Body</div>
                        </ChannelCard>
                      </>
                    }
                    path="/t/:tenantId/settings/tools/browser"
                  />
                </Routes>
              </MemoryRouter>
            </CoreModulesProvider>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );

      expect(
        await screen.findByRole("button", {
          name: "Revoke docs.example.test for Nova",
        }),
      ).toBeVisible();
      expect(container.querySelector("a button")).toBeNull();
      expect(container.querySelector("button button")).toBeNull();
      expect(container.querySelector('[role="button"] button')).toBeNull();
      // P1-1: clicking the right aria-hidden chevron toggles expansion without adding a duplicate button
      const channelCard = screen
        .getByRole("button", { name: /Telegram/ })
        .closest("section")!;
      const chevron = channelCard.querySelector<HTMLElement>(
        'span[aria-hidden="true"]',
      );
      expect(chevron).toBeTruthy();
      fireEvent.click(chevron!);
      expect(onToggleExpanded).toHaveBeenCalledTimes(1);
      unmount();

      // SkillUploadDialog upload tab has zero nested interactives
      render(
        <QueryClientProvider client={makeQueryClient()}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <SkillUploadDialog
              agents={[]}
              initialMode="upload"
              onClose={vi.fn()}
              tenantId="t1"
            />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );
      expect(document.body.querySelector('[role="button"] button')).toBeNull();
    });

    it("keeps interactive buttons out of role=img/progressbar and implements roving Arrow keys on DailyTokenBarChart", () => {
      const { container } = render(
        <MemoryRouter>
          <StorageOverviewHeader
            desktopSummary={{
              scannedAtMs: Date.now(),
              cached: false,
              daemonStatus: "online",
              activeOperationsCount: 0,
              truncated: false,
              totalLingerBytes: 12 * 1024 ** 3,
              totalReclaimableBytes: 128 * 1024 ** 2,
              disk: {
                available: true,
                availableBytes: 100 * 1024 ** 3,
                freeBytes: 100 * 1024 ** 3,
                usedBytes: 412 * 1024 ** 3,
                totalBytes: 512 * 1024 ** 3,
              },
              buckets: {
                libraryBytes: 2 * 1024 ** 3,
                assistantsBytes: 1 * 1024 ** 3,
                modelsBytes: 8 * 1024 ** 3,
                databaseBackupsBytes: 512 * 1024 ** 2,
                logsPreviewsBytes: 256 * 1024 ** 2,
                reclaimableBytes: 128 * 1024 ** 2,
                userWorkspaceBytes: 512 * 1024 ** 2,
              },
              entries: [],
              daemonContexts: [],
            }}
            isDesktopAvailable
            isRefreshing={false}
            mode="simple"
            onChangeMode={vi.fn()}
            onRefresh={vi.fn()}
            onSelectSegment={vi.fn()}
            tenantId="t1"
          />
          <SegmentedBar
            ariaLabel="Memory allocation"
            onSelect={vi.fn()}
            role="progressbar"
            segments={[
              {
                id: "weights",
                label: "Weights",
                value: 60,
                colorVar: "var(--telemetry-weights)",
              },
              {
                id: "kv",
                label: "KV Cache",
                value: 40,
                colorVar: "var(--telemetry-kv)",
              },
            ]}
            total={100}
            valueNow={100}
          />
        </MemoryRouter>,
      );

      expect(container.querySelector('[role="img"] button')).toBeNull();
      expect(container.querySelector('[role="progressbar"] button')).toBeNull();
      expect(screen.getByRole("progressbar")).toBeInTheDocument();

      // 90-day DailyTokenBarChart exposes exactly 1 tabIndex=0 entry point & responds to Arrow/Home/End
      const buckets: TeamHubTenantUsageDailyBucket[] = Array.from(
        { length: 90 },
        (_, i) => ({
          date: `2026-01-${String((i % 28) + 1).padStart(2, "0")}`,
          local_tokens: 1000 + i * 10,
          cloud_cached_tokens: 200,
          cloud_uncached_tokens: 100,
          output_tokens: 300,
          runs: 2,
          compactions: 0,
          failures: 0,
        }),
      ).map((bucket, idx) => ({
        ...bucket,
        date: `2026-${String(Math.floor(idx / 30) + 1).padStart(2, "0")}-${String((idx % 30) + 1).padStart(2, "0")}`,
      }));

      const chartView = render(<DailyTokenBarChart buckets={buckets} />);
      const tabbableBars = chartView.container.querySelectorAll(
        'g[data-day][tabindex="0"]',
      );
      expect(tabbableBars).toHaveLength(1);
      const firstBar = tabbableBars[0] as HTMLElement;
      firstBar.focus();
      expect(
        fireEvent.keyDown(firstBar, { key: "ArrowRight", altKey: true }),
      ).toBe(true);
      expect(fireEvent.keyDown(firstBar, { key: "End", ctrlKey: true })).toBe(
        true,
      );
      expect(document.activeElement).toBe(firstBar);
      fireEvent.keyDown(firstBar, { key: "ArrowRight" });
      expect(document.activeElement?.getAttribute("data-day")).toBe(
        buckets[1]!.date,
      );
      fireEvent.keyDown(document.activeElement!, { key: "End" });
      expect(document.activeElement?.getAttribute("data-day")).toBe(
        buckets[89]!.date,
      );
      fireEvent.keyDown(document.activeElement!, { key: "Home" });
      expect(document.activeElement?.getAttribute("data-day")).toBe(
        buckets[0]!.date,
      );
    });

    it("keeps a single tabIndex=0 stop in LocalSkillsPanel filter bar when switching computers drops the selected harness", async () => {
      const runtime = createTestTeamHubRuntime();
      runtime.server.on(
        "GET",
        "/v0/tenants/{tenantId}/local-computers",
        () => ({
          items: [
            {
              computer_id: "comp-a",
              display_name: "Studio Mac",
              platform: "darwin",
              status: "online",
              upgrade_required: false,
              active_operations: 0,
              workspace_grants: [],
              runtimes: [
                { type: "codex", status: "ready", models: [] },
                { type: "claude", status: "ready", models: [] },
              ],
            },
            {
              computer_id: "comp-b",
              display_name: "Linux Box",
              platform: "linux",
              status: "online",
              upgrade_required: false,
              active_operations: 0,
              workspace_grants: [],
              runtimes: [{ type: "claude", status: "ready", models: [] }],
            },
          ],
        }),
      );
      runtime.server.on(
        "GET",
        "/v0/tenants/{tenantId}/skill-manifests",
        () => ({
          items: [],
          page: { has_more: false },
        }),
      );
      runtime.server.on(
        "POST",
        "/v0/tenants/{tenantId}/local-computers/{computerId}/skill-scans",
        () => ({ items: [] }),
      );

      const queryClient = makeQueryClient();
      const { rerender } = render(
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <MemoryRouter>
              <LocalSkillsPanel fixedComputerId="comp-a" tenantId="t1" />
            </MemoryRouter>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );

      const codexBtn = await screen.findByRole("button", { name: "Codex" });
      fireEvent.click(codexBtn);
      expect(codexBtn).toHaveAttribute("tabindex", "0");

      // Switch to comp-b where codex runtime does not exist
      rerender(
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <MemoryRouter>
              <LocalSkillsPanel fixedComputerId="comp-b" tenantId="t1" />
            </MemoryRouter>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );

      await waitFor(() => {
        expect(screen.queryByRole("button", { name: "Codex" })).toBeNull();
      });
      const filterGroup = screen.getByRole("group", { name: "All harnesses" });
      const filterButtons = within(filterGroup).getAllByRole("button");
      const tabbableButtons = filterButtons.filter(
        (btn) => btn.getAttribute("tabindex") === "0",
      );
      expect(tabbableButtons).toHaveLength(1);
      expect(tabbableButtons[0]).toHaveTextContent("All harnesses");
    });

    it("uses macOS-safe button group with Arrow roving in PointChatLivePreview", () => {
      render(
        <PointChatLivePreview
          airgapEnabled={false}
          selectedAgent={undefined}
          settings={normalizePointChatSettings({
            enabled: true,
            shortcut: "CommandOrControl+Alt+Shift+Space",
            includeScreenshot: true,
            includeSurroundingContext: true,
            defaultAgentActorId: "another-me",
          })}
        />,
      );
      expect(screen.queryByRole("tab")).toBeNull();
      const scenarioGroup = screen.getByRole("group", {
        name: "Preview scenario",
      });
      const buttons = within(scenarioGroup).getAllByRole("button");
      expect(buttons).toHaveLength(3);
      buttons[0]!.focus();
      for (const key of [
        { key: "ArrowLeft", altKey: true },
        { key: "ArrowRight", metaKey: true },
        { key: "End", shiftKey: true },
        { key: "ArrowRight", isComposing: true },
        { key: "ArrowRight", keyCode: 229 },
      ]) {
        expect(fireEvent.keyDown(buttons[0]!, key)).toBe(true);
        expect(buttons[0]).toHaveFocus();
        expect(buttons[0]).toHaveAttribute("aria-pressed", "true");
      }
      fireEvent.keyDown(buttons[0]!, { key: "ArrowRight" });
      expect(document.activeElement).toBe(buttons[1]);
      expect(buttons[1]).toHaveAttribute("aria-pressed", "true");
    });
  });

  describe("Group 4: Target-scoped aria-labels on repeated actions", () => {
    it("scopes repeated AI coding tool buttons in ComputerDetail with tool display names", () => {
      const computer: TeamHubLocalComputerPage["items"][number] = {
        computer_id: "comp-1",
        display_name: "Demo Mac",
        platform: "darwin",
        status: "online",
        daemon_version: "0.9.0",
        recommended_version: "0.9.0",
        upgrade_required: false,
        active_operations: 0,
        workspace_grants: [],
        runtimes: [
          { type: "codex", status: "not_installed", models: [] },
          { type: "claude", status: "not_installed", models: [] },
          { type: "pi", status: "not_installed", models: [] },
          { type: "antigravity", status: "not_installed", models: [] },
          { type: "gemini", status: "not_installed", models: [] },
          { type: "cursor", status: "not_installed", models: [] },
          { type: "opencode", status: "not_installed", models: [] },
          { type: "hermes", status: "not_installed", models: [] },
        ],
      };

      render(
        <MemoryRouter>
          <ComputerDetail
            agents={[]}
            computer={computer}
            localModelsHref="/t/t1/settings/models"
            tenantId="t1"
          />
        </MemoryRouter>,
      );

      expect(screen.getByRole("button", { name: "Add Codex" })).toBeVisible();
      expect(
        screen.getByRole("button", { name: "Add Claude Code" }),
      ).toBeVisible();
      expect(screen.getByRole("button", { name: "Set up Pi" })).toBeVisible();
      expect(
        screen.getByRole("button", { name: "Add Antigravity" }),
      ).toBeVisible();
      expect(
        screen.getByRole("button", { name: "Add Gemini CLI" }),
      ).toBeVisible();
      expect(
        screen.getByRole("button", { name: "Add Cursor CLI" }),
      ).toBeVisible();
      expect(
        screen.getByRole("button", { name: "Add OpenCode" }),
      ).toBeVisible();
      expect(screen.getByRole("button", { name: "Add Hermes" })).toBeVisible();
    });

    it("scopes repeated credential vault row actions with entry titles", async () => {
      render(
        <LocalCredentialVaultSection
          bridgeOverride={{
            status: async () => ({
              available: true,
              storageBackend: "safe_storage",
              locked: false,
              entryCount: 2,
            }),
            list: async () => [
              {
                vault_ref: "vault://login/prod",
                kind: "login",
                title: "Production Portal",
                domains: ["portal.example.test"],
                tags: [],
                allow_agent_read: false,
                available_fields: ["username", "password"],
                created_at: "2026-12-01T00:00:00Z",
                updated_at: "2026-12-01T00:00:00Z",
              },
              {
                vault_ref: "vault://login/stage",
                kind: "login",
                title: "Staging Portal",
                domains: ["staging.example.test"],
                tags: [],
                allow_agent_read: false,
                available_fields: ["username", "password"],
                created_at: "2026-12-01T00:00:00Z",
                updated_at: "2026-12-01T00:00:00Z",
              },
            ],
            reveal: async () => ({
              vault_ref: "vault://login/prod",
              kind: "login",
              fields: { username: "demo", password: "secret" },
            }),
            save: async () => ({
              vault_ref: "vault://login/prod",
              kind: "login",
              title: "Production Portal",
              domains: ["portal.example.test"],
              tags: [],
              allow_agent_read: false,
              available_fields: ["username", "password"],
              created_at: "2026-12-01T00:00:00Z",
              updated_at: "2026-12-01T00:00:00Z",
            }),
            delete: async () => ({ ok: true }),
            clearAll: async () => ({ ok: true, removedCount: 2 }),
            submitSecureForm: async () => ({
              ok: true,
              status: "filled",
            }),
          }}
        />,
      );

      expect(
        await screen.findByRole("button", { name: "Reveal Production Portal" }),
      ).toBeVisible();
      expect(
        screen.getByRole("button", { name: "Reveal Staging Portal" }),
      ).toBeVisible();
      expect(
        screen.getByRole("button", { name: "Edit Production Portal" }),
      ).toBeVisible();
      expect(
        screen.getByRole("button", { name: "Delete Staging Portal" }),
      ).toBeVisible();
    });

    it("scopes repeated View conversation links in ChannelsSettingsPage with channel names", async () => {
      const runtime = createTestTeamHubRuntime();
      runtime.server.on("GET", "/v0/channels", () => ({
        available: true,
        supported_providers: ["wechat", "telegram"],
        bindings: [
          {
            provider: "wechat",
            enabled: true,
            runtime_status: "connected",
            remote_user_id: "wx-1",
            room_id: "room-wx",
          },
          {
            provider: "telegram",
            enabled: true,
            runtime_status: "connected",
            room_id: "room-tg",
          },
        ],
      }));
      runtime.server.on("GET", "/v0/tenants/{tenantId}/rooms", () => ({
        items: [
          {
            id: "room-wx",
            tenant_id: "t1",
            name: "WeChat",
            kind: "group",
            channel: "wechat",
          },
          {
            id: "room-tg",
            tenant_id: "t1",
            name: "Telegram",
            kind: "group",
            channel: "telegram",
          },
        ],
      }));

      render(
        <QueryClientProvider client={makeQueryClient()}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <MemoryRouter initialEntries={["/t/t1/settings/channels"]}>
              <Routes>
                <Route
                  element={<ChannelsSettingsPage />}
                  path="/t/:tenantId/settings/channels"
                />
              </Routes>
            </MemoryRouter>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );

      expect(
        await screen.findByRole("link", { name: "View WeChat conversation" }),
      ).toBeVisible();
      expect(
        screen.getByRole("link", { name: "View Telegram conversation" }),
      ).toBeVisible();
    });

    it("scopes repeated View all links in WikiHomePage with their section titles", async () => {
      const runtime = createTestTeamHubRuntime();
      const proj = wikiDocument("doc-proj", "Atlas.md", "wiki_page");
      proj.from[0]!.page_key = "projects/atlas.md";
      const topic = wikiDocument("doc-topic", "Caching.md", "wiki_page");
      topic.from[0]!.page_key = "topics/caching.md";
      serveWikiDocuments(runtime).mockResolvedValue({
        items: [proj, topic],
        page: { has_more: false },
      });
      renderWikiSurfaces(runtime, "/t/tenant-northstar/library/wiki?tab=wiki");

      expect(
        await screen.findByRole("link", { name: "View all Projects" }),
      ).toBeVisible();
      expect(
        screen.getByRole("link", { name: "View all Topics" }),
      ).toBeVisible();
    });
  });
});
