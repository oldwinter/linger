import { defineMessages } from "@/i18n/messages";

/** Notices shown when a hosted Companion Public Garden URL fails validation. */
export const companionGardenUrlMessages = defineMessages("companionGardenUrl", {
  unsafePublicUrlNotice:
    "Hosted Garden link hidden: the server returned an unsupported or unsafe URL format.",
});
