import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
} from "react";
import { flushSync } from "react-dom";

import { useTranslation } from "@/i18n/use-translation";

import { lifeAlchemyMessages as m } from "./life-alchemy.messages";
import type { LifeTicket } from "./queries";
import {
  MAX_VOICE_CAPTURE_SECONDS,
  startLocalVoiceCapture,
  type LocalVoiceCaptureErrorCode,
  type LocalVoiceRecorderSession,
} from "./sunday-zine-audio";
import {
  SundayZineFoldingGuide,
  SundayZineImpositionPreview,
  ZineInkVignette,
} from "./sunday-zine-folding-guide";
import {
  MAX_ZINE_MOMENT_LENGTH,
  buildLocalSkillPrompt,
  buildSundayZinePanels,
  computeIsoWeekLabel,
  containsSensitiveSecret,
  pickMotifForText,
  readStoredZineMoments,
  sanitizeMomentText,
  writeStoredZineMoments,
  type SundayZineMoment,
} from "./sunday-zine-storage";
import "./sunday-zine.css";

type BreathingPhase = "inhale" | "hold" | "exhale" | "settled";

const CYCLE_TOTAL_SECONDS = 12;

function phaseAtSecond(elapsedSeconds: number): BreathingPhase {
  if (elapsedSeconds >= CYCLE_TOTAL_SECONDS) return "settled";
  if (elapsedSeconds < 4) return "inhale";
  if (elapsedSeconds < 6) return "hold";
  return "exhale";
}

function prefersReducedMotionNow(): boolean {
  if (
    typeof window === "undefined" ||
    typeof window.matchMedia !== "function"
  ) {
    return false;
  }
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/**
 * Lazy-loaded Sunday Folding Zine & 4-2-6 Breathing Ink Doodle studio inside
 * `/library/life`. Zero prompt forms, zero streaks, zero red dots, strictly
 * local-first (never falls back to cloud image/video/ASR APIs).
 */
export function SundayZineSection({
  tenantId,
  tickets,
  referenceDay,
}: {
  readonly tenantId: string;
  readonly tickets: readonly LifeTicket[];
  readonly referenceDay?: string;
}) {
  const { language, t } = useTranslation();
  const inputId = useId();
  const isComposingRef = useRef(false);
  const voiceSessionRef = useRef<LocalVoiceRecorderSession | null>(null);
  const voiceTimerRef = useRef<number | null>(null);
  const voiceElapsedRef = useRef(0);

  const [storedState, setStoredState] = useState<{
    readonly tenantId: string;
    readonly moments: SundayZineMoment[];
  }>(() => ({
    moments: readStoredZineMoments(tenantId),
    tenantId,
  }));
  const moments =
    storedState.tenantId === tenantId
      ? storedState.moments
      : readStoredZineMoments(tenantId);

  const [draft, setDraft] = useState("");
  const [statusMessage, setStatusMessage] = useState<{
    readonly text: string;
    readonly tone: "neutral" | "error";
  } | null>(null);

  // 15-second local voice capture state
  const [voiceState, setVoiceState] = useState<
    "idle" | "recording" | "transcribing"
  >("idle");
  const [voiceElapsed, setVoiceElapsed] = useState(0);

  // 4-2-6 Breathing Ink-Reveal Ritual state
  const [ritualMoment, setRitualMoment] = useState<SundayZineMoment | null>(
    null,
  );
  const [ritualElapsed, setRitualElapsed] = useState(0);
  const [reducedMotion, setReducedMotion] = useState<boolean>(() =>
    prefersReducedMotionNow(),
  );

  // Weekly 8-page A4 sheet preview + 4-step folding guide drawer (collapsed by default)
  const [previewOpen, setPreviewOpen] = useState(false);
  const [selectedPage, setSelectedPage] = useState(1);

  useEffect(() => {
    if (
      typeof window === "undefined" ||
      typeof window.matchMedia !== "function"
    ) {
      return;
    }
    const mediaQuery = window.matchMedia("(prefers-reduced-motion: reduce)");
    const handleChange = () => {
      setReducedMotion(mediaQuery.matches);
    };
    mediaQuery.addEventListener?.("change", handleChange);
    return () => {
      mediaQuery.removeEventListener?.("change", handleChange);
    };
  }, []);

  // Advance 4-2-6 breathing timer only when ritual is active and motion allowed.
  useEffect(() => {
    if (!ritualMoment || reducedMotion) return;
    if (ritualElapsed >= CYCLE_TOTAL_SECONDS) return;
    const timer = window.setInterval(() => {
      setRitualElapsed((prev) => {
        const next = prev + 1;
        return next >= CYCLE_TOTAL_SECONDS ? CYCLE_TOTAL_SECONDS : next;
      });
    }, 1000);
    return () => {
      window.clearInterval(timer);
    };
  }, [reducedMotion, ritualElapsed, ritualMoment]);

  // Ensure microphone resources are released if the page unmounts mid-recording.
  useEffect(() => {
    return () => {
      if (voiceTimerRef.current !== null) {
        window.clearInterval(voiceTimerRef.current);
        voiceTimerRef.current = null;
      }
      voiceSessionRef.current?.cancel();
      voiceSessionRef.current = null;
    };
  }, []);

  const weekLabel = useMemo(
    () => computeIsoWeekLabel(referenceDay),
    [referenceDay],
  );
  const skillCommand = useMemo(
    () => buildLocalSkillPrompt(weekLabel),
    [weekLabel],
  );

  const zine = useMemo(
    () =>
      buildSundayZinePanels({
        labels: {
          backColophon: t(m.sundayZineBackColophon),
          backTitle: t(m.sundayZineBackTitle),
          coverSubtitle: t(m.sundayZineCoverSubtitle),
          coverTitle: t(m.sundayZineHeading),
          quietMarginCaption: t(m.sundayZineQuietMarginCaption),
          quietMarginTitle: t(m.sundayZineQuietMarginTitle),
          sampleMoments: [
            {
              caption: t(m.sundayZineSample1Caption),
              date: referenceDay || weekLabel,
              motif: "teacup",
              title: t(m.sundayZineSample1Title),
            },
            {
              caption: t(m.sundayZineSample2Caption),
              date: referenceDay || weekLabel,
              motif: "window",
              title: t(m.sundayZineSample2Title),
            },
            {
              caption: t(m.sundayZineSample3Caption),
              date: referenceDay || weekLabel,
              motif: "lamp",
              title: t(m.sundayZineSample3Title),
            },
          ],
        },
        moments,
        referenceDay,
        tickets,
      }),
    [moments, referenceDay, t, tickets, weekLabel],
  );

  function appendMoment(moment: SundayZineMoment) {
    setStoredState((prev) => {
      const base =
        prev.tenantId === tenantId
          ? prev.moments
          : readStoredZineMoments(tenantId);
      const next = [moment, ...base];
      writeStoredZineMoments(tenantId, next);
      return { moments: next, tenantId };
    });
  }

  function enqueueMoment(rawText: string, source: "text" | "voice"): boolean {
    const cleaned = sanitizeMomentText(rawText);
    if (!cleaned) return false;
    if (containsSensitiveSecret(cleaned)) {
      setStatusMessage({
        text: t(m.sensitiveNoteBlocked),
        tone: "error",
      });
      return false;
    }

    const moment: SundayZineMoment = {
      capturedAt: referenceDay || new Date().toISOString().slice(0, 10),
      id: `sz_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      motif: pickMotifForText(cleaned, moments.length),
      queueStatus: "queued_local",
      source,
      text: cleaned,
    };

    appendMoment(moment);
    setDraft("");
    setRitualMoment(moment);
    setRitualElapsed(reducedMotion ? CYCLE_TOTAL_SECONDS : 0);
    setStatusMessage({
      text: t(m.sundayZineQueuedNotice),
      tone: "neutral",
    });
    return true;
  }

  function handleSubmitMoment() {
    enqueueMoment(draft, "text");
  }

  function handleInputKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (
      event.nativeEvent.isComposing ||
      event.keyCode === 229 ||
      isComposingRef.current
    ) {
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      handleSubmitMoment();
    }
  }

  function voiceErrorMessage(code?: LocalVoiceCaptureErrorCode): string {
    switch (code) {
      case "permission_denied":
        return t(m.sundayZineVoiceDenied);
      case "engine_unavailable":
        return t(m.sundayZineVoiceEngineUnavailable);
      case "empty_transcript":
        return t(m.sundayZineVoiceEmpty);
      case "unsupported":
      default:
        return t(m.sundayZineVoiceUnsupported);
    }
  }

  async function finishVoiceCapture() {
    if (voiceTimerRef.current !== null) {
      window.clearInterval(voiceTimerRef.current);
      voiceTimerRef.current = null;
    }
    const session = voiceSessionRef.current;
    voiceSessionRef.current = null;
    if (!session) {
      setVoiceState("idle");
      return;
    }
    setVoiceState("transcribing");
    const result = await session.stop();
    setVoiceState("idle");
    voiceElapsedRef.current = 0;
    setVoiceElapsed(0);
    if (!result.ok || !result.transcript) {
      setStatusMessage({
        text: voiceErrorMessage(result.errorCode),
        tone: "neutral",
      });
      return;
    }
    enqueueMoment(result.transcript, "voice");
  }

  async function handleVoiceButtonClick() {
    if (voiceState === "transcribing") return;
    if (voiceState === "recording") {
      await finishVoiceCapture();
      return;
    }

    setStatusMessage(null);
    const started = await startLocalVoiceCapture({
      language: language === "zh-CN" ? "zh" : "en",
    });
    if (!started.started) {
      setStatusMessage({
        text: voiceErrorMessage(started.errorCode),
        tone: "neutral",
      });
      return;
    }

    voiceSessionRef.current = started.session;
    voiceElapsedRef.current = 0;
    setVoiceElapsed(0);
    setVoiceState("recording");
    voiceTimerRef.current = window.setInterval(() => {
      const next = voiceElapsedRef.current + 1;
      voiceElapsedRef.current = next;
      setVoiceElapsed(Math.min(next, MAX_VOICE_CAPTURE_SECONDS));
      if (next >= MAX_VOICE_CAPTURE_SECONDS) {
        void finishVoiceCapture();
      }
    }, 1000);
  }

  function handleContinueInBackground() {
    setRitualMoment(null);
    setStatusMessage({
      text: t(m.sundayZineBackgroundNotice),
      tone: "neutral",
    });
  }

  function handleRemoveMoment(id: string) {
    setStoredState((prev) => {
      const base =
        prev.tenantId === tenantId
          ? prev.moments
          : readStoredZineMoments(tenantId);
      const next = base.filter((item) => item.id !== id);
      writeStoredZineMoments(tenantId, next);
      return { moments: next, tenantId };
    });
    if (ritualMoment?.id === id) {
      setRitualMoment(null);
    }
  }

  function handlePrintA4() {
    if (!previewOpen) {
      flushSync(() => {
        setPreviewOpen(true);
      });
    }
    if (typeof window !== "undefined" && typeof window.print === "function") {
      window.print();
    }
  }

  async function handleCopySkillCommand() {
    try {
      if (
        typeof navigator !== "undefined" &&
        navigator.clipboard &&
        typeof navigator.clipboard.writeText === "function"
      ) {
        await navigator.clipboard.writeText(skillCommand);
        setStatusMessage({
          text: t(m.sundayZineCommandCopied),
          tone: "neutral",
        });
        return;
      }
    } catch {
      // Fall through to honest inline copy guidance.
    }
    setStatusMessage({
      text: t(m.sundayZineCommandFallback),
      tone: "neutral",
    });
  }

  const effectivePhase: BreathingPhase = ritualMoment
    ? reducedMotion
      ? "settled"
      : phaseAtSecond(ritualElapsed)
    : "settled";

  const breathingPhaseText =
    effectivePhase === "inhale"
      ? t(m.sundayZinePhaseInhale)
      : effectivePhase === "hold"
        ? t(m.sundayZinePhaseHold)
        : effectivePhase === "exhale"
          ? t(m.sundayZinePhaseExhale)
          : t(m.sundayZinePhaseSettled);

  return (
    <section
      aria-label={t(m.sundayZineRegionLabel)}
      className="sz-section"
      data-testid="sunday-zine-section"
    >
      <header className="sz-header">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="sz-kicker">{t(m.sundayZineKicker)}</span>
            <span className="sz-badge tabular-nums">{weekLabel}</span>
            <span className="sz-badge">{t(m.sundayZineEngineBadge)}</span>
          </div>
          <h2 className="sz-heading mt-1.5">{t(m.sundayZineHeading)}</h2>
          <p className="sz-subtitle mt-1">{t(m.sundayZineSubtitle)}</p>
        </div>

        <div className="sz-header-actions">
          <button
            className="sz-btn sz-btn--ghost"
            onClick={handlePrintA4}
            type="button"
          >
            {t(m.sundayZinePrintA4)}
          </button>
          <button
            className="sz-btn sz-btn--ghost"
            onClick={() => void handleCopySkillCommand()}
            type="button"
          >
            {t(m.sundayZineCopyCommand)}
          </button>
        </div>
      </header>

      <div className="sz-capture-card">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <label className="sz-kicker" htmlFor={inputId}>
            {t(m.sundayZineCaptureLabel)}
          </label>
          <span className="sz-meta tabular-nums">
            {t(m.reflectionCharCount, {
              count: draft.length,
              max: MAX_ZINE_MOMENT_LENGTH,
            })}
          </span>
        </div>

        <div className="sz-capture-row mt-2">
          <input
            autoComplete="off"
            className="sz-input"
            data-testid="sunday-zine-moment-input"
            disabled={voiceState === "transcribing"}
            id={inputId}
            maxLength={MAX_ZINE_MOMENT_LENGTH}
            onChange={(event) => {
              setDraft(event.target.value);
              if (statusMessage?.tone === "error") {
                setStatusMessage(null);
              }
            }}
            onCompositionEnd={() => {
              isComposingRef.current = false;
            }}
            onCompositionStart={() => {
              isComposingRef.current = true;
            }}
            onKeyDown={handleInputKeyDown}
            placeholder={t(m.sundayZineCapturePlaceholder)}
            type="text"
            value={draft}
          />
          <button
            aria-pressed={voiceState === "recording"}
            className={`sz-btn ${voiceState === "recording" ? "sz-btn--active" : "sz-btn--ghost"}`}
            data-testid="sunday-zine-voice-btn"
            disabled={voiceState === "transcribing"}
            onClick={() => void handleVoiceButtonClick()}
            type="button"
          >
            {voiceState === "recording"
              ? t(m.sundayZineVoiceStop, {
                  current: voiceElapsed,
                  total: MAX_VOICE_CAPTURE_SECONDS,
                })
              : voiceState === "transcribing"
                ? t(m.sundayZineVoiceTranscribing)
                : t(m.sundayZineVoiceStart)}
          </button>
          <button
            className="sz-btn sz-btn--primary"
            data-testid="sunday-zine-submit-btn"
            disabled={
              voiceState === "transcribing" || draft.trim().length === 0
            }
            onClick={handleSubmitMoment}
            type="button"
          >
            {t(m.sundayZineFoldAction)}
          </button>
        </div>

        <p className="sz-meta mt-2">{t(m.sundayZineLocalPrivacyHint)}</p>

        {statusMessage ? (
          <p
            className={
              statusMessage.tone === "error"
                ? "sz-status-error mt-2"
                : "sz-status-note mt-2"
            }
            role={statusMessage.tone === "error" ? "alert" : "status"}
          >
            {statusMessage.text}
          </p>
        ) : null}
      </div>

      {ritualMoment ? (
        <div
          aria-live="polite"
          className={`sz-ritual-card ${reducedMotion ? "is-reduced-motion" : ""} is-phase-${effectivePhase}`}
          data-phase={effectivePhase}
          data-reduced-motion={reducedMotion ? "true" : "false"}
          data-testid="sunday-zine-breathing-ritual"
          role="region"
        >
          <div className="sz-ritual-stage">
            <div aria-hidden="true" className="sz-breathing-orb">
              <ZineInkVignette motif={ritualMoment.motif} size={62} />
            </div>
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2">
                <span className="sz-kicker">{t(m.sundayZineRitualKicker)}</span>
                <span className="sz-badge tabular-nums">
                  {t(m.sundayZineQueueBadge)}
                </span>
              </div>
              <p className="sz-ritual-phase mt-1.5">{breathingPhaseText}</p>
              <p className="sz-ritual-caption mt-1">{ritualMoment.text}</p>
            </div>
          </div>

          <div className="sz-ritual-footer">
            <span className="sz-meta">
              {reducedMotion
                ? t(m.sundayZineReducedMotionHint)
                : t(m.sundayZineBreathingCadence)}
            </span>
            <button
              className="sz-btn sz-btn--ghost"
              data-testid="sunday-zine-background-btn"
              onClick={handleContinueInBackground}
              type="button"
            >
              {t(m.sundayZineContinueBackground)}
            </button>
          </div>
        </div>
      ) : null}

      {moments.length > 0 ? (
        <div className="sz-queue-card" data-testid="sunday-zine-moment-queue">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="sz-kicker">{t(m.sundayZineQueueHeading)}</span>
            <span className="sz-meta tabular-nums">
              {t(m.sundayZineQueueCount, { count: moments.length })}
            </span>
          </div>
          <ul className="sz-queue-list mt-2">
            {moments.slice(0, 6).map((item) => (
              <li className="sz-queue-item" key={item.id}>
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <time
                      className="sz-meta tabular-nums"
                      dateTime={item.capturedAt}
                    >
                      {item.capturedAt}
                    </time>
                    <span className="sz-badge">
                      {t(m.sundayZineQueueBadge)}
                    </span>
                  </div>
                  <p className="sz-queue-text mt-1">{item.text}</p>
                </div>
                <button
                  aria-label={t(m.sundayZineRemoveMoment)}
                  className="sz-btn sz-btn--ghost sz-btn--compact"
                  onClick={() => handleRemoveMoment(item.id)}
                  type="button"
                >
                  {t(m.sundayZineRemoveMoment)}
                </button>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      <div className="sz-preview-card">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <span className="sz-kicker">{t(m.sundayZinePreviewHeading)}</span>
            <p className="sz-meta mt-0.5">
              {zine.isSample
                ? t(m.sundayZinePreviewSampleMeta)
                : t(m.sundayZinePreviewReadyMeta, { count: zine.realCount })}
            </p>
          </div>
          <button
            aria-expanded={previewOpen}
            className="sz-btn sz-btn--ghost"
            data-testid="sunday-zine-toggle-preview"
            onClick={() => setPreviewOpen((prev) => !prev)}
            type="button"
          >
            {previewOpen
              ? t(m.sundayZineHidePreview)
              : t(m.sundayZineShowPreview)}
          </button>
        </div>

        {previewOpen ? (
          <div className="mt-4 space-y-4">
            <SundayZineImpositionPreview
              onSelectPage={setSelectedPage}
              panels={zine.panels}
              selectedPage={selectedPage}
            />
            <SundayZineFoldingGuide />
            <code
              className="sz-skill-command"
              data-testid="sunday-zine-skill-command"
            >
              {skillCommand}
            </code>
            <p className="sz-meta">{t(m.sundayZineLivingCoverNote)}</p>
          </div>
        ) : null}
      </div>
    </section>
  );
}
