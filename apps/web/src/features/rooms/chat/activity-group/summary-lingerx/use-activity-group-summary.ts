import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
} from "react";

import { registerTeamHubCacheCleaner } from "@/features/rooms/teamhub-cache-cleanup";
import { useOptionalTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { useTranslation } from "@/i18n/use-translation";

import type { ActivityEntry } from "../activity-group-model";
import { isActivityGroupSettled } from "./activity-group-settled";
import {
  getActivitySummaryRuntime,
  loadActivitySummaryRuntime,
  subscribeActivitySummaryRuntime,
  type ActivityGroupSummaryRecord,
} from "./activity-summary-bridge";

const ACTIVE_GROUP_STABILIZATION_MS = 1500;

export interface ActivityGroupSummaryResult {
  /** Localized one-line human summary, or null when not yet ready/unavailable. */
  readonly text: string | null;
  readonly segmentKey: string;
}

function selectLocalizedSummary(
  record: ActivityGroupSummaryRecord | undefined,
  language: string,
): string | null {
  if (!record) return null;
  const isChinese = language.toLowerCase().startsWith("zh");
  const primary = isChinese ? record.zh : record.en;
  const fallback = isChinese ? record.en : record.zh;
  const chosen = (primary || fallback).trim();
  return chosen || null;
}

/**
 * Reads cached one-line human summaries for a settled collapsed activity group
 * (>= 2 entries) and queues cache misses through the store's 40ms frame batcher.
 *
 * Loads the summary store and payload builder dynamically on first settled
 * group so Rooms without activity groups keep them off the Room Chat static
 * bundle graph. Outside a TeamHubRuntimeProvider or without `roomId`, returns
 * null silently.
 */
export function useActivityGroupSummary({
  actorDisplayNames,
  entries,
  roomId,
  roomWorking = false,
  settled,
}: {
  readonly actorDisplayNames: Readonly<Record<string, string>>;
  readonly entries: readonly ActivityEntry[];
  readonly roomId?: string;
  readonly roomWorking?: boolean;
  readonly settled?: boolean;
}): ActivityGroupSummaryResult {
  const runtime = useOptionalTeamHubRuntime();
  const { language } = useTranslation();

  const effectiveSettled =
    settled !== undefined
      ? settled && entries.length >= 2
      : isActivityGroupSettled(entries, roomWorking);

  const summaryRuntime = useSyncExternalStore(
    subscribeActivitySummaryRuntime,
    getActivitySummaryRuntime,
    () => null,
  );

  useEffect(() => {
    if (!effectiveSettled || !roomId || !runtime?.client || summaryRuntime) {
      return;
    }
    void loadActivitySummaryRuntime().catch(() => undefined);
  }, [effectiveSettled, roomId, runtime, summaryRuntime]);

  const requestItem = useMemo(
    () =>
      summaryRuntime && roomId && entries.length >= 2
        ? summaryRuntime.buildRequestItem(entries, actorDisplayNames)
        : null,
    [actorDisplayNames, entries, roomId, summaryRuntime],
  );

  const segmentKey = requestItem?.segment_key ?? "";
  const seenKeyRef = useRef<string | null>(null);

  const record = useSyncExternalStore(
    useCallback(
      (onStoreChange: () => void) => {
        if (!summaryRuntime || !effectiveSettled || !roomId || !segmentKey) {
          return () => {};
        }
        return summaryRuntime.store.subscribe(
          roomId,
          segmentKey,
          onStoreChange,
        );
      },
      [effectiveSettled, roomId, segmentKey, summaryRuntime],
    ),
    () =>
      summaryRuntime && effectiveSettled && roomId && segmentKey
        ? summaryRuntime.store.get(roomId, segmentKey)
        : undefined,
    () => undefined,
  );

  useEffect(() => {
    if (
      !summaryRuntime ||
      !roomId ||
      !requestItem ||
      !effectiveSettled ||
      !runtime?.client
    ) {
      return;
    }
    const key = requestItem.segment_key;
    const api = runtime.client.api;
    const isInitialMountKey =
      seenKeyRef.current === null || seenKeyRef.current === key;
    seenKeyRef.current = key;

    // Historical settled groups already in the Room query immediately (still
    // coalesced by the store's 40ms frame batcher); groups whose membership
    // just changed wait 1.5s to ensure appending has stabilized.
    if (isInitialMountKey) {
      summaryRuntime.store.request(api, roomId, requestItem);
      return;
    }
    const timer = setTimeout(() => {
      unregister();
      summaryRuntime.store.request(api, roomId, requestItem);
    }, ACTIVE_GROUP_STABILIZATION_MS);
    const unregister = registerTeamHubCacheCleaner(() => clearTimeout(timer));
    return () => {
      unregister();
      clearTimeout(timer);
    };
  }, [effectiveSettled, requestItem, roomId, runtime, summaryRuntime]);

  return {
    segmentKey,
    text: selectLocalizedSummary(record, language),
  };
}
