import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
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
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { translate } from "@/i18n/language";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

import { ModelsPage } from "../local-models-page";
import type { LocalModelsView } from "../local-models-queries";
import { buildModelGroups, modelEntries } from "../local-models-rules";
import {
  gb,
  labView,
  localModel,
  modelView,
} from "../local-models-test-support";
import { activeSourceLabel } from "../model-source-panel";
import {
  MAX_BYOK_DISPLAY_NAME_LENGTH,
  resolveByokDisplayLabel,
  sanitizeByokDisplayName,
} from "./byok-alias-helpers";
import { EngineLogsPanel } from "./engine-logs-panel";
import { classifyModelFluency } from "./fluency-rating";
import { FluencyRatingBadge } from "./fluency-rating-badge";
import {
  isGroupFitsComputer,
  resolveActiveVariantEntry,
} from "./model-library-filters";
import {
  type DesktopLocalModelsUxBridge,
  ResetDefaultsActionButton,
} from "./reset-defaults-action";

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
    vi.restoreAllMocks();
  });

  describe("Fluency rating & measured speed highlight", () => {
    it("highlights measured tok/s and hides misleading static speed headlines for unmeasured models", () => {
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
              fit: "system",
              fits_now: true,
              id: "llama-70b:Q4_K_M",
              name: "Llama 70B",
              pool: "system",
              state: "absent",
            }),
          ),
        ],
      });
      const entries = modelEntries(view);

      const measured = classifyModelFluency(entries[0]!, view);
      expect(measured.kind).toBe("measured");
      expect(measured.tier).toBe("smooth");
      expect(measured.bars).toBe(3);

      const unmeasured = classifyModelFluency(entries[1]!, view);
      expect(unmeasured.kind).toBe("estimated");
      expect(unmeasured.tier).toBe("smooth");

      const strained = classifyModelFluency(entries[2]!, view);
      expect(strained.kind).toBe("estimated");
      expect(strained.tier).toBe("strained");
      expect(strained.bars).toBe(1);

      const { rerender } = render(
        <FluencyRatingBadge entry={entries[0]!} view={view} />,
      );
      expect(screen.getByText(/Measured 86\.4 tok\/s/u)).toBeVisible();
      expect(screen.getByText("Smooth")).toBeVisible();

      rerender(<FluencyRatingBadge entry={entries[1]!} view={view} />);
      const badge = document.querySelector("[data-fluency-rating]")!;
      expect(badge).toHaveTextContent("Smooth");
      expect(badge).not.toHaveTextContent(/61\.5 tok\/s/u);
      expect(screen.getByRole("tooltip")).toHaveTextContent(
        /Static reference ~61\.5 tok\/s/u,
      );
    });
  });

  describe("Fits my computer filter & inline quantization selector", () => {
    it("filters by fits_now and dispatches download for the inline-selected quantization variant", async () => {
      const actions: unknown[] = [];
      const view = labView({
        models: [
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
            }),
          ),
          modelView(
            localModel({
              download_bytes: gb(15.2),
              fit: "gpu",
              fits_now: true,
              group_id: "qwen3-14b",
              id: "qwen3-14b:Q8_0",
              memory_bytes: gb(17.5),
              name: "Qwen3 14B",
              pool: "gpu:1",
              quant: "Q8_0",
              state: "absent",
            }),
          ),
          modelView(
            localModel({
              download_bytes: gb(48),
              fit: "gpu",
              fits_now: false,
              id: "huge-model:Q4_K_M",
              memory_bytes: gb(54),
              name: "Huge Model 72B",
              pool: "gpu:1",
              quant: "Q4_K_M",
              state: "absent",
            }),
          ),
        ],
      });

      const sections = buildModelGroups(modelEntries(view));
      const multiGroup = sections.market.find(
        (g) => g.key === "group:qwen3-14b",
      )!;
      expect(isGroupFitsComputer(multiGroup, view)).toBe(true);
      expect(
        resolveActiveVariantEntry(multiGroup, "qwen3-14b:Q8_0", false, view)
          .model.id,
      ).toBe("qwen3-14b:Q8_0");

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
      expect(select).toHaveValue("qwen3-14b:Q4_K_M");
      expect(
        screen.queryByLabelText(
          "Select quantization variant for Huge Model 72B",
        ),
      ).toBeNull();

      // Click Fits my computer chip: Huge Model 72B is filtered out.
      const fitsChip = screen.getByRole("button", {
        name: /Fits my computer \(1\)/u,
      });
      fireEvent.click(fitsChip);
      expect(fitsChip).toHaveAttribute("aria-pressed", "true");
      expect(screen.queryByText("Huge Model 72B")).toBeNull();
      expect(screen.getByText("Qwen3 14B")).toBeVisible();

      // Switch inline quantization to Q8_0 and click Download.
      fireEvent.change(select, { target: { value: "qwen3-14b:Q8_0" } });
      expect(select).toHaveValue("qwen3-14b:Q8_0");

      const row = select.closest("article")!;
      const downloadBtn = within(row).getByRole("button", {
        name: /Download/u,
      });
      fireEvent.click(downloadBtn);

      await waitFor(() => {
        expect(actions).toContainEqual(
          expect.objectContaining({
            action: "download",
            model_id: "qwen3-14b:Q8_0",
          }),
        );
      });
    });
  });

  describe("Engine logs panel: source switch, copy, smart scroll lock, reset defaults", () => {
    it("switches sources, copies redacted logs, unlocks auto-scroll on scroll up, and invokes reset defaults", async () => {
      const writeText = vi.fn().mockResolvedValue(undefined);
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

      // Copy logs button writes joined lines to clipboard.
      fireEvent.click(screen.getByRole("button", { name: "Copy logs" }));
      await waitFor(() => {
        expect(writeText).toHaveBeenCalledTimes(1);
        expect(writeText.mock.calls[0]?.[0]).toContain("omlx info line 40");
      });

      // Scroll up unlocks auto-follow and surfaces floating Jump to bottom button.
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
        value: 100,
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

      // Switch to llama-server tab.
      fireEvent.click(screen.getByRole("tab", { name: "llama-server" }));
      expect(await screen.findByText(/llama line 2/u)).toBeVisible();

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

    it("falls back cleanly when desktop bridge is absent on ResetDefaultsActionButton", async () => {
      const runtime = createTestTeamHubRuntime();
      let refreshed = false;
      runtime.server.on("POST", viewPath, ({ params }) => {
        refreshed = true;
        return Response.json(
          { action: "refresh", computer_id: params.computerId },
          { status: 202 },
        );
      });
      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      const onRetryModel = vi.fn();

      render(
        <QueryClientProvider client={queryClient}>
          <ResetDefaultsActionButton
            client={runtime.client}
            computerId="computer-lab"
            isLocalDesktop={false}
            onRetryModel={onRetryModel}
            tenantId={tenantId}
          />
        </QueryClientProvider>,
      );

      fireEvent.click(
        screen.getByRole("button", { name: "Reset defaults & restart" }),
      );
      await waitFor(() => {
        expect(refreshed).toBe(true);
        expect(onRetryModel).toHaveBeenCalledTimes(1);
      });
    });
  });

  describe("BYOK custom display alias", () => {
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
            endpoint: "chat/completions",
            key_saved: true,
            model_id: "vendor/very-long-model-id-2026",
            path: "/v1",
          },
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
  });
});
