import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { IPC } from "../../shared/api.js";
import {
  DEFAULT_WORLD_RADIO_STATE,
  WORLD_RADIO_STAGE_NAVIGATE_PATH,
  parseWorldRadioCommand,
  parseWorldRadioDesktopState,
  parseWorldRadioRecallPayload,
  type WorldRadioDesktopState,
} from "../../shared/world-radio.js";
import { stubModule, tempDirectory, testHost } from "../test-support.js";
import { ACTION_CENTER_NEEDS_YOU_NAVIGATE_PATH } from "../tray-menu.js";
import { WorldRadioModule } from "./index.js";
import { registerWorldRadioIpc } from "./ipc.js";

function sampleState(
  overrides: Partial<WorldRadioDesktopState> = {},
): WorldRadioDesktopState {
  return {
    ...DEFAULT_WORLD_RADIO_STATE,
    labEnabled: true,
    playing: true,
    sourceMode: "world-radio",
    stationId: "jp-tokyo-jwave",
    stationName: "J-Wave 81.3",
    city: "Tokyo",
    countryCode: "JP",
    localTime: "03:14",
    icyTitle: "Midnight City — Synth Mix",
    weatherLabel: "Clear 14°C",
    ...overrides,
  };
}

function writeGateway(stateDir: string, token = "tok-1234567890abcdef"): void {
  const dir = path.join(stateDir, "world-radio");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, "gateway.json");
  writeFileSync(
    file,
    JSON.stringify({
      base_url: "http://127.0.0.1:45123",
      token,
      pid: process.pid,
      updated_at: "2026-12-13T12:00:00Z",
    }),
    { mode: 0o600 },
  );
  if (process.platform !== "win32") {
    chmodSync(file, 0o600);
  }
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("WorldRadioModule & IPC", () => {
  it("validates shared Zod schemas with strict bounds and forbidden-key guards", () => {
    expect(parseWorldRadioDesktopState(sampleState())).toMatchObject({
      labEnabled: true,
      city: "Tokyo",
      countryCode: "JP",
    });
    expect(parseWorldRadioCommand({ action: "open_stage" })).toEqual({
      action: "open_stage",
    });
    expect(
      parseWorldRadioRecallPayload({
        title: "Agent ready",
        body: "Code review finished",
        reason: "agent_completed",
        roomId: "room-42",
      }),
    ).toEqual({
      title: "Agent ready",
      body: "Code review finished",
      reason: "agent_completed",
      roomId: "room-42",
    });

    // Rejects prototype pollution, extra keys, control chars, and overlong strings.
    const polluted = JSON.parse(
      `{"labEnabled":true,"playing":false,"buffering":false,"muted":false,"sourceMode":"world-radio","airGapped":false,"stationId":"","stationName":"","city":"","countryCode":"","localTime":"","__proto__":{"polluted":true}}`,
    ) as unknown;
    expect(() => parseWorldRadioDesktopState(polluted)).toThrow();
    expect(() =>
      parseWorldRadioDesktopState({ ...sampleState(), extraKey: "nope" }),
    ).toThrow();
    expect(() =>
      parseWorldRadioDesktopState(
        sampleState({ stationName: "Bad\u0007Name" }),
      ),
    ).toThrow();
    expect(() =>
      parseWorldRadioDesktopState(
        sampleState({ stationName: "x".repeat(200) }),
      ),
    ).toThrow();
    expect(() =>
      parseWorldRadioRecallPayload({
        title: "",
        body: "Done",
        reason: "agent_completed",
      }),
    ).toThrow();
  });

  it("reads gateway descriptor, forwards air-gap changes & reconnects to local-daemon, and broadcasts state", async () => {
    const stateDir = tempDirectory();
    writeGateway(stateDir);
    const setWorldRadioAirGapped = vi.fn(() => true);
    let daemonState = "ready";
    let bridgeConnected = true;

    const daemon = {
      ...stubModule("ComputerDaemon"),
      stateDirectory: () => stateDir,
      state: () => daemonState,
      isBridgeConnected: () => bridgeConnected,
      setWorldRadioAirGapped,
    };
    const windows = {
      ...stubModule("WindowManager"),
      show: vi.fn(),
      navigate: vi.fn(),
      window: () => undefined,
    };

    let configAirGapped = false;
    const worldRadio = new WorldRadioModule({
      airGap: { isAirGapped: () => configAirGapped },
      focusApp: vi.fn(),
    });

    const host = testHost([stubModule("Config"), daemon, windows, worldRadio], {
      tenantId: "tenant-1",
    });
    await host.start();

    // Forwarded initial air-gap state on startup because bridge was connected.
    expect(setWorldRadioAirGapped).toHaveBeenCalledWith(false);

    // IPC wiring
    const ipcHandlers = new Map<string, (...args: unknown[]) => unknown>();
    const sentToWindow: { channel: string; payload: unknown }[] = [];
    const offIpc = registerWorldRadioIpc({
      handle: (channel, handler) => ipcHandlers.set(channel, handler),
      sendToWindow: (channel, payload) =>
        sentToWindow.push({ channel, payload }),
      ctx: host.ctx,
      host: worldRadio,
    });

    // getBridge returns baseUrl, token, airGapped.
    expect(ipcHandlers.get(IPC.worldRadioGetBridge)!()).toEqual({
      baseUrl: "http://127.0.0.1:45123",
      token: "tok-1234567890abcdef",
      airGapped: false,
    });

    // syncState broadcasts world-radio.state-changed and forwards air-gap flip to daemon.
    const stateEvents: WorldRadioDesktopState[] = [];
    host.ctx.bus.on("world-radio.state-changed", (next) =>
      stateEvents.push(next),
    );
    ipcHandlers.get(IPC.worldRadioSyncState)!(
      sampleState({ airGapped: true, sourceMode: "local-ambient" }),
    );
    expect(stateEvents).toHaveLength(1);
    expect(stateEvents[0]?.airGapped).toBe(true);
    expect(setWorldRadioAirGapped).toHaveBeenLastCalledWith(true);

    // On daemon bridge reconnect, air-gap state is re-forwarded immediately.
    setWorldRadioAirGapped.mockClear();
    host.ctx.bus.emit("computer.bridge_connected");
    expect(setWorldRadioAirGapped).toHaveBeenCalledWith(true);

    // Config-level air-gap overrides renderer false fail-closed.
    configAirGapped = true;
    ipcHandlers.get(IPC.worldRadioSyncState)!(
      sampleState({ airGapped: false }),
    );
    expect(worldRadio.isAirGapped()).toBe(true);
    expect(worldRadio.getBridge()?.airGapped).toBe(true);

    // When daemon is offline/stopped, getBridge returns null.
    daemonState = "stopped";
    bridgeConnected = false;
    host.ctx.bus.emit("runtime.state", "stopped");
    expect(ipcHandlers.get(IPC.worldRadioGetBridge)!()).toBeNull();

    // Power & lock events forward cleanly via world-radio.power.event.
    host.ctx.bus.emit("power.suspend");
    host.ctx.bus.emit("power.resume");
    host.ctx.bus.emit("pocket-handoff.lock-changed", { locked: true });
    host.ctx.bus.emit("pocket-handoff.lock-changed", { locked: false });
    expect(
      sentToWindow
        .filter((item) => item.channel === IPC.worldRadioPowerEvent)
        .map((item) => item.payload),
    ).toEqual(["suspend", "resume", "lock", "unlock"]);

    offIpc();
    await host.stop("quit");
  });

  it("handles notifyBreakRecall (focus/DND aware + recall pulse) and open_stage / break_recall / dismiss_recall commands", async () => {
    const stateDir = tempDirectory();
    const daemon = {
      ...stubModule("ComputerDaemon"),
      stateDirectory: () => stateDir,
      state: () => "ready",
      isBridgeConnected: () => false,
      setWorldRadioAirGapped: vi.fn(() => false),
    };
    const show = vi.fn();
    const navigate = vi.fn();
    const focusApp = vi.fn();
    const windows = {
      ...stubModule("WindowManager"),
      show,
      navigate,
      window: () => undefined,
    };

    let mainFocused = false;
    let dnd = false;
    const notifications: {
      title: string;
      body: string;
      onClick: () => void;
    }[] = [];
    const worldRadio = new WorldRadioModule({
      isMainWindowFocused: () => mainFocused,
      isDoNotDisturb: () => dnd,
      focusApp,
      showNotification: (payload, onClick) => {
        notifications.push({
          title: payload.title,
          body: payload.body,
          onClick,
        });
      },
    });

    const host = testHost([stubModule("Config"), daemon, windows, worldRadio], {
      tenantId: "tenant-abc",
    });
    await host.start();

    const commandsSent: unknown[] = [];
    const offIpc = registerWorldRadioIpc({
      handle: () => {},
      sendToWindow: (channel, payload) => {
        if (channel === IPC.worldRadioCommandEvent) commandsSent.push(payload);
      },
      ctx: host.ctx,
      host: worldRadio,
    });

    worldRadio.syncState(sampleState());

    // open_stage focuses main window, navigates to Break Stage, and forwards command.
    worldRadio.dispatchCommand({ action: "open_stage" });
    expect(show).toHaveBeenCalledTimes(1);
    expect(focusApp).toHaveBeenCalledTimes(1);
    expect(navigate).toHaveBeenCalledWith(WORLD_RADIO_STAGE_NAVIGATE_PATH);
    expect(commandsSent).toContainEqual({ action: "open_stage" });

    // notifyBreakRecall pulses Dynamic Island recall state and shows native notification when unfocused.
    worldRadio.notifyBreakRecall({
      title: "Agent ready",
      body: "Builder finished tests",
      reason: "agent_completed",
      roomId: "room-99",
    });
    expect(worldRadio.state().breakMode?.recalled).toBe(true);
    expect(worldRadio.state().breakMode?.recallReason).toBe(
      "Builder finished tests",
    );
    expect(notifications).toHaveLength(1);

    // Clicking the notification triggers break_recall: focuses window, navigates to room, clears recall.
    notifications[0]!.onClick();
    expect(navigate).toHaveBeenLastCalledWith("/t/tenant-abc/rooms/room-99");
    expect(worldRadio.state().breakMode?.recalled).toBe(false);
    expect(commandsSent.at(-1)).toEqual({ action: "break_recall" });

    // Respects main window focus and Do Not Disturb (still pulses Dynamic Island recall state).
    mainFocused = true;
    worldRadio.notifyBreakRecall({
      title: "Approval needed",
      body: "Deploy confirmation",
      reason: "needs_you",
    });
    expect(notifications).toHaveLength(1);
    expect(worldRadio.state().breakMode?.recalled).toBe(true);

    mainFocused = false;
    dnd = true;
    worldRadio.notifyBreakRecall({
      title: "Approval needed",
      body: "Deploy confirmation",
      reason: "needs_you",
    });
    expect(notifications).toHaveLength(1);

    // break_recall without roomId for needs_you navigates to Action Center Needs You.
    worldRadio.dispatchCommand({ action: "break_recall" });
    expect(navigate).toHaveBeenLastCalledWith(
      ACTION_CENTER_NEEDS_YOU_NAVIGATE_PATH,
    );
    expect(worldRadio.state().breakMode?.recalled).toBe(false);

    // dismiss_recall clears recall banner without focusing window.
    show.mockClear();
    worldRadio.notifyBreakRecall({
      title: "Done",
      body: "Summary ready",
      reason: "agent_completed",
    });
    expect(worldRadio.state().breakMode?.recalled).toBe(true);
    worldRadio.dispatchCommand({ action: "dismiss_recall" });
    expect(worldRadio.state().breakMode?.recalled).toBe(false);
    expect(show).not.toHaveBeenCalled();
    expect(commandsSent.at(-1)).toEqual({ action: "dismiss_recall" });

    offIpc();
    await host.stop("quit");
  });

  it("subscribes to airgap.changed, forwards immediate cutoff to local-daemon, broadcasts state, and unsubscribes on stop", async () => {
    const stateDir = tempDirectory();
    writeGateway(stateDir);
    const setWorldRadioAirGapped = vi.fn(() => true);

    const daemon = {
      ...stubModule("ComputerDaemon"),
      stateDirectory: () => stateDir,
      state: () => "ready",
      isBridgeConnected: () => true,
      setWorldRadioAirGapped,
    };
    const windows = {
      ...stubModule("WindowManager"),
      show: vi.fn(),
      navigate: vi.fn(),
      window: () => undefined,
    };

    let configAirGapped = false;
    const worldRadio = new WorldRadioModule({
      airGap: { isAirGapped: () => configAirGapped },
      focusApp: vi.fn(),
    });

    const host = testHost([stubModule("Config"), daemon, windows, worldRadio], {
      tenantId: "tenant-airgap",
    });
    await host.start();

    expect(setWorldRadioAirGapped).toHaveBeenCalledWith(false);
    expect(worldRadio.state().airGapped).toBe(false);
    setWorldRadioAirGapped.mockClear();

    const stateEvents: WorldRadioDesktopState[] = [];
    host.ctx.bus.on("world-radio.state-changed", (next) =>
      stateEvents.push(next),
    );

    // Turning on Air-Gapped mode via bus must immediately notify local-daemon and update state.
    configAirGapped = true;
    host.ctx.bus.emit("airgap.changed");
    expect(setWorldRadioAirGapped).toHaveBeenCalledTimes(1);
    expect(setWorldRadioAirGapped).toHaveBeenCalledWith(true);
    expect(worldRadio.state().airGapped).toBe(true);
    expect(stateEvents).toHaveLength(1);
    expect(stateEvents[0]?.airGapped).toBe(true);

    // Repeating airgap.changed while still air-gapped still force-forwards to daemon without redundant state broadcasts.
    host.ctx.bus.emit("airgap.changed");
    expect(setWorldRadioAirGapped).toHaveBeenCalledTimes(2);
    expect(setWorldRadioAirGapped).toHaveBeenLastCalledWith(true);
    expect(stateEvents).toHaveLength(1);

    // Disabling Air-Gapped mode clears state and forwards false to daemon.
    configAirGapped = false;
    host.ctx.bus.emit("airgap.changed");
    expect(setWorldRadioAirGapped).toHaveBeenCalledTimes(3);
    expect(setWorldRadioAirGapped).toHaveBeenLastCalledWith(false);
    expect(worldRadio.state().airGapped).toBe(false);
    expect(stateEvents).toHaveLength(2);
    expect(stateEvents[1]?.airGapped).toBe(false);

    // Stopping the module removes the airgap.changed subscription cleanly.
    await host.stop("quit");
    setWorldRadioAirGapped.mockClear();
    configAirGapped = true;
    host.ctx.bus.emit("airgap.changed");
    expect(setWorldRadioAirGapped).not.toHaveBeenCalled();
    expect(stateEvents).toHaveLength(2);
  });
});
