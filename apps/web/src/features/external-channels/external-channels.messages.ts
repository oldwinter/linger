import { defineMessages } from "@/i18n/messages";

/**
 * Per-Agent external channel bindings (Slack, GitHub, Linear), "Who can ask"
 * allowlist management, linked external threads, and external access request
 * Typed Card copy.
 */
export const externalChannelsMessages = defineMessages("externalChannels", {
  sectionTitle: "External channels & Who can ask",
  sectionDescription:
    "Connect Slack, GitHub, or Linear for bidirectional threads. Only you and allowlisted users can trigger this Agent; write approvals always stay locked to you and non-owner replies carry an attribution watermark.",
  providerSlack: "Slack",
  providerGitHub: "GitHub",
  providerLinear: "Linear",

  // Who can ask allowlist
  askersTitle: "Who can ask",
  askersCount: "{active} / {max} active",
  askersLoading: "Loading allowed askers...",
  askersLoadError: "Could not load allowed askers.",
  askersEmpty:
    "Only you can trigger this Agent externally. Grant colleagues here or approve their access request card.",
  addAsker: "Allow person",
  cancelAddAsker: "Cancel",
  askerProviderLabel: "Channel",
  askerWorkspaceLabel: "Workspace or repository ID",
  askerWorkspacePlaceholder: "e.g. T012345, acme/core, or Linear org ID",
  askerUserIdLabel: "External user ID or handle",
  askerUserIdPlaceholder: "e.g. U99999 or alice",
  askerDisplayNameLabel: "Display name (optional)",
  askerDisplayNamePlaceholder: "Shown in attribution watermark",
  saveAsker: "Grant access",
  savingAsker: "Granting...",
  revokeAsker: "Revoke",
  revokeAskerLabel: "Revoke access for {name}",
  revokeAskerConfirmTitle: "Revoke access for {name}?",
  revokeAskerConfirmDescription:
    "{name} ({provider} · {workspace}) will no longer be able to trigger this Agent externally. You can grant access again later.",
  revokeAskerConfirmAction: "Revoke access",
  revokeAskerSuccess: "Access revoked for {name}.",
  askerStatusActive: "Active",
  askerStatusRevoked: "Revoked",
  askerWorkspaceRequired: "Enter a workspace or repository ID.",
  askerUserIdRequired: "Enter an external user ID or handle.",

  // Channel bindings
  bindingsTitle: "Connected external channels",
  bindingsLoading: "Loading connected channels...",
  bindingsLoadError: "Could not load connected channels.",
  bindingsEmpty:
    "No external channels connected yet. Connect Slack, GitHub, or Linear to bridge threads with zero open ports via Relay.",
  addBinding: "Connect channel",
  cancelAddBinding: "Cancel",
  bindingProviderLabel: "Provider",
  bindingWorkspaceIdLabel: "Workspace / repo / org ID",
  bindingWorkspaceIdPlaceholder: "e.g. T012345 or acme/core",
  bindingWorkspaceNameLabel: "Display label (optional)",
  bindingWorkspaceNamePlaceholder: "e.g. Acme Engineering",
  bindingBotIdLabel: "Bot user or app ID (optional)",
  bindingBotIdPlaceholder: "e.g. UBOT01",
  bindingBotHandleLabel: "Mention handle (optional)",
  bindingBotHandlePlaceholder: "e.g. codebot",
  bindingOwnerUserLabel: "Your external user ID (optional)",
  bindingOwnerUserPlaceholder: "Treated as Owner without watermark",
  bindingSigningSecretLabel: "Webhook signing secret (optional, write-only)",
  bindingSigningSecretPlaceholder: "Encrypted at rest; never read back",
  bindingMirrorOwnerLabel:
    "Mirror my LingerX replies back to the external thread",
  saveBinding: "Save connection",
  savingBinding: "Saving...",
  bindingEnabled: "Enabled",
  bindingDisabled: "Disabled",
  bindingSecretConfigured: "Signing secret saved",
  bindingRouteLabel: "Relay route: {routeId}",
  bindingEnableAction: "Enable {workspace}",
  bindingDisableAction: "Disable {workspace}",
  bindingRemoveAction: "Disconnect {workspace}",
  bindingRemove: "Remove",
  bindingRemoveConfirmTitle: "Remove {workspace}?",
  bindingRemoveConfirmDescription:
    "Removes the {provider} channel connection and its saved webhook signing secret. Existing linked threads stop receiving updates until you reconnect.",
  bindingRemoveConfirmAction: "Remove connection",
  bindingRemoveSuccess: "Removed {workspace} connection.",
  bindingWorkspaceRequired: "Enter a workspace, repository, or org ID.",

  // Linked external threads
  threadsTitle: "Linked external threads",
  threadsLoading: "Loading linked threads...",
  threadsLoadError: "Could not load linked threads.",
  threadsEmpty: "No external threads linked to this Agent yet.",
  actionFailed: "Action failed. Try again.",
  threadTriggeredByOwner: "Started by you",
  threadTriggeredByAsker: "Asked by {name}",
  threadMutedBadge: "Muted",
  threadLeave: "Leave thread",
  threadLeaveAction: "Leave and mute thread {thread}",
  threadLeaveConfirmTitle: "Leave external thread?",
  threadLeaveConfirmDescription:
    "Mutes {provider} thread {thread} so this Agent stops replying there automatically.",
  threadLeaveConfirmAction: "Leave thread",
  threadLeaveSuccess: "Left and muted thread {thread}.",
  openInLinger: "Open in LingerX",

  // external_access_request Typed Card view
  accessRequestProviderLabel: "Channel",
  accessRequestWorkspaceLabel: "Workspace",
  accessRequestRequesterLabel: "Requester",
  accessRequestThreadLabel: "Thread",
  accessRequestPreviewLabel: "Untrusted message preview",
  accessRequestOpenExternal: "Open source thread",
  accessRequestSecurityNote:
    "Granting allows this person to ask {agent}. Write approvals remain locked to you, and outbound replies automatically append an attribution watermark.",
});
