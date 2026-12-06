import { useId } from "react";

import {
  featuredMemory,
  localCalendarDay,
  memoryRecallLabel,
  reportsBesideRecall,
  type MemoryRecall,
} from "@/features/memory/on-this-day";
import type { TeamHubMemoryEntry } from "@/features/teamhub/teamhub-types";
import { formatLocale } from "@/i18n/language";
import { useTranslation } from "@/i18n/use-translation";

import { formatReportDay, parseDailyReport } from "./wiki-daily-card";
import { wikiMessages as m } from "./wiki.messages";

export function recallForToday(entries: readonly TeamHubMemoryEntry[]) {
  const recall = featuredMemory(entries, localCalendarDay());
  return {
    recall,
    recent: reportsBesideRecall(entries, recall, 2),
  };
}

/** The Wiki home's featured memory, opened like any other Daily card. */
export function OnThisDayRecall({
  onOpen,
  recall,
}: {
  onOpen: () => void;
  recall: MemoryRecall;
  tenantId?: string;
}) {
  const { language, t } = useTranslation();
  const locale = formatLocale(language);
  const summaryId = useId();
  const label = memoryRecallLabel(recall, t);
  const { summary } = parseDailyReport(recall.entry, t);
  return (
    <section aria-label={label} className="mt-3 flex flex-col gap-2">
      <p className="text-xs font-medium text-app-muted">{label}</p>
      <button
        aria-describedby={summaryId}
        aria-label={t(m.openDaily, { day: recall.day })}
        className="w-full cursor-pointer rounded-[var(--app-card-radius)] bg-muted/50 px-5 py-4 text-left transition-colors duration-150 hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        onClick={onOpen}
        type="button"
      >
        <time
          className="block text-xs font-medium text-muted-foreground tabular-nums"
          dateTime={recall.day}
        >
          {formatReportDay(recall.day, locale)}
        </time>
        <span
          className="mt-1.5 line-clamp-3 block min-w-0 text-[15px] leading-relaxed font-medium text-foreground"
          id={summaryId}
        >
          {summary}
        </span>
      </button>
    </section>
  );
}
