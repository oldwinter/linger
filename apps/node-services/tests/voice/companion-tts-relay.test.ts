import {
  mkdir,
  mkdtemp,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { createJsonLogger } from "@linger/service-kit/node";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  CompanionLocalTtsReferenceError,
  CompanionLocalTtsUnavailableError,
  type CompanionLocalTtsRequest,
} from "../../src/companion-local-tts.js";
import {
  COMPANION_LOCAL_TTS_PATH,
  handleCompanionLocalTtsRequest,
} from "../../src/voice/companion-tts-relay.js";
import {
  resolveCompanionLocalTtsEnv,
  sanitizeAsciiHeaderValue,
} from "../../src/voice/voice-hardening-lingerx.js";

const tempDirs: string[] = [];

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "linger-tts-relay-"));
  tempDirs.push(dir);
  return dir;
}

function makeMinimalWav(): Buffer {
  const wav = Buffer.alloc(48);
  wav.write("RIFF", 0, 4, "ascii");
  wav.writeUInt32LE(40, 4);
  wav.write("WAVE", 8, 4, "ascii");
  wav.write("fmt ", 12, 4, "ascii");
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(24_000, 24);
  wav.writeUInt32LE(48_000, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36, 4, "ascii");
  wav.writeUInt32LE(4, 40);
  return wav;
}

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

  it("relays synthesis requests with validated reference_audio_path and returns WAV audio with speech headers", async () => {
    const rootDir = await makeTempDir();
    const clipsDir = path.join(rootDir, "clips");
    await mkdir(clipsDir, { recursive: true });
    const clipPath = path.join(clipsDir, "vp_host.wav");
    await writeFile(clipPath, makeMinimalWav());
    const canonicalClipPath = await realpath(clipPath);

    const wavBytes = Buffer.from("RIFFxxxxWAVEfmt ", "ascii");
    const synthesize = vi.fn(async (req: CompanionLocalTtsRequest) => {
      expect(req).toMatchObject({
        input: "Good morning, here is your briefing.",
        modelId: "kokoro-v1.1-zh",
        voice: "vp_host",
        referenceAudioPath: canonicalClipPath,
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
        voice: "vp_host",
      };
    });

    const response = await handleCompanionLocalTtsRequest({
      request: makeRequest({
        input: "Good morning, here is your briefing.",
        model: "kokoro-v1.1-zh",
        voice: "vp_host",
        reference_audio_path: clipPath,
        speaker_role: "co_host",
        speed: 1.15,
        language: "zh",
      }),
      token: "secret-token",
      referenceAudioRootDir: clipsDir,
      synthesize: () => synthesize,
      logger: silentLogger(),
    });

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("audio/wav");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("x-audio-sample-rate")).toBe("24000");
    expect(response.headers.get("x-tts-model")).toBe("kokoro-v1.1-zh");
    expect(response.headers.get("x-tts-voice")).toBe("vp_host");
    expect(Buffer.from(await response.arrayBuffer()).equals(wavBytes)).toBe(
      true,
    );
    expect(synthesize).toHaveBeenCalledTimes(1);
  });

  it("enforces path confinement, symlink blocking, WAV validation, and missing-clip diagnostics for reference_audio_path", async () => {
    const rootDir = await makeTempDir();
    const clipsDir = path.join(rootDir, "clips");
    const outsideDir = await makeTempDir();
    await mkdir(clipsDir, { recursive: true });
    const outsideWav = path.join(outsideDir, "outside.wav");
    await writeFile(outsideWav, makeMinimalWav());
    const symlinkClip = path.join(clipsDir, "vp_link.wav");
    await symlink(outsideWav, symlinkClip);
    const badWav = path.join(clipsDir, "vp_corrupt.wav");
    await writeFile(
      badWav,
      Buffer.from("not-a-valid-wav-file-payload-padding-0123456789"),
    );

    const synthesize = vi.fn();

    // 1. Cloned vp_* voice ID without reference_audio_path fails with 422 instead of silent fallback.
    const missingRefRes = await handleCompanionLocalTtsRequest({
      request: makeRequest({ input: "Hello", voice: "vp_host" }),
      token: "secret-token",
      referenceAudioRootDir: clipsDir,
      synthesize: () => synthesize,
      logger: silentLogger(),
    });
    expect(missingRefRes.status).toBe(422);
    expect(missingRefRes.headers.get("x-tts-error-code")).toBe(
      "reference_audio_missing",
    );

    // 2. Traversal, relative, and non-WAV reference paths return 400.
    for (const badPath of [
      "clips/vp_host.wav",
      `${clipsDir}/../outside.wav`,
      path.join(clipsDir, "vp_host.mp3"),
      `${path.join(clipsDir, "vp_host.wav")}\0`,
    ]) {
      const res = await handleCompanionLocalTtsRequest({
        request: makeRequest({
          input: "Hello",
          voice: "vp_host",
          reference_audio_path: badPath,
        }),
        token: "secret-token",
        referenceAudioRootDir: clipsDir,
        synthesize: () => synthesize,
        logger: silentLogger(),
      });
      expect(res.status).toBe(400);
      expect(res.headers.get("x-tts-error-code")).toBe(
        "invalid_reference_audio_path",
      );
    }

    // 3. Outside-root WAV (existing or missing) and symlink inside clips/ return 403 forbidden.
    for (const escapedPath of [
      outsideWav,
      path.join(outsideDir, "does-not-exist.wav"),
      symlinkClip,
    ]) {
      const res = await handleCompanionLocalTtsRequest({
        request: makeRequest({
          input: "Hello",
          voice: "vp_host",
          reference_audio_path: escapedPath,
        }),
        token: "secret-token",
        referenceAudioRootDir: clipsDir,
        synthesize: () => synthesize,
        logger: silentLogger(),
      });
      expect(res.status).toBe(403);
      expect(res.headers.get("x-tts-error-code")).toBe(
        "reference_audio_forbidden",
      );
    }

    // 4. Missing file on disk and non-WAV file content return 422 diagnostic errors.
    const enoentRes = await handleCompanionLocalTtsRequest({
      request: makeRequest({
        input: "Hello",
        voice: "vp_missing",
        reference_audio_path: path.join(clipsDir, "vp_missing.wav"),
      }),
      token: "secret-token",
      referenceAudioRootDir: clipsDir,
      synthesize: () => synthesize,
      logger: silentLogger(),
    });
    expect(enoentRes.status).toBe(422);
    expect(enoentRes.headers.get("x-tts-error-code")).toBe(
      "reference_audio_unavailable",
    );

    const corruptRes = await handleCompanionLocalTtsRequest({
      request: makeRequest({
        input: "Hello",
        voice: "vp_corrupt",
        reference_audio_path: badWav,
      }),
      token: "secret-token",
      referenceAudioRootDir: clipsDir,
      synthesize: () => synthesize,
      logger: silentLogger(),
    });
    expect(corruptRes.status).toBe(422);
    expect(corruptRes.headers.get("x-tts-error-code")).toBe(
      "reference_audio_invalid",
    );
    expect(synthesize).not.toHaveBeenCalled();

    // 5. Surfaces typed CompanionLocalTtsReferenceError from synthesizer cleanly.
    const validClip = path.join(clipsDir, "vp_valid.wav");
    await writeFile(validClip, makeMinimalWav());
    const unsupportedRes = await handleCompanionLocalTtsRequest({
      request: makeRequest({
        input: "Hello",
        voice: "vp_valid",
        reference_audio_path: validClip,
      }),
      token: "secret-token",
      referenceAudioRootDir: clipsDir,
      synthesize: () => async () => {
        throw new CompanionLocalTtsReferenceError(
          "voice_clone_unsupported",
          501,
          "Upgrade Local Computer to synthesize cloned voices",
        );
      },
      logger: silentLogger(),
    });
    expect(unsupportedRes.status).toBe(501);
    expect(unsupportedRes.headers.get("x-tts-error-code")).toBe(
      "voice_clone_unsupported",
    );
  });

  it("blocks percent-encoded and double-slash TTS self-recursion bypasses and handles lone UTF-16 surrogates in headers (#2522)", async () => {
    for (const bypassUrl of [
      "http://127.0.0.1:48210/%69nternal/v1/voice-companion/local-tts/v1/audio/speech",
      "http://127.0.0.1:48210//internal/v1/voice-companion/local-tts/v1/audio/speech",
      "http://127.0.0.1:48210/%2569nternal/v1/voice-companion/local-tts/v1/audio/speech",
    ]) {
      expect(
        resolveCompanionLocalTtsEnv({
          httpUrl: "http://127.0.0.1:48210",
          token: "tts-token-fresh",
          environment: { VOICE_LOCAL_TTS_URL: bypassUrl },
          relayPath: COMPANION_LOCAL_TTS_PATH,
        }),
      ).toEqual({
        VOICE_LOCAL_TTS_URL: `http://127.0.0.1:48210${COMPANION_LOCAL_TTS_PATH}`,
        VOICE_LOCAL_TTS_TOKEN: "tts-token-fresh",
      });
    }

    // Lone UTF-16 surrogates must not throw URIError in sanitizeAsciiHeaderValue.
    expect(() => sanitizeAsciiHeaderValue("kokoro-\uD800-zh")).not.toThrow();
    expect(sanitizeAsciiHeaderValue("kokoro-\uD800-zh")).toBe(
      "kokoro-%EF%BF%BD-zh",
    );
    expect(sanitizeAsciiHeaderValue("voice-\uDC00-end")).toBe(
      "voice-%EF%BF%BD-end",
    );

    const wavBytes = makeMinimalWav();
    const response = await handleCompanionLocalTtsRequest({
      request: makeRequest({ input: "Hello world" }),
      token: "secret-token",
      synthesize: () => async () => ({
        audioWavBase64: wavBytes.toString("base64"),
        contentType: "audio/wav",
        sampleRate: 24_000,
        durationSeconds: 1.0,
        model: "kokoro-\uD800-zh",
        voice: "speaker-\uDFFF",
      }),
      logger: silentLogger(),
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("x-tts-model")).toBe("kokoro-%EF%BF%BD-zh");
    expect(response.headers.get("x-tts-voice")).toBe("speaker-%EF%BF%BD");
    expect(Buffer.from(await response.arrayBuffer()).equals(wavBytes)).toBe(
      true,
    );
  });
});
