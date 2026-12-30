import { defineMessages } from "@/i18n/messages";
import type { Translate } from "@/i18n/language";

export const approvedNoOpMessages = defineMessages("approvedNoOp", {
  notice: '{who} approved "{title}", but no changes were made ({reason})',
  receipt: "Approved - no changes made: {title}",
  detail: "No changes were made - {reason}",
  noChangesNeeded: "no changes were needed",
  preconditionSkipped: "the precondition was already satisfied",
  dryRunOnly: "dry run only",
  abortedBeforeApply: "execution was stopped before applying changes",
  unknownReason: "the executor reported no changes",
});

export function approvedNoOpReason(reason: string | undefined, t: Translate) {
  switch (reason) {
    case "no_changes_needed":
      return t(approvedNoOpMessages.noChangesNeeded);
    case "precondition_skipped":
      return t(approvedNoOpMessages.preconditionSkipped);
    case "dry_run_only":
      return t(approvedNoOpMessages.dryRunOnly);
    case "aborted_before_apply":
      return t(approvedNoOpMessages.abortedBeforeApply);
    default:
      return t(approvedNoOpMessages.unknownReason);
  }
}
