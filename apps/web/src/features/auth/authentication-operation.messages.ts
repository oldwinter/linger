import { defineMessages } from "@/i18n/messages";

/**
 * Timeout copy used by the route authentication deadline wrapper. Shares the
 * `auth` namespace so the rest of `auth.messages.ts` stays off the initial
 * entry bundle until the login or logout flows load.
 */
export const authenticationOperationMessages = defineMessages("auth", {
  timedOut:
    "This step timed out. Try again. Your previous request may have completed.",
});
