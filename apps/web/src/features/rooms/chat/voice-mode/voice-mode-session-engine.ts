import type { InfiniteData, QueryClient } from "@tanstack/react-query";

import { roomMessagesQueryKey } from "@/features/rooms/room-queries";
import type { TeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubMessagePage } from "@/features/teamhub/teamhub-types";
import type { useOptionalVoiceControl } from "@/features/rooms/voice-control/voice-control-context";
import { pauseBotFmForExclusiveAudio } from "@/features/bot-fm/store";
import {
  getReadAloudSnapshot,
  registerReadAloudExclusiveAudioHandler,
  stopReadAloud,
  subscribeReadAloud,
} from "@/features/rooms/read-aloud-lingerx/read-aloud-store";
import { tryAcquireVoicePublisherLease } from "@/features/rooms/voice-control/voice-publisher-lease";
import {
  VoiceModeController,
  VoiceModeReopen,
  type VoiceModeConnection,
  type VoiceModeState,
} from "./voice-mode-controller";
import { watchDictationRoomReplies } from "./voice-dictation-reply-watcher";
import type { VoiceModePresentation } from "./voice-mode-presentation";
import { hasPendingLocalQueueForVoiceRoom } from "../model-recovery-lingerx/local-queue-storage";
import { modelRecoveryLingerxMessages } from "../model-recovery-lingerx/model-recovery-lingerx.messages";
import {
  keepUnsentVoiceText,
  sendVoiceTurnToRoom,
  type VoiceTurnPrefix,
} from "./voice-mode-room-sender";
import type {
  VoiceModeLivePresentation,
  VoiceModeModes,
  VoiceModeRoomBinding,
  VoiceModeSession,
  VoiceModeSessionTarget,
  VoiceModeTurnSend,
} from "./voice-mode-session";
import { openVoiceMode } from "./voice-mode-transport";
import { readVoicePage, voicePageState } from "./live/voice-page-reader";
import {
  createVoiceLiveArbiter,
  type VoiceLiveArbiter,
  type VoiceLiveLine,
} from "./live/voice-live-arbiter";
import {
  openVoiceLive,
  type VoiceLiveConnection,
} from "./live/voice-live-transport";
import { closeVoicePip } from "./voice-pip";
import { roomMessageSender } from "../room-message-sender";
import { translate } from "@/i18n/language";
import { voiceSessionMessages as m } from "./voice-session.messages";
import { voiceCallMessages } from "./voice-call-experience.messages";
import {
  buildVoiceCallSummaryRecord,
  type VoiceCallTranscriptEntry,
} from "./voice-call-summary";
import { recordVoiceCallSummary } from "./voice-call-summary-store";

interface LiveView {
  connection?: VoiceLiveConnection;
  thinking?: boolean;
  transcript?: readonly VoiceLiveLine[];
  /** The live model is not connected yet, or is reconnecting. */
  waking?: boolean;
}

/**
 * Runs one Voice Mode session's controller and transport. Loaded on the first
 * start so the app shell's initial bundle carries only the session context.
 * Live mode is tried first when allowed; any live failure stops playback,
 * closes the live session and reopens as dictation with the unsent text.
 * Returns the cleanup that pauses the session and drains trailing text.
 */
export function runVoiceModeSession({
  abortRef,
  binding,
  entered,
  exitByVoice,
  hardware,
  modes,
  muted,
  onDictationConnection,
  onDictationTurnSent,
  onLevel,
  onLive,
  onSilenceChange,
  onState,
  onSyncHardwareMute,
  prefix,
  present,
  queryClient,
  runtime,
  setController,
  soundOff,
  startedAt,
  target,
}: {
  abortRef: { current: AbortController | undefined };
  binding: (roomId: string) => VoiceModeRoomBinding | undefined;
  entered: () => boolean;
  /** Ends Voice Mode after the spoken exit turn has settled. */
  exitByVoice: () => void;
  hardware: () => ReturnType<typeof useOptionalVoiceControl>;
  modes: VoiceModeModes;
  muted?: () => boolean;
  onDictationConnection?: (connection: VoiceModeConnection | undefined) => void;
  onDictationTurnSent?: (entry: VoiceCallTranscriptEntry) => void;
  onLevel: (level: number) => void;
  /** The live connection and its transcript, or undefined for dictation. */
  onLive: (live: LiveView | undefined) => void;
  /** Whether active microphone capture has remained strictly all-zero. */
  onSilenceChange?: (silent: boolean) => void;
  onState: (state: VoiceModeState) => void;
  /** Registers the unified serialized hardware-mute reconciler for this session. */
  onSyncHardwareMute?: (sync: (() => Promise<void>) | undefined) => void;
  prefix: VoiceTurnPrefix;
  present: (state: VoiceModeState) => VoiceModePresentation;
  queryClient: QueryClient | undefined;
  runtime: TeamHubRuntime;
  setController: (controller: VoiceModeController | undefined) => void;
  soundOff: () => boolean;
  startedAt: string;
  target: VoiceModeSessionTarget;
}) {
  const { roomId, tenantId } = target;
  // A turn is frozen when it is accepted: the Room composer prepares it when
  // mounted, otherwise the direct sender does. Before it is sent, the turn is
  // matched once against the Voice Mode commands available now; a command
  // decides whether the turn is still sent as a Message.
  const commandContext = {
    client: runtime.client,
    exitVoiceMode: () => setTimeout(exitByVoice),
    queryClient,
    roomId,
    tenantId,
  };
  const prepareMessageWithChannel = (
    text: string,
    eventId: string,
  ): {
    readonly send: VoiceModeTurnSend;
    readonly usesDirectOffscreenSender: boolean;
  } => {
    const prepared = binding(roomId)?.prepareSend(text, eventId);
    if (prepared) {
      return { send: prepared, usesDirectOffscreenSender: false };
    }
    // Like the composer's, the first send fixes the turn's one key.
    let first: { voiceLiveTurn?: Parameters<VoiceModeTurnSend>[0] } | undefined;
    return {
      send: (voiceLiveTurn, onQueued, onCommitted) => {
        first ??= { voiceLiveTurn };
        // Run the exact same main-room + side-chat + owner-matched queue check
        // as `sendVoiceTurnToRoom` BEFORE calling `onQueued` so blocked turns
        // never flash a `sending` snapshot or invoke `POST`.
        if (hasPendingLocalQueueForVoiceRoom(target)) {
          return Promise.reject(
            new Error(
              translate(
                modelRecoveryLingerxMessages.queueMixedOrderBlockedError,
              ),
            ),
          );
        }
        // Without a composer here no live words are shown in this Room.
        onQueued?.();
        return sendVoiceTurnToRoom({
          composition: roomMessageSender(runtime.client),
          eventId,
          onCommitted,
          prefix,
          queryClient,
          target,
          text,
          voiceLiveTurn: first.voiceLiveTurn,
        });
      },
      usesDirectOffscreenSender: true,
    };
  };
  const prepareMessage = (text: string, eventId: string): VoiceModeTurnSend =>
    prepareMessageWithChannel(text, eventId).send;
  let mode: "live" | "dictation" = modes.live ? "live" : "dictation";
  let arbiter: VoiceLiveArbiter | undefined;
  let connection: VoiceLiveConnection | undefined;
  let dictationConnection: VoiceModeConnection | undefined;
  let stopReplyWatcher: (() => void) | undefined;
  let systemTtsSeq = 0;
  // Independent lease-token registry for playback-driven microphone muting so
  // overlapping auto-replies and manual read-aloud handoffs can only release
  // their own lease and never prematurely unmute a newer active speaker.
  const activePlaybackMuteTokens = new Set<symbol>();
  const activeAutoReplyMuteTokens = new Set<symbol>();
  let manualReadAloudMuteToken: symbol | null = null;
  let appliedHardwareMuted = false;
  let hardwareMuteChain: Promise<void> = Promise.resolve();
  let systemTtsResumeTimer: ReturnType<typeof setTimeout> | undefined;
  let systemTtsPlayer:
    | ReturnType<
        typeof import("@/features/voice-settings/voice-tts-player").createVoiceTtsPlayer
      >
    | undefined;
  const clearSystemTtsResumeTimer = () => {
    if (systemTtsResumeTimer !== undefined) {
      clearTimeout(systemTtsResumeTimer);
      systemTtsResumeTimer = undefined;
    }
  };
  const isPlaybackMuteActive = () =>
    mode === "dictation" && activePlaybackMuteTokens.size > 0;
  const desiredHardwareMuted = () =>
    Boolean(muted?.()) || isPlaybackMuteActive();
  // Single serialized promise chain reconciling `userMuted || playbackMuted`
  // onto the physical microphone so concurrent mute/unmute operations never
  // race out of order and user unmute clicks cannot reopen the mic during speech.
  const syncHardwareMute = (): Promise<void> => {
    const run = hardwareMuteChain
      .catch(() => undefined)
      .then(async () => {
        const desired = desiredHardwareMuted();
        if (!entered() && !desired) return;
        if (appliedHardwareMuted === desired) return;
        await controller.setMuted(desired);
        appliedHardwareMuted = desired;
      });
    hardwareMuteChain = run.catch(() => undefined);
    return run;
  };
  const releasePlaybackMuteToken = (token: symbol) => {
    const removedAuto = activeAutoReplyMuteTokens.delete(token);
    const removedPlayback = activePlaybackMuteTokens.delete(token);
    if (!removedAuto && !removedPlayback) return;
    void syncHardwareMute().catch(() => undefined);
  };
  const releaseAllAutoReplyMuteTokens = () => {
    clearSystemTtsResumeTimer();
    if (activeAutoReplyMuteTokens.size === 0) return;
    for (const token of activeAutoReplyMuteTokens) {
      activePlaybackMuteTokens.delete(token);
    }
    activeAutoReplyMuteTokens.clear();
    void syncHardwareMute().catch(() => undefined);
  };
  const acquirePlaybackMute = async (
    token: symbol,
    options?: { readonly autoReply?: boolean },
  ): Promise<void> => {
    if (options?.autoReply) {
      activeAutoReplyMuteTokens.add(token);
    }
    activePlaybackMuteTokens.add(token);
    try {
      await syncHardwareMute();
    } catch (error) {
      activeAutoReplyMuteTokens.delete(token);
      activePlaybackMuteTokens.delete(token);
      if (manualReadAloudMuteToken === token) {
        manualReadAloudMuteToken = null;
      }
      void syncHardwareMute().catch(() => undefined);
      throw error;
    }
  };
  const cancelSystemReplySpeech = () => {
    systemTtsSeq += 1;
    systemTtsPlayer?.stop();
    releaseAllAutoReplyMuteTokens();
  };
  const speakSystemReply = (reply: {
    readonly text: string;
    readonly voice?: string;
    readonly speed?: number;
    readonly volume?: number;
  }) => {
    const seq = ++systemTtsSeq;
    clearSystemTtsResumeTimer();
    if (!entered() || soundOff() || !reply.text.trim()) {
      releaseAllAutoReplyMuteTokens();
      return;
    }
    // Allocate this attempt's own mute lease synchronously BEFORE retiring any
    // superseded auto-reply tokens so `activePlaybackMuteTokens` never drops to
    // zero between overlapping replies.
    const muteToken = Symbol("auto_reply");
    const supersededAutoTokens = [...activeAutoReplyMuteTokens];
    const muteReady = acquirePlaybackMute(muteToken, { autoReply: true });
    for (const oldToken of supersededAutoTokens) {
      activeAutoReplyMuteTokens.delete(oldToken);
      activePlaybackMuteTokens.delete(oldToken);
    }
    // Prevent unhandled rejection if the outer chain aborts before awaiting.
    void muteReady.catch(() => undefined);

    void import("@/features/voice-settings/voice-tts-player")
      .then(async ({ createVoiceTtsPlayer, stripMarkdownForTts }) => {
        if (seq !== systemTtsSeq || !entered() || soundOff()) {
          releasePlaybackMuteToken(muteToken);
          return;
        }
        const spoken = stripMarkdownForTts(reply.text);
        if (!spoken) {
          releasePlaybackMuteToken(muteToken);
          return;
        }
        systemTtsPlayer ??= createVoiceTtsPlayer();
        // Browser speechSynthesis plays via OS audio outside Chromium's WebRTC
        // AEC graph. Require confirmed hardware microphone mute before speaking
        // so loudspeaker output is never re-transcribed as user speech.
        await muteReady;
        if (seq !== systemTtsSeq || !entered() || soundOff()) {
          releasePlaybackMuteToken(muteToken);
          return;
        }
        try {
          await systemTtsPlayer.play({
            engine: "system",
            speed: reply.speed ?? 1,
            text: spoken,
            voice: reply.voice,
            volume: Math.round((reply.volume ?? 1) * 100),
          });
        } finally {
          if (seq === systemTtsSeq && activePlaybackMuteTokens.has(muteToken)) {
            // Brief tail guard so room reverberation clears before unmuting.
            systemTtsResumeTimer = setTimeout(() => {
              systemTtsResumeTimer = undefined;
              if (seq === systemTtsSeq) {
                releasePlaybackMuteToken(muteToken);
              }
            }, 300);
          } else {
            releasePlaybackMuteToken(muteToken);
          }
        }
      })
      .catch(() => {
        releasePlaybackMuteToken(muteToken);
      });
  };
  const ensureReplyWatcher = () => {
    if (stopReplyWatcher || mode !== "dictation") return;
    stopReplyWatcher = watchDictationRoomReplies({
      client: runtime.client,
      queryClient,
      tenantId,
      roomId,
      startedAt,
      isActive: () => entered() && mode === "dictation" && !soundOff(),
      onReply: (reply) => {
        stopReadAloud();
        if (reply.engine === "system") {
          dictationConnection?.cancelReplySpeech?.("system_reply");
          speakSystemReply(reply);
          return;
        }
        cancelSystemReplySpeech();
        dictationConnection?.speakReply?.(reply);
      },
    });
  };
  const prepare = (
    text: string,
    eventId: string,
    continuationOf?: string | null,
  ) => {
    if (arbiter) return arbiter.prepareTurn(eventId, text, continuationOf);
    const { send, usesDirectOffscreenSender } = prepareMessageWithChannel(
      text,
      eventId,
    );
    // Keep the live draft visible until the outbox shows this turn synchronously,
    // avoiding an empty-frame collapse before PendingMessageRow mounts. Bind
    // `sendingImmediately` to THIS turn's prepared channel (not live `binding`),
    // so an off-screen turn that will execute via the direct sender always
    // re-checks `hasPendingLocalQueueForVoiceRoom(target)` even if the composer
    // remounts before handoff.
    return Object.assign(
      (onQueued?: () => void, onCommitted?: (messageId: string) => void) => {
        if (
          usesDirectOffscreenSender &&
          hasPendingLocalQueueForVoiceRoom(target)
        ) {
          return send(undefined, onQueued, onCommitted);
        }
        dictationConnection?.cancelReplySpeech?.("user_turn");
        cancelSystemReplySpeech();
        const trimmed = text.trim();
        if (trimmed) {
          onDictationTurnSent?.({
            id: eventId,
            speaker: "user",
            speakerName: translate(voiceCallMessages.recapSpeakerYou),
            text: trimmed,
            timestampMs: Date.now(),
          });
        }
        return send(undefined, onQueued, onCommitted);
      },
      {
        keepsText: true,
        sendingImmediately: () =>
          usesDirectOffscreenSender
            ? !hasPendingLocalQueueForVoiceRoom(target)
            : true,
      },
    );
  };
  /** Turns already heard keep their arbiter; new turns are dictation. */
  const fallBack = () => {
    mode = "dictation";
    arbiter?.dispose();
    arbiter = undefined;
    connection = undefined;
    onSilenceChange?.(false);
    onLive(undefined);
  };
  const acquireMicrophone = async () => {
    stopReadAloud();
    pauseBotFmForExclusiveAudio();
    const control = hardware();
    if (control?.acquireComposerMicrophone)
      return control.acquireComposerMicrophone({
        resumeListening: false,
      });
    const release = await tryAcquireVoicePublisherLease(tenantId);
    if (!release) throw new Error(translate(m.microphoneOtherTab));
    return async () => release();
  };
  const openLive = (
    receive: Parameters<typeof openVoiceMode>[0]["receive"],
    fail: (error: unknown) => void,
    microphone: Parameters<typeof openVoiceMode>[0]["microphone"],
    signal: AbortSignal,
  ) => {
    let transcript: readonly VoiceLiveLine[] = [];
    let thinking = false;
    let waking = true;
    const live = createVoiceLiveArbiter({
      voiceSessionId: () => connection?.voiceSessionId,
      active: () => connection?.active() ?? false,
      send: (event) => connection?.send(event),
      context: commandContext,
      prepare: prepareMessage,
      page: { state: voicePageState, read: readVoicePage },
      onTranscript: (next) => {
        transcript = next;
        if (arbiter === live)
          onLive({ connection, thinking, transcript, waking });
      },
      onThinking: (next) => {
        thinking = next;
        if (arbiter === live)
          onLive({ connection, thinking, transcript, waking });
      },
    });
    arbiter = live;
    onLive({});
    return openVoiceLive({
      client: runtime.client,
      roomId,
      ...(modes.liveEngine ? { liveEngine: modes.liveEngine } : {}),
      acquireMicrophone,
      deviceId: hardware()?.boundDevice?.deviceId,
      receive,
      runtime: live.receive,
      fail: (error) => {
        if (arbiter !== live) return;
        fallBack();
        fail(
          new VoiceModeReopen(
            error instanceof Error && error.message.trim()
              ? translate(m.continuingAsDictationWithReason, {
                  reason: error.message.trim(),
                })
              : translate(m.continuingAsDictation),
          ),
        );
      },
      level: onLevel,
      onSilenceChange: (silent) => {
        if (arbiter === live) onSilenceChange?.(silent);
      },
      microphone,
      channel: (opened) => {
        if (arbiter !== live) return;
        connection = opened;
        onLive({ connection, thinking, transcript, waking });
      },
      providerReady: (ready) => {
        if (arbiter !== live) return;
        waking = !ready;
        onLive({ connection, thinking, transcript, waking });
      },
      audible: live.audible,
      beforeClose: live.settle,
      soundOff: soundOff(),
      signal,
    });
  };
  const controller = new VoiceModeController({
    open: async (receive, fail, microphone) => {
      const abort = new AbortController();
      abortRef.current = abort;
      if (mode === "live")
        try {
          return await openLive(receive, fail, microphone, abort.signal);
        } catch (error) {
          if (abort.signal.aborted) throw error;
          // Not available or not ready: continue as dictation at once.
          fallBack();
          if (!modes.dictation) throw error;
        }
      ensureReplyWatcher();
      return openVoiceMode({
        client: runtime.client,
        events: runtime.voiceEvents,
        roomId,
        // The entry button is enabled only after this same policy has been
        // loaded, so the transport need not spend another startup RTT on it.

        receive,
        fail,
        signal: abort.signal,
        level: onLevel,
        onSilenceChange,
        microphone,
        onConnection: (opened) => {
          const wrapped = opened
            ? {
                ...opened,
                setSoundOff: opened.setSoundOff
                  ? (next: boolean) => {
                      if (next) cancelSystemReplySpeech();
                      opened.setSoundOff?.(next);
                    }
                  : undefined,
                cancelReplySpeech: opened.cancelReplySpeech
                  ? (reason?: string) => {
                      cancelSystemReplySpeech();
                      opened.cancelReplySpeech?.(reason);
                    }
                  : undefined,
              }
            : undefined;
          dictationConnection = wrapped;
          onDictationConnection?.(wrapped);
        },
        soundOff: soundOff(),
        deviceId: hardware()?.boundDevice?.deviceId,
        acquireMicrophone,
      });
    },
    send: (turn) => prepare(turn.text, turn.id, turn.continuationOf)(),
    prepareSend: (turn) => prepare(turn.text, turn.id, turn.continuationOf),
  });
  setController(controller);
  onSyncHardwareMute?.(syncHardwareMute);
  // Hold a dedicated dictation microphone mute lease across manual read-aloud
  // and return the serialized hardware-mute promise (propagating rejection so
  // read-aloud fails closed if hardware mute fails instead of speaking unmuted).
  const unregisterReadAloudExclusiveAudio =
    registerReadAloudExclusiveAudioHandler(() => {
      let ready: Promise<void> | undefined;
      if (mode === "dictation" && entered()) {
        clearSystemTtsResumeTimer();
        const previousManualToken = manualReadAloudMuteToken;
        const nextManualToken = Symbol("manual_read_aloud");
        manualReadAloudMuteToken = nextManualToken;
        ready = acquirePlaybackMute(nextManualToken);
        if (previousManualToken) {
          activePlaybackMuteTokens.delete(previousManualToken);
        }
      }
      cancelSystemReplySpeech();
      dictationConnection?.cancelReplySpeech?.("read_aloud");
      return ready;
    });
  const unsubscribeReadAloud = subscribeReadAloud(() => {
    const active = getReadAloudSnapshot().status !== "idle";
    const shouldHold = mode === "dictation" && entered() && active;
    if (shouldHold || !manualReadAloudMuteToken) return;
    const token = manualReadAloudMuteToken;
    manualReadAloudMuteToken = null;
    releasePlaybackMuteToken(token);
  });
  const unsubscribe = controller.subscribe((next) => {
    onState(next);
    if (entered()) binding(roomId)?.onChange(present(next));
  });
  const depart = () => {
    cancelSystemReplySpeech();
    void controller.pause();
    abortRef.current?.abort();
  };
  window.addEventListener("pagehide", depart);
  void controller.start();
  return () => {
    unregisterReadAloudExclusiveAudio();
    unsubscribeReadAloud();
    onSyncHardwareMute?.(undefined);
    manualReadAloudMuteToken = null;
    activePlaybackMuteTokens.clear();
    activeAutoReplyMuteTokens.clear();
    stopReplyWatcher?.();
    stopReplyWatcher = undefined;
    cancelSystemReplySpeech();
    dictationConnection?.cancelReplySpeech?.("session_close");
    dictationConnection = undefined;
    onDictationConnection?.(undefined);
    unsubscribe();
    window.removeEventListener("pagehide", depart);
    abortRef.current?.abort();
    void Promise.all([controller.pause(), controller.whenDeliverySettles()]);
    arbiter?.dispose();
    setController(undefined);
  };
}

/**
 * Drains an exiting session, then hands its final words back: to the Room
 * composer when it is mounted, otherwise to that Room's draft.
 */
export async function finishVoiceModeSession({
  before,
  binding,
  controller,
  drained,
  prefix,
  present,
  target,
}: {
  before: VoiceModeState;
  binding: () => VoiceModeRoomBinding | undefined;
  controller: VoiceModeController | undefined;
  /** Pause and delivery drain, started synchronously when the Human exits. */
  drained: Promise<unknown>;
  prefix: VoiceTurnPrefix;
  present: (
    state: VoiceModeState,
    extra: Partial<VoiceModePresentation>,
  ) => VoiceModePresentation;
  target: VoiceModeSessionTarget;
}) {
  await drained;
  const finalState = controller?.getState() ?? before;
  const composer = binding();
  if (composer)
    composer.onChange(
      present(finalState, {
        entered: false,
        expectedText: before.text,
        status: "paused",
      }),
    );
  else if (finalState.text.trim())
    keepUnsentVoiceText(target, prefix, finalState.text);
}

/** The longest an exit may hold the window before it closes regardless. */
export const voiceModeExitCeilingMs = 30_000;

const idleState: VoiceModeState = {
  status: "idle",
  text: "",
  sending: false,
  flushing: false,
};

interface Run {
  prefix: VoiceTurnPrefix;
  sourceId: string;
  startedAt: string;
  target: VoiceModeSessionTarget;
}

/**
 * Owns the one Voice Mode session for the app shell: its run, controller and
 * transport, and the snapshot the provider renders. Room composers come and
 * go through `bindings`; the session never depends on which one is mounted.
 */
export function createVoiceModeSessionEngine({
  bindings,
  deps,
  publish,
  publishLevel,
}: {
  bindings: Map<string, VoiceModeRoomBinding>;
  deps: () => {
    hardware: ReturnType<typeof useOptionalVoiceControl>;
    queryClient: QueryClient | undefined;
    runtime: TeamHubRuntime | null;
  };
  publish: (session: VoiceModeSession | undefined) => void;
  /** The microphone level arrives about every 50 ms; it skips the session. */
  publishLevel: (level: number) => void;
}) {
  let run: Run | undefined;
  let state = idleState;
  let muted = false;
  let microphoneSilent = false;
  let soundOff = false;
  let live: LiveView | undefined;
  let dictationConnection: VoiceModeConnection | undefined;
  let dictationUserTurns: VoiceCallTranscriptEntry[] = [];
  let latestLiveTranscript: readonly VoiceLiveLine[] = [];
  let sessionMode: "live" | "dictation" = "dictation";
  let entered = false;
  let closing = false;
  let exitPromise: Promise<void> | undefined;
  let controller: VoiceModeController | undefined;
  let syncSessionHardwareMute: (() => Promise<void>) | undefined;
  let stop: (() => void) | undefined;
  const abortRef: { current: AbortController | undefined } = {
    current: undefined,
  };
  const snapshot = () =>
    publish(
      run && {
        closing,
        entered,
        live: live && liveView(),
        ...(live || !dictationConnection?.setSoundOff
          ? {}
          : { replySoundOff: soundOff }),
        microphoneSilent,
        muted,
        prefix: run.prefix,
        sourceId: run.sourceId,
        startedAt: run.startedAt,
        state,
        target: run.target,
      },
    );
  const liveView = (): VoiceModeLivePresentation => ({
    soundOff,
    thinking: Boolean(live?.thinking),
    transcript: live?.transcript ?? [],
    waking: live?.waking ?? true,
  });
  const present = (
    current: Run,
    next: VoiceModeState,
    extra: Partial<VoiceModePresentation> = {},
  ): VoiceModePresentation => ({
    entered: true,
    text: next.text,
    heardTurns: next.heardTurns,
    speakingText: next.speakingText,
    speakingTurnId: next.speakingTurnId,
    error: next.error,
    errorCode: next.errorCode,
    status: next.status,
    microphoneActive: next.microphoneActive,
    sending: next.sending,
    flushing: next.flushing,
    sourceId: current.sourceId,
    prefix: current.prefix.body,
    ...extra,
  });

  const engine = {
    start(
      target: VoiceModeSessionTarget,
      prefix: VoiceTurnPrefix,
      modes: VoiceModeModes = { dictation: true, live: false },
    ) {
      const { hardware, queryClient, runtime } = deps();
      if (run || !runtime) return;
      const current: Run = {
        prefix,
        // Plain-http origins have no crypto.randomUUID.
        sourceId:
          globalThis.crypto?.randomUUID?.() ??
          `voice-${Date.now()}-${Math.random().toString(16).slice(2)}`,
        startedAt: new Date().toISOString(),
        target,
      };
      run = current;
      entered = true;
      muted = false;
      microphoneSilent = false;
      soundOff = false;
      live = undefined;
      dictationConnection = undefined;
      dictationUserTurns = [];
      latestLiveTranscript = [];
      sessionMode = modes.live ? "live" : "dictation";
      state = { ...idleState, status: "connecting" };
      snapshot();
      bindings.get(target.roomId)?.onChange(present(current, state));
      stop = runVoiceModeSession({
        abortRef,
        binding: (roomId) => bindings.get(roomId),
        entered: () => entered,
        exitByVoice: () => {
          void engine.exit();
        },
        hardware: () => deps().hardware ?? hardware,
        modes,
        muted: () => muted,
        onDictationConnection: (next) => {
          dictationConnection = next;
          snapshot();
        },
        onDictationTurnSent: (entry) => {
          dictationUserTurns = [...dictationUserTurns, entry];
        },
        onLevel: publishLevel,
        onLive: (next) => {
          live = next;
          if (next?.transcript?.length) {
            latestLiveTranscript = next.transcript;
          }
          snapshot();
        },
        onSilenceChange: (silent) => {
          const next = silent && !muted;
          if (next === microphoneSilent) return;
          microphoneSilent = next;
          snapshot();
        },
        onState: (next) => {
          state = next;
          if (!next.microphoneActive && microphoneSilent)
            microphoneSilent = false;
          snapshot();
        },
        onSyncHardwareMute: (sync) => {
          syncSessionHardwareMute = sync;
        },
        prefix,
        present: (next) => present(current, next),
        queryClient,
        runtime,
        setController: (next) => {
          controller = next;
        },
        soundOff: () => soundOff,
        startedAt: current.startedAt,
        target,
      });
    },
    exit({ switchingToMeeting = false } = {}) {
      const current = run;
      if (!current || !entered) return exitPromise;
      entered = false;
      closing = true;
      const before = controller?.getState() ?? idleState;
      const exiting = controller;
      snapshot();
      closeVoicePip("voice-mode");
      bindings
        .get(current.target.roomId)
        ?.onChange(
          present(current, before, { entered: false, status: "closing" }),
        );
      // Stop the physical microphone and reply audio at once; keep the session
      // until trailing text has drained and the shared microphone lease is released.
      dictationConnection?.cancelReplySpeech?.("session_close");
      abortRef.current?.abort();
      // The window always closes: past the ceiling a stuck send or shutdown
      // stops holding it, and unsent words still return to the draft.
      const microphoneClosed = exiting?.pause();
      const drained = Promise.race([
        Promise.all([
          microphoneClosed,
          switchingToMeeting ? undefined : exiting?.whenDeliverySettles(),
        ]),
        new Promise<void>((resolve) =>
          setTimeout(resolve, voiceModeExitCeilingMs),
        ),
      ]);
      const finished = finishVoiceModeSession({
        before,
        binding: () => bindings.get(current.target.roomId),
        controller: exiting,
        drained,
        prefix: current.prefix,
        present: (next, extra) => present(current, next, extra),
        target: current.target,
      })
        .catch(() => undefined)
        .then(() => {
          try {
            const assistantName =
              current.target.recipient?.kind === "agent"
                ? current.target.recipient.display_name
                : current.target.roomName || "Another Me";
            const youLabel = translate(voiceCallMessages.recapSpeakerYou);
            const collected: VoiceCallTranscriptEntry[] = [];
            if (latestLiveTranscript.length > 0) {
              for (const line of latestLiveTranscript) {
                const text = line.text.trim();
                if (!text) continue;
                collected.push({
                  id: line.id,
                  speaker: line.speaker === "you" ? "user" : "assistant",
                  speakerName:
                    line.speaker === "you" ? youLabel : assistantName,
                  text,
                  timestampMs: Date.now(),
                });
              }
            } else {
              const cached = deps().queryClient?.getQueryData<
                InfiniteData<TeamHubMessagePage>
              >(
                roomMessagesQueryKey(
                  current.target.tenantId,
                  current.target.roomId,
                ),
              );
              const startedMs = Date.parse(current.startedAt);
              const pages = cached?.pages;
              if (pages && Number.isFinite(startedMs)) {
                for (let idx = pages.length - 1; idx >= 0; idx -= 1) {
                  for (const msg of pages[idx]?.items ?? []) {
                    const createdMs = Date.parse(msg.created_at);
                    const trimmed =
                      typeof msg.raw_message === "string"
                        ? msg.raw_message.trim()
                        : "";
                    if (
                      !Number.isFinite(createdMs) ||
                      createdMs < startedMs ||
                      !trimmed
                    ) {
                      continue;
                    }
                    const isUser = msg.author.kind === "human";
                    collected.push({
                      id: msg.id,
                      speaker: isUser ? "user" : "assistant",
                      speakerName: isUser
                        ? youLabel
                        : msg.author.display_name || assistantName,
                      text: trimmed,
                      timestampMs: createdMs || Date.now(),
                    });
                  }
                }
              }
              if (collected.length === 0) {
                collected.push(...dictationUserTurns);
              }
            }

            const summary = buildVoiceCallSummaryRecord({
              callId: current.sourceId,
              tenantId: current.target.tenantId,
              roomId: current.target.roomId,
              roomName: current.target.roomName,
              assistantName,
              assistantActorId:
                current.target.recipient?.kind === "agent"
                  ? current.target.recipient.id
                  : undefined,
              mode: latestLiveTranscript.length > 0 ? "live" : sessionMode,
              startedAt: current.startedAt,
              endedAt: new Date().toISOString(),
              transcript: collected,
            });
            if (summary) {
              recordVoiceCallSummary(summary);
            }
          } catch {
            // Summary creation is best-effort and must never disturb call exit.
          }
          stop?.();
          stop = undefined;
          run = undefined;
          closing = false;
          microphoneSilent = false;
          state = idleState;
          live = undefined;
          dictationConnection = undefined;
          dictationUserTurns = [];
          latestLiveTranscript = [];
          publishLevel(0);
          snapshot();
        });
      // A mode switch must wait for the microphone even if the UI reaches its
      // deadline for preserving the last turn.
      exitPromise = Promise.all([finished, microphoneClosed]).then(() => {
        exitPromise = undefined;
      });
      return exitPromise;
    },
    /** A composer that mounts mid-session resumes the live presentation. */
    resume(roomId: string, binding: VoiceModeRoomBinding) {
      if (run?.target.roomId === roomId && entered)
        binding.onChange(present(run, controller?.getState() ?? state));
    },
    retry() {
      void controller?.retry();
    },
    async setMuted(next: boolean) {
      const previous = muted;
      muted = next;
      if (next) microphoneSilent = false;
      snapshot();
      try {
        if (syncSessionHardwareMute) {
          await syncSessionHardwareMute();
        } else {
          await controller?.setMuted(next);
        }
      } catch {
        muted = previous;
        snapshot();
      }
    },
    /** Silences reply audio playback only; the microphone keeps listening. */
    setSoundOff(next: boolean) {
      soundOff = next;
      live?.connection?.setSoundOff(next);
      dictationConnection?.setSoundOff?.(next);
      snapshot();
    },
    dispose() {
      closeVoicePip("voice-mode");
      stop?.();
      stop = undefined;
      run = undefined;
    },
  };
  return engine;
}

export type VoiceModeSessionEngine = ReturnType<
  typeof createVoiceModeSessionEngine
>;
