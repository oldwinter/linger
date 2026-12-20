import {
  ArrowRight01Icon,
  SquareLock02Icon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import { useLayoutEffect, useRef, useState } from "react";

import { Icon } from "@/components/ui/icon";
import { useInterfaceMode } from "@/features/rooms/interface-mode/workspace-context";
import type { TeamHubError } from "@/features/teamhub/teamhub-error";
import type { TeamHubWorkItem } from "@/features/teamhub/teamhub-types";
import type { Translate } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import {
  AgentTaskCloseGuardBanner,
  isWorkItemCloseGuardError,
} from "../work-item-close-guard";
import { updateFailureMessage } from "../work-item-failure";
import { useWorkItemTransition } from "../work-item-queries";
import type { WorkItemTransitionSpec } from "../work-item-transitions";
import { workItemsViewMessages as vm } from "../work-items-view.messages";
import {
  deriveWorkItemLifecycle,
  type LifecycleStageId,
  type LifecycleStageModel,
} from "./work-item-clarity-model";
import { workItemClarityMessages as cm } from "./work-item-clarity.messages";

interface CloseGuardBlock {
  readonly error: TeamHubError;
  readonly expectedVersion: number;
  readonly itemId: string;
  readonly resolution?: NonNullable<TeamHubWorkItem["resolution"]>;
}

interface ScopedPendingStage {
  readonly itemId: string;
  readonly stageId: LifecycleStageId;
}

interface ScopedError {
  readonly itemId: string;
  readonly message: string;
}

function stageLabel(
  stageId: LifecycleStageId,
  closedResolution: TeamHubWorkItem["resolution"] | undefined,
  t: Translate,
): string {
  switch (stageId) {
    case "todo":
      return t(vm.statusTodo);
    case "in-progress":
      return t(vm.statusInProgress);
    case "waiting":
      return t(vm.statusWaiting);
    case "done":
      if (closedResolution === "failed") return t(vm.statusClosedFailed);
      if (closedResolution === "duplicate") return t(vm.statusClosedDuplicate);
      if (closedResolution === "not_planned") {
        return t(vm.statusClosedNotPlanned);
      }
      return t(vm.statusDone);
  }
}

function stageSegmentBarClass(
  stage: LifecycleStageModel,
  isClosedNonCompleted: boolean,
): string {
  if (stage.current) {
    if (stage.id === "waiting") return "bg-app-warning";
    if (stage.id === "done") {
      return isClosedNonCompleted
        ? "bg-muted-foreground/70"
        : "bg-(--app-status-success-text)";
    }
    if (stage.id === "in-progress") return "bg-app-info";
    return "bg-foreground/70";
  }
  if (stage.completed) {
    return "bg-(--app-status-success-text)/80";
  }
  return "bg-border";
}

/**
 * Calm 4-stage Work Item lifecycle stepper (`todo -> in-progress -> waiting ->
 * done`) with safe one-click optimistic-locked transitions, double-click guard,
 * managed-task/archive lock messaging, and inline `AgentTaskCloseGuardBanner`
 * recovery for `WORK_ITEM_HAS_OPEN_WORK`.
 */
export function WorkItemLifecycleStrip({
  item,
  onOpenItem,
  tenantId,
}: {
  readonly item: TeamHubWorkItem;
  readonly onOpenItem?: (workItemId: string) => void;
  readonly tenantId: string;
}) {
  const t = useT();
  const isSimple = Boolean(useInterfaceMode()?.simple);
  const transition = useWorkItemTransition(tenantId, item.id);
  const activeItemIdRef = useRef(item.id);
  const inFlightItemIdsRef = useRef<Set<string>>(new Set());
  const [pendingState, setPendingState] = useState<ScopedPendingStage | null>(
    null,
  );
  const [errorState, setErrorState] = useState<ScopedError | null>(null);
  const [closeGuardState, setCloseGuardState] =
    useState<CloseGuardBlock | null>(null);

  useLayoutEffect(() => {
    activeItemIdRef.current = item.id;
  }, [item.id]);

  const lifecycle = deriveWorkItemLifecycle(item);
  const pendingStage =
    pendingState?.itemId === item.id ? pendingState.stageId : null;
  const transitionError =
    errorState?.itemId === item.id ? errorState.message : null;
  const closeGuard =
    closeGuardState?.itemId === item.id ? closeGuardState : null;
  const isBusy = pendingStage !== null;

  async function runTransition(
    stageId: LifecycleStageId,
    spec: WorkItemTransitionSpec,
  ) {
    const targetItemId = item.id;
    const targetVersion = item.version;
    if (inFlightItemIdsRef.current.has(targetItemId)) return;
    inFlightItemIdsRef.current.add(targetItemId);
    setPendingState({ itemId: targetItemId, stageId });
    setErrorState(null);
    setCloseGuardState(null);
    try {
      await transition.mutateAsync({
        expectedVersion: targetVersion,
        resolution: spec.resolution,
        state: spec.state,
      });
    } catch (cause) {
      if (activeItemIdRef.current !== targetItemId) {
        return;
      }
      if (isWorkItemCloseGuardError(cause) && spec.state === "resolved") {
        setCloseGuardState({
          error: cause,
          expectedVersion: targetVersion,
          itemId: targetItemId,
          resolution: spec.resolution,
        });
      } else {
        setErrorState({
          itemId: targetItemId,
          message: updateFailureMessage(cause, t),
        });
      }
    } finally {
      inFlightItemIdsRef.current.delete(targetItemId);
      setPendingState((current) =>
        current?.itemId === targetItemId ? null : current,
      );
    }
  }

  async function handleForceClose(reason: string) {
    const targetItemId = item.id;
    const activeGuard =
      closeGuardState?.itemId === targetItemId ? closeGuardState : null;
    if (!activeGuard || inFlightItemIdsRef.current.has(targetItemId)) return;
    inFlightItemIdsRef.current.add(targetItemId);
    setPendingState({ itemId: targetItemId, stageId: "done" });
    setErrorState(null);
    try {
      await transition.mutateAsync({
        expectedVersion: activeGuard.expectedVersion,
        force: true,
        forceReason: reason,
        resolution: activeGuard.resolution,
        state: "resolved",
      });
      setCloseGuardState((current) =>
        current?.itemId === targetItemId ? null : current,
      );
    } catch (cause) {
      if (activeItemIdRef.current !== targetItemId) {
        return;
      }
      if (isWorkItemCloseGuardError(cause)) {
        setCloseGuardState((current) =>
          current?.itemId === targetItemId
            ? { ...current, error: cause }
            : current,
        );
      } else {
        setCloseGuardState((current) =>
          current?.itemId === targetItemId ? null : current,
        );
        setErrorState({
          itemId: targetItemId,
          message: updateFailureMessage(cause, t),
        });
      }
    } finally {
      inFlightItemIdsRef.current.delete(targetItemId);
      setPendingState((current) =>
        current?.itemId === targetItemId ? null : current,
      );
    }
  }

  const nextAction = lifecycle.recommendedNext;
  const nextActionLabel = nextAction
    ? stageLabel(nextAction.id, undefined, t)
    : null;

  return (
    <section
      aria-label={t(cm.lifecycleRegionAria)}
      className="space-y-2 rounded-xl border border-border bg-card/70 px-3 py-2.5"
      data-testid="work-item-lifecycle-strip"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-[11px] font-medium text-app-muted">
          {t(cm.lifecycleHeading)}
        </span>
        {isBusy ? (
          <span className="text-[11px] text-app-muted" role="status">
            {t(cm.lifecycleUpdating)}
          </span>
        ) : lifecycle.lockReason ? (
          <span className="inline-flex items-center gap-1 text-[11px] text-app-muted">
            <Icon className="shrink-0" icon={SquareLock02Icon} size={12} />
            <span>
              {lifecycle.lockReason === "archived"
                ? t(cm.lifecycleLockedArchived)
                : t(cm.lifecycleLockedByAgent)}
            </span>
          </span>
        ) : isSimple &&
          nextAction &&
          nextAction.transition &&
          nextActionLabel ? (
          <button
            className="inline-flex items-center gap-1 rounded-md border border-border bg-background px-2 py-0.5 text-[11px] font-medium text-foreground transition-colors hover:border-border-hover hover:bg-app-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50 motion-reduce:transition-none"
            data-testid="work-item-lifecycle-next-action"
            data-voice-risk="never"
            disabled={isBusy}
            onClick={() =>
              void runTransition(nextAction.id, nextAction.transition!)
            }
            type="button"
          >
            <span>{t(cm.lifecycleNextAction, { stage: nextActionLabel })}</span>
            <Icon className="shrink-0" icon={ArrowRight01Icon} size={11} />
          </button>
        ) : null}
      </div>

      <ol className="grid grid-cols-2 gap-1.5 min-[340px]:grid-cols-4">
        {lifecycle.stages.map((stage, index) => {
          const label = stageLabel(
            stage.id,
            stage.id === "done" ? lifecycle.closedResolution : undefined,
            t,
          );
          const clickable = !isSimple && stage.transition !== null && !isBusy;
          const barClass = stageSegmentBarClass(
            stage,
            lifecycle.isClosedNonCompleted,
          );

          const inner = (
            <>
              <span
                aria-hidden="true"
                className={cn(
                  "block h-0.5 w-full rounded-full transition-colors motion-reduce:transition-none",
                  barClass,
                )}
              />
              <span className="flex min-w-0 items-center gap-1 pt-1">
                {stage.completed ? (
                  <Icon
                    className="shrink-0 text-(--app-status-success-text)"
                    icon={Tick02Icon}
                    size={11}
                  />
                ) : (
                  <span
                    aria-hidden="true"
                    className={cn(
                      "size-1.5 shrink-0 rounded-full",
                      stage.current ? barClass : "bg-muted-foreground/35",
                    )}
                  />
                )}
                <span className="truncate text-[11px] leading-4 tabular-nums">
                  {`${index + 1}. ${label}`}
                </span>
              </span>
            </>
          );

          return (
            <li className="min-w-0" key={stage.id}>
              {stage.current || isSimple || stage.transition === null ? (
                <span
                  aria-current={stage.current ? "step" : undefined}
                  className={cn(
                    "flex w-full flex-col rounded-md px-1.5 py-1",
                    stage.current
                      ? "bg-(--app-selected) font-medium text-foreground"
                      : "text-app-muted",
                  )}
                  data-stage={stage.id}
                  data-testid={`work-item-lifecycle-stage-${stage.id}`}
                >
                  {inner}
                </span>
              ) : (
                <button
                  aria-label={t(cm.lifecycleMoveTo, { stage: label })}
                  className="flex w-full flex-col rounded-md px-1.5 py-1 text-left text-app-muted transition-colors hover:bg-app-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50 motion-reduce:transition-none"
                  data-stage={stage.id}
                  data-testid={`work-item-lifecycle-stage-${stage.id}`}
                  data-voice-risk="never"
                  disabled={!clickable}
                  onClick={() =>
                    void runTransition(stage.id, stage.transition!)
                  }
                  title={t(cm.lifecycleMoveTo, { stage: label })}
                  type="button"
                >
                  {inner}
                </button>
              )}
            </li>
          );
        })}
      </ol>

      {closeGuard ? (
        <AgentTaskCloseGuardBanner
          error={closeGuard.error}
          isSubmitting={isBusy}
          key={closeGuard.itemId}
          onDismiss={() => setCloseGuardState(null)}
          onForceClose={(reason) => void handleForceClose(reason)}
          onOpenItem={onOpenItem}
        />
      ) : null}

      {transitionError ? (
        <p
          className="text-xs text-(--app-status-danger-text) [overflow-wrap:anywhere]"
          role="alert"
        >
          {transitionError}
        </p>
      ) : null}
    </section>
  );
}
