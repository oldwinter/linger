import { defineMessages } from "@/i18n/messages";

export const teachTaskEntryMessages = defineMessages("teachTaskEntry", {
  actionLabel: "Show Assistant How",
  actionShortLabel: "Show How",
  slashCommand: "/teach",
  slashTitle: "Show Assistant How",
  slashDescription:
    "Demonstrate a workflow once to turn it into a tested personal Skill and Automation.",
  slashHint:
    "Passwords and verification codes are masked automatically. Microphone stays off.",
  browserEntryTooltip:
    "Record your steps in this browser view and turn them into a reusable Skill",
  automationsEntryTooltip:
    "Demonstrate a task once instead of writing instructions from scratch",
});
