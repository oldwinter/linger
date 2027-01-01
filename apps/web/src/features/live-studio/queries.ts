import {
  keepPreviousData,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";

import { usePowerSavingMode } from "@/app/power-saving";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import { TeamHubError } from "@/features/teamhub/teamhub-client";
import type { TeamHubEventSignal } from "@/features/teamhub/event-transport";
import { useOptionalTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";

import type {
  LiveStudioSnapshotResponse,
  LiveStudioTimelapseEvent,
  LiveStudioTimelapseResponse,
  LiveStudioTimelapseSummary,
} from "./types";

const EMPTY_TIMELAPSE_SUMMARY: LiveStudioTimelapseSummary = {
  active_duration_sec: 0,
  completed_work_items: 0,
  local_savings_usd: 0,
  look_around_sweeps: 0,
  merged_prs: 0,
  quota_waits: 0,
  tokens_processed: 0,
};

/**
 * Normalizes a timelapse payload so omitted/null `events` or `summary` fields
 * never crash page or canvas consumers.
 */
export function normalizeLiveStudioTimelapse(
  raw: Partial<LiveStudioTimelapseResponse> | null | undefined,
): LiveStudioTimelapseResponse {
  const source = raw && typeof raw === "object" ? raw : {};
  const rawSummary =
    source.summary && typeof source.summary === "object" ? source.summary : {};
  return {
    ...(source as LiveStudioTimelapseResponse),
    events: Array.isArray(source.events)
      ? source.events.filter(
          (ev): ev is LiveStudioTimelapseEvent =>
            Boolean(ev) && typeof ev === "object",
        )
      : [],
    summary: {
      ...EMPTY_TIMELAPSE_SUMMARY,
      ...rawSummary,
    },
  };
}

const SNAPSHOT_POLL_INTERVAL_MS = 15_000;
const SSE_REFRESH_DEBOUNCE_MS = 350;

export function liveStudioSnapshotQueryKey(tenantId: string) {
  return ["teamhub", tenantId, "live-studio-snapshot"] as const;
}

export function liveStudioTimelapseQueryKey(tenantId: string, redact: boolean) {
  return [
    "teamhub",
    tenantId,
    "live-studio-timelapse",
    redact ? "redacted" : "full",
  ] as const;
}

/** Tracks whether the tab/window is visible so loops and polling pause when hidden. */
export function useDocumentVisibility(): boolean {
  const [visible, setVisible] = useState<boolean>(() =>
    typeof document === "undefined"
      ? true
      : document.visibilityState !== "hidden",
  );

  useEffect(() => {
    if (typeof document === "undefined") return;
    const handleChange = () => {
      setVisible(document.visibilityState !== "hidden");
    };
    document.addEventListener("visibilitychange", handleChange);
    return () => {
      document.removeEventListener("visibilitychange", handleChange);
    };
  }, []);

  return visible;
}

/** Tracks `prefers-reduced-motion: reduce` and Power Saving mode safely across browsers and jsdom. */
export function usePrefersReducedMotion(): boolean {
  const [reduced, setReduced] = useState<boolean>(() => {
    if (
      typeof window === "undefined" ||
      typeof window.matchMedia !== "function"
    ) {
      return false;
    }
    return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  });
  const powerSaving = usePowerSavingMode();

  useEffect(() => {
    if (
      typeof window === "undefined" ||
      typeof window.matchMedia !== "function"
    ) {
      return;
    }
    const media = window.matchMedia("(prefers-reduced-motion: reduce)");
    const handleChange = () => setReduced(media.matches);
    if (typeof media.addEventListener === "function") {
      media.addEventListener("change", handleChange);
      return () => media.removeEventListener("change", handleChange);
    }
    return undefined;
  }, []);

  return reduced || powerSaving;
}

function isStudioRelevantSignal(signal: TeamHubEventSignal): boolean {
  if (signal.type === "stream.resync" || signal.type === "room.resync")
    return true;
  if (signal.type === "room.event") {
    const kind = signal.event.event_type;
    return (
      kind === "agent_run.status_changed" ||
      kind === "card.changed" ||
      kind === "work_item.changed" ||
      kind === "team_md.published" ||
      kind === "room.history.compacted"
    );
  }
  const resource = signal.hint.resource;
  return (
    resource === "room-run-status" ||
    resource === "agents" ||
    resource === "directory" ||
    resource === "work-items" ||
    resource === "herdr-core" ||
    resource === "room"
  );
}

function isStudioRelevantCacheKey(
  queryKey: readonly unknown[],
  tenantId: string,
): boolean {
  if (queryKey[0] !== "teamhub" || queryKey[1] !== tenantId) return false;
  const scope = queryKey[2];
  return (
    scope === "room-activity" ||
    scope === "needs-you-inbox" ||
    scope === "agents" ||
    scope === "work-items"
  );
}

export function isNotImplementedStudioError(error: unknown): boolean {
  return (
    error instanceof TeamHubError &&
    (error.status === 501 || error.status === 404)
  );
}

/**
 * Queries `GET /v0/tenants/{tenantId}/studio/snapshot`, reacts to existing
 * TeamHub SSE and query-cache invalidations (zero new connections), and
 * pauses all refreshes while `document.visibilityState === "hidden"`.
 */
export function useLiveStudioSnapshot(
  tenantId: string,
  visible: boolean,
  active = true,
) {
  const runtime = useOptionalTeamHubRuntime();
  const queryClient = useQueryClient();
  const enabled = Boolean(runtime && tenantId && active);
  const queryKey = liveStudioSnapshotQueryKey(tenantId);

  const query = useQuery<LiveStudioSnapshotResponse>({
    enabled,
    queryFn: async ({ signal }) => {
      if (!runtime) {
        throw new Error("TeamHub runtime is unavailable.");
      }
      return await teamHubData(
        runtime.client.api.GET("/v0/tenants/{tenantId}/studio/snapshot", {
          params: { path: { tenantId } },
          signal,
        }),
      );
    },
    queryKey,
    refetchInterval: visible ? SNAPSHOT_POLL_INTERVAL_MS : false,
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: visible,
    retry: (failureCount, error) =>
      !isNotImplementedStudioError(error) && failureCount < 1,
    staleTime: 4_000,
  });

  const visibleRef = useRef(visible);
  const wasHiddenRef = useRef(!visible);
  const debounceTimerRef = useRef<number | undefined>(undefined);

  useEffect(() => {
    visibleRef.current = visible;
    if (visible && wasHiddenRef.current && enabled) {
      wasHiddenRef.current = false;
      void queryClient.invalidateQueries({
        exact: true,
        queryKey: liveStudioSnapshotQueryKey(tenantId),
      });
    } else if (!visible) {
      wasHiddenRef.current = true;
      if (debounceTimerRef.current !== undefined) {
        window.clearTimeout(debounceTimerRef.current);
        debounceTimerRef.current = undefined;
      }
    }
  }, [enabled, queryClient, tenantId, visible]);

  useEffect(() => {
    if (!enabled || !runtime) return;

    const scheduleRefresh = () => {
      if (!visibleRef.current) return;
      if (debounceTimerRef.current !== undefined) return;
      debounceTimerRef.current = window.setTimeout(() => {
        debounceTimerRef.current = undefined;
        if (!visibleRef.current) return;
        void queryClient.invalidateQueries({
          exact: true,
          queryKey: liveStudioSnapshotQueryKey(tenantId),
        });
      }, SSE_REFRESH_DEBOUNCE_MS);
    };

    const unsubscribeSignals = runtime.events.subscribeSignals((signal) => {
      if (isStudioRelevantSignal(signal)) {
        scheduleRefresh();
      }
    });

    const unsubscribeCache = queryClient.getQueryCache().subscribe((event) => {
      if (event.type !== "updated" || event.action.type !== "success") return;
      if (isStudioRelevantCacheKey(event.query.queryKey, tenantId)) {
        scheduleRefresh();
      }
    });

    return () => {
      unsubscribeSignals();
      unsubscribeCache();
      if (debounceTimerRef.current !== undefined) {
        window.clearTimeout(debounceTimerRef.current);
        debounceTimerRef.current = undefined;
      }
    };
  }, [enabled, queryClient, runtime, tenantId]);

  return {
    ...query,
    unavailable: isNotImplementedStudioError(query.error),
  };
}

/**
 * Queries `GET /v0/tenants/{tenantId}/studio/timelapse` with `redact=true`
 * enforced by default.
 */
export function useLiveStudioTimelapse(tenantId: string, redact = true) {
  const runtime = useOptionalTeamHubRuntime();
  const enabled = Boolean(runtime && tenantId);

  const query = useQuery<LiveStudioTimelapseResponse>({
    enabled,
    queryFn: async ({ signal }) => {
      if (!runtime) {
        throw new Error("TeamHub runtime is unavailable.");
      }
      return normalizeLiveStudioTimelapse(
        await teamHubData(
          runtime.client.api.GET("/v0/tenants/{tenantId}/studio/timelapse", {
            params: {
              path: { tenantId },
              query: { redact },
            },
            signal,
          }),
        ),
      );
    },
    placeholderData: keepPreviousData,
    queryKey: liveStudioTimelapseQueryKey(tenantId, redact),
    refetchOnWindowFocus: false,
    retry: (failureCount, error) =>
      !isNotImplementedStudioError(error) && failureCount < 1,
    staleTime: 30_000,
  });

  return {
    ...query,
    unavailable: isNotImplementedStudioError(query.error),
  };
}

/** Formats a target RFC 3339 reset timestamp into `HH:MM:SS` or `MM:SS` remaining. */
export function formatQuotaCountdown(
  resetAt: string | null | undefined,
  nowMs: number,
): string | null {
  if (!resetAt) return null;
  const targetMs = Date.parse(resetAt);
  if (!Number.isFinite(targetMs)) return null;
  const diffSec = Math.max(0, Math.floor((targetMs - nowMs) / 1_000));
  if (diffSec === 0) return null;
  const hours = Math.floor(diffSec / 3_600);
  const minutes = Math.floor((diffSec % 3_600) / 60);
  const seconds = diffSec % 60;
  const pad = (value: number) => String(value).padStart(2, "0");
  return hours > 0
    ? `${pad(hours)}:${pad(minutes)}:${pad(seconds)}`
    : `${pad(minutes)}:${pad(seconds)}`;
}

/** Breaks active seconds into integer `{ hours, mins }` for the morning banner. */
export function splitActiveDuration(activeDurationSec: number): {
  hours: number;
  mins: number;
} {
  const numeric = Number.isFinite(activeDurationSec) ? activeDurationSec : 0;
  const safe = Math.max(0, Math.floor(numeric));
  const totalMinutes = Math.max(safe > 0 ? 1 : 0, Math.round(safe / 60));
  return {
    hours: Math.floor(totalMinutes / 60),
    mins: totalMinutes % 60,
  };
}
