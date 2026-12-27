import { Select, SelectItem } from "@/components/ui/select";
import { ActorAvatar } from "@/features/rooms/members/actor-avatar";
import type { Message } from "@/i18n/messages";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import type {
  AgentPackageConflictPolicy,
  AgentPackageImportAgentItem,
  AgentPackageRuntimeResolutionMatchKind,
  AgentPackageTargetComputer,
} from "./agent-package-api";
import {
  isPlainRecord,
  safeString,
  trimmedString,
} from "./agent-package-guards";
import {
  effortDisplayLabel,
  formatRuntimeSummary,
  InlineRuntimeSelector,
  isCompleteRuntimeDraft,
  resolveDraftForComputer,
  RuntimeMatchBadge,
  type TargetRuntimeDraft,
} from "./agent-package-runtime-selector";
import {
  PACKAGE_ANOTHER_ME_BADGE_CLASS,
  PACKAGE_FIELD_INPUT_CLASS,
  PACKAGE_SELECT_FIELD_CLASS,
} from "./agent-package-ui-styles";
import { agentPackageMessages as m } from "./agent-package.messages";

export interface PerAgentImportDraft {
  include: boolean;
  name: string;
  conflictPolicy: AgentPackageConflictPolicy;
  useCustomRuntime: boolean;
  runtime: TargetRuntimeDraft;
}

export function AgentPackageImportAgentCard({
  availableComputers,
  draft,
  draftKey,
  globalRuntimeOverride,
  isMultiAgentBundle,
  item,
  onUpdateDraft,
  useGlobalRuntimeOverride,
}: {
  availableComputers: readonly AgentPackageTargetComputer[];
  draft: PerAgentImportDraft;
  draftKey?: string;
  globalRuntimeOverride: TargetRuntimeDraft;
  isMultiAgentBundle: boolean;
  item: AgentPackageImportAgentItem;
  onUpdateDraft: (
    draftKey: string,
    updater: (current: PerAgentImportDraft) => PerAgentImportDraft,
  ) => void;
  useGlobalRuntimeOverride: boolean;
}) {
  const t = useT();
  const cardKey =
    trimmedString(draftKey) || trimmedString(item.slug) || "agent";
  const manifest = isPlainRecord(item.manifest) ? item.manifest : undefined;
  const displayName =
    trimmedString(manifest?.name) || trimmedString(item.slug) || "Agent";
  const subtitle =
    trimmedString(manifest?.tagline) || trimmedString(manifest?.description);
  const avatarKey = safeString(manifest?.avatar_key) || undefined;
  const schedulesCount =
    typeof manifest?.schedules_count === "number"
      ? manifest.schedules_count
      : 0;
  const mcpServersCount =
    typeof manifest?.mcp_servers_count === "number"
      ? manifest.mcp_servers_count
      : 0;
  const resolution = isPlainRecord(item.runtime_resolution)
    ? item.runtime_resolution
    : undefined;
  const resolutionReason = trimmedString(resolution?.reason);
  const existingAgentName = trimmedString(item.existing_agent_name);
  const activeRuntimeSummary = draft.useCustomRuntime
    ? formatRuntimeSummary({
        computerName: availableComputers.find(
          (c) => c.computer_id === draft.runtime.computerId,
        )?.display_name,
        runtimeType: draft.runtime.runtimeType,
        model: draft.runtime.model,
        effort: effortDisplayLabel(draft.runtime.reasoningEffort, t),
      })
    : useGlobalRuntimeOverride
      ? formatRuntimeSummary({
          computerName: availableComputers.find(
            (c) => c.computer_id === globalRuntimeOverride.computerId,
          )?.display_name,
          runtimeType: globalRuntimeOverride.runtimeType,
          model: globalRuntimeOverride.model,
          effort: effortDisplayLabel(globalRuntimeOverride.reasoningEffort, t),
        })
      : formatRuntimeSummary({
          computerName: resolution?.computer_display_name,
          runtimeType: resolution?.runtime_type,
          model: resolution?.model,
          effort: effortDisplayLabel(resolution?.reasoning_effort, t),
        });
  const suggestedSummary = isPlainRecord(resolution?.suggested)
    ? formatRuntimeSummary({
        runtimeType: resolution.suggested.runtime_type,
        model: resolution.suggested.model,
        effort: effortDisplayLabel(resolution.suggested.reasoning_effort, t),
      })
    : "";
  const effectiveMatchKind: AgentPackageRuntimeResolutionMatchKind =
    draft.useCustomRuntime || useGlobalRuntimeOverride
      ? "explicit"
      : (resolution?.match_kind ?? "needs_setup");

  const conflictOptions: readonly (readonly [
    AgentPackageConflictPolicy,
    Message<string>,
  ])[] =
    item.agent_type === "anotherme"
      ? [
          ["merge_into_another_me", m.conflictPolicyMergeAnotherMe],
          ["skip", m.conflictPolicySkip],
        ]
      : [
          ["rename", m.conflictPolicyRename],
          ["overwrite", m.conflictPolicyOverwrite],
          ["skip", m.conflictPolicySkip],
        ];

  const journalMonths = Array.isArray(manifest?.journal_months)
    ? manifest.journal_months
    : [];
  const itemSkills = Array.isArray(manifest?.skills) ? manifest.skills : [];

  return (
    <div
      className={cn(
        "space-y-3 rounded-2xl bg-card p-4 shadow-outline transition-opacity",
        !draft.include && "opacity-60",
      )}
      data-testid={`import-agent-card-${cardKey}`}
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-0 flex-1 items-start gap-3">
          {isMultiAgentBundle ? (
            <input
              aria-label={displayName}
              checked={draft.include}
              className="mt-1 size-4 shrink-0 cursor-pointer rounded border-border accent-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              onChange={(event) =>
                onUpdateDraft(cardKey, (current) => ({
                  ...current,
                  include: event.target.checked,
                }))
              }
              type="checkbox"
            />
          ) : null}
          <ActorAvatar
            actorId={`import:${cardKey}`}
            avatarKey={avatarKey}
            kind="agent"
            name={displayName}
            showTitle={false}
            size="sm"
          />
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-1.5">
              <p className="truncate text-sm font-semibold text-foreground">
                {displayName}
              </p>
              {item.agent_type === "anotherme" ? (
                <span className={PACKAGE_ANOTHER_ME_BADGE_CLASS}>
                  {t(m.anotherMeBadge)}
                </span>
              ) : null}
              {item.conflict_detected ? (
                <span
                  className="rounded-md border border-(--app-status-warning-border) bg-(--app-status-warning-surface) px-1.5 py-0.5 text-[10px] font-medium text-(--app-status-warning-text)"
                  data-testid={`import-conflict-badge-${cardKey}`}
                >
                  {t(m.conflictDetectedBadge)}
                </span>
              ) : null}
            </div>
            {subtitle ? (
              <p className="mt-0.5 text-xs text-muted-foreground [overflow-wrap:anywhere]">
                {subtitle}
              </p>
            ) : null}
            <div className="mt-1.5 flex flex-wrap gap-1.5 text-[11px] text-muted-foreground">
              {manifest?.has_avatar_image ? (
                <span className="rounded-md bg-muted/65 px-1.5 py-0.5">
                  {t(m.agentSummaryAvatar)}
                </span>
              ) : null}
              {manifest?.has_memory ? (
                <span className="rounded-md bg-muted/65 px-1.5 py-0.5">
                  {journalMonths.length > 0
                    ? t(m.agentSummaryMemoryJournal, {
                        months: journalMonths.length,
                      })
                    : t(m.agentSummaryMemory)}
                </span>
              ) : null}
              {itemSkills.length > 0 ? (
                <span className="rounded-md bg-muted/65 px-1.5 py-0.5 tabular-nums">
                  {t(m.skillsCountBadge, {
                    count: itemSkills.length,
                  })}
                </span>
              ) : null}
              {schedulesCount > 0 ? (
                <span className="rounded-md bg-muted/65 px-1.5 py-0.5 tabular-nums">
                  {t(m.routinesCountBadge, {
                    count: schedulesCount,
                  })}
                </span>
              ) : null}
              {manifest?.has_look_around ? (
                <span className="rounded-md bg-muted/65 px-1.5 py-0.5">
                  {t(m.agentSummaryLookAround)}
                </span>
              ) : null}
              {mcpServersCount > 0 ? (
                <span className="rounded-md bg-muted/65 px-1.5 py-0.5 tabular-nums">
                  {t(m.agentSummaryMcps, {
                    count: mcpServersCount,
                  })}
                </span>
              ) : null}
            </div>
          </div>
        </div>
        <RuntimeMatchBadge matchKind={effectiveMatchKind} />
      </div>

      {/* Runtime mapping summary */}
      <div className="space-y-1 rounded-xl border border-border/75 bg-muted/25 px-3 py-2 text-[11px]">
        {suggestedSummary ? (
          <p className="font-mono text-muted-foreground [overflow-wrap:anywhere]">
            {t(m.runtimeSuggestedFrom, {
              summary: suggestedSummary,
            })}
          </p>
        ) : null}
        {activeRuntimeSummary ? (
          <p className="font-mono font-medium text-foreground [overflow-wrap:anywhere]">
            {t(m.runtimeMappedTo, {
              summary: activeRuntimeSummary,
            })}
          </p>
        ) : null}
        {!draft.useCustomRuntime &&
        !useGlobalRuntimeOverride &&
        resolutionReason ? (
          <p className="text-muted-foreground [overflow-wrap:anywhere]">
            {resolutionReason}
          </p>
        ) : null}
      </div>

      {/* Conflict Policy + Name Override Row */}
      {draft.include ? (
        <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
          <div className="space-y-1 text-xs">
            <span className="block font-medium text-foreground">
              {t(m.conflictPolicyLabel)}
              {existingAgentName ? (
                <span className="ml-1.5 font-normal text-muted-foreground">
                  (
                  {t(m.conflictExistingHint, {
                    name: existingAgentName,
                  })}
                  )
                </span>
              ) : null}
            </span>
            <Select
              aria-label={`${displayName} ${t(m.conflictPolicyLabel)}`}
              className={PACKAGE_SELECT_FIELD_CLASS}
              onValueChange={(value) =>
                onUpdateDraft(cardKey, (current) => ({
                  ...current,
                  conflictPolicy: value as AgentPackageConflictPolicy,
                }))
              }
              value={draft.conflictPolicy}
              variant="field"
            >
              {conflictOptions.map(([policyValue, labelMsg]) => (
                <SelectItem key={policyValue} value={policyValue}>
                  {t(labelMsg)}
                </SelectItem>
              ))}
            </Select>
          </div>

          {item.agent_type !== "anotherme" &&
          draft.conflictPolicy !== "skip" ? (
            <label className="block space-y-1 text-xs">
              <span className="font-medium text-foreground">
                {t(m.nameOverrideLabel)}
              </span>
              <input
                className={PACKAGE_FIELD_INPUT_CLASS}
                maxLength={120}
                onChange={(event) =>
                  onUpdateDraft(cardKey, (current) => ({
                    ...current,
                    name: event.target.value,
                  }))
                }
                placeholder={t(m.nameOverridePlaceholder)}
                type="text"
                value={draft.name}
              />
            </label>
          ) : null}
        </div>
      ) : null}

      {/* Optional Per-Agent Custom Runtime Override */}
      {draft.include &&
      draft.conflictPolicy !== "skip" &&
      availableComputers.length > 0 ? (
        <div className="space-y-2 border-t border-border/60 pt-2.5">
          <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-muted-foreground">
            <input
              checked={draft.useCustomRuntime}
              className="size-3.5 cursor-pointer rounded border-border accent-primary"
              onChange={(event) => {
                const checked = event.target.checked;
                onUpdateDraft(cardKey, (current) => ({
                  ...current,
                  useCustomRuntime: checked,
                  runtime: checked
                    ? isCompleteRuntimeDraft(current.runtime)
                      ? resolveDraftForComputer(
                          availableComputers,
                          current.runtime,
                        )
                      : resolveDraftForComputer(availableComputers, {
                          computerId:
                            current.runtime.computerId ||
                            resolution?.computer_id,
                          workspaceGrantId:
                            current.runtime.workspaceGrantId ||
                            resolution?.workspace_grant_id,
                          runtimeType:
                            current.runtime.runtimeType ||
                            resolution?.runtime_type,
                          model: current.runtime.model || resolution?.model,
                          reasoningEffort:
                            current.runtime.reasoningEffort ||
                            resolution?.reasoning_effort,
                        })
                    : current.runtime,
                }));
              }}
              type="checkbox"
            />
            <span>{t(m.customizeRuntimeToggle)}</span>
          </label>
          {draft.useCustomRuntime ? (
            <InlineRuntimeSelector
              computers={availableComputers}
              onChange={(nextRuntime) =>
                onUpdateDraft(cardKey, (current) => ({
                  ...current,
                  runtime: nextRuntime,
                }))
              }
              prefix={cardKey}
              value={draft.runtime}
            />
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
