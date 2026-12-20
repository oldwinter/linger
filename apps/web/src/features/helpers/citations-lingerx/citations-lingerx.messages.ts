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
  networkActivitySource: "Citation favicon",
  faviconSettingTitle: "Auto-load source website icons",
  faviconSettingDescription:
    "Proxy and cache favicons locally by domain only through the local daemon. Full page paths are never sent, and all fetches follow Flight Mode and Network Activity rules.",
  faviconSettingEnabledHint:
    "Built-in site icons render offline; other domains fetch directly via local cache.",
  faviconSettingDisabledHint:
    "Only built-in site icons and soft letter badges are shown. Zero icon requests are sent.",
  faviconSettingAirgapBadge: "Flight Mode",
  faviconSettingAirgapHint:
    "Flight Mode is active: cached icons load offline and uncached sites fall back to letter badges with zero outbound traffic.",
});
