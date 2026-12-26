import { useSyncExternalStore } from "react";

import type { PrivacyChannelStatus } from "./privacy-channel";

const channelsByRoom = new Map<string, PrivacyChannelStatus>();
const listeners = new Set<() => void>();

function notifyListeners(): void {
  for (const listener of listeners) {
    listener();
  }
}

export function setRoomPrivacyChannelStatus(
  roomId: string,
  channel: PrivacyChannelStatus | null,
): void {
  if (!roomId) return;
  const previous = channelsByRoom.get(roomId);
  if (channel === null) {
    if (!channelsByRoom.has(roomId)) return;
    channelsByRoom.delete(roomId);
    notifyListeners();
    return;
  }
  if (
    previous &&
    previous.kind === channel.kind &&
    (previous.kind !== "protected" ||
      (channel.kind === "protected" && previous.via === channel.via)) &&
    (previous.kind !== "direct" ||
      (channel.kind === "direct" &&
        previous.runtimeLabel === channel.runtimeLabel))
  ) {
    return;
  }
  channelsByRoom.set(roomId, channel);
  notifyListeners();
}

export function clearRoomPrivacyChannelStoreForTest(): void {
  if (channelsByRoom.size === 0) return;
  channelsByRoom.clear();
  notifyListeners();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useRoomPrivacyChannelStatus(
  roomId: string | undefined,
): PrivacyChannelStatus | undefined {
  return useSyncExternalStore(
    subscribe,
    () => (roomId ? channelsByRoom.get(roomId) : undefined),
    () => undefined,
  );
}
