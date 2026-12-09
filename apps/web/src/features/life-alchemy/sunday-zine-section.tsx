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
  MAX_STORED_MOMENTS,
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

const SUNDAY_ZINE_MOTION_AND_PRINT_CSS = `
@keyframes sz-breathe-cycle {
  0%,
  100% {
    transform: scale(0.9);
    opacity: 0.78;
  }
  33.3%,
  50% {
    transform: scale(1.08);
    opacity: 1;
  }
}
.sz-breathing-orb-animate {
  animation: sz-breathe-cycle 12s ease-in-out infinite;
}
@media (prefers-reduced-motion: reduce) {
  .sz-breathing-orb-animate {
    animation: none;
    transform: none;
  }
}
@media print {
  @page {
    size: A4 landscape;
    margin: 6mm;
  }
  html,
  body,
  #root {
    width: 100% !important;
    height: 100% !important;
    min-height: 0 !important;
    max-height: 100% !important;
    overflow: hidden !important;
    margin: 0 !important;
    padding: 0 !important;
    background: Canvas !important;
    color: CanvasText !important;
    color-scheme: light !important;
  }
  .app-work-surface,
  .workspace-content-viewport {
    container-type: normal !important;
    contain: none !important;
    transform: none !important;
  }
  body * {
    visibility: hidden !important;
  }
  .sz-a4-sheet,
  .sz-a4-sheet * {
    visibility: visible !important;
  }
  .sz-a4-sheet {
    position: fixed !important;
    inset: 0 !important;
    box-sizing: border-box !important;
    width: 100% !important;
    height: 100% !important;
    max-height: 100% !important;
    overflow: hidden !important;
    margin: 0 !important;
    padding: 0 !important;
    border: none !important;
    border-radius: 0 !important;
    gap: 0 !important;
    justify-content: space-between !important;
    color-scheme: light !important;
    background: Canvas !important;
    color: CanvasText !important;
    box-shadow: none !important;
    break-inside: avoid !important;
    page-break-inside: avoid !important;
    break-after: avoid !important;
    page-break-after: avoid !important;
  }
  .sz-a4-sheet * {
    color: inherit !important;
    background: transparent !important;
    box-shadow: none !important;
  }
  .sz-a4-row {
    flex: 1 1 0 !important;
    min-height: 0 !important;
    display: grid !important;
    grid-template-columns: repeat(4, minmax(0, 1fr)) !important;
    gap: 0 !important;
  }
  .sz-a4-sheet .sz-a4-panel {
    box-sizing: border-box !important;
    height: 100% !important;
    min-height: 0 !important;
    border: 0.5pt dashed GrayText !important;
    border-radius: 0 !important;
    outline: none !important;
    box-shadow: none !important;
    padding: 10pt !important;
    justify-content: space-between !important;
    color-scheme: light !important;
    background: Canvas !important;
    color: CanvasText !important;
  }
  .sz-a4-sheet .sz-a4-panel-inner {
    height: 100% !important;
    justify-content: space-between !important;
  }
  .sz-a4-panel--inverted .sz-a4-panel-inner {
    transform: rotate(180deg);
  }
  .sz-a4-sheet .sz-a4-slit-outer {
    border-top: 0.5pt dotted GrayText !important;
  }
  .sz-a4-sheet .sz-a4-slit-cut {
    border-top: 1.5pt dashed CanvasText !important;
    color: CanvasText !important;
  }
  .sz-a4-print-caption {
    display: block !important;
    font-size: 9pt;
    line-height: 1.35;
    text-align: center;
  }
  .sz-a4-sheet .sz-print-hide,
  .sz-print-hide {
    display: none !important;
  }
}
`;

const BTN_BASE =
  "inline-flex min-h-[44px] sm:min-h-[38px] cursor-pointer items-center justify-center whitespace-nowrap rounded-lg border border-transparent px-3.5 text-[13px] font-medium leading-[1.2] transition-[background-color,border-color,color] duration-150 ease-out focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-app-focus disabled:cursor-not-allowed disabled:opacity-50 motion-reduce:transition-none";
const BTN_PRIMARY = `${BTN_BASE} bg-app-action text-app-action-foreground enabled:hover:bg-app-action-hover`;
const BTN_GHOST = `${BTN_BASE} border-app-border-strong bg-app-surface text-app-ink enabled:hover:border-app-border-interactive enabled:hover:bg-app-hover`;
const BTN_ACTIVE = `${BTN_BASE} border-[var(--app-status-warning-border)] bg-[var(--app-status-warning-surface)] text-[var(--app-status-warning-text)]`;
const BTN_COMPACT_GHOST = `${BTN_GHOST} min-w-[44px] px-2.5 text-xs sm:min-h-[32px] sm:min-w-0`;
const KICKER_CLS =
  "font-mono text-[11px] font-semibold uppercase tracking-[0.06em] text-app-muted";
const META_CLS = "text-xs leading-[1.45] text-app-muted";
const BADGE_CLS =
  "inline-flex min-h-[22px] items-center rounded-full border border-[var(--app-status-neutral-border)] bg-[var(--app-status-neutral-surface)] px-[9px] text-[11px] font-semibold tracking-[0.01em] text-[var(--app-status-neutral-text)]";

type BreathingPhase = "inhale" | "hold" | "exhale" | "settled";

const CYCLE_TOTAL_SECONDS = 12;

function phaseAtSecond(elapsedSeconds: number): BreathingPhase {
  if (elapsedSeconds >= CYCLE_TOTAL_SECONDS) return "settled";
  if (elapsedSeconds < 4) return "inhale";
  if (elapsedSeconds < 6) return "hold";
  return "exhale";
}

function copyTextWithExecCommandFallback(text: string): boolean {
  if (
    typeof document === "undefined" ||
    !document.body ||
    typeof document.execCommand !== "function"
  ) {
    return false;
  }
  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.setAttribute("readonly", "");
  textarea.style.position = "fixed";
  textarea.style.opacity = "0";
  textarea.style.pointerEvents = "none";
  textarea.style.left = "-9999px";
  document.body.appendChild(textarea);
  try {
    textarea.focus();
    textarea.select();
    textarea.setSelectionRange(0, text.length);
    return document.execCommand("copy");
  } catch {
    return false;
  } finally {
    textarea.remove();
  }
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
    () => buildLocalSkillPrompt(weekLabel, moments),
    [moments, weekLabel],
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
      const next = [moment, ...base].slice(0, MAX_STORED_MOMENTS);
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
      // Fall through to execCommand fallback or inline copy guidance.
    }

    if (copyTextWithExecCommandFallback(skillCommand)) {
      setStatusMessage({
        text: t(m.sundayZineCommandCopied),
        tone: "neutral",
      });
      return;
    }

    setPreviewOpen(true);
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

  const isOrbAnimating = !reducedMotion && effectivePhase !== "settled";

  return (
    <section
      aria-label={t(m.sundayZineRegionLabel)}
      className="flex flex-col gap-4 rounded-[14px] border border-app-border-strong bg-app-surface p-3.5 text-app-ink shadow-sm sm:p-5"
      data-testid="sunday-zine-section"
    >
      <style>{SUNDAY_ZINE_MOTION_AND_PRINT_CSS}</style>
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className={KICKER_CLS}>{t(m.sundayZineKicker)}</span>
            <span className={`${BADGE_CLS} tabular-nums`}>{weekLabel}</span>
            <span className={BADGE_CLS}>{t(m.sundayZineEngineBadge)}</span>
          </div>
          <h2 className="mt-1.5 text-[17px] font-semibold leading-[1.3] tracking-[-0.015em] text-app-ink">
            {t(m.sundayZineHeading)}
          </h2>
          <p className="mt-1 text-[13px] leading-[1.5] text-app-muted">
            {t(m.sundayZineSubtitle)}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button className={BTN_GHOST} onClick={handlePrintA4} type="button">
            {t(m.sundayZinePrintA4)}
          </button>
          <button
            className={BTN_GHOST}
            onClick={() => void handleCopySkillCommand()}
            type="button"
          >
            {t(m.sundayZineCopyCommand)}
          </button>
        </div>
      </header>

      <div className="rounded-[10px] border border-app-border bg-app-canvas px-4 py-3.5">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <label className={KICKER_CLS} htmlFor={inputId}>
            {t(m.sundayZineCaptureLabel)}
          </label>
          <span className={`${META_CLS} tabular-nums`}>
            {t(m.reflectionCharCount, {
              count: draft.length,
              max: MAX_ZINE_MOMENT_LENGTH,
            })}
          </span>
        </div>

        <div className="mt-2 flex flex-wrap items-stretch gap-2">
          <input
            autoComplete="off"
            className="min-h-[44px] min-w-0 flex-[1_1_240px] rounded-lg border border-[var(--app-field-border)] bg-[var(--app-field-surface)] px-3 text-[13.5px] leading-[1.4] text-app-ink placeholder:text-app-placeholder enabled:hover:border-[var(--app-field-border-hover)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-app-field-focus sm:min-h-[38px]"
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
            className={voiceState === "recording" ? BTN_ACTIVE : BTN_GHOST}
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
            className={BTN_PRIMARY}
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

        <p className={`${META_CLS} mt-2`}>{t(m.sundayZineLocalPrivacyHint)}</p>

        {statusMessage ? (
          <p
            className={
              statusMessage.tone === "error"
                ? "mt-2 text-[12.5px] font-medium text-[var(--app-status-danger-text)]"
                : "mt-2 text-[12.5px] font-medium text-app-status-success-text"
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
          className="flex flex-col gap-3 rounded-xl border border-app-border-strong bg-app-surface-soft p-4"
          data-phase={effectivePhase}
          data-reduced-motion={reducedMotion ? "true" : "false"}
          data-testid="sunday-zine-breathing-ritual"
          role="region"
        >
          <div className="flex flex-wrap items-center gap-4">
            <div
              aria-hidden="true"
              className={`grid h-[84px] w-[84px] shrink-0 place-items-center rounded-full border-[1.5px] border-app-border-interactive bg-app-surface text-app-ink motion-reduce:animate-none ${
                isOrbAnimating
                  ? "sz-breathing-orb-animate"
                  : reducedMotion
                    ? "transition-opacity duration-200 ease-out"
                    : "scale-100"
              }`}
            >
              <ZineInkVignette motif={ritualMoment.motif} size={62} />
            </div>
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2">
                <span className={KICKER_CLS}>
                  {t(m.sundayZineRitualKicker)}
                </span>
                <span className={`${BADGE_CLS} tabular-nums`}>
                  {t(m.sundayZineQueueBadge)}
                </span>
              </div>
              <p className="mt-1.5 text-[14.5px] font-semibold text-app-ink">
                {breathingPhaseText}
              </p>
              <p className="mt-1 text-[13px] leading-[1.5] text-app-muted [overflow-wrap:anywhere]">
                {ritualMoment.text}
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-dashed border-app-border-strong pt-2.5">
            <span className={META_CLS}>
              {reducedMotion
                ? t(m.sundayZineReducedMotionHint)
                : t(m.sundayZineBreathingCadence)}
            </span>
            <button
              className={BTN_GHOST}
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
        <div
          className="rounded-[10px] border border-app-border bg-app-canvas px-4 py-3.5"
          data-testid="sunday-zine-moment-queue"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className={KICKER_CLS}>{t(m.sundayZineQueueHeading)}</span>
            <span className={`${META_CLS} tabular-nums`}>
              {t(m.sundayZineQueueCount, { count: moments.length })}
            </span>
          </div>
          <ul className="mt-2 flex flex-col gap-2">
            {moments.map((item) => (
              <li
                className="flex flex-wrap items-center justify-between gap-2.5 rounded-lg border border-app-border bg-app-surface px-3 py-2.5"
                key={item.id}
              >
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <time
                      className={`${META_CLS} tabular-nums`}
                      dateTime={item.capturedAt}
                    >
                      {item.capturedAt}
                    </time>
                    <span className={BADGE_CLS}>
                      {t(m.sundayZineQueueBadge)}
                    </span>
                  </div>
                  <p className="mt-1 text-[13px] leading-[1.45] text-app-ink [overflow-wrap:anywhere]">
                    {item.text}
                  </p>
                </div>
                <button
                  aria-label={t(m.sundayZineRemoveMoment)}
                  className={BTN_COMPACT_GHOST}
                  data-voice-risk="never"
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

      <div className="rounded-[10px] border border-app-border bg-app-canvas px-4 py-3.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <span className={KICKER_CLS}>{t(m.sundayZinePreviewHeading)}</span>
            <p className={`${META_CLS} mt-0.5`}>
              {zine.isSample
                ? t(m.sundayZinePreviewSampleMeta)
                : t(m.sundayZinePreviewReadyMeta, { count: zine.realCount })}
            </p>
          </div>
          <button
            aria-expanded={previewOpen}
            className={BTN_GHOST}
            data-testid="sunday-zine-toggle-preview"
            data-voice-close={previewOpen ? "" : undefined}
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
              className="block select-all rounded-md border border-app-border bg-app-surface px-2.5 py-2 font-mono text-[11.5px] leading-[1.45] text-app-ink [overflow-wrap:anywhere]"
              data-testid="sunday-zine-skill-command"
            >
              {skillCommand}
            </code>
            <p className={META_CLS}>{t(m.sundayZineLivingCoverNote)}</p>
          </div>
        ) : null}
      </div>
    </section>
  );
}
