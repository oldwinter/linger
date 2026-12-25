import { defineMessages } from "@/i18n/messages";

export const backgroundCardMessages = defineMessages(
  "assistantBackgroundCard",
  {
    title: "Background card",
    readOnly: "Read only",
    hint: "The assistant uses these notes across chats. Anyone chatting directly with this assistant can read them.",
    empty: "No background added yet.",
    edit: "Edit background",
    placeholder: "Add project goals, audience or conventions to remember…",
    save: "Save background",
    clear: "Remove background",
    saved: "Background saved",
    cancel: "Cancel",
    count: "{count} / 2,400 characters",
    limit: "Shorten the note to 2,400 characters.",
    loading: "Loading background…",
    retry: "Try again",
    unavailable: "Background unavailable. Try again when connected.",
    conflict:
      "This card changed elsewhere. Copy your draft and cancel to see the latest version.",
    failed: "Couldn’t save. Your draft is still here.",
  },
);
