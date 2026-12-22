package localmodels

import (
	"context"
	"crypto/rand"
	"encoding/binary"
	"errors"
	"log/slog"
	"slices"
	"strings"
	"time"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

const (
	defaultCrashAutoRestartMaxAttempts     = 3
	defaultCrashAutoRestartWindow          = 10 * time.Minute
	defaultCrashAutoRestartBaseBackoff     = 2 * time.Second
	defaultCrashAutoRestartBackoffFactor   = 3
	defaultCrashAutoRestartMaxBackoff      = 18 * time.Second
	defaultCrashAutoRestartMaxJitter       = 250 * time.Millisecond
	defaultCrashAutoRestartStabilityWindow = 60 * time.Second
)

// CrashAutoRestartPolicy controls bounded exponential backoff and circuit
// breaking for unexpected crashes of previously loaded local models.
type CrashAutoRestartPolicy struct {
	MaxAttempts     int
	Window          time.Duration
	BaseBackoff     time.Duration
	BackoffFactor   int
	MaxBackoff      time.Duration
	MaxJitter       time.Duration
	StabilityWindow time.Duration
	// JitterFunc overrides bounded jitter selection (used by tests for
	// deterministic schedules). Nil uses crypto/rand in [0, MaxJitter].
	JitterFunc func(maxJitter time.Duration) time.Duration
}

// DefaultCrashAutoRestartPolicy returns the production bounded backoff and
// circuit-breaker policy: 3 attempts in a 10-minute sliding window with
// 2s -> 6s -> 18s backoff (+ up to 250ms jitter) and a 60s stability window.
func DefaultCrashAutoRestartPolicy() CrashAutoRestartPolicy {
	return CrashAutoRestartPolicy{
		MaxAttempts:     defaultCrashAutoRestartMaxAttempts,
		Window:          defaultCrashAutoRestartWindow,
		BaseBackoff:     defaultCrashAutoRestartBaseBackoff,
		BackoffFactor:   defaultCrashAutoRestartBackoffFactor,
		MaxBackoff:      defaultCrashAutoRestartMaxBackoff,
		MaxJitter:       defaultCrashAutoRestartMaxJitter,
		StabilityWindow: defaultCrashAutoRestartStabilityWindow,
	}
}

func normalizeCrashAutoRestartPolicy(policy CrashAutoRestartPolicy) CrashAutoRestartPolicy {
	defaults := DefaultCrashAutoRestartPolicy()
	if policy.MaxAttempts <= 0 {
		policy.MaxAttempts = defaults.MaxAttempts
	}
	if policy.Window <= 0 {
		policy.Window = defaults.Window
	}
	if policy.BaseBackoff <= 0 {
		policy.BaseBackoff = defaults.BaseBackoff
	}
	if policy.BackoffFactor <= 0 {
		policy.BackoffFactor = defaults.BackoffFactor
	}
	if policy.MaxBackoff <= 0 {
		policy.MaxBackoff = defaults.MaxBackoff
	}
	if policy.MaxBackoff < policy.BaseBackoff {
		policy.MaxBackoff = policy.BaseBackoff
	}
	if policy.MaxJitter < 0 {
		policy.MaxJitter = 0
	}
	if policy.StabilityWindow <= 0 {
		policy.StabilityWindow = defaults.StabilityWindow
	}
	return policy
}

// CrashAutoRestartSnapshot exposes read-only per-model crash auto-restart
// diagnostics for observability and deterministic verification.
type CrashAutoRestartSnapshot struct {
	ModelID          string
	Epoch            uint64
	EverLoaded       bool
	DesiredLoaded    bool
	AttemptsInWindow int
	MaxAttempts      int
	CircuitOpen      bool
	PendingRestart   bool
	InFlightRestart  bool
	PendingAttempt   int
	PendingBackoff   time.Duration
	LastTriggerError string
}

type crashTimer interface {
	C() <-chan time.Time
	Stop() bool
}

type realCrashTimer struct {
	t *time.Timer
}

func (r *realCrashTimer) C() <-chan time.Time { return r.t.C }
func (r *realCrashTimer) Stop() bool          { return r.t.Stop() }

func defaultNewCrashTimer(d time.Duration) crashTimer {
	return &realCrashTimer{t: time.NewTimer(d)}
}

func cryptoRandBoundedJitter(maxJitter time.Duration) time.Duration {
	if maxJitter <= 0 {
		return 0
	}
	var buf [8]byte
	if _, err := rand.Read(buf[:]); err != nil {
		return 0
	}
	span := uint64(maxJitter) + 1
	return time.Duration(binary.LittleEndian.Uint64(buf[:]) % span)
}

type pendingCrashRestart struct {
	epoch    uint64
	attempt  int
	backoff  time.Duration
	cancel   context.CancelFunc
	timer    crashTimer
	inFlight bool
}

type crashAutoRestartModelState struct {
	epoch                    uint64
	everLoaded               bool
	desiredLoaded            bool
	resetToIdleByAutoRestart bool
	healthySince             time.Time
	attemptTimestamps        []time.Time
	circuitOpen              bool
	circuitOpenedAt          time.Time
	lastTriggerError         string
	pending                  *pendingCrashRestart
}

func (s *crashAutoRestartModelState) cancelPendingLocked() {
	if s.pending == nil {
		return
	}
	p := s.pending
	s.pending = nil
	if p.timer != nil {
		p.timer.Stop()
	}
	if p.cancel != nil {
		p.cancel()
	}
}

func (s *crashAutoRestartModelState) pruneAttemptsLocked(now time.Time, window time.Duration) {
	if len(s.attemptTimestamps) == 0 {
		return
	}
	cutoff := now.Add(-window)
	kept := s.attemptTimestamps[:0]
	for _, ts := range s.attemptTimestamps {
		if !ts.Before(cutoff) {
			kept = append(kept, ts)
		}
	}
	if len(kept) == 0 {
		s.attemptTimestamps = nil
		return
	}
	s.attemptTimestamps = kept
}

type crashAutoRestartManager struct {
	policy   CrashAutoRestartPolicy
	newTimer func(time.Duration) crashTimer
	models   map[string]*crashAutoRestartModelState
}

func newCrashAutoRestartManager() *crashAutoRestartManager {
	return &crashAutoRestartManager{
		policy:   DefaultCrashAutoRestartPolicy(),
		newTimer: defaultNewCrashTimer,
		models:   make(map[string]*crashAutoRestartModelState),
	}
}

func (m *crashAutoRestartManager) ensureModelLocked(modelID string) *crashAutoRestartModelState {
	st := m.models[modelID]
	if st == nil {
		st = &crashAutoRestartModelState{}
		m.models[modelID] = st
	}
	return st
}

// computeBackoff calculates bounded exponential backoff for a 1-indexed
// attempt (1 -> BaseBackoff, 2 -> BaseBackoff*Factor, 3 -> BaseBackoff*Factor^2)
// clamped at MaxBackoff, plus optional bounded jitter.
func (m *crashAutoRestartManager) computeBackoff(attempt int) time.Duration {
	if attempt < 1 {
		attempt = 1
	}
	delay := int64(m.policy.BaseBackoff)
	maxDelay := int64(m.policy.MaxBackoff)
	factor := int64(m.policy.BackoffFactor)
	for i := 1; i < attempt; i++ {
		if delay >= maxDelay {
			delay = maxDelay
			break
		}
		if factor > 0 && delay > maxDelay/factor {
			delay = maxDelay
			break
		}
		delay *= factor
	}
	if delay > maxDelay {
		delay = maxDelay
	}
	out := time.Duration(delay)
	if m.policy.MaxJitter > 0 {
		jitterFn := m.policy.JitterFunc
		if jitterFn == nil {
			jitterFn = cryptoRandBoundedJitter
		}
		jitter := jitterFn(m.policy.MaxJitter)
		if jitter < 0 {
			jitter = 0
		}
		if jitter > m.policy.MaxJitter {
			jitter = m.policy.MaxJitter
		}
		out += jitter
	}
	return out
}

// crashLogEntry defers structured slog emission until after l.mu is released.
type crashLogEntry struct {
	level slog.Level
	msg   string
	attrs []any
}

func emitCrashLogEntries(entries []crashLogEntry) {
	for _, entry := range entries {
		slog.Log(context.Background(), entry.level, entry.msg, entry.attrs...)
	}
}

// nonRetryableCrashCodes lists structured localmodels/daemon error codes that
// must NEVER trigger or continue crash auto-restart (fail-closed).
var nonRetryableCrashCodes = []string{
	"MODEL_UNKNOWN",
	"INVALID_STATE",
	"JOB_RUNNING",
	"MEMORY_INSUFFICIENT",
	"DISK_INSUFFICIENT",
	"PLATFORM_UNSUPPORTED",
	"GPU_UNSUPPORTED",
	"DRIVER_UPDATE_REQUIRED",
	"RUNTIME_DEPENDENCY_MISSING",
	"LOAD_NO_ROOM",
	"DOWNLOAD_FAILED",
	"CHECKSUM_MISMATCH",
	"NETWORK_UNAVAILABLE",
	"OUT_OF_MEMORY",
	"MODEL_FILES_MISSING",
	"GATEWAY_REGISTRATION_FAILED",
	"CANCELLED",
	"UNKNOWN_ERROR",
	CodeToolNotInstalled,
	CodeEngineUpgradeUnsupported,
	CodeModelNotDownloaded,
}

// isFatalNonRetryableDetail applies a fail-closed defensive filter to machine
// error details (OOM, GPU allocation failures, corrupt/missing model files,
// unsupported architectures) so an OOM or broken-artifact crash wrapped in
// HEALTH_CHECK_FAILED or ENGINE_START_FAILED never enters a restart loop.
func isFatalNonRetryableDetail(detail string) (bool, string) {
	lower := strings.ToLower(strings.TrimSpace(detail))
	if lower == "" {
		return false, ""
	}
	oomPatterns := []string{
		"out of memory",
		"out_of_memory",
		"load_no_room",
		"memory_insufficient",
		"cuda_error_out_of_memory",
		"cudamalloc",
		"cublas_status_alloc_failed",
		"hip out of memory",
		"kiogpucommandbuffercallbackerroroutofmemory",
		"cannot allocate memory",
		"memory allocation failed",
		"failed to allocate",
		"insufficient memory",
		"std::bad_alloc",
		"bad_alloc",
		"oom_killed",
		"oom-killed",
		"enomem",
	}
	for _, pat := range oomPatterns {
		if strings.Contains(lower, pat) {
			return true, "oom_or_memory_allocation_failure"
		}
	}
	if strings.Contains(lower, "metal") || strings.Contains(lower, "mtlbuffer") || strings.Contains(lower, "iogpu") {
		metalAllocMarkers := []string{
			"alloc", "memory", "oom", "insufficient", "limit", "working set", "buffer", "command buffer",
		}
		for _, marker := range metalAllocMarkers {
			if strings.Contains(lower, marker) {
				return true, "metal_memory_allocation_failure"
			}
		}
	}
	artifactOrConfigPatterns := []string{
		"model_files_missing",
		"model files missing",
		"no such file or directory",
		"file not found",
		"corrupt",
		"invalid gguf",
		"bad magic",
		"checksum mismatch",
		"sha256 mismatch",
		"unsupported architecture",
		"unknown model architecture",
		"unsupported model",
		"unsupported quantization",
		"invalid argument",
		"unrecognized arguments",
		"invalid config",
		"permission denied",
	}
	for _, pat := range artifactOrConfigPatterns {
		if strings.Contains(lower, pat) {
			return true, "corrupt_missing_or_unsupported_model"
		}
	}
	return false, ""
}

// classifyCrashTriggerError decides whether a failed model row qualifies as an
// unexpected crash of a previously loaded model eligible for auto-restart.
// Strict allowlist + fail-closed denylist: only HEALTH_CHECK_FAILED with no
// structured memory shortfall, structured cause, or fatal OOM/artifact detail
// triggers automatic recovery.
func classifyCrashTriggerError(modelErr *wire.LocalModelError) (retryable bool, reason string) {
	if modelErr == nil {
		return false, "missing_error_metadata"
	}
	code := strings.TrimSpace(modelErr.Code)
	if code == "" {
		return false, "empty_error_code"
	}
	if slices.Contains(nonRetryableCrashCodes, code) {
		return false, "non_retryable_code:" + code
	}
	if modelErr.ShortfallBytes != nil && *modelErr.ShortfallBytes > 0 {
		return false, "memory_shortfall"
	}
	if strings.TrimSpace(modelErr.Cause) != "" {
		return false, "structured_cause:" + strings.TrimSpace(modelErr.Cause)
	}
	if code != "HEALTH_CHECK_FAILED" {
		return false, "non_crash_error_code:" + code
	}
	if fatal, fatalReason := isFatalNonRetryableDetail(modelErr.Detail); fatal {
		return false, fatalReason
	}
	return true, code
}

// classifyCrashRetryOutcomeError decides whether a failed auto-restart attempt
// may proceed to the next backoff step or must abort immediately (fail-closed).
func classifyCrashRetryOutcomeError(code, detail string) (retryable bool, reason string) {
	trimmed := strings.TrimSpace(code)
	if trimmed != "" && slices.Contains(nonRetryableCrashCodes, trimmed) {
		return false, "non_retryable_code:" + trimmed
	}
	if fatal, fatalReason := isFatalNonRetryableDetail(detail); fatal {
		return false, fatalReason
	}
	switch trimmed {
	case "HEALTH_CHECK_FAILED", "ENGINE_START_FAILED", CodeLoadFailed, CodeLoadTimeout, CodeToolFailed, CodeModelBusy, "":
		if trimmed == "" {
			return true, CodeLoadFailed
		}
		return true, trimmed
	default:
		return false, "non_retryable_code:" + trimmed
	}
}

// SuppressCrashAutoRestart bumps the model's lifecycle epoch, clears its
// desired-loaded state, and immediately cancels any pending or in-flight crash
// auto-restart timer. Use for explicit unloads, evictions, standby, or rollback.
func (l *Library) SuppressCrashAutoRestart(modelID, reason string) {
	if l == nil || strings.TrimSpace(modelID) == "" {
		return
	}
	var logs []crashLogEntry
	l.mu.Lock()
	logs = l.crashAutoRestartDisarmModelLocked(strings.TrimSpace(modelID), reason)
	l.mu.Unlock()
	emitCrashLogEntries(logs)
}

// CancelAllCrashAutoRestarts bumps every tracked model's epoch, clears desired
// loaded state, and cancels all pending or in-flight crash auto-restart timers.
// Use for Daemon shutdown, StopAll, standby transitions, or ResetToDefaults.
func (l *Library) CancelAllCrashAutoRestarts(reason string) {
	if l == nil {
		return
	}
	var logs []crashLogEntry
	l.mu.Lock()
	logs = l.crashAutoRestartCancelAllLocked(reason)
	l.mu.Unlock()
	emitCrashLogEntries(logs)
}

// CrashAutoRestartStatus returns a point-in-time read-only diagnostic snapshot
// of crash auto-restart state for modelID.
func (l *Library) CrashAutoRestartStatus(modelID string) CrashAutoRestartSnapshot {
	if l == nil || l.crashRestart == nil {
		return CrashAutoRestartSnapshot{ModelID: modelID}
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	m := l.crashRestart
	out := CrashAutoRestartSnapshot{
		ModelID:     modelID,
		MaxAttempts: m.policy.MaxAttempts,
	}
	st := m.models[modelID]
	if st == nil {
		return out
	}
	st.pruneAttemptsLocked(l.now(), m.policy.Window)
	out.Epoch = st.epoch
	out.EverLoaded = st.everLoaded
	out.DesiredLoaded = st.desiredLoaded
	out.AttemptsInWindow = len(st.attemptTimestamps)
	out.CircuitOpen = st.circuitOpen
	out.LastTriggerError = st.lastTriggerError
	if st.pending != nil {
		out.PendingRestart = true
		out.InFlightRestart = st.pending.inFlight
		out.PendingAttempt = st.pending.attempt
		out.PendingBackoff = st.pending.backoff
	}
	return out
}

// configureCrashAutoRestartForTest injects a custom policy and timer factory
// for deterministic unit tests without real multi-second sleeps.
func (l *Library) configureCrashAutoRestartForTest(policy CrashAutoRestartPolicy, newTimer func(time.Duration) crashTimer) {
	if l == nil || l.crashRestart == nil {
		return
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	l.crashRestart.policy = normalizeCrashAutoRestartPolicy(policy)
	if newTimer != nil {
		l.crashRestart.newTimer = newTimer
	} else {
		l.crashRestart.newTimer = defaultNewCrashTimer
	}
}

// crashAutoRestartDisarmModelLocked bumps modelID's lifecycle epoch, clears
// desiredLoaded, and immediately cancels any pending crash auto-restart.
// Caller holds l.mu.
func (l *Library) crashAutoRestartDisarmModelLocked(modelID, reason string) []crashLogEntry {
	if l == nil || l.crashRestart == nil || modelID == "" {
		return nil
	}
	st := l.crashRestart.ensureModelLocked(modelID)
	hadPending := st.pending != nil
	pendingAttempt := 0
	if st.pending != nil {
		pendingAttempt = st.pending.attempt
	}
	st.epoch++
	st.desiredLoaded = false
	st.resetToIdleByAutoRestart = false
	st.healthySince = time.Time{}
	st.cancelPendingLocked()
	if !hadPending {
		return nil
	}
	return []crashLogEntry{{
		level: slog.LevelInfo,
		msg:   "local_models.crash_autorestart_cancelled",
		attrs: []any{"model", modelID, "attempt", pendingAttempt, "reason", reason},
	}}
}

// crashAutoRestartCancelAllLocked disarms every tracked model and cancels all
// pending crash auto-restart timers. Caller holds l.mu.
func (l *Library) crashAutoRestartCancelAllLocked(reason string) []crashLogEntry {
	if l == nil || l.crashRestart == nil {
		return nil
	}
	var logs []crashLogEntry
	for id := range l.crashRestart.models {
		logs = append(logs, l.crashAutoRestartDisarmModelLocked(id, reason)...)
	}
	return logs
}

// crashAutoRestartOnManualLoadStartLocked fences any pending auto-restart when
// an explicit manual Load starts so concurrent manual loads never collide with
// a scheduled backoff retry. Caller holds l.mu.
func (l *Library) crashAutoRestartOnManualLoadStartLocked(modelID string) []crashLogEntry {
	if l == nil || l.crashRestart == nil || modelID == "" {
		return nil
	}
	st := l.crashRestart.ensureModelLocked(modelID)
	hadPending := st.pending != nil
	pendingAttempt := 0
	if st.pending != nil {
		pendingAttempt = st.pending.attempt
	}
	st.epoch++
	st.resetToIdleByAutoRestart = false
	st.cancelPendingLocked()
	if !hadPending {
		return nil
	}
	return []crashLogEntry{{
		level: slog.LevelInfo,
		msg:   "local_models.crash_autorestart_cancelled",
		attrs: []any{"model", modelID, "attempt", pendingAttempt, "reason", "manual_load"},
	}}
}

// crashAutoRestartOnManualLoadSuccessLocked resets consecutive crash counts
// and circuit-breaker state when an explicit manual reload succeeds.
// Caller holds l.mu.
func (l *Library) crashAutoRestartOnManualLoadSuccessLocked(modelID string) []crashLogEntry {
	if l == nil || l.crashRestart == nil || modelID == "" {
		return nil
	}
	st := l.crashRestart.ensureModelLocked(modelID)
	wasResetting := len(st.attemptTimestamps) > 0 || st.circuitOpen
	st.epoch++
	st.cancelPendingLocked()
	st.everLoaded = true
	st.desiredLoaded = true
	st.resetToIdleByAutoRestart = false
	st.healthySince = l.now()
	st.attemptTimestamps = nil
	st.circuitOpen = false
	st.circuitOpenedAt = time.Time{}
	st.lastTriggerError = ""
	if !wasResetting {
		return nil
	}
	return []crashLogEntry{{
		level: slog.LevelInfo,
		msg:   "local_models.crash_autorestart_breaker_reset",
		attrs: []any{"model", modelID, "reason", "manual_load_succeeded"},
	}}
}

// observeCrashAutoRestartSnapshot reconciles committed snapshot state against
// per-model crash auto-restart state: tracking healthy loaded models, resetting
// retry counters after sustained stability, disarming cleanly unloaded models,
// and scheduling bounded single-flight recovery when a previously loaded model
// crashes unexpectedly.
func (l *Library) observeCrashAutoRestartSnapshot(snapshot wire.LocalModelsSnapshot) {
	if l == nil || l.crashRestart == nil || !snapshot.Available {
		return
	}
	type launchSpec struct {
		modelID string
		epoch   uint64
		stopGen uint64
		pending *pendingCrashRestart
		ctx     context.Context
		trigger string
	}
	var (
		logs     []crashLogEntry
		launches []launchSpec
	)

	l.mu.Lock()
	if l.closed || l.stoppingCount > 0 || l.ctx.Err() != nil {
		l.mu.Unlock()
		return
	}
	m := l.crashRestart
	now := l.now()
	seen := make(map[string]struct{}, len(snapshot.Models))

	for _, row := range snapshot.Models {
		seen[row.ID] = struct{}{}
		switch row.State {
		case "loaded":
			if l.isUnloadingLocked(row.ID) || l.hasPendingOrActiveEngineUpgradeLocked(row.ID) {
				continue
			}
			st := m.ensureModelLocked(row.ID)
			if st.pending != nil && !st.pending.inFlight {
				logs = append(logs, crashLogEntry{
					level: slog.LevelInfo,
					msg:   "local_models.crash_autorestart_cancelled",
					attrs: []any{"model", row.ID, "attempt", st.pending.attempt, "reason", "already_loaded"},
				})
				st.cancelPendingLocked()
			}
			st.everLoaded = true
			st.desiredLoaded = true
			st.resetToIdleByAutoRestart = false
			if st.healthySince.IsZero() {
				st.healthySince = now
			}
			if resetLog := l.maybeResetStabilityLocked(row.ID, st, now); resetLog != nil {
				logs = append(logs, *resetLog)
			}

		case "idle":
			st := m.models[row.ID]
			if st == nil {
				continue
			}
			// Preserve an auto-restart cycle across its own reset-before-load
			// intermediate idle state; any explicit unload already disarmed st.
			if st.pending != nil && (st.pending.inFlight || st.resetToIdleByAutoRestart) {
				continue
			}
			logs = append(logs, l.crashAutoRestartDisarmModelLocked(row.ID, "state_idle")...)

		case "absent", "downloading":
			if m.models[row.ID] != nil {
				logs = append(logs, l.crashAutoRestartDisarmModelLocked(row.ID, "state_"+row.State)...)
			}

		case "loading":
			st := m.models[row.ID]
			if st == nil {
				continue
			}
			st.healthySince = time.Time{}
			if st.pending != nil && !st.pending.inFlight {
				logs = append(logs, crashLogEntry{
					level: slog.LevelInfo,
					msg:   "local_models.crash_autorestart_cancelled",
					attrs: []any{"model", row.ID, "attempt", st.pending.attempt, "reason", "already_loading"},
				})
				st.cancelPendingLocked()
			}

		case "failed":
			st := m.models[row.ID]
			if st == nil {
				continue
			}
			st.healthySince = time.Time{}
			if !st.everLoaded || !st.desiredLoaded {
				if st.pending != nil && !st.pending.inFlight {
					st.cancelPendingLocked()
				}
				continue
			}
			// Single-flight: repeated ticks observing the same crash coalesce.
			if st.pending != nil {
				continue
			}
			if l.isUnloadingLocked(row.ID) || l.jobs[row.ID] != nil || l.hasPendingOrActiveEngineUpgradeLocked(row.ID) {
				continue
			}
			if notice := l.engineUpgradeNotices[row.ID]; notice != nil &&
				(notice.state == engineUpgradeStateRolledBack || notice.state == engineUpgradeStateFailed) {
				st.desiredLoaded = false
				continue
			}
			if row.EngineUpdate != nil &&
				(row.EngineUpdate.UpgradeState == engineUpgradeStateRolledBack || row.EngineUpdate.UpgradeState == engineUpgradeStateFailed) {
				st.desiredLoaded = false
				continue
			}
			retryable, reason := classifyCrashTriggerError(row.Error)
			if !retryable {
				st.desiredLoaded = false
				errCode := ""
				if row.Error != nil {
					errCode = row.Error.Code
				}
				logs = append(logs, crashLogEntry{
					level: slog.LevelWarn,
					msg:   "local_models.crash_autorestart_skipped",
					attrs: []any{"model", row.ID, "error_code", errCode, "reason", reason},
				})
				continue
			}
			if st.circuitOpen {
				continue
			}
			st.pruneAttemptsLocked(now, m.policy.Window)
			if len(st.attemptTimestamps) >= m.policy.MaxAttempts {
				st.circuitOpen = true
				st.circuitOpenedAt = now
				st.lastTriggerError = reason
				logs = append(logs, crashLogEntry{
					level: slog.LevelError,
					msg:   "local_models.crash_autorestart_circuit_open",
					attrs: []any{
						"model", row.ID,
						"attempts", len(st.attemptTimestamps),
						"max_attempts", m.policy.MaxAttempts,
						"window_seconds", int64(m.policy.Window.Seconds()),
						"trigger", reason,
						"action_required", "manual reload or reset defaults required",
					},
				})
				continue
			}
			spec, schedLog := l.scheduleCrashAutoRestartLocked(row.ID, st, reason)
			if schedLog != nil {
				logs = append(logs, *schedLog)
			}
			if spec != nil {
				launches = append(launches, launchSpec{
					modelID: row.ID,
					epoch:   spec.epoch,
					stopGen: spec.stopGen,
					pending: spec.pending,
					ctx:     spec.ctx,
					trigger: reason,
				})
			}
		}
	}

	for id, st := range m.models {
		if _, exists := seen[id]; exists {
			continue
		}
		if st.pending == nil || !st.pending.inFlight {
			logs = append(logs, l.crashAutoRestartDisarmModelLocked(id, "model_missing")...)
		}
	}
	l.mu.Unlock()

	emitCrashLogEntries(logs)
	for _, item := range launches {
		go l.runCrashAutoRestartAttempt(item.ctx, item.modelID, item.epoch, item.stopGen, item.pending, item.trigger)
	}
}

type crashScheduleDescriptor struct {
	epoch   uint64
	stopGen uint64
	pending *pendingCrashRestart
	ctx     context.Context
}

// scheduleCrashAutoRestartLocked reserves one wg goroutine, creates the
// bounded backoff timer, and attaches single-flight pending state.
// Caller holds l.mu and has verified !l.closed && l.stoppingCount == 0.
func (l *Library) scheduleCrashAutoRestartLocked(
	modelID string,
	st *crashAutoRestartModelState,
	triggerReason string,
) (*crashScheduleDescriptor, *crashLogEntry) {
	if l.closed || l.stoppingCount > 0 || l.ctx.Err() != nil {
		return nil, nil
	}
	m := l.crashRestart
	attemptNum := len(st.attemptTimestamps) + 1
	backoff := m.computeBackoff(attemptNum)
	attemptCtx, attemptCancel := context.WithCancel(l.ctx)
	timer := m.newTimer(backoff)
	pending := &pendingCrashRestart{
		epoch:   st.epoch,
		attempt: attemptNum,
		backoff: backoff,
		cancel:  attemptCancel,
		timer:   timer,
	}
	st.pending = pending
	l.wg.Add(1)
	logEntry := &crashLogEntry{
		level: slog.LevelWarn,
		msg:   "local_models.crash_autorestart_scheduled",
		attrs: []any{
			"model", modelID,
			"attempt", attemptNum,
			"max_attempts", m.policy.MaxAttempts,
			"backoff_ms", backoff.Milliseconds(),
			"trigger", triggerReason,
		},
	}
	return &crashScheduleDescriptor{
		epoch:   st.epoch,
		stopGen: l.stopGen,
		pending: pending,
		ctx:     attemptCtx,
	}, logEntry
}

func (l *Library) maybeResetStabilityLocked(modelID string, st *crashAutoRestartModelState, now time.Time) *crashLogEntry {
	if st == nil || st.healthySince.IsZero() {
		return nil
	}
	if len(st.attemptTimestamps) == 0 && !st.circuitOpen {
		return nil
	}
	stableFor := now.Sub(st.healthySince)
	if stableFor < l.crashRestart.policy.StabilityWindow {
		return nil
	}
	prevAttempts := len(st.attemptTimestamps)
	wasOpen := st.circuitOpen
	st.attemptTimestamps = nil
	st.circuitOpen = false
	st.circuitOpenedAt = time.Time{}
	st.lastTriggerError = ""
	return &crashLogEntry{
		level: slog.LevelInfo,
		msg:   "local_models.crash_autorestart_stability_reset",
		attrs: []any{
			"model", modelID,
			"previous_attempts", prevAttempts,
			"was_circuit_open", wasOpen,
			"stable_seconds", int64(stableFor.Seconds()),
		},
	}
}

func (l *Library) isCrashRestartPendingCurrentLocked(modelID string, epoch, stopGen uint64, pending *pendingCrashRestart) bool {
	if l.closed || l.stoppingCount > 0 || l.stopGen != stopGen || l.ctx.Err() != nil {
		return false
	}
	if l.crashRestart == nil {
		return false
	}
	st := l.crashRestart.models[modelID]
	if st == nil || st.pending != pending || st.epoch != epoch || !st.desiredLoaded || !st.everLoaded {
		return false
	}
	return true
}

func (l *Library) isCrashRestartEligibleToStartLocked(modelID string, epoch, stopGen uint64, pending *pendingCrashRestart) bool {
	if !l.isCrashRestartPendingCurrentLocked(modelID, epoch, stopGen, pending) {
		return false
	}
	if l.isUnloadingLocked(modelID) || l.jobs[modelID] != nil || l.hasPendingOrActiveEngineUpgradeLocked(modelID) || l.hasActiveLeasesLocked(modelID) {
		return false
	}
	if notice := l.engineUpgradeNotices[modelID]; notice != nil &&
		(notice.state == engineUpgradeStateRolledBack || notice.state == engineUpgradeStateFailed) {
		return false
	}
	if l.current != nil && l.current.Available {
		row := l.rowByIDLocked(modelID)
		if row == nil {
			return false
		}
		st := l.crashRestart.models[modelID]
		switch row.State {
		case "failed":
			if row.Error != nil {
				if retryable, _ := classifyCrashRetryOutcomeError(row.Error.Code, row.Error.Detail); !retryable {
					return false
				}
			}
		case "idle":
			if st == nil || !st.resetToIdleByAutoRestart {
				return false
			}
		default:
			// Model is already loaded, loading, downloading, or absent.
			return false
		}
	}
	return true
}

func (l *Library) clearPendingCrashRestart(modelID string, pending *pendingCrashRestart) {
	l.mu.Lock()
	l.clearPendingCrashRestartLocked(modelID, pending)
	l.mu.Unlock()
}

func (l *Library) clearPendingCrashRestartLocked(modelID string, pending *pendingCrashRestart) {
	if l.crashRestart == nil {
		return
	}
	if st := l.crashRestart.models[modelID]; st != nil && st.pending == pending {
		st.pending = nil
	}
}

type startLoadOptions struct {
	skipPreloadRefresh bool
	autoRestart        bool
	attemptCtx         context.Context
	fenceLocked        func() bool
}

type backendLoadOptions struct {
	autoRestart bool
	attemptCtx  context.Context
	fenceLocked func() bool
}

var crashRestartFencedRefusal = wire.LocalModelActionRefusal{
	Code:   "CANCELLED",
	Detail: "local model crash auto-restart was cancelled by a lifecycle change",
}

func (l *Library) runCrashAutoRestartAttempt(
	attemptCtx context.Context,
	modelID string,
	epoch, stopGen uint64,
	pending *pendingCrashRestart,
	triggerReason string,
) {
	defer l.wg.Done()
	defer pending.cancel()
	defer pending.timer.Stop()

	// Phase 1: Wait for bounded backoff timer with zero Library mutexes held.
	select {
	case <-pending.timer.C():
	case <-attemptCtx.Done():
		l.clearPendingCrashRestart(modelID, pending)
		return
	case <-l.ctx.Done():
		l.clearPendingCrashRestart(modelID, pending)
		return
	}

	// Phase 2: Wait for any draining active inference leases before acquiring
	// ensure.turn so an active caller never collides with reset-before-load.
	var ensure *ensureLoad
	for {
		l.mu.Lock()
		if !l.isCrashRestartPendingCurrentLocked(modelID, epoch, stopGen, pending) {
			l.clearPendingCrashRestartLocked(modelID, pending)
			l.mu.Unlock()
			return
		}
		if !l.hasActiveLeasesLocked(modelID) {
			ensure = l.ensures[modelID]
			if ensure == nil {
				ensure = &ensureLoad{turn: make(chan struct{}, 1)}
				l.ensures[modelID] = ensure
			}
			l.mu.Unlock()
			break
		}
		leaseCh := l.leaseChanged
		l.mu.Unlock()

		select {
		case <-leaseCh:
		case <-attemptCtx.Done():
			l.clearPendingCrashRestart(modelID, pending)
			return
		case <-l.ctx.Done():
			l.clearPendingCrashRestart(modelID, pending)
			return
		}
	}

	// Phase 3: Serialize against EnsureLoaded / idle unload on ensure.turn.
	select {
	case ensure.turn <- struct{}{}:
	case <-attemptCtx.Done():
		l.clearPendingCrashRestart(modelID, pending)
		return
	case <-l.ctx.Done():
		l.clearPendingCrashRestart(modelID, pending)
		return
	}

	// Phase 4: Atomically re-verify epoch, eligibility, and circuit breaker
	// under l.mu before launching any I/O or subprocess.
	l.mu.Lock()
	if !l.isCrashRestartEligibleToStartLocked(modelID, epoch, stopGen, pending) {
		l.clearPendingCrashRestartLocked(modelID, pending)
		l.mu.Unlock()
		<-ensure.turn
		return
	}
	m := l.crashRestart
	st := m.models[modelID]
	now := l.now()
	st.pruneAttemptsLocked(now, m.policy.Window)
	if st.circuitOpen || len(st.attemptTimestamps) >= m.policy.MaxAttempts {
		alreadyOpen := st.circuitOpen
		st.circuitOpen = true
		if st.circuitOpenedAt.IsZero() {
			st.circuitOpenedAt = now
		}
		st.lastTriggerError = triggerReason
		attempts := len(st.attemptTimestamps)
		maxAttempts := m.policy.MaxAttempts
		windowSec := int64(m.policy.Window.Seconds())
		l.clearPendingCrashRestartLocked(modelID, pending)
		l.mu.Unlock()
		<-ensure.turn
		if !alreadyOpen {
			slog.Error("local_models.crash_autorestart_circuit_open",
				"model", modelID,
				"attempts", attempts,
				"max_attempts", maxAttempts,
				"window_seconds", windowSec,
				"trigger", triggerReason,
				"action_required", "manual reload or reset defaults required",
			)
		}
		return
	}
	st.attemptTimestamps = append(st.attemptTimestamps, now)
	attemptNum := len(st.attemptTimestamps)
	pending.attempt = attemptNum
	pending.inFlight = true
	maxAttempts := m.policy.MaxAttempts
	l.mu.Unlock()

	slog.Warn("local_models.crash_autorestart_attempt",
		"model", modelID,
		"attempt", attemptNum,
		"max_attempts", maxAttempts,
		"backoff_ms", pending.backoff.Milliseconds(),
		"trigger", triggerReason,
	)

	// Phase 5: Execute the fenced reload outside l.mu, then release ensure.turn
	// immediately before updating outcome state.
	errCode, errDetail, loadErr := l.executeCrashAutoRestartLoad(attemptCtx, modelID, epoch, stopGen, pending)
	<-ensure.turn

	// Phase 6: Reconcile outcome under l.mu with strict epoch fencing.
	l.handleCrashAutoRestartOutcome(attemptCtx, modelID, epoch, stopGen, pending, attemptNum, loadErr, errCode, errDetail)
}

func (l *Library) executeCrashAutoRestartLoad(
	attemptCtx context.Context,
	modelID string,
	epoch, stopGen uint64,
	pending *pendingCrashRestart,
) (errCode string, errDetail string, err error) {
	if attemptCtx.Err() != nil {
		return "CANCELLED", "", attemptCtx.Err()
	}
	fenceLocked := func() bool {
		return attemptCtx.Err() == nil && l.isCrashRestartPendingCurrentLocked(modelID, epoch, stopGen, pending)
	}

	// Pluggable LoadableBackend path (e.g. oMLX).
	if backend, engine := l.backendForModelLoad(modelID); backend != nil {
		refusal, answered := l.runBackendLoadActionWithOptions(
			attemptCtx,
			modelID,
			backend,
			engine,
			l.now().Add(l.actionTimeout),
			backendLoadOptions{
				autoRestart: true,
				attemptCtx:  attemptCtx,
				fenceLocked: fenceLocked,
			},
		)
		if attemptCtx.Err() != nil {
			return "CANCELLED", "", attemptCtx.Err()
		}
		if !answered {
			return CodeLoadTimeout, "timed out waiting for backend load", &LocalModelLoadError{Code: CodeLoadTimeout, ModelID: modelID}
		}
		if refusal != nil {
			return refusal.Code, refusal.Detail, &LocalModelLoadError{Code: refusal.Code, ModelID: modelID}
		}
		l.mu.Lock()
		row := l.rowByIDLocked(modelID)
		l.mu.Unlock()
		if row != nil && row.State == "loaded" {
			return "", "", nil
		}
		if row != nil && row.State == "failed" && row.Error != nil {
			return row.Error.Code, row.Error.Detail, &LocalModelLoadError{Code: row.Error.Code, ModelID: modelID}
		}
		return CodeLoadFailed, "model did not reach loaded state after backend restart", &LocalModelLoadError{Code: CodeLoadFailed, ModelID: modelID}
	}

	// Legacy localmodels tool path.
	tool := l.currentTool()
	if tool == nil || !tool.installed() {
		return CodeToolNotInstalled, "", &LocalModelLoadError{Code: CodeToolNotInstalled, ModelID: modelID}
	}

	budget, cancel := context.WithTimeout(attemptCtx, l.ensureLoadTimeout)
	defer cancel()

	l.mu.Lock()
	if !fenceLocked() {
		l.mu.Unlock()
		return "CANCELLED", "", context.Canceled
	}
	since := l.commits
	l.mu.Unlock()

	refusal, answered := l.startLoadWithOptions(
		budget,
		Action{Name: ActionLoad, Model: modelID},
		l.now().Add(l.actionTimeout),
		startLoadOptions{
			skipPreloadRefresh: true,
			autoRestart:        true,
			attemptCtx:         attemptCtx,
			fenceLocked:        fenceLocked,
		},
	)
	if attemptCtx.Err() != nil {
		return "CANCELLED", "", attemptCtx.Err()
	}
	if !answered {
		return CodeLoadTimeout, "timed out waiting for load acceptance", &LocalModelLoadError{Code: CodeLoadTimeout, ModelID: modelID}
	}
	if refusal != nil {
		return refusal.Code, refusal.Detail, &LocalModelLoadError{Code: refusal.Code, ModelID: modelID}
	}

	waitErr := l.waitLoaded(attemptCtx, budget, modelID, since, true)
	if waitErr == nil {
		return "", "", nil
	}
	if attemptCtx.Err() != nil || errors.Is(waitErr, errLibraryClosed) {
		return "CANCELLED", "", waitErr
	}
	code := loadCodeOf(waitErr)
	detail := ""
	l.mu.Lock()
	if row := l.rowByIDLocked(modelID); row != nil && row.Error != nil {
		if code == "" {
			code = row.Error.Code
		}
		detail = row.Error.Detail
	}
	l.mu.Unlock()
	if code == "" {
		code = CodeLoadFailed
	}
	return code, detail, waitErr
}

func (l *Library) handleCrashAutoRestartOutcome(
	attemptCtx context.Context,
	modelID string,
	epoch, stopGen uint64,
	pending *pendingCrashRestart,
	attemptNum int,
	loadErr error,
	errCode, errDetail string,
) {
	var (
		logs   []crashLogEntry
		launch *crashScheduleDescriptor
	)

	l.mu.Lock()
	if attemptCtx.Err() != nil || !l.isCrashRestartPendingCurrentLocked(modelID, epoch, stopGen, pending) {
		l.clearPendingCrashRestartLocked(modelID, pending)
		l.mu.Unlock()
		return
	}
	m := l.crashRestart
	st := m.models[modelID]
	st.pending = nil

	if loadErr == nil {
		st.everLoaded = true
		st.desiredLoaded = true
		st.resetToIdleByAutoRestart = false
		st.healthySince = l.now()
		st.lastTriggerError = ""
		logs = append(logs, crashLogEntry{
			level: slog.LevelInfo,
			msg:   "local_models.crash_autorestart_succeeded",
			attrs: []any{
				"model", modelID,
				"attempt", attemptNum,
				"max_attempts", m.policy.MaxAttempts,
				"stability_window_seconds", int64(m.policy.StabilityWindow.Seconds()),
			},
		})
		l.mu.Unlock()
		emitCrashLogEntries(logs)
		return
	}

	retryable, reason := classifyCrashRetryOutcomeError(errCode, errDetail)
	if !retryable {
		st.desiredLoaded = false
		st.resetToIdleByAutoRestart = false
		logs = append(logs, crashLogEntry{
			level: slog.LevelWarn,
			msg:   "local_models.crash_autorestart_aborted_non_retryable",
			attrs: []any{
				"model", modelID,
				"attempt", attemptNum,
				"error_code", errCode,
				"reason", reason,
			},
		})
		l.mu.Unlock()
		emitCrashLogEntries(logs)
		return
	}

	now := l.now()
	st.pruneAttemptsLocked(now, m.policy.Window)
	if len(st.attemptTimestamps) >= m.policy.MaxAttempts {
		st.circuitOpen = true
		st.circuitOpenedAt = now
		st.lastTriggerError = reason
		st.resetToIdleByAutoRestart = false
		logs = append(logs, crashLogEntry{
			level: slog.LevelError,
			msg:   "local_models.crash_autorestart_circuit_open",
			attrs: []any{
				"model", modelID,
				"attempts", len(st.attemptTimestamps),
				"max_attempts", m.policy.MaxAttempts,
				"window_seconds", int64(m.policy.Window.Seconds()),
				"last_error", reason,
				"action_required", "manual reload or reset defaults required",
			},
		})
		l.mu.Unlock()
		emitCrashLogEntries(logs)
		return
	}

	var schedLog *crashLogEntry
	launch, schedLog = l.scheduleCrashAutoRestartLocked(modelID, st, reason)
	if launch != nil {
		logs = append(logs, crashLogEntry{
			level: slog.LevelWarn,
			msg:   "local_models.crash_autorestart_attempt_failed",
			attrs: []any{
				"model", modelID,
				"attempt", attemptNum,
				"max_attempts", m.policy.MaxAttempts,
				"error_code", reason,
				"next_attempt", launch.pending.attempt,
				"next_backoff_ms", launch.pending.backoff.Milliseconds(),
			},
		})
	} else if schedLog != nil {
		logs = append(logs, *schedLog)
	}
	l.mu.Unlock()

	emitCrashLogEntries(logs)
	if launch != nil {
		go l.runCrashAutoRestartAttempt(launch.ctx, modelID, launch.epoch, launch.stopGen, launch.pending, reason)
	}
}

// checkLoadedModelsHealthForAutoRestart runs a lightweight loopback /health
// probe on loaded models during idle-sweeper ticks (zero Python forks when
// healthy). When a loaded model stops answering /health, it triggers a single
// authoritative Refresh so a real crash transitions cleanly into bounded
// auto-restart while a busy-but-alive engine is never falsely unloaded.
func (l *Library) checkLoadedModelsHealthForAutoRestart() {
	if l == nil || l.crashRestart == nil || !l.hasAnySource() {
		return
	}
	l.mu.Lock()
	if l.closed || l.stoppingCount > 0 || l.ctx.Err() != nil || l.current == nil || !l.current.Available {
		l.mu.Unlock()
		return
	}
	candidates := make([]wire.LocalModel, 0, len(l.current.Models))
	for _, row := range l.current.Models {
		if row.State != "loaded" {
			continue
		}
		if l.isUnloadingLocked(row.ID) || l.jobs[row.ID] != nil || l.probes[row.ID] != nil ||
			l.prefixWarmups[row.ID] != nil || l.hasPendingOrActiveEngineUpgradeLocked(row.ID) {
			continue
		}
		if st := l.crashRestart.models[row.ID]; st != nil && (st.pending != nil || st.circuitOpen) {
			continue
		}
		candidates = append(candidates, row)
	}
	l.mu.Unlock()

	if len(candidates) == 0 {
		return
	}

	var (
		needRefresh bool
		logs        []crashLogEntry
	)
	for _, row := range candidates {
		if l.ctx.Err() != nil || l.isStoppingOrClosed() {
			return
		}
		if l.cachedLoadedHealthy(l.ctx, row) {
			l.mu.Lock()
			if !l.closed && l.stoppingCount == 0 {
				if st := l.crashRestart.models[row.ID]; st != nil && st.desiredLoaded && !l.isUnloadingLocked(row.ID) {
					if cur := l.rowByIDLocked(row.ID); cur != nil && cur.State == "loaded" {
						if resetLog := l.maybeResetStabilityLocked(row.ID, st, l.now()); resetLog != nil {
							logs = append(logs, *resetLog)
						}
					}
				}
			}
			l.mu.Unlock()
			continue
		}
		needRefresh = true
	}
	emitCrashLogEntries(logs)

	if needRefresh && l.ctx.Err() == nil && !l.isStoppingOrClosed() {
		l.Refresh(l.ctx)
	}
}
