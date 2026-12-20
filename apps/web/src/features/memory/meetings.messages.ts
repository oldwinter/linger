import { defineMessages } from "@/i18n/messages";

/** The Library Meetings tab and the page of one meeting. */
export const meetingsMessages = defineMessages("meetings", {
  // How a meeting and its start are named everywhere.
  whenFormat: "{day}, {time}",
  meetingNamed: "Meeting {when}",
  meetingHeading: "Meeting · {when}",

  // The Meetings tab: range, month strip and list.
  range: "Meeting range",
  rangeToday: "Today",
  rangeWeek: "Past 7 days",
  rangeAll: "All meetings",
  shapeOfToday: "Shape of today",
  weekInMemory: "The week in memory",
  upNext: "Up next",
  couldNotLoad: "Meetings could not be loaded.",
  calendar: "Meeting calendar",
  previousMonth: "Previous month",
  nextMonth: "Next month",
  dayCount: {
    one: "{date}: {count} meeting",
    other: "{date}: {count} meetings",
  },
  dayCountTip: {
    one: "{date} · {count} meeting",
    other: "{date} · {count} meetings",
  },
  today: "Today",
  search: "Search meetings",
  searchPlaceholder: "Search by title, date, or time",
  clearSearch: "Clear search",
  meetingsOn: "Meetings on {date}",
  summary: "Summary",
  actionsFor: "Actions for {name}",
  deleteMeeting: "Delete meeting",
  noMatch: "No meetings match “{query}”.",
  noneToday: "No meetings today.",
  noneThisWeek: "No meetings in the past 7 days.",
  noneYet: "No meetings yet.",

  // Deleting a meeting from the reader's own Meetings.
  deleteBody:
    "<strong>{name}</strong> will no longer show in your Meetings. Others who can see it keep it.",
  couldNotDelete: "Couldn’t delete the meeting. Try again.",

  // The page of one meeting.
  pageTitle: "Meetings",
  openOwnedByMe: "Open Owned by Me",
  tableOfContents: "Table of contents",
  content: "Meeting content",
  loadingMeeting: "Loading meeting...",
  unavailable: "Meeting is unavailable.",
  retryMeeting: "Retry meeting",
  meeting: "Meeting",
  readOnly: "Read only",
  views: "Meeting views",
  transcript: "Transcript",
  downloadSummary: "Download summary",
  meetingSummary: "Meeting summary",
  summaryDocument: "Meeting summary document",
  summaryPending:
    "The summary is still being written. The transcript is ready now.",
  fileUnavailable: "File unavailable.",
  fileNotFound: "File is unavailable or has been removed.",
  recordingNotFound: "Recording file is unavailable or has been removed.",
  recordingUnavailable: "Recording file is unavailable.",
  downloadFailed: "Download failed.",
  downloadFile: "Download {filename}",
  downloadRecording: "Download recording",
  downloadTranscript: "Download transcript",
  loadingRecording: "Loading recording…",
  loadingTranscript: "Loading transcript…",
  previewUnavailable: "Preview unavailable. Download the recording to open it.",
  previewUnavailableListen: "Preview unavailable · download to listen",
  searchTranscript: "Search transcript",
  clearTranscriptSearch: "Clear transcript search",
  previousMatch: "Previous match",
  nextMatch: "Next match",
  noMatches: "No matches",
  matchCount: { one: "{count} match", other: "{count} matches" },
  matchPosition: "{current} of {count}",

  // The summary as the reader presents it.
  overview: "Meeting overview",
  topics: "Topics",
  keywords: "Keywords",
  outcomeDecision: "Decision",
  outcomeCompleted: "Completed",
  outcomeAction: "Action",

  // The recording player.
  recording: "Meeting recording",
  playRecording: "Play recording",
  pauseRecording: "Pause recording",
  cannotPlay: "This browser cannot play it; download instead.",
  seekRecording: "Seek recording",
  playbackPosition: "{current} of {total}",

  // Meeting reader actions.
  meetingActions: "Meeting actions",
  meetingAiFollowUps: "AI follow-ups",
  meetingSaveAndDownloadSection: "Save & download",
  hideThisMeeting: "Hide this meeting record",
  hideThisMeetingDescription:
    "Removes from your Meetings list; others keep access",
  askAnotherMe: "Ask Another Me",
  askRecording: "Ask the recording",
  leaveRecording: "Leave the recording",
  keepAsPage: "Keep as a page",
  turnTodosIntoReminders: "Turn to-dos into reminders",
  tellThisStory: "Tell this story",
  carryDecision: "Carry a decision",

  // Copy, share, and calendar jump on the meeting page.
  jumpToToday: "Jump to today",
  partYouWouldTellSentence: "The part you would tell.",
  copyLink: "Copy link",
  copyFailed: "Copy failed",
  copySummary: "Copy summary",
  copyThisPart: "Copy this part",
  copyTranscript: "Copy transcript",
  copyFailedSelectActions:
    "Copy failed. Select the actions and copy them yourself.",
  sendToRoom: "Send to Room",
  loadingRooms: "Loading Rooms…",
  roomsUnavailable: "Rooms are unavailable.",
  noRoomsAvailable: "No Rooms available.",
  sentToRoom: "Sent to {room}.",
  meetingCouldNotBeSent: "The meeting could not be sent to the Room.",

  // Player edges, pace, speed, and the carry-bar that stays after leaving.
  startFromTheBeginning: "Start from the beginning",
  stopThePace: "Stop the pace",
  hearThePaceTheySpoke: "Hear the pace they spoke",
  hearingThePaceTheySpoke: "Hearing the pace they spoke",
  playbackSpeed: "Playback speed, {rate}",
  speedUnavailable: "Speed unavailable",
  stopTheOpenAndTheClose: "Stop the open and the close",
  hearTheOpenAndTheClose: "Hear the open and the close",
  hearingTheOpenAndTheClose: "Hearing the open and the close",
  meetingStillPlaying: "Meeting still playing",

  // Session overview: what was said, Track, speakers, and live recording.
  playTopicFrom: "Play {title} from {time}",
  hideWhatWasSaid: "Hide what was said",
  whatWasSaid: "What was said",
  readingTheRecording: "Reading the recording.",
  nothingFromTheRecordingBeginsInThisStretch:
    "Nothing from the recording begins in this stretch.",
  recordingCouldNotBeRead: "The recording could not be read.",
  trackAction: "Track action: {text}",
  track: "Track",
  whosePart: "Whose part",
  everyone: "Everyone",
  speakersPart: "{speaker}'s part",
  recordingNow: "Recording now",

  // List-load fallback on the meeting page (singular unavailable already exists).
  meetingsUnavailable: "Meetings are unavailable.",
  meetingNotFound: "Meeting not found",
  meetingNotFoundDescription:
    "This meeting may have been deleted or is no longer available.",
  backToMeetings: "Back to Meetings",
  copyActions: "Copy actions",
  outcomesProgress: "{done} of {total} done",
  resumedAt: "Resumed at {position} / {duration}",
  ranTogether:
    "{later} began {minutes} after {earlier}, while it was still underway.",
  secondsCount: { one: "{count} second", other: "{count} seconds" },
  minutesCount: { one: "{count} minute", other: "{count} minutes" },
  hoursCount: { one: "{count} hour", other: "{count} hours" },
  speakerSpokeFor: "{speaker} spoke for {duration}.",
  roomQuietFor: "The room was quiet for {duration}.",
  quiet: "Quiet",
  minutesPassed: {
    one: "{count} minute passed",
    other: "{count} minutes passed",
  },
  hoursPassed: {
    one: "{count} hour passed",
    other: "{count} hours passed",
  },
});
