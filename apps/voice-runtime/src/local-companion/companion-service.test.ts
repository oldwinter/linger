import { mkdtemp, rm } from "node:fs/promises";
import {
  createServer as createHttpServer,
  request as httpRequest,
} from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";

import { requestUrlText } from "@linger/service-kit";
import { createJsonLogger } from "@linger/service-kit/node";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  BriefingPodcastProducer,
  HttpLoopbackLlmClient,
} from "./briefing-podcast.js";
import {
  startCompanionHttpServer,
  VOICE_COMPANION_BASE_PATH,
  VoiceCompanionService,
  type CompanionHttpServerHandle,
} from "./companion-service.js";
import { VoiceCompanionError } from "./loopback.js";
import {
  encodeMonoWav16,
  HttpLoopbackTtsAdapter,
  HttpLoopbackVoiceCloneAdapter,
  type LocalVoiceCloneTtsAdapter,
} from "./voice-clone.js";

const tempDirs: string[] = [];
const activeServers: CompanionHttpServerHandle[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "linger-companion-svc-"));
  tempDirs.push(dir);
  return dir;
}

function makeReferenceWavBase64(durationSec = 10): string {
  const sampleRate = 16_000;
  const total = Math.round(durationSec * sampleRate);
  const samples = new Float32Array(total);
  const cycle = Math.round(0.8 * sampleRate);
  const voiced = Math.round(0.55 * sampleRate);
  for (let i = 0; i < total; i += 1) {
    samples[i] =
      i % cycle < voiced
        ? 0.35 * Math.sin((2 * Math.PI * 210 * i) / sampleRate)
        : 0;
  }
  return encodeMonoWav16(samples, sampleRate).toString("base64");
}

afterEach(async () => {
  while (activeServers.length > 0) {
    const handle = activeServers.pop();
    if (handle) {
      await handle.close();
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe("VoiceCompanionService HTTP facade", () => {
  it("handles voice cloning, commute briefing playback/barge-in, and meeting coach end-to-end", async () => {
    const storageDir = await makeTempDir();
    const service = new VoiceCompanionService({
      storageDir,
      asrEndpointUrl: "http://127.0.0.1:8765/asr",
      authToken: "secret-companion-token",
    });

    const handle = await startCompanionHttpServer(service);
    activeServers.push(handle);

    // Unauthorized request gets standard Linger error envelope.
    const unauth = await fetch(
      `${handle.baseUrl}${VOICE_COMPANION_BASE_PATH}/health`,
    );
    expect(unauth.status).toBe(401);
    const unauthJson = (await unauth.json()) as {
      error: { code: string; request_id: string };
    };
    expect(unauthJson.error.code).toBe("unauthorized");
    expect(unauthJson.error.request_id).toBeTruthy();

    const authHeaders = {
      authorization: "Bearer secret-companion-token",
      "content-type": "application/json",
    };

    // 1. Health check confirms strict local-only mode.
    const healthRes = await fetch(
      `${handle.baseUrl}${VOICE_COMPANION_BASE_PATH}/health`,
      { headers: authHeaders },
    );
    expect(healthRes.status).toBe(200);
    const health = (await healthRes.json()) as {
      localOnly: boolean;
      cloudUploadBlocked: boolean;
    };
    expect(health.localOnly).toBe(true);
    expect(health.cloudUploadBlocked).toBe(true);

    // 2. Register a 10s voice profile & assign as podcast_host.
    const registerRes = await fetch(
      `${handle.baseUrl}${VOICE_COMPANION_BASE_PATH}/voices`,
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          id: "clone-primary",
          name: "Studio Host",
          role: "another_me",
          audioWavBase64: makeReferenceWavBase64(10),
        }),
      },
    );
    expect(registerRes.status).toBe(201);

    const assignRes = await fetch(
      `${handle.baseUrl}${VOICE_COMPANION_BASE_PATH}/voices/assignments/podcast_host`,
      {
        method: "PUT",
        headers: authHeaders,
        body: JSON.stringify({ profileId: "clone-primary" }),
      },
    );
    expect(assignRes.status).toBe(200);

    // 3. Generate commute briefing and exercise playback + barge-in handoff.
    const briefingRes = await fetch(
      `${handle.baseUrl}${VOICE_COMPANION_BASE_PATH}/briefings/generate`,
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          style: "duo",
          synthesizeAudio: false,
          input: {
            dateLabel: "Wednesday",
            awayRecap: [
              {
                roomName: "Design",
                summary: "Finalized mobile voice companion layout.",
              },
            ],
            calendarEvents: [
              { title: "Product Review", startTime: "11:00 AM" },
            ],
            meetingFollowUps: [],
            pocketNotes: [{ content: "Remember to follow up on Q2 hiring." }],
            highlights: [],
          },
        }),
      },
    );
    expect(briefingRes.status).toBe(201);
    const generated = (await briefingRes.json()) as {
      manifest: { id: string; chapters: Array<{ speaker: string }> };
    };
    expect(generated.manifest.chapters[0]?.speaker).toBe("Studio Host");

    const playRes = await fetch(
      `${handle.baseUrl}${VOICE_COMPANION_BASE_PATH}/briefings/${generated.manifest.id}/playback`,
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ action: "play" }),
      },
    );
    expect(playRes.status).toBe(200);

    const bargeInRes = await fetch(
      `${handle.baseUrl}${VOICE_COMPANION_BASE_PATH}/briefings/${generated.manifest.id}/playback`,
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          action: "barge_in",
          utterance: "Summarize the Design room feedback in two bullets.",
        }),
      },
    );
    expect(bargeInRes.status).toBe(200);
    const bargeInData = (await bargeInRes.json()) as {
      playback: { kind: string };
      handoff: { userUtterance: string };
    };
    expect(bargeInData.playback.kind).toBe("handed_off");
    expect(bargeInData.handoff.userUtterance).toContain("Design room");

    // 4. Ingest live meeting ASR chunk, filter by category, pin card, toggle quiet mode.
    const chunkRes = await fetch(
      `${handle.baseUrl}${VOICE_COMPANION_BASE_PATH}/meeting-coach/chunks`,
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          speaker: "Priya",
          text: "Our ARR reached $2.4M and we will deliver the SOC 2 report by Friday.",
          timestampMs: 5_000,
        }),
      },
    );
    expect(chunkRes.status).toBe(200);
    const chunkData = (await chunkRes.json()) as {
      emittedCards: Array<{ id: string }>;
    };
    expect(chunkData.emittedCards.length).toBeGreaterThanOrEqual(1);
    const cardId = chunkData.emittedCards[0]!.id;

    const pinRes = await fetch(
      `${handle.baseUrl}${VOICE_COMPANION_BASE_PATH}/meeting-coach/cards/${cardId}/pin`,
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ pinned: true }),
      },
    );
    expect(pinRes.status).toBe(200);

    const modeRes = await fetch(
      `${handle.baseUrl}${VOICE_COMPANION_BASE_PATH}/meeting-coach/mode`,
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ quietMode: true }),
      },
    );
    expect(modeRes.status).toBe(200);

    const stateRes = await fetch(
      `${handle.baseUrl}${VOICE_COMPANION_BASE_PATH}/meeting-coach/state`,
      { headers: authHeaders },
    );
    const stateJson = (await stateRes.json()) as {
      quietMode: boolean;
      pinnedCardIds: string[];
    };
    expect(stateJson.quietMode).toBe(true);
    expect(stateJson.pinnedCardIds).toContain(cardId);

    // 5. Delete profile cleanly.
    const deleteRes = await fetch(
      `${handle.baseUrl}${VOICE_COMPANION_BASE_PATH}/voices/clone-primary`,
      { method: "DELETE", headers: authHeaders },
    );
    expect(deleteRes.status).toBe(200);
  });

  it("supports includeAudio=false, HTTP Range chapter audio streaming, local transcribe, and debounced DJ speak", async () => {
    const storageDir = await makeTempDir();
    let nowMs = 1_700_000_000_000;

    const chapterWav = encodeMonoWav16(
      Float32Array.from(
        { length: 1_600 },
        (_, i) => 0.25 * Math.sin((2 * Math.PI * 240 * i) / 16_000),
      ),
      16_000,
    );
    const ttsSynth = vi.fn(async () => ({
      wavAudio: chapterWav,
      sampleRateHz: 16_000,
      durationMs: 1_200,
      contentType: "audio/wav" as const,
    }));
    const mockTts: LocalVoiceCloneTtsAdapter = {
      endpointUrl: "http://127.0.0.1:18772/v1/audio/speech",
      synthesize: ttsSynth,
    };

    let lastAsrUrl = "";
    const asrFetch = vi.fn<typeof fetch>(async (url, init) => {
      lastAsrUrl = requestUrlText(url);
      expect(init?.method).toBe("POST");
      expect(init?.redirect).toBe("error");
      expect(init?.body).toBeInstanceOf(FormData);
      return new Response(
        JSON.stringify({
          text: "Hold the release until tests finish",
          language: "en",
        }),
        {
          status: 200,
          headers: { "content-type": "application/json" },
        },
      );
    });

    const service = new VoiceCompanionService({
      storageDir,
      asrEndpointUrl: "http://127.0.0.1:18771",
      ttsAdapter: mockTts,
      fetchImpl: asrFetch,
      authToken: "companion-secret",
      now: () => new Date(nowMs),
    });

    const handle = await startCompanionHttpServer(service);
    activeServers.push(handle);

    const authHeaders = {
      authorization: "Bearer companion-secret",
      "content-type": "application/json",
    };

    // Generate synthesized briefing.
    const genRes = await fetch(
      `${handle.baseUrl}${VOICE_COMPANION_BASE_PATH}/briefings/generate`,
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          style: "solo",
          synthesizeAudio: true,
          input: {
            dateLabel: "2026-12-05",
            awayRecap: [
              { roomName: "Platform", summary: "Nightly suite passed." },
            ],
            calendarEvents: [],
            meetingFollowUps: [],
            pocketNotes: [],
            highlights: [],
          },
        }),
      },
    );
    expect(genRes.status).toBe(201);
    const genData = (await genRes.json()) as {
      manifest: {
        id: string;
        audioFormat: string;
        chapters: Array<{ audioBase64?: string }>;
      };
    };
    expect(genData.manifest.audioFormat).toBe("audio/wav");
    expect(genData.manifest.chapters[0]?.audioBase64).toBeTruthy();

    // GET /briefings/latest defaults to including audioBase64.
    const latestFullRes = await fetch(
      `${handle.baseUrl}${VOICE_COMPANION_BASE_PATH}/briefings/latest`,
      { headers: authHeaders },
    );
    expect(latestFullRes.status).toBe(200);
    const latestFull = (await latestFullRes.json()) as {
      briefing: { manifest: { chapters: Array<{ audioBase64?: string }> } };
    };
    expect(latestFull.briefing.manifest.chapters[0]?.audioBase64).toBeTruthy();

    // GET /briefings/latest?includeAudio=false omits audioBase64.
    const latestLightRes = await fetch(
      `${handle.baseUrl}${VOICE_COMPANION_BASE_PATH}/briefings/latest?includeAudio=false`,
      { headers: authHeaders },
    );
    expect(latestLightRes.status).toBe(200);
    const latestLight = (await latestLightRes.json()) as {
      briefing: { manifest: { chapters: Array<{ audioBase64?: string }> } };
    };
    expect(
      latestLight.briefing.manifest.chapters.every(
        (ch) => ch.audioBase64 === undefined,
      ),
    ).toBe(true);

    // GET chapter audio without Range returns 200 raw WAV binary.
    const audioUrl = `${handle.baseUrl}${VOICE_COMPANION_BASE_PATH}/briefings/${genData.manifest.id}/chapters/0/audio`;
    const fullAudioRes = await fetch(audioUrl, {
      headers: { authorization: "Bearer companion-secret" },
    });
    expect(fullAudioRes.status).toBe(200);
    expect(fullAudioRes.headers.get("content-type")).toBe("audio/wav");
    expect(fullAudioRes.headers.get("accept-ranges")).toBe("bytes");
    expect(fullAudioRes.headers.get("content-length")).toBe(
      String(chapterWav.byteLength),
    );
    const fullBytes = Buffer.from(await fullAudioRes.arrayBuffer());
    expect(fullBytes.equals(chapterWav)).toBe(true);

    // GET chapter audio with Range returns 206 Partial Content.
    const partialRes = await fetch(audioUrl, {
      headers: {
        authorization: "Bearer companion-secret",
        range: "bytes=0-99",
      },
    });
    expect(partialRes.status).toBe(206);
    expect(partialRes.headers.get("content-type")).toBe("audio/wav");
    expect(partialRes.headers.get("accept-ranges")).toBe("bytes");
    expect(partialRes.headers.get("content-range")).toBe(
      `bytes 0-99/${chapterWav.byteLength}`,
    );
    expect(partialRes.headers.get("content-length")).toBe("100");
    const partialBytes = Buffer.from(await partialRes.arrayBuffer());
    expect(partialBytes.equals(chapterWav.subarray(0, 100))).toBe(true);

    // Suffix Range via "latest" alias works too.
    const suffixRes = await fetch(
      `${handle.baseUrl}${VOICE_COMPANION_BASE_PATH}/briefings/latest/chapters/0/audio`,
      {
        headers: {
          authorization: "Bearer companion-secret",
          range: "bytes=-32",
        },
      },
    );
    expect(suffixRes.status).toBe(206);
    const suffixBytes = Buffer.from(await suffixRes.arrayBuffer());
    expect(
      suffixBytes.equals(chapterWav.subarray(chapterWav.byteLength - 32)),
    ).toBe(true);

    // Unsatisfiable Range returns 416 with Content-Range: bytes */<total>.
    const invalidRangeRes = await fetch(audioUrl, {
      headers: {
        authorization: "Bearer companion-secret",
        range: "bytes=9999999-10000000",
      },
    });
    expect(invalidRangeRes.status).toBe(416);
    expect(invalidRangeRes.headers.get("content-range")).toBe(
      `bytes */${chapterWav.byteLength}`,
    );

    // Out-of-range chapter index returns 404.
    const missingChapterRes = await fetch(
      `${handle.baseUrl}${VOICE_COMPANION_BASE_PATH}/briefings/${genData.manifest.id}/chapters/99/audio`,
      { headers: { authorization: "Bearer companion-secret" } },
    );
    expect(missingChapterRes.status).toBe(404);

    // POST /audio/transcribe validates WAV and forwards to loopback ASR.
    const transcribeRes = await fetch(
      `${handle.baseUrl}${VOICE_COMPANION_BASE_PATH}/audio/transcribe`,
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          audio_wav_base64: makeReferenceWavBase64(2),
          language: "en",
        }),
      },
    );
    expect(transcribeRes.status).toBe(200);
    expect(lastAsrUrl).toBe("http://127.0.0.1:18771/v1/audio/transcriptions");
    const transcribeData = (await transcribeRes.json()) as {
      transcript: string;
      duration_ms: number;
      language?: string;
    };
    expect(transcribeData.transcript).toBe(
      "Hold the release until tests finish",
    );
    expect(transcribeData.duration_ms).toBe(2_000);
    expect(transcribeData.language).toBe("en");

    // Overlong clip (> 60s) is rejected with 413.
    const tooLongRes = await fetch(
      `${handle.baseUrl}${VOICE_COMPANION_BASE_PATH}/audio/transcribe`,
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          audio_wav_base64: encodeMonoWav16(
            new Float32Array(8_000 * 61),
            8_000,
          ).toString("base64"),
        }),
      },
    );
    expect(tooLongRes.status).toBe(413);

    // POST /dj/speak synthesizes drop and enforces 90s debounce cooldown.
    ttsSynth.mockClear();
    const djFirstRes = await fetch(
      `${handle.baseUrl}${VOICE_COMPANION_BASE_PATH}/dj/speak`,
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          event_kind: "done",
          actor_name: "Build Bot",
          summary: "Great news! Nightly migration checks passed!",
          locale: "en",
        }),
      },
    );
    expect(djFirstRes.status).toBe(200);
    const djFirst = (await djFirstRes.json()) as {
      text: string;
      audio_base64?: string;
      content_type?: string;
      duration_ms?: number;
      skipped_reason?: string;
    };
    expect(djFirst.text).not.toContain("!");
    expect(djFirst.text.toLowerCase()).not.toContain("great news");
    expect(djFirst.audio_base64).toBeTruthy();
    expect(djFirst.content_type).toBe("audio/wav");
    expect(djFirst.skipped_reason).toBeUndefined();
    expect(ttsSynth).toHaveBeenCalledTimes(1);

    // Second normal drop 30s later is debounced.
    nowMs += 30_000;
    const djDebouncedRes = await fetch(
      `${handle.baseUrl}${VOICE_COMPANION_BASE_PATH}/dj/speak`,
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          event_kind: "milestone",
          summary: "Second branch finished.",
          locale: "en",
        }),
      },
    );
    expect(djDebouncedRes.status).toBe(200);
    const djDebounced = (await djDebouncedRes.json()) as {
      text: string;
      audio_base64?: string;
      skipped_reason?: string;
    };
    expect(djDebounced.skipped_reason).toBe("cooldown_active");
    expect(djDebounced.audio_base64).toBeUndefined();
    expect(ttsSynth).toHaveBeenCalledTimes(1);

    // needs_you and briefing_ack bypass the 90s cooldown.
    for (const bypassKind of ["needs_you", "briefing_ack"] as const) {
      const bypassRes = await fetch(
        `${handle.baseUrl}${VOICE_COMPANION_BASE_PATH}/dj/speak`,
        {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({
            event_kind: bypassKind,
            summary: "Got it. Handed to Another Me. Picking back up.",
            locale: "en",
          }),
        },
      );
      expect(bypassRes.status).toBe(200);
      const bypassData = (await bypassRes.json()) as {
        audio_base64?: string;
        skipped_reason?: string;
      };
      expect(bypassData.audio_base64).toBeTruthy();
      expect(bypassData.skipped_reason).toBeUndefined();
    }
    expect(ttsSynth).toHaveBeenCalledTimes(3);

    // After 90s elapse, normal drop synthesizes again.
    nowMs += 61_000;
    ttsSynth.mockRejectedValueOnce(
      new VoiceCompanionError({
        code: "local_tts_failed",
        message: "sidecar offline",
      }),
    );
    const djOfflineRes = await fetch(
      `${handle.baseUrl}${VOICE_COMPANION_BASE_PATH}/dj/speak`,
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          event_kind: "done",
          summary: "Sweep finished cleanly.",
          locale: "en",
        }),
      },
    );
    expect(djOfflineRes.status).toBe(200);
    const djOffline = (await djOfflineRes.json()) as {
      text: string;
      audio_base64?: string;
      skipped_reason?: string;
    };
    expect(djOffline.text).toBeTruthy();
    expect(djOffline.audio_base64).toBeUndefined();
    expect(djOffline.skipped_reason).toBe("tts_unavailable");
  });

  it("bounds briefing audio cache via LRU + byte cap, strips resident audioBase64, and sets redirect=error on loopback clients", async () => {
    const storageDir = await makeTempDir();
    const chapterWav = encodeMonoWav16(
      Float32Array.from(
        { length: 1_200 },
        (_, i) => 0.2 * Math.sin((2 * Math.PI * 220 * i) / 16_000),
      ),
      16_000,
    );
    const mockTts: LocalVoiceCloneTtsAdapter = {
      endpointUrl: "http://127.0.0.1:18772/v1/audio/speech",
      synthesize: vi.fn(async () => ({
        wavAudio: chapterWav,
        sampleRateHz: 16_000,
        durationMs: 1_000,
        contentType: "audio/wav" as const,
      })),
    };

    const service = new VoiceCompanionService({
      storageDir,
      asrEndpointUrl: "http://127.0.0.1:18771",
      ttsAdapter: mockTts,
      maxCachedBriefings: 2,
      maxCachedAudioBytes: chapterWav.byteLength * 4,
    });

    const generateOne = async (label: string): Promise<string> => {
      const res = await service.handleHttpRequest({
        method: "POST",
        path: `${VOICE_COMPANION_BASE_PATH}/briefings/generate`,
        body: {
          style: "solo",
          synthesizeAudio: true,
          input: {
            dateLabel: label,
            awayRecap: [{ roomName: "Core", summary: `Update ${label}` }],
          },
        },
      });
      expect(res.status).toBe(201);
      const body = res.body as {
        manifest: { id: string; chapters: Array<{ audioBase64?: string }> };
      };
      // Response includes synthesized audio for caller convenience.
      expect(body.manifest.chapters[0]?.audioBase64).toBeTruthy();
      // Stored controller strips duplicate base64 strings from resident memory.
      const stored = service.getPlaybackController(body.manifest.id);
      expect(
        stored.manifest.chapters.every((ch) => ch.audioBase64 === undefined),
      ).toBe(true);
      return body.manifest.id;
    };

    const id1 = await generateOne("2026-12-01");
    const id2 = await generateOne("2026-12-02");
    const id3 = await generateOne("2026-12-03");

    // Oldest briefing (id1) was evicted once count exceeded maxCachedBriefings=2.
    expect(() => service.getChapterAudioBuffer(id1, 0)).toThrow(
      VoiceCompanionError,
    );
    // Retained briefings still stream binary WAV directly from Buffer cache.
    expect(service.getChapterAudioBuffer(id2, 0).equals(chapterWav)).toBe(true);
    expect(service.getChapterAudioBuffer(id3, 0).equals(chapterWav)).toBe(true);
    // Latest briefing hydrates audioBase64 on demand when includeAudio=true.
    const latestWithAudio = service.getLatestBriefing({ includeAudio: true });
    expect(latestWithAudio?.manifest.id).toBe(id3);
    expect(latestWithAudio?.manifest.chapters[0]?.audioBase64).toBe(
      chapterWav.toString("base64"),
    );

    // Verify all loopback HTTP adapters pass redirect: "error".
    const seenRedirects: Array<RequestRedirect | undefined> = [];
    const ttsFetch = vi.fn<typeof fetch>(async (_url, init) => {
      seenRedirects.push(init?.redirect);
      return new Response(new Uint8Array(chapterWav), {
        status: 200,
        headers: { "content-type": "audio/wav" },
      });
    });
    const ttsAdapter = new HttpLoopbackTtsAdapter({
      endpointUrl: "http://127.0.0.1:18772",
      fetchImpl: ttsFetch,
    });
    await ttsAdapter.synthesize({ text: "Status update." });

    const cloneAdapter = new HttpLoopbackVoiceCloneAdapter({
      endpointUrl: "http://127.0.0.1:18772",
      fetchImpl: ttsFetch,
    });
    await cloneAdapter.synthesize({ text: "Status update." });

    const llmFetch = vi.fn<typeof fetch>(async (_url, init) => {
      seenRedirects.push(init?.redirect);
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: '{"ok":true}' } }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });
    const llmClient = new HttpLoopbackLlmClient({
      endpointUrl: "http://127.0.0.1:18773",
      model: "qwen2.5:7b",
      fetchImpl: llmFetch,
    });
    await llmClient.completeJson({
      systemPrompt: "Return JSON.",
      userPrompt: "Ping.",
    });

    expect(seenRedirects).toEqual(["error", "error", "error"]);
    // Keep BriefingPodcastProducer reference clean without unused import warning.
    expect(service.briefings).toBeInstanceOf(BriefingPodcastProducer);
  });

  it("blocks DNS rebinding Host headers, remote/null Origins, CSRF Content-Types, prototype pollution, and unauthenticated body reads", async () => {
    const storageDir = await makeTempDir();
    const logLines: string[] = [];
    const authToken = "companion-secret-token-for-redaction-test";
    const service = new VoiceCompanionService({
      storageDir,
      asrEndpointUrl: "http://127.0.0.1:18771",
      authToken,
      logger: createJsonLogger({
        service: "companion-security-test",
        level: "debug",
        write: (line) => {
          logLines.push(line);
        },
      }),
    });

    const handle = await startCompanionHttpServer(service);
    activeServers.push(handle);

    expect(handle.server.headersTimeout).toBeGreaterThan(0);
    expect(handle.server.requestTimeout).toBeGreaterThan(0);
    expect(handle.server.maxConnections).toBeGreaterThan(0);

    const rawHttp = (options: {
      readonly method?: string;
      readonly path: string;
      readonly headers?: Record<string, string>;
      readonly body?: string;
    }) =>
      new Promise<{
        readonly status: number;
        readonly headers: Record<string, string | string[] | undefined>;
        readonly body: string;
      }>((resolve, reject) => {
        const req = httpRequest(
          {
            host: "127.0.0.1",
            port: handle.port,
            method: options.method ?? "GET",
            path: options.path,
            headers: options.headers,
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on("data", (chunk: Buffer) => chunks.push(chunk));
            res.on("end", () => {
              resolve({
                status: res.statusCode ?? 0,
                headers: res.headers,
                body: Buffer.concat(chunks).toString("utf8"),
              });
            });
          },
        );
        req.on("error", reject);
        if (options.body !== undefined) {
          req.write(options.body);
        }
        req.end();
      });

    // 1. DNS rebinding / spoofed Host headers are rejected with 403.
    for (const badHost of [
      `evil.example:${handle.port}`,
      `127.0.0.1.evil.example:${handle.port}`,
      `2130706433:${handle.port}`,
      `[::ffff:169.254.169.254]:${handle.port}`,
      "127.0.0.1:0",
    ]) {
      const res = await rawHttp({
        path: `${VOICE_COMPANION_BASE_PATH}/health`,
        headers: {
          host: badHost,
          authorization: `Bearer ${authToken}`,
        },
      });
      expect(res.status).toBe(403);
      expect(res.headers["access-control-allow-origin"]).toBeUndefined();
    }

    // 2. Remote and opaque ("null") Origin headers are rejected with 403.
    for (const badOrigin of ["https://evil.example", "null"]) {
      const res = await rawHttp({
        path: `${VOICE_COMPANION_BASE_PATH}/health`,
        headers: {
          host: `127.0.0.1:${handle.port}`,
          origin: badOrigin,
          authorization: `Bearer ${authToken}`,
        },
      });
      expect(res.status).toBe(403);
    }

    // 3. Protocol-relative URL and malformed percent-encoding return 400 (never 500).
    const protoRel = await rawHttp({
      path: `//evil.example${VOICE_COMPANION_BASE_PATH}/health`,
      headers: {
        host: `127.0.0.1:${handle.port}`,
        authorization: `Bearer ${authToken}`,
      },
    });
    expect(protoRel.status).toBe(400);

    const badPct = await rawHttp({
      method: "DELETE",
      path: `${VOICE_COMPANION_BASE_PATH}/voices/%E0%A4%A`,
      headers: {
        host: `127.0.0.1:${handle.port}`,
        authorization: `Bearer ${authToken}`,
      },
    });
    expect(badPct.status).toBe(400);

    // 4. Unauthenticated requests with oversized Content-Length get 401 before body read.
    const unauthLarge = await rawHttp({
      method: "POST",
      path: `${VOICE_COMPANION_BASE_PATH}/dj/speak`,
      headers: {
        host: `127.0.0.1:${handle.port}`,
        "content-type": "application/json",
        "content-length": String(50 * 1024 * 1024),
      },
    });
    expect(unauthLarge.status).toBe(401);
    expect(unauthLarge.headers["www-authenticate"]).toBe("Bearer");

    // 5. Simple browser CSRF Content-Types are rejected with 415.
    const csrfPost = await rawHttp({
      method: "POST",
      path: `${VOICE_COMPANION_BASE_PATH}/dj/speak`,
      headers: {
        host: `127.0.0.1:${handle.port}`,
        authorization: `Bearer ${authToken}`,
        "content-type": "text/plain",
      },
      body: JSON.stringify({ event_kind: "done", summary: "ok" }),
    });
    expect(csrfPost.status).toBe(415);

    // 6. Control JSON routes enforce 1 MiB body ceiling with 413.
    const oversizedControl = await rawHttp({
      method: "POST",
      path: `${VOICE_COMPANION_BASE_PATH}/dj/speak`,
      headers: {
        host: `127.0.0.1:${handle.port}`,
        authorization: `Bearer ${authToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        event_kind: "done",
        summary: "a".repeat(1_100_000),
      }),
    });
    expect(oversizedControl.status).toBe(413);

    // 7. Prototype-pollution JSON keys are rejected with 400.
    const protoPollute = await rawHttp({
      method: "POST",
      path: `${VOICE_COMPANION_BASE_PATH}/meeting-coach/mode`,
      headers: {
        host: `127.0.0.1:${handle.port}`,
        authorization: `Bearer ${authToken}`,
        "content-type": "application/json",
      },
      body: '{"__proto__":{"polluted":true},"quietMode":true}',
    });
    expect(protoPollute.status).toBe(400);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();

    // 8. Defensive response headers and request ID sanitization.
    const badReqId = "bad id with spaces; <script>alert(1)</script>";
    const okHealth = await rawHttp({
      path: `${VOICE_COMPANION_BASE_PATH}/health`,
      headers: {
        host: `127.0.0.1:${handle.port}`,
        authorization: `Bearer ${authToken}`,
        "x-request-id": badReqId,
      },
    });
    expect(okHealth.status).toBe(200);
    expect(okHealth.headers["x-content-type-options"]).toBe("nosniff");
    expect(okHealth.headers["cache-control"]).toBe("no-store");

    const badReqIdErr = await rawHttp({
      path: `${VOICE_COMPANION_BASE_PATH}/unknown`,
      headers: {
        host: `127.0.0.1:${handle.port}`,
        authorization: `Bearer ${authToken}`,
        "x-request-id": badReqId,
      },
    });
    expect(badReqIdErr.status).toBe(404);
    expect(badReqIdErr.body).not.toContain("<script>");

    // 9. Error logging redacts authToken and Bearer credentials.
    const leakingTts: LocalVoiceCloneTtsAdapter = {
      endpointUrl: "http://127.0.0.1:18772/v1/audio/speech",
      synthesize: async () => {
        throw new Error(
          `Upstream rejected Bearer ${authToken} and eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijk12345`,
        );
      },
    };
    const redactingService = new VoiceCompanionService({
      storageDir,
      asrEndpointUrl: "http://127.0.0.1:18771",
      ttsAdapter: leakingTts,
      authToken,
      logger: createJsonLogger({
        service: "companion-redaction-test",
        level: "debug",
        write: (line) => {
          logLines.push(line);
        },
      }),
    });
    const djResult = await redactingService.speakDjDrop({
      eventKind: "done",
      summary: "Verification passed.",
      locale: "en",
    });
    expect(djResult.skipped_reason).toBe("tts_unavailable");
    const combinedLogs = logLines.join("\n");
    expect(combinedLogs).not.toContain(authToken);
    expect(combinedLogs).not.toContain("eyJhbGciOiJIUzI1NiJ9");
  });

  it("blocks real HTTP 302 redirects and oversized responses from loopback ASR/TTS/LLM endpoints", async () => {
    const storageDir = await makeTempDir();
    const redirectServer = createHttpServer((req, res) => {
      if (req.url?.includes("/oversize")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ text: "x".repeat(3 * 1024 * 1024) }));
        return;
      }
      res.writeHead(302, {
        location: "http://169.254.169.254/latest/meta-data/",
      });
      res.end();
    });
    await new Promise<void>((resolve) => {
      redirectServer.listen(0, "127.0.0.1", () => resolve());
    });
    const port = (redirectServer.address() as AddressInfo).port;
    try {
      const asrService = new VoiceCompanionService({
        storageDir,
        asrEndpointUrl: `http://127.0.0.1:${port}`,
      });
      await expect(
        asrService.transcribeAudioClip({
          audioWavBase64: makeReferenceWavBase64(1),
        }),
      ).rejects.toThrowError(
        expect.objectContaining({ code: "privacy_non_loopback_endpoint" }),
      );

      const ttsAdapter = new HttpLoopbackTtsAdapter({
        endpointUrl: `http://127.0.0.1:${port}`,
      });
      await expect(
        ttsAdapter.synthesize({ text: "Check redirect block." }),
      ).rejects.toThrowError(
        expect.objectContaining({ code: "privacy_non_loopback_endpoint" }),
      );

      const llmClient = new HttpLoopbackLlmClient({
        endpointUrl: `http://127.0.0.1:${port}`,
        model: "local-qwen",
      });
      await expect(
        llmClient.completeJson({
          systemPrompt: "Return JSON.",
          userPrompt: "Ping.",
        }),
      ).rejects.toThrowError(
        expect.objectContaining({ code: "privacy_non_loopback_endpoint" }),
      );

      const oversizeService = new VoiceCompanionService({
        storageDir,
        asrEndpointUrl: `http://127.0.0.1:${port}/oversize/v1/audio/transcriptions`,
      });
      await expect(
        oversizeService.transcribeAudioClip({
          audioWavBase64: makeReferenceWavBase64(1),
        }),
      ).rejects.toThrowError(
        expect.objectContaining({ code: "local_asr_failed" }),
      );
    } finally {
      const closed = new Promise<void>((resolve) => {
        redirectServer.close(() => resolve());
      });
      redirectServer.closeAllConnections();
      await closed;
    }
  });

  it("keeps POST /meeting-coach/chunks fast (<200ms) with slow 5s local LLM and resets cleanly via POST /meeting-coach/reset", async () => {
    const storageDir = await makeTempDir();
    let aborted = false;
    let resolveSlow!: (value: string) => void;
    let slowTimer: ReturnType<typeof setTimeout> | undefined;

    const service = new VoiceCompanionService({
      storageDir,
      asrEndpointUrl: "http://127.0.0.1:8765/asr",
      authToken: "coach-async-secret",
      llmClient: {
        endpointUrl: "http://127.0.0.1:8000",
        completeJson: ({ signal }) =>
          new Promise<string>((resolve) => {
            resolveSlow = resolve;
            slowTimer = setTimeout(() => {
              resolve(
                JSON.stringify({
                  cards: [
                    {
                      category: "commitment_or_risk",
                      title: "Late stale card",
                      summary: "Should be blocked after reset.",
                      dedupeKey: "late_stale",
                      confidence: 0.9,
                    },
                  ],
                }),
              );
            }, 5_000);
            signal?.addEventListener(
              "abort",
              () => {
                aborted = true;
                if (slowTimer) clearTimeout(slowTimer);
              },
              { once: true },
            );
          }),
      },
    });
    const handle = await startCompanionHttpServer(service);
    activeServers.push(handle);
    const headers = {
      authorization: "Bearer coach-async-secret",
      "content-type": "application/json",
    };

    const startedAt = performance.now();
    const ingestRes = await fetch(
      `${handle.baseUrl}${VOICE_COMPANION_BASE_PATH}/meeting-coach/chunks`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({
          speaker: "Priya",
          text: "Initial budget is $50k.",
          timestampMs: 1_000,
        }),
      },
    );
    const elapsedMs = performance.now() - startedAt;
    expect(ingestRes.status).toBe(200);
    expect(elapsedMs).toBeLessThan(200);
    const ingestBody = (await ingestRes.json()) as {
      emittedCards: Array<{ origin: string }>;
      enrichmentQueued: boolean;
    };
    expect(ingestBody.enrichmentQueued).toBe(true);
    expect(ingestBody.emittedCards).toHaveLength(1);
    expect(ingestBody.emittedCards[0]?.origin).toBe("deterministic");

    const resetRes = await fetch(
      `${handle.baseUrl}${VOICE_COMPANION_BASE_PATH}/meeting-coach/reset`,
      {
        method: "POST",
        headers,
        body: "{}",
      },
    );
    expect(resetRes.status).toBe(200);
    const resetState = (await resetRes.json()) as {
      cards: unknown[];
      windowChunkCount: number;
    };
    expect(resetState.cards).toHaveLength(0);
    expect(resetState.windowChunkCount).toBe(0);
    expect(aborted).toBe(true);

    // Late resolution from the cancelled LLM must never write back into state.
    resolveSlow(
      JSON.stringify({
        cards: [
          {
            category: "commitment_or_risk",
            title: "Late stale card",
            summary: "Should be blocked after reset.",
            dedupeKey: "late_stale",
            confidence: 0.9,
          },
        ],
      }),
    );
    await service.meetingCoach.flushPendingEnrichment();

    const stateRes = await fetch(
      `${handle.baseUrl}${VOICE_COMPANION_BASE_PATH}/meeting-coach/state`,
      { headers: { authorization: "Bearer coach-async-secret" } },
    );
    expect(stateRes.status).toBe(200);
    const stateJson = (await stateRes.json()) as { cards: unknown[] };
    expect(stateJson.cards).toHaveLength(0);
  });
});
