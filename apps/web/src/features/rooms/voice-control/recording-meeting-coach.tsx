import {
  ArrowDown01Icon,
  Doc02Icon,
  Mic01Icon,
  Shield01Icon,
  SparklesIcon,
  VolumeHighIcon,
} from "@hugeicons/core-free-icons";
import { errorMessage } from "@linger/service-kit";
import { useEffect, useMemo, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import {
  createVoiceCompanionClient,
  type VoiceCompanionClient,
} from "@/features/voice-companion/api";
import { meetingCompanionMessages as cm } from "@/features/voice-companion/meeting-companion.messages";
import { MeetingCompanionRecapCard } from "@/features/voice-companion/meeting-companion-recap-card";
import { recordMeetingCompanionRecap } from "@/features/voice-companion/meeting-companion-recap-store";
import { MeetingCoachSidebar } from "@/features/voice-companion/meeting-coach-sidebar";
import {
  buildMeetingCompanionMinutes,
  type MeetingCompanionRecapRecord,
} from "@/features/voice-companion/meeting-minutes-builder";
import {
  useMeetingCoachState,
  usePinCoachCardMutation,
  useResetMeetingCoachMutation,
  useToggleCoachQuietModeMutation,
} from "@/features/voice-companion/queries";
import type { MeetingCoachStateSnapshot } from "@/features/voice-companion/types";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import {
  isSystemAudioCaptureSupported,
  setMeetingAudioSourceMode,
  useMeetingAudioSource,
  type MeetingAudioSourceMode,
} from "./local-meeting-audio-source";
import type { VoiceTranscriptItem } from "./voice-control-context";

const EMPTY_COACH_STATE: MeetingCoachStateSnapshot = {
  privacy: {
    localOnly: true,
    cloudUploadBlocked: true,
    asrEndpointHost: "127.0.0.1",
    llmEndpointHost: null,
  },
  quietMode: false,
  pinnedCardIds: [],
  windowChunkCount: 0,
  cards: [],
};

function formatCoachError(error: unknown): string | null {
  if (!error) return null;
  return errorMessage(error) || null;
}

export interface RecordingMeetingCoachProps {
  /** Whether the Coach tab is currently visible in the Recording window. */
  readonly active: boolean;
  /** Active capture identifier so coach state resets cleanly across recordings. */
  readonly captureId: string;
  /** Optional Voice Companion client override (used in tests). */
  readonly client?: VoiceCompanionClient;
  /** Live finalized transcript items from the active recording. */
  readonly transcriptItems?: readonly VoiceTranscriptItem[];
  /** Live partial utterance currently being spoken. */
  readonly partialTranscript?: string;
  /** ISO timestamp when this capture started. */
  readonly startedAt?: string;
  /** Tenant identifier for saving recaps and creating Live Pages. */
  readonly tenantId?: string;
}

/**
 * Local Non-Intrusive Meeting Companion panel embedded inside the Recording
 * window: silent local/system audio capture (zero third-party meeting bots),
 * collapsible live transcript alongside real-time speaking cues & coach cards,
 * and one-click structured minutes, action cards, and Live Page creation.
 */
export function RecordingMeetingCoach({
  active,
  captureId,
  client,
  partialTranscript,
  startedAt,
  tenantId,
  transcriptItems = [],
}: RecordingMeetingCoachProps) {
  const t = useT();
  const resolvedClient = useMemo(
    () => client ?? createVoiceCompanionClient(),
    [client],
  );
  const scope = `recording:${captureId}`;
  const coachQuery = useMeetingCoachState(resolvedClient, scope, active);
  const toggleQuietMode = useToggleCoachQuietModeMutation(
    resolvedClient,
    scope,
  );
  const pinCoachCard = usePinCoachCardMutation(resolvedClient, scope);
  const resetCoach = useResetMeetingCoachMutation(resolvedClient, scope);

  const audioSource = useMeetingAudioSource();
  const systemAudioSupported = isSystemAudioCaptureSupported();
  const [transcriptOpen, setTranscriptOpen] = useState(false);
  const [generatedRecap, setGeneratedRecap] =
    useState<MeetingCompanionRecapRecord | null>(null);

  const hasActivatedRef = useRef(Boolean(client));
  const previousCaptureIdRef = useRef<string | undefined>(undefined);
  const resetMutateRef = useRef(resetCoach.mutateAsync);

  useEffect(() => {
    resetMutateRef.current = resetCoach.mutateAsync;
  }, [resetCoach.mutateAsync]);

  useEffect(() => {
    if (active) {
      hasActivatedRef.current = true;
    }
  }, [active]);

  // When a new recording replaces a previous capture while the coach has been
  // active, clear residual backend cards so previous meeting state cannot leak.
  useEffect(() => {
    const previous = previousCaptureIdRef.current;
    previousCaptureIdRef.current = captureId;
    if (previous && previous !== captureId) {
      setGeneratedRecap(null);
      if (hasActivatedRef.current) {
        void resetMutateRef.current().catch(() => undefined);
      }
    }
  }, [captureId]);

  const coachState = coachQuery.data ?? EMPTY_COACH_STATE;
  const cards = useMemo(
    () => (Array.isArray(coachState.cards) ? coachState.cards : []),
    [coachState.cards],
  );

  const speakingCues = useMemo(() => {
    const cues: { id: string; text: string }[] = [];
    for (const card of cards) {
      if (card.followUpQuestion?.trim()) {
        cues.push({
          id: `cue-q:${card.id}`,
          text: card.followUpQuestion.trim(),
        });
      } else if (card.pinned) {
        cues.push({
          id: `cue-p:${card.id}`,
          text: `${card.title}: ${card.summary}`,
        });
      }
      if (cues.length >= 3) break;
    }
    return cues;
  }, [cards]);

  async function handleToggleQuietMode(quietMode: boolean) {
    try {
      await toggleQuietMode.mutateAsync(quietMode);
    } catch {
      // Surfaced via toggleQuietMode.error.
    }
  }

  async function handleTogglePinCard(cardId: string, pinned: boolean) {
    try {
      await pinCoachCard.mutateAsync({ cardId, pinned });
    } catch {
      // Surfaced via pinCoachCard.error.
    }
  }

  async function handleReset() {
    try {
      await resetCoach.mutateAsync();
    } catch {
      // Surfaced via resetCoach.error.
    }
  }

  function handleGenerateMinutes() {
    const recap = buildMeetingCompanionMinutes({
      captureId,
      tenantId: tenantId || "default",
      startedAt: startedAt || new Date().toISOString(),
      endedAt: new Date().toISOString(),
      audioSourceMode: audioSource.sourceMode,
      transcript: transcriptItems.map((item) => ({
        id: item.id,
        speaker: item.speakerLabel || item.speakerId || "Speaker",
        text: item.text,
        timestampMs: item.createdAtMs,
      })),
      coachCards: cards,
    });
    recordMeetingCompanionRecap(recap);
    setGeneratedRecap(recap);
  }

  const audioOptions: readonly {
    id: MeetingAudioSourceMode;
    label: string;
    disabled: boolean;
  }[] = [
    {
      id: "mic-only",
      label: t(cm.sourceMicOnly),
      disabled: false,
    },
    {
      id: "mic-and-system",
      label: t(cm.sourceMicAndSystem),
      disabled: !systemAudioSupported,
    },
    {
      id: "system-only",
      label: t(cm.sourceSystemOnly),
      disabled: !systemAudioSupported,
    },
  ];

  const recentTranscript = transcriptItems.slice(-24);

  return (
    <div
      className="flex min-w-0 flex-col gap-3"
      data-testid="local-meeting-companion"
    >
      {/* Silent Local Capture Shield + Audio Source Switcher */}
      <div
        className="rounded-xl border border-app-border bg-app-surface-soft/65 p-2.5"
        data-testid="meeting-companion-source-bar"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="inline-flex items-center gap-1.5 text-[11px] font-medium text-app-ink">
            <Icon
              className="shrink-0 text-app-success"
              icon={Shield01Icon}
              size={13}
            />
            <span>{t(cm.noBotBadge)}</span>
          </span>
          {audioSource.systemAudioActive ? (
            <span className="inline-flex items-center gap-1 rounded-full bg-app-status-success-surface px-2 py-0.5 text-[10px] font-medium text-app-status-success-text">
              <Icon icon={VolumeHighIcon} size={11} />
              <span>{t(cm.sourceSystemActive)}</span>
            </span>
          ) : null}
        </div>

        <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
          <div
            aria-label={t(cm.audioSourceLabel)}
            className="inline-flex flex-wrap items-center gap-0.5 rounded-lg border border-app-border bg-app-canvas p-0.5"
            role="group"
          >
            {audioOptions.map((opt) => {
              const selected = audioSource.sourceMode === opt.id;
              return (
                <button
                  aria-pressed={selected}
                  className={cn(
                    "inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus disabled:cursor-not-allowed disabled:opacity-45",
                    selected
                      ? "bg-app-surface text-app-ink shadow-xs"
                      : "text-app-muted hover:text-app-ink",
                  )}
                  data-testid={`meeting-audio-source-${opt.id}`}
                  data-voice-risk="never"
                  disabled={opt.disabled}
                  key={opt.id}
                  onClick={() => setMeetingAudioSourceMode(opt.id)}
                  type="button"
                >
                  <Icon
                    icon={opt.id === "mic-only" ? Mic01Icon : VolumeHighIcon}
                    size={11}
                  />
                  <span>{opt.label}</span>
                </button>
              );
            })}
          </div>

          <Button
            data-testid="meeting-companion-generate-recap"
            data-voice-risk="never"
            onClick={handleGenerateMinutes}
            size="compact"
            tone="secondary"
          >
            <Icon icon={Doc02Icon} size={13} />
            <span>{t(cm.generateRecapButton)}</span>
          </Button>
        </div>
      </div>

      {/* Collapsible Live Transcript Drawer inside Companion View */}
      <div className="rounded-xl border border-app-border bg-app-surface/75">
        <button
          aria-expanded={transcriptOpen}
          className="flex w-full items-center justify-between gap-2 px-3 py-2 text-left text-xs font-medium text-app-ink transition-colors hover:bg-app-surface-soft/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus"
          data-testid="meeting-companion-transcript-toggle"
          data-voice-risk="never"
          onClick={() => setTranscriptOpen((prev) => !prev)}
          type="button"
        >
          <span>
            {t(cm.liveTranscriptHeading, {
              count: String(transcriptItems.length),
            })}
          </span>
          <Icon
            className={cn(
              "text-app-muted transition-transform duration-150 motion-reduce:transition-none",
              transcriptOpen && "rotate-180",
            )}
            icon={ArrowDown01Icon}
            size={13}
          />
        </button>
        {transcriptOpen ? (
          <div
            className="max-h-44 space-y-1.5 overflow-y-auto border-t border-app-border px-3 py-2 text-xs"
            data-testid="meeting-companion-transcript-drawer"
          >
            {recentTranscript.length === 0 && !partialTranscript ? (
              <p className="text-app-muted">{t(cm.liveTranscriptEmpty)}</p>
            ) : (
              <>
                {recentTranscript.map((line) => (
                  <p
                    className="leading-relaxed text-app-body [overflow-wrap:anywhere]"
                    key={line.id}
                  >
                    <strong className="font-semibold text-app-ink">
                      {`${line.speakerLabel || line.speakerId || "Speaker"}: `}
                    </strong>
                    <span>{line.text}</span>
                  </p>
                ))}
                {partialTranscript ? (
                  <p className="italic text-app-muted [overflow-wrap:anywhere]">
                    {partialTranscript}
                  </p>
                ) : null}
              </>
            )}
          </div>
        ) : null}
      </div>

      {/* Speaking Cues Quick Bar */}
      {speakingCues.length > 0 ? (
        <div
          className="rounded-xl border border-(--app-status-warning-border) bg-(--app-status-warning-surface) px-3 py-2"
          data-testid="meeting-companion-speaking-cues"
        >
          <p className="mb-1 inline-flex items-center gap-1 text-[11px] font-semibold text-(--app-status-warning-text)">
            <Icon icon={SparklesIcon} size={12} />
            <span>{t(cm.speakingPointsHeading)}</span>
          </p>
          <ul className="space-y-1 text-xs leading-5 text-app-ink">
            {speakingCues.map((cue) => (
              <li className="[overflow-wrap:anywhere]" key={cue.id}>
                {cue.text}
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {/* Inline Generated Structured Minutes & Live Page Card */}
      {generatedRecap ? (
        <MeetingCompanionRecapCard compact recap={generatedRecap} />
      ) : null}

      {/* Existing Private Live Meeting Coach Cards */}
      <MeetingCoachSidebar
        compact
        errorMessage={
          formatCoachError(toggleQuietMode.error) ??
          formatCoachError(pinCoachCard.error) ??
          formatCoachError(resetCoach.error) ??
          formatCoachError(coachQuery.error)
        }
        isUpdating={
          toggleQuietMode.isPending ||
          pinCoachCard.isPending ||
          resetCoach.isPending
        }
        onReset={handleReset}
        onTogglePinCard={handleTogglePinCard}
        onToggleQuietMode={handleToggleQuietMode}
        state={coachState}
      />
    </div>
  );
}
