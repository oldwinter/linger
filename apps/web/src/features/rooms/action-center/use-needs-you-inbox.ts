import {
  QueryClient,
  QueryClientContext,
  useQuery,
} from "@tanstack/react-query";
import { useCallback, useContext, useMemo, useState } from "react";

import { actionHomeFeedQueryKey } from "@/features/action-home/action-home-query-keys";
import { idempotencyHeader, teamHubData } from "@/features/teamhub/teamhub-api";
import { createTeamHubIdempotencyKey } from "@/features/teamhub/teamhub-client";
import { useOptionalTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubNeedsYouInbox,
  TeamHubNeedsYouItemKind,
} from "@/features/teamhub/teamhub-types";

import { needsYouInboxQueryKey } from "./needs-you-query-key";
import {
  EMPTY_NEEDS_YOU_INBOX,
  needsYouInboxCount,
  normalizeNeedsYouInbox,
} from "./normalize-needs-you-inbox";

export {
  EMPTY_NEEDS_YOU_INBOX,
  needsYouInboxCount,
  needsYouInboxQueryKey,
  normalizeNeedsYouInbox,
};

export type SnoozePresetId = "1h" | "later_today" | "tomorrow";

const detachedQueryClient = new QueryClient({
  defaultOptions: { queries: { enabled: false, retry: false } },
});

/** Computes a future UTC RFC 3339 timestamp for one-click snooze presets. */
export function computeSnoozeUntil(
  preset: SnoozePresetId,
  now: Date = new Date(),
): string {
  const target = new Date(now.getTime());
  if (preset === "1h") {
    target.setTime(target.getTime() + 60 * 60 * 1000);
    return target.toISOString();
  }
  if (preset === "later_today") {
    target.setTime(target.getTime() + 3 * 60 * 60 * 1000);
    return target.toISOString();
  }
  target.setDate(target.getDate() + 1);
  target.setHours(9, 0, 0, 0);
  if (target.getTime() <= now.getTime()) {
    target.setTime(now.getTime() + 24 * 60 * 60 * 1000);
  }
  return target.toISOString();
}

export interface NeedsYouInboxController {
  data: TeamHubNeedsYouInbox;
  error: Error | null;
  isAvailable: boolean;
  isLoading: boolean;
  isRefreshing: boolean;
  pendingKeys: ReadonlySet<string>;
  refresh: () => Promise<void>;
  resumeWorkItem: (
    workItemId: string,
    expectedVersion: number,
  ) => Promise<void>;
  sendTerminalReply: (input: {
    address: string;
    computerId: string;
    text: string;
    turn: number;
  }) => Promise<void>;
  snoozeItem: (
    itemKind: TeamHubNeedsYouItemKind,
    itemId: string,
    preset: SnoozePresetId,
  ) => Promise<void>;
  unsnoozeItem: (
    itemKind: TeamHubNeedsYouItemKind,
    itemId: string,
  ) => Promise<void>;
}

/**
 * Fetches and mutates the signed-in Human's unified Needs You / Waiting inbox.
 * Degrades cleanly to an empty snapshot when rendered outside TeamHub providers
 * (such as standalone drawer unit tests).
 */
export function useNeedsYouInbox(
  tenantId: string,
  enabled = true,
): NeedsYouInboxController {
  const runtime = useOptionalTeamHubRuntime();
  const queryClient = useContext(QueryClientContext);
  const connected = Boolean(
    runtime && typeof runtime.client?.api?.GET === "function" && queryClient,
  );
  const [pendingKeys, setPendingKeys] = useState<ReadonlySet<string>>(
    () => new Set(),
  );

  const query = useQuery(
    {
      enabled: Boolean(connected && enabled && tenantId),
      queryFn: async () => {
        if (!runtime) return EMPTY_NEEDS_YOU_INBOX;
        return normalizeNeedsYouInbox(
          await teamHubData(
            runtime.client.api.GET("/v0/tenants/{tenantId}/inbox/needs-you", {
              params: {
                path: { tenantId },
                query: { include_snoozed: true, limit: 100 },
              },
            }),
          ),
        );
      },
      queryKey: needsYouInboxQueryKey(tenantId),
      refetchInterval: 30_000,
      refetchIntervalInBackground: false,
      refetchOnWindowFocus: "always",
      staleTime: 10_000,
    },
    queryClient ?? detachedQueryClient,
  );

  const withPending = useCallback(
    async (key: string, action: () => Promise<void>) => {
      setPendingKeys((current) => {
        const next = new Set(current);
        next.add(key);
        return next;
      });
      try {
        await action();
      } finally {
        setPendingKeys((current) => {
          const next = new Set(current);
          next.delete(key);
          return next;
        });
      }
    },
    [],
  );

  const { refetch } = query;
  const refresh = useCallback(async () => {
    if (!connected) return;
    await refetch();
  }, [connected, refetch]);

  const snoozeItem = useCallback(
    async (
      itemKind: TeamHubNeedsYouItemKind,
      itemId: string,
      preset: SnoozePresetId,
    ) => {
      if (!runtime || !queryClient) return;
      await withPending(`snooze:${itemKind}:${itemId}`, async () => {
        await teamHubData(
          runtime.client.api.POST(
            "/v0/tenants/{tenantId}/inbox/needs-you/snooze",
            {
              body: {
                item_id: itemId,
                item_kind: itemKind,
                snoozed_until: computeSnoozeUntil(preset),
              },
              params: { path: { tenantId } },
            },
          ),
        );
        await Promise.all([
          queryClient.invalidateQueries({
            queryKey: needsYouInboxQueryKey(tenantId),
          }),
          queryClient.invalidateQueries({
            queryKey: actionHomeFeedQueryKey(tenantId),
          }),
          queryClient.invalidateQueries({
            queryKey: ["teamhub", tenantId, "work-items"],
          }),
        ]);
      });
    },
    [queryClient, runtime, tenantId, withPending],
  );

  const unsnoozeItem = useCallback(
    async (itemKind: TeamHubNeedsYouItemKind, itemId: string) => {
      if (!runtime || !queryClient) return;
      await withPending(`unsnooze:${itemKind}:${itemId}`, async () => {
        await teamHubData(
          runtime.client.api.POST(
            "/v0/tenants/{tenantId}/inbox/needs-you/unsnooze",
            {
              body: {
                item_id: itemId,
                item_kind: itemKind,
              },
              params: { path: { tenantId } },
            },
          ),
        );
        await Promise.all([
          queryClient.invalidateQueries({
            queryKey: needsYouInboxQueryKey(tenantId),
          }),
          queryClient.invalidateQueries({
            queryKey: actionHomeFeedQueryKey(tenantId),
          }),
          queryClient.invalidateQueries({
            queryKey: ["teamhub", tenantId, "work-items"],
          }),
        ]);
      });
    },
    [queryClient, runtime, tenantId, withPending],
  );

  const sendTerminalReply = useCallback(
    async (input: {
      address: string;
      computerId: string;
      text: string;
      turn: number;
    }) => {
      if (!runtime || !queryClient) return;
      const key = `terminal:${input.computerId}/${input.address}`;
      await withPending(key, async () => {
        await teamHubData(
          runtime.client.api.POST(
            "/api/v1/computers/{computerId}/herdr-core/terminal/send",
            {
              body: {
                address: input.address,
                if: "blocked",
                text: input.text,
                turn: input.turn,
              },
              params: { path: { computerId: input.computerId } },
            },
          ),
        );
        await Promise.all([
          queryClient.invalidateQueries({
            queryKey: needsYouInboxQueryKey(tenantId),
          }),
          queryClient.invalidateQueries({
            queryKey: actionHomeFeedQueryKey(tenantId),
          }),
        ]);
      });
    },
    [queryClient, runtime, tenantId, withPending],
  );

  const resumeWorkItem = useCallback(
    async (workItemId: string, expectedVersion: number) => {
      if (!runtime || !queryClient) return;
      await withPending(`resume:${workItemId}`, async () => {
        await teamHubData(
          runtime.client.api.POST("/v0/work-items/{workItemId}/transitions", {
            body: {
              expected_version: expectedVersion,
              state: "in_progress",
            },
            params: {
              header: idempotencyHeader(createTeamHubIdempotencyKey()),
              path: { workItemId },
            },
          }),
        );
        await Promise.all([
          queryClient.invalidateQueries({
            queryKey: needsYouInboxQueryKey(tenantId),
          }),
          queryClient.invalidateQueries({
            queryKey: actionHomeFeedQueryKey(tenantId),
          }),
          queryClient.invalidateQueries({
            queryKey: ["teamhub", tenantId, "work-items"],
          }),
        ]);
      });
    },
    [queryClient, runtime, tenantId, withPending],
  );

  const normalizedData = useMemo(
    () =>
      connected ? normalizeNeedsYouInbox(query.data) : EMPTY_NEEDS_YOU_INBOX,
    [connected, query.data],
  );

  return {
    data: normalizedData,
    error: connected && query.error instanceof Error ? query.error : null,
    isAvailable: connected,
    isLoading: connected ? query.isLoading : false,
    isRefreshing: connected ? query.isFetching : false,
    pendingKeys,
    refresh,
    resumeWorkItem,
    sendTerminalReply,
    snoozeItem,
    unsnoozeItem,
  };
}
