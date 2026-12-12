import { defineMessages } from "@/i18n/messages";

/**
 * Copy for Pinned Live Cards (#06-A): permanent lightweight chat-card pin
 * controls, the lazy Library pinned-cards wall, and Desktop floating-window
 * triggers (3-window cap, inline replace picker, opacity, and size presets).
 */
export const pinnedWidgetsMessages = defineMessages("pinnedWidgets", {
  eyebrow: "Library",
  pageTitle: "Pinned live cards",
  pageSubtitle:
    "Interactive HTML cards saved from chats sync across Web, Desktop, and the Mobile in-app wall. Desktop can float up to 3 isolated windows at once; phone system widgets show structured secret-free summaries.",
  backToLibrary: "Back to Library",

  cloudQuota: "{count} / {max} saved",
  desktopQuota: "{count} / {max} floating",
  refreshAction: "Refresh",
  closeAllFloating: "Close all floating",
  loadingWall: "Loading pinned live cards…",
  loadError: "Could not load your pinned live cards.",
  emptyTitle: "No pinned live cards yet",
  emptyDescription:
    "Use the pin button in the top-right corner of any interactive chat card to keep it here for quick reference.",
  emptyHintDesktop:
    "On LingerX Desktop, you can also pop up to 3 cards out as always-on-top floating windows.",
  emptyHintWeb:
    "Open LingerX Desktop anytime to pop saved cards out as always-on-top floating windows.",
  emptyCtaGoToChat: "Go to Chat",
  pinCard: "Pin live card",
  unpinCard: "Unpin live card",
  pinningCard: "Pinning…",
  unpinningCard: "Unpinning…",
  pinnedStatus: "Pinned",
  unpinnedStatus: "Removed",
  openWallLink: "Open wall",
  viewWallMenuItem: "Open pinned cards wall",
  floatOnDesktop: "Float on Desktop",
  closeFloatingWindow: "Close floating window",
  floatingBadge: "Floating",
  floatingOpenedStatus: "Opened floating window",
  floatingClosedStatus: "Floating window closed",
  desktopSyncSaved: "Updated floating window",
  sizeLabel: "Size",
  sizeCompact: "Compact",
  sizeMedium: "Medium",
  sizeWide: "Wide",
  sizeGroupLabel: "Card size preset",
  opacityLabel: "Opacity {percent}%",
  opacityAriaLabel: "Floating window opacity",
  alwaysOnTop: "Always on top",
  renameCard: "Rename card",
  renameInputLabel: "Pinned card title",
  saveRename: "Save",
  cancelAction: "Cancel",
  backToChat: "Back to chat",
  removeCard: "Remove",
  confirmRemove: "Confirm remove",
  removingCard: "Removing…",
  updatedAt: "Updated {time}",
  untitledCard: "Interactive card",
  replacePickerTitle: "3 floating windows already open",
  replacePickerDescription:
    "Choose one active window to replace with “{title}”:",
  replaceWindowAction: "Replace",
  replacePickerEmpty: "No replaceable floating windows found.",
  summaryHeading: "Synced summary",
  errorWidgetLimit:
    "You already have 20 pinned live cards. Remove one on the wall before pinning another.",
  errorDesktopLimit:
    "At most 3 cards can float on Desktop at once. Close or replace one first.",
  errorPayloadTooLarge:
    "This card exceeds the 128 KiB limit and cannot be pinned.",
  errorSensitiveSummary:
    "Blocked because the card summary looks like it contains a secret.",
  errorSourceNotFound:
    "The source Room or message is no longer available to pin.",
  errorNotFound: "This pinned card was already removed.",
  errorUnavailable: "Pinned live cards are temporarily unavailable.",
  errorDesktopFailed:
    "Could not open the Desktop floating window. Try again in a moment.",
  errorDesktopCloudSyncFailed:
    "Floating window opened, but syncing its pinned state to the cloud failed.",
  errorTitleRequired: "Enter a title before saving.",
  errorGeneric: "Could not update pinned live card. Try again.",
});
