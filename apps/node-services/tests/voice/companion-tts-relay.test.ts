import { createJsonLogger } from "@linger/service-kit/node";
import { describe, expect, it, vi } from "vitest";

import {
  CompanionLocalTtsUnavailableError,
  type CompanionLocalTtsRequest,
} from "../../src/companion-local-tts.js";
import {
  COMPANION_LOCAL_TTS_PATH,
  handleCompanionLocalTtsRequest,
} from "../../src/voice/companion-tts-relay.js";

function silentLogger() {
  return createJsonLogger({
    service: "voice-test",
    write: () => {},
  });
}

function makeRequest(
  body: unknown,
  options: { method?: string; token?: string | null } = {},
): Request {
  const headers = new Headers({ "content-type": "application/json" });
  if (options.token !== null) {
    headers.set("authorization", `Bearer ${options.token ?? "secret-token"}`);
  }
  const method = options.method ?? "POST";
  return new Request(`http://127.0.0.1:4319${COMPANION_LOCAL_TTS_PATH}`, {
    method,
    headers,
    ...(method === "POST"
      ? { body: typeof body === "string" ? body : JSON.stringify(body) }
      : {}),
  });
}

describe("handleCompanionLocalTtsRequest", () => {
  it("rejects missing or invalid bearer tokens with 401", async () => {
    const response = await handleCompanionLocalTtsRequest({
      request: makeRequest({ input: "Hello" }, { token: "wrong-token" }),
      token: "secret-token",
      logger: silentLogger(),
    });
    expect(response.status).toBe(401);
    const payload = (await response.json()) as { error: { code: string } };
    expect(payload.error.code).toBe("UNAUTHENTICATED");
  });

  it("rejects non-POST methods with 405 and invalid payloads with 400/413", async () => {
    const getRes = await handleCompanionLocalTtsRequest({
      request: makeRequest(null, { method: "GET" }),
      token: "secret-token",
      logger: silentLogger(),
    });
    expect(getRes.status).toBe(405);

    const emptyInputRes = await handleCompanionLocalTtsRequest({
      request: makeRequest({ input: "   " }),
      token: "secret-token",
      logger: silentLogger(),
    });
    expect(emptyInputRes.status).toBe(400);

    const badRoleRes = await handleCompanionLocalTtsRequest({
      request: makeRequest({ input: "Hello", speaker_role: "admin" }),
      token: "secret-token",
      logger: silentLogger(),
    });
    expect(badRoleRes.status).toBe(400);

    const oversizedRes = await handleCompanionLocalTtsRequest({
      request: makeRequest({ input: "a".repeat(70_000) }),
      token: "secret-token",
      logger: silentLogger(),
    });
    expect(oversizedRes.status).toBe(413);
  });

  it("returns 503 local_tts_not_ready when no synthesizer or Computer TTS is available", async () => {
    const missingBridge = await handleCompanionLocalTtsRequest({
      request: makeRequest({ input: "Morning briefing" }),
      token: "secret-token",
      synthesize: () => undefined,
      logger: silentLogger(),
    });
    expect(missingBridge.status).toBe(503);
    expect(missingBridge.headers.get("x-tts-error-code")).toBe(
      "local_tts_not_ready",
    );
    expect(
      ((await missingBridge.json()) as { error: { code: string } }).error.code,
    ).toBe("local_tts_not_ready");

    const unavailable = await handleCompanionLocalTtsRequest({
      request: makeRequest({ input: "Morning briefing" }),
      token: "secret-token",
      synthesize: () => async () => {
        throw new CompanionLocalTtsUnavailableError(
          "No local TTS model is installed on the connected Computer",
        );
      },
      logger: silentLogger(),
    });
    expect(unavailable.status).toBe(503);
    expect(unavailable.headers.get("x-tts-error-code")).toBe(
      "local_tts_not_ready",
    );
    const unavailablePayload = (await unavailable.json()) as {
      error: { code: string; message: string };
    };
    expect(unavailablePayload.error.code).toBe("local_tts_not_ready");
    expect(unavailablePayload.error.message).toContain("No local TTS model");
  });

  it("relays synthesis requests and returns WAV audio with speech headers", async () => {
    const wavBytes = Buffer.from("RIFFxxxxWAVEfmt ", "ascii");
    const synthesize = vi.fn(async (req: CompanionLocalTtsRequest) => {
      expect(req).toMatchObject({
        input: "Good morning, here is your briefing.",
        modelId: "kokoro-v1.1-zh",
        voice: "vp_host",
        speakerRole: "co_host",
        speed: 1.15,
        language: "zh",
      });
      return {
        audioWavBase64: wavBytes.toString("base64"),
        contentType: "audio/wav",
        sampleRate: 24_000,
        durationSeconds: 1.8,
        model: "kokoro-v1.1-zh",
        voice: "zm_009",
      };
    });

    const response = await handleCompanionLocalTtsRequest({
      request: makeRequest({
        input: "Good morning, here is your briefing.",
        model: "kokoro-v1.1-zh",
        voice: "vp_host",
        speaker_role: "co_host",
        speed: 1.15,
        language: "zh",
      }),
      token: "secret-token",
      synthesize: () => synthesize,
      logger: silentLogger(),
    });

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("audio/wav");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("x-audio-sample-rate")).toBe("24000");
    expect(response.headers.get("x-tts-model")).toBe("kokoro-v1.1-zh");
    expect(response.headers.get("x-tts-voice")).toBe("zm_009");
    expect(Buffer.from(await response.arrayBuffer()).equals(wavBytes)).toBe(
      true,
    );
    expect(synthesize).toHaveBeenCalledTimes(1);
  });
});
