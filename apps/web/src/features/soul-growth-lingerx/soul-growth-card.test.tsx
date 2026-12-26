import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import zhShard from "@/i18n/locales/lingerx/soul-growth-lingerx.zh-CN.json";

import { SoulGrowthCard } from "./soul-growth-card";
import type {
  DesktopSoulGrowthBridge,
  SoulGrowthStatusResponse,
} from "./soul-growth-client";
import { soulGrowthMessages } from "./soul-growth.messages";

const DEFAULT_TENANT_ID = "tenant-1";

function setDesktopBridge(bridge: DesktopSoulGrowthBridge | undefined): void {
  const win = window as {
    lingerDesktop?: { soulGrowth?: DesktopSoulGrowthBridge };
  };
  if (bridge === undefined) {
    delete win.lingerDesktop;
  } else {
    win.lingerDesktop = { soulGrowth: bridge };
  }
}

function makeStatus(
  overrides: Partial<SoulGrowthStatusResponse> = {},
): SoulGrowthStatusResponse {
  return {
    tenantId: DEFAULT_TENANT_ID,
    agentId: "anotherme",
    config: { enabled: true, everyDays: 3 },
    traits: [],
    state: {},
    pendingDirectMessages: 0,
    ...overrides,
  };
}

function renderCard(
  props: {
    readonly tenantId?: string;
    readonly agentId?: string;
    readonly context?: "anotherme" | "helper";
    readonly compact?: boolean;
  } = {},
) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <SoulGrowthCard
        agentId={props.agentId ?? "anotherme"}
        compact={props.compact}
        context={props.context ?? "anotherme"}
        tenantId={props.tenantId ?? DEFAULT_TENANT_ID}
      />
    </QueryClientProvider>,
  );
}

afterEach(() => {
  setDesktopBridge(undefined);
  resetLanguageForTest();
});

describe("SoulGrowthCard", () => {
  it("degrades gracefully in plain browser sessions without errors", () => {
    setDesktopBridge(undefined);
    renderCard();
    expect(screen.getByTestId("soul-growth-card")).toBeVisible();
    expect(screen.getByTestId("soul-growth-boundary-note")).toBeVisible();
    expect(screen.getByTestId("soul-growth-browser-fallback")).toBeVisible();
  });

  it("renders empty state, forwards tenantId on bridge calls, triggers Reflect now, and handles added, unchanged, and airgap feedback", async () => {
    const initial = makeStatus({ tenantId: "tenant-x", agentId: "helper-1" });
    const addedStatus = makeStatus({
      tenantId: "tenant-x",
      agentId: "helper-1",
      traits: [
        {
          id: "tr_1",
          date: "2026-12-26",
          text: "Leads with a one-sentence conclusion before details",
          locked: false,
        },
      ],
      state: {
        lastRunAt: new Date().toISOString(),
        outcome: "added",
        trait: "Leads with a one-sentence conclusion before details",
        traitAt: new Date().toISOString(),
      },
    });

    const getStatus = vi.fn(async () => initial);
    const runNow = vi
      .fn<DesktopSoulGrowthBridge["runNow"]>()
      .mockResolvedValueOnce({
        outcome: "added",
        trait: "Leads with a one-sentence conclusion before details",
        status: addedStatus,
      })
      .mockResolvedValueOnce({
        outcome: "unchanged",
        status: addedStatus,
      })
      .mockResolvedValueOnce({
        outcome: "airgap_no_local_model",
        status: {
          ...addedStatus,
          state: { ...addedStatus.state, outcome: "skipped_airgap" },
        },
      });

    const bridge: DesktopSoulGrowthBridge = {
      getStatus,
      updateConfig: vi.fn(async (patch) => ({
        enabled: patch.enabled ?? true,
        everyDays: patch.everyDays ?? 3,
      })),
      runNow,
      deleteTrait: vi.fn(async () => ({ removed: true, status: initial })),
      toggleLockTrait: vi.fn(async () => ({
        locked: true,
        status: addedStatus,
      })),
      restoreReplacedTrait: vi.fn(async () => ({
        restored: false,
        reason: "nothing_to_restore" as const,
        status: addedStatus,
      })),
    };
    setDesktopBridge(bridge);

    renderCard({
      tenantId: "tenant-x",
      agentId: "helper-1",
      context: "helper",
    });
    expect(await screen.findByTestId("soul-growth-empty")).toBeVisible();
    expect(screen.queryByTestId("soul-growth-boundary-note")).toBeNull();
    expect(getStatus).toHaveBeenCalledWith({
      tenantId: "tenant-x",
      agentId: "helper-1",
    });

    // 1. Reflect now -> added + new trait badge.
    fireEvent.click(screen.getByTestId("soul-growth-reflect-now"));
    expect(await screen.findByTestId("soul-growth-feedback")).toHaveTextContent(
      "Added 1 new habit.",
    );
    expect(runNow).toHaveBeenCalledWith({
      tenantId: "tenant-x",
      agentId: "helper-1",
    });
    expect(screen.getByTestId("soul-growth-new-badge")).toBeVisible();
    expect(
      screen.getByText("Leads with a one-sentence conclusion before details"),
    ).toBeVisible();

    // 2. Reflect now -> unchanged.
    fireEvent.click(screen.getByTestId("soul-growth-reflect-now"));
    await waitFor(() => {
      expect(screen.getByTestId("soul-growth-feedback")).toHaveTextContent(
        "Everything feels steady right now",
      );
    });

    // 3. Reflect now -> airgap without local model gentle warning.
    fireEvent.click(screen.getByTestId("soul-growth-reflect-now"));
    await waitFor(() => {
      expect(screen.getByTestId("soul-growth-feedback")).toHaveTextContent(
        "Air-gapped mode is on and no local model is running",
      );
    });
  });

  it("supports toggle auto-grow, lock/unlock, delete with named a11y labels, and restore replaced habit", async () => {
    let current = makeStatus({
      agentId: "anotherme",
      traits: [
        {
          id: "tr_a",
          date: "2026-12-20",
          text: "Uses bullet points for multi-step plans",
          locked: false,
        },
        {
          id: "tr_b",
          date: "2026-12-25",
          text: "Keeps follow-up prompts brief",
          locked: true,
        },
      ],
      state: {
        lastRunAt: new Date().toISOString(),
        outcome: "replaced",
        trait: "Uses bullet points for multi-step plans",
        traitAt: new Date().toISOString(),
        replacedTrait: "Writes short narrative checklists",
        replacedAt: "2026-12-10",
      },
    });

    const bridge: DesktopSoulGrowthBridge = {
      getStatus: vi.fn(async () => current),
      updateConfig: vi.fn(async (patch) => {
        current = {
          ...current,
          config: {
            enabled: patch.enabled ?? current.config.enabled,
            everyDays: patch.everyDays ?? current.config.everyDays,
          },
        };
        return current.config;
      }),
      runNow: vi.fn(async () => ({
        outcome: "unchanged" as const,
        status: current,
      })),
      toggleLockTrait: vi.fn(async ({ traitId }) => {
        current = {
          ...current,
          traits: current.traits.map((item) =>
            item.id === traitId ? { ...item, locked: !item.locked } : item,
          ),
        };
        const updated = current.traits.find((item) => item.id === traitId);
        return { locked: updated?.locked, status: current };
      }),
      deleteTrait: vi.fn(async ({ traitId }) => {
        current = {
          ...current,
          traits: current.traits.filter((item) => item.id !== traitId),
        };
        return { removed: true, status: current };
      }),
      restoreReplacedTrait: vi.fn(async () => {
        current = {
          ...current,
          traits: [
            {
              id: "tr_restored",
              date: "2026-12-10",
              text: "Writes short narrative checklists",
              locked: false,
            },
            ...current.traits.filter((item) => item.id !== "tr_a"),
          ],
          state: {
            lastRunAt: current.state.lastRunAt,
            outcome: "replaced",
            trait: "Writes short narrative checklists",
          },
        };
        return { restored: true, status: current };
      }),
    };
    setDesktopBridge(bridge);

    renderCard({ agentId: "anotherme", context: "anotherme" });
    await screen.findByTestId("soul-growth-trait-list");

    // Auto-grow switch toggles cleanly.
    const toggle = screen.getByTestId("soul-growth-enabled-switch");
    expect(toggle).toHaveAttribute("aria-checked", "true");
    fireEvent.click(toggle);
    await waitFor(() => {
      expect(toggle).toHaveAttribute("aria-checked", "false");
    });

    // Named a11y labels for lock/unlock/delete buttons & voice-risk guard on delete.
    const lockBtn = screen.getByRole("button", {
      name: "Lock this habit: Uses bullet points for multi-step plans",
    });
    const deleteBtn = screen.getByRole("button", {
      name: "Delete this habit: Keeps follow-up prompts brief",
    });
    expect(deleteBtn).toHaveAttribute("data-voice-risk", "never");

    fireEvent.click(lockBtn);
    await waitFor(() => {
      expect(
        screen.getByRole("button", {
          name: "Unlock this habit: Uses bullet points for multi-step plans",
        }),
      ).toBeVisible();
    });

    // Replaced footnote expands and restores previous habit.
    expect(screen.getByTestId("soul-growth-replaced-footnote")).toBeVisible();
    fireEvent.click(screen.getByTestId("soul-growth-restore-replaced"));
    await waitFor(() => {
      expect(
        screen.getByText("Writes short narrative checklists"),
      ).toBeVisible();
    });
    expect(screen.queryByTestId("soul-growth-replaced-footnote")).toBeNull();

    // Delete removes the targeted trait.
    fireEvent.click(deleteBtn);
    await waitFor(() => {
      expect(screen.queryByText("Keeps follow-up prompts brief")).toBeNull();
    });
  });

  it("keeps zh-CN shard complete and free of developer jargon", async () => {
    await setLanguage("zh-CN");
    const zhEntries = zhShard.soulGrowthLingerx;
    const messageKeys = Object.keys(soulGrowthMessages).sort();
    expect(Object.keys(zhEntries).sort()).toEqual(messageKeys);

    const forbiddenJargon =
      /\b(?:SQL|IPC|JSON|Markdown|Prompt\s*Cache|LLM|Token|API|sidecar|Routine)\b/iu;
    for (const [key, value] of Object.entries(zhEntries)) {
      expect(
        forbiddenJargon.test(value),
        `Found developer jargon in zh-CN key "${key}": ${value}`,
      ).toBe(false);
    }

    setDesktopBridge({
      getStatus: vi.fn(async () => makeStatus()),
      updateConfig: vi.fn(async () => ({ enabled: true, everyDays: 3 })),
      runNow: vi.fn(async () => ({
        outcome: "unchanged" as const,
        status: makeStatus(),
      })),
      deleteTrait: vi.fn(async () => ({
        removed: false,
        status: makeStatus(),
      })),
      toggleLockTrait: vi.fn(async () => ({ status: makeStatus() })),
      restoreReplacedTrait: vi.fn(async () => ({
        restored: false,
        status: makeStatus(),
      })),
    });

    renderCard({ agentId: "anotherme", context: "anotherme" });
    expect(await screen.findByText(zhEntries.cardTitle)).toBeVisible();
    expect(await screen.findByText(zhEntries.reflectNowAction)).toBeVisible();
  });
});

it("keeps late reflection replies and retry feedback on the initiating assistant", async () => {
  const cache = new QueryClient();
  const first = makeStatus({
    agentId: "alpha",
    traits: [
      { id: "one", locked: false, text: "Alpha habit", date: "2026-12-25" },
    ],
  });
  type Reply = Awaited<ReturnType<DesktopSoulGrowthBridge["runNow"]>>;
  let resolveLate!: (result: Reply) => void;
  const late = new Promise<Reply>((resolve) => {
    resolveLate = resolve;
  });
  const runNow = vi
    .fn<DesktopSoulGrowthBridge["runNow"]>()
    .mockReturnValueOnce(late)
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValueOnce({
      outcome: "unchanged",
      status: makeStatus({ agentId: "beta" }),
    });
  setDesktopBridge({
    getStatus: async ({ agentId }) => makeStatus({ agentId }),
    runNow,
    updateConfig: vi.fn(),
    deleteTrait: vi.fn(),
    toggleLockTrait: vi.fn(),
    restoreReplacedTrait: vi.fn(),
  });
  const card = (agentId: string) => (
    <QueryClientProvider client={cache}>
      <SoulGrowthCard tenantId={DEFAULT_TENANT_ID} agentId={agentId} />
    </QueryClientProvider>
  );
  const { rerender } = render(card("alpha"));
  fireEvent.click(await screen.findByTestId("soul-growth-reflect-now"));
  await waitFor(() => expect(runNow).toHaveBeenCalledTimes(1));
  rerender(card("beta"));
  await screen.findByTestId("soul-growth-empty");
  resolveLate({ outcome: "added", status: first });
  await waitFor(() =>
    expect(screen.getByTestId("soul-growth-reflect-now")).toBeEnabled(),
  );
  await waitFor(() =>
    expect(
      cache.getQueryData(["soul-growth-lingerx", DEFAULT_TENANT_ID, "alpha"]),
    ).toEqual(first),
  );
  expect(screen.queryByText("Alpha habit")).toBeNull();
  expect(screen.queryByTestId("soul-growth-feedback")).toBeNull();
  fireEvent.click(screen.getByTestId("soul-growth-reflect-now"));
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "Could not complete reflection",
  );
  fireEvent.click(screen.getByTestId("soul-growth-reflect-now"));
  await waitFor(() =>
    expect(screen.getByTestId("soul-growth-feedback")).toHaveTextContent(
      "Everything feels steady",
    ),
  );
});
