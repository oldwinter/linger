import { useMemo, useState, type CSSProperties } from "react";

import { useTheme } from "@/app/theme";
import { formatCompactTokens } from "@/components/ui/telemetry-viz";
import type { TeamHubTenantUsageHeatmapDay } from "@/features/teamhub/teamhub-types";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { usageInsightsMessages as m } from "./usage-insights.messages";

export interface ActivityHeatmapCardProps {
  readonly days: readonly TeamHubTenantUsageHeatmapDay[];
}

interface HeatmapWeekColumn {
  readonly key: string;
  readonly monthIndex: number | null;
  readonly cells: ReadonlyArray<TeamHubTenantUsageHeatmapDay | null>;
}

// Calibrated Porcelain Light & OLED Dark swatch fills selected via useTheme()
// using standard cross-browser CSS colors (no light-dark() compatibility gaps
// on Safari < 17.5 / Chromium < 123, and zero extra global Tailwind utilities).
const LIGHT_LEVEL_SWATCH_STYLE: Record<0 | 1 | 2 | 3 | 4, CSSProperties> = {
  0: {
    backgroundColor: "hsl(var(--town-muted) / 0.85)",
    borderColor: "hsl(var(--town-border) / 0.6)",
  },
  1: {
    backgroundColor: "rgba(0, 187, 127, 0.22)",
    borderColor: "rgba(0, 187, 127, 0.25)",
  },
  2: {
    backgroundColor: "rgba(0, 187, 127, 0.45)",
    borderColor: "rgba(0, 187, 127, 0.4)",
  },
  3: {
    backgroundColor: "rgba(0, 151, 103, 0.72)",
    borderColor: "rgba(0, 151, 103, 0.6)",
  },
  4: {
    backgroundColor: "#007956",
    borderColor: "rgba(0, 121, 86, 0.8)",
  },
};

const DARK_LEVEL_SWATCH_STYLE: Record<0 | 1 | 2 | 3 | 4, CSSProperties> = {
  0: {
    backgroundColor: "hsl(var(--town-muted) / 0.55)",
    borderColor: "hsl(var(--town-border) / 0.5)",
  },
  1: {
    backgroundColor: "rgba(0, 210, 148, 0.22)",
    borderColor: "rgba(0, 210, 148, 0.25)",
  },
  2: {
    backgroundColor: "rgba(0, 210, 148, 0.45)",
    borderColor: "rgba(0, 210, 148, 0.4)",
  },
  3: {
    backgroundColor: "rgba(0, 210, 148, 0.72)",
    borderColor: "rgba(0, 210, 148, 0.6)",
  },
  4: {
    backgroundColor: "#5ee9b5",
    borderColor: "rgba(164, 244, 207, 0.8)",
  },
};

function parseUtcDateParts(date: string): {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly weekday: number;
} | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(date);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const utc = new Date(Date.UTC(year, month - 1, day));
  if (
    utc.getUTCFullYear() !== year ||
    utc.getUTCMonth() !== month - 1 ||
    utc.getUTCDate() !== day
  ) {
    return null;
  }
  return { year, month: month - 1, day, weekday: utc.getUTCDay() };
}

function clampHeatmapLevel(level: number): 0 | 1 | 2 | 3 | 4 {
  if (!Number.isFinite(level) || level <= 0) return 0;
  if (level >= 4) return 4;
  return Math.round(level) as 1 | 2 | 3;
}

function formatUsdCompact(amount: number): string {
  if (!Number.isFinite(amount) || amount <= 0) return "$0.00";
  if (amount < 0.01) return "<$0.01";
  return `$${amount.toFixed(2)}`;
}

function buildHeatmapColumns(
  days: readonly TeamHubTenantUsageHeatmapDay[],
): HeatmapWeekColumn[] {
  if (days.length === 0) return [];
  const parsedFirst = parseUtcDateParts(days[0]!.date);
  const leadingPad = parsedFirst ? parsedFirst.weekday : 0;
  const padded: Array<TeamHubTenantUsageHeatmapDay | null> = [];
  for (let i = 0; i < leadingPad; i++) {
    padded.push(null);
  }
  for (const day of days) {
    padded.push(day);
  }
  while (padded.length % 7 !== 0) {
    padded.push(null);
  }

  const columns: HeatmapWeekColumn[] = [];
  let lastMonth = -1;
  for (let colStart = 0; colStart < padded.length; colStart += 7) {
    const slice = padded.slice(colStart, colStart + 7);
    let monthIndex: number | null = null;
    for (const cell of slice) {
      if (!cell) continue;
      const parts = parseUtcDateParts(cell.date);
      if (!parts) continue;
      if (parts.month !== lastMonth) {
        monthIndex = parts.month;
        lastMonth = parts.month;
      }
      break;
    }
    const firstNonNull = slice.find((item) => item !== null);
    columns.push({
      key: firstNonNull?.date ?? `week-${colStart}`,
      monthIndex,
      cells: slice,
    });
  }
  return columns;
}

/**
 * Responsive 53-week (7 rows Sun-Sat x 53 weeks) daily activity heatmap with
 * Porcelain Light & OLED Dark calibration and accessible hover/focus detail.
 */
export function ActivityHeatmapCard({ days }: ActivityHeatmapCardProps) {
  const t = useT();
  const { resolved: resolvedTheme } = useTheme();
  const levelSwatchStyle =
    resolvedTheme === "dark"
      ? DARK_LEVEL_SWATCH_STYLE
      : LIGHT_LEVEL_SWATCH_STYLE;
  const [selectedDate, setSelectedDate] = useState<string | null>(null);

  const selectedDay = useMemo(
    () =>
      selectedDate
        ? (days.find((day) => day.date === selectedDate) ?? null)
        : null,
    [days, selectedDate],
  );
  const columns = useMemo(() => buildHeatmapColumns(days), [days]);
  const summaryStats = useMemo(() => {
    let activeDays = 0;
    let totalTokens = 0;
    for (const day of days) {
      if (day.tokens > 0 || day.runs > 0) activeDays += 1;
      totalTokens += day.tokens;
    }
    return { activeDays, totalTokens };
  }, [days]);

  const weekdayLabels = [
    t(m.heatmapDaySun),
    t(m.heatmapDayMon),
    t(m.heatmapDayTue),
    t(m.heatmapDayWed),
    t(m.heatmapDayThu),
    t(m.heatmapDayFri),
    t(m.heatmapDaySat),
  ] as const;

  const monthLabels = [
    t(m.heatmapMonthJan),
    t(m.heatmapMonthFeb),
    t(m.heatmapMonthMar),
    t(m.heatmapMonthApr),
    t(m.heatmapMonthMay),
    t(m.heatmapMonthJun),
    t(m.heatmapMonthJul),
    t(m.heatmapMonthAug),
    t(m.heatmapMonthSep),
    t(m.heatmapMonthOct),
    t(m.heatmapMonthNov),
    t(m.heatmapMonthDec),
  ] as const;

  const describeDay = (day: TeamHubTenantUsageHeatmapDay): string => {
    if (day.tokens === 0 && day.runs === 0) {
      return t(m.heatmapCellNoActivity, { date: day.date });
    }
    if (day.estimated_cost_usd > 0) {
      return t(m.heatmapCellSummary, {
        cost: formatUsdCompact(day.estimated_cost_usd),
        date: day.date,
        runs: day.runs,
        tokens: formatCompactTokens(day.tokens),
      });
    }
    return t(m.heatmapCellSummaryNoCost, {
      date: day.date,
      runs: day.runs,
      tokens: formatCompactTokens(day.tokens),
    });
  };

  if (days.length === 0) return null;

  return (
    <section
      className="min-w-0 rounded-xl border border-border bg-card p-4"
      data-testid="usage-activity-heatmap"
    >
      <div className="mb-3 flex flex-wrap items-baseline justify-between gap-2">
        <div className="min-w-0">
          <h2 className="text-sm font-semibold text-foreground">
            {t(m.heatmapTitle)}
          </h2>
          <p className="mt-0.5 text-xs text-muted-foreground">
            {t(m.heatmapSubtitle)}
          </p>
        </div>
        <span
          className="shrink-0 text-xs text-muted-foreground tabular-nums"
          data-testid="usage-heatmap-summary"
        >
          {t(m.heatmapActiveDaysSummary, {
            activeDays: summaryStats.activeDays,
            tokens: formatCompactTokens(summaryStats.totalTokens),
          })}
        </span>
      </div>

      <div className="w-full min-w-0 overflow-x-auto pb-1.5 [scrollbar-width:thin]">
        <div
          aria-label={t(m.heatmapAria)}
          className="inline-flex min-w-max flex-col gap-1.5"
          role="region"
        >
          {/* Month axis (logical inline-start padding for LTR/RTL symmetry) */}
          <div
            className="flex items-center text-[10px] leading-none text-muted-foreground"
            data-testid="usage-heatmap-month-axis"
            style={{ paddingInlineStart: "1.75rem" }}
          >
            {columns.map((column) => (
              <span
                className="shrink-0 overflow-visible whitespace-nowrap"
                key={`month-${column.key}`}
                style={{ width: 13 }}
              >
                {column.monthIndex !== null
                  ? (monthLabels[column.monthIndex] ?? "")
                  : ""}
              </span>
            ))}
          </div>

          {/* 7-row weekday grid */}
          <div className="flex items-start gap-1.5">
            <div
              aria-hidden="true"
              className="flex w-5 shrink-0 flex-col gap-[3px] text-right text-[9.5px] leading-none text-muted-foreground"
            >
              {weekdayLabels.map((label, idx) => (
                <span key={idx} style={{ height: 10 }}>
                  {idx === 1 || idx === 3 || idx === 5 ? label : ""}
                </span>
              ))}
            </div>

            <div className="flex gap-[3px]" data-testid="usage-heatmap-grid">
              {columns.map((column) => (
                <div className="flex flex-col gap-[3px]" key={column.key}>
                  {column.cells.map((cell, rowIdx) => {
                    if (!cell) {
                      return (
                        <span
                          aria-hidden="true"
                          className="size-[10px]"
                          key={`pad-${column.key}-${rowIdx}`}
                        />
                      );
                    }
                    const level = clampHeatmapLevel(cell.level);
                    const cellText = describeDay(cell);
                    const isSelected = selectedDate === cell.date;
                    return (
                      <button
                        aria-label={cellText}
                        className={cn(
                          "size-[10px] cursor-pointer rounded-[2px] border transition-colors duration-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus motion-reduce:transition-none",
                          isSelected && "ring-1 ring-foreground",
                        )}
                        data-date={cell.date}
                        data-level={level}
                        data-testid="usage-heatmap-cell"
                        key={cell.date}
                        onClick={() => setSelectedDate(cell.date)}
                        onFocus={() => setSelectedDate(cell.date)}
                        onMouseEnter={() => setSelectedDate(cell.date)}
                        style={levelSwatchStyle[level]}
                        title={cellText}
                        type="button"
                      />
                    );
                  })}
                </div>
              ))}
            </div>
          </div>
        </div>
      </div>

      {/* Interactive live detail & legend footer */}
      <div className="mt-2 flex flex-wrap items-center justify-between gap-2 border-t border-border/60 pt-2 text-[11px] text-muted-foreground tabular-nums">
        <span
          className="min-w-0 truncate text-foreground/90"
          data-testid="usage-heatmap-tooltip"
          role="status"
        >
          {selectedDay ? describeDay(selectedDay) : t(m.heatmapEmptyHint)}
        </span>
        <div
          aria-hidden="true"
          className="flex shrink-0 items-center gap-1 text-[10px]"
        >
          <span>{t(m.heatmapLegendLess)}</span>
          {([0, 1, 2, 3, 4] as const).map((level) => (
            <span
              className="size-[10px] rounded-[2px] border"
              key={level}
              style={levelSwatchStyle[level]}
            />
          ))}
          <span>{t(m.heatmapLegendMore)}</span>
        </div>
      </div>
    </section>
  );
}
