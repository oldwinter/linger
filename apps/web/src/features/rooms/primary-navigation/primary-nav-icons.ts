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
  Sun03Icon,
} from "@hugeicons/core-free-icons";

import type { IconSvgElement } from "@/components/ui/icon";
import type { Message } from "@/i18n/messages";

import { navigationMessages } from "../room-navigation.messages";
import type { PrimaryNavItemId } from "./primary-nav-registry";

export interface PrimaryNavItemPresentation {
  readonly icon: IconSvgElement;
  readonly label: Message<string>;
}

export const PRIMARY_NAV_PRESENTATION: Readonly<
  Record<PrimaryNavItemId, PrimaryNavItemPresentation>
> = {
  messages: {
    icon: Message01Icon,
    label: navigationMessages.messages,
  },
  library: {
    icon: LibrariesIcon,
    label: navigationMessages.library,
  },
  pulse: {
    icon: Sun03Icon,
    label: navigationMessages.pulse,
  },
  wiki: {
    icon: BookOpen01Icon,
    label: navigationMessages.wiki,
  },
  dashboard: {
    icon: CheckListIcon,
    label: navigationMessages.dashboard,
  },
  routines: {
    icon: Clock01Icon,
    label: navigationMessages.routines,
  },
  connectors: {
    icon: Plug01Icon,
    label: navigationMessages.connectors,
  },
  briefing: {
    icon: HeadphonesIcon,
    label: navigationMessages.briefing,
  },
  studio: {
    icon: Building02Icon,
    label: navigationMessages.studio,
  },
  "action-center": {
    icon: Pulse01Icon,
    label: navigationMessages.actionCenter,
  },
};
