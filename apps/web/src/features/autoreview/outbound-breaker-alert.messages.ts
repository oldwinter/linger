import { defineMessages } from "@/i18n/messages";

export const outboundBreakerAlertMessages = defineMessages(
  "autoreviewOutbound",
  {
    heading: "Automatic access needs your attention",
    explicitDenialTitle: "Access paused for {target}",
    explicitDenialBody:
      "The site declined automatic access. Future requests are paused and will not retry in the background.",
    temporaryHaltTitle: "Access paused for {target}",
    temporaryHaltBody:
      "Repeated temporary failures paused automatic access. Resume it when you are ready.",
    cooldownTitle: "Waiting before trying {target} again",
    cooldownBody:
      "The site is temporarily busy. We are waiting before access resumes.",
    expectedResume: "Expected to resume {until} ({remaining})",
    noResumeTime: "We will check again when the site is ready.",
    manualResumeAction: "Resume access",
    resetAllAction: "Resume all access",
    resetFailed:
      "We could not resume access yet. Other sites remain unchanged.",
  },
);
