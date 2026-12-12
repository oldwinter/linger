import { defineMessages } from "@/i18n/messages";

export const replayMessages = defineMessages("instantReplay", {
  title: "Instant Replay",
  accepted: "Host accepted the message",
  not_sent: "Not accepted. Connection failed before sending. No queue entry.",
  rejected: "Host rejected the send. No queue entry.",
  queue_requested: "Queue write requested. Storage unconfirmed.",
  unconfirmed: "Acceptance unknown. Check the Room before retrying.",
  control: "Control \u00b7 Accepted before disconnect",
  projection:
    "Replays the same observed rows in an isolated store. No network delivery or retry is run.",
  noInput:
    "No observed rows to project. This run cannot verify a delivery fix.",
  prepare: "Prepare local repair request",
  review:
    "Send only event times, types, aliases and the expected count to a local self-evolution folder you choose. The case will remain there after clearing. No message, account data or external submission.",
  submit: "Confirm and choose local inbox",
  cancel: "Cancel",
  waiting: "Saved locally. Waiting for the local intake runner.",
  staged: "Local intake validated the request. No external issue created.",
  runnerFailed:
    "Intake or candidate failed. Check the local runner and try again.",
  unavailable:
    "Local folder access unavailable. Use the Android export and open the candidate result manually.",
  runnerHelp:
    "Use the exchange folder of the local instant-replay intake runner. Only matching results load automatically.",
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
  passes:
    "Candidate meets the projection count only. Delivery was not re-tested.",
  fails: "Candidate misses the expected count in this projection.",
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
