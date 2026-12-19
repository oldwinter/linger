import {
  ArrowLeft01Icon,
  ArrowRight01Icon,
  Copy01Icon,
  HashtagIcon,
  LeftToRightListBulletIcon,
  MessageAdd01Icon,
  UserIcon,
} from "@hugeicons/core-free-icons";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Icon } from "@/components/ui/icon";
import { useEffect, useRef, useState } from "react";
import { Link } from "react-router";
import {
  extractRenderedDocumentHeadings,
  type DocumentHeading,
} from "@/components/document-headings";
import { ReadOnlyBlockNoteDocument } from "@/components/read-only-blocknote-document";
import { useDocumentAnchorLinks } from "@/components/document-anchor-links";
import { ActionMenu, type ActionMenuItem } from "@/components/ui/action-menu";
import { Button, buttonClassName } from "@/components/ui/button";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { roomMessageSender } from "@/features/rooms/chat/room-message-sender";
import { tenantRoomsQueryOptions } from "@/features/rooms/room-queries";
import { SourceImpact } from "@/features/local-vaults/impact/entry";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubRoomListItem } from "@/features/teamhub/teamhub-types";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";
import { writeClipboardText } from "@/lib/clipboard";
import { resolveMemoryDocumentLink } from "./memory-document-links";
import {
  reportShare,
  reportShareIdempotencyKey,
  type ReportShare,
} from "./report-share";

import { sameCalendarDay } from "./on-this-day";
import "./wiki-knowledge-graph.css";
import {
  periodLabel,
  reportDate,
  usePeriodReport,
  usePeriodReports,
  type PeriodReportKind,
} from "./wiki-period-reports";
import { wikiTimelineMessages as m } from "./wiki-timeline.messages";
interface CopyNotice {
  state: "copied" | "failed";
  version: string;
}
interface SentReport {
  messageId: string;
  roomId: string;
  roomName: string;
  version: string;
}
export function WikiGraphDailyPanel({
  tenantId,
  day,
  kind = "daily",
  orderedDays,
  onNavigate,
  onClose,
  onOpenDay,
}: {
  tenantId: string;
  day: string;
  kind?: PeriodReportKind;
  /** Newest first; defaults to every report of this kind. */
  orderedDays?: readonly string[];
  onNavigate?: (day: string) => void;
  onClose: () => void;
  /** Opens another year's Daily that falls on this month and day. */
  onOpenDay?: (day: string) => void;
}) {
  const t = useT();
  const isDaily = kind === "daily";
  const contentRef = useRef<HTMLDivElement>(null);
  // Contents opens on demand, so the report gets the full reading width.
  const [tocOpen, setTocOpen] = useState(false);
  const [headings, setHeadings] = useState<DocumentHeading[]>([]);
  const [activeHeading, setActiveHeading] = useState<string>();
  const reports = usePeriodReports(tenantId, kind);
  const otherYears =
    kind === "daily" && onOpenDay
      ? sameCalendarDay(reports.data ?? [], day).slice(0, 4)
      : [];
  const listedEntry = reports.data?.find((item) => reportDate(item) === day);
  const days =
    orderedDays ??
    (reports.data ?? [])
      .map(reportDate)
      .filter((date): date is string => Boolean(date))
      .sort((a, b) => b.localeCompare(a));
  const index = days.indexOf(day);
  const newerDay = index > 0 ? days[index - 1] : undefined;
  const olderDay = index >= 0 ? days[index + 1] : undefined;
  const daily = usePeriodReport(tenantId, kind, day, listedEntry);
  const entry = daily.data;
  const { client } = useTeamHubRuntime();
  const share = entry ? reportShare({ day, entry, kind }) : undefined;
  const rooms = useQuery(tenantRoomsQueryOptions(client, tenantId));
  const [copy, setCopy] = useState<CopyNotice>();
  const [sent, setSent] = useState<SentReport>();
  const copyTimer = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );
  const mountedRef = useRef(true);
  const send = useMutation({
    mutationFn: async (input: {
      room: TeamHubRoomListItem;
      share: ReportShare;
    }) => {
      const { message } = await roomMessageSender(client).createMessage({
        attachments: [],
        body: input.share.text,
        idempotencyKey: reportShareIdempotencyKey(
          input.share.version,
          input.room.id,
        ),
        mentions: [],
        roomId: input.room.id,
      });
      return { messageId: message.id };
    },
    onSuccess: (result, input) =>
      setSent({
        messageId: result.messageId,
        roomId: input.room.id,
        roomName: input.room.name,
        version: input.share.version,
      }),
  });
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      clearTimeout(copyTimer.current);
    };
  }, []);

  const pending =
    reports.isPending || (Boolean(listedEntry) && daily.isPending);
  const error = reports.error ?? daily.error;
  const anchors = useDocumentAnchorLinks(
    contentRef,
    entry ? `${tenantId}:${entry.id}` : undefined,
  );
  useEffect(() => {
    const root = contentRef.current;
    if (!root) return;
    root.scrollTop = 0;
    setActiveHeading(undefined);
    const update = () => {
      const next = extractRenderedDocumentHeadings(root);
      setHeadings((current) =>
        JSON.stringify(current) === JSON.stringify(next) ? current : next,
      );
    };
    update();
    const observer = new MutationObserver(update);
    observer.observe(root, {
      childList: true,
      subtree: true,
      characterData: true,
    });
    return () => observer.disconnect();
  }, [day, entry?.id]);
  function jumpToHeading(heading: DocumentHeading) {
    setActiveHeading(heading.id);
    const target = contentRef.current?.querySelector<HTMLElement>(
      `[data-id="${CSS.escape(heading.id)}"]`,
    );
    const reducedMotion = window.matchMedia(
      "(prefers-reduced-motion: reduce)",
    ).matches;
    target?.scrollIntoView({
      behavior: reducedMotion ? "instant" : "smooth",
      block: "start",
    });
  }
  const minHeadingLevel = headings.length
    ? Math.min(...headings.map((heading) => heading.level))
    : 1;
  const copyNotice =
    copy && copy.version === share?.version ? copy.state : undefined;
  const sentReport = sent && sent.version === share?.version ? sent : undefined;
  const sendRefused =
    send.isError && send.variables?.share.version === share?.version;
  const sendableRooms = (rooms.data?.items ?? []).filter(
    (room) => room.kind !== "thread",
  );
  const roomItems: ActionMenuItem[] = !share
    ? []
    : rooms.isPending
      ? [{ disabled: true, label: t(m.loadingRooms) }]
      : rooms.error
        ? [{ disabled: true, label: t(m.roomsUnavailable) }]
        : sendableRooms.length
          ? sendableRooms.map((room) => ({
              disabled: send.isPending,
              icon: (
                <Icon
                  icon={room.kind === "direct" ? UserIcon : HashtagIcon}
                  size={14}
                />
              ),
              label: room.name,
              onSelect: () => send.mutate({ room, share }),
            }))
          : [{ disabled: true, label: t(m.noRoomsAvailable) }];

  async function copyReport(target: ReportShare) {
    let state: CopyNotice["state"];
    try {
      await writeClipboardText(target.text);
      state = "copied";
    } catch {
      state = "failed";
    }
    if (!mountedRef.current) return;
    setCopy({ state, version: target.version });
    clearTimeout(copyTimer.current);
    copyTimer.current = setTimeout(() => {
      if (!mountedRef.current) return;
      setCopy((current) =>
        current?.version === target.version ? undefined : current,
      );
    }, 3_000);
  }
  const hasNavigation = Boolean(onNavigate && (olderDay || newerDay));

  return (
    <ModalDialog
      className="wiki-report-dialog"
      closeOnBackdrop
      description={
        otherYears.length ? (
          <nav
            aria-label={t(m.alsoOnThisDay)}
            className="mt-1 flex flex-wrap items-center gap-1"
          >
            <span className="text-xs text-app-muted">{t(m.alsoOnThisDay)}</span>
            {otherYears.map((item) => (
              <Button
                key={item.day}
                onClick={() => onOpenDay?.(item.day)}
                size="compact"
                tone="ghost"
              >
                {item.day.slice(0, 4)}
              </Button>
            ))}
          </nav>
        ) : undefined
      }
      headerActions={
        <>
          {share?.text ? (
            <>
              <Button
                aria-label={t(m.copyReport)}
                onClick={() => void copyReport(share)}
                size="icon"
                title={t(m.copyReport)}
                tone="ghost"
              >
                <Icon icon={Copy01Icon} size={16} />
              </Button>
              <ActionMenu
                buttonClassName={buttonClassName({
                  size: "icon",
                  tone: "ghost",
                })}
                data-voice-risk="never"
                items={roomItems}
                label={t(m.sendToRoom)}
                placement="bottom-end"
                trigger={
                  <span
                    className="inline-flex items-center"
                    title={t(m.sendToRoom)}
                  >
                    <Icon icon={MessageAdd01Icon} size={16} />
                  </span>
                }
              />
            </>
          ) : null}
          {hasNavigation ? (
            <>
              <Button
                aria-label={t(m.previousReport)}
                disabled={!olderDay}
                onClick={() => {
                  if (olderDay) onNavigate?.(olderDay);
                }}
                size="icon"
                title={t(m.previousReport)}
                tone="ghost"
              >
                <Icon icon={ArrowLeft01Icon} size={16} />
              </Button>
              <Button
                aria-label={t(m.nextReport)}
                disabled={!newerDay}
                onClick={() => {
                  if (newerDay) onNavigate?.(newerDay);
                }}
                size="icon"
                title={t(m.nextReport)}
                tone="ghost"
              >
                <Icon icon={ArrowRight01Icon} size={16} />
              </Button>
            </>
          ) : null}
          <Button
            aria-expanded={tocOpen}
            aria-label={t(
              isDaily ? m.toggleDailyContents : m.toggleWeeklyContents,
            )}
            onClick={() => setTocOpen((open) => !open)}
            size="icon"
            title={t(m.contents)}
            tone="ghost"
          >
            <Icon icon={LeftToRightListBulletIcon} size={16} />
          </Button>
        </>
      }
      onClose={onClose}
      // The date is the visible title; the report kind names the drawer for
      // screen readers.
      title={
        <>
          <span className="sr-only">
            {t(isDaily ? m.dailyReport : m.weeklyReport)}{" "}
          </span>
          <time dateTime={day}>{periodLabel(day, kind)}</time>
        </>
      }
    >
      {copyNotice || sentReport || sendRefused ? (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-border px-4 py-1.5 text-xs">
          {copyNotice === "copied" ? (
            <span className="text-app-muted" role="status">
              {t(commonMessages.copied)}
            </span>
          ) : null}
          {copyNotice === "failed" ? (
            <span className="text-app-danger" role="alert">
              {t(m.copyFailedSelectReport)}
            </span>
          ) : null}
          {sentReport ? (
            <span
              className="inline-flex items-center gap-1 text-app-muted"
              role="status"
            >
              {t(m.sentToRoom, { room: sentReport.roomName })}
              <Link
                className="text-foreground underline underline-offset-2"
                to={`/t/${encodeURIComponent(tenantId)}/rooms/${encodeURIComponent(sentReport.roomId)}/chat?message=${encodeURIComponent(sentReport.messageId)}`}
              >
                {t(m.openMessage)}
              </Link>
            </span>
          ) : null}
          {sendRefused ? (
            <span className="text-app-danger" role="alert">
              {send.error?.message || t(m.reportCouldNotBeSent)}
            </span>
          ) : null}
        </div>
      ) : null}
      <div className="wiki-graph-daily-reading">
        {headings.length > 0 ? (
          // Stays mounted so its width can slide; closed, it is inert and
          // hidden from assistive technology.
          <nav
            aria-hidden={!tocOpen}
            aria-label={t(isDaily ? m.dailyContents : m.weeklyContents)}
            className="wiki-graph-daily-toc"
            data-open={tocOpen}
            inert={!tocOpen}
          >
            <div className="wiki-graph-daily-toc-list">
              {headings.map((heading) => (
                <button
                  key={heading.id}
                  type="button"
                  style={{
                    paddingLeft: 12 + (heading.level - minHeadingLevel) * 12,
                  }}
                  aria-current={
                    activeHeading === heading.id ? "location" : undefined
                  }
                  onClick={() => jumpToHeading(heading)}
                >
                  {heading.text}
                </button>
              ))}
            </div>
          </nav>
        ) : null}
        <div
          ref={contentRef}
          className="wiki-graph-daily-content"
          onClickCapture={anchors.openAnchor}
          onKeyDownCapture={(event) => {
            if (event.key === "Enter") anchors.openAnchor(event);
          }}
        >
          {pending ? (
            <p role="status" className="p-6 text-sm text-app-muted">
              {t(isDaily ? m.loadingDaily : m.loadingWeekly)}
            </p>
          ) : error ? (
            <div role="alert" className="p-6 text-sm">
              <p className="text-app-danger">{error.message}</p>
              <Button
                className="mt-3"
                onClick={() =>
                  void (reports.error ? reports.refetch() : daily.refetch())
                }
                tone="secondary"
              >
                {t(isDaily ? m.retryDaily : m.retryWeekly)}
              </Button>
            </div>
          ) : entry ? (
            <ReadOnlyBlockNoteDocument
              ariaLabel={t(isDaily ? m.dailyContent : m.weeklyContent, {
                day,
              })}
              markdown={entry.content || entry.summary}
              presentation="knowledge"
              documentTitle={entry.title}
              resolveLink={resolveMemoryDocumentLink}
            />
          ) : (
            <p className="p-6 text-sm text-app-muted">
              {t(isDaily ? m.noDailyReport : m.noWeeklyReport)}
            </p>
          )}
          {entry && !error && !pending ? (
            <SourceImpact
              className="px-5"
              key={entry.id}
              tenantId={tenantId}
              target={{ kind, id: entry.id }}
            />
          ) : null}
          {anchors.error ? (
            <p role="alert" className="px-6 py-2 text-sm text-app-danger">
              {anchors.error}
            </p>
          ) : null}
        </div>
      </div>
    </ModalDialog>
  );
}
