import { lazy } from "react";

export const LazyMeetingMemoPanel = lazy(async () => {
  const { MeetingMemoPanel } = await import("./meeting-memo-panel");
  return { default: MeetingMemoPanel };
});

export const LazyMeetingPrivacyShareDialog = lazy(async () => {
  const { MeetingPrivacyShareDialog } =
    await import("./meeting-privacy-share-dialog");
  return { default: MeetingPrivacyShareDialog };
});

export const LazyMeetingSummaryControls = lazy(async () => {
  const { MeetingSummaryControls } = await import("./meeting-summary-controls");
  return { default: MeetingSummaryControls };
});

export const LazyMeetingTranscriptCorrector = lazy(async () => {
  const { MeetingTranscriptCorrector } =
    await import("./meeting-transcript-corrector");
  return { default: MeetingTranscriptCorrector };
});
