import { defineMessages } from "@/i18n/messages";

export const extensionGuideMessages = defineMessages("browserExtensionGuide", {
  optionalChrome: "To use Chrome instead",
  steps: "Connect Chrome in two steps",
  enable: "Enable the LingerX extension in Chrome",
  installHint:
    "Choose Install, then add the extension to Chrome and turn it on.",
  enabledHint: "Check that LingerX is on in Chrome’s extensions menu.",
  confirm: "Confirm the code",
  confirmHint:
    "Choose Connect Chrome here, then check the four digits in Chrome before approving.",
  grouped: "Assistant tabs stay together",
  privacy:
    "Tab groups only organize pages. Your Chrome sign-ins, cookies and site permissions are shared.",
  ungrouped:
    "This Chrome connection does not group assistant tabs. It shares your sign-ins, cookies and site permissions.",
  isolated: "Using the built-in isolated browser",
  isolatedHint:
    "No extension needed. It keeps your Chrome sign-ins separate and does not group tabs.",
  switch: "Use the built-in isolated browser",
  switchHint: "Keep your personal sign-ins separate. No extension needed.",
  switchLinked:
    "Switching disconnects Chrome and keeps your sign-ins separate.",
  remember:
    "This also uses the built-in browser for future tasks on this computer.",
  notConnected:
    "Chrome is not connected. Your computer may ask again before the next browser task.",
});
