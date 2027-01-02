// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createElement as h, type ReactElement } from "react";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import {
  createMemoryRouter,
  MemoryRouter,
  Route,
  RouterProvider,
  Routes,
  useLocation,
} from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { loadSettingsRoute } from "@/app/routes/settings-route-loaders";
import {
  CoreModulesProvider,
  type CoreModulesControl,
} from "@/features/core-modules";
import { HubSearchDrawer } from "@/features/local-models/hub-search-drawer";
import { ModelsPage } from "@/features/local-models/local-models-page";
import { localModelsHubSearchPath } from "@/features/local-models/local-models-queries";
import {
  gb,
  labView,
  localModel,
  memoryPool,
  modelView,
} from "@/features/local-models/local-models-test-support";
import { localCustomModelsPath } from "@/features/local-models/multi-angle/custom-models-queries";
import {
  setInterfaceModeOverrideForTest,
  type useInterfaceMode,
} from "@/features/rooms/interface-mode/workspace-context";
import { ConnectedAppsExtensionsRedirect } from "@/features/settings/models-hub-lingerx/settings-redirects";
import { SettingsLayout } from "@/features/settings/settings-page";
import {
  EXTENSIONS_HUB_TABS,
  ExtensionsHubPage,
} from "@/features/settings/tools-lingerx/extensions-hub-page";
import {
  isPrimarySettingsSidebarItem,
  SETTINGS_EVERYDAY_NAV_GROUPS,
  SETTINGS_NAV_GROUPS,
} from "@/features/settings/tools-lingerx/settings-nav-schema";
import { VisualAppearancePicker } from "@/features/settings/visual-appearance-picker";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import {
  VoiceFallbackBanner,
  VoiceRuntimeTelemetryBar,
} from "@/features/voice-settings/voice-runtime-telemetry";
import {
  createTestTeamHubRuntime,
  type TestTeamHubRuntime,
} from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

type CoreModuleId = Parameters<CoreModulesControl["isEnabled"]>[0];

const srcRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const TENANT = "tenant-northstar";
const COMP = "computer-lab";
const JARGON_RE = /\b(?:VRAM|Swap|ONNX|oMLX|GGUF|Silero|PP-OCR|mflux|KV)\b/u;
const CRAFT_RE =
  /\b(?:text-\[(?:[0-9]|10|10\.5|11\.5|12\.5|13\.5)px\]|rounded-\[[0-9.]+px\]|max-w-5xl)\b/u;
const VOICE_RT = {
  active_sessions: 0,
  effective_device: "metal" as const,
  engine: "onnxruntime",
  idle_remaining_seconds: 120,
  keep_loaded_seconds: 300,
  ram_used_bytes: gb(0.5),
  requested_device: "gpu" as const,
  running: true,
  state: "loaded" as const,
  vram_used_bytes: gb(0.4),
};

function setSimpleMode(simple: boolean) {
  setInterfaceModeOverrideForTest(
    () => ({ simple }) as NonNullable<ReturnType<typeof useInterfaceMode>>,
  );
}

function Loc() {
  const l = useLocation();
  return h("output", { "data-testid": "loc" }, `${l.pathname}${l.search}`);
}

function wrap(
  runtime: TestTeamHubRuntime,
  child: ReactElement,
  disabled?: readonly CoreModuleId[],
) {
  const ds = new Set<CoreModuleId>(disabled ?? []);
  const initialOverride: Partial<CoreModulesControl> | undefined = disabled
    ? { disabledIds: [...ds], disabledSet: ds, isEnabled: (id) => !ds.has(id) }
    : undefined;
  const client = new QueryClient({
    defaultOptions: { mutations: { retry: false }, queries: { retry: false } },
  });
  const gated = h(CoreModulesProvider, { children: child, initialOverride });
  return h(
    QueryClientProvider,
    { client },
    h(TeamHubRuntimeProvider, { children: gated, runtime }),
  );
}

function mockExtensionsApi(runtime: TestTeamHubRuntime) {
  runtime.server
    .on("GET", "/v0/tenants/{tenantId}/mcp-servers", () => ({
      servers: [
        {
          created_at: "2026-12-10T10:00:00Z",
          enabled: true,
          has_auth: false,
          mcp_server_id: "mcp-gh",
          name: "github-shared",
          scope: "tenant_shared",
          transport: "streamable_http",
          updated_at: "2026-12-10T10:00:00Z",
          url: "https://mcp.example/gh",
        },
      ],
    }))
    .on("GET", "/v0/tenants/{tenantId}/enterprise/status", () => ({
      enabled: false,
    }));
}

function mockModelsApi(runtime: TestTeamHubRuntime) {
  const m = localModel({
    display_name: "Qwen3 8B",
    engine: "omlx",
    id: "qwen3-8b-omlx",
    name: "Qwen3 8B (Q4_K_M · oMLX)",
    quant: "Q4_K_M",
    state: "loaded",
  });
  const view = labView({
    models: [modelView(m)],
    pools: [
      memoryPool("unified", 24, [{ gb: 5.2, id: m.id, name: "Qwen3 8B" }]),
    ],
  });
  runtime.seed.localComputers = [
    {
      ...runtime.seed.localComputers[0]!,
      computer_id: COMP,
      display_name: "Studio Mac",
    },
  ];
  const base = "/v0/tenants/{tenantId}/local-computers/{computerId}";
  runtime.server
    .on("GET", `${base}/model-source`, () => ({
      computer_id: COMP,
      online: true,
      viewer_is_owner: true,
    }))
    .on("GET", `${base}/local-models/static-metrics`, () => ({
      available: true,
      captured_at: "2026-12-22T09:00:00Z",
      computer_id: COMP,
      models: [],
      online: true,
      viewer_is_owner: true,
    }))
    .on("GET", `${base}/local-models`, () => view)
    .on("POST", `${base}/local-models`, () =>
      Response.json({ action: "refresh" }, { status: 202 }),
    )
    .on("GET", localCustomModelsPath, () => ({
      computer_id: COMP,
      models: [],
      online: true,
    }))
    .on("GET", localModelsHubSearchPath, () => ({
      arch: "arm64",
      computer_id: COMP,
      format: "auto",
      hub: "all",
      memory_budget: {
        comfortable_bytes: gb(12),
        constrained_24gb: true,
        safe_budget_bytes: gb(15),
        system_reserve_bytes: gb(9),
        total_bytes: gb(24),
      },
      online: true,
      platform: "darwin",
      query: "Qwen3",
      results: [
        {
          compatible: true,
          downloads: 12000,
          estimated_memory_bytes: gb(5.4),
          fit: "fits_comfortably",
          format: "gguf",
          gated: false,
          hub: "huggingface",
          likes: 400,
          owner: "Qwen",
          quantization: "Q4_K_M",
          repo_id: "Qwen/Qwen3-8B-GGUF",
          suggested_engine: "oMLX",
          title: "Qwen3-8B-GGUF",
          url: "https://huggingface.co/Qwen/Qwen3-8B-GGUF",
        },
      ],
      supported: true,
      supported_formats: ["omlx", "gguf", "onnx"],
      warnings: [],
    }));
}

function accessibleText(root: HTMLElement): string {
  return [
    root.textContent ?? "",
    ...[...root.querySelectorAll("[aria-label], [title]")].flatMap((el) => [
      el.getAttribute("aria-label") ?? "",
      el.getAttribute("title") ?? "",
    ]),
  ].join(" ");
}

function renderExtensionsRoute(
  runtime: TestTeamHubRuntime,
  url: string,
  disabled?: readonly CoreModuleId[],
) {
  const page = h("div", null, h(ExtensionsHubPage), h(Loc));
  const routes = h(
    Routes,
    null,
    h(Route, { element: page, path: "/t/:tenantId/settings/extensions" }),
  );
  return render(
    wrap(runtime, h(MemoryRouter, { initialEntries: [url] }, routes), disabled),
  );
}

function renderModelsRoute(runtime: TestTeamHubRuntime, extra?: ReactElement) {
  const router = createMemoryRouter(
    [{ element: h(ModelsPage), path: "/t/:tenantId/settings/models" }],
    { initialEntries: [`/t/${TENANT}/settings/models`] },
  );
  const body = extra
    ? h("div", null, h(RouterProvider, { router }), extra)
    : h(RouterProvider, { router });
  return render(wrap(runtime, body));
}

afterEach(() => {
  cleanup();
  localStorage.clear();
  setInterfaceModeOverrideForTest(null);
  vi.restoreAllMocks();
});

describe("Package E (Slice E1) - Craft, IA, #2165 & Extensions Hub guardrails", () => {
  it("converges Settings IA into 4 Engineering groups (<= 14) and <= 8 Everyday items with semantic nav sibling links", async () => {
    expect(SETTINGS_NAV_GROUPS.map((g) => g.id)).toEqual([
      "core",
      "extensions",
      "devices",
      "system",
    ]);
    const primary = SETTINGS_NAV_GROUPS.flatMap((g) =>
      g.items.filter(isPrimarySettingsSidebarItem),
    );
    expect(primary.length + 1).toBeLessThanOrEqual(14);
    expect(
      SETTINGS_EVERYDAY_NAV_GROUPS.flatMap((g) => g.items).length,
    ).toBeLessThanOrEqual(8);
    expect((await loadSettingsRoute("extensions")).Component).toBe(
      ExtensionsHubPage,
    );
    expect((await loadSettingsRoute("connected-apps")).Component).toBe(
      ConnectedAppsExtensionsRedirect,
    );

    setSimpleMode(false);
    const runtime = createTestTeamHubRuntime();
    mockExtensionsApi(runtime);
    const layoutRoute = h(
      Route,
      { element: h(SettingsLayout), path: "/t/:tenantId/settings" },
      h(Route, { element: h("main", null, "Data"), path: "data" }),
    );
    render(
      wrap(
        runtime,
        h(
          MemoryRouter,
          { initialEntries: [`/t/${TENANT}/settings/data`] },
          h(Routes, null, layoutRoute),
        ),
      ),
    );
    const nav = await screen.findByRole("navigation", {
      name: "Settings sections",
    });
    expect(within(nav).getAllByRole("link").length).toBeLessThanOrEqual(14);
    expect(
      within(nav).getByRole("link", { name: "Privacy Airlock" }),
    ).toBeVisible();
    const siblingNav = screen.getByTestId("settings-sibling-tabs");
    expect(siblingNav.tagName).toBe("NAV");
    expect(siblingNav).not.toHaveAttribute("role", "tablist");
    expect(
      within(siblingNav).getByRole("link", { name: "Data & Migration" }),
    ).toHaveAttribute("aria-current", "location");
  });

  it("renders 4 CSS-drawn room thumbnail cards with 0 bitmap images and zero no-op Botanical controls", () => {
    const { container } = render(h(VisualAppearancePicker));
    expect(container.querySelectorAll("[data-theme-card]")).toHaveLength(4);
    expect(container.querySelectorAll("img")).toHaveLength(0);
    expect(container.querySelectorAll("[data-botanical-swatch]")).toHaveLength(
      0,
    );
  });

  it("closes #2165 P1-4 and P1-5: models above deferred storage/telemetry and 0 jargon in Everyday mode", async () => {
    const runtime = createTestTeamHubRuntime();
    mockModelsApi(runtime);
    setSimpleMode(false);
    const { container: expert } = renderModelsRoute(runtime);
    const tabs = await screen.findByRole("group", {
      name: "Filter local models by capability",
    });
    const list = expert.querySelector("[data-models-list-region]")!;
    const storage = expert.querySelector("[data-models-storage-summary]")!;
    const telemetry = expert.querySelector("[data-models-telemetry-section]")!;
    expect(tabs.compareDocumentPosition(list) & 4).toBeTruthy();
    expect(list.compareDocumentPosition(storage) & 4).toBeTruthy();
    expect(list.compareDocumentPosition(telemetry) & 4).toBeTruthy();

    cleanup();
    setSimpleMode(true);
    const everydayExtras = h(
      "div",
      null,
      h(HubSearchDrawer, {
        client: runtime.client,
        computerId: COMP,
        onClose: vi.fn(),
        open: true,
        tenantId: TENANT,
      }),
      h(VoiceRuntimeTelemetryBar, { runtime: VOICE_RT }),
      h(VoiceFallbackBanner, {
        message: "Using standard device processing.",
        runtime: { effective_device: "cpu", requested_device: "gpu" },
      }),
    );
    const { container: everyday } = renderModelsRoute(runtime, everydayExtras);
    await screen.findByText("Qwen3-8B");
    expect(accessibleText(everyday)).not.toMatch(JARGON_RE);

    cleanup();
    setSimpleMode(false);
    const { container: expertVoice } = render(
      wrap(runtime, h(VoiceRuntimeTelemetryBar, { runtime: VOICE_RT })),
    );
    expect(expertVoice.textContent ?? "").toContain("VRAM");
  });

  it("isolates Extensions Hub ?section= from embedded ?tab= (P0-1) and keeps embedded Plugins controls (P1-1)", async () => {
    expect(EXTENSIONS_HUB_TABS[0]).toBe("enabled");
    const runtime = createTestTeamHubRuntime();
    mockExtensionsApi(runtime);
    const tmpl = runtime.seed.localComputers[0]!;
    runtime.seed.localComputers = [
      { ...tmpl, computer_id: "comp-1", display_name: "Studio Mac" },
      { ...tmpl, computer_id: "comp-2", display_name: "Office Linux" },
    ];
    const assertLoc = (expected: string) =>
      waitFor(() =>
        expect(screen.getByTestId("loc")).toHaveTextContent(expected),
      );
    renderExtensionsRoute(runtime, `/t/${TENANT}/settings/extensions?tab=mcp`);
    await assertLoc(`/t/${TENANT}/settings/extensions?section=mcp`);
    fireEvent.click(await screen.findByRole("tab", { name: "By Agent" }));
    await assertLoc(`/t/${TENANT}/settings/extensions?section=mcp&tab=agents`);
    expect(screen.getByTestId("settings-mcp-page")).toBeVisible();

    cleanup();
    renderExtensionsRoute(
      runtime,
      `/t/${TENANT}/settings/extensions?section=skills`,
    );
    const skillsAgent = await screen.findByRole("tab", { name: "By Agent" });
    fireEvent.click(skillsAgent);
    await assertLoc(
      `/t/${TENANT}/settings/extensions?section=skills&tab=agents`,
    );
    expect(skillsAgent).toHaveAttribute("aria-selected", "true");

    cleanup();
    renderExtensionsRoute(
      runtime,
      `/t/${TENANT}/settings/extensions?section=connected-apps`,
    );
    const catBtns = within(
      await screen.findByRole("group", { name: "Connector categories" }),
    ).getAllByRole("button");
    fireEvent.click(catBtns[1]!);
    await waitFor(() => {
      const loc = screen.getByTestId("loc").textContent ?? "";
      expect(loc).toContain("section=connected-apps");
      expect(loc).toContain("tab=");
    });
    fireEvent.click(catBtns[0]!);
    await assertLoc(`/t/${TENANT}/settings/extensions?section=connected-apps`);

    cleanup();
    renderExtensionsRoute(
      runtime,
      `/t/${TENANT}/settings/extensions?section=plugins`,
    );
    const header = await screen.findByTestId("plugins-embedded-header");
    expect(
      within(header).getByRole("combobox", { name: "Computer" }),
    ).toBeVisible();
    expect(
      within(header).getByRole("button", { name: /import|catalog/iu }),
    ).toBeVisible();
  });

  it("enforces external-connectors gate (P1-4), filter empty state, error honesty (P2-3), and craft tokens", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/tenants/{tenantId}/mcp-servers", () =>
      teamHubErrorResponse(500, "INTERNAL_ERROR", "mcp down"),
    );
    renderExtensionsRoute(
      runtime,
      `/t/${TENANT}/settings/extensions?section=connected-apps`,
      ["external-connectors"],
    );
    expect(
      await screen.findByTestId("extensions-hub-enabled-panel"),
    ).toBeVisible();
    expect(
      await screen.findByTestId("extensions-hub-count-warning"),
    ).toBeVisible();
    expect(screen.getByText("Unavailable")).toBeVisible();

    fireEvent.change(
      screen.getByRole("searchbox", { name: "Filter extensions" }),
      {
        target: { value: "zzzz-no-match" },
      },
    );
    expect(screen.getByText("No matching extensions")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Clear filter" }));
    expect(screen.getByText("Workspace MCP servers")).toBeVisible();

    fireEvent.click(screen.getByRole("tab", { name: "Discover" }));
    expect(
      (await screen.findByTestId("extensions-hub-discover")).querySelector(
        '[data-discover-category="apps"]',
      ),
    ).toBeNull();

    const guarded = [
      "features/settings/visual-appearance-picker.tsx",
      "features/settings/settings-ui.tsx",
      "features/settings/tools-lingerx/extensions-hub-page.tsx",
      "features/settings/tools-lingerx/extensions-hub-tabs.tsx",
      "features/settings/tools-lingerx/extensions-hub-discover-tab.tsx",
      "features/settings/models-hub-lingerx/models-hub-page.tsx",
      "features/local-models/multi-angle/model-angle-tabs.tsx",
      "features/local-models/hardware-budget-bar.tsx",
      "features/local-models/hub-search-drawer.tsx",
      "features/voice-settings/voice-runtime-telemetry.tsx",
      "features/skills/skills-settings-page.tsx",
    ];
    for (const rel of guarded) {
      expect(readFileSync(path.join(srcRoot, rel), "utf8"), rel).not.toMatch(
        CRAFT_RE,
      );
    }
  });
});
