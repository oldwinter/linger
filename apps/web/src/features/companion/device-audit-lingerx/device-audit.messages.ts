import { defineMessages } from "@/i18n/messages";

export const deviceAuditLingerxMessages = defineMessages("deviceAuditLingerx", {
  cardTitle: "Device activity log",
  retentionBadge: "Last {days} days · up to {max} entries",
  privacyGuarantee:
    "Records connection and security events only. Never stores conversations, commands, or file paths.",
  inactivityPolicyHint:
    "Paired devices inactive for {revokeDays} days are automatically revoked, with a warning {leadDays} days before expiry.",
  checkAction: "Check activity",
  checkingAction: "Checking...",
  expandAction: "Show log",
  collapseAction: "Collapse",
  showAllAction: "Show all {count} entries",
  showLessAction: "Show recent entries",
  filterLabel: "Filter device activity",
  filterAll: "All",
  filterDevice: "Pairing & links",
  filterSecurity: "Revocations",
  filterRelay: "Relay changes",
  emptyState:
    "No recent paired-device activity in the past 30 days. Connection and security events will appear here automatically.",
  emptyFilterState: "No matching events for this filter.",
  hostOnly:
    "For your security, the device activity log is only viewable on this computer.",
  airgapHint:
    "Offline mode is active. Relay changes and activity checks are paused.",
  loading: "Loading device activity...",
  unavailable:
    "Could not load device activity from the local host service. Try again.",
  sweepRevokedNotice:
    "Automatically revoked {count} paired device(s) inactive for over 90 days.",
  sweepCleanNotice:
    "Activity checked. No paired devices needed automatic revocation.",
  outcomeOk: "Normal",
  outcomeWarning: "Security",
  outcomeBlocked: "Blocked",
  eventPaired: "Device paired",
  eventConnected: "Device connected",
  eventDisconnected: "Device disconnected",
  eventRevokedManual: "Device manually revoked",
  eventRevokedInactive90d: "Auto-revoked after {days} days inactive",
  eventRevokedInactiveGeneric: "Auto-revoked due to inactivity",
  eventRelaySwitched: "Active relay switched",
  eventRelayDisabled: "Self-hosted relay disabled",
  eventRelayRemoved: "Self-hosted relay removed",
  viaRelayDetail: "Via {relay}",
  inactivityWarningBadge: "Inactive · auto-revokes in {days}d",
  inactivityWarningHint:
    "Reconnect to refresh activity, or revoke this device now.",
  impactDisableDevices:
    "Disabling this relay may take {count} paired device(s) offline: {devices}",
  impactRemoveDevices:
    "Removing this relay may take {count} paired device(s) offline: {devices}",
  impactDisableLastRelay:
    "Disabling this leaves no enabled self-hosted relays, so remote devices will be unable to connect through self-hosted relays.",
  impactRemoveLastRelay:
    "Removing this leaves no enabled self-hosted relays, so remote devices will be unable to connect through self-hosted relays.",
  impactDisableUnavailable:
    "Unable to check online device impact right now. Disabling this relay may disconnect remote devices currently in use. Continue disabling?",
  impactRemoveUnavailable:
    "Unable to check online device impact right now. Removing this relay may disconnect remote devices currently in use.",
  impactUnavailableNote:
    "Live device connection status could not be checked; shown impact is estimated from local records.",
  impactFailoverNote:
    "Connected devices may briefly reconnect before switching to another enabled relay.",
  confirmDisableAction: "Confirm disable",
  confirmRemoveAction: "Confirm remove",
  cancelAction: "Cancel",
  deviceListSeparator: ", ",
  loadingImpact: "Checking affected paired devices...",
});
