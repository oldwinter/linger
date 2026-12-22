import { defineMessages } from "@/i18n/messages";

/**
 * Minimal static messages for read-only degradation guards around the lazy
 * Markdown preview editor. Kept separate from the lazy editor messages to
 * avoid pulling editor copy into static preview bundles.
 */
export const markdownPreviewGuardMessages = defineMessages(
  "markdownPreviewGuard",
  {
    invalidEncodingReadOnly:
      "This file contains characters that cannot be edited safely here. Opened in read-only mode to protect the original file.",
  },
);
