import { useId, useState } from "react";

import type { TeamHubActorRef } from "@/features/teamhub/teamhub-types";
import {
  findDocumentCandidates,
  findMessageSkillQuery,
  findSkillCandidates,
  findSlashCommandCandidates,
  findSlashCommandQuery,
  type ComposerSlashCommand,
  type MessageDocumentOption,
  type MessageSkillOption,
  type MessageSkillQuery,
} from "./message-composer-references";
import {
  findMessageMentionCandidates,
  findMessageMentionQuery,
  type MessageMentionQuery,
} from "./message-mentions";
import type { ComposerDraft } from "./use-composer-draft";

const mentionTabs = ["all", "people", "docs"] as const;
const peopleMentionTabs = ["all", "people"] as const;
export type MentionTab = (typeof mentionTabs)[number];

export type AtPickerItem =
  | { actor: TeamHubActorRef; kind: "actor" }
  | { document: MessageDocumentOption; kind: "document" };

export interface ComposerPickerInput {
  documentMentionsEnabled: boolean;
  draft: ComposerDraft;
  mentionOptions: TeamHubActorRef[];
  onDocumentQueryChange?: (query: string | null) => void;
  skillOptions: MessageSkillOption[];
  slashCommands?: readonly ComposerSlashCommand[];
}

const EMPTY_SLASH_COMMANDS: readonly ComposerSlashCommand[] = [];

/** The `@` mention picker, Agent `/` Skill picker, and Room `/` command picker. */
export function useComposerPicker({
  documentMentionsEnabled,
  draft: { documentOptions, selectedMentionsRef },
  mentionOptions,
  onDocumentQueryChange,
  skillOptions,
  slashCommands = EMPTY_SLASH_COMMANDS,
}: ComposerPickerInput) {
  const [mentionQuery, setMentionQuery] = useState<MessageMentionQuery | null>(
    null,
  );
  const [mentionSelection, setMentionSelection] = useState(0);
  const [mentionTab, setMentionTab] = useState<MentionTab>("all");
  const [skillQuery, setSkillQuery] = useState<MessageSkillQuery | null>(null);
  const [slashCommandQuery, setSlashCommandQuery] =
    useState<MessageMentionQuery | null>(null);
  const mentionListId = useId();
  const matchingRoomMentions = findMessageMentionCandidates(
    mentionQuery,
    mentionOptions,
  );
  const matchingDocuments = findDocumentCandidates(
    mentionQuery,
    documentMentionsEnabled ? documentOptions : [],
  );
  const availableMentionTabs = documentMentionsEnabled
    ? mentionTabs
    : peopleMentionTabs;
  const atPickerItems: AtPickerItem[] = [
    ...(mentionTab === "docs"
      ? []
      : matchingRoomMentions.map((actor) => ({
          actor,
          kind: "actor" as const,
        }))),
    ...(mentionTab === "people"
      ? []
      : matchingDocuments.map((document) => ({
          document,
          kind: "document" as const,
        }))),
  ];
  const matchingSkills = findSkillCandidates(skillQuery, skillOptions);
  const matchingSlashCommands = findSlashCommandCandidates(
    slashCommandQuery,
    slashCommands,
  );
  const selectablePickerIndices = skillQuery
    ? matchingSkills.map((_, index) => index)
    : slashCommandQuery
      ? matchingSlashCommands.map((_, index) => index)
      : atPickerItems.flatMap((item, index) =>
          isAtPickerItemSelectable(item) ? [index] : [],
        );
  const activePickerLength = selectablePickerIndices.length;
  const activeMentionIndex = selectablePickerIndices.includes(mentionSelection)
    ? mentionSelection
    : (selectablePickerIndices[0] ?? 0);

  /** Opens or closes the `@` picker and reports the Document query to the owner. */
  function applyMentionQuery(nextMentionQuery: MessageMentionQuery | null) {
    setMentionQuery(nextMentionQuery);
    onDocumentQueryChange?.(
      documentMentionsEnabled && nextMentionQuery
        ? nextMentionQuery.query
        : null,
    );
  }

  function updateMentionQuery(nextBody: string, cursor: number) {
    const nextMentionQuery = findMessageMentionQuery(nextBody, cursor);
    applyMentionQuery(nextMentionQuery);
    const nextSkillQuery = nextMentionQuery
      ? null
      : findMessageSkillQuery(nextBody, cursor, selectedMentionsRef.current);
    const resolvedSkillQuery =
      nextSkillQuery &&
      skillOptions.some((skill) => skill.agent.id === nextSkillQuery.agent.id)
        ? nextSkillQuery
        : null;
    setSkillQuery(resolvedSkillQuery);
    const nextSlashQuery =
      !nextMentionQuery && !resolvedSkillQuery && slashCommands.length > 0
        ? findSlashCommandQuery(nextBody, cursor)
        : null;
    setSlashCommandQuery(
      nextSlashQuery &&
        findSlashCommandCandidates(nextSlashQuery, slashCommands).length > 0
        ? nextSlashQuery
        : null,
    );
    setMentionSelection(0);
    // A fresh query opens the picker on the first tab, and so does jumping to
    // a different @ token. Narrowing or editing the same open query keeps the
    // tab the user chose — the tabs are clickable mid-query, and losing the
    // choice on every keystroke makes the Docs tab useless.
    if (nextMentionQuery && mentionQuery?.start !== nextMentionQuery.start)
      setMentionTab("all");
  }

  function closePicker() {
    applyMentionQuery(null);
    setSkillQuery(null);
    setSlashCommandQuery(null);
  }

  return {
    activeMentionIndex,
    activePickerLength,
    applyMentionQuery,
    atPickerItems,
    availableMentionTabs,
    closePicker,
    matchingSkills,
    matchingSlashCommands,
    mentionListId,
    mentionQuery,
    mentionTab,
    selectablePickerIndices,
    setMentionSelection,
    setMentionTab,
    setSkillQuery,
    setSlashCommandQuery,
    skillQuery,
    slashCommandQuery,
    updateMentionQuery,
  };
}

export type ComposerPicker = ReturnType<typeof useComposerPicker>;

export function adjacentSelectableIndex(
  indices: number[],
  current: number,
  direction: -1 | 1,
) {
  const position = Math.max(0, indices.indexOf(current));
  return indices[
    Math.min(indices.length - 1, Math.max(0, position + direction))
  ]!;
}

export function adjacentMentionTab(
  current: MentionTab,
  direction: -1 | 1,
  tabs: readonly MentionTab[],
) {
  const index = tabs.indexOf(current);
  return tabs[(index + direction + tabs.length) % tabs.length]!;
}

function isAtPickerItemSelectable(item: AtPickerItem) {
  return item.kind === "actor" || item.kind === "document";
}
