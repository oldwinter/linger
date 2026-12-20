import { agentDisplayName } from "@/features/teamhub/starter-agent-text";
import { type Translate, translate } from "@/i18n/language";
import type { Message } from "@/i18n/messages";

import { roomSurfaceMessages } from "../room-surface.messages";
import {
  isPanelCollectionTab,
  type PanelTab,
  type PanelTabKind,
} from "./panel-tab-types";
import { sidePanelMessages as m } from "./side-panel.messages";

/** Collection tabs are named after their kind, so the name follows the language. */
const collectionTitles: Partial<Record<PanelTabKind, Message>> = {
  agentTasks: m.tasksTab,
  file: m.filesTab,
  roomSettings: roomSurfaceMessages.roomSettings,
  roomInfo: m.roomInfo,
  routines: roomSurfaceMessages.routinesAction,
  livePanels: m.livePanelsTab,
  collaboration: m.collaboration,
  terminals: m.terminals,
};

// Tabs saved by earlier versions carry the English wording in their title.
const savedAgentPrefix = /^Agent · /;
const savedTasksPrefix = /^Tasks · /;
const savedActivityPrefix = /^Activity · /;
const savedUntitled = "Untitled";

/**
 * Words a saved tab for the screen. A tab is saved with a name only (an
 * Agent, a Document, a page, the start of a Message), never with wording, so
 * a saved tab reads in the language on screen.
 *
 * The full label is shared by expanded tabs, tooltips and accessible names.
 * Only the active tab uses the shorter name in the intermediate layout.
 */
export function panelTabText(
  tab: PanelTab,
  t: Translate = translate,
): { label: string; name: string } {
  if (tab.kind === "agentTasks" && tab.actorId) {
    const storedName = tab.title.replace(savedTasksPrefix, "");
    const name = storedName
      ? agentDisplayName(storedName, t)
      : t(m.agentFallbackName);
    return { label: t(m.agentTasksTab, { name }), name };
  }
  if (tab.kind === "agentInfo" || tab.kind === "agentActivity") {
    const agent = tab.kind === "agentInfo";
    const storedName = tab.title.replace(
      agent ? savedAgentPrefix : savedActivityPrefix,
      "",
    );
    const name = storedName
      ? agentDisplayName(storedName, t)
      : t(m.agentFallbackName);
    return { label: t(agent ? m.agentTab : m.activityTab, { name }), name };
  }
  const collection = isPanelCollectionTab(tab)
    ? collectionTitles[tab.kind]
    : undefined;
  const label = collection
    ? t(collection)
    : !tab.title || (tab.kind === "thread" && tab.title === savedUntitled)
      ? t(m.untitledTab)
      : tab.title;
  if (tab.kind === "taskActivity") {
    return { label: t(m.taskActivityTab, { name: label }), name: label };
  }
  return { label, name: label };
}
