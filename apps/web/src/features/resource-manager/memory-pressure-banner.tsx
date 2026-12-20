import {
  Alert02Icon,
  Cancel01Icon,
  CleanIcon,
} from "@hugeicons/core-free-icons";
import { useState } from "react";
import { useLocation, useNavigate } from "react-router";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import {
  formatResourceMemory,
  formatShortGigabytes,
  getDesktopResourcesApi,
  resourceStatusToneClass,
  type WebDesktopResourcesApi,
} from "./resource-manager-client";
import { resourceManagerMessages as m } from "./resource-manager.messages";
import { useResourceHealth } from "./use-resource-manager";

export function MemoryPressureBanner({
  client,
  tenantId,
}: {
  readonly client?: WebDesktopResourcesApi;
  readonly tenantId: string;
}) {
  const t = useT();
  const location = useLocation();
  const navigate = useNavigate();
  const api = client ?? getDesktopResourcesApi();
  const onResourcesView =
    location.pathname.endsWith("/settings/resources") ||
    (location.pathname.endsWith("/settings/system") &&
      new URLSearchParams(location.search).get("tab") === "resources");
  const { available, health, refresh } = useResourceHealth({
    client: api,
    enabled: Boolean(api) && !onResourcesView,
  });
  const [dismissedAt, setDismissedAt] = useState<number>(0);
  const [relieving, setRelieving] = useState(false);
  const [reliefFailed, setReliefFailed] = useState(false);
  const [trackedTenantId, setTrackedTenantId] = useState(tenantId);

  if (trackedTenantId !== tenantId) {
    setTrackedTenantId(tenantId);
    setDismissedAt(0);
    setReliefFailed(false);
  }

  if (onResourcesView || !available || !api || !health) return null;

  const showCritical = health.hostMemoryPressure === "critical";
  const showWarningOrphans =
    health.hostMemoryPressure === "warning" && health.knownOrphanCount > 0;

  if (!showCritical && !showWarningOrphans) return null;
  if (dismissedAt > 0 && health.sampledAtMs <= dismissedAt + 60_000) {
    return null;
  }

  async function handleRelief() {
    if (!api) return;
    setRelieving(true);
    setReliefFailed(false);
    try {
      const res = await api.runAction({ action: "one_click_relief" });
      if (!res.ok) {
        setReliefFailed(true);
      }
      await refresh();
    } catch {
      setReliefFailed(true);
    } finally {
      setRelieving(false);
    }
  }

  return (
    <div
      className={cn(
        "flex shrink-0 flex-wrap items-center justify-between gap-2 border-b px-4 py-2 text-xs",
        resourceStatusToneClass(showCritical ? "danger" : "warning"),
      )}
      data-testid="memory-pressure-banner"
      role="status"
    >
      <div className="flex min-w-0 items-center gap-2">
        <Icon icon={Alert02Icon} size={14} />
        <span className="min-w-0 truncate tabular-nums">
          {reliefFailed
            ? t(m.actionFailed)
            : showCritical
              ? t(m.bannerCriticalText, {
                  used: formatShortGigabytes(health.hostRamUsedBytes),
                  total: formatShortGigabytes(health.hostRamTotalBytes),
                })
              : t(m.bannerOrphanText, {
                  count: health.knownOrphanCount,
                  size: formatResourceMemory(health.knownOrphanBytes),
                })}
        </span>
      </div>
      <div className="flex shrink-0 items-center gap-1.5">
        <Button
          data-voice-risk="never"
          disabled={relieving}
          loading={relieving}
          onClick={() => void handleRelief()}
          size="compact"
          tone="primary"
        >
          <Icon icon={CleanIcon} size={13} />
          {t(m.oneClickRelief)}
        </Button>
        <Button
          onClick={() =>
            void navigate(
              `/t/${encodeURIComponent(tenantId)}/settings/system?tab=resources`,
            )
          }
          size="compact"
          tone="secondary"
        >
          {t(m.popoverViewAll)}
        </Button>
        <button
          aria-label={t(m.bannerDismiss)}
          className="inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded-md opacity-75 hover:opacity-100"
          data-voice-close
          onClick={() => setDismissedAt(health.sampledAtMs)}
          type="button"
        >
          <Icon icon={Cancel01Icon} size={13} />
        </button>
      </div>
    </div>
  );
}

export default MemoryPressureBanner;
