import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { translate } from "@/i18n/language";

import type { ModelArenaForgeClient } from "./api";
import { BlindBattlePanel } from "./blind-battle-panel";
import { formatIdleGateCheckDetail } from "./formatters";
import { LoraForgePanel } from "./lora-forge-panel";

function makeStubClient(
  overrides: Partial<ModelArenaForgeClient> = {},
): ModelArenaForgeClient {
  return {
    activateAdapter: vi.fn(),
    buildPersonalDataset: vi.fn(),
    cancelLoraTraining: vi.fn(),
    dismissSelfRefineProposal: vi.fn(),
    getLoraForgeOverview: vi.fn(),
    getScoreboard: vi.fn(),
    listSelfRefineProposals: vi.fn(),
    rateSandboxPrompt: vi.fn(),
    rollbackAdapter: vi.fn(),
    runCyberDebate: vi.fn(),
    runSandboxComparison: vi.fn(),
    runSelfRefinePass: vi.fn(),
    startBlindBattle: vi.fn(),
    startLoraTraining: vi.fn(),
    submitBattleVote: vi.fn(),
    acceptSelfRefineProposal: vi.fn(),
    ...overrides,
  };
}

function makeQueryClient() {
  return new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
}

afterEach(() => {
  cleanup();
});

describe("model-arena-forge chaos resilience (#593)", () => {
  it("renders BlindBattlePanel empty state when scoreboard payload omits ratings and headToHead", async () => {
    const client = makeStubClient({
      getScoreboard: vi.fn().mockResolvedValue({}),
    });

    render(
      <QueryClientProvider client={makeQueryClient()}>
        <BlindBattlePanel
          availableModels={["qwen3-8b", "gemma3-12b"]}
          client={client}
        />
      </QueryClientProvider>,
    );

    expect(
      await screen.findByText(/No voted battles in this category yet/i),
    ).toBeVisible();
  });

  it("renders BlindBattlePanel ratings cleanly when headToHead is null", async () => {
    const client = makeStubClient({
      getScoreboard: vi.fn().mockResolvedValue({
        category: "overall",
        headToHead: null,
        ratings: [
          {
            bothBad: 0,
            losses: 1,
            modelId: "qwen3-8b",
            rating: 1210,
            ties: 0,
            winRate: 0.75,
            wins: 3,
          },
        ],
      }),
    });

    render(
      <QueryClientProvider client={makeQueryClient()}>
        <BlindBattlePanel
          availableModels={["qwen3-8b", "gemma3-12b"]}
          client={client}
        />
      </QueryClientProvider>,
    );

    expect(await screen.findByText("1210")).toBeVisible();
  });

  it("renders LoraForgePanel safely when idleGate.checks is null or contains an unknown check id", async () => {
    const nullChecksClient = makeStubClient({
      getLoraForgeOverview: vi.fn().mockResolvedValue({
        adapters: null,
        idleGate: { checks: null, ready: false },
      }),
    });

    const first = render(
      <QueryClientProvider client={makeQueryClient()}>
        <LoraForgePanel
          availableModels={["qwen3-8b"]}
          client={nullChecksClient}
        />
      </QueryClientProvider>,
    );

    expect(
      await screen.findByTestId("idle-gate-checks-grid"),
    ).toBeInTheDocument();
    first.unmount();

    const unknownCheckClient = makeStubClient({
      getLoraForgeOverview: vi.fn().mockResolvedValue({
        adapters: [],
        idleGate: {
          checks: [
            {
              detail: "Neural engine free",
              id: "npu_headroom" as never,
              passed: true,
            },
          ],
          ready: true,
        },
      }),
    });

    render(
      <QueryClientProvider client={makeQueryClient()}>
        <LoraForgePanel
          availableModels={["qwen3-8b"]}
          client={unknownCheckClient}
        />
      </QueryClientProvider>,
    );

    expect(await screen.findByText("npu_headroom")).toBeVisible();
    expect(screen.getByText("Neural engine free")).toBeVisible();
    expect(
      formatIdleGateCheckDetail(
        { detail: null as never, id: "npu_headroom" as never, passed: false },
        translate,
      ),
    ).toBe("");
  });

  it("never leaks {trainCount} or {count} when backend nests datasetProvenance and omits zero byCategory keys", async () => {
    const client = makeStubClient({
      getLoraForgeOverview: vi.fn().mockResolvedValue({
        idleGate: { checks: [], permitted: false, blockingReasons: [] },
        latestDataset: {
          datasetId: "ds-sparse",
          format: "sft",
          trainCount: 256,
          evalCount: 28,
          sourceCounts: {
            wiki: 200,
            pocket_note: 56,
            my_rules: 0,
            blind_battle: 0,
          },
          totalRedactions: 8,
          byCategory: { email: 6, phone: 2 },
          createdAt: "2026-12-09T05:30:00Z",
        },
        activeJob: null,
        adapters: [
          {
            id: "adapter-nested",
            version: 3,
            name: "tone-v3",
            backend: "mlx",
            baseModelId: "qwen3.5-9b-q4",
            weightsPath: "lora-forge/adapters/v3/adapters.safetensors",
            datasetProvenance: {
              datasetId: "ds-sparse",
              format: "sft",
              trainCount: 256,
              evalCount: 28,
              totalRedactions: 8,
            },
            finalTrainLoss: 0.345,
            totalSteps: 120,
            createdAt: "2026-12-09T04:00:00Z",
            status: "ready",
            active: true,
          },
        ],
      }),
    });

    const { container } = render(
      <QueryClientProvider client={makeQueryClient()}>
        <LoraForgePanel availableModels={["qwen3.5-9b-q4"]} client={client} />
      </QueryClientProvider>,
    );

    expect(await screen.findByText("tone-v3")).toBeVisible();
    const text = container.textContent ?? "";
    expect(text).toContain("256");
    expect(text).not.toContain("{trainCount}");
    expect(text).not.toContain("{count}");
  });
});
