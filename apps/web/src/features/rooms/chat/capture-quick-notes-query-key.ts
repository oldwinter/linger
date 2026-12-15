/** The recording whose quick notes a completion Message shows. */
export function captureQuickNotesQueryKey(captureId: string) {
  return ["teamhub", "voice-capture", captureId, "quick-notes"] as const;
}
