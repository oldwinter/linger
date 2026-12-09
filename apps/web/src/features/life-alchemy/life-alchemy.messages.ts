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

  // Sunday Folding Zine & 4-2-6 Breathing Ink Doodle (#11)
  sundayZineRegionLabel: "Sunday Zine and breathing ink doodle",
  sundayZineKicker: "Sunday Zine",
  sundayZineEngineBadge: "Local-first · z-image-turbo",
  sundayZineHeading: "Sunday Zine",
  sundayZineSubtitle:
    "Keep one quiet micro-moment in 15 seconds, pause through a 4-2-6 breath, and fold the week onto one A4 sheet.",
  sundayZineLoading: "Preparing Sunday Zine…",
  sundayZinePrintA4: "Print A4 sheet",
  sundayZineCopyCommand: "Copy Skill prompt",
  sundayZineCommandCopied: "Copied the local sunday-folding-zine Skill prompt.",
  sundayZineCommandFallback:
    "Copy the local Skill prompt shown below and send it to Another Me.",
  sundayZineCaptureLabel: "15-second micro-moment",
  sundayZineCapturePlaceholder:
    "One small scene from today, like rain ticking on the kettle…",
  sundayZineVoiceStart: "15s voice",
  sundayZineVoiceStop: "Stop ({current}/{total}s)",
  sundayZineVoiceTranscribing: "Transcribing…",
  sundayZineVoiceDenied:
    "Microphone access was declined. You can type a line directly and keep everything local.",
  sundayZineVoiceEngineUnavailable:
    "Local speech transcription is offline. Type a short line instead — audio is never sent to the cloud.",
  sundayZineVoiceEmpty:
    "No spoken words were detected. Try once more or jot a single line.",
  sundayZineVoiceUnsupported:
    "Local voice recording is not available in this browser. Type a short line to queue locally.",
  sundayZineFoldAction: "Keep locally",
  sundayZineLocalPrivacyHint:
    "Saved strictly on this device. Zero cloud image, video, or voice fallback. Secrets and keys are blocked locally.",
  sundayZineQueuedNotice: "Saved locally and queued for a local ink doodle.",
  sundayZineRitualKicker: "Breathing ink reveal",
  sundayZineQueueBadge: "Queued for local ink doodle",
  sundayZinePhaseInhale: "Inhale slowly · 4 seconds",
  sundayZinePhaseHold: "Hold gently · 2 seconds",
  sundayZinePhaseExhale: "Exhale smoothly · 6 seconds",
  sundayZinePhaseSettled: "Ink settled · ready for Sunday",
  sundayZineBreathingCadence:
    "4-2-6 breathing rhythm · matches z-image-turbo (~12s local coexist)",
  sundayZineReducedMotionHint:
    "Reduced motion is active · shown in settled stillness",
  sundayZineContinueBackground: "Continue in background",
  sundayZineBackgroundNotice:
    "Continuing quietly in the background. Your micro-moment stays saved locally.",
  sundayZineQueueHeading: "Saved for this Sunday",
  sundayZineQueueCount: "{count} local moments",
  sundayZineRemoveMoment: "Remove",
  sundayZinePreviewHeading: "Single-sheet A4 8-page imposition",
  sundayZinePreviewSampleMeta:
    "Sample preview · zero personal data · top row prints inverted 180°",
  sundayZinePreviewReadyMeta:
    "{count} moments placed · open pages stay quiet dotted margins",
  sundayZineHidePreview: "Hide sheet",
  sundayZineShowPreview: "Preview A4 sheet",
  sundayZineSheetAria:
    "Single-sheet A4 landscape 8-page origami Zine imposition",
  sundayZineCenterSlitLabel: "Cut center slit",
  sundayZineFrontTag: "Front",
  sundayZineBackTag: "Back",
  sundayZineInvertedHint: "Prints 180° inverted",
  sundayZineCoverSubtitle: "Folded from one sheet of A4 paper.",
  sundayZineBackTitle: "Colophon",
  sundayZineBackColophon:
    "Compiled locally in LingerX. Zero cloud upload, zero streaks.",
  sundayZineQuietMarginTitle: "Quiet margin",
  sundayZineQuietMarginCaption:
    "Unfilled panels stay calm dotted paper for handwritten pen notes.",
  sundayZineSample1Title: "Steam above the teacup",
  sundayZineSample1Caption:
    "Left the mug on the windowsill while morning light crossed the desk.",
  sundayZineSample2Title: "Rain along the glass",
  sundayZineSample2Caption:
    "Watched two raindrops race down the pane before starting the afternoon.",
  sundayZineSample3Title: "Warm desk lamp",
  sundayZineSample3Caption:
    "Closed the last tab early and left one quiet line in the margin.",
  sundayZineFoldGuideHeading: "4-step origami folding guide",
  sundayZineFoldGuideSub: "1 sheet A4 landscape · 1 cut · zero staples",
  sundayZineFoldStep1Title: "Fold lengthwise",
  sundayZineFoldStep1Body:
    "Fold the A4 sheet in half along the long center crease with ink facing out, then unfold.",
  sundayZineFoldStep2Title: "Crease four columns",
  sundayZineFoldStep2Body:
    "Fold widthwise in half, then fold each side to the center to form eight equal panels.",
  sundayZineFoldStep3Title: "Cut the center slit",
  sundayZineFoldStep3Body:
    "Fold in half widthwise and cut strictly along the dashed center slit between the inner panels.",
  sundayZineFoldStep4Title: "Open diamond and fold",
  sundayZineFoldStep4Body:
    "Refold lengthwise, push both ends inward so the slit opens into a diamond, and fold with P1 on front.",
  sundayZineLivingCoverNote:
    "Run the sunday-folding-zine Skill locally for ReportLab PDF export, mflux z-image-turbo ink doodles, or an optional Sunday background wan2.1-t2v-1.3b living cover.",
});
