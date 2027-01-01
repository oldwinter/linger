import "@/app/library-surface.css";
import "./meeting-page.css";

import { useQuery } from "@tanstack/react-query";
import {
  BookOpen01Icon,
  LeftToRightListBulletIcon,
  RefreshIcon,
  SidebarLeftIcon,
} from "@hugeicons/core-free-icons";
import { Icon } from "@/components/ui/icon";
import { Spinner } from "@/components/ui/spinner";
import {
  lazy,
  Suspense,
  useLayoutEffect,
  useRef,
  useState,
  type RefObject,
  type SyntheticEvent,
} from "react";
import {
  Link,
  useLocation,
  useNavigate,
  useParams,
  useSearchParams,
} from "react-router";
import { askAnotherMeAboutMeeting } from "./meeting-ask";
import {
  continuesRecording,
  nextRecordingSameDay,
} from "./meeting-day-recording";
import { meetingPath } from "./meeting-routes";
import {
  meetingSummaryStatus,
  meetingsQueryKey,
  useMeetings,
} from "./memory-queries";
import { meetingStartAt } from "./meeting-copied-line";
import { MeetingReader } from "./meeting-reader";
import { meetingsTabPath } from "./meetings-panel";
import {
  anotherMeQueryOptions,
  teamHubIdentityQueryOptions,
} from "@/features/rooms/room-queries";

import {
  extractRenderedDocumentHeadings,
  type DocumentHeading,
} from "@/components/document-headings";
import { DocumentTableOfContents } from "@/components/document-table-of-contents";
import { useDocumentAnchorLinks } from "@/components/document-anchor-links";
import { resolveMemoryDocumentLink } from "./memory-document-links";
import { Button, buttonClassName } from "@/components/ui/button";
import { documentPageMessages } from "@/features/rooms/documents/document-page.messages";
import {
  WORKSPACE_TREE_ID,
  useWorkspaceTree,
} from "@/features/library/workspace-tree";
import { requireRoomRouteParam } from "@/features/rooms/room-route-params";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";

import { meetingsMessages as m } from "./meetings.messages";

const LazyMeetingCallCountdownBanner = lazy(async () => {
  const { MeetingCallCountdownBanner } =
    await import("@/features/voice-settings/dictation-call-capture-lingerx/dictation-call-capture-section");
  return { default: MeetingCallCountdownBanner };
});

function hasNonEmptyId(value: string | null | undefined): boolean {
  return typeof value === "string" && value.trim().length > 0;
}

/** One read-only meeting, named by the `entry` query of `/library/meetings`. */
export function MeetingPage() {
  const { client } = useTeamHubRuntime();
  const t = useT();
  const tenantId = requireRoomRouteParam(useParams().tenantId, "Tenant");
  const navigate = useNavigate();
  const location = useLocation();
  const [searchParams, setSearchParams] = useSearchParams();
  const workspaceTree = useWorkspaceTree();
  const [tocOpen, setTocOpen] = useState(false);
  const contentRef = useRef<HTMLElement>(null);
  const selectedId = searchParams.get("entry");
  const meetings = useMeetings(tenantId);
  const identity = useQuery(teamHubIdentityQueryOptions(client));
  const anotherMe = useQuery(anotherMeQueryOptions(client, tenantId));
  const accountId = identity.data?.account.id;
  const anotherMeRoomId = anotherMe.data?.room_id;
  const listed = meetings.data?.find((entry) => entry.id === selectedId);
  const selected = useQuery({
    enabled: listed !== undefined,
    queryFn: () =>
      teamHubData(
        client.api.GET("/v0/tenants/{tenantId}/memory/{entryId}", {
          params: { path: { tenantId, entryId: listed?.id ?? "" } },
        }),
      ),
    queryKey: [...meetingsQueryKey(tenantId), listed?.id],
    // The personal SSE hint refreshes the open reader even after completion.
    // Poll only while Memory still expects to write the summary.
    refetchInterval: (query) => {
      const meeting = query.state.data?.meeting;
      return meeting && meetingSummaryStatus(meeting) === "pending"
        ? 15_000
        : false;
    },
  });
  const readable = listed && selected.data && !selected.error;
  const anchorLinks = useDocumentAnchorLinks(
    contentRef,
    readable ? `${tenantId}:${listed.id}` : undefined,
  );
  function openAnchor(event: SyntheticEvent) {
    anchorLinks.openAnchor(event);
  }

  return (
    <main className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-app-canvas">
      <header className="flex min-h-14 flex-wrap items-center justify-between gap-3 bg-app-canvas px-4 py-3 md:px-6">
        <div className="flex min-w-0 flex-wrap items-center gap-3">
          <Button
            aria-controls={WORKSPACE_TREE_ID}
            aria-expanded={workspaceTree.open}
            aria-label={t(documentPageMessages.openLibraryPages)}
            className="sm:hidden"
            onClick={() => workspaceTree.setOpen(true)}
            size="icon"
            title={t(documentPageMessages.libraryPages)}
            tone="ghost"
          >
            <Icon icon={SidebarLeftIcon} size={16} />
          </Button>
          <div className="flex items-center gap-2">
            <Icon icon={BookOpen01Icon} className="text-app-muted" size={16} />
            <h1 className="text-[15px] font-semibold text-app-ink">
              {t(m.pageTitle)}
            </h1>
          </div>
        </div>
        <div className="flex items-center gap-2">
          {readable ? (
            <Button
              aria-controls="meeting-table-of-contents"
              aria-expanded={tocOpen}
              aria-label={t(m.tableOfContents)}
              aria-pressed={tocOpen}
              onClick={() => setTocOpen((value) => !value)}
              size="icon"
              title={t(m.tableOfContents)}
              tone="ghost"
            >
              <Icon icon={LeftToRightListBulletIcon} size={16} />
            </Button>
          ) : null}
        </div>
      </header>

      <div className="relative flex min-h-0 flex-1">
        <section
          aria-label={t(m.content)}
          className="workspace-scrollbar min-h-0 min-w-0 flex-1 overflow-y-auto"
          data-meeting-scroll
          ref={contentRef}
          onClickCapture={openAnchor}
          onKeyDownCapture={(event) => {
            if (event.key === "Enter") openAnchor(event);
          }}
        >
          {anchorLinks.error ? (
            <p className="px-6 py-2 text-sm text-app-danger" role="alert">
              {anchorLinks.error}
            </p>
          ) : null}
          {meetings.isPending || (listed && selected.isPending) ? (
            <div
              aria-busy="true"
              className="flex min-h-[420px] items-center justify-center gap-2 text-sm text-app-muted"
              role="status"
            >
              <Spinner size={16} />
              {t(m.loadingMeeting)}
            </div>
          ) : meetings.isError ? (
            <div
              aria-label={
                meetings.error instanceof Error && meetings.error.message
                  ? meetings.error.message
                  : t(m.meetingsUnavailable)
              }
              className="mx-auto max-w-3xl px-6 py-10"
              role="alert"
            >
              <p className="text-sm text-app-danger">
                {meetings.error instanceof Error && meetings.error.message
                  ? meetings.error.message
                  : t(m.meetingsUnavailable)}
              </p>
              <Button
                className="mt-3"
                onClick={() => void meetings.refetch()}
                size="compact"
                tone="secondary"
              >
                <Icon icon={RefreshIcon} size={14} /> {t(commonMessages.retry)}
              </Button>
            </div>
          ) : listed && selected.error ? (
            <div
              aria-label={selected.error.message || t(m.unavailable)}
              className="mx-auto max-w-3xl px-6 py-10"
              role="alert"
            >
              <p className="text-sm text-app-danger">
                {selected.error.message || t(m.unavailable)}
              </p>
              <Button
                className="mt-3"
                onClick={() => void selected.refetch()}
                size="compact"
                tone="secondary"
              >
                <Icon icon={RefreshIcon} size={14} /> {t(m.retryMeeting)}
              </Button>
            </div>
          ) : listed && selected.data?.meeting ? (
            <>
              <Suspense fallback={null}>
                <LazyMeetingCallCountdownBanner
                  isUnrecordedNote={
                    !hasNonEmptyId(
                      selected.data.meeting.recording_document_id,
                    ) &&
                    !hasNonEmptyId(selected.data.meeting.transcript_document_id)
                  }
                  meetingId={selected.data.id}
                  tenantId={tenantId}
                />
              </Suspense>
              <MeetingReader
                continueRecording={continuesRecording(location.state)}
                entry={selected.data}
                file={searchParams.get("file")}
                key={selected.data.id}
                onRecordingEnded={() => {
                  if (!listed) return;
                  const next = nextRecordingSameDay(
                    meetings.data ?? [],
                    listed.id,
                  );
                  if (!next) return;
                  void navigate(`${meetingPath(tenantId, next)}&file=summary`, {
                    state: { continueRecording: true },
                  });
                }}
                startAt={meetingStartAt(searchParams.get("at"))}
                onAskAnotherMe={
                  accountId && anotherMeRoomId && selected.data
                    ? () => {
                        const entry = selected.data;
                        if (!entry) return;
                        const placed = askAnotherMeAboutMeeting({
                          accountId,
                          entry,
                          roomId: anotherMeRoomId,
                          tenantId,
                        });
                        void navigate(placed.to, { state: placed.state });
                      }
                    : undefined
                }
                onHidden={() =>
                  void navigate(meetingsTabPath(tenantId, "week"))
                }
                onSelectTab={(tab) =>
                  setSearchParams(
                    (current) => {
                      const next = new URLSearchParams(current);
                      next.set("file", tab);
                      return next;
                    },
                    { replace: true },
                  )
                }
                resolveLink={resolveMemoryDocumentLink}
                tenantId={tenantId}
              />
            </>
          ) : (
            <div className="mx-auto flex max-w-md flex-col items-start gap-3 px-6 py-12">
              <h2 className="text-base font-medium text-app-ink">
                {t(m.meetingNotFound)}
              </h2>
              <p className="text-sm text-app-muted">
                {t(m.meetingNotFoundDescription)}
              </p>
              <Link
                className={buttonClassName({
                  size: "compact",
                  tone: "secondary",
                })}
                to={meetingsTabPath(tenantId, "week")}
              >
                {t(m.backToMeetings)}
              </Link>
            </div>
          )}
        </section>
        {tocOpen && readable ? (
          <MeetingTableOfContents
            contentRef={contentRef}
            key={`${tenantId}:${listed.id}`}
            onClose={() => setTocOpen(false)}
          />
        ) : null}
      </div>
    </main>
  );
}

function MeetingTableOfContents({
  contentRef,
  onClose,
}: {
  contentRef: RefObject<HTMLElement | null>;
  onClose: () => void;
}) {
  const [headings, setHeadings] = useState<DocumentHeading[]>([]);
  useLayoutEffect(() => {
    const root = contentRef.current;
    if (!root) return;
    const update = () => {
      setHeadings(
        extractRenderedDocumentHeadings(
          root.querySelector<HTMLElement>(
            '[data-content-renderer="blocknote"]',
          ),
        ),
      );
    };
    update();
    const observer = new MutationObserver(update);
    observer.observe(root, {
      childList: true,
      characterData: true,
      subtree: true,
    });
    return () => observer.disconnect();
  }, [contentRef]);
  return (
    <DocumentTableOfContents
      contentRef={contentRef}
      headings={headings}
      id="meeting-table-of-contents"
      onClose={onClose}
    />
  );
}
