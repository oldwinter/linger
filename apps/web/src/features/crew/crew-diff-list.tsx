import {
  Archive02Icon,
  ArrowRight02Icon,
  Folder01Icon,
  Layers01Icon,
  PencilEdit02Icon,
} from "@hugeicons/core-free-icons";
import { Fragment } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Select, SelectItem } from "@/components/ui/select";
import { ActorAvatar } from "@/features/rooms/members/actor-avatar";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import {
  buildCrewDiffSections,
  type CrewScenarioFlowPreview,
} from "./crew-diff-sections";
import {
  formatDirectReportScope,
  formatEffectiveSummary,
  formatEffectiveTargetTitle,
  formatHelperDisplayText,
  formatPlanIssue,
  formatRowUniqueConstraint,
  resolveScenarioEntryHelper,
} from "./crew-effective-copy";
import {
  evaluateEffectiveCrewPlan,
  formatHelperOptionLabel,
  type EffectiveCrewOperationView,
  type EffectiveCrewPlan,
} from "./crew-effective-plan";
import { lifeAreaMessage } from "./crew-life-wheel-model";
import { CrewMemberChips } from "./crew-member-chips";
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
  CREW_ACTION_BADGE_ENTRY_STYLE,
  CREW_ACTION_BADGE_GROUP_STYLE,
  CREW_ACTION_BADGE_ROLE_STYLE,
  CREW_AFTER_PANE_STYLE,
  CREW_BEFORE_PANE_STYLE,
  CREW_CONSTRAINT_PILL_CLASS,
  CREW_FLOW_ENTRY_NODE_STYLE,
  CREW_FLOW_GATE_BADGE_STYLE,
  CREW_JADE_BADGE_STYLE,
  CREW_JADE_TEXT_STYLE,
  CREW_MEMBER_CHIP_STYLE,
  CREW_MUTED_BODY_TEXT_CLASS,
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

function resolveActionBadge(
  item: EffectiveCrewOperationView,
  existingGroupKeys: ReadonlySet<string>,
  t: ReturnType<typeof useT>,
) {
  const op = item.operation;
  switch (op.kind) {
    case "upsert_scenario":
      return {
        style: CREW_ACTION_BADGE_ENTRY_STYLE,
        text: t(m.diffBadgeScenarioEntry),
      };
    case "set_scenario_role":
      return {
        style: CREW_ACTION_BADGE_ROLE_STYLE,
        text: t(m.diffBadgeScenarioRole),
      };
    case "upsert_group": {
      const exists = Boolean(
        op.payload.group_key && existingGroupKeys.has(op.payload.group_key),
      );
      const count = item.groupMembers.length;
      const text =
        count > 0
          ? t(
              exists
                ? m.diffBadgeUpdateGroupWithCount
                : m.diffBadgeCreateGroupWithCount,
              { count },
            )
          : t(exists ? m.diffBadgeUpdateGroup : m.diffBadgeCreateGroup);
      return {
        style: CREW_ACTION_BADGE_GROUP_STYLE,
        text,
      };
    }
    case "assign_group_member":
      return {
        style: CREW_ACTION_BADGE_GROUP_STYLE,
        text: t(m.diffBadgeAssignMember),
      };
    case "remove_group_member":
      return {
        style: CREW_ACTION_BADGE_ROLE_STYLE,
        text: t(m.diffBadgeRemoveMember),
      };
    case "remove_scenario_role":
      return {
        style: CREW_ACTION_BADGE_ROLE_STYLE,
        text: t(m.diffBadgeRemoveRole),
      };
  }
}

function gateLabel(
  mode: CrewHandoffMode | undefined,
  t: ReturnType<typeof useT>,
): string | undefined {
  switch (mode) {
    case "ask_user_first":
      return t(m.diffFlowGateAskFirst);
    case "direct_report":
      return t(m.diffFlowGateDirectReport);
    case "on_demand":
      return t(m.diffFlowGateOnDemand);
    default:
      return undefined;
  }
}

function CrewScenarioFlowStrip({
  flow,
}: {
  readonly flow: CrewScenarioFlowPreview;
}) {
  const t = useT();
  return (
    <div
      className="flex flex-wrap items-center gap-1.5 rounded-xl border border-border bg-card px-3 py-2 text-xs"
      data-crew-scenario-flow={flow.scenarioKey}
    >
      <span className="mr-1 text-xs font-medium text-muted-foreground">
        {t(m.diffFlowLabel)}
      </span>
      {flow.segments.map((segment, segIndex) => (
        <Fragment key={`${segment.kind}-${segIndex}`}>
          {segIndex > 0 ? (
            <span
              aria-hidden="true"
              className="mx-1 h-3.5 w-px shrink-0 bg-border"
              data-crew-flow-divider="true"
            />
          ) : null}
          <span
            className="inline-flex flex-wrap items-center gap-1.5"
            data-crew-flow-segment={segment.kind}
          >
            {segment.nodes.map((node, index) => {
              const displayName = formatHelperDisplayText(node.helper, t);
              const gate =
                index > 0 ? gateLabel(node.incomingGate, t) : undefined;
              return (
                <Fragment key={`${node.actorId}-${index}`}>
                  {index > 0 ? (
                    <span className="inline-flex items-center gap-1 text-muted-foreground">
                      <Icon icon={ArrowRight02Icon} size={12} />
                      {gate ? (
                        <>
                          <span
                            className="rounded-full px-1.5 py-0.5 text-xs font-medium"
                            data-crew-flow-gate={node.incomingGate}
                            style={CREW_FLOW_GATE_BADGE_STYLE}
                          >
                            {gate}
                          </span>
                          <Icon icon={ArrowRight02Icon} size={12} />
                        </>
                      ) : null}
                    </span>
                  ) : null}
                  <span
                    className="inline-flex max-w-full items-center rounded-lg border px-2 py-0.5 text-xs font-medium [overflow-wrap:anywhere]"
                    style={
                      node.isEntry
                        ? CREW_FLOW_ENTRY_NODE_STYLE
                        : CREW_BEFORE_PANE_STYLE
                    }
                    title={displayName}
                  >
                    {node.isEntry
                      ? t(m.diffFlowEntryPrefix, { name: displayName })
                      : displayName}
                  </span>
                </Fragment>
              );
            })}
            {segment.kind === "standalone" && segment.standaloneGate ? (
              <span
                className="rounded-full px-1.5 py-0.5 text-xs font-medium"
                data-crew-flow-gate={segment.standaloneGate}
                style={CREW_FLOW_GATE_BADGE_STYLE}
              >
                {gateLabel(segment.standaloneGate, t)}
              </span>
            ) : null}
          </span>
        </Fragment>
      ))}
    </div>
  );
}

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
  const existingGroupKeys = new Set(existingGroups.map((g) => g.group_key));
  const sections = buildCrewDiffSections(plan, existingScenarios);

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
    <div className="space-y-5" data-testid="crew-diff-list">
      {sections.map((section) => (
        <section
          className="space-y-2.5"
          data-crew-diff-section={section.kind}
          key={section.id}
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-2">
              <h3 className="text-xs font-semibold text-foreground [overflow-wrap:anywhere]">
                {section.kind === "scenario"
                  ? section.scenarioName
                    ? t(m.diffSectionScenarioTitle, {
                        scenario: section.scenarioName,
                      })
                    : t(m.diffSectionScenarioFallbackTitle)
                  : t(m.diffSectionGroupTitle)}
              </h3>
              <span className="shrink-0 rounded-full bg-muted px-2 py-0.5 text-xs font-medium text-muted-foreground tabular-nums">
                {t(m.diffSectionCount, { count: section.items.length })}
              </span>
            </div>
          </div>

          {section.kind === "scenario" && section.flow ? (
            <CrewScenarioFlowStrip flow={section.flow} />
          ) : null}

          <ul className="space-y-2.5">
            {section.items.map((item) => {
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
              const constraintTag = formatRowUniqueConstraint(item, t);
              const actionBadge = resolveActionBadge(
                item,
                existingGroupKeys,
                t,
              );
              const blockingRowIssues = checked
                ? item.issues.filter(
                    (issue) =>
                      issue.code !== "helper_archived" &&
                      issue.code !== "helper_unavailable",
                  )
                : [];
              const hasConflictingEntryOverride = item.issues.some(
                (issue) => issue.code === "conflicting_scenario_entry_override",
              );
              const avatarActorId =
                op.kind === "upsert_scenario"
                  ? (resolveScenarioEntryHelper(item)?.actorId ?? item.actorId)
                  : item.actorId;
              // Invariant (F7): non-conflicting parent scenario editor stays
              // aligned with title, avatar, flow strip, and confirm step via
              // resolveScenarioEntryHelper; conflicting overrides expose this
              // row's own override so the user can see and resolve the conflict.
              const displayedAssigneeActorId =
                op.kind === "upsert_scenario"
                  ? hasConflictingEntryOverride
                    ? (item.entryHelper?.actorId ?? item.actorId)
                    : (resolveScenarioEntryHelper(item)?.actorId ??
                      item.actorId)
                  : item.actorId;
              const showHelperAvatar =
                op.target_kind === "helper" ||
                (op.kind === "upsert_scenario" && Boolean(avatarActorId));

              return (
                <li
                  className={cn(
                    "space-y-2.5 rounded-xl border border-border bg-card p-3.5 transition-all motion-reduce:transition-none",
                    selectable
                      ? "hover:border-foreground/20"
                      : "bg-muted/30 opacity-85",
                    selectable && !checked && "opacity-60",
                  )}
                  data-crew-row-id={op.operation_id}
                  data-crew-selected={checked ? "true" : "false"}
                  key={op.operation_id}
                >
                  {/* Card Top Row: Full readable entity name (never crushed to 4 chars) + action badge + Adjust button */}
                  <div className="flex items-start justify-between gap-2.5">
                    <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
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
                      {showHelperAvatar ? (
                        <ActorAvatar
                          actorId={avatarActorId}
                          kind="agent"
                          name={rowTargetTitle}
                          showTitle={false}
                          size="xs"
                        />
                      ) : (
                        <span
                          aria-hidden="true"
                          className="flex size-6 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground"
                        >
                          <Icon
                            icon={
                              op.target_kind === "group"
                                ? Folder01Icon
                                : Layers01Icon
                            }
                            size={14}
                          />
                        </span>
                      )}
                      <span
                        className="text-sm font-semibold text-foreground [overflow-wrap:anywhere]"
                        data-crew-entity-name={op.operation_id}
                        title={rowTargetTitle}
                      >
                        {rowTargetTitle}
                      </span>
                      <span
                        className="shrink-0 rounded-full px-2.5 py-0.5 text-xs font-medium"
                        data-crew-action-badge={op.kind}
                        style={actionBadge.style}
                      >
                        {actionBadge.text}
                      </span>
                      {op.payload.focus_area ? (
                        <span
                          className="shrink-0 rounded-full px-2 py-0.5 text-xs font-medium"
                          data-crew-row-focus-area={op.payload.focus_area}
                          style={CREW_JADE_BADGE_STYLE}
                        >
                          {t(lifeAreaMessage(op.payload.focus_area))}
                        </span>
                      ) : null}
                      {item.isArchivedCleanup ? (
                        <span
                          className="shrink-0 rounded-full bg-muted px-2 py-0.5 text-xs font-medium text-muted-foreground"
                          data-crew-archived-cleanup={op.operation_id}
                        >
                          {t(m.diffArchivedCleanupBadge)}
                        </span>
                      ) : null}
                      {item.customized ? (
                        <span
                          className="shrink-0 rounded-full px-2 py-0.5 text-xs font-medium"
                          style={CREW_JADE_BADGE_STYLE}
                        >
                          {t(m.diffModifiedBadge)}
                        </span>
                      ) : null}
                    </div>

                    {canEdit ? (
                      <button
                        aria-expanded={isEditing}
                        className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-transparent px-2 py-1 text-xs font-medium text-muted-foreground transition-colors hover:border-border hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none"
                        data-crew-edit-row={op.operation_id}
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

                  {/* Card Body: Wide 2-Column Before -> After Diff (top-aligned, stacks cleanly on mobile) */}
                  <div className="grid grid-cols-1 items-stretch gap-2 sm:grid-cols-[minmax(0,1fr)_20px_minmax(0,1.35fr)]">
                    <div
                      className="flex flex-col gap-1 rounded-lg border px-3 py-2.5"
                      style={CREW_BEFORE_PANE_STYLE}
                    >
                      <span className="text-xs font-medium text-muted-foreground">
                        {t(m.diffColumnNow)}
                      </span>
                      <p className="text-xs leading-relaxed text-foreground/80 [overflow-wrap:anywhere]">
                        {op.before_summary}
                      </p>
                    </div>

                    <div
                      aria-hidden="true"
                      className={cn(
                        "flex items-center justify-center text-muted-foreground max-sm:rotate-90",
                        !checked && "opacity-40",
                      )}
                    >
                      <Icon icon={ArrowRight02Icon} size={14} />
                    </div>

                    <div
                      className="flex flex-col gap-1.5 rounded-lg border px-3 py-2.5"
                      style={
                        selectable && checked
                          ? CREW_AFTER_PANE_STYLE
                          : CREW_BEFORE_PANE_STYLE
                      }
                    >
                      <span
                        className="text-xs font-medium"
                        style={
                          selectable && checked
                            ? CREW_JADE_TEXT_STYLE
                            : undefined
                        }
                      >
                        {op.kind === "upsert_group" &&
                        groupMemberLabels.length > 0 &&
                        selectable &&
                        checked
                          ? t(m.diffAfterMembersLabel)
                          : t(m.diffColumnAfter)}
                      </span>

                      {!selectable ? (
                        <div className="space-y-1.5">
                          <span className="inline-flex items-center gap-1 rounded-full bg-muted px-2 py-0.5 text-xs font-medium text-muted-foreground">
                            <Icon icon={Archive02Icon} size={12} />
                            <span>
                              {helperStatus === "archived"
                                ? t(m.diffArchivedHelperBadge)
                                : t(m.diffUnavailableHelperBadge)}
                            </span>
                          </span>
                          <p className={CREW_MUTED_BODY_TEXT_CLASS}>
                            {helperStatus === "archived"
                              ? t(m.diffArchivedHelperHint)
                              : t(m.diffUnavailableHelperHint)}
                          </p>
                          <CrewMemberChips
                            dataAttributeName="data-crew-group-members"
                            members={groupMemberLabels}
                            operationId={op.operation_id}
                          />
                        </div>
                      ) : checked ? (
                        <div className="space-y-1.5 [overflow-wrap:anywhere]">
                          <p className="text-xs font-semibold leading-relaxed text-foreground">
                            {effectiveSummary}
                          </p>

                          <CrewMemberChips
                            dataAttributeName="data-crew-group-members"
                            members={groupMemberLabels}
                            operationId={op.operation_id}
                          />

                          {constraintTag ? (
                            <div className="flex flex-wrap gap-1.5 pt-0.5">
                              <span
                                className={CREW_CONSTRAINT_PILL_CLASS}
                                data-crew-impact-scope={op.operation_id}
                                style={CREW_MEMBER_CHIP_STYLE}
                              >
                                {constraintTag}
                              </span>
                            </div>
                          ) : null}

                          {item.directReport ? (
                            <div
                              className="space-y-0.5 rounded-lg border border-border/70 bg-card/85 px-2.5 py-1.5 text-xs"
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
                        </div>
                      ) : (
                        <p className="text-xs text-muted-foreground">
                          {t(m.diffKeepAsIs)}
                        </p>
                      )}
                    </div>
                  </div>

                  {/* Full-width Inline Editor Drawer beneath the card */}
                  {isEditing && canEdit ? (
                    <div
                      className="flex flex-wrap items-end gap-3 rounded-xl border border-border bg-muted/40 p-3"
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
                                plan.roster.ambiguousHelperIds.has(
                                  picked.actor_id,
                                )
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
                                (helper) =>
                                  helper.actor_id === displayedAssigneeActorId,
                              )
                                ? (displayedAssigneeActorId ?? "")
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
                                plan.roster.ambiguousHelperIds.has(
                                  picked.actor_id,
                                )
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
                                (helper) =>
                                  helper.actor_id === displayedEntryId,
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
                                (item.effectiveHandoffMode ===
                                  "direct_report" &&
                                  item.scenarioParticipantActorIds !==
                                    undefined &&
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
                                  (item.effectiveHandoffMode ===
                                    "direct_report" &&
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
                              override?.groupName ??
                              item.effectiveGroupName ??
                              ""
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
                            value={
                              item.effectiveHandoffMode ?? "ask_user_first"
                            }
                          >
                            {HANDOFF_MODE_OPTIONS.map((option) => (
                              <SelectItem
                                key={option.value}
                                value={option.value}
                              >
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
        </section>
      ))}
    </div>
  );
}
