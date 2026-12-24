import "./memory.css";
import { SidebarLeftIcon } from "@hugeicons/core-free-icons";
import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import { Link, useLocation, useParams } from "react-router";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { SubpageHeader } from "@/components/ui/subpage-header";
import { dayKey } from "@/lib/date-format";
import { librarySubpagesMessages } from "@/features/library/library-subpages.messages";
import { libraryWeekPath } from "@/features/library/library-week";
import {
  WORKSPACE_TREE_ID,
  useWorkspaceTree,
} from "@/features/library/workspace-tree";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import { requireRoomRouteParam } from "@/features/rooms/room-route-params";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { commonMessages } from "@/i18n/common.messages";
import { formatLocale } from "@/i18n/language";
import { useTranslation } from "@/i18n/use-translation";

import { dayReviewPath } from "./day-review";
import { useMeetings } from "./memory-queries";
import { memorySubpagesMessages as m } from "./memory-subpages.messages";
import { MemoryTimelineTabs } from "./memory-timeline-tabs";
import { formatMeetingDay, meetingsByDate } from "./meetings-calendar";
import { meetingsTabPath } from "./meetings-panel";
import { describeWeek, weekDays, type WeekMemoryDay } from "./week-memory";
import { reportDate, usePeriodReports } from "./wiki-period-reports";

/** One week of meetings, dailies, and notes, as a picture rather than a day. */
export function WeekMemoryPage() {
  const { client } = useTeamHubRuntime();
  const { language, t } = useTranslation();
  const locale = formatLocale(language);
  const location = useLocation();
  const workspaceTree = useWorkspaceTree();
  const tenantId = requireRoomRouteParam(useParams().tenantId, "Tenant");
  const today = dayKey(new Date());
  const days = weekDays(today);
  const daySet = useMemo(() => new Set(days), [days]);
  const meetings = useMeetings(tenantId);
  const dailies = usePeriodReports(tenantId, "daily");
  const notes = useQuery({
    queryFn: () =>
      teamHubData(
        client.api.GET("/v0/tenants/{tenantId}/me/pocket-notes", {
          params: { path: { tenantId }, query: { limit: 50 } },
        }),
      ),
    queryKey: ["teamhub", tenantId, "pocket-notes", "week"],
  });
  const picture = useMemo(() => {
    const byDate = meetingsByDate(meetings.data ?? []);
    const dailyDays = new Set(
      (dailies.data ?? [])
        .map(reportDate)
        .filter(
          (date): date is string => date !== undefined && daySet.has(date),
        ),
    );
    const noteDays = new Set(
      (notes.data?.items ?? [])
        .map((note) => note.date)
        .filter((date) => daySet.has(date)),
    );
    const memory: WeekMemoryDay[] = days.map((date) => ({
      daily: dailyDays.has(date),
      date,
      meetings: byDate.get(date)?.length ?? 0,
      note: noteDays.has(date),
    }));
    return describeWeek(memory, t, locale);
  }, [dailies.data, daySet, days, locale, meetings.data, notes.data, t]);

  const anyPending = meetings.isPending || dailies.isPending || notes.isPending;
  const allError = meetings.isError && dailies.isError && notes.isError;
  const failedSections = [
    ...(meetings.isError
      ? [
          {
            id: "meetings",
            message: m.meetingsLoadFailed,
            retry: () => void meetings.refetch(),
          },
        ]
      : []),
    ...(dailies.isError
      ? [
          {
            id: "dailies",
            message: m.reportLoadFailed,
            retry: () => void dailies.refetch(),
          },
        ]
      : []),
    ...(notes.isError
      ? [
          {
            id: "notes",
            message: m.pocketLoadFailed,
            retry: () => void notes.refetch(),
          },
        ]
      : []),
  ];

  const isLibraryRoute = location.pathname.includes("/library/");
  const backTo = isLibraryRoute
    ? `/t/${encodeURIComponent(tenantId)}/library`
    : meetingsTabPath(tenantId, "week");
  const backLabel = isLibraryRoute ? t(m.backToLibrary) : t(m.backToMeetings);

  return (
    <main className="workspace-content-viewport workspace-scrollbar min-h-0 min-w-0 flex-1 overflow-y-auto bg-app-surface">
      <div className="mx-auto flex w-full max-w-2xl flex-col gap-6 px-6 py-6 sm:py-8">
        <div className="flex flex-col gap-3 border-b border-border/60 pb-5">
          <SubpageHeader
            actions={
              <Link
                className="inline-flex min-h-8 items-center rounded-md px-2 text-sm text-muted-foreground underline-offset-2 hover:text-foreground hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                to={libraryWeekPath(tenantId)}
              >
                {t(m.whatChangedThisWeek)}
              </Link>
            }
            backLabel={backLabel}
            backTo={backTo}
            description={t(m.weekMemorySubtitle, {
              from: formatMeetingDay(days[0]!, locale),
              to: formatMeetingDay(days[6]!, locale),
            })}
            leading={
              workspaceTree.hasList ? (
                <Button
                  aria-controls={WORKSPACE_TREE_ID}
                  aria-expanded={workspaceTree.open}
                  aria-label={t(librarySubpagesMessages.openLibraryPages)}
                  className="sm:hidden"
                  onClick={() => workspaceTree.setOpen(true)}
                  size="icon"
                  title={t(librarySubpagesMessages.libraryPagesTitle)}
                  tone="ghost"
                >
                  <Icon icon={SidebarLeftIcon} size={16} />
                </Button>
              ) : undefined
            }
            title={t(m.weekMemoryTitle)}
          />
          <div className="pt-0.5">
            <MemoryTimelineTabs active="week" tenantId={tenantId} />
          </div>
        </div>
        {anyPending ? (
          <p className="text-sm text-muted-foreground" role="status">
            {t(m.loadingWeek)}
          </p>
        ) : allError ? (
          <div className="flex flex-col items-start gap-3" role="alert">
            <p className="text-sm text-destructive">{t(m.weekLoadFailed)}</p>
            <Button
              onClick={() => {
                void meetings.refetch();
                void dailies.refetch();
                void notes.refetch();
              }}
              size="compact"
              tone="secondary"
              type="button"
            >
              {t(commonMessages.retry)}
            </Button>
          </div>
        ) : (
          <>
            {failedSections.length > 0 ? (
              <div className="flex flex-col gap-2">
                {failedSections.map((section) => (
                  <div
                    className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-(--app-status-danger-border) bg-(--app-status-danger-surface) px-3.5 py-2.5 text-sm text-(--app-status-danger-text)"
                    key={section.id}
                    role="alert"
                  >
                    <span>{t(section.message)}</span>
                    <Button
                      onClick={section.retry}
                      size="compact"
                      tone="secondary"
                      type="button"
                    >
                      {t(commonMessages.retry)}
                    </Button>
                  </div>
                ))}
              </div>
            ) : null}
            <p className="text-sm text-foreground" role="status">
              {picture.summary}
            </p>
            {picture.entries.length ? (
              <ul
                aria-label={t(m.daysWithMemory)}
                className="flex flex-col gap-2"
              >
                {picture.entries.map((entry) => (
                  <li key={entry.date}>
                    <Link
                      className="block rounded-2xl border border-border bg-card px-4 py-3 text-sm text-foreground shadow-xs transition-colors hover:border-border-hover hover:bg-muted/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      to={dayReviewPath(tenantId, entry.date)}
                    >
                      {entry.text}
                    </Link>
                  </li>
                ))}
              </ul>
            ) : null}
          </>
        )}
      </div>
    </main>
  );
}
