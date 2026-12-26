import {
  type ForwardedRef,
  type RefObject,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
} from "react";

import {
  clampComposerCustomHeight,
  computeMaxComposerHeight,
} from "./chat-ux-lingerx/chat-ux-preferences";
import type { MessageComposerHandle } from "./message-composer";
import { translate } from "@/i18n/language";
import { chatMessages } from "./chat.messages";
import type { ComposerAttachments } from "./use-composer-attachments";
import type { ComposerDraft } from "./use-composer-draft";
import type { ComposerPicker } from "./use-composer-picker";
import type {
  ComposerBlockQuote,
  ComposerQuoteReply,
} from "./use-composer-quote-reply";
import type { ComposerReferenceInsertion } from "./use-composer-reference-insertion";
import { useVoiceModeTextareaLayout } from "./voice-mode/use-voice-mode-textarea-layout";

const maximumComposerHeight = 400;

export interface ComposerTextareaInput {
  blockQuote: ComposerBlockQuote;
  submitDraft?: () => Promise<void>;
  attachments: ComposerAttachments;
  customHeight?: number | null;
  draft: ComposerDraft;
  insertion: ComposerReferenceInsertion;
  picker: ComposerPicker;
  quoteReply: ComposerQuoteReply;
  ref: ForwardedRef<MessageComposerHandle>;
  voiceModeEntered: boolean;
}

/** Exposes the composer handle and keeps the editor's size and caret in sync. */
export function useComposerTextarea({
  blockQuote,
  submitDraft,
  attachments: {
    addFiles,
    attachmentIntentKeyRef,
    canAcceptFiles,
    replaceAttachment,
    setAttachmentError,
    updateSelectedFiles,
  },
  customHeight = null,
  draft: {
    body,
    bodyRef,
    highlightContentRef,
    pendingCaretRef,
    selectedDocumentsRef,
    selectedMentionsRef,
    selectedMentionTokensRef,
    selectedSkillsRef,
    setDocumentContexts,
    setMessageError,
    sheetTextareaRef,
    textareaRef,
    updateBody,
    visibleBody,
  },
  insertion: { insertEveryoneMentionAtCursor, insertMentionAtCursor },
  picker: { closePicker, rearviewComposer },
  quoteReply: { stageQuoteReply },
  ref,
  voiceModeEntered,
}: ComposerTextareaInput) {
  useImperativeHandle(ref, () => ({
    submitDraft,
    addFiles,
    canAcceptFiles,
    clearCommittedBody: (committedBody) => {
      if (body.trim() !== committedBody) return;
      updateBody("");
      setMessageError(null);
      closePicker();
      selectedMentionsRef.current = [];
      selectedMentionTokensRef.current = {};
      selectedDocumentsRef.current = [];
      selectedSkillsRef.current = [];
    },
    clearDraft: () => {
      blockQuote.remove();
      rearviewComposer.clearAttachedEntries();
      setDocumentContexts([]);
      updateBody("", []);
      setAttachmentError(null);
      setMessageError(null);
      updateSelectedFiles(() => []);
      attachmentIntentKeyRef.current = undefined;
      closePicker();
      selectedMentionsRef.current = [];
      selectedMentionTokensRef.current = {};
      selectedDocumentsRef.current = [];
      selectedSkillsRef.current = [];
    },
    focus: (options) => {
      const textarea = textareaRef.current;
      textarea?.focus(options);
      // Continue an existing draft rather than typing ahead of it.
      textarea?.setSelectionRange(textarea.value.length, textarea.value.length);
    },
    insertEveryoneMention: insertEveryoneMentionAtCursor,
    insertMention: insertMentionAtCursor,
    insertMentionQuietly: (actor) =>
      insertMentionAtCursor(actor, { focus: false }),
    replaceAttachment,
    replaceBody: (nextBody) => {
      closePicker();
      pendingCaretRef.current = nextBody.length;
      updateBody(nextBody);
      textareaRef.current?.focus();
    },
    restoreDraft: ({
      body: restoredBody,
      mentions: restoredMentions = [],
      mentionTokens: restoredMentionTokens,
    }) => {
      const current = bodyRef.current;
      const nextBody = current.trim()
        ? restoredBody.trim()
          ? `${current}\n\n${restoredBody}`
          : current
        : restoredBody;
      if (restoredMentions.length) {
        const existingIds = new Set(
          selectedMentionsRef.current.map((actor) => actor.id),
        );
        selectedMentionsRef.current = [
          ...selectedMentionsRef.current,
          ...restoredMentions.filter((actor) => !existingIds.has(actor.id)),
        ];
      }
      if (restoredMentionTokens) {
        selectedMentionTokensRef.current = {
          ...selectedMentionTokensRef.current,
          ...restoredMentionTokens,
        };
      }
      closePicker();
      pendingCaretRef.current = nextBody.length;
      updateBody(nextBody);
      textareaRef.current?.focus();
    },
    stageQuoteReply: (reply) => {
      if (
        blockQuote.quote &&
        blockQuote.quote.messageId === reply.sourceMessageId
      ) {
        setMessageError(translate(chatMessages.quoteConflict));
        return;
      }
      stageQuoteReply(reply);
    },
    stageBlockQuote: blockQuote.stage,
    confirmBlockQuote: blockQuote.quote
      ? () => !!blockQuote.quote && blockQuote.validate(blockQuote.quote)
      : undefined,
  }));

  useVoiceModeTextareaLayout({
    active: voiceModeEntered,
    text: visibleBody,
    textareaRef,
  });
  useComposerTextareaLayout(
    body,
    bodyRef,
    sheetTextareaRef,
    textareaRef,
    pendingCaretRef,
    highlightContentRef,
    voiceModeEntered,
    customHeight,
  );
}

export function syncComposerHighlightScroll(
  textarea: HTMLTextAreaElement | null,
  highlightContent: HTMLDivElement | null,
) {
  if (!textarea || !highlightContent) return;
  highlightContent.style.transform = textarea.value
    ? `translate(${-textarea.scrollLeft}px, ${-textarea.scrollTop}px)`
    : "translate(0px, 0px)";
}

function useComposerTextareaLayout(
  body: string,
  bodyRef: RefObject<string>,
  sheetTextareaRef: RefObject<HTMLTextAreaElement | null>,
  textareaRef: RefObject<HTMLTextAreaElement | null>,
  pendingCaretRef: RefObject<number | null>,
  highlightContentRef: RefObject<HTMLDivElement | null>,
  voiceModeActive = false,
  customHeight: number | null = null,
) {
  const customHeightRef = useRef(customHeight);
  useLayoutEffect(() => {
    customHeightRef.current = customHeight;
  }, [customHeight]);

  useLayoutEffect(() => {
    const textarea = textareaRef.current;
    if (voiceModeActive || !textarea || typeof ResizeObserver === "undefined")
      return;
    let observedWidth: number | undefined;
    const observer = new ResizeObserver(([entry]) => {
      if (!entry || entry.contentRect.width === observedWidth) return;
      observedWidth = entry.contentRect.width;
      resizeComposer(textarea, customHeightRef.current);
      syncComposerHighlightScroll(textarea, highlightContentRef.current);
    });
    observer.observe(textarea);
    return () => observer.disconnect();
  }, [highlightContentRef, textareaRef, voiceModeActive]);

  useLayoutEffect(() => {
    if (!voiceModeActive) resizeComposer(textareaRef.current, customHeight);
    syncComposerHighlightScroll(
      textareaRef.current,
      highlightContentRef.current,
    );
    // A mount-time insertion can already target the next render's draft.
    if (pendingCaretRef.current !== null && body === bodyRef.current) {
      const editor = sheetTextareaRef.current ?? textareaRef.current;
      editor?.setSelectionRange(
        pendingCaretRef.current,
        pendingCaretRef.current,
      );
      editor?.focus();
      pendingCaretRef.current = null;
    }
  }, [
    body,
    bodyRef,
    customHeight,
    highlightContentRef,
    pendingCaretRef,
    sheetTextareaRef,
    textareaRef,
    voiceModeActive,
  ]);
}

function resizeComposer(
  textarea: HTMLTextAreaElement | null,
  customHeight: number | null = null,
) {
  if (!textarea) {
    return;
  }

  const box = textarea.closest<HTMLElement>(".message-composer-box");

  if (customHeight !== null) {
    const maxHeight = computeMaxComposerHeight();
    const clampedHeight = clampComposerCustomHeight(customHeight);
    const style = getComputedStyle(textarea);
    const singleLineHeight = Math.max(
      Number.parseFloat(style.minHeight) || 0,
      (Number.parseFloat(style.lineHeight) || 20) +
        (Number.parseFloat(style.paddingTop) || 0) +
        (Number.parseFloat(style.paddingBottom) || 0),
    );
    if (box) {
      if (clampedHeight > singleLineHeight + 1) {
        if (box.dataset.multiline !== "true") {
          box.dataset.multiline = "true";
        }
      } else if (box.hasAttribute("data-multiline")) {
        box.removeAttribute("data-multiline");
      }
    }
    textarea.style.maxHeight = `${maxHeight}px`;
    textarea.style.height = `${clampedHeight}px`;
    textarea.style.overflowY =
      textarea.scrollHeight > clampedHeight ? "auto" : "hidden";
    return;
  }

  // Measure at the single-line width: the Document comment pill widens its
  // editor once multiline, which would otherwise alternate near the wrap edge.
  box?.removeAttribute("data-multiline");

  textarea.style.maxHeight = "";
  textarea.style.overflowY = "hidden";
  // The empty editor keeps its CSS one-line height. Reading scrollHeight here
  // would synchronously lay out the newly mounted Room just to rediscover it.
  if (!textarea.value) {
    textarea.style.height = "";
    return;
  }
  // The height it shows now, so a change can ease from it once measured.
  const previousHeight = textarea.style.height;
  textarea.style.height = "auto";
  const style = getComputedStyle(textarea);
  const singleLineHeight = Math.max(
    Number.parseFloat(style.minHeight) || 0,
    (Number.parseFloat(style.lineHeight) || 20) +
      (Number.parseFloat(style.paddingTop) || 0) +
      (Number.parseFloat(style.paddingBottom) || 0),
  );
  const maximumHeight =
    Number.parseFloat(style.maxHeight) || maximumComposerHeight;
  const contentHeight = textarea.scrollHeight;
  if (box && contentHeight > singleLineHeight + 1) {
    box.dataset.multiline = "true";
  }

  const nextHeight = `${Math.min(contentHeight, maximumHeight)}px`;
  if (previousHeight && previousHeight !== nextHeight) {
    // Restore the old height and commit it, so the CSS transition runs.
    textarea.style.height = previousHeight;
    void textarea.offsetHeight;
  }
  textarea.style.height = nextHeight;
  textarea.style.overflowY = contentHeight > maximumHeight ? "auto" : "hidden";
}
