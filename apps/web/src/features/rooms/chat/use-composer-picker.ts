import {
  useAtCrystalObjects,
  type CrystalPickerState,
} from "@/features/crystal-lingerx/use-at-crystal-objects";
import { useId, useMemo, useState } from "react";

import { matchesEveryonePickerQuery } from "@/features/teamhub/everyone-mention";
import type { TeamHubActorRef } from "@/features/teamhub/teamhub-types";
import { useT } from "@/i18n/use-translation";
import { agentComputerMessages } from "../agent-computer.messages";
import type { AgentComputerIdentity } from "../agent-computer-identity";
import {
  buildDocumentSearchIndex,
  buildSkillSearchIndex,
  buildSkillTokenMap,
  findDocumentCandidates,
  findMessageSkillQuery,
  findSkillCandidates,
  findSlashCommandCandidates,
  findSlashCommandQuery,
  skillOptionIdentityKey,
  skillOptionRecentKey,
  type ComposerSlashCommand,
  type ComposerSlashCommandSection,
  type MessageDocumentOption,
  type MessageSkillOption,
  type MessageSkillQuery,
  type MessageSkillSource,
  type SkillSourceFilter,
  type SlashCommandQuery,
  type SlashPickerItem,
} from "./message-composer-references";
import {
  findMessageMentionCandidates,
  findMessageMentionQuery,
  type MessageMentionQuery,
} from "./message-mentions";
import {
  type AtAppDiscoveryMenuState,
  useAtAppDiscovery,
} from "./at-app-discovery-lingerx";
import {
  type AtRearviewMenuState,
  useAtRearviewMentions,
} from "@/features/rearview-lingerx/use-at-rearview-mentions";
import type { RoomDraftScope } from "../room-drafts";
import type { ComposerDraft } from "./use-composer-draft";

const mentionTabs = ["all", "people", "docs"] as const;
const mentionTabsWithApps = ["all", "people", "docs", "apps"] as const;
const peopleMentionTabs = ["all", "people"] as const;
const peopleMentionTabsWithApps = ["all", "people", "apps"] as const;
const EMPTY_ACTORS: TeamHubActorRef[] = [];
const EMPTY_DOCUMENTS: MessageDocumentOption[] = [];
const EMPTY_AT_PICKER_ITEMS: AtPickerItem[] = [];
const EMPTY_SKILLS: MessageSkillOption[] = [];
const EMPTY_TOKEN_MAP: ReadonlyMap<string, string> = new Map();
export type MentionTab = (typeof mentionTabsWithApps)[number] | "objects";
export type { SkillSourceFilter, SlashPickerItem };

export type AtPickerItem =
  | { agentCount: number; kind: "everyone" }
  | { actor: TeamHubActorRef; kind: "actor" }
  | { document: MessageDocumentOption; kind: "document" };

export interface ComposerPickerInput {
  directAgent?: TeamHubActorRef;
  documentMentionsEnabled: boolean;
  draft: ComposerDraft;
  everyoneMentionAgentCount?: number;
  everyoneMentionEnabled?: boolean;
  historyScope?: RoomDraftScope;
  mentionComputerIdentities?: ReadonlyMap<string, AgentComputerIdentity>;
  mentionComputerLabels?: ReadonlyMap<string, string>;
  mentionOptions: TeamHubActorRef[];
  mentionTokenMap?: ReadonlyMap<string, string>;
  onDocumentQueryChange?: (query: string | null) => void;
  recentSkillKeys?: readonly string[];
  skillOptions: MessageSkillOption[];
  slashCommands?: readonly ComposerSlashCommand[];
}

const EMPTY_SLASH_COMMANDS: readonly ComposerSlashCommand[] = [];
const EMPTY_RECENT_SKILL_KEYS: readonly string[] = [];
const MAX_RECENT_PICKER_SKILLS = 3;

/** The `@` mention picker and unified `/` Skills & Room commands picker. */
export function useComposerPicker({
  directAgent,
  documentMentionsEnabled,
  draft,
  everyoneMentionAgentCount = 0,
  everyoneMentionEnabled = false,
  historyScope,
  mentionComputerIdentities,
  mentionComputerLabels,
  mentionOptions,
  mentionTokenMap,
  onDocumentQueryChange,
  recentSkillKeys = EMPTY_RECENT_SKILL_KEYS,
  skillOptions,
  slashCommands = EMPTY_SLASH_COMMANDS,
}: ComposerPickerInput) {
  const { documentOptions, selectedMentionsRef, selectedMentionTokensRef } =
    draft;
  const t = useT();
  const [mentionQuery, setMentionQuery] = useState<MessageMentionQuery | null>(
    null,
  );
  const [mentionSelection, setMentionSelection] = useState(0);
  const [mentionTab, setMentionTab] = useState<MentionTab>("all");
  const [skillQuery, setSkillQuery] = useState<MessageSkillQuery | null>(null);
  const [skillSourceFilter, setSkillSourceFilter] =
    useState<SkillSourceFilter>("all");
  const [slashCommandQuery, setSlashCommandQuery] =
    useState<SlashCommandQuery | null>(null);
  const mentionListId = useId();
  const hasNonEmptyMentionQuery = Boolean(mentionQuery?.query);

  /** Opens or closes the `@` picker and reports the Document query to the owner. */
  function applyMentionQuery(nextMentionQuery: MessageMentionQuery | null) {
    setMentionQuery((current) =>
      current &&
      nextMentionQuery &&
      current.start === nextMentionQuery.start &&
      current.end === nextMentionQuery.end &&
      current.query === nextMentionQuery.query
        ? current
        : nextMentionQuery,
    );
    onDocumentQueryChange?.(
      documentMentionsEnabled && nextMentionQuery
        ? nextMentionQuery.query
        : null,
    );
  }

  function closePicker() {
    applyMentionQuery(null);
    setSkillQuery(null);
    setSkillSourceFilter("all");
    setSlashCommandQuery(null);
  }

  const normalizedMentionTab: MentionTab =
    !documentMentionsEnabled && mentionTab === "docs" ? "all" : mentionTab;
  const crystal = useAtCrystalObjects({
    query: mentionQuery,
    tab: normalizedMentionTab,
    close: closePicker,
    draft,
    scope: JSON.stringify([historyScope?.accountId, historyScope?.tenantId]),
  });
  const appDiscoveryRaw = useAtAppDiscovery({
    closePicker,
    draft,
    historyScope,
    open: Boolean(mentionQuery) && normalizedMentionTab !== "objects",
    query: mentionQuery?.query ?? "",
    tab: normalizedMentionTab === "objects" ? "people" : normalizedMentionTab,
  });
  const rearviewRaw = useAtRearviewMentions({
    closePicker,
    draft,
    historyScope,
    mentionQuery,
    open: Boolean(mentionQuery),
    tab: normalizedMentionTab,
  });
  const baseTabs: readonly MentionTab[] = documentMentionsEnabled
    ? appDiscoveryRaw.enabled
      ? mentionTabsWithApps
      : mentionTabs
    : appDiscoveryRaw.enabled
      ? peopleMentionTabsWithApps
      : peopleMentionTabs;
  const availableMentionTabs: readonly MentionTab[] = crystal.enabled
    ? [...baseTabs, "objects"]
    : baseTabs;
  const effectiveMentionTab: MentionTab = availableMentionTabs.includes(
    normalizedMentionTab,
  )
    ? normalizedMentionTab
    : "all";
  const thisComputerSearchLabel = t(agentComputerMessages.thisComputer);
  const mentionExtraSearchText = useMemo(() => {
    if (
      !mentionComputerIdentities?.size &&
      !mentionComputerLabels?.size &&
      !mentionTokenMap?.size
    ) {
      return undefined;
    }
    const map = new Map<string, string>();
    for (const actor of mentionOptions) {
      const parts: string[] = [];
      const token = mentionTokenMap?.get(actor.id);
      if (token) parts.push(token.slice(1));
      const identity = mentionComputerIdentities?.get(actor.id);
      if (identity) {
        parts.push(identity.computer.displayName, identity.computer.shortLabel);
        if (identity.computer.ownerLabel) {
          parts.push(identity.computer.ownerLabel);
        }
        if (identity.computer.ownerDisplayName) {
          parts.push(identity.computer.ownerDisplayName);
        }
        if (identity.computer.isThisComputer) {
          parts.push(thisComputerSearchLabel);
        }
      } else {
        const label = mentionComputerLabels?.get(actor.id);
        if (label) parts.push(label);
      }
      if (parts.length > 0) {
        map.set(actor.id, parts.join(" "));
      }
    }
    return map.size > 0 ? map : undefined;
  }, [
    mentionComputerIdentities,
    mentionComputerLabels,
    mentionOptions,
    mentionTokenMap,
    thisComputerSearchLabel,
  ]);
  const matchingRoomMentions = useMemo(() => {
    if (
      !mentionQuery ||
      effectiveMentionTab === "docs" ||
      effectiveMentionTab === "apps"
    ) {
      return EMPTY_ACTORS;
    }
    return findMessageMentionCandidates(
      mentionQuery,
      mentionOptions,
      mentionExtraSearchText,
    );
  }, [
    effectiveMentionTab,
    mentionExtraSearchText,
    mentionOptions,
    mentionQuery,
  ]);
  const needsDocumentSearchIndex =
    documentMentionsEnabled &&
    effectiveMentionTab !== "people" &&
    effectiveMentionTab !== "apps" &&
    hasNonEmptyMentionQuery &&
    documentOptions.length > 0;
  const documentSearchIndex = useMemo(
    () =>
      needsDocumentSearchIndex
        ? buildDocumentSearchIndex(documentOptions)
        : null,
    [documentOptions, needsDocumentSearchIndex],
  );
  const matchingDocuments = useMemo(() => {
    if (
      !documentMentionsEnabled ||
      !mentionQuery ||
      effectiveMentionTab === "people" ||
      effectiveMentionTab === "apps"
    ) {
      return EMPTY_DOCUMENTS;
    }
    if (!mentionQuery.query) {
      return documentOptions;
    }
    return findDocumentCandidates(
      mentionQuery,
      documentOptions,
      documentSearchIndex ?? undefined,
    );
  }, [
    documentMentionsEnabled,
    documentOptions,
    documentSearchIndex,
    effectiveMentionTab,
    mentionQuery,
  ]);
  const atPickerItems = useMemo<AtPickerItem[]>(() => {
    if (
      !mentionQuery ||
      effectiveMentionTab === "apps" ||
      effectiveMentionTab === "objects"
    ) {
      return EMPTY_AT_PICKER_ITEMS;
    }
    const items: AtPickerItem[] = [];
    if (effectiveMentionTab !== "docs") {
      if (
        everyoneMentionEnabled &&
        matchesEveryonePickerQuery(mentionQuery.query)
      ) {
        items.push({
          agentCount: everyoneMentionAgentCount,
          kind: "everyone",
        });
      }
      for (const actor of matchingRoomMentions) {
        items.push({ actor, kind: "actor" });
      }
    }
    if (effectiveMentionTab !== "people") {
      for (const document of matchingDocuments) {
        items.push({ document, kind: "document" });
      }
    }
    return items;
  }, [
    effectiveMentionTab,
    everyoneMentionAgentCount,
    everyoneMentionEnabled,
    matchingDocuments,
    matchingRoomMentions,
    mentionQuery,
  ]);
  const hasSkillQuery = skillQuery !== null;
  const hasNonEmptySkillQuery = Boolean(skillQuery?.query);
  const skillTokenMap = useMemo(
    () =>
      hasSkillQuery && skillOptions.length > 0
        ? buildSkillTokenMap(skillOptions)
        : EMPTY_TOKEN_MAP,
    [hasSkillQuery, skillOptions],
  );
  const skillSearchIndex = useMemo(
    () =>
      hasNonEmptySkillQuery && skillOptions.length > 0
        ? buildSkillSearchIndex(skillOptions, skillTokenMap)
        : null,
    [hasNonEmptySkillQuery, skillOptions, skillTokenMap],
  );
  // Sources available within the active skill scope (before applying source filter).
  const availableSkillSources = useMemo<readonly SkillSourceFilter[]>(() => {
    if (!skillQuery) return ["all"];
    const scoped = skillQuery.agent
      ? skillOptions.filter((skill) => skill.agent.id === skillQuery.agent!.id)
      : skillOptions;
    const sources = new Set<MessageSkillSource>();
    for (const skill of scoped) {
      sources.add(skill.source ?? "custom");
    }
    if (sources.size <= 1) return ["all"];
    const ordered: SkillSourceFilter[] = ["all"];
    if (sources.has("custom")) ordered.push("custom");
    if (sources.has("local")) ordered.push("local");
    if (sources.has("builtin")) ordered.push("builtin");
    return ordered;
  }, [skillOptions, skillQuery]);
  const effectiveSkillSourceFilter = availableSkillSources.includes(
    skillSourceFilter,
  )
    ? skillSourceFilter
    : "all";
  const matchingSkills = useMemo(() => {
    if (!skillQuery) return EMPTY_SKILLS;
    return findSkillCandidates(
      skillQuery,
      skillOptions,
      skillSearchIndex ?? undefined,
      effectiveSkillSourceFilter,
    );
  }, [effectiveSkillSourceFilter, skillOptions, skillQuery, skillSearchIndex]);
  const matchingSlashCommands = useMemo(
    () => findSlashCommandCandidates(slashCommandQuery, slashCommands),
    [slashCommandQuery, slashCommands],
  );
  const isChainedSlashQuery = Boolean(
    slashCommandQuery?.precedingCommands?.length,
  );
  const slashPickerItems = useMemo<readonly SlashPickerItem[]>(() => {
    const items: SlashPickerItem[] = [];
    const seenRecent = new Set<string>();
    if (!isChainedSlashQuery) {
      if (
        skillQuery &&
        !skillQuery.query &&
        effectiveSkillSourceFilter === "all" &&
        recentSkillKeys.length > 0
      ) {
        const rankByKey = new Map(
          recentSkillKeys.map((key, index) => [key, index] as const),
        );
        const recentMatches = matchingSkills
          .filter((skill) => rankByKey.has(skillOptionRecentKey(skill)))
          .sort(
            (left, right) =>
              (rankByKey.get(skillOptionRecentKey(left)) ?? 999) -
              (rankByKey.get(skillOptionRecentKey(right)) ?? 999),
          )
          .slice(0, MAX_RECENT_PICKER_SKILLS);
        for (const skill of recentMatches) {
          seenRecent.add(skillOptionIdentityKey(skill));
          items.push({ kind: "skill", section: "recent", skill });
        }
      }
      for (const skill of matchingSkills) {
        if (seenRecent.has(skillOptionIdentityKey(skill))) continue;
        items.push({ kind: "skill", section: "skills", skill });
      }
    }
    if (!skillQuery?.explicitAgent && matchingSlashCommands.length > 0) {
      const sectionOrder: readonly ComposerSlashCommandSection[] = [
        "engine",
        "room",
        "session",
      ];
      for (const section of sectionOrder) {
        for (const command of matchingSlashCommands) {
          if ((command.section ?? "room") === section) {
            items.push({ kind: "command", command });
          }
        }
      }
    }
    return items;
  }, [
    effectiveSkillSourceFilter,
    isChainedSlashQuery,
    matchingSkills,
    matchingSlashCommands,
    recentSkillKeys,
    skillQuery,
  ]);
  const slashPickerOpen = Boolean(
    !mentionQuery &&
    (slashPickerItems.length > 0 ||
      (skillQuery &&
        (skillQuery.explicitAgent || effectiveSkillSourceFilter !== "all"))),
  );
  const selectablePickerIndices = useMemo(() => {
    if (slashPickerOpen) {
      return slashPickerItems.map((_, index) => index);
    }
    if (!mentionQuery) return [];
    const baseIndices = atPickerItems.flatMap((item, index) =>
      isAtPickerItemSelectable(item) ? [index] : [],
    );
    if (appDiscoveryRaw.selectableCount > 0) {
      const offset = atPickerItems.length;
      for (let index = 0; index < appDiscoveryRaw.selectableCount; index += 1) {
        baseIndices.push(offset + index);
      }
    }
    if (rearviewRaw.selectableCount > 0) {
      const offset = atPickerItems.length + appDiscoveryRaw.selectableCount;
      for (let index = 0; index < rearviewRaw.selectableCount; index += 1) {
        baseIndices.push(offset + index);
      }
    }
    const offset =
      atPickerItems.length +
      appDiscoveryRaw.selectableCount +
      rearviewRaw.selectableCount;
    for (let i = 0; i < crystal.items.length; i++) baseIndices.push(offset + i);
    return baseIndices;
  }, [
    crystal.items.length,
    appDiscoveryRaw.selectableCount,
    atPickerItems,
    mentionQuery,
    rearviewRaw.selectableCount,
    slashPickerItems,
    slashPickerOpen,
  ]);
  const activePickerLength = selectablePickerIndices.length;
  const activeMentionIndex =
    selectablePickerIndices[mentionSelection] === mentionSelection ||
    selectablePickerIndices.includes(mentionSelection)
      ? mentionSelection
      : (selectablePickerIndices[0] ?? 0);

  const appDiscovery: AtAppDiscoveryMenuState | undefined =
    appDiscoveryRaw.enabled && effectiveMentionTab !== "objects"
      ? {
          activeIndex: activeMentionIndex,
          hasContent: appDiscoveryRaw.hasContent,
          isError: appDiscoveryRaw.isError,
          isLoading: appDiscoveryRaw.isLoading,
          isOffline: appDiscoveryRaw.isOffline,
          listId: mentionListId,
          offset: atPickerItems.length,
          onSelectionChange: setMentionSelection,
          query: mentionQuery?.query ?? "",
          registerNavigate: appDiscoveryRaw.registerNavigate,
          selectApp: appDiscoveryRaw.selectApp,
          showOfflineNoticeInAll: appDiscoveryRaw.showOfflineNoticeInAll,
          tab: effectiveMentionTab,
          visibleApps: appDiscoveryRaw.visibleApps,
        }
      : undefined;

  const rearviewOffset = atPickerItems.length + appDiscoveryRaw.selectableCount;
  const rearviewMentions: AtRearviewMenuState | undefined =
    rearviewRaw.hasContent
      ? {
          activeIndex: activeMentionIndex,
          desktopAvailable: rearviewRaw.desktopAvailable,
          entries: rearviewRaw.visibleEntries,
          hasContent: rearviewRaw.hasContent,
          isLoading: rearviewRaw.isLoading,
          listId: mentionListId,
          offset: rearviewOffset,
          onSelectionChange: setMentionSelection,
          query: mentionQuery?.query ?? "",
          registerNavigate: rearviewRaw.registerNavigate,
          selectEntry: rearviewRaw.selectEntry,
        }
      : undefined;

  const crystalMentions: CrystalPickerState | undefined = crystal.items.length
    ? {
        items: crystal.items,
        choose: crystal.choose,
        offset: rearviewOffset + rearviewRaw.selectableCount,
        activeIndex: activeMentionIndex,
        listId: mentionListId,
        highlight: setMentionSelection,
      }
    : undefined;
  function wrapInsertion<
    T extends { insertAtPickerItem: (item: AtPickerItem) => void },
  >(insertion: T): T {
    return {
      ...insertion,
      insertAtPickerItem(item: AtPickerItem) {
        if (crystalMentions && activeMentionIndex >= crystalMentions.offset) {
          const c = crystal.items[activeMentionIndex - crystalMentions.offset];
          if (c) crystal.choose(c);
          return;
        }
        if (activeMentionIndex >= rearviewOffset) {
          const entry =
            rearviewRaw.visibleEntries[activeMentionIndex - rearviewOffset];
          if (entry) {
            rearviewRaw.selectEntry(entry);
          }
          return;
        }
        if (activeMentionIndex >= atPickerItems.length) {
          const app =
            appDiscoveryRaw.visibleApps[
              activeMentionIndex - atPickerItems.length
            ];
          if (app) {
            appDiscoveryRaw.selectApp(app);
          }
          return;
        }
        insertion.insertAtPickerItem(item);
      },
    };
  }

  function updateMentionQuery(nextBody: string, cursor: number) {
    const nextMentionQuery = findMessageMentionQuery(nextBody, cursor);
    applyMentionQuery(nextMentionQuery);
    const hasAnySkills = skillOptions.length > 0;
    const rawSkillQuery =
      !nextMentionQuery && hasAnySkills
        ? findMessageSkillQuery(nextBody, cursor, selectedMentionsRef.current, {
            allowUnscoped: true,
            directAgent,
            mentionTokens: selectedMentionTokensRef.current,
          })
        : null;

    const scopedHasSkills = rawSkillQuery
      ? rawSkillQuery.agent
        ? skillOptions.some(
            (skill) => skill.agent.id === rawSkillQuery.agent!.id,
          )
        : hasAnySkills
      : false;

    const candidateSlashQuery =
      !nextMentionQuery &&
      !rawSkillQuery?.explicitAgent &&
      slashCommands.length > 0
        ? findSlashCommandQuery(nextBody, cursor)
        : null;

    const matchingCommands = candidateSlashQuery
      ? findSlashCommandCandidates(candidateSlashQuery, slashCommands)
      : [];

    const chainedCommandActive = Boolean(
      candidateSlashQuery?.precedingCommands?.length &&
      matchingCommands.length > 0,
    );

    let resolvedSkillQuery: MessageSkillQuery | null = null;
    if (rawSkillQuery && scopedHasSkills && !chainedCommandActive) {
      if (rawSkillQuery.explicitAgent) {
        resolvedSkillQuery = rawSkillQuery;
      } else {
        const anySkillMatches =
          rawSkillQuery.query.length === 0 ||
          findSkillCandidates(
            rawSkillQuery,
            skillOptions,
            skillSearchIndex ?? undefined,
            "all",
          ).length > 0;
        // For unscoped or direct-room `/`, open when query is empty or matches at least one skill.
        if (anySkillMatches) {
          resolvedSkillQuery = rawSkillQuery;
        }
      }
    }

    const prevSkillStart = skillQuery?.start;
    setSkillQuery((current) =>
      current &&
      resolvedSkillQuery &&
      current.start === resolvedSkillQuery.start &&
      current.end === resolvedSkillQuery.end &&
      current.query === resolvedSkillQuery.query &&
      current.agent?.id === resolvedSkillQuery.agent?.id &&
      current.explicitAgent === resolvedSkillQuery.explicitAgent &&
      current.scopedToAgent === resolvedSkillQuery.scopedToAgent &&
      current.atLineStart === resolvedSkillQuery.atLineStart
        ? current
        : resolvedSkillQuery,
    );
    if (resolvedSkillQuery && prevSkillStart !== resolvedSkillQuery.start) {
      setSkillSourceFilter("all");
    }

    setSlashCommandQuery(
      candidateSlashQuery && matchingCommands.length > 0
        ? candidateSlashQuery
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

  return {
    activeMentionIndex,
    activePickerLength,
    appDiscovery,
    applyMentionQuery,
    atPickerItems,
    availableMentionTabs,
    availableSkillSources,
    closePicker,
    effectiveSkillSourceFilter,
    matchingSkills,
    matchingSlashCommands,
    mentionListId,
    mentionQuery,
    mentionTab: effectiveMentionTab,
    rearviewComposer: {
      appendPublicTrailToBody: rearviewRaw.appendPublicTrailToBody,
      attachedEntries: rearviewRaw.attachedEntries,
      clearAttachedEntries: rearviewRaw.clearAttachedEntries,
      jumpToSourceRoom: rearviewRaw.jumpToSourceRoom,
      registerNavigate: rearviewRaw.registerNavigate,
      removeAttachedEntry: rearviewRaw.removeAttachedEntry,
    },
    crystal,
    crystalMentions,
    rearviewMentions,
    selectablePickerIndices,
    setMentionSelection,
    setMentionTab,
    setSkillQuery,
    setSkillSourceFilter,
    setSlashCommandQuery,
    skillQuery,
    skillTokenMap,
    slashCommandQuery,
    slashPickerItems,
    slashPickerOpen,
    updateMentionQuery,
    wrapInsertion,
  };
}

export type ComposerPicker = ReturnType<typeof useComposerPicker>;

export function adjacentSelectableIndex(
  indices: number[],
  current: number,
  direction: -1 | 1,
) {
  const position =
    indices[current] === current
      ? current
      : Math.max(0, indices.indexOf(current));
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
  return (
    item.kind === "everyone" ||
    item.kind === "actor" ||
    item.kind === "document"
  );
}
