import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  isVoiceAirgapBlockedUrl,
  isVoiceAirgapEnabled,
  setVoiceAirgapEnvOverrideForTest,
} from "./airgap.js";
import { SonioxASRStream } from "./soniox.js";
import { XaiLiveSession } from "./xai-live.js";

describe("voice-runtime Air-Gapped Mode guard", () => {
  afterEach(() => {
    setVoiceAirgapEnvOverrideForTest(undefined);
  });

  it("blocks cloud Soniox and xAI WebSocket endpoints when airgap-state.json is enabled", async () => {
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
      ).rejects.toMatchObject({ code: "airgap_blocked" });
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });
});
