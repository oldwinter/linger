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
import { setLanguage } from "@/i18n/language";

import { DesktopPowerAwakeIndicator } from "./desktop-power-awake-indicator";
import { DesktopPowerAwakeSettings } from "./desktop-power-awake-settings";
import { DesktopPowerAwakeSync } from "./desktop-power-awake-sync";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

type WindowWithDesktop = Window & {
  lingerDesktop?: {
    powerAwake?: DesktopPowerAwakeBridge;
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
    ...overrides,
  };
}

function installDesktopPowerAwake(initial: DesktopPowerAwakeStateSnapshot) {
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
  (window as WindowWithDesktop).lingerDesktop = { powerAwake: bridge };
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
  delete (window as WindowWithDesktop).lingerDesktop;
  await setLanguage("en");
  vi.restoreAllMocks();
});

describe("DesktopPowerAwakeSettings", () => {
  it("hides cleanly in pure Web browsers with zero console errors", () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const { container } = render(<DesktopPowerAwakeSettings />);
    expect(container).toBeEmptyDOMElement();
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it("renders three plain-language modes, switches mode, toggles low-battery pause, and uses zero jargon or pulse animations", async () => {
    const mock = installDesktopPowerAwake(
      makeState({
        effectiveState: "blocking",
        blocking: true,
        blockingMode: "prevent-app-suspension",
        activeRunCount: 1,
      }),
    );

    const { container } = render(<DesktopPowerAwakeSettings />);

    expect(
      await screen.findByTestId("power-awake-settings"),
    ).toBeInTheDocument();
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
    fireEvent.keyDown(displayRadio, { key: "ArrowRight" });
    await waitFor(() =>
      expect(mock.update).toHaveBeenCalledWith({ mode: "off" }),
    );
    expect(offRadio).toHaveAttribute("aria-checked", "true");
    expect(lowBatterySwitch).toBeDisabled();
    expect(screen.queryByTestId("power-awake-live-status")).toBeNull();
  });
});

describe("DesktopPowerAwakeIndicator", () => {
  it("stays completely hidden in pure Web browsers, when idle, or when mode is off", async () => {
    const { container: webContainer } = render(
      <MemoryRouter>
        <DesktopPowerAwakeIndicator tenantId="tenant-1" variant="statusbar" />
      </MemoryRouter>,
    );
    expect(webContainer).toBeEmptyDOMElement();

    const mock = installDesktopPowerAwake(
      makeState({ effectiveState: "idle", blocking: false }),
    );
    const { container } = render(
      <MemoryRouter>
        <DesktopPowerAwakeIndicator tenantId="tenant-1" variant="statusbar" />
      </MemoryRouter>,
    );
    await waitFor(() => expect(mock.bridge.getState).toHaveBeenCalled());
    expect(container).toBeEmptyDOMElement();

    act(() =>
      mock.push(
        makeState({ mode: "off", effectiveState: "off", blocking: false }),
      ),
    );
    expect(container).toBeEmptyDOMElement();
  });

  it("shows a quiet zero-pulse indicator when blocking, toggles pause/resume from its popover, and links to Settings", async () => {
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
        <DesktopPowerAwakeIndicator tenantId="tenant-1" variant="statusbar" />
      </MemoryRouter>,
    );

    const pill = await screen.findByTestId("status-bar-power-awake");
    expect(pill).toHaveTextContent("Running · Awake");
    // Strictly zero pulse/ping/bounce animations!
    expect(container.innerHTML).not.toMatch(
      /animate-pulse|animate-ping|animate-bounce/,
    );

    // Click to open popover.
    fireEvent.click(screen.getByTestId("power-awake-status-trigger"));
    expect(screen.getByTestId("power-awake-popover")).toBeInTheDocument();
    expect(
      screen.getByTestId("power-awake-popover-settings-link"),
    ).toHaveAttribute("href", "/t/tenant-1/settings#power-awake");

    // Click temporary pause -> calls bridge and switches indicator to paused state.
    fireEvent.click(screen.getByTestId("power-awake-popover-toggle-pause"));
    await waitFor(() =>
      expect(mock.setTemporaryPause).toHaveBeenCalledWith(true),
    );
    expect(screen.getByTestId("status-bar-power-awake")).toHaveTextContent(
      "Awake paused",
    );

    // Click resume -> returns to blocking state.
    fireEvent.click(screen.getByTestId("power-awake-popover-toggle-pause"));
    await waitFor(() =>
      expect(mock.setTemporaryPause).toHaveBeenCalledWith(false),
    );
    expect(screen.getByTestId("status-bar-power-awake")).toHaveTextContent(
      "Running · Awake",
    );

    // Transition to idle -> indicator disappears completely.
    act(() =>
      mock.push(
        makeState({
          effectiveState: "idle",
          blocking: false,
          activeRunCount: 0,
        }),
      ),
    );
    expect(screen.queryByTestId("status-bar-power-awake")).toBeNull();
  });
});

describe("DesktopPowerAwakeSync", () => {
  it("reports active running tasks & cached downloads while excluding waiting_for_approval tasks", async () => {
    const mock = installDesktopPowerAwake(makeState());
    const runtime = createTestTeamHubRuntime();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const tenantId = runtime.seed.tenant.id;

    // Seed cached local model download (zero extra fetch required).
    queryClient.setQueryData(["local-models", tenantId], {
      models: [
        { id: "qwen3-8b", state: "downloading" },
        { id: "llama3-3b", state: "installed" },
      ],
    });
    // Seed room-activity response with one active task and one waiting_for_approval task.
    queryClient.setQueryData(["teamhub", tenantId, "room-activity"], {
      running_room_ids: ["room-running", "room-waiting"],
      failed_room_ids: [],
      failed_rooms: [],
      running_tasks: [
        {
          task_id: "t-run",
          title: "Running task",
          status: "running",
          origin_room_id: "room-running",
          assignee_room_id: "room-running",
        },
        {
          task_id: "t-wait",
          title: "Waiting task",
          status: "waiting_for_approval",
          origin_room_id: "room-waiting",
          assignee_room_id: "room-waiting",
        },
      ],
    });

    const { unmount } = render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <DesktopPowerAwakeSync tenantId={tenantId} />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    await waitFor(() =>
      expect(mock.syncActiveRuns).toHaveBeenCalledWith([
        "local-model-download:qwen3-8b",
        "web:room:room-running",
        "web:task:t-run",
      ]),
    );

    unmount();
    expect(mock.syncActiveRuns).toHaveBeenLastCalledWith([]);
  });
});
