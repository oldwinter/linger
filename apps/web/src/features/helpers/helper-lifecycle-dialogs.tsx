import "@/app/library-surface.css";
import {
  AlertCircleIcon,
  Archive02Icon,
  ArchiveRestoreIcon,
  CheckmarkCircle02Icon,
  Clock01Icon,
  SparklesIcon,
} from "@hugeicons/core-free-icons";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useId, useMemo, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { Select, SelectItem } from "@/components/ui/select";
import { showToast } from "@/components/ui/toast-store";
import { TeamHubError } from "@/features/teamhub/teamhub-client";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubAgentArchivePreview,
  TeamHubRoutine,
  TeamHubWorkItem,
} from "@/features/teamhub/teamhub-types";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";

import {
  completeHelperGoalWithHandoff,
  createHelperGoal,
} from "./helper-contract";
import {
  buildInitialHandoffSelection,
  computeArchiveImpact,
  describeDistinctHelperOptions,
  filterAuthorizedHandoffTargets,
  type HandoffCandidate,
  type HelperProfileSummary,
  type HelperPurpose,
} from "./helper-model";
import { HELPER_PURPOSE_META } from "./helper-purpose-badge";
import {
  HelperDistinctSelectOption,
  HelperDistinctTriggerLabel,
  HelperTargetClarification,
} from "./helper-target-clarification";
import { HELPER_INPUT_CLASS, HELPER_TEXTAREA_CLASS } from "./helper-ui-styles";
import { helpersMessages as m } from "./helpers.messages";

/**
 * Adds a new goal WorkItem to a helper (supporting multiple goals on the same
 * helper without exposing engineering issue-tracker fields).
 */
export function HelperNewGoalDialog({
  assigneeActorId,
  helperName,
  onClose,
  onCreated,
  roomId,
  tenantId,
}: {
  readonly assigneeActorId: string;
  readonly helperName: string;
  readonly onClose: () => void;
  readonly onCreated?: (item: TeamHubWorkItem) => void;
  readonly roomId: string;
  readonly tenantId: string;
}) {
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const t = useT();
  const formId = useId();
  const [title, setTitle] = useState("");
  const [criteria, setCriteria] = useState("");
  const createGoalInFlightRef = useRef(false);

  const createGoal = useMutation({
    mutationFn: () =>
      createHelperGoal(client, queryClient, {
        assigneeActorId,
        criteria,
        roomId,
        tenantId,
        title,
      }),
    onSettled: () => {
      createGoalInFlightRef.current = false;
    },
    onSuccess: (created) => {
      onCreated?.(created);
      onClose();
    },
  });

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (
      !title.trim() ||
      createGoalInFlightRef.current ||
      createGoal.isPending
    ) {
      return;
    }
    createGoalInFlightRef.current = true;
    createGoal.mutate();
  }

  return (
    <ModalDialog
      onClose={() => {
        if (!createGoalInFlightRef.current && !createGoal.isPending) onClose();
      }}
      size="sm"
      title={t(m.newGoalDialogTitle, { name: helperName })}
      footer={
        <>
          <Button
            disabled={createGoal.isPending}
            onClick={onClose}
            tone="ghost"
            type="button"
          >
            {t(commonMessages.cancel)}
          </Button>
          <Button
            disabled={!title.trim()}
            form={formId}
            loading={createGoal.isPending}
            tone="primary"
            type="submit"
          >
            {t(m.newGoalSubmit)}
          </Button>
        </>
      }
    >
      <form className="space-y-4 px-5 py-4" id={formId} onSubmit={handleSubmit}>
        <label className="block space-y-1.5">
          <span className="block text-xs font-medium text-app-ink">
            {t(m.newGoalTitleLabel)}
          </span>
          <input
            className={HELPER_INPUT_CLASS}
            maxLength={140}
            onChange={(event) => setTitle(event.target.value)}
            placeholder={t(m.newGoalTitlePlaceholder, { name: helperName })}
            type="text"
            value={title}
          />
        </label>
        <label className="block space-y-1.5">
          <span className="block text-xs font-medium text-app-ink">
            {t(m.newGoalCriteriaLabel)}
          </span>
          <textarea
            className={HELPER_TEXTAREA_CLASS}
            maxLength={320}
            onChange={(event) => setCriteria(event.target.value)}
            placeholder={t(m.newGoalCriteriaPlaceholder)}
            rows={2}
            value={criteria}
          />
        </label>
        {createGoal.error ? (
          <p className="text-xs text-app-danger" role="alert">
            {createGoal.error instanceof TeamHubError &&
            createGoal.error.message
              ? createGoal.error.message
              : t(m.newGoalFailed)}
          </p>
        ) : null}
      </form>
    </ModalDialog>
  );
}

/**
 * Completes a single goal with optional, explicitly user-ticked experience
 * handoff to an authorized active helper.
 * INVARIANT: Every handoff item starts unchecked (`selected: false`), and
 * completing a goal keeps the helper active (separate from archiving).
 */
export function HelperCompleteGoalDialog({
  candidates,
  helpers,
  onClose,
  roomId,
  sourceHelperActorId,
  sourceHelperName,
  tenantId,
  workItem,
}: {
  readonly candidates: readonly HandoffCandidate[];
  readonly helpers: readonly HelperProfileSummary[];
  readonly onClose: () => void;
  readonly roomId: string;
  readonly sourceHelperActorId: string;
  readonly sourceHelperName: string;
  readonly tenantId: string;
  readonly workItem: TeamHubWorkItem;
}) {
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const t = useT();

  // All entries MUST start unchecked.
  const [selection, setSelection] = useState(() =>
    buildInitialHandoffSelection(candidates),
  );
  const authorizedTargets = useMemo(
    () => filterAuthorizedHandoffTargets(helpers, sourceHelperActorId),
    [helpers, sourceHelperActorId],
  );
  const targetOptions = useMemo(
    () =>
      describeDistinctHelperOptions(authorizedTargets, (purpose) =>
        t(HELPER_PURPOSE_META[purpose].label),
      ),
    [authorizedTargets, t],
  );
  // Recipient MUST be explicitly chosen once any handoff item is checked.
  const [targetActorId, setTargetActorId] = useState("");

  const selectedEntries = useMemo(
    () => selection.filter((entry) => entry.selected),
    [selection],
  );
  const selectedTargetOption = targetOptions.find(
    (item) => item.helper.actorId === targetActorId,
  );
  const selectedTarget =
    selectedTargetOption && !selectedTargetOption.ambiguous
      ? selectedTargetOption.helper
      : undefined;

  const completeInFlightRef = useRef(false);
  const completeMutation = useMutation({
    mutationFn: () =>
      completeHelperGoalWithHandoff(client, queryClient, {
        agentActorId: sourceHelperActorId,
        handoff:
          selectedEntries.length > 0 && selectedTarget
            ? {
                entries: selectedEntries.map((entry) => ({
                  content: entry.content,
                  title: entry.title,
                })),
                sourceHelperName,
                targetAgentActorId: selectedTarget.actorId,
              }
            : undefined,
        roomId,
        tenantId,
        workItem,
      }),
    onSettled: () => {
      completeInFlightRef.current = false;
    },
    onSuccess: () => {
      showToast({
        message:
          selectedEntries.length > 0 && selectedTarget && selectedTargetOption
            ? t(m.completeGoalSuccessWithHandoff, {
                target: selectedTargetOption.label,
              })
            : t(m.completeGoalSuccess),
        tone: "success",
      });
      onClose();
    },
  });

  const canSubmit = selectedEntries.length === 0 || Boolean(selectedTarget);

  function handleConfirmComplete() {
    if (
      !canSubmit ||
      completeInFlightRef.current ||
      completeMutation.isPending
    ) {
      return;
    }
    completeInFlightRef.current = true;
    completeMutation.mutate();
  }

  return (
    <ModalDialog
      onClose={() => {
        if (!completeInFlightRef.current && !completeMutation.isPending) {
          onClose();
        }
      }}
      size="md"
      title={t(m.completeGoalTitle)}
      footer={
        <>
          <Button
            disabled={completeMutation.isPending}
            onClick={onClose}
            tone="ghost"
            type="button"
          >
            {t(commonMessages.cancel)}
          </Button>
          <Button
            disabled={!canSubmit}
            loading={completeMutation.isPending}
            onClick={handleConfirmComplete}
            tone="primary"
            type="button"
          >
            <Icon icon={CheckmarkCircle02Icon} size={14} />
            {t(m.completeGoalConfirm)}
          </Button>
        </>
      }
    >
      <div
        className="space-y-4 px-5 py-4"
        data-testid="helper-complete-goal-dialog"
      >
        <section className="rounded-xl border border-border bg-muted/40 px-3.5 py-3">
          <p className="text-2xs font-medium text-app-muted">
            {t(m.completeGoalRecapHeading)}
          </p>
          <p className="mt-1 text-sm font-medium text-foreground">
            {workItem.title}
          </p>
          {workItem.description ? (
            <p className="mt-1 whitespace-pre-line text-xs leading-5 text-app-muted">
              {workItem.description}
            </p>
          ) : null}
        </section>

        {selection.length > 0 ? (
          <section className="space-y-2.5">
            <div>
              <h3 className="flex items-center gap-1.5 text-xs font-medium text-foreground">
                <Icon icon={SparklesIcon} size={14} />
                {t(m.completeGoalHandoffHeading)}
              </h3>
              <p className="mt-0.5 text-xs text-app-muted">
                {t(m.completeGoalHandoffHint)}
              </p>
            </div>
            <div className="space-y-1.5">
              {selection.map((entry) => {
                const checkboxId = `handoff-entry-${entry.id}`;
                return (
                  <label
                    className="flex cursor-pointer items-start gap-2.5 rounded-xl border border-border bg-card px-3 py-2.5 text-left transition-colors hover:bg-app-hover"
                    htmlFor={checkboxId}
                    key={entry.id}
                  >
                    <input
                      aria-label={entry.title}
                      checked={entry.selected}
                      className="mt-0.5 size-4 shrink-0 accent-primary"
                      id={checkboxId}
                      onChange={(event) => {
                        const checked = event.target.checked;
                        setSelection((current) =>
                          current.map((item) =>
                            item.id === entry.id
                              ? { ...item, selected: checked }
                              : item,
                          ),
                        );
                      }}
                      type="checkbox"
                    />
                    <span className="min-w-0 flex-1">
                      <span className="block text-xs font-medium text-foreground">
                        {entry.title}
                      </span>
                      <span className="mt-0.5 block text-xs leading-5 text-app-muted">
                        {entry.content}
                      </span>
                    </span>
                  </label>
                );
              })}
            </div>

            {selectedEntries.length > 0 ? (
              authorizedTargets.length > 0 ? (
                <div className="space-y-1.5 pt-1">
                  <span className="block text-xs font-medium text-app-ink">
                    {t(m.completeGoalTargetLabel)}
                  </span>
                  <Select
                    aria-label={t(m.completeGoalTargetLabel)}
                    className="w-full"
                    onValueChange={setTargetActorId}
                    placeholder={t(m.completeGoalTargetPlaceholder)}
                    popupClassName="runtime-model-select-popup"
                    value={targetActorId}
                  >
                    {targetOptions.map((option) => (
                      <SelectItem
                        key={option.helper.actorId}
                        triggerLabel={
                          <HelperDistinctTriggerLabel option={option} />
                        }
                        value={option.helper.actorId}
                      >
                        <HelperDistinctSelectOption option={option} />
                      </SelectItem>
                    ))}
                  </Select>
                  <HelperTargetClarification
                    onAfterInspect={onClose}
                    options={targetOptions}
                    selectedOption={selectedTargetOption}
                    summaryTestId="handoff-selected-target-summary"
                    tenantId={tenantId}
                    warningTestId="handoff-ambiguous-target-warning"
                  />
                </div>
              ) : (
                <p className="text-xs text-app-muted" role="status">
                  {t(m.completeGoalNoTargets)}
                </p>
              )
            ) : null}
          </section>
        ) : null}

        <p className="text-xs leading-5 text-app-muted">
          {t(m.completeGoalStayActiveNote)}
        </p>

        {completeMutation.error ? (
          <p className="text-xs text-app-danger" role="alert">
            {completeMutation.error instanceof TeamHubError &&
            completeMutation.error.message
              ? completeMutation.error.message
              : t(m.completeGoalFailed)}
          </p>
        ) : null}
      </div>
    </ModalDialog>
  );
}

/**
 * Preflight archive confirmation dialog for a helper.
 * Displays real impact, unfinished items, and enabled reminders; blocks
 * silent interruption while work is actively running.
 */
export function HelperArchiveDialog({
  activeRunsCount = 0,
  error,
  helperName,
  isPending = false,
  onClose,
  onConfirmArchive,
  pendingDecisionsCount = 0,
  purpose,
  routines,
  serverPreview,
  workItems,
}: {
  readonly activeRunsCount?: number;
  readonly error?: string;
  readonly helperName: string;
  readonly isPending?: boolean;
  readonly onClose: () => void;
  readonly onConfirmArchive: () => void;
  readonly pendingDecisionsCount?: number;
  readonly purpose?: HelperPurpose;
  readonly routines: readonly TeamHubRoutine[];
  readonly serverPreview?: TeamHubAgentArchivePreview;
  readonly workItems: readonly TeamHubWorkItem[];
}) {
  const t = useT();
  const localImpact = useMemo(
    () =>
      computeArchiveImpact({
        activeRunsCount,
        helperName,
        pendingDecisionsCount,
        purpose,
        routines,
        workItems,
      }),
    [
      activeRunsCount,
      helperName,
      pendingDecisionsCount,
      purpose,
      routines,
      workItems,
    ],
  );
  const hasRunningWork = serverPreview
    ? (Array.isArray(serverPreview.active_runs)
        ? serverPreview.active_runs.filter(
            (item) => Boolean(item) && typeof item === "object",
          ).length
        : 0) > 0
    : localImpact.hasRunningWork;
  const unfinishedCount = serverPreview
    ? Array.isArray(serverPreview.open_work_items)
      ? serverPreview.open_work_items.filter(
          (item) => Boolean(item) && typeof item === "object",
        ).length
      : 0
    : localImpact.unfinishedGoals.length;
  const pendingDecisionTotal = serverPreview
    ? Array.isArray(serverPreview.pending_decisions)
      ? serverPreview.pending_decisions.filter(
          (item) => Boolean(item) && typeof item === "object",
        ).length
      : 0
    : localImpact.pendingDecisionsCount;
  const enabledRoutinesCount = serverPreview
    ? (Array.isArray(serverPreview.routines_to_pause)
        ? serverPreview.routines_to_pause
        : []
      ).filter(
        (item): item is NonNullable<typeof item> =>
          Boolean(item) && typeof item === "object" && item.enabled,
      ).length
    : localImpact.enabledRoutines.length;

  return (
    <ModalDialog
      onClose={() => {
        if (!isPending) onClose();
      }}
      size="sm"
      title={t(m.archiveDialogTitle, { name: helperName })}
      footer={
        hasRunningWork ? (
          <Button onClick={onClose} tone="primary" type="button">
            {t(m.archiveGotIt)}
          </Button>
        ) : (
          <>
            <Button
              disabled={isPending}
              onClick={onClose}
              tone="ghost"
              type="button"
            >
              {t(commonMessages.cancel)}
            </Button>
            <Button
              data-voice-risk="never"
              loading={isPending}
              onClick={onConfirmArchive}
              tone="primary"
              type="button"
            >
              {enabledRoutinesCount > 0
                ? t(m.archivePauseAndConfirm)
                : t(m.archiveConfirm)}
            </Button>
          </>
        )
      }
    >
      <div
        className="space-y-3.5 px-5 py-4"
        data-testid="helper-archive-dialog"
      >
        {hasRunningWork ? (
          <div
            className="flex items-start gap-2.5 rounded-xl border border-(--app-status-warning-border) bg-(--app-status-warning-surface) px-3.5 py-3 text-xs leading-5 text-(--app-status-warning-text)"
            role="alert"
          >
            <Icon
              className="mt-0.5 shrink-0"
              icon={AlertCircleIcon}
              size={15}
            />
            <span>
              {t(m.archiveRunningBlockedBanner, { name: helperName })}
            </span>
          </div>
        ) : (
          <>
            {unfinishedCount > 0 ||
            pendingDecisionTotal > 0 ||
            enabledRoutinesCount > 0 ? (
              <div className="space-y-1.5 rounded-xl border border-(--app-status-warning-border) bg-(--app-status-warning-surface) px-3.5 py-3 text-xs leading-5 text-(--app-status-warning-text)">
                {unfinishedCount > 0 ? (
                  <p>
                    {t(m.archiveUnfinishedNotice, {
                      count: unfinishedCount,
                    })}
                  </p>
                ) : null}
                {pendingDecisionTotal > 0 ? (
                  <p>
                    {t(m.archiveDecisionsNotice, {
                      count: pendingDecisionTotal,
                    })}
                  </p>
                ) : null}
                {enabledRoutinesCount > 0 ? (
                  <p>
                    {t(m.archiveRoutinesNotice, {
                      count: enabledRoutinesCount,
                    })}
                  </p>
                ) : null}
              </div>
            ) : null}
          </>
        )}

        <div className="divide-y divide-border overflow-hidden rounded-xl border border-border bg-card">
          <div className="flex items-start gap-3 px-3.5 py-3">
            <Icon
              className="mt-0.5 shrink-0 text-app-muted"
              icon={Archive02Icon}
              size={15}
            />
            <div className="min-w-0 flex-1">
              <p className="text-xs font-medium text-foreground">
                {t(m.archiveImpactKeepHistory)}
              </p>
              <p className="mt-0.5 text-xs leading-5 text-app-muted">
                {t(m.archiveImpactKeepHistoryDetail)}
              </p>
            </div>
          </div>
          <div className="flex items-start gap-3 px-3.5 py-3">
            <Icon
              className="mt-0.5 shrink-0 text-app-muted"
              icon={Clock01Icon}
              size={15}
            />
            <div className="min-w-0 flex-1">
              <p className="text-xs font-medium text-foreground">
                {t(m.archiveImpactStopDispatch)}
              </p>
              <p className="mt-0.5 text-xs leading-5 text-app-muted">
                {t(m.archiveImpactStopDispatchDetail)}
              </p>
            </div>
          </div>
        </div>

        {error ? (
          <p className="text-xs text-app-danger" role="alert">
            {error}
          </p>
        ) : null}
      </div>
    </ModalDialog>
  );
}

/**
 * Restore confirmation dialog guaranteeing no missed-run backfill and no
 * automatic reminder re-enabling.
 */
export function HelperRestoreDialog({
  error,
  helperName,
  isPending = false,
  onClose,
  onConfirmRestore,
}: {
  readonly error?: string;
  readonly helperName: string;
  readonly isPending?: boolean;
  readonly onClose: () => void;
  readonly onConfirmRestore: () => void;
}) {
  const t = useT();
  return (
    <ModalDialog
      onClose={() => {
        if (!isPending) onClose();
      }}
      size="sm"
      title={t(m.restoreDialogTitle, { name: helperName })}
      footer={
        <>
          <Button
            disabled={isPending}
            onClick={onClose}
            tone="ghost"
            type="button"
          >
            {t(commonMessages.cancel)}
          </Button>
          <Button
            loading={isPending}
            onClick={onConfirmRestore}
            tone="primary"
            type="button"
          >
            <Icon icon={ArchiveRestoreIcon} size={14} />
            {t(m.restoreConfirm)}
          </Button>
        </>
      }
    >
      <div
        className="space-y-3 px-5 py-4 text-sm text-app-body"
        data-testid="helper-restore-dialog"
      >
        <p>{t(m.restoreDialogBody)}</p>
        <div className="rounded-xl border border-border bg-muted/45 px-3.5 py-3 text-xs leading-5 text-app-muted">
          {t(m.restoreDialogNoBackfill)}
        </div>
        {error ? (
          <p className="text-xs text-app-danger" role="alert">
            {error}
          </p>
        ) : null}
      </div>
    </ModalDialog>
  );
}
