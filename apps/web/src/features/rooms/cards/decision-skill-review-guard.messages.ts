import { defineMessages } from "@/i18n/messages";

export const skillReviewGuardMessages = defineMessages("skillReviewGuard", {
  actionUnavailable: "Skill review",
  toolsUnverified:
    "Tool permission metadata is incomplete or inconsistent; review cannot be verified.",
  approvalBlocked:
    "Approval is unavailable because required skill review details are missing or inconsistent. You can still decline this request.",
  approvalBlockedHint:
    "Required skill review details are missing or inconsistent.",
});
