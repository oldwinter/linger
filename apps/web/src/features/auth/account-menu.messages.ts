import { defineMessages } from "@/i18n/messages";

export const accountMenuMessages = defineMessages("accountMenu", {
  label: "Account menu",
  localWorkspace: "Local workspace",
  settings: "Settings",
  evolutionAtlas: "Evolution Atlas",
  saveDiagnostics: "Save diagnostics",
  saveDiagnosticsFailed: "Diagnostics could not be saved. Try again.",
  updates: "Updates",
  logOut: "Log out",
  loggingOut: "Logging out...",
  checking: "Checking for updates…",
  downloading: "Downloading LingerX {version}…",
  ready: "LingerX {version} is ready to install",
  waiting: "Updating to {version} when tasks finish",
  installing: "Updating to {version}…",
  serviceDownloading: "Downloading service update…",
  serviceReady: "Service update available",
  serviceWaiting: "Will update services when tasks finish",
  serviceInstalling: "Updating services…",
  available: "LingerX {version} is available",
  failed: "Update failed: {error}",
});
