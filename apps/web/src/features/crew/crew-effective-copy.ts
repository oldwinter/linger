import type { useT } from "@/i18n/use-translation";

import {
  DEFAULT_DIRECT_REPORT_CONTENT_SCOPE,
  type CrewPlanIssue,
  type EffectiveCrewOperationView,
  type ResolvedHelperDisplay,
} from "./crew-effective-plan";
import type { CrewHandoffMode } from "./crew-model";
import { crewMessages as m } from "./crew.messages";

type Translator = ReturnType<typeof useT>;

/**
 * Localizes the canonical server direct-report content boundary so Preview,
 * Dry-run, and Final Confirmation display consistent en/zh-CN scope wording
 * while preserving any custom non-default server scope verbatim.
 */
export function formatDirectReportScope(
  scope: string | undefined,
  t: Translator,
): string {
  const trimmed = scope?.trim() ?? "";
  if (!trimmed || trimmed === DEFAULT_DIRECT_REPORT_CONTENT_SCOPE) {
    return t(m.diffDirectReportDefaultScope);
  }
  return trimmed;
}

/**
 * Formats a resolved helper reference into readable text without ever leaking
 * raw internal actor IDs.
 */
export function formatHelperDisplayText(
  ref: ResolvedHelperDisplay | undefined,
  t: Translator,
): string {
  if (!ref) return t(m.diffUnavailableHelperBadge);
  if (ref.label) return ref.label;
  return ref.status === "archived"
    ? t(m.diffArchivedHelperBadge)
    : t(m.diffUnavailableHelperBadge);
}

/**
 * Formats a blocking plan issue into plain, actionable guidance for the user.
 */
export function formatPlanIssue(issue: CrewPlanIssue, t: Translator): string {
  switch (issue.code) {
    case "helper_archived":
      return t(m.diffArchivedHelperHint);
    case "helper_unavailable":
      return t(m.diffUnavailableHelperHint);
    case "missing_parent_group":
      return issue.parentName
        ? t(m.issueMissingParentGroup, { group: issue.parentName })
        : t(m.issueMissingParentGroupGeneric);
    case "missing_parent_scenario":
      return issue.parentName
        ? t(m.issueMissingParentScenario, { scenario: issue.parentName })
        : t(m.issueMissingParentScenarioGeneric);
    case "missing_direct_report_recipient":
      return t(m.issueMissingDirectReportRecipient);
    case "self_handoff_recipient":
      return t(m.issueSelfHandoffRecipient);
    case "direct_report_recipient_not_in_scenario":
      return issue.helperName && issue.targetName
        ? t(m.issueDirectReportRecipientNotInScenarioNamed, {
            name: issue.helperName,
            scenario: issue.targetName,
          })
        : t(m.issueDirectReportRecipientNotInScenario);
    case "ambiguous_helper_name":
      return issue.helperName
        ? t(m.issueAmbiguousHelperName, { name: issue.helperName })
        : t(m.issueAmbiguousHelperNameGeneric);
    case "conflicting_scenario_entry_override":
      return issue.targetName
        ? t(m.issueConflictingScenarioEntryNamed, {
            scenario: issue.targetName,
          })
        : t(m.issueConflictingScenarioEntry);
    case "focus_area_scope_mismatch":
      return issue.targetName
        ? t(m.issueFocusAreaScopeMismatchTarget, { target: issue.targetName })
        : t(m.issueFocusAreaScopeMismatch);
  }
}

/**
 * Resolves the effective scenario entry helper for `upsert_scenario` rows so
 * title, summary, impact scope, and avatar stay 100% aligned with explicit
 * role-level entry overrides (matching `planner.go` and the flow strip).
 */
export function resolveScenarioEntryHelper(
  item: EffectiveCrewOperationView,
): ResolvedHelperDisplay | undefined {
  return (
    (item.checked ? item.effectiveScenarioEntryHelper : undefined) ??
    item.entryHelper ??
    item.effectiveScenarioEntryHelper ??
    item.targetHelper
  );
}

/**
 * Formats the primary target heading of an effective row without leaking raw
 * IDs or stale pre-override helper names.
 */
export function formatEffectiveTargetTitle(
  item: EffectiveCrewOperationView,
  t: Translator,
): string {
  const op = item.operation;
  if (op.target_kind === "group") {
    return (
      item.effectiveGroupName ?? op.payload.group_name ?? t(m.diffGroupTarget)
    );
  }
  if (op.target_kind === "scenario") {
    const entry = resolveScenarioEntryHelper(item);
    if (entry?.label) return entry.label;
    return (
      item.effectiveScenarioName ??
      op.payload.scenario_name ??
      t(m.diffScenarioTarget)
    );
  }
  if (item.targetHelper) return formatHelperDisplayText(item.targetHelper, t);
  return op.target_label;
}

export function formatHandoffGate(
  mode: CrewHandoffMode | undefined,
  t: Translator,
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

/**
 * Formats ONLY the row-unique semantic constraint badge(s) for a change card,
 * avoiding repeating the global "affects new tasks only / keeps chats unchanged"
 * disclaimer that lives once in the dialog footer.
 */
export function formatRowUniqueConstraint(
  item: EffectiveCrewOperationView,
  t: Translator,
): string | undefined {
  const op = item.operation;
  switch (op.kind) {
    case "upsert_scenario":
      return item.scenarioHasActiveRoles
        ? undefined
        : t(m.diffConstraintEntryOnly);
    case "set_scenario_role": {
      if (item.effectiveHandoffMode === "direct_report") {
        // Direct report renders its own structured disclosure box right below.
        return undefined;
      }
      if (item.effectiveHandoffMode === "on_demand") {
        if (item.handoffRecipient) {
          return t(m.diffConstraintOnDemandTarget, {
            recipient: formatHelperDisplayText(item.handoffRecipient, t),
          });
        }
        return t(m.diffConstraintOnDemand);
      }
      if (item.handoffRecipient) {
        return t(m.diffConstraintNextAskFirst, {
          recipient: formatHelperDisplayText(item.handoffRecipient, t),
        });
      }
      return t(m.diffConstraintAskFirst);
    }
    case "remove_group_member":
    case "remove_scenario_role":
      return t(m.diffConstraintRemovalSafe);
    case "upsert_group":
    case "assign_group_member":
      return undefined;
  }
}

/**
 * Builds the effective post-override, post-partial-selection summary directly
 * from structured operation fields and current UI language instead of relying
 * on raw model/server prose or substring replacements.
 */
export function formatEffectiveSummary(
  item: EffectiveCrewOperationView,
  t: Translator,
  includeResponsibility = true,
): string {
  const op = item.operation;
  const helperLabel = formatHelperDisplayText(item.targetHelper, t);
  const groupLabel =
    item.effectiveGroupName ?? op.payload.group_name ?? t(m.diffGroupTarget);
  const scenarioLabel =
    item.effectiveScenarioName ??
    op.payload.scenario_name ??
    t(m.diffScenarioTarget);

  if (item.isArchivedCleanup) {
    const target =
      op.kind === "remove_group_member" ? groupLabel : scenarioLabel;
    return t(m.diffArchivedCleanupSummary, { helper: helperLabel, target });
  }
  switch (op.kind) {
    case "remove_group_member":
      return t(m.diffRemoveMemberSummary, {
        group: groupLabel,
        helper: helperLabel,
      });
    case "remove_scenario_role":
      return t(m.diffRemoveRoleSummary, {
        helper: helperLabel,
        scenario: scenarioLabel,
      });
    case "upsert_group":
      return t(m.diffUpsertGroupSummary, { group: groupLabel });
    case "assign_group_member":
      return t(m.diffAssignMemberSummary, {
        group: groupLabel,
        helper: helperLabel,
      });
    case "upsert_scenario":
      return t(m.diffUpsertScenarioSummary, {
        helper: formatHelperDisplayText(resolveScenarioEntryHelper(item), t),
        scenario: scenarioLabel,
      });
    case "set_scenario_role": {
      const base = t(m.diffSetRoleSummary, {
        helper: helperLabel,
        scenario: scenarioLabel,
      });
      return includeResponsibility && item.effectiveResponsibility
        ? `${base} · ${item.effectiveResponsibility}`
        : base;
    }
  }
}

/**
 * Builds a consistent, localized impact-scope description directly from the
 * effective post-override, post-partial-selection plan state so Preview,
 * Confirm, and Applied Summary stay aligned with the active UI language and
 * never display stale pre-override helper/group names or raw English copy.
 */
export function formatEffectiveImpactScope(
  item: EffectiveCrewOperationView,
  t: Translator,
): string {
  const op = item.operation;
  const helperLabel = formatHelperDisplayText(item.targetHelper, t);
  const groupLabel =
    item.effectiveGroupName ?? op.payload.group_name ?? t(m.diffGroupTarget);
  const scenarioLabel =
    item.effectiveScenarioName ??
    op.payload.scenario_name ??
    t(m.diffScenarioTarget);

  switch (op.kind) {
    case "upsert_group": {
      if (item.groupMembers.length > 0) {
        const names = item.groupMembers
          .map((member) => formatHelperDisplayText(member, t))
          .join(", ");
        return t(m.diffImpactUpsertGroupWithMembers, {
          group: groupLabel,
          names,
        });
      }
      return t(m.diffImpactUpsertGroupOnly, { group: groupLabel });
    }
    case "assign_group_member":
      return t(m.diffImpactAssignMember, {
        group: groupLabel,
        helper: helperLabel,
      });
    case "remove_group_member":
      return item.isArchivedCleanup
        ? t(m.diffImpactRemoveArchivedMember, {
            group: groupLabel,
            helper: helperLabel,
          })
        : t(m.diffImpactRemoveMember, {
            group: groupLabel,
            helper: helperLabel,
          });
    case "upsert_scenario": {
      const entryLabel = formatHelperDisplayText(
        resolveScenarioEntryHelper(item),
        t,
      );
      return item.scenarioHasActiveRoles
        ? t(m.diffImpactUpsertScenarioWithRoles, {
            helper: entryLabel,
            scenario: scenarioLabel,
          })
        : t(m.diffImpactUpsertScenarioEntryOnly, {
            helper: entryLabel,
            scenario: scenarioLabel,
          });
    }
    case "set_scenario_role": {
      if (item.effectiveHandoffMode === "direct_report") {
        if (item.handoffRecipient) {
          return t(m.diffImpactSetRoleDirectReport, {
            helper: helperLabel,
            recipient: formatHelperDisplayText(item.handoffRecipient, t),
            scenario: scenarioLabel,
            scope: formatDirectReportScope(item.directReport?.deliveryScope, t),
          });
        }
        return t(m.diffImpactSetRoleDirectReportMissing, {
          scenario: scenarioLabel,
        });
      }
      if (item.effectiveHandoffMode === "on_demand") {
        return t(m.diffImpactSetRoleOnDemand, {
          helper: helperLabel,
          scenario: scenarioLabel,
        });
      }
      if (item.handoffRecipient) {
        return t(m.diffImpactSetRoleAskFirstTarget, {
          recipient: formatHelperDisplayText(item.handoffRecipient, t),
          scenario: scenarioLabel,
        });
      }
      return t(m.diffImpactSetRoleAskFirst, { scenario: scenarioLabel });
    }
    case "remove_scenario_role":
      return item.isArchivedCleanup
        ? t(m.diffImpactRemoveArchivedRole, {
            helper: helperLabel,
            scenario: scenarioLabel,
          })
        : t(m.diffImpactRemoveRole, {
            helper: helperLabel,
            scenario: scenarioLabel,
          });
  }
}

/**
 * Builds a concise, localized 1-2 line overview of the currently selected and
 * edited effective plan for the dialog hero header (Confirm and edited/partial
 * Preview) so stale pre-override names, unchecked items, or long English server
 * blocks never contradict the rows below or crowd the confirmation actions.
 */
export function formatEffectivePlanBrief(
  selectedItems: readonly EffectiveCrewOperationView[],
  isPartial: boolean,
  t: Translator,
): string {
  if (selectedItems.length === 0) {
    return t(m.previewNoneSelectedDescription);
  }
  const visibleCount = 2;
  const joiner = t(m.planBriefJoiner);
  const shown = selectedItems
    .slice(0, visibleCount)
    .map((item) => formatEffectiveSummary(item, t, false))
    .join(joiner);
  const overflow = selectedItems.length - visibleCount;
  const summary =
    overflow > 0
      ? t(m.planBriefMore, { count: overflow, items: shown })
      : t(m.planBriefSentence, { items: shown });
  return isPartial ? t(m.planBriefPartialTail, { summary }) : summary;
}

/** The first change is the heading. Keep the remaining changes in a short brief. */
export function formatSuggestionPreview(
  items: readonly EffectiveCrewOperationView[],
  t: Translator,
) {
  const [first, ...remaining] = items;
  if (!first) {
    return {
      title: t(m.preDiagnoseTitle),
      description: t(m.diagnosisInvalidNotice),
    };
  }
  return {
    title: formatEffectiveSummary(first, t, false),
    description: remaining.length
      ? formatEffectivePlanBrief(remaining, false, t)
      : formatEffectiveImpactScope(first, t),
  };
}
