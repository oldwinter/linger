import { mkdtemp, rm, stat, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { requestUrlText } from "@linger/service-kit";
import { afterEach, describe, expect, it, vi } from "vitest";

import { assertLoopbackEndpoint, VoiceCompanionError } from "./loopback.js";
import {
  analyzeReferenceVoiceClip,
  assertSafeProfileId,
  DEFAULT_LOCAL_TTS_ENDPOINT_URL,
  DEFAULT_LOCAL_TTS_MODEL,
  encodeMonoWav16,
  HttpLoopbackTtsAdapter,
  HttpLoopbackVoiceCloneAdapter,
  parseWavPcm,
  resolveConfinedPath,
  VoiceCloneRegistry,
} from "./voice-clone.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "linger-voice-clone-"));
  tempDirs.push(dir);
  return dir;
}

/**
 * Generates a realistic speech-cadence WAV clip (alternating 600ms voiced
 * harmonic syllables and 250ms quiet room tone) for deterministic SNR testing.
 */
function createSpeechLikeWav(options: {
  readonly durationSec?: number;
  readonly sampleRateHz?: number;
  readonly speechAmplitude?: number;
  readonly noiseAmplitude?: number;
}): Buffer {
  const durationSec = options.durationSec ?? 10;
  const sampleRateHz = options.sampleRateHz ?? 16_000;
  const speechAmp = options.speechAmplitude ?? 0.35;
  const noiseAmp = options.noiseAmplitude ?? 0.002;
  const totalSamples = Math.round(durationSec * sampleRateHz);
  const samples = new Float32Array(totalSamples);

  // Deterministic LCG noise so test results never fluctuate.
  let seed = 0x12345678;
  const nextNoise = (): number => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return (seed / 0xffffffff) * 2 - 1;
  };

  const cycleSamples = Math.round(0.85 * sampleRateHz);
  const voicedSamples = Math.round(0.6 * sampleRateHz);
  for (let i = 0; i < totalSamples; i += 1) {
    const inCycle = i % cycleSamples;
    const isVoiced = inCycle < voicedSamples;
    const t = i / sampleRateHz;
    const voice = isVoiced
      ? speechAmp *
        (0.65 * Math.sin(2 * Math.PI * 190 * t) +
          0.35 * Math.sin(2 * Math.PI * 380 * t))
      : 0;
    samples[i] = Math.max(-1, Math.min(1, voice + noiseAmp * nextNoise()));
  }
  return encodeMonoWav16(samples, sampleRateHz);
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe("loopback endpoint guard", () => {
  it("permits localhost, 127.0.0.0/8, and ::1", () => {
    expect(assertLoopbackEndpoint("http://127.0.0.1:8090").hostname).toBe(
      "127.0.0.1",
    );
    expect(assertLoopbackEndpoint("http://localhost:11434").hostname).toBe(
      "localhost",
    );
    expect(assertLoopbackEndpoint("http://[::1]:8080").hostname).toBe("[::1]");
    expect(assertLoopbackEndpoint("http://127.0.1.5:9000").hostname).toBe(
      "127.0.1.5",
    );
  });

  it("blocks remote domains, LAN IPs, wildcard binds, and spoofed loopback domains", () => {
    const blocked = [
      "https://api.openai.com/v1",
      "https://api.soniox.com/v1",
      "http://192.168.1.50:8080",
      "http://10.0.0.2:8080",
      "http://0.0.0.0:8080",
      "http://127.0.0.1.attacker.example:8080",
      "http://localhost.evil.com:8080",
      "http://user:pass@127.0.0.1:8080",
      "file:///etc/passwd",
    ];
    for (const candidate of blocked) {
      expect(() => assertLoopbackEndpoint(candidate)).toThrow(
        VoiceCompanionError,
      );
      try {
        assertLoopbackEndpoint(candidate);
      } catch (error) {
        expect(error).toBeInstanceOf(VoiceCompanionError);
        expect((error as VoiceCompanionError).code).toBe(
          "privacy_non_loopback_endpoint",
        );
      }
    }
  });
});

describe("WAV parsing & quality validation", () => {
  it("accepts a clean 10-second reference clip with high quality score", () => {
    const wav = createSpeechLikeWav({ durationSec: 10, sampleRateHz: 24_000 });
    const metrics = analyzeReferenceVoiceClip(wav);
    expect(metrics.durationSec).toBe(10);
    expect(metrics.sampleRateHz).toBe(24_000);
    expect(metrics.snrDb).toBeGreaterThanOrEqual(20);
    expect(metrics.clippingRatio).toBe(0);
    expect(metrics.qualityScore).toBeGreaterThanOrEqual(90);
  });

  it("handles WAV files containing extra metadata chunks before fmt and data", () => {
    const base = createSpeechLikeWav({ durationSec: 6, sampleRateHz: 16_000 });
    const junkPayload = Buffer.from("EXTRA!", "ascii"); // 6 bytes
    const junkHeader = Buffer.alloc(8);
    junkHeader.write("JUNK", 0, 4, "ascii");
    junkHeader.writeUInt32LE(junkPayload.length, 4);
    const bodyAfterWave = base.subarray(12);
    const patched = Buffer.concat([
      base.subarray(0, 12),
      junkHeader,
      junkPayload,
      bodyAfterWave,
    ]);
    patched.writeUInt32LE(patched.length - 8, 4);

    const parsed = parseWavPcm(patched);
    expect(parsed.sampleRateHz).toBe(16_000);
    expect(parsed.durationSec).toBeCloseTo(6, 2);
  });

  it("rejects clips shorter than 5s or longer than 30s", () => {
    const tooShort = createSpeechLikeWav({ durationSec: 3 });
    const tooLong = createSpeechLikeWav({ durationSec: 32 });

    expect(() => analyzeReferenceVoiceClip(tooShort)).toThrowError(
      expect.objectContaining({
        code: "reference_audio_duration_out_of_range",
      }),
    );
    expect(() => analyzeReferenceVoiceClip(tooLong)).toThrowError(
      expect.objectContaining({
        code: "reference_audio_duration_out_of_range",
      }),
    );
  });

  it("rejects invalid headers, silence, severe clipping, and high-noise clips", () => {
    expect(() =>
      analyzeReferenceVoiceClip(Buffer.from("not-a-wav-file")),
    ).toThrowError(
      expect.objectContaining({ code: "reference_audio_invalid_wav" }),
    );

    const silent = encodeMonoWav16(new Float32Array(16_000 * 6), 16_000);
    expect(() => analyzeReferenceVoiceClip(silent)).toThrowError(
      expect.objectContaining({ code: "reference_audio_too_quiet" }),
    );

    const clippedSamples = new Float32Array(16_000 * 6).fill(1);
    const clipped = encodeMonoWav16(clippedSamples, 16_000);
    expect(() => analyzeReferenceVoiceClip(clipped)).toThrowError(
      expect.objectContaining({ code: "reference_audio_clipped" }),
    );

    const noisy = createSpeechLikeWav({
      durationSec: 8,
      speechAmplitude: 0.15,
      noiseAmplitude: 0.25,
    });
    expect(() => analyzeReferenceVoiceClip(noisy)).toThrowError(
      expect.objectContaining({ code: "reference_audio_low_snr" }),
    );
  });
});

describe("VoiceCloneRegistry storage, path confinement, and loopback adapter", () => {
  it("persists profiles atomically, manages role assignments, and survives reload", async () => {
    const dir = await makeTempDir();
    const fixedDate = new Date("2026-12-02T10:00:00.000Z");
    const registry = new VoiceCloneRegistry({
      storageDir: dir,
      now: () => fixedDate,
    });

    const wav = createSpeechLikeWav({ durationSec: 10, sampleRateHz: 24_000 });
    const anotherMe = await registry.registerProfile({
      id: "owner-voice",
      name: "My Everyday Voice",
      role: "another_me",
      wavAudio: wav,
    });

    expect(anotherMe.id).toBe("owner-voice");
    expect(anotherMe.role).toBe("another_me");
    expect(anotherMe.sampleRateHz).toBe(24_000);
    expect(anotherMe.durationSec).toBe(10);
    expect(anotherMe.qualityScore).toBeGreaterThanOrEqual(90);
    expect(anotherMe.createdAt).toBe("2026-12-02T10:00:00.000Z");

    const fileStats = await stat(anotherMe.referenceAudioPath);
    expect(fileStats.size).toBe(wav.length);

    // Reload from disk using a fresh instance.
    const reloaded = new VoiceCloneRegistry({ storageDir: dir });
    const snapshot = await reloaded.getSnapshot();
    expect(snapshot.profiles).toHaveLength(1);
    expect(snapshot.assignments.another_me).toBe("owner-voice");

    // Reassign the same profile as podcast_host too.
    const updatedAssignments = await reloaded.assignRole(
      "podcast_host",
      "owner-voice",
    );
    expect(updatedAssignments.podcast_host).toBe("owner-voice");

    const loadedBytes = await reloaded.readReferenceAudio("owner-voice");
    expect(loadedBytes.equals(wav)).toBe(true);

    // Deleting clears every assignment referencing the deleted profile.
    const deleted = await reloaded.deleteProfile("owner-voice");
    expect(deleted).toBe(true);
    const afterDelete = await reloaded.getSnapshot();
    expect(afterDelete.profiles).toHaveLength(0);
    expect(afterDelete.assignments.another_me).toBeNull();
    expect(afterDelete.assignments.podcast_host).toBeNull();
  });

  it("blocks path traversal IDs, Windows reserved names, and symlink escapes", async () => {
    const dir = await makeTempDir();
    const outsideDir = await makeTempDir();
    const outsideFile = path.join(outsideDir, "secret.txt");
    await writeFile(outsideFile, "secret", "utf8");

    expect(() => assertSafeProfileId("../escape")).toThrowError(
      expect.objectContaining({ code: "path_traversal_rejected" }),
    );
    expect(() => assertSafeProfileId("nested/voice")).toThrowError(
      expect.objectContaining({ code: "path_traversal_rejected" }),
    );
    expect(() => assertSafeProfileId("CON")).toThrowError(
      expect.objectContaining({ code: "path_traversal_rejected" }),
    );

    await expect(resolveConfinedPath(dir, "..", "escape.wav")).rejects.toThrow(
      VoiceCompanionError,
    );

    const linkPath = path.join(dir, "clips");
    await symlink(outsideDir, linkPath);
    await expect(
      resolveConfinedPath(dir, "clips", "secret.txt"),
    ).rejects.toThrowError(
      expect.objectContaining({ code: "path_traversal_rejected" }),
    );
  });

  it("enforces loopback-only TTS adapter calls and proxies register/synthesize/delete", async () => {
    expect(
      () =>
        new HttpLoopbackVoiceCloneAdapter({
          endpointUrl: "https://tts.cloud.example",
        }),
    ).toThrowError(
      expect.objectContaining({ code: "privacy_non_loopback_endpoint" }),
    );

    const synthWav = createSpeechLikeWav({
      durationSec: 5,
      sampleRateHz: 16_000,
    });
    const fetchMock = vi.fn<typeof fetch>(async (url, init) => {
      const target = requestUrlText(url);
      if (target.endsWith("/v1/voices/clone")) {
        return new Response(JSON.stringify({ voice_id: "local_vp_1" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (target.endsWith("/v1/audio/speech")) {
        return new Response(new Uint8Array(synthWav), {
          status: 200,
          headers: { "content-type": "audio/wav" },
        });
      }
      if (init?.method === "DELETE") {
        return new Response(null, { status: 204 });
      }
      return new Response("not found", { status: 404 });
    });

    const adapter = new HttpLoopbackVoiceCloneAdapter({
      endpointUrl: "http://127.0.0.1:8899",
      fetchImpl: fetchMock,
    });

    const dir = await makeTempDir();
    const registry = new VoiceCloneRegistry({
      storageDir: dir,
      ttsAdapter: adapter,
    });
    const wav = createSpeechLikeWav({ durationSec: 10, sampleRateHz: 16_000 });
    const profile = await registry.registerProfile({
      id: "host-1",
      name: "Morning Host",
      role: "podcast_host",
      wavAudio: wav,
    });
    expect(profile.providerVoiceId).toBe("local_vp_1");

    const audio = await adapter.synthesize({
      text: "Good morning, here is your daily commute briefing.",
      voiceProfileId: profile.id,
      referenceAudioPath: profile.referenceAudioPath,
    });
    expect(audio.sampleRateHz).toBe(16_000);
    expect(audio.durationMs).toBe(5_000);

    await registry.deleteProfile("host-1");
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("wires HttpLoopbackTtsAdapter to OpenAI-compatible /v1/audio/speech with WAV validation and PCM16 wrapping", async () => {
    expect(
      () =>
        new HttpLoopbackTtsAdapter({
          endpointUrl: "https://tts.example.com/v1/audio/speech",
        }),
    ).toThrowError(
      expect.objectContaining({ code: "privacy_non_loopback_endpoint" }),
    );

    const synthWav = createSpeechLikeWav({
      durationSec: 2,
      sampleRateHz: 24_000,
    });
    let lastBody: Record<string, unknown> | undefined;
    let lastTarget = "";

    const wavFetch = vi.fn<typeof fetch>(async (url, init) => {
      lastTarget = requestUrlText(url);
      lastBody = JSON.parse(
        typeof init?.body === "string" ? init.body : "{}",
      ) as Record<string, unknown>;
      return new Response(new Uint8Array(synthWav), {
        status: 200,
        headers: { "content-type": "audio/wav" },
      });
    });

    const adapter = new HttpLoopbackTtsAdapter({ fetchImpl: wavFetch });
    expect(adapter.endpointUrl).toBe(DEFAULT_LOCAL_TTS_ENDPOINT_URL);

    const wavResult = await adapter.synthesize({
      text: "Morning. Overnight stayed quiet.",
      voiceProfileId: "zf_001",
      speed: 1.05,
    });
    expect(lastTarget).toBe(DEFAULT_LOCAL_TTS_ENDPOINT_URL);
    expect(lastBody).toMatchObject({
      model: DEFAULT_LOCAL_TTS_MODEL,
      input: "Morning. Overnight stayed quiet.",
      voice: "zf_001",
      response_format: "wav",
      speed: 1.05,
    });
    expect(wavResult.contentType).toBe("audio/wav");
    expect(wavResult.sampleRateHz).toBe(24_000);
    expect(wavResult.durationMs).toBe(2_000);
    expect(wavResult.wavAudio.toString("ascii", 0, 4)).toBe("RIFF");

    // Raw PCM16 response gets wrapped into a valid RIFF/WAVE buffer.
    const rawPcm = Buffer.alloc(24_000 * 2); // 1 second mono PCM16
    for (let i = 0; i < 24_000; i += 1) {
      rawPcm.writeInt16LE(
        Math.round(8_000 * Math.sin((2 * Math.PI * 220 * i) / 24_000)),
        i * 2,
      );
    }
    const pcmAdapter = new HttpLoopbackTtsAdapter({
      endpointUrl: "http://127.0.0.1:18772",
      fetchImpl: vi.fn<typeof fetch>(async (url) => {
        expect(requestUrlText(url)).toBe(
          "http://127.0.0.1:18772/v1/audio/speech",
        );
        return new Response(new Uint8Array(rawPcm), {
          status: 200,
          headers: {
            "content-type": "audio/pcm",
            "x-audio-sample-rate": "24000",
          },
        });
      }),
    });
    const wrapped = await pcmAdapter.synthesize({ text: "Short drop." });
    expect(wrapped.wavAudio.toString("ascii", 0, 4)).toBe("RIFF");
    expect(wrapped.wavAudio.toString("ascii", 8, 12)).toBe("WAVE");
    expect(wrapped.sampleRateHz).toBe(24_000);
    expect(wrapped.durationMs).toBe(1_000);

    // Unreachable local TTS throws typed VoiceCompanionError("local_tts_failed").
    const failingAdapter = new HttpLoopbackTtsAdapter({
      endpointUrl: "http://127.0.0.1:18772/v1/audio/speech",
      fetchImpl: vi.fn<typeof fetch>(async () => {
        throw new Error("ECONNREFUSED");
      }),
    });
    await expect(
      failingAdapter.synthesize({ text: "Fallback check." }),
    ).rejects.toThrowError(
      expect.objectContaining({ code: "local_tts_failed" }),
    );
  });
});
