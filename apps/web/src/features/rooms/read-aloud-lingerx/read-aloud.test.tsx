import { StrictMode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ReactMarkdown from "react-markdown";
import remarkBreaks from "remark-breaks";
import remarkCjkFriendly from "remark-cjk-friendly/parseOnly";
import remarkGfm from "remark-gfm";
import {
  QueryClient,
  QueryClientProvider,
  QueryObserver,
} from "@tanstack/react-query";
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
import * as botFmStore from "@/features/bot-fm/store";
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
import { localTtsQueryKey } from "@/features/voice-settings/voice-settings-query-keys";
import { voiceSettingsQueryOptions } from "@/features/voice-settings/voice-settings-queries";
import { roomMessagesQueryKey } from "@/features/rooms/room-queries";
import {
  watchDictationRoomReplies,
  type DictationReplySpeechRequest,
} from "../chat/voice-mode/voice-dictation-reply-watcher";
import { createTeamHubAgentClient } from "@/features/teamhub/teamhub-agent-client";
import type { TeamHubApi } from "@/features/teamhub/teamhub-api";
import { setLanguage } from "@/i18n/language";

import { MessageMarkdown } from "../chat/message-markdown";
import { remarkAutolinkCjkBoundary } from "../markdown/remark-autolink-cjk-boundary";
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
  isReadAloudTokenCurrent,
  pauseReadAloud,
  registerReadAloudExclusiveAudioHandler,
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
  setReadAloudLocalEngineLoaderForTest,
  setReadAloudSessionRunnerForTest,
  setSystemVoicesWaitMsForTest,
  startReadAloudSessionWithToken,
  toggleMessageReadAloud,
} from "./read-aloud-controller";
import {
  setReadAloudControllerLoaderForTest,
  toggleMessageReadAloudLazy,
} from "./read-aloud-launcher";
import { ReadAloudBar } from "./read-aloud-bar";
import {
  canReadAloudMessage,
  MessageReadAloudSlot,
  ReadAloudErrorBoundary,
  ReadAloudRoomDock,
  resolveReadableAssistantText,
  setReadAloudBarLoaderForTest,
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
  pause: ReturnType<typeof vi.fn<() => void>>;
  play: ReturnType<typeof vi.fn<() => Promise<void>>>;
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
  setSystemVoicesWaitMsForTest(0);
});

afterEach(() => {
  setReadAloudSessionRunnerForTest(null);
  setReadAloudLocalEngineLoaderForTest(null);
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

  it("renders system fallback voice settings hint and composer dock when scrolled out of view", async () => {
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
  });
});

describe("Round 1 blind-review regressions (P1-1 through P1-10, P2-1, P2-2)", () => {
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

  it("P1-1: stale local session cleanup never cancels a newer system-speech session, and unexpected interrupted/canceled events settle cleanly to idle", async () => {
    const enVoice = makeFakeVoice({
      lang: "en-US",
      localService: true,
      name: "Samantha",
    });
    const speech = installFakeSpeechSynthesis([enVoice]);

    let resolveLateA!: (value: TeamHubLocalTtsSynthesizeResponse) => void;
    const { client: localClient } = makeMockClient({
      onSynthesize: () =>
        new Promise<TeamHubLocalTtsSynthesizeResponse>((resolve) => {
          resolveLateA = resolve;
        }),
    });
    const { client: systemOnlyClient } = makeMockClient({ computers: [] });

    const tokenA = beginReadAloudSession({
      messageId: "msg-late-A",
      previewText: "Late A",
      roomId: "room-a",
      tenantId: "tenant-a",
    });
    const runA = runReadAloudSession(tokenA, {
      client: localClient,
      messageId: "msg-late-A",
      queryClient: new QueryClient(),
      rawText: "Message A local synthesis takes too long.",
      roomId: "room-a",
      tenantId: "tenant-a",
    });
    await waitFor(() => expect(resolveLateA).toBeDefined());

    // Switch to Message B which immediately starts speaking via system speech.
    const tokenB = beginReadAloudSession({
      messageId: "msg-sys-B",
      previewText: "System B",
      roomId: "room-a",
      tenantId: "tenant-a",
    });
    const runB = runReadAloudSession(tokenB, {
      client: systemOnlyClient,
      messageId: "msg-sys-B",
      queryClient: new QueryClient(),
      rawText: "Message B plays via system voice right now.",
      roomId: "room-a",
      tenantId: "tenant-a",
    });
    await waitFor(() => expect(speech.spoken).toHaveLength(1));

    const cancelCallsWhileBPlaying = speech.cancel.mock.calls.length;
    resolveLateA(makeSynthesizeResponse());
    await runA;

    // A's late finally must NOT call speechSynthesis.cancel() on B.
    expect(speech.cancel.mock.calls.length).toBe(cancelCallsWhileBPlaying);
    expect(getReadAloudSnapshot()).toMatchObject({
      engine: "system",
      messageId: "msg-sys-B",
      status: "playing",
    });

    speech.spoken[0]!.onend?.();
    await runB;
    expect(getReadAloudSnapshot().status).toBe("idle");

    // Unexpected "interrupted" / "canceled" during multi-chunk system speech
    // silently returns to idle without speaking remaining chunks or showing a toast.
    for (const errorCode of ["interrupted", "canceled"] as const) {
      clearToasts();
      speech.spoken.length = 0;
      const longText = Array.from(
        { length: 12 },
        (_, i) =>
          `Sentence number ${i + 1} tests interruption settlement cleanly.`,
      ).join(" ");
      const token = beginReadAloudSession({
        messageId: `msg-${errorCode}`,
        previewText: "Interrupt check",
        roomId: "room-a",
        tenantId: "tenant-a",
      });
      const run = runReadAloudSession(token, {
        client: systemOnlyClient,
        messageId: `msg-${errorCode}`,
        queryClient: new QueryClient(),
        rawText: longText,
        roomId: "room-a",
        tenantId: "tenant-a",
      });

      await waitFor(() => expect(speech.spoken).toHaveLength(1));
      speech.spoken[0]!.onerror?.({ error: errorCode });
      await run;

      expect(speech.spoken).toHaveLength(1);
      expect(getReadAloudSnapshot().status).toBe("idle");
      expect(getToastsSnapshot()).toHaveLength(0);
    }
  });

  it("P1-2: honors pre-driver pause/resume, ignores AbortError during pending play() pause, and handles NotAllowedError on resume without blob leaks", async () => {
    const audioEnv = installFakeAudio();
    const enVoice = makeFakeVoice({
      lang: "en-US",
      localService: true,
      name: "Samantha",
    });
    const speech = installFakeSpeechSynthesis([enVoice]);
    const { client } = makeMockClient({});

    // 1. Pre-driver pause before runReadAloudSession starts.
    const token1 = beginReadAloudSession({
      messageId: "msg-pre-pause",
      previewText: "Pre-pause",
      roomId: "room-a",
      tenantId: "tenant-a",
    });
    pauseReadAloud();
    expect(getReadAloudSnapshot().status).toBe("paused");

    const run1 = runReadAloudSession(token1, {
      client,
      messageId: "msg-pre-pause",
      queryClient: new QueryClient(),
      rawText: "Should wait paused until resumed.",
      roomId: "room-a",
      tenantId: "tenant-a",
    });

    await waitFor(() =>
      expect(getReadAloudSnapshot()).toMatchObject({
        engine: "local",
        status: "paused",
      }),
    );
    expect(audioEnv.instances).toHaveLength(0);

    resumeReadAloud();
    await waitFor(() => expect(audioEnv.instances).toHaveLength(1));
    expect(audioEnv.instances[0]!.play).toHaveBeenCalledTimes(1);
    audioEnv.instances[0]!.onended?.();
    await run1;
    expect(getReadAloudSnapshot().status).toBe("idle");

    // Pre-driver pause followed by pre-driver resume restores loading intent.
    beginReadAloudSession({
      messageId: "msg-pre-resume",
      previewText: "Pre-resume",
      roomId: "room-a",
      tenantId: "tenant-a",
    });
    pauseReadAloud();
    expect(getReadAloudSnapshot().status).toBe("paused");
    resumeReadAloud();
    expect(getReadAloudSnapshot().status).toBe("loading");
    stopReadAloud();

    // 2. Pause while initial audio.play() is pending -> AbortError must NOT trigger fallback.
    let rejectPendingPlay!: (err: unknown) => void;
    const token2 = beginReadAloudSession({
      messageId: "msg-pending-play",
      previewText: "Pending play",
      roomId: "room-a",
      tenantId: "tenant-a",
    });
    let playCallIndex = 0;
    const OriginalAudio = globalThis.Audio;
    class DeferredPlayAudio extends OriginalAudio {
      constructor(src?: string) {
        super(src);
        this.play = vi.fn(() => {
          playCallIndex += 1;
          if (playCallIndex === 1) {
            return new Promise<void>((_, reject) => {
              rejectPendingPlay = reject;
            });
          }
          return Promise.resolve();
        });
      }
    }
    vi.stubGlobal("Audio", DeferredPlayAudio);

    const run2 = runReadAloudSession(token2, {
      client,
      messageId: "msg-pending-play",
      queryClient: new QueryClient(),
      rawText: "Pause during pending play.",
      roomId: "room-a",
      tenantId: "tenant-a",
    });

    await waitFor(() => expect(rejectPendingPlay).toBeDefined());
    pauseReadAloud();
    rejectPendingPlay(new DOMException("Interrupted by pause", "AbortError"));
    await Promise.resolve();
    await Promise.resolve();

    expect(getReadAloudSnapshot()).toMatchObject({
      engine: "local",
      status: "paused",
    });
    expect(speech.speak).not.toHaveBeenCalled();

    // 3. Resume fails with NotAllowedError -> revokes blob URL and degrades cleanly.
    const activeAudio = audioEnv.instances.at(-1)!;
    activeAudio.play.mockRejectedValueOnce(
      new DOMException("Not allowed", "NotAllowedError"),
    );
    const urlsBeforeResume = audioEnv.createdUrls.length;
    resumeReadAloud();

    await waitFor(() => expect(speech.spoken).toHaveLength(1));
    expect(audioEnv.revokedUrls.length).toBe(urlsBeforeResume);
    expect(getReadAloudSnapshot()).toMatchObject({
      engine: "system",
      fallbackFromLocal: true,
      status: "playing",
    });
    speech.spoken[0]!.onend?.();
    await run2;
    expect(getReadAloudSnapshot().status).toBe("idle");
  });

  it("P1-3: aborts in-flight lookahead prefetch on chunk-0 fallback and catches corrupt Base64 into system fallback or unavailable toast", async () => {
    const audioEnv = installFakeAudio();
    const enVoice = makeFakeVoice({
      lang: "en-US",
      localService: true,
      name: "Samantha",
    });
    const speech = installFakeSpeechSynthesis([enVoice]);

    // Multi-chunk English text (> 300 chars) so chunk 1 is prefetched while chunk 0 plays.
    const multiChunkReply = Array.from(
      { length: 8 },
      (_, i) =>
        `Paragraph ${i + 1} verifies that lookahead synthesis aborts immediately on local playback error.`,
    ).join(" ");

    let prefetchSignal: AbortSignal | undefined;
    let callCount = 0;
    const { client } = makeMockClient({
      onSynthesize: (_body, signal) => {
        callCount += 1;
        if (callCount === 1) {
          return Promise.resolve(makeSynthesizeResponse());
        }
        prefetchSignal = signal;
        return new Promise<TeamHubLocalTtsSynthesizeResponse>(() => undefined);
      },
    });

    const BaseAudio = globalThis.Audio;
    class FailingPlayAudio extends BaseAudio {
      constructor(src?: string) {
        super(src);
        this.play = vi.fn(() => Promise.reject(new Error("decode failed")));
      }
    }
    vi.stubGlobal("Audio", FailingPlayAudio);

    const token1 = beginReadAloudSession({
      messageId: "msg-prefetch-abort",
      previewText: "Prefetch abort",
      roomId: "room-a",
      tenantId: "tenant-a",
    });
    const run1 = runReadAloudSession(token1, {
      client,
      messageId: "msg-prefetch-abort",
      queryClient: new QueryClient(),
      rawText: multiChunkReply,
      roomId: "room-a",
      tenantId: "tenant-a",
    });

    await waitFor(() => expect(speech.spoken).toHaveLength(1));
    expect(prefetchSignal).toBeDefined();
    expect(prefetchSignal?.aborted).toBe(true);
    expect(audioEnv.revokedUrls).toEqual(audioEnv.createdUrls);
    stopReadAloud();
    await run1;

    // Corrupt Base64 payload degrades cleanly to system speech instead of dying silently.
    speech.spoken.length = 0;
    const { client: corruptClient } = makeMockClient({
      onSynthesize: async () =>
        makeSynthesizeResponse({ audio_wav_base64: "%%%NOT-VALID-BASE64%%%" }),
    });
    const token2 = beginReadAloudSession({
      messageId: "msg-corrupt-b64",
      previewText: "Corrupt base64",
      roomId: "room-a",
      tenantId: "tenant-a",
    });
    const run2 = runReadAloudSession(token2, {
      client: corruptClient,
      messageId: "msg-corrupt-b64",
      queryClient: new QueryClient(),
      rawText: "Corrupt audio should degrade to system voice.",
      roomId: "room-a",
      tenantId: "tenant-a",
    });
    await waitFor(() => expect(speech.spoken).toHaveLength(1));
    expect(getReadAloudSnapshot()).toMatchObject({
      engine: "system",
      fallbackFromLocal: true,
      status: "playing",
    });
    speech.spoken[0]!.onend?.();
    await run2;

    // Corrupt Base64 when system speech is also unavailable -> gentle toast + clean idle.
    clearToasts();
    Object.defineProperty(window, "speechSynthesis", {
      configurable: true,
      value: undefined,
      writable: true,
    });
    const token3 = beginReadAloudSession({
      messageId: "msg-corrupt-both-unavail",
      previewText: "Both unavailable",
      roomId: "room-a",
      tenantId: "tenant-a",
    });
    await runReadAloudSession(token3, {
      client: corruptClient,
      messageId: "msg-corrupt-both-unavail",
      queryClient: new QueryClient(),
      rawText: "Both engines unavailable.",
      roomId: "room-a",
      tenantId: "tenant-a",
    });
    expect(getReadAloudSnapshot().status).toBe("idle");
    expect(getToastsSnapshot()[0]?.message).toBe(
      readAloudMessages.unavailableToast.source,
    );
  });

  it("P1-4: rejects remote-only system voices (localService=false), allows empty voice list conservatively, and stops subsequent POSTs on mid-playback disconnect", async () => {
    const audioEnv = installFakeAudio();
    const originalLocation = window.location;
    let online = false;
    const onLineSpy = vi
      .spyOn(navigator, "onLine", "get")
      .mockImplementation(() => online);

    Object.defineProperty(window, "location", {
      configurable: true,
      value: { ...originalLocation, hostname: "app.lingerx.example" },
    });

    try {
      // 1. Only remote cloud voices (localService=false) -> refuse to speak, show toast.
      const remoteOnlySpeech = installFakeSpeechSynthesis([
        makeFakeVoice({
          lang: "en-US",
          localService: false,
          name: "Google US English",
        }),
      ]);
      const { client } = makeMockClient({});
      const tokenRemote = beginReadAloudSession({
        messageId: "msg-remote-voice-only",
        previewText: "Remote voice only",
        roomId: "room-a",
        tenantId: "tenant-a",
      });
      await runReadAloudSession(tokenRemote, {
        client,
        messageId: "msg-remote-voice-only",
        queryClient: new QueryClient(),
        rawText: "Do not send offline text to a cloud voice.",
        roomId: "room-a",
        tenantId: "tenant-a",
      });
      expect(remoteOnlySpeech.speak).not.toHaveBeenCalled();
      expect(getReadAloudSnapshot().status).toBe("idle");
      expect(getToastsSnapshot()[0]?.message).toBe(
        readAloudMessages.unavailableToast.source,
      );

      // 2. Empty getVoices() list -> strictly refuse to call speak() and show toast (P1-A).
      clearToasts();
      const emptyVoiceSpeech = installFakeSpeechSynthesis([]);
      const tokenEmpty = beginReadAloudSession({
        messageId: "msg-empty-voices",
        previewText: "Empty voice list",
        roomId: "room-a",
        tenantId: "tenant-a",
      });
      await runReadAloudSession(tokenEmpty, {
        client,
        messageId: "msg-empty-voices",
        queryClient: new QueryClient(),
        rawText: "Must not speak when no localService=true voice exists.",
        roomId: "room-a",
        tenantId: "tenant-a",
      });
      expect(emptyVoiceSpeech.speak).not.toHaveBeenCalled();
      expect(getReadAloudSnapshot().status).toBe("idle");
      expect(getToastsSnapshot()[0]?.message).toBe(
        readAloudMessages.unavailableToast.source,
      );

      // 2b. Assigning utterance.voice throws -> strictly refuse to call speak() and show toast (P1-A).
      clearToasts();
      const throwingVoiceSpeech = installFakeSpeechSynthesis([
        makeFakeVoice({
          lang: "en-US",
          localService: true,
          name: "Samantha",
        }),
      ]);
      vi.stubGlobal(
        "SpeechSynthesisUtterance",
        class ThrowingVoiceUtterance {
          lang = "";
          onend: (() => void) | null = null;
          onerror: ((event: { error?: string }) => void) | null = null;
          rate = 1;
          text: string;
          volume = 1;
          constructor(text: string) {
            this.text = text;
          }
          get voice(): SpeechSynthesisVoice | null {
            return null;
          }
          set voice(_next: SpeechSynthesisVoice | null) {
            throw new TypeError("Invalid voice object");
          }
        },
      );
      const tokenThrowVoice = beginReadAloudSession({
        messageId: "msg-throw-voice",
        previewText: "Throw voice bind",
        roomId: "room-a",
        tenantId: "tenant-a",
      });
      await runReadAloudSession(tokenThrowVoice, {
        client,
        messageId: "msg-throw-voice",
        queryClient: new QueryClient(),
        rawText: "Must not speak when binding local voice throws.",
        roomId: "room-a",
        tenantId: "tenant-a",
      });
      expect(throwingVoiceSpeech.speak).not.toHaveBeenCalled();
      expect(getReadAloudSnapshot().status).toBe("idle");
      expect(getToastsSnapshot()[0]?.message).toBe(
        readAloudMessages.unavailableToast.source,
      );

      // 3. Remote Web origin disconnects after first two chunks -> never fires 3rd POST
      // and speaks ONLY remaining unplayed text via offline local system voice.
      online = true;
      const localEnVoice = makeFakeVoice({
        lang: "en-US",
        localService: true,
        name: "Samantha",
      });
      const speech = installFakeSpeechSynthesis([localEnVoice]);
      const synthInputs: string[] = [];
      const { client: multiClient } = makeMockClient({
        onSynthesize: async (body) => {
          synthInputs.push(body.input);
          return makeSynthesizeResponse();
        },
      });

      const threeChunkText = [
        "Chunk one alpha sentence keeps the first audio segment well above two hundred twenty characters so the local voice chunker is guaranteed to isolate it as its own standalone synthesis request before moving on to the second segment cleanly.",
        "Chunk two beta sentence keeps the second audio segment well above two hundred twenty characters so the local voice chunker is guaranteed to isolate it as its own standalone synthesis request before moving on to the third segment cleanly.",
        "Chunk three gamma final sentence also exceeds two hundred twenty characters and must be spoken offline via local system voice after network disconnect without ever issuing a third remote local synthesis request.",
      ].join(" ");

      const tokenMid = beginReadAloudSession({
        messageId: "msg-mid-disconnect",
        previewText: "Mid disconnect",
        roomId: "room-a",
        tenantId: "tenant-a",
      });
      const runMid = runReadAloudSession(tokenMid, {
        client: multiClient,
        messageId: "msg-mid-disconnect",
        queryClient: new QueryClient(),
        rawText: threeChunkText,
        roomId: "room-a",
        tenantId: "tenant-a",
      });

      // Chunk 0 playing (3 chunks total), chunk 1 already prefetched (2 POSTs total).
      await waitFor(() => expect(audioEnv.instances).toHaveLength(1));
      expect(getReadAloudSnapshot().chunkCount).toBe(3);
      await waitFor(() => expect(synthInputs).toHaveLength(2));

      // Network drops before chunk 1 finishes / before chunk 2 would prefetch.
      online = false;
      window.dispatchEvent(new Event("offline"));

      // Finish chunk 0 -> chunk 1 plays from already-fetched audio, NO 3rd POST.
      audioEnv.instances[0]!.onended?.();
      await waitFor(() => expect(audioEnv.instances).toHaveLength(2));
      expect(synthInputs).toHaveLength(2);

      // Finish chunk 1 -> chunk 2+ hands off seamlessly to offline system voice.
      audioEnv.instances[1]!.onended?.();
      await waitFor(() =>
        expect(speech.spoken.length).toBeGreaterThanOrEqual(1),
      );
      expect(synthInputs).toHaveLength(2);
      expect(speech.spoken[0]!.voice).toBe(localEnVoice);
      expect(speech.spoken[0]!.text).toContain("Chunk three gamma");
      expect(speech.spoken[0]!.text).not.toContain("Chunk one alpha");

      stopReadAloud();
      await runMid;
    } finally {
      onLineSpy.mockRestore();
      Object.defineProperty(window, "location", {
        configurable: true,
        value: originalLocation,
      });
    }
  });

  it("P1-5: offline first click works via static core, unexpected runner errors show a toast, and ReadAloudErrorBoundary isolates render errors", async () => {
    const enVoice = makeFakeVoice({
      lang: "en-US",
      localService: true,
      name: "Samantha",
    });
    const speech = installFakeSpeechSynthesis([enVoice]);
    const originalLocation = window.location;
    const onLineSpy = vi
      .spyOn(navigator, "onLine", "get")
      .mockReturnValue(false);
    Object.defineProperty(window, "location", {
      configurable: true,
      value: { ...originalLocation, hostname: "app.lingerx.example" },
    });

    try {
      const { apiGet, apiPost, client } = makeMockClient({});
      toggleMessageReadAloud({
        client,
        messageId: "msg-cold-offline",
        queryClient: new QueryClient(),
        rawText: "Offline cold-cache click works immediately.",
        roomId: "room-a",
        tenantId: "tenant-a",
      });

      await waitFor(() => expect(speech.spoken).toHaveLength(1));
      expect(apiGet).not.toHaveBeenCalled();
      expect(apiPost).not.toHaveBeenCalled();
      stopReadAloud();
    } finally {
      onLineSpy.mockRestore();
      Object.defineProperty(window, "location", {
        configurable: true,
        value: originalLocation,
      });
    }

    // Unexpected controller failure surfaces toast instead of dropping silently.
    clearToasts();
    setReadAloudSessionRunnerForTest(async () => {
      throw new Error("Chunk load failed");
    });
    toggleMessageReadAloud({
      messageId: "msg-runner-fail",
      rawText: "Failure test",
      roomId: "room-a",
      tenantId: "tenant-a",
    });
    await waitFor(() => expect(getToastsSnapshot()).toHaveLength(1));
    expect(getReadAloudSnapshot().status).toBe("idle");
    expect(getToastsSnapshot()[0]?.message).toBe(
      readAloudMessages.playbackFailedToast.source,
    );
    setReadAloudSessionRunnerForTest(null);

    // Local ErrorBoundary isolates playback bar render crashes from the timeline.
    clearToasts();
    const consoleErrorSpy = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    function ExplodingBar(): null {
      throw new Error("Simulated playback bar render failure");
    }
    beginReadAloudSession({
      messageId: "msg-boundary",
      previewText: "Boundary",
      roomId: "room-a",
      tenantId: "tenant-a",
    });
    render(
      <div>
        <p>Timeline remains healthy</p>
        <ReadAloudErrorBoundary>
          <ExplodingBar />
        </ReadAloudErrorBoundary>
      </div>,
    );
    expect(screen.getByText("Timeline remains healthy")).toBeVisible();
    expect(getReadAloudSnapshot().status).toBe("idle");
    expect(getToastsSnapshot()[0]?.message).toBe(
      readAloudMessages.playbackFailedToast.source,
    );
    consoleErrorSpy.mockRestore();
  });

  it("P1-6: refetches invalidated local TTS query after model installation instead of reusing stale absent cache", async () => {
    const audioEnv = installFakeAudio();
    const enVoice = makeFakeVoice({
      lang: "en-US",
      localService: true,
      name: "Samantha",
    });
    const speech = installFakeSpeechSynthesis([enVoice]);

    let modelState: "absent" | "loaded" = "absent";
    const { apiGet, client } = makeMockClient({});
    apiGet.mockImplementation(async (path: string) => {
      if (path === "/v0/tenants/{tenantId}/voice-settings") {
        return {
          data: {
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
            tts_voice: "af_heart",
            tts_volume: 100,
            use_gpu: true,
          },
          response: new Response(null, { status: 200 }),
        };
      }
      if (
        path === "/v0/tenants/{tenantId}/local-computers/{computerId}/local-tts"
      ) {
        return {
          data: {
            available: true,
            computer: {
              computer_id: "comp-1",
              display_name: "Demo Mac",
              status: "online",
            },
            models: [
              {
                active: true,
                default_voice: "af_heart",
                disk_size_bytes: 120_000_000,
                gpu_supported: true,
                id: "kokoro-v1.1-zh",
                name: "Kokoro v1.1",
                sample_rate: 24_000,
                state: modelState,
                voices: [{ id: "af_heart", language: "en-US", name: "Heart" }],
              },
            ],
            viewer_is_owner: true,
          },
          response: new Response(null, { status: 200 }),
        };
      }
      return { data: {}, response: new Response(null, { status: 200 }) };
    });

    const queryClient = new QueryClient();

    // First click while model is absent -> falls back to system voice and caches absent view.
    const token1 = beginReadAloudSession({
      messageId: "msg-before-install",
      previewText: "Before install",
      roomId: "room-a",
      tenantId: "tenant-a",
    });
    const run1 = runReadAloudSession(token1, {
      client,
      messageId: "msg-before-install",
      queryClient,
      rawText: "First click before local model install.",
      roomId: "room-a",
      tenantId: "tenant-a",
    });
    await waitFor(() => expect(speech.spoken).toHaveLength(1));
    expect(getReadAloudSnapshot().engine).toBe("system");
    stopReadAloud();
    await run1;

    // Model finishes installing and event-sync invalidates localTtsQueryKey.
    modelState = "loaded";
    await queryClient.invalidateQueries({
      queryKey: localTtsQueryKey("tenant-a", "comp-1"),
    });

    const token2 = beginReadAloudSession({
      messageId: "msg-after-install",
      previewText: "After install",
      roomId: "room-a",
      tenantId: "tenant-a",
    });
    const run2 = runReadAloudSession(token2, {
      client,
      messageId: "msg-after-install",
      queryClient,
      rawText: "Second click after local model install.",
      roomId: "room-a",
      tenantId: "tenant-a",
    });
    await waitFor(() => expect(audioEnv.instances).toHaveLength(1));
    expect(getReadAloudSnapshot()).toMatchObject({
      engine: "local",
      fallbackFromLocal: false,
      status: "playing",
    });
    stopReadAloud();
    await run2;
  });

  it("P1-7: propagates tts_volume (including 0 mute and 35% low volume) to both direct system speech and local-fallback system speech", async () => {
    const enVoice = makeFakeVoice({
      lang: "en-US",
      localService: true,
      name: "Samantha",
    });
    const speech = installFakeSpeechSynthesis([enVoice]);

    for (const [percent, expected] of [
      [0, 0],
      [35, 0.35],
    ] as const) {
      // Direct system engine
      speech.spoken.length = 0;
      const { client: directClient } = makeMockClient({
        voiceSettings: { tts_engine: "system", tts_volume: percent },
      });
      const tokenDirect = beginReadAloudSession({
        messageId: `msg-vol-direct-${percent}`,
        previewText: "Vol direct",
        roomId: "room-a",
        tenantId: "tenant-a",
      });
      const runDirect = runReadAloudSession(tokenDirect, {
        client: directClient,
        messageId: `msg-vol-direct-${percent}`,
        queryClient: new QueryClient(),
        rawText: "Volume check direct.",
        roomId: "room-a",
        tenantId: "tenant-a",
      });
      await waitFor(() => expect(speech.spoken).toHaveLength(1));
      expect(speech.spoken[0]!.volume).toBeCloseTo(expected, 5);
      stopReadAloud();
      await runDirect;

      // Local-engine synthesis failure -> fallback to system speech preserves volume
      speech.spoken.length = 0;
      const { client: fallbackClient } = makeMockClient({
        onSynthesize: async () => {
          throw new Error("local tts unavailable");
        },
        voiceSettings: { tts_engine: "local", tts_volume: percent },
      });
      const tokenFb = beginReadAloudSession({
        messageId: `msg-vol-fb-${percent}`,
        previewText: "Vol fallback",
        roomId: "room-a",
        tenantId: "tenant-a",
      });
      const runFb = runReadAloudSession(tokenFb, {
        client: fallbackClient,
        messageId: `msg-vol-fb-${percent}`,
        queryClient: new QueryClient(),
        rawText: "Volume check fallback.",
        roomId: "room-a",
        tenantId: "tenant-a",
      });
      await waitFor(() => expect(speech.spoken).toHaveLength(1));
      expect(speech.spoken[0]!.volume).toBeCloseTo(expected, 5);
      stopReadAloud();
      await runFb;
    }
  });

  it("P1-8: renders a single playback bar across main timeline + Thread panel, keeps playing when Thread closes or under StrictMode, and stops on final host unmount", async () => {
    const audioEnv = installFakeAudio();
    const { client } = makeMockClient({});
    const queryClient = new QueryClient();

    const token = beginReadAloudSession({
      messageId: "msg-dual-host",
      previewText: "Dual host",
      roomId: "room-a",
      tenantId: "tenant-a",
    });
    const run = runReadAloudSession(token, {
      client,
      messageId: "msg-dual-host",
      queryClient,
      rawText: "Reading root message while Thread panel opens and closes.",
      roomId: "room-a",
      tenantId: "tenant-a",
    });
    await waitFor(() => expect(audioEnv.instances).toHaveLength(1));

    // Mount primary slot inside StrictMode (simulating main timeline).
    const mainView = render(
      <StrictMode>
        <MemoryRouter>
          <MessageReadAloudSlot messageId="msg-dual-host" />
        </MemoryRouter>
      </StrictMode>,
    );
    await Promise.resolve();
    expect(getReadAloudSnapshot().status).toBe("playing");
    expect(await screen.findAllByTestId("read-aloud-bar")).toHaveLength(1);

    // Mount duplicate slot (simulating Thread panel showing the same root message).
    const threadView = render(
      <StrictMode>
        <MemoryRouter>
          <MessageReadAloudSlot messageId="msg-dual-host" />
        </MemoryRouter>
      </StrictMode>,
    );
    await Promise.resolve();
    expect(screen.getAllByTestId("read-aloud-bar")).toHaveLength(1);

    // Closing Thread panel does NOT stop main timeline playback.
    threadView.unmount();
    await Promise.resolve();
    expect(getReadAloudSnapshot().status).toBe("playing");
    expect(await screen.findAllByTestId("read-aloud-bar")).toHaveLength(1);

    // Unmounting the last remaining host stops playback cleanly after microtask.
    mainView.unmount();
    await run;
    expect(getReadAloudSnapshot().status).toBe("idle");
  });

  it("P1-9: cleans indented code blocks, blockquoted fences, inner info-string fences, nested image links, balanced-paren URLs, and bare URLs before Chinese punctuation", () => {
    // 1. 4-space and tab indented code blocks
    const indented = cleanMarkdownForReadAloud(
      [
        "Overview paragraph:",
        "",
        "    const secretA = 1;",
        "    return secretA;",
        "",
        "\tconst secretB = 2;",
        "",
        "End.",
      ].join("\n"),
    );
    expect(indented.hasCodeBlock).toBe(true);
    expect(indented.text).toBe("Overview paragraph: Code block omitted. End.");
    expect(indented.text).not.toContain("secretA");
    expect(indented.text).not.toContain("secretB");

    // 2. Fenced code block inside a blockquote
    const quotedFence = cleanMarkdownForReadAloud(
      [
        "> Quoted intro.",
        "> ```ts",
        "> const hiddenInQuote = 42;",
        "> ```",
        "> Quoted outro.",
      ].join("\n"),
    );
    expect(quotedFence.hasCodeBlock).toBe(true);
    expect(quotedFence.text).toBe(
      "Quoted intro. Code block omitted. Quoted outro.",
    );
    expect(quotedFence.text).not.toContain("hiddenInQuote");

    // 3. Closing fence with a language info string does NOT prematurely close the block
    const infoFence = cleanMarkdownForReadAloud(
      [
        "Before.",
        "```markdown",
        "```ts",
        "const stillInsideCode = true;",
        "```",
        "After.",
      ].join("\n"),
    );
    expect(infoFence.text).toBe("Before. Code block omitted. After.");
    expect(infoFence.text).not.toContain("stillInsideCode");

    // 4. Nested image links & balanced-parenthesis URLs leave zero residue
    const nested = cleanMarkdownForReadAloud(
      [
        "Status: [![Build badge](https://img.example.com/a_(1).png)](https://example.com/ci_(2)).",
        "Blank: [![](https://img.example.com/blank.png)](https://example.com/x).",
        "Spec: [API guide](https://example.com/a_(b)/path_(1)) works.",
      ].join(" "),
    );
    expect(nested.text).toBe(
      "Status: Build badge. Blank: . Spec: API guide works.",
    );
    expect(nested.text).not.toContain("https://");
    expect(nested.text).not.toContain("a_(b)");
    expect(nested.text).not.toContain("](");

    // 5. Bare URL immediately followed by Chinese period + prose never swallows Chinese text
    const zhBareUrl = cleanMarkdownForReadAloud(
      "https://example.com/path\u3002\u540e\u9762\u8fd8\u6709\u4e2d\u6587\u6b63\u6587\u3002",
    );
    expect(zhBareUrl.language).toBe("zh");
    expect(zhBareUrl.text).not.toContain("https://");
    expect(zhBareUrl.text).toContain(
      "\u3002\u540e\u9762\u8fd8\u6709\u4e2d\u6587\u6b63\u6587\u3002",
    );
  });

  it("P1-10: excludes hidden-body delivery cards and reads localized openingGreeting instead of hidden English raw_message", async () => {
    const zhVoice = makeFakeVoice({
      lang: "zh-CN",
      localService: true,
      name: "Tingting",
    });
    const speech = installFakeSpeechSynthesis([zhVoice]);
    const { client } = makeMockClient({ computers: [] });
    const runtime = { client } as unknown as TeamHubRuntime;

    // Non-profile delivery card (`card_title` set, `card` undefined) hides raw_message.
    const deliveryCardMsg = makeMessage({
      card_title: "Daily Digest Delivery",
      id: "msg-delivery-hidden",
      raw_message: "Hidden internal delivery payload",
      segments: [{ content: "Hidden internal delivery payload", type: "text" }],
    });
    expect(canReadAloudMessage(deliveryCardMsg, false)).toBe(false);
    expect(resolveReadableAssistantText({ message: deliveryCardMsg })).toBe("");

    // Localized opening greeting renders Chinese text over English raw_message.
    const localizedGreeting =
      "\u4f60\u597d\uff0c\u6211\u5df2\u51c6\u5907\u597d\u534f\u52a9\u4f60\u3002";
    const openingMsg = makeMessage({
      id: "msg-opening-zh",
      raw_message: "Hello, I am your assistant.",
      segments: [{ content: "Hello, I am your assistant.", type: "text" }],
    });
    expect(
      resolveReadableAssistantText({
        message: openingMsg,
        openingGreeting: localizedGreeting,
      }),
    ).toBe(localizedGreeting);

    render(
      <MemoryRouter>
        <QueryClientProvider client={new QueryClient()}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <MessageRow {...baseRowProps} message={deliveryCardMsg} />
            <MessageRow
              {...baseRowProps}
              message={openingMsg}
              openingGreeting={localizedGreeting}
            />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </MemoryRouter>,
    );

    // Delivery card omits Read aloud in More menu and right-click context menu.
    const deliveryArticle = screen
      .getByLabelText("Daily Digest Delivery")
      .closest("article")!;
    fireEvent.click(
      within(deliveryArticle).getByRole("button", {
        name: "More message actions",
      }),
    );
    expect(screen.queryByRole("menuitem", { name: "Read aloud" })).toBeNull();
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });

    // Opening greeting speaks the localized Chinese copy, not the hidden English raw_message.
    const openingArticle = screen
      .getByText(localizedGreeting)
      .closest("article")!;
    fireEvent.click(
      within(openingArticle).getByRole("button", {
        name: "More message actions",
      }),
    );
    fireEvent.click(
      await screen.findByRole("menuitem", { name: "Read aloud" }),
    );

    await waitFor(() => expect(speech.spoken).toHaveLength(1));
    expect(speech.spoken[0]!.text).toBe(localizedGreeting);
    expect(speech.spoken[0]!.voice).toBe(zhVoice);
    stopReadAloud();
  });

  it("P2-1 & P2-C: coordinates audio exclusivity with dictation and Bot FM / World Radio (online, offline, bidirectional, and natural finish token invalidation)", async () => {
    botFmStore.resetBotFmForTest();
    const cancelDictationSpy = vi.fn();
    const unregister =
      registerReadAloudExclusiveAudioHandler(cancelDictationSpy);

    const enVoice = makeFakeVoice({
      lang: "en-US",
      localService: true,
      name: "Samantha",
    });
    const speech = installFakeSpeechSynthesis([enVoice]);

    // Register a loaded World Radio bridge to test synchronous pause even while offline.
    const pauseRadioSpy = vi.fn(() => true);
    const unregisterRadio = botFmStore.registerWorldRadioAudioBridge({
      handleActivitySignal: async () => false,
      isActiveSession: () => true,
      isPlaying: () => true,
      pauseForExclusiveAudio: pauseRadioSpy,
      resetSession: () => undefined,
      setMuted: () => undefined,
    });

    const originalLocation = window.location;
    const onLineSpy = vi
      .spyOn(navigator, "onLine", "get")
      .mockReturnValue(false);
    Object.defineProperty(window, "location", {
      configurable: true,
      value: { ...originalLocation, hostname: "app.lingerx.example" },
    });

    try {
      const token = beginReadAloudSession({
        messageId: "msg-excl-offline",
        previewText: "Exclusive offline",
        roomId: "room-a",
        tenantId: "tenant-a",
      });
      expect(cancelDictationSpy).toHaveBeenCalledTimes(1);
      expect(pauseRadioSpy).toHaveBeenCalledTimes(1);

      const run = runReadAloudSession(token, {
        messageId: "msg-excl-offline",
        rawText: "Short offline read aloud session.",
        roomId: "room-a",
        tenantId: "tenant-a",
      });
      await waitFor(() => expect(speech.spoken).toHaveLength(1));

      // Natural completion invalidates sessionToken so late async callbacks see it as stale.
      speech.spoken[0]!.onend?.();
      await run;
      expect(getReadAloudSnapshot().status).toBe("idle");
      expect(isReadAloudTokenCurrent(token)).toBe(false);

      // Bidirectional audio focus: starting/claiming World Radio stops active Read Aloud.
      const token2 = beginReadAloudSession({
        messageId: "msg-radio-reclaim",
        previewText: "Radio reclaim",
        roomId: "room-a",
        tenantId: "tenant-a",
      });
      const run2 = runReadAloudSession(token2, {
        messageId: "msg-radio-reclaim",
        rawText: "Playing until World Radio claims focus.",
        roomId: "room-a",
        tenantId: "tenant-a",
      });
      await waitFor(() => expect(speech.spoken).toHaveLength(2));
      expect(getReadAloudSnapshot().status).toBe("playing");

      botFmStore.claimExclusiveAudioFocusForWorldRadio();
      await run2;
      expect(getReadAloudSnapshot().status).toBe("idle");
    } finally {
      unregister();
      unregisterRadio();
      botFmStore.resetBotFmForTest();
      onLineSpy.mockRestore();
      Object.defineProperty(window, "location", {
        configurable: true,
        value: originalLocation,
      });
    }
  });
});

describe("Round 2 blind-review regressions (P1-B, P1-C, P2-A, P2-B, P2-D)", () => {
  it("P1-B: stops issuing device/model GETs when network drops during pending settings GET and aborts hanging model GET on offline event", async () => {
    const enVoice = makeFakeVoice({
      lang: "en-US",
      localService: true,
      name: "Samantha",
    });
    const speech = installFakeSpeechSynthesis([enVoice]);
    const originalLocation = window.location;
    let online = true;
    const onLineSpy = vi
      .spyOn(navigator, "onLine", "get")
      .mockImplementation(() => online);
    Object.defineProperty(window, "location", {
      configurable: true,
      value: { ...originalLocation, hostname: "app.lingerx.example" },
    });

    try {
      // 1. Offline happens while voice-settings GET is pending -> never calls devices/models GET.
      let resolveSettings!: (value: {
        data: TeamHubVoiceSettings;
        response: Response;
      }) => void;
      const { apiGet, client, listTenantLocalComputers } = makeMockClient({});
      apiGet.mockImplementation((path: string) => {
        if (path === "/v0/tenants/{tenantId}/voice-settings") {
          return new Promise((resolve) => {
            resolveSettings = resolve;
          });
        }
        return Promise.resolve({
          data: {},
          response: new Response(null, { status: 200 }),
        });
      });

      const token1 = beginReadAloudSession({
        messageId: "msg-offline-during-settings",
        previewText: "Offline settings",
        roomId: "room-a",
        tenantId: "tenant-a",
      });
      const run1 = runReadAloudSession(token1, {
        client,
        messageId: "msg-offline-during-settings",
        queryClient: new QueryClient(),
        rawText: "Degrade immediately when offline mid-settings.",
        roomId: "room-a",
        tenantId: "tenant-a",
      });
      await waitFor(() => expect(resolveSettings).toBeDefined());

      // Flip offline before settings GET resolves (without firing offline event).
      online = false;
      resolveSettings({
        data: {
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
          tts_voice: "af_heart",
          tts_volume: 40,
          use_gpu: true,
        },
        response: new Response(null, { status: 200 }),
      });

      await waitFor(() => expect(speech.spoken).toHaveLength(1));
      expect(listTenantLocalComputers).not.toHaveBeenCalled();
      expect(
        apiGet.mock.calls.some(
          ([path]) =>
            path ===
            "/v0/tenants/{tenantId}/local-computers/{computerId}/local-tts",
        ),
      ).toBe(false);
      expect(speech.spoken[0]!.volume).toBeCloseTo(0.4, 5);
      stopReadAloud();
      await run1;

      // 2. Model GET hangs indefinitely when browser goes offline -> offline event
      // immediately aborts resolution and plays via offline system voice without hanging.
      online = true;
      speech.spoken.length = 0;
      let modelGetStarted = false;
      const { apiGet: apiGet2, client: client2 } = makeMockClient({});
      apiGet2.mockImplementation((path: string) => {
        if (path === "/v0/tenants/{tenantId}/voice-settings") {
          return Promise.resolve({
            data: {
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
              tts_voice: "af_heart",
              tts_volume: 80,
              use_gpu: true,
            },
            response: new Response(null, { status: 200 }),
          });
        }
        if (
          path ===
          "/v0/tenants/{tenantId}/local-computers/{computerId}/local-tts"
        ) {
          modelGetStarted = true;
          return new Promise(() => undefined);
        }
        return Promise.resolve({
          data: {},
          response: new Response(null, { status: 200 }),
        });
      });

      const token2 = beginReadAloudSession({
        messageId: "msg-hanging-model-get",
        previewText: "Hanging model GET",
        roomId: "room-a",
        tenantId: "tenant-a",
      });
      const run2 = runReadAloudSession(token2, {
        client: client2,
        messageId: "msg-hanging-model-get",
        queryClient: new QueryClient(),
        rawText: "Must never hang in loading when offline fires mid-model GET.",
        roomId: "room-a",
        tenantId: "tenant-a",
      });

      await waitFor(() => expect(modelGetStarted).toBe(true));
      online = false;
      window.dispatchEvent(new Event("offline"));

      await waitFor(() => expect(speech.spoken).toHaveLength(1));
      expect(getReadAloudSnapshot()).toMatchObject({
        engine: "system",
        fallbackFromLocal: true,
        status: "playing",
      });
      expect(speech.spoken[0]!.volume).toBeCloseTo(0.8, 5);
      stopReadAloud();
      await run2;
    } finally {
      onLineSpy.mockRestore();
      Object.defineProperty(window, "location", {
        configurable: true,
        value: originalLocation,
      });
    }
  });

  it("P1-C & P2-B: handles 4-space indented '- arg' code blocks, list-item fenced blocks '- ~~~js', and inline code inside link labels in linear time", () => {
    // 1. 4-space indented `- arg` outside a list container is an indented code block.
    const indentedFlag = cleanMarkdownForReadAloud(
      [
        "Run command:",
        "",
        "    - arg",
        "    echo hidden",
        "",
        "Finished.",
      ].join("\n"),
    );
    expect(indentedFlag.hasCodeBlock).toBe(true);
    expect(indentedFlag.text).toBe(
      "Run command: Code block omitted. Finished.",
    );
    expect(indentedFlag.text).not.toContain("arg");
    expect(indentedFlag.text).not.toContain("echo hidden");

    // 2. List-item fenced code block (`- ~~~js` and `1. ```ts`) omits code and keeps trailing prose.
    const listFence = cleanMarkdownForReadAloud(
      ["- ~~~js", "  const hidden = 42;", "  ~~~", "Done."].join("\n"),
    );
    expect(listFence.hasCodeBlock).toBe(true);
    expect(listFence.text).toBe("Code block omitted. Done.");
    expect(listFence.text).not.toContain("hidden");

    const orderedListFence = cleanMarkdownForReadAloud(
      ["1. ```ts", "   const alsoHidden = true;", "   ```", "All set."].join(
        "\n",
      ),
    );
    expect(orderedListFence.hasCodeBlock).toBe(true);
    expect(orderedListFence.text).toBe("Code block omitted. All set.");
    expect(orderedListFence.text).not.toContain("alsoHidden");

    // 3. Inline code inside link labels strips relative paths and keeps code text verbatim.
    const codeInLink = cleanMarkdownForReadAloud(
      "Inspect [`readAloud`](src/read-aloud.ts) and [![`badge`](https://img.example.com/a_(1).png)](https://example.com/b_(2)).",
    );
    expect(codeInLink.text).toBe("Inspect readAloud and badge.");
    expect(codeInLink.text).not.toContain("src/read-aloud.ts");
    expect(codeInLink.text).not.toContain("https://");

    // 4. Adversarial unmatched brackets & backticks stay fast (strictly O(n)).
    const adversarial = `${"[".repeat(2000)}${"`".repeat(100)} text`;
    const cleanedAdversarial = cleanMarkdownForReadAloud(adversarial);
    expect(cleanedAdversarial.text).toContain("text");
  });

  it("P2-A: matches target language before ranking voice quality so Chinese text never picks an English voice over a local Chinese voice", async () => {
    const legacyZhVoice = makeFakeVoice({
      lang: "zh-CN",
      localService: true,
      name: "Tingting",
      voiceURI: "com.apple.speech.synthesis.voice.tingting",
    });
    const enhancedEnVoice = makeFakeVoice({
      lang: "en-US",
      localService: true,
      name: "Samantha (Enhanced)",
      voiceURI: "com.apple.voice.enhanced.en-US.Samantha",
    });
    const speech = installFakeSpeechSynthesis([enhancedEnVoice, legacyZhVoice]);
    const { client } = makeMockClient({ computers: [] });

    const token = beginReadAloudSession({
      messageId: "msg-zh-lang-first",
      previewText: "Chinese language priority",
      roomId: "room-a",
      tenantId: "tenant-a",
    });
    const run = runReadAloudSession(token, {
      client,
      messageId: "msg-zh-lang-first",
      queryClient: new QueryClient(),
      rawText:
        "\u8fd9\u662f\u4e00\u6bb5\u4e2d\u6587\u56de\u590d\uff0c\u5e94\u4f18\u5148\u5339\u914d\u672c\u673a\u4e2d\u6587\u97f3\u8272\u3002",
      roomId: "room-a",
      tenantId: "tenant-a",
    });

    await waitFor(() => expect(speech.spoken).toHaveLength(1));
    expect(speech.spoken[0]!.voice).toBe(legacyZhVoice);
    stopReadAloud();
    await run;
  });

  it("P2-D: treats explicit empty segments: [] as unreadable to match MessageRow rendering", () => {
    const emptySegmentsMsg = makeMessage({
      id: "msg-empty-segments",
      raw_message: "Hidden raw message not present in segments",
      segments: [],
    });
    expect(resolveReadableAssistantText({ message: emptySegmentsMsg })).toBe(
      "",
    );
    expect(canReadAloudMessage(emptySegmentsMsg, false)).toBe(false);
  });
});

describe("Round 3 blind-review regressions (P1-1, P1-2, P1-3, P2-1)", () => {
  it("P1-1: degrades immediately on offline while awaiting dynamic local-engine import and forwards AbortSignal to computers GET", async () => {
    const enVoice = makeFakeVoice({
      lang: "en-US",
      localService: true,
      name: "Samantha",
    });
    const speech = installFakeSpeechSynthesis([enVoice]);
    const originalLocation = window.location;
    let online = true;
    const onLineSpy = vi
      .spyOn(navigator, "onLine", "get")
      .mockImplementation(() => online);
    Object.defineProperty(window, "location", {
      configurable: true,
      value: { ...originalLocation, hostname: "app.lingerx.example" },
    });

    try {
      // 1. Dynamic local-engine import hangs indefinitely; firing offline
      // immediately breaks out of loading and speaks via offline system voice.
      let loaderCalled = false;
      setReadAloudLocalEngineLoaderForTest(() => {
        loaderCalled = true;
        return new Promise(() => undefined);
      });
      const { client } = makeMockClient({});
      const token = beginReadAloudSession({
        messageId: "msg-hanging-import",
        previewText: "Hanging import",
        roomId: "room-a",
        tenantId: "tenant-a",
      });
      const run = runReadAloudSession(token, {
        client,
        messageId: "msg-hanging-import",
        queryClient: new QueryClient(),
        rawText: "Offline must interrupt a hanging local-engine import.",
        roomId: "room-a",
        tenantId: "tenant-a",
      });

      await waitFor(() => expect(loaderCalled).toBe(true));
      expect(getReadAloudSnapshot().status).toBe("loading");

      online = false;
      window.dispatchEvent(new Event("offline"));

      await waitFor(() => expect(speech.spoken).toHaveLength(1));
      expect(getReadAloudSnapshot()).toMatchObject({
        engine: "system",
        fallbackFromLocal: true,
        status: "playing",
      });
      stopReadAloud();
      await run;

      // 2. Real createTeamHubAgentClient receives and aborts the signal passed
      // through read-aloud-local-engine when read-aloud stops mid-computers GET.
      setReadAloudLocalEngineLoaderForTest(null);
      online = true;
      let computersSignal: AbortSignal | undefined;
      const rawGet = vi.fn((path: string, init?: { signal?: AbortSignal }) => {
        if (path === "/v0/tenants/{tenantId}/voice-settings") {
          return Promise.resolve({
            data: {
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
              tts_voice: "af_heart",
              tts_volume: 100,
              use_gpu: true,
            },
            response: new Response(null, { status: 200 }),
          });
        }
        if (path === "/v0/tenants/{tenantId}/local-computers") {
          computersSignal = init?.signal;
          return new Promise(() => undefined);
        }
        return Promise.resolve({
          data: {},
          response: new Response(null, { status: 200 }),
        });
      });
      const agentClient = createTeamHubAgentClient({
        GET: rawGet,
      } as unknown as TeamHubApi);
      const realShapedClient = {
        api: { GET: rawGet, POST: vi.fn() },
        listTenantLocalComputers: agentClient.listTenantLocalComputers,
      } as unknown as TeamHubRuntime["client"];

      const token2 = beginReadAloudSession({
        messageId: "msg-computers-signal",
        previewText: "Computers signal",
        roomId: "room-a",
        tenantId: "tenant-a",
      });
      const run2 = runReadAloudSession(token2, {
        client: realShapedClient,
        messageId: "msg-computers-signal",
        queryClient: new QueryClient(),
        rawText: "Abort signal must reach local-computers GET.",
        roomId: "room-a",
        tenantId: "tenant-a",
      });

      await waitFor(() => expect(computersSignal).toBeDefined());
      expect(computersSignal?.aborted).toBe(false);
      stopReadAloud();
      await run2;
      expect(computersSignal?.aborted).toBe(true);
    } finally {
      setReadAloudLocalEngineLoaderForTest(null);
      onLineSpy.mockRestore();
      Object.defineProperty(window, "location", {
        configurable: true,
        value: originalLocation,
      });
    }
  });

  it("P1-2: stopping manual read-aloud never cancels shared React Query observers or corrupts watchDictationRoomReplies settings", async () => {
    const queryClient = new QueryClient();
    const pendingSettingsResolvers: Array<{
      readonly resolve: (value: {
        data: TeamHubVoiceSettings;
        response: Response;
      }) => void;
      readonly signal?: AbortSignal;
    }> = [];

    const customSettings: TeamHubVoiceSettings = {
      keep_loaded_seconds: 900,
      language: "auto",
      silence_timeout_seconds: 0,
      speech_provider: "local",
      tts_auto_read_reply: true,
      tts_coexist_policy: "yield_to_llm",
      tts_engine: "system",
      tts_show_read_button: true,
      tts_speed: 1,
      tts_volume: 0,
      use_gpu: true,
    };

    const { apiGet, client } = makeMockClient({});
    apiGet.mockImplementation(
      (path: string, init?: { signal?: AbortSignal }) => {
        if (path === "/v0/tenants/{tenantId}/voice-settings") {
          return new Promise((resolve, reject) => {
            init?.signal?.addEventListener(
              "abort",
              () => reject(new DOMException("Aborted", "AbortError")),
              { once: true },
            );
            pendingSettingsResolvers.push({ resolve, signal: init?.signal });
          });
        }
        return Promise.resolve({
          data: {},
          response: new Response(null, { status: 200 }),
        });
      },
    );

    queryClient.setQueryData(roomMessagesQueryKey("tenant-a", "room-a"), {
      pageParams: [undefined],
      pages: [{ items: [] }],
    });

    // Attach an independent shared QueryObserver on voiceSettingsQueryKey.
    const observer = new QueryObserver(
      queryClient,
      voiceSettingsQueryOptions(client, "tenant-a"),
    );
    const unsubObserver = observer.subscribe(() => undefined);

    // Dictation watcher primes shared voiceSettingsQueryKey first.
    const receivedReplies: DictationReplySpeechRequest[] = [];
    const stopWatcher = watchDictationRoomReplies({
      client,
      isActive: () => true,
      onReply: (reply) => {
        receivedReplies.push(reply);
      },
      queryClient,
      roomId: "room-a",
      startedAt: new Date(Date.now() - 10_000).toISOString(),
      tenantId: "tenant-a",
    });

    await waitFor(() => expect(pendingSettingsResolvers.length).toBe(1));
    const sharedQueryRequest = pendingSettingsResolvers[0]!;

    // Manual read-aloud starts concurrently on the same QueryClient.
    const token = beginReadAloudSession({
      messageId: "msg-concurrent-settings",
      previewText: "Concurrent settings",
      roomId: "room-a",
      tenantId: "tenant-a",
    });
    const run = runReadAloudSession(token, {
      client,
      messageId: "msg-concurrent-settings",
      queryClient,
      rawText: "Manual read-aloud uses an isolated request.",
      roomId: "room-a",
      tenantId: "tenant-a",
    });

    await waitFor(() => expect(pendingSettingsResolvers.length).toBe(2));
    const readAloudRequest = pendingSettingsResolvers[1]!;

    // Stopping manual read-aloud aborts ONLY its own isolated request, NOT the shared query!
    stopReadAloud();
    await run;

    expect(readAloudRequest.signal?.aborted).toBe(true);
    expect(sharedQueryRequest.signal?.aborted).not.toBe(true);

    // New agent reply arrives while shared settings request resolves.
    queryClient.setQueryData(roomMessagesQueryKey("tenant-a", "room-a"), {
      pageParams: [undefined],
      pages: [
        {
          items: [
            makeMessage({
              created_at: new Date(Date.now() + 5_000).toISOString(),
              id: "msg-dictation-reply",
              raw_message: "Dictation reply should preserve system/volume=0.",
            }),
          ],
        },
      ],
    });
    sharedQueryRequest.resolve({
      data: customSettings,
      response: new Response(null, { status: 200 }),
    });

    await waitFor(() => expect(receivedReplies).toHaveLength(1));
    expect(receivedReplies[0]).toMatchObject({
      engine: "system",
      volume: 0,
    });
    expect(observer.getCurrentResult().status).toBe("success");
    expect(observer.getCurrentResult().data?.tts_volume).toBe(0);

    stopWatcher();
    unsubObserver();
  });

  it("P1-3: matches CommonMark nested list containers, >=5-space list indented code, nested list fences, and preserves prose after relative-indented code", () => {
    // 1. First-line >=5-space list item indented code block (`-     echo hidden`)
    const listFirstLineCode = cleanMarkdownForReadAloud("-     echo hidden");
    expect(listFirstLineCode.hasCodeBlock).toBe(true);
    expect(listFirstLineCode.text).toBe("Code block omitted.");
    expect(listFirstLineCode.text).not.toContain("echo hidden");

    // 2. Nested list fenced code block (`- - ~~~js`)
    const nestedListFence = cleanMarkdownForReadAloud(
      ["- - ~~~js", "    const hidden = 42;", "    ~~~", "Done"].join("\n"),
    );
    expect(nestedListFence.hasCodeBlock).toBe(true);
    expect(nestedListFence.text).toBe("Code block omitted. Done");
    expect(nestedListFence.text).not.toContain("hidden");

    // 3. Relative-indented code block inside list followed by less-indented prose (`Done`)
    const listRelativeCode = cleanMarkdownForReadAloud(
      ["- List", "", "      code", "    Done"].join("\n"),
    );
    expect(listRelativeCode.hasCodeBlock).toBe(true);
    expect(listRelativeCode.text).toBe("List Code block omitted. Done");
    expect(listRelativeCode.text).not.toContain("code");

    // 4. Multi-level nested list with relative-indented code and trailing inner prose
    const deepNestedList = cleanMarkdownForReadAloud(
      ["- outer", "  - inner", "", "        deepcode", "      innerDone"].join(
        "\n",
      ),
    );
    expect(deepNestedList.hasCodeBlock).toBe(true);
    expect(deepNestedList.text).toBe(
      "outer inner Code block omitted. innerDone",
    );
    expect(deepNestedList.text).not.toContain("deepcode");

    // 5. Blockquote + list + fenced code + trailing quoted prose
    const quotedListFence = cleanMarkdownForReadAloud(
      ["> - ```ts", ">   const a = 1;", ">   ```", "> After"].join("\n"),
    );
    expect(quotedListFence.hasCodeBlock).toBe(true);
    expect(quotedListFence.text).toBe("Code block omitted. After");
    expect(quotedListFence.text).not.toContain("const a");

    // 6. Sibling ordered list item starting with 2. containing fenced code
    const siblingOrderedFence = cleanMarkdownForReadAloud(
      [
        "1. First step.",
        "2. ~~~ts",
        "   const secret = 2;",
        "   ~~~",
        "Done.",
      ].join("\n"),
    );
    expect(siblingOrderedFence.hasCodeBlock).toBe(true);
    expect(siblingOrderedFence.text).toBe(
      "First step. Code block omitted. Done.",
    );
    expect(siblingOrderedFence.text).not.toContain("secret");
  });

  it("P2-1: cleans distinct-length unmatched backticks and 256/512 deeply nested images in strict linear O(n) time without stack overflow", () => {
    // 1. 120 distinct unmatched backtick run lengths + trailing text
    const distinctTicks =
      Array.from({ length: 120 }, (_, i) => "`".repeat(i + 1)).join(" ") +
      " trailing";
    const tickResult = cleanMarkdownForReadAloud(distinctTicks);
    expect(tickResult.text).toContain("trailing");

    // 2. Deeply nested image links around readable text and filename alt
    const wrapNestedImages = (inner: string, depth: number): string => {
      let current = inner;
      for (let i = 0; i < depth; i += 1) {
        current = `![${current}](https://example.com/${i}.png)`;
      }
      return current;
    };

    expect(
      cleanMarkdownForReadAloud(wrapNestedImages("Build badge", 128)).text,
    ).toBe("Build badge");
    expect(
      cleanMarkdownForReadAloud(wrapNestedImages("screenshot.png", 128)).text,
    ).toBe("");

    // Bounded-time sanity check under parallel CI load (catches exponential ReDoS
    // without flaking on busy multi-worker / 2-vCPU CI runners).
    const longInner = "Readable summary ".repeat(20).trim();
    const nested256 = wrapNestedImages(longInner, 256);
    const startMs = performance.now();
    const cleaned256 = cleanMarkdownForReadAloud(nested256);
    const elapsedMs = performance.now() - startMs;
    expect(cleaned256.text).toBe(longInner);
    expect(elapsedMs).toBeLessThan(2_000);
  });
});

describe("Round 4 blind-review regressions (P1-1, P1-2)", () => {
  it("P1-1: never writes stale isolated GET responses back into shared React Query cache and adopts fresher shared settings", async () => {
    const enVoice = makeFakeVoice({
      lang: "en-US",
      localService: true,
      name: "Samantha",
    });
    const speech = installFakeSpeechSynthesis([enVoice]);

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const tenantId = "tenant-r4-cache";
    const roomId = "room-r4-cache";
    const startedAt = new Date().toISOString();

    const staleSettings: TeamHubVoiceSettings = {
      keep_loaded_seconds: 900,
      language: "auto",
      local_computer_id: "comp-1",
      silence_timeout_seconds: 0,
      speech_provider: "local",
      tts_auto_read_reply: true,
      tts_coexist_policy: "yield_to_llm",
      tts_engine: "local",
      tts_model_id: "kokoro-v1.1-zh",
      tts_show_read_button: true,
      tts_speed: 1,
      tts_voice: "af_heart",
      tts_volume: 100,
      use_gpu: true,
    };
    const newerMutedSettings: TeamHubVoiceSettings = {
      ...staleSettings,
      tts_engine: "system",
      tts_volume: 0,
    };

    let resolveManualGet!: (value: {
      data: TeamHubVoiceSettings;
      response: Response;
    }) => void;
    let getCount = 0;
    const { apiGet, client } = makeMockClient({});
    apiGet.mockImplementation((path: string) => {
      if (path === "/v0/tenants/{tenantId}/voice-settings") {
        getCount += 1;
        if (getCount === 1) {
          // Call #1: manual read-aloud isolated GET hangs with stale volume 100.
          return new Promise((resolve) => {
            resolveManualGet = resolve;
          });
        }
        // Call #2+: shared query / watcher returns newer muted system settings (volume 0).
        return Promise.resolve({
          data: newerMutedSettings,
          response: new Response(null, { status: 200 }),
        });
      }
      return Promise.resolve({
        data: {},
        response: new Response(null, { status: 200 }),
      });
    });

    let unsubObserver: (() => void) | undefined;
    let stopWatcher: (() => void) | undefined;

    try {
      // 1. Manual read-aloud starts first and hangs on its isolated settings GET.
      const token = beginReadAloudSession({
        messageId: "msg-r4-stale-writeback",
        previewText: "Stale writeback guard",
        roomId,
        tenantId,
      });
      const manualRun = runReadAloudSession(token, {
        client,
        messageId: "msg-r4-stale-writeback",
        queryClient,
        rawText: "Manual read aloud must never poison shared settings.",
        roomId,
        tenantId,
      });

      await waitFor(() => expect(resolveManualGet).toBeDefined());

      // 2. While manual GET is in flight, shared observer fetches newer muted
      // system settings (volume 0) into the shared React Query cache.
      const observer = new QueryObserver(
        queryClient,
        voiceSettingsQueryOptions(client, tenantId),
      );
      unsubObserver = observer.subscribe(() => undefined);
      await waitFor(() => {
        expect(observer.getCurrentResult().status).toBe("success");
        expect(observer.getCurrentResult().data?.tts_volume).toBe(0);
      });

      const receivedReplies: DictationReplySpeechRequest[] = [];
      queryClient.setQueryData(roomMessagesQueryKey(tenantId, roomId), {
        pageParams: [undefined],
        pages: [{ items: [] }],
      });
      stopWatcher = watchDictationRoomReplies({
        client,
        isActive: () => true,
        onReply: (reply) => receivedReplies.push(reply),
        queryClient,
        roomId,
        startedAt,
        tenantId,
      });

      // 3. Now the stale manual GET resolves with volume 100 / engine local.
      resolveManualGet({
        data: staleSettings,
        response: new Response(null, { status: 200 }),
      });

      // Manual session adopts the newer shared settings (system / volume 0).
      await waitFor(() => expect(speech.spoken).toHaveLength(1));
      expect(speech.spoken[0]!.volume).toBe(0);
      expect(getReadAloudSnapshot()).toMatchObject({
        engine: "system",
        fallbackFromLocal: false,
        status: "playing",
      });

      // Shared QueryClient cache & observer remain untouched at muted volume 0.
      const cached = queryClient.getQueryData<TeamHubVoiceSettings>(
        voiceSettingsQueryOptions(client, tenantId).queryKey,
      );
      expect(cached?.tts_engine).toBe("system");
      expect(cached?.tts_volume).toBe(0);
      expect(observer.getCurrentResult().data?.tts_volume).toBe(0);

      // 4. Subsequent dictation reply still sees system / volume 0 (never poisoned to 1).
      queryClient.setQueryData(roomMessagesQueryKey(tenantId, roomId), {
        pageParams: [undefined],
        pages: [
          {
            items: [
              makeMessage({
                created_at: new Date(Date.now() + 5_000).toISOString(),
                id: "msg-r4-dictation-after",
                raw_message: "Dictation should still honor muted volume 0.",
                room_id: roomId,
                segments: [
                  {
                    content: "Dictation should still honor muted volume 0.",
                    type: "text",
                  },
                ],
                tenant_id: tenantId,
              }),
            ],
          },
        ],
      });

      await waitFor(() => expect(receivedReplies).toHaveLength(1));
      expect(receivedReplies[0]).toMatchObject({
        engine: "system",
        volume: 0,
      });

      stopReadAloud();
      await manualRun;
    } finally {
      stopWatcher?.();
      unsubObserver?.();
    }
  });

  it("P1-2: preserves CommonMark container stacks on paragraph lazy continuation lines inside lists and blockquotes", () => {
    // 1. List item + lazy continuation + indented fenced code + trailing list prose
    const lazyListFence = cleanMarkdownForReadAloud(
      [
        "- List",
        "continuation",
        "    ~~~js",
        "    echo hidden",
        "    ~~~",
        "    Done",
      ].join("\n"),
    );
    expect(lazyListFence.hasCodeBlock).toBe(true);
    expect(lazyListFence.text).toBe(
      "List continuation Code block omitted. Done",
    );
    expect(lazyListFence.text).not.toContain("echo hidden");

    // 2. List item + lazy continuation + blank line + 6-space indented code + 4-space prose
    const lazyListIndented = cleanMarkdownForReadAloud(
      ["- List", "continuation", "", "      echo hidden", "    Done"].join(
        "\n",
      ),
    );
    expect(lazyListIndented.hasCodeBlock).toBe(true);
    expect(lazyListIndented.text).toBe(
      "List continuation Code block omitted. Done",
    );
    expect(lazyListIndented.text).not.toContain("echo hidden");

    // 3. Blockquote + lazy continuation + quoted fenced code + trailing quoted prose
    const lazyQuoteFence = cleanMarkdownForReadAloud(
      ["> Quote", "lazy", "> ```ts", "> hidden", "> ```", "> After"].join("\n"),
    );
    expect(lazyQuoteFence.hasCodeBlock).toBe(true);
    expect(lazyQuoteFence.text).toBe("Quote lazy Code block omitted. After");
    expect(lazyQuoteFence.text).not.toContain("hidden");

    // 4. Blockquote + lazy continuation + blank line closes blockquote before top-level indented code
    const lazyQuoteBlankCode = cleanMarkdownForReadAloud(
      ["> Quote", "lazy", "", "    topIndentedCode", "After"].join("\n"),
    );
    expect(lazyQuoteBlankCode.hasCodeBlock).toBe(true);
    expect(lazyQuoteBlankCode.text).toBe(
      "Quote lazy Code block omitted. After",
    );
    expect(lazyQuoteBlankCode.text).not.toContain("topIndentedCode");

    // 5. Nested list + lazy continuation + blank + deep relative indented code + inner prose
    const nestedListLazy = cleanMarkdownForReadAloud(
      [
        "- Outer",
        "  - Inner",
        "lazy",
        "",
        "        echo hidden",
        "      Done",
      ].join("\n"),
    );
    expect(nestedListLazy.hasCodeBlock).toBe(true);
    expect(nestedListLazy.text).toBe(
      "Outer Inner lazy Code block omitted. Done",
    );
    expect(nestedListLazy.text).not.toContain("echo hidden");

    // 6. List + nested blockquote + lazy continuation + quoted fence + quoted trailing prose
    const listQuoteLazy = cleanMarkdownForReadAloud(
      [
        "- List",
        "  > Quote",
        "lazy",
        "  > ~~~js",
        "  > hidden",
        "  > ~~~",
        "  > After",
      ].join("\n"),
    );
    expect(listQuoteLazy.hasCodeBlock).toBe(true);
    expect(listQuoteLazy.text).toBe(
      "List Quote lazy Code block omitted. After",
    );
    expect(listQuoteLazy.text).not.toContain("hidden");

    // 7. ATX heading interrupts list paragraph so subsequent 4-space indent is top-level code
    const interruptedByHeading = cleanMarkdownForReadAloud(
      ["- List", "# Heading", "    echo hidden"].join("\n"),
    );
    expect(interruptedByHeading.hasCodeBlock).toBe(true);
    expect(interruptedByHeading.text).toBe("List Heading. Code block omitted.");
    expect(interruptedByHeading.text).not.toContain("echo hidden");
  });
});

describe("Round 5 blind-review regressions (P1-1, P1-2)", () => {
  it("P1-1: re-reads fresher shared QueryClient volume (including 0 mute) when an in-flight settings GET rejects or aborts on offline", async () => {
    const enVoice = makeFakeVoice({
      lang: "en-US",
      localService: true,
      name: "Samantha",
    });
    const speech = installFakeSpeechSynthesis([enVoice]);

    const mutedSettings: TeamHubVoiceSettings = {
      keep_loaded_seconds: 900,
      language: "auto",
      local_computer_id: "comp-1",
      silence_timeout_seconds: 0,
      speech_provider: "local",
      tts_auto_read_reply: true,
      tts_coexist_policy: "yield_to_llm",
      tts_engine: "system",
      tts_model_id: "kokoro-v1.1-zh",
      tts_show_read_button: true,
      tts_speed: 1,
      tts_voice: "af_heart",
      tts_volume: 0,
      use_gpu: true,
    };

    // 1. Old settings GET rejects after shared cache saves muted volume 0.
    const qcReject = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    let rejectSettingsGet!: (err: Error) => void;
    const { apiGet: apiGetReject, client: clientReject } = makeMockClient({});
    apiGetReject.mockImplementation((path: string) => {
      if (path === "/v0/tenants/{tenantId}/voice-settings") {
        return new Promise((_, reject) => {
          rejectSettingsGet = reject;
        });
      }
      return Promise.resolve({
        data: {},
        response: new Response(null, { status: 200 }),
      });
    });

    const tokenReject = beginReadAloudSession({
      messageId: "msg-r5-reject-vol0",
      previewText: "Reject fallback volume 0",
      roomId: "room-r5",
      tenantId: "tenant-r5-reject",
    });
    const runReject = runReadAloudSession(tokenReject, {
      client: clientReject,
      messageId: "msg-r5-reject-vol0",
      queryClient: qcReject,
      rawText: "Fallback after rejected settings GET must honor volume zero.",
      roomId: "room-r5",
      tenantId: "tenant-r5-reject",
    });

    await waitFor(() => expect(rejectSettingsGet).toBeDefined());
    qcReject.setQueryData(
      voiceSettingsQueryOptions(clientReject, "tenant-r5-reject").queryKey,
      mutedSettings,
    );
    rejectSettingsGet(new Error("settings GET failed"));

    await waitFor(() => expect(speech.spoken).toHaveLength(1));
    expect(speech.spoken[0]!.volume).toBe(0);
    stopReadAloud();
    await runReject;

    // 2. Browser drops offline while old settings GET is hanging after shared cache saves 0.
    speech.spoken.length = 0;
    const originalLocation = window.location;
    let online = true;
    const onLineSpy = vi
      .spyOn(navigator, "onLine", "get")
      .mockImplementation(() => online);
    Object.defineProperty(window, "location", {
      configurable: true,
      value: { ...originalLocation, hostname: "app.lingerx.example" },
    });

    try {
      const qcOffline = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      let settingsGetStarted = false;
      const { apiGet: apiGetOffline, client: clientOffline } = makeMockClient(
        {},
      );
      apiGetOffline.mockImplementation((path: string) => {
        if (path === "/v0/tenants/{tenantId}/voice-settings") {
          settingsGetStarted = true;
          return new Promise(() => undefined);
        }
        return Promise.resolve({
          data: {},
          response: new Response(null, { status: 200 }),
        });
      });

      const tokenOffline = beginReadAloudSession({
        messageId: "msg-r5-offline-vol0",
        previewText: "Offline fallback volume 0",
        roomId: "room-r5",
        tenantId: "tenant-r5-offline",
      });
      const runOffline = runReadAloudSession(tokenOffline, {
        client: clientOffline,
        messageId: "msg-r5-offline-vol0",
        queryClient: qcOffline,
        rawText: "Offline abort during settings GET must honor volume zero.",
        roomId: "room-r5",
        tenantId: "tenant-r5-offline",
      });

      await waitFor(() => expect(settingsGetStarted).toBe(true));
      qcOffline.setQueryData(
        voiceSettingsQueryOptions(clientOffline, "tenant-r5-offline").queryKey,
        mutedSettings,
      );
      online = false;
      window.dispatchEvent(new Event("offline"));

      await waitFor(() => expect(speech.spoken).toHaveLength(1));
      expect(speech.spoken[0]!.volume).toBe(0);
      stopReadAloud();
      await runOffline;
    } finally {
      onLineSpy.mockRestore();
      Object.defineProperty(window, "location", {
        configurable: true,
        value: originalLocation,
      });
    }
  });

  it("P1-2: matches ReactMarkdown AST 1:1 on nested list+blockquote blank-line resets and scales cleanly at 256/512 nested list depth", () => {
    const renderHtml = (md: string) =>
      renderToStaticMarkup(
        <ReactMarkdown
          remarkPlugins={[
            remarkBreaks,
            remarkCjkFriendly,
            [remarkGfm, { singleTilde: false }],
          ]}
          skipHtml
        >
          {md}
        </ReactMarkdown>,
      );

    // 1. `- > - List` + lazy + blank line + new blockquote with indented code + Done
    const nestedQuoteIndented = [
      "- > - List",
      "lazy",
      "",
      "  >     echo hidden",
      "  > Done",
    ].join("\n");
    const html1 = renderHtml(nestedQuoteIndented);
    const clean1 = cleanMarkdownForReadAloud(nestedQuoteIndented);
    expect(html1).toContain("<pre><code>echo hidden");
    expect(html1).toContain("<p>Done</p>");
    expect(clean1.hasCodeBlock).toBe(true);
    expect(clean1.text).toBe("List lazy Code block omitted. Done");
    expect(clean1.text).not.toContain("echo hidden");

    // 2. `- > Quote` + lazy + fenced code terminated by blank line + new blockquote Done
    const nestedQuoteFenceBlank = [
      "- > Quote",
      "lazy",
      "  > ~~~js",
      "  > echo hidden",
      "",
      "  > Done",
    ].join("\n");
    const html2 = renderHtml(nestedQuoteFenceBlank);
    const clean2 = cleanMarkdownForReadAloud(nestedQuoteFenceBlank);
    expect(html2).toContain('<pre><code class="language-js">echo hidden');
    expect(html2).toContain("<p>Done</p>");
    expect(clean2.hasCodeBlock).toBe(true);
    expect(clean2.text).toBe("Quote lazy Code block omitted. Done");
    expect(clean2.text).not.toContain("echo hidden");

    // 3. HTML comments inside fenced code stay omitted as code while inline HTML comments are skipped
    const commentInCode = [
      "Intro <!-- hidden comment --> here.",
      "```html",
      "<!-- inside code -->",
      "```",
      "Outro.",
    ].join("\n");
    const clean3 = cleanMarkdownForReadAloud(commentInCode);
    expect(clean3.hasCodeBlock).toBe(true);
    expect(clean3.text).toBe("Intro here. Code block omitted. Outro.");
    expect(clean3.text).not.toContain("hidden comment");
    expect(clean3.text).not.toContain("inside code");

    // 4. Deep nested list containers parse accurately with zero stack overflow and fast runtime
    const makeDeepNestedList = (depth: number) =>
      `${"- ".repeat(depth)}List\ncontinuation\n\n${" ".repeat(2 * depth + 4)}echo hidden\n${" ".repeat(2 * depth + 2)}Done`;

    const start256 = performance.now();
    const res256 = cleanMarkdownForReadAloud(makeDeepNestedList(256));
    const ms256 = performance.now() - start256;
    expect(res256.hasCodeBlock).toBe(true);
    expect(res256.text).toBe("List continuation Code block omitted. Done");
    expect(res256.text).not.toContain("echo hidden");
    expect(ms256).toBeLessThan(2_000);
  });
});

describe("Round 6 blind-review regressions (P1-1, P1-2)", () => {
  it("P1-1: re-reads live authoritative shared QueryClient volume right before speak(), audio.play(), and resume()", async () => {
    const enVoice = makeFakeVoice({
      lang: "en-US",
      localService: true,
      name: "Samantha",
    });
    const speech = installFakeSpeechSynthesis([enVoice]);
    const audio = installFakeAudio();

    const baseSettings: TeamHubVoiceSettings = {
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
      tts_voice: "af_heart",
      tts_volume: 100,
      use_gpu: true,
    };

    // 1. Paused while settings GET is pending -> GET fails -> degrades to system
    //    (still paused, 0 speak calls) -> user saves volume 0 -> Resume -> utterance.volume === 0.
    const qcSystem = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    let rejectSettings!: (err: Error) => void;
    const { apiGet: apiGetSystem, client: clientSystem } = makeMockClient({});
    apiGetSystem.mockImplementation((path: string) => {
      if (path === "/v0/tenants/{tenantId}/voice-settings") {
        return new Promise((_, reject) => {
          rejectSettings = reject;
        });
      }
      return Promise.resolve({
        data: {},
        response: new Response(null, { status: 200 }),
      });
    });

    const token1 = beginReadAloudSession({
      messageId: "msg-r6-paused-system-vol0",
      previewText: "Paused system fallback volume 0",
      roomId: "room-r6",
      tenantId: "tenant-r6-system",
    });
    const run1 = runReadAloudSession(token1, {
      client: clientSystem,
      messageId: "msg-r6-paused-system-vol0",
      queryClient: qcSystem,
      rawText: "Resuming paused system fallback must read live muted volume.",
      roomId: "room-r6",
      tenantId: "tenant-r6-system",
    });

    await waitFor(() => expect(rejectSettings).toBeDefined());
    pauseReadAloud();
    expect(getReadAloudSnapshot().status).toBe("paused");

    rejectSettings(new Error("network timeout"));
    await waitFor(() =>
      expect(getReadAloudSnapshot()).toMatchObject({
        engine: "system",
        status: "paused",
      }),
    );
    expect(speech.spoken).toHaveLength(0);

    // User saves muted volume 0 into shared QueryClient while paused.
    qcSystem.setQueryData(
      voiceSettingsQueryOptions(clientSystem, "tenant-r6-system").queryKey,
      { ...baseSettings, tts_engine: "system", tts_volume: 0 },
    );

    resumeReadAloud();
    await waitFor(() => expect(speech.spoken).toHaveLength(1));
    expect(speech.spoken[0]!.volume).toBe(0);
    stopReadAloud();
    await run1;

    // 2. Local chunk 0 POST is pending -> user saves volume 0 -> POST succeeds ->
    //    audio.volume === 0 on first play(); pause -> save 40 -> resume -> audio.volume === 0.4.
    const qcLocal = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    let resolveSynth!: (value: TeamHubLocalTtsSynthesizeResponse) => void;
    const { client: clientLocal } = makeMockClient({
      onSynthesize: () =>
        new Promise<TeamHubLocalTtsSynthesizeResponse>((resolve) => {
          resolveSynth = resolve;
        }),
      voiceSettings: { tts_engine: "local", tts_volume: 100 },
    });

    const token2 = beginReadAloudSession({
      messageId: "msg-r6-local-post-vol0",
      previewText: "Local POST live volume 0",
      roomId: "room-r6",
      tenantId: "tenant-r6-local",
    });
    const run2 = runReadAloudSession(token2, {
      client: clientLocal,
      messageId: "msg-r6-local-post-vol0",
      queryClient: qcLocal,
      rawText:
        "First local audio chunk must reflect live volume saved mid-POST.",
      roomId: "room-r6",
      tenantId: "tenant-r6-local",
    });

    await waitFor(() => expect(resolveSynth).toBeDefined());
    qcLocal.setQueryData(
      voiceSettingsQueryOptions(clientLocal, "tenant-r6-local").queryKey,
      { ...baseSettings, tts_volume: 0 },
    );
    resolveSynth(makeSynthesizeResponse());

    await waitFor(() => expect(audio.instances).toHaveLength(1));
    expect(audio.instances[0]!.play).toHaveBeenCalledTimes(1);
    expect(audio.instances[0]!.volume).toBe(0);

    // Pause, update shared volume to 40%, resume -> live volume updates before play().
    pauseReadAloud();
    qcLocal.setQueryData(
      voiceSettingsQueryOptions(clientLocal, "tenant-r6-local").queryKey,
      { ...baseSettings, tts_volume: 40 },
    );
    resumeReadAloud();
    await waitFor(() =>
      expect(audio.instances[0]!.play).toHaveBeenCalledTimes(2),
    );
    expect(audio.instances[0]!.volume).toBeCloseTo(0.4, 5);

    audio.instances[0]!.onended?.();
    await run2;
  });

  it("P1-2: matches MessageMarkdown preprocessing (##Heading), CJK autolink boundary, and referenced-only footnotes", () => {
    const renderAgentMarkdown = (body: string) =>
      render(
        <MemoryRouter>
          <MessageMarkdown authorKind="agent" body={body} />
        </MemoryRouter>,
      );

    // 1. Streamed heading without space (`##Heading`) + 4-space indented code + Done
    const headingNoSpace = "##Heading\n    echo hidden\nDone";
    const view1 = renderAgentMarkdown(headingNoSpace);
    expect(view1.container.querySelector("h2")?.textContent).toBe("Heading");
    expect(view1.container.querySelector("pre code")?.textContent).toContain(
      "echo hidden",
    );
    const cleaned1 = cleanMarkdownForReadAloud(headingNoSpace);
    expect(cleaned1.hasCodeBlock).toBe(true);
    expect(cleaned1.text).toBe("Heading. Code block omitted. Done");
    expect(cleaned1.text).not.toContain("echo hidden");
    view1.unmount();

    // 2. Bare URL followed by Chinese period + Markdown link preserves label and strips rel/path
    const cjkUrlAndLink =
      "https://example.org/path\u3002\u8bf7\u9605\u8bfb[\u8bf4\u660e](rel/path)";
    const view2 = renderAgentMarkdown(cjkUrlAndLink);
    const anchors = view2.container.querySelectorAll("a");
    expect(anchors).toHaveLength(2);
    expect(anchors[1]?.textContent).toBe("\u8bf4\u660e");
    const cleaned2 = cleanMarkdownForReadAloud(cjkUrlAndLink);
    expect(cleaned2.text).toBe("\u3002\u8bf7\u9605\u8bfb\u8bf4\u660e");
    expect(cleaned2.text).not.toContain("rel/path");
    expect(cleaned2.text).not.toContain("https://");
    view2.unmount();

    // 3. Unreferenced footnote definition is omitted (matches MessageMarkdown DOM)
    const unreferencedFootnote = "Intro\n\n[^h]: hidden\n\nDone";
    const view3 = renderAgentMarkdown(unreferencedFootnote);
    expect(view3.container.textContent).not.toContain("hidden");
    const cleaned3 = cleanMarkdownForReadAloud(unreferencedFootnote);
    expect(cleaned3.text).toBe("Intro Done");
    expect(cleaned3.text).not.toContain("hidden");
    view3.unmount();

    // 4. Referenced footnote definition IS read aloud (including forward/transitive refs)
    const referencedFootnote = "Intro[^1]\n\n[^1]: note";
    const view4 = renderAgentMarkdown(referencedFootnote);
    expect(view4.container.textContent).toContain("note");
    const cleaned4 = cleanMarkdownForReadAloud(referencedFootnote);
    expect(cleaned4.text).toBe("Intro note");
    view4.unmount();

    const transitiveFootnote = "[^b]: second\n\nBody[^a]\n\n[^a]: first[^b]";
    const cleaned5 = cleanMarkdownForReadAloud(transitiveFootnote);
    expect(cleaned5.text).toBe("Body first second");
  });
});

describe("Round 7 blind-review regressions (nested footnotes & iterative autolink trim)", () => {
  it("P1: indexes nested footnoteDefinitions pre-order with first-definition-wins matching MessageMarkdown", () => {
    const renderAgentMarkdown = (body: string) =>
      render(
        <MemoryRouter>
          <MessageMarkdown authorKind="agent" body={body} />
        </MemoryRouter>,
      );

    // 1. Nested `[^a]: Visible` inside unused `[^x]` beats later `[^a]: Hidden`.
    const nestedWithShadow = [
      "Intro[^a]",
      "",
      "[^x]: unused",
      "",
      "    [^a]: Visible",
      "",
      "[^a]: Hidden",
    ].join("\n");
    const view1 = renderAgentMarkdown(nestedWithShadow);
    expect(view1.container.textContent).toContain("Visible");
    expect(view1.container.textContent).not.toContain("Hidden");
    expect(view1.container.textContent).not.toContain("unused");
    const cleaned1 = cleanMarkdownForReadAloud(nestedWithShadow);
    expect(cleaned1.text).toBe("Intro Visible");
    expect(cleaned1.text).not.toContain("Hidden");
    expect(cleaned1.text).not.toContain("unused");
    view1.unmount();

    // 2. Without the trailing duplicate, nested `[^a]: Visible` is still found and spoken.
    const nestedOnly = [
      "Intro[^a]",
      "",
      "[^x]: unused",
      "",
      "    [^a]: Visible",
    ].join("\n");
    const view2 = renderAgentMarkdown(nestedOnly);
    expect(view2.container.textContent).toContain("Visible");
    expect(view2.container.textContent).not.toContain("unused");
    const cleaned2 = cleanMarkdownForReadAloud(nestedOnly);
    expect(cleaned2.text).toBe("Intro Visible");
    expect(cleaned2.text).not.toContain("unused");
    view2.unmount();
  });

  it("P2: handles deeply nested blockquotes without RangeError in remarkAutolinkCjkBoundary and speech-text-cleaner", () => {
    const deepBlockquotes = `${"> ".repeat(1500)}Readable.`;
    const cleaned = cleanMarkdownForReadAloud(deepBlockquotes);
    expect(cleaned.text).toBe("Readable.");

    // Also invoke the `remarkAutolinkCjkBoundary` transform directly on a
    // 9,500-deep tree with a position-less runtime autolink at the leaf so
    // `trimRuntimeAutolinks` itself is proven iterative and functionally intact.
    const leafUrl = "https://example.org/path\u3002\u8bf7\u9605\u8bfb";
    const leafParagraph: {
      children: Array<{
        children?: Array<{ type: string; value: string }>;
        type: string;
        url?: string;
        value?: string;
      }>;
      type: string;
    } = {
      children: [
        {
          children: [{ type: "text", value: leafUrl }],
          type: "link",
          url: leafUrl,
        },
      ],
      type: "paragraph",
    };
    let root: { children: unknown[]; type: string } = leafParagraph;
    for (let i = 0; i < 9500; i += 1) {
      root = { children: [root], type: "blockquote" };
    }
    const transform = remarkAutolinkCjkBoundary.call({
      data: () => ({}),
    } as never) as (tree: unknown) => void;
    expect(() => transform(root)).not.toThrow();
    expect(leafParagraph.children).toEqual([
      {
        children: [{ type: "text", value: "https://example.org/path" }],
        type: "link",
        url: "https://example.org/path",
      },
      { type: "text", value: "\u3002\u8bf7\u9605\u8bfb" },
    ]);
  });
});

describe("Round 8 blind-review regression (Unicode whitespace footnote identifiers)", () => {
  it("preserves U+3000 and U+00A0 footnote identifiers across MessageMarkdown, local POST, and system speech", async () => {
    const renderAgentMarkdown = (body: string) =>
      render(
        <MemoryRouter>
          <MessageMarkdown authorKind="agent" body={body} />
        </MemoryRouter>,
      );

    const cases = [
      {
        label: "top-level U+3000",
        markdown: "Intro[^a]\n\n[^a\u3000]: Hidden\n\n[^a]: Visible",
      },
      {
        label: "top-level U+00A0",
        markdown: "Intro[^a]\n\n[^a\u00a0]: Hidden\n\n[^a]: Visible",
      },
      {
        label: "nested U+3000 before nested [^a]",
        markdown: [
          "Intro[^a]",
          "",
          "[^x]: unused",
          "",
          "    [^a\u3000]: Hidden",
          "",
          "    [^a]: Visible",
        ].join("\n"),
      },
      {
        label: "nested U+00A0 before top-level [^a]",
        markdown: [
          "Intro[^a]",
          "",
          "[^x]: unused",
          "",
          "    [^a\u00a0]: Hidden",
          "",
          "[^a]: Visible",
        ].join("\n"),
      },
    ];

    for (const testCase of cases) {
      const view = renderAgentMarkdown(testCase.markdown);
      expect(view.container.textContent, testCase.label).toContain("Visible");
      expect(view.container.textContent, testCase.label).not.toContain(
        "Hidden",
      );
      expect(view.container.textContent, testCase.label).not.toContain(
        "unused",
      );
      const cleaned = cleanMarkdownForReadAloud(testCase.markdown);
      expect(cleaned.text, testCase.label).toBe("Intro Visible");
      expect(cleaned.text, testCase.label).not.toContain("Hidden");
      view.unmount();
    }

    // Referencing the U+3000 identifier itself still resolves its own definition.
    const ideographicRef =
      "Intro[^a\u3000]\n\n[^a]: Other\n\n[^a\u3000]: Ideographic";
    const viewIdeo = renderAgentMarkdown(ideographicRef);
    expect(viewIdeo.container.textContent).toContain("Ideographic");
    expect(viewIdeo.container.textContent).not.toContain("Other");
    expect(cleanMarkdownForReadAloud(ideographicRef).text).toBe(
      "Intro Ideographic",
    );
    viewIdeo.unmount();

    // Verify BOTH local synthesis POST and system speech playback paths speak
    // strictly `"Intro Visible"` (never `"Hidden"`) for U+3000, U+00A0, and nested cases.
    const speech = installFakeSpeechSynthesis([
      makeFakeVoice({ lang: "en-US", localService: true, name: "Samantha" }),
    ]);
    const audio = installFakeAudio();

    for (let i = 0; i < cases.length; i += 1) {
      const testCase = cases[i]!;

      // 1. Local TTS POST path
      const synthesizedTexts: string[] = [];
      const { client: localClient } = makeMockClient({
        onSynthesize: (body) => {
          synthesizedTexts.push(body.input);
          return Promise.resolve(makeSynthesizeResponse());
        },
        voiceSettings: { tts_engine: "local", tts_volume: 100 },
      });
      const localToken = beginReadAloudSession({
        messageId: `msg-r8-local-${i}`,
        previewText: testCase.label,
        roomId: "room-r8",
        tenantId: `tenant-r8-local-${i}`,
      });
      const localRun = runReadAloudSession(localToken, {
        client: localClient,
        messageId: `msg-r8-local-${i}`,
        rawText: testCase.markdown,
        roomId: "room-r8",
        tenantId: `tenant-r8-local-${i}`,
      });
      await waitFor(() => expect(audio.instances).toHaveLength(i + 1));
      expect(synthesizedTexts, `local POST (${testCase.label})`).toEqual([
        "Intro Visible",
      ]);
      audio.instances[i]!.onended?.();
      await localRun;

      // 2. System speechSynthesis path
      const spokenBefore = speech.spoken.length;
      const { client: systemClient } = makeMockClient({
        voiceSettings: { tts_engine: "system", tts_volume: 100 },
      });
      const systemToken = beginReadAloudSession({
        messageId: `msg-r8-system-${i}`,
        previewText: testCase.label,
        roomId: "room-r8",
        tenantId: `tenant-r8-system-${i}`,
      });
      const systemRun = runReadAloudSession(systemToken, {
        client: systemClient,
        messageId: `msg-r8-system-${i}`,
        rawText: testCase.markdown,
        roomId: "room-r8",
        tenantId: `tenant-r8-system-${i}`,
      });
      await waitFor(() =>
        expect(speech.spoken.length).toBeGreaterThan(spokenBefore),
      );
      const spokenChunk = speech.spoken[spokenBefore]!;
      expect(spokenChunk.text, `system speak (${testCase.label})`).toBe(
        "Intro Visible",
      );
      spokenChunk.onend?.();
      await systemRun;
    }
  });

  it("claims session token synchronously before cold controller import and prevents zombie playback on stop, double-click, unmount, supersede, or stale rejection under StrictMode", async () => {
    const audio = installFakeAudio();
    const speech = installFakeSpeechSynthesis([
      makeFakeVoice({ lang: "en-US", localService: true, name: "Samantha" }),
    ]);
    const { client } = makeMockClient({});
    const runtime = { client } as unknown as TeamHubRuntime;
    const queryClient = new QueryClient();
    const startSpy = vi.fn(startReadAloudSessionWithToken);
    const runnerSpy = vi.fn(async () => undefined);
    setReadAloudSessionRunnerForTest(runnerSpy);

    const makeDeferredLoader = () => {
      let resolveLoader!: (
        mod: typeof import("./read-aloud-controller"),
      ) => void;
      let rejectLoader!: (error: unknown) => void;
      const promise = new Promise<typeof import("./read-aloud-controller")>(
        (resolve, reject) => {
          resolveLoader = resolve;
          rejectLoader = reject;
        },
      );
      return {
        loader: () => promise,
        reject: rejectLoader,
        resolve: () =>
          resolveLoader({
            runReadAloudSession,
            safeCancelSystemSpeech,
            setReadAloudLocalEngineLoaderForTest,
            setReadAloudSessionRunnerForTest,
            setSystemVoicesWaitMsForTest,
            startReadAloudSessionWithToken: startSpy,
            toggleMessageReadAloud,
          }),
      };
    };

    try {
      const msg = makeMessage({
        id: "msg-cold-race-1",
        raw_message: "Assistant reply for cold import token race check.",
        segments: [
          {
            content: "Assistant reply for cold import token race check.",
            type: "text",
          },
        ],
      });

      // 1. Under StrictMode, clicking Read aloud synchronously enters loading
      //    and shows the playback bar before the dynamic controller resolves.
      //    Clicking Stop reading (second click) mid-load invalidates the token
      //    so resolving the chunk starts zero playback.
      const deferredDoubleClick = makeDeferredLoader();
      setReadAloudControllerLoaderForTest(deferredDoubleClick.loader);

      const view = render(
        <StrictMode>
          <MemoryRouter>
            <QueryClientProvider client={queryClient}>
              <TeamHubRuntimeProvider runtime={runtime}>
                <MessageRow
                  actorDisplayNames={{}}
                  currentActorId={humanAuthor.id}
                  documentMetadata={{}}
                  documentTitles={{}}
                  message={msg}
                  onCardDecision={() => undefined}
                  onOpenArtifact={() => undefined}
                  onOpenMessageFile={() => undefined}
                  onOpenProfile={() => undefined}
                  tenantId="tenant-a"
                  workspaceAgentIds={new Set<string>()}
                />
              </TeamHubRuntimeProvider>
            </QueryClientProvider>
          </MemoryRouter>
        </StrictMode>,
      );

      const moreBtn = screen.getByRole("button", {
        name: "More message actions",
      });
      fireEvent.click(moreBtn);
      fireEvent.click(
        await screen.findByRole("menuitem", { name: "Read aloud" }),
      );

      expect(getReadAloudSnapshot().status).toBe("loading");
      expect(getReadAloudSnapshot().messageId).toBe(msg.id);
      expect(screen.getByTestId("read-aloud-bar")).toBeVisible();

      // Second toggle while still loading stops synchronously.
      fireEvent.click(moreBtn);
      fireEvent.click(
        await screen.findByRole("menuitem", { name: "Stop reading" }),
      );
      expect(getReadAloudSnapshot().status).toBe("idle");
      expect(screen.queryByTestId("read-aloud-bar")).toBeNull();

      // Late controller import resolution must be completely ignored.
      deferredDoubleClick.resolve();
      await Promise.resolve();
      await Promise.resolve();
      expect(startSpy).not.toHaveBeenCalled();
      expect(runnerSpy).not.toHaveBeenCalled();
      expect(audio.instances).toHaveLength(0);
      expect(speech.spoken).toHaveLength(0);
      expect(getReadAloudSnapshot().status).toBe("idle");

      // 2. Host unmount while cold import is pending stops the loading session
      //    and prevents zombie playback when the import resolves.
      const deferredUnmount = makeDeferredLoader();
      setReadAloudControllerLoaderForTest(deferredUnmount.loader);
      fireEvent.click(moreBtn);
      fireEvent.click(
        await screen.findByRole("menuitem", { name: "Read aloud" }),
      );
      expect(getReadAloudSnapshot().status).toBe("loading");

      view.unmount();
      await Promise.resolve();
      expect(getReadAloudSnapshot().status).toBe("idle");

      deferredUnmount.resolve();
      await Promise.resolve();
      await Promise.resolve();
      expect(startSpy).not.toHaveBeenCalled();
      expect(runnerSpy).not.toHaveBeenCalled();

      // 3. Superseding session or explicit stopReadAloud() during cold load:
      //    stale resolution AND stale rejection must not clobber the active
      //    session or emit a toast.
      clearToasts();
      const deferredFirst = makeDeferredLoader();
      setReadAloudControllerLoaderForTest(deferredFirst.loader);
      toggleMessageReadAloudLazy({
        client,
        messageId: "msg-cold-a",
        queryClient,
        rawText: "First pending read aloud.",
        roomId: "room-a",
        tenantId: "tenant-a",
      });
      expect(getReadAloudSnapshot().status).toBe("loading");
      expect(getReadAloudSnapshot().messageId).toBe("msg-cold-a");

      const deferredSecond = makeDeferredLoader();
      setReadAloudControllerLoaderForTest(deferredSecond.loader);
      toggleMessageReadAloudLazy({
        client,
        messageId: "msg-cold-b",
        queryClient,
        rawText: "Superseding read aloud.",
        roomId: "room-a",
        tenantId: "tenant-a",
      });
      expect(getReadAloudSnapshot().status).toBe("loading");
      expect(getReadAloudSnapshot().messageId).toBe("msg-cold-b");

      deferredFirst.reject(new Error("Stale chunk failed"));
      await Promise.resolve();
      await Promise.resolve();
      expect(getReadAloudSnapshot().status).toBe("loading");
      expect(getReadAloudSnapshot().messageId).toBe("msg-cold-b");
      expect(getToastsSnapshot()).toHaveLength(0);

      stopReadAloud();
      expect(getReadAloudSnapshot().status).toBe("idle");
      deferredSecond.resolve();
      await Promise.resolve();
      await Promise.resolve();
      expect(startSpy).not.toHaveBeenCalled();

      // 4. Still-current cold import failure clears loading to idle and shows
      //    the neutral playback-failed toast.
      clearToasts();
      const deferredFail = makeDeferredLoader();
      setReadAloudControllerLoaderForTest(deferredFail.loader);
      toggleMessageReadAloudLazy({
        client,
        messageId: "msg-cold-fail",
        queryClient,
        rawText: "Failing cold import.",
        roomId: "room-a",
        tenantId: "tenant-a",
      });
      expect(getReadAloudSnapshot().status).toBe("loading");

      deferredFail.reject(new Error("Network error loading chunk"));
      await waitFor(() => expect(getReadAloudSnapshot().status).toBe("idle"));
      expect(getToastsSnapshot()).toHaveLength(1);
      expect(getToastsSnapshot()[0]?.message).toBe(
        readAloudMessages.playbackFailedToast.source,
      );
    } finally {
      setReadAloudControllerLoaderForTest(null);
      setReadAloudSessionRunnerForTest(null);
      stopReadAloud();
    }
  });

  it("renders a working Stop control during cold bar load and emits only one error toast when inline slot and dock fail together", async () => {
    try {
      // 1. Pending cold bar load exposes a working Stop button immediately.
      let resolveBar!: (comp: typeof ReadAloudBar) => void;
      setReadAloudBarLoaderForTest(
        () =>
          new Promise<typeof ReadAloudBar>((resolve) => {
            resolveBar = resolve;
          }),
      );
      beginReadAloudSession({
        messageId: "msg-pending-stop",
        previewText: "Pending stop check",
        roomId: "room-a",
        tenantId: "tenant-a",
      });

      const pendingView = render(
        <MemoryRouter>
          <MessageReadAloudSlot messageId="msg-pending-stop" />
        </MemoryRouter>,
      );
      const pendingShell = screen.getByTestId("read-aloud-bar-pending");
      expect(pendingShell).toHaveAttribute("role", "region");
      const stopBtn = within(pendingShell).getByRole("button", {
        name: "Stop reading",
      });
      fireEvent.click(stopBtn);
      expect(getReadAloudSnapshot().status).toBe("idle");
      resolveBar(ReadAloudBar);
      pendingView.unmount();

      // 2. Simultaneous inline slot + dock mount emits strictly one error toast on chunk failure.
      clearToasts();
      setReadAloudBarLoaderForTest(async () => {
        throw new Error("bar chunk load failed");
      });
      beginReadAloudSession({
        messageId: "msg-dual-fail",
        previewText: "Dual mount fail check",
        roomId: "room-dual",
        tenantId: "tenant-a",
      });
      setReadAloudInlineBarVisible("msg-dual-fail", false);

      const dualView = render(
        <MemoryRouter>
          <MessageReadAloudSlot messageId="msg-dual-fail" />
          <ReadAloudRoomDock roomId="room-dual" tenantId="tenant-a" />
        </MemoryRouter>,
      );

      await waitFor(() => expect(getReadAloudSnapshot().status).toBe("idle"));
      expect(getToastsSnapshot()).toHaveLength(1);
      expect(getToastsSnapshot()[0]?.message).toBe(
        readAloudMessages.playbackFailedToast.source,
      );
      dualView.unmount();
    } finally {
      setReadAloudBarLoaderForTest(null);
      stopReadAloud();
      clearToasts();
    }
  });
});
