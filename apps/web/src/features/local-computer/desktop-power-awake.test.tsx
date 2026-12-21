import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import type {
  DesktopPowerAwakeBridge,
  DesktopPowerAwakePreferencesPatch,
  DesktopPowerAwakeStateSnapshot,
} from "@/app/desktop-shell";
import { localModelsQueryKey } from "@/features/local-models/local-models-queries";
import {
  roomBackgroundTasksQueryKey,
  tenantRoomActivityQueryKey,
} from "@/features/rooms/room-queries";
import { setLanguage } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";

import { DesktopPowerAwakeIndicator } from "./desktop-power-awake-indicator";
import { DesktopPowerAwakeSettings } from "./desktop-power-awake-settings";
import { DesktopPowerAwakeSync } from "./desktop-power-awake-sync";

type WindowWithDesktop = Window & {
  lingerDesktop?: {
    powerAwake?: DesktopPowerAwakeBridge;
    computer?: {
      getStatus: () => Promise<{ computerId?: string }>;
      onStatus?: (cb: (status: { computerId?: string }) => void) => () => void;
    };
  };
};

function makeState(
  overrides: Partial<DesktopPowerAwakeStateSnapshot> = {},
): DesktopPowerAwakeStateSnapshot {
  return {
    mode: "prevent-app-suspension",
    pauseOnLowBattery: true,
    lowBatteryThresholdPercent: 20,
    effectiveState: "idle",
    blocking: false,
    blockingMode: null,
    activeRunCount: 0,
    temporarilyPaused: false,
    battery: {
      supported: true,
      onBattery: false,
      percent: 84,
      isLow: false,
    },
    debouncingRelease: false,
    keepOnlineActive: false,
    ...overrides,
  };
}

function installDesktopPowerAwake(
  initial: DesktopPowerAwakeStateSnapshot,
  computerId = "cmp-local-1",
) {
  let state = initial;
  const listeners = new Set<(s: DesktopPowerAwakeStateSnapshot) => void>();
  const update = vi.fn(async (patch: DesktopPowerAwakePreferencesPatch) => {
    const mode = patch.mode ?? state.mode;
    const pauseOnLowBattery =
      patch.pauseOnLowBattery ?? state.pauseOnLowBattery;
    const effectiveState =
      mode === "off"
        ? "off"
        : state.activeRunCount === 0
          ? "idle"
          : state.temporarilyPaused
            ? "paused_manual"
            : "blocking";
    state = {
      ...state,
      mode,
      pauseOnLowBattery,
      effectiveState,
      blocking: effectiveState === "blocking",
      blockingMode:
        effectiveState === "blocking" && mode !== "off" ? mode : null,
    };
    for (const cb of listeners) cb(state);
    return state;
  });
  const setTemporaryPause = vi.fn(async (paused: boolean) => {
    const effectiveState =
      state.mode === "off"
        ? "off"
        : state.activeRunCount === 0
          ? "idle"
          : paused
            ? "paused_manual"
            : "blocking";
    state = {
      ...state,
      temporarilyPaused: paused,
      effectiveState,
      blocking: effectiveState === "blocking",
      blockingMode:
        effectiveState === "blocking" && state.mode !== "off"
          ? state.mode
          : null,
    };
    for (const cb of listeners) cb(state);
    return state;
  });
  const syncActiveRuns = vi.fn(async () => state);
  const bridge: DesktopPowerAwakeBridge = {
    getState: vi.fn(async () => state),
    update,
    setTemporaryPause,
    syncActiveRuns,
    onState: (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
  };
  (window as WindowWithDesktop).lingerDesktop = {
    powerAwake: bridge,
    computer: {
      getStatus: vi.fn(async () => ({ computerId })),
      onStatus: () => () => {},
    },
  };
  return {
    bridge,
    update,
    setTemporaryPause,
    syncActiveRuns,
    push: (next: DesktopPowerAwakeStateSnapshot) => {
      state = next;
      for (const cb of listeners) cb(next);
    },
  };
}

afterEach(async () => {
  vi.useRealTimers();
  delete (window as WindowWithDesktop).lingerDesktop;
  await setLanguage("en");
  vi.restoreAllMocks();
});

describe("DesktopPowerAwakeSettings", () => {
  it("hides cleanly in pure Web browsers with zero console errors", () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const { container } = render(
      <MemoryRouter>
        <DesktopPowerAwakeSettings />
      </MemoryRouter>,
    );
    expect(container).toBeEmptyDOMElement();
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it("renders three plain-language modes, switches mode, toggles low-battery pause, shows honest Keep Online paused copy, and scrolls/focuses on #power-awake", async () => {
    const scrollIntoView = vi.fn();
    HTMLElement.prototype.scrollIntoView = scrollIntoView;
    const mock = installDesktopPowerAwake(
      makeState({
        effectiveState: "blocking",
        blocking: true,
        blockingMode: "prevent-app-suspension",
        activeRunCount: 1,
      }),
    );

    const { container } = render(
      <MemoryRouter
        initialEntries={["/t/tenant-1/settings/general#power-awake"]}
      >
        <DesktopPowerAwakeSettings />
      </MemoryRouter>,
    );

    const section = await screen.findByTestId("power-awake-settings");
    expect(section).toBeInTheDocument();
    await waitFor(() => expect(scrollIntoView).toHaveBeenCalled());
    expect(document.activeElement).toBe(section);

    const sleepRadio = screen.getByTestId(
      "power-awake-mode-prevent-app-suspension",
    );
    const displayRadio = screen.getByTestId(
      "power-awake-mode-prevent-display-sleep",
    );
    const offRadio = screen.getByTestId("power-awake-mode-off");
    const lowBatterySwitch = screen.getByTestId(
      "power-awake-low-battery-switch",
    );

    expect(sleepRadio).toHaveAttribute("aria-checked", "true");
    expect(lowBatterySwitch).toBeChecked();
    expect(lowBatterySwitch).not.toBeDisabled();

    // Plain-language guarantee: no developer/Electron jargon in rendered text.
    const visibleText = container.textContent ?? "";
    expect(visibleText).not.toMatch(
      /powerSaveBlocker|prevent-app-suspension|prevent-display-sleep|Electron|IPC|daemon/i,
    );
    // Zero pulse / breathing / blink animation classes.
    expect(container.innerHTML).not.toMatch(
      /animate-pulse|animate-ping|animate-bounce/,
    );

    // P2-2: Honest paused copy when explicit Keep Online is still enabled.
    act(() =>
      mock.push(
        makeState({
          effectiveState: "paused_manual",
          blocking: false,
          activeRunCount: 1,
          temporarilyPaused: true,
          keepOnlineActive: true,
        }),
      ),
    );
    expect(screen.getByTestId("power-awake-live-status")).toHaveTextContent(
      /Keep Online is still enabled/i,
    );
    expect(
      screen.getByTestId("power-awake-settings-toggle-pause"),
    ).toHaveTextContent(/Resume for this run/i);

    // Switch mode via click to Keep screen awake too.
    fireEvent.click(displayRadio);
    await waitFor(() =>
      expect(mock.update).toHaveBeenCalledWith({
        mode: "prevent-display-sleep",
      }),
    );
    expect(displayRadio).toHaveAttribute("aria-checked", "true");

    // Toggle low-battery auto-pause off.
    fireEvent.click(lowBatterySwitch);
    await waitFor(() =>
      expect(mock.update).toHaveBeenCalledWith({ pauseOnLowBattery: false }),
    );
    expect(lowBatterySwitch).not.toBeChecked();

    // Switch mode to Off via keyboard ArrowRight -> disables low-battery switch and hides live bar.
    // Because keepOnlineActive was pushed true above, P2-D immediately shows the honest Keep Online hint!
    fireEvent.keyDown(displayRadio, { key: "ArrowRight" });
    await waitFor(() =>
      expect(mock.update).toHaveBeenCalledWith({ mode: "off" }),
    );
    expect(offRadio).toHaveAttribute("aria-checked", "true");
    expect(lowBatterySwitch).toBeDisabled();
    expect(screen.queryByTestId("power-awake-live-status")).toBeNull();
    expect(screen.getByTestId("power-awake-mode-hint")).toHaveTextContent(
      /Keep Online is still enabled/i,
    );
    expect(screen.getByTestId("power-awake-mode-hint")).not.toHaveTextContent(
      /standard sleep settings at all times/i,
    );

    await act(async () => {
      await setLanguage("zh-CN");
    });
    expect(screen.getByTestId("power-awake-mode-hint")).toHaveTextContent(
      zhCN.powerAwake.modeOffKeepOnlineHint,
    );
    expect(screen.getByTestId("power-awake-mode-hint")).not.toHaveTextContent(
      zhCN.powerAwake.modeOffHint,
    );

    // Turning Keep Online off restores the normal system sleep hint.
    await act(async () => {
      await setLanguage("en");
      mock.push(
        makeState({
          mode: "off",
          effectiveState: "off",
          blocking: false,
          keepOnlineActive: false,
        }),
      );
    });
    expect(screen.getByTestId("power-awake-mode-hint")).toHaveTextContent(
      /Follow your computer's standard sleep settings at all times/i,
    );
  });
});

describe("DesktopPowerAwakeIndicator", () => {
  it("P2-7: stays completely hidden in pure Web browsers, idle, off, paused_manual, and paused_low_battery", async () => {
    const { container: webContainer } = render(
      <MemoryRouter>
        <DesktopPowerAwakeIndicator tenantId="tenant-1" />
      </MemoryRouter>,
    );
    expect(webContainer).toBeEmptyDOMElement();

    const mock = installDesktopPowerAwake(
      makeState({ effectiveState: "idle", blocking: false }),
    );
    const { container } = render(
      <MemoryRouter>
        <DesktopPowerAwakeIndicator tenantId="tenant-1" />
      </MemoryRouter>,
    );
    await waitFor(() => expect(mock.bridge.getState).toHaveBeenCalled());
    expect(container).toBeEmptyDOMElement();

    for (const hiddenState of [
      makeState({ mode: "off", effectiveState: "off", blocking: false }),
      makeState({
        effectiveState: "paused_manual",
        blocking: false,
        activeRunCount: 1,
        temporarilyPaused: true,
      }),
      makeState({
        effectiveState: "paused_low_battery",
        blocking: false,
        activeRunCount: 1,
        battery: { supported: true, onBattery: true, percent: 15, isLow: true },
      }),
    ]) {
      act(() => mock.push(hiddenState));
      expect(container).toBeEmptyDOMElement();
    }
  });

  it("P2-6, P2-7, P2-8: shows quiet zero-pulse capsule when blocking, links directly to settings/general#power-awake, hides on pause, stops intercepting Escape once hidden, and does not auto-reopen on next run", async () => {
    const mock = installDesktopPowerAwake(
      makeState({
        effectiveState: "blocking",
        blocking: true,
        blockingMode: "prevent-app-suspension",
        activeRunCount: 2,
      }),
    );

    const { container } = render(
      <MemoryRouter>
        <DesktopPowerAwakeIndicator tenantId="tenant-1" />
      </MemoryRouter>,
    );

    const pill = await screen.findByTestId("power-awake-capsule");
    expect(pill).toHaveTextContent("Running · Awake");
    // Strictly zero pulse/ping/bounce animations!
    expect(container.innerHTML).not.toMatch(
      /animate-pulse|animate-ping|animate-bounce/,
    );

    // Click to open popover -> link targets /t/tenant-1/settings/general#power-awake directly.
    fireEvent.click(screen.getByTestId("power-awake-status-trigger"));
    expect(screen.getByTestId("power-awake-popover")).toBeInTheDocument();
    expect(
      screen.getByTestId("power-awake-popover-settings-link"),
    ).toHaveAttribute("href", "/t/tenant-1/settings/general#power-awake");

    // P2-8: Transition to idle while popover is open -> capsule hides AND Escape is NOT intercepted!
    act(() =>
      mock.push(
        makeState({
          effectiveState: "idle",
          blocking: false,
          activeRunCount: 0,
        }),
      ),
    );
    expect(screen.queryByTestId("power-awake-capsule")).toBeNull();
    const docEscapeSpy = vi.fn();
    document.addEventListener("keydown", docEscapeSpy);
    fireEvent.keyDown(document.body, { key: "Escape" });
    document.removeEventListener("keydown", docEscapeSpy);
    expect(docEscapeSpy).toHaveBeenCalledTimes(1);

    // P2-8: Re-entering blocking state MUST NOT auto-reopen the popover!
    act(() =>
      mock.push(
        makeState({
          effectiveState: "blocking",
          blocking: true,
          blockingMode: "prevent-app-suspension",
          activeRunCount: 1,
        }),
      ),
    );
    expect(screen.getByTestId("power-awake-capsule")).toBeInTheDocument();
    expect(screen.queryByTestId("power-awake-popover")).toBeNull();

    // P2-7: Clicking temporary pause from popover calls bridge and hides the capsule completely.
    fireEvent.click(screen.getByTestId("power-awake-status-trigger"));
    fireEvent.click(screen.getByTestId("power-awake-popover-toggle-pause"));
    await waitFor(() =>
      expect(mock.setTemporaryPause).toHaveBeenCalledWith(true),
    );
    expect(screen.queryByTestId("power-awake-capsule")).toBeNull();
  });
});

describe("DesktopPowerAwakeSync", () => {
  it("P1-1 & P1-6: makes ZERO network calls, reads real LocalModelsView models[].model scoped to current tenant & computer, excludes waiting_for_approval, ignores cross-tenant flat caches, and stops renewing stale cache", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: false });
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(() => {
      throw new Error("DesktopPowerAwakeSync must never call fetch()");
    });

    const mock = installDesktopPowerAwake(makeState(), "cmp-local-1");
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const tenantId = "tenant-a";

    // Seed OTHER tenant's stale flat cache (must be completely ignored!).
    queryClient.setQueryData(["local-models", "tenant-other"], {
      models: [{ id: "foreign-flat-model", state: "downloading" }],
    });
    queryClient.setQueryData(
      localModelsQueryKey("tenant-other", "cmp-local-1"),
      {
        computer: { computer_id: "cmp-local-1" },
        available: true,
        models: [
          {
            model: { id: "foreign-tenant-model", state: "downloading" },
            used_by: [],
          },
        ],
      },
    );
    // Seed REMOTE computer's download in current tenant (must be ignored!).
    queryClient.setQueryData(localModelsQueryKey(tenantId, "cmp-remote-2"), {
      computer: { computer_id: "cmp-remote-2" },
      available: true,
      models: [
        {
          model: { id: "remote-computer-model", state: "downloading" },
          used_by: [],
        },
      ],
    });

    // Seed REAL wire-contract LocalModelsView for current tenant + current local computer.
    queryClient.setQueryData(localModelsQueryKey(tenantId, "cmp-local-1"), {
      computer: { computer_id: "cmp-local-1" },
      viewer_is_owner: true,
      available: true,
      observed_at: new Date().toISOString(),
      pools: [],
      models: [
        {
          model: { id: "qwen3-8b", state: "downloading" },
          used_by: [],
        },
        {
          model: { id: "llama3-3b", state: "idle" },
          used_by: [],
        },
      ],
    });
    // P1-D & R3 P1-2: Coarse room-activity (running_room_ids + unverified running_tasks
    // which conflate queued/pending with running) MUST NOT emit active runs from Web.
    queryClient.setQueryData(tenantRoomActivityQueryKey(tenantId), {
      running_room_ids: ["room-question-only", "room-queued"],
      failed_room_ids: [],
      failed_rooms: [],
      running_tasks: [
        {
          task_id: "queued-example",
          title: "Queued task reported as running by coarse room-activity",
          status: "running",
          origin_room_id: "room-queued",
          assignee_room_id: "room-queued",
        },
      ],
    });

    const { unmount } = render(
      <QueryClientProvider client={queryClient}>
        <DesktopPowerAwakeSync tenantId={tenantId} />
      </QueryClientProvider>,
    );

    // Flush computer.getStatus() promise so localComputerId resolves.
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(mock.syncActiveRuns).toHaveBeenLastCalledWith([
      "local-model-download:qwen3-8b",
    ]);
    // Zero network requests made!
    expect(fetchSpy).not.toHaveBeenCalled();

    // R3 P1-2: Verified room background-tasks cache emits ONLY live "running" /
    // "loading_local_model" tasks, strictly excluding pending, queued, yielded,
    // waiting_background, waiting_for_approval, and malformed statusless entries.
    await act(async () => {
      queryClient.setQueryData(
        roomBackgroundTasksQueryKey(tenantId, "room-shared"),
        {
          items: [
            {
              id: "t-queued",
              title: "Queued task",
              requirement: "",
              created_at: new Date().toISOString(),
              status: "queued",
              queue_ahead: 1,
            },
            {
              id: "t-pending",
              title: "Pending task",
              requirement: "",
              created_at: new Date().toISOString(),
              status: "pending",
            },
            {
              id: "t-wait",
              title: "Waiting task in same room",
              requirement: "",
              created_at: new Date().toISOString(),
              status: "waiting_for_approval",
            },
            {
              id: "t-wait-bg",
              title: "Background wait task",
              requirement: "",
              created_at: new Date().toISOString(),
              status: "waiting_background",
            },
            {
              id: "t-malformed",
              title: "Missing status",
              requirement: "",
              created_at: new Date().toISOString(),
            },
            {
              id: "t-run",
              title: "Actually running task",
              requirement: "",
              created_at: new Date().toISOString(),
              status: "running",
            },
            {
              id: "t-load",
              title: "Loading local model task",
              requirement: "",
              created_at: new Date().toISOString(),
              status: "loading_local_model",
            },
          ],
        },
      );
    });

    expect(mock.syncActiveRuns).toHaveBeenLastCalledWith([
      "local-model-download:qwen3-8b",
      "task:t-load",
      "task:t-run",
    ]);

    // When running/loading tasks finish while queued/waiting tasks remain -> drops task IDs immediately!
    await act(async () => {
      queryClient.setQueryData(
        roomBackgroundTasksQueryKey(tenantId, "room-shared"),
        {
          items: [
            {
              id: "t-queued",
              title: "Queued task",
              requirement: "",
              created_at: new Date().toISOString(),
              status: "queued",
            },
            {
              id: "t-wait",
              title: "Waiting task in same room",
              requirement: "",
              created_at: new Date().toISOString(),
              status: "waiting_for_approval",
            },
          ],
        },
      );
    });

    expect(mock.syncActiveRuns).toHaveBeenLastCalledWith([
      "local-model-download:qwen3-8b",
    ]);

    // Advance past 60s cache freshness window -> stale cached entries drop to [] instead of renewing!
    await act(async () => {
      vi.advanceTimersByTime(80_000);
    });
    expect(mock.syncActiveRuns).toHaveBeenLastCalledWith([]);
    expect(fetchSpy).not.toHaveBeenCalled();

    unmount();
  });
});
