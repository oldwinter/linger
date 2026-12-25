import {
  Archive02Icon,
  ArchiveRestoreIcon,
  ArrowDown01Icon,
  BookOpen01Icon,
  CheckmarkCircle02Icon,
  Clock01Icon,
  Delete02Icon,
  Flag01Icon,
  PlusSignIcon,
  SparklesIcon,
} from "@hugeicons/core-free-icons";
import { type ReactNode, useMemo, useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import type {
  TeamHubDocument,
  TeamHubHelperKnowledgeSource,
  TeamHubRoutine,
  TeamHubWorkItem,
} from "@/features/teamhub/teamhub-types";
import { useT } from "@/i18n/use-translation";
import { uxA11yW1Messages as a11y } from "@/i18n/ux-a11y-w1.messages";
import { uxResilienceSecurityMessages as uxr } from "@/i18n/ux-resilience-security.messages";
import { cn } from "@/lib/cn";
import { sliceUnicodeCodePoints } from "@/lib/unicode-slice";

import {
  summarizeHelperGoals,
  type HelperProfileSummary,
} from "./helper-model";
import { helperChatMsg as cm } from "./chat.messages";
import { helperUiMsg as sm } from "./ui.messages";
import { helpersMessages as m } from "./helpers.messages";

export interface HelperMaterialEntry {
  readonly id: string;
  readonly knowledgeSourceId?: string;
  readonly provenance?: string;
  readonly title: string;
  readonly preview?: string;
}

/**
 * Combines authoritative Helper Knowledge Sources, linked Room documents, and
 * readable Agent memory sections so "Ask anytime" helpers surface real sources.
 */
export function parseHelperMaterialEntries({
  documents = [],
  knowledgeSources = [],
  memoryMarkdown = "",
}: {
  readonly documents?: readonly TeamHubDocument[];
  readonly knowledgeSources?: readonly TeamHubHelperKnowledgeSource[];
  readonly memoryMarkdown?: string;
}): HelperMaterialEntry[] {
  const entries: HelperMaterialEntry[] = [];
  const seenDocumentIds = new Set<string>();
  for (const source of knowledgeSources) {
    if (!source?.id || !source.title) continue;
    if (source.document_id) seenDocumentIds.add(source.document_id);
    entries.push({
      id: `ks:${source.id}`,
      knowledgeSourceId: source.id,
      preview:
        sliceUnicodeCodePoints(source.content?.trim() ?? "", 120) || undefined,
      provenance: source.provenance_label?.trim() || undefined,
      title: source.title,
    });
  }
  for (const doc of documents) {
    if (doc?.id && doc.title && !seenDocumentIds.has(doc.id)) {
      entries.push({ id: `doc:${doc.id}`, title: doc.title });
    }
  }
  const sections = memoryMarkdown.split(/^###\s+/mu).slice(1);
  for (let index = 0; index < sections.length; index += 1) {
    const raw = sections[index] ?? "";
    const [firstLine, ...rest] = raw.split("\n");
    const heading = firstLine?.trim();
    if (!heading) continue;
    const preview = sliceUnicodeCodePoints(
      rest
        .map((line) => line.trim())
        .filter((line) => line && !line.startsWith("Source:"))
        .join(" "),
      120,
    );
    entries.push({
      id: `mem:${index}:${heading}`,
      preview: preview || undefined,
      title: heading,
    });
  }
  return entries;
}

/**
 * Compact, collapsible, Raycast-polished real-data workspace strip mounted
 * gently inside a Helper's Direct Room without disturbing chat, drafts, or
 * right-sidebar tabs.
 * Legacy Agents without a purpose and not archived render nothing here so
 * existing chat experience stays 100% intact.
 */
export function HelperWorkspaceBar({
  activeRunsCount = 0,
  deleteKnowledgeError = null,
  deletingKnowledgeSourceIds,
  documents = [],
  guardrailsSlot,
  helper,
  knowledgeSources = [],
  memoryMarkdown = "",
  onAddGoal,
  onAddMaterial,
  onCompleteGoal,
  onConfigureReminders,
  onDeleteKnowledgeSource,
  onDismissDeleteKnowledgeError,
  onInspectGoal,
  onRestore,
  onReuseExperience,
  pendingDecisionsCount = 0,
  quietTraceSlot,
  routines = [],
  workItems = [],
}: {
  readonly activeRunsCount?: number;
  readonly deleteKnowledgeError?: string | null;
  readonly deletingKnowledgeSourceIds?: ReadonlySet<string>;
  readonly documents?: readonly TeamHubDocument[];
  readonly guardrailsSlot?: ReactNode;
  readonly helper: HelperProfileSummary;
  readonly knowledgeSources?: readonly TeamHubHelperKnowledgeSource[];
  readonly memoryMarkdown?: string;
  readonly onAddGoal?: () => void;
  readonly onAddMaterial?: () => void;
  readonly onCompleteGoal?: (item: TeamHubWorkItem) => void;
  readonly onConfigureReminders?: () => void;
  readonly onDeleteKnowledgeSource?: (sourceId: string) => void;
  readonly onDismissDeleteKnowledgeError?: () => void;
  readonly onInspectGoal?: (item: TeamHubWorkItem) => void;
  readonly onRestore?: () => void;
  readonly onReuseExperience?: () => void;
  readonly pendingDecisionsCount?: number;
  readonly quietTraceSlot?: ReactNode;
  readonly routines?: readonly TeamHubRoutine[];
  readonly workItems?: readonly TeamHubWorkItem[];
}) {
  const t = useT();
  const [expanded, setExpanded] = useState(false);

  const goalSummary = useMemo(
    () =>
      summarizeHelperGoals({
        activeRunsCount,
        pendingDecisionCardsCount: pendingDecisionsCount,
        workItems,
      }),
    [activeRunsCount, pendingDecisionsCount, workItems],
  );
  const enabledRoutines = useMemo(
    () =>
      (Array.isArray(routines) ? routines : []).filter(
        (routine): routine is TeamHubRoutine =>
          Boolean(routine) && typeof routine === "object" && routine.enabled,
      ),
    [routines],
  );
  const materials = useMemo(
    () =>
      parseHelperMaterialEntries({
        documents,
        knowledgeSources,
        memoryMarkdown,
      }),
    [documents, knowledgeSources, memoryMarkdown],
  );

  // Legacy agents without an explicit helper purpose stay completely unobtrusive
  // when no guardrails pill is supplied (preserves existing unit test contract).
  if (!helper.archived && !helper.purpose) {
    return guardrailsSlot ? (
      <div
        className="mx-3 mt-2 flex items-center"
        data-testid="helper-guardrails-standalone-slot"
      >
        {guardrailsSlot}
      </div>
    ) : null;
  }

  // Archived helper read-only summary bar
  if (helper.archived) {
    return (
      <section
        aria-label={t(sm.archivedReadOnlyBadge)}
        className="mx-3 mt-2 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border bg-muted/45 px-3.5 py-2.5 text-xs"
        data-testid="helper-workspace-bar"
      >
        <div className="flex min-w-0 items-center gap-2 text-app-muted">
          <Icon className="shrink-0" icon={Archive02Icon} size={14} />
          <span className="truncate font-medium text-foreground">
            {t(sm.archivedReadOnlyBadge)}
          </span>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
          {onReuseExperience ? (
            <Button
              onClick={onReuseExperience}
              size="compact"
              tone="ghost"
              type="button"
            >
              <Icon icon={SparklesIcon} size={13} />
              {t(m.reuseExperienceAction)}
            </Button>
          ) : null}
          {helper.canArchive && onRestore ? (
            <Button
              onClick={onRestore}
              size="compact"
              tone="primary"
              type="button"
            >
              <Icon icon={ArchiveRestoreIcon} size={13} />
              {t(cm.restoreHelperAction)}
            </Button>
          ) : null}
        </div>
      </section>
    );
  }

  // Ongoing helper: Reminders (never auto-enabled)
  if (helper.purpose === "ongoing") {
    const activeCount = enabledRoutines.length;
    return (
      <section
        aria-label={t(m.workspaceOngoingHeading)}
        className="mx-3 mt-2 flex flex-col gap-2 rounded-xl border border-border bg-card px-3.5 py-2 text-xs shadow-outline sm:flex-row sm:items-center sm:justify-between"
        data-testid="helper-workspace-bar"
      >
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <span className="inline-flex size-6 shrink-0 items-center justify-center rounded-md bg-lake-500/15 text-lake-700">
            <Icon icon={Clock01Icon} size={13} />
          </span>
          <div className="min-w-0 flex-1">
            <p className="truncate font-medium text-foreground">
              {activeCount > 0
                ? t(m.workspaceRemindersOn, { count: activeCount })
                : t(m.workspaceRemindersOff)}
            </p>
            {helper.expectation ? (
              <p className="truncate text-2xs text-app-muted">
                {helper.expectation}
              </p>
            ) : null}
          </div>
        </div>
        {quietTraceSlot || guardrailsSlot || onConfigureReminders ? (
          <div className="flex flex-wrap items-center gap-1.5 sm:shrink-0 sm:justify-end">
            {quietTraceSlot}
            {guardrailsSlot}
            {onConfigureReminders ? (
              <Button
                onClick={onConfigureReminders}
                size="compact"
                tone="secondary"
                type="button"
              >
                {activeCount > 0
                  ? t(m.workspacePauseReminders)
                  : t(m.workspaceConfigureReminders)}
              </Button>
            ) : null}
          </div>
        ) : null}
      </section>
    );
  }

  // Reference helper: Quiet Q&A + saved materials
  if (helper.purpose === "reference") {
    const hiddenMaterialsCount = Math.max(0, materials.length - 6);
    return (
      <section
        aria-label={t(m.workspaceReferenceHeading)}
        className="mx-3 mt-2 overflow-hidden rounded-xl border border-border bg-card text-xs shadow-outline"
        data-testid="helper-workspace-bar"
      >
        <div className="flex flex-col gap-2 px-3.5 py-2 sm:flex-row sm:items-center sm:justify-between">
          <button
            aria-expanded={expanded}
            className="flex w-full min-w-0 items-center gap-2 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:w-auto sm:flex-1"
            onClick={() => setExpanded((value) => !value)}
            type="button"
          >
            <span className="inline-flex size-6 shrink-0 items-center justify-center rounded-md bg-lavender-500/15 text-lavender-700">
              <Icon icon={BookOpen01Icon} size={13} />
            </span>
            <span className="min-w-0 flex-1">
              <span className="flex items-center gap-1.5 font-medium text-foreground">
                <span className="truncate">
                  {materials.length > 0
                    ? t(m.workspaceMaterialsCount, { count: materials.length })
                    : t(m.workspaceReferenceHeading)}
                </span>
                {hiddenMaterialsCount > 0 ? (
                  <span
                    aria-label={t(uxr.helperMaterialsOverflowAria, {
                      count: hiddenMaterialsCount,
                    })}
                    className="inline-flex shrink-0 items-center rounded-full bg-muted px-1.5 py-0.5 text-2xs font-medium tabular-nums text-muted-foreground"
                    data-testid="helper-materials-overflow-badge"
                  >
                    {t(uxr.helperMaterialsOverflowBadge, {
                      count: hiddenMaterialsCount,
                    })}
                  </span>
                ) : null}
              </span>
              <span className="block truncate text-2xs text-app-muted">
                {helper.expectation || t(m.workspaceReferenceQuiet)}
              </span>
            </span>
            <Icon
              className={cn(
                "shrink-0 text-app-muted transition-transform",
                expanded ? "rotate-180" : "",
              )}
              icon={ArrowDown01Icon}
              size={14}
            />
          </button>
          {guardrailsSlot || (helper.canWriteMaterials && onAddMaterial) ? (
            <div className="flex flex-wrap items-center justify-end gap-1.5 sm:shrink-0">
              {guardrailsSlot}
              {helper.canWriteMaterials && onAddMaterial ? (
                <Button
                  onClick={onAddMaterial}
                  size="compact"
                  tone="secondary"
                  type="button"
                >
                  <Icon icon={PlusSignIcon} size={13} />
                  {t(m.workspaceAddMaterial)}
                </Button>
              ) : null}
            </div>
          ) : null}
        </div>
        {deleteKnowledgeError ? (
          <div
            className="flex items-center justify-between gap-2 border-t border-border bg-(--app-status-danger-surface) px-3.5 py-2 text-xs text-(--app-status-danger-text)"
            data-testid="helper-delete-knowledge-error"
            role="alert"
          >
            <span className="min-w-0 flex-1">{deleteKnowledgeError}</span>
            {onDismissDeleteKnowledgeError ? (
              <Button
                data-voice-close=""
                onClick={onDismissDeleteKnowledgeError}
                size="compact"
                tone="ghost"
                type="button"
              >
                {t(uxr.dismissAction)}
              </Button>
            ) : null}
          </div>
        ) : null}
        {expanded ? (
          <div className="border-t border-border bg-muted/25 px-3.5 py-2.5">
            {materials.length === 0 ? (
              <p className="text-xs text-app-muted">
                {t(m.workspaceMaterialEmpty)}
              </p>
            ) : (
              <>
                <ul className="space-y-1.5">
                  {materials.slice(0, 6).map((entry) => {
                    const isDeleting = Boolean(
                      entry.knowledgeSourceId &&
                      deletingKnowledgeSourceIds?.has(entry.knowledgeSourceId),
                    );
                    return (
                      <li
                        className="flex items-start justify-between gap-2 rounded-lg border border-border/70 bg-card px-2.5 py-1.5"
                        key={entry.id}
                      >
                        <div className="min-w-0 flex-1">
                          <p className="truncate text-xs font-medium text-foreground">
                            {entry.title}
                          </p>
                          {entry.preview ? (
                            <p className="mt-0.5 truncate text-2xs text-app-muted">
                              {entry.preview}
                            </p>
                          ) : null}
                          {entry.provenance ? (
                            <p className="mt-0.5 truncate text-2xs text-app-subtle">
                              {t(m.saveSnippetSourceLabel, {
                                source: entry.provenance,
                              })}
                            </p>
                          ) : null}
                        </div>
                        {entry.knowledgeSourceId &&
                        helper.canWriteMaterials &&
                        onDeleteKnowledgeSource ? (
                          <Button
                            aria-label={t(a11y.removeMaterialTarget, {
                              title: entry.title,
                            })}
                            data-voice-risk="never"
                            disabled={isDeleting}
                            loading={isDeleting}
                            onClick={() =>
                              onDeleteKnowledgeSource(entry.knowledgeSourceId!)
                            }
                            size="compactIcon"
                            tone="ghost"
                            type="button"
                          >
                            <Icon icon={Delete02Icon} size={13} />
                          </Button>
                        ) : null}
                      </li>
                    );
                  })}
                </ul>
                {hiddenMaterialsCount > 0 ? (
                  <p
                    className="mt-2 flex items-center gap-1.5 text-2xs text-app-muted tabular-nums"
                    data-testid="helper-materials-overflow-row"
                  >
                    <span className="inline-flex items-center rounded-full bg-muted px-1.5 py-0.5 font-medium text-foreground">
                      {t(uxr.helperMaterialsOverflowBadge, {
                        count: hiddenMaterialsCount,
                      })}
                    </span>
                    <span>
                      {t(uxr.helperMaterialsOverflowAria, {
                        count: hiddenMaterialsCount,
                      })}
                    </span>
                  </p>
                ) : null}
              </>
            )}
          </div>
        ) : null}
      </section>
    );
  }

  // Goal helper: Multiple goals, parallel progress, pending user choices, completion
  const hiddenCompletedGoalsCount = Math.max(
    0,
    goalSummary.completedGoals.length - 3,
  );
  return (
    <section
      aria-label={t(m.workspaceGoalsHeading)}
      className="mx-3 mt-2 overflow-hidden rounded-xl border border-border bg-card text-xs shadow-outline"
      data-testid="helper-workspace-bar"
    >
      <div className="flex flex-col gap-2 px-3.5 py-2 sm:flex-row sm:items-center sm:justify-between">
        <button
          aria-expanded={expanded}
          className="flex w-full min-w-0 items-center gap-2 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:w-auto sm:flex-1"
          onClick={() => setExpanded((value) => !value)}
          type="button"
        >
          <span className="inline-flex size-6 shrink-0 items-center justify-center rounded-md bg-sun-500/15 text-sun-700">
            <Icon icon={Flag01Icon} size={13} />
          </span>
          <span className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
            <span className="whitespace-nowrap font-medium text-foreground tabular-nums">
              {t(m.workspaceGoalsSummary, {
                count: goalSummary.activeGoals.length,
              })}
            </span>
            {goalSummary.parallelActiveCount > 1 ? (
              <span className="inline-flex items-center rounded-full bg-(--app-status-success-surface) px-1.5 py-0.5 text-2xs font-medium text-(--app-status-success-text) tabular-nums">
                {t(m.workspaceParallelSummary, {
                  count: goalSummary.parallelActiveCount,
                })}
              </span>
            ) : null}
            {goalSummary.pendingDecisionCount > 0 ? (
              <span className="inline-flex items-center rounded-full bg-(--app-status-warning-surface) px-1.5 py-0.5 text-2xs font-medium text-(--app-status-warning-text) tabular-nums">
                {t(m.workspacePendingDecision, {
                  count: goalSummary.pendingDecisionCount,
                })}
              </span>
            ) : null}
            {goalSummary.completedGoals.length > 0 ? (
              <span className="inline-flex items-center gap-1 whitespace-nowrap text-2xs text-app-muted tabular-nums">
                <span>
                  {t(m.workspaceCompletedCount, {
                    count: goalSummary.completedGoals.length,
                  })}
                </span>
                {hiddenCompletedGoalsCount > 0 ? (
                  <span
                    aria-label={t(uxr.helperGoalsOverflowAria, {
                      count: hiddenCompletedGoalsCount,
                    })}
                    className="inline-flex items-center rounded-full bg-muted px-1.5 py-0.5 font-medium tabular-nums text-muted-foreground"
                    data-testid="helper-goals-overflow-badge"
                  >
                    {t(uxr.helperGoalsOverflowBadge, {
                      count: hiddenCompletedGoalsCount,
                    })}
                  </span>
                ) : null}
              </span>
            ) : null}
          </span>
          <Icon
            className={cn(
              "shrink-0 text-app-muted transition-transform",
              expanded ? "rotate-180" : "",
            )}
            icon={ArrowDown01Icon}
            size={14}
          />
        </button>
        <div className="flex flex-wrap items-center justify-end gap-1.5 sm:shrink-0">
          {guardrailsSlot}
          {goalSummary.completedGoals.length > 0 && onReuseExperience ? (
            <Button
              onClick={onReuseExperience}
              size="compact"
              tone="ghost"
              type="button"
            >
              <Icon icon={SparklesIcon} size={13} />
              {t(m.reuseExperienceAction)}
            </Button>
          ) : null}
          {onAddGoal ? (
            <Button
              onClick={onAddGoal}
              size="compact"
              tone="secondary"
              type="button"
            >
              <Icon icon={PlusSignIcon} size={13} />
              {t(m.workspaceAddGoal)}
            </Button>
          ) : null}
        </div>
      </div>

      {expanded ? (
        <div className="border-t border-border bg-muted/25 px-3.5 py-2.5">
          {goalSummary.activeGoals.length === 0 &&
          goalSummary.completedGoals.length === 0 ? (
            <p className="text-xs text-app-muted">{t(m.workspaceGoalEmpty)}</p>
          ) : (
            <ul className="space-y-1.5">
              {goalSummary.activeGoals.map((item) => {
                const execStatus = item.task_execution?.status;
                const isRunning = execStatus === "running";
                const isWaiting = execStatus === "waiting_for_approval";
                return (
                  <li
                    className="flex flex-wrap items-center gap-2 rounded-lg border border-border/80 bg-card px-2.5 py-2"
                    key={item.id}
                  >
                    <button
                      className="flex min-w-0 flex-1 items-center gap-2 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      onClick={() => onInspectGoal?.(item)}
                      type="button"
                    >
                      <span className="min-w-0 flex-1 truncate font-medium text-foreground">
                        {item.title}
                      </span>
                      {isWaiting ? (
                        <span className="shrink-0 rounded-full bg-(--app-status-warning-surface) px-1.5 py-0.5 text-2xs font-medium text-(--app-status-warning-text)">
                          {t(m.workspaceGoalWaitingBadge)}
                        </span>
                      ) : isRunning ? (
                        <span className="shrink-0 rounded-full bg-(--app-status-success-surface) px-1.5 py-0.5 text-2xs font-medium text-(--app-status-success-text)">
                          {t(m.workspaceGoalRunningBadge)}
                        </span>
                      ) : null}
                    </button>
                    {onCompleteGoal ? (
                      <Button
                        aria-label={t(a11y.completeGoalTarget, {
                          title: item.title,
                        })}
                        disabled={isRunning || isWaiting}
                        onClick={() => onCompleteGoal(item)}
                        size="compact"
                        tone="ghost"
                        type="button"
                      >
                        <Icon icon={CheckmarkCircle02Icon} size={13} />
                        {t(m.workspaceCompleteGoal)}
                      </Button>
                    ) : null}
                  </li>
                );
              })}
              {goalSummary.completedGoals.slice(0, 3).map((item) => (
                <li
                  className="flex items-center gap-2 rounded-lg border border-border/60 bg-card/70 px-2.5 py-1.5 text-app-muted"
                  key={item.id}
                >
                  <Icon
                    className="shrink-0 text-(--app-status-success-text)"
                    icon={CheckmarkCircle02Icon}
                    size={13}
                  />
                  <span className="min-w-0 flex-1 truncate">{item.title}</span>
                  <span className="shrink-0 text-2xs">
                    {t(m.workspaceGoalDoneBadge)}
                  </span>
                </li>
              ))}
              {hiddenCompletedGoalsCount > 0 ? (
                <li
                  className="flex items-center gap-1.5 px-2.5 py-1 text-2xs text-app-muted tabular-nums"
                  data-testid="helper-goals-overflow-row"
                >
                  <span className="inline-flex items-center rounded-full bg-muted px-1.5 py-0.5 font-medium text-foreground">
                    {t(uxr.helperGoalsOverflowBadge, {
                      count: hiddenCompletedGoalsCount,
                    })}
                  </span>
                  <span>
                    {t(uxr.helperGoalsOverflowAria, {
                      count: hiddenCompletedGoalsCount,
                    })}
                  </span>
                </li>
              ) : null}
            </ul>
          )}
        </div>
      ) : null}
    </section>
  );
}
