import {
  ArrowRight01Icon,
  Copy01Icon,
  Doc02Icon,
  Download04Icon,
  Shield01Icon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import { useEffect, useRef, useState } from "react";
import { Link, useInRouterContext } from "react-router";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import {
  RecapActionRow,
  RecapCardShell,
} from "@/features/rooms/chat/recap-card-shell";
import { uploadRecapLivePageDocument } from "@/features/rooms/chat/recap-live-page";
import { useOptionalTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { useT } from "@/i18n/use-translation";
import { writeClipboardText } from "@/lib/clipboard";
import { cn } from "@/lib/cn";

import { meetingCompanionMessages as m } from "./meeting-companion.messages";
import {
  buildMeetingMinutesLivePageHtml,
  formatMeetingDuration,
  type MeetingCompanionRecapRecord,
} from "./meeting-minutes-builder";
import {
  attachMeetingRecapLivePage,
  dismissMeetingCompanionRecap,
  toggleMeetingRecapActionItem,
} from "./meeting-companion-recap-store";
import { voiceCompanionUxMessages as ux } from "./voice-companion-ux.messages";

export interface MeetingCompanionRecapCardProps {
  readonly recap: MeetingCompanionRecapRecord;
  readonly compact?: boolean;
  readonly onFollowUp?: (prompt: string) => void;
}

function downloadLivePageHtml(title: string, html: string): void {
  const slug =
    title
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "")
      .slice(0, 48) || "meeting-minutes";
  const blob = new Blob([html], { type: "text/html;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = `${slug}.live-page.html`;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(url);
}

/**
 * Structured post-meeting minutes and actionable to-do card with one-click
 * Live Page creation (Personal Wiki HTML upload) and chat follow-up.
 */
export function MeetingCompanionRecapCard({
  compact = false,
  onFollowUp,
  recap,
}: MeetingCompanionRecapCardProps) {
  const t = useT();
  const inRouter = useInRouterContext();
  const runtime = useOptionalTeamHubRuntime();
  const [expanded, setExpanded] = useState(true);
  const [copiedRecapId, setCopiedRecapId] = useState<string | null>(null);
  const [creatingPage, setCreatingPage] = useState(false);
  const [scopedPageError, setScopedPageError] = useState<{
    readonly recapId: string;
    readonly message: string | null;
  }>({ recapId: recap.recapId, message: null });
  const creatingPageRef = useRef(false);
  const copyTimerRef = useRef<number | null>(null);
  const mountedRef = useRef(true);

  const copied = copiedRecapId === recap.recapId;
  const pageError =
    scopedPageError.recapId === recap.recapId ? scopedPageError.message : null;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  const participants = Array.isArray(recap.participants)
    ? recap.participants.filter(
        (name): name is string => typeof name === "string",
      )
    : [];
  const actionItems = Array.isArray(recap.actionItems)
    ? recap.actionItems.filter(
        (item): item is NonNullable<typeof item> =>
          Boolean(item) && typeof item === "object",
      )
    : [];
  const keyPoints = Array.isArray(recap.keyPoints)
    ? recap.keyPoints.filter(
        (point): point is NonNullable<typeof point> =>
          Boolean(point) && typeof point === "object",
      )
    : [];
  const risksAndQuestions = Array.isArray(recap.risksAndQuestions)
    ? recap.risksAndQuestions.filter(
        (risk): risk is NonNullable<typeof risk> =>
          Boolean(risk) && typeof risk === "object",
      )
    : [];
  const transcript = Array.isArray(recap.transcript)
    ? recap.transcript.filter(
        (line): line is NonNullable<typeof line> =>
          Boolean(line) && typeof line === "object",
      )
    : [];
  const safeRecap: MeetingCompanionRecapRecord = {
    ...recap,
    participants,
    actionItems,
    keyPoints,
    risksAndQuestions,
    transcript,
    markdown: typeof recap.markdown === "string" ? recap.markdown : "",
  };
  const duration = formatMeetingDuration(safeRecap.durationMs);

  async function handleCopyMarkdown() {
    const activeRecapId = safeRecap.recapId;
    setScopedPageError({ recapId: activeRecapId, message: null });
    try {
      await writeClipboardText(safeRecap.markdown);
      if (!mountedRef.current) return;
      setCopiedRecapId(activeRecapId);
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = window.setTimeout(() => {
        copyTimerRef.current = null;
        if (mountedRef.current) {
          setCopiedRecapId((current) =>
            current === activeRecapId ? null : current,
          );
        }
      }, 2_000);
    } catch {
      if (!mountedRef.current) return;
      setCopiedRecapId(null);
      setScopedPageError({
        recapId: activeRecapId,
        message: t(ux.copyMarkdownFailed),
      });
    }
  }

  async function handleCreateLivePage() {
    if (creatingPageRef.current || creatingPage) return;
    const activeRecapId = safeRecap.recapId;
    const html = buildMeetingMinutesLivePageHtml(safeRecap, t);
    if (!runtime) {
      downloadLivePageHtml(safeRecap.title, html);
      return;
    }
    creatingPageRef.current = true;
    setCreatingPage(true);
    setScopedPageError({ recapId: activeRecapId, message: null });
    try {
      const stamp =
        typeof safeRecap.endedAt === "string"
          ? safeRecap.endedAt.slice(0, 10)
          : "";
      const captureSlug =
        typeof safeRecap.captureId === "string"
          ? safeRecap.captureId.slice(0, 6)
          : "";
      const doc = await uploadRecapLivePageDocument(
        runtime.client,
        safeRecap.tenantId,
        {
          fileName: `meeting-minutes-${stamp}-${captureSlug}.html`,
          html,
        },
      );
      attachMeetingRecapLivePage(activeRecapId, doc.id);
    } catch (cause) {
      if (mountedRef.current) {
        setScopedPageError({
          recapId: activeRecapId,
          message: cause instanceof Error ? cause.message : String(cause),
        });
      }
    } finally {
      creatingPageRef.current = false;
      if (mountedRef.current) {
        setCreatingPage(false);
      }
    }
  }

  function handleSendRecapToChat() {
    if (!onFollowUp) return;
    const summaryLines =
      actionItems.length > 0
        ? actionItems.map((item) => `- [ ] ${item.text}`).join("\n")
        : keyPoints.map((pt) => `- ${pt.title}: ${pt.detail}`).join("\n");
    onFollowUp(
      t(m.recapSummaryChatPrompt, {
        title: safeRecap.title,
        summary: summaryLines,
      }),
    );
  }

  return (
    <RecapCardShell
      className={cn(compact ? "min-w-0" : "room-readable my-2")}
      collapseLabel={t(m.recapCollapse)}
      dismissLabel={t(m.recapDismiss)}
      dismissTestId="meeting-recap-dismiss"
      expandLabel={t(m.recapExpand)}
      expanded={expanded}
      icon={Shield01Icon}
      iconSize={15}
      onDismiss={() => dismissMeetingCompanionRecap(recap.recapId)}
      onToggleExpanded={() => setExpanded((prev) => !prev)}
      regionLabel={t(m.recapRegionLabel)}
      subtitle={t(m.recapSubtitle, {
        duration,
        participants: String(Math.max(1, participants.length)),
        actions: String(actionItems.length),
      })}
      testId="meeting-companion-recap-card"
      title={safeRecap.title}
      toggleTestId="meeting-recap-toggle"
    >
      {/* Action Items */}
      <div>
        <p className="mb-1.5 text-xs font-semibold text-app-muted">
          {t(m.recapActionItemsHeading, {
            count: String(actionItems.length),
          })}
        </p>
        {actionItems.length === 0 ? (
          <p className="text-xs text-app-muted">{t(m.recapNoActionItems)}</p>
        ) : (
          <ul className="space-y-1.5">
            {actionItems.map((item) => (
              <RecapActionRow
                checked={item.checked}
                followUpLabel={
                  onFollowUp ? t(m.recapFollowUpAction) : undefined
                }
                followUpTestId={`meeting-recap-followup-${item.id}`}
                key={item.id}
                onFollowUp={
                  onFollowUp
                    ? () =>
                        onFollowUp(
                          `${t(m.recapFollowUpPromptPrefix)}${item.text}`,
                        )
                    : undefined
                }
                onToggle={() =>
                  toggleMeetingRecapActionItem(recap.recapId, item.id)
                }
                text={item.text}
              />
            ))}
          </ul>
        )}
      </div>

      {/* Key Points */}
      {keyPoints.length > 0 ? (
        <div>
          <p className="mb-1 text-xs font-semibold text-app-muted">
            {t(m.recapKeyPointsHeading)}
          </p>
          <ul className="list-disc space-y-1 pl-4 text-xs leading-5 text-app-body">
            {keyPoints.slice(0, 5).map((point) => (
              <li className="[overflow-wrap:anywhere]" key={point.id}>
                <strong className="font-medium text-app-ink">
                  {point.title}
                </strong>
                {`: ${point.detail}`}
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {/* Risks & Follow-Up Questions */}
      {risksAndQuestions.length > 0 ? (
        <div>
          <p className="mb-1 text-xs font-semibold text-app-muted">
            {t(m.recapRisksHeading)}
          </p>
          <ul className="space-y-1.5">
            {risksAndQuestions.slice(0, 4).map((risk) => (
              <li
                className="rounded-lg border border-(--app-status-warning-border) bg-(--app-status-warning-surface) px-2.5 py-1.5 text-xs text-app-ink"
                key={risk.id}
              >
                <strong className="font-semibold">{risk.title}: </strong>
                <span>{risk.summary}</span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {pageError ? (
        <p className="text-xs text-app-danger" role="alert">
          {pageError}
        </p>
      ) : null}

      {/* Actions Footer */}
      <div className="flex flex-wrap items-center gap-2 pt-0.5">
        {recap.livePageDocumentId && inRouter ? (
          <Link
            className="inline-flex h-7 items-center gap-1.5 rounded-lg bg-app-action px-2.5 text-xs font-medium text-app-action-foreground transition-colors hover:bg-app-action-hover"
            data-testid="meeting-recap-open-live-page"
            to={`/t/${encodeURIComponent(recap.tenantId)}/documents/${encodeURIComponent(recap.livePageDocumentId)}`}
          >
            <Icon icon={Doc02Icon} size={13} />
            <span>{t(m.recapOpenLivePage)}</span>
          </Link>
        ) : (
          <Button
            data-testid="meeting-recap-create-live-page"
            data-voice-risk="confirm"
            disabled={creatingPage}
            onClick={() => void handleCreateLivePage()}
            size="compact"
            tone="primary"
          >
            <Icon icon={Doc02Icon} size={13} />
            <span>
              {creatingPage
                ? t(m.recapCreatingLivePage)
                : t(m.recapCreateLivePage)}
            </span>
          </Button>
        )}

        {onFollowUp ? (
          <Button
            data-testid="meeting-recap-send-chat"
            data-voice-risk="never"
            onClick={handleSendRecapToChat}
            size="compact"
            tone="secondary"
          >
            <span>{t(m.recapFollowUpInChat)}</span>
            <Icon icon={ArrowRight01Icon} size={13} />
          </Button>
        ) : null}

        <Button
          onClick={() => void handleCopyMarkdown()}
          size="compact"
          tone="ghost"
        >
          <Icon icon={copied ? Tick02Icon : Copy01Icon} size={13} />
          <span>{t(copied ? m.recapCopied : m.recapCopyMarkdown)}</span>
        </Button>

        <Button
          aria-label={t(m.recapDownloadLivePage)}
          onClick={() =>
            downloadLivePageHtml(
              safeRecap.title,
              buildMeetingMinutesLivePageHtml(safeRecap, t),
            )
          }
          size="compact"
          tone="ghost"
        >
          <Icon icon={Download04Icon} size={13} />
        </Button>
      </div>
    </RecapCardShell>
  );
}
