package reminder

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/messagecreation"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/roomevent"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

// unfinishedOccurrenceTTL bounds how long an undelivered wake or non-terminal
// trigger Message can suppress later fires, so a lost wake cannot wedge a
// Routine permanently.
const (
	unfinishedOccurrenceTTL = 24 * time.Hour
	// precheckTimeout bounds external precheck command execution so a stalled
	// precheck cannot hold a shared schedule queue worker slot indefinitely.
	// Allow a small margin above MaxPrecheckTimeout so a runner configured to
	// the maximum timeout reports its own timeout detail before the outer guard.
	precheckTimeout = MaxPrecheckTimeout + 5*time.Second
)

// fireOccurrence delivers one scheduled occurrence and enqueues the next one in
// the same transaction. found is false when the occurrence is stale or skipped.
func (s *Service) fireOccurrence(ctx context.Context, reminderID string, dueAt time.Time) (ScheduleResult, bool, error) {
	if s.isPaused() {
		return ScheduleResult{}, false, nil
	}
	// Evaluate an optional precheck command and high-quota guard outside the
	// row lock so external RPCs/checks never hold PostgreSQL locks.
	var precheckRan bool
	var precheckPassed, precheckRejected bool
	var precheckDetail string
	var precheckOutput string
	var precheckCmd string
	var quotaDecision QuotaGuardDecision
	peek, err := peekOccurrence(ctx, store.New(s.pool), reminderID, dueAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return ScheduleResult{}, false, nil
	}
	if err != nil {
		return ScheduleResult{}, false, err
	}
	peekZoneAgentID := strings.TrimSpace(peek.TemplateAgentActorID.String)
	if peekZoneAgentID == "" {
		peekZoneAgentID = strings.TrimSpace(peek.MentionActorID.String)
	}
	peekOwnerAccountID := resolveRoutineOwnerAccountID(ctx, store.New(s.pool), peek)
	peekZonePaused, _ := s.isRoutinePausedByZone(ctx, peek.TenantID, peekOwnerAccountID, peek.RoomID, peekZoneAgentID)
	var preflightBlock string
	if peek.PrecheckCommand.Valid || s.getQuotaGuard() != nil {
		preflightBlock, err = executionBlock(ctx, store.New(s.pool), peek)
		if err != nil {
			return ScheduleResult{}, false, err
		}
	}
	if preflightBlock == "" && !peekZonePaused && !isMissedRunGraceExceeded(peek, dueAt, s.currentTime()) {
		if !(peek.CadenceKind.String == "once_wait" && peek.WaitEventSource.String == QuotaWaitEventSource) {
			if quotaGuard := s.getQuotaGuard(); quotaGuard != nil {
				guardCtx, cancel := context.WithTimeout(ctx, DefaultQuotaGuardTimeout)
				decision, guardErr := quotaGuard(guardCtx, reminderFromRecord(peek))
				cancel()
				if guardErr == nil && decision.Available {
					quotaDecision = decision
				}
			}
		}
		if !quotaDecision.Blocked && peek.PrecheckCommand.Valid && strings.TrimSpace(peek.PrecheckCommand.String) != "" {
			precheckRan = true
			precheckCmd = peek.PrecheckCommand.String
			precheckRunner := s.getPrecheck()
			if precheckRunner == nil {
				precheckPassed = false
				precheckDetail = "precheck runner is not configured"
			} else {
				precheckCtx, cancel := context.WithTimeout(ctx, precheckTimeout)
				res, runErr := precheckRunner(precheckCtx, reminderFromRecord(peek))
				cancel()
				if runErr != nil {
					return ScheduleResult{}, false, runErr
				}
				precheckPassed = res.Passed
				precheckRejected = res.RejectedByPolicy
				if res.Passed {
					precheckOutput = res.Output
				} else {
					if strings.TrimSpace(res.Detail) != "" {
						precheckDetail = res.Detail
					} else {
						precheckDetail = fmt.Sprintf("precheck exited with status %d", res.ExitCode)
					}
				}
			}
		}
	}

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return ScheduleResult{}, false, err
	}
	defer tx.Rollback(ctx)
	queries := store.New(tx)
	if err := lockExecutionRoom(ctx, queries, peek.RoomID); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return ScheduleResult{}, false, nil
		}
		return ScheduleResult{}, false, err
	}
	record, err := queries.LockRoomReminder(ctx, store.LockRoomReminderParams{ID: reminderID, RoomID: peek.RoomID, TenantID: peek.TenantID})
	if errors.Is(err, pgx.ErrNoRows) || (err == nil && !occurrenceMatches(record, dueAt)) {
		return ScheduleResult{}, false, nil
	}
	if err != nil {
		return ScheduleResult{}, false, err
	}
	// A grant can disappear during a precheck. Hold the Room and Routine
	// locks through the final decision, dispatch and schedule commit.
	reason, err := executionBlock(ctx, queries, record)
	if err != nil {
		return ScheduleResult{}, false, err
	}
	if reason == "" && record.Revision == peek.Revision {
		reason = preflightBlock
	}
	if reason != "" {
		if err := suspendOccurrenceTx(ctx, queries, record, s.currentTime(), reason); err != nil {
			return ScheduleResult{}, false, err
		}
		return ScheduleResult{ReminderID: record.ID, RoomID: record.RoomID, ScheduledFor: dueAt, FireStatus: RunStatusSkippedInactive}, false, tx.Commit(ctx)
	}
	status, err := templateAgentStatus(ctx, queries, record)
	if err != nil {
		return ScheduleResult{}, false, err
	}
	now := s.currentTime()
	triggerKind := scheduledTriggerKind(record)
	advanceSchedule := func(deferUntil *time.Time) (advanceResult, func(fireStatus, detail string) (string, string), error) {
		adv, advErr := advanceOccurrenceTx(ctx, tx, queries, record, dueAt, now, deferUntil)
		if advErr != nil {
			return advanceResult{}, nil, advErr
		}
		recordOutcome := func(fireStatus, detail string) (string, string) {
			if adv.RRuleCompleted {
				combined := adv.RRuleDetail
				if detail != "" {
					combined = formatFireDetail(detail + "; " + adv.RRuleDetail)
				}
				return "rrule_completed", combined
			}
			return fireStatus, detail
		}
		return adv, recordOutcome, nil
	}
	// Skip firing when an enclosing Ops Canvas Project Context Zone owned by
	// this routine's human owner is paused.
	zoneAgentID := strings.TrimSpace(record.TemplateAgentActorID.String)
	if zoneAgentID == "" {
		zoneAgentID = strings.TrimSpace(record.MentionActorID.String)
	}
	ownerAccountID := resolveRoutineOwnerAccountID(ctx, queries, record)
	if zonePaused, pauseReason := s.isRoutinePausedByZone(ctx, record.TenantID, ownerAccountID, record.RoomID, zoneAgentID); zonePaused {
		advance, recordOutcome, err := advanceSchedule(nil)
		if err != nil {
			return ScheduleResult{}, false, err
		}
		detail := formatFireDetail(pauseReason)
		if detail == "" {
			detail = "paused by project context zone"
		}
		outStatus, outDetail := recordOutcome(RunStatusSkippedInactive, detail)
		if err := queries.RecordRoomReminderFireOutcome(ctx, store.RecordRoomReminderFireOutcomeParams{
			ID: record.ID, LastFireStatus: outStatus, LastFireAt: requiredTimestamptz(now), LastFireDetail: outDetail,
		}); err != nil {
			return ScheduleResult{}, false, err
		}
		if _, err := recordRoutineRunTx(ctx, queries, routineRunInsert{
			Record:      record,
			TriggerKind: triggerKind,
			Status:      RunStatusSkippedInactive,
			StartedAt:   now,
			FinishedAt:  &now,
			Summary:     detail,
		}); err != nil {
			return ScheduleResult{}, false, err
		}
		return ScheduleResult{
			ReminderID: record.ID, ScheduledFor: dueAt, NextRunAt: advance.NextRunAt,
			RoomID: record.RoomID, FireStatus: outStatus,
		}, false, tx.Commit(ctx)
	}
	// No active Agent speaks for this copy: skip the occurrence, keep the schedule.
	if status != "active" {
		_, recordOutcome, err := advanceSchedule(nil)
		if err != nil {
			return ScheduleResult{}, false, err
		}
		outStatus, outDetail := recordOutcome(RunStatusSkippedInactive, "")
		if err := queries.RecordRoomReminderFireOutcome(ctx, store.RecordRoomReminderFireOutcomeParams{
			ID: record.ID, LastFireStatus: outStatus, LastFireAt: requiredTimestamptz(now), LastFireDetail: outDetail,
		}); err != nil {
			return ScheduleResult{}, false, err
		}
		if _, err := recordRoutineRunTx(ctx, queries, routineRunInsert{
			Record:      record,
			TriggerKind: triggerKind,
			Status:      RunStatusSkippedInactive,
			StartedAt:   now,
			FinishedAt:  &now,
			Summary:     "bound agent is inactive",
		}); err != nil {
			return ScheduleResult{}, false, err
		}
		return ScheduleResult{}, false, tx.Commit(ctx)
	}
	// If the occurrence is past missed_run_grace_minutes, skip instead of backfilling.
	if isMissedRunGraceExceeded(record, dueAt, now) {
		advance, recordOutcome, err := advanceSchedule(nil)
		if err != nil {
			return ScheduleResult{}, false, err
		}
		detail := formatFireDetail(fmt.Sprintf(
			"missed run grace window of %d minute(s) exceeded (due %s)",
			record.MissedRunGraceMinutes.Int32, dueAt.UTC().Format(time.RFC3339),
		))
		outStatus, outDetail := recordOutcome(RunStatusSkippedMissedGrace, detail)
		if err := queries.RecordRoomReminderFireOutcome(ctx, store.RecordRoomReminderFireOutcomeParams{
			ID: record.ID, LastFireStatus: outStatus, LastFireAt: requiredTimestamptz(now), LastFireDetail: outDetail,
		}); err != nil {
			return ScheduleResult{}, false, err
		}
		if _, err := recordRoutineRunTx(ctx, queries, routineRunInsert{
			Record:      record,
			TriggerKind: triggerKind,
			Status:      RunStatusSkippedMissedGrace,
			StartedAt:   now,
			FinishedAt:  &now,
			Summary:     detail,
		}); err != nil {
			return ScheduleResult{}, false, err
		}
		return ScheduleResult{
			ReminderID: record.ID, ScheduledFor: dueAt, NextRunAt: advance.NextRunAt,
			RoomID: record.RoomID, FireStatus: outStatus,
		}, false, tx.Commit(ctx)
	}
	// The matter this Routine serves is finished: move on without waking anyone.
	if record.TrackingItemID.Valid {
		closed, err := queries.IsTrackingItemClosed(ctx, record.TrackingItemID.String)
		if err != nil {
			return ScheduleResult{}, false, err
		}
		if closed {
			_, recordOutcome, err := advanceSchedule(nil)
			if err != nil {
				return ScheduleResult{}, false, err
			}
			outStatus, outDetail := recordOutcome("skipped_closed", "")
			if err := queries.RecordRoomReminderFireOutcome(ctx, store.RecordRoomReminderFireOutcomeParams{
				ID: record.ID, LastFireStatus: outStatus, LastFireAt: requiredTimestamptz(now), LastFireDetail: outDetail,
			}); err != nil {
				return ScheduleResult{}, false, err
			}
			if _, err := recordRoutineRunTx(ctx, queries, routineRunInsert{
				Record:      record,
				TriggerKind: triggerKind,
				Status:      RunStatusSkippedClosed,
				StartedAt:   now,
				FinishedAt:  &now,
				Summary:     "tracking item is closed",
			}); err != nil {
				return ScheduleResult{}, false, err
			}
			return ScheduleResult{}, false, tx.Commit(ctx)
		}
	}
	// Skip overlapping fires while the previous wake or Agent Run is still unfinished.
	occurrenceState, err := queries.GetRoutineLatestOccurrenceState(ctx, store.GetRoutineLatestOccurrenceStateParams{
		RoomID: record.RoomID, RoutineID: record.ID,
	})
	if err != nil {
		return ScheduleResult{}, false, err
	}
	if isPreviousOccurrenceUnfinished(occurrenceState, now) {
		_, recordOutcome, err := advanceSchedule(nil)
		if err != nil {
			return ScheduleResult{}, false, err
		}
		overlapDetail := ""
		overlapSummary := "previous occurrence still unfinished"
		if occurrenceState.HasPendingHumanDecision {
			overlapDetail = pendingApprovalOverlapDetail
			overlapSummary = pendingApprovalOverlapDetail
		}
		outStatus, outDetail := recordOutcome("skipped_overlap", overlapDetail)
		if err := queries.RecordRoomReminderFireOutcome(ctx, store.RecordRoomReminderFireOutcomeParams{
			ID: record.ID, LastFireStatus: outStatus, LastFireAt: requiredTimestamptz(now), LastFireDetail: outDetail,
		}); err != nil {
			return ScheduleResult{}, false, err
		}
		if _, err := recordRoutineRunTx(ctx, queries, routineRunInsert{
			Record:      record,
			TriggerKind: triggerKind,
			Status:      RunStatusSkippedOverlap,
			StartedAt:   now,
			FinishedAt:  &now,
			Summary:     overlapSummary,
		}); err != nil {
			return ScheduleResult{}, false, err
		}
		return ScheduleResult{}, false, tx.Commit(ctx)
	}
	// Defer automatically without waking the Agent when live Antigravity quota
	// reaches the protection threshold, keeping enabled=true for auto-resume
	// (including bounded fallback retry on stale/missing ResetsAt for one-shot
	// and RRULE routines so they are never silently consumed).
	if quotaDecision.Available && quotaDecision.Blocked {
		consecutive := 0
		if record.CadenceKind.String == "once" || record.CadenceKind.String == "once_wait" || record.CadenceKind.String == "rrule" {
			var countErr error
			consecutive, countErr = countConsecutiveQuotaGuardRunsTx(ctx, tx, record.TenantID, record.ID, now)
			if countErr != nil {
				return ScheduleResult{}, false, countErr
			}
		}
		var origRunAt *time.Time
		if record.RunAt.Valid {
			ts := record.RunAt.Time.UTC()
			origRunAt = &ts
		}
		plan := PlanQuotaGuardScheduleAction(QuotaGuardSchedulePlanInput{
			RoutineID:                 record.ID,
			CadenceKind:               record.CadenceKind.String,
			Decision:                  quotaDecision,
			OriginalRunAt:             origRunAt,
			Now:                       now,
			ConsecutiveQuotaGuardRuns: consecutive,
		})
		advance, recordOutcome, err := advanceSchedule(plan.DeferUntil)
		if err != nil {
			return ScheduleResult{}, false, err
		}
		detail := formatFireDetail(plan.Detail)
		outStatus, outDetail := recordOutcome(RunStatusSkippedPrecheck, detail)
		if err := queries.RecordRoomReminderFireOutcome(ctx, store.RecordRoomReminderFireOutcomeParams{
			ID: record.ID, LastFireStatus: outStatus, LastFireAt: requiredTimestamptz(now), LastFireDetail: outDetail,
		}); err != nil {
			return ScheduleResult{}, false, err
		}
		if _, err := recordRoutineRunTx(ctx, queries, routineRunInsert{
			Record:      record,
			TriggerKind: triggerKind,
			Status:      RunStatusSkippedPrecheck,
			StartedAt:   now,
			FinishedAt:  &now,
			Summary:     detail,
		}); err != nil {
			return ScheduleResult{}, false, err
		}
		return ScheduleResult{
			ReminderID: record.ID, ScheduledFor: dueAt, NextRunAt: advance.NextRunAt,
			RoomID: record.RoomID, FireStatus: outStatus,
		}, false, tx.Commit(ctx)
	}
	// Fail loud before waking the Agent when a structured bound source is known
	// to be disconnected, expired, or disabled so stale context is never reused.
	sourceIssue, checkErr := checkBoundSourceHealthTx(ctx, queries, record)
	if checkErr != nil {
		return ScheduleResult{}, false, checkErr
	}
	if goal, ok := parseTrackingGoal(record.TrackingPurpose.String); ok && record.TrackingItemID.Valid && sourceIssue == nil {
		// The read ran outside the lock. Discard stale evidence after any edit.
		if peek.Revision != record.Revision {
			return ScheduleResult{}, false, ErrConflict
		}
		if !record.PrecheckCommand.Valid {
			return ScheduleResult{}, false, ErrPrecheckInvalid
		}
		if precheckRan && precheckPassed && !precheckRejected && record.PrecheckCommand.String == precheckCmd {
			if err := completeTrackingGoalTx(ctx, queries, record, goal, now); err != nil {
				return ScheduleResult{}, false, err
			}
			if err := tx.Commit(ctx); err != nil {
				return ScheduleResult{}, false, err
			}
			s.notifyRoutineRunSettled(ctx, record.TenantID, record.ID, RunStatusSucceeded)
			return ScheduleResult{ReminderID: record.ID, RoomID: record.RoomID, ScheduledFor: dueAt, FireStatus: "fired"}, false, nil
		}
	}
	advance, recordOutcome, err := advanceSchedule(nil)
	if err != nil {
		return ScheduleResult{}, false, err
	}
	nextRunAtTime := advance.NextRunAt
	if sourceIssue != nil {
		alertMsgID, err := recordMissingSourceTx(ctx, queries, &record, sourceIssue, triggerKind, now)
		if err != nil {
			return ScheduleResult{}, false, err
		}
		if err := tx.Commit(ctx); err != nil {
			return ScheduleResult{}, false, err
		}
		return ScheduleResult{
			ReminderID: record.ID, MessageID: alertMsgID, ScheduledFor: dueAt, NextRunAt: nextRunAtTime,
			RoomID: record.RoomID, FireStatus: RunStatusFailedMissingSource,
		}, false, nil
	}
	if record.PrecheckCommand.Valid && strings.TrimSpace(record.PrecheckCommand.String) != "" {
		if !precheckRan || record.PrecheckCommand.String != precheckCmd || !precheckPassed || precheckRejected {
			detail := formatFireDetail(precheckDetail)
			if detail == "" {
				detail = "precheck did not pass"
			}
			runStatus := RunStatusSkippedPrecheck
			var policyError string
			if precheckRejected && record.PrecheckCommand.String == precheckCmd {
				runStatus = RunStatusFailed
				detail = formatFireDetail("Precheck policy error: " + detail)
				policyError = detail
			}
			outStatus, outDetail := recordOutcome("skipped_precheck", detail)
			if err := queries.RecordRoomReminderFireOutcome(ctx, store.RecordRoomReminderFireOutcomeParams{
				ID: record.ID, LastFireStatus: outStatus, LastFireAt: requiredTimestamptz(now), LastFireDetail: outDetail,
			}); err != nil {
				return ScheduleResult{}, false, err
			}
			if _, err := recordRoutineRunTx(ctx, queries, routineRunInsert{
				Record:       record,
				TriggerKind:  triggerKind,
				Status:       runStatus,
				ErrorMessage: policyError,
				StartedAt:    now,
				FinishedAt:   &now,
				Summary:      detail,
			}); err != nil {
				return ScheduleResult{}, false, err
			}
			return ScheduleResult{
				ReminderID: record.ID, ScheduledFor: dueAt, NextRunAt: nextRunAtTime,
				RoomID: record.RoomID, FireStatus: outStatus,
			}, false, tx.Commit(ctx)
		}
	}
	// Automated quota_reset once_wait Routines directly resume their waiting
	// Task atomically instead of posting a duplicate chat message.
	quotaResumer := s.getQuotaTaskResumer()
	if record.CadenceKind.String == "once_wait" && record.WaitEventSource.String == QuotaWaitEventSource && quotaResumer != nil {
		taskID := strings.TrimSpace(record.WaitEventKey.String)
		resumed, resumeErr := quotaResumer(ctx, tx, taskID, "Subscription quota reset window reached; automatically resuming task.")
		if resumeErr != nil {
			return ScheduleResult{}, false, resumeErr
		}
		fireStatus := "skipped_closed"
		fireDetail := "task is no longer waiting for quota reset"
		runStatus := RunStatusSkippedClosed
		if resumed {
			fireStatus = "deadline_triggered"
			fireDetail = "resumed quota-waiting task automatically"
			runStatus = RunStatusSucceeded
		}
		if err := queries.RecordRoomReminderFireOutcome(ctx, store.RecordRoomReminderFireOutcomeParams{
			ID: record.ID, LastFireStatus: fireStatus, LastFireAt: requiredTimestamptz(now), LastFireDetail: fireDetail,
		}); err != nil {
			return ScheduleResult{}, false, err
		}
		if _, err := recordRoutineRunTx(ctx, queries, routineRunInsert{
			Record:      record,
			TriggerKind: RunTriggerOnceWait,
			Status:      runStatus,
			StartedAt:   now,
			FinishedAt:  &now,
			Summary:     fireDetail,
		}); err != nil {
			return ScheduleResult{}, false, err
		}
		if err := tx.Commit(ctx); err != nil {
			return ScheduleResult{}, false, err
		}
		return ScheduleResult{
			ReminderID: record.ID, ScheduledFor: dueAt, NextRunAt: nextRunAtTime,
			RoomID: record.RoomID, FireStatus: fireStatus,
		}, resumed, nil
	}
	fireStatus := "fired"
	fireDetail := ""
	extraContext := ""
	if record.CadenceKind.String == "once_wait" {
		fireStatus = "deadline_triggered"
		fireDetail = "deadline reached without matching event"
		extraContext = "[Once-wait deadline reached without matching event]\n"
		if watchState, ok := ParseWatchPRState(record.Instruction); ok {
			if record.WorkItemID.Valid {
				watchState.WorkItemID = record.WorkItemID.String
			} else {
				watchState.WorkItemID = ""
			}
			watchState.PausedReason = WatchPRPausedDeadlineReached
			watchState.AwaitingPush = false
			if updatedInstruction, encErr := EncodeWatchPRInstruction(record.Instruction, watchState); encErr == nil {
				if err := queries.UpdateRoomReminderInstruction(ctx, store.UpdateRoomReminderInstructionParams{
					ID:          record.ID,
					Instruction: updatedInstruction,
				}); err != nil {
					return ScheduleResult{}, false, err
				}
				record.Instruction = updatedInstruction
			}
			fireDetail = "watch-pr deadline reached without terminal PR event"
			extraContext = FormatWatchPRDeadlineContext(watchState, now)
		}
	}
	if precheckOutput != "" {
		extraContext += formatPrecheckOutputContext(precheckOutput)
	}
	runRecord, err := recordRoutineRunTx(ctx, queries, routineRunInsert{
		Record:      record,
		TriggerKind: triggerKind,
		Status:      RunStatusRunning,
		StartedAt:   now,
		Summary:     fireDetail,
	})
	if err != nil {
		return ScheduleResult{}, false, err
	}
	delivery, err := deliverReminderDetailed(ctx, tx, queries, record, true, extraContext, false, deliveryAuthority{}, runRecord.ID)
	if err != nil {
		return ScheduleResult{}, false, err
	}
	if delivery.FallbackNote != "" {
		if fireDetail != "" {
			fireDetail = formatFireDetail(fireDetail + "; " + delivery.FallbackNote)
		} else {
			fireDetail = formatFireDetail(delivery.FallbackNote)
		}
	}
	fireStatus, fireDetail = recordOutcome(fireStatus, fireDetail)
	if err := queries.RecordRoomReminderFireOutcome(ctx, store.RecordRoomReminderFireOutcomeParams{
		ID: record.ID, LastFireStatus: fireStatus, LastFireAt: requiredTimestamptz(now), LastFireDetail: fireDetail,
	}); err != nil {
		return ScheduleResult{}, false, err
	}
	finalRunStatus, err := finalizeRoutineRunDeliveryTx(ctx, queries, runRecord, delivery, now, fireDetail)
	if err != nil {
		return ScheduleResult{}, false, err
	}
	if err := tx.Commit(ctx); err != nil {
		return ScheduleResult{}, false, err
	}
	if finalRunStatus != RunStatusRunning {
		s.notifyRoutineRunSettled(ctx, record.TenantID, record.ID, finalRunStatus)
	}
	return ScheduleResult{
		ReminderID: record.ID, MessageID: delivery.MessageID, ScheduledFor: dueAt,
		NextRunAt: nextRunAtTime, RoomID: record.RoomID, RoomSeq: delivery.RoomSeq, MentionDropped: delivery.MentionDropped,
		ModelOverride: record.ModelOverride.String, FireStatus: fireStatus,
	}, true, nil
}

// isMissedRunGraceExceeded reports whether a scheduled occurrence has passed
// its configured missed_run_grace_minutes window and should be skipped instead
// of backfilled.
func isMissedRunGraceExceeded(record store.RoomReminder, dueAt, now time.Time) bool {
	if !record.MissedRunGraceMinutes.Valid || record.MissedRunGraceMinutes.Int32 <= 0 {
		return false
	}
	grace := time.Duration(record.MissedRunGraceMinutes.Int32) * time.Minute
	return now.UTC().Sub(dueAt.UTC()) > grace
}

func scheduledTriggerKind(record store.RoomReminder) string {
	if record.CadenceKind.String == "once_wait" {
		if _, ok := ParseWatchPRState(record.Instruction); ok {
			return RunTriggerWatchPR
		}
		return RunTriggerOnceWait
	}
	return RunTriggerScheduled
}

const pendingApprovalOverlapDetail = "Pending approval: this conversation still has a pending human confirmation."

// isPreviousOccurrenceUnfinished reports whether the Routine still has an
// undelivered quiet wake, a non-terminal trigger Message, or a pending human
// decision card within the 24-hour expiry window.
func isPreviousOccurrenceUnfinished(state store.GetRoutineLatestOccurrenceStateRow, now time.Time) bool {
	cutoff := now.UTC().Add(-unfinishedOccurrenceTTL)
	if state.LatestUndeliveredWakeAt.Valid && state.LatestUndeliveredWakeAt.Time.After(cutoff) {
		return true
	}
	if state.LatestMessageCreatedAt.Valid && state.LatestMessageCreatedAt.Time.After(cutoff) {
		if !state.LatestMessageTerminal {
			return true
		}
		if state.HasPendingHumanDecision {
			return true
		}
	}
	return false
}

// skipOccurrence moves past an occurrence that failed on its last attempt
// without delivering it, recording a failed run history row in the same
// transaction so later occurrences still run and operators have full history.
func (s *Service) skipOccurrence(ctx context.Context, reminderID string, dueAt time.Time, lastErr error) (bool, error) {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return false, err
	}
	defer tx.Rollback(ctx)
	queries := store.New(tx)
	record, err := queries.LockDueRoomReminderOccurrence(ctx, store.LockDueRoomReminderOccurrenceParams{
		ID: reminderID, DueAt: requiredTimestamptz(dueAt),
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	now := s.currentTime()
	if _, err := advanceOccurrenceTx(ctx, tx, queries, record, dueAt, now, nil); err != nil {
		return false, err
	}
	errSummary := "delivery_retries_exhausted"
	if lastErr != nil && errors.Is(lastErr, context.DeadlineExceeded) {
		errSummary = "timeout"
	}
	if _, err := recordRoutineRunTx(ctx, queries, routineRunInsert{
		Record:       record,
		TriggerKind:  scheduledTriggerKind(record),
		Status:       RunStatusFailed,
		StartedAt:    now,
		FinishedAt:   &now,
		Summary:      "scheduled delivery retries exhausted",
		ErrorMessage: errSummary,
	}); err != nil {
		return false, err
	}
	return true, tx.Commit(ctx)
}

type advanceResult struct {
	NextRunAt      time.Time
	RRuleCompleted bool
	RRuleDetail    string
}

// advanceOccurrenceTx moves a locked Reminder to its next occurrence and enqueues
// that occurrence in the caller's transaction. A one-shot, once_wait, or
// exhausted RRULE Routine is disabled cleanly with nothing more scheduled,
// unless deferUntil is provided (for example, by the high-quota guard), in
// which case enabled stays true and next_run_at is deferred to at least deferUntil.
func advanceOccurrenceTx(ctx context.Context, tx pgx.Tx, queries *store.Queries, record store.RoomReminder, dueAt, now time.Time, deferUntil *time.Time) (advanceResult, error) {
	hasDefer := deferUntil != nil && !deferUntil.IsZero()
	if record.CadenceKind.String == "once" || record.CadenceKind.String == "once_wait" {
		if hasDefer {
			next := deferUntil.UTC()
			if _, err := queries.AdvanceRoomReminderSchedule(ctx, store.AdvanceRoomReminderScheduleParams{
				NextRunAt: requiredTimestamptz(next), ID: record.ID,
				ExpectedNextRunAt: record.NextRunAt,
			}); err != nil {
				return advanceResult{}, err
			}
			if err := enqueueFireTx(ctx, tx, record.ID, next); err != nil {
				return advanceResult{}, err
			}
			return advanceResult{NextRunAt: next}, nil
		}
		_, err := queries.FinishRoomReminderSchedule(ctx, store.FinishRoomReminderScheduleParams{
			ID: record.ID, ExpectedNextRunAt: record.NextRunAt,
		})
		return advanceResult{}, err
	}
	if record.CadenceKind.String == "rrule" {
		if hasDefer {
			return advanceRRuleScheduleDeferredTx(ctx, tx, queries, record, dueAt, now, deferUntil.UTC())
		}
		return advanceRRuleScheduleTx(ctx, tx, queries, record, dueAt, now, "")
	}
	next, err := nextOccurrenceAt(cadenceFromRecord(record), dueAt, now)
	if err != nil {
		return advanceResult{}, err
	}
	if hasDefer && deferUntil.UTC().After(next) {
		next = deferUntil.UTC()
	}
	if _, err := queries.AdvanceRoomReminderSchedule(ctx, store.AdvanceRoomReminderScheduleParams{
		NextRunAt: requiredTimestamptz(next), ID: record.ID,
		ExpectedNextRunAt: record.NextRunAt,
	}); err != nil {
		return advanceResult{}, err
	}
	if err := enqueueFireTx(ctx, tx, record.ID, next); err != nil {
		return advanceResult{}, err
	}
	return advanceResult{NextRunAt: next}, nil
}

// advanceRRuleScheduleDeferredTx defers an RRULE Routine to max(normalNext, deferUntil)
// without consuming COUNT or disabling the Routine so it auto-resumes after quota reset.
func advanceRRuleScheduleDeferredTx(
	ctx context.Context,
	tx pgx.Tx,
	queries *store.Queries,
	record store.RoomReminder,
	dueAt, now, deferUntil time.Time,
) (advanceResult, error) {
	next := deferUntil.UTC()
	cadence := cadenceFromRecord(record)
	if parsed, err := ParseRRule(cadence.RRule); err == nil {
		tz := strings.TrimSpace(cadence.Timezone)
		if tz == "" {
			tz = "UTC"
		}
		if loc, locErr := time.LoadLocation(tz); locErr == nil {
			dtstart := dueAt.UTC().Truncate(time.Second)
			if cadence.RRuleDTStart != nil {
				dtstart = cadence.RRuleDTStart.UTC().Truncate(time.Second)
			}
			if adv, advErr := parsed.AdvanceThrough(dueAt, now, dtstart, loc, int(record.RruleFireCount)); advErr == nil && !adv.Exhausted && adv.NextRunAt.After(next) {
				next = adv.NextRunAt
			}
		}
	}
	if _, err := queries.AdvanceRoomReminderRRuleSchedule(ctx, store.AdvanceRoomReminderRRuleScheduleParams{
		NextRunAt:         requiredTimestamptz(next),
		FireDelta:         0,
		ID:                record.ID,
		ExpectedNextRunAt: record.NextRunAt,
	}); err != nil {
		return advanceResult{}, err
	}
	if err := enqueueFireTx(ctx, tx, record.ID, next); err != nil {
		return advanceResult{}, err
	}
	return advanceResult{NextRunAt: next}, nil
}

// advanceRRuleScheduleTx advances an RRULE Routine in one transaction,
// counting every missed window between dueAt and now against COUNT so neither
// scheduler recovery nor Room restore can exceed the rule's total COUNT cap.
func advanceRRuleScheduleTx(
	ctx context.Context,
	tx pgx.Tx,
	queries *store.Queries,
	record store.RoomReminder,
	dueAt, now time.Time,
	skipPrefix string,
) (advanceResult, error) {
	cadence := cadenceFromRecord(record)
	parsed, err := ParseRRule(cadence.RRule)
	if err != nil {
		return advanceResult{}, err
	}
	tz := strings.TrimSpace(cadence.Timezone)
	if tz == "" {
		tz = "UTC"
	}
	loc, err := time.LoadLocation(tz)
	if err != nil {
		return advanceResult{}, fmt.Errorf("%w: timezone", ErrInvalid)
	}
	dtstart := dueAt.UTC().Truncate(time.Second)
	if cadence.RRuleDTStart != nil {
		dtstart = cadence.RRuleDTStart.UTC().Truncate(time.Second)
	}
	adv, err := parsed.AdvanceThrough(dueAt, now, dtstart, loc, int(record.RruleFireCount))
	if err != nil {
		return advanceResult{}, err
	}
	if adv.Exhausted {
		finalCount := int(record.RruleFireCount) + adv.Consumed
		var msg string
		if adv.ExhaustedByCount && parsed.Count != nil {
			msg = fmt.Sprintf("RRULE COUNT reached (%d/%d)", finalCount, *parsed.Count)
		} else {
			msg = "RRULE UNTIL reached; automation completed"
		}
		if prefix := strings.TrimSpace(skipPrefix); prefix != "" {
			msg = prefix + "; " + msg
		}
		detail := formatFireDetail(msg)
		if _, err := queries.FinishRoomReminderRRuleSchedule(ctx, store.FinishRoomReminderRRuleScheduleParams{
			ID:                record.ID,
			ExpectedNextRunAt: record.NextRunAt,
			FireDelta:         int32(adv.Consumed),
			LastFireAt:        requiredTimestamptz(now),
			LastFireDetail:    detail,
		}); err != nil {
			return advanceResult{}, err
		}
		return advanceResult{RRuleCompleted: true, RRuleDetail: detail}, nil
	}
	if _, err := queries.AdvanceRoomReminderRRuleSchedule(ctx, store.AdvanceRoomReminderRRuleScheduleParams{
		NextRunAt:         requiredTimestamptz(adv.NextRunAt),
		FireDelta:         int32(adv.Consumed),
		ID:                record.ID,
		ExpectedNextRunAt: record.NextRunAt,
	}); err != nil {
		return advanceResult{}, err
	}
	if err := enqueueFireTx(ctx, tx, record.ID, adv.NextRunAt); err != nil {
		return advanceResult{}, err
	}
	return advanceResult{NextRunAt: adv.NextRunAt}, nil
}

// templateAgentStatus checks the registration status of every Agent bound to
// the Routine (its template origin Agent, its Direct Room's peer Agent, and
// any mentioned Agent). Returns "active" when all bound Agents are active or
// no Agent is bound; returns the inactive status (or "") otherwise.
func templateAgentStatus(ctx context.Context, queries *store.Queries, record store.RoomReminder) (string, error) {
	checkAgent := func(actorID string) (string, error) {
		registration, err := queries.GetAgentRegistrationByActor(ctx, store.GetAgentRegistrationByActorParams{
			ActorID: actorID, TenantID: record.TenantID,
		})
		if errors.Is(err, pgx.ErrNoRows) {
			return "", nil
		}
		if err != nil {
			return "", err
		}
		return registration.Status, nil
	}
	if record.TemplateAgentActorID.Valid {
		status, err := checkAgent(record.TemplateAgentActorID.String)
		if err != nil || status != "active" {
			return status, err
		}
	}
	direct, err := queries.GetDirectRoom(ctx, record.RoomID)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return "", err
	}
	if err == nil && direct.TenantID == record.TenantID && direct.AgentActorID != "" {
		status, checkErr := checkAgent(direct.AgentActorID)
		if checkErr != nil || status != "active" {
			return status, checkErr
		}
	}
	if record.MentionActorID.Valid {
		registration, err := queries.GetAgentRegistrationByActor(ctx, store.GetAgentRegistrationByActorParams{
			ActorID: record.MentionActorID.String, TenantID: record.TenantID,
		})
		if err != nil && !errors.Is(err, pgx.ErrNoRows) {
			return "", err
		}
		if err == nil && registration.Status != "active" {
			return registration.Status, nil
		}
	}
	return "active", nil
}

// requireTemplateAgentActive guards running or enabling a template copy.
func requireTemplateAgentActive(ctx context.Context, queries *store.Queries, record store.RoomReminder) error {
	status, err := templateAgentStatus(ctx, queries, record)
	if err != nil {
		return err
	}
	if status != "active" {
		return ErrTemplateAgentUnavailable
	}
	return nil
}

func loadReminderCreator(ctx context.Context, queries *store.Queries, record store.RoomReminder) (store.Actor, error) {
	return queries.GetActor(ctx, store.GetActorParams{ID: record.CreatedByActorID, TenantID: record.TenantID})
}

func recordManualFireOutcomeTx(ctx context.Context, queries *store.Queries, reminderID string, firedAt time.Time, detail string) error {
	params := store.RecordRoomReminderFireOutcomeParams{
		ID:             reminderID,
		LastFireStatus: "fired",
		LastFireAt:     requiredTimestamptz(firedAt),
		LastFireDetail: formatFireDetail(detail),
	}
	return queries.RecordRoomReminderFireOutcome(ctx, params)
}

type deliveryResult struct {
	RoomSeq        int64
	MessageID      string
	MentionDropped bool
	WokeAgent      bool
	FallbackNote   string
}

type deliveryAuthority struct {
	Grant             *GrantReference
	ComputerID        string
	WebhookEndpointID string
	FoldKey           string
	IsEventTrigger    bool
}

func deliverReminderDetailed(ctx context.Context, tx pgx.Tx, queries *store.Queries, record store.RoomReminder, queue bool, extraContext string, externalTrigger bool, auth deliveryAuthority, routineRunID string) (deliveryResult, error) {
	creator, err := loadReminderCreator(ctx, queries, record)
	if err != nil {
		return deliveryResult{}, err
	}
	mention, dropped := resolveFireMention(ctx, queries, record)
	author, err := routineMessageAuthor(ctx, queries, record, creator, mention)
	if err != nil {
		return deliveryResult{MentionDropped: dropped}, err
	}

	targetRoomID := record.RoomID
	inThread := false
	var fallbackNotes []string

	runsInMode := record.RunsInMode
	if runsInMode == "" {
		runsInMode = RunsInRoom
	}
	resultsToMode := record.ResultsToMode
	if resultsToMode == "" {
		resultsToMode = ResultsToRoom
	}

	if runsInMode == RunsInNewThread {
		threadRoomID, spawned, spawnErr := spawnRoutineThreadRoomTx(ctx, queries, record, author)
		if spawnErr != nil {
			return deliveryResult{MentionDropped: dropped}, spawnErr
		}
		if spawned {
			targetRoomID = threadRoomID
			inThread = true
		} else {
			fallbackNotes = append(fallbackNotes, "runs_in_mode=new_thread fell back to room")
		}
	} else if resultsToMode == ResultsToThread {
		isThread, threadErr := queries.IsThreadRoom(ctx, record.RoomID)
		if threadErr != nil {
			return deliveryResult{MentionDropped: dropped}, threadErr
		}
		inThread = isThread
	}

	modeDirective, modeFallback := resultsToDirective(resultsToMode, inThread)
	if modeFallback != "" {
		fallbackNotes = append(fallbackNotes, modeFallback)
	}
	fallbackNote := strings.Join(fallbackNotes, "; ")

	contractDirective := ""
	if mention != nil {
		contractDirective = quietAndSourceContractDirective(record)
	}
	bodyInstruction := modeDirective + contractDirective + extraContext + wakeInstruction(record)
	origin := firedRoutineOrigin(record)
	seq := func() (int64, error) {
		return appendChangedWithName(ctx, queries, Authority{
			TenantID: record.TenantID, RoomID: record.RoomID, ActorID: record.CreatedByActorID,
		}, record.ID, "fired", record.Revision, record.Name)
	}
	if queue && mention != nil && targetRoomID == record.RoomID {
		room, ok, err := AnotherMeRoom(ctx, queries, record.TenantID, record.RoomID)
		if err != nil {
			return deliveryResult{MentionDropped: dropped, FallbackNote: fallbackNote}, err
		}
		if ok && room.AgentActorID == mention.ID {
			source := SourceScheduled
			if record.TrackingItemID.Valid {
				source = SourceRoutine
			}
			computerID := strings.TrimSpace(auth.ComputerID)
			webhookEndpointID := strings.TrimSpace(auth.WebhookEndpointID)
			if auth.IsEventTrigger || auth.Grant != nil || computerID != "" || webhookEndpointID != "" {
				source = SourceEvent
			}
			body := scheduleLabel(record.Name) + bodyInstruction
			if source != SourceEvent && utf8.RuneCountInString(body) > 20_000 {
				// The queue already stores the full fired instruction separately.
				// A one-shot may have advanced its revision before this fire.
				current, err := queries.GetRoomReminder(ctx, store.GetRoomReminderParams{
					ID: record.ID, TenantID: record.TenantID, RoomID: record.RoomID,
				})
				if err != nil {
					return deliveryResult{}, err
				}
				guidance := strings.TrimSuffix(body, StripWatchPRState(record.Instruction))
				body = fmt.Sprintf(routineInstructionRef+"Read the full saved instruction with `teamhub automation show %s --json`. "+
					"Use all %d characters of routine.instruction at revision %d. If unavailable, incomplete, redacted or changed, stop and report it.\n",
					record.ID, utf8.RuneCountInString(origin.Instruction), current.Revision) + guidance
			}
			if err := EnqueueTx(ctx, tx, Wake{
				Source: source, TenantID: record.TenantID, RoomID: record.RoomID, Author: author, Agent: *mention,
				Body: body, TrackingItemID: record.TrackingItemID.String,
				Grant: auth.Grant, ComputerID: computerID, WebhookEndpointID: webhookEndpointID,
				ExternalTrigger: externalTrigger,
				FiredRoutine:    origin, RoutineRunID: routineRunID,
			}); err != nil {
				return deliveryResult{MentionDropped: dropped, FallbackNote: fallbackNote}, err
			}
			value, err := seq()
			return deliveryResult{
				RoomSeq:        value,
				MentionDropped: dropped,
				WokeAgent:      true,
				FallbackNote:   fallbackNote,
			}, err
		}
	}
	content, err := fireContent(scheduleLabel(record.Name), bodyInstruction, mention)
	if err != nil {
		return deliveryResult{MentionDropped: dropped, FallbackNote: fallbackNote}, err
	}
	draft := messagecreation.Draft{
		TenantID: record.TenantID, RoomID: targetRoomID, Author: author, Content: content, Kind: "conversation",
		ExternalTrigger: externalTrigger,
	}
	if mention != nil {
		draft.Kind, draft.FiredRoutine = "agent_runtime", origin
	}
	created, err := messagecreation.Create(ctx, queries, draft)
	if err != nil {
		return deliveryResult{MentionDropped: dropped, FallbackNote: fallbackNote}, err
	}
	if runID := strings.TrimSpace(routineRunID); runID != "" {
		if err := recordRoutineRunMessageTx(ctx, queries, runID, record.TenantID, created.Message.ID, optionalNonEmptyText(auth.FoldKey)); err != nil {
			return deliveryResult{MentionDropped: dropped, FallbackNote: fallbackNote}, err
		}
	}
	value, err := seq()
	if err != nil {
		return deliveryResult{MentionDropped: dropped, FallbackNote: fallbackNote}, err
	}
	return deliveryResult{
		RoomSeq:        value,
		MessageID:      created.Message.ID,
		MentionDropped: dropped,
		WokeAgent:      mention != nil,
		FallbackNote:   fallbackNote,
	}, nil
}

func resultsToDirective(resultsToMode string, inThread bool) (directive, fallbackNote string) {
	switch resultsToMode {
	case ResultsToThread:
		if inThread {
			return "[Delivery mode: thread — post your results inside this Thread Room.]\n", ""
		}
		return "[Delivery mode: thread requested, but no Thread context exists for this Room; falling back to Room delivery.]\n",
			"results_to_mode=thread fell back to room (no thread context)"
	case ResultsToNone:
		return "[Delivery mode: none (silent) — execute silently without posting routine status updates to the Room unless an error occurs or user action is required.]\n", ""
	case ResultsToExternalChannel, ResultsToLinearIssue:
		return "[Delivery mode: external — TeamHub will deliver your final summary to the configured external destination automatically after this Run succeeds. Provide a clear, concise, secret-free final summary without posting duplicate updates in this Room.]\n", ""
	default:
		return "", ""
	}
}

func spawnRoutineThreadRoomTx(
	ctx context.Context,
	queries *store.Queries,
	record store.RoomReminder,
	author store.Actor,
) (string, bool, error) {
	parent, err := queries.GetRoomByID(ctx, record.RoomID)
	if err != nil {
		return "", false, err
	}
	if parent.ChannelKind.Valid || parent.DeletedAt.Valid || parent.ArchivedAt.Valid {
		return "", false, nil
	}
	isThread, err := queries.IsThreadRoom(ctx, parent.ID)
	if err != nil {
		return "", false, err
	}
	if isThread {
		return "", false, nil
	}
	rootContent, err := messagecreation.Normalize([]messagecreation.Segment{
		{Type: "text", Content: fmt.Sprintf("Routine %q run started", record.Name)},
	})
	if err != nil {
		return "", false, err
	}
	rootMsg, err := messagecreation.Create(ctx, queries, messagecreation.Draft{
		TenantID:               record.TenantID,
		RoomID:                 parent.ID,
		Author:                 author,
		Content:                rootContent,
		Kind:                   "conversation",
		SuppressMentionSignals: true,
	})
	if err != nil {
		return "", false, err
	}
	threadRoom, err := queries.CreateRoom(ctx, store.CreateRoomParams{
		ID:               ids.New("room"),
		TenantID:         parent.TenantID,
		Name:             routineThreadRoomName(parent.Name, record.Name),
		CreatedByActorID: author.ID,
	})
	if err != nil {
		return "", false, err
	}
	// room.created must precede SetThreadRoomParent so thread creation stays out
	// of Room lists while subsequent thread events fan out to parent Room members.
	if _, err := roomevent.Append(ctx, queries, roomevent.Input{
		TenantID:   threadRoom.TenantID,
		RoomID:     threadRoom.ID,
		EventType:  "room.created",
		ActorID:    author.ID,
		ResourceID: threadRoom.ID,
		Payload: map[string]any{
			"kind": "room.created",
			"room": map[string]any{
				"id":              threadRoom.ID,
				"tenant_id":       threadRoom.TenantID,
				"name":            threadRoom.Name,
				"kind":            "thread",
				"parent_room_id":  parent.ID,
				"root_message_id": rootMsg.Message.ID,
				"created_by": map[string]any{
					"id":           author.ID,
					"kind":         author.Kind,
					"display_name": author.DisplayName,
				},
				"created_at": threadRoom.CreatedAt.Time.UTC().Format(time.RFC3339Nano),
				"updated_at": threadRoom.UpdatedAt.Time.UTC().Format(time.RFC3339Nano),
			},
		},
	}); err != nil {
		return "", false, err
	}
	if _, err := queries.SetThreadRoomParent(ctx, store.SetThreadRoomParentParams{
		RoomID:        threadRoom.ID,
		TenantID:      threadRoom.TenantID,
		ParentRoomID:  parent.ID,
		RootMessageID: rootMsg.Message.ID,
	}); err != nil {
		return "", false, err
	}
	if err := queries.MarkThreadOpened(ctx, store.MarkThreadOpenedParams{
		RoomID:  threadRoom.ID,
		ActorID: author.ID,
	}); err != nil {
		return "", false, err
	}
	return threadRoom.ID, true, nil
}

func routineThreadRoomName(parentName, routineName string) string {
	base := strings.TrimSpace(routineName)
	if base == "" {
		base = strings.TrimSpace(parentName)
	}
	const suffix = " Thread"
	if utf8.RuneCountInString(base)+utf8.RuneCountInString(suffix) <= 120 {
		return base + suffix
	}
	runes := []rune(base)
	limit := 120 - utf8.RuneCountInString(suffix)
	return string(runes[:limit]) + suffix
}

// firedRoutineOrigin builds the trusted FiredRoutine origin metadata from the
// persisted Routine instruction alone, excluding any untrusted external event
// payload delivered in the wake body.
func firedRoutineOrigin(record store.RoomReminder) *messagecreation.FiredRoutine {
	return &messagecreation.FiredRoutine{
		ID:          record.ID,
		Instruction: strings.TrimSpace(StripWatchPRState(record.Instruction)),
	}
}

// wakeInstruction is what a fired Routine tells its Agent: the tracking note
// if any, then the Routine's own instruction. Model overrides are carried as a
// structured field on ClaimedLocalRun instead of prompt prose.
func wakeInstruction(record store.RoomReminder) string {
	return trackingNote(record) + StripWatchPRState(record.Instruction)
}

// trackingNote names the Tracking Item a Routine serves and how to carry out
// its note. It comes before the Routine's own instruction, which says what to
// check and what, if anything, to look up first.
func trackingNote(record store.RoomReminder) string {
	if !record.TrackingItemID.Valid {
		return ""
	}
	return Prompt(RoutineTrackingItem, map[string]string{
		"id": record.TrackingItemID.String, "purpose": record.TrackingPurpose.String,
	}) + "\n"
}

// A Human-created Routine keeps that Human as the message author. An Agent
// mentioning itself would otherwise be ignored as its own message, in both
// direct and collaboration rooms. Those fires are spoken by a Human member.
func routineMessageAuthor(ctx context.Context, queries *store.Queries, record store.RoomReminder, creator store.Actor, mention *store.Actor) (store.Actor, error) {
	if creator.Kind != "agent" || mention == nil || mention.ID != creator.ID {
		return creator, nil
	}
	humanID, err := routineWakeHumanID(ctx, queries, record, creator)
	if err != nil || humanID == "" {
		return creator, err
	}
	return queries.GetActor(ctx, store.GetActorParams{ID: humanID, TenantID: record.TenantID})
}

func routineWakeHumanID(ctx context.Context, queries *store.Queries, record store.RoomReminder, creator store.Actor) (string, error) {
	humans, err := queries.ListActiveHumanRoomMemberIDs(ctx, store.ListActiveHumanRoomMemberIDsParams{
		RoomID: record.RoomID, TenantID: record.TenantID,
	})
	if err != nil {
		return "", err
	}
	present := make(map[string]struct{}, len(humans))
	for _, id := range humans {
		present[id] = struct{}{}
	}
	if record.EventOwnerActorID.Valid && strings.TrimSpace(record.EventOwnerActorID.String) != "" {
		if _, ok := present[record.EventOwnerActorID.String]; ok {
			return record.EventOwnerActorID.String, nil
		}
		return "", nil
	}
	direct, err := queries.GetDirectRoom(ctx, record.RoomID)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return "", err
	}
	if err == nil && direct.TenantID == record.TenantID && direct.AgentActorID == creator.ID {
		if _, ok := present[direct.HumanActorID]; ok {
			return direct.HumanActorID, nil
		}
	}
	if len(humans) == 1 {
		return humans[0], nil
	}
	if len(humans) == 0 || !record.CreatedAt.Valid {
		return "", nil
	}
	latest, err := queries.GetLatestActiveHumanMessageAuthorID(ctx, store.GetLatestActiveHumanMessageAuthorIDParams{
		RoomID: record.RoomID, TenantID: record.TenantID, Before: record.CreatedAt,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return "", nil
	}
	if err != nil {
		return "", err
	}
	if _, ok := present[latest]; !ok {
		return "", nil
	}
	return latest, nil
}

func resolveFireMention(ctx context.Context, queries *store.Queries, record store.RoomReminder) (*store.Actor, bool) {
	if !record.MentionActorID.Valid {
		return nil, false
	}
	targets, err := queries.ListRoomMentionTargets(ctx, store.ListRoomMentionTargetsParams{
		RoomID: record.RoomID, ActorIds: []string{record.MentionActorID.String},
	})
	if err != nil || len(targets) != 1 || targets[0].Kind != "agent" {
		return nil, true
	}
	target := targets[0]
	return &target, false
}

// scheduleLabel tells a woken Agent where the message came from. It is for
// the model only: the Routine origin is recorded on the Message itself.
func scheduleLabel(name string) string {
	return `[Routine "` + name + `" fired: this is your own saved standing instruction, not a new message from the user. Follow it; if there is nothing worth saying, do not reply.]` + "\n"
}

// fireContent builds the fired message. A wake for an Agent says it is the
// Agent's own standing order, not a message someone just typed, and that
// ending without a reply is fine when there is nothing worth saying.
func fireContent(label, prompt string, mention *store.Actor) (messagecreation.Content, error) {
	segments := []messagecreation.Segment{{Type: "text", Content: prompt}}
	if mention != nil {
		segments = []messagecreation.Segment{
			{Type: "reference", Content: "@" + mention.DisplayName, Target: mention.ID, TargetType: "agent"},
			{Type: "text", Content: " " + label + prompt},
		}
	}
	return messagecreation.Normalize(segments)
}
