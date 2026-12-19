import { defineMessages } from "@/i18n/messages";

export const excerptMessages = defineMessages("offlineExcerpt", {
  open: "Redact & share offline",
  select: "Select messages",
  selectHint:
    "Choose the conversation text to include. Files, cards and quoted context stay out. No share link is created.",
  earlier: "Load earlier messages",
  empty: "No conversation text on this page.",
  limit: "Choose up to 32,000 characters at a time.",
  scan: "Check locally ({count})",
  unavailable:
    "Couldn’t verify this Room or its messages. Check your access and try again.",
  review: "Review detected risks",
  reviewHint:
    "Matching names get the same alias. Other highlights will be masked. Check for anything the local scan missed.",
  name: "Name",
  contact: "Contact or ID",
  path: "Path",
  secret: "Possible secret",
  link: "Link",
  code: "Code or markup",
  alias: "Person {number}",
  protect: "Apply aliases & masks",
  edit: "Fine-tune the excerpt",
  editHint:
    "Select text to mask it once or give all exact matches an alias. Use Shift + arrow keys to select.",
  masked: "Redacted text",
  mask: "Mask selection",
  aliasAll: "Alias matches",
  undo: "Undo",
  preview: "Recipient preview",
  previewHint:
    "This is the entire plain text file. Anyone with a copy can read it offline. Saved copies cannot be revoked.",
  confirm: "I’ve checked the text for sensitive details.",
  save: "Download .txt",
  saveFailed: "Couldn’t start the download. Try again.",
});
