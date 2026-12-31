import { defineMessages } from "@/i18n/messages";

/** Notices shown when a Public Garden snapshot share link fails URL validation. */
export const wikiGardenShareMessages = defineMessages("wikiGardenShare", {
  unsafeSharePathNotice:
    "Share link hidden: the server returned an unsupported or unsafe link format.",
});
