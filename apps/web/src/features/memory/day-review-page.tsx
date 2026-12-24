import "./memory.css";
import {
  ArrowLeft01Icon,
  ArrowRight01Icon,
  ArrowRight02Icon,
  SidebarLeftIcon,
} from "@hugeicons/core-free-icons";
import {
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import {
  Link,
  useBlocker,
  useLocation,
  useParams,
  useSearchParams,
} from "react-router";

import { Button, buttonClassName } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { SubpageHeader } from "@/components/ui/subpage-header";
import { librarySubpagesMessages } from "@/features/library/library-subpages.messages";
import {
  WORKSPACE_TREE_ID,
  useWorkspaceTree,
} from "@/features/library/workspace-tree";
import {
  broadcastPocketNoteUpdated,
  subscribePocketNoteUpdates,
} from "@/features/rooms/pocket-notes/pocket-note-draft";
import {
  fetchTodayPocketNote,
  isPocketNoteConflictError,
  pocketNoteExpectedUpdatedAt,
  pocketNotesQueryKey,
  pocketNotesQueryOptions,
  storeTodayPocketNote,
} from "@/features/rooms/pocket-notes/pocket-note-queries";
import { teamHubIdentityQueryOptions } from "@/features/rooms/room-queries";
import { requireRoomRouteParam } from "@/features/rooms/room-route-params";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubPocketNotePage } from "@/features/teamhub/teamhub-types";
import { commonMessages } from "@/i18n/common.messages";
import { formatLocale } from "@/i18n/language";
import { useT, useTranslation } from "@/i18n/use-translation";

import {
  dayReviewPath,
  isCalendarDay,
  reviewDay,
  shiftDay,
} from "./day-review";
import { dayShapePath } from "./day-shape";
import { useMeetings } from "./memory-queries";
import { memorySubpagesMessages as m } from "./memory-subpages.messages";
import { MemoryTimelineTabs } from "./memory-timeline-tabs";
import { meetingPath } from "./meeting-routes";
import { formatMeetingWhen, meetingsByDate } from "./meetings-calendar";
import { meetingsTabPath } from "./meetings-panel";
import { reportDate, usePeriodReports } from "./wiki-period-reports";

/**
 * Pocket Notes are newest first. Stop once the page is older than the day,
 * so a past day does not read every later page after it has been passed.
 */
export async function loadPocketDay(
  client: TeamHubClient,
  tenantId: string,
  requested: string | undefined,
) {
  let cursor: string | undefined;
  const seen = new Set<string>();
  while (true) {
    const page: TeamHubPocketNotePage = await teamHubData(
      client.api.GET("/v0/tenants/{tenantId}/me/pocket-notes", {
        params: {
          path: { tenantId },
          query: { limit: 100, ...(cursor ? { cursor } : {}) },
        },
      }),
    );
    const pageItems = Array.isArray(page?.items)
      ? page.items.filter((item): item is NonNullable<typeof item> =>
          Boolean(item),
        )
      : [];
    const today = page?.today;
    const date = reviewDay(requested ?? null, today)!;
    const found = pageItems.find((item) => item.date === date);
    if (found) {
      return {
        date,
        text: found.text ?? "",
        today,
        updatedAt: pocketNoteExpectedUpdatedAt(found),
      };
    }
    const oldest = pageItems.at(-1)?.date;
    const passed = Boolean(oldest && oldest < date);
    const nextCursor = page?.page?.next_cursor;
    if (
      date === today ||
      passed ||
      !page?.page?.has_more ||
      !nextCursor ||
      seen.has(nextCursor)
    ) {
      return { date, text: "", today, updatedAt: "" as string | undefined };
    }
    seen.add(nextCursor);
    cursor = nextCursor;
  }
}

function heading(day: string, locale: string) {
  return new Intl.DateTimeFormat(locale, {
    day: "numeric",
    month: "long",
    timeZone: "UTC",
    weekday: "long",
    year: "numeric",
  }).format(new Date(`${day}T00:00:00Z`));
}

interface TodayPocketDraft {
  baseText: string;
  baseUpdatedAt?: string;
  date: string;
  text: string;
}

interface TodayPocketConflict {
  serverText: string;
  serverUpdatedAt: string;
}

/** One day across Pocket, meetings, and the Daily Another Me wrote. */
export function DayReviewPage() {
  const { language, t } = useTranslation();
  const locale = formatLocale(language);
  const location = useLocation();
  const workspaceTree = useWorkspaceTree();
  const tenantId = requireRoomRouteParam(useParams().tenantId, "Tenant");
  const [searchParams] = useSearchParams();
  const requested = searchParams.get("date");
  const validRequested = isCalendarDay(requested) ? requested : undefined;
  const { client } = useTeamHubRuntime();
  const notes = useInfiniteQuery(pocketNotesQueryOptions(client, tenantId));
  const pages = Array.isArray(notes.data?.pages) ? notes.data.pages : [];
  const loadedNotes = pages.flatMap((page) =>
    Array.isArray(page?.items)
      ? page.items.filter((item): item is NonNullable<typeof item> =>
          Boolean(item),
        )
      : [],
  );
  const today = pages[0]?.today;
  const day = reviewDay(requested, today);
  const loadedMatch = day
    ? loadedNotes.find((item) => item.date === day)
    : undefined;
  const oldestLoaded = loadedNotes.at(-1)?.date;
  const needsPastLookup = Boolean(
    validRequested &&
    today &&
    validRequested < today &&
    !loadedMatch &&
    notes.hasNextPage &&
    (!oldestLoaded || validRequested < oldestLoaded),
  );
  const pastPocket = useQuery({
    enabled: needsPastLookup,
    queryFn: () => loadPocketDay(client, tenantId, validRequested),
    queryKey: [
      "teamhub",
      tenantId,
      "day-review",
      "pocket",
      validRequested ?? "",
    ] as const,
  });
  const meetings = useMeetings(tenantId);
  const reports = usePeriodReports(tenantId, "daily");
  const meetingEntries = Array.isArray(meetings.data) ? meetings.data : [];
  const reportEntries = Array.isArray(reports.data) ? reports.data : [];
  const onDay = day ? (meetingsByDate(meetingEntries).get(day) ?? []) : [];
  const report = reportEntries.find(
    (entry) => Boolean(entry) && reportDate(entry) === day,
  );
  const library = `/t/${encodeURIComponent(tenantId)}/library`;
  const isLibraryRoute = location.pathname.includes("/library/");
  const backTo = isLibraryRoute ? library : meetingsTabPath(tenantId, "week");
  const backLabel = isLibraryRoute ? t(m.backToLibrary) : t(m.backToMeetings);
  const isToday = Boolean(day && today && day === today);
  const todayText = isToday ? (loadedMatch?.text ?? "") : "";
  const todayUpdatedAt = isToday
    ? pocketNoteExpectedUpdatedAt(loadedMatch)
    : undefined;
  const pastText = loadedMatch?.text ?? pastPocket.data?.text ?? "";
  const pocketPending =
    notes.isPending || (needsPastLookup && pastPocket.isPending);
  const pocketError = notes.isError || (needsPastLookup && pastPocket.isError);
  const [pocketDraft, setPocketDraft] = useState<TodayPocketDraft | null>(null);
  const activeDraft =
    isToday && pocketDraft && pocketDraft.date === today ? pocketDraft : null;
  const hasUnsavedPocketDraft = Boolean(
    activeDraft && activeDraft.text !== todayText,
  );

  useEffect(() => {
    if (!hasUnsavedPocketDraft) return;
    const handleBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", handleBeforeUnload);
    return () => window.removeEventListener("beforeunload", handleBeforeUnload);
  }, [hasUnsavedPocketDraft]);

  const blocker = useBlocker(({ currentLocation, nextLocation }) => {
    if (!hasUnsavedPocketDraft) return false;
    if (nextLocation.pathname === "/login") return false;
    return (
      currentLocation.pathname !== nextLocation.pathname ||
      currentLocation.search !== nextLocation.search
    );
  });

  return (
    <>
      {blocker.state === "blocked" ? (
        <ModalDialog
          description={t(m.discardUnsavedPocketDescription)}
          footer={
            <>
              <Button onClick={() => blocker.reset()} tone="secondary">
                {t(m.keepEditing)}
              </Button>
              <Button
                data-voice-risk="never"
                onClick={() => {
                  setPocketDraft(null);
                  blocker.proceed();
                }}
                tone="danger"
              >
                {t(m.discardChanges)}
              </Button>
            </>
          }
          onClose={() => blocker.reset()}
          size="sm"
          title={t(m.discardUnsavedPocketTitle)}
        >
          {null}
        </ModalDialog>
      ) : null}
      <main className="workspace-content-viewport workspace-scrollbar min-h-0 min-w-0 flex-1 overflow-y-auto bg-app-surface">
        <div className="mx-auto flex w-full max-w-2xl flex-col gap-6 px-6 py-6 sm:py-8">
          <div className="flex flex-col gap-3 border-b border-border/60 pb-5">
            <SubpageHeader
              actions={
                day ? (
                  <Link
                    className="inline-flex min-h-8 items-center rounded-md px-2 text-sm text-muted-foreground underline-offset-2 hover:text-foreground hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    to={dayShapePath(tenantId, day)}
                  >
                    {isToday ? t(m.shapeOfToday) : t(m.shapeOfThisDay)}
                  </Link>
                ) : undefined
              }
              backLabel={backLabel}
              backTo={backTo}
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
              title={day ? heading(day, locale) : t(m.thisDay)}
            />
            <div className="pt-0.5">
              <MemoryTimelineTabs active="day" day={day} tenantId={tenantId} />
            </div>
            {day && today ? (
              <DayStepper day={day} today={today} tenantId={tenantId} />
            ) : null}
          </div>
          <section
            aria-label={t(m.pocket)}
            className="flex flex-col gap-3.5 rounded-2xl bg-card p-5 shadow-outline"
          >
            <div className="flex items-center justify-between gap-3">
              <h2 className="text-sm font-semibold text-foreground">
                {t(m.pocket)}
              </h2>
              <span className="rounded-md bg-muted px-2 py-0.5 text-xs font-medium text-muted-foreground">
                {isToday ? t(m.pocketEditable) : t(m.pocketReadOnly)}
              </span>
            </div>
            {pocketPending ? (
              <p className="text-sm text-muted-foreground">
                {t(m.loadingPocket)}
              </p>
            ) : pocketError ? (
              <div className="flex flex-col items-start gap-3" role="alert">
                <p className="text-sm text-destructive">
                  {t(m.pocketLoadFailed)}
                </p>
                <Button
                  onClick={() => {
                    if (notes.isError) void notes.refetch();
                    if (needsPastLookup && pastPocket.isError) {
                      void pastPocket.refetch();
                    }
                  }}
                  size="compact"
                  tone="secondary"
                  type="button"
                >
                  {t(commonMessages.retry)}
                </Button>
              </div>
            ) : isToday && today ? (
              <TodayPocket
                draft={activeDraft}
                onDraftChange={setPocketDraft}
                storedText={todayText}
                storedUpdatedAt={todayUpdatedAt}
                tenantId={tenantId}
                today={today}
              />
            ) : pastText ? (
              <p className="whitespace-pre-wrap rounded-xl border border-border/60 bg-app-surface px-4 py-3 text-sm leading-6 text-foreground">
                {pastText}
              </p>
            ) : (
              <p className="text-sm text-muted-foreground">
                {t(m.nothingInPocket)}
              </p>
            )}
          </section>

          <section
            aria-label={t(m.meetings)}
            className="flex flex-col gap-3.5 rounded-2xl bg-card p-5 shadow-outline"
          >
            <div className="flex items-center justify-between gap-3">
              <h2 className="text-sm font-semibold text-foreground">
                {t(m.meetings)}
              </h2>
              {!meetings.isPending && !meetings.isError ? (
                <span className="rounded-md bg-muted px-2 py-0.5 text-xs font-medium tabular-nums text-muted-foreground">
                  {onDay.length}
                </span>
              ) : null}
            </div>
            {meetings.isPending ? (
              <p className="text-sm text-muted-foreground">
                {t(m.loadingMeetings)}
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
            ) : onDay.length === 0 ? (
              <p className="text-sm text-muted-foreground">{t(m.noMeetings)}</p>
            ) : (
              <ul className="flex flex-col gap-2">
                {onDay.map((meeting) => {
                  const title = meeting.title || meeting.customTitle;
                  const whenLabel = formatMeetingWhen(
                    meeting.date,
                    meeting.time,
                    t,
                    locale,
                  );
                  return (
                    <li
                      className="flex items-center justify-between gap-3 rounded-xl border border-border/70 bg-app-surface px-3.5 py-2.5 transition-colors hover:border-border-hover"
                      key={meeting.id}
                    >
                      <Link
                        className="min-w-0 truncate text-sm font-medium text-foreground underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                        to={meetingPath(tenantId, meeting.id)}
                      >
                        {title ?? t(m.meetingNamed, { when: whenLabel })}
                      </Link>
                      {title && meeting.time ? (
                        <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
                          {meeting.time.slice(0, 5)}
                        </span>
                      ) : null}
                    </li>
                  );
                })}
              </ul>
            )}
          </section>

          <section
            aria-label={t(m.dailyReport)}
            className="flex flex-col gap-3.5 rounded-2xl bg-card p-5 shadow-outline"
          >
            <div className="flex items-center justify-between gap-3">
              <h2 className="text-sm font-semibold text-foreground">
                {t(m.dailyReport)}
              </h2>
              {!reports.isPending && !reports.isError ? (
                <span className="rounded-md bg-muted px-2 py-0.5 text-xs font-medium text-muted-foreground">
                  {report ? t(m.reportReady) : t(m.reportPending)}
                </span>
              ) : null}
            </div>
            {reports.isPending ? (
              <p className="text-sm text-muted-foreground">
                {t(m.loadingReport)}
              </p>
            ) : reports.isError ? (
              <div className="flex flex-col items-start gap-3" role="alert">
                <p className="text-sm text-destructive">
                  {t(m.reportLoadFailed)}
                </p>
                <Button
                  onClick={() => void reports.refetch()}
                  size="compact"
                  tone="secondary"
                  type="button"
                >
                  {t(commonMessages.retry)}
                </Button>
              </div>
            ) : report ? (
              <div className="flex flex-col gap-3">
                <p className="rounded-xl border border-border/60 bg-app-surface px-4 py-3 text-sm leading-6 text-foreground">
                  {report.summary || t(m.reportWrittenFallback)}
                </p>
                <Link
                  className="inline-flex w-fit items-center gap-1.5 text-sm font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  to={`${library}/wiki/graph?day=${encodeURIComponent(day!)}`}
                >
                  <span>{t(m.openOnTimeline)}</span>
                  <Icon icon={ArrowRight02Icon} size={14} />
                </Link>
              </div>
            ) : (
              <p className="text-sm text-muted-foreground">
                {t(m.reportNotWritten)}
              </p>
            )}
          </section>
        </div>
      </main>
    </>
  );
}

function DayStepper({
  day,
  tenantId,
  today,
}: {
  day: string;
  tenantId: string;
  today: string;
}) {
  const t = useT();
  const previous = dayReviewPath(tenantId, shiftDay(day, -1));
  const atToday = day >= today;
  const stepperButtonClass = buttonClassName({
    className: "h-7 gap-1 px-2.5 text-xs",
    size: "compact",
    tone: "secondary",
  });
  return (
    <nav
      aria-label={t(m.daysNav)}
      className="flex flex-wrap items-center gap-1.5"
    >
      <Link className={stepperButtonClass} to={previous}>
        <Icon className="shrink-0" icon={ArrowLeft01Icon} size={13} />
        <span>{t(m.previousDay)}</span>
      </Link>
      {atToday ? (
        <span
          aria-disabled="true"
          className={buttonClassName({
            className: "h-7 cursor-not-allowed gap-1 px-2.5 text-xs opacity-45",
            size: "compact",
            tone: "secondary",
          })}
        >
          <span>{t(m.nextDay)}</span>
          <Icon className="shrink-0" icon={ArrowRight01Icon} size={13} />
        </span>
      ) : (
        <Link
          className={stepperButtonClass}
          to={dayReviewPath(tenantId, shiftDay(day, 1))}
        >
          <span>{t(m.nextDay)}</span>
          <Icon className="shrink-0" icon={ArrowRight01Icon} size={13} />
        </Link>
      )}
      {day === today ? (
        <span className="ml-1 inline-flex h-6 items-center rounded-md bg-muted px-2 text-xs font-medium text-secondary-foreground">
          {t(m.today)}
        </span>
      ) : null}
    </nav>
  );
}

function TodayPocket({
  draft,
  onDraftChange,
  storedText,
  storedUpdatedAt,
  tenantId,
  today,
}: {
  draft: TodayPocketDraft | null;
  onDraftChange: (next: TodayPocketDraft | null) => void;
  storedText: string;
  storedUpdatedAt?: string;
  tenantId: string;
  today: string;
}) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const identity = useQuery(teamHubIdentityQueryOptions(client));
  const accountId = identity.data?.account?.id;
  const [serverConflict, setServerConflict] =
    useState<TodayPocketConflict | null>(null);

  useEffect(() => {
    if (!accountId) return;
    return subscribePocketNoteUpdates(
      { accountId, date: today, tenantId },
      {
        onNote: (note) => {
          storeTodayPocketNote(queryClient, tenantId, note);
        },
        onRemoteChange: () => {
          void queryClient.invalidateQueries({
            queryKey: pocketNotesQueryKey(tenantId),
          });
        },
      },
    );
  }, [accountId, queryClient, tenantId, today]);

  const text = draft ? draft.text : storedText;
  const isDirty = draft !== null && draft.text !== storedText;
  const savingRef = useRef(false);
  const save = useMutation({
    mutationFn: (input: { expectedUpdatedAt?: string; text: string }) =>
      teamHubData(
        client.api.PUT("/v0/tenants/{tenantId}/me/pocket-notes/today", {
          body: {
            text: input.text,
            ...(input.expectedUpdatedAt !== undefined
              ? { expected_updated_at: input.expectedUpdatedAt }
              : {}),
          },
          params: { path: { tenantId } },
        }),
      ),
    onError: async (error) => {
      if (!isPocketNoteConflictError(error)) return;
      try {
        const latest = await fetchTodayPocketNote(
          client,
          queryClient,
          tenantId,
        );
        setServerConflict({
          serverText: latest.note?.text ?? "",
          serverUpdatedAt: pocketNoteExpectedUpdatedAt(latest.note) ?? "",
        });
      } catch {
        setServerConflict({
          serverText: storedText,
          serverUpdatedAt: storedUpdatedAt ?? "",
        });
      }
    },
    onSettled: () => {
      savingRef.current = false;
    },
    onSuccess: (note) => {
      setServerConflict(null);
      onDraftChange(null);
      storeTodayPocketNote(queryClient, tenantId, note);
      broadcastPocketNoteUpdated({ accountId, note, tenantId });
    },
  });

  const externalConflict: TodayPocketConflict | null =
    draft !== null &&
    !save.isPending &&
    draft.text !== storedText &&
    (storedText !== draft.baseText || storedUpdatedAt !== draft.baseUpdatedAt)
      ? {
          serverText: storedText,
          serverUpdatedAt: storedUpdatedAt ?? "",
        }
      : null;
  const conflict = serverConflict ?? externalConflict;

  function handleChange(value: string) {
    if (save.isSuccess || save.isError) save.reset();
    if (!serverConflict && value === storedText) {
      onDraftChange(null);
      return;
    }
    onDraftChange({
      baseText: draft?.baseText ?? storedText,
      baseUpdatedAt: draft?.baseUpdatedAt ?? storedUpdatedAt,
      date: today,
      text: value,
    });
  }

  function handleReloadLatest() {
    setServerConflict(null);
    onDraftChange(null);
    save.reset();
    void queryClient.invalidateQueries({
      queryKey: pocketNotesQueryKey(tenantId),
    });
  }

  function submitSave(input: { expectedUpdatedAt?: string; text: string }) {
    if (savingRef.current || save.isPending) return;
    savingRef.current = true;
    save.mutate(input);
  }

  function handleOverwrite() {
    if (!conflict) return;
    submitSave({
      expectedUpdatedAt: conflict.serverUpdatedAt,
      text,
    });
  }

  return (
    <form
      className="flex flex-col gap-3"
      onSubmit={(event) => {
        event.preventDefault();
        if (conflict) return;
        submitSave({
          expectedUpdatedAt: draft?.baseUpdatedAt ?? storedUpdatedAt,
          text,
        });
      }}
    >
      {conflict ? (
        <div
          aria-label={t(m.pocketConflictTitle)}
          className="flex flex-col gap-2.5 rounded-xl border border-(--app-status-danger-border) bg-(--app-status-danger-surface) p-3.5 text-xs"
          role="alert"
        >
          <div>
            <p className="font-semibold text-app-ink">
              {t(m.pocketConflictTitle)}
            </p>
            <p className="mt-0.5 text-app-muted">{t(m.pocketConflictBody)}</p>
          </div>
          <div className="rounded-lg border border-border bg-card px-3 py-2">
            <p className="text-[11px] font-medium text-muted-foreground">
              {t(m.pocketConflictServerVersion)}
            </p>
            <p className="mt-1 max-h-24 overflow-y-auto whitespace-pre-wrap break-words text-xs text-foreground">
              {conflict.serverText || t(m.pocketConflictEmptyServer)}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              disabled={save.isPending}
              onClick={handleReloadLatest}
              size="compact"
              tone="secondary"
              type="button"
            >
              {t(m.pocketConflictReload)}
            </Button>
            <Button
              data-voice-risk="never"
              loading={save.isPending}
              onClick={handleOverwrite}
              size="compact"
              tone="danger"
              type="button"
            >
              {t(m.pocketConflictOverwrite)}
            </Button>
          </div>
        </div>
      ) : null}
      <textarea
        aria-label={t(m.todayPocketLabel)}
        className="min-h-28 w-full resize-y rounded-xl border border-border bg-app-surface px-3 py-2 text-sm text-foreground placeholder:text-app-placeholder focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        onChange={(event) => handleChange(event.target.value)}
        placeholder={t(m.todayPocketPlaceholder)}
        value={text}
      />

      <div className="flex flex-wrap items-center gap-3">
        <Button
          disabled={save.isPending || !isDirty || Boolean(conflict)}
          tone="primary"
          type="submit"
        >
          {t(m.saveToPocket)}
        </Button>
        {save.isSuccess ? (
          <p className="text-sm text-muted-foreground" role="status">
            {t(m.pocketSaved)}
          </p>
        ) : null}
        {save.isError && !conflict ? (
          <p className="text-sm text-destructive" role="alert">
            {t(m.pocketNotSaved)}
          </p>
        ) : null}
      </div>
    </form>
  );
}
