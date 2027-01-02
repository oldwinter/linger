// @vitest-environment jsdom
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
  createLocalJuryClient,
  LocalJuryApiError,
  parseStrictVerdictCard,
  type JuryMemoryGuardStatus,
  type JuryVerdictCard,
  type LocalJuryClient,
} from "@/features/local-jury/jury-api";
import { JuryComposerDialog } from "@/features/local-jury/jury-composer-dialog";
import { JuryVerdictCardView } from "@/features/local-jury/jury-verdict-card";
import { ComposerContextGauge } from "@/features/rooms/chat/composer-context-gauge";
import { parseStrictContextCompactResult } from "@/features/rooms/chat/context-compaction-lingerx/context-compact-guard";
import { ContextCompactionFooter } from "@/features/rooms/chat/context-compaction-lingerx/context-compaction-footer";
import { BackgroundSavingsSection } from "@/features/settings/background-savings-section";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubRoomContextTelemetryList } from "@/features/teamhub/teamhub-types";
import { resetLanguageForTest } from "@/i18n/language";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

import {
  createPrivacyRouterClient,
  parseStrictGlossaryEntries,
  PrivacyRouterApiError,
  type PrivacyRouterClient,
  type PrivacyRouterOverview,
} from "./api";
import { PrivacyRouterPage } from "./privacy-router-page";

afterEach(() => {
  cleanup();
  resetLanguageForTest();
  vi.restoreAllMocks();
});

function assertSanitized(text: string) {
  expect(text).not.toContain("/Users/");
  expect(text).not.toContain("daemon.sock");
  expect(text).not.toContain("ENOENT");
  expect(text).not.toContain("dial unix");
  expect(text).not.toContain("SyntaxError");
  expect(text).not.toContain("TypeError");
  expect(text).not.toContain("Unexpected token");
  expect(text).not.toContain("Cannot read properties");
  expect(text).not.toContain("[object Object]");
}

function makeOverview(): PrivacyRouterOverview {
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
  };
}

const GUARD_FIXTURE: JuryMemoryGuardStatus = {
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

describe("strict glossary, jury verdict, and context-compaction write guards", () => {
  it("P1-1: rejects malformed PUT /privacy-router/glossary arrays while preserving existing terms, user draft, and legitimate empty removals", async () => {
    // 1. Direct parser unit checks
    expect(parseStrictGlossaryEntries([])).toEqual([]);
    expect(
      parseStrictGlossaryEntries([
        { category: "COMPANY", term: "Project Aurora", whole_word: true },
      ]),
    ).toEqual([
      { category: "COMPANY", term: "Project Aurora", whole_word: true },
    ]);
    for (const invalid of [
      null,
      {},
      "ok",
      123,
      [null],
      [{}],
      [{ category: { bad: true }, term: { toString: null } }],
      [{ category: "COMPANY", term: "" }],
      [{ category: "", term: "Project Zenith" }],
      [{ category: { bad: true }, term: "Project Zenith" }],
      [
        { category: "COMPANY", term: "Project Aurora" },
        { category: { bad: true }, term: { toString: null } },
      ],
    ]) {
      expect(parseStrictGlossaryEntries(invalid)).toBeNull();
    }

    // 2. Direct HTTP client checks
    const clientFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response('[{"term":{"toString":null},"category":{"bad":true}}]', {
          headers: { "Content-Type": "application/json" },
          status: 200,
        }),
      )
      .mockResolvedValueOnce(
        new Response("[null]", {
          headers: { "Content-Type": "application/json" },
          status: 200,
        }),
      )
      .mockResolvedValueOnce(
        new Response("[{}]", {
          headers: { "Content-Type": "application/json" },
          status: 200,
        }),
      )
      .mockResolvedValueOnce(
        new Response("{}", {
          headers: { "Content-Type": "application/json" },
          status: 200,
        }),
      )
      .mockResolvedValueOnce(
        new Response("[]", {
          headers: { "Content-Type": "application/json" },
          status: 200,
        }),
      );
    const httpClient = createPrivacyRouterClient({
      baseUrl: "http://127.0.0.1:8080",
      computerId: "comp-qa",
      fetchImpl: clientFetch,
      tenantId: "tenant-qa",
    });

    for (let i = 0; i < 4; i += 1) {
      await expect(
        httpClient.updateGlossary([
          { category: "COMPANY", term: "Project Zenith", whole_word: true },
        ]),
      ).rejects.toMatchObject({
        code: "INVALID_RESPONSE",
        name: PrivacyRouterApiError.name,
      });
    }
    await expect(httpClient.updateGlossary([])).resolves.toEqual([]);

    // 3. End-to-end PrivacyRouterPage: preserves Project Aurora + Project Zenith input + shows alert
    let overviewCalls = 0;
    let putMode: "malformed" | "empty" = "malformed";
    let serverGlossary = makeOverview().glossary;
    const pageFetch = vi
      .fn<typeof fetch>()
      .mockImplementation(async (_url, init) => {
        if (!init?.method || init.method === "GET") {
          overviewCalls += 1;
          return new Response(
            JSON.stringify({ ...makeOverview(), glossary: serverGlossary }),
            {
              headers: { "Content-Type": "application/json" },
              status: 200,
            },
          );
        }
        if (putMode === "malformed") {
          return new Response(
            '[{"term":{"toString":null},"category":{"bad":true}}]',
            {
              headers: { "Content-Type": "application/json" },
              status: 200,
            },
          );
        }
        serverGlossary = [];
        return new Response("[]", {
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
    expect(await screen.findByText("Project Aurora")).toBeVisible();
    const initialOverviewCalls = overviewCalls;

    const termInput = screen.getByLabelText(/Protected term/i);
    fireEvent.change(termInput, { target: { value: "Project Zenith" } });
    fireEvent.click(screen.getByRole("button", { name: /^Add term$/i }));

    const alert = await screen.findByRole("alert");
    assertSanitized(alert.textContent ?? "");
    expect(screen.getByText("Project Aurora")).toBeVisible();
    expect(
      screen.queryByText(/No custom glossary terms configured/i),
    ).toBeNull();
    expect(termInput).toHaveValue("Project Zenith");
    expect(overviewCalls).toBe(initialOverviewCalls);

    // Legitimate removal returning [] still succeeds cleanly
    putMode = "empty";
    fireEvent.click(
      screen.getByRole("button", {
        name: /Remove glossary term Project Aurora/i,
      }),
    );
    expect(
      await screen.findByText(/No custom glossary terms configured/i),
    ).toBeVisible();
  });

  it("P1-2: rejects non-object, empty {}, bogus verdict_label, and empty/over-cap/malformed jurors across runDebate, non-SSE JSON, SSE result, and JuryComposerDialog without fabricating a publishable card", async () => {
    const makeValidJuror = (index = 1) => ({
      headline: `Juror ${String(index)} assessment.`,
      latency_ms: 120,
      light: "green" as const,
      model_id: "qwen3-8b",
      name: `Juror ${String(index)}`,
      persona_id: `persona_${String(index)}`,
      provider: "local" as const,
      role_label: "Reviewer",
      stance: "support" as const,
    });
    const validJuror = makeValidJuror(1);
    const eightJurors = Array.from({ length: 8 }, (_, idx) =>
      makeValidJuror(idx + 1),
    );
    const nineJurors = Array.from({ length: 9 }, (_, idx) =>
      makeValidJuror(idx + 1),
    );

    // 1. Direct parser checks: reject invalid payloads and accept contract-valid labels & 1..8 jurors
    for (const invalid of [
      true,
      false,
      "error",
      [],
      null,
      123,
      {},
      { jurors: [validJuror], summary: "S", topic: "T", verdict_label: "" },
      {
        jurors: [validJuror],
        summary: "S",
        topic: "T",
        verdict_label: "bogus",
      },
      {
        jurors: [validJuror],
        summary: "S",
        topic: "T",
        verdict_label: " consensus ",
      },
      { jurors: [], summary: "S", topic: "T", verdict_label: "consensus" },
      { jurors: [], summary: "S", topic: "T", verdict_label: "bogus" },
      {
        jurors: nineJurors,
        summary: "S",
        topic: "T",
        verdict_label: "consensus",
      },
      { jurors: [null], summary: "S", topic: "T", verdict_label: "consensus" },
      { jurors: [{}], summary: "S", topic: "T", verdict_label: "consensus" },
      {
        jurors: [validJuror, {}],
        summary: "S",
        topic: "T",
        verdict_label: "consensus",
      },
      {
        jurors: [validJuror, null],
        summary: "S",
        topic: "T",
        verdict_label: "consensus",
      },
      {
        jurors: [validJuror],
        summary: "S",
        topic: "",
        verdict_label: "consensus",
      },
      {
        jurors: [validJuror],
        summary: "",
        topic: "T",
        verdict_label: "consensus",
      },
      {
        jurors: null,
        summary: "S",
        topic: "T",
        verdict_label: "consensus",
      },
      {
        jurors: [validJuror],
        summary: "S",
        topic: "T",
        verdict_label: { toString: null },
      },
    ]) {
      expect(parseStrictVerdictCard(invalid)).toBeNull();
    }

    for (const validLabel of ["consensus", "split", "caution"] as const) {
      const single = parseStrictVerdictCard({
        jurors: [validJuror],
        summary: "Synthesized verdict.",
        topic: "Rollout check",
        verdict_label: validLabel,
      });
      expect(single).not.toBeNull();
      expect(single?.verdict_label).toBe(validLabel);
      expect(single?.jurors).toHaveLength(1);

      const maxJurors = parseStrictVerdictCard({
        jurors: eightJurors,
        summary: "Synthesized verdict.",
        topic: "Rollout check",
        verdict_label: validLabel,
      });
      expect(maxJurors).not.toBeNull();
      expect(maxJurors?.verdict_label).toBe(validLabel);
      expect(maxJurors?.jurors).toHaveLength(8);
    }

    const debateReq = {
      personas: [
        {
          modelId: "qwen3-8b",
          presetId: "sharp_pm" as const,
          provider: "local" as const,
        },
        {
          modelId: "qwen3-8b",
          presetId: "paranoid_security" as const,
          provider: "local" as const,
        },
      ],
      rounds: 1,
      topic: "Rollout check",
    };

    // 2. Direct client checks for runDebate, streamDebate non-SSE JSON, and streamDebate SSE event: result
    const invalidPayloads: unknown[] = [
      true,
      "error",
      [],
      null,
      {},
      {
        jurors: [validJuror],
        summary: "S",
        topic: "T",
        verdict_label: "bogus",
      },
      { jurors: [], summary: "S", topic: "T", verdict_label: "consensus" },
      {
        jurors: nineJurors,
        summary: "S",
        topic: "T",
        verdict_label: "consensus",
      },
      { jurors: [null], summary: "S", topic: "T", verdict_label: "consensus" },
      { jurors: [{}], summary: "S", topic: "T", verdict_label: "consensus" },
    ];
    for (const badCard of invalidPayloads) {
      const jsonFetch = vi.fn<typeof fetch>().mockImplementation(
        async () =>
          new Response(
            JSON.stringify({
              debateId: "deb-bad-json",
              topic: "Rollout check",
              verdict_card: badCard,
            }),
            { headers: { "Content-Type": "application/json" }, status: 200 },
          ),
      );
      const jsonClient = createLocalJuryClient({
        baseUrl: "http://127.0.0.1:8080",
        fetchImpl: jsonFetch,
      });

      await expect(jsonClient.runDebate(debateReq)).rejects.toMatchObject({
        code: "invalid_response",
        name: LocalJuryApiError.name,
      });
      await expect(jsonClient.streamDebate!(debateReq)).rejects.toMatchObject({
        code: "invalid_response",
        name: LocalJuryApiError.name,
      });

      const sseFetch = vi.fn<typeof fetch>().mockResolvedValue(
        new Response(
          `event: result\ndata: ${JSON.stringify({
            debateId: "deb-bad-sse",
            topic: "Rollout check",
            verdict_card: badCard,
          })}\n\n`,
          { headers: { "Content-Type": "text/event-stream" }, status: 200 },
        ),
      );
      const sseClient = createLocalJuryClient({
        baseUrl: "http://127.0.0.1:8080",
        fetchImpl: sseFetch,
      });
      await expect(sseClient.streamDebate!(debateReq)).rejects.toMatchObject({
        code: "invalid_response",
        name: LocalJuryApiError.name,
      });
    }

    // 3. UI check: JuryComposerDialog rejects non-SSE true, SSE {}, and SSE { verdict_label: "bogus", jurors: [] }
    let streamCount = 0;
    const dialogFetch = vi
      .fn<typeof fetch>()
      .mockImplementation(async (url) => {
        const target =
          typeof url === "string"
            ? url
            : url instanceof URL
              ? url.toString()
              : url.url;
        if (target.endsWith("/v0/local-arena/guard")) {
          return new Response(JSON.stringify(GUARD_FIXTURE), {
            headers: { "Content-Type": "application/json" },
            status: 200,
          });
        }
        streamCount += 1;
        if (streamCount === 1) {
          return new Response(
            JSON.stringify({
              debateId: "deb-bad-1",
              topic: "Rollout check",
              verdict_card: true,
            }),
            { headers: { "Content-Type": "application/json" }, status: 200 },
          );
        }
        if (streamCount === 2) {
          return new Response(
            `event: result\ndata: ${JSON.stringify({
              debateId: "deb-bad-2",
              topic: "Rollout check",
              verdict_card: {},
            })}\n\n`,
            { headers: { "Content-Type": "text/event-stream" }, status: 200 },
          );
        }
        return new Response(
          `event: result\ndata: ${JSON.stringify({
            debateId: "deb-bad-3",
            topic: "Rollout check",
            verdict_card: {
              jurors: [],
              summary: "S",
              topic: "T",
              verdict_label: "bogus",
            },
          })}\n\n`,
          { headers: { "Content-Type": "text/event-stream" }, status: 200 },
        );
      });
    const dialogClient = createLocalJuryClient({
      baseUrl: "http://127.0.0.1:8080",
      fetchImpl: dialogFetch,
    });

    render(
      <JuryComposerDialog
        client={dialogClient}
        initialTopic="Rollout check"
        onClose={vi.fn()}
        roomId="room-1"
      />,
    );
    const runBtn = await screen.findByRole("button", { name: /^Run jury$/i });
    await waitFor(() => expect(runBtn).toBeEnabled());

    // Non-SSE JSON verdict_card: true
    fireEvent.click(runBtn);
    const alertJson = await screen.findByRole("alert");
    assertSanitized(alertJson.textContent ?? "");
    expect(
      document.querySelector('[data-jury-verdict-card="true"]'),
    ).toBeNull();
    expect(
      screen.queryByRole("button", { name: /Post single card to room/i }),
    ).toBeNull();

    // SSE event: result verdict_card: {}
    fireEvent.click(runBtn);
    await waitFor(() => expect(streamCount).toBe(2));
    const alertSse = await screen.findByRole("alert");
    assertSanitized(alertSse.textContent ?? "");
    expect(
      document.querySelector('[data-jury-verdict-card="true"]'),
    ).toBeNull();
    expect(
      screen.queryByRole("button", { name: /Post single card to room/i }),
    ).toBeNull();

    // SSE event: result { verdict_label: "bogus", topic: "T", summary: "S", jurors: [] }
    fireEvent.click(runBtn);
    await waitFor(() => expect(streamCount).toBe(3));
    const alertBogus = await screen.findByRole("alert");
    assertSanitized(alertBogus.textContent ?? "");
    expect(
      document.querySelector('[data-jury-verdict-card="true"]'),
    ).toBeNull();
    expect(
      screen.queryByRole("button", { name: /Post single card to room/i }),
    ).toBeNull();
    cleanup();

    // 4. Direct injected client returning { verdict_label: "bogus", topic: "T", summary: "S", jurors: [] } is also blocked in JuryComposerDialog
    const injectedBadClient: LocalJuryClient = {
      getGuardStatus: vi.fn().mockResolvedValue(GUARD_FIXTURE),
      postRoomVerdict: vi.fn(),
      runDebate: vi.fn().mockResolvedValue({
        debateId: "deb-injected",
        topic: "Rollout check",
        verdict_card: {
          jurors: [],
          summary: "S",
          topic: "T",
          verdict_label: "bogus",
        } as unknown as JuryVerdictCard,
      }),
    };
    render(
      <JuryComposerDialog
        client={injectedBadClient}
        initialTopic="Rollout check"
        onClose={vi.fn()}
        roomId="room-1"
      />,
    );
    const runInjected = await screen.findByRole("button", {
      name: /^Run jury$/i,
    });
    await waitFor(() => expect(runInjected).toBeEnabled());
    fireEvent.click(runInjected);
    const injectedAlert = await screen.findByRole("alert");
    assertSanitized(injectedAlert.textContent ?? "");
    expect(
      document.querySelector('[data-jury-verdict-card="true"]'),
    ).toBeNull();
    expect(
      screen.queryByRole("button", { name: /Post single card to room/i }),
    ).toBeNull();
    cleanup();

    // 5. Persisted historical JuryVerdictCardView still renders safely with malformed fields
    render(
      <JuryVerdictCardView
        card={
          {
            jurors: [],
            summary: "Historical summary",
            topic: "Historical topic",
            verdict_label: { toString: null },
          } as unknown as JuryVerdictCard
        }
      />,
    );
    expect(screen.getByText("Historical topic")).toBeVisible();
    assertSanitized(document.body.textContent ?? "");
  });

  it("P1-3 & Obs 2: fails closed on POST /context-compact 200 OK {}, null, [], HTML, bogus status, and DAEMON_PROXY_FAILED while normalizing poisoned Pi inspect payloads", async () => {
    // 1. Direct boundary parser checks
    expect(parseStrictContextCompactResult({})).toBeNull();
    expect(parseStrictContextCompactResult(null)).toBeNull();
    expect(parseStrictContextCompactResult([])).toBeNull();
    expect(parseStrictContextCompactResult({ status: "bogus" })).toBeNull();
    expect(
      parseStrictContextCompactResult({
        compaction_threshold_tokens: { toString: null },
        status: "inspected",
        threshold_percent: { toString: null },
      }),
    ).toEqual({ status: "inspected" });
    expect(
      parseStrictContextCompactResult({
        compaction_threshold_tokens: 7500,
        status: "configured",
        threshold_percent: 75,
      }),
    ).toEqual({
      compaction_threshold_tokens: 7500,
      status: "configured",
      threshold_percent: 75,
    });

    // 2. ContextCompactionFooter rejects {}, null, [], HTML, and sanitized 500 DAEMON_PROXY_FAILED
    const { server, client } = createTestTeamHubRuntime();
    let call = 0;
    server.on("POST", "/v0/rooms/{roomId}/context-compact", () => {
      call += 1;
      if (call === 1) return Response.json({});
      if (call === 2) return Response.json(null);
      if (call === 3) return Response.json([]);
      if (call === 4) {
        return new Response("<html><body>502 Bad Gateway</body></html>", {
          headers: { "Content-Type": "text/html" },
          status: 200,
        });
      }
      return teamHubErrorResponse(
        500,
        "DAEMON_PROXY_FAILED",
        "dial unix /Users/qa_host/.lingerx/daemon.sock: connect: ENOENT",
      );
    });

    const cache = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const entry = {
      agent_actor_id: "agent-codex",
      agent_display_name: "Codex",
      availability: "exact" as const,
      can_manage_compaction: true,
      compaction_count: 0,
      context_window: 200_000,
      instruction_tier: "full" as const,
      is_local: false,
      model: "gpt-5.2-codex",
      pi_threshold_control: false,
      runtime_type: "codex" as const,
      threshold_percent: 75,
    };

    render(
      <QueryClientProvider client={cache}>
        <ContextCompactionFooter
          client={client}
          entry={entry}
          inspectingThreshold={false}
          roomId="room-compact"
          tenantId="tenant-qa"
          working={false}
        />
      </QueryClientProvider>,
    );

    const btn75 = screen.getByRole("button", { name: "75%" });
    const btn85 = screen.getByRole("button", { name: "85%" });
    const compactBtn = screen.getByRole("button", {
      name: "Compact context now",
    });
    expect(btn75).toHaveAttribute("aria-pressed", "true");

    // Call 1: 200 OK {} on clicking 85%
    fireEvent.click(btn85);
    const alert1 = await screen.findByRole("alert");
    expect(alert1.textContent).toContain("Could not complete this request");
    expect(alert1.textContent).not.toContain(
      "Applies to this conversation after a reply finishes.",
    );
    expect(btn75).toHaveAttribute("aria-pressed", "true");
    assertSanitized(alert1.textContent ?? "");

    // Call 2: 200 OK null on clicking Compact context now (never throws TypeError)
    fireEvent.click(compactBtn);
    await waitFor(() => expect(call).toBe(2));
    const alert2 = await screen.findByRole("alert");
    expect(alert2.textContent).toContain("Could not complete this request");
    assertSanitized(alert2.textContent ?? "");

    // Call 3: 200 OK [] on clicking Compact context now
    fireEvent.click(compactBtn);
    await waitFor(() => expect(call).toBe(3));
    const alert3 = await screen.findByRole("alert");
    assertSanitized(alert3.textContent ?? "");

    // Call 4: 200 OK HTML on clicking Compact context now (never leaks SyntaxError)
    fireEvent.click(compactBtn);
    await waitFor(() => expect(call).toBe(4));
    const alert4 = await screen.findByRole("alert");
    assertSanitized(alert4.textContent ?? "");

    // Call 5: 500 DAEMON_PROXY_FAILED with host socket path (sanitized)
    fireEvent.click(compactBtn);
    await waitFor(() => expect(call).toBe(5));
    const alert5 = await screen.findByRole("alert");
    expect(alert5.textContent).toContain("Could not complete this request");
    assertSanitized(alert5.textContent ?? "");
    cleanup();

    // 3. Observation 2: usePiThreshold safely normalizes poisoned { toString: null } inspect payload
    const piRuntime = createTestTeamHubRuntime();
    piRuntime.server.on(
      "GET",
      "/v0/rooms/{roomId}/context-telemetry",
      () =>
        ({
          items: [
            {
              agent_actor_id: "agent-pi",
              agent_display_name: "Pi Local",
              availability: "exact",
              can_manage_compaction: true,
              compaction_count: 0,
              compaction_threshold_tokens: 9000,
              context_window: 10_000,
              instruction_tier: "minimal",
              is_local: true,
              last_usage: {
                cache_read: 0,
                cache_write: 0,
                context_used_tokens: 8000,
                input: 8000,
                occupancy_pct: 80,
                output: 0,
                reasoning: 0,
              },
              model: "localmodels-qwen3/qwen3-8b",
              pi_threshold_control: true,
              runtime_type: "pi",
              session_usage: {
                cache_read: 0,
                cache_write: 0,
                input: 8000,
                output: 0,
                reasoning: 0,
                run_count: 1,
                total_tokens: 8000,
              },
            },
          ],
          room_id: "room-pi",
        }) satisfies TeamHubRoomContextTelemetryList,
    );
    piRuntime.server.on("POST", "/v0/rooms/{roomId}/context-compact", () =>
      Response.json({
        compaction_threshold_tokens: { toString: null },
        status: "inspected",
        threshold_percent: { toString: null },
      }),
    );

    const piCache = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={piCache}>
        <MemoryRouter>
          <ComposerContextGauge
            agentActorId="agent-pi"
            agentWorking={false}
            client={piRuntime.client}
            roomId="room-pi"
            tenantId="tenant-qa"
          />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    fireEvent.click(
      await screen.findByTestId("composer-context-gauge-trigger"),
    );
    expect(await screen.findByTestId("composer-context-popover")).toBeVisible();
    assertSanitized(document.body.textContent ?? "");
  });

  it("Observation 1: BackgroundSavingsSection queryFn returns null (never undefined) on 200 OK null and renders unavailable hint without TanStack Query errors", async () => {
    const consoleErrorSpy = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    const runtime = createTestTeamHubRuntime();
    runtime.server.on(
      "GET",
      "/v0/tenants/{tenantId}/local-computers/{computerId}/privacy-router",
      () => Response.json(null),
    );
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    render(
      <TeamHubRuntimeProvider runtime={runtime}>
        <QueryClientProvider client={queryClient}>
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
    const undefinedWarnings = consoleErrorSpy.mock.calls.filter((args) =>
      args.some((arg) =>
        String(arg).includes("Query data cannot be undefined"),
      ),
    );
    expect(undefinedWarnings).toHaveLength(0);
  });
});
