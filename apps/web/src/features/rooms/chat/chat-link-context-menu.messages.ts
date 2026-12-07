import { defineMessages } from "@/i18n/messages";

/** Right-click context menu for external links inside chat messages. */
export const chatLinkContextMenuMessages = defineMessages("chatLinkMenu", {
  menuLabel: "Link actions",
  openInSystemBrowser: "Open in system browser",
  openInNewTab: "Open in new tab",
  openInBuiltInPreview: "Open in built-in preview",
});
