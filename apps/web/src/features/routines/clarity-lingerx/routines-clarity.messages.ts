import { defineMessages } from "@/i18n/messages";

export const routinesClarityMessages = defineMessages("routinesClarity", {
  quietPillSimpleAllClear: "Quietly checked {time} \u00b7 All clear",
  quietPillExpertAllClear: "Quiet check {time} \u00b7 {name}",
  quietPillExpertMulti: "Quiet check {time} \u00b7 {name} ({count} total)",
  quietPillSourceWarning: "Source needs check \u00b7 {time}",
  quietPillAria:
    "Last quiet check at {time}. Open automations to inspect details",
  quietPillSourceWarningAria:
    "An automation source needs attention. Last quiet check at {time}. Open automations",
  quietPillFallbackName: "Automation",
  rowQuietAllClear: "Last quiet check {time} \u00b7 All clear",
  rowTechnicalDetailsHint: "View schedule & technical details",
});
