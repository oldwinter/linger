import { defineMessages } from "@/i18n/messages";

/**
 * Lightweight entry copy kept in the Room Chat static closure so the full
 * annotation studio messages stay inside the lazy chunk.
 */
export const mediaAnnotationEntryMessages = defineMessages("mediaAnnotation", {
  annotate: "Annotate",
  annotateFile: "Annotate {name}",
  annotateFrame: "Annotate frame",
  annotateFrameFor: "Annotate current frame of {name}",
  videoCaptureUnavailable:
    "Could not open video frame annotation. Please try again.",
});
