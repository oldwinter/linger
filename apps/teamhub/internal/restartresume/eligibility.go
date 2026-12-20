package restartresume

import (
	"encoding/json"
	"strings"
	"time"
)

// ClassifyTerminalInterrupt parses structured JSON fields on an agent_local_runs
// terminal payload (never matching natural-language prose) to determine whether
// the failure represents a recoverable interruption cause.
func ClassifyTerminalInterrupt(raw json.RawMessage, hadStarted bool) (string, bool) {
	if len(raw) == 0 {
		return "", false
	}
	var terminal struct {
		Type    string `json:"type"`
		Error   string `json:"error"`
		Failure *struct {
			Code string `json:"code"`
		} `json:"failure"`
	}
	if json.Unmarshal(raw, &terminal) != nil {
		return "", false
	}
	if terminal.Type != "failed" {
		return "", false
	}
	errCode := strings.ToLower(strings.TrimSpace(terminal.Error))
	failCode := ""
	if terminal.Failure != nil {
		failCode = strings.ToLower(strings.TrimSpace(terminal.Failure.Code))
	}
	if errCode == "rate_limited" || failCode == "rate_limited" {
		return "", false
	}
	if cause, ok := matchInterruptCode(errCode, hadStarted); ok {
		return cause, true
	}
	if cause, ok := matchInterruptCode(failCode, hadStarted); ok {
		return cause, true
	}
	return "", false
}

func matchInterruptCode(code string, hadStarted bool) (string, bool) {
	switch code {
	case "process_interrupted", "interrupted":
		return CauseProcessInterrupted, true
	case "update_install":
		return CauseUpdateInstall, true
	case "clean_restart_update":
		return CauseCleanRestartUpdate, true
	case "force_switch_update":
		return CauseForceSwitchUpdate, true
	case "host_restart":
		return CauseHostRestart, true
	case "computer_unavailable":
		if !hadStarted {
			return "", false
		}
		return CauseComputerUnavailable, true
	case "computer_disconnected":
		if !hadStarted {
			return "", false
		}
		return CauseComputerDisconnected, true
	default:
		return "", false
	}
}

// ResolveEffectiveCause combines the Run's terminal interrupt code with an
// optional structured Desktop shutdown hint reported before teardown.
func ResolveEffectiveCause(terminalCause, shutdownHintCause string) string {
	switch shutdownHintCause {
	case ShutdownHintManualQuit:
		return CauseManualQuit
	case ShutdownHintForceSwitchUpdate:
		return CauseForceSwitchUpdate
	case ShutdownHintCleanRestartUpdate:
		return CauseCleanRestartUpdate
	default:
		return terminalCause
	}
}

// ComputeLastActivityAt computes the true last real activity timestamp for an
// interrupted Run:
//
//	LEAST(finished_at, GREATEST(last_status_event_created_at, pre_terminate_updated_at, started_at, created_at))
//
// This guarantees an overnight crash discovered the next morning by StartEpoch
// never appears "0 seconds old" due to StartEpoch's clock_timestamp() write,
// while also preventing an early pre-start `queued` status event from hiding
// a later `started_at` or active update timestamp.
func ComputeLastActivityAt(
	finishedAt *time.Time,
	lastStatusEventAt *time.Time,
	preTerminateUpdatedAt *time.Time,
	startedAt *time.Time,
	createdAt time.Time,
) time.Time {
	var anchor time.Time
	consider := func(ts *time.Time) {
		if ts == nil || ts.IsZero() {
			return
		}
		u := ts.UTC()
		if anchor.IsZero() || u.After(anchor) {
			anchor = u
		}
	}
	consider(lastStatusEventAt)
	consider(preTerminateUpdatedAt)
	consider(startedAt)
	if !createdAt.IsZero() {
		c := createdAt.UTC()
		consider(&c)
	}
	if finishedAt != nil && !finishedAt.IsZero() {
		fin := finishedAt.UTC()
		if anchor.IsZero() || fin.Before(anchor) {
			return fin
		}
	}
	return anchor
}

// EligibilityInput captures all structured facts needed to evaluate whether an
// interrupted Run should be auto-resumed, surfaced for manual CTA, or excluded.
type EligibilityInput struct {
	RunID                  string
	RunStatus              string
	ExecContextKind        string
	ResolvedVisibilityKind string
	ServesChat             bool
	InterruptedCause       string
	LastActivityAt         time.Time
	StartedAt              *time.Time
	FinishedAt             *time.Time
	Now                    time.Time
	// StalenessNow overrides Now solely for the StalenessWindowMinutes check
	// (e.g. Computer reconnect time while a fresh recovery waits in the
	// concurrency queue). Hard 24h ManualCTARetention expiry and NextEligibleAt
	// always use real Now.
	StalenessNow             time.Time
	Settings                 Settings
	SettleWindow             time.Duration
	ContextTerminated        bool
	TaskArchiveSuspended     bool
	RegistrationStatus       string
	RoomAuthorized           bool
	DocumentRunClaimable     bool
	HasActiveRunOnContext    bool
	SupersededByNewerRun     bool
	HasInitialInputs         bool
	Replied                  bool
	HasOpenNonNativeDecision bool
	HasCanceledRoomMessages  bool

	// PriorRecovery is set when RunID was itself spawned by an earlier recovery.
	PriorRecovery *PriorRecoveryLink
}

// PriorRecoveryLink connects a resumed Run back to its recovery chain root.
type PriorRecoveryLink struct {
	RootRunID      string
	AttemptNumber  int32
	RecoveryOrigin string
}

// EligibilityDecision is the pure output of EvaluateEligibility.
type EligibilityDecision struct {
	State             string
	SuppressionReason string
	RootRunID         string
	AttemptNumber     int32
	NextEligibleAt    *time.Time
}

// EvaluateEligibility enforces every L1 ∩ L2 = ∅ exclusion, visibility filter,
// staleness split, manual-quit gate, and crash-loop/fast-crash circuit breaker.
func EvaluateEligibility(in EligibilityInput) EligibilityDecision {
	now := in.Now.UTC()
	if now.IsZero() {
		now = time.Now().UTC()
	}
	rootRunID := in.RunID
	var priorAttempts int32
	isAutoChain := false
	if in.PriorRecovery != nil && in.PriorRecovery.RecoveryOrigin == OriginAutoRestart {
		if in.PriorRecovery.RootRunID != "" {
			rootRunID = in.PriorRecovery.RootRunID
		}
		priorAttempts = in.PriorRecovery.AttemptNumber
		isAutoChain = true
	}

	exclude := func(reason string) EligibilityDecision {
		return EligibilityDecision{
			State:             StateExcluded,
			SuppressionReason: reason,
			RootRunID:         rootRunID,
			AttemptNumber:     priorAttempts,
		}
	}

	// Invariant 1: Terminal-only failed Runs (never running L1 runs or canceled).
	if in.RunStatus == "canceled" {
		return exclude(SuppressionUserCanceled)
	}
	if in.RunStatus != "failed" {
		return exclude(SuppressionActiveRunPresent)
	}
	if in.InterruptedCause == "" {
		return exclude(SuppressionNonRecoverableError)
	}
	// Delegated Tasks (alter_ego) are recovered by InterruptedTaskWatchdog under
	// the shared restart-resume gate rather than duplicating records here.
	if in.ExecContextKind == "alter_ego" {
		return exclude(SuppressionDelegatedTaskOwned)
	}
	if in.ExecContextKind != "meta" && in.ExecContextKind != "document" {
		return exclude(SuppressionNonEligibleVis)
	}
	if in.ContextTerminated || in.TaskArchiveSuspended || in.RegistrationStatus != "active" {
		return exclude(SuppressionContextInactive)
	}
	if in.ExecContextKind == "meta" && !in.RoomAuthorized {
		return exclude(SuppressionContextInactive)
	}
	if in.ExecContextKind == "document" && !in.DocumentRunClaimable {
		return exclude(SuppressionDocumentNotClaimable)
	}
	if !in.HasInitialInputs {
		return exclude(SuppressionNoInputs)
	}
	// Invariant 2: Zero active queued/running Runs on the same Context.
	if in.HasActiveRunOnContext {
		return exclude(SuppressionActiveRunPresent)
	}
	if in.SupersededByNewerRun {
		return exclude(SuppressionSuperseded)
	}
	if in.Replied {
		return exclude(SuppressionAlreadyReplied)
	}
	if in.HasCanceledRoomMessages {
		return exclude(SuppressionUserCanceled)
	}
	if in.HasOpenNonNativeDecision {
		return exclude(SuppressionOpenDecision)
	}
	if !isEligibleVisibility(in.ExecContextKind, in.ResolvedVisibilityKind, in.ServesChat) {
		return exclude(SuppressionNonEligibleVis)
	}

	age := time.Duration(0)
	if !in.LastActivityAt.IsZero() {
		age = now.Sub(in.LastActivityAt.UTC())
		if age < 0 {
			age = 0
		}
	}
	if age > ManualCTARetention {
		return EligibilityDecision{
			State:             StateExpired,
			SuppressionReason: SuppressionExpired,
			RootRunID:         rootRunID,
			AttemptNumber:     priorAttempts,
		}
	}

	if in.InterruptedCause == CauseManualQuit && !in.Settings.ResumeAfterManualQuit {
		return EligibilityDecision{
			State:             StateSuppressedManualQuit,
			SuppressionReason: SuppressionManualQuit,
			RootRunID:         rootRunID,
			AttemptNumber:     priorAttempts,
		}
	}

	if !in.Settings.Enabled {
		return EligibilityDecision{
			State:             StateSuppressedDisabled,
			SuppressionReason: SuppressionDisabled,
			RootRunID:         rootRunID,
			AttemptNumber:     priorAttempts,
		}
	}

	// Fast-crash circuit breaker: if an auto-resumed attempt dies within <15s
	// of starting, trip immediately to cap_exhausted instead of crash-looping.
	if isAutoChain && isFastCrash(in.StartedAt, in.FinishedAt, in.LastActivityAt) {
		return EligibilityDecision{
			State:             StateCapExhausted,
			SuppressionReason: SuppressionFastCrash,
			RootRunID:         rootRunID,
			AttemptNumber:     priorAttempts,
		}
	}

	maxAttempts := in.Settings.MaxAutoAttempts
	if maxAttempts < MinMaxAutoAttempts {
		maxAttempts = DefaultMaxAutoAttempts
	}
	if priorAttempts >= maxAttempts {
		return EligibilityDecision{
			State:             StateCapExhausted,
			SuppressionReason: SuppressionAttemptCapReached,
			RootRunID:         rootRunID,
			AttemptNumber:     priorAttempts,
		}
	}

	stalenessMinutes := in.Settings.StalenessWindowMinutes
	if stalenessMinutes < MinStalenessWindowMinutes {
		stalenessMinutes = DefaultStalenessWindowMinutes
	}
	stalenessNow := in.StalenessNow.UTC()
	if stalenessNow.IsZero() || stalenessNow.After(now) {
		stalenessNow = now
	}
	stalenessAge := time.Duration(0)
	if !in.LastActivityAt.IsZero() {
		stalenessAge = stalenessNow.Sub(in.LastActivityAt.UTC())
		if stalenessAge < 0 {
			stalenessAge = 0
		}
	}
	if stalenessAge > time.Duration(stalenessMinutes)*time.Minute {
		return EligibilityDecision{
			State:             StateStaleManualOnly,
			SuppressionReason: SuppressionStale,
			RootRunID:         rootRunID,
			AttemptNumber:     priorAttempts,
		}
	}

	nextAttempt := priorAttempts + 1
	cooldown := RetryCooldown(nextAttempt, in.SettleWindow)
	eligibleAt := now.Add(cooldown)
	return EligibilityDecision{
		State:          StateScheduled,
		RootRunID:      rootRunID,
		AttemptNumber:  nextAttempt,
		NextEligibleAt: &eligibleAt,
	}
}

func isEligibleVisibility(contextKind, visibilityKind string, servesChat bool) bool {
	switch visibilityKind {
	case "background_proactive", "background_routine", "background_check":
		return false
	}
	if contextKind == "document" {
		return visibilityKind == "" || visibilityKind == "foreground" || visibilityKind == "starting"
	}
	if contextKind == "meta" {
		switch visibilityKind {
		case "foreground", "starting", "background_callback":
			return true
		case "":
			return servesChat
		default:
			return false
		}
	}
	return false
}

func isFastCrash(startedAt, finishedAt *time.Time, lastActivityAt time.Time) bool {
	if startedAt == nil || startedAt.IsZero() {
		return false
	}
	end := lastActivityAt
	if finishedAt != nil && !finishedAt.IsZero() && (end.IsZero() || finishedAt.Before(end)) {
		end = *finishedAt
	}
	if end.IsZero() {
		return false
	}
	elapsed := end.UTC().Sub(startedAt.UTC())
	return elapsed >= 0 && elapsed < FastCrashThreshold
}

// RetryCooldown returns the post-interruption wait before automatic attempt
// `attemptNumber` (1-based): 20s settle for attempt 1, 60s for attempt 2,
// 180s for attempt 3, capped at MaxCooldownWindow.
func RetryCooldown(attemptNumber int32, settleWindow time.Duration) time.Duration {
	if settleWindow < 0 {
		return 0
	}
	if settleWindow == 0 {
		settleWindow = DefaultSettleWindow
	}
	if attemptNumber <= 1 {
		return settleWindow
	}
	delay := settleWindow
	for i := int32(1); i < attemptNumber; i++ {
		delay *= 3
		if delay >= MaxCooldownWindow {
			return MaxCooldownWindow
		}
	}
	return delay
}

// IsLocalModelTarget reports whether an Agent placement targets a local-model
// inference endpoint subject to max-1 concurrent auto-resume hygiene.
func IsLocalModelTarget(localRuntimeType, runtimeModel string, isLocalPi func(string) bool) bool {
	if strings.TrimSpace(runtimeModel) == "" {
		return false
	}
	if strings.EqualFold(strings.TrimSpace(localRuntimeType), "pi") || strings.TrimSpace(localRuntimeType) == "" {
		return isLocalPi(runtimeModel)
	}
	return isLocalPi(runtimeModel)
}
