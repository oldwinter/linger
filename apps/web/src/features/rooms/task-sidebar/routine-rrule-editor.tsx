import {
  ArrowDown01Icon,
  ArrowRight01Icon,
  InformationCircleIcon,
} from "@hugeicons/core-free-icons";
import { useState } from "react";

import { Icon } from "@/components/ui/icon";
import { Select, SelectItem } from "@/components/ui/select";
import type { Message } from "@/i18n/messages";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { WEEKDAYS, weekdayName } from "./routine-cadence";
import {
  DIALOG_FIELD_CLASS,
  DIALOG_SMALL_FIELD_CLASS,
} from "./routine-dialog-editors";
import { routineP2Messages as pm } from "./routine-p2.messages";
import {
  buildRRuleFromVisual,
  describeRRuleExpression,
  detectRRulePreset,
  isValidIsoCalendarDate,
  parseRRuleToVisual,
  RRULE_PRESET_EXPRESSIONS,
  RRULE_WEEKDAY_CODES,
  type RRuleEndMode,
  type RRuleNthOrdinal,
  type RRulePresetId,
  type RRuleVisualFreq,
  type RRuleVisualState,
  type RRuleWeekdayCode,
  validateRRuleClient,
} from "./routine-rrule";
import { RoutineTimeField } from "./routine-time-field";

const WEEKDAY_BY_CODE: Record<RRuleWeekdayCode, (typeof WEEKDAYS)[number]> = {
  MO: "monday",
  TU: "tuesday",
  WE: "wednesday",
  TH: "thursday",
  FR: "friday",
  SA: "saturday",
  SU: "sunday",
};

const PRESET_ITEMS: readonly (readonly [RRulePresetId, Message<string>])[] = [
  ["every_weekday", pm.rrulePresetWeekdays],
  ["every_2_weeks", pm.rrulePresetBiweekly],
  ["first_monday", pm.rrulePresetFirstMonday],
  ["last_day_of_month", pm.rrulePresetLastDayOfMonth],
  ["custom", pm.rrulePresetCustom],
];

const FREQ_ITEMS: readonly (readonly [RRuleVisualFreq, Message<string>])[] = [
  ["HOURLY", pm.rruleFreqHourly],
  ["DAILY", pm.rruleFreqDaily],
  ["WEEKLY", pm.rruleFreqWeekly],
  ["MONTHLY", pm.rruleFreqMonthly],
  ["YEARLY", pm.rruleFreqYearly],
];

const ORDINAL_ITEMS: readonly (readonly [RRuleNthOrdinal, Message<string>])[] =
  [
    [1, pm.rruleOrdinalFirst],
    [2, pm.rruleOrdinalSecond],
    [3, pm.rruleOrdinalThird],
    [4, pm.rruleOrdinalFourth],
    [-1, pm.rruleOrdinalLast],
  ];

const INTERVAL_UNIT_BY_FREQ: Record<
  RRuleVisualFreq,
  Message<{ readonly one: string; readonly other: string }>
> = {
  HOURLY: pm.rruleIntervalUnitHourly,
  DAILY: pm.rruleIntervalUnitDaily,
  WEEKLY: pm.rruleIntervalUnitWeekly,
  MONTHLY: pm.rruleIntervalUnitMonthly,
  YEARLY: pm.rruleIntervalUnitYearly,
};

export interface RoutineRRuleEditorProps {
  readonly disabled: boolean;
  readonly expression: string;
  readonly isUntouchedExisting: boolean;
  readonly onChange: (nextExpression: string) => void;
  readonly onDraftErrorChange?: (error: string | null) => void;
}

export function RoutineRRuleEditor({
  disabled,
  expression,
  isUntouchedExisting,
  onChange,
  onDraftErrorChange,
}: RoutineRRuleEditorProps) {
  const t = useT();
  const parsed = parseRRuleToVisual(expression);
  const { losslesslyVisualizable, visual } = parsed;
  const activePreset = detectRRulePreset(expression);
  const [rawOpen, setRawOpen] = useState(() => !losslesslyVisualizable);
  // Buffers an empty or incomplete UNTIL date input so editing/clearing the
  // date field never drops UNTIL or flips the selector back to "Never".
  const [bufferedUntil, setBufferedUntil] = useState<string | null>(null);

  const effectiveEndMode: RRuleEndMode =
    bufferedUntil !== null ? "until" : visual.endMode;
  const effectiveUntilValue =
    bufferedUntil !== null ? bufferedUntil : visual.untilDate;
  const untilDraftError =
    bufferedUntil !== null ? t(pm.rruleUntilDateInvalid) : null;

  const validationError =
    untilDraftError ??
    (isUntouchedExisting ? null : validateRRuleClient(expression, t));
  const preview = untilDraftError
    ? null
    : describeRRuleExpression(expression, t);
  const effectiveRawOpen = rawOpen || !losslesslyVisualizable;

  function clearBufferedUntil() {
    if (bufferedUntil !== null) {
      setBufferedUntil(null);
      onDraftErrorChange?.(null);
    }
  }

  function applyVisualPatch(patch: Partial<RRuleVisualState>) {
    if (disabled) return;
    const nextState: RRuleVisualState = { ...visual, ...patch };
    onChange(buildRRuleFromVisual(nextState));
  }

  function applyPreset(preset: RRulePresetId) {
    if (disabled) return;
    clearBufferedUntil();
    if (preset === "custom") {
      if (!losslesslyVisualizable) {
        setRawOpen(true);
      } else if (!expression.trim()) {
        onChange(buildRRuleFromVisual(visual));
      }
      return;
    }
    onChange(RRULE_PRESET_EXPRESSIONS[preset]);
  }

  function toggleWeekday(code: RRuleWeekdayCode) {
    if (disabled) return;
    const exists = visual.weekdays.includes(code);
    const nextDays = exists
      ? visual.weekdays.filter((day) => day !== code)
      : [...visual.weekdays, code];
    if (nextDays.length === 0) return;
    applyVisualPatch({ weekdays: nextDays });
  }

  return (
    <div
      className="flex flex-col gap-3 rounded-lg border border-border bg-app-surface-soft/50 p-3"
      data-testid="routine-rrule-editor"
    >
      {/* Quick novice presets */}
      <div className="flex flex-col gap-1.5">
        <span className="text-xs font-medium text-foreground">
          {t(pm.rrulePresetsLabel)}
        </span>
        <div className="flex flex-wrap gap-1.5">
          {PRESET_ITEMS.map(([presetId, label]) => (
            <button
              aria-pressed={activePreset === presetId}
              className="select-pill"
              data-testid={`rrule-preset-${presetId}`}
              disabled={disabled}
              key={presetId}
              onClick={() => applyPreset(presetId)}
              type="button"
            >
              {t(label)}
            </button>
          ))}
        </div>
      </div>

      {/* Complex CLI rule preservation notice */}
      {!losslesslyVisualizable && expression.trim() ? (
        <div
          className="flex items-start gap-2 rounded-md border border-border bg-card px-2.5 py-2 text-xs text-muted-foreground"
          data-testid="rrule-complex-preserved-banner"
        >
          <Icon
            className="mt-0.5 shrink-0 text-(--app-info)"
            icon={InformationCircleIcon}
            size={14}
          />
          <span className="leading-4">{t(pm.rruleComplexPreservedHint)}</span>
        </div>
      ) : (
        <div className="flex flex-col gap-2.5">
          {/* Frequency & Interval */}
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <div className="flex flex-col gap-1 text-xs">
              <span className="font-medium text-foreground">
                {t(pm.rruleFrequencyLabel)}
              </span>
              <Select
                aria-label={t(pm.rruleFrequencyLabel)}
                className="h-8 w-full text-xs font-normal"
                disabled={disabled}
                onValueChange={(value) => {
                  const nextFreq = value as RRuleVisualFreq;
                  applyVisualPatch({
                    freq: nextFreq,
                    interval:
                      nextFreq === "YEARLY"
                        ? Math.min(visual.interval, 83)
                        : visual.interval,
                  });
                }}
                value={visual.freq}
              >
                {FREQ_ITEMS.map(([freq, label]) => (
                  <SelectItem key={freq} value={freq}>
                    {t(label)}
                  </SelectItem>
                ))}
              </Select>
            </div>

            <label className="flex flex-col gap-1 text-xs">
              <span className="font-medium text-foreground">
                {t(pm.rruleIntervalLabel)}
              </span>
              <div className="flex items-center gap-1.5">
                <input
                  aria-label={t(pm.rruleIntervalLabel)}
                  className={`${DIALOG_SMALL_FIELD_CLASS} h-8 w-20 tabular-nums`}
                  disabled={disabled}
                  max={visual.freq === "YEARLY" ? 83 : 1000}
                  min={1}
                  onChange={(event) => {
                    const parsedInt = Number.parseInt(event.target.value, 10);
                    if (Number.isFinite(parsedInt) && parsedInt >= 1) {
                      applyVisualPatch({ interval: parsedInt });
                    }
                  }}
                  type="number"
                  value={visual.interval}
                />
                <span className="text-xs text-muted-foreground">
                  {t(INTERVAL_UNIT_BY_FREQ[visual.freq], {
                    count: visual.interval,
                  })}
                </span>
              </div>
            </label>
          </div>

          {/* Weekly weekday pills */}
          {visual.freq === "WEEKLY" ? (
            <div className="flex flex-wrap gap-1.5" role="group">
              {RRULE_WEEKDAY_CODES.map((code) => (
                <button
                  aria-pressed={visual.weekdays.includes(code)}
                  className="select-pill w-11 justify-center px-0"
                  disabled={disabled}
                  key={code}
                  onClick={() => toggleWeekday(code)}
                  type="button"
                >
                  {weekdayName(WEEKDAY_BY_CODE[code], "short")}
                </button>
              ))}
            </div>
          ) : null}

          {/* Monthly / Yearly day or Nth weekday selector */}
          {visual.freq === "MONTHLY" || visual.freq === "YEARLY" ? (
            <div className="flex flex-col gap-2">
              <div className="flex flex-wrap gap-1.5">
                {(
                  [
                    ["day_of_month", pm.rruleMonthlyOnDay],
                    ["nth_weekday", pm.rruleMonthlyOnNthWeekday],
                  ] as const
                ).map(([mode, label]) => (
                  <button
                    aria-pressed={visual.monthlyMode === mode}
                    className="select-pill"
                    disabled={disabled}
                    key={mode}
                    onClick={() =>
                      applyVisualPatch({
                        monthlyMode: mode,
                      })
                    }
                    type="button"
                  >
                    {t(label)}
                  </button>
                ))}
              </div>

              {visual.monthlyMode === "day_of_month" ? (
                <div className="flex flex-wrap items-center gap-2 text-xs">
                  <span className="font-medium text-foreground">
                    {t(pm.rruleMonthDayLabel)}
                  </span>
                  <input
                    aria-label={t(pm.rruleMonthDayLabel)}
                    className={`${DIALOG_SMALL_FIELD_CLASS} h-8 w-20 tabular-nums`}
                    disabled={disabled || visual.monthDay === -1}
                    max={31}
                    min={1}
                    onChange={(event) => {
                      const day = Number.parseInt(event.target.value, 10);
                      if (Number.isFinite(day) && day >= 1 && day <= 31) {
                        applyVisualPatch({ monthDay: day });
                      }
                    }}
                    type="number"
                    value={visual.monthDay === -1 ? 31 : visual.monthDay}
                  />
                  <button
                    aria-pressed={visual.monthDay === -1}
                    className="select-pill"
                    disabled={disabled}
                    onClick={() =>
                      applyVisualPatch({
                        monthDay: visual.monthDay === -1 ? 1 : -1,
                      })
                    }
                    type="button"
                  >
                    {t(pm.rruleMonthLastDay)}
                  </button>
                </div>
              ) : (
                <div className="grid grid-cols-2 gap-2 text-xs">
                  <Select
                    aria-label={t(pm.rruleMonthlyOnNthWeekday)}
                    className="h-8 w-full text-xs font-normal"
                    disabled={disabled}
                    onValueChange={(value) =>
                      applyVisualPatch({
                        nthOrdinal: Number.parseInt(
                          value,
                          10,
                        ) as RRuleNthOrdinal,
                      })
                    }
                    value={String(visual.nthOrdinal)}
                  >
                    {ORDINAL_ITEMS.map(([ord, label]) => (
                      <SelectItem key={ord} value={String(ord)}>
                        {t(label)}
                      </SelectItem>
                    ))}
                  </Select>
                  <Select
                    aria-label={t(pm.rruleMonthlyOnNthWeekday)}
                    className="h-8 w-full text-xs font-normal"
                    disabled={disabled}
                    onValueChange={(value) =>
                      applyVisualPatch({
                        nthWeekday: value as RRuleWeekdayCode,
                      })
                    }
                    value={visual.nthWeekday}
                  >
                    {RRULE_WEEKDAY_CODES.map((code) => (
                      <SelectItem key={code} value={code}>
                        {weekdayName(WEEKDAY_BY_CODE[code], "long")}
                      </SelectItem>
                    ))}
                  </Select>
                </div>
              )}
            </div>
          ) : null}

          {/* Time or minute of hour (never fabricates BYHOUR/BYMINUTE when omitted) */}
          {!visual.hasExplicitTime ? (
            <div
              className="flex flex-wrap items-center gap-2 text-xs"
              data-testid="rrule-default-time-row"
            >
              <span className="text-muted-foreground">
                {t(pm.rruleTimeDefaultLabel)}
              </span>
              <button
                className="select-pill"
                data-testid="rrule-set-explicit-time"
                disabled={disabled}
                onClick={() => applyVisualPatch({ hasExplicitTime: true })}
                type="button"
              >
                {t(pm.rruleTimeSetAction)}
              </button>
            </div>
          ) : visual.freq === "HOURLY" ? (
            <label className="flex items-center gap-2 text-xs">
              <span className="font-medium text-foreground">
                {t(pm.rruleMinuteOfHourLabel)}
              </span>
              <input
                aria-label={t(pm.rruleMinuteOfHourLabel)}
                className={`${DIALOG_SMALL_FIELD_CLASS} h-8 w-20 tabular-nums`}
                disabled={disabled}
                max={59}
                min={0}
                onChange={(event) => {
                  const min = Number.parseInt(event.target.value, 10);
                  if (Number.isFinite(min) && min >= 0 && min <= 59) {
                    applyVisualPatch({
                      hasExplicitTime: true,
                      minuteOfHour: min,
                    });
                  }
                }}
                type="number"
                value={visual.minuteOfHour}
              />
            </label>
          ) : (
            <div className="w-32 [&>div]:mt-0">
              <RoutineTimeField
                onChange={(time) =>
                  applyVisualPatch({ hasExplicitTime: true, time })
                }
                value={visual.time}
              />
            </div>
          )}

          {/* End condition */}
          <div className="flex flex-col gap-1.5 text-xs">
            <span className="font-medium text-foreground">
              {t(pm.rruleEndsLabel)}
            </span>
            <div className="flex flex-wrap items-center gap-1.5">
              {(
                [
                  ["never", pm.rruleEndsNever],
                  ["count", pm.rruleEndsAfterCount],
                  ["until", pm.rruleEndsUntilDate],
                ] as const
              ).map(([endMode, label]) => (
                <button
                  aria-pressed={effectiveEndMode === endMode}
                  className="select-pill"
                  data-testid={`rrule-end-${endMode}`}
                  disabled={disabled}
                  key={endMode}
                  onClick={() => {
                    clearBufferedUntil();
                    if (endMode === "until") {
                      const defaultUntil =
                        visual.untilDate ||
                        new Date(Date.now() + 30 * 24 * 60 * 60 * 1000)
                          .toISOString()
                          .slice(0, 10);
                      applyVisualPatch({
                        endMode: "until",
                        untilDate: defaultUntil,
                        untilFormat:
                          visual.endMode === "until"
                            ? visual.untilFormat
                            : "date_only",
                      });
                      return;
                    }
                    applyVisualPatch({ endMode });
                  }}
                  type="button"
                >
                  {t(label)}
                </button>
              ))}
            </div>

            {effectiveEndMode === "count" ? (
              <label className="flex items-center gap-2 text-xs">
                <span className="text-muted-foreground">
                  {t(pm.rruleCountLabel)}
                </span>
                <input
                  aria-label={t(pm.rruleCountLabel)}
                  className={`${DIALOG_SMALL_FIELD_CLASS} h-8 w-24 tabular-nums`}
                  disabled={disabled}
                  max={100000}
                  min={1}
                  onChange={(event) => {
                    const count = Number.parseInt(event.target.value, 10);
                    if (Number.isFinite(count) && count >= 1) {
                      applyVisualPatch({ count });
                    }
                  }}
                  type="number"
                  value={visual.count}
                />
              </label>
            ) : effectiveEndMode === "until" ? (
              <label className="flex items-center gap-2 text-xs">
                <span className="text-muted-foreground">
                  {t(pm.rruleUntilDateLabel)}
                </span>
                <input
                  aria-invalid={untilDraftError ? true : undefined}
                  aria-label={t(pm.rruleUntilDateLabel)}
                  className={cn(
                    "ui-field-control h-8 w-44 text-xs text-foreground",
                    untilDraftError && "border-destructive",
                  )}
                  data-testid="rrule-until-input"
                  disabled={disabled}
                  onChange={(event) => {
                    const raw = event.target.value;
                    if (isValidIsoCalendarDate(raw)) {
                      setBufferedUntil(null);
                      onDraftErrorChange?.(null);
                      applyVisualPatch({ endMode: "until", untilDate: raw });
                    } else {
                      setBufferedUntil(raw);
                      onDraftErrorChange?.(t(pm.rruleUntilDateInvalid));
                    }
                  }}
                  type="date"
                  value={effectiveUntilValue}
                />
              </label>
            ) : null}
          </div>
        </div>
      )}

      {/* Live preview / error + minimum interval hint */}
      {validationError ? (
        <p
          className="text-xs text-destructive"
          data-testid="rrule-validation-error"
          role="alert"
        >
          {validationError}
        </p>
      ) : preview ? (
        <p
          className="text-xs font-medium text-foreground/85"
          data-testid="rrule-human-preview"
        >
          {t(pm.rrulePreviewLabel, { summary: preview })}
        </p>
      ) : null}
      <p className="text-[11px] leading-4 text-muted-foreground">
        {t(pm.rruleMinIntervalHint)}
      </p>

      {/* Collapsible expert raw RRULE section */}
      <div className="border-t border-border/70 pt-2">
        <button
          aria-expanded={effectiveRawOpen}
          className="inline-flex items-center gap-1 text-[11px] font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          data-testid="rrule-raw-toggle"
          onClick={() => setRawOpen((open) => !open)}
          type="button"
        >
          <Icon
            icon={effectiveRawOpen ? ArrowDown01Icon : ArrowRight01Icon}
            size={12}
          />
          <span>{t(pm.rruleRawToggle)}</span>
        </button>

        {effectiveRawOpen ? (
          <label className="mt-2 flex flex-col gap-1 text-xs">
            <span className="sr-only">{t(pm.rruleRawLabel)}</span>
            <input
              aria-invalid={validationError ? true : undefined}
              aria-label={t(pm.rruleRawLabel)}
              className={cn(
                DIALOG_FIELD_CLASS,
                "h-8 w-full font-mono text-[11px]",
                validationError && "border-destructive",
              )}
              data-testid="rrule-raw-input"
              disabled={disabled}
              maxLength={512}
              onChange={(event) => {
                clearBufferedUntil();
                onChange(event.target.value);
              }}
              placeholder={t(pm.rruleRawPlaceholder)}
              type="text"
              value={expression}
            />
          </label>
        ) : null}
      </div>
    </div>
  );
}
