import { defineMessages } from "@/i18n/messages";

export const citationsLingerxMessages = defineMessages("citationsLingerx", {
  sourcesCount: {
    one: "1 source",
    other: "{count} sources",
  },
  moreSources: "+{count}",
  toggleExpandAria: "Show referenced sources",
  toggleCollapseAria: "Hide referenced sources",
  panelRegionAria: "Referenced sources",
  kindDocument: "Room document",
  kindWeb: "Web page",
  openDocument: "Open",
  openWebLink: "Open link",
  copyLink: "Copy link",
  copiedLink: "Copied",
  flightModeExternalBlocked:
    "Flight Mode is on. External links stay offline — you can still copy the link.",
  flightModeBadge: "Offline",
  excerptLabel: "Context",
  closePanelAria: "Close sources",
});
