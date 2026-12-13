import {
  Archive02Icon,
  ArrowRight02Icon,
  Layers01Icon,
  PencilEdit02Icon,
} from "@hugeicons/core-free-icons";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Select, SelectItem } from "@/components/ui/select";
import { ActorAvatar } from "@/features/rooms/members/actor-avatar";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import {
  formatDirectReportScope,
  formatEffectiveImpactScope,
  formatEffectiveSummary,
  formatEffectiveTargetTitle,
  formatHelperDisplayText,
  formatPlanIssue,
} from "./crew-effective-copy";
import {
  evaluateEffectiveCrewPlan,
  formatHelperOptionLabel,
  type EffectiveCrewPlan,
} from "./crew-effective-plan";
import { lifeAreaMessage } from "./crew-life-wheel-model";
import {
  canEditOperationAssignee,
  canEditOperationEntryAgent,
  canEditOperationGroupName,
  canEditOperationHandoffMode,
  canEditOperationHandoffTarget,
  isHelperEligibleForCrew,
  isOperationSelectable,
  type CrewGroup,
  type CrewHandoffMode,
  type CrewHelperSummary,
  type CrewLocalOverride,
  type CrewProposedOperation,
  type CrewScenario,
} from "./crew-model";
import {
  CREW_JADE_BADGE_STYLE,
  CREW_JADE_TEXT_STYLE,
  CREW_TEXT_INPUT_CLASS,
} from "./crew-styles";
import { crewMessages as m } from "./crew.messages";

const HANDOFF_MODE_OPTIONS: readonly {
  readonly value: CrewHandoffMode;
  readonly label:
    | typeof m.handoffAskUserFirst
    | typeof m.handoffDirectReport
    | typeof m.handoffOnDemand;
}[] = [
  { label: m.handoffAskUserFirst, value: "ask_user_first" },
  { label: m.handoffDirectReport, value: "direct_report" },
  { label: m.handoffOnDemand, value: "on_demand" },
];

export function CrewDiffList({
  disabled = false,
  editingOperationId,
  existingGroups = [],
  existingScenarios = [],
  helpers,
  helpersLoaded = true,
  onSetEditingOperation,
  onSetOverride,
  onToggleOperation,
  operations,
  overridesByOperationId,
  plan: providedPlan,
  selectedIds,
}: {
  readonly disabled?: boolean;
  readonly editingOperationId: string | null;
  readonly existingGroups?: readonly CrewGroup[];
  readonly existingScenarios?: readonly CrewScenario[];
  readonly helpers: readonly CrewHelperSummary[];
  readonly helpersLoaded?: boolean;
  readonly onSetEditingOperation: (operationId: string | null) => void;
  readonly onSetOverride: (
    operationId: string,
    override: CrewLocalOverride,
    options?: { readonly autoSelect?: boolean },
  ) => void;
  readonly onToggleOperation: (operationId: string) => void;
  readonly operations: readonly CrewProposedOperation[];
  readonly overridesByOperationId: Readonly<Record<string, CrewLocalOverride>>;
  readonly plan?: EffectiveCrewPlan;
  readonly selectedIds: ReadonlySet<string>;
}) {
  const t = useT();
  const plan =
    providedPlan ??
    evaluateEffectiveCrewPlan({
      existingGroups,
      existingScenarios,
      helpers,
      helpersLoaded,
      operations,
      overridesByOperationId,
      selectedIds,
    });
  const eligibleHelpers = helpers.filter(isHelperEligibleForCrew);

  if (operations.length === 0) {
    return (
      <div
        className="rounded-xl border border-dashed border-border bg-muted/40 px-4 py-6 text-center text-xs text-muted-foreground"
        data-testid="crew-diff-empty"
      >
        {t(m.templateNoChangesInView)}
      </div>
    );
  }

  return (
    <div className="space-y-1" data-testid="crew-diff-list">
      <div
        aria-hidden="true"
        className="hidden items-center gap-3 px-3 pb-1 text-xs text-muted-foreground sm:flex"
      >
        <span className="w-5 shrink-0" />
        <span className="w-32 shrink-0">{t(m.diffColumnItem)}</span>
        <span className="min-w-0 flex-1">{t(m.diffColumnNow)}</span>
        <span className="w-4 shrink-0" />
        <span
          className="min-w-0 flex-1 font-medium"
          style={CREW_JADE_TEXT_STYLE}
        >
          {t(m.diffColumnAfter)}
        </span>
      </div>

      <ul className="divide-y divide-border border-y border-border">
        {plan.items.map((item) => {
          const op = item.operation;
          const override = overridesByOperationId[op.operation_id];
          const { checked, helperStatus, selectable } = item;
          const groupMemberLabels = item.groupMembers.map((member) =>
            formatHelperDisplayText(member, t),
          );
          const isEditing = editingOperationId === op.operation_id;

          const canSwapAssignee =
            canEditOperationAssignee(op) && eligibleHelpers.length > 0;
          const canSwapEntryAgent =
            canEditOperationEntryAgent(op) && eligibleHelpers.length > 0;
          const canSwapHandoffTarget =
            canEditOperationHandoffTarget(op, override) &&
            eligibleHelpers.length > 0;
          const canRenameGroup = canEditOperationGroupName(op);
          const canChangeHandoff = canEditOperationHandoffMode(op);
          const canEdit =
            !disabled &&
            op.selectable &&
            (canSwapAssignee ||
              canSwapEntryAgent ||
              canSwapHandoffTarget ||
              (selectable && (canRenameGroup || canChangeHandoff)));

          const rowTargetTitle = formatEffectiveTargetTitle(item, t);
          const effectiveSummary = formatEffectiveSummary(item, t);
          const blockingRowIssues = checked
            ? item.issues.filter(
                (issue) =>
                  issue.code !== "helper_archived" &&
                  issue.code !== "helper_unavailable",
              )
            : [];

          return (
            <li
              className={cn(
                "px-2 py-3 transition-colors sm:px-3 motion-reduce:transition-none",
                selectable ? "hover:bg-muted/40" : "bg-muted/30 opacity-80",
              )}
              data-crew-row-id={op.operation_id}
              data-crew-selected={checked ? "true" : "false"}
              key={op.operation_id}
            >
              <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:gap-3">
                <div className="flex items-center justify-between gap-2 sm:w-36 sm:shrink-0 sm:justify-start">
                  <div className="flex min-w-0 items-center gap-2.5">
                    <input
                      aria-label={t(m.diffSelectRowAria, {
                        proposed: effectiveSummary,
                        target: rowTargetTitle,
                      })}
                      checked={checked}
                      className="size-4 shrink-0 cursor-pointer rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed"
                      data-crew-checkbox={op.operation_id}
                      disabled={!selectable || disabled}
                      onChange={() => onToggleOperation(op.operation_id)}
                      style={{ accentColor: "var(--town-lake-700)" }}
                      type="checkbox"
                    />
                    {op.target_kind === "helper" ? (
                      <ActorAvatar
                        actorId={item.actorId}
                        kind="agent"
                        name={rowTargetTitle}
                        showTitle={false}
                        size="xs"
                      />
                    ) : (
                      <span
                        aria-hidden="true"
                        className="flex size-7 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground"
                      >
                        <Icon icon={Layers01Icon} size={15} />
                      </span>
                    )}
                    <div className="min-w-0 flex-1 space-y-1">
                      <span className="block truncate text-sm font-medium text-foreground">
                        {rowTargetTitle}
                      </span>
                      {op.payload.focus_area ||
                      item.customized ||
                      item.isArchivedCleanup ? (
                        <div className="flex flex-wrap items-center gap-1">
                          {op.payload.focus_area ? (
                            <span
                              className="shrink-0 rounded-full px-1.5 py-0.5 text-xs font-medium"
                              data-crew-row-focus-area={op.payload.focus_area}
                              style={CREW_JADE_BADGE_STYLE}
                            >
                              {t(lifeAreaMessage(op.payload.focus_area))}
                            </span>
                          ) : null}
                          {item.isArchivedCleanup ? (
                            <span
                              className="shrink-0 rounded-full bg-muted px-1.5 py-0.5 text-xs font-medium text-muted-foreground"
                              data-crew-archived-cleanup={op.operation_id}
                            >
                              {t(m.diffArchivedCleanupBadge)}
                            </span>
                          ) : null}
                          {item.customized ? (
                            <span
                              className="shrink-0 rounded-full px-1.5 py-0.5 text-xs font-medium"
                              style={CREW_JADE_BADGE_STYLE}
                            >
                              {t(m.diffModifiedBadge)}
                            </span>
                          ) : null}
                        </div>
                      ) : null}
                    </div>
                  </div>
                  {canEdit ? (
                    <button
                      aria-expanded={isEditing}
                      className="inline-flex shrink-0 items-center gap-1 rounded-md px-1.5 py-0.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:hidden"
                      data-crew-edit-row={op.operation_id}
                      onClick={() =>
                        onSetEditingOperation(
                          isEditing ? null : op.operation_id,
                        )
                      }
                      type="button"
                    >
                      <Icon icon={PencilEdit02Icon} size={12} />
                      <span>
                        {isEditing ? t(m.diffDoneEditing) : t(m.diffEditOption)}
                      </span>
                    </button>
                  ) : null}
                </div>

                <div className="flex min-w-0 flex-1 items-center gap-2 pl-6 sm:gap-3 sm:pl-0">
                  <div className="min-w-0 flex-1 text-xs leading-snug text-muted-foreground [overflow-wrap:anywhere]">
                    {op.before_summary}
                  </div>

                  <div
                    aria-hidden="true"
                    className={cn(
                      "flex w-4 shrink-0 justify-center text-muted-foreground",
                      !checked && "opacity-40",
                    )}
                  >
                    <Icon icon={ArrowRight02Icon} size={14} />
                  </div>

                  <div className="flex min-w-0 flex-1 items-start justify-between gap-2">
                    <div className="min-w-0 flex-1 space-y-1 [overflow-wrap:anywhere]">
                      {!selectable ? (
                        <div className="space-y-0.5">
                          <span className="inline-flex items-center gap-1 rounded-full bg-muted px-2 py-0.5 text-xs font-medium text-muted-foreground">
                            <Icon icon={Archive02Icon} size={12} />
                            <span>
                              {helperStatus === "archived"
                                ? t(m.diffArchivedHelperBadge)
                                : t(m.diffUnavailableHelperBadge)}
                            </span>
                          </span>
                          <span className="block text-xs text-muted-foreground">
                            {helperStatus === "archived"
                              ? t(m.diffArchivedHelperHint)
                              : t(m.diffUnavailableHelperHint)}
                          </span>
                          {groupMemberLabels.length > 0 ? (
                            <span
                              className="block text-xs text-muted-foreground"
                              data-crew-group-members={op.operation_id}
                            >
                              {t(m.diffGroupMembersIncluded, {
                                names: groupMemberLabels.join(", "),
                              })}
                            </span>
                          ) : null}
                        </div>
                      ) : checked ? (
                        <>
                          <span
                            className="block text-xs font-semibold"
                            style={CREW_JADE_TEXT_STYLE}
                          >
                            {effectiveSummary}
                          </span>
                          <span
                            className="block text-xs leading-snug text-muted-foreground"
                            data-crew-impact-scope={op.operation_id}
                          >
                            {formatEffectiveImpactScope(item, t)}
                          </span>
                          {groupMemberLabels.length > 0 ? (
                            <span
                              className="block text-xs leading-snug text-foreground/85"
                              data-crew-group-members={op.operation_id}
                            >
                              {t(m.diffGroupMembersIncluded, {
                                names: groupMemberLabels.join(", "),
                              })}
                            </span>
                          ) : null}
                          {item.directReport ? (
                            <div
                              className="space-y-0.5 rounded-lg border border-border/70 bg-muted/40 px-2.5 py-1.5 text-xs"
                              data-crew-direct-report={op.operation_id}
                            >
                              <span className="block font-medium text-foreground">
                                {t(m.diffDirectReportHeading)}
                              </span>
                              <span className="block text-muted-foreground">
                                {t(m.diffDirectReportSender, {
                                  name: formatHelperDisplayText(
                                    item.directReport.sender,
                                    t,
                                  ),
                                })}
                                {" · "}
                                {t(m.diffDirectReportRecipient, {
                                  name: item.directReport.recipient
                                    ? formatHelperDisplayText(
                                        item.directReport.recipient,
                                        t,
                                      )
                                    : t(m.diffDirectReportMissingRecipient),
                                })}
                              </span>
                              {item.directReport.responsibility ? (
                                <span
                                  className="block text-muted-foreground"
                                  data-crew-direct-report-responsibility={
                                    op.operation_id
                                  }
                                >
                                  {t(m.diffDirectReportResponsibility, {
                                    responsibility:
                                      item.directReport.responsibility,
                                  })}
                                </span>
                              ) : null}
                              <span
                                className="block text-muted-foreground"
                                data-crew-direct-report-scope={op.operation_id}
                              >
                                {t(m.diffDirectReportScope, {
                                  scope: formatDirectReportScope(
                                    item.directReport.deliveryScope,
                                    t,
                                  ),
                                })}
                              </span>
                            </div>
                          ) : null}
                          {op.kind === "set_scenario_role" &&
                          item.entryHelper ? (
                            <p
                              className="text-xs text-muted-foreground"
                              data-crew-explicit-entry={op.operation_id}
                            >
                              {t(m.diffExplicitEntryOverrideNote, {
                                name: formatHelperDisplayText(
                                  item.entryHelper,
                                  t,
                                ),
                              })}
                            </p>
                          ) : null}
                          {item.unlinkedParentGroupName ? (
                            <p
                              className="text-xs text-muted-foreground"
                              data-crew-unlinked-group={op.operation_id}
                            >
                              {t(m.diffUnlinkedGroupNote, {
                                group: item.unlinkedParentGroupName,
                              })}
                            </p>
                          ) : null}
                          {blockingRowIssues.map((issue) => (
                            <p
                              className="rounded-md border border-(--app-status-warning-border) bg-(--app-status-warning-surface) px-2 py-1 text-xs text-(--app-status-warning-text)"
                              data-crew-row-issue={issue.code}
                              key={`${issue.code}-${issue.parentOperationId ?? issue.helperName ?? "row"}`}
                              role="alert"
                            >
                              {formatPlanIssue(issue, t)}
                            </p>
                          ))}
                        </>
                      ) : (
                        <span className="block text-xs text-muted-foreground opacity-70">
                          {t(m.diffKeepAsIs)}
                        </span>
                      )}
                    </div>

                    {canEdit ? (
                      <button
                        aria-expanded={isEditing}
                        className="hidden shrink-0 items-center gap-1 rounded-md px-1.5 py-1 text-xs font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:inline-flex"
                        data-crew-edit-row-desktop={op.operation_id}
                        onClick={() =>
                          onSetEditingOperation(
                            isEditing ? null : op.operation_id,
                          )
                        }
                        type="button"
                      >
                        <Icon icon={PencilEdit02Icon} size={12} />
                        <span>
                          {isEditing
                            ? t(m.diffDoneEditing)
                            : t(m.diffEditOption)}
                        </span>
                      </button>
                    ) : null}
                  </div>
                </div>
              </div>

              {isEditing && canEdit ? (
                <div
                  className="mt-2.5 ml-6 flex flex-wrap items-end gap-3 rounded-xl border border-border bg-muted/40 p-3"
                  data-testid={`crew-row-editor-${op.operation_id}`}
                >
                  {canSwapAssignee ? (
                    <div className="min-w-40 flex-1 space-y-1">
                      <span className="block text-xs font-medium text-muted-foreground">
                        {t(m.diffAssigneeLabel)}
                      </span>
                      <Select
                        aria-label={t(m.diffAssigneeLabel)}
                        onValueChange={(nextActorId) => {
                          const picked = eligibleHelpers.find(
                            (helper) => helper.actor_id === nextActorId,
                          );
                          if (
                            !picked ||
                            plan.roster.ambiguousHelperIds.has(picked.actor_id)
                          ) {
                            return;
                          }
                          const nextOverride: CrewLocalOverride = {
                            ...(op.kind === "upsert_scenario"
                              ? { entryAgentActorId: picked.actor_id }
                              : { targetActorId: picked.actor_id }),
                            targetDisplayName: picked.display_name,
                          };
                          const mergedOverride = {
                            ...override,
                            ...nextOverride,
                          };
                          const nowSelectable = isOperationSelectable(
                            op,
                            plan.roster.helpersById,
                            mergedOverride,
                            existingGroups,
                            existingScenarios,
                          );
                          onSetOverride(op.operation_id, nextOverride, {
                            autoSelect: !selectable && nowSelectable,
                          });
                        }}
                        value={
                          eligibleHelpers.some(
                            (helper) => helper.actor_id === item.actorId,
                          )
                            ? (item.actorId ?? "")
                            : ""
                        }
                      >
                        {eligibleHelpers.map((helper) => (
                          <SelectItem
                            disabled={plan.roster.ambiguousHelperIds.has(
                              helper.actor_id,
                            )}
                            key={helper.actor_id}
                            value={helper.actor_id}
                          >
                            {formatHelperOptionLabel(helper, plan.roster)}
                          </SelectItem>
                        ))}
                      </Select>
                    </div>
                  ) : null}

                  {canSwapEntryAgent ? (
                    <div className="min-w-40 flex-1 space-y-1">
                      <span className="block text-xs font-medium text-muted-foreground">
                        {t(m.diffEntryAgentLabel)}
                      </span>
                      <Select
                        aria-label={t(m.diffEntryAgentLabel)}
                        onValueChange={(nextActorId) => {
                          const picked = eligibleHelpers.find(
                            (helper) => helper.actor_id === nextActorId,
                          );
                          if (
                            !picked ||
                            plan.roster.ambiguousHelperIds.has(picked.actor_id)
                          ) {
                            return;
                          }
                          const nextOverride: CrewLocalOverride = {
                            entryAgentActorId: picked.actor_id,
                          };
                          const mergedOverride = {
                            ...override,
                            ...nextOverride,
                          };
                          const nowSelectable = isOperationSelectable(
                            op,
                            plan.roster.helpersById,
                            mergedOverride,
                            existingGroups,
                            existingScenarios,
                          );
                          onSetOverride(op.operation_id, nextOverride, {
                            autoSelect: !selectable && nowSelectable,
                          });
                        }}
                        value={(() => {
                          const displayedEntryId =
                            item.entryHelper?.actorId ??
                            (item.helperStatus === "eligible"
                              ? item.effectiveScenarioEntryHelper?.actorId
                              : undefined);
                          return eligibleHelpers.some(
                            (helper) => helper.actor_id === displayedEntryId,
                          )
                            ? (displayedEntryId ?? "")
                            : "";
                        })()}
                      >
                        {eligibleHelpers.map((helper) => (
                          <SelectItem
                            disabled={plan.roster.ambiguousHelperIds.has(
                              helper.actor_id,
                            )}
                            key={helper.actor_id}
                            value={helper.actor_id}
                          >
                            {formatHelperOptionLabel(helper, plan.roster)}
                          </SelectItem>
                        ))}
                      </Select>
                    </div>
                  ) : null}

                  {canSwapHandoffTarget ? (
                    <div className="min-w-40 flex-1 space-y-1">
                      <span className="block text-xs font-medium text-muted-foreground">
                        {t(m.diffHandoffTargetLabel)}
                      </span>
                      <Select
                        aria-label={t(m.diffHandoffTargetLabel)}
                        onValueChange={(nextActorId) => {
                          const picked = eligibleHelpers.find(
                            (helper) => helper.actor_id === nextActorId,
                          );
                          const disallowedHandoffRecipient =
                            nextActorId === item.actorId ||
                            (item.effectiveHandoffMode === "direct_report" &&
                              item.scenarioParticipantActorIds !== undefined &&
                              !item.scenarioParticipantActorIds.has(
                                nextActorId,
                              ));
                          if (
                            !picked ||
                            plan.roster.ambiguousHelperIds.has(
                              picked.actor_id,
                            ) ||
                            disallowedHandoffRecipient
                          ) {
                            return;
                          }
                          const nextOverride: CrewLocalOverride = {
                            handoffToActorId: picked.actor_id,
                          };
                          const mergedOverride = {
                            ...override,
                            ...nextOverride,
                          };
                          const nowSelectable = isOperationSelectable(
                            op,
                            plan.roster.helpersById,
                            mergedOverride,
                            existingGroups,
                            existingScenarios,
                          );
                          onSetOverride(op.operation_id, nextOverride, {
                            autoSelect: !selectable && nowSelectable,
                          });
                        }}
                        value={
                          eligibleHelpers.some(
                            (helper) =>
                              helper.actor_id ===
                              item.effectiveHandoffToActorId,
                          )
                            ? (item.effectiveHandoffToActorId ?? "")
                            : ""
                        }
                      >
                        {eligibleHelpers.map((helper) => (
                          <SelectItem
                            disabled={
                              plan.roster.ambiguousHelperIds.has(
                                helper.actor_id,
                              ) ||
                              helper.actor_id === item.actorId ||
                              (item.effectiveHandoffMode === "direct_report" &&
                                item.scenarioParticipantActorIds !==
                                  undefined &&
                                !item.scenarioParticipantActorIds.has(
                                  helper.actor_id,
                                ))
                            }
                            key={helper.actor_id}
                            value={helper.actor_id}
                          >
                            {formatHelperOptionLabel(helper, plan.roster)}
                          </SelectItem>
                        ))}
                      </Select>
                    </div>
                  ) : null}

                  {canRenameGroup ? (
                    <label className="min-w-44 flex-1 space-y-1">
                      <span className="block text-xs font-medium text-muted-foreground">
                        {t(m.diffGroupNameLabel)}
                      </span>
                      <input
                        className={CREW_TEXT_INPUT_CLASS}
                        data-crew-group-input={op.operation_id}
                        maxLength={80}
                        onChange={(event) =>
                          onSetOverride(op.operation_id, {
                            groupName: event.target.value,
                          })
                        }
                        placeholder={t(m.diffGroupNamePlaceholder)}
                        type="text"
                        value={
                          override?.groupName ?? item.effectiveGroupName ?? ""
                        }
                      />
                    </label>
                  ) : null}

                  {canChangeHandoff ? (
                    <div className="min-w-44 flex-1 space-y-1">
                      <span className="block text-xs font-medium text-muted-foreground">
                        {t(m.handoffModeLabel)}
                      </span>
                      <Select
                        aria-label={t(m.handoffModeLabel)}
                        onValueChange={(nextMode) => {
                          if (
                            nextMode === "ask_user_first" ||
                            nextMode === "direct_report" ||
                            nextMode === "on_demand"
                          ) {
                            onSetOverride(op.operation_id, {
                              handoffMode: nextMode,
                            });
                          }
                        }}
                        value={item.effectiveHandoffMode ?? "ask_user_first"}
                      >
                        {HANDOFF_MODE_OPTIONS.map((option) => (
                          <SelectItem key={option.value} value={option.value}>
                            {t(option.label)}
                          </SelectItem>
                        ))}
                      </Select>
                    </div>
                  ) : null}

                  <Button
                    onClick={() => onSetEditingOperation(null)}
                    size="compact"
                    tone="secondary"
                  >
                    {t(m.diffDoneEditing)}
                  </Button>
                </div>
              ) : null}
            </li>
          );
        })}
      </ul>
    </div>
  );
}
