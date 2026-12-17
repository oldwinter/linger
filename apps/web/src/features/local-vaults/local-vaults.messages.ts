import { defineMessages } from "@/i18n/messages";

export const localVaultsMessages = defineMessages("localVaults", {
  pageTitle: "Knowledge Vaults & Deep Links",
  pageSubtitle:
    "Mount Obsidian Vaults or Markdown folders zero-copy with local FTS5 search, strict read-only defaults, and linger:// workflow links.",
  mountVaultButton: "Mount Obsidian Vault / Folder",
  mountingVault: "Mounting...",
  mountDesktopHint:
    "Open LingerX Desktop to pick a local folder, or run linger vault mount ~/Obsidian/Vault in your terminal.",
  emptyTitle: "No local vaults mounted yet",
  emptyDescription:
    "Point LingerX directly at your Obsidian Vault or Markdown directory. Index files stay strictly in LingerX private cache with zero files written to your vault.",
  loadFailedTitle: "Could not load local vaults",
  loadFailedDescription:
    "The request to read mounted vaults failed. Check your connection and try again.",
  offlineTitle: "Local Computer is offline",
  offlineDescription:
    "Connect or wake your Local Computer to view and search mounted knowledge vaults.",
  unsupportedTitle: "Local vaults are not supported on this Computer",
  unsupportedDescription:
    "Update LingerX on your Local Computer to mount and search Obsidian Vaults or Markdown folders.",
  obsidianBadge: "Obsidian Vault",
  markdownBadge: "Markdown Folder",
  readOnlyBadge: "Read-only",
  appendInboxBadge: "Controlled inbox: {subpath}",
  statusReady: "Indexed",
  statusIndexing: "Indexing",
  statusMissing: "Folder missing",
  statusError: "Index error",
  noteCountLabel: { one: "{count} note", other: "{count} notes" },
  wikilinkCountLabel: { one: "{count} wikilink", other: "{count} wikilinks" },
  tagCountLabel: { one: "{count} tag", other: "{count} tags" },
  lastIndexed: "Last indexed {time}",
  reindexButton: "Reindex",
  reindexingButton: "Reindexing...",
  copyLinkButton: "Copy linger:// link",
  copiedLinkButton: "Copied",
  unmountButton: "Unmount vault",
  unmountConfirmTitle: "Unmount “{name}”?",
  unmountConfirmDescription:
    "This only detaches the vault and clears LingerX's local search index cache. Your original Markdown files on disk will not be deleted.",
  unmountConfirmAction: "Unmount vault",
  unmountFailed: "Could not unmount vault.",
  vaultInvalidPath: "Check the vault folder or file path and try again.",
  vaultInvalidSubpath:
    "Use a relative folder inside the vault. Avoid empty path segments, “.” and “..”.",
  vaultSymlinkEscape:
    "Choose a path inside the vault that does not pass through a symbolic link.",
  vaultSensitivePath:
    "Choose a path that avoids hidden, ignored or sensitive files and folders.",
  vaultNotFound: "Vault not found. Check that the folder is still mounted.",
  vaultActionFailed: "Couldn’t complete the vault operation. Try again.",
  localComputerUnavailable: "Local Computer is unavailable.",
  connectComputerFirst: "Connect a Local Computer before attaching a vault.",
  cliInstallFailed: "Could not install linger CLI.",
  accessPolicyTitle: "Access policy",
  accessReadOnlyOption: "Read-only (recommended)",
  accessAppendInboxOption: "Controlled inbox write",
  inboxSubpathLabel: "Allowed relative inbox subfolder",
  inboxSubpathPlaceholder: "Inbox/LingerX",
  saveAccessButton: "Apply access policy",
  searchSectionTitle: "Instant Vault Search",
  searchPlaceholder:
    "Search notes in English or CJK (e.g. architecture, #tag)...",
  searchButton: "Search",
  searchingButton: "Searching...",
  searchEmpty: "No matching notes found.",
  searchLatency: {
    one: "{count} hit in {ms} ms",
    other: "{count} hits in {ms} ms",
  },
  allVaultsFilter: "All mounted vaults",
  openInObsidian: "Open in Obsidian",
  revealInFinder: "Reveal in Finder",
  revealInFolder: "Reveal in Folder",
  copyCitationPath: "Copy path",
  citationsHeading: "Cited from Local Vault",
  helperAttachButton: "Attach to Helper",
  helperAttachedBadge: "Attached",
  helperDetachButton: "Detach",
  helperSectionTitle: "Local Knowledge Vaults",
  helperSectionDescription:
    "Give this Helper read-only search access to mounted Obsidian Vaults without copying your notes to the server.",
  helperCopyAskLink: "Copy linger:// ask link",
  manageAllVaultsLink: "Manage vaults & CLI",
  cliSectionTitle: "Local CLI & linger:// Protocol",
  cliSectionDescription:
    "Launch LingerX, query your Obsidian vaults offline, or ask Helpers straight from your terminal or external notes.",
  cliInstalledBadge: "CLI installed",
  cliNotInstalledBadge: "CLI not installed",
  cliInstallButton: "Install linger CLI to PATH",
  cliInstallingButton: "Installing...",
  cliPathHint: "Add to your shell profile if linger is not yet in PATH:",
  cliExamplesTitle: "Quick commands",
  deepLinkPrefillTitle: "Prefilled from external linger:// link",
  deepLinkPrefillBadge: "Prefill only",
  deepLinkPrefillNotice:
    "Not sent automatically. Review the prompt and context below, then click Send manually.",
  deepLinkDraftPreserved:
    "Your current draft was preserved. Choose Replace or Append to insert the external prompt.",
  deepLinkSelectRoomNotice:
    "Target Helper was not specified. Review the prompt below and click Apply to draft when ready.",
  deepLinkAutoSendBlocked:
    "External auto-send parameter was ignored for your safety.",
  deepLinkFileVerified: "Verified vault note: {vault} / {path}",
  deepLinkFileBlocked:
    "Blocked unverified file reference ({path}) — only files inside a mounted vault are allowed.",
  deepLinkApplyToDraft: "Apply to draft",
  deepLinkReplaceDraft: "Replace draft",
  deepLinkAppendDraft: "Append to draft",
  deepLinkDismiss: "Dismiss preview",
  deepLinkAgentNotFound:
    "Couldn’t find the Agent in this link. Check the name or handle and try again.",
  deepLinkAgentUnavailable: "Couldn’t open this Agent’s chat. Try again.",
  airgapAlreadyOff: "Air-Gap mode is already off",
  airgapUnchanged: "The external link made no changes.",
  airgapToggleTitle: "External link requested a change to Air-Gap mode",
  airgapConfirmTitle: "External link requested disabling Air-Gap mode",
  airgapConfirmBody:
    "External links cannot change Air-Gap mode. You can change it manually in Settings › System › Network activity.",
  airgapConfirmReview: "Review Air-Gap settings",
  airgapConfirmCancel: "Keep Air-Gap locked",
});
