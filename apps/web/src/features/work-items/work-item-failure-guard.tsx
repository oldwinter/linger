import { Cancel01Icon } from "@hugeicons/core-free-icons";
import { useQueryClient } from "@tanstack/react-query";
import { useState, type RefObject } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { AgentTaskCloseGuardBanner } from "@/features/rooms/task-sidebar/agent-task-sidebar/agent-task-close-guard-banner";
import { AgentTaskDeliverablesSection } from "@/features/rooms/task-sidebar/agent-task-sidebar/agent-task-deliverables-section";
import { AgentTaskHierarchySection } from "@/features/rooms/task-sidebar/agent-task-sidebar/agent-task-hierarchy-section";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubWorkItem } from "@/features/teamhub/teamhub-types";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";

import { updateFailureMessage } from "./work-item-failure";
import {
  refreshWorkItemsAfterTransition,
  transitionWorkItemRequest,
} from "./work-item-queries";
import {
  useBoardWorkItemTransition,
  workItemTransitionForColumn,
  type DashboardColumnId,
} from "./work-item-transitions";

export type WorkItemResolution = NonNullable<TeamHubWorkItem["resolution"]>;

export interface WorkItemCloseGuardBlock {
  error: TeamHubError;
  expectedVersion?: number;
  resolution?: WorkItemResolution;
  workItemId?: string;
}

export interface WorkItemBoardCloseGuardBlock {
  error: TeamHubError;
  item: TeamHubWorkItem;
  resolution?: WorkItemResolution;
}

export function isWorkItemCloseGuardError(
  cause: unknown,
): cause is TeamHubError {
  return (
    cause instanceof TeamHubError && cause.code === "WORK_ITEM_HAS_OPEN_WORK"
  );
}

export function WorkItemCloseGuardBanner({
  error,
  isSubmitting = false,
  onDismiss,
  onForceClose,
  onOpenItem,
}: {
  error: TeamHubError;
  isSubmitting?: boolean;
  onDismiss: () => void;
  onForceClose: (reason: string) => void;
  onOpenItem?: (workItemId: string) => void;
}) {
  return (
    <AgentTaskCloseGuardBanner
      error={error}
      isSubmitting={isSubmitting}
      onDismiss={onDismiss}
      onForceClose={onForceClose}
      onOpenItem={onOpenItem}
    />
  );
}

export function WorkItemRelationsSections({
  item,
  onOpenItem,
}: {
  item: TeamHubWorkItem;
  onOpenItem?: (workItemId: string) => void;
}) {
  return (
    <>
      <AgentTaskHierarchySection item={item} onOpenItem={onOpenItem} />
      <AgentTaskDeliverablesSection deliverables={item.deliverables} />
    </>
  );
}

export function WorkItemTransitionErrorAlert({ message }: { message: string }) {
  return (
    <p
      className="mt-3 text-xs [overflow-wrap:anywhere] text-(--app-status-danger-text)"
      role="alert"
    >
      {message}
    </p>
  );
}

export function useWorkItemDrawerCloseGuard({
  onBaseline,
  onSaveError,
  onSaved,
  onSettled,
  submittingRef,
  transition,
}: {
  onBaseline: (item: TeamHubWorkItem) => void;
  onSaveError: (message: string | null) => void;
  onSaved: () => void;
  onSettled: () => void;
  submittingRef: RefObject<boolean>;
  transition: {
    isPending: boolean;
    mutateAsync: (
      input: Parameters<typeof transitionWorkItemRequest>[2],
    ) => Promise<TeamHubWorkItem>;
  };
}) {
  const t = useT();
  const [block, setBlock] = useState<{
    error: TeamHubError;
    expectedVersion: number;
    resolution?: WorkItemResolution;
  } | null>(null);

  async function forceClose(reason: string) {
    if (!block || submittingRef.current) return;
    submittingRef.current = true;
    onSaveError(null);
    try {
      const transitioned = await transition.mutateAsync({
        expectedVersion: block.expectedVersion,
        force: true,
        forceReason: reason,
        resolution: block.resolution,
        state: "resolved",
      });
      onBaseline(transitioned);
      setBlock(null);
      onSaved();
    } catch (cause) {
      if (isWorkItemCloseGuardError(cause)) {
        setBlock((current) => (current ? { ...current, error: cause } : null));
        return;
      }
      setBlock(null);
      onSaveError(updateFailureMessage(cause, t));
    } finally {
      submittingRef.current = false;
      onSettled();
    }
  }

  return {
    block,
    clearBlock: () => setBlock(null),
    forceClose,
    setBlock,
  };
}

export function useWorkItemBoardDropController({
  closedExpanded,
  fallbackError,
  onSetClosedExpanded,
  shownItems,
  tenantId,
}: {
  closedExpanded: boolean;
  fallbackError: string;
  onSetClosedExpanded: (
    updater: boolean | ((expanded: boolean) => boolean),
  ) => void;
  shownItems: TeamHubWorkItem[];
  tenantId: string;
}) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const transitionMutation = useBoardWorkItemTransition(tenantId);
  const [dragError, setDragError] = useState<string | null>(null);
  const [closeGuardBlock, setCloseGuardBlock] =
    useState<WorkItemBoardCloseGuardBlock | null>(null);
  const [forceClosing, setForceClosing] = useState(false);

  function dropIntoColumn(droppedId: string, columnId: DashboardColumnId) {
    if (!droppedId) return;
    const item = shownItems.find((candidate) => candidate.id === droppedId);
    if (!item) return;
    const spec = workItemTransitionForColumn(item, columnId);
    if (!spec) return;
    setDragError(null);
    setCloseGuardBlock(null);
    if (columnId === "closed" && !closedExpanded) {
      onSetClosedExpanded(true);
    }
    transitionMutation.mutate(
      {
        expectedVersion: item.version,
        resolution: spec.resolution,
        state: spec.state,
        workItemId: item.id,
      },
      {
        onError: (cause) => {
          if (spec.state === "resolved" && isWorkItemCloseGuardError(cause)) {
            setCloseGuardBlock({
              error: cause,
              item,
              resolution: spec.resolution,
            });
            return;
          }
          setDragError(updateFailureMessage(cause, t) || fallbackError);
        },
      },
    );
  }

  async function forceCloseDrag(reason: string) {
    if (!closeGuardBlock || forceClosing) return;
    setForceClosing(true);
    setDragError(null);
    try {
      const updated = await transitionWorkItemRequest(
        client,
        closeGuardBlock.item.id,
        {
          expectedVersion: closeGuardBlock.item.version,
          force: true,
          forceReason: reason,
          resolution: closeGuardBlock.resolution,
          state: "resolved",
        },
      );
      refreshWorkItemsAfterTransition(queryClient, tenantId, [updated]);
      setCloseGuardBlock(null);
    } catch (cause) {
      if (isWorkItemCloseGuardError(cause)) {
        setCloseGuardBlock((current) =>
          current ? { ...current, error: cause } : null,
        );
        return;
      }
      setCloseGuardBlock(null);
      setDragError(updateFailureMessage(cause, t) || fallbackError);
    } finally {
      setForceClosing(false);
    }
  }

  return {
    clearCloseGuard: () => setCloseGuardBlock(null),
    clearDragError: () => setDragError(null),
    closeGuardBlock,
    dragError,
    dropIntoColumn,
    forceCloseDrag,
    forceClosing,
  };
}

export function WorkItemBoardDropFeedback({
  closeGuardBlock,
  dragError,
  forceClosing,
  onDismissCloseGuard,
  onDismissDragError,
  onForceClose,
  onOpenWorkItem,
}: {
  closeGuardBlock: WorkItemBoardCloseGuardBlock | null;
  dragError: string | null;
  forceClosing: boolean;
  onDismissCloseGuard: () => void;
  onDismissDragError: () => void;
  onForceClose: (reason: string) => void;
  onOpenWorkItem?: (workItemId: string) => void;
}) {
  const t = useT();
  return (
    <>
      {closeGuardBlock ? (
        <div className="shrink-0 border-b border-border bg-card px-4 py-2.5 sm:px-5">
          <p className="mb-1.5 text-xs font-medium text-foreground">
            #{closeGuardBlock.item.number} {closeGuardBlock.item.title}
          </p>
          <AgentTaskCloseGuardBanner
            error={closeGuardBlock.error}
            isSubmitting={forceClosing}
            onDismiss={onDismissCloseGuard}
            onForceClose={onForceClose}
            onOpenItem={onOpenWorkItem}
          />
        </div>
      ) : null}
      {dragError ? (
        <div
          className="flex shrink-0 items-center justify-between gap-3 border-b border-(--app-status-danger-border) bg-(--app-status-danger-surface) px-4 py-2 text-xs text-(--app-status-danger-text) sm:px-5"
          role="alert"
        >
          <span>{dragError}</span>
          <Button
            aria-label={t(commonMessages.close)}
            data-voice-close
            onClick={onDismissDragError}
            size="compactIcon"
            tone="ghost"
          >
            <Icon icon={Cancel01Icon} size={14} />
          </Button>
        </div>
      ) : null}
    </>
  );
}
