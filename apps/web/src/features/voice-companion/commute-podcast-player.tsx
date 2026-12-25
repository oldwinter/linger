import {
  AlarmClockIcon,
  ArrowRight01Icon,
  AudioWave01Icon,
  Cancel01Icon,
  CheckmarkCircle02Icon,
  HeadphonesIcon,
  Message01Icon,
  Mic01Icon,
  NextIcon,
  PauseIcon,
  PlayIcon,
  PreviousIcon,
  RefreshIcon,
  StopIcon,
  UserIcon,
  UserMultipleIcon,
} from "@hugeicons/core-free-icons";
import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useInRouterContext } from "react-router";

import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/field";
import { FormFeedback } from "@/components/ui/form-feedback";
import { Icon } from "@/components/ui/icon";
import {
  SegmentedTabs,
  type SegmentedTab,
} from "@/components/ui/segmented-tabs";
import { StatusPill } from "@/components/ui/status-pill";
import {
  pauseBotFmForExclusiveAudio,
  registerBotFmExclusiveAudioListener,
} from "@/features/bot-fm/store";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import type {
  BargeInHandoffPayload,
  BargeInReceipt,
  BriefingChapterManifest,
  BriefingContextCounts,
  BriefingPodcastStyle,
  BriefingRoutineState,
  BriefingSessionView,
  PlaybackCommandRequest,
} from "./types";
import { voiceCompanionStrings as m } from "./voice-companion.messages";
import { voiceCompanionUxMessages as ux } from "./voice-companion-ux.messages";
import {
  base64ToAudioUrl,
  bytesToBase64,
  encodeMonoPcm16Wav,
  formatTimeMs,
} from "./wav-utils";

const PLAYBACK_SPEEDS = [0.75, 1, 1.25, 1.5, 2] as const;
const HOLD_THRESHOLD_MS = 300;
const MAX_PTT_SECONDS = 30;

interface ActiveVoiceCapture {
  readonly stream: MediaStream;
  readonly audioContext: AudioContext;
  readonly source: MediaStreamAudioSourceNode;
  readonly processor: ScriptProcessorNode;
  readonly zeroGain: GainNode | null;
  readonly chunks: Float32Array[];
  readonly sampleRate: number;
  readonly intervalId: number;
}

function stopMediaTracks(stream: MediaStream): void {
  for (const track of stream.getTracks()) {
    track.stop();
  }
}

function teardownVoiceCapture(capture: ActiveVoiceCapture): void {
  window.clearInterval(capture.intervalId);
  capture.processor.onaudioprocess = null;
  try {
    capture.source.disconnect();
  } catch {
    // Already disconnected.
  }
  try {
    capture.processor.disconnect();
  } catch {
    // Already disconnected.
  }
  if (capture.zeroGain) {
    try {
      capture.zeroGain.disconnect();
    } catch {
      // Already disconnected.
    }
  }
  stopMediaTracks(capture.stream);
  void capture.audioContext.close().catch(() => {});
}

function findChapterForPositionMs(
  chapters: readonly BriefingChapterManifest[],
  positionMs: number,
): BriefingChapterManifest | null {
  const clamped = Math.max(0, positionMs);
  return (
    chapters.find(
      (chapter) => clamped >= chapter.startMs && clamped < chapter.endMs,
    ) ??
    chapters.at(-1) ??
    null
  );
}

function isAutoplayBlockedError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const name = "name" in error ? String(error.name) : "";
  return name === "NotAllowedError";
}

function isAbortError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const name = "name" in error ? String(error.name) : "";
  return name === "AbortError";
}

function isPointerOutsideElement(
  clientX: number,
  clientY: number,
  element: HTMLElement,
): boolean {
  const rect = element.getBoundingClientRect();
  if (rect.width <= 0 && rect.height <= 0) return false;
  return (
    clientX < rect.left ||
    clientX > rect.right ||
    clientY < rect.top ||
    clientY > rect.bottom
  );
}

export interface CommutePodcastPlayerProps {
  readonly session: BriefingSessionView | null;
  readonly isHydratingContext?: boolean;
  readonly isGenerating?: boolean;
  readonly isControlling?: boolean;
  readonly simpleMode?: boolean;
  readonly errorMessage?: string | null;
  readonly tenantId?: string;
  readonly contextCounts?: BriefingContextCounts;
  readonly morningRoutine?: BriefingRoutineState;
  readonly onScheduleMorningRoutine?: () => Promise<void> | void;
  readonly chapterAudioUrl?: (
    briefingId: string,
    chapterIndex: number,
  ) => string;
  readonly onTranscribeAudio?: (wavBase64: string) => Promise<string>;
  readonly bargeInReceipt?: BargeInReceipt | null;
  readonly onClearBargeInReceipt?: () => void;
  readonly onGenerateBriefing: (
    style: BriefingPodcastStyle,
  ) => Promise<void> | void;
  readonly onControlPlayback: (
    briefingId: string,
    command: PlaybackCommandRequest,
  ) => Promise<BargeInHandoffPayload | undefined> | void;
  readonly onBargeInHandoff?: (
    handoff: BargeInHandoffPayload,
  ) => Promise<BargeInReceipt | void> | BargeInReceipt | void;
}

/**
 * Daily Commute Briefing Podcast player with server-hydrated context counts,
 * one-click morning routine scheduling, real WAV streaming/base64 chapter
 * audio playback, synchronized transcript highlighting, and dual-mode
 * Push-to-Talk microphone + keyboard Barge-In handoff to Another Me.
 */
export function CommutePodcastPlayer({
  bargeInReceipt: controlledReceipt,
  chapterAudioUrl,
  contextCounts,
  errorMessage,
  isControlling = false,
  isGenerating = false,
  isHydratingContext = false,
  morningRoutine,
  onBargeInHandoff,
  onClearBargeInReceipt,
  onControlPlayback,
  onGenerateBriefing,
  onScheduleMorningRoutine,
  onTranscribeAudio,
  session,
  simpleMode = false,
  tenantId,
}: CommutePodcastPlayerProps) {
  const t = useT();
  const inRouter = useInRouterContext();
  const manifest = session?.manifest ?? null;
  const playback = session?.playback ?? null;
  const playerScopeKey = `${tenantId ?? ""}:${manifest?.id ?? ""}`;

  const [prevScopeKey, setPrevScopeKey] = useState(playerScopeKey);
  const [selectedStyle, setSelectedStyle] = useState<BriefingPodcastStyle>(
    manifest?.style ?? "duo",
  );
  const [bargeInDraft, setBargeInDraft] = useState("");
  const [bargeInOpen, setBargeInOpen] = useState(false);
  const [bargeInFailed, setBargeInFailed] = useState(false);
  const [localReceipt, setLocalReceipt] = useState<BargeInReceipt | null>(null);
  const [autoplayBlockedForKey, setAutoplayBlockedForKey] = useState<
    string | null
  >(null);
  const [audioErrorForKey, setAudioErrorForKey] = useState<string | null>(null);

  const [fallbackChapterKey, setFallbackChapterKey] = useState<string | null>(
    null,
  );
  const [livePosition, setLivePosition] = useState<{
    readonly key: string;
    readonly positionMs: number;
  } | null>(null);
  const [isRecordingVoice, setIsRecordingVoice] = useState(false);
  const [recordingSeconds, setRecordingSeconds] = useState(0);
  const [isTranscribing, setIsTranscribing] = useState(false);
  const [voiceCaptureError, setVoiceCaptureError] = useState<string | null>(
    null,
  );

  if (prevScopeKey !== playerScopeKey) {
    setPrevScopeKey(playerScopeKey);
    setSelectedStyle(manifest?.style ?? "duo");
    setBargeInDraft("");
    setBargeInOpen(false);
    setBargeInFailed(false);
    setLocalReceipt(null);
    setAutoplayBlockedForKey(null);
    setAudioErrorForKey(null);
    setFallbackChapterKey(null);
    setLivePosition(null);
    setVoiceCaptureError(null);
  }

  const chapterAudioRef = useRef<HTMLAudioElement>(null);
  const ackAudioRef = useRef<HTMLAudioElement>(null);
  const voiceCaptureRef = useRef<ActiveVoiceCapture | null>(null);
  const mountedRef = useRef(true);
  const startingCaptureRef = useRef(false);
  const submittingBargeInRef = useRef(false);
  const pointerDownAtRef = useRef<number | null>(null);
  const activePointerIdRef = useRef<number | null>(null);
  const activePointerTargetRef = useRef<HTMLElement | null>(null);
  const suppressNextClickRef = useRef(false);
  const suppressClickResetTimerRef = useRef<number | null>(null);
  const pendingChapterSeekRef = useRef<{
    readonly briefingId: string;
    readonly chapterIndex: number;
    readonly offsetSec: number;
  } | null>(null);
  const prevPlayingRef = useRef(false);
  const bargeInContainerRef = useRef<HTMLDivElement>(null);
  const focusStateRef = useRef<{
    readonly briefingId: string | null;
    readonly isPlaying: boolean;
    readonly onControlPlayback: CommutePodcastPlayerProps["onControlPlayback"];
  }>({
    briefingId: null,
    isPlaying: false,
    onControlPlayback,
  });
  const stopVoiceCaptureRef = useRef<() => void>(() => {});

  const isPlaying = playback?.kind === "playing";
  const isHandedOff = playback?.kind === "handed_off";
  const chapters: readonly BriefingChapterManifest[] = Array.isArray(
    manifest?.chapters,
  )
    ? manifest.chapters.filter((chapter) => Number.isInteger(chapter?.index))
    : [];
  const activeChapter = playback
    ? (chapters.find((chapter) => chapter.index === playback.chapterIndex) ??
      chapters[0] ??
      null)
    : null;

  const activeReceipt = controlledReceipt ?? localReceipt;
  const chapterKey =
    manifest && activeChapter ? `${manifest.id}:${activeChapter.index}` : null;
  const streamUrl =
    manifest &&
    activeChapter &&
    manifest.audioFormat === "audio/wav" &&
    chapterAudioUrl
      ? chapterAudioUrl(manifest.id, activeChapter.index)
      : null;
  const shouldUseBase64Chapter = Boolean(
    activeChapter?.audioBase64 &&
    (!streamUrl || fallbackChapterKey === chapterKey),
  );

  const decodedChapterAudio = useMemo(() => {
    if (!shouldUseBase64Chapter || !activeChapter?.audioBase64) return null;
    return base64ToAudioUrl(
      activeChapter.audioBase64,
      activeChapter.contentType ?? "audio/wav",
    );
  }, [
    activeChapter?.audioBase64,
    activeChapter?.contentType,
    shouldUseBase64Chapter,
  ]);

  useEffect(() => {
    return () => {
      decodedChapterAudio?.revoke();
    };
  }, [decodedChapterAudio]);

  const resolvedChapterAudioSrc = shouldUseBase64Chapter
    ? (decodedChapterAudio?.url ?? null)
    : streamUrl;
  const chapterAudioPlayKey = resolvedChapterAudioSrc
    ? `${chapterKey ?? "briefing"}:${resolvedChapterAudioSrc}`
    : null;
  const hasAudioError = Boolean(
    chapterAudioPlayKey && audioErrorForKey === chapterAudioPlayKey,
  );
  const effectiveIsPlaying = isPlaying && !hasAudioError;
  const showAutoplayBlocked = Boolean(
    effectiveIsPlaying &&
    chapterAudioPlayKey &&
    autoplayBlockedForKey === chapterAudioPlayKey,
  );
  const activeChapterIdx = activeChapter
    ? chapters.findIndex((chapter) => chapter.index === activeChapter.index)
    : -1;
  const skipChapterTarget =
    activeChapterIdx >= 0 && chapters.length > 1
      ? (chapters[activeChapterIdx + 1] ?? chapters[0] ?? null)
      : null;

  // Tear down any active capture or pending seek when switching tenant or briefing.
  useEffect(() => {
    pendingChapterSeekRef.current = null;
    startingCaptureRef.current = false;
    chapterAudioRef.current?.pause();
    ackAudioRef.current?.pause();
    const active = voiceCaptureRef.current;
    if (active) {
      voiceCaptureRef.current = null;
      teardownVoiceCapture(active);
    }
  }, [playerScopeKey]);

  // Sync latest playback state into refs for cross-source audio focus handoff.
  useEffect(() => {
    focusStateRef.current = {
      briefingId: manifest?.id ?? null,
      isPlaying,
      onControlPlayback,
    };
  }, [isPlaying, manifest?.id, onControlPlayback]);

  // Pause Bot FM whenever Commute Briefing enters playing state.
  useEffect(() => {
    const wasPlaying = prevPlayingRef.current;
    prevPlayingRef.current = effectiveIsPlaying;
    if (effectiveIsPlaying && !wasPlaying) {
      pauseBotFmForExclusiveAudio();
    }
  }, [effectiveIsPlaying]);

  // Pause Commute Briefing whenever the user explicitly starts or resumes Bot FM.
  useEffect(() => {
    return registerBotFmExclusiveAudioListener(() => {
      chapterAudioRef.current?.pause();
      ackAudioRef.current?.pause();
      const current = focusStateRef.current;
      if (current.isPlaying && current.briefingId) {
        void current.onControlPlayback(current.briefingId, { action: "pause" });
      }
    });
  }, []);

  // Sync HTMLAudioElement playback state and playbackRate with session state.
  useEffect(() => {
    const audio = chapterAudioRef.current;
    if (!audio || !resolvedChapterAudioSrc || !playback) return;
    audio.playbackRate = playback.playbackRate;
    if (playback.kind === "playing" && !hasAudioError) {
      let cancelled = false;
      void Promise.resolve(audio.play())
        .then(() => {
          if (!cancelled && mountedRef.current) {
            setAutoplayBlockedForKey(null);
            setAudioErrorForKey(null);
          }
        })
        .catch((error: unknown) => {
          if (cancelled || !mountedRef.current) return;
          if (isAutoplayBlockedError(error)) {
            if (chapterAudioPlayKey) {
              setAutoplayBlockedForKey(chapterAudioPlayKey);
            }
            return;
          }
          if (isAbortError(error)) {
            return;
          }
          audio.pause();
          setAutoplayBlockedForKey(null);
          if (chapterAudioPlayKey) {
            setAudioErrorForKey(chapterAudioPlayKey);
          }
          const current = focusStateRef.current;
          if (current.isPlaying && current.briefingId) {
            void current.onControlPlayback(current.briefingId, {
              action: "pause",
            });
          }
        });
      return () => {
        cancelled = true;
      };
    }
    audio.pause();
    return undefined;
  }, [chapterAudioPlayKey, hasAudioError, playback, resolvedChapterAudioSrc]);

  // Play short verbal acknowledgement audio immediately when returned on barge-in.
  const decodedAckAudio = useMemo(() => {
    const raw = activeReceipt?.acknowledgementAudioBase64;
    if (!raw) return null;
    return base64ToAudioUrl(raw, activeReceipt.contentType ?? "audio/wav");
  }, [activeReceipt?.acknowledgementAudioBase64, activeReceipt?.contentType]);

  useEffect(() => {
    return () => {
      decodedAckAudio?.revoke();
    };
  }, [decodedAckAudio]);

  const ackAudioSrc = decodedAckAudio?.url ?? null;

  useEffect(() => {
    const ackAudio = ackAudioRef.current;
    if (!ackAudio || !ackAudioSrc) return;
    pauseBotFmForExclusiveAudio();
    void ackAudio.play().catch(() => {
      // Ignore autoplay blocks in non-interactive test environments.
    });
  }, [ackAudioSrc]);

  // Tear down any active microphone capture and pointer listeners on unmount.
  useEffect(() => {
    mountedRef.current = true;
    const clearTimer = () => {
      if (suppressClickResetTimerRef.current !== null) {
        window.clearTimeout(suppressClickResetTimerRef.current);
        suppressClickResetTimerRef.current = null;
      }
    };
    const releasePointer = () => {
      const pointerId = activePointerIdRef.current;
      const target = activePointerTargetRef.current;
      activePointerIdRef.current = null;
      activePointerTargetRef.current = null;
      if (pointerId === null || !target) return;
      try {
        if (
          typeof target.hasPointerCapture === "function" &&
          typeof target.releasePointerCapture === "function" &&
          target.hasPointerCapture(pointerId)
        ) {
          target.releasePointerCapture(pointerId);
        }
      } catch {
        // Pointer capture may already have been released.
      }
    };
    const handleWindowPointerUp = (event: PointerEvent) => {
      if (pointerDownAtRef.current === null) return;
      if (
        activePointerIdRef.current !== null &&
        event.pointerId !== activePointerIdRef.current
      ) {
        return;
      }
      const downAt = pointerDownAtRef.current;
      const targetElement = activePointerTargetRef.current;
      pointerDownAtRef.current = null;
      releasePointer();
      const targetNode = event.target;
      const releasedInside = Boolean(
        targetElement &&
        targetNode instanceof Node &&
        targetElement.contains(targetNode) &&
        !isPointerOutsideElement(event.clientX, event.clientY, targetElement),
      );
      if (Date.now() - downAt >= HOLD_THRESHOLD_MS && voiceCaptureRef.current) {
        stopVoiceCaptureRef.current();
      }
      if (!releasedInside) {
        clearTimer();
        suppressNextClickRef.current = false;
      } else {
        clearTimer();
        suppressClickResetTimerRef.current = window.setTimeout(() => {
          suppressClickResetTimerRef.current = null;
          suppressNextClickRef.current = false;
        }, 0);
      }
    };
    const handleWindowPointerReset = () => {
      if (pointerDownAtRef.current === null && !suppressNextClickRef.current) {
        return;
      }
      clearTimer();
      releasePointer();
      pointerDownAtRef.current = null;
      suppressNextClickRef.current = false;
    };

    window.addEventListener("pointerup", handleWindowPointerUp);
    window.addEventListener("pointercancel", handleWindowPointerReset);
    window.addEventListener("blur", handleWindowPointerReset);

    return () => {
      mountedRef.current = false;
      startingCaptureRef.current = false;
      window.removeEventListener("pointerup", handleWindowPointerUp);
      window.removeEventListener("pointercancel", handleWindowPointerReset);
      window.removeEventListener("blur", handleWindowPointerReset);
      clearTimer();
      releasePointer();
      pointerDownAtRef.current = null;
      suppressNextClickRef.current = false;
      const active = voiceCaptureRef.current;
      if (!active) return;
      voiceCaptureRef.current = null;
      teardownVoiceCapture(active);
    };
  }, []);

  const styleTabs: readonly SegmentedTab<BriefingPodcastStyle>[] = [
    {
      id: "solo",
      label: (
        <>
          <Icon icon={UserIcon} size={14} />
          <span>{t(m.styleSolo)}</span>
        </>
      ),
    },
    {
      id: "duo",
      label: (
        <>
          <Icon icon={UserMultipleIcon} size={14} />
          <span>{t(m.styleDuo)}</span>
        </>
      ),
    },
  ];

  function focusBargeInInput() {
    bargeInContainerRef.current?.querySelector("input")?.focus();
  }

  function pauseAudioImmediately() {
    chapterAudioRef.current?.pause();
    ackAudioRef.current?.pause();
  }

  function clearSuppressClickResetTimer() {
    if (suppressClickResetTimerRef.current !== null) {
      window.clearTimeout(suppressClickResetTimerRef.current);
      suppressClickResetTimerRef.current = null;
    }
  }

  function scheduleSuppressClickReset() {
    clearSuppressClickResetTimer();
    suppressClickResetTimerRef.current = window.setTimeout(() => {
      suppressClickResetTimerRef.current = null;
      suppressNextClickRef.current = false;
    }, 0);
  }

  function releaseCapturedPointer() {
    const pointerId = activePointerIdRef.current;
    const target = activePointerTargetRef.current;
    activePointerIdRef.current = null;
    activePointerTargetRef.current = null;
    if (pointerId === null || !target) return;
    try {
      if (
        typeof target.hasPointerCapture === "function" &&
        typeof target.releasePointerCapture === "function" &&
        target.hasPointerCapture(pointerId)
      ) {
        target.releasePointerCapture(pointerId);
      }
    } catch {
      // Pointer capture may already have been released.
    }
  }

  function resetPointerStateImmediate() {
    clearSuppressClickResetTimer();
    releaseCapturedPointer();
    pointerDownAtRef.current = null;
    suppressNextClickRef.current = false;
  }

  function applyPendingChapterSeek(audio: HTMLAudioElement) {
    const pending = pendingChapterSeekRef.current;
    if (
      !pending ||
      !manifest ||
      !activeChapter ||
      pending.briefingId !== manifest.id ||
      pending.chapterIndex !== activeChapter.index
    ) {
      return;
    }
    const maxDuration =
      Number.isFinite(audio.duration) && audio.duration > 0
        ? audio.duration
        : activeChapter.durationMs / 1_000;
    audio.currentTime = Math.max(0, Math.min(pending.offsetSec, maxDuration));
    pendingChapterSeekRef.current = null;
  }

  function reportAudioPlaybackFailure() {
    chapterAudioRef.current?.pause();
    setAutoplayBlockedForKey(null);
    if (chapterAudioPlayKey) {
      setAudioErrorForKey(chapterAudioPlayKey);
    }
    const current = focusStateRef.current;
    if (current.isPlaying && current.briefingId) {
      void current.onControlPlayback(current.briefingId, { action: "pause" });
    }
  }

  function handleRetryChapterAudio() {
    pauseBotFmForExclusiveAudio();
    setAudioErrorForKey(null);
    setAutoplayBlockedForKey(null);
    setFallbackChapterKey(null);
    const audio = chapterAudioRef.current;
    if (audio && typeof audio.load === "function") {
      audio.load();
    }
    if (!isPlaying) {
      void sendCommand({ action: "play" });
      return;
    }
    if (!audio) return;
    void Promise.resolve(audio.play())
      .then(() => {
        if (mountedRef.current) {
          setAutoplayBlockedForKey(null);
          setAudioErrorForKey(null);
        }
      })
      .catch((error: unknown) => {
        if (!mountedRef.current) return;
        if (isAutoplayBlockedError(error) && chapterAudioPlayKey) {
          setAutoplayBlockedForKey(chapterAudioPlayKey);
          return;
        }
        if (!isAbortError(error)) {
          reportAudioPlaybackFailure();
        }
      });
  }

  function handleSkipErroredChapter() {
    if (!skipChapterTarget) return;
    pendingChapterSeekRef.current = null;
    setAudioErrorForKey(null);
    setAutoplayBlockedForKey(null);
    setFallbackChapterKey(null);
    if (
      activeChapterIdx >= 0 &&
      chapters[activeChapterIdx + 1]?.index === skipChapterTarget.index
    ) {
      void sendCommand({ action: "next_chapter" });
    } else {
      void sendCommand({
        action: "chapter",
        chapterIndex: skipChapterTarget.index,
      });
    }
  }

  function handleEnableBlockedAudio() {
    pauseBotFmForExclusiveAudio();
    const audio = chapterAudioRef.current;
    if (!audio) return;
    void Promise.resolve(audio.play())
      .then(() => {
        if (mountedRef.current) {
          setAutoplayBlockedForKey(null);
          setAudioErrorForKey(null);
        }
      })
      .catch((error: unknown) => {
        if (!mountedRef.current) return;
        if (isAutoplayBlockedError(error) && chapterAudioPlayKey) {
          setAutoplayBlockedForKey(chapterAudioPlayKey);
          return;
        }
        if (!isAbortError(error)) {
          reportAudioPlaybackFailure();
        }
      });
  }

  async function sendCommand(command: PlaybackCommandRequest) {
    if (!manifest) return undefined;
    if (command.action === "pause" || command.action === "barge_in") {
      pauseAudioImmediately();
    } else if (
      command.action === "play" ||
      command.action === "resume" ||
      (command.action === "complete_handoff" && command.resume !== false)
    ) {
      pauseBotFmForExclusiveAudio();
    }
    try {
      const handoff = await onControlPlayback(manifest.id, command);
      if (handoff && onBargeInHandoff) {
        const maybeReceipt = await onBargeInHandoff(handoff);
        if (maybeReceipt && mountedRef.current) {
          setLocalReceipt(maybeReceipt);
        }
      }
      return handoff;
    } catch (error) {
      if (command.action === "barge_in") {
        throw error;
      }
      return undefined;
    }
  }

  async function submitBargeInUtterance(
    rawUtterance: string,
  ): Promise<boolean> {
    const utterance = rawUtterance.trim();
    if (
      !utterance ||
      !manifest ||
      isControlling ||
      submittingBargeInRef.current
    ) {
      return false;
    }
    submittingBargeInRef.current = true;
    pauseAudioImmediately();
    setVoiceCaptureError(null);
    setBargeInFailed(false);
    setBargeInOpen(true);
    try {
      await sendCommand({ action: "barge_in", utterance });
    } catch (error) {
      if (mountedRef.current) {
        setBargeInFailed(true);
        setVoiceCaptureError(
          error instanceof Error ? error.message : String(error),
        );
      }
      return false;
    } finally {
      submittingBargeInRef.current = false;
    }
    if (mountedRef.current) {
      setBargeInFailed(false);
      setBargeInDraft("");
    }
    return true;
  }

  async function handleSubmitBargeIn() {
    await submitBargeInUtterance(bargeInDraft);
  }

  async function handleResumeAfterHandoff() {
    if (!manifest) return;
    pauseBotFmForExclusiveAudio();
    ackAudioRef.current?.pause();
    setBargeInOpen(false);
    setBargeInFailed(false);
    setVoiceCaptureError(null);
    setLocalReceipt(null);
    onClearBargeInReceipt?.();
    if (
      chapterAudioRef.current &&
      Number.isFinite(chapterAudioRef.current.currentTime)
    ) {
      chapterAudioRef.current.currentTime = Math.max(
        0,
        chapterAudioRef.current.currentTime - 2,
      );
    }
    if (isHandedOff || activeReceipt) {
      await sendCommand({
        action: "complete_handoff",
        resume: true,
        rewindMs: 2_000,
      });
    } else {
      await sendCommand({ action: "resume" });
    }
  }

  async function finalizeVoiceCapture(capture: ActiveVoiceCapture) {
    if (voiceCaptureRef.current === capture) {
      voiceCaptureRef.current = null;
    }
    teardownVoiceCapture(capture);
    if (!mountedRef.current) return;
    setIsRecordingVoice(false);

    const totalLength = capture.chunks.reduce(
      (sum, chunk) => sum + chunk.length,
      0,
    );
    const merged = new Float32Array(Math.max(1, totalLength));
    let offset = 0;
    for (const chunk of capture.chunks) {
      merged.set(chunk, offset);
      offset += chunk.length;
    }

    const wavBytes = encodeMonoPcm16Wav(merged, capture.sampleRate);
    const wavBase64 = bytesToBase64(wavBytes);

    if (!onTranscribeAudio) return;
    setIsTranscribing(true);
    setVoiceCaptureError(null);
    try {
      const transcript = (await onTranscribeAudio(wavBase64)).trim();
      if (!mountedRef.current) return;
      if (!transcript) {
        setVoiceCaptureError(t(m.pushToTalkEmptyTranscript));
        focusBargeInInput();
        return;
      }
      const sent = await submitBargeInUtterance(transcript);
      if (!sent && mountedRef.current) {
        setBargeInDraft((previous) => previous || transcript);
      }
    } catch (error) {
      if (!mountedRef.current) return;
      setVoiceCaptureError(
        error instanceof Error ? error.message : t(m.pushToTalkMicUnsupported),
      );
      focusBargeInInput();
    } finally {
      if (mountedRef.current) {
        setIsTranscribing(false);
      }
    }
  }

  async function startVoiceCapture() {
    if (
      startingCaptureRef.current ||
      voiceCaptureRef.current ||
      isTranscribing
    ) {
      return;
    }
    // Pause briefing audio and Bot FM synchronously (<500ms) on barge-in start.
    pauseAudioImmediately();
    pauseBotFmForExclusiveAudio();
    if (isPlaying) {
      void sendCommand({ action: "pause" });
    }
    setBargeInOpen(true);
    setVoiceCaptureError(null);

    if (
      typeof navigator === "undefined" ||
      !navigator.mediaDevices?.getUserMedia ||
      typeof AudioContext === "undefined"
    ) {
      setVoiceCaptureError(t(m.pushToTalkMicUnsupported));
      focusBargeInInput();
      return;
    }

    startingCaptureRef.current = true;
    let stream: MediaStream | null = null;
    let audioContext: AudioContext | null = null;
    let source: MediaStreamAudioSourceNode | null = null;
    let processor: ScriptProcessorNode | null = null;
    let zeroGain: GainNode | null = null;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          channelCount: 1,
          echoCancellation: true,
          noiseSuppression: true,
        },
      });
      if (!mountedRef.current || !startingCaptureRef.current) {
        stopMediaTracks(stream);
        return;
      }
      audioContext = new AudioContext();
      if (typeof audioContext.resume === "function") {
        await audioContext.resume();
      }
      if (!mountedRef.current || !startingCaptureRef.current) {
        stopMediaTracks(stream);
        void audioContext.close().catch(() => {});
        return;
      }
      source = audioContext.createMediaStreamSource(stream);
      processor = audioContext.createScriptProcessor(4_096, 1, 1);
      zeroGain =
        typeof audioContext.createGain === "function"
          ? audioContext.createGain()
          : null;
      const chunks: Float32Array[] = [];
      processor.onaudioprocess = (event) => {
        const channel = event.inputBuffer.getChannelData(0);
        chunks.push(new Float32Array(channel));
      };
      source.connect(processor);
      if (zeroGain) {
        zeroGain.gain.value = 0;
        processor.connect(zeroGain);
        zeroGain.connect(audioContext.destination);
      } else {
        processor.connect(audioContext.destination);
      }

      const startedAt = Date.now();
      setRecordingSeconds(0);
      setIsRecordingVoice(true);

      const capture: ActiveVoiceCapture = {
        stream,
        audioContext,
        source,
        processor,
        zeroGain,
        chunks,
        sampleRate: audioContext.sampleRate || 16_000,
        intervalId: window.setInterval(() => {
          const elapsed = Math.floor((Date.now() - startedAt) / 1_000);
          setRecordingSeconds(elapsed);
          if (
            elapsed >= MAX_PTT_SECONDS &&
            voiceCaptureRef.current === capture
          ) {
            void finalizeVoiceCapture(capture);
          }
        }, 250),
      };
      voiceCaptureRef.current = capture;
    } catch (error) {
      if (processor) {
        processor.onaudioprocess = null;
        try {
          processor.disconnect();
        } catch {
          // Ignore disconnect errors.
        }
      }
      if (zeroGain) {
        try {
          zeroGain.disconnect();
        } catch {
          // Ignore disconnect errors.
        }
      }
      if (source) {
        try {
          source.disconnect();
        } catch {
          // Ignore disconnect errors.
        }
      }
      if (stream) stopMediaTracks(stream);
      if (audioContext) void audioContext.close().catch(() => {});
      if (!mountedRef.current) return;

      const denied =
        error instanceof Error &&
        (error.name === "NotAllowedError" ||
          error.name === "PermissionDeniedError" ||
          /denied|permission/iu.test(error.message));
      setVoiceCaptureError(
        denied ? t(m.pushToTalkMicDenied) : t(m.pushToTalkMicUnsupported),
      );
      focusBargeInInput();
    } finally {
      startingCaptureRef.current = false;
    }
  }

  function stopVoiceCapture() {
    const active = voiceCaptureRef.current;
    if (!active) return;
    void finalizeVoiceCapture(active);
  }

  function cancelVoiceCapture() {
    startingCaptureRef.current = false;
    resetPointerStateImmediate();
    const active = voiceCaptureRef.current;
    if (active) {
      voiceCaptureRef.current = null;
      teardownVoiceCapture(active);
    }
    setIsRecordingVoice(false);
    setRecordingSeconds(0);
    setVoiceCaptureError(null);
  }

  useEffect(() => {
    stopVoiceCaptureRef.current = stopVoiceCapture;
  });

  const playbackKey = playback
    ? `${playback.kind}:${playback.chapterIndex}:${playback.positionMs}`
    : "";
  const displayedPositionMs =
    isPlaying && livePosition?.key === playbackKey
      ? livePosition.positionMs
      : (playback?.positionMs ?? 0);

  const showInterruptPanel =
    bargeInOpen || isHandedOff || Boolean(activeReceipt);

  const receiptRoomHref =
    activeReceipt && tenantId
      ? `/t/${encodeURIComponent(tenantId)}/rooms/${encodeURIComponent(activeReceipt.roomId)}`
      : null;

  const sourcePills = contextCounts
    ? [
        {
          id: "away",
          label: t(m.contextAwayRecapCount, { count: contextCounts.awayRecap }),
          active: contextCounts.awayRecap > 0,
        },
        {
          id: "calendar",
          label: t(m.contextCalendarCount, {
            count: contextCounts.calendarEvents,
          }),
          active: contextCounts.calendarEvents > 0,
        },
        {
          id: "followUps",
          label: t(m.contextFollowUpsCount, {
            count: contextCounts.meetingFollowUps,
          }),
          active: contextCounts.meetingFollowUps > 0,
        },
        {
          id: "pocketNotes",
          label: t(m.contextPocketNotesCount, {
            count: contextCounts.pocketNotes,
          }),
          active: contextCounts.pocketNotes > 0,
        },
        {
          id: "highlights",
          label: t(m.contextHighlightsCount, {
            count: contextCounts.highlights,
          }),
          active: contextCounts.highlights > 0,
        },
      ]
    : null;

  return (
    <div
      className="flex flex-col gap-5"
      data-voice-companion-section="commute-podcast-player"
    >
      {/* Hidden chapter audio player + verbal acknowledgement clip player */}
      {/* eslint-disable-next-line jsx-a11y/media-has-caption -- synchronized chapter transcript is rendered directly below */}
      <audio
        data-testid="briefing-chapter-audio"
        onCanPlay={(event) => {
          applyPendingChapterSeek(event.currentTarget);
        }}
        onEnded={() => {
          pendingChapterSeekRef.current = null;
          if (activeChapter && activeChapter !== chapters.at(-1)) {
            void sendCommand({ action: "next_chapter" });
          }
        }}
        onError={() => {
          if (
            streamUrl &&
            chapterKey &&
            fallbackChapterKey !== chapterKey &&
            activeChapter?.audioBase64
          ) {
            setAudioErrorForKey(null);
            setFallbackChapterKey(chapterKey);
            return;
          }
          reportAudioPlaybackFailure();
        }}
        onLoadedMetadata={(event) => {
          applyPendingChapterSeek(event.currentTarget);
        }}
        onPlaying={() => {
          setAutoplayBlockedForKey(null);
          setAudioErrorForKey(null);
        }}
        onTimeUpdate={(event) => {
          if (!manifest || !activeChapter || !isPlaying) return;
          const nextMs = Math.min(
            manifest.totalDurationMs,
            activeChapter.startMs +
              Math.round(event.currentTarget.currentTime * 1_000),
          );
          setLivePosition({ key: playbackKey, positionMs: nextMs });
        }}
        preload="metadata"
        ref={chapterAudioRef}
        src={resolvedChapterAudioSrc ?? undefined}
      />
      {/* eslint-disable-next-line jsx-a11y/media-has-caption -- acknowledgement text is rendered visibly inside the receipt card */}
      <audio
        data-testid="barge-in-ack-audio"
        preload="auto"
        ref={ackAudioRef}
        src={ackAudioSrc ?? undefined}
      />

      {/* Header + style toggle + generate/regenerate CTA */}
      <div className="flex flex-wrap items-center justify-between gap-4 sm:flex-nowrap">
        <div className="min-w-0">
          <h2 className="text-base font-medium text-app-ink">
            {t(m.briefingHeading)}
          </h2>
          <p className="mt-1 text-xs text-app-muted">{t(m.briefingSubtitle)}</p>
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-2">
          <SegmentedTabs
            items={styleTabs}
            label={t(m.styleModeLabel)}
            onChange={(nextStyle) => setSelectedStyle(nextStyle)}
            value={selectedStyle}
          />
          {manifest ? (
            <Button
              data-voice-risk="confirm"
              loading={isGenerating}
              onClick={() => {
                void Promise.resolve(onGenerateBriefing(selectedStyle)).catch(
                  () => undefined,
                );
              }}
              tone="primary"
            >
              <Icon icon={RefreshIcon} size={14} />
              {isGenerating ? t(m.generatingBriefing) : t(m.regenerateBriefing)}
            </Button>
          ) : null}
        </div>
      </div>

      {errorMessage ? (
        <FormFeedback tone="danger">{errorMessage}</FormFeedback>
      ) : null}

      {morningRoutine?.errorMessage ? (
        <FormFeedback tone="danger">{morningRoutine.errorMessage}</FormFeedback>
      ) : null}

      {!manifest || !playback ? (
        <section className="overflow-hidden rounded-xl border border-app-border bg-app-surface">
          <div className="flex flex-col justify-between gap-4 p-6 sm:flex-row sm:items-center">
            <div className="flex items-start gap-3.5">
              <div className="mt-0.5 flex size-9 shrink-0 items-center justify-center rounded-lg border border-app-border bg-app-surface-soft text-app-muted">
                <Icon icon={HeadphonesIcon} size={18} />
              </div>
              <div className="min-w-0">
                <h3 className="text-sm font-medium text-app-ink">
                  {t(m.briefingEmptyTitle)}
                </h3>
                <p className="mt-1 max-w-lg text-xs leading-relaxed text-app-muted">
                  {t(m.briefingEmptyBody)}
                </p>
              </div>
            </div>

            <div className="flex shrink-0 flex-wrap items-center gap-2">
              <Button
                data-voice-risk="confirm"
                disabled={isHydratingContext}
                loading={isGenerating}
                onClick={() => {
                  void Promise.resolve(onGenerateBriefing(selectedStyle)).catch(
                    () => undefined,
                  );
                }}
                tone="primary"
              >
                <Icon icon={AudioWave01Icon} size={14} />
                {isGenerating ? t(m.generatingBriefing) : t(m.generateBriefing)}
              </Button>

              {morningRoutine?.supported && onScheduleMorningRoutine ? (
                <Button
                  data-voice-risk="confirm"
                  disabled={
                    morningRoutine.scheduled || morningRoutine.isPending
                  }
                  loading={morningRoutine.isPending}
                  onClick={() => {
                    void onScheduleMorningRoutine();
                  }}
                  tone="secondary"
                >
                  <Icon
                    icon={
                      morningRoutine.scheduled
                        ? CheckmarkCircle02Icon
                        : AlarmClockIcon
                    }
                    size={14}
                  />
                  {morningRoutine.isPending
                    ? t(m.schedulingMorningRoutine)
                    : morningRoutine.scheduled
                      ? t(m.morningRoutineScheduled)
                      : t(m.scheduleMorningRoutine)}
                </Button>
              ) : null}
            </div>
          </div>

          {sourcePills ? (
            <div
              className="border-t border-app-border bg-app-surface-soft/55 px-6 py-4"
              data-testid="briefing-context-counts"
            >
              <p className="text-xs font-medium text-app-muted">
                {t(m.contextSourcesHeading)}
              </p>
              <div className="mt-3 grid grid-cols-2 gap-2.5 sm:grid-cols-5">
                {sourcePills.map((pill) => (
                  <div
                    className="flex items-center gap-2 rounded-lg border border-app-border/80 bg-app-surface px-3 py-2 text-xs tabular-nums"
                    key={pill.id}
                  >
                    <span
                      aria-hidden="true"
                      className={`size-1.5 shrink-0 rounded-full ${
                        pill.active ? "bg-app-info" : "bg-app-muted/45"
                      }`}
                    />
                    <span
                      className={
                        pill.active
                          ? "truncate font-medium text-app-ink"
                          : "truncate text-app-muted"
                      }
                    >
                      {pill.label}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          ) : null}
        </section>
      ) : (
        <>
          {/* Main audio player surface */}
          <section className="rounded-xl border border-app-border bg-app-surface p-4 shadow-sm">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="min-w-0">
                <h3 className="truncate text-sm font-semibold text-app-ink">
                  {manifest.title}
                </h3>
                <p className="mt-0.5 text-xs text-app-muted">
                  {activeChapter
                    ? `${activeChapter.speaker} · ${activeChapter.title}`
                    : manifest.title}
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                <StatusPill tone="info">
                  {manifest.style === "duo" ? t(m.styleDuo) : t(m.styleSolo)}
                </StatusPill>
                <StatusPill tone="neutral">
                  {manifest.generatedBy === "local_llm"
                    ? simpleMode
                      ? t(ux.generatedByLocalSimple)
                      : t(m.generatedByLocalLlm)
                    : t(m.generatedByFallback)}
                </StatusPill>
                {morningRoutine?.supported && onScheduleMorningRoutine ? (
                  <Button
                    data-voice-risk="confirm"
                    disabled={
                      morningRoutine.scheduled || morningRoutine.isPending
                    }
                    onClick={() => {
                      void onScheduleMorningRoutine();
                    }}
                    size="compact"
                    tone="secondary"
                  >
                    <Icon
                      icon={
                        morningRoutine.scheduled
                          ? CheckmarkCircle02Icon
                          : AlarmClockIcon
                      }
                      size={12}
                    />
                    {morningRoutine.scheduled
                      ? t(m.morningRoutineScheduled)
                      : t(m.scheduleMorningRoutine)}
                  </Button>
                ) : null}
              </div>
            </div>

            {/* Interactive chapter scrubber */}
            <div className="mt-4">
              <input
                aria-label={t(m.scrubberLabel)}
                className="h-1.5 w-full cursor-pointer accent-primary"
                disabled={isControlling}
                max={Math.max(1, manifest.totalDurationMs)}
                min={0}
                onChange={(event) => {
                  const nextMs = Number(event.target.value);
                  const targetChapter = findChapterForPositionMs(
                    chapters,
                    nextMs,
                  );
                  if (targetChapter) {
                    const offsetSec = Math.max(
                      0,
                      (nextMs - targetChapter.startMs) / 1_000,
                    );
                    if (
                      activeChapter &&
                      targetChapter.index === activeChapter.index
                    ) {
                      pendingChapterSeekRef.current = null;
                      if (chapterAudioRef.current) {
                        chapterAudioRef.current.currentTime = offsetSec;
                      }
                    } else {
                      pendingChapterSeekRef.current = {
                        briefingId: manifest.id,
                        chapterIndex: targetChapter.index,
                        offsetSec,
                      };
                    }
                  }
                  setLivePosition({ key: playbackKey, positionMs: nextMs });
                  void sendCommand({ action: "seek", positionMs: nextMs });
                }}
                type="range"
                value={displayedPositionMs}
              />
              <div className="mt-1.5 flex items-center justify-between text-xs tabular-nums text-app-muted">
                <span>{formatTimeMs(displayedPositionMs)}</span>
                <span>{formatTimeMs(manifest.totalDurationMs)}</span>
              </div>

              {manifest.audioFormat === "script_only" ? (
                <div className="mt-3" data-testid="briefing-script-only-notice">
                  <FormFeedback tone="info">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span>
                        {simpleMode
                          ? t(ux.briefingScriptOnlyNoticeSimple)
                          : t(m.briefingScriptOnlyNotice)}
                      </span>
                      {tenantId && inRouter ? (
                        <Link
                          className="inline-flex items-center gap-1 font-medium text-primary underline-offset-4 hover:underline"
                          to={`/t/${tenantId}/settings/voice`}
                        >
                          <span>{t(m.openVoiceSettingsLink)}</span>
                          <Icon icon={ArrowRight01Icon} size={12} />
                        </Link>
                      ) : null}
                    </div>
                  </FormFeedback>
                </div>
              ) : null}

              {hasAudioError ? (
                <div className="mt-3" data-testid="briefing-audio-error-banner">
                  <FormFeedback tone="danger">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span>{t(ux.audioPlaybackFailed)}</span>
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Button
                          data-testid="briefing-audio-retry"
                          data-voice-risk="confirm"
                          disabled={isControlling}
                          onClick={handleRetryChapterAudio}
                          size="compact"
                          tone="secondary"
                        >
                          {t(ux.retryAudioButton)}
                        </Button>
                        {skipChapterTarget ? (
                          <Button
                            data-testid="briefing-audio-skip-chapter"
                            data-voice-risk="confirm"
                            disabled={isControlling}
                            onClick={handleSkipErroredChapter}
                            size="compact"
                            tone="ghost"
                          >
                            {t(ux.skipChapterButton)}
                          </Button>
                        ) : null}
                      </div>
                    </div>
                  </FormFeedback>
                </div>
              ) : null}

              {showAutoplayBlocked ? (
                <div
                  className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-(--app-status-warning-border) bg-(--app-status-warning-surface) px-3 py-2 text-xs text-(--app-status-warning-text)"
                  data-testid="briefing-autoplay-blocked-prompt"
                  role="status"
                >
                  <span>{t(m.autoplayBlockedNotice)}</span>
                  <Button
                    data-voice-risk="confirm"
                    onClick={handleEnableBlockedAudio}
                    size="compact"
                    tone="secondary"
                  >
                    {t(m.tapToEnableAudio)}
                  </Button>
                </div>
              ) : null}

              {/* Chapter jump chips */}
              <div className="mt-2.5 flex flex-wrap gap-1.5">
                {chapters.map((chapter) => {
                  const active = chapter.index === playback.chapterIndex;
                  return (
                    <button
                      aria-current={active ? "true" : undefined}
                      className={cn(
                        "inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs transition-colors duration-(--app-micro-duration) focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none",
                        active
                          ? "border-primary bg-primary text-primary-foreground"
                          : "border-app-border bg-app-surface-soft text-app-muted hover:text-app-ink",
                      )}
                      data-voice-risk="confirm"
                      disabled={isControlling}
                      key={chapter.chapterId}
                      onClick={() => {
                        pendingChapterSeekRef.current = null;
                        setAudioErrorForKey(null);
                        void sendCommand({
                          action: "chapter",
                          chapterIndex: chapter.index,
                        });
                      }}
                      type="button"
                    >
                      <span className="tabular-nums">
                        {formatTimeMs(chapter.startMs)}
                      </span>
                      <span className="max-w-36 truncate">{chapter.title}</span>
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Playback transport + speed + Interrupt & Ask Another Me */}
            <div className="mt-4 flex flex-wrap items-center justify-between gap-3 border-t border-app-border pt-3.5">
              <div className="flex items-center gap-1.5">
                <Button
                  aria-label={t(m.previousChapterButton)}
                  data-voice-risk="confirm"
                  disabled={isControlling}
                  onClick={() => {
                    pendingChapterSeekRef.current = null;
                    setAudioErrorForKey(null);
                    void sendCommand({ action: "previous_chapter" });
                  }}
                  size="icon"
                  tone="secondary"
                >
                  <Icon icon={PreviousIcon} size={16} />
                </Button>

                <Button
                  aria-label={
                    effectiveIsPlaying ? t(m.pauseButton) : t(m.playButton)
                  }
                  data-voice-risk="confirm"
                  disabled={isControlling || isHandedOff}
                  onClick={() => {
                    if (hasAudioError) {
                      handleRetryChapterAudio();
                      return;
                    }
                    if (effectiveIsPlaying) {
                      pauseAudioImmediately();
                    }
                    void sendCommand({
                      action: effectiveIsPlaying ? "pause" : "play",
                    });
                  }}
                  tone="primary"
                >
                  <Icon
                    icon={effectiveIsPlaying ? PauseIcon : PlayIcon}
                    size={16}
                  />
                  {effectiveIsPlaying ? t(m.pauseButton) : t(m.playButton)}
                </Button>

                <Button
                  aria-label={t(m.nextChapterButton)}
                  data-voice-risk="confirm"
                  disabled={isControlling}
                  onClick={() => {
                    pendingChapterSeekRef.current = null;
                    setAudioErrorForKey(null);
                    void sendCommand({ action: "next_chapter" });
                  }}
                  size="icon"
                  tone="secondary"
                >
                  <Icon icon={NextIcon} size={16} />
                </Button>
              </div>

              {/* Speed pills */}
              <div
                aria-label={t(m.speedControlLabel)}
                className="flex flex-wrap items-center gap-1"
                role="group"
              >
                {PLAYBACK_SPEEDS.map((speed) => {
                  const selected =
                    Math.abs(playback.playbackRate - speed) < 0.01;
                  return (
                    <button
                      aria-pressed={selected}
                      className={cn(
                        "inline-flex min-h-10 min-w-10 items-center justify-center rounded-md px-2.5 text-xs font-medium tabular-nums transition-colors duration-(--app-micro-duration) focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none sm:min-h-9 sm:min-w-9 sm:px-2",
                        selected
                          ? "bg-primary text-primary-foreground"
                          : "bg-app-surface-soft text-app-muted hover:text-app-ink",
                      )}
                      data-voice-risk="confirm"
                      disabled={isControlling}
                      key={speed}
                      onClick={() => {
                        if (chapterAudioRef.current) {
                          chapterAudioRef.current.playbackRate = speed;
                        }
                        void sendCommand({
                          action: "rate",
                          playbackRate: speed,
                        });
                      }}
                      type="button"
                    >
                      {`${speed}x`}
                    </button>
                  );
                })}
              </div>

              {/* Interrupt & Ask Another Me */}
              <Button
                data-voice-risk="confirm"
                disabled={isControlling}
                onClick={() => {
                  pauseAudioImmediately();
                  if (isPlaying) {
                    void sendCommand({ action: "pause" });
                  }
                  setBargeInOpen(true);
                }}
                tone="primary"
              >
                <Icon icon={Message01Icon} size={16} />
                {t(m.interruptAskButton)}
              </Button>
            </div>

            {/* Dual-mode Barge-In handoff panel + inline confirmation receipt card */}
            {showInterruptPanel ? (
              <div
                className="mt-4 rounded-xl border border-(--app-card-info-border) bg-(--app-card-info-surface) p-3.5"
                data-testid="barge-in-handoff-panel"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h4 className="text-xs font-semibold text-app-ink">
                      {t(m.interruptPanelTitle)}
                    </h4>
                    <p className="mt-0.5 text-xs text-app-muted">
                      {t(m.interruptPanelContext, {
                        timestamp: formatTimeMs(displayedPositionMs),
                        chapter: activeChapter?.title ?? manifest.title,
                      })}
                    </p>
                  </div>
                  <Button
                    data-voice-risk="confirm"
                    onClick={() => {
                      void handleResumeAfterHandoff();
                    }}
                    size="compact"
                    tone={
                      activeReceipt || playback.kind === "handed_off"
                        ? "primary"
                        : "secondary"
                    }
                  >
                    {t(m.resumeBriefingButton)}
                  </Button>
                </div>

                {activeReceipt ? (
                  <div
                    className="mt-3 rounded-lg border border-(--app-status-success-border) bg-app-surface p-3"
                    data-testid="barge-in-receipt-card"
                  >
                    <p className="text-xs font-medium text-app-ink">
                      {activeReceipt.acknowledgementText}
                    </p>
                    <p className="mt-1 text-xs text-app-muted">
                      {t(m.interruptSentNotice, {
                        utterance: activeReceipt.utterance,
                      })}
                    </p>
                    <div className="mt-2.5 flex flex-wrap items-center gap-2">
                      {receiptRoomHref ? (
                        inRouter ? (
                          <Link
                            className="inline-flex items-center gap-1 text-xs font-medium text-app-link hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus"
                            to={receiptRoomHref}
                          >
                            <span>{t(m.bargeInReceiptLink)}</span>
                            <Icon icon={ArrowRight01Icon} size={12} />
                          </Link>
                        ) : (
                          <a
                            className="inline-flex items-center gap-1 text-xs font-medium text-app-link hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus"
                            href={receiptRoomHref}
                          >
                            <span>{t(m.bargeInReceiptLink)}</span>
                            <Icon icon={ArrowRight01Icon} size={12} />
                          </a>
                        )
                      ) : null}
                    </div>
                  </div>
                ) : playback.kind === "handed_off" && !bargeInFailed ? (
                  <p className="mt-2.5 rounded-lg bg-app-surface px-3 py-2 text-xs text-app-ink">
                    {t(m.interruptSentNotice, {
                      utterance: playback.handoff.userUtterance,
                    })}
                  </p>
                ) : (
                  <div className="mt-3 flex flex-col gap-2.5">
                    {voiceCaptureError && voiceCaptureError !== errorMessage ? (
                      <FormFeedback tone="danger">
                        {voiceCaptureError}
                      </FormFeedback>
                    ) : null}

                    {onTranscribeAudio ? (
                      <div className="flex flex-wrap items-center gap-2">
                        <Button
                          data-testid="barge-in-ptt-button"
                          data-voice-risk="never"
                          disabled={isControlling || isTranscribing}
                          loading={isTranscribing}
                          onClick={() => {
                            if (suppressNextClickRef.current) {
                              suppressNextClickRef.current = false;
                              clearSuppressClickResetTimer();
                              return;
                            }
                            if (isRecordingVoice) {
                              stopVoiceCapture();
                            } else {
                              void startVoiceCapture();
                            }
                          }}
                          onPointerCancel={() => {
                            resetPointerStateImmediate();
                          }}
                          onPointerDown={(event) => {
                            if (
                              event.pointerType === "mouse" &&
                              event.button !== 0
                            ) {
                              return;
                            }
                            if (
                              isRecordingVoice ||
                              isTranscribing ||
                              startingCaptureRef.current ||
                              voiceCaptureRef.current
                            ) {
                              return;
                            }
                            clearSuppressClickResetTimer();
                            pointerDownAtRef.current = Date.now();
                            suppressNextClickRef.current = true;
                            activePointerIdRef.current = event.pointerId;
                            activePointerTargetRef.current =
                              event.currentTarget;
                            try {
                              if (
                                typeof event.currentTarget.setPointerCapture ===
                                "function"
                              ) {
                                event.currentTarget.setPointerCapture(
                                  event.pointerId,
                                );
                              }
                            } catch {
                              // Pointer capture unsupported or unavailable.
                            }
                            void startVoiceCapture();
                          }}
                          onPointerUp={(event) => {
                            const downAt = pointerDownAtRef.current;
                            if (downAt === null) return;
                            const targetElement = event.currentTarget;
                            pointerDownAtRef.current = null;
                            releaseCapturedPointer();
                            const releasedOutside = isPointerOutsideElement(
                              event.clientX,
                              event.clientY,
                              targetElement,
                            );
                            if (
                              Date.now() - downAt >= HOLD_THRESHOLD_MS &&
                              voiceCaptureRef.current
                            ) {
                              stopVoiceCapture();
                            }
                            if (releasedOutside) {
                              clearSuppressClickResetTimer();
                              suppressNextClickRef.current = false;
                            } else {
                              scheduleSuppressClickReset();
                            }
                          }}
                          tone={isRecordingVoice ? "danger" : "secondary"}
                        >
                          <Icon
                            icon={isRecordingVoice ? StopIcon : Mic01Icon}
                            size={14}
                          />
                          {isTranscribing
                            ? t(m.pushToTalkTranscribing)
                            : isRecordingVoice
                              ? t(m.pushToTalkStopSend, {
                                  seconds: recordingSeconds,
                                })
                              : t(m.pushToTalkButton)}
                        </Button>

                        {isRecordingVoice ? (
                          <Button
                            data-testid="barge-in-ptt-cancel-button"
                            data-voice-risk="never"
                            disabled={isControlling || isTranscribing}
                            onClick={cancelVoiceCapture}
                            tone="secondary"
                          >
                            <Icon icon={Cancel01Icon} size={14} />
                            {t(m.cancelButton)}
                          </Button>
                        ) : null}
                      </div>
                    ) : null}

                    <div
                      className="flex flex-col gap-2 sm:flex-row sm:items-end"
                      ref={bargeInContainerRef}
                    >
                      <Field
                        className="flex-1"
                        label={t(m.interruptInputLabel)}
                        onChange={(event) =>
                          setBargeInDraft(event.target.value)
                        }
                        onKeyDown={(event) => {
                          if (
                            event.nativeEvent.isComposing ||
                            event.keyCode === 229
                          ) {
                            return;
                          }
                          if (
                            event.key === "Enter" &&
                            !isControlling &&
                            bargeInDraft.trim()
                          ) {
                            event.preventDefault();
                            void handleSubmitBargeIn();
                          }
                        }}
                        placeholder={t(m.interruptInputPlaceholder)}
                        value={bargeInDraft}
                      />
                      <Button
                        data-voice-risk="never"
                        disabled={!bargeInDraft.trim() || isControlling}
                        onClick={() => {
                          void handleSubmitBargeIn();
                        }}
                        tone="primary"
                      >
                        {t(m.interruptSendButton)}
                      </Button>
                    </div>
                  </div>
                )}
              </div>
            ) : null}
          </section>

          {/* Synchronized transcript script view */}
          <section
            aria-label={t(m.scriptHeading)}
            className="rounded-xl border border-app-border bg-app-surface p-4 shadow-sm"
          >
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-sm font-semibold text-app-ink">
                {t(m.scriptHeading)}
              </h3>
              <span className="text-xs tabular-nums text-app-muted">
                {t(m.chapterCount, { count: String(chapters.length) })}
              </span>
            </div>

            <ol className="mt-3 flex flex-col gap-2">
              {chapters.map((chapter) => {
                const active = chapter.index === playback.chapterIndex;
                return (
                  <li key={chapter.chapterId}>
                    <button
                      aria-current={active ? "true" : undefined}
                      className={cn(
                        "w-full rounded-lg border px-3 py-2.5 text-left transition-colors duration-(--app-micro-duration) focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none",
                        active
                          ? "border-primary bg-app-surface-soft"
                          : "border-app-border bg-app-surface hover:bg-app-hover",
                      )}
                      data-active-chapter={active ? "true" : "false"}
                      data-voice-risk="confirm"
                      onClick={() => {
                        pendingChapterSeekRef.current = null;
                        setAudioErrorForKey(null);
                        void sendCommand({
                          action: "chapter",
                          chapterIndex: chapter.index,
                        });
                      }}
                      type="button"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-2">
                          <span className="text-xs font-semibold text-app-ink">
                            {chapter.title}
                          </span>
                          <StatusPill
                            tone={
                              chapter.speakerRole === "co_host"
                                ? "warning"
                                : "info"
                            }
                          >
                            {chapter.speaker}
                          </StatusPill>
                        </div>
                        <span className="text-xs tabular-nums text-app-muted">
                          {`${formatTimeMs(chapter.startMs)} - ${formatTimeMs(chapter.endMs)}`}
                        </span>
                      </div>
                      <p className="mt-1.5 text-xs leading-relaxed text-app-muted">
                        {chapter.text}
                      </p>
                    </button>
                  </li>
                );
              })}
            </ol>
          </section>
        </>
      )}
    </div>
  );
}
