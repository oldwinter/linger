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

import type {
  GlossaryEntry,
  PrivacyPolicyState,
  PrivacyRouterClient,
  PrivacyRouterOverview,
} from "./api";
import { PrivacyRouterPage } from "./privacy-router-page";

function makeOverview(): PrivacyRouterOverview {
  return {
    classifier_status: {
      active_engine: "hot_llm",
      hot_llm_available: true,
      hot_llm_model: "qwen3-8b-mlx",
    },
    computer_id: "comp-macbook",
    glossary: [{ category: "COMPANY", term: "Acme Secret", whole_word: true }],
    pending_decisions: [],
    policy: {
      block_categories: ["PRIVATE_KEY"],
      classifier_engine: "hot_llm",
      local_classifier_enabled: true,
      max_high_risk_before_block: 0,
      mode: "standard",
    },
    pricing_models: [],
    savings: {
      local_offload_ratio_pct: 75,
      monthKey: "2026-12",
      month_cloud_spent_usd: 1,
      month_saved_usd: 10,
      per_task: [],
      referenceModelId: "claude-sonnet-4-5",
      total_cloud_calls: 1,
      total_escalated_calls: 0,
      total_local_calls: 3,
      total_saved_tokens: 1000,
      updated_at: "2026-12-02T16:30:00Z",
    },
    session_audit: {
      allowed_count: 2,
      blocked_count: 0,
      entity_counts: { EMAIL: 2 },
      last_activity: "2026-12-02T16:30:00Z",
      pseudonymized_count: 2,
      session_id: "sess-live",
      total_masked: 2,
      total_rehydrated: 2,
      total_requests: 4,
    },
  };
}

describe("PrivacyRouterPage same-frame double-click locks (#1768)", () => {
  afterEach(() => {
    cleanup();
  });

  it("deduplicates same-frame double clicks on add glossary, classifier toggle, and clear session vault", async () => {
    const overview = makeOverview();
    let resolveGlossary!: (v: readonly GlossaryEntry[]) => void;
    const updateGlossary = vi.fn(
      () =>
        new Promise<readonly GlossaryEntry[]>(
          (resolve) => (resolveGlossary = resolve),
        ),
    );
    let resolvePolicy!: (v: PrivacyPolicyState) => void;
    const updatePrivacyPolicy = vi.fn(
      () =>
        new Promise<PrivacyPolicyState>((resolve) => (resolvePolicy = resolve)),
    );
    let resolvePurge!: () => void;
    const purgeSessionVault = vi.fn(
      () => new Promise<void>((resolve) => (resolvePurge = resolve)),
    );

    const client: PrivacyRouterClient = {
      compareClassifiers: vi.fn(),
      getOverview: vi.fn().mockResolvedValue(overview),
      purgeSessionVault,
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
        <MemoryRouter initialEntries={["/t/t1/settings/privacy"]}>
          <Routes>
            <Route
              element={
                <PrivacyRouterPage
                  client={client}
                  computerId="comp-macbook"
                  tenantId="t1"
                />
              }
              path="/t/:tenantId/settings/privacy"
            />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );

    // 1. Add glossary term double-click -> 1x PUT
    const termInput = await screen.findByLabelText(/Protected term/i);
    fireEvent.change(termInput, { target: { value: "Project Phoenix" } });
    const addBtn = screen.getByRole("button", { name: /Add term/i });
    fireEvent.click(addBtn);
    fireEvent.click(addBtn);
    await waitFor(() => expect(updateGlossary).toHaveBeenCalledTimes(1));
    resolveGlossary([...overview.glossary]);

    // 2. Classifier toggle double-click -> 1x PATCH
    const toggleContainer = document.querySelector(
      "[data-privacy-hot-llm-toggle='true']",
    ) as HTMLElement;
    const classifierBtn = within(toggleContainer).getByRole("button");
    fireEvent.click(classifierBtn);
    fireEvent.click(classifierBtn);
    await waitFor(() => expect(updatePrivacyPolicy).toHaveBeenCalledTimes(1));
    resolvePolicy(overview.policy);

    // 3. Clear session vault confirm double-click -> 1x DELETE
    const purgeBtn = document.querySelector(
      "[data-privacy-purge-vault='true']",
    ) as HTMLButtonElement;
    fireEvent.click(purgeBtn);
    const dialog = await screen.findByRole("dialog");
    const confirmBtn = within(dialog).getByRole("button", {
      name: /Clear|Purge|Confirm/i,
    });
    fireEvent.click(confirmBtn);
    fireEvent.click(confirmBtn);
    await waitFor(() => expect(purgeSessionVault).toHaveBeenCalledTimes(1));
    resolvePurge();
  });
});
