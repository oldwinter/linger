import { defineMessages } from "@/i18n/messages";

/**
 * Lazy messages for the Memory timeline hub (Day, Day shape, Week) and
 * meeting companion subpages (Up next, Carry decision, Story, Reminders, Ask, Keep).
 */
export const memorySubpagesMessages = defineMessages("memorySubpages", {
  // Memory timeline hub tabs.
  timelineViews: "Memory timeline views",
  tabDay: "Day",
  tabDayShape: "Day shape",
  tabWeek: "Week",
  tabChanged: "Changed",
  tabUpNext: "Up next",

  // Shared navigation & status labels.
  backToLibrary: "Back to Library",
  backToMeetings: "Back to meetings",
  backToMeeting: "Back to the meeting",
  backToNamed: "Back to {name}",
  daysNav: "Days",
  previousDay: "Previous day",
  nextDay: "Next day",
  today: "Today",
  thisDay: "This day",
  shapeOfToday: "Shape of today",
  shapeOfThisDay: "Shape of this day",
  meetingNamed: "Meeting {when}",
  meetingHeading: "Meeting · {when}",
  meetingFallback: "Meeting",
  thisMeetingFallback: "this meeting",
  loadingMeeting: "Loading the meeting.",
  loadingThisMeeting: "Loading this meeting...",
  meetingLoadFailed: "Could not load this meeting.",
  meetingCouldNotOpen: "This meeting could not be opened.",
  meetingNotInLibrary: "This meeting is not in your library.",
  meetingsLoadFailed: "Meetings could not be loaded.",

  // Day review page (Memory Timeline Hub).
  pocket: "Pocket",
  pocketEditable: "Editable today",
  pocketReadOnly: "Read only",
  loadingPocket: "Loading Pocket…",
  pocketLoadFailed: "Pocket could not be loaded.",
  nothingInPocket: "Nothing was kept in Pocket.",
  todayPocketLabel: "Today's Pocket Note",
  todayPocketPlaceholder: "Jot anything down. Tomorrow starts a fresh page.",
  saveToPocket: "Save to Pocket",

  pocketSaved: "Saved. Another Me reads this into memory.",
  pocketNotSaved: "Pocket was not saved.",
  pocketConflictTitle: "Today's Pocket Note was updated elsewhere.",
  pocketConflictBody:
    "Reload the latest version or overwrite it with your edits.",
  pocketConflictServerVersion: "Latest saved version",
  pocketConflictEmptyServer: "(Cleared on server)",
  pocketConflictReload: "Reload latest",
  pocketConflictOverwrite: "Overwrite",
  discardUnsavedPocketTitle: "Discard unsaved changes?",
  discardUnsavedPocketDescription:
    "Your unsaved edits to today's Pocket Note will be lost.",
  keepEditing: "Keep editing",
  discardChanges: "Discard changes",
  meetings: "Meetings",
  loadingMeetings: "Loading meetings…",
  noMeetings: "No meetings.",
  dailyReport: "Daily report",
  reportReady: "Ready",
  reportPending: "Not written",
  loadingReport: "Loading the report…",
  reportLoadFailed: "The report could not be loaded.",
  reportWrittenFallback: "Another Me wrote this day.",
  openOnTimeline: "Open in Knowledge Graph",
  reportNotWritten: "Another Me has not written this day.",

  // Day shape page.
  dayShapeTitle: "Shape of {day}",
  dayShapeTitleToday: "Shape of {day} · Today",
  dayShapeSubtitle:
    "Open stretches and the meetings that sit in them. The hours run from 08:00 through 19:00, and widen when a meeting falls outside.",
  loadingDay: "Loading the day.",
  openHours: { one: "{count} hour", other: "{count} hours" },
  openMinutes: { one: "{count} min", other: "{count} min" },
  openStretch: "{duration} open",
  dayIsOpen: "The day is open.",
  oneMeetingDay: "One meeting, at {time}. The rest of the day is open.",
  meetingsSitClose: "{count} meetings. They sit close together.",
  meetingsLongestOpen:
    "{count} meetings. The longest open stretch is {duration}, from {from} to {to}.",

  // Week memory page.
  whatChangedThisWeek: "What changed this week",
  weekMemoryTitle: "The week in memory",
  weekMemorySubtitle:
    "{from} through {to}. Meetings, dailies, and notes from the whole week.",
  loadingWeek: "Loading the week.",
  weekLoadFailed: "The week could not be loaded.",
  daysWithMemory: "Days with memory",
  weekStillOpen: "This week is still open. No meetings, dailies, or notes yet.",
  weekNoMeetings: "No meetings.",
  weekMetOnce: "You met once, on {day}.",
  weekMetTimes: "You met {count} times.",
  weekFullestDay: {
    one: "{day} was the fullest, with {count} meeting.",
    other: "{day} was the fullest, with {count} meetings.",
  },
  weekNoDaily: "No daily was written.",
  weekDailyDays: {
    one: "A daily was written on {count} day.",
    other: "A daily was written on {count} days.",
  },
  weekNoNotes: "No notes were kept.",
  weekNoteDays: {
    one: "You kept a note on {count} day.",
    other: "You kept a note on {count} days.",
  },
  weekDayMeetingCount: { one: "{count} meeting", other: "{count} meetings" },
  weekDayDaily: "a daily",
  weekDayNote: "a note",

  // Up next page.
  upNextTitle: "Up next",
  upNextSubtitle: "The meeting that is closest, counted down while you watch.",
  checkingClock: "Checking the clock.",
  clockLoadFailed: "The clock could not be read.",
  openThisMeeting: "Open this meeting",
  startsNow: "It starts now.",
  startsInDuration: "It starts in {duration}.",
  countdownHours: { one: "{count} hour", other: "{count} hours" },
  countdownMinutes: { one: "{count} minute", other: "{count} minutes" },
  clockClear: "The clock is clear.",
  noMeetingComingUp: "No meeting is coming up.",
  startedAWhileAgo: "It started a little while ago.",
  meetingUnderway: "{label} is underway.",
  meetingClose: "{label} is close.",
  meetingNext: "{label} is next.",
  upcomingScheduleHeading: "Upcoming schedule",
  upcomingScheduleLocation: "Location: {location}",

  // Carry a decision page.
  carryTitle: "Carry a decision",
  carrySubtitle:
    "Send one decision from {meeting} into a room. The meeting stays as it is.",
  sentToRoom: "Sent to {room}. That room now has the decision.",
  noDecisionToCarry: "This meeting has no decision to carry.",
  noRoomToReceive: "There is no room to receive it.",
  whichDecision: "Which decision",
  whichRoom: "Which room",
  roomDidNotReceive: "The room did not receive it.",
  sending: "Sending",
  sendItThere: "Send it there",
  openRoom: "Open {room}",

  // Tell this story page.
  tellStoryTitle: "Tell this story",
  tellStorySubtitle:
    "{meeting}. The lines you could say out loud, then the one you would actually tell.",
  noStoryYet: "This meeting does not have a story to tell yet.",
  partYouWouldTell: "The part you would tell",
  meetingStoryLabel: "Meeting story",
  thisIsPartIWouldTell: "This is the part I would tell",
  storyBeatScene: "You talked about {text}.",
  storyBeatFinished: "You finished: {text}",
  storyBeatOpen: "Still open: {text}",
  storyBeatDecision: "You decided: {text}",

  // Turn to-dos into reminders page.
  remindersTitle: "Turn to-dos into reminders",
  remindersSubtitle:
    "Each to-do becomes a reminder in your chat with Another Me. The meeting stays as it is.",
  chooseTimeError: "Choose a time for each to-do.",
  createReminderFailed: "Could not create the reminder.",
  noTodosToRemind: "This meeting has no to-dos to remind you about.",
  skipped: "Skipped.",
  reminderSetFor: "Reminder set for {when}.",
  remindMe: "Remind me",
  skipTodo: "Skip {todo}",
  skip: "Skip",
  anotherMeNotSetUp:
    "Another Me is not set up, so these to-dos cannot become reminders yet.",
  anotherMeWillRemind: {
    one: "Another Me will remind you.",
    other: "Another Me will remind you about {count} to-dos.",
  },
  creatingReminders: "Creating reminders",
  createReminders: "Create reminders",
  reminderInstructionTemplate: "From {meeting}, remind me:\n\n{text}",

  // Ask the recording page.
  askTitle: "Ask the recording",
  askSubtitle:
    "Ask something the recording can answer. The answer stays with this meeting.",
  loadingQuestions: "Loading saved questions...",
  questionsLoadFailed: "Could not load saved questions.",
  nothingAskedYet: "Nothing has been asked of this recording yet.",
  whatDoYouWantToKnow: "What do you want to know?",
  questionFailed: "That question did not go through.",
  taskRequestNotSent:
    "This page keeps answers from the recording. That question was a request for Another Me, and it was not sent.",

  // Keep this meeting page.
  keepTitle: "Keep this meeting",
  keepSubtitle:
    "These words become a page in your library. The meeting stays as it is, and you can keep writing the page.",
  pageName: "Page name",
  keepThisPage: "Keep this page",
  pageCouldNotBeKept: "The page could not be kept.",
  summaryNotWrittenYet:
    "The summary is not written yet, so there is nothing to keep as a page.",
});
