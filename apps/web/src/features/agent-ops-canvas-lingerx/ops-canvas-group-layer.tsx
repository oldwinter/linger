import { Delete02Icon, Edit02Icon } from "@hugeicons/core-free-icons";
import { useState, type PointerEvent as ReactPointerEvent } from "react";

import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";
import { isImeComposition } from "@/lib/ime";

import { opsCanvasMessages as m } from "./ops-canvas.messages";
import type {
  OpsCanvasGroupContextExtension,
  OpsCanvasGroupGeometry,
} from "./ops-canvas-types";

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

/**
 * Translucent boundary frames mapped to `layout.groups[]` with inline rename,
 * drag-move with members, delete-when-empty, and the Wave A2 context badge slot.
 */
export function OpsCanvasGroupLayer({
  groupContextExtension,
  groups,
  onDeleteEmptyGroup,
  onGroupPointerDown,
  onRenameGroup,
  readOnly,
  simple,
}: OpsCanvasGroupLayerProps) {
  const t = useT();
  const [editingGroupId, setEditingGroupId] = useState<string | null>(null);
  const [draftLabel, setDraftLabel] = useState("");

  const validGroups = groups.filter((group): group is OpsCanvasGroupGeometry =>
    Boolean(group && typeof group === "object" && typeof group.id === "string"),
  );

  if (validGroups.length === 0) return null;

  const commitRename = (groupId: string, fallback: string) => {
    const trimmed = (typeof draftLabel === "string" ? draftLabel : "").trim();
    const safeFallback = typeof fallback === "string" ? fallback : "";
    if (trimmed && trimmed !== safeFallback) {
      onRenameGroup(groupId, trimmed);
    }
    setEditingGroupId(null);
  };

  return (
    <>
      {validGroups.map((group) => {
        const safeLabel = typeof group.label === "string" ? group.label : "";
        const memberCount = Array.isArray(group.nodeIds)
          ? group.nodeIds.length
          : 0;
        const isEditing = editingGroupId === group.id;

        return (
          <section
            aria-label={safeLabel || group.id}
            className="absolute rounded-2xl border border-dashed border-app-border-strong bg-app-surface-soft/50 transition-colors"
            data-ops-group-id={group.id}
            data-testid={`ops-canvas-group-${group.id}`}
            key={group.id}
            style={{
              height: `${group.height}px`,
              transform: `translate3d(${group.x}px, ${group.y}px, 0)`,
              width: `${group.width}px`,
            }}
          >
            <header
              aria-label={t(m.groupMoveAria, { label: safeLabel || group.id })}
              className="flex cursor-grab items-center justify-between gap-2 rounded-t-2xl border-b border-border/70 bg-app-surface/75 px-3.5 py-2 active:cursor-grabbing"
              onPointerDown={(event) => {
                if (readOnly || isEditing) return;
                if (
                  (event.target as HTMLElement | null)?.closest("button, input")
                ) {
                  return;
                }
                onGroupPointerDown(group.id, event);
              }}
            >
              <div className="flex min-w-0 items-center gap-2">
                {isEditing ? (
                  <input
                    aria-label={t(m.groupRenameAria)}
                    className="h-6 w-44 rounded-md border border-app-border-interactive bg-app-surface px-2 text-xs font-semibold text-app-ink placeholder:text-app-placeholder focus:outline-none focus:ring-2 focus:ring-ring"
                    data-testid={`ops-canvas-group-input-${group.id}`}
                    maxLength={200}
                    onBlur={() => commitRename(group.id, safeLabel)}
                    onChange={(event) => setDraftLabel(event.target.value)}
                    onKeyDown={(event) => {
                      if (isImeComposition(event)) return;
                      if (event.key === "Enter") {
                        event.preventDefault();
                        commitRename(group.id, safeLabel);
                      } else if (event.key === "Escape") {
                        event.preventDefault();
                        setEditingGroupId(null);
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
                      setDraftLabel(safeLabel);
                      setEditingGroupId(group.id);
                    }}
                  >
                    {safeLabel}
                  </span>
                )}
                <span className="shrink-0 rounded-full border border-border bg-app-surface px-2 py-0.5 text-2xs font-medium text-app-muted tabular-nums">
                  {t(m.groupMemberCount, { count: memberCount })}
                </span>
                {groupContextExtension?.renderGroupContextBadge?.(
                  group,
                  simple,
                )}
              </div>

              {!readOnly ? (
                <div className="flex items-center gap-1">
                  {!isEditing ? (
                    <button
                      aria-label={t(m.groupRenameAria)}
                      className="inline-flex size-6 items-center justify-center rounded-md text-app-muted hover:bg-app-hover hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      data-testid={`ops-canvas-group-rename-${group.id}`}
                      data-voice-risk="confirm"
                      onClick={() => {
                        setDraftLabel(safeLabel);
                        setEditingGroupId(group.id);
                      }}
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
      })}
    </>
  );
}
