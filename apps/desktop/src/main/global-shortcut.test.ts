import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  DEFAULT_WORLD_RADIO_STATE,
  type WorldRadioDesktopState,
} from "../shared/world-radio.js";
import { ConfigStore } from "./config.js";
import type { Logger } from "./log.js";
import { EventBus, ModuleHost, type Module } from "./modules.js";
import { tempDirectory } from "./test-support.js";

const fake = vi.hoisted(() => {
  const callbacks = new Map<string, () => void>();
  return {
    callbacks,
    getSwitchValue: vi.fn(() => ""),
    register: vi.fn((accelerator: string, callback: () => void) => {
      callbacks.set(accelerator, callback);
      return true;
    }),
    unregister: vi.fn((accelerator: string) => {
      callbacks.delete(accelerator);
    }),
  };
});

vi.mock("electron", () => ({
  app: { commandLine: { getSwitchValue: fake.getSwitchValue } },
  globalShortcut: {
    register: fake.register,
    unregister: fake.unregister,
  },
}));

const {
  GlobalShortcutModule,
  QUICK_NOTE_ACCELERATOR,
  QUICK_PANEL_ACCELERATOR,
  WORLD_RADIO_NEXT_ACCELERATOR,
  WORLD_RADIO_TOGGLE_ACCELERATOR,
  isValidGlobalAccelerator,
  isValidReasoningEffortPreference,
} = await import("./global-shortcut.js");

beforeEach(() => {
  vi.clearAllMocks();
  fake.callbacks.clear();
  fake.getSwitchValue.mockReturnValue("");
});

const setup = () => {
  const show = vi.fn();
  const toggle = vi.fn();
  const logs: { event: string; fields?: Record<string, unknown> }[] = [];
  const log: Logger = {
    info: () => {},
    warn: (event, fields) => logs.push({ event, fields }),
    error: () => {},
  };
  const quickNote: Module & {
    show: (mode?: string) => void;
    toggle: (mode?: string) => void;
  } = {
    name: "QuickNote",
    dependsOn: [],
    start: async () => {},
    stop: async () => {},
    show,
    toggle,
  };
  const config = new ConfigStore(path.join(tempDirectory(), "config.json"));
  const bus = new EventBus();
  const module = new GlobalShortcutModule();
  const host = new ModuleHost([quickNote, module], {
    config,
    log,
    bus,
  });
  return { bus, config, host, logs, module, show, toggle };
};

describe("GlobalShortcut module", () => {
  it("registers the quick note accelerator and opens the note from it", async () => {
    const { host, show } = setup();

    await host.start();

    expect(QUICK_NOTE_ACCELERATOR).toBe("CommandOrControl+Alt+Shift+N");
    expect(fake.register).toHaveBeenCalledWith(
      QUICK_NOTE_ACCELERATOR,
      expect.any(Function),
    );
    fake.callbacks.get(QUICK_NOTE_ACCELERATOR)!();
    expect(show).toHaveBeenCalledTimes(1);

    await host.stop("quit");
  });

  it("skips registration without a display", async () => {
    fake.getSwitchValue.mockReturnValue("headless");
    const { host } = setup();

    await host.start();
    await host.stop("quit");

    expect(fake.getSwitchValue).toHaveBeenCalledWith("ozone-platform");
    expect(fake.register).not.toHaveBeenCalled();
    expect(fake.unregister).not.toHaveBeenCalled();
  });

  it("logs once and keeps running when registration is refused", async () => {
    fake.register.mockReturnValueOnce(false);
    const { host, logs, module, show } = setup();

    await expect(host.start()).resolves.toBeUndefined();

    expect(module.state()).toEqual({
      enabled: true,
      accelerator: QUICK_NOTE_ACCELERATOR,
      defaultAccelerator: QUICK_NOTE_ACCELERATOR,
      registered: false,
      conflict: true,
      quickPanel: {
        enabled: true,
        accelerator: QUICK_PANEL_ACCELERATOR,
        defaultAccelerator: QUICK_PANEL_ACCELERATOR,
        registered: true,
        conflict: false,
      },
      quickAskReasoningEffort: "low",
    });
    expect(logs).toEqual([
      {
        event: "global_shortcut.unavailable",
        fields: { accelerator: QUICK_NOTE_ACCELERATOR },
      },
    ]);
    expect(show).not.toHaveBeenCalled();
    await expect(host.stop("quit")).resolves.toBeUndefined();
    expect(fake.unregister.mock.calls).toEqual([[QUICK_PANEL_ACCELERATOR]]);
  });

  it("supports disabling, remapping, resetting, and persisting the Quick Note shortcut", async () => {
    const { bus, config, host, module, show } = setup();
    const changed = vi.fn();
    bus.on("shortcuts.changed", changed);
    await host.start();

    expect(module.state()).toEqual({
      enabled: true,
      accelerator: QUICK_NOTE_ACCELERATOR,
      defaultAccelerator: QUICK_NOTE_ACCELERATOR,
      registered: true,
      conflict: false,
      quickPanel: {
        enabled: true,
        accelerator: QUICK_PANEL_ACCELERATOR,
        defaultAccelerator: QUICK_PANEL_ACCELERATOR,
        registered: true,
        conflict: false,
      },
      quickAskReasoningEffort: "low",
    });

    // Disable unregisters immediately and persists.
    const disabled = module.update({ enabled: false });
    expect(disabled).toEqual({
      enabled: false,
      accelerator: QUICK_NOTE_ACCELERATOR,
      defaultAccelerator: QUICK_NOTE_ACCELERATOR,
      registered: false,
      conflict: false,
      quickPanel: {
        enabled: true,
        accelerator: QUICK_PANEL_ACCELERATOR,
        defaultAccelerator: QUICK_PANEL_ACCELERATOR,
        registered: true,
        conflict: false,
      },
      quickAskReasoningEffort: "low",
    });
    expect(fake.unregister).toHaveBeenCalledWith(QUICK_NOTE_ACCELERATOR);
    expect(config.get().shortcuts?.quickNoteEnabled).toBe(false);
    expect(changed).toHaveBeenCalledTimes(1);

    // Remap and re-enable registers the new accelerator.
    const remapped = module.update({
      enabled: true,
      accelerator: "CommandOrControl+Alt+K",
    });
    expect(remapped).toEqual({
      enabled: true,
      accelerator: "CommandOrControl+Alt+K",
      defaultAccelerator: QUICK_NOTE_ACCELERATOR,
      registered: true,
      conflict: false,
      quickPanel: {
        enabled: true,
        accelerator: QUICK_PANEL_ACCELERATOR,
        defaultAccelerator: QUICK_PANEL_ACCELERATOR,
        registered: true,
        conflict: false,
      },
      quickAskReasoningEffort: "low",
    });
    expect(fake.register).toHaveBeenCalledWith(
      "CommandOrControl+Alt+K",
      expect.any(Function),
    );
    fake.callbacks.get("CommandOrControl+Alt+K")!();
    expect(show).toHaveBeenCalledWith("note");
    expect(config.get().shortcuts).toEqual({
      quickNoteEnabled: true,
      quickNoteAccelerator: "CommandOrControl+Alt+K",
      quickPanelEnabled: true,
      quickPanelAccelerator: QUICK_PANEL_ACCELERATOR,
      quickAskReasoningEffort: "low",
    });

    // Invalid accelerator is rejected without disturbing current registration.
    expect(isValidGlobalAccelerator("N")).toBe(false);
    expect(isValidGlobalAccelerator("Shift+N")).toBe(false);
    expect(() => module.update({ accelerator: "N" })).toThrow();
    expect(module.state().accelerator).toBe("CommandOrControl+Alt+K");

    // Resetting with null restores the low-conflict default.
    const reset = module.update({ accelerator: null });
    expect(reset.accelerator).toBe(QUICK_NOTE_ACCELERATOR);
    expect(fake.unregister).toHaveBeenCalledWith("CommandOrControl+Alt+K");
    expect(config.get().shortcuts?.quickNoteAccelerator).toBe(
      QUICK_NOTE_ACCELERATOR,
    );

    await host.stop("quit");
  });

  it("supports remapping, cancelling, collision guarding, and effort preferences for Quick Panel", async () => {
    const { config, host, module, toggle } = setup();
    await host.start();

    expect(QUICK_PANEL_ACCELERATOR).toBe("CommandOrControl+Alt+Space");
    fake.callbacks.get(QUICK_PANEL_ACCELERATOR)!();
    expect(toggle).toHaveBeenCalledWith("ask");

    // Cancelling (disabling) Quick Panel unregisters it without touching Quick Note.
    const cancelled = module.update({ quickPanel: { enabled: false } });
    expect(cancelled.quickPanel.enabled).toBe(false);
    expect(cancelled.quickPanel.registered).toBe(false);
    expect(cancelled.registered).toBe(true);

    // Remapping and re-enabling Quick Panel registers the custom accelerator.
    const remapped = module.update({
      quickPanel: { enabled: true, accelerator: "CommandOrControl+Shift+A" },
      quickAskReasoningEffort: "minimal",
    });
    expect(remapped.quickPanel.accelerator).toBe("CommandOrControl+Shift+A");
    expect(remapped.quickPanel.registered).toBe(true);
    expect(remapped.quickAskReasoningEffort).toBe("minimal");
    expect(config.get().shortcuts?.quickPanelAccelerator).toBe(
      "CommandOrControl+Shift+A",
    );
    expect(config.get().shortcuts?.quickAskReasoningEffort).toBe("minimal");

    // Colliding with the enabled Quick Note accelerator flags conflict cleanly.
    const collided = module.update({
      quickPanel: { accelerator: QUICK_NOTE_ACCELERATOR },
    });
    expect(collided.quickPanel.conflict).toBe(true);
    expect(collided.quickPanel.registered).toBe(false);
    expect(collided.registered).toBe(true);

    // Passing null for quickAskReasoningEffort follows Another Me's default.
    expect(isValidReasoningEffortPreference("default")).toBe(true);
    expect(isValidReasoningEffortPreference("bad effort")).toBe(false);
    expect(() =>
      module.update({ quickAskReasoningEffort: "bad effort" }),
    ).toThrow();
    const followDefault = module.update({
      quickPanel: { accelerator: null },
      quickAskReasoningEffort: null,
    });
    expect(followDefault.quickPanel.accelerator).toBe(QUICK_PANEL_ACCELERATOR);
    expect(followDefault.quickAskReasoningEffort).toBe("default");

    await host.stop("quit");
  });

  it("unregisters its shortcuts, and stopping twice is safe", async () => {
    const { host, module } = setup();
    await host.start();

    await module.stop();
    await module.stop();

    expect(fake.unregister.mock.calls).toEqual([
      [QUICK_PANEL_ACCELERATOR],
      [QUICK_NOTE_ACCELERATOR],
    ]);
  });

  it("registers World Radio shortcuts ONLY when labEnabled is true and unregisters immediately when disabled", async () => {
    const dispatchCommand = vi.fn();
    let radioState: WorldRadioDesktopState = { ...DEFAULT_WORLD_RADIO_STATE };
    const worldRadio: Module & {
      state: () => WorldRadioDesktopState;
      dispatchCommand: typeof dispatchCommand;
    } = {
      name: "WorldRadio",
      dependsOn: [],
      start: async () => {},
      stop: async () => {},
      state: () => radioState,
      dispatchCommand,
    };
    const quickNote: Module & {
      show: (mode?: string) => void;
      toggle: (mode?: string) => void;
    } = {
      name: "QuickNote",
      dependsOn: [],
      start: async () => {},
      stop: async () => {},
      show: vi.fn(),
      toggle: vi.fn(),
    };

    const configFile = path.join(tempDirectory(), "config.json");
    const config = new ConfigStore(configFile);
    const bus = new EventBus();
    const logs: { event: string; fields?: Record<string, unknown> }[] = [];
    const log: Logger = {
      info: () => {},
      warn: (event, fields) => logs.push({ event, fields }),
      error: () => {},
    };
    const module = new GlobalShortcutModule();
    const host = new ModuleHost([quickNote, worldRadio, module], {
      config,
      log,
      bus,
    });

    await host.start();

    // Zero global key grabs when Labs World Radio is OFF.
    expect(WORLD_RADIO_NEXT_ACCELERATOR).toBe("CommandOrControl+Alt+Shift+R");
    expect(WORLD_RADIO_TOGGLE_ACCELERATOR).toBe("CommandOrControl+Alt+Shift+P");
    expect(fake.callbacks.has(WORLD_RADIO_NEXT_ACCELERATOR)).toBe(false);
    expect(fake.callbacks.has(WORLD_RADIO_TOGGLE_ACCELERATOR)).toBe(false);
    expect(module.worldRadioShortcutsState().next.registered).toBe(false);
    expect(module.worldRadioShortcutsState().toggle.registered).toBe(false);

    // Enabling Labs World Radio immediately registers both shortcuts.
    radioState = { ...DEFAULT_WORLD_RADIO_STATE, labEnabled: true };
    bus.emit("world-radio.state-changed", radioState);
    expect(fake.callbacks.has(WORLD_RADIO_NEXT_ACCELERATOR)).toBe(true);
    expect(fake.callbacks.has(WORLD_RADIO_TOGGLE_ACCELERATOR)).toBe(true);
    expect(module.state().worldRadioNext?.registered).toBe(true);
    expect(module.state().worldRadioToggle?.registered).toBe(true);

    // Invoking accelerators dispatches next / toggle to WorldRadio.
    fake.callbacks.get(WORLD_RADIO_NEXT_ACCELERATOR)!();
    fake.callbacks.get(WORLD_RADIO_TOGGLE_ACCELERATOR)!();
    expect(dispatchCommand).toHaveBeenNthCalledWith(1, { action: "next" });
    expect(dispatchCommand).toHaveBeenNthCalledWith(2, { action: "toggle" });

    // Customizing and colliding with Quick Note flags conflict cleanly.
    const collided = module.update({
      worldRadioNext: { accelerator: QUICK_NOTE_ACCELERATOR },
      worldRadioToggle: { accelerator: "CommandOrControl+Alt+Shift+M" },
    });
    expect(collided.worldRadioNext?.conflict).toBe(true);
    expect(collided.worldRadioNext?.registered).toBe(false);
    expect(collided.worldRadioToggle?.registered).toBe(true);
    expect(config.get().shortcuts?.worldRadioToggleAccelerator).toBe(
      "CommandOrControl+Alt+Shift+M",
    );

    // Disabling Labs World Radio unregisters immediately with zero remaining grabs.
    radioState = { ...DEFAULT_WORLD_RADIO_STATE, labEnabled: false };
    bus.emit("world-radio.state-changed", radioState);
    expect(fake.callbacks.has("CommandOrControl+Alt+Shift+M")).toBe(false);
    expect(module.worldRadioShortcutsState().toggle.registered).toBe(false);
    expect(module.worldRadioShortcutsState().next.registered).toBe(false);

    await host.stop("quit");
  });

  it("keeps Global Dictation disabled by default, rejects reserved shortcuts fail-closed, and registers cleanly when enabled", async () => {
    const handleShortcutTriggered = vi.fn();
    const setShortcutRegistrationStatus = vi.fn();
    const globalDictation: Module & {
      handleShortcutTriggered: typeof handleShortcutTriggered;
      setShortcutRegistrationStatus: typeof setShortcutRegistrationStatus;
    } = {
      name: "GlobalDictation",
      dependsOn: [],
      start: async () => {},
      stop: async () => {},
      handleShortcutTriggered,
      setShortcutRegistrationStatus,
    };
    const quickNote: Module & {
      show: (mode?: string) => void;
      toggle: (mode?: string) => void;
    } = {
      name: "QuickNote",
      dependsOn: [],
      start: async () => {},
      stop: async () => {},
      show: vi.fn(),
      toggle: vi.fn(),
    };

    const config = new ConfigStore(path.join(tempDirectory(), "config.json"));
    const bus = new EventBus();
    const log: Logger = {
      info: () => {},
      warn: () => {},
      error: () => {},
    };
    const module = new GlobalShortcutModule();
    const host = new ModuleHost([quickNote, globalDictation, module], {
      config,
      log,
      bus,
    });

    await host.start();

    // Default disabled: zero global dictation key grabs, existing shortcuts untouched.
    expect(module.globalDictationShortcutState().enabled).toBe(false);
    expect(module.globalDictationShortcutState().registered).toBe(false);
    expect(fake.callbacks.has(QUICK_NOTE_ACCELERATOR)).toBe(true);
    expect(fake.callbacks.has(QUICK_PANEL_ACCELERATOR)).toBe(true);

    // Hand-edited reserved shortcut in config.json must NEVER be registered.
    config.update({
      globalDictation: {
        enabled: true,
        mode: "hold_to_talk",
        shortcut: "Cmd+Space",
        livePreviewEnabled: true,
        autoInject: true,
      },
    });
    module.syncGlobalDictationShortcut();
    expect(fake.callbacks.has("Cmd+Space")).toBe(false);
    expect(module.globalDictationShortcutState().registered).toBe(false);
    expect(module.globalDictationShortcutState().conflict).toBe(true);

    // Valid custom shortcut registers cleanly and invokes dictation trigger.
    config.update({
      globalDictation: {
        enabled: true,
        mode: "hands_free",
        shortcut: "CommandOrControl+Shift+Space",
        livePreviewEnabled: true,
        autoInject: true,
      },
    });
    module.syncGlobalDictationShortcut();
    expect(fake.callbacks.has("CommandOrControl+Shift+Space")).toBe(true);
    expect(module.globalDictationShortcutState().registered).toBe(true);
    expect(module.globalDictationShortcutState().conflict).toBe(false);
    fake.callbacks.get("CommandOrControl+Shift+Space")!();
    expect(handleShortcutTriggered).toHaveBeenCalledTimes(1);

    // Disabling unregisters immediately without touching Quick Note or Quick Panel.
    config.update({
      globalDictation: {
        enabled: false,
        mode: "hands_free",
        shortcut: "CommandOrControl+Shift+Space",
        livePreviewEnabled: true,
        autoInject: true,
      },
    });
    module.syncGlobalDictationShortcut();
    expect(fake.callbacks.has("CommandOrControl+Shift+Space")).toBe(false);
    expect(fake.callbacks.has(QUICK_NOTE_ACCELERATOR)).toBe(true);
    expect(fake.callbacks.has(QUICK_PANEL_ACCELERATOR)).toBe(true);

    await host.stop("quit");
  });
});
