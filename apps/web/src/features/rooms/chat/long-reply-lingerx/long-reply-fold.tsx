import { ArrowDown01Icon, ArrowUp01Icon } from "@hugeicons/core-free-icons";
import { useMemo, useRef, useState } from "react";

import { Icon } from "@/components/ui/icon";
import type {
  TeamHubActorRef,
  TeamHubMessageDocumentSegment,
  TeamHubMessageSegment,
} from "@/features/teamhub/teamhub-types";
import { formatLocale } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";

import { MessageMarkdown } from "../message-markdown";
import { k5MemoryDraftMessages } from "./k5-memory-draft.messages";
import { splitLongReplyPreview } from "./split-long-reply";

interface LongReplyFoldProps {
  readonly authorKind: "agent" | "human";
  readonly body: string;
  readonly documentTitles: Readonly<Record<string, string>>;
  readonly focused?: boolean;
  readonly focusNonce?: number | null;
  readonly isRecentMessage?: boolean;
  readonly mentionEveryone?: boolean;
  readonly mentions?: readonly TeamHubActorRef[];
  readonly messageId?: string;
  readonly onOpenActor?: (actorId: string) => void;
  readonly onOpenDocument: (document: TeamHubMessageDocumentSegment) => void;
  readonly onOpenUrl?: (url: string) => void;
  readonly segments?: readonly TeamHubMessageSegment[];
  readonly streaming?: boolean;
}

/**
 * Progressively folds oversized historical (or ultra-long latest) replies by
 * passing only a clean Markdown preview slice to MessageMarkdown while
 * collapsed, skipping parsing on 75-90% of the body until explicitly expanded.
 */
export default function LongReplyFold({
  authorKind,
  body,
  documentTitles,
  focused = false,
  focusNonce = null,
  isRecentMessage = false,
  mentionEveryone = false,
  mentions,
  messageId = "",
  onOpenActor,
  onOpenDocument,
  onOpenUrl,
  segments,
  streaming = false,
}: LongReplyFoldProps) {
  const t = useT();
  const containerRef = useRef<HTMLDivElement>(null);
  const split = useMemo(
    () => splitLongReplyPreview(body, { isRecentMessage }),
    [body, isRecentMessage],
  );

  const [expanded, setExpanded] = useState(Boolean(focused));
  const [prevMessageId, setPrevMessageId] = useState(messageId);
  const [prevFocused, setPrevFocused] = useState(Boolean(focused));
  const [prevFocusNonce, setPrevFocusNonce] = useState(focusNonce);

  if (messageId !== prevMessageId) {
    setPrevMessageId(messageId);
    setPrevFocused(Boolean(focused));
    setPrevFocusNonce(focusNonce);
    setExpanded(Boolean(focused));
  } else if (
    Boolean(focused) !== prevFocused ||
    focusNonce !== prevFocusNonce
  ) {
    setPrevFocused(Boolean(focused));
    setPrevFocusNonce(focusNonce);
    if (focused) {
      setExpanded(true);
    }
  }

  if (!split.folded) {
    return (
      <MessageMarkdown
        authorKind={authorKind}
        body={body}
        documentTitles={documentTitles}
        mentionEveryone={mentionEveryone}
        mentions={mentions}
        onOpenActor={onOpenActor}
        onOpenDocument={onOpenDocument}
        onOpenUrl={onOpenUrl}
        segments={segments}
        streaming={streaming}
      />
    );
  }

  const isExpanded = expanded || focused;
  const formattedCount = split.totalChars.toLocaleString(formatLocale());

  const handleCollapse = () => {
    const node = containerRef.current;
    const topBeforeCollapse = node?.getBoundingClientRect().top ?? 0;
    setExpanded(false);
    if (node && topBeforeCollapse < 0 && typeof window !== "undefined") {
      window.requestAnimationFrame(() => {
        node.scrollIntoView({ block: "nearest" });
      });
    }
  };

  if (isExpanded) {
    return (
      <div data-long-reply-fold="expanded" ref={containerRef}>
        <MessageMarkdown
          authorKind={authorKind}
          body={body}
          documentTitles={documentTitles}
          mentionEveryone={mentionEveryone}
          mentions={mentions}
          onOpenActor={onOpenActor}
          onOpenDocument={onOpenDocument}
          onOpenUrl={onOpenUrl}
          segments={segments}
          streaming={streaming}
        />
        <div className="mt-2 flex items-center">
          <button
            aria-expanded={true}
            className="inline-flex cursor-pointer items-center gap-1.5 rounded-md border border-app-border bg-app-surface-soft px-2.5 py-1 text-xs font-medium text-app-muted transition-colors hover:bg-app-surface hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            data-testid="long-reply-collapse-btn"
            onClick={handleCollapse}
            type="button"
          >
            <Icon icon={ArrowUp01Icon} size={13} />
            <span>{t(k5MemoryDraftMessages.collapseLongReply)}</span>
          </button>
        </div>
      </div>
    );
  }

  return (
    <div
      aria-label={t(k5MemoryDraftMessages.longReplyPreviewLabel)}
      data-long-reply-fold="collapsed"
      ref={containerRef}
    >
      <div className="relative">
        <MessageMarkdown
          authorKind={authorKind}
          body={split.previewBody}
          documentTitles={documentTitles}
          mentionEveryone={mentionEveryone}
          mentions={mentions}
          onOpenActor={onOpenActor}
          onOpenDocument={onOpenDocument}
          onOpenUrl={onOpenUrl}
          streaming={false}
        />
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-x-0 bottom-0 h-14 bg-gradient-to-t from-card via-card/80 to-transparent"
        />
      </div>
      <div className="mt-2 flex items-center">
        <button
          aria-expanded={false}
          className="inline-flex cursor-pointer items-center gap-1.5 rounded-md border border-app-border bg-app-surface-soft px-2.5 py-1 text-xs font-medium text-app-ink transition-colors hover:bg-app-surface focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          data-testid="long-reply-expand-btn"
          onClick={() => setExpanded(true)}
          type="button"
        >
          <Icon icon={ArrowDown01Icon} size={13} />
          <span>
            {t(k5MemoryDraftMessages.expandLongReply, {
              count: formattedCount,
            })}
          </span>
        </button>
      </div>
    </div>
  );
}
