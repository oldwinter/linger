import {
  FileCodeIcon,
  FileEditIcon,
  LaptopIcon,
  Layers01Icon,
  MagicWand01Icon,
  Settings01Icon,
} from "@hugeicons/core-free-icons";
import { lazy, startTransition, useLayoutEffect, useRef } from "react";

import { Icon } from "@/components/ui/icon";
import { formatLocalSkillRuntimeLabel } from "@/features/skills/skill-frontmatter";
import type { TeamHubActorRef } from "@/features/teamhub/teamhub-types";
import { RichMessage, useT } from "@/i18n/use-translation";
import { isImeComposition } from "@/lib/ime";

import { ActorAvatar } from "../members/actor-avatar";
import { composerMessages } from "./composer.messages";
import type { TemplateTarget } from "./fill-in-templates-lingerx/template-picker";
import { templateMessages } from "./fill-in-templates-lingerx/templates.messages";
import {
  lookupSkillToken,
  skillOptionIdentityKey,
  type ComposerSlashBadge,
  type ComposerSlashCommand,
  type ComposerSlashCommandSection,
  type MessageSkillOption,
  type MessageSkillQuery,
  type MessageSkillSource,
  type SkillSourceFilter,
  type SlashPickerItem,
} from "./message-composer-references";
import { runtimeSlashMessages } from "./runtime-slash-lingerx/runtime-slash.messages";

const TemplatePicker = lazy(async () => ({
  default: (await import("./fill-in-templates-lingerx/template-picker"))
    .TemplatePicker,
}));

function skillSourceBadgeLabel(
  skill: MessageSkillOption,
  t: ReturnType<typeof useT>,
): string {
  const source: MessageSkillSource = skill.source ?? "custom";
  if (source === "builtin") return t(composerMessages.skillSourceBuiltin);
  if (source === "local") {
    return skill.localRuntime
      ? t(composerMessages.skillSourceLocalWithRuntime, {
          runtime: formatLocalSkillRuntimeLabel(skill.localRuntime),
        })
      : t(composerMessages.skillSourceLocal);
  }
  return t(composerMessages.skillSourceCustom);
}

function skillFilterLabel(
  filter: SkillSourceFilter,
  t: ReturnType<typeof useT>,
): string {
  switch (filter) {
    case "all":
      return t(composerMessages.skillFilterAll);
    case "custom":
      return t(composerMessages.skillFilterCustom);
    case "builtin":
      return t(composerMessages.skillFilterBuiltin);
    case "local":
      return t(composerMessages.skillFilterLocal);
  }
}

function skillRowIcon(source: MessageSkillSource | undefined) {
  if (source === "local") return LaptopIcon;
  if (source === "builtin") return Layers01Icon;
  return FileCodeIcon;
}

function commandSectionTitle(
  section: ComposerSlashCommandSection | undefined,
  roomActionsLabel: string,
  t: ReturnType<typeof useT>,
): string {
  switch (section) {
    case "engine":
      return t(runtimeSlashMessages.sectionEngineModes);
    case "session":
      return t(runtimeSlashMessages.sectionSessionShortcuts);
    case "room":
    default:
      return roomActionsLabel;
  }
}

function commandBadgeLabel(
  badge: ComposerSlashBadge | undefined,
  t: ReturnType<typeof useT>,
): string | null {
  if (badge === "quotaHeavy") return t(runtimeSlashMessages.badgeQuotaHeavy);
  if (badge === "paidPlanOnly") return t(runtimeSlashMessages.badgePaidPlan);
  return null;
}

/**
 * Unified `/` floating command palette supporting:
 * - Compact single-section Room actions menu when only legacy room actions match
 * - Grouped Raycast x Orca layered two-pane palette (Engine modes, Room actions,
 *   Session shortcuts, Recent & Skills) with monochrome badges and right-hand
 *   detail inspector that collapses cleanly to single column on mobile viewports.
 */
export function ComposerSlashMenu({
  activeIndex,
  availableSources,
  items,
  listId,
  onManageSkills,
  onSelectCommand,
  onSelectSkill,
  onSelectionChange,
  onSourceFilterChange,
  sectionLabel,
  skillQuery,
  sourceFilter,
  templateTarget,
  tokenMap,
}: {
  activeIndex: number;
  availableSources: readonly SkillSourceFilter[];
  items: readonly SlashPickerItem[];
  listId: string;
  onManageSkills?: (scopedAgent?: TeamHubActorRef | null) => void;
  onSelectCommand: (command: ComposerSlashCommand) => void;
  onSelectSkill: (skill: MessageSkillOption) => void;
  onSelectionChange: (index: number) => void;
  onSourceFilterChange: (filter: SkillSourceFilter) => void;
  sectionLabel?: string;
  skillQuery: MessageSkillQuery | null;
  sourceFilter: SkillSourceFilter;
  templateTarget: TemplateTarget | null;
  tokenMap: ReadonlyMap<string, string>;
}) {
  const t = useT();
  const listRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    listRef.current
      ?.querySelector<HTMLElement>('[aria-selected="true"]')
      ?.scrollIntoView?.({ block: "nearest" });
  }, [activeIndex, templateTarget?.open]);

  if (templateTarget?.open) {
    return <TemplatePicker listId={listId} target={templateTarget} />;
  }
  const templateButton = templateTarget ? (
    <button
      className="inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-xs font-medium text-app-ink hover:bg-app-hover focus-visible:ring-2 focus-visible:ring-ring [@media(pointer:coarse)]:min-h-11"
      onClick={(event) => {
        if (templateTarget.isComposing.current) return;
        // Keep Enter off the underlying Skill while the panel loads.
        event.currentTarget.focus();
        startTransition(() => templateTarget.setOpen(true));
      }}
      onKeyDown={(event) => {
        if (templateTarget.isComposing.current || isImeComposition(event)) {
          event.preventDefault();
          return;
        }
        if (event.key === "Escape") {
          event.stopPropagation();
          templateTarget.textareaRef.current?.focus();
          templateTarget.close();
        }
      }}
      onMouseDown={(event) => event.preventDefault()}
      type="button"
    >
      <Icon icon={FileEditIcon} size={14} />
      {t(templateMessages.templates)}
    </button>
  ) : null;

  if (templateButton && items.length === 0 && sourceFilter === "all") {
    return (
      <div
        className="absolute bottom-[calc(100%+8px)] left-0 z-30 max-w-[min(100%,calc(100vw-2rem))] rounded-lg border border-border/80 bg-popover p-1.5 shadow-md"
        data-composer-slash-menu="true"
        id={listId}
      >
        {templateButton}
      </div>
    );
  }

  const actionsHeading = sectionLabel ?? t(composerMessages.roomActions);
  const onlyCommands =
    !skillQuery &&
    items.length > 0 &&
    items.every((item) => item.kind === "command");

  const hasLayeredRuntimeSections = items.some(
    (item) =>
      item.kind === "command" &&
      (item.command.section === "engine" || item.command.section === "session"),
  );

  // Legacy single-section Room actions only (e.g. standalone composer with `/jury` or `/btw`).
  if (onlyCommands && !hasLayeredRuntimeSections) {
    const selectedCommand =
      items[activeIndex]?.kind === "command"
        ? items[activeIndex].command
        : undefined;
    return (
      <div
        className="app-floating-enter absolute bottom-[calc(100%+8px)] left-0 z-30 flex w-[min(28rem,100%,calc(100vw-2rem))] max-w-full flex-col overflow-hidden border border-border/80 bg-popover shadow-md [border-radius:var(--app-panel-radius)]"
        data-composer-slash-menu="true"
      >
        <div className="flex items-center justify-between border-b border-border/60 px-3 py-2 text-xs font-medium text-app-muted">
          {actionsHeading}
          {templateButton}
        </div>
        <div
          aria-label={actionsHeading}
          className="workspace-scrollbar max-h-60 overflow-y-auto p-1.5"
          id={listId}
          ref={listRef}
          role="listbox"
        >
          {items.map((entry, index) => {
            if (entry.kind !== "command") return null;
            const { command } = entry;
            const badgeText = commandBadgeLabel(command.badge, t);
            return (
              <button
                aria-selected={index === activeIndex}
                className={`flex min-h-11 w-full items-start gap-2.5 rounded-md px-2.5 py-2 text-left transition-colors duration-150 motion-reduce:transition-none ${index === activeIndex ? "bg-app-selected" : "hover:bg-app-hover"}`}
                data-voice-risk={command.voiceRisk}
                id={`${listId}-${index}`}
                key={command.id}
                onClick={() => onSelectCommand(command)}
                onMouseDown={(event) => event.preventDefault()}
                onMouseEnter={() => onSelectionChange(index)}
                role="option"
                tabIndex={-1}
                type="button"
              >
                <span
                  className={`mt-0.5 grid size-7 shrink-0 place-items-center rounded-md bg-app-surface-soft ${index === activeIndex ? "text-app-ink" : "text-app-muted"}`}
                >
                  <Icon icon={command.icon ?? MagicWand01Icon} size={15} />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="flex items-center gap-2">
                    <span className="font-mono text-[13px] font-semibold text-app-ink">
                      {command.command}
                    </span>
                    <span className="truncate text-xs font-medium text-app-muted">
                      {command.title}
                    </span>
                    {badgeText ? (
                      <span className="ml-auto shrink-0 rounded-full border border-app-border/80 bg-app-surface-soft px-1.5 py-0.5 text-[10px] font-medium leading-none text-app-muted">
                        {badgeText}
                      </span>
                    ) : command.shortcut ? (
                      <kbd className="ml-auto shrink-0 rounded-[5px] border border-app-border/80 bg-app-surface-soft px-1.5 py-0.5 font-mono text-[11px] font-normal leading-none text-app-muted">
                        {command.shortcut}
                      </kbd>
                    ) : null}
                  </span>
                  <span className="mt-0.5 block text-[12px] leading-4 text-app-subtle">
                    {command.description}
                  </span>
                </span>
              </button>
            );
          })}
        </div>
        {selectedCommand?.hint ? (
          <div className="border-t border-border/60 bg-app-surface-soft/80 px-3 py-2 text-[12px] leading-4 text-app-muted">
            {selectedCommand.hint}
          </div>
        ) : null}
      </div>
    );
  }

  const scopedAgent = skillQuery?.agent ?? null;
  const selectedItem = items[activeIndex];
  const listboxLabel = scopedAgent
    ? t(composerMessages.skillsFor, { name: scopedAgent.display_name })
    : t(composerMessages.skillsAndCommandsLabel);

  const distinctSectionKeys = new Set<string>();
  for (const item of items) {
    if (item.kind === "command") {
      distinctSectionKeys.add(`command:${item.command.section ?? "room"}`);
    } else {
      distinctSectionKeys.add(item.section);
    }
  }
  const showSectionHeaders =
    distinctSectionKeys.size > 1 || hasLayeredRuntimeSections;

  let lastSectionKey: string | null = null;

  return (
    <div
      className="app-floating-enter absolute bottom-[calc(100%+8px)] left-0 z-30 flex max-h-[min(26rem,calc(100dvh-7rem))] w-[min(44rem,100%,calc(100vw-2rem))] max-w-full flex-col overflow-hidden border border-border/80 bg-popover shadow-md [border-radius:var(--app-panel-radius)]"
      data-composer-slash-menu="true"
    >
      <div className="flex min-h-10 shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border/60 px-3 py-1.5">
        <div className="flex min-w-0 items-center gap-2">
          {scopedAgent ? (
            <>
              <ActorAvatar
                actorId={scopedAgent.id}
                kind="agent"
                name={scopedAgent.display_name}
                size="xs"
              />
              <span className="min-w-0 truncate text-xs font-medium text-app-muted">
                <RichMessage
                  message={composerMessages.skillsForAgent}
                  tags={{
                    agent: (name) => (
                      <span className="text-app-ink">{name}</span>
                    ),
                  }}
                  values={{ name: scopedAgent.display_name }}
                />
              </span>
            </>
          ) : (
            <>
              <span className="grid size-5 shrink-0 place-items-center rounded bg-app-surface-soft text-app-ink">
                <Icon icon={Layers01Icon} size={13} />
              </span>
              <span className="min-w-0 truncate text-xs font-medium text-app-ink">
                {t(composerMessages.skillsAndCommands)}
              </span>
            </>
          )}
        </div>
        {availableSources.length > 1 ? (
          <div
            aria-label={t(composerMessages.allSkillsHeading)}
            className="flex items-center gap-1"
            role="group"
          >
            {availableSources.map((filter) => (
              <button
                aria-pressed={sourceFilter === filter}
                className={`rounded-full px-2 py-0.5 text-[11px] font-medium transition-colors duration-150 motion-reduce:transition-none ${
                  sourceFilter === filter
                    ? "bg-app-selected text-app-ink"
                    : "text-app-muted hover:bg-app-hover hover:text-app-ink"
                }`}
                key={filter}
                onClick={() => {
                  onSourceFilterChange(filter);
                  onSelectionChange(0);
                }}
                onMouseDown={(event) => event.preventDefault()}
                type="button"
              >
                {skillFilterLabel(filter, t)}
              </button>
            ))}
          </div>
        ) : null}
      </div>

      <div className="grid min-h-0 flex-1 sm:grid-cols-[minmax(0,18rem)_minmax(0,1fr)]">
        <div
          aria-label={listboxLabel}
          className="workspace-scrollbar min-h-14 overflow-y-auto p-1.5 sm:border-r sm:border-app-border"
          id={listId}
          ref={listRef}
          role="listbox"
        >
          {items.length > 0 ? (
            items.map((entry, index) => {
              const sectionKey =
                entry.kind === "command"
                  ? `command:${entry.command.section ?? "room"}`
                  : entry.section;
              const showSectionHeader =
                showSectionHeaders && sectionKey !== lastSectionKey;
              lastSectionKey = sectionKey;

              const sectionTitle =
                entry.kind === "command"
                  ? commandSectionTitle(
                      entry.command.section,
                      actionsHeading,
                      t,
                    )
                  : sectionKey === "recent"
                    ? t(composerMessages.recentSkills)
                    : t(composerMessages.allSkillsHeading);

              if (entry.kind === "command") {
                const { command } = entry;
                const badgeText = commandBadgeLabel(command.badge, t);
                return (
                  <div key={`cmd-${command.id}`}>
                    {showSectionHeader ? (
                      <div
                        className={`px-2 pb-1 text-[11px] font-medium text-app-muted ${index === 0 ? "pt-0.5" : "pt-2.5"}`}
                        data-slash-section={command.section ?? "room"}
                        role="presentation"
                      >
                        {sectionTitle}
                      </div>
                    ) : null}
                    <button
                      aria-selected={index === activeIndex}
                      className={`flex min-h-10 w-full items-center gap-2 rounded-md px-2 py-1.5 text-left transition-colors duration-150 motion-reduce:transition-none ${index === activeIndex ? "bg-app-selected" : "hover:bg-app-hover"}`}
                      data-slash-command-id={command.id}
                      data-slash-command-mode={command.mode ?? "action"}
                      data-voice-risk={command.voiceRisk}
                      id={`${listId}-${index}`}
                      onClick={() => onSelectCommand(command)}
                      onMouseDown={(event) => event.preventDefault()}
                      onMouseEnter={() => onSelectionChange(index)}
                      role="option"
                      tabIndex={-1}
                      type="button"
                    >
                      <span
                        className={`grid size-7 shrink-0 place-items-center rounded-md bg-app-surface-soft ${index === activeIndex ? "text-app-ink" : "text-app-muted"}`}
                      >
                        <Icon
                          icon={command.icon ?? MagicWand01Icon}
                          size={15}
                        />
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="flex items-center gap-1.5">
                          <span className="truncate font-mono text-xs font-semibold text-app-ink">
                            {command.command}
                          </span>
                          {badgeText ? (
                            <span className="ml-auto shrink-0 rounded-full border border-app-border/80 bg-app-surface-soft px-1.5 py-0.5 text-[10px] font-medium leading-none text-app-muted">
                              {badgeText}
                            </span>
                          ) : command.shortcut ? (
                            <kbd className="ml-auto shrink-0 rounded-[5px] border border-app-border/80 bg-app-surface-soft px-1.5 py-0.5 font-mono text-[10px] font-normal leading-none text-app-muted">
                              {command.shortcut}
                            </kbd>
                          ) : null}
                        </span>
                        <span className="block truncate text-[12px] text-app-subtle">
                          {command.title}
                        </span>
                      </span>
                    </button>
                  </div>
                );
              }

              const { skill } = entry;
              const token = lookupSkillToken(tokenMap, skill);
              const badge = skillSourceBadgeLabel(skill, t);
              const showAgentChip = !scopedAgent;
              return (
                <div key={`${entry.section}-${skillOptionIdentityKey(skill)}`}>
                  {showSectionHeader ? (
                    <div
                      className={`px-2 pb-1 text-[11px] font-medium text-app-muted ${index === 0 ? "pt-0.5" : "pt-2.5"}`}
                      role="presentation"
                    >
                      {sectionTitle}
                    </div>
                  ) : null}
                  <button
                    aria-selected={index === activeIndex}
                    className={`flex min-h-12 w-full items-center gap-2 rounded-md px-2 py-1.5 text-left transition-colors duration-150 motion-reduce:transition-none ${index === activeIndex ? "bg-app-selected" : "hover:bg-app-hover"}`}
                    id={`${listId}-${index}`}
                    onClick={() => onSelectSkill(skill)}
                    onMouseDown={(event) => event.preventDefault()}
                    onMouseEnter={() => onSelectionChange(index)}
                    role="option"
                    tabIndex={-1}
                    type="button"
                  >
                    <span className="grid size-7 shrink-0 place-items-center rounded-md bg-app-surface-soft text-app-muted">
                      <Icon icon={skillRowIcon(skill.source)} size={15} />
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="flex items-center gap-1.5">
                        <span className="truncate font-mono text-xs font-semibold text-app-ink">
                          {token}
                        </span>
                        {showAgentChip ? (
                          <span className="inline-flex shrink-0 items-center rounded bg-app-surface-soft px-1 py-0 text-[10px] text-app-muted">
                            @{skill.agent.display_name}
                          </span>
                        ) : null}
                        <span className="ml-auto shrink-0 rounded-full border border-border/70 bg-app-surface-soft px-1.5 py-0 text-[10px] font-medium text-app-muted">
                          {badge}
                        </span>
                      </span>
                      <span className="mt-0.5 block truncate text-[12px] leading-4 text-app-subtle">
                        {skill.description || t(composerMessages.noDescription)}
                      </span>
                    </span>
                  </button>
                </div>
              );
            })
          ) : (
            <p className="px-3 py-5 text-center text-xs text-app-muted">
              {sourceFilter !== "all"
                ? t(composerMessages.noMatchingSkillsInCategory)
                : scopedAgent
                  ? t(composerMessages.noMatchingSkills, {
                      name: scopedAgent.display_name,
                    })
                  : t(composerMessages.noMatchingResults)}
            </p>
          )}
        </div>

        <div
          aria-label={t(composerMessages.selectedSkillDescription)}
          className="workspace-scrollbar hidden min-h-0 flex-col justify-between overflow-y-auto bg-app-surface-soft p-4 sm:flex"
          role="region"
        >
          {selectedItem?.kind === "skill" ? (
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <p className="font-mono text-sm font-semibold text-app-ink">
                  {lookupSkillToken(tokenMap, selectedItem.skill)}
                </p>
                <span className="rounded-full border border-border bg-card px-2 py-0.5 text-[11px] font-medium text-app-muted">
                  {skillSourceBadgeLabel(selectedItem.skill, t)}
                </span>
                {selectedItem.skill.manifestVersion ? (
                  <span className="font-mono text-[11px] text-app-subtle">
                    v{selectedItem.skill.manifestVersion}
                  </span>
                ) : null}
              </div>
              <div className="mt-2 flex items-center gap-1.5 text-xs text-app-muted">
                <ActorAvatar
                  actorId={selectedItem.skill.agent.id}
                  kind="agent"
                  name={selectedItem.skill.agent.display_name}
                  size="xs"
                />
                <span className="truncate">
                  {t(composerMessages.skillTargetAgent, {
                    name: selectedItem.skill.agent.display_name,
                  })}
                </span>
              </div>
              <p className="mt-3 whitespace-pre-wrap text-sm leading-5 text-app-body">
                {selectedItem.skill.description ||
                  t(composerMessages.noDescription)}
              </p>
              <div className="mt-4 flex flex-col gap-1 text-[11px] text-app-subtle">
                {!skillQuery?.scopedToAgent ? (
                  <p>
                    {t(composerMessages.skillAutoMentionHint, {
                      name: selectedItem.skill.agent.display_name,
                    })}
                  </p>
                ) : null}
                {selectedItem.skill.source === "local" &&
                selectedItem.skill.localRuntime ? (
                  <p>
                    {t(composerMessages.skillLocalInvokeHint, {
                      origin: selectedItem.skill.localOrigin ?? "local",
                      runtime: formatLocalSkillRuntimeLabel(
                        selectedItem.skill.localRuntime,
                      ),
                    })}
                  </p>
                ) : null}
              </div>
            </div>
          ) : selectedItem?.kind === "command" ? (
            <div className="flex h-full flex-col justify-between gap-3">
              <div>
                <div className="flex flex-wrap items-center gap-2">
                  <p className="font-mono text-sm font-semibold text-app-ink">
                    {selectedItem.command.command}
                  </p>
                  <span className="rounded-full border border-border bg-card px-2 py-0.5 text-[11px] font-medium text-app-muted">
                    {commandSectionTitle(
                      selectedItem.command.section,
                      actionsHeading,
                      t,
                    )}
                  </span>
                  {selectedItem.command.badge ? (
                    <span className="rounded-full border border-app-border bg-app-surface px-2 py-0.5 text-[11px] font-medium text-app-muted">
                      {commandBadgeLabel(selectedItem.command.badge, t)}
                    </span>
                  ) : null}
                  {selectedItem.command.shortcut ? (
                    <kbd className="ml-auto rounded-[5px] border border-app-border/80 bg-card px-1.5 py-0.5 font-mono text-[11px] font-normal leading-none text-app-muted">
                      {selectedItem.command.shortcut}
                    </kbd>
                  ) : null}
                </div>
                <p className="mt-1.5 text-xs font-medium text-app-muted">
                  {selectedItem.command.title}
                </p>
                <p className="mt-2.5 whitespace-pre-wrap text-sm leading-5 text-app-body">
                  {selectedItem.command.description}
                </p>
                {selectedItem.command.hint ? (
                  <div className="mt-3 rounded-lg border border-app-border/70 bg-app-surface px-2.5 py-2 text-xs leading-4 text-app-muted">
                    <span className="font-medium text-app-ink">
                      {t(runtimeSlashMessages.detailUsageLabel)}:{" "}
                    </span>
                    {selectedItem.command.hint}
                  </div>
                ) : null}
              </div>
              <p className="text-[11px] text-app-subtle">
                {selectedItem.command.mode === "prefix"
                  ? t(runtimeSlashMessages.detailPrefixInsertHint)
                  : t(runtimeSlashMessages.detailActionRunHint)}
              </p>
            </div>
          ) : (
            <p className="text-sm text-app-muted">
              {t(composerMessages.selectSkill)}
            </p>
          )}
        </div>
      </div>

      <div className="flex shrink-0 items-center justify-between gap-2 border-t border-border/60 bg-app-surface-soft/70 px-3 py-1.5 text-[11px] text-app-muted">
        <span className="flex-1 truncate [@media(pointer:coarse)]:hidden">
          {t(composerMessages.slashPickerKeyboardHint)}
        </span>
        {onManageSkills ? (
          <button
            className="inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 font-medium text-app-ink transition-colors duration-150 motion-reduce:transition-none hover:bg-app-hover"
            onClick={() => onManageSkills(scopedAgent)}
            onMouseDown={(event) => event.preventDefault()}
            type="button"
          >
            <Icon icon={Settings01Icon} size={12} />
            <span>{t(composerMessages.manageSkillsAction)}</span>
          </button>
        ) : null}
        {templateButton}
      </div>
    </div>
  );
}
