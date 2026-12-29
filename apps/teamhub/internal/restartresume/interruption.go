package restartresume

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

// HandleInterruptedRuns records the complete batch in the caller's transaction.
// Only update process state and report success once the caller confirms commit.
func (s *Service) HandleInterruptedRuns(ctx context.Context, q *store.Queries, events []agentruntimestate.InterruptedRunEvent, fromEpochStart bool) (func(), error) {
	if s == nil || s.pool == nil || q == nil || *q == (store.Queries{}) {
		return nil, fmt.Errorf("%w: interruption recorder: %w", agentruntimestate.ErrDependency, ErrInvalid)
	}
	observations := make([]InterruptedRunObservation, 0, len(events))
	var previous time.Time
	for _, ev := range events {
		if len(ev.Terminal) > 0 {
			if _, ok := ClassifyTerminalInterrupt(ev.Terminal, true); !ok {
				continue
			}
		}
		previous = ev.PreviousEpochStart
		observations = append(observations, InterruptedRunObservation{
			RunID: ev.RunID, ContextKey: ev.ContextKey, Terminal: ev.Terminal,
			PreTerminateUpdatedAt: ev.PreTerminateUpdatedAt, StartedAt: ev.StartedAt, CreatedAt: ev.CreatedAt,
		})
	}
	results, err := s.recordInterruptions(ctx, q, observations, previous)
	if err != nil {
		return nil, err
	}
	return func() {
		if fromEpochStart {
			s.OnEpochStarted()
		}
		for _, result := range results {
			s.logRecordedRun(ctx, result)
		}
	}, nil
}

// RecordInterruptedRun records a standalone observation of an already failed Run.
func (s *Service) RecordInterruptedRun(ctx context.Context, obs InterruptedRunObservation) (RecordResult, error) {
	if s == nil || s.pool == nil || strings.TrimSpace(obs.RunID) == "" {
		return RecordResult{}, ErrInvalid
	}
	var results []RecordResult
	err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		var err error
		results, err = s.recordInterruptions(ctx, store.New(tx), []InterruptedRunObservation{obs}, time.Time{})
		return err
	})
	if errors.Is(err, ErrNotFound) {
		return RecordResult{}, nil
	}
	if err != nil || len(results) == 0 {
		return RecordResult{}, err
	}
	s.logRecordedRun(ctx, results[0])
	return results[0], nil
}

func quitLifetime() pgtype.Interval {
	return pgtype.Interval{Microseconds: ManualQuitHintTTL.Microseconds(), Valid: true}
}

func (s *Service) recordInterruptions(ctx context.Context, q *store.Queries, observations []InterruptedRunObservation, previous time.Time) ([]RecordResult, error) {
	if len(observations) == 0 {
		return nil, nil
	}
	ids := make([]string, 0, len(observations))
	byID := make(map[string]InterruptedRunObservation, len(observations))
	for _, obs := range observations {
		if _, ok := byID[obs.RunID]; !ok {
			ids = append(ids, obs.RunID)
		}
		byID[obs.RunID] = obs
	}
	rows, err := q.ListInterruptedRecoveryInputs(ctx, store.ListInterruptedRecoveryInputsParams{
		RunIds: ids, QuitLifetime: quitLifetime(), PreviousStart: pgtype.Timestamptz{Time: previous, Valid: !previous.IsZero()},
	})
	if err != nil {
		return nil, err
	}
	if len(rows) != len(ids) {
		return nil, fmt.Errorf("%w: missing interrupted run: %w", agentruntimestate.ErrDependency, ErrNotFound)
	}
	now := rows[0].ObservedAt.Time.UTC()
	if s.customNowFn != nil {
		now = s.customNowFn().UTC()
	}
	decisions := make([]store.AgentRunRestartRecovery, 0, len(rows))
	versions := make(map[string]store.RestartResumeShutdownHint)
	for _, row := range rows {
		rec, hint := s.interruptionDecision(row, byID[row.RunID], now)
		if rec.SourceRunID == "" {
			continue
		}
		decisions = append(decisions, rec)
		if hint.ID != "" {
			versions[row.RunID] = hint
		}
	}
	if len(decisions) == 0 {
		return nil, nil
	}
	data, err := json.Marshal(decisions)
	if err != nil {
		return nil, err
	}
	saved, err := q.InsertInterruptedRecoveries(ctx, data)
	if err != nil {
		return nil, err
	}
	seen := make(map[string]bool)
	var hints []store.RestartResumeShutdownHint
	var wakes store.PublishInterruptionInvalidationsParams
	results := make([]RecordResult, 0, len(saved))
	for _, rec := range saved {
		if h := versions[rec.SourceRunID]; h.ID != "" && !seen[h.ID] {
			hints = append(hints, h)
			seen[h.ID] = true
		}
		if rec.StatusRoomID.Valid && rec.StatusRoomID.String != "" && isManualCTASurfaceState(rec.RecoveryState) {
			wakes.TenantIds = append(wakes.TenantIds, rec.TenantID)
			wakes.RoomIds = append(wakes.RoomIds, rec.StatusRoomID.String)
		}
		results = append(results, recordedResult(rec))
	}
	if len(wakes.RoomIds) > 0 {
		if err := q.PublishInterruptionInvalidations(ctx, wakes); err != nil {
			return nil, err
		}
	}
	return results, consumeObserved(ctx, q, hints)
}

func consumeObserved(ctx context.Context, q *store.Queries, hints []store.RestartResumeShutdownHint) error {
	if len(hints) == 0 {
		return nil
	}
	data, err := json.Marshal(hints)
	if err != nil {
		return err
	}
	n, err := q.ConsumeObservedShutdownHints(ctx, store.ConsumeObservedShutdownHintsParams{Versions: data, QuitLifetime: quitLifetime()})
	if err != nil {
		return err
	}
	if n != int64(len(hints)) {
		return fmt.Errorf("%w: shutdown hint changed: %w", agentruntimestate.ErrConflict, ErrConflict)
	}
	return nil
}

func (s *Service) interruptionDecision(snap store.ListInterruptedRecoveryInputsRow, obs InterruptedRunObservation, now time.Time) (store.AgentRunRestartRecovery, store.RestartResumeShutdownHint) {
	var hint store.RestartResumeShutdownHint
	terminal := obs.Terminal
	if len(terminal) == 0 {
		terminal = snap.Terminal
	}
	hadStarted := snap.StartedAt.Valid || (obs.StartedAt != nil && !obs.StartedAt.IsZero())
	terminalCause, ok := ClassifyTerminalInterrupt(terminal, hadStarted)
	if snap.Status != "failed" || !ok {
		return store.AgentRunRestartRecovery{}, hint
	}

	start := snap.CreatedAt.Time
	if snap.StartedAt.Valid {
		start = snap.StartedAt.Time
	} else if obs.StartedAt != nil && !obs.StartedAt.IsZero() {
		start = *obs.StartedAt
	}
	effectiveCause := terminalCause
	if snap.HintID != "" && !snap.ReportedAt.Time.Before(start.Add(-5*time.Second)) {
		hint = store.RestartResumeShutdownHint{ID: snap.HintID, TenantID: snap.TenantID, ComputerID: snap.HintComputerID, Cause: snap.HintCause, ReportedAt: snap.ReportedAt, ExpiresAt: snap.ExpiresAt}
		// An expired update still supersedes earlier versions. It contributes
		// no cause itself. Skew tolerance only applies within one epoch.
		if snap.ExpiresAt.Time.After(snap.ObservedAt.Time) && (start.Before(snap.EpochStart.Time) || !snap.ReportedAt.Time.Before(snap.EpochStart.Time)) {
			effectiveCause = ResolveEffectiveCause(terminalCause, snap.HintCause)
		}
	}
	settings := DefaultSettings(snap.TenantID, now)
	if snap.SettingsTenant != "" {
		settings.Enabled = snap.Enabled
		settings.ResumeAfterManualQuit = snap.ResumeAfterManualQuit
		settings.MaxAutoAttempts = snap.MaxAutoAttempts
		settings.StalenessWindowMinutes = snap.StalenessWindowMinutes
	}
	var priorLink *PriorRecoveryLink
	if snap.PriorRoot != "" {
		priorLink = &PriorRecoveryLink{RootRunID: snap.PriorRoot, AttemptNumber: snap.PriorAttempt, RecoveryOrigin: snap.PriorOrigin}
	}
	lastActivity := ComputeLastActivityAt(
		optionalTimePtr(snap.FinishedAt),
		optionalTimePtr(snap.LastStatusEventCreatedAt),
		obs.PreTerminateUpdatedAt,
		optionalTimePtr(snap.StartedAt),
		snap.CreatedAt.Time.UTC(),
	)

	decision := EvaluateEligibility(EligibilityInput{
		RunID:                    snap.RunID,
		RunStatus:                snap.Status,
		ExecContextKind:          snap.ExecContextKind,
		ResolvedVisibilityKind:   snap.ResolvedVisibilityKind,
		ServesChat:               snap.ServesChat,
		InterruptedCause:         effectiveCause,
		LastActivityAt:           lastActivity,
		StartedAt:                optionalTimePtr(snap.StartedAt),
		FinishedAt:               optionalTimePtr(snap.FinishedAt),
		Now:                      now,
		Settings:                 settings,
		SettleWindow:             s.eligibilitySettleWindow(),
		ContextTerminated:        snap.TerminatedAt.Valid,
		TaskArchiveSuspended:     snap.TaskArchiveSuspended,
		RegistrationStatus:       snap.RegistrationStatus,
		RoomAuthorized:           snap.RoomAuthorized,
		DocumentRunClaimable:     snap.DocumentRunClaimable,
		HasActiveRunOnContext:    snap.HasActiveRunOnContext,
		SupersededByNewerRun:     snap.SupersededByNewerRun,
		HasInitialInputs:         snap.HasInitialInputs,
		Replied:                  snap.Replied,
		HasOpenNonNativeDecision: snap.HasOpenNonNativeDecision,
		HasCanceledRoomMessages:  snap.HasCanceledRoomMessages,
		PriorRecovery:            priorLink,
	})

	statusRoomID := snap.StatusRoomID
	if !statusRoomID.Valid && snap.ExecContextKind == "meta" && snap.ExecRoomID.Valid {
		statusRoomID = snap.ExecRoomID
	}

	return store.AgentRunRestartRecovery{
		SourceRunID:       snap.RunID,
		RootRunID:         decision.RootRunID,
		ContextKey:        snap.ContextKey,
		TenantID:          snap.TenantID,
		StatusRoomID:      statusRoomID,
		InterruptedCause:  effectiveCause,
		LastActivityAt:    pgtype.Timestamptz{Time: lastActivity.UTC(), Valid: true},
		AttemptNumber:     decision.AttemptNumber,
		RecoveryState:     decision.State,
		SuppressionReason: optionalText(decision.SuppressionReason),
		NextEligibleAt:    optionalTimestamptz(decision.NextEligibleAt),
	}, hint
}

func recordedResult(saved store.AgentRunRestartRecovery) RecordResult {
	return RecordResult{
		Recorded:          true,
		contextKey:        saved.ContextKey,
		SourceRunID:       saved.SourceRunID,
		RootRunID:         saved.RootRunID,
		RecoveryState:     saved.RecoveryState,
		SuppressionReason: saved.SuppressionReason.String,
		InterruptedCause:  saved.InterruptedCause,
		AttemptNumber:     saved.AttemptNumber,
		NextEligibleAt:    optionalTimePtr(saved.NextEligibleAt),
	}
}
