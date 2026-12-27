// Bilingual Personal Pulse copy templates encoded with ASCII Unicode escapes
// for English-only repository compliance. All user-facing fallback copy uses
// warm, natural human phrasing with zero audit/engineering/mystical jargon.

package personalpulse

type pulseStrings struct {
	sourceGoalContract               string
	sourceGoals                      string
	sourceWorkItems                  string
	sourceIdeasDesk                  string
	sourceMeetings                   string
	sourceMeetingMemo                string
	sourcePocketNotes                string
	sourceLifeAlchemy                string
	sourcePersonalWiki               string
	sourceConversations              string
	sourceDocuments                  string
	sourceAutomations                string
	sourceTrackingItems              string
	sourceCompiledMemory             string
	priorityUrgent                   string
	priorityHigh                     string
	priorityMedium                   string
	priorityLow                      string
	stateOpen                        string
	stateInProgress                  string
	stateWaiting                     string
	stateWaitingApproval             string
	stateRunning                     string
	stateFailed                      string
	stateVerified                    string
	cadenceDaily                     string
	cadenceWeekly                    string
	cadenceOnChange                  string
	cadenceManual                    string
	slotMorning                      string
	slotMidday                       string
	slotEvening                      string
	slotLate                         string
	greetingMorning                  string
	greetingMidday                   string
	greetingEvening                  string
	greetingLate                     string
	headlineQuiet                    string
	headlineNeedsYouFocus            string
	headlineGoalsMoving              string
	headlineSparksReady              string
	headlineEditionUpdates           string
	narrationQuiet                   string
	narrationWarmToday               string
	narrationWarmWithTwo             string
	narrationWarmSingle              string
	narrationNeedsYou                string
	narrationTopFocus                string
	narrationLatestMoment            string
	highlightNeedsYou                string
	highlightCheckpointReady         string
	highlightGoalDrift               string
	highlightTopSpark                string
	highlightCompletedWork           string
	focusGoalSubtitle                string
	focusGoalLockedSubtitle          string
	focusGoalReasonSubtitle          string
	focusWorkItemSubtitle            string
	focusWorkItemApprovalSubtitle    string
	focusWorkItemFailedSubtitle      string
	momentCheckpointVerifiedSummary  string
	momentCheckpointReadySummary     string
	momentCheckpointReadyProofLabel  string
	momentCheckpointReadyProofDetail string
	momentContractRevLabel           string
	momentGoalDriftFallback          string
	momentPercentComplete            string
	momentGoalDriftDetail            string
	momentTaskSummary                string
	momentTaskLabel                  string
	momentTaskDetail                 string
	momentIdeaFitLabel               string
	momentMeetingFallbackTitle       string
	momentMeetingActionPrefix        string
	momentMeetingFallbackSummary     string
	momentLocalTranscript            string
	momentPocketTitle                string
	momentLocalScratchpad            string
	momentDaysObserved               string
	momentWikiProposalTitle          string
	momentWikiProposalSummary        string
	momentWikiProposalProofLabel     string
	momentWikiNoteSummary            string
	momentWikiNoteProofLabel         string
	momentTrackingTitle              string
	momentTrackingDueSummary         string
	momentTrackingOpenSummary        string
	momentTrackingProofLabel         string
	momentCompiledFocusTitle         string
	momentCompiledFocusProofLabel    string
	momentAutomationFailedTitle      string
	momentAutomationFailedSummary    string
	momentAutomationFailedFallback   string
	momentAutomationSucceededTitle   string
	momentAutomationProofFailed      string
	momentAutomationProofSucceeded   string
	momentConversationTitle          string
	momentConversationFallbackRoom   string
	momentConversationProofLabel     string
	actionChat                       string
	actionOpen                       string
	actionDelegate                   string
	actionVerify                     string
	actionReview                     string
	feedbackFallbackSubject          string
	feedbackRuleTellSooner           string
	feedbackRuleLater                string
	feedbackRuleSilent               string
	feedbackPocketPrefix             string
	ideaWorkItemWhyUnlinked          string
	ideaWorkItemWhyFailed            string
	ideaWorkItemWhyStalled           string
	ideaWorkItemSummaryFallback      string
	ideaWorkItemFirstStep            string
	ideaWorkItemFailedFirstStep      string
	ideaPocketEvidenceLabel          string
	ideaPocketSummary                string
	ideaPocketWhyNow                 string
	ideaPocketFirstStep              string
	ideaMeetingFallbackTitle         string
	ideaMeetingWhyCount              string
	ideaMeetingWhyOpen               string
	ideaMeetingSummaryFallback       string
	ideaMeetingFirstStepFallback     string
	ideaTrackingFirstStep            string
	ideaCompiledMemoryFirstStep      string
	ideaUndercurrentEvidenceLabel    string
	ideaUndercurrentWhyNow           string
	ideaUndercurrentFirstStep        string
	ideaCrossSourceSummary           string
	ideaCrossSourceWhyNow            string
	ideaCrossSourceFirstStep         string
	ideaWikiSemanticWhyNow           string
	ideaWikiSingleWhyNow             string
	ideaWikiSummaryFallback          string
	ideaWikiFirstStep                string
	ideaWikiProposalWhyNow           string
	ideaWikiProposalFirstStep        string
	ideaConversationEvidenceLabel    string
	ideaConversationSummary          string
	ideaConversationWhyNow           string
	ideaConversationFirstStep        string
	ideaDocumentEvidenceLabel        string
	ideaDocumentSummary              string
	ideaDocumentWhyNow               string
	ideaDocumentFirstStep            string
	ideaAutomationWhyFailed          string
	ideaAutomationFirstStep          string
	tagFollowUp                      string
	tagTask                          string
	tagPocketNote                    string
	tagCapture                       string
	tagMeeting                       string
	tagCommitments                   string
	tagRhythm                        string
	tagUndercurrent                  string
	tagWiki                          string
	tagSynthesis                     string
	tagCrossSource                   string
	tagConversation                  string
	tagDocument                      string
	tagAutomation                    string
	tagReliability                   string
	healthApprovalNeeded             string
	healthWorkItemFailed             string
	healthWorkItemWaiting            string
	healthCheckpointReady            string
	healthPastTargetDate             string
	healthCadenceOverdue             string
	healthBehindSchedule             string
	goalDefaultFirstStep             string
	goalDefaultFinalCheckpoint       string
	goalDefaultWritePolicy           string
	goalDefaultQuietHours            string
	goalSpawnWritePolicy             string
	goalSpawnBudgetCap               string
	goalSpawnQuietHours              string
	goalSpawnNotes                   string
	goalSpawnBoundariesHeader        string
	goalNextVerifyCheckpoint         string
	goalNextApproveTask              string
	goalNextReviewFailed             string
	goalNextUnblockTask              string
	goalNextMarkAchieved             string
	goalNextLockContract             string
	goalNextSpawnTask                string
	goalNextSpawnFirstTask           string
	goalNextCheckin                  string
	goalNextMonitor                  string
	goalRecFromIdeaRationale         string
	goalRecFromTasksTitle            string
	goalRecFromTasksOutcome          string
	goalRecFromTasksRationale        string
	goalRecCheckpointAuditTasks      string
	goalRecCheckpointCloseTasks      string
	goalRecFromSignalsRationale      string
	goalRecFromAutomationTitle       string
	goalRecFromAutomationOutcome     string
	goalRecFromAutomationRationale   string
	goalRecAutomationCp1             string
	goalRecAutomationCp2             string
	goalRecAutomationCp3             string
	goalRecFromWikiBacklogTitle      string
	goalRecFromWikiBacklogOutcome    string
	goalRecFromWikiBacklogRationale  string
	goalRecWikiCp1                   string
	goalRecWikiCp2                   string
	originManual                     string
	originWikiCollision              string
	originLocalPattern               string
	originPocketNote                 string
	originUnmetPromise               string
	originUndercurrent               string
	originMeeting                    string
}

var pulseCopyEn = pulseStrings{
	sourceGoalContract:               "Goals",
	sourceGoals:                      "Goals",
	sourceWorkItems:                  "Tasks",
	sourceIdeasDesk:                  "Ideas",
	sourceMeetings:                   "Meetings",
	sourceMeetingMemo:                "Meeting notes",
	sourcePocketNotes:                "Pocket Notes",
	sourceLifeAlchemy:                "Life Alchemy",
	sourcePersonalWiki:               "Personal Wiki",
	sourceConversations:              "Conversations",
	sourceDocuments:                  "Documents",
	sourceAutomations:                "Automations",
	sourceTrackingItems:              "Commitments",
	sourceCompiledMemory:             "Daily Memory",
	priorityUrgent:                   "urgent",
	priorityHigh:                     "high priority",
	priorityMedium:                   "normal priority",
	priorityLow:                      "low priority",
	stateOpen:                        "open",
	stateInProgress:                  "in progress",
	stateWaiting:                     "waiting",
	stateWaitingApproval:             "waiting for your okay",
	stateRunning:                     "running",
	stateFailed:                      "needs attention",
	stateVerified:                    "done",
	cadenceDaily:                     "daily",
	cadenceWeekly:                    "weekly",
	cadenceOnChange:                  "as things change",
	cadenceManual:                    "when you want",
	slotMorning:                      "morning",
	slotMidday:                       "midday",
	slotEvening:                      "evening",
	slotLate:                         "late",
	greetingMorning:                  "Good morning",
	greetingMidday:                   "Good afternoon",
	greetingEvening:                  "Good evening",
	greetingLate:                     "Good evening",
	headlineQuiet:                    "Nothing urgent on your plate right now \u2014 jot down an idea or pick a focus when you are ready.",
	headlineNeedsYouFocus:            "%d thing(s) worth a quick look first \u2014 starting with %s.",
	headlineGoalsMoving:              "%d active %s moving steadily with %d finished %s.",
	headlineSparksReady:              "%d fresh %s ready to act on alongside %d active %s.",
	headlineEditionUpdates:           "Your %s brief highlights %d notable %s from your workspace.",
	narrationQuiet:                   "%s. Things are calm right now, with nothing urgent waiting on you.",
	narrationWarmToday:               "%s. There are %d things worth looking at first today.",
	narrationWarmWithTwo:             "%s. Two things stand out today: %s, and %s.",
	narrationWarmSingle:              "%s. One thing stands out first today: %s.",
	narrationNeedsYou:                "%d item(s) could use a quick decision from you.",
	narrationTopFocus:                "Top priority right now: %s.",
	narrationLatestMoment:            "Most recent update: %s.",
	highlightNeedsYou:                "Needs your look: %s (%s)",
	highlightCheckpointReady:         "%s finished \u2014 click to mark this step done.",
	highlightGoalDrift:               "Check-in nudge: %s \u2014 %s",
	highlightTopSpark:                "Worth trying: %s",
	highlightCompletedWork:           "Recently wrapped up: %s",
	focusGoalSubtitle:                "%d%% done \u00b7 %s check-in",
	focusGoalLockedSubtitle:          "%s \u00b7 protected steps",
	focusGoalReasonSubtitle:          "%s \u00b7 %d%% done",
	focusWorkItemSubtitle:            "Task #%d \u00b7 %s",
	focusWorkItemApprovalSubtitle:    "Task #%d is waiting for your okay \u00b7 %s",
	focusWorkItemFailedSubtitle:      "Task #%d ran into an error \u00b7 %s",
	momentCheckpointVerifiedSummary:  "Step checked off (%d%% goal progress).",
	momentCheckpointReadySummary:     "Task #%d (%s) is done \u2014 click to update your goal progress.",
	momentCheckpointReadyProofLabel:  "Task #%d done",
	momentCheckpointReadyProofDetail: "Ready to check off %q.",
	momentContractRevLabel:           "Key step",
	momentGoalDriftFallback:          "This goal has been quiet for a bit \u2014 want to adjust the plan?",
	momentPercentComplete:            "%d%% done",
	momentGoalDriftDetail:            "Rhythm: %s \u00b7 %s",
	momentTaskSummary:                "Task #%d is %s (%s).",
	momentTaskLabel:                  "Task #%d",
	momentTaskDetail:                 "Status: %s \u00b7 %s",
	momentIdeaFitLabel:               "Suggested idea",
	momentMeetingFallbackTitle:       "Recent meeting",
	momentMeetingActionPrefix:        "Next steps: %s",
	momentMeetingFallbackSummary:     "Meeting notes are saved in your Library and ready for follow-up.",
	momentLocalTranscript:            "Meeting notes",
	momentPocketTitle:                "Pocket Note \u00b7 %s",
	momentLocalScratchpad:            "Pocket Note",
	momentDaysObserved:               "%d/%d days observed",
	momentWikiProposalTitle:          "Wiki update ready: %s",
	momentWikiProposalSummary:        "A draft update for %s is ready for a quick review.",
	momentWikiProposalProofLabel:     "Wiki draft",
	momentWikiNoteSummary:            "Updated notes in your Personal Wiki (%s).",
	momentWikiNoteProofLabel:         "Personal Wiki",
	momentTrackingTitle:              "Follow-up: %s",
	momentTrackingDueSummary:         "Scheduled for %s \u2014 still open on your commitment list.",
	momentTrackingOpenSummary:        "Open commitment captured from your recent notes and conversations.",
	momentTrackingProofLabel:         "Commitment",
	momentCompiledFocusTitle:         "From yesterday's wrap-up: %s",
	momentCompiledFocusProofLabel:    "Daily Memory",
	momentAutomationFailedTitle:      "Automation needs a look: %s",
	momentAutomationFailedSummary:    "Latest run hit an error: %s",
	momentAutomationFailedFallback:   "The latest scheduled run failed and needs a quick check.",
	momentAutomationSucceededTitle:   "Automation finished: %s",
	momentAutomationProofFailed:      "Run failed",
	momentAutomationProofSucceeded:   "Run finished",
	momentConversationTitle:          "From chat \u00b7 %s",
	momentConversationFallbackRoom:   "Chat",
	momentConversationProofLabel:     "Recent chat",
	actionChat:                       "Chat about this",
	actionOpen:                       "Open",
	actionDelegate:                   "Have assistant handle",
	actionVerify:                     "Mark step done",
	actionReview:                     "Review",
	feedbackFallbackSubject:          "Today's brief",
	feedbackRuleTellSooner:           "%s -> Tell now",
	feedbackRuleLater:                "%s -> Follow up later",
	feedbackRuleSilent:               "%s -> Stay silent",
	feedbackPocketPrefix:             "- [Pulse] ",
	ideaWorkItemWhyUnlinked:          "Task #%d (%s, %s) is still floating without a parent goal.",
	ideaWorkItemWhyFailed:            "Task #%d hit a snag and needs a quick retry plan.",
	ideaWorkItemWhyStalled:           "Task #%d has been %s for %d days.",
	ideaWorkItemSummaryFallback:      "Turn this open task into a clear small plan so it stops sitting on your list.",
	ideaWorkItemFirstStep:            "Have your assistant draft the next concrete step and move this forward.",
	ideaWorkItemFailedFirstStep:      "Check why task #%d failed, fix the blocker, and run it again.",
	ideaPocketEvidenceLabel:          "Pocket Note \u00b7 %s",
	ideaPocketSummary:                "You jotted this down on %s. Want your assistant to turn it into a concrete next step?",
	ideaPocketWhyNow:                 "Noted on %s and still waiting for a first move.",
	ideaPocketFirstStep:              "Have your assistant pull related Wiki notes and sketch a quick 3-step plan.",
	ideaMeetingFallbackTitle:         "Recent meeting",
	ideaMeetingWhyCount:              "Your %s meeting left %d follow-up item(s) still open.",
	ideaMeetingWhyOpen:               "Your %s meeting has decisions and follow-ups worth acting on while fresh.",
	ideaMeetingSummaryFallback:       "Turn the key follow-ups from this meeting into quick actionable steps.",
	ideaMeetingFirstStepFallback:     "Pull out the promises you made in this meeting and kick off the first one.",
	ideaTrackingFirstStep:            "Have your assistant prepare a draft or reminder so you can knock this commitment out.",
	ideaCompiledMemoryFirstStep:      "Pick up where yesterday left off and let your assistant handle the prep work.",
	ideaUndercurrentEvidenceLabel:    "Long-term habit \u00b7 %s",
	ideaUndercurrentWhyNow:           "Observed across %d/%d active days in Life Alchemy.",
	ideaUndercurrentFirstStep:        "Turn this steady rhythm into a gentle weekly goal.",
	ideaCrossSourceSummary:           "This topic keeps coming up across %s. Worth pulling together into one clean action.",
	ideaCrossSourceWhyNow:            "Connected across %d recent items (%s).",
	ideaCrossSourceFirstStep:         "Ask your assistant to pull these notes together and propose the first concrete step.",
	ideaWikiSemanticWhyNow:           "Connects with %d related pages in your Personal Wiki.",
	ideaWikiSingleWhyNow:             "Recently updated in your Personal Wiki and ready for a next move.",
	ideaWikiSummaryFallback:          "Your Personal Wiki already has good context here \u2014 easy to turn into action.",
	ideaWikiFirstStep:                "Have your assistant summarize the related Wiki pages and start the first step.",
	ideaWikiProposalWhyNow:           "A pending Wiki update for %s is ready to review.",
	ideaWikiProposalFirstStep:        "Review and merge the Wiki update, then decide if any follow-up is needed.",
	ideaConversationEvidenceLabel:    "Chat \u00b7 %s",
	ideaConversationSummary:          "Came up in your recent chat in %s \u2014 capture the next step before it scrolls away.",
	ideaConversationWhyNow:           "Discussed on %s with no follow-up task yet.",
	ideaConversationFirstStep:        "Ask your assistant to summarize the thread and take the first step.",
	ideaDocumentEvidenceLabel:        "Document \u00b7 %s",
	ideaDocumentSummary:              "Recently updated document ready to turn into concrete next steps.",
	ideaDocumentWhyNow:               "Updated on %s with no linked goal yet.",
	ideaDocumentFirstStep:            "Pull out 2-3 clear steps from this document and start the first one.",
	ideaAutomationWhyFailed:          "Automation %q failed recently \u2014 worth fixing so it runs smoothly again.",
	ideaAutomationFirstStep:          "Check the latest failure log, fix the cause, and verify a clean run.",
	tagFollowUp:                      "follow-up",
	tagTask:                          "task",
	tagPocketNote:                    "note",
	tagCapture:                       "idea",
	tagMeeting:                       "meeting",
	tagCommitments:                   "commitment",
	tagRhythm:                        "habit",
	tagUndercurrent:                  "pattern",
	tagWiki:                          "wiki",
	tagSynthesis:                     "summary",
	tagCrossSource:                   "connected",
	tagConversation:                  "chat",
	tagDocument:                      "document",
	tagAutomation:                    "automation",
	tagReliability:                   "fix",
	healthApprovalNeeded:             "A linked task is waiting for your okay.",
	healthWorkItemFailed:             "A linked task ran into an error.",
	healthWorkItemWaiting:            "A linked task is waiting for your input.",
	healthCheckpointReady:            "A linked task finished \u2014 ready to check off this step.",
	healthPastTargetDate:             "Target date %s has passed (%d%% done).",
	healthCadenceOverdue:             "No recent %s update \u2014 want to adjust the plan?",
	healthBehindSchedule:             "Progress (%d%%) is behind the %s target date.",
	goalDefaultFirstStep:             "Map out the current state and pick the first concrete move",
	goalDefaultFinalCheckpoint:       "Confirm the final result looks right",
	goalDefaultWritePolicy:           "Draft locally; ask before sending externally",
	goalDefaultQuietHours:            "22:00 - 08:00 local",
	goalSpawnWritePolicy:             "Sharing note: %s",
	goalSpawnBudgetCap:               "Limit: %s",
	goalSpawnQuietHours:              "Quiet hours: %s",
	goalSpawnNotes:                   "Notes: %s",
	goalSpawnBoundariesHeader:        "Goal reminders (rev #%d):\n- %s",
	goalNextVerifyCheckpoint:         "Task #%d finished \u2014 click to check off %q.",
	goalNextApproveTask:              "Task #%d (%s) is waiting for your okay so it can continue.",
	goalNextReviewFailed:             "Take a quick look at why task #%d (%s) failed and try again.",
	goalNextUnblockTask:              "Share the missing detail on task #%d (%s) to get it moving again.",
	goalNextMarkAchieved:             "All key steps are done \u2014 ready to mark this goal achieved.",
	goalNextLockContract:             "Review your key steps so your assistant knows what done looks like.",
	goalNextSpawnTask:                "Hand step %q to your assistant to start moving it forward.",
	goalNextSpawnFirstTask:           "Pick the first concrete step and let your assistant get started.",
	goalNextCheckin:                  "This goal could use a quick check-in (%s) \u2014 chat with your assistant to adjust the plan.",
	goalNextMonitor:                  "Task #%d (%s) is already moving \u2014 check back once it wraps up.",
	goalRecFromIdeaRationale:         "From your recent %s: %s",
	goalRecFromTasksTitle:            "Wrap up %[1]d open tasks around %[2]s",
	goalRecFromTasksOutcome:          "Finish the %d open tasks around this topic cleanly.",
	goalRecFromTasksRationale:        "You have %d open tasks sharing this topic that fit nicely under one goal.",
	goalRecCheckpointAuditTasks:      "Sort the related tasks and pick the first one to finish",
	goalRecCheckpointCloseTasks:      "Complete the remaining tasks smoothly",
	goalRecFromSignalsRationale:      "This theme showed up across %d places (%s) recently.",
	goalRecFromAutomationTitle:       "Get automation %s running smoothly again",
	goalRecFromAutomationOutcome:     "Fix recent failures in %q so it runs reliably on schedule.",
	goalRecFromAutomationRationale:   "%q failed recently and is worth stabilizing.",
	goalRecAutomationCp1:             "Check what caused the latest failure",
	goalRecAutomationCp2:             "Fix the issue and run a clean test",
	goalRecAutomationCp3:             "Confirm the next few scheduled runs succeed",
	goalRecFromWikiBacklogTitle:      "Review %d pending Personal Wiki updates",
	goalRecFromWikiBacklogOutcome:    "Clear pending Wiki drafts so your notes stay up to date.",
	goalRecFromWikiBacklogRationale:  "You have %d Wiki updates waiting for a quick look.",
	goalRecWikiCp1:                   "Review each pending Wiki draft and keep what is accurate",
	goalRecWikiCp2:                   "Confirm your updated Wiki pages look clean",
	originManual:                     "note",
	originWikiCollision:              "Wiki note",
	originLocalPattern:               "recent pattern",
	originPocketNote:                 "Pocket Note",
	originUnmetPromise:               "open commitment",
	originUndercurrent:               "long-term habit",
	originMeeting:                    "meeting",
}

var pulseCopyZhCN = pulseStrings{
	sourceGoalContract:               "\u76ee\u6807",                                                                                                                                                                             // Goals
	sourceGoals:                      "\u76ee\u6807",                                                                                                                                                                             // Goals
	sourceWorkItems:                  "\u4efb\u52a1",                                                                                                                                                                             // Tasks
	sourceIdeasDesk:                  "\u70b9\u5b50",                                                                                                                                                                             // Ideas
	sourceMeetings:                   "\u4f1a\u8bae",                                                                                                                                                                             // Meetings
	sourceMeetingMemo:                "\u4f1a\u8bae\u624b\u8bb0",                                                                                                                                                                 // Meeting notes
	sourcePocketNotes:                "\u968f\u624b\u8bb0",                                                                                                                                                                       // Pocket Notes
	sourceLifeAlchemy:                "\u957f\u671f\u89c2\u5bdf",                                                                                                                                                                 // Long-term observations
	sourcePersonalWiki:               "\u4e2a\u4eba Wiki",                                                                                                                                                                        // Personal Wiki
	sourceConversations:              "\u8fd1\u671f\u5bf9\u8bdd",                                                                                                                                                                 // Conversations
	sourceDocuments:                  "\u6587\u6863",                                                                                                                                                                             // Documents
	sourceAutomations:                "\u81ea\u52a8\u5316",                                                                                                                                                                       // Automations
	sourceTrackingItems:              "\u5f85\u8ddf\u8fdb\u627f\u8bfa",                                                                                                                                                           // Commitments
	sourceCompiledMemory:             "\u6bcf\u65e5\u8bb0\u5fc6",                                                                                                                                                                 // Daily Memory
	priorityUrgent:                   "\u7d27\u6025",                                                                                                                                                                             // urgent
	priorityHigh:                     "\u8f83\u91cd\u8981",                                                                                                                                                                       // high
	priorityMedium:                   "\u5e38\u89c4",                                                                                                                                                                             // medium
	priorityLow:                      "\u4e0d\u6025",                                                                                                                                                                             // low
	stateOpen:                        "\u5f85\u5904\u7406",                                                                                                                                                                       // open
	stateInProgress:                  "\u8fdb\u884c\u4e2d",                                                                                                                                                                       // in progress
	stateWaiting:                     "\u7b49\u4f60\u786e\u8ba4",                                                                                                                                                                 // waiting
	stateWaitingApproval:             "\u7b49\u4f60\u70b9\u5934",                                                                                                                                                                 // awaiting approval
	stateRunning:                     "\u8fd0\u884c\u4e2d",                                                                                                                                                                       // running
	stateFailed:                      "\u9047\u5230\u5361\u70b9",                                                                                                                                                                 // failed
	stateVerified:                    "\u5df2\u5b8c\u6210",                                                                                                                                                                       // done
	cadenceDaily:                     "\u6bcf\u5929",                                                                                                                                                                             // daily
	cadenceWeekly:                    "\u6bcf\u5468",                                                                                                                                                                             // weekly
	cadenceOnChange:                  "\u6709\u53d8\u5316\u65f6",                                                                                                                                                                 // on change
	cadenceManual:                    "\u968f\u65f6",                                                                                                                                                                             // manual
	slotMorning:                      "\u6668\u95f4",                                                                                                                                                                             // morning
	slotMidday:                       "\u5348\u95f4",                                                                                                                                                                             // midday
	slotEvening:                      "\u665a\u95f4",                                                                                                                                                                             // evening
	slotLate:                         "\u591c\u95f4",                                                                                                                                                                             // late
	greetingMorning:                  "\u65e9\u4e0a\u597d",                                                                                                                                                                       // Good morning
	greetingMidday:                   "\u4e2d\u5348\u597d",                                                                                                                                                                       // Good afternoon
	greetingEvening:                  "\u665a\u4e0a\u597d",                                                                                                                                                                       // Good evening
	greetingLate:                     "\u591c\u6df1\u4e86",                                                                                                                                                                       // Late evening
	headlineQuiet:                    "\u4eca\u5929\u6ca1\u6709\u6025\u4e8b\u7b49\u7740\u4f60\uff0c\u6709\u60f3\u6cd5\u65f6\u968f\u624b\u8bb0\u4e00\u53e5\u5c31\u597d\u3002",                                                     // Quiet day
	headlineNeedsYouFocus:            "\u4eca\u5929\u6709 %d \u4ef6\u4e8b\u503c\u5f97\u5148\u770b\u4e00\u773c\uff0c\u5148\u4ece\u300c%s\u300d\u5f00\u59cb\u3002",                                                                 // Needs you focus
	headlineGoalsMoving:              "%d \u4e2a\u76ee\u6807\u63a8\u8fdb\u987a\u5229\uff0c\u5df2\u5b8c\u6210 %d \u4e2a\u5173\u952e\u6b65\u9aa4\u3002",                                                                            // Goals moving
	headlineSparksReady:              "\u5e2e\u4f60\u6574\u7406\u4e86 %d \u4e2a\u53ef\u4ee5\u9a6c\u4e0a\u52a8\u624b\u7684\u70b9\u5b50\uff0c\u8fd8\u6709 %d \u4e2a\u8fdb\u884c\u4e2d\u76ee\u6807\u3002",                           // Sparks ready
	headlineEditionUpdates:           "%s\u7b80\u62a5\u5e2e\u4f60\u6311\u51fa\u4e86 %d \u4ef6\u6700\u503c\u5f97\u7559\u610f\u7684\u8fdb\u5c55\u3002",                                                                             // Edition updates
	narrationQuiet:                   "%s\uff0c\u4eca\u5929\u6bd4\u8f83\u5b89\u9759\uff0c\u6682\u65f6\u6ca1\u6709\u9700\u8981\u4f60\u7acb\u523b\u5904\u7406\u7684\u4e8b\u3002",                                                   // Quiet narration
	narrationWarmToday:               "%s\uff0c\u4eca\u5929\u6709 %d \u4ef6\u4e8b\u503c\u5f97\u5148\u770b\u4e00\u773c\u3002",                                                                                                     // Warm opener
	narrationWarmWithTwo:             "%s\uff0c\u4eca\u5929\u6709 2 \u4ef6\u4e8b\u503c\u5f97\u5148\u770b\u4e00\u773c\uff1a%s\uff0c\u4ee5\u53ca%s\u3002",                                                                          // Blueprint 3.1.4 opener
	narrationWarmSingle:              "%s\uff0c\u4eca\u5929\u6700\u503c\u5f97\u5148\u770b\u4e00\u773c\u7684\u662f\uff1a%s\u3002",                                                                                                 // Single highlight opener
	narrationNeedsYou:                "\u5176\u4e2d\u6709 %d \u4ef6\u9700\u8981\u4f60\u5c3d\u5feb\u786e\u8ba4\u3002",                                                                                                             // Needs decision
	narrationTopFocus:                "\u5efa\u8bae\u4f18\u5148\u770b\u300c%s\u300d\u3002",                                                                                                                                       // Top focus
	narrationLatestMoment:            "\u6700\u8fd1\u66f4\u65b0\uff1a%s\u3002",                                                                                                                                                   // Latest update
	highlightNeedsYou:                "\u5148\u770b\u4e00\u773c\uff1a%s\uff08%s\uff09",                                                                                                                                           // Action needed
	highlightCheckpointReady:         "\u300c%s\u300d\u5df2\u7ecf\u5b8c\u6210\u4e86\uff0c\u987a\u624b\u70b9\u4e00\u4e0b\u5c31\u80fd\u66f4\u65b0\u76ee\u6807\u8fdb\u5ea6\u3002",                                                   // Blueprint 3.1.4 ready
	highlightGoalDrift:               "\u8fdb\u5ea6\u63d0\u9192\uff1a%s \u2014\u2014 %s",                                                                                                                                         // Goal drift
	highlightTopSpark:                "\u503c\u5f97\u8bd5\u8bd5\uff1a%s",                                                                                                                                                         // Top spark
	highlightCompletedWork:           "\u521a\u5b8c\u6210\uff1a%s",                                                                                                                                                               // Completed recently
	focusGoalSubtitle:                "\u5df2\u5b8c\u6210 %d%% \u00b7 %s\u56de\u987e",                                                                                                                                            // Goal subtitle
	focusGoalLockedSubtitle:          "%s \u00b7 \u5df2\u4fdd\u62a4\u5173\u952e\u6b65\u9aa4",                                                                                                                                     // Locked subtitle
	focusGoalReasonSubtitle:          "%s \u00b7 \u5df2\u5b8c\u6210 %d%%",                                                                                                                                                        // Reason subtitle
	focusWorkItemSubtitle:            "\u4efb\u52a1 #%d \u00b7 %s",                                                                                                                                                               // Work item subtitle
	focusWorkItemApprovalSubtitle:    "\u4efb\u52a1 #%d \u6b63\u5728\u7b49\u4f60\u786e\u8ba4 \u00b7 %s",                                                                                                                          // Approval subtitle
	focusWorkItemFailedSubtitle:      "\u4efb\u52a1 #%d \u9047\u5230\u5361\u70b9 \u00b7 %s",                                                                                                                                      // Failed subtitle
	momentCheckpointVerifiedSummary:  "\u8fd9\u4e00\u6b65\u5df2\u52fe\u9009\u5b8c\u6210\uff08\u76ee\u6807\u603b\u8fdb\u5ea6 %d%%\uff09\u3002",                                                                                    // Verified summary
	momentCheckpointReadySummary:     "\u300c%s\u300d\u5df2\u7ecf\u5b8c\u6210\u4e86\uff0c\u987a\u624b\u70b9\u4e00\u4e0b\u5c31\u80fd\u66f4\u65b0\u76ee\u6807\u8fdb\u5ea6\u3002",                                                   // Blueprint 3.1.4 checkpoint ready
	momentCheckpointReadyProofLabel:  "\u4efb\u52a1 #%d \u5df2\u5b8c\u6210",                                                                                                                                                      // Task done
	momentCheckpointReadyProofDetail: "\u53ef\u4ee5\u52fe\u9009\u300c%s\u300d\u66f4\u65b0\u8fdb\u5ea6\u3002",                                                                                                                     // Ready detail
	momentContractRevLabel:           "\u5173\u952e\u6b65\u9aa4",                                                                                                                                                                 // Key step
	momentGoalDriftFallback:          "\u8fd9\u4e2a\u76ee\u6807\u6709\u6bb5\u65f6\u95f4\u6ca1\u66f4\u65b0\u4e86\uff0c\u8981\u8c03\u6574\u4e0b\u8ba1\u5212\u5417\uff1f",                                                           // Drift fallback
	momentPercentComplete:            "\u5df2\u5b8c\u6210 %d%%",                                                                                                                                                                  // Percent complete
	momentGoalDriftDetail:            "\u8282\u594f\uff1a%s \u00b7 %s",                                                                                                                                                           // Drift detail
	momentTaskSummary:                "\u4efb\u52a1 #%d \u76ee\u524d%s\uff08%s\uff09\u3002",                                                                                                                                      // Task summary
	momentTaskLabel:                  "\u4efb\u52a1 #%d",                                                                                                                                                                         // Task label
	momentTaskDetail:                 "\u72b6\u6001\uff1a%s \u00b7 %s",                                                                                                                                                           // Task detail
	momentIdeaFitLabel:               "\u4e3a\u4f60\u63a8\u8350",                                                                                                                                                                 // Suggested
	momentMeetingFallbackTitle:       "\u8fd1\u671f\u4f1a\u8bae",                                                                                                                                                                 // Recent meeting
	momentMeetingActionPrefix:        "\u5f85\u8ddf\u8fdb\uff1a%s",                                                                                                                                                               // Meeting action prefix
	momentMeetingFallbackSummary:     "\u4f1a\u8bae\u8bb0\u5f55\u5df2\u6574\u7406\u597d\uff0c\u53ef\u4ee5\u987a\u624b\u770b\u4e00\u773c\u5f85\u529e\u3002",                                                                       // Meeting summary fallback
	momentLocalTranscript:            "\u4f1a\u8bae\u8bb0\u5f55",                                                                                                                                                                 // Meeting notes
	momentPocketTitle:                "\u968f\u624b\u8bb0 \u00b7 %s",                                                                                                                                                             // Pocket note title
	momentLocalScratchpad:            "\u968f\u624b\u8bb0",                                                                                                                                                                       // Pocket note label
	momentDaysObserved:               "\u8fde\u7eed\u8bb0\u5f55 %d/%d \u5929",                                                                                                                                                    // Days observed
	momentWikiProposalTitle:          "Wiki \u6709\u65b0\u66f4\u65b0\uff1a%s",                                                                                                                                                    // Wiki proposal title
	momentWikiProposalSummary:        "%s \u6709\u4e00\u6761\u8349\u7a3f\u66f4\u65b0\uff0c\u770b\u4e00\u773c\u6ca1\u95ee\u9898\u5c31\u53ef\u4ee5\u5408\u5e76\u3002",                                                              // Wiki proposal summary
	momentWikiProposalProofLabel:     "Wiki \u8349\u7a3f",                                                                                                                                                                        // Wiki draft
	momentWikiNoteSummary:            "\u4f60\u7684\u4e2a\u4eba Wiki\uff08%s\uff09\u6700\u8fd1\u6709\u65b0\u8865\u5145\u7684\u5185\u5bb9\u3002",                                                                                  // Wiki note summary
	momentWikiNoteProofLabel:         "\u4e2a\u4eba Wiki",                                                                                                                                                                        // Personal Wiki
	momentTrackingTitle:              "\u5f85\u8ddf\u8fdb\uff1a%s",                                                                                                                                                               // Commitment title
	momentTrackingDueSummary:         "\u8ba1\u5212\u5728 %s \u5904\u7406\uff0c\u76ee\u524d\u8fd8\u5728\u4f60\u7684\u5f85\u8ddf\u8fdb\u6e05\u5355\u91cc\u3002",                                                                   // Tracking due summary
	momentTrackingOpenSummary:        "\u8fd9\u662f\u4f60\u6700\u8fd1\u8bb0\u4e0b\u7684\u4e00\u6761\u5f85\u8ddf\u8fdb\u4e8b\u9879\uff0c\u53ef\u4ee5\u8ba9\u52a9\u624b\u5148\u5e2e\u4f60\u51c6\u5907\u3002",                       // Tracking open summary
	momentTrackingProofLabel:         "\u627f\u8bfa\u8ddf\u8fdb",                                                                                                                                                                 // Commitment
	momentCompiledFocusTitle:         "\u6628\u65e5\u6536\u5c3e\u63d0\u9192\uff1a%s",                                                                                                                                             // Daily memory focus
	momentCompiledFocusProofLabel:    "\u6bcf\u65e5\u8bb0\u5fc6",                                                                                                                                                                 // Daily memory
	momentAutomationFailedTitle:      "\u81ea\u52a8\u5316\u9700\u8981\u770b\u4e00\u773c\uff1a%s",                                                                                                                                 // Automation failed
	momentAutomationFailedSummary:    "\u6700\u8fd1\u4e00\u6b21\u8fd0\u884c\u62a5\u9519\uff1a%s",                                                                                                                                 // Automation error
	momentAutomationFailedFallback:   "\u8fd9\u6761\u81ea\u52a8\u5316\u6700\u8fd1\u6ca1\u8dd1\u901a\uff0c\u53ef\u4ee5\u8ba9\u52a9\u624b\u5e2e\u4f60\u67e5\u4e00\u4e0b\u539f\u56e0\u3002",                                         // Automation fallback
	momentAutomationSucceededTitle:   "\u81ea\u52a8\u5316\u5df2\u8dd1\u5b8c\uff1a%s",                                                                                                                                             // Automation succeeded
	momentAutomationProofFailed:      "\u8fd0\u884c\u5931\u8d25",                                                                                                                                                                 // Run failed
	momentAutomationProofSucceeded:   "\u8fd0\u884c\u5b8c\u6210",                                                                                                                                                                 // Run succeeded
	momentConversationTitle:          "\u6765\u81ea\u5bf9\u8bdd \u00b7 %s",                                                                                                                                                       // Conversation highlight
	momentConversationFallbackRoom:   "\u804a\u5929",                                                                                                                                                                             // Chat
	momentConversationProofLabel:     "\u8fd1\u671f\u5bf9\u8bdd",                                                                                                                                                                 // Recent chat
	actionChat:                       "\u804a\u4e00\u804a",                                                                                                                                                                       // Chat
	actionOpen:                       "\u53bb\u770b\u770b",                                                                                                                                                                       // Open
	actionDelegate:                   "\u4ea4\u7ed9\u52a9\u624b",                                                                                                                                                                 // Delegate
	actionVerify:                     "\u52fe\u9009\u5b8c\u6210",                                                                                                                                                                 // Check off
	actionReview:                     "\u53bb\u786e\u8ba4",                                                                                                                                                                       // Review
	feedbackFallbackSubject:          "\u4eca\u65e5\u52a8\u6001",                                                                                                                                                                 // Fallback subject
	feedbackRuleTellSooner:           "%s -> \u7acb\u5373\u63d0\u9192",                                                                                                                                                           // Tell now
	feedbackRuleLater:                "%s -> \u665a\u70b9\u518d\u63d0\u9192",                                                                                                                                                     // Follow up later
	feedbackRuleSilent:               "%s -> \u6682\u65f6\u522b\u63d0\u9192",                                                                                                                                                     // Stay silent
	feedbackPocketPrefix:             "- [\u52a8\u6001] ",                                                                                                                                                                        // Pocket prefix
	ideaWorkItemWhyUnlinked:          "\u4efb\u52a1 #%d\uff08%s\uff0c%s\uff09\u8fd8\u6ca1\u5f52\u5230\u4efb\u4f55\u76ee\u6807\u91cc\uff0c\u53ef\u4ee5\u987a\u624b\u7406\u4e00\u4e0b\u3002",                                       // Unlinked task
	ideaWorkItemWhyFailed:            "\u4efb\u52a1 #%d \u4e0a\u6b21\u6ca1\u8dd1\u901a\uff0c\u53ef\u4ee5\u8ba9\u52a9\u624b\u5148\u5b9a\u4f4d\u539f\u56e0\u518d\u91cd\u8bd5\u3002",                                                // Failed task
	ideaWorkItemWhyStalled:           "\u4efb\u52a1 #%d \u5df2\u7ecf\u300c%s\u300d%d \u5929\u4e86\uff0c\u8981\u4e0d\u8981\u5148\u63a8\u8fdb\u4e00\u5c0f\u6b65\uff1f",                                                             // Stalled task
	ideaWorkItemSummaryFallback:      "\u628a\u8fd9\u4ef6\u6401\u7740\u7684\u4e8b\u62c6\u6210\u4e00\u4e2a\u5c0f\u6b65\u9aa4\uff0c\u8ba9\u52a9\u624b\u5148\u5e2e\u4f60\u5f00\u4e2a\u5934\u3002",                                   // Task fallback
	ideaWorkItemFirstStep:            "\u8ba9\u52a9\u624b\u5148\u628a\u4e0b\u4e00\u6b65\u5177\u4f53\u8981\u505a\u7684\u4e8b\u5217\u51fa\u6765\uff0c\u76f4\u63a5\u5f00\u59cb\u63a8\u8fdb\u3002",                                   // Task first step
	ideaWorkItemFailedFirstStep:      "\u5148\u770b\u770b\u4efb\u52a1 #%d \u62a5\u9519\u5728\u54ea\uff0c\u4fee\u597d\u540e\u91cd\u65b0\u8dd1\u4e00\u904d\u3002",                                                                  // Task failed first step
	ideaPocketEvidenceLabel:          "\u968f\u624b\u8bb0 \u00b7 %s",                                                                                                                                                             // Pocket label
	ideaPocketSummary:                "\u4f60\u5728 %s \u968f\u624b\u8bb0\u4e0b\u4e86\u8fd9\u4e2a\u60f3\u6cd5\uff0c\u53ef\u4ee5\u8ba9\u52a9\u624b\u5148\u5e2e\u4f60\u6574\u7406\u6210\u53ef\u6267\u884c\u7684\u8ba1\u5212\u3002", // Pocket summary
	ideaPocketWhyNow:                 "%s \u8bb0\u4e0b\u7684\u60f3\u6cd5\u8fd8\u6ca1\u5f00\u59cb\u52a8\u624b\uff0c\u8d81\u8fd8\u8bb0\u5f97\u6e05\u695a\u53ef\u4ee5\u5148\u8d77\u4e2a\u5934\u3002",                                // Pocket why now
	ideaPocketFirstStep:              "\u8ba9\u52a9\u624b\u7ed3\u5408\u76f8\u5173 Wiki \u7b14\u8bb0\uff0c\u5148\u5e2e\u4f60\u5217\u4e00\u4e2a 3 \u6b65\u5c0f\u8ba1\u5212\u3002",                                                  // Pocket first step
	ideaMeetingFallbackTitle:         "\u8fd1\u671f\u4f1a\u8bae",                                                                                                                                                                 // Meeting title
	ideaMeetingWhyCount:              "%s \u7684\u4f1a\u8bae\u91cc\u8fd8\u6709 %d \u4ef6\u5f85\u8ddf\u8fdb\u7684\u4e8b\u3002",                                                                                                    // Meeting why count
	ideaMeetingWhyOpen:               "%s \u7684\u4f1a\u8bae\u91cc\u6709\u51e0\u4e2a\u7ed3\u8bba\u548c\u5f85\u529e\u503c\u5f97\u8d81\u70ed\u63a8\u8fdb\u3002",                                                                    // Meeting why open
	ideaMeetingSummaryFallback:       "\u628a\u8fd9\u573a\u4f1a\u8bae\u91cc\u8bf4\u597d\u7684\u4e8b\u5217\u6210\u51e0\u4e2a\u5c0f\u6b65\u9aa4\uff0c\u7701\u5f97\u540e\u9762\u5fd8\u6389\u3002",                                   // Meeting summary
	ideaMeetingFirstStepFallback:     "\u8ba9\u52a9\u624b\u628a\u4f1a\u8bae\u91cc\u4f60\u7b54\u5e94\u7684\u4e8b\u6574\u7406\u51fa\u6765\uff0c\u5148\u63a8\u8fdb\u7b2c\u4e00\u4ef6\u3002",                                         // Meeting first step
	ideaTrackingFirstStep:            "\u8ba9\u52a9\u624b\u5148\u5e2e\u4f60\u51c6\u5907\u597d\u8349\u7a3f\u6216\u6e05\u5355\uff0c\u628a\u8fd9\u4ef6\u627f\u8bfa\u987a\u624b\u4e86\u7ed3\u3002",                                   // Tracking first step
	ideaCompiledMemoryFirstStep:      "\u63a5\u7740\u6628\u5929\u7684\u8fdb\u5ea6\uff0c\u8ba9\u52a9\u624b\u5148\u5e2e\u4f60\u505a\u597d\u524d\u671f\u51c6\u5907\u3002",                                                           // Compiled memory first step
	ideaUndercurrentEvidenceLabel:    "\u957f\u671f\u89c2\u5bdf \u00b7 %s",                                                                                                                                                       // Habit observation
	ideaUndercurrentWhyNow:           "\u6700\u8fd1 %d/%d \u5929\u90fd\u51fa\u73b0\u4e86\u8fd9\u4e2a\u89c4\u5f8b\uff0c\u5df2\u7ecf\u5f88\u7a33\u5b9a\u4e86\u3002",                                                                // Habit why now
	ideaUndercurrentFirstStep:        "\u53ef\u4ee5\u8bbe\u6210\u4e00\u4e2a\u8f7b\u677e\u7684\u6bcf\u5468\u76ee\u6807\uff0c\u6162\u6162\u4fdd\u6301\u8fd9\u4e2a\u8282\u594f\u3002",                                               // Habit first step
	ideaCrossSourceSummary:           "\u4f60\u5728%s\u91cc\u90fd\u63d0\u5230\u4e86\u8fd9\u4ef6\u4e8b\uff0c\u503c\u5f97\u6536\u5230\u4e00\u5904\u96c6\u4e2d\u63a8\u8fdb\u3002",                                                   // Cross-source summary
	ideaCrossSourceWhyNow:            "\u5728 %d \u5904\u8bb0\u5f55\u91cc\u90fd\u63d0\u5230\u4e86\u540c\u4e00\u4ef6\u4e8b\uff08%s\uff09\uff0c\u770b\u6765\u6700\u8fd1\u5f88\u5173\u952e\u3002",                                   // Cross-source why now
	ideaCrossSourceFirstStep:         "\u8ba9\u52a9\u624b\u628a\u8fd9\u51e0\u5904\u8bb0\u5f55\u5408\u5728\u4e00\u8d77\uff0c\u5148\u7ed9\u4f60\u4e00\u4e2a\u6e05\u6670\u7684\u4e0b\u4e00\u6b65\u3002",                             // Cross-source first step
	ideaWikiSemanticWhyNow:           "\u548c\u4f60 Wiki \u91cc\u7684\u53e6\u5916 %d \u7bc7\u7b14\u8bb0\u76f8\u5173\uff0c\u53ef\u4ee5\u4e32\u8d77\u6765\u4e00\u8d77\u770b\u3002",                                                 // Wiki semantic why now
	ideaWikiSingleWhyNow:             "\u4f60\u6700\u8fd1\u66f4\u65b0\u4e86\u8fd9\u7bc7\u4e2a\u4eba Wiki\uff0c\u53ef\u4ee5\u987a\u624b\u63a8\u8fdb\u4e0b\u4e00\u6b65\u3002",                                                      // Wiki single why now
	ideaWikiSummaryFallback:          "\u4f60\u7684\u4e2a\u4eba Wiki \u91cc\u5df2\u7ecf\u6709\u4e0d\u5c11\u80cc\u666f\u8d44\u6599\uff0c\u53ef\u4ee5\u76f4\u63a5\u8f6c\u6210\u884c\u52a8\u3002",                                   // Wiki summary fallback
	ideaWikiFirstStep:                "\u8ba9\u52a9\u624b\u4e32\u8054\u76f8\u5173 Wiki \u9875\u9762\uff0c\u5e2e\u4f60\u63d0\u4e00\u4e2a\u6700\u7701\u529b\u7684\u4e0b\u4e00\u6b65\u3002",                                         // Wiki first step
	ideaWikiProposalWhyNow:           "Wiki \u9875\u9762 %s \u6709\u4e00\u6761\u5f85\u786e\u8ba4\u7684\u8865\u5145\u5185\u5bb9\u3002",                                                                                            // Wiki proposal why now
	ideaWikiProposalFirstStep:        "\u5148\u770b\u4e00\u773c\u5e76\u5408\u5e76\u8fd9\u6761 Wiki \u66f4\u65b0\uff0c\u518d\u770b\u8981\u4e0d\u8981\u8ddf\u8fdb\u4e0b\u4e00\u6b65\u3002",                                         // Wiki proposal first step
	ideaConversationEvidenceLabel:    "\u5bf9\u8bdd \u00b7 %s",                                                                                                                                                                   // Conversation label
	ideaConversationSummary:          "\u6765\u81ea\u4f60\u5728\u300c%s\u300d\u7684\u8fd1\u671f\u5bf9\u8bdd\uff0c\u53ef\u4ee5\u8d81\u8fd8\u8bb0\u5f97\u8f6c\u6210\u4e00\u4e2a\u5c0f\u4efb\u52a1\u3002",                           // Conversation summary
	ideaConversationWhyNow:           "%s \u804a\u5230\u8fc7\u8fd9\u4ef6\u4e8b\uff0c\u4f46\u8fd8\u6ca1\u8bb0\u6210\u4efb\u52a1\u6216\u76ee\u6807\u3002",                                                                          // Conversation why now
	ideaConversationFirstStep:        "\u8ba9\u52a9\u624b\u68b3\u7406\u4e0b\u8fd9\u6bb5\u5bf9\u8bdd\uff0c\u76f4\u63a5\u5e2e\u4f60\u8d77\u4e2a\u5934\u3002",                                                                       // Conversation first step
	ideaDocumentEvidenceLabel:        "\u6587\u6863 \u00b7 %s",                                                                                                                                                                   // Document label
	ideaDocumentSummary:              "\u6700\u8fd1\u66f4\u65b0\u7684\u6587\u6863\u91cc\u6709\u4e0d\u5c11\u53ef\u843d\u5730\u7684\u5185\u5bb9\uff0c\u53ef\u4ee5\u62c6\u51fa\u5173\u952e\u6b65\u9aa4\u63a8\u8fdb\u3002",           // Document summary
	ideaDocumentWhyNow:               "\u6587\u6863\u5728 %s \u521a\u66f4\u65b0\uff0c\u8fd8\u6ca1\u5173\u8054\u5230\u76ee\u6807\u3002",                                                                                           // Document why now
	ideaDocumentFirstStep:            "\u4ece\u6587\u6863\u91cc\u6311\u51fa 2 \u5230 3 \u4e2a\u5173\u952e\u6b65\u9aa4\uff0c\u5148\u52a8\u624b\u7b2c\u4e00\u6b65\u3002",                                                           // Document first step
	ideaAutomationWhyFailed:          "\u81ea\u52a8\u5316\u300c%s\u300d\u6700\u8fd1\u6ca1\u8dd1\u901a\uff0c\u4fee\u597d\u540e\u5c31\u80fd\u7ee7\u7eed\u7701\u5fc3\u81ea\u52a8\u8dd1\u3002",                                       // Automation why failed
	ideaAutomationFirstStep:          "\u8ba9\u52a9\u624b\u770b\u4e00\u4e0b\u62a5\u9519\u539f\u56e0\uff0c\u4fee\u597d\u540e\u91cd\u65b0\u8dd1\u4e00\u6b21\u3002",                                                                 // Automation first step
	tagFollowUp:                      "\u8ddf\u8fdb",                                                                                                                                                                             // follow-up
	tagTask:                          "\u4efb\u52a1",                                                                                                                                                                             // task
	tagPocketNote:                    "\u968f\u624b\u8bb0",                                                                                                                                                                       // pocket-note
	tagCapture:                       "\u7075\u611f",                                                                                                                                                                             // idea
	tagMeeting:                       "\u4f1a\u8bae",                                                                                                                                                                             // meeting
	tagCommitments:                   "\u5f85\u529e\u627f\u8bfa",                                                                                                                                                                 // commitments
	tagRhythm:                        "\u4e60\u60ef",                                                                                                                                                                             // habit
	tagUndercurrent:                  "\u957f\u671f\u89c2\u5bdf",                                                                                                                                                                 // observation
	tagWiki:                          "\u77e5\u8bc6\u5e93",                                                                                                                                                                       // wiki
	tagSynthesis:                     "\u6574\u7406",                                                                                                                                                                             // summary
	tagCrossSource:                   "\u8de8\u6e90\u8054\u60f3",                                                                                                                                                                 // connected
	tagConversation:                  "\u5bf9\u8bdd",                                                                                                                                                                             // conversation
	tagDocument:                      "\u6587\u6863",                                                                                                                                                                             // document
	tagAutomation:                    "\u81ea\u52a8\u5316",                                                                                                                                                                       // automation
	tagReliability:                   "\u4fee\u590d",                                                                                                                                                                             // fix
	healthApprovalNeeded:             "\u6709\u4e00\u4e2a\u5173\u8054\u4efb\u52a1\u6b63\u5728\u7b49\u4f60\u786e\u8ba4\u3002",                                                                                                     // Approval needed
	healthWorkItemFailed:             "\u6709\u4e00\u4e2a\u5173\u8054\u4efb\u52a1\u9047\u5230\u4e86\u62a5\u9519\uff0c\u9700\u8981\u770b\u4e00\u773c\u3002",                                                                       // Work item failed
	healthWorkItemWaiting:            "\u6709\u4e00\u4e2a\u5173\u8054\u4efb\u52a1\u5728\u7b49\u4f60\u8865\u5145\u4fe1\u606f\u3002",                                                                                               // Work item waiting
	healthCheckpointReady:            "\u5173\u8054\u4efb\u52a1\u5df2\u7ecf\u5b8c\u6210\u4e86\uff0c\u987a\u624b\u70b9\u4e00\u4e0b\u5c31\u80fd\u66f4\u65b0\u76ee\u6807\u8fdb\u5ea6\u3002",                                         // Checkpoint ready
	healthPastTargetDate:             "\u5df2\u7ecf\u8fc7\u4e86\u76ee\u6807\u65e5\u671f %s\uff0c\u76ee\u524d\u5b8c\u6210\u4e86 %d%%\u3002",                                                                                       // Past target date
	healthCadenceOverdue:             "\u5df2\u7ecf\u6709\u4e00\u9635\u5b50\u6ca1\u66f4\u65b0\u8fd9\u4e2a%s\u76ee\u6807\u4e86\uff0c\u8981\u8c03\u6574\u4e0b\u8ba1\u5212\u5417\uff1f",                                             // Cadence overdue
	healthBehindSchedule:             "\u76ee\u524d\u8fdb\u5ea6\uff08%d%%\uff09\u6bd4\u76ee\u6807\u65e5 %s \u7a0d\u6162\u4e00\u70b9\u3002",                                                                                       // Behind schedule
	goalDefaultFirstStep:             "\u5148\u68b3\u7406\u4e00\u4e0b\u73b0\u72b6\uff0c\u5b9a\u4e0b\u7b2c\u4e00\u4e2a\u5177\u4f53\u52a8\u4f5c",                                                                                   // Default first step
	goalDefaultFinalCheckpoint:       "\u786e\u8ba4\u6700\u7ec8\u6548\u679c\u8fbe\u5230\u9884\u671f",                                                                                                                             // Default final step
	goalDefaultWritePolicy:           "\u4ec5\u672c\u5730\u8d77\u8349\uff1b\u5916\u53d1\u524d\u5148\u95ee\u6211",                                                                                                                 // Default write policy
	goalDefaultQuietHours:            "\u672c\u5730 22:00 - 08:00",                                                                                                                                                               // Quiet hours
	goalSpawnWritePolicy:             "\u5916\u53d1\u63d0\u9192\uff1a%s",                                                                                                                                                         // Spawn write policy
	goalSpawnBudgetCap:               "\u4e0a\u9650\u63d0\u9192\uff1a%s",                                                                                                                                                         // Spawn budget cap
	goalSpawnQuietHours:              "\u5b89\u9759\u65f6\u6bb5\uff1a%s",                                                                                                                                                         // Spawn quiet hours
	goalSpawnNotes:                   "\u8865\u5145\u8bf4\u660e\uff1a%s",                                                                                                                                                         // Spawn notes
	goalSpawnBoundariesHeader:        "\u76ee\u6807\u63d0\u9192\uff08v%d\uff09\uff1a\n- %s",                                                                                                                                      // Spawn header
	goalNextVerifyCheckpoint:         "\u4efb\u52a1 #%d \u5df2\u7ecf\u5b8c\u6210\u4e86\uff0c\u987a\u624b\u52fe\u9009\u300c%s\u300d\u5c31\u80fd\u66f4\u65b0\u8fdb\u5ea6\u3002",                                                    // Next verify
	goalNextApproveTask:              "\u4efb\u52a1 #%d\u300c%s\u300d\u6b63\u5728\u7b49\u4f60\u786e\u8ba4\uff0c\u70b9\u4e00\u4e0b\u5c31\u80fd\u7ee7\u7eed\u5f80\u4e0b\u8d70\u3002",                                               // Next approve
	goalNextReviewFailed:             "\u4efb\u52a1 #%d\u300c%s\u300d\u9047\u5230\u4e86\u62a5\u9519\uff0c\u5148\u770b\u4e00\u773c\u539f\u56e0\u518d\u91cd\u8bd5\u3002",                                                           // Next review failed
	goalNextUnblockTask:              "\u4efb\u52a1 #%d\u300c%s\u300d\u5728\u7b49\u4f60\u8865\u5145\u4e00\u70b9\u4fe1\u606f\uff0c\u8865\u4e0a\u5c31\u80fd\u7ee7\u7eed\u3002",                                                     // Next unblock
	goalNextMarkAchieved:             "\u5173\u952e\u6b65\u9aa4\u90fd\u5b8c\u6210\u4e86\uff0c\u53ef\u4ee5\u628a\u8fd9\u4e2a\u76ee\u6807\u6807\u8bb0\u4e3a\u5df2\u8fbe\u6210\u5566\u3002",                                         // Next mark achieved
	goalNextLockContract:             "\u770b\u4e00\u773c\u5173\u952e\u6b65\u9aa4\u6ca1\u95ee\u9898\u7684\u8bdd\uff0c\u5c31\u53ef\u4ee5\u4ea4\u7ed9\u52a9\u624b\u5f00\u59cb\u63a8\u8fdb\u3002",                                   // Next lock
	goalNextSpawnTask:                "\u53ef\u4ee5\u628a\u300c%s\u300d\u8fd9\u4e00\u6b65\u4ea4\u7ed9\u52a9\u624b\u5148\u5f00\u59cb\u63a8\u8fdb\u3002",                                                                           // Next spawn
	goalNextSpawnFirstTask:           "\u62c6\u51fa\u7b2c\u4e00\u4e2a\u5177\u4f53\u5c0f\u6b65\uff0c\u4ea4\u7ed9\u52a9\u624b\u5148\u52a8\u8d77\u6765\u3002",                                                                       // Next spawn first
	goalNextCheckin:                  "\u8fd9\u4e2a\u76ee\u6807\u6700\u8fd1\u6709\u70b9\u6162\uff08%s\uff09\uff0c\u53ef\u4ee5\u548c\u52a9\u624b\u804a\u4e24\u53e5\u8c03\u6574\u4e0b\u8ba1\u5212\u3002",                           // Next checkin
	goalNextMonitor:                  "\u4efb\u52a1 #%d\u300c%s\u300d\u6b63\u5728\u63a8\u8fdb\u4e2d\uff0c\u5b8c\u6210\u540e\u518d\u987a\u624b\u52fe\u9009\u8fd9\u4e00\u6b65\u3002",                                               // Next monitor
	goalRecFromIdeaRationale:         "\u6765\u81ea\u4f60\u6700\u8fd1\u7684%s\uff1a%s",                                                                                                                                           // Goal rec idea rationale
	goalRecFromTasksTitle:            "\u96c6\u4e2d\u63a8\u8fdb\u300c%[2]s\u300d\u76f8\u5173\u7684 %[1]d \u4e2a\u4efb\u52a1",                                                                                                     // Goal rec tasks title
	goalRecFromTasksOutcome:          "\u628a\u56f4\u7ed5\u8fd9\u4ef6\u4e8b\u7684 %d \u4e2a\u4efb\u52a1\u987a\u5229\u505a\u5b8c\u3002",                                                                                           // Goal rec tasks outcome
	goalRecFromTasksRationale:        "\u4f60\u624b\u5934\u6709 %d \u4e2a\u4efb\u52a1\u90fd\u5728\u505a\u540c\u4e00\u4ef6\u4e8b\uff0c\u5408\u6210\u4e00\u4e2a\u76ee\u6807\u8ddf\u8fdb\u66f4\u6e05\u695a\u3002",                   // Goal rec tasks rationale
	goalRecCheckpointAuditTasks:      "\u68b3\u7406\u76f8\u5173\u4efb\u52a1\u7684\u5148\u540e\u987a\u5e8f",                                                                                                                       // Audit tasks
	goalRecCheckpointCloseTasks:      "\u6309\u987a\u5e8f\u5b8c\u6210\u5269\u4e0b\u7684\u5173\u952e\u4efb\u52a1",                                                                                                                 // Close tasks
	goalRecFromSignalsRationale:      "\u8fd9\u4ef6\u4e8b\u6700\u8fd1\u5728 %d \u5904\uff08%s\uff09\u53cd\u590d\u51fa\u73b0\uff0c\u503c\u5f97\u5355\u72ec\u7acb\u4e2a\u76ee\u6807\u63a8\u8fdb\u3002",                             // Signals rationale
	goalRecFromAutomationTitle:       "\u8ba9\u81ea\u52a8\u5316\u300c%s\u300d\u6062\u590d\u7a33\u5b9a\u8fd0\u884c",                                                                                                               // Automation title
	goalRecFromAutomationOutcome:     "\u4fee\u597d\u81ea\u52a8\u5316\u300c%s\u300d\u6700\u8fd1\u7684\u62a5\u9519\uff0c\u8ba9\u5b83\u8fde\u7eed\u7a33\u5b9a\u8dd1\u8d77\u6765\u3002",                                             // Automation outcome
	goalRecFromAutomationRationale:   "\u81ea\u52a8\u5316\u300c%s\u300d\u6700\u8fd1\u5931\u8d25\u4e86\uff0c\u4fee\u597d\u4e4b\u540e\u80fd\u7701\u4e0d\u5c11\u5fc3\u3002",                                                         // Automation rationale
	goalRecAutomationCp1:             "\u627e\u51fa\u6700\u8fd1\u4e00\u6b21\u5931\u8d25\u7684\u539f\u56e0",                                                                                                                       // Auto cp1
	goalRecAutomationCp2:             "\u4fee\u597d\u95ee\u9898\u5e76\u624b\u52a8\u8dd1\u901a\u4e00\u6b21",                                                                                                                       // Auto cp2
	goalRecAutomationCp3:             "\u786e\u8ba4\u63a5\u4e0b\u6765\u51e0\u6b21\u5b9a\u65f6\u8fd0\u884c\u90fd\u6b63\u5e38",                                                                                                     // Auto cp3
	goalRecFromWikiBacklogTitle:      "\u6574\u7406 %d \u6761\u5f85\u786e\u8ba4\u7684\u4e2a\u4eba Wiki \u66f4\u65b0",                                                                                                             // Wiki backlog title
	goalRecFromWikiBacklogOutcome:    "\u628a\u79ef\u538b\u7684 Wiki \u8349\u7a3f\u8fc7\u4e00\u904d\uff0c\u8ba9\u77e5\u8bc6\u5e93\u4fdd\u6301\u6700\u65b0\u3002",                                                                 // Wiki backlog outcome
	goalRecFromWikiBacklogRationale:  "\u4f60\u6709 %d \u6761 Wiki \u66f4\u65b0\u8fd8\u5728\u7b49\u7740\u786e\u8ba4\u5408\u5e76\u3002",                                                                                           // Wiki backlog rationale
	goalRecWikiCp1:                   "\u5feb\u901f\u770b\u4e00\u904d\u5f85\u786e\u8ba4\u7684 Wiki \u8349\u7a3f\u5e76\u4fdd\u7559\u51c6\u786e\u7684\u5185\u5bb9",                                                                 // Wiki cp1
	goalRecWikiCp2:                   "\u786e\u8ba4\u5408\u5e76\u540e\u7684 Wiki \u9875\u9762\u6e05\u6670\u5b8c\u6574",                                                                                                           // Wiki cp2
	originManual:                     "\u968f\u624b\u8bb0\u4e0b\u7684\u60f3\u6cd5",                                                                                                                                               // Manual
	originWikiCollision:              "Wiki \u7b14\u8bb0",                                                                                                                                                                        // Wiki note
	originLocalPattern:               "\u8fd1\u671f\u8bb0\u5f55",                                                                                                                                                                 // Recent pattern
	originPocketNote:                 "\u968f\u624b\u8bb0",                                                                                                                                                                       // Pocket note
	originUnmetPromise:               "\u5f85\u8ddf\u8fdb\u627f\u8bfa",                                                                                                                                                           // Open commitment
	originUndercurrent:               "\u957f\u671f\u89c2\u5bdf",                                                                                                                                                                 // Long-term observation
	originMeeting:                    "\u4f1a\u8bae\u8bb0\u5f55",                                                                                                                                                                 // Meeting
}

func pulseCopy(locale Locale) pulseStrings {
	if locale.IsChinese() {
		return pulseCopyZhCN
	}
	return pulseCopyEn
}

func localizeGreetingWord(locale Locale, slot string) string {
	c := pulseCopy(locale)
	switch slot {
	case "midday":
		return c.greetingMidday
	case "evening":
		return c.greetingEvening
	case "late":
		return c.greetingLate
	default:
		return c.greetingMorning
	}
}

func localizePriorityWord(locale Locale, priority string) string {
	c := pulseCopy(locale)
	switch priority {
	case "urgent":
		return c.priorityUrgent
	case "high":
		return c.priorityHigh
	case "low":
		return c.priorityLow
	default:
		return c.priorityMedium
	}
}

func localizeStateWord(locale Locale, state string) string {
	c := pulseCopy(locale)
	switch state {
	case "open":
		return c.stateOpen
	case "in_progress":
		return c.stateInProgress
	case "waiting":
		return c.stateWaiting
	case "waiting_for_approval":
		return c.stateWaitingApproval
	case "running":
		return c.stateRunning
	case "failed":
		return c.stateFailed
	case "verified", "completed", "resolved":
		return c.stateVerified
	default:
		return state
	}
}

func localizeCadenceWord(locale Locale, cadence string) string {
	c := pulseCopy(locale)
	switch cadence {
	case "daily":
		return c.cadenceDaily
	case "weekly":
		return c.cadenceWeekly
	case "on_change":
		return c.cadenceOnChange
	case "manual":
		return c.cadenceManual
	default:
		return c.cadenceWeekly
	}
}

func localizeEditionSlotWord(locale Locale, slot string) string {
	c := pulseCopy(locale)
	switch slot {
	case "midday":
		return c.slotMidday
	case "evening":
		return c.slotEvening
	case "late":
		return c.slotLate
	default:
		return c.slotMorning
	}
}

func localizeOriginWord(locale Locale, origin string) string {
	c := pulseCopy(locale)
	switch origin {
	case "wiki_collision":
		return c.originWikiCollision
	case "local_pattern":
		return c.originLocalPattern
	case "pocket_note":
		return c.originPocketNote
	case "unmet_promise":
		return c.originUnmetPromise
	case "undercurrent":
		return c.originUndercurrent
	case "meeting":
		return c.originMeeting
	default:
		return c.originManual
	}
}

func localizeSourceKindWord(locale Locale, kind string) string {
	c := pulseCopy(locale)
	switch kind {
	case "work_item", "work_items":
		return c.sourceWorkItems
	case "pocket_note", "pocket_notes":
		return c.sourcePocketNotes
	case "meeting", "meetings":
		return c.sourceMeetings
	case "meeting_memo", "meeting_memos":
		return c.sourceMeetingMemo
	case "wiki", "personal_wiki", "wiki_proposal", "wiki_proposals":
		return c.sourcePersonalWiki
	case "undercurrent", "life_undercurrents":
		return c.sourceLifeAlchemy
	case "conversation", "conversations":
		return c.sourceConversations
	case "document", "documents":
		return c.sourceDocuments
	case "automation", "automations":
		return c.sourceAutomations
	case "tracking_item", "tracking_items":
		return c.sourceTrackingItems
	case "compiled_memory":
		return c.sourceCompiledMemory
	default:
		return kind
	}
}
