import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { PassThrough } from "node:stream";

import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  DEFAULT_GLOBAL_DICTATION_ACCELERATOR,
  GLOBAL_DICTATION_MAX_DURATION_MS,
  type GlobalDictationStateSnapshot,
  type GlobalDictationTranscriptionDestination,
} from "../../shared/global-dictation-api.js";
import { ConfigStore } from "../config.js";
import type { Logger } from "../log.js";
import { EventBus, ModuleHost } from "../modules.js";
import type { DesktopPermissionHost } from "../system-permissions.js";
import { tempDirectory } from "../test-support.js";
import type { GlobalDictationAsrClient } from "./asr-client.js";
import {
  AudioCaptureError,
  DEFAULT_CAPTURE_STARTUP_PROBE_MS,
  createDefaultAudioCapture,
} from "./audio-capture.js";
import type {
  GlobalDictationCapsulePayload,
  GlobalDictationCapsuleView,
} from "./capsule-window.js";
import {
  GlobalDictationController,
  type GlobalDictationAudioCapture,
  type GlobalDictationEscapeHook,
} from "./controller.js";
import {
  createDefaultTextInjector,
  type GlobalDictationFocusProbeResult,
  type GlobalDictationInjectResult,
  type GlobalDictationPlatformProbe,
  type GlobalDictationTextInjector,
} from "./platform-probes.js";

function readAllFilesRecursively(dir: string): string {
  let out = "";
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out += readAllFilesRecursively(full);
    } else if (entry.isFile()) {
      out += readFileSync(full, "utf8");
    }
  }
  return out;
}

interface HarnessOptions {
  readonly platform?: NodeJS.Platform;
  readonly destination?: GlobalDictationTranscriptionDestination;
  readonly providerLabel?: string;
  readonly finalText?: string;
  readonly partialText?: string;
  readonly probeResult?: GlobalDictationFocusProbeResult;
  readonly probeThrows?: boolean;
  readonly injectResult?: GlobalDictationInjectResult;
  readonly accessibilityState?: "granted" | "denied" | "not_determined";
  readonly microphoneState?: "granted" | "denied" | "not_determined";
  readonly meetingRecordingInitiallyActive?: boolean;
}

function createHarness(opts: HarnessOptions = {}) {
  const userDataDir = tempDirectory();
  const configFile = path.join(userDataDir, "config.json");
  const config = new ConfigStore(configFile);
  const bus = new EventBus();
  const logs: Array<{
    level: string;
    event: string;
    fields?: Record<string, unknown>;
  }> = [];
  const log: Logger = {
    info: (event, fields) => logs.push({ level: "info", event, fields }),
    warn: (event, fields) => logs.push({ level: "warn", event, fields }),
    error: (event, fields) => logs.push({ level: "error", event, fields }),
  };

  let destination: GlobalDictationTranscriptionDestination =
    opts.destination ?? "local";
  let providerLabel =
    opts.providerLabel ??
    (destination === "cloud"
      ? "Cloud Transcription (Soniox)"
      : "Local ASR (SenseVoice)");
  let finalText = opts.finalText ?? "dictated sentence";
  const partialText = opts.partialText ?? "dictated...";
  let probeResult: GlobalDictationFocusProbeResult = opts.probeResult ?? {
    status: "editable",
    isSecureInput: false,
    appName: "Notes",
    role: "AXTextArea",
  };
  let probeThrows = opts.probeThrows ?? false;
  let injectResult: GlobalDictationInjectResult = opts.injectResult ?? {
    ok: true,
    method: "paste_restore",
  };
  let accessibilityState = opts.accessibilityState ?? "granted";
  const microphoneState = opts.microphoneState ?? "granted";
  let meetingActive = opts.meetingRecordingInitiallyActive ?? false;
  let meetingListener: ((active: boolean) => void) | undefined;

  let clipboardText = "original-clipboard";
  const clipboard = {
    readText: vi.fn(() => clipboardText),
    writeText: vi.fn((text: string) => {
      clipboardText = text;
    }),
  };

  const allocatedBuffers: Uint8Array[] = [];
  const capsulePayloads: GlobalDictationCapsulePayload[] = [];
  let capsuleVisible = false;
  const capsuleView: GlobalDictationCapsuleView = {
    showInactive: vi.fn((payload) => {
      capsuleVisible = true;
      capsulePayloads.push(payload);
    }),
    update: vi.fn((payload) => {
      capsulePayloads.push(payload);
    }),
    setExpanded: vi.fn(),
    setLanguage: vi.fn(),
    hide: vi.fn(() => {
      capsuleVisible = false;
    }),
    isVisible: vi.fn(() => capsuleVisible),
    destroy: vi.fn(() => {
      capsuleVisible = false;
    }),
  };

  let onEscapeCallback: (() => void) | undefined;
  const escapeHook: GlobalDictationEscapeHook = {
    register: vi.fn((cb) => {
      onEscapeCallback = cb;
    }),
    unregister: vi.fn(() => {
      onEscapeCallback = undefined;
    }),
  };

  let lastPartialEmitter:
    | ((wav: Buffer, elapsedMs: number) => void)
    | undefined;
  let lastCaptureAbortSignal: AbortSignal | undefined;
  const captureCancelSpy = vi.fn();
  const captureStopSpy = vi.fn(async () => Buffer.from("RIFF_FINAL_WAV"));
  const audioCaptureStartSpy = vi.fn(
    async ({
      onPartialAudio,
      signal,
    }: Parameters<GlobalDictationAudioCapture["start"]>[0]) => {
      lastPartialEmitter = onPartialAudio;
      lastCaptureAbortSignal = signal;
      return {
        stop: captureStopSpy,
        cancel: captureCancelSpy,
      };
    },
  );

  const asrTranscribeSpy = vi.fn(
    async ({
      partial,
    }: {
      wav: Buffer;
      partial: boolean;
      signal: AbortSignal;
    }) => ({
      text: partial ? partialText : finalText,
      transcriptionDestination: destination,
      providerLabel,
    }),
  );

  const asrClient: GlobalDictationAsrClient = {
    resolveRoute: vi.fn(async () => ({
      transcriptionDestination: destination,
      providerLabel,
    })),
    transcribe: asrTranscribeSpy,
  };

  const platformProbe: GlobalDictationPlatformProbe = {
    platform: opts.platform ?? "darwin",
    secureInputProbeSupported: true,
    textInjectionSupported: true,
    probeFocusTarget: vi.fn(async () => {
      if (probeThrows) throw new Error("AX probe crashed");
      return probeResult;
    }),
  };

  const textInjector: GlobalDictationTextInjector = {
    injectText: vi.fn(async () => injectResult),
  };

  const openSettingsSpy = vi.fn(async () => []);
  const permissions: DesktopPermissionHost = {
    permissions: {
      status: () => [
        { id: "screen_recording", state: "granted", relaunch_required: false },
        {
          id: "accessibility",
          state: accessibilityState,
          relaunch_required: false,
        },
        {
          id: "microphone",
          state: microphoneState,
          relaunch_required: false,
        },
      ],
      prompt: vi.fn(async () => []),
      openSettings: openSettingsSpy,
    },
    openExternal: vi.fn(async () => undefined),
    relaunch: vi.fn(),
  };

  const emittedStates: GlobalDictationStateSnapshot[] = [];
  bus.on("global-dictation.changed", (snapshot) => {
    emittedStates.push(snapshot);
  });

  let nowMs = 1_000_000;
  const controller = new GlobalDictationController({
    platform: opts.platform ?? "darwin",
    asrClient,
    platformProbe,
    textInjector,
    clipboard,
    audioCapture: { start: audioCaptureStartSpy },
    capsuleView,
    permissions,
    meetingRecordingMonitor: {
      isMeetingRecordingActive: () => meetingActive,
      subscribe: (listener) => {
        meetingListener = listener;
        return () => {
          meetingListener = undefined;
        };
      },
    },
    escapeHook,
    memoryBufferOptions: {
      allocate: (size) => {
        const buf = new Uint8Array(size);
        allocatedBuffers.push(buf);
        return buf;
      },
    },
    now: () => nowMs,
  });

  const host = new ModuleHost([controller], { config, log, bus });

  return {
    userDataDir,
    configFile,
    config,
    bus,
    logs,
    controller,
    host,
    clipboard,
    setCapsuleVisible: (next: boolean) => {
      capsuleVisible = next;
    },
    capsuleView,
    capsulePayloads,
    escapeHook,
    asrClient,
    asrTranscribeSpy,
    platformProbe,
    textInjector,
    openSettingsSpy,
    audioCaptureStartSpy,
    captureCancelSpy,
    captureStopSpy,
    allocatedBuffers,
    emittedStates,
    triggerEscape: () => onEscapeCallback?.(),
    emitPartialAudio: (elapsedMs = 1_500) =>
      lastPartialEmitter?.(Buffer.from("RIFF_PARTIAL_WAV"), elapsedMs),
    getLastCaptureAbortSignal: () => lastCaptureAbortSignal,
    setNow: (ms: number) => {
      nowMs = ms;
    },
    setDestination: (
      nextDest: GlobalDictationTranscriptionDestination,
      nextLabel: string,
    ) => {
      destination = nextDest;
      providerLabel = nextLabel;
    },
    setFinalText: (text: string) => {
      finalText = text;
    },
    setProbeResult: (next: GlobalDictationFocusProbeResult) => {
      probeResult = next;
      probeThrows = false;
    },
    setProbeThrows: (throws: boolean) => {
      probeThrows = throws;
    },
    setInjectResult: (next: GlobalDictationInjectResult) => {
      injectResult = next;
    },
    setAccessibilityState: (next: "granted" | "denied" | "not_determined") => {
      accessibilityState = next;
    },
    setMeetingActive: (active: boolean) => {
      meetingActive = active;
      meetingListener?.(active);
    },
    getClipboardText: () => clipboardText,
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("GlobalDictationController", () => {
  it("starts disabled by default without grabbing shortcuts or showing capsule", async () => {
    const h = createHarness();
    await h.host.start();

    expect(h.controller.getSettings()).toEqual({
      enabled: false,
      mode: "hold_to_talk",
      shortcut: DEFAULT_GLOBAL_DICTATION_ACCELERATOR,
      livePreviewEnabled: true,
      autoInject: true,
    });
    const state = h.controller.getState();
    expect(state.state).toBe("disabled");
    expect(state.hasLastDictation).toBe(false);
    expect(state.maxDurationMs).toBe(GLOBAL_DICTATION_MAX_DURATION_MS);
    expect(h.capsuleView.showInactive).not.toHaveBeenCalled();

    const pressResult = await h.controller.handleShortcutPress();
    expect(pressResult.ok).toBe(false);
    expect(h.audioCaptureStartSpy).not.toHaveBeenCalled();

    await h.host.stop("quit");
  });

  it("supports Hold-to-Talk and Hands-Free dual interaction modes with non-activating live preview", async () => {
    const h = createHarness({
      partialText: "hello world",
      finalText: "hello world!",
    });
    await h.host.start();
    h.controller.updateSettings({ enabled: true, mode: "hold_to_talk" });

    // Hold-to-Talk: press starts, key repeat is ignored, release finalizes & injects.
    const started = await h.controller.handleShortcutPress();
    expect(started.ok).toBe(true);
    expect(started.state.state).toBe("listening");
    expect(h.capsuleView.showInactive).toHaveBeenCalledTimes(1);

    await h.controller.handleShortcutPress({ repeat: true });
    expect(h.audioCaptureStartSpy).toHaveBeenCalledTimes(1);

    h.emitPartialAudio(1200);
    await vi.waitFor(() => {
      expect(h.controller.getState().previewText).toBe("hello world");
    });

    const released = await h.controller.handleShortcutRelease();
    expect(released.ok).toBe(true);
    expect(released.state.state).toBe("idle");
    expect(released.state.stopReason).toBe("user_release");
    expect(h.textInjector.injectText).toHaveBeenCalledWith(
      "hello world!",
      expect.objectContaining({ targetAppName: "Notes" }),
    );
    expect(h.capsuleView.hide).toHaveBeenCalled();

    // Hands-Free: first press starts, release is a no-op, second press finalizes.
    h.controller.updateSettings({ mode: "hands_free" });
    await h.controller.handleShortcutPress();
    expect(h.controller.getState().state).toBe("listening");

    await h.controller.handleShortcutRelease();
    expect(h.controller.getState().state).toBe("listening");
    expect(h.textInjector.injectText).toHaveBeenCalledTimes(1);

    const toggledOff = await h.controller.handleShortcutPress();
    expect(toggledOff.ok).toBe(true);
    expect(toggledOff.state.state).toBe("idle");
    expect(toggledOff.state.stopReason).toBe("user_toggle");
    expect(h.textInjector.injectText).toHaveBeenCalledTimes(2);

    await h.host.stop("quit");
  });

  it("Esc cancel immediately aborts capture & ASR, hides capsule, and NEVER injects partial text", async () => {
    const h = createHarness({
      partialText: "partial should vanish",
      finalText: "should never be injected",
    });
    await h.host.start();
    h.controller.updateSettings({ enabled: true, mode: "hands_free" });

    await h.controller.handleShortcutPress();
    h.emitPartialAudio(800);
    await vi.waitFor(() => {
      expect(h.controller.getState().previewText).toBe("partial should vanish");
    });

    const abortSignal = h.getLastCaptureAbortSignal();
    expect(abortSignal?.aborted).toBe(false);

    h.triggerEscape();

    expect(abortSignal?.aborted).toBe(true);
    expect(h.captureCancelSpy).toHaveBeenCalledTimes(1);
    expect(h.textInjector.injectText).not.toHaveBeenCalled();
    expect(h.controller.getState().state).toBe("idle");
    expect(h.controller.getState().stopReason).toBe("user_escape");
    expect(h.controller.getState().previewText).toBe("");
    expect(h.controller.getState().hasLastDictation).toBe(false);
    expect(h.capsuleView.hide).toHaveBeenCalled();

    await h.host.stop("quit");
  });

  it("Guard 1: 5-minute auto-circuit-breaker stops open-mic capture at exactly 300,000 ms", async () => {
    vi.useFakeTimers();
    const h = createHarness({ finalText: "auto finalized at five minutes" });
    await h.host.start();
    h.controller.updateSettings({ enabled: true, mode: "hands_free" });

    await h.controller.handleShortcutPress();
    expect(h.controller.getState().state).toBe("listening");

    await vi.advanceTimersByTimeAsync(GLOBAL_DICTATION_MAX_DURATION_MS - 1);
    expect(h.controller.getState().state).toBe("listening");
    expect(h.captureStopSpy).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(h.captureStopSpy).toHaveBeenCalledTimes(1);
    expect(h.controller.getState().stopReason).toBe("max_duration_reached");
    expect(h.controller.getState().state).toBe("idle");
    expect(h.textInjector.injectText).toHaveBeenCalledWith(
      "auto finalized at five minutes",
      expect.anything(),
    );

    await h.host.stop("quit");
  });

  it("Guard 2: active meeting recording blocks start and preempts mid-dictation without injecting", async () => {
    const h = createHarness({
      meetingRecordingInitiallyActive: true,
      finalText: "must never inject",
    });
    await h.host.start();
    h.controller.updateSettings({ enabled: true, mode: "hands_free" });

    // Start blocked while meeting recording is active.
    const blockedStart = await h.controller.handleShortcutPress();
    expect(blockedStart.ok).toBe(false);
    expect(blockedStart.blockedReason).toBe("meeting_recording_active");
    expect(blockedStart.state.state).toBe("blocked");
    expect(h.audioCaptureStartSpy).not.toHaveBeenCalled();

    // Ending meeting recording restores idle readiness.
    h.setMeetingActive(false);
    expect(h.controller.getState().state).toBe("idle");
    expect(h.controller.getState().blockedReason).toBeNull();

    // Start dictation, then start a meeting recording mid-session -> immediate preempt.
    await h.controller.handleShortcutPress();
    expect(h.controller.getState().state).toBe("listening");

    h.bus.emit("meeting-recording.changed", true);

    expect(h.captureCancelSpy).toHaveBeenCalledTimes(1);
    expect(h.textInjector.injectText).not.toHaveBeenCalled();
    expect(h.controller.getState().state).toBe("blocked");
    expect(h.controller.getState().blockedReason).toBe(
      "meeting_recording_active",
    );
    expect(h.controller.getState().stopReason).toBe("meeting_recording_active");

    await h.host.stop("quit");
  });

  it("Guard 3: secure/password field and ambiguous probe errors fail closed without EVER calling textInjector", async () => {
    const h = createHarness({
      finalText: "do-not-type-into-password",
      probeResult: {
        status: "secure_field",
        isSecureInput: true,
        role: "AXSecureTextField",
      },
    });
    await h.host.start();
    h.controller.updateSettings({ enabled: true, mode: "hold_to_talk" });

    // Case A: Explicit secure field.
    await h.controller.handleShortcutPress();
    const secureRes = await h.controller.handleShortcutRelease();
    expect(secureRes.ok).toBe(false);
    expect(secureRes.blockedReason).toBe("secure_text_field");
    expect(secureRes.state.state).toBe("fallback_memory_only");
    expect(secureRes.state.hasLastDictation).toBe(true);
    expect(secureRes.state.previewText).toBe("");
    expect(h.textInjector.injectText).not.toHaveBeenCalled();

    // Case B: Ambiguous probe error -> fail closed.
    h.setProbeResult({
      status: "probe_error",
      isSecureInput: true,
      detail: "probe timed out",
    });
    await h.controller.handleShortcutPress();
    const errorRes = await h.controller.handleShortcutRelease();
    expect(errorRes.ok).toBe(false);
    expect(errorRes.blockedReason).toBe("secure_text_field");
    expect(errorRes.state.state).toBe("fallback_memory_only");
    expect(h.textInjector.injectText).not.toHaveBeenCalled();

    // Case C: Probe throws exception -> fail closed.
    h.setProbeThrows(true);
    await h.controller.handleShortcutPress();
    const throwRes = await h.controller.handleShortcutRelease();
    expect(throwRes.ok).toBe(false);
    expect(throwRes.blockedReason).toBe("secure_text_field");
    expect(throwRes.state.state).toBe("fallback_memory_only");
    expect(h.textInjector.injectText).not.toHaveBeenCalled();

    // User can still explicitly copy from RAM via copyLastDictation().
    const copied = await h.controller.copyLastDictation();
    expect(copied).toEqual({
      ok: true,
      copiedChars: "do-not-type-into-password".length,
      hasLastDictation: true,
    });
    expect(h.getClipboardText()).toBe("do-not-type-into-password");

    await h.host.stop("quit");
  });

  it("Guard 4: focus-loss & missing-accessibility fallback retains only last dictation in RAM and zeroizes bytes on disable, clear, and quit", async () => {
    const firstSecret = "FIRST_FALLBACK_DICTATION_1111";
    const secondSecret = "SECOND_FALLBACK_DICTATION_2222";
    const h = createHarness({
      finalText: firstSecret,
      accessibilityState: "denied",
    });
    await h.host.start();
    h.controller.updateSettings({ enabled: true, mode: "hold_to_talk" });

    // Missing macOS Accessibility permission -> memory fallback + openAccessibilitySettings guidance.
    await h.controller.handleShortcutPress();
    const missingPerm = await h.controller.handleShortcutRelease();
    expect(missingPerm.ok).toBe(false);
    expect(missingPerm.blockedReason).toBe("accessibility_permission_missing");
    expect(missingPerm.state.state).toBe("fallback_memory_only");
    expect(missingPerm.state.hasLastDictation).toBe(true);
    expect(missingPerm.state.permissions.accessibilityGuidanceRequired).toBe(
      true,
    );
    expect(h.textInjector.injectText).not.toHaveBeenCalled();

    const permRes = await h.controller.openAccessibilitySettings();
    expect(permRes.ok).toBe(true);
    expect(permRes.opened).toBe(true);
    expect(h.openSettingsSpy).toHaveBeenCalledWith("accessibility");

    const firstBuf = h.allocatedBuffers[0]!;
    expect(firstBuf.some((b) => b !== 0)).toBe(true);

    // Focus-loss fallback overwrites & zeroizes prior RAM buffer.
    h.setAccessibilityState("granted");
    h.setProbeResult({ status: "no_focus", isSecureInput: false });
    h.setFinalText(secondSecret);
    await h.controller.handleShortcutPress();
    const focusLost = await h.controller.handleShortcutRelease();
    expect(focusLost.blockedReason).toBe("focus_lost");
    expect(firstBuf.every((b) => b === 0)).toBe(true);

    const secondBuf = h.allocatedBuffers[1]!;
    expect(secondBuf.some((b) => b !== 0)).toBe(true);

    const copyOk = await h.controller.copyLastDictation();
    expect(copyOk.ok).toBe(true);
    expect(h.getClipboardText()).toBe(secondSecret);

    // 1. Zeroize on explicit clearLastDictation().
    const clearedState = h.controller.clearLastDictation();
    expect(clearedState.hasLastDictation).toBe(false);
    expect(clearedState.lastDictationCharCount).toBe(0);
    expect(secondBuf.every((b) => b === 0)).toBe(true);
    expect((await h.controller.copyLastDictation()).ok).toBe(false);

    // 2. Zeroize on enabled: false.
    await h.controller.handleShortcutPress();
    await h.controller.handleShortcutRelease();
    const thirdBuf = h.allocatedBuffers[2]!;
    expect(thirdBuf.some((b) => b !== 0)).toBe(true);

    h.controller.updateSettings({ enabled: false });
    expect(h.controller.getState().state).toBe("disabled");
    expect(h.controller.getState().hasLastDictation).toBe(false);
    expect(thirdBuf.every((b) => b === 0)).toBe(true);

    // 3. Zeroize on app quit / dispose.
    h.controller.updateSettings({ enabled: true });
    await h.controller.handleShortcutPress();
    await h.controller.handleShortcutRelease();
    const fourthBuf = h.allocatedBuffers[3]!;
    expect(fourthBuf.some((b) => b !== 0)).toBe(true);

    await h.host.stop("quit");
    expect(fourthBuf.every((b) => b === 0)).toBe(true);
    expect(h.controller.getState().hasLastDictation).toBe(false);
    expect(h.capsuleView.destroy).toHaveBeenCalled();
  });

  it("writes ZERO plaintext dictation text to disk, config.json, logs, or fallback broadcast events", async () => {
    const secretText = "ULTRA_CONFIDENTIAL_DICTATION_SENTINEL_88421";
    const h = createHarness({
      finalText: secretText,
      probeResult: { status: "secure_field", isSecureInput: true },
    });
    await h.host.start();
    h.controller.updateSettings({
      enabled: true,
      mode: "hold_to_talk",
      livePreviewEnabled: true,
    });

    await h.controller.handleShortcutPress();
    await h.controller.handleShortcutRelease();
    await h.controller.copyLastDictation();

    // Check every file on disk under userDataDir (including config.json).
    const allDiskContent = readAllFilesRecursively(h.userDataDir);
    expect(allDiskContent).not.toContain(secretText);

    // Check every captured logger record.
    expect(JSON.stringify(h.logs)).not.toContain(secretText);

    // Check broadcast state snapshot during fallback_memory_only never carries raw text.
    const latestState = h.emittedStates[h.emittedStates.length - 1]!;
    expect(latestState.state).toBe("fallback_memory_only");
    expect(latestState.hasLastDictation).toBe(true);
    expect(JSON.stringify(latestState)).not.toContain(secretText);

    // Check capsule payload during fallback_memory_only never carries raw text.
    const latestCapsule = h.capsulePayloads[h.capsulePayloads.length - 1]!;
    expect(JSON.stringify(latestCapsule)).not.toContain(secretText);

    await h.host.stop("quit");
  });

  it("exposes honest local vs cloud transcriptionDestination attribution on state and capsule", async () => {
    const h = createHarness({
      destination: "cloud",
      providerLabel: "Cloud Transcription (Soniox)",
      finalText: "cloud dictation text",
    });
    await h.host.start();
    h.controller.updateSettings({ enabled: true, mode: "hold_to_talk" });

    await h.controller.handleShortcutPress();
    expect(h.controller.getState().transcriptionDestination).toBe("cloud");
    expect(h.controller.getState().providerLabel).toBe(
      "Cloud Transcription (Soniox)",
    );
    expect(h.capsulePayloads[0]?.transcriptionDestination).toBe("cloud");

    await h.controller.handleShortcutRelease();

    h.setDestination("local", "Local ASR (Qwen3-ASR)");
    await h.controller.handleShortcutPress();
    expect(h.controller.getState().transcriptionDestination).toBe("local");
    expect(h.controller.getState().providerLabel).toBe("Local ASR (Qwen3-ASR)");
    await h.controller.handleShortcutRelease();

    await h.host.stop("quit");
  });

  it("property: random action sequences uphold secure-field exclusion, broadcast privacy, and zeroization invariants", async () => {
    type Op =
      | { kind: "enable" }
      | { kind: "disable" }
      | { kind: "press" }
      | { kind: "release" }
      | { kind: "escape" }
      | { kind: "meeting"; active: boolean }
      | { kind: "probe"; secure: boolean; editable: boolean }
      | { kind: "clear" };

    const opArb: fc.Arbitrary<Op> = fc.oneof(
      fc.constant({ kind: "enable" as const }),
      fc.constant({ kind: "disable" as const }),
      fc.constant({ kind: "press" as const }),
      fc.constant({ kind: "release" as const }),
      fc.constant({ kind: "escape" as const }),
      fc.boolean().map((active) => ({ kind: "meeting" as const, active })),
      fc.tuple(fc.boolean(), fc.boolean()).map(([secure, editable]) => ({
        kind: "probe" as const,
        secure,
        editable,
      })),
      fc.constant({ kind: "clear" as const }),
    );

    await fc.assert(
      fc.asyncProperty(
        fc.array(opArb, { minLength: 3, maxLength: 25 }),
        async (ops) => {
          const sentinel = "PROP_SECRET_SENTINEL_7719";
          const h = createHarness({ finalText: sentinel });
          await h.host.start();
          let currentSecure = false;

          for (const op of ops) {
            const injectCallsBefore = vi.mocked(h.textInjector.injectText).mock
              .calls.length;
            switch (op.kind) {
              case "enable":
                h.controller.updateSettings({ enabled: true });
                break;
              case "disable":
                h.controller.updateSettings({ enabled: false });
                expect(h.controller.getState().hasLastDictation).toBe(false);
                expect(
                  h.allocatedBuffers.every((buf) => buf.every((b) => b === 0)),
                ).toBe(true);
                break;
              case "press":
                await h.controller.handleShortcutPress();
                break;
              case "release":
                await h.controller.handleShortcutRelease();
                if (currentSecure) {
                  expect(
                    vi.mocked(h.textInjector.injectText).mock.calls.length,
                  ).toBe(injectCallsBefore);
                }
                break;
              case "escape":
                h.triggerEscape();
                expect(
                  vi.mocked(h.textInjector.injectText).mock.calls.length,
                ).toBe(injectCallsBefore);
                break;
              case "meeting":
                h.setMeetingActive(op.active);
                if (op.active) {
                  expect(
                    vi.mocked(h.textInjector.injectText).mock.calls.length,
                  ).toBe(injectCallsBefore);
                }
                break;
              case "probe":
                currentSecure = op.secure;
                h.setProbeResult(
                  op.secure
                    ? { status: "secure_field", isSecureInput: true }
                    : op.editable
                      ? { status: "editable", isSecureInput: false }
                      : { status: "not_editable", isSecureInput: false },
                );
                break;
              case "clear":
                h.controller.clearLastDictation();
                expect(h.controller.getState().hasLastDictation).toBe(false);
                expect(
                  h.allocatedBuffers.every((buf) => buf.every((b) => b === 0)),
                ).toBe(true);
                break;
            }

            const snap = h.controller.getState();
            if (snap.state === "fallback_memory_only") {
              expect(JSON.stringify(snap)).not.toContain(sentinel);
            }
          }

          await h.host.stop("quit");
          expect(
            h.allocatedBuffers.every((buf) => buf.every((b) => b === 0)),
          ).toBe(true);
          expect(JSON.stringify(h.logs)).not.toContain(sentinel);
        },
      ),
      { numRuns: 30 },
    );
  });

  it("R2 regression: P1-1 clipboard preservation & P1-2 TOCTOU focus switch into password field fall back cleanly to RAM without paste", async () => {
    const userDataDir = tempDirectory();
    const config = new ConfigStore(path.join(userDataDir, "config.json"));
    const bus = new EventBus();
    const logs: Array<{ event: string; fields?: Record<string, unknown> }> = [];
    const log: Logger = {
      info: (event, fields) => logs.push({ event, fields }),
      warn: (event, fields) => logs.push({ event, fields }),
      error: (event, fields) => logs.push({ event, fields }),
    };

    let clipboardText = "user-important-clipboard";
    let clipboardFormats: readonly string[] = ["text/plain"];
    let clipboardReadThrows = false;
    const writeTextSpy = vi.fn((text: string) => {
      clipboardText = text;
    });
    const clipboard = {
      availableFormats: () => clipboardFormats,
      readText: () => {
        if (clipboardReadThrows) throw new Error("clipboard read failed");
        return clipboardText;
      },
      writeText: writeTextSpy,
    };

    // Initial probe reports editable, but atomic paste detects focus switched to password box.
    const execCommand = vi.fn(async () => ({
      stdout: JSON.stringify({ status: "blocked_secure_input" }),
      stderr: "",
    }));
    const injector = createDefaultTextInjector({
      platform: "darwin",
      clipboard,
      execCommand,
    });

    const controller = new GlobalDictationController({
      platform: "darwin",
      asrClient: {
        resolveRoute: async () => ({
          transcriptionDestination: "local",
          providerLabel: "Local ASR (SenseVoice)",
        }),
        transcribe: async () => ({
          text: "toctou-protected-text",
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
          appName: "Notes",
        }),
      },
      textInjector: injector,
      clipboard,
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
            {
              id: "accessibility",
              state: "granted",
              relaunch_required: false,
            },
            {
              id: "microphone",
              state: "granted",
              relaunch_required: false,
            },
          ],
          prompt: vi.fn(async () => []),
          openSettings: vi.fn(async () => []),
        },
        openExternal: vi.fn(async () => undefined),
        relaunch: vi.fn(),
      },
    });
    const host = new ModuleHost([controller], { config, log, bus });
    await host.start();
    controller.updateSettings({ enabled: true, mode: "hold_to_talk" });

    // Case 1 (P1-2 TOCTOU): Initial probe was editable, focus jumped to password before paste.
    await controller.handleShortcutPress();
    const toctouRes = await controller.handleShortcutRelease();
    expect(toctouRes.ok).toBe(false);
    expect(toctouRes.blockedReason).toBe("secure_text_field");
    expect(toctouRes.state.state).toBe("fallback_memory_only");
    expect(toctouRes.state.hasLastDictation).toBe(true);
    expect(clipboardText).toBe("user-important-clipboard");

    // Case 2 (P1-1 image clipboard): Refuse to clobber image/png; never call writeText.
    writeTextSpy.mockClear();
    execCommand.mockClear();
    clipboardFormats = ["image/png"];
    await controller.handleShortcutPress();
    const imageRes = await controller.handleShortcutRelease();
    expect(imageRes.ok).toBe(false);
    expect(imageRes.blockedReason).toBe("clipboard_preserve_failed");
    expect(imageRes.state.state).toBe("fallback_memory_only");
    expect(writeTextSpy).not.toHaveBeenCalled();
    expect(execCommand).not.toHaveBeenCalled();

    // Case 3 (P1-1 readText throws): Refuse to mutate clipboard; never call writeText.
    clipboardFormats = ["text/plain"];
    clipboardReadThrows = true;
    await controller.handleShortcutPress();
    const readErrRes = await controller.handleShortcutRelease();
    expect(readErrRes.ok).toBe(false);
    expect(readErrRes.blockedReason).toBe("clipboard_preserve_failed");
    expect(writeTextSpy).not.toHaveBeenCalled();

    // Verify RAM fallback copy still works once clipboard is readable again.
    clipboardReadThrows = false;
    const copied = await controller.copyLastDictation();
    expect(copied.ok).toBe(true);
    expect(clipboardText).toBe("toctou-protected-text");

    await host.stop("quit");
  });

  it("R2 regression: P1-3 escalates SIGTERM -> SIGKILL for hung recorder across circuit breaker, meeting preemption, and dispose", async () => {
    vi.useFakeTimers();
    const signalsByPid = new Map<number, NodeJS.Signals[]>();
    let nextPid = 7000;

    const audioCapture = createDefaultAudioCapture({
      platform: "darwin",
      sigkillGraceMs: 200,
      exitWaitTimeoutMs: 1_000,
      spawnImpl: () => {
        const pid = ++nextPid;
        const emitter = new EventEmitter();
        const stdout = new PassThrough();
        let exitCode: number | null = null;
        let signalCode: NodeJS.Signals | null = null;
        const child = Object.assign(emitter, {
          pid,
          stdout,
          get exitCode() {
            return exitCode;
          },
          get signalCode() {
            return signalCode;
          },
          killed: false,
          kill: vi.fn((sig?: NodeJS.Signals | number) => {
            const resolved: NodeJS.Signals =
              typeof sig === "string" ? sig : "SIGTERM";
            const list = signalsByPid.get(pid) ?? [];
            list.push(resolved);
            signalsByPid.set(pid, list);
            if (resolved === "SIGKILL") {
              signalCode = "SIGKILL";
              exitCode = null;
              emitter.emit("exit", null, "SIGKILL");
              emitter.emit("close", null, "SIGKILL");
            }
            return true;
          }),
        }) as unknown as ChildProcess;
        queueMicrotask(() => emitter.emit("spawn"));
        return child;
      },
      killProcessGroup: () => {
        // Force fallback to child.kill so fake child emits exit on SIGKILL.
        throw new Error("ESRCH");
      },
    });

    const userDataDir = tempDirectory();
    const config = new ConfigStore(path.join(userDataDir, "config.json"));
    const bus = new EventBus();
    const log: Logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const controller = new GlobalDictationController({
      platform: "darwin",
      asrClient: {
        resolveRoute: async () => ({
          transcriptionDestination: "local",
          providerLabel: "Local ASR",
        }),
        transcribe: async () => ({
          text: "",
          transcriptionDestination: "local",
          providerLabel: "Local ASR",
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
      clipboard: { readText: () => "", writeText: () => undefined },
      audioCapture,
    });
    const host = new ModuleHost([controller], { config, log, bus });
    await host.start();
    controller.updateSettings({ enabled: true, mode: "hands_free" });

    // 1. 5-minute circuit breaker escalates hung child #1 to SIGKILL.
    const start1 = controller.handleShortcutPress();
    await vi.advanceTimersByTimeAsync(DEFAULT_CAPTURE_STARTUP_PROBE_MS);
    await start1;
    const pid1 = nextPid;
    await vi.advanceTimersByTimeAsync(GLOBAL_DICTATION_MAX_DURATION_MS + 200);
    expect(signalsByPid.get(pid1)).toEqual(["SIGTERM", "SIGKILL"]);

    // 2. Meeting recording preemption escalates hung child #2 to SIGKILL.
    const start2 = controller.handleShortcutPress();
    await vi.advanceTimersByTimeAsync(DEFAULT_CAPTURE_STARTUP_PROBE_MS);
    await start2;
    const pid2 = nextPid;
    bus.emit("meeting-recording.changed", true);
    expect(signalsByPid.get(pid2)).toEqual(["SIGTERM"]);
    await vi.advanceTimersByTimeAsync(200);
    expect(signalsByPid.get(pid2)).toEqual(["SIGTERM", "SIGKILL"]);

    // 3. App quit / host.stop() escalates hung child #3 to SIGKILL and waits for exit.
    bus.emit("meeting-recording.changed", false);
    const start3 = controller.handleShortcutPress();
    await vi.advanceTimersByTimeAsync(DEFAULT_CAPTURE_STARTUP_PROBE_MS);
    await start3;
    const pid3 = nextPid;
    const stopPromise = host.stop("quit");
    expect(signalsByPid.get(pid3)).toEqual(["SIGTERM"]);
    await vi.advanceTimersByTimeAsync(200);
    await stopPromise;
    expect(signalsByPid.get(pid3)).toEqual(["SIGTERM", "SIGKILL"]);
  });

  it("R3 regression (P1): cancelSession() and dispose() wait for in-flight audioCapture.start() and late teardown SIGTERM -> SIGKILL", async () => {
    vi.useFakeTimers();

    // Part A: cancelSession() while audioCapture.start() is still pending and
    // resolves late to a capture session whose teardown requires escalation.
    let resolveLateStart!: (
      session: Awaited<ReturnType<GlobalDictationAudioCapture["start"]>>,
    ) => void;
    const lateStartPromise = new Promise<
      Awaited<ReturnType<GlobalDictationAudioCapture["start"]>>
    >((resolve) => {
      resolveLateStart = resolve;
    });

    const lateSignals: NodeJS.Signals[] = [];
    let teardownDone = false;
    const userDataDir = tempDirectory();
    const config = new ConfigStore(path.join(userDataDir, "config.json"));
    const bus = new EventBus();
    const log: Logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const controller = new GlobalDictationController({
      platform: "darwin",
      asrClient: {
        resolveRoute: async () => ({
          transcriptionDestination: "local",
          providerLabel: "Local ASR",
        }),
        transcribe: async () => ({
          text: "unused",
          transcriptionDestination: "local",
          providerLabel: "Local ASR",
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
      clipboard: { readText: () => "", writeText: () => undefined },
      audioCapture: {
        start: () => lateStartPromise,
      },
    });
    const host = new ModuleHost([controller], { config, log, bus });
    await host.start();
    controller.updateSettings({ enabled: true, mode: "hands_free" });

    const pressPromise = controller.handleShortcutPress();
    await Promise.resolve();
    await Promise.resolve();

    // Cancel while start() is still pending.
    let cancelResolved = false;
    const cancelPromise = controller.cancelSession("user_escape").then((r) => {
      cancelResolved = true;
      return r;
    });
    await Promise.resolve();
    expect(cancelResolved).toBe(false);

    // Late start resolves with a hung capture needing 150ms SIGKILL escalation.
    resolveLateStart({
      stop: async () => null,
      cancel: () => {
        lateSignals.push("SIGTERM");
        return new Promise<void>((resolve) => {
          setTimeout(() => {
            lateSignals.push("SIGKILL");
            teardownDone = true;
            resolve();
          }, 150);
        });
      },
    });

    await Promise.resolve();
    await Promise.resolve();
    expect(cancelResolved).toBe(false);
    expect(teardownDone).toBe(false);

    await vi.advanceTimersByTimeAsync(150);
    await cancelPromise;
    await pressPromise;
    expect(cancelResolved).toBe(true);
    expect(teardownDone).toBe(true);
    expect(lateSignals).toEqual(["SIGTERM", "SIGKILL"]);
    expect(controller.getState().state).toBe("idle");

    await host.stop("quit");

    // Part B: dispose() while real createDefaultAudioCapture() spawn is in-flight
    // awaits full SIGTERM -> SIGKILL child exit before resolving.
    const hungSignals: NodeJS.Signals[] = [];
    const emitter = new EventEmitter();
    const stdout = new PassThrough();
    let childExited = false;
    const hungChild = Object.assign(emitter, {
      pid: 7777,
      stdout,
      get exitCode() {
        return null;
      },
      get signalCode() {
        return childExited ? ("SIGKILL" as const) : null;
      },
      killed: false,
      kill: vi.fn((sig?: NodeJS.Signals | number) => {
        const resolved: NodeJS.Signals =
          typeof sig === "string" ? sig : "SIGTERM";
        hungSignals.push(resolved);
        if (resolved === "SIGKILL") {
          childExited = true;
          emitter.emit("exit", null, "SIGKILL");
          emitter.emit("close", null, "SIGKILL");
        }
        return true;
      }),
    }) as unknown as ChildProcess;

    const realCapture = createDefaultAudioCapture({
      platform: "darwin",
      sigkillGraceMs: 180,
      exitWaitTimeoutMs: 600,
      spawnImpl: () => hungChild,
      killProcessGroup: () => {
        throw new Error("ESRCH");
      },
    });
    const controllerB = new GlobalDictationController({
      platform: "darwin",
      asrClient: {
        resolveRoute: async () => ({
          transcriptionDestination: "local",
          providerLabel: "Local ASR",
        }),
        transcribe: async () => ({
          text: "",
          transcriptionDestination: "local",
          providerLabel: "Local ASR",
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
      clipboard: { readText: () => "", writeText: () => undefined },
      audioCapture: realCapture,
    });
    const hostB = new ModuleHost([controllerB], {
      config: new ConfigStore(path.join(tempDirectory(), "config.json")),
      log,
      bus: new EventBus(),
    });
    await hostB.start();
    controllerB.updateSettings({ enabled: true, mode: "hands_free" });

    const pressB = controllerB.handleShortcutPress();
    await Promise.resolve();
    await Promise.resolve();

    let disposeResolved = false;
    const disposePromise = controllerB.dispose().then(() => {
      disposeResolved = true;
    });
    await Promise.resolve();
    expect(hungSignals).toEqual(["SIGTERM"]);
    expect(disposeResolved).toBe(false);

    await vi.advanceTimersByTimeAsync(180);
    await disposePromise;
    await pressB;
    expect(disposeResolved).toBe(true);
    expect(childExited).toBe(true);
    expect(hungSignals).toEqual(["SIGTERM", "SIGKILL"]);
  });

  it("R3 regression (P2): Windows atomic not_editable restores clipboard and falls back to RAM without pasting", async () => {
    let clipboardText = "win-saved-clipboard";
    const clipboard = {
      availableFormats: () => ["text/plain"],
      readText: () => clipboardText,
      writeText: (val: string) => {
        clipboardText = val;
      },
    };
    const execCommand = vi.fn(async () => ({
      stdout: JSON.stringify({ status: "not_editable" }),
      stderr: "",
    }));
    const controller = new GlobalDictationController({
      platform: "win32",
      asrClient: {
        resolveRoute: async () => ({
          transcriptionDestination: "local",
          providerLabel: "Local ASR",
        }),
        transcribe: async () => ({
          text: "win-fallback-dictation",
          transcriptionDestination: "local",
          providerLabel: "Local ASR",
        }),
      },
      platformProbe: {
        platform: "win32",
        secureInputProbeSupported: true,
        textInjectionSupported: true,
        probeFocusTarget: async () => ({
          status: "editable",
          isSecureInput: false,
          appName: "Notepad",
        }),
      },
      textInjector: createDefaultTextInjector({
        platform: "win32",
        clipboard,
        execCommand,
      }),
      clipboard,
      audioCapture: {
        start: async () => ({
          stop: async () => Buffer.from("RIFF_WAV"),
          cancel: () => undefined,
        }),
      },
    });
    const host = new ModuleHost([controller], {
      config: new ConfigStore(path.join(tempDirectory(), "config.json")),
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      bus: new EventBus(),
    });
    await host.start();
    controller.updateSettings({ enabled: true, mode: "hold_to_talk" });

    await controller.handleShortcutPress();
    const res = await controller.handleShortcutRelease();
    expect(res.ok).toBe(false);
    expect(res.blockedReason).toBe("no_editable_target");
    expect(res.state.state).toBe("fallback_memory_only");
    expect(res.state.hasLastDictation).toBe(true);
    expect(clipboardText).toBe("win-saved-clipboard");

    const copied = await controller.copyLastDictation();
    expect(copied.ok).toBe(true);
    expect(clipboardText).toBe("win-fallback-dictation");

    await host.stop("quit");
  });

  it("gates partial capture sampling on livePreviewEnabled/in-flight ASR, zeroizes WAV copies, and recovers on premature recorder exit", async () => {
    vi.useFakeTimers();

    const spawnedChildren: Array<{
      readonly stdout: PassThrough;
      readonly emitExit: (
        code?: number | null,
        signal?: NodeJS.Signals | null,
      ) => void;
    }> = [];

    const audioCapture = createDefaultAudioCapture({
      platform: "darwin",
      spawnImpl: () => {
        const emitter = new EventEmitter();
        const stdout = new PassThrough();
        let exitCode: number | null = null;
        let signalCode: NodeJS.Signals | null = null;
        const emitExit = (
          code: number | null = 0,
          signal: NodeJS.Signals | null = null,
        ): void => {
          if (exitCode !== null || signalCode !== null) return;
          exitCode = code;
          signalCode = signal;
          stdout.end();
          emitter.emit("exit", code, signal);
          emitter.emit("close", code, signal);
        };
        const child = Object.assign(emitter, {
          pid: 8100 + spawnedChildren.length,
          stdout,
          get exitCode() {
            return exitCode;
          },
          get signalCode() {
            return signalCode;
          },
          killed: false,
          kill: vi.fn((sig?: NodeJS.Signals | number) => {
            const resolved: NodeJS.Signals =
              typeof sig === "string" ? sig : "SIGTERM";
            emitExit(null, resolved);
            return true;
          }),
        }) as unknown as ChildProcess;
        spawnedChildren.push({ stdout, emitExit });
        queueMicrotask(() => emitter.emit("spawn"));
        return child;
      },
      killProcessGroup: () => {
        throw new Error("ESRCH");
      },
    });

    const seenPartialWavs: Buffer[] = [];
    const seenFinalWavs: Buffer[] = [];
    let resolveInFlightPartial:
      | ((value: {
          text: string;
          transcriptionDestination: "local";
          providerLabel: string;
        }) => void)
      | undefined;

    const transcribeSpy = vi.fn(
      async ({ wav, partial }: { wav: Buffer; partial: boolean }) => {
        if (partial) {
          seenPartialWavs.push(wav);
          if (seenPartialWavs.length === 1) {
            return await new Promise<{
              text: string;
              transcriptionDestination: "local";
              providerLabel: string;
            }>((resolve) => {
              resolveInFlightPartial = resolve;
            });
          }
          return {
            text: "second partial",
            transcriptionDestination: "local" as const,
            providerLabel: "Local ASR",
          };
        }
        seenFinalWavs.push(wav);
        return {
          text: "final dictated text",
          transcriptionDestination: "local" as const,
          providerLabel: "Local ASR",
        };
      },
    );

    const controller = new GlobalDictationController({
      platform: "darwin",
      asrClient: {
        resolveRoute: async () => ({
          transcriptionDestination: "local",
          providerLabel: "Local ASR",
        }),
        transcribe: transcribeSpy,
      },
      platformProbe: {
        platform: "darwin",
        secureInputProbeSupported: true,
        textInjectionSupported: true,
        probeFocusTarget: async () => ({
          status: "editable",
          isSecureInput: false,
          appName: "Notes",
        }),
      },
      textInjector: {
        injectText: async () => ({ ok: true, method: "paste_restore" }),
      },
      clipboard: { readText: () => "", writeText: () => undefined },
      audioCapture,
    });
    const host = new ModuleHost([controller], {
      config: new ConfigStore(path.join(tempDirectory(), "config.json")),
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      bus: new EventBus(),
    });
    await host.start();

    // 1. livePreviewEnabled: false -> zero partial WAVs built/sent.
    controller.updateSettings({
      enabled: true,
      mode: "hold_to_talk",
      livePreviewEnabled: false,
    });
    const firstPress = controller.handleShortcutPress();
    await vi.advanceTimersByTimeAsync(DEFAULT_CAPTURE_STARTUP_PROBE_MS);
    await firstPress;
    spawnedChildren[0]!.stdout.write(Buffer.from([1, 2, 3, 4]));
    await vi.advanceTimersByTimeAsync(4_500);
    expect(seenPartialWavs).toHaveLength(0);
    await controller.handleShortcutRelease();
    expect(seenFinalWavs).toHaveLength(1);
    expect(seenFinalWavs[0]!.every((b) => b === 0)).toBe(true);

    // 2. livePreviewEnabled: true -> skips ticks while ASR partial is in flight,
    //    and zeroizes partial WAV buffers in finally once ASR settles.
    controller.updateSettings({ livePreviewEnabled: true });
    const secondPress = controller.handleShortcutPress();
    await vi.advanceTimersByTimeAsync(DEFAULT_CAPTURE_STARTUP_PROBE_MS);
    await secondPress;
    spawnedChildren[1]!.stdout.write(Buffer.from([10, 20, 30, 40]));
    await vi.advanceTimersByTimeAsync(1_500);
    expect(seenPartialWavs).toHaveLength(1);
    expect(seenPartialWavs[0]!.some((b) => b !== 0)).toBe(true);

    // While partial #1 is still in flight, more bytes + ticks do not build another WAV.
    spawnedChildren[1]!.stdout.write(Buffer.from([50, 60, 70, 80]));
    await vi.advanceTimersByTimeAsync(4_500);
    expect(seenPartialWavs).toHaveLength(1);

    // Resolve partial #1 -> its WAV buffer is zeroized immediately.
    resolveInFlightPartial!({
      text: "first partial",
      transcriptionDestination: "local",
      providerLabel: "Local ASR",
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(seenPartialWavs[0]!.every((b) => b === 0)).toBe(true);
    expect(controller.getState().previewText).toBe("first partial");

    // Next tick picks up the buffered new bytes now that ASR is idle.
    await vi.advanceTimersByTimeAsync(1_500);
    await Promise.resolve();
    expect(seenPartialWavs).toHaveLength(2);
    expect(seenPartialWavs[1]!.every((b) => b === 0)).toBe(true);

    // 3. Premature recorder exit transitions controller cleanly out of listening.
    spawnedChildren[1]!.emitExit(1, null);
    expect(controller.getState().state).toBe("blocked");
    expect(controller.getState().blockedReason).toBe("asr_unavailable");
    expect(controller.getState().noticeMessage).toBe(
      "Microphone audio capture stopped unexpectedly.",
    );

    // Advancing past max duration emits no further partials or circuit-breaker finalize.
    const callsAfterCrash = transcribeSpy.mock.calls.length;
    await vi.advanceTimersByTimeAsync(GLOBAL_DICTATION_MAX_DURATION_MS + 5_000);
    expect(transcribeSpy.mock.calls.length).toBe(callsAfterCrash);

    await host.stop("quit");
  });

  it("propagates language.changed events to the capsule view", async () => {
    const h = createHarness();
    await h.host.start();

    h.bus.emit("language.changed", "zh-CN");
    expect(h.capsuleView.setLanguage).toHaveBeenCalledWith("zh-CN");

    h.bus.emit("language.changed", "en");
    expect(h.capsuleView.setLanguage).toHaveBeenCalledWith("en");

    await h.host.stop("quit");
  });

  it("P2-1: keeps Escape dismissal active while non-focusable fallback or blocked capsule is visible and unregisters on hide/close", async () => {
    const h = createHarness({
      finalText: "fallback text retained in memory",
      probeResult: { status: "not_editable", isSecureInput: false },
    });
    await h.host.start();
    h.controller.updateSettings({
      enabled: true,
      mode: "hold_to_talk",
      autoInject: false,
    });

    await h.controller.handleShortcutPress();
    expect(h.escapeHook.register).toHaveBeenCalledTimes(1);
    expect(h.escapeHook.unregister).not.toHaveBeenCalled();

    // Stopping listening enters fallback_memory_only with the capsule visible:
    // Escape hook MUST remain registered (never unregistered while visible).
    const fallbackRes = await h.controller.handleShortcutRelease();
    expect(fallbackRes.state.state).toBe("fallback_memory_only");
    expect(fallbackRes.state.noticeCode).toBe("auto_inject_disabled");
    expect(h.capsuleView.isVisible()).toBe(true);
    expect(h.escapeHook.unregister).not.toHaveBeenCalled();

    // Pressing Escape dismisses the non-focusable fallback capsule and unregisters Escape cleanly.
    h.triggerEscape();
    await vi.waitFor(() => {
      expect(h.capsuleView.isVisible()).toBe(false);
    });
    expect(h.controller.getState().state).toBe("idle");
    expect(h.escapeHook.unregister).toHaveBeenCalledTimes(1);
    // RAM buffer remains copyable until explicitly cleared/disabled/quit.
    expect(h.controller.getState().hasLastDictation).toBe(true);

    // Clearing last dictation while fallback capsule is visible also unregisters Escape cleanly.
    await h.controller.handleShortcutPress();
    await h.controller.handleShortcutRelease();
    expect(h.capsuleView.isVisible()).toBe(true);
    expect(h.escapeHook.register).toHaveBeenCalledTimes(2);
    expect(h.escapeHook.unregister).toHaveBeenCalledTimes(1);
    h.controller.clearLastDictation();
    expect(h.capsuleView.isVisible()).toBe(false);
    expect(h.escapeHook.unregister).toHaveBeenCalledTimes(2);

    // External capsule close/crash releases Escape hook immediately.
    await h.controller.handleShortcutPress();
    await h.controller.handleShortcutRelease();
    expect(h.escapeHook.register).toHaveBeenCalledTimes(3);
    h.capsuleView.hide();
    h.controller.handleCapsuleClosed();
    expect(h.escapeHook.unregister).toHaveBeenCalledTimes(3);

    await h.host.stop("quit");
  });

  it("P3-5: maps no-audio-input-device capture errors to actionable no_audio_input_device guidance instead of microphone_permission_missing", async () => {
    const h = createHarness({
      platform: "win32",
      microphoneState: "granted",
    });
    h.audioCaptureStartSpy.mockRejectedValueOnce(
      new AudioCaptureError(
        "no_audio_input_device",
        "No Windows microphone (DirectShow audio capture device) was found.",
      ),
    );
    await h.host.start();
    h.controller.updateSettings({ enabled: true, mode: "hold_to_talk" });

    const res = await h.controller.handleShortcutPress();
    expect(res.ok).toBe(false);
    expect(res.blockedReason).toBe("no_audio_input_device");
    expect(res.blockedReason).not.toBe("microphone_permission_missing");
    expect(res.state.state).toBe("blocked");
    expect(res.state.blockedReason).toBe("no_audio_input_device");
    expect(res.state.noticeCode).toBe("no_audio_input_device");
    expect(res.state.noticeMessage).toMatch(/No microphone detected/i);
    // Capsule stays visible with Escape active so user can dismiss the error notice.
    expect(h.capsuleView.isVisible()).toBe(true);
    expect(h.escapeHook.register).toHaveBeenCalledTimes(2);
    expect(h.escapeHook.unregister).toHaveBeenCalledTimes(1);
    h.triggerEscape();
    await vi.waitFor(() => {
      expect(h.capsuleView.isVisible()).toBe(false);
    });
    expect(h.escapeHook.unregister).toHaveBeenCalledTimes(2);

    await h.host.stop("quit");
  });

  it("aborts active listening, transcribing, and injecting sessions cleanly on external capsule visibility loss and preserves non-active dismissal", async () => {
    vi.useFakeTimers();

    const createActiveTrackingHarness = () => {
      const h = createHarness({
        finalText: "should not be injected after close",
      });
      let activeEscapeCount = 0;
      vi.mocked(h.escapeHook.register).mockImplementation(() => {
        activeEscapeCount += 1;
      });
      vi.mocked(h.escapeHook.unregister).mockImplementation(() => {
        activeEscapeCount -= 1;
      });
      return {
        ...h,
        getActiveEscapeCount: () => activeEscapeCount,
      };
    };

    // 1. External capsule close during listening aborts capture, clears timers,
    //    transitions to idle, and unregisters Escape without double-closing.
    const hListen = createActiveTrackingHarness();
    await hListen.host.start();
    hListen.controller.updateSettings({ enabled: true, mode: "hands_free" });

    await hListen.controller.handleShortcutPress();
    expect(hListen.controller.getState().state).toBe("listening");
    expect(hListen.controller.getState().capsuleVisible).toBe(true);
    expect(hListen.getActiveEscapeCount()).toBe(1);
    expect(vi.getTimerCount()).toBeGreaterThan(0);

    const listenSignal = hListen.getLastCaptureAbortSignal();
    const listenHideCallsBefore = vi.mocked(hListen.capsuleView.hide).mock.calls
      .length;
    // Simulate external close even before capsuleView.isVisible() flips.
    hListen.controller.handleCapsuleClosed();

    expect(listenSignal?.aborted).toBe(true);
    expect(hListen.captureCancelSpy).toHaveBeenCalledTimes(1);
    expect(hListen.controller.getState().state).toBe("idle");
    expect(hListen.controller.getState().activeSessionId).toBeNull();
    expect(hListen.controller.getState().capsuleVisible).toBe(false);
    expect(hListen.getActiveEscapeCount()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    expect(hListen.capsuleView.hide).toHaveBeenCalledTimes(
      listenHideCallsBefore,
    );

    // Advancing past the circuit-breaker interval never restarts capture or injects text.
    await vi.advanceTimersByTimeAsync(GLOBAL_DICTATION_MAX_DURATION_MS + 5_000);
    expect(hListen.controller.getState().state).toBe("idle");
    expect(hListen.captureStopSpy).not.toHaveBeenCalled();
    expect(hListen.textInjector.injectText).not.toHaveBeenCalled();
    expect(hListen.getActiveEscapeCount()).toBe(0);
    await hListen.host.stop("quit");

    // 2. External capsule close during transcribing aborts ASR and stays idle across ticks.
    const hTranscribe = createActiveTrackingHarness();
    let resolveTranscribe!: (value: {
      text: string;
      transcriptionDestination: "local";
      providerLabel: string;
    }) => void;
    let transcribeSignal: AbortSignal | undefined;
    hTranscribe.asrTranscribeSpy.mockImplementationOnce(
      ({ signal }) =>
        new Promise((resolve) => {
          transcribeSignal = signal;
          resolveTranscribe = resolve;
        }),
    );
    await hTranscribe.host.start();
    hTranscribe.controller.updateSettings({
      enabled: true,
      mode: "hold_to_talk",
    });

    await hTranscribe.controller.handleShortcutPress();
    const releasePromise = hTranscribe.controller.handleShortcutRelease();
    await Promise.resolve();
    await Promise.resolve();
    expect(hTranscribe.controller.getState().state).toBe("transcribing");
    expect(hTranscribe.getActiveEscapeCount()).toBe(1);

    hTranscribe.capsuleView.hide();
    const transcribeHideCallsBefore = vi.mocked(hTranscribe.capsuleView.hide)
      .mock.calls.length;
    hTranscribe.controller.handleCapsuleClosed();

    expect(transcribeSignal?.aborted).toBe(true);
    expect(hTranscribe.controller.getState().state).toBe("idle");
    expect(hTranscribe.controller.getState().activeSessionId).toBeNull();
    expect(hTranscribe.controller.getState().capsuleVisible).toBe(false);
    expect(hTranscribe.getActiveEscapeCount()).toBe(0);
    expect(hTranscribe.capsuleView.hide).toHaveBeenCalledTimes(
      transcribeHideCallsBefore,
    );

    resolveTranscribe({
      text: "late transcript",
      transcriptionDestination: "local",
      providerLabel: "Local ASR",
    });
    const transcribeOutcome = await releasePromise;
    await Promise.resolve();
    expect(transcribeOutcome.ok).toBe(false);
    expect(hTranscribe.controller.getState().state).toBe("idle");
    expect(hTranscribe.controller.getState().hasLastDictation).toBe(false);
    expect(hTranscribe.platformProbe.probeFocusTarget).not.toHaveBeenCalled();
    expect(hTranscribe.textInjector.injectText).not.toHaveBeenCalled();
    expect(hTranscribe.getActiveEscapeCount()).toBe(0);
    await hTranscribe.host.stop("quit");

    // 3. External capsule close during injecting (both focus probe and text injection)
    //    aborts active work cleanly, never falls back, and unregisters Escape.
    const hProbe = createActiveTrackingHarness();
    let resolveProbe!: (result: GlobalDictationFocusProbeResult) => void;
    let probeSignal: AbortSignal | undefined;
    vi.mocked(hProbe.platformProbe.probeFocusTarget).mockImplementationOnce(
      (signal) =>
        new Promise((resolve) => {
          probeSignal = signal;
          resolveProbe = resolve;
        }),
    );
    await hProbe.host.start();
    hProbe.controller.updateSettings({ enabled: true, mode: "hold_to_talk" });

    await hProbe.controller.handleShortcutPress();
    const probeRelease = hProbe.controller.handleShortcutRelease();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(hProbe.controller.getState().state).toBe("injecting");
    expect(hProbe.getActiveEscapeCount()).toBe(1);

    hProbe.capsuleView.hide();
    hProbe.controller.handleCapsuleClosed();
    expect(probeSignal?.aborted).toBe(true);
    expect(hProbe.controller.getState().state).toBe("idle");
    expect(hProbe.getActiveEscapeCount()).toBe(0);

    resolveProbe({
      status: "editable",
      isSecureInput: false,
      appName: "Notes",
    });
    const probeOutcome = await probeRelease;
    await Promise.resolve();
    expect(probeOutcome.ok).toBe(false);
    expect(hProbe.textInjector.injectText).not.toHaveBeenCalled();
    expect(hProbe.controller.getState().state).toBe("idle");
    expect(hProbe.controller.getState().hasLastDictation).toBe(false);
    expect(hProbe.getActiveEscapeCount()).toBe(0);
    await hProbe.host.stop("quit");

    const hInject = createActiveTrackingHarness();
    let resolveInject!: (result: GlobalDictationInjectResult) => void;
    let injectSignal: AbortSignal | undefined;
    vi.mocked(hInject.textInjector.injectText).mockImplementationOnce(
      (_text, opts) =>
        new Promise((resolve) => {
          injectSignal = opts?.signal;
          resolveInject = resolve;
        }),
    );
    await hInject.host.start();
    hInject.controller.updateSettings({ enabled: true, mode: "hold_to_talk" });

    await hInject.controller.handleShortcutPress();
    const injectRelease = hInject.controller.handleShortcutRelease();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(hInject.controller.getState().state).toBe("injecting");
    expect(hInject.getActiveEscapeCount()).toBe(1);

    hInject.capsuleView.hide();
    hInject.controller.handleCapsuleClosed();
    expect(injectSignal?.aborted).toBe(true);
    expect(hInject.controller.getState().state).toBe("idle");
    expect(hInject.getActiveEscapeCount()).toBe(0);

    resolveInject({
      ok: false,
      reason: "injection_failed",
      message: "Aborted during injection.",
    });
    const injectOutcome = await injectRelease;
    await Promise.resolve();
    expect(injectOutcome.ok).toBe(false);
    expect(hInject.controller.getState().state).toBe("idle");
    expect(hInject.controller.getState().hasLastDictation).toBe(false);
    expect(hInject.getActiveEscapeCount()).toBe(0);

    // 4. Non-active fallback_memory_only and blocked states release Escape on
    //    external visibility loss without double-closing or discarding RAM fallback.
    hInject.controller.updateSettings({ autoInject: false });
    await hInject.controller.handleShortcutPress();
    await hInject.controller.handleShortcutRelease();
    expect(hInject.controller.getState().state).toBe("fallback_memory_only");
    expect(hInject.getActiveEscapeCount()).toBe(1);

    const fallbackHideCallsBefore = vi.mocked(hInject.capsuleView.hide).mock
      .calls.length;
    hInject.controller.handleCapsuleClosed();
    expect(hInject.getActiveEscapeCount()).toBe(0);
    expect(hInject.controller.getState().capsuleVisible).toBe(false);
    expect(hInject.controller.getState().hasLastDictation).toBe(true);
    expect(hInject.capsuleView.hide).toHaveBeenCalledTimes(
      fallbackHideCallsBefore,
    );

    hInject.setMeetingActive(true);
    await hInject.controller.handleShortcutPress();
    expect(hInject.controller.getState().state).toBe("blocked");
    expect(hInject.controller.getState().capsuleVisible).toBe(true);
    expect(hInject.getActiveEscapeCount()).toBe(1);

    const blockedHideCallsBefore = vi.mocked(hInject.capsuleView.hide).mock
      .calls.length;
    hInject.controller.handleCapsuleClosed();
    expect(hInject.getActiveEscapeCount()).toBe(0);
    expect(hInject.controller.getState().capsuleVisible).toBe(false);
    expect(hInject.capsuleView.hide).toHaveBeenCalledTimes(
      blockedHideCallsBefore,
    );

    await hInject.host.stop("quit");
  });

  it("refreshes visible capsule payloads on injecting entry and across meeting-pause and clearLastDictation transitions", async () => {
    // 1. Entering injecting pushes an updated capsule payload so status does
    //    not remain stuck on transcribing while probing/inserting text.
    const h = createHarness({ finalText: "inserted sentence" });
    let resolveProbe!: (result: GlobalDictationFocusProbeResult) => void;
    vi.mocked(h.platformProbe.probeFocusTarget).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveProbe = resolve;
        }),
    );
    await h.host.start();
    h.controller.updateSettings({ enabled: true, mode: "hold_to_talk" });

    await h.controller.handleShortcutPress();
    expect(h.capsulePayloads.at(-1)?.state).toBe("listening");

    const releasePromise = h.controller.handleShortcutRelease();
    await vi.waitFor(() => {
      expect(h.controller.getState().state).toBe("injecting");
    });
    expect(h.capsulePayloads.map((payload) => payload.state)).toEqual([
      "listening",
      "transcribing",
      "injecting",
    ]);

    resolveProbe({
      status: "editable",
      isSecureInput: false,
      appName: "Notes",
    });
    const injectOutcome = await releasePromise;
    expect(injectOutcome.ok).toBe(true);
    expect(h.controller.getState().state).toBe("idle");

    // 2. When a fallback_memory_only capsule is visible, meeting pause refreshes
    //    the capsule out of fallback state and clearLastDictation refreshes
    //    hasLastDictation to false so no stale Copy/fallback state remains.
    h.controller.updateSettings({ autoInject: false });
    await h.controller.handleShortcutPress();
    await h.controller.handleShortcutRelease();
    expect(h.controller.getState().state).toBe("fallback_memory_only");
    expect(h.capsuleView.isVisible()).toBe(true);
    expect(h.capsulePayloads.at(-1)).toMatchObject({
      state: "fallback_memory_only",
      hasLastDictation: true,
    });

    h.setMeetingActive(true);
    expect(h.controller.getState().state).toBe("blocked");
    expect(h.capsulePayloads.at(-1)).toMatchObject({
      state: "blocked",
      blockedReason: "meeting_recording_active",
      noticeCode: "meeting_recording_active",
      hasLastDictation: true,
    });

    h.controller.clearLastDictation();
    expect(h.controller.getState().hasLastDictation).toBe(false);
    expect(h.capsulePayloads.at(-1)).toMatchObject({
      state: "blocked",
      blockedReason: "meeting_recording_active",
      noticeCode: "meeting_recording_active",
      hasLastDictation: false,
    });

    // Meeting pause while capsule is hidden must not pop up or update the capsule.
    h.setMeetingActive(false);
    expect(h.capsuleView.isVisible()).toBe(false);
    const payloadCountWhileHidden = h.capsulePayloads.length;
    h.setMeetingActive(true);
    expect(h.capsuleView.isVisible()).toBe(false);
    expect(h.capsulePayloads).toHaveLength(payloadCountWhileHidden);

    await h.host.stop("quit");
  });

  it("aborts the real default text injector on external capsule close without mutating clipboard or pasting, and restores clipboard when aborted post-write", async () => {
    const createDefaultInjectorController = (options: {
      readonly clipboard: {
        availableFormats?: () => readonly string[] | Promise<readonly string[]>;
        readText: () => string | Promise<string>;
        writeText: (text: string) => void | Promise<void>;
      };
      readonly execCommand: ReturnType<typeof vi.fn>;
    }) => {
      let capsuleVisible = false;
      let activeEscapeCount = 0;
      const capsuleView: GlobalDictationCapsuleView = {
        showInactive: vi.fn(() => {
          capsuleVisible = true;
        }),
        update: vi.fn(),
        setExpanded: vi.fn(),
        setLanguage: vi.fn(),
        hide: vi.fn(() => {
          capsuleVisible = false;
        }),
        isVisible: vi.fn(() => capsuleVisible),
        destroy: vi.fn(() => {
          capsuleVisible = false;
        }),
      };
      const escapeHook: GlobalDictationEscapeHook = {
        register: vi.fn(() => {
          activeEscapeCount += 1;
        }),
        unregister: vi.fn(() => {
          activeEscapeCount -= 1;
        }),
      };
      const controller = new GlobalDictationController({
        platform: "darwin",
        asrClient: {
          resolveRoute: async () => ({
            transcriptionDestination: "local",
            providerLabel: "Local ASR",
          }),
          transcribe: async () => ({
            text: "aborted dictation text",
            transcriptionDestination: "local",
            providerLabel: "Local ASR",
          }),
        },
        platformProbe: {
          platform: "darwin",
          secureInputProbeSupported: true,
          textInjectionSupported: true,
          probeFocusTarget: async () => ({
            status: "editable",
            isSecureInput: false,
            appName: "Notes",
          }),
        },
        textInjector: createDefaultTextInjector({
          platform: "darwin",
          clipboard: options.clipboard,
          execCommand: options.execCommand as unknown as Parameters<
            typeof createDefaultTextInjector
          >[0]["execCommand"],
        }),
        clipboard: options.clipboard,
        audioCapture: {
          start: async () => ({
            stop: async () => Buffer.from("RIFF_WAV"),
            cancel: () => undefined,
          }),
        },
        capsuleView,
        escapeHook,
        permissions: {
          permissions: {
            status: () => [
              {
                id: "screen_recording",
                state: "granted",
                relaunch_required: false,
              },
              {
                id: "accessibility",
                state: "granted",
                relaunch_required: false,
              },
              {
                id: "microphone",
                state: "granted",
                relaunch_required: false,
              },
            ],
            prompt: vi.fn(async () => []),
            openSettings: vi.fn(async () => []),
          },
          openExternal: vi.fn(async () => undefined),
          relaunch: vi.fn(),
        },
      });
      const host = new ModuleHost([controller], {
        config: new ConfigStore(path.join(tempDirectory(), "config.json")),
        log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
        bus: new EventBus(),
      });
      return {
        controller,
        host,
        capsuleView,
        escapeHook,
        getActiveEscapeCount: () => activeEscapeCount,
      };
    };

    // Case 1: External capsule close while the real default injector awaits clipboard.readText().
    let resolveClipboardRead!: (value: string) => void;
    let clipboardReadPending = false;
    let clipboardValue = "user-original-clipboard";
    const readPendingWriteSpy = vi.fn((value: string) => {
      clipboardValue = value;
    });
    const readPendingExecSpy = vi.fn(async () => ({
      stdout: JSON.stringify({ status: "injected" }),
      stderr: "",
    }));
    const case1 = createDefaultInjectorController({
      clipboard: {
        availableFormats: async () => ["text/plain"],
        readText: () =>
          new Promise<string>((resolve) => {
            clipboardReadPending = true;
            resolveClipboardRead = resolve;
          }),
        writeText: readPendingWriteSpy,
      },
      execCommand: readPendingExecSpy,
    });

    await case1.host.start();
    case1.controller.updateSettings({ enabled: true, mode: "hold_to_talk" });
    await case1.controller.handleShortcutPress();
    const releaseWhileReading = case1.controller.handleShortcutRelease();

    await vi.waitFor(() => {
      expect(clipboardReadPending).toBe(true);
    });
    expect(case1.controller.getState().state).toBe("injecting");
    expect(case1.getActiveEscapeCount()).toBe(1);

    case1.capsuleView.hide();
    case1.controller.handleCapsuleClosed();
    expect(case1.controller.getState().state).toBe("idle");
    expect(case1.getActiveEscapeCount()).toBe(0);

    resolveClipboardRead(clipboardValue);
    const case1Outcome = await releaseWhileReading;

    expect(case1Outcome.ok).toBe(false);
    expect(readPendingWriteSpy).not.toHaveBeenCalled();
    expect(readPendingExecSpy).not.toHaveBeenCalled();
    expect(clipboardValue).toBe("user-original-clipboard");
    expect(case1.getActiveEscapeCount()).toBe(0);
    expect(case1.controller.getState().state).toBe("idle");
    expect(case1.controller.getState().hasLastDictation).toBe(false);
    await case1.host.stop("quit");

    // Case 2: External capsule close firing between clipboard write and paste invocation:
    // paste runner MUST NOT be called and clipboard restoration MUST still run cleanly.
    let currentClipboard = "user-original-clipboard";
    let resolveDictationWrite!: () => void;
    let writeCalls = 0;
    const postWriteSpy = vi.fn((value: string) => {
      writeCalls += 1;
      currentClipboard = value;
      if (writeCalls === 1) {
        return new Promise<void>((resolve) => {
          resolveDictationWrite = resolve;
        });
      }
      return undefined;
    });
    const postWriteExecSpy = vi.fn(async () => ({
      stdout: JSON.stringify({ status: "injected" }),
      stderr: "",
    }));
    const case2 = createDefaultInjectorController({
      clipboard: {
        availableFormats: async () => ["text/plain"],
        readText: async () => currentClipboard,
        writeText: postWriteSpy,
      },
      execCommand: postWriteExecSpy,
    });

    await case2.host.start();
    case2.controller.updateSettings({ enabled: true, mode: "hold_to_talk" });
    await case2.controller.handleShortcutPress();
    const releaseDuringWrite = case2.controller.handleShortcutRelease();

    await vi.waitFor(() => {
      expect(writeCalls).toBe(1);
    });
    expect(currentClipboard).toBe("aborted dictation text");
    expect(case2.controller.getState().state).toBe("injecting");
    expect(case2.getActiveEscapeCount()).toBe(1);

    case2.capsuleView.hide();
    case2.controller.handleCapsuleClosed();
    expect(case2.controller.getState().state).toBe("idle");
    expect(case2.getActiveEscapeCount()).toBe(0);

    resolveDictationWrite();
    const case2Outcome = await releaseDuringWrite;

    expect(case2Outcome.ok).toBe(false);
    expect(postWriteExecSpy).not.toHaveBeenCalled();
    expect(postWriteSpy).toHaveBeenCalledTimes(2);
    expect(postWriteSpy).toHaveBeenNthCalledWith(1, "aborted dictation text");
    expect(postWriteSpy).toHaveBeenNthCalledWith(2, "user-original-clipboard");
    expect(currentClipboard).toBe("user-original-clipboard");
    expect(case2.getActiveEscapeCount()).toBe(0);
    expect(case2.controller.getState().state).toBe("idle");
    expect(case2.controller.getState().hasLastDictation).toBe(false);
    await case2.host.stop("quit");

    // Case 3: User Escape cancellation while availableFormats() is pending skips
    // readText, writeText, and paste runner completely without leaking Escape.
    let resolveFormats!: (formats: readonly string[]) => void;
    let formatsPending = false;
    const formatsReadSpy = vi.fn(() => "user-original-clipboard");
    const formatsWriteSpy = vi.fn();
    const formatsExecSpy = vi.fn(async () => ({
      stdout: JSON.stringify({ status: "injected" }),
      stderr: "",
    }));
    const case3 = createDefaultInjectorController({
      clipboard: {
        availableFormats: () =>
          new Promise<readonly string[]>((resolve) => {
            formatsPending = true;
            resolveFormats = resolve;
          }),
        readText: formatsReadSpy,
        writeText: formatsWriteSpy,
      },
      execCommand: formatsExecSpy,
    });

    await case3.host.start();
    case3.controller.updateSettings({ enabled: true, mode: "hold_to_talk" });
    await case3.controller.handleShortcutPress();
    const releaseDuringFormats = case3.controller.handleShortcutRelease();

    await vi.waitFor(() => {
      expect(formatsPending).toBe(true);
    });
    expect(case3.controller.getState().state).toBe("injecting");
    expect(case3.getActiveEscapeCount()).toBe(1);

    await case3.controller.cancelSession("user_escape");
    expect(case3.controller.getState().state).toBe("idle");
    expect(case3.getActiveEscapeCount()).toBe(0);

    resolveFormats(["text/plain"]);
    const case3Outcome = await releaseDuringFormats;

    expect(case3Outcome.ok).toBe(false);
    expect(formatsReadSpy).not.toHaveBeenCalled();
    expect(formatsWriteSpy).not.toHaveBeenCalled();
    expect(formatsExecSpy).not.toHaveBeenCalled();
    expect(case3.getActiveEscapeCount()).toBe(0);
    expect(case3.controller.getState().state).toBe("idle");
    expect(case3.controller.getState().hasLastDictation).toBe(false);
    await case3.host.stop("quit");
  });

  it("keeps capsule visibility reads pure across transient hides and syncs payloads and Escape on native visibility transitions", async () => {
    vi.useFakeTimers();

    // 1. Even without visibility callbacks, reading visibility during a transient
    //    hide (listening tick or fallback Escape check) never latches #capsuleVisible false.
    const hPure = createHarness({ finalText: "pure visibility check" });
    await hPure.host.start();
    hPure.controller.updateSettings({
      enabled: true,
      mode: "hands_free",
      autoInject: false,
    });

    await hPure.controller.handleShortcutPress();
    expect(hPure.controller.getState().capsuleVisible).toBe(true);

    hPure.setCapsuleVisible(false);
    const payloadsBeforeHiddenTick = hPure.capsulePayloads.length;
    hPure.setNow(1_001_000);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(hPure.controller.getState().capsuleVisible).toBe(false);
    expect(hPure.capsulePayloads).toHaveLength(payloadsBeforeHiddenTick);

    hPure.setCapsuleVisible(true);
    expect(hPure.controller.getState().capsuleVisible).toBe(true);
    hPure.controller.setPreviewExpanded(true);
    expect(hPure.capsulePayloads.at(-1)).toMatchObject({
      state: "listening",
      expanded: true,
      elapsedMs: 1_000,
    });

    await hPure.controller.handleShortcutPress();
    expect(hPure.controller.getState().state).toBe("fallback_memory_only");
    expect(hPure.controller.getState().capsuleVisible).toBe(true);

    // Triggering Escape while transiently hidden does not latch #capsuleVisible false.
    hPure.setCapsuleVisible(false);
    hPure.triggerEscape();
    expect(hPure.controller.getState().state).toBe("fallback_memory_only");

    hPure.setCapsuleVisible(true);
    expect(hPure.controller.getState().capsuleVisible).toBe(true);
    hPure.controller.setPreviewExpanded(false);
    expect(hPure.capsulePayloads.at(-1)).toMatchObject({
      state: "fallback_memory_only",
      expanded: false,
    });
    hPure.triggerEscape();
    await vi.waitFor(() => {
      expect(hPure.controller.getState().state).toBe("idle");
    });
    expect(hPure.capsuleView.isVisible()).toBe(false);
    await hPure.host.stop("quit");

    // 2. Explicit handleCapsuleVisibilityChanged(false/true) separates transient
    //    native hides from explicit close across listening, fallback, blocked, and idle.
    const hSync = createHarness({ finalText: "native visibility sync" });
    let activeEscapeCount = 0;
    let onEscapeCallback: (() => void) | undefined;
    vi.mocked(hSync.escapeHook.register).mockImplementation((cb) => {
      activeEscapeCount += 1;
      onEscapeCallback = cb;
    });
    vi.mocked(hSync.escapeHook.unregister).mockImplementation(() => {
      activeEscapeCount -= 1;
      onEscapeCallback = undefined;
    });

    await hSync.host.start();
    hSync.controller.updateSettings({
      enabled: true,
      mode: "hold_to_talk",
      autoInject: false,
    });

    await hSync.controller.handleShortcutPress();
    expect(activeEscapeCount).toBe(1);

    hSync.setCapsuleVisible(false);
    hSync.controller.handleCapsuleVisibilityChanged(false);
    expect(hSync.controller.getState().state).toBe("listening");
    expect(hSync.controller.getState().capsuleVisible).toBe(false);
    expect(hSync.captureCancelSpy).not.toHaveBeenCalled();
    expect(activeEscapeCount).toBe(1);

    hSync.setNow(1_001_000);
    await vi.advanceTimersByTimeAsync(1_000);
    hSync.setCapsuleVisible(true);
    hSync.controller.handleCapsuleVisibilityChanged(true);
    expect(hSync.controller.getState().capsuleVisible).toBe(true);
    expect(hSync.capsulePayloads.at(-1)).toMatchObject({
      state: "listening",
      elapsedMs: 1_000,
    });

    await hSync.controller.handleShortcutRelease();
    expect(hSync.controller.getState().state).toBe("fallback_memory_only");
    expect(activeEscapeCount).toBe(1);

    hSync.setCapsuleVisible(false);
    hSync.controller.handleCapsuleVisibilityChanged(false);
    expect(hSync.controller.getState().state).toBe("fallback_memory_only");
    expect(hSync.controller.getState().capsuleVisible).toBe(false);
    expect(activeEscapeCount).toBe(0);

    hSync.setCapsuleVisible(true);
    hSync.controller.handleCapsuleVisibilityChanged(true);
    expect(hSync.controller.getState().capsuleVisible).toBe(true);
    expect(activeEscapeCount).toBe(1);
    expect(hSync.capsulePayloads.at(-1)).toMatchObject({
      state: "fallback_memory_only",
      hasLastDictation: true,
    });

    hSync.controller.setPreviewExpanded(true);
    expect(hSync.capsulePayloads.at(-1)).toMatchObject({
      state: "fallback_memory_only",
      expanded: true,
    });

    onEscapeCallback?.();
    await vi.waitFor(() => {
      expect(hSync.controller.getState().state).toBe("idle");
    });
    expect(activeEscapeCount).toBe(0);

    // Blocked capsule also unregisters Escape on native hide and re-registers on native show.
    hSync.setMeetingActive(true);
    await hSync.controller.handleShortcutPress();
    expect(hSync.controller.getState().state).toBe("blocked");
    expect(hSync.controller.getState().capsuleVisible).toBe(true);
    expect(activeEscapeCount).toBe(1);

    hSync.setCapsuleVisible(false);
    hSync.controller.handleCapsuleVisibilityChanged(false);
    expect(hSync.controller.getState().capsuleVisible).toBe(false);
    expect(activeEscapeCount).toBe(0);

    hSync.setCapsuleVisible(true);
    hSync.controller.handleCapsuleVisibilityChanged(true);
    expect(hSync.controller.getState().capsuleVisible).toBe(true);
    expect(activeEscapeCount).toBe(1);
    expect(hSync.capsulePayloads.at(-1)).toMatchObject({
      state: "blocked",
      blockedReason: "meeting_recording_active",
    });

    onEscapeCallback?.();
    await vi.waitFor(() => {
      expect(hSync.capsuleView.isVisible()).toBe(false);
    });
    expect(activeEscapeCount).toBe(0);
    hSync.setMeetingActive(false);

    // Native show while idle re-hides the capsule without registering Escape.
    hSync.setCapsuleVisible(true);
    hSync.controller.handleCapsuleVisibilityChanged(true);
    expect(hSync.capsuleView.isVisible()).toBe(false);
    expect(hSync.controller.getState().capsuleVisible).toBe(false);
    expect(activeEscapeCount).toBe(0);

    await hSync.host.stop("quit");
  });

  it("disposes platformProbe cleanly on controller dispose() and zeroizeAndDispose()", async () => {
    let resolveAsyncDispose!: () => void;
    const probeDispose = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveAsyncDispose = resolve;
        }),
    );
    const clipboard = {
      availableFormats: () => ["text/plain"],
      readText: () => "",
      writeText: () => undefined,
    };
    const controller = new GlobalDictationController({
      platform: "win32",
      asrClient: {
        resolveRoute: async () => ({
          transcriptionDestination: "local",
          providerLabel: "Local ASR",
        }),
        transcribe: async () => ({
          text: "",
          transcriptionDestination: "local",
          providerLabel: "Local ASR",
        }),
      },
      platformProbe: {
        platform: "win32",
        secureInputProbeSupported: true,
        textInjectionSupported: true,
        probeFocusTarget: async () => ({
          status: "editable",
          isSecureInput: false,
        }),
        dispose: probeDispose,
      },
      textInjector: {
        injectText: async () => ({ ok: true, method: "paste_restore" }),
      },
      clipboard,
      audioCapture: {
        start: async () => ({
          stop: async () => Buffer.alloc(0),
          cancel: () => undefined,
        }),
      },
    });

    let disposeSettled = false;
    const disposePromise = controller.dispose().then(() => {
      disposeSettled = true;
    });
    await Promise.resolve();
    expect(probeDispose).toHaveBeenCalledTimes(1);
    expect(disposeSettled).toBe(false);

    resolveAsyncDispose();
    await disposePromise;
    expect(disposeSettled).toBe(true);
  });
});
