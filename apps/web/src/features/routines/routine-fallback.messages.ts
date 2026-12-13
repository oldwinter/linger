import { defineMessages } from "@/i18n/messages";

/**
 * Fallback labels used when a Routine cadence or trigger source arrives with
 * an unknown or omitted wire value.
 */
export const routineFallbackMessages = defineMessages("routineFallbacks", {
  customSchedule: "Custom schedule",
  eventSourceOther: "External event",
});
