import { useCallback, useEffect, useRef, useState } from "react";
import type { components } from "@linger/wire-contracts/teamhub-public/types";

import { teamHubData, type TeamHubApi } from "@/features/teamhub/teamhub-api";
import { TeamHubError } from "@/features/teamhub/teamhub-error";

import {
  areSidebarOrganizationsEqual,
  isDefaultSidebarOrganization,
  normalizeSidebarOrganization,
  readRoomSidebarOrganization,
  subscribeRoomSidebarOrganization,
  writeRoomSidebarOrganization,
  type RoomSidebarOrganization,
} from "./sidebar-organization-storage";

export type WireRoomSidebarOrganization =
  components["schemas"]["RoomSidebarOrganization"];
export type WireRoomSidebarOrganizationState =
  components["schemas"]["RoomSidebarOrganizationState"];

export const SIDEBAR_ORGANIZATION_SYNC_DEBOUNCE_MS = 400;

const sidebarInvalidationListeners = new Set<
  (tenantId: string | undefined) => void
>();

/** Notifies mounted sidebar-organization hooks to refetch from TeamHub. */
export function notifySidebarOrganizationInvalidated(tenantId?: string): void {
  for (const listener of sidebarInvalidationListeners) {
    listener(tenantId);
  }
}

function subscribeSidebarOrganizationInvalidation(
  listener: (tenantId: string | undefined) => void,
): () => void {
  sidebarInvalidationListeners.add(listener);
  return () => {
    sidebarInvalidationListeners.delete(listener);
  };
}

/** Converts the snake_case TeamHub wire payload into normalized client state. */
export function fromWireSidebarOrganization(
  raw: WireRoomSidebarOrganization | undefined | null,
): RoomSidebarOrganization {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return normalizeSidebarOrganization(undefined);
  }
  return normalizeSidebarOrganization({
    collapsedSections: raw.collapsed_sections,
    customSections: Array.isArray(raw.custom_sections)
      ? raw.custom_sections
          .filter(
            (section): section is NonNullable<typeof section> =>
              Boolean(section) &&
              typeof section === "object" &&
              !Array.isArray(section),
          )
          .map((section) => ({
            id: section.id,
            name: section.name,
            roomIds: section.room_ids,
          }))
      : [],
    manualOrder: raw.manual_order,
    pinnedOrder: raw.pinned_order,
    sortMode: raw.sort_mode,
  });
}

/** Converts normalized client state into the snake_case TeamHub wire payload. */
export function toWireSidebarOrganization(
  organization: RoomSidebarOrganization,
): WireRoomSidebarOrganization {
  const normalized = normalizeSidebarOrganization(organization);
  return {
    collapsed_sections: { ...normalized.collapsedSections },
    custom_sections: normalized.customSections.map((section) => ({
      id: section.id,
      name: section.name,
      room_ids: [...section.roomIds],
    })),
    manual_order: [...normalized.manualOrder],
    pinned_order: [...normalized.pinnedOrder],
    sort_mode: normalized.sortMode,
  };
}

function isUnsupportedCloudSyncError(error: unknown): boolean {
  if (error instanceof TeamHubError) {
    return error.status === 404 || error.status === 501;
  }
  if (error && typeof error === "object" && "status" in error) {
    const status = (error as { status?: unknown }).status;
    return status === 404 || status === 501;
  }
  return false;
}

export interface SidebarOrganizationSyncClient {
  api?: Pick<TeamHubApi, "GET" | "PUT">;
}

export interface UseSyncedRoomSidebarOrganizationOptions {
  accountId: string | undefined;
  client?: SidebarOrganizationSyncClient | null;
  debounceMs?: number;
  tenantId: string | undefined;
}

/**
 * Local-first sidebar organization state backed by instant browser-cache
 * rendering and silent cross-device cloud sync via TeamHub.
 *
 * - Renders synchronously from the local preference store with zero first-paint flicker.
 * - Hydrates asynchronously from GET /v0/tenants/:tenantId/sidebar-organization
 *   unless the user has already edited locally during the fetch.
 * - Losslessly migrates existing browser preferences on first connect when
 *   the server has no saved record yet (updated_at == null).
 * - Optimistically applies local edits, debounces PUT uploads, and guards
 *   against out-of-order responses with a monotonic edit version counter.
 * - Silently degrades to local-only mode when offline or talking to an older
 *   server (404 / 501).
 */
export function useSyncedRoomSidebarOrganization({
  accountId,
  client,
  debounceMs = SIDEBAR_ORGANIZATION_SYNC_DEBOUNCE_MS,
  tenantId,
}: UseSyncedRoomSidebarOrganizationOptions): [
  RoomSidebarOrganization,
  (
    updater:
      | RoomSidebarOrganization
      | ((current: RoomSidebarOrganization) => RoomSidebarOrganization),
  ) => void,
] {
  const [state, setState] = useState<{
    accountId: string | undefined;
    value: RoomSidebarOrganization;
  }>(() => ({
    accountId,
    value: readRoomSidebarOrganization(accountId),
  }));
  const currentValue =
    state.accountId === accountId
      ? state.value
      : readRoomSidebarOrganization(accountId);

  const latestRef = useRef<RoomSidebarOrganization>(currentValue);
  const localVersionRef = useRef(0);
  const lastAppliedPutVersionRef = useRef(0);
  const cloudDisabledRef = useRef(false);
  const scopeAbortRef = useRef<AbortController | null>(null);
  const putAbortRef = useRef<AbortController | null>(null);
  const putTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );

  const syncApi =
    accountId &&
    tenantId &&
    typeof client?.api?.GET === "function" &&
    typeof client?.api?.PUT === "function"
      ? client.api
      : undefined;

  const commitPut = useCallback(
    (
      api: Pick<TeamHubApi, "GET" | "PUT">,
      targetAccountId: string,
      targetTenantId: string,
      payload: RoomSidebarOrganization,
      version: number,
      scopeSignal: AbortSignal,
    ) => {
      if (scopeSignal.aborted || cloudDisabledRef.current) return;
      putAbortRef.current?.abort();
      const requestController = new AbortController();
      putAbortRef.current = requestController;
      const onScopeAbort = () => requestController.abort();
      scopeSignal.addEventListener("abort", onScopeAbort, { once: true });

      void teamHubData(
        api.PUT("/v0/tenants/{tenantId}/sidebar-organization", {
          body: { organization: toWireSidebarOrganization(payload) },
          params: { path: { tenantId: targetTenantId } },
          signal: requestController.signal,
        }),
      )
        .then(
          (response) => {
            if (
              scopeSignal.aborted ||
              requestController.signal.aborted ||
              version !== localVersionRef.current ||
              version < lastAppliedPutVersionRef.current
            ) {
              return;
            }
            lastAppliedPutVersionRef.current = version;
            const reconciled = fromWireSidebarOrganization(
              response?.organization,
            );
            if (!areSidebarOrganizationsEqual(latestRef.current, reconciled)) {
              latestRef.current = reconciled;
              setState({ accountId: targetAccountId, value: reconciled });
              writeRoomSidebarOrganization(targetAccountId, reconciled);
            }
          },
          (error: unknown) => {
            if (scopeSignal.aborted || requestController.signal.aborted) return;
            if (isUnsupportedCloudSyncError(error)) {
              cloudDisabledRef.current = true;
            }
          },
        )
        .finally(() => {
          scopeSignal.removeEventListener("abort", onScopeAbort);
          if (putAbortRef.current === requestController) {
            putAbortRef.current = null;
          }
        });
    },
    [],
  );

  useEffect(() => {
    const refresh = () => {
      const next = readRoomSidebarOrganization(accountId);
      const changed = !areSidebarOrganizationsEqual(latestRef.current, next);
      latestRef.current = next;
      setState((current) =>
        current.accountId === accountId && !changed
          ? current
          : { accountId, value: next },
      );
    };
    refresh();
    return subscribeRoomSidebarOrganization(refresh);
  }, [accountId]);

  useEffect(() => {
    if (putTimerRef.current !== undefined) {
      clearTimeout(putTimerRef.current);
      putTimerRef.current = undefined;
    }
    putAbortRef.current?.abort();
    putAbortRef.current = null;
    scopeAbortRef.current?.abort();

    const controller = new AbortController();
    scopeAbortRef.current = controller;
    cloudDisabledRef.current = false;
    localVersionRef.current += 1;
    const mountVersion = localVersionRef.current;
    lastAppliedPutVersionRef.current = mountVersion;

    if (syncApi && accountId && tenantId) {
      void teamHubData(
        syncApi.GET("/v0/tenants/{tenantId}/sidebar-organization", {
          params: { path: { tenantId } },
          signal: controller.signal,
        }),
      ).then(
        (response) => {
          if (
            controller.signal.aborted ||
            localVersionRef.current !== mountVersion
          ) {
            return;
          }
          const hasSavedCloudState =
            typeof response?.updated_at === "string" &&
            response.updated_at.length > 0;
          if (hasSavedCloudState) {
            const remote = fromWireSidebarOrganization(response.organization);
            if (!areSidebarOrganizationsEqual(latestRef.current, remote)) {
              latestRef.current = remote;
              setState({ accountId, value: remote });
              writeRoomSidebarOrganization(accountId, remote);
            }
            return;
          }
          // Server has no saved record yet: migrate existing non-default local
          // preferences once so existing users keep their sidebar layout across devices.
          const local = readRoomSidebarOrganization(accountId);
          if (!isDefaultSidebarOrganization(local)) {
            commitPut(
              syncApi,
              accountId,
              tenantId,
              local,
              mountVersion,
              controller.signal,
            );
          }
        },
        (error: unknown) => {
          if (controller.signal.aborted) return;
          if (isUnsupportedCloudSyncError(error)) {
            cloudDisabledRef.current = true;
          }
        },
      );
    }

    let unsubscribeInvalidation: (() => void) | undefined;
    if (syncApi && accountId && tenantId) {
      unsubscribeInvalidation = subscribeSidebarOrganizationInvalidation(
        (invalidatedTenantId) => {
          if (controller.signal.aborted || cloudDisabledRef.current) return;
          if (
            invalidatedTenantId !== undefined &&
            invalidatedTenantId !== tenantId
          ) {
            return;
          }
          // Never overwrite an in-flight local edit; the user's debounced PUT wins.
          if (
            putTimerRef.current !== undefined ||
            putAbortRef.current !== null
          ) {
            return;
          }
          const refreshVersion = localVersionRef.current;
          void teamHubData(
            syncApi.GET("/v0/tenants/{tenantId}/sidebar-organization", {
              params: { path: { tenantId } },
              signal: controller.signal,
            }),
          ).then(
            (response) => {
              if (
                controller.signal.aborted ||
                localVersionRef.current !== refreshVersion ||
                putTimerRef.current !== undefined ||
                putAbortRef.current !== null
              ) {
                return;
              }
              const hasSavedCloudState =
                typeof response?.updated_at === "string" &&
                response.updated_at.length > 0;
              if (!hasSavedCloudState) return;
              const remote = fromWireSidebarOrganization(response.organization);
              if (!areSidebarOrganizationsEqual(latestRef.current, remote)) {
                latestRef.current = remote;
                setState({ accountId, value: remote });
                writeRoomSidebarOrganization(accountId, remote);
              }
            },
            (error: unknown) => {
              if (controller.signal.aborted) return;
              if (isUnsupportedCloudSyncError(error)) {
                cloudDisabledRef.current = true;
              }
            },
          );
        },
      );
    }

    return () => {
      unsubscribeInvalidation?.();
      if (putTimerRef.current !== undefined) {
        clearTimeout(putTimerRef.current);
        putTimerRef.current = undefined;
      }
      putAbortRef.current?.abort();
      putAbortRef.current = null;
      controller.abort();
      if (scopeAbortRef.current === controller) {
        scopeAbortRef.current = null;
      }
    };
  }, [accountId, commitPut, syncApi, tenantId]);

  const updateOrganization = useCallback(
    (
      updater:
        | RoomSidebarOrganization
        | ((current: RoomSidebarOrganization) => RoomSidebarOrganization),
    ) => {
      const base = latestRef.current;
      const next = normalizeSidebarOrganization(
        typeof updater === "function" ? updater(base) : updater,
      );
      latestRef.current = next;
      setState({ accountId, value: next });
      if (accountId) {
        writeRoomSidebarOrganization(accountId, next);
      }

      const nextVersion = localVersionRef.current + 1;
      localVersionRef.current = nextVersion;

      if (!syncApi || !accountId || !tenantId || cloudDisabledRef.current) {
        return;
      }
      if (putTimerRef.current !== undefined) {
        clearTimeout(putTimerRef.current);
      }
      const scopeSignal = scopeAbortRef.current?.signal;
      if (!scopeSignal || scopeSignal.aborted) return;

      putTimerRef.current = setTimeout(() => {
        putTimerRef.current = undefined;
        if (nextVersion !== localVersionRef.current) return;
        commitPut(
          syncApi,
          accountId,
          tenantId,
          latestRef.current,
          nextVersion,
          scopeSignal,
        );
      }, debounceMs);
    },
    [accountId, commitPut, debounceMs, syncApi, tenantId],
  );

  return [currentValue, updateOrganization];
}
