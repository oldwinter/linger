import { BookmarkAdd01Icon } from "@hugeicons/core-free-icons";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import {
  type FormEvent,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { Select, SelectItem } from "@/components/ui/select";
import { showToast } from "@/components/ui/toast-store";
import { readVisibleQuote } from "@/features/rooms/documents/document-voice-selection-control";
import { TeamHubError } from "@/features/teamhub/teamhub-client";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";

import { saveSnippetToHelperMemory } from "./helper-contract";
import {
  filterAuthorizedHandoffTargets,
  type HelperProfileSummary,
} from "./helper-model";
import { helpersMessages as m } from "./helpers.messages";

export interface HelperSnippetDraft {
  readonly initialTopic?: string;
  readonly content: string;
  readonly sourceLabel: string;
}

/**
 * Dialog that saves a user-authored note or selected conversation snippet into
 * an explicitly chosen authorized active helper's materials.
 */
export function HelperSaveSnippetDialog({
  defaultTargetActorId,
  draft,
  helpers,
  onClose,
  tenantId,
}: {
  readonly defaultTargetActorId?: string;
  readonly draft: HelperSnippetDraft;
  readonly helpers: readonly HelperProfileSummary[];
  readonly onClose: () => void;
  readonly tenantId: string;
}) {
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const t = useT();
  const formId = useId();

  const writableHelpers = useMemo(
    () => filterAuthorizedHandoffTargets(helpers),
    [helpers],
  );
  const [topic, setTopic] = useState(() => draft.initialTopic ?? "");
  const [content, setContent] = useState(() => draft.content);
  const [targetActorId, setTargetActorId] = useState(() => {
    if (
      defaultTargetActorId &&
      writableHelpers.some((item) => item.actorId === defaultTargetActorId)
    ) {
      return defaultTargetActorId;
    }
    return (
      writableHelpers.find((item) => item.purpose === "reference")?.actorId ??
      writableHelpers[0]?.actorId ??
      ""
    );
  });

  const targetHelper = writableHelpers.find(
    (item) => item.actorId === targetActorId,
  );

  const saveMutation = useMutation({
    mutationFn: () => {
      if (!targetHelper) {
        throw new Error(t(m.saveSnippetNoTarget));
      }
      return saveSnippetToHelperMemory(client, queryClient, {
        content: content.trim(),
        sourceLabel: draft.sourceLabel,
        targetAgentActorId: targetHelper.actorId,
        tenantId,
        topic: topic.trim(),
      });
    },
    onSuccess: () => {
      if (targetHelper) {
        showToast({
          message: t(m.saveSnippetSuccess, { target: targetHelper.name }),
          tone: "success",
        });
      }
      onClose();
    },
  });

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canSubmit || saveMutation.isPending) return;
    saveMutation.mutate();
  }

  const canSubmit =
    topic.trim().length > 0 &&
    content.trim().length > 0 &&
    Boolean(targetHelper);

  return (
    <ModalDialog
      onClose={() => {
        if (!saveMutation.isPending) onClose();
      }}
      size="sm"
      title={t(m.saveSnippetDialogTitle)}
      footer={
        <>
          <Button
            disabled={saveMutation.isPending}
            onClick={onClose}
            tone="ghost"
            type="button"
          >
            {t(commonMessages.cancel)}
          </Button>
          <Button
            disabled={!canSubmit}
            form={formId}
            loading={saveMutation.isPending}
            tone="primary"
            type="submit"
          >
            {t(m.saveSnippetSubmit)}
          </Button>
        </>
      }
    >
      <form
        className="space-y-4 px-5 py-4"
        data-testid="helper-save-snippet-dialog"
        id={formId}
        onSubmit={handleSubmit}
      >
        <label className="block space-y-1.5">
          <span className="block text-xs font-medium text-app-ink">
            {t(m.saveSnippetTopicLabel)}
          </span>
          <input
            className="w-full rounded-xl border border-input bg-card px-3 py-2 text-sm text-foreground placeholder:text-app-placeholder focus-visible:border-app-field-focus focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            maxLength={80}
            onChange={(event) => setTopic(event.target.value)}
            placeholder={t(m.saveSnippetTopicPlaceholder)}
            type="text"
            value={topic}
          />
        </label>

        <label className="block space-y-1.5">
          <span className="block text-xs font-medium text-app-ink">
            {t(m.saveSnippetContentLabel)}
          </span>
          <textarea
            className="w-full resize-none rounded-xl border border-input bg-card px-3 py-2 text-sm leading-6 text-foreground placeholder:text-app-placeholder focus-visible:border-app-field-focus focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            maxLength={1200}
            onChange={(event) => setContent(event.target.value)}
            placeholder={t(m.saveSnippetContentPlaceholder)}
            rows={4}
            value={content}
          />
        </label>

        {writableHelpers.length > 0 ? (
          <div className="space-y-1.5">
            <span className="block text-xs font-medium text-app-ink">
              {t(m.saveSnippetTargetLabel)}
            </span>
            <Select
              aria-label={t(m.saveSnippetTargetLabel)}
              onValueChange={setTargetActorId}
              value={targetActorId}
            >
              {writableHelpers.map((helper) => (
                <SelectItem key={helper.actorId} value={helper.actorId}>
                  {helper.name}
                </SelectItem>
              ))}
            </Select>
          </div>
        ) : (
          <p className="text-xs text-app-muted" role="status">
            {t(m.saveSnippetNoTarget)}
          </p>
        )}

        {draft.sourceLabel ? (
          <p className="text-2xs text-app-muted">
            {t(m.saveSnippetSourceLabel, { source: draft.sourceLabel })}
          </p>
        ) : null}

        {saveMutation.error ? (
          <p className="text-xs text-app-danger" role="alert">
            {saveMutation.error instanceof TeamHubError &&
            saveMutation.error.message
              ? saveMutation.error.message
              : t(m.saveSnippetFailed)}
          </p>
        ) : null}
      </form>
    </ModalDialog>
  );
}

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

interface SnippetPlacement {
  readonly top: number;
  readonly left: number;
}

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
  onSaveSelection,
  root,
}: {
  readonly enabled?: boolean;
  readonly onSaveSelection: (draft: HelperSnippetDraft) => void;
  readonly root: HTMLElement | null;
}) {
  const t = useT();
  const [selection, setSelection] = useState<SelectedChatSnippet | null>(null);
  const [placement, setPlacement] = useState<SnippetPlacement | null>(null);
  const selectedKey = useRef<string | undefined>(undefined);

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

  useEffect(() => {
    if (!selection || !root) {
      setPlacement(null);
      return;
    }
    const view = root.ownerDocument.defaultView;
    const place = () => setPlacement(placementFor(selection.range, root));
    place();
    root.addEventListener("scroll", place, { passive: true });
    view?.addEventListener("resize", place);
    return () => {
      root.removeEventListener("scroll", place);
      view?.removeEventListener("resize", place);
    };
  }, [root, selection]);

  if (!enabled || !selection || !root || !placement) return null;

  return createPortal(
    <div
      aria-label={t(m.saveSnippetAction)}
      className="fixed z-50"
      data-helper-snippet-selection-control=""
      role="group"
      style={{ left: placement.left, top: placement.top }}
    >
      <Button
        className="shadow-md"
        onClick={() => {
          const quote = selection.quote;
          const author = selection.author;
          selectedKey.current = undefined;
          setSelection(null);
          onSaveSelection({
            content: quote,
            initialTopic: quote.slice(0, 36).trim(),
            sourceLabel: author,
          });
        }}
        onMouseDown={(event) => event.preventDefault()}
        size="compact"
        tone="secondary"
        type="button"
      >
        <Icon icon={BookmarkAdd01Icon} size={14} />
        {t(m.saveSnippetFloatingButton)}
      </Button>
    </div>,
    root.ownerDocument.body,
  );
}

function placementFor(
  range: Range,
  root: HTMLElement,
): SnippetPlacement | null {
  const rect = range.getBoundingClientRect();
  const bounds = root.getBoundingClientRect();
  if (rect.bottom < bounds.top || rect.top > bounds.bottom) return null;
  const view = root.ownerDocument.defaultView;
  const width = view?.innerWidth ?? Infinity;
  const height = view?.innerHeight ?? Infinity;
  return {
    left: Math.max(8, Math.min(rect.left, width - 160)),
    top: Math.min(rect.bottom + 6, height - 42),
  };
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
