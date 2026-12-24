import "./memory.css";
import { SidebarLeftIcon } from "@hugeicons/core-free-icons";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Link, useLocation, useParams } from "react-router";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { SubpageHeader } from "@/components/ui/subpage-header";
import { librarySubpagesMessages } from "@/features/library/library-subpages.messages";
import {
  WORKSPACE_TREE_ID,
  useWorkspaceTree,
} from "@/features/library/workspace-tree";
import { requireRoomRouteParam } from "@/features/rooms/room-route-params";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { commonMessages } from "@/i18n/common.messages";
import { formatLocale } from "@/i18n/language";
import { useTranslation } from "@/i18n/use-translation";

import { meetingsTabPath } from "./meetings-panel";
import { useMeetings } from "./memory-queries";
import { memorySubpagesMessages as m } from "./memory-subpages.messages";
import { MemoryTimelineTabs } from "./memory-timeline-tabs";
import {
  chooseUpNext,
  describeUpNext,
  listUpcomingSchedule,
  meetingOpenPath,
} from "./up-next";

/** The next scheduled event or meeting as a clock that moves while you watch. */
export function UpNextPage() {
  const { client } = useTeamHubRuntime();
  const { language, t } = useTranslation();
  const locale = formatLocale(language);
  const location = useLocation();
  const workspaceTree = useWorkspaceTree();
  const tenantId = requireRoomRouteParam(useParams().tenantId, "Tenant");
  const meetings = useMeetings(tenantId);
  const briefingContext = useQuery({
    queryKey: [
      "teamhub",
      tenantId,
      "voice-companion",
      "briefing-context",
      "up-next",
    ],
    queryFn: ({ signal }) =>
      teamHubData(
        client.api.GET(
          "/v0/tenants/{tenantId}/voice-companion/briefing-context",
          {
            params: { path: { tenantId } },
            signal,
          },
        ),
      ),
    retry: false,
    refetchOnWindowFocus: false,
  });
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(new Date()), 1000);
    return () => window.clearInterval(timer);
  }, []);
  const scheduleEvents = Array.isArray(briefingContext.data?.calendar_events)
    ? briefingContext.data.calendar_events
    : [];
  const next = chooseUpNext(
    meetings.data ?? [],
    now,
    t,
    locale,
    scheduleEvents,
  );
  const picture = describeUpNext(next, now, t);
  const upcomingItems = listUpcomingSchedule(scheduleEvents, now, locale);
  const isLoading = meetings.isPending || briefingContext.isPending;
  const isError = meetings.isError && !briefingContext.data;

  const isLibraryRoute = location.pathname.includes("/library/");
  const backTo = isLibraryRoute
    ? `/t/${encodeURIComponent(tenantId)}/library`
    : meetingsTabPath(tenantId, "week");
  const backLabel = isLibraryRoute ? t(m.backToLibrary) : t(m.backToMeetings);

  return (
    <main className="workspace-content-viewport workspace-scrollbar min-h-0 min-w-0 flex-1 overflow-y-auto bg-app-surface">
      <div className="mx-auto flex w-full max-w-2xl flex-col gap-6 px-6 py-6 sm:py-8">
        <SubpageHeader
          backLabel={backLabel}
          backTo={backTo}
          className="border-b border-border/60 pb-5"
          description={t(m.upNextSubtitle)}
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
          title={t(m.upNextTitle)}
        />
        {isLibraryRoute ? (
          <MemoryTimelineTabs active="up-next" tenantId={tenantId} />
        ) : null}
        {isLoading ? (
          <p className="text-sm text-muted-foreground" role="status">
            {t(m.checkingClock)}
          </p>
        ) : isError ? (
          <div className="flex flex-col items-start gap-3" role="alert">
            <p className="text-sm text-destructive">{t(m.clockLoadFailed)}</p>
            <Button
              onClick={() => {
                void meetings.refetch();
                void briefingContext.refetch();
              }}
              size="compact"
              tone="secondary"
              type="button"
            >
              {t(commonMessages.retry)}
            </Button>
          </div>
        ) : (
          <div className="flex flex-col gap-4">
            <div className="flex flex-col gap-3 rounded-2xl border border-border bg-card p-5 shadow-xs">
              {picture.clock ? (
                <p
                  aria-hidden="true"
                  className="font-mono text-4xl tabular-nums text-foreground"
                >
                  {picture.clock}
                </p>
              ) : null}
              <p className="text-sm font-medium text-foreground">
                {picture.headline}
              </p>
              <p className="text-sm text-muted-foreground" role="status">
                {picture.detail}
              </p>
              {next?.location ? (
                <p className="text-xs text-muted-foreground">
                  {t(m.upcomingScheduleLocation, { location: next.location })}
                </p>
              ) : null}
              {next?.notes ? (
                <p className="text-xs text-muted-foreground">{next.notes}</p>
              ) : null}
              {next && next.kind !== "calendar" ? (
                <Link
                  className="w-fit text-sm font-medium text-foreground underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  to={meetingOpenPath(tenantId, next.id)}
                >
                  {t(m.openThisMeeting)}
                </Link>
              ) : null}
            </div>

            {upcomingItems.length > 0 ? (
              <section
                aria-label={t(m.upcomingScheduleHeading)}
                className="flex flex-col gap-2.5 rounded-2xl border border-border bg-card p-5 shadow-xs"
              >
                <h2 className="text-xs font-medium tracking-wide text-muted-foreground">
                  {t(m.upcomingScheduleHeading)}
                </h2>
                <ul className="divide-y divide-border/60">
                  {upcomingItems.map((item) => (
                    <li
                      className="flex flex-col gap-0.5 py-2.5 first:pt-0 last:pb-0"
                      key={item.id}
                    >
                      <div className="flex flex-wrap items-baseline justify-between gap-2">
                        <span className="text-sm font-medium text-foreground">
                          {item.title}
                        </span>
                        {item.startText ? (
                          <span className="text-xs tabular-nums text-muted-foreground">
                            {item.startText}
                          </span>
                        ) : null}
                      </div>
                      {item.location ? (
                        <p className="text-xs text-muted-foreground">
                          {t(m.upcomingScheduleLocation, {
                            location: item.location,
                          })}
                        </p>
                      ) : null}
                      {item.notes ? (
                        <p className="text-xs text-muted-foreground">
                          {item.notes}
                        </p>
                      ) : null}
                    </li>
                  ))}
                </ul>
              </section>
            ) : null}
          </div>
        )}
      </div>
    </main>
  );
}
