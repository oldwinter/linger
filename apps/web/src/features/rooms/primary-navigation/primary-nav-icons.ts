import {
  Activity01Icon,
  BookOpen01Icon,
  Building02Icon,
  CheckListIcon,
  Flag01Icon,
  HeadphonesIcon,
  Idea01Icon,
  LibrariesIcon,
  Message01Icon,
  Plug01Icon,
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
  moments: {
    icon: Sun03Icon,
    label: navigationMessages.moments,
  },
  ideas: {
    icon: Idea01Icon,
    label: navigationMessages.ideas,
  },
  goals: {
    icon: Flag01Icon,
    label: navigationMessages.goals,
  },
  wiki: {
    icon: BookOpen01Icon,
    label: navigationMessages.wiki,
  },
  dashboard: {
    icon: CheckListIcon,
    label: navigationMessages.dashboard,
  },
  briefing: {
    icon: HeadphonesIcon,
    label: navigationMessages.briefing,
  },
  studio: {
    icon: Building02Icon,
    label: navigationMessages.studio,
  },
  connectors: {
    icon: Plug01Icon,
    label: navigationMessages.connectors,
  },
  "action-center": {
    icon: Activity01Icon,
    label: navigationMessages.actionCenter,
  },
};
