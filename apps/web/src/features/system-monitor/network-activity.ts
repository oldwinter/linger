import type { components } from "@linger/wire-contracts/teamhub-public/types";
import { useRef } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import {
  activityPath,
  browserRecords,
  isLocalClient,
  type ActivityEvent,
} from "@/features/teamhub/network-observation";
import { teamHubData, teamHubDone } from "@/features/teamhub/teamhub-api";
import { TeamHubTransportError } from "@/features/teamhub/teamhub-error";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";

type Control = components["schemas"]["NetworkActivityControl"];

export interface Selection {
  room?: string;
  turn?: string;
}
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
export function totals(events: ActivityEvent[]) {
  let up = 0,
    down = 0,
    estimate = false;
  for (const event of events) {
    up += event.sent;
    down += event.received;
    estimate ||= event.estimated && (event.sent > 0 || event.received > 0);
  }
  return { up, down, estimate };
}
export function offDevice(e: ActivityEvent) {
  return e.boundary === "internet" || e.boundary === "lan";
}
export function inTurn(e: ActivityEvent, selection: Selection) {
  return Boolean(
    selection.room &&
    selection.turn &&
    e.room === selection.room &&
    e.turn === selection.turn,
  );
}
export function activityWindow(
  events: ActivityEvent[],
  at: number,
  selection: Selection,
  turnOnly: boolean,
  outside: boolean,
) {
  const all = events.filter((e) => e.at <= at && e.at > at - 60_000);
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
  for (const event of events) {
    const last = groups.get(event.id);
    groups.set(event.id, {
      ...event,
      sent: (last?.sent ?? 0) + event.sent,
      received: (last?.received ?? 0) + event.received,
      estimated: Boolean(last?.estimated || event.estimated),
    });
  }
  return [...groups.values()].sort((a, b) => b.at - a.at);
}
export function flowGroups(
  events: ActivityEvent[],
  selection: Selection,
  at: number,
) {
  const grouped = new Map<string, ActivityEvent[]>();
  for (const e of events) {
    // Never merge two turns or a background job solely because the peer matches.
    const key = JSON.stringify([
      e.room,
      e.turn,
      e.source,
      e.boundary,
      e.target,
    ]);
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
                    "search",
                    "memory",
                    "media",
                    "download",
                    "attachment",
                    "world_radio",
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
        Number(Boolean(b.active.up || b.active.down)) -
          Number(Boolean(a.active.up || a.active.down)),
    );
}
export type FlowGroup = ReturnType<typeof flowGroups>[number];

export function histogram(events: ActivityEvent[], end: number) {
  const bins = Array.from({ length: 60 }, () => ({ up: 0, down: 0 }));
  for (const e of events) {
    const bin = bins[59 - Math.floor((end - e.at) / 1000)];
    if (bin && e.boundary !== "blocked") {
      bin.up += e.sent;
      bin.down += e.received;
    }
  }
  return bins;
}
export function useActivity(client: TeamHubClient, tenantId: string) {
  const cache = useQueryClient();
  const local = isLocalClient(client.api);
  const desktop = (window as Desktop).lingerDesktop?.networkActivity;
  const queryKey = ["network-activity", tenantId, local] as const;
  // Preserve only prior observations through a transient disconnect. A
  // rejected session or a different client must never inherit a snapshot.
  const previous = useRef<{
    client: TeamHubClient;
    tenantId: string;
    server: ActivityEvent[];
    daemon: ActivityEvent[];
    updates: ActivityEvent[];
  } | null>(null);
  const query = useQuery({
    queryKey,
    refetchInterval: 1000,
    refetchIntervalInBackground: false,
    retry: false,
    gcTime: 0,
    queryFn: async ({ signal }) => {
      const [server, shell] = await Promise.all([
        local
          ? teamHubData(client.api.GET(activityPath, { signal })).catch(
              (err: unknown) =>
                err instanceof TeamHubTransportError ? undefined : null,
            )
          : null,
        local && desktop ? desktop(false).catch(() => null) : null,
      ]);
      signal.throwIfAborted();
      const last = previous.current;
      const prior =
        last?.client === client && last.tenantId === tenantId && server !== null
          ? last
          : null;
      const cutoff = Date.now() - 900_000;
      const keep = (events: ActivityEvent[] | undefined) =>
        events?.filter((e) => e.at > cutoff) ?? [];
      const snapshot = {
        client,
        tenantId,
        server: Array.isArray(server?.events)
          ? server.events
          : keep(prior?.server),
        updates:
          server === null
            ? []
            : Array.isArray(shell?.updates)
              ? shell.updates
              : keep(prior?.updates),
        daemon:
          server === null
            ? []
            : Array.isArray(shell?.daemon)
              ? shell.daemon
              : keep(prior?.daemon),
      };
      previous.current = snapshot;
      const events = [
        ...browserRecords(),
        ...snapshot.server,
        ...snapshot.updates,
        ...snapshot.daemon,
      ]
        .sort((a, b) => a.at - b.at)
        .slice(-2000);
      return {
        events,
        at: Date.now(),
        server,
        interrupted: local && (!server || Boolean(desktop && !shell?.daemon)),
        shell: Boolean(server && shell),
        daemon: Boolean(server && shell?.daemon),
      };
    },
  });
  const control = useMutation({
    mutationFn: async (input: Control) => {
      if (input.action === "clear") {
        await cache.cancelQueries({ queryKey });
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
  return { query, control, local };
}
export type Activity = ReturnType<typeof useActivity>;
