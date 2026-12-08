import { defineMessages } from "@/i18n/messages";

/**
 * Authoritative client-side copy for Tier C `cli_action_confirmation` cards.
 * Titles, risk badges, and action verbs are strictly derived from the server's
 * static `action_code` and risk metadata so untrusted Agent text can never
 * spoof the card header or confirmation buttons.
 */
export const cliActionCardsMessages = defineMessages("cliActionCards", {
  // Common card chrome, risk badges, countdown, and 2-step arming.
  labelHighRiskCliConfirmation: "High-risk CLI confirmation",
  badgeLowersProtection: "Lowers protection",
  badgeCannotBeUndone: "Cannot be undone",
  badgeSystemChange: "System change",
  requestedBy: "Requested by {name}",
  sectionChange: "Change",
  sectionImpact: "Impact",
  commandPreviewToggle: "Command preview",
  agentRationaleHeading: "Agent's stated reason (unverified)",
  expiresInMinutes: "Expires in ~{minutes}m",
  expiresSoon: "Expires in <1m",
  secondConfirmPrompt: "Review the impact above before continuing.",
  secondConfirmSubmit: "Confirm action",
  expiredNotExecuted: "Expired · Not executed",
  executed: "Executed",
  actionCodeLabel: "Action · {code}",
  unknownActionTitle: "High-risk CLI action",
  unknownActionImpact:
    "Review the frozen change details below before approving this CLI action.",
  unknownActionApprove: "Run action",
  unknownActionDeny: "Keep current",
  unknownActionRunning: "Running…",
  unknownActionDenied: "Not executed",
  frozenDetailsUnavailable:
    "Server-frozen action details are unavailable. This request cannot be approved.",
  diffArrow: "{before} → {after}",
  diffAdded: "Set to {after}",
  diffRemoved: "Remove {before}",

  // Localized labels for stable server-frozen `frozen_diff[].field` keys.
  diffFieldMode: "Protection mode",
  diffFieldRequireAirlock: "Require Privacy Airlock",
  diffFieldTaskKind: "Task type",
  diffFieldRouteTier: "Routing tier",
  diffFieldModel: "Model",
  diffFieldInferenceSource: "Inference source",
  diffFieldVersion: "Version",
  diffFieldSize: "Size",
  diffFieldComputer: "Computer",
  diffFieldPort: "Port",
  diffFieldGatewayTarget: "Gateway target",
  diffFieldGatewayPort: "Gateway port",
  diffFieldRuntime: "Runtime",
  diffFieldMemoryGuard: "Memory guard",
  diffFieldGlossaryTerms: "Glossary terms",
  diffFieldGlossaryCount: "Glossary count",
  diffFieldVaultEntries: "Vault entries",
  diffFieldWindow: "Time window",
  diffFieldScreenRecall: "Screen Recall",
  diffFieldDesktopPin: "Desktop pin",
  diffFieldWidget: "Widget",
  diffFieldRoom: "Room",
  diffFieldRoomState: "Room state",
  diffFieldSetting: "Setting",
  diffFieldStatus: "Status",

  // 1. privacy.mode.downgrade
  privacyModeDowngradeTitle: "Lower Privacy Airlock protection",
  privacyModeDowngradeImpact:
    "Sensitive data sent to cloud models will receive less protection.",
  privacyModeDowngradeApprove: "Lower shield",
  privacyModeDowngradeDeny: "Keep current",
  privacyModeDowngradeApproved: "Protection lowered",
  privacyModeDowngradeDenied: "Kept current",
  privacyModeDowngradeRunning: "Updating…",

  // 2. privacy.routing.downgrade
  privacyRoutingDowngradeTitle: "Lower task routing privacy",
  privacyRoutingDowngradeImpact:
    "This task type will route through a less restrictive privacy level.",
  privacyRoutingDowngradeApprove: "Lower privacy",
  privacyRoutingDowngradeDeny: "Keep current",
  privacyRoutingDowngradeApproved: "Routing updated",
  privacyRoutingDowngradeDenied: "Kept current",
  privacyRoutingDowngradeRunning: "Updating…",

  // 3. privacy.glossary.remove_or_clear
  privacyGlossaryRemoveTitle: "Remove protected glossary terms",
  privacyGlossaryRemoveImpact:
    "Removed terms will no longer be redacted before cloud requests.",
  privacyGlossaryRemoveApprove: "Remove terms",
  privacyGlossaryRemoveDeny: "Keep terms",
  privacyGlossaryRemoveApproved: "Terms removed",
  privacyGlossaryRemoveDenied: "Kept terms",
  privacyGlossaryRemoveRunning: "Removing…",

  // 4. privacy.vault.purge
  privacyVaultPurgeTitle: "Clear session privacy vault",
  privacyVaultPurgeImpact:
    "All in-memory pseudonym mappings for this Room will be removed and existing placeholders can no longer be restored.",
  privacyVaultPurgeApprove: "Clear vault",
  privacyVaultPurgeDeny: "Keep vault",
  privacyVaultPurgeApproved: "Vault cleared",
  privacyVaultPurgeDenied: "Kept vault",
  privacyVaultPurgeRunning: "Clearing…",

  // 5. models.download
  modelsDownloadTitle: "Download local model",
  modelsDownloadImpact: "Downloads local model files to this computer's disk.",
  modelsDownloadApprove: "Download",
  modelsDownloadDeny: "Don't download",
  modelsDownloadApproved: "Downloaded",
  modelsDownloadDenied: "Not downloaded",
  modelsDownloadRunning: "Downloading…",

  // 6. models.remove
  modelsRemoveTitle: "Delete local model",
  modelsRemoveImpact:
    "Removes local model files from disk. Re-downloading will be required later.",
  modelsRemoveApprove: "Delete model",
  modelsRemoveDeny: "Keep model",
  modelsRemoveApproved: "Model deleted",
  modelsRemoveDenied: "Kept model",
  modelsRemoveRunning: "Deleting…",

  // 7. models.load.force_memory
  modelsForceMemoryTitle: "Override 24 GB memory guard",
  modelsForceMemoryImpact:
    "Force-loading this model may cause severe memory pressure or freezes.",
  modelsForceMemoryApprove: "Load anyway",
  modelsForceMemoryDeny: "Cancel load",
  modelsForceMemoryApproved: "Model loaded",
  modelsForceMemoryDenied: "Load cancelled",
  modelsForceMemoryRunning: "Loading…",

  // 8. models.magpie.takeover
  modelsMagpieTakeoverTitle: "Enable Magpie gateway takeover",
  modelsMagpieTakeoverImpact:
    "Routes supported Harness requests through the local Magpie gateway (direct local oMLX stays untouched).",
  modelsMagpieTakeoverApprove: "Enable takeover",
  modelsMagpieTakeoverDeny: "Keep current",
  modelsMagpieTakeoverApproved: "Takeover active",
  modelsMagpieTakeoverDenied: "Kept current",
  modelsMagpieTakeoverRunning: "Switching…",

  // 9. models.magpie.restore
  modelsMagpieRestoreTitle: "Restore direct Harness routing",
  modelsMagpieRestoreImpact:
    "Stops Magpie takeover and restores direct routing for supported Harnesses (direct local oMLX stays untouched).",
  modelsMagpieRestoreApprove: "Restore direct",
  modelsMagpieRestoreDeny: "Keep Magpie",
  modelsMagpieRestoreApproved: "Direct restored",
  modelsMagpieRestoreDenied: "Kept Magpie",
  modelsMagpieRestoreRunning: "Restoring…",

  // 10. ambient.recall.enable
  ambientRecallEnableTitle: "Enable Screen Recall capture",
  ambientRecallEnableImpact:
    "Starts periodic local screen capture and OCR indexing on this computer.",
  ambientRecallEnableApprove: "Enable capture",
  ambientRecallEnableDeny: "Keep off",
  ambientRecallEnableApproved: "Capture enabled",
  ambientRecallEnableDenied: "Kept off",
  ambientRecallEnableRunning: "Enabling…",

  // 11. ambient.recall.delete_recent
  ambientRecallDeleteTitle: "Delete recent Screen Recall history",
  ambientRecallDeleteImpact:
    "Permanently removes recent local screen captures and cannot be undone.",
  ambientRecallDeleteApprove: "Delete history",
  ambientRecallDeleteDeny: "Keep history",
  ambientRecallDeleteApproved: "History deleted",
  ambientRecallDeleteDenied: "Kept history",
  ambientRecallDeleteRunning: "Deleting…",

  // 12. widgets.desktop_pin
  widgetsDesktopPinTitle: "Pin floating desktop widget",
  widgetsDesktopPinImpact:
    "Places an always-on-top live card over desktop windows. Confirm the source is trusted.",
  widgetsDesktopPinApprove: "Pin to desktop",
  widgetsDesktopPinDeny: "Keep in Room",
  widgetsDesktopPinApproved: "Pinned to desktop",
  widgetsDesktopPinDenied: "Not pinned",
  widgetsDesktopPinRunning: "Pinning…",

  // 13. room.archive
  roomArchiveTitle: "Archive Room",
  roomArchiveImpact: "Pauses active Routines in this Room until restored.",
  roomArchiveApprove: "Archive Room",
  roomArchiveDeny: "Keep active",
  roomArchiveApproved: "Room archived",
  roomArchiveDenied: "Kept active",
  roomArchiveRunning: "Archiving…",

  // 14. prefs.security.change
  prefsSecurityChangeTitle: "Change security preference",
  prefsSecurityChangeImpact: "Updates a security-sensitive LingerX preference.",
  prefsSecurityChangeApprove: "Apply change",
  prefsSecurityChangeDeny: "Keep current",
  prefsSecurityChangeApproved: "Change applied",
  prefsSecurityChangeDenied: "Kept current",
  prefsSecurityChangeRunning: "Applying…",

  // 15. models.kit.apply
  modelsKitApplyTitle: "Apply local model kit update",
  modelsKitApplyImpact:
    "Installs the staged local inference engine update on this computer.",
  modelsKitApplyApprove: "Apply update",
  modelsKitApplyDeny: "Keep current",
  modelsKitApplyApproved: "Update applied",
  modelsKitApplyDenied: "Not applied",
  modelsKitApplyRunning: "Applying…",

  // 16. models.source.switch
  modelsSourceSwitchTitle: "Switch model inference source",
  modelsSourceSwitchImpact:
    "Routes model inference requests to a different local or external provider.",
  modelsSourceSwitchApprove: "Switch source",
  modelsSourceSwitchDeny: "Keep current",
  modelsSourceSwitchApproved: "Source switched",
  modelsSourceSwitchDenied: "Kept current",
  modelsSourceSwitchRunning: "Switching…",
});
