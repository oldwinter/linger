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

import { clearToasts, getToastsSnapshot } from "@/components/ui/toast-store";
import { localComputersQueryOptions } from "@/features/local-computer/local-computer-queries";
import { InterfaceContext } from "@/features/rooms/interface-mode/workspace-context";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { resetLanguageForTest, setLanguage, translate } from "@/i18n/language";
import zhShard from "@/i18n/locales/lingerx/local-models-ux-lingerx.zh-CN.json";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

import { FORBIDDEN_SIMPLE_JARGON_RE } from "../health-checkup/checkup-rules";
import { ModelRow } from "../local-model-row";
import { ModelsPage } from "../local-models-page";
import {
  localModelsQueryKey,
  type LocalModelsView,
} from "../local-models-queries";
import {
  buildModelGroups,
  modelEntries,
  modelFitsCurrentMemory,
} from "../local-models-rules";
import {
  gb,
  gpuPool,
  labView,
  localModel,
  modelView,
} from "../local-models-test-support";
import { activeSourceLabel } from "../model-source-panel";
import { modelSourceQueryKey } from "../model-source-queries";
import {
  MAX_BYOK_DISPLAY_NAME_LENGTH,
  resolveByokDisplayLabel,
  sanitizeByokDisplayName,
} from "./byok-alias-helpers";
import { EngineLogsPanel } from "./engine-logs-panel";
import { classifyModelFluency } from "./fluency-rating";
import { FluencyRatingBadge } from "./fluency-rating-badge";
import {
  evaluateVariantFit,
  InlineQuantSelector,
  resolveQuantTier,
  resolveRecommendedVariantId,
} from "./inline-quant-selector";
import { localModelsUxMessages as ux } from "./local-models-ux.messages";
import {
  clearPersistedFitsOnly,
  filterGroupVariantsForFit,
  isEntryFitsComputer,
  isGroupFitsComputer,
  pruneSelectedVariantsByGroup,
  readPersistedFitsOnly,
  resolveActiveVariantEntry,
  resolveActiveVariantResolution,
  writePersistedFitsOnly,
} from "./model-library-filters";
import {
  type DesktopLocalModelsUxBridge,
  ResetDefaultsActionButton,
} from "./reset-defaults-action";
import {
  containsSimpleModeJargon,
  formatSimpleModelName,
} from "./simple-mode-copy";

async function openInlineQuantOptions(
  select: HTMLElement,
): Promise<HTMLElement[]> {
  if (select.getAttribute("aria-expanded") !== "true") {
    fireEvent.click(select);
  }
  const listbox = await screen.findByRole("listbox");
  return within(listbox).getAllByRole("option");
}

async function chooseInlineQuantOption(
  select: HTMLElement,
  pattern: RegExp,
): Promise<void> {
  const options = await openInlineQuantOptions(select);
  const target = options.find((option) =>
    pattern.test(option.textContent ?? ""),
  );
  if (!target) {
    throw new Error(
      `Inline quant option matching ${pattern} not found in: ${options.map((o) => o.textContent).join(" | ")}`,
    );
  }
  fireEvent.click(target);
}

const tenantId = "tenant-northstar";
const viewPath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/local-models";
const modelSourcePath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/model-source";
const actionPath =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/local-models/{modelId}/actions";

function setDesktopLocalModelsUx(
  bridge: DesktopLocalModelsUxBridge | undefined,
  computerId?: string,
) {
  const win = window as unknown as {
    lingerDesktop?: {
      computer?: {
        getStatus: () => Promise<{
          activeOperations: number;
          bridge: string;
          computerId?: string;
          runtime: string;
        }>;
        onStatus: () => () => void;
      };
      localModelsUx?: DesktopLocalModelsUxBridge;
    };
  };
  if (!bridge) {
    delete win.lingerDesktop;
    return;
  }
  win.lingerDesktop = {
    ...(computerId
      ? {
          computer: {
            getStatus: async () => ({
              activeOperations: 0,
              bridge: "connected",
              computerId,
              runtime: "ready",
            }),
            onStatus: () => () => {},
          },
        }
      : {}),
    localModelsUx: bridge,
  };
}

async function renderModelsPage({
  source,
  view,
  onAction,
  onSourceSwitch,
}: {
  source?: Record<string, unknown>;
  view: LocalModelsView;
  onAction?: (body: unknown) => void;
  onSourceSwitch?: (body: unknown) => void;
}) {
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
  runtime.server
    .on("GET", modelSourcePath, ({ params }) =>
      Response.json({
        computer_id: params.computerId,
        online: true,
        viewer_is_owner: true,
        ...(source ? { status: source } : {}),
      }),
    )
    .on("POST", modelSourcePath, ({ body, params }) => {
      onSourceSwitch?.(body);
      const req = body as {
        byok?: {
          base_url?: string;
          display_name?: string;
          endpoint?: string;
          model_id?: string;
          path?: string;
          protocol?: string;
        };
        mode?: string;
        runtime?: string;
      };
      return Response.json({
        computer_id: params.computerId,
        online: true,
        status: {
          byok: req.byok
            ? {
                base_url: req.byok.base_url,
                configured: true,
                ...(req.byok.display_name
                  ? { display_name: req.byok.display_name }
                  : {}),
                endpoint: req.byok.endpoint,
                key_saved: true,
                model_id: req.byok.model_id,
                path: req.byok.path,
                protocol: req.byok.protocol,
              }
            : { configured: false, key_saved: false },
          byok_display_name_supported:
            source?.byok_display_name_supported === true,
          mode: req.mode ?? "byok",
          runtime: req.runtime ?? "pi",
          runtime_model: req.byok?.model_id ?? "",
        },
        viewer_is_owner: true,
      });
    })
    .on("GET", viewPath, ({ params }) =>
      params.computerId === view.computer.computer_id
        ? view
        : teamHubErrorResponse(404, "LOCAL_COMPUTER_NOT_FOUND"),
    )
    .on("POST", viewPath, ({ params }) =>
      Response.json(
        { action: "refresh", computer_id: params.computerId },
        { status: 202 },
      ),
    )
    .on("POST", actionPath, ({ body, params }) => {
      onAction?.({
        ...(typeof body === "object" && body !== null ? body : {}),
        model_id: params.modelId,
      });
      return Response.json(
        {
          action: (body as { action?: string })?.action ?? "download",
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
    { initialEntries: [`/t/${tenantId}/settings/models`] },
  );

  render(
    <QueryClientProvider client={queryClient}>
      <TeamHubRuntimeProvider runtime={runtime}>
        <RouterProvider router={router} />
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );

  return { queryClient, runtime };
}

describe("Phase 2B-1 LocModel UX enhancements", () => {
  afterEach(() => {
    setDesktopLocalModelsUx(undefined);
    clearPersistedFitsOnly();
    clearToasts();
    resetLanguageForTest();
    vi.restoreAllMocks();
  });

  describe("Fluency rating & measured speed highlight (P2-2 + Simple Mode)", () => {
    it("highlights measured tok/s, keeps static estimates subtle, returns null when speed is missing, and distinguishes disk shortage from too_large", () => {
      const view = labView({
        models: [
          modelView(
            localModel({
              estimated_tokens_per_second: 52,
              id: "qwen3-measured:Q4_K_M",
              name: "Qwen3 Measured",
              state: "loaded",
              tokens_per_second: 86.4,
            }),
          ),
          modelView(
            localModel({
              estimated_tokens_per_second: 61.5,
              fits_now: true,
              id: "qwen3-unmeasured:Q4_K_M",
              name: "Qwen3 Unmeasured",
              state: "absent",
            }),
          ),
          modelView(
            localModel({
              estimated_tokens_per_second: 24.5,
              fits_now: true,
              id: "qwen3-smooth-tier:Q4_K_M",
              name: "Qwen3 Smooth Tier",
              state: "absent",
            }),
          ),
          modelView(
            localModel({
              estimated_tokens_per_second: 11.2,
              fit: "gpu",
              fits_now: true,
              id: "qwen3-moderate-tier:Q4_K_M",
              name: "Qwen3 Moderate Tier",
              state: "absent",
            }),
          ),
          modelView(
            localModel({
              estimated_tokens_per_second: 11.2,
              fit: "system",
              fits_now: true,
              id: "llama-70b:Q4_K_M",
              name: "Llama 70B",
              pool: "system",
              state: "absent",
            }),
          ),
          modelView(
            localModel({
              fit: "gpu",
              fits_now: true,
              id: "no-speed-data:Q4_K_M",
              name: "No Speed Data",
              state: "absent",
            }),
          ),
          modelView(
            localModel({
              availability: {
                downloadable: false,
                reason: { code: "DISK_INSUFFICIENT" },
              },
              estimated_tokens_per_second: 42,
              fit: "gpu",
              fits_now: true,
              id: "disk-blocked-with-est:Q4_K_M",
              name: "Disk Blocked With Estimate",
              state: "absent",
            }),
          ),
          modelView(
            localModel({
              availability: {
                downloadable: false,
                reason: { code: "DISK_INSUFFICIENT" },
              },
              fit: "gpu",
              fits_now: true,
              id: "disk-blocked-no-est:Q4_K_M",
              name: "Disk Blocked No Estimate",
              state: "absent",
            }),
          ),
          modelView(
            localModel({
              availability: {
                downloadable: false,
                reason: { code: "MEMORY_INSUFFICIENT" },
              },
              fit: "none",
              fits_now: false,
              id: "mem-too-large:Q4_K_M",
              name: "Memory Too Large",
              state: "absent",
            }),
          ),
        ],
      });
      const entries = modelEntries(view);
      const byId = (id: string) =>
        entries.find((entry) => entry.model.id === id)!;

      const measured = classifyModelFluency(
        byId("qwen3-measured:Q4_K_M"),
        view,
      );
      expect(measured).toMatchObject({
        bars: 4,
        kind: "measured",
        tier: "silky",
      });

      const unmeasured = classifyModelFluency(
        byId("qwen3-unmeasured:Q4_K_M"),
        view,
      );
      expect(unmeasured).toMatchObject({
        bars: 4,
        kind: "estimated",
        tier: "silky",
      });

      const smoothTier = classifyModelFluency(
        byId("qwen3-smooth-tier:Q4_K_M"),
        view,
      );
      expect(smoothTier).toMatchObject({
        bars: 3,
        kind: "estimated",
        tier: "smooth",
      });

      const moderateTier = classifyModelFluency(
        byId("qwen3-moderate-tier:Q4_K_M"),
        view,
      );
      expect(moderateTier).toMatchObject({
        bars: 2,
        kind: "estimated",
        tier: "moderate",
      });

      const strained = classifyModelFluency(byId("llama-70b:Q4_K_M"), view);
      expect(strained).toMatchObject({
        bars: 1,
        kind: "estimated",
        tier: "strained",
      });

      // P2-2: No measured and no estimated speed -> null (never fabricate fluency!).
      expect(
        classifyModelFluency(byId("no-speed-data:Q4_K_M"), view),
      ).toBeNull();

      // P2-2: Disk shortage is NOT mislabeled as memory "too_large".
      const diskWithEst = classifyModelFluency(
        byId("disk-blocked-with-est:Q4_K_M"),
        view,
      );
      expect(diskWithEst?.tier).not.toBe("too_large");
      expect(diskWithEst).toMatchObject({ kind: "estimated", tier: "silky" });
      expect(
        classifyModelFluency(byId("disk-blocked-no-est:Q4_K_M"), view),
      ).toBeNull();

      // Genuine memory shortfall still classifies as "too_large".
      expect(
        classifyModelFluency(byId("mem-too-large:Q4_K_M"), view),
      ).toMatchObject({
        bars: 0,
        kind: "unfit",
        tier: "too_large",
      });

      const { container, rerender } = render(
        <FluencyRatingBadge
          entry={byId("qwen3-measured:Q4_K_M")}
          view={view}
        />,
      );
      expect(screen.getByText(/Measured 86\.4 tok\/s/u)).toBeVisible();
      expect(screen.getByText("Silky")).toBeVisible();

      rerender(
        <FluencyRatingBadge
          entry={byId("qwen3-unmeasured:Q4_K_M")}
          view={view}
        />,
      );
      const badge = document.querySelector("[data-fluency-rating]")!;
      expect(badge).toHaveTextContent("Silky");
      expect(badge).not.toHaveTextContent(/61\.5 tok\/s/u);
      expect(screen.getByRole("tooltip")).toHaveTextContent(
        /Static reference ~61\.5 tok\/s/u,
      );

      // Missing speed renders nothing.
      rerender(
        <FluencyRatingBadge entry={byId("no-speed-data:Q4_K_M")} view={view} />,
      );
      expect(container.querySelector("[data-fluency-rating]")).toBeNull();
    });

    it("enforces zero technical jargon in Simple Mode for FluencyRatingBadge, InlineQuantSelector, and zh-CN copy", async () => {
      const view = labView({
        models: [
          modelView(
            localModel({
              bits_per_weight: 4.5,
              download_bytes: gb(8.5),
              fit: "unified",
              fits_now: true,
              group_id: "qwen3-14b",
              id: "qwen3-14b:Q4_K_M",
              name: "Qwen3 14B",
              quant: "Q4_K_M",
              quant_fidelity: "balanced",
              recommended: true,
              state: "loaded",
              tokens_per_second: 74.2,
            }),
          ),
          modelView(
            localModel({
              bits_per_weight: 3.3,
              download_bytes: gb(6.2),
              estimated_tokens_per_second: 52.0,
              fit: "unified",
              fits_now: true,
              group_id: "qwen3-14b",
              id: "qwen3-14b:IQ3_S",
              name: "Qwen3 14B",
              quant: "IQ3_S",
              quant_fidelity: "compact",
              state: "absent",
            }),
          ),
        ],
      });
      const entries = modelEntries(view);

      expect(resolveQuantTier({ quant: "Q8_0" })).toBe("near_lossless");
      expect(resolveQuantTier({ bits_per_weight: 2.4, quant: "custom" })).toBe(
        "ultra_light",
      );

      const { container } = render(
        <InterfaceContext value={{ simple: true } as never}>
          <div>
            <FluencyRatingBadge entry={entries[0]!} view={view} />
            <FluencyRatingBadge entry={entries[1]!} view={view} />
            <InlineQuantSelector
              modelName="Qwen3 14B"
              onSelectVariant={() => {}}
              selectedId={entries[0]!.model.id}
              variants={entries}
              view={view}
            />
          </div>
        </InterfaceContext>,
      );

      expect(container.textContent ?? "").not.toMatch(
        FORBIDDEN_SIMPLE_JARGON_RE,
      );
      const select = screen.getByLabelText("Choose version for Qwen3 14B");
      expect(select.textContent ?? "").toContain("Balanced");
      // Round 7 (#1992 parity): the trigger label stays short; fit details
      // live only inside the popup options asserted below.
      expect(select.textContent ?? "").not.toContain("Fits");
      const simpleOptions = await openInlineQuantOptions(select);
      const simpleOptionsText = simpleOptions
        .map((option) => option.textContent ?? "")
        .join(" | ");
      expect(simpleOptionsText).toContain("Balanced");
      expect(simpleOptionsText).toContain("Light");
      expect(simpleOptionsText).toContain("Fits");
      expect(simpleOptionsText).not.toMatch(FORBIDDEN_SIMPLE_JARGON_RE);
      // Close popup before rendering next Select.
      fireEvent.click(select);

      // Expert mode multi-engine options surface engine disambiguator + fit status.
      const multiEngineView = labView({
        models: [
          modelView(
            localModel({
              download_bytes: gb(8.5),
              engine: "omlx",
              fit: "unified",
              fits_now: true,
              group_id: "dual-eng",
              id: "dual-eng:4bit",
              name: "Dual Eng",
              quant: "4-bit",
              state: "absent",
            }),
          ),
          modelView(
            localModel({
              download_bytes: gb(9.2),
              engine: "llama.cpp",
              fit: "unified",
              fits_now: false,
              group_id: "dual-eng",
              id: "dual-eng:Q4_K_M",
              name: "Dual Eng",
              quant: "Q4_K_M",
              state: "absent",
            }),
          ),
        ],
      });
      const dualEntries = modelEntries(multiEngineView);
      render(
        <InlineQuantSelector
          modelName="Dual Eng"
          onSelectVariant={() => {}}
          selectedId={dualEntries[0]!.model.id}
          variants={dualEntries}
          view={multiEngineView}
        />,
      );
      const expertSelect = screen.getByLabelText(
        "Select quantization variant for Dual Eng",
      );
      const expertOptions = await openInlineQuantOptions(expertSelect);
      const expertText = expertOptions
        .map((option) => option.textContent ?? "")
        .join(" | ");
      expect(expertText).toContain("oMLX");
      expect(expertText).toContain("Fits");
      expect(expertText).toContain("Tight");
      fireEvent.click(expertSelect);

      // Verify Simple Mode messages in both en and zh-CN against FORBIDDEN_SIMPLE_JARGON_RE.
      const simpleKeys = [
        "filterFitsEmptyBody",
        "filterFitsEmptyTitle",
        "filterFitsVisionEmptyBody",
        "filterFitsVisionEmptyTitle",
        "fitAutoMatchedBadge",
        "fitAutoMatchedHint",
        "fluencyEstimatedHintSimple",
        "fluencyMeasuredHintSimple",
        "fluencyMeasuredSimple",
        "fluencyTierModerate",
        "fluencyTierSilky",
        "fluencyTierSmooth",
        "fluencyTierStrained",
        "fluencyTierTooLarge",
        "fluencyTierUsable",
        "inlineQuantAriaSimple",
        "inlineQuantFitExceeds",
        "inlineQuantFitFitsNow",
        "inlineQuantFitTight",
        "inlineQuantStatusDownloading",
        "inlineQuantStatusFailed",
        "inlineQuantStatusLoading",
        "makeRoomVariantNoLongerFitsNotice",
        "makeRoomVariantNoLongerFitsToast",
        "quantTierBalanced",
        "quantTierHighQuality",
        "quantTierLight",
        "quantTierNearLossless",
        "quantTierUltraLight",
        "simpleDegradationMemoryAdjusted",
        "simpleIssueLoadFailed",
        "simpleIssueUnavailable",
        "simpleMemoryAdjustedBadge",
        "simpleQualityHeading",
        "simpleVariantsColSpeed",
        "simpleVariantsHeading",
        "variantSelectAction",
      ] as const;
      for (const key of simpleKeys) {
        expect(ux[key].source).not.toMatch(FORBIDDEN_SIMPLE_JARGON_RE);
        expect(zhShard.localModelsUx[key]).not.toMatch(
          FORBIDDEN_SIMPLE_JARGON_RE,
        );
      }

      await setLanguage("zh-CN");
      const zhSimple = render(
        <InterfaceContext value={{ simple: true } as never}>
          <FluencyRatingBadge entry={entries[0]!} view={view} />
        </InterfaceContext>,
      );
      expect(zhSimple.container.textContent ?? "").not.toMatch(
        FORBIDDEN_SIMPLE_JARGON_RE,
      );
    });
  });

  describe("Fits my computer filter & inline quantization selector (P1-6)", () => {
    it("blocks unfit Q8 variants under fits_now filter, auto-prunes stale selections, and computes accurate Vision x Fits counts", async () => {
      const actions: unknown[] = [];
      const view = labView({
        models: [
          // Multi-variant text model: Q4_K_M and IQ3_S fit; Q8_0 does NOT fit!
          modelView(
            localModel({
              download_bytes: gb(8.5),
              fit: "gpu",
              fits_now: true,
              group_id: "qwen3-14b",
              id: "qwen3-14b:Q4_K_M",
              memory_bytes: gb(10.2),
              name: "Qwen3 14B",
              pool: "gpu:1",
              quant: "Q4_K_M",
              recommended: true,
              state: "absent",
              vision: false,
            }),
          ),
          modelView(
            localModel({
              download_bytes: gb(6.2),
              fit: "gpu",
              fits_now: true,
              group_id: "qwen3-14b",
              id: "qwen3-14b:IQ3_S",
              memory_bytes: gb(7.5),
              name: "Qwen3 14B",
              pool: "gpu:1",
              quant: "IQ3_S",
              state: "absent",
              vision: false,
            }),
          ),
          modelView(
            localModel({
              download_bytes: gb(15.2),
              fit: "gpu",
              fits_now: false,
              group_id: "qwen3-14b",
              id: "qwen3-14b:Q8_0",
              memory_bytes: gb(17.5),
              name: "Qwen3 14B",
              pool: "gpu:1",
              quant: "Q8_0",
              state: "absent",
              vision: false,
            }),
          ),
          // Vision model that does NOT fit
          modelView(
            localModel({
              capabilities: ["vision"],
              download_bytes: gb(48),
              fit: "gpu",
              fits_now: false,
              id: "huge-vision:Q4_K_M",
              memory_bytes: gb(54),
              name: "Huge Vision 72B",
              pool: "gpu:1",
              quant: "Q4_K_M",
              state: "absent",
              vision: true,
            }),
          ),
        ],
      });

      const sections = buildModelGroups(modelEntries(view));
      const multiGroup = sections.market.find(
        (g) => g.key === "group:qwen3-14b",
      )!;
      expect(isGroupFitsComputer(multiGroup, view)).toBe(true);
      // With fitsOnly=false, Q8_0 is selectable; with fitsOnly=true, Q8_0 is excluded!
      expect(filterGroupVariantsForFit(multiGroup, true, view)).toHaveLength(2);
      expect(
        resolveActiveVariantEntry(multiGroup, "qwen3-14b:Q8_0", false, view)
          .model.id,
      ).toBe("qwen3-14b:Q8_0");
      expect(
        resolveActiveVariantEntry(multiGroup, "qwen3-14b:Q8_0", true, view)
          .model.id,
      ).toBe("qwen3-14b:Q4_K_M");
      expect(
        pruneSelectedVariantsByGroup(
          {
            "group:qwen3-14b": "qwen3-14b:Q8_0",
            "group:deleted": "deleted:Q4_K_M",
          },
          [multiGroup],
          true,
          view,
        ),
      ).toEqual({});

      await renderModelsPage({
        onAction: (body) => actions.push(body),
        source: {
          byok: { configured: false, key_saved: false },
          mode: "local",
          runtime: "pi",
          runtime_model: "",
        },
        view,
      });

      // Multi-variant group shows inline quantization selector; single-variant does not.
      const select = await screen.findByLabelText(
        "Select quantization variant for Qwen3 14B",
      );
      expect(select).toHaveAttribute("value", "qwen3-14b:Q4_K_M");
      expect(
        screen.queryByLabelText(
          "Select quantization variant for Huge Vision 72B",
        ),
      ).toBeNull();

      // User selects unfit Q8_0 BEFORE enabling Fits my computer.
      await chooseInlineQuantOption(select, /Q8_0/u);
      expect(select).toHaveAttribute("value", "qwen3-14b:Q8_0");

      // Turn ON Fits my computer: Q8_0 is immediately pruned from options and active selection falls back to fitting Q4_K_M!
      const fitsChip = screen.getByRole("button", {
        name: /Fits my computer \(1\)/u,
      });
      fireEvent.click(fitsChip);
      expect(fitsChip).toHaveAttribute("aria-pressed", "true");
      expect(screen.queryByText("Huge Vision 72B")).toBeNull();
      expect(select).toHaveAttribute("value", "qwen3-14b:Q4_K_M");
      const optionTexts = (await openInlineQuantOptions(select)).map(
        (option) => option.textContent ?? "",
      );
      expect(optionTexts).toHaveLength(2);
      expect(optionTexts.join(" | ")).toContain("Q4_K_M");
      expect(optionTexts.join(" | ")).toContain("IQ3_S");
      expect(optionTexts.join(" | ")).not.toContain("Q8_0");

      // Switch to fitting IQ3_S and download -> must dispatch IQ3_S, never Q8_0.
      await chooseInlineQuantOption(select, /IQ3_S/u);
      const row = select.closest("article")!;
      fireEvent.click(within(row).getByRole("button", { name: /Download/u }));

      await waitFor(() => {
        expect(actions).toContainEqual(
          expect.objectContaining({
            action: "download",
            model_id: "qwen3-14b:IQ3_S",
          }),
        );
      });

      // Switch to Chat & Vision angle tab and enable Vision only:
      // intersection of Vision (Huge Vision 72B, unfit) x Fits (Qwen3 14B, non-vision) = 0!
      fireEvent.click(
        document.querySelector('[data-angle-tab="chat_vision"]')!,
      );
      const visionBtn = document.querySelector("[data-vision-only-filter]")!;
      expect(visionBtn).toHaveTextContent(/0/u);
      fireEvent.click(visionBtn);

      const scopedFitsChip = document.querySelector(
        "[data-fits-computer-filter]",
      )!;
      expect(scopedFitsChip).toHaveTextContent("Fits my computer (0)");
      expect(
        screen.getByText("No vision models currently fit available memory"),
      ).toBeVisible();
    });

    it("hides quick filter bar honestly when the model catalog is empty", async () => {
      await renderModelsPage({
        source: {
          byok: { configured: false, key_saved: false },
          mode: "local",
          runtime: "pi",
          runtime_model: "",
        },
        view: labView({ models: [] }),
      });

      await waitFor(() => {
        expect(screen.getByText(/No local models/i)).toBeVisible();
      });
      expect(
        document.querySelector("[data-local-models-quick-filter]"),
      ).toBeNull();
    });
  });

  describe("Engine logs panel: scroll threshold, source-switch copy cancel, reset defaults (P0-1, P1-1, P2-1)", () => {
    it("reveals clipped output once per open and returns focus within Settings", async () => {
      const getEngineLogs: DesktopLocalModelsUxBridge["getEngineLogs"] =
        async ({ source = "omlx" } = {}) => ({
          available: true,
          redacted: true,
          lines: [`sample ${source} line`],
          source,
          sources: [
            { available: true, id: "omlx", label: "oMLX" },
            { available: true, id: "llama-server", label: "llama-server" },
          ],
          truncated: false,
          updatedAt: "2026-12-24T00:00:00Z",
        });
      setDesktopLocalModelsUx({ getEngineLogs }, "computer-lab");
      await renderModelsPage({
        source: { mode: "local", runtime: "pi" },
        view: labView(),
      });
      const trigger = await screen.findByRole("button", {
        name: "Engine logs",
      });
      const viewport = trigger.closest("main")!.parentElement!;
      viewport.dataset.testid = "settings-content-viewport";
      let top = 580;
      vi.spyOn(
        HTMLElement.prototype,
        "getBoundingClientRect",
      ).mockImplementation(function (this: HTMLElement) {
        const offset = viewport.scrollTop;
        if (this === viewport) return new DOMRect(0, 44, 800, 600);
        if (this === trigger) return new DOMRect(0, 70 - offset, 80, 28);
        if (this.hasAttribute("data-engine-logs-panel"))
          return new DOMRect(0, top - offset, 800, 492);
        if (this.hasAttribute("data-engine-logs-scroller"))
          return new DOMRect(0, top + 125 - offset, 800, 320);
        return new DOMRect();
      });

      trigger.focus();
      fireEvent.click(trigger);
      const close = await screen.findByRole("button", { name: "Close" });
      const log = await screen.findByRole("log");
      expect(log.getBoundingClientRect().bottom).toBeLessThanOrEqual(644);
      expect(close).toHaveFocus();
      viewport.scrollTop = 20;
      fireEvent.click(screen.getByRole("tab", { name: "llama-server" }));
      expect(await screen.findByText("sample llama-server line")).toBeVisible();
      expect(viewport.scrollTop).toBe(20);
      viewport.scrollTop = 450;
      fireEvent.click(close);
      expect(trigger).toHaveFocus();
      expect(viewport.scrollTop).toBe(0);
      expect(trigger.getBoundingClientRect().top).toBeGreaterThanOrEqual(44);

      top = 390;
      viewport.scrollTop = 0;
      fireEvent.click(trigger);
      expect(viewport.scrollTop).toBe(0);
      fireEvent.click(trigger);
      top = 800;
      fireEvent.click(trigger);
      expect(viewport.scrollTop).toBeGreaterThan(500);
    });

    it("unlocks auto-scroll on a 1-line upward scroll, cancels stale copy promises across source switches, and handles reset defaults", async () => {
      const pendingCopyResolvers: (() => void)[] = [];
      const writeText = vi.fn().mockImplementation(
        () =>
          new Promise<void>((resolve) => {
            pendingCopyResolvers.push(resolve);
          }),
      );
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: { writeText },
      });

      const getEngineLogs = vi
        .fn()
        .mockImplementation(
          async (req?: {
            source?: "omlx" | "llama-server" | "polystrata" | "local-daemon";
          }) => ({
            available: true,
            lines:
              req?.source === "llama-server"
                ? ["llama line 1", "llama line 2"]
                : Array.from(
                    { length: 40 },
                    (_, idx) => `omlx info line ${idx + 1} [REDACTED]`,
                  ),
            redacted: true as const,
            source: req?.source ?? "omlx",
            sources: [
              { available: true, id: "omlx" as const, label: "oMLX" },
              {
                available: true,
                id: "llama-server" as const,
                label: "llama-server",
              },
              {
                available: false,
                id: "polystrata" as const,
                label: "PolyStrata",
              },
              {
                available: true,
                id: "local-daemon" as const,
                label: "Local Daemon",
              },
            ],
            truncated: false,
            updatedAt: "2026-12-22T00:00:00Z",
          }),
        );
      const resetDefaults = vi.fn().mockResolvedValue({
        data: {
          noop: false,
          restartedOmlx: true,
          restoredKeys: ["kv_quant", "max_concurrency"],
          summary: "Restored 2 keys",
        },
        ok: true,
      });
      setDesktopLocalModelsUx({ getEngineLogs, resetDefaults }, "computer-lab");

      const runtime = createTestTeamHubRuntime();
      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });

      render(
        <QueryClientProvider client={queryClient}>
          <EngineLogsPanel
            client={runtime.client}
            computerId="computer-lab"
            failedModelId="qwen3-14b:Q4_K_M"
            isLocalDesktop
            onClose={() => {}}
            open
            tenantId={tenantId}
          />
        </QueryClientProvider>,
      );

      expect(await screen.findByText(/omlx info line 40/u)).toBeVisible();

      // P2-1: Scrolling up just 1 line (~12px < old 24px threshold) must immediately unlock auto-follow!
      const scroller = document.querySelector(
        "[data-engine-logs-scroller]",
      ) as HTMLDivElement;
      expect(scroller).toHaveAttribute("data-auto-follow", "true");
      Object.defineProperty(scroller, "scrollHeight", {
        configurable: true,
        value: 1200,
      });
      Object.defineProperty(scroller, "clientHeight", {
        configurable: true,
        value: 300,
      });
      Object.defineProperty(scroller, "scrollTop", {
        configurable: true,
        value: 888, // distanceFromBottom = 1200 - 888 - 300 = 12px
        writable: true,
      });
      fireEvent.scroll(scroller);

      expect(scroller).toHaveAttribute("data-auto-follow", "false");
      const jumpBtn = screen.getByRole("button", { name: "Jump to bottom" });
      expect(jumpBtn).toBeVisible();

      // Clicking Jump to bottom re-locks auto-follow.
      fireEvent.click(jumpBtn);
      expect(scroller).toHaveAttribute("data-auto-follow", "true");
      expect(
        screen.queryByRole("button", { name: "Jump to bottom" }),
      ).toBeNull();

      // P2-1: Start copying oMLX logs, then switch to llama-server before clipboard promise resolves.
      fireEvent.click(screen.getByRole("button", { name: "Copy logs" }));
      expect(writeText).toHaveBeenCalledTimes(1);

      fireEvent.click(screen.getByRole("tab", { name: "llama-server" }));
      expect(await screen.findByText(/llama line 2/u)).toBeVisible();

      // Resolve the stale oMLX copy promise -> must NOT flip llama-server button to "Copied" or fire stale toast.
      for (const resolveCopy of pendingCopyResolvers) resolveCopy();
      await Promise.resolve();
      await Promise.resolve();
      expect(screen.getByRole("button", { name: "Copy logs" })).toBeVisible();
      expect(screen.queryByRole("button", { name: "Copied" })).toBeNull();
      expect(getToastsSnapshot()).toHaveLength(0);

      // Reset defaults & restart invokes Desktop IPC bridge with failedModelId.
      fireEvent.click(
        screen.getByRole("button", { name: "Reset defaults & restart" }),
      );
      await waitFor(() => {
        expect(resetDefaults).toHaveBeenCalledWith({
          modelId: "qwen3-14b:Q4_K_M",
        });
      });
    });

    it("never rolls back TeamHub health snapshots in browser mode when Desktop bridge is absent (P0-1)", async () => {
      const runtime = createTestTeamHubRuntime();
      let anyRequestMade = false;
      runtime.server.on("POST", viewPath, ({ params }) => {
        anyRequestMade = true;
        return Response.json(
          { action: "refresh", computer_id: params.computerId },
          { status: 202 },
        );
      });
      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      const onRetryModel = vi.fn();
      const onResetComplete = vi.fn();

      render(
        <QueryClientProvider client={queryClient}>
          <ResetDefaultsActionButton
            client={runtime.client}
            computerId="computer-lab"
            isLocalDesktop={false}
            onResetComplete={onResetComplete}
            onRetryModel={onRetryModel}
            tenantId={tenantId}
          />
        </QueryClientProvider>,
      );

      fireEvent.click(
        screen.getByRole("button", { name: "Reset defaults & restart" }),
      );
      await waitFor(() => {
        expect(getToastsSnapshot()).toContainEqual(
          expect.objectContaining({
            message: ux.resetDefaultsDesktopOnlyToast.source,
            tone: "neutral",
          }),
        );
      });
      expect(anyRequestMade).toBe(false);
      expect(onRetryModel).not.toHaveBeenCalled();
      expect(onResetComplete).not.toHaveBeenCalled();
    });

    it("surfaces a neutral noop notice when parameters are already at factory defaults (P1-1)", async () => {
      const resetDefaults = vi.fn().mockResolvedValue({
        data: {
          noop: true,
          restartedOmlx: false,
          restoredKeys: [],
          summary: "Already at factory defaults",
        },
        ok: true,
      });
      setDesktopLocalModelsUx({ resetDefaults }, "computer-lab");
      const runtime = createTestTeamHubRuntime();
      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      const onResetComplete = vi.fn();

      render(
        <QueryClientProvider client={queryClient}>
          <ResetDefaultsActionButton
            client={runtime.client}
            computerId="computer-lab"
            isLocalDesktop
            onResetComplete={onResetComplete}
            tenantId={tenantId}
          />
        </QueryClientProvider>,
      );

      fireEvent.click(
        screen.getByRole("button", { name: "Reset defaults & restart" }),
      );
      await waitFor(() => {
        expect(getToastsSnapshot()).toContainEqual(
          expect.objectContaining({
            message: ux.resetDefaultsNoopToast.source,
            tone: "neutral",
          }),
        );
      });
      expect(onResetComplete).not.toHaveBeenCalled();
    });

    it("distinguishes hot-restored defaults from full engine restart in success toast (P2-1)", async () => {
      const resetDefaults = vi.fn().mockResolvedValue({
        data: {
          noop: false,
          restartedOmlx: false,
          restoredKeys: ["daemon.idle_unload_ttl_sec"],
          summary: "Restored 1 override without restart",
        },
        ok: true,
      });
      setDesktopLocalModelsUx({ resetDefaults }, "computer-lab");
      const runtime = createTestTeamHubRuntime();
      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });

      render(
        <QueryClientProvider client={queryClient}>
          <ResetDefaultsActionButton
            client={runtime.client}
            computerId="computer-lab"
            isLocalDesktop
            tenantId={tenantId}
          />
        </QueryClientProvider>,
      );

      fireEvent.click(
        screen.getByRole("button", { name: "Reset defaults & restart" }),
      );
      await waitFor(() => {
        expect(getToastsSnapshot()).toContainEqual(
          expect.objectContaining({
            message:
              "Restored 1 default parameters (no engine restart needed).",
            tone: "success",
          }),
        );
      });
    });

    it("does not fall back to document.execCommand with old source logs when clipboard rejects after switching sources (P2-2)", async () => {
      const rejectors: ((err: Error) => void)[] = [];
      const writeText = vi.fn().mockImplementation(
        () =>
          new Promise<void>((_resolve, reject) => {
            rejectors.push(reject);
          }),
      );
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: { writeText },
      });
      const execCommandSpy = vi.fn().mockReturnValue(true);
      Object.defineProperty(document, "execCommand", {
        configurable: true,
        value: execCommandSpy,
      });

      const getEngineLogs = vi
        .fn()
        .mockImplementation(
          async (req?: {
            source?: "omlx" | "llama-server" | "polystrata" | "local-daemon";
          }) => ({
            available: true,
            lines:
              req?.source === "llama-server"
                ? ["llama line 1"]
                : ["omlx secret-free line 1"],
            redacted: true as const,
            source: req?.source ?? "omlx",
            sources: [
              { available: true, id: "omlx" as const, label: "oMLX" },
              {
                available: true,
                id: "llama-server" as const,
                label: "llama-server",
              },
            ],
            truncated: false,
            updatedAt: "2026-12-22T00:00:00Z",
          }),
        );
      setDesktopLocalModelsUx({ getEngineLogs }, "computer-lab");

      const runtime = createTestTeamHubRuntime();
      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      render(
        <QueryClientProvider client={queryClient}>
          <EngineLogsPanel
            client={runtime.client}
            computerId="computer-lab"
            isLocalDesktop
            onClose={() => {}}
            open
            tenantId={tenantId}
          />
        </QueryClientProvider>,
      );

      expect(await screen.findByText(/omlx secret-free line 1/u)).toBeVisible();
      fireEvent.click(screen.getByRole("button", { name: "Copy logs" }));
      fireEvent.click(screen.getByRole("tab", { name: "llama-server" }));
      expect(await screen.findByText(/llama line 1/u)).toBeVisible();

      for (const rejectCopy of rejectors) {
        rejectCopy(new Error("clipboard denied"));
      }
      await Promise.resolve();
      await Promise.resolve();
      expect(execCommandSpy).not.toHaveBeenCalled();
      expect(getToastsSnapshot()).toHaveLength(0);
    });

    it("invalidates in-flight copy fallback when activeSource shifts automatically via fallback (P2-1)", async () => {
      const rejectors: ((err: Error) => void)[] = [];
      const writeText = vi.fn().mockImplementation(
        () =>
          new Promise<void>((_resolve, reject) => {
            rejectors.push(reject);
          }),
      );
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: { writeText },
      });
      const execCommandSpy = vi.fn().mockReturnValue(true);
      Object.defineProperty(document, "execCommand", {
        configurable: true,
        value: execCommandSpy,
      });

      let pollCount = 0;
      const getEngineLogs = vi.fn().mockImplementation(async () => {
        pollCount += 1;
        if (pollCount === 1) {
          return {
            available: true,
            lines: ["omlx auto line 1"],
            redacted: true as const,
            source: "omlx" as const,
            sources: [
              { available: true, id: "omlx" as const, label: "oMLX" },
              {
                available: true,
                id: "local-daemon" as const,
                label: "Local Daemon",
              },
            ],
            truncated: false,
            updatedAt: "2026-12-22T00:00:00Z",
          };
        }
        return {
          available: true,
          lines: ["daemon fallback line 1"],
          redacted: true as const,
          source: "local-daemon" as const,
          sources: [
            { available: false, id: "omlx" as const, label: "oMLX" },
            {
              available: true,
              id: "local-daemon" as const,
              label: "Local Daemon",
            },
          ],
          truncated: false,
          updatedAt: "2026-12-22T00:00:05Z",
        };
      });
      setDesktopLocalModelsUx({ getEngineLogs }, "computer-lab");

      const runtime = createTestTeamHubRuntime();
      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      render(
        <QueryClientProvider client={queryClient}>
          <EngineLogsPanel
            client={runtime.client}
            computerId="computer-lab"
            isLocalDesktop
            onClose={() => {}}
            open
            tenantId={tenantId}
          />
        </QueryClientProvider>,
      );

      expect(await screen.findByText(/omlx auto line 1/u)).toBeVisible();
      // Start copy while activeSource === "omlx" (auto mode, selectedSource is null).
      fireEvent.click(screen.getByRole("button", { name: "Copy logs" }));
      // Refresh causes backend to auto-fallback to "local-daemon" without tab click.
      fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
      expect(await screen.findByText(/daemon fallback line 1/u)).toBeVisible();

      // Rejecting the old clipboard promise must NOT trigger execCommand with old omlx logs.
      for (const rejectCopy of rejectors) {
        rejectCopy(new Error("clipboard denied"));
      }
      await Promise.resolve();
      await Promise.resolve();
      expect(execCommandSpy).not.toHaveBeenCalled();
      expect(getToastsSnapshot()).toHaveLength(0);
    });
  });

  describe("Round 2 P1-6 & #1992 parity regressions", () => {
    it("enforces true single-variant Vision x Fits intersection (never pairs variant A vision with variant B fit)", async () => {
      const view = labView({
        models: [
          // Variant A: vision=true, fits_now=false
          modelView(
            localModel({
              capabilities: ["vision"],
              download_bytes: gb(20),
              fit: "gpu",
              fits_now: false,
              group_id: "hybrid-family",
              id: "hybrid-family:vl-q8",
              memory_bytes: gb(22),
              name: "Hybrid Family",
              pool: "gpu:1",
              quant: "Q8_0",
              state: "absent",
              vision: true,
            }),
          ),
          // Variant B: vision=false, fits_now=true
          modelView(
            localModel({
              capabilities: ["coding"],
              download_bytes: gb(6),
              fit: "gpu",
              fits_now: true,
              group_id: "hybrid-family",
              id: "hybrid-family:text-q4",
              memory_bytes: gb(7.5),
              name: "Hybrid Family",
              pool: "gpu:1",
              quant: "Q4_K_M",
              state: "absent",
              vision: false,
            }),
          ),
        ],
      });

      await renderModelsPage({
        source: {
          byok: { configured: false, key_saved: false },
          mode: "local",
          runtime: "pi",
          runtime_model: "",
        },
        view,
      });

      await screen.findByRole("button", { name: "Hybrid Family" });
      fireEvent.click(
        document.querySelector('[data-angle-tab="chat_vision"]')!,
      );
      fireEvent.click(document.querySelector("[data-vision-only-filter]")!);

      // Vision-only shows Hybrid Family (Variant A has vision), but Fits count
      // under Vision-only MUST be 0 because no SINGLE variant is both vision AND fits!
      const fitsChip = document.querySelector("[data-fits-computer-filter]")!;
      expect(fitsChip).toHaveTextContent("Fits my computer (0)");

      fireEvent.click(fitsChip);
      expect(
        screen.getByText("No vision models currently fit available memory"),
      ).toBeVisible();
      expect(
        screen.queryByRole("button", { name: "Hybrid Family" }),
      ).toBeNull();
    });

    it("prunes expired variant selection on snapshot refresh so a removed Q5 never resurrects", async () => {
      const q4 = modelView(
        localModel({
          download_bytes: gb(8.5),
          fit: "gpu",
          fits_now: true,
          group_id: "qwen3-14b",
          id: "qwen3-14b:Q4_K_M",
          memory_bytes: gb(10),
          name: "Qwen3 14B",
          pool: "gpu:1",
          quant: "Q4_K_M",
          recommended: true,
          state: "absent",
        }),
      );
      const q5 = modelView(
        localModel({
          download_bytes: gb(10.5),
          fit: "gpu",
          fits_now: true,
          group_id: "qwen3-14b",
          id: "qwen3-14b:Q5_K_M",
          memory_bytes: gb(12),
          name: "Qwen3 14B",
          pool: "gpu:1",
          quant: "Q5_K_M",
          state: "absent",
        }),
      );
      const q3 = modelView(
        localModel({
          download_bytes: gb(6.2),
          fit: "gpu",
          fits_now: true,
          group_id: "qwen3-14b",
          id: "qwen3-14b:IQ3_S",
          memory_bytes: gb(7.5),
          name: "Qwen3 14B",
          pool: "gpu:1",
          quant: "IQ3_S",
          state: "absent",
        }),
      );

      const viewV1 = labView({
        models: [q4, q5, q3],
        observed_at: "2026-12-22T01:00:00Z",
      });
      const { queryClient } = await renderModelsPage({
        source: {
          byok: { configured: false, key_saved: false },
          mode: "local",
          runtime: "pi",
          runtime_model: "",
        },
        view: viewV1,
      });

      const select = await screen.findByLabelText(
        "Select quantization variant for Qwen3 14B",
      );
      await chooseInlineQuantOption(select, /Q5_K_M/u);
      expect(select).toHaveAttribute("value", "qwen3-14b:Q5_K_M");

      // Snapshot v2 drops Q5_K_M -> selection immediately pruned from state.
      queryClient.setQueryData(
        localModelsQueryKey(tenantId, viewV1.computer.computer_id),
        labView({ models: [q4, q3], observed_at: "2026-12-22T01:05:00Z" }),
      );
      await waitFor(() => {
        expect(select).toHaveAttribute("value", "qwen3-14b:Q4_K_M");
      });

      // Snapshot v3 re-adds Q5_K_M -> expired selection MUST NOT resurrect!
      queryClient.setQueryData(
        localModelsQueryKey(tenantId, viewV1.computer.computer_id),
        labView({ models: [q4, q5, q3], observed_at: "2026-12-22T01:10:00Z" }),
      );
      await waitFor(async () => {
        const opts = await openInlineQuantOptions(select);
        expect(opts.map((o) => o.textContent ?? "").join(" | ")).toContain(
          "Q5_K_M",
        );
      });
      expect(select).toHaveAttribute("value", "qwen3-14b:Q4_K_M");
    });

    it("intercepts failed unfit Q8 reload/retry/force actions when Fits my computer is active", async () => {
      const resetDefaults = vi.fn().mockResolvedValue({
        data: {
          noop: false,
          restartedOmlx: true,
          restoredKeys: ["daemon.idle_unload_ttl_sec"],
          summary: "Restored defaults",
        },
        ok: true,
      });
      const getEngineLogs = vi.fn().mockResolvedValue({
        available: true,
        lines: ["omlx ready"],
        redacted: true as const,
        source: "omlx" as const,
        sources: [{ available: true, id: "omlx" as const, label: "oMLX" }],
        truncated: false,
        updatedAt: "2026-12-22T00:00:00Z",
      });

      const view = labView({
        models: [
          modelView(
            localModel({
              download_bytes: gb(8.5),
              fit: "gpu",
              fits_now: true,
              group_id: "qwen3-14b",
              id: "qwen3-14b:Q4_K_M",
              memory_bytes: gb(10),
              name: "Qwen3 14B",
              pool: "gpu:1",
              quant: "Q4_K_M",
              state: "idle",
            }),
          ),
          modelView(
            localModel({
              download_bytes: gb(15.5),
              error: { code: "MEMORY_INSUFFICIENT", detail: "OOM" },
              fit: "gpu",
              fits_now: false,
              group_id: "qwen3-14b",
              id: "qwen3-14b:Q8_0",
              memory_bytes: gb(18),
              name: "Qwen3 14B",
              pool: "gpu:1",
              quant: "Q8_0",
              state: "failed",
            }),
          ),
        ],
      });
      setDesktopLocalModelsUx(
        { getEngineLogs, resetDefaults },
        view.computer.computer_id,
      );

      await renderModelsPage({
        source: {
          byok: { configured: false, key_saved: false },
          mode: "local",
          runtime: "pi",
          runtime_model: "",
        },
        view,
      });

      const fitsChip = await screen.findByRole("button", {
        name: /Fits my computer/u,
      });
      fireEvent.click(fitsChip);

      fireEvent.click(document.querySelector("[data-open-engine-logs]")!);
      const logsPanel = await screen.findByLabelText("Local engine logs");
      fireEvent.click(
        within(logsPanel).getByRole("button", {
          name: "Reset defaults & restart",
        }),
      );

      // Must call resetDefaults WITHOUT unfit modelId qwen3-14b:Q8_0!
      await waitFor(() => {
        expect(resetDefaults).toHaveBeenCalledWith(undefined);
      });
    });

    it("keeps the ENTIRE ModelRow (collapsed AND expanded details + VariantComparisonTable) free of developer jargon in Simple Mode (en & zh-CN, P1-4)", async () => {
      const view = labView({
        models: [
          modelView(
            localModel({
              active_parameters: "3B",
              architecture: "moe",
              bits_per_weight: 4.35,
              capabilities: ["coding", "reasoning", "vision"],
              degradation_reason: "oom_retry",
              degraded: true,
              description: "Powered by oMLX with UD-Q4_K_XL GGUF weights.",
              download_bytes: gb(13.8),
              effective_posture: {
                context_tokens: 32768,
                kv_cache_quant: "q8_0",
                slots: 2,
              },
              engine: "omlx",
              engine_label: "oMLX MLX Metal",
              fit: "unified",
              fits_now: true,
              group_id: "qwen3.5-30b-a3b",
              host_ram_bytes: gb(4),
              id: "qwen3.5-30b-a3b:ud-q4_k_xl",
              name: "Qwen3.5 30B-A3B (UD-Q4_K_XL)",
              offload_mode: "hybrid_gpu_ram",
              oom_retries: 2,
              parameters: "30B",
              pool: "unified",
              prompt_tokens_per_second: 340,
              quality_score: 91,
              quant: "UD-Q4_K_XL",
              quant_fidelity: "high_fidelity_compact",
              quant_method: "unsloth_dynamic",
              recommendation_reasons: [
                "polystrata_engine",
                "high_fidelity_compact_quant",
                "fits_low_vram",
                "prefix_cache",
              ],
              recommended: true,
              state: "loaded",
              storage: {
                dedicated_dir: true,
                dir: "/models/qwen3.5",
                disk_bytes: gb(13.8),
                files: [
                  {
                    path: "/models/qwen3.5/qwen3.5-UD-Q4_K_XL.gguf",
                    present: true,
                    role: "weights",
                    shared: false,
                    size_bytes: gb(13.8),
                  },
                ],
                files_present: true,
                primary_path: "/models/qwen3.5/qwen3.5-UD-Q4_K_XL.gguf",
              },
              tokens_per_second: 64.8,
              vision: true,
            }),
          ),
          modelView(
            localModel({
              bits_per_weight: 3.3,
              download_bytes: gb(9.6),
              engine: "omlx",
              estimated_tokens_per_second: 78,
              fit: "unified",
              fits_now: true,
              group_id: "qwen3.5-30b-a3b",
              id: "qwen3.5-30b-a3b:iq3_s",
              name: "Qwen3.5 30B-A3B (IQ3_S)",
              pool: "unified",
              quant: "IQ3_S",
              quant_fidelity: "compact",
              state: "absent",
              vision: true,
            }),
          ),
        ],
      });
      const entries = modelEntries(view);
      const primary = entries.find(
        (e) => e.model.id === "qwen3.5-30b-a3b:ud-q4_k_xl",
      )!;

      const noop = () => {};
      const enRender = render(
        <InterfaceContext value={{ simple: true } as never}>
          <ModelRow
            disabled={false}
            entry={primary}
            expanded
            onCancel={noop}
            onDownload={noop}
            onLoad={noop}
            onRemove={noop}
            onSelectVariant={noop}
            onToggle={noop}
            onUnload={noop}
            variants={entries}
            view={view}
          />
        </InterfaceContext>,
      );
      const enText = enRender.container.textContent ?? "";
      expect(enText).not.toMatch(FORBIDDEN_SIMPLE_JARGON_RE);
      expect(enText).not.toMatch(/\b(?:MoE|Dense|quant)\b/iu);
      expect(enText).toContain("Available versions (2)");
      expect(enText).toContain("High quality");
      expect(enText).toContain("Silky · Measured");
      expect(enText).toContain(
        "Adjusted automatically to fit available memory",
      );
      expect(enText).not.toContain("oMLX");
      expect(enText).not.toContain("OOM");

      // Also verify downloading progressbar aria-label omits quant suffix in Simple Mode (P1-3).
      const downloadingView = labView({
        models: [
          modelView(
            localModel({
              download: {
                bytes_per_second: 50_000_000,
                done_bytes: gb(3),
                step: "download",
                total_bytes: gb(10),
              },
              id: "qwen3.5-30b-a3b:ud-q4_k_xl",
              name: "Qwen3.5 30B-A3B (UD-Q4_K_XL)",
              quant: "UD-Q4_K_XL",
              state: "downloading",
            }),
          ),
        ],
      });
      const dlEntry = modelEntries(downloadingView)[0]!;
      const dlRender = render(
        <InterfaceContext value={{ simple: true } as never}>
          <ModelRow
            disabled={false}
            entry={dlEntry}
            expanded={false}
            onCancel={noop}
            onDownload={noop}
            onLoad={noop}
            onRemove={noop}
            onToggle={noop}
            onUnload={noop}
            view={downloadingView}
          />
        </InterfaceContext>,
      );
      const progressbar = within(dlRender.container).getByRole("progressbar");
      expect(progressbar.getAttribute("aria-label") ?? "").not.toMatch(
        FORBIDDEN_SIMPLE_JARGON_RE,
      );
      expect(progressbar.getAttribute("aria-label") ?? "").toContain(
        "Qwen3.5 30B-A3B",
      );

      await setLanguage("zh-CN");
      const zhRender = render(
        <InterfaceContext value={{ simple: true } as never}>
          <ModelRow
            disabled={false}
            entry={primary}
            expanded
            onCancel={noop}
            onDownload={noop}
            onLoad={noop}
            onRemove={noop}
            onSelectVariant={noop}
            onToggle={noop}
            onUnload={noop}
            variants={entries}
            view={view}
          />
        </InterfaceContext>,
      );
      const zhText = zhRender.container.textContent ?? "";
      expect(zhText).not.toMatch(FORBIDDEN_SIMPLE_JARGON_RE);
      expect(zhText).not.toMatch(/\b(?:MoE|Dense|quant)\b|\u91cf\u5316/iu);
      expect(zhText).toContain(
        zhShard.localModelsUx.simpleVariantsHeading.replace("{count}", "2"),
      );
      expect(zhText).toContain(zhShard.localModelsUx.quantTierHighQuality);
      expect(zhText).toContain(
        zhShard.localModelsUx.fluencyMeasuredSimple.replace(
          "{tier}",
          zhShard.localModelsUx.fluencyTierSilky,
        ),
      );
      expect(zhText).toContain(
        zhShard.localModelsUx.simpleDegradationMemoryAdjusted,
      );
    });

    it("blocks stale MakeRoomDialog confirm/force-load when snapshot refresh disqualifies Q8 under Fits my computer (P1-3)", async () => {
      const actions: unknown[] = [];
      const loadedOther = modelView(
        localModel({
          download_bytes: gb(6),
          fit: "gpu",
          fits_now: true,
          id: "other-loaded:Q4_K_M",
          memory_bytes: gb(14),
          name: "Other Loaded",
          pool: "gpu:1",
          quant: "Q4_K_M",
          state: "loaded",
        }),
      );
      const q8FitV1 = modelView(
        localModel({
          download_bytes: gb(14),
          fit: "gpu",
          fits_now: true,
          group_id: "qwen3-14b",
          id: "qwen3-14b:Q8_0",
          memory_bytes: gb(16),
          minimum_memory_bytes: gb(12),
          name: "Qwen3 14B",
          pool: "gpu:1",
          quant: "Q8_0",
          state: "idle",
        }),
      );
      const q4Fit = modelView(
        localModel({
          download_bytes: gb(8),
          fit: "gpu",
          fits_now: true,
          group_id: "qwen3-14b",
          id: "qwen3-14b:Q4_K_M",
          memory_bytes: gb(9),
          name: "Qwen3 14B",
          pool: "gpu:1",
          quant: "Q4_K_M",
          recommended: true,
          state: "absent",
        }),
      );

      // Pool has 10 GB free (total 24 GB with 14 GB held by loadedOther), so
      // clicking Start on q8 (16 GB needed) opens MakeRoomDialog!
      const viewV1 = labView({
        models: [loadedOther, q4Fit, q8FitV1],
        observed_at: "2026-12-22T02:00:00Z",
        pools: [
          {
            holders: [
              {
                bytes: gb(14),
                id: "other-loaded:Q4_K_M",
                kind: "model",
                name: "Other Loaded",
              },
            ],
            id: "gpu:1",
            kind: "gpu",
            total_bytes: gb(24),
            used_bytes: gb(14),
          },
        ],
      });

      const { queryClient } = await renderModelsPage({
        onAction: (body) => actions.push(body),
        source: {
          byok: { configured: false, key_saved: false },
          direct_pi: true,
          mode: "local",
          runtime: "pi",
          runtime_model: "",
        },
        view: viewV1,
      });

      // Enable Fits my computer and select Q8 while it still fits in V1.
      const fitsChip = await screen.findByRole("button", {
        name: /Fits my computer/u,
      });
      fireEvent.click(fitsChip);
      const select = screen.getByLabelText(
        "Select quantization variant for Qwen3 14B",
      );
      await chooseInlineQuantOption(select, /Q8_0/u);
      const row = select.closest("article")!;
      fireEvent.click(within(row).getByRole("button", { name: /Start/u }));

      // MakeRoomDialog is now open for Q8.
      const dialog = await screen.findByRole("dialog");
      expect(dialog).toBeVisible();

      // Snapshot V2 arrives: Q8 is now fits_now=false (unfit under active Fits filter).
      queryClient.setQueryData(
        localModelsQueryKey(tenantId, viewV1.computer.computer_id),
        labView({
          models: [
            loadedOther,
            q4Fit,
            modelView(
              localModel({
                ...q8FitV1.model,
                error: { can_force: true, code: "LOAD_NO_ROOM" },
                fits_now: false,
                memory_bytes: gb(28),
              }),
            ),
          ],
          observed_at: "2026-12-22T02:05:00Z",
          pools: [
            {
              holders: [
                {
                  bytes: gb(14),
                  id: "other-loaded:Q4_K_M",
                  kind: "model",
                  name: "Other Loaded",
                },
              ],
              id: "gpu:1",
              kind: "gpu",
              total_bytes: gb(24),
              used_bytes: gb(14),
            },
          ],
        }),
      );

      await waitFor(() => {
        expect(
          within(dialog).getByText(/no longer fits your active filter/i),
        ).toBeVisible();
      });
      const confirmOrForce =
        within(dialog).queryByRole("button", { name: /Unload & start/i }) ??
        within(dialog).queryByRole("button", { name: /Start anyway/i }) ??
        within(dialog).queryByRole("button", { name: /^Start$/i });
      if (confirmOrForce) {
        expect(confirmOrForce).toBeDisabled();
        fireEvent.click(confirmOrForce);
      }
      expect(actions).toHaveLength(0);
    });

    it("persists Fits my computer filter per computer in sessionStorage and syncs expanded VariantComparisonTable bidirectionally with inline dropdown (#1992 parity)", async () => {
      // 1. Per-computer sessionStorage isolation.
      writePersistedFitsOnly("comp-alpha", true);
      writePersistedFitsOnly("comp-beta", false);
      expect(readPersistedFitsOnly("comp-alpha")).toBe(true);
      expect(readPersistedFitsOnly("comp-beta")).toBe(false);
      clearPersistedFitsOnly("comp-alpha");
      expect(readPersistedFitsOnly("comp-alpha")).toBe(false);

      const view = labView({
        models: [
          modelView(
            localModel({
              download_bytes: gb(8.5),
              fit: "gpu",
              fits_now: true,
              group_id: "qwen3-14b",
              id: "qwen3-14b:Q4_K_M",
              memory_bytes: gb(10),
              name: "Qwen3 14B",
              pool: "gpu:1",
              quant: "Q4_K_M",
              recommended: true,
              state: "absent",
            }),
          ),
          modelView(
            localModel({
              download_bytes: gb(10.5),
              fit: "gpu",
              fits_now: true,
              group_id: "qwen3-14b",
              id: "qwen3-14b:Q5_K_M",
              memory_bytes: gb(12),
              name: "Qwen3 14B",
              pool: "gpu:1",
              quant: "Q5_K_M",
              state: "absent",
            }),
          ),
          modelView(
            localModel({
              download_bytes: gb(6.2),
              fit: "gpu",
              fits_now: true,
              group_id: "qwen3-14b",
              id: "qwen3-14b:IQ3_S",
              memory_bytes: gb(7.5),
              name: "Qwen3 14B",
              pool: "gpu:1",
              quant: "IQ3_S",
              state: "absent",
            }),
          ),
        ],
      });

      // Pre-seed session memory for this computer -> initial render restores fitsOnly=true!
      writePersistedFitsOnly(view.computer.computer_id, true);
      await renderModelsPage({
        source: {
          byok: { configured: false, key_saved: false },
          mode: "local",
          runtime: "pi",
          runtime_model: "",
        },
        view,
      });

      const fitsChip = await screen.findByRole("button", {
        name: /Fits my computer/u,
      });
      expect(fitsChip).toHaveAttribute("aria-pressed", "true");

      // Expand Qwen3 14B card to inspect VariantComparisonTable.
      const toggleBtn = screen.getByRole("button", { name: "Qwen3 14B" });
      fireEvent.click(toggleBtn);
      const select = screen.getByLabelText(
        "Select quantization variant for Qwen3 14B",
      );
      expect(select).toHaveAttribute("value", "qwen3-14b:Q4_K_M");
      expect(
        document.querySelector('[data-variant-row="qwen3-14b:Q4_K_M"]'),
      ).toHaveAttribute("data-variant-selected", "true");

      // Click Select on Q5_K_M inside VariantComparisonTable -> updates inline dropdown!
      fireEvent.click(
        document.querySelector(
          '[data-variant-select-button="qwen3-14b:Q5_K_M"]',
        )!,
      );
      expect(select).toHaveAttribute("value", "qwen3-14b:Q5_K_M");
      expect(
        document.querySelector('[data-variant-row="qwen3-14b:Q5_K_M"]'),
      ).toHaveAttribute("data-variant-selected", "true");

      // Switch inline dropdown to IQ3_S -> updates VariantComparisonTable highlight!
      await chooseInlineQuantOption(select, /IQ3_S/u);
      expect(
        document.querySelector('[data-variant-row="qwen3-14b:IQ3_S"]'),
      ).toHaveAttribute("data-variant-selected", "true");
    });
  });

  describe("BYOK custom display alias", () => {
    it("fails strictly closed (blocks alias editing) when byok_display_name_supported is false OR missing/undefined (P1-2)", async () => {
      for (const supportedFlag of [false, undefined]) {
        cleanup();
        const switchPayloads: unknown[] = [];
        await renderModelsPage({
          onSourceSwitch: (body) => switchPayloads.push(body),
          source: {
            byok: {
              base_url: "https://api.acme.test",
              configured: true,
              endpoint: "/chat/completions",
              key_saved: true,
              model_id: "vendor/very-long-model-id-2026",
              path: "/v1",
            },
            ...(supportedFlag !== undefined
              ? { byok_display_name_supported: supportedFlag }
              : {}),
            mode: "byok",
            runtime: "pi",
            runtime_model: "vendor/very-long-model-id-2026",
          },
          view: labView(),
        });

        const aliasInput = await screen.findByLabelText("Display alias");
        expect(aliasInput).toBeDisabled();
        expect(
          screen.getByText(
            "Upgrade LingerX on this computer to configure a custom display alias.",
          ),
        ).toBeVisible();
        expect(switchPayloads).toHaveLength(0);
      }
    });

    it("preserves empty and custom endpoints verbatim on pure alias rename (P1-1)", async () => {
      for (const savedEndpoint of [
        { endpoint: "", path: "/v1/chat/completions" },
        { endpoint: "/custom-chat", path: "/api" },
      ]) {
        cleanup();
        const switchPayloads: unknown[] = [];
        await renderModelsPage({
          onSourceSwitch: (body) => switchPayloads.push(body),
          source: {
            byok: {
              base_url: "https://gw.acme.test",
              configured: true,
              display_name: "Before Name",
              endpoint: savedEndpoint.endpoint,
              key_saved: true,
              model_id: "vendor/custom-model",
              path: savedEndpoint.path,
              protocol: "openai-chat",
            },
            byok_display_name_supported: true,
            mode: "byok",
            runtime: "pi",
            runtime_model: "vendor/custom-model",
          },
          view: labView(),
        });

        const aliasInput = await screen.findByLabelText("Display alias");
        fireEvent.change(aliasInput, { target: { value: "After Name" } });
        fireEvent.click(await screen.findByRole("button", { name: "Save" }));

        await waitFor(() => {
          expect(switchPayloads).toHaveLength(1);
        });
        expect(switchPayloads[0]).toMatchObject({
          byok: {
            base_url: "https://gw.acme.test",
            display_name: "After Name",
            endpoint: savedEndpoint.endpoint,
            model_id: "vendor/custom-model",
            path: savedEndpoint.path,
            protocol: "openai-chat",
            reuse_saved_key: true,
          },
          mode: "byok",
        });
      }
    });

    it("sends explicit empty string display_name when clearing a saved alias (tri-state clear vs keep, P1-2)", async () => {
      const switchPayloads: unknown[] = [];
      await renderModelsPage({
        onSourceSwitch: (body) => switchPayloads.push(body),
        source: {
          byok: {
            base_url: "https://gw.acme.test",
            configured: true,
            display_name: "Saved Alias",
            endpoint: "/chat/completions",
            key_saved: true,
            model_id: "vendor/custom-model",
            path: "/v1",
            protocol: "openai-chat",
          },
          byok_display_name_supported: true,
          mode: "byok",
          runtime: "pi",
          runtime_model: "vendor/custom-model",
        },
        view: labView(),
      });

      const aliasInput = await screen.findByLabelText("Display alias");
      expect(aliasInput).toHaveValue("Saved Alias");
      fireEvent.change(aliasInput, { target: { value: "" } });
      fireEvent.click(await screen.findByRole("button", { name: "Save" }));

      await waitFor(() => {
        expect(switchPayloads).toHaveLength(1);
      });
      const firstPayload = switchPayloads[0] as {
        byok?: Record<string, unknown>;
      };
      expect(firstPayload.byok).toHaveProperty("display_name", "");
    });

    it("sanitizes aliases up to 64 chars, falls back to model_id when empty, and sends real model_id on save", async () => {
      expect(sanitizeByokDisplayName("  My Fast DeepSeek  ")).toBe(
        "My Fast DeepSeek",
      );
      expect(sanitizeByokDisplayName("   \n\t  ")).toBe("");
      expect(sanitizeByokDisplayName("a".repeat(80))).toHaveLength(
        MAX_BYOK_DISPLAY_NAME_LENGTH,
      );
      expect(
        resolveByokDisplayLabel({
          display_name: "DeepSeek Relay",
          model_id: "deepseek-ai/DeepSeek-V3-0324-Instruct",
        }),
      ).toBe("DeepSeek Relay");
      expect(
        resolveByokDisplayLabel({
          display_name: "   ",
          model_id: "deepseek-ai/DeepSeek-V3-0324-Instruct",
        }),
      ).toBe("deepseek-ai/DeepSeek-V3-0324-Instruct");

      expect(
        activeSourceLabel(
          {
            byok: {
              configured: true,
              display_name: "Relay Fast",
              key_saved: true,
              model_id: "vendor/very-long-model-id-2026",
            },
            mode: "byok",
            runtime: "pi",
            runtime_model: "vendor/very-long-model-id-2026",
          },
          translate,
        ),
      ).toBe("BYOK · Relay Fast");

      const switchPayloads: unknown[] = [];
      await renderModelsPage({
        onSourceSwitch: (body) => switchPayloads.push(body),
        source: {
          byok: {
            base_url: "https://api.acme.test",
            configured: true,
            display_name: "Old Alias",
            endpoint: "/chat/completions",
            key_saved: true,
            model_id: "vendor/very-long-model-id-2026",
            path: "/v1",
          },
          byok_display_name_supported: true,
          mode: "byok",
          runtime: "pi",
          runtime_model: "vendor/very-long-model-id-2026",
        },
        view: labView(),
      });

      const aliasInput = await screen.findByLabelText("Display alias");
      expect(aliasInput).toHaveValue("Old Alias");
      expect(
        await screen.findByText(/Active: BYOK · Old Alias/u),
      ).toBeVisible();

      fireEvent.change(aliasInput, {
        target: { value: "  Production Reasoner  " },
      });
      fireEvent.blur(aliasInput);
      expect(aliasInput).toHaveValue("Production Reasoner");

      fireEvent.click(screen.getByRole("button", { name: "Save" }));
      await waitFor(() => {
        expect(switchPayloads).toHaveLength(1);
      });
      expect(switchPayloads[0]).toMatchObject({
        byok: {
          display_name: "Production Reasoner",
          model_id: "vendor/very-long-model-id-2026",
        },
        mode: "byok",
      });
    });

    it("blocks submission (0 save requests) when editing alias + URL and live capability flips true -> false (P1-1)", async () => {
      for (const tc of [
        {
          label: "rename alias + change URL then capability flips false",
          nextAlias: "New Friendly Alias",
          omitDisplayNameAfterFlip: false,
        },
        {
          label:
            "clear alias + change URL then capability flips false and daemon omits display_name",
          nextAlias: "",
          omitDisplayNameAfterFlip: true,
        },
      ]) {
        cleanup();
        const switchPayloads: unknown[] = [];
        const view = labView();
        const { queryClient } = await renderModelsPage({
          onSourceSwitch: (body) => switchPayloads.push(body),
          source: {
            byok: {
              base_url: "https://api.acme.test",
              configured: true,
              display_name: "Old Alias",
              endpoint: "/chat/completions",
              key_saved: true,
              model_id: "vendor/very-long-model-id-2026",
              path: "/v1",
            },
            byok_display_name_supported: true,
            mode: "byok",
            runtime: "pi",
            runtime_model: "vendor/very-long-model-id-2026",
          },
          view,
        });

        const urlInput = await screen.findByLabelText("API URL");
        const aliasInput = await screen.findByLabelText("Display alias");

        // User edits BOTH display alias (set or clear) AND API URL while supported=true.
        fireEvent.change(aliasInput, { target: { value: tc.nextAlias } });
        fireEvent.change(urlInput, {
          target: { value: "https://api2.acme.test/v1/chat/completions" },
        });

        // Live capability flips true -> false before clicking Save.
        queryClient.setQueryData(
          modelSourceQueryKey(tenantId, view.computer.computer_id),
          {
            computer_id: view.computer.computer_id,
            online: true,
            status: {
              byok: {
                base_url: "https://api.acme.test",
                configured: true,
                ...(tc.omitDisplayNameAfterFlip
                  ? {}
                  : { display_name: "Old Alias" }),
                endpoint: "/chat/completions",
                key_saved: true,
                model_id: "vendor/very-long-model-id-2026",
                path: "/v1",
              },
              byok_display_name_supported: false,
              mode: "byok",
              runtime: "pi",
              runtime_model: "vendor/very-long-model-id-2026",
            },
            viewer_is_owner: true,
          },
        );

        await waitFor(() => {
          expect(
            document.querySelector("[data-byok-alias-upgrade-blocked]"),
          ).not.toBeNull();
        });
        const saveBtn = screen.getByRole("button", { name: "Save" });
        expect(saveBtn).toBeDisabled();
        fireEvent.click(saveBtn);
        // Even programmatic form submission must fail closed with 0 requests!
        const form = saveBtn.closest("form");
        expect(form).not.toBeNull();
        fireEvent.submit(form!);
        expect(switchPayloads, tc.label).toHaveLength(0);
      }
    });
  });

  describe("Round 5 regressions: Simple Mode quant stripping & unified hardware-fit classification", () => {
    it("strips dash-separated quant names (Qwen3-Q4_K_M) in EN/zh-CN progress bars and hides IQ3_S in expanded details in Simple Mode (P1-3)", async () => {
      const downloadingRow = modelView(
        localModel({
          description:
            "Ultra compact IQ3_S build for tight memory setups (quantized GGUF).",
          download: {
            bytes_per_second: 15_000_000,
            done_bytes: gb(2),
            step: "download",
            total_bytes: gb(8),
          },
          download_bytes: gb(8),
          fit: "gpu",
          fits_now: true,
          group_id: "qwen3-dash",
          id: "qwen3-dash:Q4_K_M",
          memory_bytes: gb(9),
          name: "Qwen3-Q4_K_M",
          pool: "gpu:1",
          quant: "Q4_K_M",
          state: "downloading",
        }),
      );
      const iq3Variant = modelView(
        localModel({
          description: "Compact IQ3_S variant for smaller GPUs.",
          download_bytes: gb(6),
          fit: "gpu",
          fits_now: true,
          group_id: "qwen3-dash",
          id: "qwen3-dash:IQ3_S",
          memory_bytes: gb(7),
          name: "Qwen3-IQ3_S",
          pool: "gpu:1",
          quant: "IQ3_S",
          state: "absent",
        }),
      );
      const view = labView({ models: [downloadingRow, iq3Variant] });
      const entries = modelEntries(view);

      expect(formatSimpleModelName(downloadingRow.model)).toBe("Qwen3");
      expect(formatSimpleModelName(iq3Variant.model)).toBe("Qwen3");
      expect(containsSimpleModeJargon("Compact IQ3_S variant")).toBe(true);
      expect(containsSimpleModeJargon("Qwen3-Q4_K_M")).toBe(true);

      const noop = () => {};
      for (const lang of ["en", "zh-CN"] as const) {
        cleanup();
        await setLanguage(lang);
        const rendered = render(
          <InterfaceContext value={{ simple: true } as never}>
            <ModelRow
              disabled={false}
              entry={entries[0]!}
              expanded
              onCancel={noop}
              onDownload={noop}
              onLoad={noop}
              onRemove={noop}
              onSelectVariant={noop}
              onToggle={noop}
              onUnload={noop}
              variants={entries}
              view={view}
            />
          </InterfaceContext>,
        );

        const progressbar = within(rendered.container).getByRole("progressbar");
        const progressLabel = progressbar.getAttribute("aria-label") ?? "";
        expect(progressLabel).toContain("Qwen3");
        expect(progressLabel).not.toContain("Q4_K_M");
        expect(containsSimpleModeJargon(progressLabel)).toBe(false);

        const fullText = rendered.container.textContent ?? "";
        expect(fullText).not.toContain("Q4_K_M");
        expect(fullText).not.toContain("IQ3_S");
        expect(fullText).not.toMatch(FORBIDDEN_SIMPLE_JARGON_RE);
        expect(containsSimpleModeJargon(fullText)).toBe(false);

        const allAriaLabels = Array.from(
          rendered.container.querySelectorAll("[aria-label]"),
          (el) => el.getAttribute("aria-label") ?? "",
        ).join(" | ");
        expect(allAriaLabels).not.toContain("Q4_K_M");
        expect(allAriaLabels).not.toContain("IQ3_S");
        expect(containsSimpleModeJargon(allAriaLabels)).toBe(false);
      }
    });

    it("classifies fits_now=true + NO_ROOM_TO_LOAD identically as tight (not fits) in both filter chip and inline quant dropdown (P1-4)", async () => {
      const noRoomVariant = modelView(
        localModel({
          download_bytes: gb(14),
          fit: "gpu",
          fits_now: true,
          group_id: "qwen3-14b",
          id: "qwen3-14b:Q8_0",
          memory_bytes: gb(16),
          name: "Qwen3 14B",
          note: { code: "NO_ROOM_TO_LOAD" },
          pool: "gpu:1",
          quant: "Q8_0",
          state: "idle",
        }),
      );
      const fittingVariant = modelView(
        localModel({
          download_bytes: gb(8),
          fit: "gpu",
          fits_now: true,
          group_id: "qwen3-14b",
          id: "qwen3-14b:Q4_K_M",
          memory_bytes: gb(9),
          name: "Qwen3 14B",
          pool: "gpu:1",
          quant: "Q4_K_M",
          recommended: true,
          state: "absent",
        }),
      );
      const view = labView({ models: [noRoomVariant, fittingVariant] });
      const entries = modelEntries(view);
      const noRoomEntry = entries.find((e) => e.model.id === "qwen3-14b:Q8_0")!;
      const fitEntry = entries.find((e) => e.model.id === "qwen3-14b:Q4_K_M")!;

      // Canonical helper MUST agree between filter inclusion and inline badge.
      expect(evaluateVariantFit(view, noRoomEntry)).toBe("tight");
      expect(isEntryFitsComputer(noRoomEntry, view)).toBe(false);
      expect(evaluateVariantFit(view, fitEntry)).toBe("fits_now");
      expect(isEntryFitsComputer(fitEntry, view)).toBe(true);

      const sections = buildModelGroups(entries);
      const qwenGroup = [...sections.myModels, ...sections.market].find(
        (g) => g.key === "group:qwen3-14b",
      )!;
      expect(filterGroupVariantsForFit(qwenGroup, true, view)).toEqual([
        fitEntry,
      ]);

      // Inline selector shows "Tight" for the NO_ROOM_TO_LOAD variant and "Fits" for the fitting variant.
      render(
        <InlineQuantSelector
          modelName="Qwen3 14B"
          onSelectVariant={() => {}}
          selectedId={fitEntry.model.id}
          variants={[fitEntry, noRoomEntry]}
          view={view}
        />,
      );
      const select = screen.getByLabelText(
        "Select quantization variant for Qwen3 14B",
      );
      const options = await openInlineQuantOptions(select);
      const q8Text =
        options.find((o) => (o.textContent ?? "").includes("Q8_0"))
          ?.textContent ?? "";
      const q4Text =
        options.find((o) => (o.textContent ?? "").includes("Q4_K_M"))
          ?.textContent ?? "";
      expect(q8Text).toContain("Tight");
      expect(q8Text).not.toContain("Fits");
      expect(q4Text).toContain("Fits");
    });
  });

  describe("Round 6 regressions: underscore quant/engine Simple Mode stripping, high-pressure tight guard, and Spotlight inline picker", () => {
    it("strips underscore-delimited quant tokens (Qwen3_IQ3_S) and engine suffixes (oMLX) in EN & zh-CN Simple Mode progress and details (P1-1)", async () => {
      expect(
        formatSimpleModelName({
          id: "qwen3-iq3-omlx",
          name: "Qwen3_IQ3_S · oMLX",
          quant: "IQ3_S",
        }),
      ).toBe("Qwen3");
      expect(
        formatSimpleModelName({
          id: "qwen3-iq3-bare",
          name: "Qwen3_IQ3_S",
          quant: "IQ3_S",
        }),
      ).toBe("Qwen3");
      expect(
        formatSimpleModelName({
          id: "qwen3-q4-omlx",
          name: "Qwen3_Q4_K_M (oMLX)",
          quant: "Q4_K_M",
        }),
      ).toBe("Qwen3");
      expect(
        formatSimpleModelName({
          id: "qwen3-poly",
          name: "Qwen3_BF16 · PolyStrata",
          quant: "BF16",
        }),
      ).toBe("Qwen3");
      expect(
        formatSimpleModelName({
          id: "qwen3-llama",
          name: "Qwen3_FP16 · llama.cpp",
          quant: "FP16",
        }),
      ).toBe("Qwen3");
      expect(
        formatSimpleModelName({
          id: "qwen3-mlx",
          name: "Qwen3_Q8_0 · MLX",
          quant: "Q8_0",
        }),
      ).toBe("Qwen3");
      // Safe non-empty fallback when stripping removes every token.
      expect(
        formatSimpleModelName({
          id: "only-engine",
          name: "IQ3_S · oMLX",
          quant: "IQ3_S",
        }),
      ).toBe("Local model");
      expect(
        formatSimpleModelName(
          {
            id: "only-engine",
            name: "oMLX",
            quant: "",
          },
          zhShard.localModelsUx.simpleFallbackModelName,
        ),
      ).toBe(zhShard.localModelsUx.simpleFallbackModelName);

      // Underscore boundary detection in containsSimpleModeJargon.
      expect(containsSimpleModeJargon("Optimized Qwen3_IQ3_S build")).toBe(
        true,
      );
      expect(
        containsSimpleModeJargon(
          "\u9002\u7528 Qwen3_IQ3_S \u8f7b\u91cf\u7248\u672c",
        ),
      ).toBe(true);
      expect(containsSimpleModeJargon("Runs through oMLX acceleration")).toBe(
        true,
      );

      const downloadingOmlx = modelView(
        localModel({
          description:
            "Optimized Qwen3_IQ3_S build running on oMLX for fast replies.",
          download: {
            bytes_per_second: 18_000_000,
            done_bytes: gb(3),
            step: "download",
            total_bytes: gb(8),
          },
          download_bytes: gb(8),
          engine: "omlx",
          engine_display_name: "oMLX",
          fit: "gpu",
          fits_now: true,
          group_id: "qwen3-omlx",
          id: "qwen3-omlx:IQ3_S",
          memory_bytes: gb(9),
          name: "Qwen3_IQ3_S · oMLX",
          pool: "gpu:1",
          quant: "IQ3_S",
          state: "downloading",
        }),
      );
      const siblingVariant = modelView(
        localModel({
          description: "Compact Qwen3_IQ3_S runtime option.",
          download_bytes: gb(10),
          engine: "llama.cpp",
          fit: "gpu",
          fits_now: true,
          group_id: "qwen3-omlx",
          id: "qwen3-omlx:Q4_K_M",
          memory_bytes: gb(11),
          name: "Qwen3_Q4_K_M · llama.cpp",
          pool: "gpu:1",
          quant: "Q4_K_M",
          state: "absent",
        }),
      );
      const view = labView({ models: [downloadingOmlx, siblingVariant] });
      const entries = modelEntries(view);

      const noop = () => {};
      for (const lang of ["en", "zh-CN"] as const) {
        cleanup();
        await setLanguage(lang);
        const rendered = render(
          <InterfaceContext value={{ simple: true } as never}>
            <ModelRow
              disabled={false}
              entry={entries[0]!}
              expanded
              onCancel={noop}
              onDownload={noop}
              onLoad={noop}
              onRemove={noop}
              onSelectVariant={noop}
              onToggle={noop}
              onUnload={noop}
              variants={entries}
              view={view}
            />
          </InterfaceContext>,
        );

        const progressbar = within(rendered.container).getByRole("progressbar");
        const progressLabel = progressbar.getAttribute("aria-label") ?? "";
        expect(progressLabel).toContain("Qwen3");
        expect(progressLabel).not.toContain("IQ3_S");
        expect(progressLabel).not.toContain("oMLX");
        expect(containsSimpleModeJargon(progressLabel)).toBe(false);

        const fullText = rendered.container.textContent ?? "";
        expect(fullText).not.toContain("Qwen3_IQ3_S");
        expect(fullText).not.toContain("IQ3_S");
        expect(fullText).not.toContain("oMLX");
        expect(fullText).not.toContain("llama.cpp");
        expect(fullText).not.toMatch(FORBIDDEN_SIMPLE_JARGON_RE);
        expect(containsSimpleModeJargon(fullText)).toBe(false);

        const allAriaLabels = Array.from(
          rendered.container.querySelectorAll("[aria-label]"),
          (el) => el.getAttribute("aria-label") ?? "",
        ).join(" | ");
        expect(allAriaLabels).not.toContain("IQ3_S");
        expect(allAriaLabels).not.toContain("oMLX");
        expect(containsSimpleModeJargon(allAriaLabels)).toBe(false);
      }
    });

    it("classifies absent fits_now + high memory pressure as tight across filter chip and inline quant dropdown (P1-2)", async () => {
      const highPressureVariant = modelView(
        localModel({
          download_bytes: gb(6),
          fit: "gpu",
          fits_now: undefined,
          group_id: "qwen3-pressure",
          id: "qwen3-pressure:Q4_K_M",
          memory_bytes: gb(7),
          memory_pressure_warning: { level: "high" },
          name: "Qwen3 Pressure",
          pool: "gpu:1",
          quant: "Q4_K_M",
          state: "loaded",
        }),
      );
      const calmVariant = modelView(
        localModel({
          download_bytes: gb(4),
          fit: "gpu",
          fits_now: undefined,
          group_id: "qwen3-pressure",
          id: "qwen3-pressure:IQ3_S",
          memory_bytes: gb(5),
          name: "Qwen3 Pressure",
          pool: "gpu:1",
          quant: "IQ3_S",
          state: "absent",
        }),
      );
      // Ample pool memory ensures raw modelFitsCurrentMemory would return true
      // unless the high-pressure guard runs BEFORE the memory fallback.
      const view = labView({
        models: [highPressureVariant, calmVariant],
      });
      const entries = modelEntries(view);
      const highEntry = entries.find(
        (e) => e.model.id === "qwen3-pressure:Q4_K_M",
      )!;
      const calmEntry = entries.find(
        (e) => e.model.id === "qwen3-pressure:IQ3_S",
      )!;

      expect(evaluateVariantFit(view, highEntry)).toBe("tight");
      expect(isEntryFitsComputer(highEntry, view)).toBe(false);
      expect(evaluateVariantFit(view, calmEntry)).toBe("fits_now");
      expect(isEntryFitsComputer(calmEntry, view)).toBe(true);

      const sections = buildModelGroups(entries);
      const group = [...sections.myModels, ...sections.market].find(
        (g) => g.key === "group:qwen3-pressure",
      )!;
      expect(filterGroupVariantsForFit(group, true, view)).toEqual([calmEntry]);

      render(
        <InlineQuantSelector
          modelName="Qwen3 Pressure"
          onSelectVariant={() => {}}
          selectedId={calmEntry.model.id}
          variants={[calmEntry, highEntry]}
          view={view}
        />,
      );
      const select = screen.getByLabelText(
        "Select quantization variant for Qwen3 Pressure",
      );
      const options = await openInlineQuantOptions(select);
      const highText =
        options.find((o) => (o.textContent ?? "").includes("Q4_K_M"))
          ?.textContent ?? "";
      const calmText =
        options.find((o) => (o.textContent ?? "").includes("IQ3_S"))
          ?.textContent ?? "";
      expect(highText).toContain("Tight");
      expect(highText).not.toContain("Fits");
      expect(calmText).toContain("Fits");
    });

    it("renders the inline quant picker cleanly inside Spotlight rows when 2+ eligible Inkling variants exist (P2)", async () => {
      const inklingQ4 = modelView(
        localModel({
          download_bytes: gb(14),
          fit: "gpu",
          fits_now: true,
          group_id: "inkling-2-mini",
          id: "inkling-2-mini:UD-Q4_K_M",
          memory_bytes: gb(16),
          name: "Inkling 2 Mini (UD-Q4_K_M)",
          pool: "gpu:1",
          quant: "UD-Q4_K_M",
          recommended: true,
          state: "absent",
        }),
      );
      const inklingIq3 = modelView(
        localModel({
          download_bytes: gb(11.4),
          fit: "gpu",
          fits_now: true,
          group_id: "inkling-2-mini",
          id: "inkling-2-mini-iq3xxs:UD-IQ3_XXS",
          memory_bytes: gb(13.5),
          name: "Inkling 2 Mini (UD-IQ3_XXS)",
          pool: "gpu:1",
          quant: "UD-IQ3_XXS",
          state: "absent",
        }),
      );
      const view = labView({
        models: [inklingQ4, inklingIq3],
      });
      const entries = modelEntries(view);
      const onSelectVariant = vi.fn();
      const noop = () => {};

      const rendered = render(
        <ModelRow
          disabled={false}
          entry={entries[0]!}
          expanded={false}
          inSpotlight
          onCancel={noop}
          onDownload={noop}
          onLoad={noop}
          onRemove={noop}
          onSelectVariant={onSelectVariant}
          onToggle={noop}
          onUnload={noop}
          variants={entries}
          view={view}
        />,
      );

      const picker = within(rendered.container).getByRole("combobox", {
        name: "Select quantization variant for Inkling 2 Mini",
      });
      expect(picker).toBeVisible();
      expect(picker).toHaveTextContent("UD-Q4_K_M");

      const options = await openInlineQuantOptions(picker);
      expect(options).toHaveLength(2);
      const iq3Option = options.find((o) =>
        (o.textContent ?? "").includes("UD-IQ3_XXS"),
      );
      expect(iq3Option).toBeDefined();
      fireEvent.click(iq3Option!);
      expect(onSelectVariant).toHaveBeenCalledWith(
        "inkling-2-mini-iq3xxs:UD-IQ3_XXS",
      );

      // Single-variant Spotlight row stays uncluttered (no picker).
      cleanup();
      const singleRendered = render(
        <ModelRow
          disabled={false}
          entry={entries[0]!}
          expanded={false}
          inSpotlight
          onCancel={noop}
          onDownload={noop}
          onLoad={noop}
          onRemove={noop}
          onSelectVariant={onSelectVariant}
          onToggle={noop}
          onUnload={noop}
          variants={[entries[0]!]}
          view={view}
        />,
      );
      expect(
        within(singleRendered.container).queryByRole("combobox"),
      ).toBeNull();
    });
  });

  describe("Round 7 regressions: legacy loaded fit parity, single Rec with popup fluency/status, auto-matched badge", () => {
    function qwen14Fixture() {
      const tightDefault = modelView(
        localModel({
          best_for_tier: true,
          download_bytes: gb(11.8),
          estimated_tokens_per_second: 12,
          fit: "gpu",
          fits_now: false,
          group_id: "qwen3-14b",
          id: "qwen3-14b:Q6_K",
          memory_bytes: gb(16.8),
          name: "Qwen3 14B",
          pool: "gpu:1",
          quant: "Q6_K",
          state: "loading",
          suitability_rank: 1,
        }),
      );
      const fittingQ4 = modelView(
        localModel({
          download_bytes: gb(8.4),
          estimated_tokens_per_second: 25,
          fit: "gpu",
          fits_now: true,
          group_id: "qwen3-14b",
          id: "qwen3-14b:Q4_K_M",
          memory_bytes: gb(10.2),
          name: "Qwen3 14B",
          pool: "gpu:1",
          quant: "Q4_K_M",
          recommended: true,
          state: "absent",
          suitability_rank: 2,
        }),
      );
      const fittingIq3 = modelView(
        localModel({
          download_bytes: gb(6.2),
          estimated_tokens_per_second: 30,
          fit: "gpu",
          fits_now: true,
          group_id: "qwen3-14b",
          id: "qwen3-14b:IQ3_S",
          memory_bytes: gb(7.5),
          name: "Qwen3 14B",
          pool: "gpu:1",
          quant: "IQ3_S",
          state: "absent",
          suitability_rank: 3,
        }),
      );
      const view = labView({
        models: [tightDefault, fittingQ4, fittingIq3],
      });
      const entries = modelEntries(view);
      const byId = (id: string) =>
        entries.find((entry) => entry.model.id === id)!;
      return { byId, entries, view };
    }

    it("keeps an already-loaded legacy model (fits_now omitted) in Fits when current memory is short, and MEMORY_INSUFFICIENT legacy stays tight (P2-1)", () => {
      // Coordinator repro fixture: 15.2 GiB footprint in a 19.2 GiB pool with
      // 18 GiB used (12 GiB model holder + 6 GiB component) — raw memory
      // fallback fails, but the model is already loaded.
      const coder = modelView(
        localModel({
          download_bytes: gb(12),
          fit: "gpu",
          fits_now: undefined,
          group_id: "coder-legacy",
          id: "coder-legacy:Q4_K_M",
          memory_bytes: gb(15.2),
          name: "Qwen3 Coder 30B",
          pool: "gpu:1",
          quant: "Q4_K_M",
          state: "loaded",
        }),
      );
      const busyLegacy = modelView(
        localModel({
          availability: {
            downloadable: true,
            reason: {
              code: "MEMORY_INSUFFICIENT",
              have_bytes: gb(4),
              need_bytes: gb(12),
            },
          },
          download_bytes: gb(9),
          fit: "gpu",
          fits_now: undefined,
          group_id: "busy-legacy",
          id: "busy-legacy:Q4_K_M",
          memory_bytes: gb(12),
          name: "Busy Legacy",
          pool: "gpu:1",
          quant: "Q4_K_M",
          state: "absent",
        }),
      );
      const view = labView({
        models: [coder, busyLegacy],
        pools: [
          gpuPool(1, 19.2, [
            { gb: 12, id: "coder-legacy:Q4_K_M", name: "Qwen3 Coder 30B" },
            { component: true, gb: 6, id: "os", name: "OS" },
          ]),
        ],
      });
      const entries = modelEntries(view);
      const coderEntry = entries.find(
        (entry) => entry.model.id === "coder-legacy:Q4_K_M",
      )!;
      const busyEntry = entries.find(
        (entry) => entry.model.id === "busy-legacy:Q4_K_M",
      )!;

      // The raw memory fallback alone would call the loaded Coder "tight".
      expect(modelFitsCurrentMemory(view, coderEntry.model)).toBe(false);
      // #1992 parity restores it: already-loaded counts as fits_now.
      expect(evaluateVariantFit(view, coderEntry)).toBe("fits_now");
      expect(isEntryFitsComputer(coderEntry, view)).toBe(true);
      expect(evaluateVariantFit(view, busyEntry)).toBe("tight");
      expect(isEntryFitsComputer(busyEntry, view)).toBe(false);

      const sections = buildModelGroups(entries);
      const allGroups = [
        ...sections.myModels,
        ...sections.market,
        ...sections.blocked,
      ];
      const fitsCount = allGroups.filter((group) =>
        isGroupFitsComputer(group, view),
      ).length;
      expect(fitsCount).toBe(1);
      const coderGroup = allGroups.find(
        (group) => group.key === "group:coder-legacy",
      )!;
      expect(
        filterGroupVariantsForFit(coderGroup, true, view).map(
          (entry) => entry.model.id,
        ),
      ).toEqual(["coder-legacy:Q4_K_M"]);
    });

    it("marks at most one fitting variant Recommended and shows per-option fluency/status only inside the popup (P2-2)", async () => {
      const { byId, entries, view } = qwen14Fixture();
      const failedQ8Entry = {
        ...modelView(
          localModel({
            download_bytes: gb(14),
            error: { code: "ENGINE_START_FAILED", detail: "boom" },
            estimated_tokens_per_second: 6,
            fit: "gpu",
            fits_now: false,
            group_id: "qwen3-14b",
            id: "qwen3-14b:Q8_0",
            memory_bytes: gb(18),
            name: "Qwen3 14B",
            pool: "gpu:1",
            quant: "Q8_0",
            state: "failed",
            suitability_rank: 4,
          }),
        ),
        status: "failed" as const,
      };
      const variants = [
        byId("qwen3-14b:Q6_K"),
        byId("qwen3-14b:Q4_K_M"),
        byId("qwen3-14b:IQ3_S"),
        failedQ8Entry,
      ];

      // Fitting pool wins: tight Q6_K (rank 1 + best_for_tier) must NOT be Rec.
      expect(resolveRecommendedVariantId(variants, view)).toBe(
        "qwen3-14b:Q4_K_M",
      );

      render(
        <InlineQuantSelector
          modelName="Qwen3 14B"
          onSelectVariant={() => {}}
          selectedId="qwen3-14b:Q4_K_M"
          variants={variants}
          view={view}
        />,
      );
      const select = screen.getByLabelText(
        "Select quantization variant for Qwen3 14B",
      );
      // Trigger stays short: no fluency/status/Rec decorations leak onto it.
      expect(select.textContent ?? "").toContain("Q4_K_M");
      expect(select.textContent ?? "").not.toContain("Smooth");
      expect(select.textContent ?? "").not.toContain("★");

      const options = await openInlineQuantOptions(select);
      expect(options).toHaveLength(4);
      const textFor = (quant: string) =>
        options.find((option) => (option.textContent ?? "").includes(quant))
          ?.textContent ?? "";
      const q6Text = textFor("Q6_K");
      const q4Text = textFor("Q4_K_M");
      const iq3Text = textFor("IQ3_S");
      const q8Text = textFor("Q8_0");

      // Exactly one Recommended marker, on the fitting Q4_K_M.
      expect(q4Text).toContain("★ Rec");
      expect(q6Text).not.toContain("★");
      expect(iq3Text).not.toContain("★");
      expect(q8Text).not.toContain("★");

      // Per-option fluency ratings inside the popup.
      expect(q6Text).toContain("Moderate");
      expect(q4Text).toContain("Smooth");
      expect(q8Text).toContain("Strained");

      // Per-option active states inside the popup.
      expect(q6Text).toContain("Starting");
      expect(q8Text).toContain("Needs retry");
      expect(entries).toHaveLength(3);
    });

    it("shows Auto-matched size only on automatic fit substitution, never on manual picks (P2-3)", () => {
      const { byId, entries, view } = qwen14Fixture();
      const sections = buildModelGroups(entries);
      const group = [
        ...sections.myModels,
        ...sections.market,
        ...sections.blocked,
      ].find((candidate) => candidate.key === "group:qwen3-14b")!;
      expect(group.defaultEntry.model.id).toBe("qwen3-14b:Q6_K");

      const filters = { fitsOnly: true, visionOnly: false } as const;
      const automatic = resolveActiveVariantResolution(
        group,
        undefined,
        filters,
        view,
      );
      expect(automatic.entry.model.id).toBe("qwen3-14b:Q4_K_M");
      expect(automatic.autoSwitchedForFit).toBe(true);

      const manualIq3 = resolveActiveVariantResolution(
        group,
        "qwen3-14b:IQ3_S",
        filters,
        view,
      );
      expect(manualIq3.entry.model.id).toBe("qwen3-14b:IQ3_S");
      expect(manualIq3.autoSwitchedForFit).toBe(false);

      const manualQ4 = resolveActiveVariantResolution(
        group,
        "qwen3-14b:Q4_K_M",
        filters,
        view,
      );
      expect(manualQ4.entry.model.id).toBe("qwen3-14b:Q4_K_M");
      expect(manualQ4.autoSwitchedForFit).toBe(false);

      const unfiltered = resolveActiveVariantResolution(
        group,
        undefined,
        { fitsOnly: false, visionOnly: false },
        view,
      );
      expect(unfiltered.entry.model.id).toBe("qwen3-14b:Q6_K");
      expect(unfiltered.autoSwitchedForFit).toBe(false);

      const noop = () => {};
      const renderRow = (resolution: typeof automatic) =>
        render(
          <ModelRow
            autoSwitchedForFit={resolution.autoSwitchedForFit}
            disabled={false}
            entry={resolution.entry}
            expanded={false}
            onCancel={noop}
            onDownload={noop}
            onLoad={noop}
            onRemove={noop}
            onSelectVariant={noop}
            onToggle={noop}
            onUnload={noop}
            variants={entries}
            view={view}
          />,
        );

      const automaticRow = renderRow(automatic);
      const badge = automaticRow.container.querySelector(
        "[data-auto-matched-badge]",
      );
      expect(badge?.textContent ?? "").toBe("Auto-matched size");
      expect(containsSimpleModeJargon(badge?.textContent ?? "")).toBe(false);
      expect(containsSimpleModeJargon(translate(ux.fitAutoMatchedHint))).toBe(
        false,
      );
      expect(containsSimpleModeJargon(translate(ux.fitAutoMatchedBadge))).toBe(
        false,
      );
      cleanup();

      const manualRow = renderRow(manualIq3);
      expect(
        manualRow.container.querySelector("[data-auto-matched-badge]"),
      ).toBeNull();
      expect(byId("qwen3-14b:IQ3_S").model.id).toBe("qwen3-14b:IQ3_S");
    });
  });
});
