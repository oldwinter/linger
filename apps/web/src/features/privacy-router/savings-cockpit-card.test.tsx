import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { ModelPricingRate, SavingsCockpitSnapshot } from "./api";
import {
  formatTokenVolume,
  formatUsdAmount,
  SavingsCockpitCard,
} from "./savings-cockpit-card";

afterEach(cleanup);

const pricingModels: readonly ModelPricingRate[] = [
  {
    modelId: "claude-sonnet-4-5",
    displayName: "Claude Sonnet 4.5",
    inputUsdPerMillion: 3,
    outputUsdPerMillion: 15,
  },
  {
    modelId: "claude-opus-4-1",
    displayName: "Claude Opus 4.1",
    inputUsdPerMillion: 15,
    outputUsdPerMillion: 75,
  },
];

function sampleSnapshot(): SavingsCockpitSnapshot {
  return {
    monthKey: "2026-12",
    referenceModelId: "claude-sonnet-4-5",
    month_saved_usd: 42.75,
    total_saved_tokens: 6_450_000,
    local_offload_ratio_pct: 82.5,
    month_cloud_spent_usd: 8.1,
    total_local_calls: 120,
    total_cloud_calls: 18,
    total_escalated_calls: 4,
    per_task: [
      {
        taskKind: "background_memory",
        localCalls: 70,
        cloudCalls: 0,
        escalatedCalls: 0,
        localInputTokens: 3_500_000,
        localOutputTokens: 500_000,
        cloudInputTokens: 0,
        cloudOutputTokens: 0,
        savedUsd: 26.25,
        cloudSpentUsd: 0,
      },
      {
        taskKind: "interactive_chat",
        localCalls: 50,
        cloudCalls: 18,
        escalatedCalls: 4,
        localInputTokens: 2_000_000,
        localOutputTokens: 450_000,
        cloudInputTokens: 600_000,
        cloudOutputTokens: 200_000,
        savedUsd: 16.5,
        cloudSpentUsd: 8.1,
      },
    ],
    updated_at: "2026-12-02T16:00:00Z",
  };
}

describe("SavingsCockpitCard", () => {
  it("formats USD and token volumes cleanly", () => {
    expect(formatUsdAmount(42.75)).toBe("$42.75");
    expect(formatTokenVolume(6_450_000)).toBe("6.45M tokens");
    expect(formatTokenVolume(42_500)).toBe("42.5K tokens");
    expect(formatTokenVolume(420)).toBe("420 tokens");
  });

  it("renders savings hero metrics, local/cloud split bar, workload table, and model selector", async () => {
    const onSelectReferenceModel = vi.fn();
    render(
      <SavingsCockpitCard
        onSelectReferenceModel={onSelectReferenceModel}
        pricingModels={pricingModels}
        snapshot={sampleSnapshot()}
      />,
    );

    expect(screen.getByText("$42.75")).toBeInTheDocument();
    const tokensBadge = screen.getByText("6.45M tokens offloaded locally");
    expect(tokensBadge).toBeInTheDocument();
    expect(tokensBadge).toHaveClass("town-badge", "town-badge-success");
    expect(screen.getByText("Local 82.5%")).toBeInTheDocument();
    expect(screen.getByText("Cloud 17.5%")).toBeInTheDocument();

    const bar = document.querySelector<HTMLElement>("[data-savings-local-bar]");
    expect(bar?.style.width).toBe("82.5%");
    const cloudBar = document.querySelector<HTMLElement>(
      "[data-savings-cloud-bar]",
    );
    expect(cloudBar?.style.width).toBe("17.5%");

    const table = document.querySelector("[data-savings-breakdown-table]");
    expect(table).toHaveTextContent("Background memory");
    expect(table).toHaveTextContent("100% local");
    expect(table).toHaveTextContent("$26.25");
    expect(table).toHaveTextContent("Interactive chat");
    expect(table).toHaveTextContent("74% local");
    expect(table).toHaveTextContent("$16.50");
    expect(
      document.querySelector('[data-savings-workload-bar="background_memory"]'),
    ).toHaveAttribute("aria-valuenow", "100");
    expect(
      document.querySelector('[data-savings-workload-bar="interactive_chat"]'),
    ).toHaveAttribute("aria-valuenow", "74");

    const selector = screen.getByRole("combobox", {
      name: "Select reference cloud pricing model",
    });
    fireEvent.click(selector);
    const opus = await waitFor(() =>
      screen.getByRole("option", { name: "Claude Opus 4.1" }),
    );
    fireEvent.click(opus);
    expect(onSelectReferenceModel).toHaveBeenCalledWith("claude-opus-4-1");
  });

  it("shows empty breakdown state and 0%/0% offload split when no calls exist yet", () => {
    render(
      <SavingsCockpitCard
        pricingModels={pricingModels}
        snapshot={{
          ...sampleSnapshot(),
          month_saved_usd: 0,
          total_saved_tokens: 0,
          local_offload_ratio_pct: 0,
          total_local_calls: 0,
          total_cloud_calls: 0,
          total_escalated_calls: 0,
          per_task: [],
        }}
      />,
    );

    expect(
      screen.getByText(/No model calls recorded yet for this month/i),
    ).toBeInTheDocument();
    expect(screen.getByText("Local 0%")).toBeInTheDocument();
    expect(screen.getByText("Cloud 0%")).toBeInTheDocument();
    expect(screen.queryByText("Cloud 100%")).toBeNull();
  });

  it("handles null per_task arrays and unknown forward-added taskKind enums cleanly (#607)", () => {
    const { rerender } = render(
      <SavingsCockpitCard
        pricingModels={pricingModels}
        snapshot={{
          ...sampleSnapshot(),
          per_task: null as unknown as SavingsCockpitSnapshot["per_task"],
        }}
      />,
    );
    expect(
      screen.getByText(/No model calls recorded yet for this month/i),
    ).toBeInTheDocument();

    rerender(
      <SavingsCockpitCard
        pricingModels={pricingModels}
        snapshot={{
          ...sampleSnapshot(),
          per_task: [
            {
              ...sampleSnapshot().per_task[0]!,
              taskKind: "voice_synthesis" as never,
            },
          ],
        }}
      />,
    );
    expect(screen.getByText("voice synthesis")).toBeInTheDocument();
  });

  it("handles undefined or null pricingModels without crashing and renders responsive stacked mobile table cells (#668, #669)", () => {
    const onSelectReferenceModel = vi.fn();
    render(
      <SavingsCockpitCard
        onSelectReferenceModel={onSelectReferenceModel}
        pricingModels={undefined as unknown as readonly ModelPricingRate[]}
        snapshot={sampleSnapshot()}
      />,
    );

    expect(screen.getByText("$42.75")).toBeInTheDocument();
    expect(
      screen.queryByRole("combobox", {
        name: "Select reference cloud pricing model",
      }),
    ).toBeNull();

    const table = document.querySelector<HTMLElement>(
      "[data-savings-breakdown-table]",
    );
    expect(table?.className).toContain("block");
    expect(table?.className).toContain("sm:table");
    const firstRow = table?.querySelector("tbody tr");
    expect(firstRow?.className).toContain("grid-cols-2");
    expect(firstRow?.className).toContain("sm:table-row");
  });

  it("renders a visible fallback label when referenceModelId does not match pricingModels and hides select for malformed options", () => {
    const { rerender } = render(
      <SavingsCockpitCard
        onSelectReferenceModel={vi.fn()}
        pricingModels={pricingModels}
        snapshot={{
          ...sampleSnapshot(),
          referenceModelId: "claude-3-7-legacy",
        }}
      />,
    );

    const selector = screen.getByRole("combobox", {
      name: "Select reference cloud pricing model",
    });
    expect(selector.textContent?.trim()).toBe("claude-3-7-legacy");

    rerender(
      <SavingsCockpitCard
        onSelectReferenceModel={vi.fn()}
        pricingModels={[
          {
            modelId: "",
            displayName: "",
            inputUsdPerMillion: 0,
            outputUsdPerMillion: 0,
          },
        ]}
        snapshot={sampleSnapshot()}
      />,
    );
    expect(
      screen.queryByRole("combobox", {
        name: "Select reference cloud pricing model",
      }),
    ).toBeNull();
  });
});
