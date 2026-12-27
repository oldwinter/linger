// @vitest-environment jsdom
import { QueryClient } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { clearToasts, getToastsSnapshot } from "@/components/ui/toast-store";
import { roomMessagesQueryKey } from "@/features/rooms/room-queries";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import type { TeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubVoiceLiveRuntimeEvent } from "@/features/teamhub/teamhub-types";
import { voiceSettingsQueryKey } from "@/features/voice-settings/voice-settings-query-keys";
import type { VoiceModeEvent } from "./voice-mode-controller";
import type {
  VoiceModeRoomBinding,
  VoiceModeSession,
} from "./voice-mode-session";
import {
  clearAllLocalQueuedPrompts,
  enqueueLocalQueueItem,
} from "../model-recovery-lingerx/local-queue-storage";
import {
  createVoiceModeSessionEngine,
  voiceModeExitCeilingMs,
} from "./voice-mode-session-engine";
import {
  clearAllVoiceCallSummaries,
  getRoomVoiceCallSummaries,
} from "./voice-call-summary-store";
import {
  runReadAloudSession,
  setSystemVoicesWaitMsForTest,
} from "../../read-aloud-lingerx/read-aloud-controller";
import { setOpenVoiceLiveForTest } from "./live/voice-live-transport";
import { setVoiceRoomSenderForTest } from "./voice-mode-room-sender";
import { setOpenVoiceModeForTest } from "./voice-mode-transport";
import {
  beginReadAloudSession,
  getReadAloudSnapshot,
  resetReadAloudStoreForTest,
  stopReadAloud,
} from "../../read-aloud-lingerx/read-aloud-store";

interface Opened {
  receive: (event: VoiceModeEvent) => void;
  runtime?: (event: TeamHubVoiceLiveRuntimeEvent) => void;
  fail: (error: unknown) => void;
  onSilenceChange?: (silent: boolean) => void;
  microphone?: (microphone: {
    setMuted: (muted: boolean) => Promise<void>;
  }) => void;
  onConnection?: (connection: unknown) => void;
  channel?: (connection: unknown) => void;
  providerReady?: (ready: boolean) => void;
}

const live = {
  failToOpen: false,
  providerReady: true,
  opened: undefined as undefined | Opened,
  connection: {
    voiceSessionId: "live-session",
    active: vi.fn(() => true),
    send: vi.fn(),
    setSoundOff: vi.fn(),
    setMuted: vi.fn(async () => undefined),
    commit: async () => undefined,
    close: vi.fn(async () => undefined),
  },
};
const dictation = {
  opened: undefined as undefined | Opened,
  open: vi.fn(),
  close: vi.fn(async () => undefined),
  setMuted: vi.fn(async (_muted: boolean) => undefined),
  setSoundOff: vi.fn(),
  speakReply: vi.fn(),
  cancelReplySpeech: vi.fn(),
};
const sender = {
  keepUnsentVoiceText: vi.fn(),
  sendVoiceTurnToRoom: vi.fn<(input: unknown) => Promise<void>>(
    async () => undefined,
  ),
};

beforeEach(() => {
  setSystemVoicesWaitMsForTest(0);
  setOpenVoiceLiveForTest((async (input: Opened) => {
    live.opened = input;
    if (live.failToOpen) throw new Error("LIVE_UNAVAILABLE");
    input.channel?.(live.connection);
    input.providerReady?.(live.providerReady);
    return live.connection;
  }) as unknown as Parameters<typeof setOpenVoiceLiveForTest>[0]);
  setOpenVoiceModeForTest((async (input: Opened) => {
    dictation.opened = input;
    dictation.open();
    const conn = {
      close: dictation.close,
      commit: async () => undefined,
      setMuted: dictation.setMuted,
      setSoundOff: dictation.setSoundOff,
      speakReply: dictation.speakReply,
      cancelReplySpeech: dictation.cancelReplySpeech,
    };
    input.onConnection?.(conn);
    return conn;
  }) as unknown as Parameters<typeof setOpenVoiceModeForTest>[0]);
  setVoiceRoomSenderForTest({
    keepUnsentVoiceText: sender.keepUnsentVoiceText,
    sendVoiceTurnToRoom: sender.sendVoiceTurnToRoom,
  });
});

const target = {
  accountId: "account-1",
  roomId: "room-voice",
  roomName: "Codex",
  tenantId: "tenant-northstar",
};
const prefix = { body: "", documentReferences: [], mentions: [] };

function start() {
  let session: VoiceModeSession | undefined;
  const engine = createVoiceModeSessionEngine({
    bindings: new Map(),
    deps: () => ({
      hardware: null,
      queryClient: undefined,
      runtime: {
        client: {},
        composition: { kind: "plain" },
      } as unknown as TeamHubRuntime,
    }),
    publish: (next) => {
      session = next;
    },
    publishLevel: vi.fn(),
  });
  engine.start(target, prefix, { dictation: true, live: true });
  return { engine, session: () => session };
}

afterEach(() => {
  vi.clearAllMocks();
  clearAllVoiceCallSummaries();
  live.failToOpen = false;
  live.opened = undefined;
  live.providerReady = true;
  dictation.opened = undefined;
  live.connection.active.mockReturnValue(true);
});

describe("Voice Mode session engine live mode", () => {
  it("falls back to dictation when the live session cannot open", async () => {
    live.failToOpen = true;
    const { engine, session } = start();
    await vi.waitFor(() => expect(dictation.open).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(session()?.state.status).toBe("listening"));
    expect(session()?.live).toBeUndefined();
    engine.dispose();
  });

  it("falls back once the live session fails, keeping unsent words and sending them once", async () => {
    const { engine, session } = start();
    await vi.waitFor(() => expect(session()?.state.status).toBe("listening"));
    expect(session()?.live).toEqual({
      soundOff: false,
      thinking: false,
      transcript: [],
      waking: false,
    });

    live.opened!.receive({
      kind: "partial",
      text: "Not done yet",
      endOffsetMs: 1,
    });
    // Heard, but the live session dies before its verdict reaches it.
    live.connection.active.mockReturnValue(false);
    live.opened!.receive({
      kind: "turn",
      id: "lt_1",
      text: "Summarize it for me",
      endOffsetMs: 2,
    });
    live.opened!.receive({ kind: "partial", text: "Going on", endOffsetMs: 3 });
    live.opened!.fail(new Error("session_failure"));

    await vi.waitFor(() => expect(dictation.open).toHaveBeenCalledOnce());
    expect(live.connection.close).toHaveBeenCalled();
    expect(session()?.live).toBeUndefined();
    await vi.waitFor(() =>
      expect(sender.sendVoiceTurnToRoom).toHaveBeenCalledOnce(),
    );
    // An ordinary Message the Agent answers: no live marker.
    expect(sender.sendVoiceTurnToRoom).toHaveBeenCalledWith(
      expect.objectContaining({
        eventId: "lt_1",
        text: "Summarize it for me",
        voiceLiveTurn: undefined,
      }),
    );
    // The words still being spoken carry over into dictation.
    await vi.waitFor(() => expect(session()?.state.text).toBe("Going on"));
    engine.dispose();
  });

  it("keeps the continued draft, subtitles and Room send in sync on a silent timeout", async () => {
    const { engine, session } = start();
    await vi.waitFor(() => expect(session()?.state.status).toBe("listening"));
    live.opened!.receive({
      kind: "turn",
      id: "a",
      text: "Call",
      endOffsetMs: 2,
      continuationOf: null,
    });
    const second = {
      kind: "turn",
      id: "b",
      text: "tomorrow",
      endOffsetMs: 4,
      continuationOf: "a",
    } as const;
    live.opened!.receive(second);
    live.opened!.receive(second);
    expect(session()?.state.text).toBe("Call tomorrow");
    live.opened!.runtime!({
      type: "reply_done",
      turn_id: "b",
      text: "",
      code: "timeout_before_tool",
    });
    await vi.waitFor(() =>
      expect(sender.sendVoiceTurnToRoom).toHaveBeenCalledOnce(),
    );
    expect(sender.sendVoiceTurnToRoom).toHaveBeenCalledWith(
      expect.objectContaining({
        text: "Call tomorrow",
        voiceLiveTurn: { voice_session_id: "live-session", turn_id: "b" },
      }),
    );
    expect(session()?.live?.transcript.map((line) => line.text)).toEqual([
      "Call tomorrow",
      "My reply timed out. I didn't take any action.",
    ]);
    expect(session()?.live?.thinking).toBe(false);
    engine.dispose();
  });

  it("stays waking up while it listens until the live model is connected", async () => {
    live.providerReady = false;
    const { engine, session } = start();
    await vi.waitFor(() => expect(session()?.state.status).toBe("listening"));
    expect(session()?.live?.waking).toBe(true);
    live.opened!.providerReady!(true);
    expect(session()?.live?.waking).toBe(false);
    // A provider reconnect wakes it up again.
    live.opened!.providerReady!(false);
    expect(session()?.live?.waking).toBe(true);
    engine.dispose();
  });

  it("turns the reply sound off without muting the microphone", async () => {
    const { engine, session } = start();
    await vi.waitFor(() => expect(session()?.state.status).toBe("listening"));

    engine.setSoundOff(true);
    expect(live.connection.setSoundOff).toHaveBeenCalledWith(true);
    expect(session()).toEqual(
      expect.objectContaining({
        live: {
          soundOff: true,
          thinking: false,
          transcript: [],
          waking: false,
        },
        muted: false,
      }),
    );
    expect(live.connection.setMuted).not.toHaveBeenCalled();

    await engine.setMuted(true);
    expect(live.connection.setMuted).toHaveBeenCalledWith(true);
    expect(session()?.live?.soundOff).toBe(true);
    expect(live.connection.setSoundOff).toHaveBeenCalledOnce();
    engine.dispose();
  });

  it("exposes live thinking while waiting for the first reply delta", async () => {
    const { engine, session } = start();
    await vi.waitFor(() => expect(session()?.state.status).toBe("listening"));
    expect(session()?.live?.thinking).toBe(false);

    live.opened!.receive({
      kind: "turn",
      id: "lt_1",
      text: "Check my schedule",
      endOffsetMs: 2,
    });
    expect(session()?.live?.thinking).toBe(true);

    live.opened!.runtime!({
      type: "reply_delta",
      turn_id: "lt_1",
      text: "Sure.",
    });
    expect(session()?.live?.thinking).toBe(false);
    engine.dispose();
  });

  it("tracks sustained microphone silence and clears it when muted or falling back", async () => {
    const { engine, session } = start();
    await vi.waitFor(() => expect(session()?.state.status).toBe("listening"));
    expect(session()?.microphoneSilent).toBe(false);

    live.opened!.onSilenceChange?.(true);
    expect(session()?.microphoneSilent).toBe(true);

    // Muting clears the warning immediately and ignores silent updates while muted.
    await engine.setMuted(true);
    expect(session()?.microphoneSilent).toBe(false);
    live.opened!.onSilenceChange?.(true);
    expect(session()?.microphoneSilent).toBe(false);

    await engine.setMuted(false);
    live.opened!.onSilenceChange?.(true);
    expect(session()?.microphoneSilent).toBe(true);

    // Falling back to dictation clears the live silence flag.
    live.opened!.fail(new Error("session_failure"));
    await vi.waitFor(() => expect(dictation.open).toHaveBeenCalledOnce());
    expect(session()?.microphoneSilent).toBe(false);

    // Dictation also forwards silence updates.
    dictation.opened!.onSilenceChange?.(true);
    expect(session()?.microphoneSilent).toBe(true);
    dictation.opened!.onSilenceChange?.(false);
    expect(session()?.microphoneSilent).toBe(false);
    engine.dispose();
  });

  it("keeps a dictation turn visible until queued and tracks its committed message ID", async () => {
    let session: VoiceModeSession | undefined;
    let queueTurn!: () => void;
    let commitTurn!: (messageId: string) => void;
    let finishTurn!: () => void;
    const bindings = new Map();
    bindings.set(target.roomId, {
      onChange: vi.fn(),
      prepareSend:
        () =>
        (
          _voiceLiveTurn?: unknown,
          onQueued?: () => void,
          onCommitted?: (messageId: string) => void,
        ) =>
          new Promise<void>((resolve) => {
            queueTurn = () => onQueued?.();
            commitTurn = (messageId) => onCommitted?.(messageId);
            finishTurn = resolve;
          }),
    });
    const engine = createVoiceModeSessionEngine({
      bindings,
      deps: () => ({
        hardware: null,
        queryClient: undefined,
        runtime: {
          client: {},
          composition: { kind: "plain" },
        } as unknown as TeamHubRuntime,
      }),
      publish: (next) => {
        session = next;
      },
      publishLevel: vi.fn(),
    });
    engine.start(target, prefix, { dictation: true, live: false });
    await vi.waitFor(() => expect(session?.state.status).toBe("listening"));

    dictation.opened!.receive({
      kind: "turn",
      id: "dt_1",
      text: "Check the schedule",
      endOffsetMs: 1_000,
    });
    await vi.waitFor(() => expect(queueTurn).toBeDefined());
    expect(session?.state.text).toBe("Check the schedule");
    expect(session?.state.sendingText).toBeUndefined();
    expect(session?.state.sendingMessageId).toBeUndefined();

    queueTurn();
    expect(session?.state.text).toBe("");
    expect(session?.state.sendingText).toBe("Check the schedule");
    expect(session?.state.sendingMessageId).toBeUndefined();

    commitTurn("msg-42");
    expect(session?.state.sendingText).toBe("Check the schedule");
    expect(session?.state.sendingMessageId).toBe("msg-42");

    finishTurn();
    await vi.waitFor(() => expect(session?.state.sendingText).toBeUndefined());
    expect(session?.state.sendingMessageId).toBeUndefined();
    expect(dictation.cancelReplySpeech).toHaveBeenCalledWith("user_turn");
    engine.dispose();
  });

  it("exposes replySoundOff in non-Live Voice Mode and forwards setSoundOff without muting the microphone", async () => {
    let session: VoiceModeSession | undefined;
    const engine = createVoiceModeSessionEngine({
      bindings: new Map(),
      deps: () => ({
        hardware: null,
        queryClient: undefined,
        runtime: {
          client: {},
          composition: { kind: "plain" },
        } as unknown as TeamHubRuntime,
      }),
      publish: (next) => {
        session = next;
      },
      publishLevel: vi.fn(),
    });
    engine.start(target, prefix, { dictation: true, live: false });
    await vi.waitFor(() => expect(session?.state.status).toBe("listening"));
    expect(session?.live).toBeUndefined();
    expect(session?.replySoundOff).toBe(false);

    engine.setSoundOff(true);
    expect(dictation.setSoundOff).toHaveBeenCalledWith(true);
    expect(session?.replySoundOff).toBe(true);
    expect(session?.muted).toBe(false);
    engine.dispose();
  });

  it("persists a post-call VoiceCallSummaryRecord with user and assistant speakers on live exit", async () => {
    const { engine, session } = start();
    await vi.waitFor(() => expect(session()?.state.status).toBe("listening"));

    live.opened!.receive({
      kind: "turn",
      id: "lt_recap_1",
      text: "Review the release checklist",
      endOffsetMs: 2,
    });
    live.opened!.runtime!({
      type: "reply_delta",
      turn_id: "lt_recap_1",
      text: "- Run smoke tests before tagging\n- Publish release notes",
    });
    live.opened!.runtime!({
      type: "reply_done",
      turn_id: "lt_recap_1",
      interrupted: false,
    });

    await engine.exit();
    const summaries = getRoomVoiceCallSummaries(target.tenantId, target.roomId);
    expect(summaries).toHaveLength(1);
    expect(summaries[0]!.mode).toBe("live");
    expect(summaries[0]!.transcript.map((entry) => entry.speaker)).toEqual([
      "user",
      "assistant",
    ]);
    expect(summaries[0]!.actionItems.length).toBeGreaterThanOrEqual(2);
    engine.dispose();
  });

  it("keeps dictation microphone muted across handoff from auto-read to manual read-aloud and never kills manual read-aloud on soundOff or exit", async () => {
    resetReadAloudStoreForTest();

    interface FakeUtterance {
      lang: string;
      onend: (() => void) | null;
      onerror: ((event: { error?: string }) => void) | null;
      rate: number;
      text: string;
      voice: SpeechSynthesisVoice | null;
      volume: number;
    }

    const localEnVoice = {
      default: true,
      lang: "en-US",
      localService: true,
      name: "Samantha",
      voiceURI: "Samantha",
    } as SpeechSynthesisVoice;
    const spoken: FakeUtterance[] = [];
    const cancel = vi.fn();
    const synth = {
      addEventListener: vi.fn(),
      cancel,
      getVoices: vi.fn(() => [localEnVoice]),
      pause: vi.fn(),
      paused: false,
      pending: false,
      removeEventListener: vi.fn(),
      resume: vi.fn(),
      speak: vi.fn((utterance: FakeUtterance) => {
        spoken.push(utterance);
      }),
      speaking: false,
    };
    Object.defineProperty(window, "speechSynthesis", {
      configurable: true,
      value: synth,
      writable: true,
    });
    vi.stubGlobal(
      "SpeechSynthesisUtterance",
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
      },
    );

    const queryClient = new QueryClient();
    queryClient.setQueryData(voiceSettingsQueryKey(target.tenantId), {
      keep_loaded_seconds: 900,
      language: "auto",
      silence_timeout_seconds: 0,
      speech_provider: "local",
      tts_auto_read_reply: true,
      tts_coexist_policy: "yield_to_llm",
      tts_engine: "system",
      tts_show_read_button: true,
      tts_speed: 1,
      tts_volume: 100,
      use_gpu: true,
    });
    queryClient.setQueryData(
      roomMessagesQueryKey(target.tenantId, target.roomId),
      { pageParams: [undefined], pages: [{ items: [] }] },
    );

    let session: VoiceModeSession | undefined;
    const engine = createVoiceModeSessionEngine({
      bindings: new Map(),
      deps: () => ({
        hardware: null,
        queryClient,
        runtime: {
          client: {},
          composition: { kind: "plain" },
        } as unknown as TeamHubRuntime,
      }),
      publish: (next) => {
        session = next;
      },
      publishLevel: vi.fn(),
    });

    try {
      engine.start(target, prefix, { dictation: true, live: false });
      await vi.waitFor(() => expect(session?.state.status).toBe("listening"));

      // 1. Dictation receives an assistant reply and begins system auto-read (mutes mic).
      queryClient.setQueryData(
        roomMessagesQueryKey(target.tenantId, target.roomId),
        {
          pageParams: [undefined],
          pages: [
            {
              items: [
                {
                  attachments: [],
                  author: {
                    display_name: "Nova",
                    id: "actor-nova",
                    kind: "agent",
                    tenant_id: target.tenantId,
                  },
                  created_at: new Date(Date.now() + 5_000).toISOString(),
                  id: "msg-auto-reply",
                  message_kind: "conversation",
                  raw_message: "Auto dictation reply speaking now.",
                  room_id: target.roomId,
                  segments: [
                    {
                      content: "Auto dictation reply speaking now.",
                      type: "text",
                    },
                  ],
                  tenant_id: target.tenantId,
                },
              ],
            },
          ],
        },
      );

      await vi.waitFor(() => expect(spoken).toHaveLength(1));
      expect(dictation.setMuted).toHaveBeenCalledWith(true);
      dictation.setMuted.mockClear();

      // 2. User triggers manual single-reply read-aloud during active auto-read:
      // dictation speech is canceled, mic stays muted (NO setMuted(false) echo!).
      const token = beginReadAloudSession({
        messageId: "msg-manual-read",
        previewText: "Manual read aloud",
        roomId: target.roomId,
        tenantId: target.tenantId,
      });
      const manualRun = runReadAloudSession(token, {
        messageId: "msg-manual-read",
        rawText: "Manual read aloud takes over cleanly.",
        roomId: target.roomId,
        tenantId: target.tenantId,
      });
      await vi.waitFor(() => expect(spoken).toHaveLength(2));
      expect(dictation.cancelReplySpeech).toHaveBeenCalledWith("read_aloud");
      expect(dictation.setMuted).not.toHaveBeenCalledWith(false);
      expect(getReadAloudSnapshot()).toMatchObject({
        engine: "system",
        messageId: "msg-manual-read",
        status: "playing",
      });

      // 3. Toggling reply soundOff during manual read-aloud must NOT call cancel()
      // or kill manual read-aloud.
      const cancelBeforeSoundOff = cancel.mock.calls.length;
      engine.setSoundOff(true);
      expect(cancel.mock.calls.length).toBe(cancelBeforeSoundOff);
      expect(getReadAloudSnapshot().status).toBe("playing");

      // 4. Finishing manual read-aloud restores dictation microphone listening safely.
      spoken[1]!.onend?.();
      await manualRun;
      expect(getReadAloudSnapshot().status).toBe("idle");
      expect(dictation.setMuted).toHaveBeenCalledWith(false);

      // 5. Exiting dictation while a second manual read-aloud is active must NOT
      // call speechSynthesis.cancel() or stop manual read-aloud.
      const token2 = beginReadAloudSession({
        messageId: "msg-manual-during-exit",
        previewText: "Survives exit",
        roomId: target.roomId,
        tenantId: target.tenantId,
      });
      const manualRun2 = runReadAloudSession(token2, {
        messageId: "msg-manual-during-exit",
        rawText: "Keeps reading even as dictation exits.",
        roomId: target.roomId,
        tenantId: target.tenantId,
      });
      await vi.waitFor(() => expect(spoken).toHaveLength(3));
      const cancelBeforeExit = cancel.mock.calls.length;

      await engine.exit();
      expect(cancel.mock.calls.length).toBe(cancelBeforeExit);
      expect(getReadAloudSnapshot()).toMatchObject({
        engine: "system",
        messageId: "msg-manual-during-exit",
        status: "playing",
      });

      stopReadAloud();
      await manualRun2;
    } finally {
      engine.dispose();
      resetReadAloudStoreForTest();
      vi.unstubAllGlobals();
    }
  });

  it("waits for pending hardware mute confirmation before manual read-aloud speaks and blocks user unmute from reopening the mic during playback", async () => {
    resetReadAloudStoreForTest();

    interface FakeUtterance {
      lang: string;
      onend: (() => void) | null;
      onerror: ((event: { error?: string }) => void) | null;
      rate: number;
      text: string;
      voice: SpeechSynthesisVoice | null;
      volume: number;
    }

    const localEnVoice = {
      default: true,
      lang: "en-US",
      localService: true,
      name: "Samantha",
      voiceURI: "Samantha",
    } as SpeechSynthesisVoice;
    const spoken: FakeUtterance[] = [];
    const synth = {
      addEventListener: vi.fn(),
      cancel: vi.fn(),
      getVoices: vi.fn(() => [localEnVoice]),
      pause: vi.fn(),
      paused: false,
      pending: false,
      removeEventListener: vi.fn(),
      resume: vi.fn(),
      speak: vi.fn((utterance: FakeUtterance) => {
        spoken.push(utterance);
      }),
      speaking: false,
    };
    Object.defineProperty(window, "speechSynthesis", {
      configurable: true,
      value: synth,
      writable: true,
    });
    vi.stubGlobal(
      "SpeechSynthesisUtterance",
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
      },
    );

    let resolveHardwareMute!: () => void;
    let pendingHardwareMute = true;
    dictation.setMuted.mockImplementation(async (nextMuted: boolean) => {
      if (nextMuted && pendingHardwareMute) {
        await new Promise<void>((resolve) => {
          resolveHardwareMute = () => {
            pendingHardwareMute = false;
            resolve();
          };
        });
      }
    });

    const queryClient = new QueryClient();
    queryClient.setQueryData(voiceSettingsQueryKey(target.tenantId), {
      keep_loaded_seconds: 900,
      language: "auto",
      silence_timeout_seconds: 0,
      speech_provider: "local",
      tts_auto_read_reply: true,
      tts_coexist_policy: "yield_to_llm",
      tts_engine: "system",
      tts_show_read_button: true,
      tts_speed: 1,
      tts_volume: 100,
      use_gpu: true,
    });
    queryClient.setQueryData(
      roomMessagesQueryKey(target.tenantId, target.roomId),
      { pageParams: [undefined], pages: [{ items: [] }] },
    );

    let session: VoiceModeSession | undefined;
    const engine = createVoiceModeSessionEngine({
      bindings: new Map(),
      deps: () => ({
        hardware: null,
        queryClient,
        runtime: {
          client: {},
          composition: { kind: "plain" },
        } as unknown as TeamHubRuntime,
      }),
      publish: (next) => {
        session = next;
      },
      publishLevel: vi.fn(),
    });

    try {
      engine.start(target, prefix, { dictation: true, live: false });
      await vi.waitFor(() => expect(session?.state.status).toBe("listening"));

      // 1. Auto-read starts and suspends while waiting for hardware setMuted(true).
      queryClient.setQueryData(
        roomMessagesQueryKey(target.tenantId, target.roomId),
        {
          pageParams: [undefined],
          pages: [
            {
              items: [
                {
                  attachments: [],
                  author: {
                    display_name: "Nova",
                    id: "actor-nova",
                    kind: "agent",
                    tenant_id: target.tenantId,
                  },
                  created_at: new Date(Date.now() + 5_000).toISOString(),
                  id: "msg-auto-muting",
                  message_kind: "conversation",
                  raw_message: "Auto reply waiting on hardware mute.",
                  room_id: target.roomId,
                  segments: [
                    {
                      content: "Auto reply waiting on hardware mute.",
                      type: "text",
                    },
                  ],
                  tenant_id: target.tenantId,
                },
              ],
            },
          ],
        },
      );

      await vi.waitFor(() => expect(resolveHardwareMute).toBeDefined());

      // 2. While hardware mute is STILL pending, user starts manual read-aloud.
      const token = beginReadAloudSession({
        messageId: "msg-manual-wait-mute",
        previewText: "Waits for hardware mute",
        roomId: target.roomId,
        tenantId: target.tenantId,
      });
      const manualRun = runReadAloudSession(token, {
        messageId: "msg-manual-wait-mute",
        rawText: "Manual speech must wait for physical mic mute confirmation.",
        roomId: target.roomId,
        tenantId: target.tenantId,
      });

      // Even after 60ms, speak() must NOT have been called while mic is unmuted.
      await new Promise((resolve) => setTimeout(resolve, 5));
      expect(spoken).toHaveLength(0);

      // 3. Hardware mute resolves -> manual read-aloud now speaks safely.
      resolveHardwareMute();
      await vi.waitFor(() => expect(spoken).toHaveLength(1));
      expect(spoken[0]!.text).toContain("Manual speech must wait");

      // 4. User clicks mute then unmute while manual read-aloud is actively playing:
      // hardware microphone must NOT reopen until playback ends.
      dictation.setMuted.mockClear();
      await engine.setMuted(true);
      await engine.setMuted(false);
      expect(dictation.setMuted).not.toHaveBeenCalledWith(false);

      // 5. Once manual read-aloud finishes, serialized hardware mute restores mic.
      spoken[0]!.onend?.();
      await manualRun;
      await vi.waitFor(() =>
        expect(dictation.setMuted).toHaveBeenCalledWith(false),
      );
    } finally {
      dictation.setMuted.mockImplementation(async () => undefined);
      engine.dispose();
      resetReadAloudStoreForTest();
      vi.unstubAllGlobals();
    }
  });

  it("fails closed without speaking or playing local audio when dictation hardware setMuted(true) rejects", async () => {
    resetReadAloudStoreForTest();
    clearToasts();

    const localEnVoice = {
      default: true,
      lang: "en-US",
      localService: true,
      name: "Samantha",
      voiceURI: "com.apple.voice.compact.en-US.Samantha",
    } as SpeechSynthesisVoice;
    const spoken: Array<{ text: string }> = [];
    const synth = {
      addEventListener: vi.fn(),
      cancel: vi.fn(),
      getVoices: vi.fn(() => [localEnVoice]),
      pause: vi.fn(),
      paused: false,
      pending: false,
      removeEventListener: vi.fn(),
      resume: vi.fn(),
      speak: vi.fn((utterance: { text: string }) => {
        spoken.push(utterance);
      }),
      speaking: false,
    };
    Object.defineProperty(window, "speechSynthesis", {
      configurable: true,
      value: synth,
      writable: true,
    });
    vi.stubGlobal(
      "SpeechSynthesisUtterance",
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
      },
    );

    const audioPlaySpy = vi.fn(async () => undefined);
    const revokeSpy = vi.fn();
    vi.stubGlobal(
      "Audio",
      class MockAudio {
        onended: (() => void) | null = null;
        onerror: (() => void) | null = null;
        playbackRate = 1;
        volume = 1;
        play = audioPlaySpy;
        pause = vi.fn();
      },
    );
    const originalCreateObjectURL = URL.createObjectURL;
    const originalRevokeObjectURL = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn(() => "blob:mock-local-audio");
    URL.revokeObjectURL = revokeSpy;

    dictation.setMuted.mockRejectedValue(new Error("hardware mute failed"));

    const mockLocalClient = {
      api: {
        GET: vi.fn(async (path: string) => {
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
            path ===
            "/v0/tenants/{tenantId}/local-computers/{computerId}/local-tts"
          ) {
            return {
              data: {
                available: true,
                models: [
                  {
                    default_voice: "af_heart",
                    id: "kokoro-v1.1-zh",
                    sample_rate: 24_000,
                    state: "loaded",
                    voices: [{ id: "af_heart", language: "en" }],
                  },
                ],
              },
              response: new Response(null, { status: 200 }),
            };
          }
          return { data: {}, response: new Response(null, { status: 200 }) };
        }),
        POST: vi.fn(async () => ({
          data: {
            audio_wav_base64: btoa("RIFF0000WAVE"),
            content_type: "audio/wav",
          },
          response: new Response(null, { status: 200 }),
        })),
      },
      listTenantLocalComputers: vi.fn(async () => ({
        items: [{ computer_id: "comp-1", status: "online" }],
      })),
    } as unknown as TeamHubClient;

    const queryClient = new QueryClient();
    let session: VoiceModeSession | undefined;
    const engine = createVoiceModeSessionEngine({
      bindings: new Map(),
      deps: () => ({
        hardware: null,
        queryClient,
        runtime: {
          client: mockLocalClient,
          composition: { kind: "plain" },
        } as unknown as TeamHubRuntime,
      }),
      publish: (next) => {
        session = next;
      },
      publishLevel: vi.fn(),
    });

    try {
      engine.start(target, prefix, { dictation: true, live: false });
      await vi.waitFor(() => expect(session?.state.status).toBe("listening"));

      // 1. Manual system read-aloud fails closed with 0 speak() calls.
      const systemToken = beginReadAloudSession({
        messageId: "msg-mute-fail-system",
        previewText: "Mute fail system",
        roomId: target.roomId,
        tenantId: target.tenantId,
      });
      await runReadAloudSession(systemToken, {
        messageId: "msg-mute-fail-system",
        rawText: "Must never speak into an unmuted microphone.",
        roomId: target.roomId,
        tenantId: target.tenantId,
      });
      expect(spoken).toHaveLength(0);
      expect(getReadAloudSnapshot().status).toBe("idle");
      expect(getToastsSnapshot().length).toBeGreaterThanOrEqual(1);

      // 2. Manual local TTS read-aloud also fails closed with 0 play() and 0 speak() calls.
      clearToasts();
      const localToken = beginReadAloudSession({
        messageId: "msg-mute-fail-local",
        previewText: "Mute fail local",
        roomId: target.roomId,
        tenantId: target.tenantId,
      });
      await runReadAloudSession(localToken, {
        client: mockLocalClient,
        messageId: "msg-mute-fail-local",
        queryClient: new QueryClient(),
        rawText: "Must never play local audio into an unmuted microphone.",
        roomId: target.roomId,
        tenantId: target.tenantId,
      });
      expect(audioPlaySpy).not.toHaveBeenCalled();
      expect(spoken).toHaveLength(0);
      expect(getReadAloudSnapshot().status).toBe("idle");
      expect(getToastsSnapshot().length).toBeGreaterThanOrEqual(1);
    } finally {
      dictation.setMuted.mockImplementation(async () => undefined);
      URL.createObjectURL = originalCreateObjectURL;
      URL.revokeObjectURL = originalRevokeObjectURL;
      engine.dispose();
      clearToasts();
      resetReadAloudStoreForTest();
      vi.unstubAllGlobals();
    }
  });

  it("keeps microphone muted across overlapping dictation auto-replies when reply #1 expires while awaiting hardware mute", async () => {
    resetReadAloudStoreForTest();

    const localEnVoice = {
      default: true,
      lang: "en-US",
      localService: true,
      name: "Samantha",
      voiceURI: "com.apple.voice.compact.en-US.Samantha",
    } as SpeechSynthesisVoice;
    interface FakeUtterance {
      onend: (() => void) | null;
      onerror: ((event: { error?: string }) => void) | null;
      text: string;
    }
    const spoken: FakeUtterance[] = [];
    const synth = {
      addEventListener: vi.fn(),
      cancel: vi.fn(),
      getVoices: vi.fn(() => [localEnVoice]),
      pause: vi.fn(),
      paused: false,
      pending: false,
      removeEventListener: vi.fn(),
      resume: vi.fn(),
      speak: vi.fn((utterance: FakeUtterance) => {
        spoken.push(utterance);
      }),
      speaking: false,
    };
    Object.defineProperty(window, "speechSynthesis", {
      configurable: true,
      value: synth,
      writable: true,
    });
    vi.stubGlobal(
      "SpeechSynthesisUtterance",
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
      },
    );

    let resolveFirstMute!: () => void;
    let blockFirstMute = true;
    dictation.setMuted.mockImplementation(async (nextMuted: boolean) => {
      if (nextMuted && blockFirstMute) {
        blockFirstMute = false;
        await new Promise<void>((resolve) => {
          resolveFirstMute = resolve;
        });
      }
    });

    const queryClient = new QueryClient();
    queryClient.setQueryData(voiceSettingsQueryKey(target.tenantId), {
      keep_loaded_seconds: 900,
      language: "auto",
      silence_timeout_seconds: 0,
      speech_provider: "local",
      tts_auto_read_reply: true,
      tts_coexist_policy: "yield_to_llm",
      tts_engine: "system",
      tts_show_read_button: true,
      tts_speed: 1,
      tts_volume: 100,
      use_gpu: true,
    });
    queryClient.setQueryData(
      roomMessagesQueryKey(target.tenantId, target.roomId),
      { pageParams: [undefined], pages: [{ items: [] }] },
    );

    let session: VoiceModeSession | undefined;
    const engine = createVoiceModeSessionEngine({
      bindings: new Map(),
      deps: () => ({
        hardware: null,
        queryClient,
        runtime: {
          client: {},
          composition: { kind: "plain" },
        } as unknown as TeamHubRuntime,
      }),
      publish: (next) => {
        session = next;
      },
      publishLevel: vi.fn(),
    });

    try {
      engine.start(target, prefix, { dictation: true, live: false });
      await vi.waitFor(() => expect(session?.state.status).toBe("listening"));

      const baseMs = Date.now() + 5_000;
      const makeAgentMsg = (id: string, text: string, offsetMs: number) => ({
        attachments: [],
        author: {
          display_name: "Nova",
          id: "actor-nova",
          kind: "agent",
          tenant_id: target.tenantId,
        },
        created_at: new Date(baseMs + offsetMs).toISOString(),
        id,
        message_kind: "conversation",
        raw_message: text,
        room_id: target.roomId,
        segments: [{ content: text, type: "text" }],
        tenant_id: target.tenantId,
      });

      // 1. Reply #1 arrives and suspends awaiting hardware setMuted(true).
      const msg1 = makeAgentMsg("msg-auto-overlap-1", "First auto reply.", 0);
      queryClient.setQueryData(
        roomMessagesQueryKey(target.tenantId, target.roomId),
        { pageParams: [undefined], pages: [{ items: [msg1] }] },
      );
      await vi.waitFor(() => expect(resolveFirstMute).toBeDefined());

      // 2. Reply #2 arrives while reply #1 is STILL waiting on setMuted(true).
      const msg2 = makeAgentMsg(
        "msg-auto-overlap-2",
        "Second auto reply must stay muted.",
        100,
      );
      queryClient.setQueryData(
        roomMessagesQueryKey(target.tenantId, target.roomId),
        { pageParams: [undefined], pages: [{ items: [msg1, msg2] }] },
      );

      // Give microtasks a chance so reply #2 enters speakSystemReply before mute resolves.
      await new Promise((resolve) => setTimeout(resolve, 5));

      // 3. Hardware mute resolves -> reply #1 is superseded, MUST NOT unmute reply #2.
      resolveFirstMute();

      await vi.waitFor(() =>
        expect(spoken.some((u) => u.text.includes("Second auto reply"))).toBe(
          true,
        ),
      );
      expect(dictation.setMuted).not.toHaveBeenCalledWith(false);

      // 4. Only after reply #2 ends (plus tail guard) should hardware unmute.
      const reply2Utterance = spoken.find((u) =>
        u.text.includes("Second auto reply"),
      )!;
      reply2Utterance.onend?.();
      await vi.waitFor(
        () => expect(dictation.setMuted).toHaveBeenCalledWith(false),
        { timeout: 1_500 },
      );
    } finally {
      dictation.setMuted.mockImplementation(async () => undefined);
      engine.dispose();
      resetReadAloudStoreForTest();
      vi.unstubAllGlobals();
    }
  });

  it("immediately aborts a hanging first local synthesis POST and settles to idle with one toast when hardware setMuted(true) rejects", async () => {
    resetReadAloudStoreForTest();
    clearToasts();

    const audioPlaySpy = vi.fn(async () => undefined);
    vi.stubGlobal(
      "Audio",
      class MockAudio {
        onended: (() => void) | null = null;
        onerror: (() => void) | null = null;
        playbackRate = 1;
        volume = 1;
        play = audioPlaySpy;
        pause = vi.fn();
      },
    );

    let rejectHardwareMute!: (err: Error) => void;
    dictation.setMuted.mockImplementation(
      (nextMuted: boolean) =>
        new Promise<undefined>((resolve, reject) => {
          if (nextMuted) {
            rejectHardwareMute = reject;
          } else {
            resolve(undefined);
          }
        }),
    );

    let postSignal: AbortSignal | undefined;
    const postAbortEvents: number[] = [];
    const mockLocalClient = {
      api: {
        GET: vi.fn(async (path: string) => {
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
            path ===
            "/v0/tenants/{tenantId}/local-computers/{computerId}/local-tts"
          ) {
            return {
              data: {
                available: true,
                models: [
                  {
                    default_voice: "af_heart",
                    id: "kokoro-v1.1-zh",
                    sample_rate: 24_000,
                    state: "loaded",
                    voices: [{ id: "af_heart", language: "en" }],
                  },
                ],
              },
              response: new Response(null, { status: 200 }),
            };
          }
          return { data: {}, response: new Response(null, { status: 200 }) };
        }),
        POST: vi.fn(
          (
            _path: string,
            init?: {
              signal?: AbortSignal;
            },
          ) => {
            postSignal = init?.signal;
            postSignal?.addEventListener("abort", () => {
              postAbortEvents.push(1);
            });
            // Intentionally hang forever unless aborted by hardware-mute rejection.
            return new Promise<never>(() => undefined);
          },
        ),
      },
      listTenantLocalComputers: vi.fn(async () => ({
        items: [{ computer_id: "comp-1", status: "online" }],
      })),
    } as unknown as TeamHubClient;

    const queryClient = new QueryClient();
    let session: VoiceModeSession | undefined;
    const engine = createVoiceModeSessionEngine({
      bindings: new Map(),
      deps: () => ({
        hardware: null,
        queryClient,
        runtime: {
          client: mockLocalClient,
          composition: { kind: "plain" },
        } as unknown as TeamHubRuntime,
      }),
      publish: (next) => {
        session = next;
      },
      publishLevel: vi.fn(),
    });

    try {
      engine.start(target, prefix, { dictation: true, live: false });
      await vi.waitFor(() => expect(session?.state.status).toBe("listening"));

      const token = beginReadAloudSession({
        messageId: "msg-r5-hanging-post-mute-fail",
        previewText: "Hanging POST fails immediately on mute error",
        roomId: target.roomId,
        tenantId: target.tenantId,
      });
      void runReadAloudSession(token, {
        client: mockLocalClient,
        messageId: "msg-r5-hanging-post-mute-fail",
        queryClient: new QueryClient(),
        rawText: "First local chunk hangs while hardware mute rejects.",
        roomId: target.roomId,
        tenantId: target.tenantId,
      });

      // Wait until both hardware setMuted(true) AND chunk 0 synthesis POST are in flight.
      await vi.waitFor(() => {
        expect(rejectHardwareMute).toBeDefined();
        expect(postSignal).toBeDefined();
      });
      expect(postSignal!.aborted).toBe(false);
      expect(getReadAloudSnapshot().status).toBe("loading");

      // Reject hardware mute while the chunk 0 POST never settles.
      rejectHardwareMute(new Error("hardware mic mute rejected"));

      await vi.waitFor(() => {
        expect(postSignal!.aborted).toBe(true);
        expect(getReadAloudSnapshot().status).toBe("idle");
      });
      expect(postAbortEvents).toHaveLength(1);
      expect(getToastsSnapshot()).toHaveLength(1);
      expect(audioPlaySpy).not.toHaveBeenCalled();
    } finally {
      dictation.setMuted.mockImplementation(async () => undefined);
      engine.dispose();
      clearToasts();
      resetReadAloudStoreForTest();
      vi.unstubAllGlobals();
    }
  });

  it("blocks off-screen voice send for a side-chat with a non-empty local queue before emitting any sending snapshot or POST (P2)", async () => {
    window.localStorage.clear();
    clearAllLocalQueuedPrompts();

    // Seed a same-owner local queue on a side-chat whose sideChatId equals target.roomId.
    expect(
      enqueueLocalQueueItem(
        {
          accountId: target.accountId,
          roomId: "parent-room",
          sideChatId: target.roomId,
          tenantId: target.tenantId,
        },
        { body: "Side-chat queued prompt" },
      ).ok,
    ).toBe(true);

    const observedSendingSnapshots: boolean[] = [];
    let session: VoiceModeSession | undefined;
    const engine = createVoiceModeSessionEngine({
      bindings: new Map(),
      deps: () => ({
        hardware: null,
        queryClient: undefined,
        runtime: {
          client: {},
          composition: { kind: "plain" },
        } as unknown as TeamHubRuntime,
      }),
      publish: (next) => {
        session = next;
        if (next) observedSendingSnapshots.push(next.state.sending);
      },
      publishLevel: vi.fn(),
    });

    try {
      engine.start(target, prefix, { dictation: true, live: false });
      await vi.waitFor(() => expect(session?.state.status).toBe("listening"));
      observedSendingSnapshots.length = 0;

      dictation.opened!.receive({
        endOffsetMs: 1,
        kind: "partial",
        text: "Still speaking while side-chat queued",
      });
      dictation.opened!.receive({
        endOffsetMs: 2,
        id: "sidechat-blocked-turn-1",
        kind: "turn",
        text: "Do not bypass side-chat queue",
      });

      await vi.waitFor(() => expect(session?.state.canRetry).toBe(true));
      expect(session?.state.error).toMatch(/queued/iu);
      expect(sender.sendVoiceTurnToRoom).not.toHaveBeenCalled();
      expect(observedSendingSnapshots.some(Boolean)).toBe(false);
    } finally {
      engine.dispose();
      clearAllLocalQueuedPrompts();
      window.localStorage.clear();
    }
  });

  it("re-checks side-chat local queue live when turn 2 hands off after turn 1 finishes with 0 sending snapshots or POSTs for turn 2 (P2)", async () => {
    window.localStorage.clear();
    clearAllLocalQueuedPrompts();

    let resolveTurn1!: () => void;
    sender.sendVoiceTurnToRoom.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveTurn1 = resolve;
        }),
    );

    const turn2Snapshots: Array<{
      readonly error?: string;
      readonly sending: boolean;
    }> = [];
    let recordingTurn2 = false;
    let session: VoiceModeSession | undefined;
    const engine = createVoiceModeSessionEngine({
      bindings: new Map(),
      deps: () => ({
        hardware: null,
        queryClient: undefined,
        runtime: {
          client: {},
          composition: { kind: "plain" },
        } as unknown as TeamHubRuntime,
      }),
      publish: (next) => {
        session = next;
        if (next && recordingTurn2) {
          turn2Snapshots.push({
            error: next.state.error,
            sending: next.state.sending,
          });
        }
      },
      publishLevel: vi.fn(),
    });

    try {
      engine.start(target, prefix, { dictation: true, live: false });
      await vi.waitFor(() => expect(session?.state.status).toBe("listening"));

      // Turn 1 starts while queue is empty.
      dictation.opened!.receive({
        endOffsetMs: 1,
        id: "voice-turn-1",
        kind: "turn",
        text: "First accepted turn",
      });
      await vi.waitFor(() =>
        expect(sender.sendVoiceTurnToRoom).toHaveBeenCalledTimes(1),
      );

      // Turn 2 is accepted while queue is STILL empty and Turn 1 is in flight.
      dictation.opened!.receive({
        endOffsetMs: 2,
        id: "voice-turn-2",
        kind: "turn",
        text: "Second queued voice turn",
      });

      // Now side-chat local queue becomes non-empty BEFORE Turn 1 settles!
      expect(
        enqueueLocalQueueItem(
          {
            accountId: target.accountId,
            roomId: "parent-room",
            sideChatId: target.roomId,
            tenantId: target.tenantId,
          },
          { body: "Side-chat queued while Turn 1 in flight" },
        ).ok,
      ).toBe(true);

      // Start recording every snapshot from Turn 1 completion through Turn 2 handoff.
      recordingTurn2 = true;
      resolveTurn1();

      await vi.waitFor(() => expect(session?.state.canRetry).toBe(true));
      expect(session?.state.error).toMatch(/queued/iu);
      expect(sender.sendVoiceTurnToRoom).toHaveBeenCalledTimes(1);
      expect(turn2Snapshots.some((snap) => snap.sending)).toBe(false);
    } finally {
      engine.dispose();
      clearAllLocalQueuedPrompts();
      window.localStorage.clear();
    }
  });

  it("never flashes sending: true on an off-screen prepared turn 2 when composer remounts and resumes before turn 1 settles (R6 P2)", async () => {
    for (const queueTiming of [
      "before_turn2_accepted",
      "after_turn2_accepted",
    ] as const) {
      window.localStorage.clear();
      clearAllLocalQueuedPrompts();
      sender.sendVoiceTurnToRoom.mockClear();

      let resolveTurn1!: () => void;
      sender.sendVoiceTurnToRoom.mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            resolveTurn1 = resolve;
          }),
      );

      const bindings = new Map<string, VoiceModeRoomBinding>();
      const composerPrepareSend = vi.fn(() => vi.fn(async () => undefined));
      const composerOnChangeSnapshots: Array<{
        readonly error?: string;
        readonly sending?: boolean;
      }> = [];
      const turn2SessionSnapshots: Array<{
        readonly error?: string;
        readonly sending: boolean;
      }> = [];
      let recordingTurn2 = false;
      let session: VoiceModeSession | undefined;

      const engine = createVoiceModeSessionEngine({
        bindings,
        deps: () => ({
          hardware: null,
          queryClient: undefined,
          runtime: {
            client: {},
            composition: { kind: "plain" },
          } as unknown as TeamHubRuntime,
        }),
        publish: (next) => {
          session = next;
          if (next && recordingTurn2) {
            turn2SessionSnapshots.push({
              error: next.state.error,
              sending: next.state.sending,
            });
          }
        },
        publishLevel: vi.fn(),
      });

      try {
        engine.start(target, prefix, { dictation: true, live: false });
        await vi.waitFor(() => expect(session?.state.status).toBe("listening"));

        // Turn 1 starts off-screen while queue is empty.
        dictation.opened!.receive({
          endOffsetMs: 1,
          id: `r6-t1-${queueTiming}`,
          kind: "turn",
          text: "First offscreen turn",
        });
        await vi.waitFor(() =>
          expect(sender.sendVoiceTurnToRoom).toHaveBeenCalledTimes(1),
        );

        const enqueueSideChatItem = () => {
          expect(
            enqueueLocalQueueItem(
              {
                accountId: target.accountId,
                roomId: "parent-room",
                sideChatId: target.roomId,
                tenantId: target.tenantId,
              },
              { body: `Side-chat queued (${queueTiming})` },
            ).ok,
          ).toBe(true);
        };

        if (queueTiming === "before_turn2_accepted") {
          enqueueSideChatItem();
        }

        // Turn 2 is accepted while STILL off-screen (bound to direct off-screen sender).
        dictation.opened!.receive({
          endOffsetMs: 2,
          id: `r6-t2-${queueTiming}`,
          kind: "turn",
          text: "Second offscreen turn",
        });

        if (queueTiming === "after_turn2_accepted") {
          enqueueSideChatItem();
        }

        // Composer remounts and calls engine.resume BEFORE Turn 1 settles!
        const remountedBinding: VoiceModeRoomBinding = {
          onChange: (presentation) => {
            if (recordingTurn2) {
              composerOnChangeSnapshots.push({
                error: presentation.error,
                sending: presentation.sending,
              });
            }
          },
          prepareSend: composerPrepareSend,
        };
        bindings.set(target.roomId, remountedBinding);
        engine.resume(target.roomId, remountedBinding);

        // Record every snapshot from Turn 1 completion through Turn 2 handoff & retry.
        recordingTurn2 = true;
        resolveTurn1();

        await vi.waitFor(() => expect(session?.state.canRetry).toBe(true));
        expect(session?.state.error).toMatch(/queued/iu);
        expect(sender.sendVoiceTurnToRoom).toHaveBeenCalledTimes(1);
        expect(composerPrepareSend).not.toHaveBeenCalled();
        expect(turn2SessionSnapshots.some((snap) => snap.sending)).toBe(false);
        expect(composerOnChangeSnapshots.some((snap) => snap.sending)).toBe(
          false,
        );

        // Retrying while queue is still non-empty and composer stays mounted also emits 0 sending: true!
        engine.retry();
        await vi.waitFor(() => expect(session?.state.canRetry).toBe(true));
        expect(sender.sendVoiceTurnToRoom).toHaveBeenCalledTimes(1);
        expect(turn2SessionSnapshots.some((snap) => snap.sending)).toBe(false);
        expect(composerOnChangeSnapshots.some((snap) => snap.sending)).toBe(
          false,
        );
      } finally {
        engine.dispose();
        clearAllLocalQueuedPrompts();
        window.localStorage.clear();
      }
    }
  });

  it("defers sending and fallback transcript recording for a composer-prepared turn blocked after unmount with 0 sending flashes and no duplicate recap (R7 P2)", async () => {
    window.localStorage.clear();
    clearAllLocalQueuedPrompts();
    clearAllVoiceCallSummaries();

    const { resolveQueuedSubmissionRoute } =
      await import("@/features/rooms/room-drafts");
    const { hasPendingLocalQueueForVoiceRoom } =
      await import("../model-recovery-lingerx/local-queue-storage");

    let resolveTurn1!: () => void;
    const composerDelivered: string[] = [];
    const bindings = new Map<string, VoiceModeRoomBinding>();
    const composerBinding: VoiceModeRoomBinding = {
      onChange: () => undefined,
      prepareSend: (text, eventId) => {
        const hasDocContext = eventId === "r7-turn-2";
        return async (_voiceLiveTurn, onQueued) => {
          const route = resolveQueuedSubmissionRoute(
            {
              documentContexts: hasDocContext ? [{ documentId: "doc-1" }] : [],
              files: [],
            },
            hasPendingLocalQueueForVoiceRoom(target),
          );
          if (route === "block_mixed") {
            throw new Error("Message could not be sent");
          }
          onQueued?.();
          composerDelivered.push(text);
          if (eventId === "r7-turn-1") {
            await new Promise<void>((resolve) => {
              resolveTurn1 = resolve;
            });
          }
        };
      },
    };
    bindings.set(target.roomId, composerBinding);

    const turn2Snapshots: Array<{
      readonly error?: string;
      readonly sending: boolean;
    }> = [];
    let recordingTurn2 = false;
    let session: VoiceModeSession | undefined;
    const queryClient = new QueryClient();
    queryClient.setQueryData(
      roomMessagesQueryKey(target.tenantId, target.roomId),
      { pageParams: [undefined], pages: [{ items: [] }] },
    );

    const engine = createVoiceModeSessionEngine({
      bindings,
      deps: () => ({
        hardware: null,
        queryClient,
        runtime: {
          client: {},
          composition: { kind: "plain" },
        } as unknown as TeamHubRuntime,
      }),
      publish: (next) => {
        session = next;
        if (next && recordingTurn2) {
          turn2Snapshots.push({
            error: next.state.error,
            sending: next.state.sending,
          });
        }
      },
      publishLevel: vi.fn(),
    });

    try {
      engine.start(target, prefix, { dictation: true, live: false });
      await vi.waitFor(() => expect(session?.state.status).toBe("listening"));

      // Turn 1 starts via mounted composer while queue is empty.
      dictation.opened!.receive({
        endOffsetMs: 1,
        id: "r7-turn-1",
        kind: "turn",
        text: "Turn one",
      });
      await vi.waitFor(() => expect(composerDelivered).toEqual(["Turn one"]));

      // Turn 2 is prepared in the mounted composer WITH document context while Turn 1 is in flight.
      dictation.opened!.receive({
        endOffsetMs: 2,
        id: "r7-turn-2",
        kind: "turn",
        text: "Turn two",
      });

      // Side-chat local queue becomes non-empty, AND composer unmounts before Turn 2 handoff!
      expect(
        enqueueLocalQueueItem(
          {
            accountId: target.accountId,
            roomId: "parent-room",
            sideChatId: target.roomId,
            tenantId: target.tenantId,
          },
          { body: "Side-chat queued before Turn 2 handoff" },
        ).ok,
      ).toBe(true);
      bindings.delete(target.roomId);

      // Turn 1 settles -> Turn 2 hands off and is blocked by block_mixed with 0 sending: true flashes!
      recordingTurn2 = true;
      resolveTurn1();
      await vi.waitFor(() => expect(session?.state.canRetry).toBe(true));
      expect(composerDelivered).toEqual(["Turn one"]);
      expect(turn2Snapshots.some((snap) => snap.sending)).toBe(false);

      // Manual retry while still blocked also emits 0 sending: true flashes and 0 sends!
      engine.retry();
      await vi.waitFor(() => expect(session?.state.canRetry).toBe(true));
      expect(composerDelivered).toEqual(["Turn one"]);
      expect(turn2Snapshots.some((snap) => snap.sending)).toBe(false);

      // Exiting with empty message history builds fallback recap with ONLY ["Turn one"] (no Turn two duplicates)!
      await engine.exit();
      const summaries = getRoomVoiceCallSummaries(
        target.tenantId,
        target.roomId,
      );
      expect(summaries).toHaveLength(1);
      expect(summaries[0]!.transcript.map((entry) => entry.text)).toEqual([
        "Turn one",
      ]);
    } finally {
      engine.dispose();
      clearAllVoiceCallSummaries();
      clearAllLocalQueuedPrompts();
      window.localStorage.clear();
    }
  });

  it("never lets a delayed Room A dictation send pollute Room B fallback summary after switchingToMeeting or exit timeout (R8 P1-1)", async () => {
    for (const exitKind of ["switching_to_meeting", "exit_timeout"] as const) {
      window.localStorage.clear();
      clearAllLocalQueuedPrompts();
      clearAllVoiceCallSummaries();
      sender.sendVoiceTurnToRoom.mockClear();

      if (exitKind === "exit_timeout") {
        vi.useFakeTimers();
      }

      let resolveRoomAPost!: () => void;
      sender.sendVoiceTurnToRoom.mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            resolveRoomAPost = resolve;
          }),
      );

      const queryClient = new QueryClient();
      const targetA = {
        ...target,
        roomId: `room-a-${exitKind}`,
        roomName: "Room A",
      };
      const targetB = {
        ...target,
        roomId: `room-b-${exitKind}`,
        roomName: "Room B",
      };
      queryClient.setQueryData(
        roomMessagesQueryKey(targetA.tenantId, targetA.roomId),
        { pageParams: [undefined], pages: [{ items: [] }] },
      );
      queryClient.setQueryData(
        roomMessagesQueryKey(targetB.tenantId, targetB.roomId),
        { pageParams: [undefined], pages: [{ items: [] }] },
      );

      let session: VoiceModeSession | undefined;
      const engine = createVoiceModeSessionEngine({
        bindings: new Map(),
        deps: () => ({
          hardware: null,
          queryClient,
          runtime: {
            client: {},
            composition: { kind: "plain" },
          } as unknown as TeamHubRuntime,
        }),
        publish: (next) => {
          session = next;
        },
        publishLevel: vi.fn(),
      });

      try {
        engine.start(targetA, prefix, { dictation: true, live: false });
        await vi.waitFor(() => expect(session?.state.status).toBe("listening"));

        // Send a turn in Room A whose POST hangs.
        dictation.opened!.receive({
          endOffsetMs: 1,
          id: `turn-only-a-${exitKind}`,
          kind: "turn",
          text: "Only A",
        });
        await vi.waitFor(() =>
          expect(sender.sendVoiceTurnToRoom).toHaveBeenCalledTimes(1),
        );

        // Exit Room A via switchingToMeeting OR exit ceiling timeout while Room A POST is still pending!
        if (exitKind === "switching_to_meeting") {
          await engine.exit({ switchingToMeeting: true });
        } else {
          const exiting = engine.exit();
          await vi.advanceTimersByTimeAsync(voiceModeExitCeilingMs + 100);
          await exiting;
        }
        expect(session).toBeUndefined();

        // Start a brand-new silent dictation session in Room B.
        engine.start(targetB, prefix, { dictation: true, live: false });
        await vi.waitFor(() => expect(session?.state.status).toBe("listening"));

        // Now Room A's delayed POST finally settles while Room B is active!
        resolveRoomAPost();
        await Promise.resolve();
        await Promise.resolve();

        // Exit Room B without speaking anything -> Room B fallback summary MUST stay empty (0 summaries)!
        await engine.exit();
        expect(
          getRoomVoiceCallSummaries(targetB.tenantId, targetB.roomId),
        ).toEqual([]);
      } finally {
        engine.dispose();
        vi.useRealTimers();
        clearAllVoiceCallSummaries();
        clearAllLocalQueuedPrompts();
        window.localStorage.clear();
      }
    }
  });
});
