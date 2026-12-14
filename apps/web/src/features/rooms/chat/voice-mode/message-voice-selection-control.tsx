import { QuoteDownIcon } from "@hugeicons/core-free-icons";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Icon } from "@/components/ui/icon";
import { createPortal } from "react-dom";

import {
  computeSelectionPopoverPlacement,
  readMeasuredPopoverSize,
  sameSelectionPopoverPlacement,
  SELECTION_POPOVER_BUTTON_CLASS,
  SELECTION_POPOVER_LAYER_CLASS,
  SELECTION_POPOVER_SURFACE_CLASS,
  type SelectionPopoverPlacement,
} from "../selection-popover-placement";
import { readVisibleQuote } from "../../documents/document-voice-selection-control";
import { useOptionalVoiceMaterials } from "./voice-materials-context";
import { useT } from "@/i18n/use-translation";
import { voiceChatMessages as m } from "./voice-chat.messages";

const controlSelector = "[data-message-voice-selection-control]";
// Mentions and Document links are part of a Message body and may be quoted.
const excludedContent = [
  "input",
  "textarea",
  "select",
  "[role=toolbar]",
  "[role=dialog]",
  controlSelector,
].join(",");

interface SelectedMessageQuote {
  messageId: string;
  author: string;
  range: Range;
  quote: string;
}

/** Offers a text selection inside one Room Message as voice material. */
export function MessageVoiceSelectionControl({
  root,
}: {
  root: HTMLElement | null;
}) {
  const t = useT();
  const materials = useOptionalVoiceMaterials();
  const enabled = materials?.voiceModeEntered === true;
  const [selection, setSelection] = useState<SelectedMessageQuote | null>(null);
  const [failed, setFailed] = useState(false);
  const [placement, setPlacement] = useState<SelectionPopoverPlacement | null>(
    null,
  );
  const selectedKey = useRef<string | undefined>(undefined);
  const popoverRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!enabled || !root) return;
    const ownerDocument = root.ownerDocument;
    // A drag fires selectionchange continuously; reading it mid-drag would
    // re-render on every pointer move. Settle the selection on release.
    let dragging = false;
    const update = (event?: Event) => {
      if (
        event?.target instanceof Element &&
        event.target.closest(controlSelector)
      )
        return;
      const browserSelection = ownerDocument.getSelection();
      const range =
        browserSelection?.rangeCount === 1 && !browserSelection.isCollapsed
          ? browserSelection.getRangeAt(0)
          : undefined;
      const quote = range ? readMessageQuote(root, range) : undefined;
      const message = range ? messageOf(range.startContainer, root) : undefined;
      const key = quote && message ? `${message.id}\u0000${quote}` : undefined;
      // An unchanged selection keeps its state and does not re-render.
      if (key === selectedKey.current) return;
      selectedKey.current = key;
      setFailed(false);
      setSelection(
        quote && range && message
          ? {
              messageId: message.id,
              author: message.author,
              range: range.cloneRange(),
              quote,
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
    // Release may happen outside the timeline when a drag leaves it.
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

  // Follow the selected text while the timeline scrolls or the window resizes.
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
  }, [enabled, failed, hasPlacement, root, selection]);

  if (!materials || !selection || !root || !placement) return null;

  const addSelection = () => {
    // Revalidate at the action boundary: the Message may have been replaced,
    // hidden or scrolled out of the timeline since selectionchange.
    if (readMessageQuote(root, selection.range) !== selection.quote) {
      selectedKey.current = undefined;
      setSelection(null);
      return;
    }
    if (
      materials.addSelection({
        messageId: selection.messageId,
        title: selection.author,
        quote: selection.quote,
      })
    ) {
      selectedKey.current = undefined;
      setSelection(null);
      setFailed(false);
    } else setFailed(true);
  };

  // A fixed, portaled opaque pill floating above the selection (flipping below
  // near the top edge): it never resizes the timeline or bleeds over body text.
  return createPortal(
    <div
      className={`${SELECTION_POPOVER_LAYER_CLASS} flex flex-col items-start gap-1`}
      data-message-voice-selection-control
      data-placement={placement.side}
      ref={popoverRef}
      role="group"
      aria-label={t(m.messageSelection)}
      style={{ top: placement.top, left: placement.left }}
    >
      <div className={SELECTION_POPOVER_SURFACE_CLASS}>
        <button
          className={SELECTION_POPOVER_BUTTON_CLASS}
          onClick={addSelection}
          onMouseDown={(event) => event.preventDefault()}
          type="button"
        >
          <Icon
            className="shrink-0 text-muted-foreground transition-colors group-hover:text-foreground"
            icon={QuoteDownIcon}
            size={14}
          />
          {t(m.addToVoice)}
        </button>
      </div>
      {failed ? (
        <p
          className="max-w-64 rounded-lg border border-app-danger-border bg-popover px-2.5 py-1 text-xs text-app-danger shadow-lg"
          role="alert"
        >
          {materials.error || t(m.addFailed)}
        </p>
      ) : null}
    </div>,
    root.ownerDocument.body,
  );
}

function readMessageQuote(root: HTMLElement, range: Range) {
  return readVisibleQuote(root, range, messageBody, excludedContent);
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
  return { id, author: article.dataset.messageAuthor?.trim() || "a member" };
}
