// Inspired by yetone/alma (MIT License, Copyright (c) 2025-2026 yetone, ref b2511c5411ecae7a0f8262b4f86868805a6c8c7c).

import { defineMessages } from "@/i18n/messages";

export const browserEnvMessages = defineMessages("browserEnv", {
  sectionLabel: "Browser environments",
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
    "Paste exported Cookie-Editor JSON, Netscape cookies.txt, or name=value; pairs for this single domain…",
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
  errorGeneric: "Could not update browser environments. Please try again.",
  errorNameRequired: "Enter a name for this browser environment.",
  errorLimitReached: "You can create up to 16 custom browser environments.",
  colorBlue: "Blue",
  colorGreen: "Green",
  colorOrange: "Orange",
  colorRed: "Red",
  colorPurple: "Purple",
  colorPink: "Pink",
  colorTeal: "Teal",
  colorYellow: "Yellow",
});
