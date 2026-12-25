import { defineMessages } from "@/i18n/messages";

/**
 * Unconnected external app discovery inside the composer `@` picker.
 * Every control here is read-only filtering or navigation to Connectors,
 * never a destructive mutation.
 */
export const atAppDiscoveryMessages = defineMessages("atAppDiscoveryLingerx", {
  tabApps: "apps",
  sectionHeading: "Unconnected apps",
  connectBadge: "Unconnected \u00b7 Connect",
  optionAriaLabel: "{name}, unconnected app, open Connectors to connect",
  loadingApps: "Loading available apps\u2026",
  noMatchingApps: "No unconnected apps match",
  allAppsConnected: "All available apps are connected",
  appsUnavailable: "Couldn't load available apps",
  offlineNotice: "Cloud apps can't be connected while offline",
  offlineNoticeHint: "People, Agents, and documents stay available here.",
  summaryGitHub: "Repositories, issues, and PRs",
  summaryNotion: "Pages and databases",
  summaryLinear: "Issues and projects",
  summarySlack: "Workspaces and channels",
  summaryDiscord: "Servers and channels",
  summaryGmail: "Email",
  summaryOutlook: "Microsoft email",
  summaryGoogleCalendar: "Calendars and events",
  summaryOutlookCalendar: "Outlook calendars and events",
  summaryGoogleMeet: "Video call records",
  summaryGoogleDrive: "Drive files",
  summaryGranola: "Meeting notes",
  summaryFigma: "Design files",
  summaryCanva: "Designs and presentations",
  summaryCalendly: "Scheduling links",
  summaryHiggsfield: "AI images and video",
  summaryFalAi: "Generative media models",
});
