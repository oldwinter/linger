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

import { InterfaceContext } from "@/features/rooms/interface-mode/workspace-context";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import privacyPausedBadgeZhCN from "@/i18n/locales/lingerx/privacy-paused-badge-lingerx.zh-CN.json";
import zhCN from "@/i18n/locales/zh-CN.json";

import {
  createPrivacyRouterClient,
  PrivacyRouterApiError,
  type PrivacyClassifierCompareResponse,
  type PrivacyRouterClient,
  type PrivacyRouterOverview,
} from "./api";
import { PrivacyRouterPage } from "./privacy-router-page";

afterEach(() => {
  cleanup();
  resetLanguageForTest();
});

function makeOverview(): PrivacyRouterOverview {
  return {
    computer_id: "comp-macbook",
    policy: {
      mode: "standard",
      block_categories: ["PRIVATE_KEY", "CONTRACT", "SOURCE_CODE"],
      max_high_risk_before_block: 0,
      local_classifier_enabled: true,
      classifier_engine: "hot_llm",
    },
    classifier_status: {
      active_engine: "hot_llm",
      hot_llm_available: true,
      hot_llm_model: "qwen3-8b-mlx",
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
        {
          taskKind: "task_delegation",
          localCalls: 12,
          cloudCalls: 4,
          escalatedCalls: 1,
          localInputTokens: 400_000,
          localOutputTokens: 100_000,
          cloudInputTokens: 90_000,
          cloudOutputTokens: 20_000,
          savedUsd: 5.0,
          cloudSpentUsd: 1.4,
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

function makeCompareResponse(): PrivacyClassifierCompareResponse {
  return {
    input_chars: 96,
    classifier_status: {
      active_engine: "hot_llm",
      hot_llm_available: true,
      hot_llm_model: "qwen3-8b-mlx",
    },
    diff: {
      l1_baseline_count: 2,
      hot_llm_count: 3,
      only_hot_llm_count: 1,
    },
    tracks: {
      l1_only: {
        engine: "l1_only",
        available: true,
        degraded: false,
        latency_ms: 1,
        finding_count: 2,
        entity_counts: { EMAIL: 1, API_KEY: 1 },
        spans: [],
        masked_text: "Send to {{EMAIL_1}} with {{API_KEY_1}} for Northstar.",
      },
      hot_llm: {
        engine: "hot_llm",
        available: true,
        degraded: false,
        model_id: "qwen3-8b-mlx",
        latency_ms: 185,
        finding_count: 3,
        entity_counts: { EMAIL: 1, API_KEY: 1, COMPANY: 1 },
        spans: [],
        masked_text:
          "Send to {{EMAIL_1}} with {{API_KEY_1}} for {{COMPANY_1}}.",
      },
    },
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
            element={
              <PrivacyRouterPage
                client={client}
                computerId="comp-macbook"
                tenantId="tenant-1"
              />
            }
            path="/t/:tenantId/settings/privacy-router"
          />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe("PrivacyRouterPage", () => {
  it("renders honest coverage notice, Airlock controls, live dry-run redaction tester, and Local Model Savings without placebo routing matrix", async () => {
    const overview = makeOverview();
    const compareClassifiers = vi.fn().mockResolvedValue(makeCompareResponse());
    const client: PrivacyRouterClient = {
      getOverview: vi.fn().mockResolvedValue(overview),
      updatePrivacyPolicy: vi
        .fn()
        .mockResolvedValue({ ...overview.policy, mode: "strict" }),
      updateGlossary: vi.fn().mockResolvedValue(overview.glossary),
      purgeSessionVault: vi.fn().mockResolvedValue(undefined),
      submitDecision: vi.fn().mockResolvedValue(undefined),
      setReferenceModel: vi.fn().mockResolvedValue({
        ...overview.savings,
        referenceModelId: "gpt-5",
        month_saved_usd: 15.25,
      }),
      compareClassifiers,
    };

    renderPage(client);

    expect(
      await screen.findByText(/Pi BYOK and Magpie External Gateway Tier-1/),
    ).toBeVisible();
    expect(
      document.querySelector("[data-privacy-coverage-notice]"),
    ).not.toBeNull();
    // Placebo Hybrid Routing Matrix and unshipped Dedicated NER sidecar instructions are gone.
    expect(document.querySelector("[data-hybrid-routing-matrix]")).toBeNull();
    expect(document.querySelector("[data-privacy-compare-lab]")).toBeNull();
    expect(screen.queryByText(/uv run server\.py/)).toBeNull();

    // Live dry-run redaction tester lives inside collapsible advanced tools in Engineering Mode.
    const advancedTools = screen.getByTestId<HTMLDetailsElement>(
      "privacy-advanced-tools",
    );
    expect(advancedTools.open).toBe(false);
    fireEvent.click(advancedTools.querySelector("summary")!);
    advancedTools.open = true;
    expect(
      document.querySelector("[data-airlock-dry-run-tester]"),
    ).not.toBeNull();
    fireEvent.click(
      document.querySelector('[data-airlock-sample-preset="credentials"]')!,
    );
    fireEvent.click(
      document.querySelector('[data-airlock-dry-run-submit="true"]')!,
    );

    await waitFor(() => {
      expect(compareClassifiers).toHaveBeenCalledTimes(1);
    });
    expect(
      await screen.findByText(
        "Send to {{EMAIL_1}} with {{API_KEY_1}} for {{COMPANY_1}}.",
      ),
    ).toBeVisible();
    expect(screen.getByText("+1 semantic")).toBeVisible();

    // Duplicate Rearview ledger is removed from Privacy Airlock.
    expect(
      document.querySelector('[data-testid="rearview-ledger-card"]'),
    ).toBeNull();

    // Local Model Savings cockpit renders with accurate workload rows & reference model switch.
    expect(screen.getByText("$19.50")).toBeVisible();
    expect(screen.getByText("Task delegation")).toBeVisible();

    fireEvent.click(
      screen.getByRole("combobox", {
        name: "Select reference cloud pricing model",
      }),
    );
    fireEvent.click(await screen.findByRole("option", { name: "GPT-5" }));
    await waitFor(() => {
      expect(client.setReferenceModel).toHaveBeenCalledWith("gpt-5");
    });
  });

  it("shows off-mode warning banner with one-click Restore Standard Protection", async () => {
    const base = makeOverview();
    const overview: PrivacyRouterOverview = {
      ...base,
      policy: { ...base.policy, mode: "off" },
    };
    const updatePrivacyPolicy = vi
      .fn()
      .mockResolvedValue({ ...overview.policy, mode: "standard" });
    const client: PrivacyRouterClient = {
      getOverview: vi.fn().mockResolvedValue(overview),
      updatePrivacyPolicy,
      updateGlossary: vi.fn().mockResolvedValue(overview.glossary),
      purgeSessionVault: vi.fn().mockResolvedValue(undefined),
      submitDecision: vi.fn().mockResolvedValue(undefined),
      setReferenceModel: vi.fn().mockResolvedValue(overview.savings),
    };

    renderPage(client);

    await screen.findByText(/Privacy Airlock is turned off/);
    fireEvent.click(
      screen.getByRole("button", { name: "Restore Standard Protection" }),
    );
    await waitFor(() => {
      expect(updatePrivacyPolicy).toHaveBeenCalledWith({ mode: "standard" });
    });
  });

  it("creates HTTP client targeting TeamHub privacy-router endpoints cleanly", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify(makeOverview()), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
    const client = createPrivacyRouterClient({
      tenantId: "tenant-1",
      computerId: "comp-macbook",
      baseUrl: "http://127.0.0.1:8080",
      fetchImpl: fetchMock,
    });

    const loaded = await client.getOverview();
    expect(loaded.computer_id).toBe("comp-macbook");
    expect(fetchMock).toHaveBeenCalledWith(
      "http://127.0.0.1:8080/v0/tenants/tenant-1/local-computers/comp-macbook/privacy-router",
      expect.objectContaining({ method: "GET" }),
    );

    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({ error: { code: "FORBIDDEN", message: "Denied" } }),
        { status: 403, headers: { "Content-Type": "application/json" } },
      ),
    );
    await expect(client.getOverview()).rejects.toBeInstanceOf(
      PrivacyRouterApiError,
    );
  });

  it("renders cleanly when Go returns null session_audit and null policy (#1303)", async () => {
    const base = makeOverview();
    const overviewWithNulls = {
      ...base,
      glossary: null,
      pending_decisions: null,
      policy: null,
      session_audit: null,
    } as unknown as PrivacyRouterOverview;
    const client: PrivacyRouterClient = {
      getOverview: vi.fn().mockResolvedValue(overviewWithNulls),
      updatePrivacyPolicy: vi.fn().mockResolvedValue(base.policy),
      updateGlossary: vi.fn().mockResolvedValue([]),
      purgeSessionVault: vi.fn().mockResolvedValue(undefined),
      submitDecision: vi.fn().mockResolvedValue(undefined),
      setReferenceModel: vi.fn().mockResolvedValue(base.savings),
    };

    renderPage(client);

    expect(await screen.findByText(/0 masked · 0 restored/)).toBeVisible();
    expect(
      screen.getByRole("heading", { name: "Privacy Airlock" }),
    ).toBeVisible();
  });

  it("deduplicates rapid double-clicks on pending Airlock decisions and Dry-Run compare (#1303)", async () => {
    const base = makeOverview();
    const overview: PrivacyRouterOverview = {
      ...base,
      pending_decisions: [
        {
          decision_id: "dec-42",
          session_id: "sess-live",
          endpoint: "https://api.anthropic.com/v1/messages",
          reason: "Detected private key material",
          entity_counts: { PRIVATE_KEY: 1 },
          choices: ["pseudonymize_and_send", "fallback_local", "abort"],
          created_at: "2026-12-02T16:31:00Z",
        },
      ],
    };

    let resolveDecision!: () => void;
    const submitDecision = vi.fn<PrivacyRouterClient["submitDecision"]>(
      () =>
        new Promise<void>((resolve) => {
          resolveDecision = resolve;
        }),
    );
    let resolveCompare!: (value: PrivacyClassifierCompareResponse) => void;
    const compareClassifiers = vi.fn<
      NonNullable<PrivacyRouterClient["compareClassifiers"]>
    >(
      () =>
        new Promise<PrivacyClassifierCompareResponse>((resolve) => {
          resolveCompare = resolve;
        }),
    );

    const client: PrivacyRouterClient = {
      getOverview: vi.fn().mockResolvedValue(overview),
      updatePrivacyPolicy: vi.fn().mockResolvedValue(overview.policy),
      updateGlossary: vi.fn().mockResolvedValue(overview.glossary),
      purgeSessionVault: vi.fn().mockResolvedValue(undefined),
      submitDecision,
      setReferenceModel: vi.fn().mockResolvedValue(overview.savings),
      compareClassifiers,
    };

    renderPage(client);

    const decisionButton = await screen.findByRole("button", {
      name: "Pseudonymize & send",
    });
    fireEvent.click(decisionButton);
    fireEvent.click(decisionButton);
    await waitFor(() => expect(submitDecision).toHaveBeenCalledTimes(1));
    expect(submitDecision).toHaveBeenCalledTimes(1);

    resolveDecision();
    await screen.findByText(/Decision saved/i);

    const textarea = screen.getByLabelText("Sample prompt");
    fireEvent.change(textarea, {
      target: { value: "Contact ops@northstar.internal" },
    });
    const runDryRunButton = screen.getByRole("button", {
      name: "Test redaction",
    });
    fireEvent.click(runDryRunButton);
    fireEvent.click(runDryRunButton);
    await waitFor(() => expect(compareClassifiers).toHaveBeenCalledTimes(1));
    expect(compareClassifiers).toHaveBeenCalledTimes(1);

    resolveCompare(makeCompareResponse());
    await screen.findByText(/\{\{EMAIL_1\}\}/);
  });

  it.each(["en", "zh-CN"] as const)(
    "shows paused status in header badge and audit box when policy mode is off with zero masked entities (%s)",
    async (lang) => {
      if (lang === "zh-CN") {
        await setLanguage("zh-CN");
      }
      const base = makeOverview();
      const overview: PrivacyRouterOverview = {
        ...base,
        policy: { ...base.policy, mode: "off" },
        session_audit: {
          ...base.session_audit,
          total_masked: 0,
          total_rehydrated: 0,
          entity_counts: {},
        },
        pending_decisions: [],
      };
      const client: PrivacyRouterClient = {
        getOverview: vi.fn().mockResolvedValue(overview),
        updatePrivacyPolicy: vi.fn().mockResolvedValue(overview.policy),
        updateGlossary: vi.fn().mockResolvedValue(overview.glossary),
        purgeSessionVault: vi.fn().mockResolvedValue(undefined),
        submitDecision: vi.fn().mockResolvedValue(undefined),
        setReferenceModel: vi.fn().mockResolvedValue(overview.savings),
      };

      renderPage(client);

      const expectedPaused =
        lang === "zh-CN"
          ? privacyPausedBadgeZhCN.privacyPausedBadgeLingerx.shieldPaused
          : "Paused";
      const expectedClean =
        lang === "zh-CN" ? zhCN.privacyRouter.shieldClean : "Clean";
      const expectedPolicyDescOff =
        lang === "zh-CN"
          ? zhCN.privacyRouter.policyDescOff
          : "Protection paused. Content is sent as-is until you turn protection back on.";
      const expectedNoEntities =
        lang === "zh-CN"
          ? zhCN.privacyRouter.shieldNoEntities
          : "No sensitive entities masked in this session yet.";

      const header = await waitFor(() => {
        const el = document.querySelector(
          '[data-privacy-router-page="true"] header',
        );
        expect(el).not.toBeNull();
        expect(
          within(el as HTMLElement).getByText(expectedPaused),
        ).toBeVisible();
        return el as HTMLElement;
      });
      const statusBadge = header.querySelector(".town-badge");
      expect(statusBadge).toHaveClass("town-badge-danger");
      expect(within(header).queryByText(expectedClean)).toBeNull();
      expect(screen.getByText(expectedPolicyDescOff)).toBeVisible();
      expect(screen.queryByText(expectedNoEntities)).toBeNull();
    },
  );

  it.each(["en", "zh-CN"] as const)(
    "keeps paused status in header badge when policy mode is off even if prior entities were masked (%s)",
    async (lang) => {
      if (lang === "zh-CN") {
        await setLanguage("zh-CN");
      }
      const base = makeOverview();
      const overview: PrivacyRouterOverview = {
        ...base,
        policy: { ...base.policy, mode: "off" },
        session_audit: {
          ...base.session_audit,
          total_masked: 4,
          total_rehydrated: 4,
          entity_counts: { EMAIL: 2, INTERNAL_IP: 2 },
        },
        pending_decisions: [],
      };
      const client: PrivacyRouterClient = {
        getOverview: vi.fn().mockResolvedValue(overview),
        updatePrivacyPolicy: vi.fn().mockResolvedValue(overview.policy),
        updateGlossary: vi.fn().mockResolvedValue(overview.glossary),
        purgeSessionVault: vi.fn().mockResolvedValue(undefined),
        submitDecision: vi.fn().mockResolvedValue(undefined),
        setReferenceModel: vi.fn().mockResolvedValue(overview.savings),
      };

      renderPage(client);

      const expectedPaused =
        lang === "zh-CN"
          ? privacyPausedBadgeZhCN.privacyPausedBadgeLingerx.shieldPaused
          : "Paused";
      const unexpectedMasked =
        lang === "zh-CN"
          ? zhCN.privacyRouter.shieldActiveCount.other.replace("{count}", "4")
          : "4 masked";

      const header = await waitFor(() => {
        const el = document.querySelector(
          '[data-privacy-router-page="true"] header',
        );
        expect(el).not.toBeNull();
        expect(
          within(el as HTMLElement).getByText(expectedPaused),
        ).toBeVisible();
        return el as HTMLElement;
      });
      expect(header.querySelector(".town-badge")).toHaveClass(
        "town-badge-danger",
      );
      expect(within(header).queryByText(unexpectedMasked)).toBeNull();
    },
  );

  it.each(["en", "zh-CN"] as const)(
    "prioritizes pending decision count over paused status in header badge when policy mode is off (%s)",
    async (lang) => {
      if (lang === "zh-CN") {
        await setLanguage("zh-CN");
      }
      const base = makeOverview();
      const overview: PrivacyRouterOverview = {
        ...base,
        policy: { ...base.policy, mode: "off" },
        pending_decisions: [
          {
            decision_id: "dec-off-1",
            session_id: "sess-live",
            endpoint: "https://api.anthropic.com/v1/messages",
            reason: "Detected private key material",
            entity_counts: { PRIVATE_KEY: 1 },
            choices: ["pseudonymize_and_send", "fallback_local", "abort"],
            created_at: "2026-12-02T16:31:00Z",
          },
        ],
      };
      const client: PrivacyRouterClient = {
        getOverview: vi.fn().mockResolvedValue(overview),
        updatePrivacyPolicy: vi.fn().mockResolvedValue(overview.policy),
        updateGlossary: vi.fn().mockResolvedValue(overview.glossary),
        purgeSessionVault: vi.fn().mockResolvedValue(undefined),
        submitDecision: vi.fn().mockResolvedValue(undefined),
        setReferenceModel: vi.fn().mockResolvedValue(overview.savings),
      };

      renderPage(client);

      const expectedPending =
        lang === "zh-CN"
          ? zhCN.privacyRouter.shieldPendingCount.other.replace("{count}", "1")
          : "1 pending";
      const expectedPaused =
        lang === "zh-CN"
          ? privacyPausedBadgeZhCN.privacyPausedBadgeLingerx.shieldPaused
          : "Paused";

      const header = await waitFor(() => {
        const el = document.querySelector(
          '[data-privacy-router-page="true"] header',
        );
        expect(el).not.toBeNull();
        expect(
          within(el as HTMLElement).getByText(expectedPending),
        ).toBeVisible();
        return el as HTMLElement;
      });
      expect(header.querySelector(".town-badge")).toHaveClass(
        "town-badge-danger",
      );
      expect(within(header).queryByText(expectedPaused)).toBeNull();
    },
  );

  it.each([
    {
      expectedToneClass: "town-badge-success",
      lang: "en" as const,
      mode: "standard" as const,
      totalMasked: 0,
    },
    {
      expectedToneClass: "town-badge-success",
      lang: "zh-CN" as const,
      mode: "standard" as const,
      totalMasked: 0,
    },
    {
      expectedToneClass: "town-badge-success",
      lang: "en" as const,
      mode: "strict" as const,
      totalMasked: 4,
    },
    {
      expectedToneClass: "town-badge-success",
      lang: "zh-CN" as const,
      mode: "strict" as const,
      totalMasked: 4,
    },
    {
      expectedToneClass: "town-badge-warning",
      lang: "en" as const,
      mode: "permissive" as const,
      totalMasked: 0,
    },
    {
      expectedToneClass: "town-badge-warning",
      lang: "zh-CN" as const,
      mode: "permissive" as const,
      totalMasked: 0,
    },
  ])(
    "preserves active protection badge states when policy mode is $mode with $totalMasked masked ($lang)",
    async ({ expectedToneClass, lang, mode, totalMasked }) => {
      if (lang === "zh-CN") {
        await setLanguage("zh-CN");
      }
      const base = makeOverview();
      const overview: PrivacyRouterOverview = {
        ...base,
        policy: { ...base.policy, mode },
        session_audit: {
          ...base.session_audit,
          total_masked: totalMasked,
          total_rehydrated: totalMasked,
          entity_counts: totalMasked > 0 ? { EMAIL: totalMasked } : {},
        },
        pending_decisions: [],
      };
      const client: PrivacyRouterClient = {
        getOverview: vi.fn().mockResolvedValue(overview),
        updatePrivacyPolicy: vi.fn().mockResolvedValue(overview.policy),
        updateGlossary: vi.fn().mockResolvedValue(overview.glossary),
        purgeSessionVault: vi.fn().mockResolvedValue(undefined),
        submitDecision: vi.fn().mockResolvedValue(undefined),
        setReferenceModel: vi.fn().mockResolvedValue(overview.savings),
      };

      renderPage(client);

      const expectedStatus =
        totalMasked > 0
          ? lang === "zh-CN"
            ? zhCN.privacyRouter.shieldActiveCount.other.replace(
                "{count}",
                String(totalMasked),
              )
            : `${String(totalMasked)} masked`
          : lang === "zh-CN"
            ? zhCN.privacyRouter.shieldClean
            : "Clean";

      const header = await waitFor(() => {
        const el = document.querySelector(
          '[data-privacy-router-page="true"] header',
        );
        expect(el).not.toBeNull();
        expect(
          within(el as HTMLElement).getByText(expectedStatus),
        ).toBeVisible();
        return el as HTMLElement;
      });
      expect(header.querySelector(".town-badge")).toHaveClass(
        expectedToneClass,
      );
      const activeVolatile = document.querySelector(
        '[data-privacy-volatile-notice="active"]',
      ) as HTMLElement;
      expect(activeVolatile).not.toBeNull();
      const activeNoticeText = activeVolatile.textContent ?? "";
      expect(activeNoticeText).toBe(
        lang === "zh-CN"
          ? "\u672c\u8f6e\u8131\u654f\u6620\u5c04\u8bb0\u5f55\u4ec5\u4fdd\u5b58\u5728\u672c\u673a\u6613\u5931\u5185\u5b58\u4e2d\uff0c\u4e0d\u5199\u5165\u786c\u76d8\u6216\u65e5\u5fd7\u3002"
          : "Masked entity mappings for this session are kept only in volatile local RAM and are never written to disk or logged.",
      );
      if (lang === "zh-CN") {
        expect(activeNoticeText).not.toContain(
          "\u5173\u95ed\u5373\u6e05\u9664",
        );
        expect(activeNoticeText).not.toContain(
          "\u654f\u611f\u539f\u6587\u4ec5\u6682\u5b58\u5728\u672c\u673a\u5185\u5b58",
        );
      } else {
        expect(activeNoticeText).not.toMatch(
          /clear(?:ed)? on close|raw secrets stay strictly/i,
        );
      }
      expect(activeVolatile.querySelector("svg")).toHaveClass(
        "text-app-success",
      );
    },
  );

  it.each(["en", "zh-CN"] as const)(
    "keeps paused hot-model badge and neutral volatile notice aligned with off-mode banner when no hot model is loaded (#3062, %s)",
    async (lang) => {
      if (lang === "zh-CN") {
        await setLanguage("zh-CN");
      }
      const base = makeOverview();
      const overview: PrivacyRouterOverview = {
        ...base,
        policy: { ...base.policy, mode: "off" },
        classifier_status: {
          active_engine: "l1_only",
          hot_llm_available: false,
        },
        session_audit: {
          ...base.session_audit,
          total_masked: 0,
          total_rehydrated: 0,
          entity_counts: {},
        },
        pending_decisions: [],
      };
      const client: PrivacyRouterClient = {
        getOverview: vi.fn().mockResolvedValue(overview),
        updatePrivacyPolicy: vi.fn().mockResolvedValue(overview.policy),
        updateGlossary: vi.fn().mockResolvedValue(overview.glossary),
        purgeSessionVault: vi.fn().mockResolvedValue(undefined),
        submitDecision: vi.fn().mockResolvedValue(undefined),
        setReferenceModel: vi.fn().mockResolvedValue(overview.savings),
      };

      renderPage(client);

      const expectedPausedHotBadge =
        lang === "zh-CN"
          ? "\u4fdd\u62a4\u5df2\u6682\u505c"
          : "Protection paused";
      const unexpectedColdBadge =
        lang === "zh-CN"
          ? "\u65e0\u5e38\u9a7b\u70ed\u6a21\u578b \u00b7 \u4ec5 L1 \u89c4\u5219\u751f\u6548"
          : "No hot model loaded · L1 rules active";
      const expectedPausedNotice =
        lang === "zh-CN"
          ? "\u4fdd\u62a4\u5df2\u6682\u505c\uff0c\u65b0\u8bf7\u6c42\u5c06\u6309\u539f\u6587\u76f4\u53d1\u4e91\u7aef\u3002\u82e5\u672c\u8f6e\u5df2\u6709\u8131\u654f\u6620\u5c04\u8bb0\u5f55\uff0c\u5b83\u4eec\u4ec5\u4fdd\u7559\u5728\u672c\u673a\u6613\u5931\u5185\u5b58\u4e2d\uff0c\u4e0d\u5199\u5165\u786c\u76d8\u6216\u65e5\u5fd7\u3002"
          : "Protection is paused; new requests pass through as-is. If this session already has masked mappings, they remain only in volatile local RAM and are never written to disk or logged.";
      const unexpectedLegacyNotice =
        lang === "zh-CN"
          ? "\u654f\u611f\u539f\u6587\u4ec5\u6682\u5b58\u5728\u672c\u673a\u5185\u5b58\u4e2d\uff0c\u5173\u95ed\u5373\u6e05\u9664\uff0c\u7edd\u4e0d\u5199\u5165\u786c\u76d8\u6216\u65e5\u5fd7\u3002"
          : "Raw secrets stay strictly in volatile local RAM and are never logged or written to disk.";

      await waitFor(() => {
        const badge = document.querySelector(
          "[data-privacy-hot-llm-toggle] .town-badge",
        );
        expect(badge).not.toBeNull();
        expect(badge?.textContent).toBe(expectedPausedHotBadge);
      });

      const hotBadge = document.querySelector(
        "[data-privacy-hot-llm-toggle] .town-badge",
      ) as HTMLElement;
      expect(hotBadge).toHaveClass("town-badge-neutral");
      expect(screen.queryByText(unexpectedColdBadge)).toBeNull();

      const volatileNotice = document.querySelector(
        '[data-privacy-volatile-notice="paused"]',
      ) as HTMLElement;
      expect(volatileNotice).not.toBeNull();
      const noticeText = volatileNotice.textContent ?? "";
      expect(noticeText).toBe(expectedPausedNotice);
      if (lang === "zh-CN") {
        expect(noticeText).not.toContain("\u5173\u95ed\u5373\u6e05\u9664");
      } else {
        expect(noticeText).not.toMatch(
          /clear(?:ed)? on close|raw secrets stay strictly/i,
        );
      }
      expect(screen.queryByText(unexpectedLegacyNotice)).toBeNull();
      expect(volatileNotice.querySelector("svg")).toHaveClass(
        "text-muted-foreground",
      );
      expect(volatileNotice.querySelector("svg")).not.toHaveClass(
        "text-app-success",
      );
    },
  );

  it("shows only calm Airlock controls and collapses coverage notice in Everyday Mode", async () => {
    const overview = makeOverview();
    const client: PrivacyRouterClient = {
      getOverview: vi.fn().mockResolvedValue(overview),
      updatePrivacyPolicy: vi.fn().mockResolvedValue(overview.policy),
      updateGlossary: vi.fn().mockResolvedValue(overview.glossary),
      purgeSessionVault: vi.fn().mockResolvedValue(undefined),
      submitDecision: vi.fn().mockResolvedValue(undefined),
      setReferenceModel: vi.fn().mockResolvedValue(overview.savings),
    };
    const everydayValue = {
      simple: true,
      mode: "simple" as const,
      choose: vi.fn(),
      ComposerTools: () => null,
      rooms: [],
      pending: 0,
      busy: false,
      openSearch: vi.fn(),
      openActions: vi.fn(),
      openSettings: vi.fn(),
      createRoom: vi.fn(),
      direct: false,
      inChat: false,
    } as unknown as NonNullable<React.ContextType<typeof InterfaceContext>>;

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={queryClient}>
        <InterfaceContext.Provider value={everydayValue}>
          <MemoryRouter
            initialEntries={[
              "/t/tenant-1/settings/privacy-router?computer=comp-macbook",
            ]}
          >
            <Routes>
              <Route
                element={
                  <PrivacyRouterPage
                    client={client}
                    computerId="comp-macbook"
                    tenantId="tenant-1"
                  />
                }
                path="/t/:tenantId/settings/privacy-router"
              />
            </Routes>
          </MemoryRouter>
        </InterfaceContext.Provider>
      </QueryClientProvider>,
    );

    expect(await screen.findByText("Acme Secret")).toBeVisible();
    const coverage = document.querySelector<HTMLDetailsElement>(
      "details[data-privacy-coverage-notice]",
    );
    expect(coverage).not.toBeNull();
    expect(coverage!.open).toBe(false);
    expect(document.querySelector("[data-airlock-dry-run-tester]")).toBeNull();
    expect(document.querySelector("[data-savings-cockpit-card]")).toBeNull();
    expect(document.querySelector("[data-privacy-hot-llm-toggle]")).toBeNull();
    expect(
      document.querySelector('[data-testid="privacy-advanced-tools"]'),
    ).toBeNull();
  });
});
