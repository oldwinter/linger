// Inspired by yetone/alma (MIT License, Copyright (c) 2025-2026 yetone, ref b2511c5411ecae7a0f8262b4f86868805a6c8c7c).

import { defineMessages } from "@/i18n/messages";

export const browserEnvMessages = defineMessages("browserEnv", {
  defaultEnvName: "Default",
  newEnvironment: "New environment",
  editEnvironment: "Edit",
  deleteEnvironment: "Delete",
  createModalTitle: "New browser environment",
  createModalDescription:
    "Keep separate website sign-ins and cookies in their own isolated browser space.",
  editModalTitle: "Edit browser environment",
  editModalDescription:
    "Update the name or color tag for this isolated browser environment.",
  nameLabel: "Environment name",
  namePlaceholder: "e.g. Work, Personal, Testing",
  colorLabel: "Color tag",
  saveCreate: "Create environment",
  saveEdit: "Save changes",
  saving: "Saving…",
  cancel: "Cancel",
  deleteDialogTitle: 'Delete "{name}"?',
  deleteDialogBody:
    'Deleting "{name}" permanently clears all saved website sign-ins and site data in this environment and closes any open browser windows using it. This cannot be undone.',
  deleteConfirm: "Delete environment",
  deleting: "Deleting…",
  clearEnvSessions: "Clear environment",
  clearEnvConfirmTitle:
    'Clear all saved website sign-ins in "{name}" and close its open browser windows?',
  clearEnvConfirm: "Clear this environment",
  emptyInEnv: 'No saved website sign-ins in "{name}" yet.',
  envTabListAria: "Browser environments",
  envManageHint:
    "Tabs manage saved sign-ins and cookies for each environment without changing running tasks. Pick an environment in the URL preview toolbar or name it in a task.",
  switcherButtonAria: "Switch browser environment: {name}",
  switcherMenuTitle: "Browser environments",
  switcherHint: "Each environment keeps its own separate sign-ins.",
  pasteCookiesAction: "Paste site cookies",
  pasteCookiesTitle: "Paste single-site cookies",
  pasteCookiesDescription:
    'Manually paste cookies for one website into "{name}". LingerX never reads your system browsers or keychain.',
  pasteCookiesDomainLabel: "Target website domain",
  pasteCookiesDomainPlaceholder: "e.g. github.com",
  pasteCookiesTextLabel: "Cookie text (JSON, cookies.txt, or name=value;)",
  pasteCookiesTextPlaceholder:
    "Paste exported JSON, Netscape cookies.txt, or name=value; pairs for this single domain…",
  pasteCookiesPreviewButton: "Preview cookies",
  pasteCookiesPreviewing: "Checking…",
  pasteCookiesConfirmButton: 'Import {count} cookies into "{name}"',
  pasteCookiesImporting: "Importing…",
  pasteCookiesPreviewReady:
    "Ready to import {count} cookies for {domain} ({format}).",
  pasteCookiesPreviewNamesLabel: "Cookies to import",
  pasteCookiesSuccess: 'Imported {count} cookies for {domain} into "{name}".',
  pasteCookiesPrivacyNote:
    "Only cookies matching this single domain are accepted. Cross-domain or wildcard cookies are blocked automatically.",
  formatJson: "JSON list",
  formatNetscape: "Netscape cookie file",
  formatHeader: "Cookie header",
  formatText: "Cookie text",
  errorGeneric: "Could not update browser environments. Please try again.",
  errorNameRequired: "Enter a name for this browser environment.",
  errorNameExists: "A browser environment with that name already exists.",
  errorNameInvalid:
    "Enter a valid name (40 characters or fewer, without control characters).",
  errorNameReserved:
    "That environment name is reserved. Choose a different name.",
  errorColorInvalid: "Choose one of the available color tags.",
  errorDefaultProtected:
    "The default browser environment cannot be modified or deleted.",
  errorEnvNotFound:
    "This browser environment no longer exists. Refresh and try again.",
  errorEnvStopFailed:
    "Could not close all active browser windows for this environment. Close them and try again.",
  errorPreviewClearFailed:
    "Could not finish clearing preview sign-in data for this environment. Please try again.",
  errorPreviewCookieWriteFailed:
    "Cookies were saved, but the preview window could not update yet. Try importing again.",
  errorServiceUnavailable:
    "The local browser service is temporarily unavailable. Please try again.",
  errorLimitReached: "You can create up to 16 custom browser environments.",
  errorCookieInvalidDomain:
    "Enter a valid single website domain (for example, github.com).",
  errorCookiePayloadTooLarge:
    "Pasted cookie text is too large (maximum 64 KB).",
  errorCookieEmpty: "Paste cookie text before previewing.",
  errorCookieInvalidFormat:
    "Could not read this cookie format. Check the pasted JSON, Netscape file, or name=value; pairs.",
  errorCookieNoneFound: "No valid cookies matched the target website.",
  errorCookieTooMany: "Too many cookies in one paste (maximum 200).",
  errorCookieDomainMismatch:
    "Blocked: pasted cookies include another website ({rejected}). Only cookies for {domain} can be imported.",
  errorCookieDomainMismatchGeneric:
    "Blocked: pasted cookies include entries outside {domain}. Only single-domain cookies can be imported.",
  errorCookieImportGeneric:
    "Could not import cookies. Check the format and try again.",
  colorBlue: "Blue",
  colorGreen: "Green",
  colorOrange: "Orange",
  colorRed: "Red",
  colorPurple: "Purple",
  colorPink: "Pink",
  colorTeal: "Teal",
  colorYellow: "Yellow",
});
