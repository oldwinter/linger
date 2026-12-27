package taskexecution

import (
	"context"
	"encoding/json"
	"errors"
	"maps"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

type reconcileAttemptPayload struct{}

type currentAttemptRuns struct {
	allTerminal    bool
	allSucceeded   bool
	failed         bool
	failureMessage string
	terminalCode   string
	runtimeType    string
	quotaResetsAt  string
	profileID      string
	canceled       bool
	// lastRun is the Local Run whose reply reports the Task when it goes idle.
	lastRun         participantRun
	worktreeSummary *TaskWorktreeSummary
}

// reconcileTaskAttempt reduces only PostgreSQL-authoritative facts for the
// current Attempt/InputRevision. When the current turn has ended,
// the Task resolves cleanly as idle and reports the Run's last reply to its
// Meta, waits for the AlterEgo's approval cards, pauses in waiting state when
// subscription quota is exhausted (including soft-quota replies returned as
// succeeded text) with an automatic resume trigger, or fails and reports the
// error. Nothing is retried and the generation never ends: a Meta message,
// quota reset, or approval result starts the next Attempt.
func reconcileTaskAttempt(
	ctx context.Context,
	tx pgx.Tx,
	queries *store.Queries,
	lease store.WorkItem,
	input WorkerTransitionInput,
	quotaWaitScheduler QuotaWaitScheduler,
) (bool, error) {
	var payload reconcileAttemptPayload
	if decodeWorkerPayload(input.Payload, &payload) != nil || input.ExpectedControlRevision == nil ||
		strings.TrimSpace(input.OperationID) == "" {
		return false, ErrInvalid
	}
	if !lease.TaskExecutionStatus.Valid || lease.TaskExecutionStatus.String != "running" {
		return false, nil
	}
	snapshot, err := queries.LockTaskExecutionSnapshot(ctx, input.TaskID)
	if err != nil {
		return false, err
	}
	if !snapshot.TaskExecutionGeneration.Valid || snapshot.TaskExecutionGeneration.Int64 != input.ExecutionGeneration ||
		!snapshot.TaskExecutionRevision.Valid || snapshot.TaskExecutionRevision.Int64 != input.ExpectedExecutionRevision ||
		!snapshot.TaskControlRevision.Valid || snapshot.TaskControlRevision.Int64 != *input.ExpectedControlRevision {
		return false, ErrConflict
	}

	attempts, err := queries.ListTaskAttempts(ctx, store.ListTaskAttemptsParams{
		TaskID: input.TaskID, Generation: input.ExecutionGeneration,
	})
	if err != nil {
		return false, err
	}
	current, found := currentRunningAttempt(attempts)
	if !found {
		return false, nil
	}
	inputs, err := queries.ListTaskInputRevisions(ctx, store.ListTaskInputRevisionsParams{
		TaskID: input.TaskID, Generation: input.ExecutionGeneration,
	})
	if err != nil {
		return false, err
	}
	currentInput, found := taskInputRevision(inputs, current.ID, current.CurrentInputRevision)
	if !found {
		return false, ErrConflict
	}
	effects, err := queries.ListTaskEffects(ctx, store.ListTaskEffectsParams{
		TaskID: input.TaskID, Generation: input.ExecutionGeneration,
	})
	if err != nil {
		return false, err
	}
	runs, err := inspectCurrentAttemptRuns(currentInput, effects)
	if err != nil {
		return false, err
	}
	now, err := queries.TaskExecutionDatabaseNow(ctx)
	if err != nil {
		return false, err
	}

	timedOut, err := reconcileAttemptHumanApprovalDeadlineTx(ctx, tx, snapshot, current, now.Time)
	if err != nil {
		return false, err
	}
	if outcome, stopped := classifyAttemptStopAt(timedOut, runs, now.Time); stopped {
		return false, stopTaskAttempt(ctx, tx, queries, lease, snapshot, input, current, inputs, outcome, now.Time, quotaWaitScheduler)
	}
	if runs.allTerminal && runs.allSucceeded {
		return false, settleTaskTurn(ctx, tx, queries, lease, snapshot, input, current, inputs, runs, now.Time, quotaWaitScheduler)
	}
	return false, nil
}

const processInterruptedCode = "process_interrupted"

type attemptStopOutcome struct {
	status          string
	workItemState   string
	stopReason      string
	failureMessage  string
	waitReason      string
	wakeSource      string
	quotaRuntime    string
	quotaResetsAt   time.Time
	interruptReason string
	interruptCode   string
	notifyMeta      bool
}

// classifyAttemptStop maps a timed-out, failed, or canceled Attempt into its
// Task execution state and whether to wake the coordinating Meta. Subscription
// quota limits pause for quota-reset recovery, while infrastructure, update,
// restart, and reconnect interruptions pause in waiting state with
// wake_source="interrupt_recovery" for bounded automatic recovery without
// waking the Meta. Explicitly canceled Runs settle as canceled without waking
// the Meta and are never auto-resumed; permanent failures notify the Meta
// immediately.
func classifyAttemptStop(timedOut bool, runs currentAttemptRuns) (attemptStopOutcome, bool) {
	return classifyAttemptStopAt(timedOut, runs, time.Now().UTC())
}

func classifyAttemptStopAt(timedOut bool, runs currentAttemptRuns, now time.Time) (attemptStopOutcome, bool) {
	switch {
	case timedOut:
		return attemptStopOutcome{
			status:         "failed",
			stopReason:     "attempt_timeout",
			failureMessage: "the Run did not finish within its time limit",
			notifyMeta:     true,
		}, true
	case runs.failed && !runs.canceled && runs.terminalCode == "rate_limited":
		resetsAt := parseQuotaResetsAt(runs.quotaResetsAt, now)
		waitReason := FormatQuotaWaitReason(runs.runtimeType, resetsAt)
		return attemptStopOutcome{
			status:         "idle",
			workItemState:  "waiting",
			stopReason:     QuotaStopReasonCode,
			failureMessage: runs.failureMessage,
			waitReason:     waitReason,
			wakeSource:     QuotaWakeSource,
			quotaRuntime:   runs.runtimeType,
			quotaResetsAt:  resetsAt,
			notifyMeta:     false,
		}, true
	case runs.failed || runs.canceled:
		if info, ok := ClassifyAttemptInterrupt(runs); ok {
			return attemptStopOutcome{
				status:          "idle",
				workItemState:   "waiting",
				stopReason:      InterruptStopReasonCode,
				failureMessage:  info.Message,
				waitReason:      FormatInterruptWaitReason(info.Reason),
				wakeSource:      InterruptWakeSource,
				interruptReason: info.Reason,
				interruptCode:   info.Code,
				notifyMeta:      false,
			}, true
		}
		if runs.failed {
			return attemptStopOutcome{
				status:         "failed",
				stopReason:     "agent_run_failed",
				failureMessage: runs.failureMessage,
				notifyMeta:     runs.failureMessage != processInterruptedCode,
			}, true
		}
		return attemptStopOutcome{
			status:         "canceled",
			stopReason:     "agent_run_canceled",
			failureMessage: "the Run was canceled",
			notifyMeta:     false,
		}, true
	default:
		return attemptStopOutcome{}, false
	}
}

func currentRunningAttempt(attempts []store.TaskAttempt) (store.TaskAttempt, bool) {
	var current store.TaskAttempt
	found := false
	for _, attempt := range attempts {
		if attempt.Status != "running" {
			continue
		}
		if found {
			return store.TaskAttempt{}, false
		}
		current = attempt
		found = true
	}
	return current, found
}

func taskInputRevision(inputs []store.TaskInputRevision, attemptID string, revision int64) (store.TaskInputRevision, bool) {
	for _, item := range inputs {
		if item.AttemptID == attemptID && item.InputRevision == revision {
			return item, true
		}
	}
	return store.TaskInputRevision{}, false
}

func inspectCurrentAttemptRuns(input store.TaskInputRevision, effects []store.TaskEffect) (currentAttemptRuns, error) {
	var effectIDs []string
	if json.Unmarshal(input.MessageEffectIds, &effectIDs) != nil || len(effectIDs) == 0 {
		return currentAttemptRuns{}, ErrConflict
	}
	byID := make(map[string]store.TaskEffect, len(effects))
	for _, effect := range effects {
		byID[effect.ID] = effect
	}
	totalRuns := 0
	var lastRun participantRun
	terminals := make(map[string]participantTerminal)
	for _, effectID := range effectIDs {
		effect, ok := byID[effectID]
		if !ok || effect.Operation != "submit_agent_turn" {
			return currentAttemptRuns{}, ErrConflict
		}
		if effect.Status == "failed" {
			var failure struct {
				FailureCode string `json:"failure_code"`
				Retryable   *bool  `json:"retryable"`
			}
			if json.Unmarshal(effect.Observation, &failure) != nil ||
				!strings.HasPrefix(failure.FailureCode, "CONTEXT_ACTIVATION_") ||
				failure.Retryable == nil {
				return currentAttemptRuns{}, ErrConflict
			}
			return currentAttemptRuns{failed: true, failureMessage: "the AlterEgo could not start: " + failure.FailureCode}, nil
		}
		if effect.Status != "succeeded" {
			return currentAttemptRuns{}, nil
		}
		var observation struct {
			ParticipantRuns      []participantRun      `json:"participant_runs"`
			ParticipantTerminals []participantTerminal `json:"participant_terminals,omitempty"`
		}
		if json.Unmarshal(effect.Observation, &observation) != nil || len(observation.ParticipantRuns) == 0 {
			return currentAttemptRuns{}, ErrConflict
		}
		allowed := make(map[string]struct{}, len(observation.ParticipantRuns))
		for _, run := range observation.ParticipantRuns {
			if strings.TrimSpace(run.AgentRunRef) == "" {
				return currentAttemptRuns{}, ErrConflict
			}
			allowed[run.AgentRunRef] = struct{}{}
			lastRun = run
			totalRuns++
		}
		for _, terminal := range observation.ParticipantTerminals {
			if _, ok := allowed[terminal.AgentRunRef]; !ok {
				return currentAttemptRuns{}, ErrConflict
			}
			terminals[terminal.AgentRunRef] = terminal
		}
	}
	result := currentAttemptRuns{allTerminal: totalRuns > 0 && len(terminals) == totalRuns, lastRun: lastRun}
	result.allSucceeded = result.allTerminal
	for _, runRef := range slices.Sorted(maps.Keys(terminals)) {
		terminal := terminals[runRef]
		switch terminal.Status {
		case "succeeded":
			if rt := strings.TrimSpace(terminal.RuntimeType); rt != "" && result.runtimeType == "" {
				result.runtimeType = rt
			}
			if terminal.WorktreeSummary != nil && result.worktreeSummary == nil {
				copied := *terminal.WorktreeSummary
				result.worktreeSummary = &copied
			}
		case "failed":
			code := strings.TrimSpace(terminal.TerminalCode)
			msg := strings.TrimSpace(terminal.TerminalMessage)
			if msg == "" {
				msg = code
			}
			if msg == "" {
				msg = "the Run failed"
			}
			// Keep failure classification deterministic across multi-run attempts:
			// a non-rate-limited failure takes precedence over rate_limited so a
			// real failure is never masked as a quota pause.
			replaceFailure := !result.failed || (result.terminalCode == "rate_limited" && code != "rate_limited")
			result.failed = true
			result.allSucceeded = false
			if replaceFailure {
				result.terminalCode = code
				result.runtimeType = strings.TrimSpace(terminal.RuntimeType)
				result.quotaResetsAt = strings.TrimSpace(terminal.QuotaResetsAt)
				result.profileID = strings.TrimSpace(terminal.ProfileID)
				result.failureMessage = msg
			}
		case "canceled":
			result.canceled = true
			result.allSucceeded = false
		default:
			return currentAttemptRuns{}, ErrConflict
		}
	}
	return result, nil
}

// settleTaskTurn ends a turn whose Runs all succeeded. While the AlterEgo
// still has approval cards pending, their results wake it again, so the
// Task waits in_progress and reports nothing. When the final reply matches a
// provider soft-quota notice (e.g. Antigravity's "Individual quota reached"),
// the Task enters waiting state with automatic quota-reset scheduling instead
// of resolving. Otherwise it resolves cleanly as idle and reports the Run's
// last reply to the Meta.
func settleTaskTurn(
	ctx context.Context,
	tx pgx.Tx,
	queries *store.Queries,
	lease store.WorkItem,
	snapshot store.LockTaskExecutionSnapshotRow,
	input WorkerTransitionInput,
	attempt store.TaskAttempt,
	inputs []store.TaskInputRevision,
	runs currentAttemptRuns,
	now time.Time,
	quotaWaitScheduler QuotaWaitScheduler,
) error {
	lastRun := runs.lastRun
	contextKey, err := alterEgoContextKey(lastRun.AgentManagementID, input.TaskID)
	if err != nil {
		return ErrConflict
	}
	pending, err := queries.ListDelegatedTaskPendingApprovals(ctx, store.ListDelegatedTaskPendingApprovalsParams{
		TenantID: lease.TenantID, ContextKey: contextKey, TaskID: input.TaskID,
	})
	if err != nil {
		return err
	}
	var reply string
	if len(pending) == 0 {
		reply, err = queries.GetAgentLocalRunFinalResponse(ctx, store.GetAgentLocalRunFinalResponseParams{
			RunID: lastRun.AgentRunRef, ContextKey: contextKey,
		})
		if err != nil && !errors.Is(err, pgx.ErrNoRows) {
			return err
		}
		if softQuota, matched := DetectSoftQuotaLimitReply(reply, runs.runtimeType, now); matched {
			return stopTaskAttempt(ctx, tx, queries, lease, snapshot, input, attempt, inputs, attemptStopOutcome{
				status:         "idle",
				workItemState:  "waiting",
				stopReason:     QuotaStopReasonCode,
				failureMessage: strings.TrimSpace(reply),
				waitReason:     softQuota.WaitReason,
				wakeSource:     QuotaWakeSource,
				quotaRuntime:   softQuota.Runtime,
				quotaResetsAt:  softQuota.ResetsAt,
				notifyMeta:     false,
			}, now, quotaWaitScheduler)
		}
	}
	if updated, err := queries.PassTaskAttemptForReconcile(ctx, store.PassTaskAttemptForReconcileParams{
		AttemptID: attempt.ID, TaskID: input.TaskID, Generation: input.ExecutionGeneration,
		ExpectedInputRevision: attempt.CurrentInputRevision,
	}); err != nil {
		return err
	} else if updated != 1 {
		return ErrConflict
	}
	workItemState, resolution, status, reason := "resolved", "completed", "idle", "run_succeeded"
	var reports []string
	if len(pending) > 0 {
		workItemState, resolution, status, reason = "in_progress", "", "waiting_for_approval", "pending_approval"
	} else {
		// A successful run can report its result and go idle while the Human
		// still needs to accept the delivery. The task row is locked above.
		needsReview, err := queries.HasWorkItemAcceptance(ctx, store.HasWorkItemAcceptanceParams{
			WorkItemID: input.TaskID, TenantID: lease.TenantID,
		})
		if err != nil {
			return err
		}
		if needsReview {
			workItemState, resolution = "in_progress", ""
		}
		if reply = strings.TrimSpace(reply); reply == "" {
			reply = "(no reply)"
		}
		if wtNote := FormatWorktreeSummaryNote(runs.worktreeSummary); wtNote != "" {
			reply = reply + "\n\n" + wtNote
		}
		// The Meta reads what to do, then the AlterEgo's own words as their
		// own report, the one a live call tells as the Task's latest.
		reports = []string{"Task " + snapshot.Title + " (" + input.TaskID + ") is idle. " + taskDoneReminder(input.TaskID, snapshot.Quiet), reply}
	}
	factPayload := map[string]any{
		"attempt_id": attempt.ID, "input_revision": attempt.CurrentInputRevision,
		"agent_run_ref": lastRun.AgentRunRef, "pending_approvals": len(pending),
	}
	if runs.worktreeSummary != nil {
		factPayload["worktree_summary"] = runs.worktreeSummary
	}
	return settleTaskStatusWithWaiting(ctx, queries, lease, snapshot, input, workItemState, resolution, status, reason, "", "", reports, factPayload)
}

// taskDoneReminder asks the Meta to hand a finished Task's result to the user
// as one card, followed by one ordinary message for anything the user must
// add or check. A quiet Task, started during a proactive wake or a Routine
// that serves a Tracking Item, is delivered as the one reminder it prepared
// for. Only an idle report carries it; a failure is told in plain words.
func taskDoneReminder(taskID string, quiet bool) string {
	if quiet {
		return quietTaskNote + "If it is done, send the user one reminder about the matter it prepared for, " +
			"with its files from ./playground/" + taskID + "/ attached or its Document as a card, and nothing else about the Task."
	}
	return "If it is done, deliver it to the user with teamhub message card: a title, " +
		"a one-line result, and its files from ./playground/" + taskID + "/ with --attach; then say in one " +
		"ordinary message what the user should add or check, if anything."
}

// quietTaskNote tells the Meta that the user never saw a quiet Task start.
const quietTaskNote = "You started it during a proactive wake or a Routine that serves a Tracking Item, so the user never saw it start. "

func stopTaskAttempt(
	ctx context.Context,
	tx pgx.Tx,
	queries *store.Queries,
	lease store.WorkItem,
	snapshot store.LockTaskExecutionSnapshotRow,
	input WorkerTransitionInput,
	attempt store.TaskAttempt,
	inputs []store.TaskInputRevision,
	outcome attemptStopOutcome,
	now time.Time,
	quotaWaitScheduler QuotaWaitScheduler,
) error {
	if updated, err := queries.StopTaskAttemptForReconcile(ctx, store.StopTaskAttemptForReconcileParams{
		StopReasonCode: outcome.stopReason, AttemptID: attempt.ID, TaskID: input.TaskID,
		Generation: input.ExecutionGeneration, ExpectedInputRevision: attempt.CurrentInputRevision,
	}); err != nil {
		return err
	} else if updated != 1 {
		return ErrConflict
	}
	// A timed-out Run, or a turn queued behind a failed or canceled one, is
	// canceled; the AlterEgo Context and its session stay for the next message.
	if err := EnqueueKnownParticipantRuns(ctx, queries, input.TaskID, lease.TenantID, input.ExecutionGeneration); err != nil {
		return err
	}
	if err := cancelStoppedAttemptSubmissions(ctx, queries, input.TaskID, input.ExecutionGeneration, attempt.ID, inputs); err != nil {
		return err
	}
	var reports []string
	if outcome.notifyMeta {
		report := "Task " + snapshot.Title + " (" + input.TaskID + ") failed: " + truncateRunes(outcome.failureMessage, taskReportFailureMaxRunes)
		if snapshot.Quiet {
			report += " " + quietTaskNote + "Remind the user without it, or say nothing."
		}
		reports = []string{report}
	}
	factPayload := map[string]any{
		"attempt_id": attempt.ID, "attempt_number": attempt.AttemptNumber, "stop_reason_code": outcome.stopReason,
	}
	if outcome.wakeSource == QuotaWakeSource {
		facts, err := queries.ListTaskExecutionFacts(ctx, store.ListTaskExecutionFactsParams{
			TaskID:     input.TaskID,
			Generation: input.ExecutionGeneration,
		})
		if err != nil {
			return err
		}
		consecutive := countConsecutiveAutoQuotaResumesFromStoreFacts(facts)
		if consecutive >= MaxAutoQuotaResumes {
			waitReason := FormatQuotaEscalatedWaitReason(outcome.quotaRuntime, MaxAutoQuotaResumes)
			factPayload["auto_resume_count"] = consecutive
			factPayload["max_auto_resumes"] = MaxAutoQuotaResumes
			factPayload["wait_reason"] = waitReason
			factPayload["wake_source"] = QuotaEscalatedWakeSource
			factPayload["escalated_by"] = "attempt_reconcile"
			if outcome.quotaRuntime != "" {
				factPayload["runtime"] = outcome.quotaRuntime
			}
			reports = append(reports, formatQuotaEscalationReport(snapshot.Title, input.TaskID, MaxAutoQuotaResumes, waitReason, snapshot.Quiet))
			return settleTaskStatusWithWaiting(ctx, queries, lease, snapshot, input,
				"waiting", "", "idle", QuotaResumeLimitReasonCode, waitReason, QuotaEscalatedWakeSource, reports, factPayload)
		}
		resumeAt := DeterministicQuotaResumeAt(input.TaskID, outcome.quotaResetsAt, now)
		factPayload["wait_reason"] = outcome.waitReason
		factPayload["wake_source"] = outcome.wakeSource
		factPayload["quota_resets_at"] = outcome.quotaResetsAt.UTC().Format(time.RFC3339)
		factPayload["resume_at"] = resumeAt.UTC().Format(time.RFC3339)
		if outcome.quotaRuntime != "" {
			factPayload["runtime"] = outcome.quotaRuntime
		}
		if tx != nil {
			roomID := strings.TrimSpace(snapshot.OriginRoomID)
			if roomID == "" {
				roomID = strings.TrimSpace(snapshot.EventRoomID)
			}
			actorID := strings.TrimSpace(snapshot.CoordinatorActorID.String)
			if actorID == "" {
				actorID = strings.TrimSpace(snapshot.ResultAgentActorID)
			}
			if quotaWaitScheduler != nil && roomID != "" && actorID != "" {
				if err := quotaWaitScheduler(ctx, tx, QuotaWaitRequest{
					TenantID:         lease.TenantID,
					RoomID:           roomID,
					CreatedByActorID: actorID,
					MentionActorID:   actorID,
					TaskID:           input.TaskID,
					TaskTitle:        snapshot.Title,
					Runtime:          outcome.quotaRuntime,
					ResetsAt:         outcome.quotaResetsAt,
					ResumeAt:         resumeAt,
					WaitReason:       outcome.waitReason,
				}); err != nil {
					return err
				}
			} else {
				if err := enqueueQuotaResumeJobTx(ctx, tx, QuotaResumeArgs{
					TaskID:            input.TaskID,
					Generation:        input.ExecutionGeneration,
					ExecutionRevision: input.ExpectedExecutionRevision + 1,
					Runtime:           outcome.quotaRuntime,
				}, resumeAt); err != nil {
					return err
				}
			}
		}
	}
	if outcome.wakeSource == InterruptWakeSource {
		facts, err := queries.ListTaskExecutionFacts(ctx, store.ListTaskExecutionFactsParams{
			TaskID:     input.TaskID,
			Generation: input.ExecutionGeneration,
		})
		if err != nil {
			return err
		}
		consecutive := countConsecutiveAutoInterruptResumesFromStoreFacts(facts)
		if consecutive >= MaxAutoInterruptResumes {
			waitReason := FormatInterruptEscalatedWaitReason(outcome.interruptReason, MaxAutoInterruptResumes)
			factPayload["auto_resume_eligible"] = false
			factPayload["auto_resume_count"] = consecutive
			factPayload["max_auto_resumes"] = MaxAutoInterruptResumes
			factPayload["wait_reason"] = waitReason
			factPayload["wake_source"] = InterruptEscalatedWakeSource
			factPayload["escalated_by"] = "attempt_reconcile"
			if outcome.interruptReason != "" {
				factPayload["interrupt_reason"] = outcome.interruptReason
			}
			if outcome.interruptCode != "" {
				factPayload["interrupt_terminal_code"] = outcome.interruptCode
			}
			reports = append(reports, formatInterruptEscalationReport(snapshot.Title, input.TaskID, MaxAutoInterruptResumes, waitReason, snapshot.Quiet))
			return settleTaskStatusWithWaiting(ctx, queries, lease, snapshot, input,
				"waiting", "", "idle", InterruptResumeLimitReasonCode, waitReason, InterruptEscalatedWakeSource, reports, factPayload)
		}
		resumeAfter := now.UTC().Add(InterruptRecoveryBackoff(consecutive, DefaultInterruptRecoveryGrace)).Truncate(time.Second)
		preInterruptAt := resolvePreInterruptActivityAt(snapshot, attempt, now)
		factPayload["auto_resume_eligible"] = true
		factPayload["auto_resume_count"] = consecutive
		factPayload["max_auto_resumes"] = MaxAutoInterruptResumes
		factPayload["wait_reason"] = outcome.waitReason
		factPayload["wake_source"] = outcome.wakeSource
		factPayload["resume_after"] = resumeAfter.Format(time.RFC3339)
		if !preInterruptAt.IsZero() {
			factPayload["pre_interrupt_activity_at"] = preInterruptAt.UTC().Format(time.RFC3339)
		}
		if outcome.interruptReason != "" {
			factPayload["interrupt_reason"] = outcome.interruptReason
		}
		if outcome.interruptCode != "" {
			factPayload["interrupt_terminal_code"] = outcome.interruptCode
		}
		if outcome.failureMessage != "" {
			factPayload["interrupt_message"] = truncateRunes(outcome.failureMessage, maxInterruptMessageRunes)
		}
	}
	return settleTaskStatusWithWaiting(ctx, queries, lease, snapshot, input, outcome.workItemState, "", outcome.status, outcome.stopReason, outcome.waitReason, outcome.wakeSource, reports, factPayload)
}

func resolvePreInterruptActivityAt(
	snapshot store.LockTaskExecutionSnapshotRow,
	attempt store.TaskAttempt,
	now time.Time,
) time.Time {
	var anchor time.Time
	consider := func(ts pgtype.Timestamptz) {
		if !ts.Valid || ts.Time.IsZero() {
			return
		}
		u := ts.Time.UTC()
		if anchor.IsZero() || u.After(anchor) {
			anchor = u
		}
	}
	consider(snapshot.TaskExecutionUpdatedAt)
	consider(attempt.UpdatedAt)
	consider(attempt.CreatedAt)
	if !now.IsZero() {
		clamped := now.UTC()
		if anchor.IsZero() || clamped.Before(anchor) {
			return clamped
		}
	}
	return anchor
}

func settleTaskStatusWithWaiting(
	ctx context.Context,
	queries *store.Queries,
	lease store.WorkItem,
	snapshot store.LockTaskExecutionSnapshotRow,
	input WorkerTransitionInput,
	workItemState, resolution, status, reason, waitReason, wakeSource string,
	reports []string,
	payload map[string]any,
) error {
	if strings.TrimSpace(workItemState) == "" {
		workItemState = "in_progress"
	}
	var resolutionParam, waitReasonParam, wakeSourceParam pgtype.Text
	if workItemState == "resolved" {
		resolutionParam = optionalText(resolution)
	}
	if workItemState == "waiting" {
		waitReasonParam = optionalText(waitReason)
		wakeSourceParam = optionalText(wakeSource)
	}
	nextRevision := input.ExpectedExecutionRevision + 1
	if err := insertFact(ctx, queries, factInput{
		TaskID: input.TaskID, TenantID: lease.TenantID, Generation: input.ExecutionGeneration,
		Revision: nextRevision, Kind: "TASK_EXECUTION_CHANGED", Status: status,
		ControlSettledRevision: intValue(lease.TaskControlSettledRevision), SourceOperationID: input.OperationID,
		ReasonCode: reason, Payload: payload,
	}); err != nil {
		return err
	}
	if _, err := queries.AdvanceTaskExecutionStatus(ctx, store.AdvanceTaskExecutionStatusParams{
		WorkItemState: workItemState, Resolution: resolutionParam, NextStatus: status, ReasonCode: optionalText(reason),
		WaitReason: waitReasonParam, WakeSource: wakeSourceParam,
		TaskID: input.TaskID, TenantID: lease.TenantID, Generation: input.ExecutionGeneration,
		ExpectedExecutionRevision: input.ExpectedExecutionRevision,
		ExpectedControlRevision:   *input.ExpectedControlRevision, ExpectedStatus: "running",
	}); errors.Is(err, pgx.ErrNoRows) {
		return ErrConflict
	} else if err != nil {
		return err
	}
	for _, report := range reports {
		if err := appendTaskReport(ctx, queries, snapshot, input.ExecutionGeneration, report); err != nil {
			return err
		}
	}
	if status == "waiting_for_approval" && strings.TrimSpace(snapshot.CoordinatorContextKey) != "" {
		if err := queries.NotifyAgentTaskProgress(ctx, strings.TrimSpace(snapshot.CoordinatorContextKey)); err != nil {
			return err
		}
	}
	if err := appendExecutionEventsForRooms(ctx, queries, lease.TenantID, []string{snapshot.EventRoomID}, input.TaskID,
		snapshot.ResultAgentActorID, snapshot.Version, nextRevision, status, true); err != nil {
		return err
	}
	return agentruntimestate.PublishTaskOriginInvalidations(ctx, queries, lease.TenantID, input.TaskID)
}

func cancelStoppedAttemptSubmissions(
	ctx context.Context,
	queries *store.Queries,
	taskID string,
	generation int64,
	attemptID string,
	revisions []store.TaskInputRevision,
) error {
	var effectIDs []string
	for _, revision := range revisions {
		if revision.AttemptID != attemptID {
			continue
		}
		var ids []string
		if json.Unmarshal(revision.MessageEffectIds, &ids) != nil {
			return ErrConflict
		}
		effectIDs = append(effectIDs, ids...)
	}
	_, err := queries.CancelStoppedTaskSubmitEffects(ctx, store.CancelStoppedTaskSubmitEffectsParams{
		TaskID: taskID, Generation: generation, EffectIds: effectIDs,
	})
	return err
}

func taskInputOperationID(taskID string, generation int64, attemptID string, inputRevision int64) string {
	return "task:" + taskID + ":g:" + strconv.FormatInt(generation, 10) + ":attempt:" + attemptID +
		":input:" + strconv.FormatInt(inputRevision, 10)
}
