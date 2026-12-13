import { defineMessages } from "@/i18n/messages";

export const remoteRelayMessages = defineMessages("remoteRelay", {
  pageTitle: "LingerX Remote Console",
  pageSubtitle:
    "Connect directly to your desktop TeamHub over end-to-end encrypted Noise_XK without installing an app.",
  e2eeReadyBadge: "Noise_XK E2EE Ready",
  e2eeLockedBadge: "End-to-End Encrypted · Noise_XK",
  routeTierRelay: "Relay Route",
  routeTierLan: "Direct LAN",
  routeTierTailscale: "Tailscale Direct",
  themeLight: "Switch to light theme",
  themeDark: "Switch to dark theme",
  disconnectButton: "Disconnect & Wipe Keys",
  dismissNotice: "Dismiss notice",
  refreshButton: "Refresh",
  disconnectedNotice:
    "Session closed and ephemeral Noise_XK private keys wiped from memory.",
  connectCardTitle: "Pair with your desktop",
  connectCardHint:
    "Open Settings > Phones on your computer, generate a pairing code, copy the pairing link, and paste it below.",
  pairUriLabel: "Pairing URI",
  pairUriPlaceholder: "Paste lingerx://pair?d=…",
  deviceNameLabel: "Browser label",
  deviceNamePlaceholder: "Remote Browser",
  routePreferenceLabel: "Preferred route",
  routeAuto: "Auto",
  routeRelayOnly: "Relay",
  routeLanOnly: "LAN",
  connectButton: "Connect Encrypted",
  connectingButton: "Establishing Noise_XK…",
  previewHost: "Host: {name}",
  previewHostId: "ID {hostId}",
  previewRelays: {
    one: "{count} relay",
    other: "{count} relays",
  },
  previewLan: {
    one: "{count} direct endpoint",
    other: "{count} direct endpoints",
  },
  previewExpiredWarning:
    "This pairing link appears expired. Generate a fresh pairing code on your desktop if connection fails.",
  securityFooter:
    "Your browser generates an ephemeral X25519 key pair in memory only. Relay servers forward opaque ciphertext and cannot read your Rooms or messages.",
  pendingTitle: "Waiting for desktop approval",
  pendingSubtitle:
    "Confirm this 6-digit code in LingerX on {host} to unlock your encrypted browser session.",
  pendingCodeLabel: "Confirmation code",
  pendingWaitingStatus: "Listening on encrypted control channel…",
  pendingCancelButton: "Cancel & Wipe Keys",
  workspaceLabel: "Workspace",
  tabRooms: "Rooms",
  tabNeedsYou: "Needs You",
  roomsEmpty: "No Rooms found in this workspace.",
  roomsSelectPrompt: "Select a Room to view messages.",
  unreadCount: {
    one: "{count} unread",
    other: "{count} unread",
  },
  liveSyncBadge: "Live E2EE stream",
  liveSyncDegradedBadge: "Live sync paused",
  liveSyncReconnectAction: "Reconnect",
  messagesLoading: "Loading encrypted Room history…",
  messagesEmpty: "No messages in this Room yet.",
  messageAuthorAgent: "Agent",
  messageAuthorHuman: "Human",
  messageAuthorSystem: "System",
  messageAuthorUnknown: "Unknown",
  composerLabel: "Message",
  composerPlaceholder: "Send an encrypted message to {room}…",
  sendButton: "Send",
  sendingButton: "Sending…",
  needsYouBanner: {
    one: "{count} action waiting for your approval",
    other: "{count} actions waiting for your approval",
  },
  needsYouOpenAction: "Review",
  needsYouHeading: "Needs You",
  needsYouEmpty: "All caught up. No pending approvals right now.",
  needsYouRoomLabel: "Room: {room}",
  needsYouRequestedBy: "Requested by {name}",
  approveButton: "Approve",
  approvingButton: "Approving…",
  declineButton: "Decline",
  decliningButton: "Declining…",
  decisionApprovedNotice: "Approved: {title}",
  decisionDeclinedNotice: "Declined: {title}",
  decisionStatusPending: "Pending",
  decisionStatusApproved: "Approved",
  decisionStatusDenied: "Declined",
  errorInvalidPairUri:
    "Paste a valid LingerX pairing link starting with lingerx://pair?d=…",
  errorPairUriExpired:
    "This pairing link has expired. Generate a new one on desktop.",
  errorInviteInvalid:
    "Pairing invite is invalid or already used. Create a new pairing code on desktop.",
  errorPhoneRemoved:
    "This browser session was revoked on the desktop. Pair again to reconnect.",
  errorRateLimited:
    "Too many connection attempts. Wait a moment and try again.",
  errorHostOffline:
    "Your desktop computer is currently offline on the Relay. Ensure LingerX is running at home.",
  errorHostSilent:
    "Your desktop computer did not answer in time. Check its network and retry.",
  errorRefusedGeneric: "Desktop refused the remote session ({code}).",
  errorConnectionFailed:
    "Could not establish an encrypted Noise_XK connection. Verify the pairing link and network.",
  errorLoadWorkspaceFailed: "Connected, but failed to load Rooms from TeamHub.",
  errorSendMessageFailed: "Could not send message over the encrypted channel.",
  errorDecisionFailed: "Could not submit decision. Refresh and try again.",
});
