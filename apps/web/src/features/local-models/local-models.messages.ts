import { defineMessages } from "@/i18n/messages";

/** Settings › Models: a Computer's model source and its local model library. */
export const localModelsMessages = defineMessages("localModels", {
  // The page and its header.
  title: "Models",
  noComputersTitle: "No computers yet",
  noComputersBody:
    "Connect a computer in <link>Computers</link> to download and run models on it.",
  thisComputer: "this computer",
  computerPicker: "Computer",
  computerOffline: "{name} · Offline",
  computerSearchLabel: "Search computers",
  computerSearchPlaceholder: "Search computers…",
  computerSearchClear: "Clear computer search",
  computerStatusFilter: "Filter computers by status",
  computerFilterAll: "All",
  computerFilterOnline: "Online",
  computerFilterOffline: "Offline",
  computerGroupOnline: "Online",
  computerGroupOffline: "Offline",
  computerStatusOffline: "Offline",
  computerEmptyQuery: 'No computers match "{query}".',
  computerEmptyOnline: "No online computers.",
  computerEmptyOffline: "No offline computers.",
  computerClearFilters: "Clear filters",
  memoryFree: "{free} free",
  recheckMemory: "Recheck memory",
  downloadSourceModelscope: "ModelScope",
  downloadSourceHuggingface: "Hugging Face",
  downloadSourceCustom: "Custom",
  details: "Details",
  storageSummaryRegion: "Disk storage",
  storageFreeOnDisk: "{free} free on disk",
  storageUsedByModels: {
    one: "{size} used by {count} downloaded model",
    other: "{size} used by {count} downloaded models",
  },
  storageLowDisk: "Low disk space",
  cleanUpUnusedModels: "Clean up unused models ({size})",
  cleanupDescription:
    "These downloaded models are idle or failed to load. Remove any you no longer need to free disk space.",
  retrying: "Retrying…",
  switchingComputer:
    "Switching {computer}. This can take a few minutes the first time.",
  offlineByok:
    "<strong>{name} is offline.</strong> Reconnect it in <link>Computers</link> to test or change its model source.",
  offlineByokLastSeen:
    "<strong>{name} is offline (last seen {time}).</strong> Reconnect it in <link>Computers</link> to test or change its model source.",
  offlineLibrary:
    "<strong>{name} is offline.</strong> This is what it last reported. Reconnect it in <link>Computers</link> to manage its models.",
  offlineLibraryLastSeen:
    "<strong>{name} is offline (last seen {time}).</strong> This is what it last reported. Reconnect it in <link>Computers</link> to manage its models.",
  offlineReadOnly:
    "<strong>{name} is offline and managed by its owner.</strong> Showing its last report.",
  offlineReadOnlyLastSeen:
    "<strong>{name} is offline (last seen {time}) and managed by its owner.</strong> Showing its last report.",
  readOnlyNotice:
    "Only the person who connected {name} can download, start or remove its models.",
  openComputer: "Open {name}",
  openComputers: "Open Computers",
  openMyComputers: "Open my computers",
  loadFailedTitle: "Couldn't load the models of {name}",
  loadFailedTitleThisComputer: "Couldn't load the models of this computer",
  loadingModels: "Loading models",
  modelFailure: "{name}: {reason}",
  assignFailed: "Couldn't switch the Agent to this model. Try again.",
  assignBusy:
    "Couldn't switch {agents} to {model} while working. Switch once the current turn finishes.",
  assignFailedNamed: "Couldn't switch {agents} to {model}. Try again.",
  willSwitch: "Will switch {agents} to {model} once it starts.",
  noModelsTitle: "No local models available",
  noModelsBody: "{name} didn't list any models for this hardware yet.",
  /** Joins two full sentences shown as one notice. */
  sentences: "{first} {second}",
  /** Between the names of a list, such as the Agents that use a model. */
  listSeparator: ", ",

  // Sizes, counts and progress.
  gigabytes: "{value} GB",
  megabytes: "{value} MB",
  poolSystem: "System memory",
  poolUnified: "Unified memory",
  gpuIndex: "GPU {index}",
  gpuIndexNamed: "GPU {index} · {name}",
  placeSystem: "system memory",
  placeMemory: "memory",
  contextTokens: "{tokens} tokens",
  contextKiloTokens: "{thousands}K tokens",
  agentCount: { one: "{count} Agent", other: "{count} Agents" },
  secondsLeft: "{seconds}s left",
  minutesLeft: "{minutes}m left",
  hoursMinutesLeft: "{hours}h {minutes}m left",
  hoursLeft: "{hours}h left",
  percent: "{percent}%",
  perSecond: "{size}/s",

  // A model row.
  statusAvailable: "Not downloaded",
  statusNotEnoughMemory: "Not enough memory",
  statusDownloadFailed: "Download failed",
  blockedDisk: "Not enough disk space",
  blockedNotEnoughVram: "Not enough GPU memory",
  blockedTooLarge: "Too large for this computer",
  blockedTooLargeVram: "Too large for this GPU",
  blockedUnsupported: "Not supported",
  statusDownloading: "Downloading",
  statusFailed: "Failed to start",
  statusIdle: "Standby",
  statusLoaded: "Running",
  statusStopped: "Stopped",
  statusStoppedAutoStart: "Stopped · starts when needed",
  statusLoading: "Starting",
  statusCheckingCapacity: "Loaded · checking capacity",
  statusUnavailable: "Can't download",
  endingCancel: "Cancelling",
  endingRemove: "Removing",
  endingUnload: "Stopping",
  endingDiscard: "Deleting",
  featured: "Featured",
  featuredSpotlightRegion: "Featured model: Inkling 2 Mini",
  featuredDismiss: "Dismiss featured model spotlight",
  featuredReadAnnouncement: "Read announcement",
  featuredNotInCatalog:
    "Not in this computer's catalog yet. Update LingerX to get it.",
  recommended: "Recommended",
  fitsRightNow: "Fits right now",
  bestForThisMac: "Best for this Mac",
  bestForThisComputer: "Best for this computer",
  sectionMyModels: "My Models",
  sectionModelMarket: "Model Market",
  sectionBlocked: "Not available on this computer ({count})",
  postureSlotCount: { one: "{count} slot", other: "{count} slots" },
  postureSummary: "{slots} · {context}",
  postureContext: "{thousands}K",
  degradedPostureDetail:
    "Running in low-memory mode ({effective} instead of {requested}) to fit current memory.",
  degradedPostureDetailSimple:
    "Running in low-memory mode to fit current memory.",
  tightMemoryIndicator: "Tight memory",
  tightMemoryDetail:
    "Running under tight memory — closing unused apps improves responsiveness.",
  tightMemoryHighDetail:
    "Running under high memory pressure — closing unused apps improves responsiveness.",
  actionDownload: "Download",
  actionLoad: "Start",
  actionResume: "Resume",
  actionLoadAnyway: "Start anyway",
  actionUnload: "Stop",
  downloadModel: "Download {name}",
  cancelModel: "Cancel {name}",
  cancelSwitch: "Cancel switch to {name}",
  resumeDownloadModel: "Resume download {name}",
  removeModel: "Remove {name}",
  retryModel: "Retry {name}",
  loadModel: "Start {name}",
  resumeModel: "Resume {name}",
  unloadModel: "Stop {name}",
  useModelNamed: "Use {name}",
  switchModel: "Switch",
  useModel: "Use",
  downloadProgress: "{name} download progress",
  detailsOf: "{name} details",
  removeFromComputer: "Remove from computer",
  discardDownload: "Discard download",

  // The details of a model and of a Computer.
  copyEndpointOf: "Copy {name} API address",
  copiedEndpointOf: "Copied {name} API address",
  copyEndpoint: "Copy API address",
  factParameters: "Parameters",
  factSystem: "System",
  factMemory: "Memory",
  factOnDisk: "On disk",
  factDownload: "Download",
  factContext: "Context",
  showApiAddress: "Show API address",
  agentAccessPreparing: "Getting this model ready for Agents…",
  agentAccessUnavailable: "Agents can't use this model right now.",
  factFreeDisk: "Free disk",
  poolInUse: "{pool}: {used} of {total} in use",
  otherApps: "Other apps",
  otherAppsSize: "Other apps · {size}",
  systemAndEngine: "System & engine",
  systemAndEngineSize: "System & engine · {size}",
  hardware: "Hardware",

  makeRoomTitleNamed: "Free up memory for {name}?",
  makeRoomUnloads: "This stops {names} ({size}).",
  makeRoomSwitchAgents: "Agents will use {model} once it starts.",
  notEnoughMemoryTitle: "Not enough memory",
  notEnoughMemoryBody:
    "{name} needs {need}; {free} is free. Close some apps and try again.",
  loadAnywayWarning: "Starting anyway may slow the computer down.",
  unloadAndLoad: "Stop and start",
  roomFreeNow:
    "Enough memory is free now ({free} available). Click Start to begin.",
  unloadTitle: "Stop {name}?",
  unloadRestartsFor: "It automatically starts again when an Agent uses it.",
  unloadDescription: "Frees up {size} of memory immediately.",
  removeTitle: "Remove {name}?",
  removeDescription: "Deletes its files and frees {size} of disk.",
  usedByAgents: "Agents that use it will need another model.",
  // Where the Agents of a Computer get their model.
  modeAgentRuntimes: "Agent runtimes",
  hostedRemove: "Remove connection",
  hostedConfirmRemove: "Remove",
  hostedRemoveHelp:
    "Remove the saved server and key from this computer? Agents using this server will need another model. The server will keep running.",
  hostedRemoved: "Connection removed. No agents were switched.",
  hostedSave: "Save & Switch",
  modeHosted: "Self-hosted",
  sourceHosted: "Self-hosted \u00b7 {model}",
  hostedSaved: "Model saved. Choose Pi in chat to use it.",
  hostedUrl: "Server URL",
  hostedHint:
    "Use HTTPS or a local tunnel for LingerX Model Runtime. Other servers can also use private network HTTP.",
  hostedUrlInvalid: "Enter the server address, optionally ending in /v1.",
  hostedKit: "LingerX Model Runtime",
  hostedStandard: "OpenAI compatible",
  hostedEmpty: "No chat models are loaded. Load one on the server and refresh.",
  hostedAudio: "Send audio and speech synthesis requests to this server",
  hostedConcurrency: "Concurrency {count}",
  modeByok: "BYOK",
  modeByokPiOnly: "BYOK (Pi only)",
  modeLocal: "Local model",
  modeSubscription: "Subscription",
  activeSourceSummary: "Active: {source}",
  byokMagpieActiveNotice:
    "Magpie already routes {runtimes}. Only configure manual BYOK here if you want Pi to bypass Magpie and connect directly to a single custom API endpoint.",
  byokMagpieActiveNoticeGeneric:
    "Magpie already routes eligible runtimes. Only configure manual BYOK here if you want Pi to bypass Magpie and connect directly to a single custom API endpoint.",
  byokMagpieReadyNotice:
    "Magpie is ready above. Enable Magpie takeover to route multiple providers with zero manual keys, or expand below to configure a single direct endpoint for Pi.",
  magpieDirectByokEntry:
    "Need a single custom endpoint directly for Pi? Configure manual BYOK",
  magpieDirectByokAction: "Manual BYOK (Pi)",
  subscriptionNotice:
    "This computer currently uses Subscription ({runtime}). You can switch back anytime from the Subscription tab.",
  subscriptionNoticeGeneric:
    "This computer currently uses Subscription mode. You can switch back anytime from the Subscription tab.",
  subscriptionHeading: "CLI subscription runtimes",
  subscriptionDescription:
    "Use an authenticated coding CLI subscription on {computer}. Only runtimes that are signed in and ready can be selected.",
  subscriptionBatchHeading: "Batch Agent Runtime & Model",
  subscriptionBatchHeadingMagpie: "Agent Runtime & Model",
  subscriptionBatchDescription:
    "Configure a ready coding CLI subscription, model, and thinking depth to apply across Agents on {computer}.",
  subscriptionBatchDescriptionMagpie:
    "Choose which runtime harness Agents use on {computer}. Model routing and account failover for Magpie-routed runtimes are managed in Magpie.",
  subscriptionRuntimeSectionLabel: "Target subscription runtime",
  subscriptionRuntimeGroupMagpie: "Routed via Magpie",
  subscriptionRuntimeGroupDirect: "Direct runtimes (not managed by Magpie)",
  subscriptionRuntimeMagpieBadge: "Magpie",
  subscriptionRuntimeDirectBadge: "Direct",
  subscriptionRuntimeCustomCliBadge: "Custom CLI",
  subscriptionRuntimeAccount: "Account: {email}",
  subscriptionRuntimeOverridePath: "Path: {path}",
  subscriptionRuntimeOverrideEnvPath: "Override via {envVar}: {path}",
  subscriptionRuntimeOverrideConfigPath: "Configured path: {path}",
  subscriptionModelMagpieHint:
    "Upstream routing, quotas, and failover for {runtime} are managed in Magpie. Pick a model or route group exposed by Magpie here.",
  subscriptionModelDirectHint:
    "{runtime} uses native direct sign-in and bypasses Magpie.",
  subscriptionBatchOptionsToggle: "Batch options",
  subscriptionBatchOptionsSummary: "{scope} · {policy}",
  subscriptionOnBusyDeferShort: "Busy: switch after turn",
  subscriptionOnBusySkipShort: "Busy: keep current",
  subscriptionOnBusyTerminateShort: "Busy: stop and switch now",
  subscriptionSelected: "Selected",
  subscriptionSelectRuntime: "Select {runtime}",
  subscriptionNoReadyRuntime:
    "No subscription runtime is signed in and ready on {computer} yet.",
  subscriptionAgentSummary: {
    one: "Applies to {count} Agent on {computer} ({idle} idle · {busy} running)",
    other:
      "Applies to {count} Agents on {computer} ({idle} idle · {busy} running)",
  },
  subscriptionAgentSummaryNone:
    "No Agents are assigned to {computer} yet. Switching updates the default subscription runtime.",
  subscriptionPendingQueueLabel: {
    one: "{count} Agent has a pending switch queued for after its current turn:",
    other:
      "{count} Agents have pending switches queued for after their current turns:",
  },
  subscriptionModelLabel: "Model",
  subscriptionModelDefaultOption: "{runtime} default",
  subscriptionModelDefaultTag: "Default",
  subscriptionEffortLabel: "Thinking depth",
  subscriptionEffortOff: "Off",
  subscriptionEffortNone: "None",
  subscriptionEffortMinimal: "Minimal",
  subscriptionEffortLow: "Low",
  subscriptionEffortMedium: "Medium",
  subscriptionEffortHigh: "High",
  subscriptionEffortExtraHigh: "XHigh",
  subscriptionEffortMaximum: "Max",
  subscriptionEffortUltra: "Ultra",
  subscriptionScopeLabel: "Target scope",
  subscriptionScopeAll: "All Agents ({count})",
  subscriptionScopeFollowDefault: "Default-following ({count})",
  subscriptionScopeSelected: "Selected Agents ({selected}/{total})",
  subscriptionScopeSelectAll: "Select all",
  subscriptionScopeClearAll: "Clear",
  subscriptionAgentBusyBadge: "Running",
  subscriptionAgentIdleBadge: "Idle",
  subscriptionAgentPendingBadge: "Pending → {target}",
  subscriptionAgentAnotherMeTag: "Another Me",
  subscriptionOnBusyLabel: "When Agents are running",
  subscriptionRecommendedBadge: "Recommended",
  subscriptionOnBusyDeferTitle:
    "Switch idle now; apply to busy Agents after their current turn",
  subscriptionOnBusyDeferHint:
    "Running tasks finish undisturbed and automatically adopt the new runtime and model on completion.",
  subscriptionOnBusySkipTitle: "Switch idle Agents only",
  subscriptionOnBusySkipHint:
    "Leave busy Agents on their current runtime and model.",
  subscriptionOnBusyTerminateTitle:
    "Stop running tasks and switch all immediately",
  subscriptionOnBusyTerminateHint:
    "Cancels active turns on targeted Agents right away. Confirmation required.",
  subscriptionApplyButton: {
    one: "Apply to {count} Agent",
    other: "Apply to {count} Agents",
  },
  subscriptionTerminateConfirmTitle: "Stop running tasks and switch now?",
  subscriptionTerminateConfirmDescription: {
    one: "{count} Agent ({names}) is currently running on {computer}. Stopping its active task cannot be undone.",
    other:
      "{count} Agents ({names}) are currently running on {computer}. Stopping their active tasks cannot be undone.",
  },
  subscriptionTerminateConfirmAction: "Terminate & Switch",
  subscriptionSwitchTo: "Switch to {runtime}",
  subscriptionStandbyHint:
    "Downloaded local models stay cached on disk (only unloaded from memory to standby), so you can switch back anytime without re-downloading.",
  subscriptionManageHint:
    "Install, sign in, or re-check runtimes in Computers settings.",
  subscriptionOpenComputers: "Open Computers settings",
  antigravityAccountsHeading: "Antigravity accounts",
  antigravityAccountsDescriptionOrca:
    "Read-only view of Antigravity accounts managed by Orca on this computer. Switch or manage accounts in Orca.",
  antigravityAccountsDescriptionNativeWithOrca:
    "Single-account mode following the active agy CLI login on this computer. Open Orca to view all Orca-managed accounts and quotas.",
  antigravityAccountsDescriptionNative:
    "Single-account mode following the active agy CLI login on this computer. Switch accounts in agy CLI and LingerX follows automatically.",
  antigravityAccountsRefresh: "Refresh",
  antigravityAccountsLoading: "Loading Antigravity account status…",
  antigravityAccountsLoadFailed: "Couldn't load Antigravity account status.",
  antigravitySourceOrca: "Orca",
  antigravitySourceAgyCli: "agy CLI",
  antigravityRuntimeOverrideWithAccount:
    "LingerX is running Antigravity via a custom CLI ({path}) with account {email}.",
  antigravityRuntimeOverrideOnly:
    "LingerX is running Antigravity via a custom CLI ({path}) instead of the default agy CLI.",
  antigravityRuntimeOverrideEnvNote:
    "Set via {envVar}. Host Orca or default agy CLI accounts below may differ from the account LingerX actually uses.",
  antigravityRuntimeOverrideConfigNote:
    "Set in LingerX runtime config. Host Orca or default agy CLI accounts below may differ from the account LingerX actually uses.",
  antigravityRuntimeActiveMismatch:
    "LingerX last detected active Antigravity account {email}, which differs from the host account highlighted below.",
  antigravityActiveBadge: "Active",
  antigravitySignedInBadge: "Signed in",
  antigravityCurrentLabel: "Current agy CLI login",
  antigravityCurrentUnknown: "Signed in on this computer",
  antigravityCurrentUnsigned:
    "No active Antigravity login detected. Sign in with agy CLI on this computer.",
  antigravityBucketGemini: "Gemini",
  antigravityBucketThirdParty: "3P (Claude/GPT)",
  antigravityBucketAll: "All models",
  antigravityWindowFiveHours: "5h",
  antigravityWindowWeekly: "7d",
  antigravityQuotaUsed: "{bucket} · {percent}% used",
  antigravityQuotaExhausted: "{bucket} · Exhausted ({countdown})",
  antigravityCountdownHoursMinutes: "{hours}h {minutes}m",
  antigravityCountdownMinutesSeconds: "{minutes}m {seconds}s",
  antigravityCountdownSeconds: "{seconds}s",
  antigravityUnsupported:
    "Update this computer's LingerX daemon to view Antigravity account status.",
  antigravityOfflineHint:
    "This computer is offline. Account status will refresh when it reconnects.",
  leaveSubscriptionTitle: "Switch away from Subscription?",
  leaveSubscriptionDescription:
    "Switch {computer} from Subscription ({runtime}) to {target}? You can return to Subscription anytime from the Subscription tab.",
  leaveSubscriptionDescriptionPi:
    "Switch Pi Agents on {computer} to {target}? Native subscription runtimes stay installed, and you can switch back anytime from the Subscription tab.",
  leaveSubscriptionConfirm: "Switch model source",
  sourceByok: "BYOK · {model}",
  sourceDirect: "Direct · {runtime}",
  sourceDirectDetail: "Direct · {runtime} · {model}",
  sourceMagpie: "Magpie · {runtime}",
  sourceMagpieDetail: "Magpie · {runtime} · {model}",
  sourceSubscription: "Subscription · {runtime}",
  sourceSubscriptionDetail: "Subscription · {runtime} · {model}",
  byokExplanation:
    "Use your own OpenAI- or Anthropic-compatible endpoint with Pi.",
  switched: "Switched.",
  agentsNowUse: "Pi Agents now use {source}.",
  agentsNowUseAll: "Agents now use {source}.",
  agentsMoved: {
    one: "{count} Agent was moved.",
    other: "{count} Agents were moved.",
  },
  agentsDeferred: {
    one: "{count} busy Agent queued for after its current turn ({names}).",
    other:
      "{count} busy Agents queued for after their current turns ({names}).",
  },
  agentsSkipped: {
    one: "{count} busy Agent skipped ({names}).",
    other: "{count} busy Agents skipped ({names}).",
  },
  tasksEnded: {
    one: "{count} task was ended.",
    other: "{count} tasks were ended.",
  },
  terminateTitle: "End running tasks?",
  terminateDescription: {
    one: "{names} is working on tasks on {computer}. Switching Pi's model source ends them for good; to keep them, switch later.",
    other:
      "{names} are working on tasks on {computer}. Switching Pi's model source ends them for good; to keep them, switch later.",
  },
  terminateDescriptionAll: {
    one: "{names} is working on tasks on {computer}. Switching the model source ends them for good; to keep them, switch later.",
    other:
      "{names} are working on tasks on {computer}. Switching the model source ends them for good; to keep them, switch later.",
  },
  terminateDescriptionSome:
    "Some Pi Agents are working on tasks on {computer}. Switching now ends them for good; to keep them, switch later.",
  terminateDescriptionSomeAll:
    "Some Agents are working on tasks on {computer}. Switching now ends them for good; to keep them, switch later.",
  terminateConfirm: "Terminate tasks & Switch",
  modelSource: "Model source",
  inUse: "In use",
  byokUrl: "API URL",
  byokUrlInvalid: "Enter a full http(s) URL without query parameters.",
  byokOriginKeyHint:
    "For security, saved keys are only reused for the original endpoint host. Enter a key for the new host.",
  byokShowSuggestions: "Show {label} suggestions",
  byokSuggestions: "{label} suggestions",
  keySavedHint: "Saved",
  apiKey: "API key",
  byokShowApiKey: "Show API key",
  byokMaskApiKey: "Mask API key",
  byokDiscardUnsavedTitle: "Discard unsaved changes?",
  byokDiscardUnsavedDescription:
    "You have unsaved changes. Leave this page and discard them?",
  byokDiscardChanges: "Discard",
  model: "Model",
  byokModelIdTooLong: "Model ID must be at most {max} characters.",
  listModels: "List models",
  byokContextTokens: "{tokens}-token context",
  byokContextKilo: "{thousands}K context",
  byokTest: "Test",
  byokConnected: "Connected",
  byokCouldNotConnect: "Couldn't connect",
  byokBackendOllama: "Ollama",
  byokBackendLmStudio: "LM Studio",
  byokBackendLlamaCpp: "llama.cpp",
  byokStateLoaded: "Loaded",
  byokStateNotLoaded: "Not loaded",
  byokNativeSpecTitle: "Detected native model specs",
  byokNativeLoadedStrip: "Loaded in memory on {backend}",
  byokNativeMemoryLabel: "Memory",
  byokNativeVramValue: "VRAM {vram}",
  byokNativeSizeValue: "Size {size}",
  byokNativeContextLabel: "Context",
  byokNativeContextLoadedOfMax: "{loaded} loaded / {max} max",
  byokNativeArchLabel: "Architecture",
  byokNativeCapabilitiesLabel: "Capabilities",
  byokNativeExpiresLabel: "Keep-alive until",
  byokNativeBuildLabel: "Build",
  saveAndSwitch: "Save & Switch to BYOK",

  // Why an action on a model or a read of the page failed.
  refusalOffline:
    "The computer is offline. Reconnect it in Computers, then try again.",
  refusalActionFailed: "The computer couldn't start this. Try again.",
  refusalUnconfirmed:
    "The computer didn't confirm in time. Its models below show what it's doing.",
  refusalForbidden:
    "Only the person who connected this computer can manage its models.",
  refusalDiskInsufficient:
    "There isn't enough free disk on the computer for this model.",
  refusalInvalidState:
    "The model changed on the computer. Check its status and try again.",
  refusalJobRunning:
    "The computer is still working on this model. Wait for it to finish.",
  refusalMemoryInsufficient:
    "The computer doesn't have enough memory for this model.",
  refusalNoRoom:
    "There isn't enough free memory to start it. Close memory-heavy apps or stop another model, then recheck memory.",
  refusalPlatformUnsupported: "This model doesn't run on this computer.",
  refusalGpuUnsupported:
    "This computer doesn't have a supported GPU for local models.",
  refusalDriverUpdateRequired:
    "Update the NVIDIA driver on this computer before downloading or starting local models.",
  refusalRuntimeDependencyMissing:
    "This computer is missing a system runtime library required for local models.",
  refusalModelUnknown: "The computer doesn't have this model anymore.",
  refusalServiceUnavailable:
    "LingerX couldn't reach the computer right now. Try again.",
  refusalToolsUnavailable:
    "The local model tools on this computer aren't working.",
  refusalComputerNotFound:
    "This computer wasn't found. It may have been removed.",
  somethingWentWrong: "Something went wrong. Try again.",

  // Why the last load or download of a model failed.
  errorCancelled: "Starting was cancelled.",
  errorChecksumMismatch:
    "The downloaded files were damaged. Remove the model and download it again.",
  errorDiskInsufficient: "There wasn't enough free disk.",
  errorDownloadFailed: "The download didn't finish.",
  errorDriverUpdateRequired:
    "The NVIDIA driver on this computer is too old for the local model engine. Update the driver, then try again.",
  errorEngineStartFailed: "The model engine didn't start.",
  errorGatewayRegistrationFailed:
    "It started, but Agents couldn't be given access to it.",
  errorGpuUnsupported:
    "This computer doesn't have a supported GPU for local models.",
  errorHealthCheckFailed: "The model started but didn't answer.",
  errorInvalidState: "The model was busy with another step.",
  errorJobRunning: "Another step was still running.",
  errorLoadNoRoom: "There wasn't enough free memory to start it.",
  errorLoadNoRoomShortfall:
    "Needs {shortfall} more free memory ({free} free, {need} minimum required).",
  errorLoadNoRoomShortfallOnly: "Needs {shortfall} more free memory to start.",
  errorMemoryInsufficient: "The computer doesn't have enough memory for it.",
  errorModelFilesMissing:
    "Its files are missing. Remove the model and download it again.",
  errorModelUnknown: "The computer doesn't know this model anymore.",
  errorNetworkUnavailable: "The computer couldn't reach the network.",
  errorOutOfMemory: "It ran out of memory while starting.",
  errorRuntimeDependencyMissing:
    "A required system runtime library is missing on this computer.",
  errorUnknownError: "Something went wrong on this computer. Try again.",
  errorGatewayHomeNotPrivate:
    "It started, but Agents couldn't be given access to it: a LingerX folder on the computer belongs to another account.",
  errorGatewayHomeNotPrivatePath:
    "It started, but Agents couldn't be given access to it: the folder {path} belongs to another account. Quit LingerX, rename that folder, then open LingerX and start the model again.",
  noteNoRoomToLoad:
    "It downloaded, but there wasn't enough free {place} to start it. Start it when there is room.",
  standbyShortfallVramSizes:
    "Downloaded and not running — needs {need} of GPU memory (VRAM), {have} available. Free VRAM, then click Start.",
  standbyShortfallVram:
    "Downloaded and not running — not enough GPU memory (VRAM) right now. Free VRAM, then click Start.",
  standbyShortfallRamSizes:
    "Downloaded and not running — needs {need} of system memory (RAM), {have} available. Free memory, then click Start.",
  standbyShortfallRam:
    "Downloaded and not running — not enough system memory (RAM) right now. Free memory, then click Start.",
  standbyShortfallMemorySizes:
    "Downloaded and not running — needs {need} of memory, {have} available. Free memory, then click Start.",
  standbyShortfallMemoryNeedOnly:
    "Downloaded and not running — needs {need} of memory to start. Free memory, then click Start.",
  standbyShortfallMemory:
    "Downloaded and not running — not enough memory right now. Free memory, then click Start.",

  // Why a model can't be downloaded to this Computer.
  unavailableMemory: "This computer doesn't have enough memory for it.",
  unavailableMemoryReclaimable:
    "This computer doesn't have enough free memory right now. Close memory-heavy apps and recheck memory.",
  unavailableMemorySizes:
    "Needs {need} of memory; this computer has {have} for models.",
  unavailableMemorySizesReclaimable:
    "Needs {need} of memory; {have} is available right now. Close memory-heavy apps and recheck memory.",
  unavailableVram:
    "This computer doesn't have enough GPU memory (VRAM) for it.",
  unavailableVramReclaimable:
    "This computer doesn't have enough free GPU memory (VRAM) right now. Close GPU-heavy apps and recheck memory.",
  unavailableVramSizes:
    "Needs {need} of GPU memory (VRAM); this computer has {have} available.",
  unavailableVramSizesReclaimable:
    "Needs {need} of GPU memory (VRAM); {have} is available right now. Close GPU-heavy apps and recheck memory.",
  unavailableSystemMemory:
    "This computer doesn't have enough system memory (RAM) for it.",
  unavailableSystemMemoryReclaimable:
    "This computer doesn't have enough free system memory (RAM) right now. Close memory-heavy apps and recheck memory.",
  unavailableSystemMemorySizes:
    "Needs {need} of system memory (RAM); this computer has {have} available.",
  unavailableSystemMemorySizesReclaimable:
    "Needs {need} of system memory (RAM); {have} is available right now. Close memory-heavy apps and recheck memory.",
  unavailableDisk: "There isn't enough free disk for it.",
  unavailableDiskSizes: "Needs {need} of disk; {have} is free.",
  unavailableGpuAmd:
    "AMD GPUs aren't supported for local models yet. Local models require an NVIDIA GPU or Apple Silicon Mac; use BYOK on this computer instead.",
  unavailableGpuIntel:
    "Intel GPUs aren't supported for local models yet. Local models require an NVIDIA GPU or Apple Silicon Mac; use BYOK on this computer instead.",
  unavailableGpuNone:
    "No supported GPU was detected on this computer. Local models require an NVIDIA GPU or Apple Silicon Mac; use BYOK instead.",
  unavailableDriverUpdateVersions:
    "Update your NVIDIA driver: the current driver supports CUDA {detected}, but local models require CUDA {required} or newer.",
  unavailableDriverUpdateVersionsDriver:
    "Update your NVIDIA driver to {driver}+ (CUDA {required}). The current driver supports CUDA {detected} — only the graphics driver needs an update, not CUDA Toolkit.",
  unavailableDriverEngineVersionsDriver:
    "{engine} requires NVIDIA driver {driver}+ (CUDA {required}). Your driver supports CUDA {detected} — only the graphics driver needs an update, not CUDA Toolkit.",
  unavailableDriverEngineVersions:
    "{engine} requires an NVIDIA driver supporting CUDA {required} or newer. Your current driver supports CUDA {detected}.",
  unavailableDriverEngineRequiredDriver:
    "{engine} requires NVIDIA driver {driver}+ (CUDA {required}). Only the graphics driver needs an update, not CUDA Toolkit.",
  unavailableDriverEngineRequiredOnly:
    "{engine} requires an NVIDIA driver supporting CUDA {required} or newer.",
  unavailableDriverUpdateRequiredOnly:
    "Update your NVIDIA driver: local models require CUDA {required} or newer.",
  unavailableDriverUpdateUnknown:
    "Update your NVIDIA driver to run local models on this computer.",
  updateDriverAction: "Update driver…",
  driverCheckAgain: "Check again",
  driverDialogTitle: "Update NVIDIA driver",
  driverDialogGpuLabel: "Graphics card",
  driverDialogCurrentLabel: "Current",
  driverDialogRequiredLabel: "Required",
  driverDialogCurrentDriverCuda: "Driver {driver} · CUDA {cuda}",
  driverDialogCurrentCudaOnly: "CUDA {cuda}",
  driverDialogCurrentUnknown: "Not detected",
  driverDialogRequiredDriverCuda: "Driver {driver}+ · CUDA {cuda}",
  driverDialogRequiredCudaOnly: "CUDA {cuda}+",
  driverDialogRequiredLatest: "Latest NVIDIA driver",
  driverDialogNoToolkitNote: "CUDA Toolkit isn't needed.",
  driverDialogInstallUpdate: "Install driver update",
  driverDialogDirectInstallHint:
    "Installs NVIDIA's signed driver; Windows asks for admin permission.",
  driverDialogDownloading: "Downloading NVIDIA driver {version}…",
  driverDialogDownloadingProgress:
    "Downloading NVIDIA driver {version}… {done} / {total} ({percent}%)",
  driverDialogVerifying: "Verifying NVIDIA digital signature for {version}…",
  driverDialogInstalling:
    "Installing NVIDIA driver {version}… Your screen may blink briefly.",
  driverDialogRebootRequired:
    "NVIDIA driver {version} installed. Restart Windows to finish — when you reopen LingerX, your GPU will be rechecked automatically.",
  driverDialogInstallComplete:
    "NVIDIA driver {version} installed. Rechecking your GPU now…",
  driverDialogErrorUnsupportedGpu:
    "Automatic install supports GeForce RTX cards. Use NVIDIA App or Download from NVIDIA below.",
  driverDialogErrorLookupFailed:
    "Couldn't reach NVIDIA's driver lookup right now. Try again or use Download from NVIDIA.",
  driverDialogErrorVersionTooOld:
    "NVIDIA hasn't published a compatible automatic package for this CUDA requirement yet. Use Download from NVIDIA.",
  driverDialogErrorDownloadFailed:
    "The driver download was interrupted. Try again or use Download from NVIDIA.",
  driverDialogErrorSignatureInvalid:
    "The downloaded file failed NVIDIA digital signature verification and was deleted for safety. Use Download from NVIDIA.",
  driverDialogErrorUacCancelled:
    "Administrator permission was cancelled. Try again or update through NVIDIA App.",
  driverDialogErrorInstallFailed:
    "The NVIDIA installer didn't finish. Try again, or use NVIDIA App or Download from NVIDIA.",
  driverResumeBannerRegion: "NVIDIA driver update status",
  driverResumeRebootTitle: "Restart Windows to finish the NVIDIA driver update",
  driverResumeRebootBody:
    "NVIDIA driver {version} is installed. Restart Windows, then reopen LingerX to unlock local models.",
  driverResumeReadyTitle: "NVIDIA driver {version} is ready",
  driverResumeReadyBody:
    "Your local models have been rechecked with the updated driver.",
  driverResumeReadyModelBody:
    "Your local models have been rechecked — {model} is ready to download.",
  driverResumeDownloadModel: "Download {model}",
  driverResumeDismiss: "Dismiss",
  driverDialogOpenNvidiaApp: "Open NVIDIA App",
  driverDialogOpenGfe: "Open GeForce Experience",
  driverDialogNvidiaAppSteps:
    "In {app}, open Drivers, download the latest driver, and choose Express Installation. LingerX checks again when you return.",
  driverDialogDownloadOfficial: "Download from NVIDIA",
  driverDialogWindowsManualHint:
    "Choose your GPU on NVIDIA's download page, install the latest Game Ready or Studio driver, then return here.",
  driverDialogCopyGpu: "Copy GPU name",
  driverDialogLinuxHint:
    "Run this command in a terminal on {computer}, restart, then click Check again.",
  driverDialogLinuxUbuntuTab: "Ubuntu / Debian",
  driverDialogLinuxFedoraTab: "Fedora",
  driverDialogCopyCommand: "Copy command",
  driverDialogVerifyHint:
    "After restarting, confirm the CUDA version at the top right of",
  driverDialogReadGuide: "Read step-by-step guide",
  driverDialogReadyBanner:
    "Your NVIDIA driver now meets the requirement. You can download this model now.",
  driverDialogReadyUpgradeBanner:
    "Your NVIDIA driver now meets the requirement. You can upgrade this model's engine now.",
  driverDialogLaunchFailed:
    "Couldn't launch {app} automatically. Use Download from NVIDIA instead.",
  driverDialogCopyFailed: "Couldn't copy to clipboard.",
  unavailableMissingLibraries:
    "Install the missing system library ({libraries}) on this computer, then click Recheck memory.",
  unavailableGlibcVersions:
    "This system's glibc ({detected}) is older than the {required} required by the local model engine.",
  unavailableRuntimeDependency:
    "This computer is missing a system runtime library required by the local model engine.",
  unavailableGeneric: "This model isn't available on this computer right now.",

  // Host-level blockers and debug mode notices.
  hostBlockerRegion: "Local model requirements",
  hostBlockerGpuTitle: "Local models need an NVIDIA GPU or Apple Silicon Mac",
  hostBlockerGpuAmdBody:
    "This computer has an AMD GPU, which isn't supported for local models yet.",
  hostBlockerGpuIntelBody:
    "This computer has an Intel GPU, which isn't supported for local models yet.",
  hostBlockerGpuNoneBody: "No supported GPU was found on this computer.",
  switchToByok: "Switch to BYOK",
  hostBlockerDriverTitle: "Update the NVIDIA driver to use local models",
  hostBlockerDriverBody:
    "The installed driver supports CUDA {detected}, while the local model engine requires CUDA {required} or newer.",
  hostBlockerDriverRequiredOnlyBody:
    "The local model engine needs an NVIDIA driver with CUDA {required} or newer.",
  hostBlockerDriverUnknownBody:
    "The installed NVIDIA driver is too old for the local model engine.",
  hostBlockerRuntimeTitle:
    "Install missing runtime dependencies to use local models",
  hostBlockerRuntimeLibrariesBody:
    "This computer is missing {libraries} (for example, libgomp1 on Ubuntu/Debian).",
  hostBlockerRuntimeGlibcBody:
    "This system has glibc {detected}, while the local model engine requires glibc {required} or newer.",
  hostBlockerRuntimeGenericBody:
    "This computer is missing a system library the local model engine needs.",
  debugBannerRegion: "Debug mode active",
  debugBannerTinyTitle: "Debug mode active (tiny)",
  debugBannerSimulateTitle: "Debug mode active (simulate)",
  debugBannerEnvBody:
    "LOCALMODELS_DEBUG is overriding the catalog. Unset it and restart LingerX.",
  debugBannerConfigBody:
    "A debug config ({path}) is overriding the catalog. Run localmodels debug off or delete it.",
  debugBannerConfigBodyHidden:
    "A debug config on this computer is overriding the catalog. Turn off debug mode there.",

  // A Computer that reports no model library.
  libraryNotReportedTitle: "{computer} hasn't reported local models yet",
  libraryNotReportedBody:
    "It reports them once it connects with an up-to-date LingerX app.",
  libraryNotReportedNoSourceBody:
    "Install or update to an up-to-date LingerX app on that computer before configuring local models or BYOK.",
  libraryToolFailedTitle: "Couldn't read the local models on {computer}",
  libraryToolFailedBody:
    "The local model tools on this computer didn't answer. Check that they're installed and working, then open this page again.",
  libraryToolFailedNoSourceBody:
    "The local model tools on this computer didn't answer. Check that LingerX is installed and up to date before configuring local models or BYOK, then try again.",
  libraryInactiveTitle: "Local models are off on {computer}",
  libraryInactiveBody:
    "LingerX Model Runtime is installed. Enable local models to open the library.",
  libraryEnable: "Enable local models",
  libraryOnDevice: "Models on {computer}",
  independentKit: "{model} · Self-hosted model. Manage it on its host.",
  libraryToolNotInstalledTitle: "Local models aren't set up on {computer}",
  libraryToolNotInstalledBody:
    "The computer owner can set up local models here. LingerX downloads the required tools if needed.",
  librarySetup: "Set up local models",
  libraryToolNotInstalledNoSourceBody:
    "Run Quick Install in the LingerX desktop app or update LingerX on that computer before configuring local models or BYOK.",

  // Why a model-source switch, endpoint test or read failed.
  sourceAgentsWorking: "Agents on this computer are working on tasks.",
  sourceByokAuthFailed: "The endpoint rejected the API key.",
  sourceByokGatewayFailed: "The computer couldn't configure its BYOK profile.",
  sourceByokGatewayFailedDetail:
    "The computer couldn't configure its BYOK profile: {detail}",
  sourceByokInvalidConfig:
    "The computer can't use this endpoint. An HTTPS endpoint needs an API key; plain HTTP works only on this computer or your local network.",
  sourceByokNotFound:
    "Nothing answered at the endpoint's address, or it doesn't serve this model ID.",
  sourceByokUnreachable: "The computer couldn't reach the endpoint.",
  sourceByokUpstreamRejected: "The endpoint rejected the test request.",
  sourceNoRoom:
    "There isn't enough free memory on the computer to start that model. Close memory-heavy apps or stop another model, recheck memory, and try again.",
  sourceSwitchFailed: "The computer couldn't switch. Try again.",
  sourceForbidden:
    "Only the person who connected this computer can change its models.",
  sourceUnavailable:
    "This computer can't switch models. Update LingerX on it, then try again.",
  sourceUnconfirmed:
    "The computer didn't answer in time. It may still be switching; check again in a minute.",
  sourceByokProbeUnconfirmed:
    "The computer didn't answer in time while checking the endpoint. Try again.",
  sourceRuntimeNotEnabled: "This AI runtime isn't set up on the computer.",
  sourceReadUnconfirmed: "The computer didn't answer in time.",
  sourceReadFailed:
    "Couldn't read how Agents on this computer get their model.",

  // Unified memory multimodal budget bar and modality group cards.
  multimodalBudgetRegion: "Unified memory multimodal budget",
  multimodalBudgetTitle: "Unified memory multimodal budget",
  multimodalBudgetActive: "{active} / {ceiling} active",
  multimodalBudgetSafeLine: "Safe ceiling {ceiling} / {total}",
  multimodalBudgetStatusSafe: "Within safe ceiling",
  multimodalBudgetStatusNear: "Near safe ceiling",
  multimodalBudgetStatusOver: "Above safe ceiling",
  multimodalBudgetBarAria:
    "Unified memory usage: {active} active against {ceiling} safe ceiling out of {total} total.",
  multimodalLegendPinned: "Pinned retrieval · {size}",
  multimodalLegendPinnedMeasured: "Pinned retrieval (measured) · {size}",
  multimodalLegendPinnedEstimated: "Pinned retrieval (est.) · ~{size}",
  multimodalLegendPinnedInactive:
    "Pinned retrieval · 0 GB ({reserve} est. when enabled)",
  multimodalLegendPinnedUnavailable:
    "Pinned retrieval · telemetry unavailable ({reserve} reserve)",
  multimodalLegendLlm: "Primary LLM · {size}",
  multimodalLegendActiveBurst: "Active multimodal · {size}",
  multimodalLegendCeiling: "Safe ceiling · {ceiling}",
  multimodalLegendReserve: "System reserve · {size}",
  multimodalArbiterYielded: "Soft-yielded to {modality} ({models})",
  multimodalArbiterYieldedGeneric: "Soft-yielded to {modality}",
  multimodalArbiterExclusiveActive: "Exclusive lease active",
  multimodalArbiterQueued: "{count} queued",
  multimodalModalityImage: "image",
  multimodalModalityVideo: "video",
  multimodalModalityAudio: "audio",
  multimodalRuntimeReady: "Engine ready",
  multimodalRuntimeNotInstalled: "Not installed",
  multimodalRuntimeRunningModel: "Running · {model}",
  multimodalGroupResidentTitle: "Resident retrieval & decision",
  multimodalGroupResidentModels:
    "Qwen3-Embedding-0.6B · Qwen3-Reranker-0.6B · oMLX /v1/systemone",
  multimodalGroupResidentNote:
    "Pinned in oMLX (~{size}) for hybrid retrieval and zero-decode memory decisions.",
  multimodalGroupLlmTitle: "Primary LLM",
  multimodalGroupLlmStandby: "No local LLM loaded",
  multimodalGroupLlmHeadroom:
    "{headroom} headroom before safe ceiling; oMLX SSD KV speeds up reload after yield.",
  multimodalGroupLlmHeadroomSimple:
    "{headroom} headroom remaining before the safe memory limit.",
  multimodalGroupLlmOverNote:
    "Active memory exceeds the safe ceiling; unload unused models or rely on soft yield.",
  multimodalGroupImageTitle: "On-demand image",
  multimodalGroupImageNote:
    "mflux sidecar auto-unloads after 60 s idle; soft yield preserves oMLX SSD KV.",
  multimodalGroupImageSimpleNote:
    "Releases memory automatically after 60 s idle and pauses chat models briefly when needed.",
  multimodalGroupVideoTitle: "Exclusive video",
  multimodalGroupVideoNote:
    "Unloads active LLM during async clip render and returns Metal memory immediately on exit (14B blocked).",
  multimodalGroupVideoSimpleNote:
    "Temporarily pauses active chat models while generating a video clip and frees memory right after.",
  multimodalStrategyCoexist: "Coexist",
  multimodalStrategyCoexistEstimated: "Coexist (est.)",
  multimodalStrategyPartialMeasured: "Partially resident",
  multimodalStrategyPartialEstimated: "Partially resident (est.)",
  multimodalStrategySoftYield: "Soft yield",
  multimodalStrategyExclusive: "Exclusive lease",
  multimodalStrategyOverBudget: "Over ceiling",
  multimodalStrategyActive: "Active",
  multimodalStrategyStandby: "Standby",
  multimodalStrategyTelemetryUnavailable: "Telemetry unavailable",
  multimodalPeakSize: "{size} peak",
  multimodalDiskSize: "{size} disk",
  multimodalBudgetSubtitle:
    "Install or uninstall non-LLM engines and weights on this computer; primary LLMs are managed in the model list below.",
  multimodalGroupResidentInactiveNote:
    "0 GB currently resident. Install oMLX and retrieval models below to enable local hybrid search and /v1/systemone memory decisions (~{size} estimated when enabled).",
  multimodalGroupResidentInactiveSimpleNote:
    "0 GB currently resident; ~{size} estimated when local memory search is enabled.",
  multimodalGroupResidentMeasuredNote:
    "Measured resident {size} in active local retrieval memory.",
  multimodalGroupResidentMeasuredPartialNote:
    "Measured resident {size} currently loaded ({reserve} full reserve when all retrieval models are active).",
  multimodalGroupResidentEstimatedNote:
    "Estimated resident ~{size} in active local retrieval runtime (not directly measured).",
  multimodalGroupResidentEstimatedPartialNote:
    "Estimated resident ~{size} currently active ({reserve} full reserve, not directly measured).",
  multimodalGroupResidentTelemetryUnavailableNote:
    "Live retrieval memory telemetry unavailable (~{size} reference reserve, excluded from active usage).",
  multimodalGroupResidentSystemOneHint:
    "oMLX /v1/systemone reuses the active oMLX runtime with no separate weights.",
  multimodalEngineLabel: "{name} engine",
  multimodalSimpleServiceRetrieval: "Memory search service",
  multimodalSimpleServiceImage: "Image generation service",
  multimodalSimpleServiceVideo: "Video generation service",
  multimodalSimpleServiceDefault: "Local model service",
  multimodalSimplePoolAssistLabel: "Document & assist runtime",
  multimodalSimplePoolVoiceLabel: "Voice runtime",
  multimodalSimpleEnginePhasePreparing: "Preparing local runtime environment…",
  multimodalSimpleEnginePhaseInstalling: "Installing service components…",
  multimodalSimpleEnginePhaseVerifying: "Verifying installation…",
  multimodalSimpleEnginePhaseGeneric: "Setting up local service…",
  multimodalSimpleEngineFailedNote: "Installation didn't finish. Try again.",
  multimodalSimpleModelFailedNote: "Download didn't finish. Try again.",
  multimodalEngineInstalling: "Installing…",
  multimodalEngineUninstalling: "Uninstalling…",
  multimodalEngineInstalledManaged: "Installed (managed)",
  multimodalEngineInstalledExternal: "Detected on host",
  multimodalEngineRunning: "Running",
  multimodalEngineFailed: "Install failed",
  multimodalModelInstalled: "Installed",
  multimodalModelExternal: "Local cache",
  multimodalModelNotInstalled: "Not installed",
  multimodalModelDownloading: "Downloading…",
  multimodalModelDownloadingPercent: "Downloading {percent}%",
  multimodalModelRemoving: "Removing…",
  multimodalModelFailed: "Failed",
  multimodalActionInstallEngine: "Install engine",
  multimodalActionUninstallEngine: "Uninstall engine",
  multimodalActionStartEngine: "Start",
  multimodalActionStopEngine: "Stop",
  multimodalActionDownloadModel: "Download",
  multimodalActionRemoveModel: "Uninstall",
  multimodalActionCancel: "Cancel",
  multimodalActionRetry: "Retry",
  multimodalEngineRequiredHint:
    "Install the {engine} engine to run downloaded weights.",
  multimodalPlatformUnsupportedNote:
    "Local MLX multimodal engines require Apple Silicon macOS (arm64).",
  multimodalManageActionFailed:
    "Could not complete multimodal action: {reason}",
  multimodalManageFallbackError:
    "Could not complete the multimodal action. Try again.",
  multimodalSpeedMbps: "{speed} MB/s",
  multimodalDownloadProgressBytes: "{done} / {total}",

  // Decoupled localmodels kit updates.
  kitRuntimeVersionLabel: "Version",
  kitUpdateAvailableSummaryFallback:
    "Faster local inference and runtime stability improvements.",
  kitUpdateActionUpdate: "Update",
  kitUpdateActionUpdating: "Updating…",
  kitUpdateActionCheck: "Check for updates",
  kitUpdateActionChecking: "Checking…",
  kitUpdateActionRetry: "Retry",
  kitUpdateActionRollback: "Roll back",
  kitUpdateActionRollingBack: "Rolling back…",
  kitUpdateActionReleaseNotes: "Release notes",
  kitUpdateAutoUpdatedTitle: "Automatically updated to v{version}",
  kitUpdateAutoUpdatedTitleGeneric: "Local runtime automatically updated",
  kitUpdateAutoUpdatedFrom: "from v{previousVersion}",
  kitUpdateAutoUpdatedBodyFallback:
    "Signed open-source runtime update applied with no restart.",
  kitAutoUpdateSectionTitle: "Local runtime",
  kitAutoUpdateTitle: "Automatic runtime updates",
  kitAutoUpdateVersion: "v{version}",
  kitAutoUpdatePrivacyNote:
    "Installs signed open-source runtime updates in the background without restarting LingerX. Only fetches public release files — never uploads local data.",
  kitAutoUpdateEnvForcedNote:
    "Managed by LINGER_LOCALMODELS_KIT_AUTO_UPDATE on this computer.",
  kitAutoUpdateManualHint:
    "Manual updates only — LingerX checks for updates and lets you install them.",
  kitAutoUpdateRollbackHint:
    "Previous version v{version} is ready if you need to roll back.",
  kitAutoUpdateRollbackHintGeneric:
    "The previous runtime version is ready if you need to roll back.",
  kitAutoUpdateSkipBackoff:
    "Automatic update paused after a download error and will retry later.",
  kitAutoUpdateSkipSuppressed:
    "Automatic update skipped this version after a failed check. You can still update manually.",
  kitUpdateIncompatibleTitle: "Engine update requires a newer LingerX",
  kitUpdateIncompatibleBody:
    "Update LingerX to v{minVersion} or newer to install this update.",
  kitUpdateIncompatibleBodyGeneric:
    "Update LingerX on this computer to install this update.",
  kitUpdateDownloadingTitle: "Downloading engine update…",
  kitUpdateDownloadProgress: "{downloaded} / {total}",
  kitUpdateVerifyingTitle: "Verifying engine update…",
  kitUpdateVerifyingBody: "Checking package integrity before activating.",
  kitUpdateWaitingForJobsTitle: "Waiting for active tasks to finish…",
  kitUpdateWaitingForJobsBody:
    "Running models stay active and switch automatically once idle.",
  kitUpdateActivatingTitle: "Activating updated engine…",
  kitUpdateActivatingBody:
    "Applying the updated runtime without restarting LingerX.",
  kitUpdateRolledBackTitle:
    "Rolled back local models engine from v{from} to v{to}",
  kitUpdateRolledBackTitleGeneric:
    "Rolled back local models engine to the previous version",
  kitUpdateRolledBackBody:
    "The new engine did not pass the live health check, so LingerX restored the previous version automatically.",
  kitUpdateManualRolledBackTitle:
    "Reverted local models engine from v{from} to v{to}",
  kitUpdateManualRolledBackTitleGeneric:
    "Reverted local models engine to the previous version",
  kitUpdateManualRolledBackBody:
    "Version v{from} will be skipped until a newer release is available.",
  kitUpdateManualRolledBackBodyGeneric:
    "The previous local models engine version is now active.",
  kitUpdateFailedTitle: "Engine update failed",
  kitUpdateFailedBody:
    "The update could not finish on this computer. Try again.",
  kitStateIdle: "Ready",
  kitStateChecking: "Checking for updates…",
  kitStateUpToDate: "Up to date",
  kitStateAvailable: "Update v{version} available",
  kitStateAvailableGeneric: "Update available",
  kitStateDisabled: "Updates disabled",
  kitRefusalOffline:
    "This computer is offline. Reconnect it in Computers settings, then try again.",
  kitRefusalForbidden:
    "Only the person who connected this computer can update its local models engine.",
  kitRefusalUnsupported:
    "This computer does not support independent local models engine updates yet.",
  kitRefusalDisabled:
    "Local models engine updates are disabled on this computer.",
  kitRefusalInProgress:
    "Another local models engine update is already in progress.",
  kitRefusalNoRollbackTarget:
    "There is no previous local models engine version to roll back to.",
  kitRefusalFailed:
    "This computer couldn't start the engine update action. Try again.",
  kitRefusalUnconfirmed:
    "This computer didn't confirm in time. Check the status in a moment.",
  kitRefusalServiceUnavailable:
    "LingerX couldn't reach this computer. Try again.",

  // In-place per-model inference engine upgrades.
  refusalEngineUpgradeUnsupported:
    "This computer's local models engine doesn't support in-place upgrades yet. Update the local models engine first.",
  refusalModelBusy:
    "This model is answering a request right now. Wait for the reply to finish or stop active tasks before upgrading.",
  refusalAgentHasActiveRuns:
    "Active Agent runs are using this model right now.",
  engineUpgradeHeading: "Engine update",
  engineUpgradeVersionTransition: "{installed} → {target}",
  engineUpgradeActionTo: "Upgrade to {version}",
  engineUpgradeActionGeneric: "Upgrade engine",
  engineUpgradeActionRestart: "Restart to update",
  engineUpgradeDownloadSize: "{size} download",
  engineUpgradeWeightsPreserved:
    "Model weights are preserved (no re-download).",
  engineUpgradeStagingTitle: "Downloading engine…",
  engineUpgradeStagingProgress: "{downloaded} / {total}",
  engineUpgradeStagingProgressSpeed: "{downloaded} / {total} · {speed}/s",
  engineUpgradeWaitingTitle: "Waiting for current reply to finish…",
  engineUpgradeRestartingTitle: "Restarting engine…",
  engineUpgradeRolledBackTitle:
    "Couldn't start {target}; reverted to {installed}.",
  engineUpgradeRolledBackTitleGeneric:
    "Couldn't start the new engine; reverted to the previous working engine.",
  engineUpgradeFailedTitle: "Engine upgrade couldn't finish.",
  engineUpgradeBlockedDriver:
    "Engine {version} requires a newer NVIDIA graphics driver on this computer.",
  engineUpgradeBlockedDriverGeneric:
    "The newer engine requires an updated NVIDIA graphics driver on this computer.",
  engineUpgradeBlockedPlatform:
    "This engine update isn't supported on this computer's platform.",
  engineUpgradeBlockedGlibc:
    "This computer's system C library (glibc) is too old for the new engine.",
  engineUpgradeBlockedHostLibrary:
    "This computer is missing a required system runtime library for the new engine.",
  engineUpgradeBlockedDisk:
    "Free up disk space on this computer before upgrading this engine.",
  engineUpgradeBlockedRetired:
    "This model is retired and can no longer receive engine upgrades.",
  engineUpgradeBlockedWeightsChanged:
    "This update requires updated model weights; remove and re-download the model to switch.",
  engineUpgradeBlockedGeneric:
    "This engine update can't be installed on this computer right now.",
  upgradeEngineDialogTitle: "Upgrade engine for {name}?",
  upgradeEngineDialogBusyTitle: "{name} is currently answering a reply",
  upgradeEngineDialogRestartNote:
    "The model will restart briefly to switch to the updated engine. Model weights are preserved (no re-download).",
  upgradeEngineDialogAffected: {
    one: "Used by {names}. It will briefly reconnect during restart.",
    other: "Used by {names}. They will briefly reconnect during restart.",
  },
  upgradeEngineDialogBusyAgents: {
    one: "{names} is currently replying with this model. Choose whether to upgrade after the reply finishes or stop active tasks now.",
    other:
      "{names} are currently replying with this model. Choose whether to upgrade after their replies finish or stop active tasks now.",
  },
  upgradeEngineDialogBusyGeneric:
    "This model is currently answering an active request. Choose whether to upgrade after the reply finishes or stop active tasks now.",
  upgradeEngineDialogNoDownload: "Engine already staged — no download needed.",
  upgradeEngineConfirmAfterReply: "Upgrade after current reply",
  upgradeEngineConfirmForceNow: "Stop active tasks & upgrade now",

  // Static per-model performance section inside Settings -> Models expanded details.
  performanceHeading: "Performance",
  performanceRequestCount: {
    one: "Last {count} request",
    other: "Last {count} requests",
  },
  performanceEmpty: "No recent local requests yet",
  performanceGenerationSpeed: "Generation speed",
  performanceTimeToFirstToken: "Time to first token",
  performancePrefill: "Prefill",
  performanceVram: "VRAM",
  performanceAxisOlder: "Older",
  performanceAxisLatest: "Latest",
  performanceVramGpuCap: "{used} / {limit} GB GPU · {percent}%",
  performanceVramDedicatedCap: "{used} / {limit} GB VRAM · {percent}%",
  performanceVramRamCap: "{used} / {limit} GB RAM · {percent}%",
  performanceVramMetalNoteWithRam:
    "macOS GPU memory cap out of {ram} GB unified memory",
  performanceVramMetalNote: "macOS GPU memory cap",
  performanceVramDedicatedNote: "Dedicated GPU VRAM ({limit} GB)",

  // What freeing memory other apps hold would unlock.

  // Hardware & memory/VRAM budget bar, storage breakdown, and System Monitor bridge.
  hardwareBudgetRegion: "Hardware and memory budget",
  hardwareBudgetTitleUnified: "Unified memory budget",
  hardwareBudgetTitleDiscrete: "GPU and memory budget",
  hardwareBudgetTitleSystem: "System memory budget",
  systemMonitorLink: "System Monitor",
  hardwareBudgetSafeCeiling: "Safe ceiling · {size}",
  hardwareBudgetSafeRedline: "Safe redline · {size}",
  hardwareBudgetUsableLimit: "Usable · {size}",
  hardwareBudgetFreeHeadroom: "Free headroom",
  hardwareBudgetLoadedLlms: "Loaded LLMs",
  hardwareBudgetPinnedRetrieval: "Pinned retrieval",
  hardwareBudgetPinnedRetrievalMeasured: "Pinned retrieval (measured)",
  hardwareBudgetPinnedRetrievalEstimated: "Pinned retrieval (est.)",
  hardwareBudgetRetrievalTelemetryUnavailable:
    "Retrieval telemetry unavailable · ~{size} reserve",
  hardwareBudgetActiveMultimodal: "Active multimodal",
  hardwareBudgetExternalApps: "External apps",
  hardwareBudgetExternalHoldersHeading:
    "External apps holding memory ({size} reclaimable)",
  hardwareBudgetExternalHoldersHint:
    "Close these apps if a model needs more room to load.",
  hardwareBudgetExternalHoldersToggle: {
    one: "{count} app",
    other: "{count} apps",
  },
  hardwareBudgetExternalCloseable: "Closeable",
  hardwareBudgetExternalPid: "PID {pid}",
  hardwareBudgetRamSummary: "{size} RAM",
  hardwareBudgetVramSummary: "{size} VRAM",
  hardwareBudgetDiskFree: "{size} disk free",
  hardwareBudgetHostRamOffload: "System RAM offload pool",
  hardwareBudgetPressureHint:
    "Memory pressure detected — closing external apps frees up to {size}.",

  storageBreakdownAria: "Local AI disk storage breakdown",
  storageSegmentLlmWeights: "LLM weights",
  storageSegmentMmproj: "Vision mmproj",
  storageSegmentOther: "Shared / other",
  storageSegmentMultimodal: "Multimodal",
  storageSegmentFreeDisk: "Free disk",
  modelStorageHeading: "Storage files",
  modelStorageRoleWeights: "Weights",
  modelStorageRoleMmproj: "Vision mmproj",
  modelStorageRoleOther: "Other",
  modelStorageShared: "Shared",
  modelStorageMissing: "Missing",
  modelStorageCopyPath: "Copy file path",
  modelStorageCopiedPath: "Copied path",

  // Tier-A model anatomy, performance, posture diff, download telemetry, and provenance.
  archMoe: "MoE",
  archDense: "Dense",
  archMoeSummary: "MoE {active} / {total}",
  archActiveRatio: "{active} active per token",
  quantSpecHeading: "Quantization",
  quantBpw: "{bpw} bpw",
  quantMethodGsqRco: "GSQ-RCO",
  quantMethodUnslothDynamic: "Unsloth Dynamic",
  quantMethodQat: "QAT",
  quantMethodMlx: "MLX",
  quantMethodStandard: "Standard",
  quantFidelityNearLossless: "Near-lossless",
  quantFidelityHighFidelityCompact: "High-fidelity",
  quantFidelityBalanced: "Balanced",
  quantFidelityCompact: "Compact",
  quantFidelityUltraCompact: "Ultra-compact",
  capabilitiesHeading: "Capabilities",
  capabilityVision: "Vision",
  capabilityTools: "Tools",
  capabilityReasoning: "Reasoning",
  capabilityCoding: "Coding",
  capabilityMultilingual: "Multilingual",
  speedPrefill: "Prefill",
  speedDecode: "Decode",
  speedEstimatedDecode: "Est. decode",
  speedTokensPerSec: "{value} tok/s",
  speedEstimatedShort: "~{value} tok/s est.",
  qualityScoreLabel: "Quality",
  qualityScoreValue: "{score} / 100",
  qualityScoreShort: "Q {score}",
  recommendationReasonsHeading: "Why this fits",
  recReasonPolystrataEngine: "PolyStrata acceleration",
  recReasonHighFidelityCompactQuant: "High-fidelity compact quant",
  recReasonNearLosslessQuant: "Near-lossless quant",
  recReasonHybridGpuRamOffload: "Hybrid GPU + RAM offload",
  recReasonFitsLowVram: "Fits low-VRAM GPUs",
  recReasonSmallerFootprint: "Smaller memory footprint",
  recReasonLongContext: "Long context window",
  recReasonBestQualityForHardware: "Best quality for hardware",
  recReasonPrefixCache: "Prefix KV cache",
  engineAndOffloadHeading: "Runtime & placement",
  offloadGpuResident: "GPU resident",
  offloadHybridGpuRam: "Hybrid GPU + RAM",
  offloadUnified: "Unified memory",
  offloadCpu: "CPU only",
  offloadVramLabel: "GPU VRAM",
  offloadHostRamLabel: "Host RAM",
  concurrencySlots: {
    one: "{count} concurrent slot",
    other: "{count} concurrent slots",
  },
  concurrencyProbing: "Probing max concurrency…",
  postureHeading: "Execution posture",
  postureEffectiveLabel: "Effective",
  postureRequestedLabel: "Requested",
  postureKvQuant: "KV {quant}",
  postureDegradedBadge: "Low-memory mode",
  postureOomRetriesBadge: "Step-down ×{count} (OOM)",
  postureForcedBadge: "Forced overcommit",
  degradationReducedSlots: "Reduced concurrent slots",
  degradationReducedContext: "Reduced context window",
  degradationAboveSoftBudget: "Above soft memory budget",
  degradationOomRetry: "Recovered via OOM step-down",
  degradationForcedOvercommit: "Loaded with forced overcommit",
  downloadVerifying: "Verifying",
  downloadBytesProgress: "{done} / {total}",
  downloadSpeedMb: "{speed} MB/s",
  downloadSpeedKb: "{speed} KB/s",
  usedByRowChip: {
    one: "Used by {count} Agent",
    other: "Used by {count} Agents",
  },
  usedByHeading: "Bound Agents",
  provenanceSourceLink: "Model card",
  provenancePublisher: "Publisher",
  provenanceLicense: "License",

  // Variant comparison explorer.
  variantCountBadge: {
    one: "{count} variant",
    other: "{count} variants",
  },
  variantsHeading: "Quantization & engine variants ({count})",
  variantsColVariant: "Variant",
  variantsColEngine: "Engine",
  variantsColMemoryDisk: "Memory / Disk",
  variantsColBaseline: "vs Baseline",
  variantsColSpeedQuality: "Speed / Quality",
  variantsColAction: "Action",
  variantsBaselineRamSaved: "-{size} RAM vs {quant}",
  variantsBaselineDiskSaved: "-{size} disk",
  variantsBaselineContextDelta: "+{thousands}K ctx",
  variantsBaselineContextDeltaMinus: "-{thousands}K ctx",
  variantsCurrentBadge: "Default",

  // Antigravity quota reset countdown for active windows.
  antigravityQuotaResetsIn: "Resets in {countdown}",

  // Hardware budget bar live memory/swap sparkline.
  hardwareBudgetSparklineAria: "5-minute memory pressure and swap trend",
  hardwareBudgetSparklineLabel: "Mem {pct}%",
  hardwareBudgetSparklineSwapLabel: "Swap {size}",

  // Community Hub Search drawer (HuggingFace / ModelScope with 24GB fit grading).
  hubSearchOpenButton: "Browse HuggingFace / ModelScope",
  hubSearchTitle: "Community Hub Explorer",
  hubSearchSubtitle:
    "Search HuggingFace and ModelScope models graded against this computer's memory budget.",
  hubSearchPlaceholder:
    "Search models (e.g. Qwen3, Llama 3.3, Gemma, DeepSeek)…",
  hubSearchSubmit: "Search",
  hubSearchSourceLabel: "Model hub source",
  hubSearchSourceAll: "All Hubs",
  hubSearchSourceHuggingFace: "HuggingFace",
  hubSearchSourceModelScope: "ModelScope",
  hubSearchFormatLabel: "Model format",
  hubSearchFormatAuto: "Auto",
  hubSearchFormatMlx: "MLX",
  hubSearchFormatGguf: "GGUF",
  hubSearchBudgetTitle: "Host Memory Budget",
  hubSearchBudgetTotal: "Total {size}",
  hubSearchBudgetSafeCeiling: "Safe Ceiling {size}",
  hubSearchBudgetAvailableLlm: "Available for LLM {size}",
  hubSearchBudgetReserve: "System Reserve {size}",
  hubSearchBudget24GbBadge: "24 GB Guard",
  hubSearchFitComfortable: "Fits comfortably",
  hubSearchFitTight: "Tight fit",
  hubSearchFitExceeds: "Exceeds budget",
  hubSearchFitUnknown: "Size unknown",
  hubSearchGatedBadge: "Gated",
  hubSearchIncompatibleBadge: "Incompatible",
  hubSearchEstimatedMemory: "Est. {size}",
  hubSearchDownloads: "{count} downloads",
  hubSearchLikes: "{count} likes",
  hubSearchOpenCard: "Open",
  hubSearchEmpty: "No repositories matched your search.",
  hubSearchPromptHint:
    "Search HuggingFace or ModelScope above to inspect quantization sizes and memory fit.",
  hubSearchLoading: "Searching community hubs…",
  hubSearchOffline:
    "This computer is offline. Connect it to grade hub repositories against local memory.",
  hubSearchUnsupported:
    "Update Local Computer to browse HuggingFace and ModelScope with live memory fit grading.",
  hubSearchWarningBanner: "{hub} returned a partial warning: {detail}",
  hubSearchErrorAirgap:
    "Air-Gap mode is active. Turn off Air-Gap mode in Privacy & Safety to browse HuggingFace and ModelScope.",
  hubSearchErrorNetworkBlocked:
    "Outbound hub connection was blocked by network security policy. If you use a TUN proxy (FlClash / Clash / Mihomo / Surge), update Local Computer or verify your proxy DNS settings.",
  hubSearchErrorRateLimited:
    "Too many hub searches at once. Wait a few seconds and try again.",
  hubSearchErrorTimeout:
    "Community hub search timed out. Check your internet connection or proxy settings and try again.",
  hubSearchErrorInvalid:
    "Search query or filter is invalid. Shorten the query and try again.",
  hubSearchErrorUpstream:
    "Could not reach HuggingFace or ModelScope. Check your internet connection, proxy/TUN settings, or Air-Gap mode and try again.",
});
