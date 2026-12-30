import type { KeyboardEvent } from "react";

import { isImeComposition } from "@/lib/ime";
import {
  DEFAULT_SEND_SHORTCUT_MODE,
  hasOpenForegroundModal,
  resolveComposerEnterAction,
  type SendShortcutMode,
} from "./composer-writing-ux-lingerx/send-shortcut-preference";
import type { ComposerSlashCommand } from "./message-composer-references";
import type { ComposerDraft } from "./use-composer-draft";
import type { ComposerHistory } from "./use-composer-history";
import {
  adjacentMentionTab,
  adjacentSelectableIndex,
  type ComposerPicker,
} from "./use-composer-picker";
import type { ComposerQuoteReply } from "./use-composer-quote-reply";
import type { ComposerReferenceInsertion } from "./use-composer-reference-insertion";
import type { ComposerSend } from "./use-composer-send";

export interface ComposerKeyDownInput {
  agentWorking?: boolean;
  clearReplyContext?: () => void;
  draft: ComposerDraft;
  history: ComposerHistory;
  insertion: ComposerReferenceInsertion;
  onOpenFocusSheet?: () => void;
  onSelectSlashCommand?: (command: ComposerSlashCommand) => void;
  picker: ComposerPicker;
  quoteReply: ComposerQuoteReply;
  sendShortcutMode?: SendShortcutMode;
  sending: ComposerSend;
}

/**
 * Picker navigation, sent-message history and Enter-to-send, deferring all
 * composer keydown handling during IME composition, including Safari's
 * post-compositionend confirming Enter (key code 229).
 */
export function useComposerKeyDown({
  agentWorking = false,
  clearReplyContext,
  draft: { isComposing },
  history: { step },
  insertion: { insertAtPickerItem, insertSkill },
  onOpenFocusSheet,
  onSelectSlashCommand,
  picker: {
    activeMentionIndex,
    activePickerLength,
    appDiscovery,
    atPickerItems,
    availableMentionTabs,
    closePicker,
    crystal,
    mentionQuery,
    mentionTab,
    rearviewMentions,
    selectablePickerIndices,
    setMentionSelection,
    setMentionTab,
    slashPickerItems,
    slashPickerOpen,
  },
  quoteReply: { dismissQuoteReply, stagedQuoteReply },
  sendShortcutMode = DEFAULT_SEND_SHORTCUT_MODE,
  sending: { send },
}: ComposerKeyDownInput) {
  function handleKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    // Defer Enter, picker navigation, and history while an IME owns the key,
    // including Safari's post-compositionend key code 229.
    if (isComposing.current || isImeComposition(event)) {
      return;
    }

    if (
      onOpenFocusSheet &&
      (event.metaKey || event.ctrlKey) &&
      event.shiftKey &&
      !event.altKey &&
      event.key.toLowerCase() === "e"
    ) {
      if (!hasOpenForegroundModal()) {
        event.preventDefault();
        event.stopPropagation();
        onOpenFocusSheet();
      }
      return;
    }

    const pickerOpen = Boolean(mentionQuery || slashPickerOpen);

    if (pickerOpen && activePickerLength) {
      if (event.key === "ArrowDown") {
        event.preventDefault();
        setMentionSelection(
          adjacentSelectableIndex(
            selectablePickerIndices,
            activeMentionIndex,
            1,
          ),
        );
        return;
      }
      if (event.key === "ArrowUp") {
        event.preventDefault();
        setMentionSelection(
          adjacentSelectableIndex(
            selectablePickerIndices,
            activeMentionIndex,
            -1,
          ),
        );
        return;
      }
      if (
        (event.key === "Enter" && !event.shiftKey) ||
        (event.key === "Tab" && !event.shiftKey)
      ) {
        event.preventDefault();
        if (slashPickerOpen) {
          const selected = slashPickerItems[activeMentionIndex];
          if (selected?.kind === "skill") {
            insertSkill(selected.skill);
          } else if (selected?.kind === "command") {
            onSelectSlashCommand?.(selected.command);
          }
        } else {
          insertAtPickerItem(atPickerItems[activeMentionIndex]!);
        }
        return;
      }
    }

    if (
      mentionQuery &&
      mentionQuery.query.length === 0 &&
      !event.altKey &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.shiftKey &&
      (event.key === "ArrowLeft" || event.key === "ArrowRight")
    ) {
      event.preventDefault();
      setMentionTab(
        adjacentMentionTab(
          mentionTab,
          event.key === "ArrowRight" ? 1 : -1,
          availableMentionTabs,
        ),
      );
      setMentionSelection(0);
      return;
    }

    if (
      pickerOpen &&
      (event.key === "Home" ||
        event.key === "End" ||
        (slashPickerOpen &&
          (event.key === "ArrowLeft" || event.key === "ArrowRight")))
    ) {
      closePicker();
      return;
    }

    if (event.key === "Escape" && pickerOpen) {
      event.preventDefault();
      event.stopPropagation();
      closePicker();
      return;
    }

    // The picker owns Escape while it is open, so a staged quote is only
    // dismissed once no suggestion is showing.
    if (event.key === "Escape" && stagedQuoteReply) {
      event.preventDefault();
      event.stopPropagation();
      dismissQuoteReply();
      return;
    }

    if (event.key === "Escape" && clearReplyContext) {
      event.preventDefault();
      event.stopPropagation();
      clearReplyContext();
      return;
    }

    if (
      (event.key === "ArrowUp" || event.key === "ArrowDown") &&
      !pickerOpen &&
      !event.altKey &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.shiftKey &&
      // Read-only while sending or in Voice Mode.
      !event.currentTarget.readOnly &&
      step(event.key === "ArrowUp" ? -1 : 1, event.currentTarget)
    ) {
      event.preventDefault();
      return;
    }

    const enterAction = resolveComposerEnterAction(
      event,
      sendShortcutMode,
      agentWorking,
    );
    // The open trail picker owns send shortcuts even without a selectable row.
    if (rearviewMentions && enterAction !== "ignore") {
      event.preventDefault();
      return;
    }
    if (enterAction === "ignore") {
      return;
    }
    event.preventDefault();
    // An empty or pending picker owns Enter until the user dismisses it.
    if (
      mentionQuery &&
      (mentionTab === "apps" ||
        mentionTab === "objects" ||
        (mentionTab === "all" &&
          (appDiscovery?.isLoading || crystal?.isLoading)))
    ) {
      return;
    }
    if (enterAction === "queue") {
      void send("queue");
      return;
    }
    void send();
  }

  return { handleKeyDown };
}
