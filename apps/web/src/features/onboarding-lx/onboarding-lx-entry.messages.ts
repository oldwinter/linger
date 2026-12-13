import { defineMessages } from "@/i18n/messages";

/** Tiny eager message slice kept separate so Room Chat initial JS stays lean. */
export const onboardingLxEntryMessages = defineMessages("onboardingLxEntry", {
  guideLabel: "Onboarding Guide",
  pairPhoneLabel: "Pair Phone",
  checklistPill: "Guide {done}/{total}",
});
