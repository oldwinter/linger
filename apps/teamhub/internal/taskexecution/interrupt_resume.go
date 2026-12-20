package taskexecution

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/realtime"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

const (
	// InterruptWakeSource marks a Work Item waiting for automatic recovery
	// after an infrastructure interruption (update, restart, disconnect, or
	// transient reconnect placement race).
	InterruptWakeSource = "interrupt_recovery"
	// InterruptEscalatedWakeSource marks a Work Item escalated out of automatic
	// interruption recovery after reaching MaxAutoInterruptResumes.
	InterruptEscalatedWakeSource = "manual"
	// InterruptStopReasonCode records an Attempt paused for automatic recovery
	// after an infrastructure interruption.
	InterruptStopReasonCode = "interrupted_for_recovery"
	// InterruptResumeLimitReasonCode records a Task escalated to manual
	// intervention after exhausting consecutive automatic interrupt resumes.
	InterruptResumeLimitReasonCode = "interrupt_resume_limit_reached"
	// MaxAutoInterruptResumes caps consecutive automatic interrupt resumes per
	// Task before escalating to the coordinating Meta for manual intervention.
	MaxAutoInterruptResumes = 3
	// DefaultInterruptWatchdogInterval is the River periodic interval between
	// safety-net sweeps for interrupted Tasks awaiting automatic recovery.
	DefaultInterruptWatchdogInterval = time.Minute
	// DefaultInterruptRecoveryGrace delays automatic resume after interruption
	// or Local Computer reconnect so upgrade restarts and reconnect flapping
	// settle before dispatching a new turn.
	DefaultInterruptRecoveryGrace = 20 * time.Second
	// DefaultInterruptWatchdogBatchLimit bounds how many interrupted Tasks one
	// watchdog sweep inspects.
	DefaultInterruptWatchdogBatchLimit int32 = 100

	// InterruptResumeSourceWatchdog tags resumes initiated by periodic sweeps.
	InterruptResumeSourceWatchdog = "watchdog"
	// InterruptResumeSourceComputerOnline tags resumes initiated after the
	// Task's bound Local Computer comes back online.
	InterruptResumeSourceComputerOnline = "computer_online"

	maxInterruptWaitReasonRunes = 500
	maxInterruptMessageRunes    = 500
)

// InterruptRecoveryInfo describes a classified recoverable infrastructure
// interruption observed while reconciling a running Task Attempt.
type InterruptRecoveryInfo struct {
	Reason  string
	Code    string
	Message string
}

// ClassifyAttemptInterrupt determines whether a non-timed-out, non-rate-limited
// Attempt stop came from an infrastructure, update, restart, or reconnect
// interruption that is safe to auto-resume. Explicit Run cancellations
// (such as Desktop "Quit and Stop Tasks", "Stop All Computer Use", manual Run
// cancellation, or StopTask) always produce runs.canceled and are never
// classified as recoverable interrupts; permanent runtime or parameter failures
// are also excluded.
func ClassifyAttemptInterrupt(runs currentAttemptRuns) (InterruptRecoveryInfo, bool) {
	if runs.canceled {
		return InterruptRecoveryInfo{}, false
	}
	if runs.failed {
		code := strings.ToLower(strings.TrimSpace(runs.terminalCode))
		if code == "rate_limited" {
			return InterruptRecoveryInfo{}, false
		}
		msg := strings.TrimSpace(runs.failureMessage)
		if code == "interrupted" {
			if strings.Contains(msg, "reason=update_install") {
				return InterruptRecoveryInfo{
					Reason:  "update_install",
					Code:    "update_install",
					Message: msg,
				}, true
			}
			if strings.Contains(msg, "reason=host_restart") {
				return InterruptRecoveryInfo{
					Reason:  "host_restart",
					Code:    "host_restart",
					Message: msg,
				}, true
			}
		}
		if reason, ok := recoverableInterruptCodeReason(code); ok {
			return InterruptRecoveryInfo{
				Reason:  reason,
				Code:    code,
				Message: msg,
			}, true
		}
		if code == "" {
			if reason, inferredCode, ok := recoverableInterruptSentinelMessage(msg); ok {
				return InterruptRecoveryInfo{
					Reason:  reason,
					Code:    inferredCode,
					Message: msg,
				}, true
			}
		}
		return InterruptRecoveryInfo{}, false
	}
	return InterruptRecoveryInfo{}, false
}

func recoverableInterruptCodeReason(code string) (string, bool) {
	switch code {
	case "interrupted", "process_interrupted":
		return "process_interrupted", true
	case "agent_moved":
		return "agent_moved", true
	case "computer_disconnected":
		return "computer_disconnected", true
	case "computer_unavailable":
		return "computer_unavailable", true
	case "local_computer_offline", "computer_offline":
		return "local_computer_offline", true
	case "runner_disconnected", "runner_offline":
		return "runner_disconnected", true
	case "server_restarted", "service_restarted":
		return "server_restarted", true
	case "update_install":
		return "update_install", true
	case "host_restart":
		return "host_restart", true
	case "update_restart":
		return "update_restart", true
	case "daemon_restarted", "daemon_stopped", "daemon_shutdown", "shutdown":
		return "daemon_restarted", true
	default:
		return "", false
	}
}

func recoverableInterruptSentinelMessage(message string) (reason, code string, ok bool) {
	normalized := strings.ToLower(strings.TrimSpace(message))
	switch normalized {
	case "process_interrupted":
		return "process_interrupted", "process_interrupted", true
	case "agent_moved", "the agent no longer runs on this computer":
		return "agent_moved", "agent_moved", true
	case "local computer is offline",
		"the local computer is offline",
		"the owner's local computer is offline",
		"local computer is offline or not yet reconciled":
		return "local_computer_offline", "local_computer_offline", true
	case "computer_disconnected":
		return "computer_disconnected", "computer_disconnected", true
	case "computer_unavailable":
		return "computer_unavailable", "computer_unavailable", true
	case "server_restarted":
		return "server_restarted", "server_restarted", true
	case "update_install":
		return "update_install", "update_install", true
	case "host_restart":
		return "host_restart", "host_restart", true
	case "update_restart":
		return "update_restart", "update_restart", true
	default:
		return "", "", false
	}
}

// InterruptRecoveryBackoff computes the bounded exponential backoff window
// before the next automatic recovery attempt (1x, 2x, 4x baseGrace).
func InterruptRecoveryBackoff(consecutiveAutoResumes int, baseGrace time.Duration) time.Duration {
	if baseGrace <= 0 {
		baseGrace = DefaultInterruptRecoveryGrace
	}
	if consecutiveAutoResumes < 0 {
		consecutiveAutoResumes = 0
	}
	if consecutiveAutoResumes > 4 {
		consecutiveAutoResumes = 4
	}
	return baseGrace * (1 << consecutiveAutoResumes)
}

// FormatInterruptWaitReason formats a Work Item wait_reason string for an
// interrupted Task waiting for automatic recovery, bounded to 500 runes.
func FormatInterruptWaitReason(reason string) string {
	trimmed := strings.TrimSpace(reason)
	var text string
	if trimmed != "" {
		text = fmt.Sprintf(
			"Interrupted by LingerX update, restart, or Computer reconnect (%s); waiting to resume automatically.",
			trimmed,
		)
	} else {
		text = "Interrupted by LingerX update, restart, or Computer reconnect; waiting to resume automatically."
	}
	return clampInterruptWaitReason(text)
}

// FormatInterruptEscalatedWaitReason formats the Work Item wait_reason recorded
// when a Task exhausts its consecutive automatic interrupt-resume budget and
// escalates to manual intervention.
func FormatInterruptEscalatedWaitReason(reason string, maxResumes int) string {
	if maxResumes <= 0 {
		maxResumes = MaxAutoInterruptResumes
	}
	trimmed := strings.TrimSpace(reason)
	var text string
	if trimmed != "" {
		text = fmt.Sprintf(
			"Automatic restart recovery limit (%d consecutive attempts) reached after %s; manual intervention required.",
			maxResumes,
			trimmed,
		)
	} else {
		text = fmt.Sprintf(
			"Automatic restart recovery limit (%d consecutive attempts) reached; manual intervention required.",
			maxResumes,
		)
	}
	return clampInterruptWaitReason(text)
}

// FormatInterruptAutoResumeInstruction returns the system resume prompt
// delivered into a Task when InterruptedTaskWatchdog wakes it.
func FormatInterruptAutoResumeInstruction(reason string, attempt, maxAttempts int) string {
	if attempt < 1 {
		attempt = 1
	}
	if maxAttempts < attempt {
		maxAttempts = MaxAutoInterruptResumes
	}
	reasonClause := ""
	if trimmed := strings.TrimSpace(reason); trimmed != "" {
		reasonClause = fmt.Sprintf(" (interruption reason: %s)", trimmed)
	}
	body := fmt.Sprintf(
		"This Task was interrupted by a LingerX update, service restart, or temporary Local Computer disconnect%s "+
			"and has been automatically resumed now that the Computer is online (automatic recovery attempt %d of %d). "+
			"Inspect your existing workspace, worktree, files, and prior progress first, then continue from where you left off without repeating already completed steps.",
		reasonClause,
		attempt,
		maxAttempts,
	)
	if utf8.RuneCountInString(body) > MaxTaskInputRunes {
		return string([]rune(body)[:MaxTaskInputRunes])
	}
	return body
}

func formatInterruptEscalationReport(taskTitle, taskID string, maxResumes int, waitReason string, quiet bool) string {
	report := fmt.Sprintf(
		"Task %s (%s) paused after %d consecutive automatic restart-recovery attempts and now requires manual intervention: %s",
		taskTitle,
		taskID,
		maxResumes,
		waitReason,
	)
	if quiet {
		report += " " + quietTaskNote + "Remind the user without it, or say nothing."
	}
	return report
}

func clampInterruptWaitReason(reason string) string {
	if utf8.RuneCountInString(reason) > maxInterruptWaitReasonRunes {
		return string([]rune(reason)[:maxInterruptWaitReasonRunes])
	}
	return reason
}

// InterruptResumeOutcome describes the result of evaluating an interrupted Task
// for automatic recovery.
type InterruptResumeOutcome string

const (
	// InterruptResumeOutcomeSkipped means the Task was no longer eligible
	// (already resumed, explicitly stopped, archived, moved revisions, backoff
	// not yet elapsed, agent revoked, or bound Computer still offline).
	InterruptResumeOutcomeSkipped InterruptResumeOutcome = "skipped"
	// InterruptResumeOutcomeResumed means the Task was woken with a new Attempt.
	InterruptResumeOutcomeResumed InterruptResumeOutcome = "resumed"
	// InterruptResumeOutcomeEscalated means the Task reached
	// MaxAutoInterruptResumes and was escalated to manual intervention.
	InterruptResumeOutcomeEscalated InterruptResumeOutcome = "escalated"
)

// InterruptResumeOptions controls CAS fencing, Computer filtering, provenance
// tagging, backoff enforcement, and circuit-breaker limits for interrupt recovery.
type InterruptResumeOptions struct {
	ExpectedGeneration        int64
	ExpectedExecutionRevision int64
	ComputerIDFilter          string
	Source                    string
	MaxAutoResumes            int
	Now                       time.Time
}

// InterruptResumeDecision reports the transactional decision taken on one Task.
type InterruptResumeDecision struct {
	Outcome           InterruptResumeOutcome
	TaskID            string
	TenantID          string
	Generation        int64
	ExecutionRevision int64
	AutoResumeCount   int
	InterruptReason   string
	ComputerID        string
	WaitReason        string
}

// InterruptFactRecord is the minimal projection of task_execution_facts needed
// to evaluate consecutive interrupt auto-resume streaks and stop eligibility.
type InterruptFactRecord struct {
	ExecutionStatus string
	ReasonCode      string
	CausedByActorID string
	Payload         []byte
	CreatedAt       time.Time
}

type interruptFactPayloadView struct {
	AutoResumeEligible     bool   `json:"auto_resume_eligible"`
	InterruptAutoResume    bool   `json:"interrupt_auto_resume"`
	InterruptReason        string `json:"interrupt_reason"`
	InterruptTerminalCode  string `json:"interrupt_terminal_code"`
	ResumeAfter            string `json:"resume_after"`
	PreInterruptActivityAt string `json:"pre_interrupt_activity_at"`
}

func isExplicitCancelInterruptPayload(view interruptFactPayloadView) bool {
	return strings.EqualFold(strings.TrimSpace(view.InterruptReason), "agent_run_canceled") ||
		strings.EqualFold(strings.TrimSpace(view.InterruptTerminalCode), "agent_run_canceled")
}

// CountConsecutiveAutoInterruptResumes counts how many consecutive automatic
// interrupt resumes occurred in facts (ordered by ascending execution_revision)
// since the last human/Meta wake, clean completion, or non-interrupt transition.
func CountConsecutiveAutoInterruptResumes(facts []InterruptFactRecord) int {
	consecutive := 0
	pausedForInterrupt := false
	for _, fact := range facts {
		switch {
		case fact.ExecutionStatus == "idle" && fact.ReasonCode == InterruptStopReasonCode:
			pausedForInterrupt = true
		case fact.ExecutionStatus == "running" && isInterruptAutoResumeFact(fact, pausedForInterrupt):
			consecutive++
			pausedForInterrupt = false
		case fact.ExecutionStatus == "running":
			consecutive = 0
			pausedForInterrupt = false
		case fact.ExecutionStatus == "idle" && fact.ReasonCode == InterruptResumeLimitReasonCode:
			pausedForInterrupt = false
		default:
			consecutive = 0
			pausedForInterrupt = false
		}
	}
	return consecutive
}

func isInterruptAutoResumeFact(fact InterruptFactRecord, afterInterruptPause bool) bool {
	if len(fact.Payload) > 0 {
		var view interruptFactPayloadView
		if json.Unmarshal(fact.Payload, &view) == nil && view.InterruptAutoResume {
			return true
		}
	}
	return afterInterruptPause && fact.ReasonCode == TaskInputSystem
}

// IsLatestFactAutoResumeEligible checks whether the latest fact in facts
// explicitly marks an infrastructure interruption eligible for auto-resume and
// not an explicit user/Meta stop or cancellation.
func IsLatestFactAutoResumeEligible(facts []InterruptFactRecord) (interruptFactPayloadView, bool) {
	if len(facts) == 0 {
		return interruptFactPayloadView{}, false
	}
	latest := facts[len(facts)-1]
	if latest.ExecutionStatus != "idle" ||
		latest.ReasonCode != InterruptStopReasonCode ||
		strings.TrimSpace(latest.CausedByActorID) != "" {
		return interruptFactPayloadView{}, false
	}
	if len(latest.Payload) == 0 {
		return interruptFactPayloadView{}, false
	}
	var view interruptFactPayloadView
	if json.Unmarshal(latest.Payload, &view) != nil || !view.AutoResumeEligible || isExplicitCancelInterruptPayload(view) {
		return interruptFactPayloadView{}, false
	}
	return view, true
}

func storeFactsToInterruptFactRecords(rows []store.TaskExecutionFact) []InterruptFactRecord {
	out := make([]InterruptFactRecord, 0, len(rows))
	for _, row := range rows {
		out = append(out, InterruptFactRecord{
			ExecutionStatus: row.ExecutionStatus,
			ReasonCode:      textValue(row.ReasonCode),
			CausedByActorID: textValue(row.CausedByActorID),
			Payload:         row.Payload,
			CreatedAt:       row.CreatedAt.Time,
		})
	}
	return out
}

func countConsecutiveAutoInterruptResumesFromStoreFacts(rows []store.TaskExecutionFact) int {
	return CountConsecutiveAutoInterruptResumes(storeFactsToInterruptFactRecords(rows))
}

type agentComputerPlacement struct {
	Active         bool
	ComputerID     string
	ComputerOnline bool
}

func lookupAgentComputerPlacementTx(
	ctx context.Context,
	tx pgx.Tx,
	tenantID, actorID string,
) (agentComputerPlacement, error) {
	var status string
	var computerID pgtype.Text
	var computerStatus pgtype.Text
	var computerRemoved pgtype.Timestamptz
	err := tx.QueryRow(ctx, `
		SELECT reg.status,
		       reg.computer_id,
		       lc.status,
		       lc.removed_at
		FROM public.agent_registrations reg
		LEFT JOIN public.local_computers lc
		  ON lc.computer_id = reg.computer_id
		WHERE reg.actor_id = $1
		  AND reg.tenant_id = $2
	`, actorID, tenantID).Scan(&status, &computerID, &computerStatus, &computerRemoved)
	if errors.Is(err, pgx.ErrNoRows) {
		return agentComputerPlacement{}, nil
	}
	if err != nil {
		return agentComputerPlacement{}, err
	}
	cid := strings.TrimSpace(computerID.String)
	online := cid == "" || (computerStatus.Valid && computerStatus.String == "online" && !computerRemoved.Valid)
	return agentComputerPlacement{
		Active:         status == "active",
		ComputerID:     cid,
		ComputerOnline: online,
	}, nil
}

// ResumeOrEscalateInterruptedTaskTx atomically locks taskID inside tx, verifies
// interrupt_recovery waiting eligibility, CAS revision fences, active Agent and
// online Computer placement, backoff timing, and the MaxAutoInterruptResumes
// circuit breaker, then either starts a new Attempt or escalates the Task to
// manual intervention. Tasks stopped explicitly via StopTask are never resumed.
func ResumeOrEscalateInterruptedTaskTx(
	ctx context.Context,
	tx pgx.Tx,
	taskID string,
	opts InterruptResumeOptions,
) (InterruptResumeDecision, error) {
	trimmedTaskID := strings.TrimSpace(taskID)
	if tx == nil || trimmedTaskID == "" {
		return InterruptResumeDecision{}, ErrInvalid
	}
	queries := store.New(tx)
	snapshot, err := queries.LockTaskExecutionSnapshot(ctx, trimmedTaskID)
	if errors.Is(err, pgx.ErrNoRows) {
		return InterruptResumeDecision{Outcome: InterruptResumeOutcomeSkipped, TaskID: trimmedTaskID}, nil
	}
	if err != nil {
		return InterruptResumeDecision{}, err
	}
	if snapshot.ArchivedAt.Valid ||
		!snapshot.TaskExecutionGeneration.Valid ||
		!snapshot.TaskExecutionRevision.Valid ||
		snapshot.WorkItemState != "waiting" ||
		snapshot.WakeSource.String != InterruptWakeSource ||
		snapshot.TaskExecutionStatus.String != "idle" ||
		snapshot.TaskExecutionReasonCode.String == "stopped" {
		return InterruptResumeDecision{
			Outcome:           InterruptResumeOutcomeSkipped,
			TaskID:            snapshot.TaskID,
			TenantID:          snapshot.TenantID,
			Generation:        intValue(snapshot.TaskExecutionGeneration),
			ExecutionRevision: intValue(snapshot.TaskExecutionRevision),
		}, nil
	}

	generation := snapshot.TaskExecutionGeneration.Int64
	revision := snapshot.TaskExecutionRevision.Int64
	if opts.ExpectedGeneration > 0 && generation != opts.ExpectedGeneration {
		return InterruptResumeDecision{
			Outcome:           InterruptResumeOutcomeSkipped,
			TaskID:            snapshot.TaskID,
			TenantID:          snapshot.TenantID,
			Generation:        generation,
			ExecutionRevision: revision,
		}, nil
	}
	if opts.ExpectedExecutionRevision > 0 && revision != opts.ExpectedExecutionRevision {
		return InterruptResumeDecision{
			Outcome:           InterruptResumeOutcomeSkipped,
			TaskID:            snapshot.TaskID,
			TenantID:          snapshot.TenantID,
			Generation:        generation,
			ExecutionRevision: revision,
		}, nil
	}

	computerID := ""
	if snapshot.ResultAgentActorID != "" {
		placement, placeErr := lookupAgentComputerPlacementTx(ctx, tx, snapshot.TenantID, snapshot.ResultAgentActorID)
		if placeErr != nil {
			return InterruptResumeDecision{}, placeErr
		}
		computerID = placement.ComputerID
		if !placement.Active {
			return InterruptResumeDecision{
				Outcome:           InterruptResumeOutcomeSkipped,
				TaskID:            snapshot.TaskID,
				TenantID:          snapshot.TenantID,
				Generation:        generation,
				ExecutionRevision: revision,
				ComputerID:        computerID,
			}, nil
		}
		if filter := strings.TrimSpace(opts.ComputerIDFilter); filter != "" && computerID != filter {
			return InterruptResumeDecision{
				Outcome:           InterruptResumeOutcomeSkipped,
				TaskID:            snapshot.TaskID,
				TenantID:          snapshot.TenantID,
				Generation:        generation,
				ExecutionRevision: revision,
				ComputerID:        computerID,
			}, nil
		}
		if !placement.ComputerOnline {
			return InterruptResumeDecision{
				Outcome:           InterruptResumeOutcomeSkipped,
				TaskID:            snapshot.TaskID,
				TenantID:          snapshot.TenantID,
				Generation:        generation,
				ExecutionRevision: revision,
				ComputerID:        computerID,
			}, nil
		}
	} else if strings.TrimSpace(opts.ComputerIDFilter) != "" {
		return InterruptResumeDecision{
			Outcome:           InterruptResumeOutcomeSkipped,
			TaskID:            snapshot.TaskID,
			TenantID:          snapshot.TenantID,
			Generation:        generation,
			ExecutionRevision: revision,
		}, nil
	}

	factRows, err := queries.ListTaskExecutionFacts(ctx, store.ListTaskExecutionFactsParams{
		TaskID:     snapshot.TaskID,
		Generation: generation,
	})
	if err != nil {
		return InterruptResumeDecision{}, err
	}
	factRecords := storeFactsToInterruptFactRecords(factRows)
	latestPayload, eligible := IsLatestFactAutoResumeEligible(factRecords)
	if !eligible {
		return InterruptResumeDecision{
			Outcome:           InterruptResumeOutcomeSkipped,
			TaskID:            snapshot.TaskID,
			TenantID:          snapshot.TenantID,
			Generation:        generation,
			ExecutionRevision: revision,
			ComputerID:        computerID,
		}, nil
	}

	now := opts.Now.UTC()
	if now.IsZero() {
		dbNow, nowErr := queries.TaskExecutionDatabaseNow(ctx)
		if nowErr != nil {
			return InterruptResumeDecision{}, nowErr
		}
		now = dbNow.Time.UTC()
	}
	if resumeAfter, ok := parseRFC3339Optional(latestPayload.ResumeAfter); ok && now.Before(resumeAfter) {
		return InterruptResumeDecision{
			Outcome:           InterruptResumeOutcomeSkipped,
			TaskID:            snapshot.TaskID,
			TenantID:          snapshot.TenantID,
			Generation:        generation,
			ExecutionRevision: revision,
			InterruptReason:   latestPayload.InterruptReason,
			ComputerID:        computerID,
		}, nil
	}

	source := strings.TrimSpace(opts.Source)
	if source == "" {
		source = InterruptResumeSourceWatchdog
	}
	maxResumes := opts.MaxAutoResumes
	if maxResumes == 0 {
		maxResumes = MaxAutoInterruptResumes
	}
	consecutive := CountConsecutiveAutoInterruptResumes(factRecords)
	if maxResumes > 0 && consecutive >= maxResumes {
		return escalateInterruptedTaskTx(ctx, queries, snapshot, latestPayload.InterruptReason, computerID, consecutive, maxResumes, source)
	}

	nextAttempt := consecutive + 1
	body := FormatInterruptAutoResumeInstruction(latestPayload.InterruptReason, nextAttempt, maxResumes)
	extraPayload := map[string]any{
		"interrupt_auto_resume":         true,
		"interrupt_auto_resume_attempt": nextAttempt,
		"interrupt_auto_resume_source":  source,
	}
	if latestPayload.InterruptReason != "" {
		extraPayload["interrupt_reason"] = latestPayload.InterruptReason
	}
	if computerID != "" {
		extraPayload["computer_id"] = computerID
	}
	res, err := appendDelegatedTaskInput(ctx, queries, snapshot, snapshot.TaskID, TaskInputSystem, body, false, extraPayload)
	if err != nil {
		return InterruptResumeDecision{}, err
	}
	return InterruptResumeDecision{
		Outcome:           InterruptResumeOutcomeResumed,
		TaskID:            snapshot.TaskID,
		TenantID:          snapshot.TenantID,
		Generation:        generation,
		ExecutionRevision: res.ExecutionRevision,
		AutoResumeCount:   nextAttempt,
		InterruptReason:   latestPayload.InterruptReason,
		ComputerID:        computerID,
	}, nil
}

func escalateInterruptedTaskTx(
	ctx context.Context,
	queries *store.Queries,
	snapshot store.LockTaskExecutionSnapshotRow,
	interruptReason, computerID string,
	consecutive, maxResumes int,
	source string,
) (InterruptResumeDecision, error) {
	generation := snapshot.TaskExecutionGeneration.Int64
	nextRevision := snapshot.TaskExecutionRevision.Int64 + 1
	waitReason := FormatInterruptEscalatedWaitReason(interruptReason, maxResumes)
	payload := map[string]any{
		"auto_resume_eligible": false,
		"auto_resume_count":    consecutive,
		"max_auto_resumes":     maxResumes,
		"previous_wait_reason": snapshot.WaitReason.String,
		"wait_reason":          waitReason,
		"wake_source":          InterruptEscalatedWakeSource,
		"escalated_by":         source,
	}
	if interruptReason != "" {
		payload["interrupt_reason"] = interruptReason
	}
	if computerID != "" {
		payload["computer_id"] = computerID
	}
	if err := insertFact(ctx, queries, factInput{
		TaskID:                 snapshot.TaskID,
		TenantID:               snapshot.TenantID,
		Generation:             generation,
		Revision:               nextRevision,
		Kind:                   "TASK_EXECUTION_CHANGED",
		Status:                 "idle",
		ControlSettledRevision: intValue(snapshot.TaskControlSettledRevision),
		ReasonCode:             InterruptResumeLimitReasonCode,
		Payload:                payload,
	}); err != nil {
		return InterruptResumeDecision{}, err
	}
	if _, err := queries.AdvanceTaskExecutionStatus(ctx, store.AdvanceTaskExecutionStatusParams{
		WorkItemState:             "waiting",
		Resolution:                pgtype.Text{},
		NextStatus:                "idle",
		ReasonCode:                optionalText(InterruptResumeLimitReasonCode),
		WaitReason:                optionalText(waitReason),
		WakeSource:                optionalText(InterruptEscalatedWakeSource),
		TaskID:                    snapshot.TaskID,
		TenantID:                  snapshot.TenantID,
		Generation:                generation,
		ExpectedExecutionRevision: snapshot.TaskExecutionRevision.Int64,
		ExpectedControlRevision:   intValue(snapshot.TaskControlRevision),
		ExpectedStatus:            "idle",
	}); errors.Is(err, pgx.ErrNoRows) {
		return InterruptResumeDecision{}, ErrConflict
	} else if err != nil {
		return InterruptResumeDecision{}, err
	}
	report := formatInterruptEscalationReport(snapshot.Title, snapshot.TaskID, maxResumes, waitReason, snapshot.Quiet)
	if err := appendTaskReport(ctx, queries, snapshot, generation, report); err != nil {
		return InterruptResumeDecision{}, err
	}
	eventRoomID := strings.TrimSpace(snapshot.EventRoomID)
	if eventRoomID == "" {
		eventRoomID = strings.TrimSpace(snapshot.OriginRoomID)
	}
	if eventRoomID != "" {
		if err := appendExecutionEventsForRooms(ctx, queries, snapshot.TenantID, []string{eventRoomID}, snapshot.TaskID,
			snapshot.ResultAgentActorID, snapshot.Version, nextRevision, "idle", true); err != nil {
			return InterruptResumeDecision{}, err
		}
	} else if err := realtime.Invalidate(ctx, queries, realtime.Invalidation{
		TenantID: snapshot.TenantID,
		Resource: realtime.InvalidateWorkItems,
		ID:       snapshot.TenantID,
	}); err != nil {
		return InterruptResumeDecision{}, err
	}
	return InterruptResumeDecision{
		Outcome:           InterruptResumeOutcomeEscalated,
		TaskID:            snapshot.TaskID,
		TenantID:          snapshot.TenantID,
		Generation:        generation,
		ExecutionRevision: nextRevision,
		AutoResumeCount:   consecutive,
		InterruptReason:   interruptReason,
		ComputerID:        computerID,
		WaitReason:        waitReason,
	}, nil
}
