import type { components } from "@linger/wire-contracts/teamhub-public/types";
import { useEffect, useLayoutEffect, useRef } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import { clearActionReceiptNetwork } from "@/features/rooms/chat/action-receipt/action-receipt-store";
import {
  isValidNetworkActivitySnapshot,
  normalizeActivityEvent,
  normalizeNetworkActivitySnapshot,
} from "@/features/teamhub/network-activity-normalize";
import {
  activityPath,
  browserRecords,
  isLocalClient,
  type ActivityEvent,
} from "@/features/teamhub/network-observation";
import { teamHubData, teamHubDone } from "@/features/teamhub/teamhub-api";
import { TeamHubTransportError } from "@/features/teamhub/teamhub-error";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import { isPlainRecord, safeFiniteNumber } from "@/lib/payload-records";

import {
  distinctSamples,
  hasEstimatedBytes,
  inTurn,
  offDevice,
  stoppedBeforeSend,
  type Selection,
} from "./network-activity-scope";

export { inTurn, offDevice, stoppedBeforeSend, type Selection };

type Control = components["schemas"]["NetworkActivityControl"];

interface DesktopSnapshot {
  updates: ActivityEvent[];
  daemon: ActivityEvent[] | null;
}
interface Desktop {
  lingerDesktop?: {
    networkActivity?: (clear: boolean) => Promise<DesktopSnapshot | null>;
  };
}
export function byteLabel(n: number) {
  if (n <= 0) return "—";
  if (n < 1024) return n + " B";
  if (n < 1024 ** 2) return (n / 1024).toFixed(1) + " KiB";
  return (n / 1024 ** 2).toFixed(1) + " MiB";
}
function safeNonNegativeBytes(value: unknown): number {
  const n = safeFiniteNumber(value, 0);
  return n > 0 ? n : 0;
}

function validActivityEvents(
  events: readonly (ActivityEvent | null | undefined)[] | undefined,
): ActivityEvent[] {
  if (!Array.isArray(events)) return [];
  const out: ActivityEvent[] = [];
  for (const raw of events) {
    if (
      !isPlainRecord(raw) ||
      typeof raw.at !== "number" ||
      !Number.isFinite(raw.at)
    ) {
      continue;
    }
    const normalized = normalizeActivityEvent(raw);
    if (normalized) out.push(normalized);
  }
  return out;
}

export function totals(events: ActivityEvent[]) {
  let up = 0,
    down = 0,
    estimate = false;
  for (const event of distinctSamples(validActivityEvents(events))) {
    up += safeNonNegativeBytes(event.sent);
    down += safeNonNegativeBytes(event.received);
    estimate ||= hasEstimatedBytes(event);
  }
  return { up, down, estimate };
}
export function sentLabel(usage: ReturnType<typeof totals>) {
  return (usage.estimate ? "≈ " : "") + byteLabel(usage.up);
}

export function backgroundJob(e: ActivityEvent) {
  return (
    !e.room && !e.turn && (e.source === "update" || e.source === "download")
  );
}
export function activityWindow(
  events: ActivityEvent[],
  at: number,
  selection: Selection,
  turnOnly: boolean,
  outside: boolean,
) {
  // Some collectors retain the intended destination on a pre-dial refusal.
  // It is not evidence of a connection to that peer.
  const all: ActivityEvent[] = [];
  for (const e of validActivityEvents(events)) {
    if (e.at <= at && e.at > at - 60_000) {
      all.push(stoppedBeforeSend(e) ? { ...e, boundary: "blocked" } : e);
    }
  }
  const filtered = all.filter(
    (e) =>
      (!turnOnly || inTurn(e, selection)) &&
      (!outside ||
        offDevice(e) ||
        e.boundary === "unknown" ||
        e.boundary === "proxy"),
  );
  return {
    all,
    filtered,
    global: totals(all.filter(offDevice)),
    rate: totals(filtered.filter((e) => offDevice(e) && e.at > at - 1000)),
  };
}
export function requests(events: ActivityEvent[]) {
  const groups = new Map<string, ActivityEvent>();
  for (const event of distinctSamples(validActivityEvents(events))) {
    const last = groups.get(event.id);
    groups.set(event.id, {
      ...event,
      sent: (last?.sent ?? 0) + safeNonNegativeBytes(event.sent),
      received: (last?.received ?? 0) + safeNonNegativeBytes(event.received),
      estimated: Boolean(last?.estimated || hasEstimatedBytes(event)),
    });
  }
  return [...groups.values()].sort((a, b) => b.at - a.at);
}
export function flowKey(e: ActivityEvent) {
  // A peer alone cannot identify a turn, purpose or background task.
  return JSON.stringify([
    e.room,
    e.turn,
    e.source,
    e.kind,
    e.boundary,
    e.target,
  ]);
}

export function flowGroups(
  events: ActivityEvent[],
  selection: Selection,
  at: number,
) {
  const grouped = new Map<string, ActivityEvent[]>();
  for (const e of events) {
    const key = flowKey(e);
    const group = grouped.get(key);
    if (group) group.push(e);
    else grouped.set(key, [e]);
  }
  return [...grouped]
    .map(([key, samples]) => {
      const event = samples.at(-1)!;
      const current = inTurn(event, selection);
      const active = totals(samples.filter((e) => e.at > at - 1000));
      const usage = totals(samples);
      const priority = current
        ? 0
        : event.source === "update"
          ? 1
          : event.boundary === "blocked"
            ? 2
            : event.boundary !== "local"
              ? 3
              : [
                    "model",
                    "gateway",
                    "unified_gateway",
                    "search",
                    "memory",
                    "media",
                    "download",
                    "attachment",
                    "world_radio",
                    "atlas_video",
                    "citation_favicon",
                  ].includes(event.source)
                ? 4
                : 5;
      return {
        key,
        event,
        current,
        usage,
        active,
        priority,
        samples,
        count: new Set(samples.map((e) => e.id)).size,
      };
    })
    .sort(
      (a, b) =>
        a.priority - b.priority ||
        Number(offDevice(a.event)) - Number(offDevice(b.event)),
    );
}
export type FlowGroup = ReturnType<typeof flowGroups>[number];

export function histogram(events: ActivityEvent[], end: number) {
  const bins = Array.from({ length: 60 }, () => ({ up: 0, down: 0 }));
  for (const e of distinctSamples(validActivityEvents(events))) {
    const bin = bins[59 - Math.floor((end - e.at) / 1000)];
    if (bin && e.boundary !== "blocked") {
      bin.up += safeNonNegativeBytes(e.sent);
      bin.down += safeNonNegativeBytes(e.received);
    }
  }
  return bins;
}
export interface ActivitySnapshot {
  readonly events: ActivityEvent[];
  readonly server:
    | components["schemas"]["NetworkActivitySnapshot"]
    | null
    | undefined;
  readonly interrupted: boolean;
  readonly shell: boolean;
  readonly daemon: boolean;
}

export interface UseActivityOptions {
  /** Polling interval in ms when visible, `false` when idle, or a predicate on the latest snapshot. */
  readonly pollIntervalMs?:
    | number
    | false
    | ((snapshot: ActivitySnapshot | undefined) => number | false);
}

function sameEventSlice(
  left: readonly ActivityEvent[],
  right: readonly ActivityEvent[],
): boolean {
  if (left === right) return true;
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    const a = left[i];
    const b = right[i];
    if (
      !a ||
      !b ||
      a.id !== b.id ||
      a.at !== b.at ||
      a.sent !== b.sent ||
      a.received !== b.received ||
      a.state !== b.state ||
      a.boundary !== b.boundary ||
      a.estimated !== b.estimated ||
      a.reason !== b.reason ||
      a.kind !== b.kind ||
      a.source !== b.source ||
      a.target !== b.target ||
      a.room !== b.room ||
      a.turn !== b.turn
    ) {
      return false;
    }
  }
  return true;
}

// All observers share a query cache, but each can have its own disconnect
// fallback. A late snapshot must not repopulate records after a manual clear.
const clearedThrough = new WeakMap<ReturnType<typeof useQueryClient>, number>();

export function useActivity(
  client: TeamHubClient,
  tenantId: string,
  options?: UseActivityOptions,
) {
  const cache = useQueryClient();
  const local = isLocalClient(client.api);
  const rawDesktop = (window as Desktop).lingerDesktop?.networkActivity;
  const desktop = typeof rawDesktop === "function" ? rawDesktop : undefined;
  const queryKey = ["network-activity", tenantId, local] as const;
  const pollIntervalOption = options?.pollIntervalMs ?? 1000;
  const pollIntervalRef = useRef(pollIntervalOption);
  useLayoutEffect(() => {
    pollIntervalRef.current = pollIntervalOption;
  }, [pollIntervalOption]);
  const visibilityRefreshEnabled = pollIntervalOption !== false;
  // Preserve only prior observations through a transient disconnect. A
  // rejected session or a different client must never inherit a snapshot.
  const previous = useRef<{
    client: TeamHubClient;
    tenantId: string;
    browser: ActivityEvent[];
    server: ActivityEvent[];
    daemon: ActivityEvent[];
    updates: ActivityEvent[];
    mergedEvents: ActivityEvent[];
  } | null>(null);
  const query = useQuery<ActivitySnapshot>({
    queryKey,
    refetchInterval: (activeQuery) => {
      if (
        typeof document !== "undefined" &&
        (document.hidden || document.visibilityState === "hidden")
      ) {
        return false;
      }
      if (typeof pollIntervalOption === "function") {
        return pollIntervalOption(activeQuery.state.data);
      }
      return pollIntervalOption;
    },
    refetchIntervalInBackground: false,
    retry: false,
    gcTime: 0,
    queryFn: async ({ signal }) => {
      const [rawServer, rawShell] = await Promise.all([
        local
          ? teamHubData(client.api.GET(activityPath, { signal })).catch(
              (err: unknown) =>
                err instanceof TeamHubTransportError ? undefined : null,
            )
          : null,
        local && desktop ? desktop(false).catch(() => null) : null,
      ]);
      signal.throwIfAborted();
      const server = isValidNetworkActivitySnapshot(rawServer)
        ? normalizeNetworkActivitySnapshot(rawServer)
        : rawServer === undefined
          ? undefined
          : null;
      const shell = isPlainRecord(rawShell)
        ? (rawShell as unknown as DesktopSnapshot)
        : null;
      const last = previous.current;
      const prior =
        last?.client === client && last.tenantId === tenantId && server !== null
          ? last
          : null;
      const cleared = clearedThrough.get(cache);
      const cutoff = Math.max(Date.now() - 900_000, cleared ?? 0);
      const current = (events: ActivityEvent[] | undefined) => {
        const valid = validActivityEvents(events);
        return cleared === undefined
          ? valid
          : valid.filter((e) => e.at > cleared);
      };
      const keep = (events: ActivityEvent[] | undefined) =>
        validActivityEvents(events).filter((e) => e.at > cutoff);
      const nextBrowser = current(browserRecords());
      const nextServer = Array.isArray(server?.events)
        ? current(server.events)
        : keep(prior?.server);
      const nextUpdates =
        server === null
          ? []
          : Array.isArray(shell?.updates)
            ? current(shell.updates)
            : keep(prior?.updates);
      const nextDaemon =
        server === null
          ? []
          : Array.isArray(shell?.daemon)
            ? current(shell.daemon)
            : keep(prior?.daemon);
      const eventsUnchanged =
        prior !== null &&
        sameEventSlice(prior.browser, nextBrowser) &&
        sameEventSlice(prior.server, nextServer) &&
        sameEventSlice(prior.updates, nextUpdates) &&
        sameEventSlice(prior.daemon, nextDaemon);
      const events = eventsUnchanged
        ? prior.mergedEvents
        : [...nextBrowser, ...nextServer, ...nextUpdates, ...nextDaemon]
            .sort((a, b) => a.at - b.at)
            .slice(-2000);
      previous.current = {
        client,
        tenantId,
        browser: nextBrowser,
        server: nextServer,
        updates: nextUpdates,
        daemon: nextDaemon,
        mergedEvents: events,
      };
      return {
        events,
        server:
          server && cleared !== undefined
            ? { ...server, events: nextServer }
            : server,
        interrupted:
          local &&
          (!server || Boolean(desktop && !Array.isArray(shell?.daemon))),
        shell: Boolean(server && shell),
        daemon: Boolean(server && Array.isArray(shell?.daemon)),
      };
    },
  });
  useEffect(() => {
    if (typeof document === "undefined" || !visibilityRefreshEnabled) return;
    const onVisibilityChange = () => {
      if (document.hidden || document.visibilityState === "hidden") return;
      if (pollIntervalRef.current === false) return;
      // Always refresh once when returning to a visible tab so idle rooms pick
      // up newly arriving server.pending approvals even if the cached snapshot
      // had none.
      void cache.invalidateQueries({ queryKey });
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- queryKey fields are listed directly
  }, [cache, local, tenantId, visibilityRefreshEnabled]);
  const control = useMutation({
    mutationFn: async (input: Control) => {
      if (input.action === "clear") {
        const activityQueries = { queryKey: ["network-activity"] };
        clearedThrough.set(cache, Date.now());
        await cache.cancelQueries(activityQueries);
        cache.setQueriesData<ActivitySnapshot>(
          activityQueries,
          (data) =>
            data && {
              ...data,
              events: [],
              server: data.server && { ...data.server, events: [] },
            },
        );
        clearActionReceiptNetwork();
        previous.current = null;
        browserRecords(true);
        const clearShell = local && desktop ? desktop(true) : null;
        const clearServer = local
          ? teamHubDone(client.api.POST(activityPath, { body: input }))
          : null;
        const [cleared] = await Promise.all([clearShell, clearServer]);
        if (clearShell && !cleared?.daemon)
          throw new Error("Incomplete device clear");
        return;
      }
      if (local)
        await teamHubDone(client.api.POST(activityPath, { body: input }));
    },
    onSettled: () => cache.invalidateQueries({ queryKey }),
  });
  return { query, control, local, observedAt: query.dataUpdatedAt };
}
export type Activity = ReturnType<typeof useActivity>;
