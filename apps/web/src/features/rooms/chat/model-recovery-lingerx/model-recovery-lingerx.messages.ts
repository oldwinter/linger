import { defineMessages } from "@/i18n/messages";

/**
 * Plain-language copy for the in-place model recovery strip and fail-safe
 * local follow-up queue rendered above the Room composer.
 *
 * Strictly avoids developer jargon (no status codes, snake_case tokens,
 * "provider", "fallback", or "timeout") so Simple Mode and Chinese copy stay
 * calm and approachable.
 */
export const modelRecoveryLingerxMessages = defineMessages(
  "modelRecoveryLingerx",
  {
    // Recovery strip landmarks & headings
    stripRegionAria: "Model switch recovery options",
    reasonRateLimited:
      "This model reached its usage limit. Pick another model to keep chatting",
    reasonServiceBusy:
      "This model is busy right now. Pick another model to keep chatting",
    reasonAuthFailed:
      "This model's sign-in needs attention. Switch to another model to keep going",
    reasonModelUnavailable:
      "This model isn't available right now. Pick another model to keep chatting",
    reasonNetworkOffline:
      "You appear to be offline. Switch to a local model to keep chatting",
    reasonAirgapBlocked:
      "Air-Gapped Mode is on. Switch to a local model to keep chatting",
    reasonLocalEngineUnavailable:
      "This local model isn't ready right now. Pick another model to keep chatting",

    // Air-Gap / offline empty local state
    noLocalModelsAirgap:
      "Air-Gapped Mode is on, and no local model is ready on this computer yet",
    noLocalModelsOffline:
      "You're offline, and no local model is ready on this computer yet",
    openLocalModelsCenter: "Open Local Models",

    // Privacy & chip badges
    localBadge: "Local",
    localBadgeHint: "On this device · Data stays on your computer",
    cloudDisclosureBadge: "Cloud · {provider}",
    cloudDisclosureNotice:
      "Your local model couldn't answer. Cloud options below send messages off this device only if you choose one",
    cloudDisclosureChipTitle:
      "Switch to cloud service ({provider}) — data will leave this device",
    providerShortLocalByok: "Custom Cloud",
    providerShortMagpie: "Gateway",

    // Action modes & controls
    modeSwitchAndResend: "Switch & resend",
    modeSwitchOnly: "Switch only",
    modeGroupAria: "Action when picking a model",
    switchAndResendChipTitle: "Switch to {model} and resend your last message",
    switchOnlyChipTitle: "Switch to {model} without resending",
    switchingStatus: "Switching…",
    moreModelsAction: "More models…",
    dismissStripAria: "Dismiss model recovery strip",

    // Feedback & error copy
    switchedOnlyToast: "Switched to {model}",
    switchFailedError:
      "Couldn't switch to that model right now. Try another option or retry.",
    offlineActionBlockedError:
      "You're offline right now. Reconnect before switching models.",
    airgapCloudBlockedError:
      "Air-Gapped Mode blocks cloud models. Pick a local model on this computer.",
    resendFailedAfterSwitchError:
      "Switched to {model}, but resending didn't complete. You can send again from the box below.",
    noOtherModelsHint:
      "No other ready models are available right now. Open More models to configure one.",

    // Fail-safe local queue bar
    queueRegionAria: "Queued follow-up messages",
    queueCountHeader: {
      one: "{count} queued",
      other: "{count} queued",
    },
    queuePausedBadge: "Paused",
    queueEditingBadge: "Editing",
    queuePausedFailureNotice:
      "Last reply failed — queued messages paused so nothing sends automatically",
    queuePausedReloadNotice: {
      one: "Restored {count} queued message after reload — paused until you confirm",
      other:
        "Restored {count} queued messages after reload — paused until you confirm",
    },
    queueHighRiskPausedNotice:
      "Paused because the next queued message needs a privacy check before sending",
    queueEditingNotice:
      "Editing a queued message — auto-send stays held until you save or cancel",
    queueResumeAction: "Resume sending",
    queueResumeDisabledEditingTitle:
      "Save or cancel your current edit before resuming",
    queueResumeDisabledSwitchingTitle:
      "Wait for the model switch to finish before resuming",
    queueEditNextAction: "Edit items",
    queueClearAction: "Clear",
    queueSteerNowAction: "Send now",
    queueSteerNowTitle: "Send this message right away",
    queueEditItemAria: "Edit queued message",
    queueEditItemAction: "Edit",
    queueRemoveItemAria: "Remove queued message",
    queueSaveEditAction: "Save",
    queueCancelEditAction: "Cancel",
    queueEditTextareaAria: "Edit queued message text",
    queueEditEmptyHint: "Enter text or remove this queued item",
    queueFullError:
      "The queue is full. Send, edit, or clear an item before adding more.",
    queueStorageError:
      "Couldn't save your queued message in this browser. Clear space or send it directly.",
    queueMixedOrderBlockedError:
      "Resume or clear your queued messages before queueing attachments or document context.",
    queueSendError:
      "Couldn't send the next queued message. The queue is paused so you can retry or edit.",
  },
);
