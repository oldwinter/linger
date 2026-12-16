import { defineMessages } from "@/i18n/messages";

/**
 * Lazy-loaded copy for the proactive crew suggestion card inside Another Me's
 * direct chat and the crew preference toggle inside Settings › My Rules.
 */
export const crewProactiveMessages = defineMessages("crewProactive", {
  proactiveCardRegion: "Another Me crew suggestion",
  proactiveBadge: "Crew suggestion",
  reviewBadge: "Crew follow-up",
  reviewHeadline: {
    one: "Check how {count} recent “{template}” change is working",
    other: "Check how {count} recent “{template}” changes are working",
  },
  reviewHeadlineFallback:
    "Check how your recent “{template}” adjustment is working",
  reviewDetailWithTasks: {
    one: "{count} comparable task completed since this update. Open to review before/after metrics and the original record.",
    other:
      "{count} comparable tasks completed since this update. Open to review before/after metrics and the original record.",
  },
  reviewDetailFallback:
    "Open to review before/after metrics, feedback, and the original record.",
  reviewTemplateByPurpose: "By purpose",
  reviewTemplateExpertPanel: "Specialist team",
  reviewTemplateLifeAssistant: "Daily life",
  reviewTemplateLifeWheel: "Life wheel · 8 areas",
  reviewTemplateMixed: "Combined setup",
  takeALook: "Take a look",
  reviewNow: "Review results",
  notNow: "Not now",
  dontSuggestAgain: "Don't suggest again",
  snoozing: "Pausing suggestion…",
  optingOut: "Turning off suggestions…",
  preferenceActionFailed:
    "Could not save that choice. Check your connection and try again.",
  myRulesCrewHeading: "Crew suggestions",
  myRulesCrewDescription:
    "Let Another Me occasionally suggest calmer helper groupings and roles in your private chat when real task patterns repeat.",
  myRulesCrewEnabled: "Proactive crew suggestions are on",
  myRulesCrewDisabled: "Proactive crew suggestions are paused",
  myRulesCrewTurnOn: "Turn on suggestions",
  myRulesCrewTurnOff: "Pause suggestions",
  myRulesCrewOpenNow: "Organize my crew",
  myRulesCrewSavedOn: "Proactive crew suggestions are turned back on.",
  myRulesCrewSavedOff:
    "Proactive crew suggestions are off. You can still organize your crew manually anytime.",
  myRulesCrewSaveFailed:
    "Could not update crew suggestion preference. Try again.",

  // Layered data-scope disclosure (shared across pre-diagnosis & My Rules settings)
  dataScopeSummaryDiagnose:
    "Selected areas narrow recommendations, while diagnosis still sees your helpers, groups, scenarios, and structured usage records across areas (which may include task titles, goals, feedback, and pause reasons). Chat message text is not scanned.",
  dataScopeSummaryProactive:
    "When enabled, proactive checks may run diagnosis on repeated task patterns using your helpers, groups, scenarios, and structured usage records across areas (which may include task titles, goals, feedback, and pause reasons). Chat message text is not scanned.",
  dataScopeShowDetails: "Data scope & storage",
  dataScopeHideDetails: "Hide data scope",
  dataScopeDetailSent:
    "What is sent: active helper names and short descriptions, existing groups and scenarios across areas, structured task/handoff/reminder records (multi-helper summaries may include task titles), any goal you type, plus recent feedback notes and pause reasons.",
  dataScopeDetailNotScanned:
    "Not scanned: chat message text, attachments, personal Wiki text, and private memory text are not read for crew diagnosis.",
  dataScopeDetailModelRetention:
    "Model & records: diagnosis runs on your configured model, which may be processed by an external model service. Diagnosis records are kept by the system, and you can turn off proactive checks anytime in My Rules.",

  // Floating background diagnosis status pill (Raycast-style non-blocking indicator)
  backgroundPillRegion: "Crew analysis status",
  backgroundPillRunning: "Organizing crew",
  backgroundPillElapsed: "{seconds}s",
  backgroundPillReady: "Crew suggestion ready · View",
  backgroundPillFailed: "Crew check incomplete · View reason",
  backgroundPillDismissAria: "Dismiss crew status notice",
  backgroundPillMinimizedHint:
    "Continuing in the background — click here anytime to check progress.",
  backgroundPillStageCollecting:
    "Step 1/3 · Gathering recent collaboration signals",
  backgroundPillStageAnalyzing:
    "Step 2/3 · Another Me is analyzing roles & groups",
  backgroundPillStageRepairing:
    "Step 2/3 · Refining plan to pass safety checks",
  backgroundPillStageValidating:
    "Step 3/3 · Verifying safety & building preview",
  backgroundPillCountsTooltip:
    "{stage} ({helpers} helpers, {evidence} signals)",
});
