import { defineMessages } from "@/i18n/messages";

export const openKitchenMessages = defineMessages("openKitchen", {
  liveViewTitle: "Live browsing view",
  liveBadge: "Live",
  pausedBadge: "Waiting for you",
  takingOverBadge: "Your turn",
  resumingBadge: "Handing back",
  stoppedBadge: "Stopped",
  flightModeBadge: "Flight Mode",
  emergencyStop: "Stop",
  emergencyStopAria: "Stop browsing right now",
  emergencyStopping: "Stopping…",
  expandView: "Expand view",
  expandViewHint: "Click to watch full size",
  waitingForFirstFrame: "Loading live page preview…",
  defaultPageTitle: "Private assistant browser",
  defaultStepBrowsing: "Working on the page…",
  cursorActionClick: "Clicking",
  cursorActionType: "Typing",
  cursorActionScroll: "Scrolling",
  cursorActionHover: "Pointing",
  takeoverCardTitle: "Needs your hand for one step",
  takeoverAction: "Take over",
  takeoverActionVoluntary: "Take over",
  takeoverStarting: "Opening browser…",
  takeoverActiveTitle: "You are in control",
  takeoverActiveBody:
    "Finish signing in or verifying in the LingerX browser window (or directly below), then hand control back so the assistant can continue.",
  takeoverResumeAction: "Done, hand back",
  takeoverResuming: "Handing back…",
  takeoverFocusWindow: "Bring browser window to front",
  takeoverOpenInteractive: "Open interactive view",
  blockerLoginForm:
    "{domain} asks you to sign in. Step in to sign in — your session stays saved privately on this computer.",
  blockerQrCode:
    "{domain} shows a QR code to scan. Step in to scan it with your phone.",
  blockerPasskeySso:
    "{domain} redirected to account sign-in or Passkey confirmation. Step in to approve it.",
  blockerTwoFactor:
    "{domain} asks for a one-time verification code. Step in to enter your code.",
  blockerCaptcha:
    "{domain} requires a human verification check. LingerX never bypasses verification checks — please complete it yourself.",
  blockerGenericSite: "This site",
  expandedInteractiveHint:
    "Click or scroll directly on the page below, or use the quick typing bar. You can also finish in the LingerX browser window on your screen.",
  expandedWatchHint:
    "Watching live in LingerX's private browser. Click Stop anytime to end browsing immediately.",
  quickTypePlaceholder:
    "Type text into the focused field (for example, a code or email)…",
  quickTypeSend: "Send text",
  quickKeyEnter: "Enter",
  quickKeyTab: "Tab",
  quickKeyBackspace: "Backspace",
  manageLoginsToggle: "Manage saved site logins",
  hideLoginsToggle: "Collapse saved site logins",
  packRequiredTitle: "Install the Browser Control pack to watch live",
  packRequiredBody:
    "Your slim install leaves out the optional browser pack to save space. Install it on demand to watch live browsing and step in when sites ask for login.",
  packInstallButton: "Install browser pack",
  packInstallConfirm: "Confirm download ({size})",
  packInstalling: "Installing browser pack…",
  packInstallCancel: "Cancel",
  packInstallError:
    "Could not install the browser pack right now. Please try again from Settings.",
  flightModeBlockedTitle: "External browsing paused in Flight Mode",
  flightModeBlockedBody:
    "Pure local Flight Mode is on, so external websites are blocked to keep everything on this computer. Turn off Flight Mode to browse the web.",
  sessionsHeading: "Private browsing sessions",
  sessionsSubtitle:
    "LingerX saves website sign-ins in a separate private browser on this computer, apart from your everyday browser.",
  sessionsEmpty: "No saved website sessions yet.",
  sessionsIsolatedBadge: "Private on this computer",
  sessionsActiveBadge: "Active now",
  sessionsSignOutSite: "Sign out",
  sessionsSigningOutSite: "Signing out…",
  sessionsClearAll: "Clear all browsing sessions",
  sessionsClearAllConfirmTitle:
    "Clear all saved website sign-ins and close any open assistant browser?",
  sessionsClearAllConfirm: "Clear all sessions",
  sessionsClearAllCancel: "Keep sessions",
  sessionsClearingAll: "Clearing…",
  sessionsRefresh: "Refresh",
  sessionsError: "Could not update browsing sessions. Please try again.",
  sessionsCount: {
    one: "{count} saved site",
    other: "{count} saved sites",
  },
  actionErrorGeneric:
    "That action could not be completed right now. Please try again.",
});
