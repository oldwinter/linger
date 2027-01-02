import type { Translate } from "@/i18n/language";
import {
  defineMessages,
  formatMessage,
  type MessageSource,
} from "@/i18n/messages";
import { useTranslation } from "@/i18n/use-translation";

const namespace = "dictationCallCaptureLingerx";

export const dictationCallCaptureMessages = defineMessages(namespace, {
  desktopOnlyNotice:
    "Cross-app global dictation and automatic call detection are available in the LingerX Desktop app.",
  dictationHeading: "Cross-app global dictation",
  dictationDescription:
    "Press a shortcut in any app to speak and insert transcribed text into the active input field.",
  dictationDescriptionCloud:
    "Press a shortcut in any app to speak and insert cloud-transcribed text into the active input field.",
  cloudProviderFallback: "Cloud",
  unknownMeetingApp: "a meeting app",
  dictationEnableLabel: "Enable cross-app global dictation",
  dictationEnableDescription:
    "Off by default. Turning it off immediately clears any saved fallback dictation text.",
  dictationCloudAlertTitle: "Using cloud transcription ({provider})",
  dictationCloudAlertBody:
    "Spoken dictation audio will be uploaded to {provider} instead of staying offline on this device.",
  dictationAccessibilityTitle:
    "Accessibility permission required to type text automatically",
  dictationAccessibilityBody:
    "Allow LingerX in System Settings to insert text into other apps. Until then, you can still copy the last dictation with one click.",
  dictationAccessibilityOpenAction: "Open System Settings",
  dictationAccessibilityOpened:
    "Opened System Settings. Enable LingerX and return here.",
  dictationAccessibilityOpenFailed:
    "Could not open System Settings automatically. Open Privacy & Security > Accessibility manually.",
  dictationCopyOnlyTitle: "Copy-only mode on this desktop",
  dictationCopyOnlyBody:
    "Direct typing into other apps is not supported on this desktop environment. Finished dictation stays ready below for one-click copy.",
  dictationShortcutConflict:
    "This shortcut is already used by another app. Choose a different key combination.",
  dictationShortcutLabel: "Global dictation shortcut",
  dictationShortcutDescription:
    "Combine a modifier key with a regular key. System-reserved shortcuts are blocked.",
  dictationShortcutChange: "Change",
  dictationShortcutCancel: "Cancel",
  dictationShortcutReset: "Reset to default",
  dictationShortcutChangeAria: "Change global dictation shortcut",
  dictationShortcutCancelAria: "Cancel recording global dictation shortcut",
  dictationShortcutResetAria: "Reset global dictation shortcut to default",
  dictationShortcutRecording:
    "Press your new key combination (press Esc to cancel recording only)…",
  dictationShortcutErrorReserved:
    "That shortcut is reserved by the operating system. Choose a different key combination.",
  dictationShortcutErrorInvalid:
    "Use at least one primary modifier (Command, Ctrl, or Alt) plus a key.",
  dictationShortcutErrorSaveFailed: "Could not save the shortcut. Try again.",
  dictationModeLabel: "Trigger mode",
  dictationModeDescription:
    "Choose whether to hold the shortcut while speaking or press once to start and again to finish.",
  dictationModeGroupAria: "Global dictation trigger mode",
  dictationModeHoldToTalk: "Hold to talk",
  dictationModeHandsFree: "Press to toggle",
  dictationLivePreviewLabel: "Live text preview",
  dictationLivePreviewDescription:
    "Show interim recognized words in the floating capsule while speaking.",
  dictationAutoInjectLabel: "Insert into active input field",
  dictationAutoInjectDescription:
    "When off, text is not typed automatically and stays ready below to copy manually.",
  dictationTestLabel: "Try dictation",
  dictationTestDescription:
    "Preview dictation right here without typing into other apps or saving text to disk.",
  dictationTestStart: "Start test",
  dictationTestStop: "Finish test",
  dictationTestCancel: "Cancel",
  dictationTestListening: "Listening — speak now…",
  dictationTestTranscribing: "Finishing transcription…",
  dictationTestEmptyPreview: "Waiting for speech…",
  dictationTestResultLabel: "Test result (visible only on this page)",
  dictationTestFailed:
    "Test dictation could not finish. Check your microphone and speech settings, then try again.",
  dictationFallbackLabel: "Saved fallback dictation",
  dictationFallbackDescription:
    "When the target app loses focus or is a password field, the last dictation stays temporarily ready here to copy.",
  dictationFallbackEmpty: "No fallback dictation is waiting to copy.",
  dictationFallbackReady: {
    one: "{count} character ready to copy.",
    other: "{count} characters ready to copy.",
  },
  dictationCopyLastAction: "Copy last dictation",
  dictationClearLastAction: "Clear saved text",
  dictationCopiedChars: {
    one: "Copied {count} character",
    other: "Copied {count} characters",
  },
  dictationCopyFailed: "Could not copy the last dictation. Try again.",
  dictationSaveFailed: "Could not save global dictation settings. Try again.",
  dictationBlockedMeetingRecording:
    "Global dictation is paused while a meeting recording is active.",
  dictationBlockedSecureField:
    "A password or secure text field is focused. Auto-insert was blocked and your text is ready below to copy.",
  dictationBlockedAccessibility:
    "Accessibility permission is missing, so text could not be inserted automatically. Copy it below instead.",
  dictationBlockedMicrophone:
    "Microphone permission is required. Allow LingerX to use your microphone in System Settings.",
  dictationBlockedFocusLost:
    "The target input lost focus before insertion. Use Copy last dictation below.",
  dictationBlockedNoEditableTarget:
    "No editable text field is currently focused. Copy your dictation below and paste it manually.",
  dictationBlockedClipboardPreserve:
    "Your clipboard holds an image or rich content, so auto-paste skipped overwriting it. Copy your dictation below.",
  dictationBlockedInjectionFailed:
    "Could not insert text into the active app. Your dictation is ready below to copy.",
  dictationBlockedMaxDuration:
    "Dictation stopped automatically at the 5-minute safety limit to prevent an open microphone.",
  dictationBlockedShortcutReserved:
    "That shortcut is reserved by the operating system. Pick another combination.",
  dictationBlockedShortcutConflict:
    "That shortcut conflicts with another app. Pick another combination.",
  dictationBlockedAsrUnavailable:
    "Speech transcription is currently unavailable. Check your local speech model or cloud setup.",
  dictationBlockedAirgapCloud:
    "Offline Air-Gap mode blocked cloud dictation. Switch to a local speech model first.",
  callCaptureHeading: "Automatic call detection",
  callCaptureDescription:
    "When a meeting app uses your microphone, show a 5-second countdown banner on an unrecorded meeting note.",
  callCapturePrivacyNote:
    "Privacy promise: before recording starts, LingerX only checks whether a meeting app is using your microphone and never records or uploads audio.",
  callCaptureUnsupportedDarwin:
    "Automatic meeting call detection is not available on this macOS setup.",
  callCaptureUnsupportedWindows:
    "Automatic meeting call detection is not available on this Windows setup.",
  callCaptureUnsupportedLinux:
    "Automatic meeting call detection is not available in this desktop audio setup.",
  callCaptureUnsupportedGeneric:
    "Automatic meeting call detection is not supported in this environment.",
  callCaptureEnableLabel: "Enable automatic call detection",
  callCaptureEnableDescription:
    "Off by default. A 5-second countdown only appears while viewing an unrecorded meeting note.",
  callCaptureDelayLabel: "Wait before prompting",
  callCaptureDelayDescription:
    "Avoids false prompts from brief mic checks. The call must stay active for this long before prompting.",
  callCaptureDelaySliderAria: "Call detection delay in seconds",
  callCaptureSecondsValue: "{seconds}s",
  callCaptureExcludedLabel: "Excluded apps",
  callCaptureExcludedDescription:
    "Calls in these apps will never trigger a prompt. Toggle common apps below or add your own.",
  callCaptureExcludedPlaceholder: "Enter an app name, such as OBS Studio",
  callCaptureExcludedInputAria: "Add excluded app name",
  callCaptureExcludedAdd: "Add",
  callCaptureExcludedRemoveAria: "Remove excluded app {app}",
  callCaptureExcludedQuickLabel: "Common meeting and chat apps",
  callCaptureExcludedErrorInvalid:
    "App names cannot be empty, too long, or contain control characters.",
  callCaptureExcludedErrorDuplicate:
    "That app is already in the excluded list.",
  callCaptureExcludedErrorLimit: "You can exclude at most 100 apps.",
  callCaptureAutoStopLabel: "Auto-stop recording when call ends",
  callCaptureAutoStopDescription:
    "Automatically stop and save the meeting recording after the meeting app releases the microphone.",
  callCaptureGraceLabel: "Call-end grace period",
  callCaptureGraceDescription:
    "Prevents accidental stops during headset switches or brief mutes.",
  callCaptureGraceSelectAria: "Choose call-end grace period",
  callCaptureDndLabel: "Pause during Do Not Disturb",
  callCaptureDndDescription:
    "Suppresses call prompts while system Focus or Do Not Disturb is active.",
  callCaptureSaveFailed:
    "Could not save automatic call detection settings. Try again.",
  appZoom: "Zoom",
  appTencentMeeting: "Tencent Meeting",
  appFeishu: "Feishu / Lark",
  appTeams: "Microsoft Teams",
  appWechat: "WeChat",
  appSlack: "Slack",
  appDiscord: "Discord",
  appFaceTime: "FaceTime",
  appWebex: "Webex",
  appGoogleMeet: "Google Meet",
  countdownTitle: "Detected active call in {app}",
  countdownSecondsHint: "Starting meeting recording in {seconds}s",
  countdownLocalBadge: "Local offline transcription",
  countdownCloudAlert:
    "Warning: audio will upload to cloud transcription ({provider}) when recording starts",
  countdownProgressAria: "Automatic recording countdown progress",
  countdownStartNow: "Start now",
  countdownSkipCall: "Skip this call",
  countdownActionFailed: "Could not complete that action. Try again.",
  autoStopGraceNotice:
    "{app} call ended — stopping and saving recording in {seconds}s…",
});

export const dictationCallCaptureZh = {
  desktopOnlyNotice:
    "\u5168\u5c40\u79bb\u7ebf\u542c\u5199\u4e0e\u901a\u8bdd\u81ea\u52a8\u68c0\u6d4b\u4ec5\u5728 LingerX \u684c\u9762\u7aef\u53ef\u7528\u3002",
  dictationHeading: "\u8de8\u5e94\u7528\u5168\u5c40\u542c\u5199",
  dictationDescription:
    "\u5728\u4efb\u610f\u5e94\u7528\u91cc\u6309\u4e0b\u5feb\u6377\u952e\u8bf4\u8bdd\uff0c\u79bb\u7ebf\u8f6c\u5199\u540e\u81ea\u52a8\u586b\u5165\u5f53\u524d\u8f93\u5165\u6846\u3002",
  dictationDescriptionCloud:
    "\u5728\u4efb\u610f\u5e94\u7528\u91cc\u6309\u4e0b\u5feb\u6377\u952e\u8bf4\u8bdd\uff0c\u4e91\u7aef\u8f6c\u5199\u540e\u81ea\u52a8\u586b\u5165\u5f53\u524d\u8f93\u5165\u6846\u3002",
  cloudProviderFallback: "\u4e91\u7aef\u670d\u52a1",
  unknownMeetingApp: "\u4f1a\u8bae\u5e94\u7528",
  dictationEnableLabel:
    "\u5f00\u542f\u8de8\u5e94\u7528\u5168\u5c40\u542c\u5199",
  dictationEnableDescription:
    "\u9ed8\u8ba4\u5173\u95ed\uff1b\u5173\u95ed\u540e\u4f1a\u7acb\u5373\u6e05\u7a7a\u6682\u5b58\u7684\u4e0a\u6b21\u542c\u5199\u6587\u672c\u3002",
  dictationCloudAlertTitle:
    "\u5f53\u524d\u4f7f\u7528\u4e91\u7aef\u8f6c\u5199\uff08{provider}\uff09",
  dictationCloudAlertBody:
    "\u5f00\u542f\u542c\u5199\u65f6\uff0c\u8bed\u97f3\u4f1a\u4e0a\u4f20\u5230 {provider} \u8fdb\u884c\u8bc6\u522b\uff0c\u800c\u975e\u4ec5\u5728\u672c\u673a\u79bb\u7ebf\u5904\u7406\u3002",
  dictationAccessibilityTitle:
    "\u9700\u8981\u8f85\u52a9\u529f\u80fd\u6743\u9650\u624d\u80fd\u81ea\u52a8\u586b\u5165\u6587\u5b57",
  dictationAccessibilityBody:
    "\u8bf7\u5148\u5728\u7cfb\u7edf\u8bbe\u7f6e\u4e2d\u4e3a LingerX \u5f00\u542f\u8f85\u52a9\u529f\u80fd\u6743\u9650\u3002\u672a\u5f00\u542f\u524d\uff0c\u542c\u5199\u7ed3\u679c\u4ecd\u53ef\u4e00\u952e\u590d\u5236\u3002",
  dictationAccessibilityOpenAction: "\u524d\u5f80\u7cfb\u7edf\u8bbe\u7f6e",
  dictationAccessibilityOpened:
    "\u5df2\u4e3a\u4f60\u6253\u5f00\u7cfb\u7edf\u8bbe\u7f6e\uff0c\u8bf7\u52fe\u9009 LingerX \u540e\u8fd4\u56de\u3002",
  dictationAccessibilityOpenFailed:
    "\u65e0\u6cd5\u81ea\u52a8\u6253\u5f00\u7cfb\u7edf\u8bbe\u7f6e\uff0c\u8bf7\u624b\u52a8\u524d\u5f80\u201c\u9690\u79c1\u4e0e\u5b89\u5168\u6027 \u203a \u8f85\u52a9\u529f\u80fd\u201d\u3002",
  dictationCopyOnlyTitle:
    "\u5f53\u524d\u7cfb\u7edf\u4ec5\u652f\u6301\u590d\u5236\u540e\u7c98\u8d34",
  dictationCopyOnlyBody:
    "\u5f53\u524d\u684c\u9762\u73af\u5883\u4e0d\u652f\u6301\u8de8\u5e94\u7528\u76f4\u63a5\u8f93\u5165\u6587\u5b57\uff0c\u6bcf\u6b21\u542c\u5199\u5b8c\u6210\u540e\u4f1a\u4fdd\u5b58\u5728\u4e34\u65f6\u526a\u8d34\u533a\uff0c\u70b9\u51fb\u4e0b\u65b9\u5373\u53ef\u4e00\u952e\u590d\u5236\u3002",
  dictationShortcutConflict:
    "\u5f53\u524d\u5feb\u6377\u952e\u5df2\u88ab\u5176\u4ed6\u5e94\u7528\u5360\u7528\uff0c\u8bf7\u66f4\u6362\u4e00\u7ec4\u6309\u952e\u3002",
  dictationShortcutLabel: "\u5168\u5c40\u542c\u5199\u5feb\u6377\u952e",
  dictationShortcutDescription:
    "\u9700\u5305\u542b\u7ec4\u5408\u952e\u4e0e\u4e00\u4e2a\u6309\u952e\uff0c\u7cfb\u7edf\u4fdd\u7559\u6309\u952e\u4f1a\u81ea\u52a8\u62e6\u622a\u3002",
  dictationShortcutChange: "\u66f4\u6539",
  dictationShortcutCancel: "\u53d6\u6d88",
  dictationShortcutReset: "\u6062\u590d\u9ed8\u8ba4",
  dictationShortcutChangeAria:
    "\u66f4\u6539\u5168\u5c40\u542c\u5199\u5feb\u6377\u952e",
  dictationShortcutCancelAria:
    "\u53d6\u6d88\u5f55\u5236\u5168\u5c40\u542c\u5199\u5feb\u6377\u952e",
  dictationShortcutResetAria:
    "\u5c06\u5168\u5c40\u542c\u5199\u5feb\u6377\u952e\u6062\u590d\u4e3a\u9ed8\u8ba4",
  dictationShortcutRecording:
    "\u8bf7\u6309\u4e0b\u65b0\u7684\u5feb\u6377\u952e\u7ec4\u5408\uff08\u6309 Esc \u4ec5\u53d6\u6d88\u5f55\u5236\uff09\u2026",
  dictationShortcutErrorReserved:
    "\u8fd9\u7ec4\u5feb\u6377\u952e\u88ab\u7cfb\u7edf\u4fdd\u7559\uff0c\u65e0\u6cd5\u7528\u4e8e\u5168\u5c40\u542c\u5199\uff0c\u8bf7\u6362\u4e00\u7ec4\u6309\u952e\u3002",
  dictationShortcutErrorInvalid:
    "\u8bf7\u81f3\u5c11\u540c\u65f6\u6309\u4e0b\u4e00\u4e2a\u4e3b\u4fee\u9970\u952e\uff08Command\u3001Ctrl \u6216 Alt\uff09\u548c\u4e00\u4e2a\u666e\u901a\u6309\u952e\u3002",
  dictationShortcutErrorSaveFailed:
    "\u4fdd\u5b58\u5feb\u6377\u952e\u5931\u8d25\uff0c\u8bf7\u7a0d\u540e\u91cd\u8bd5\u3002",
  dictationModeLabel: "\u89e6\u53d1\u65b9\u5f0f",
  dictationModeDescription:
    "\u9009\u62e9\u6309\u4f4f\u671f\u95f4\u6536\u97f3\uff0c\u6216\u6309\u4e00\u4e0b\u5f00\u59cb\u3001\u518d\u6309\u4e00\u4e0b\u7ed3\u675f\u3002",
  dictationModeGroupAria: "\u5168\u5c40\u542c\u5199\u89e6\u53d1\u65b9\u5f0f",
  dictationModeHoldToTalk: "\u6309\u4f4f\u8bf4\u8bdd",
  dictationModeHandsFree: "\u6309\u4e00\u4e0b\u5f00\u5173",
  dictationLivePreviewLabel: "\u5b9e\u65f6\u9884\u89c8\u8bc6\u522b\u6587\u5b57",
  dictationLivePreviewDescription:
    "\u8bf4\u8bdd\u65f6\u5728\u5e95\u90e8\u80f6\u56ca\u4e2d\u5b9e\u65f6\u663e\u793a\u8bc6\u522b\u7ed3\u679c\u3002",
  dictationAutoInjectLabel:
    "\u81ea\u52a8\u586b\u5165\u5f53\u524d\u8f93\u5165\u6846",
  dictationAutoInjectDescription:
    "\u5173\u95ed\u540e\u4e0d\u4f1a\u6a21\u62df\u8f93\u5165\uff0c\u542c\u5199\u7ed3\u679c\u4ec5\u4fdd\u7559\u5728\u4e34\u65f6\u533a\u4f9b\u624b\u52a8\u590d\u5236\u3002",
  dictationTestLabel: "\u8bd5\u4e00\u4e0b\u542c\u5199",
  dictationTestDescription:
    "\u4ec5\u5728\u672c\u9875\u9884\u89c8\u8bc6\u522b\u7ed3\u679c\uff0c\u4e0d\u4f1a\u5411\u5176\u4ed6\u5e94\u7528\u8f93\u5165\uff0c\u4e5f\u4e0d\u4f1a\u5199\u5165\u672c\u5730\u78c1\u76d8\u3002",
  dictationTestStart: "\u5f00\u59cb\u8bd5\u5f55",
  dictationTestStop: "\u7ed3\u675f\u8bd5\u5f55",
  dictationTestCancel: "\u53d6\u6d88",
  dictationTestListening:
    "\u6b63\u5728\u6536\u97f3\uff0c\u8bf7\u8bf4\u8bdd\u2026",
  dictationTestTranscribing:
    "\u6b63\u5728\u6574\u7406\u8bc6\u522b\u7ed3\u679c\u2026",
  dictationTestEmptyPreview: "\u7b49\u5f85\u8bed\u97f3\u8f93\u5165\u2026",
  dictationTestResultLabel:
    "\u8bd5\u5f55\u7ed3\u679c\uff08\u4ec5\u5f53\u524d\u9875\u9762\u53ef\u89c1\uff09",
  dictationTestFailed:
    "\u8bd5\u5f55\u672a\u80fd\u5b8c\u6210\uff0c\u8bf7\u68c0\u67e5\u9ea6\u514b\u98ce\u4e0e\u8bed\u97f3\u8bbe\u7f6e\u540e\u91cd\u8bd5\u3002",
  dictationFallbackLabel: "\u4e0a\u6b21\u542c\u5199\u6682\u5b58",
  dictationFallbackDescription:
    "\u5f53\u76ee\u6807\u7a97\u53e3\u5931\u53bb\u7126\u70b9\u6216\u9047\u5230\u5bc6\u7801\u6846\u65f6\uff0c\u542c\u5199\u5185\u5bb9\u4f1a\u4e34\u65f6\u4fdd\u7559\u5728\u8fd9\u91cc\uff0c\u65b9\u4fbf\u4e00\u952e\u590d\u5236\u3002",
  dictationFallbackEmpty:
    "\u5f53\u524d\u6ca1\u6709\u5f85\u590d\u5236\u7684\u542c\u5199\u5185\u5bb9\u3002",
  dictationFallbackReady: {
    other:
      "\u5df2\u6682\u5b58 {count} \u4e2a\u5b57\uff0c\u53ef\u4e00\u952e\u590d\u5236\u3002",
  },
  dictationCopyLastAction: "\u590d\u5236\u4e0a\u6b21\u542c\u5199",
  dictationClearLastAction: "\u6e05\u9664\u6682\u5b58",
  dictationCopiedChars: {
    other: "\u5df2\u590d\u5236 {count} \u4e2a\u5b57",
  },
  dictationCopyFailed:
    "\u590d\u5236\u5931\u8d25\uff0c\u8bf7\u518d\u8bd5\u4e00\u6b21\u3002",
  dictationSaveFailed:
    "\u66f4\u65b0\u5168\u5c40\u542c\u5199\u8bbe\u7f6e\u5931\u8d25\uff0c\u8bf7\u91cd\u8bd5\u3002",
  dictationBlockedMeetingRecording:
    "\u5f53\u524d\u6b63\u5728\u5f55\u5236\u4f1a\u8bae\uff0c\u4e3a\u907f\u514d\u9ea6\u514b\u98ce\u51b2\u7a81\u5df2\u6682\u505c\u5168\u5c40\u542c\u5199\u3002",
  dictationBlockedSecureField:
    "\u68c0\u6d4b\u5230\u5f53\u524d\u7126\u70b9\u4f4d\u4e8e\u5bc6\u7801\u6216\u5b89\u5168\u8f93\u5165\u6846\uff0c\u5df2\u62e6\u622a\u81ea\u52a8\u8f93\u5165\uff1b\u5185\u5bb9\u4ec5\u6682\u5b58\u4e8e\u4e0b\u65b9\u4f9b\u624b\u52a8\u590d\u5236\u3002",
  dictationBlockedAccessibility:
    "\u5c1a\u672a\u83b7\u5f97\u8f85\u52a9\u529f\u80fd\u6743\u9650\uff0c\u65e0\u6cd5\u76f4\u63a5\u586b\u5165\u6587\u5b57\uff1b\u5185\u5bb9\u5df2\u6682\u5b58\u4e8e\u4e0b\u65b9\u4f9b\u590d\u5236\u3002",
  dictationBlockedMicrophone:
    "\u672a\u83b7\u5f97\u9ea6\u514b\u98ce\u6743\u9650\uff0c\u8bf7\u5728\u7cfb\u7edf\u8bbe\u7f6e\u4e2d\u5141\u8bb8 LingerX \u8bbf\u95ee\u9ea6\u514b\u98ce\u3002",
  dictationBlockedFocusLost:
    "\u521a\u624d\u7684\u8f93\u5165\u6846\u5df2\u5931\u53bb\u7126\u70b9\uff0c\u6587\u5b57\u672a\u81ea\u52a8\u586b\u5165\uff1b\u4f60\u53ef\u4ee5\u70b9\u51fb\u4e0b\u65b9\u6309\u94ae\u590d\u5236\u3002",
  dictationBlockedNoEditableTarget:
    "\u5f53\u524d\u4f4d\u7f6e\u4e0d\u662f\u53ef\u7f16\u8f91\u6587\u672c\u533a\u57df\uff0c\u5df2\u4e3a\u4f60\u4fdd\u7559\u542c\u5199\u5185\u5bb9\u4ee5\u4fbf\u624b\u52a8\u7c98\u8d34\u3002",
  dictationBlockedClipboardPreserve:
    "\u4e3a\u907f\u514d\u8986\u76d6\u526a\u8d34\u677f\u91cc\u7684\u56fe\u7247\u6216\u5bcc\u6587\u672c\uff0c\u672c\u6b21\u672a\u81ea\u52a8\u7c98\u8d34\uff1b\u4f60\u53ef\u4ee5\u624b\u52a8\u590d\u5236\u4e0b\u65b9\u542c\u5199\u5185\u5bb9\u3002",
  dictationBlockedInjectionFailed:
    "\u81ea\u52a8\u586b\u5165\u6587\u5b57\u672a\u80fd\u6210\u529f\uff0c\u5df2\u4fdd\u7559\u672c\u6b21\u542c\u5199\u5185\u5bb9\uff0c\u8bf7\u70b9\u51fb\u4e0b\u65b9\u4e00\u952e\u590d\u5236\u3002",
  dictationBlockedMaxDuration:
    "\u5355\u6b21\u542c\u5199\u5df2\u8fbe\u5230 5 \u5206\u949f\u5b89\u5168\u4e0a\u9650\u5e76\u81ea\u52a8\u7ed3\u675f\uff0c\u907f\u514d\u9ea6\u514b\u98ce\u957f\u65f6\u95f4\u5f00\u542f\u3002",
  dictationBlockedShortcutReserved:
    "\u8be5\u5feb\u6377\u952e\u4e0e\u7cfb\u7edf\u5e38\u7528\u64cd\u4f5c\u51b2\u7a81\uff0c\u65e0\u6cd5\u542f\u7528\uff0c\u8bf7\u66f4\u6362\u5176\u4ed6\u7ec4\u5408\u952e\u3002",
  dictationBlockedShortcutConflict:
    "\u5f53\u524d\u5feb\u6377\u952e\u5df2\u88ab\u5176\u4ed6\u5e94\u7528\u5360\u7528\uff0c\u8bf7\u66f4\u6362\u4e00\u7ec4\u5feb\u6377\u952e\u3002",
  dictationBlockedAsrUnavailable:
    "\u8bed\u97f3\u8f6c\u6587\u5b57\u670d\u52a1\u6682\u4e0d\u53ef\u7528\uff0c\u8bf7\u68c0\u67e5\u672c\u5730\u8bed\u97f3\u6a21\u578b\u6216\u4e91\u7aef\u914d\u7f6e\u3002",
  dictationBlockedAirgapCloud:
    "\u5f53\u524d\u5904\u4e8e\u79bb\u7ebf\u9694\u79bb\u6a21\u5f0f\uff0c\u5df2\u963b\u6b62\u4e91\u7aef\u542c\u5199\u8bf7\u6c42\uff1b\u8bf7\u5148\u5207\u6362\u5230\u672c\u5730\u79bb\u7ebf\u8bed\u97f3\u6a21\u578b\u3002",
  callCaptureHeading: "\u4f1a\u8bae\u901a\u8bdd\u81ea\u52a8\u68c0\u6d4b",
  callCaptureDescription:
    "\u68c0\u6d4b\u5230\u5e38\u89c1\u4f1a\u8bae\u8f6f\u4ef6\u5360\u7528\u9ea6\u514b\u98ce\u65f6\uff0c\u5728\u672a\u5f55\u5236\u7684\u4f1a\u8bae\u7b14\u8bb0\u9876\u90e8\u63d0\u793a 5 \u79d2\u5012\u8ba1\u65f6\u5f00\u5f55\u3002",
  callCapturePrivacyNote:
    "\u9690\u79c1\u627f\u8bfa\uff1a\u5728\u771f\u6b63\u5f00\u59cb\u5f55\u97f3\u524d\uff0c\u4ec5\u68c0\u6d4b\u4f1a\u8bae\u8f6f\u4ef6\u662f\u5426\u5360\u7528\u9ea6\u514b\u98ce\uff0c\u7edd\u4e0d\u5f55\u5236\u6216\u4e0a\u4f20\u4efb\u4f55\u97f3\u9891\u3002",
  callCaptureUnsupportedDarwin:
    "\u5f53\u524d\u7cfb\u7edf\u7248\u672c\u6682\u65f6\u65e0\u6cd5\u68c0\u6d4b\u5916\u90e8\u4f1a\u8bae\u8f6f\u4ef6\u72b6\u6001\u3002",
  callCaptureUnsupportedWindows:
    "\u5f53\u524d\u7cfb\u7edf\u6682\u65f6\u65e0\u6cd5\u8bfb\u53d6\u4f1a\u8bae\u8f6f\u4ef6\u9ea6\u514b\u98ce\u72b6\u6001\u3002",
  callCaptureUnsupportedLinux:
    "\u5f53\u524d\u684c\u9762\u97f3\u9891\u670d\u52a1\u672a\u5c31\u7eea\uff0c\u6682\u65f6\u65e0\u6cd5\u81ea\u52a8\u68c0\u6d4b\u4f1a\u8bae\u901a\u8bdd\u3002",
  callCaptureUnsupportedGeneric:
    "\u5f53\u524d\u8fd0\u884c\u73af\u5883\u6682\u4e0d\u652f\u6301\u81ea\u52a8\u68c0\u6d4b\u5916\u90e8\u4f1a\u8bae\u901a\u8bdd\u3002",
  callCaptureEnableLabel: "\u5f00\u542f\u901a\u8bdd\u81ea\u52a8\u68c0\u6d4b",
  callCaptureEnableDescription:
    "\u9ed8\u8ba4\u5173\u95ed\uff1b\u4ec5\u5728\u4f60\u6253\u5f00\u672a\u5f55\u5236\u7684\u4f1a\u8bae\u7b14\u8bb0\u65f6\u624d\u4f1a\u5f39\u51fa 5 \u79d2\u786e\u8ba4\u5012\u8ba1\u65f6\u3002",
  callCaptureDelayLabel:
    "\u6301\u7eed\u901a\u8bdd\u591a\u4e45\u540e\u63d0\u9192",
  callCaptureDelayDescription:
    "\u8fc7\u6ee4\u8bef\u89e6\u6d4b\u8bd5\u6216\u77ed\u6682\u8bed\u97f3\uff0c\u4f1a\u8bae\u8f6f\u4ef6\u6301\u7eed\u4f7f\u7528\u9ea6\u514b\u98ce\u8fbe\u5230\u8be5\u65f6\u957f\u540e\u518d\u89e6\u53d1\u63d0\u793a\u3002",
  callCaptureDelaySliderAria:
    "\u901a\u8bdd\u68c0\u6d4b\u5ef6\u8fdf\u79d2\u6570",
  callCaptureSecondsValue: "{seconds} \u79d2",
  callCaptureExcludedLabel: "\u5ffd\u7565\u7684\u5e94\u7528",
  callCaptureExcludedDescription:
    "\u4e0b\u5217\u5e94\u7528\u4f7f\u7528\u9ea6\u514b\u98ce\u65f6\u4e0d\u4f1a\u89e6\u53d1\u81ea\u52a8\u5f00\u5f55\u63d0\u9192\uff0c\u70b9\u51fb\u4e0b\u65b9\u5e38\u89c1\u5e94\u7528\u53ef\u5feb\u901f\u5f00\u5173\u3002",
  callCaptureExcludedPlaceholder:
    "\u8f93\u5165\u5e94\u7528\u540d\u79f0\uff0c\u4f8b\u5982 OBS Studio",
  callCaptureExcludedInputAria:
    "\u6dfb\u52a0\u9700\u8981\u5ffd\u7565\u7684\u5e94\u7528\u540d\u79f0",
  callCaptureExcludedAdd: "\u6dfb\u52a0",
  callCaptureExcludedRemoveAria: "\u79fb\u9664\u5ffd\u7565\u5e94\u7528 {app}",
  callCaptureExcludedQuickLabel:
    "\u5e38\u89c1\u4f1a\u8bae\u4e0e\u6c9f\u901a\u5e94\u7528",
  callCaptureExcludedErrorInvalid:
    "\u5e94\u7528\u540d\u79f0\u4e0d\u80fd\u4e3a\u7a7a\u3001\u8fc7\u957f\u6216\u5305\u542b\u4e0d\u53ef\u89c1\u63a7\u5236\u5b57\u7b26\u3002",
  callCaptureExcludedErrorDuplicate:
    "\u8be5\u5e94\u7528\u5df2\u7ecf\u5728\u5ffd\u7565\u5217\u8868\u4e2d\u3002",
  callCaptureExcludedErrorLimit:
    "\u5ffd\u7565\u5217\u8868\u6700\u591a\u652f\u6301 100 \u4e2a\u5e94\u7528\u3002",
  callCaptureAutoStopLabel:
    "\u901a\u8bdd\u7ed3\u675f\u540e\u81ea\u52a8\u505c\u6b62\u5f55\u97f3",
  callCaptureAutoStopDescription:
    "\u68c0\u6d4b\u5230\u4f1a\u8bae\u8f6f\u4ef6\u91ca\u653e\u9ea6\u514b\u98ce\u5e76\u6301\u7eed\u4e00\u6bb5\u7f13\u51b2\u65f6\u95f4\u540e\uff0c\u81ea\u52a8\u7ed3\u675f\u5e76\u4fdd\u5b58\u5f53\u524d\u4f1a\u8bae\u5f55\u97f3\u3002",
  callCaptureGraceLabel: "\u901a\u8bdd\u7ed3\u675f\u7f13\u51b2\u65f6\u957f",
  callCaptureGraceDescription:
    "\u9632\u6b62\u5207\u6362\u84dd\u7259\u8033\u673a\u6216\u77ed\u6682\u9759\u97f3\u5bfc\u81f4\u8bef\u505c\u5f55\u97f3\u3002",
  callCaptureGraceSelectAria:
    "\u9009\u62e9\u901a\u8bdd\u7ed3\u675f\u7f13\u51b2\u65f6\u957f",
  callCaptureDndLabel:
    "\u7cfb\u7edf\u52ff\u6270\u6a21\u5f0f\u65f6\u6682\u505c\u63d0\u9192",
  callCaptureDndDescription:
    "\u4e13\u6ce8\u6216\u52ff\u6270\u72b6\u6001\u5f00\u542f\u671f\u95f4\uff0c\u4e0d\u5f39\u51fa\u81ea\u52a8\u5f00\u5f55\u5012\u8ba1\u65f6\u3002",
  callCaptureSaveFailed:
    "\u66f4\u65b0\u901a\u8bdd\u68c0\u6d4b\u8bbe\u7f6e\u5931\u8d25\uff0c\u8bf7\u91cd\u8bd5\u3002",
  appZoom: "Zoom",
  appTencentMeeting: "\u817e\u8baf\u4f1a\u8bae",
  appFeishu: "\u98de\u4e66",
  appTeams: "Microsoft Teams",
  appWechat: "\u5fae\u4fe1",
  appSlack: "Slack",
  appDiscord: "Discord",
  appFaceTime: "FaceTime",
  appWebex: "Webex",
  appGoogleMeet: "Google Meet",
  countdownTitle: "\u68c0\u6d4b\u5230 {app} \u6b63\u5728\u901a\u8bdd",
  countdownSecondsHint:
    "{seconds} \u79d2\u540e\u81ea\u52a8\u5f00\u59cb\u5f55\u5236\u672c\u573a\u4f1a\u8bae\u7b14\u8bb0",
  countdownLocalBadge: "\u672c\u5730\u79bb\u7ebf\u8f6c\u5199",
  countdownCloudAlert:
    "\u6ce8\u610f\uff1a\u5f00\u542f\u540e\u5f55\u97f3\u5c06\u4e0a\u4f20\u81f3\u4e91\u7aef\uff08{provider}\uff09\u8fdb\u884c\u8f6c\u5199",
  countdownProgressAria:
    "\u81ea\u52a8\u5f00\u5f55\u5012\u8ba1\u65f6\u8fdb\u5ea6",
  countdownStartNow: "\u7acb\u5373\u5f00\u5f55",
  countdownSkipCall: "\u672c\u573a\u8df3\u8fc7",
  countdownActionFailed:
    "\u64cd\u4f5c\u672a\u80fd\u5b8c\u6210\uff0c\u8bf7\u91cd\u8bd5\u3002",
  autoStopGraceNotice:
    "\u68c0\u6d4b\u5230 {app} \u901a\u8bdd\u5df2\u7ed3\u675f\uff0c\u5c06\u5728 {seconds} \u79d2\u540e\u81ea\u52a8\u505c\u6b62\u5e76\u4fdd\u5b58\u5f55\u97f3\u2026",
} satisfies Record<keyof typeof dictationCallCaptureMessages, MessageSource>;

const catalog = { [namespace]: dictationCallCaptureZh };
const translateChinese: Translate = (message, ...values) =>
  formatMessage(message, "zh-CN", catalog, values[0]);

export function useDictationT(): Translate {
  const { language, t } = useTranslation();
  return language === "zh-CN" ? translateChinese : t;
}
