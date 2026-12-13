import { defineMessages } from "@/i18n/messages";

/**
 * Lightweight hot-path labels for My Helpers used by the always-loaded shell,
 * sidebar, room header, message row, and search surfaces.
 * Dialog-only copy lives in `helpers.messages.ts` so it stays lazy-loaded.
 */
export const helperSurfaceMessages = defineMessages("helpers", {
  purposeGoal: "Get something done",
  purposeOngoing: "Ongoing help",
  purposeReference: "Ask anytime",
  purposeUnclassified: "Other helpers",
  archived: "Archived",
  archivedReadOnlyBadge: "Archived · Read-only",
  newHelper: "New helper",
  createHelperTitle: "What would you like help with?",
  groupByDefault: "Default order",
  groupByPurpose: "By purpose",
  groupByComputer: "By computer",
  archivedHelpersTitle: "Archived helpers",
  editPurposeAria: "Edit {name} name and purpose",
  archiveHelperAction: "Archive helper",
  archiveSuccess: "{name} archived. You can restore it anytime.",
  restoreSuccess: "{name} restored.",
  removeFromCollaborationDescription:
    "Removes {name} from this collaboration only. The helper itself is not archived or deleted.",
  adjustHelperAction: "Adjust helper",
});
