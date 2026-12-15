import {
  CheckListIcon,
  ComputerTerminal01Icon,
  File01Icon,
  Globe02Icon,
  InformationCircleIcon,
  LayoutGridIcon,
  Pulse01Icon,
  RoboticIcon,
  Settings01Icon,
} from "@hugeicons/core-free-icons";
import Files01Icon from "@hugeicons/core-free-icons/Files01Icon";
import MessageMultiple02Icon from "@hugeicons/core-free-icons/MessageMultiple02Icon";
import TimeScheduleIcon from "@hugeicons/core-free-icons/TimeScheduleIcon";
import WorkflowCircle06Icon from "@hugeicons/core-free-icons/WorkflowCircle06Icon";

import type { IconSvgElement } from "@/components/ui/icon";

import {
  isPanelCollectionTab,
  type PanelTab,
  type PanelTabKind,
} from "./panel-tab-types";

/**
 * Shared iconography for the right sidebar tab strip, the "+" add-view menu,
 * and the empty-state launcher. Collection views (such as the Files library)
 * share this mapping so every entry point uses the same crisp 16px glyph.
 */
export const PANEL_CREATE_ICONS: Record<PanelTabKind, IconSvgElement> = {
  agentActivity: Pulse01Icon,
  taskActivity: Pulse01Icon,
  agentInfo: RoboticIcon,
  agentTasks: CheckListIcon,
  file: Files01Icon,
  thread: MessageMultiple02Icon,
  roomSettings: Settings01Icon,
  roomInfo: InformationCircleIcon,
  routines: TimeScheduleIcon,
  livePanels: LayoutGridIcon,
  collaboration: WorkflowCircle06Icon,
  terminals: ComputerTerminal01Icon,
  url: Globe02Icon,
};

export function resolvePanelCreateIcon(kind: PanelTabKind): IconSvgElement {
  return PANEL_CREATE_ICONS[kind] ?? File01Icon;
}

export function resolvePanelTabIcon(
  tab: Pick<PanelTab, "documentId" | "kind">,
): IconSvgElement {
  if (tab.kind === "file") {
    return tab.documentId ? File01Icon : Files01Icon;
  }
  return resolvePanelCreateIcon(tab.kind);
}

export function resolvePanelTabIconName(
  tab: Pick<PanelTab, "actorId" | "documentId" | "kind">,
): string {
  if (tab.kind === "agentInfo" && tab.actorId) return "agentInfo-avatar";
  if (tab.kind === "agentActivity" && tab.actorId)
    return "agentActivity-avatar";
  if (tab.kind === "file") {
    return isPanelCollectionTab(tab as PanelTab)
      ? "files-collection"
      : "file-document";
  }
  return tab.kind;
}
