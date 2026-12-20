// Bilingual Personal Pulse copy templates encoded with ASCII Unicode escapes
// for English-only repository compliance.

package personalpulse

type pulseStrings struct {
	sourceGoalContract               string
	sourceGoals                      string
	sourceWorkItems                  string
	sourceIdeasDesk                  string
	sourceMeetings                   string
	sourcePocketNotes                string
	sourceLifeAlchemy                string
	sourcePersonalWiki               string
	sourceConversations              string
	sourceDocuments                  string
	sourceAutomations                string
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
	headlineQuiet                    string
	headlineNeedsYouFocus            string
	headlineGoalsMoving              string
	headlineSparksReady              string
	headlineEditionUpdates           string
	narrationLead                    string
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
	momentAutomationFailedTitle      string
	momentAutomationFailedSummary    string
	momentAutomationFailedFallback   string
	momentAutomationSucceededTitle   string
	momentAutomationProofFailed      string
	momentAutomationProofSucceeded   string
	momentConversationTitle          string
	momentConversationFallbackRoom   string
	momentConversationProofLabel     string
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
	sourceGoalContract:               "Goal Contract",
	sourceGoals:                      "Goals",
	sourceWorkItems:                  "Work Items",
	sourceIdeasDesk:                  "Ideas Desk",
	sourceMeetings:                   "Meetings",
	sourcePocketNotes:                "Pocket Notes",
	sourceLifeAlchemy:                "Life Alchemy",
	sourcePersonalWiki:               "Personal Wiki",
	sourceConversations:              "Conversations",
	sourceDocuments:                  "Documents",
	sourceAutomations:                "Automations",
	priorityUrgent:                   "urgent",
	priorityHigh:                     "high",
	priorityMedium:                   "medium",
	priorityLow:                      "low",
	stateOpen:                        "open",
	stateInProgress:                  "in progress",
	stateWaiting:                     "waiting",
	stateWaitingApproval:             "awaiting approval",
	stateRunning:                     "running",
	stateFailed:                      "failed",
	stateVerified:                    "verified",
	cadenceDaily:                     "daily",
	cadenceWeekly:                    "weekly",
	cadenceOnChange:                  "on change",
	cadenceManual:                    "manual",
	slotMorning:                      "morning",
	slotMidday:                       "midday",
	slotEvening:                      "evening",
	slotLate:                         "late",
	headlineQuiet:                    "Your private desk is quiet \u2014 capture a spark or lock your first Goal.",
	headlineNeedsYouFocus:            "%d item(s) need your call \u2014 starting with %s.",
	headlineGoalsMoving:              "%d active %s moving forward with %d host-verified %s.",
	headlineSparksReady:              "%d fresh local %s ready on your desk alongside %d active %s.",
	headlineEditionUpdates:           "Your %s edition brings %d verified %s across your local workspace.",
	narrationLead:                    "Good %s. Here is your private Linger edition. You have %d active goals, %d locked contracts, %d fresh ideas, and %d active proactive rules.",
	narrationNeedsYou:                "%d item(s) need your decision right now.",
	narrationTopFocus:                "Top focus right now: %s.",
	narrationLatestMoment:            "Latest high-signal update: %s.",
	highlightNeedsYou:                "Action needed: %s (%s)",
	highlightCheckpointReady:         "Ready to verify: %s \u2014 seal local proof on your Goal",
	highlightGoalDrift:               "Rhythm alert: %s \u2014 %s",
	highlightTopSpark:                "Top fresh spark: %s (%d%% fit)",
	highlightCompletedWork:           "Completed recently: %s",
	focusGoalSubtitle:                "%d%% verified \u00b7 %s cadence",
	focusGoalLockedSubtitle:          "Contract v%d locked \u00b7 %s",
	focusGoalReasonSubtitle:          "%s \u00b7 %d%% verified",
	focusWorkItemSubtitle:            "Task #%d \u00b7 %s priority",
	focusWorkItemApprovalSubtitle:    "Task #%d awaiting your approval \u00b7 %s priority",
	focusWorkItemFailedSubtitle:      "Task #%d failed and needs recovery \u00b7 %s priority",
	momentCheckpointVerifiedSummary:  "Verified against contract rev #%d (%d%% goal progress).",
	momentCheckpointReadySummary:     "Linked task #%d (%s) completed \u2014 verify and seal local proof on this Goal.",
	momentCheckpointReadyProofLabel:  "Task #%d completed",
	momentCheckpointReadyProofDetail: "Verify checkpoint %[1]q against contract rev #%[2]d.",
	momentContractRevLabel:           "Contract rev #%d",
	momentGoalDriftFallback:          "Goal rhythm needs your steer or checkpoint evidence.",
	momentPercentComplete:            "%d%% complete",
	momentGoalDriftDetail:            "Cadence: %s \u00b7 Reason: %s",
	momentTaskSummary:                "Task #%d \u00b7 %s (%s priority).",
	momentTaskLabel:                  "Task #%d",
	momentTaskDetail:                 "State: %s \u00b7 Priority: %s",
	momentIdeaFitLabel:               "%d%% signal fit",
	momentMeetingFallbackTitle:       "Finalized local meeting",
	momentMeetingActionPrefix:        "Action items: %s",
	momentMeetingFallbackSummary:     "Meeting audio transcribed and archived locally in your Library.",
	momentLocalTranscript:            "Local transcript",
	momentPocketTitle:                "Pocket Note \u00b7 %s",
	momentLocalScratchpad:            "Local scratchpad",
	momentDaysObserved:               "%d/%d days observed",
	momentWikiProposalTitle:          "Wiki proposal: %s",
	momentWikiProposalSummary:        "Pending update for %s \u2014 review and merge into your Personal Wiki.",
	momentWikiProposalProofLabel:     "Pending wiki review",
	momentAutomationFailedTitle:      "Automation failed: %s",
	momentAutomationFailedSummary:    "Recent run failed: %s",
	momentAutomationFailedFallback:   "Recent automation run failed and needs inspection.",
	momentAutomationSucceededTitle:   "Automation finished: %s",
	momentAutomationProofFailed:      "Run failed",
	momentAutomationProofSucceeded:   "Run succeeded",
	momentConversationTitle:          "Conversation highlight \u00b7 %s",
	momentConversationFallbackRoom:   "Workspace chat",
	momentConversationProofLabel:     "Recent discussion",
	feedbackFallbackSubject:          "Moments update",
	feedbackRuleTellSooner:           "%s -> Tell now",
	feedbackRuleLater:                "%s -> Follow up later",
	feedbackRuleSilent:               "%s -> Stay silent",
	feedbackPocketPrefix:             "- [Moment] ",
	ideaWorkItemWhyUnlinked:          "Task #%d (%s, %s priority) has no linked Goal yet.",
	ideaWorkItemWhyFailed:            "Task #%d failed and needs a clearer recovery contract or retry step.",
	ideaWorkItemWhyStalled:           "Task #%d has stayed %s for %d days without closing the loop.",
	ideaWorkItemSummaryFallback:      "Turn this stalled or unlinked task into a scoped local brief with verifiable checkpoints.",
	ideaWorkItemFirstStep:            "Define verifiable completion criteria or assign the next concrete step to Another Me.",
	ideaWorkItemFailedFirstStep:      "Inspect the failure log on task #%d, fix the root cause, and re-run with a verification checkpoint.",
	ideaPocketEvidenceLabel:          "Pocket Note \u00b7 %s",
	ideaPocketSummary:                "Captured in Pocket Notes on %s. Expand this hunch into a concrete local brief or Goal.",
	ideaPocketWhyNow:                 "Recent Pocket Note from %s not yet linked to any active Goal or task.",
	ideaPocketFirstStep:              "Ask Another Me to gather related Wiki notes and draft a minimal 3-step execution plan.",
	ideaMeetingFallbackTitle:         "Recent recorded meeting",
	ideaMeetingWhyCount:              "Finalized meeting from %s surfaced %d action items awaiting follow-through.",
	ideaMeetingWhyOpen:               "Finalized meeting from %s contains decisions and follow-ups ready to verify.",
	ideaMeetingSummaryFallback:       "Turn the decisions and follow-ups from this meeting into verifiable checkpoints.",
	ideaMeetingFirstStepFallback:     "Extract the top commitments from the meeting notes and verify each with local evidence.",
	ideaUndercurrentEvidenceLabel:    "Undercurrent \u00b7 %s",
	ideaUndercurrentWhyNow:           "Observed across %d/%d active days in Life Alchemy.",
	ideaUndercurrentFirstStep:        "Promote to a quiet weekly Goal with calm review boundaries.",
	ideaCrossSourceSummary:           "Multiple local sources converged on this topic across %s. Consolidate them into one actionable plan.",
	ideaCrossSourceWhyNow:            "Cross-source overlap detected across %d local records (%s).",
	ideaCrossSourceFirstStep:         "Ask Another Me to synthesize these linked local sources into one concise brief and first milestone.",
	ideaWikiSemanticWhyNow:           "Semantically linked with %d related Personal Wiki pages.",
	ideaWikiSingleWhyNow:             "Recent Personal Wiki entry ready to connect with your active Goals.",
	ideaWikiSummaryFallback:          "Your Personal Wiki captured structured notes on this topic. Turn it into a living local brief.",
	ideaWikiFirstStep:                "Ask Another Me to cross-link related Wiki pages and propose a concise next step.",
	ideaWikiProposalWhyNow:           "Pending Wiki proposal on %s reflects a concrete knowledge or workflow gap.",
	ideaWikiProposalFirstStep:        "Review and merge the pending Wiki proposal, then confirm whether follow-up tasks are needed.",
	ideaConversationEvidenceLabel:    "Chat \u00b7 %s",
	ideaConversationSummary:          "Surfaced in your recent conversation in %s. Capture the core intent before it gets buried in chat history.",
	ideaConversationWhyNow:           "Mentioned in recent workspace chat (%s) without a linked task or Goal yet.",
	ideaConversationFirstStep:        "Clarify the exact deliverable with Another Me and convert it into a tracked task or Goal.",
	ideaDocumentEvidenceLabel:        "Document \u00b7 %s",
	ideaDocumentSummary:              "Recently updated workspace document ready to turn into concrete milestones.",
	ideaDocumentWhyNow:               "Updated document (%s) has no linked active Goal yet.",
	ideaDocumentFirstStep:            "Extract 2-3 verifiable acceptance criteria from this document and lock a Goal.",
	ideaAutomationWhyFailed:          "Automation %q failed recently \u2014 fix its trigger or workflow to restore hands-free execution.",
	ideaAutomationFirstStep:          "Inspect the failed run output in chat, repair the broken dependency, and verify a clean re-run.",
	tagFollowUp:                      "follow-up",
	tagTask:                          "task",
	tagPocketNote:                    "pocket-note",
	tagCapture:                       "capture",
	tagMeeting:                       "meeting",
	tagCommitments:                   "commitments",
	tagRhythm:                        "rhythm",
	tagUndercurrent:                  "undercurrent",
	tagWiki:                          "wiki",
	tagSynthesis:                     "synthesis",
	tagCrossSource:                   "cross-source",
	tagConversation:                  "conversation",
	tagDocument:                      "document",
	tagAutomation:                    "automation",
	tagReliability:                   "reliability",
	healthApprovalNeeded:             "A linked task is waiting for your approval.",
	healthWorkItemFailed:             "A linked task failed and needs your review.",
	healthWorkItemWaiting:            "A linked task is currently waiting on input.",
	healthCheckpointReady:            "A linked task completed \u2014 verify the checkpoint with local proof.",
	healthPastTargetDate:             "Target date %s has passed with %d%% verified.",
	healthCadenceOverdue:             "No recent %s check-in recorded for this Goal.",
	healthBehindSchedule:             "Progress (%d%%) is trailing behind the %s target date.",
	goalDefaultFirstStep:             "Complete the initial local baseline check and capture evidence",
	goalDefaultFinalCheckpoint:       "Verify final outcome with host-side local evidence",
	goalDefaultWritePolicy:           "Draft locally; ask before sending externally",
	goalDefaultQuietHours:            "22:00 - 08:00 local",
	goalSpawnWritePolicy:             "Write policy: %s",
	goalSpawnBudgetCap:               "Budget cap: %s",
	goalSpawnQuietHours:              "Quiet hours: %s",
	goalSpawnNotes:                   "Notes: %s",
	goalSpawnBoundariesHeader:        "Goal contract rev #%d boundaries:\n- %s",
	goalNextVerifyCheckpoint:         "Task #%d finished \u2014 verify checkpoint %q and seal local proof.",
	goalNextApproveTask:              "Review and approve linked task #%d (%s) so execution can continue.",
	goalNextReviewFailed:             "Inspect failed task #%d (%s) and dispatch a recovery step.",
	goalNextUnblockTask:              "Provide missing input on waiting task #%d (%s) to unblock progress.",
	goalNextMarkAchieved:             "All checkpoints are verified \u2014 mark this Goal as achieved.",
	goalNextLockContract:             "Review your acceptance checkpoints and lock the criteria before delegating to Another Me.",
	goalNextSpawnTask:                "Spawn a Work Item for checkpoint %q so Another Me can start executing.",
	goalNextSpawnFirstTask:           "Break down this Goal into its first linked Work Item or add verifiable checkpoints.",
	goalNextCheckin:                  "This Goal is drifting (%s) \u2014 send a steering update or adjust the next milestone.",
	goalNextMonitor:                  "Linked task #%d (%s) is in progress \u2014 verify its checkpoint once completed.",
	goalRecFromIdeaRationale:         "High-signal %s spark (%d%% fit): %s",
	goalRecFromTasksTitle:            "Close %[1]d open tasks around %[2]s",
	goalRecFromTasksOutcome:          "Consolidate and finish %d unlinked open/stalled tasks around this theme with clear verification proof.",
	goalRecFromTasksRationale:        "%d active or stalled Work Items share this topic without an umbrella Goal.",
	goalRecCheckpointAuditTasks:      "Triage linked tasks and confirm priority order",
	goalRecCheckpointCloseTasks:      "Complete core linked Work Items with zero open failures",
	goalRecFromSignalsRationale:      "Recurring theme across %d local sources (%s) with no active Goal yet.",
	goalRecFromAutomationTitle:       "Stabilize recurring automation: %s",
	goalRecFromAutomationOutcome:     "Resolve recent failures in automation %q and verify 3 consecutive clean runs.",
	goalRecFromAutomationRationale:   "Automation %q failed recently and currently has no Goal tracking reliability fixes.",
	goalRecAutomationCp1:             "Diagnose failure cause from recent run output",
	goalRecAutomationCp2:             "Fix configuration or dependency and pass a manual re-run",
	goalRecAutomationCp3:             "Verify 3 consecutive clean scheduled runs",
	goalRecFromWikiBacklogTitle:      "Review and merge %d pending Personal Wiki proposals",
	goalRecFromWikiBacklogOutcome:    "Clear the pending Personal Wiki proposal queue so your knowledge base reflects latest facts and decisions.",
	goalRecFromWikiBacklogRationale:  "You have %d pending Wiki proposals awaiting review.",
	goalRecWikiCp1:                   "Review pending Wiki proposals and accept or refine citations",
	goalRecWikiCp2:                   "Verify published Personal Wiki reflects all accepted updates",
	originManual:                     "Manual spark",
	originWikiCollision:              "Wiki connection",
	originLocalPattern:               "Local pattern",
	originPocketNote:                 "Pocket note",
	originUnmetPromise:               "Unmet promise",
	originUndercurrent:               "Undercurrent",
	originMeeting:                    "Meeting",
}

var pulseCopyZhCN = pulseStrings{
	sourceGoalContract:               "\u76ee\u6807\u6807\u51c6",                                                                                                                                                                                                                                // Goal Contract
	sourceGoals:                      "\u76ee\u6807",                                                                                                                                                                                                                                            // Goals
	sourceWorkItems:                  "\u5de5\u4f5c\u9879",                                                                                                                                                                                                                                      // Work Items
	sourceIdeasDesk:                  "\u70b9\u5b50\u6848\u5934",                                                                                                                                                                                                                                // Ideas Desk
	sourceMeetings:                   "\u672c\u5730\u4f1a\u8bae",                                                                                                                                                                                                                                // Meetings
	sourcePocketNotes:                "\u968f\u624b\u8bb0",                                                                                                                                                                                                                                      // Pocket Notes
	sourceLifeAlchemy:                "\u751f\u6d3b\u70bc\u91d1",                                                                                                                                                                                                                                // Life Alchemy
	sourcePersonalWiki:               "\u4e2a\u4eba Wiki",                                                                                                                                                                                                                                       // Personal Wiki
	sourceConversations:              "\u9891\u9053\u5bf9\u8bdd",                                                                                                                                                                                                                                // Conversations
	sourceDocuments:                  "\u5de5\u4f5c\u533a\u6587\u6863",                                                                                                                                                                                                                          // Documents
	sourceAutomations:                "\u81ea\u52a8\u5316",                                                                                                                                                                                                                                      // Automations
	priorityUrgent:                   "\u7d27\u6025",                                                                                                                                                                                                                                            // urgent
	priorityHigh:                     "\u9ad8\u4f18\u5148\u7ea7",                                                                                                                                                                                                                                // high
	priorityMedium:                   "\u4e2d\u4f18\u5148\u7ea7",                                                                                                                                                                                                                                // medium
	priorityLow:                      "\u4f4e\u4f18\u5148\u7ea7",                                                                                                                                                                                                                                // low
	stateOpen:                        "\u5f85\u5904\u7406",                                                                                                                                                                                                                                      // open
	stateInProgress:                  "\u8fdb\u884c\u4e2d",                                                                                                                                                                                                                                      // in progress
	stateWaiting:                     "\u7b49\u5f85\u4e2d",                                                                                                                                                                                                                                      // waiting
	stateWaitingApproval:             "\u7b49\u5f85\u6279\u51c6",                                                                                                                                                                                                                                // awaiting approval
	stateRunning:                     "\u8fd0\u884c\u4e2d",                                                                                                                                                                                                                                      // running
	stateFailed:                      "\u5df2\u5931\u8d25",                                                                                                                                                                                                                                      // failed
	stateVerified:                    "\u5df2\u5b8c\u6210",                                                                                                                                                                                                                                      // verified
	cadenceDaily:                     "\u6bcf\u65e5",                                                                                                                                                                                                                                            // daily
	cadenceWeekly:                    "\u6bcf\u5468",                                                                                                                                                                                                                                            // weekly
	cadenceOnChange:                  "\u53d8\u52a8\u89e6\u53d1",                                                                                                                                                                                                                                // on change
	cadenceManual:                    "\u624b\u52a8",                                                                                                                                                                                                                                            // manual
	slotMorning:                      "\u6668\u95f4\u7248",                                                                                                                                                                                                                                      // morning
	slotMidday:                       "\u5348\u95f4\u7248",                                                                                                                                                                                                                                      // midday
	slotEvening:                      "\u665a\u95f4\u7248",                                                                                                                                                                                                                                      // evening
	slotLate:                         "\u6df1\u591c\u7248",                                                                                                                                                                                                                                      // late
	headlineQuiet:                    "\u79c1\u4eba\u6848\u5934\u6b64\u523b\u5b89\u9759\u65e0\u6270\uff0c\u53bb\u8bb0\u4e0b\u4e00\u4e2a\u70b9\u5b50\uff0c\u6216\u9501\u5b9a\u4f60\u7684\u7b2c\u4e00\u4e2a\u76ee\u6807\u5427\u3002",                                                              // Your private desk is quiet — capture a spark or lock your first
	headlineNeedsYouFocus:            "\u6709 %d \u9879\u5f85\u4f60\u62cd\u677f\uff0c\u4f18\u5148\u5904\u7406\u300c%s\u300d\u3002",                                                                                                                                                              // %d item(s) need your call — starting with %s.
	headlineGoalsMoving:              "%d \u4e2a\u76ee\u6807\u7a33\u6b65\u63a8\u8fdb\uff0c\u5df2\u5b8c\u6210 %d \u9879\u672c\u5730\u6838\u9a8c\u3002",                                                                                                                                           // %d active %s moving forward with %d host-verified %s.
	headlineSparksReady:              "\u6848\u5934\u5df2\u6709 %d \u6761\u65b0\u9c9c\u672c\u5730\u70b9\u5b50\uff0c\u53e6\u6709 %d \u4e2a\u8fdb\u884c\u4e2d\u76ee\u6807\u3002",                                                                                                                  // %d fresh local %s ready on your desk alongside %d active %s.
	headlineEditionUpdates:           "\u672c\u671f%s\u6c47\u96c6\u4e86\u672c\u5730\u5de5\u4f5c\u533a\u7684 %d \u6761\u9ad8\u4ef7\u503c\u52a8\u6001\u3002",                                                                                                                                      // Your %s edition brings %d verified %s across your local workspac
	narrationLead:                    "\u4f60\u597d\uff0c\u8fd9\u662f\u4f60\u7684 LingerX %s\u3002\u5f53\u524d\u6709 %d \u4e2a\u8fdb\u884c\u4e2d\u76ee\u6807\u3001%d \u9879\u5df2\u9501\u5b9a\u6807\u51c6\u3001%d \u6761\u65b0\u9c9c\u70b9\u5b50\u548c %d \u6761\u751f\u6548\u504f\u597d\u3002", // Good %s. Here is your private Linger edition. You have %d active
	narrationNeedsYou:                "\u76ee\u524d\u6709 %d \u9879\u9700\u8981\u4f60\u5c3d\u5feb\u786e\u8ba4\u6216\u5904\u7406\u3002",                                                                                                                                                          // %d item(s) need your decision right now.
	narrationTopFocus:                "\u5f53\u524d\u9996\u8981\u7126\u70b9\uff1a%s\u3002",                                                                                                                                                                                                      // Top focus right now: %s.
	narrationLatestMoment:            "\u6700\u65b0\u91cd\u8981\u8fdb\u5c55\uff1a%s\u3002",                                                                                                                                                                                                      // Latest high-signal update: %s.
	highlightNeedsYou:                "\u5f85\u4f60\u5904\u7406\uff1a%s\uff08%s\uff09",                                                                                                                                                                                                          // Action needed: %s (%s)
	highlightCheckpointReady:         "\u5f85\u6838\u9a8c\u6210\u679c\uff1a%s \u2014\u2014 \u5173\u8054\u4efb\u52a1\u5df2\u5b8c\u6210\uff0c\u53ef\u524d\u5f80\u5c01\u5b58\u8bc1\u636e",                                                                                                          // Ready to verify: %s — seal local proof on your Goal
	highlightGoalDrift:               "\u8282\u594f\u63d0\u9192\uff1a%s \u2014\u2014 %s",                                                                                                                                                                                                        // Rhythm alert: %s — %s
	highlightTopSpark:                "\u9ad8\u5951\u5408\u65b0\u70b9\u5b50\uff1a%s\uff08\u5951\u5408\u5ea6 %d%%\uff09",                                                                                                                                                                         // Top fresh spark: %s (%d%% fit)
	highlightCompletedWork:           "\u8fd1\u671f\u5df2\u5b8c\u6210\uff1a%s",                                                                                                                                                                                                                  // Completed recently: %s
	focusGoalSubtitle:                "\u5df2\u6838\u9a8c %d%% \u00b7 %s\u5de1\u68c0",                                                                                                                                                                                                           // %d%% verified · %s cadence
	focusGoalLockedSubtitle:          "\u5df2\u9501\u6807\u51c6 v%d \u00b7 %s",                                                                                                                                                                                                                  // Contract v%d locked · %s
	focusGoalReasonSubtitle:          "%s \u00b7 \u5df2\u6838\u9a8c %d%%",                                                                                                                                                                                                                       // %s · %d%% verified
	focusWorkItemSubtitle:            "\u4efb\u52a1 #%d \u00b7 %s",                                                                                                                                                                                                                              // Task #%d · %s priority
	focusWorkItemApprovalSubtitle:    "\u4efb\u52a1 #%d \u7b49\u5f85\u4f60\u7684\u6279\u51c6 \u00b7 %s",                                                                                                                                                                                         // Task #%d awaiting your approval · %s priority
	focusWorkItemFailedSubtitle:      "\u4efb\u52a1 #%d \u6267\u884c\u5931\u8d25\u5f85\u6392\u67e5 \u00b7 %s",                                                                                                                                                                                   // Task #%d failed and needs recovery · %s priority
	momentCheckpointVerifiedSummary:  "\u5df2\u6309\u9a8c\u6536\u6807\u51c6 v%d \u5b8c\u6210\u6838\u9a8c\uff08\u76ee\u6807\u603b\u8fdb\u5ea6 %d%%\uff09\u3002",                                                                                                                                  // Verified against contract rev #%d (%d%% goal progress).
	momentCheckpointReadySummary:     "\u5173\u8054\u4efb\u52a1 #%d\u300c%s\u300d\u5df2\u5b8c\u6210\uff0c\u8bf7\u6838\u9a8c\u5e76\u5c01\u5b58\u672c\u5730\u8bc1\u636e\u3002",                                                                                                                    // Linked task #%d (%s) completed — verify and seal local proof on
	momentCheckpointReadyProofLabel:  "\u4efb\u52a1 #%d \u5df2\u5b8c\u6210",                                                                                                                                                                                                                     // Task #%d completed
	momentCheckpointReadyProofDetail: "\u8bf7\u5bf9\u7167\u6807\u51c6 v%[2]d \u6838\u9a8c\u68c0\u67e5\u70b9\u300c%[1]s\u300d\u3002",                                                                                                                                                             // Verify checkpoint %[1]q against contract rev #%[2]d.
	momentContractRevLabel:           "\u6807\u51c6 v%d",                                                                                                                                                                                                                                        // Contract rev #%d
	momentGoalDriftFallback:          "\u8be5\u76ee\u6807\u8282\u594f\u51fa\u73b0\u504f\u79fb\uff0c\u9700\u8981\u4f60\u8c03\u6574\u4f18\u5148\u7ea7\u6216\u8865\u5145\u6838\u9a8c\u8bc1\u636e\u3002",                                                                                            // Goal rhythm needs your steer or checkpoint evidence.
	momentPercentComplete:            "\u5df2\u5b8c\u6210 %d%%",                                                                                                                                                                                                                                 // %d%% complete
	momentGoalDriftDetail:            "\u5de1\u68c0\u8282\u594f\uff1a%s \u00b7 \u539f\u56e0\uff1a%s",                                                                                                                                                                                            // Cadence: %s · Reason: %s
	momentTaskSummary:                "\u4efb\u52a1 #%d \u00b7 %s\uff08%s\uff09\u3002",                                                                                                                                                                                                          // Task #%d · %s (%s priority).
	momentTaskLabel:                  "\u4efb\u52a1 #%d",                                                                                                                                                                                                                                        // Task #%d
	momentTaskDetail:                 "\u72b6\u6001\uff1a%s \u00b7 \u4f18\u5148\u7ea7\uff1a%s",                                                                                                                                                                                                  // State: %s · Priority: %s
	momentIdeaFitLabel:               "\u5951\u5408\u5ea6 %d%%",                                                                                                                                                                                                                                 // %d%% signal fit
	momentMeetingFallbackTitle:       "\u5df2\u5f52\u6863\u672c\u5730\u4f1a\u8bae",                                                                                                                                                                                                              // Finalized local meeting
	momentMeetingActionPrefix:        "\u884c\u52a8\u9879\uff1a%s",                                                                                                                                                                                                                              // Action items: %s
	momentMeetingFallbackSummary:     "\u4f1a\u8bae\u5185\u5bb9\u5df2\u5728\u672c\u5730\u8f6c\u5199\u5e76\u5f52\u6863\u81f3\u8d44\u6599\u5e93\uff0c\u53ef\u63d0\u70bc\u8ddf\u8fdb\u4e8b\u9879\u3002",                                                                                            // Meeting audio transcribed and archived locally in your Library.
	momentLocalTranscript:            "\u672c\u5730\u8f6c\u5199",                                                                                                                                                                                                                                // Local transcript
	momentPocketTitle:                "\u968f\u624b\u8bb0 \u00b7 %s",                                                                                                                                                                                                                            // Pocket Note · %s
	momentLocalScratchpad:            "\u672c\u5730\u968f\u624b\u8bb0",                                                                                                                                                                                                                          // Local scratchpad
	momentDaysObserved:               "\u5df2\u89c2\u5bdf %d/%d \u5929",                                                                                                                                                                                                                         // %d/%d days observed
	momentWikiProposalTitle:          "\u5f85\u5ba1\u6838 Wiki \u63d0\u6848\uff1a%s",                                                                                                                                                                                                            // Wiki proposal: %s
	momentWikiProposalSummary:        "\u6d89\u53ca\u9875\u9762 %s\uff0c\u7b49\u5f85\u4f60\u5ba1\u6838\u5e76\u5408\u5e76\u5230\u4e2a\u4eba Wiki\u3002",                                                                                                                                          // Pending update for %s — review and merge into your Personal Wiki
	momentWikiProposalProofLabel:     "\u5f85\u5ba1\u6838\u63d0\u6848",                                                                                                                                                                                                                          // Pending wiki review
	momentAutomationFailedTitle:      "\u81ea\u52a8\u5316\u6267\u884c\u5931\u8d25\uff1a%s",                                                                                                                                                                                                      // Automation failed: %s
	momentAutomationFailedSummary:    "\u6700\u8fd1\u4e00\u6b21\u8fd0\u884c\u5931\u8d25\uff1a%s",                                                                                                                                                                                                // Recent run failed: %s
	momentAutomationFailedFallback:   "\u8be5\u81ea\u52a8\u5316\u6700\u8fd1\u4e00\u6b21\u8fd0\u884c\u5931\u8d25\uff0c\u9700\u8981\u6392\u67e5\u914d\u7f6e\u6216\u8f93\u5165\u6e90\u3002",                                                                                                        // Recent automation run failed and needs inspection.
	momentAutomationSucceededTitle:   "\u81ea\u52a8\u5316\u5df2\u5b8c\u6210\uff1a%s",                                                                                                                                                                                                            // Automation finished: %s
	momentAutomationProofFailed:      "\u8fd0\u884c\u5931\u8d25",                                                                                                                                                                                                                                // Run failed
	momentAutomationProofSucceeded:   "\u8fd0\u884c\u5b8c\u6210",                                                                                                                                                                                                                                // Run succeeded
	momentConversationTitle:          "\u5bf9\u8bdd\u7ebf\u7d22 \u00b7 %s",                                                                                                                                                                                                                      // Conversation highlight · %s
	momentConversationFallbackRoom:   "\u5de5\u4f5c\u533a\u5bf9\u8bdd",                                                                                                                                                                                                                          // Workspace chat
	momentConversationProofLabel:     "\u8fd1\u671f\u5bf9\u8bdd",                                                                                                                                                                                                                                // Recent discussion
	feedbackFallbackSubject:          "\u52a8\u6001\u66f4\u65b0",                                                                                                                                                                                                                                // Moments update
	feedbackRuleTellSooner:           "%s -> \u7acb\u5373\u63d0\u9192",                                                                                                                                                                                                                          // %s -> Tell now
	feedbackRuleLater:                "%s -> \u665a\u70b9\u8ddf\u8fdb",                                                                                                                                                                                                                          // %s -> Follow up later
	feedbackRuleSilent:               "%s -> \u4fdd\u6301\u9759\u9ed8",                                                                                                                                                                                                                          // %s -> Stay silent
	feedbackPocketPrefix:             "- [\u52a8\u6001] ",                                                                                                                                                                                                                                       // - [Moment]
	ideaWorkItemWhyUnlinked:          "\u4efb\u52a1 #%d\uff08%s\uff0c%s\uff09\u5c1a\u672a\u5173\u8054\u5230\u4efb\u4f55\u76ee\u6807\uff0c\u5bb9\u6613\u5728\u96f6\u6563\u5904\u7406\u4e2d\u5931\u53bb\u4e3b\u7ebf\u3002",                                                                        // Task #%d (%s, %s priority) has no linked Goal yet.
	ideaWorkItemWhyFailed:            "\u4efb\u52a1 #%d \u6267\u884c\u5931\u8d25\uff0c\u5efa\u8bae\u62c6\u89e3\u6062\u590d\u65b9\u6848\u5e76\u8bbe\u7f6e\u53ef\u9a8c\u8bc1\u68c0\u67e5\u70b9\u3002",                                                                                             // Task #%d failed and needs a clearer recovery contract or retry s
	ideaWorkItemWhyStalled:           "\u4efb\u52a1 #%d \u5df2\u5904\u4e8e\u300c%s\u300d\u72b6\u6001 %d \u5929\uff0c\u5c1a\u672a\u5f62\u6210\u95ed\u73af\u3002",                                                                                                                                 // Task #%d has stayed %s for %d days without closing the loop.
	ideaWorkItemSummaryFallback:      "\u5c06\u8fd9\u9879\u672a\u95ed\u73af\u4efb\u52a1\u6c89\u6dc0\u4e3a\u6709\u660e\u786e\u5b8c\u6210\u5b9a\u4e49\u548c\u68c0\u67e5\u70b9\u7684\u65b9\u6848\uff0c\u907f\u514d\u53cd\u590d\u6401\u7f6e\u3002",                                                  // Turn this stalled or unlinked task into a scoped local brief wit
	ideaWorkItemFirstStep:            "\u660e\u786e\u53ef\u9a8c\u8bc1\u7684\u5b8c\u6210\u6807\u51c6\uff0c\u6216\u628a\u6700\u5c0f\u53ef\u6267\u884c\u7b2c\u4e00\u6b65\u4ea4\u7ed9 Another Me \u63a8\u8fdb\u3002",                                                                                // Define verifiable completion criteria or assign the next step.
	ideaWorkItemFailedFirstStep:      "\u67e5\u770b\u4efb\u52a1 #%d \u7684\u5931\u8d25\u539f\u56e0\uff0c\u5b9a\u4f4d\u6839\u56e0\u540e\u8865\u5145\u9a8c\u8bc1\u6b65\u9aa4\u5e76\u91cd\u65b0\u8fd0\u884c\u3002",                                                                                 // Inspect the failure log on task #%d, fix the root cause, and re-
	ideaPocketEvidenceLabel:          "\u968f\u624b\u8bb0 \u00b7 %s",                                                                                                                                                                                                                            // Pocket Note · %s
	ideaPocketSummary:                "\u8bb0\u5f55\u4e8e %s \u7684\u968f\u624b\u8bb0\u3002\u53ef\u5c06\u8fd9\u6761\u7075\u611f\u8fdb\u4e00\u6b65\u660e\u786e\u4e3a\u53ef\u6267\u884c\u65b9\u6848\u6216\u957f\u671f\u76ee\u6807\u3002",                                                          // Captured in Pocket Notes on %s. Expand this hunch into a plan.
	ideaPocketWhyNow:                 "%s \u8bb0\u4e0b\u7684\u60f3\u6cd5\u5c1a\u672a\u8f6c\u5316\u4e3a\u4efb\u52a1\u6216\u76ee\u6807\uff0c\u8d81\u4e0a\u4e0b\u6587\u65b0\u9c9c\u53ca\u65f6\u843d\u5730\u3002",                                                                                   // Recent Pocket Note from %s not yet linked to any active Goal or
	ideaPocketFirstStep:              "\u8ba9 Another Me \u68c0\u7d22\u76f8\u5173\u4e2a\u4eba Wiki \u4e0e\u8fd1\u671f\u8bb0\u5f55\uff0c\u5148\u8349\u62df\u4e00\u4e2a\u4e09\u6b65\u843d\u5730\u8ba1\u5212\u3002",                                                                                // Ask Another Me to gather related Wiki notes and draft a minimal
	ideaMeetingFallbackTitle:         "\u8fd1\u671f\u672c\u5730\u4f1a\u8bae",                                                                                                                                                                                                                    // Recent recorded meeting
	ideaMeetingWhyCount:              "%s \u7ed3\u675f\u7684\u4f1a\u8bae\u4ea7\u51fa %d \u9879\u5f85\u8ddf\u8fdb\u884c\u52a8\u9879\uff0c\u5c1a\u672a\u7eb3\u5165\u76ee\u6807\u8ddf\u8e2a\u3002",                                                                                                 // Finalized meeting from %s surfaced %d action items awaiting foll
	ideaMeetingWhyOpen:               "%s \u7ed3\u675f\u7684\u4f1a\u8bae\u5305\u542b\u5f85\u843d\u5b9e\u7ed3\u8bba\u4e0e\u8ddf\u8fdb\u4e8b\u9879\u3002",                                                                                                                                         // Finalized meeting from %s contains decisions and follow-ups read
	ideaMeetingSummaryFallback:       "\u628a\u672c\u6b21\u4f1a\u8bae\u8fbe\u6210\u7684\u7ed3\u8bba\u4e0e\u884c\u52a8\u9879\u62c6\u89e3\u4e3a\u53ef\u9a8c\u8bc1\u68c0\u67e5\u70b9\uff0c\u786e\u4fdd\u9010\u9879\u95ed\u73af\u3002",                                                              // Turn the decisions and follow-ups from this meeting into verifia
	ideaMeetingFirstStepFallback:     "\u63d0\u53d6\u4f1a\u8bae\u7eaa\u8981\u4e2d\u7684\u6838\u5fc3\u627f\u8bfa\uff0c\u9010\u4e00\u5173\u8054\u4efb\u52a1\u5e76\u8bb0\u5f55\u5b8c\u6210\u8bc1\u636e\u3002",                                                                                      // Extract the top commitments from the meeting notes and verify ea
	ideaUndercurrentEvidenceLabel:    "\u751f\u6d3b\u6f5c\u6d41 \u00b7 %s",                                                                                                                                                                                                                      // Undercurrent · %s
	ideaUndercurrentWhyNow:           "\u5728\u751f\u6d3b\u70bc\u91d1\u4e2d\u8fde\u7eed\u89c2\u5bdf\u4e86 %d/%d \u4e2a\u6d3b\u8dc3\u65e5\uff0c\u5df2\u5f62\u6210\u7a33\u5b9a\u8282\u5f8b\u4fe1\u53f7\u3002",                                                                                     // Observed across %d/%d active days in Life Alchemy.
	ideaUndercurrentFirstStep:        "\u5347\u683c\u4e3a\u6bcf\u5468\u5de1\u68c0\u76ee\u6807\uff0c\u5e76\u8bbe\u7f6e\u5b89\u9759\u65f6\u6bb5\u62a4\u680f\u4ee5\u6301\u7eed\u5de9\u56fa\u8282\u5f8b\u3002",                                                                                      // Promote to a quiet weekly Goal with calm review boundaries.
	ideaCrossSourceSummary:           "\u6765\u81ea%s\u7684\u591a\u6761\u672c\u5730\u8bb0\u5f55\u90fd\u6307\u5411\u540c\u4e00\u4e3b\u9898\uff0c\u5efa\u8bae\u6574\u5408\u4e3a\u4e00\u4e2a\u6e05\u6670\u7684\u53ef\u6267\u884c\u65b9\u6848\u3002",                                                // Multiple local sources converged on this topic across %s. Consol
	ideaCrossSourceWhyNow:            "\u5728 %d \u6761\u672c\u5730\u8bb0\u5f55\u4e2d\u68c0\u6d4b\u5230\u8de8\u6e90\u4e3b\u9898\u5171\u632f\uff08%s\uff09\uff0c\u8bf4\u660e\u8be5\u8bae\u9898\u503c\u5f97\u4f18\u5148\u63a8\u8fdb\u3002",                                                        // Cross-source overlap detected across %d local records (%s).
	ideaCrossSourceFirstStep:         "\u8ba9 Another Me \u7efc\u5408\u8fd9\u4e9b\u5173\u8054\u8bb0\u5f55\uff0c\u63d0\u70bc\u95ee\u9898\u6e05\u5355\u5e76\u4ea7\u51fa\u9996\u4e2a\u53ef\u9a8c\u8bc1\u91cc\u7a0b\u7891\u3002",                                                                    // Ask Another Me to synthesize these linked local sources into one
	ideaWikiSemanticWhyNow:           "\u4e0e\u53e6\u5916 %d \u7bc7\u4e2a\u4eba Wiki \u9875\u9762\u5b58\u5728\u4e3b\u9898\u5173\u8054\uff0c\u9002\u5408\u6c47\u603b\u4e3a\u7ed3\u6784\u5316\u4e13\u9898\u3002",                                                                                  // Semantically linked with %d related Personal Wiki pages.
	ideaWikiSingleWhyNow:             "\u8fd1\u671f\u66f4\u65b0\u7684\u4e2a\u4eba Wiki \u4e3b\u9898\uff0c\u53ef\u8fdb\u4e00\u6b65\u8854\u63a5\u4e3a\u5177\u4f53\u76ee\u6807\u6216\u63a8\u8fdb\u4efb\u52a1\u3002",                                                                                // Recent Personal Wiki entry ready to connect with your active Goa
	ideaWikiSummaryFallback:          "\u4e2a\u4eba Wiki \u5df2\u6c89\u6dc0\u8be5\u4e3b\u9898\u7684\u80cc\u666f\u8d44\u6599\uff0c\u53ef\u8f6c\u5316\u4e3a\u53ef\u6267\u884c\u7684\u76ee\u6807\u7b80\u62a5\u6216\u68c0\u67e5\u6e05\u5355\u3002",                                                  // Your Personal Wiki captured structured notes on this topic. Turn
	ideaWikiFirstStep:                "\u8ba9 Another Me \u4e32\u8054\u76f8\u5173 Wiki \u9875\u9762\u5e76\u63d0\u51fa\u4e0b\u4e00\u6b65\u6700\u5c0f\u9a8c\u8bc1\u52a8\u4f5c\u3002",                                                                                                              // Ask Another Me to cross-link related Wiki pages and propose a co
	ideaWikiProposalWhyNow:           "\u5f85\u5ba1\u6838\u7684 Wiki \u63d0\u6848\uff08%s\uff09\u6307\u51fa\u4e86\u5177\u4f53\u7684\u77e5\u8bc6\u8865\u5145\u6216\u6d41\u7a0b\u6539\u8fdb\u70b9\u3002",                                                                                          // Pending Wiki proposal on %s reflects a concrete knowledge or wor
	ideaWikiProposalFirstStep:        "\u5148\u5ba1\u6838\u5e76\u5408\u5e76\u8fd9\u6761 Wiki \u63d0\u6848\uff0c\u518d\u786e\u8ba4\u662f\u5426\u9700\u8981\u6d3e\u751f\u540e\u7eed\u6267\u884c\u4efb\u52a1\u3002",                                                                                // Review and merge the pending Wiki proposal, then confirm whether
	ideaConversationEvidenceLabel:    "\u5bf9\u8bdd \u00b7 %s",                                                                                                                                                                                                                                  // Chat · %s
	ideaConversationSummary:          "\u63d0\u70bc\u81ea\u4f60\u5728\u300c%s\u300d\u4e2d\u7684\u8fd1\u671f\u5bf9\u8bdd\uff0c\u5efa\u8bae\u8d81\u4e0a\u4e0b\u6587\u6e05\u6670\u8f6c\u5316\u4e3a\u7ed3\u6784\u5316\u70b9\u5b50\u6216\u4efb\u52a1\u3002",                                          // Surfaced in your recent conversation in %s. Capture the core int
	ideaConversationWhyNow:           "\u8fd1\u671f\u5728\u5bf9\u8bdd\uff08%s\uff09\u4e2d\u660e\u786e\u63d0\u5230\u4f46\u5c1a\u672a\u5efa\u5355\u6216\u7eb3\u5165\u76ee\u6807\u8ddf\u8fdb\u3002",                                                                                                // Mentioned in recent workspace chat (%s) without a linked task or
	ideaConversationFirstStep:        "\u8ba9 Another Me \u6574\u7406\u5bf9\u8bdd\u4e0a\u4e0b\u6587\u5e76\u62c6\u51fa\u7b2c\u4e00\u6b65\u53ef\u6267\u884c\u4efb\u52a1\u3002",                                                                                                                    // Clarify the exact deliverable with Another Me and convert it int
	ideaDocumentEvidenceLabel:        "\u6587\u6863 \u00b7 %s",                                                                                                                                                                                                                                  // Document · %s
	ideaDocumentSummary:              "\u8fd1\u671f\u66f4\u65b0\u7684\u5de5\u4f5c\u533a\u6587\u6863\u5305\u542b\u5f85\u63a8\u8fdb\u65b9\u6848\uff0c\u9002\u5408\u63d0\u70bc\u51fa\u5173\u952e\u68c0\u67e5\u70b9\u6301\u7eed\u8ddf\u8e2a\u3002",                                                  // Recently updated workspace document ready to turn into concrete
	ideaDocumentWhyNow:               "\u6587\u6863\u8fd1\u671f\u521a\u6709\u66f4\u65b0\uff08%s\uff09\uff0c\u4f46\u5c1a\u672a\u7ed1\u5b9a\u5230\u8fdb\u884c\u4e2d\u7684\u76ee\u6807\u3002",                                                                                                      // Updated document (%s) has no linked active Goal yet.
	ideaDocumentFirstStep:            "\u4ece\u8be5\u6587\u6863\u4e2d\u63d0\u70bc 2 \u5230 3 \u6761\u53ef\u9a8c\u8bc1\u9a8c\u6536\u6807\u51c6\u5e76\u5347\u683c\u4e3a\u76ee\u6807\u3002",                                                                                                        // Extract 2-3 verifiable acceptance criteria from this document an
	ideaAutomationWhyFailed:          "\u81ea\u52a8\u5316\u300c%s\u300d\u8fd1\u671f\u8fd0\u884c\u5931\u8d25\uff0c\u5efa\u8bae\u6392\u67e5\u6545\u969c\u5e76\u52a0\u56fa\u7a33\u5b9a\u6027\u3002",                                                                                                // Automation %q failed recently — fix its trigger or workflow to r
	ideaAutomationFirstStep:          "\u67e5\u770b\u8be5\u81ea\u52a8\u5316\u7684\u5931\u8d25\u65e5\u5fd7\uff0c\u4fee\u590d\u4f9d\u8d56\u6216\u89c4\u5219\u540e\u624b\u52a8\u91cd\u8dd1\u9a8c\u8bc1\u3002",                                                                                      // Inspect the failed run output in chat, repair the broken depende
	tagFollowUp:                      "\u8ddf\u8fdb",                                                                                                                                                                                                                                            // follow-up
	tagTask:                          "\u4efb\u52a1",                                                                                                                                                                                                                                            // task
	tagPocketNote:                    "\u968f\u624b\u8bb0",                                                                                                                                                                                                                                      // pocket-note
	tagCapture:                       "\u7075\u611f",                                                                                                                                                                                                                                            // capture
	tagMeeting:                       "\u4f1a\u8bae",                                                                                                                                                                                                                                            // meeting
	tagCommitments:                   "\u627f\u8bfa\u95ed\u73af",                                                                                                                                                                                                                                // commitments
	tagRhythm:                        "\u8282\u5f8b",                                                                                                                                                                                                                                            // rhythm
	tagUndercurrent:                  "\u6f5c\u6d41\u89c2\u5bdf",                                                                                                                                                                                                                                // undercurrent
	tagWiki:                          "\u77e5\u8bc6\u5e93",                                                                                                                                                                                                                                      // wiki
	tagSynthesis:                     "\u7efc\u5408\u63d0\u70bc",                                                                                                                                                                                                                                // synthesis
	tagCrossSource:                   "\u8de8\u6e90\u5171\u632f",                                                                                                                                                                                                                                // cross-source
	tagConversation:                  "\u5bf9\u8bdd\u7ebf\u7d22",                                                                                                                                                                                                                                // conversation
	tagDocument:                      "\u6587\u6863\u6c89\u6dc0",                                                                                                                                                                                                                                // document
	tagAutomation:                    "\u81ea\u52a8\u5316",                                                                                                                                                                                                                                      // automation
	tagReliability:                   "\u7a33\u5b9a\u6027",                                                                                                                                                                                                                                      // reliability
	healthApprovalNeeded:             "\u6709\u5173\u8054\u4efb\u52a1\u6b63\u5728\u7b49\u5f85\u4f60\u7684\u6279\u51c6\u3002",                                                                                                                                                                    // A linked task is waiting for your approval.
	healthWorkItemFailed:             "\u6709\u5173\u8054\u4efb\u52a1\u6267\u884c\u5931\u8d25\uff0c\u9700\u8981\u4f60\u6392\u67e5\u5904\u7406\u3002",                                                                                                                                            // A linked task failed and needs your review.
	healthWorkItemWaiting:            "\u6709\u5173\u8054\u4efb\u52a1\u6b63\u5728\u7b49\u5f85\u8865\u5145\u4fe1\u606f\u6216\u8f93\u5165\u3002",                                                                                                                                                  // A linked task is currently waiting on input.
	healthCheckpointReady:            "\u5173\u8054\u4efb\u52a1\u5df2\u5b8c\u6210\uff0c\u8bf7\u524d\u5f80\u6838\u9a8c\u68c0\u67e5\u70b9\u5e76\u5c01\u5b58\u672c\u5730\u8bc1\u636e\u3002",                                                                                                        // A linked task completed — verify the checkpoint with local proof
	healthPastTargetDate:             "\u5df2\u8d85\u8fc7\u76ee\u6807\u65e5\u671f %s\uff0c\u5f53\u524d\u5df2\u6838\u9a8c\u8fdb\u5ea6\u4e3a %d%%\u3002",                                                                                                                                          // Target date %s has passed with %d%% verified.
	healthCadenceOverdue:             "\u5df2\u8d85\u8fc7\u300c%s\u300d\u5de1\u68c0\u5468\u671f\u672a\u66f4\u65b0\u8fdb\u5c55\uff0c\u5efa\u8bae\u53ca\u65f6\u590d\u76d8\u3002",                                                                                                                  // No recent %s check-in recorded for this Goal.
	healthBehindSchedule:             "\u5f53\u524d\u5df2\u6838\u9a8c\u8fdb\u5ea6\uff08%d%%\uff09\u843d\u540e\u4e8e\u76ee\u6807\u65e5 %s \u7684\u65f6\u95f4\u7ebf\u3002",                                                                                                                        // Progress (%d%%) is trailing behind the %s target date.
	goalDefaultFirstStep:             "\u5b8c\u6210\u524d\u671f\u73b0\u72b6\u68b3\u7406\u5e76\u8bb0\u5f55\u672c\u5730\u57fa\u7ebf\u8bc1\u636e",                                                                                                                                                  // Complete the initial local baseline check and capture evidence
	goalDefaultFinalCheckpoint:       "\u4f7f\u7528\u672c\u5730\u53ef\u9a8c\u8bc1\u8bc1\u636e\u5b8c\u6210\u6700\u7ec8\u6210\u679c\u9a8c\u6536",                                                                                                                                                  // Verify final outcome with host-side local evidence
	goalDefaultWritePolicy:           "\u4ec5\u672c\u5730\u8d77\u8349\uff1b\u5916\u53d1\u524d\u5148\u8be2\u95ee\u6211",                                                                                                                                                                          // Draft locally; ask before sending externally
	goalDefaultQuietHours:            "\u672c\u5730 22:00 - 08:00",                                                                                                                                                                                                                              // 22:00 - 08:00 local
	goalSpawnWritePolicy:             "\u5199\u5165\u4e0e\u5916\u53d1\u7b56\u7565\uff1a%s",                                                                                                                                                                                                      // Write policy: %s
	goalSpawnBudgetCap:               "\u9884\u7b97/\u52a8\u4f5c\u4e0a\u9650\uff1a%s",                                                                                                                                                                                                           // Budget cap: %s
	goalSpawnQuietHours:              "\u9759\u9ed8\u65f6\u6bb5\uff1a%s",                                                                                                                                                                                                                        // Quiet hours: %s
	goalSpawnNotes:                   "\u62a4\u680f\u8bf4\u660e\uff1a%s",                                                                                                                                                                                                                        // Notes: %s
	goalSpawnBoundariesHeader:        "\u76ee\u6807\u6807\u51c6 v%d \u6267\u884c\u8fb9\u754c\uff1a\n- %s",                                                                                                                                                                                       // Goal contract rev #%d boundaries: - %s
	goalNextVerifyCheckpoint:         "\u5173\u8054\u4efb\u52a1 #%d \u5df2\u5b8c\u6210\uff0c\u5efa\u8bae\u7acb\u5373\u6838\u9a8c\u68c0\u67e5\u70b9\u300c%s\u300d\u5e76\u5c01\u5b58\u672c\u5730\u8bc1\u636e\u3002",                                                                               // Task #%d finished — verify checkpoint %q and seal local proof.
	goalNextApproveTask:              "\u5173\u8054\u4efb\u52a1 #%d\u300c%s\u300d\u6b63\u5728\u7b49\u5f85\u4f60\u7684\u6279\u51c6\uff0c\u786e\u8ba4\u540e\u5373\u53ef\u7ee7\u7eed\u63a8\u8fdb\u3002",                                                                                            // Review and approve linked task #%d (%s) so execution can continu
	goalNextReviewFailed:             "\u5173\u8054\u4efb\u52a1 #%d\u300c%s\u300d\u6267\u884c\u5931\u8d25\uff0c\u5efa\u8bae\u5148\u6392\u67e5\u5931\u8d25\u539f\u56e0\u518d\u91cd\u8dd1\u6062\u590d\u3002",                                                                                      // Inspect failed task #%d (%s) and dispatch a recovery step.
	goalNextUnblockTask:              "\u5173\u8054\u4efb\u52a1 #%d\u300c%s\u300d\u5904\u4e8e\u7b49\u5f85\u8f93\u5165\u72b6\u6001\uff0c\u8865\u5145\u4e0a\u4e0b\u6587\u5373\u53ef\u89e3\u9664\u963b\u585e\u3002",                                                                                // Provide missing input on waiting task #%d (%s) to unblock progre
	goalNextMarkAchieved:             "\u5168\u90e8\u68c0\u67e5\u70b9\u5df2\u6838\u9a8c\u901a\u8fc7\uff0c\u53ef\u4ee5\u5c06\u8be5\u76ee\u6807\u6807\u8bb0\u4e3a\u300c\u5df2\u8fbe\u6210\u300d\u3002",                                                                                            // All checkpoints are verified — mark this Goal as achieved.
	goalNextLockContract:             "\u786e\u8ba4\u9a8c\u6536\u68c0\u67e5\u70b9\u4e0e\u62a4\u680f\u65e0\u8bef\u540e\uff0c\u5efa\u8bae\u5148\u9501\u5b9a\u6807\u51c6\u518d\u4ea4\u7531 Another Me \u63a8\u8fdb\u3002",                                                                          // Review your acceptance checkpoints and lock the criteria before
	goalNextSpawnTask:                "\u4e3a\u672a\u542f\u52a8\u7684\u68c0\u67e5\u70b9\u300c%s\u300d\u6d3e\u53d1\u5de5\u4f5c\u9879\uff0c\u4ea4\u7ed9 Another Me \u5f00\u59cb\u6267\u884c\u3002",                                                                                                // Spawn a Work Item for checkpoint %q so Another Me can start exec
	goalNextSpawnFirstTask:           "\u4e3a\u8be5\u76ee\u6807\u8865\u5145\u53ef\u9a8c\u8bc1\u68c0\u67e5\u70b9\uff0c\u6216\u76f4\u63a5\u6d3e\u53d1\u9996\u4e2a\u5de5\u4f5c\u9879\u542f\u52a8\u63a8\u8fdb\u3002",                                                                                // Break down this Goal into its first linked Work Item or add veri
	goalNextCheckin:                  "\u8be5\u76ee\u6807\u5f53\u524d\u8fdb\u5ea6\u504f\u79bb\uff08%s\uff09\uff0c\u5efa\u8bae\u5411 Another Me \u53d1\u9001\u8f6c\u5411\u6307\u4ee4\u6216\u66f4\u65b0\u91cc\u7a0b\u7891\u3002",                                                                  // This Goal is drifting (%s) — send a steering update or adjust th
	goalNextMonitor:                  "\u5173\u8054\u4efb\u52a1 #%d\u300c%s\u300d\u6b63\u5728\u63a8\u8fdb\u4e2d\uff0c\u5b8c\u6210\u540e\u5373\u53ef\u6838\u9a8c\u5bf9\u5e94\u68c0\u67e5\u70b9\u3002",                                                                                            // Linked task #%d (%s) is in progress — verify its checkpoint once
	goalRecFromIdeaRationale:         "\u6765\u81ea\u300c%s\u300d\u7684\u9ad8\u5951\u5408\u70b9\u5b50\uff08\u5951\u5408\u5ea6 %d%%\uff09\uff1a%s",                                                                                                                                               // High-signal %s spark (%d%% fit): %s
	goalRecFromTasksTitle:            "\u95ed\u73af\u300c%[2]s\u300d\u76f8\u5173\u7684 %[1]d \u9879\u5f85\u529e\u4efb\u52a1",                                                                                                                                                                    // Close %[1]d open tasks around %[2]s
	goalRecFromTasksOutcome:          "\u5c06\u56f4\u7ed5\u8be5\u4e3b\u9898\u7684 %d \u9879\u96f6\u6563/\u505c\u6ede\u4efb\u52a1\u7edf\u4e00\u6536\u53e3\uff0c\u6309\u53ef\u9a8c\u8bc1\u6807\u51c6\u9010\u4e00\u5b8c\u6210\u95ed\u73af\u3002",                                                   // Consolidate and finish %d unlinked open/stalled tasks around thi
	goalRecFromTasksRationale:        "\u68c0\u6d4b\u5230 %d \u9879\u56f4\u7ed5\u540c\u4e00\u4e3b\u9898\u7684\u5f85\u529e\u6216\u505c\u6ede\u4efb\u52a1\u5c1a\u672a\u7eb3\u5165\u76ee\u6807\u7edf\u7b79\u3002",                                                                                  // %d active or stalled Work Items share this topic without an umbr
	goalRecCheckpointAuditTasks:      "\u68b3\u7406\u5173\u8054\u4efb\u52a1\u5e76\u786e\u8ba4\u4f18\u5148\u987a\u5e8f",                                                                                                                                                                          // Triage linked tasks and confirm priority order
	goalRecCheckpointCloseTasks:      "\u5b8c\u6210\u6838\u5fc3\u5173\u8054\u4efb\u52a1\u5e76\u6e05\u96f6\u5931\u8d25\u963b\u585e\u9879",                                                                                                                                                        // Complete core linked Work Items with zero open failures
	goalRecFromSignalsRationale:      "\u8be5\u4e3b\u9898\u5df2\u5728 %d \u4e2a\u672c\u5730\u6765\u6e90\uff08%s\uff09\u4e2d\u53cd\u590d\u51fa\u73b0\uff0c\u4f46\u5c1a\u672a\u5efa\u7acb\u5bf9\u5e94\u76ee\u6807\u3002",                                                                          // Recurring theme across %d local sources (%s) with no active Goal
	goalRecFromAutomationTitle:       "\u7a33\u5b9a\u5316\u81ea\u52a8\u5316\u6d41\u7a0b\uff1a%s",                                                                                                                                                                                                // Stabilize recurring automation: %s
	goalRecFromAutomationOutcome:     "\u5b9a\u4f4d\u5e76\u4fee\u590d\u81ea\u52a8\u5316\u300c%s\u300d\u7684\u8fd1\u671f\u5931\u8d25\u539f\u56e0\uff0c\u9a8c\u8bc1\u8fde\u7eed 3 \u6b21\u7a33\u5b9a\u65e0\u62a5\u9519\u8fd0\u884c\u3002",                                                         // Resolve recent failures in automation %q and verify 3 consecutiv
	goalRecFromAutomationRationale:   "\u81ea\u52a8\u5316\u300c%s\u300d\u8fd1\u671f\u51fa\u73b0\u5931\u8d25\u8bb0\u5f55\uff0c\u5efa\u8bae\u8bbe\u4e3a\u76ee\u6807\u5f7b\u5e95\u4fee\u590d\u5e76\u8ddf\u8e2a\u7a33\u5b9a\u6027\u3002",                                                            // Automation %q failed recently and currently has no Goal tracking
	goalRecAutomationCp1:             "\u4ece\u6700\u8fd1\u5931\u8d25\u8fd0\u884c\u8bb0\u5f55\u4e2d\u5b9a\u4f4d\u6839\u56e0",                                                                                                                                                                    // Diagnose failure cause from recent run output
	goalRecAutomationCp2:             "\u4fee\u590d\u914d\u7f6e\u6216\u4f9d\u8d56\u5e76\u5b8c\u6210\u4e00\u6b21\u624b\u52a8\u91cd\u8dd1\u9a8c\u8bc1",                                                                                                                                            // Fix configuration or dependency and pass a manual re-run
	goalRecAutomationCp3:             "\u6838\u9a8c\u8fde\u7eed 3 \u6b21\u5b9a\u65f6\u8fd0\u884c\u7a33\u5b9a\u6210\u529f",                                                                                                                                                                       // Verify 3 consecutive clean scheduled runs
	goalRecFromWikiBacklogTitle:      "\u5ba1\u6838\u5e76\u5408\u5e76 %d \u6761\u5f85\u5904\u7406\u4e2a\u4eba Wiki \u63d0\u6848",                                                                                                                                                                // Review and merge %d pending Personal Wiki proposals
	goalRecFromWikiBacklogOutcome:    "\u6e05\u7a7a\u5f53\u524d\u79ef\u538b\u7684\u4e2a\u4eba Wiki \u5199\u5165\u63d0\u6848\uff0c\u4fdd\u6301\u4e2a\u4eba\u77e5\u8bc6\u5e93\u4e0e\u6700\u65b0\u4e8b\u5b9e\u3001\u51b3\u7b56\u540c\u6b65\u3002",                                                  // Clear the pending Personal Wiki proposal queue so your knowledge
	goalRecFromWikiBacklogRationale:  "\u5f53\u524d\u6709 %d \u6761\u5f85\u5ba1\u6838\u7684\u4e2a\u4eba Wiki \u63d0\u6848\u5c1a\u672a\u5408\u5e76\u5904\u7406\u3002",                                                                                                                            // You have %d pending Wiki proposals awaiting review.
	goalRecWikiCp1:                   "\u9010\u6761\u6838\u5bf9 Wiki \u63d0\u6848\u5185\u5bb9\u4e0e\u5f15\u7528\u6765\u6e90",                                                                                                                                                                    // Review pending Wiki proposals and accept or refine citations
	goalRecWikiCp2:                   "\u6838\u9a8c\u53d1\u5e03\u540e\u7684\u4e2a\u4eba Wiki \u5df2\u5b8c\u6574\u6536\u5f55\u66f4\u65b0",                                                                                                                                                        // Verify published Personal Wiki reflects all accepted updates
	originManual:                     "\u624b\u52a8\u7075\u611f",                                                                                                                                                                                                                                // Manual spark
	originWikiCollision:              "Wiki \u5173\u8054",                                                                                                                                                                                                                                       // Wiki connection
	originLocalPattern:               "\u672c\u5730\u6a21\u5f0f",                                                                                                                                                                                                                                // Local pattern
	originPocketNote:                 "\u968f\u624b\u8bb0",                                                                                                                                                                                                                                      // Pocket note
	originUnmetPromise:               "\u672a\u95ed\u73af\u627f\u8bfa",                                                                                                                                                                                                                          // Unmet promise
	originUndercurrent:               "\u751f\u6d3b\u6f5c\u6d41",                                                                                                                                                                                                                                // Undercurrent
	originMeeting:                    "\u672c\u5730\u4f1a\u8bae",                                                                                                                                                                                                                                // Meeting
}

func pulseCopy(locale Locale) pulseStrings {
	if locale.IsChinese() {
		return pulseCopyZhCN
	}
	return pulseCopyEn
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
	default:
		return kind
	}
}
