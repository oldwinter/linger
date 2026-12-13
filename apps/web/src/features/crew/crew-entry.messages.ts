import { defineMessages } from "@/i18n/messages";

/**
 * Minimal hot-path trigger label for Organize My Crew used by the always-loaded
 * sidebar menus and Simple mode menu. Proactive card and My Rules copy lives in
 * `crew-proactive.messages.ts`, and full dialog copy lives in `crew.messages.ts`,
 * keeping Room Chat and initial JS closures lean.
 */
export const crewEntryMessages = defineMessages("crewEntry", {
  organizeMyCrew: "Organize my crew",
});
