import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { requestUrlText } from "@linger/service-kit";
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
});
