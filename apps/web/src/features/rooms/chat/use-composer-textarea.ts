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
  computeMaxComposerHeight,
  MAX_COMPOSER_RESIZE_HEIGHT,
  MIN_COMPOSER_RESIZE_HEIGHT,
  readComposerCustomHeight,
} from "./chat-ux-lingerx/chat-ux-preferences";
import {
  applyAttachmentErrorAllocation,
  applyPreviewStripAllocation,
  attachmentErrorNeedsAllocationSync,
  AUTO_COMPOSER_MAX_HEIGHT_PX,
  clearComposerSafeSlotCompression,
  clearRoomComposerMetrics,
  computeComposerViewportBudget,
  computeEffectiveComposerMaxHeight,
  getComposerActiveDragHeight,
  isMainRoomComposerTextarea,
  observeComposerViewportBudget,
  previewStripNeedsAllocationSync,
  publishRoomComposerAvailableHeight,
  publishRoomComposerEditorHeight,
  recordComposerUncompressedDockVarHeight,
  setCompactDockPadding,
  syncFocusedPreviewStripVisibility,
} from "./composer-viewport-budget";
import type { MessageComposerHandle } from "./message-composer";
import {
  DISCARDED_DRAFT_MIN_CHARS,
  type DiscardedDraftPayload,
} from "./draft-recovery-lingerx/draft-recovery-store";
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

const maximumComposerHeight = AUTO_COMPOSER_MAX_HEIGHT_PX;

export interface ComposerTextareaInput {
  blockQuote: ComposerBlockQuote;
  submitDraft?: () => Promise<void>;
  attachments: ComposerAttachments;
  customHeight?: number | null;
  draft: ComposerDraft;
  insertion: ComposerReferenceInsertion;
  onCaptureDiscardedDraft?: (payload: DiscardedDraftPayload) => void;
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
    attachmentError,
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
  onCaptureDiscardedDraft,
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
      onCaptureDiscardedDraft?.({
        body: bodyRef.current,
        documentContexts: [...documentContexts],
        documentReferences: [...selectedDocumentsRef.current],
        mentions: [...selectedMentionsRef.current],
        mentionTokens: { ...selectedMentionTokensRef.current },
        skillReferences: [...selectedSkillsRef.current],
      });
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
      const previousBody = bodyRef.current;
      if (
        nextBody !== previousBody &&
        previousBody.trim().length >= DISCARDED_DRAFT_MIN_CHARS
      ) {
        onCaptureDiscardedDraft?.({
          body: previousBody,
          documentContexts: [...documentContexts],
          documentReferences: [...selectedDocumentsRef.current],
          mentions: [...selectedMentionsRef.current],
          mentionTokens: { ...selectedMentionTokensRef.current },
          replacedBody: nextBody,
          skillReferences: [...selectedSkillsRef.current],
        });
      }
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
  const attachmentLayoutKey = `${attachmentError ?? ""}|${selectedFiles
    .map((item) => `${item.clientId}:${item.status}:${item.error ?? ""}`)
    .join("|")}`;
  useComposerTextareaLayout(
    body,
    bodyRef,
    sheetTextareaRef,
    textareaRef,
    pendingCaretRef,
    highlightContentRef,
    voiceModeEntered,
    customHeight,
    attachmentLayoutKey,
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
  attachmentLayoutKey = "",
) {
  const customHeightRef = useRef(customHeight);
  useLayoutEffect(() => {
    customHeightRef.current = customHeight;
  }, [customHeight]);

  useLayoutEffect(() => {
    const textarea = textareaRef.current;
    const highlightContent = highlightContentRef.current;
    if (voiceModeActive || !textarea) return;
    const win = textarea.ownerDocument.defaultView;
    const isRoomComposer = isMainRoomComposerTextarea(textarea);
    const readInterface = () =>
      textarea
        .closest<HTMLElement>(".app-shell")
        ?.getAttribute("data-interface") ??
      textarea.ownerDocument
        .querySelector<HTMLElement>(".app-shell")
        ?.getAttribute("data-interface") ??
      "";
    const readCssMaxHeight = () => {
      const parsed = Number.parseFloat(getComputedStyle(textarea).maxHeight);
      return Number.isFinite(parsed) ? parsed : maximumComposerHeight;
    };
    const initialBudget = computeComposerViewportBudget(textarea);
    let observedWidth: number | undefined;
    let observedInterface = readInterface();
    let observedCssMax = readCssMaxHeight();
    let observedAvailable = initialBudget?.availableHeight ?? null;
    let observedAvailableWithoutSafeSlot =
      initialBudget?.availableHeightWithoutSafeSlot ?? null;
    let observedRawAvailable = initialBudget?.rawAvailableHeight ?? null;

    const applyResize = () => {
      resizeComposer(
        textarea,
        customHeightRef.current,
        highlightContentRef.current,
      );
      syncComposerHighlightScroll(textarea, highlightContentRef.current);
      const latestBudget = computeComposerViewportBudget(textarea);
      observedWidth = textarea.clientWidth;
      observedInterface = readInterface();
      observedCssMax = readCssMaxHeight();
      observedAvailable = latestBudget?.availableHeight ?? null;
      observedAvailableWithoutSafeSlot =
        latestBudget?.availableHeightWithoutSafeSlot ?? null;
      observedRawAvailable = latestBudget?.rawAvailableHeight ?? null;
    };

    const syncIfGeometryChanged = () => {
      const nextWidth = textarea.clientWidth;
      const nextInterface = readInterface();
      const nextCssMax = readCssMaxHeight();
      const nextBudget = computeComposerViewportBudget(textarea);
      const box = textarea.closest<HTMLElement>(".message-composer-box");
      const previewStrip =
        box?.querySelector<HTMLElement>('[role="region"]') ?? null;
      const alertEl =
        box?.querySelector<HTMLElement>(
          '[data-composer-attachment-error="true"]',
        ) ?? null;
      if (
        nextWidth === observedWidth &&
        nextInterface === observedInterface &&
        nextCssMax === observedCssMax &&
        (nextBudget?.availableHeight ?? null) === observedAvailable &&
        (nextBudget?.availableHeightWithoutSafeSlot ?? null) ===
          observedAvailableWithoutSafeSlot &&
        (nextBudget?.rawAvailableHeight ?? null) === observedRawAvailable &&
        !previewStripNeedsAllocationSync(
          previewStrip,
          nextBudget ? nextBudget.allocation : null,
        ) &&
        !attachmentErrorNeedsAllocationSync(
          box,
          alertEl,
          nextBudget ? nextBudget.allocation : null,
        )
      ) {
        return;
      }
      applyResize();
    };

    const observer =
      typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(([entry]) => {
            if (!entry) return;
            const nextCssMax = readCssMaxHeight();
            const nextInterface = readInterface();
            const nextBudget = computeComposerViewportBudget(textarea);
            const box = textarea.closest<HTMLElement>(".message-composer-box");
            const previewStrip =
              box?.querySelector<HTMLElement>('[role="region"]') ?? null;
            const alertEl =
              box?.querySelector<HTMLElement>(
                '[data-composer-attachment-error="true"]',
              ) ?? null;
            if (
              entry.contentRect.width === observedWidth &&
              nextCssMax === observedCssMax &&
              nextInterface === observedInterface &&
              (nextBudget?.availableHeight ?? null) === observedAvailable &&
              (nextBudget?.availableHeightWithoutSafeSlot ?? null) ===
                observedAvailableWithoutSafeSlot &&
              (nextBudget?.rawAvailableHeight ?? null) ===
                observedRawAvailable &&
              !previewStripNeedsAllocationSync(
                previewStrip,
                nextBudget ? nextBudget.allocation : null,
              ) &&
              !attachmentErrorNeedsAllocationSync(
                box,
                alertEl,
                nextBudget ? nextBudget.allocation : null,
              )
            ) {
              return;
            }
            observedWidth = entry.contentRect.width;
            applyResize();
          })
        : null;
    observer?.observe(textarea);

    const disconnectBudget = observeComposerViewportBudget(
      textarea,
      syncIfGeometryChanged,
    );

    win?.addEventListener("resize", applyResize);
    const visualViewport = win?.visualViewport;
    visualViewport?.addEventListener("resize", applyResize);

    return () => {
      disconnectBudget();
      observer?.disconnect();
      win?.removeEventListener("resize", applyResize);
      visualViewport?.removeEventListener("resize", applyResize);
      clearComposerSafeSlotCompression(textarea);
      const dock = textarea.closest<HTMLElement>(".room-composer-dock");
      const box = textarea.closest<HTMLElement>(".message-composer-box");
      const previewStrip =
        box?.querySelector<HTMLElement>('[role="region"]') ?? null;
      const alertEl =
        box?.querySelector<HTMLElement>(
          '[data-composer-attachment-error="true"]',
        ) ?? null;
      setCompactDockPadding(dock, false);
      applyPreviewStripAllocation(previewStrip, null);
      applyAttachmentErrorAllocation(box, alertEl, null);
      syncFocusedPreviewStripVisibility(previewStrip, null);
      textarea.style.maxHeight = "";
      textarea.style.minHeight = "";
      setCompactEditorPadding(textarea, highlightContent, false);
      if (isRoomComposer) {
        clearRoomComposerMetrics(textarea);
      }
    };
  }, [highlightContentRef, textareaRef, voiceModeActive]);

  useLayoutEffect(() => {
    if (!voiceModeActive) {
      resizeComposer(
        textareaRef.current,
        customHeight,
        highlightContentRef.current,
      );
    }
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
    attachmentLayoutKey,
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

function setCompactEditorPadding(
  textarea: HTMLTextAreaElement,
  highlightContent: HTMLDivElement | null,
  tight: boolean,
) {
  const padding = tight ? "2px" : "";
  textarea.style.paddingTop = padding;
  textarea.style.paddingBottom = padding;
  if (highlightContent) {
    highlightContent.style.paddingTop = padding;
    highlightContent.style.paddingBottom = padding;
  }
}

function resizeComposer(
  textarea: HTMLTextAreaElement | null,
  customHeight: number | null = null,
  highlightContent: HTMLDivElement | null = null,
) {
  if (!textarea) {
    return;
  }

  const box = textarea.closest<HTMLElement>(".message-composer-box");
  const dock = textarea.closest<HTMLElement>(".room-composer-dock");
  const isRoomComposer = isMainRoomComposerTextarea(textarea);
  const previewStrip =
    box?.querySelector<HTMLElement>('[role="region"]') ?? null;
  const alertEl =
    box?.querySelector<HTMLElement>(
      '[data-composer-attachment-error="true"]',
    ) ?? null;

  // Snapshot prior visual state before clearing inline caps so an exception
  // during synchronous layout measurement rolls back cleanly instead of
  // collapsing a multiline editor to auto/hidden.
  const previousHeight = textarea.style.height;
  const previousOverflowY = textarea.style.overflowY;
  const previousMaxHeight = textarea.style.maxHeight;
  const previousMinHeight = textarea.style.minHeight;
  const previousPadTop = textarea.style.paddingTop;
  const previousPadBottom = textarea.style.paddingBottom;
  const previousHighlightPadTop = highlightContent?.style.paddingTop ?? "";
  const previousHighlightPadBottom =
    highlightContent?.style.paddingBottom ?? "";
  const previousMultiline = box?.getAttribute("data-multiline") ?? null;

  // Always clear prior inline caps/padding first so CSS values and mode switches
  // (e.g. same-viewport Simple <-> Expert toggle or Voice -> Normal handoff)
  // re-measure without stale clamps.
  textarea.style.maxHeight = "";
  textarea.style.minHeight = "";
  setCompactEditorPadding(textarea, highlightContent, false);

  const budget = computeComposerViewportBudget(textarea);

  if (isRoomComposer) {
    publishRoomComposerAvailableHeight(
      textarea,
      budget?.availableHeight ?? null,
    );
  }

  setCompactDockPadding(dock, Boolean(budget?.allocation.compactDockPadding));
  applyPreviewStripAllocation(previewStrip, budget ? budget.allocation : null);
  applyAttachmentErrorAllocation(
    box,
    alertEl,
    budget ? budget.allocation : null,
  );
  syncFocusedPreviewStripVisibility(
    previewStrip,
    budget ? budget.allocation : null,
  );

  if (customHeight !== null) {
    const style = getComputedStyle(textarea);
    const cssMinHeight = Number.parseFloat(style.minHeight) || 0;
    const viewportMaxHeight = computeMaxComposerHeight();
    // Derive the user's raw desired custom height per textarea instance
    // (active drag > persisted preference > prop) so auxiliary composers such
    // as Thread panels can never clobber main-room desired height.
    const desiredCustomHeight = Math.max(
      MIN_COMPOSER_RESIZE_HEIGHT,
      Math.min(
        MAX_COMPOSER_RESIZE_HEIGHT,
        Math.round(
          (isRoomComposer
            ? (getComposerActiveDragHeight(textarea) ??
              readComposerCustomHeight())
            : null) ?? customHeight,
        ),
      ),
    );
    const maxHeight = computeEffectiveComposerMaxHeight(
      viewportMaxHeight,
      budget?.availableHeight ?? null,
    );
    const maxHeightWithoutSafeSlot = computeEffectiveComposerMaxHeight(
      viewportMaxHeight,
      budget?.availableHeightWithoutSafeSlot ?? null,
    );
    const effectiveMinHeight = Math.min(MIN_COMPOSER_RESIZE_HEIGHT, maxHeight);
    const clampedHeight = Math.max(
      effectiveMinHeight,
      Math.min(desiredCustomHeight, maxHeight),
    );
    const clampedWithoutSafeSlot = Math.max(
      Math.min(MIN_COMPOSER_RESIZE_HEIGHT, maxHeightWithoutSafeSlot),
      Math.min(desiredCustomHeight, maxHeightWithoutSafeSlot),
    );
    if (budget !== null) {
      recordComposerUncompressedDockVarHeight(
        textarea,
        budget.allocationWithoutSafeSlot.previewOuterHeight +
          budget.allocationWithoutSafeSlot.alertOuterHeight +
          clampedWithoutSafeSlot -
          budget.allocationWithoutSafeSlot.dockPaddingSaved,
      );
    } else {
      clearComposerSafeSlotCompression(textarea);
    }
    const singleLineHeight = Math.max(
      cssMinHeight,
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
    if (budget !== null && maxHeight < cssMinHeight) {
      textarea.style.minHeight = `${maxHeight}px`;
      setCompactEditorPadding(textarea, highlightContent, true);
    }
    textarea.style.maxHeight = `${maxHeight}px`;
    textarea.style.height = `${clampedHeight}px`;
    textarea.style.overflowY =
      textarea.scrollHeight > clampedHeight ? "auto" : "hidden";
    if (isRoomComposer) {
      publishRoomComposerEditorHeight(textarea, clampedHeight);
    }
    return;
  }

  // Measure at the single-line width: the Document comment pill widens its
  // editor once multiline, which would otherwise alternate near the wrap edge.
  box?.removeAttribute("data-multiline");

  textarea.style.overflowY = "hidden";
  const baseStyle = getComputedStyle(textarea);
  const cssMinHeight = Number.parseFloat(baseStyle.minHeight) || 0;
  const cssMaxHeight = Number.parseFloat(baseStyle.maxHeight);
  const autoCssMax =
    Number.isFinite(cssMaxHeight) && cssMaxHeight > 0
      ? cssMaxHeight
      : maximumComposerHeight;
  const maximumHeight =
    budget !== null ? Math.min(autoCssMax, budget.availableHeight) : autoCssMax;
  const maximumHeightWithoutSafeSlot =
    budget !== null
      ? Math.min(autoCssMax, budget.availableHeightWithoutSafeSlot)
      : autoCssMax;

  if (budget !== null && maximumHeight < autoCssMax) {
    textarea.style.maxHeight = `${maximumHeight}px`;
  }
  if (budget !== null && maximumHeight < cssMinHeight) {
    textarea.style.minHeight = `${maximumHeight}px`;
    setCompactEditorPadding(textarea, highlightContent, true);
  }

  // The empty editor keeps its CSS one-line height. Reading scrollHeight here
  // would synchronously lay out the newly mounted Room just to rediscover it.
  if (!textarea.value) {
    textarea.style.height = "";
    const baselineSingle = cssMinHeight || 40;
    const emptyHeight = Math.min(baselineSingle, maximumHeight);
    if (budget !== null) {
      recordComposerUncompressedDockVarHeight(
        textarea,
        budget.allocationWithoutSafeSlot.previewOuterHeight +
          budget.allocationWithoutSafeSlot.alertOuterHeight +
          Math.min(baselineSingle, maximumHeightWithoutSafeSlot) -
          budget.allocationWithoutSafeSlot.dockPaddingSaved,
      );
    } else {
      clearComposerSafeSlotCompression(textarea);
    }
    if (isRoomComposer) {
      publishRoomComposerEditorHeight(textarea, emptyHeight);
    }
    return;
  }
  // Lock dock minHeight while probing scrollHeight so timeline scrollTop never clamps.
  const prevDockMinHeight = dock?.style.minHeight ?? "";
  const lockDockMinHeight = Boolean(dock && previousHeight);
  if (lockDockMinHeight && dock) {
    const dockHeight = dock.getBoundingClientRect().height;
    if (dockHeight > 0) {
      dock.style.minHeight = `${dockHeight}px`;
    }
  }
  let singleLineHeight: number;
  let contentHeight: number;
  try {
    textarea.style.height = "auto";
    const style = getComputedStyle(textarea);
    singleLineHeight = Math.max(
      Number.parseFloat(style.minHeight) || 0,
      (Number.parseFloat(style.lineHeight) || 20) +
        (Number.parseFloat(style.paddingTop) || 0) +
        (Number.parseFloat(style.paddingBottom) || 0),
    );
    contentHeight = textarea.scrollHeight;
  } catch (error) {
    textarea.style.height = previousHeight;
    textarea.style.overflowY = previousOverflowY;
    textarea.style.maxHeight = previousMaxHeight;
    textarea.style.minHeight = previousMinHeight;
    textarea.style.paddingTop = previousPadTop;
    textarea.style.paddingBottom = previousPadBottom;
    if (highlightContent) {
      highlightContent.style.paddingTop = previousHighlightPadTop;
      highlightContent.style.paddingBottom = previousHighlightPadBottom;
    }
    if (box) {
      if (previousMultiline !== null) {
        box.setAttribute("data-multiline", previousMultiline);
      } else {
        box.removeAttribute("data-multiline");
      }
    }
    throw error;
  } finally {
    if (lockDockMinHeight && dock) {
      dock.style.minHeight = prevDockMinHeight;
    }
  }
  if (box && contentHeight > singleLineHeight + 1) {
    box.dataset.multiline = "true";
  }

  const resolvedHeight = Math.min(contentHeight, maximumHeight);
  const resolvedWithoutSafeSlot = Math.min(
    contentHeight,
    maximumHeightWithoutSafeSlot,
  );
  if (budget !== null) {
    recordComposerUncompressedDockVarHeight(
      textarea,
      budget.allocationWithoutSafeSlot.previewOuterHeight +
        budget.allocationWithoutSafeSlot.alertOuterHeight +
        resolvedWithoutSafeSlot -
        budget.allocationWithoutSafeSlot.dockPaddingSaved,
    );
  } else {
    clearComposerSafeSlotCompression(textarea);
  }

  const nextHeight = `${resolvedHeight}px`;
  if (previousHeight && previousHeight !== nextHeight) {
    // Restore the old height and commit it, so the CSS transition runs.
    textarea.style.height = previousHeight;
    void textarea.offsetHeight;
  }
  textarea.style.height = nextHeight;
  textarea.style.overflowY = contentHeight > maximumHeight ? "auto" : "hidden";
  if (isRoomComposer) {
    publishRoomComposerEditorHeight(textarea, resolvedHeight);
  }
}
