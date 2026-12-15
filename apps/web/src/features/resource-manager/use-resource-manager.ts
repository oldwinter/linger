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

interface SharedHealthChannel {
  health: ResourceHealth | null;
  loaded: boolean;
  inFlight: Promise<ResourceHealth | null> | null;
  timer: number | null;
  visibilityHandler: (() => void) | null;
  readonly subscribers: Set<() => void>;
}

const sharedHealthChannels = new WeakMap<
  WebDesktopResourcesApi,
  SharedHealthChannel
>();

function getSharedHealthChannel(
  api: WebDesktopResourcesApi,
): SharedHealthChannel {
  let channel = sharedHealthChannels.get(api);
  if (!channel) {
    channel = {
      health: null,
      loaded: false,
      inFlight: null,
      timer: null,
      visibilityHandler: null,
      subscribers: new Set(),
    };
    sharedHealthChannels.set(api, channel);
  }
  return channel;
}

function notifyHealthSubscribers(channel: SharedHealthChannel): void {
  for (const listener of channel.subscribers) {
    listener();
  }
}

function fetchSharedHealth(
  api: WebDesktopResourcesApi,
  channel: SharedHealthChannel,
  force: boolean,
): Promise<ResourceHealth | null> {
  if (!force && !isDocumentVisible()) {
    return Promise.resolve(channel.health);
  }
  if (channel.inFlight) {
    return channel.inFlight;
  }
  const promise = api
    .getHealth()
    .then((next) => {
      channel.health = next;
      channel.loaded = true;
      notifyHealthSubscribers(channel);
      return next;
    })
    .catch(() => {
      channel.loaded = true;
      notifyHealthSubscribers(channel);
      return null;
    })
    .finally(() => {
      channel.inFlight = null;
    });
  channel.inFlight = promise;
  return promise;
}

function startSharedHealthChannel(
  api: WebDesktopResourcesApi,
  channel: SharedHealthChannel,
): void {
  if (channel.timer !== null) return;
  void fetchSharedHealth(api, channel, false);
  channel.timer = window.setInterval(() => {
    void fetchSharedHealth(api, channel, false);
  }, HEALTH_POLL_INTERVAL_MS);
  const onVisibility = () => {
    if (isDocumentVisible()) {
      void fetchSharedHealth(api, channel, false);
    }
  };
  channel.visibilityHandler = onVisibility;
  document.addEventListener("visibilitychange", onVisibility);
}

function stopSharedHealthChannel(channel: SharedHealthChannel): void {
  if (channel.timer !== null) {
    window.clearInterval(channel.timer);
    channel.timer = null;
  }
  if (channel.visibilityHandler) {
    document.removeEventListener("visibilitychange", channel.visibilityHandler);
    channel.visibilityHandler = null;
  }
}

export function useResourceHealth(options?: {
  readonly client?: WebDesktopResourcesApi;
  readonly enabled?: boolean;
}) {
  const api = options?.client ?? getDesktopResourcesApi();
  const enabled = (options?.enabled ?? true) && Boolean(api);
  const initialChannel = api ? getSharedHealthChannel(api) : null;
  const [health, setHealth] = useState<ResourceHealth | null>(
    () => initialChannel?.health ?? null,
  );
  const [loading, setLoading] = useState<boolean>(
    () => enabled && !(initialChannel?.loaded ?? false),
  );

  const refresh = useCallback(async () => {
    if (!api) return null;
    const channel = getSharedHealthChannel(api);
    const next = await fetchSharedHealth(api, channel, true);
    setHealth(channel.health);
    setLoading(false);
    return next;
  }, [api]);

  useEffect(() => {
    if (!enabled || !api) {
      setLoading(false);
      return;
    }
    const channel = getSharedHealthChannel(api);
    const sync = () => {
      setHealth(channel.health);
      if (channel.loaded) {
        setLoading(false);
      }
    };
    channel.subscribers.add(sync);
    sync();
    startSharedHealthChannel(api, channel);

    return () => {
      channel.subscribers.delete(sync);
      if (channel.subscribers.size === 0) {
        stopSharedHealthChannel(channel);
      }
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
          messageKey: "action_failed",
        };
      }
      setBusyKey(key ?? request.action);
      try {
        const res = await api.runAction(request);
        await refresh();
        return res;
      } catch (err) {
        return {
          ok: false,
          action: request.action,
          affectedCount: 0,
          reclaimedBytesEstimate: 0,
          errorCode: "IPC_ERROR",
          messageKey: "action_failed",
          message: err instanceof Error ? err.message : undefined,
        };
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
      } catch (err) {
        return {
          ok: false,
          code: "EXPORT_FAILED",
          message: err instanceof Error ? err.message : undefined,
        };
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
