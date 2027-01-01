import {
  Alert02Icon,
  ArrowRight01Icon,
  CleanIcon,
  CpuIcon,
} from "@hugeicons/core-free-icons";
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import { useNavigate } from "react-router";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import type { Translation } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";
import { getOpenModalDialogs } from "@/lib/modal-presence";

import { isCriticalMemoryAlertVisible } from "./critical-memory-alert-state";
import { ProcessIcon } from "./process-icon";
import {
  resolveProcessIcon,
  type ProcessIconKind,
} from "./process-icon-resolver";
import { resourceCriticalTopbarMessages as cm } from "./resource-critical-topbar.messages";
import {
  formatResourceMemory,
  formatShortGigabytes,
  getDesktopResourcesApi,
  resourceStatusToneClass,
  type ResourceFeedback,
  type ResourceHealth,
  type ResourceSnapshot,
  type WebDesktopResourcesApi,
} from "./resource-manager-client";
import { formatActionFeedback } from "./resource-manager-format";
import { resourceManagerMessages as m } from "./resource-manager.messages";
import { sanitizeAssistantDisplayLabel } from "./town-tokens-lingerx/resource-town-tokens";
import { useResourceHealth } from "./use-resource-manager";

const POPOVER_MAX_WIDTH = 340;
const VIEWPORT_MARGIN = 12;
const ANCHOR_GAP = 8;

interface PopoverCoords {
  readonly left: number;
  readonly top: number;
}

// The shell swaps between compact and full triggers at the mobile breakpoint.
function visibleTrigger(trigger: HTMLButtonElement | null) {
  if (!trigger || trigger.offsetWidth) return trigger;
  const buttons = trigger
    .closest(".app-shell")
    ?.querySelectorAll<HTMLButtonElement>("button[data-resource-pressure]");
  return (
    Array.from(buttons ?? []).find((button) => button.offsetWidth) ?? trigger
  );
}

function computeCapsulePopoverCoords(
  anchor: HTMLButtonElement | null,
  measuredWidth?: number,
): PopoverCoords {
  if (typeof window === "undefined") {
    return { left: VIEWPORT_MARGIN, top: 48 };
  }
  const viewportWidth = Math.max(window.innerWidth || 0, 320);
  const width = Math.min(
    measuredWidth && measuredWidth > 0 ? measuredWidth : POPOVER_MAX_WIDTH,
    viewportWidth - VIEWPORT_MARGIN * 2,
  );
  const rect = visibleTrigger(anchor)?.getBoundingClientRect();
  const hasBox = Boolean(rect && (rect.width > 0 || rect.height > 0));
  const rawLeft = hasBox
    ? rect!.right - width
    : viewportWidth - width - VIEWPORT_MARGIN;
  const left = Math.max(
    VIEWPORT_MARGIN,
    Math.min(rawLeft, viewportWidth - width - VIEWPORT_MARGIN),
  );
  const top = Math.max(
    VIEWPORT_MARGIN,
    hasBox ? rect!.bottom + ANCHOR_GAP : 48,
  );
  return { left: Math.round(left), top: Math.round(top) };
}

interface TopConsumer {
  readonly iconKind: ProcessIconKind;
  readonly id: string;
  readonly label: string;
  readonly memoryBytes: number;
  readonly isOrphan?: boolean;
}

const assistantUuid =
  /^(?:agent[-_])?[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$/iu;

function extractTopConsumers(
  snapshot: ResourceSnapshot | null,
  t: Translation["t"],
): TopConsumer[] {
  if (!snapshot) return [];
  const items: TopConsumer[] = [];
  if (snapshot.summary.orphanCount > 0 && snapshot.summary.orphanBytes > 0) {
    items.push({
      iconKind: "process",
      id: "orphans",
      label: t(m.popoverLeftoversItem, {
        count: snapshot.summary.orphanCount,
      }),
      memoryBytes: snapshot.summary.orphanBytes,
      isOrphan: true,
    });
  }
  for (const task of snapshot.tasks) {
    const name = typeof task.agentId === "string" ? task.agentId.trim() : "";
    items.push({
      iconKind: resolveProcessIcon({
        agentId: task.agentId,
        name: task.runtimeType,
        role: "agent",
        runtimeType: task.runtimeType,
      }),
      id: `task-${task.operationId}`,
      label: sanitizeAssistantDisplayLabel(
        assistantUuid.test(name) ||
          name.toLowerCase() === task.runtimeType?.toLowerCase()
          ? ""
          : name,
        t(m.activeTaskHelperFallback),
      ),
      memoryBytes: task.subtreeMemoryBytes,
    });
  }
  for (const model of snapshot.models) {
    items.push({
      iconKind: resolveProcessIcon({
        engine: model.engine,
        modelKind: model.kind,
        name: model.name,
      }),
      id: `model-${model.modelId}`,
      label: model.name,
      memoryBytes: model.memoryBytes,
    });
  }
  if (items.length < 3 && snapshot.summary.coreEngineBytes > 0) {
    items.push({
      iconKind: "lingerx",
      id: "core-engine",
      label: t(m.coreEngineTitle),
      memoryBytes: snapshot.summary.coreEngineBytes,
    });
  }
  return items
    .filter((item) => item.memoryBytes > 0)
    .sort((a, b) => b.memoryBytes - a.memoryBytes)
    .slice(0, 3);
}

function ResourceCapsulePopover({
  anchorRef,
  client,
  health,
  onClose,
  onReliefDone,
  onSnooze,
  popoverId,
  popoverRef,
  tenantId,
}: {
  readonly anchorRef: RefObject<HTMLButtonElement | null>;
  readonly client: WebDesktopResourcesApi;
  readonly health: ResourceHealth;
  readonly onClose: () => void;
  readonly onReliefDone: () => Promise<void>;
  readonly onSnooze: () => void;
  readonly popoverId: string;
  readonly popoverRef: RefObject<HTMLDivElement | null>;
  readonly tenantId: string;
}) {
  const t = useT();
  const navigate = useNavigate();
  const titleId = useId();
  const [snapshot, setSnapshot] = useState<ResourceSnapshot | null>(null);
  const [relieving, setRelieving] = useState(false);
  const [reliefFeedback, setReliefFeedback] = useState<ResourceFeedback | null>(
    null,
  );
  const [trackedTenantId, setTrackedTenantId] = useState(tenantId);
  const [coords, setCoords] = useState<PopoverCoords>(() =>
    computeCapsulePopoverCoords(anchorRef.current),
  );

  if (trackedTenantId !== tenantId) {
    setTrackedTenantId(tenantId);
    setReliefFeedback(null);
  }

  useEffect(() => {
    let active = true;
    void client
      .getSnapshot()
      .then((snap) => {
        if (active) setSnapshot(snap);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [client]);

  useLayoutEffect(() => {
    const update = () => {
      const next = computeCapsulePopoverCoords(
        anchorRef.current,
        popoverRef.current?.offsetWidth,
      );
      setCoords((prev) =>
        prev.left === next.left && prev.top === next.top ? prev : next,
      );
      popoverRef.current
        ?.querySelector(":focus")
        ?.scrollIntoView({ block: "nearest" });
    };
    update();
    // The dialog is portaled outside the trigger's tab order. Start on the
    // scrollable surface so keyboard users can read it before the actions.
    if (document.activeElement === anchorRef.current) {
      popoverRef.current?.focus({ preventScroll: true });
    }
    window.addEventListener("resize", update);
    return () => window.removeEventListener("resize", update);
  }, [anchorRef, popoverRef]);

  const consumers = extractTopConsumers(snapshot, t);
  const reclaimBytes =
    snapshot?.summary.reclaimableEstimateBytes ??
    health.reclaimableEstimateBytes;
  const lingerXBytes =
    snapshot?.summary.totalLingerXMemoryBytes ?? health.totalLingerXMemoryBytes;
  const swapUsedBytes =
    snapshot?.host.swapUsedBytes ?? health.hostSwapUsedBytes;
  const isCritical = health.hostMemoryPressure === "critical";
  const isWarning = health.hostMemoryPressure === "warning";
  const isElevated = isCritical || isWarning || health.knownOrphanCount > 0;

  async function handleRelief() {
    setRelieving(true);
    setReliefFeedback(null);
    try {
      const res = await client.runAction({ action: "one_click_relief" });
      setReliefFeedback(
        formatActionFeedback({ action: "one_click_relief" }, res, t),
      );
      await onReliefDone();
      const updated = await client.getSnapshot().catch(() => null);
      if (updated) setSnapshot(updated);
    } catch {
      setReliefFeedback({ tone: "danger", text: t(m.actionFailed) });
    } finally {
      setRelieving(false);
    }
  }

  const content = (
    <div
      aria-labelledby={titleId}
      className="workspace-scrollbar fixed z-50 w-[332px] max-w-[calc(100vw-24px)] scroll-py-2 overflow-y-auto overscroll-contain rounded-xl border border-border/90 bg-app-surface p-3.5 text-foreground shadow-xl"
      data-desktop-no-drag=""
      data-testid="resource-health-popover"
      id={popoverId}
      ref={popoverRef}
      role="dialog"
      style={{
        left: `${coords.left}px`,
        top: `${coords.top}px`,
        maxHeight: `calc(100dvh - ${coords.top + VIEWPORT_MARGIN}px)`,
      }}
      tabIndex={-1}
    >
      <div className="flex items-center justify-between gap-2 pb-1.5">
        <div className="flex min-w-0 items-center gap-1.5">
          <Icon
            className="shrink-0 text-muted-foreground"
            icon={CpuIcon}
            size={15}
          />
          <span
            className="truncate text-xs font-semibold text-foreground"
            id={titleId}
          >
            {t(m.popoverTitle)}
          </span>
          {isElevated ? (
            <span
              className={cn(
                "shrink-0 rounded-full border px-1.5 py-0.5 text-[10px] font-medium leading-none",
                resourceStatusToneClass(isCritical ? "danger" : "warning"),
              )}
              data-testid="popover-pressure-badge"
            >
              {isCritical ? t(m.statusCritical) : t(m.statusBusy)}
            </span>
          ) : null}
        </div>
        <span className="shrink-0 font-mono text-xs font-medium text-muted-foreground tabular-nums">
          {formatShortGigabytes(health.hostRamUsedBytes)} /{" "}
          {formatShortGigabytes(health.hostRamTotalBytes)}
        </span>
      </div>

      <div
        className="flex flex-wrap items-center gap-x-3 gap-y-0.5 pb-2 text-[11px] leading-4 text-muted-foreground tabular-nums"
        data-testid="popover-memory-breakdown"
      >
        <span>
          {t(cm.popoverLingerXLine, {
            size: formatResourceMemory(lingerXBytes),
          })}
        </span>
        <span>
          {t(cm.popoverSwapLine, {
            used: formatShortGigabytes(swapUsedBytes),
          })}
        </span>
      </div>

      {reclaimBytes > 0 || isElevated ? (
        <p
          className="pb-2.5 text-[11px] leading-4 text-muted-foreground tabular-nums"
          data-testid="popover-relief-hint"
        >
          {reclaimBytes > 0
            ? t(m.reclaimablePreview, {
                size: formatResourceMemory(reclaimBytes),
              })
            : t(m.popoverReliefSafeHint)}
        </p>
      ) : null}

      <div className="border-t border-border/60 pt-2.5">
        <div className="mb-1.5 text-[11px] font-medium text-muted-foreground">
          {t(m.popoverTopConsumers)}
        </div>
        {consumers.length === 0 ? (
          <p className="py-2 text-xs text-muted-foreground">
            {t(m.popoverTopEmpty)}
          </p>
        ) : (
          <div className="flex flex-col gap-1.5">
            {consumers.map((item) => (
              <div
                className="flex items-center justify-between gap-2 rounded-lg bg-muted/40 px-2.5 py-1.5 text-xs"
                key={item.id}
              >
                <span className="flex min-w-0 items-center gap-1.5">
                  <ProcessIcon kind={item.iconKind} size={14} />
                  <span
                    className={cn(
                      "truncate",
                      item.isOrphan
                        ? "font-medium text-[var(--app-status-warning-text)]"
                        : "text-foreground",
                    )}
                  >
                    {item.label}
                  </span>
                </span>
                <span className="shrink-0 font-mono font-medium text-foreground tabular-nums">
                  {formatResourceMemory(item.memoryBytes)}
                </span>
              </div>
            ))}
          </div>
        )}
      </div>

      {reliefFeedback ? (
        <div
          className={cn(
            "mt-2.5 rounded-lg border px-2.5 py-1.5 text-[11px]",
            resourceStatusToneClass(reliefFeedback.tone),
          )}
          data-testid="popover-relief-feedback"
          role={reliefFeedback.tone === "success" ? "status" : "alert"}
        >
          {reliefFeedback.text}
        </div>
      ) : null}

      <div className="mt-3 flex flex-wrap items-center justify-between gap-1.5 border-t border-border/60 pt-2.5">
        <Button
          data-testid="popover-one-click-relief"
          data-voice-risk="never"
          disabled={relieving}
          loading={relieving}
          onClick={() => void handleRelief()}
          size="compact"
          tone="primary"
        >
          <Icon icon={CleanIcon} size={13} />
          {relieving
            ? t(m.oneClickReliefRunning)
            : reclaimBytes > 0
              ? t(m.oneClickReliefWithSize, {
                  size: formatResourceMemory(reclaimBytes),
                })
              : t(m.oneClickRelief)}
        </Button>
        <div className="flex items-center gap-1">
          <Button
            data-testid="popover-snooze-alert"
            data-voice-close=""
            onClick={onSnooze}
            size="compact"
            tone="ghost"
          >
            {t(cm.actionSnooze)}
          </Button>
          <Button
            data-testid="popover-view-all"
            onClick={() => {
              onClose();
              void navigate(
                `/t/${encodeURIComponent(tenantId)}/settings/system?tab=resources`,
              );
            }}
            size="compact"
            tone="ghost"
          >
            {t(m.popoverViewAll)}
            <Icon icon={ArrowRight01Icon} size={13} />
          </Button>
        </div>
      </div>
    </div>
  );

  return typeof document !== "undefined"
    ? createPortal(content, document.body)
    : content;
}

/**
 * Unified Dual-Mode on-demand critical memory topbar alert.
 *
 * Returns `null` (zero DOM footprint) during normal, warning, and orphan-only
 * states in both Everyday and Engineering modes. Mounts ONLY when sustained or
 * extreme `critical` memory pressure is active (and not snoozed), or while the
 * popover remains open so the user can finish reading a relief receipt.
 */
export function ResourceHealthCapsule({
  className,
  client,
  compact = false,
  defaultOpen = false,
  tenantId,
}: {
  readonly className?: string;
  readonly client?: WebDesktopResourcesApi;
  readonly compact?: boolean;
  readonly defaultOpen?: boolean;
  /** Retained for test compatibility; both Everyday and Engineering share identical critical-only rules. */
  readonly modeOverride?: "simple" | "expert";
  readonly tenantId: string;
}) {
  const t = useT();
  const api = client ?? getDesktopResourcesApi();
  const {
    alertNowMs,
    alertState,
    available,
    health,
    refresh,
    snoozeCriticalAlert,
  } = useResourceHealth({
    client: api,
    enabled: Boolean(api),
  });
  const [open, setOpen] = useState(defaultOpen);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const popoverId = useId();

  const closePopover = useCallback(() => setOpen(false), []);
  const handleSnooze = useCallback(() => {
    snoozeCriticalAlert();
    setOpen(false);
  }, [snoozeCriticalAlert]);

  useEffect(() => {
    if (!open) return;
    const onOutside = (event: Event) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (
        !rootRef.current?.contains(target) &&
        !popoverRef.current?.contains(target)
      ) {
        setOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.key !== "Escape" ||
        event.defaultPrevented ||
        event.isComposing ||
        event.keyCode === 229
      ) {
        return;
      }
      // Yield to any top-most stacked modal dialog so Escape closes only the
      // highest active layer.
      const stackedModals = getOpenModalDialogs().filter(
        (modal) => modal !== popoverRef.current,
      );
      if (stackedModals.length > 0) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      queueMicrotask(() => {
        const opener = visibleTrigger(triggerRef.current);
        if (opener?.isConnected && !opener.disabled) {
          opener.focus();
        }
      });
    };
    document.addEventListener("pointerdown", onOutside, true);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onOutside, true);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  if (!available || !api || !health) return null;

  const alertVisible = isCriticalMemoryAlertVisible(alertState, alertNowMs);
  if (!alertVisible && !open) {
    return null;
  }

  const memory = formatShortGigabytes(health.hostRamUsedBytes);
  const description = t(cm.capsuleCriticalAriaLabel, { memory });

  return (
    <div
      className={cn("relative inline-flex shrink-0 items-center", className)}
      data-desktop-no-drag=""
      ref={rootRef}
    >
      <button
        aria-controls={popoverId}
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-label={description}
        className={cn(
          "inline-flex h-7 cursor-pointer items-center justify-center rounded-full border text-xs font-medium transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none",
          compact ? "w-7 p-0" : "gap-1.5 px-2.5",
          resourceStatusToneClass("danger"),
        )}
        data-desktop-no-drag=""
        data-resource-pressure={health.hostMemoryPressure}
        data-testid="resource-health-capsule"
        onClick={() => setOpen((prev) => !prev)}
        ref={triggerRef}
        title={description}
        type="button"
      >
        <Icon className="shrink-0" icon={Alert02Icon} size={13} />
        {!compact && (
          <span className="whitespace-nowrap tabular-nums">
            {t(cm.capsuleCriticalLabel, { memory })}
          </span>
        )}
      </button>

      {open ? (
        <ResourceCapsulePopover
          anchorRef={triggerRef}
          client={api}
          health={health}
          onClose={closePopover}
          onReliefDone={async () => {
            await refresh();
          }}
          onSnooze={handleSnooze}
          popoverId={popoverId}
          popoverRef={popoverRef}
          tenantId={tenantId}
        />
      ) : null}
    </div>
  );
}

export default ResourceHealthCapsule;
