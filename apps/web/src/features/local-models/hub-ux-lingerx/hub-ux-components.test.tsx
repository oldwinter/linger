import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { Suspense } from "react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { localComputersQueryOptions } from "@/features/local-computer/local-computer-queries";
import { InterfaceContext } from "@/features/rooms/interface-mode/workspace-context";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import zhShard from "@/i18n/locales/lingerx/local-models-hub-ux.zh-CN.json";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { FORBIDDEN_SIMPLE_JARGON_RE } from "../health-checkup/checkup-rules";
import { ModelRow } from "../local-model-row";
import { ModelsPage } from "../local-models-page";
import type { LocalModel, LocalModelsView } from "../local-models-queries";
import { modelStatus, type ModelEntry } from "../local-models-rules";
import {
  gb,
  localModel,
  memoryPool,
  modelView,
} from "../local-models-test-support";
import { FluencyRatingBadge } from "./fluency-rating-badge";
import { clearSessionFitFilter } from "./hub-ux-model";

const tenantId = "tenant-hub-ux";
const computerId = "computer-hub-ux";
const viewPath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/local-models";
const actionPath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/local-models/{modelId}/actions";
const modelSourcePath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/model-source";

afterEach(() => {
  cleanup();
  resetLanguageForTest();
  clearSessionFitFilter();
});

function buildHubUxView(): LocalModelsView {
  return {
    available: true,
    computer: {
      computer_id: computerId,
      display_name: "Studio Mac",
      host: {
        arch: "arm64",
        disk_free_bytes: gb(240),
        engine_label: "PolyStrata · Metal",
        gpus: [],
        os_label: "macOS 26",
        platform: "darwin",
        ram_total_bytes: gb(24),
      },
      status: "online",
    },
    models: [
      // 1. Loaded multi-variant flagship with measured silky speed
      modelView(
        localModel({
          best_for_host: true,
          bits_per_weight: 4.5,
          capabilities: ["coding", "reasoning"],
          display_name: "Qwen3 Coder 30B",
          download_bytes: gb(13.8),
          fit: "unified",
          fits_now: true,
          group_id: "qwen3-coder-30b",
          id: "qwen3-coder-30b:Q4_K_M",
          memory_bytes: gb(15.2),
          name: "Qwen3 Coder 30B (Q4_K_M)",
          pool: "unified",
          quant: "Q4_K_M",
          quant_fidelity: "balanced",
          state: "loaded",
          suitability_rank: 1,
          tokens_per_second: 48.2,
          vision: false,
        }),
      ),
      modelView(
        localModel({
          bits_per_weight: 3.4,
          capabilities: ["coding", "reasoning"],
          display_name: "Qwen3 Coder 30B",
          download_bytes: gb(10.1),
          estimated_tokens_per_second: 56.4,
          fit: "unified",
          fits_now: true,
          group_id: "qwen3-coder-30b",
          id: "qwen3-coder-30b:IQ3_S",
          memory_bytes: gb(11.4),
          name: "Qwen3 Coder 30B (IQ3_S)",
          pool: "unified",
          quant: "IQ3_S",
          quant_fidelity: "compact",
          state: "absent",
          suitability_rank: 2,
          vision: false,
        }),
      ),
      // 2. Single-variant vision model that fits (no inline dropdown)
      modelView(
        localModel({
          bits_per_weight: 4.5,
          capabilities: ["vision"],
          display_name: "Gemma 3 12B Vision",
          download_bytes: gb(7.6),
          fit: "unified",
          fits_now: true,
          group_id: "gemma3-12b-vl",
          id: "gemma3-12b-vl:Q4_K_M",
          memory_bytes: gb(9.2),
          name: "Gemma 3 12B Vision (Q4_K_M)",
          pool: "unified",
          quant: "Q4_K_M",
          quant_fidelity: "balanced",
          state: "idle",
          tokens_per_second: 24.6,
          vision: true,
        }),
      ),
      // 3. Multi-variant model: default Q6_K is tight (fits_now=false), while Q4_K_M and IQ3_S fit!
      modelView(
        localModel({
          best_for_tier: true,
          bits_per_weight: 6.5,
          capabilities: ["coding", "vision"],
          display_name: "Qwen3 14B Omni",
          download_bytes: gb(11.8),
          estimated_tokens_per_second: 14.2,
          fit: "unified",
          fits_now: false,
          group_id: "qwen3-14b-omni",
          id: "qwen3-14b-omni:Q6_K",
          memory_bytes: gb(16.8),
          name: "Qwen3 14B Omni (Q6_K)",
          pool: "unified",
          quant: "Q6_K",
          quant_fidelity: "high_fidelity_compact",
          state: "absent",
          suitability_rank: 1,
          vision: true,
        }),
      ),
      modelView(
        localModel({
          bits_per_weight: 4.5,
          capabilities: ["coding", "vision"],
          display_name: "Qwen3 14B Omni",
          download_bytes: gb(8.4),
          estimated_tokens_per_second: 31.8,
          fit: "unified",
          fits_now: true,
          group_id: "qwen3-14b-omni",
          id: "qwen3-14b-omni:Q4_K_M",
          memory_bytes: gb(10.2),
          name: "Qwen3 14B Omni (Q4_K_M)",
          pool: "unified",
          quant: "Q4_K_M",
          quant_fidelity: "balanced",
          recommended: true,
          state: "absent",
          suitability_rank: 2,
          vision: true,
        }),
      ),
      modelView(
        localModel({
          bits_per_weight: 3.3,
          capabilities: ["coding", "vision"],
          display_name: "Qwen3 14B Omni",
          download_bytes: gb(6.2),
          estimated_tokens_per_second: 45.2,
          fit: "unified",
          fits_now: true,
          group_id: "qwen3-14b-omni",
          id: "qwen3-14b-omni:IQ3_S",
          memory_bytes: gb(7.5),
          name: "Qwen3 14B Omni (IQ3_S)",
          pool: "unified",
          quant: "IQ3_S",
          quant_fidelity: "compact",
          state: "absent",
          suitability_rank: 3,
          vision: true,
        }),
      ),
      // 4. Single-variant tight-only model (excluded when Fits my computer is ON)
      modelView(
        localModel({
          bits_per_weight: 4.2,
          capabilities: ["reasoning"],
          display_name: "DeepSeek R1 32B",
          download_bytes: gb(17.9),
          fit: "unified",
          fits_now: false,
          group_id: "deepseek-r1-32b",
          id: "deepseek-r1-32b:Q4_K_M",
          memory_bytes: gb(18.8),
          name: "DeepSeek R1 32B (Q4_K_M)",
          pool: "unified",
          quant: "Q4_K_M",
          quant_fidelity: "balanced",
          state: "absent",
          tokens_per_second: 6.4,
          vision: false,
        }),
      ),
    ],
    observed_at: "2026-12-22T07:00:00Z",
    pools: [memoryPool("unified", 19.2)],
    viewer_is_owner: true,
  };
}

async function renderHubPage(
  view: LocalModelsView,
  options: { simple?: boolean } = {},
) {
  const runtime = createTestTeamHubRuntime();
  const template = runtime.seed.localComputers[0]!;
  runtime.seed.localComputers = [
    {
      ...template,
      computer_id: view.computer.computer_id,
      display_name: view.computer.display_name,
      status: view.computer.status,
    },
  ];
  const actions: { body: unknown; modelId: string }[] = [];
  runtime.server
    .on("GET", modelSourcePath, ({ params }) =>
      Response.json({
        computer_id: params.computerId,
        online: true,
        viewer_is_owner: true,
      }),
    )
    .on("GET", viewPath, () => view)
    .on("POST", viewPath, ({ params }) =>
      Response.json(
        { action: "refresh", computer_id: params.computerId },
        { status: 202 },
      ),
    )
    .on("POST", actionPath, ({ body, params }) => {
      actions.push({ body, modelId: params.modelId! });
      return Response.json(
        {
          action: (body as { action: string }).action,
          computer_id: params.computerId,
          model_id: params.modelId,
        },
        { status: 202 },
      );
    });

  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  await queryClient.ensureQueryData(
    localComputersQueryOptions(runtime.client, tenantId),
  );
  const router = createMemoryRouter(
    [
      {
        element: (
          <Suspense fallback={<p>Loading</p>}>
            <ModelsPage />
          </Suspense>
        ),
        path: "/t/:tenantId/settings/models",
      },
    ],
    {
      initialEntries: [
        `/t/${tenantId}/settings/models?computer=${encodeURIComponent(view.computer.computer_id)}`,
      ],
    },
  );
  const content = (
    <QueryClientProvider client={queryClient}>
      <TeamHubRuntimeProvider runtime={runtime}>
        <RouterProvider router={router} />
      </TeamHubRuntimeProvider>
    </QueryClientProvider>
  );
  render(
    options.simple !== undefined ? (
      <InterfaceContext value={{ simple: options.simple } as never}>
        {content}
      </InterfaceContext>
    ) : (
      content
    ),
  );

  await waitFor(() => {
    expect(document.querySelector("[data-fit-filter-bar]")).not.toBeNull();
  });
  return { actions };
}

describe("FluencyRatingBadge measured-speed-first rendering", () => {
  it("highlights measured speed over static estimates in Expert Mode and removes jargon in Simple Mode", async () => {
    const model: Pick<
      LocalModel,
      "estimated_tokens_per_second" | "tokens_per_second"
    > = {
      estimated_tokens_per_second: 14.0,
      tokens_per_second: 48.2,
    };

    const { rerender } = render(
      <FluencyRatingBadge model={model} simpleMode={false} />,
    );
    const expertBadge = document.querySelector("[data-fluency-badge]")!;
    expect(expertBadge).toHaveAttribute("data-fluency-source", "measured");
    expect(expertBadge).toHaveAttribute("data-fluency-tier", "silky");
    expect(expertBadge).toHaveAttribute("data-fluency-bars", "4");
    expect(expertBadge).toHaveTextContent("Silky · Measured 48.2 tok/s");

    rerender(<FluencyRatingBadge model={model} simpleMode />);
    const simpleBadge = document.querySelector("[data-fluency-badge]")!;
    expect(simpleBadge).toHaveTextContent("Silky · Measured");
    expect(simpleBadge.textContent ?? "").not.toMatch(
      FORBIDDEN_SIMPLE_JARGON_RE,
    );

    await setLanguage("zh-CN");
    rerender(<FluencyRatingBadge model={model} simpleMode />);
    expect(document.querySelector("[data-fluency-badge]")?.textContent).toBe(
      zhShard.localModelsHubUx.fluencyMeasuredSimple.replace(
        "{tier}",
        zhShard.localModelsHubUx.fluencyTierSilky,
      ),
    );
    expect(
      document.querySelector("[data-fluency-badge]")?.textContent ?? "",
    ).not.toMatch(FORBIDDEN_SIMPLE_JARGON_RE);
  });

  it("dims estimated-only speed without printing raw tok/s on the badge face and omits missing speed", () => {
    const { container, rerender } = render(
      <FluencyRatingBadge
        model={{ estimated_tokens_per_second: 31.8 }}
        simpleMode={false}
      />,
    );
    const estBadge = container.querySelector("[data-fluency-badge]")!;
    expect(estBadge).toHaveAttribute("data-fluency-source", "estimated");
    expect(estBadge).toHaveAttribute("data-fluency-tier", "smooth");
    expect(estBadge).toHaveAttribute("data-fluency-bars", "3");
    expect(estBadge).toHaveTextContent("Est. Smooth");
    // Static estimate number stays in tooltip, not as high-contrast primary face text.
    expect(estBadge.textContent).not.toContain("31.8");
    const tooltip = container.querySelector('[role="tooltip"]');
    expect(tooltip).toHaveTextContent("~31.8 tok/s");

    // Simple Mode tooltip also stays strictly jargon-free.
    rerender(
      <FluencyRatingBadge
        model={{ estimated_tokens_per_second: 31.8 }}
        simpleMode
      />,
    );
    expect(
      container.querySelector('[role="tooltip"]')?.textContent ?? "",
    ).not.toMatch(FORBIDDEN_SIMPLE_JARGON_RE);

    // Missing or zero speed is omitted quietly.
    rerender(<FluencyRatingBadge model={{}} simpleMode={false} />);
    expect(container.querySelector("[data-fluency-badge]")).toBeNull();
  });
});

describe("Local Models Hub Phase 2B-1 integration (FitFilter, InlineQuantSelector, Fluency)", () => {
  it("filters models with Fits my computer, composes orthogonally with Vision only, auto-switches tight defaults, and syncs download targets 1:1", async () => {
    const { actions } = await renderHubPage(buildHubUxView());

    // Switch to Chat & Vision angle tab where All / Vision only sits beside Fits my computer.
    fireEvent.click(document.querySelector('[data-angle-tab="chat_vision"]')!);

    const fitButton = document.querySelector<HTMLButtonElement>(
      "[data-fits-only-filter]",
    )!;
    expect(fitButton).toHaveAttribute("aria-pressed", "false");
    expect(fitButton).toHaveTextContent("Fits my computer (3)");

    // All 4 logical models are visible before enabling Fits my computer.
    expect(
      screen.getByRole("button", { name: "DeepSeek R1 32B" }),
    ).toBeVisible();
    // Single-variant Gemma 3 12B Vision has NO inline quant trigger.
    expect(
      document.querySelector('[data-inline-quant-trigger="gemma3-12b-vl"]'),
    ).toBeNull();
    // Multi-variant Qwen3 14B Omni starts on its tight default Q6_K.
    const omniTriggerBefore = document.querySelector(
      '[data-inline-quant-trigger="qwen3-14b-omni"]',
    )!;
    expect(omniTriggerBefore).toHaveAttribute(
      "data-selected-variant",
      "qwen3-14b-omni:Q6_K",
    );

    // Turn ON "Fits my computer".
    fireEvent.click(fitButton);
    expect(fitButton).toHaveAttribute("aria-pressed", "true");
    // DeepSeek R1 32B (fits_now: false, single variant) is filtered out.
    expect(
      screen.queryByRole("button", { name: "DeepSeek R1 32B" }),
    ).not.toBeInTheDocument();
    // Qwen3 14B Omni stays visible because Q4_K_M fits, AND auto-switches to Q4_K_M!
    const omniTriggerAfterFit = document.querySelector(
      '[data-inline-quant-trigger="qwen3-14b-omni"]',
    )!;
    expect(omniTriggerAfterFit).toHaveAttribute(
      "data-selected-variant",
      "qwen3-14b-omni:Q4_K_M",
    );
    expect(omniTriggerAfterFit).toHaveAttribute(
      "data-auto-switched-fit",
      "true",
    );

    // Combine orthogonally with Vision only: count drops from 3 to 2 (Gemma 3 12B Vision + Qwen3 14B Omni).
    fireEvent.click(document.querySelector("[data-vision-only-filter]")!);
    expect(fitButton).toHaveTextContent("Fits my computer (2)");
    expect(
      screen.queryByRole("button", { name: "Qwen3 Coder 30B" }),
    ).not.toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Gemma 3 12B Vision" }),
    ).toBeVisible();
    expect(
      screen.getByRole("button", { name: "Qwen3 14B Omni" }),
    ).toBeVisible();

    // Open inline quant dropdown via click -> portal listbox renders outside article,
    // and row stays collapsed (stopPropagation).
    const omniArticle = screen
      .getByRole("button", { name: "Qwen3 14B Omni" })
      .closest("article")!;
    expect(
      within(omniArticle).getByRole("button", { name: "Qwen3 14B Omni" }),
    ).toHaveAttribute("aria-expanded", "false");

    fireEvent.click(omniTriggerAfterFit);
    const listbox = document.querySelector<HTMLElement>(
      "[data-inline-quant-listbox]",
    )!;
    expect(listbox).toBeVisible();
    expect(omniArticle.contains(listbox)).toBe(false);
    expect(
      within(omniArticle).getByRole("button", { name: "Qwen3 14B Omni" }),
    ).toHaveAttribute("aria-expanded", "false");

    // Navigate with ArrowDown from Q4_K_M to IQ3_S and select with Enter.
    fireEvent.keyDown(listbox, { key: "ArrowDown" });
    const iq3Option = within(listbox).getByRole("option", {
      name: /IQ3_S/u,
    });
    expect(iq3Option).toHaveFocus();
    fireEvent.keyDown(iq3Option, { key: "Enter" });

    // Listbox closes, focus returns to trigger, and row updates to IQ3_S (6.2 GB + silky estimate).
    expect(document.querySelector("[data-inline-quant-listbox]")).toBeNull();
    expect(omniTriggerAfterFit).toHaveAttribute(
      "data-selected-variant",
      "qwen3-14b-omni:IQ3_S",
    );
    expect(omniTriggerAfterFit).toHaveTextContent("IQ3_S · 6.2 GB");
    expect(omniArticle.querySelector("[data-fluency-badge]")).toHaveAttribute(
      "data-fluency-tier",
      "silky",
    );

    // Expanding the row shows VariantComparisonTable synced with IQ3_S as selected.
    fireEvent.click(
      within(omniArticle).getByRole("button", { name: "Qwen3 14B Omni" }),
    );
    const details = within(omniArticle).getByRole("region");
    const iq3Row = details.querySelector(
      '[data-variant-row="qwen3-14b-omni:IQ3_S"]',
    )!;
    expect(iq3Row).toHaveAttribute("data-variant-selected", "true");

    // Clicking primary Download button dispatches the selected IQ3_S variant (NOT default Q6_K!).
    fireEvent.click(
      within(omniArticle).getByRole("button", {
        name: "Download Qwen3 14B Omni (IQ3_S)",
      }),
    );
    await waitFor(() =>
      expect(actions).toEqual([
        { body: { action: "download" }, modelId: "qwen3-14b-omni:IQ3_S" },
      ]),
    );

    // Bidirectional sync: clicking Select on Q4_K_M inside VariantComparisonTable updates inline trigger.
    fireEvent.click(
      details.querySelector(
        '[data-variant-select-button="qwen3-14b-omni:Q4_K_M"]',
      )!,
    );
    expect(omniTriggerAfterFit).toHaveAttribute(
      "data-selected-variant",
      "qwen3-14b-omni:Q4_K_M",
    );
  });

  it("renders a calm empty state with one-click Clear filters when combined filters match zero models", async () => {
    const base = buildHubUxView();
    const noFittingVision: LocalModelsView = {
      ...base,
      models: base.models.filter(
        (item) => item.model.group_id === "deepseek-r1-32b",
      ),
    };
    await renderHubPage(noFittingVision);

    const fitButton = document.querySelector<HTMLButtonElement>(
      "[data-fits-only-filter]",
    )!;
    expect(fitButton).toHaveTextContent("Fits my computer (0)");

    fireEvent.click(fitButton);
    expect(document.querySelector("[data-hub-filter-empty]")).toBeVisible();
    expect(
      screen.getByText("No models fit this computer right now"),
    ).toBeVisible();

    fireEvent.click(document.querySelector("[data-hub-filter-clear]")!);
    expect(document.querySelector("[data-hub-filter-empty]")).toBeNull();
    expect(fitButton).toHaveAttribute("aria-pressed", "false");
    expect(
      screen.getByRole("button", { name: "DeepSeek R1 32B" }),
    ).toBeVisible();
  });

  it("renders Simple Mode with zero technical jargon across row strip, inline selector trigger, and portal options (zh-CN)", async () => {
    await setLanguage("zh-CN");
    await renderHubPage(buildHubUxView(), { simple: true });

    const fitBar = document.querySelector("[data-fit-filter-bar]")!;
    expect(fitBar.textContent ?? "").not.toMatch(FORBIDDEN_SIMPLE_JARGON_RE);

    // Check every row spec strip and inline trigger in Simple Mode.
    for (const node of document.querySelectorAll(
      "[data-row-spec-strip], [data-inline-quant-trigger], [data-fluency-badge]",
    )) {
      expect(node.textContent ?? "").not.toMatch(FORBIDDEN_SIMPLE_JARGON_RE);
    }

    // Open inline quant selector on Qwen3 Coder 30B and verify zero jargon in listbox.
    const coderTrigger = document.querySelector(
      '[data-inline-quant-trigger="qwen3-coder-30b"]',
    )!;
    fireEvent.click(coderTrigger);
    const listbox = document.querySelector("[data-inline-quant-listbox]")!;
    expect(listbox).toBeVisible();
    expect(listbox.textContent ?? "").not.toMatch(FORBIDDEN_SIMPLE_JARGON_RE);
    expect(listbox).toHaveTextContent(
      zhShard.localModelsHubUx.quantStatusLoaded,
    );
    expect(listbox).toHaveTextContent(zhShard.localModelsHubUx.quantFitFitsNow);
    // At most one Recommended badge is shown inside a multi-variant dropdown.
    const recBadges = Array.from(listbox.querySelectorAll("span")).filter(
      (el) => el.textContent === zhShard.localModelsHubUx.quantBadgeRecommended,
    );
    expect(recBadges.length).toBeLessThanOrEqual(1);

    // Escape closes listbox cleanly.
    fireEvent.keyDown(listbox, { key: "Escape" });
    expect(document.querySelector("[data-inline-quant-listbox]")).toBeNull();
  });

  it("persists Fits my computer filter state across remounts in the same browser session", async () => {
    const view = buildHubUxView();
    await renderHubPage(view);
    const fitButton = document.querySelector<HTMLButtonElement>(
      "[data-fits-only-filter]",
    )!;
    expect(fitButton).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(fitButton);
    expect(fitButton).toHaveAttribute("aria-pressed", "true");
    expect(
      screen.queryByRole("button", { name: "DeepSeek R1 32B" }),
    ).not.toBeInTheDocument();

    cleanup();
    await renderHubPage(view);
    const restoredButton = document.querySelector<HTMLButtonElement>(
      "[data-fits-only-filter]",
    )!;
    expect(restoredButton).toHaveAttribute("aria-pressed", "true");
    expect(
      screen.queryByRole("button", { name: "DeepSeek R1 32B" }),
    ).not.toBeInTheDocument();
  });

  it("stops click propagation on standalone ModelRow inline quant selector without toggling expansion", () => {
    const onToggle = vi.fn();
    const v1 = localModel({
      display_name: "Demo 8B",
      download_bytes: gb(5.2),
      fit: "unified",
      fits_now: true,
      group_id: "demo-8b",
      id: "demo-8b:Q4_K_M",
      memory_bytes: gb(6.0),
      name: "Demo 8B (Q4_K_M)",
      pool: "unified",
      quant: "Q4_K_M",
    });
    const v2 = localModel({
      display_name: "Demo 8B",
      download_bytes: gb(3.8),
      fit: "unified",
      fits_now: true,
      group_id: "demo-8b",
      id: "demo-8b:IQ3_S",
      memory_bytes: gb(4.5),
      name: "Demo 8B (IQ3_S)",
      pool: "unified",
      quant: "IQ3_S",
    });
    const view: LocalModelsView = {
      available: true,
      computer: {
        computer_id: computerId,
        display_name: "Studio Mac",
        status: "online",
      },
      models: [modelView(v1), modelView(v2)],
      observed_at: "2026-12-22T07:00:00Z",
      pools: [memoryPool("unified", 16)],
      viewer_is_owner: true,
    };
    const e1: ModelEntry = { model: v1, status: modelStatus(v1), used_by: [] };
    const e2: ModelEntry = { model: v2, status: modelStatus(v2), used_by: [] };
    const onSelectVariant = vi.fn();

    render(
      <ModelRow
        disabled={false}
        entry={e1}
        expanded={false}
        groupKey="group:demo-8b"
        onCancel={vi.fn()}
        onDownload={vi.fn()}
        onLoad={vi.fn()}
        onRemove={vi.fn()}
        onSelectVariant={onSelectVariant}
        onToggle={onToggle}
        onUnload={vi.fn()}
        variants={[e1, e2]}
        view={view}
      />,
    );

    const trigger = document.querySelector(
      '[data-inline-quant-trigger="demo-8b"]',
    )!;
    fireEvent.click(trigger);
    expect(onToggle).not.toHaveBeenCalled();

    fireEvent.click(
      document.querySelector('[data-quant-option="demo-8b:IQ3_S"]')!,
    );
    expect(onSelectVariant).toHaveBeenCalledWith("demo-8b:IQ3_S");
    expect(onToggle).not.toHaveBeenCalled();
  });
});
