import {
  ArrowDown01Icon,
  ArrowRight01Icon,
  AudioWave01Icon,
  Copy01Icon,
  Doc02Icon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import { useEffect, useRef, useState } from "react";
import { Link, useInRouterContext } from "react-router";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { useOptionalTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { useT } from "@/i18n/use-translation";
import { writeClipboardText } from "@/lib/clipboard";
import { cn } from "@/lib/cn";

import { RecapActionRow, RecapCardShell } from "../recap-card-shell";
import { uploadRecapLivePageDocument } from "../recap-live-page";
import { uxCoreChatW8bMessages as ux } from "../ux-core-chat-w8b.messages";
import { voiceCallMessages as m } from "./voice-call-experience.messages";
import {
  buildVoiceCallLivePageHtml,
  formatVoiceCallDuration,
  type VoiceCallSummaryRecord,
} from "./voice-call-summary";
import {
  attachVoiceCallLivePage,
  dismissVoiceCallSummary,
  toggleVoiceCallActionItem,
} from "./voice-call-summary-store";

export interface VoiceCallSummaryCardProps {
  readonly summary: VoiceCallSummaryRecord;
  readonly onFollowUp?: (prompt: string) => void;
}

/**
 * Expandable Voice Call Summary Card automatically deposited into the chat
 * stream after ending a hands-free voice call. Shows duration, checkable
 * action items with one-click follow-up, full transcript, and Live Page export.
 */
export function VoiceCallSummaryCard({
  onFollowUp,
  summary,
}: VoiceCallSummaryCardProps) {
  const t = useT();
  const inRouter = useInRouterContext();
  const runtime = useOptionalTeamHubRuntime();
  const [expanded, setExpanded] = useState(true);
  const [showTranscript, setShowTranscript] = useState(false);
  const [copied, setCopied] = useState(false);
  const [copyError, setCopyError] = useState<string | null>(null);
  const [savingPage, setSavingPage] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const savingPageRef = useRef(false);
  const mountedRef = useRef(true);
  const copyTimerRef = useRef<number | null>(null);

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

  const actionItems = Array.isArray(summary.actionItems)
    ? summary.actionItems.filter(
        (item): item is NonNullable<typeof item> =>
          Boolean(item) && typeof item === "object",
      )
    : [];
  const transcript = Array.isArray(summary.transcript)
    ? summary.transcript.filter(
        (entry): entry is NonNullable<typeof entry> =>
          Boolean(entry) && typeof entry === "object",
      )
    : [];
  const duration = formatVoiceCallDuration(summary.durationMs);

  function handleCopyTranscript() {
    const text = transcript
      .map((entry) => `${entry.speakerName}: ${entry.text}`)
      .join("\n\n");
    setCopyError(null);
    void writeClipboardText(text)
      .then(() => {
        if (!mountedRef.current) return;
        setCopied(true);
        if (copyTimerRef.current !== null) {
          window.clearTimeout(copyTimerRef.current);
        }
        copyTimerRef.current = window.setTimeout(() => {
          copyTimerRef.current = null;
          if (mountedRef.current) {
            setCopied(false);
          }
        }, 2_000);
      })
      .catch(() => {
        if (!mountedRef.current) return;
        setCopied(false);
        setCopyError(t(ux.copyTranscriptFailed));
      });
  }

  async function handleSaveLivePage() {
    if (!runtime || savingPageRef.current || savingPage) return;
    savingPageRef.current = true;
    setSavingPage(true);
    setSaveError(null);
    try {
      const html = buildVoiceCallLivePageHtml(
        {
          ...summary,
          actionItems,
          transcript,
        },
        t,
      );
      const stamp =
        typeof summary.endedAt === "string" ? summary.endedAt.slice(0, 10) : "";
      const doc = await uploadRecapLivePageDocument(
        runtime.client,
        summary.tenantId,
        {
          fileName: `voice-call-${stamp}-${summary.callId.slice(0, 6)}.html`,
          html,
        },
      );
      attachVoiceCallLivePage(summary.callId, doc.id);
    } catch (cause) {
      if (mountedRef.current) {
        setSaveError(cause instanceof Error ? cause.message : String(cause));
      }
    } finally {
      savingPageRef.current = false;
      if (mountedRef.current) {
        setSavingPage(false);
      }
    }
  }

  function handleFollowUpAll() {
    if (!onFollowUp) return;
    const summaryText =
      actionItems.length > 0
        ? actionItems.map((item) => `- ${item.text}`).join("\n")
        : transcript
            .slice(-3)
            .map((entry) => `- ${entry.speakerName}: ${entry.text}`)
            .join("\n");
    onFollowUp(
      t(m.recapFollowUpCallPrompt, {
        duration,
        summary: summaryText,
      }),
    );
  }

  return (
    <RecapCardShell
      collapseLabel={t(m.recapCollapse)}
      dismissLabel={t(m.recapDismiss)}
      dismissTestId="voice-call-summary-dismiss"
      expandLabel={t(m.recapExpand)}
      expanded={expanded}
      icon={AudioWave01Icon}
      onDismiss={() => dismissVoiceCallSummary(summary.callId)}
      onToggleExpanded={() => setExpanded((prev) => !prev)}
      regionLabel={t(m.recapCardRegion)}
      subtitle={t(m.recapSubtitle, {
        assistant: summary.assistantName,
        duration,
        turns: String(transcript.length),
      })}
      testId="voice-call-summary-card"
      title={t(m.recapTitle)}
      toggleTestId="voice-call-summary-toggle"
    >
      {/* Action Items */}
      <div>
        <p className="mb-1.5 text-xs font-semibold text-app-muted">
          {t(m.recapActionItemsTitle, {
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
                followUpLabel={onFollowUp ? t(m.recapFollowUpItem) : undefined}
                followUpTestId={`voice-call-followup-${item.id}`}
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
                  toggleVoiceCallActionItem(summary.callId, item.id)
                }
                text={item.text}
              />
            ))}
          </ul>
        )}
      </div>

      {/* Collapsible Full Transcript */}
      <div className="rounded-xl border border-app-border bg-app-surface-soft">
        <div className="flex items-center justify-between gap-2 px-3 py-2">
          <button
            aria-expanded={showTranscript}
            className="inline-flex items-center gap-1.5 text-xs font-medium text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus"
            data-testid="voice-call-transcript-toggle"
            onClick={() => setShowTranscript((prev) => !prev)}
            type="button"
          >
            <Icon
              className={cn(
                "transition-transform duration-150 motion-reduce:transition-none",
                showTranscript && "rotate-180",
              )}
              icon={ArrowDown01Icon}
              size={13}
            />
            <span>
              {t(m.recapTranscriptTitle, {
                count: String(transcript.length),
              })}
            </span>
          </button>
          <button
            className="inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] font-medium text-app-muted transition-colors hover:bg-app-hover hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus"
            data-testid="voice-call-copy-transcript"
            onClick={handleCopyTranscript}
            type="button"
          >
            <Icon icon={copied ? Tick02Icon : Copy01Icon} size={12} />
            <span>{t(copied ? m.recapCopied : m.recapCopyTranscript)}</span>
          </button>
        </div>
        {showTranscript ? (
          <div
            className="max-h-56 space-y-2 overflow-y-auto border-t border-app-border px-3 py-2.5 text-xs"
            data-testid="voice-call-transcript-list"
          >
            {transcript.map((entry) => (
              <div className="space-y-0.5" key={entry.id}>
                <span className="font-semibold text-app-muted">
                  {entry.speakerName}
                </span>
                <p className="whitespace-pre-wrap leading-relaxed text-app-ink [overflow-wrap:anywhere]">
                  {entry.text}
                </p>
              </div>
            ))}
          </div>
        ) : null}
      </div>

      {copyError || saveError ? (
        <p className="text-xs text-app-danger" role="alert">
          {copyError ?? saveError}
        </p>
      ) : null}

      {/* Action Bar */}
      <div className="flex flex-wrap items-center gap-2 pt-0.5">
        {onFollowUp ? (
          <Button
            data-testid="voice-call-followup-all"
            onClick={handleFollowUpAll}
            size="compact"
            tone="primary"
          >
            <span>{t(m.recapFollowUpAll)}</span>
            <Icon icon={ArrowRight01Icon} size={13} />
          </Button>
        ) : null}

        {summary.livePageDocumentId && inRouter ? (
          <Link
            className="inline-flex h-7 items-center gap-1.5 rounded-lg border border-app-border bg-app-surface px-2.5 text-xs font-medium text-app-ink transition-colors hover:bg-app-surface-soft"
            data-testid="voice-call-open-live-page"
            to={`/t/${encodeURIComponent(summary.tenantId)}/documents/${encodeURIComponent(summary.livePageDocumentId)}`}
          >
            <Icon icon={Doc02Icon} size={13} />
            <span>{t(m.recapOpenLivePage)}</span>
          </Link>
        ) : runtime ? (
          <Button
            data-testid="voice-call-save-live-page"
            data-voice-risk="confirm"
            disabled={savingPage}
            onClick={() => void handleSaveLivePage()}
            size="compact"
            tone="secondary"
          >
            <Icon icon={Doc02Icon} size={13} />
            <span>
              {savingPage ? t(m.recapSavingLivePage) : t(m.recapSaveLivePage)}
            </span>
          </Button>
        ) : null}
      </div>
    </RecapCardShell>
  );
}
