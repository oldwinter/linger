import { createContext, useContext, type ComponentType } from "react";
import type { TeamHubRoomListItem } from "@/features/teamhub/teamhub-types";
import type { useInterfacePreferences } from "./use-interface-preferences";

type Workspace = ReturnType<typeof useInterfacePreferences> & {
  ComposerTools: ComponentType<{ attach: () => void }>;
  Invitation: ComponentType<{ busy: boolean }>;
  rooms: TeamHubRoomListItem[];
  pending: number;
  busy: boolean;
  openSearch: () => void;
  openActions: () => void;
  openSettings: () => void;
  createRoom: () => void;
  createHelper?: () => void;
  openArchivedHelpers?: () => void;
  archivedHelpersCount?: number;
  direct: boolean;
  inChat: boolean;
};
export const InterfaceContext = createContext<Workspace | null>(null);
export const useInterfaceMode = () => useContext(InterfaceContext);
