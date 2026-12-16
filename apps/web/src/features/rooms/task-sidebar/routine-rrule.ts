import { type Translate, formatLocale, translate } from "@/i18n/language";
import type { Message } from "@/i18n/messages";

import { routineP2Messages as pm } from "./routine-p2.messages";

export const WEEKDAYS = [
  "monday",
  "tuesday",
  "wednesday",
  "thursday",
  "friday",
  "saturday",
  "sunday",
] as const;

export function clockFormat() {
  return new Intl.DateTimeFormat(formatLocale(), {
    hour: "numeric",
    minute: "2-digit",
  });
}

/** The name of a weekday in the language on screen, such as "Monday" or "Mon". */
export function weekdayName(
  weekday: (typeof WEEKDAYS)[number],
  width: "long" | "short",
) {
  // 1 January 2024 was a Monday.
  return new Intl.DateTimeFormat(formatLocale(), {
    weekday: width,
    timeZone: "UTC",
  }).format(new Date(Date.UTC(2024, 0, 1 + WEEKDAYS.indexOf(weekday))));
}

/** A time of day such as "9:00 AM", in the language on screen. */
export function formatClock(hour: number, minute: number) {
  const date = new Date();
  date.setHours(hour, minute, 0, 0);
  return clockFormat().format(date);
}

export type RRuleWeekdayCode = "MO" | "TU" | "WE" | "TH" | "FR" | "SA" | "SU";
export type RRuleVisualFreq =
  | "HOURLY"
  | "DAILY"
  | "WEEKLY"
  | "MONTHLY"
  | "YEARLY";
export type RRuleMonthlyMode = "day_of_month" | "nth_weekday";
export type RRuleEndMode = "never" | "count" | "until";
export type RRuleNthOrdinal = 1 | 2 | 3 | 4 | -1;

export const RRULE_WEEKDAY_CODES: readonly RRuleWeekdayCode[] = [
  "MO",
  "TU",
  "WE",
  "TH",
  "FR",
  "SA",
  "SU",
];

const RRULE_CODE_TO_WEEKDAY: Record<
  RRuleWeekdayCode,
  (typeof WEEKDAYS)[number]
> = {
  MO: "monday",
  TU: "tuesday",
  WE: "wednesday",
  TH: "thursday",
  FR: "friday",
  SA: "saturday",
  SU: "sunday",
};

export type RRulePresetId =
  | "every_weekday"
  | "every_2_weeks"
  | "first_monday"
  | "last_day_of_month"
  | "custom";

export const RRULE_PRESET_EXPRESSIONS: Record<
  Exclude<RRulePresetId, "custom">,
  string
> = {
  every_weekday: "FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR;BYHOUR=9;BYMINUTE=0",
  every_2_weeks: "FREQ=WEEKLY;INTERVAL=2;BYDAY=MO;BYHOUR=9;BYMINUTE=0",
  first_monday: "FREQ=MONTHLY;BYDAY=1MO;BYHOUR=9;BYMINUTE=0",
  last_day_of_month: "FREQ=MONTHLY;BYMONTHDAY=-1;BYHOUR=9;BYMINUTE=0",
};

export interface RRuleVisualState {
  readonly freq: RRuleVisualFreq;
  readonly interval: number;
  readonly weekdays: readonly RRuleWeekdayCode[];
  readonly monthlyMode: RRuleMonthlyMode;
  readonly monthDay: number; // 1..31 or -1 for last day
  readonly nthOrdinal: RRuleNthOrdinal;
  readonly nthWeekday: RRuleWeekdayCode;
  readonly time: string; // HH:mm
  readonly minuteOfHour: number; // 0..59 for HOURLY
  readonly endMode: RRuleEndMode;
  readonly count: number;
  readonly untilDate: string; // YYYY-MM-DD
}

export interface ParsedRRuleResult {
  readonly visual: RRuleVisualState;
  readonly losslesslyVisualizable: boolean;
  readonly normalized: string;
}

const MAX_RRULE_LEN = 512;
const MAX_RRULE_INTERVAL = 1000;
const MAX_RRULE_COUNT = 100_000;
const SUPPORTED_BACKEND_FREQS = new Set([
  "HOURLY",
  "DAILY",
  "WEEKLY",
  "MONTHLY",
]);
const SUPPORTED_BACKEND_KEYS = new Set([
  "FREQ",
  "INTERVAL",
  "BYDAY",
  "BYHOUR",
  "BYMINUTE",
  "BYMONTHDAY",
  "COUNT",
  "UNTIL",
  "WKST",
]);
const BYDAY_ATOM_RE = /^([+-]?[1-5])?(MO|TU|WE|TH|FR|SA|SU)$/u;
const STRICT_POS_INT_RE = /^\d+$/u;
const SIGNED_INT_RE = /^[+-]?\d+$/u;
const UNTIL_DATE_RE = /^(\d{4})(\d{2})(\d{2})$/u;
const UNTIL_DATETIME_RE = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z?$/u;

export function defaultRRuleVisualState(): RRuleVisualState {
  return {
    freq: "WEEKLY",
    interval: 1,
    weekdays: ["MO", "TU", "WE", "TH", "FR"],
    monthlyMode: "day_of_month",
    monthDay: 1,
    nthOrdinal: 1,
    nthWeekday: "MO",
    time: "09:00",
    minuteOfHour: 0,
    endMode: "never",
    count: 10,
    untilDate: "",
  };
}

export function stripRRulePrefix(raw: string): string {
  const trimmed = raw.trim();
  return /^RRULE:/iu.test(trimmed) ? trimmed.slice(6).trim() : trimmed;
}

function parseStrictIntList(
  raw: string,
  min: number,
  max: number,
  allowNegativeNonZero: boolean,
): number[] | null {
  const values: number[] = [];
  for (const token of raw.split(",")) {
    if (!token) return null;
    if (allowNegativeNonZero) {
      if (!SIGNED_INT_RE.test(token)) return null;
    } else if (!STRICT_POS_INT_RE.test(token)) {
      return null;
    }
    const n = Number.parseInt(token, 10);
    if (!Number.isSafeInteger(n) || n < min || n > max) return null;
    if (allowNegativeNonZero && n === 0) return null;
    if (!values.includes(n)) values.push(n);
  }
  return values.length > 0 ? values.sort((a, b) => a - b) : null;
}

function parseUntilIsoDate(raw: string): string | null {
  const upper = raw.toUpperCase();
  const dateOnly = UNTIL_DATE_RE.exec(upper);
  if (dateOnly) {
    const [, y, mo, d] = dateOnly;
    return isValidCalendarDate(Number(y), Number(mo), Number(d))
      ? `${y}-${mo}-${d}`
      : null;
  }
  const dtMatch = UNTIL_DATETIME_RE.exec(upper);
  if (dtMatch) {
    const [, y, mo, d, hh, mm, ss] = dtMatch;
    if (
      !isValidCalendarDate(Number(y), Number(mo), Number(d)) ||
      Number(hh) > 23 ||
      Number(mm) > 59 ||
      Number(ss) > 59
    ) {
      return null;
    }
    return `${y}-${mo}-${d}`;
  }
  const parsed = Date.parse(raw);
  if (!Number.isNaN(parsed) && /^\d{4}-\d{2}-\d{2}T/u.test(raw)) {
    return new Date(parsed).toISOString().slice(0, 10);
  }
  return null;
}

function isValidCalendarDate(
  year: number,
  month: number,
  day: number,
): boolean {
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const dt = new Date(Date.UTC(year, month - 1, day));
  return (
    dt.getUTCFullYear() === year &&
    dt.getUTCMonth() === month - 1 &&
    dt.getUTCDate() === day
  );
}

interface RawParsedRRule {
  readonly freq: string;
  readonly interval: number;
  readonly byDay: readonly { ordinal: number; code: RRuleWeekdayCode }[];
  readonly byHour: readonly number[];
  readonly byMinute: readonly number[];
  readonly byMonthDay: readonly number[];
  readonly count: number | null;
  readonly untilRaw: string | null;
  readonly untilDate: string | null;
  readonly wkst: RRuleWeekdayCode;
}

function parseRawRRule(raw: string): {
  parsed?: RawParsedRRule;
  error?: "invalid" | "too_frequent";
} {
  const cleaned = stripRRulePrefix(raw);
  if (
    !cleaned ||
    cleaned.length > MAX_RRULE_LEN ||
    /[\s\p{Cc}]/u.test(cleaned)
  ) {
    return { error: "invalid" };
  }
  const parts = cleaned.split(";");
  const seen = new Set<string>();
  let freq = "";
  let interval = 1;
  let byDay: { ordinal: number; code: RRuleWeekdayCode }[] = [];
  let byHour: number[] = [];
  let byMinute: number[] = [];
  let byMonthDay: number[] = [];
  let count: number | null = null;
  let untilRaw: string | null = null;
  let untilDate: string | null = null;
  let wkst: RRuleWeekdayCode = "MO";

  for (const part of parts) {
    if (!part) return { error: "invalid" };
    const eqIdx = part.indexOf("=");
    if (eqIdx <= 0 || eqIdx === part.length - 1) return { error: "invalid" };
    const key = part.slice(0, eqIdx).toUpperCase();
    const val = part.slice(eqIdx + 1);
    if (
      val.includes("=") ||
      seen.has(key) ||
      !SUPPORTED_BACKEND_KEYS.has(key)
    ) {
      return { error: "invalid" };
    }
    seen.add(key);

    if (key === "FREQ") {
      const upper = val.toUpperCase();
      if (!SUPPORTED_BACKEND_FREQS.has(upper)) return { error: "invalid" };
      freq = upper;
    } else if (key === "INTERVAL") {
      if (!STRICT_POS_INT_RE.test(val)) return { error: "invalid" };
      const n = Number.parseInt(val, 10);
      if (!Number.isSafeInteger(n) || n < 1 || n > MAX_RRULE_INTERVAL) {
        return { error: "invalid" };
      }
      interval = n;
    } else if (key === "BYDAY") {
      const parsedDays: { ordinal: number; code: RRuleWeekdayCode }[] = [];
      for (const atom of val.split(",")) {
        const match = BYDAY_ATOM_RE.exec(atom.toUpperCase());
        if (!match) return { error: "invalid" };
        const ordinal = match[1] ? Number.parseInt(match[1], 10) : 0;
        const code = match[2] as RRuleWeekdayCode;
        if (
          !parsedDays.some(
            (item) => item.ordinal === ordinal && item.code === code,
          )
        ) {
          parsedDays.push({ ordinal, code });
        }
      }
      if (parsedDays.length === 0) return { error: "invalid" };
      byDay = parsedDays;
    } else if (key === "BYHOUR") {
      const hours = parseStrictIntList(val, 0, 23, false);
      if (!hours) return { error: "invalid" };
      byHour = hours;
    } else if (key === "BYMINUTE") {
      const mins = parseStrictIntList(val, 0, 59, false);
      if (!mins) return { error: "invalid" };
      byMinute = mins;
    } else if (key === "BYMONTHDAY") {
      const mdays = parseStrictIntList(val, -31, 31, true);
      if (!mdays) return { error: "invalid" };
      byMonthDay = mdays;
    } else if (key === "COUNT") {
      if (!STRICT_POS_INT_RE.test(val)) return { error: "invalid" };
      const n = Number.parseInt(val, 10);
      if (!Number.isSafeInteger(n) || n < 1 || n > MAX_RRULE_COUNT) {
        return { error: "invalid" };
      }
      count = n;
    } else if (key === "UNTIL") {
      const isoDate = parseUntilIsoDate(val);
      if (!isoDate) return { error: "invalid" };
      untilRaw = val;
      untilDate = isoDate;
    } else if (key === "WKST") {
      const upper = val.toUpperCase();
      if (!(RRULE_WEEKDAY_CODES as readonly string[]).includes(upper)) {
        return { error: "invalid" };
      }
      wkst = upper as RRuleWeekdayCode;
    }
  }

  if (!freq) return { error: "invalid" };
  if (count !== null && untilRaw !== null) return { error: "invalid" };
  if (freq !== "MONTHLY" && byDay.some((item) => item.ordinal !== 0)) {
    return { error: "invalid" };
  }

  // Enforce >= 10-minute spacing on BYMINUTE (when count is unset or > 1).
  if ((count === null || count > 1) && byMinute.length >= 2) {
    for (let i = 1; i < byMinute.length; i += 1) {
      if (byMinute[i]! - byMinute[i - 1]! < 10) {
        return { error: "too_frequent" };
      }
    }
    const wrapGap = 60 - byMinute[byMinute.length - 1]! + byMinute[0]!;
    if (wrapGap < 10) {
      const consecutiveHourly =
        freq === "HOURLY" &&
        interval === 1 &&
        (byHour.length === 0 ||
          byHour.some((h, idx) => idx > 0 && h === byHour[idx - 1]! + 1));
      const consecutiveByHour =
        byHour.length >= 2 &&
        byHour.some((h, idx) => idx > 0 && h === byHour[idx - 1]! + 1);
      if (consecutiveHourly || consecutiveByHour) {
        return { error: "too_frequent" };
      }
    }
  }

  return {
    parsed: {
      freq,
      interval,
      byDay,
      byHour,
      byMinute,
      byMonthDay,
      count,
      untilRaw,
      untilDate,
      wkst,
    },
  };
}

/**
 * Validates an RFC 5545 RRULE expression on the client against TeamHub's
 * supported subset and minimum 10-minute spacing rule.
 */
export function validateRRuleClient(
  expression: string,
  t: Translate = translate,
): string | null {
  const result = parseRawRRule(expression);
  if (result.error === "too_frequent") return t(pm.rruleTooFrequent);
  if (result.error === "invalid") return t(pm.rruleInvalid);
  return null;
}

/**
 * Serializes the visual RRULE builder state into TeamHub's exact canonical
 * RFC 5545 RRULE string (YEARLY maps seamlessly to `FREQ=MONTHLY;INTERVAL=12*N`).
 */
export function buildRRuleFromVisual(state: RRuleVisualState): string {
  const parts: string[] = [];
  const safeInterval = Math.max(
    1,
    Math.min(
      state.freq === "YEARLY" ? 83 : MAX_RRULE_INTERVAL,
      Math.trunc(state.interval) || 1,
    ),
  );
  const backendFreq = state.freq === "YEARLY" ? "MONTHLY" : state.freq;
  const backendInterval =
    state.freq === "YEARLY" ? safeInterval * 12 : safeInterval;

  parts.push(`FREQ=${backendFreq}`);
  if (backendInterval > 1) {
    parts.push(`INTERVAL=${backendInterval}`);
  }

  if (state.freq === "WEEKLY") {
    const ordered = RRULE_WEEKDAY_CODES.filter((code) =>
      state.weekdays.includes(code),
    );
    const chosen = ordered.length > 0 ? ordered : ["MO"];
    parts.push(`BYDAY=${chosen.join(",")}`);
  } else if (state.freq === "MONTHLY" || state.freq === "YEARLY") {
    if (state.monthlyMode === "nth_weekday") {
      parts.push(`BYDAY=${state.nthOrdinal}${state.nthWeekday}`);
    } else {
      const mday =
        state.monthDay === -1
          ? -1
          : Math.max(1, Math.min(31, Math.trunc(state.monthDay) || 1));
      parts.push(`BYMONTHDAY=${mday}`);
    }
  }

  if (state.freq === "HOURLY") {
    const minute = Math.max(
      0,
      Math.min(59, Math.trunc(state.minuteOfHour) || 0),
    );
    parts.push(`BYMINUTE=${minute}`);
  } else {
    const [rawH, rawM] = state.time.split(":");
    const hour = Math.max(
      0,
      Math.min(23, Number.parseInt(rawH ?? "9", 10) || 0),
    );
    const minute = Math.max(
      0,
      Math.min(59, Number.parseInt(rawM ?? "0", 10) || 0),
    );
    parts.push(`BYHOUR=${hour}`);
    parts.push(`BYMINUTE=${minute}`);
  }

  if (state.endMode === "count") {
    const count = Math.max(
      1,
      Math.min(MAX_RRULE_COUNT, Math.trunc(state.count) || 1),
    );
    parts.push(`COUNT=${count}`);
  } else if (state.endMode === "until") {
    const cleanDate = state.untilDate.trim();
    if (/^\d{4}-\d{2}-\d{2}$/u.test(cleanDate)) {
      parts.push(`UNTIL=${cleanDate.replaceAll("-", "")}`);
    }
  }

  return parts.join(";");
}

/**
 * Parses an RRULE string into visual editor state and reports whether the
 * visual controls represent it losslessly (false for complex CLI rules with
 * multiple BYHOUR/BYMINUTE, WKST, mixed BYMONTHDAY+BYDAY, or unknown params).
 */
export function parseRRuleToVisual(raw: string): ParsedRRuleResult {
  const normalized = stripRRulePrefix(raw);
  const fallback = defaultRRuleVisualState();
  const { parsed } = parseRawRRule(normalized);
  if (!parsed) {
    return { visual: fallback, losslesslyVisualizable: false, normalized };
  }

  const singleHour = parsed.byHour.length <= 1;
  const singleMinute = parsed.byMinute.length <= 1;
  const standardWkst = parsed.wkst === "MO";
  const simpleUntil =
    !parsed.untilRaw ||
    UNTIL_DATE_RE.test(parsed.untilRaw.toUpperCase()) ||
    /^\d{8}T235959Z$/u.test(parsed.untilRaw.toUpperCase());

  const hour = parsed.byHour[0] ?? 9;
  const minute = parsed.byMinute[0] ?? 0;
  const time = `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;

  let visualFreq: RRuleVisualFreq = parsed.freq as RRuleVisualFreq;
  let visualInterval = parsed.interval;
  if (
    parsed.freq === "MONTHLY" &&
    parsed.interval >= 12 &&
    parsed.interval % 12 === 0
  ) {
    visualFreq = "YEARLY";
    visualInterval = parsed.interval / 12;
  }

  let losslesslyVisualizable =
    singleHour && singleMinute && standardWkst && simpleUntil;
  let weekdays: RRuleWeekdayCode[] = ["MO", "TU", "WE", "TH", "FR"];
  let monthlyMode: RRuleMonthlyMode = "day_of_month";
  let monthDay = 1;
  let nthOrdinal: RRuleNthOrdinal = 1;
  let nthWeekday: RRuleWeekdayCode = "MO";

  if (parsed.freq === "HOURLY") {
    if (
      parsed.byDay.length > 0 ||
      parsed.byMonthDay.length > 0 ||
      parsed.byHour.length > 0
    ) {
      losslesslyVisualizable = false;
    }
  } else if (parsed.freq === "DAILY") {
    if (parsed.byDay.length > 0 || parsed.byMonthDay.length > 0) {
      losslesslyVisualizable = false;
    }
  } else if (parsed.freq === "WEEKLY") {
    if (
      parsed.byMonthDay.length > 0 ||
      parsed.byDay.some((d) => d.ordinal !== 0)
    ) {
      losslesslyVisualizable = false;
    }
    if (parsed.byDay.length > 0) {
      weekdays = parsed.byDay.map((d) => d.code);
    } else {
      losslesslyVisualizable = false;
    }
  } else if (parsed.freq === "MONTHLY") {
    if (parsed.byMonthDay.length > 0 && parsed.byDay.length > 0) {
      losslesslyVisualizable = false;
    } else if (parsed.byMonthDay.length === 1) {
      const mday = parsed.byMonthDay[0]!;
      if (mday === -1 || (mday >= 1 && mday <= 31)) {
        monthlyMode = "day_of_month";
        monthDay = mday;
      } else {
        losslesslyVisualizable = false;
      }
    } else if (parsed.byDay.length === 1) {
      const atom = parsed.byDay[0]!;
      if (
        atom.ordinal === 1 ||
        atom.ordinal === 2 ||
        atom.ordinal === 3 ||
        atom.ordinal === 4 ||
        atom.ordinal === -1
      ) {
        monthlyMode = "nth_weekday";
        nthOrdinal = atom.ordinal;
        nthWeekday = atom.code;
      } else {
        losslesslyVisualizable = false;
      }
    } else {
      losslesslyVisualizable = false;
    }
  }

  const endMode: RRuleEndMode =
    parsed.count !== null ? "count" : parsed.untilDate ? "until" : "never";

  return {
    visual: {
      freq: visualFreq,
      interval: visualInterval,
      weekdays,
      monthlyMode,
      monthDay,
      nthOrdinal,
      nthWeekday,
      time,
      minuteOfHour: minute,
      endMode,
      count: parsed.count ?? 10,
      untilDate: parsed.untilDate ?? "",
    },
    losslesslyVisualizable,
    normalized,
  };
}

export function detectRRulePreset(expression: string): RRulePresetId {
  const normalized = stripRRulePrefix(expression).toUpperCase();
  for (const [id, expr] of Object.entries(RRULE_PRESET_EXPRESSIONS)) {
    if (normalized === expr) {
      return id as Exclude<RRulePresetId, "custom">;
    }
  }
  return "custom";
}

function ordinalLabel(ordinal: RRuleNthOrdinal, t: Translate): string {
  const map: Record<RRuleNthOrdinal, Message<string>> = {
    1: pm.rruleOrdinalFirst,
    2: pm.rruleOrdinalSecond,
    3: pm.rruleOrdinalThird,
    4: pm.rruleOrdinalFourth,
    [-1]: pm.rruleOrdinalLast,
  };
  return t(map[ordinal]);
}

/**
 * Translates common RFC 5545 RRULE expressions into a concise human-readable
 * sentence in the active UI language; returns `null` for exotic expressions.
 */
export function describeRRuleExpression(
  expression: string | null | undefined,
  t: Translate = translate,
): string | null {
  if (typeof expression !== "string" || !expression.trim()) return null;
  const { visual, losslesslyVisualizable } = parseRRuleToVisual(expression);
  if (!losslesslyVisualizable) return null;

  const [rawH, rawM] = visual.time.split(":");
  const timeText = formatClock(Number(rawH ?? 9), Number(rawM ?? 0));
  let base: string;

  if (visual.freq === "HOURLY") {
    base = t(pm.rruleSummaryHourly, {
      count: visual.interval,
      interval: visual.interval,
      minute: String(visual.minuteOfHour).padStart(2, "0"),
    });
  } else if (visual.freq === "DAILY") {
    base = t(pm.rruleSummaryDaily, {
      count: visual.interval,
      interval: visual.interval,
      time: timeText,
    });
  } else if (visual.freq === "WEEKLY") {
    const ordered = RRULE_WEEKDAY_CODES.filter((code) =>
      visual.weekdays.includes(code),
    );
    const width = ordered.length === 1 ? "long" : "short";
    const days = ordered
      .map((code) => weekdayName(RRULE_CODE_TO_WEEKDAY[code], width))
      .join(", ");
    base = t(pm.rruleSummaryWeekly, {
      count: visual.interval,
      interval: visual.interval,
      days,
      time: timeText,
    });
  } else if (visual.freq === "MONTHLY") {
    if (visual.monthlyMode === "nth_weekday") {
      base = t(pm.rruleSummaryMonthlyNth, {
        count: visual.interval,
        interval: visual.interval,
        ordinal: ordinalLabel(visual.nthOrdinal, t),
        weekday: weekdayName(RRULE_CODE_TO_WEEKDAY[visual.nthWeekday], "long"),
        time: timeText,
      });
    } else if (visual.monthDay === -1) {
      base = t(pm.rruleSummaryMonthlyLastDay, {
        count: visual.interval,
        interval: visual.interval,
        time: timeText,
      });
    } else {
      base = t(pm.rruleSummaryMonthlyDay, {
        count: visual.interval,
        interval: visual.interval,
        day: visual.monthDay,
        time: timeText,
      });
    }
  } else {
    if (visual.monthlyMode === "nth_weekday") {
      base = t(pm.rruleSummaryYearlyNth, {
        count: visual.interval,
        interval: visual.interval,
        ordinal: ordinalLabel(visual.nthOrdinal, t),
        weekday: weekdayName(RRULE_CODE_TO_WEEKDAY[visual.nthWeekday], "long"),
        time: timeText,
      });
    } else if (visual.monthDay === -1) {
      base = t(pm.rruleSummaryYearlyLastDay, {
        count: visual.interval,
        interval: visual.interval,
        time: timeText,
      });
    } else {
      base = t(pm.rruleSummaryYearlyDay, {
        count: visual.interval,
        interval: visual.interval,
        day: visual.monthDay,
        time: timeText,
      });
    }
  }

  if (visual.endMode === "count") {
    return t(pm.rruleSummaryWithCount, {
      base,
      count: visual.count,
    });
  }
  if (visual.endMode === "until" && visual.untilDate) {
    return t(pm.rruleSummaryWithUntil, {
      base,
      date: visual.untilDate,
    });
  }
  return base;
}
