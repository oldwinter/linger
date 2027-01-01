import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from "@testing-library/react";
import { Component, type ReactNode, Suspense } from "react";
import { createMemoryRouter, MemoryRouter, RouterProvider } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { localComputersQueryOptions } from "@/features/local-computer/local-computer-queries";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { resetLanguageForTest, setLanguage, translate } from "@/i18n/language";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

import {
  formatByokFullUrl,
  initialByokDraft,
  savedEndpoint,
} from "./byok-endpoint";
import { ByokPanel } from "./byok-panel";
import { resolveByokDisplayLabel } from "./locmodel-ux-lingerx/byok-alias-helpers";
import { ModelsPage } from "./local-models-page";
import { labView } from "./local-models-test-support";
import {
  activeSourceLabel,
  type ModelSourceSwitcher,
  useModelSourceSwitch,
} from "./model-source-panel";
import {
  listByokModels,
  modelSourceQueryKey,
  modelSourceQueryOptions,
  normalizeModelSourceView,
  parseModelSourceView,
  switchModelSource,
  testByokEndpoint,
  type ModelSourceStatus,
  type ModelSourceView,
} from "./model-source-queries";
import { formatSubscriptionNotice } from "./subscription-notice";

const TENANT_A = "tenant-qa";
const TENANT_B = "tenant-qa-b";
const COMP_A = "comp-mac-qa";
const COMP_B = "comp-mac-qa-2";

const MODEL_SOURCE_PATH =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/model-source";
const MODEL_SOURCE_TEST_PATH =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/model-source/test";
const MODEL_SOURCE_MODELS_PATH =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/model-source/models";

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

function makeSwitcher(): ModelSourceSwitcher {
  return {
    clearFeedback: vi.fn(),
    failure: undefined,
    pending: undefined,
    request: vi.fn(),
    saveRevision: 0,
  };
}

function makeSavedByokStatus(): ModelSourceStatus {
  return {
    byok: {
      base_url: "https://api.example.com",
      configured: true,
      display_name: "QA Gateway",
      endpoint: "/chat/completions",
      key_saved: true,
      model_id: "gpt-4o-mini",
      path: "/v1",
      protocol: "openai-chat",
    },
    byok_display_name_supported: true,
    direct_pi: true,
    mode: "byok",
    runtime: "pi",
    runtime_model: "localmodels-byok/gpt-4o-mini",
  };
}

afterEach(() => {
  cleanup();
  resetLanguageForTest();
  vi.restoreAllMocks();
});

describe("Chaos QA #3589 P1-4, P1-6: model-source normalization, ByokPanel locks", () => {
  describe("P1-4: Uniform normalization across GET/POST /model-source* closes all 6 crash payloads", () => {
    it("handles all 6 exact #3589 malformed payloads without hitting RenderErrorBoundary", async () => {
      const runtime = createTestTeamHubRuntime();

      // Payload 1 & 5 & 6 helpers
      const badByokView = {
        agents: [null],
        computer_id: COMP_A,
        online: true,
        status: {
          byok: {
            base_url: { bad: 1 },
            configured: true,
            display_name: { bad: 1 },
            endpoint: { bad: 1 },
            key_saved: true,
            model_id: { bad: 1 },
            path: { bad: 1 },
          },
          mode: "byok",
          runtime: { bad: 1 },
          runtime_model: { bad: 1 },
        },
        viewer_is_owner: true,
      } as unknown as ModelSourceView;

      // Consumer direct guards (even if passed unnormalized)
      expect(
        resolveByokDisplayLabel(badByokView.status?.byok, "fallback"),
      ).toBe("fallback");
      expect(formatByokFullUrl(badByokView.status?.byok)).toBe("");
      expect(
        formatSubscriptionNotice({ bad: 1 } as unknown as string, translate),
      ).toBeTruthy();

      const badSelfHostedStatus = {
        byok: { configured: false, key_saved: false },
        mode: "local",
        runtime: "pi",
        runtime_model: "",
        self_hosted: { active: true, audio: false, endpoint: null, kit: false },
      } as unknown as ModelSourceStatus;
      expect(savedEndpoint(badSelfHostedStatus, true)).toEqual({
        configured: false,
        key_saved: false,
      });
      expect(activeSourceLabel(badSelfHostedStatus, translate)).toBeTruthy();

      // Payload 1: GET /model-source malformed byok
      runtime.server
        .on("GET", MODEL_SOURCE_PATH, () => badByokView)
        // Payload 2: POST /model-source/models with null + object id/capabilities
        .on("POST", MODEL_SOURCE_MODELS_PATH, () => ({
          detected_backend: "ollama",
          models: [
            null,
            {
              capabilities: [{ bad: 1 }],
              id: { bad: 1 },
              state: "loaded",
            },
            {
              build_info: { bad: 1 },
              capabilities: [{ bad: 1 }, "tools"],
              id: "gpt-4o-mini",
              state: "loaded",
            },
          ],
          url: "https://api.example.com/v1/models",
        }))
        // Payload 3: POST /model-source/test with object model_info fields
        .on("POST", MODEL_SOURCE_TEST_PATH, () => ({
          context_window: 8192,
          detected_backend: "llamacpp",
          model_id: "gpt-4o-mini",
          model_info: {
            build_info: { bad: 1 },
            capabilities: [{ bad: 1 }, "vision"],
            expires_at: { bad: 1 },
            id: { bad: 1 },
            state: "loaded",
          },
          ok: true,
          protocol: "openai-chat",
          url: "https://api.example.com/v1/chat/completions",
        }))
        // Payload 4: POST /model-source returning object runtime_model + deferred_agents:[null]
        .on("POST", MODEL_SOURCE_PATH, () => ({
          computer_id: COMP_A,
          deferred_agents: [null, { name: { bad: 1 } }],
          online: true,
          skipped_agents: [null],
          status: {
            byok: { configured: false, key_saved: false },
            mode: "subscription",
            runtime: "claude",
            runtime_model: { bad: 1 },
          },
          updated_agent_count: 1,
          viewer_is_owner: true,
        }));

      const queryClient = createQueryClient();
      const fetched = await queryClient.fetchQuery(
        modelSourceQueryOptions(runtime.client, TENANT_A, COMP_A),
      );
      expect(fetched.status?.byok.base_url).toBeUndefined();
      expect(fetched.status?.byok.model_id).toBeUndefined();
      expect(fetched.status?.runtime).toBe("");

      const normalizedSelfHosted = normalizeModelSourceView({
        computer_id: COMP_A,
        online: true,
        status: badSelfHostedStatus,
        viewer_is_owner: true,
      });
      expect(normalizedSelfHosted.status?.self_hosted?.endpoint).toEqual({
        configured: false,
        key_saved: false,
      });

      const listed = await listByokModels(runtime.client, TENANT_A, COMP_A, {
        base_url: "https://api.example.com",
        endpoint: "/chat/completions",
        path: "/v1",
        protocol: "openai-chat",
      });
      expect(listed.models).toHaveLength(1);
      expect(listed.models[0]?.id).toBe("gpt-4o-mini");
      expect(listed.models[0]?.capabilities).toEqual(["tools"]);
      expect(listed.models[0]?.build_info).toBeUndefined();

      const tested = await testByokEndpoint(runtime.client, TENANT_A, COMP_A, {
        byok: {
          base_url: "https://api.example.com",
          endpoint: "/chat/completions",
          model_id: "gpt-4o-mini",
          path: "/v1",
          protocol: "openai-chat",
        },
      });
      expect(tested.model_info?.id).toBe("gpt-4o-mini");
      expect(tested.model_info?.capabilities).toEqual(["vision"]);
      expect(tested.model_info?.build_info).toBeUndefined();

      const switched = await switchModelSource(
        runtime.client,
        TENANT_A,
        COMP_A,
        { mode: "subscription", runtime: "claude" },
      );
      expect(switched.status?.runtime_model).toBe("");
      expect(switched.deferred_agents).toEqual([]);

      // Render ByokPanel and exercise POST /model-source/models + POST /model-source/test
      const savedStatus = makeSavedByokStatus();
      const { container } = render(
        <MemoryRouter>
          <QueryClientProvider client={queryClient}>
            <TeamHubRuntimeProvider runtime={runtime}>
              <TestErrorBoundary>
                <ByokPanel
                  computerId={COMP_A}
                  disabled={false}
                  draft={initialByokDraft(savedStatus, false)}
                  onDraftChange={vi.fn()}
                  status={savedStatus}
                  switcher={makeSwitcher()}
                  tenantId={TENANT_A}
                />
              </TestErrorBoundary>
            </TeamHubRuntimeProvider>
          </QueryClientProvider>
        </MemoryRouter>,
      );

      fireEvent.click(screen.getByRole("button", { name: "List models" }));
      fireEvent.click(screen.getByRole("button", { name: "Test" }));
      await waitFor(() => {
        expect(
          container.querySelector('[data-byok-model-detail="gpt-4o-mini"]'),
        ).not.toBeNull();
      });
      expect(container.querySelector("[data-test-error-boundary]")).toBeNull();
      expect(container.textContent ?? "").not.toContain("[object Object]");

      // Also render useModelSourceSwitch with Payload 4 so switchedNotice renders cleanly.
      function SwitchHarness() {
        const { feedback, switcher } = useModelSourceSwitch({
          computerId: COMP_A,
          computerName: "Mac mini QA",
          currentStatus: savedStatus,
          tenantId: TENANT_A,
        });
        return (
          <div>
            <button
              onClick={() =>
                switcher.request({ mode: "subscription", runtime: "claude" })
              }
              type="button"
            >
              Trigger switch
            </button>
            {feedback}
          </div>
        );
      }

      const { container: switchContainer } = render(
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <TestErrorBoundary>
              <SwitchHarness />
            </TestErrorBoundary>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );

      fireEvent.click(screen.getByRole("button", { name: "Trigger switch" }));
      await waitFor(() => {
        expect(switchContainer.textContent ?? "").toContain("Claude");
      });
      expect(
        switchContainer.querySelector("[data-test-error-boundary]"),
      ).toBeNull();
      expect(switchContainer.textContent ?? "").not.toContain(
        "[object Object]",
      );
    });

    it("rejects empty/null/non-object POST /model-source switch responses without crashing, poisoning cache, or showing false success, and allows retry", async () => {
      const runtime = createTestTeamHubRuntime();
      const responses: Array<() => Response> = [
        () => Response.json(null, { status: 200 }),
        () => new Response(null, { status: 204 }),
        () => Response.json(["unexpected"], { status: 200 }),
        () => Response.json({}, { status: 200 }),
        () =>
          Response.json({
            computer_id: COMP_A,
            online: true,
            status: {
              byok: { configured: false, key_saved: false },
              mode: "subscription",
              runtime: "claude",
              runtime_model: "",
            },
            updated_agent_count: 1,
            viewer_is_owner: true,
          }),
      ];
      let attempt = 0;
      runtime.server.on("POST", MODEL_SOURCE_PATH, () => {
        const factory = responses[attempt] ?? responses[responses.length - 1]!;
        attempt += 1;
        return factory();
      });

      const queryClient = createQueryClient();
      const existingView: ModelSourceView = {
        computer_id: COMP_A,
        online: true,
        status: makeSavedByokStatus(),
        viewer_is_owner: true,
      };
      queryClient.setQueryData(
        modelSourceQueryKey(TENANT_A, COMP_A),
        existingView,
      );
      const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries");
      const onSwitched = vi.fn();

      function EmptySwitchHarness() {
        const { feedback, switcher } = useModelSourceSwitch({
          computerId: COMP_A,
          computerName: "Mac mini QA",
          currentStatus: makeSavedByokStatus(),
          onSwitched,
          tenantId: TENANT_A,
        });
        return (
          <div>
            <button
              onClick={() =>
                switcher.request({ mode: "subscription", runtime: "claude" })
              }
              type="button"
            >
              Trigger switch
            </button>
            <output data-testid="switch-failure">
              {switcher.failure ?? ""}
            </output>
            <output data-testid="switch-rev">{switcher.saveRevision}</output>
            {feedback}
          </div>
        );
      }

      const { container } = render(
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <TestErrorBoundary>
              <EmptySwitchHarness />
            </TestErrorBoundary>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );

      const triggerBtn = screen.getByRole("button", { name: "Trigger switch" });

      for (const expectedAttempts of [1, 2, 3, 4]) {
        invalidateSpy.mockClear();
        fireEvent.click(triggerBtn);
        await waitFor(() => {
          expect(attempt).toBe(expectedAttempts);
          expect(screen.getByTestId("switch-failure").textContent).not.toBe("");
        });
        expect(
          container.querySelector("[data-test-error-boundary]"),
        ).toBeNull();
        expect(screen.getByTestId("switch-rev")).toHaveTextContent("0");
        expect(onSwitched).not.toHaveBeenCalled();
        expect(container.textContent ?? "").not.toContain("Agents now use");
        expect(container.textContent ?? "").not.toContain("Switched.");
        expect(
          queryClient.getQueryData(modelSourceQueryKey(TENANT_A, COMP_A)),
        ).toEqual(existingView);
        expect(
          invalidateSpy.mock.calls.some(
            (args) =>
              JSON.stringify(args[0]?.queryKey) ===
              JSON.stringify(modelSourceQueryKey(TENANT_A, COMP_A)),
          ),
        ).toBe(true);
      }

      // 5th attempt returns valid ModelSourceView -> retry succeeds cleanly.
      fireEvent.click(triggerBtn);
      await waitFor(() => {
        expect(screen.getByTestId("switch-rev")).toHaveTextContent("1");
      });
      expect(container.querySelector("[data-test-error-boundary]")).toBeNull();
      expect(onSwitched).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId("switch-failure")).toHaveTextContent("");
      expect(container.textContent ?? "").toContain(
        "Agents now use Subscription \u00b7 Claude Code.",
      );
    });

    it("preserves deferred and skipped Agent counts without empty parens when name lists are omitted or invalid", async () => {
      const runtime = createTestTeamHubRuntime();
      const payloads: unknown[] = [
        {
          computer_id: COMP_A,
          deferred_agent_count: 2,
          online: true,
          skipped_agent_count: 3,
          status: {
            byok: { configured: false, key_saved: false },
            mode: "subscription",
            runtime: "claude",
            runtime_model: "",
          },
          updated_agent_count: 1,
          viewer_is_owner: true,
        },
        {
          computer_id: COMP_A,
          deferred_agent_count: 1,
          deferred_agents: [null, { name: { bad: 1 } }],
          online: true,
          skipped_agent_count: 1,
          skipped_agents: [null],
          status: {
            byok: { configured: false, key_saved: false },
            mode: "subscription",
            runtime: "claude",
            runtime_model: "",
          },
          updated_agent_count: 1,
          viewer_is_owner: true,
        },
      ];
      let idx = 0;
      runtime.server.on("POST", MODEL_SOURCE_PATH, () => {
        const body = payloads[idx] ?? payloads[0];
        idx += 1;
        return Response.json(body);
      });

      const queryClient = createQueryClient();
      function CountHarness() {
        const { feedback, switcher } = useModelSourceSwitch({
          computerId: COMP_A,
          computerName: "Mac mini QA",
          currentStatus: makeSavedByokStatus(),
          tenantId: TENANT_A,
        });
        return (
          <div>
            <button
              onClick={() =>
                switcher.request({ mode: "subscription", runtime: "claude" })
              }
              type="button"
            >
              Trigger switch
            </button>
            <output data-testid="count-rev">{switcher.saveRevision}</output>
            {feedback}
          </div>
        );
      }

      const { container } = render(
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <TestErrorBoundary>
              <CountHarness />
            </TestErrorBoundary>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );

      const triggerBtn = screen.getByRole("button", { name: "Trigger switch" });

      // Omitted deferred_agents / skipped_agents in English
      fireEvent.click(triggerBtn);
      await waitFor(() => {
        expect(screen.getByTestId("count-rev")).toHaveTextContent("1");
      });
      expect(container.textContent ?? "").toContain("1 Agent was moved.");
      expect(container.textContent ?? "").toContain(
        "2 busy Agents queued for after their current turns.",
      );
      expect(container.textContent ?? "").toContain("3 busy Agents skipped.");
      expect(container.textContent ?? "").not.toContain("()");

      // Switch to zh-CN and verify localized count-only output has no empty parens
      await act(async () => {
        await setLanguage("zh-CN");
      });
      await waitFor(() => {
        expect(container.textContent ?? "").toContain(
          "2 \u4f4d\u8fd0\u884c\u4e2d Agent \u5df2\u8bbe\u4e3a\u672c\u8f6e\u7ed3\u675f\u540e\u81ea\u52a8\u751f\u6548\u3002",
        );
        expect(container.textContent ?? "").toContain(
          "\u5df2\u8df3\u8fc7 3 \u4f4d\u8fd0\u884c\u4e2d Agent\u3002",
        );
      });
      expect(container.textContent ?? "").not.toContain("\uff08\uff09");

      // Back to English with invalid/null entries in deferred_agents / skipped_agents
      await act(async () => {
        await setLanguage("en");
      });
      fireEvent.click(triggerBtn);
      await waitFor(() => {
        expect(screen.getByTestId("count-rev")).toHaveTextContent("2");
      });
      expect(container.textContent ?? "").toContain(
        "1 busy Agent queued for after its current turn.",
      );
      expect(container.textContent ?? "").toContain("1 busy Agent skipped.");
      expect(container.textContent ?? "").not.toContain("()");
      expect(container.querySelector("[data-test-error-boundary]")).toBeNull();
    });

    it("rejects all 14 malformed/mismatched ModelSourceView payloads on both GET and POST without poisoning cache or confirming switch", async () => {
      const validSubscriptionStatus: ModelSourceStatus = {
        byok: { configured: false, key_saved: false },
        mode: "subscription",
        runtime: "claude",
        runtime_model: "",
      };

      const invalidPayloads: Array<{ label: string; payload: unknown }> = [
        { label: "only online:true", payload: { online: true } },
        { label: "only empty status:{}", payload: { status: {} } },
        {
          label: "valid status missing computer_id",
          payload: {
            online: true,
            status: validSubscriptionStatus,
            viewer_is_owner: true,
          },
        },
        {
          label: "valid status missing online",
          payload: {
            computer_id: COMP_A,
            status: validSubscriptionStatus,
            viewer_is_owner: true,
          },
        },
        {
          label: "valid status missing viewer_is_owner",
          payload: {
            computer_id: COMP_A,
            online: true,
            status: validSubscriptionStatus,
          },
        },
        {
          label: "complete valid view for mismatched computer_id COMP_B",
          payload: {
            computer_id: COMP_B,
            online: true,
            status: validSubscriptionStatus,
            viewer_is_owner: true,
          },
        },
        {
          label: "only non-empty computer_id",
          payload: { computer_id: COMP_A },
        },
        { label: "only empty computer_id", payload: { computer_id: "" } },
        {
          label: "only viewer_is_owner:false",
          payload: { viewer_is_owner: false },
        },
        {
          label: "matching ID with wrong online/owner types and numeric status",
          payload: {
            computer_id: COMP_A,
            online: "true",
            status: 123,
            viewer_is_owner: 1,
          },
        },
        {
          label: "only matching ID with null status",
          payload: { computer_id: COMP_A, status: null },
        },
        {
          label: "all 3 mandatory fields with empty status:{}",
          payload: {
            computer_id: COMP_A,
            online: true,
            status: {},
            viewer_is_owner: true,
          },
        },
        {
          label: "all 3 mandatory fields with status:null",
          payload: {
            computer_id: COMP_A,
            online: true,
            status: null,
            viewer_is_owner: true,
          },
        },
        {
          label: "all 3 mandatory fields with invalid status.mode",
          payload: {
            computer_id: COMP_A,
            online: true,
            status: {
              byok: { configured: false, key_saved: false },
              mode: "invalid",
              runtime: "claude",
              runtime_model: "",
            },
            viewer_is_owner: true,
          },
        },
        {
          label: "whitespace-only computer_id",
          payload: {
            computer_id: "   ",
            online: true,
            viewer_is_owner: true,
          },
        },
        {
          label: "status missing own runtime",
          payload: {
            computer_id: COMP_A,
            online: true,
            status: { mode: "local" },
            viewer_is_owner: true,
          },
        },
        {
          label: "status with explicit null byok",
          payload: {
            computer_id: COMP_A,
            online: true,
            status: { byok: null, mode: "byok", runtime: "pi" },
            viewer_is_owner: true,
          },
        },
      ];

      // Prototype-inherited required properties must also be rejected.
      const inheritedOnly = Object.create({
        computer_id: COMP_A,
        online: true,
        viewer_is_owner: true,
      });
      expect(
        parseModelSourceView(inheritedOnly, { expectedComputerId: COMP_A }),
      ).toBeNull();

      const runtime = createTestTeamHubRuntime();
      let currentPayload: unknown = null;
      let getCalls = 0;
      runtime.server
        .on("GET", MODEL_SOURCE_PATH, () => {
          getCalls += 1;
          return Response.json(currentPayload);
        })
        .on("POST", MODEL_SOURCE_PATH, () => Response.json(currentPayload));

      const existingView: ModelSourceView = {
        computer_id: COMP_A,
        online: true,
        status: makeSavedByokStatus(),
        viewer_is_owner: true,
      };
      const queryClient = createQueryClient();
      queryClient.setQueryData(
        modelSourceQueryKey(TENANT_A, COMP_A),
        existingView,
      );

      // 1. GET forces fresh fetch, rejects all malformed/mismatched payloads, and preserves prior cache.
      for (const entry of invalidPayloads) {
        const beforeCalls = getCalls;
        currentPayload = entry.payload;
        await expect(
          queryClient.fetchQuery({
            ...modelSourceQueryOptions(runtime.client, TENANT_A, COMP_A),
            staleTime: 0,
          }),
          `GET should reject: ${entry.label}`,
        ).rejects.toMatchObject({ code: "MODEL_SOURCE_FAILED" });
        expect(getCalls, `GET must hit server for: ${entry.label}`).toBe(
          beforeCalls + 1,
        );
        expect(
          queryClient.getQueryData(modelSourceQueryKey(TENANT_A, COMP_A)),
          `GET should preserve cache on: ${entry.label}`,
        ).toEqual(existingView);
      }

      // Valid status-less GETs (offline, non-owner, online without status) and extra keys pass.
      const validGets: unknown[] = [
        { computer_id: COMP_A, online: false, viewer_is_owner: true },
        { computer_id: COMP_A, online: true, viewer_is_owner: false },
        { computer_id: COMP_A, online: true, viewer_is_owner: true },
        {
          computer_id: COMP_A,
          extra_future_field: "kept",
          online: true,
          status: validSubscriptionStatus,
          viewer_is_owner: true,
        },
      ];
      for (const validPayload of validGets) {
        const beforeCalls = getCalls;
        currentPayload = validPayload;
        const okView = await queryClient.fetchQuery({
          ...modelSourceQueryOptions(runtime.client, TENANT_A, COMP_A),
          staleTime: 0,
        });
        expect(getCalls).toBe(beforeCalls + 1);
        expect(okView.computer_id).toBe(COMP_A);
      }

      // 2. POST via useModelSourceSwitch rejects all 14+ payloads cleanly and allows retry.
      queryClient.setQueryData(
        modelSourceQueryKey(TENANT_A, COMP_A),
        existingView,
      );
      const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries");
      const onSwitched = vi.fn();

      function StrictSwitchHarness() {
        const { feedback, switcher } = useModelSourceSwitch({
          computerId: COMP_A,
          computerName: "Mac mini QA",
          currentStatus: makeSavedByokStatus(),
          onSwitched,
          tenantId: TENANT_A,
        });
        return (
          <div>
            <button
              onClick={() =>
                switcher.request({ mode: "subscription", runtime: "claude" })
              }
              type="button"
            >
              Trigger strict switch
            </button>
            <output data-testid="strict-failure">
              {switcher.failure ?? ""}
            </output>
            <output data-testid="strict-rev">{switcher.saveRevision}</output>
            {feedback}
          </div>
        );
      }

      const { container } = render(
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <TestErrorBoundary>
              <StrictSwitchHarness />
            </TestErrorBoundary>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );

      const triggerBtn = screen.getByRole("button", {
        name: "Trigger strict switch",
      });
      for (const entry of invalidPayloads) {
        currentPayload = entry.payload;
        invalidateSpy.mockClear();
        fireEvent.click(triggerBtn);
        await waitFor(() => {
          expect(screen.getByTestId("strict-failure").textContent).not.toBe("");
        });
        expect(
          screen.getByTestId("strict-rev"),
          `POST saveRevision stays 0 on: ${entry.label}`,
        ).toHaveTextContent("0");
        expect(
          onSwitched,
          `POST onSwitched stays 0 on: ${entry.label}`,
        ).not.toHaveBeenCalled();
        expect(container.textContent ?? "").not.toContain("Agents now use");
        expect(container.textContent ?? "").not.toContain("Switched.");
        expect(
          queryClient.getQueryData(modelSourceQueryKey(TENANT_A, COMP_A)),
          `POST preserves cache on: ${entry.label}`,
        ).toEqual(existingView);
        expect(
          invalidateSpy.mock.calls.some(
            (args) =>
              JSON.stringify(args[0]?.queryKey) ===
              JSON.stringify(modelSourceQueryKey(TENANT_A, COMP_A)),
          ),
        ).toBe(true);
      }

      // Final valid POST succeeds cleanly with saveRevision === 1 and onSwitched === 1.
      currentPayload = {
        computer_id: COMP_A,
        online: true,
        status: validSubscriptionStatus,
        updated_agent_count: 1,
        viewer_is_owner: true,
      };
      fireEvent.click(triggerBtn);
      await waitFor(() => {
        expect(screen.getByTestId("strict-rev")).toHaveTextContent("1");
      });
      expect(onSwitched).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId("strict-failure")).toHaveTextContent("");
      expect(container.textContent ?? "").toContain(
        "Agents now use Subscription \u00b7 Claude Code.",
      );
      expect(container.querySelector("[data-test-error-boundary]")).toBeNull();
    });

    const byokStatus = {
      byok_display_name_supported: true,
      direct_pi: true,
      mode: "byok",
      runtime: "pi",
      runtime_model: "localmodels-byok/sample-1",
    };
    const incompleteSummaries = [
      { label: "missing summary", status: byokStatus },
      { label: "empty summary", status: { ...byokStatus, byok: {} } },
      {
        label: "only mode and runtime",
        status: { mode: "byok", runtime: "pi" },
      },
    ];
    const invalidStatuses = [
      ...incompleteSummaries,
      ...[
        { label: "null summary", byok: null },
        { label: "missing configured", byok: { key_saved: true } },
        { label: "missing key_saved", byok: { configured: true } },
        {
          label: "string configured",
          byok: { configured: "true", key_saved: true },
        },
        {
          label: "numeric key_saved",
          byok: { configured: true, key_saved: 1 },
        },
      ].map(({ label, byok }) => ({ label, status: { ...byokStatus, byok } })),
    ];
    const savedView = {
      computer_id: COMP_A,
      online: true,
      status: makeSavedByokStatus(),
      viewer_is_owner: true,
    };

    it.each(invalidStatuses)(
      "fresh GET rejects BYOK with $label and retains the cached configuration",
      async ({ status }) => {
        const runtime = createTestTeamHubRuntime();
        const get = vi.fn(() => Response.json({ ...savedView, status }));
        runtime.server.on("GET", MODEL_SOURCE_PATH, get);
        const client = createQueryClient();
        const options = modelSourceQueryOptions(
          runtime.client,
          TENANT_A,
          COMP_A,
        );
        client.setQueryData(options.queryKey, savedView);
        await expect(
          client.fetchQuery({ ...options, staleTime: 0 }),
        ).rejects.toMatchObject({ code: "MODEL_SOURCE_FAILED" });
        expect(get).toHaveBeenCalledTimes(1);
        expect(client.getQueryData(options.queryKey)).toEqual(savedView);
      },
    );

    it.each(invalidStatuses)(
      "BYOK switch rejects $label, invalidates and allows retry",
      async ({ status }) => {
        const runtime = createTestTeamHubRuntime();
        const post = vi
          .fn(() => Response.json(savedView))
          .mockImplementationOnce(() =>
            Response.json({ ...savedView, status }),
          );
        runtime.server.on("POST", MODEL_SOURCE_PATH, post);
        const client = createQueryClient();
        const key = modelSourceQueryKey(TENANT_A, COMP_A);
        client.setQueryData(key, savedView);
        const onSwitched = vi.fn();
        const { result } = renderHook(
          () =>
            useModelSourceSwitch({
              computerId: COMP_A,
              computerName: "Mac mini QA",
              currentStatus: savedView.status,
              onSwitched,
              tenantId: TENANT_A,
            }).switcher,
          {
            wrapper: ({ children }) => (
              <QueryClientProvider client={client}>
                <TeamHubRuntimeProvider runtime={runtime}>
                  {children}
                </TeamHubRuntimeProvider>
              </QueryClientProvider>
            ),
          },
        );
        const save = () => result.current.request({ mode: "byok" });
        act(save);
        await waitFor(() => expect(result.current.failure).toBeTruthy());
        expect(result.current.pending).toBeUndefined();
        expect(result.current.saveRevision).toBe(0);
        expect(onSwitched).not.toHaveBeenCalled();
        expect(client.getQueryState(key)?.isInvalidated).toBe(true);
        expect(client.getQueryData(key)).toEqual(savedView);

        act(save);
        await waitFor(() => expect(result.current.saveRevision).toBe(1));
        expect(result.current.failure).toBeUndefined();
        expect(onSwitched).toHaveBeenCalledTimes(1);
        expect(post).toHaveBeenCalledTimes(2);
      },
    );

    it("requires own BYOK summary flags but tolerates malformed optional metadata", () => {
      const flags = { configured: true, key_saved: true };
      for (const status of [
        Object.assign(Object.create({ byok: flags }), byokStatus),
        {
          ...byokStatus,
          byok: Object.assign(Object.create(flags), { configured: true }),
        },
        {
          ...byokStatus,
          byok: Object.assign(Object.create(flags), { key_saved: true }),
        },
        { mode: "subscription", runtime: "claude", byok: null },
        { mode: "local", runtime: "pi", byok: 123 },
      ]) {
        expect(parseModelSourceView({ ...savedView, status })).toBeNull();
      }
      const byok = {
        ...flags,
        api_key_hint: {},
        detected_backend: {},
        display_name: {},
        endpoint: {},
        model: {},
        model_info: {},
        provider: {},
      };
      expect(
        parseModelSourceView({ ...savedView, status: { ...byokStatus, byok } })
          ?.status?.byok,
      ).toEqual(flags);
    });

    it.each([
      { label: "partial views", failures: [{ online: true }, { status: {} }] },
      ...incompleteSummaries.map(({ label, status }) => ({
        label,
        failures: [{ ...savedView, status }],
      })),
    ])(
      "ModelsPage BYOK Save preserves the Display alias draft, refetches and retries after $label",
      async ({ failures }) => {
        const view = labView();
        const computerId = view.computer.computer_id;
        const runtime = createTestTeamHubRuntime();
        const template = runtime.seed.localComputers[0]!;
        runtime.seed.localComputers = [
          {
            ...template,
            computer_id: computerId,
            display_name: view.computer.display_name,
            status: view.computer.status,
          },
        ];

        const saved = makeSavedByokStatus();
        let currentStatus = {
          ...saved,
          byok: { ...saved.byok, display_name: "Prior alias" },
        };
        let sourceReads = 0;
        let postAttempt = 0;

        const localModelsPath =
          "/v0/tenants/{tenantId}/local-computers/{computerId}/local-models";
        const staticMetricsPath =
          "/v0/tenants/{tenantId}/local-computers/{computerId}/local-models/static-metrics";

        runtime.server
          .on("GET", MODEL_SOURCE_PATH, ({ params }) => {
            sourceReads += 1;
            return Response.json({
              computer_id: params.computerId,
              online: true,
              status: currentStatus,
              viewer_is_owner: true,
            });
          })
          .on("POST", MODEL_SOURCE_PATH, ({ params }) => {
            postAttempt += 1;
            const failure = failures[postAttempt - 1];
            if (failure) {
              return Response.json(
                "computer_id" in failure
                  ? { ...failure, computer_id: params.computerId }
                  : failure,
              );
            }
            currentStatus = {
              ...currentStatus,
              byok: {
                ...currentStatus.byok,
                display_name: "Keep alias",
              },
            };
            return Response.json({
              computer_id: params.computerId,
              online: true,
              status: currentStatus,
              viewer_is_owner: true,
            });
          })
          .on("GET", localModelsPath, () => view)
          .on("POST", localModelsPath, ({ params }) =>
            Response.json(
              { action: "refresh", computer_id: params.computerId },
              { status: 202 },
            ),
          )
          .on("GET", staticMetricsPath, ({ params }) =>
            Response.json({
              available: false,
              captured_at: "2026-12-22T09:00:00Z",
              computer_id: params.computerId,
              models: [],
              online: true,
              viewer_is_owner: true,
            }),
          );

        const queryClient = createQueryClient();
        await queryClient.ensureQueryData(
          localComputersQueryOptions(runtime.client, TENANT_A),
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
              `/t/${TENANT_A}/settings/models?computer=${encodeURIComponent(computerId)}`,
            ],
          },
        );

        const { container } = render(
          <QueryClientProvider client={queryClient}>
            <TeamHubRuntimeProvider runtime={runtime}>
              <TestErrorBoundary>
                <RouterProvider router={router} />
              </TestErrorBoundary>
            </TeamHubRuntimeProvider>
          </QueryClientProvider>,
        );

        const aliasInput = await screen.findByLabelText("Display alias");
        expect(aliasInput).toHaveValue("Prior alias");
        expect(sourceReads).toBe(1);

        fireEvent.change(aliasInput, { target: { value: "Keep alias" } });
        for (let attempt = 1; attempt <= failures.length; attempt += 1) {
          fireEvent.click(screen.getByRole("button", { name: "Save" }));
          await waitFor(() => {
            expect(postAttempt).toBe(attempt);
            expect(screen.getByRole("alert")).toBeVisible();
            expect(sourceReads).toBe(attempt + 1);
          });
          expect(container.textContent ?? "").not.toContain("Switched.");
          expect(container.textContent ?? "").not.toContain("Agents now use");
          expect(container.textContent ?? "").not.toContain("Local model.");
          expect(screen.getByLabelText("Display alias")).toHaveValue(
            "Keep alias",
          );
          const save = screen.getByRole("button", { name: "Save" });
          expect(save).toBeVisible();
          expect(save).toBeEnabled();
        }

        fireEvent.click(screen.getByRole("button", { name: "Save" }));
        await waitFor(() => {
          expect(postAttempt).toBe(failures.length + 1);
          expect(container.textContent ?? "").toContain(
            "BYOK \u00b7 Keep alias",
          );
        });
        expect(screen.queryByRole("alert")).toBeNull();
        expect(screen.getByLabelText("Display alias")).toHaveValue(
          "Keep alias",
        );
        expect(
          container.querySelector("[data-test-error-boundary]"),
        ).toBeNull();
      },
    );

    it("preserves deferred and skipped counts on valid status-less switch responses in both en and zh-CN", async () => {
      const runtime = createTestTeamHubRuntime();
      const payloads: unknown[] = [
        {
          computer_id: COMP_A,
          deferred_agent_count: 2,
          online: true,
          skipped_agent_count: 3,
          viewer_is_owner: true,
        },
        {
          computer_id: COMP_A,
          online: true,
          viewer_is_owner: true,
        },
      ];
      let idx = 0;
      runtime.server.on("POST", MODEL_SOURCE_PATH, () => {
        const body = payloads[idx] ?? payloads[0];
        idx += 1;
        return Response.json(body);
      });

      const queryClient = createQueryClient();
      function StatusLessHarness() {
        const { feedback, switcher } = useModelSourceSwitch({
          computerId: COMP_A,
          computerName: "Mac mini QA",
          currentStatus: makeSavedByokStatus(),
          tenantId: TENANT_A,
        });
        return (
          <div>
            <button
              onClick={() =>
                switcher.request({ mode: "subscription", runtime: "claude" })
              }
              type="button"
            >
              Trigger status-less switch
            </button>
            <output data-testid="statusless-rev">
              {switcher.saveRevision}
            </output>
            {feedback}
          </div>
        );
      }

      const { container } = render(
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <TestErrorBoundary>
              <StatusLessHarness />
            </TestErrorBoundary>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );

      const triggerBtn = screen.getByRole("button", {
        name: "Trigger status-less switch",
      });

      // English status-less response with deferred=2, skipped=3
      fireEvent.click(triggerBtn);
      await waitFor(() => {
        expect(screen.getByTestId("statusless-rev")).toHaveTextContent("1");
      });
      expect(container.textContent ?? "").toContain("Switched.");
      expect(container.textContent ?? "").toContain(
        "2 busy Agents queued for after their current turns.",
      );
      expect(container.textContent ?? "").toContain("3 busy Agents skipped.");
      expect(container.textContent ?? "").not.toContain("()");

      // Switch to zh-CN and verify localized status-less headline + counts with no empty parens
      await act(async () => {
        await setLanguage("zh-CN");
      });
      await waitFor(() => {
        expect(container.textContent ?? "").toContain(
          "\u5df2\u5207\u6362\u3002",
        );
        expect(container.textContent ?? "").toContain(
          "2 \u4f4d\u8fd0\u884c\u4e2d Agent \u5df2\u8bbe\u4e3a\u672c\u8f6e\u7ed3\u675f\u540e\u81ea\u52a8\u751f\u6548\u3002",
        );
        expect(container.textContent ?? "").toContain(
          "\u5df2\u8df3\u8fc7 3 \u4f4d\u8fd0\u884c\u4e2d Agent\u3002",
        );
      });
      expect(container.textContent ?? "").not.toContain("\uff08\uff09");

      // Status-less response with no counts still renders plain generic headline
      await act(async () => {
        await setLanguage("en");
      });
      fireEvent.click(triggerBtn);
      await waitFor(() => {
        expect(screen.getByTestId("statusless-rev")).toHaveTextContent("2");
      });
      expect(container.textContent ?? "").toContain("Switched.");
      expect(container.textContent ?? "").not.toContain("queued");
      expect(container.textContent ?? "").not.toContain("skipped");
    });

    it("ignores fractional/non-safe-integer agent counts and falls back to valid name list lengths", async () => {
      const runtime = createTestTeamHubRuntime();
      const payloads: unknown[] = [
        {
          computer_id: COMP_A,
          deferred_agent_count: 1.5,
          online: true,
          skipped_agent_count: 2.5,
          status: {
            byok: { configured: false, key_saved: false },
            mode: "subscription",
            runtime: "claude",
            runtime_model: "",
          },
          terminated_run_count: 1.25,
          updated_agent_count: 0.5,
          viewer_is_owner: true,
        },
        {
          computer_id: COMP_A,
          deferred_agent_count: 1.5,
          deferred_agents: [
            { actor_id: "actor-1", agent_id: "agent-1", name: "Coder" },
          ],
          online: true,
          skipped_agent_count: Number.MAX_SAFE_INTEGER + 1,
          skipped_agents: [
            { actor_id: "actor-2", agent_id: "agent-2", name: "Reviewer" },
          ],
          status: {
            byok: { configured: false, key_saved: false },
            mode: "subscription",
            runtime: "claude",
            runtime_model: "",
          },
          viewer_is_owner: true,
        },
      ];
      let idx = 0;
      runtime.server.on("POST", MODEL_SOURCE_PATH, () => {
        const body = payloads[idx] ?? payloads[0];
        idx += 1;
        return Response.json(body);
      });

      const queryClient = createQueryClient();
      function FractionalHarness() {
        const { feedback, switcher } = useModelSourceSwitch({
          computerId: COMP_A,
          computerName: "Mac mini QA",
          currentStatus: makeSavedByokStatus(),
          tenantId: TENANT_A,
        });
        return (
          <div>
            <button
              onClick={() =>
                switcher.request({ mode: "subscription", runtime: "claude" })
              }
              type="button"
            >
              Trigger fractional switch
            </button>
            <output data-testid="frac-rev">{switcher.saveRevision}</output>
            {feedback}
          </div>
        );
      }

      const { container } = render(
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <TestErrorBoundary>
              <FractionalHarness />
            </TestErrorBoundary>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );

      const triggerBtn = screen.getByRole("button", {
        name: "Trigger fractional switch",
      });

      // Attempt 1: fractional counts with omitted name lists -> render only source headline
      fireEvent.click(triggerBtn);
      await waitFor(() => {
        expect(screen.getByTestId("frac-rev")).toHaveTextContent("1");
      });
      expect(container.textContent ?? "").toContain(
        "Agents now use Subscription \u00b7 Claude Code.",
      );
      expect(container.textContent ?? "").not.toContain("1.5");
      expect(container.textContent ?? "").not.toContain("2.5");
      expect(container.textContent ?? "").not.toContain("0.5");
      expect(container.textContent ?? "").not.toContain("1.25");
      expect(container.textContent ?? "").not.toContain("queued");
      expect(container.textContent ?? "").not.toContain("skipped");
      expect(container.textContent ?? "").not.toContain("moved");
      expect(container.textContent ?? "").not.toContain("ended");
      const cached = queryClient.getQueryData<ModelSourceView>(
        modelSourceQueryKey(TENANT_A, COMP_A),
      );
      expect(cached?.deferred_agent_count).toBeUndefined();
      expect(cached?.skipped_agent_count).toBeUndefined();
      expect(cached?.updated_agent_count).toBeUndefined();
      expect(cached?.terminated_run_count).toBeUndefined();

      // Attempt 2: invalid fractional / unsafe integer counts fall back to valid name list length
      fireEvent.click(triggerBtn);
      await waitFor(() => {
        expect(screen.getByTestId("frac-rev")).toHaveTextContent("2");
      });
      expect(container.textContent ?? "").toContain(
        "1 busy Agent queued for after its current turn (Coder).",
      );
      expect(container.textContent ?? "").toContain(
        "1 busy Agent skipped (Reviewer).",
      );
      expect(container.textContent ?? "").not.toContain("1.5");
    });
  });

  describe("P1-6: ByokPanel Test and List models synchronous useRef locks & Test pending disabled", () => {
    it("emits strictly 1 POST per same-tick triple-click, disables Test during isPending, unlocks after settle/error, and fences scope switches", async () => {
      const runtime = createTestTeamHubRuntime();
      const testCalls: Array<{ computerId: string; tenantId: string }> = [];
      const testResolvers: Array<(res: Response) => void> = [];
      const modelsCalls: Array<{ computerId: string; tenantId: string }> = [];
      const modelsResolvers: Array<(res: Response) => void> = [];

      runtime.server
        .on("POST", MODEL_SOURCE_TEST_PATH, ({ params }) => {
          testCalls.push({
            computerId: params.computerId!,
            tenantId: params.tenantId!,
          });
          return new Promise<Response>((resolve) => {
            testResolvers.push(resolve);
          });
        })
        .on("POST", MODEL_SOURCE_MODELS_PATH, ({ params }) => {
          modelsCalls.push({
            computerId: params.computerId!,
            tenantId: params.tenantId!,
          });
          return new Promise<Response>((resolve) => {
            modelsResolvers.push(resolve);
          });
        });

      const queryClient = createQueryClient();
      const savedStatus = makeSavedByokStatus();
      const draft = initialByokDraft(savedStatus, false);

      const { rerender } = render(
        <MemoryRouter>
          <QueryClientProvider client={queryClient}>
            <TeamHubRuntimeProvider runtime={runtime}>
              <ByokPanel
                computerId={COMP_A}
                disabled={false}
                draft={draft}
                onDraftChange={vi.fn()}
                status={savedStatus}
                switcher={makeSwitcher()}
                tenantId={TENANT_A}
              />
            </TeamHubRuntimeProvider>
          </QueryClientProvider>
        </MemoryRouter>,
      );

      const testBtn = screen.getByRole("button", { name: "Test" });
      const listBtn = screen.getByRole("button", { name: "List models" });

      act(() => {
        testBtn.click();
        testBtn.click();
        testBtn.click();
        listBtn.click();
        listBtn.click();
        listBtn.click();
      });

      await waitFor(() => {
        expect(testCalls).toHaveLength(1);
        expect(modelsCalls).toHaveLength(1);
        expect(testBtn).toBeDisabled();
        expect(listBtn).toBeDisabled();
      });

      // Settle with errors -> both locks unlock cleanly for retry
      await act(async () => {
        testResolvers.shift()?.(
          teamHubErrorResponse(502, "BAD_GATEWAY", "probe failed"),
        );
        modelsResolvers.shift()?.(
          teamHubErrorResponse(502, "BAD_GATEWAY", "list failed"),
        );
        await Promise.resolve();
      });

      await waitFor(() => {
        expect(testBtn).not.toBeDisabled();
        expect(listBtn).not.toBeDisabled();
      });

      act(() => {
        testBtn.click();
        testBtn.click();
        listBtn.click();
        listBtn.click();
      });
      await waitFor(() => {
        expect(testCalls).toHaveLength(2);
        expect(modelsCalls).toHaveLength(2);
      });

      // Scope switch while COMP_A call #2 is still in flight -> COMP_B can probe immediately
      rerender(
        <MemoryRouter>
          <QueryClientProvider client={queryClient}>
            <TeamHubRuntimeProvider runtime={runtime}>
              <ByokPanel
                computerId={COMP_B}
                disabled={false}
                draft={draft}
                onDraftChange={vi.fn()}
                status={savedStatus}
                switcher={makeSwitcher()}
                tenantId={TENANT_B}
              />
            </TeamHubRuntimeProvider>
          </QueryClientProvider>
        </MemoryRouter>,
      );

      // Settle stale COMP_A promises, then triple-click on COMP_B
      await act(async () => {
        testResolvers.shift()?.(
          Response.json({
            context_window: 8192,
            model_id: "gpt-4o-mini",
            ok: true,
            protocol: "openai-chat",
            url: "https://api.example.com/v1/chat/completions",
          }),
        );
        modelsResolvers.shift()?.(
          Response.json({
            models: [{ id: "gpt-4o-mini" }],
            url: "https://api.example.com/v1/models",
          }),
        );
        await Promise.resolve();
      });

      const compBTestBtn = screen.getByRole("button", { name: "Test" });
      const compBListBtn = screen.getByRole("button", { name: "List models" });
      await waitFor(() => {
        expect(compBTestBtn).not.toBeDisabled();
        expect(compBListBtn).not.toBeDisabled();
      });

      act(() => {
        compBTestBtn.click();
        compBTestBtn.click();
        compBListBtn.click();
        compBListBtn.click();
      });

      await waitFor(() => {
        expect(testCalls).toHaveLength(3);
        expect(modelsCalls).toHaveLength(3);
      });
      expect(testCalls[2]).toEqual({ computerId: COMP_B, tenantId: TENANT_B });
      expect(modelsCalls[2]).toEqual({
        computerId: COMP_B,
        tenantId: TENANT_B,
      });

      await act(async () => {
        testResolvers.shift()?.(
          Response.json({
            context_window: 8192,
            model_id: "gpt-4o-mini",
            ok: true,
            protocol: "openai-chat",
            url: "https://api.example.com/v1/chat/completions",
          }),
        );
        modelsResolvers.shift()?.(
          Response.json({
            models: [{ id: "gpt-4o-mini" }],
            url: "https://api.example.com/v1/models",
          }),
        );
        await Promise.resolve();
      });
    });

    it("shows localized connection error (never Connected) when BYOK test returns ok:false, null, or empty object, and allows retry to Connected", async () => {
      const runtime = createTestTeamHubRuntime();
      const testResponses: Array<() => Response> = [
        () =>
          Response.json({
            context_window: 8192,
            detected_backend: "ollama",
            model_id: "gpt-4o-mini",
            model_info: {
              detected_backend: "ollama",
              id: "gpt-4o-mini",
              state: "loaded",
            },
            ok: false,
            protocol: "openai-chat",
            url: "https://api.example.com/v1/chat/completions",
          }),
        () => Response.json(null),
        () => Response.json({}),
        () =>
          Response.json({
            context_window: 8192,
            detected_backend: "ollama",
            model_id: "gpt-4o-mini",
            ok: true,
            protocol: "openai-chat",
            url: "https://api.example.com/v1/chat/completions",
          }),
      ];
      let attempt = 0;
      runtime.server.on("POST", MODEL_SOURCE_TEST_PATH, () => {
        const factory =
          testResponses[attempt] ?? testResponses[testResponses.length - 1]!;
        attempt += 1;
        return factory();
      });

      const queryClient = createQueryClient();
      const savedStatus = makeSavedByokStatus();
      const draft = initialByokDraft(savedStatus, false);

      const { container } = render(
        <MemoryRouter>
          <QueryClientProvider client={queryClient}>
            <TeamHubRuntimeProvider runtime={runtime}>
              <ByokPanel
                computerId={COMP_A}
                disabled={false}
                draft={draft}
                onDraftChange={vi.fn()}
                status={savedStatus}
                switcher={makeSwitcher()}
                tenantId={TENANT_A}
              />
            </TeamHubRuntimeProvider>
          </QueryClientProvider>
        </MemoryRouter>,
      );

      const testBtn = screen.getByRole("button", { name: "Test" });

      for (const expectedAttempt of [1, 2, 3]) {
        fireEvent.click(testBtn);
        await waitFor(() => {
          expect(attempt).toBe(expectedAttempt);
          expect(screen.getByRole("alert")).toHaveTextContent(
            "Couldn't connect",
          );
          expect(testBtn).not.toBeDisabled();
        });
        expect(screen.queryByText("Connected")).toBeNull();
        expect(
          container.querySelector('[data-byok-model-detail="gpt-4o-mini"]'),
        ).toBeNull();
      }

      // 4th attempt returns ok: true -> shows Connected cleanly
      fireEvent.click(testBtn);
      await waitFor(() => {
        expect(attempt).toBe(4);
        expect(screen.getByText("Connected")).toBeVisible();
      });
      expect(screen.queryByRole("alert")).toBeNull();
    });
  });
});
