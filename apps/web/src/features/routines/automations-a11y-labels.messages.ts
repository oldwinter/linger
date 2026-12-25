import { defineMessages } from "@/i18n/messages";

/**
 * Accessible names and target disambiguation labels for global Automations
 * filter controls, room group links, and source-disconnect diagnostic actions.
 */
export const automationsA11yLabelsMessages = defineMessages(
  "automationsA11yLabels",
  {
    filterToolbarLabel: "Automation filters",
    groupAddRoutineInTarget: "Add automation: {target}",
    groupOpenRoomInTarget: "Open chat: {target}",
    showSourceDetailsForTarget: "View details for {target}",
    hideSourceDetailsForTarget: "Hide details for {target}",
    reconnectSourceForTarget: "Reconnect or troubleshoot {target}",
    targetWithKind: "{name} ({kind})",
    targetNumbered: "{name} #{number}",
    targetKindChannel: "Channel",
    targetKindDirect: "Direct",
    targetKindRoom: "Room",
  },
);
