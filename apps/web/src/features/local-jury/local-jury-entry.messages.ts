import { defineMessages } from "@/i18n/messages";

export const localJuryEntryMessages = defineMessages("localJury", {
  shieldInlineDecisionAutoResumePrompt:
    "Continue the previous response now that privacy masking is approved.",
  slashSectionRoomActions: "Room actions",
  slashJuryCommand: "/jury",
  slashJuryTitle: "Local Jury",
  slashJuryDescription:
    "Run a 1-card traffic-light verdict across perspectives without spamming the room",
  slashJuryHint: "Tip: type /jury followed by a topic and press Enter",
});
