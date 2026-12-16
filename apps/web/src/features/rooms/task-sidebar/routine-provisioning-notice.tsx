import { Cancel01Icon } from "@hugeicons/core-free-icons";
import { useSyncExternalStore } from "react";

import { Icon } from "@/components/ui/icon";
import { StatusPill } from "@/components/ui/status-pill";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";

import {
  formatProvisioningProvider,
  formatProvisioningStatus,
} from "./routine-dialog-helpers";
import { routineP2Messages as pm } from "./routine-p2.messages";
import {
  dismissRoutineProvisioningNotice,
  getRoutineProvisioningNoticesSnapshot,
  type RoutineProvisioningNotice,
  subscribeRoutineProvisioningNotices,
} from "./routine-provisioning-store";

function outcomePillTone(status: string): "warning" | "neutral" | "danger" {
  const norm = status.trim().toLowerCase();
  if (norm === "air_gapped_blocked") return "neutral";
  if (norm === "forbidden" || norm === "failed") return "danger";
  return "warning";
}

function RoutineProvisioningNoticeCard({
  notice,
}: {
  readonly notice: RoutineProvisioningNotice;
}) {
  const t = useT();

  return (
    <section
      aria-live="assertive"
      className="pointer-events-auto flex w-full max-w-md flex-col overflow-hidden rounded-xl border border-(--app-status-danger-border) bg-popover text-sm text-foreground shadow-lg"
      data-testid="routine-provisioning-notice"
      role="alert"
    >
      <header className="flex items-start gap-2.5 border-b border-border/70 px-4 py-3">
        <span
          aria-hidden="true"
          className="mt-1.5 size-2 shrink-0 rounded-full bg-destructive"
        />
        <div className="min-w-0 flex-1">
          <p className="text-xs font-semibold leading-4 text-foreground">
            {t(pm.webhookProvisionNoticeHeading, {
              count: notice.items.length,
            })}
          </p>
          {notice.routineName ? (
            <p className="mt-0.5 truncate text-[11px] text-muted-foreground">
              {notice.routineName}
            </p>
          ) : null}
        </div>
        <button
          aria-label={t(commonMessages.close)}
          className="flex size-7 shrink-0 items-center justify-center rounded-md text-app-muted transition-colors hover:bg-app-hover hover:text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus motion-reduce:transition-none"
          data-testid="routine-provisioning-notice-dismiss"
          data-voice-close=""
          onClick={() => dismissRoutineProvisioningNotice(notice.id)}
          title={t(pm.webhookProvisionNoticeDismiss)}
          type="button"
        >
          <Icon icon={Cancel01Icon} size={14} />
        </button>
      </header>

      <ul
        className="workspace-scrollbar flex max-h-64 flex-col divide-y divide-border/60 overflow-y-auto overscroll-contain px-4 py-1"
        data-testid="routine-provisioning-notice-list"
      >
        {notice.items.map((item, idx) => (
          <li
            className="flex flex-col gap-1 py-2.5"
            data-testid={`routine-provisioning-notice-item-${idx}`}
            key={`${item.provider}-${item.target}-${item.status}-${idx}`}
          >
            <div className="flex flex-wrap items-center justify-between gap-1.5">
              <span className="min-w-0 break-all text-xs font-medium text-foreground">
                {formatProvisioningProvider(item.provider, t)}
                {item.target ? ` · ${item.target}` : ""}
              </span>
              <StatusPill tone={outcomePillTone(item.status)}>
                {formatProvisioningStatus(item.status, t)}
              </StatusPill>
            </div>
            {item.hint ? (
              <p className="break-words whitespace-pre-wrap text-[11px] leading-4 text-muted-foreground">
                {item.hint}
              </p>
            ) : null}
          </li>
        ))}
      </ul>
    </section>
  );
}

/**
 * Persistent scrollable host for multi-target webhook provisioning outcomes
 * that require manual action, permission grants, or offline retry. Lives
 * independently from routine list queries until explicitly dismissed.
 */
export function RoutineProvisioningNoticeHost() {
  const notices = useSyncExternalStore(
    subscribeRoutineProvisioningNotices,
    getRoutineProvisioningNoticesSnapshot,
    getRoutineProvisioningNoticesSnapshot,
  );

  if (notices.length === 0) return null;

  return (
    <div
      className="pointer-events-none fixed right-4 bottom-4 z-[205] flex w-full max-w-md flex-col items-end gap-2 max-sm:right-3 max-sm:left-3 max-sm:w-auto max-sm:max-w-none"
      data-testid="routine-provisioning-notice-host"
    >
      {notices.map((notice) => (
        <RoutineProvisioningNoticeCard key={notice.id} notice={notice} />
      ))}
    </div>
  );
}
