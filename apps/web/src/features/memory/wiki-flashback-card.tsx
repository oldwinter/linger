import type { TeamHubMemoryEntry } from "@/features/teamhub/teamhub-types";
import { wikiMessages as m } from "@/features/wiki/wiki.messages";
import { formatLocale } from "@/i18n/language";
import { useTranslation } from "@/i18n/use-translation";
import { dayKey } from "@/lib/date-format";

import { formatReportDay, plain } from "../wiki/wiki-daily-card";
import { flashbackReport } from "./wiki-flashback";

/** The first two lines the report reads as prose: headings label sections, and
 * the card already shows the report's date. */
function previewLines(entry: TeamHubMemoryEntry): string[] {
  const lines = entry.content
    .replace(/^---\n[\s\S]*?\n---\n/u, "")
    .split("\n")
    .filter((line) => !/^\s*#/u.test(line))
    .map((line) => plain(line.replace(/^\s*(?:[-*+]|\d+\.)\s+/u, "")))
    .filter(Boolean)
    .slice(0, 2);
  if (lines.length) return lines;
  const summary = plain(entry.summary);
  return summary ? [summary] : [];
}

export function WikiFlashbackCard({
  reports,
  onOpen,
}: {
  reports: readonly TeamHubMemoryEntry[] | undefined;
  onOpen: (day: string) => void;
}) {
  const { language, t } = useTranslation();
  const locale = formatLocale(language);
  const flashback = flashbackReport(reports, dayKey(new Date()));
  if (!flashback) return null;
  const { day, entry, label } = flashback;
  const formattedDay = formatReportDay(day, locale);
  const visibleLabel =
    label === "One month ago" ? t(m.oneMonthAgo) : t(m.oneYearAgo);
  const ariaLabel =
    label === "One month ago"
      ? t(m.openDailyFromOneMonthAgo, { day: formattedDay })
      : t(m.openDailyFromOneYearAgo, { day: formattedDay });
  return (
    <div className="mb-5 flex shrink-0">
      <button
        aria-label={ariaLabel}
        className="flex max-w-full flex-col items-start gap-1 rounded-lg border border-app-border bg-app-surface px-3 py-2 text-left transition-colors hover:border-app-border-strong hover:bg-app-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus"
        onClick={() => onOpen(day)}
        type="button"
      >
        <span className="text-xs text-app-muted tabular-nums">
          {visibleLabel} · <time dateTime={day}>{formattedDay}</time>
        </span>
        {previewLines(entry).map((line) => (
          <span
            key={line}
            className="line-clamp-1 max-w-full text-sm text-foreground"
          >
            {line}
          </span>
        ))}
      </button>
    </div>
  );
}
