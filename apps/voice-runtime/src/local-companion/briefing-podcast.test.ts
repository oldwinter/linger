import { renameSync, writeFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";

import * as serviceKit from "@linger/service-kit";
import { afterEach, describe, expect, it, vi } from "vitest";

import { loadCompanionConfig } from "../config.js";
import {
  BriefingPodcastProducer,
  buildDeterministicBriefingScript,
  classifyOmlxDescriptorProvider,
  CommutePlaybackController,
  concatenateChapterWavBuffers,
  HttpLoopbackLlmClient,
  type BriefingInput,
  type LocalJsonLlmClient,
} from "./briefing-podcast.js";
import { VoiceCompanionError } from "./loopback.js";
import {
  encodeMonoWav16,
  parseWavPcm,
  VoiceCloneRegistry,
  type LocalVoiceCloneTtsAdapter,
} from "./voice-clone.js";

const fsAccessCounts = vi.hoisted(() => ({
  stats: new Map<string, number>(),
  reads: new Map<string, number>(),
  reset(): void {
    this.stats.clear();
    this.reads.clear();
  },
  statCount(targetPath: string): number {
    return this.stats.get(targetPath) ?? 0;
  },
  readCount(targetPath: string): number {
    return this.reads.get(targetPath) ?? 0;
  },
}));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    lstatSync: new Proxy(actual.lstatSync, {
      apply(target, thisArg, argArray) {
        const key = String(argArray[0]);
        fsAccessCounts.stats.set(key, (fsAccessCounts.stats.get(key) ?? 0) + 1);
        return Reflect.apply(target, thisArg, argArray);
      },
    }),
    readFileSync: new Proxy(actual.readFileSync, {
      apply(target, thisArg, argArray) {
        const key = String(argArray[0]);
        fsAccessCounts.reads.set(key, (fsAccessCounts.reads.get(key) ?? 0) + 1);
        return Reflect.apply(target, thisArg, argArray);
      },
    }),
  };
});

function atomicWriteJson(targetPath: string, payload: unknown): void {
  const tempPath = `${targetPath}.tmp-${String(process.hrtime.bigint())}`;
  writeFileSync(tempPath, JSON.stringify(payload), { mode: 0o600 });
  renameSync(tempPath, targetPath);
}

const tempDirs: string[] = [];
const openServers: http.Server[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "linger-briefing-"));
  tempDirs.push(dir);
  return dir;
}

function makeCleanWav(durationSec: number, sampleRateHz = 16_000): Buffer {
  const total = Math.round(durationSec * sampleRateHz);
  const samples = new Float32Array(total);
  const cycle = Math.round(0.8 * sampleRateHz);
  const voiced = Math.round(0.55 * sampleRateHz);
  for (let i = 0; i < total; i += 1) {
    const active = i % cycle < voiced;
    samples[i] = active
      ? 0.3 * Math.sin((2 * Math.PI * 220 * i) / sampleRateHz)
      : 0;
  }
  return encodeMonoWav16(samples, sampleRateHz);
}

const sampleBriefingInput: BriefingInput = {
  dateLabel: "Wednesday, Dec 2",
  listenerName: "Alex",
  awayRecap: [
    {
      roomName: "Core Platform",
      summary:
        "Zero-downtime migration plan passed review with two open benchmarks.",
      unreadCount: 9,
      highlightedBy: "Sam",
    },
  ],
  calendarEvents: [
    {
      title: "Architecture Sync",
      startTime: "10:00 AM",
      endTime: "10:45 AM",
      location: "Room B",
      notes: "Finalize Q1 latency targets.",
    },
  ],
  meetingFollowUps: [
    {
      meetingTitle: "Q4 Planning",
      action: "Share revised rollout checklist with QA",
      owner: "Alex",
      dueAt: "Thursday",
      status: "pending_decision",
    },
  ],
  pocketNotes: [
    {
      title: "Commute thought",
      content: "Test local voice cloning quality on AirPods microphone.",
    },
  ],
  highlights: [
    {
      source: "LLM Wiki",
      summary: "Offline Whisper accuracy improved 12% after VAD tuning.",
      importance: "high",
    },
  ],
};

afterEach(async () => {
  await Promise.all(
    openServers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.close(() => resolve());
        }),
    ),
  );
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe("BriefingPodcastProducer", () => {
  it("builds structured solo and duo deterministic scripts covering every briefing section", () => {
    const solo = buildDeterministicBriefingScript({
      input: sampleBriefingInput,
      style: "solo",
      hostName: "Alex Clone",
    });
    expect(solo.chapters.length).toBeGreaterThanOrEqual(5);
    expect(solo.chapters.every((ch) => ch.speakerRole === "podcast_host")).toBe(
      true,
    );
    expect(solo.chapters.map((ch) => ch.text).join(" ")).toContain(
      "Core Platform",
    );
    expect(solo.chapters.map((ch) => ch.text).join(" ")).toContain(
      "Architecture Sync",
    );

    const duo = buildDeterministicBriefingScript({
      input: sampleBriefingInput,
      style: "duo",
      hostName: "Alex Clone",
      coHostName: "Maya",
    });
    const speakers = new Set(duo.chapters.map((ch) => ch.speakerRole));
    expect(speakers.has("podcast_host")).toBe(true);
    expect(speakers.has("co_host")).toBe(true);
  });

  it("uses loopback local LLM output when valid and falls back cleanly on invalid JSON", async () => {
    const dir = await makeTempDir();
    const registry = new VoiceCloneRegistry({ storageDir: dir });
    const hostProfile = await registry.registerProfile({
      id: "host-alex",
      name: "Alex Voice",
      role: "podcast_host",
      wavAudio: makeCleanWav(10),
    });
    const coHostProfile = await registry.registerProfile({
      id: "cohost-maya",
      name: "Maya Voice",
      role: "co_host",
      wavAudio: makeCleanWav(10),
    });

    const validLlm: LocalJsonLlmClient = {
      endpointUrl: "http://127.0.0.1:11434",
      completeJson: vi.fn(async () =>
        JSON.stringify({
          title: "Morning Commute Duo",
          chapters: [
            {
              title: "Opening Catch-Up",
              speakerRole: "podcast_host",
              text: "Welcome back Alex! Core Platform approved the migration plan overnight.",
            },
            {
              title: "Calendar & Decisions",
              speakerRole: "co_host",
              text: "You have Architecture Sync at 10 AM and a rollout checklist decision due Thursday.",
            },
          ],
        }),
      ),
    };

    const synthCalls: string[] = [];
    const mockTts: LocalVoiceCloneTtsAdapter = {
      endpointUrl: "http://127.0.0.1:8090",
      async synthesize(input) {
        synthCalls.push(input.voiceProfileId ?? "none");
        const wavAudio = makeCleanWav(2, 16_000);
        return {
          wavAudio,
          sampleRateHz: 16_000,
          durationMs: 2_000,
          contentType: "audio/wav",
        };
      },
    };

    const producer = new BriefingPodcastProducer({
      voiceRegistry: registry,
      llmClient: validLlm,
      ttsAdapter: mockTts,
    });

    const manifest = await producer.produce({
      input: sampleBriefingInput,
      style: "duo",
      targetDurationSec: 240,
    });

    expect(manifest.generatedBy).toBe("local_llm");
    expect(manifest.audioFormat).toBe("audio/wav");
    expect(manifest.chapters).toHaveLength(2);
    expect(manifest.chapters[0]?.speaker).toBe("Alex Voice");
    expect(manifest.chapters[0]?.voiceProfileId).toBe(hostProfile.id);
    expect(manifest.chapters[0]?.startMs).toBe(0);
    expect(manifest.chapters[0]?.endMs).toBe(2_000);
    expect(manifest.chapters[1]?.speaker).toBe("Maya Voice");
    expect(manifest.chapters[1]?.voiceProfileId).toBe(coHostProfile.id);
    expect(manifest.chapters[1]?.startMs).toBe(2_000);
    expect(manifest.chapters[1]?.endMs).toBe(4_000);
    expect(manifest.totalDurationMs).toBe(4_000);
    expect(synthCalls).toEqual(["host-alex", "cohost-maya"]);

    const merged = concatenateChapterWavBuffers(
      manifest.chapters.map((ch) =>
        Buffer.from(ch.audioBase64 ?? "", "base64"),
      ),
      250,
    );
    const parsedMerged = parseWavPcm(merged);
    expect(parsedMerged.durationSec).toBeCloseTo(4.25, 2);

    // Invalid LLM output should fall back without failing the briefing.
    const brokenLlm: LocalJsonLlmClient = {
      endpointUrl: "http://127.0.0.1:11434",
      completeJson: vi.fn(async () => "not valid json"),
    };
    const fallbackProducer = new BriefingPodcastProducer({
      voiceRegistry: registry,
      llmClient: brokenLlm,
    });
    const fallbackManifest = await fallbackProducer.produce({
      input: sampleBriefingInput,
      style: "solo",
      synthesizeAudio: false,
    });
    expect(fallbackManifest.generatedBy).toBe("deterministic_fallback");
    expect(fallbackManifest.audioFormat).toBe("script_only");
    expect(fallbackManifest.chapters.length).toBeGreaterThanOrEqual(4);
  });

  it("enforces negative-persona guardrails on LLM, deterministic EN, and deterministic ZH scripts", async () => {
    const solo = buildDeterministicBriefingScript({
      input: sampleBriefingInput,
      style: "solo",
    });
    const combinedEn = solo.chapters.map((ch) => ch.text).join(" ");
    expect(combinedEn).not.toContain("!");
    expect(combinedEn.toLowerCase()).not.toContain("welcome to");
    expect(combinedEn).toContain("Starting with what actually moved");
    expect(combinedEn).toContain("That is the board for Wednesday, Dec 2.");

    const quietEn = buildDeterministicBriefingScript({
      input: {
        dateLabel: "Thursday",
        awayRecap: [],
        calendarEvents: [],
        meetingFollowUps: [],
        pocketNotes: [],
        highlights: [],
      },
      style: "solo",
    });
    expect(quietEn.chapters[0]?.text).toContain(
      "Overnight stayed quiet, so your morning runway is clear.",
    );

    const zhScript = buildDeterministicBriefingScript({
      input: {
        dateLabel: "2026-12-05",
        awayRecap: [
          {
            roomName: "\u6838\u5fc3\u5e73\u53f0",
            summary:
              "\u9694\u591c\u56de\u5f52\u5df2\u5b8c\u6210\uff01\u6ca1\u6709\u963b\u585e\u9879\u3002",
            unreadCount: 3,
          },
        ],
        calendarEvents: [
          {
            title: "\u67b6\u6784\u8bc4\u5ba1",
            startTime: "10:00",
          },
        ],
        meetingFollowUps: [],
        pocketNotes: [],
        highlights: [],
      },
      style: "duo",
    });
    const combinedZh = zhScript.chapters.map((ch) => ch.text).join(" ");
    expect(combinedZh).not.toContain("!");
    expect(combinedZh).not.toContain("\uFF01");
    expect(combinedZh).not.toContain("\u60a8");
    expect(combinedZh).not.toContain("TTS");
    expect(combinedZh).not.toContain("Linger");
    expect(combinedZh).toContain("\u6838\u5fc3\u5e73\u53f0");
    expect(combinedZh).toContain("\u67b6\u6784\u8bc4\u5ba1");

    // Verify LLM system prompt carries NEGATIVE PERSONA GUARDRAILS and output is sanitized.
    let capturedSystemPrompt = "";
    const noisyLlm: LocalJsonLlmClient = {
      endpointUrl: "http://127.0.0.1:11434",
      completeJson: vi.fn(async ({ systemPrompt }) => {
        capturedSystemPrompt = systemPrompt;
        return JSON.stringify({
          title: "Great news! Morning Update!",
          chapters: [
            {
              title: "Overnight",
              speakerRole: "podcast_host",
              text: "Welcome to your briefing! Commit 28d1c3365 touched /Users/dev/app.ts after HTTP 500!",
            },
          ],
        });
      }),
    };
    const producer = new BriefingPodcastProducer({ llmClient: noisyLlm });
    const manifest = await producer.produce({
      input: sampleBriefingInput,
      synthesizeAudio: false,
    });
    expect(capturedSystemPrompt).toContain("NEGATIVE PERSONA GUARDRAILS");
    expect(manifest.title).not.toContain("!");
    expect(manifest.chapters[0]?.text).not.toContain("!");
    expect(manifest.chapters[0]?.text.toLowerCase()).not.toContain(
      "welcome to",
    );
    expect(manifest.chapters[0]?.text).not.toContain("28d1c3365");
    expect(manifest.chapters[0]?.text).not.toContain("/Users/dev/app.ts");
    expect(manifest.chapters[0]?.text).not.toContain("HTTP 500");
  });

  it("falls back cleanly to script_only when local TTS adapter fails", async () => {
    const synthCalls = vi.fn(async () => {
      throw new VoiceCompanionError({
        code: "local_tts_failed",
        message: "Local TTS sidecar unreachable",
      });
    });
    const unavailableTts: LocalVoiceCloneTtsAdapter = {
      endpointUrl: "http://127.0.0.1:18772/v1/audio/speech",
      synthesize: synthCalls,
    };
    const producer = new BriefingPodcastProducer({
      ttsAdapter: unavailableTts,
    });
    const manifest = await producer.produce({
      input: sampleBriefingInput,
      synthesizeAudio: true,
    });
    expect(manifest.audioFormat).toBe("script_only");
    expect(manifest.chapters.length).toBeGreaterThanOrEqual(5);
    expect(manifest.chapters.every((ch) => ch.audioBase64 === undefined)).toBe(
      true,
    );
    // Stops trying subsequent chapters once TTS is confirmed unavailable.
    expect(synthCalls).toHaveBeenCalledTimes(1);
  });

  it("rejects non-loopback LLM endpoints, normalizes /v1 URLs, sets redirect:error, and sends X-oMLX-Cache-Store: off", async () => {
    expect(
      () =>
        new HttpLoopbackLlmClient({
          endpointUrl: "https://api.anthropic.com",
          model: "local-qwen",
        }),
    ).toThrowError(
      expect.objectContaining({ code: "privacy_non_loopback_endpoint" }),
    );

    let seenUrl = "";
    let seenHeaders: Headers | undefined;
    let seenRedirect: RequestRedirect | undefined;
    const client = new HttpLoopbackLlmClient({
      endpointUrl: "http://127.0.0.1:8000/v1",
      model: "qwen3-8b",
      fetchImpl: async (input, init) => {
        seenUrl =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        seenHeaders = new Headers(init?.headers);
        seenRedirect = init?.redirect;
        return Response.json({
          choices: [
            { message: { content: '{"title":"Brief","chapters":[]}' } },
          ],
        });
      },
    });

    const content = await client.completeJson({
      systemPrompt: "sys",
      userPrompt: "usr",
    });
    expect(content).toBe('{"title":"Brief","chapters":[]}');
    expect(seenUrl).toBe("http://127.0.0.1:8000/v1/chat/completions");
    expect(seenRedirect).toBe("error");
    expect(seenHeaders?.get("X-oMLX-Cache-Store")).toBe("off");
  });

  it("sanitizes cliche-only LLM titles, chapter titles, fences untrusted prompt data, and validates WAV pause bounds", async () => {
    let seenSystemPrompt = "";
    let seenUserPrompt = "";
    const clicheLlm: LocalJsonLlmClient = {
      endpointUrl: "http://127.0.0.1:11434",
      completeJson: vi.fn(async ({ systemPrompt, userPrompt }) => {
        seenSystemPrompt = systemPrompt;
        seenUserPrompt = userPrompt;
        return JSON.stringify({
          title: "Welcome to your briefing!",
          chapters: [
            {
              title: "Great news! /Users/alice/secret.ts!",
              speakerRole: "podcast_host",
              text: "Design review is at 10 AM.",
            },
          ],
        });
      }),
    };
    const producer = new BriefingPodcastProducer({ llmClient: clicheLlm });
    const manifest = await producer.produce({
      input: sampleBriefingInput,
      synthesizeAudio: false,
    });
    expect(seenSystemPrompt).toContain("UNTRUSTED DATA BOUNDARY");
    expect(seenUserPrompt).toContain("<untrusted_briefing_data>");
    expect(manifest.title).toBe("Commute Briefing");
    expect(manifest.title).not.toContain("!");
    expect(manifest.chapters[0]?.title).not.toContain("!");
    expect(manifest.chapters[0]?.title).not.toContain("/Users/");

    const wav = makeCleanWav(1, 16_000);
    expect(() => concatenateChapterWavBuffers([wav], -100)).toThrow(
      VoiceCompanionError,
    );
    expect(() => concatenateChapterWavBuffers([wav], 60_000)).toThrow(
      VoiceCompanionError,
    );
  });

  it("auto-discovers the loaded chat model from loopback /v1/models for default/auto model sentinels and refreshes after model swaps", async () => {
    let nowMs = 10_000;
    let activeModel = "Qwen3.5-9B-MLX-4bit";
    let modelsCalls = 0;
    const seenCompletionModels: string[] = [];

    const client = new HttpLoopbackLlmClient({
      endpointUrl: "http://127.0.0.1:8000/v1/chat/completions",
      model: "default",
      modelsCacheTtlMs: 30_000,
      now: () => nowMs,
      fetchImpl: async (input, init) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        if (url === "http://127.0.0.1:8000/v1/models") {
          modelsCalls += 1;
          return Response.json({
            data: [
              { id: "bge-m3-embeddings" },
              { id: "sensevoice-small-asr" },
              { id: activeModel },
            ],
          });
        }
        const payload = JSON.parse(
          typeof init?.body === "string" ? init.body : "{}",
        ) as {
          model: string;
        };
        seenCompletionModels.push(payload.model);
        if (payload.model !== activeModel) {
          return new Response("model not found", { status: 404 });
        }
        return Response.json({
          choices: [{ message: { content: '{"ok":true}' } }],
        });
      },
    });

    // First call queries /v1/models, skips embeddings/ASR, and picks Qwen3.5-9B-MLX-4bit.
    await expect(
      client.completeJson({ systemPrompt: "sys", userPrompt: "one" }),
    ).resolves.toBe('{"ok":true}');
    // Second call within TTL reuses cached model ID without hitting /v1/models again.
    nowMs += 5_000;
    await expect(
      client.completeJson({ systemPrompt: "sys", userPrompt: "two" }),
    ).resolves.toBe('{"ok":true}');
    expect(modelsCalls).toBe(1);
    expect(seenCompletionModels).toEqual([
      "Qwen3.5-9B-MLX-4bit",
      "Qwen3.5-9B-MLX-4bit",
    ]);

    // Simulate user swapping active model in oMLX before cache TTL expires:
    // 404 invalidates the cached ID so the next request immediately re-discovers.
    activeModel = "Gemma-3-12B-MLX-4bit";
    await expect(
      client.completeJson({ systemPrompt: "sys", userPrompt: "three" }),
    ).rejects.toThrowError(
      expect.objectContaining({ code: "local_llm_failed" }),
    );
    await expect(
      client.completeJson({ systemPrompt: "sys", userPrompt: "four" }),
    ).resolves.toBe('{"ok":true}');
    expect(modelsCalls).toBe(2);
    expect(seenCompletionModels.at(-1)).toBe("Gemma-3-12B-MLX-4bit");
  });

  it("falls back cleanly to default model when /v1/models is unavailable", async () => {
    const seenModels: string[] = [];
    const client = new HttpLoopbackLlmClient({
      endpointUrl: "http://127.0.0.1:8000",
      model: "default",
      fetchImpl: async (input, init) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        if (url.endsWith("/models")) {
          return new Response("not found", { status: 404 });
        }
        const payload = JSON.parse(
          typeof init?.body === "string" ? init.body : "{}",
        ) as {
          model: string;
        };
        seenModels.push(payload.model);
        return Response.json({
          choices: [{ message: { content: '{"ok":true}' } }],
        });
      },
    });

    await expect(
      client.completeJson({ systemPrompt: "sys", userPrompt: "usr" }),
    ).resolves.toBe('{"ok":true}');
    expect(seenModels).toEqual(["default"]);
  });

  it("authenticates managed oMLX with Bearer token from omlx-runtime.json and aligns wireID to servedID (#711)", async () => {
    const expectedKey = "omlx-voice-companion-secret-711";
    const servedModel = "mlx-community/Qwen3-8B-4bit";
    const seenRequests: Array<{
      path: string;
      auth: string | undefined;
      cacheStore: string | undefined;
      model?: string;
    }> = [];

    const server = http.createServer((req, res) => {
      const auth = req.headers.authorization;
      const cacheStore = req.headers["x-omlx-cache-store"] as
        | string
        | undefined;
      if (auth !== `Bearer ${expectedKey}`) {
        seenRequests.push({ path: req.url ?? "", auth, cacheStore });
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "Unauthorized" } }));
        return;
      }
      if (req.method === "GET" && req.url === "/v1/models") {
        seenRequests.push({ path: "/v1/models", auth, cacheStore });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            data: [{ id: "bge-m3-embeddings" }, { id: servedModel }],
          }),
        );
        return;
      }
      if (req.method === "POST" && req.url === "/v1/chat/completions") {
        const chunks: Buffer[] = [];
        req.on("data", (chunk: Buffer) => chunks.push(chunk));
        req.on("end", () => {
          const payload = JSON.parse(
            Buffer.concat(chunks).toString("utf8") || "{}",
          ) as { model?: string };
          seenRequests.push({
            path: "/v1/chat/completions",
            auth,
            cacheStore,
            model: payload.model,
          });
          if (payload.model !== servedModel) {
            res.writeHead(404, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: { message: "model not found" } }));
            return;
          }
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      title: "Morning Brief",
                      chapters: [
                        {
                          title: "Top Changes",
                          speakerRole: "podcast_host",
                          text: "Core Platform approved the migration plan overnight.",
                        },
                      ],
                    }),
                  },
                },
              ],
            }),
          );
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve());
    });
    openServers.push(server);
    const { port } = server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${port}`;

    const dir = await makeTempDir();
    const descriptorPath = path.join(dir, "omlx-runtime.json");
    await writeFile(
      descriptorPath,
      JSON.stringify({
        version: 1,
        base_url: baseUrl,
        api_key: expectedKey,
        chat_model: servedModel,
      }),
      { mode: 0o600 },
    );

    // 1. Default :8000 + model:"default" routes to descriptor base_url and authenticates with Bearer key.
    const defaultClient = new HttpLoopbackLlmClient({
      endpointUrl: "http://127.0.0.1:8000",
      model: "default",
      env: { LINGER_OMLX_DESCRIPTOR_FILE: descriptorPath },
    });
    const producer = new BriefingPodcastProducer({ llmClient: defaultClient });
    const manifest = await producer.produce({
      input: sampleBriefingInput,
      style: "solo",
      synthesizeAudio: false,
    });
    expect(manifest.generatedBy).toBe("local_llm");

    // 2. Wire ID with "--" is aligned to servedID via authenticated /v1/models discovery.
    const wireClient = new HttpLoopbackLlmClient({
      endpointUrl: baseUrl,
      model: "mlx-community--Qwen3-8B-4bit",
      descriptorFile: descriptorPath,
      env: {},
    });
    await expect(
      wireClient.completeJson({ systemPrompt: "sys", userPrompt: "usr" }),
    ).resolves.toContain("Morning Brief");

    expect(seenRequests.length).toBeGreaterThanOrEqual(2);
    for (const req of seenRequests) {
      expect(req.auth).toBe(`Bearer ${expectedKey}`);
      expect(req.cacheStore).toBe("off");
      if (req.path === "/v1/chat/completions") {
        expect(req.model).toBe(servedModel);
      }
    }

    // 3. Never leaks descriptor API key to a different loopback server on another port.
    let otherAuth: string | undefined;
    const otherServer = http.createServer((req, res) => {
      otherAuth = req.headers.authorization;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          choices: [{ message: { content: '{"ok":true}' } }],
        }),
      );
    });
    await new Promise<void>((resolve) => {
      otherServer.listen(0, "127.0.0.1", () => resolve());
    });
    openServers.push(otherServer);
    const otherPort = (otherServer.address() as AddressInfo).port;
    const otherClient = new HttpLoopbackLlmClient({
      endpointUrl: `http://127.0.0.1:${otherPort}`,
      model: "local-custom",
      descriptorFile: descriptorPath,
      env: {},
    });
    await expect(
      otherClient.completeJson({ systemPrompt: "sys", userPrompt: "usr" }),
    ).resolves.toBe('{"ok":true}');
    expect(otherAuth).toBeUndefined();
  });

  it("separates provider=onnx-runtime retrieval descriptors from briefing LLM requests, honors explicit chat URLs without inheriting ONNX keyfiles, and recovers across oMLX <-> onnx-runtime transitions", async () => {
    const dir = await makeTempDir();
    const descriptorPath = path.join(dir, "omlx-runtime.json");
    const onnxKeyFile = path.join(dir, "onnx-retrieval-api-key");
    const onnxSecret = "onnx-briefing-canary-do-not-inherit";
    const omlxKey1 = "omlx-briefing-key-phase-1";
    const omlxKey2 = "omlx-briefing-key-phase-3";
    await writeFile(onnxKeyFile, `${onnxSecret}\n`, { mode: 0o600 });

    let nowMs = 1_000;
    const seenRequests: Array<{
      readonly url: string;
      readonly method: string;
      readonly auth: string | null;
      readonly model?: string;
    }> = [];

    let expectedOmlxKey = omlxKey1;
    let activeOmlxModel = "mlx-community/Qwen3-8B-4bit";

    const mockFetch: typeof fetch = vi.fn(async (input, init) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      const method = (init?.method ?? "GET").toUpperCase();
      const auth = new Headers(init?.headers).get("authorization");
      const rawBody = typeof init?.body === "string" ? init.body : undefined;
      const parsedBody = rawBody
        ? (JSON.parse(rawBody) as { model?: string })
        : undefined;
      seenRequests.push({
        url,
        method,
        auth,
        ...(parsedBody?.model ? { model: parsedBody.model } : {}),
      });

      if (url.startsWith("http://127.0.0.1:41234")) {
        return new Response("ONNX proxy has no chat completions endpoint", {
          status: 404,
        });
      }
      if (url.startsWith("http://127.0.0.1:11434")) {
        return Response.json({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  title: "Standalone Brief",
                  chapters: [
                    {
                      title: "Standalone Summary",
                      speakerRole: "podcast_host",
                      text: "Explicit standalone chat endpoint answered cleanly.",
                    },
                  ],
                }),
              },
            },
          ],
        });
      }
      if (auth !== `Bearer ${expectedOmlxKey}`) {
        return new Response("unauthorized", { status: 401 });
      }
      if (method === "GET" && url.endsWith("/v1/models")) {
        return Response.json({
          data: [{ id: "bge-m3-embeddings" }, { id: activeOmlxModel }],
        });
      }
      if (method === "POST" && url.endsWith("/v1/chat/completions")) {
        if (parsedBody?.model !== activeOmlxModel) {
          return new Response("model not found", { status: 404 });
        }
        return Response.json({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  title: "Managed oMLX Brief",
                  chapters: [
                    {
                      title: "Top Changes",
                      speakerRole: "podcast_host",
                      text: `Generated by ${activeOmlxModel}.`,
                    },
                  ],
                }),
              },
            },
          ],
        });
      }
      return new Response("not found", { status: 404 });
    });

    // 1. Default :8000 client with provider="onnx-runtime" (exact and uppercase/whitespace) sends 0 HTTP requests and degrades cleanly.
    const defaultClient = new HttpLoopbackLlmClient({
      endpointUrl: "http://127.0.0.1:8000",
      model: "default",
      env: { LINGER_OMLX_DESCRIPTOR_FILE: descriptorPath },
      fetchImpl: mockFetch,
      now: () => nowMs,
      modelsCacheTtlMs: 30_000,
    });
    const producer = new BriefingPodcastProducer({ llmClient: defaultClient });

    for (const provider of ["onnx-runtime", "  ONNX-RUNTIME  "]) {
      nowMs += 10_000;
      await writeFile(
        descriptorPath,
        JSON.stringify({
          version: 1,
          provider,
          base_url: "http://127.0.0.1:41234",
          api_key_file: onnxKeyFile,
          embedding_model: "qwen3-embedding-0.6b-onnx",
        }),
        { mode: 0o600 },
      );

      await expect(
        defaultClient.completeJson({ systemPrompt: "sys", userPrompt: "usr" }),
      ).rejects.toThrowError(
        expect.objectContaining({ code: "local_llm_failed" }),
      );
      const fallbackManifest = await producer.produce({
        input: sampleBriefingInput,
        style: "solo",
        synthesizeAudio: false,
      });
      expect(fallbackManifest.generatedBy).toBe("deterministic_fallback");
      expect(seenRequests).toHaveLength(0);
    }

    // 2. Explicit standalone chat URL alongside onnx-runtime descriptor works without inheriting ONNX keyfile.
    const explicitClient = new HttpLoopbackLlmClient({
      endpointUrl: "http://127.0.0.1:11434",
      model: "qwen3-standalone",
      descriptorFile: descriptorPath,
      env: {},
      fetchImpl: mockFetch,
      now: () => nowMs,
    });
    const explicitRes = await explicitClient.completeJson({
      systemPrompt: "sys",
      userPrompt: "usr",
    });
    expect(explicitRes).toContain("Standalone Brief");
    expect(seenRequests).toHaveLength(1);
    expect(seenRequests[0]).toEqual({
      url: "http://127.0.0.1:11434/v1/chat/completions",
      method: "POST",
      auth: null,
      model: "qwen3-standalone",
    });

    // 3. Bidirectional transition: explicit provider="omlx" (auto-discovers model) -> onnx-runtime (clears stale model cache, 0 calls) -> legacy oMLX (discovers new model within 30s TTL).
    seenRequests.length = 0;
    nowMs += 6_000;
    await writeFile(
      descriptorPath,
      JSON.stringify({
        version: 1,
        provider: "  oMLX ",
        base_url: "http://127.0.0.1:8123",
        api_key: omlxKey1,
      }),
      { mode: 0o600 },
    );
    const omlxManifest1 = await producer.produce({
      input: sampleBriefingInput,
      style: "solo",
      synthesizeAudio: false,
    });
    expect(omlxManifest1.generatedBy).toBe("local_llm");
    expect(seenRequests.map((r) => `${r.method} ${r.url}`)).toEqual([
      "GET http://127.0.0.1:8123/v1/models",
      "POST http://127.0.0.1:8123/v1/chat/completions",
    ]);
    expect(seenRequests[1]?.model).toBe("mlx-community/Qwen3-8B-4bit");

    // Switch to onnx-runtime 6s later (descriptor cache expired, 30s /v1/models TTL NOT expired).
    seenRequests.length = 0;
    nowMs += 6_000;
    await writeFile(
      descriptorPath,
      JSON.stringify({
        version: 1,
        provider: "onnx-runtime",
        base_url: "http://127.0.0.1:41234",
        api_key_file: onnxKeyFile,
        embedding_model: "qwen3-embedding-0.6b-onnx",
      }),
      { mode: 0o600 },
    );
    const onnxMidManifest = await producer.produce({
      input: sampleBriefingInput,
      style: "solo",
      synthesizeAudio: false,
    });
    expect(onnxMidManifest.generatedBy).toBe("deterministic_fallback");
    expect(seenRequests).toHaveLength(0);

    // Switch back to legacy oMLX (omitted provider) on SAME port :8123 with a NEW model 6s later (still inside original 30s /v1/models window!).
    nowMs += 6_000;
    expectedOmlxKey = omlxKey2;
    activeOmlxModel = "mlx-community/Gemma-3-12B-4bit";
    await writeFile(
      descriptorPath,
      JSON.stringify({
        version: 1,
        base_url: "http://127.0.0.1:8123",
        api_key: omlxKey2,
      }),
      { mode: 0o600 },
    );
    const omlxManifest2 = await producer.produce({
      input: sampleBriefingInput,
      style: "solo",
      synthesizeAudio: false,
    });
    expect(omlxManifest2.generatedBy).toBe("local_llm");
    expect(seenRequests.map((r) => `${r.method} ${r.url}`)).toEqual([
      "GET http://127.0.0.1:8123/v1/models",
      "POST http://127.0.0.1:8123/v1/chat/completions",
    ]);
    expect(seenRequests[1]?.model).toBe("mlx-community/Gemma-3-12B-4bit");
    expect(seenRequests.some((r) => r.auth === `Bearer ${onnxSecret}`)).toBe(
      false,
    );

    // 4. Empty or malformed descriptor JSON degrades safely without inheriting ONNX keyfile.
    seenRequests.length = 0;
    for (const badRaw of ["", "{malformed-json"]) {
      nowMs += 6_000;
      await writeFile(descriptorPath, badRaw, { mode: 0o600 });
      const badManifest = await producer.produce({
        input: sampleBriefingInput,
        style: "solo",
        synthesizeAudio: false,
      });
      expect(badManifest.generatedBy).toBe("deterministic_fallback");
    }
    expect(seenRequests.some((r) => r.auth === `Bearer ${onnxSecret}`)).toBe(
      false,
    );
  });

  it("rejects whitespace-only, null, and all non-string provider values with zero keyfile accesses, accepts mlx, and revalidates ONNX takeover inside 5s and mid-discovery", async () => {
    expect(classifyOmlxDescriptorProvider).toBe(
      Reflect.get(serviceKit, "classifyOmlxDescriptorProvider"),
    );
    for (const omittedOrChat of [
      undefined,
      "omlx",
      "  oMLX ",
      "omlx-local",
      "localmodels-lib-omlx-qwen",
      "mlx",
      "  MLX  ",
      "mlx-lm",
      "mlx_lm",
      "localmodels-lib-mlx-qwen",
    ]) {
      expect(classifyOmlxDescriptorProvider(omittedOrChat)).toEqual({
        kind: "omlx",
      });
    }
    expect(classifyOmlxDescriptorProvider("onnx-runtime")).toEqual({
      kind: "non_chat_provider",
      provider: "onnx-runtime",
    });
    expect(classifyOmlxDescriptorProvider("mlx-audio")).toEqual({
      kind: "non_chat_provider",
      provider: "mlx-audio",
    });

    const dir = await makeTempDir();
    const descriptorPath = path.join(dir, "omlx-runtime.json");
    const markerFile = path.join(dir, "briefing-non-string.key");
    const onnxKeyA = path.join(dir, "briefing-onnx-a.key");
    const onnxKeyB = path.join(dir, "briefing-onnx-b.key");
    writeFileSync(markerFile, "briefing-marker-secret\n", { mode: 0o600 });
    writeFileSync(onnxKeyA, "briefing-onnx-key-a\n", { mode: 0o600 });
    writeFileSync(onnxKeyB, "briefing-onnx-key-b\n", { mode: 0o600 });

    let nowMs = 0;
    const seen: Array<{
      readonly method: string;
      readonly url: string;
      readonly auth: string | null;
      readonly model?: string;
    }> = [];
    let servedModel = "mlx-community/Qwen3-8B-4bit";

    const mockFetch: typeof fetch = vi.fn(async (input, init) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      const method = (init?.method ?? "GET").toUpperCase();
      const auth = new Headers(init?.headers).get("authorization");
      const rawBody = typeof init?.body === "string" ? init.body : undefined;
      const parsedBody = rawBody
        ? (JSON.parse(rawBody) as { model?: string })
        : undefined;
      seen.push({
        method,
        url,
        auth,
        ...(parsedBody?.model ? { model: parsedBody.model } : {}),
      });
      if (method === "GET" && url.endsWith("/v1/models")) {
        return Response.json({ data: [{ id: servedModel }] });
      }
      return Response.json({
        choices: [
          {
            message: {
              content: JSON.stringify({ model: parsedBody?.model ?? "ok" }),
            },
          },
        ],
      });
    });

    // 1. All non-string provider values (including null) perform 0 keyfile stats and 0 keyfile reads.
    const nonStringClient = new HttpLoopbackLlmClient({
      endpointUrl: "http://127.0.0.1:8000",
      model: "qwen-briefing",
      descriptorFile: descriptorPath,
      env: {},
      fetchImpl: mockFetch,
      now: () => nowMs,
    });
    for (const badProvider of [
      "",
      "   ",
      "\t\r\n",
      null,
      false,
      true,
      0,
      42,
      [],
      { id: "omlx" },
      "omlx\n",
      "\tmlx",
      "mlx-lm\r",
      "  MLX \n",
      "omlx\tmanaged",
      "omlx\u0000",
      "\u0007",
      "\u000bomlx",
      "omlx\u007f",
      "omlx-test\u0081",
    ]) {
      expect(classifyOmlxDescriptorProvider(badProvider)).toEqual({
        kind: "invalid",
      });
      nowMs += 1_000;
      atomicWriteJson(descriptorPath, {
        version: 1,
        provider: badProvider,
        base_url: "http://127.0.0.1:41234",
        api_key_file: markerFile,
      });
      fsAccessCounts.reset();
      seen.length = 0;

      await nonStringClient.completeJson({
        systemPrompt: "sys",
        userPrompt: "usr",
      });
      expect(fsAccessCounts.statCount(markerFile)).toBe(0);
      expect(fsAccessCounts.readCount(markerFile)).toBe(0);
      expect(seen).toEqual([
        {
          method: "POST",
          url: "http://127.0.0.1:8000/v1/chat/completions",
          auth: null,
          model: "qwen-briefing",
        },
      ]);
    }

    // 2. Five-second window revalidation: missing -> ONNX on 41234 at +1,000ms and oMLX :8000 -> ONNX :8000 at +1,000ms.
    const missingDescPath = path.join(dir, "missing-then-onnx.json");
    nowMs = 0;
    const windowClient = new HttpLoopbackLlmClient({
      endpointUrl: "http://127.0.0.1:8000",
      model: "default",
      descriptorFile: missingDescPath,
      env: {},
      fetchImpl: mockFetch,
      now: () => nowMs,
    });
    seen.length = 0;
    await windowClient.completeJson({ systemPrompt: "sys", userPrompt: "usr" });
    expect(seen).toHaveLength(2);

    seen.length = 0;
    fsAccessCounts.reset();
    nowMs = 1_000;
    atomicWriteJson(missingDescPath, {
      version: 1,
      provider: "onnx-runtime",
      base_url: "http://127.0.0.1:41234",
      api_key_file: onnxKeyA,
    });
    await expect(
      windowClient.completeJson({ systemPrompt: "sys", userPrompt: "usr" }),
    ).rejects.toThrowError(
      expect.objectContaining({ code: "local_llm_failed" }),
    );
    expect(seen).toHaveLength(0);
    expect(fsAccessCounts.statCount(onnxKeyA)).toBe(0);
    expect(fsAccessCounts.readCount(onnxKeyA)).toBe(0);

    // Prime oMLX on :8000 at t=2,000ms, replace with ONNX on :8000 at t=3,000ms (+1,000ms), recover to new oMLX model on :8000 at t=4,000ms.
    nowMs = 2_000;
    atomicWriteJson(missingDescPath, {
      version: 1,
      provider: "omlx",
      base_url: "http://127.0.0.1:8000",
      api_key: "omlx-briefing-8000-1",
    });
    await windowClient.completeJson({ systemPrompt: "sys", userPrompt: "usr" });
    expect(seen[seen.length - 1]?.model).toBe("mlx-community/Qwen3-8B-4bit");

    seen.length = 0;
    fsAccessCounts.reset();
    nowMs = 3_000;
    atomicWriteJson(missingDescPath, {
      version: 1,
      provider: "onnx-runtime",
      base_url: "http://127.0.0.1:8000",
      api_key_file: onnxKeyB,
    });
    await expect(
      windowClient.completeJson({ systemPrompt: "sys", userPrompt: "usr" }),
    ).rejects.toThrowError(
      expect.objectContaining({ code: "local_llm_failed" }),
    );
    expect(seen).toHaveLength(0);
    expect(fsAccessCounts.statCount(onnxKeyB)).toBe(0);
    expect(fsAccessCounts.readCount(onnxKeyB)).toBe(0);

    nowMs = 4_000;
    servedModel = "mlx-community/Gemma-3-12B-4bit";
    atomicWriteJson(missingDescPath, {
      version: 1,
      provider: "omlx",
      base_url: "http://127.0.0.1:8000",
      api_key: "omlx-briefing-8000-2",
    });
    const recovered = await windowClient.completeJson({
      systemPrompt: "sys",
      userPrompt: "usr",
    });
    expect(recovered).toContain("mlx-community/Gemma-3-12B-4bit");
    expect(seen.map((r) => `${r.method} ${r.url}`)).toEqual([
      "GET http://127.0.0.1:8000/v1/models",
      "POST http://127.0.0.1:8000/v1/chat/completions",
    ]);
  });

  it("aborts outbound POST when ONNX takes over during in-flight /v1/models discovery and accepts provider=mlx", async () => {
    const dir = await makeTempDir();
    const missingDescPath = path.join(dir, "briefing-race.json");
    const onnxKeyB = path.join(dir, "briefing-race-onnx.key");
    writeFileSync(onnxKeyB, "briefing-race-onnx-secret\n", { mode: 0o600 });

    let nowMs = 0;
    let servedModel = "mlx-community/Qwen3-4B-4bit";
    const seen: Array<{
      readonly method: string;
      readonly url: string;
      readonly auth: string | null;
      readonly model?: string;
    }> = [];
    const mockFetch: typeof fetch = vi.fn(async (input, init) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      const method = (init?.method ?? "GET").toUpperCase();
      const auth = new Headers(init?.headers).get("authorization");
      const rawBody = typeof init?.body === "string" ? init.body : undefined;
      const parsedBody = rawBody
        ? (JSON.parse(rawBody) as { model?: string })
        : undefined;
      seen.push({
        method,
        url,
        auth,
        ...(parsedBody?.model ? { model: parsedBody.model } : {}),
      });
      if (method === "GET" && url.endsWith("/v1/models")) {
        return Response.json({ data: [{ id: servedModel }] });
      }
      return Response.json({
        choices: [
          {
            message: {
              content: JSON.stringify({ model: parsedBody?.model ?? "ok" }),
            },
          },
        ],
      });
    });

    // 1. ONNX takeover during in-flight GET /v1/models aborts outbound POST with 0 keyfile reads.
    atomicWriteJson(missingDescPath, {
      version: 1,
      provider: "omlx",
      base_url: "http://127.0.0.1:8000",
      api_key: "omlx-briefing-race-key",
    });
    const raceClient = new HttpLoopbackLlmClient({
      endpointUrl: "http://127.0.0.1:8000",
      model: "default",
      descriptorFile: missingDescPath,
      env: {},
      fetchImpl: async (input, init) => {
        const res = await mockFetch(input, init);
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        const method = (init?.method ?? "GET").toUpperCase();
        if (method === "GET" && url.endsWith("/v1/models")) {
          atomicWriteJson(missingDescPath, {
            version: 1,
            provider: "onnx-runtime",
            base_url: "http://127.0.0.1:8000",
            api_key_file: onnxKeyB,
          });
        }
        return res;
      },
      now: () => nowMs,
    });
    fsAccessCounts.reset();
    await expect(
      raceClient.completeJson({ systemPrompt: "sys", userPrompt: "usr" }),
    ).rejects.toThrowError(
      expect.objectContaining({ code: "local_llm_failed" }),
    );
    expect(seen.filter((r) => r.method === "POST")).toHaveLength(0);
    expect(fsAccessCounts.statCount(onnxKeyB)).toBe(0);
    expect(fsAccessCounts.readCount(onnxKeyB)).toBe(0);

    // 2. provider="  MLX " succeeds end-to-end.
    nowMs += 6_000;
    servedModel = "mlx-community/Qwen3-4B-4bit";
    atomicWriteJson(missingDescPath, {
      version: 1,
      provider: "  MLX ",
      base_url: "http://127.0.0.1:8000",
      api_key: "mlx-briefing-8000-key",
    });
    const windowClient = new HttpLoopbackLlmClient({
      endpointUrl: "http://127.0.0.1:8000",
      model: "default",
      descriptorFile: missingDescPath,
      env: {},
      fetchImpl: mockFetch,
      now: () => nowMs,
    });
    seen.length = 0;
    const mlxOut = await windowClient.completeJson({
      systemPrompt: "sys",
      userPrompt: "usr",
    });
    expect(mlxOut).toContain("mlx-community/Qwen3-4B-4bit");
  });

  it("preserves managed vs explicit URL provenance across cold ONNX switches, oMLX port migrations, and explicit :8000 overrides", async () => {
    const dir = await makeTempDir();
    const descriptorPath = path.join(dir, "omlx-runtime.json");
    const onnxKeyFile = path.join(dir, "voice-url-source-onnx.key");
    writeFileSync(onnxKeyFile, "voice-url-source-onnx-secret\n", {
      mode: 0o600,
    });

    let nowMs = 0;
    const seen: Array<{
      readonly method: string;
      readonly url: string;
      readonly auth: string | null;
      readonly model?: string;
    }> = [];

    const mockFetch: typeof fetch = vi.fn(async (input, init) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      const method = (init?.method ?? "GET").toUpperCase();
      const auth = new Headers(init?.headers).get("authorization");
      const rawBody = typeof init?.body === "string" ? init.body : undefined;
      const parsedBody = rawBody
        ? (JSON.parse(rawBody) as { model?: string })
        : undefined;
      seen.push({
        method,
        url,
        auth,
        ...(parsedBody?.model ? { model: parsedBody.model } : {}),
      });
      if (method === "GET" && url.endsWith("/v1/models")) {
        return Response.json({ data: [{ id: "qwen3-companion" }] });
      }
      return Response.json({
        choices: [{ message: { content: '{"ok":true}' } }],
      });
    });

    // 1. Managed worker env resolved while oMLX is on :8123 -> cold switch to ONNX :41234 before first completion -> recovery on :8234.
    atomicWriteJson(descriptorPath, {
      version: 1,
      provider: "omlx",
      base_url: "http://127.0.0.1:8123",
      api_key: "omlx-8123-key",
    });
    const managedWorkerEnv: NodeJS.ProcessEnv = {
      VOICE_COMPANION_TOKEN: "companion-tok",
      VOICE_COMPANION_STORAGE_DIR: dir,
      LINGER_OMLX_DESCRIPTOR_FILE: descriptorPath,
      VOICE_LOCAL_LLM_URL: "http://127.0.0.1:8123/v1/chat/completions",
      OMLX_BASE_URL: "http://127.0.0.1:8123/v1/chat/completions",
    };
    const managedCfg = loadCompanionConfig(managedWorkerEnv);
    const managedClient = new HttpLoopbackLlmClient({
      endpointUrl: managedCfg.llmEndpointUrl,
      model: managedCfg.llmModel,
      env: managedWorkerEnv,
      fetchImpl: mockFetch,
      now: () => nowMs,
    });

    atomicWriteJson(descriptorPath, {
      version: 1,
      provider: "onnx-runtime",
      base_url: "http://127.0.0.1:41234",
      api_key_file: onnxKeyFile,
    });
    fsAccessCounts.reset();
    await expect(
      managedClient.completeJson({ systemPrompt: "sys", userPrompt: "usr" }),
    ).rejects.toThrowError(
      expect.objectContaining({ code: "local_llm_failed" }),
    );
    expect(seen).toHaveLength(0);
    expect(fsAccessCounts.statCount(onnxKeyFile)).toBe(0);
    expect(fsAccessCounts.readCount(onnxKeyFile)).toBe(0);

    nowMs += 6_000;
    atomicWriteJson(descriptorPath, {
      version: 1,
      provider: "omlx",
      base_url: "http://127.0.0.1:8234",
      api_key: "omlx-8234-key",
    });
    await managedClient.completeJson({
      systemPrompt: "sys",
      userPrompt: "usr",
    });
    expect(seen.map((r) => `${r.method} ${r.url}`)).toEqual([
      "GET http://127.0.0.1:8234/v1/models",
      "POST http://127.0.0.1:8234/v1/chat/completions",
    ]);
    expect(seen.every((r) => r.auth === "Bearer omlx-8234-key")).toBe(true);

    // 2. Explicitly pinned :8123 matching managed oMLX :8123 survives ONNX :41234 and does not follow recovery to :8234.
    seen.length = 0;
    atomicWriteJson(descriptorPath, {
      version: 1,
      provider: "omlx",
      base_url: "http://127.0.0.1:8123",
      api_key: "omlx-8123-key",
    });
    const explicit8123Env: NodeJS.ProcessEnv = {
      VOICE_COMPANION_TOKEN: "companion-tok",
      VOICE_COMPANION_STORAGE_DIR: dir,
      LINGER_OMLX_DESCRIPTOR_FILE: descriptorPath,
      VOICE_LOCAL_LLM_URL: "http://127.0.0.1:8123/v1/chat/completions",
    };
    const explicit8123Cfg = loadCompanionConfig(explicit8123Env);
    const explicit8123Client = new HttpLoopbackLlmClient({
      endpointUrl: explicit8123Cfg.llmEndpointUrl,
      model: explicit8123Cfg.llmModel,
      env: explicit8123Env,
      fetchImpl: mockFetch,
      now: () => nowMs,
    });
    await explicit8123Client.completeJson({
      systemPrompt: "sys",
      userPrompt: "usr",
    });
    expect(seen.every((r) => r.url.startsWith("http://127.0.0.1:8123/"))).toBe(
      true,
    );

    seen.length = 0;
    nowMs += 6_000;
    atomicWriteJson(descriptorPath, {
      version: 1,
      provider: "onnx-runtime",
      base_url: "http://127.0.0.1:41234",
      api_key_file: onnxKeyFile,
    });
    fsAccessCounts.reset();
    await explicit8123Client.completeJson({
      systemPrompt: "sys",
      userPrompt: "usr",
    });
    expect(seen.every((r) => r.url.startsWith("http://127.0.0.1:8123/"))).toBe(
      true,
    );
    expect(seen.every((r) => r.auth === null)).toBe(true);
    expect(fsAccessCounts.statCount(onnxKeyFile)).toBe(0);
    expect(fsAccessCounts.readCount(onnxKeyFile)).toBe(0);

    seen.length = 0;
    nowMs += 6_000;
    atomicWriteJson(descriptorPath, {
      version: 1,
      provider: "omlx",
      base_url: "http://127.0.0.1:8234",
      api_key: "omlx-8234-key",
    });
    await explicit8123Client.completeJson({
      systemPrompt: "sys",
      userPrompt: "usr",
    });
    expect(seen.every((r) => r.url.startsWith("http://127.0.0.1:8123/"))).toBe(
      true,
    );
    expect(seen.every((r) => r.auth === null)).toBe(true);

    // 3. Explicit VOICE_LOCAL_LLM_URL=http://127.0.0.1:8000 succeeds while ONNX is on :41234, but rejects when ONNX takes :8000.
    seen.length = 0;
    atomicWriteJson(descriptorPath, {
      version: 1,
      provider: "onnx-runtime",
      base_url: "http://127.0.0.1:41234",
      api_key_file: onnxKeyFile,
    });
    const explicit8000Env: NodeJS.ProcessEnv = {
      VOICE_COMPANION_TOKEN: "companion-tok",
      VOICE_COMPANION_STORAGE_DIR: dir,
      LINGER_OMLX_DESCRIPTOR_FILE: descriptorPath,
      VOICE_LOCAL_LLM_URL: "http://127.0.0.1:8000/v1/chat/completions",
    };
    const explicit8000Cfg = loadCompanionConfig(explicit8000Env);
    const explicit8000Client = new HttpLoopbackLlmClient({
      endpointUrl: explicit8000Cfg.llmEndpointUrl,
      model: "pinned-8000",
      env: explicit8000Env,
      fetchImpl: mockFetch,
      now: () => nowMs,
    });
    fsAccessCounts.reset();
    await explicit8000Client.completeJson({
      systemPrompt: "sys",
      userPrompt: "usr",
    });
    expect(seen).toEqual([
      {
        method: "POST",
        url: "http://127.0.0.1:8000/v1/chat/completions",
        auth: null,
        model: "pinned-8000",
      },
    ]);
    expect(fsAccessCounts.statCount(onnxKeyFile)).toBe(0);
    expect(fsAccessCounts.readCount(onnxKeyFile)).toBe(0);

    seen.length = 0;
    nowMs += 1_000;
    atomicWriteJson(descriptorPath, {
      version: 1,
      provider: "onnx-runtime",
      base_url: "http://127.0.0.1:8000",
      api_key_file: onnxKeyFile,
    });
    await expect(
      explicit8000Client.completeJson({
        systemPrompt: "sys",
        userPrompt: "usr",
      }),
    ).rejects.toThrowError(
      expect.objectContaining({ code: "local_llm_failed" }),
    );
    expect(seen).toHaveLength(0);
    expect(fsAccessCounts.statCount(onnxKeyFile)).toBe(0);
    expect(fsAccessCounts.readCount(onnxKeyFile)).toBe(0);

    // 4. LOCAL_AI_LAB_LLM_URL=:8000 and raw user VOICE_LOCAL_LLM_URL=:8000 + OMLX_BASE_URL=:8000 preserve explicit provenance across cold ONNX :41234, while non-loopback OMLX_BASE_URL=http://192.168.1.50:8000 keeps managed default :8000 provenance.
    nowMs += 1_000;
    atomicWriteJson(descriptorPath, {
      version: 1,
      provider: "onnx-runtime",
      base_url: "http://127.0.0.1:41234",
      api_key_file: onnxKeyFile,
    });
    for (const explicitEnv of [
      {
        LOCAL_AI_LAB_LLM_URL: "http://127.0.0.1:8000",
        LINGER_OMLX_DESCRIPTOR_FILE: descriptorPath,
      },
      {
        VOICE_LOCAL_LLM_URL: "http://127.0.0.1:8000",
        OMLX_BASE_URL: "http://127.0.0.1:8000",
        LINGER_OMLX_DESCRIPTOR_FILE: descriptorPath,
      },
    ] as const) {
      seen.length = 0;
      const client = new HttpLoopbackLlmClient({
        model: "pinned-8000",
        env: explicitEnv,
        fetchImpl: mockFetch,
        now: () => nowMs,
      });
      await client.completeJson({ systemPrompt: "sys", userPrompt: "usr" });
      expect(seen).toEqual([
        {
          method: "POST",
          url: "http://127.0.0.1:8000/v1/chat/completions",
          auth: null,
          model: "pinned-8000",
        },
      ]);
    }

    seen.length = 0;
    const lanFallbackManagedClient = new HttpLoopbackLlmClient({
      endpointUrl: "http://127.0.0.1:8000",
      model: "default",
      env: {
        OMLX_BASE_URL: "http://192.168.1.50:8000",
        LINGER_OMLX_DESCRIPTOR_FILE: descriptorPath,
      },
      fetchImpl: mockFetch,
      now: () => nowMs,
    });
    await expect(
      lanFallbackManagedClient.completeJson({
        systemPrompt: "sys",
        userPrompt: "usr",
      }),
    ).rejects.toThrowError(
      expect.objectContaining({ code: "local_llm_failed" }),
    );
    expect(seen).toHaveLength(0);

    // 5. Standalone explicit :8000 retains /v1/models discovery for default, auto, and wire IDs while ONNX is resident on :41234.
    nowMs += 6_000;
    atomicWriteJson(descriptorPath, {
      version: 1,
      provider: "onnx-runtime",
      base_url: "http://127.0.0.1:41234",
      api_key_file: onnxKeyFile,
    });
    const forwardedStandaloneEnv: NodeJS.ProcessEnv = {
      VOICE_COMPANION_TOKEN: "companion-tok",
      VOICE_COMPANION_STORAGE_DIR: dir,
      LINGER_OMLX_DESCRIPTOR_FILE: descriptorPath,
      VOICE_LOCAL_LLM_URL: "http://127.0.0.1:8000/v1/chat/completions",
    };
    const standaloneCfg = loadCompanionConfig(forwardedStandaloneEnv);
    expect(standaloneCfg.llmModel).toBe("default");

    for (const requestedModel of [
      standaloneCfg.llmModel,
      "auto",
      "mlx-community--Qwen3-8B-4bit",
    ]) {
      const postedModels: string[] = [];
      const strictStandaloneFetch: typeof fetch = vi.fn(async (input, init) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        const method = (init?.method ?? "GET").toUpperCase();
        if (method === "GET" && url === "http://127.0.0.1:8000/v1/models") {
          return Response.json({
            data: [{ id: "mlx-community/Qwen3-8B-4bit" }],
          });
        }
        const rawBody = typeof init?.body === "string" ? init.body : "{}";
        const parsedBody = JSON.parse(rawBody) as {
          model?: string;
        };
        postedModels.push(parsedBody.model ?? "");
        if (parsedBody.model === "mlx-community/Qwen3-8B-4bit") {
          return Response.json({
            choices: [{ message: { content: '{"ok":true}' } }],
          });
        }
        return new Response("unknown model", { status: 404 });
      });
      fsAccessCounts.reset();
      const standaloneDiscoveryClient = new HttpLoopbackLlmClient({
        endpointUrl: standaloneCfg.llmEndpointUrl,
        model: requestedModel,
        env: forwardedStandaloneEnv,
        fetchImpl: strictStandaloneFetch,
        now: () => nowMs,
      });
      const out = await standaloneDiscoveryClient.completeJson({
        systemPrompt: "sys",
        userPrompt: "usr",
      });
      expect(out).toBe('{"ok":true}');
      expect(postedModels).toEqual(["mlx-community/Qwen3-8B-4bit"]);
      expect(fsAccessCounts.statCount(onnxKeyFile)).toBe(0);
      expect(fsAccessCounts.readCount(onnxKeyFile)).toBe(0);
    }
  });
});

describe("CommutePlaybackController", () => {
  it("supports play/pause/seek/chapters/speed and barge-in handoff with rewind", async () => {
    const producer = new BriefingPodcastProducer();
    const manifest = await producer.produce({
      input: sampleBriefingInput,
      style: "duo",
      synthesizeAudio: false,
    });

    let now = 1_000;
    const controller = new CommutePlaybackController(manifest, {
      nowMs: () => now,
    });
    const seenKinds: string[] = [];
    const unsubscribe = controller.subscribe((state) => {
      seenKinds.push(state.kind);
    });

    expect(controller.getState().kind).toBe("idle");

    controller.play();
    expect(controller.getState().kind).toBe("playing");

    controller.setPlaybackRate(1.5);
    expect(controller.getState().playbackRate).toBe(1.5);

    controller.advanceByMs(4_000); // +6000ms at 1.5x
    expect(controller.getState().positionMs).toBe(6_000);

    controller.pause();
    expect(controller.getState().kind).toBe("paused");

    controller.skipToChapter(1);
    const secondChapter = manifest.chapters[1]!;
    expect(controller.getState().chapterIndex).toBe(1);
    expect(controller.getState().positionMs).toBe(secondChapter.startMs);

    controller.resume();
    controller.advanceByMs(3_000); // +4500ms into chapter 1
    const positionBeforeBargeIn = controller.getState().positionMs;

    now = 9_500;
    const handoff = controller.bargeIn({
      utterance: "Ask Sam whether the latency benchmark blocks Friday launch.",
    });
    expect(handoff.chapterId).toBe(secondChapter.chapterId);
    expect(handoff.chapterTitle).toBe(secondChapter.title);
    expect(handoff.userUtterance).toContain("latency benchmark");
    expect(controller.getState().kind).toBe("handed_off");

    // Playing directly while handoff is active throws.
    expect(() => controller.play()).toThrow(VoiceCompanionError);

    // Completing handoff resumes with a 2s rewind for context continuity.
    const resumed = controller.completeHandoff({
      resume: true,
      rewindMs: 2_000,
    });
    expect(resumed.kind).toBe("playing");
    expect(resumed.positionMs).toBe(Math.max(0, positionBeforeBargeIn - 2_000));

    // Seeking to end reaches completed.
    const ended = controller.seekToMs(manifest.totalDurationMs + 500);
    expect(ended.kind).toBe("completed");

    unsubscribe();
    expect(seenKinds).toContain("handed_off");
    expect(seenKinds).toContain("completed");
  });
});
