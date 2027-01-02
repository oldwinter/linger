import { defineMessages } from "@/i18n/messages";

export const relayChainLingerxMessages = defineMessages("relayChainLingerx", {
  title: "Self-hosted relay standby chain",
  description:
    "Manage multiple self-hosted relay endpoints in priority order. If the primary link drops, traffic fails over automatically and returns once the primary stabilizes, or switch to automatic lowest-latency selection.",
  counterBadge: "Saved {stored}/{maxStored} · Enabled {enabled}/{maxEnabled}",
  policyLabel: "Selection policy",
  policyPriority: "Priority hot-standby",
  policyAutoLatency: "Auto lowest latency",
  probeAction: "Test latency",
  probingAction: "Testing...",
  activeBadge: "Active",
  standbyBadge: "Standby",
  disabledBadge: "Off",
  bareIpPinnedBadge: "Direct IP · Fingerprint pinned",
  bareIpUnpinnedBadge: "Direct IP · Fingerprint needed",
  authTokenStoredBadge: "Token in keychain",
  healthHealthy: "Healthy · {rtt} ms",
  healthDegraded: "Degraded · {rtt} ms",
  healthUnknown: "Not tested",
  healthUnreachable: "Unreachable",
  healthTimeout: "Timed out (skipped)",
  healthPinRequired: "Verify certificate fingerprint",
  healthPinMismatch: "Certificate fingerprint mismatch",
  moveUp: "Move up",
  moveDown: "Move down",
  enableToggleLabel: "Enable relay {name}",
  updateAction: "Update relay...",
  removeAction: "Remove",
  confirmRemoveAction: "Confirm remove",
  emptyState:
    "No self-hosted relays saved yet. Add relays for automatic hot-standby failover with isolated 15-second per-host timeouts.",
  perHostTimeoutNote:
    "Multi-host checks enforce a 15-second per-host timeout so offline nodes never block online hosts.",
  enableCapHint:
    "Simultaneous enabled limit reached ({enabled}/{maxEnabled}). Disable another relay first to enable a different one.",
  addHeading: "Add self-hosted relay",
  addLimitHint:
    "You have reached the 8-relay limit. Remove an older entry before adding another.",
  urlInputLabel: "Relay address",
  urlInputPlaceholder:
    "e.g. wss://relay.example.com or https://203.0.113.10:8443",
  labelInputLabel: "Friendly name (optional)",
  labelInputPlaceholder: "e.g. Home Primary, Tokyo Backup",
  pinInputLabel: "Security certificate fingerprint (recommended for direct IP)",
  pinInputPlaceholder:
    "Paste the server's 64-character or colon-separated fingerprint",
  bareIpHint:
    "Direct IP address detected. Enter the server's security certificate fingerprint to prevent impersonation.",
  advancedPinDetails: "Advanced: exact certificate fingerprint",
  authTokenLabel: "Access token (optional)",
  authTokenPlaceholder:
    "Optional; stored encrypted in OS keychain only and never displayed again",
  addAction: "Add to chain",
  updateDialogTitle: "Update relay address",
  updateDialogTitleWithName: "Update relay address · {name}",
  updateDialogDescription:
    "Replace the relay address in place without re-pairing connected devices. Paired phones and end-to-end encryption keys remain intact.",
  clearPinLabel: "Clear pinned certificate fingerprint (for domain certs)",
  clearTokenLabel: "Remove saved access token from OS keychain",
  confirmUpdate: "Save in-place update",
  cancel: "Cancel",
  updateSuccessNotice:
    "Relay address updated in place. Existing paired devices do not need to re-pair.",
  observedPinHint:
    "Observed server certificate fingerprint (verify against your server before pinning):",
  observedPinUseAction: "Fill fingerprint and update...",
  airgap:
    "Offline mode is active. All relay links and latency tests are paused.",
  hostOnly:
    "For your security, only this computer can modify the self-hosted relay chain.",
  loading: "Checking relay chain...",
  relayLimitExceeded:
    "At most 8 self-hosted relays can be saved. Remove one before adding another.",
  enabledRelayLimitExceeded:
    "At most 5 relays can be enabled at once. Disable one before enabling another.",
  relayDuplicate: "This relay address is already in your chain.",
  relayNotFound: "Relay entry could not be found. Refresh and try again.",
  relayPinInvalid:
    "Certificate fingerprint format is invalid. Paste a 64-character or colon-separated fingerprint.",
  relayPinRequired:
    "This direct-IP relay uses a self-signed certificate. Verify and enter its fingerprint first.",
  keychainUnavailable:
    "System keychain encryption is unavailable. Tokens are never saved in plaintext.",
  invalid:
    "Enter a valid encrypted relay address starting with https:// or wss:// without embedded credentials.",
  unavailable:
    "Could not sync relay chain settings with the local host service. Try again.",
});
