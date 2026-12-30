import {
  type ForwardedRef,
  type RefObject,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useSyncExternalStore,
} from "react";

import { useT } from "@/i18n/use-translation";
import { useOptionalApprovalUxRoomScope } from "../cards/approval-ux-lingerx/approval-ux-card-context";
import { approvalUxMessages } from "../cards/approval-ux-lingerx/approval-ux.messages";
import {
  clearApprovalRejectionHint,
  clearRoomComposerApprovalState,
  getApprovalRejectionHint,
  setRoomComposerApprovalState,
  subscribeApprovalUxScope,
} from "../cards/approval-ux-lingerx/approval-ux-store";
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
    selectedFiles,
    setAttachmentError,
    updateSelectedFiles,
  },
  customHeight = null,
  draft: {
    body,
    bodyRef,
    documentContexts,
    highlightContentRef,
    pendingCaretRef,
    selectedDocumentsRef,
    selectedMentionsRef,
    selectedMentionTokensRef,
    selectedSkillsRef,
    setDocumentContexts,
    setMessageError,
    sheetTextareaRef,
    submitting,
    textareaRef,
    updateBody,
    visibleBody,
  },
  insertion: { insertEveryoneMentionAtCursor, insertMentionAtCursor },
  picker: { closePicker, mentionQuery, rearviewComposer, slashPickerOpen },
  quoteReply: { stageQuoteReply, stagedQuoteReply },
  ref,
  voiceModeEntered,
}: ComposerTextareaInput) {
  const t = useT();
  const approvalScope = useOptionalApprovalUxRoomScope();
  const approvalScopeKey = approvalScope?.scopeKey ?? "";
  const subscribeApprovalScope = useCallback(
    (listener: () => void) =>
      approvalScopeKey
        ? subscribeApprovalUxScope(approvalScopeKey, listener)
        : () => {},
    [approvalScopeKey],
  );
  const getRejectionHintSnapshot = useCallback(
    () =>
      approvalScopeKey ? getApprovalRejectionHint(approvalScopeKey) : null,
    [approvalScopeKey],
  );
  const rejectionHint = useSyncExternalStore(
    subscribeApprovalScope,
    getRejectionHintSnapshot,
    getRejectionHintSnapshot,
  );
  const hasAttachments = selectedFiles.length > 0;
  const hasQuoteOrReference =
    Boolean(stagedQuoteReply) ||
    Boolean(blockQuote.quote) ||
    documentContexts.length > 0 ||
    rearviewComposer.attachedEntries.length > 0;
  const pickerOpen = Boolean(mentionQuery || slashPickerOpen);

  useEffect(() => {
    if (!approvalScopeKey) return;
    if (body.length > 0 || submitting) {
      clearApprovalRejectionHint(approvalScopeKey);
    }
  }, [approvalScopeKey, body, submitting]);

  useLayoutEffect(() => {
    if (!approvalScopeKey) return;
    const textarea = textareaRef.current;
    if (textarea && !textarea.hasAttribute("data-chat-composer")) return;
    setRoomComposerApprovalState(approvalScopeKey, {
      disabled: Boolean(textarea?.disabled),
      hasAttachments,
      hasQuoteOrReference,
      isEmpty: body.trim().length === 0,
      pickerOpen,
      submitting,
      textareaElement: textarea,
      voiceModeActive: voiceModeEntered,
    });
    return () => {
      clearRoomComposerApprovalState(approvalScopeKey, textarea);
    };
  }, [
    approvalScopeKey,
    body,
    hasAttachments,
    hasQuoteOrReference,
    pickerOpen,
    submitting,
    textareaRef,
    voiceModeEntered,
  ]);

  const basePlaceholderRef = useRef<string | null>(null);
  const appliedRejectionPlaceholderRef = useRef<string | null>(null);
  const rejectionPlaceholderText = t(
    approvalUxMessages.postRejectionPlaceholder,
  );
  useLayoutEffect(() => {
    const textarea = textareaRef.current;
    if (!textarea || !textarea.hasAttribute("data-chat-composer")) return;

    if (textarea.placeholder !== appliedRejectionPlaceholderRef.current) {
      basePlaceholderRef.current = textarea.placeholder;
    }

    const shouldApplyRejectionPlaceholder =
      Boolean(approvalScopeKey) &&
      rejectionHint !== null &&
      body.length === 0 &&
      !voiceModeEntered &&
      !textarea.disabled;

    if (shouldApplyRejectionPlaceholder) {
      if (textarea.placeholder !== rejectionPlaceholderText) {
        textarea.placeholder = rejectionPlaceholderText;
      }
      textarea.dataset.approvalRejectionPlaceholder = "true";
      appliedRejectionPlaceholderRef.current = rejectionPlaceholderText;
    } else if (appliedRejectionPlaceholderRef.current !== null) {
      if (
        basePlaceholderRef.current !== null &&
        textarea.placeholder === appliedRejectionPlaceholderRef.current
      ) {
        textarea.placeholder = basePlaceholderRef.current;
      }
      delete textarea.dataset.approvalRejectionPlaceholder;
      appliedRejectionPlaceholderRef.current = null;
    }

    return () => {
      if (appliedRejectionPlaceholderRef.current !== null) {
        if (
          basePlaceholderRef.current !== null &&
          textarea.placeholder === appliedRejectionPlaceholderRef.current
        ) {
          textarea.placeholder = basePlaceholderRef.current;
        }
        delete textarea.dataset.approvalRejectionPlaceholder;
        appliedRejectionPlaceholderRef.current = null;
      }
    };
  }, [
    approvalScopeKey,
    body,
    rejectionHint,
    rejectionPlaceholderText,
    textareaRef,
    voiceModeEntered,
  ]);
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
    if (voiceModeActive || !textarea) return;
    const win = textarea.ownerDocument.defaultView;
    const readMaxHeight = () => {
      const parsed = Number.parseFloat(getComputedStyle(textarea).maxHeight);
      return Number.isFinite(parsed) ? parsed : maximumComposerHeight;
    };
    let observedWidth: number | undefined;
    let observedMaxHeight = readMaxHeight();

    const syncOnGeometryChange = () => {
      observedMaxHeight = readMaxHeight();
      resizeComposer(textarea, customHeightRef.current);
      syncComposerHighlightScroll(textarea, highlightContentRef.current);
    };

    const observer =
      typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(([entry]) => {
            if (!entry) return;
            const nextMaxHeight = readMaxHeight();
            if (
              entry.contentRect.width === observedWidth &&
              nextMaxHeight === observedMaxHeight
            ) {
              return;
            }
            observedWidth = entry.contentRect.width;
            observedMaxHeight = nextMaxHeight;
            resizeComposer(textarea, customHeightRef.current);
            syncComposerHighlightScroll(textarea, highlightContentRef.current);
          })
        : null;
    observer?.observe(textarea);

    win?.addEventListener("resize", syncOnGeometryChange);
    const visualViewport = win?.visualViewport;
    visualViewport?.addEventListener("resize", syncOnGeometryChange);

    return () => {
      observer?.disconnect();
      win?.removeEventListener("resize", syncOnGeometryChange);
      visualViewport?.removeEventListener("resize", syncOnGeometryChange);
    };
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
    // Clear any prior inline maxHeight first so computed CSS max-height
    // (including viewport-safe caps on short windows) stays authoritative.
    textarea.style.maxHeight = "";
    const style = getComputedStyle(textarea);
    const cssMaxHeight = Number.parseFloat(style.maxHeight);
    const viewportMaxHeight = computeMaxComposerHeight();
    const maxHeight =
      Number.isFinite(cssMaxHeight) && cssMaxHeight > 0
        ? Math.min(viewportMaxHeight, cssMaxHeight)
        : viewportMaxHeight;
    const clampedHeight = Math.min(
      clampComposerCustomHeight(customHeight),
      maxHeight,
    );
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
