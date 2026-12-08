import { defineMessages } from "@/i18n/messages";

/** Life Waste Alchemy (#05 light): monthly ticket stubs, slow flashback, and silent 14-day undercurrents. */
export const lifeAlchemyMessages = defineMessages("lifeAlchemy", {
  // Shell & header
  pageTitle: "Monthly ticket stubs",
  pageSubtitle:
    "Quiet receipts distilled from your Pocket Notes, Memory recaps, meetings, and finished tasks.",
  backToWiki: "Back to Wiki",

  // Controls
  monthInputLabel: "Target month",
  previousMonth: "Previous month",
  nextMonth: "Next month",
  stampMonth: "Stamp month",
  stampingMonth: "Stamping…",
  refreshOverview: "Refresh",
  redactedOnLabel: "Redacted view",
  redactedOffLabel: "Full scrubbed view",
  unredactPromptTitle: "Show unmasked labels on this screen?",
  unredactPromptBody:
    "Mentions, quoted titles, and links will be visible locally. API keys, passwords, emails, phone numbers, and local file paths stay permanently removed.",
  unredactConfirm: "Show labels",
  unredactCancel: "Keep redacted",

  // Loading & errors
  loadingOverview: "Gathering your receipts…",
  overviewUnavailable: "Monthly ticket stubs are currently unavailable.",
  retryAction: "Try again",
  generateFailed: "Could not compile this month's ticket stub.",
  updateFailed: "Could not save your ticket stub update.",
  sensitiveNoteBlocked:
    "That note looks like it contains a secret or credential and was not saved.",
  flashbackActionFailed: "Could not update today's slow flashback.",
  undercurrentActionFailed: "Could not update this observation.",
  exportSuccess: "Saved PNG card for {month}.",
  exportFailed: "Could not render the PNG card in this browser.",

  // Sample banner
  sampleBannerTitle: "Preview stub",
  sampleBannerBody:
    "Zero personal records are used here. Pick a month and stamp your first receipt whenever you are ready.",

  // Wall & empty
  wallHeading: "Ticket wall",
  wallSummary: "{count} stubs archived · default redaction enabled",
  wallSummarySample: "Sample preview · zero personal data",
  emptyHighlights: "No highlight lines recorded for this month yet.",

  // Single ticket stub
  sampleBadge: "Sample",
  redactedBadge: "Redacted",
  redactedCountLabel: "{count} masked",
  unmaskedBadge: "Secrets stripped",
  statActiveDays: "Active days",
  statPocketNotes: "Pocket Notes",
  statMeetings: "Meetings",
  statFinished: "Finished",
  statRecaps: "Recaps",
  flipToBack: "Flip stub",
  flipToFront: "Show front",
  unsavedDraftIndicator: "Unsaved changes",
  savePng: "Save PNG",
  savingPng: "Saving…",
  highlightsLabel: "Selected lines",
  backHeading: "Back of stub",
  stampPickerLabel: "Stamp mark",
  stampPaper: "Paper",
  stampCompass: "Compass",
  stampLantern: "Lantern",
  stampSprout: "Sprout",
  stampArchive: "Archive",
  stampSpark: "Spark",
  reflectionLabel: "Margin reflection",
  reflectionPlaceholder:
    "Leave one quiet line on the back of this month's stub…",
  reflectionCharCount: "{count}/{max}",
  reflectionSampleHint:
    "Stamp a real month first to write a personal reflection or switch stamps.",
  saveStub: "Save back",
  savingStub: "Saving…",
  stubSaved: "Saved to this stub.",
  generatedAtLabel: "Stamped {date}",

  // Source kinds
  sourceDailyReport: "Daily",
  sourceWeeklyReport: "Weekly",
  sourcePocketNote: "Pocket Note",
  sourceMeeting: "Meeting",
  sourceWorkItem: "Task",
  sourceTrackingItem: "Follow-up",

  // Slow flashback
  flashbackRegionLabel: "Slow flashback",
  flashbackHeading: "One quiet echo",
  distanceOneYear: "One year ago",
  distanceSixMonths: "Six months ago",
  distanceThreeMonths: "Three months ago",
  distanceOneMonth: "One month ago",
  distanceTwoWeeks: "Two weeks ago",
  distanceEarlier: "{days} days ago",
  distanceEarlierFallback: "Earlier",
  flashbackSaveToPocket: "Save to Pocket Notes",
  flashbackSaving: "Saving…",
  flashbackSavedToast: "Saved one scrubbed line to today's Pocket Note.",
  flashbackSkip: "Skip today",
  flashbackSkippedToast: "Skipped for today.",
  flashbackOpenSource: "Open day",

  // 14-day silent undercurrent
  undercurrentRegionLabel: "14-day undercurrent",
  undercurrentHeading: "Silent undercurrent",
  undercurrentCollectingBadge: "{current} / {total} days",
  undercurrentCollectingBody:
    "Observing quietly in the background. One observation surfaces once {total} distinct days settle — no streaks, no daily check-ins.",
  undercurrentSurfacedBadge: "14-day pattern",
  undercurrentTryingBadge: "Trying · until {date}",
  undercurrentTryingNoDate: "Trying quietly",
  undercurrentTry: "Try for 14 days",
  undercurrentDismiss: "Not now",
  undercurrentMute: "Mute",
  undercurrentUnmute: "Restore observations",
  undercurrentMutedBody:
    "Undercurrent observations are muted. Zero reminders will appear.",
  undercurrentDismissedBody:
    "This observation is set aside quietly. A new pattern can surface later.",
  undercurrentEvidenceLabel: "Observed across {days} days",

  // PNG export footer
  pngFooterRedacted: "LingerX · Redacted archive · Secrets and paths removed",
  pngFooterScrubbed: "LingerX · Archive stub · Secrets and paths removed",
  pngSampleWatermark: "SAMPLE PREVIEW",

  // Wiki home teaser link
  wikiTeaserTitle: "Monthly ticket stubs",
  wikiTeaserSubtitle:
    "Perforated receipts, slow flashback, and 14-day undercurrents",

  // Localized deterministic receipt titles & subtitles
  titleMonthReceipt: "Month receipt · {month}",
  titleSampleReceipt: "Sample receipt · {month}",
  titleBlankStub: "Blank stub · {month}",
  titleSteadyClosure: "Steady closure · {month}",
  titleSharedRooms: "Shared rooms · {month}",
  titleMarginNotes: "Margin notes · {month}",
  subtitleBlank:
    "Quiet month on record. Notes, recaps, and finished items gather here.",
  subtitleSample:
    "Zero-privacy preview stub showing how monthly scraps settle into a quiet receipt.",
  subtitleSteadyClosure:
    "{finished} finished items across {days} recorded days.",
  subtitleSharedRooms: "{meetings} meetings paired with {notes} Pocket Notes.",
  subtitleMarginNotes: "{notes} Pocket Notes gathered over {days} days.",
  subtitleDefault: "{total} fragments distilled from {days} recorded days.",
  undercurrentWeeklyTitle: "{weekday} carries the densest trace",
  undercurrentWeeklyHypothesis:
    "Across {days} recorded days, {weekday} holds the largest share of your notes and finished items. Worth leaving one quiet block on that day.",
  undercurrentWeeklyEvidence:
    "{percent}% of trailing entries landed on {weekday} across {days} evidence days.",
  undercurrentNotesTitle: "Short notes cluster near finished work",
  undercurrentNotesHypothesis:
    "Days with brief Pocket Notes often overlap with completed tasks. Keeping notes short before wrapping up may make handoffs lighter.",
  undercurrentNotesEvidence:
    "{notes} Pocket Notes alongside {finished} finished items in the latest stub window.",
  sampleHighlight1:
    "Trimmed one recurring checklist down to three quiet morning steps.",
  sampleHighlight2:
    "Wrapped [title] review early and parked open follow-ups for next week.",
  sampleHighlight3: "Closed [ref] after writing a two-line note in [path].",
  sampleFlippedNote:
    "Example back-of-stub reflection. Press stamp to compile your own month.",
  weekdaySunday: "Sunday",
  weekdayMonday: "Monday",
  weekdayTuesday: "Tuesday",
  weekdayWednesday: "Wednesday",
  weekdayThursday: "Thursday",
  weekdayFriday: "Friday",
  weekdaySaturday: "Saturday",
});
