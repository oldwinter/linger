import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useRef } from "react";

import type { TeamHubEventSignal } from "@/features/teamhub/event-transport";
import { useOptionalTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubRoomListItem } from "@/features/teamhub/teamhub-types";
import { getLanguage } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";

import { botFmMessages as m } from "./bot-fm.messages";
import { botFmUxMessages as botFmUx } from "./bot-fm-ux.messages";
import {
  type BotFmSignalKind,
  dispatchBotFmActivityEvent,
  isWorldRadioPlaybackActive,
  useBotFmState,
} from "./store";

const SIGNAL_DEDUPE_WINDOW_MS = 1_500;
const MAX_DEDUPE_ENTRIES = 64;

interface CachedRoomActivity {
  readonly running_room_ids?: readonly string[];
  readonly failed_room_ids?: readonly string[];
}

export interface UseBotFmEventsOptions {
  readonly tenantId: string;
  readonly rooms: readonly TeamHubRoomListItem[];
  readonly needsYouCount: number;
}

function readStringField(
  record: Record<string, unknown> | null,
  ...keys: readonly string[]
): string {
  if (!record) return "";
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string") return value.toLowerCase();
  }
  return "";
}

function classifyRoomEvent(
  signal: TeamHubEventSignal,
): { readonly kind: BotFmSignalKind; readonly roomId?: string } | null {
  if (signal.type !== "room.event") return null;
  const event = signal.event;
  const payload =
    event.payload && typeof event.payload === "object"
      ? (event.payload as Record<string, unknown>)
      : null;

  if (event.event_type === "card.changed") {
    const status = readStringField(payload, "status", "state");
    if (
      status === "pending" ||
      status === "waiting" ||
      status === "needs_you" ||
      status === "open"
    ) {
      return { kind: "needs_you", roomId: event.room_id };
    }
    return null;
  }

  if (event.event_type === "agent_run.status_changed") {
    const status = readStringField(payload, "status");
    if (status === "running" || status === "in_progress") {
      return { kind: "working", roomId: event.room_id };
    }
    if (status === "completed" || status === "succeeded" || status === "done") {
      return { kind: "done", roomId: event.room_id };
    }
    if (status === "waiting_for_approval" || status === "needs_you") {
      return { kind: "needs_you", roomId: event.room_id };
    }
    if (status === "failed" || status === "error") {
      return { kind: "error", roomId: event.room_id };
    }
    return null;
  }

  if (event.event_type === "work_item.changed") {
    const state = readStringField(payload, "state", "status");
    if (state === "done" || state === "completed") {
      return { kind: "milestone", roomId: event.room_id };
    }
    if (state === "blocked" || state === "needs_you") {
      return { kind: "needs_you", roomId: event.room_id };
    }
  }

  return null;
}

/**
 * Bridges existing TeamHub SSE signals, Needs You count transitions, and
 * cached room-activity snapshots into Bot FM while enabled. Opens zero new
 * network connections and attaches zero listeners while Bot FM is off.
 */
export function useBotFmEvents({
  needsYouCount,
  rooms,
  tenantId,
}: UseBotFmEventsOptions): void {
  const { enabled: botFmEnabled } = useBotFmState();
  const enabled = botFmEnabled || isWorldRadioPlaybackActive();
  const runtime = useOptionalTeamHubRuntime();
  const queryClient = useQueryClient();
  const t = useT();

  const roomsRef = useRef(rooms);
  useEffect(() => {
    roomsRef.current = rooms;
  }, [rooms]);

  const prevNeedsYouRef = useRef<number | null>(null);
  const prevRunningRef = useRef<Set<string> | null>(null);
  const prevFailedRef = useRef<Set<string> | null>(null);
  const errorStreakRef = useRef(0);
  const lastDispatchedRef = useRef<Map<string, number>>(new Map());

  const emitSignal = useCallback(
    (kind: BotFmSignalKind, roomId?: string) => {
      const dedupeKey = `${kind}:${roomId ?? "tenant"}`;
      const now = Date.now();
      const prev = lastDispatchedRef.current.get(dedupeKey) ?? 0;
      if (now - prev < SIGNAL_DEDUPE_WINDOW_MS) return;
      if (lastDispatchedRef.current.size >= MAX_DEDUPE_ENTRIES) {
        for (const [key, ts] of lastDispatchedRef.current) {
          if (now - ts >= SIGNAL_DEDUPE_WINDOW_MS) {
            lastDispatchedRef.current.delete(key);
          }
        }
      }
      lastDispatchedRef.current.set(dedupeKey, now);

      const room = roomId
        ? roomsRef.current.find((item) => item.id === roomId)
        : undefined;
      const roomName = roomId
        ? room?.name ||
          room?.direct_peer?.display_name ||
          t(botFmUx.fallbackRoomName)
        : t(botFmUx.fallbackWorkspaceName);
      const summary =
        kind === "needs_you"
          ? t(m.eventNeedsYouSummary)
          : kind === "error"
            ? t(m.eventErrorSummary, { room: roomName })
            : kind === "working"
              ? t(m.eventWorkingSummary, { room: roomName })
              : t(m.eventDoneSummary, { room: roomName });

      if (kind === "error") {
        errorStreakRef.current += 1;
      } else if (kind === "done" || kind === "milestone") {
        errorStreakRef.current = 0;
      }

      void dispatchBotFmActivityEvent({
        kind,
        summary,
        roomName,
        locale: getLanguage(),
        errorStreak: errorStreakRef.current,
        nowMs: now,
      });
    },
    [t],
  );

  // Track Needs You count increases while Bot FM is active.
  useEffect(() => {
    if (!enabled) {
      prevNeedsYouRef.current = null;
      return;
    }
    const previous = prevNeedsYouRef.current;
    prevNeedsYouRef.current = needsYouCount;
    if (previous !== null && needsYouCount > previous) {
      emitSignal("needs_you");
    }
  }, [emitSignal, enabled, needsYouCount]);

  // Subscribe to existing TeamHub SSE stream and cached room-activity transitions ONLY when enabled.
  useEffect(() => {
    if (!enabled) {
      prevRunningRef.current = null;
      prevFailedRef.current = null;
      errorStreakRef.current = 0;
      lastDispatchedRef.current.clear();
      return;
    }

    const syncActivity = (activity: CachedRoomActivity | undefined) => {
      if (!activity) return;
      const nextRunning = new Set<string>(activity.running_room_ids ?? []);
      const nextFailed = new Set<string>(activity.failed_room_ids ?? []);
      const prevRunning = prevRunningRef.current;
      const prevFailed = prevFailedRef.current;

      prevRunningRef.current = nextRunning;
      prevFailedRef.current = nextFailed;

      if (!prevRunning || !prevFailed) return;

      for (const roomId of nextFailed) {
        if (!prevFailed.has(roomId)) {
          emitSignal("error", roomId);
        }
      }
      for (const roomId of nextRunning) {
        if (!prevRunning.has(roomId)) {
          emitSignal("working", roomId);
        }
      }
      for (const roomId of prevRunning) {
        if (!nextRunning.has(roomId) && !nextFailed.has(roomId)) {
          emitSignal("done", roomId);
        }
      }
    };

    const initialActivity = queryClient.getQueryData<CachedRoomActivity>([
      "teamhub",
      tenantId,
      "room-activity",
    ]);
    syncActivity(initialActivity);

    const unsubscribeCache = queryClient.getQueryCache().subscribe((event) => {
      if (event.type !== "updated") return;
      const queryKey = event.query.queryKey;
      if (
        queryKey.length !== 3 ||
        queryKey[0] !== "teamhub" ||
        queryKey[1] !== tenantId ||
        queryKey[2] !== "room-activity"
      ) {
        return;
      }
      syncActivity(event.query.state.data as CachedRoomActivity | undefined);
    });

    const unsubscribeEvents = runtime?.events.subscribeSignals((signal) => {
      const classified = classifyRoomEvent(signal);
      if (classified) {
        emitSignal(classified.kind, classified.roomId);
      }
    });

    return () => {
      unsubscribeCache();
      unsubscribeEvents?.();
    };
  }, [emitSignal, enabled, queryClient, runtime, tenantId]);
}
