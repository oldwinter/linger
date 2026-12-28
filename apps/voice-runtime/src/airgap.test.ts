import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  enforceVoiceAirgapOnActiveSockets,
  isVoiceAirgapBlockedUrl,
  isVoiceAirgapEnabled,
  setVoiceAirgapEnvOverrideForTest,
  watchVoiceCloudSocket,
} from "./airgap.js";
import { OpenAILiveSession } from "./openai-live.js";
import { SonioxASRStream } from "./soniox.js";
import { XaiLiveSession } from "./xai-live.js";

describe("voice-runtime Air-Gapped Mode guard", () => {
  afterEach(() => {
    setVoiceAirgapEnvOverrideForTest(undefined);
    vi.useRealTimers();
  });

  it("blocks cloud Soniox, xAI, and OpenAI Live WebSocket endpoints when airgap-state.json is enabled", async () => {
    const tmpHome = fs.mkdtempSync(
      path.join(os.tmpdir(), "linger-airgap-voice-"),
    );
    try {
      fs.writeFileSync(
        path.join(tmpHome, "airgap-state.json"),
        JSON.stringify({ version: 1, enabled: true, source: "test" }),
      );
      expect(isVoiceAirgapEnabled({ LINGER_HOME: tmpHome })).toBe(true);
      expect(
        isVoiceAirgapBlockedUrl(
          "wss://stt-rt.soniox.com/transcribe-websocket",
          {
            LINGER_HOME: tmpHome,
          },
        ),
      ).toBe(true);
      expect(
        isVoiceAirgapBlockedUrl("ws://127.0.0.1:9999/local-asr", {
          LINGER_HOME: tmpHome,
        }),
      ).toBe(false);

      setVoiceAirgapEnvOverrideForTest({ LINGER_HOME: tmpHome });

      await expect(
        SonioxASRStream.connect(
          {
            apiKey: "test-key",
            model: "stt-rt-preview",
            webSocketUrl: "wss://stt-rt.soniox.com/transcribe-websocket",
          },
          new AbortController().signal,
        ),
      ).rejects.toMatchObject({ code: "airgap_blocked" });

      await expect(
        XaiLiveSession.open({
          apiKey: "test-key",
          webSocketUrl: "wss://api.x.ai/v1/realtime",
          model: "grok-2-voice",
          voice: "Ara",
          reasoningEffort: "none",
          instructions: "test",
          tools: [],
          history: [],
        }),
      ).rejects.toMatchObject({ code: "airgap_blocked", transient: false });

      await expect(
        OpenAILiveSession.open({
          apiKey: "test-key",
          setup: Promise.resolve({
            instructions: "test",
            tools: [],
            history: [],
          }),
        }),
      ).rejects.toMatchObject({ code: "airgap_blocked", transient: false });
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it("terminates already-open cloud voice sockets when Air-Gapped Mode turns ON", () => {
    const tmpHome = fs.mkdtempSync(
      path.join(os.tmpdir(), "linger-airgap-voice-warm-"),
    );
    try {
      const statePath = path.join(tmpHome, "airgap-state.json");
      fs.writeFileSync(
        statePath,
        JSON.stringify({ version: 1, enabled: false, source: "test" }),
      );
      setVoiceAirgapEnvOverrideForTest({ LINGER_HOME: tmpHome });

      let terminated = 0;
      const fakeCloudSocket = {
        terminate: () => {
          terminated += 1;
        },
        close: () => undefined,
      };
      const unregister = watchVoiceCloudSocket(
        fakeCloudSocket,
        "wss://stt-rt.soniox.com/transcribe-websocket",
      );
      expect(terminated).toBe(0);

      fs.writeFileSync(
        statePath,
        JSON.stringify({ version: 1, enabled: true, source: "test" }),
      );
      enforceVoiceAirgapOnActiveSockets();
      expect(terminated).toBe(1);
      unregister();
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it("keeps the polling fallback when the state watcher emits an OS error", () => {
    const tmpHome = fs.mkdtempSync(
      path.join(os.tmpdir(), "linger-airgap-voice-watch-"),
    );
    const fakeWatcher = Object.assign(new EventEmitter(), {
      close: vi.fn(),
      unref: vi.fn(),
    }) as unknown as fs.FSWatcher;
    const watchSpy = vi.spyOn(fs, "watch").mockReturnValue(fakeWatcher);
    try {
      fs.writeFileSync(
        path.join(tmpHome, "airgap-state.json"),
        JSON.stringify({ version: 1, enabled: false, source: "test" }),
      );
      setVoiceAirgapEnvOverrideForTest({ LINGER_HOME: tmpHome });
      const unregister = watchVoiceCloudSocket(
        { close: () => undefined },
        "wss://stt-rt.soniox.com/transcribe-websocket",
      );

      expect(() =>
        fakeWatcher.emit("error", new Error("EMFILE")),
      ).not.toThrow();
      expect(fakeWatcher.close).toHaveBeenCalledTimes(1);
      unregister();
    } finally {
      watchSpy.mockRestore();
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it("detaches close listeners and clears the polling interval when unregistered", () => {
    vi.useFakeTimers();
    const tmpHome = fs.mkdtempSync(
      path.join(os.tmpdir(), "linger-airgap-voice-cleanup-"),
    );
    const fakeWatcher = Object.assign(new EventEmitter(), {
      close: vi.fn(),
      unref: vi.fn(),
    }) as unknown as fs.FSWatcher;
    const watchSpy = vi.spyOn(fs, "watch").mockReturnValue(fakeWatcher);
    try {
      fs.writeFileSync(
        path.join(tmpHome, "airgap-state.json"),
        JSON.stringify({ version: 1, enabled: false, source: "test" }),
      );
      setVoiceAirgapEnvOverrideForTest({ LINGER_HOME: tmpHome });
      const emitter = new EventEmitter();
      const fakeSocket = Object.assign(emitter, {
        close: vi.fn(),
        terminate: vi.fn(),
      });
      const unregister = watchVoiceCloudSocket(
        fakeSocket,
        "wss://api.openai.com/v1/live/sessions",
      );
      expect(emitter.listenerCount("close")).toBe(1);
      expect(vi.getTimerCount()).toBe(1);

      unregister();
      expect(emitter.listenerCount("close")).toBe(0);
      expect(fakeWatcher.close).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      watchSpy.mockRestore();
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });
});
