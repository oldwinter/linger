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

import {
  extractEffectivePrivacyPolicyLock,
  parseEnterpriseCustomRules,
  type EnterpriseSecurityPolicy,
} from "@/features/enterprise/enterprise-discovery";
import { BackgroundSavingsSection } from "@/features/settings/background-savings-section";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { resetLanguageForTest } from "@/i18n/language";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { AirlockDryRunTester } from "./airlock-dry-run-tester";
import {
  createPrivacyRouterClient,
  PrivacyRouterApiError,
  type PendingAirlockDecision,
  type PrivacyClassifierCompareResponse,
  type PrivacyPolicyState,
  type PrivacyRouterClient,
  type PrivacyRouterOverview,
  type SavingsCockpitSnapshot,
} from "./api";
import { PrivacyRouterPage } from "./privacy-router-page";
import { PrivacyAirlockSettingsPanel } from "./privacy-shield-popover";

const RAW_SOCKET_ENOENT =
  "dial unix /Users/victim/.lingerx/run/daemon.sock: connect: ENOENT";
const RAW_HTML_SYNTAX_ERROR =
  "Unexpected token '<', \"<html>502 \"... is not valid JSON";

afterEach(() => {
  cleanup();
  resetLanguageForTest();
});

function assertSanitized(text: string) {
  expect(text).not.toContain("/Users/victim");
  expect(text).not.toContain("daemon.sock");
  expect(text).not.toContain("ENOENT");
  expect(text).not.toContain("Unexpected token");
  expect(text).not.toContain("is not valid JSON");
  expect(text).not.toContain("SyntaxError");
  expect(text).not.toContain("Cannot read properties");
  expect(text).not.toContain("TypeError");
}

function makeOverview(
  computerId = "comp-alpha",
  overrides: Partial<PrivacyRouterOverview> = {},
): PrivacyRouterOverview {
  return {
    classifier_status: {
      active_engine: "hot_llm",
      hot_llm_available: true,
      hot_llm_model:
        computerId === "comp-alpha" ? "qwen3-8b-alpha" : "qwen3-8b-beta",
    },
    computer_id: computerId,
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
      month_saved_usd: 20,
      per_task: [],
      referenceModelId: "claude-sonnet-4-5",
      total_cloud_calls: 2,
      total_escalated_calls: 0,
      total_local_calls: 6,
      total_saved_tokens: 1_500_000,
      updated_at: "2026-12-30T10:00:00Z",
    },
    session_audit: {
      allowed_count: 3,
      blocked_count: 1,
      entity_counts: { EMAIL: 2 },
      last_activity: "2026-12-30T10:00:00Z",
      pseudonymized_count: 2,
      session_id: `sess-${computerId}`,
      total_masked: 2,
      total_rehydrated: 2,
      total_requests: 6,
    },
    ...overrides,
  };
}

function makeCompare(maskedText: string): PrivacyClassifierCompareResponse {
  return {
    classifier_status: {
      active_engine: "hot_llm",
      hot_llm_available: true,
      hot_llm_model: "qwen3-8b-alpha",
    },
    diff: {
      hot_llm_count: 1,
      l1_baseline_count: 1,
      only_hot_llm_count: 0,
    },
    input_chars: maskedText.length,
    tracks: {
      hot_llm: {
        available: true,
        degraded: false,
        engine: "hot_llm",
        entity_counts: { EMAIL: 1 },
        finding_count: 1,
        latency_ms: 10,
        masked_text: maskedText,
        model_id: "qwen3-8b-alpha",
        spans: [],
      },
      l1_only: {
        available: true,
        degraded: false,
        engine: "l1_only",
        entity_counts: { EMAIL: 1 },
        finding_count: 1,
        latency_ms: 2,
        masked_text: maskedText,
        spans: [],
      },
    },
  };
}

function renderPrivacyRouterPage(
  client: PrivacyRouterClient,
  computerId = "comp-alpha",
) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return {
    queryClient,
    ...render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter
          initialEntries={[
            `/t/tenant-1/settings/privacy-router?computer=${computerId}`,
          ]}
        >
          <Routes>
            <Route
              element={
                <PrivacyRouterPage
                  client={client}
                  computerId={computerId}
                  tenantId="tenant-1"
                />
              }
              path="/t/:tenantId/settings/privacy-router"
            />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    ),
  };
}

describe("privacy-router #3549 P1-3, P1-4, P1-5, P1-6 resilience", () => {
  it("P1-3: createPrivacyRouterClient rejects 200 OK HTML and 200 OK null with PrivacyRouterApiError instead of raw V8 errors", async () => {
    const htmlFetch = vi.fn().mockImplementation(
      async () =>
        new Response("<html>502 Bad Gateway</html>", {
          headers: { "Content-Type": "text/html" },
          status: 200,
        }),
    );
    const htmlClient = createPrivacyRouterClient({
      baseUrl: "http://127.0.0.1:8080",
      computerId: "comp-alpha",
      fetchImpl: htmlFetch,
      tenantId: "tenant-1",
    });

    for (const call of [
      () => htmlClient.getOverview(),
      () => htmlClient.updatePrivacyPolicy({ mode: "strict" }),
      () => htmlClient.updateGlossary([]),
      () => htmlClient.setReferenceModel("gpt-5"),
      () => htmlClient.compareClassifiers?.("test"),
    ]) {
      await expect(call()).rejects.toBeInstanceOf(PrivacyRouterApiError);
    }

    const nullFetch = vi.fn().mockImplementation(
      async () =>
        new Response("null", {
          headers: { "Content-Type": "application/json" },
          status: 200,
        }),
    );
    const nullClient = createPrivacyRouterClient({
      baseUrl: "http://127.0.0.1:8080",
      computerId: "comp-alpha",
      fetchImpl: nullFetch,
      tenantId: "tenant-1",
    });

    for (const call of [
      () => nullClient.getOverview(),
      () => nullClient.updatePrivacyPolicy({ mode: "strict" }),
      () => nullClient.updateGlossary([]),
      () => nullClient.setReferenceModel("gpt-5"),
      () => nullClient.compareClassifiers?.("test"),
    ]) {
      await expect(call()).rejects.toBeInstanceOf(PrivacyRouterApiError);
    }
  });

  it("P1-3: PrivacyRouterPage sanitizes socket ENOENT, 200 OK HTML SyntaxError, and 200 OK null across read/write mutations", async () => {
    const overview = makeOverview();
    const client: PrivacyRouterClient = {
      compareClassifiers: vi
        .fn()
        .mockResolvedValueOnce(null)
        .mockRejectedValueOnce(new SyntaxError(RAW_HTML_SYNTAX_ERROR)),
      getOverview: vi.fn().mockResolvedValue(overview),
      purgeSessionVault: vi.fn().mockResolvedValue(undefined),
      setReferenceModel: vi.fn().mockResolvedValueOnce(null),
      submitDecision: vi.fn().mockResolvedValue(undefined),
      updateGlossary: vi.fn().mockResolvedValue(overview.glossary),
      updatePrivacyPolicy: vi.fn().mockRejectedValueOnce(
        new PrivacyRouterApiError({
          code: "DAEMON_PROXY_FAILED",
          message: RAW_SOCKET_ENOENT,
          status: 500,
        }),
      ),
    };

    renderPrivacyRouterPage(client);

    // 1. Policy PATCH failure with raw Unix socket ENOENT -> sanitized alert
    const toggleContainer = (
      await screen.findByText(/Hot local model/i)
    ).closest("[data-privacy-hot-llm-toggle='true']") as HTMLElement;
    fireEvent.click(within(toggleContainer).getByRole("button"));
    await waitFor(() => {
      const alerts = screen.getAllByRole("alert");
      expect(alerts.length).toBeGreaterThan(0);
      for (const alert of alerts) assertSanitized(alert.textContent ?? "");
    });

    // 2. Reference model PUT returning 200 OK null -> sanitized alert, no TypeError
    const combo = screen.getByRole("combobox", {
      name: "Select reference cloud pricing model",
    });
    fireEvent.click(combo);
    fireEvent.click(await screen.findByRole("option", { name: "GPT-5" }));
    await waitFor(() => {
      expect(client.setReferenceModel).toHaveBeenCalledTimes(1);
    });
    for (const alert of screen.getAllByRole("alert")) {
      assertSanitized(alert.textContent ?? "");
    }

    // 3. Dry-run POST returning 200 OK null then SyntaxError -> sanitized alert
    const details = screen.getByTestId<HTMLDetailsElement>(
      "privacy-advanced-tools",
    );
    fireEvent.click(details.querySelector("summary")!);
    details.open = true;
    fireEvent.click(
      document.querySelector('[data-airlock-sample-preset="credentials"]')!,
    );
    const submitDryRun = document.querySelector(
      '[data-airlock-dry-run-submit="true"]',
    ) as HTMLButtonElement;
    fireEvent.click(submitDryRun);
    await waitFor(() => {
      expect(client.compareClassifiers).toHaveBeenCalledTimes(1);
    });
    for (const alert of screen.getAllByRole("alert")) {
      assertSanitized(alert.textContent ?? "");
    }

    fireEvent.click(submitDryRun);
    await waitFor(() => {
      expect(client.compareClassifiers).toHaveBeenCalledTimes(2);
    });
    for (const alert of screen.getAllByRole("alert")) {
      assertSanitized(alert.textContent ?? "");
    }
  });

  it("P1-3: PrivacyRouterPage sanitizes GET overview errors and AirlockDryRunTester sanitizes unsafe compareError props", async () => {
    const failingClient: PrivacyRouterClient = {
      getOverview: vi.fn().mockRejectedValue(
        new PrivacyRouterApiError({
          code: "DAEMON_PROXY_FAILED",
          message: RAW_SOCKET_ENOENT,
          status: 500,
        }),
      ),
      purgeSessionVault: vi.fn(),
      setReferenceModel: vi.fn(),
      submitDecision: vi.fn(),
      updateGlossary: vi.fn(),
      updatePrivacyPolicy: vi.fn(),
    };
    renderPrivacyRouterPage(failingClient);
    const alert = await screen.findByRole("alert");
    assertSanitized(alert.textContent ?? "");

    cleanup();
    render(
      <AirlockDryRunTester
        compareError={RAW_HTML_SYNTAX_ERROR}
        compareResult={null}
        isComparing={false}
        onRunTest={vi.fn()}
        policy={makeOverview().policy}
      />,
    );
    assertSanitized(screen.getByRole("alert").textContent ?? "");
  });

  it("P1-4: guards malformed pending_decisions (object endpoint / object room_id), object masked_text, and malformed locked_fields", () => {
    const malformedDecisions = [
      null,
      123,
      {
        choices: ["abort"],
        created_at: "2026-12-30T10:00:00Z",
        decision_id: "dec-bad-endpoint",
        endpoint: { bad: true },
        entity_counts: { PRIVATE_KEY: 1 },
        reason: "bad endpoint",
        session_id: "s1",
      },
      {
        choices: ["pseudonymize_and_send", "abort"],
        created_at: "2026-12-30T10:00:00Z",
        decision_id: "dec-bad-room",
        endpoint: "https://api.example.test/v1/messages",
        entity_counts: { PRIVATE_KEY: 1 },
        origin_verified: true,
        reason: "Valid decision with corrupt room_id",
        room_id: { bad: true },
        session_id: "s1",
      },
    ] as unknown as readonly PendingAirlockDecision[];

    render(
      <PrivacyAirlockSettingsPanel
        glossary={[]}
        onPolicyModeChange={vi.fn()}
        onPurgeSession={vi.fn()}
        onSubmitDecision={vi.fn()}
        onUpdateGlossary={vi.fn()}
        pendingDecisions={malformedDecisions}
        policy={makeOverview().policy}
        sessionAudit={makeOverview().session_audit}
      />,
    );
    expect(
      screen.getByText("https://api.example.test/v1/messages"),
    ).toBeVisible();
    expect(
      document.querySelector(
        '[data-privacy-decision-unverified-origin="true"]',
      ),
    ).not.toBeNull();

    cleanup();

    // AirlockDryRunTester with object-typed masked_text must not throw React child error
    const malformedCompare = {
      classifier_status: { active_engine: "l1_only", hot_llm_available: false },
      diff: { hot_llm_count: 0, l1_baseline_count: 1, only_hot_llm_count: 0 },
      input_chars: 10,
      tracks: {
        l1_only: {
          available: true,
          degraded: false,
          engine: "l1_only",
          entity_counts: { EMAIL: 1 },
          finding_count: 1,
          latency_ms: 2,
          masked_text: { bad: true },
          spans: [],
        },
      },
    } as unknown as PrivacyClassifierCompareResponse;

    render(
      <AirlockDryRunTester
        compareError={null}
        compareResult={malformedCompare}
        isComparing={false}
        onRunTest={vi.fn()}
        policy={{ ...makeOverview().policy, classifier_engine: "l1_only" }}
      />,
    );
    expect(
      document.querySelector('[data-airlock-dry-run-masked="true"]'),
    ).not.toBeNull();

    // enterprise-discovery: locked_fields: [null, 123, { bad: true }] must not throw startsWith TypeError
    const malformedPolicy = {
      airgap_zero_egress: false,
      allow_external_mcp: true,
      allow_mobile_relay: true,
      allow_skill_external_install: true,
      block_public_cloud_models: false,
      dlp_redact_secrets: false,
      locked_fields: [null, 123, { bad: true }],
      policy_version: 2,
    } as unknown as EnterpriseSecurityPolicy;

    expect(() => parseEnterpriseCustomRules(malformedPolicy)).not.toThrow();
    expect(extractEffectivePrivacyPolicyLock(malformedPolicy)).toBeNull();

    const mixedPolicy = {
      ...malformedPolicy,
      locked_fields: [null, 123, "privacy_mode"],
    } as unknown as EnterpriseSecurityPolicy;
    const lock = extractEffectivePrivacyPolicyLock(mixedPolicy);
    expect(lock?.active).toBe(true);
    expect(lock?.lockedFields).toEqual(["privacy_mode"]);
  });

  it("P1-5: PrivacyRouterPage enforces synchronous useRef lock on reference-model selection and unlocks on success/error", async () => {
    const overview = makeOverview();
    let resolveFirst!: (v: SavingsCockpitSnapshot) => void;
    let rejectSecond!: (err: Error) => void;
    const setReferenceModel = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<SavingsCockpitSnapshot>((resolve) => {
            resolveFirst = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<SavingsCockpitSnapshot>((_resolve, reject) => {
            rejectSecond = reject;
          }),
      )
      .mockResolvedValueOnce({
        ...overview.savings,
        referenceModelId: "gpt-5",
      });

    const client: PrivacyRouterClient = {
      getOverview: vi.fn().mockResolvedValue(overview),
      purgeSessionVault: vi.fn(),
      setReferenceModel,
      submitDecision: vi.fn(),
      updateGlossary: vi.fn(),
      updatePrivacyPolicy: vi.fn(),
    };

    renderPrivacyRouterPage(client);

    const combo = await screen.findByRole("combobox", {
      name: "Select reference cloud pricing model",
    });
    fireEvent.click(combo);
    const gptOption = await screen.findByRole("option", { name: "GPT-5" });
    const claudeOption = screen.getByRole("option", {
      name: "Claude Sonnet 4.5",
    });
    // Same-frame clicks on two options must fire strictly 1x PUT
    fireEvent.click(gptOption);
    fireEvent.click(claudeOption);
    await waitFor(() => expect(setReferenceModel).toHaveBeenCalledTimes(1));
    expect(setReferenceModel).toHaveBeenCalledWith("gpt-5");

    // Settle first call (success) -> unlocks for next selection
    resolveFirst({ ...overview.savings, referenceModelId: "gpt-5" });
    await waitFor(() => expect(combo).not.toBeDisabled());

    fireEvent.click(combo);
    fireEvent.click(
      await screen.findByRole("option", { name: "Claude Sonnet 4.5" }),
    );
    await waitFor(() => expect(setReferenceModel).toHaveBeenCalledTimes(2));

    // Settle second call (failure) -> unlocks cleanly
    rejectSecond(
      new PrivacyRouterApiError({
        code: "DAEMON_PROXY_FAILED",
        message: RAW_SOCKET_ENOENT,
        status: 502,
      }),
    );
    await waitFor(() => expect(combo).not.toBeDisabled());
    assertSanitized(screen.getByRole("alert").textContent ?? "");

    fireEvent.click(combo);
    fireEvent.click(await screen.findByRole("option", { name: "GPT-5" }));
    await waitFor(() => expect(setReferenceModel).toHaveBeenCalledTimes(3));
  });

  it("P1-5: BackgroundSavingsSection enforces synchronous useRef lock on reference-model selection and handles 200 OK null", async () => {
    const runtime = createTestTeamHubRuntime();
    const overview = makeOverview("comp-alpha");
    let putCalls = 0;
    let releasePut!: () => void;

    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/privacy-router",
      () => overview,
    );
    runtime.server.on(
      "PUT",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/privacy-router/savings/reference-model",
      async () => {
        putCalls += 1;
        if (putCalls === 1) {
          await new Promise<void>((resolve) => {
            releasePut = resolve;
          });
          return null;
        }
        return { ...overview.savings, referenceModelId: "gpt-5" };
      },
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <TeamHubRuntimeProvider runtime={runtime}>
        <QueryClientProvider client={queryClient}>
          <MemoryRouter>
            <BackgroundSavingsSection
              computerId="comp-alpha"
              online={true}
              tenantId={runtime.seed.tenant.id}
            />
          </MemoryRouter>
        </QueryClientProvider>
      </TeamHubRuntimeProvider>,
    );

    const combo = await screen.findByRole("combobox", {
      name: "Select reference cloud pricing model",
    });
    fireEvent.click(combo);
    const gptOption = await screen.findByRole("option", { name: "GPT-5" });
    const claudeOption = screen.getByRole("option", {
      name: "Claude Sonnet 4.5",
    });
    fireEvent.click(gptOption);
    fireEvent.click(claudeOption);
    await waitFor(() => expect(putCalls).toBe(1));

    // Settle first PUT with 200 OK null -> unlocks cleanly without TypeError crash
    releasePut();
    await waitFor(() => expect(combo).not.toBeDisabled());

    fireEvent.click(combo);
    fireEvent.click(await screen.findByRole("option", { name: "GPT-5" }));
    await waitFor(() => expect(putCalls).toBe(2));
  });

  it("P1-6: isolates locks, delayed 502 errors, and Dry-Run results across comp-alpha -> comp-beta switching", async () => {
    const alphaOverview = makeOverview("comp-alpha");
    const betaOverview = makeOverview("comp-beta");

    let rejectAlphaPolicy!: (err: Error) => void;
    let resolveAlphaCompareInFlight!: (
      value: PrivacyClassifierCompareResponse,
    ) => void;
    let alphaPolicyCalls = 0;
    let betaPolicyCalls = 0;
    let alphaCompareCalls = 0;

    const alphaClient: PrivacyRouterClient = {
      compareClassifiers: vi.fn().mockImplementation(() => {
        alphaCompareCalls += 1;
        if (alphaCompareCalls === 1) {
          return Promise.resolve(
            makeCompare("COMP_ALPHA_SECRET_RESULT_[EMAIL_1]"),
          );
        }
        return new Promise<PrivacyClassifierCompareResponse>((resolve) => {
          resolveAlphaCompareInFlight = resolve;
        });
      }),
      getOverview: vi.fn().mockResolvedValue(alphaOverview),
      purgeSessionVault: vi.fn(),
      setReferenceModel: vi.fn(),
      submitDecision: vi.fn(),
      updateGlossary: vi.fn(),
      updatePrivacyPolicy: vi.fn().mockImplementation(
        () =>
          new Promise<PrivacyPolicyState>((_resolve, reject) => {
            alphaPolicyCalls += 1;
            rejectAlphaPolicy = reject;
          }),
      ),
    };

    const betaClient: PrivacyRouterClient = {
      compareClassifiers: vi.fn(),
      getOverview: vi.fn().mockResolvedValue(betaOverview),
      purgeSessionVault: vi.fn(),
      setReferenceModel: vi.fn(),
      submitDecision: vi.fn(),
      updateGlossary: vi.fn(),
      updatePrivacyPolicy: vi.fn().mockImplementation(async () => {
        betaPolicyCalls += 1;
        return {
          ...betaOverview.policy,
          classifier_engine: "l1_only",
          local_classifier_enabled: false,
        };
      }),
    };

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    function Wrapper({
      client,
      computerId,
    }: {
      readonly client: PrivacyRouterClient;
      readonly computerId: string;
    }) {
      return (
        <QueryClientProvider client={queryClient}>
          <MemoryRouter
            initialEntries={[
              `/t/tenant-1/settings/privacy-router?computer=${computerId}`,
            ]}
          >
            <Routes>
              <Route
                element={
                  <PrivacyRouterPage
                    client={client}
                    computerId={computerId}
                    tenantId="tenant-1"
                  />
                }
                path="/t/:tenantId/settings/privacy-router"
              />
            </Routes>
          </MemoryRouter>
        </QueryClientProvider>
      );
    }

    const { rerender } = render(
      <Wrapper client={alphaClient} computerId="comp-alpha" />,
    );

    // 1. Run Dry-Run on Alpha -> produces COMP_ALPHA_SECRET_RESULT_[EMAIL_1]
    await screen.findByText(/Hot model ready · qwen3-8b-alpha/);
    const advAlpha = screen.getByTestId<HTMLDetailsElement>(
      "privacy-advanced-tools",
    );
    fireEvent.click(advAlpha.querySelector("summary")!);
    advAlpha.open = true;
    fireEvent.click(
      document.querySelector('[data-airlock-sample-preset="credentials"]')!,
    );
    fireEvent.click(
      document.querySelector('[data-airlock-dry-run-submit="true"]')!,
    );
    await screen.findByText("COMP_ALPHA_SECRET_RESULT_[EMAIL_1]");

    // 2. Start a second in-flight Dry-Run on Alpha AND a slow policy PATCH on Alpha
    fireEvent.click(
      document.querySelector('[data-airlock-dry-run-submit="true"]')!,
    );
    await waitFor(() => expect(alphaCompareCalls).toBe(2));

    const alphaToggle = within(
      document.querySelector(
        "[data-privacy-hot-llm-toggle='true']",
      ) as HTMLElement,
    ).getByRole("button");
    fireEvent.click(alphaToggle);
    await waitFor(() => expect(alphaPolicyCalls).toBe(1));

    // 3. Switch to comp-beta while Alpha's policy PATCH & compare POST are still in-flight
    rerender(<Wrapper client={betaClient} computerId="comp-beta" />);
    await screen.findByText(/Hot model ready · qwen3-8b-beta/);

    // Beta's classifier toggle is immediately enabled and fires PATCH /comp-beta
    const betaToggle = within(
      document.querySelector(
        "[data-privacy-hot-llm-toggle='true']",
      ) as HTMLElement,
    ).getByRole("button");
    expect(betaToggle).not.toBeDisabled();
    fireEvent.click(betaToggle);
    await waitFor(() => expect(betaPolicyCalls).toBe(1));

    // Switching back to Alpha while Alpha's PATCH is still in-flight keeps Alpha locked
    rerender(<Wrapper client={alphaClient} computerId="comp-alpha" />);
    await screen.findByText(/Hot model ready · qwen3-8b-alpha/);
    const alphaToggleAgain = within(
      document.querySelector(
        "[data-privacy-hot-llm-toggle='true']",
      ) as HTMLElement,
    ).getByRole("button");
    expect(alphaToggleAgain).toBeDisabled();
    fireEvent.click(alphaToggleAgain);
    expect(alphaPolicyCalls).toBe(1);

    // Switch back to Beta before Alpha settles
    rerender(<Wrapper client={betaClient} computerId="comp-beta" />);
    await screen.findByText(/Hot model ready · qwen3-8b-beta/);

    // Alpha's delayed 502 error AND delayed compare resolution arrive while viewing Beta
    rejectAlphaPolicy(
      new PrivacyRouterApiError({
        code: "DAEMON_PROXY_FAILED",
        message: RAW_SOCKET_ENOENT,
        status: 502,
      }),
    );
    resolveAlphaCompareInFlight(
      makeCompare("COMP_ALPHA_SECRET_RESULT_[EMAIL_1]"),
    );
    await waitFor(() => {
      // Zero Alpha error alerts on Beta
      expect(screen.queryByRole("alert")).toBeNull();
    });

    // Expanding advanced tools on Beta shows ZERO Alpha secret result
    const advBeta = screen.getByTestId<HTMLDetailsElement>(
      "privacy-advanced-tools",
    );
    advBeta.open = true;
    expect(document.body.textContent).not.toContain(
      "COMP_ALPHA_SECRET_RESULT_[EMAIL_1]",
    );
    expect(document.body.textContent).not.toContain("qwen3-8b-alpha");
  });
});
