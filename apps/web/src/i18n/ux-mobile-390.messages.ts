import { defineMessages } from "@/i18n/messages";

/** Fork-only UI strings for UX Wave 3A (mobile 390px & narrow viewport polish). */
export const uxMobile390Messages = defineMessages("uxMobile390", {
  addedQuote: "Added quote",
  criterionScore: "{metric} score",
  criterionScoreForOption: "{metric} score for {option}",
  defaultMetricBenefit: "Benefit",
  defaultMetricCost: "Cost",
  defaultQuestion: "What should we choose?",
  defaultSourceLabel: "Room discussion",
  directionForMetric: "Direction for {metric}",
  evidenceKindForCell: "{kind} for {metric} ({option})",
  newMetric: "New metric",
  openSource: "Open source {index}",
  optionWithLetter: "Option {letter}",
  removeMetric: "Remove metric {metric}",
  removeOption: "Remove {option}",
  sourceIdForCell: "{source} for {metric} ({option})",
  verdictNonePassing: "No option clears every gate yet",
  verdictNoOptions: "Add an option to compare choices",
  verdictRecommended: "Recommended · {option}",
  verdictTie: "Tie · review the unresolved items",
  verdictWeightsMissing: "Add a positive weight to compare options",
});
