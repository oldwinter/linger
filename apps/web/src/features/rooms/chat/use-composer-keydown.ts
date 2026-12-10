import type { KeyboardEvent } from "react";

import { isImeComposition } from "@/lib/ime";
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
  onSelectSlashCommand?: (command: ComposerSlashCommand) => void;
  picker: ComposerPicker;
  quoteReply: ComposerQuoteReply;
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
  onSelectSlashCommand,
  picker: {
    activeMentionIndex,
    activePickerLength,
    applyMentionQuery,
    atPickerItems,
    availableMentionTabs,
    matchingSkills,
    matchingSlashCommands,
    mentionQuery,
    mentionTab,
    selectablePickerIndices,
    setMentionSelection,
    setMentionTab,
    setSkillQuery,
    setSlashCommandQuery,
    skillQuery,
    slashCommandQuery,
  },
  quoteReply: { dismissQuoteReply, stagedQuoteReply },
  sending: { send },
}: ComposerKeyDownInput) {
  function handleKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    // Defer Enter, picker navigation, and history while an IME owns the key,
    // including Safari's post-compositionend key code 229.
    if (isComposing.current || isImeComposition(event)) {
      return;
    }

    const pickerOpen = Boolean(mentionQuery || skillQuery || slashCommandQuery);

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
        if (skillQuery) {
          insertSkill(matchingSkills[activeMentionIndex]!);
        } else if (slashCommandQuery) {
          const selected = matchingSlashCommands[activeMentionIndex];
          if (selected) onSelectSlashCommand?.(selected);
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
        (Boolean(skillQuery || slashCommandQuery) &&
          (event.key === "ArrowLeft" || event.key === "ArrowRight")))
    ) {
      applyMentionQuery(null);
      setSkillQuery(null);
      setSlashCommandQuery(null);
      return;
    }

    if (event.key === "Escape" && pickerOpen) {
      event.preventDefault();
      event.stopPropagation();
      applyMentionQuery(null);
      setSkillQuery(null);
      setSlashCommandQuery(null);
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
      !mentionQuery &&
      !skillQuery &&
      !slashCommandQuery &&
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

    if (event.key !== "Enter") {
      return;
    }
    // While an Agent is working, Cmd/Ctrl+Shift+Enter or Alt+Enter sends
    // immediately as a mid-flight steer without toggling Queue | Steer first.
    const wantsDirectSteer =
      agentWorking &&
      (((event.metaKey || event.ctrlKey) && event.shiftKey && !event.altKey) ||
        (event.altKey && !event.metaKey && !event.ctrlKey && !event.shiftKey));
    if (wantsDirectSteer) {
      event.preventDefault();
      void send("steer");
      return;
    }
    if (event.shiftKey) {
      return;
    }
    event.preventDefault();
    void send();
  }

  return { handleKeyDown };
}
