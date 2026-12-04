import type { PageActivity } from "./event-stream";
import type { TeamHubEventTransport } from "./event-transport";
import type { RunStatusTransport } from "./run-status-transport";
import { createHttpTeamHubClient, type TeamHubClient } from "./teamhub-client";
import type { TeamHubRuntime } from "./teamhub-runtime";
import type { VoiceEventFeed } from "./voice-event-transport";

// TeamHub and the Document Runtime share the page origin; the Vite dev
// server proxies both.
export function createBrowserTeamHubRuntime(): TeamHubRuntime {
  const documentRuntimeUrl = resolveDocumentRuntimeUrl();
  const client = createHttpTeamHubClient();
  const realtimeActivity = createBrowserRealtimeActivity();
  const events = createLazyEventTransport(realtimeActivity);

  return {
    client,
    documentRuntimeUrl,
    voiceEvents: {
      subscribe(input) {
        let disposed = false;
        let feed: VoiceEventFeed | undefined;
        let retry: ReturnType<typeof setTimeout> | undefined;
        const controller = new AbortController();
        let loaded!: (feed: VoiceEventFeed) => void;
        const ready = new Promise<VoiceEventFeed>((resolve) => {
          loaded = resolve;
        });
        const load = () => {
          void import("./voice-event-transport").then(
            ({ createVoiceEventTransport }) => {
              if (disposed) return;
              feed = createVoiceEventTransport({ client }).subscribe(input);
              loaded(feed);
            },
            () => {
              if (disposed) return;
              input.onMode("recovering");
              if (!disposed) {
                retry = setTimeout(() => {
                  retry = undefined;
                  load();
                }, 1_000);
              }
            },
          );
        };
        load();
        return Object.assign(
          () => {
            if (disposed) return;
            disposed = true;
            controller.abort();
            clearTimeout(retry);
            retry = undefined;
            feed?.();
            feed = undefined;
          },
          {
            async catchUp(signal: AbortSignal) {
              signal.throwIfAborted();
              controller.signal.throwIfAborted();
              const combined = AbortSignal.any([controller.signal, signal]);
              let onAbort: (() => void) | undefined;
              const aborted = new Promise<never>((_, reject) => {
                onAbort = () => reject(combined.reason as unknown);
                combined.addEventListener("abort", onAbort, { once: true });
              });
              let active: VoiceEventFeed;
              try {
                active = await Promise.race([ready, aborted]);
              } finally {
                if (onAbort) combined.removeEventListener("abort", onAbort);
              }
              await active.catchUp(signal);
            },
          },
        );
      },
    },
    runStatuses: createLazyRunStatusTransport({ client, events }),
    pageActivity: realtimeActivity,
    events,
  };
}

function createLazyEventTransport(
  pageActivity: PageActivity,
): TeamHubEventTransport {
  let transportPromise: Promise<TeamHubEventTransport> | undefined;
  const loadTransport = () => {
    if (!transportPromise) {
      transportPromise = import("./event-transport")
        .then(({ createTeamHubEventTransport }) =>
          createTeamHubEventTransport({ pageActivity }),
        )
        .catch((error: unknown) => {
          transportPromise = undefined;
          throw error;
        });
    }
    return transportPromise;
  };

  return {
    subscribeRoom(input) {
      let disposed = false;
      let unsubscribe: (() => void) | undefined;
      let retry: ReturnType<typeof setTimeout> | undefined;
      const load = () => {
        void loadTransport().then(
          (transport) => {
            if (disposed) return;
            unsubscribe = transport.subscribeRoom(input);
          },
          (error: unknown) => {
            if (disposed) return;
            input.onStatusChange?.("reconnecting");
            if (disposed) return;
            input.onError?.(
              error instanceof Error ? error : new Error(String(error)),
            );
            if (!disposed) {
              retry = setTimeout(() => {
                retry = undefined;
                load();
              }, 1_000);
            }
          },
        );
      };
      load();
      return () => {
        if (disposed) return;
        disposed = true;
        clearTimeout(retry);
        retry = undefined;
        unsubscribe?.();
        unsubscribe = undefined;
      };
    },
    subscribeSignals(listener) {
      let disposed = false;
      let unsubscribe: (() => void) | undefined;
      let retry: ReturnType<typeof setTimeout> | undefined;
      const load = () => {
        void loadTransport().then(
          (transport) => {
            if (disposed) return;
            unsubscribe = transport.subscribeSignals(listener);
          },
          () => {
            if (!disposed) {
              retry = setTimeout(() => {
                retry = undefined;
                load();
              }, 1_000);
            }
          },
        );
      };
      load();
      return () => {
        if (disposed) return;
        disposed = true;
        clearTimeout(retry);
        retry = undefined;
        unsubscribe?.();
        unsubscribe = undefined;
      };
    },
  };
}

function createLazyRunStatusTransport({
  client,
  events,
}: {
  client: Pick<TeamHubClient, "listRoomRunStatuses">;
  events: Pick<TeamHubEventTransport, "subscribeSignals">;
}): RunStatusTransport {
  let transportPromise: Promise<RunStatusTransport> | undefined;
  const loadTransport = () => {
    if (!transportPromise) {
      transportPromise = import("./run-status-transport")
        .then(({ createRunStatusTransport }) =>
          createRunStatusTransport({ client, events }),
        )
        .catch((error: unknown) => {
          transportPromise = undefined;
          throw error;
        });
    }
    return transportPromise;
  };

  return {
    subscribe(input) {
      let disposed = false;
      let unsubscribe: (() => void) | undefined;
      let retry: ReturnType<typeof setTimeout> | undefined;
      const load = () => {
        void loadTransport().then(
          (transport) => {
            if (disposed) return;
            unsubscribe = transport.subscribe(input);
          },
          (error: unknown) => {
            if (disposed) return;
            input.onError?.(
              error instanceof Error ? error : new Error(String(error)),
            );
            if (!disposed) {
              retry = setTimeout(() => {
                retry = undefined;
                load();
              }, 1_000);
            }
          },
        );
      };
      load();
      return () => {
        if (disposed) return;
        disposed = true;
        clearTimeout(retry);
        retry = undefined;
        unsubscribe?.();
        unsubscribe = undefined;
      };
    },
  };
}

interface RealtimeLockManager {
  request(
    name: string,
    options: { mode: "exclusive"; steal: true },
    callback: () => Promise<void>,
  ): Promise<unknown>;
}

interface RealtimePageAttention {
  isForeground(): boolean;
  subscribe(listener: (foreground: boolean) => void): void;
}

const realtimeActivityLockName = "linger:teamhub-realtime";

export function createBrowserRealtimeActivity({
  attention = browserRealtimePageAttention,
  lockManager = globalThis.navigator?.locks,
}: {
  attention?: RealtimePageAttention;
  lockManager?: RealtimeLockManager;
} = {}): PageActivity {
  const listeners = new Set<(active: boolean) => void>();
  let active = false;
  let generation = 0;
  let releaseLock: (() => void) | undefined;
  let requesting = false;

  const setActive = (next: boolean) => {
    if (next === active) return;
    active = next;
    for (const listener of [...listeners]) listener(active);
  };
  const release = () => {
    generation += 1;
    requesting = false;
    releaseLock?.();
    releaseLock = undefined;
    setActive(false);
  };
  const acquire = () => {
    if (!attention.isForeground() || active || requesting) return;
    if (!lockManager) {
      setActive(true);
      return;
    }
    const currentGeneration = ++generation;
    let releaseCurrentLock: () => void = () => undefined;
    const holding = new Promise<void>((resolve) => {
      releaseCurrentLock = resolve;
    });
    requesting = true;
    void lockManager
      .request(
        realtimeActivityLockName,
        { mode: "exclusive", steal: true },
        async () => {
          if (currentGeneration !== generation) return;
          requesting = false;
          releaseLock = releaseCurrentLock;
          setActive(true);
          await holding;
        },
      )
      .then(
        () => finishRealtimeLock(currentGeneration),
        () => {
          releaseCurrentLock();
          finishRealtimeLock(currentGeneration);
        },
      );
  };
  const finishRealtimeLock = (finishedGeneration: number) => {
    if (finishedGeneration !== generation) return;
    requesting = false;
    releaseLock = undefined;
    setActive(false);
  };

  attention.subscribe((foreground) => {
    if (foreground) acquire();
    else release();
  });
  acquire();

  return {
    isActive: () => active,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

const browserRealtimePageAttention: RealtimePageAttention = {
  isForeground: browserPageIsForeground,
  subscribe(listener) {
    const document = globalThis.document;
    if (!document || !globalThis.addEventListener) return;
    const handleAttention = () => listener(browserPageIsForeground());
    document.addEventListener("visibilitychange", handleAttention);
    globalThis.addEventListener("focus", handleAttention);
    globalThis.addEventListener("pageshow", handleAttention);
    globalThis.addEventListener("pagehide", () => listener(false));
    globalThis.addEventListener("pointerdown", handleAttention);
    globalThis.addEventListener("keydown", handleAttention);
  },
};

function browserPageIsForeground() {
  const document = globalThis.document;
  return document?.visibilityState !== "hidden";
}

export function resolveDocumentRuntimeUrl(
  location = new URL(globalThis.location?.href ?? "http://localhost"),
): string {
  const url = new URL("/document-collaboration", location.origin);
  url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
  return url.toString();
}
