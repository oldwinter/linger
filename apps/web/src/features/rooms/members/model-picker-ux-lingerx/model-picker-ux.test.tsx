import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { StrictMode, type ReactNode } from "react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { LocalGatewayModel } from "@/features/local-models/local-gateway-queries";
import type {
  LocalModel,
  LocalModelsView,
} from "@/features/local-models/local-models-queries";
import { containsSimpleModeJargon } from "@/features/local-models/locmodel-ux-lingerx/simple-mode-copy";
import { InterfaceContext } from "@/features/rooms/interface-mode/workspace-context";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import { defineGlobalProperty } from "@/test/global-properties";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { EditAgentRuntimeDialog } from "../edit-agent-runtime-dialog";
import { ModelSettingSelect, type ModelChoice } from "../model-setting-select";
import {
  formatCompactTokenCount,
  indexLocalGatewayModels,
  resolveModelDetailMetadata,
} from "./model-detail-metadata";
import { computeModelDetailCardPosition } from "./model-detail-positioning";

const SCOPE = ["account-1", "tenant-1", "computer-1", "grant-1", "pi"];

function stubMatchMedia(matchesCoarse: boolean) {
  defineGlobalProperty(window, "matchMedia", {
    configurable: true,
    value: vi.fn((query: string) => ({
      addEventListener: vi.fn(),
      addListener: vi.fn(),
      dispatchEvent: vi.fn(),
      matches:
        query.includes("hover: none") || query.includes("pointer: coarse")
          ? matchesCoarse
          : false,
      media: query,
      onchange: null,
      removeEventListener: vi.fn(),
      removeListener: vi.fn(),
    })),
  });
}

function makeLocalModel(overrides: Partial<LocalModel> = {}): LocalModel {
  return {
    availability: { downloadable: true },
    bits_per_weight: 4.5,
    capabilities: ["vision", "tool_use", "reasoning", "coding"],
    context_tokens: 32_768,
    description: "Fast local model",
    display_name: "Qwen3 14B",
    download_bytes: 8_500_000_000,
    engine: "omlx",
    engine_display_name: "oMLX",
    fit: "unified",
    fits_now: true,
    id: "qwen3-14b:q4_k_m",
    memory_bytes: 9_100_000_000,
    name: "Qwen3 14B (Q4_K_M) · oMLX",
    parameters: "14B",
    pi_model: "localmodels-lib-omlx/qwen3-14b",
    quant: "Q4_K_M",
    quant_fidelity: "balanced",
    recommended: false,
    state: "loaded",
    tokens_per_second: 52.4,
    vision: true,
    ...overrides,
  };
}

function makeLocalModelsView(models: LocalModel[]): LocalModelsView {
  return {
    available: true,
    computer: {
      computer_id: "computer-1",
      host: {
        ram_total_bytes: 36_000_000_000,
      },
    },
    models: models.map((model) => ({ model, used_by: [] })),
    pools: [
      {
        holders: [],
        id: "unified-0",
        kind: "unified",
        total_bytes: 36_000_000_000,
        used_bytes: 12_000_000_000,
      },
    ],
  } as unknown as LocalModelsView;
}

function wrapInterfaceMode(mode: "simple" | "expert", children: ReactNode) {
  const value = {
    busy: false,
    choose: vi.fn(),
    completed: vi.fn(),
    ComposerTools: () => null,
    createRoom: vi.fn(),
    direct: true,
    explore: vi.fn(),
    inChat: true,
    invitation: undefined,
    invite: vi.fn(),
    markExplored: vi.fn(),
    openActions: vi.fn(),
    openSearch: vi.fn(),
    openSettings: vi.fn(),
    pending: 0,
    preview: false,
    reason: undefined,
    request: undefined,
    returnToChat: vi.fn(),
    rooms: [],
    setRequest: vi.fn(),
    showExplore: false,
    simple: mode === "simple",
  };
  return (
    <InterfaceContext.Provider value={value}>
      {children}
    </InterfaceContext.Provider>
  );
}

function buildRichChoices(): ModelChoice[] {
  const greenLocal = makeLocalModel({
    architecture: "moe",
    active_parameters: "3B",
    best_for_host: true,
    effective_posture: { context_tokens: 32_768, slots: 2 },
    parameters: "30B",
  });
  const amberLocal = makeLocalModel({
    degraded: true,
    display_name: "Llama 3.3 70B",
    fit: "system",
    fits_now: false,
    host_ram_bytes: 4_200_000_000,
    id: "llama-3.3-70b:q4_k_m",
    memory_bytes: 28_000_000_000,
    memory_pressure_warning: { level: "soft" },
    name: "Llama 3.3 70B (Q4_K_M)",
    offload_mode: "hybrid_gpu_ram",
    parameters: "70B",
    pi_model: "localmodels-lib-llama/llama-70b",
    state: "idle",
    tokens_per_second: undefined,
    estimated_tokens_per_second: 6.5,
  });
  const redLocal = makeLocalModel({
    availability: {
      downloadable: false,
      reason: { code: "MEMORY_INSUFFICIENT", need_bytes: 72_000_000_000 },
    },
    display_name: "DeepSeek R1 671B",
    fit: "none",
    fits_now: false,
    id: "deepseek-r1:iq2_xxs",
    memory_bytes: 72_000_000_000,
    name: "DeepSeek R1 671B (IQ2_XXS)",
    parameters: "671B",
    pi_model: "localmodels-lib-llama/deepseek-r1",
    quant: "IQ2_XXS",
    state: "absent",
    tokens_per_second: undefined,
  });
  const view = makeLocalModelsView([greenLocal, amberLocal, redLocal]);

  const magpieCloud: LocalGatewayModel = {
    context_window: 200_000,
    display_name: "Claude Sonnet 4",
    id: "anthropic/claude-sonnet-4",
    is_local_hint: false,
    max_output_tokens: 16_384,
    modalities: ["text", "image"],
    owned_by: "anthropic",
    reasoning: true,
    reasoning_levels: ["low", "medium", "high"],
  };

  const bareCloudDetail = resolveModelDetailMetadata({
    agentModel: {
      allowed_reasoning_effort: [],
      id: "openai/gpt-mini-bare",
      label: "GPT Mini Bare",
    },
    fallbackName: "GPT Mini Bare",
    rawId: "openai/gpt-mini-bare",
  });

  return [
    {
      children: "Qwen3 14B",
      detail: resolveModelDetailMetadata({
        agentModel: {
          allowed_reasoning_effort: ["off", "low", "medium", "high"],
          default_reasoning_effort: "medium",
          id: "localmodels-lib-omlx/qwen3-14b",
          label: "Qwen3 14B",
        },
        fallbackName: "Qwen3 14B",
        localModel: greenLocal,
        localModelsView: view,
        rawId: "localmodels-lib-omlx/qwen3-14b",
      }),
      label: "Qwen3 14B",
      name: "Qwen3 14B",
      value: "localmodels-lib-omlx/qwen3-14b",
    },
    {
      children: "Llama 3.3 70B",
      detail: resolveModelDetailMetadata({
        agentModel: {
          allowed_reasoning_effort: ["low", "high"],
          id: "localmodels-lib-llama/llama-70b",
          label: "Llama 3.3 70B",
        },
        fallbackName: "Llama 3.3 70B",
        localModel: amberLocal,
        localModelsView: view,
        rawId: "localmodels-lib-llama/llama-70b",
      }),
      label: "Llama 3.3 70B",
      name: "Llama 3.3 70B",
      value: "localmodels-lib-llama/llama-70b",
    },
    {
      children: "DeepSeek R1 671B",
      detail: resolveModelDetailMetadata({
        agentModel: {
          allowed_reasoning_effort: ["low", "high"],
          id: "localmodels-lib-llama/deepseek-r1",
          label: "DeepSeek R1 671B",
        },
        fallbackName: "DeepSeek R1 671B",
        localModel: redLocal,
        localModelsView: view,
        rawId: "localmodels-lib-llama/deepseek-r1",
      }),
      label: "DeepSeek R1 671B",
      name: "DeepSeek R1 671B",
      value: "localmodels-lib-llama/deepseek-r1",
    },
    {
      children: "Claude Sonnet 4",
      detail: resolveModelDetailMetadata({
        agentModel: {
          allowed_reasoning_effort: ["low", "medium", "high"],
          context_window: 200_000,
          id: "extgw-magpie/anthropic/claude-sonnet-4",
          label: "Claude Sonnet 4",
          link: "api",
        },
        fallbackName: "Claude Sonnet 4",
        gatewayModel: magpieCloud,
        rawId: "extgw-magpie/anthropic/claude-sonnet-4",
      }),
      label: "Claude Sonnet 4",
      name: "Claude Sonnet 4",
      value: "extgw-magpie/anthropic/claude-sonnet-4",
    },
    {
      children: "GPT Mini Bare",
      detail: bareCloudDetail,
      label: "GPT Mini Bare",
      name: "GPT Mini Bare",
      value: "openai/gpt-mini-bare",
    },
  ];
}

function mockPopupGeometry(
  popup: HTMLElement,
  rect: { left: number; top: number; width: number; height: number },
) {
  vi.spyOn(popup, "getBoundingClientRect").mockReturnValue(
    new DOMRect(rect.left, rect.top, rect.width, rect.height),
  );
}

afterEach(() => {
  cleanup();
  resetLanguageForTest();
  vi.restoreAllMocks();
  localStorage.clear();
  defineGlobalProperty(window, "innerWidth", {
    configurable: true,
    value: 1280,
  });
  defineGlobalProperty(window, "innerHeight", {
    configurable: true,
    value: 800,
  });
  stubMatchMedia(false);
});

describe("Model picker hover detail card & metadata resolver", () => {
  it("indexes gateway models safely without prototype pollution and formats token counts cleanly", () => {
    const map = indexLocalGatewayModels([
      {
        id: "Anthropic/Claude-Sonnet-4",
        owned_by: "anthropic",
        reasoning: true,
      },
      { id: "__proto__", owned_by: "evil", reasoning: false },
    ]);
    expect(map.get("anthropic/claude-sonnet-4")?.owned_by).toBe("anthropic");
    expect(map.get("constructor")).toBeUndefined();
    expect(formatCompactTokenCount(32_768)).toBe("32K");
    expect(formatCompactTokenCount(200_000)).toBe("200K");
    expect(formatCompactTokenCount(1_048_576)).toBe("1M");
  });

  it("ignores null and non-string modalities and malformed gateway entries without throwing under StrictMode (#2620)", async () => {
    stubMatchMedia(false);
    defineGlobalProperty(window, "innerWidth", {
      configurable: true,
      value: 1280,
    });

    const malformedModels = [
      null,
      42,
      { id: 123, owned_by: "bad" },
      {
        context_window: 200_000,
        display_name: 12345,
        id: "anthropic/claude-sonnet-4",
        modalities: [null, 42, {}, "image", " VISION "],
        owned_by: 999,
        reasoning: false,
        reasoning_levels: [null, 7, "high"],
      },
    ] as unknown as LocalGatewayModel[];

    const indexed = indexLocalGatewayModels(malformedModels);
    expect(indexed.size).toBe(1);
    const gatewayModel = indexed.get("anthropic/claude-sonnet-4");
    expect(gatewayModel).toBeDefined();

    const detail = resolveModelDetailMetadata({
      fallbackName: "Claude Sonnet 4",
      gatewayModel,
      rawId: "extgw-magpie/anthropic/claude-sonnet-4",
    });
    expect(detail.vision).toBe(true);
    expect(detail.hasCapabilityInfo).toBe(true);
    expect(detail.capabilities).toEqual(["vision", "reasoning"]);
    expect(detail.reasoningEfforts).toEqual(["high"]);
    expect(detail.expertName).toBe("Claude Sonnet 4");
    expect(detail.ownedBy).toBeUndefined();

    const choices: ModelChoice[] = [
      {
        children: "Claude Sonnet 4",
        detail,
        label: "Claude Sonnet 4",
        name: "Claude Sonnet 4",
        value: "extgw-magpie/anthropic/claude-sonnet-4",
      },
    ];

    render(
      <StrictMode>
        {wrapInterfaceMode(
          "expert",
          <ModelSettingSelect
            disabled={false}
            onValueChange={vi.fn()}
            options={choices}
            scope={SCOPE}
            value={choices[0]!.value}
          />,
        )}
      </StrictMode>,
    );

    fireEvent.click(screen.getByRole("combobox"));
    const listbox = await screen.findByRole("listbox");
    const popup = listbox.closest("[data-select-portal]") as HTMLElement;
    mockPopupGeometry(popup, { height: 220, left: 100, top: 120, width: 340 });

    fireEvent.mouseEnter(
      screen.getByRole("option", { name: "Claude Sonnet 4" }).parentElement!,
    );
    const card = await screen.findByTestId("model-detail-hover-card");
    expect(card).toHaveAttribute(
      "data-model-detail-id",
      "extgw-magpie/anthropic/claude-sonnet-4",
    );
    expect(
      card.querySelector('[data-capability-matrix="compact"]'),
    ).not.toBeNull();
  });

  it("omits unknown fields honestly without fabricating placeholder metrics", async () => {
    stubMatchMedia(false);
    defineGlobalProperty(window, "innerWidth", {
      configurable: true,
      value: 1280,
    });
    const choices = buildRichChoices();
    render(
      wrapInterfaceMode(
        "expert",
        <ModelSettingSelect
          disabled={false}
          onValueChange={vi.fn()}
          options={choices}
          scope={SCOPE}
          value={choices[0]!.value}
        />,
      ),
    );

    fireEvent.click(screen.getByRole("combobox"));
    const listbox = await screen.findByRole("listbox");
    const popup = listbox.closest("[data-select-portal]") as HTMLElement;
    mockPopupGeometry(popup, { height: 280, left: 100, top: 120, width: 340 });

    const bareOption = screen.getByRole("option", { name: "GPT Mini Bare" });
    fireEvent.mouseEnter(bareOption.parentElement!);

    const card = await screen.findByTestId("model-detail-hover-card");
    expect(card).toHaveAttribute(
      "data-model-detail-id",
      "openai/gpt-mini-bare",
    );
    expect(within(card).queryByTestId("model-detail-telemetry")).toBeNull();
    expect(card.textContent).not.toMatch(/tok\/s|bpw|Max output|Context|VRAM/i);
  });

  it("keeps every visible Everyday (Simple) mode string free of technical jargon in EN and zh-CN across green/amber/red local and cloud cards", async () => {
    stubMatchMedia(false);
    defineGlobalProperty(window, "innerWidth", {
      configurable: true,
      value: 1280,
    });
    const choices = buildRichChoices();

    for (const lang of ["en", "zh-CN"] as const) {
      await setLanguage(lang);
      const view = render(
        wrapInterfaceMode(
          "simple",
          <ModelSettingSelect
            disabled={false}
            onValueChange={vi.fn()}
            options={choices}
            scope={SCOPE}
            value={choices[0]!.value}
          />,
        ),
      );

      fireEvent.click(screen.getByRole("combobox"));
      const listbox = await screen.findByRole("listbox");
      const popup = listbox.closest("[data-select-portal]") as HTMLElement;
      mockPopupGeometry(popup, {
        height: 280,
        left: 120,
        top: 120,
        width: 340,
      });

      for (const optionName of [
        "Qwen3 14B",
        "Llama 3.3 70B",
        "DeepSeek R1 671B",
        "Claude Sonnet 4",
      ]) {
        const option = screen.getByRole("option", { name: optionName });
        fireEvent.mouseEnter(option.parentElement!);
        const card = await screen.findByTestId("model-detail-hover-card");
        expect(card).toHaveAttribute("data-interface-mode", "simple");
        const visibleText = card.textContent ?? "";
        expect(visibleText.length).toBeGreaterThan(0);
        expect(
          containsSimpleModeJargon(visibleText),
          `Simple mode leaked jargon in ${lang} for ${optionName}: ${visibleText}`,
        ).toBe(false);
        expect(visibleText).not.toMatch(/bpw|tok\/s|VRAM|Q4_K_M|IQ2_XXS|oMLX/i);
      }

      view.unmount();
    }
  });

  it("renders Expert mode tabular-nums telemetry and compact CapabilityMatrix for local and gateway models", async () => {
    stubMatchMedia(false);
    defineGlobalProperty(window, "innerWidth", {
      configurable: true,
      value: 1280,
    });
    const choices = buildRichChoices();
    render(
      wrapInterfaceMode(
        "expert",
        <ModelSettingSelect
          disabled={false}
          onValueChange={vi.fn()}
          options={choices}
          scope={SCOPE}
          value={choices[0]!.value}
        />,
      ),
    );

    fireEvent.click(screen.getByRole("combobox"));
    const listbox = await screen.findByRole("listbox");
    const popup = listbox.closest("[data-select-portal]") as HTMLElement;
    mockPopupGeometry(popup, { height: 280, left: 120, top: 120, width: 340 });

    // Local Green model
    fireEvent.mouseEnter(
      screen.getByRole("option", { name: "Qwen3 14B" }).parentElement!,
    );
    const localCard = await screen.findByTestId("model-detail-hover-card");
    expect(localCard).toHaveAttribute("data-fit-tone", "green");
    expect(localCard).toHaveAttribute("data-side", "right");
    expect(
      localCard.querySelector('[data-capability-matrix="compact"]'),
    ).not.toBeNull();
    expect(localCard.textContent).toContain("Q4_K_M · 4.5 bpw");
    expect(localCard.textContent).toContain("52.4 tok/s");
    expect(localCard.textContent).toContain("30B (3B) · MoE");

    // Cloud / Magpie model
    fireEvent.mouseEnter(
      screen.getByRole("option", { name: "Claude Sonnet 4" }).parentElement!,
    );
    await waitFor(() =>
      expect(screen.getByTestId("model-detail-hover-card")).toHaveAttribute(
        "data-model-detail-id",
        "extgw-magpie/anthropic/claude-sonnet-4",
      ),
    );
    const cloudCard = screen.getByTestId("model-detail-hover-card");
    expect(cloudCard.textContent).toContain("200K");
    expect(cloudCard.textContent).toContain("16K");
    expect(cloudCard.textContent).toContain("API · anthropic");
  });

  it("prefers right side, flips to left when right lacks space, and hides cleanly on 390px mobile, coarse pointer, or active drag", async () => {
    // Pure positioning checks
    const rightPos = computeModelDetailCardPosition({
      popupRect: {
        bottom: 400,
        height: 280,
        left: 100,
        right: 440,
        top: 120,
        width: 340,
      },
      viewportHeight: 800,
      viewportWidth: 1280,
    });
    expect(rightPos?.side).toBe("right");
    expect(rightPos?.left).toBe(448);

    const leftPos = computeModelDetailCardPosition({
      popupRect: {
        bottom: 400,
        height: 280,
        left: 420,
        right: 760,
        top: 120,
        width: 340,
      },
      viewportHeight: 800,
      viewportWidth: 900,
    });
    expect(leftPos?.side).toBe("left");
    expect(leftPos?.left).toBe(148);

    const mobilePos = computeModelDetailCardPosition({
      popupRect: {
        bottom: 400,
        height: 280,
        left: 25,
        right: 365,
        top: 120,
        width: 340,
      },
      viewportHeight: 844,
      viewportWidth: 390,
    });
    expect(mobilePos).toBeNull();

    // DOM check: 390px mobile auto-hides hover card
    stubMatchMedia(false);
    defineGlobalProperty(window, "innerWidth", {
      configurable: true,
      value: 390,
    });
    const choices = buildRichChoices();
    const view = render(
      wrapInterfaceMode(
        "expert",
        <ModelSettingSelect
          disabled={false}
          onValueChange={vi.fn()}
          options={choices}
          scope={SCOPE}
          value={choices[0]!.value}
        />,
      ),
    );
    fireEvent.click(screen.getByRole("combobox"));
    let listbox = await screen.findByRole("listbox");
    let popup = listbox.closest("[data-select-portal]") as HTMLElement;
    mockPopupGeometry(popup, { height: 280, left: 20, top: 120, width: 350 });
    fireEvent.mouseEnter(
      screen.getByRole("option", { name: "Qwen3 14B" }).parentElement!,
    );
    expect(screen.queryByTestId("model-detail-hover-card")).toBeNull();
    view.unmount();

    // Coarse / no-hover pointer auto-hides hover card and pinned shortcut kbd badges
    stubMatchMedia(true);
    defineGlobalProperty(window, "innerWidth", {
      configurable: true,
      value: 1280,
    });
    const coarseView = render(
      wrapInterfaceMode(
        "expert",
        <ModelSettingSelect
          disabled={false}
          onValueChange={vi.fn()}
          options={choices}
          scope={SCOPE}
          value={choices[0]!.value}
        />,
      ),
    );
    fireEvent.click(screen.getByRole("combobox"));
    listbox = await screen.findByRole("listbox");
    popup = listbox.closest("[data-select-portal]") as HTMLElement;
    mockPopupGeometry(popup, { height: 280, left: 100, top: 120, width: 340 });
    fireEvent.click(
      screen.getByRole("button", { name: "Pin Qwen3 14B to favorites" }),
    );
    expect(popup.querySelector("[data-pin-shortcut]")).toBeNull();
    fireEvent.mouseEnter(
      screen.getByRole("option", { name: "Qwen3 14B" }).parentElement!,
    );
    expect(screen.queryByTestId("model-detail-hover-card")).toBeNull();
    coarseView.unmount();
    localStorage.clear();

    // Active drag auto-hides hover card immediately
    stubMatchMedia(false);
    render(
      wrapInterfaceMode(
        "expert",
        <ModelSettingSelect
          disabled={false}
          onValueChange={vi.fn()}
          options={choices}
          scope={SCOPE}
          value={choices[0]!.value}
        />,
      ),
    );
    fireEvent.click(screen.getByRole("combobox"));
    listbox = await screen.findByRole("listbox");
    popup = listbox.closest("[data-select-portal]") as HTMLElement;
    mockPopupGeometry(popup, { height: 280, left: 100, top: 120, width: 340 });
    fireEvent.click(
      screen.getByRole("button", { name: "Pin Qwen3 14B to favorites" }),
    );
    fireEvent.click(
      screen.getByRole("button", { name: "Pin Llama 3.3 70B to favorites" }),
    );
    const pinnedOpt = screen.getByRole("option", { name: "Qwen3 14B" });
    fireEvent.mouseEnter(pinnedOpt.parentElement!);
    expect(await screen.findByTestId("model-detail-hover-card")).toBeVisible();

    const dataTransfer = { setData: vi.fn() };
    fireEvent.dragStart(pinnedOpt, { dataTransfer });
    expect(screen.queryByTestId("model-detail-hover-card")).toBeNull();
  });

  it("triggers zero additional network requests when hovering across options in EditAgentRuntimeDialog", async () => {
    stubMatchMedia(false);
    defineGlobalProperty(window, "innerWidth", {
      configurable: true,
      value: 1280,
    });
    const runtime = createTestTeamHubRuntime();
    const computer = {
      ...runtime.seed.localComputers[0]!,
      computer_id: "comp-zero-net",
      display_name: "Studio Mac",
      runtimes: [
        {
          models: [
            {
              allowed_reasoning_effort: ["low", "high"],
              id: "localmodels-lib-omlx/qwen3-14b",
              label: "Qwen3 14B",
            },
            {
              allowed_reasoning_effort: ["low", "medium", "high"],
              id: "extgw-magpie/anthropic/claude-sonnet-4",
              label: "Claude Sonnet 4",
            },
          ],
          status: "ready" as const,
          type: "pi" as const,
        },
      ],
      status: "online" as const,
    };
    runtime.seed.localComputers = [computer];

    const localModel = makeLocalModel();
    const requestsAfterOpen = vi.fn();
    let trackExtraRequests = false;

    runtime.server
      .on(
        "GET",
        "/v0/tenants/{tenantId}/local-computers/{computerId}/local-models",
        () => {
          if (trackExtraRequests) requestsAfterOpen("local-models");
          return makeLocalModelsView([localModel]);
        },
      )
      .on(
        "GET",
        "/v0/tenants/{tenantId}/local-computers/{computerId}/local-gateway",
        () => {
          if (trackExtraRequests) requestsAfterOpen("local-gateway");
          return {
            computer_id: "comp-zero-net",
            online: true,
            supported: true,
            viewer_is_owner: true,
          };
        },
      )
      .on(
        "GET",
        "/v0/tenants/{tenantId}/local-computers/{computerId}/local-gateway/models",
        () => {
          if (trackExtraRequests) requestsAfterOpen("local-gateway-models");
          return {
            computer_id: "comp-zero-net",
            models: [
              {
                context_window: 200_000,
                id: "anthropic/claude-sonnet-4",
                max_output_tokens: 16_384,
                modalities: ["text", "image"],
                owned_by: "anthropic",
                reasoning: true,
              },
            ],
            port: 3425,
            port_source: "default",
            provider: "extgw-magpie",
            total: 1,
          };
        },
      );

    const registration = {
      ...runtime.seed.tenantAgents[0]!,
      runtime: {
        model: "localmodels-lib-omlx/qwen3-14b",
        placement: {
          computer_id: "comp-zero-net",
          runtime_type: "pi" as const,
          type: "local" as const,
          workspace_grant_id: computer.workspace_grants[0]!.grant_id,
        },
      },
    };

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter>
          {wrapInterfaceMode(
            "expert",
            <EditAgentRuntimeDialog
              chatAccountId="acct-1"
              client={runtime.client}
              isPending={false}
              onClose={vi.fn()}
              onSave={vi.fn()}
              registration={registration}
              tenantId="tenant-northstar"
            />,
          )}
        </MemoryRouter>
      </QueryClientProvider>,
    );

    await waitFor(() =>
      expect(
        screen.getByRole("combobox", { name: "Agent model" }),
      ).toHaveTextContent("Qwen3 14B"),
    );
    const trigger = screen.getByRole("combobox", { name: "Agent model" });
    trackExtraRequests = true;

    fireEvent.click(trigger);
    const listbox = await screen.findByRole("listbox");
    const popup = listbox.closest("[data-select-portal]") as HTMLElement;
    mockPopupGeometry(popup, { height: 280, left: 100, top: 120, width: 340 });

    fireEvent.mouseEnter(
      within(listbox).getByRole("option", { name: /Qwen3 14B/ }).parentElement!,
    );
    expect(await screen.findByTestId("model-detail-hover-card")).toBeVisible();

    fireEvent.mouseEnter(
      within(listbox).getByRole("option", { name: /Claude Sonnet 4/ })
        .parentElement!,
    );
    await waitFor(() =>
      expect(screen.getByTestId("model-detail-hover-card")).toHaveAttribute(
        "data-model-detail-id",
        "extgw-magpie/anthropic/claude-sonnet-4",
      ),
    );
    expect(requestsAfterOpen).not.toHaveBeenCalled();
  });

  it("renders localized zh-CN fallback titles for jargon-only and empty model names in Everyday mode", async () => {
    stubMatchMedia(false);
    defineGlobalProperty(window, "innerWidth", {
      configurable: true,
      value: 1280,
    });
    await setLanguage("zh-CN");

    const localJargon = makeLocalModel({
      display_name: "",
      id: "local-jargon",
      name: "q4_k_m-gguf",
      pi_model: "localmodels-lib-omlx/q4_k_m-gguf",
      quant: "Q4_K_M",
    });
    const localEngineOnly = makeLocalModel({
      display_name: "oMLX",
      id: "local-engine-only",
      name: "oMLX",
      pi_model: "localmodels-lib-omlx/omlx",
      quant: "Q4_K_M",
    });
    const view = makeLocalModelsView([localJargon, localEngineOnly]);

    const fallbackChoices: ModelChoice[] = [
      {
        children: "Local Jargon",
        detail: resolveModelDetailMetadata({
          fallbackName: "q4_k_m-gguf",
          localModel: localJargon,
          localModelsView: view,
          rawId: "localmodels-lib-omlx/q4_k_m-gguf",
        }),
        label: "Local Jargon",
        name: "Local Jargon",
        value: "localmodels-lib-omlx/q4_k_m-gguf",
      },
      {
        children: "Local Engine Only",
        detail: resolveModelDetailMetadata({
          fallbackName: "oMLX",
          localModel: localEngineOnly,
          localModelsView: view,
          rawId: "localmodels-lib-omlx/omlx",
        }),
        label: "Local Engine Only",
        name: "Local Engine Only",
        value: "localmodels-lib-omlx/omlx",
      },
      {
        children: "Cloud Jargon",
        detail: resolveModelDetailMetadata({
          fallbackName: "q4_k_m-gguf",
          rawId: "openai/q4_k_m-gguf",
        }),
        label: "Cloud Jargon",
        name: "Cloud Jargon",
        value: "openai/q4_k_m-gguf",
      },
      {
        children: "Cloud Empty",
        detail: resolveModelDetailMetadata({
          fallbackName: "",
          rawId: "openai/empty-name",
        }),
        label: "Cloud Empty",
        name: "Cloud Empty",
        value: "openai/empty-name",
      },
    ];

    render(
      wrapInterfaceMode(
        "simple",
        <ModelSettingSelect
          disabled={false}
          onValueChange={vi.fn()}
          options={fallbackChoices}
          scope={SCOPE}
          value={fallbackChoices[0]!.value}
        />,
      ),
    );

    fireEvent.click(screen.getByRole("combobox"));
    const listbox = await screen.findByRole("listbox");
    const popup = listbox.closest("[data-select-portal]") as HTMLElement;
    mockPopupGeometry(popup, { height: 280, left: 100, top: 120, width: 340 });

    for (const [optionName, expectedZh] of [
      ["Local Jargon", "\u672c\u5730\u6a21\u578b"],
      ["Local Engine Only", "\u672c\u5730\u6a21\u578b"],
      ["Cloud Jargon", "\u4e91\u7aef\u6a21\u578b"],
      ["Cloud Empty", "\u4e91\u7aef\u6a21\u578b"],
    ] as const) {
      fireEvent.mouseEnter(
        screen.getByRole("option", { name: optionName }).parentElement!,
      );
      const card = await screen.findByTestId("model-detail-hover-card");
      expect(card.textContent).toContain(expectedZh);
      expect(card.textContent).not.toContain("Local model");
      expect(card.textContent).not.toContain("Cloud model");
      expect(containsSimpleModeJargon(card.textContent ?? "")).toBe(false);
    }
  });

  it("keeps hover detail card visible and realigned on programmatic focus scrollIntoView, but hides on user scroll, external scroll, and search focus", async () => {
    stubMatchMedia(false);
    defineGlobalProperty(window, "innerWidth", {
      configurable: true,
      value: 1280,
    });
    const rafQueue: FrameRequestCallback[] = [];
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {});

    const choices = buildRichChoices();
    render(
      wrapInterfaceMode(
        "expert",
        <ModelSettingSelect
          disabled={false}
          onValueChange={vi.fn()}
          options={choices}
          scope={SCOPE}
          value={choices[0]!.value}
        />,
      ),
    );

    fireEvent.click(screen.getByRole("combobox"));
    const listbox = await screen.findByRole("listbox");
    const popup = listbox.closest("[data-select-portal]") as HTMLElement;
    mockPopupGeometry(popup, { height: 280, left: 100, top: 120, width: 340 });

    const firstOption = screen.getByRole("option", { name: "Qwen3 14B" });
    const secondOption = screen.getByRole("option", { name: "Llama 3.3 70B" });
    const secondRow = secondOption.parentElement!;

    let anchorTop = 180;
    vi.spyOn(secondRow, "getBoundingClientRect").mockImplementation(
      () => new DOMRect(100, anchorTop, 340, 44),
    );

    // Keyboard ArrowDown calls focus() which triggers programmatic scrollIntoView.
    fireEvent.keyDown(firstOption, { key: "ArrowDown" });
    expect(secondOption).toHaveFocus();
    const cardBeforeScroll = await screen.findByTestId(
      "model-detail-hover-card",
    );
    expect(cardBeforeScroll).toHaveAttribute(
      "data-model-detail-id",
      "localmodels-lib-llama/llama-70b",
    );
    expect(cardBeforeScroll.style.top).toBe("180px");

    // Programmatic list scroll right after focus() must NOT dismiss the card and MUST realign top.
    anchorTop = 216;
    fireEvent.scroll(listbox);
    const cardAfterProgrammaticScroll = screen.getByTestId(
      "model-detail-hover-card",
    );
    expect(cardAfterProgrammaticScroll).toBeVisible();
    expect(cardAfterProgrammaticScroll.style.top).toBe("216px");

    // Genuine user wheel + list scroll immediately dismisses the card.
    fireEvent.wheel(listbox);
    fireEvent.scroll(listbox);
    expect(screen.queryByTestId("model-detail-hover-card")).toBeNull();

    // Re-trigger via ArrowDown, flush the rAF guard, then manual list scroll dismisses it.
    fireEvent.keyDown(secondOption, { key: "ArrowDown" });
    expect(await screen.findByTestId("model-detail-hover-card")).toBeVisible();
    while (rafQueue.length > 0) {
      rafQueue.shift()!(16);
    }
    fireEvent.scroll(listbox);
    expect(screen.queryByTestId("model-detail-hover-card")).toBeNull();

    // External container scroll dismisses even immediately after focus().
    fireEvent.keyDown(secondOption, { key: "ArrowUp" });
    expect(await screen.findByTestId("model-detail-hover-card")).toBeVisible();
    fireEvent.scroll(window);
    expect(screen.queryByTestId("model-detail-hover-card")).toBeNull();

    // Focusing search input clears active hover card cleanly.
    fireEvent.mouseEnter(firstOption.parentElement!);
    expect(await screen.findByTestId("model-detail-hover-card")).toBeVisible();
    fireEvent.focus(screen.getByRole("searchbox"));
    expect(screen.queryByTestId("model-detail-hover-card")).toBeNull();
  });
});

describe("ChatModelPopup pinned 1-4 quick-select", () => {
  it("selects pinned 1-4 models when guards pass and blocks during IME, modifiers, search focus, non-empty query, drag, and open submenu", async () => {
    stubMatchMedia(false);
    const onValueChange = vi.fn();
    const choices = buildRichChoices();
    render(
      <ModelSettingSelect
        disabled={false}
        onValueChange={onValueChange}
        options={choices}
        scope={SCOPE}
        value={choices[4]!.value}
      />,
    );

    const openPicker = async () => {
      fireEvent.click(screen.getByRole("combobox"));
      return screen.findByRole("listbox");
    };

    await openPicker();
    for (const name of [
      "Qwen3 14B",
      "Llama 3.3 70B",
      "DeepSeek R1 671B",
      "Claude Sonnet 4",
    ]) {
      fireEvent.click(
        screen.getByRole("button", { name: `Pin ${name} to favorites` }),
      );
    }

    // External sibling <kbd aria-hidden="true"> badges do not pollute option textContent.
    const options = screen.getAllByRole("option");
    expect(options[0]!.textContent).toBe("Qwen3 14B");
    const badges = Array.from(
      document.querySelectorAll<HTMLElement>("[data-pin-shortcut]"),
    );
    expect(badges.map((node) => node.textContent)).toEqual([
      "1",
      "2",
      "3",
      "4",
    ]);
    for (const badge of badges) {
      expect(badge).toHaveAttribute("aria-hidden", "true");
      expect(badge.closest('[role="option"]')).toBeNull();
    }

    const firstOption = screen.getByRole("option", { name: "Qwen3 14B" });
    const search = screen.getByRole("searchbox");

    // 1. Blocked during IME composition
    fireEvent.keyDown(firstOption, { isComposing: true, key: "2" });
    fireEvent.keyDown(firstOption, { key: "2", keyCode: 229 });
    expect(onValueChange).not.toHaveBeenCalled();

    // 2. Blocked with modifiers
    for (const modifier of [
      "metaKey",
      "ctrlKey",
      "altKey",
      "shiftKey",
    ] as const) {
      fireEvent.keyDown(firstOption, { [modifier]: true, key: "2" });
    }
    expect(onValueChange).not.toHaveBeenCalled();

    // 3. Blocked when search input is focused
    search.focus();
    fireEvent.keyDown(search, { key: "2" });
    expect(onValueChange).not.toHaveBeenCalled();

    // 4. Blocked when query is non-empty (even when option is focused)
    fireEvent.change(search, { target: { value: "Qwen" } });
    const filteredOption = screen.getByRole("option", { name: "Qwen3 14B" });
    filteredOption.focus();
    fireEvent.keyDown(filteredOption, { key: "1" });
    expect(onValueChange).not.toHaveBeenCalled();
    fireEvent.change(search, { target: { value: "" } });

    // 5. Blocked while move submenu is open
    fireEvent.click(screen.getByRole("button", { name: "Move Qwen3 14B" }));
    fireEvent.keyDown(screen.getByRole("option", { name: "Qwen3 14B" }), {
      key: "2",
    });
    expect(onValueChange).not.toHaveBeenCalled();
    fireEvent.keyDown(document, { key: "Escape" });

    // 6. Blocked while dragging
    const dataTransfer = { setData: vi.fn() };
    fireEvent.dragStart(screen.getByRole("option", { name: "Qwen3 14B" }), {
      dataTransfer,
    });
    fireEvent.keyDown(screen.getByRole("option", { name: "Qwen3 14B" }), {
      key: "2",
    });
    expect(onValueChange).not.toHaveBeenCalled();
    fireEvent.dragEnd(screen.getByRole("option", { name: "Qwen3 14B" }));

    // 7. Succeeds when all guards pass -> "2" picks 2nd pinned model (Llama 3.3 70B)
    const readyOption = screen.getByRole("option", { name: "Qwen3 14B" });
    readyOption.focus();
    fireEvent.keyDown(readyOption, { key: "2" });
    expect(onValueChange).toHaveBeenCalledExactlyOnceWith(
      "localmodels-lib-llama/llama-70b",
    );

    // Reopen and press "4" -> picks 4th pinned model (Claude Sonnet 4)
    onValueChange.mockClear();
    await openPicker();
    const optAfterReopen = screen.getByRole("option", { name: "Qwen3 14B" });
    optAfterReopen.focus();
    fireEvent.keyDown(optAfterReopen, { key: "4" });
    expect(onValueChange).toHaveBeenCalledExactlyOnceWith(
      "extgw-magpie/anthropic/claude-sonnet-4",
    );
  });
});
