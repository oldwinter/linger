import { ArrowRight01Icon, Shield01Icon } from "@hugeicons/core-free-icons";
import { QueryClientContext } from "@tanstack/react-query";
import { useContext } from "react";
import { Link } from "react-router";

import { Icon } from "@/components/ui/icon";
import {
  byteLabel,
  offDevice,
  totals,
  useActivity,
} from "@/features/system-monitor/network-activity";
import { Approval } from "@/features/system-monitor/network-activity-shared";
import { networkMessages as nm } from "@/features/system-monitor/network-activity.messages";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import { useOptionalTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { useT } from "@/i18n/use-translation";

import { actionCenterMessages as m } from "./action-center.messages";

/**
 * Compact privacy & network telemetry bridge inside Live Center so users can
 * approve outbound search prompts inline and jump straight to full network
 * telemetry without cluttering the primary Activity stream.
 */
export function LiveCenterNetworkStrip({
  alwaysShow = false,
  onNavigate,
  tenantId,
}: {
  alwaysShow?: boolean;
  onNavigate?: () => void;
  tenantId: string;
}) {
  const runtime = useOptionalTeamHubRuntime();
  const queryClient = useContext(QueryClientContext);
  if (
    !runtime ||
    !queryClient ||
    typeof runtime.client.api?.GET !== "function"
  ) {
    return null;
  }
  return (
    <LiveCenterNetworkStripConnected
      alwaysShow={alwaysShow}
      client={runtime.client}
      onNavigate={onNavigate}
      tenantId={tenantId}
    />
  );
}

function LiveCenterNetworkStripConnected({
  alwaysShow,
  client,
  onNavigate,
  tenantId,
}: {
  alwaysShow: boolean;
  client: TeamHubClient;
  onNavigate?: () => void;
  tenantId: string;
}) {
  const t = useT();
  const activity = useActivity(client, tenantId);
  const data = activity.query.data;
  const pending = Array.isArray(data?.server?.pending)
    ? data.server.pending
    : [];
  const offDeviceTotals = totals(
    (Array.isArray(data?.events) ? data.events : []).filter(offDevice),
  );
  const hasTraffic = offDeviceTotals.up > 0 || offDeviceTotals.down > 0;
  const networkPath = `/t/${encodeURIComponent(tenantId)}/settings/system?tab=network`;

  if (!alwaysShow && pending.length === 0) {
    return null;
  }

  return (
    <section
      aria-label={t(m.networkPrivacyTitle)}
      className="flex flex-col gap-2 rounded-xl border border-border/75 bg-app-surface-soft/50 px-3 py-2.5"
      data-testid="live-center-network-strip"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5 text-xs font-medium text-foreground">
          <Icon
            className="shrink-0 text-muted-foreground"
            icon={Shield01Icon}
            size={13}
          />
          <span className="truncate">{t(m.networkPrivacyTitle)}</span>
        </div>
        <Link
          className="inline-flex shrink-0 items-center gap-0.5 text-[11px] font-medium text-muted-foreground transition-colors hover:text-foreground"
          onClick={onNavigate}
          to={networkPath}
        >
          <span>{t(m.networkPrivacyOpen)}</span>
          <Icon icon={ArrowRight01Icon} size={11} />
        </Link>
      </div>

      {pending.length > 0 ? (
        <div className="space-y-1.5">
          {pending.map((request) => (
            <Approval activity={activity} key={request.id} request={request} />
          ))}
        </div>
      ) : (
        <p className="text-[11px] text-muted-foreground">
          {hasTraffic
            ? t(m.networkPrivacyTraffic, {
                received: byteLabel(offDeviceTotals.down),
                sent: byteLabel(offDeviceTotals.up),
              })
            : t(activity.local ? m.networkPrivacyLocalQuiet : nm.remote)}
        </p>
      )}
    </section>
  );
}
