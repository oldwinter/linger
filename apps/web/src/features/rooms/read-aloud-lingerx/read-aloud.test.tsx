import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { clearToasts, getToastsSnapshot } from "@/components/ui/toast-store";
import { clearLocalAuthenticatedState } from "@/features/auth/local-authenticated-state";
import {
  TeamHubRuntimeProvider,
  type TeamHubRuntime,
} from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubActorRef,
  TeamHubLocalComputerPage,
  TeamHubLocalTtsSynthesizeResponse,
  TeamHubLocalTtsView,
  TeamHubMessage,
  TeamHubVoiceSettings,
} from "@/features/teamhub/teamhub-types";
import { setLanguage } from "@/i18n/language";
import zhCnReadAloudShard from "@/i18n/locales/lingerx/read-aloud.zh-CN.json";

import { MessageRow } from "../chat/message-row";
import { readAloudMessages } from "./read-aloud.messages";
import {
  clearReadAloudRate,
  DEFAULT_READ_ALOUD_RATE,
  formatReadAloudRate,
  hasReadAloudRate,
  nextReadAloudRate,
  READ_ALOUD_RATE_STORAGE_KEY,
  readReadAloudRate,
  writeReadAloudRate,
} from "./read-aloud-preference";
import {
  beginReadAloudSession,
  getReadAloudSnapshot,
  pauseReadAloud,
  resetReadAloudStoreForTest,
  resumeReadAloud,
  setReadAloudInlineBarVisible,
  setReadAloudRate,
  stopReadAloud,
  stopReadAloudIfMessage,
  stopReadAloudIfRoom,
} from "./read-aloud-store";
import {
  runReadAloudSession,
  safeCancelSystemSpeech,
} from "./read-aloud-controller";
import { ReadAloudBar } from "./read-aloud-bar";
import {
  canReadAloudMessage,
  MessageReadAloudSlot,
  ReadAloudRoomDock,
} from "./read-aloud-slot";
import {
  cleanMarkdownForReadAloud,
  detectPrimarySpeechLanguage,
  MAX_SYSTEM_SPEECH_CHUNK_CHARS,
  splitSystemSpeechChunks,
} from "./speech-text-cleaner";

const ZH_CODE_OMITTED =
  "\u6b64\u5904\u5305\u542b\u4e00\u6bb5\u4ee3\u7801\uff0c\u5df2\u7565\u8fc7\u3002";
const ZH_LONG_TABLE_OMITTED =
  "\u6b64\u5904\u8868\u683c\u8f83\u957f\uff0c\u5df2\u7565\u8fc7\u8be6\u7ec6\u5185\u5bb9\u3002";
const ZH_SAMPLE_TITLE = "\u53d1\u5e03\u68c0\u67e5\u6458\u8981";
const ZH_SAMPLE_BODY =
  "\u6838\u5fc3\u94fe\u8def\u5df2\u901a\u8fc7\u672c\u5730\u9a8c\u8bc1\uff0c\u8be6\u60c5\u89c1";
const ZH_LINK_LABEL = "\u53d1\u5e03\u8bf4\u660e";

const TINY_WAV_BASE64 = btoa("RIFF0000WAVEfmt ");

function makeSynthesizeResponse(
  overrides: Partial<TeamHubLocalTtsSynthesizeResponse> = {},
): TeamHubLocalTtsSynthesizeResponse {
  return {
    audio_wav_base64: TINY_WAV_BASE64,
    content_type: "audio/wav",
    duration_seconds: 1.2,
    effective_device: "metal",
    model: "kokoro-v1.1-zh",
    requested_device: "gpu",
    sample_rate: 24_000,
    voice: "zf_001",
    ...overrides,
  };
}

const agentAuthor: TeamHubActorRef = {
  display_name: "Nova",
  id: "actor-nova",
  kind: "agent",
  tenant_id: "tenant-a",
};

const humanAuthor: TeamHubActorRef = {
  display_name: "Alice",
  id: "actor-alice",
  kind: "human",
  tenant_id: "tenant-a",
};

function makeMessage(overrides: Partial<TeamHubMessage> = {}): TeamHubMessage {
  return {
    attachments: [],
    author: agentAuthor,
    created_at: "2026-12-22T09:00:00Z",
    id: "msg-1",
    message_kind: "conversation",
    raw_message: "Hello from Nova. Everything looks ready.",
    room_id: "room-a",
    segments: [
      { content: "Hello from Nova. Everything looks ready.", type: "text" },
    ],
    tenant_id: "tenant-a",
    ...overrides,
  };
}

interface FakeAudioInstance {
  onended: (() => void) | null;
  onerror: (() => void) | null;
  pause: ReturnType<typeof vi.fn>;
  play: ReturnType<typeof vi.fn>;
  playbackRate: number;
  src: string;
  volume: number;
}

function installFakeAudio() {
  const instances: FakeAudioInstance[] = [];
  const createdUrls: string[] = [];
  const revokedUrls: string[] = [];
  let urlSeq = 0;

  const createObjectURL = vi
    .spyOn(URL, "createObjectURL")
    .mockImplementation(() => {
      const next = `blob:read-aloud-${++urlSeq}`;
      createdUrls.push(next);
      return next;
    });
  const revokeObjectURL = vi
    .spyOn(URL, "revokeObjectURL")
    .mockImplementation((url: string) => {
      revokedUrls.push(url);
    });

  class MockAudio {
    onended: (() => void) | null = null;
    onerror: (() => void) | null = null;
    playbackRate = 1;
    src: string;
    volume = 1;
    pause = vi.fn();
    play = vi.fn(() => Promise.resolve());

    constructor(src: string) {
      this.src = src;
      instances.push(this);
    }
  }

  vi.stubGlobal("Audio", MockAudio);
  return {
    createObjectURL,
    createdUrls,
    instances,
    revokeObjectURL,
    revokedUrls,
  };
}

interface FakeUtteranceInstance {
  lang: string;
  onend: (() => void) | null;
  onerror: ((event: { error?: string }) => void) | null;
  rate: number;
  text: string;
  voice: SpeechSynthesisVoice | null;
  volume: number;
}

function installFakeSpeechSynthesis(voices: SpeechSynthesisVoice[] = []) {
  const spoken: FakeUtteranceInstance[] = [];
  const cancel = vi.fn();
  const speak = vi.fn((utterance: FakeUtteranceInstance) => {
    spoken.push(utterance);
  });

  const synth = {
    addEventListener: vi.fn(),
    cancel,
    getVoices: vi.fn(() => voices),
    pause: vi.fn(),
    paused: false,
    pending: false,
    removeEventListener: vi.fn(),
    resume: vi.fn(),
    speak,
    speaking: false,
  };

  class MockUtterance {
    lang = "";
    onend: (() => void) | null = null;
    onerror: ((event: { error?: string }) => void) | null = null;
    rate = 1;
    text: string;
    voice: SpeechSynthesisVoice | null = null;
    volume = 1;
    constructor(text: string) {
      this.text = text;
    }
  }

  Object.defineProperty(window, "speechSynthesis", {
    configurable: true,
    value: synth,
    writable: true,
  });
  vi.stubGlobal("SpeechSynthesisUtterance", MockUtterance);

  return { cancel, speak, spoken, synth };
}

function makeFakeVoice(
  overrides: Partial<SpeechSynthesisVoice> & {
    readonly lang: string;
    readonly name: string;
  },
): SpeechSynthesisVoice {
  return {
    default: false,
    localService: true,
    voiceURI: overrides.name,
    ...overrides,
  };
}

function makeMockClient(options: {
  readonly computers?: TeamHubLocalComputerPage["items"];
  readonly onSynthesize?: (
    body: { input: string; model_id?: string; speed?: number; voice?: string },
    signal?: AbortSignal,
  ) => Promise<TeamHubLocalTtsSynthesizeResponse>;
  readonly ttsView?: TeamHubLocalTtsView;
  readonly voiceSettings?: Partial<TeamHubVoiceSettings>;
}) {
  const settings: TeamHubVoiceSettings = {
    keep_loaded_seconds: 900,
    language: "auto",
    local_computer_id: "comp-1",
    silence_timeout_seconds: 0,
    speech_provider: "local",
    tts_auto_read_reply: false,
    tts_coexist_policy: "yield_to_llm",
    tts_engine: "local",
    tts_model_id: "kokoro-v1.1-zh",
    tts_show_read_button: true,
    tts_speed: 1,
    tts_voice: "zf_001",
    tts_volume: 100,
    use_gpu: true,
    ...options.voiceSettings,
  };

  const computers: TeamHubLocalComputerPage["items"] = options.computers ?? [
    {
      active_operations: 0,
      computer_id: "comp-1",
      display_name: "Demo Mac",
      platform: "darwin",
      runtimes: [],
      status: "online",
      upgrade_required: false,
      workspace_grants: [],
    },
  ];

  const ttsView: TeamHubLocalTtsView = options.ttsView ?? {
    available: true,
    computer: {
      computer_id: "comp-1",
      display_name: "Demo Mac",
      status: "online",
    },
    models: [
      {
        active: true,
        default_voice: "zf_001",
        disk_size_bytes: 120_000_000,
        gpu_supported: true,
        id: "kokoro-v1.1-zh",
        name: "Kokoro v1.1",
        sample_rate: 24_000,
        state: "loaded",
        voices: [
          { id: "zf_001", language: "zh-CN", name: "Xiaoxiao" },
          { id: "af_heart", language: "en-US", name: "Heart" },
        ],
      } as TeamHubLocalTtsView["models"][number],
    ],
    viewer_is_owner: true,
  };

  const apiGet = vi.fn(async (path: string) => {
    if (path === "/v0/tenants/{tenantId}/voice-settings") {
      return { data: settings, response: new Response(null, { status: 200 }) };
    }
    if (
      path === "/v0/tenants/{tenantId}/local-computers/{computerId}/local-tts"
    ) {
      return { data: ttsView, response: new Response(null, { status: 200 }) };
    }
    return { data: {}, response: new Response(null, { status: 200 }) };
  });

  const apiPost = vi.fn(
    async (
      path: string,
      init?: {
        body?: {
          input: string;
          model_id?: string;
          speed?: number;
          voice?: string;
        };
        signal?: AbortSignal;
      },
    ) => {
      if (
        path ===
        "/v0/tenants/{tenantId}/local-computers/{computerId}/local-tts/synthesize"
      ) {
        if (options.onSynthesize) {
          const data = await options.onSynthesize(init!.body!, init?.signal);
          return { data, response: new Response(null, { status: 200 }) };
        }
        return {
          data: makeSynthesizeResponse(),
          response: new Response(null, { status: 200 }),
        };
      }
      return { data: {}, response: new Response(null, { status: 200 }) };
    },
  );

  const listTenantLocalComputers = vi.fn(async () => ({
    items: computers,
    page: { has_more: false },
  }));

  const client = {
    api: { GET: apiGet, POST: apiPost },
    listTenantLocalComputers,
  } as unknown as TeamHubRuntime["client"];

  return { apiGet, apiPost, client, listTenantLocalComputers };
}

beforeEach(() => {
  localStorage.clear();
  clearToasts();
  clearReadAloudRate();
  resetReadAloudStoreForTest();
});

afterEach(() => {
  stopReadAloud();
  clearReadAloudRate();
  clearToasts();
  void setLanguage("en");
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("speech-text-cleaner", () => {
  it("strips headings, emphasis, inline code backticks, quotes, lists, images, and link URLs", () => {
    const markdown = [
      "# Release Summary",
      "",
      "> **Important**: verify *snake_case_name* and `local_runner_id`.",
      "- Read [the release notes](https://example.com/release?token=abc).",
      "- Skip raw links https://example.com/very/long/path?x=1&y=2.",
      "![Architecture diagram](https://cdn.example.com/arch.png)",
      "![](https://cdn.example.com/blank.png)",
      "![screenshot.png](https://cdn.example.com/screenshot.png)",
    ].join("\n");

    const cleaned = cleanMarkdownForReadAloud(markdown);
    expect(cleaned.language).toBe("en");
    expect(cleaned.hasCodeBlock).toBe(false);
    expect(cleaned.text).toContain("Release Summary.");
    expect(cleaned.text).toContain(
      "Important: verify snake_case_name and local_runner_id.",
    );
    expect(cleaned.text).toContain("Read the release notes.");
    expect(cleaned.text).toContain("Architecture diagram");
    expect(cleaned.text).not.toContain("https://");
    expect(cleaned.text).not.toContain("**");
    expect(cleaned.text).not.toContain("`");
    expect(cleaned.text).not.toContain("#");
    expect(cleaned.text).not.toContain(">");
    expect(cleaned.text).not.toContain("screenshot.png");
  });

  it("replaces fenced code blocks with localized transitions and collapses back-to-back fences", () => {
    const zhMarkdown = [
      `## ${ZH_SAMPLE_TITLE}`,
      "",
      `${ZH_SAMPLE_BODY}[${ZH_LINK_LABEL}](https://example.com/docs)\u3002`,
      "```ts",
      "const secret = 42;",
      "```",
      "~~~bash",
      "echo hi",
      "~~~",
    ].join("\n");

    const zhCleaned = cleanMarkdownForReadAloud(zhMarkdown);
    expect(zhCleaned.language).toBe("zh");
    expect(zhCleaned.hasCodeBlock).toBe(true);
    expect(zhCleaned.text).toContain(ZH_SAMPLE_TITLE);
    expect(zhCleaned.text).toContain(ZH_LINK_LABEL);
    expect(zhCleaned.text).toContain(ZH_CODE_OMITTED);
    expect(zhCleaned.text).not.toContain("const secret");
    expect(zhCleaned.text).not.toContain("echo hi");
    // Adjacent code blocks emit one natural transition rather than repeating.
    expect(zhCleaned.text.split(ZH_CODE_OMITTED)).toHaveLength(2);

    const enMarkdown = [
      "Here is the patch:",
      "```ts",
      "export const ready = true;",
      "```",
      "Done.",
    ].join("\n");
    const enCleaned = cleanMarkdownForReadAloud(enMarkdown);
    expect(enCleaned.language).toBe("en");
    expect(enCleaned.text).toBe("Here is the patch: Code block omitted. Done.");
  });

  it("reads short tables cleanly and summarizes long tables to header columns plus omission notice", () => {
    const shortTable = [
      "| Mode | Speed |",
      "| --- | --- |",
      "| Local | Fast |",
      "| Offline | Ready |",
    ].join("\n");
    const shortCleaned = cleanMarkdownForReadAloud(shortTable);
    expect(shortCleaned.hasLongTable).toBe(false);
    expect(shortCleaned.text).toContain("Mode, Speed.");
    expect(shortCleaned.text).toContain("Local, Fast.");
    expect(shortCleaned.text).toContain("Offline, Ready.");

    const longEnTable = [
      "| Component | Status | Latency |",
      "| --- | --- | --- |",
      "| A | OK | 10ms |",
      "| B | OK | 12ms |",
      "| C | OK | 14ms |",
      "| D | OK | 16ms |",
    ].join("\n");
    const longEnCleaned = cleanMarkdownForReadAloud(longEnTable);
    expect(longEnCleaned.hasLongTable).toBe(true);
    expect(longEnCleaned.text).toContain(
      "Table columns: Component, Status, Latency.",
    );
    expect(longEnCleaned.text).toContain("Long table omitted.");
    expect(longEnCleaned.text).not.toContain("16ms");

    const longZhTable = [
      `| ${ZH_SAMPLE_TITLE} | \u72b6\u6001 |`,
      "| --- | --- |",
      "| \u4e00 | \u6b63\u5e38 |",
      "| \u4e8c | \u6b63\u5e38 |",
      "| \u4e09 | \u6b63\u5e38 |",
      "| \u56db | \u6b63\u5e38 |",
    ].join("\n");
    const longZhCleaned = cleanMarkdownForReadAloud(longZhTable);
    expect(longZhCleaned.hasLongTable).toBe(true);
    expect(longZhCleaned.language).toBe("zh");
    expect(longZhCleaned.text).toContain(ZH_LONG_TABLE_OMITTED);
    expect(longZhCleaned.text).not.toContain("\u56db");
  });

  it("safely handles pure code-block, empty, null, and mixed-language replies", () => {
    expect(cleanMarkdownForReadAloud("").text).toBe("");
    expect(cleanMarkdownForReadAloud("   \n\t  ").text).toBe("");
    expect(cleanMarkdownForReadAloud(null).text).toBe("");
    expect(
      cleanMarkdownForReadAloud("![](https://example.com/a.png)").text,
    ).toBe("");

    const codeOnlyZh = cleanMarkdownForReadAloud("```py\nprint(1)\n```", {
      fallbackLanguage: "zh",
    });
    expect(codeOnlyZh.onlyOmittedContent).toBe(true);
    expect(codeOnlyZh.text).toBe(ZH_CODE_OMITTED);

    const codeOnlyEn = cleanMarkdownForReadAloud("```py\nprint(1)\n```", {
      fallbackLanguage: "en",
    });
    expect(codeOnlyEn.onlyOmittedContent).toBe(true);
    expect(codeOnlyEn.text).toBe("Code block omitted.");

    // Mixed Chinese prose with English identifiers stays Chinese.
    expect(
      detectPrimarySpeechLanguage(
        `\u8bf7\u68c0\u67e5 React \u548c TypeScript \u7684 build \u72b6\u6001`,
      ),
    ).toBe("zh");
    expect(
      detectPrimarySpeechLanguage("Check the TypeScript build status today."),
    ).toBe("en");
  });

  it("splits long text into <=200-char system speech chunks on punctuation boundaries", () => {
    const longZh = Array.from(
      { length: 18 },
      (_, idx) =>
        `\u7b2c${idx + 1}\u53e5\u6d4b\u8bd5\u6587\u672c\u7528\u4e8e\u9a8c\u8bc1\u7cfb\u7edf\u6717\u8bfb\u5206\u7247\u961f\u5217\u3002`,
    ).join("");
    const zhChunks = splitSystemSpeechChunks(longZh);
    expect(zhChunks.length).toBeGreaterThan(1);
    for (const chunk of zhChunks) {
      expect(chunk.length).toBeLessThanOrEqual(MAX_SYSTEM_SPEECH_CHUNK_CHARS);
    }

    const giantToken = "a".repeat(450);
    const tokenChunks = splitSystemSpeechChunks(giantToken);
    expect(tokenChunks.length).toBe(3);
    expect(tokenChunks.join("")).toBe(giantToken);
    for (const chunk of tokenChunks) {
      expect(chunk.length).toBeLessThanOrEqual(MAX_SYSTEM_SPEECH_CHUNK_CHARS);
    }
  });
});

describe("read-aloud-preference", () => {
  it("persists speed choices, removes default key, and clears cleanly on logout", () => {
    expect(readReadAloudRate()).toBe(DEFAULT_READ_ALOUD_RATE);
    expect(hasReadAloudRate()).toBe(false);
    expect(formatReadAloudRate(1)).toBe("1.0\u00d7");
    expect(formatReadAloudRate(1.25)).toBe("1.25\u00d7");
    expect(formatReadAloudRate(1.5)).toBe("1.5\u00d7");
    expect(formatReadAloudRate(2)).toBe("2.0\u00d7");

    expect(nextReadAloudRate(1)).toBe(1.25);
    expect(nextReadAloudRate(1.25)).toBe(1.5);
    expect(nextReadAloudRate(1.5)).toBe(2);
    expect(nextReadAloudRate(2)).toBe(1);

    writeReadAloudRate(1.5);
    expect(hasReadAloudRate()).toBe(true);
    expect(readReadAloudRate()).toBe(1.5);
    expect(localStorage.getItem(READ_ALOUD_RATE_STORAGE_KEY)).toBe("1.5");

    // Resetting to default removes the storage key cleanly.
    writeReadAloudRate(1);
    expect(hasReadAloudRate()).toBe(false);
    expect(localStorage.getItem(READ_ALOUD_RATE_STORAGE_KEY)).toBeNull();

    // Corrupt values fall back safely to 1.0x.
    localStorage.setItem(READ_ALOUD_RATE_STORAGE_KEY, "9.9");
    expect(readReadAloudRate()).toBe(1);

    // Logout scrubber clears both stored speed and active playback.
    writeReadAloudRate(2);
    beginReadAloudSession({
      messageId: "msg-logout",
      previewText: "Hello",
      roomId: "room-a",
      tenantId: "tenant-a",
    });
    clearLocalAuthenticatedState(new QueryClient());
    expect(hasReadAloudRate()).toBe(false);
    expect(getReadAloudSnapshot().status).toBe("idle");
  });
});

describe("read-aloud-controller: local-first routing, mutual exclusion, sessionToken races, and cleanup", () => {
  it("prefers local TTS when ready, prefetches chunks, supports pause/resume/speed, and revokes blob URLs", async () => {
    const audioEnv = installFakeAudio();
    const synthCalls: Array<{ input: string; model_id?: string }> = [];
    const { client } = makeMockClient({
      onSynthesize: async (body) => {
        synthCalls.push({ input: body.input, model_id: body.model_id });
        return makeSynthesizeResponse();
      },
    });

    const queryClient = new QueryClient();
    const token = beginReadAloudSession({
      messageId: "msg-local-1",
      previewText: "First sentence.",
      roomId: "room-a",
      tenantId: "tenant-a",
    });
    const runPromise = runReadAloudSession(token, {
      client,
      messageId: "msg-local-1",
      queryClient,
      rawText: "First sentence ready for local voice playback.",
      roomId: "room-a",
      tenantId: "tenant-a",
    });

    await waitFor(() => expect(audioEnv.instances).toHaveLength(1));
    expect(synthCalls).toHaveLength(1);
    expect(synthCalls[0]?.model_id).toBe("kokoro-v1.1-zh");
    expect(getReadAloudSnapshot()).toMatchObject({
      engine: "local",
      fallbackFromLocal: false,
      messageId: "msg-local-1",
      status: "playing",
    });

    // Pause / resume and instant speed update on active HTMLAudioElement.
    pauseReadAloud();
    expect(audioEnv.instances[0]!.pause).toHaveBeenCalledTimes(1);
    expect(getReadAloudSnapshot().status).toBe("paused");

    setReadAloudRate(1.5);
    expect(audioEnv.instances[0]!.playbackRate).toBe(1.5);

    resumeReadAloud();
    expect(audioEnv.instances[0]!.play).toHaveBeenCalledTimes(2);
    expect(getReadAloudSnapshot().status).toBe("playing");

    // Finish playback cleanly and verify blob URL revocation.
    audioEnv.instances[0]!.onended?.();
    await runPromise;

    expect(getReadAloudSnapshot().status).toBe("idle");
    expect(audioEnv.revokedUrls).toEqual(audioEnv.createdUrls);
  });

  it("prevents dual-track overlap via monotonic sessionToken and aborts stale local synthesis", async () => {
    const audioEnv = installFakeAudio();
    let resolveFirst!: (value: TeamHubLocalTtsSynthesizeResponse) => void;
    let firstSignal: AbortSignal | undefined;

    const { client } = makeMockClient({
      onSynthesize: (body, signal) => {
        if (body.input.includes("Message A")) {
          firstSignal = signal;
          return new Promise<TeamHubLocalTtsSynthesizeResponse>((resolve) => {
            resolveFirst = resolve;
          });
        }
        return Promise.resolve(makeSynthesizeResponse());
      },
    });

    const queryClient = new QueryClient();
    const tokenA = beginReadAloudSession({
      messageId: "msg-A",
      previewText: "Message A",
      roomId: "room-a",
      tenantId: "tenant-a",
    });
    const runA = runReadAloudSession(tokenA, {
      client,
      messageId: "msg-A",
      queryClient,
      rawText: "Message A slowly synthesizing.",
      roomId: "room-a",
      tenantId: "tenant-a",
    });

    await waitFor(() => expect(firstSignal).toBeDefined());

    // Immediately switch to Message B before Message A synthesis returns.
    const tokenB = beginReadAloudSession({
      messageId: "msg-B",
      previewText: "Message B",
      roomId: "room-a",
      tenantId: "tenant-a",
    });
    expect(tokenB).toBeGreaterThan(tokenA);
    expect(firstSignal?.aborted).toBe(true);

    const runB = runReadAloudSession(tokenB, {
      client,
      messageId: "msg-B",
      queryClient,
      rawText: "Message B ready now.",
      roomId: "room-a",
      tenantId: "tenant-a",
    });

    // Late-arriving Message A synthesis resolves after Message B already started.
    resolveFirst(makeSynthesizeResponse());
    await runA;

    await waitFor(() => expect(audioEnv.instances).toHaveLength(1));
    expect(getReadAloudSnapshot().messageId).toBe("msg-B");
    expect(getReadAloudSnapshot().status).toBe("playing");

    // Stop Message B and confirm all allocated blob URLs are revoked.
    stopReadAloud();
    await runB;
    expect(getReadAloudSnapshot().status).toBe("idle");
    expect(audioEnv.revokedUrls).toEqual(audioEnv.createdUrls);
  });

  it("degrades seamlessly to system speech with language-matched voice, <=200-char chunk queue, and idempotent cancel", async () => {
    const zhVoice = makeFakeVoice({
      lang: "zh-CN",
      name: "Tingting",
      voiceURI: "com.apple.voice.enhanced.zh-CN.Tingting",
    });
    const enVoice = makeFakeVoice({
      lang: "en-US",
      name: "Samantha",
      voiceURI: "com.apple.voice.enhanced.en-US.Samantha",
    });
    const speech = installFakeSpeechSynthesis([enVoice, zhVoice]);

    // No online local computer -> automatic system speech fallback.
    const { client } = makeMockClient({ computers: [] });
    const queryClient = new QueryClient();

    const longZhReply = Array.from(
      { length: 16 },
      (_, idx) =>
        `\u7b2c${idx + 1}\u6bb5\u5185\u5bb9\u6d4b\u8bd5\u7cfb\u7edf\u79bb\u7ebf\u6717\u8bfb\u6392\u961f\u64ad\u62a5\u3002`,
    ).join("");

    const token = beginReadAloudSession({
      messageId: "msg-sys-zh",
      previewText: longZhReply.slice(0, 40),
      roomId: "room-a",
      tenantId: "tenant-a",
    });
    const runPromise = runReadAloudSession(token, {
      client,
      messageId: "msg-sys-zh",
      queryClient,
      rawText: longZhReply,
      roomId: "room-a",
      tenantId: "tenant-a",
    });

    await waitFor(() => expect(speech.spoken).toHaveLength(1));
    expect(getReadAloudSnapshot()).toMatchObject({
      engine: "system",
      fallbackFromLocal: true,
      messageId: "msg-sys-zh",
      status: "playing",
    });
    expect(speech.spoken[0]!.voice).toBe(zhVoice);
    expect(speech.spoken[0]!.text.length).toBeLessThanOrEqual(
      MAX_SYSTEM_SPEECH_CHUNK_CHARS,
    );

    // Pause, change rate, and resume: re-speaks current short chunk cleanly at new rate.
    pauseReadAloud();
    expect(getReadAloudSnapshot().status).toBe("paused");
    setReadAloudRate(1.25);
    resumeReadAloud();

    await waitFor(() => expect(speech.spoken).toHaveLength(2));
    expect(speech.spoken[1]!.rate).toBe(1.25);
    expect(speech.spoken[1]!.text).toBe(speech.spoken[0]!.text);

    // Advance through remaining chunks.
    speech.spoken[1]!.onend?.();
    await waitFor(() => expect(speech.spoken.length).toBeGreaterThanOrEqual(3));
    for (let safety = 0; safety < 20; safety += 1) {
      const latest = speech.spoken.at(-1);
      if (!latest || getReadAloudSnapshot().status === "idle") break;
      latest.onend?.();
      await Promise.resolve();
    }
    await runPromise;
    expect(getReadAloudSnapshot().status).toBe("idle");

    // Idempotent cancel never throws even if browser cancel raises.
    speech.cancel.mockImplementationOnce(() => {
      throw new Error("already idle");
    });
    expect(() => {
      safeCancelSystemSpeech();
      stopReadAloud();
      stopReadAloud();
    }).not.toThrow();
  });

  it("matches English system voice for English replies and makes zero external network calls offline", async () => {
    const zhVoice = makeFakeVoice({
      lang: "zh-CN",
      localService: true,
      name: "Tingting",
    });
    const enLocalVoice = makeFakeVoice({
      lang: "en-US",
      localService: true,
      name: "Samantha",
    });
    const speech = installFakeSpeechSynthesis([zhVoice, enLocalVoice]);

    const onLineSpy = vi
      .spyOn(navigator, "onLine", "get")
      .mockReturnValue(false);
    const originalLocation = window.location;
    // Simulate remote web origin in airplane mode.
    Object.defineProperty(window, "location", {
      configurable: true,
      value: { ...originalLocation, hostname: "app.lingerx.example" },
    });

    try {
      const { apiGet, client, listTenantLocalComputers } = makeMockClient({});
      const token = beginReadAloudSession({
        messageId: "msg-offline",
        previewText: "Offline check",
        roomId: "room-a",
        tenantId: "tenant-a",
      });
      const runPromise = runReadAloudSession(token, {
        client,
        messageId: "msg-offline",
        queryClient: new QueryClient(),
        rawText: "This reply plays completely offline in airplane mode.",
        roomId: "room-a",
        tenantId: "tenant-a",
      });

      await waitFor(() => expect(speech.spoken).toHaveLength(1));
      expect(apiGet).not.toHaveBeenCalled();
      expect(listTenantLocalComputers).not.toHaveBeenCalled();
      expect(speech.spoken[0]!.voice).toBe(enLocalVoice);

      stopReadAloud();
      await runPromise;
    } finally {
      onLineSpy.mockRestore();
      Object.defineProperty(window, "location", {
        configurable: true,
        value: originalLocation,
      });
    }
  });

  it("shows a gentle toast and never crashes when both local TTS and system speech are unavailable", async () => {
    Object.defineProperty(window, "speechSynthesis", {
      configurable: true,
      value: undefined,
      writable: true,
    });

    const { client } = makeMockClient({ computers: [] });
    const token = beginReadAloudSession({
      messageId: "msg-unavail",
      previewText: "Hello",
      roomId: "room-a",
      tenantId: "tenant-a",
    });

    await expect(
      runReadAloudSession(token, {
        client,
        messageId: "msg-unavail",
        queryClient: new QueryClient(),
        rawText: "Hello world.",
        roomId: "room-a",
        tenantId: "tenant-a",
      }),
    ).resolves.toBeUndefined();

    expect(getReadAloudSnapshot().status).toBe("idle");
    const toasts = getToastsSnapshot();
    expect(toasts).toHaveLength(1);
    expect(toasts[0]?.message).toBe(readAloudMessages.unavailableToast.source);
  });

  it("stops playback and releases resources on room switch, message unmount, and pagehide", async () => {
    const audioEnv = installFakeAudio();
    const { client } = makeMockClient({});
    const queryClient = new QueryClient();

    // 1. Room switch via ReadAloudRoomDock
    const token1 = beginReadAloudSession({
      messageId: "msg-room-1",
      previewText: "Room 1",
      roomId: "room-1",
      tenantId: "tenant-a",
    });
    const run1 = runReadAloudSession(token1, {
      client,
      messageId: "msg-room-1",
      queryClient,
      rawText: "Reading inside room one.",
      roomId: "room-1",
      tenantId: "tenant-a",
    });
    await waitFor(() => expect(audioEnv.instances).toHaveLength(1));

    const dockView = render(
      <MemoryRouter>
        <ReadAloudRoomDock roomId="room-1" tenantId="tenant-a" />
      </MemoryRouter>,
    );
    dockView.rerender(
      <MemoryRouter>
        <ReadAloudRoomDock roomId="room-2" tenantId="tenant-a" />
      </MemoryRouter>,
    );
    await run1;
    expect(getReadAloudSnapshot().status).toBe("idle");
    expect(audioEnv.revokedUrls).toEqual(audioEnv.createdUrls);
    dockView.unmount();

    // 2. Active message unmount via MessageReadAloudSlot
    const token2 = beginReadAloudSession({
      messageId: "msg-unmount",
      previewText: "Unmount",
      roomId: "room-2",
      tenantId: "tenant-a",
    });
    const run2 = runReadAloudSession(token2, {
      client,
      messageId: "msg-unmount",
      queryClient,
      rawText: "Reading before unmount.",
      roomId: "room-2",
      tenantId: "tenant-a",
    });
    await waitFor(() => expect(audioEnv.instances).toHaveLength(2));

    const slotView = render(
      <MemoryRouter>
        <MessageReadAloudSlot messageId="msg-unmount" />
      </MemoryRouter>,
    );
    slotView.unmount();
    await run2;
    expect(getReadAloudSnapshot().status).toBe("idle");

    // 3. pagehide event stops playback
    const token3 = beginReadAloudSession({
      messageId: "msg-pagehide",
      previewText: "Pagehide",
      roomId: "room-2",
      tenantId: "tenant-a",
    });
    const run3 = runReadAloudSession(token3, {
      client,
      messageId: "msg-pagehide",
      queryClient,
      rawText: "Reading before leaving page.",
      roomId: "room-2",
      tenantId: "tenant-a",
    });
    await waitFor(() => expect(audioEnv.instances).toHaveLength(3));

    act(() => {
      window.dispatchEvent(new Event("pagehide"));
    });
    await run3;
    expect(getReadAloudSnapshot().status).toBe("idle");
    expect(audioEnv.revokedUrls).toEqual(audioEnv.createdUrls);

    // Non-matching room/message stop guards stay no-ops.
    beginReadAloudSession({
      messageId: "msg-keep",
      previewText: "Keep",
      roomId: "room-keep",
      tenantId: "tenant-a",
    });
    stopReadAloudIfRoom("room-other");
    stopReadAloudIfMessage("msg-other");
    expect(getReadAloudSnapshot().messageId).toBe("msg-keep");
    stopReadAloud();
  });
});

describe("MessageRow integration, ReadAloudBar UI, and zero-jargon guard", () => {
  const baseRowProps = {
    actorDisplayNames: {},
    currentActorId: humanAuthor.id,
    documentMetadata: {},
    documentTitles: {},
    onCardDecision: () => undefined,
    onOpenArtifact: () => undefined,
    onOpenMessageFile: () => undefined,
    onOpenProfile: () => undefined,
    tenantId: "tenant-a",
    workspaceAgentIds: new Set<string>(),
  };

  it("shows Read aloud only on non-empty Assistant conversation messages and syncs More menu and right-click context menu state", async () => {
    installFakeAudio();
    const { client } = makeMockClient({});
    const runtime = { client } as unknown as TeamHubRuntime;
    const queryClient = new QueryClient();

    const assistantMsg = makeMessage({
      id: "msg-assistant-1",
      raw_message: "Assistant reply ready to be read aloud.",
      reply_telemetry: {
        duration_ms: 1200,
        engine: "llama.cpp",
        final: true,
        granularity: "delta",
        input_tokens: 100,
        is_local: true,
        model: "Qwen3-14B",
        output_tokens: 40,
        run_id: "run-1",
        step_count: 1,
        tokens_per_second: 82,
        total_tokens: 140,
      },
      segments: [
        { content: "Assistant reply ready to be read aloud.", type: "text" },
      ],
    });
    const humanMsg = makeMessage({
      author: humanAuthor,
      id: "msg-human-1",
      raw_message: "Human prompt",
      segments: [{ content: "Human prompt", type: "text" }],
    });
    const emptyAssistantMsg = makeMessage({
      id: "msg-assistant-empty",
      raw_message: "   ",
      segments: [{ content: "   ", type: "text" }],
    });

    expect(canReadAloudMessage(assistantMsg, false)).toBe(true);
    expect(canReadAloudMessage(humanMsg, false)).toBe(false);
    expect(canReadAloudMessage(emptyAssistantMsg, false)).toBe(false);
    expect(canReadAloudMessage(assistantMsg, true)).toBe(false);

    render(
      <MemoryRouter>
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <MessageRow {...baseRowProps} message={humanMsg} />
            <MessageRow {...baseRowProps} message={assistantMsg} />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );

    // Idle state: zero control bar rendered; human message menu omits Read aloud.
    expect(screen.queryByTestId("read-aloud-bar")).toBeNull();
    const humanArticle = screen.getByText("Human prompt").closest("article")!;
    fireEvent.click(
      within(humanArticle).getByRole("button", {
        name: "More message actions",
      }),
    );
    expect(screen.queryByRole("menuitem", { name: "Read aloud" })).toBeNull();
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });

    // 1. Trigger via More message actions menu
    const assistantArticle = screen
      .getByText("Assistant reply ready to be read aloud.")
      .closest("article")!;
    const assistantMoreButton = within(assistantArticle).getByRole("button", {
      name: "More message actions",
    });
    fireEvent.click(assistantMoreButton);
    const readMenuItem = await screen.findByRole("menuitem", {
      name: "Read aloud",
    });
    fireEvent.click(readMenuItem);

    // Control bar appears beneath message alongside reply telemetry footer.
    const bar = await screen.findByTestId("read-aloud-bar");
    expect(bar).toBeVisible();
    expect(
      await within(assistantArticle).findByTestId("reply-telemetry-footer"),
    ).toBeVisible();

    // More message actions menu synchronously switches to "Stop reading".
    fireEvent.click(assistantMoreButton);
    expect(
      await screen.findByRole("menuitem", { name: "Stop reading" }),
    ).toBeVisible();
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });

    // Speed cycle persists and updates bar label.
    const speedBtn = within(bar).getByTestId("read-aloud-speed-button");
    expect(speedBtn).toHaveTextContent("1.0\u00d7");
    fireEvent.click(speedBtn);
    expect(speedBtn).toHaveTextContent("1.25\u00d7");
    expect(readReadAloudRate()).toBe(1.25);

    // 2. Right-click context menu synchronously switches to "Stop reading".
    const bubble = assistantArticle.querySelector(".room-message-bubble")!;
    fireEvent.contextMenu(bubble, { clientX: 160, clientY: 120 });
    const stopMenuItem = await screen.findByRole("menuitem", {
      name: "Stop reading",
    });
    expect(stopMenuItem).toBeVisible();
    fireEvent.click(stopMenuItem);

    await waitFor(() =>
      expect(screen.queryByTestId("read-aloud-bar")).toBeNull(),
    );

    // Re-opening More menu shows "Read aloud" again once stopped.
    fireEvent.click(assistantMoreButton);
    expect(
      await screen.findByRole("menuitem", { name: "Read aloud" }),
    ).toBeVisible();
  });

  it("renders system fallback voice settings hint, composer dock when scrolled out of view, and strictly zero engineering jargon", async () => {
    render(
      <MemoryRouter>
        <ReadAloudBar
          session={{
            chunkCount: 2,
            chunkIndex: 0,
            engine: "system",
            fallbackFromLocal: true,
            inlineBarVisible: true,
            messageId: "msg-fb",
            previewText: "Fallback reply excerpt",
            rate: 1.5,
            roomId: "room-a",
            status: "playing",
            tenantId: "tenant-a",
          }}
          variant="inline"
        />
      </MemoryRouter>,
    );

    const bar = screen.getByTestId("read-aloud-bar");
    expect(
      within(bar).getByTestId("read-aloud-source-label"),
    ).toHaveTextContent("System voice");
    const link = within(bar).getByTestId("read-aloud-voice-settings-link");
    expect(link).toHaveAttribute("href", "/t/tenant-a/settings/voice");

    // Dock renders when inline bar is scrolled out of view.
    beginReadAloudSession({
      messageId: "msg-dock",
      previewText: "Scrolled out reply",
      roomId: "room-dock",
      tenantId: "tenant-a",
    });
    setReadAloudInlineBarVisible("msg-dock", false);

    render(
      <MemoryRouter>
        <ReadAloudRoomDock roomId="room-dock" tenantId="tenant-a" />
      </MemoryRouter>,
    );
    expect(await screen.findByTestId("read-aloud-dock")).toBeVisible();

    // Strictly zero developer jargon across both English and zh-CN catalogs.
    const forbiddenTerms = [
      /\bTTS\b/i,
      /Web\s*Speech/i,
      /Kokoro/i,
      /\bPCM\b/i,
      /\bWAV\b/i,
      /SpeechSynthesis/i,
      /Qwen3/i,
      /\bONNX\b/i,
      /\bAPI\b/i,
    ];
    const allCopy: string[] = [
      ...Object.values(readAloudMessages).map((entry) =>
        typeof entry.source === "string" ? entry.source : "",
      ),
      ...Object.values(zhCnReadAloudShard.readAloudLingerx),
    ];
    for (const copy of allCopy) {
      for (const pattern of forbiddenTerms) {
        expect(copy).not.toMatch(pattern);
      }
    }
  });
});
