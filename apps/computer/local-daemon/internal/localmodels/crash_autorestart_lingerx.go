package localmodels

import (
	"context"
	"crypto/rand"
	"encoding/binary"
	"errors"
	"fmt"
	"log/slog"
	"math"
	"regexp"
	"slices"
	"strings"
	"sync"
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
	// done closes when the attempt goroutine has fully settled (outcome
	// handled). Teardown paths wait on it (bounded) so an acknowledged
	// unload/remove/close never races a still-running automatic load.
	done chan struct{}
	// handle tracks a legacy-tool automatic load child so invalidation can
	// kill and reap it instead of letting it write "loaded" after teardown.
	// Guarded by Library.mu.
	handle *crashAutoRestartJobHandle
	// reservation is the per-model load reservation held from Phase 4 until
	// the load settles. Guarded by Library.mu.
	reservation *loadReservation
	// workerDone closes when the backend worker goroutine has fully
	// reconciled (including any corrective drain). The attempt owns the
	// reservation until workerDone closes, so no manual load can enter
	// while the worker is still running.
	workerDone chan struct{}
	// workerDoneOnce guards closing workerDone exactly once between the
	// backend worker goroutine and the attempt's own cleanup defer
	// (legacy attempts have no backend worker; their attempt cleanup
	// closes it so reservation waiters never hang).
	workerDoneOnce sync.Once
	// expectGen/expectExited/expectDone are the immutable original-load
	// binding captured at backend admission (via the binding slot),
	// carried into retention and corrective drain without ever being
	// recaptured or re-looked-up by model ID.
	expectGen    uint64
	expectExited chan struct{}
	expectDone   chan struct{}
	// attemptStamp is the policy-clock timestamp charged at Phase 4, used
	// to uncharge a stale-admission-deferred attempt.
	attemptStamp time.Time
}

func (p *pendingCrashRestart) closeWorkerDone() {
	if p == nil || p.workerDone == nil {
		return
	}
	p.workerDoneOnce.Do(func() { close(p.workerDone) })
}

// crashAutoRestartJobHandle tracks one supervised legacy load child started
// by crash auto-restart. killChild is set under Library.mu once the child
// process exists; kill is idempotent. Terminal fields are written by
// superviseJob under Library.mu before its final Refresh and read by the
// attempt executor under Library.mu, so a terminal error event (for example
// progress -> OUT_OF_MEMORY -> idle) is carried through waitLoaded instead
// of being replaced by whatever idle snapshot follows it.
type crashAutoRestartJobHandle struct {
	done          chan struct{}
	closeOnce     sync.Once
	killOnce      sync.Once
	mu            sync.Mutex
	killChild     func()
	hasTerminal   bool
	terminalCode  string
	terminalDet   string
	terminalShort *uint64
	terminalCause string
}

func (h *crashAutoRestartJobHandle) setKillChild(fn func()) {
	if h == nil {
		return
	}
	h.mu.Lock()
	h.killChild = fn
	h.mu.Unlock()
}

func (h *crashAutoRestartJobHandle) kill() {
	if h == nil {
		return
	}
	h.mu.Lock()
	fn := h.killChild
	h.mu.Unlock()
	h.killOnce.Do(func() {
		if fn != nil {
			fn()
		}
	})
}

func (h *crashAutoRestartJobHandle) closeDone() {
	if h == nil || h.done == nil {
		return
	}
	h.closeOnce.Do(func() { close(h.done) })
}

// loadReservation serializes manual, ensure and automatic loads of one model
// from admission through settled completion. It is acquired synchronously at
// manual/ensure admission (under Library.mu) so a refresh observing the old
// failed row can never schedule an overlapping automatic load, and by an
// automatic attempt atomically at its Phase 4 eligibility check.
type loadReservation struct {
	modelID string
	owner   string
	token   uint64
	done    chan struct{}
	// workerDone, when set (automatic backend attempts), closes only after
	// the worker goroutine and its corrective cleanup actually finish.
	// Retained on the reservation until release so fence/unload retries
	// can always wait on it — never dropped on cancel or drain timeout.
	workerDone chan struct{}
	// attemptDone is the owning attempt's pending.done (closes after
	// attempt cleanup on EVERY path, legacy and backend). Fence waiters
	// use it so legacy cancellation releases fences immediately.
	attemptDone chan struct{}
}

// crashTeardownSettleTimeout bounds how long a teardown path waits for an
// invalidated automatic load to settle. Cancellation plus child kill (and
// backend context cancellation) settles in milliseconds; the bound only
// guards a backend load that ignores its context, in which case the
// corrective-unload fence path reconciles the stale side effect.
const crashTeardownSettleTimeout = 3 * time.Second

// crashBackendDrainTimeout bounds the post-cancellation drain that waits
// for a backend's asynchronous (HTTP 202) load to reach a terminal state
// before corrective unload. crashBackendTeardownTimeout bounds how long a
// backend unload waits for that drain before refusing as busy (the model
// stays suppressed; the worker's drain still reconciles it).
const (
	crashBackendDrainTimeout      = 90 * time.Second
	crashBackendTeardownTimeout   = 30 * time.Second
	crashLegacyHandleDrainTimeout = 3 * time.Second
)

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
	// Reap a legacy automatic-load child on invalidation: cancelling the
	// attempt context alone does not stop a spawned tool process, which
	// would otherwise write its terminal state after teardown.
	if p.handle != nil {
		p.handle.kill()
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
	// generation bumps on every disarm/manual-start/manual-success and
	// unconditionally at every bulk suppression entry, so a Refresh whose
	// read started before a suppression can be fenced from rearming
	// recovery off its stale snapshot.
	generation uint64
	// fenceCount is the nested crash auto-restart fence refcount: while
	// > 0, observation, scheduling and launching are all blocked.
	fenceCount int
	// fenceDrainChans are the settlement channels collected by the
	// outermost fence acquisition, shared by nested acquisitions so every
	// acquire waits for the actual workers captured at first entry.
	fenceDrainChans []chan struct{}
	// fenceReconcileRunning/Pending coalesce post-fence-release snapshots
	// into one bounded background worker so fence release never blocks callers
	// on wedged transports.
	fenceReconcileRunning bool
	fenceReconcilePending bool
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
		if out < 0 {
			// Saturate instead of wrapping negative (MaxInt64 + jitter).
			out = time.Duration(math.MaxInt64)
		}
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

// oomTokenPattern matches a standalone OOM token (not the "oom" inside
// unrelated words such as "room" or "bloom").
var oomTokenPattern = regexp.MustCompile(`(?i)(^|[^a-z])oom([^a-z]|$)`)

// isFatalNonRetryableDetail applies a fail-closed defensive filter to machine
// error details (OOM, GPU allocation failures, corrupt/missing model files,
// unsupported architectures) so an OOM or broken-artifact crash wrapped in
// HEALTH_CHECK_FAILED or ENGINE_START_FAILED never enters a restart loop.
// This is a denylist of permanent causes only; the structured
// HEALTH_CHECK_FAILED code itself is the producer's transient signal (see
// classifyCrashTriggerError), never detail substring matching.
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
		"oom killer",
		"killed by oom",
		"oomkilled",
		"oom-kill",
		"outofmemory",
		"enomem",
		"insufficient vram",
		"insufficient gpu memory",
		"not enough vram",
		"not enough gpu memory",
		"not enough memory",
		"out of vram",
		"vram exhausted",
		"cuda error",
		"driver version",
		"driver update required",
		"driver outdated",
		"incompatible driver",
	}
	for _, pat := range oomPatterns {
		if strings.Contains(lower, pat) {
			return true, "oom_or_memory_allocation_failure"
		}
	}
	if strings.Contains(lower, "vram") || strings.Contains(lower, "gpu memory") {
		for _, marker := range []string{"insufficient", "not enough", "out of", "exhausted", "no room", "too low", "full"} {
			if strings.Contains(lower, marker) {
				return true, "oom_or_memory_allocation_failure"
			}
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
	if oomTokenPattern.MatchString(lower) {
		return true, "oom_or_memory_allocation_failure"
	}
	artifactOrConfigPatterns := []string{
		"configuration",
		"config",
		"model_files_missing",
		"model files missing",
		"model file missing",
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
		"invalid startup config",
		"invalid startup options",
		"startup options",
		"invalid options",
		"invalid launch",
		"launch parameters",
		"invalid socket",
		"socket path",
		"timeout must",
		"must be positive",
		"no crash",
		"unspecified",
		"license",
		"invalid configuration",
		"bad config",
		"unknown argument",
		"permission denied",
	}
	for _, pat := range artifactOrConfigPatterns {
		if strings.Contains(lower, pat) {
			return true, "corrupt_missing_or_unsupported_model"
		}
	}
	if strings.Contains(lower, "missing") {
		for _, marker := range []string{"file", "model", "weights", "gguf", "shard", "artifact"} {
			if strings.Contains(lower, marker) {
				return true, "corrupt_missing_or_unsupported_model"
			}
		}
	}
	return false, ""
}

// classifyCrashTriggerError decides whether a failed model row qualifies as an
// unexpected crash of a previously loaded model eligible for auto-restart.
// The producer's structured HEALTH_CHECK_FAILED code is the transient-crash
// signal; detail prose is never substring-matched for positive classification.
// Structured permanent vetoes (memory shortfall, need exceeding free,
// structured cause) and fatal permanent details (OOM/VRAM, missing/corrupt
// artifacts, invalid config) fail closed. Rollback vetoes are checked by
// callers.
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
	if modelErr.NeedBytes != nil && modelErr.FreeBytes != nil && *modelErr.NeedBytes > *modelErr.FreeBytes {
		return false, "memory_shortfall"
	}
	if code != "HEALTH_CHECK_FAILED" {
		return false, "non_crash_error_code:" + code
	}
	if fatal, fatalReason := isFatalNonRetryableDetail(modelErr.Detail); fatal {
		return false, fatalReason
	}
	return true, code
}

// crashFailureVetoesRestart reports whether a failed row's structured error
// vetoes any further automatic restart: structured shortfall/cause, need
// exceeding free, a non-retryable code, or a fatal permanent detail.
func crashFailureVetoesRestart(modelErr *wire.LocalModelError) bool {
	if modelErr == nil {
		return false
	}
	if modelErr.ShortfallBytes != nil && *modelErr.ShortfallBytes > 0 {
		return true
	}
	if strings.TrimSpace(modelErr.Cause) != "" {
		return true
	}
	if modelErr.NeedBytes != nil && modelErr.FreeBytes != nil && *modelErr.NeedBytes > *modelErr.FreeBytes {
		return true
	}
	code := strings.TrimSpace(modelErr.Code)
	if fatal, _ := isFatalNonRetryableDetail(modelErr.Detail); fatal {
		return true
	}
	if code != "" && slices.Contains(nonRetryableCrashCodes, code) {
		return true
	}
	return false
}

// internalTransientCrashCause is the parser-internal typed producer signal
// carried in a row's Error.Cause between status parsing and Library.read
// extraction. It is stripped before any snapshot is committed/published
// and must never reach the wire.
const internalTransientCrashCause = "TRANSIENT_CRASH"

// crashFailureKind is the typed producer classification of a failed row's
// cause, carried internally (never on the wire) from the producing source
// (legacy status parser, backend snapshot, or our own managed-exit crash
// snapshot) to the crash scheduler.
type crashFailureKind int

const (
	crashKindUnknown crashFailureKind = iota
	crashKindTransientCrash
	crashKindPermanent
)

// crashFailureKindForError derives the typed kind from structured error
// fields alone, WITHOUT any positive prose matching: fatal/structured-veto
// HEALTH failures are permanent; clean HEALTH failures are UNKNOWN here —
// they become TransientCrash only when a producer explicitly signals it
// (managed-exit crash snapshot IDs, or the legacy tool producer's typed
// HEALTH classification for base-snapshot rows). Callers must not fall
// back to treating untyped HEALTH errors as transient.
func crashFailureKindForError(modelErr *wire.LocalModelError) crashFailureKind {
	if modelErr == nil {
		return crashKindUnknown
	}
	code := strings.TrimSpace(modelErr.Code)
	if code != "HEALTH_CHECK_FAILED" {
		return crashKindUnknown
	}
	if retryable, _ := classifyCrashTriggerError(modelErr); retryable {
		return crashKindUnknown
	}
	return crashKindPermanent
}

// extractProducerTransientSignals collects explicit producer transient
// signals from a freshly parsed snapshot and strips the internal cause
// marker so it never reaches the wire/commit path.
func extractProducerTransientSignals(snapshot *wire.LocalModelsSnapshot) map[string]bool {
	out := make(map[string]bool)
	if snapshot == nil {
		return out
	}
	for i := range snapshot.Models {
		row := &snapshot.Models[i]
		if row.Error != nil && row.Error.Cause == internalTransientCrashCause {
			row.Error.Cause = ""
			out[row.ID] = true
		}
	}
	return out
}

// crashErrorVetoesLaunchKind is the fail-closed launch gate with the producer's typed kind:
// typed kind: permanent kinds veto, and HEALTH failures require the typed
// transient classification (falling back to pure-row classification only
// when no producer tag exists).
func crashErrorVetoesLaunchKind(modelErr *wire.LocalModelError, kind crashFailureKind) bool {
	if kind == crashKindPermanent {
		return true
	}
	if modelErr == nil || strings.TrimSpace(modelErr.Code) == "" {
		return true
	}
	if crashFailureVetoesRestart(modelErr) {
		return true
	}
	code := strings.TrimSpace(modelErr.Code)
	if code == "HEALTH_CHECK_FAILED" {
		// Strict typed requirement: only an explicit producer transient
		// classification launches. Untyped/unknown HEALTH errors veto.
		return kind != crashKindTransientCrash
	}
	retryable, _ := classifyCrashOutcome(modelErr.Code, modelErr.Detail, modelErr.ShortfallBytes, modelErr.Cause)
	return !retryable
}

// classifyCrashRetryOutcomeError decides whether a failed auto-restart attempt
// may proceed to the next backoff step or must abort immediately (fail-closed).
func classifyCrashRetryOutcomeError(code, detail string) (retryable bool, reason string) {
	return classifyCrashOutcome(code, detail, nil, "")
}

// classifyCrashOutcome adds the structured shortfall/cause carried by a load
// refusal or terminal tool event to the outcome allowlist below.
func classifyCrashOutcome(code, detail string, shortfall *uint64, cause string) (retryable bool, reason string) {
	if shortfall != nil && *shortfall > 0 {
		return false, "memory_shortfall"
	}
	if strings.TrimSpace(cause) != "" {
		return false, "structured_cause:" + strings.TrimSpace(cause)
	}
	return classifyCrashOutcomeCode(code, detail)
}

// classifyCrashOutcomeCode is the fail-closed outcome allowlist.
func classifyCrashOutcomeCode(code, detail string) (retryable bool, reason string) {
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
	l.crashRestart.generation++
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
	// Unconditional: bulk suppression must fence stale in-flight reads even
	// when no model has a tracked entry yet.
	l.crashRestart.generation++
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
	l.crashRestart.generation++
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
// and circuit-breaker state when an explicit manual reload succeeds. It is
// a no-op unless the settled snapshot confirms the model is loaded, so a
// load that returns success but publishes "failed" on its first settled
// refresh can neither reset the breaker nor fabricate a first-ever load.
// Caller holds l.mu.
func (l *Library) crashAutoRestartOnManualLoadSuccessLocked(modelID string) []crashLogEntry {
	if l == nil || l.crashRestart == nil || modelID == "" {
		return nil
	}
	if l.carriedRows[modelID] {
		return nil
	}
	if row := l.rowByIDLocked(modelID); row == nil || row.State != "loaded" {
		return nil
	}
	st := l.crashRestart.ensureModelLocked(modelID)
	wasResetting := len(st.attemptTimestamps) > 0 || st.circuitOpen
	st.epoch++
	l.crashRestart.generation++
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

// tryAcquireLoadReservationLocked reserves modelID for one load at a time.
// Caller holds l.mu.
func (l *Library) tryAcquireLoadReservationLocked(modelID, owner string) (*loadReservation, bool) {
	if l.loadReservations == nil {
		l.loadReservations = make(map[string]*loadReservation)
	}
	if _, held := l.loadReservations[modelID]; held {
		return nil, false
	}
	l.nextLoadReservationID++
	res := &loadReservation{modelID: modelID, owner: owner, token: l.nextLoadReservationID, done: make(chan struct{})}
	l.loadReservations[modelID] = res
	return res, true
}

func (l *Library) releaseLoadReservation(res *loadReservation) {
	if l == nil || res == nil {
		return
	}
	l.mu.Lock()
	if cur, ok := l.loadReservations[res.modelID]; ok && cur == res {
		delete(l.loadReservations, res.modelID)
		close(res.done)
	}
	l.mu.Unlock()
}

func (l *Library) loadReservationHeldLocked(modelID string) bool {
	return l.loadReservations != nil && l.loadReservations[modelID] != nil
}

// crashSettleChansLocked returns the settled-completion channels of the
// model's pending automatic restart, if any: the attempt goroutine and the
// supervised legacy child. Caller holds l.mu.
func (l *Library) crashSettleChansLocked(modelID string) []chan struct{} {
	if l.crashRestart == nil {
		return nil
	}
	var chans []chan struct{}
	if st := l.crashRestart.models[modelID]; st != nil && st.pending != nil {
		if st.pending.done != nil {
			chans = append(chans, st.pending.done)
		}
		if st.pending.handle != nil && st.pending.handle.done != nil {
			chans = append(chans, st.pending.handle.done)
		}
	}
	if res := l.loadReservations[modelID]; res != nil && res.done != nil && res.owner == "auto_restart" {
		dup := false
		for _, ch := range chans {
			if ch == res.done {
				dup = true
			}
		}
		if !dup {
			chans = append(chans, res.done)
		}
	}
	if res := l.loadReservations[modelID]; res != nil && res.attemptDone != nil {
		dup := false
		for _, ch := range chans {
			if ch == res.attemptDone {
				dup = true
			}
		}
		if !dup {
			chans = append(chans, res.attemptDone)
		}
	}
	if jb := l.jobs[modelID]; jb != nil && jb.autoHandle != nil && jb.autoHandle.done != nil {
		dup := false
		for _, ch := range chans {
			if ch == jb.autoHandle.done {
				dup = true
			}
		}
		if !dup {
			chans = append(chans, jb.autoHandle.done)
		}
	}
	return chans
}

// crashAutoRestartDisarmAndCaptureLocked disarms modelID and returns the
// settle channels of the restart it cancelled. Caller holds l.mu.
func (l *Library) crashAutoRestartDisarmAndCaptureLocked(modelID, reason string) ([]crashLogEntry, []chan struct{}) {
	chans := l.crashSettleChansLocked(modelID)
	logs := l.crashAutoRestartDisarmModelLocked(modelID, reason)
	return logs, chans
}

func waitCrashSettleChans(chans []chan struct{}, timeout time.Duration) {
	waitCrashSettleChansTimeout(chans, timeout)
}

// waitCrashSettleChansTimeout reports whether every channel closed within
// the bounded real timeout.
func waitCrashSettleChansTimeout(chans []chan struct{}, timeout time.Duration) bool {
	return waitCrashSettleChansContext(context.Background(), chans, timeout) == nil
}

func waitCrashSettleChansContext(ctx context.Context, chans []chan struct{}, timeout time.Duration) error {
	if len(chans) == 0 {
		return nil
	}
	if ctx != nil && ctx.Err() != nil {
		return ctx.Err()
	}
	if timeout <= 0 {
		timeout = crashTeardownSettleTimeout
	}
	timer := time.NewTimer(timeout)
	defer stopAndDrainTimer(timer)
	var ctxDone <-chan struct{}
	if ctx != nil {
		ctxDone = ctx.Done()
	}
	for _, ch := range chans {
		if ch == nil {
			continue
		}
		select {
		case <-ch:
		case <-ctxDone:
			return ctx.Err()
		case <-timer.C:
			return errCrashFenceBusy
		}
	}
	return nil
}

// errCrashFenceBusy reports that fence acquisition could not drain live
// automatic workers in time; callers must abort their operation rather
// than enter it with a worker still holding a reservation.
var errCrashFenceBusy = errors.New("crash auto-restart fence busy: worker settlement timed out")

// FenceCrashAutoRestartsForTuning acquires the nested crash auto-restart
// fence: it bumps the global read generation unconditionally, cancels every
// pending/in-flight automatic restart (killing legacy children, cancelling
// backend loads), and waits for actual worker settlement (bounded by the
// backend drain timeout) before returning success. While the fence is held
// (refcount > 0), crash observation, scheduling and launching are blocked
// across all models. The returned release function drops one reference; the
// outermost release bumps the generation again and reconciles from a fresh
// snapshot. If draining cannot finish in time, acquisition rolls back and
// returns errCrashFenceBusy so tuning/rollback/ResetToDefaults abort entry.
func (l *Library) FenceCrashAutoRestartsForTuning(reason string) (func(), error) {
	ctx, cleanReason := resolveRestartFenceContext(reason)
	return l.FenceCrashAutoRestartsForTuningContext(ctx, cleanReason)
}

// FenceCrashAutoRestartsForTuningContext acquires the nested crash auto-restart
// fence while honoring ctx cancellation during worker-settlement waiting. On
// context expiry or drain timeout, it unwinds its fence reference safely while
// retaining suppression of cancelled workers.
func (l *Library) FenceCrashAutoRestartsForTuningContext(ctx context.Context, reason string) (func(), error) {
	if l == nil {
		return func() {}, nil
	}
	if ctx != nil {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
	}
	var (
		logs  []crashLogEntry
		chans []chan struct{}
	)
	l.mu.Lock()
	if l.crashRestart != nil {
		outermost := l.crashRestart.fenceCount == 0
		l.crashRestart.fenceCount++
		l.crashRestart.generation++
		for id, st := range l.crashRestart.models {
			chans = append(chans, l.crashSettleChansLocked(id)...)
			// Fence-cancel pending/in-flight work but PRESERVE desiredLoaded:
			// the outermost release reconciles from a fresh snapshot, which
			// re-derives scheduling (crash -> schedule, idle -> disarm).
			hadPending := st.pending != nil
			pendingAttempt := 0
			if st.pending != nil {
				pendingAttempt = st.pending.attempt
			}
			st.epoch++
			l.crashRestart.generation++
			st.resetToIdleByAutoRestart = false
			st.cancelPendingLocked()
			if hadPending {
				logs = append(logs, crashLogEntry{
					level: slog.LevelInfo,
					msg:   "local_models.crash_autorestart_cancelled",
					attrs: []any{"model", id, "attempt", pendingAttempt, "reason", reason},
				})
			}
		}
		if outermost {
			l.crashRestart.fenceDrainChans = chans
		} else {
			// Nested acquisition shares the outermost drain handle set.
			chans = append(slices.Clone(l.crashRestart.fenceDrainChans), chans...)
			l.crashRestart.fenceDrainChans = chans
		}
	}
	l.mu.Unlock()
	emitCrashLogEntries(logs)
	if waitErr := waitCrashSettleChansContext(ctx, chans, crashBackendDrainTimeout); waitErr != nil {
		// Roll back this acquisition: do not enter the caller's operation
		// with a live worker. Suppression from the epoch bump remains.
		l.mu.Lock()
		if l.crashRestart != nil && l.crashRestart.fenceCount > 0 {
			l.crashRestart.fenceCount--
			if l.crashRestart.fenceCount == 0 {
				l.crashRestart.generation++
				l.crashRestart.fenceDrainChans = nil
			}
		}
		l.mu.Unlock()
		if errors.Is(waitErr, errCrashFenceBusy) {
			return nil, fmt.Errorf("%w: %s", errCrashFenceBusy, reason)
		}
		return nil, waitErr
	}

	var once sync.Once
	return func() {
		once.Do(func() {
			startReconcile := false
			l.mu.Lock()
			if l.crashRestart != nil && l.crashRestart.fenceCount > 0 {
				l.crashRestart.fenceCount--
				if l.crashRestart.fenceCount == 0 {
					l.crashRestart.generation++
					l.crashRestart.fenceDrainChans = nil
					if l.ctx != nil && l.ctx.Err() == nil && !l.closed && !l.closing.Load() && l.stoppingCount == 0 {
						l.crashRestart.fenceReconcilePending = true
						if !l.crashRestart.fenceReconcileRunning {
							l.crashRestart.fenceReconcileRunning = true
							l.wg.Add(1)
							startReconcile = true
						}
					}
				}
			}
			l.mu.Unlock()
			if startReconcile {
				go l.runFenceReleaseReconcile()
			}
		})
	}, nil
}

func (l *Library) crashAutoRestartFencedLocked() bool {
	return l.crashRestart != nil && l.crashRestart.fenceCount > 0
}

// crashAutoRestartPromoteLoadedLocked records a confirmed settled loaded
// state (everLoaded/desiredLoaded/stability start) without resetting the
// breaker. Caller holds l.mu and has confirmed the settled row is loaded.
func (l *Library) crashAutoRestartPromoteLoadedLocked(modelID string) {
	if l == nil || l.crashRestart == nil || modelID == "" {
		return
	}
	if l.carriedRows[modelID] {
		return
	}
	st := l.crashRestart.ensureModelLocked(modelID)
	st.everLoaded = true
	st.desiredLoaded = true
	st.resetToIdleByAutoRestart = false
	if st.healthySince.IsZero() {
		st.healthySince = l.now()
	}
}

// observeCrashAutoRestartSnapshot reconciles committed snapshot state against
// per-model crash auto-restart state: tracking healthy loaded models, resetting
// retry counters after sustained stability, disarming cleanly unloaded models,
// and scheduling bounded single-flight recovery when a previously loaded model
// crashes unexpectedly.
func (l *Library) observeCrashAutoRestartSnapshot(snapshot wire.LocalModelsSnapshot) {
	l.observeCrashAutoRestartSnapshotGen(snapshot, 0, false)
}

// observeCrashAutoRestartSnapshotGen is observeCrashAutoRestartSnapshot with
// read-epoch fencing: when the snapshot's read started before a suppression
// (generation changed mid-read), the whole stale observation is skipped so
// a paused pre-suppression "loaded" row cannot rearm recovery and a stale
// "failed" row cannot schedule a ghost restart. The next fresh Refresh
// re-observes current state.
func (l *Library) observeCrashAutoRestartSnapshotGen(snapshot wire.LocalModelsSnapshot, readGen uint64, hasReadGen bool) {
	if !hasReadGen {
		l.observeCrashAutoRestartSnapshot(snapshot)
		return
	}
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
	if hasReadGen && m.generation != readGen {
		l.mu.Unlock()
		return
	}
	if m.fenceCount > 0 {
		// A tuning/rollback/reset fence is held: block all observation.
		l.mu.Unlock()
		return
	}
	now := l.now()
	seen := make(map[string]struct{}, len(snapshot.Models))

	for _, row := range snapshot.Models {
		seen[row.ID] = struct{}{}
		switch row.State {
		case "loaded":
			if l.isUnloadingLocked(row.ID) || l.hasPendingOrActiveEngineUpgradeLocked(row.ID) {
				continue
			}
			if l.carriedRows[row.ID] {
				// Carried stale row (owning backend read failed this pass,
				// peer answered): excluded from promotion/stability/reset
				// until a fresh successful read from its owning backend.
				continue
			}
			if l.loadReservationHeldLocked(row.ID) {
				// Provisional loaded during an in-flight load: never promote
				// everLoaded/desiredLoaded or stability from it. Promotion
				// happens only from the matching post-completion settled
				// refresh (recorded per explicit load origin).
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
			// intermediate idle state and across a backend becoming healthy
			// again with the model merely idle (sibling restart); any
			// explicit unload already disarmed st (pending nil, desired off).
			// Phase 4 still refuses an idle load unless this flag is set.
			if st.pending != nil && st.desiredLoaded {
				st.resetToIdleByAutoRestart = true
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
			if l.carriedRows[row.ID] {
				// Stale carried failed row (owning backend read failed,
				// peer answered): freshness veto — never schedule from it,
				// and cancel any non-in-flight pending timer.
				if st.pending != nil && !st.pending.inFlight {
					st.cancelPendingLocked()
				}
				continue
			}
			// Revalidate the FULL current failure before coalescing into a
			// pending backoff: a veto that arrives during backoff (structured
			// shortfall/cause, fatal detail, rollback flag, manual load
			// reservation, unload/upgrade) cancels the timer immediately.
			permanentVeto := crashErrorVetoesLaunchKind(row.Error, l.crashFailureKinds[row.ID])
			rollbackVeto := false
			if notice := l.engineUpgradeNotices[row.ID]; notice != nil &&
				(notice.state == engineUpgradeStateRolledBack || notice.state == engineUpgradeStateFailed) {
				rollbackVeto = true
			}
			if row.EngineUpdate != nil &&
				(row.EngineUpdate.UpgradeState == engineUpgradeStateRolledBack || row.EngineUpdate.UpgradeState == engineUpgradeStateFailed) {
				rollbackVeto = true
			}
			busyVeto := l.isUnloadingLocked(row.ID) || l.jobs[row.ID] != nil ||
				l.hasPendingOrActiveEngineUpgradeLocked(row.ID) || l.loadReservationHeldLocked(row.ID)
			// Single-flight: repeated ticks observing the same crash coalesce,
			// unless a new veto appeared.
			if st.pending != nil {
				if st.pending.inFlight {
					continue
				}
				if permanentVeto || rollbackVeto {
					attempt := st.pending.attempt
					st.cancelPendingLocked()
					st.desiredLoaded = false
					errCode := ""
					if row.Error != nil {
						errCode = row.Error.Code
					}
					vetoReason := "later_veto"
					if rollbackVeto {
						vetoReason = "engine_upgrade_rollback"
					}
					logs = append(logs, crashLogEntry{
						level: slog.LevelWarn,
						msg:   "local_models.crash_autorestart_skipped",
						attrs: []any{"model", row.ID, "attempt", attempt, "error_code", errCode, "reason", vetoReason},
					})
					continue
				}
				if busyVeto {
					st.cancelPendingLocked()
					continue
				}
				continue
			}
			if busyVeto {
				continue
			}
			if rollbackVeto {
				st.desiredLoaded = false
				continue
			}
			if permanentVeto {
				st.desiredLoaded = false
				errCode := ""
				if row.Error != nil {
					errCode = row.Error.Code
				}
				logs = append(logs, crashLogEntry{
					level: slog.LevelWarn,
					msg:   "local_models.crash_autorestart_skipped",
					attrs: []any{"model", row.ID, "error_code", errCode, "reason", "structured_veto"},
				})
				continue
			}
			if l.crashFailureKinds[row.ID] != crashKindTransientCrash {
				st.desiredLoaded = false
				errCode := ""
				if row.Error != nil {
					errCode = row.Error.Code
				}
				logs = append(logs, crashLogEntry{
					level: slog.LevelWarn,
					msg:   "local_models.crash_autorestart_skipped",
					attrs: []any{"model", row.ID, "error_code", errCode, "reason", "missing_typed_transient_classification"},
				})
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
	if l.closed || l.stoppingCount > 0 || l.ctx.Err() != nil || l.crashRestart.fenceCount > 0 {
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
		done:    make(chan struct{}),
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
	if l.crashRestart != nil && l.crashRestart.fenceCount > 0 {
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

type crashAdmission int

const (
	crashAdmitOK crashAdmission = iota
	crashAdmitStale
	crashAdmitVeto
)

// crashLaunchAdmissionLocked is the shared fresh-row admission check used
// at scheduling and at final pre-I/O admission: the row must be fresh
// (not peer-carried), from an available snapshot, and eligible (failed
// with a retryable typed trigger/outcome, or idle via the attempt's own
// reset-before-load). Stale admissions defer until a fresh observation;
// veto admissions are permanent. Caller holds l.mu; the attempt's own
// reservation is allowed.
func (l *Library) crashLaunchAdmissionLocked(modelID string, pending *pendingCrashRestart) crashAdmission {
	if l.carriedRows[modelID] {
		return crashAdmitStale
	}
	if l.current == nil || !l.current.Available {
		return crashAdmitStale
	}
	row := l.rowByIDLocked(modelID)
	if row == nil {
		return crashAdmitStale
	}
	if row.EngineUpdate != nil &&
		(row.EngineUpdate.UpgradeState == engineUpgradeStateRolledBack || row.EngineUpdate.UpgradeState == engineUpgradeStateFailed) {
		return crashAdmitVeto
	}
	switch row.State {
	case "failed":
		if crashErrorVetoesLaunchKind(row.Error, l.crashFailureKinds[modelID]) {
			return crashAdmitVeto
		}
		return crashAdmitOK
	case "idle":
		st := l.crashRestart.models[modelID]
		if st != nil && st.resetToIdleByAutoRestart {
			return crashAdmitOK
		}
		return crashAdmitStale
	default:
		// Loaded/loading/downloading/absent at admission: a fresh
		// observation (promotion is reservation-deferred) will settle it.
		return crashAdmitStale
	}
}

func (l *Library) crashLaunchRowFreshLocked(modelID string, pending *pendingCrashRestart) bool {
	return l.crashLaunchAdmissionLocked(modelID, pending) == crashAdmitOK
}

func (l *Library) isCrashRestartEligibleToStartLocked(modelID string, epoch, stopGen uint64, pending *pendingCrashRestart) bool {
	if !l.isCrashRestartPendingCurrentLocked(modelID, epoch, stopGen, pending) {
		return false
	}
	if l.isUnloadingLocked(modelID) || l.jobs[modelID] != nil || l.hasPendingOrActiveEngineUpgradeLocked(modelID) || l.hasActiveLeasesLocked(modelID) {
		return false
	}
	if l.loadReservationHeldLocked(modelID) {
		return false
	}
	if l.carriedRows[modelID] {
		return false
	}
	if notice := l.engineUpgradeNotices[modelID]; notice != nil &&
		(notice.state == engineUpgradeStateRolledBack || notice.state == engineUpgradeStateFailed) {
		return false
	}
	// Fresh available eligible row required right before I/O (shared with
	// the final admission check in execute).
	return l.crashLaunchRowFreshLocked(modelID, pending)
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
	// ensureOrigin marks an automatic JIT EnsureLoaded load: it fences and
	// reserves like a manual load but never resets the crash breaker.
	ensureOrigin bool
	attemptCtx   context.Context
	fenceLocked  func() bool
	autoHandle   *crashAutoRestartJobHandle
}

type backendLoadOptions struct {
	autoRestart    bool
	ensureOrigin   bool
	jitReplacement []string
	attemptCtx     context.Context
	fenceLocked    func() bool
	// workerDone, when non-nil (automatic attempts), is closed by the
	// worker goroutine only after full reconciliation. workerReservation
	// is the owning reservation corrective cleanup is bound to.
	workerDone        chan struct{}
	workerDoneClose   func()
	workerReservation *loadReservation
	// bindingSlot, when set, holds the immutable (gen, exited, done)
	// captured at backend admission for corrective drain binding.
	bindingSlot *asyncLoadBindingSlot
	// presetGen fences activeLoadedPresets commits so a cancelled/rolled-back
	// reload whose background POST finishes late can never overwrite the
	// rolled-back frozen snapshot.
	presetGen    uint64
	usePresetGen bool
	// explicitPreset binds an immutable caller-selected candidate preset (or
	// nil for clean defaults) when useExplicitPreset is true so queued
	// immediate reloads never re-read later deferred disk writes.
	explicitPreset    *ModelPreset
	useExplicitPreset bool
	// preAppliedOMLX / preAppliedOMLXEpoch record whether an outer immediate
	// transaction already pre-applied process tuning to the managed oMLX
	// backend and the exact TuningEpoch() observed inside b.tuningMu (which
	// may legitimately be 0 when the backend started at defaults and no guard
	// mutation was needed). Keeping the boolean separate from the epoch ensures
	// a queued attempt always checks whether a newer sibling ActionLoad updated
	// tuningEpoch before loading, and never re-applies defaults over a newer
	// owner.
	preAppliedOMLX      bool
	preAppliedOMLXEpoch uint64
	// reloadCapture, when non-nil, captures per-backend context/tuning tokens
	// and post-invalidation preset generation under its own mutex before
	// runBackendLoadActionWithOptions delivers its answer.
	reloadCapture *presetReloadCapture
}

// crashAttemptOutcome carries a load attempt's structured terminal outcome
// (code, detail, shortfall, cause) so a later veto cannot be lost between
// the job's terminal event and the retry decision.
type crashAttemptOutcome struct {
	code       string
	detail     string
	shortfall  *uint64
	cause      string
	err        error
	veto       bool
	vetoReason string
	// deferUntilFresh: a retryable refusal observed against a carried
	// (stale) row must not reschedule until a fresh observation arrives.
	deferUntilFresh bool
	// deferUncharge distinguishes stale admission (load never launched:
	// pop the Phase-4 attempt charge) from a launched refusal observed
	// against a carried row (attempt was charged).
	deferUncharge bool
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
	if pending.done != nil {
		defer close(pending.done)
	}
	defer pending.closeWorkerDone()
	reservationTransferred := false
	defer func() {
		// Kill any orphaned legacy child (attempt timeout while the
		// supervised job still runs) and release the load reservation —
		// unless ownership transferred to the 202 settlement retention
		// goroutine, which alone releases it after settlement.
		l.mu.Lock()
		handle := pending.handle
		reservation := pending.reservation
		l.mu.Unlock()
		if handle != nil {
			handle.kill()
		}
		if !reservationTransferred {
			l.releaseLoadReservation(reservation)
		}
	}()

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
	// Reserve the model atomically with the eligibility check above so no
	// manual or automatic load can overlap this attempt from here on.
	reservation, acquired := l.tryAcquireLoadReservationLocked(modelID, "auto_restart")
	if !acquired {
		l.clearPendingCrashRestartLocked(modelID, pending)
		l.mu.Unlock()
		<-ensure.turn
		return
	}
	pending.reservation = reservation
	pending.workerDone = make(chan struct{})
	reservation.workerDone = pending.workerDone
	reservation.attemptDone = pending.done
	st.attemptTimestamps = append(st.attemptTimestamps, now)
	pending.attemptStamp = now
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
	outcome := l.executeCrashAutoRestartLoad(attemptCtx, modelID, epoch, stopGen, pending)
	<-ensure.turn
	// The worker load settled; free the reservation before outcome
	// handling so a scheduled next attempt (or a waiting manual load) can
	// acquire it — unless the backend still owns an accepted async (202)
	// operation for this model, in which case retention keeps the
	// reservation (and its completion channels) until that operation
	// settles, instead of releasing into a second POST.
	retained := false
	if backend, _ := l.backendForModelLoad(modelID); backend != nil {
		if checker, ok := backend.(interface{ PendingAsyncLoad(string) bool }); ok && checker.PendingAsyncLoad(modelID) {
			handoffGen, handoffExited, handoffDone := pending.expectGen, pending.expectExited, pending.expectDone
			if handoffGen == 0 {
				// No operation was ever admitted (e.g. failed pre-POST
				// readiness): never retain or drain for this attempt.
				// (PendingAsyncLoad was true a moment ago only via the
				// checker; without a slot binding there is no op to join.)
				retained = false
				reservationTransferred = false
				goto retentionDone
			}
			l.wg.Add(1)
			go l.retainReservationUntilAsyncSettled(backend, modelID, pending, epoch, stopGen, handoffGen, handoffExited, handoffDone)
			retained = true
			reservationTransferred = true
		}
	}
retentionDone:
	if !retained {
		l.releaseLoadReservation(pending.reservation)
	}

	// Phase 6: Reconcile outcome under l.mu with strict epoch fencing.
	l.handleCrashAutoRestartOutcome(attemptCtx, modelID, epoch, stopGen, pending, attemptNum, outcome)
}

// retainReservationUntilAsyncSettled holds an attempt's reservation while
// the backend's accepted async operation remains unresolved (ordinary
// caller-context timeouts must not release ownership into a second POST).
// On settlement it corrective-drains if the epoch was superseded, then
// releases the reservation.
func (l *Library) retainReservationUntilAsyncSettled(backend LoadableBackend, modelID string, pending *pendingCrashRestart, epoch, stopGen uint64, expectGen uint64, expectExited, expectDone chan struct{}) {
	defer l.wg.Done()
	defer l.releaseLoadReservation(pending.reservation)
	if expectDone != nil {
		// Select directly on the ORIGINAL operation's done channel,
		// carried from admission: a stale generation (replacement
		// accepted a fresh operation for this model) wakes here via
		// the original done/exited and releases immediately instead
		// of waiting on the replacement's settlement. Never look the
		// current operation up by model ID before this check.
		select {
		case <-expectDone:
		case <-expectExited:
			return
		case <-l.ctx.Done():
			return
		}
	} else {
		settler, ok := backend.(interface {
			WaitModelLoadSettled(ctx context.Context, modelID string) error
		})
		if !ok {
			return
		}
		for {
			if l.ctx.Err() != nil {
				return
			}
			settleCtx, cancel := context.WithTimeout(l.ctx, crashBackendDrainTimeout)
			err := settler.WaitModelLoadSettled(settleCtx, modelID)
			cancel()
			if err == nil {
				break
			}
		}
	}
	l.mu.Lock()
	st := l.crashRestart.models[modelID]
	intentCurrent := st != nil && st.epoch == epoch && st.desiredLoaded
	l.mu.Unlock()
	if !intentCurrent {
		l.drainFencedBackendLoad(backend, modelID, pending.reservation, expectGen, expectExited, expectDone)
	}
}

type postLoadSnapshotState struct {
	available bool
	carried   bool
	hasRow    bool
	state     string
	hasError  bool
	errCode   string
	errDetail string
	shortfall *uint64
	cause     string
}

func (l *Library) readPostLoadSnapshotState(modelID string) postLoadSnapshotState {
	l.mu.Lock()
	defer l.mu.Unlock()
	out := postLoadSnapshotState{
		available: l.current != nil && l.current.Available,
		carried:   l.carriedRows[modelID],
	}
	row := l.rowByIDLocked(modelID)
	if row == nil {
		return out
	}
	out.hasRow = true
	out.state = row.State
	if row.Error != nil {
		out.hasError = true
		out.errCode = row.Error.Code
		out.errDetail = row.Error.Detail
		if row.Error.ShortfallBytes != nil {
			v := *row.Error.ShortfallBytes
			out.shortfall = &v
		}
		out.cause = row.Error.Cause
	}
	return out
}

func (l *Library) executeCrashAutoRestartLoad(
	attemptCtx context.Context,
	modelID string,
	epoch, stopGen uint64,
	pending *pendingCrashRestart,
) crashAttemptOutcome {
	cancelled := func(err error) crashAttemptOutcome {
		return crashAttemptOutcome{code: "CANCELLED", err: err}
	}
	if attemptCtx.Err() != nil {
		return cancelled(attemptCtx.Err())
	}
	fenceLocked := func() bool {
		return attemptCtx.Err() == nil && l.isCrashRestartPendingCurrentLocked(modelID, epoch, stopGen, pending)
	}

	// Pluggable LoadableBackend path (e.g. oMLX). The deadline is a real
	// elapsed deadline for I/O; the injected Library clock is policy time
	// only and must never be compared against time.Until.
	if backend, engine := l.backendForModelLoad(modelID); backend != nil {
		// Final admission under l.mu right before I/O: backend selection
		// (HandlesModel) may have paused while the owning snapshot failed
		// and the row became peer-carried — never launch from it.
		l.mu.Lock()
		fencedOK := fenceLocked()
		admission := crashAdmitVeto
		if fencedOK {
			admission = l.crashLaunchAdmissionLocked(modelID, pending)
		}
		l.mu.Unlock()
		if !fencedOK || admission == crashAdmitVeto {
			return crashAttemptOutcome{code: CodeModelBusy, err: &LocalModelLoadError{Code: CodeModelBusy, ModelID: modelID}}
		}
		if admission == crashAdmitStale {
			return crashAttemptOutcome{code: CodeModelBusy, err: &LocalModelLoadError{Code: CodeModelBusy, ModelID: modelID}, deferUntilFresh: true, deferUncharge: true}
		}
		// The binding slot captures the immutable (gen, exited, done)
		// handle at backend admission inside LoadModel (after ensure),
		// immune to later replacement overwrites.
		bindingSlot := &asyncLoadBindingSlot{}
		boundCtx := context.WithValue(attemptCtx, asyncBindingCtxKey{}, bindingSlot)
		refusal, answered := l.runBackendLoadActionWithOptions(
			boundCtx,
			modelID,
			backend,
			engine,
			time.Now().Add(l.actionTimeout),
			backendLoadOptions{
				autoRestart:       true,
				attemptCtx:        boundCtx,
				fenceLocked:       fenceLocked,
				workerDone:        pending.workerDone,
				workerDoneClose:   pending.closeWorkerDone,
				workerReservation: pending.reservation,
				bindingSlot:       bindingSlot,
			},
		)
		// The worker goroutine owns the reservation through reconciliation:
		// never interpret the outcome (or release the reservation) until it
		// has fully settled, even when the answer channel timed out or the
		// attempt context was cancelled underneath it.
		if pending.workerDone != nil {
			<-pending.workerDone
		}
		if bindingSlot.gen != 0 {
			pending.expectGen = bindingSlot.gen
			pending.expectExited = bindingSlot.exited
			pending.expectDone = bindingSlot.done
		}
		if attemptCtx.Err() != nil {
			return cancelled(attemptCtx.Err())
		}
		if !answered {
			return crashAttemptOutcome{code: CodeLoadTimeout, detail: "timed out waiting for backend load", err: &LocalModelLoadError{Code: CodeLoadTimeout, ModelID: modelID}}
		}
		if refusal != nil {
			// Preserve the backend refusal outcome and classify it AND the
			// refreshed row independently: either veto aborts retries. The
			// row never overwrites the refusal (a stale transient crash row
			// must not resurrect a loads outcome such as insufficient VRAM).
			outcome := crashAttemptOutcome{code: refusal.Code, detail: refusal.Detail, shortfall: refusal.ShortfallBytes, err: &LocalModelLoadError{Code: refusal.Code, ModelID: modelID}}
			if retryable, reason := classifyCrashOutcome(refusal.Code, refusal.Detail, refusal.ShortfallBytes, ""); !retryable {
				outcome.veto = true
				outcome.vetoReason = reason
			}
			if attemptCtx.Err() == nil {
				l.Refresh(attemptCtx)
			}
			l.mu.Lock()
			row := l.rowByIDLocked(modelID)
			rowKind := l.crashFailureKinds[modelID]
			carriedNow := l.carriedRows[modelID]
			l.mu.Unlock()
			if !outcome.veto && carriedNow {
				// Row is stale evidence; defer rescheduling to the next
				// fresh observation instead of vetoing or retrying blind.
				outcome.deferUntilFresh = true
			} else if row != nil && row.State == "failed" && crashErrorVetoesLaunchKind(row.Error, rowKind) {
				outcome.veto = true
				if outcome.vetoReason == "" {
					outcome.vetoReason = "structured_row_veto"
				}
			}
			return outcome
		}
		postLoad := l.readPostLoadSnapshotState(modelID)
		if !postLoad.available || postLoad.carried {
			// LoadModel succeeded, so an unavailable aggregate or peer-carried
			// row indicates the single post-load Refresh hit a transient read
			// failure. Retry a small bounded number of fenced Refreshes while
			// the attempt still owns the reservation so transient blips settle
			// cleanly without burning an attempt or stranding the library.
			retryDelays := []time.Duration{
				50 * time.Millisecond,
				100 * time.Millisecond,
				200 * time.Millisecond,
			}
			for _, wait := range retryDelays {
				l.mu.Lock()
				stillCurrent := fenceLocked()
				l.mu.Unlock()
				if !stillCurrent {
					return cancelled(context.Canceled)
				}
				timer := time.NewTimer(wait)
				select {
				case <-timer.C:
				case <-attemptCtx.Done():
					timer.Stop()
					return cancelled(attemptCtx.Err())
				case <-l.ctx.Done():
					timer.Stop()
					return cancelled(l.ctx.Err())
				}
				l.mu.Lock()
				stillCurrent = fenceLocked()
				l.mu.Unlock()
				if !stillCurrent {
					return cancelled(context.Canceled)
				}
				l.Refresh(attemptCtx)
				if attemptCtx.Err() != nil {
					return cancelled(attemptCtx.Err())
				}
				postLoad = l.readPostLoadSnapshotState(modelID)
				if postLoad.available && !postLoad.carried {
					break
				}
			}
		}
		if !postLoad.available || postLoad.carried {
			return crashAttemptOutcome{
				code:            CodeLoadFailed,
				detail:          "post-load snapshot unavailable after backend restart",
				err:             &LocalModelLoadError{Code: CodeLoadFailed, ModelID: modelID},
				deferUntilFresh: true,
			}
		}
		if postLoad.hasRow && postLoad.state == "loaded" {
			return crashAttemptOutcome{}
		}
		if postLoad.hasRow && postLoad.state == "failed" && postLoad.hasError {
			return crashAttemptOutcome{
				code:      postLoad.errCode,
				detail:    postLoad.errDetail,
				shortfall: postLoad.shortfall,
				cause:     postLoad.cause,
				err:       &LocalModelLoadError{Code: postLoad.errCode, ModelID: modelID},
			}
		}
		return crashAttemptOutcome{code: CodeLoadFailed, detail: "model did not reach loaded state after backend restart", err: &LocalModelLoadError{Code: CodeLoadFailed, ModelID: modelID}}
	}

	// Legacy localmodels tool path.
	tool := l.currentTool()
	if tool == nil || !tool.installed() {
		return crashAttemptOutcome{code: CodeToolNotInstalled, err: &LocalModelLoadError{Code: CodeToolNotInstalled, ModelID: modelID}}
	}

	budget, cancel := context.WithTimeout(attemptCtx, l.ensureLoadTimeout)
	defer cancel()

	handle := &crashAutoRestartJobHandle{done: make(chan struct{})}
	l.mu.Lock()
	if !fenceLocked() {
		l.mu.Unlock()
		return cancelled(context.Canceled)
	}
	switch l.crashLaunchAdmissionLocked(modelID, pending) {
	case crashAdmitStale:
		l.mu.Unlock()
		return crashAttemptOutcome{code: CodeModelBusy, err: &LocalModelLoadError{Code: CodeModelBusy, ModelID: modelID}, deferUntilFresh: true, deferUncharge: true}
	case crashAdmitVeto:
		l.mu.Unlock()
		return crashAttemptOutcome{code: CodeModelBusy, err: &LocalModelLoadError{Code: CodeModelBusy, ModelID: modelID}}
	}
	pending.handle = handle
	since := l.commits
	l.mu.Unlock()
	drainHandle := func() {
		// The supervised child may outlive waitLoaded when the attempt was
		// cancelled; never release ownership while it is still running
		// (bounded: invalidation kills the child, so this is fast).
		select {
		case <-handle.done:
		case <-time.After(crashLegacyHandleDrainTimeout):
		}
	}

	refusal, answered := l.startLoadWithOptions(
		budget,
		Action{Name: ActionLoad, Model: modelID},
		time.Now().Add(l.actionTimeout),
		startLoadOptions{
			skipPreloadRefresh: true,
			autoRestart:        true,
			attemptCtx:         attemptCtx,
			fenceLocked:        fenceLocked,
			autoHandle:         handle,
		},
	)
	if attemptCtx.Err() != nil {
		drainHandle()
		return cancelled(attemptCtx.Err())
	}
	if !answered {
		drainHandle()
		return crashAttemptOutcome{code: CodeLoadTimeout, detail: "timed out waiting for load acceptance", err: &LocalModelLoadError{Code: CodeLoadTimeout, ModelID: modelID}}
	}
	if refusal != nil {
		drainHandle()
		return crashAttemptOutcome{code: refusal.Code, detail: refusal.Detail, shortfall: refusal.ShortfallBytes, err: &LocalModelLoadError{Code: refusal.Code, ModelID: modelID}}
	}

	waitErr := l.waitLoaded(attemptCtx, budget, modelID, since, true)
	drainHandle()
	if waitErr == nil {
		return crashAttemptOutcome{}
	}
	if attemptCtx.Err() != nil || errors.Is(waitErr, errLibraryClosed) {
		return cancelled(waitErr)
	}
	// Carry the job's exact terminal event through waitLoaded: progress ->
	// OUT_OF_MEMORY -> idle must abort as OUT_OF_MEMORY, never degrade to a
	// retryable generic failure from the idle snapshot.
	l.mu.Lock()
	if handle.hasTerminal {
		outcome := crashAttemptOutcome{
			code:      handle.terminalCode,
			detail:    handle.terminalDet,
			shortfall: handle.terminalShort,
			cause:     handle.terminalCause,
			err:       &LocalModelLoadError{Code: handle.terminalCode, ModelID: modelID},
		}
		l.mu.Unlock()
		if outcome.code == "" {
			outcome.code = CodeLoadFailed
			outcome.err = &LocalModelLoadError{Code: CodeLoadFailed, ModelID: modelID}
		}
		return outcome
	}
	code := loadCodeOf(waitErr)
	detail := ""
	var shortfall *uint64
	var cause string
	if row := l.rowByIDLocked(modelID); row != nil && row.Error != nil {
		if code == "" {
			code = row.Error.Code
		}
		detail = row.Error.Detail
		shortfall = row.Error.ShortfallBytes
		cause = row.Error.Cause
	}
	l.mu.Unlock()
	if code == "" {
		code = CodeLoadFailed
	}
	return crashAttemptOutcome{code: code, detail: detail, shortfall: shortfall, cause: cause, err: waitErr}
}

func (l *Library) handleCrashAutoRestartOutcome(
	attemptCtx context.Context,
	modelID string,
	epoch, stopGen uint64,
	pending *pendingCrashRestart,
	attemptNum int,
	outcome crashAttemptOutcome,
) {
	var (
		logs   []crashLogEntry
		launch *crashScheduleDescriptor
	)
	loadErr := outcome.err
	errCode, errDetail := outcome.code, outcome.detail

	l.mu.Lock()
	if attemptCtx.Err() != nil || !l.isCrashRestartPendingCurrentLocked(modelID, epoch, stopGen, pending) {
		l.clearPendingCrashRestartLocked(modelID, pending)
		l.mu.Unlock()
		return
	}
	m := l.crashRestart
	st := m.models[modelID]
	st.pending = nil

	// Success requires error-free completion AND a confirmed settled
	// loaded row, evaluated AFTER permanent vetoes: a preserved refusal
	// veto (e.g. insufficient VRAM) must never be bypassed by a
	// provisional loaded row, and a load publishing "failed" on its settled
	// refresh is a failed attempt, not a success.
	settledRow := l.rowByIDLocked(modelID)
	if settledRow != nil && settledRow.State != "loaded" && loadErr == nil && errCode == "" {
		errCode = CodeLoadFailed
	}
	// Strict success predicate: error-free completion AND confirmed
	// settled loaded AND fresh (non-carried) row. A provisional loaded
	// row with a retryable load error is NOT success.
	succeeded := loadErr == nil && settledRow != nil && settledRow.State == "loaded" && !l.carriedRows[modelID]

	// Revalidate the full current failure and upgrade state before any
	// success or next attempt: the preserved backend refusal outcome, the
	// structured outcome, the settled row's structured veto, and rollback
	// flags all abort immediately.
	var retryable bool
	var reason string
	if outcome.shortfall != nil || outcome.cause != "" {
		retryable, reason = classifyCrashOutcome(errCode, errDetail, outcome.shortfall, outcome.cause)
	} else {
		retryable, reason = classifyCrashRetryOutcomeError(errCode, errDetail)
	}
	veto := !retryable
	if outcome.veto {
		veto = true
		if outcome.vetoReason != "" {
			reason = outcome.vetoReason
		}
	}
	if row := l.rowByIDLocked(modelID); row != nil && row.State == "failed" && !outcome.deferUntilFresh && crashErrorVetoesLaunchKind(row.Error, l.crashFailureKinds[modelID]) {
		veto = true
		reason = "structured_row_veto"
	}
	if notice := l.engineUpgradeNotices[modelID]; notice != nil &&
		(notice.state == engineUpgradeStateRolledBack || notice.state == engineUpgradeStateFailed) {
		veto = true
		reason = "engine_upgrade_rollback"
	}
	if row := l.rowByIDLocked(modelID); row != nil && row.EngineUpdate != nil &&
		(row.EngineUpdate.UpgradeState == engineUpgradeStateRolledBack || row.EngineUpdate.UpgradeState == engineUpgradeStateFailed) {
		veto = true
		reason = "engine_upgrade_rollback"
	}
	if veto {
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

	if outcome.deferUntilFresh && !veto {
		// Stale/carried admission or refusal: do not reschedule until a
		// fresh observation arrives, and do not charge the unlaunched
		// load against the breaker. Desired state is preserved; the next
		// fresh failed Refresh re-derives scheduling.
		if outcome.deferUncharge {
			if n := len(st.attemptTimestamps); n > 0 && st.attemptTimestamps[n-1].Equal(pending.attemptStamp) {
				st.attemptTimestamps = st.attemptTimestamps[:n-1]
			}
		}
		logs = append(logs, crashLogEntry{
			level: slog.LevelInfo,
			msg:   "local_models.crash_autorestart_deferred_fresh",
			attrs: []any{"model", modelID, "attempt", attemptNum},
		})
		l.mu.Unlock()
		emitCrashLogEntries(logs)
		return
	}

	if succeeded {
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
	if l.closed || l.stoppingCount > 0 || l.ctx.Err() != nil || l.crashAutoRestartFencedLocked() {
		l.mu.Unlock()
		return
	}
	if l.current == nil || !l.current.Available {
		// Aggregate unavailable (e.g. only managed backend 503ing): keep
		// sweeping by refreshing while desired managed models exist without
		// an in-flight recovery load, so persistent-failure detection and
		// recovery observation keep progressing instead of exiting early.
		hasDesired := false
		if l.crashRestart != nil {
			for _, st := range l.crashRestart.models {
				if st.desiredLoaded && st.everLoaded && (st.pending == nil || !st.pending.inFlight) {
					hasDesired = true
					break
				}
			}
		}
		l.mu.Unlock()
		if hasDesired {
			l.Refresh(l.ctx)
		}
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
		// Keep probing while the circuit is open (suppressing only new
		// automatic launches) so a model that recovered via a loaded
		// refresh and stayed healthy for the full stability window resets
		// the breaker at the next tick.
		if st := l.crashRestart.models[row.ID]; st != nil && st.pending != nil {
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
				if st := l.crashRestart.models[row.ID]; st != nil && st.desiredLoaded && !l.carriedRows[row.ID] && !l.isUnloadingLocked(row.ID) {
					if cur := l.rowByIDLocked(row.ID); cur != nil && cur.State == "loaded" {
						if st.healthySince.IsZero() {
							st.healthySince = l.now()
						}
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
