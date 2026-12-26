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
  toolRedact: "Mosaic",
  toolOcr: "Scan text",
  toolPinHint: "Click to drop a numbered pin (1)",
  toolBoxHint: "Drag to highlight an area (2)",
  toolRedactHint: "Drag to burn an irreversible mosaic mask (3)",
  toolOcrHint: "Drag to extract text locally via PP-OCRv6 (4)",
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
  scanBoxText: "Scan text locally",
  copyNote: "Copy text",
  copiedNote: "Copied",
  deleteAnnotation: "Delete annotation #{number}",
  editAnnotationAria: "Annotation #{number}: {summary}",
  editAnnotationUntitled: "Annotation #{number}",
  resizeBoxAria: "Resize box #{number}",
  redactMarkerAria: "Privacy mosaic mask #{number}",
  resizeRedactAria: "Resize mosaic mask #{number}",
  deleteRedactAria: "Delete mosaic mask #{number}",
  annotationCount: {
    one: "{count} annotation",
    other: "{count} annotations",
  },
  redactionCount: {
    one: "{count} mask",
    other: "{count} masks",
  },
  annotationAndMaskCount: "{annotations} notes · {masks} masks",
  videoSummaryCount: "{frames} frames · {annotations} annotations",
  ocrScanning: "Scanning text locally (0 bytes sent to cloud)…",
  ocrCancel: "Cancel",
  ocrDoneSummary: "Local OCR complete · {ms} ms",
  ocrEmptyNotice:
    "No text detected in the selected area. Try a slightly wider box.",
  ocrModelUnavailable:
    "Local OCR model (PP-OCRv6) is not ready yet. No image data was sent to the cloud.",
  ocrComputerOffline:
    "Your local Computer is offline. Local OCR requires an online local Computer and never falls back to the cloud.",
  ocrCorsRestricted:
    "This external image cannot be cropped for local OCR due to security restrictions.",
  ocrRedactedNotice:
    "This area is covered by a privacy mask, so local OCR was skipped.",
  ocrUpdateRequired:
    "Update LingerX on this computer to use local OCR, then try again.",
  ocrFailed:
    "Local OCR could not read this region right now. No image data was sent to the cloud.",
  openLocalModels: "Open Local Models",
  videoAsrToggle: "Local voice search",
  videoAsrPanelAria: "Local speech transcript search",
  videoAsrStart: "Scan local captions",
  videoAsrScanning: "Scanning local speech ({done}/{total})…",
  videoAsrSearchPlaceholder: "Search spoken words to jump to frame…",
  videoAsrSearchAria: "Filter video transcript keywords",
  videoAsrNoMatches: 'No transcript lines match "{query}".',
  videoAsrNoSpeech: "No speech was detected in this video track.",
  videoAsrTooLong:
    "This video is longer than {minutes} minutes. Local voice search supports clips up to {minutes} minutes to keep your browser responsive.",
  videoAsrUnavailable:
    "Local speech transcription (ASR) is not ready yet. No audio was sent to the cloud.",
  videoAsrCorsRestricted:
    "This external video's audio cannot be read locally due to security restrictions.",
  videoAsrUnsupported:
    "This browser could not decode an audio track from this video.",
  videoAsrJumpAria: "Jump to {time}: {text}",
  videoAsrLocalBadge: "On-device · 0 cloud upload",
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
