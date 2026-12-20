import { defineMessages } from "@/i18n/messages";

export const commitmentMessages = defineMessages("commitments", {
  title: "Commitments",
  privacy:
    "Only selected excerpts go to the host’s local model. This browser keeps records and quotes until sign-out. No automatic tasks or reminders.",
  find: "Find commitments",
  review: "Review",
  mine: "My commitments",
  waiting: "Waiting for replies",
  archive: "Archive",
  emptyReview:
    "Choose a chat or meeting to find promises. You can also start from a single quote without a model.",
  emptyMine:
    "Confirm your own commitments to track them here or turn them into tasks.",
  emptyWaiting:
    "Track others’ promises here and attach their replies when they arrive.",
  emptyArchive: "Completed and ignored commitments will appear here.",
  storageFailed:
    "Couldn’t read your local records. Reopen this view after checking browser storage.",
  saveFailed:
    "Changes haven’t been saved. Check available space, or retry saving to merge changes from another window.",
  retrySave: "Retry saving",
  chats: "Chats",
  meetings: "Meetings",
  selection:
    "Choose up to 32 messages or transcript lines across sources. Scan runs in batches. Select one to add it manually.",
  noSources: "No available sources.",
  noLines: "No readable messages or timed transcript lines here.",
  readFailed: "Couldn’t read this source. Try again or choose another.",
  more: "Load more",
  selectPage: "Select visible lines",
  clear: "Clear selection",
  scan: "Scan locally ({count})",
  manual: "Add manually",
  tooLong:
    "For excerpts over 3,000 characters, select one and add it manually.",
  scanFailed:
    "Couldn’t finish the local scan. Retry with fewer excerpts or add one manually.",
  none: "No firm commitments found. You can still add a quote manually.",
  count: "Selected ({count})",
  otherSource: "Choose another source",
  scanning: "Scanning locally…",
  unknown: "Unidentified speaker",
  owner: "Who promised?",
  action: "What was promised?",
  due: "Due date",
  unclear: "Unclear deadline. Check the quote or leave the date blank.",
  noDate: "No due date",
  confirm: "Confirm",
  ignore: "Ignore",
  merge: "Merge into…",
  mergeHint: "Keep the selected record’s details and add this quote.",
  mentions: "Original quotes ({count})",
  done: "Settled",
  ignored: "Ignored",
  restore: "Restore",
  forget: "Forget local copy",
  confirmForget:
    "Delete this local record and its quotes? Linked tasks stay unchanged.",
  settle: "Mark settled",
  task: "Create linked task",
  openTask: "Open task",
  taskDue: "Due on {date}",
  link: "Link a reply",
  replyHint:
    "Choose a later message from the person who promised. Check the sender if the speaker was unnamed or corrected.",
  noReply: "No matching later messages on this page.",
  unlink: "Unlink reply",
  suggest: "Does this reply fulfill the promise?",
  found:
    "Review the suggestions. Repeated mentions appear with the original record.",
  origin: "{speaker} · {time}",
  lane: "Track under",
  page: "Page {page}",
  next: "Next",
  previous: "Previous",
  record: "{owner} · {action}",
});
