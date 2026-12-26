import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";

import {
  advanceCriticalMemoryAlert,
  createInitialCriticalMemoryAlertState,
  snoozeCriticalMemoryAlert,
  type CriticalMemoryAlertState,
} from "./critical-memory-alert-state";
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

interface SharedHealthView {
  readonly health: ResourceHealth | null;
  readonly loaded: boolean;
  readonly alertState: CriticalMemoryAlertState;
  readonly alertNowMs: number;
}

const INITIAL_CRITICAL_ALERT_STATE = createInitialCriticalMemoryAlertState();
const DISABLED_HEALTH_VIEW: SharedHealthView = {
  health: null,
  loaded: true,
  alertState: INITIAL_CRITICAL_ALERT_STATE,
  alertNowMs: 0,
};

interface SharedHealthChannel {
  health: ResourceHealth | null;
  loaded: boolean;
  alertState: CriticalMemoryAlertState;
  alertNowMs: number;
  view: SharedHealthView;
  inFlight: Promise<ResourceHealth | null> | null;
  timer: number | null;
  snoozeTimer: number | null;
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
    const initialAlertState = createInitialCriticalMemoryAlertState();
    channel = {
      health: null,
      loaded: false,
      alertState: initialAlertState,
      alertNowMs: 0,
      view: {
        health: null,
        loaded: false,
        alertState: initialAlertState,
        alertNowMs: 0,
      },
      inFlight: null,
      timer: null,
      snoozeTimer: null,
      visibilityHandler: null,
      subscribers: new Set(),
    };
    sharedHealthChannels.set(api, channel);
  }
  return channel;
}

function updateChannelView(channel: SharedHealthChannel): void {
  channel.view = {
    health: channel.health,
    loaded: channel.loaded,
    alertState: channel.alertState,
    alertNowMs: channel.alertNowMs,
  };
}

function notifyHealthSubscribers(channel: SharedHealthChannel): void {
  updateChannelView(channel);
  for (const listener of channel.subscribers) {
    listener();
  }
}

function clearSnoozeTimer(channel: SharedHealthChannel): void {
  if (channel.snoozeTimer !== null) {
    window.clearTimeout(channel.snoozeTimer);
    channel.snoozeTimer = null;
  }
}

function syncSnoozeTimer(channel: SharedHealthChannel, nowMs: number): void {
  clearSnoozeTimer(channel);
  const until = channel.alertState.snoozedUntilMs;
  if (until === null || typeof window === "undefined") return;
  if (nowMs >= until) {
    channel.alertState = {
      ...channel.alertState,
      snoozedUntilMs: null,
    };
    channel.alertNowMs = nowMs;
    return;
  }
  // A pending sample can resolve after the last subscriber unmounts.
  // The next subscription will rearm the remaining snooze period.
  if (channel.subscribers.size === 0) return;
  const delay = Math.max(0, until - nowMs);
  channel.snoozeTimer = window.setTimeout(() => {
    channel.snoozeTimer = null;
    const now = Date.now();
    channel.alertNowMs = now;
    if (
      channel.alertState.snoozedUntilMs !== null &&
      now >= channel.alertState.snoozedUntilMs
    ) {
      channel.alertState = {
        ...channel.alertState,
        snoozedUntilMs: null,
      };
      notifyHealthSubscribers(channel);
    }
  }, delay);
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
      const nowMs = Date.now();
      channel.health = next;
      channel.alertNowMs = nowMs;
      channel.alertState = advanceCriticalMemoryAlert(
        channel.alertState,
        next,
        nowMs,
      );
      syncSnoozeTimer(channel, nowMs);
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
  const nowMs = Date.now();
  const prevSnoozed = channel.alertState.snoozedUntilMs;
  syncSnoozeTimer(channel, nowMs);
  if (prevSnoozed !== channel.alertState.snoozedUntilMs) {
    notifyHealthSubscribers(channel);
  }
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
  clearSnoozeTimer(channel);
  if (channel.visibilityHandler) {
    document.removeEventListener("visibilitychange", channel.visibilityHandler);
    channel.visibilityHandler = null;
  }
}

const noopSubscribe = () => () => undefined;

export function useResourceHealth(options?: {
  readonly client?: WebDesktopResourcesApi;
  readonly enabled?: boolean;
}) {
  const api = options?.client ?? getDesktopResourcesApi();
  const enabled = (options?.enabled ?? true) && Boolean(api);
  const channel = enabled && api ? getSharedHealthChannel(api) : null;

  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      if (!channel) return noopSubscribe();
      channel.subscribers.add(onStoreChange);
      return () => {
        channel.subscribers.delete(onStoreChange);
      };
    },
    [channel],
  );

  const getSnapshot = useCallback(
    () => (channel ? channel.view : DISABLED_HEALTH_VIEW),
    [channel],
  );

  const view = useSyncExternalStore(
    subscribe,
    getSnapshot,
    () => DISABLED_HEALTH_VIEW,
  );

  const refresh = useCallback(async () => {
    if (!api) return null;
    const targetChannel = getSharedHealthChannel(api);
    return fetchSharedHealth(api, targetChannel, true);
  }, [api]);

  const snoozeCriticalAlert = useCallback(() => {
    if (!api) return;
    const targetChannel = getSharedHealthChannel(api);
    const nowMs = Date.now();
    targetChannel.alertNowMs = nowMs;
    targetChannel.alertState = snoozeCriticalMemoryAlert(
      targetChannel.alertState,
      nowMs,
    );
    syncSnoozeTimer(targetChannel, nowMs);
    notifyHealthSubscribers(targetChannel);
  }, [api]);

  useEffect(() => {
    if (!enabled || !api || !channel) {
      return;
    }
    startSharedHealthChannel(api, channel);

    return () => {
      if (channel.subscribers.size === 0) {
        stopSharedHealthChannel(channel);
      }
    };
  }, [api, channel, enabled]);

  return {
    available: Boolean(api),
    alertNowMs: view.alertNowMs,
    alertState: view.alertState,
    health: view.health,
    loading: enabled && !view.loaded,
    refresh,
    snoozeCriticalAlert,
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
