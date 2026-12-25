import {
  AlertCircleIcon,
  Folder01Icon,
  Layers01Icon,
  RefreshIcon,
  SquareLock02Icon,
} from "@hugeicons/core-free-icons";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { ActorAvatar } from "@/features/rooms/members/actor-avatar";
import { useT } from "@/i18n/use-translation";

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
  type EffectiveCrewPlan,
} from "./crew-effective-plan";
import { CrewMemberChips } from "./crew-member-chips";
import type {
  CrewActionError,
  CrewGroup,
  CrewHelperSummary,
  CrewLocalOverride,
  CrewOutOfScopeFollowup,
  CrewProposedOperation,
  CrewScenario,
  CrewUnchangedGuaranteeCode,
} from "./crew-model";
import {
  CREW_AFTER_PANE_STYLE,
  CREW_CONSTRAINT_PILL_CLASS,
  CREW_JADE_TEXT_STYLE,
  CREW_MEMBER_CHIP_STYLE,
  CREW_WARNING_BANNER_CLASS,
} from "./crew-styles";
import { crewMessages as m } from "./crew.messages";

function guaranteeMessage(code: CrewUnchangedGuaranteeCode) {
  switch (code) {
    case "history_preserved":
      return m.guaranteeHistoryPreserved;
    case "memory_isolated":
      return m.guaranteeMemoryIsolated;
    case "permissions_unchanged":
      return m.guaranteePermissionsUnchanged;
    case "routines_unchanged":
      return m.guaranteeRoutinesUnchanged;
    case "active_tasks_unchanged":
      return m.guaranteeActiveTasksUnchanged;
    case "single_helper_direct_preserved":
      return m.guaranteeSingleHelperPreserved;
    case "no_group_chat_created":
      return m.guaranteeNoGroupChatCreated;
  }
}

function followupKindMessage(kind: CrewOutOfScopeFollowup["kind"]) {
  switch (kind) {
    case "archive_helper":
      return m.outOfScopeArchiveHelper;
    case "create_helper":
      return m.outOfScopeCreateHelper;
    case "handoff_experience":
      return m.outOfScopeHandoffExperience;
    case "routine_adjustment":
      return m.outOfScopeRoutineAdjustment;
  }
}

export function CrewConfirmStep({
  actionError,
  applying,
  existingGroups = [],
  existingScenarios = [],
  guarantees,
  helpers = [],
  helpersLoaded = true,
  isStaleSuggestion = false,
  onApply,
  onBack,
  onRefresh,
  outOfScopeFollowups = [],
  overridesByOperationId,
  plan: providedPlan,
  selectedOperations,
}: {
  readonly actionError: CrewActionError | null;
  readonly applying: boolean;
  readonly existingGroups?: readonly CrewGroup[];
  readonly existingScenarios?: readonly CrewScenario[];
  readonly guarantees: readonly { readonly code: CrewUnchangedGuaranteeCode }[];
  readonly helpers?: readonly CrewHelperSummary[];
  readonly helpersLoaded?: boolean;
  readonly isStaleSuggestion?: boolean;
  readonly onApply: () => void;
  readonly onBack: () => void;
  readonly onRefresh: () => void;
  readonly outOfScopeFollowups?: readonly CrewOutOfScopeFollowup[];
  readonly overridesByOperationId: Readonly<Record<string, CrewLocalOverride>>;
  readonly plan?: EffectiveCrewPlan;
  readonly selectedOperations: readonly CrewProposedOperation[];
}) {
  const t = useT();
  const plan =
    providedPlan ??
    evaluateEffectiveCrewPlan({
      existingGroups,
      existingScenarios,
      helpers,
      helpersLoaded,
      operations: selectedOperations,
      overridesByOperationId,
      selectedIds: new Set(selectedOperations.map((op) => op.operation_id)),
    });
  const selectedItems = selectedOperations
    .map((op) => plan.itemsById.get(op.operation_id))
    .filter((item): item is NonNullable<typeof item> => Boolean(item));
  const blockingIssues = selectedItems.flatMap((item) => item.issues);
  const hasBlockingGuard = blockingIssues.length > 0 || isStaleSuggestion;

  const blocksApply =
    actionError?.kind === "stale_revision" ||
    actionError?.kind === "expired" ||
    actionError?.kind === "stale_suggestion" ||
    actionError?.kind === "helper_archived" ||
    actionError?.kind === "helper_unavailable" ||
    actionError?.kind === "conflict";

  const errorTitle = (() => {
    switch (actionError?.kind) {
      case "helper_archived":
      case "helper_unavailable":
        return t(m.archivedConflictTitle);
      case "expired":
        return t(m.expiredConflictTitle);
      case "stale_revision":
      case "stale_suggestion":
      case "conflict":
        return t(m.staleConflictTitle);
      default:
        return t(m.applyFailedTitle);
    }
  })();

  const errorBody = (() => {
    if (actionError?.message?.trim()) return actionError.message;
    switch (actionError?.kind) {
      case "helper_archived":
      case "helper_unavailable":
        return t(m.archivedConflictDescription);
      case "expired":
        return t(m.expiredConflictDescription);
      case "stale_revision":
      case "stale_suggestion":
      case "conflict":
        return t(m.staleConflictDescription);
      default:
        return t(m.applyFailedDescription);
    }
  })();

  return (
    <div className="space-y-4" data-testid="crew-confirm-step">
      <div className="space-y-3 rounded-2xl border border-border bg-card p-4">
        <h3 className="text-sm font-semibold text-foreground">
          {t(m.confirmTitle, { count: selectedItems.length })}
        </h3>

        <ul className="space-y-2.5">
          {selectedItems.map((item) => {
            const op = item.operation;
            const targetName = formatEffectiveTargetTitle(item, t);
            const summaryText = formatEffectiveSummary(item, t);
            const constraintTag = formatRowUniqueConstraint(item, t);
            const groupMemberLabels = item.groupMembers.map((member) =>
              formatHelperDisplayText(member, t),
            );
            const avatarActorId =
              op.kind === "upsert_scenario"
                ? (resolveScenarioEntryHelper(item)?.actorId ?? item.actorId)
                : item.actorId;
            const showHelperAvatar =
              op.target_kind === "helper" ||
              (op.kind === "upsert_scenario" && Boolean(avatarActorId));

            return (
              <li
                className="space-y-2 rounded-xl border px-3.5 py-3 [overflow-wrap:anywhere]"
                data-crew-confirm-row={op.operation_id}
                key={op.operation_id}
                style={CREW_AFTER_PANE_STYLE}
              >
                <div className="flex items-start gap-2.5">
                  {showHelperAvatar ? (
                    <ActorAvatar
                      actorId={avatarActorId}
                      kind="agent"
                      name={targetName}
                      showTitle={false}
                      size="xs"
                    />
                  ) : (
                    <span
                      aria-hidden="true"
                      className="mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-lg bg-card text-muted-foreground"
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
                  <div className="min-w-0 flex-1 space-y-1">
                    <p
                      className="text-sm font-semibold text-foreground"
                      title={targetName}
                    >
                      {targetName}
                    </p>
                    <p className="text-xs leading-relaxed text-foreground/90">
                      {summaryText}
                    </p>
                  </div>
                </div>

                <CrewMemberChips
                  dataAttributeName="data-crew-confirm-group-members"
                  members={groupMemberLabels}
                  operationId={op.operation_id}
                />

                {item.directReport ? (
                  <div
                    className="space-y-0.5 rounded-lg border border-border/70 bg-card/85 px-2.5 py-1.5 text-xs text-foreground"
                    data-crew-confirm-direct-report={op.operation_id}
                  >
                    <span className="block font-medium">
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
                        data-crew-confirm-direct-report-responsibility={
                          op.operation_id
                        }
                      >
                        {t(m.diffDirectReportResponsibility, {
                          responsibility: item.directReport.responsibility,
                        })}
                      </span>
                    ) : null}
                    <span
                      className="block text-muted-foreground"
                      data-crew-confirm-direct-report-scope={op.operation_id}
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

                {op.kind === "set_scenario_role" && item.entryHelper ? (
                  <span
                    className="block text-xs text-muted-foreground"
                    data-crew-confirm-explicit-entry={op.operation_id}
                  >
                    {t(m.diffExplicitEntryOverrideNote, {
                      name: formatHelperDisplayText(item.entryHelper, t),
                    })}
                  </span>
                ) : null}

                {item.unlinkedParentGroupName ? (
                  <span
                    className="block text-xs text-muted-foreground"
                    data-crew-confirm-unlinked-group={op.operation_id}
                  >
                    {t(m.diffUnlinkedGroupNote, {
                      group: item.unlinkedParentGroupName,
                    })}
                  </span>
                ) : null}

                {constraintTag ? (
                  <div className="flex flex-wrap gap-1.5">
                    <span
                      className={CREW_CONSTRAINT_PILL_CLASS}
                      data-crew-confirm-impact-scope={op.operation_id}
                      style={CREW_MEMBER_CHIP_STYLE}
                    >
                      {constraintTag}
                    </span>
                  </div>
                ) : null}
              </li>
            );
          })}
        </ul>

        <div
          className="space-y-1.5 border-t border-border/70 pt-3 text-xs text-muted-foreground"
          data-testid="crew-unchanged-guarantees"
        >
          <p className="flex items-start gap-1.5 leading-relaxed">
            <span className="mt-0.5 shrink-0" style={CREW_JADE_TEXT_STYLE}>
              <Icon icon={SquareLock02Icon} size={13} />
            </span>
            <span>{t(m.confirmGuarantee)}</span>
          </p>
          {guarantees.length > 0 ? (
            <ul className="grid grid-cols-1 gap-1 pl-5 text-xs text-app-subtle sm:grid-cols-2">
              {guarantees.map((item) => (
                <li className="list-disc" key={item.code}>
                  {t(guaranteeMessage(item.code))}
                </li>
              ))}
            </ul>
          ) : null}
          <p className="pl-5 text-xs text-app-subtle">
            {t(m.confirmSeparateFlowsNote)}
          </p>
        </div>

        {outOfScopeFollowups.length > 0 ? (
          <div
            className="space-y-1.5 rounded-lg border border-border/70 bg-muted/40 p-3 text-xs"
            data-testid="crew-out-of-scope-followups"
          >
            <p className="font-medium text-foreground">
              {t(m.outOfScopeHeading)}
            </p>
            <ul className="space-y-1 text-muted-foreground">
              {outOfScopeFollowups.map((item, index) => (
                <li className="[overflow-wrap:anywhere]" key={index}>
                  <span className="font-medium text-foreground">
                    {t(followupKindMessage(item.kind))}
                  </span>
                  {" · "}
                  {item.summary}
                </li>
              ))}
            </ul>
          </div>
        ) : null}
      </div>

      {actionError ? (
        <div
          className="flex flex-wrap items-start justify-between gap-3 rounded-xl border border-(--app-status-danger-border) bg-(--app-status-danger-surface) p-3.5 text-xs"
          data-testid="crew-apply-error"
          role="alert"
        >
          <div className="flex min-w-0 flex-1 items-start gap-2">
            <Icon
              className="mt-0.5 shrink-0 text-(--app-status-danger-text)"
              icon={AlertCircleIcon}
              size={15}
            />
            <div className="space-y-0.5">
              <p className="font-semibold text-(--app-status-danger-text)">
                {errorTitle}
              </p>
              <p className="text-foreground/85 [overflow-wrap:anywhere]">
                {errorBody}
              </p>
            </div>
          </div>
          {blocksApply ? (
            <Button onClick={onRefresh} size="compact" tone="secondary">
              <Icon icon={RefreshIcon} size={13} />
              <span>{t(m.refreshLatest)}</span>
            </Button>
          ) : null}
        </div>
      ) : null}

      {hasBlockingGuard && !actionError ? (
        <div
          className={CREW_WARNING_BANNER_CLASS}
          data-testid="crew-confirm-unavailable-guard"
          role="alert"
        >
          <div className="min-w-0 flex-1 space-y-1 [overflow-wrap:anywhere]">
            {isStaleSuggestion ? (
              <p>{t(m.staleBannerExpired)}</p>
            ) : (
              blockingIssues.map((issue) => (
                <p
                  key={`${issue.operationId}-${issue.code}-${issue.parentOperationId ?? issue.helperName ?? "issue"}`}
                >
                  {formatPlanIssue(issue, t)}
                </p>
              ))
            )}
          </div>
          <Button onClick={onRefresh} size="compact" tone="secondary">
            <Icon icon={RefreshIcon} size={13} />
            <span>{t(m.refreshLatest)}</span>
          </Button>
        </div>
      ) : null}

      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/70 pt-3">
        <Button disabled={applying} onClick={onBack} tone="secondary">
          {t(m.backToEdit)}
        </Button>
        <Button
          data-testid="crew-confirm-apply-button"
          data-voice-risk="never"
          disabled={
            applying ||
            selectedItems.length === 0 ||
            blocksApply ||
            hasBlockingGuard
          }
          loading={applying}
          onClick={onApply}
          tone="primary"
        >
          {applying ? t(m.applyingAction) : t(m.applyAction)}
        </Button>
      </div>
    </div>
  );
}
