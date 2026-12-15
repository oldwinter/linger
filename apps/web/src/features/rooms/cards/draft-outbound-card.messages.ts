import { defineMessages } from "@/i18n/messages";

/**
 * Copy for Payload-Bound Approval metadata, background approval auto-expiry,
 * and Draft-First outbound message editing inside decision cards.
 */
export const draftOutboundMessages = defineMessages("draftOutbound", {
  payloadLockedShort: "Payload locked · {digest}",
  payloadLockedTooltip:
    "SHA-256 lock ({digest}). Execution is blocked if the message or parameters change after approval.",
  backgroundExpiresInMinutes: "Background · expires in {minutes} min",
  backgroundExpiresSoon: "Background · expires in under 1 min",
  editedBeforeSending: "Edited before sending",
  draftEditorRegion: "Edit outbound draft",
  draftSubjectLabel: "Subject",
  draftSubjectPlaceholder: "Subject",
  draftBodyLabel: "Message body",
  draftBodyPlaceholder: "Write the exact message to send",
  draftRehashHint: "Edited text is re-hashed and locked before sending.",
  draftBodyEmptyHint: "Message body cannot be empty.",
  draftCharCount: "{count} / {max}",
  editBody: "Edit body",
  previewDraft: "Preview draft",
  resetDraft: "Reset",
  sendDraft: "Send",
  sendEditedDraft: "Send edited draft",
  discardDraft: "Discard",
});
