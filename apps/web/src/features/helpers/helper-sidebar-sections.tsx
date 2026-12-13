import { ArrowDown01Icon } from "@hugeicons/core-free-icons";
import { lazy, Suspense, type ReactNode } from "react";
import { createPortal } from "react-dom";

import { Icon } from "@/components/ui/icon";
import type { TeamHubRoomListItem } from "@/features/teamhub/teamhub-types";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import {
  HELPER_PURPOSE_META,
  HelperPurposeIconTile,
} from "./helper-purpose-badge";
import { resolveHelperProfile, type SidebarPurposeGroup } from "./profile";
import { helperUiMsg } from "./ui.messages";
import type { SidebarHelpersState } from "./use-sidebar-helpers";

const LazyHelperCreateEditDialog = lazy(async () => ({
  default: (await import("./helper-create-edit-dialog")).HelperCreateEditDialog,
}));
const LazyHelperArchivedDialog = lazy(async () => ({
  default: (await import("./helper-archived-dialog")).HelperArchivedDialog,
}));
const LazyHelperArchiveDialog = lazy(async () => ({
  default: (await import("./helper-lifecycle-dialogs")).HelperArchiveDialog,
}));
const LazyHelperRestoreDialog = lazy(async () => ({
  default: (await import("./helper-lifecycle-dialogs")).HelperRestoreDialog,
}));

/** Renders active Direct Helper rooms grouped by novice purpose in the sidebar. */
export function HelperPurposeSidebarGroups({
  activeRoomId,
  collapsedGroups,
  effectiveActiveParentRoomId,
  filterAll,
  groups,
  onToggleGroup,
  renderRoom,
  roomIndexById,
}: {
  readonly activeRoomId?: string;
  readonly collapsedGroups: ReadonlySet<string>;
  readonly effectiveActiveParentRoomId?: string;
  readonly filterAll: boolean;
  readonly groups: readonly SidebarPurposeGroup[];
  readonly onToggleGroup: (groupId: string) => void;
  readonly renderRoom: (
    room: TeamHubRoomListItem,
    roomIndex: number,
    inComputerGroup: boolean,
  ) => ReactNode;
  readonly roomIndexById: ReadonlyMap<string, number>;
}) {
  const t = useT();
  return (
    <div className="space-y-1">
      {groups.map((group) => {
        const containsActive = group.rooms.some(
          (room) =>
            room.id === activeRoomId || room.id === effectiveActiveParentRoomId,
        );
        const isCollapsed =
          filterAll && !containsActive && collapsedGroups.has(group.id);
        const groupLabel =
          group.purpose !== undefined
            ? t(HELPER_PURPOSE_META[group.purpose].label)
            : t(helperUiMsg.purposeUnclassified);
        return (
          <div
            className="space-y-0.5"
            data-helper-purpose-group={group.id}
            key={group.id}
          >
            <button
              aria-expanded={!isCollapsed}
              className="flex min-h-7 w-full items-center gap-1.5 rounded-md px-2 text-left text-xs text-app-muted transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              onClick={() => onToggleGroup(group.id)}
              type="button"
            >
              <Icon
                className={cn(
                  "size-3 shrink-0 transition-transform",
                  isCollapsed ? "-rotate-90" : "",
                )}
                icon={ArrowDown01Icon}
                size={12}
              />
              {group.purpose ? (
                <HelperPurposeIconTile purpose={group.purpose} size="sm" />
              ) : null}
              <span className="min-w-0 flex-1 truncate font-medium">
                {groupLabel}
              </span>
              <span className="shrink-0 text-2xs tabular-nums text-app-subtle">
                {group.rooms.length}
              </span>
            </button>
            {isCollapsed ? null : (
              <div className="space-y-1">
                {group.rooms.map((room) =>
                  renderRoom(room, roomIndexById.get(room.id) ?? 0, false),
                )}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

/** Portal host for sidebar helper create/edit/reuse, archived directory, archive, and restore dialogs. */
export function SidebarHelperDialogsHost({
  accountId,
  actorId,
  archivedChats,
  canArchiveOrRestoreRoom,
  onOpenAdvancedTemplates,
  state,
  tenantId,
}: {
  readonly accountId?: string;
  readonly actorId?: string;
  readonly archivedChats: readonly TeamHubRoomListItem[];
  readonly canArchiveOrRestoreRoom: (room: TeamHubRoomListItem) => boolean;
  readonly onOpenAdvancedTemplates: () => void;
  readonly state: SidebarHelpersState;
  readonly tenantId: string;
}) {
  const {
    archiveHelperMutation,
    archiveHelperTarget,
    archivePreviewQuery,
    archivedHelpersOpen,
    editEnabledRoutines,
    helperByActorId,
    helperDialogIntent,
    helperDirectory,
    restoreHelperMutation,
    restoreHelperTarget,
    setArchiveHelperTarget,
    setArchivedHelpersOpen,
    setHelperDialogIntent,
    setRestoreHelperTarget,
  } = state;

  return (
    <>
      {helperDialogIntent
        ? createPortal(
            <Suspense fallback={null}>
              <LazyHelperCreateEditDialog
                accountId={accountId}
                editTarget={
                  helperDialogIntent.mode === "edit"
                    ? (() => {
                        const profile = resolveHelperProfile({
                          agent: helperDialogIntent.agent,
                          currentActorId: actorId,
                        });
                        return {
                          actorId: helperDialogIntent.agent.actor.id,
                          configurationRevision:
                            helperDialogIntent.agent.configuration_revision,
                          description:
                            helperDialogIntent.agent.description ?? "",
                          enabledRoutines: editEnabledRoutines,
                          expectation: profile.expectation,
                          instructions:
                            helperDialogIntent.agent.instructions ?? "",
                          isWorking: helperDialogIntent.isWorking,
                          name: helperDialogIntent.agent.actor.display_name,
                          purpose: profile.purpose,
                        };
                      })()
                    : undefined
                }
                existingHelpers={helperDirectory}
                mode={helperDialogIntent.mode}
                onClose={() => setHelperDialogIntent(null)}
                onOpenAdvancedTemplates={onOpenAdvancedTemplates}
                reuseSource={
                  helperDialogIntent.mode === "reuse"
                    ? {
                        actorId: helperDialogIntent.actorId,
                        experienceCandidates: [],
                        name: helperDialogIntent.name,
                      }
                    : undefined
                }
                tenantId={tenantId}
              />
            </Suspense>,
            document.body,
          )
        : null}
      {archivedHelpersOpen
        ? createPortal(
            <Suspense fallback={null}>
              <LazyHelperArchivedDialog
                items={archivedChats
                  .filter((room) => room.kind === "direct")
                  .map((room) => {
                    const helper = room.direct_peer?.id
                      ? helperByActorId.get(room.direct_peer.id)
                      : undefined;
                    return {
                      actorId: room.direct_peer?.id,
                      archivedAt: room.archived_at,
                      canRestore: canArchiveOrRestoreRoom(room),
                      description: helper?.description ?? room.description,
                      expectation: helper?.expectation,
                      name: room.direct_peer?.display_name || room.name,
                      purpose: helper?.purpose,
                      roomId: room.id,
                    };
                  })}
                onClose={() => setArchivedHelpersOpen(false)}
                onRequestRestore={(entry) => {
                  const targetRoom = archivedChats.find(
                    (candidate) => candidate.id === entry.roomId,
                  );
                  restoreHelperMutation.reset();
                  setRestoreHelperTarget({
                    actorId: entry.actorId,
                    configurationRevision: entry.configurationRevision,
                    isArchivedAgent: Boolean(
                      entry.actorId &&
                      (entry.configurationRevision !== undefined ||
                        targetRoom?.direct_peer_archived),
                    ),
                    name: entry.name,
                    room: targetRoom,
                  });
                }}
                onRequestReuse={(entry) => {
                  setHelperDialogIntent({
                    actorId: entry.actorId ?? entry.roomId,
                    mode: "reuse",
                    name: entry.name,
                  });
                }}
                tenantId={tenantId}
              />
            </Suspense>,
            document.body,
          )
        : null}
      {archiveHelperTarget
        ? createPortal(
            <Suspense fallback={null}>
              <LazyHelperArchiveDialog
                activeRunsCount={archiveHelperTarget.isWorking ? 1 : 0}
                error={
                  archiveHelperMutation.error instanceof Error
                    ? archiveHelperMutation.error.message
                    : undefined
                }
                helperName={archiveHelperTarget.agent.actor.display_name}
                isPending={archiveHelperMutation.isPending}
                onClose={() => {
                  archiveHelperMutation.reset();
                  setArchiveHelperTarget(null);
                }}
                onConfirmArchive={() => {
                  archiveHelperMutation.mutate({
                    agent: archiveHelperTarget.agent,
                    room: archiveHelperTarget.room,
                  });
                }}
                purpose={
                  helperByActorId.get(archiveHelperTarget.agent.actor.id)
                    ?.purpose
                }
                routines={[]}
                serverPreview={archivePreviewQuery.data}
                workItems={[]}
              />
            </Suspense>,
            document.body,
          )
        : null}
      {restoreHelperTarget
        ? createPortal(
            <Suspense fallback={null}>
              <LazyHelperRestoreDialog
                error={
                  restoreHelperMutation.error instanceof Error
                    ? restoreHelperMutation.error.message
                    : undefined
                }
                helperName={restoreHelperTarget.name}
                isPending={restoreHelperMutation.isPending}
                onClose={() => {
                  restoreHelperMutation.reset();
                  setRestoreHelperTarget(null);
                }}
                onConfirmRestore={() => {
                  restoreHelperMutation.mutate(restoreHelperTarget);
                }}
              />
            </Suspense>,
            document.body,
          )
        : null}
    </>
  );
}
