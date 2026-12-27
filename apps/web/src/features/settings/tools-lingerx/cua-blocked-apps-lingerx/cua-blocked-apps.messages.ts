import { defineMessages } from "@/i18n/messages";

export const cuaBlockedAppsMessages = defineMessages("cuaBlockedApps", {
  sectionTitle: "Apps blocked from assistant access",
  sectionDescription:
    "Blocked apps are never captured, read, or clicked by your assistant — even if previously allowed.",
  systemProtectedHeading: "Always protected by system",
  systemProtectedBadge: "Always protected",
  systemProtectedHint:
    "Built-in security apps cannot be opened or controlled by the assistant and cannot be removed.",
  userListHeading: "Your blocked apps",
  userListEmpty:
    "No apps added yet. Add password managers or private chats below to keep them off-limits.",
  presetsHeading: "Quick-add common private apps",
  presetAddedBadge: "Blocked",
  chooseRunningAction: "Choose from running apps",
  runningPickerHeading: "Running apps on this computer",
  runningPickerHint:
    "Only app names are shown here; window titles are never read.",
  runningPickerLoading: "Checking open apps\u2026",
  runningPickerEmpty: "No other open apps were found right now.",
  runningPickerError: "Could not read running apps right now. Try again.",
  runningPickerRefresh: "Refresh list",
  runningPickerClose: "Close",
  runningPickerAddAction: "Add",
  manualToggleOpen: "Add manually",
  manualToggleClose: "Collapse manual entry",
  manualInputLabel: "App name or identifier",
  manualInputPlaceholder: "e.g. 1Password or WeChat",
  manualHelperExamples:
    "Enter an app name (like 1Password or Signal) or an app identifier (such as com.1password.1password, 1Password.exe, or an app class).",
  manualAddAction: "Add to list",
  manualValidationEmpty: "Enter an app name or identifier first.",
  manualValidationTooLong:
    "Keep the app name or identifier under 200 characters.",
  manualValidationInvalid:
    "Name one specific app without wildcards (*, ?) or file paths.",
  manualDuplicateNotice: "This app is already on your blocked list.",
  manualMaxLimitNotice: "You can add up to 200 blocked apps on one computer.",
  importPrivacyShieldAction: "Import from Privacy Shield ({count})",
  importPrivacyShieldDone: {
    one: "Imported {count} app from Privacy Shield.",
    other: "Imported {count} apps from Privacy Shield.",
  },
  importPrivacyShieldAllCovered:
    "All apps from Privacy Shield are already on this blocked list.",
  removeAction: "Remove",
  removeAppAria: "Remove {app} from blocked apps",
  testReceiptAction: "Preview block notice",
  testReceiptDismiss: "Close",
  interceptReceiptTitle: "Automatic protection active",
  interceptReceiptMessage:
    'You blocked "{app}" from assistant access; this view/action was automatically intercepted.',
  sourcePreset: "Quick preset",
  sourcePicker: "Running app",
  sourceCustom: "Added manually",
  sourceImportedPrivacyShield: "Privacy Shield",
  loadingStatus: "Loading blocked apps\u2026",
  loadError: "Could not load blocked apps from this computer.",
  saveError:
    "Could not save your blocked apps list. Your previous list is kept.",
  offlineNotice:
    "This computer is offline. Bring it online to view or edit its blocked apps list.",
  unsupportedNotice: "Update LingerX on this computer to manage blocked apps.",
  failClosedTitle: "Desktop access paused for your safety",
  failClosedDescription:
    "The saved blocked-apps file on this computer could not be read, so assistant access is paused until you review and save your list.",
  failClosedRecoverAction: "Save clean list & resume",
});
