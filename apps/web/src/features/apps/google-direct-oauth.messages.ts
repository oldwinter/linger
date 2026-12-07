import { defineMessages } from "@/i18n/messages";

/**
 * Self-hosted Direct Google OAuth settings card inside Connected Apps.
 */
export const googleDirectOAuthMessages = defineMessages("googleDirectOAuth", {
  cardTitle: "Direct Google OAuth (Self-Hosted / No Composio)",
  cardSubtitle:
    "Connect Gmail, Google Calendar, and Google Drive directly with your own Google Cloud OAuth credentials stored locally via OS Keychain or an owner-only encrypted local file.",
  loading: "Loading Direct Google OAuth status...",
  loadFailed: "Direct Google OAuth status is unavailable.",
  statusConnected: "Connected",
  statusConfigured: "Configured",
  statusExpired: "Token expired",
  statusError: "Needs attention",
  statusNotConfigured: "Not configured",
  tokenHealthy: "Token healthy",
  tokenNeedsRefresh: "Needs re-authorization",
  tokenExpiresAt: "Expires {time}",
  connectedAccount: "Account: {email}",
  storageUnavailable:
    "Secret encryption storage is unavailable on this deployment. Set TEAMHUB_SECRET_ENCRYPTION_KEY or LINGER_SECRET_SEED before saving a Client Secret.",
  servicesHeading: "Google service auth mode (Composio vs Direct OAuth)",
  serviceGmail: "Gmail",
  serviceCalendar: "Google Calendar",
  serviceDrive: "Google Drive",
  authModeDirect: "Local Direct OAuth",
  authModeComposio: "Composio",
  authModeBoth: "Both active ({preferred} preferred)",
  authModeNone: "Not connected",
  configureToggleOpen: "Configure Direct OAuth",
  configureToggleClose: "Hide configuration",
  clientIdLabel: "Google Cloud OAuth Client ID",
  clientIdPlaceholder: "1234567890-example.apps.googleusercontent.com",
  clientSecretLabel: "OAuth Client Secret (write-only)",
  clientSecretSavedPlaceholder:
    "Sealed securely on server (enter a new value to rotate)",
  clientSecretNewPlaceholder: "Paste Client Secret (never shown again)",
  clientSecretHint:
    "Write-only: sealed with AES-256-GCM and never echoed back in plaintext.",
  authModeLabel: "Preferred mode when Composio is also connected",
  authModeOptionDirect: "Prefer Local Direct OAuth",
  authModeOptionComposio: "Keep Composio preferred",
  scopesLabel: "Least-privilege Google scopes",
  scopesSelectedCount: {
    one: "{count} scope selected",
    other: "{count} scopes selected",
  },
  scopeAccessRead: "Read",
  scopeAccessWrite: "Write",
  scopeGmailReadonly: "Gmail read-only (list, search, and read messages)",
  scopeGmailCompose: "Gmail compose (create drafts; sending asks confirmation)",
  scopeCalendarReadonly: "Calendar read-only (list and read events)",
  scopeCalendarEvents: "Calendar events (mutations require confirmation)",
  scopeDriveReadonly: "Drive read-only (search, inspect, download, export)",
  scopeDriveFile: "Drive per-file access (sharing requires confirmation)",
  saveConfig: "Save credentials",
  savingConfig: "Saving...",
  savedNotice: "Direct Google OAuth configuration saved.",
  startLocalOAuth: "Start local OAuth",
  disconnect: "Disconnect Direct OAuth",
  disconnecting: "Disconnecting...",
  disconnectConfirmTitle: "Disconnect Direct Google OAuth?",
  disconnectConfirmDescription:
    "Removes the saved Google Cloud OAuth Client ID, Client Secret, and local token status for this workspace. Existing Composio connections remain untouched.",
  disconnectConfirmAction: "Disconnect Direct OAuth",
  disconnectedNotice:
    "Direct Google OAuth disconnected. Existing Composio connections remain untouched.",
  validationClientIdRequired: "Enter a Google Cloud OAuth Client ID.",
  validationScopeRequired: "Select at least one Google OAuth scope.",
  actionFailed: "Direct Google OAuth update failed.",
  setupGuideTitle: "Loopback OAuth setup guide",
  setupGuideStep1:
    "1. In Google Cloud Console, enable Gmail, Google Calendar, and Google Drive APIs and create an OAuth 2.0 Client ID of type Desktop app.",
  setupGuideStep2:
    "2. Local LingerX uses PKCE (S256) with an ephemeral loopback redirect URI:",
  setupGuideStep3:
    "3. Run this command on your Local Computer to complete browser sign-in without Composio:",
  copyCommand: "Copy command",
  copiedCommand: "Copied",
  copyFailed: "Could not copy command. Copy it manually from the box above.",
  guardrailNotice:
    "4-tier guardrails enforced: sending emails, creating or modifying calendar events, and sharing Drive files always require strict Sponsor confirmation with SHA-256 draft locking.",
  searchKeywords:
    "google gmail calendar drive oauth direct self-hosted composio",
});
