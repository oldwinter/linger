import { defineMessages } from "@/i18n/messages";

/**
 * Lightweight hot-path labels for My Helpers used by the always-loaded shell,
 * sidebar, room header, and search surfaces.
 * Dialog-only copy lives in `helpers.messages.ts` so it stays lazy-loaded.
 */
export const helperUiMsg = defineMessages("helpers", {
  purposeGoal: "Get something done",
  purposeOngoing: "Ongoing help",
  purposeReference: "Ask anytime",
  purposeUnclassified: "Other helpers",
  archived: "Archived",
  archivedReadOnlyBadge: "Archived · Read-only",
  archivedCannotDispatch:
    "Archived helpers are read-only and cannot start new chats. Restore this helper first.",
  newHelper: "New helper",
  createHelperTitle: "What would you like help with?",
  groupByDefault: "No grouping",
  groupByPurpose: "By purpose",
  groupByComputer: "By computer",
  viewGroupingLabel: "Helper grouping",
  archivedHelpersTitle: "Archived helpers",
  editPurposeAria: "Edit {name} name and purpose",
  archiveHelperAction: "Archive helper",
  archiveSuccess: "{name} archived. You can restore it anytime.",
  restoreSuccess: "{name} restored.",
  removeFromCollaborationDescription:
    "Removes {name} from this collaboration only. The helper itself is not archived or deleted.",
  adjustHelperAction: "Adjust helper",
});
