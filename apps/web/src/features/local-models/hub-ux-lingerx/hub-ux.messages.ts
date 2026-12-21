import { defineMessages } from "@/i18n/messages";

export const localModelsHubUxMessages = defineMessages("localModelsHubUx", {
  // Fit filter ("Fits my computer")
  fitFilterGroupAria: "Filter local models by computer compatibility",
  fitFilterToggleLabel: "Fits my computer",
  fitFilterToggleWithCount: "Fits my computer ({count})",
  fitFilterActiveHint:
    "Showing models that can run right now on this computer.",
  fitFilterAutoSwitchedBadge: "Auto-matched size",
  fitFilterAutoSwitchedHint:
    "Automatically switched to a lighter version that fits this computer right now.",
  fitFilterEmptyTitle: "No models fit this computer right now",
  fitFilterEmptyCombinedTitle: "No vision models fit this computer right now",
  fitFilterEmptyBody:
    "No listed models fit within this computer's currently available memory. Clear the filter to inspect all models or close heavy apps to free memory.",
  fitFilterEmptyCombinedBody:
    "No image-capable models match both filters right now. Clear filters to browse all local models.",
  fitFilterClearButton: "Clear filters",

  // Inline quantization selector
  quantSelectorAria: "Choose version for {name}: {current}",
  quantSelectorListboxAria: "Versions for {name}",
  quantSelectorHeader: "Choose version",
  quantSelectorHeaderExpert: "Quantization & size",
  quantTriggerCompact: "{label} · {size}",
  quantTierUltraLight: "Ultra-light",
  quantTierLight: "Light & compact",
  quantTierBalanced: "Balanced",
  quantTierHighQuality: "High quality",
  quantTierNearLossless: "Near-lossless",
  quantFitFitsNow: "Fits this computer",
  quantFitTight: "Tight memory",
  quantFitExceeds: "Exceeds memory",
  quantStatusLoaded: "Running",
  quantStatusLoading: "Starting",
  quantStatusDownloading: "Downloading",
  quantStatusDownloaded: "Downloaded",
  quantStatusFailed: "Needs retry",
  quantBadgeRecommended: "Recommended",
  quantVariantSelectAction: "Select",
  quantVariantSelectedBadge: "Selected",

  // Fluency rating & measured-speed-first badge
  fluencyTierSilky: "Silky",
  fluencyTierSmooth: "Smooth",
  fluencyTierModerate: "Moderate",
  fluencyTierStrained: "Strained",
  fluencyMeasuredSimple: "{tier} · Measured",
  fluencyMeasuredExpert: "{tier} · Measured {speed} tok/s",
  fluencyEstimatedShort: "Est. {tier}",
  fluencyMeasuredTooltipSimple: "Measured from real replies on this computer.",
  fluencyMeasuredTooltipExpert:
    "Measured decode speed on this computer ({speed} tok/s).",
  fluencyEstimatedTooltipSimple:
    "Estimated from this computer's specs. Updates to actual speed after your first run.",
  fluencyEstimatedTooltipExpert:
    "Estimated from hardware (~{speed} tok/s). Updates to measured speed after your first run.",
  fluencyAriaMeasuredSimple:
    "Fluency rating: {tier}, measured on this computer",
  fluencyAriaMeasuredExpert:
    "Fluency rating: {tier}, measured {speed} tokens per second",
  fluencyAriaEstimatedSimple: "Estimated fluency rating: {tier}",
  fluencyAriaEstimatedExpert:
    "Estimated fluency rating: {tier}, about {speed} tokens per second",
});
