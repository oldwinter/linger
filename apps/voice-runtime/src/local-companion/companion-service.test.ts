import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  startCompanionHttpServer,
  VOICE_COMPANION_BASE_PATH,
  VoiceCompanionService,
  type CompanionHttpServerHandle,
} from "./companion-service.js";
import { encodeMonoWav16 } from "./voice-clone.js";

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
});
