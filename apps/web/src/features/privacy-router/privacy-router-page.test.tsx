import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  createPrivacyRouterClient,
  PrivacyRouterApiError,
  type HybridTaskKind,
  type PrivacyRouterClient,
  type PrivacyRouterOverview,
  type TaskRoutingPolicy,
} from "./api";
import { PrivacyRouterPage } from "./privacy-router-page";

afterEach(cleanup);

function makeOverview(): PrivacyRouterOverview {
  const mkPolicy = (
    taskKind: HybridTaskKind,
    tier: TaskRoutingPolicy["tier"],
  ): TaskRoutingPolicy => ({
    taskKind,
    tier,
    latencyBudgetMs: 15_000,
    minConfidence: 0.7,
    maxConsecutiveToolErrors: 2,
    maxSchemaRetries: 1,
    requirePrivacyAirlockOnCloud: tier !== "cloud_direct",
  });

  return {
    computer_id: "comp-macbook",
    policy: {
      mode: "standard",
      block_categories: ["PRIVATE_KEY", "CONTRACT", "SOURCE_CODE"],
      max_high_risk_before_block: 0,
      local_classifier_enabled: true,
    },
    glossary: [{ term: "Acme Secret", category: "COMPANY", whole_word: true }],
    session_audit: {
      session_id: "sess-live",
      total_requests: 5,
      pseudonymized_count: 3,
      blocked_count: 0,
      allowed_count: 2,
      total_masked: 4,
      total_rehydrated: 4,
      entity_counts: { EMAIL: 2, INTERNAL_IP: 2 },
      last_activity: "2026-12-02T16:30:00Z",
    },
    pending_decisions: [],
    routing_policies: {
      background_memory: mkPolicy("background_memory", "local_only"),
      wiki_refresh: mkPolicy("wiki_refresh", "local_only"),
      proactive_shadow: mkPolicy("proactive_shadow", "local_only"),
      meeting_notes: mkPolicy("meeting_notes", "local_first_escalate"),
      title_generation: mkPolicy("title_generation", "local_only"),
      tool_review: mkPolicy("tool_review", "local_first_escalate"),
      interactive_chat: mkPolicy("interactive_chat", "local_first_escalate"),
      deep_coding: mkPolicy("deep_coding", "cloud_with_airlock"),
      task_delegation: mkPolicy("task_delegation", "cloud_with_airlock"),
    },
    savings: {
      monthKey: "2026-12",
      referenceModelId: "claude-sonnet-4-5",
      month_saved_usd: 19.5,
      total_saved_tokens: 2_500_000,
      local_offload_ratio_pct: 78.4,
      month_cloud_spent_usd: 4.2,
      total_local_calls: 42,
      total_cloud_calls: 9,
      total_escalated_calls: 2,
      per_task: [
        {
          taskKind: "background_memory",
          localCalls: 30,
          cloudCalls: 0,
          escalatedCalls: 0,
          localInputTokens: 1_800_000,
          localOutputTokens: 200_000,
          cloudInputTokens: 0,
          cloudOutputTokens: 0,
          savedUsd: 14.5,
          cloudSpentUsd: 0,
        },
      ],
      updated_at: "2026-12-02T16:30:00Z",
    },
    pricing_models: [
      {
        modelId: "claude-sonnet-4-5",
        displayName: "Claude Sonnet 4.5",
        inputUsdPerMillion: 3,
        outputUsdPerMillion: 15,
      },
      {
        modelId: "gpt-5",
        displayName: "GPT-5",
        inputUsdPerMillion: 2.5,
        outputUsdPerMillion: 10,
      },
    ],
  };
}

function renderPage(client: PrivacyRouterClient) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter
        initialEntries={[
          "/t/tenant-1/settings/privacy-router?computer=comp-macbook",
        ]}
      >
        <Routes>
          <Route
            element={<PrivacyRouterPage client={client} />}
            path="/t/:tenantId/settings/privacy-router"
          />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe("PrivacyRouterPage and client", () => {
  it("loads overview data, switches tabs, and executes mutations cleanly", async () => {
    const overview = makeOverview();
    const client: PrivacyRouterClient = {
      getOverview: vi.fn().mockResolvedValue(overview),
      updatePrivacyPolicy: vi
        .fn()
        .mockResolvedValue({ ...overview.policy, mode: "strict" }),
      updateGlossary: vi.fn().mockResolvedValue(overview.glossary),
      purgeSessionVault: vi.fn().mockResolvedValue(undefined),
      submitDecision: vi.fn().mockResolvedValue(undefined),
      updateRoutingPolicy: vi.fn().mockResolvedValue({
        ...overview.routing_policies.deep_coding,
        tier: "local_only",
      }),
      setReferenceModel: vi.fn().mockResolvedValue({
        ...overview.savings,
        referenceModelId: "gpt-5",
      }),
    };

    renderPage(client);

    await waitFor(() => {
      expect(screen.getByText("$19.50")).toBeInTheDocument();
    });

    expect(
      screen.getByRole("heading", { name: "Privacy Airlock & Hybrid Router" }),
    ).toBeInTheDocument();
    expect(screen.getByText("4 masked")).toBeInTheDocument();
    expect(
      document.querySelector("[data-hybrid-routing-matrix]"),
    ).not.toBeNull();

    // Switch to Privacy Airlock tab and verify inline policy & glossary panel.
    fireEvent.click(screen.getByRole("tab", { name: "Privacy airlock" }));
    expect(screen.getByText("Acme Secret")).toBeInTheDocument();
    expect(screen.getByText("Emails")).toBeInTheDocument();

    fireEvent.click(
      screen.getByRole("button", { name: /Purge session vault/i }),
    );
    expect(client.purgeSessionVault).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Purge vault" }));
    await waitFor(() => {
      expect(client.purgeSessionVault).toHaveBeenCalledWith("sess-live");
    });
  });

  it("renders error feedback and retries on failure", async () => {
    const overview = makeOverview();
    const getOverview = vi
      .fn()
      .mockRejectedValueOnce(
        new PrivacyRouterApiError({
          status: 503,
          message: "Daemon offline",
          code: "LOCAL_COMPUTER_OFFLINE",
        }),
      )
      .mockResolvedValueOnce(overview);

    const client: PrivacyRouterClient = {
      getOverview,
      updatePrivacyPolicy: vi.fn(),
      updateGlossary: vi.fn(),
      purgeSessionVault: vi.fn(),
      submitDecision: vi.fn(),
      updateRoutingPolicy: vi.fn(),
      setReferenceModel: vi.fn(),
    };

    renderPage(client);

    await waitFor(() => {
      expect(screen.getByText("Daemon offline")).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => {
      expect(screen.getByText("$19.50")).toBeInTheDocument();
    });
  });

  it("createPrivacyRouterClient calls expected REST endpoints and surfaces API errors", async () => {
    const overview = makeOverview();
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(JSON.stringify(overview), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            error: { code: "INVALID_POLICY", message: "Unsupported mode" },
          }),
          {
            status: 400,
            headers: { "Content-Type": "application/json" },
          },
        ),
      );

    const client = createPrivacyRouterClient({
      tenantId: "tenant-1",
      computerId: "comp-1",
      baseUrl: "http://127.0.0.1:8080",
      fetchImpl: fetchMock,
    });

    const loaded = await client.getOverview();
    expect(loaded.computer_id).toBe("comp-macbook");
    expect(fetchMock).toHaveBeenCalledWith(
      "http://127.0.0.1:8080/v0/tenants/tenant-1/local-computers/comp-1/privacy-router",
      expect.objectContaining({ method: "GET" }),
    );

    await expect(
      client.updatePrivacyPolicy({ mode: "strict" }),
    ).rejects.toMatchObject({
      name: "PrivacyRouterApiError",
      status: 400,
      code: "INVALID_POLICY",
      message: "Unsupported mode",
    });
  });

  it("shows an honest no-computer empty state instead of querying hardcoded 'local' and surfaces mutation errors", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const { unmount } = render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter initialEntries={["/t/tenant-1/settings/privacy-router"]}>
          <Routes>
            <Route
              element={<PrivacyRouterPage />}
              path="/t/:tenantId/settings/privacy-router"
            />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );

    expect(
      await screen.findByText("No local computer connected"),
    ).toBeVisible();
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
    unmount();

    // Mutation errors surface clearly to the user instead of failing silently.
    const overview = makeOverview();
    const failingClient: PrivacyRouterClient = {
      getOverview: vi.fn().mockResolvedValue(overview),
      updatePrivacyPolicy: vi.fn(),
      updateGlossary: vi.fn(),
      purgeSessionVault: vi
        .fn()
        .mockRejectedValue(new Error("Vault purge rejected by daemon")),
      submitDecision: vi.fn(),
      updateRoutingPolicy: vi.fn(),
      setReferenceModel: vi.fn(),
    };
    renderPage(failingClient);
    await waitFor(() => {
      expect(screen.getByText("$19.50")).toBeInTheDocument();
    });
    fireEvent.click(screen.getByRole("tab", { name: "Privacy airlock" }));
    fireEvent.click(
      screen.getByRole("button", { name: /Purge session vault/i }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Purge vault" }));
    expect(
      await screen.findByText("Vault purge rejected by daemon"),
    ).toBeVisible();
  });

  it("replaces the duplicate header popover with a clickable status badge that switches to the Airlock tab", async () => {
    const overview = makeOverview();
    const client: PrivacyRouterClient = {
      getOverview: vi.fn().mockResolvedValue(overview),
      updatePrivacyPolicy: vi.fn(),
      updateGlossary: vi.fn(),
      purgeSessionVault: vi.fn(),
      submitDecision: vi.fn(),
      updateRoutingPolicy: vi.fn(),
      setReferenceModel: vi.fn(),
    };

    renderPage(client);

    await waitFor(() => {
      expect(screen.getByText("$19.50")).toBeInTheDocument();
    });

    // No duplicate PrivacyShieldPopover trigger in the page header.
    expect(document.querySelector("[data-privacy-shield-trigger]")).toBeNull();

    const shortcut = screen.getByRole("button", {
      name: "Open Privacy Airlock settings",
    });
    expect(shortcut).toHaveTextContent("4 masked");
    fireEvent.click(shortcut);

    expect(
      screen.getByRole("tab", { name: "Privacy airlock" }),
    ).toHaveAttribute("aria-selected", "true");
    expect(screen.getByText("Acme Secret")).toBeVisible();
  });

  it("shows a persistent danger banner with one-click restore when Privacy Airlock is off", async () => {
    const baseOverview = makeOverview();
    const offOverview = {
      ...baseOverview,
      policy: { ...baseOverview.policy, mode: "off" as const },
    };
    const updatePrivacyPolicy = vi
      .fn()
      .mockResolvedValue({ ...offOverview.policy, mode: "standard" });
    const client: PrivacyRouterClient = {
      getOverview: vi.fn().mockResolvedValue(offOverview),
      updatePrivacyPolicy,
      updateGlossary: vi.fn(),
      purgeSessionVault: vi.fn(),
      submitDecision: vi.fn(),
      updateRoutingPolicy: vi.fn(),
      setReferenceModel: vi.fn(),
    };

    renderPage(client);

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(/Privacy Airlock is turned off/i);

    fireEvent.click(
      screen.getByRole("button", { name: "Restore Standard Protection" }),
    );
    await waitFor(() => {
      expect(updatePrivacyPolicy).toHaveBeenCalledWith({ mode: "standard" });
    });
  });

  it("surfaces pending decision count in header and tab and shows feedback after recording a decision", async () => {
    const baseOverview = makeOverview();
    const withPending: PrivacyRouterOverview = {
      ...baseOverview,
      pending_decisions: [
        {
          decision_id: "dec-42",
          session_id: "sess-live",
          endpoint: "/v1/messages",
          reason: "blocked_category:PRIVATE_KEY",
          entity_counts: { PRIVATE_KEY: 1 },
          choices: ["pseudonymize_and_send", "fallback_local", "abort"],
          created_at: "2026-12-02T16:31:00Z",
        },
      ],
    };
    const submitDecision = vi.fn().mockResolvedValue(undefined);
    const client: PrivacyRouterClient = {
      getOverview: vi.fn().mockResolvedValue(withPending),
      updatePrivacyPolicy: vi.fn(),
      updateGlossary: vi.fn(),
      purgeSessionVault: vi.fn(),
      submitDecision,
      updateRoutingPolicy: vi.fn(),
      setReferenceModel: vi.fn(),
    };

    renderPage(client);

    const shortcut = await screen.findByRole("button", {
      name: "Open Privacy Airlock settings",
    });
    expect(shortcut).toHaveTextContent("1 pending");
    const privacyTab = screen.getByRole("tab", { name: "Privacy airlock (1)" });
    fireEvent.click(privacyTab);

    expect(screen.getByText("blocked_category:PRIVATE_KEY")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Fallback to local" }));

    await waitFor(() => {
      expect(submitDecision).toHaveBeenCalledWith("dec-42", "fallback_local");
      expect(
        screen.getByText(
          "Decision saved. Retry the paused request within 5 minutes.",
        ),
      ).toBeVisible();
    });
  });

  it("renders safely when pricing_models/pending_decisions/glossary are null or omitted and exposes touch-sized privacy shortcut (#668, #669)", async () => {
    const partialOverview = {
      ...makeOverview(),
      glossary: null as unknown as PrivacyRouterOverview["glossary"],
      pending_decisions:
        null as unknown as PrivacyRouterOverview["pending_decisions"],
      pricing_models:
        undefined as unknown as PrivacyRouterOverview["pricing_models"],
    };
    const client: PrivacyRouterClient = {
      getOverview: vi.fn().mockResolvedValue(partialOverview),
      updatePrivacyPolicy: vi.fn(),
      updateGlossary: vi.fn(),
      purgeSessionVault: vi.fn(),
      submitDecision: vi.fn(),
      updateRoutingPolicy: vi.fn(),
      setReferenceModel: vi.fn(),
    };

    renderPage(client);

    expect(await screen.findByText("$19.50")).toBeInTheDocument();
    const shortcut = screen.getByRole("button", {
      name: "Open Privacy Airlock settings",
    });
    expect(shortcut.className).toContain("min-h-11");
  });
});
