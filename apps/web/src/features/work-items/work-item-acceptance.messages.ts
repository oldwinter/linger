import { defineMessages } from "@/i18n/messages";

export const acceptanceMessages = defineMessages("workItemAcceptance", {
  accept: "Accept delivery",
  accepted: "Accepted",
  add: "Add criterion",
  added: "Added",
  bind: "Link evidence",
  blocked: "Finish the open tasks, decisions or running work before accepting.",
  changed:
    "The checklist, work item or evidence has changed. Refresh before trying again.",
  check: "Check report",
  choose: "Select a source",
  comment: "Comment",
  confirmAccept: "Accept and complete",
  confirmPass: "Confirm pass",
  confirmRework: "Confirm rework",
  copy: "Copy criteria",
  deliverable: "Deliverable",
  denied:
    "Only the creator or the creator assistant’s owner can review this delivery.",
  document: "Document",
  editHint:
    "Editing clears the current decision and evidence. History is kept.",
  edited: "Edited",
  empty: "No acceptance checklist was set.",
  heading: "Acceptance checklist",
  history: "Review history",
  intro:
    "Agree on one outcome per line. Adding the first one requires your confirmation to complete this work item.",
  label: "Expected outcome",
  linked: "Evidence linked",
  missing: "Needs work",
  noAgent: "Rework requires one active, originally assigned assistant you own.",
  noEvidence:
    "Add a comment, a document or a deliverable to this item or its rework task, then refresh.",
  note: "What needs to change?",
  openDocument: "Open document",
  openEvidence: "Inspect evidence",
  openRework: "Open rework task",
  pass: "Mark as passed",
  passQuestion: "Have you checked the linked evidence for this outcome?",
  passed: "Passed",
  pending: "To review",
  progress: "{passed} of {total} passed",
  refresh: "Refresh evidence",
  removeQuestion:
    "Remove this criterion from the current review? Its history will be kept.",
  removed: "Removed",
  replace: "Replace evidence",
  requested: "Rework requested",
  required:
    "Open the acceptance checklist in work item details to review and confirm delivery.",
  reviewAccept:
    "Accept all reviewed outcomes and mark this work item complete?",
  reviewRework:
    "Assign these gaps to {agent} as one linked task? Only the listed criteria and notes will be shared. No run starts automatically.",
  rework: "Request rework",
  source: "#{number} · {kind} · {label}",
  unavailable:
    "This source changed or is no longer available. Link current evidence to review it again.",
  waiting:
    "Review the new evidence when it arrives. Complete the rework task before final acceptance.",
});
