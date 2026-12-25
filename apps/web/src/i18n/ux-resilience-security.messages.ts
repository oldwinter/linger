import { defineMessages } from "@/i18n/messages";

export const uxResilienceSecurityMessages = defineMessages(
  "uxResilienceSecurity",
  {
    // Channels settings & token pairing confirmations
    channelDisconnectTitle: "Disconnect {channel}?",
    channelDisconnectDescription:
      "This unbinds {channel} and stops forwarding messages until you pair it again.",
    channelDisconnectConfirm: "Disconnect channel",
    channelRetryLoad: "Retry",

    // Trust Network confirmations, selected group & countdown
    trustRevokePeerTitle: "Revoke trust for {name}?",
    trustRevokePeerDescription:
      "This permanently revokes encrypted collaboration with {name}. You will need a new invite to reconnect.",
    trustRevokePeerConfirm: "Revoke trust",
    trustCloseGroupTitle: "End isolated group {title}?",
    trustCloseGroupDescription:
      "Ending this group stops encrypted collaboration for all members and cannot be undone.",
    trustCloseGroupConfirm: "End group",
    trustRevokeInviteTitle: "Revoke invite {label}?",
    trustRevokeInviteDescription:
      "Anyone with this invite link or QR code will no longer be able to pair.",
    trustRevokeInviteConfirm: "Revoke invite",
    trustSelectedGroupBadge: "Selected",
    trustExpiresIn: "Expires in {time}",

    // Enterprise quota deletion confirmation
    enterpriseDeleteQuotaTitle: "Delete quota for {scope}?",
    enterpriseDeleteQuotaDescription:
      "Removing this quota immediately lifts its token and concurrency limits for {scope}.",
    enterpriseDeleteQuotaConfirm: "Delete quota",

    // Unified Gateway confirmations & 30s auto-hide
    gatewayLanEnableTitle: "Enable LAN HTTP access?",
    gatewayLanEnableDescription:
      "This exposes the local gateway over unencrypted HTTP on your local network and enforces API key authentication.",
    gatewayLanEnableConfirm: "Enable LAN access",
    gatewayStopTitle: "Stop Unified Gateway?",
    gatewayStopDescription:
      "Connected local clients will lose gateway access until you start it again.",
    gatewayStopConfirm: "Stop gateway",
    gatewayKeyAutoHideHint: "Auto-hides in {seconds}s",
    gatewayKeyAutoHiddenNotice: "API key hidden automatically for safety.",

    // Companion recovery 30s auto-hide
    recoveryAutoHideHint: "Auto-hides in {seconds}s",
    recoveryAutoHiddenNotice:
      "Recovery phrase hidden automatically for safety.",

    // Credential Vault save-error fallback
    vaultSaveFailedFallback:
      "Could not save this entry. Your typed values were kept so you can try again.",

    // Helper workspace overflow badges & delete feedback
    helperMaterialsOverflowBadge: "+{count}",
    helperMaterialsOverflowAria: "{count} more saved materials not shown",
    helperGoalsOverflowBadge: "+{count}",
    helperGoalsOverflowAria: "{count} more completed goals not shown",
    helperDeleteKnowledgeFailed:
      "Could not delete this knowledge source. Try again.",

    // AutoReview loading placeholder
    autoreviewLoadingLabel: "Loading local auto-review settings",

    // Group 3: surfaced errors & retries
    copyFailed: "Could not copy to clipboard. Copy the value manually.",
    airgapToggleFailed: "Could not update Air-Gapped Mode. Try again.",
    remoteMessagesLoadFailed:
      "Could not load conversation messages. Check the connection and try again.",
    remoteApprovalFailed:
      "Pairing approval failed or was cancelled. Try connecting again.",
    styleProfileLoadFailed: "Could not load your local writing style profile.",
    styleProfileAnalyzeFailed:
      "Could not analyze the selected local sources. Try again.",
    styleProfileReadFileFailed: "Could not read one or more selected files.",
    companionDesktopSyncWarn:
      "Cloud setting updated, but local Desktop auto-sync preference could not be saved.",
    companionConflictsLoadFailed: "Could not load sync conflicts.",
    companionSnapshotsLoadFailed: "Could not load backup snapshots.",
    livePanelSharesLoadFailed: "Could not load active share links.",
    usageRefreshFailed:
      "Could not refresh usage metrics. Showing the last loaded snapshot.",
    retryAction: "Retry",
    dismissAction: "Dismiss",
  },
);
