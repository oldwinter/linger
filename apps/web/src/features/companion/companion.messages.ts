import { defineMessages } from "@/i18n/messages";

export const companionMessages = defineMessages("companion", {
  // Page header & Air-Gap protection bar.
  pageTitle: "Companion",
  pageSubtitle:
    "Optional zero-knowledge E2EE sync, direct and relayed remote access, hosted Public Gardens, and offline-verifiable entitlements.",
  loadFailed: "Could not load Companion status right now.",
  airGapTitle: "Air-Gapped protection",
  airGapActiveTitle: "Air-Gapped mode active · 0 B outbound",
  airGapActiveDescription:
    "All outbound Companion sync, Relay, Public Garden publishing, and entitlement refresh traffic is hard-blocked before dialing.",
  airGapInactiveDescription:
    "Hard-block every outbound Companion network call at the transport layer (0 B sent). Local core, LAN, and local exports stay available.",
  airGapLockedByEnv: "Enforced by environment policy on this host.",
  airGapToggleLabel: "Toggle Air-Gapped 0 B protection",
  airGapBadgeActive: "Active · 0 B outbound",
  airGapBadgeOff: "Off (outbound allowed)",
  simpleModeNote:
    "Showing core Companion status. Switch to Expert mode for self-hosted endpoints, conflict diffing, Time Machine rollbacks, DNS verification, and offline vouchers.",

  // E2EE Sync section.
  syncSectionTitle: "E2EE Sync & Vault",
  syncSectionDescription:
    "End-to-end encrypted cross-device synchronization with mandatory pre-upload secret scanning and lossless conflict copies.",
  syncToggleLabel: "E2EE Sync",
  syncToggleDescription:
    "Encrypt eligible workspace data locally with your 24-word vault key before syncing.",
  syncVaultStatusLabel: "E2EE Vault",
  syncVaultUnlocked: "Unlocked",
  syncVaultLocked: "Locked",
  syncVaultNotInitialized: "Not initialized",
  syncVaultIdLabel: "Vault ID: {id}",
  syncCursorLabel: "Seq #{seq}",
  syncLastSyncedAt: "Last synced {time}",
  syncNeverSynced: "Not synced yet",
  syncNowAction: "Sync now",
  syncingAction: "Syncing…",
  syncInitVaultAction: "Initialize E2EE Vault",
  syncManageVaultAction: "Manage recovery phrase",
  syncUnlockVaultAction: "Unlock with 24-word phrase",
  syncResultSummary:
    "Synced {files} files (uploaded {uploaded} blobs, reused {reused} blobs, {conflicts} conflicts).",
  syncBlockedTitle: "Sync blocked: potential credentials detected",
  syncBlockedSummary:
    "Remove these suspected secrets before syncing to Companion Cloud. Secret values are never transmitted or shown.",
  syncAuthHeading: "Companion Cloud sign-in",
  syncAuthDescription:
    "Sign in or register an account on your configured Companion endpoint. Your vault master key never leaves this device.",
  syncAuthModeLogin: "Sign in",
  syncAuthModeRegister: "Create account",
  syncAuthEmailLabel: "Email",
  syncAuthEmailPlaceholder: "you@example.com",
  syncAuthPasswordLabel: "Password",
  syncAuthPasswordPlaceholder: "At least 8 characters",
  syncAuthSubmitLogin: "Sign in to Companion",
  syncAuthSubmitRegister: "Register Companion account",
  syncAuthSignedInBadge: "Authenticated",
  syncAuthSignedOutBadge: "Sign-in required",
  syncDesktopKeystoreLabel: "Desktop safeStorage keystore",
  syncDesktopKeystoreCached: "Vault key sealed in OS keychain",
  syncDesktopKeystoreEmpty: "No cached vault key",
  syncDesktopKeystoreUnavailable: "OS keychain encryption unavailable",
  syncDesktopAutoSyncLabel: "Desktop background auto-sync",
  syncDesktopAutoSyncDescription:
    "Keep encrypted incremental sync running in LingerX Desktop when Air-Gapped mode is off.",
  syncDesktopAutoSyncLocalOnlyHint:
    "Unavailable in Local only mode. Configure a Companion server to enable background auto-sync.",
  syncDesktopClearKeyAction: "Clear cached key",
  syncDesktopClearKeyConfirm: "Confirm clear key",
  syncDesktopClearKeyDone:
    "Cleared the locally cached vault key from OS keychain.",
  syncConflictsHeading: "Lossless sync conflicts",
  syncConflictsOpenBadge: {
    one: "{count} open conflict",
    other: "{count} open conflicts",
  },
  syncConflictsEmpty: "No open sync conflicts.",
  syncConflictsLoadFailed: "Could not load sync conflicts right now.",
  syncConflictsShowAll: "Show resolved",
  syncConflictsShowOpen: "Open only",
  syncConflictCompareAction: "Compare & resolve",
  syncConflictPathMeta: "Conflict copy: {path}",
  syncConflictRemoteDevice: "From device {device}",
  syncConflictStatusOpen: "Open",
  syncConflictStatusResolved: "Resolved",
  syncConflictStatusDismissed: "Dismissed",
  syncConflictStatusUnknown: "Unknown status",
  syncSnapshotsHeading: "Cloud Time Machine",
  syncSnapshotsDescription:
    "Inspect encrypted sync checkpoints and local pre-rollback protection snapshots.",
  syncSnapshotsEmpty: "No Time Machine snapshots recorded yet.",
  syncSnapshotSourceCloud: "Cloud",
  syncSnapshotSourceLocal: "Local",
  syncSnapshotKindPreRollback: "Pre-rollback snapshot",
  syncSnapshotKindRollback: "Rollback snapshot",
  syncSnapshotKindManual: "Manual snapshot",
  syncSnapshotKindSync: "Sync checkpoint",
  syncSnapshotKindOther: "Snapshot",
  syncSnapshotFilesMeta: "{files} files · {bytes}",
  syncSnapshotRollbackAction: "Roll back",
  syncSnapshotRollbackTitle: "Roll back to this snapshot?",
  syncSnapshotRollbackDescription:
    "LingerX will automatically save a local pre-rollback protection snapshot before restoring files from {id}.",
  syncSnapshotRollbackConfirm: "Create safety snapshot & roll back",
  syncSnapshotRollbackDone:
    "Restored {files} files. Safety snapshot saved as {snapshotId}.",

  // Recovery Kit & Unlock dialog.
  recoveryDialogGenerateTitle: "24-word E2EE Recovery Kit",
  recoveryDialogUnlockTitle: "Unlock E2EE Vault",
  recoveryDialogGenerateDescription:
    "Your 24-word recovery phrase derives your vault master key locally. Companion servers never receive it and cannot recover lost phrases.",
  recoveryDialogUnlockDescription:
    "Enter the 24-word English BIP-39 recovery phrase from your first device to unlock this vault locally.",
  recoveryGeneratePrompt:
    "Generate a fresh 24-word BIP-39 recovery phrase and initialize your zero-knowledge E2EE vault envelope.",
  recoveryGenerateButton: "Generate 24-word phrase",
  recoveryGeneratingButton: "Generating…",
  recoveryOnceWarning:
    "Shown once only. Copy or export this Recovery Kit offline before closing.",
  recoveryHideWords: "Hide words",
  recoveryShowWords: "Reveal words",
  recoveryCopyPhrase: "Copy 24 words",
  recoveryCopiedPhrase: "Copied 24 words",
  recoveryCopyFailed: "Could not copy phrase.",
  recoverySaveKitDesktop: "Save Recovery Kit (0o600)",
  recoverySavingKitDesktop: "Saving Recovery Kit…",
  recoverySavedKitDesktop:
    "Saved Recovery Kit with 0o600 permissions to {path}.",
  recoverySavedKitCancelled: "Recovery Kit export cancelled.",
  recoverySavedKitFailed: "Could not save Recovery Kit file.",
  recoveryVerifyTagLabel: "Verification tag: {tag}",
  recoveryPhraseInputLabel: "24-word recovery phrase",
  recoveryPhraseInputPlaceholder: "Enter all 24 space-separated English words…",
  recoveryVaultIdInputLabel: "Vault ID (optional)",
  recoveryVaultIdInputPlaceholder: "cmpv_… (leave blank to auto-detect)",
  recoveryVaultIdInputHint:
    "Leave blank when signed into Companion Cloud to automatically join your account's primary vault, or paste the Vault ID from your Recovery Kit.",
  recoveryWordCount: "{count} / 24 words",
  recoveryUnlockButton: "Unlock vault",
  recoveryUnlockingButton: "Unlocking…",
  recoveryUnlockSuccess: "E2EE Vault unlocked on this device.",
  recoveryTabGenerate: "Create new vault",
  recoveryTabUnlock: "Unlock existing vault",

  // Conflict diff & resolution dialog.
  conflictDialogTitle: "Resolve lossless sync conflict",
  conflictDialogDescription:
    "Concurrent edits on {path} were preserved as a lossless conflict copy. Compare both versions before resolving.",
  conflictLocalLabel: "This device",
  conflictRemoteLabel: "Conflict copy",
  conflictKeepLocalAction: "Keep this device",
  conflictKeepRemoteAction: "Use conflict copy",
  conflictEditMergedAction: "Merge manually",
  conflictSaveMergedAction: "Save merged version",
  conflictDismissAction: "Dismiss",
  conflictMergedLabel: "Merged content",
  conflictResolvedDone: "Conflict resolved.",

  // Remote Access section.
  remoteSectionTitle: "Remote Access & Routing",
  remoteSectionDescription:
    "Transparent 3-tier routing order: LAN Direct first, then Tailscale mesh, falling back to E2EE Relay only when enabled.",
  remoteTopologyHeading: "Routing priority",
  remoteTierLanTitle: "1. LAN Direct",
  remoteTierLanHint: "Same Wi-Fi · Direct local socket · Permanently free",
  remoteTierTailscaleTitle: "2. Tailscale Mesh",
  remoteTierTailscaleHint: "Direct peer-to-peer WireGuard · Permanently free",
  remoteTierRelayTitle: "3. E2EE Relay",
  remoteTierRelayHint: "Zero-knowledge encrypted forwarding away from Wi-Fi",
  remoteTierActiveBadge: "Ready",
  remoteTierConnectedBadge: "Connected",
  remoteTierStandbyBadge: "Standby",
  remoteTierBlockedBadge: "Air-Gapped",
  remoteTierOffBadge: "Off",
  remoteTierNotDetected: "No local address detected",
  remoteRelayToggleLabel: "Companion E2EE Relay",
  remoteRelayToggleDescription:
    "Allow end-to-end encrypted forwarding when your Mobile App is outside LAN and Tailscale.",
  remoteRelayKeyPinLabel: "Pinned public key: {digest}",
  remoteRelaySpkiPinsLabel: {
    one: "{count} TLS SPKI pin",
    other: "{count} TLS SPKI pins",
  },
  remoteRelayRefreshAction: "Refresh Relay info",
  remoteRelayRefreshed: "Refreshed Relay metadata.",
  remoteTrafficLabel: "Observed Relay traffic (15 min)",
  remoteTrafficSummary: "Sent {sent} · Received {received}",
  remoteTrafficNone: "No Relay bytes observed",
  remotePairQrAction: "Pair / Refresh QR",
  remoteDevicesHeading: "Paired mobile devices",
  remoteDevicesEmpty:
    "No paired phones yet. Use Pair / Refresh QR to connect your Mobile App.",
  remoteDeviceConnected: "Connected now",
  remoteDevicePending: "Waiting approval · {code}",
  remoteDeviceOffline: "Paired · offline",
  remoteDeviceApproveAction: "Approve",
  remoteDeviceRevokeAction: "Revoke",
  remoteDeviceRevokeConfirm: "Confirm revoke",
  remoteDeviceRevoked: "Revoked paired device.",

  // Public Garden section.
  gardenSectionTitle: "Hosted Public Gardens",
  gardenSectionDescription:
    "Publish secret-scanned, strict-CSP zero-CDN static Knowledge Gardens to Companion Cloud, or export locally for free.",
  gardenPublishNowAction: "Publish hosted Garden",
  gardenPublishingAction: "Publishing…",
  gardenLocalExportAction: "Export local bundle (Free)",
  gardenLocalExportDone:
    "Built {pages} pages locally (0 B outbound · SHA-256 {digest}).",
  gardenLocalExportDownloaded:
    "Downloaded {filename} ({pages} pages · 0 B outbound · SHA-256 {digest}).",
  gardenLocalExportEmpty:
    "Local export built {pages} pages, but no downloadable files were returned.",
  gardenPublishedDone: "Published hosted Public Garden ({pages} pages).",
  gardenListEmpty:
    "No hosted Public Gardens yet. Approve pages in Wiki › Public Garden, then publish here or directly from Wiki.",
  gardenStatusPublished: "Published",
  gardenStatusUnpublished: "Unpublished",
  gardenPageCount: {
    one: "{count} page",
    other: "{count} pages",
  },
  gardenRepublishAction: "Republish",
  gardenUnpublishAction: "Unpublish",
  gardenUnpublishConfirm: "Confirm unpublish",
  gardenUnpublishedDone: "Unpublished hosted Public Garden.",
  gardenCopyUrlAction: "Copy URL",
  gardenCopiedUrlAction: "Copied",
  gardenOpenUrlAction: "Open",
  gardenBundleHashLabel: "Bundle SHA-256: {digest}",
  gardenBlockedTitle: "Publish blocked: potential credentials detected",
  gardenBlockedSummary:
    "Secret scanner blocked Public Garden publishing. Remove the flagged items from your Wiki pages and retry.",
  gardenCustomDomainHeading: "Custom domain & DNS TXT verification",
  gardenCustomDomainLabel: "Custom domain",
  gardenCustomDomainPlaceholder: "notes.example.com",
  gardenCustomDomainBindAction: "Bind domain",
  gardenCustomDomainVerifyAction: "Verify DNS",
  gardenCustomDomainStatusNone: "Not bound",
  gardenCustomDomainStatusPending: "Pending DNS",
  gardenCustomDomainStatusVerified: "Verified",
  gardenCustomDomainStatusFailed: "Verification failed",
  gardenDnsStepTxt: "1. Add a TXT record at _linger-garden.{domain}:",
  gardenDnsStepCname: "2. Point a CNAME record for {domain} to:",
  gardenDnsStepVerify: "3. Click Verify DNS once records propagate.",
  gardenDnsCopied: "Copied",
  gardenDnsCopy: "Copy",

  // Plan, Entitlement & Self-Hosted section.
  planSectionTitle: "Plan, Quotas & Self-Hosted",
  planSectionDescription:
    "Offline Ed25519 entitlement verification with zero subscription traps.",
  planFreePromiseTitle: "Local core & self-hosting are permanently free",
  planFreePromiseBody:
    "Local Agent execution, LAN Direct and Tailscale access, local static Public Garden export, and self-hosted Companion servers never require a paid plan.",
  planBadgeFree: "Free · Local Core",
  planBadgeSelfHosted: "Self-Hosted",
  planBadgeCompanionSync: "Companion Sync",
  planBadgeCompanionPro: "Companion Pro",
  planBadgeGracePeriod: "Grace Period",
  planBadgeExpired: "Expired",
  planQuotaStorage: "Sync storage quota",
  planQuotaDevices: "Paired devices",
  planQuotaGardens: "Hosted Public Gardens",
  planQuotaRetention: "Time Machine retention",
  planQuotaRetentionDays: {
    one: "{count} day",
    other: "{count} days",
  },
  planQuotaUnlimited: "Unlimited",
  planQuotaCount: "{used} / {limit}",
  planEndpointHeading: "Companion endpoint & self-hosted server",
  planModeLabel: "Deployment mode",
  planModeLocalOnly: "Local only (0 B outbound)",
  planModeSelfHosted: "Self-hosted Companion",
  planModeOfficial: "Official Companion Cloud",
  planEndpointUrlLabel: "Companion server URL",
  planEndpointUrlPlaceholder: "https://companion.example.com",
  planDeviceNameLabel: "This device name",
  planDeviceNamePlaceholder: "My workstation",
  planPubKeyPinLabel: "Ed25519 entitlement public key pin (optional)",
  planPubKeyPinPlaceholder: "Base64 or hex Ed25519 public key",
  planSaveConfigAction: "Save endpoint settings",
  planConfigSaved: "Companion configuration saved.",
  planEntitlementInspectorHeading: "Offline LGRENT1 entitlement inspector",
  planEntitlementKeyId: "Signing key ID: {keyId}",
  planEntitlementExpires: "Expires: {time}",
  planEntitlementGraceUntil: "Grace window until: {time}",
  planEntitlementFeaturesLabel: "Enabled features",
  planEntitlementNoFeatures: "Local core features only",
  planEntitlementRefreshAction: "Refresh from server",
  planRedeemHeading: "Redeem voucher or install offline token",
  planRedeemCodeLabel: "Voucher code",
  planRedeemCodePlaceholder: "LGRX-XXXX-XXXX",
  planRedeemCodeAction: "Redeem code",
  planRedeemCodeLocalOnlyHint:
    "Redeeming a voucher code requires a configured Companion server. You can still install an offline LGRENT1 token below.",
  planRedeemTokenLabel: "Offline LGRENT1 token",
  planRedeemTokenPlaceholder: "LGRENT1.eyJ…",
  planRedeemTokenAction: "Install offline token",
  planRedeemSuccess: "Entitlement verified and saved locally.",

  // Localized Companion errors.
  errorActionFailed:
    "The Companion request could not be completed. Check your settings and try again.",
  errorUnavailable: "LingerX Companion service is currently unavailable.",
  errorAirGapped:
    "Outbound Companion traffic is blocked while Air-Gapped mode is enabled.",
  errorEntitlementRequired:
    "An active Companion entitlement is required for this cloud feature.",
  errorUnauthenticated: "Sign in to your Companion server first.",
  errorNotConfigured: "Configure a Companion server endpoint first.",
  errorVaultLocked:
    "Unlock your E2EE vault with your 24-word recovery phrase first.",
  errorVaultNotFound:
    "No initialized Companion E2EE vault was found. Generate a recovery phrase first or check the Vault ID.",
  errorRecoveryPhraseMismatch:
    "The 24-word recovery phrase does not match this vault.",
  errorMnemonicWordCount:
    "Recovery phrase must contain exactly 24 English BIP-39 words.",
  errorMnemonicUnknownWord:
    "Recovery phrase contains a word not in the BIP-39 English wordlist. Check the spelling and try again.",
  errorMnemonicUnknownWordAt:
    "Word {index} is not in the BIP-39 English wordlist. Check the spelling and try again.",
  errorMnemonicChecksum:
    "Recovery phrase checksum is invalid. Check the word order and spelling.",
  errorInvalidEntitlementFormat:
    "Invalid LGRENT1 entitlement token format. Paste the full LGRENT1 token and try again.",
  errorUnknownEntitlementKey:
    "This entitlement token was signed by an untrusted key ID.",
  errorInvalidEntitlementSignature:
    "Entitlement token Ed25519 signature verification failed.",
  errorInvalidPublicKey:
    "Invalid Ed25519 public key format. Provide a valid Base64 or hex 32-byte key.",
  errorCustomPublicKeySelfHostedOnly:
    "A custom entitlement public key is only allowed in Self-hosted Companion mode.",
  errorInvalidEndpointUrl:
    "Enter a valid public http:// or https:// Companion server URL without credentials, query parameters, or fragments.",
  errorUnsupportedMode: "Selected Companion deployment mode is not supported.",
  errorInvalidDeviceName: "Device name contains invalid characters.",
  errorAuthCredentialsRequired: "Enter both email and password to continue.",
  errorRedeemInputRequired: "Enter a voucher code or an offline LGRENT1 token.",
  errorInvalidGardenDomain: "Enter a valid Public Garden custom domain name.",
  errorInvalidRelayUrl: "The Companion server returned an invalid Relay URL.",
  errorInvalidConfig:
    "Companion configuration is invalid. Check your input and try again.",
  errorConflictNotFound: "Sync conflict was not found.",
  errorSnapshotNotFound: "Time Machine snapshot was not found.",
  errorGardenNotFound: "Public Garden deployment was not found.",
  errorCommitConflict:
    "Concurrent sync conflict could not be settled after retries. Try syncing again.",
  errorCloudUpstream:
    "Companion server returned an error. Check the server connection and try again.",
  errorSecretStorageUnavailable:
    "Local secret encryption key is not configured on this host.",
  errorOrgAdminRequired:
    "Only organization administrators can configure a custom Companion endpoint.",
});
