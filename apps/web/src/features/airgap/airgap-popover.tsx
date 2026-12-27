import {
  Alert02Icon,
  ArrowRight01Icon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import LockIcon from "@hugeicons/core-free-icons/LockIcon";
import Shield01Icon from "@hugeicons/core-free-icons/Shield01Icon";
import { useEffect, useLayoutEffect, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { useNavigate } from "react-router";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { useInterfaceMode } from "@/features/rooms/interface-mode/workspace-context";
import { settingsDeclutterMessages as dm } from "@/i18n/settings-declutter-lingerx.messages";
import { useT } from "@/i18n/use-translation";
import { uxResilienceSecurityMessages as uxr } from "@/i18n/ux-resilience-security.messages";
import { cn } from "@/lib/cn";

import { useAirgap, type AirgapEnforcementStatus } from "./airgap-context";
import { AirgapOrgLockBadge } from "./airgap-org-lock-badge";
import { airgapMessages as m } from "./airgap.messages";

const SUCCESS_TONE_CLASSES = cn(
  "border-[var(--app-status-success-border)]",
  "bg-[var(--app-status-success-surface)]",
  "text-[var(--app-status-success-text)]",
);

const WARNING_TONE_CLASSES = cn(
  "border-[var(--app-status-warning-border)]",
  "bg-[var(--app-status-warning-surface)]",
  "text-[var(--app-status-warning-text)]",
);

function statusToneClasses(status: AirgapEnforcementStatus): string {
  switch (status) {
    case "active":
      return SUCCESS_TONE_CLASSES;
    case "unreachable":
      return WARNING_TONE_CLASSES;
    default:
      return "border-border bg-muted/60 text-muted-foreground";
  }
}

const POPOVER_MAX_WIDTH = 420;
const VIEWPORT_MARGIN = 12;
const ANCHOR_GAP = 8;

interface PopoverCoords {
  readonly left: number;
  readonly top: number;
  readonly maxHeight: number;
}

function computeAirgapPopoverCoords(
  anchor: HTMLElement | null,
  measuredWidth?: number,
): PopoverCoords {
  if (typeof window === "undefined") {
    return { left: VIEWPORT_MARGIN, top: 52, maxHeight: 600 };
  }
  const viewportWidth = Math.max(window.innerWidth || 0, 320);
  const viewportHeight = Math.max(window.innerHeight || 0, 320);
  const width = Math.min(
    measuredWidth && measuredWidth > 0 ? measuredWidth : POPOVER_MAX_WIDTH,
    viewportWidth - VIEWPORT_MARGIN * 2,
  );
  const rect = anchor?.getBoundingClientRect();
  const hasAnchorBox = Boolean(rect && (rect.width > 0 || rect.height > 0));
  const rawLeft = hasAnchorBox
    ? rect!.right - width
    : viewportWidth - width - VIEWPORT_MARGIN;
  const left = Math.max(
    VIEWPORT_MARGIN,
    Math.min(rawLeft, viewportWidth - width - VIEWPORT_MARGIN),
  );
  const top = Math.max(
    VIEWPORT_MARGIN,
    hasAnchorBox ? rect!.bottom + ANCHOR_GAP : 52,
  );
  const maxHeight = Math.max(200, viewportHeight - top - VIEWPORT_MARGIN);
  return {
    left: Math.round(left),
    top: Math.round(top),
    maxHeight: Math.round(maxHeight),
  };
}

export default function AirgapPopover({
  anchorRef,
  onClose,
  popoverId,
  popoverRef,
  tenantId,
}: {
  readonly anchorRef?: RefObject<HTMLElement | null>;
  readonly onClose: () => void;
  readonly popoverId: string;
  readonly popoverRef?: RefObject<HTMLDivElement | null>;
  readonly tenantId: string;
}) {
  const t = useT();
  const navigate = useNavigate();
  const airgap = useAirgap();
  const interfaceMode = useInterfaceMode();
  const isEveryday = Boolean(interfaceMode?.simple);
  const disableLockedByOrg = airgap.orgPolicyLocked && airgap.enabled;
  const processEntries: readonly (readonly [
    string,
    AirgapEnforcementStatus,
  ])[] = [
    ...(airgap.enforcement.desktop
      ? [[t(m.processDesktop), airgap.enforcement.desktop] as const]
      : []),
    ...(airgap.enforcement.daemon
      ? [[t(m.processDaemon), airgap.enforcement.daemon] as const]
      : []),
    [t(m.processTeamHub), airgap.enforcement.teamhub] as const,
    [t(m.processNodeServices), airgap.enforcement.nodeServices] as const,
  ];
  const degradedProcessCount = airgap.enabled
    ? processEntries.filter(([, status]) => status !== "active").length
    : 0;
  const hasDegradedProcess = degradedProcessCount > 0;
  const [detailsOpen, setDetailsOpen] = useState(hasDegradedProcess);

  useEffect(() => {
    if (hasDegradedProcess) {
      setDetailsOpen(true);
    }
  }, [hasDegradedProcess]);

  const [coords, setCoords] = useState<PopoverCoords>(() =>
    computeAirgapPopoverCoords(anchorRef?.current ?? null),
  );

  useLayoutEffect(() => {
    const updatePosition = () => {
      const next = computeAirgapPopoverCoords(
        anchorRef?.current ?? null,
        popoverRef?.current?.offsetWidth,
      );
      setCoords((prev) =>
        prev.left === next.left &&
        prev.top === next.top &&
        prev.maxHeight === next.maxHeight
          ? prev
          : next,
      );
    };
    updatePosition();
    window.addEventListener("resize", updatePosition);
    window.addEventListener("scroll", updatePosition, true);
    const observer =
      typeof ResizeObserver === "function"
        ? new ResizeObserver(updatePosition)
        : undefined;
    if (popoverRef?.current) observer?.observe(popoverRef.current);
    return () => {
      window.removeEventListener("resize", updatePosition);
      window.removeEventListener("scroll", updatePosition, true);
      observer?.disconnect();
    };
  }, [anchorRef, popoverRef]);

  const statusLabel = (status: AirgapEnforcementStatus) =>
    status === "active"
      ? t(m.enforcementActive)
      : status === "unreachable"
        ? t(m.enforcementUnreachable)
        : t(m.enforcementInactive);

  const portalTarget =
    anchorRef?.current?.closest("dialog[open]") ??
    (typeof document !== "undefined" ? document.body : null);

  const popoverNode = (
    <div
      aria-label={t(m.modeName)}
      className="fixed z-[100] w-[420px] max-w-[calc(100vw-1.5rem)] overflow-y-auto rounded-xl border border-border bg-card p-4 text-foreground shadow-lg"
      data-desktop-no-drag=""
      data-testid="airgap-popover"
      id={popoverId}
      ref={popoverRef}
      role="dialog"
      style={{
        left: `${coords.left}px`,
        top: `${coords.top}px`,
        maxHeight: `${coords.maxHeight}px`,
      }}
    >
      <div className="flex items-start justify-between gap-3">
        <div className="flex min-w-0 items-start gap-2.5">
          <span
            className={cn(
              "mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg border",
              airgap.enabled
                ? SUCCESS_TONE_CLASSES
                : "border-border bg-muted/60 text-muted-foreground",
            )}
          >
            <Icon icon={airgap.enabled ? LockIcon : Shield01Icon} size={16} />
          </span>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-1.5">
              <p className="text-sm font-semibold text-foreground">
                {airgap.enabled
                  ? t(m.statusLockedTitle)
                  : t(m.statusUnlockedTitle)}
              </p>
              {airgap.orgPolicyLocked ? <AirgapOrgLockBadge /> : null}
            </div>
            <p className="mt-0.5 text-xs leading-5 text-muted-foreground">
              {airgap.orgPolicyLocked
                ? t(m.orgPolicyLockedNotice)
                : airgap.enabled
                  ? t(m.statusLockedSubtitle)
                  : t(m.statusUnlockedSubtitle)}
            </p>
          </div>
        </div>
      </div>

      <div className="mt-3.5 flex items-center justify-between gap-2 rounded-lg border border-border/80 bg-muted/35 px-3 py-2">
        <span className="text-xs font-medium text-foreground tabular-nums">
          {airgap.blockedCount > 0
            ? t(m.blockedCounter, { count: airgap.blockedCount })
            : t(m.blockedCounterZero)}
        </span>
        <Button
          data-testid="airgap-popover-toggle"
          data-voice-risk="never"
          disabled={airgap.busy || disableLockedByOrg}
          onClick={() => void airgap.toggle("topbar")}
          size="compact"
          tone={airgap.enabled ? "secondary" : "primary"}
        >
          {disableLockedByOrg ? <Icon icon={LockIcon} size={12} /> : null}
          {airgap.busy
            ? t(m.toggleBusy)
            : airgap.enabled
              ? t(m.toggleDisable)
              : t(m.toggleEnable)}
        </Button>
      </div>

      {airgap.error ? (
        <div
          className="mt-3 flex items-center justify-between gap-2 rounded-lg border border-(--app-status-danger-border) bg-(--app-status-danger-surface) px-3 py-2 text-xs leading-5 text-(--app-status-danger-text)"
          data-testid="airgap-toggle-error"
          role="alert"
        >
          <span className="min-w-0 flex-1">
            {airgap.error === "AIRGAP_TOGGLE_FAILED"
              ? t(uxr.airgapToggleFailed)
              : airgap.error}
          </span>
          <Button
            data-testid="airgap-toggle-retry"
            disabled={airgap.busy || disableLockedByOrg}
            onClick={() => void airgap.toggle("topbar")}
            size="compact"
            tone="secondary"
            type="button"
          >
            {t(uxr.retryAction)}
          </Button>
        </div>
      ) : null}

      {airgap.hasUnreachableProcess ? (
        <div
          className="mt-3 flex items-start gap-2 rounded-lg border border-[var(--app-status-warning-border)] bg-[var(--app-status-warning-surface)] px-3 py-2 text-xs leading-5 text-[var(--app-status-warning-text)]"
          data-testid="airgap-unreachable-warning"
          role="alert"
        >
          <Icon className="mt-0.5 shrink-0" icon={Alert02Icon} size={14} />
          <span>{t(m.unreachableWarning)}</span>
        </div>
      ) : null}

      {airgap.enabled ? (
        <p className="mt-3 rounded-lg bg-muted/40 px-2.5 py-2 text-[11px] leading-4 text-muted-foreground">
          {t(m.suspendedCompanionNotice)}
        </p>
      ) : null}

      <details
        className="mt-3 rounded-lg border border-border/70 bg-muted/20 px-3 py-2"
        data-testid="airgap-tech-details"
        onToggle={(event) => setDetailsOpen(event.currentTarget.open)}
        open={detailsOpen}
      >
        <summary className="cursor-pointer select-none text-xs font-medium text-muted-foreground transition-colors hover:text-foreground">
          <span>{t(dm.airgapTechDetailsSummary)}</span>
          {hasDegradedProcess ? (
            <span
              className={cn(
                "ml-2 inline-flex shrink-0 items-center gap-1 rounded-full border px-1.5 py-0.5 text-[10px] font-medium",
                WARNING_TONE_CLASSES,
              )}
              data-testid="airgap-degraded-badge"
            >
              <Icon icon={Alert02Icon} size={10} />
              {t(dm.airgapDegradedProcessesBadge, {
                count: degradedProcessCount,
              })}
            </span>
          ) : null}
        </summary>

        <div className="mt-3">
          <p className="text-[11px] font-medium text-muted-foreground">
            {t(m.enforcementHeading)}
          </p>
          <div
            className="mt-1.5 grid grid-cols-2 gap-1.5"
            data-testid="airgap-enforcement-grid"
          >
            {processEntries.map(([name, status]) => (
              <div
                className="flex items-center justify-between gap-1.5 rounded-md border border-border/70 bg-background/60 px-2 py-1.5 text-[11px]"
                key={name}
              >
                <span className="truncate text-foreground/90">{name}</span>
                <span
                  className={cn(
                    "inline-flex shrink-0 items-center gap-1 rounded-full border px-1.5 py-0.5 text-[10px] font-medium",
                    statusToneClasses(status),
                  )}
                >
                  {status === "active" ? (
                    <Icon icon={Tick02Icon} size={10} />
                  ) : null}
                  {statusLabel(status)}
                </span>
              </div>
            ))}
          </div>
        </div>

        <div
          className="mt-3 space-y-2 border-t border-border/70 pt-2.5 text-[11px] leading-4 text-muted-foreground"
          data-testid="airgap-honest-boundary"
        >
          <p className="font-medium text-foreground">{t(m.boundaryHeading)}</p>
          <div>
            <span className="font-medium text-foreground/90">
              {t(m.boundaryEnforcedLabel)}:
            </span>{" "}
            {t(m.boundaryEnforcedBody)}
          </div>
          <div>
            <span className="font-medium text-foreground/90">
              {t(m.boundaryOutsideLabel)}:
            </span>{" "}
            {t(m.boundaryOutsideBody)}
          </div>
        </div>
      </details>

      {!isEveryday ? (
        <div className="mt-3 flex items-center justify-end border-t border-border/70 pt-2.5">
          <button
            className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium text-foreground transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            data-testid="airgap-open-network-activity"
            onClick={() => {
              onClose();
              void navigate(
                `/t/${encodeURIComponent(tenantId)}/settings/system?tab=network`,
              );
            }}
            type="button"
          >
            <span>{t(m.openNetworkActivity)}</span>
            <Icon icon={ArrowRight01Icon} size={13} />
          </button>
        </div>
      ) : null}
    </div>
  );

  return portalTarget ? createPortal(popoverNode, portalTarget) : popoverNode;
}
