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
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { clearToasts, getToastsSnapshot } from "@/components/ui/toast-store";
import {
  BackendAirlockEventsList,
  RoomAirlockDecisionBanner,
} from "@/features/local-jury/airlock-room-feedback";
import { ComposerPrivacyShield } from "@/features/local-jury/composer-privacy-shield";
import { purgeVolatileAirlockMessages } from "@/features/local-jury/volatile-airlock-store";
import { AgentRuntimeContextCard } from "@/features/rooms/members/agent-runtime-context-card";
import { BackgroundSavingsSection } from "@/features/settings/background-savings-section";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { resetLanguageForTest, translate } from "@/i18n/language";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

import {
  createPrivacyRouterClient,
  normalizePrivacyRouterOverview,
  PrivacyRouterApiError,
  type AirlockAuditEvent,
  type GlossaryEntry,
  type PendingAirlockDecision,
  type PrivacyPolicyState,
  type PrivacyRouterClient,
  type PrivacyRouterOverview,
  type SavingsCockpitSnapshot,
} from "./api";
import { PrivacyRouterPage } from "./privacy-router-page";
import {
  formatWorkloadLabel,
  SavingsCockpitCard,
} from "./savings-cockpit-card";

const RAW_SOCKET_ENOENT =
  "dial unix /Users/qa_host/.lingerx/daemon.sock: connect: ENOENT";

afterEach(() => {
  cleanup();
  clearToasts();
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
  expect(text).not.toContain("Cannot convert object");
}

function makeOverview(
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
      mode: "standard",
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
      per_task: [
        {
          cloudCalls: 0,
          cloudInputTokens: 0,
          cloudOutputTokens: 0,
          cloudSpentUsd: 0,
          escalatedCalls: 0,
          localCalls: 30,
          localInputTokens: 1_200_000,
          localOutputTokens: 200_000,
          savedUsd: 18.4,
          taskKind: "background_memory",
        },
      ],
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
      entity_counts: { API_KEY: 3, EMAIL: 2 },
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

function makePendingDecision(
  overrides: Partial<PendingAirlockDecision> = {},
): PendingAirlockDecision {
  return {
    choices: ["pseudonymize_and_send", "fallback_local", "abort"],
    created_at: "2026-12-30T10:01:00Z",
    decision_id: "dec-qa-1",
    endpoint: "https://api.example.test/v1/messages",
    entity_counts: { PRIVATE_KEY: 1 },
    in_flight: false,
    origin_verified: true,
    reason: "Detected private key material",
    room_id: "room-dm-codex",
    run_id: "run-qa-1",
    session_id: "sess-qa",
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

describe("issue #3684: privacy-router, local-jury, and settings P1 resilience", () => {
  it("P1-1: normalizes malformed savings.monthKey and per_task[].taskKind across GET overview, PUT reference-model, SavingsCockpitCard, and BackgroundSavingsSection", async () => {
    const poisonedSavings: Record<string, unknown> = {
      local_offload_ratio_pct: 78,
      monthKey: { toString: null },
      month_cloud_spent_usd: 3.2,
      month_saved_usd: 30.9,
      per_task: [
        {
          cloudCalls: 2,
          localCalls: 6,
          savedUsd: 12.5,
          taskKind: { bad: true },
        },
        {
          cloudCalls: { toString: null },
          localCalls: { toString: null },
          savedUsd: { toString: null },
          taskKind: { toString: null },
        },
        {
          cloudCalls: 0,
          cloudInputTokens: 0,
          cloudOutputTokens: 0,
          cloudSpentUsd: 0,
          escalatedCalls: 0,
          localCalls: 30,
          localInputTokens: 1_200_000,
          localOutputTokens: 200_000,
          savedUsd: 18.4,
          taskKind: "background_memory",
        },
      ],
      referenceModelId: "claude-sonnet-4-5",
      total_cloud_calls: 2,
      total_escalated_calls: 0,
      total_local_calls: 36,
      total_saved_tokens: 2_000_000,
      updated_at: "2026-12-30T10:00:00Z",
    };

    // Direct helper & component defense-in-depth (even bypassing client normalizer)
    expect(
      formatWorkloadLabel({ toString: null } as unknown as string, translate),
    ).toBe("");
    expect(
      formatWorkloadLabel({ bad: true } as unknown as string, translate),
    ).toBe("");

    render(
      <SavingsCockpitCard
        pricingModels={makeOverview().pricing_models}
        snapshot={poisonedSavings as unknown as SavingsCockpitSnapshot}
      />,
    );
    expect(screen.getByText("$30.90")).toBeVisible();
    expect(screen.getByText("Background memory")).toBeVisible();
    expect(document.body.textContent).not.toContain("[object Object]");
    cleanup();

    // Real HTTP client GET overview + PUT reference-model normalization
    const overviewPayload = {
      ...makeOverview(),
      savings: {
        ...poisonedSavings,
        monthKey: { bad: true },
      },
    };
    let putReferenceCalls = 0;
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockImplementation(async (_u, init) => {
        if (init?.method === "PUT") {
          putReferenceCalls += 1;
          return new Response(
            JSON.stringify({
              ...poisonedSavings,
              monthKey: { toString: null },
              referenceModelId: "gpt-5",
            }),
            {
              headers: { "Content-Type": "application/json" },
              status: 200,
            },
          );
        }
        return new Response(JSON.stringify(overviewPayload), {
          headers: { "Content-Type": "application/json" },
          status: 200,
        });
      });
    const httpClient = createPrivacyRouterClient({
      baseUrl: "http://127.0.0.1:8080",
      computerId: "comp-qa",
      fetchImpl: fetchMock,
      tenantId: "tenant-qa",
    });

    renderPrivacyRouterPage(httpClient);
    expect(await screen.findByText("$30.90")).toBeVisible();
    expect(screen.getByText("Background memory")).toBeVisible();
    expect(document.body.textContent).not.toContain("[object Object]");

    // Trigger PUT /savings/reference-model returning monthKey:{toString:null} & taskKind:{bad:true}
    fireEvent.click(
      screen.getByRole("combobox", {
        name: "Select reference cloud pricing model",
      }),
    );
    fireEvent.click(await screen.findByRole("option", { name: "GPT-5" }));
    await waitFor(() => expect(putReferenceCalls).toBe(1));
    expect(screen.getByText("Background memory")).toBeVisible();
    expect(document.body.textContent).not.toContain("[object Object]");
    cleanup();

    // BackgroundSavingsSection rejects non-object truthy savings ("invalid") instead of rendering fake $0.00 card
    const runtime = createTestTeamHubRuntime();
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/privacy-router",
      () => ({
        ...makeOverview(),
        savings: "invalid",
      }),
    );
    const qcInvalid = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <TeamHubRuntimeProvider runtime={runtime}>
        <QueryClientProvider client={qcInvalid}>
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
    expect(
      await screen.findByText(/Live SavingsLedger telemetry isn't available/i),
    ).toBeVisible();
    expect(
      document.querySelector('[data-savings-cockpit-card="true"]'),
    ).toBeNull();
    cleanup();

    // BackgroundSavingsSection surfaces sanitized alert when PUT /savings/reference-model fails with socket ENOENT
    const runtimeErr = createTestTeamHubRuntime();
    runtimeErr.server.on(
      "GET",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/privacy-router",
      () => ({
        ...makeOverview(),
        savings: poisonedSavings,
      }),
    );
    runtimeErr.server.on(
      "PUT",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/privacy-router/savings/reference-model",
      () => teamHubErrorResponse(502, "DAEMON_PROXY_FAILED", RAW_SOCKET_ENOENT),
    );
    const qcErr = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <TeamHubRuntimeProvider runtime={runtimeErr}>
        <QueryClientProvider client={qcErr}>
          <MemoryRouter>
            <BackgroundSavingsSection
              computerId="comp-qa"
              online
              tenantId={runtimeErr.seed.tenant.id}
            />
          </MemoryRouter>
        </QueryClientProvider>
      </TeamHubRuntimeProvider>,
    );
    expect(await screen.findByText("Background memory")).toBeVisible();
    expect(document.body.textContent).not.toContain("[object Object]");

    fireEvent.click(
      screen.getByRole("combobox", {
        name: "Select reference cloud pricing model",
      }),
    );
    fireEvent.click(await screen.findByRole("option", { name: "GPT-5" }));
    const alert = await screen.findByRole("alert");
    assertSanitized(alert.textContent ?? "");
  });

  it("P1-2: submitDecision rejects 200 OK HTML and 200 OK null without removing pending card or showing fake success, while preserving 204 and empty-body legacy_no_receipt", async () => {
    const legacyFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(new Response("", { status: 200 }))
      .mockResolvedValueOnce(
        new Response("<html><body>502 Bad Gateway</body></html>", {
          headers: { "Content-Type": "text/html" },
          status: 200,
        }),
      )
      .mockResolvedValueOnce(
        new Response("null", {
          headers: { "Content-Type": "application/json" },
          status: 200,
        }),
      );
    const client = createPrivacyRouterClient({
      baseUrl: "http://127.0.0.1:8080",
      computerId: "comp-qa",
      fetchImpl: legacyFetch,
      tenantId: "tenant-qa",
    });

    const receipt204 = await client.submitDecision(
      "dec-204",
      "pseudonymize_and_send",
    );
    expect(receipt204).toMatchObject({
      auto_resume_allowed: false,
      auto_resume_reason: "legacy_no_receipt",
      decision_id: "dec-204",
    });

    const receiptEmpty = await client.submitDecision(
      "dec-empty",
      "pseudonymize_and_send",
    );
    expect(receiptEmpty).toMatchObject({
      auto_resume_allowed: false,
      auto_resume_reason: "legacy_no_receipt",
      decision_id: "dec-empty",
    });

    await expect(
      client.submitDecision("dec-html", "pseudonymize_and_send"),
    ).rejects.toMatchObject({
      code: "INVALID_RESPONSE",
      name: "PrivacyRouterApiError",
    });

    await expect(
      client.submitDecision("dec-null", "pseudonymize_and_send"),
    ).rejects.toMatchObject({
      code: "INVALID_RESPONSE",
      name: "PrivacyRouterApiError",
    });

    // End-to-end PrivacyRouterPage check: pending card retained, no fake "Decision saved.", sanitized alert displayed
    const overviewWithDecision = makeOverview({
      pending_decisions: [makePendingDecision()],
    });
    const pageFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(JSON.stringify(overviewWithDecision), {
          headers: { "Content-Type": "application/json" },
          status: 200,
        }),
      )
      .mockResolvedValueOnce(
        new Response("<html><body>502 Bad Gateway</body></html>", {
          headers: { "Content-Type": "text/html" },
          status: 200,
        }),
      )
      .mockResolvedValueOnce(
        new Response("null", {
          headers: { "Content-Type": "application/json" },
          status: 200,
        }),
      );
    const pageClient = createPrivacyRouterClient({
      baseUrl: "http://127.0.0.1:8080",
      computerId: "comp-qa",
      fetchImpl: pageFetch,
      tenantId: "tenant-qa",
    });

    renderPrivacyRouterPage(pageClient);
    const approveBtn = await screen.findByRole("button", {
      name: "Pseudonymize & send",
    });

    // 1. 200 OK HTML
    fireEvent.click(approveBtn);
    const htmlAlert = await screen.findByRole("alert");
    assertSanitized(htmlAlert.textContent ?? "");
    expect(screen.queryByText(/Decision saved/i)).toBeNull();
    expect(
      document.querySelector('[data-privacy-decision-card="true"]'),
    ).not.toBeNull();

    // 2. 200 OK null
    fireEvent.click(approveBtn);
    await waitFor(() => expect(pageFetch).toHaveBeenCalledTimes(3));
    expect(screen.queryByText(/Decision saved/i)).toBeNull();
    expect(
      document.querySelector('[data-privacy-decision-card="true"]'),
    ).not.toBeNull();
    for (const alertEl of screen.getAllByRole("alert")) {
      assertSanitized(alertEl.textContent ?? "");
    }
  });

  it("P1-3: sanitizes DAEMON_PROXY_FAILED socket ENOENT at client boundary and Room dual surfaces while preserving clean validation errors", async () => {
    // Client boundary preserves clean user-facing validation errors and scrubs DAEMON_PROXY_FAILED / socket ENOENT
    const boundaryFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            error: {
              code: "DAEMON_PROXY_FAILED",
              message: RAW_SOCKET_ENOENT,
            },
          }),
          { headers: { "Content-Type": "application/json" }, status: 502 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            error: {
              code: "INVALID_ARGUMENT",
              message: "Term already exists",
            },
          }),
          { headers: { "Content-Type": "application/json" }, status: 400 },
        ),
      );
    const boundaryClient = createPrivacyRouterClient({
      baseUrl: "http://127.0.0.1:8080",
      computerId: "comp-qa",
      fetchImpl: boundaryFetch,
      tenantId: "tenant-qa",
    });

    await expect(
      boundaryClient.updatePrivacyPolicy({ mode: "strict" }),
    ).rejects.toSatisfy((err: unknown) => {
      expect(err).toBeInstanceOf(PrivacyRouterApiError);
      const apiErr = err as PrivacyRouterApiError;
      expect(apiErr.code).toBe("DAEMON_PROXY_FAILED");
      assertSanitized(apiErr.message);
      return true;
    });

    await expect(boundaryClient.updateGlossary([])).rejects.toMatchObject({
      code: "INVALID_ARGUMENT",
      message: "Term already exists",
      name: "PrivacyRouterApiError",
    });

    // Room dual surfaces: ComposerPrivacyShield popover alert AND RoomAirlockDecisionBanner danger toast
    const overviewWithDecision = makeOverview({
      pending_decisions: [makePendingDecision()],
    });
    const leakFetch = vi.fn<typeof fetch>().mockImplementation(async (url) => {
      const target =
        typeof url === "string"
          ? url
          : url instanceof URL
            ? url.toString()
            : url.url;
      if (target.endsWith("/privacy-router")) {
        return new Response(JSON.stringify(overviewWithDecision), {
          headers: { "Content-Type": "application/json" },
          status: 200,
        });
      }
      return new Response(
        JSON.stringify({
          error: {
            code: "DAEMON_PROXY_FAILED",
            message: RAW_SOCKET_ENOENT,
          },
        }),
        { headers: { "Content-Type": "application/json" }, status: 502 },
      );
    });
    const roomClient = createPrivacyRouterClient({
      baseUrl: "http://127.0.0.1:8080",
      computerId: "comp-qa",
      fetchImpl: leakFetch,
      tenantId: "tenant-qa",
    });

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter>
          <RoomAirlockDecisionBanner
            client={roomClient}
            computerId="comp-qa"
            currentRoomId="room-dm-codex"
            decisions={overviewWithDecision.pending_decisions}
            tenantId="tenant-qa"
          />
          <ComposerPrivacyShield
            channelOverride={{ kind: "protected", via: "byok" }}
            client={roomClient}
            computerId="comp-qa"
            draftBody=""
            roomId="room-dm-codex"
            tenantId="tenant-qa"
          />
        </MemoryRouter>
      </QueryClientProvider>,
    );

    // 1. Trigger RoomAirlockDecisionBanner danger Toast
    clearToasts();
    fireEvent.click(
      document.querySelector('[data-room-airlock-abort="true"]')!,
    );
    await waitFor(() => expect(getToastsSnapshot().length).toBeGreaterThan(0));
    const dangerToast = getToastsSnapshot().find(
      (toast) => toast.tone === "danger",
    );
    expect(dangerToast).toBeDefined();
    assertSanitized(dangerToast?.message ?? "");

    // 2. Trigger ComposerPrivacyShield popover error on PATCH /policy & PUT /glossary
    const trigger = await screen.findByRole("button", {
      name: /Privacy protection status and controls/i,
    });
    fireEvent.click(trigger);

    const strictBtn = document.querySelector(
      '[data-policy-mode-option="strict"]',
    ) as HTMLButtonElement;
    fireEvent.click(strictBtn);

    await waitFor(() => {
      const errorBox = document.querySelector(
        '[data-privacy-shield-error="true"]',
      );
      expect(errorBox).not.toBeNull();
      assertSanitized(errorBox?.textContent ?? "");
    });

    const termInput = within(
      document.querySelector(
        '[data-privacy-glossary-form="true"]',
      ) as HTMLElement,
    ).getByLabelText("Protected term");
    fireEvent.change(termInput, { target: { value: "Project Helios" } });
    fireEvent.click(screen.getByRole("button", { name: "Add term" }));
    await waitFor(() => {
      const errorBox = document.querySelector(
        '[data-privacy-shield-error="true"]',
      );
      expect(errorBox).not.toBeNull();
      assertSanitized(errorBox?.textContent ?? "");
    });
  });

  it("P1-3: ComposerPrivacyShield enforces synchronous useRef write locks on policy, glossary add/remove/undo and unlocks in finally on success and error", async () => {
    let serverOverview = makeOverview({
      pending_decisions: [makePendingDecision()],
    });

    let resolvePolicy1!: (value: PrivacyPolicyState) => void;
    let rejectPolicy2!: (error: Error) => void;
    const updatePrivacyPolicy = vi
      .fn<PrivacyRouterClient["updatePrivacyPolicy"]>()
      .mockImplementationOnce(
        () =>
          new Promise<PrivacyPolicyState>((resolve) => {
            resolvePolicy1 = (value) => {
              serverOverview = { ...serverOverview, policy: value };
              resolve(value);
            };
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<PrivacyPolicyState>((_resolve, reject) => {
            rejectPolicy2 = reject;
          }),
      )
      .mockImplementationOnce(async (patch) => {
        const nextPolicy = { ...serverOverview.policy, ...patch };
        serverOverview = { ...serverOverview, policy: nextPolicy };
        return nextPolicy;
      });

    let resolveGlossaryAdd!: (value: readonly GlossaryEntry[]) => void;
    let resolveGlossaryRemove!: (value: readonly GlossaryEntry[]) => void;
    let rejectGlossaryUndo!: (error: Error) => void;
    const updateGlossary = vi
      .fn<PrivacyRouterClient["updateGlossary"]>()
      .mockImplementationOnce(
        () =>
          new Promise<readonly GlossaryEntry[]>((resolve) => {
            resolveGlossaryAdd = (value) => {
              serverOverview = { ...serverOverview, glossary: value };
              resolve(value);
            };
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<readonly GlossaryEntry[]>((resolve) => {
            resolveGlossaryRemove = (value) => {
              serverOverview = { ...serverOverview, glossary: value };
              resolve(value);
            };
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<readonly GlossaryEntry[]>((_resolve, reject) => {
            rejectGlossaryUndo = reject;
          }),
      )
      .mockImplementationOnce(async (entries) => {
        serverOverview = { ...serverOverview, glossary: entries };
        return entries;
      });

    const client: PrivacyRouterClient = {
      getOverview: vi.fn(async () => serverOverview),
      purgeSessionVault: vi.fn(),
      setReferenceModel: vi.fn(),
      submitDecision: vi.fn(),
      updateGlossary,
      updatePrivacyPolicy,
    };

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter>
          <ComposerPrivacyShield
            channelOverride={{ kind: "protected", via: "byok" }}
            client={client}
            computerId="comp-qa"
            draftBody=""
            roomId="room-dm-codex"
            tenantId="tenant-qa"
          />
        </MemoryRouter>
      </QueryClientProvider>,
    );

    const trigger = await screen.findByRole("button", {
      name: /Privacy protection status and controls/i,
    });
    fireEvent.click(trigger);

    // 1. Same-frame double-click on Strict -> strictly 1x PATCH /policy
    const strictBtn = document.querySelector(
      '[data-policy-mode-option="strict"]',
    ) as HTMLButtonElement;
    fireEvent.click(strictBtn);
    fireEvent.click(strictBtn);
    await waitFor(() => expect(updatePrivacyPolicy).toHaveBeenCalledTimes(1));

    // Settle success -> unlocks cleanly for downgrade to Off
    resolvePolicy1({ ...serverOverview.policy, mode: "strict" });
    await waitFor(() =>
      expect(strictBtn).toHaveAttribute("aria-pressed", "true"),
    );

    const offBtn = document.querySelector(
      '[data-policy-mode-option="off"]',
    ) as HTMLButtonElement;
    fireEvent.click(offBtn);
    const confirmDialog = await screen.findByRole("dialog", {
      name: /Turn off Privacy Airlock/i,
    });
    const confirmOffBtn = within(confirmDialog).getByRole("button", {
      name: /Turn off airlock/i,
    });
    fireEvent.click(confirmOffBtn);
    fireEvent.click(confirmOffBtn);
    await waitFor(() => expect(updatePrivacyPolicy).toHaveBeenCalledTimes(2));

    // Settle error -> unlocks cleanly in finally so next click succeeds
    rejectPolicy2(new Error(RAW_SOCKET_ENOENT));
    await waitFor(() => {
      const errorBox = document.querySelector(
        '[data-privacy-shield-error="true"]',
      );
      expect(errorBox).not.toBeNull();
      assertSanitized(errorBox?.textContent ?? "");
    });
    const standardBtn = document.querySelector(
      '[data-policy-mode-option="standard"]',
    ) as HTMLButtonElement;
    fireEvent.click(standardBtn);
    await waitFor(() => expect(updatePrivacyPolicy).toHaveBeenCalledTimes(3));

    // 2. Same-frame double-click on Add term -> strictly 1x PUT /glossary
    const form = document.querySelector(
      '[data-privacy-glossary-form="true"]',
    ) as HTMLElement;
    const termInput = within(form).getByLabelText("Protected term");
    const addBtn = within(form).getByRole("button", { name: "Add term" });
    fireEvent.change(termInput, { target: { value: "Project Helios" } });
    fireEvent.click(addBtn);
    fireEvent.click(addBtn);
    await waitFor(() => expect(updateGlossary).toHaveBeenCalledTimes(1));

    const addedList: readonly GlossaryEntry[] = [
      ...serverOverview.glossary,
      { category: "COMPANY", term: "Project Helios", whole_word: true },
    ];
    resolveGlossaryAdd(addedList);
    await waitFor(() => expect(termInput).toHaveValue(""));

    // 3. Same-frame double-click on Remove -> strictly 1x PUT /glossary
    const removeBtn = await screen.findByRole("button", {
      name: /Remove glossary term Project Helios/i,
    });
    fireEvent.click(removeBtn);
    fireEvent.click(removeBtn);
    await waitFor(() => expect(updateGlossary).toHaveBeenCalledTimes(2));
    resolveGlossaryRemove([
      { category: "COMPANY", term: "Project Aurora", whole_word: true },
    ]);

    // 4. Same-frame double-click on Undo -> strictly 1x PUT /glossary, unlocks on error
    const undoBtn = await screen.findByRole("button", { name: "Undo" });
    fireEvent.click(undoBtn);
    fireEvent.click(undoBtn);
    await waitFor(() => expect(updateGlossary).toHaveBeenCalledTimes(3));
    rejectGlossaryUndo(new Error(RAW_SOCKET_ENOENT));
    await waitFor(() => {
      const errorBox = document.querySelector(
        '[data-privacy-shield-error="true"]',
      );
      expect(errorBox).not.toBeNull();
      assertSanitized(errorBox?.textContent ?? "");
    });
    // Retry Undo succeeds after unlock
    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    await waitFor(() => expect(updateGlossary).toHaveBeenCalledTimes(4));
  });

  it("P1-4: normalizes poisoned session_audit and recent_events ({ toString: null }) across overview, ComposerPrivacyShield, RoomAirlockDecisionBanner, BackendAirlockEventsList, and AgentRuntimeContextCard", async () => {
    const poisonedRaw = {
      ...makeOverview({
        pending_decisions: [makePendingDecision()],
      }),
      recent_events: [
        null,
        { id: { toString: null }, total_masked: { toString: null } },
        {
          action: "pseudonymize",
          endpoint: "/v1/messages",
          entity_counts: { api_key: 3, email: { toString: null } },
          id: "ev-valid-1",
          rehydrated_count: 2,
          timestamp: "2026-12-30T10:00:00Z",
          total_masked: { toString: null },
        },
      ],
      session_audit: {
        allowed_count: { toString: null },
        blocked_count: 1,
        entity_counts: {
          __proto__: 99,
          api_key: 3,
          email: { toString: null },
        },
        last_activity: { toString: null },
        pseudonymized_count: 2,
        session_id: "sess-qa",
        total_masked: { toString: null },
        total_rehydrated: { toString: null },
        total_requests: { toString: null },
      },
    };

    const normalized = normalizePrivacyRouterOverview(
      poisonedRaw as unknown as PrivacyRouterOverview,
    );
    expect(normalized.session_audit.total_masked).toBe(0);
    expect(normalized.session_audit.total_rehydrated).toBe(0);
    expect(normalized.session_audit.total_requests).toBe(0);
    expect(normalized.session_audit.entity_counts).toEqual({ API_KEY: 3 });
    expect(normalized.recent_events).toHaveLength(1);
    expect(normalized.recent_events?.[0]).toMatchObject({
      entity_counts: { API_KEY: 3 },
      id: "ev-valid-1",
      rehydrated_count: 2,
      total_masked: 0,
    });

    // BackendAirlockEventsList direct defense-in-depth with raw poisoned array
    render(
      <BackendAirlockEventsList
        events={
          poisonedRaw.recent_events as unknown as readonly AirlockAuditEvent[]
        }
      />,
    );
    expect(screen.getByText(/API Keys ×3/i)).toBeVisible();
    cleanup();

    // ComposerPrivacyShield + RoomAirlockDecisionBanner render cleanly and preserve API Keys 3
    const shieldClient: PrivacyRouterClient = {
      getOverview: vi.fn().mockResolvedValue(poisonedRaw),
      purgeSessionVault: vi.fn(),
      setReferenceModel: vi.fn(),
      submitDecision: vi.fn(),
      updateGlossary: vi.fn(),
      updatePrivacyPolicy: vi.fn(),
    };
    const qcRoom = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={qcRoom}>
        <MemoryRouter>
          <RoomAirlockDecisionBanner
            client={shieldClient}
            computerId="comp-qa"
            currentRoomId="room-dm-codex"
            decisions={[
              makePendingDecision({
                entity_counts: {
                  API_KEY: 3,
                  EMAIL: { toString: null } as unknown as number,
                },
              }),
            ]}
            tenantId="tenant-qa"
          />
          <ComposerPrivacyShield
            channelOverride={{ kind: "protected", via: "byok" }}
            client={shieldClient}
            computerId="comp-qa"
            draftBody=""
            roomId="room-dm-codex"
            tenantId="tenant-qa"
          />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    const trigger = await screen.findByRole("button", {
      name: /Privacy protection status and controls/i,
    });
    fireEvent.click(trigger);
    const categoryList = document.querySelector(
      '[data-privacy-category-list="true"]',
    );
    expect(categoryList).not.toBeNull();
    expect(categoryList?.textContent).toContain("API Keys");
    expect(categoryList?.textContent).toContain("3");
    cleanup();

    // AgentRuntimeContextCard survives poisoned session_audit without crashing
    const runtime = createTestTeamHubRuntime();
    runtime.server
      .on("GET", "/v0/rooms/{roomId}/context-telemetry", () => ({
        items: [],
        room_id: "room-dm-codex",
      }))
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

    const qcCard = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={qcCard}>
        <AgentRuntimeContextCard
          actorId="actor-builder"
          client={runtime.client}
          privacyClientOverride={shieldClient}
          roomId="room-dm-codex"
          tenantId="tenant-qa"
        />
      </QueryClientProvider>,
    );
    expect(
      await screen.findByTestId("agent-runtime-context-card"),
    ).toBeVisible();
  });

  it("preserves glossary input text when PUT /glossary fails and clears it after a successful retry", async () => {
    const overview = makeOverview();
    const updateGlossary = vi
      .fn<PrivacyRouterClient["updateGlossary"]>()
      .mockRejectedValueOnce(
        new PrivacyRouterApiError({
          code: "DAEMON_PROXY_FAILED",
          message: RAW_SOCKET_ENOENT,
          status: 502,
        }),
      )
      .mockResolvedValueOnce([
        ...overview.glossary,
        { category: "COMPANY", term: "Project Vega", whole_word: true },
      ]);

    const client: PrivacyRouterClient = {
      getOverview: vi.fn().mockResolvedValue(overview),
      purgeSessionVault: vi.fn(),
      setReferenceModel: vi.fn(),
      submitDecision: vi.fn(),
      updateGlossary,
      updatePrivacyPolicy: vi.fn(),
    };

    renderPrivacyRouterPage(client);
    const termInput = await screen.findByLabelText(/Protected term/i);
    const addBtn = screen.getByRole("button", { name: /Add term/i });

    fireEvent.change(termInput, { target: { value: "Project Vega" } });
    fireEvent.click(addBtn);

    const alert = await screen.findByRole("alert");
    assertSanitized(alert.textContent ?? "");
    // Input preserved on failed save so user does not lose typed term
    expect(termInput).toHaveValue("Project Vega");

    // Retrying succeeds and clears the input
    fireEvent.click(addBtn);
    await waitFor(() => expect(updateGlossary).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(termInput).toHaveValue(""));
  });

  it("P1-1 follow-up: hides SavingsCockpitCard on non-object savings in direct callers and PrivacyRouterPage while preserving genuine $0 snapshots", async () => {
    const pricingModels = makeOverview().pricing_models;

    // 1. Direct SavingsCockpitCard returns null on non-object snapshots (zero fake $0.00 card)
    for (const invalidSnapshot of ["invalid", [], null, undefined] as const) {
      const { container, unmount } = render(
        <SavingsCockpitCard
          pricingModels={pricingModels}
          snapshot={invalidSnapshot as unknown as SavingsCockpitSnapshot}
        />,
      );
      expect(container.firstChild).toBeNull();
      expect(
        container.querySelector('[data-savings-cockpit-card="true"]'),
      ).toBeNull();
      expect(container.textContent).not.toContain("$0.00");
      unmount();
    }

    // 2. Direct SavingsCockpitCard keeps rendering genuine $0 plain-object snapshots
    const genuineZeroSnapshot: SavingsCockpitSnapshot = {
      local_offload_ratio_pct: 0,
      monthKey: "2026-12",
      month_cloud_spent_usd: 0,
      month_saved_usd: 0,
      per_task: [],
      referenceModelId: "claude-sonnet-4-5",
      total_cloud_calls: 0,
      total_escalated_calls: 0,
      total_local_calls: 0,
      total_saved_tokens: 0,
      updated_at: "2026-12-30T10:00:00Z",
    };
    render(
      <SavingsCockpitCard
        pricingModels={pricingModels}
        snapshot={genuineZeroSnapshot}
      />,
    );
    expect(
      document.querySelector('[data-savings-cockpit-card="true"]'),
    ).not.toBeNull();
    expect(
      document.querySelector('[data-savings-usd="true"]'),
    ).toHaveTextContent("$0.00");
    cleanup();

    // 3. Non-everyday PrivacyRouterPage receiving non-object savings renders unavailable hint, zero fake $0.00 card
    for (const invalidSavings of ["invalid", [], null] as const) {
      const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
        new Response(
          JSON.stringify({
            ...makeOverview(),
            savings: invalidSavings,
          }),
          {
            headers: { "Content-Type": "application/json" },
            status: 200,
          },
        ),
      );
      const httpClient = createPrivacyRouterClient({
        baseUrl: "http://127.0.0.1:8080",
        computerId: "comp-qa",
        fetchImpl: fetchMock,
        tenantId: "tenant-qa",
      });

      renderPrivacyRouterPage(httpClient);
      expect(
        await screen.findByText(
          /Live SavingsLedger telemetry isn't available/i,
        ),
      ).toBeVisible();
      expect(
        document.querySelector('[data-savings-cockpit-card="true"]'),
      ).toBeNull();
      expect(document.body.textContent).not.toContain("$0.00");
      cleanup();
    }
  });
});
