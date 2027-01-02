import {
  ArrowDown01Icon,
  Delete02Icon,
  DragDropVerticalIcon,
  Folder01Icon,
  PencilEdit02Icon,
  PinIcon,
  PinOffIcon,
} from "@hugeicons/core-free-icons";
import type { DragEvent, MouseEvent, ReactNode } from "react";

import { ActionMenu, type ActionMenuItem } from "@/components/ui/action-menu";
import { Icon } from "@/components/ui/icon";
import type { TeamHubRoomListItem } from "@/features/teamhub/teamhub-types";
import type { Translation } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { roomListMessages as m } from "../room-list.messages";
import type { ContextMenuPoint } from "../room-nav-actions";
import type { CustomFolderNeedsYouSummary } from "../sidebar-stream-lingerx/folder-needs-you";
import { FolderNeedsYouBadge } from "../sidebar-stream-lingerx/folder-needs-you-badge";
import { globalPinnedAndNotifTestMessages as gm } from "./global-pinned-and-notif-test.messages";
import {
  isCustomSectionPinned,
  isPinnedCustomSectionKey,
  type GlobalPinnedEntry,
} from "./global-pinned-lingerx";
import {
  toggleSidebarSectionCollapsed,
  type SidebarSection,
} from "./sidebar-organization";
import type {
  RoomSidebarCustomSection,
  RoomSidebarOrganization,
} from "./sidebar-organization-storage";
import { SidebarSectionHeader } from "./sidebar-section-header";
import type { SidebarDragDropController } from "./use-sidebar-drag-drop";

const ROOM_DRAG_MIME = "application/x-linger-room-id";

function readDragPayload(event: DragEvent<HTMLElement>): string | null {
  const transfer = event.dataTransfer;
  if (!transfer || typeof transfer.getData !== "function") return null;
  const value =
    transfer.getData(ROOM_DRAG_MIME) || transfer.getData("text/plain");
  return value ? value.trim() : null;
}

/** Subtle type pill distinguishing Group Rooms and Agents inside the top Pinned section. */
export function PinnedTypeCue({ kind }: { readonly kind: "agent" | "group" }) {
  const t = useT();
  return (
    <span
      className="shrink-0 rounded bg-muted/70 px-1 py-px text-[10px] leading-3.5 font-normal text-app-muted"
      data-testid={`pinned-type-cue-${kind}`}
    >
      {t(kind === "agent" ? gm.pinnedTypeAgent : gm.pinnedTypeGroup)}
    </span>
  );
}

function buildCustomSectionMenuItems({
  onDelete,
  onRename,
  onTogglePin,
  pinned,
  t,
}: {
  readonly onDelete: () => void;
  readonly onRename: () => void;
  readonly onTogglePin?: () => void;
  readonly pinned: boolean;
  readonly t: Translation["t"];
}): ActionMenuItem[] {
  const items: ActionMenuItem[] = [];
  if (onTogglePin) {
    items.push({
      icon: <Icon icon={pinned ? PinOffIcon : PinIcon} size={14} />,
      label: t(pinned ? gm.unpinSectionFromTop : gm.pinSectionToTop),
      onSelect: onTogglePin,
      testId: pinned
        ? "custom-section-action-unpin"
        : "custom-section-action-pin",
    });
  }
  items.push(
    {
      icon: <Icon icon={PencilEdit02Icon} size={14} />,
      label: t(m.renameSection),
      onSelect: onRename,
      testId: "custom-section-action-rename",
    },
    {
      danger: true,
      icon: <Icon icon={Delete02Icon} size={14} />,
      label: t(m.deleteSection),
      onSelect: onDelete,
      separatorBefore: true,
      testId: "custom-section-action-delete",
      voiceRisk: "never",
    },
  );
  return items;
}

/**
 * Right-click context menu for custom sidebar sections (both unpinned and
 * pinned in the unified top Pinned section).
 */
export function CustomSectionContextMenu({
  anchorPoint,
  name,
  onDelete,
  onOpenChange,
  onRename,
  onTogglePin,
  open,
  pinned,
}: {
  readonly anchorPoint: ContextMenuPoint | null;
  readonly name: string;
  readonly onDelete: () => void;
  readonly onOpenChange: (open: boolean) => void;
  readonly onRename: () => void;
  readonly onTogglePin: () => void;
  readonly open: boolean;
  readonly pinned: boolean;
}) {
  const t = useT();
  const items = buildCustomSectionMenuItems({
    onDelete,
    onRename,
    onTogglePin,
    pinned,
    t,
  });
  return (
    <ActionMenu
      anchorPoint={anchorPoint}
      hideTrigger
      items={items}
      label={t(m.sectionActions, { name })}
      menuTestId="custom-section-context-menu"
      onOpenChange={onOpenChange}
      open={open}
      placement="right-start"
    />
  );
}

/** Resolves the open custom-section context menu target and renders `CustomSectionContextMenu`. */
export function CustomSectionContextMenuHost({
  onClose,
  onDelete,
  onRename,
  onTogglePin,
  openMenu,
  organization,
}: {
  readonly onClose: () => void;
  readonly onDelete: (section: RoomSidebarCustomSection) => void;
  readonly onRename: (section: RoomSidebarCustomSection) => void;
  readonly onTogglePin: (sectionId: string) => void;
  readonly openMenu: {
    readonly anchorPoint: ContextMenuPoint | null;
    readonly sectionId: string;
  } | null;
  readonly organization: RoomSidebarOrganization;
}) {
  if (!openMenu) return null;
  const target = organization.customSections.find(
    (item) => item.id === openMenu.sectionId,
  );
  if (!target) return null;
  return (
    <CustomSectionContextMenu
      anchorPoint={openMenu.anchorPoint}
      name={target.name}
      onDelete={() => onDelete(target)}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onClose();
      }}
      onRename={() => onRename(target)}
      onTogglePin={() => onTogglePin(target.id)}
      open
      pinned={isCustomSectionPinned(organization, target.id)}
    />
  );
}

/**
 * A pinned Custom Section rendered as a compact, expandable, draggable row
 * inside the unified top Pinned section.
 */
export function PinnedCustomSectionRow({
  dragging = false,
  dropActiveAsFolder = false,
  dropIndicator = null,
  entry,
  needsYouBadge,
  onContextMenu,
  onDelete,
  onDragEnd,
  onDragLeave,
  onDragOver,
  onDragStart,
  onDrop,
  onEmptyDropZoneDragLeave,
  onEmptyDropZoneDragOver,
  onEmptyDropZoneDrop,
  onRename,
  onToggleCollapse,
  onTogglePin,
  renderMemberRoom,
}: {
  readonly dragging?: boolean;
  readonly dropActiveAsFolder?: boolean;
  readonly dropIndicator?: "before" | "after" | null;
  readonly entry: Extract<GlobalPinnedEntry, { kind: "custom_section" }>;
  readonly needsYouBadge?: ReactNode;
  readonly onContextMenu: (event: MouseEvent<HTMLDivElement>) => void;
  readonly onDelete: () => void;
  readonly onDragEnd: () => void;
  readonly onDragLeave: (event: DragEvent<HTMLDivElement>) => void;
  readonly onDragOver: (event: DragEvent<HTMLDivElement>) => void;
  readonly onDragStart: (event: DragEvent<HTMLDivElement>) => void;
  readonly onDrop: (event: DragEvent<HTMLDivElement>) => void;
  readonly onEmptyDropZoneDragLeave: (event: DragEvent<HTMLDivElement>) => void;
  readonly onEmptyDropZoneDragOver: (event: DragEvent<HTMLDivElement>) => void;
  readonly onEmptyDropZoneDrop: (event: DragEvent<HTMLDivElement>) => void;
  readonly onRename: () => void;
  readonly onToggleCollapse: () => void;
  readonly onTogglePin: () => void;
  readonly renderMemberRoom: (
    room: TeamHubRoomListItem,
    roomIndex: number,
    customSection: SidebarSection,
  ) => ReactNode;
}) {
  const t = useT();
  const { customSection, section } = entry;
  const menuItems = buildCustomSectionMenuItems({
    onDelete,
    onRename,
    onTogglePin,
    pinned: true,
    t,
  });

  return (
    <div
      className={cn("relative space-y-0.5", dragging ? "opacity-45" : "")}
      data-pinned-entry-key={entry.key}
      data-pinned-entry-kind="custom_section"
      data-testid={`pinned-custom-section-${customSection.id}`}
    >
      <div
        className={cn(
          "group group/section relative flex min-h-8 items-center gap-1 rounded-lg pl-4 pr-1.5 transition-colors",
          dropActiveAsFolder
            ? "bg-app-hover/90 ring-2 ring-ring"
            : "hover:bg-muted/70",
        )}
        data-section-header={section.id}
        draggable
        onContextMenu={onContextMenu}
        onDragEnd={onDragEnd}
        onDragLeave={onDragLeave}
        onDragOver={onDragOver}
        onDragStart={onDragStart}
        onDrop={onDrop}
      >
        <span
          aria-hidden="true"
          className="pointer-events-none absolute top-1/2 left-0.5 z-10 -translate-y-1/2 text-app-subtle opacity-40 transition-opacity duration-150 group-hover:opacity-80 group-focus-within:opacity-80"
          data-drag-grip=""
        >
          <Icon icon={DragDropVerticalIcon} size={11} />
        </span>

        <button
          aria-expanded={!section.collapsed}
          aria-label={t(
            section.collapsed
              ? gm.pinnedSectionExpand
              : gm.pinnedSectionCollapse,
            { name: customSection.name },
          )}
          className="flex min-h-7 min-w-0 flex-1 items-center gap-1.5 text-left text-xs leading-4 font-medium text-foreground transition-colors hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          data-testid={`pinned-custom-section-toggle-${customSection.id}`}
          onClick={onToggleCollapse}
          type="button"
        >
          <Icon
            className={cn(
              "size-3 shrink-0 text-app-muted transition-transform duration-150",
              section.collapsed ? "-rotate-90" : "",
            )}
            icon={ArrowDown01Icon}
            size={12}
          />
          <Icon
            className="size-3.5 shrink-0 text-app-muted"
            icon={Folder01Icon}
            size={14}
          />
          <span className="min-w-0 truncate">{customSection.name}</span>
          <span
            aria-hidden="true"
            className="shrink-0 text-2xs leading-none font-normal text-app-muted tabular-nums"
            data-testid={`custom-folder-member-count-${customSection.id}`}
          >
            {section.rooms.length}
          </span>
          <span
            className="shrink-0 rounded bg-muted/70 px-1 py-px text-[10px] leading-3.5 font-normal text-app-muted"
            data-testid="pinned-type-cue-custom_section"
          >
            {t(gm.pinnedTypeSection)}
          </span>
        </button>

        {needsYouBadge ? (
          <div
            className="flex shrink-0 items-center"
            data-testid={`custom-folder-needs-you-slot-${customSection.id}`}
          >
            {needsYouBadge}
          </div>
        ) : null}

        <div
          className="flex size-5 shrink-0 items-center justify-center transition-opacity duration-150 md:opacity-0 md:group-hover/section:opacity-100 md:group-focus-within/section:opacity-100 md:has-[[aria-expanded='true']]:opacity-100"
          data-testid={`custom-folder-menu-slot-${customSection.id}`}
        >
          <ActionMenu
            buttonClassName="flex size-5 items-center justify-center rounded-md text-app-muted transition-colors hover:bg-foreground/5 hover:text-foreground aria-expanded:bg-foreground/5 aria-expanded:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            items={menuItems}
            label={t(m.sectionActions, { name: customSection.name })}
            placement="right-start"
            triggerTestId={`pinned-custom-section-menu-trigger-${customSection.id}`}
          />
        </div>

        {dropIndicator ? (
          <div
            aria-hidden="true"
            className={cn(
              "pointer-events-none absolute inset-x-2 z-20 flex items-center",
              dropIndicator === "before" ? "-top-0.5" : "-bottom-0.5",
            )}
            data-drop-indicator={dropIndicator}
          >
            <span className="size-1.5 shrink-0 rounded-full bg-ring" />
            <span className="h-0.5 flex-1 rounded-full bg-ring" />
          </div>
        ) : null}
      </div>

      {section.collapsed ? null : (
        <div
          className="ml-2.5 space-y-0.5 border-l border-border/50 pl-2.5"
          data-testid={`pinned-custom-section-body-${customSection.id}`}
        >
          {section.rooms.length === 0 ? (
            <div
              className={cn(
                "rounded-lg border border-dashed px-2.5 py-2 text-2xs text-app-muted transition-colors",
                dropActiveAsFolder
                  ? "border-ring bg-app-hover/80 text-app-ink"
                  : "border-border/70",
              )}
              data-testid={`custom-section-empty-${customSection.id}`}
              onDragLeave={onEmptyDropZoneDragLeave}
              onDragOver={onEmptyDropZoneDragOver}
              onDrop={onEmptyDropZoneDrop}
            >
              {t(m.sectionEmptyDropHint)}
            </div>
          ) : (
            section.rooms.map((room, idx) =>
              renderMemberRoom(room, idx, section),
            )
          )}
        </div>
      )}
    </div>
  );
}

/**
 * Unified top Pinned section rendering pinned Group Rooms, pinned Direct Agent
 * Rooms, and pinned Custom Sections in `organization.pinnedOrder` order.
 * Returns `null` (`0px`) when there are zero pinned entries.
 */
export function GlobalPinnedSection({
  dragDrop,
  entries,
  folderNeedsYouBySectionId,
  onCustomSectionContextMenu,
  onFolderNeedsYouJump,
  onOpenSectionDialog,
  onToggleCustomSectionPin,
  pinnedRoomIds,
  pinnedSection,
  renderRoom,
  updateOrganization,
}: {
  readonly dragDrop: SidebarDragDropController;
  readonly entries: readonly GlobalPinnedEntry[];
  readonly folderNeedsYouBySectionId: ReadonlyMap<
    string,
    CustomFolderNeedsYouSummary
  >;
  readonly onCustomSectionContextMenu: (
    event: MouseEvent<HTMLDivElement>,
    sectionId: string,
  ) => void;
  readonly onFolderNeedsYouJump: (summary: CustomFolderNeedsYouSummary) => void;
  readonly onOpenSectionDialog: (
    mode: "delete" | "rename",
    section: RoomSidebarCustomSection,
  ) => void;
  readonly onToggleCustomSectionPin: (sectionId: string) => void;
  readonly pinnedRoomIds: ReadonlySet<string>;
  readonly pinnedSection: SidebarSection;
  readonly renderRoom: (params: {
    inComputerGroup: boolean;
    room: TeamHubRoomListItem;
    roomIndex: number;
    section: SidebarSection;
  }) => ReactNode;
  readonly updateOrganization: (
    updater: (current: RoomSidebarOrganization) => RoomSidebarOrganization,
  ) => void;
}) {
  const t = useT();
  if (entries.length === 0) return null;

  const { draggingRoomId, dropTarget } = dragDrop;
  const headerDropActive =
    dropTarget?.kind === "section" && dropTarget.sectionId === pinnedSection.id;

  const isPinnedDragSource = (event: DragEvent<HTMLElement>): boolean => {
    const sourceKey = draggingRoomId ?? readDragPayload(event);
    if (!sourceKey) return false;
    return isPinnedCustomSectionKey(sourceKey) || pinnedRoomIds.has(sourceKey);
  };

  return (
    <div
      className="space-y-0.5 pt-1 first:pt-0"
      data-sidebar-section={pinnedSection.id}
      data-testid="sidebar-global-pinned-section"
    >
      <SidebarSectionHeader
        dropActive={headerDropActive}
        onDragLeave={(event) =>
          dragDrop.handleSectionDragLeave(event, pinnedSection.id)
        }
        onDragOver={(event) =>
          dragDrop.handleSectionDragOver(event, pinnedSection)
        }
        onDrop={(event) => dragDrop.handleSectionDrop(event, pinnedSection)}
        onToggleCollapse={() =>
          updateOrganization((current) =>
            toggleSidebarSectionCollapsed(current, pinnedSection.id),
          )
        }
        section={pinnedSection}
        title={t(m.sectionPinned)}
      />

      {pinnedSection.collapsed ? null : (
        <div className="space-y-1">
          {entries.map((entry, entryIndex) => {
            if (entry.kind === "room") {
              return (
                <div
                  data-pinned-entry-key={entry.key}
                  data-pinned-entry-kind={
                    entry.room.kind === "direct" ? "agent" : "group"
                  }
                  key={entry.key}
                >
                  {renderRoom({
                    inComputerGroup: false,
                    room: entry.room,
                    roomIndex: entryIndex,
                    section: pinnedSection,
                  })}
                </div>
              );
            }

            const folderDropActive =
              dropTarget?.kind === "section" &&
              dropTarget.sectionId === entry.section.id;
            const rowDropIndicator =
              dropTarget?.kind === "row" &&
              dropTarget.sectionId === pinnedSection.id &&
              dropTarget.roomId === entry.key
                ? dropTarget.position
                : null;
            const folderSummary = folderNeedsYouBySectionId.get(
              entry.section.id,
            );

            return (
              <PinnedCustomSectionRow
                dragging={draggingRoomId === entry.key}
                dropActiveAsFolder={folderDropActive}
                dropIndicator={rowDropIndicator}
                entry={entry}
                key={entry.key}
                needsYouBadge={
                  folderSummary ? (
                    <FolderNeedsYouBadge
                      onJumpToNext={() => onFolderNeedsYouJump(folderSummary)}
                      summary={folderSummary}
                    />
                  ) : undefined
                }
                onContextMenu={(event) =>
                  onCustomSectionContextMenu(event, entry.customSection.id)
                }
                onDelete={() =>
                  onOpenSectionDialog("delete", entry.customSection)
                }
                onDragEnd={dragDrop.handleDragEnd}
                onDragLeave={(event) =>
                  dragDrop.handleSectionDragLeave(event, entry.section.id)
                }
                onDragOver={(event) => {
                  if (isPinnedDragSource(event)) {
                    dragDrop.handleRowDragOver(event, pinnedSection, entry.key);
                  } else {
                    dragDrop.handleSectionDragOver(event, entry.section);
                  }
                }}
                onDragStart={(event) =>
                  dragDrop.handleRowDragStart(event, entry.key)
                }
                onDrop={(event) => {
                  if (isPinnedDragSource(event)) {
                    dragDrop.handleRowDrop(event, pinnedSection, entry.key);
                  } else {
                    dragDrop.handleSectionDrop(event, entry.section);
                  }
                }}
                onEmptyDropZoneDragLeave={(event) =>
                  dragDrop.handleSectionDragLeave(event, entry.section.id)
                }
                onEmptyDropZoneDragOver={(event) =>
                  dragDrop.handleSectionDragOver(event, entry.section)
                }
                onEmptyDropZoneDrop={(event) =>
                  dragDrop.handleSectionDrop(event, entry.section)
                }
                onRename={() =>
                  onOpenSectionDialog("rename", entry.customSection)
                }
                onToggleCollapse={() =>
                  updateOrganization((current) =>
                    toggleSidebarSectionCollapsed(current, entry.section.id),
                  )
                }
                onTogglePin={() =>
                  onToggleCustomSectionPin(entry.customSection.id)
                }
                renderMemberRoom={(room, idx, customSection) =>
                  renderRoom({
                    inComputerGroup: false,
                    room,
                    roomIndex: idx,
                    section: customSection,
                  })
                }
              />
            );
          })}
        </div>
      )}
    </div>
  );
}
