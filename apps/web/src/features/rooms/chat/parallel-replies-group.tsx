import "@/app/room-chat-surface.css";
import { type ReactNode, useMemo, useState } from "react";

import type { TeamHubMessage } from "@/features/teamhub/teamhub-types";
import { useT } from "@/i18n/use-translation";

import { knownRoomMessageCard } from "../cards/room-message-card";
import { chatMessages } from "./chat.messages";
import { messageBodyBlocks } from "./message-body-blocks";

export interface ParallelReplyItem {
  readonly authorId: string;
  readonly authorName: string;
  readonly message: TeamHubMessage;
  readonly node: ReactNode;
}

export type ParallelRepliesLayoutMode = "columns" | "stacked";

/**
 * Interactive cards, delivery cards, live HTML fragments, and meeting notes
 * need full-column width and default to a correlated vertical stack rather
 * than a 2-column split.
 */
export function isWideParallelMessage(message: TeamHubMessage): boolean {
  if (knownRoomMessageCard(message.card) || message.card_title) {
    return true;
  }
  return messageBodyBlocks(message.segments).some(
    (block) => block.kind === "html_fragment" || block.kind === "meeting_notes",
  );
}

/**
 * Container-adaptive group for parallel Agent replies:
 * - Narrow/medium chat columns (< 880px via CSS @container) always degrade to a
 *   correlated vertical stack with a 2px left guide rail.
 * - Wide chat columns (>= 880px) render 2-reply text groups as side-by-side
 *   cards with a compact top header (and an optional Side-by-side / Stacked
 *   toggle), breaking out up to 1040px without overlapping hover actions.
 * - Groups with >= 3 replies or any wide interactive card default to the
 *   correlated vertical stack (with Agent filter pills when >= 3).
 */
export function ParallelRepliesGroup({
  ariaLabel,
  items,
  kind,
  parentId,
}: {
  ariaLabel?: string;
  items: readonly ParallelReplyItem[];
  kind: "paired-answers" | "same-moment";
  parentId?: string;
}) {
  const t = useT();
  const hasWideCard = useMemo(
    () => items.some((item) => isWideParallelMessage(item.message)),
    [items],
  );
  const supportsColumns = items.length === 2 && !hasWideCard;
  const [layoutOverride, setLayoutOverride] =
    useState<ParallelRepliesLayoutMode | null>(null);
  const [selectedAuthorId, setSelectedAuthorId] = useState<string | null>(null);

  const layout: ParallelRepliesLayoutMode = supportsColumns
    ? (layoutOverride ?? "columns")
    : "stacked";

  const distinctAuthors = useMemo(() => {
    const seen = new Set<string>();
    const authors: Array<{ id: string; name: string }> = [];
    for (const item of items) {
      if (seen.has(item.authorId)) continue;
      seen.add(item.authorId);
      authors.push({ id: item.authorId, name: item.authorName });
    }
    return authors;
  }, [items]);

  const activeAuthorId =
    items.length >= 3 &&
    selectedAuthorId !== null &&
    distinctAuthors.some((author) => author.id === selectedAuthorId)
      ? selectedAuthorId
      : null;

  const visibleItems =
    activeAuthorId === null
      ? items
      : items.filter((item) => item.authorId === activeAuthorId);

  const headerLabel =
    kind === "same-moment"
      ? t(chatMessages.saidAtTheSameMoment)
      : t(chatMessages.parallelRepliesCount, { count: items.length });

  return (
    <div
      aria-label={ariaLabel ?? headerLabel}
      className="parallel-replies-group"
      data-paired-answers={parentId}
      data-parallel-count={items.length}
      data-parallel-kind={kind}
      data-parallel-layout={layout}
      data-parallel-wide={hasWideCard ? "true" : undefined}
      role="group"
    >
      <div className="parallel-replies-header">
        <span className="parallel-replies-label">
          <span aria-hidden="true">⇄</span>
          <span>{headerLabel}</span>
        </span>
        {supportsColumns ? (
          <div
            aria-label={t(chatMessages.parallelRepliesLayout)}
            className="parallel-replies-layout-toggle"
            role="group"
          >
            <button
              aria-pressed={layout === "columns"}
              className="parallel-replies-toggle-btn"
              data-active={layout === "columns" || undefined}
              onClick={() => setLayoutOverride("columns")}
              type="button"
            >
              {t(chatMessages.parallelRepliesSideBySide)}
            </button>
            <button
              aria-pressed={layout === "stacked"}
              className="parallel-replies-toggle-btn"
              data-active={layout === "stacked" || undefined}
              onClick={() => setLayoutOverride("stacked")}
              type="button"
            >
              {t(chatMessages.parallelRepliesStacked)}
            </button>
          </div>
        ) : null}
        {items.length >= 3 ? (
          <div
            aria-label={t(chatMessages.parallelRepliesFilterAgents)}
            className="parallel-replies-filter-bar"
            role="group"
          >
            <button
              aria-pressed={activeAuthorId === null}
              className="parallel-replies-filter-chip"
              data-active={activeAuthorId === null || undefined}
              onClick={() => setSelectedAuthorId(null)}
              type="button"
            >
              {t(chatMessages.parallelRepliesAllAgents)}
            </button>
            {distinctAuthors.map((author) => (
              <button
                aria-pressed={activeAuthorId === author.id}
                className="parallel-replies-filter-chip"
                data-active={activeAuthorId === author.id || undefined}
                key={author.id}
                onClick={() =>
                  setSelectedAuthorId((current) =>
                    current === author.id ? null : author.id,
                  )
                }
                type="button"
              >
                {author.name}
              </button>
            ))}
          </div>
        ) : null}
      </div>
      <div className="parallel-replies-items">
        {visibleItems.map((item) => (
          <div className="parallel-reply-item" key={item.message.id}>
            {item.node}
          </div>
        ))}
      </div>
    </div>
  );
}
