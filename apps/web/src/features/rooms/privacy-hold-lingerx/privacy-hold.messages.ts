import { defineMessages } from "@/i18n/messages";

export const privacyMessages = defineMessages("privacyHoldLingerx", {
  joined:
    "{name} joined the group. Your message is on hold. Check who can see it before sending.",
  changed: "The group changed. Check who can see this message before sending.",
  resume: "Continue sending",
  edit: "Edit before sending",
  cancel: "Cancel",
  review: "Review sharing",
  outside:
    "{name} is outside this chat. Only this item will be shared with them.",
  schedule: "Available times",
  file: "File • {name} ({size} bytes)",
  task: "Task details and progress",
  blocked: "Sharing failed. Check your access and try again.",
  mismatch: "The content changed. Review it again before sharing.",
  approve: "Confirm sharing",
  deny: "Decline",
  approved: "Shared",
  rejected: "Declined. Nothing was sent.",
  sending: "Sharing…",
  contact: "Share text with a contact",
  choose: "Choose a contact",
  preview: "Review before sharing",
  noContacts: "Connect with a contact first.",
  invited: "Invitation sent",
  member: "Joined",
  invite: "Invite {name}",
  inviting: "Inviting…",
  offline: "You’re offline. Reconnect to send this invitation.",
  flight: "Airplane mode is on. Turn it off to send this invitation.",
  failed: "The invitation couldn’t be sent. Please try again.",
});
