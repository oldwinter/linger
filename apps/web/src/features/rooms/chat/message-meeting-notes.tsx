import {
  ArrowRight01Icon,
  Doc02Icon,
  Loading03Icon,
  Mic01Icon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { Link } from "react-router";

import { Icon } from "@/components/ui/icon";
import {
  meetingSummaryStatus,
  useMeetings,
} from "@/features/memory/memory-queries";
import { meetingPath } from "@/features/memory/meeting-routes";
import { commonMessages } from "@/i18n/common.messages";
import { RichMessage, useT } from "@/i18n/use-translation";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { meetingCompanionMessages } from "@/features/voice-companion/meeting-companion.messages";
import type {
  TeamHubMemoryEntry,
  TeamHubVoiceCapture,
  TeamHubMessageMeetingNotesSegment,
} from "@/features/teamhub/teamhub-types";

import { CardBox, CardHeader } from "../cards/card-shell";
import { captureQuickNotesQueryKey } from "../room-queries";
import { chatMessages } from "./chat.messages";
import { uxCoreChatW8bMessages as ux } from "./ux-core-chat-w8b.messages";

export { captureQuickNotesQueryKey };
/** How often a pending card looks again; the Room event usually comes first. */
const pendingRefreshMs = 3_000;

type Recovery = TeamHubVoiceCapture["transcript_recovery_status"];

function recovering(status: Recovery) {
  return status === "pending" || status === "running";
}

/**
 * Past the job's four attempts of up to two minutes each, stepped retry
 * backoff, and time waiting for a place on the Runtime, notes still pending
 * will not come: the card stops looking and leaves them out.
 */
const pendingWindowMs = 12 * 60_000;

/**
 * A recording's quick notes can arrive before the files. Show a progress
 * line while they are written, the notes once they are, then a line that
 * says where the full meeting notes appear and links to them once written.
 */
export function MessageMeetingNotes({
  segment,
  tenantId,
}: {
  segment: TeamHubMessageMeetingNotesSegment;
  tenantId: string;
}) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const [shownAt] = useState(() => Date.now());
  const [creatingLivePage, setCreatingLivePage] = useState(false);
  const [livePageDocId, setLivePageDocId] = useState<string | null>(null);
  const [livePageError, setLivePageError] = useState<string | null>(null);
  const creatingLivePageRef = useRef(false);
  const mountedRef = useRef(true);
  const errorTimerRef = useRef<number | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (errorTimerRef.current !== null) {
        window.clearTimeout(errorTimerRef.current);
        errorTimerRef.current = null;
      }
    };
  }, []);
  const capture = useQuery({
    queryFn: () =>
      teamHubData(
        client.api.GET("/v0/voice-captures/{captureSessionId}", {
          params: { path: { captureSessionId: segment.capture_id } },
        }),
      ),
    queryKey: captureQuickNotesQueryKey(segment.capture_id),
    refetchInterval: (query) => {
      const { data, dataUpdatedAt } = query.state;
      if (
        data?.quick_notes?.state === "pending" &&
        dataUpdatedAt - shownAt < pendingWindowMs
      ) {
        return pendingRefreshMs;
      }
      // The recorder has closed. Refresh here if the Room event is missed.
      return recovering(data?.transcript_recovery_status) ? 15_000 : false;
    },
  });
  const notes = capture.data?.quick_notes;
  const recovery = capture.data?.transcript_recovery_status;
  const gaveUp =
    notes?.state === "pending" &&
    capture.dataUpdatedAt - shownAt >= pendingWindowMs;
  // Notes that could not be written show nothing: the recording and
  // transcript stand alone, with where the full notes will appear.
  if (notes?.state === "failed" || gaveUp || capture.isError) {
    return (
      <CardBox wide label={t(chatMessages.meetingNotes)}>
        <FullNotesStatus
          captureId={segment.capture_id}
          tenantId={tenantId}
          recovery={recovery}
        />
      </CardBox>
    );
  }
  const noteSections = Array.isArray(notes?.sections) ? notes.sections : null;

  async function handleCreateQuickNotesLivePage() {
    if (
      creatingLivePageRef.current ||
      creatingLivePage ||
      !notes ||
      notes.state !== "ready" ||
      !notes.title ||
      !noteSections
    ) {
      return;
    }
    creatingLivePageRef.current = true;
    setCreatingLivePage(true);
    setLivePageError(null);
    try {
      const syntheticTranscript = noteSections.flatMap((section, sIdx) =>
        (Array.isArray(section?.bullets) ? section.bullets : []).map(
          (bullet, bIdx) => ({
            id: `qn-${sIdx}-${bIdx}`,
            speaker: section?.heading || notes.title || "Notes",
            text: bullet,
            timestampMs: Date.now(),
          }),
        ),
      );
      const [
        { buildMeetingCompanionMinutes, buildMeetingMinutesLivePageHtml },
        { uploadRecapLivePageDocument },
      ] = await Promise.all([
        import("@/features/voice-companion/meeting-minutes-builder"),
        import("./recap-live-page"),
      ]);
      const recap = buildMeetingCompanionMinutes({
        captureId: segment.capture_id,
        tenantId,
        title: notes.title,
        startedAt: capture.data?.created_at ?? new Date().toISOString(),
        endedAt: new Date().toISOString(),
        audioSourceMode: "mic-only",
        transcript: syntheticTranscript,
        coachCards: [],
      });
      const html = buildMeetingMinutesLivePageHtml(recap);
      const doc = await uploadRecapLivePageDocument(client, tenantId, {
        fileName: `meeting-notes-${segment.capture_id.slice(0, 8)}.html`,
        html,
      });
      if (!mountedRef.current) return;
      setLivePageDocId(doc.id);
    } catch {
      if (!mountedRef.current) return;
      setLivePageError(t(ux.quickNotesLivePageFailed));
      if (errorTimerRef.current !== null) {
        window.clearTimeout(errorTimerRef.current);
      }
      errorTimerRef.current = window.setTimeout(() => {
        errorTimerRef.current = null;
        if (mountedRef.current) {
          setLivePageError(null);
        }
      }, 6_000);
    } finally {
      creatingLivePageRef.current = false;
      if (mountedRef.current) {
        setCreatingLivePage(false);
      }
    }
  }

  return (
    <CardBox
      wide
      label={t(chatMessages.meetingSummary)}
      context={
        <CardHeader
          icon={<Icon icon={Mic01Icon} size={19} />}
          iconVariant="system"
          subtitle={
            notes?.state === "ready" && notes.title
              ? t(chatMessages.meetingSummary)
              : undefined
          }
          title={
            notes?.state === "ready" && notes.title
              ? notes.title
              : t(chatMessages.meetingSummary)
          }
        />
      }
    >
      {notes?.state === "ready" && notes.title && noteSections ? (
        <div className="px-4 pt-3 pb-1">
          {noteSections.map((section, index) => {
            const bullets = Array.isArray(section?.bullets)
              ? section.bullets
              : [];
            return (
              <div key={`${index}:${section?.heading ?? ""}`}>
                <p className="mt-3 mb-1 flex gap-1.5 text-[13.5px] font-semibold text-app-ink">
                  <span
                    aria-hidden="true"
                    className="font-medium text-app-border-strong"
                  >
                    #
                  </span>
                  {section?.heading}
                </p>
                {bullets.length > 0 ? (
                  <ul className="list-disc space-y-0.5 pl-[18px] text-[15px] leading-[22px] text-app-ink marker:text-app-border-strong">
                    {bullets.map((bullet, bulletIndex) => (
                      <li
                        className="[overflow-wrap:anywhere]"
                        key={`${bulletIndex}:${bullet}`}
                      >
                        {bullet}
                      </li>
                    ))}
                  </ul>
                ) : null}
              </div>
            );
          })}
          <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-app-border pt-2.5">
            {livePageDocId ? (
              <Link
                className="inline-flex items-center gap-1.5 rounded-lg border border-app-border bg-app-surface-soft px-2.5 py-1 text-xs font-medium text-app-ink transition-colors hover:bg-app-hover"
                data-testid="quick-notes-open-live-page"
                to={`/t/${encodeURIComponent(tenantId)}/documents/${encodeURIComponent(livePageDocId)}`}
              >
                <Icon icon={Doc02Icon} size={13} />
                <span>
                  {t(meetingCompanionMessages.quickNotesLivePageReady)}
                </span>
              </Link>
            ) : (
              <button
                className="inline-flex items-center gap-1.5 rounded-lg border border-app-border bg-app-surface px-2.5 py-1 text-xs font-medium text-app-muted transition-colors hover:bg-app-surface-soft hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus disabled:opacity-50"
                data-testid="quick-notes-create-live-page"
                data-voice-risk="confirm"
                disabled={creatingLivePage}
                onClick={() => void handleCreateQuickNotesLivePage()}
                type="button"
              >
                <Icon
                  className={
                    creatingLivePage ? "motion-safe:animate-spin" : undefined
                  }
                  icon={creatingLivePage ? Loading03Icon : Doc02Icon}
                  size={13}
                />
                <span>
                  {t(meetingCompanionMessages.quickNotesCreateLivePage)}
                </span>
              </button>
            )}
            {livePageError ? (
              <p className="w-full text-xs text-app-danger" role="alert">
                {livePageError}
              </p>
            ) : null}
          </div>
        </div>
      ) : (
        <div className="mt-3" role="status">
          <div className="h-[3px] overflow-hidden rounded-full bg-app-surface-soft">
            <div className="h-full w-2/5 motion-safe:animate-pulse rounded-full bg-app-ink" />
          </div>
          <p className="mt-2 flex items-center gap-2 text-[13px] text-app-muted">
            <Icon
              className="motion-safe:animate-spin"
              icon={Loading03Icon}
              size={14}
            />
            {t(chatMessages.pullingKeyPoints)}
          </p>
        </div>
      )}
      <div className="mt-4 border-t border-app-border pt-3">
        <FullNotesStatus
          captureId={segment.capture_id}
          tenantId={tenantId}
          recovery={recovery}
        />
      </div>
    </CardBox>
  );
}

function FullNotesStatus({
  captureId,
  recovery,
  tenantId,
}: {
  captureId: string;
  recovery: Recovery;
  tenantId: string;
}) {
  // Refreshing stops once this meeting's full notes are ready or will not be written.
  const meetings = useMeetings(tenantId, (entries) => {
    const found = findMeeting(entries, captureId)?.meeting;
    return Boolean(found && meetingSummaryStatus(found) !== "pending");
  });
  const meeting = meetings.data && findMeeting(meetings.data, captureId);
  const summaryStatus = meeting?.meeting
    ? meetingSummaryStatus(meeting.meeting)
    : "pending";
  const ready = summaryStatus === "ready";
  const unavailable = !recovering(recovery) && summaryStatus === "unavailable";
  const partial = recovery === "failed";
  const t = useT();
  return (
    <div className="flex items-center gap-2.5 text-[13px] leading-[18px] text-app-muted">
      {ready && meeting ? (
        <>
          <span className="grid size-4 shrink-0 place-items-center rounded-full bg-app-success text-primary-foreground">
            <Icon icon={Tick02Icon} size={10} />
          </span>
          <span className="min-w-0 flex-1">
            <strong className="font-semibold text-app-ink">
              {t(
                partial
                  ? chatMessages.partialNotesReady
                  : chatMessages.fullNotesReady,
              )}
            </strong>
          </span>
          <Link
            className="card-link card-primary"
            to={meetingPath(tenantId, meeting.id)}
          >
            {t(commonMessages.open)}
            <Icon icon={ArrowRight01Icon} size={14} />
          </Link>
        </>
      ) : unavailable && meeting ? (
        <>
          <span className="min-w-0 flex-1">
            {t(chatMessages.fullNotesUnavailable)}
          </span>
          <Link
            className="card-link card-primary"
            to={meetingPath(tenantId, meeting.id)}
          >
            {t(commonMessages.open)}
            <Icon icon={ArrowRight01Icon} size={14} />
          </Link>
        </>
      ) : (
        <>
          <Icon
            className="shrink-0 motion-safe:animate-spin"
            icon={Loading03Icon}
            size={14}
          />
          <span className="min-w-0 flex-1">
            {recovering(recovery) ? (
              t(chatMessages.recoveringNotes)
            ) : (
              <RichMessage
                message={
                  partial
                    ? chatMessages.partialNotesSoon
                    : chatMessages.fullNotesSoon
                }
                tags={{
                  link: (text) => (
                    <Link
                      className="text-app-ink underline decoration-app-border-strong underline-offset-[3px]"
                      to={`/t/${encodeURIComponent(tenantId)}/library/meetings`}
                    >
                      {text}
                    </Link>
                  ),
                }}
              />
            )}
          </span>
        </>
      )}
    </div>
  );
}

function findMeeting(entries: TeamHubMemoryEntry[], captureId: string) {
  return Array.isArray(entries)
    ? entries.find((entry) => entry.meeting?.capture_id === captureId)
    : undefined;
}
