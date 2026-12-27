import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import zhShard from "@/i18n/locales/lingerx/soul-growth-lingerx.zh-CN.json";

import { SoulGrowthCard } from "./soul-growth-card";
import type {
  DesktopSoulGrowthBridge,
  SoulGrowthRunNowResponse,
  SoulGrowthStatusResponse,
} from "./soul-growth-client";
import {
  hasRecentSoulGrowthTrait,
  normalizeSoulGrowthStatus,
  soulGrowthQueryKey,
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

describe("reflection reply ordering", () => {
  type Status = SoulGrowthStatusResponse;
  type Config = Status["config"];

  function pending<T>() {
    let resolve!: (value: T) => void;
    let reject!: (error: Error) => void;
    const promise = new Promise<T>((ok, fail) => {
      resolve = ok;
      reject = fail;
    });
    return { promise, resolve, reject };
  }

  function setup(overrides: Partial<DesktopSoulGrowthBridge>) {
    const cache = new QueryClient();
    setDesktopBridge({
      getStatus: async (scope) => makeStatus(scope),
      updateConfig: vi.fn(),
      runNow: vi.fn(),
      deleteTrait: vi.fn(),
      toggleLockTrait: vi.fn(),
      restoreReplacedTrait: vi.fn(),
      ...overrides,
    });
    const card = (agentId: string, tenantId = DEFAULT_TENANT_ID) => (
      <QueryClientProvider client={cache}>
        <SoulGrowthCard tenantId={tenantId} agentId={agentId} />
      </QueryClientProvider>
    );
    const view = render(card("alpha"));
    return {
      cache,
      change: (agentId: string, tenantId?: string) =>
        view.rerender(card(agentId, tenantId)),
      toggle: async () => fireEvent.click(await screen.findByRole("switch")),
      reflect: async () =>
        fireEvent.click(await screen.findByTestId("soul-growth-reflect-now")),
      settled: () => waitFor(() => expect(cache.isMutating()).toBe(0)),
    };
  }

  const disabled = { enabled: false, everyDays: 3 };
  const alpha = soulGrowthQueryKey(DEFAULT_TENANT_ID, "alpha");

  it("keeps a saved toggle when an earlier refresh finishes", async () => {
    const old = pending<Status>();
    const getStatus = vi
      .fn<DesktopSoulGrowthBridge["getStatus"]>()
      .mockResolvedValueOnce(makeStatus({ agentId: "alpha" }))
      .mockReturnValueOnce(old.promise);
    const { cache, toggle, settled } = setup({
      getStatus,
      updateConfig: async () => disabled,
    });
    await screen.findByRole("switch");
    const refresh = cache.refetchQueries({ queryKey: alpha });
    expect(getStatus).toHaveBeenCalledTimes(2);
    await toggle();
    await settled();
    old.resolve(makeStatus({ agentId: "alpha" }));
    await refresh;
    expect(cache.getQueryData<Status>(alpha)?.config).toEqual(disabled);
    expect(await screen.findByRole("switch", { checked: false })).toBeEnabled();
  });

  it("restarts another assistant's pending first read after a config save", async () => {
    const save = pending<Config>();
    const old = pending<Status>();
    const getStatus = vi
      .fn<DesktopSoulGrowthBridge["getStatus"]>()
      .mockResolvedValueOnce(makeStatus({ agentId: "alpha" }))
      .mockReturnValueOnce(old.promise)
      .mockResolvedValueOnce(makeStatus({ agentId: "beta", config: disabled }));
    const { change, toggle, settled } = setup({
      getStatus,
      updateConfig: () => save.promise,
    });
    await toggle();
    change("beta");
    await waitFor(() => expect(getStatus).toHaveBeenCalledTimes(2));
    save.resolve(disabled);
    await settled();
    old.resolve(makeStatus({ agentId: "beta" }));
    expect(await screen.findByRole("switch", { checked: false })).toBeEnabled();
    expect(getStatus).toHaveBeenCalledTimes(3);
  });

  it("keeps the newer reflection after switching away and back", async () => {
    const old = pending<SoulGrowthRunNowResponse>();
    const habit = (text: string) =>
      makeStatus({
        agentId: "alpha",
        traits: [{ id: "one", locked: false, text, date: "2026-12-25" }],
      });
    let current = makeStatus({ agentId: "alpha" });
    const runNow = vi
      .fn<DesktopSoulGrowthBridge["runNow"]>()
      .mockReturnValueOnce(old.promise)
      .mockImplementationOnce(async () => {
        current = habit("New habit");
        return { outcome: "added", status: current };
      });
    const { cache, change, reflect, settled } = setup({
      getStatus: async (scope) =>
        scope.agentId === "alpha" ? current : makeStatus(scope),
      runNow,
    });
    await reflect();
    await waitFor(() => expect(runNow).toHaveBeenCalledOnce());
    change("beta");
    await screen.findByRole("switch");
    change("alpha");
    await reflect();
    await screen.findByText("New habit");
    old.resolve({ outcome: "added", status: habit("Old habit") });
    await settled();
    expect(cache.getQueryData<Status>(alpha)?.traits).toEqual(current.traits);
    expect(screen.getByText("New habit")).toBeVisible();
  });

  it("reconciles a delayed reflection with config saved on another assistant", async () => {
    const old = pending<SoulGrowthRunNowResponse>();
    const reflected = makeStatus({
      agentId: "alpha",
      traits: [
        {
          id: "one",
          locked: false,
          text: "Short summaries",
          date: "2026-12-25",
        },
      ],
    });
    let saved = false;
    const { change, reflect, toggle, cache, settled } = setup({
      getStatus: async (scope) =>
        saved ? { ...reflected, config: disabled } : makeStatus(scope),
      runNow: () => old.promise,
      updateConfig: async () => {
        saved = true;
        return disabled;
      },
    });
    await reflect();
    change("beta");
    await toggle();
    await waitFor(() =>
      expect(cache.getQueryData<Status>(alpha)?.config).toEqual(disabled),
    );
    old.resolve({ outcome: "added", status: reflected });
    await settled();
    change("alpha");
    expect(await screen.findByText("Short summaries")).toBeVisible();
    expect(screen.getByRole("switch")).not.toBeChecked();
  });

  it("queues cadence after a toggle in the same tenant", async () => {
    const save = pending<Config>();
    const updateConfig = vi
      .fn<DesktopSoulGrowthBridge["updateConfig"]>()
      .mockReturnValueOnce(save.promise)
      .mockResolvedValueOnce({ ...disabled, everyDays: 7 });
    const { change, toggle, cache, settled } = setup({ updateConfig });
    await toggle();
    await waitFor(() => expect(updateConfig).toHaveBeenCalledOnce());
    change("beta");
    fireEvent.click(await screen.findByRole("combobox"));
    fireEvent.click(
      await screen.findByRole("option", { name: "Every 7 days" }),
    );
    await waitFor(() => expect(cache.isMutating()).toBe(2));
    expect(updateConfig).toHaveBeenCalledOnce();
    save.resolve(disabled);
    await settled();
    expect(updateConfig).toHaveBeenLastCalledWith({
      tenantId: DEFAULT_TENANT_ID,
      everyDays: 7,
    });
    expect(cache.getQueryData<Status>(alpha)?.config).toEqual({
      ...disabled,
      everyDays: 7,
    });
  });

  it.each(["saved", "failed"])(
    "recomputes a queued toggle after the first save %s",
    async (result) => {
      const save = pending<Config>();
      const updateConfig = vi
        .fn<DesktopSoulGrowthBridge["updateConfig"]>()
        .mockReturnValueOnce(save.promise)
        .mockImplementationOnce(async ({ enabled }) => ({
          enabled: enabled!,
          everyDays: 3,
        }));
      const { change, toggle, cache, settled } = setup({ updateConfig });
      await toggle();
      await waitFor(() => expect(updateConfig).toHaveBeenCalledOnce());
      change("beta");
      await toggle();
      await waitFor(() => expect(cache.isMutating()).toBe(2));
      expect(updateConfig).toHaveBeenCalledOnce();
      if (result === "saved") save.resolve(disabled);
      else save.reject(new Error("offline"));
      await settled();
      expect(updateConfig).toHaveBeenLastCalledWith({
        tenantId: DEFAULT_TENANT_ID,
        enabled: result === "saved",
      });
      expect(
        await screen.findByRole("switch", { checked: result === "saved" }),
      ).toBeEnabled();
    },
  );

  it("allows an independent tenant to save and drops unsent work on leaving a card", async () => {
    const save = pending<Config>();
    const updateConfig = vi
      .fn<DesktopSoulGrowthBridge["updateConfig"]>()
      .mockReturnValueOnce(save.promise)
      .mockResolvedValue(disabled);
    const { change, cache, toggle, settled } = setup({ updateConfig });
    await toggle();
    await waitFor(() => expect(updateConfig).toHaveBeenCalledOnce());
    change("beta");
    await toggle();
    await waitFor(() => expect(cache.isMutating()).toBe(2));
    change("alpha", "tenant-2");
    await toggle();
    await screen.findByRole("switch", { checked: false });
    save.resolve({ enabled: true, everyDays: 7 });
    await settled();
    expect(updateConfig.mock.calls).toEqual([
      [{ tenantId: DEFAULT_TENANT_ID, enabled: false }],
      [{ tenantId: "tenant-2", enabled: false }],
    ]);
    expect(
      cache.getQueryData<Status>(soulGrowthQueryKey("tenant-2", "alpha"))
        ?.config,
    ).toEqual(disabled);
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

describe("SoulGrowthCard payload resilience", () => {
  it("normalizes null or missing state, config, and traits safely", () => {
    expect(normalizeSoulGrowthStatus(null)).toBeNull();
    expect(normalizeSoulGrowthStatus("invalid")).toBeNull();

    const normalized = normalizeSoulGrowthStatus(
      {
        tenantId: "tenant-1",
        agentId: "anotherme",
        config: null,
        state: null,
        traits: [
          null,
          { id: "", text: "missing id" },
          { id: "tr_ok", text: "Keeps plans concise", locked: true },
        ],
        pendingDirectMessages: Number.NaN,
      },
      { tenantId: "tenant-fallback", agentId: "fallback" },
    );

    expect(normalized).toEqual({
      tenantId: "tenant-1",
      agentId: "anotherme",
      config: { enabled: true, everyDays: 3 },
      traits: [
        { id: "tr_ok", date: "", text: "Keeps plans concise", locked: true },
      ],
      state: {},
      pendingDirectMessages: 0,
    });

    expect(
      hasRecentSoulGrowthTrait({
        ...makeStatus(),
        state: null as unknown as SoulGrowthStatusResponse["state"],
      }),
    ).toBe(false);
    expect(
      hasRecentSoulGrowthTrait(
        makeStatus({
          state: {
            outcome:
              "deferred_budget" as unknown as SoulGrowthStatusResponse["state"]["outcome"],
            traitAt: new Date().toISOString(),
          },
        }),
      ),
    ).toBe(false);
  });

  it.each([
    "deferred_budget",
    "insufficient_messages",
    "toString",
    "__proto__",
  ])(
    "renders gracefully without crashing on unknown forward outcome %s",
    async (unknownOutcome) => {
      const statusWithUnknownOutcome = makeStatus({
        traits: [
          {
            id: "tr_1",
            date: "2026-12-26",
            text: "Prefers concise summaries",
            locked: false,
          },
        ],
        state: {
          lastRunAt: "2026-12-26T10:00:00.000Z",
          outcome:
            unknownOutcome as unknown as SoulGrowthStatusResponse["state"]["outcome"],
        },
      });

      setDesktopBridge({
        getStatus: vi.fn(async () => statusWithUnknownOutcome),
        updateConfig: vi.fn(async () => ({ enabled: true, everyDays: 3 })),
        runNow: vi.fn(async () => ({
          outcome: "unchanged" as const,
          status: statusWithUnknownOutcome,
        })),
        deleteTrait: vi.fn(async () => ({
          removed: false,
          status: statusWithUnknownOutcome,
        })),
        toggleLockTrait: vi.fn(async () => ({
          status: statusWithUnknownOutcome,
        })),
        restoreReplacedTrait: vi.fn(async () => ({
          restored: false,
          status: statusWithUnknownOutcome,
        })),
      });

      renderCard({ agentId: "anotherme", context: "anotherme" });
      expect(
        await screen.findByText("Prefers concise summaries"),
      ).toBeVisible();
      expect(screen.getByTestId("soul-growth-footer")).toBeVisible();
      expect(screen.queryByTestId("soul-growth-outcome")).toBeNull();
    },
  );

  it("renders and toggles cleanly when bridge returns null state and null config", async () => {
    const updateConfig = vi.fn<DesktopSoulGrowthBridge["updateConfig"]>(
      async (patch) => ({
        enabled: patch.enabled ?? false,
        everyDays: patch.everyDays ?? 3,
      }),
    );

    setDesktopBridge({
      getStatus: vi.fn(
        async () =>
          ({
            tenantId: DEFAULT_TENANT_ID,
            agentId: "anotherme",
            config: null,
            traits: null,
            state: null,
            pendingDirectMessages: 0,
          }) as unknown as SoulGrowthStatusResponse,
      ),
      updateConfig,
      runNow: vi.fn(
        async () =>
          ({
            outcome: "deferred_budget",
            status: {
              tenantId: DEFAULT_TENANT_ID,
              agentId: "anotherme",
              config: null,
              traits: [],
              state: { outcome: "deferred_budget" },
              pendingDirectMessages: 0,
            },
          }) as unknown as SoulGrowthRunNowResponse,
      ),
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
    expect(await screen.findByTestId("soul-growth-empty")).toBeVisible();

    const toggle = screen.getByTestId("soul-growth-enabled-switch");
    expect(toggle).toHaveAttribute("aria-checked", "true");
    fireEvent.click(toggle);
    await waitFor(() => {
      expect(updateConfig).toHaveBeenCalledWith({
        tenantId: DEFAULT_TENANT_ID,
        enabled: false,
      });
      expect(toggle).toHaveAttribute("aria-checked", "false");
    });

    fireEvent.click(screen.getByTestId("soul-growth-reflect-now"));
    expect(await screen.findByTestId("soul-growth-feedback")).toBeVisible();
    expect(screen.queryByTestId("soul-growth-outcome")).toBeNull();
  });

  it("shows the load-error fallback when bridge returns a non-object status", async () => {
    setDesktopBridge({
      getStatus: vi.fn(async () => null as unknown as SoulGrowthStatusResponse),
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
    expect(await screen.findByTestId("soul-growth-load-error")).toBeVisible();
  });
});
