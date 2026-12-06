import { createContext } from "react";
import type { AgentLiveActivity } from "./agent-live-activities";

export interface AgentAvatarStatus {
  status: string;
  activities: readonly AgentLiveActivity[];
}

export interface AgentAvatarStatusStore {
  getStatus: (actorId: string) => AgentAvatarStatus | undefined;
  subscribe: (actorId: string, listener: () => void) => () => void;
}

export interface AgentAvatarStatusContextValue {
  onOpenProfile: (actorId: string) => void;
  onOpenActivityLog?: (actorId: string) => void;
  statuses: ReadonlyMap<string, AgentAvatarStatus>;
  statusStore?: AgentAvatarStatusStore;
}

export const EMPTY_AGENT_AVATAR_STATUSES: ReadonlyMap<
  string,
  AgentAvatarStatus
> = new Map();

function activitiesEqual(
  left: readonly AgentLiveActivity[],
  right: readonly AgentLiveActivity[],
): boolean {
  if (left === right) return true;
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    const a = left[index]!;
    const b = right[index]!;
    if (a.id !== b.id || a.label !== b.label || a.detail !== b.detail) {
      return false;
    }
  }
  return true;
}

function agentAvatarStatusEqual(
  left: AgentAvatarStatus | undefined,
  right: AgentAvatarStatus | undefined,
): boolean {
  if (left === right) return true;
  if (!left || !right) return false;
  return (
    left.status === right.status &&
    activitiesEqual(left.activities, right.activities)
  );
}

/**
 * Per-actor external store so streaming ticks notify only subscribed avatars
 * for the active actor whose live status actually changed.
 */
export function createAgentAvatarStatusStore(): AgentAvatarStatusStore & {
  update: (next: ReadonlyMap<string, AgentAvatarStatus>) => void;
} {
  let current: ReadonlyMap<string, AgentAvatarStatus> =
    EMPTY_AGENT_AVATAR_STATUSES;
  const listenersByActor = new Map<string, Set<() => void>>();

  return {
    getStatus(actorId) {
      return current.get(actorId);
    },
    subscribe(actorId, listener) {
      let listeners = listenersByActor.get(actorId);
      if (!listeners) {
        listeners = new Set();
        listenersByActor.set(actorId, listeners);
      }
      listeners.add(listener);
      return () => {
        const set = listenersByActor.get(actorId);
        if (!set) return;
        set.delete(listener);
        if (set.size === 0) listenersByActor.delete(actorId);
      };
    },
    update(next) {
      const previous = current;
      const merged = new Map<string, AgentAvatarStatus>();
      const changedActors: string[] = [];

      for (const [actorId, nextStatus] of next) {
        const prevStatus = previous.get(actorId);
        if (agentAvatarStatusEqual(prevStatus, nextStatus)) {
          merged.set(actorId, prevStatus!);
        } else {
          merged.set(actorId, nextStatus);
          changedActors.push(actorId);
        }
      }
      for (const actorId of previous.keys()) {
        if (!next.has(actorId)) {
          changedActors.push(actorId);
        }
      }

      current = merged.size === 0 ? EMPTY_AGENT_AVATAR_STATUSES : merged;
      for (const actorId of changedActors) {
        const listeners = listenersByActor.get(actorId);
        if (!listeners) continue;
        for (const listener of listeners) {
          listener();
        }
      }
    },
  };
}

export const AgentAvatarStatusContext =
  createContext<AgentAvatarStatusContextValue>({
    onOpenProfile: () => undefined,
    statuses: EMPTY_AGENT_AVATAR_STATUSES,
  });
