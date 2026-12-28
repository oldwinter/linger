import {
  Alert02Icon,
  BookOpen01Icon,
  Cancel01Icon,
  Settings02Icon,
} from "@hugeicons/core-free-icons";
import { useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";

import { formatOpsCanvasError } from "./ops-canvas-handoff-model";
import { truncateCodePoints } from "./ops-canvas-model";
import { extractOpsCanvasError } from "./ops-canvas-queries";
import { opsCanvasMessages as m } from "./ops-canvas.messages";
import type {
  OpsCanvasMountedContextSlot,
  OpsCanvasZoneMemberKind,
} from "./ops-canvas-types";
import { safeStringList } from "./ops-canvas-zone-model";
import { useOpsCanvasMountedContext } from "./ops-canvas-zone-queries";

function safeMountedContextSlots(raw: unknown): OpsCanvasMountedContextSlot[] {
  if (!Array.isArray(raw)) return [];
  const slots: OpsCanvasMountedContextSlot[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const candidate = item as Partial<OpsCanvasMountedContextSlot>;
    if (typeof candidate.slotId !== "string") continue;
    const slotId = candidate.slotId.trim();
    if (!slotId || seen.has(slotId)) continue;
    seen.add(slotId);
    const documentId =
      typeof candidate.documentId === "string" && candidate.documentId.trim()
        ? candidate.documentId.trim()
        : undefined;
    const wikiPageKey =
      typeof candidate.wikiPageKey === "string" && candidate.wikiPageKey.trim()
        ? candidate.wikiPageKey.trim()
        : undefined;
    const title =
      typeof candidate.title === "string" && candidate.title.trim()
        ? candidate.title
        : (wikiPageKey ?? documentId ?? slotId);
    slots.push({
      documentId,
      excerpt: typeof candidate.excerpt === "string" ? candidate.excerpt : "",
      kind: candidate.kind === "wiki_page" ? "wiki_page" : "document",
      provenanceLabel:
        typeof candidate.provenanceLabel === "string"
          ? candidate.provenanceLabel
          : "",
      readOnly: candidate.readOnly !== false,
      refId:
        typeof candidate.refId === "string" && candidate.refId.trim()
          ? candidate.refId.trim()
          : slotId,
      slotId,
      title,
      wikiPageKey,
      zoneId:
        typeof candidate.zoneId === "string" ? candidate.zoneId.trim() : "",
      zoneTitle:
        typeof candidate.zoneTitle === "string" ? candidate.zoneTitle : "",
    });
  }
  return slots;
}

export interface OpsCanvasZoneContextTarget {
  readonly kind: OpsCanvasZoneMemberKind;
  readonly id: string;
  readonly title: string;
}

export interface OpsCanvasZoneContextPopoverProps {
  readonly tenantId: string;
  readonly target: OpsCanvasZoneContextTarget;
  readonly simple: boolean;
  readonly onOpenZoneSettings: (zoneId: string) => void;
  readonly onClose: () => void;
}

/**
 * On-demand mounted context inspector popover backed by
 * `GET /v0/tenants/{tenantId}/ops-canvas/context?kind=...&id=...`.
 * Surfaces live read-only slots, expandable excerpts, and explicit
 * zero-residual proof (`0 mounted · 0 bytes (revoked)`).
 */
export function OpsCanvasZoneContextPopover({
  onClose,
  onOpenZoneSettings,
  simple,
  target,
  tenantId,
}: OpsCanvasZoneContextPopoverProps) {
  const t = useT();
  const [expandedSlotId, setExpandedSlotId] = useState<string | null>(null);

  const contextQuery = useOpsCanvasMountedContext(tenantId, {
    id: target.id,
    kind: target.kind,
  });

  const data = contextQuery.data;
  const activeZoneIds = safeStringList(data?.activeZoneIds);
  const mountedSlots = safeMountedContextSlots(data?.mountedSlots);
  const renderedByteCount =
    typeof data?.renderedByteCount === "number" &&
    Number.isFinite(data.renderedByteCount) &&
    data.renderedByteCount >= 0
      ? Math.floor(data.renderedByteCount)
      : 0;
  const primaryZoneId =
    activeZoneIds[0] ??
    mountedSlots.find((slot) => slot.zoneId)?.zoneId ??
    null;
  const safeTargetTitle =
    typeof target.title === "string" && target.title.trim()
      ? target.title
      : target.id;

  return (
    <aside
      aria-label={t(m.zoneContextPopoverTitle)}
      className="absolute right-4 top-16 z-40 w-80 max-w-[calc(100%-2rem)] overflow-y-auto rounded-2xl border border-border bg-app-surface/95 p-4 text-app-ink shadow-xl backdrop-blur-md"
      data-testid="ops-canvas-zone-context-popover"
      style={{ maxHeight: "calc(100% - 8.5rem)" }}
    >
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0 flex-1">
          <h2 className="flex items-center gap-1.5 text-sm font-semibold text-app-ink">
            <Icon icon={BookOpen01Icon} size={14} />
            <span className="truncate">{t(m.zoneContextPopoverTitle)}</span>
          </h2>
          <p className="mt-0.5 truncate text-xs text-app-muted">
            {truncateCodePoints(safeTargetTitle, 36)}
          </p>
        </div>
        <button
          aria-label={t(m.zoneContextPopoverCloseAria)}
          className="inline-flex size-7 shrink-0 items-center justify-center rounded-lg text-app-muted hover:bg-app-hover hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          data-testid="ops-canvas-zone-context-close"
          data-voice-close=""
          onClick={onClose}
          type="button"
        >
          <Icon icon={Cancel01Icon} size={14} />
        </button>
      </div>

      {contextQuery.isLoading ? (
        <p className="mt-3 text-xs text-app-muted">{t(m.zoneContextLoading)}</p>
      ) : contextQuery.error ? (
        <div
          className="mt-3 flex items-start gap-2 rounded-xl border border-(--app-status-danger-border) bg-(--app-status-danger-surface) px-3 py-2 text-xs text-(--app-status-danger-text)"
          role="alert"
        >
          <Icon className="mt-0.5 shrink-0" icon={Alert02Icon} size={14} />
          <span className="min-w-0 flex-1 break-words">
            {formatOpsCanvasError(
              extractOpsCanvasError(contextQuery.error),
              t,
              simple,
            )}
          </span>
        </div>
      ) : (
        <div className="mt-3 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-1.5 rounded-xl border border-border bg-app-surface-soft px-3 py-2 text-2xs text-app-muted tabular-nums">
            <span>
              {t(m.zoneContextActiveZonesCount, {
                count: activeZoneIds.length,
              })}
            </span>
            {!simple ? (
              <span className="font-mono">
                {t(m.zoneContextRenderedBytes, { bytes: renderedByteCount })}
              </span>
            ) : null}
          </div>

          {mountedSlots.length === 0 ? (
            <p
              className="rounded-xl border border-border bg-app-surface-soft px-3 py-2.5 text-xs font-medium text-app-muted"
              data-testid="ops-canvas-zone-context-empty"
            >
              {t(m.zoneContextEmptyZeroResidual)}
            </p>
          ) : (
            <ul
              className="space-y-2"
              data-testid="ops-canvas-zone-context-slots"
            >
              {mountedSlots.map((slot) => {
                const expanded = expandedSlotId === slot.slotId;
                return (
                  <li
                    className="space-y-1.5 rounded-xl border border-border bg-app-surface-soft p-2.5 text-xs"
                    data-testid={`ops-canvas-zone-context-slot-${slot.slotId}`}
                    key={slot.slotId}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0 flex-1">
                        <p className="truncate font-semibold text-app-ink">
                          {truncateCodePoints(slot.title, 40)}
                        </p>
                        <p className="truncate text-2xs text-app-muted">
                          {truncateCodePoints(slot.zoneTitle, 32)}
                        </p>
                      </div>
                      <span className="shrink-0 rounded-full border border-border bg-app-surface px-2 py-0.5 text-2xs font-medium text-app-muted">
                        {t(m.zoneWikiReadOnlyPill)}
                      </span>
                    </div>

                    {slot.excerpt ? (
                      <div>
                        <p
                          className={
                            expanded
                              ? "whitespace-pre-wrap break-words text-2xs leading-4 text-app-muted"
                              : "line-clamp-2 text-2xs leading-4 text-app-muted"
                          }
                        >
                          {slot.excerpt}
                        </p>
                        <button
                          className="mt-1 text-2xs font-medium text-app-info hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                          data-voice-close={expanded ? "" : undefined}
                          data-voice-readonly={expanded ? undefined : ""}
                          onClick={() =>
                            setExpandedSlotId(expanded ? null : slot.slotId)
                          }
                          type="button"
                        >
                          {t(
                            expanded
                              ? m.zoneContextCollapseExcerpt
                              : m.zoneContextExpandExcerpt,
                          )}
                        </button>
                      </div>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          )}

          {primaryZoneId ? (
            <Button
              className="w-full"
              data-testid="ops-canvas-zone-context-open-settings"
              data-voice-readonly=""
              onClick={() => onOpenZoneSettings(primaryZoneId)}
              size="compact"
              tone="secondary"
              type="button"
            >
              <Icon icon={Settings02Icon} size={13} />
              <span>{t(m.zoneContextOpenZoneSettings)}</span>
            </Button>
          ) : null}
        </div>
      )}
    </aside>
  );
}
