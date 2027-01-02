// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { useState } from "react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ComposerPrivacyShield } from "@/features/local-jury/composer-privacy-shield";
import {
  createLocalJuryClient,
  LocalJuryApiError,
  normalizeJuryMemoryGuardStatus,
  normalizeVerdictCardForRoom,
  type JuryMemoryGuardStatus,
  type JuryVerdictCard,
} from "@/features/local-jury/jury-api";
import { JuryComposerDialog } from "@/features/local-jury/jury-composer-dialog";
import { JuryVerdictCardView } from "@/features/local-jury/jury-verdict-card";
import {
  purgeVolatileAirlockMessages,
  recordVolatileAirlockMessage,
  useRoomVolatileAirlockMessages,
} from "@/features/local-jury/volatile-airlock-store";
import {
  ComposerContextGauge,
  OPEN_COMPOSER_CONTEXT_GAUGE_EVENT,
} from "@/features/rooms/chat/composer-context-gauge";
import { EstimatedContextSourcesSection } from "@/features/rooms/chat/estimated-context-sources";
import { AgentRuntimeContextCard } from "@/features/rooms/members/agent-runtime-context-card";
import { roomContextTelemetryQueryOptions } from "@/features/rooms/room-queries";
import { BackgroundSavingsSection } from "@/features/settings/background-savings-section";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubRoomContextEstimatedBreakdown } from "@/features/teamhub/teamhub-types";
import { resetLanguageForTest } from "@/i18n/language";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { AirlockDryRunTester } from "./airlock-dry-run-tester";
import {
  createPrivacyRouterClient,
  PrivacyRouterApiError,
  type PrivacyClassifierCompareResponse,
  type PrivacyRouterClient,
  type PrivacyRouterOverview,
} from "./api";
import { sanitizeRecordNumberMap } from "./overview-normalizer";
import { PrivacyRouterPage } from "./privacy-router-page";
import { PrivacyAirlockSettingsPanel } from "./privacy-shield-popover";

const RAW_SOCKET_ENOENT =
  "dial unix /Users/qa_host/.lingerx/daemon.sock: connect: ENOENT";

afterEach(() => {
  cleanup();
  purgeVolatileAirlockMessages();
  resetLanguageForTest();
  vi.restoreAllMocks();
});

function assertSanitized(text: string) {
  expect(text).not.toContain("/Users/qa_host");
  expect(text).not.toContain("daemon.sock");
  expect(text).not.toContain("ENOENT");
  expect(text).not.toContain("dial unix");
  expect(text).not.toContain("SyntaxError");
  expect(text).not.toContain("TypeError");
  expect(text).not.toContain("Unexpected token");
  expect(text).not.toContain("Cannot read properties");
  expect(text).not.toContain("Cannot convert object");
  expect(text).not.toContain("[object Object]");
}

function makeStrictOverview(
  overrides: Partial<PrivacyRouterOverview> = {},
): PrivacyRouterOverview {
  return {
    classifier_status: {
      active_engine: "hot_llm",
      hot_llm_available: true,
      hot_llm_model: "qwen3-8b-qa",
    },
    computer_id: "comp-qa",
    glossary: [
      { category: "COMPANY", term: "Project Aurora", whole_word: true },
    ],
    pending_decisions: [],
    policy: {
      block_categories: ["PRIVATE_KEY"],
      classifier_engine: "hot_llm",
      local_classifier_enabled: true,
      max_high_risk_before_block: 0,
      mode: "strict",
    },
    pricing_models: [
      {
        displayName: "Claude Sonnet 4.5",
        inputUsdPerMillion: 3,
        modelId: "claude-sonnet-4-5",
        outputUsdPerMillion: 15,
      },
      {
        displayName: "GPT-5",
        inputUsdPerMillion: 2.5,
        modelId: "gpt-5",
        outputUsdPerMillion: 10,
      },
    ],
    recent_events: [],
    savings: {
      local_offload_ratio_pct: 75,
      monthKey: "2026-12",
      month_cloud_spent_usd: 2.5,
      month_saved_usd: 30.9,
      per_task: [],
      referenceModelId: "claude-sonnet-4-5",
      total_cloud_calls: 2,
      total_escalated_calls: 0,
      total_local_calls: 36,
      total_saved_tokens: 2_000_000,
      updated_at: "2026-12-30T10:00:00Z",
    },
    session_audit: {
      allowed_count: 3,
      blocked_count: 1,
      entity_counts: { API_KEY: 3 },
      last_activity: "2026-12-30T10:00:00Z",
      pseudonymized_count: 2,
      session_id: "sess-qa",
      total_masked: 5,
      total_rehydrated: 4,
      total_requests: 6,
    },
    ...overrides,
  };
}

function renderPrivacyRouterPage(client: PrivacyRouterClient) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter
        initialEntries={[
          "/t/tenant-qa/settings/privacy-router?computer=comp-qa",
        ]}
      >
        <Routes>
          <Route
            element={
              <PrivacyRouterPage
                client={client}
                computerId="comp-qa"
                tenantId="tenant-qa"
              />
            }
            path="/t/:tenantId/settings/privacy-router"
          />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

function VolatileCountProbe({
  roomId,
  testId,
}: {
  readonly roomId: string;
  readonly testId: string;
}) {
  const rows = useRoomVolatileAirlockMessages(roomId);
  return <span data-testid={testId}>{rows.length}</span>;
}

describe("issue #3743: privacy-router, local-jury, and room context telemetry P1 & observations", () => {
  it("P1-1: rejects 200 OK {} on PATCH /policy, PUT /savings/reference-model, POST /compare, and non-object DELETE /vault without downgrading state or corrupting cache", async () => {
    // 1. Direct client checks for 200 OK {} and DELETE /vault variants
    const emptyObjFetch = vi.fn<typeof fetch>().mockImplementation(
      async () =>
        new Response("{}", {
          headers: { "Content-Type": "application/json" },
          status: 200,
        }),
    );
    const strictClient = createPrivacyRouterClient({
      baseUrl: "http://127.0.0.1:8080",
      computerId: "comp-qa",
      fetchImpl: emptyObjFetch,
      tenantId: "tenant-qa",
    });

    await expect(
      strictClient.updatePrivacyPolicy({ mode: "standard" }),
    ).rejects.toMatchObject({
      code: "INVALID_RESPONSE",
      name: PrivacyRouterApiError.name,
    });
    await expect(strictClient.setReferenceModel("gpt-5")).rejects.toMatchObject(
      {
        code: "INVALID_RESPONSE",
        name: PrivacyRouterApiError.name,
      },
    );
    await expect(
      strictClient.compareClassifiers?.("Sample API key sk-123"),
    ).rejects.toMatchObject({
      code: "INVALID_RESPONSE",
      name: PrivacyRouterApiError.name,
    });

    // DELETE /vault: 204, empty 200, whitespace 200, and {} succeed; null, [], "ok", 123, true, HTML fail
    const vaultFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(new Response("", { status: 200 }))
      .mockResolvedValueOnce(new Response("   ", { status: 200 }))
      .mockResolvedValueOnce(
        new Response("{}", {
          headers: { "Content-Type": "application/json" },
          status: 200,
        }),
      )
      .mockResolvedValueOnce(
        new Response("null", {
          headers: { "Content-Type": "application/json" },
          status: 200,
        }),
      )
      .mockResolvedValueOnce(
        new Response("[]", {
          headers: { "Content-Type": "application/json" },
          status: 200,
        }),
      )
      .mockResolvedValueOnce(
        new Response('"ok"', {
          headers: { "Content-Type": "application/json" },
          status: 200,
        }),
      )
      .mockResolvedValueOnce(
        new Response("123", {
          headers: { "Content-Type": "application/json" },
          status: 200,
        }),
      )
      .mockResolvedValueOnce(
        new Response("true", {
          headers: { "Content-Type": "application/json" },
          status: 200,
        }),
      )
      .mockResolvedValueOnce(
        new Response("<html>502 Bad Gateway</html>", {
          headers: { "Content-Type": "text/html" },
          status: 200,
        }),
      );
    const vaultClient = createPrivacyRouterClient({
      baseUrl: "http://127.0.0.1:8080",
      computerId: "comp-qa",
      fetchImpl: vaultFetch,
      tenantId: "tenant-qa",
    });

    await expect(
      vaultClient.purgeSessionVault("sess-204"),
    ).resolves.toBeUndefined();
    await expect(
      vaultClient.purgeSessionVault("sess-empty"),
    ).resolves.toBeUndefined();
    await expect(
      vaultClient.purgeSessionVault("sess-ws"),
    ).resolves.toBeUndefined();
    await expect(
      vaultClient.purgeSessionVault("sess-obj"),
    ).resolves.toBeUndefined();
    for (const badId of [
      "sess-null",
      "sess-arr",
      "sess-str",
      "sess-num",
      "sess-bool",
      "sess-html",
    ]) {
      await expect(vaultClient.purgeSessionVault(badId)).rejects.toMatchObject({
        code: "INVALID_RESPONSE",
        name: PrivacyRouterApiError.name,
      });
    }

    // 2. End-to-end PrivacyRouterPage: Strict + Hot LLM stays untouched on 200 OK {} for PATCH /policy, POST /compare, PUT /reference-model
    const strictOverview = makeStrictOverview();
    const pageFetch = vi
      .fn<typeof fetch>()
      .mockImplementation(async (url, init) => {
        const target =
          typeof url === "string"
            ? url
            : url instanceof URL
              ? url.toString()
              : url.url;
        if (!init?.method || init.method === "GET") {
          return new Response(JSON.stringify(strictOverview), {
            headers: { "Content-Type": "application/json" },
            status: 200,
          });
        }
        if (target.endsWith("/vault")) {
          return new Response("null", {
            headers: { "Content-Type": "application/json" },
            status: 200,
          });
        }
        return new Response("{}", {
          headers: { "Content-Type": "application/json" },
          status: 200,
        });
      });
    const pageClient = createPrivacyRouterClient({
      baseUrl: "http://127.0.0.1:8080",
      computerId: "comp-qa",
      fetchImpl: pageFetch,
      tenantId: "tenant-qa",
    });

    renderPrivacyRouterPage(pageClient);
    await screen.findByText(/Hot model ready · qwen3-8b-qa/);

    // PATCH /policy returning {} must preserve Strict + Hot LLM On and show alert
    const hotToggle = within(
      document.querySelector(
        '[data-privacy-hot-llm-toggle="true"]',
      ) as HTMLElement,
    ).getByRole("button");
    expect(hotToggle).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(hotToggle);
    const policyAlert = await screen.findByRole("alert");
    assertSanitized(policyAlert.textContent ?? "");
    expect(hotToggle).toHaveAttribute("aria-pressed", "true");
    expect(
      screen.getByRole("combobox", { name: /Privacy Airlock policy mode/i }),
    ).toHaveTextContent(/Strict/i);

    // POST /compare returning {} must show alert and NOT corrupt Hot model ready badge
    const details = screen.getByTestId<HTMLDetailsElement>(
      "privacy-advanced-tools",
    );
    fireEvent.click(details.querySelector("summary")!);
    details.open = true;
    fireEvent.click(
      document.querySelector('[data-airlock-sample-preset="credentials"]')!,
    );
    fireEvent.click(
      document.querySelector('[data-airlock-dry-run-submit="true"]')!,
    );
    await waitFor(() => {
      const tester = document.querySelector(
        '[data-airlock-dry-run-tester="true"]',
      ) as HTMLElement;
      expect(within(tester).getByRole("alert")).toBeVisible();
    });
    expect(screen.getByText(/Hot model ready · qwen3-8b-qa/)).toBeVisible();
    expect(screen.queryByText(/No hot model loaded/i)).toBeNull();
    cleanup();

    // 3. BackgroundSavingsSection rejects PUT /savings/reference-model 200 OK {} with an alert
    const runtime = createTestTeamHubRuntime();
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/privacy-router",
      () => strictOverview,
    );
    runtime.server.on(
      "PUT",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/privacy-router/savings/reference-model",
      () => ({}),
    );
    const qcSavings = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <TeamHubRuntimeProvider runtime={runtime}>
        <QueryClientProvider client={qcSavings}>
          <MemoryRouter>
            <BackgroundSavingsSection
              computerId="comp-qa"
              online
              tenantId={runtime.seed.tenant.id}
            />
          </MemoryRouter>
        </QueryClientProvider>
      </TeamHubRuntimeProvider>,
    );
    const refCombo = await screen.findByRole("combobox", {
      name: "Select reference cloud pricing model",
    });
    fireEvent.click(refCombo);
    fireEvent.click(await screen.findByRole("option", { name: "GPT-5" }));
    const savingsAlert = await screen.findByRole("alert");
    assertSanitized(savingsAlert.textContent ?? "");
  });

  it("P1-2: sanitizes 500 DAEMON_PROXY_FAILED, 200 OK HTML SyntaxError, SSE event:error host path, and POST /jury-verdicts 200 OK null in JuryComposerDialog and jury-api", async () => {
    const validCard: JuryVerdictCard = normalizeVerdictCardForRoom({
      budget_exhausted: false,
      consensus: ["Ship safely."],
      created_at: "2026-12-30T10:00:00Z",
      debate_id: "deb_3743",
      details_collapsed_by_default: true,
      divergences: [],
      jurors: [
        {
          headline: "Clean contract.",
          latency_ms: 120,
          light: "green",
          model_id: "qwen3-8b",
          name: "Pragmatic Architect",
          persona_id: "pragmatic_architect",
          provider: "local",
          role_label: "Architecture",
          stance: "support",
        },
      ],
      jury_mode: "single_local_multi_persona",
      memory_guard: {
        active_local_model_id: "qwen3-8b",
        constrained_24gb: true,
        effective_concurrency: 2,
        estimated_kv_delta_mib: 64,
        max_active_debates: 1,
        multi_local_blocked: true,
        shared_prefix_cache_enabled: true,
      },
      parse_mode: "structured",
      recommended_next_steps: ["Verify guard"],
      rounds_completed: 1,
      schema_version: 1,
      summary: "All jurors agree.",
      tallies: { abstain: 0, caution: 0, oppose: 0, support: 1 },
      topic: "Sanitize jury failures",
      total_tokens: 300,
      verdict_label: "consensus",
    });

    const guardBody: JuryMemoryGuardStatus = {
      active_debates: 0,
      active_local_model_bytes: 6 * 1024 ** 3,
      constrained_16gb: false,
      constrained_24gb: true,
      default_max_tokens_per_turn: 384,
      default_max_total_tokens: 4000,
      estimated_kv_budget_ceiling_mib: 307,
      hard_max_tokens_per_turn: 512,
      hard_max_total_tokens: 6000,
      heavy_model_single_concurrency: false,
      host_total_memory_bytes: 24 * 1024 ** 3,
      max_active_debates: 1,
      max_concurrency: 2,
      max_distinct_local_models: 1,
    };

    let streamCall = 0;
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async (url) => {
      const target =
        typeof url === "string"
          ? url
          : url instanceof URL
            ? url.toString()
            : url.url;
      if (target.endsWith("/v0/local-arena/guard")) {
        return new Response(JSON.stringify(guardBody), {
          headers: { "Content-Type": "application/json" },
          status: 200,
        });
      }
      if (target.endsWith("/jury-verdicts")) {
        return new Response("null", {
          headers: { "Content-Type": "application/json" },
          status: 200,
        });
      }
      streamCall += 1;
      if (streamCall === 1) {
        return new Response(
          JSON.stringify({
            error: {
              code: "DAEMON_PROXY_FAILED",
              message: RAW_SOCKET_ENOENT,
            },
          }),
          { headers: { "Content-Type": "application/json" }, status: 500 },
        );
      }
      if (streamCall === 2) {
        return new Response("<html><body>502 Bad Gateway</body></html>", {
          headers: { "Content-Type": "text/html" },
          status: 200,
        });
      }
      if (streamCall === 3) {
        const sse = `event: error\ndata: ${JSON.stringify({
          code: "DAEMON_PROXY_FAILED",
          message: RAW_SOCKET_ENOENT,
          status: 502,
        })}\n\n`;
        return new Response(sse, {
          headers: { "Content-Type": "text/event-stream" },
          status: 200,
        });
      }
      const resultSse = `event: result\ndata: ${JSON.stringify({
        debateId: "deb_3743",
        topic: validCard.topic,
        verdict_card: validCard,
      })}\n\n`;
      return new Response(resultSse, {
        headers: { "Content-Type": "text/event-stream" },
        status: 200,
      });
    });

    const client = createLocalJuryClient({
      baseUrl: "http://127.0.0.1:8080",
      fetchImpl,
    });

    // Direct postRoomVerdict 200 OK null throws typed LocalJuryApiError (never TypeError)
    await expect(
      client.postRoomVerdict({
        roomId: "room-1",
        verdictCard: validCard,
      }),
    ).rejects.toMatchObject({
      code: "invalid_response",
      name: LocalJuryApiError.name,
    });

    render(
      <JuryComposerDialog
        client={client}
        initialTopic="Sanitize jury failures"
        onClose={vi.fn()}
        onPosted={vi.fn()}
        roomId="room-1"
      />,
    );
    const runBtn = await screen.findByRole("button", { name: /^Run jury$/i });
    await waitFor(() => expect(runBtn).toBeEnabled());

    // 1. 500 DAEMON_PROXY_FAILED -> clean alert, zero socket path / ENOENT
    fireEvent.click(runBtn);
    const alert1 = await screen.findByRole("alert");
    assertSanitized(alert1.textContent ?? "");
    expect(alert1.textContent).toContain("Local AI service is unavailable");

    // 2. 200 OK HTML -> clean alert, zero V8 SyntaxError
    fireEvent.click(runBtn);
    await waitFor(() => expect(streamCall).toBe(2));
    const alert2 = await screen.findByRole("alert");
    assertSanitized(alert2.textContent ?? "");

    // 3. SSE event: error with socket path -> clean alert, zero leak
    fireEvent.click(runBtn);
    await waitFor(() => expect(streamCall).toBe(3));
    const alert3 = await screen.findByRole("alert");
    assertSanitized(alert3.textContent ?? "");

    // 4. Valid SSE result -> POST /jury-verdicts returning 200 OK null -> clean alert, zero TypeError
    fireEvent.click(runBtn);
    const postBtn = await screen.findByRole("button", {
      name: /Post single card to room/i,
    });
    fireEvent.click(postBtn);
    const postAlert = await screen.findByRole("alert");
    assertSanitized(postAlert.textContent ?? "");
  });

  it("P1-3: normalizes poisoned /v0/local-arena/guard and SSE / persisted verdict_card objects with { toString: null } without crashing", async () => {
    const poisonedGuard = {
      active_debates: { toString: null },
      active_local_model_bytes: { toString: null },
      constrained_16gb: false,
      constrained_24gb: true,
      default_max_tokens_per_turn: { toString: null },
      default_max_total_tokens: { toString: null },
      estimated_kv_budget_ceiling_mib: { toString: null },
      hard_max_tokens_per_turn: { toString: null },
      hard_max_total_tokens: { toString: null },
      heavy_model_single_concurrency: false,
      host_total_memory_bytes: { toString: null },
      max_active_debates: { toString: null },
      max_concurrency: { toString: null },
      max_distinct_local_models: { toString: null },
    };

    const normalizedGuard = normalizeJuryMemoryGuardStatus(poisonedGuard);
    expect(normalizedGuard).not.toBeNull();
    expect(normalizedGuard?.active_debates).toBe(0);
    expect(normalizedGuard?.max_active_debates).toBe(1);
    expect(normalizedGuard?.max_concurrency).toBe(1);

    const poisonedCard = {
      airlock_redacted_count: { toString: null },
      budget_exhausted: false,
      consensus: ["Keep Room Chat resilient", { toString: null }],
      created_at: { toString: null },
      debate_id: "deb-poison",
      details_collapsed_by_default: true,
      divergences: [],
      jurors: [
        {
          headline: "Survives malformed fields cleanly.",
          latency_ms: { toString: null },
          light: { toString: null },
          model_id: "qwen3-8b",
          name: "Resilient Juror",
          persona_id: "p1",
          provider: "local",
          role_label: "QA",
          stance: { toString: null },
        },
      ],
      jury_mode: { toString: null },
      memory_guard: {
        active_local_model_id: { toString: null },
        constrained_24gb: true,
        effective_concurrency: { toString: null },
        estimated_kv_delta_mib: { toString: null },
        max_active_debates: { toString: null },
        multi_local_blocked: false,
        shared_prefix_cache_enabled: true,
      },
      parse_mode: { toString: null },
      recommended_next_steps: ["Verify guard"],
      rounds_completed: { toString: null },
      schema_version: 1,
      summary: "Poisoned verdict card rendered safely.",
      tallies: {
        abstain: { toString: null },
        caution: { toString: null },
        oppose: { bad: true },
        support: { bad: true },
      },
      topic: "Malformed verdict resilience",
      total_tokens: { toString: null },
      verdict_label: { toString: null },
    } as unknown as JuryVerdictCard;

    // Direct JuryVerdictCardView (persisted historical room message defense-in-depth)
    render(<JuryVerdictCardView card={poisonedCard} />);
    expect(screen.getByText("Malformed verdict resilience")).toBeVisible();
    expect(screen.getByText("Resilient Juror")).toBeVisible();
    assertSanitized(document.body.textContent ?? "");
    cleanup();

    // Live JuryComposerDialog receiving poisoned /guard and SSE event: result:
    // 1. Non-string verdict_label fails closed with a sanitized alert (0 fake card, 0 Post button).
    // 2. Valid string verdict_label with poisoned numeric sub-fields normalizes safely with 0 crash.
    let sseAttempt = 0;
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async (url) => {
      const target =
        typeof url === "string"
          ? url
          : url instanceof URL
            ? url.toString()
            : url.url;
      if (target.endsWith("/v0/local-arena/guard")) {
        return new Response(JSON.stringify(poisonedGuard), {
          headers: { "Content-Type": "application/json" },
          status: 200,
        });
      }
      sseAttempt += 1;
      const cardForAttempt =
        sseAttempt === 1
          ? poisonedCard
          : { ...poisonedCard, verdict_label: "caution" };
      return new Response(
        `event: result\ndata: ${JSON.stringify({
          debateId: "deb-poison",
          topic: "Malformed verdict resilience",
          verdict_card: cardForAttempt,
        })}\n\n`,
        {
          headers: { "Content-Type": "text/event-stream" },
          status: 200,
        },
      );
    });
    const client = createLocalJuryClient({
      baseUrl: "http://127.0.0.1:8080",
      fetchImpl,
    });

    render(
      <JuryComposerDialog
        client={client}
        initialTopic="Malformed verdict resilience"
        onClose={vi.fn()}
        roomId="room-1"
      />,
    );
    expect(
      await screen.findByText(/24 GB guard · max 1 active · concurrency 1/i),
    ).toBeVisible();
    const runBtn = screen.getByRole("button", { name: /^Run jury$/i });
    fireEvent.click(runBtn);
    const invalidAlert = await screen.findByRole("alert");
    assertSanitized(invalidAlert.textContent ?? "");
    expect(
      document.querySelector('[data-jury-verdict-card="true"]'),
    ).toBeNull();
    expect(
      screen.queryByRole("button", { name: /Post single card to room/i }),
    ).toBeNull();

    fireEvent.click(runBtn);
    expect(await screen.findByText("Resilient Juror")).toBeVisible();
    assertSanitized(document.body.textContent ?? "");
  });

  it("P1-4: normalizes poisoned GET /v0/rooms/:roomId/context-telemetry across roomContextTelemetryQueryOptions, AgentRuntimeContextCard, ComposerContextGauge, and EstimatedContextSourcesSection", async () => {
    const poisonedTelemetryPayload = {
      items: [
        null,
        { agent_actor_id: { bad: true } },
        {
          agent_actor_id: "actor-builder",
          availability: "exact",
          compaction_count: { toString: null },
          compaction_threshold_tokens: { toString: null },
          context_window: 200_000,
          estimated_context_breakdown: {
            estimated: true,
            history_and_inbox_tokens: 1_200,
            mcp_tools_tokens: { toString: null },
            memory_tokens: 400,
            method: "char_estimate_v1",
            skills_tokens: { bad: true },
            system_instructions_tokens: 800,
            total_estimated_tokens: { toString: null },
          },
          instruction_tier: "full",
          is_local: false,
          last_usage: {
            cache_hit_pct: { toString: null },
            cache_read: 50_000,
            cache_write: 10_000,
            context_used_tokens: 136_000,
            input: 70_000,
            occupancy_pct: 68,
            output: 6_000,
          },
          model: { bad: true },
          runtime_type: "claude",
          session_usage: {
            cache_read: 50_000,
            cache_write: 10_000,
            input: 70_000,
            output: 6_000,
            reasoning: 0,
            run_count: 2,
            total_tokens: 136_000,
          },
        },
      ],
      room_id: "room-telemetry",
    };

    const runtime = createTestTeamHubRuntime();
    runtime.server
      .on(
        "GET",
        "/v0/rooms/{roomId}/context-telemetry",
        () => poisonedTelemetryPayload,
      )
      .on("GET", "/v0/tenants/{tenantId}/usage-summary", () => ({
        by_agent: [],
        by_failure_code: [],
        by_model: [],
        daily: [],
        generated_at: "2026-12-30T10:00:00Z",
        kpi: null,
        range: "30d",
        recent_runs: [],
        tenant_id: "tenant-qa",
      }))
      .on(
        "GET",
        "/v0/tenants/{tenantId}/agents/{agentId}/skill-bindings",
        () => ({ items: [] }),
      )
      .on("GET", "/v0/tenants/{tenantId}/agents/{agentId}/mcp-servers", () => ({
        inherit_shared_mcps: false,
        servers: [],
        shared_servers: [],
      }))
      .on("GET", "/v0/external-connections", () => ({ connections: [] }));

    // 1. Query boundary normalization
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const fetched = await queryClient.fetchQuery(
      roomContextTelemetryQueryOptions(
        runtime.client,
        "tenant-qa",
        "room-telemetry",
      ),
    );
    expect(fetched.items).toHaveLength(1);
    expect(fetched.items[0]?.model).toBeUndefined();
    expect(fetched.items[0]?.compaction_threshold_tokens).toBeUndefined();
    expect(fetched.items[0]?.last_usage?.cache_hit_pct).toBeUndefined();
    expect(fetched.items[0]?.last_usage?.occupancy_pct).toBe(68);
    expect(
      fetched.items[0]?.estimated_context_breakdown?.total_estimated_tokens,
    ).toBe(0);

    // 2. Direct EstimatedContextSourcesSection with poisoned breakdown renders null without crashing
    const { container: estContainer } = render(
      <EstimatedContextSourcesSection
        breakdown={
          {
            estimated: true,
            history_and_inbox_tokens: 100,
            mcp_tools_tokens: 0,
            memory_tokens: 0,
            method: "char_estimate_v1",
            skills_tokens: 0,
            system_instructions_tokens: 0,
            total_estimated_tokens: { toString: null },
          } as unknown as TeamHubRoomContextEstimatedBreakdown
        }
      />,
    );
    expect(estContainer.firstChild).toBeNull();
    cleanup();

    // 3. AgentRuntimeContextCard + ComposerContextGauge render cleanly and preserve 68% / 136K / 200K
    const qcUi = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={qcUi}>
        <MemoryRouter>
          <AgentRuntimeContextCard
            actorId="actor-builder"
            client={runtime.client}
            roomId="room-telemetry"
            tenantId="tenant-qa"
          />
          <ComposerContextGauge
            agentActorId="actor-builder"
            client={runtime.client}
            roomId="room-telemetry"
            tenantId="tenant-qa"
          />
        </MemoryRouter>
      </QueryClientProvider>,
    );

    expect(await screen.findByText(/136K \/ 200K/)).toBeVisible();
    expect(screen.getByTestId("composer-context-gauge-pct")).toHaveTextContent(
      "68%",
    );
    fireEvent(
      window,
      new CustomEvent(OPEN_COMPOSER_CONTEXT_GAUGE_EVENT, {
        detail: { roomId: "room-telemetry" },
      }),
    );
    expect(await screen.findByTestId("composer-context-popover")).toBeVisible();
    assertSanitized(document.body.textContent ?? "");
  });

  it("Observations 1-3: strips Object.prototype keys in sanitizeRecordNumberMap, prevents cross-room volatile purge on slow DELETE /vault, and retains glossary undo banner on failed write", async () => {
    // Observation 1: sanitizeRecordNumberMap drops Object.prototype keys while keeping API_KEY
    const sanitized = sanitizeRecordNumberMap({
      API_KEY: 2,
      __proto__: 9,
      constructor: 4,
      hasOwnProperty: 3,
      isPrototypeOf: 2,
      propertyIsEnumerable: 1,
      prototype: 6,
      toLocaleString: 8,
      toString: 7,
      valueOf: 5,
    });
    expect(sanitized).toEqual({ API_KEY: 2 });

    const compareWithProtoKeys = {
      classifier_status: { active_engine: "l1_only", hot_llm_available: false },
      diff: { hot_llm_count: 0, l1_baseline_count: 2, only_hot_llm_count: 0 },
      input_chars: 32,
      tracks: {
        l1_only: {
          available: true,
          degraded: false,
          engine: "l1_only",
          entity_counts: {
            API_KEY: 2,
            toString: 7,
            valueOf: 5,
          },
          finding_count: 2,
          latency_ms: 4,
          masked_text: "Masked [API_KEY_1] [API_KEY_2]",
          spans: [],
        },
      },
    } as unknown as PrivacyClassifierCompareResponse;

    render(
      <AirlockDryRunTester
        compareError={null}
        compareResult={compareWithProtoKeys}
        isComparing={false}
        onRunTest={vi.fn()}
        policy={{
          ...makeStrictOverview().policy,
          classifier_engine: "l1_only",
        }}
      />,
    );
    const resultBox = document.querySelector(
      '[data-airlock-dry-run-result="true"]',
    ) as HTMLElement;
    expect(resultBox.textContent).toContain("API Keys");
    expect(resultBox.textContent).toContain("×2");
    expect(resultBox.textContent).not.toContain("toString");
    expect(resultBox.textContent).not.toContain("valueOf");
    cleanup();

    // Observation 2: slow DELETE /vault settling after switching from room-A to room-B must NOT purge room-B volatile previews
    recordVolatileAirlockMessage({
      messageId: "msg-room-a",
      originalText: "Room A token sk-aaaa",
      preview: {
        blockedCount: 0,
        entityCounts: { API_KEY: 1 },
        policyMode: "strict",
        redactedText: "Room A token [API_KEY_1]",
        segments: [],
        totalMasked: 1,
        truncatedScan: false,
      },
      roomId: "room-a",
    });
    recordVolatileAirlockMessage({
      messageId: "msg-room-b",
      originalText: "Room B token sk-bbbb",
      preview: {
        blockedCount: 0,
        entityCounts: { API_KEY: 1 },
        policyMode: "strict",
        redactedText: "Room B token [API_KEY_1]",
        segments: [],
        totalMasked: 1,
        truncatedScan: false,
      },
      roomId: "room-b",
    });

    let resolvePurge!: () => void;
    const purgeSpy = vi
      .fn<() => Promise<void>>()
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            resolvePurge = resolve;
          }),
      )
      .mockResolvedValueOnce(undefined);
    const overview = makeStrictOverview({
      pending_decisions: [
        {
          choices: ["pseudonymize_and_send", "fallback_local", "abort"],
          created_at: "2026-12-30T10:01:00Z",
          decision_id: "dec-purge-1",
          endpoint: "https://api.example.test/v1/messages",
          entity_counts: { PRIVATE_KEY: 1 },
          origin_verified: true,
          reason: "Pending review keeps shield trigger mounted",
          room_id: "room-a",
          session_id: "sess-qa",
        },
      ],
    });
    const shieldClient: PrivacyRouterClient = {
      getOverview: vi.fn().mockResolvedValue(overview),
      purgeSessionVault: purgeSpy,
      setReferenceModel: vi.fn(),
      submitDecision: vi.fn(),
      updateGlossary: vi.fn(),
      updatePrivacyPolicy: vi.fn(),
    };
    const qcShield = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    function RoomShieldHarness({ roomId }: { readonly roomId: string }) {
      return (
        <QueryClientProvider client={qcShield}>
          <MemoryRouter>
            <VolatileCountProbe roomId="room-a" testId="room-a-count" />
            <VolatileCountProbe roomId="room-b" testId="room-b-count" />
            <ComposerPrivacyShield
              channelOverride={{ kind: "protected", via: "byok" }}
              client={shieldClient}
              computerId="comp-qa"
              draftBody=""
              roomId={roomId}
              tenantId="tenant-qa"
            />
          </MemoryRouter>
        </QueryClientProvider>
      );
    }

    const { rerender } = render(<RoomShieldHarness roomId="room-a" />);
    expect(screen.getByTestId("room-a-count")).toHaveTextContent("1");
    expect(screen.getByTestId("room-b-count")).toHaveTextContent("1");

    const trigger = await screen.findByRole("button", {
      name: /Privacy protection status and controls/i,
    });
    fireEvent.click(trigger);
    fireEvent.click(
      document.querySelector("[data-privacy-purge-vault]") as HTMLButtonElement,
    );
    const confirmDialog = await screen.findByRole("dialog", {
      name: /Purge session vault/i,
    });
    fireEvent.click(
      within(confirmDialog).getByRole("button", { name: /Purge|Clear/i }),
    );
    await waitFor(() => expect(purgeSpy).toHaveBeenCalledTimes(1));

    // Switch to room-b BEFORE DELETE /vault settles
    rerender(<RoomShieldHarness roomId="room-b" />);
    resolvePurge();
    await new Promise((r) => setTimeout(r, 25));

    // Destination room-b volatile preview MUST remain untouched!
    expect(screen.getByTestId("room-b-count")).toHaveTextContent("1");

    // Staying in room-a and purging clears room-a's volatile preview while keeping room-b intact
    rerender(<RoomShieldHarness roomId="room-a" />);
    fireEvent.click(
      document.querySelector("[data-privacy-purge-vault]") as HTMLButtonElement,
    );
    const confirmDialog2 = await screen.findByRole("dialog", {
      name: /Purge session vault/i,
    });
    fireEvent.click(
      within(confirmDialog2).getByRole("button", { name: /Purge|Clear/i }),
    );
    await waitFor(() => expect(purgeSpy).toHaveBeenCalledTimes(2));
    await waitFor(() =>
      expect(screen.getByTestId("room-a-count")).toHaveTextContent("0"),
    );
    expect(screen.getByTestId("room-b-count")).toHaveTextContent("1");
    cleanup();

    // Observation 3: handleUndoRemoveGlossaryTerm keeps undo banner on failed write, deduplicates double-click, and clears on success
    let resolveUndo1!: (ok: boolean) => void;
    const onUpdateGlossary = vi
      .fn<
        (
          entries: readonly {
            readonly term: string;
            readonly category: "COMPANY";
            readonly whole_word?: boolean;
          }[],
        ) => Promise<boolean>
      >()
      .mockResolvedValueOnce(true)
      .mockImplementationOnce(
        () =>
          new Promise<boolean>((resolve) => {
            resolveUndo1 = resolve;
          }),
      )
      .mockResolvedValueOnce(true);

    function GlossaryUndoHarness() {
      const [glossary, setGlossary] = useState<
        readonly {
          readonly term: string;
          readonly category: "COMPANY";
          readonly whole_word?: boolean;
        }[]
      >([{ category: "COMPANY", term: "Project Aurora", whole_word: true }]);
      return (
        <PrivacyAirlockSettingsPanel
          glossary={glossary}
          onPolicyModeChange={vi.fn()}
          onPurgeSession={vi.fn()}
          onUpdateGlossary={async (entries) => {
            const ok = await onUpdateGlossary(
              entries as readonly {
                readonly term: string;
                readonly category: "COMPANY";
                readonly whole_word?: boolean;
              }[],
            );
            if (ok) {
              setGlossary(
                entries as readonly {
                  readonly term: string;
                  readonly category: "COMPANY";
                  readonly whole_word?: boolean;
                }[],
              );
            }
            return ok;
          }}
          pendingDecisions={[]}
          policy={overview.policy}
          sessionAudit={overview.session_audit}
        />
      );
    }

    render(<GlossaryUndoHarness />);

    // Remove term -> Undo banner appears
    fireEvent.click(
      screen.getByRole("button", {
        name: /Remove glossary term Project Aurora/i,
      }),
    );
    const undoBtn = await screen.findByRole("button", { name: "Undo" });

    // Double-click Undo -> strictly 1 call while in-flight
    fireEvent.click(undoBtn);
    fireEvent.click(undoBtn);
    expect(onUpdateGlossary).toHaveBeenCalledTimes(2);

    // Settle failed write (false) -> Undo banner stays visible!
    resolveUndo1(false);
    await new Promise((r) => setTimeout(r, 25));
    expect(
      document.querySelector('[data-privacy-glossary-undo="true"]'),
    ).not.toBeNull();

    // Retry Undo -> succeeds -> Undo banner clears and term is restored
    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    await waitFor(() => expect(onUpdateGlossary).toHaveBeenCalledTimes(3));
    await waitFor(() => {
      expect(
        document.querySelector('[data-privacy-glossary-undo="true"]'),
      ).toBeNull();
    });
    expect(screen.getByText("Project Aurora")).toBeVisible();
  });

  it("P1-1 (R1 follow-up): rejects compare tracks with non-string masked_text, never fabricates classifier_status to flip Hot LLM off, and still updates cache on valid classifier_status", async () => {
    // 1. Direct client checks
    const clientFetch = vi
      .fn<typeof fetch>()
      // Track with non-string masked_text -> INVALID_RESPONSE
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            tracks: {
              l1_only: {
                available: true,
                degraded: false,
                engine: "l1_only",
                entity_counts: { EMAIL: 1 },
                finding_count: 1,
                latency_ms: 4,
                masked_text: { bad: true },
                spans: [],
              },
            },
          }),
          { headers: { "Content-Type": "application/json" }, status: 200 },
        ),
      )
      // Valid track with omitted classifier_status -> succeeds with classifier_status === undefined
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            diff: {
              hot_llm_count: 0,
              l1_baseline_count: 1,
              only_hot_llm_count: 0,
            },
            input_chars: 18,
            tracks: {
              l1_only: {
                available: true,
                degraded: false,
                engine: "l1_only",
                entity_counts: { EMAIL: 1 },
                finding_count: 1,
                latency_ms: 3,
                masked_text: "hello [EMAIL_1]",
                spans: [],
              },
            },
          }),
          { headers: { "Content-Type": "application/json" }, status: 200 },
        ),
      )
      // Valid track with invalid classifier_status: { bad: true } -> succeeds with classifier_status === undefined
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            classifier_status: { bad: true },
            tracks: {
              l1_only: {
                available: true,
                degraded: false,
                engine: "l1_only",
                entity_counts: { EMAIL: 1 },
                finding_count: 1,
                latency_ms: 3,
                masked_text: "hello [EMAIL_1]",
                spans: [],
              },
            },
          }),
          { headers: { "Content-Type": "application/json" }, status: 200 },
        ),
      )
      // Valid track with invalid classifier_status: { toString: null } -> succeeds with classifier_status === undefined
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            classifier_status: { toString: null },
            tracks: {
              l1_only: {
                available: true,
                degraded: false,
                engine: "l1_only",
                entity_counts: { EMAIL: 1 },
                finding_count: 1,
                latency_ms: 3,
                masked_text: "hello [EMAIL_1]",
                spans: [],
              },
            },
          }),
          { headers: { "Content-Type": "application/json" }, status: 200 },
        ),
      );

    const directClient = createPrivacyRouterClient({
      baseUrl: "http://127.0.0.1:8080",
      computerId: "comp-qa",
      fetchImpl: clientFetch,
      tenantId: "tenant-qa",
    });

    await expect(
      directClient.compareClassifiers?.("hello alice@example.test"),
    ).rejects.toMatchObject({
      code: "INVALID_RESPONSE",
      name: PrivacyRouterApiError.name,
    });

    const omittedStatusReport = await directClient.compareClassifiers?.(
      "hello alice@example.test",
    );
    expect(omittedStatusReport?.classifier_status).toBeUndefined();
    expect(omittedStatusReport?.tracks.l1_only?.masked_text).toBe(
      "hello [EMAIL_1]",
    );

    const badStatusReport = await directClient.compareClassifiers?.(
      "hello alice@example.test",
    );
    expect(badStatusReport?.classifier_status).toBeUndefined();

    const toStringNullStatusReport = await directClient.compareClassifiers?.(
      "hello alice@example.test",
    );
    expect(toStringNullStatusReport?.classifier_status).toBeUndefined();

    // 2. End-to-end PrivacyRouterPage: cache integrity across bad masked_text, omitted/malformed classifier_status, and valid classifier_status
    const strictOverview = makeStrictOverview();
    let compareCall = 0;
    const pageFetch = vi
      .fn<typeof fetch>()
      .mockImplementation(async (_url, init) => {
        if (!init?.method || init.method === "GET") {
          return new Response(JSON.stringify(strictOverview), {
            headers: { "Content-Type": "application/json" },
            status: 200,
          });
        }
        compareCall += 1;
        if (compareCall === 1) {
          // Non-string masked_text -> INVALID_RESPONSE, sanitized alert, Hot LLM untouched
          return new Response(
            JSON.stringify({
              tracks: { l1_only: { masked_text: { bad: true } } },
            }),
            { headers: { "Content-Type": "application/json" }, status: 200 },
          );
        }
        if (compareCall === 2) {
          // Valid track + omitted classifier_status -> renders masked text, Hot LLM stays ready
          return new Response(
            JSON.stringify({
              tracks: {
                l1_only: {
                  available: true,
                  degraded: false,
                  engine: "l1_only",
                  entity_counts: { EMAIL: 1 },
                  finding_count: 1,
                  latency_ms: 4,
                  masked_text: "hello [EMAIL_1]",
                  spans: [],
                },
              },
            }),
            { headers: { "Content-Type": "application/json" }, status: 200 },
          );
        }
        if (compareCall === 3) {
          // Valid track + malformed classifier_status: { bad: true } -> renders masked text, Hot LLM stays ready
          return new Response(
            JSON.stringify({
              classifier_status: { bad: true },
              tracks: {
                l1_only: {
                  available: true,
                  degraded: false,
                  engine: "l1_only",
                  entity_counts: { EMAIL: 1 },
                  finding_count: 1,
                  latency_ms: 5,
                  masked_text: "masked-2 [EMAIL_1]",
                  spans: [],
                },
              },
            }),
            { headers: { "Content-Type": "application/json" }, status: 200 },
          );
        }
        if (compareCall === 4) {
          // Valid track + poisoned classifier_status: { toString: null } -> renders masked text, Hot LLM stays ready
          return new Response(
            JSON.stringify({
              classifier_status: { toString: null },
              tracks: {
                l1_only: {
                  available: true,
                  degraded: false,
                  engine: "l1_only",
                  entity_counts: { EMAIL: 1 },
                  finding_count: 1,
                  latency_ms: 6,
                  masked_text: "masked-3 [EMAIL_1]",
                  spans: [],
                },
              },
            }),
            { headers: { "Content-Type": "application/json" }, status: 200 },
          );
        }
        // Call 5: Valid track + valid classifier_status -> updates overview.classifier_status in cache
        return new Response(
          JSON.stringify({
            classifier_status: {
              active_engine: "hot_llm",
              hot_llm_available: true,
              hot_llm_model: "qwen3-8b-updated",
            },
            tracks: {
              hot_llm: {
                available: true,
                degraded: false,
                engine: "hot_llm",
                entity_counts: { EMAIL: 1 },
                finding_count: 1,
                latency_ms: 9,
                masked_text: "masked-4 [EMAIL_1]",
                model_id: "qwen3-8b-updated",
                spans: [],
              },
            },
          }),
          { headers: { "Content-Type": "application/json" }, status: 200 },
        );
      });

    const pageClient = createPrivacyRouterClient({
      baseUrl: "http://127.0.0.1:8080",
      computerId: "comp-qa",
      fetchImpl: pageFetch,
      tenantId: "tenant-qa",
    });

    renderPrivacyRouterPage(pageClient);
    await screen.findByText(/Hot model ready · qwen3-8b-qa/);

    const details = screen.getByTestId<HTMLDetailsElement>(
      "privacy-advanced-tools",
    );
    fireEvent.click(details.querySelector("summary")!);
    details.open = true;
    fireEvent.click(
      document.querySelector('[data-airlock-sample-preset="credentials"]')!,
    );
    const submitBtn = document.querySelector(
      '[data-airlock-dry-run-submit="true"]',
    ) as HTMLButtonElement;
    const tester = document.querySelector(
      '[data-airlock-dry-run-tester="true"]',
    ) as HTMLElement;

    // Call 1: non-string masked_text -> alert shown, Hot LLM untouched
    fireEvent.click(submitBtn);
    const alert = await within(tester).findByRole("alert");
    assertSanitized(alert.textContent ?? "");
    expect(screen.getByText(/Hot model ready · qwen3-8b-qa/)).toBeVisible();
    expect(screen.queryByText(/No hot model loaded/i)).toBeNull();

    // Call 2: valid track + omitted classifier_status -> renders masked text, Hot LLM untouched
    fireEvent.click(submitBtn);
    expect(await within(tester).findByText("hello [EMAIL_1]")).toBeVisible();
    expect(screen.getByText(/Hot model ready · qwen3-8b-qa/)).toBeVisible();
    expect(screen.queryByText(/No hot model loaded/i)).toBeNull();

    // Call 3: valid track + classifier_status: { bad: true } -> renders masked text, Hot LLM untouched
    fireEvent.click(submitBtn);
    expect(await within(tester).findByText("masked-2 [EMAIL_1]")).toBeVisible();
    expect(screen.getByText(/Hot model ready · qwen3-8b-qa/)).toBeVisible();
    expect(screen.queryByText(/No hot model loaded/i)).toBeNull();

    // Call 4: valid track + classifier_status: { toString: null } -> renders masked text, Hot LLM untouched
    fireEvent.click(submitBtn);
    expect(await within(tester).findByText("masked-3 [EMAIL_1]")).toBeVisible();
    expect(screen.getByText(/Hot model ready · qwen3-8b-qa/)).toBeVisible();
    expect(screen.queryByText(/No hot model loaded/i)).toBeNull();

    // Call 5: valid track + valid classifier_status -> updates overview.classifier_status in cache
    fireEvent.click(submitBtn);
    expect(await within(tester).findByText("masked-4 [EMAIL_1]")).toBeVisible();
    expect(
      await screen.findByText(/Hot model ready · qwen3-8b-updated/),
    ).toBeVisible();
  });
});
