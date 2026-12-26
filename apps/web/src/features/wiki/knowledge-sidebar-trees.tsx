import { type InfiniteData, useInfiniteQuery } from "@tanstack/react-query";
import {
  ArrowDown01Icon,
  ArrowRight01Icon,
  Calendar03Icon,
  RefreshIcon,
} from "@hugeicons/core-free-icons";
import { Icon } from "@/components/ui/icon";
import { useEffect, useMemo, useRef } from "react";
import { Link, useLocation } from "react-router";

import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { subscribeRevealCurrent } from "@/features/rooms/primary-navigation/shell-navigation-bridge";
import { libraryMessages } from "@/features/library/library.messages";
import { useLibraryTreeState } from "@/features/library/use-library-tree-state";
import { personalWikiDocumentsQueryKey } from "@/features/teamhub/document-queries";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import {
  isLibraryCollectionCurrent,
  libraryCollectionPath,
  WORKSPACE_HEADING_ICON_SIZE,
  WORKSPACE_TREE_CHEVRON_SIZE,
  workspaceHeadingChevronClass,
  workspaceHeadingLinkClass,
  workspaceNavRowCurrentClass,
  workspaceNavRowIdleClass,
} from "@/features/library/workspace-sidebar-styles";
import { useLibrarySidebarClose } from "@/features/library/workspace-tree";
import type {
  TeamHubDocument,
  TeamHubDocumentPage,
} from "@/features/teamhub/teamhub-types";
import { translate } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";

import { meetingPath } from "@/features/memory/meeting-routes";
import { useMeetings } from "@/features/memory/memory-queries";
import { wikiMessages as m } from "./wiki.messages";
import {
  formatMeetingDay,
  formatMeetingWhen,
  meetingsByDate,
  type CalendarMeeting,
} from "@/features/memory/meetings-calendar";

/**
 * The read-only Meetings collection beside an opened Document or meeting. It
 * starts collapsed and unfolds once when the route opens one of its meetings.
 */
export function MeetingsSidebarTree({
  onFileOpen,
  tenantId,
}: {
  onFileOpen?: () => void;
  tenantId: string;
}) {
  const location = useLocation();
  // A collapsed collection never renders its tree, so it cannot learn from the
  // tree whether it holds the open meeting; the route says so on its own.
  const holdsRoutedMeeting =
    location.pathname.endsWith("/library/meetings") &&
    new URLSearchParams(location.search).has("entry");
  const [collapsed, setCollapsed] = useLibraryTreeState(
    tenantId,
    "meetings-collapsed",
    () => true,
  );
  // A meeting opened by link must be visible in the tree, so the reader can see
  // where it sits. Opening is one-way: collapsing it again stays collapsed.
  const openedForRoutedMeeting = useRef(false);
  useEffect(() => {
    if (!holdsRoutedMeeting) {
      openedForRoutedMeeting.current = false;
      return;
    }
    if (openedForRoutedMeeting.current) return;
    openedForRoutedMeeting.current = true;
    setCollapsed(false);
  }, [holdsRoutedMeeting, setCollapsed]);
  useEffect(() => {
    if (!holdsRoutedMeeting) return;
    return subscribeRevealCurrent("library", () => {
      setCollapsed(false);
    });
  }, [holdsRoutedMeeting, setCollapsed]);
  const t = useT();
  const closeMobileSidebar = useLibrarySidebarClose();
  const closeSidebar = onFileOpen ?? closeMobileSidebar;
  const isCurrent = isLibraryCollectionCurrent(
    location.pathname,
    location.search,
    tenantId,
    "meetings",
  );
  const toggleLabel = t(collapsed ? m.expandMeetings : m.collapseMeetings);
  const contentId = "library-meetings-collection";

  return (
    <section aria-label={t(m.meetingsTree)}>
      {/* The tree marks the open meeting; on Library root the link marks the Meetings tab. */}
      <div className="flex items-center gap-0.5">
        <button
          aria-controls={contentId}
          aria-expanded={!collapsed}
          aria-label={toggleLabel}
          className={workspaceHeadingChevronClass}
          onClick={() => setCollapsed((value) => !value)}
          title={toggleLabel}
          type="button"
        >
          <Icon
            icon={collapsed ? ArrowRight01Icon : ArrowDown01Icon}
            size={WORKSPACE_TREE_CHEVRON_SIZE}
          />
        </button>
        <Link
          aria-current={isCurrent ? "page" : undefined}
          className={`${workspaceHeadingLinkClass} ${
            isCurrent ? workspaceNavRowCurrentClass : workspaceNavRowIdleClass
          }`}
          onClick={closeSidebar}
          to={libraryCollectionPath(tenantId, "meetings")}
        >
          <Icon
            icon={Calendar03Icon}
            className={isCurrent ? "shrink-0" : "shrink-0 text-app-muted"}
            size={WORKSPACE_HEADING_ICON_SIZE}
          />
          <span className="min-w-0 flex-1 truncate">
            {t(libraryMessages.meetings)}
          </span>
        </Link>
      </div>
      <div hidden={collapsed} id={contentId}>
        {!collapsed ? (
          <div className="mt-2 ml-4">
            <MeetingFiles onFileOpen={onFileOpen} tenantId={tenantId} />
          </div>
        ) : null}
      </div>
    </section>
  );
}

export function useWikiDocuments(tenantId: string) {
  const { client } = useTeamHubRuntime();
  const documents = useInfiniteQuery<
    TeamHubDocumentPage,
    Error,
    InfiniteData<TeamHubDocumentPage>,
    ReturnType<typeof personalWikiDocumentsQueryKey>,
    string | undefined
  >({
    getNextPageParam: (lastPage, _pages, _pageParam, pageParams) => {
      const next = lastPage?.page?.has_more
        ? lastPage.page.next_cursor
        : undefined;
      return typeof next === "string" && next && !pageParams.includes(next)
        ? next
        : undefined;
    },
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam }) => {
      const page = await teamHubData(
        client.api.GET("/v0/tenants/{tenantId}/personal-wiki/documents", {
          params: {
            path: { tenantId },
            query: { ...(pageParam ? { cursor: pageParam } : {}), limit: 50 },
          },
        }),
      );
      const items = Array.isArray(page?.items)
        ? page.items.filter(
            (item): item is TeamHubDocument =>
              Boolean(item) && typeof item === "object",
          )
        : [];
      if (
        items.some(
          (item) =>
            item.tenant_id !== tenantId ||
            (item.owner?.tenant_id != null &&
              item.owner.tenant_id !== tenantId) ||
            (item.creator?.tenant_id != null &&
              item.creator.tenant_id !== tenantId),
        )
      ) {
        throw new Error(translate(m.documentsUnavailable));
      }
      const nextCursor =
        typeof page?.page?.next_cursor === "string" &&
        page.page.next_cursor.length > 0
          ? page.page.next_cursor
          : undefined;
      return {
        ...(page && typeof page === "object" ? page : {}),
        items,
        page: {
          has_more: Boolean(page?.page?.has_more),
          ...(nextCursor ? { next_cursor: nextCursor } : {}),
        },
      };
    },
    queryKey: personalWikiDocumentsQueryKey(tenantId),
    staleTime: 60_000,
  });
  const { data, fetchNextPage, hasNextPage, isError, isFetching } = documents;
  useEffect(() => {
    if (hasNextPage && !isFetching && !isError) {
      void fetchNextPage({ cancelRefetch: false });
    }
  }, [data, fetchNextPage, hasNextPage, isError, isFetching]);
  return documents;
}

/**
 * Every meeting grouped by day, newest day first, so switching to another
 * meeting stays in the sidebar. Day labels are small muted headings over the
 * regular meeting rows.
 */
function MeetingFiles({
  onFileOpen,
  tenantId,
}: {
  onFileOpen?: () => void;
  tenantId: string;
}) {
  const meetings = useMeetings(tenantId);
  const t = useT();
  const location = useLocation();
  const currentId = new URLSearchParams(location.search).get("entry");
  const days = useMemo(
    () =>
      [...meetingsByDate(meetings.data ?? [])]
        .sort(([left], [right]) => right.localeCompare(left))
        .map(([date, items]) => ({ date, items: [...items].reverse() })),
    [meetings.data],
  );

  if (meetings.isPending)
    return <TreeMessage busy>{t(m.loadingMeetings)}</TreeMessage>;
  if (meetings.error)
    return (
      <TreeError
        label={t(m.retryMeetings)}
        message={t(m.meetingsUnavailable)}
        onRetry={() => void meetings.refetch()}
      />
    );
  if (days.length === 0) return <TreeMessage>{t(m.noMeetings)}</TreeMessage>;

  return (
    <div className="space-y-1">
      {days.map((day) => (
        <section
          aria-label={t(m.meetingsOn, { date: day.date })}
          key={day.date}
        >
          <h3 className="flex h-[24px] items-center px-2 text-[12px] font-medium text-app-muted">
            {formatMeetingDay(day.date)}
          </h3>
          <ul className="space-y-0.5">
            {day.items.map((meeting) => (
              <li key={meeting.id}>
                <MeetingLink
                  current={meeting.id === currentId}
                  meeting={meeting}
                  onOpen={onFileOpen}
                  to={meetingPath(tenantId, meeting.id)}
                />
              </li>
            ))}
          </ul>
        </section>
      ))}
    </div>
  );
}

function MeetingLink({
  current,
  meeting,
  onOpen,
  to,
}: {
  current: boolean;
  meeting: CalendarMeeting;
  onOpen?: () => void;
  to: string;
}) {
  const ref = useRef<HTMLAnchorElement>(null);
  const t = useT();
  useEffect(() => {
    if (current) ref.current?.scrollIntoView?.({ block: "nearest" });
  }, [current]);
  const label =
    meeting.title ??
    t(m.meetingWhen, {
      when: formatMeetingWhen(meeting.date, meeting.time, t),
    });
  return (
    <Link
      aria-current={current ? "page" : undefined}
      aria-label={
        meeting.title ??
        t(m.meetingLabel, { date: meeting.date, time: meeting.time })
      }
      className={`flex h-9 w-full min-w-0 items-center gap-2 rounded-md pl-[26px] pr-2 text-left text-[14px] leading-[18px] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-app-focus ${current ? "bg-app-selected text-app-ink" : "text-app-muted hover:bg-app-hover"}`}
      onClick={onOpen}
      ref={ref}
      title={
        meeting.title
          ? `${meeting.title} · ${meeting.date} ${meeting.time}`
          : t(m.meetingTitle, { date: meeting.date, time: meeting.time })
      }
      to={to}
    >
      <span className="min-w-0 flex-1 truncate">{label}</span>
    </Link>
  );
}

function TreeError({
  label,
  message,
  onRetry,
}: {
  label: string;
  message: string;
  onRetry: () => void;
}) {
  return (
    <div aria-label={message} className="px-2 py-3" role="alert">
      <p className="text-xs text-app-danger">{message}</p>
      <Button
        className="mt-2"
        onClick={onRetry}
        size="compact"
        tone="secondary"
      >
        <Icon icon={RefreshIcon} size={14} />
        {label}
      </Button>
    </div>
  );
}

function TreeMessage({
  busy = false,
  children,
}: {
  busy?: boolean;
  children: string;
}) {
  return (
    <p
      aria-busy={busy || undefined}
      // Sits under the collection label like My pages' empty state: the
      // tree's 16px indent plus 14px lands on the same 30px column.
      className="flex items-center gap-2 py-3 pl-[14px] pr-2 text-xs text-app-muted"
    >
      {busy ? <Spinner size={14} /> : null}
      {children}
    </p>
  );
}
