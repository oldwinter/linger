import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";

import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubWorkItem } from "@/features/teamhub/teamhub-types";
import { useT } from "@/i18n/use-translation";

import {
  archiveWorkItemRequest,
  refreshWorkItemsAfterArchive,
  refreshWorkItemsAfterTransition,
  transitionWorkItemRequest,
  unarchiveWorkItemRequest,
} from "./work-item-queries";
import {
  describeWorkItemArchiveOutcome,
  hasSelectedAllVisibleWorkItems,
  retainVisibleWorkItemSelection,
  selectAllVisibleWorkItems,
  toggleWorkItemSelection,
  type WorkItemArchiveOutcome,
} from "./work-item-selection";
import { isResolvableWorkItem } from "./work-item-transitions";
import { workItemsViewMessages as vm } from "./work-items-view.messages";

const EMPTY_SELECTION: ReadonlySet<string> = new Set();

type UndoPayload =
  | { items: readonly TeamHubWorkItem[]; kind: "archive" }
  | { items: readonly TeamHubWorkItem[]; kind: "resolve" };

/**
 * Multi-select and batch-cleanup actions over the Dashboard cards. Archive and
 * Mark Complete run the existing single-Item endpoints per target Item, so a
 * partial failure keeps the failed cards selected and reported instead of
 * reading as success, and every successful batch offers immediate Undo.
 */
export function useWorkItemSelection({
  initialSelectedIds,
  items,
  tenantId,
}: {
  /** Optional IDs restored when returning from a sub-page like Side by side. */
  initialSelectedIds?: readonly string[];
  /** The cards the board shows, in display order. */
  items: readonly TeamHubWorkItem[];
  tenantId: string;
}) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const [selectedIds, setSelectedIds] = useState<ReadonlySet<string>>(() =>
    initialSelectedIds?.length ? new Set(initialSelectedIds) : EMPTY_SELECTION,
  );
  const [pending, setPending] = useState(false);
  const [undoing, setUndoing] = useState(false);
  const [outcome, setOutcome] = useState<WorkItemArchiveOutcome | null>(null);
  const [undoPayload, setUndoPayload] = useState<UndoPayload | null>(null);
  const visibleIdsKey = items.map((item) => item.id).join("\n");
  const visibleIds = useMemo(
    () => (visibleIdsKey ? visibleIdsKey.split("\n") : []),
    [visibleIdsKey],
  );
  // A filter, sort, or collapsed column that hides a selected card drops it,
  // so the count always describes the cards on screen.
  useEffect(() => {
    setSelectedIds((current) =>
      retainVisibleWorkItemSelection(current, visibleIds),
    );
  }, [visibleIds]);
  // The same narrowing at render time, so the count never shows a card the
  // board already stopped showing while the effect catches up.
  const visibleSelectedIds = useMemo(
    () => retainVisibleWorkItemSelection(selectedIds, visibleIds),
    [selectedIds, visibleIds],
  );

  function toggle(workItemId: string) {
    setSelectedIds((current) => toggleWorkItemSelection(current, workItemId));
  }

  function selectAll() {
    setSelectedIds(selectAllVisibleWorkItems(visibleIds));
  }

  /** Empties the selection but keeps the last action report readable. */
  function deselectAll() {
    setSelectedIds(EMPTY_SELECTION);
  }

  function clear() {
    setSelectedIds(EMPTY_SELECTION);
    setOutcome(null);
    setUndoPayload(null);
  }

  async function archiveItems(
    targets: readonly TeamHubWorkItem[],
    updateSelection = false,
  ) {
    if (targets.length === 0 || pending || undoing) return;
    setPending(true);
    setOutcome(null);
    setUndoPayload(null);
    try {
      const results = await Promise.allSettled(
        targets.map((item) =>
          archiveWorkItemRequest(client, item.id, item.version),
        ),
      );
      const archived = results.flatMap((result) =>
        result.status === "fulfilled" ? [result.value] : [],
      );
      const failed = targets.filter(
        (_item, index) => results[index]?.status === "rejected",
      );
      refreshWorkItemsAfterArchive(queryClient, tenantId, archived);
      if (updateSelection) {
        // Only the failures stay selected, so Archive again retries just them.
        setSelectedIds(new Set(failed.map((item) => item.id)));
      }
      setOutcome(describeWorkItemArchiveOutcome(archived.length, failed));
      if (archived.length > 0) {
        setUndoPayload({ items: archived, kind: "archive" });
      }
    } finally {
      setPending(false);
    }
  }

  async function archive() {
    const targets = items.filter((item) => visibleSelectedIds.has(item.id));
    await archiveItems(targets, true);
  }

  async function resolveItems(
    targets: readonly TeamHubWorkItem[],
    updateSelection = false,
  ) {
    const resolvable = targets.filter(isResolvableWorkItem);
    if (resolvable.length === 0 || pending || undoing) return;
    setPending(true);
    setOutcome(null);
    setUndoPayload(null);
    try {
      const results = await Promise.allSettled(
        resolvable.map((item) =>
          transitionWorkItemRequest(client, item.id, {
            expectedVersion: item.version,
            resolution: "completed",
            state: "resolved",
          }),
        ),
      );
      const resolved = results.flatMap((result) =>
        result.status === "fulfilled" ? [result.value] : [],
      );
      const failed = resolvable.filter(
        (_item, index) => results[index]?.status === "rejected",
      );
      refreshWorkItemsAfterTransition(queryClient, tenantId, resolved);
      if (updateSelection) {
        setSelectedIds(new Set(failed.map((item) => item.id)));
      }
      if (failed.length === 0) {
        setOutcome({
          failed: false,
          message: t(vm.markedCompleteCount, { count: resolved.length }),
        });
      } else {
        setOutcome({
          failed: true,
          message: t(vm.markedCompletePartial, {
            done: resolved.length,
            failed: failed.map((item) => item.title).join(", "),
            total: resolved.length + failed.length,
          }),
        });
      }
      if (resolved.length > 0) {
        setUndoPayload({ items: resolved, kind: "resolve" });
      }
    } finally {
      setPending(false);
    }
  }

  async function resolveSelected() {
    const targets = items.filter((item) => visibleSelectedIds.has(item.id));
    await resolveItems(targets, true);
  }

  async function undo() {
    if (!undoPayload || pending || undoing) return;
    setUndoing(true);
    try {
      const results = await Promise.allSettled(
        undoPayload.items.map((item) =>
          undoPayload.kind === "archive"
            ? unarchiveWorkItemRequest(client, item.id, item.version)
            : transitionWorkItemRequest(client, item.id, {
                expectedVersion: item.version,
                state: item.task_execution ? "in_progress" : "open",
              }),
        ),
      );
      const restored = results.flatMap((result) =>
        result.status === "fulfilled" ? [result.value] : [],
      );
      const failedCount = undoPayload.items.length - restored.length;
      if (undoPayload.kind === "archive") {
        refreshWorkItemsAfterArchive(queryClient, tenantId, restored);
      } else {
        refreshWorkItemsAfterTransition(queryClient, tenantId, restored);
      }
      setUndoPayload(null);
      setOutcome(
        failedCount === 0
          ? {
              failed: false,
              message: t(vm.restoredItemsCount, { count: restored.length }),
            }
          : {
              failed: true,
              message: t(vm.undoFailed),
            },
      );
    } finally {
      setUndoing(false);
    }
  }

  return {
    allSelected: hasSelectedAllVisibleWorkItems(visibleSelectedIds, visibleIds),
    archive,
    archiveItems,
    canUndo: Boolean(undoPayload && undoPayload.items.length > 0),
    clear,
    count: visibleSelectedIds.size,
    deselectAll,
    isSelected: (workItemId: string) => visibleSelectedIds.has(workItemId),
    outcome,
    pending,
    resolveItems,
    resolveSelected,
    selectAll,
    toggle,
    undo,
    undoing,
  };
}
