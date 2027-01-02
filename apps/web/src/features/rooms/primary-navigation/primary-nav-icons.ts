import {
  BookOpen01Icon,
  Building02Icon,
  CheckListIcon,
  Clock01Icon,
  HeadphonesIcon,
  LibrariesIcon,
  Message01Icon,
  Plug01Icon,
  Pulse01Icon,
  Settings01Icon,
  Sun03Icon,
} from "@hugeicons/core-free-icons";

import type { IconSvgElement } from "@/components/ui/icon";
import type { Message } from "@/i18n/messages";

import { navInboxLingerxMessages } from "../nav-inbox-lingerx.messages";
import { navigationMessages } from "../room-navigation.messages";
import type { PrimaryNavItemId } from "./primary-nav-registry";

export interface PrimaryNavItemPresentation {
  readonly group:
    | "conversation"
    | "knowledge"
    | "work"
    | "connections"
    | "media"
    | "system";
  readonly icon: IconSvgElement;
  readonly label: Message<string>;
}

export const PRIMARY_NAV_PRESENTATION: Readonly<
  Record<PrimaryNavItemId, PrimaryNavItemPresentation>
> = {
  messages: {
    group: "conversation",
    icon: Message01Icon,
    label: navigationMessages.messages,
  },
  library: {
    group: "knowledge",
    icon: LibrariesIcon,
    label: navigationMessages.library,
  },
  pulse: {
    group: "knowledge",
    icon: Sun03Icon,
    label: navigationMessages.pulse,
  },
  wiki: {
    group: "knowledge",
    icon: BookOpen01Icon,
    label: navigationMessages.wiki,
  },
  dashboard: {
    group: "work",
    icon: CheckListIcon,
    label: navigationMessages.dashboard,
  },
  routines: {
    group: "work",
    icon: Clock01Icon,
    label: navigationMessages.routines,
  },
  connectors: {
    group: "connections",
    icon: Plug01Icon,
    label: navigationMessages.connectors,
  },
  briefing: {
    group: "media",
    icon: HeadphonesIcon,
    label: navigationMessages.briefing,
  },
  studio: {
    group: "media",
    icon: Building02Icon,
    label: navigationMessages.studio,
  },
  "action-center": {
    group: "conversation",
    icon: Pulse01Icon,
    label: navigationMessages.actionCenter,
  },
  settings: {
    group: "system",
    icon: Settings01Icon,
    label: navInboxLingerxMessages.railSettings,
  },
};
