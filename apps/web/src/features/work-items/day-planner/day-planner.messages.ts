import { defineMessages } from "@/i18n/messages";
export const dayPlannerMessages = defineMessages("dayPlanner", {
  open: "Plan my day",
  title: "Day planner",
  subtitle: "Times in {zone}. Only confirmed tasks are saved on this device.",
  date: "Date",
  from: "Start",
  until: "Finish",
  lunch: "Lunch break",
  pause: "Break starts",
  resume: "Back at",
  calendar: "Busy times",
  file: "Import ICS",
  replace: "Replace ICS",
  google: "Google Calendar",
  clear: "Remove calendar",
  local: "Use working hours only, or choose a calendar.",
  primary: "Read busy times from the primary calendar only.",
  noGoogle: "No active Google Calendar connection. Use ICS or connect in Apps.",
  calendarError: "Could not verify calendar access. Retry or use an ICS file.",
  fileError:
    "Could not read this calendar. Choose a valid ICS file up to 2 MB and check its time zones and recurrence rules.",
  tasks: "Selected tasks",
  minutes: "Minutes",
  deadline: "Due by",
  estimateFor: "Minutes for {title}",
  deadlineFor: "Due time for {title}",
  plan: "Saved schedule",
  estimate: "{minutes} min planned · {available} min before meetings",
  draft: "Draft schedule",
  summary: "{placed} of {total} scheduled \u00b7 {minutes} min free",
  guide:
    "Set estimates and optional deadlines, then generate a draft. Each task needs one continuous slot.",
  drag: "Drag a task to a free slot or edit its start time. Lock it to keep its place.",
  empty: "No more working time today. Extend your hours or choose another day.",
  busy: "Busy",
  free: "Free \u00b7 {minutes} min",
  lock: "Lock {title}",
  unlock: "Unlock {title}",
  move: "Start time for {title}",
  invalidMove:
    "That time is unavailable or past the deadline. Try another free slot.",
  invalid:
    "Choose valid working hours, break times and estimates of 1\u20131,440 minutes.",
  conflict:
    "This time conflicts with the calendar or working hours. Unlock and replan.",
  unscheduled: "Could not fit",
  beforeDeadline:
    "No slot of {minutes} min before the deadline. Try a later deadline.",
  fragmented: "Free time is split. This needs {minutes} uninterrupted minutes.",
  noRoom:
    "Not enough time for {minutes} min. Extend your hours or shorten the task.",
  generate: "Generate draft",
  replan: "Replan",
  cancel: "Cancel",
  save: "Confirm & save",
  export: "Export ICS",
  saved: "Saved locally \u00b7 {date}",
  load: "Open saved plan \u00b7 {date}",
  forget: "Delete saved plan",
  forgetConfirm:
    "Delete this device\u2019s saved plan? Your tasks and calendar will stay unchanged.",
  unavailable:
    "Show all the saved tasks in the active list to reopen this plan.",
  restored: "Saved times only. Choose a calendar again before replanning.",
  storageError:
    "Could not update the local plan. Check browser storage and try again.",
  downloadError: "Could not export. Check download permissions and retry.",
  changed: "Availability changed. Review the new draft before saving.",
  pending: "Checking availability\u2026",
  replacePlan:
    "Saving replaces the last plan on this device. Nothing is added to a calendar.",
  privacy: "No changes to tasks or external calendars.",
});
