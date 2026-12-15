import {
  ArrowDown01Icon,
  ArrowRight01Icon,
  ChartRelationshipIcon,
  FileCodeIcon,
  GridTableIcon,
  SparklesIcon,
} from "@hugeicons/core-free-icons";
import { useMemo, useState } from "react";

import { Icon } from "@/components/ui/icon";
import type {
  TeamHubActorRef,
  TeamHubMessageDocumentSegment,
  TeamHubMessageSegment,
} from "@/features/teamhub/teamhub-types";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { modeMessages } from "../interface-mode/mode.messages";
import { useInterfaceMode } from "../interface-mode/workspace-context";
import {
  analyzeConciseReply,
  type ConciseVisualCard,
} from "./concise-reply-rhythm";
import { MessageMarkdown } from "./message-markdown";

export interface ConciseReplyCardProps {
  readonly body: string;
  readonly segments?: TeamHubMessageSegment[];
  readonly documentTitles?: Readonly<Record<string, string>>;
  readonly mentions?: TeamHubActorRef[];
  readonly onOpenActor?: (actorId: string) => void;
  readonly onOpenDocument?: (document: TeamHubMessageDocumentSegment) => void;
  readonly onOpenUrl?: (url: string) => void;
  readonly onQuickFollowUp?: (prompt: string) => void;
  readonly onSwitchToDetailed?: () => void;
}

function visualCardIcon(kind: ConciseVisualCard["kind"]) {
  switch (kind) {
    case "diagram":
      return ChartRelationshipIcon;
    case "table":
      return GridTableIcon;
    case "code":
      return FileCodeIcon;
  }
}

/**
 * Simple Mode concise presentation for complex Agent replies:
 * leads with the short-sentence bottom line, surfaces structured diagrams /
 * tables / code as compact expandable cards, folds long details cleanly, and
 * offers clickable follow-up actions.
 */
export function ConciseReplyCard({
  body,
  documentTitles,
  mentions,
  onOpenActor,
  onOpenDocument,
  onOpenUrl,
  onQuickFollowUp,
  onSwitchToDetailed,
  segments,
}: ConciseReplyCardProps) {
  const t = useT();
  const structure = useMemo(() => analyzeConciseReply(body), [body]);
  const [expandedFull, setExpandedFull] = useState(false);
  const [openVisualIds, setOpenVisualIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );

  if (!structure.condensed) {
    return (
      <>
        <MessageMarkdown
          authorKind="agent"
          body={body}
          documentTitles={documentTitles}
          mentions={mentions}
          onOpenActor={onOpenActor}
          onOpenDocument={onOpenDocument}
          onOpenUrl={onOpenUrl}
          segments={segments}
        />
        {structure.actionChips.length > 0 && onQuickFollowUp ? (
          <div
            className="mt-2.5 flex flex-wrap gap-1.5"
            data-testid="concise-action-chips"
          >
            {structure.actionChips.map((chip) => (
              <button
                className="inline-flex max-w-full items-center gap-1 rounded-full border border-app-border bg-app-surface px-2.5 py-1 text-xs font-medium text-app-ink transition-colors duration-150 hover:border-app-border-strong hover:bg-app-surface-soft focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus motion-reduce:transition-none"
                data-voice-risk="never"
                key={chip.id}
                onClick={() => onQuickFollowUp(chip.prompt)}
                type="button"
              >
                <Icon
                  className="shrink-0 text-app-muted"
                  icon={ArrowRight01Icon}
                  size={12}
                />
                <span className="truncate">{chip.label}</span>
              </button>
            ))}
          </div>
        ) : null}
      </>
    );
  }

  if (expandedFull) {
    return (
      <div className="space-y-2" data-testid="concise-reply-expanded">
        <MessageMarkdown
          authorKind="agent"
          body={body}
          documentTitles={documentTitles}
          mentions={mentions}
          onOpenActor={onOpenActor}
          onOpenDocument={onOpenDocument}
          onOpenUrl={onOpenUrl}
          segments={segments}
        />
        <div className="flex flex-wrap items-center gap-2 pt-0.5 text-xs text-app-muted">
          <button
            className="inline-flex items-center gap-1 rounded-full border border-app-border bg-app-surface px-2.5 py-1 font-medium text-app-muted transition-colors hover:bg-app-surface-soft hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus"
            data-testid="concise-collapse-button"
            data-voice-risk="never"
            onClick={() => setExpandedFull(false)}
            type="button"
          >
            <Icon className="rotate-180" icon={ArrowDown01Icon} size={12} />
            <span>{t(modeMessages.rhythmFoldDetails)}</span>
          </button>
          {onSwitchToDetailed ? (
            <button
              className="inline-flex items-center gap-1 rounded-full px-2 py-1 font-medium text-app-muted transition-colors hover:bg-app-surface-soft hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus"
              data-testid="concise-switch-detailed"
              data-voice-risk="never"
              onClick={onSwitchToDetailed}
              type="button"
            >
              <span>{t(modeMessages.rhythmAlwaysDetailed)}</span>
            </button>
          ) : null}
        </div>
      </div>
    );
  }

  const toggleVisual = (id: string) => {
    setOpenVisualIds((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  return (
    <div className="space-y-2.5" data-testid="concise-reply-card">
      {structure.leadMarkdown ? (
        <div className="leading-relaxed" data-testid="concise-reply-lead">
          <MessageMarkdown
            authorKind="agent"
            body={structure.leadMarkdown}
            documentTitles={documentTitles}
            mentions={mentions}
            onOpenActor={onOpenActor}
            onOpenDocument={onOpenDocument}
            onOpenUrl={onOpenUrl}
          />
        </div>
      ) : null}

      {structure.visualCards.length > 0 ? (
        <div
          className="flex flex-col gap-1.5"
          data-testid="concise-visual-cards"
        >
          {structure.visualCards.map((card) => {
            const isOpen = openVisualIds.has(card.id);
            const label =
              card.kind === "diagram"
                ? t(modeMessages.rhythmCardDiagram)
                : card.kind === "table"
                  ? t(modeMessages.rhythmCardTable, {
                      rows: String(card.lineCount),
                    })
                  : t(modeMessages.rhythmCardCode, {
                      language: card.language || "text",
                      lines: String(card.lineCount),
                    });
            return (
              <div
                className="overflow-hidden rounded-xl border border-app-border bg-app-surface"
                data-concise-visual-kind={card.kind}
                key={card.id}
              >
                <button
                  aria-expanded={isOpen}
                  className="flex w-full items-center justify-between gap-2 px-3 py-2 text-left text-xs font-medium text-app-ink transition-colors hover:bg-app-surface-soft focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus"
                  data-voice-risk="never"
                  onClick={() => toggleVisual(card.id)}
                  type="button"
                >
                  <span className="inline-flex min-w-0 items-center gap-2">
                    <Icon
                      className="shrink-0 text-app-muted"
                      icon={visualCardIcon(card.kind)}
                      size={14}
                    />
                    <span className="truncate">{label}</span>
                  </span>
                  <Icon
                    className={cn(
                      "shrink-0 text-app-muted transition-transform",
                      "duration-150 motion-reduce:transition-none",
                      isOpen && "rotate-180",
                    )}
                    icon={ArrowDown01Icon}
                    size={13}
                  />
                </button>
                {isOpen ? (
                  <div className="border-t border-app-border px-3 py-2.5">
                    <MessageMarkdown
                      authorKind="agent"
                      body={card.markdown}
                      documentTitles={documentTitles}
                      mentions={mentions}
                      onOpenActor={onOpenActor}
                      onOpenDocument={onOpenDocument}
                      onOpenUrl={onOpenUrl}
                    />
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>
      ) : null}

      {structure.actionChips.length > 0 && onQuickFollowUp ? (
        <div
          className="flex flex-wrap gap-1.5"
          data-testid="concise-action-chips"
        >
          {structure.actionChips.map((chip) => (
            <button
              className="inline-flex max-w-full items-center gap-1 rounded-full border border-app-border bg-app-surface px-2.5 py-1 text-xs font-medium text-app-ink transition-colors duration-150 hover:border-app-border-strong hover:bg-app-surface-soft focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus motion-reduce:transition-none"
              data-voice-risk="never"
              key={chip.id}
              onClick={() => onQuickFollowUp(chip.prompt)}
              type="button"
            >
              <Icon
                className="shrink-0 text-app-muted"
                icon={ArrowRight01Icon}
                size={12}
              />
              <span className="truncate">{chip.label}</span>
            </button>
          ))}
        </div>
      ) : null}

      {structure.detailMarkdown ? (
        <div className="flex flex-wrap items-center gap-2 pt-0.5">
          <button
            aria-expanded={false}
            className="inline-flex items-center gap-1.5 rounded-full border border-app-border bg-app-surface-soft px-2.5 py-1 text-xs font-medium text-app-muted transition-colors duration-150 hover:border-app-border-strong hover:bg-app-surface-soft hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus motion-reduce:transition-none"
            data-testid="concise-expand-button"
            data-voice-risk="never"
            onClick={() => setExpandedFull(true)}
            type="button"
          >
            <Icon icon={SparklesIcon} size={12} />
            <span>
              {t(modeMessages.rhythmExpandDetails, {
                sections: String(structure.detailSectionCount),
              })}
            </span>
            <Icon icon={ArrowDown01Icon} size={12} />
          </button>
        </div>
      ) : null}
    </div>
  );
}

/**
 * Renders either the Simple Mode concise rhythm card or standard MessageMarkdown
 * depending on the active workspace interface mode and author kind.
 */
export function AdaptiveMessageBody({
  authorKind,
  body,
  documentTitles,
  hasCard,
  mentions,
  onOpenActor,
  onOpenMessageFile,
  onOpenUrl,
  onQuickFollowUp,
  segments,
}: {
  readonly authorKind: "agent" | "human";
  readonly body: string;
  readonly documentTitles: Readonly<Record<string, string>>;
  readonly hasCard: boolean;
  readonly mentions?: TeamHubActorRef[];
  readonly onOpenActor?: (actorId: string) => void;
  readonly onOpenMessageFile: (document: TeamHubMessageDocumentSegment) => void;
  readonly onOpenUrl?: (url: string) => void;
  readonly onQuickFollowUp?: (prompt: string) => void;
  readonly segments?: TeamHubMessageSegment[];
}) {
  const interfaceMode = useInterfaceMode();
  const onOpenDocument = (document: TeamHubMessageDocumentSegment) =>
    onOpenMessageFile({
      ...document,
      content:
        documentTitles[document.document_id] ??
        (typeof document.content === "string" ? document.content.slice(1) : ""),
    });
  if (
    interfaceMode?.simple &&
    (interfaceMode.replyRhythm ?? "concise") === "concise" &&
    authorKind === "agent" &&
    !hasCard
  ) {
    return (
      <ConciseReplyCard
        body={body}
        documentTitles={documentTitles}
        mentions={mentions}
        onOpenActor={onOpenActor}
        onOpenDocument={onOpenDocument}
        onOpenUrl={onOpenUrl}
        onQuickFollowUp={onQuickFollowUp}
        onSwitchToDetailed={
          interfaceMode.setReplyRhythm
            ? () => interfaceMode.setReplyRhythm?.("detailed")
            : undefined
        }
        segments={segments}
      />
    );
  }
  return (
    <MessageMarkdown
      authorKind={authorKind}
      body={body}
      documentTitles={documentTitles}
      mentions={mentions}
      onOpenActor={onOpenActor}
      onOpenDocument={onOpenDocument}
      onOpenUrl={onOpenUrl}
      segments={segments}
    />
  );
}
