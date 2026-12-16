import { useQuery } from "@tanstack/react-query";
import {
  lazy,
  Suspense,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";

import { StatusPill } from "@/components/ui/status-pill";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubWorkItem } from "@/features/teamhub/teamhub-types";
import {
  normalizeWorkItem,
  tenantWorkItemTargetQueryOptions,
} from "@/features/work-items/work-item-queries";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";
import { isImeComposition } from "@/lib/ime";

import { tenantRoomsQueryOptions } from "../room-queries";
import { directRoomWorkItemsMessages } from "./direct-room-work-items.messages";
import {
  roomWorkItemStatusKind,
  roomWorkItemStatusLabel,
  type RoomWorkItemStatusKind,
} from "./use-room-work-items";

// Keep heavy inspection surfaces lazy-loaded so Direct Room chat and Agent Info
// never pull modal dialogs or Work Item board modules into the initial entry graph.
const TaskConversationDialog = lazy(() =>
  import("../task-sidebar/adapters/task-conversation-dialog").then(
    (module) => ({
      default: module.TaskConversationDialog,
    }),
  ),
);

const WorkItemDetailDrawer = lazy(() =>
  import("@/features/work-items/work-item-detail-drawer").then((module) => ({
    default: module.WorkItemDetailDrawer,
  })),
);

/** Tailwind dot classes for each Work Item live or lifecycle status. */
export function workItemStatusDotClassName(
  status: RoomWorkItemStatusKind,
): string {
  switch (status) {
    case "running":
      return "bg-app-link animate-pulse motion-reduce:animate-none";
    case "waiting_for_approval":
      return "bg-app-warning animate-pulse motion-reduce:animate-none";
    case "in_progress":
      return "bg-app-link";
    case "waiting":
      return "bg-app-warning";
    case "completed":
      return "bg-app-success";
    case "failed":
      return "bg-app-danger";
    case "canceled":
    case "open":
      return "bg-muted-foreground/60";
  }
}

type WorkItemStatusTone = "danger" | "info" | "neutral" | "success" | "warning";

const FOCUSABLE_SELECTOR = [
  'button:not([disabled]):not([tabindex="-1"])',
  '[href]:not([tabindex="-1"])',
  'input:not([disabled]):not([type="hidden"]):not([tabindex="-1"])',
  'select:not([disabled]):not([tabindex="-1"])',
  'textarea:not([disabled]):not([tabindex="-1"])',
  '[tabindex]:not([tabindex="-1"])',
].join(", ");

function isFocusableElement(
  element: HTMLElement | null,
): element is HTMLElement {
  return Boolean(
    element &&
    element.isConnected &&
    !element.hidden &&
    !element.closest("[inert]") &&
    !element.hasAttribute("disabled") &&
    element.getAttribute("aria-disabled") !== "true",
  );
}

function getFocusableElements(root: HTMLElement): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)].filter(
    (element) => isFocusableElement(element),
  );
}

/** Semantic Town badge tone for each Work Item live or lifecycle status. */
export function workItemStatusTone(
  status: RoomWorkItemStatusKind,
): WorkItemStatusTone {
  switch (status) {
    case "running":
    case "in_progress":
      return "info";
    case "waiting_for_approval":
    case "waiting":
      return "warning";
    case "completed":
      return "success";
    case "failed":
      return "danger";
    case "canceled":
    case "open":
      return "neutral";
  }
}

/** Town neutral badge classes for each Work Item live or lifecycle status. */
export function workItemStatusBadgeClassName(
  status: RoomWorkItemStatusKind,
): string {
  return `town-badge town-badge-${workItemStatusTone(status)}`;
}

/**
 * Opens the appropriate lazy-loaded inspection surface for a Direct Room Work
 * Item: TaskConversationDialog for managed Tasks (showing live progress, tool
 * runs, approval cards, and cancellation against the origin Room) and
 * WorkItemDetailDrawer for Issues or unmanaged Work Items.
 */
export function DirectRoomWorkItemInspector({
  currentActorId,
  item,
  onClose,
  roomId,
  tenantId,
}: {
  currentActorId?: string;
  item: TeamHubWorkItem | null;
  onClose: () => void;
  roomId: string;
  tenantId: string;
}) {
  if (!item) return null;

  if (item.kind === "task" && item.task_execution) {
    return (
      <Suspense fallback={null}>
        <TaskConversationDialog
          onClose={onClose}
          originRoomId={item.origin_room_id ?? roomId}
          taskId={item.id}
          tenantId={tenantId}
          title={item.title}
        />
      </Suspense>
    );
  }

  return (
    <DirectRoomWorkItemDrawerBridge
      currentActorId={currentActorId}
      item={item}
      onClose={onClose}
      tenantId={tenantId}
    />
  );
}

function DirectRoomWorkItemDrawerBridge({
  currentActorId,
  item: snapshot,
  onClose,
  tenantId,
}: {
  currentActorId?: string;
  item: TeamHubWorkItem;
  onClose: () => void;
  tenantId: string;
}) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const itemQuery = useQuery({
    ...tenantWorkItemTargetQueryOptions(client, tenantId, snapshot.id),
    initialData: () => normalizeWorkItem(snapshot),
    initialDataUpdatedAt: 0,
  });
  const item = itemQuery.data ?? snapshot;
  const roomsQuery = useQuery(tenantRoomsQueryOptions(client, tenantId));
  const dialogRef = useRef<HTMLDivElement>(null);
  const handleClose = useEffectEvent(() => onClose());
  // Capture opener before commit so focus returns to it on close.
  const [initialOpener] = useState<HTMLElement | null>(() =>
    typeof document !== "undefined" &&
    document.activeElement instanceof HTMLElement &&
    document.activeElement !== document.body
      ? document.activeElement
      : null,
  );

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;

    const opener =
      initialOpener && !dialog.contains(initialOpener)
        ? initialOpener
        : document.activeElement instanceof HTMLElement &&
            document.activeElement !== document.body &&
            !dialog.contains(document.activeElement)
          ? document.activeElement
          : null;

    const initialTarget = getFocusableElements(dialog)[0] ?? dialog;
    initialTarget.focus();

    // Leave existing inert regions and any later drawer-owned portals alone.
    const background = [...document.body.children].filter(
      (child) => !child.contains(dialog) && !child.hasAttribute("inert"),
    );
    for (const child of background) child.setAttribute("inert", "");

    const handleKeyDown = (event: KeyboardEvent) => {
      if (isImeComposition(event)) return;
      if (event.key === "Escape") {
        // Once WorkItemDetailDrawer mounts, its own Escape handler guards dirty edits.
        if (
          event.defaultPrevented ||
          document.querySelector("dialog[open]") ||
          dialog.querySelector("aside")
        ) {
          return;
        }
        event.preventDefault();
        handleClose();
        return;
      }
      if (event.key !== "Tab") return;
      if (document.querySelector("dialog[open]")) return;
      const focusables = getFocusableElements(dialog);
      if (focusables.length === 0) {
        event.preventDefault();
        dialog.focus();
        return;
      }
      const first = focusables[0]!;
      const last = focusables[focusables.length - 1]!;
      const active = document.activeElement;
      if (event.shiftKey) {
        if (active === first || active === dialog || !dialog.contains(active)) {
          event.preventDefault();
          last.focus();
        }
      } else if (
        active === last ||
        active === dialog ||
        !dialog.contains(active)
      ) {
        event.preventDefault();
        first.focus();
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
      for (const child of background) child.removeAttribute("inert");
      const focusWasInside =
        document.activeElement === null ||
        document.activeElement === document.body ||
        document.activeElement === document.documentElement ||
        dialog.contains(document.activeElement);
      if (focusWasInside) {
        queueMicrotask(() => {
          if (dialog.isConnected) return;
          const active = document.activeElement;
          if (
            active !== null &&
            active !== document.body &&
            active !== document.documentElement
          ) {
            return;
          }
          if (isFocusableElement(opener)) {
            opener.focus();
          }
        });
      }
    };
  }, [initialOpener]);

  const status = roomWorkItemStatusKind(item);
  const dialogLabel =
    item.title.trim() || t(directRoomWorkItemsMessages.panelTitle);
  const statusBadge = (
    <StatusPill tone={workItemStatusTone(status)}>
      {roomWorkItemStatusLabel(item, t)}
    </StatusPill>
  );

  const drawer = (
    <div
      className="work-item-inspector-backdrop fixed inset-0 z-40 flex justify-end bg-black/15"
      data-testid="direct-room-work-item-drawer-overlay"
    >
      <button
        aria-label={t(commonMessages.close)}
        className="absolute inset-0 bg-(--app-overlay) backdrop-blur-sm"
        data-voice-close
        onClick={onClose}
        tabIndex={-1}
        type="button"
      />
      <div
        aria-label={dialogLabel}
        aria-modal="true"
        className="work-item-inspector-panel relative z-10 flex h-full w-full max-w-[400px] shadow-2xl outline-none"
        ref={dialogRef}
        role="dialog"
        tabIndex={-1}
      >
        <Suspense fallback={null}>
          <WorkItemDetailDrawer
            currentActorId={currentActorId}
            item={item}
            key={item.id}
            onClose={onClose}
            originRoomLabel={item.origin_room_name ?? ""}
            rooms={roomsQuery.data?.items ?? []}
            statusBadge={statusBadge}
            tenantId={tenantId}
          />
        </Suspense>
      </div>
    </div>
  );

  return typeof document === "undefined"
    ? drawer
    : createPortal(drawer, document.body);
}
