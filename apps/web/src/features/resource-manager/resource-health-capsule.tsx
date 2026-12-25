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
import { useInterfaceMode as useCapsuleInterfaceMode } from "@/features/rooms/interface-mode/workspace-context";
import type { Translation } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { ProcessIcon } from "./process-icon";
import {
  resolveProcessIcon,
  type ProcessIconKind,
} from "./process-icon-resolver";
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
import { useResourceHealth } from "./use-resource-manager";

const POPOVER_MAX_WIDTH = 340;
const VIEWPORT_MARGIN = 12;
const ANCHOR_GAP = 8;

interface PopoverCoords {
  readonly left: number;
  readonly top: number;
}

function computeCapsulePopoverCoords(
  anchor: HTMLElement | null,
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
  const rect = anchor?.getBoundingClientRect();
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
    items.push({
      iconKind: resolveProcessIcon({
        agentId: task.agentId,
        name: task.runtimeType,
        role: "agent",
        runtimeType: task.runtimeType,
      }),
      id: `task-${task.operationId}`,
      label: task.agentId || task.runtimeType || t(m.activeTaskHelperFallback),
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
  popoverId,
  popoverRef,
  tenantId,
}: {
  readonly anchorRef: RefObject<HTMLElement | null>;
  readonly client: WebDesktopResourcesApi;
  readonly health: ResourceHealth;
  readonly onClose: () => void;
  readonly onReliefDone: () => Promise<void>;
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
    };
    update();
    window.addEventListener("resize", update);
    return () => window.removeEventListener("resize", update);
  }, [anchorRef, popoverRef]);

  const consumers = extractTopConsumers(snapshot, t);
  const reclaimBytes =
    snapshot?.summary.reclaimableEstimateBytes ??
    health.reclaimableEstimateBytes;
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
      className="fixed z-50 w-[332px] max-w-[calc(100vw-24px)] rounded-xl border border-border/90 bg-app-surface p-3.5 text-foreground shadow-xl"
      data-desktop-no-drag=""
      data-testid="resource-health-popover"
      id={popoverId}
      ref={popoverRef}
      role="dialog"
      style={{ left: `${coords.left}px`, top: `${coords.top}px` }}
    >
      <div className="flex items-center justify-between gap-2 pb-2">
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

      <div className="mt-3 flex items-center justify-between gap-2 border-t border-border/60 pt-2.5">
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
  );

  return typeof document !== "undefined"
    ? createPortal(content, document.body)
    : content;
}

export function ResourceHealthCapsule({
  className,
  client,
  compact = false,
  defaultOpen = false,
  modeOverride,
  tenantId,
}: {
  readonly className?: string;
  readonly client?: WebDesktopResourcesApi;
  readonly compact?: boolean;
  readonly defaultOpen?: boolean;
  /** Optional Simple/Expert override for unit tests and visual stories. */
  readonly modeOverride?: "simple" | "expert";
  readonly tenantId: string;
}) {
  const t = useT();
  const interfaceMode = useCapsuleInterfaceMode();
  const isSimple = modeOverride
    ? modeOverride === "simple"
    : (interfaceMode?.simple ?? true);
  const api = client ?? getDesktopResourcesApi();
  const { available, health, refresh } = useResourceHealth({
    client: api,
    enabled: Boolean(api),
  });
  const [open, setOpen] = useState(defaultOpen);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const popoverId = useId();

  const closePopover = useCallback(() => setOpen(false), []);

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
      if (event.key === "Escape") {
        event.preventDefault();
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    document.addEventListener("pointerdown", onOutside, true);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onOutside, true);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  if (!available || !api || !health) return null;

  const isElevated =
    health.hostMemoryPressure !== "normal" || health.knownOrphanCount > 0;

  // Owner rule: Simple Mode hides the capsule completely when host is healthy
  // and has 0 orphans, unless the popover is already open so the user can read
  // relief confirmation before dismissing it.
  if (isSimple && !isElevated && !open) {
    return null;
  }

  const isCritical = health.hostMemoryPressure === "critical";
  const memory = formatShortGigabytes(health.hostRamUsedBytes);
  const simpleLabel = !isElevated
    ? t(m.statusHealthy)
    : health.knownOrphanCount > 0
      ? t(m.capsuleSimpleLeftovers, { count: health.knownOrphanCount })
      : t(m.capsuleSimpleHigh);
  const pressure = t(
    isCritical
      ? m.expertPressureCritical
      : health.hostMemoryPressure === "warning"
        ? m.expertPressureWarning
        : m.expertPressureNormal,
  );
  const description =
    health.knownOrphanCount > 0
      ? t(m.capsuleAriaWithLeftovers, {
          memory,
          pressure,
          count: health.knownOrphanCount,
        })
      : t(m.capsuleAriaLabel, { memory, pressure });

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
        title={description}
        className={cn(
          "inline-flex h-7 cursor-pointer items-center justify-center gap-1 rounded-md text-xs transition-colors hover:bg-app-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
          compact ? "w-7" : "px-1.5",
          isCritical
            ? "text-[var(--app-status-danger-text)]"
            : isElevated
              ? "text-[var(--app-status-warning-text)]"
              : "text-muted-foreground hover:text-foreground",
        )}
        data-desktop-no-drag=""
        data-resource-pressure={health.hostMemoryPressure}
        data-testid="resource-health-capsule"
        onClick={() => setOpen((prev) => !prev)}
        ref={triggerRef}
        type="button"
      >
        {isElevated ? (
          <Icon icon={Alert02Icon} size={13} />
        ) : (
          <span
            aria-hidden="true"
            className="size-1.5 rounded-full bg-[var(--app-status-success-text)]"
          />
        )}
        {!compact && (
          <span className="whitespace-nowrap tabular-nums">
            {isSimple ? simpleLabel : memory}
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
          popoverId={popoverId}
          popoverRef={popoverRef}
          tenantId={tenantId}
        />
      ) : null}
    </div>
  );
}

export default ResourceHealthCapsule;
