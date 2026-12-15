import {
  ArrowRight01Icon,
  Copy01Icon,
  Doc02Icon,
  Download04Icon,
  Shield01Icon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import { useState } from "react";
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
  const [copied, setCopied] = useState(false);
  const [creatingPage, setCreatingPage] = useState(false);
  const [pageError, setPageError] = useState<string | null>(null);

  const duration = formatMeetingDuration(recap.durationMs);

  async function handleCopyMarkdown() {
    await writeClipboardText(recap.markdown);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 2_000);
  }

  async function handleCreateLivePage() {
    if (creatingPage) return;
    const html = buildMeetingMinutesLivePageHtml(recap);
    if (!runtime) {
      downloadLivePageHtml(recap.title, html);
      return;
    }
    setCreatingPage(true);
    setPageError(null);
    try {
      const stamp = recap.endedAt.slice(0, 10);
      const doc = await uploadRecapLivePageDocument(
        runtime.client,
        recap.tenantId,
        {
          fileName: `meeting-minutes-${stamp}-${recap.captureId.slice(0, 6)}.html`,
          html,
        },
      );
      attachMeetingRecapLivePage(recap.recapId, doc.id);
    } catch (cause) {
      setPageError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setCreatingPage(false);
    }
  }

  function handleSendRecapToChat() {
    if (!onFollowUp) return;
    const summaryLines =
      recap.actionItems.length > 0
        ? recap.actionItems.map((item) => `- [ ] ${item.text}`).join("\n")
        : recap.keyPoints.map((pt) => `- ${pt.title}: ${pt.detail}`).join("\n");
    onFollowUp(
      t(m.recapSummaryChatPrompt, {
        title: recap.title,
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
        participants: String(Math.max(1, recap.participants.length)),
        actions: String(recap.actionItems.length),
      })}
      testId="meeting-companion-recap-card"
      title={recap.title}
      toggleTestId="meeting-recap-toggle"
    >
      {/* Action Items */}
      <div>
        <p className="mb-1.5 text-xs font-semibold text-app-muted">
          {t(m.recapActionItemsHeading, {
            count: String(recap.actionItems.length),
          })}
        </p>
        {recap.actionItems.length === 0 ? (
          <p className="text-xs text-app-muted">{t(m.recapNoActionItems)}</p>
        ) : (
          <ul className="space-y-1.5">
            {recap.actionItems.map((item) => (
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
      {recap.keyPoints.length > 0 ? (
        <div>
          <p className="mb-1 text-xs font-semibold text-app-muted">
            {t(m.recapKeyPointsHeading)}
          </p>
          <ul className="list-disc space-y-1 pl-4 text-xs leading-5 text-app-body">
            {recap.keyPoints.slice(0, 5).map((point) => (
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
      {recap.risksAndQuestions.length > 0 ? (
        <div>
          <p className="mb-1 text-xs font-semibold text-app-muted">
            {t(m.recapRisksHeading)}
          </p>
          <ul className="space-y-1.5">
            {recap.risksAndQuestions.slice(0, 4).map((risk) => (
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
          data-voice-risk="never"
          onClick={() => void handleCopyMarkdown()}
          size="compact"
          tone="ghost"
        >
          <Icon icon={copied ? Tick02Icon : Copy01Icon} size={13} />
          <span>{t(copied ? m.recapCopied : m.recapCopyMarkdown)}</span>
        </Button>

        <Button
          aria-label={t(m.recapDownloadLivePage)}
          data-voice-risk="never"
          onClick={() =>
            downloadLivePageHtml(
              recap.title,
              buildMeetingMinutesLivePageHtml(recap),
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
