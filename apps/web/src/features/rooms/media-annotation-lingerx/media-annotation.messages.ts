import { defineMessages } from "@/i18n/messages";

/**
 * Lazy-loaded copy for the media annotation studio, video frame picker,
 * filmstrip, structured summary output, and user-friendly fallback notices.
 */
export const mediaAnnotationMessages = defineMessages("mediaAnnotation", {
  dialogAriaImage: "Annotate image {name}",
  dialogAriaVideo: "Annotate video {name}",
  toolGroupAria: "Annotation tools",
  toolPin: "Pin",
  toolBox: "Box",
  toolPinHint: "Click to drop a numbered pin (1)",
  toolBoxHint: "Drag to highlight an area (2)",
  undo: "Undo",
  undoShortcut: "Undo ({shortcut})",
  clearAll: "Clear",
  clearAllAria: "Clear all annotations on this frame",
  putInComposer: "Put in composer",
  putInComposerHint: "Put in composer ({shortcut})",
  exporting: "Preparing…",
  emptyStageHint: "Click to place a pin or drag to draw a box",
  noteInputLabel: "Note for annotation #{number}",
  notePlaceholder: "Describe what to change for #{number}…",
  saveNote: "Done",
  deleteAnnotation: "Delete annotation #{number}",
  editAnnotationAria: "Annotation #{number}: {summary}",
  editAnnotationUntitled: "Annotation #{number}",
  resizeBoxAria: "Resize box #{number}",
  annotationCount: {
    one: "{count} annotation",
    other: "{count} annotations",
  },
  videoSummaryCount: "{frames} frames · {annotations} annotations",
  discardPrompt: {
    one: "Discard 1 unsaved annotation?",
    other: "Discard {count} unsaved annotations?",
  },
  discardEscHint: "Press Esc again or confirm",
  discardConfirm: "Discard",
  keepEditing: "Keep editing",
  addMoment: "Add moment",
  addMomentLimitHint: "Up to {limit} moments can be annotated together",
  captureThisFrame: "Annotate this frame",
  backToAnnotations: "Back to annotations",
  videoScrubberAria: "Select video timestamp",
  videoPlay: "Play video",
  videoPause: "Pause video",
  filmstripAria: "Annotated video frames",
  selectFrameAria: "Switch to frame at {time}",
  removeFrameAria: "Remove frame at {time}",
  frameAnnotationBadge: {
    one: "{count} note",
    other: "{count} notes",
  },
  frameNoNotesBadge: "No notes",
  imageSummaryHeader: "Annotations for this image:",
  emptyNoteFallback: "Marked area",
  videoCorsRestricted:
    "This external video cannot be captured due to security restrictions",
  imageCorsRestricted:
    "This external image cannot be exported due to security restrictions",
  videoCaptureFailed: "Could not capture a frame from this video right now",
  imageLoadFailed: "Could not load this image for annotation",
  exportFailed: "Could not prepare the annotated image. Please try again.",
  attachmentLimitReached:
    "The composer can hold up to {limit} attachments at once. Remove an attachment or keep fewer frames.",
  composerUnavailable:
    "The message composer is not ready to accept attachments right now.",
  loadingImage: "Loading image…",
  loadingVideoFrame: "Preparing video frame…",
});
