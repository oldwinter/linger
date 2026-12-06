import { defineMessages } from "@/i18n/messages";

/** Wiki > Daily / Weekly report stream, heatmap, and reading dialog. */
export const wikiTimelineMessages = defineMessages("wikiTimeline", {
  // Page.
  dailyReport: "Daily report",
  weeklyReport: "Weekly report",
  generating: "Wiki is being generated…",
  unavailable: "Timeline is unavailable.",
  graphUnavailable: "Personal Knowledge Graph is unavailable",
  emptyTimeline:
    "No timeline yet. Add a source or have a conversation to build your Wiki.",
  retryGraph: "Retry graph",
  hiddenPreferences:
    "This graph cannot display your hidden-file preferences. Refresh the graph to load the current view.",
  graphFrame: "Personal knowledge graph",
  arrivingOnDay: "{name} just landed on {day}.",
  arrivingOnGraph: "{name} just landed on the graph.",
  arrivingConnectsTo: "It connects to {links}.",
  recallWeekAgo: "A week ago",
  recallYearsAgo: {
    one: "A year ago",
    other: "{count} years ago",
  },

  // Toolbar, heatmap, and stream.
  granularity: "Report view",
  day: "Day",
  week: "Week",
  searchDaily: "Search daily reports",
  searchWeekly: "Search weekly reports",
  clearDailySearch: "Clear daily report search",
  clearWeeklySearch: "Clear weekly report search",
  dailyHeatmap: "Daily report heatmap",
  weeklyHeatmap: "Weekly report heatmap",
  dailyStream: "Daily reports",
  weeklyStream: "Weekly reports",
  previousMonth: "Previous month",
  nextMonth: "Next month",
  previousYear: "Previous year",
  nextYear: "Next year",
  noDailyReports: "No daily reports yet",
  noDailyReportsDetail:
    "Reports appear here automatically as LingerX summarizes your day.",
  noWeeklyReports: "No weekly reports yet",
  noWeeklyReportsDetail:
    "Weekly summaries appear here automatically at the end of each week.",
  noMatchingReports: "No reports match “{query}”.",
  clearSearch: "Clear search",
  loadMoreReports: "Show more",
  copyReport: "Copy report",
  alsoOnThisDay: "Also on this day",
  copyFailedSelectReport:
    "Copy failed. Select the report text and copy it yourself.",
  sendToRoom: "Send to Room",
  loadingRooms: "Loading Rooms…",
  roomsUnavailable: "Rooms are unavailable.",
  noRoomsAvailable: "No Rooms available.",
  sentToRoom: "Sent to {room}.",
  openMessage: "Open message",
  reportCouldNotBeSent: "The report could not be sent to the Room.",
  retryReports: "Retry reports",

  // Report dialog.
  previousReport: "Older report",
  nextReport: "Newer report",
  toggleDailyContents: "Toggle Daily contents",
  toggleWeeklyContents: "Toggle Weekly contents",
  contents: "Contents",
  dailyContents: "Daily contents",
  weeklyContents: "Weekly contents",
  loadingDaily: "Loading Daily…",
  loadingWeekly: "Loading Weekly…",
  retryDaily: "Retry Daily",
  retryWeekly: "Retry Weekly",
  dailyContent: "{day} Daily content",
  weeklyContent: "{day} Weekly content",
  noDailyReport: "No Daily report for this day.",
  noWeeklyReport: "No Weekly report for this week.",

  // Raised while loading reports.
  reportUnavailable: "Report is unavailable.",
  repeatedCursor: "Report pagination returned a repeated cursor.",
});
