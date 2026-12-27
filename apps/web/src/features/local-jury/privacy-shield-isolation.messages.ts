import { defineMessages } from "@/i18n/messages";

export const privacyShieldIsolationMessages = defineMessages(
  "privacyShieldIsolation",
  {
    approveMaskOnlyAction: "Mask & allow",
    unverifiedOriginBlockedBody:
      "Approve local masking so raw secrets stay on this computer. After approving, return to the original chat to review and continue manually.",
    popoverUnverifiedOriginHint:
      "Original chat unconfirmed — return to that chat to continue manually after approving.",
    manualContinueToast:
      "Approved local masking, but the original chat could not be confirmed. Return to the original chat to review and continue manually.",
    manualContinueBannerTitle:
      "Approved · continue manually in the original chat",
    manualContinueBannerBody:
      "No message was sent automatically. Review the original chat and continue when ready.",
    manualContinueBannerBodyOtherRoom:
      "No message was sent automatically. Switch back to {roomName} to review and continue.",
    manualContinueGoToOriginRoom: "Go to {roomName}",
    manualContinueGoToOriginRoomAria: "Return to original chat {roomName}",
    manualContinueDismiss: "Got it",
    manualContinueDismissAria: "Close privacy continuation notice",
  },
);
