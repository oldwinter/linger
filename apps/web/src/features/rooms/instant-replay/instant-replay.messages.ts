import { defineMessages } from "@/i18n/messages";

export const replayMessages = defineMessages("instantReplay", {
  title: "Instant Replay",
  hint: "In the Android test Room, open Instant Replay and save a case. Choose it here on your own linked message. Local only. Cleared after five minutes or on close.",
  caseFile: "Open Android case",
  receiptFile: "Open candidate result",
  invalidCase:
    "Invalid case or different message. Choose the original case here, or try the linked message.",
  invalidRun:
    "Candidate failed validation. Choose the result for this exact case.",
  close: "Close and clear",
  baseline: "Android baseline",
  candidate: "Candidate",
  imported: "Imported run · {version} · {time}",
  controlled: "Controlled test sample",
  pending: "Candidate not run or no result loaded.",
  missing:
    "No receipt observed. This message is context only. Duplicate not reproduced.",
  single: "One message. Duplicate not reproduced.",
  multiple: "Multiple rows. Check whether another device also sent a message.",
  passes: "Candidate meets the expectation for this case.",
  fails: "Candidate misses the expectation.",
  expect: "Expected one message",
  rows: "Visible messages · {count}",
  offline: "Offline",
  send: "Send once",
  online: "Reconnect",
  seen: "Observed message {ref}",
  play: "Play",
  pause: "Pause",
  next: "Next frame",
  previous: "Previous frame",
  position: "Frame {index} of {total} · +{ms} ms",
  seek: "Synchronized replay position",
});
