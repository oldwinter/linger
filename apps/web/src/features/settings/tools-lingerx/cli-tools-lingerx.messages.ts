import { defineMessages } from "@/i18n/messages";

export const cliToolsMessages = defineMessages("cliToolsLingerx", {
  // Header & top controls
  pageTitle: "Shared CLI Tools",
  pageDescription:
    "Install once on this computer\u2014every assistant can use them without per-assistant setup.",
  refreshAction: "Refresh",
  refreshingAction: "Refreshing\u2026",
  loadingTools: "Checking shared command-line tools\u2026",

  // Summary strip & filters
  readySummary: "Ready {ready} / {total}",
  enhancedByAllCli: "Enhanced by all-cli",
  prerequisiteReady: "{name} {version}",
  prerequisiteInstalled: "{name} ready",
  prerequisiteMissing: "{name} missing",
  prerequisiteGuideShow: "Setup guide",
  prerequisiteGuideCollapse: "Collapse guide",
  prerequisiteGuideTitle: "Install package manager prerequisites",
  prerequisiteBrewHint:
    "Run the official Homebrew install command in your terminal, then refresh:",
  prerequisiteNpmHint:
    "Install Node.js (includes npm) from the official website, then refresh:",
  prerequisiteNpmLinkLabel: "Open nodejs.org",
  searchPlaceholder: "Search tools\u2026",
  searchAriaLabel: "Search shared CLI tools",
  filterAriaLabel: "Filter shared CLI tools",
  filterAll: "All",
  filterFeatured: "Featured",
  filterInstalled: "Installed",
  filterAttention: "Needs attention",
  everydayModeHint:
    "Showing featured tools in Everyday mode. Switch to Engineering mode for containers, installer options, and deep context.",

  // Banners & degradation states
  airgapBannerTitle: "Flight Mode is on",
  airgapBannerDescription:
    "Only local tool checks are shown. Installs, upgrades, uninstalls, and live sign-in checks are paused until Flight Mode is turned off.",
  offlineTitle: "This computer is offline",
  offlineDescription:
    "Bring this computer online to inspect or install shared command-line tools.",
  noComputersTitle: "No local computer connected",
  noComputersDescription:
    "Connect a local computer first to inspect and install shared command-line tools.",
  goToComputersAction: "Open Computer Settings",
  unsupportedTitle: "Upgrade LingerX Computer to use Shared CLI Tools",
  unsupportedDescription:
    "Please upgrade LingerX Computer on this computer\u2014this feature activates automatically once supported.",
  loadErrorTitle: "Could not inspect shared CLI tools",
  loadErrorDescription:
    "Try refreshing in a moment. Make sure this computer stays connected.",
  retryAction: "Retry",

  // Category headings
  categoryCode: "Collaboration & Code",
  categoryKnowledge: "Knowledge & Productivity",
  categoryCloud: "Cloud & Deploy",
  categoryInfra: "Containers & DevOps",
  companionSectionTitle: "Context Accelerator",
  companionSectionDescription:
    "Optional local companion that enriches multi-account and multi-cluster context summaries across supported tools.",

  // Curated tool purposes (plain human language, zero developer jargon)
  toolDescGh: "Manage GitHub issues, pull requests, checks, and repositories.",
  toolDescLinear: "Track Linear issues, cycles, and team work status.",
  toolDescGlab: "Manage GitLab merge requests, issues, and pipelines.",
  toolDescObsidian: "Search and work with notes in local Obsidian vaults.",
  toolDescOpencli: "Turn everyday websites and web apps into CLI commands.",
  toolDescRg: "Ultra-fast full-text search across code and documents.",
  toolDescFd: "Fast local file search across folders.",
  toolDescYq: "Read and edit YAML, JSON, and TOML files cleanly.",
  toolDescUv: "Fast Python environment and script runner.",
  toolDescJust: "Run saved workspace command recipes reliably.",
  toolDescRclone: "Sync files with cloud drives and object storage.",
  toolDescVercel: "Preview, deploy, and inspect Vercel sites.",
  toolDescWrangler: "Build and deploy Cloudflare Workers, Pages, and KV.",
  toolDescRailway: "Deploy Railway services and view live logs.",
  toolDescNetlify: "Deploy static sites and edge functions to Netlify.",
  toolDescAws: "Manage AWS accounts, S3 buckets, and cloud resources.",
  toolDescDocker: "Build and manage local container environments.",
  toolDescKubectl: "Inspect and manage Kubernetes clusters.",
  toolDescAllCli:
    "Unlocks richer multi-account and multi-cluster status summaries.",

  // Status badges & reachability explanations
  statusReady: "Ready",
  statusKeychainOnly: "Keychain only",
  statusHostOnly: "Host & terminal only",
  statusSignInNeeded: "Sign in needed",
  statusAirgapLocal: "Offline check",
  statusNotInstalled: "Not installed",
  statusUnknown: "Status unknown",
  statusRunning: "Running\u2026",
  contextEnrichedTag: "all-cli",
  keychainExplainSummary:
    "Signed in on this computer, but credentials are stored in the system keychain where assistant sandboxes cannot read them by default.",
  keychainExplainActionHint:
    "Assistants run in an isolated sandbox that cannot read your system keychain. Run this file-based sign-in command so credentials are saved where every assistant can use them:",
  keychainExplainToggleShow: "Why?",
  keychainExplainToggleCollapse: "Less",
  hostOnlyExplain:
    "Credentials stay protected on this computer, so this tool is available in your local terminal rather than inside assistant sandboxes.",
  airgapSkippedExplain:
    "Detected locally; online sign-in verification is paused in Flight Mode.",
  signInCommandHint: "Run in your terminal to sign in:",
  obsidianRegisterHint:
    "Requires Obsidian 1.12+ with command-line access enabled in Obsidian settings.",
  noMatchingTools: "No tools match the current filter.",
  resetFilterAction: "Show all tools",

  // Row actions & installer selector
  installAction: "Install",
  upgradeAction: "Upgrade",
  uninstallAction: "Uninstall",
  recheckAction: "Re-check",
  moreActionsAria: "More actions for {name}",
  viewLogAction: "View log",
  cancelJobAction: "Cancel",
  signInTerminalAction: "Sign in in LingerX Terminal",
  launchingTerminalAction: "Opening terminal\u2026",
  installerLabel: "Installer",
  installerAuto: "Auto",
  installerBrew: "Homebrew",
  installerNpm: "npm",
  blockedAirgapReason:
    "Disabled while Flight Mode is on (install, upgrade, and uninstall are paused).",
  blockedMissingInstallerReason:
    "Install Homebrew or npm on this computer first.",
  blockedUnsupportedOsReason:
    "One-click install is not available on this operating system.",

  // Log drawer
  logDrawerInstallTitle: "Installing {name}",
  logDrawerUpgradeTitle: "Upgrading {name}",
  logDrawerUninstallTitle: "Uninstalling {name}",
  logDrawerCommandLabel: "Command preview",
  logDrawerOutputLabel: "Live output",
  logDrawerWaitingOutput: "Waiting for output\u2026",
  logDrawerTruncatedNotice:
    "Earlier output lines were trimmed to keep the log compact.",
  logDrawerElapsed: "Elapsed {elapsed}",
  logDrawerStatusRunning: "Running",
  logDrawerStatusSucceeded: "Completed",
  logDrawerStatusFailed: "Failed",
  logDrawerStatusCancelled: "Cancelled",
  logDrawerCopyLog: "Copy log",
  logDrawerCopiedLog: "Copied",
  logDrawerCancelTask: "Cancel task",
  logDrawerCancellingTask: "Cancelling\u2026",
  logDrawerClose: "Close",
  logDrawerFailedFallback:
    "The command did not finish cleanly. Check the output above for details.",
  logDrawerErrorTimeout:
    "The task timed out before finishing. Check the output above and try again.",
  logDrawerErrorFailed:
    "The task failed to complete. Check the output above for details.",

  // Uninstall confirm dialog
  uninstallConfirmTitle: "Uninstall {name}?",
  uninstallConfirmDescription:
    "This removes {name} from this computer so assistants and your local terminal will no longer find it until reinstalled.",
  uninstallConfirmAction: "Uninstall",
  uninstallCancelling: "Cancel",

  // Bottom coding-assistant redirect card
  harnessesRedirectTitle: "Looking for AI coding assistants?",
  harnessesRedirectDescription:
    "Manage Claude Code, Codex, Gemini, Cursor, OpenCode, and other assistant runtimes in Computer Settings.",
  harnessesRedirectAction: "Computer Settings",

  // Inline action errors
  errorInvalidRequest:
    "That tool action could not be validated. Refresh the list and try again.",
  errorAirgapBlocked:
    "Flight Mode is enabled on this computer. Turn off Flight Mode to install, upgrade, or uninstall tools.",
  errorForbidden:
    "You do not have permission to change shared CLI tools on this computer.",
  errorJobNotFound:
    "This task is no longer available. Refresh to inspect the latest tool status.",
  errorJobConflict:
    "Another tool installation or update is already running on this computer. Wait for it to finish and try again.",
  errorPackageManagerMissing:
    "No supported package manager was found on this computer. Install Homebrew or npm first using the setup guide above.",
  errorUnsupportedPlatform:
    "One-click management for this tool is not available on this computer's operating system.",
  errorComputerRequestFailed:
    "This computer could not complete the request. Try again in a moment.",
  errorRequestTimeout:
    "This computer took too long to respond. Try refreshing in a moment.",
  errorUnsupported:
    "Please upgrade LingerX Computer on this computer\u2014this feature activates automatically once supported.",
  errorOffline:
    "This computer went offline. Bring it back online and try again.",
  errorStartFailed: "Could not start the requested action. Please try again.",
  errorCancelFailed: "Could not cancel the running task. Please try again.",
  errorTerminalLaunchFailed:
    "Could not open LingerX Terminal right now. Copy the sign-in command to run it manually.",
});
