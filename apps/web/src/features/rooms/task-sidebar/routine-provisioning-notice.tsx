import { Cancel01Icon } from "@hugeicons/core-free-icons";
import { useLayoutEffect, useSyncExternalStore } from "react";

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
  setRoutineProvisioningScope,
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
      className="pointer-events-auto flex w-full max-w-md shrink-0 flex-col overflow-hidden rounded-xl border border-(--app-status-danger-border) bg-popover text-sm text-foreground shadow-lg"
      data-testid="routine-provisioning-notice"
      role="alert"
    >
      <header className="flex shrink-0 items-start gap-2.5 border-b border-border/70 px-4 py-3">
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
            key={item.targetKey}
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
 * that require manual action, permission grants, or offline retry. Strictly
 * scoped to the authenticated `(accountId, tenantId)` identity and renders
 * nothing when unauthenticated or mismatched.
 */
export function RoutineProvisioningNoticeHost({
  accountId,
  syncScope = true,
  tenantId,
}: {
  readonly accountId?: string | null;
  readonly syncScope?: boolean;
  readonly tenantId?: string | null;
} = {}) {
  const t = useT();
  const cleanAccountId = accountId?.trim() ?? "";
  const cleanTenantId = tenantId?.trim() ?? "";

  useLayoutEffect(() => {
    if (!syncScope) return;
    if (cleanAccountId && cleanTenantId) {
      setRoutineProvisioningScope({
        accountId: cleanAccountId,
        tenantId: cleanTenantId,
      });
    } else {
      setRoutineProvisioningScope(null);
    }
    return () => {
      setRoutineProvisioningScope(null);
    };
  }, [cleanAccountId, cleanTenantId, syncScope]);

  const notices = useSyncExternalStore(
    subscribeRoutineProvisioningNotices,
    getRoutineProvisioningNoticesSnapshot,
    getRoutineProvisioningNoticesSnapshot,
  );

  if (!cleanAccountId || !cleanTenantId) return null;

  const visibleNotices = notices.filter(
    (notice) =>
      notice.accountId === cleanAccountId && notice.tenantId === cleanTenantId,
  );
  if (visibleNotices.length === 0) return null;

  return (
    <div
      aria-label={t(pm.webhookProvisionTitle)}
      className="workspace-scrollbar pointer-events-auto fixed right-4 bottom-4 z-[205] flex max-h-[calc(100vh-2rem)] w-full max-w-md flex-col items-end gap-2 overflow-y-auto overscroll-contain max-sm:right-3 max-sm:left-3 max-sm:max-h-[calc(100vh-1.5rem)] max-sm:w-auto max-sm:max-w-none"
      data-testid="routine-provisioning-notice-host"
      role="region"
    >
      {visibleNotices.map((notice) => (
        <RoutineProvisioningNoticeCard key={notice.id} notice={notice} />
      ))}
    </div>
  );
}
