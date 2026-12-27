import { createContext, useState, type ReactNode } from "react";

export interface RoomPanelReturnSnapshot {
  roomId: string;
  open: boolean;
}

export interface RoomPanelHistoryStore {
  entries: Map<string, boolean>;
  lastRoom: Map<string, RoomPanelReturnSnapshot>;
  armWorkspaceReturn: (tenantId: string) => void;
  hasPendingWorkspaceReturn: (tenantId: string) => boolean;
  consumeWorkspaceReturn: (tenantId: string) => void;
}

export const RoomPanelHistoryContext =
  createContext<RoomPanelHistoryStore | null>(null);

function createRoomPanelHistoryStore(): RoomPanelHistoryStore {
  const entries = new Map<string, boolean>();
  const lastRoom = new Map<string, RoomPanelReturnSnapshot>();
  const pendingReturnTenants = new Set<string>();
  return {
    entries,
    lastRoom,
    armWorkspaceReturn(tenantId: string) {
      pendingReturnTenants.add(tenantId);
    },
    hasPendingWorkspaceReturn(tenantId: string) {
      return pendingReturnTenants.has(tenantId);
    },
    consumeWorkspaceReturn(tenantId: string) {
      pendingReturnTenants.delete(tenantId);
    },
  };
}

/** Lives above the keyed route subtree, only for this window's shell session. */
export function RoomPanelHistory({ children }: { children: ReactNode }) {
  const [store] = useState(createRoomPanelHistoryStore);
  return (
    <RoomPanelHistoryContext value={store}>{children}</RoomPanelHistoryContext>
  );
}
