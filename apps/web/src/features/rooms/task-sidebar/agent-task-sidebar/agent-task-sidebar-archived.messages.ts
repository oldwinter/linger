import { defineMessages } from "@/i18n/messages";

export const agentTaskSidebarArchivedMessages = defineMessages(
  "agentTaskSidebarArchivedLingerx",
  {
    automationsArchivedAssistantEmptyPrompt:
      "Automations are paused while {name} is archived. Restore this assistant first to set up new automations.",
    automationsArchivedConversationEmptyPrompt:
      "Automations in this conversation are paused while it is archived. Restore this conversation first to set up new automations.",
    automationsArchivedRoomEmptyPrompt:
      "Automations are paused while this Room is archived. Restore this Room first to set up new automations.",
    emptyArchivedAssistantBody:
      "{name} is archived and read-only, so it won't take on new work. Restore this assistant first to assign new tasks.",
    emptyArchivedConversationBody:
      "This conversation is archived and read-only. Restore this conversation first to add new work items.",
    emptyArchivedRoomBody:
      "This Room is archived and read-only. Restore this Room first to add new work items.",
    emptyArchivedTitle: "No work items",
    tidyMemoryArchivedHint:
      "Paused while this assistant is archived. Click to view saved working memory.",
  },
);
