import {
  Archive02Icon,
  BookOpen01Icon,
  Delete02Icon,
  Edit02Icon,
  PauseIcon,
  PlayIcon,
  Settings02Icon,
} from "@hugeicons/core-free-icons";
import {
  memo,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";

import { Icon } from "@/components/ui/icon";
import { StatusPill } from "@/components/ui/status-pill";
import { useT } from "@/i18n/use-translation";
import { isImeComposition } from "@/lib/ime";

import { opsCanvasMessages as m } from "./ops-canvas.messages";
import type {
  OpsCanvasGroupContextExtension,
  OpsCanvasGroupGeometry,
  OpsCanvasProjectZone,
} from "./ops-canvas-types";
import {
  clampFinite,
  OPS_CANVAS_FRAME_HEADER_HEIGHT,
  OPS_CANVAS_GROUP_MAX_SIZE,
  OPS_CANVAS_ORDINARY_GROUP_MIN_HEIGHT,
  OPS_CANVAS_ORDINARY_GROUP_MIN_WIDTH,
  OPS_CANVAS_RESIZE_HANDLE_INSET,
  OPS_CANVAS_ZONE_MIN_RESIZE_HEIGHT,
  OPS_CANVAS_ZONE_MIN_RESIZE_WIDTH,
  roundCoord,
} from "./ops-canvas-viewport";
import { normalizeZoneColor } from "./ops-canvas-zone-model";

export interface OpsCanvasGroupLayerProps {
  readonly groups: readonly OpsCanvasGroupGeometry[];
  readonly readOnly: boolean;
  readonly simple: boolean;
  readonly groupContextExtension?: OpsCanvasGroupContextExtension;
  readonly onGroupPointerDown: (
    groupId: string,
    event: ReactPointerEvent<HTMLElement>,
  ) => void;
  readonly onRenameGroup: (groupId: string, nextLabel: string) => void;
  readonly onDeleteEmptyGroup: (groupId: string) => void;
}

export interface OpsCanvasGroupResizeOverlayProps {
  readonly groups: readonly OpsCanvasGroupGeometry[];
  readonly readOnly: boolean;
  readonly activeZonesById?: ReadonlyMap<string, OpsCanvasProjectZone>;
  readonly onGroupResizePointerDown: (
    groupId: string,
    isZone: boolean,
    event: ReactPointerEvent<HTMLButtonElement>,
  ) => void;
  readonly onKeyboardResizeGroup?: (
    groupId: string,
    width: number,
    height: number,
  ) => void;
}

interface OrdinaryGroupFrameProps {
  readonly group: OpsCanvasGroupGeometry;
  readonly headerOffsetPx: number;
  readonly safeLabel: string;
  readonly memberCount: number;
  readonly isEditing: boolean;
  readonly draftLabel: string;
  readonly readOnly: boolean;
  readonly simple: boolean;
  readonly groupContextExtension?: OpsCanvasGroupContextExtension;
  readonly onDraftChange: (value: string) => void;
  readonly onStartEdit: (groupId: string, label: string) => void;
  readonly onCommitEdit: (groupId: string, fallback: string) => void;
  readonly onCancelEdit: () => void;
  readonly onGroupPointerDown: (
    groupId: string,
    event: ReactPointerEvent<HTMLElement>,
  ) => void;
  readonly onDeleteEmptyGroup: (groupId: string) => void;
}

function OpsCanvasOrdinaryGroupFrame({
  draftLabel,
  group,
  groupContextExtension,
  headerOffsetPx,
  isEditing,
  memberCount,
  onCancelEdit,
  onCommitEdit,
  onDeleteEmptyGroup,
  onDraftChange,
  onGroupPointerDown,
  onStartEdit,
  readOnly,
  safeLabel,
  simple,
}: OrdinaryGroupFrameProps) {
  const t = useT();

  return (
    <section
      aria-label={safeLabel || group.id}
      className="absolute rounded-2xl border border-dashed border-app-border-strong bg-app-surface-soft/50 transition-colors"
      data-ops-group-id={group.id}
      data-testid={`ops-canvas-group-${group.id}`}
      style={{
        height: `${group.height}px`,
        transform: `translate3d(${group.x}px, ${group.y}px, 0)`,
        width: `${group.width}px`,
      }}
    >
      <header
        aria-label={t(m.groupMoveAria, {
          label: safeLabel || group.id,
        })}
        className="flex cursor-grab items-center justify-between gap-2 rounded-t-2xl border-b border-border/70 bg-app-surface/75 px-3.5 py-2 active:cursor-grabbing"
        onPointerDown={(event) => {
          if (readOnly || isEditing) return;
          if ((event.target as HTMLElement | null)?.closest("button, input")) {
            return;
          }
          onGroupPointerDown(group.id, event);
        }}
        style={
          headerOffsetPx > 0 ? { marginTop: `${headerOffsetPx}px` } : undefined
        }
      >
        <div className="flex min-w-0 items-center gap-2">
          {isEditing ? (
            <input
              aria-label={t(m.groupRenameAria)}
              className="h-6 w-44 rounded-md border border-app-border-interactive bg-app-surface px-2 text-xs font-semibold text-app-ink placeholder:text-app-placeholder focus:outline-none focus:ring-2 focus:ring-ring"
              data-testid={`ops-canvas-group-input-${group.id}`}
              maxLength={200}
              onBlur={() => onCommitEdit(group.id, safeLabel)}
              onChange={(event) => onDraftChange(event.target.value)}
              onKeyDown={(event) => {
                if (isImeComposition(event)) return;
                if (event.key === "Enter") {
                  event.preventDefault();
                  onCommitEdit(group.id, safeLabel);
                } else if (event.key === "Escape") {
                  event.preventDefault();
                  onCancelEdit();
                }
              }}
              placeholder={t(m.groupNamePlaceholder)}
              ref={(el) => {
                if (el && document.activeElement !== el) {
                  el.focus();
                }
              }}
              type="text"
              value={draftLabel}
            />
          ) : (
            <span
              className="truncate text-xs font-semibold text-app-ink"
              onDoubleClick={() => {
                if (readOnly) return;
                onStartEdit(group.id, safeLabel);
              }}
            >
              {safeLabel}
            </span>
          )}
          <span className="shrink-0 rounded-full border border-border bg-app-surface px-2 py-0.5 text-2xs font-medium text-app-muted tabular-nums">
            {t(m.groupMemberCount, { count: memberCount })}
          </span>
          {groupContextExtension?.renderGroupContextBadge?.(group, simple)}
        </div>

        {!readOnly ? (
          <div className="flex items-center gap-1">
            {!isEditing ? (
              <button
                aria-label={t(m.groupRenameAria)}
                className="inline-flex size-6 items-center justify-center rounded-md text-app-muted hover:bg-app-hover hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                data-testid={`ops-canvas-group-rename-${group.id}`}
                data-voice-risk="confirm"
                onClick={() => onStartEdit(group.id, safeLabel)}
                type="button"
              >
                <Icon icon={Edit02Icon} size={13} />
              </button>
            ) : null}
            {memberCount === 0 ? (
              <button
                aria-label={t(m.groupDeleteEmpty)}
                className="inline-flex size-6 items-center justify-center rounded-md text-app-muted hover:bg-app-hover hover:text-destructive focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                data-testid={`ops-canvas-group-delete-${group.id}`}
                data-voice-risk="never"
                onClick={() => onDeleteEmptyGroup(group.id)}
                type="button"
              >
                <Icon icon={Delete02Icon} size={13} />
              </button>
            ) : null}
          </div>
        ) : null}
      </header>
    </section>
  );
}

interface ProjectZoneFrameProps {
  readonly group: OpsCanvasGroupGeometry;
  readonly zone: OpsCanvasProjectZone;
  readonly safeLabel: string;
  readonly memberCount: number;
  readonly isEditing: boolean;
  readonly draftLabel: string;
  readonly isHoverEnter: boolean;
  readonly isHoverLeave: boolean;
  readonly readOnly: boolean;
  readonly simple: boolean;
  readonly groupContextExtension?: OpsCanvasGroupContextExtension;
  readonly onDraftChange: (value: string) => void;
  readonly onStartEdit: (groupId: string, label: string) => void;
  readonly onCommitEdit: (groupId: string, fallback: string) => void;
  readonly onCancelEdit: () => void;
  readonly onGroupPointerDown: (
    groupId: string,
    event: ReactPointerEvent<HTMLElement>,
  ) => void;
}

function OpsCanvasProjectZoneFrame({
  draftLabel,
  group,
  groupContextExtension,
  isEditing,
  isHoverEnter,
  isHoverLeave,
  memberCount,
  onCancelEdit,
  onCommitEdit,
  onDraftChange,
  onGroupPointerDown,
  onStartEdit,
  readOnly,
  safeLabel,
  simple,
  zone,
}: ProjectZoneFrameProps) {
  const t = useT();
  const hex = normalizeZoneColor(zone.color);
  const refCount = Array.isArray(zone.sharedWikiRefs)
    ? zone.sharedWikiRefs.length
    : 0;

  const zoneSurfaceStyle = zone.paused
    ? {
        backgroundColor:
          "color-mix(in srgb, var(--app-status-warning-surface) 60%, transparent)",
        borderColor: "var(--app-status-warning-border)",
        height: `${group.height}px`,
        transform: `translate3d(${group.x}px, ${group.y}px, 0)`,
        width: `${group.width}px`,
      }
    : {
        backgroundColor: isHoverEnter
          ? `color-mix(in srgb, ${hex} 13%, transparent)`
          : `color-mix(in srgb, ${hex} 7%, transparent)`,
        borderColor: isHoverEnter
          ? `color-mix(in srgb, ${hex} 78%, transparent)`
          : `color-mix(in srgb, ${hex} 46%, transparent)`,
        height: `${group.height}px`,
        transform: `translate3d(${group.x}px, ${group.y}px, 0)`,
        width: `${group.width}px`,
      };

  const zoneHeaderStyle = zone.paused
    ? {
        backgroundColor:
          "color-mix(in srgb, var(--app-status-warning-surface) 88%, var(--app-surface))",
        borderBottomColor: "var(--app-status-warning-border)",
      }
    : {
        backgroundColor: `color-mix(in srgb, ${hex} 12%, var(--app-surface))`,
        borderBottomColor: `color-mix(in srgb, ${hex} 28%, transparent)`,
      };

  return (
    <section
      aria-label={safeLabel || zone.zoneId}
      className={
        zone.paused
          ? "absolute rounded-2xl border border-dashed transition-colors"
          : "absolute rounded-2xl border transition-colors"
      }
      data-ops-group-id={zone.zoneId}
      data-ops-zone-id={zone.zoneId}
      data-ops-zone-paused={zone.paused ? "true" : "false"}
      data-testid={`ops-canvas-zone-${zone.zoneId}`}
      style={zoneSurfaceStyle}
    >
      <header
        aria-label={t(m.groupMoveAria, {
          label: safeLabel || zone.zoneId,
        })}
        className="flex cursor-grab items-center justify-between gap-2 rounded-t-2xl border-b px-3.5 py-2 active:cursor-grabbing"
        onPointerDown={(event) => {
          if (readOnly || isEditing) return;
          if ((event.target as HTMLElement | null)?.closest("button, input")) {
            return;
          }
          onGroupPointerDown(zone.zoneId, event);
        }}
        style={zoneHeaderStyle}
      >
        <div className="flex min-w-0 items-center gap-2">
          <span
            aria-hidden="true"
            className="size-2.5 shrink-0 rounded-full"
            style={{ backgroundColor: hex }}
          />
          {isEditing ? (
            <input
              aria-label={t(m.groupRenameAria)}
              className="h-6 w-44 rounded-md border border-app-border-interactive bg-app-surface px-2 text-xs font-semibold text-app-ink placeholder:text-app-placeholder focus:outline-none focus:ring-2 focus:ring-ring"
              data-testid={`ops-canvas-zone-input-${zone.zoneId}`}
              maxLength={120}
              onBlur={() => onCommitEdit(zone.zoneId, safeLabel)}
              onChange={(event) => onDraftChange(event.target.value)}
              onKeyDown={(event) => {
                if (isImeComposition(event)) return;
                if (event.key === "Enter") {
                  event.preventDefault();
                  onCommitEdit(zone.zoneId, safeLabel);
                } else if (event.key === "Escape") {
                  event.preventDefault();
                  onCancelEdit();
                }
              }}
              placeholder={t(m.zoneTitlePlaceholder)}
              ref={(el) => {
                if (el && document.activeElement !== el) {
                  el.focus();
                }
              }}
              type="text"
              value={draftLabel}
            />
          ) : (
            <span
              className="truncate text-xs font-semibold text-app-ink"
              onDoubleClick={() => {
                if (readOnly) return;
                onStartEdit(zone.zoneId, safeLabel);
              }}
            >
              {safeLabel}
            </span>
          )}

          {zone.paused ? (
            <StatusPill tone="warning">{t(m.zoneStatusPaused)}</StatusPill>
          ) : null}

          <span
            className="inline-flex shrink-0 items-center gap-1 rounded-full border border-border bg-app-surface px-2 py-0.5 text-2xs font-medium text-app-ink tabular-nums"
            data-testid={`ops-canvas-zone-refs-badge-${zone.zoneId}`}
          >
            <Icon icon={BookOpen01Icon} size={10} />
            <span>{t(m.zoneRefsBadge, { count: refCount })}</span>
          </span>

          <span className="shrink-0 rounded-full border border-border bg-app-surface px-2 py-0.5 text-2xs font-medium text-app-muted tabular-nums">
            {t(m.groupMemberCount, { count: memberCount })}
          </span>

          {groupContextExtension?.renderGroupContextBadge?.(group, simple)}
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {!readOnly && !isEditing ? (
            <button
              aria-label={t(m.groupRenameAria)}
              className="inline-flex size-6 items-center justify-center rounded-md text-app-muted hover:bg-app-hover hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              data-testid={`ops-canvas-zone-rename-${zone.zoneId}`}
              data-voice-risk="confirm"
              onClick={() => onStartEdit(zone.zoneId, safeLabel)}
              type="button"
            >
              <Icon icon={Edit02Icon} size={13} />
            </button>
          ) : null}

          {!readOnly ? (
            zone.paused ? (
              <button
                aria-label={t(m.zoneResumeAction)}
                className="inline-flex size-6 items-center justify-center rounded-md text-app-ink hover:bg-app-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                data-testid={`ops-canvas-zone-resume-${zone.zoneId}`}
                data-voice-risk="confirm"
                disabled={groupContextExtension?.resumingZoneId === zone.zoneId}
                onClick={() => groupContextExtension?.onResumeZone?.(zone)}
                title={t(m.zoneResumeAction)}
                type="button"
              >
                <Icon icon={PlayIcon} size={13} />
              </button>
            ) : (
              <button
                aria-label={t(m.zonePauseAction)}
                className="inline-flex size-6 items-center justify-center rounded-md text-app-muted hover:bg-app-hover hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                data-testid={`ops-canvas-zone-pause-${zone.zoneId}`}
                data-voice-risk="never"
                disabled={groupContextExtension?.pausingZoneId === zone.zoneId}
                onClick={() =>
                  groupContextExtension?.onRequestPauseZone?.(zone)
                }
                title={t(m.zonePauseAction)}
                type="button"
              >
                <Icon icon={PauseIcon} size={13} />
              </button>
            )
          ) : null}

          <button
            aria-label={t(m.zoneInspectAction)}
            className="inline-flex size-6 items-center justify-center rounded-md text-app-muted hover:bg-app-hover hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            data-testid={`ops-canvas-zone-settings-${zone.zoneId}`}
            data-voice-readonly=""
            onClick={() => groupContextExtension?.onInspectZone?.(zone.zoneId)}
            title={t(m.zoneInspectAction)}
            type="button"
          >
            <Icon icon={Settings02Icon} size={13} />
          </button>

          {!readOnly ? (
            <button
              aria-label={t(m.zoneArchiveAction)}
              className="inline-flex size-6 items-center justify-center rounded-md text-app-muted hover:bg-app-hover hover:text-destructive focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              data-testid={`ops-canvas-zone-archive-${zone.zoneId}`}
              data-voice-risk="never"
              onClick={() =>
                groupContextExtension?.onRequestArchiveZone?.(zone)
              }
              title={t(m.zoneArchiveAction)}
              type="button"
            >
              <Icon icon={Archive02Icon} size={13} />
            </button>
          ) : null}
        </div>
      </header>

      {isHoverEnter ? (
        <div
          className="pointer-events-none absolute bottom-3 left-1/2 -translate-x-1/2 rounded-full border border-border bg-app-surface/95 px-3 py-1 text-2xs font-medium text-app-ink shadow-md"
          data-testid={`ops-canvas-zone-drop-enter-${zone.zoneId}`}
        >
          {t(m.zoneDropToMountHint, { count: refCount })}
        </div>
      ) : isHoverLeave ? (
        <div
          className="pointer-events-none absolute bottom-3 left-1/2 -translate-x-1/2 rounded-full border border-(--app-status-warning-border) bg-(--app-status-warning-surface) px-3 py-1 text-2xs font-medium text-(--app-status-warning-text) shadow-md"
          data-testid={`ops-canvas-zone-drop-leave-${zone.zoneId}`}
        >
          {t(m.zoneDropOutsideRevokeHint)}
        </div>
      ) : null}
    </section>
  );
}

/**
 * Translucent boundary frames mapped to `layout.groups[]` (ordinary visual groups)
 * and `snapshot.zones[]` (Project Context Zones with subtle `color-mix` tinting,
 * read-only refs badge, owner-isolated Pause/Resume, Settings, Archive, resize
 * handle, and live drag-hover mount/revoke feedback).
 */
export const OpsCanvasGroupLayer = memo(function OpsCanvasGroupLayer({
  groupContextExtension,
  groups,
  onDeleteEmptyGroup,
  onGroupPointerDown,
  onRenameGroup,
  readOnly,
  simple,
}: OpsCanvasGroupLayerProps) {
  const [editingGroupId, setEditingGroupId] = useState<string | null>(null);
  const [draftLabel, setDraftLabel] = useState("");

  const validGroups = groups.filter((group): group is OpsCanvasGroupGeometry =>
    Boolean(group && typeof group === "object" && typeof group.id === "string"),
  );

  if (validGroups.length === 0) return null;

  const activeZonesById = groupContextExtension?.activeZonesById;
  const hoverFeedback = groupContextExtension?.dragHoverFeedback;
  const enteredZoneIdsSet = new Set(hoverFeedback?.enteredZoneIds ?? []);
  const leftZoneIdsSet = new Set(hoverFeedback?.leftZoneIds ?? []);

  const handleStartEdit = (groupId: string, label: string) => {
    setDraftLabel(label);
    setEditingGroupId(groupId);
  };

  const commitRename = (groupId: string, fallback: string) => {
    const trimmed = (typeof draftLabel === "string" ? draftLabel : "").trim();
    const safeFallback = typeof fallback === "string" ? fallback : "";
    if (trimmed && trimmed !== safeFallback) {
      onRenameGroup(groupId, trimmed);
    }
    setEditingGroupId(null);
  };

  const activeZoneFrames = activeZonesById
    ? validGroups.filter((g) => activeZonesById.has(g.id))
    : [];

  return (
    <>
      {validGroups.map((group) => {
        const safeLabel = typeof group.label === "string" ? group.label : "";
        const memberCount = Array.isArray(group.nodeIds)
          ? group.nodeIds.length
          : 0;
        const isEditing = editingGroupId === group.id;
        const zone = activeZonesById?.get(group.id) ?? null;

        if (!zone) {
          // Pure visual header clearance below overlapping Project Zone
          // headers without mutating persisted group coordinates or clipping
          // member cards out of the frame.
          let headerOffsetPx = 0;
          for (const zf of activeZoneFrames) {
            const horizOverlap =
              group.x < zf.x + zf.width && group.x + group.width > zf.x;
            const headerOverlap =
              group.y >= zf.y - 16 &&
              group.y < zf.y + OPS_CANVAS_FRAME_HEADER_HEIGHT;
            if (horizOverlap && headerOverlap) {
              const needed = zf.y + OPS_CANVAS_FRAME_HEADER_HEIGHT - group.y;
              if (needed > headerOffsetPx) headerOffsetPx = needed;
            }
          }
          const clampedOffset = Math.min(
            headerOffsetPx,
            Math.max(0, group.height - OPS_CANVAS_FRAME_HEADER_HEIGHT - 16),
          );
          return (
            <OpsCanvasOrdinaryGroupFrame
              draftLabel={draftLabel}
              group={group}
              groupContextExtension={groupContextExtension}
              headerOffsetPx={clampedOffset}
              isEditing={isEditing}
              key={group.id}
              memberCount={memberCount}
              onCancelEdit={() => setEditingGroupId(null)}
              onCommitEdit={commitRename}
              onDeleteEmptyGroup={onDeleteEmptyGroup}
              onDraftChange={setDraftLabel}
              onGroupPointerDown={onGroupPointerDown}
              onStartEdit={handleStartEdit}
              readOnly={readOnly}
              safeLabel={safeLabel}
              simple={simple}
            />
          );
        }

        return (
          <OpsCanvasProjectZoneFrame
            draftLabel={draftLabel}
            group={group}
            groupContextExtension={groupContextExtension}
            isEditing={isEditing}
            isHoverEnter={enteredZoneIdsSet.has(zone.zoneId)}
            isHoverLeave={leftZoneIdsSet.has(zone.zoneId)}
            key={zone.zoneId}
            memberCount={memberCount}
            onCancelEdit={() => setEditingGroupId(null)}
            onCommitEdit={commitRename}
            onDraftChange={setDraftLabel}
            onGroupPointerDown={onGroupPointerDown}
            onStartEdit={handleStartEdit}
            readOnly={readOnly}
            safeLabel={safeLabel}
            simple={simple}
            zone={zone}
          />
        );
      })}
    </>
  );
});

const KEYBOARD_RESIZE_STEP = 24;
const KEYBOARD_RESIZE_LARGE_STEP = 48;

/**
 * Dedicated top-level interaction overlay for group and Project Context Zone
 * corner resize handles. Mounted above node cards (zIndex 25) so cards inside
 * a compact 320x220 zone can never occlude or trap the resize corner, and
 * supports keyboard resizing via Arrow keys and Enter.
 */
export const OpsCanvasGroupResizeOverlay = memo(
  function OpsCanvasGroupResizeOverlay({
    activeZonesById,
    groups,
    onGroupResizePointerDown,
    onKeyboardResizeGroup,
    readOnly,
  }: OpsCanvasGroupResizeOverlayProps) {
    const t = useT();
    if (readOnly) return null;

    const validGroups = groups.filter(
      (group): group is OpsCanvasGroupGeometry =>
        Boolean(
          group && typeof group === "object" && typeof group.id === "string",
        ),
    );
    if (validGroups.length === 0) return null;

    const stepGroupSize = (
      group: OpsCanvasGroupGeometry,
      isZone: boolean,
      deltaW: number,
      deltaH: number,
    ) => {
      if (!onKeyboardResizeGroup) return;
      const minW = isZone
        ? OPS_CANVAS_ZONE_MIN_RESIZE_WIDTH
        : OPS_CANVAS_ORDINARY_GROUP_MIN_WIDTH;
      const minH = isZone
        ? OPS_CANVAS_ZONE_MIN_RESIZE_HEIGHT
        : OPS_CANVAS_ORDINARY_GROUP_MIN_HEIGHT;
      const nextWidth = roundCoord(
        clampFinite(
          group.width + deltaW,
          minW,
          OPS_CANVAS_GROUP_MAX_SIZE,
          group.width,
        ),
      );
      const nextHeight = roundCoord(
        clampFinite(
          group.height + deltaH,
          minH,
          OPS_CANVAS_GROUP_MAX_SIZE,
          group.height,
        ),
      );
      if (nextWidth !== group.width || nextHeight !== group.height) {
        onKeyboardResizeGroup(group.id, nextWidth, nextHeight);
      }
    };

    const handleResizeKeyDown = (
      group: OpsCanvasGroupGeometry,
      isZone: boolean,
      event: ReactKeyboardEvent<HTMLButtonElement>,
    ) => {
      if (
        !onKeyboardResizeGroup ||
        isImeComposition(event) ||
        event.ctrlKey ||
        event.altKey ||
        event.metaKey
      ) {
        return;
      }
      const step = event.shiftKey
        ? KEYBOARD_RESIZE_LARGE_STEP
        : KEYBOARD_RESIZE_STEP;
      let deltaW = 0;
      let deltaH = 0;
      switch (event.key) {
        case "ArrowRight":
          deltaW = step;
          break;
        case "ArrowLeft":
          deltaW = -step;
          break;
        case "ArrowDown":
          deltaH = step;
          break;
        case "ArrowUp":
          deltaH = -step;
          break;
        case "Enter":
          deltaW = step;
          deltaH = step;
          break;
        default:
          return;
      }
      event.preventDefault();
      event.stopPropagation();
      stepGroupSize(group, isZone, deltaW, deltaH);
    };

    return (
      <div
        className="pointer-events-none absolute left-0 top-0"
        data-testid="ops-canvas-group-resize-overlay"
        style={{ zIndex: 25 }}
      >
        {validGroups.map((group) => {
          const isZone = Boolean(activeZonesById?.has(group.id));
          const safeLabel = typeof group.label === "string" ? group.label : "";
          const handleX =
            group.x + group.width - OPS_CANVAS_RESIZE_HANDLE_INSET;
          const handleY =
            group.y + group.height - OPS_CANVAS_RESIZE_HANDLE_INSET;
          return (
            <button
              aria-label={t(m.groupResizeAria, {
                label: safeLabel || group.id,
              })}
              className="pointer-events-auto absolute left-0 top-0 inline-flex size-5 cursor-nwse-resize items-end justify-end p-1 text-app-muted/75 transition-colors hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              data-ops-group-resize={group.id}
              data-testid={`ops-canvas-group-resize-${group.id}`}
              data-voice-risk="confirm"
              key={group.id}
              onClick={(event) => {
                event.stopPropagation();
                // Assistive / keyboard click activation (detail === 0) nudges size
                // without interfering with pointer drag sessions or modifier shortcuts.
                if (
                  event.detail === 0 &&
                  !event.ctrlKey &&
                  !event.altKey &&
                  !event.metaKey
                ) {
                  stepGroupSize(
                    group,
                    isZone,
                    KEYBOARD_RESIZE_STEP,
                    KEYBOARD_RESIZE_STEP,
                  );
                }
              }}
              onKeyDown={(event) => handleResizeKeyDown(group, isZone, event)}
              onPointerDown={(event) => {
                event.stopPropagation();
                onGroupResizePointerDown(group.id, isZone, event);
              }}
              style={{
                borderBottomRightRadius: "var(--radius-xl)",
                transform: `translate3d(${handleX}px, ${handleY}px, 0)`,
              }}
              type="button"
            >
              <span
                aria-hidden="true"
                className="block size-2.5 rounded-br-sm border-b-2 border-r-2 border-current"
              />
            </button>
          );
        })}
      </div>
    );
  },
);
