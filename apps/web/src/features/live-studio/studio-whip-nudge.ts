import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useRef, useState } from "react";

import { tenantRoomsQueryOptions } from "@/features/rooms/bootstrap-queries";
import { createTeamHubIdempotencyKey } from "@/features/teamhub/teamhub-client";
import { useOptionalTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubActorRef,
  TeamHubMessageDeliveryMode,
  TeamHubRoomListItem,
} from "@/features/teamhub/teamhub-types";
import { useT } from "@/i18n/use-translation";
import { isImeComposition } from "@/lib/ime";

import { liveStudioMessages as m } from "./live-studio.messages";
import { liveStudioSnapshotQueryKey } from "./queries";
import {
  playWhipCrackSound,
  readWhipSoundEnabled,
  writeWhipSoundEnabled,
} from "./studio-whip-sound";
import type { LiveStudioAgentEntry } from "./types";

/** Minimum interval between real backend nudge/steer messages per Agent. */
export const WHIP_NUDGE_COOLDOWN_MS = 60_000;

/** Visual overdrive aura duration after cracking the whip on an Agent. */
export const WHIP_OVERDRIVE_DURATION_MS = 15_000;

/** Impact recoil + lash animation duration. */
export const WHIP_IMPACT_DURATION_MS = 520;

/** Floating speech bubble visibility duration. */
export const WHIP_BUBBLE_DURATION_MS = 3_400;

export type WhipTargetResolution =
  | { readonly kind: "blocked_needs_you" }
  | { readonly kind: "blocked_quota" }
  | { readonly kind: "no_room" }
  | {
      readonly kind: "ready";
      readonly deliveryMode?: TeamHubMessageDeliveryMode;
      readonly intent: "recover" | "steer" | "wake";
      readonly isDirect: boolean;
      readonly roomId: string;
    };

export type WhipBubbleTone = "info" | "neutral" | "success" | "warning";

export interface WhipDeskEffect {
  readonly bubbleText: string | null;
  readonly bubbleTone: WhipBubbleTone;
  readonly comboCount: number;
  readonly cooldownUntil: number;
  readonly crackSeq: number;
  readonly deliveryBadge: string | null;
  readonly impactActive: boolean;
  readonly overdriveUntil: number;
  readonly sending: boolean;
}

export interface StudioWhipController {
  readonly effectsByActor: Readonly<Record<string, WhipDeskEffect>>;
  readonly nowMs: number;
  readonly setWhipMode: (next: boolean) => void;
  readonly soundEnabled: boolean;
  readonly toggleSound: () => void;
  readonly toggleWhipMode: () => void;
  readonly whipAgent: (agent: LiveStudioAgentEntry) => void;
  readonly whipMode: boolean;
}

/**
 * Resolves the safest target Room and delivery mode for a Live Studio whip:
 *   - `needs_you` / `waiting_quota`: never spams Rooms; returns smart guidance.
 *   - `working` / `look_around`: prefers the Agent's active `room_id` (non-archived)
 *     with `delivery_mode: "steer"`, falling back to the Agent's Direct Room.
 *   - `idle` / `done` / `error`: prefers the Agent's non-archived Direct Room so
 *     waking an idle Agent never clutters a shared group Room.
 */
export function resolveWhipTargetRoom(
  agent: LiveStudioAgentEntry,
  rooms: readonly TeamHubRoomListItem[],
): WhipTargetResolution {
  if (agent.state === "needs_you") {
    return { kind: "blocked_needs_you" };
  }
  if (agent.state === "waiting_quota") {
    return { kind: "blocked_quota" };
  }

  const activeRooms = rooms.filter((room) => room && !room.archived_at);
  const directRoom = activeRooms.find(
    (room) => room.kind === "direct" && room.direct_peer?.id === agent.actor_id,
  );
  const contextRoomEntry = agent.room_id
    ? rooms.find((room) => room && room.id === agent.room_id)
    : undefined;
  const contextRoomIsArchived = Boolean(contextRoomEntry?.archived_at);
  const activeContextRoom =
    contextRoomEntry && !contextRoomEntry.archived_at
      ? contextRoomEntry
      : undefined;

  if (agent.state === "working" || agent.state === "look_around") {
    const target = activeContextRoom ?? directRoom;
    if (!target) {
      if (agent.room_id && !contextRoomIsArchived) {
        return {
          deliveryMode: agent.state === "working" ? "steer" : undefined,
          intent: "steer",
          isDirect: false,
          kind: "ready",
          roomId: agent.room_id,
        };
      }
      return { kind: "no_room" };
    }
    return {
      deliveryMode: agent.state === "working" ? "steer" : undefined,
      intent: "steer",
      isDirect: target.kind === "direct",
      kind: "ready",
      roomId: target.id,
    };
  }

  const wakeRoom =
    directRoom ?? (agent.state === "error" ? activeContextRoom : undefined);
  if (wakeRoom) {
    return {
      intent: agent.state === "error" ? "recover" : "wake",
      isDirect: wakeRoom.kind === "direct",
      kind: "ready",
      roomId: wakeRoom.id,
    };
  }
  if (agent.state === "error" && agent.room_id && !contextRoomIsArchived) {
    return {
      intent: "recover",
      isDirect: false,
      kind: "ready",
      roomId: agent.room_id,
    };
  }
  return { kind: "no_room" };
}

/** Builds a constructive, target-scoped nudge payload for TeamHub. */
export function buildWhipNudgePayload(
  agent: LiveStudioAgentEntry,
  target: Extract<WhipTargetResolution, { kind: "ready" }>,
  tenantId: string,
  t: ReturnType<typeof useT>,
): {
  readonly body: string;
  readonly deliveryMode?: TeamHubMessageDeliveryMode;
  readonly mentions: TeamHubActorRef[];
} {
  const promptText =
    target.intent === "steer"
      ? t(m.whipPromptSteer)
      : target.intent === "recover"
        ? t(m.whipPromptRecover)
        : t(m.whipPromptWake);

  if (target.isDirect) {
    return {
      body: promptText,
      deliveryMode: target.deliveryMode,
      mentions: [],
    };
  }

  const mention: TeamHubActorRef = {
    display_name: agent.display_name,
    id: agent.actor_id,
    kind: "agent",
    tenant_id: tenantId,
  };
  return {
    body: `@${agent.display_name} ${promptText}`,
    deliveryMode: target.deliveryMode,
    mentions: [mention],
  };
}

function pickComboBubble(
  comboCount: number,
  t: ReturnType<typeof useT>,
): string {
  if (comboCount >= 3) {
    return t(m.whipBubbleOverdrive, { count: comboCount });
  }
  if (comboCount === 2) {
    return t(m.whipBubbleCombo2);
  }
  return t(m.whipBubbleBoosted);
}

/**
 * Coordinates Live Studio's interactive Supervisor Whip:
 *   - Whip Mode toggle (cursor turns into a bullwhip, Esc exits cleanly)
 *   - Real backend Steer / Wake message dispatch with strict 60s per-Agent cooldown
 *   - Instant visual impact, combo overdrive aura (15s), speech bubbles, and optional Web Audio crack
 */
export function useStudioWhip({
  onOpenNeedsYouAgent,
  suspendEscape = false,
  tenantId,
}: {
  readonly onOpenNeedsYouAgent?: (agent: LiveStudioAgentEntry) => void;
  readonly suspendEscape?: boolean;
  readonly tenantId: string;
}): StudioWhipController {
  const t = useT();
  const runtime = useOptionalTeamHubRuntime();
  const queryClient = useQueryClient();

  const [whipMode, setWhipMode] = useState(false);
  const [soundEnabled, setSoundEnabled] = useState<boolean>(() =>
    readWhipSoundEnabled(),
  );
  const [effectsByActor, setEffectsByActor] = useState<
    Record<string, WhipDeskEffect>
  >({});
  const [nowMs, setNowMs] = useState(() => Date.now());

  const mountedRef = useRef(true);
  const lastSentAtRef = useRef<Map<string, number>>(new Map());
  const inFlightRef = useRef<Set<string>>(new Set());
  const crackMetaRef = useRef<
    Map<
      string,
      { comboCount: number; crackSeq: number; overdriveUntil: number }
    >
  >(new Map());
  const impactTimersRef = useRef<Map<string, number>>(new Map());
  const bubbleTimersRef = useRef<Map<string, number>>(new Map());
  const overdriveTimersRef = useRef<Map<string, number>>(new Map());

  // Prefetch the tenant's rooms as soon as the user picks up the whip so clicking
  // any desk resolves its target Room without waiting on a cold fetch.
  useEffect(() => {
    if (!whipMode || !runtime || !tenantId) return;
    void queryClient.prefetchQuery({
      ...tenantRoomsQueryOptions(runtime.client, tenantId),
      staleTime: 30_000,
    });
  }, [queryClient, runtime, tenantId, whipMode]);

  // Keep a lightweight 1s tick only while at least one Agent is in overdrive or cooldown.
  const hasActiveTimers = Object.values(effectsByActor).some(
    (fx) => fx.overdriveUntil > nowMs || fx.cooldownUntil > nowMs,
  );
  useEffect(() => {
    if (!hasActiveTimers) return;
    const id = window.setInterval(() => {
      setNowMs(Date.now());
    }, 1000);
    return () => window.clearInterval(id);
  }, [hasActiveTimers]);

  // Escape cleanly puts the whip down unless an open drawer/dialog handled it.
  useEffect(() => {
    if (!whipMode) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (isImeComposition(event) || event.key !== "Escape") return;
      if (
        event.defaultPrevented ||
        suspendEscape ||
        document.querySelector(
          '[data-testid="live-studio-approval-drawer"], [role="dialog"], dialog[open]',
        )
      ) {
        return;
      }
      setWhipMode(false);
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [suspendEscape, whipMode]);

  // Clean up all timers on unmount.
  useEffect(() => {
    mountedRef.current = true;
    const impactTimers = impactTimersRef.current;
    const bubbleTimers = bubbleTimersRef.current;
    const overdriveTimers = overdriveTimersRef.current;
    return () => {
      mountedRef.current = false;
      for (const id of impactTimers.values()) window.clearTimeout(id);
      for (const id of bubbleTimers.values()) window.clearTimeout(id);
      for (const id of overdriveTimers.values()) window.clearTimeout(id);
      impactTimers.clear();
      bubbleTimers.clear();
      overdriveTimers.clear();
    };
  }, []);

  const toggleWhipMode = useCallback(() => {
    setWhipMode((current) => !current);
  }, []);

  const toggleSound = useCallback(() => {
    setSoundEnabled((current) => {
      const next = !current;
      writeWhipSoundEnabled(next);
      return next;
    });
  }, []);

  const scheduleBubbleCleanup = useCallback(
    (actorId: string, crackSeq: number) => {
      const prevBubble = bubbleTimersRef.current.get(actorId);
      if (prevBubble !== undefined) window.clearTimeout(prevBubble);
      bubbleTimersRef.current.set(
        actorId,
        window.setTimeout(() => {
          bubbleTimersRef.current.delete(actorId);
          if (!mountedRef.current) return;
          setEffectsByActor((prev) => {
            const cur = prev[actorId];
            if (!cur || cur.crackSeq !== crackSeq) return prev;
            return {
              ...prev,
              [actorId]: { ...cur, bubbleText: null },
            };
          });
        }, WHIP_BUBBLE_DURATION_MS),
      );
    },
    [],
  );

  const scheduleCleanup = useCallback(
    (
      actorId: string,
      crackSeq: number,
      hasOverdrive: boolean,
      overdriveUntil: number,
    ) => {
      const prevImpact = impactTimersRef.current.get(actorId);
      if (prevImpact !== undefined) window.clearTimeout(prevImpact);
      impactTimersRef.current.set(
        actorId,
        window.setTimeout(() => {
          impactTimersRef.current.delete(actorId);
          if (!mountedRef.current) return;
          setEffectsByActor((prev) => {
            const cur = prev[actorId];
            if (!cur || cur.crackSeq !== crackSeq) return prev;
            return {
              ...prev,
              [actorId]: { ...cur, impactActive: false },
            };
          });
        }, WHIP_IMPACT_DURATION_MS),
      );

      scheduleBubbleCleanup(actorId, crackSeq);

      if (hasOverdrive) {
        const prevOverdrive = overdriveTimersRef.current.get(actorId);
        if (prevOverdrive !== undefined) window.clearTimeout(prevOverdrive);
        overdriveTimersRef.current.set(
          actorId,
          window.setTimeout(() => {
            overdriveTimersRef.current.delete(actorId);
            if (!mountedRef.current) return;
            setNowMs(Date.now());
            setEffectsByActor((prev) => {
              const cur = prev[actorId];
              if (!cur || cur.overdriveUntil !== overdriveUntil) return prev;
              return {
                ...prev,
                [actorId]: { ...cur, comboCount: 0, overdriveUntil: 0 },
              };
            });
          }, WHIP_OVERDRIVE_DURATION_MS + 40),
        );
      }
    },
    [scheduleBubbleCleanup],
  );

  const whipAgent = useCallback(
    (agent: LiveStudioAgentEntry) => {
      const actorId = agent.actor_id;
      const now = Date.now();
      setNowMs(now);

      const prevMeta = crackMetaRef.current.get(actorId);
      const nextCrackSeq = (prevMeta?.crackSeq ?? 0) + 1;

      // Smart non-spamming reactions for blocked states (needs_you / waiting_quota)
      if (agent.state === "needs_you") {
        crackMetaRef.current.set(actorId, {
          comboCount: 0,
          crackSeq: nextCrackSeq,
          overdriveUntil: 0,
        });
        if (soundEnabled) playWhipCrackSound(1);
        setEffectsByActor((prev) => ({
          ...prev,
          [actorId]: {
            bubbleText: t(m.whipBubbleNeedsYou),
            bubbleTone: "warning",
            comboCount: 0,
            cooldownUntil: prev[actorId]?.cooldownUntil ?? 0,
            crackSeq: nextCrackSeq,
            deliveryBadge: null,
            impactActive: true,
            overdriveUntil: 0,
            sending: false,
          },
        }));
        scheduleCleanup(actorId, nextCrackSeq, false, 0);
        onOpenNeedsYouAgent?.(agent);
        return;
      }

      if (agent.state === "waiting_quota") {
        crackMetaRef.current.set(actorId, {
          comboCount: 0,
          crackSeq: nextCrackSeq,
          overdriveUntil: 0,
        });
        if (soundEnabled) playWhipCrackSound(1);
        setEffectsByActor((prev) => ({
          ...prev,
          [actorId]: {
            bubbleText: t(m.whipBubbleQuota),
            bubbleTone: "warning",
            comboCount: 0,
            cooldownUntil: prev[actorId]?.cooldownUntil ?? 0,
            crackSeq: nextCrackSeq,
            deliveryBadge: null,
            impactActive: true,
            overdriveUntil: 0,
            sending: false,
          },
        }));
        scheduleCleanup(actorId, nextCrackSeq, false, 0);
        return;
      }

      const lastSentAt = lastSentAtRef.current.get(actorId) ?? 0;
      const cooldownUntil =
        lastSentAt > 0 && now - lastSentAt < WHIP_NUDGE_COOLDOWN_MS
          ? lastSentAt + WHIP_NUDGE_COOLDOWN_MS
          : 0;
      const inCooldown =
        cooldownUntil > now || inFlightRef.current.has(actorId);

      const activeOverdrive = (prevMeta?.overdriveUntil ?? 0) > now;
      const nextCombo = activeOverdrive ? (prevMeta?.comboCount ?? 0) + 1 : 1;
      const nextOverdriveUntil = now + WHIP_OVERDRIVE_DURATION_MS;
      crackMetaRef.current.set(actorId, {
        comboCount: nextCombo,
        crackSeq: nextCrackSeq,
        overdriveUntil: nextOverdriveUntil,
      });

      if (soundEnabled) {
        playWhipCrackSound(nextCombo);
      }

      const roomsOptions =
        runtime && tenantId
          ? tenantRoomsQueryOptions(runtime.client, tenantId)
          : null;
      const cachedRoomsData = roomsOptions
        ? queryClient.getQueryData<{ items?: TeamHubRoomListItem[] }>(
            roomsOptions.queryKey,
          )
        : undefined;
      const hasCachedRooms = Array.isArray(cachedRoomsData?.items);
      const cachedResolution = hasCachedRooms
        ? resolveWhipTargetRoom(agent, cachedRoomsData.items ?? [])
        : null;

      const canAttemptRealNudge =
        Boolean(runtime && tenantId) &&
        !inCooldown &&
        cachedResolution?.kind !== "no_room";

      const intentFromState: "recover" | "steer" | "wake" =
        agent.state === "working" || agent.state === "look_around"
          ? "steer"
          : agent.state === "error"
            ? "recover"
            : "wake";

      let initialBubble: string;
      let initialTone: WhipBubbleTone = "success";
      let initialBadge: string | null | undefined;

      if (cachedResolution?.kind === "no_room") {
        initialBubble = t(m.whipBubbleNoRoom);
        initialTone = "info";
        initialBadge = t(m.whipBadgeVisualOnly);
      } else if (inCooldown) {
        initialBubble = pickComboBubble(nextCombo, t);
        initialTone = "success";
        initialBadge = undefined;
      } else if (intentFromState === "recover") {
        initialBubble = t(m.whipBubbleRecover);
        initialTone = "info";
        initialBadge = t(m.whipBadgeSending);
      } else if (intentFromState === "wake") {
        initialBubble = t(m.whipBubbleWake);
        initialTone = "success";
        initialBadge = t(m.whipBadgeSending);
      } else {
        initialBubble = t(m.whipBubbleBoosted);
        initialTone = "success";
        initialBadge = t(m.whipBadgeSending);
      }

      const nextCooldownUntil = canAttemptRealNudge
        ? now + WHIP_NUDGE_COOLDOWN_MS
        : cooldownUntil;

      setEffectsByActor((prev) => ({
        ...prev,
        [actorId]: {
          bubbleText: initialBubble,
          bubbleTone: initialTone,
          comboCount: nextCombo,
          cooldownUntil: nextCooldownUntil,
          crackSeq: nextCrackSeq,
          deliveryBadge:
            initialBadge !== undefined
              ? initialBadge
              : (prev[actorId]?.deliveryBadge ?? null),
          impactActive: true,
          overdriveUntil: nextOverdriveUntil,
          sending: canAttemptRealNudge,
        },
      }));
      scheduleCleanup(actorId, nextCrackSeq, true, nextOverdriveUntil);

      if (!canAttemptRealNudge || !runtime || !roomsOptions) {
        return;
      }

      lastSentAtRef.current.set(actorId, now);
      inFlightRef.current.add(actorId);

      const dispatchNudge = async () => {
        let resolution: WhipTargetResolution | null = cachedResolution;
        if (!resolution) {
          const loadedRooms = await queryClient
            .ensureQueryData({ ...roomsOptions, staleTime: 30_000 })
            .then((res) => (Array.isArray(res?.items) ? res.items : []))
            .catch(() => [] as TeamHubRoomListItem[]);
          resolution = resolveWhipTargetRoom(agent, loadedRooms);
        }

        if (!resolution || resolution.kind !== "ready") {
          inFlightRef.current.delete(actorId);
          if (lastSentAtRef.current.get(actorId) === now) {
            lastSentAtRef.current.delete(actorId);
          }
          if (!mountedRef.current) return;
          const activeCrackSeq =
            crackMetaRef.current.get(actorId)?.crackSeq ?? nextCrackSeq;
          setEffectsByActor((prev) => {
            const cur = prev[actorId];
            if (!cur) return prev;
            return {
              ...prev,
              [actorId]: {
                ...cur,
                bubbleText: t(m.whipBubbleNoRoom),
                bubbleTone: "info",
                cooldownUntil: 0,
                deliveryBadge: t(m.whipBadgeVisualOnly),
                sending: false,
              },
            };
          });
          scheduleBubbleCleanup(actorId, activeCrackSeq);
          return;
        }

        const payload = buildWhipNudgePayload(agent, resolution, tenantId, t);
        const { roomMessageSender } =
          await import("@/features/rooms/chat/room-message-sender");
        const sender = roomMessageSender(runtime.client);

        await sender.createMessage({
          attachments: [],
          body: payload.body,
          deliveryMode: payload.deliveryMode,
          idempotencyKey: createTeamHubIdempotencyKey(),
          mentions: payload.mentions,
          roomId: resolution.roomId,
        });

        inFlightRef.current.delete(actorId);
        if (!mountedRef.current) return;
        const sentBadge =
          resolution.deliveryMode === "steer"
            ? t(m.whipBadgeSteered)
            : resolution.intent === "recover"
              ? t(m.whipBadgeRecovered)
              : t(m.whipBadgeWoken);
        setEffectsByActor((prev) => {
          const cur = prev[actorId];
          if (!cur) return prev;
          return {
            ...prev,
            [actorId]: {
              ...cur,
              deliveryBadge: sentBadge,
              sending: false,
            },
          };
        });
        void queryClient.invalidateQueries({
          exact: true,
          queryKey: liveStudioSnapshotQueryKey(tenantId),
        });
      };

      void dispatchNudge().catch(() => {
        inFlightRef.current.delete(actorId);
        // Allow retry immediately if real network delivery failed.
        if (lastSentAtRef.current.get(actorId) === now) {
          lastSentAtRef.current.delete(actorId);
        }
        if (!mountedRef.current) return;
        const activeCrackSeq =
          crackMetaRef.current.get(actorId)?.crackSeq ?? nextCrackSeq;
        setEffectsByActor((prev) => {
          const cur = prev[actorId];
          if (!cur) return prev;
          return {
            ...prev,
            [actorId]: {
              ...cur,
              bubbleText: t(m.whipBubbleSendFailed),
              bubbleTone: "warning",
              cooldownUntil: 0,
              deliveryBadge: t(m.whipBadgeVisualOnly),
              sending: false,
            },
          };
        });
        scheduleBubbleCleanup(actorId, activeCrackSeq);
      });
    },
    [
      onOpenNeedsYouAgent,
      queryClient,
      runtime,
      scheduleBubbleCleanup,
      scheduleCleanup,
      soundEnabled,
      t,
      tenantId,
    ],
  );

  return {
    effectsByActor,
    nowMs,
    setWhipMode,
    soundEnabled,
    toggleSound,
    toggleWhipMode,
    whipAgent,
    whipMode,
  };
}
