import { defineMessages } from "@/i18n/messages";

export const accountMenuMessages = defineMessages("accountMenu", {
  label: "Account menu",
  localWorkspace: "Local workspace",
  settings: "Settings",
  evolutionAtlas: "Evolution Atlas",
  wrapped: "LingerX Wrapped",
  saveDiagnostics: "Save diagnostics",
  saveDiagnosticsFailed: "Diagnostics could not be saved. Try again.",
  updates: "Check for Updates",
  logOut: "Log out",
  loggingOut: "Logging out...",
  checking: "Checking for updates…",
  upToDate: "Up to date (v{version})",
  upToDateCheckedAt: "Up to date (v{version}) · {time}",
  downloading: "Downloading update…",
  ready: "Ready to update",
  waiting: "Will update when tasks finish",
  installing: "Updating…",
  available: "New version available",
  checkFailed: "Update check failed: {error}",
  failed: "Update failed: {error}",
});
