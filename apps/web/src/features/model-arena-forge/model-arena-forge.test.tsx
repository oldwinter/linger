import { requestUrlText } from "@linger/service-kit";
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

import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";

import {
  createModelArenaForgeClient,
  ModelArenaForgeApiError,
  type ModelArenaForgeClient,
} from "./api";
import {
  ModelArenaForgePage,
  resolveLocalArenaModelId,
} from "./model-arena-forge-page";
import type {
  CategoryScoreboardView,
  CyberDebateResultView,
  LoraForgeOverviewView,
  SandboxRunView,
  SelfRefineProposalView,
} from "./types";

afterEach(() => {
  cleanup();
  resetLanguageForTest();
});

function createFakeClient(
  overrides?: Partial<ModelArenaForgeClient>,
): ModelArenaForgeClient {
  const debateResult: CyberDebateResultView = {
    debateId: "debate-1",
    topic: "Nightly vs weekly personal LoRA",
    moderatorModelId: "qwen3-8b-local",
    requestedRounds: 3,
    completedRounds: 2,
    rounds: [
      {
        roundNumber: 1,
        turns: [
          {
            turnId: "t1",
            round: 1,
            personaId: "sharp_pm",
            personaName: "Sharp PM",
            roleLabel: "Product Manager",
            modelId: "qwen3-8b-local",
            content: "Nightly updates keep user habits fresh.",
            promptTokens: 40,
            completionTokens: 25,
            latencyMs: 110,
            createdAt: "2026-12-02T03:00:00Z",
          },
          {
            turnId: "t2",
            round: 1,
            personaId: "paranoid_security",
            personaName: "Paranoid Security",
            roleLabel: "Security Engineer",
            modelId: "gemma3-12b-local",
            content: "Always scrub API keys and JWTs before writing JSONL.",
            promptTokens: 42,
            completionTokens: 28,
            latencyMs: 140,
            createdAt: "2026-12-02T03:00:01Z",
          },
        ],
      },
    ],
    synthesis: {
      summary: "Run nightly only on AC power with mandatory PII scrubbing.",
      consensus: ["Scrub all credentials before dataset creation."],
      divergences: [
        {
          topic: "Cadence",
          positions: [
            { personaId: "sharp_pm", stance: "Nightly while charging." },
            { personaId: "cost_controller", stance: "Weekly to reduce wear." },
          ],
        },
      ],
      recommendedNextSteps: ["Enforce hardware idle gate before launch."],
      parseMode: "structured",
    },
    totalTokens: 240,
    budgetExhausted: false,
    startedAt: "2026-12-02T03:00:00Z",
    completedAt: "2026-12-02T03:00:05Z",
  };

  let proposals: SelfRefineProposalView[] = [
    {
      proposalId: "prop-1",
      documentId: "wiki-deploy",
      documentKind: "wiki",
      documentTitle: "Deploy Runbook",
      originalContent: "We never run backups before deploy.",
      modelId: "qwen3-8b-local",
      contradictions: [
        {
          id: "c1",
          claim: "Never run backups",
          conflictingSourceId: "wiki-backup",
          conflictingExcerpt: "Nightly backups run at 02:00 UTC.",
          explanation: "Contradicts Backup Policy.",
          severity: "high",
        },
      ],
      missingLinks: [
        {
          anchorText: "Backup Policy",
          targetDocumentId: "wiki-backup",
          targetTitle: "Backup Policy",
          rationale: "Explains snapshot retention.",
        },
      ],
      variants: [
        {
          id: "v1",
          label: "Concise Fix",
          summary: "Updates backup line cleanly.",
          rewrittenContent: "Verify nightly backups in [[Backup Policy]].",
        },
        {
          id: "v2",
          label: "Checklist Style",
          summary: "Adds pre-flight bullets.",
          rewrittenContent: "- Confirm 02:00 UTC backup\n- Deploy safely",
        },
        {
          id: "v3",
          label: "Minimal Diff",
          summary: "Smallest text change.",
          rewrittenContent: "We rely on automated backups before deploy.",
        },
      ],
      status: "pending",
      createdAt: "2026-12-02T02:30:00Z",
    },
  ];

  const scoreboardByCat: Record<string, CategoryScoreboardView> = {
    overall: {
      category: "overall",
      totalBattles: 4,
      ratings: [
        {
          modelId: "qwen3-8b-local",
          rating: 1532,
          battles: 4,
          wins: 3,
          losses: 1,
          ties: 0,
          bothBad: 0,
          winRate: 0.75,
        },
        {
          modelId: "gemma3-12b-local",
          rating: 1468,
          battles: 4,
          wins: 1,
          losses: 3,
          ties: 0,
          bothBad: 0,
          winRate: 0.25,
        },
      ],
      headToHead: [
        {
          modelA: "gemma3-12b-local",
          modelB: "qwen3-8b-local",
          modelAWins: 1,
          modelBWins: 3,
          ties: 0,
          bothBad: 0,
          totalBattles: 4,
          modelAWinRate: 0.25,
        },
      ],
    },
    coding: {
      category: "coding",
      totalBattles: 2,
      ratings: [
        {
          modelId: "qwen3-8b-local",
          rating: 1528,
          battles: 2,
          wins: 2,
          losses: 0,
          ties: 0,
          bothBad: 0,
          winRate: 1,
        },
      ],
      headToHead: [],
    },
  };

  let overview: LoraForgeOverviewView = {
    idleGate: {
      permitted: true,
      checks: [
        { id: "power", passed: true, detail: "Plugged into AC power" },
        {
          id: "idle_slots",
          passed: true,
          detail: "All local inference slots idle",
        },
        { id: "user_idle", passed: true, detail: "Host idle for 900s" },
        { id: "thermal", passed: true, detail: "Thermal nominal (51 C)" },
        { id: "memory", passed: true, detail: "12.0 GiB free memory headroom" },
      ],
      blockingReasons: [],
      evaluatedAt: "2026-12-02T03:00:00Z",
    },
    latestDataset: {
      datasetId: "ds-nightly-1",
      format: "dpo",
      trainCount: 84,
      evalCount: 10,
      sourceCounts: {
        wiki: 20,
        pocket_note: 24,
        my_rules: 18,
        blind_battle: 32,
      },
      totalRedactions: 7,
      byCategory: {
        private_key: 1,
        jwt: 1,
        api_key: 2,
        credential: 1,
        email: 1,
        phone: 1,
      },
      createdAt: "2026-12-02T02:00:00Z",
    },
    activeJob: {
      jobId: "job-77",
      status: "running",
      backend: "mlx",
      baseModelId: "qwen3-8b-local",
      step: 120,
      totalSteps: 200,
      progressPercent: 60,
      loss: 0.912,
      etaSeconds: 45,
    },
    adapters: [
      {
        id: "lora-v2",
        version: 2,
        name: "Personal Memory v2",
        backend: "mlx",
        baseModelId: "qwen3-8b-local",
        weightsPath: "/local/lora/v2",
        datasetId: "ds-nightly-1",
        datasetFormat: "dpo",
        trainCount: 84,
        finalTrainLoss: 0.812,
        totalSteps: 200,
        createdAt: "2026-12-02T02:45:00Z",
        status: "ready",
        active: false,
      },
      {
        id: "lora-v1",
        version: 1,
        name: "Personal Memory v1",
        backend: "mlx",
        baseModelId: "qwen3-8b-local",
        weightsPath: "/local/lora/v1",
        datasetId: "ds-nightly-0",
        datasetFormat: "sft",
        trainCount: 52,
        finalTrainLoss: 1.094,
        totalSteps: 150,
        createdAt: "2026-12-01T02:45:00Z",
        status: "ready",
        active: true,
      },
    ],
  };

  let latestSandboxRun: SandboxRunView = {
    runId: "sbx-1",
    adapterId: "lora-v2",
    adapterName: "Personal Memory v2",
    adapterVersion: 2,
    baseModelId: "qwen3-8b-local",
    items: [
      {
        promptId: "p-1",
        prompt: "Summarize my sprint focus.",
        baseOutput: "Generic paragraph about sprint focus.",
        baseLatencyMs: 92,
        loraOutput: "- Finish idle gate\n- Review LoRA sandbox",
        loraLatencyMs: 98,
      },
    ],
    summary: {
      totalPrompts: 1,
      ratedPrompts: 0,
      loraWins: 0,
      baseWins: 0,
      ties: 0,
      loraWinRate: 0,
      avgBaseLatencyMs: 92,
      avgLoraLatencyMs: 98,
      recommendation: "needs_more_samples",
    },
    createdAt: "2026-12-02T03:10:00Z",
  };

  return {
    runCyberDebate: vi.fn(async () => debateResult),
    startBlindBattle: vi.fn(async (input) => ({
      battleId: "battle-42",
      status: "awaiting_vote" as const,
      prompt: input.prompt,
      category: input.category,
      createdAt: "2026-12-02T03:00:00Z",
      slotA: {
        label: "Model A" as const,
        content: "Response Alpha with clean cancellation.",
        latencyMs: 88,
      },
      slotB: {
        label: "Model B" as const,
        content: "Response Beta with verbose boilerplate.",
        latencyMs: 112,
      },
    })),
    submitBattleVote: vi.fn(async (battleId, vote) => ({
      battleId,
      status: "revealed" as const,
      prompt: "Write a retry queue",
      category: "coding" as const,
      createdAt: "2026-12-02T03:00:00Z",
      votedAt: "2026-12-02T03:01:00Z",
      vote,
      slotA: {
        label: "Model A" as const,
        modelId: "qwen3-8b-local",
        content: "Response Alpha with clean cancellation.",
        latencyMs: 88,
      },
      slotB: {
        label: "Model B" as const,
        modelId: "gemma3-12b-local",
        content: "Response Beta with verbose boilerplate.",
        latencyMs: 112,
      },
      winnerModelId: vote === "a_better" ? "qwen3-8b-local" : null,
      eloDeltas: { "qwen3-8b-local": 16, "gemma3-12b-local": -16 },
    })),
    getScoreboard: vi.fn(
      async (category) => scoreboardByCat[category] ?? scoreboardByCat.overall!,
    ),
    listSelfRefineProposals: vi.fn(async () => proposals),
    runSelfRefinePass: vi.fn(async () => proposals),
    acceptSelfRefineProposal: vi.fn(async (proposalId, variantId) => {
      proposals = proposals.map((item) =>
        item.proposalId === proposalId
          ? { ...item, status: "accepted", acceptedVariantId: variantId }
          : item,
      );
      return proposals[0]!;
    }),
    dismissSelfRefineProposal: vi.fn(async (proposalId) => {
      proposals = proposals.map((item) =>
        item.proposalId === proposalId
          ? { ...item, status: "dismissed" }
          : item,
      );
      return proposals[0]!;
    }),
    getLoraForgeOverview: vi.fn(async () => overview),
    buildPersonalDataset: vi.fn(async () => overview.latestDataset!),
    startLoraTraining: vi.fn(async () => overview.activeJob!),
    cancelLoraTraining: vi.fn(async () => ({
      ...overview.activeJob!,
      status: "cancelled" as const,
    })),
    activateAdapter: vi.fn(async (adapterId) => {
      overview = {
        ...overview,
        adapters: overview.adapters.map((adapter) => ({
          ...adapter,
          active: adapter.id === adapterId,
        })),
      };
      return overview.adapters.find((adapter) => adapter.id === adapterId)!;
    }),
    rollbackAdapter: vi.fn(async (baseModelId) => {
      overview = {
        ...overview,
        adapters: overview.adapters.map((adapter) => ({
          ...adapter,
          active: adapter.id === "lora-v1",
        })),
      };
      return {
        baseModelId,
        activeAdapter: overview.adapters.find((a) => a.active) ?? null,
      };
    }),
    runSandboxComparison: vi.fn(async () => latestSandboxRun),
    rateSandboxPrompt: vi.fn(async (_runId, promptId, rating) => {
      latestSandboxRun = {
        ...latestSandboxRun,
        items: latestSandboxRun.items.map((item) =>
          item.promptId === promptId ? { ...item, rating } : item,
        ),
        summary: {
          ...latestSandboxRun.summary,
          ratedPrompts: 1,
          loraWins: rating === "lora_better" ? 1 : 0,
          baseWins: rating === "base_better" ? 1 : 0,
          ties: rating === "tie" ? 1 : 0,
          loraWinRate: rating === "lora_better" ? 1 : 0,
          recommendation: rating === "lora_better" ? "activate" : "keep_base",
        },
      };
      return latestSandboxRun;
    }),
    ...overrides,
  };
}

function renderPage(
  client: ModelArenaForgeClient,
  initialTab?: "cyber_debate" | "blind_battle" | "self_refine" | "lora_forge",
) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <ModelArenaForgePage
        availableModels={["qwen3-8b-local", "gemma3-12b-local"]}
        client={client}
        initialTab={initialTab}
      />
    </QueryClientProvider>,
  );
}

describe("ModelArenaForgePage", () => {
  it("does not render its own main landmark when nested inside SettingsLayout", () => {
    const client = createFakeClient();
    renderPage(client, "cyber_debate");

    expect(screen.queryByRole("main")).toBeNull();
    expect(document.querySelectorAll("main")).toHaveLength(0);
  });

  it("runs a multi-round Cyber Debate and renders transcript plus Consensus vs Divergence synthesis", async () => {
    const client = createFakeClient();
    renderPage(client, "cyber_debate");

    // Step rounds from 2 to 3.
    fireEvent.click(
      screen.getByRole("button", { name: "Increase debate rounds" }),
    );
    expect(screen.getByText("3 rounds")).toBeInTheDocument();

    // Enter topic and launch debate.
    fireEvent.change(screen.getByLabelText("Debate topic"), {
      target: { value: "Nightly vs weekly personal LoRA" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Start Cyber Debate" }));

    await waitFor(() => {
      expect(
        screen.getByText(
          "Run nightly only on AC power with mandatory PII scrubbing.",
        ),
      ).toBeInTheDocument();
    });

    expect(
      screen.getByText("Scrub all credentials before dataset creation."),
    ).toBeInTheDocument();
    const synthesis = document.querySelector("[data-debate-synthesis]")!;
    expect(within(synthesis as HTMLElement).getByText("Cadence")).toBeVisible();
    expect(
      within(synthesis as HTMLElement).getByText("Sharp PM:"),
    ).toBeVisible();
    expect(
      within(synthesis as HTMLElement).getByText("Cost Controller:"),
    ).toBeVisible();
    expect(
      within(synthesis as HTMLElement).queryByText(/sharp_pm|cost_controller/),
    ).toBeNull();
    expect(
      screen.getByText("Nightly updates keep user habits fresh."),
    ).toBeInTheDocument();
    expect(client.runCyberDebate).toHaveBeenCalledTimes(1);
  });

  it("keeps Blind Battle models anonymous before vote, reveals after vote, and updates Elo scoreboard", async () => {
    const client = createFakeClient();
    renderPage(client, "blind_battle");

    fireEvent.change(screen.getByLabelText("Battle prompt"), {
      target: { value: "Write a retry queue" },
    });
    fireEvent.click(
      screen.getByRole("button", { name: "Launch Blind Battle" }),
    );

    await waitFor(() => {
      expect(
        screen.getByText("Response Alpha with clean cancellation."),
      ).toBeInTheDocument();
    });

    const slotA = document.querySelector('[data-battle-slot="slotA"]');
    const slotB = document.querySelector('[data-battle-slot="slotB"]');
    expect(slotA).not.toBeNull();
    expect(slotB).not.toBeNull();
    // Blindness check: neither card shows real model IDs before voting.
    expect(
      within(slotA as HTMLElement).queryByText(/qwen3-8b-local/),
    ).toBeNull();
    expect(
      within(slotB as HTMLElement).queryByText(/gemma3-12b-local/),
    ).toBeNull();

    // Vote Model A -> reveals true models and winner badge.
    fireEvent.click(screen.getByRole("button", { name: "Model A is better" }));

    await waitFor(() => {
      expect(
        within(slotA as HTMLElement).getByText(/qwen3-8b-local \(\+16\)/),
      ).toBeInTheDocument();
    });
    expect(
      within(slotB as HTMLElement).getByText(/gemma3-12b-local \(-16\)/),
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        "Winning preference pair saved for personal LoRA Forge training.",
      ),
    ).toBeInTheDocument();

    // Switch leaderboard filter to Coding.
    fireEvent.click(screen.getByRole("button", { name: "Coding" }));
    await waitFor(() => {
      expect(client.getScoreboard).toHaveBeenCalledWith(
        "coding",
        expect.anything(),
      );
    });
  });

  it("lets the user inspect contradictions, choose among 3 rewrite variants, and explicitly Accept or Dismiss", async () => {
    const client = createFakeClient();
    renderPage(client, "self_refine");

    await waitFor(() => {
      expect(screen.getByText("Deploy Runbook")).toBeInTheDocument();
    });
    expect(screen.getByText("Never run backups")).toBeInTheDocument();
    expect(
      screen.getByText("Backup Policy → Backup Policy"),
    ).toBeInTheDocument();

    // Pick variant 2 of 3.
    fireEvent.click(screen.getByRole("radio", { name: /Checklist Style/ }));
    expect(screen.getByText(/- Confirm 02:00 UTC backup/)).toBeInTheDocument();

    fireEvent.click(
      screen.getByRole("button", { name: "Accept Selected Rewrite" }),
    );
    await waitFor(() => {
      expect(client.acceptSelfRefineProposal).toHaveBeenCalledWith(
        "prop-1",
        "v2",
      );
    });
  });

  it("renders Idle-Gate checks, privacy scrub counts, training progress, adapter activation, and Base-vs-LoRA sandbox", async () => {
    const client = createFakeClient();
    renderPage(client, "lora_forge");

    await waitFor(() => {
      expect(screen.getByText("Ready to Train")).toBeInTheDocument();
    });
    expect(
      screen.getByText(
        "7 sensitive items scrubbed before writing JSONL (84 train / 10 eval records).",
      ),
    ).toBeInTheDocument();
    expect(screen.getByText("Step 120 / 200 (60%)")).toBeInTheDocument();

    // Activate standby adapter v2.
    const v2Row = document.querySelector('[data-lora-adapter="lora-v2"]');
    expect(v2Row).not.toBeNull();
    fireEvent.click(
      within(v2Row as HTMLElement).getByRole("button", { name: "Activate" }),
    );
    await waitFor(() => {
      expect(client.activateAdapter).toHaveBeenCalledWith("lora-v2");
    });

    // Run Base vs LoRA comparison and rate Personal LoRA better.
    fireEvent.change(screen.getByLabelText("Evaluation prompt"), {
      target: { value: "Summarize my sprint focus." },
    });
    fireEvent.click(
      screen.getByRole("button", { name: "Compare Base vs LoRA" }),
    );
    await waitFor(() => {
      expect(
        screen.getByText("Generic paragraph about sprint focus."),
      ).toBeInTheDocument();
    });
    fireEvent.click(screen.getByRole("button", { name: "Prefer LoRA" }));
    await waitFor(() => {
      expect(
        screen.getByText(
          /Personal LoRA outperformed Base \(1 wins\)\. Safe to activate\./,
        ),
      ).toBeInTheDocument();
    });
  });

  it("disables training launch when Idle-Gate is blocked", async () => {
    const baseClient = createFakeClient();
    const blockedClient = createFakeClient({
      getLoraForgeOverview: vi.fn(
        async (): Promise<LoraForgeOverviewView> => ({
          ...(await baseClient.getLoraForgeOverview()),
          activeJob: null,
          idleGate: {
            permitted: false,
            checks: [
              {
                id: "power",
                passed: false,
                detail: "Running on battery (54%)",
              },
            ],
            blockingReasons: ["power: Running on battery (54%)"],
            evaluatedAt: "2026-12-02T03:00:00Z",
          },
        }),
      ),
    });

    renderPage(blockedClient, "lora_forge");
    await waitFor(() => {
      expect(screen.getByText("Gate Blocked")).toBeInTheDocument();
    });
    expect(
      screen.getByRole("button", { name: "Start Idle-Gated Training" }),
    ).toBeDisabled();
  });

  it("calls all 16 HTTP endpoints with credentials: 'include' and resolved TeamHub base URL", async () => {
    const calls: {
      readonly url: string;
      readonly init: RequestInit | undefined;
    }[] = [];
    const client = createModelArenaForgeClient({
      baseUrl: "https://teamhub.example.test/hub",
      fetchImpl: async (input, init) => {
        const url = requestUrlText(input);
        calls.push({ url, init });
        if (url.endsWith("/local-arena/self-refine/proposals")) {
          return Response.json({ proposals: [] });
        }
        if (url.endsWith("/local-arena/self-refine/run")) {
          return Response.json({ proposalsCreated: [] });
        }
        return Response.json({ ok: true });
      },
    });

    await client.runCyberDebate({
      topic: "Cache policy",
      rounds: 2,
      moderatorModelId: "qwen3-8b-local",
      personas: [],
    });
    await client.startBlindBattle({
      prompt: "Write retry queue",
      category: "coding",
      modelIds: ["qwen3-8b-local", "gemma3-12b-local"],
    });
    await client.submitBattleVote("battle/1", "a_better");
    await client.getScoreboard("coding");
    await client.listSelfRefineProposals();
    await client.runSelfRefinePass("qwen3-8b-local");
    await client.acceptSelfRefineProposal("prop/1", "var-1");
    await client.dismissSelfRefineProposal("prop/1", "not needed");
    await client.getLoraForgeOverview();
    await client.buildPersonalDataset({
      format: "dpo",
      sources: {
        wiki: true,
        pocketNotes: true,
        myRules: false,
        blindBattles: true,
      },
    });
    await client.startLoraTraining({
      backend: "mlx",
      baseModelId: "qwen3-8b-local",
      datasetFormat: "dpo",
    });
    await client.cancelLoraTraining("job/7");
    await client.activateAdapter("adapter/2");
    await client.rollbackAdapter("qwen3-8b-local");
    await client.runSandboxComparison({
      adapterId: "adapter/2",
      prompts: ["Summarize my day"],
    });
    await client.rateSandboxPrompt("run/9", "p-1", "lora_better");

    expect(calls).toHaveLength(16);
    expect(calls.map((call) => [call.init?.method ?? "GET", call.url])).toEqual(
      [
        ["POST", "https://teamhub.example.test/hub/v0/local-arena/debates"],
        ["POST", "https://teamhub.example.test/hub/v0/local-arena/battles"],
        [
          "POST",
          "https://teamhub.example.test/hub/v0/local-arena/battles/battle%2F1/vote",
        ],
        [
          "GET",
          "https://teamhub.example.test/hub/v0/local-arena/scoreboard?category=coding",
        ],
        [
          "GET",
          "https://teamhub.example.test/hub/v0/local-arena/self-refine/proposals",
        ],
        [
          "POST",
          "https://teamhub.example.test/hub/v0/local-arena/self-refine/run",
        ],
        [
          "POST",
          "https://teamhub.example.test/hub/v0/local-arena/self-refine/proposals/prop%2F1/accept",
        ],
        [
          "POST",
          "https://teamhub.example.test/hub/v0/local-arena/self-refine/proposals/prop%2F1/dismiss",
        ],
        ["GET", "https://teamhub.example.test/hub/v0/lora-forge/overview"],
        [
          "POST",
          "https://teamhub.example.test/hub/v0/lora-forge/datasets/build",
        ],
        ["POST", "https://teamhub.example.test/hub/v0/lora-forge/jobs"],
        [
          "POST",
          "https://teamhub.example.test/hub/v0/lora-forge/jobs/job%2F7/cancel",
        ],
        [
          "POST",
          "https://teamhub.example.test/hub/v0/lora-forge/adapters/adapter%2F2/activate",
        ],
        [
          "POST",
          "https://teamhub.example.test/hub/v0/lora-forge/adapters/rollback",
        ],
        ["POST", "https://teamhub.example.test/hub/v0/lora-forge/sandbox/run"],
        [
          "POST",
          "https://teamhub.example.test/hub/v0/lora-forge/sandbox/run%2F9/rate",
        ],
      ],
    );

    for (const call of calls) {
      expect(call.init?.credentials).toBe("include");
      const headers = call.init?.headers as Record<string, string>;
      expect(headers.accept).toBe("application/json");
      if (call.init?.body !== undefined) {
        expect(headers["content-type"]).toBe("application/json");
      } else {
        expect(headers["content-type"]).toBeUndefined();
      }
    }
  });

  it("resolves default TeamHub origin, honors custom basePath, and parses API errors", async () => {
    const recorded: {
      readonly url: string;
      readonly credentials: RequestCredentials | undefined;
    }[] = [];
    const defaultClient = createModelArenaForgeClient({
      fetchImpl: async (input, init) => {
        recorded.push({
          url: requestUrlText(input),
          credentials: init?.credentials,
        });
        return Response.json({
          category: "overall",
          totalBattles: 0,
          ratings: [],
          headToHead: [],
        });
      },
    });

    await defaultClient.getScoreboard("overall");
    const expectedOrigin = globalThis.location?.origin ?? "http://localhost";
    expect(recorded).toEqual([
      {
        url: `${expectedOrigin}/v0/local-arena/scoreboard?category=overall`,
        credentials: "include",
      },
    ]);

    const errorClient = createModelArenaForgeClient({
      basePath: "/custom/v1/",
      baseUrl: "https://teamhub.example.test/",
      fetchImpl: async (input, init) => {
        expect(requestUrlText(input)).toBe(
          "https://teamhub.example.test/custom/v1/lora-forge/overview",
        );
        expect(init?.credentials).toBe("include");
        return Response.json(
          {
            error: {
              code: "UNAUTHORIZED",
              message: "Session cookie required",
              request_id: "req_443",
            },
          },
          { status: 401 },
        );
      },
    });

    await expect(errorClient.getLoraForgeOverview()).rejects.toMatchObject({
      name: "ModelArenaForgeApiError",
      status: 401,
      code: "UNAUTHORIZED",
      message: "Session cookie required",
      requestId: "req_443",
    });

    const malformedErrorClient = createModelArenaForgeClient({
      baseUrl: "https://teamhub.example.test",
      fetchImpl: async () =>
        new Response("null", {
          status: 502,
          headers: { "content-type": "application/json" },
        }),
    });
    await expect(
      malformedErrorClient.getLoraForgeOverview(),
    ).rejects.toBeInstanceOf(ModelArenaForgeApiError);
  });

  it("forwards baseUrl from ModelArenaForgePage to the default client with credentials: 'include'", async () => {
    const fetchSpy = vi
      .fn<typeof fetch>()
      .mockResolvedValue(
        Response.json(await createFakeClient().getLoraForgeOverview()),
      );
    vi.stubGlobal("fetch", fetchSpy);
    try {
      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      render(
        <QueryClientProvider client={queryClient}>
          <ModelArenaForgePage
            availableModels={["qwen3-8b-local"]}
            baseUrl="https://teamhub.desktop.test"
            initialTab="lora_forge"
          />
        </QueryClientProvider>,
      );

      await waitFor(() => {
        expect(fetchSpy).toHaveBeenCalledWith(
          "https://teamhub.desktop.test/v0/lora-forge/overview",
          expect.objectContaining({
            credentials: "include",
            method: "GET",
          }),
        );
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("navigates across all four tabs and supports Dismiss and Rollback actions", async () => {
    const client = createFakeClient();
    renderPage(client, "cyber_debate");

    fireEvent.click(screen.getByRole("tab", { name: "Self-Refine Queue" }));
    await waitFor(() => {
      expect(screen.getByText("Deploy Runbook")).toBeInTheDocument();
    });
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    await waitFor(() => {
      expect(client.dismissSelfRefineProposal).toHaveBeenCalledWith(
        "prop-1",
        undefined,
      );
    });

    fireEvent.click(screen.getByRole("tab", { name: "LoRA Forge" }));
    await waitFor(() => {
      expect(screen.getByText("Personal Memory v1")).toBeInTheDocument();
    });
    const v1Row = document.querySelector('[data-lora-adapter="lora-v1"]');
    expect(v1Row).not.toBeNull();
    fireEvent.click(
      within(v1Row as HTMLElement).getByRole("button", { name: "Rollback" }),
    );
    await waitFor(() => {
      expect(client.rollbackAdapter).toHaveBeenCalledWith("qwen3-8b-local");
    });
  });

  it("never fabricates fake local models when none are installed and distinguishes API errors from Gate Blocked or empty lists", async () => {
    const failingClient = createFakeClient({
      getScoreboard: vi
        .fn()
        .mockRejectedValue(new Error("Scoreboard backend unreachable")),
      listSelfRefineProposals: vi
        .fn()
        .mockRejectedValue(new Error("Self-refine backend unreachable")),
      getLoraForgeOverview: vi
        .fn()
        .mockRejectedValue(new Error("LoRA Forge backend unreachable")),
    });

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={queryClient}>
        <ModelArenaForgePage client={failingClient} initialTab="cyber_debate" />
      </QueryClientProvider>,
    );

    // No fake hardcoded models appear in selects, and launch button is disabled.
    expect(screen.queryByText("qwen3-8b-local")).toBeNull();
    expect(screen.queryByText("gemma3-12b-local")).toBeNull();
    expect(screen.queryByText("llama3.3-8b-local")).toBeNull();
    expect(
      screen.getByRole("button", { name: "Start Cyber Debate" }),
    ).toBeDisabled();

    // Blind Battle shows real error + Retry instead of fake empty scoreboard.
    fireEvent.click(screen.getByRole("tab", { name: "Blind Battle" }));
    expect(
      await screen.findByText("Scoreboard backend unreachable"),
    ).toBeVisible();
    expect(
      screen.queryByText(/No voted battles in this category yet/i),
    ).toBeNull();

    // Self-Refine shows real error + Retry instead of fake empty queue.
    fireEvent.click(screen.getByRole("tab", { name: "Self-Refine Queue" }));
    expect(
      await screen.findByText("Self-refine backend unreachable"),
    ).toBeVisible();
    expect(screen.queryByText(/No pending self-refine proposals/i)).toBeNull();

    // LoRA Forge shows real error + Retry instead of false amber "Gate Blocked".
    fireEvent.click(screen.getByRole("tab", { name: "LoRA Forge" }));
    expect(
      await screen.findByText("LoRA Forge backend unreachable"),
    ).toBeVisible();
    expect(screen.queryByText("Gate Blocked")).toBeNull();
  });

  it("localizes built-in personas and idle-gate status badges in zh-CN and exposes pressed states", async () => {
    await setLanguage("zh-CN");
    const baseClient = createFakeClient();
    const mixedGateClient = createFakeClient({
      getLoraForgeOverview: vi.fn(
        async (): Promise<LoraForgeOverviewView> => ({
          ...(await baseClient.getLoraForgeOverview()),
          idleGate: {
            permitted: false,
            checks: [
              { id: "power", passed: true, detail: "AC power" },
              { id: "user_idle", passed: false, detail: "Active 1m ago" },
            ],
            blockingReasons: ["user_idle"],
            evaluatedAt: "2026-12-02T03:00:00Z",
          },
        }),
      ),
    });

    renderPage(mixedGateClient, "cyber_debate");
    expect(
      screen.getByText(zhCN.modelArenaForge.personaSharpPmName),
    ).toBeVisible();
    expect(screen.queryByText("Sharp PM")).toBeNull();

    fireEvent.click(
      screen.getByRole("tab", { name: zhCN.modelArenaForge.tabBlindBattle }),
    );
    const overallFilter = await screen.findByRole("button", {
      name: zhCN.modelArenaForge.battleCategoryOverall,
    });
    expect(overallFilter).toHaveAttribute("aria-pressed", "true");

    // Selecting the same model in both contenders surfaces an inline hint.
    const secondSelect = screen.getByRole("combobox", {
      name: zhCN.modelArenaForge.battleModelSecondLabel,
    });
    fireEvent.click(secondSelect);
    fireEvent.click(
      await waitFor(() =>
        screen.getByRole("option", { name: "qwen3-8b-local" }),
      ),
    );
    expect(
      screen.getByText(zhCN.modelArenaForge.battleSameModelsHint),
    ).toBeVisible();

    fireEvent.click(
      screen.getByRole("tab", { name: zhCN.modelArenaForge.tabLoraForge }),
    );
    expect(
      await screen.findByText(zhCN.modelArenaForge.forgeCheckPassed),
    ).toBeVisible();
    expect(screen.getByText(zhCN.modelArenaForge.forgeCheckHold)).toBeVisible();
    expect(screen.queryByText("OK")).toBeNull();
    expect(screen.queryByText("Hold")).toBeNull();
  });

  it("localizes idle-gate backend details and transport failures in zh-CN", async () => {
    await setLanguage("zh-CN");
    const baseClient = createFakeClient();
    const client = createFakeClient({
      runCyberDebate: vi.fn(async () => {
        throw new Error("Failed to fetch");
      }),
      getLoraForgeOverview: vi.fn(
        async (): Promise<LoraForgeOverviewView> => ({
          ...(await baseClient.getLoraForgeOverview()),
          idleGate: {
            permitted: false,
            checks: [
              { id: "power", passed: true, detail: "Plugged into AC power" },
              {
                id: "idle_slots",
                passed: true,
                detail: "All local inference slots are idle",
              },
              {
                id: "user_idle",
                passed: false,
                detail: "User active (idle 30s < required 300s)",
              },
              {
                id: "thermal",
                passed: true,
                detail: "Thermal nominal (42 C)",
              },
              {
                id: "memory",
                passed: true,
                detail: "12.4 GiB free memory headroom",
              },
            ],
            blockingReasons: ["user_idle"],
            evaluatedAt: "2026-12-02T03:00:00Z",
          },
        }),
      ),
    });

    renderPage(client, "cyber_debate");
    fireEvent.change(
      screen.getByLabelText(zhCN.modelArenaForge.debateTopicLabel),
      { target: { value: "Should we adopt oMLX prefix cache?" } },
    );
    fireEvent.click(
      screen.getByRole("button", { name: zhCN.modelArenaForge.debateStart }),
    );
    expect(
      await screen.findByText(zhCN.modelArenaForge.localInferenceUnavailable),
    ).toBeVisible();

    fireEvent.click(
      screen.getByRole("tab", { name: zhCN.modelArenaForge.tabLoraForge }),
    );
    expect(
      await screen.findByText(zhCN.modelArenaForge.forgeDetailPowerAc),
    ).toBeVisible();
    expect(
      screen.getByText(zhCN.modelArenaForge.forgeDetailSlotsIdle),
    ).toBeVisible();
    const checksGrid = screen.getByTestId("idle-gate-checks-grid");
    expect(checksGrid.className).toContain("lg:grid-cols-3");
    expect(checksGrid.className).toContain("2xl:grid-cols-5");
    expect(checksGrid.className).not.toContain("lg:grid-cols-5");
  });

  it("gives cyber debate persona toggle buttons accessible touch targets and aligns LoRA My Rules copy in zh-CN", async () => {
    await setLanguage("zh-CN");
    const client = createFakeClient();
    renderPage(client, "cyber_debate");

    const personaButtons = Array.from(
      document.querySelectorAll<HTMLButtonElement>("button[data-persona-chip]"),
    );
    expect(personaButtons.length).toBeGreaterThanOrEqual(4);
    for (const button of personaButtons) {
      expect(button).toHaveClass("inline-flex", "min-h-9", "md:min-h-8");
    }
    expect(
      document.querySelectorAll('[data-arena-panel="cyber-debate"] select'),
    ).toHaveLength(0);
    const personaSelects = Array.from(
      document.querySelectorAll<HTMLButtonElement>(
        '[data-arena-panel="cyber-debate"] [role="combobox"]',
      ),
    );
    expect(personaSelects.length).toBeGreaterThanOrEqual(4);
    for (const select of personaSelects) {
      expect(select).toHaveClass("border", "border-border");
    }

    fireEvent.click(
      screen.getByRole("tab", { name: zhCN.modelArenaForge.tabLoraForge }),
    );
    expect(
      await screen.findByText(zhCN.modelArenaForge.forgeSourceRules),
    ).toBeVisible();
    expect(
      document.querySelectorAll('[data-arena-panel="lora-forge"] select'),
    ).toHaveLength(0);
    expect(zhCN.modelArenaForge.forgeSourceRules).toContain(
      zhCN.settings.myRules,
    );
    expect(zhCN.modelArenaForge.forgeSourceRules).not.toContain("My Rules");
  });

  it("renders Town Select comboboxes without hardcoded 24 GB Mac copy in LoRA Forge", async () => {
    const client = createFakeClient();
    renderPage(client, "lora_forge");

    const notice = await screen.findByText(
      /Experimental: idle resource detection is still being refined/i,
    );
    expect(notice).toBeVisible();
    expect(notice.textContent).not.toContain("24 GB");

    const comboboxes = screen.getAllByRole("combobox");
    expect(comboboxes).toHaveLength(4);
    for (const combobox of comboboxes) {
      expect(combobox).toHaveClass("border", "border-border");
    }
    expect(document.querySelectorAll("select")).toHaveLength(0);

    // Selecting DPO format via the Town Select updates the training dataset request.
    const formatSelect = screen.getByRole("combobox", {
      name: "Training Format",
    });
    fireEvent.click(formatSelect);
    fireEvent.click(
      await waitFor(() =>
        screen.getByRole("option", { name: "DPO (Preference Pairs)" }),
      ),
    );
    fireEvent.click(
      screen.getByRole("button", { name: "Rebuild Scrubbed Dataset" }),
    );
    await waitFor(() => {
      expect(client.buildPersonalDataset).toHaveBeenCalledWith(
        expect.objectContaining({ format: "dpo" }),
      );
    });
  });

  it("maps debate divergence personaIds to localized display names in zh-CN", async () => {
    await setLanguage("zh-CN");
    const client = createFakeClient();
    renderPage(client, "cyber_debate");

    fireEvent.change(
      screen.getByLabelText(zhCN.modelArenaForge.debateTopicLabel),
      { target: { value: "Nightly vs weekly personal LoRA" } },
    );
    fireEvent.click(
      screen.getByRole("button", { name: zhCN.modelArenaForge.debateStart }),
    );

    await waitFor(() => {
      expect(document.querySelector("[data-debate-synthesis]")).not.toBeNull();
    });
    const synthesis = document.querySelector(
      "[data-debate-synthesis]",
    ) as HTMLElement;
    expect(
      within(synthesis).getByText(
        `${zhCN.modelArenaForge.personaSharpPmName}:`,
      ),
    ).toBeVisible();
    expect(
      within(synthesis).getByText(
        `${zhCN.modelArenaForge.personaCostControllerName}:`,
      ),
    ).toBeVisible();
    expect(
      within(synthesis).queryByText(/sharp_pm|cost_controller/),
    ).toBeNull();
  });

  it("aligns oMLX models to servedID (pi_model/name) instead of wireID containing '--' (#711)", () => {
    expect(
      resolveLocalArenaModelId({
        id: "mlx-community--Qwen3-8B-4bit",
        name: "mlx-community/Qwen3-8B-4bit",
        pi_model: "localmodels-lib-qwen3/mlx-community/Qwen3-8B-4bit",
        engine: "omlx",
      }),
    ).toBe("mlx-community/Qwen3-8B-4bit");

    expect(
      resolveLocalArenaModelId({
        id: "mlx-community--Qwen3-4B-4bit",
        name: "mlx-community/Qwen3-4B-4bit",
        engine: "omlx",
      }),
    ).toBe("mlx-community/Qwen3-4B-4bit");

    // Non-oMLX engines (e.g. llama.cpp) preserve their model id directly.
    expect(
      resolveLocalArenaModelId({
        id: "qwen3-8b:Q4_K_M",
        name: "Qwen3 8B",
        engine: "llama.cpp",
      }),
    ).toBe("qwen3-8b:Q4_K_M");
  });

  it("integrates the Open Models CTA inside the single info notice banner when no local models are installed", () => {
    const client = createFakeClient();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter initialEntries={["/t/tenant-1/settings/model-arena"]}>
          <Routes>
            <Route
              element={
                <ModelArenaForgePage availableModels={[]} client={client} />
              }
              path="/t/:tenantId/settings/model-arena"
            />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );

    const banner = document.querySelector<HTMLElement>(
      '[data-arena-no-models="true"]',
    );
    expect(banner).not.toBeNull();
    expect(banner).toHaveAttribute("role", "status");
    expect(banner).toHaveClass(
      "flex",
      "items-center",
      "justify-between",
      "border-(--app-card-info-border)",
      "bg-(--app-card-info-surface)",
      "text-(--app-card-info-text)",
    );
    const openModelsLink = within(banner!).getByRole("link", {
      name: "Open Models",
    });
    expect(openModelsLink).toHaveAttribute(
      "href",
      "/t/tenant-1/settings/models",
    );
  });
});
