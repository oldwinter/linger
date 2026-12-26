import { defineMessages } from "@/i18n/messages";

export const modelRuntimePresetsMessages = defineMessages(
  "localModelsPresets",
  {
    actionApplyReload: "Apply now & reload",
    actionApplyingReload: "Applying & reloading...",
    actionCollapse: "Collapse",
    actionCopyConfig: "Copy configuration",
    actionExpand: "Adjust",
    actionRestoreDefaults: "Restore defaults",
    actionRestoringDefaults: "Restoring...",
    actionSaveNextLoad: "Save for next load",
    actionSavePreset: "Save preset",
    actionSaving: "Saving...",
    badgeCustomSaved: "Custom preset",
    badgeReadOnly: "Read-only",
    badgeUsingDefaults: "Defaults",
    clampedFieldFallback: "setting",
    clampedNotice:
      "Adjusted out-of-range values to safe limits ({fields}) before saving.",
    configCopiedNotice: "Reference configuration copied.",
    configCopyFailedNotice: "Could not copy configuration to clipboard.",
    contextDefaultAndRangeHint: "Auto default {defaultVal} · Max {max}",
    contextLabel: "Context length",
    contextRangeHint: "{min} – {max} tokens",
    desktopOnlyNotice:
      "Pre-load runtime presets are saved directly on this computer in LingerX Desktop.",
    errorGeneric: "Could not update runtime preset: {reason}",
    errorLoadFailed: "Could not read saved preset: {reason}",
    fieldAutoOption: "Auto",
    fieldAutoValue: "Auto · {value}",
    fieldUseAutoAction: "Use auto",
    headingExpert: "Runtime presets",
    headingSimple: "Default run settings",
    hotCacheLabel: "RAM KV cache limit",
    hotCacheRangeHint: "{min} MB – {max} MB",
    loadedStateHint:
      "This model is running now. Save for the next load without interrupting chats, or apply now and reload.",
    loadedStateHintSimple:
      "This model is active now. You can save for the next start, or apply and restart it right away.",
    loadingStateHint: "Loading saved settings...",
    maxTokensLabel: "Max output tokens",
    maxTokensRangeHint: "{min} – {max} tokens",
    memoryGuardLabel: "Memory guard limit (GB)",
    memoryGuardRangeHint: "{min} – {max} GB",
    memorySectionHeading: "Memory & KV cache limits",
    memorySectionHeadingSimple: "Memory & cache limits",
    nonOmlxMemoryHint:
      "Memory and KV cache limits are managed automatically for this engine. Common sampling and context defaults apply on load.",
    nonOmlxMemoryHintSimple:
      "Memory limits are adjusted automatically for this model.",
    readOnlyBody:
      "This model is served by an external engine. LingerX will not modify or restart it; copy the reference configuration below to tune it in your external server.",
    readOnlyBodySimple:
      "This model runs in an external app, so LingerX keeps it read-only. Copy the sample settings below if you want to adjust it there.",
    readOnlyReferenceLabel: "Reference configuration",
    restoredNextLoadNotice:
      "Restored defaults. They will apply on the next load.",
    restoredReloadedNotice: "Restored defaults and reloaded the model.",
    savedNextLoadNotice:
      "Preset saved. It will apply automatically on the next load.",
    savedReloadedNotice: "Preset applied and model reloaded.",
    savedReloadedRestartedNotice:
      "Preset applied, engine restarted with new memory limits, and model reloaded.",
    simpleContextLabel: "Conversation memory length",
    simpleContextOptionLong: "Long",
    simpleContextOptionMax: "Extra long",
    simpleContextOptionShort: "Compact",
    simpleContextOptionStandard: "Standard",
    simpleHotCacheLabel: "Fast memory cache limit",
    simpleMaxTokensLabel: "Single-reply length limit",
    simpleMemoryGuardLabel: "Maximum memory limit (GB)",
    simpleSsdCacheLabel: "Disk cache limit",
    simpleTemperatureLabel: "Creativity",
    simpleTemperatureOptionBalanced: "Balanced",
    simpleTemperatureOptionCreative: "Creative",
    simpleTemperatureOptionFocused: "Focused",
    ssdCacheLabel: "SSD KV cache limit",
    ssdCacheRangeHint: "{min} – {max} GB",
    subtitleExpert:
      "Configure defaults before loading this model. Works offline via the local daemon.",
    subtitleSimple:
      "Optional settings applied automatically whenever this model starts.",
    temperatureLabel: "Temperature",
    temperatureRangeHint: "{min} – {max}",
    unloadedStateHint:
      "Model is not loaded yet. Save your preset now and it will apply automatically when loaded.",
    unloadedStateHintSimple:
      "You can adjust these before starting the model. Saved choices apply automatically next time it starts.",
  },
);
