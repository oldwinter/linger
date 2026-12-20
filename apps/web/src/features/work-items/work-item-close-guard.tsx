import { Cancel01Icon } from "@hugeicons/core-free-icons";
import { useQueryClient } from "@tanstack/react-query";
import {
  type DragEvent as ReactDragEvent,
  type MutableRefObject,
  useRef,
  useState,
} from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { AgentTaskCloseGuardBanner } from "@/features/rooms/task-sidebar/agent-task-sidebar/agent-task-close-guard-banner";
import { AgentTaskDeliverablesSection } from "@/features/rooms/task-sidebar/agent-task-sidebar/agent-task-deliverables-section";
import { AgentTaskHierarchySection } from "@/features/rooms/task-sidebar/agent-task-sidebar/agent-task-hierarchy-section";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubWorkItem } from "@/features/teamhub/teamhub-types";
import { WorkItemAcceptance } from "@/features/work-items/work-item-acceptance";
import { commonMessages } from "@/i18n/common.messages";
import type { Translate } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { updateFailureMessage } from "./work-item-failure";
import {
  refreshWorkItemsAfterTransition,
  transitionWorkItemRequest,
  type useWorkItemTransition,
} from "./work-item-queries";
import {
  type DashboardColumnId,
  useBoardWorkItemTransition,
} from "./work-item-transitions";
import { workItemsViewMessages as vm } from "./work-items-view.messages";
import { workItemsMessages as m } from "./work-items.messages";

export {
  AgentTaskCloseGuardBanner,
  AgentTaskDeliverablesSection,
  AgentTaskHierarchySection,
};

export interface WorkItemEditCloseGuardBlock {
  error: TeamHubError;
  expectedVersion: number;
  resolution?: NonNullable<TeamHubWorkItem["resolution"]>;
}

export function useWorkItemEditCloseGuard({
  onError,
  onSettled,
  onTransitioned,
  submittingRef,
  t,
  transition,
}: {
  onError: (message: string | null) => void;
  onSettled: () => void;
  onTransitioned: (item: TeamHubWorkItem) => void;
  submittingRef: MutableRefObject<boolean>;
  t: Translate;
  transition: ReturnType<typeof useWorkItemTransition>;
}) {
  const [block, setBlock] = useState<WorkItemEditCloseGuardBlock | null>(null);

  async function forceClose(reason: string) {
    if (!block || submittingRef.current) return;
    submittingRef.current = true;
    onError(null);
    try {
      const transitioned = await transition.mutateAsync({
        expectedVersion: block.expectedVersion,
        force: true,
        forceReason: reason,
        resolution: block.resolution,
        state: "resolved",
      });
      setBlock(null);
      onTransitioned(transitioned);
    } catch (cause) {
      if (isWorkItemCloseGuardError(cause)) {
        setBlock((current) => (current ? { ...current, error: cause } : null));
        return;
      }
      setBlock(null);
      onError(updateFailureMessage(cause, t));
    } finally {
      submittingRef.current = false;
      onSettled();
    }
  }

  return { block, forceClose, setBlock };
}

export interface WorkItemBoardCloseGuardBlock {
  error: TeamHubError;
  item: TeamHubWorkItem;
  resolution?: NonNullable<TeamHubWorkItem["resolution"]>;
}

export function isWorkItemCloseGuardError(
  cause: unknown,
): cause is TeamHubError {
  return (
    cause instanceof TeamHubError && cause.code === "WORK_ITEM_HAS_OPEN_WORK"
  );
}

export function WorkItemSupplementalSections({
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
      <WorkItemAcceptance item={item} key={item.id} />
    </>
  );
}

export function useWorkItemBoardCloseGuard({
  onDragError,
  t,
  tenantId,
}: {
  onDragError: (message: string | null) => void;
  t: Translate;
  tenantId: string;
}) {
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const [block, setBlock] = useState<WorkItemBoardCloseGuardBlock | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const submittingRef = useRef(false);

  async function forceClose(reason: string) {
    if (!block || submittingRef.current) return;
    submittingRef.current = true;
    setSubmitting(true);
    onDragError(null);
    try {
      const updated = await transitionWorkItemRequest(client, block.item.id, {
        expectedVersion: block.item.version,
        force: true,
        forceReason: reason,
        resolution: block.resolution,
        state: "resolved",
      });
      refreshWorkItemsAfterTransition(queryClient, tenantId, [updated]);
      setBlock(null);
    } catch (cause) {
      if (isWorkItemCloseGuardError(cause)) {
        setBlock((current) => (current ? { ...current, error: cause } : null));
        return;
      }
      setBlock(null);
      onDragError(updateFailureMessage(cause, t) || t(vm.dragTransitionFailed));
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  }

  return { block, forceClose, setBlock, submitting };
}

export function useWorkItemBoardDragState({
  t,
  tenantId,
}: {
  t: Translate;
  tenantId: string;
}) {
  const transitionMutation = useBoardWorkItemTransition(tenantId);
  const [dragError, setDragError] = useState<string | null>(null);
  const closeGuard = useWorkItemBoardCloseGuard({
    onDragError: setDragError,
    t,
    tenantId,
  });
  return {
    closeGuard,
    dragError,
    isBusy:
      transitionMutation.isPending ||
      closeGuard.block !== null ||
      dragError !== null,
    setDragError,
    transitionMutation,
  };
}

export function WorkItemBoardStatusBanners({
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

export function WorkItemBoardQuickResolveBar({
  canDropInColumn,
  dragOverColumn,
  onDropColumn,
  onSetDragOverColumn,
}: {
  canDropInColumn: (columnId: DashboardColumnId) => boolean;
  dragOverColumn: DashboardColumnId | null;
  onDropColumn: (
    event: ReactDragEvent<HTMLElement>,
    columnId: DashboardColumnId,
  ) => void;
  onSetDragOverColumn: (
    updater:
      | DashboardColumnId
      | null
      | ((current: DashboardColumnId | null) => DashboardColumnId | null),
  ) => void;
}) {
  const t = useT();
  return (
    <div className="grid shrink-0 grid-cols-2 gap-2 border-b border-app-border bg-muted/30 px-4 py-2 sm:px-5">
      {(["done", "closed"] as const).map((targetId) => {
        const accepts = canDropInColumn(targetId);
        const active = dragOverColumn === targetId && accepts;
        return (
          <div
            aria-label={t(targetId === "done" ? m.columnDone : m.columnClosed)}
            className={cn(
              "flex items-center justify-center rounded-lg border border-dashed px-3 py-2 text-xs font-medium transition-colors",
              active
                ? "border-app-focus bg-accent/40 text-app-ink"
                : "border-app-border text-app-muted",
            )}
            data-drop-target={active ? "true" : undefined}
            key={targetId}
            onDragLeave={(event) => {
              if (
                !event.currentTarget.contains(
                  event.relatedTarget as Node | null,
                )
              ) {
                onSetDragOverColumn((current) =>
                  current === targetId ? null : current,
                );
              }
            }}
            onDragOver={(event) => {
              if (!accepts) return;
              event.preventDefault();
              if (event.dataTransfer) {
                event.dataTransfer.dropEffect = "move";
              }
              onSetDragOverColumn(targetId);
            }}
            onDrop={(event) => onDropColumn(event, targetId)}
            role="region"
          >
            {t(targetId === "done" ? vm.dropToDone : vm.dropToClosed)}
          </div>
        );
      })}
    </div>
  );
}
