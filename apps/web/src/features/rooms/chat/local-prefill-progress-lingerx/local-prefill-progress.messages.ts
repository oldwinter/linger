import type { Language, Translate } from "@/i18n/language";
import { defineMessages } from "@/i18n/messages";

import type { LocalPrefillProgressView } from "./local-prefill-progress-model";

const ANNOUNCE_PROGRESS_STEP_PERCENT = 25;
const ANNOUNCE_HONEST_WAIT_STEP_SECONDS = 30;

/**
 * Plain-language status copy shown when a local model silently reads a long
 * input for more than 10 seconds before emitting its first word.
 */
export const localPrefillProgressMessages = defineMessages(
  "localPrefillProgress",
  {
    readingShortLabel: "Reading long input",
    readingWithRemaining:
      "Reading long input (~{percent}% read \u00b7 ~{remainingChars} chars left) \u00b7 Waiting {waitTime}",
    readingPercentOnly:
      "Reading long input (~{percent}% read) \u00b7 Waiting {waitTime}",
    readingCompleteWaiting:
      "Reading long input (100% read) \u00b7 Waiting {waitTime}",
    honestWaitWithInputChars:
      "Local model is reading your input (~{inputChars} chars) \u00b7 Waiting {waitTime}, still working",
    honestWaitGeneric:
      "Local model is reading your input \u00b7 Waiting {waitTime}, still working",
    progressBarAria: "Long input reading progress",
    announceReadingStarted: "Reading long input, still working",
    announceReadingMilestone: "Reading long input, about {percent}% read",
    announceReadingComplete: "Finished reading long input, preparing reply",
    announceHonestWaitStartedWithChars:
      "Local model is reading your input (~{inputChars} chars), still working",
    announceHonestWaitStarted:
      "Local model is reading your input, still working",
    announceHonestWaitMilestone:
      "Local model is still reading your input, waiting over {waitTime}",
    waitSeconds: "{seconds}s",
    waitMinutes: "{minutes}m",
    waitMinutesSeconds: "{minutes}m {seconds}s",
  },
);

export function formatLocalPrefillWaitDuration(
  waitSeconds: number,
  t: Translate,
): string {
  const safeSeconds =
    Number.isFinite(waitSeconds) && waitSeconds > 0
      ? Math.floor(waitSeconds)
      : 0;
  if (safeSeconds < 60) {
    return t(localPrefillProgressMessages.waitSeconds, {
      seconds: safeSeconds,
    });
  }
  const minutes = Math.floor(safeSeconds / 60);
  const remSeconds = safeSeconds % 60;
  if (remSeconds === 0) {
    return t(localPrefillProgressMessages.waitMinutes, { minutes });
  }
  return t(localPrefillProgressMessages.waitMinutesSeconds, {
    minutes,
    seconds: remSeconds,
  });
}

const NUMBER_FORMATTERS: Readonly<Record<Language, Intl.NumberFormat>> = {
  en: new Intl.NumberFormat("en-US"),
  "zh-CN": new Intl.NumberFormat("zh-CN"),
};

export function formatLocalPrefillCharCount(
  charCount: number,
  language: Language,
): string {
  const rounded =
    Number.isFinite(charCount) && charCount > 0 ? Math.round(charCount) : 0;
  return NUMBER_FORMATTERS[language].format(rounded);
}

/**
 * Computes a coarse, milestone-throttled screen-reader announcement so
 * VoiceOver / NVDA never re-announces on every 1-second visual tick:
 * - Branch A (`real_progress`): announces on initial appearance, at 25% / 50% /
 *   75% buckets, and at 100% completion.
 * - Branch B (`honest_wait`): announces once on crossing the 10s threshold,
 *   then only at coarse 30-second milestones (30s, 60s, 90s, ...).
 */
export function resolveLocalPrefillAnnouncement(
  view: LocalPrefillProgressView,
  t: Translate,
  language: Language,
): string {
  const m = localPrefillProgressMessages;
  if (view.kind === "real_progress") {
    if (view.percent >= 100) {
      return t(m.announceReadingComplete);
    }
    const milestonePercent =
      Math.floor(view.percent / ANNOUNCE_PROGRESS_STEP_PERCENT) *
      ANNOUNCE_PROGRESS_STEP_PERCENT;
    if (milestonePercent >= ANNOUNCE_PROGRESS_STEP_PERCENT) {
      return t(m.announceReadingMilestone, { percent: milestonePercent });
    }
    return t(m.announceReadingStarted);
  }

  if (view.waitSeconds >= ANNOUNCE_HONEST_WAIT_STEP_SECONDS) {
    const milestoneSeconds =
      Math.floor(view.waitSeconds / ANNOUNCE_HONEST_WAIT_STEP_SECONDS) *
      ANNOUNCE_HONEST_WAIT_STEP_SECONDS;
    return t(m.announceHonestWaitMilestone, {
      waitTime: formatLocalPrefillWaitDuration(milestoneSeconds, t),
    });
  }

  if (view.inputChars !== undefined && view.inputChars > 0) {
    return t(m.announceHonestWaitStartedWithChars, {
      inputChars: formatLocalPrefillCharCount(view.inputChars, language),
    });
  }
  return t(m.announceHonestWaitStarted);
}
