import { StatusPill } from "@/components/ui/status-pill";
import { useT } from "@/i18n/use-translation";

import type { DeviceInactivityStatus } from "./device-audit-bridge";
import { deviceAuditLingerxMessages as m } from "./device-audit.messages";

export function DeviceInactivityBadge({
  status,
}: {
  readonly status: DeviceInactivityStatus | null | undefined;
}) {
  const t = useT();
  if (!status || !status.warning || status.daysUntilAutoRevoke <= 0) {
    return null;
  }
  return (
    <div
      className="mt-1.5 space-y-1"
      data-testid={`device-inactivity-warning-${status.deviceId}`}
    >
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="tabular-nums">
          <StatusPill tone="warning">
            {t(m.inactivityWarningBadge, {
              days: status.daysUntilAutoRevoke,
            })}
          </StatusPill>
        </span>
      </div>
      <p className="text-[11px] text-muted-foreground">
        {t(m.inactivityWarningHint)}
      </p>
    </div>
  );
}
