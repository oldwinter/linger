import { keepPreviousData, useQuery } from "@tanstack/react-query";

import { teamHubData } from "@/features/teamhub/teamhub-api";
import {
  isLocalClient,
  type ActivityEvent,
} from "@/features/teamhub/network-observation";
import { useOptionalTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import {
  normalizeWrappedSummary,
  type WrappedLocalDaemonTelemetry,
  type WrappedPeriod,
  type WrappedSummary,
} from "./wrapped-model";

interface DesktopWrappedBridge {
  readonly networkActivity?: (clear: boolean) => Promise<{
    readonly updates: ActivityEvent[];
    readonly daemon: ActivityEvent[] | null;
  } | null>;
}

interface WindowWithDesktopBridge extends Window {
  readonly lingerDesktop?: DesktopWrappedBridge;
}

export function wrappedSummaryQueryKey(
  tenantId: string,
  period: WrappedPeriod,
  year: number,
  tzOffsetMinutes: number,
) {
  return [
    "wrapped-lingerx",
    "summary",
    tenantId,
    { period, year, tzOffsetMinutes },
  ] as const;
}

export function useWrappedSummaryQuery({
  tenantId,
  period,
  year,
  tzOffsetMinutes,
  enabled = true,
}: {
  readonly tenantId: string;
  readonly period: WrappedPeriod;
  readonly year: number;
  readonly tzOffsetMinutes: number;
  readonly enabled?: boolean;
}) {
  const runtime = useOptionalTeamHubRuntime();
  return useQuery<WrappedSummary>({
    queryKey: wrappedSummaryQueryKey(tenantId, period, year, tzOffsetMinutes),
    enabled: Boolean(enabled && runtime && tenantId),
    placeholderData: keepPreviousData,
    staleTime: 60_000,
    queryFn: async () => {
      if (!runtime) {
        return normalizeWrappedSummary(undefined, year, period);
      }
      const data = await teamHubData(
        runtime.client.api.GET("/v0/tenants/{tenantId}/wrapped", {
          params: {
            path: { tenantId },
            query: {
              period,
              year,
              tzOffsetMinutes,
            },
          },
        }),
      );
      return normalizeWrappedSummary(data, year, period);
    },
  });
}

function isOffDeviceBoundary(boundary: string | undefined): boolean {
  return boundary === "internet" || boundary === "lan";
}

/**
 * Safely probes local-daemon air-gap & network transparency telemetry when running
 * against a local TeamHub or Desktop shell. Silently resolves to null on remote/Web-only sessions.
 */
export function useWrappedLocalTelemetryQuery(
  tenantId: string,
  enabled = true,
) {
  const runtime = useOptionalTeamHubRuntime();
  const local = Boolean(runtime && isLocalClient(runtime.client.api));

  return useQuery<WrappedLocalDaemonTelemetry | null>({
    queryKey: ["wrapped-lingerx", "local-telemetry", tenantId, local] as const,
    enabled: Boolean(enabled && runtime && tenantId && local),
    retry: false,
    staleTime: 60_000,
    queryFn: async () => {
      if (!runtime) return null;

      let airGapped = false;
      let reachable = false;
      try {
        const airgap = await teamHubData(
          runtime.client.api.GET("/v0/local/airgap"),
        );
        if (airgap && typeof airgap.enabled === "boolean") {
          airGapped = airgap.enabled;
          reachable = true;
        }
      } catch {
        // Optional endpoint; ignore when unavailable.
      }

      const events: ActivityEvent[] = [];
      try {
        const net = await teamHubData(
          runtime.client.api.GET("/v0/local/network-activity"),
        );
        if (net && Array.isArray(net.events)) {
          events.push(...(net.events as ActivityEvent[]));
          reachable = true;
        }
      } catch {
        // Optional endpoint; ignore when unavailable.
      }

      if (typeof window !== "undefined") {
        const desktop = (window as WindowWithDesktopBridge).lingerDesktop;
        if (desktop?.networkActivity) {
          try {
            const snap = await desktop.networkActivity(false);
            if (snap) {
              if (Array.isArray(snap.daemon)) {
                events.push(...snap.daemon);
                reachable = true;
              }
              if (Array.isArray(snap.updates)) {
                events.push(...snap.updates);
              }
            }
          } catch {
            // Optional desktop bridge.
          }
        }
      }

      if (!reachable) return null;

      let localCount = 0;
      let offDeviceCount = 0;
      for (const evt of events) {
        if (isOffDeviceBoundary(evt.boundary)) {
          offDeviceCount++;
        } else {
          localCount++;
        }
      }

      return {
        reachable: true,
        airGapped,
        localRequestCount: localCount,
        offDeviceRequestCount: offDeviceCount,
        zeroEgressObserved: offDeviceCount === 0,
      };
    },
  });
}
