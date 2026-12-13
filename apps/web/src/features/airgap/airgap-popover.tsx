import {
  Alert02Icon,
  ArrowRight01Icon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import LockIcon from "@hugeicons/core-free-icons/LockIcon";
import Shield01Icon from "@hugeicons/core-free-icons/Shield01Icon";
import { useNavigate } from "react-router";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";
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

export default function AirgapPopover({
  onClose,
  popoverId,
  tenantId,
}: {
  readonly onClose: () => void;
  readonly popoverId: string;
  readonly tenantId: string;
}) {
  const t = useT();
  const navigate = useNavigate();
  const airgap = useAirgap();
  const disableLockedByOrg = airgap.orgPolicyLocked && airgap.enabled;

  const statusLabel = (status: AirgapEnforcementStatus) =>
    status === "active"
      ? t(m.enforcementActive)
      : status === "unreachable"
        ? t(m.enforcementUnreachable)
        : t(m.enforcementInactive);

  return (
    <div
      aria-label={t(m.modeName)}
      className="absolute top-full right-0 z-50 mt-2 w-[420px] max-w-[calc(100vw-1.5rem)] rounded-xl border border-border bg-card p-4 text-foreground shadow-lg"
      data-testid="airgap-popover"
      id={popoverId}
      role="dialog"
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

      <div className="mt-3.5">
        <p className="text-[11px] font-medium text-muted-foreground">
          {t(m.enforcementHeading)}
        </p>
        <div className="mt-1.5 grid grid-cols-2 gap-1.5">
          {(
            [
              ...(airgap.enforcement.desktop
                ? [[t(m.processDesktop), airgap.enforcement.desktop] as const]
                : []),
              ...(airgap.enforcement.daemon
                ? [[t(m.processDaemon), airgap.enforcement.daemon] as const]
                : []),
              [t(m.processTeamHub), airgap.enforcement.teamhub] as const,
              [
                t(m.processNodeServices),
                airgap.enforcement.nodeServices,
              ] as const,
            ] as const
          ).map(([name, status]) => (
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

      {airgap.enabled ? (
        <p className="mt-3 rounded-lg bg-muted/40 px-2.5 py-2 text-[11px] leading-4 text-muted-foreground">
          {t(m.suspendedCompanionNotice)}
        </p>
      ) : null}

      <div
        className="mt-3.5 space-y-2 border-t border-border/70 pt-3 text-[11px] leading-4 text-muted-foreground"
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

      <div className="mt-3 flex items-center justify-end border-t border-border/70 pt-2.5">
        <button
          className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium text-foreground transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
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
    </div>
  );
}
