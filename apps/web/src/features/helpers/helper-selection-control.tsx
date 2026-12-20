import { NoteEditIcon } from "@hugeicons/core-free-icons";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { Icon } from "@/components/ui/icon";
import {
  computeSelectionPopoverPlacement,
  readMeasuredPopoverSize,
  sameSelectionPopoverPlacement,
  SELECTION_POPOVER_BUTTON_CLASS,
  SELECTION_POPOVER_ICON_CLASS,
  SELECTION_POPOVER_LAYER_CLASS,
  SELECTION_POPOVER_SURFACE_CLASS,
  type SelectionPopoverPlacement,
} from "@/features/rooms/chat/selection-popover-placement";
import { readVisibleQuote } from "@/features/rooms/documents/document-voice-selection-control";
import { useT } from "@/i18n/use-translation";

import { helperChatMsg as cm } from "./chat.messages";
import { decisionDraftMessages as dm } from "./decision-drafts/decision-draft.messages";
import type { DecisionSelectionInput } from "./decision-drafts/decision-draft-model";
import { helpersMessages as m } from "./helpers.messages";

export interface HelperSnippetDraft {
  readonly initialTopic?: string;
  readonly content: string;
  readonly sourceLabel: string;
  readonly sourceRoomId?: string;
  readonly sourceMessageId?: string;
}

export type DecisionDraftSelection = DecisionSelectionInput;

const SNIPPET_CONTROL_SELECTOR = "[data-helper-snippet-selection-control]";
const EXCLUDED_CONTENT = [
  "input",
  "textarea",
  "select",
  "[role=toolbar]",
  "[role=dialog]",
  "[data-message-voice-selection-control]",
  SNIPPET_CONTROL_SELECTOR,
].join(",");

interface SelectedChatSnippet {
  readonly author: string;
  readonly messageId: string;
  readonly quote: string;
  readonly range: Range;
}

/**
 * Observes text selection inside Room timeline messages and offers a quiet,
 * Raycast-styled floating button to save the selected snippet to a helper.
 * Yields automatically when disabled (e.g., archived room or active voice selection).
 */
export function HelperMessageSelectionControl({
  enabled = true,
  onCreateDecisionDraft,
  onSaveSelection,
  roomId,
  root,
}: {
  readonly enabled?: boolean;
  readonly onCreateDecisionDraft?: (draft: DecisionDraftSelection) => void;
  readonly onSaveSelection?: (draft: HelperSnippetDraft) => void;
  readonly roomId?: string;
  readonly root: HTMLElement | null;
}) {
  const t = useT();
  const [selection, setSelection] = useState<SelectedChatSnippet | null>(null);
  const [placement, setPlacement] = useState<SelectionPopoverPlacement | null>(
    null,
  );
  const selectedKey = useRef<string | undefined>(undefined);
  const popoverRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!enabled || !root) {
      selectedKey.current = undefined;
      setSelection(null);
      return;
    }
    const ownerDocument = root.ownerDocument;
    let dragging = false;

    const update = (event?: Event) => {
      if (
        event?.target instanceof Element &&
        event.target.closest(SNIPPET_CONTROL_SELECTOR)
      ) {
        return;
      }
      const browserSelection = ownerDocument.getSelection();
      const range =
        browserSelection?.rangeCount === 1 && !browserSelection.isCollapsed
          ? browserSelection.getRangeAt(0)
          : undefined;
      const quote = range ? readMessageQuote(root, range) : undefined;
      const message = range ? messageOf(range.startContainer, root) : undefined;
      const key = quote && message ? `${message.id}\u0000${quote}` : undefined;
      if (key === selectedKey.current) return;
      selectedKey.current = key;
      setSelection(
        quote && range && message
          ? {
              author: message.author,
              messageId: message.id,
              quote,
              range: range.cloneRange(),
            }
          : null,
      );
    };

    const press = () => {
      dragging = true;
    };
    const release = (event: Event) => {
      if (!dragging) return;
      dragging = false;
      update(event);
    };
    const change = (event: Event) => {
      if (!dragging) update(event);
    };

    root.addEventListener("mousedown", press);
    root.addEventListener("touchstart", press);
    root.addEventListener("keyup", update);
    ownerDocument.addEventListener("mouseup", release);
    ownerDocument.addEventListener("touchend", release);
    ownerDocument.addEventListener("selectionchange", change);

    return () => {
      root.removeEventListener("mousedown", press);
      root.removeEventListener("touchstart", press);
      root.removeEventListener("keyup", update);
      ownerDocument.removeEventListener("mouseup", release);
      ownerDocument.removeEventListener("touchend", release);
      ownerDocument.removeEventListener("selectionchange", change);
    };
  }, [enabled, root]);

  useLayoutEffect(() => {
    if (!enabled || !selection || !root) {
      setPlacement(null);
      return;
    }
    const view = root.ownerDocument.defaultView;
    const visualViewport = view?.visualViewport;
    const place = () => {
      const next = computeSelectionPopoverPlacement({
        popoverSize: readMeasuredPopoverSize(popoverRef.current),
        range: selection.range,
        root,
      });
      setPlacement((prev) =>
        sameSelectionPopoverPlacement(prev, next) ? prev : next,
      );
    };
    place();
    root.addEventListener("scroll", place, { passive: true });
    view?.addEventListener("resize", place);
    visualViewport?.addEventListener("resize", place);
    visualViewport?.addEventListener("scroll", place);
    return () => {
      root.removeEventListener("scroll", place);
      view?.removeEventListener("resize", place);
      visualViewport?.removeEventListener("resize", place);
      visualViewport?.removeEventListener("scroll", place);
    };
  }, [enabled, root, selection]);

  const hasPlacement = placement !== null;
  useLayoutEffect(() => {
    if (!enabled || !selection || !root || !hasPlacement) return;
    const next = computeSelectionPopoverPlacement({
      popoverSize: readMeasuredPopoverSize(popoverRef.current),
      range: selection.range,
      root,
    });
    setPlacement((prev) =>
      sameSelectionPopoverPlacement(prev, next) ? prev : next,
    );
  }, [enabled, hasPlacement, root, selection]);

  if (!enabled || !selection || !root || !placement) return null;

  const selectionDraft = {
    content: selection.quote,
    sourceLabel: selection.author,
    sourceMessageId: selection.messageId,
    sourceRoomId: roomId,
  } satisfies DecisionDraftSelection;

  return createPortal(
    <div
      aria-label={
        onCreateDecisionDraft ? t(dm.selectionActions) : t(cm.saveSnippetAction)
      }
      className={`${SELECTION_POPOVER_LAYER_CLASS} ${SELECTION_POPOVER_SURFACE_CLASS}`}
      data-helper-snippet-selection-control=""
      data-placement={placement.side}
      ref={popoverRef}
      role="group"
      style={{ left: placement.left, top: placement.top }}
    >
      {onSaveSelection ? (
        <button
          className={SELECTION_POPOVER_BUTTON_CLASS}
          onClick={() => {
            const quote = selection.quote;
            const author = selection.author;
            const messageId = selection.messageId;
            selectedKey.current = undefined;
            setSelection(null);
            onSaveSelection({
              content: quote,
              initialTopic: quote.slice(0, 36).trim(),
              sourceLabel: author,
              sourceMessageId: messageId,
              sourceRoomId: roomId,
            });
          }}
          onMouseDown={(event) => event.preventDefault()}
          type="button"
        >
          <Icon
            className={SELECTION_POPOVER_ICON_CLASS}
            icon={NoteEditIcon}
            size={14}
          />
          {t(m.saveSnippetFloatingButton)}
        </button>
      ) : null}
      {onCreateDecisionDraft ? (
        <button
          className={SELECTION_POPOVER_BUTTON_CLASS}
          onClick={() => {
            selectedKey.current = undefined;
            setSelection(null);
            onCreateDecisionDraft(selectionDraft);
          }}
          onMouseDown={(event) => event.preventDefault()}
          type="button"
        >
          <Icon
            className={SELECTION_POPOVER_ICON_CLASS}
            icon={NoteEditIcon}
            size={14}
          />
          {t(dm.buildAction)}
        </button>
      ) : null}
    </div>,
    root.ownerDocument.body,
  );
}

function readMessageQuote(root: HTMLElement, range: Range) {
  return readVisibleQuote(root, range, messageBody, EXCLUDED_CONTENT);
}

function messageBody(element: Element, root: HTMLElement) {
  const body = element.closest("article[data-message-id] .message-row-body");
  return body && root.contains(body) ? body : undefined;
}

function messageOf(node: Node, root: HTMLElement) {
  const element = node instanceof Element ? node : node.parentElement;
  const article = element?.closest<HTMLElement>("article[data-message-id]");
  const id = article?.dataset.messageId;
  if (!article || !id || !root.contains(article)) return undefined;
  return { id, author: article.dataset.messageAuthor?.trim() || "Chat" };
}
