import { ArrowDown01Icon, ArrowUp01Icon } from "@hugeicons/core-free-icons";
import { useId, useMemo, useRef, useState } from "react";

import { Icon } from "@/components/ui/icon";
import type {
  TeamHubActorRef,
  TeamHubLocalComputer,
  TeamHubMessageDocumentSegment,
  TeamHubMessageSegment,
} from "@/features/teamhub/teamhub-types";
import { formatLocale } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";

import { MessageMarkdown } from "../message-markdown";
import { k5MemoryDraftMessages } from "./k5-memory-draft.messages";
import { splitLongReplyPreview } from "./split-long-reply";

export const LONG_REPLY_FOLD_MASK_STYLE = {
  maskImage:
    "linear-gradient(to bottom, black calc(100% - 3.5rem), transparent 100%)",
  WebkitMaskImage:
    "linear-gradient(to bottom, black calc(100% - 3.5rem), transparent 100%)",
} as const;

interface LongReplyFoldProps {
  readonly authorizationComputer?: TeamHubLocalComputer;
  readonly authorKind: "agent" | "human";
  readonly body: string;
  readonly documentTitles: Readonly<Record<string, string>>;
  readonly expanded?: boolean;
  readonly focused?: boolean;
  readonly focusNonce?: number | null;
  readonly isRecentMessage?: boolean;
  readonly mentionEveryone?: boolean;
  readonly mentions?: readonly TeamHubActorRef[];
  readonly messageId?: string;
  readonly onExpandedChange?: (expanded: boolean) => void;
  readonly onOpenActor?: (actorId: string) => void;
  readonly onOpenDocument: (document: TeamHubMessageDocumentSegment) => void;
  readonly onOpenUrl?: (url: string) => void;
  readonly segments?: readonly TeamHubMessageSegment[];
  readonly streaming?: boolean;
}

export default function LongReplyFold({
  authorizationComputer,
  authorKind,
  body,
  documentTitles,
  expanded: controlledExpanded,
  focused = false,
  focusNonce = null,
  isRecentMessage = false,
  mentionEveryone = false,
  mentions,
  messageId = "",
  onExpandedChange,
  onOpenActor,
  onOpenDocument,
  onOpenUrl,
  segments,
  streaming = false,
}: LongReplyFoldProps) {
  const t = useT();
  const contentId = useId();
  const containerRef = useRef<HTMLDivElement>(null);
  const split = useMemo(
    () => splitLongReplyPreview(body, { isRecentMessage }),
    [body, isRecentMessage],
  );

  const [internalExpanded, setInternalExpanded] = useState(Boolean(focused));
  const [prevMessageId, setPrevMessageId] = useState(messageId);
  const [prevFocused, setPrevFocused] = useState(Boolean(focused));
  const [prevFocusNonce, setPrevFocusNonce] = useState(focusNonce);

  if (controlledExpanded === undefined) {
    if (messageId !== prevMessageId) {
      setPrevMessageId(messageId);
      setPrevFocused(Boolean(focused));
      setPrevFocusNonce(focusNonce);
      setInternalExpanded(Boolean(focused));
    } else if (
      Boolean(focused) !== prevFocused ||
      focusNonce !== prevFocusNonce
    ) {
      setPrevFocused(Boolean(focused));
      setPrevFocusNonce(focusNonce);
      if (focused) {
        setInternalExpanded(true);
      }
    }
  }

  if (!split.folded) {
    return (
      <MessageMarkdown
        authorizationComputer={authorizationComputer}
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

  const isExpanded = controlledExpanded ?? internalExpanded;
  const formattedCount = split.totalChars.toLocaleString(formatLocale());

  const updateExpanded = (nextExpanded: boolean) => {
    if (onExpandedChange) {
      onExpandedChange(nextExpanded);
    } else {
      setInternalExpanded(nextExpanded);
    }
  };

  const handleToggle = () => {
    if (isExpanded) {
      const node = containerRef.current;
      const topBeforeCollapse = node?.getBoundingClientRect().top ?? 0;
      updateExpanded(false);
      if (node && topBeforeCollapse < 0 && typeof window !== "undefined") {
        window.requestAnimationFrame(() => {
          node.scrollIntoView({ block: "nearest" });
        });
      }
    } else {
      updateExpanded(true);
    }
  };

  return (
    <div
      data-long-reply-fold={isExpanded ? "expanded" : "collapsed"}
      ref={containerRef}
    >
      <div
        aria-label={t(
          isExpanded
            ? k5MemoryDraftMessages.longReplyContentLabel
            : k5MemoryDraftMessages.longReplyPreviewLabel,
        )}
        data-long-reply-mask={isExpanded ? undefined : "alpha"}
        id={contentId}
        role="region"
        style={isExpanded ? undefined : LONG_REPLY_FOLD_MASK_STYLE}
      >
        <MessageMarkdown
          authorizationComputer={authorizationComputer}
          authorKind={authorKind}
          body={isExpanded ? body : split.previewBody}
          documentTitles={documentTitles}
          mentionEveryone={mentionEveryone}
          mentions={mentions}
          onOpenActor={onOpenActor}
          onOpenDocument={onOpenDocument}
          onOpenUrl={onOpenUrl}
          segments={isExpanded ? segments : undefined}
          streaming={streaming}
        />
      </div>
      <div className="mt-2 flex items-center">
        <button
          aria-controls={contentId}
          aria-expanded={isExpanded}
          className={
            isExpanded
              ? "inline-flex cursor-pointer items-center gap-1.5 rounded-md border border-app-border bg-app-surface-soft px-2.5 py-1 text-xs font-medium text-app-muted transition-colors hover:bg-app-surface hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              : "inline-flex cursor-pointer items-center gap-1.5 rounded-md border border-app-border bg-app-surface-soft px-2.5 py-1 text-xs font-medium text-app-ink transition-colors hover:bg-app-surface focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          }
          data-testid={
            isExpanded ? "long-reply-collapse-btn" : "long-reply-expand-btn"
          }
          onClick={handleToggle}
          type="button"
        >
          <Icon icon={isExpanded ? ArrowUp01Icon : ArrowDown01Icon} size={13} />
          <span>
            {isExpanded
              ? t(k5MemoryDraftMessages.collapseLongReply)
              : t(k5MemoryDraftMessages.expandLongReply, {
                  count: formattedCount,
                })}
          </span>
        </button>
      </div>
    </div>
  );
}
