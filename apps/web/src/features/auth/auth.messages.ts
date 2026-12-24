import { defineMessages } from "@/i18n/messages";

export const authMessages = defineMessages("auth", {
  loginTitle: "Log in",
  loginSubtitle: "Welcome back to LingerX.",
  sessionExpired: "Your session has expired. Sign in again to continue.",
  email: "Email",
  emailPlaceholder: "you@example.com",
  password: "Password",
  showPassword: "Show password",
  hidePassword: "Hide password",
  language: "Interface language",
  signIn: "Sign in",
  signingIn: "Signing in...",
  logIn: "Log in",
  working: "Working...",
  artTitleFirst: "Your personal AI.",
  artTitleSecond: "A step ahead.",
  artLede:
    "LingerX runs on your own computer, keeps track of your work, and reaches out before anything slips.",
  nudgeMorningTime: "9:00 AM",
  nudgeMorning: "Demo is tomorrow. I drafted the brief.",
  nudgeMiddayTime: "1:30 PM",
  nudgeMidday: "I reviewed the code. Two notes.",
  nudgeEveningTime: "5:00 PM",
  nudgeEvening: "Before you go: the deck is ready.",
  sessionNotEstablished:
    "LingerX could not establish a browser session. Use the secure workspace address or contact your workspace administrator.",
  invalidEmail: "Enter a valid email address.",
  invalidCredentials: "Email or password is incorrect.",
  desktopAccountUnavailable:
    "This computer's account could not be used. Log in with your email and password.",
  teamHubUnreachable: "TeamHub could not be reached. Try again.",
  logoutUnconfirmed: "Could not confirm logout. Please retry.",
  logoutUnverifiedDocuments:
    "Couldn't check for unsaved Document edits. Log out and discard local copies?",
  logoutUnsavedDocuments:
    "Some Document edits are not saved yet. Log out and discard them?",
  logoutUnsavedDocumentsTitle: "Unsaved Document edits",
  logoutStay: "Stay",
  logoutAnyway: "Log out anyway",
  localOpeningTitle: "Opening your workspace…",
  localOpeningSubtitle: "Connecting directly to LingerX on this computer.",
  localWaitingTitle: "Waiting for local service",
  localWaitingSubtitle:
    "LingerX on this computer isn't responding yet. Your local data is safe.",
  retryConnection: "Retry connection",
  saveDiagnostics: "Save diagnostics",
  saveDiagnosticsFailed: "Diagnostics could not be saved. Try again.",
  ssoSignInWith: "Sign in with {provider}",
  ssoDivider: "or sign in with email",
  ssoOnlyNotice: "Your organization requires enterprise SSO sign-in.",
  ssoStartFailed: "Unable to start enterprise SSO sign-in. Try again.",
  ssoInvalidRedirectUrl:
    "The SSO provider returned an invalid sign-in URL. Contact your administrator.",
});
