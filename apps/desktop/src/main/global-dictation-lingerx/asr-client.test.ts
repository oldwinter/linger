import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it, vi } from "vitest";

import type { Logger } from "../log.js";
import { tempDirectory } from "../test-support.js";
import {
  DefaultGlobalDictationAsrClient,
  GlobalDictationAsrError,
  discoverLocalAsrSidecarFromDirs,
  normalizeLoopbackTranscriptionsUrl,
  resolveLocalAsrProviderLabel,
  sanitizeCustomVocabulary,
  sanitizeSpokenLanguages,
} from "./asr-client.js";

describe("Global Dictation ASR client (local-first + honest cloud + zero vocab/text logs)", () => {
  it("discovers loopback local ASR sidecars and rejects non-loopback or symlink descriptors", () => {
    const dir = tempDirectory();
    const stateDir = path.join(dir, "local-models");
    mkdirSync(path.join(stateDir, "speech"), { recursive: true });
    writeFileSync(path.join(stateDir, "speech", "api-key"), "sidecar-secret\n");
    writeFileSync(
      path.join(stateDir, "runtime-index.json"),
      JSON.stringify({
        speech: {
          running: true,
          base_url: "http://127.0.0.1:18771",
          model_id: "sensevoice-small",
        },
      }),
    );

    const discovered = discoverLocalAsrSidecarFromDirs([stateDir]);
    expect(discovered).toEqual({
      endpointUrl: "http://127.0.0.1:18771/v1/audio/transcriptions",
      apiKey: "sidecar-secret",
      modelId: "sensevoice-small",
    });

    // Reject non-loopback remote hosts.
    expect(
      normalizeLoopbackTranscriptionsUrl("https://evil.example.com/v1"),
    ).toBeNull();

    // Refuse symlinked descriptor files.
    const symlinkDir = path.join(dir, "symlink-state");
    mkdirSync(symlinkDir, { recursive: true });
    symlinkSync(
      path.join(stateDir, "runtime-index.json"),
      path.join(symlinkDir, "runtime-index.json"),
    );
    expect(discoverLocalAsrSidecarFromDirs([symlinkDir])).toBeNull();
  });

  it("recognizes local ASR model families and sanitizes PR #2756 vocabulary & spoken languages", () => {
    expect(resolveLocalAsrProviderLabel("sensevoice-small")).toBe(
      "Local ASR (SenseVoice)",
    );
    expect(resolveLocalAsrProviderLabel("lx-qwen3-asr-1.7b-8bit")).toBe(
      "Local ASR (Qwen3-ASR)",
    );
    expect(resolveLocalAsrProviderLabel("lx-funasr-nano-int8")).toBe(
      "Local ASR (FunASR)",
    );

    expect(
      sanitizeCustomVocabulary([
        "  oMLX ",
        "omlx",
        "LingerX",
        "bad\u0000term",
        "bidi\u202eterm",
        "",
      ]),
    ).toEqual(["oMLX", "LingerX"]);

    expect(
      sanitizeSpokenLanguages(["zh", "en", "auto", "INVALID", "en"], "ja"),
    ).toEqual(["zh", "en"]);
    expect(sanitizeSpokenLanguages([], "zh-CN")).toEqual(["zh-CN"]);
    expect(sanitizeSpokenLanguages([], "auto")).toEqual([]);
  });

  it("routes local-first with custom_vocabulary & spoken_languages and NEVER logs raw vocab or transcript", async () => {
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

    const vocabSentinel = "SECRET_VOCAB_TERM_9911";
    const transcriptSentinel = "PRIVATE_DICTATED_PHRASE_4422";
    let receivedForm: FormData | undefined;
    let receivedUrl = "";

    const fetchImpl = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        receivedUrl =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        receivedForm = init?.body as FormData;
        return Response.json({ text: transcriptSentinel, language: "en" });
      },
    ) as unknown as typeof fetch;

    const client = new DefaultGlobalDictationAsrClient({
      getServerUrl: () => "http://127.0.0.1:3000",
      getTenantId: () => "tenant_1",
      getSessionCookie: async () => "teamhub_session=abc",
      isAirgapEnabled: () => false,
      discoverLocalSidecar: () => ({
        endpointUrl: "http://127.0.0.1:18771/v1/audio/transcriptions",
        apiKey: "local-key",
        modelId: "whisper-large-v3-turbo",
      }),
      resolveVoiceProfile: async () => ({
        speechProvider: "auto",
        localModelId: "whisper-large-v3-turbo",
        spokenLanguages: ["zh", "en"],
        customVocabulary: [vocabSentinel, "LingerX"],
      }),
      fetchImpl,
      log,
    });

    const route = await client.resolveRoute();
    expect(route.transcriptionDestination).toBe("local");
    expect(route.providerLabel).toBe("Local ASR (Whisper)");

    const result = await client.transcribe({
      wav: Buffer.from("RIFF0000WAVE"),
      partial: false,
      signal: new AbortController().signal,
    });

    expect(receivedUrl).toBe("http://127.0.0.1:18771/v1/audio/transcriptions");
    expect(receivedForm?.get("language")).toBe("zh");
    expect(receivedForm?.get("language_hints")).toBe(
      JSON.stringify(["zh", "en"]),
    );
    const promptField = receivedForm?.get("prompt");
    expect(typeof promptField === "string" ? promptField : "").toContain(
      vocabSentinel,
    );
    expect(result).toEqual({
      text: transcriptSentinel,
      language: "en",
      transcriptionDestination: "local",
      providerLabel: "Local ASR (Whisper)",
      providerEngine: "Whisper",
    });

    const serializedLogs = JSON.stringify(logs);
    expect(serializedLogs).not.toContain(vocabSentinel);
    expect(serializedLogs).not.toContain(transcriptSentinel);
    expect(serializedLogs).toContain('"vocabulary_count":2');
    expect(serializedLogs).toContain('"spoken_languages_count":2');
  });

  it("emits honest cloud attribution without touching meeting routes and blocks cloud in Air-Gap Mode", async () => {
    const calledUrls: string[] = [];
    let receivedBody: Record<string, unknown> | undefined;
    const fetchMock = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        calledUrls.push(url);
        if (typeof init?.body === "string") {
          receivedBody = JSON.parse(init.body) as Record<string, unknown>;
        }
        return Response.json({ transcript: "hello from cloud" });
      },
    );
    const fetchImpl = fetchMock as unknown as typeof fetch;

    let airgap = false;
    const client = new DefaultGlobalDictationAsrClient({
      getServerUrl: () => "http://127.0.0.1:3000",
      getTenantId: () => "tenant_1",
      getSessionCookie: async () => "teamhub_session=abc",
      isAirgapEnabled: () => airgap,
      discoverLocalSidecar: () => null,
      resolveVoiceProfile: async () => ({
        speechProvider: "soniox",
        spokenLanguages: ["en", "zh"],
        customVocabulary: ["LingerX", "oMLX"],
      }),
      fetchImpl,
    });

    const route = await client.resolveRoute();
    expect(route.transcriptionDestination).toBe("cloud");
    expect(route.providerLabel).toBe("Cloud Transcription (Soniox)");

    const res = await client.transcribe({
      wav: Buffer.from("RIFF0000WAVE"),
      partial: false,
      signal: new AbortController().signal,
    });
    expect(res.transcriptionDestination).toBe("cloud");
    expect(res.providerLabel).toBe("Cloud Transcription (Soniox)");
    expect(res.text).toBe("hello from cloud");
    expect(calledUrls).toEqual([
      "http://127.0.0.1:3000/v1/voice-companion/audio/transcribe",
    ]);
    // Never creates or touches meeting capture routes.
    expect(calledUrls.some((u) => u.includes("/meetings"))).toBe(false);
    expect(receivedBody?.custom_vocabulary).toEqual(["LingerX", "oMLX"]);
    expect(receivedBody?.spoken_languages).toEqual(["en", "zh"]);

    // Air-Gap Mode fails closed with zero cloud network calls.
    airgap = true;
    fetchMock.mockClear();
    await expect(
      client.transcribe({
        wav: Buffer.from("RIFF0000WAVE"),
        partial: false,
        signal: new AbortController().signal,
      }),
    ).rejects.toMatchObject({
      name: "GlobalDictationAsrError",
      code: "airgap_cloud_blocked",
    } satisfies Partial<GlobalDictationAsrError>);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("fetches /voice-settings at most once per transcribe() call (no duplicate route profile fetch)", async () => {
    const requestedUrls: string[] = [];
    const getSessionCookie = vi.fn(async () => "teamhub_session=xyz");
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      requestedUrls.push(url);
      if (url.endsWith("/voice-settings")) {
        return Response.json({
          speech_provider: "auto",
          local_model_id: "whisper-large-v3-turbo",
          spoken_languages: ["en"],
          custom_vocabulary: ["LingerX"],
        });
      }
      return Response.json({ text: "single fetch transcript", language: "en" });
    });

    const fetchImpl = fetchMock as unknown as typeof fetch;

    const localClient = new DefaultGlobalDictationAsrClient({
      getServerUrl: () => "http://127.0.0.1:3000",
      getTenantId: () => "tenant_1",
      getSessionCookie,
      isAirgapEnabled: () => false,
      discoverLocalSidecar: () => ({
        endpointUrl: "http://127.0.0.1:18771/v1/audio/transcriptions",
        modelId: "whisper-large-v3-turbo",
      }),
      fetchImpl,
    });

    const localResult = await localClient.transcribe({
      wav: Buffer.from("RIFF0000WAVE"),
      partial: false,
      signal: new AbortController().signal,
    });

    expect(localResult.text).toBe("single fetch transcript");
    expect(
      requestedUrls.filter((u) => u.endsWith("/voice-settings")),
    ).toHaveLength(1);
    expect(requestedUrls).toEqual([
      "http://127.0.0.1:3000/v0/tenants/tenant_1/voice-settings",
      "http://127.0.0.1:18771/v1/audio/transcriptions",
    ]);
    expect(getSessionCookie).toHaveBeenCalledTimes(1);

    // Custom resolveVoiceProfile resolver is also called exactly once per transcribe().
    const resolveVoiceProfile = vi.fn(async () => ({
      speechProvider: "soniox",
      spokenLanguages: ["en"],
      customVocabulary: [],
    }));
    const cloudClient = new DefaultGlobalDictationAsrClient({
      getServerUrl: () => "http://127.0.0.1:3000",
      getTenantId: () => "tenant_1",
      getSessionCookie,
      isAirgapEnabled: () => false,
      discoverLocalSidecar: () => null,
      resolveVoiceProfile,
      fetchImpl,
    });

    const cloudResult = await cloudClient.transcribe({
      wav: Buffer.from("RIFF0000WAVE"),
      partial: true,
      signal: new AbortController().signal,
    });
    expect(cloudResult.text).toBe("single fetch transcript");
    expect(resolveVoiceProfile).toHaveBeenCalledTimes(1);

    // Same-client settings refresh: a second transcribe() reflects updated server /voice-settings
    // while still fetching /voice-settings at most once per call.
    const refreshUrls: string[] = [];
    let currentProvider = "auto";
    const refreshFetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      refreshUrls.push(url);
      if (url.endsWith("/voice-settings")) {
        return Response.json({
          speech_provider: currentProvider,
          local_model_id: "whisper-large-v3-turbo",
          spoken_languages: ["en"],
          custom_vocabulary: [],
        });
      }
      return Response.json({
        text: currentProvider === "auto" ? "local turn" : "cloud turn",
        transcript: currentProvider === "auto" ? "local turn" : "cloud turn",
      });
    });

    const sharedClient = new DefaultGlobalDictationAsrClient({
      getServerUrl: () => "http://127.0.0.1:3000",
      getTenantId: () => "tenant_1",
      getSessionCookie,
      isAirgapEnabled: () => false,
      discoverLocalSidecar: () => ({
        endpointUrl: "http://127.0.0.1:18771/v1/audio/transcriptions",
        modelId: "whisper-large-v3-turbo",
      }),
      fetchImpl: refreshFetchMock,
    });

    const firstTurn = await sharedClient.transcribe({
      wav: Buffer.from("RIFF0000WAVE"),
      partial: false,
      signal: new AbortController().signal,
    });
    expect(firstTurn.transcriptionDestination).toBe("local");
    expect(firstTurn.text).toBe("local turn");
    expect(
      refreshUrls.filter((u) => u.endsWith("/voice-settings")),
    ).toHaveLength(1);

    // Server setting flips to explicit cloud ("soniox") before next transcribe().
    currentProvider = "soniox";
    const secondTurn = await sharedClient.transcribe({
      wav: Buffer.from("RIFF0000WAVE"),
      partial: false,
      signal: new AbortController().signal,
    });
    expect(secondTurn.transcriptionDestination).toBe("cloud");
    expect(secondTurn.providerLabel).toBe("Cloud Transcription (Soniox)");
    expect(secondTurn.text).toBe("cloud turn");
    expect(
      refreshUrls.filter((u) => u.endsWith("/voice-settings")),
    ).toHaveLength(2);
    expect(refreshUrls).toEqual([
      "http://127.0.0.1:3000/v0/tenants/tenant_1/voice-settings",
      "http://127.0.0.1:18771/v1/audio/transcriptions",
      "http://127.0.0.1:3000/v0/tenants/tenant_1/voice-settings",
      "http://127.0.0.1:3000/v1/voice-companion/audio/transcribe",
    ]);
  });
});
