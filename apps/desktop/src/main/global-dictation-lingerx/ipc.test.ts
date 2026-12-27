import path from "node:path";

import { describe, expect, it, vi } from "vitest";

import {
  DEFAULT_GLOBAL_DICTATION_ACCELERATOR,
  GLOBAL_DICTATION_IPC,
  type GlobalDictationStateSnapshot,
} from "../../shared/global-dictation-api.js";
import { ConfigStore } from "../config.js";
import type { Logger } from "../log.js";
import { EventBus, ModuleHost } from "../modules.js";
import { tempDirectory } from "../test-support.js";
import { GlobalDictationController } from "./controller.js";
import { registerGlobalDictationIpc } from "./ipc.js";

function setupIpcHarness() {
  const config = new ConfigStore(path.join(tempDirectory(), "config.json"));
  const bus = new EventBus();
  const log: Logger = {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  };

  let clipboardValue = "";
  const openSettings = vi.fn(async () => []);
  const controller = new GlobalDictationController({
    platform: "darwin",
    asrClient: {
      resolveRoute: async () => ({
        transcriptionDestination: "local",
        providerLabel: "Local ASR (SenseVoice)",
      }),
      transcribe: async () => ({
        text: "ipc test transcript",
        transcriptionDestination: "local",
        providerLabel: "Local ASR (SenseVoice)",
      }),
    },
    platformProbe: {
      platform: "darwin",
      secureInputProbeSupported: true,
      textInjectionSupported: true,
      probeFocusTarget: async () => ({
        status: "editable",
        isSecureInput: false,
      }),
    },
    textInjector: {
      injectText: async () => ({ ok: true, method: "paste_restore" }),
    },
    clipboard: {
      readText: () => clipboardValue,
      writeText: (text) => {
        clipboardValue = text;
      },
    },
    audioCapture: {
      start: async () => ({
        stop: async () => Buffer.from("RIFF_WAV"),
        cancel: () => undefined,
      }),
    },
    permissions: {
      permissions: {
        status: () => [
          {
            id: "screen_recording",
            state: "granted",
            relaunch_required: false,
          },
          { id: "accessibility", state: "denied", relaunch_required: false },
          { id: "microphone", state: "granted", relaunch_required: false },
        ],
        prompt: vi.fn(async () => []),
        openSettings,
      },
      openExternal: vi.fn(async () => undefined),
      relaunch: vi.fn(),
    },
  });

  const host = new ModuleHost([controller], { config, log, bus });
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  const sentEvents: Array<{ channel: string; payload: unknown }> = [];

  const cleanup = registerGlobalDictationIpc({
    handle: (channel, handler) => {
      handlers.set(channel, handler);
    },
    sendToWindow: (channel, payload) => {
      sentEvents.push({ channel, payload });
      return true;
    },
    ctx: host.ctx,
  });

  return {
    host,
    controller,
    handlers,
    sentEvents,
    openSettings,
    cleanup,
    getClipboard: () => clipboardValue,
  };
}

describe("Global Dictation Desktop IPC handlers", () => {
  it("validates settings patches strictly, rejects reserved shortcuts & unknown/prototype keys, and supports full action flow", async () => {
    const h = setupIpcHarness();
    await h.host.start();

    const getSettings = h.handlers.get(
      GLOBAL_DICTATION_IPC.globalDictationGetSettings,
    )!;
    const updateSettings = h.handlers.get(
      GLOBAL_DICTATION_IPC.globalDictationUpdateSettings,
    )!;
    const getState = h.handlers.get(
      GLOBAL_DICTATION_IPC.globalDictationGetState,
    )!;
    const startTest = h.handlers.get(
      GLOBAL_DICTATION_IPC.globalDictationStartTestSession,
    )!;
    const stopTest = h.handlers.get(
      GLOBAL_DICTATION_IPC.globalDictationStopTestSession,
    )!;
    const cancelSession = h.handlers.get(
      GLOBAL_DICTATION_IPC.globalDictationCancelSession,
    )!;
    const copyLast = h.handlers.get(
      GLOBAL_DICTATION_IPC.globalDictationCopyLastDictation,
    )!;
    const clearLast = h.handlers.get(
      GLOBAL_DICTATION_IPC.globalDictationClearLastDictation,
    )!;
    const openAcc = h.handlers.get(
      GLOBAL_DICTATION_IPC.globalDictationOpenAccessibilitySettings,
    )!;
    const setExpanded = h.handlers.get(
      GLOBAL_DICTATION_IPC.globalDictationSetPreviewExpanded,
    )!;

    expect(getSettings()).toEqual({
      enabled: false,
      mode: "hold_to_talk",
      shortcut: DEFAULT_GLOBAL_DICTATION_ACCELERATOR,
      livePreviewEnabled: true,
      autoInject: true,
    });

    // Rejects unknown fields (.strict()).
    expect(() =>
      updateSettings({ enabled: true, unknownFlag: true }),
    ).toThrow();

    // Rejects prototype pollution keys.
    expect(() =>
      updateSettings(JSON.parse('{"enabled":true,"__proto__":{"polluted":1}}')),
    ).toThrow();

    // Rejects reserved OS shortcuts with structured code.
    expect(() => updateSettings({ shortcut: "Cmd+Space" })).toThrow(
      /RESERVED_SHORTCUT/,
    );
    expect(() => updateSettings({ shortcut: "Ctrl+Space" })).toThrow(
      /RESERVED_SHORTCUT/,
    );
    expect(() => updateSettings({ shortcut: "Alt+F4" })).toThrow(
      /RESERVED_SHORTCUT/,
    );
    expect(() => updateSettings({ shortcut: "Shift+D" })).toThrow(
      /INVALID_FORMAT/,
    );

    // Valid settings update persists and pushes state event to main window.
    const updated = updateSettings({
      enabled: true,
      mode: "hands_free",
      shortcut: "CommandOrControl+Shift+Space",
      livePreviewEnabled: true,
      autoInject: true,
    });
    expect(updated).toEqual({
      enabled: true,
      mode: "hands_free",
      shortcut: "CommandOrControl+Shift+Space",
      livePreviewEnabled: true,
      autoInject: true,
    });

    // Reset shortcut via null.
    const reset = updateSettings({ shortcut: null });
    expect(reset).toMatchObject({
      shortcut: DEFAULT_GLOBAL_DICTATION_ACCELERATOR,
    });

    // Test session start -> stop returns transcript directly while keeping broadcast state clean.
    const started = (await startTest()) as {
      ok: boolean;
      state: GlobalDictationStateSnapshot;
    };
    expect(started.ok).toBe(true);
    expect(started.state.testSession).toBe(true);
    expect(started.state.state).toBe("listening");

    const expanded = setExpanded(true) as GlobalDictationStateSnapshot;
    expect(expanded.previewExpanded).toBe(true);
    expect(() => setExpanded("not-a-bool")).toThrow();

    const stopped = (await stopTest()) as {
      ok: boolean;
      testTranscript?: string;
      state: GlobalDictationStateSnapshot;
    };
    expect(stopped.ok).toBe(true);
    expect(stopped.testTranscript).toBe("ipc test transcript");
    expect(stopped.state.hasLastDictation).toBe(true);
    expect(stopped.state.previewText).toBe("");

    // Copy last dictation from RAM to clipboard.
    const copied = (await copyLast()) as { ok: boolean; copiedChars: number };
    expect(copied.ok).toBe(true);
    expect(copied.copiedChars).toBe("ipc test transcript".length);
    expect(h.getClipboard()).toBe("ipc test transcript");

    // Clear last dictation wipes RAM buffer.
    const cleared = clearLast() as GlobalDictationStateSnapshot;
    expect(cleared.hasLastDictation).toBe(false);

    // Cancel session & openAccessibilitySettings.
    await startTest();
    const cancelled = (await cancelSession()) as {
      ok: boolean;
      state: GlobalDictationStateSnapshot;
    };
    expect(cancelled.ok).toBe(true);
    expect(cancelled.state.stopReason).toBe("user_escape");

    const permRes = (await openAcc()) as { ok: boolean; opened: boolean };
    expect(permRes.ok).toBe(true);
    expect(permRes.opened).toBe(true);
    expect(h.openSettings).toHaveBeenCalledWith("accessibility");

    expect((getState() as GlobalDictationStateSnapshot).enabled).toBe(true);
    expect(
      h.sentEvents.some(
        (evt) => evt.channel === GLOBAL_DICTATION_IPC.globalDictationStateEvent,
      ),
    ).toBe(true);

    h.cleanup();
    await h.host.stop("quit");
  });
});
