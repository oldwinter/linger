import { EVERYONE_MENTION_TOKEN } from "@/features/teamhub/everyone-mention";
import type { TeamHubActorRef } from "@/features/teamhub/teamhub-types";
import { translate } from "@/i18n/language";
import { composerMessages } from "./composer.messages";
import type { MessageComposerProps } from "./message-composer";
import {
  formatDocumentToken,
  editDocumentReferences,
  formatSkillToken,
  type MessageDocumentOption,
  type MessageSkillOption,
  replaceComposerToken,
} from "./message-composer-references";
import {
  formatMentionToken,
  lookupMentionToken,
  replaceMessageMention,
} from "./message-mentions";
import type { ComposerDraft } from "./use-composer-draft";
import type { AtPickerItem, ComposerPicker } from "./use-composer-picker";

export interface ComposerReferenceInsertionInput {
  draft: ComposerDraft;
  mentionTokenMap?: ReadonlyMap<string, string>;
  onSkillSelected?: (skill: MessageSkillOption) => void;
  picker: ComposerPicker;
  resolveDocumentLink?: MessageComposerProps["resolveDocumentLink"];
  skillOptions: MessageSkillOption[];
}

/** Inserts picked or imperatively added people, Documents, and Skills. */
export function useComposerReferenceInsertion({
  draft: {
    body,
    bodyRef,
    documentContexts,
    documentOptions,
    pendingCaretRef,
    resolvingDocumentLinksRef,
    selectedDocumentsRef,
    selectedMentionsRef,
    selectedMentionTokensRef,
    selectedSkillsRef,
    setMessageError,
    setResolvedDocumentOptions,
    setResolvingDocumentLinks,
    textareaRef,
    updateBody,
  },
  mentionTokenMap,
  onSkillSelected,
  picker: { closePicker, mentionQuery, setMentionSelection, skillQuery },
  resolveDocumentLink,
  skillOptions,
}: ComposerReferenceInsertionInput) {
  function resolveInsertionMentionToken(actor: TeamHubActorRef) {
    const pinned = selectedMentionTokensRef.current[actor.id];
    if (pinned && body.includes(pinned)) {
      return pinned;
    }
    return lookupMentionToken(actor, mentionTokenMap);
  }

  function recordSelectedMention(actor: TeamHubActorRef, token: string) {
    if (!selectedMentionsRef.current.some((item) => item.id === actor.id)) {
      selectedMentionsRef.current = [...selectedMentionsRef.current, actor];
    }
    if (token !== formatMentionToken(actor)) {
      selectedMentionTokensRef.current = {
        ...selectedMentionTokensRef.current,
        [actor.id]: token,
      };
    }
  }

  function insertMention(actor: TeamHubActorRef) {
    if (!mentionQuery) {
      return;
    }

    const token = resolveInsertionMentionToken(actor);
    const next = replaceMessageMention(body, mentionQuery, actor, token);
    pendingCaretRef.current = next.cursor;
    selectedDocumentsRef.current = selectedDocumentsRef.current.filter(
      (item) => item.token !== token,
    );
    recordSelectedMention(actor, token);
    updateBody(next.body);
    closePicker();
    setMentionSelection(0);
  }

  function insertEveryoneMention() {
    if (!mentionQuery) {
      return;
    }
    const next = replaceComposerToken(
      body,
      mentionQuery,
      EVERYONE_MENTION_TOKEN,
    );
    pendingCaretRef.current = next.cursor;
    updateBody(next.body);
    closePicker();
    setMentionSelection(0);
  }

  function insertAtPickerItem(item: AtPickerItem) {
    if (item.kind === "everyone") {
      insertEveryoneMention();
      return;
    }
    if (item.kind === "actor") {
      insertMention(item.actor);
      return;
    }
    insertDocument(item.document);
  }

  function insertDocument(document: MessageDocumentOption) {
    if (!mentionQuery) return;
    if (document.requiresRoomBinding) {
      if (!resolveDocumentLink || !document.tenantId) {
        setMessageError(translate(composerMessages.documentCannotBeShared));
        return;
      }
      const selection = mentionQuery;
      const initialBody = body;
      resolvingDocumentLinksRef.current += 1;
      setResolvingDocumentLinks(resolvingDocumentLinksRef.current);
      setMessageError(null);
      closePicker();
      void resolveDocumentLink({
        bindToRoom: true,
        documentId: document.documentId,
        tenantId: document.tenantId,
      })
        .then((resolved) => {
          if (bodyRef.current !== initialBody) return;
          const token = formatDocumentToken(resolved, documentOptions);
          const next = replaceComposerToken(initialBody, selection, token);
          pendingCaretRef.current = next.cursor;
          setResolvedDocumentOptions((current) => [
            ...current.filter(
              (item) => item.documentId !== resolved.documentId,
            ),
            resolved,
          ]);
          selectedDocumentsRef.current = editDocumentReferences(
            initialBody,
            next.body,
            next.cursor,
            selectedDocumentsRef.current,
            { start: selection.start, token, documentId: resolved.documentId },
          );
          updateBody(next.body, documentContexts, [
            ...documentOptions.filter(
              (item) => item.documentId !== resolved.documentId,
            ),
            resolved,
          ]);
        })
        .catch(() =>
          setMessageError(translate(composerMessages.documentShareFailed)),
        )
        .finally(() => {
          resolvingDocumentLinksRef.current = Math.max(
            0,
            resolvingDocumentLinksRef.current - 1,
          );
          setResolvingDocumentLinks(resolvingDocumentLinksRef.current);
        });
      return;
    }
    const token = formatDocumentToken(document, documentOptions);
    const next = replaceComposerToken(body, mentionQuery, token);
    pendingCaretRef.current = next.cursor;
    // Pin the selection: the catalog may drop it once the search query closes.
    setResolvedDocumentOptions((current) => [
      ...current.filter((item) => item.documentId !== document.documentId),
      document,
    ]);
    selectedMentionsRef.current = selectedMentionsRef.current.filter(
      (actor) =>
        lookupMentionToken(actor, selectedMentionTokensRef.current) !== token,
    );
    selectedDocumentsRef.current = editDocumentReferences(
      body,
      next.body,
      next.cursor,
      selectedDocumentsRef.current,
      { start: mentionQuery.start, token, documentId: document.documentId },
    );
    updateBody(next.body);
    closePicker();
  }

  function insertSkill(skill: MessageSkillOption) {
    if (!skillQuery) return;
    const token = formatSkillToken(skill, skillOptions);
    const needsAgentPrefix = !skillQuery.scopedToAgent;
    const agentMentionToken = needsAgentPrefix
      ? resolveInsertionMentionToken(skill.agent)
      : undefined;
    const insertedText = agentMentionToken
      ? `${agentMentionToken} ${token}`
      : token;
    const next = replaceComposerToken(body, skillQuery, insertedText);
    pendingCaretRef.current = next.cursor;
    if (agentMentionToken) {
      recordSelectedMention(skill.agent, agentMentionToken);
    }
    if (skill.structured !== false) {
      selectedSkillsRef.current = [
        ...selectedSkillsRef.current.filter(
          (item) => !(item.target === skill.agent.id && item.token === token),
        ),
        {
          manifestVersion: skill.manifestVersion,
          skillId: skill.skillId,
          target: skill.agent.id,
          token,
        },
      ];
    }
    onSkillSelected?.(skill);
    updateBody(next.body);
    closePicker();
  }

  function insertMentionAtCursor(
    actor: TeamHubActorRef,
    options?: { focus?: boolean },
  ) {
    const textarea = textareaRef.current;
    // Several early clicks may arrive in one commit, before the DOM catches up.
    const current = bodyRef.current;
    const pending = current === body ? null : pendingCaretRef.current;
    const cursor = pending ?? textarea?.selectionStart ?? current.length;
    const before = current.slice(0, cursor);
    const after = current.slice(pending ?? textarea?.selectionEnd ?? cursor);
    const prefix = before.length > 0 && !/\s$/.test(before) ? " " : "";
    const suffix = after.length === 0 || !/^\s/.test(after) ? " " : "";
    const token = resolveInsertionMentionToken(actor);
    const nextBody = `${before}${prefix}${token}${suffix}${after}`;
    const caret = before.length + prefix.length + token.length + suffix.length;
    // A follow-up placed while the reader is elsewhere must not take focus.
    if (options?.focus !== false || document.activeElement === textarea)
      pendingCaretRef.current = caret;
    recordSelectedMention(actor, token);
    updateBody(nextBody);
    closePicker();
  }

  function insertEveryoneMentionAtCursor(options?: { focus?: boolean }) {
    const textarea = textareaRef.current;
    const cursor = textarea?.selectionStart ?? body.length;
    const before = body.slice(0, cursor);
    const after = body.slice(textarea?.selectionEnd ?? cursor);
    const prefix = before.length > 0 && !/\s$/.test(before) ? " " : "";
    const suffix = after.length === 0 || !/^\s/.test(after) ? " " : "";
    const nextBody = `${before}${prefix}${EVERYONE_MENTION_TOKEN}${suffix}${after}`;
    const caret =
      before.length +
      prefix.length +
      EVERYONE_MENTION_TOKEN.length +
      suffix.length;
    if (options?.focus !== false || document.activeElement === textarea)
      pendingCaretRef.current = caret;
    updateBody(nextBody);
    closePicker();
  }

  return {
    insertAtPickerItem,
    insertEveryoneMentionAtCursor,
    insertMentionAtCursor,
    insertSkill,
  };
}

export type ComposerReferenceInsertion = ReturnType<
  typeof useComposerReferenceInsertion
>;
