import {
  AlertCircleIcon,
  ArrowShrink01Icon,
  ArrowUp02Icon,
  Cancel01Icon,
  Clock01Icon,
  File01Icon,
  FileLockedIcon,
  Image01Icon,
  Loading03Icon,
} from "@hugeicons/core-free-icons";
import {
  type ClipboardEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useId,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
} from "react";
import { createPortal } from "react-dom";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import {
  RearviewComposerChips,
  type RearviewComposerChipsProps,
} from "@/features/rearview-lingerx/rearview-composer-chips";
import { markdownPlainText } from "@/features/teamhub/markdown-plain-text";
import type {
  TeamHubMessage,
  TeamHubMessageDeliveryMode,
} from "@/features/teamhub/teamhub-types";
import { useT } from "@/i18n/use-translation";
import { isImeComposition } from "@/lib/ime";
import type { RoomComposerDocumentContext } from "../../room-drafts";
import type { ComposerAttachment } from "../composer-attachment-drafts";
import { composerMessages } from "../composer.messages";
import type { StagedQuoteReply } from "../quote-reply";
import { isMacComposerPlatform } from "../use-composer-queue-modifier";
import { composerWritingUxMessages as m } from "./composer-writing-ux.messages";
import {
  type FocusSheetSelection,
  formatNewlineShortcutKey,
  formatSendShortcutKey,
  resolveComposerEnterAction,
  sendShortcutAriaKeyShortcuts,
  useSendShortcutMode,
} from "./send-shortcut-preference";
import { SendShortcutToolbarToggle } from "./send-shortcut-selector";

export interface ComposerFocusSheetProps {
  readonly attachmentError: string | null;
  readonly blockQuoteNode?: ReactNode;
  readonly body: string;
  readonly deliveryMode?: TeamHubMessageDeliveryMode;
  readonly disabled: boolean;
  readonly documentContexts: readonly RoomComposerDocumentContext[];
  readonly fallbackReturnFocus?: () => HTMLElement | null;
  readonly initialOpener: HTMLElement | null;
  readonly initialSelection: FocusSheetSelection;
  readonly maxLength: number;
  readonly messageError: string | null;
  readonly rearview?: Pick<RearviewComposerChipsProps, "entries" | "onRemove">;
  readonly onClose: (selection: FocusSheetSelection) => void;
  readonly onDismissQuoteReply: () => void;
  readonly onEditBody: (
    value: string,
    caret: number,
    inputType?: string,
  ) => void;
  readonly onPaste: (event: ClipboardEvent<HTMLTextAreaElement>) => void;
  readonly onRemoveAttachment: (attachment: ComposerAttachment) => void;
  readonly onRemoveContextMessage?: (messageId: string) => void;
  readonly onRemoveDocumentContext: (
    context: RoomComposerDocumentContext,
  ) => void;
  readonly onRetryAttachment: (attachment: ComposerAttachment) => void;
  readonly onSend: (overrideDeliveryMode?: TeamHubMessageDeliveryMode) => void;
  readonly onTextareaElement?: (element: HTMLTextAreaElement | null) => void;
  readonly placeholder: string;
  readonly promptOptimizeControls?: ReactNode;
  readonly selectedContextMessages: readonly TeamHubMessage[];
  readonly sheetTextareaRef?: RefObject<HTMLTextAreaElement | null>;
  readonly selectedFiles: readonly ComposerAttachment[];
  readonly sendDisabled: boolean;
  readonly stagedQuoteReply: StagedQuoteReply | null;
  readonly submitting: boolean;
}

const FOCUSABLE_SELECTOR = [
  "button:not([disabled])",
  "[href]",
  'input:not([disabled]):not([type="hidden"])',
  "select:not([disabled])",
  "textarea:not([disabled])",
  '[tabindex]:not([tabindex="-1"])',
].join(", ");

function isFocusableTarget(
  element: HTMLElement | null,
): element is HTMLElement {
  return Boolean(
    element &&
    element.isConnected &&
    !element.closest("[inert]") &&
    !element.hasAttribute("disabled") &&
    element.getAttribute("aria-disabled") !== "true",
  );
}

function getFocusableElements(container: HTMLElement): HTMLElement[] {
  const result: HTMLElement[] = [];
  for (const el of container.querySelectorAll<HTMLElement>(
    FOCUSABLE_SELECTOR,
  )) {
    if (isFocusableTarget(el)) {
      result.push(el);
    }
  }
  return result;
}

/**
 * Lazy-loaded centered writing sheet providing comfortable multi-paragraph
 * editing while sharing 100% live draft, selection, attachments, and quote
 * context with the inline composer.
 */
export function ComposerFocusSheet({
  attachmentError,
  blockQuoteNode,
  body,
  deliveryMode,
  disabled,
  documentContexts,
  fallbackReturnFocus,
  initialOpener,
  initialSelection,
  maxLength,
  messageError,
  rearview,
  onClose,
  onDismissQuoteReply,
  onEditBody,
  onPaste,
  onRemoveAttachment,
  onRemoveContextMessage,
  onRemoveDocumentContext,
  onRetryAttachment,
  onSend,
  onTextareaElement,
  placeholder,
  promptOptimizeControls,
  selectedContextMessages,
  selectedFiles,
  sheetTextareaRef,
  sendDisabled,
  stagedQuoteReply,
  submitting,
}: ComposerFocusSheetProps) {
  const t = useT();
  const titleId = useId();
  const backdropRef = useRef<HTMLDivElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  useImperativeHandle(sheetTextareaRef, () => textareaRef.current!, []);
  const isComposingRef = useRef(false);
  const latestSelectionRef = useRef<FocusSheetSelection>(initialSelection);
  const onCloseRef = useRef(onClose);
  const fallbackReturnFocusRef = useRef(fallbackReturnFocus);
  const sendShortcutMode = useSendShortcutMode();
  const isMac = isMacComposerPlatform();

  useLayoutEffect(() => {
    onCloseRef.current = onClose;
    fallbackReturnFocusRef.current = fallbackReturnFocus;
  }, [fallbackReturnFocus, onClose]);

  useLayoutEffect(() => {
    onTextareaElement?.(textareaRef.current);
    return () => {
      onTextareaElement?.(null);
    };
  }, [onTextareaElement]);

  const readCurrentSelection = useCallback((): FocusSheetSelection => {
    const textarea = textareaRef.current;
    if (textarea) {
      return {
        start: textarea.selectionStart ?? textarea.value.length,
        end: textarea.selectionEnd ?? textarea.value.length,
      };
    }
    return latestSelectionRef.current;
  }, []);

  const handleClose = useCallback(() => {
    onCloseRef.current(readCurrentSelection());
  }, [readCurrentSelection]);

  // Capture opener before focusing the sheet textarea and restore focus via
  // queueMicrotask on close/unmount without stomping explicit external focus.
  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;

    const capturedActive =
      document.activeElement instanceof HTMLElement &&
      document.activeElement !== document.body &&
      document.activeElement !== document.documentElement &&
      !dialog.contains(document.activeElement)
        ? document.activeElement
        : null;
    const opener =
      initialOpener && !dialog.contains(initialOpener)
        ? initialOpener
        : capturedActive;

    const textarea = textareaRef.current;
    if (textarea) {
      textarea.focus();
      const maxPos = textarea.value.length;
      const start = Math.max(0, Math.min(initialSelection.start, maxPos));
      const end = Math.max(start, Math.min(initialSelection.end, maxPos));
      textarea.setSelectionRange(start, end);
      latestSelectionRef.current = { start, end };
    }

    return () => {
      const focusWasInside =
        document.activeElement === null ||
        document.activeElement === document.body ||
        document.activeElement === document.documentElement ||
        dialog.contains(document.activeElement);
      if (!focusWasInside) return;
      queueMicrotask(() => {
        if (dialog.isConnected) return;
        const active = document.activeElement;
        if (
          active !== null &&
          active !== document.body &&
          active !== document.documentElement &&
          !dialog.contains(active)
        ) {
          return;
        }
        const fallback = fallbackReturnFocusRef.current?.() ?? null;
        const target = isFocusableTarget(opener)
          ? opener
          : isFocusableTarget(fallback)
            ? fallback
            : null;
        target?.focus();
      });
    };
    // Initial focus and opener capture belong strictly to mount/unmount.
    // eslint-disable-next-line react-hooks/exhaustive-deps -- run once per sheet lifecycle
  }, []);

  // Complete modal focus trap (including active === dialog and external focus
  // wrap) plus nested-popover-safe Escape handling.
  useEffect(() => {
    const handleDocumentKeyDown = (event: KeyboardEvent) => {
      const dialog = dialogRef.current;
      if (!dialog) return;

      const modals = Array.from(
        document.querySelectorAll(
          '[aria-modal="true"]:not([hidden]), dialog[open]:not([hidden])',
        ),
      );
      if (modals.length > 0 && modals[modals.length - 1] !== dialog) {
        return;
      }

      if (event.key === "Escape") {
        if (
          event.defaultPrevented ||
          isComposingRef.current ||
          isImeComposition(event)
        ) {
          return;
        }
        event.preventDefault();
        event.stopPropagation();
        handleClose();
        return;
      }

      if (event.key !== "Tab") {
        return;
      }

      const focusables = getFocusableElements(dialog);
      if (focusables.length === 0) {
        event.preventDefault();
        dialog.focus();
        return;
      }

      const first = focusables[0]!;
      const last = focusables[focusables.length - 1]!;
      const active = document.activeElement;

      if (active === dialog || !dialog.contains(active)) {
        event.preventDefault();
        (event.shiftKey ? last : first).focus();
        return;
      }

      if (event.shiftKey) {
        if (active === first) {
          event.preventDefault();
          last.focus();
        }
      } else if (active === last) {
        event.preventDefault();
        first.focus();
      }
    };

    document.addEventListener("keydown", handleDocumentKeyDown);
    const backdrop = backdropRef.current;
    const handleBackdropMouseDown = (event: MouseEvent) => {
      if (event.target === backdrop) {
        handleClose();
      }
    };
    backdrop?.addEventListener("mousedown", handleBackdropMouseDown);
    return () => {
      document.removeEventListener("keydown", handleDocumentKeyDown);
      backdrop?.removeEventListener("mousedown", handleBackdropMouseDown);
    };
  }, [handleClose]);

  const handleTextareaKeyDown = (
    event: ReactKeyboardEvent<HTMLTextAreaElement>,
  ) => {
    if (isComposingRef.current || isImeComposition(event)) {
      return;
    }

    if (
      (event.metaKey || event.ctrlKey) &&
      event.shiftKey &&
      !event.altKey &&
      event.key.toLowerCase() === "e"
    ) {
      event.preventDefault();
      event.stopPropagation();
      handleClose();
      return;
    }

    const action = resolveComposerEnterAction(
      event,
      sendShortcutMode,
      deliveryMode !== undefined,
    );
    if (action === "ignore") {
      return;
    }
    event.preventDefault();
    onSend(action === "queue" ? "queue" : undefined);
  };

  const syncSelectionFromElement = (element: HTMLTextAreaElement) => {
    latestSelectionRef.current = {
      start: element.selectionStart ?? element.value.length,
      end: element.selectionEnd ?? element.value.length,
    };
  };

  const isFollowUp = deliveryMode !== undefined;
  const isQueue = deliveryMode === "queue";
  const sendKeyLabel = formatSendShortcutKey(sendShortcutMode, isMac);
  const newlineKeyLabel = formatNewlineShortcutKey(sendShortcutMode);
  const sendAriaLabel = !isFollowUp
    ? t(composerMessages.sendMessage)
    : isQueue
      ? t(composerMessages.sendQueueMessage)
      : t(composerMessages.sendSteerMessage);
  const sendTitle = t(m.sendButtonTitle, { shortcut: sendKeyLabel });
  const isOverLimit = body.length > maxLength;
  const hasAttachmentsOrContext =
    Boolean(rearview) ||
    documentContexts.length > 0 ||
    selectedContextMessages.length > 0 ||
    Boolean(stagedQuoteReply) ||
    Boolean(blockQuoteNode) ||
    selectedFiles.length > 0 ||
    Boolean(attachmentError) ||
    Boolean(messageError);

  return createPortal(
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-3 sm:p-6"
      data-testid="composer-focus-sheet-backdrop"
      ref={backdropRef}
      style={{
        WebkitBackdropFilter: "blur(2px)",
        backdropFilter: "blur(2px)",
      }}
    >
      <div
        aria-labelledby={titleId}
        aria-modal="true"
        className="flex max-h-[min(84dvh,780px)] min-h-[min(56dvh,420px)] w-full max-w-[min(820px,calc(100vw-1.5rem))] flex-col overflow-hidden rounded-2xl border border-app-border-strong bg-app-surface text-app-ink shadow-xl outline-none"
        data-testid="composer-focus-sheet"
        ref={dialogRef}
        role="dialog"
        tabIndex={-1}
      >
        <header className="flex shrink-0 items-center justify-between gap-3 border-b border-app-border px-4 py-3 sm:px-5">
          <div className="flex min-w-0 items-center gap-2.5">
            <h2
              className="truncate text-sm font-semibold text-app-ink"
              id={titleId}
            >
              {t(m.focusSheetTitle)}
            </h2>
            <span
              aria-label={t(m.characterCountAria, {
                count: body.length,
                limit: maxLength,
              })}
              className={`shrink-0 rounded-md bg-app-surface-soft px-2 py-0.5 font-mono text-[11px] font-medium tabular-nums ${
                isOverLimit ? "text-app-danger" : "text-app-muted"
              }`}
              data-testid="composer-focus-sheet-char-count"
            >
              {t(m.characterCount, {
                count: body.length,
                limit: maxLength,
              })}
            </span>
          </div>
          <button
            aria-label={t(m.collapseWritingLabel)}
            className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg border border-app-border/80 bg-app-surface-soft/75 px-2.5 text-xs font-medium text-app-muted transition-colors duration-150 motion-reduce:transition-none hover:border-app-border-strong hover:bg-app-surface hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            data-testid="composer-focus-sheet-collapse"
            data-voice-close=""
            onClick={handleClose}
            title={t(m.collapseWritingTitle)}
            type="button"
          >
            <Icon icon={ArrowShrink01Icon} size={14} />
            <span className="hidden sm:inline">
              {t(m.collapseWritingLabel)}
            </span>
          </button>
        </header>

        {hasAttachmentsOrContext ? (
          <div className="max-h-44 shrink-0 space-y-2 overflow-y-auto border-b border-app-border/80 bg-app-surface-soft/45 px-4 py-2.5 sm:px-5">
            {rearview ? (
              <RearviewComposerChips {...rearview} editorRef={textareaRef} />
            ) : null}
            {documentContexts.length > 0 ? (
              <div
                aria-label={t(composerMessages.artifactContexts)}
                className="flex flex-wrap gap-1.5"
                data-testid="focus-sheet-document-contexts"
              >
                {documentContexts.map((context) => (
                  <div
                    className="flex max-w-full items-center gap-1.5 rounded-md border border-app-border-strong bg-app-surface px-2 py-1 text-xs"
                    key={context.documentVersionId}
                  >
                    <Icon
                      className="shrink-0 text-app-accent"
                      icon={FileLockedIcon}
                      size={14}
                    />
                    <span className="min-w-0 truncate font-medium text-app-ink">
                      {context.filename}
                    </span>
                    <button
                      aria-label={t(composerMessages.removeContextVersion, {
                        filename: context.filename,
                        version: String(context.versionNumber),
                      })}
                      className="flex size-5 shrink-0 items-center justify-center rounded text-app-muted hover:bg-app-surface-soft hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      data-voice-risk="never"
                      onClick={() => onRemoveDocumentContext(context)}
                      title={t(composerMessages.removeContext)}
                      type="button"
                    >
                      <Icon icon={Cancel01Icon} size={12} />
                    </button>
                  </div>
                ))}
              </div>
            ) : null}

            {stagedQuoteReply ? (
              <div
                aria-label={t(composerMessages.quotedReply)}
                className="flex min-h-8 items-center gap-2 rounded-r-md border-l-2 border-app-accent-border bg-app-surface px-2.5 py-1 text-xs"
                data-testid="focus-sheet-staged-quote"
              >
                <span className="shrink-0 font-semibold text-app-ink">
                  {stagedQuoteReply.authorName}
                </span>
                <span className="min-w-0 flex-1 truncate text-app-muted">
                  {stagedQuoteReply.preview}
                </span>
                <button
                  aria-label={t(composerMessages.removeQuoteOf, {
                    name: stagedQuoteReply.authorName,
                  })}
                  className="flex size-6 shrink-0 items-center justify-center rounded text-app-muted hover:bg-app-surface-soft hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  data-voice-risk="never"
                  onClick={onDismissQuoteReply}
                  title={t(composerMessages.removeQuote)}
                  type="button"
                >
                  <Icon icon={Cancel01Icon} size={13} />
                </button>
              </div>
            ) : null}

            {selectedContextMessages.length > 0 ? (
              <div
                aria-label={t(composerMessages.replyContext)}
                className="space-y-1"
                data-testid="focus-sheet-reply-context"
              >
                {selectedContextMessages.map((message) => (
                  <div
                    className="flex min-h-8 items-center gap-2 rounded-r-md border-l-2 border-app-accent-border bg-app-surface px-2.5 py-1 text-xs"
                    key={message.id}
                  >
                    <span className="shrink-0 font-semibold text-app-ink">
                      {message.author.display_name}
                    </span>
                    <span className="min-w-0 flex-1 truncate text-app-muted">
                      {markdownPlainText(message.raw_message)}
                    </span>
                    {onRemoveContextMessage ? (
                      <button
                        aria-label={t(composerMessages.removeFromReplyContext, {
                          name: message.author.display_name,
                        })}
                        className="flex size-6 shrink-0 items-center justify-center rounded text-app-muted hover:bg-app-surface-soft hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                        data-voice-risk="never"
                        onClick={() => onRemoveContextMessage(message.id)}
                        title={t(composerMessages.removeReplyContext)}
                        type="button"
                      >
                        <Icon icon={Cancel01Icon} size={13} />
                      </button>
                    ) : null}
                  </div>
                ))}
              </div>
            ) : null}

            {blockQuoteNode}

            {selectedFiles.length > 0 ? (
              <div
                aria-label={t(composerMessages.pendingAttachments)}
                className="flex flex-wrap gap-1.5"
                data-testid="focus-sheet-attachments"
              >
                {selectedFiles.map((attachment) => {
                  const isImage = attachment.file.type.startsWith("image/");
                  return (
                    <div
                      className="flex max-w-56 items-center gap-1.5 rounded-md border border-app-border-strong bg-app-surface px-2 py-1 text-xs"
                      key={attachment.clientId}
                    >
                      {attachment.status === "uploading" ? (
                        <span
                          aria-label={t(composerMessages.uploadingFile, {
                            name: attachment.file.name,
                          })}
                          className="inline-flex size-3.5 shrink-0 animate-spin text-app-muted motion-reduce:animate-none"
                          role="status"
                        >
                          <Icon icon={Loading03Icon} size={14} />
                        </span>
                      ) : attachment.status === "failed" ? (
                        <Icon
                          className="shrink-0 text-app-danger"
                          icon={AlertCircleIcon}
                          size={14}
                        />
                      ) : (
                        <Icon
                          className="shrink-0 text-app-muted"
                          icon={isImage ? Image01Icon : File01Icon}
                          size={14}
                        />
                      )}
                      {attachment.status === "failed" ? (
                        <button
                          aria-label={t(composerMessages.retryUpload, {
                            name: attachment.file.name,
                          })}
                          className="min-w-0 flex-1 truncate text-left text-app-danger hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                          onClick={() => onRetryAttachment(attachment)}
                          title={attachment.error}
                          type="button"
                        >
                          {attachment.file.name}
                        </button>
                      ) : (
                        <span className="min-w-0 flex-1 truncate text-app-ink">
                          {attachment.file.name}
                        </span>
                      )}
                      {attachment.status === "uploading" ? (
                        <span className="shrink-0 font-mono text-[11px] tabular-nums text-app-muted">
                          {Math.round(attachment.progress * 100)}%
                        </span>
                      ) : null}
                      <button
                        aria-label={t(composerMessages.removeFile, {
                          name: attachment.file.name,
                        })}
                        className="flex size-5 shrink-0 items-center justify-center rounded text-app-muted hover:bg-app-surface-soft hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                        data-voice-risk="never"
                        onClick={() => onRemoveAttachment(attachment)}
                        type="button"
                      >
                        <Icon icon={Cancel01Icon} size={12} />
                      </button>
                    </div>
                  );
                })}
              </div>
            ) : null}

            {attachmentError ? (
              <p className="text-xs text-app-danger" role="alert">
                {attachmentError}
              </p>
            ) : null}

            {messageError ? (
              <p className="text-xs text-app-danger" role="alert">
                {messageError}
              </p>
            ) : null}
          </div>
        ) : null}

        <div className="flex min-h-0 flex-1 flex-col">
          <textarea
            aria-label={t(m.focusSheetTitle)}
            className="workspace-scrollbar min-h-[220px] w-full flex-1 resize-none bg-transparent px-4 py-3 text-[15px] leading-relaxed text-app-ink placeholder:text-app-placeholder outline-none sm:px-5 sm:py-4"
            data-testid="composer-focus-sheet-textarea"
            disabled={disabled}
            maxLength={maxLength}
            onChange={(event) => {
              const caret =
                event.target.selectionStart ?? event.target.value.length;
              latestSelectionRef.current = {
                start: caret,
                end: event.target.selectionEnd ?? caret,
              };
              onEditBody(
                event.target.value,
                caret,
                (event.nativeEvent as InputEvent).inputType,
              );
            }}
            onCompositionEnd={() => {
              isComposingRef.current = false;
            }}
            onCompositionStart={() => {
              isComposingRef.current = true;
            }}
            onKeyDown={handleTextareaKeyDown}
            onKeyUp={(event) => syncSelectionFromElement(event.currentTarget)}
            onMouseUp={(event) => syncSelectionFromElement(event.currentTarget)}
            onPaste={onPaste}
            onSelect={(event) => syncSelectionFromElement(event.currentTarget)}
            placeholder={placeholder}
            readOnly={submitting}
            ref={textareaRef}
            value={body}
          />
        </div>

        <footer className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-app-border bg-app-surface-soft/35 px-4 py-2.5 sm:px-5">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <SendShortcutToolbarToggle
              disabled={disabled || submitting}
              testId="focus-sheet-send-shortcut-toggle"
            />
            <span className="hidden text-xs text-app-muted sm:inline">
              {t(m.newlineHint, { newlineKey: newlineKeyLabel })}
            </span>
          </div>
          <div className="ml-auto flex shrink-0 items-center gap-2">
            {promptOptimizeControls}
            <Button
              aria-keyshortcuts={sendShortcutAriaKeyShortcuts(sendShortcutMode)}
              aria-label={sendAriaLabel}
              data-testid="composer-focus-sheet-send"
              data-voice-risk="never"
              disabled={sendDisabled}
              onClick={() => onSend()}
              size="compact"
              title={sendTitle}
              tone="primary"
            >
              <Icon
                className="shrink-0"
                icon={isQueue ? Clock01Icon : ArrowUp02Icon}
                size={14}
              />
              <span>
                {isFollowUp
                  ? t(
                      isQueue
                        ? composerMessages.deliveryModeQueue
                        : composerMessages.deliveryModeSteer,
                    )
                  : sendKeyLabel}
              </span>
            </Button>
          </div>
        </footer>
      </div>
    </div>,
    document.body,
  );
}
