import { defineMessages } from "@/i18n/messages";

export const precheckMessages = defineMessages("routinePrecheck", {
  syntax:
    "Use an allowed read-only command, such as gh pr list or git status. Use single quotes for literal arguments. Double quotes, pipes and variable expansion are not allowed.",
  invalid:
    "Check the read-only command and use single quotes for literal arguments.",
});
