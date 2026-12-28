import { defineMessages } from "@/i18n/messages";

export const skillReviewGuardMessages = defineMessages("skillReviewGuard", {
  actionUnavailable: "Skill review",
  toolsUnverified:
    "Tool permission details are incomplete or inconsistent and cannot be verified.",
  approvalBlocked:
    "Approval is unavailable because required skill review details are missing or inconsistent. You can still decline this request.",
  approvalBlockedReadOnly:
    "Approval is unavailable because required skill review details are missing or inconsistent.",
  approvalBlockedHint:
    "Required skill review details are missing or inconsistent.",
});
