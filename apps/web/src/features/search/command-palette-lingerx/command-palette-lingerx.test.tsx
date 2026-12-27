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
import { createMemoryRouter, RouterProvider, useLocation } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AirgapProvider } from "@/features/airgap/airgap-context";
import { clearLocalAuthenticatedState } from "@/features/auth/local-authenticated-state";
import { CoreModulesProvider } from "@/features/core-modules/core-modules-context";
import {
  resetExperimentalFeaturesSessionFallback,
  setExperimentalFeatureEnabled,
} from "@/features/labs/experimental-features-store";
import { ExperimentalFeaturesProvider } from "@/features/labs/use-labs";
import { InterfaceContext } from "@/features/rooms/interface-mode/workspace-context";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import { defineGlobalProperty } from "@/test/global-properties";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import {
  teamHubErrorResponse,
  type TestRouteRequest,
} from "@/test/teamhub-test-server";

import { GlobalSearchDialog } from "../global-search-dialog";
import { setGlobalSearchDebounceMsForTest } from "../use-global-search-results";
import type { SearchRoomScope } from "../room-search-scope";
import {
  clearCommandPalettePins,
  hasCommandPalettePins,
  MAX_PINNED_COMMAND_PALETTE_ITEMS,
  readCommandPalettePins,
  toggleCommandPalettePin,
  writeCommandPalettePins,
} from "./command-palette-pins-storage";

const TENANT_A = "tenant-northstar";
const TENANT_B = "tenant-southstar";
const INPUT_NAME = "Search messages, docs, people, agents and rooms";

function createTestStorage(): Storage {
  const values = new Map<string, string>();
  return {
    clear: () => values.clear(),
    getItem: (key: string) => values.get(key) ?? null,
    key: (index: number) => [...values.keys()][index] ?? null,
    get length() {
      return values.size;
    },
    removeItem: (key: string) => values.delete(key),
    setItem: (key: string, value: string) => values.set(key, value),
  };
}

function LocationProbe() {
  const location = useLocation();
  return (
    <output data-testid="location">
      {`${location.pathname}${location.search}${location.hash}`}
    </output>
  );
}

interface RenderOptions {
  airgapAvailable?: boolean;
  airgapEnabled?: boolean;
  disabledCoreModules?: readonly ("work-dashboard" | "external-connectors")[];
  onAgents?: (req: TestRouteRequest) => unknown;
  onRooms?: (req: TestRouteRequest) => unknown;
  onSearchDocuments?: (req: TestRouteRequest) => unknown;
  onSearchMessages?: (req: TestRouteRequest) => unknown;
  room?: SearchRoomScope;
  simple?: boolean;
  tenantId?: string;
}

async function renderPalette(options: RenderOptions = {}) {
  const tenantId = options.tenantId ?? TENANT_A;
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const runtime = createTestTeamHubRuntime();

  const searchMessages = vi.fn(
    (req: TestRouteRequest): unknown =>
      options.onSearchMessages?.(req) ?? {
        items: [],
        page: { has_more: false },
      },
  );
  const searchDocuments = vi.fn(
    (req: TestRouteRequest): unknown =>
      options.onSearchDocuments?.(req) ?? {
        items: [],
        page: { has_more: false },
      },
  );
  runtime.server.on(
    "GET",
    "/v0/tenants/{tenantId}/messages/search",
    searchMessages,
  );
  runtime.server.on("GET", "/v0/library/documents/search", searchDocuments);
  if (options.onRooms) {
    runtime.server.on("GET", "/v0/tenants/{tenantId}/rooms", options.onRooms);
  }
  if (options.onAgents) {
    runtime.server.on("GET", "/v0/tenants/{tenantId}/agents", options.onAgents);
  }

  const onClose = vi.fn();
  const router = createMemoryRouter(
    [
      {
        element: (
          <>
            <LocationProbe />
            <GlobalSearchDialog
              onClose={onClose}
              room={options.room}
              tenantId={tenantId}
            />
          </>
        ),
        path: "/t/:tenantId/library",
      },
      { element: <LocationProbe />, path: "*" },
    ],
    { initialEntries: [`/t/${tenantId}/library`] },
  );

  const interfaceValue =
    options.simple !== undefined
      ? ({
          direct: false,
          inChat: false,
          preview: false,
          simple: options.simple,
        } as unknown as Parameters<
          typeof InterfaceContext.Provider
        >[0]["value"])
      : null;

  const view = render(
    <QueryClientProvider client={queryClient}>
      <AirgapProvider
        initialState={{
          available: options.airgapAvailable ?? true,
          enabled: options.airgapEnabled ?? false,
        }}
      >
        <CoreModulesProvider
          initialOverride={
            options.disabledCoreModules
              ? { disabledIds: [...options.disabledCoreModules] }
              : undefined
          }
        >
          <ExperimentalFeaturesProvider accountId="acct-f4">
            <TeamHubRuntimeProvider runtime={runtime}>
              <InterfaceContext value={interfaceValue}>
                <RouterProvider router={router} />
              </InterfaceContext>
            </TeamHubRuntimeProvider>
          </ExperimentalFeaturesProvider>
        </CoreModulesProvider>
      </AirgapProvider>
    </QueryClientProvider>,
  );

  await screen.findByRole("combobox");
  return {
    onClose,
    queryClient,
    runtime,
    searchDocuments,
    searchMessages,
    unmount: view.unmount,
  };
}

describe("Command Palette F4 enhancements", () => {
  beforeEach(() => {
    setGlobalSearchDebounceMsForTest(0);
    defineGlobalProperty(window, "localStorage", {
      configurable: true,
      value: createTestStorage(),
    });
    clearCommandPalettePins();
    resetExperimentalFeaturesSessionFallback();
    resetLanguageForTest();
  });

  afterEach(() => {
    cleanup();
    clearCommandPalettePins();
    resetExperimentalFeaturesSessionFallback();
    resetLanguageForTest();
    delete (window as unknown as Record<string, unknown>).lingerDesktop;
    defineGlobalProperty(window.navigator, "onLine", {
      configurable: true,
      value: true,
    });
    vi.restoreAllMocks();
  });

  it("persists pins per tenant, caps at 8 items, and clears cleanly on logout", () => {
    for (let i = 1; i <= 10; i += 1) {
      toggleCommandPalettePin(TENANT_A, `cmd-${i}`);
    }
    const pinsA = readCommandPalettePins(TENANT_A);
    expect(pinsA).toHaveLength(MAX_PINNED_COMMAND_PALETTE_ITEMS);
    expect(pinsA).toEqual([
      "cmd-3",
      "cmd-4",
      "cmd-5",
      "cmd-6",
      "cmd-7",
      "cmd-8",
      "cmd-9",
      "cmd-10",
    ]);

    // Isolated per tenant.
    toggleCommandPalettePin(TENANT_B, "settings-gateway");
    expect(readCommandPalettePins(TENANT_B)).toEqual(["settings-gateway"]);
    expect(readCommandPalettePins(TENANT_A)).not.toContain("settings-gateway");

    // Unpinning removes only the targeted ID.
    toggleCommandPalettePin(TENANT_B, "settings-gateway");
    expect(readCommandPalettePins(TENANT_B)).toEqual([]);

    // Logout wipes all pinned command palette items.
    const queryClient = new QueryClient();
    clearLocalAuthenticatedState(queryClient);
    expect(readCommandPalettePins(TENANT_A)).toEqual([]);
    expect(readCommandPalettePins(TENANT_B)).toEqual([]);
  });

  it("uses the latest pins across quota failures and resumes storage after a successful write", () => {
    writeCommandPalettePins(TENANT_A, ["dashboard"]);
    const write = vi
      .spyOn(window.localStorage, "setItem")
      .mockImplementation(() => {
        throw new DOMException("Full", "QuotaExceededError");
      });
    toggleCommandPalettePin(TENANT_A, "settings");
    const pins = readCommandPalettePins(TENANT_A);
    expect(pins).toEqual(["dashboard", "settings"]);
    expect(readCommandPalettePins(TENANT_A)).toBe(pins);
    expect(readCommandPalettePins(TENANT_B)).toEqual([]);
    write.mockRestore();
    toggleCommandPalettePin(TENANT_A, "dashboard");
    expect(readCommandPalettePins(TENANT_A)).toEqual(["settings"]);
    window.localStorage.clear();
    expect(readCommandPalettePins(TENANT_A)).toEqual([]);
  });

  it("clears unsaved pins and masks stale values when removal fails", () => {
    writeCommandPalettePins(TENANT_A, ["dashboard"]);
    vi.spyOn(window.localStorage, "setItem").mockImplementation(() => {
      throw new DOMException("Full", "QuotaExceededError");
    });
    vi.spyOn(window.localStorage, "removeItem").mockImplementation(() => {
      throw new DOMException("Read only", "SecurityError");
    });
    toggleCommandPalettePin(TENANT_B, "settings");
    clearCommandPalettePins();
    expect(readCommandPalettePins(TENANT_A)).toEqual([]);
    expect(readCommandPalettePins(TENANT_B)).toEqual([]);
    expect(hasCommandPalettePins()).toBe(false);
  });

  it("pins/unpins via hover/focus button without invoking row, stealing input focus, or marking data-voice-risk=never", async () => {
    const harness = await renderPalette();
    const input = screen.getByRole("combobox", { name: INPUT_NAME });
    input.focus();
    expect(input).toHaveFocus();

    fireEvent.change(input, { target: { value: "wangguan" } });
    const gatewayOption = await within(screen.getByRole("listbox")).findByRole(
      "option",
      { name: /Unified Gateway/ },
    );
    expect(gatewayOption).toBeVisible();

    const pinButton = screen.getByRole("button", {
      name: "Pin Unified Gateway",
    });
    expect(pinButton).not.toHaveAttribute("data-voice-risk", "never");
    expect(pinButton).toHaveAttribute("aria-pressed", "false");

    // Clicking pin does NOT invoke the row or close the dialog or steal input focus.
    fireEvent.pointerDown(pinButton);
    fireEvent.mouseDown(pinButton);
    fireEvent.click(pinButton);
    expect(harness.onClose).not.toHaveBeenCalled();
    expect(input).toHaveFocus();
    expect(
      screen.getByRole("button", { name: "Unpin Unified Gateway" }),
    ).toHaveAttribute("aria-pressed", "true");

    // Clearing the query surfaces Pinned at the very top of the empty palette.
    fireEvent.change(input, { target: { value: "" } });
    const pinnedRegion = await screen.findByRole("region", { name: "Pinned" });
    const pinnedOption = within(pinnedRegion).getByRole("option", {
      name: /Unified Gateway/,
    });
    expect(pinnedOption).toBeVisible();

    // Keyboard ArrowDown / ArrowUp / Enter still navigates and activates cleanly.
    expect(pinnedOption).toHaveAttribute("aria-selected", "true");
    fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(pinnedOption).toHaveAttribute("aria-selected", "false");
    fireEvent.keyDown(input, { key: "ArrowUp" });
    expect(pinnedOption).toHaveAttribute("aria-selected", "true");
    fireEvent.keyDown(input, { key: "Enter" });

    await waitFor(() =>
      expect(screen.getByTestId("location")).toHaveTextContent(
        `/t/${TENANT_A}/settings/models?tab=gateway`,
      ),
    );
    expect(harness.onClose).toHaveBeenCalledTimes(1);
  });

  it("renders localized zh-CN Pinned section heading and target-scoped pin labels", async () => {
    await setLanguage("zh-CN");
    writeCommandPalettePins(TENANT_A, ["settings-gateway"]);
    await renderPalette();

    const pinnedRegion = await screen.findByRole("region", {
      name: "\u5e38\u7528\u7f6e\u9876",
    });
    expect(
      within(pinnedRegion).getByRole("option", {
        name: /\u7edf\u4e00\u7f51\u5173/,
      }),
    ).toBeVisible();
    expect(
      within(pinnedRegion).getByRole("button", {
        name: "\u53d6\u6d88\u7f6e\u9876\u7edf\u4e00\u7f51\u5173",
      }),
    ).toBeVisible();
  });

  it("suppresses pinned entries gated out by Simple Mode, Web platform, Core Modules, or Labs", async () => {
    writeCommandPalettePins(TENANT_A, [
      "settings-gateway",
      "settings-point-chat",
      "settings-channels",
      "dashboard",
      "radio",
      "toggle-sidebar",
    ]);

    // In Everyday Mode on Web with work-dashboard disabled and Labs off,
    // Channels and Toggle sidebar stay visible while Engineering/Desktop/Labs entries stay hidden.
    const simpleView = await renderPalette({
      disabledCoreModules: ["work-dashboard"],
      simple: true,
    });
    const pinnedRegion = await screen.findByRole("region", { name: "Pinned" });
    const simplePinned = within(pinnedRegion).getAllByRole("option");
    expect(simplePinned).toHaveLength(2);
    expect(
      within(pinnedRegion).getByRole("option", { name: /Channels/ }),
    ).toBeVisible();
    expect(
      within(pinnedRegion).getByRole("option", { name: /Toggle sidebar/ }),
    ).toBeVisible();
    simpleView.unmount();

    // Switching to Desktop + Expert + Labs ON restores the previously hidden pins automatically.
    (window as unknown as Record<string, unknown>).lingerDesktop = {
      isDesktop: true,
    };
    setExperimentalFeatureEnabled("acct-f4", "voice-companion-bot-fm", true);
    await renderPalette({ simple: false });
    const expertPinnedRegion = await screen.findByRole("region", {
      name: "Pinned",
    });
    for (const pattern of [
      /Unified Gateway/,
      /Point & Chat/,
      /Channels/,
      /Tasks/,
      /World Radio/,
      /Toggle sidebar/,
    ]) {
      expect(
        within(expertPinnedRegion).getByRole("option", { name: pattern }),
      ).toBeVisible();
    }
  });

  it("matches bilingual, pinyin, initials, and multi-token queries including dynamic Chinese rooms/helpers", async () => {
    await renderPalette({
      airgapAvailable: true,
      onAgents: () => ({
        items: [
          {
            actor: {
              display_name: "\u8d22\u52a1\u62a5\u9500\u52a9\u624b",
              handle: "finance-helper",
              id: "agent-cn-finance",
              kind: "agent",
              tenant_id: TENANT_A,
            },
            agent_type: "assistant",
            description: "\u5904\u7406\u53d1\u7968\u4e0e\u62a5\u9500",
            tenant_id: TENANT_A,
          },
        ],
        page: { has_more: false },
      }),
      onRooms: () => ({
        items: [
          {
            description: "\u6838\u5fc3\u8fed\u4ee3\u8ba8\u8bba",
            id: "room-cn-dev",
            kind: "room",
            members: [],
            name: "\u4ea7\u54c1\u7814\u53d1\u7fa4",
            tenant_id: TENANT_A,
          },
        ],
        page: { has_more: false },
      }),
    });

    const input = screen.getByRole("combobox", { name: INPUT_NAME });

    // 1. Pinyin initials: fxms -> Toggle Air-Gapped Mode (Flight Mode)
    fireEvent.change(input, { target: { value: "fxms" } });
    expect(
      await within(screen.getByRole("listbox")).findByRole("option", {
        name: /Air-Gapped|Flight Mode/i,
      }),
    ).toBeVisible();

    // 2. Full pinyin: wangguan -> Unified Gateway
    fireEvent.change(input, { target: { value: "wangguan" } });
    expect(
      await within(screen.getByRole("listbox")).findByRole("option", {
        name: /Unified Gateway/,
      }),
    ).toBeVisible();

    // 3. Bilingual multi-token: dark + theme (zh) -> Toggle appearance
    fireEvent.change(input, { target: { value: "dark \u4e3b\u9898" } });
    expect(
      await within(screen.getByRole("listbox")).findByRole("option", {
        name: /Toggle appearance/,
      }),
    ).toBeVisible();

    // 4. Multi-token Chinese: voice + settings -> Voice
    fireEvent.change(input, { target: { value: "\u8bed\u97f3 \u8bbe\u7f6e" } });
    expect(
      await within(screen.getByRole("listbox")).findByRole("option", {
        name: /^Voice/,
      }),
    ).toBeVisible();

    // 5. Dynamic Chinese room initials: cpyfq -> room-cn-dev
    fireEvent.change(input, { target: { value: "cpyfq" } });
    expect(
      await within(screen.getByRole("listbox")).findByRole("option", {
        name: /#\u4ea7\u54c1\u7814\u53d1\u7fa4/,
      }),
    ).toBeVisible();

    // 6. Dynamic Chinese helper initials: cwbxzs -> agent-cn-finance
    fireEvent.change(input, { target: { value: "cwbxzs" } });
    expect(
      await within(screen.getByRole("listbox")).findByRole("option", {
        name: /\u8d22\u52a1\u62a5\u9500\u52a9\u624b/,
      }),
    ).toBeVisible();
  });

  it("fires backend message & document search for 1-char CJK queries while keeping 1-char ASCII local-only", async () => {
    const harness = await renderPalette();
    const input = screen.getByRole("combobox", { name: INPUT_NAME });

    fireEvent.change(input, { target: { value: "a" } });
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
    expect(harness.searchMessages).not.toHaveBeenCalled();
    expect(harness.searchDocuments).not.toHaveBeenCalled();

    fireEvent.change(input, { target: { value: "\u7a0e" } });
    await waitFor(() =>
      expect(harness.searchMessages).toHaveBeenCalledTimes(1),
    );
    await waitFor(() =>
      expect(harness.searchDocuments).toHaveBeenCalledTimes(1),
    );
  });

  it("degrades gracefully when offline or backend search fails, keeping local settings & commands searchable", async () => {
    // 1. Offline browser: local settings remain searchable without calling backend.
    defineGlobalProperty(window.navigator, "onLine", {
      configurable: true,
      value: false,
    });
    const offlineHarness = await renderPalette({ airgapEnabled: true });
    const offlineInput = screen.getByRole("combobox", { name: INPUT_NAME });
    fireEvent.change(offlineInput, { target: { value: "wangguan" } });
    expect(
      await within(screen.getByRole("listbox")).findByRole("option", {
        name: /Unified Gateway/,
      }),
    ).toBeVisible();
    expect(offlineHarness.searchMessages).not.toHaveBeenCalled();
    expect(offlineHarness.searchDocuments).not.toHaveBeenCalled();
    offlineHarness.unmount();

    // 2. Online browser where backend returns 503: local results remain visible with non-blocking notice.
    defineGlobalProperty(window.navigator, "onLine", {
      configurable: true,
      value: true,
    });
    await renderPalette({
      onSearchDocuments: () =>
        teamHubErrorResponse(503, "UNAVAILABLE", "offline"),
      onSearchMessages: () =>
        teamHubErrorResponse(503, "UNAVAILABLE", "offline"),
    });
    const input = screen.getByRole("combobox", { name: INPUT_NAME });
    fireEvent.change(input, { target: { value: "wangguan" } });
    expect(
      await within(screen.getByRole("listbox")).findByRole("option", {
        name: /Unified Gateway/,
      }),
    ).toBeVisible();
    expect(
      await within(screen.getByRole("listbox")).findByRole("status"),
    ).toHaveTextContent(/Server search is unavailable/);
  });

  it("resolves Web Search aliases (tavily, Chinese, Pinyin) to /apps?tab=web-search or /settings/tools/web-search when external-connectors is disabled, and suppresses legacy retired tool pins without dead entries (P3-1)", async () => {
    // 1. External Connectors enabled: Tavily / Chinese search query resolves to /apps?tab=web-search.
    const enabledView = await renderPalette();
    const input = screen.getByRole("combobox", { name: INPUT_NAME });
    fireEvent.change(input, { target: { value: "tavily" } });
    const webSearchOpt = await within(screen.getByRole("listbox")).findByRole(
      "option",
      { name: /Web search/i },
    );
    fireEvent.click(webSearchOpt);
    await waitFor(() =>
      expect(screen.getByTestId("location")).toHaveTextContent(
        `/t/${TENANT_A}/apps?tab=web-search`,
      ),
    );
    enabledView.unmount();

    // 2. External Connectors disabled: Chinese query resolves to fallback /settings/tools/web-search.
    const disabledView = await renderPalette({
      disabledCoreModules: ["external-connectors"],
    });
    const disabledInput = screen.getByRole("combobox", { name: INPUT_NAME });
    fireEvent.change(disabledInput, {
      target: { value: "\u7f51\u9875\u641c\u7d22" },
    });
    const fallbackOpt = await within(screen.getByRole("listbox")).findByRole(
      "option",
      { name: /Tools \u203a Web search/i },
    );
    fireEvent.click(fallbackOpt);
    await waitFor(() =>
      expect(screen.getByTestId("location")).toHaveTextContent(
        `/t/${TENANT_A}/settings/tools/web-search`,
      ),
    );
    disabledView.unmount();

    // 3. Legacy retired tool pin IDs deduplicate into live destinations in Expert Mode and drop cleanly in Simple Mode.
    writeCommandPalettePins(TENANT_A, [
      "settings-tool-browser",
      "settings-tool-computer-use",
      "settings-tool-web-search",
      "settings-tool-unknown-retired",
    ]);
    const simplePins = await renderPalette({ simple: true });
    expect(screen.queryByRole("region", { name: "Pinned" })).toBeNull();
    simplePins.unmount();

    await renderPalette({ simple: false });
    const pinnedRegion = await screen.findByRole("region", { name: "Pinned" });
    const pinnedOptions = within(pinnedRegion).getAllByRole("option");
    // Both browser & computer-use collapse into one Computers pin, plus Web search; unknown retired pin is dropped.
    expect(pinnedOptions).toHaveLength(2);
    expect(
      within(pinnedRegion).getByRole("option", { name: /Computers/ }),
    ).toBeVisible();
    expect(
      within(pinnedRegion).getByRole("option", { name: /Web search/ }),
    ).toBeVisible();
  });
});
