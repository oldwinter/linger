import { defineMessages } from "@/i18n/messages";

/**
 * Isolated Everyday / Engineering shell declutter copy shard.
 * Chinese translations live exclusively in
 * `apps/web/src/i18n/locales/lingerx/shell-declutter-lingerx.zh-CN.json` so
 * shared `zh-CN.json` stays untouched (0 B delta).
 */
export const shellDeclutterMessages = defineMessages("shellDeclutterLx", {
  card2Subtitle:
    "Everything starts cleanly in Everyday Mode. Switch to Engineering Mode anytime from the menu.",
  step1CustomizeDisclosure: "Customize shortcut & tray (optional)",
  radarCalmSummaryDesktop:
    "Runs securely on this computer — core data stays local.",
  radarCalmSummaryWeb: "Connected to your workspace — core data stays local.",
  radarTechDetailsLabel: "Technical details",
  starterChatDesc:
    "Jump straight into a calm, distraction-free Everyday conversation.",
  checklistHide: "Hide checklist",
  milestoneFirstChatTitle: "Send your first message with Another Me",
  milestoneFirstChatDesc:
    "Start a conversation and see how Another Me helps right from your workspace.",
  milestoneEngineeringTitle: "Try Engineering Mode when you need full tools",
  milestoneEngineeringDesc:
    "Explore the Engineering Mode workspace (you can switch back to Everyday Mode anytime in Settings).",
  everydayEmptyTitle: "Start your first conversation",
  everydayEmptyBody:
    "Keep conversations, assistants, and shared files together in one calm workspace.",
  everydayEmptyCta: "New conversation",
});
