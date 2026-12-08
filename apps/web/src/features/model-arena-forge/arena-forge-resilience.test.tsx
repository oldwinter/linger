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
});
