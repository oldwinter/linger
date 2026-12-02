import {
  HeadphonesIcon,
  Message01Icon,
  NextIcon,
  PauseIcon,
  PlayIcon,
  PreviousIcon,
  RefreshIcon,
  SparklesIcon,
  UserIcon,
  UserMultipleIcon,
} from "@hugeicons/core-free-icons";
import { useState } from "react";

import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/field";
import { FormFeedback } from "@/components/ui/form-feedback";
import { Icon } from "@/components/ui/icon";
import {
  SegmentedTabs,
  type SegmentedTab,
} from "@/components/ui/segmented-tabs";
import { StatusPill } from "@/components/ui/status-pill";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import type {
  BargeInHandoffPayload,
  BriefingPodcastStyle,
  BriefingSessionView,
  PlaybackCommandRequest,
} from "./types";
import { voiceCompanionStrings as m } from "./voice-companion.messages";
import { formatTimeMs } from "./wav-utils";

const PLAYBACK_SPEEDS = [0.75, 1, 1.25, 1.5, 2] as const;

export interface CommutePodcastPlayerProps {
  readonly session: BriefingSessionView | null;
  readonly isGenerating?: boolean;
  readonly isControlling?: boolean;
  readonly errorMessage?: string | null;
  readonly onGenerateBriefing: (
    style: BriefingPodcastStyle,
  ) => Promise<void> | void;
  readonly onControlPlayback: (
    briefingId: string,
    command: PlaybackCommandRequest,
  ) => Promise<BargeInHandoffPayload | undefined> | void;
  readonly onBargeInHandoff?: (handoff: BargeInHandoffPayload) => void;
}

/**
 * Daily Commute Briefing Podcast player with solo/duo style toggle,
 * play/pause/chapter-skip/speed controls, interactive chapter scrubber,
 * synchronized transcript script view, and "Interrupt & Ask Another Me" handoff.
 */
export function CommutePodcastPlayer({
  errorMessage,
  isControlling = false,
  isGenerating = false,
  onBargeInHandoff,
  onControlPlayback,
  onGenerateBriefing,
  session,
}: CommutePodcastPlayerProps) {
  const t = useT();
  const [selectedStyle, setSelectedStyle] = useState<BriefingPodcastStyle>(
    session?.manifest.style ?? "duo",
  );
  const [bargeInDraft, setBargeInDraft] = useState("");
  const [bargeInOpen, setBargeInOpen] = useState(false);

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

  const manifest = session?.manifest ?? null;
  const playback = session?.playback ?? null;
  const isPlaying = playback?.kind === "playing";
  const isHandedOff = playback?.kind === "handed_off";
  const activeChapter =
    manifest && playback
      ? (manifest.chapters[playback.chapterIndex] ??
        manifest.chapters[0] ??
        null)
      : null;

  async function sendCommand(command: PlaybackCommandRequest) {
    if (!manifest) return;
    const handoff = await onControlPlayback(manifest.id, command);
    if (handoff && onBargeInHandoff) {
      onBargeInHandoff(handoff);
    }
  }

  async function handleSubmitBargeIn() {
    const utterance = bargeInDraft.trim();
    if (!utterance || !manifest) return;
    await sendCommand({ action: "barge_in", utterance });
    setBargeInDraft("");
    setBargeInOpen(true);
  }

  async function handleResumeAfterHandoff() {
    if (!manifest) return;
    setBargeInOpen(false);
    if (isHandedOff) {
      await sendCommand({
        action: "complete_handoff",
        resume: true,
        rewindMs: 2_000,
      });
    } else {
      await sendCommand({ action: "resume" });
    }
  }

  const showInterruptPanel = bargeInOpen || isHandedOff;

  return (
    <div
      className="flex flex-col gap-5"
      data-voice-companion-section="commute-podcast-player"
    >
      {/* Header + style toggle + generate CTA */}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-base font-semibold text-app-ink">
            {t(m.briefingHeading)}
          </h2>
          <p className="mt-1 text-xs text-app-muted">{t(m.briefingSubtitle)}</p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <SegmentedTabs
            items={styleTabs}
            label={t(m.styleModeLabel)}
            onChange={(nextStyle) => setSelectedStyle(nextStyle)}
            value={selectedStyle}
          />
          <Button
            loading={isGenerating}
            onClick={() => {
              void onGenerateBriefing(selectedStyle);
            }}
            tone="primary"
          >
            <Icon icon={manifest ? RefreshIcon : SparklesIcon} size={14} />
            {isGenerating
              ? t(m.generatingBriefing)
              : manifest
                ? t(m.regenerateBriefing)
                : t(m.generateBriefing)}
          </Button>
        </div>
      </div>

      {errorMessage ? (
        <FormFeedback tone="danger">{errorMessage}</FormFeedback>
      ) : null}

      {!manifest || !playback ? (
        <section className="flex flex-col items-center justify-center rounded-xl border border-app-border bg-app-surface px-6 py-10 text-center shadow-sm">
          <div className="flex h-10 w-10 items-center justify-center rounded-full bg-app-surface-soft text-app-muted">
            <Icon icon={HeadphonesIcon} size={20} />
          </div>
          <h3 className="mt-3 text-sm font-semibold text-app-ink">
            {t(m.briefingEmptyTitle)}
          </h3>
          <p className="mt-1 max-w-md text-xs text-app-muted">
            {t(m.briefingEmptyBody)}
          </p>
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
                    ? t(m.generatedByLocalLlm)
                    : t(m.generatedByFallback)}
                </StatusPill>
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
                  void sendCommand({ action: "seek", positionMs: nextMs });
                }}
                type="range"
                value={playback.positionMs}
              />
              <div className="mt-1.5 flex items-center justify-between text-xs tabular-nums text-app-muted">
                <span>{formatTimeMs(playback.positionMs)}</span>
                <span>{formatTimeMs(manifest.totalDurationMs)}</span>
              </div>

              {/* Chapter jump chips */}
              <div className="mt-2.5 flex flex-wrap gap-1.5">
                {manifest.chapters.map((chapter) => {
                  const active = chapter.index === playback.chapterIndex;
                  return (
                    <button
                      aria-current={active ? "true" : undefined}
                      className={cn(
                        "inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                        active
                          ? "border-primary bg-primary text-primary-foreground"
                          : "border-app-border bg-app-surface-soft text-app-muted hover:text-app-ink",
                      )}
                      disabled={isControlling}
                      key={chapter.chapterId}
                      onClick={() => {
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
                  disabled={isControlling}
                  onClick={() => {
                    void sendCommand({ action: "previous_chapter" });
                  }}
                  size="icon"
                  tone="secondary"
                >
                  <Icon icon={PreviousIcon} size={16} />
                </Button>

                <Button
                  aria-label={isPlaying ? t(m.pauseButton) : t(m.playButton)}
                  disabled={isControlling || isHandedOff}
                  onClick={() => {
                    void sendCommand({
                      action: isPlaying ? "pause" : "play",
                    });
                  }}
                  tone="primary"
                >
                  <Icon icon={isPlaying ? PauseIcon : PlayIcon} size={16} />
                  {isPlaying ? t(m.pauseButton) : t(m.playButton)}
                </Button>

                <Button
                  aria-label={t(m.nextChapterButton)}
                  disabled={isControlling}
                  onClick={() => {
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
                className="flex items-center gap-1"
                role="group"
              >
                {PLAYBACK_SPEEDS.map((speed) => {
                  const selected =
                    Math.abs(playback.playbackRate - speed) < 0.01;
                  return (
                    <button
                      aria-pressed={selected}
                      className={cn(
                        "rounded-md px-2 py-1 text-xs font-medium tabular-nums transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                        selected
                          ? "bg-primary text-primary-foreground"
                          : "bg-app-surface-soft text-app-muted hover:text-app-ink",
                      )}
                      disabled={isControlling}
                      key={speed}
                      onClick={() => {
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
                disabled={isControlling}
                onClick={() => {
                  if (isPlaying) {
                    void sendCommand({ action: "pause" });
                  }
                  setBargeInOpen(true);
                }}
                tone="info"
              >
                <Icon icon={Message01Icon} size={16} />
                {t(m.interruptAskButton)}
              </Button>
            </div>

            {/* Barge-in handoff panel */}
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
                        timestamp: formatTimeMs(playback.positionMs),
                        chapter: activeChapter?.title ?? manifest.title,
                      })}
                    </p>
                  </div>
                  <Button
                    onClick={() => {
                      void handleResumeAfterHandoff();
                    }}
                    size="compact"
                    tone="secondary"
                  >
                    {t(m.resumeBriefingButton)}
                  </Button>
                </div>

                {playback.kind === "handed_off" ? (
                  <p className="mt-2.5 rounded-lg bg-app-surface px-3 py-2 text-xs text-app-ink">
                    {t(m.interruptSentNotice, {
                      utterance: playback.handoff.userUtterance,
                    })}
                  </p>
                ) : (
                  <div className="mt-3 flex flex-col gap-2 sm:flex-row sm:items-end">
                    <Field
                      className="flex-1"
                      label={t(m.interruptInputLabel)}
                      onChange={(event) => setBargeInDraft(event.target.value)}
                      onKeyDown={(event) => {
                        if (event.key === "Enter" && bargeInDraft.trim()) {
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
                {t(m.chapterCount, { count: String(manifest.chapters.length) })}
              </span>
            </div>

            <ol className="mt-3 flex flex-col gap-2">
              {manifest.chapters.map((chapter) => {
                const active = chapter.index === playback.chapterIndex;
                return (
                  <li key={chapter.chapterId}>
                    <button
                      aria-current={active ? "true" : undefined}
                      className={cn(
                        "w-full rounded-lg border px-3 py-2.5 text-left transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                        active
                          ? "border-primary bg-app-surface-soft"
                          : "border-app-border bg-app-surface hover:bg-app-hover",
                      )}
                      data-active-chapter={active ? "true" : "false"}
                      onClick={() => {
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
