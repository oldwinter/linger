import { defineMessages } from "@/i18n/messages";

/** Pages a route falls back to: the unknown address and the loading error. */
export const routePagesMessages = defineMessages("routePages", {
  notFoundTitle: "Page not found",
  notFoundSubtitle: "This link may be outdated, moved, or no longer available.",
  openMessages: "Open Messages",
  goBack: "Go back",

  loadingError: "TeamHub loading error",
  rooms: "Rooms",
  backToRooms: "Back to my Rooms",
  roomRestrictedTitle: "This Room is not available to you",
  pageRestrictedTitle: "This page is not available to you",
  restrictedBody: "You may not have access, or it was deleted.",
  loadFailedBody: "Check your connection and try again.",
  teamHubUnavailableTitle: "Can't reach LingerX",
  viewLoadFailedTitle: "Couldn't load this page",
});
