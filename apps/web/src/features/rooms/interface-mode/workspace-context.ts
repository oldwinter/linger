import {
  createContext,
  useContext,
  type ComponentType,
  type ReactNode,
} from "react";
import type { TeamHubRoomListItem } from "@/features/teamhub/teamhub-types";
import type { useInterfacePreferences } from "./use-interface-preferences";

export interface CrewOrganizerOpenIntent {
  readonly entry: "manual" | "proactive";
  readonly initialStep?: "preview" | "review";
  readonly revisionId?: string;
  readonly suggestionId?: string;
}

type BasePreferences = Omit<
  ReturnType<typeof useInterfacePreferences>,
  "layoutPolicy" | "replyRhythm" | "setReplyRhythm"
>;

type Workspace = BasePreferences & {
  layoutPolicy?: ReturnType<typeof useInterfacePreferences>["layoutPolicy"];
  replyRhythm?: ReturnType<typeof useInterfacePreferences>["replyRhythm"];
  setReplyRhythm?: ReturnType<typeof useInterfacePreferences>["setReplyRhythm"];
  ComposerTools: ComponentType<{ attach: () => void }>;
  Invitation?: ComponentType<{ busy: boolean }>;
  anotherMeRoomId?: string;
  openCrewOrganizer?: (intent?: CrewOrganizerOpenIntent) => void;
  renderCrewProactiveCard?: (busy: boolean) => ReactNode;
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
