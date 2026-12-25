import { formatLocale, type Language, type Translate } from "@/i18n/language";
import { defineMessages } from "@/i18n/messages";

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

const numberFormatters = new Map<string, Intl.NumberFormat>();

function getNumberFormatter(locale: string): Intl.NumberFormat | undefined {
  const existing = numberFormatters.get(locale);
  if (existing) return existing;
  try {
    const formatter = new Intl.NumberFormat(locale);
    numberFormatters.set(locale, formatter);
    return formatter;
  } catch {
    return undefined;
  }
}

export function formatLocalPrefillCharCount(
  charCount: number,
  language: Language,
): string {
  const rounded =
    Number.isFinite(charCount) && charCount > 0 ? Math.round(charCount) : 0;
  const formatter = getNumberFormatter(formatLocale(language));
  return formatter ? formatter.format(rounded) : String(rounded);
}
