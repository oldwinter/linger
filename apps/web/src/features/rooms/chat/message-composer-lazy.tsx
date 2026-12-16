import { lazy } from "react";

export const LazyVoiceModeControls = lazy(async () => ({
  default: (await import("./voice-mode/voice-mode-controls")).VoiceModeControls,
}));

export const LazyImageAttachmentDialog = lazy(async () => ({
  default: (await import("./composer-image-preview-modal"))
    .ImageAttachmentDialog,
}));
