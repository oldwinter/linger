import { defineMessages } from "@/i18n/messages";

export const taskBudgetMessages = defineMessages("taskBudget", {
  title: "Usage budget",
  unlimited: "No limit",
  paused: "Paused at budget limit",
  ended: "Budget ended",
  warning: "20% or less left. New turns will pause at the limit.",
  exhausted: "Limit reached. New turns are blocked until you add more.",
  progress: "{used} of {limit} tokens used · {left} left",
  duration: "{used} of {limit} seconds used · {left} left",
  rule: "Includes earlier runs and linked subtasks you own. Parallel runs each count toward the total.",
  boundary:
    "The limit applies before each new turn. Turns already dispatched can finish and exceed it.",
  tokens: "Tokens",
  seconds: "Seconds",
  share: "Include other tasks delegated in this Room",
  permanent:
    "Selected tasks and their subtasks will share this limit permanently.",
  root: "Main task #{number}",
  child: "Subtask #{number}",
  measured: "{tokens} tokens · {seconds} s",
  inFlight: "Runs in flight: {count}. Final usage may arrive later.",
  estimate: "Estimated input: {tokens} tokens, excluded from usage.",
  missing:
    "Runs without token reports: {count}. Their tokens are unknown and excluded.",
  waiting: "Tasks waiting to resume: {count}",
  total: "Total limit",
  extra: "Amount to add",
  invalid: "Enter a positive whole number within the allowed range.",
  set: "Set budget",
  add: "Add budget",
  resume: "Add and resume",
  short: "Add at least {amount} to resume saved turns.",
  end: "End tasks",
  confirm:
    "End this budget and stop active tasks? Pending turns will be canceled. This budget cannot be reopened.",
  stop: "End and stop",
  cancel: "Cancel",
  retry: "Retry",
  loadFailed: "Could not load the budget.",
  saveFailed: "Could not save the budget.",
});
