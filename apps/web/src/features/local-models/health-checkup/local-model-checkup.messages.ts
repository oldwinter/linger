import { defineMessages } from "@/i18n/messages";

export const checkupMessages = defineMessages("localModelCheckup", {
  // Common headings & navigation
  modalTitle: "Local Model Checkup",
  modalDescription:
    "Measured from local runtime telemetry on this Local Computer. Every change saves a rollback snapshot first.",
  modalDescriptionSimple:
    "Checks how smoothly your local assistant runs on this Local Computer and keeps a backup before any change.",
  stripRegionAria: "Local model health checkup",
  openCheckupButton: "Review tuning plan",
  openCheckupWithCount: {
    one: "Review tuning plan ({count})",
    other: "Review tuning plan ({count})",
  },
  openReportButton: "View report",
  viewComparisonButton: "View comparison",
  tuningHistoryButton: "Tuning history",
  manualCheckupButton: "Run checkup",
  runNowButton: "Run checkup now",
  runningCheckupButton: "Checking…",
  tryCheckupButton: "Try checkup now",
  snoozeSevenDays: "Remind in 7 days",
  ignoreThisType: "Ignore this type",
  dismissNotice: "Dismiss",
  copyCommandButton: "Copy tuning command",
  commandCopied: "Copied",
  commandCopyFailed: "Could not copy command",
  offlineReadOnlyHint:
    "Local Computer is offline. You can inspect the cached report; actions resume once it reconnects.",
  nonOwnerReadOnlyHint:
    "Read-only summary. Only the owner of this Local Computer can inspect parameters or apply tuning.",
  externalEngineReadOnlyBadge: "External engine · Read-only",
  externalEngineReadOnlyHint:
    "Managed outside LingerX. Copy the command below and apply it in your local engine settings.",
  lowSampleWarningBadge: "Early sample · Reference only",
  lowSampleWarningNote:
    "Fewer than {min} valid turns have been recorded so far. Treat these recommendations as an early preview.",

  // L0 Strip states
  stripCollectingTitle: "Building your local performance baseline",
  stripCollectingProgress: "{current}/{target} turns · Auto-checkup when ready",
  stripCollectingSimple:
    "Learning how smoothly your assistant runs ({current}/{target} chats)",
  stripHealthyExpert:
    "Local model healthy · {windowDays}d avg {decodeRate} · TTFT {ttft} · No bottlenecks",
  stripHealthyNoMetrics: "Local model healthy · No bottlenecks detected",
  stripHealthySimple: "Your local assistant is running smoothly",
  stripAdvisoryTitle: {
    one: "1 tuning suggestion ready",
    other: "{count} tuning suggestions ready",
  },
  stripCriticalTitle: "Local model bottleneck needs attention",
  stripRegressedTitle: "Recent tuning slowed performance · Rollback ready",
  stripExternalTitle: "External engine tuning guidance ({engine})",
  stripExternalAdvisory: {
    one: "1 read-only tuning command available for {engine}",
    other: "{count} read-only tuning commands available for {engine}",
  },
  stripExternalHealthy: "{engine} is running smoothly · No adjustments needed",

  // Status pills & severities
  statusHealthy: "Healthy",
  statusAdvisory: "Suggested",
  statusCritical: "Action needed",
  statusRegressed: "Regressed",
  statusCollecting: "Collecting",
  severityCritical: "Critical",
  severityAdvisory: "Advisory",
  confidenceHigh: "High confidence",
  confidenceMedium: "Medium confidence",
  findingAppliedBadge: "Applied",

  // Risk & future auto-apply badges
  riskAutoEligible: "Low risk · Future auto-apply eligible",
  riskLowConfirm: "Low risk · Manual confirm",
  riskMediumConfirm: "Medium risk · Manual confirm",
  riskHighConfirm: "High risk · Manual confirm",

  // Expert header summary & overview
  expertWindowMeta: {
    one: "Last {days}d · {count} valid turn",
    other: "Last {days}d · {count} valid turns",
  },
  expertHealthScore: "Health score {score}/100",
  expertPrimaryBottleneck: "Bottleneck: {label}",
  expertLastChecked: "Checked {time}",
  expertNoFindingsTitle: "No tuning changes needed",
  expertNoFindingsBody:
    "Decode throughput, first-token latency, and memory headroom all look well-balanced over the current window.",
  expertSecondaryFindingsToggle: {
    one: "Show {count} lower-priority observation",
    other: "Show {count} lower-priority observations",
  },
  expertSecondaryFindingsCollapse: "Collapse lower-priority observations",

  // Expert evidence, diff & trade-off labels
  evidenceHeading: "Observed telemetry",
  evidenceSparklineAria: "7-day telemetry trend",
  evidenceExternalHolders: "Other GPU memory holders: {holders}",
  diffHeading: "Parameter diff",
  diffLayerDaemon: "Daemon",
  diffLayerTeamhub: "TeamHub",
  diffLayerExternal: "External",
  benefitHeading: "Expected gain",
  costHeading: "Known trade-off",
  reloadEstimateBadge: "Brief reload ~{seconds}s",
  hotApplyBadge: "Hot apply · No restart",
  externalCommandHeading: "Copyable tuning command",
  selectFindingAria: "Select suggestion: {title}",

  // Sticky apply footer & progress steps
  applySelectedCount: {
    one: "{count} suggestion selected",
    other: "{count} suggestions selected",
  },
  applyHotNotice: "Applies immediately without restarting your loaded model.",
  applyReloadNotice:
    "Briefly reloads {model} (~{seconds}s) in the background without blocking your workspace.",
  applyReloadGenericNotice:
    "Briefly reloads the local engine (~{seconds}s) in the background.",
  applyButton: "Apply selected (auto-snapshot)",
  applyButtonWithCount: {
    one: "Apply 1 change (auto-snapshot)",
    other: "Apply {count} changes (auto-snapshot)",
  },
  applyingButton: "Applying…",
  applyStepSnapshot: "Create snapshot",
  applyStepWrite: "Write parameters",
  applyStepVerify: "Verify active",
  applySuccessToast: "Tuning applied with a rollback snapshot saved.",
  applySuccessReloadToast:
    "Tuning applied. Reloading the local model (~{seconds}s) in the background.",
  applyDeferredAgentsNote: {
    one: "{count} busy Agent will pick up the updated setting after its current turn finishes.",
    other:
      "{count} busy Agents will pick up the updated settings after their current turns finish.",
  },
  snoozeSuccessToast: "We will remind you again in 7 days.",
  dismissSuccessToast: "Ignored this suggestion type.",

  // Policy evolution footer
  policyModeRecommendOnly:
    "Tuning mode: Suggest & confirm (current) · Every change snapshots automatically for one-click rollback; future updates will allow auto-applying low-risk safe adjustments.",
  policyModeAutoSafe:
    "Tuning mode: Auto-apply low-risk safe items · Every change snapshots automatically with 48h verification and automatic regression protection.",
  policyModeDisabled:
    "Tuning mode: Paused · Automatic checkups are paused on this Local Computer.",

  // Verification & Snapshot Ledger
  ledgerHeading: "Snapshots & 48h verification",
  verificationObservingTitle: "Verifying tuning impact",
  verificationObservingDetail: "{turns}/{minTurns} turns · ~{hours}h remaining",
  verificationObservingAria:
    "Verification progress: {turns} of {minTurns} turns",
  verificationImprovedTitle: "Verified improvement",
  verificationNeutralTitle: "Performance unchanged",
  verificationRegressedTitle: "Performance regressed after tuning",
  verificationInconclusiveSampleTitle: "Verification inconclusive (low sample)",
  verificationInconclusiveDriftTitle:
    "Verification paused (manual config change)",
  verificationRolledBackTitle: "Rolled back to previous snapshot",
  verificationBeforeLabel: "Before",
  verificationAfterLabel: "After",
  verificationDeltaComparisonAria: "Before and after metric comparison",
  verificationAutoRollbackBadge: "Auto-rollback triggered",
  rollbackPrimaryButton: "Roll back to before",
  rollbackSnapshotButton: "Roll back to this snapshot",
  rollbackConfirmTitle: "Roll back tuning changes?",
  rollbackConfirmDescription:
    "This restores the configuration saved in this snapshot and returns your local model parameters to their previous values.",
  rollbackConfirmAction: "Roll back now",
  rollbackSuccessToast: "Restored previous local model settings.",
  rollbackPartialToast:
    "Restored untouched settings ({restored}) and kept manually edited keys ({skipped}).",
  snapshotHistoryHeading: "Snapshot history",
  snapshotHistoryShowMore: {
    one: "Show {count} earlier snapshot",
    other: "Show {count} earlier snapshots",
  },
  snapshotHistoryShowLess: "Show fewer snapshots",
  snapshotParamCount: {
    one: "{count} parameter changed",
    other: "{count} parameters changed",
  },
  snapshotStatusApplied: "Active",
  snapshotStatusApplying: "Applying",
  snapshotStatusPending: "Pending",
  snapshotStatusRollingBack: "Rolling back",
  snapshotStatusRolledBack: "Rolled back",
  snapshotStatusRolledBackOnError: "Auto-reverted",
  snapshotStatusFailedReconcile: "Needs reconcile",
  snapshotExecutionManual: "Confirmed",
  snapshotExecutionAuto: "Auto-safe",

  // 409 Conflict handling
  conflictApplyInProgress:
    "Another tuning change is already running on this Local Computer. Wait a moment and refresh.",
  conflictConfigDriftedTitle: "Configuration changed since this checkup",
  conflictConfigDriftedBody:
    "Local settings changed after this report was generated. Refresh to re-check against your current configuration.",
  conflictDriftedKeysLabel: "Changed keys: {keys}",
  conflictRefreshButton: "Refresh & re-check",
  conflictManualDriftTitle: "Manual changes detected since tuning",
  conflictManualDriftBody:
    "Some parameters in this snapshot were later edited manually. Choose whether to preserve your manual edits or force-restore everything.",
  conflictRollbackSkipDrifted: "Roll back untouched keys only",
  conflictRollbackForceAll: "Force roll back all keys",
  conflictRollbackInProgress:
    "A rollback is already in progress on this Local Computer.",
  genericActionError: "Action could not be completed. Please try again.",

  // Simple Mode (STRICTLY ZERO TECHNICAL JARGON!)
  simpleStatusHealthy: "Running smoothly",
  simpleStatusAdvisory: "Can run faster",
  simpleStatusCritical: "Needs adjustment",
  simpleStatusRegressed: "Recommend undo",
  simpleStatusCollecting: "Learning your setup",
  simpleSummaryHealthy:
    "Your local assistant is running smoothly on this Local Computer with no slowdowns detected.",
  simpleSummaryCollecting:
    "We are still watching a few more conversations so we can give reliable suggestions.",
  simpleSummaryRegressed:
    "Replies became slower after the recent adjustment. One click restores your previous setup safely.",
  simpleSummaryCriticalGeneric:
    "Your local assistant has been running tight on computer resources, causing noticeable pauses.",
  simpleSummaryAdvisoryGeneric:
    "A small adjustment can make local replies smoother and more responsive on this Local Computer.",
  simpleSummaryMemoryTight:
    "Replies have been slow lately because the computer memory left for your assistant is running tight.",
  simpleSummaryQueueBusy:
    "Replies have been waiting in line because too many tasks are asking the assistant at once.",
  simpleSummaryThermalHot:
    "Your computer has been warming up during long sessions and slowing down to stay cool.",
  simpleSummarySlowReplies:
    "Local replies are slower than your computer can comfortably deliver.",
  simpleSummaryLongThinking:
    "Your assistant has been spending too long thinking before showing its answer.",
  simpleSummaryColdStart:
    "Your assistant keeps pausing to wake back up between short breaks in your chat.",
  simpleSummaryIdleMemory:
    "Your assistant is holding onto computer memory longer than needed when idle.",
  simpleSummaryBackgroundSkipped:
    "Background helper tasks have been skipping turns while your assistant sleeps.",
  simpleSummaryHeadroomUpgrade:
    "Your Local Computer has plenty of spare room to run a sharper assistant comfortably.",
  simpleOptimizeButton: "Optimize now",
  simpleOptimizingButton: "Optimizing…",
  simpleBackupPromise:
    "Automatically saves a backup first — you can undo in one click anytime.",
  simpleCostPrefix: "Trade-off: {cost}",
  simpleShowTechnicalDetails: "View technical details",
  simpleBackToSimpleView: "Back to simple view",
  simpleVerificationObserving:
    "Checking how the recent optimization feels ({turns}/{minTurns} chats collected).",
  simpleVerificationImproved:
    "Optimized recently · Local replies are noticeably smoother and faster.",
  simpleVerificationNeutral:
    "Optimized recently · Performance is steady with no regressions.",
  simpleVerificationRegressed:
    "Replies slowed down after the recent adjustment. Restore your previous settings anytime.",
  simpleRestoreButton: "Restore previous settings",
  simpleNothingToFix:
    "Everything looks good right now. We will quietly let you know if anything starts slowing down.",

  // Simple Mode rule titles, benefits & costs (12 rules, ZERO JARGON)
  simpleRuleR01Title: "Stop sudden slowdowns and restarts",
  simpleRuleR01Benefit:
    "Keeps your local assistant stable without running out of computer memory.",
  simpleRuleR01Cost:
    "Very long conversations may tidy up earlier messages slightly sooner; everyday chats feel the same.",
  simpleRuleR02Title: "Leave breathing room alongside other open apps",
  simpleRuleR02Benefit:
    "Prevents stutters when creative tools, browsers, or other heavy apps are open.",
  simpleRuleR02Cost:
    "Uses a slightly smaller share of computer memory so other apps stay responsive.",
  simpleRuleR03Title: "Cut down waiting when multiple chats run together",
  simpleRuleR03Benefit: "Reduces waiting time before replies start appearing.",
  simpleRuleR03Cost:
    "Background requests wait politely behind the chat you are actively reading.",
  simpleRuleR04Title: "Make follow-up replies start much faster",
  simpleRuleR04Benefit:
    "Avoids re-reading your whole conversation on every new message.",
  simpleRuleR04Cost:
    "Very long chats may trim old details slightly earlier; normal conversations are unaffected.",
  simpleRuleR05Title: "Speed up reply generation",
  simpleRuleR05Benefit:
    "Makes words appear more smoothly so you spend less time waiting.",
  simpleRuleR05Cost:
    "Switches to a lighter setup that trades a tiny bit of extra detail for much smoother speed.",
  simpleRuleR06Title: "Trim overly long thinking pauses",
  simpleRuleR06Benefit:
    "Answers arrive sooner instead of pausing for lengthy internal thinking.",
  simpleRuleR06Cost:
    "Uses a balanced thinking depth by default; you can still ask for deeper reasoning anytime.",
  simpleRuleR07Title: "Avoid repeated wake-up delays between chats",
  simpleRuleR07Benefit:
    "Keeps your assistant warm during short breaks so your next message replies right away.",
  simpleRuleR07Cost:
    "Holds computer memory for a few extra minutes between messages.",
  simpleRuleR08Title: "Free up computer memory sooner when idle",
  simpleRuleR08Benefit:
    "Gives memory back to your other apps when you step away from chatting.",
  simpleRuleR08Cost:
    "The very first message after a long break takes a few extra seconds to wake up.",
  simpleRuleR09Title: "Keep background helpers running reliably",
  simpleRuleR09Benefit:
    "Stops quiet background tasks from being skipped while your assistant rests.",
  simpleRuleR09Cost:
    "May wake your local assistant briefly to finish scheduled helper tasks.",
  simpleRuleR10Title: "Fix stalled replies and connection hiccups",
  simpleRuleR10Benefit:
    "Clears repeated hangs so your local assistant responds reliably again.",
  simpleRuleR10Cost:
    "Briefly restarts the local assistant (~{seconds}s) in the background.",
  simpleRuleR11Title: "Prevent slowdowns from computer heat",
  simpleRuleR11Benefit:
    "Keeps speed steady during long sessions and reduces fan noise.",
  simpleRuleR11Cost:
    "Uses a calmer pace during back-to-back requests so the machine stays cool.",
  simpleRuleR12Title: "Unlock higher reply quality on your hardware",
  simpleRuleR12Benefit:
    "Your Local Computer has extra headroom for a sharper local setup.",
  simpleRuleR12Cost:
    "Uses a bit more spare memory while keeping everyday replies quick.",

  // Expert Mode rule titles & rationales (12 rules)
  expertRuleR01Title: "OOM stepdown & context eviction detected",
  expertRuleR01Summary:
    "Repeated OOM stepdowns forced runtime degradation. Compressing KV cache or lowering context ceiling eliminates memory spills.",
  expertRuleR02Title: "External GPU / VRAM contention",
  expertRuleR02Summary:
    "External desktop apps are holding significant GPU memory alongside the loaded model, shrinking the safe allocation ceiling.",
  expertRuleR03Title: "Inference queue contention",
  expertRuleR03Summary:
    "High P95 queue wait indicates concurrent requests are saturating available slots.",
  expertRuleR04Title: "KV cache thrashing & low prefix hit rate",
  expertRuleR04Summary:
    "Frequent KV eviction forces redundant prefill passes and inflates TTFT.",
  expertRuleR05Title: "Decode throughput below hardware tier target",
  expertRuleR05Summary:
    "Observed decode tok/s sits well below expected memory-bandwidth efficiency for this host.",
  expertRuleR06Title: "Excessive reasoning token overhead",
  expertRuleR06Summary:
    "Reasoning tokens consume a large share of each turn, inflating latency without proportional value on routine tasks.",
  expertRuleR07Title: "Short idle TTL causing cold-load churn",
  expertRuleR07Summary:
    "Models are unloading too quickly between bursts, triggering frequent cold loads and TTFT spikes.",
  expertRuleR08Title: "Long idle TTL holding memory under pressure",
  expertRuleR08Summary:
    "Idle models remain resident too long while system memory stays constrained.",
  expertRuleR09Title: "Background runs starved by standby policy",
  expertRuleR09Summary:
    "Background agent invocations are being rejected while the local model is in standby.",
  expertRuleR10Title: "oMLX stall or inference error spike",
  expertRuleR10Summary:
    "Elevated oMLX stalls or runtime error rates were recorded over the sampling window.",
  expertRuleR11Title: "Sustained thermal throttling",
  expertRuleR11Summary:
    "Thermal throttling events repeatedly cut sustained decode throughput and clock headroom.",
  expertRuleR12Title: "Unused hardware headroom for higher quality",
  expertRuleR12Summary:
    "Current memory, latency, and throughput margins leave generous headroom for a higher-quality configuration.",

  // Expert benefit / cost code mappings
  benefitEliminateOom: "Eliminate OOM stepdowns and stabilize memory headroom",
  benefitReduceVramContention:
    "Keep VRAM/UMA allocation inside safe ceiling alongside external apps",
  benefitReduceQueueWait: "Lower P95 queue wait and smooth concurrent batching",
  benefitImproveKvHit:
    "Increase prefix KV cache hit rate and cut repeated prefill latency",
  benefitBoostDecodeSpeed:
    "Raise sustained decode tok/s closer to hardware bandwidth ceiling",
  benefitTrimReasoning:
    "Reduce reasoning token bloat and shorten end-to-end turn latency",
  benefitReduceColdLoads:
    "Cut cold-load churn and keep inter-turn TTFT consistent",
  benefitReclaimIdleMemory:
    "Reclaim idle model memory faster when the local engine is inactive",
  benefitFixStandbyStarvation:
    "Allow background tasks to complete reliably instead of hitting standby rejections",
  benefitRecoverEngineStability:
    "Reduce oMLX stalls and runtime inference failures",
  benefitMitigateThermal:
    "Reduce sustained thermal throttling and stabilize long-run throughput",
  benefitUpgradeHeadroom:
    "Use spare memory and compute headroom for stronger output quality",
  costSlightContextPrecision:
    "Minor attention precision trade-off on very long contexts (>32K)",
  costLowerConcurrency:
    "Caps concurrent local slots so background calls queue briefly behind foreground turns",
  costShorterContextWindow:
    "Lowers per-turn context ceiling slightly to preserve memory margin",
  costLongerIdleRetention:
    "Retains model weights in memory slightly longer during short idle gaps",
  costFasterIdleUnload:
    "First turn after a long idle period incurs a brief cold reload",
  costLighterReasoningDefault:
    "Lowers default reasoning effort; deep reasoning remains available on demand",
  costEngineReloadRequired:
    "Requires a brief local engine reload (~{seconds}s) in the background",
  costMoreMemoryUsed:
    "Uses additional available memory while staying within the safe ceiling",

  // Bottleneck codes (expert labels)
  bottleneckHealthy: "No bottleneck",
  bottleneckIdle: "Idle",
  bottleneckMemoryBw: "Memory bandwidth bound",
  bottleneckKvCache: "KV cache bound",
  bottleneckVramPressure: "VRAM / UMA pressure",
  bottleneckThermal: "Thermal throttling",
  bottleneckPrefillCompute: "Prefill compute bound",
  bottleneckQueue: "Queue contention",
  bottleneckColdLoad: "Cold-load churn",
  bottleneckReasoning: "Reasoning overhead",
  bottleneckStandby: "Standby starvation",
  bottleneckEngineStability: "Engine stalls / errors",
  bottleneckHeadroom: "Spare headroom",

  // Metric labels (evidence chips & verification ComparisonBar)
  metricDecodeTokS: "Decode speed",
  metricTtftP50: "TTFT P50",
  metricTtftP95: "TTFT P95",
  metricQueueWaitP95: "Queue wait P95",
  metricCacheHitRate: "KV cache hit",
  metricErrorRate: "Error rate",
  metricUserCancelRate: "Cancel rate",
  metricColdLoadRate: "Cold-load rate",
  metricOomStepdowns: "OOM stepdowns",
  metricThermalThrottles: "Thermal throttles",
  metricOmlxStalls: "oMLX stalls",
  metricStandbyRejects: "Standby rejects",
  metricReasoningRatio: "Reasoning share",

  // Engine labels
  engineLlamaCpp: "llama.cpp",
  engineOmlxManaged: "oMLX",
  engineOmlxAttached: "oMLX (attached)",
  engineOllama: "Ollama",
  engineLmStudio: "LM Studio",
  engineByokOther: "External engine",

  // L1 Global Surfaces & Cross-surface jump points
  simpleNoticeReviewButton: "Review fix",
  simpleNoticeHeadlineAdvisory:
    "Your local assistant can run smoother on this Local Computer.",
  simpleNoticeHeadlineCritical:
    "Your local assistant has been slowing down on this Local Computer.",
  simpleNoticeHeadlineRegressed:
    "Recent local assistant adjustment slowed replies — restore in one click.",
  liveCenterTitle: "Local Model Checkup",
  liveCenterOpen: "Open",
  liveCenterAdvisory: {
    one: "{count} tuning suggestion ready",
    other: "{count} tuning suggestions ready",
  },
  liveCenterCritical: "Local inference bottleneck detected",
  liveCenterRegressed: "Recent tuning regressed · Rollback ready",
  modelSwitchDotAdvisoryTitle:
    "Local model checkup: tuning suggestion ready — click to review",
  modelSwitchDotCriticalTitle:
    "Local model checkup: performance issue detected — click to review",
  modelSwitchDotRegressedTitle:
    "Local model checkup: recent tuning regressed — click to roll back",
  cockpitJumpChip: "Checkup & tune",
  cockpitJumpChipAria: "Open Local Model Checkup for this Local Computer",
  manualGuideHeading: "Recommended steps",
  manualInstructionDownloadLighter:
    "Download and activate {target} in Local Models for faster local responses.",
  manualInstructionChooseLighterQuant:
    "Switch to a lighter quantization (such as {target}) or smaller parameter variant in Local Models.",
  manualInstructionUpgradeVariant:
    "Download and activate {target} in Local Models to unlock higher reply quality.",
  manualInstructionLmStudioReduceContext:
    "In LM Studio Model Settings, lower Context Length to 16384 and set Concurrent Predictions to 1.",
});
