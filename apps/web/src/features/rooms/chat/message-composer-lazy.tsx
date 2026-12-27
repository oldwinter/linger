import { lazy } from "react";

export const LazyVoiceModeControls = lazy(async () => ({
  default: (await import("./voice-mode/voice-mode-controls")).VoiceModeControls,
}));

export const LazyComposerResizeHandle = lazy(async () => ({
  default: (await import("./chat-ux-lingerx/composer-resize-handle"))
    .ComposerResizeHandle,
}));

export const LazyComposerSlashMenu = lazy(async () => ({
  default: (await import("./composer-slash-menu")).ComposerSlashMenu,
}));

export const LazyImageAttachmentDialog = lazy(async () => ({
  default: (await import("./composer-image-preview-modal"))
    .ImageAttachmentDialog,
}));

export const LazyAtRearviewList = lazy(async () => ({
  default: (await import("@/features/rearview-lingerx/at-rearview-list"))
    .AtRearviewList,
}));

export const LazyRearviewComposerChips = lazy(async () => ({
  default: (await import("@/features/rearview-lingerx/rearview-composer-chips"))
    .RearviewComposerChips,
}));

export const LazyDraftRecoveryStrip = lazy(
  () => import("./draft-recovery-lingerx/draft-recovery-strip"),
);
