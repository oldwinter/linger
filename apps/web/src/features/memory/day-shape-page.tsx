import "./memory.css";
import { SidebarLeftIcon } from "@hugeicons/core-free-icons";
import { useEffect, useMemo, useRef } from "react";
import {
  Link,
  useLocation,
  useNavigate,
  useParams,
  useSearchParams,
} from "react-router";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { SubpageHeader } from "@/components/ui/subpage-header";
import { librarySubpagesMessages } from "@/features/library/library-subpages.messages";
import {
  WORKSPACE_TREE_ID,
  useWorkspaceTree,
} from "@/features/library/workspace-tree";
import { requireRoomRouteParam } from "@/features/rooms/room-route-params";
import { commonMessages } from "@/i18n/common.messages";
import { formatLocale } from "@/i18n/language";
import { useTranslation } from "@/i18n/use-translation";

import { dayReviewPath } from "./day-review";
import {
  dayShape,
  dayShapePath,
  isCalendarDay,
  openStretchPhrase,
  shiftDay,
} from "./day-shape";
import { useLocalCalendarDay } from "./local-calendar-day";
import { useMeetings } from "./memory-queries";
import { memorySubpagesMessages as m } from "./memory-subpages.messages";
import { MemoryTimelineTabs } from "./memory-timeline-tabs";
import { meetingPath } from "./meeting-routes";
import {
  formatMeetingDay,
  formatMeetingWhen,
  meetingsByDate,
} from "./meetings-calendar";

/** One calendar day drawn as open time and the meetings that break it. */
export function DayShapePage() {
  const { language, t } = useTranslation();
  const locale = formatLocale(language);
  const location = useLocation();
  const workspaceTree = useWorkspaceTree();
  const tenantId = requireRoomRouteParam(useParams().tenantId, "Tenant");
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const today = useLocalCalendarDay();
  const requested = searchParams.get("date") ?? "";
  const explicit = isCalendarDay(requested) ? requested : null;
  const date = explicit ?? today;
  // A page opened on the live day keeps following it. A day chosen in the
  // past stays put when midnight passes.
  const tracking = useRef<boolean | undefined>(undefined);
  const previousToday = useRef(today);
  useEffect(() => {
    if (tracking.current === undefined) {
      tracking.current = explicit === null || explicit === today;
    }
    const before = previousToday.current;
    previousToday.current = today;
    if (!tracking.current || before === today) return;
    const showing = explicit ?? before;
    if (showing !== before) {
      tracking.current = false;
      return;
    }
    void navigate(dayShapePath(tenantId, today), { replace: true });
  }, [explicit, navigate, tenantId, today]);
  const meetings = useMeetings(tenantId);
  const dayMeetings = useMemo(
    () => meetingsByDate(meetings.data ?? []).get(date) ?? [],
    [date, meetings.data],
  );
  const placed = useMemo(
    () =>
      dayShape(
        dayMeetings.map((item) => ({ id: item.id, time: item.time })),
        t,
      ),
    [dayMeetings, t],
  );
  const next = shiftDay(date, 1);
  const dayLabel = formatMeetingDay(date, locale);
  const title = t(m.dayShapeTitle, { day: dayLabel });
  const isLibraryRoute = location.pathname.includes("/library/");
  const encodedTenantId = encodeURIComponent(tenantId);
  const backTo = isLibraryRoute
    ? `/t/${encodedTenantId}/library`
    : `/t/${encodedTenantId}/library?tab=meetings&meetings=${date === today ? "today" : "7d"}`;
  const backLabel = isLibraryRoute ? t(m.backToLibrary) : t(m.backToMeetings);

  return (
    <main className="workspace-content-viewport workspace-scrollbar min-h-0 min-w-0 flex-1 overflow-y-auto bg-app-surface">
      <div className="mx-auto flex w-full max-w-2xl flex-col gap-6 px-6 py-6 sm:py-8">
        <div className="flex flex-col gap-3 border-b border-border/60 pb-5">
          <SubpageHeader
            actions={
              <Link
                className="inline-flex min-h-8 items-center rounded-md px-2 text-sm text-muted-foreground underline-offset-2 hover:text-foreground hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                to={dayReviewPath(tenantId, date)}
              >
                {t(m.thisDay)}
              </Link>
            }
            backLabel={backLabel}
            backTo={backTo}
            description={t(m.dayShapeSubtitle)}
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
            title={
              date === today
                ? t(m.dayShapeTitleToday, { day: dayLabel })
                : title
            }
          />
          <div className="pt-0.5">
            <MemoryTimelineTabs
              active="day-shape"
              day={date}
              tenantId={tenantId}
            />
          </div>
          <nav
            aria-label={t(m.daysNav)}
            className="flex items-center gap-4 text-sm"
          >
            <Link
              className="text-foreground underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              to={dayShapePath(tenantId, shiftDay(date, -1))}
            >
              {t(m.previousDay)}
            </Link>
            {next <= today ? (
              <Link
                className="text-foreground underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                to={dayShapePath(tenantId, next)}
              >
                {t(m.nextDay)}
              </Link>
            ) : (
              <span className="text-muted-foreground">{t(m.nextDay)}</span>
            )}
          </nav>
        </div>
        {meetings.isPending ? (
          <p className="text-sm text-muted-foreground" role="status">
            {t(m.loadingDay)}
          </p>
        ) : meetings.isError ? (
          <div className="flex flex-col items-start gap-3" role="alert">
            <p className="text-sm text-destructive">
              {t(m.meetingsLoadFailed)}
            </p>
            <Button
              onClick={() => void meetings.refetch()}
              size="compact"
              tone="secondary"
              type="button"
            >
              {t(commonMessages.retry)}
            </Button>
          </div>
        ) : (
          <>
            <p className="text-sm text-foreground" role="status">
              {placed.summary}
            </p>
            <ol
              aria-label={title}
              className="flex flex-col overflow-hidden rounded-2xl border border-border"
            >
              {placed.segments.map((segment) => {
                const meeting = dayMeetings.find(
                  (item) => item.id === segment.meetingId,
                );
                const height =
                  segment.kind === "meeting"
                    ? "4.5rem"
                    : `${Math.max(44, Math.round(segment.minutes * 0.45))}px`;
                return (
                  <li
                    className={`flex items-center justify-between gap-3 border-t border-border px-4 first:border-t-0 ${
                      segment.kind === "meeting" ? "bg-card" : "bg-muted/40"
                    }`}
                    key={`${segment.kind}-${segment.from}-${segment.meetingId ?? "open"}`}
                    style={{ minHeight: height }}
                  >
                    {segment.kind === "meeting" && meeting ? (
                      <Link
                        className="min-w-0 truncate text-sm font-medium text-foreground underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                        to={meetingPath(tenantId, meeting.id)}
                      >
                        {meeting.title ||
                          meeting.customTitle ||
                          t(m.meetingNamed, {
                            when: formatMeetingWhen(
                              date,
                              meeting.time,
                              t,
                              locale,
                            ),
                          })}
                      </Link>
                    ) : (
                      <span className="min-w-0 truncate text-sm text-muted-foreground">
                        {segment.kind === "open"
                          ? openStretchPhrase(segment.minutes, t)
                          : t(m.meetingFallback)}
                      </span>
                    )}
                    <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
                      {segment.kind === "meeting"
                        ? segment.from
                        : `${segment.from}–${segment.to}`}
                    </span>
                  </li>
                );
              })}
            </ol>
          </>
        )}
      </div>
    </main>
  );
}
