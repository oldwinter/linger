import { defineMessages } from "@/i18n/messages";

/**
 * Accessible names for global Automations filter controls, room group links,
 * and source-disconnect diagnostic actions.
 */
export const automationsA11yLabelsMessages = defineMessages(
  "automationsA11yLabels",
  {
    filterToolbarLabel: "Automation filters",
    groupOpenRoomInTarget: "Open conversation in {target}",
    showSourceDetailsForTarget: "View details for {target}",
    hideSourceDetailsForTarget: "Hide details for {target}",
    reconnectSourceForTarget: "Reconnect or troubleshoot {target}",
  },
);
