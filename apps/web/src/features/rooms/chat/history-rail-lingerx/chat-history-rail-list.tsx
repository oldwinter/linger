import { Attachment01Icon, Image01Icon } from "@hugeicons/core-free-icons";
import {
  Fragment,
  memo,
  type RefObject,
  type WheelEvent as ReactWheelEvent,
} from "react";

import { Icon } from "@/components/ui/icon";
import type { Translation } from "@/i18n/language";
import { cn } from "@/lib/cn";

import { chatHistoryRailMessages as m } from "./chat-history-rail.messages";
import {
  formatPromptRelativeTime,
  type PromptHistoryEntry,
  splitHighlightedSegments,
} from "./prompt-projection";

interface HistoryRailListProps {
  readonly activeInViewId: string | null;
  readonly effectiveHighlightedId: string | null;
  readonly filteredEntries: readonly PromptHistoryEntry[];
  readonly headingId: string;
  readonly listboxId: string;
  readonly listRef: RefObject<HTMLDivElement | null>;
  readonly nowMs: number;
  readonly onHighlightChange: (messageId: string) => void;
  readonly onSelectEntry: (messageId: string) => void;
  readonly onWheel: (event: ReactWheelEvent<HTMLDivElement>) => void;
  readonly query: string;
  readonly translation: Translation;
}

function PromptPreviewText({
  preview,
  query,
}: {
  readonly preview: string;
  readonly query: string;
}) {
  const segments = splitHighlightedSegments(preview, query);
  return (
    <>
      {segments.map((segment, index) =>
        segment.matched ? (
          <mark
            className="rounded-sm bg-(--app-comment-highlight)/25 px-px text-foreground"
            key={index}
          >
            {segment.text}
          </mark>
        ) : (
          <Fragment key={index}>{segment.text}</Fragment>
        ),
      )}
    </>
  );
}

/**
 * Scrollable prompt list shared by the desktop popover and mobile bottom sheet.
 * Each item is a real semantic `<button type="button">` so keyboard Tab + Enter
 * activates the focused row directly without conflicting with search-input Enter.
 */
export const HistoryRailList = memo(function HistoryRailList({
  activeInViewId,
  effectiveHighlightedId,
  filteredEntries,
  headingId,
  listboxId,
  listRef,
  nowMs,
  onHighlightChange,
  onSelectEntry,
  onWheel,
  query,
  translation,
}: HistoryRailListProps) {
  const { t } = translation;
  return (
    <div
      aria-labelledby={headingId}
      className="workspace-scrollbar min-h-0 flex-1 overflow-y-auto overscroll-contain px-1.5 pb-2"
      id={listboxId}
      onWheel={onWheel}
      ref={listRef}
      role="listbox"
    >
      {filteredEntries.length === 0 ? (
        <div
          className="flex flex-col items-center justify-center gap-1 px-3 py-6 text-center"
          data-testid="chat-history-rail-empty"
        >
          <p className="text-xs font-medium text-foreground">
            {t(m.emptyMatches)}
          </p>
          <p className="text-2xs text-muted-foreground">
            {t(m.emptyMatchesHint)}
          </p>
        </div>
      ) : (
        <div className="flex flex-col gap-0.5">
          {filteredEntries.map((entry) => {
            const isHighlighted = entry.id === effectiveHighlightedId;
            const isInView = entry.id === activeInViewId;
            const relativeTime = isHighlighted
              ? formatPromptRelativeTime(entry.createdAt, nowMs, translation)
              : "";
            return (
              <button
                aria-label={t(m.jumpToPromptAria, {
                  index: entry.index,
                  preview: entry.preview,
                })}
                aria-selected={isHighlighted}
                className={cn(
                  "group flex w-full items-start gap-2 rounded-lg px-2 py-1.5 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none",
                  isHighlighted
                    ? "bg-accent text-foreground"
                    : "text-foreground/85 hover:bg-accent/70 hover:text-foreground",
                )}
                data-active-in-view={isInView}
                data-highlighted={isHighlighted}
                data-prompt-id={entry.id}
                id={`${listboxId}-opt-${entry.id}`}
                key={entry.id}
                onClick={() => onSelectEntry(entry.id)}
                onFocus={() => onHighlightChange(entry.id)}
                onMouseEnter={() => onHighlightChange(entry.id)}
                role="option"
                type="button"
              >
                <span className="mt-1 flex w-4 shrink-0 items-center justify-center">
                  {isInView ? (
                    <span
                      aria-label={t(m.currentInViewLabel)}
                      className="size-1.5 rounded-full bg-foreground/80"
                      data-testid="chat-history-rail-in-view-dot"
                    />
                  ) : (
                    <span className="text-2xs leading-none text-muted-foreground tabular-nums">
                      {entry.index}
                    </span>
                  )}
                </span>

                <span className="min-w-0 flex-1">
                  <span className="flex items-start justify-between gap-2">
                    <span className="line-clamp-2 min-w-0 flex-1 text-xs leading-5 break-words">
                      {entry.kind === "image" ? (
                        <Icon
                          className="mr-1 inline-block align-[-2px] text-muted-foreground"
                          icon={Image01Icon}
                          size={12}
                        />
                      ) : entry.kind === "attachment" ? (
                        <Icon
                          className="mr-1 inline-block align-[-2px] text-muted-foreground"
                          icon={Attachment01Icon}
                          size={12}
                        />
                      ) : null}
                      <PromptPreviewText
                        preview={entry.preview}
                        query={query}
                      />
                    </span>
                    {relativeTime ? (
                      <time
                        className="mt-0.5 shrink-0 whitespace-nowrap text-2xs text-muted-foreground tabular-nums"
                        data-testid="chat-history-rail-timestamp"
                        dateTime={entry.createdAt}
                      >
                        {relativeTime}
                      </time>
                    ) : null}
                  </span>
                </span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
});
