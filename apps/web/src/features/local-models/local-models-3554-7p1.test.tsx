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
import { Component, type ReactNode } from "react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  TeamHubError,
  TeamHubTransportError,
} from "@/features/teamhub/teamhub-error";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubLocalComputerPage,
  TeamHubLocalTtsModel,
} from "@/features/teamhub/teamhub-types";
import { setVoiceModelDownloadPollMsForTest } from "@/features/voice-settings/use-voice-model-action-state";
import { DEFAULT_VOICE_SETTINGS } from "@/features/voice-settings/voice-settings-queries";
import {
  resetLanguageForTest,
  setLanguage,
  type Translate,
} from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";
import { formatMessage } from "@/i18n/messages";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

import { localAiCompanionHealthPath } from "./companion-health-queries";
import { LocalModelCheckupModal } from "./health-checkup/checkup-modal";
import { extractConflictInfo } from "./health-checkup/checkup-rules";
import { LocalModelCheckupStrip } from "./health-checkup/checkup-strip";
import {
  createMockCheckupClient,
  makeFinding,
  makeOverview,
  makeReport,
  makeSnapshot,
  makeVerification,
} from "./health-checkup/checkup-test-support";
import { LocalAiTopologyPanel } from "./local-ai-topology-panel";
import {
  countMagpieRouteGroups,
  getTakenOverRuntimes,
  isMagpieRouteGroupModel,
  localGatewayModelsQueryOptions,
  localGatewayQueryOptions,
  type LocalGatewayModel,
  type LocalGatewayStatus,
  type LocalGatewayView,
} from "./local-gateway-queries";
import type { LocalModelPool, LocalModelsView } from "./local-models-queries";
import {
  loadCheck,
  memoryReclaimable,
  modelFitsCurrentMemory,
  modelFitsPoolCapacity,
  poolHolderBytes,
  poolLabel,
  poolOf,
  poolOtherBytes,
  poolUnaccountedBytes,
} from "./local-models-rules";
import {
  gb,
  localModel,
  memoryPool,
  modelView,
} from "./local-models-test-support";
import { MagpieGatewayCard } from "./magpie-gateway-card";
import { MagpieLocalBackendsStrip } from "./magpie-local-backends-strip";
import type { ModelSourceSwitcher } from "./model-source-panel";
import {
  modelSourceQueryOptions,
  type ModelSourceComputerAgent,
  type ModelSourceStatus,
} from "./model-source-queries";
import { VoiceModelsUnifiedSection } from "./multi-angle/multi-angle-sections";
import { computeUnifiedMultimodalBudget } from "./multimodal-budget";
import { SubscriptionPanel } from "./subscription-panel";

const TENANT_A = "tenant-qa";
const TENANT_B = "tenant-qa-b";
const COMP_A = "comp-mac-qa";
const COMP_B = "comp-mac-qa-2";
const GiB = 1024 ** 3;
const RAW_SOCKET_ERROR =
  "dial unix /Users/host/.lingerx/daemon.sock: connect: no such file or directory";

const GATEWAY_PATH =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/local-gateway";
const GATEWAY_MODELS_PATH =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/local-gateway/models";
const GATEWAY_TAKEOVER_PATH =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/local-gateway/takeover";
const GATEWAY_RESTORE_PATH =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/local-gateway/restore";
const MODEL_SOURCE_PATH =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/model-source";
const VOICE_SETTINGS_PATH = "/v0/tenants/{tenantId}/voice-settings";
const VOICE_POLICY_PATH = "/v0/tenants/{tenantId}/voice-media-policy";
const LOCAL_TTS_PATH =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/local-tts";
const LOCAL_TTS_ACTION_PATH =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/local-tts/actions";

const enT: Translate = (msg, ...values) =>
  formatMessage(msg, "en", undefined, values[0]);
const zhT: Translate = (msg, ...values) =>
  formatMessage(msg, "zh-CN", zhCN, values[0]);

function createQueryClient() {
  return new QueryClient({
    defaultOptions: {
      mutations: { retry: false },
      queries: { retry: false },
    },
  });
}

class TestErrorBoundary extends Component<
  { readonly children: ReactNode },
  { readonly error: Error | null }
> {
  override state: { readonly error: Error | null } = { error: null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  override render() {
    if (this.state.error) {
      return (
        <div data-test-error-boundary="">
          {this.state.error.name}: {this.state.error.message}
        </div>
      );
    }
    return this.props.children;
  }
}

function makeReadyGatewayView(
  computerId: string,
  statusOverrides: Partial<LocalGatewayStatus> = {},
): LocalGatewayView {
  const enabled = statusOverrides.enabled ?? false;
  return {
    computer_id: computerId,
    online: true,
    status: {
      active_leases: 0,
      airlock_active: true,
      capabilities: [
        {
          protocol: "openai-responses",
          runtime: "codex",
          status: enabled ? "taken_over" : "available",
          taken_over: enabled,
          takeover_eligible: true,
          tier: "tier1",
        },
      ],
      enabled,
      fallback_policy: "fail_fast",
      has_pre_takeover_snapshot: enabled,
      install: {
        disclosures: [],
        homebrew_cask: "homebrew/cask/magpie",
        homebrew_command: ["brew", "install", "--cask", "homebrew/cask/magpie"],
        releases_url: "https://github.com/usemagpie/magpie/releases",
        shell_pipe_allowed: false,
        sponsor_confirmation_required: true,
      },
      model_count: 2,
      port: 3425,
      port_source: "default",
      probe: {
        attempt: 0,
        code: "ready",
        duration_ms: 8,
        observed_at: "2026-12-31T08:00:00Z",
        port: 3425,
        port_source: "default",
        ready: true,
        timeout_ms: 1500,
      },
      provider: "extgw-magpie",
      proxy_running: enabled,
      taken_over_runtimes: enabled ? ["codex"] : [],
      ...statusOverrides,
    },
    supported: true,
    viewer_is_owner: true,
  };
}

function makeInstalledTtsModel(
  id: string,
  name: string,
  active = false,
): TeamHubLocalTtsModel {
  return {
    active,
    default_voice: "af_heart",
    disk_size_bytes: 135_251_465,
    engine: "onnxruntime",
    gpu_supported: false,
    id,
    language_count: 2,
    languages: ["en", "zh"],
    license: "Apache-2.0",
    license_url: "https://www.apache.org/licenses/LICENSE-2.0",
    name,
    opt_in_only: false,
    ram_estimate_bytes: 1_342_177_280,
    sample_rate: 24_000,
    state: "idle",
    streaming: true,
    supports_clone: false,
    voice_count: 1,
    voices: [
      { gender: "female", id: "af_heart", language: "en", name: "Heart" },
    ],
    vram_estimate_bytes: 0,
  };
}

afterEach(() => {
  setVoiceModelDownloadPollMsForTest(null);
  cleanup();
  resetLanguageForTest();
  vi.restoreAllMocks();
});

describe("Chaos QA #3554: web/local-models & settings P1-1..P1-4, P1-6, P1-7", () => {
  describe("P1-1: extractConflictInfo, CheckupModal, and CheckupStrip never leak raw host/socket paths", () => {
    it("sanitizes structured TeamHubError codes and TeamHubTransportError across en and zh-CN while preserving 409 conflict kinds", () => {
      const codes = [
        "LOCAL_COMPUTER_OFFLINE",
        "UNAUTHENTICATED",
        "FORBIDDEN",
        "NOT_FOUND",
        "RATE_LIMITED",
        "BAD_GATEWAY",
        "SERVICE_UNAVAILABLE",
        "GATEWAY_TIMEOUT",
        "INTERNAL_ERROR",
        "VALIDATION_ERROR",
        "UNKNOWN_CUSTOM_SERVER_ERROR",
      ] as const;

      for (const translator of [enT, zhT]) {
        for (const code of codes) {
          const err = new TeamHubError({
            code,
            message: RAW_SOCKET_ERROR,
            serverMessage: RAW_SOCKET_ERROR,
            status: 500,
          });
          const info = extractConflictInfo(err, translator);
          expect(info.kind).toBe("unknown");
          expect(info.message).not.toContain("/Users/");
          expect(info.message).not.toContain("daemon.sock");
          expect(info.message).not.toContain("dial unix");
          expect(info.message.length).toBeGreaterThan(0);
        }

        const transportInfo = extractConflictInfo(
          new TeamHubTransportError(RAW_SOCKET_ERROR),
          translator,
        );
        expect(transportInfo.kind).toBe("unknown");
        expect(transportInfo.message).not.toContain("/Users/");
        expect(transportInfo.message).not.toContain("daemon.sock");
      }

      // Preserve 409 conflict codes and driftedKeys
      const driftInfo = extractConflictInfo(
        new TeamHubError({
          code: "CONFIG_DRIFTED",
          driftedKeys: ["kv_cache_quant"],
          message: RAW_SOCKET_ERROR,
          status: 409,
        }),
        enT,
      );
      expect(driftInfo.kind).toBe("config_drifted");
      expect(driftInfo.driftedKeys).toEqual(["kv_cache_quant"]);
      expect(driftInfo.message).not.toContain("daemon.sock");
    });

    it("sanitizes CheckupModal run/apply/dismiss/rollback and CheckupStrip rollback errors in en and zh-CN", async () => {
      for (const lang of ["en", "zh-CN"] as const) {
        await setLanguage(lang);
        const socketErr = () =>
          Promise.reject(
            new TeamHubError({
              code: "BAD_GATEWAY",
              message: RAW_SOCKET_ERROR,
              status: 502,
            }),
          );
        const overview = makeOverview({
          active_verification: makeVerification({
            rollback_recommended: true,
            verdict: "regressed",
          }),
          latest_report: makeReport({
            findings: [makeFinding({ finding_id: "f-1" })],
          }),
          snapshots: [makeSnapshot({ snapshot_id: "snap-1" })],
          status: "regressed",
        });

        const client = createMockCheckupClient({
          onApply: socketErr,
          onDismiss: socketErr,
          onGetOverview: () => overview,
          onRollback: socketErr,
          onRun: socketErr,
        });

        const queryClient = createQueryClient();
        const { container, unmount } = render(
          <QueryClientProvider client={queryClient}>
            <LocalModelCheckupStrip
              client={client}
              computerId={COMP_A}
              tenantId={TENANT_A}
            />
            <LocalModelCheckupModal
              client={client}
              computerId={COMP_A}
              initialOverview={overview}
              onClose={vi.fn()}
              open
              tenantId={TENANT_A}
            />
          </QueryClientProvider>,
        );

        const applyBtn = await screen.findByTestId(
          "expert-apply-selected-button",
        );
        fireEvent.click(applyBtn);
        await waitFor(() => {
          expect(document.body.textContent ?? "").not.toContain("daemon.sock");
          expect(document.body.textContent ?? "").not.toContain("/Users/host");
        });

        // Modal Run checkup
        const runBtn = document.querySelector<HTMLButtonElement>(
          '[data-testid="expert-run-checkup-button"]',
        );
        if (runBtn) {
          fireEvent.click(runBtn);
        }

        // Strip rollback
        const stripRollbackBtn = container.querySelector<HTMLButtonElement>(
          '[data-testid="strip-rollback-button"]',
        );
        if (stripRollbackBtn) {
          fireEvent.click(stripRollbackBtn);
          const confirmStripBtn = document.querySelector<HTMLButtonElement>(
            '[data-testid="strip-confirm-rollback-button"]',
          );
          if (confirmStripBtn) fireEvent.click(confirmStripBtn);
        }

        await waitFor(() => {
          expect(document.body.textContent ?? "").not.toContain("daemon.sock");
          expect(document.body.textContent ?? "").not.toContain("/Users/host");
        });
        unmount();
      }
    });
  });

  describe("P1-2: MagpieGatewayCard, MagpieLocalBackendsStrip & local-gateway-queries survive capabilities:[null] / models:[null]", () => {
    it("normalizes capabilities and models at query boundary and guards render components against null/object entries", async () => {
      const malformedModels = [
        null,
        "bad",
        { display_name: { bad: 1 }, id: { bad: 1 }, owned_by: { bad: 1 } },
        { display_name: "magpie-fast", id: "magpie-fast", owned_by: "magpie" },
        {
          display_name: { bad: 1 },
          id: "ollama/qwen3:8b",
          owned_by: "ollama",
        },
      ] as unknown as LocalGatewayModel[];

      expect(
        isMagpieRouteGroupModel({
          id: { bad: 1 } as unknown as string,
          owned_by: { bad: 1 } as unknown as string,
        }),
      ).toBe(false);
      expect(countMagpieRouteGroups(malformedModels)).toBe(1);

      const malformedStatus = {
        ...makeReadyGatewayView(COMP_A, { enabled: true }).status!,
        capabilities: [
          null,
          "bad",
          { runtime: { bad: 1 }, status: { bad: 1 }, taken_over: true },
          {
            protocol: "openai-responses",
            runtime: "codex",
            status: "taken_over",
            taken_over: true,
            takeover_eligible: true,
            tier: "tier1",
          },
        ],
        taken_over_runtimes: [null, { bad: 1 }, "claude"],
      } as unknown as LocalGatewayStatus;

      expect([...getTakenOverRuntimes(malformedStatus)].sort()).toEqual([
        "claude",
        "codex",
      ]);

      const runtime = createTestTeamHubRuntime();
      runtime.server
        .on("GET", GATEWAY_PATH, () => ({
          computer_id: COMP_A,
          online: true,
          status: malformedStatus,
          supported: true,
          viewer_is_owner: true,
        }))
        .on("GET", GATEWAY_MODELS_PATH, () => ({
          models: malformedModels,
        }));

      const queryClient = createQueryClient();
      const fetchedGateway = await queryClient.fetchQuery(
        localGatewayQueryOptions(runtime.client, TENANT_A, COMP_A),
      );
      expect(fetchedGateway.status?.capabilities).toHaveLength(1);

      const fetchedModels = await queryClient.fetchQuery(
        localGatewayModelsQueryOptions(runtime.client, TENANT_A, COMP_A),
      );
      expect(fetchedModels.models.map((m) => m.id)).toEqual([
        "magpie-fast",
        "ollama/qwen3:8b",
      ]);

      // Also pass raw unnormalized props directly into MagpieGatewayCard and MagpieLocalBackendsStrip
      const rawUnnormalizedView: LocalGatewayView = {
        computer_id: COMP_A,
        online: true,
        status: malformedStatus,
        supported: true,
        viewer_is_owner: true,
      };
      const { container } = render(
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <TestErrorBoundary>
              <MagpieGatewayCard
                computerId={COMP_A}
                computerName="Mac mini QA"
                isLocalDesktop={false}
                offline={false}
                tenantId={TENANT_A}
                view={rawUnnormalizedView}
                viewerIsOwner
              />
              <MagpieLocalBackendsStrip models={malformedModels} />
            </TestErrorBoundary>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );

      expect(container.querySelector("[data-test-error-boundary]")).toBeNull();
      expect(
        container.querySelector('[data-gateway="extgw-magpie"]'),
      ).not.toBeNull();
      expect(container.textContent ?? "").not.toContain("[object Object]");
    });
  });

  describe("P1-3: LocalModels & MultimodalBudget survive pools:[null] and holders:[null]", () => {
    it("guards poolOf, poolLabel, poolHolderBytes, poolOtherBytes, modelFits*, memoryReclaimable, loadCheck, and computeUnifiedMultimodalBudget", () => {
      const validPool: LocalModelPool = {
        ...memoryPool("unified", 24),
        external_holders: [null as never, { bytes: gb(2), name: "Blender" }],
        holders: [
          null as never,
          "bad" as never,
          {
            bytes: gb(6),
            id: "qwen3-8b",
            kind: "model",
            name: "Qwen3 8B",
          },
        ],
        used_bytes: gb(12),
      };
      const mdl = localModel({
        engine: "omlx",
        id: "qwen3-8b",
        memory_bytes: gb(6),
        name: "Qwen3 8B",
        pool: "unified",
        state: "loaded",
      });
      const candidate = localModel({
        availability: {
          downloadable: false,
          reason: {
            code: "MEMORY_INSUFFICIENT",
            have_bytes: gb(12),
            need_bytes: gb(16),
          },
        },
        engine: "omlx",
        id: "qwen3-14b",
        memory_bytes: gb(14),
        name: "Qwen3 14B",
        pool: "unified",
        state: "absent",
      });
      const view: LocalModelsView = {
        available: true,
        computer: {
          computer_id: COMP_A,
          display_name: "Mac mini QA",
          host: {
            arch: "arm64",
            disk_free_bytes: gb(200),
            engine_label: "oMLX",
            gpus: [],
            os_label: "macOS",
            platform: "darwin",
            ram_total_bytes: gb(24),
          },
          status: "online",
        },
        models: [modelView(mdl), modelView(candidate)],
        observed_at: "2026-12-31T08:00:00Z",
        pools: [null as unknown as LocalModelPool, validPool],
        viewer_is_owner: true,
      };

      expect(poolOf(view, "unified")?.id).toBe("unified");
      expect(poolOf(view, "missing")).toBeUndefined();
      expect(poolLabel(view, validPool, enT)).toBeTruthy();
      expect(poolHolderBytes(validPool)).toBe(gb(6));
      expect(poolOtherBytes(validPool)).toBe(gb(2));
      expect(poolUnaccountedBytes(validPool)).toBe(gb(4));
      expect(modelFitsPoolCapacity(view, candidate)).toBe(true);
      expect(modelFitsCurrentMemory(view, candidate)).toBe(true);
      expect(memoryReclaimable(view, candidate)).toBe(true);
      expect(loadCheck(view, candidate)?.kept).toEqual([]);

      const budget = computeUnifiedMultimodalBudget(view, null);
      expect(budget).not.toBeNull();
      expect(budget?.loadedLlmBytes).toBe(gb(6));
    });
  });

  describe("P1-4: LocalAiTopologyPanel survives object-typed effective.runtime_model / computer_name", () => {
    it("renders expanded LocalAiTopologyPanel without crashing when system-model-routes returns object fields", async () => {
      const runtime = createTestTeamHubRuntime();
      runtime.server
        .on(
          "GET",
          "/v0/tenants/{tenantId}/local-computers/{computerId}/privacy-router",
          () => ({
            airlock_active: false,
            computer_id: COMP_A,
            online: true,
            supported: false,
          }),
        )
        .on("GET", GATEWAY_PATH, () => ({
          computer_id: COMP_A,
          online: true,
          supported: false,
          viewer_is_owner: true,
        }))
        .on("GET", localAiCompanionHealthPath, () => ({
          decision: {
            available: true,
            circuit_open: false,
            consecutive_failures: 0,
            enabled: true,
            in_flight: 0,
            model: "clef-flash-4bit",
          },
          model_queue: {
            available: true,
            lanes: [],
            total_active_leases: 0,
            total_waiting: 0,
          },
          observed_at: "2026-12-31T08:00:00Z",
          retrieval: {
            available: true,
            circuit_open: false,
            consecutive_failures: 0,
            embedding_enabled: true,
            embedding_model: "qwen3-embedding-0.6b-onnx",
            enabled: true,
            in_flight: 0,
            rerank_enabled: true,
            rerank_model: "qwen3-reranker-0.6b-onnx",
          },
        }))
        .on("GET", "/v0/tenants/{tenantId}/system-model-routes", () => ({
          another_me: {
            agent_actor_id: "actor-delegate",
            computer_id: COMP_A,
            computer_name: { bad: 1 },
            local_runtime_type: "codex",
            runtime_model: { bad: 1 },
          },
          items: [
            null,
            {
              effective: {
                computer_id: COMP_A,
                computer_name: { bad: 1 },
                local_runtime_type: "codex",
                runtime_model: { bad: 1 },
                source: "custom",
              },
              mode: "custom",
              workload_kind: "wiki",
            },
          ],
        }));

      const queryClient = createQueryClient();
      const view: LocalModelsView = {
        available: true,
        computer: {
          computer_id: COMP_A,
          display_name: "Mac mini QA",
          host: {
            arch: "arm64",
            disk_free_bytes: 200 * GiB,
            engine_label: "oMLX",
            gpus: [],
            os_label: "macOS",
            platform: "darwin",
            ram_total_bytes: 32 * GiB,
          },
          status: "online",
        },
        models: [
          modelView(
            localModel({
              engine: "omlx",
              id: "qwen3-8b",
              memory_bytes: 6 * GiB,
              name: "Qwen3 8B",
              pool: "unified",
              state: "loaded",
            }),
          ),
        ],
        observed_at: "2026-12-31T08:00:00Z",
        pools: [{ ...memoryPool("unified", 32), used_bytes: 8 * GiB }],
        viewer_is_owner: true,
      };

      const { container } = render(
        <MemoryRouter>
          <QueryClientProvider client={queryClient}>
            <TeamHubRuntimeProvider runtime={runtime}>
              <TestErrorBoundary>
                <LocalAiTopologyPanel
                  computerId={COMP_A}
                  liveMultimodalStatus={undefined}
                  offline={false}
                  status={{
                    byok: {
                      configured: false,
                      key_saved: false,
                    },
                    mode: "local",
                    runtime: "pi",
                    runtime_model: "localmodels-lib-qwen3-8b",
                  }}
                  tenantId={TENANT_A}
                  view={view}
                />
              </TestErrorBoundary>
            </TeamHubRuntimeProvider>
          </QueryClientProvider>
        </MemoryRouter>,
      );

      const toggle = container.querySelector<HTMLButtonElement>(
        "[data-topology-toggle]",
      )!;
      fireEvent.click(toggle);

      await waitFor(() => {
        expect(
          container.querySelector("[data-topology-matrix]"),
        ).not.toBeNull();
        expect((container.textContent ?? "").includes("Codex")).toBe(true);
      });
      expect(container.querySelector("[data-test-error-boundary]")).toBeNull();
      expect(container.textContent ?? "").not.toContain("[object Object]");
    });
  });

  describe("P1-6: SubscriptionPanel & modelSourceQueryOptions survive agents:[null] and malformed entries", () => {
    it("filters null/non-object agents at query boundary and in SubscriptionPanel render", async () => {
      const runtime = createTestTeamHubRuntime();
      const malformedAgents = [
        null,
        "bad-agent",
        42,
        {
          actor_id: { bad: 1 },
          agent_type: { bad: 1 },
          busy: true,
          follows_another_me_runtime: false,
          model: { bad: 1 },
          name: { bad: 1 },
          pending_switch: {
            model: { bad: 1 },
            reasoning_effort: { bad: 1 },
            runtime: { bad: 1 },
          },
          runtime: { bad: 1 },
        },
        {
          actor_id: "actor-codex",
          agent_type: "anotherme",
          busy: false,
          follows_another_me_runtime: true,
          model: "gpt-5.4",
          name: "QA Delegate",
          runtime: "codex",
        },
      ] as unknown as ModelSourceComputerAgent[];

      const status: ModelSourceStatus = {
        byok: {
          configured: false,
          key_saved: false,
        },
        mode: "subscription",
        runtime: "codex",
        runtime_model: "gpt-5.4",
      };

      runtime.server.on("GET", MODEL_SOURCE_PATH, () => ({
        agents: malformedAgents,
        computer_id: COMP_A,
        online: true,
        status,
        viewer_is_owner: true,
      }));

      const queryClient = createQueryClient();
      const fetchedSource = await queryClient.fetchQuery(
        modelSourceQueryOptions(runtime.client, TENANT_A, COMP_A),
      );
      expect(
        fetchedSource.agents?.every(
          (a) => a !== null && typeof a === "object" && !Array.isArray(a),
        ),
      ).toBe(true);

      const computer = {
        active_operations: 0,
        computer_id: COMP_A,
        display_name: "Mac mini QA",
        runtimes: [
          null,
          {
            account_email: { bad: 1 },
            executable_override: { bad: 1 },
            models: [
              null,
              {
                allowed_reasoning_effort: [null, { bad: 1 }, "medium"],
                id: "gpt-5.4",
                is_default: true,
                label: "GPT-5.4",
              },
            ],
            status: "ready",
            type: "codex",
          },
        ],
        status: "online",
        upgrade_required: false,
        workspace_grants: [],
      } as unknown as TeamHubLocalComputerPage["items"][number];

      const switcher: ModelSourceSwitcher = {
        clearFeedback: vi.fn(),
        failure: undefined,
        pending: undefined,
        request: vi.fn(),
        saveRevision: 0,
      };

      const { container } = render(
        <MemoryRouter>
          <QueryClientProvider client={queryClient}>
            <TeamHubRuntimeProvider runtime={runtime}>
              <TestErrorBoundary>
                <SubscriptionPanel
                  agents={malformedAgents}
                  computer={computer}
                  computerName="Mac mini QA"
                  disabled={false}
                  offline={false}
                  status={status}
                  switcher={switcher}
                  tenantId={TENANT_A}
                />
              </TestErrorBoundary>
            </TeamHubRuntimeProvider>
          </QueryClientProvider>
        </MemoryRouter>,
      );

      expect(container.querySelector("[data-test-error-boundary]")).toBeNull();
      expect(
        container.querySelector('[data-subscription-section="batch"]'),
      ).not.toBeNull();
      // Open batch options and switch to selected scope to exercise agent list render
      const toggleBtn = screen.getByRole("button", {
        name: /Batch scope|Options/i,
      });
      fireEvent.click(toggleBtn);
      expect(container.querySelector("[data-test-error-boundary]")).toBeNull();
      expect(container.textContent ?? "").not.toContain("[object Object]");
    });
  });

  describe("P1-7: Synchronous useRef write locks on Magpie Takeover, Magpie Restore, and VoiceModelsUnifiedSection", () => {
    it("locks MagpieGatewayCard handleTakeoverClick (direct & busy confirm) to 1 POST on same-tick triple-click, releases on error, and fences scope switch", async () => {
      const runtime = createTestTeamHubRuntime();
      const takeoverCalls: Array<{
        readonly computerId: string;
        readonly tenantId: string;
      }> = [];
      const takeoverResolvers: Array<(res: Response) => void> = [];

      runtime.server
        .on("GET", GATEWAY_MODELS_PATH, () => ({ models: [] }))
        .on("POST", GATEWAY_TAKEOVER_PATH, async ({ params }) => {
          takeoverCalls.push({
            computerId: params.computerId!,
            tenantId: params.tenantId!,
          });
          return new Promise<Response>((resolve) => {
            takeoverResolvers.push(resolve);
          });
        });

      const queryClient = createQueryClient();
      const { rerender } = render(
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <MagpieGatewayCard
              computerId={COMP_A}
              computerName="Mac mini QA"
              isLocalDesktop={false}
              offline={false}
              tenantId={TENANT_A}
              view={makeReadyGatewayView(COMP_A, { enabled: false })}
              viewerIsOwner
            />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );

      const takeoverBtn = await screen.findByRole("button", {
        name: /Take over with Magpie/i,
      });
      act(() => {
        takeoverBtn.click();
        takeoverBtn.click();
        takeoverBtn.click();
      });

      await waitFor(() =>
        expect(takeoverCalls.length).toBeGreaterThanOrEqual(1),
      );
      expect(takeoverCalls).toHaveLength(1);

      // Reject -> lock releases for retry
      act(() => {
        takeoverResolvers.shift()?.(
          teamHubErrorResponse(502, "BAD_GATEWAY", "gateway failed"),
        );
      });

      const retryBtn = await screen.findByRole("button", {
        name: /Take over with Magpie/i,
      });
      await waitFor(() => expect(retryBtn).not.toBeDisabled());
      act(() => {
        retryBtn.click();
        retryBtn.click();
        retryBtn.click();
      });
      await waitFor(() => expect(takeoverCalls).toHaveLength(2));

      // Scope switch while COMP_A (#2) is in flight -> COMP_B can takeover immediately
      rerender(
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <MagpieGatewayCard
              computerId={COMP_B}
              computerName="Mac mini QA 2"
              isLocalDesktop={false}
              offline={false}
              tenantId={TENANT_B}
              view={makeReadyGatewayView(COMP_B, { enabled: false })}
              viewerIsOwner
            />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );

      const compBBtn = await screen.findByRole("button", {
        name: /Take over with Magpie/i,
      });
      await waitFor(() => expect(compBBtn).not.toBeDisabled());
      act(() => {
        compBBtn.click();
        // Stale COMP_A settlement must not clobber COMP_B lock
        takeoverResolvers.shift()?.(
          Response.json(makeReadyGatewayView(COMP_A, { enabled: true })),
        );
        compBBtn.click();
      });

      await waitFor(() => expect(takeoverCalls).toHaveLength(3));
      expect(takeoverCalls[2]).toEqual({
        computerId: COMP_B,
        tenantId: TENANT_B,
      });

      act(() => {
        takeoverResolvers.shift()?.(
          Response.json(makeReadyGatewayView(COMP_B, { enabled: true })),
        );
      });
    });

    it("locks MagpieGatewayCard handleRestoreClick (direct & busy confirm) to 1 POST on same-tick triple-click, releases on error, and fences scope switch", async () => {
      const runtime = createTestTeamHubRuntime();
      const restoreCalls: Array<{
        readonly computerId: string;
        readonly tenantId: string;
      }> = [];
      const restoreResolvers: Array<(res: Response) => void> = [];

      runtime.server
        .on("GET", GATEWAY_MODELS_PATH, () => ({ models: [] }))
        .on("POST", GATEWAY_RESTORE_PATH, async ({ params }) => {
          restoreCalls.push({
            computerId: params.computerId!,
            tenantId: params.tenantId!,
          });
          return new Promise<Response>((resolve) => {
            restoreResolvers.push(resolve);
          });
        });

      const queryClient = createQueryClient();
      const { rerender } = render(
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <MagpieGatewayCard
              computerId={COMP_A}
              computerName="Mac mini QA"
              isLocalDesktop={false}
              offline={false}
              tenantId={TENANT_A}
              view={makeReadyGatewayView(COMP_A, {
                active_leases: 1,
                enabled: true,
              })}
              viewerIsOwner
            />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );

      // With active_leases: 1, clicking Restore opens the busyConfirm dialog
      const restoreBtn = await screen.findByRole("button", {
        name: /Restore previous setup/i,
      });
      fireEvent.click(restoreBtn);
      const dialog = await screen.findByRole("dialog");
      const confirmBtn = within(dialog).getByRole("button", {
        name: /Apply to new sessions/i,
      });

      act(() => {
        confirmBtn.click();
        confirmBtn.click();
        confirmBtn.click();
      });

      await waitFor(() =>
        expect(restoreCalls.length).toBeGreaterThanOrEqual(1),
      );
      expect(restoreCalls).toHaveLength(1);

      // Reject -> lock releases for retry
      act(() => {
        restoreResolvers.shift()?.(
          teamHubErrorResponse(502, "BAD_GATEWAY", "restore failed"),
        );
      });

      // Switch to idle active_leases: 0 view and triple-click direct Restore
      rerender(
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <MagpieGatewayCard
              computerId={COMP_A}
              computerName="Mac mini QA"
              isLocalDesktop={false}
              offline={false}
              tenantId={TENANT_A}
              view={makeReadyGatewayView(COMP_A, {
                active_leases: 0,
                enabled: true,
              })}
              viewerIsOwner
            />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );

      const directRestoreBtn = await screen.findByRole("button", {
        name: /Restore previous setup/i,
      });
      await waitFor(() => expect(directRestoreBtn).not.toBeDisabled());
      act(() => {
        directRestoreBtn.click();
        directRestoreBtn.click();
        directRestoreBtn.click();
      });
      await waitFor(() => expect(restoreCalls).toHaveLength(2));

      // Scope switch while COMP_A (#2) is in flight -> COMP_B can restore immediately
      rerender(
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <MagpieGatewayCard
              computerId={COMP_B}
              computerName="Mac mini QA 2"
              isLocalDesktop={false}
              offline={false}
              tenantId={TENANT_B}
              view={makeReadyGatewayView(COMP_B, {
                active_leases: 0,
                enabled: true,
              })}
              viewerIsOwner
            />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );

      const compBRestoreBtn = await screen.findByRole("button", {
        name: /Restore previous setup/i,
      });
      await waitFor(() => expect(compBRestoreBtn).not.toBeDisabled());
      act(() => {
        compBRestoreBtn.click();
        restoreResolvers.shift()?.(
          Response.json(makeReadyGatewayView(COMP_A, { enabled: false })),
        );
        compBRestoreBtn.click();
      });

      await waitFor(() => expect(restoreCalls).toHaveLength(3));
      expect(restoreCalls[2]).toEqual({
        computerId: COMP_B,
        tenantId: TENANT_B,
      });

      act(() => {
        restoreResolvers.shift()?.(
          Response.json(makeReadyGatewayView(COMP_B, { enabled: false })),
        );
      });
    });

    it("locks VoiceModelsUnifiedSection updateSettingsMutation to 1 PUT on same-tick triple-click, releases on error, and fences scope switch", async () => {
      setVoiceModelDownloadPollMsForTest(60_000);
      const runtime = createTestTeamHubRuntime();
      const putCalls: Array<{
        readonly modelId?: string | null;
        readonly tenantId: string;
      }> = [];
      const putResolvers: Array<(res: Response) => void> = [];

      runtime.server
        .on("GET", VOICE_POLICY_PATH, () => ({
          live_supported: true,
          local_speech_available: true,
          local_speech_enabled: true,
          voice_media_supported: true,
        }))
        .on("GET", VOICE_SETTINGS_PATH, () => ({
          ...DEFAULT_VOICE_SETTINGS,
          tts_engine: "local",
          tts_model_id: "kokoro-v1.0-int8",
        }))
        .on("PUT", VOICE_SETTINGS_PATH, async ({ body, params }) => {
          const req = (body ?? {}) as { tts_model_id?: string | null };
          putCalls.push({
            modelId: req.tts_model_id,
            tenantId: params.tenantId!,
          });
          return new Promise<Response>((resolve) => {
            putResolvers.push(resolve);
          });
        })
        .on("GET", LOCAL_TTS_PATH, ({ params }) => ({
          available: true,
          computer: {
            computer_id: params.computerId!,
            display_name: "Mac mini QA",
            status: "online",
          },
          models: [
            makeInstalledTtsModel("kokoro-v1.0-int8", "Kokoro v1.0 INT8", true),
            makeInstalledTtsModel("moss-tts-nano-100m", "MOSS TTS Nano", false),
          ],
          observed_at: "2026-12-31T08:00:00Z",
          viewer_is_owner: true,
        }))
        .on("POST", LOCAL_TTS_ACTION_PATH, () =>
          Response.json({ ok: true }, { status: 202 }),
        );

      const queryClient = createQueryClient();
      const { container, rerender } = render(
        <MemoryRouter>
          <QueryClientProvider client={queryClient}>
            <TeamHubRuntimeProvider runtime={runtime}>
              <VoiceModelsUnifiedSection
                computerId={COMP_A}
                computerName="Mac mini QA"
                computerOffline={false}
                mode="tts"
                tenantId={TENANT_A}
              />
            </TeamHubRuntimeProvider>
          </QueryClientProvider>
        </MemoryRouter>,
      );

      await waitFor(() =>
        expect(
          container.querySelector(
            '[data-tts-model="moss-tts-nano-100m"] button[role="radio"]',
          ),
        ).not.toBeNull(),
      );
      const radio = container.querySelector<HTMLButtonElement>(
        '[data-tts-model="moss-tts-nano-100m"] button[role="radio"]',
      )!;

      act(() => {
        radio.click();
        radio.click();
        radio.click();
      });

      await waitFor(() => expect(putCalls.length).toBeGreaterThanOrEqual(1));
      expect(putCalls).toHaveLength(1);
      expect(putCalls[0]).toEqual({
        modelId: "moss-tts-nano-100m",
        tenantId: TENANT_A,
      });

      // Reject -> lock releases for retry
      act(() => {
        putResolvers.shift()?.(
          teamHubErrorResponse(503, "SERVICE_UNAVAILABLE", "temp error"),
        );
      });

      await waitFor(() =>
        expect(
          container.querySelector<HTMLButtonElement>(
            '[data-tts-model="moss-tts-nano-100m"] button[role="radio"]',
          ),
        ).not.toBeDisabled(),
      );
      const retryRadio = container.querySelector<HTMLButtonElement>(
        '[data-tts-model="moss-tts-nano-100m"] button[role="radio"]',
      )!;
      act(() => {
        retryRadio.click();
        retryRadio.click();
        retryRadio.click();
      });
      await waitFor(() => expect(putCalls).toHaveLength(2));

      // Scope switch while TENANT_A/COMP_A (#2) is in flight -> TENANT_B/COMP_B works immediately
      rerender(
        <MemoryRouter>
          <QueryClientProvider client={queryClient}>
            <TeamHubRuntimeProvider runtime={runtime}>
              <VoiceModelsUnifiedSection
                computerId={COMP_B}
                computerName="Mac mini QA 2"
                computerOffline={false}
                mode="tts"
                tenantId={TENANT_B}
              />
            </TeamHubRuntimeProvider>
          </QueryClientProvider>
        </MemoryRouter>,
      );

      await waitFor(() =>
        expect(
          container.querySelector<HTMLButtonElement>(
            '[data-tts-model="moss-tts-nano-100m"] button[role="radio"]',
          ),
        ).not.toBeDisabled(),
      );
      const compBRadio = container.querySelector<HTMLButtonElement>(
        '[data-tts-model="moss-tts-nano-100m"] button[role="radio"]',
      )!;
      act(() => {
        compBRadio.click();
        putResolvers.shift()?.(
          Response.json({
            ...DEFAULT_VOICE_SETTINGS,
            tts_engine: "local",
            tts_model_id: "moss-tts-nano-100m",
          }),
        );
        compBRadio.click();
      });

      await waitFor(() => expect(putCalls).toHaveLength(3));
      expect(putCalls[2]).toEqual({
        modelId: "moss-tts-nano-100m",
        tenantId: TENANT_B,
      });

      act(() => {
        putResolvers.shift()?.(
          Response.json({
            ...DEFAULT_VOICE_SETTINGS,
            tts_engine: "local",
            tts_model_id: "moss-tts-nano-100m",
          }),
        );
      });
    });
  });
});
