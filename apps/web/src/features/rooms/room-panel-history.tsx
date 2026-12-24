import { createContext, useState, type ReactNode } from "react";

export const RoomPanelHistoryContext = createContext<Map<
  string,
  boolean
> | null>(null);

/** Lives above the keyed route subtree, only for this window's shell session. */
export function RoomPanelHistory({ children }: { children: ReactNode }) {
  const [entries] = useState(() => new Map<string, boolean>());
  return (
    <RoomPanelHistoryContext value={entries}>
      {children}
    </RoomPanelHistoryContext>
  );
}
