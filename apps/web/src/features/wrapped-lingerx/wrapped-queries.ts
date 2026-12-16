import { useQuery } from "@tanstack/react-query";

import {
  offDevice,
  requests,
} from "@/features/system-monitor/network-activity";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import {
  isLocalClient,
  type ActivityEvent,
} from "@/features/teamhub/network-observation";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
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
  tz: string | undefined,
  tzOffsetMinutes: number,
) {
  return [
    "wrapped-lingerx",
    "summary",
    tenantId,
    { period, year, tz: tz ?? "", tzOffsetMinutes },
  ] as const;
}

export function useWrappedSummaryQuery({
  tenantId,
  period,
  year,
  tz,
  tzOffsetMinutes,
  enabled = true,
}: {
  readonly tenantId: string;
  readonly period: WrappedPeriod;
  readonly year: number;
  readonly tz?: string;
  readonly tzOffsetMinutes: number;
  readonly enabled?: boolean;
}) {
  const runtime = useOptionalTeamHubRuntime();
  return useQuery<WrappedSummary>({
    queryKey: wrappedSummaryQueryKey(
      tenantId,
      period,
      year,
      tz,
      tzOffsetMinutes,
    ),
    enabled: Boolean(enabled && runtime && tenantId),
    staleTime: 60_000,
    queryFn: async ({ signal }) => {
      if (!runtime) {
        throw new Error("TeamHub runtime is unavailable.");
      }
      const data = await teamHubData(
        runtime.client.api.GET("/v0/tenants/{tenantId}/wrapped", {
          params: {
            path: { tenantId },
            query: {
              period,
              year,
              ...(tz ? { tz } : {}),
              tzOffsetMinutes,
            },
          },
          signal,
        }),
      );
      return normalizeWrappedSummary(data, year, period);
    },
  });
}

export function summarizeLocalDaemonTelemetry({
  airgapKnown,
  airGapped,
  activityAvailable,
  daemonHealthy = true,
  rawEvents,
}: {
  readonly airgapKnown: boolean;
  readonly airGapped: boolean;
  readonly activityAvailable: boolean;
  readonly daemonHealthy?: boolean;
  readonly rawEvents: readonly ActivityEvent[];
}): WrappedLocalDaemonTelemetry | null {
  if (!daemonHealthy) {
    return null;
  }
  if (!airgapKnown && !activityAvailable) {
    return null;
  }

  // Deduplicate/merge by request id using the canonical System Monitor semantics.
  const merged = activityAvailable ? requests([...rawEvents]) : [];

  let localCount = 0;
  let offDeviceCount = 0;
  let unknownOrProxyCount = 0;
  let blockedCount = 0;

  for (const evt of merged) {
    if (evt.boundary === "local") {
      localCount++;
    } else if (offDevice(evt)) {
      offDeviceCount++;
    } else if (evt.boundary === "unknown" || evt.boundary === "proxy") {
      // Never classify unknown or proxy targets as local.
      unknownOrProxyCount++;
    } else if (evt.boundary === "blocked") {
      blockedCount++;
    } else {
      unknownOrProxyCount++;
    }
  }

  const totalObservedRequests = merged.length;
  // Never claim zero external egress unless live activity telemetry succeeded,
  // observed at least one request, and recorded zero external or proxy/unknown targets.
  const zeroEgressObserved =
    activityAvailable &&
    totalObservedRequests > 0 &&
    offDeviceCount === 0 &&
    unknownOrProxyCount === 0;

  return {
    reachable: true,
    daemonHealthy: true,
    airgapKnown,
    airGapped,
    activityAvailable,
    localRequestCount: localCount,
    offDeviceRequestCount: offDeviceCount,
    unknownOrProxyRequestCount: unknownOrProxyCount,
    blockedRequestCount: blockedCount,
    totalObservedRequests,
    zeroEgressObserved,
  };
}

export const LIVE_TELEMETRY_REFETCH_INTERVAL_MS = 10_000;
export const LIVE_TELEMETRY_STALE_AFTER_MS = 30_000;

function stopsTelemetryPolling(error: unknown): boolean {
  return (
    error instanceof TeamHubError && [401, 403, 429].includes(error.status)
  );
}

/**
 * Probes live local-daemon air-gap & network transparency telemetry while Act 3
 * is visible against a local TeamHub or Desktop shell. Refetches on Act 3 entry
 * and polls while visible; throws on total unreachability so Act 3 degrades
 * cleanly instead of displaying a stale snapshot as "Live runtime".
 */
export function useWrappedLocalTelemetryQuery(
  tenantId: string,
  enabled = true,
) {
  const runtime = useOptionalTeamHubRuntime();
  const local = Boolean(runtime && isLocalClient(runtime.client.api));

  return useQuery<WrappedLocalDaemonTelemetry>({
    queryKey: ["wrapped-lingerx", "local-telemetry", tenantId, local] as const,
    enabled: Boolean(enabled && runtime && tenantId && local),
    retry: false,
    staleTime: 0,
    refetchOnMount: "always",
    refetchOnWindowFocus: (query) => !stopsTelemetryPolling(query.state.error),
    refetchOnReconnect: (query) => !stopsTelemetryPolling(query.state.error),
    refetchInterval: (query) =>
      enabled && !stopsTelemetryPolling(query.state.error)
        ? LIVE_TELEMETRY_REFETCH_INTERVAL_MS
        : false,
    refetchIntervalInBackground: false,
    queryFn: async ({ signal }) => {
      if (!runtime) {
        throw new Error("Local runtime unavailable");
      }

      let airgapKnown = false;
      let airGapped = false;
      try {
        const airgap = await teamHubData(
          runtime.client.api.GET("/v0/local/airgap", { signal }),
        );
        if (airgap && typeof airgap.enabled === "boolean") {
          airgapKnown = true;
          airGapped = airgap.enabled;
        }
      } catch (error) {
        signal.throwIfAborted();
        if (stopsTelemetryPolling(error)) throw error;
      }

      const rawEvents: ActivityEvent[] = [];
      let serverActivityOk = false;
      try {
        const net = await teamHubData(
          runtime.client.api.GET("/v0/local/network-activity", { signal }),
        );
        if (net && Array.isArray(net.events)) {
          rawEvents.push(...(net.events as ActivityEvent[]));
          serverActivityOk = true;
        }
      } catch (error) {
        signal.throwIfAborted();
        if (stopsTelemetryPolling(error)) throw error;
      }

      let desktopPresent = false;
      let daemonActivityOk = false;
      if (typeof window !== "undefined") {
        const desktop = (window as WindowWithDesktopBridge).lingerDesktop;
        if (desktop?.networkActivity) {
          desktopPresent = true;
          try {
            const snap = await desktop.networkActivity(false);
            if (snap) {
              if (Array.isArray(snap.daemon)) {
                rawEvents.push(...snap.daemon);
                daemonActivityOk = true;
              }
              if (Array.isArray(snap.updates)) {
                rawEvents.push(...snap.updates);
              }
            }
          } catch {
            // Optional desktop bridge failure leaves daemonActivityOk = false.
          }
        }
      }

      signal.throwIfAborted();

      // On Desktop, validate the local daemon bridge snapshot explicitly so a
      // successful TeamHub /v0/local/airgap 200 never masks a null/failed
      // desktop daemon snapshot as "Live runtime".
      const daemonHealthy = !desktopPresent || daemonActivityOk;
      if (!daemonHealthy) {
        throw new Error("Local desktop daemon telemetry unavailable");
      }

      // On Desktop, require both server and daemon activity snapshots so an
      // interrupted daemon bridge never masquerades as zero external egress.
      const activityAvailable = serverActivityOk && daemonHealthy;

      const summary = summarizeLocalDaemonTelemetry({
        airgapKnown,
        airGapped,
        activityAvailable,
        daemonHealthy,
        rawEvents,
      });
      if (!summary) {
        throw new Error("Local runtime telemetry unreachable");
      }
      return summary;
    },
  });
}
