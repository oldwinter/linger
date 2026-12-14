import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { Suspense } from "react";
import { createMemoryRouter, MemoryRouter, RouterProvider } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { localComputersQueryOptions } from "@/features/local-computer/local-computer-queries";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubLocalComputerPage } from "@/features/teamhub/teamhub-types";
import { translate } from "@/i18n/language";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { isAgentUsingModel, usedByAgentNames } from "./local-model-agents";
import { ModelsPage } from "./local-models-page";
import type { LocalModelsView } from "./local-models-queries";
import {
  diskStorageSummary,
  localSwitchTargets,
  makeRoomSelection,
  usedByBadge,
  type ModelEntry,
} from "./local-models-rules";
import {
  gb,
  localModel,
  memoryPool,
  modelView,
} from "./local-models-test-support";
import {
  computeUnifiedMultimodalBudget,
  hasUnifiedMultimodalHost,
} from "./multimodal-budget";
import {
  resolveSubscriptionStatus,
  SubscriptionPanel,
} from "./subscription-panel";

type InventoryComputer = TeamHubLocalComputerPage["items"][number];

function makeEntry(overrides: Partial<ModelEntry> = {}): ModelEntry {
  return {
    model: localModel({
      engine: "omlx",
      fit: "unified",
      id: "qwen3-8b",
      memory_bytes: gb(6),
      name: "Qwen3 8B",
      pool: "unified",
      state: "idle",
    }),
    status: "idle",
    used_by: null as never,
    ...overrides,
  };
}

afterEach(() => {
  cleanup();
});

describe("local-models chaos resilience (#593)", () => {
  it("returns empty switch targets for empty or missing models payload", () => {
    expect(localSwitchTargets({} as LocalModelsView)).toEqual([]);
    expect(
      localSwitchTargets({ models: null } as unknown as LocalModelsView),
    ).toEqual([]);
  });

  it("handles null used_by arrays across local-models rules and agent helpers", () => {
    const entry = makeEntry();
    expect(usedByBadge(entry, translate)).toBeUndefined();
    expect(
      makeRoomSelection({
        freeBytes: gb(2),
        kept: [],
        loaded: [entry],
        needBytes: gb(6),
        pool: memoryPool("unified", 18),
      }),
    ).toEqual(["qwen3-8b"]);
    expect(
      diskStorageSummary(
        { available: true, computer: {} } as unknown as LocalModelsView,
        [entry],
      ).reclaimable,
    ).toHaveLength(1);
    expect(
      isAgentUsingModel(
        entry,
        {
          actorId: "actor-1",
          agentManagementId: "agent-1",
          busy: false,
          configurationRevision: 1,
          currentModel: "",
          grantId: "grant-1",
          isAnotherMe: false,
          name: "Alpha",
        },
        "comp-1",
      ),
    ).toBe(false);
    expect(usedByAgentNames(entry, [], "comp-1")).toEqual([]);
  });

  it("handles null pools and null models in unified multimodal budget helpers", () => {
    const baseComputer = {
      computer_id: "comp-mac",
      display_name: "Mac mini",
      host: {
        arch: "arm64" as const,
        disk_free_bytes: gb(120),
        engine_label: "oMLX",
        gpus: [],
        os_label: "macOS",
        platform: "darwin" as const,
        ram_total_bytes: gb(24),
      },
      status: "online" as const,
    };

    const nullPoolsWithMlx = {
      available: true,
      computer: baseComputer,
      models: [
        modelView(
          localModel({
            engine: "omlx",
            fit: "unified",
            id: "qwen3-8b",
            memory_bytes: gb(6),
            name: "Qwen3 8B",
            state: "loaded",
          }),
        ),
      ],
      observed_at: "2026-12-08T00:00:00Z",
      pools: null as never,
      viewer_is_owner: true,
    } satisfies LocalModelsView;

    expect(hasUnifiedMultimodalHost(nullPoolsWithMlx)).toBe(true);
    expect(computeUnifiedMultimodalBudget(nullPoolsWithMlx)).not.toBeNull();

    const nullModelsWithUnifiedPool = {
      available: true,
      computer: baseComputer,
      models: null as never,
      observed_at: "2026-12-08T00:00:00Z",
      pools: [{ ...memoryPool("unified", 18), holders: null as never }],
      viewer_is_owner: true,
    } satisfies LocalModelsView;

    expect(hasUnifiedMultimodalHost(nullModelsWithUnifiedPool)).toBe(true);
    expect(
      computeUnifiedMultimodalBudget(nullModelsWithUnifiedPool),
    ).not.toBeNull();
  });

  it("guards undefined computer.runtimes and unknown runtime statuses in SubscriptionPanel", () => {
    const computerWithoutRuntimes = {
      active_operations: 0,
      computer_id: "comp-1",
      display_name: "Studio Mac",
      runtimes: undefined as never,
      status: "online" as const,
      upgrade_required: false,
      workspace_grants: [],
    } satisfies InventoryComputer;

    const status = {
      byok: { configured: false, key_saved: false },
      direct_pi: false,
      mode: "subscription" as const,
      runtime: "claude" as const,
      runtime_model: "",
    };

    expect(
      resolveSubscriptionStatus(status, computerWithoutRuntimes),
    ).toMatchObject({
      activeRuntime: "claude",
      activeRuntimeReady: true,
    });

    const computerWithUnknownStatus = {
      active_operations: 0,
      computer_id: "comp-2",
      display_name: "Studio Mac",
      runtimes: [
        {
          models: [],
          status: "warming_up" as never,
          type: "claude" as const,
        },
      ],
      status: "online" as const,
      upgrade_required: false,
      workspace_grants: [],
    } satisfies InventoryComputer;

    const runtime = createTestTeamHubRuntime();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <MemoryRouter>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <SubscriptionPanel
              computer={computerWithUnknownStatus}
              computerName="Studio Mac"
              disabled={false}
              offline={false}
              status={status}
              switcher={{
                clearFeedback: vi.fn(),
                failure: undefined,
                pending: undefined,
                request: vi.fn(),
                saveRevision: 0,
              }}
              tenantId="tenant-northstar"
            />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );

    expect(screen.getByText("warming_up")).toBeVisible();
  });

  it("renders ModelsPage safely when local-models response omits computer object (#668)", async () => {
    const runtime = createTestTeamHubRuntime();
    const computer = runtime.seed.localComputers[0]!;
    const partialView = {
      available: true,
      computer: undefined,
      models: [],
      observed_at: "2026-12-08T00:00:00Z",
      pools: [],
      viewer_is_owner: true,
    } as unknown as LocalModelsView;
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/local-models",
      () => partialView,
    );
    runtime.server.on(
      "POST",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/local-models",
      () => partialView,
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    await queryClient.ensureQueryData(
      localComputersQueryOptions(runtime.client, "tenant-northstar"),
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
          `/t/tenant-northstar/settings/models?computer=${encodeURIComponent(computer.computer_id)}`,
        ],
      },
    );

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <RouterProvider router={router} />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(
      await screen.findByRole("heading", { name: "Models" }),
    ).toBeVisible();
  });

  it("renders ModelsPage when model.availability is null/missing and deduplicates rapid double-click Download (#1305)", async () => {
    const runtime = createTestTeamHubRuntime();
    const computer = runtime.seed.localComputers[0]!;
    const downloadableModel = localModel({
      engine: "omlx",
      fit: "unified",
      id: "qwen3-8b-downloadable",
      memory_bytes: gb(6),
      name: "Qwen3 8B Downloadable",
      pool: "unified",
      recommended: true,
      state: "absent",
    });
    const nullAvailabilityModel = {
      ...localModel({
        engine: "omlx",
        fit: "unified",
        id: "qwen3-null-avail",
        memory_bytes: gb(4),
        name: "Qwen3 Null Avail",
        pool: "unified",
        state: "absent",
      }),
      availability: null as never,
    };

    const view: LocalModelsView = {
      available: true,
      computer: {
        computer_id: computer.computer_id,
        display_name: computer.display_name,
        host: {
          arch: "arm64",
          disk_free_bytes: gb(120),
          engine_label: "oMLX",
          gpus: [],
          os_label: "macOS",
          platform: "darwin",
          ram_total_bytes: gb(24),
        },
        status: "online",
      },
      models: [modelView(downloadableModel), modelView(nullAvailabilityModel)],
      observed_at: "2026-12-08T00:00:00Z",
      pools: [memoryPool("unified", 18)],
      viewer_is_owner: true,
    };

    let actionCalls = 0;
    let resolveAction!: (response: Response) => void;

    runtime.server
      .on(
        "GET",
        "/v0/tenants/{tenantId}/local-computers/{computerId}/model-source",
        ({ params }) =>
          Response.json({
            computer_id: params.computerId,
            online: true,
            viewer_is_owner: true,
          }),
      )
      .on(
        "GET",
        "/v0/tenants/{tenantId}/local-computers/{computerId}/local-models",
        () => view,
      )
      .on(
        "POST",
        "/v0/tenants/{tenantId}/local-computers/{computerId}/local-models",
        ({ params }) =>
          Response.json(
            { action: "refresh", computer_id: params.computerId },
            { status: 202 },
          ),
      )
      .on(
        "POST",
        "/v0/tenants/{tenantId}/local-computers/{computerId}/local-models/{modelId}/actions",
        () => {
          actionCalls += 1;
          return new Promise<Response>((resolve) => {
            resolveAction = resolve;
          });
        },
      );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    await queryClient.ensureQueryData(
      localComputersQueryOptions(runtime.client, "tenant-northstar"),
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
          `/t/tenant-northstar/settings/models?computer=${encodeURIComponent(computer.computer_id)}`,
        ],
      },
    );

    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <RouterProvider router={router} />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(await screen.findByText("Qwen3 8B Downloadable")).toBeVisible();
    const downloadButton = screen.getByRole("button", { name: /^Download/ });
    // Two synchronous clicks before React Query flips pending state must send only 1 POST.
    fireEvent.click(downloadButton);
    fireEvent.click(downloadButton);
    await waitFor(() => expect(actionCalls).toBe(1));
    expect(actionCalls).toBe(1);

    resolveAction(
      Response.json(
        {
          action: "download",
          computer_id: computer.computer_id,
          model_id: downloadableModel.id,
        },
        { status: 202 },
      ),
    );
  });
});
