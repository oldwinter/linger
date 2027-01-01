import { defineMessages } from "@/i18n/messages";

/** Settings › Computers: the current Computer's detail and its dialogs. */
export const computersMessages = defineMessages("computers", {
  // The page and the list of Computers.
  pageTitle: "Computers",
  connect: "Connect",
  reconnecting: "Reconnecting…",
  online: "Online",
  offline: "Offline",
  updateRequired: "Update required",
  signInToApp: "Sign in to {app}",
  updateApp: "Update {app}",
  couldNotCheckApp: "Couldn't check {app}",
  setUpApp: "Set up {app}",
  ready: "Ready",

  // The empty state and the connect dialog.
  connectDialogTitle: "Connect a computer",
  noComputersTitle: "Run Agents on your computer",
  noComputersBody: "About 2 minutes to set up.",

  // One Computer's detail.
  detailsLabel: "{computer} details",
  aiApps: "Harness",
  previousHarnesses: "Previous harnesses",
  nextHarnesses: "Next harnesses",
  aiAppsHint: "One ready harness is enough.",
  systemSection: "System",
  manageLocalModels: "Manage local models",
  manageLocalModelsHint: "Download and load models that run on this computer",
  terminals: "Terminals",
  openTerminalsWorkbench: "Open live local terminals",
  power: "Power",
  preventSleep: "Keep online",
  preventSleepHint:
    "Keeps this computer awake while LingerX is running, even when locked or on battery.",
  closedLidHint:
    "Requests that this computer stay awake when locked or on battery, even with the lid closed. Keep it well ventilated.",
  closedLidStarting:
    "Preparing to keep the computer awake with the lid closed…",
  closedLidFailed:
    "Closing the lid may put this computer to sleep. Leave it open or turn Keep online off and on to retry.",
  powerRestoreFailed:
    "Couldn't restore power settings. Restart LingerX to retry or check your system settings.",
  preventSleepFailed: "Could not update sleep setting. Try again.",
  allowedDesktopApps: "Allowed Desktop Apps",
  loadAppGrantsError: "Could not load allowed desktop apps.",
  allowedForAgent: "{agent} · {bundleId}",
  revoke: "Revoke",
  revoking: "Revoking…",
  revokeAppGrantConfirmTitle: "Revoke access for “{app}”?",
  revokeAppGrantConfirmDescription:
    "Revoking “{app}” stops {agent} from opening or controlling it on this computer without asking again.",
  revokeAppGrantConfirmDescriptionGeneric:
    "Revoking “{app}” stops Agents from opening or controlling it on this computer without asking again.",
  revokeAppGrantConfirmAction: "Revoke access",
  revokeAppGrantError: "Could not revoke app access. Try again.",
  update: "Update",
  updateTo: "Update to {version}",
  updateLingerComputer: "Update LingerX Computer",
  updateInstructions:
    "Wait for running tasks to finish, then run this on {computer}. Your Agents stay connected.",
  checkAgain: "Check again",
  connected: "Connected",
  signIn: "Sign in",
  turnOn: "Turn it on",
  turnOnHint: "It usually reconnects by itself.",
  startApp: "Start the app",
  stillOffline: "Still offline after a minute?",
  runInTerminalOn: "Run in Terminal on {computer}:",
  reconnect: "Reconnect",
  reconnectHint: "For a reset or replaced computer.",
  add: "Add",
  setUp: "Set up",
  notInstalled: "Not installed",
  needsNewerLinger: "Needs a newer LingerX",
  needsNewerLingerHint: "Update LingerX on {computer} to add {app}",
  lastSeenSignedOut: "Last seen signed out",
  lastCheckFailed: "Last check failed",
  lastSeenOutdated: "Last seen outdated",
  lastSeenReady: "Last seen ready",
  notCheckedYet: "Not checked yet",
  runtimeHealth: "Runtime health",
  runtimeHealthHealthy: "Healthy",
  runtimeHealthFailed: "Needs attention",
  runtimeHealthUnknown: "Unknown",
  runtimeHealthProbeModel: "Model",
  runtimeHealthProbeCommunication: "Communication",
  runtimeHealthProbeExecution: "Execution",
  runtimeHealthProbeFiles: "Files",
  runtimeHealthProbePermissions: "Permissions",
  runtimeHealthRecheck: "Re-check health",
  runtimeHealthRecheckFallback:
    "Local daemon control is unavailable. Refreshed the last reported status.",
  runtimeHealthNextStep: "Next step: {step}",
  runtimeHealthNextNone: "No action needed",
  runtimeHealthNextRuntimeSetup: "Check runtime setup",
  runtimeHealthNextSignIn: "Sign in to this runtime",
  runtimeHealthNextChannel: "Verify the TeamHub channel",
  runtimeHealthNextExecution: "Retry the default execution probe",
  runtimeHealthNextInspect: "Inspect runtime setup and retry",
  runtimeHealthNextStorage: "Check local storage",
  runtimeHealthNextIsolation: "Use a runtime with hard isolation",
  runtimeHealthNextPolicy: "Check runtime permission policy",
  runtimeHealthNextFiles: "Retry the file boundary probe",
  runtimeHealthNextPermissions: "Verify permission isolation",
  runtimeHealthNextDiagnostics: "Refresh runtime diagnostics",
  runtimeHealthNextCatalog: "Refresh the model catalog",
  signedOut: "Signed out",
  updateNeeded: "Update needed",
  checkAgainOn: "Check again in Terminal on {computer}:",
  removeComputer: "Remove computer",
  runInPowerShellWindows: "Run in PowerShell on this Windows computer.",
  thisComputerBadge: "This computer",
  whatThisMacCanDo: "What this Mac can do",
  whatThisMacCanDoHint:
    "Screen Recording, Accessibility, microphone, files, and app updates",
  permissionsAllSet: "All set",
  permissionsNeedsAttention: {
    one: "{count} needed",
    other: "{count} needed",
  },
  permissionsRelaunchNeeded: "Relaunch needed",
  permissionsProgressSummary: "{granted}/{total} granted",
  permissionsPendingChip: "Mac permissions",
  permissionsPendingChipHint:
    "Some macOS permissions need attention for screen, input, or voice tasks.",
  liveDiagnostics: "Live diagnostics",
  diagnosticBridge: "Bridge",
  diagnosticRuntime: "Runtime",
  diagnosticActiveOps: "Active operations",
  checkStatus: "Check status",
  checkingStatus: "Checking status…",
  statusChecked: "Status refreshed.",
  reconnectThisComputer: "Reconnect this computer",
  reconnectingThisComputer: "Reconnecting…",
  bridgeOnline: "Connected",
  bridgeConnecting: "Connecting",
  bridgeDisconnected: "Disconnected",
  bridgeAuthFailed: "Sign-in expired",
  bridgeIdentityConflict: "Identity conflict",
  bridgeUpgradeRequired: "Update required",
  runtimeReady: "Ready",
  runtimeStarting: "Starting",
  runtimeStopped: "Stopped",
  runtimeDraining: "Draining",
  runtimeCrashed: "Crashed",
  terminalCommandBadge: "Terminal command",
  remoteCommandsHint:
    "Each button reveals a copyable command to run in Terminal on {computer} — commands do not run remotely.",
  showTerminalCommand: "Show terminal command for {action}",
  whatComputerCanDo: "What {name} can do",
  thisComputerFallback: "this computer",
  canDoIntro:
    "Screen Recording and Accessibility are granted on the Mac. A new grant applies after LingerX relaunches.",
  checkingPermissions: "Checking permissions.",
  permissionsReadError: "Permissions could not be read.",
  noMacPermissions: "This computer does not use macOS privacy permissions.",
  permissionStepFailed: "That step did not go through.",
  backToComputer: "Back to the computer",
  permissionAccessibility: "Accessibility",
  permissionScreenRecording: "Screen Recording",
  permissionMicrophone: "Microphone",
  permissionAutomation: "Automation (System Events)",
  permissionFolders: "Protected folders",
  permissionFullDisk: "Full Disk Access",
  permissionAppManagement: "App Management",
  descScreenRecording:
    "Capture window views, window sharing, and Screen Recall snapshots.",
  descAccessibility:
    "Read window controls and perform keyboard or pointer actions.",
  descAutomation:
    "Inspect the active app context and control Mac apps via System Events.",
  descMicrophone: "Use the microphone for voice chats and meeting recordings.",
  descFolders: "Read and organize files in Downloads, Documents, and Desktop.",
  descFullDisk:
    "Access protected locations without repeated per-folder macOS prompts.",
  descAppManagement:
    "Allow LingerX to replace its app bundle in /Applications during updates.",
  descCuaScreenRecording:
    "Let the standalone CuaDriver helper see windows during Computer use tasks.",
  descCuaAccessibility:
    "Let the standalone CuaDriver helper inspect and drive Mac windows.",
  canDoSectionControl: "Screen & desktop control",
  canDoSectionVoiceAndFiles: "Voice & files",
  canDoSectionUpdates: "App updates",
  canDoSectionComputerUse: "Computer use helper (CuaDriver)",
  canDoSectionComputerUseHint:
    "Used when Computer use runs through the standalone CuaDriver helper instead of LingerX itself.",
  canDoSectionBoundaries: "In-app access on this Mac",
  canDoSectionBoundariesHint:
    "Folders and desktop apps you explicitly granted inside LingerX.",
  canDoWorkspaceFoldersLabel: "Workspace folders",
  canDoWorkspaceFoldersNone: "No folders granted yet",
  canDoWorkspaceFoldersSummary: {
    one: "{count} folder granted",
    other: "{count} folders granted",
  },
  canDoDesktopAppsLabel: "Allowed desktop apps",
  canDoDesktopAppsNone: "No permanent desktop app grants",
  canDoDesktopAppsSummary: {
    one: "{count} app always allowed",
    other: "{count} apps always allowed",
  },
  canDoManageInComputer: "Manage in Computer",
  subjectComputerUse: "Computer use",
  subjectLinger: "LingerX",
  permissionDenied: "Not allowed",
  permissionGranted: "Granted",
  permissionNotDetermined: "Not requested yet",
  permissionUnknown: "Unknown",
  permissionManageInSettings: "Manage in Settings",
  permissionOptionalBadge: "Optional",
  permissionRelaunchState: "Relaunch to apply",
  permissionFallbackGrant: "the grant",
  actionRelaunchPermission: "Relaunch so {permission} applies",
  actionPromptPermission: "Ask macOS for {permission}",
  actionOpenSettingsPermission: "Open Settings for {permission}",
  actionRequest: "Request",
  actionRelaunchLinger: "Relaunch LingerX",
  actionRelaunchDriver: "Relaunch driver",
  actionOpenSettingsShort: "Open Settings",
  actionViewInSettings: "Settings",
  recheckPermissions: "Re-check",
  recheckingPermissions: "Checking…",
  signingStableDeveloperId:
    "Signed with Developer ID · macOS permissions persist across updates.",
  signingStableSelfSigned:
    "Signed with persistent certificate ({authority}) · macOS permissions persist across updates.",
  signingAdhocTitle:
    "Ad-hoc signed build — macOS permissions may reset after full app updates",
  signingAdhocBody:
    "macOS binds ad-hoc grants to a single build hash. If a toggle in System Settings looks on but still shows as not allowed here, select LingerX, click “−” to remove it, then add it again.",
  relaunchBannerTitle:
    "Relaunch LingerX to apply your new Screen Recording grant",
  relaunchBannerBody:
    "macOS only activates Screen Recording permissions after the app restarts.",
  remoteMacPermissionsNote:
    "Viewing remotely — buttons open prompts and System Settings on {name}.",

  // AI apps and their state, as other pages list them too.
  descriptionClaude: "Anthropic's coding agent",
  descriptionCodex: "OpenAI's coding agent",
  descriptionPi: "Open-source coding agent",
  descriptionAntigravity: "Google's coding agent",
  descriptionGemini: "Google's Gemini CLI coding agent",
  descriptionCursor: "Cursor's CLI coding agent",
  descriptionOpencode: "Open-source terminal coding agent",
  descriptionHermes: "Nous Research's Hermes agent CLI",
  descriptionAcp: "External ACP 1.0 CLI plugins",
  statusSignInRequired: "Sign-in required",
  statusCouldNotCheck: "Could not check",
  statusChecking: "Checking",
  statusDownloadingModel: "Downloading model",
  statusLoadingModel: "Loading model",
  statusModelNeeded: "Model needed",

  // The Agents on a Computer.

  // Setting up one AI app.
  computerOffline: "{computer} is offline",
  appReady: "{app} is ready",
  checkingApp: "Checking {app}…",
  setupAccountHint:
    "On {computer}, in the same account you used to connect it.",
  stepInstall: "Install",
  signInPageHint: "A sign-in page opens in your browser",
  pasteIntoTerminal: "Paste into Terminal on {computer}",
  runThenSignIn: "Run this, then sign in on the page that opens",
  autoInstalling: "Installing {app} on {computer}…",
  autoUpdating: "Updating {app} on {computer}…",
  autoInstallHint: "Installing…",
  autoUpdateHint: "Updating…",
  autoUpdateVersionHint: "Updating to {version}…",
  updateAvailableHint: "Update {app} to {version}",
  preparingOAuth: "Preparing {app} sign-in link…",
  openSignInPage: "Open {app} sign-in page",
  waitingForOAuth: "Waiting for sign-in to complete in your browser…",
  deviceCodeLabel: "Verification code",
  completingSetup: "Finishing {app} setup…",
  setupRetry: "Try again",
  setupUnsupportedComputer:
    "Update LingerX on {computer} to enable one-click install and sign-in, or use the command below.",
  pasteAuthCodeLabel: "Authorization code",
  pasteAuthCodePlaceholder: "Paste the code from the sign-in page",
  submitAuthCode: "Continue",
  submittingAuthCode: "Submitting…",
  useDeviceCode: "Use a code on another device",
  useBrowserSignIn: "Use browser on this computer",

  // The page the CLI opens to connect a Computer.
  connectName: "Connect {computer}",
  reconnectName: "Reconnect {computer}",
  localRuntimeAccess: "Local runtime access",
  localRuntimeAccessBody: "Your Agents can run on this computer.",
  loadingSpaces: "Loading spaces...",
  spacesUnavailable: "Spaces are unavailable.",
  noSpace: "No space is available for this account.",
  space: "Space",
  signedInAs: "Signed in as <email>{email}</email>",
  confirmReplacement: "Confirm Local Computer replacement",
  replacementRemoved:
    "This Computer was removed from the signed-in account. The old Computer and its Agents stay on the server.",
  replacementWrongAccount:
    "This Computer can't be renewed by the signed-in account. The old Computer and its Agents stay on the server.",
  keepCurrentSetup: "Keep current setup",
  replaceLocalIdentity: "Replace local identity",
  connectFailed: "The Computer could not be connected. Run setup again.",
  signingOut: "Signing out...",
  useAnotherAccount: "Use another account",
  connectingRequest: "Connecting...",
  reconnectComputer: "Reconnect computer",
  invalidRequestTitle: "Connection request is invalid",
  invalidRequestBody: "Return to the terminal and run setup again.",
  backToLingerX: "Back to LingerX",
  openComputersSettings: "Open Computers settings",

  // The gate shown until a Computer can run Another Me.
  gateTitle: "Connect your computer",
  gateIntro:
    "Your Agents run on your own computer with Claude Code, Codex, Antigravity, or a local model. Connect one to start.",
  gateReady: "Your computer is ready. Creating your Another Me...",
  couldNotCheckComputersRightNow: "Could not check your computers right now.",
  retrying: "Retrying…",
  installTheCli: "Install the CLI",
  setUpAiApp: "Set up an AI app",
  availableOnceOnline: "Available once your computer is online.",
  browseReadOnly: "Browse in read-only mode",
  gateExploreTitle: "Explore your workspace first",
  gateExploreBody:
    "You can browse existing Rooms and documents read-only right away, or connect a computer via terminal whenever you are ready to run Agents.",
  gateShowCliSetup: "Connect via terminal",
  gateHideCliSetup: "Hide terminal setup",
  signOut: "Sign out",
  waitingForComputer:
    "Waiting for your computer. Approve the request when it opens in your browser.",
  computerNeedsUpdate:
    "{computer} needs an update. Run the command in step 1 again on it.",
  computerOfflineStart:
    "{computer} is offline. Start it with <code>{command}</code>.",
  computerOnline: "{computer} is online.",
  orRunLocalModel:
    "Or run a model on {computer} itself: load one in <link>Settings › Models</link>.",
  checkingComputer: "Checking {computer}. Changes show up within a minute.",

  // Removing a Computer.
  removeTitle: "Remove Local Computer",
  removeDescription:
    "This revokes <strong>{computer}</strong> and removes it from this workspace.",
  noOtherComputer:
    "No other computer can take these Agents. Connect your new computer first.",
  moveAndRemove: {
    one: "Move {count} Agent and remove",
    other: "Move {count} Agents and remove",
  },
  moveDeleteAndRemove: "Move, delete and remove",
  deleteAndRemove: "Delete and remove",
  deleteAgentHint:
    "Removes this Agent from every Room and deletes your direct chat with it.",
  anotherMeNeedsComputer:
    "Another Me can't be deleted. Connect another computer to move it.",
  agentNeedsComputer:
    "Connect another computer to move this Agent, or delete it.",
  assignedAgents: "Assigned Agents",
  assignedAgentsMoveFirst: "Assigned Agents move first",
  targetFor: "Target for {name}",
  chooseTarget: "Choose a target",
  deleteAgentInstead: "Delete this Agent instead",
  moveFailed: "Failed: {message}",
  deleted: "Deleted",
  deleting: "Deleting…",
  moved: "Moved",
  moving: "Moving…",

  // Connecting the user's Chrome to a Computer.
  connectChromeIntro: "Let Agents on <name>{computer}</name> use your Chrome.",
  loadingComputers: "Loading your Computers…",
  cannotLoadComputers: "Can't load your Computers right now.",
  computerNoLongerConnected:
    "This Computer is no longer connected to your account.",
  noLocalComputerYet:
    "You don't have a Local Computer yet. Connect one in <link>Settings › Computers</link> first. Cloud Computers can't use your browser.",
  computer: "Computer",
  computerOfflineOption: "{computer} (offline)",
  disconnect: "Disconnect",
  disconnecting: "Disconnecting…",
  confirmBrowserDisconnection: "Confirm browser disconnection",
  disconnectChrome: "Disconnect Chrome?",
  installLingerExtensionFirst: "Install LingerX Extension first",
  installExtensionAction: "Install",
  checkingBrowserStatus: "Checking browser status…",
  browserComputerOffline:
    "This Computer is offline. Make sure it's on and running LingerX Computer.",
  browserUnavailableOffline: "Unavailable while this computer is offline.",
  connectChrome: "Connect Chrome",
  manage: "Manage",
  agentsUseSignIns: "Agents use your sign-ins.",
  agentsBrowseWithoutSignIns: "Agents browse without your sign-ins.",
  agentsAskBeforeBrowsing: "Agents ask before browsing.",

  // What a Computer reports about its browser.
  browserConnectedLabel: "Browser tasks use your Chrome and its sign-ins.",
  tokenExpired: "Connection expired",
  tokenExpiredLabel: "Reconnect Chrome to continue.",
  chromeUnavailable: "Chrome unavailable",
  chromeUnavailableLabel: "Open Chrome on this Computer, then reconnect.",
  extensionUnavailable: "Extension unavailable",
  extensionNotFound:
    "LingerX Chrome Extension wasn't found. Install and enable it in Chrome, then reconnect.",
  notConnected: "Not connected",
  notConnectedLabel:
    "Agent browser tasks wait until you connect your everyday Chrome.",
  isolatedLabel: "Agents use a separate browser without your sign-ins.",
  notSupported: "Not supported",
  unsupportedLabel:
    "This Computer can't use your browser. Agents use a separate browser without your sign-ins.",
  browserStatus: "Browser status",
  browserStatusUnknown: "Browser status unknown",

  // Why connecting the browser failed.
  browserComputerNotFound:
    "Can't find this Computer. It may have been removed.",
  browserOutdated:
    "LingerX Computer on this Computer is out of date. Update it, then connect your browser.",
  browserTimeout:
    "Connection timed out. Make sure Chrome is open and the extension is enabled, then try again.",
  chromeNotInstalled:
    "Google Chrome isn't installed on this Computer. Install Chrome first.",
  browserBusy: "An Agent task is using this Chrome. Connect after it finishes.",
  browserConnectionDamaged:
    "The saved browser connection on this Computer is damaged. Connect Chrome again.",
  browserConnectionRejected:
    "The Chrome extension rejected this connection. Try connecting Chrome again.",
  browserConnectFailed:
    "This Computer couldn't connect to your browser. Try again later.",
  browserConnectUnavailable:
    "Can't connect to the browser right now. Try again later.",
  browserPairingExpired:
    "The pairing request expired. Start again to get a new code.",
  browserDisconnected:
    "Chrome was disconnected. Connect Chrome again to continue.",
  browserProfileMismatch:
    "The Chrome profile didn't match the authorized LingerX profile. Approve pairing in the active profile.",

  // Pairing Chrome through the LingerX Chrome Extension.
  pairingCodeLabel: "Confirmation code",
  pairingWaitingForChrome: "Confirm this code in Chrome.",
  pairingVerifying: "Verifying Chrome connection…",
  startingPairing: "Starting pairing…",
  cancellingPairing: "Cancelling…",
  startPairingAgain: "Try again",
  fileAccessHint:
    'To upload local files, enable "Allow access to file URLs" in the LingerX extension settings.',

  // External ACP 1.0 CLI plugins configured on one Computer.
  acpDisabled: "Disabled",
  acpApiKeyRequired: "API key required",
  acpFieldRequired: "{label} is required.",
  acpConfigure: "Configure",
  acpDialogTitle: "Configure {plugin}",
  acpEnableHint:
    "TeamHub and Agent Service relay credentials. Only the selected Computer saves them.",
  acpInstall: "Install",
  acpCancelInstall: "Cancel install",
  acpInstallPackages:
    "LingerX downloads {packages} from npm and installs it on {computer}. Installing can run code there, so only install software you trust.",
  acpInstallContinues:
    "A large plugin can take several minutes. You can close this window. The install continues on {computer}.",
  acpInstallFailed: "The install didn't finish. Try again.",
  acpInstallTitle: "Install on {computer}",
  acpInstallHint: "Run in Terminal on {computer}, then save to check again.",
  acpSubscriptionLink: "Subscription ↗",
  acpBrowserSignIn: "Sign in with browser",
  acpBrowserSignInAgain: "Sign in again",
  acpBrowserSignInPending: "Waiting for sign-in…",
  acpCancelSignIn: "Cancel sign-in",
  acpBrowserSignInHint:
    "Opens the {plugin} sign-in page in the browser on {computer}.",
  acpBrowserSignInWaiting:
    "Opening the sign-in page on {computer}. {plugin} can take up to a minute on a slow connection. Finish signing in there.",
  acpBrowserSignInFailed: "Sign-in didn't finish. Try again.",
  acpBrowserSignedIn: "Signed in on {computer}.",
  acpOrApiKey: "Or use an API key",
  acpGetKeyLink: "Get a key ↗",
  acpSavedBadge: "Saved",
  acpReplaceValue: "Saved. Type to replace the saved value.",
  acpRemoveValue: "Remove {label}",
  acpConfirmRemoval: "Remove {label}?",
  acpDisableOnRemoval: "This will disable {plugin} until you set it up again.",
  acpRemovalNotice:
    "This will remove the saved value for {plugin} on this computer.",
  acpClearAndDisable: "Remove & disable",
  acpShowSecret: "Show value",
  acpHideSecret: "Mask value",
  acpAdvancedOptions: "Advanced options",
  acpSaveAndProbe: "Save & check",
  acpSaveAndEnable: "Save & enable",
  acpDisable: "Disable",
  acpSaving: "Checking…",
  acpErrorForbidden:
    "Only this computer's owner can configure its local plugins.",
  acpErrorOffline: "This computer is offline. Turn it on and try again.",
  acpErrorAuthFailed:
    "The plugin rejected these credentials. Check your API key and try again.",
  acpExecutionBlocked:
    'Turn on "Allow unverified local plugins" in Settings › Plugins first.',
  acpErrorInvalidConfig:
    "The computer rejected this configuration. Check your values and try again.",
  acpPackageChanged:
    "This plugin changed on the computer. Close this window and review the plugin before you continue.",
  acpErrorProbeFailed:
    "Could not check this plugin on the computer. Verify it is installed and try again.",
  acpErrorUnavailable:
    "Update LingerX on this computer to configure external local plugins.",
  acpErrorTimeout: "The computer did not respond in time. Try again.",
  acpErrorGeneric: "Could not save local plugin configuration. Try again.",
});
