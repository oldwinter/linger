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

const segmenter =
  typeof Intl.Segmenter === "function" ? new Intl.Segmenter() : undefined;

/** Skip the shared prefix so even a one-character hint can identify the file. */
export function documentTabHints(tabs: readonly PanelTab[]) {
  const hints = new Map<string, { short: string; mark: string }>();
  const documents = tabs.filter((tab) => tab.kind === "file" && tab.documentId);
  if (documents.length < 2) return hints;

  const names = documents.map(({ title }) => {
    const text = title.trim().normalize();
    return segmenter
      ? Array.from(segmenter.segment(text), (part) => part.segment)
      : Array.from(text);
  });
  // Compare each name with its closest match. An unrelated third document
  // must not hide the difference between two otherwise similar names.
  const differences = names.map((name) => {
    let longest = 0;
    for (const other of names) {
      if (other === name) continue;
      let shared = 0;
      while (name[shared] && name[shared] === other[shared]) shared++;
      longest = Math.max(longest, shared);
    }
    return longest;
  });
  const marks = names.map((name, index) => name[differences[index]!] ?? "");
  const shorts = names.map((name, index) => {
    // Keep some context when the difference is near the end of a long name.
    const limit = 7;
    const start = Math.max(
      0,
      Math.min(differences[index]!, name.length - limit),
    );
    // Never replace just the final character with an ellipsis.
    const text =
      name.length > start + limit + 1
        ? name
            .slice(start, start + limit)
            .join("")
            .replace(/\.$/u, "") + "…"
        : name.slice(start).join("");
    return start ? "…" + text : text;
  });
  // Keep the smallest mark inside the icon target. Use document order when
  // the differing character is missing, ambiguous or wider than one glyph.
  const useMarks =
    marks.every((mark) => /^[\p{L}\p{N}]$/u.test(mark)) &&
    new Set(marks).size === marks.length;
  const useShorts =
    shorts.every(Boolean) && new Set(shorts).size === shorts.length;
  documents.forEach(({ id }, index) => {
    const number = String(index + 1);
    hints.set(id, {
      short: useShorts ? shorts[index]! : number,
      mark: useMarks ? marks[index]! : number,
    });
  });
  return hints;
}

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
