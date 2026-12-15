import { useCallback, useEffect, useRef, useState } from "react";

import {
  DEFAULT_RESOURCE_POLICY,
  getDesktopResourcesApi,
  type ResourceActionRequest,
  type ResourceActionResult,
  type ResourceExportResult,
  type ResourceHealth,
  type ResourcePolicy,
  type ResourceSnapshot,
  type WebDesktopResourcesApi,
} from "./resource-manager-client";

const HEALTH_POLL_INTERVAL_MS = 10_000;
const SNAPSHOT_POLL_INTERVAL_MS = 2_000;

function isDocumentVisible(): boolean {
  if (typeof document === "undefined") return true;
  return document.visibilityState !== "hidden";
}

export function useResourceHealth(options?: {
  readonly client?: WebDesktopResourcesApi;
  readonly enabled?: boolean;
}) {
  const api = options?.client ?? getDesktopResourcesApi();
  const enabled = (options?.enabled ?? true) && Boolean(api);
  const [health, setHealth] = useState<ResourceHealth | null>(null);
  const [loading, setLoading] = useState(enabled);

  const refresh = useCallback(async () => {
    if (!api) return null;
    try {
      const next = await api.getHealth();
      setHealth(next);
      return next;
    } catch {
      return null;
    } finally {
      setLoading(false);
    }
  }, [api]);

  useEffect(() => {
    if (!enabled || !api) {
      setLoading(false);
      return;
    }
    let cancelled = false;
    const poll = async () => {
      if (cancelled || !isDocumentVisible()) return;
      try {
        const next = await api.getHealth();
        if (!cancelled) {
          setHealth(next);
          setLoading(false);
        }
      } catch {
        if (!cancelled) setLoading(false);
      }
    };

    void poll();
    const timer = window.setInterval(() => {
      void poll();
    }, HEALTH_POLL_INTERVAL_MS);

    const onVisibility = () => {
      if (isDocumentVisible()) {
        void poll();
      }
    };
    document.addEventListener("visibilitychange", onVisibility);

    return () => {
      cancelled = true;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [api, enabled]);

  return {
    available: Boolean(api),
    health,
    loading,
    refresh,
  };
}

export function useResourceSnapshot(options?: {
  readonly client?: WebDesktopResourcesApi;
  readonly enabled?: boolean;
  readonly paused?: boolean;
}) {
  const api = options?.client ?? getDesktopResourcesApi();
  const enabled = (options?.enabled ?? true) && Boolean(api);
  const paused = options?.paused ?? false;
  const [snapshot, setSnapshot] = useState<ResourceSnapshot | null>(null);
  const [loading, setLoading] = useState(enabled);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const inFlightRef = useRef(false);

  const refresh = useCallback(async () => {
    if (!api || inFlightRef.current) return null;
    inFlightRef.current = true;
    try {
      const next = await api.getSnapshot();
      setSnapshot(next);
      setError(null);
      return next;
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load resources");
      return null;
    } finally {
      inFlightRef.current = false;
      setLoading(false);
    }
  }, [api]);

  useEffect(() => {
    if (!enabled || !api) {
      setLoading(false);
      return;
    }
    let cancelled = false;
    const poll = async () => {
      if (cancelled || !isDocumentVisible() || inFlightRef.current) return;
      inFlightRef.current = true;
      try {
        const next = await api.getSnapshot();
        if (!cancelled) {
          setSnapshot(next);
          setError(null);
          setLoading(false);
        }
      } catch (err) {
        if (!cancelled) {
          setError(
            err instanceof Error ? err.message : "Failed to load resources",
          );
          setLoading(false);
        }
      } finally {
        inFlightRef.current = false;
      }
    };

    void poll();
    if (paused)
      return () => {
        cancelled = true;
      };

    const timer = window.setInterval(() => {
      void poll();
    }, SNAPSHOT_POLL_INTERVAL_MS);

    const onVisibility = () => {
      if (isDocumentVisible() && !paused) {
        void poll();
      }
    };
    document.addEventListener("visibilitychange", onVisibility);

    return () => {
      cancelled = true;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [api, enabled, paused]);

  const runAction = useCallback(
    async (
      request: ResourceActionRequest,
      key?: string,
    ): Promise<ResourceActionResult> => {
      if (!api) {
        return {
          ok: false,
          action: request.action,
          affectedCount: 0,
          reclaimedBytesEstimate: 0,
          errorCode: "UNAVAILABLE",
        };
      }
      setBusyKey(key ?? request.action);
      try {
        const res = await api.runAction(request);
        await refresh();
        return res;
      } finally {
        setBusyKey(null);
      }
    },
    [api, refresh],
  );

  const savePolicy = useCallback(
    async (policy: ResourcePolicy): Promise<ResourcePolicy> => {
      if (!api) return DEFAULT_RESOURCE_POLICY;
      setBusyKey("policy");
      try {
        const saved = await api.setPolicy(policy);
        await refresh();
        return saved;
      } finally {
        setBusyKey(null);
      }
    },
    [api, refresh],
  );

  const exportSnapshot =
    useCallback(async (): Promise<ResourceExportResult> => {
      if (!api) return { ok: false, code: "EXPORT_FAILED" };
      setBusyKey("export");
      try {
        return await api.exportSnapshot();
      } finally {
        setBusyKey(null);
      }
    }, [api]);

  return {
    available: Boolean(api),
    busyKey,
    error,
    exportSnapshot,
    loading,
    refresh,
    runAction,
    savePolicy,
    snapshot,
  };
}
