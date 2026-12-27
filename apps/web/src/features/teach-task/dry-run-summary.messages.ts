import { defineMessages } from "@/i18n/messages";

/** Localized preflight issues and local dry-run preview summaries for Teach-a-Task. */
export const teachTaskDryRunSummaryMessages = defineMessages(
  "teachTaskDryRunSummary",
  {
    preflightNoSteps: "Add at least one step to the playbook before testing.",
    preflightNoTitle: "Give this Skill a clear name.",
    preflightUnmaskedSecret:
      "Found unmasked secret-looking text in the Skill document.",
    localSummarySteps: "Verified {count} step(s)",
    localSummaryMasked: "{count} masked input(s) protected",
    localSummaryRedlines: "{count} approval redline(s) active",
    localSummarySample: "sample: {sample}",
  },
);
