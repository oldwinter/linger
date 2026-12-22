package uiruntime

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// HumanTakeoverStatus describes the live state of human-input auto-pause and
// countdown recovery for local Computer Use (desktop + browser).
type HumanTakeoverStatus string

// HumanTakeoverStatus values represent the lifecycle states of human-input
// auto-pause and countdown recovery.
const (
	HumanTakeoverStatusIdle            HumanTakeoverStatus = "idle"
	HumanTakeoverStatusMonitoring      HumanTakeoverStatus = "monitoring"
	HumanTakeoverStatusPausedCountdown HumanTakeoverStatus = "paused_countdown"
	HumanTakeoverStatusPausedManual    HumanTakeoverStatus = "paused_manual"
	HumanTakeoverStatusResuming        HumanTakeoverStatus = "resuming"
)

const (
	// DefaultPointerJitterPx ignores tiny sub-12px mouse micro-jitter so desk
	// vibrations never cause accidental pauses.
	DefaultPointerJitterPx = 12.0
	// DefaultHumanTakeoverResumeDelaySec is the default hands-off auto-resume
	// countdown in seconds (3s).
	DefaultHumanTakeoverResumeDelaySec = 3
	// DefaultSelfInjectTail is the short post-dispatch settle tail applied ONLY
	// to ambiguous-source fallback monitors (such as IOHIDSystem idle polling)
	// that cannot distinguish self-injected events by PID or source magic.
	DefaultSelfInjectTail = 180 * time.Millisecond
	// DefaultMonitorStableDuration is how long a restarted input monitor must
	// remain healthy before resetting its crash-loop backoff counter.
	DefaultMonitorStableDuration = 5 * time.Second
)

var (
	// ErrHumanKeptControl is returned to paused or stopped CUA waiters when the
	// user explicitly stops automation to keep full control of the computer.
	ErrHumanKeptControl = WithErrorCode(
		errors.New("computer control stopped so the user can keep control"),
		"COMPUTER_USER_TOOK_OVER",
	)
	// ErrStalePauseID is returned when a control command references a pause
	// generation that has already ended or been superseded.
	ErrStalePauseID = WithErrorCode(
		errors.New("pause state changed; refresh before acting"),
		"STALE_PAUSE_ID",
	)
	// ErrControlScopeMismatch is returned when a room- or session-scoped control
	// request does not match any active Computer Use operation.
	ErrControlScopeMismatch = WithErrorCode(
		errors.New("control target does not match any active computer operation"),
		"SCOPE_MISMATCH",
	)
	// ErrInvalidControlTarget is returned when a control request omits required
	// scope, room_id, or pause_id fields or mixes mutually exclusive targets.
	ErrInvalidControlTarget = WithErrorCode(
		errors.New("control request is missing required scope or target fields"),
		"INVALID_TARGET",
	)
	// ErrEmptyPrefsPatch is returned when a preference update supplies neither
	// enabled nor resume_delay_seconds.
	ErrEmptyPrefsPatch = WithErrorCode(
		errors.New("at least one preference field must be provided"),
		"INVALID_PREFS",
	)
)

// AllowedResumeDelaySeconds enumerates the supported auto-resume countdown
// presets in seconds. 0 means manual resume only (no automatic countdown).
var AllowedResumeDelaySeconds = []int{0, 2, 3, 5, 10}

// HumanTakeoverOperation identifies one active Computer Use operation owned by
// a specific room and execution run.
type HumanTakeoverOperation struct {
	OperationID string
	RoomID      string
	RunRef      string
	AgentID     string
}

// HumanTakeoverControlTarget scopes a ResumeNow, KeepControl, or StopControl
// command to a specific pause generation, room, or session.
type HumanTakeoverControlTarget struct {
	PauseID   string
	RoomID    string
	SessionID string
	Scope     string // "room" | "device"
}

// HumanTakeoverStopEvent describes the exact immutable snapshot of operations
// terminally stopped by a user StopControl action.
type HumanTakeoverStopEvent struct {
	Scope        string
	RoomID       string
	OperationIDs []string
}

// HumanTakeoverPrefs holds the user's local-only auto-pause configuration.
type HumanTakeoverPrefs struct {
	Enabled            bool `json:"enabled"`
	ResumeDelaySeconds int  `json:"resume_delay_seconds"`
}

// DefaultHumanTakeoverPrefs returns the default configuration (auto-pause ON,
// 3-second hands-off auto-resume).
func DefaultHumanTakeoverPrefs() HumanTakeoverPrefs {
	return HumanTakeoverPrefs{
		Enabled:            true,
		ResumeDelaySeconds: DefaultHumanTakeoverResumeDelaySec,
	}
}

// IsValidResumeDelaySeconds reports whether seconds is one of the allowed
// presets (0 = manual only, 2, 3, 5, 10).
func IsValidResumeDelaySeconds(seconds int) bool {
	return slices.Contains(AllowedResumeDelaySeconds, seconds)
}

// NormalizeHumanTakeoverPrefs clamps invalid delay values back to the default.
func NormalizeHumanTakeoverPrefs(p HumanTakeoverPrefs) HumanTakeoverPrefs {
	if !IsValidResumeDelaySeconds(p.ResumeDelaySeconds) {
		p.ResumeDelaySeconds = DefaultHumanTakeoverResumeDelaySec
	}
	return p
}

// HumanTakeoverPrefsPatch describes a partial update to HumanTakeoverPrefs.
type HumanTakeoverPrefsPatch struct {
	Enabled            *bool `json:"enabled,omitempty"`
	ResumeDelaySeconds *int  `json:"resume_delay_seconds,omitempty"`
}

// HumanTakeoverPrefsStore persists HumanTakeoverPrefs atomically on local disk
// with 0600 permissions and zero network calls.
type HumanTakeoverPrefsStore struct {
	path string
	mu   sync.Mutex
}

// NewHumanTakeoverPrefsStore creates a local JSON preference store at path.
func NewHumanTakeoverPrefsStore(path string) *HumanTakeoverPrefsStore {
	return &HumanTakeoverPrefsStore{path: path}
}

// Load reads persisted preferences from disk, returning defaults when the file
// is missing or corrupted.
func (s *HumanTakeoverPrefsStore) Load() HumanTakeoverPrefs {
	if s == nil || s.path == "" {
		return DefaultHumanTakeoverPrefs()
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	raw, err := os.ReadFile(s.path)
	if err != nil {
		return DefaultHumanTakeoverPrefs()
	}
	var disk struct {
		Version            int   `json:"version"`
		Enabled            *bool `json:"enabled"`
		ResumeDelaySeconds *int  `json:"resume_delay_seconds"`
	}
	if json.Unmarshal(raw, &disk) != nil {
		return DefaultHumanTakeoverPrefs()
	}
	prefs := DefaultHumanTakeoverPrefs()
	if disk.Enabled != nil {
		prefs.Enabled = *disk.Enabled
	}
	if disk.ResumeDelaySeconds != nil {
		prefs.ResumeDelaySeconds = *disk.ResumeDelaySeconds
	}
	return NormalizeHumanTakeoverPrefs(prefs)
}

// Save writes preferences atomically to disk with 0600 permissions.
func (s *HumanTakeoverPrefsStore) Save(prefs HumanTakeoverPrefs) error {
	if s == nil || s.path == "" {
		return nil
	}
	prefs = NormalizeHumanTakeoverPrefs(prefs)
	payload, err := json.MarshalIndent(map[string]any{
		"version":              1,
		"enabled":              prefs.Enabled,
		"resume_delay_seconds": prefs.ResumeDelaySeconds,
	}, "", "  ")
	if err != nil {
		return err
	}
	payload = append(payload, '\n')

	s.mu.Lock()
	defer s.mu.Unlock()
	if err := os.MkdirAll(filepath.Dir(s.path), 0o700); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(filepath.Dir(s.path), "cua-takeover-*.tmp")
	if err != nil {
		return err
	}
	tmpPath := tmp.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmpPath)
		}
	}()
	if err := tmp.Chmod(0o600); err != nil {
		_ = tmp.Close()
		return err
	}
	if _, err := tmp.Write(payload); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	if err := os.Rename(tmpPath, s.path); err != nil {
		return err
	}
	cleanup = false
	return nil
}

// MonotonicTimer abstracts a stoppable monotonic timer for deterministic tests.
type MonotonicTimer interface {
	C() <-chan time.Time
	Stop() bool
	Reset(d time.Duration) bool
}

// MonotonicClock provides monotonic durations (immune to wall-clock/NTP jumps)
// alongside wall timestamps strictly for UI metadata.
type MonotonicClock interface {
	NowMono() time.Duration
	NowWall() time.Time
	NewTimer(d time.Duration) MonotonicTimer
}

type realMonoTimer struct {
	t *time.Timer
}

func (r *realMonoTimer) C() <-chan time.Time        { return r.t.C }
func (r *realMonoTimer) Stop() bool                 { return r.t.Stop() }
func (r *realMonoTimer) Reset(d time.Duration) bool { return r.t.Reset(d) }

type realMonoClock struct {
	origin time.Time
}

func newRealMonoClock() *realMonoClock {
	return &realMonoClock{origin: time.Now()}
}

func (c *realMonoClock) NowMono() time.Duration {
	return time.Since(c.origin)
}

func (c *realMonoClock) NowWall() time.Time {
	return time.Now()
}

func (c *realMonoClock) NewTimer(d time.Duration) MonotonicTimer {
	if d < 0 {
		d = 0
	}
	return &realMonoTimer{t: time.NewTimer(d)}
}

// HumanTakeoverSnapshot is the UI-safe state published over SSE and HTTP.
// It contains zero keystroke content, coordinates, or window titles.
type HumanTakeoverSnapshot struct {
	DaemonInstanceID       string              `json:"daemon_instance_id,omitempty"`
	StateSeq               uint64              `json:"state_seq"`
	PauseID                string              `json:"pause_id,omitempty"`
	Status                 HumanTakeoverStatus `json:"status"`
	Paused                 bool                `json:"paused"`
	ManualHold             bool                `json:"manual_hold"`
	RemainingMs            int64               `json:"remaining_ms"`
	ResumeDelayMs          int64               `json:"resume_delay_ms"`
	LastInputKind          InputKind           `json:"last_input_kind,omitempty"`
	ActiveOperations       int                 `json:"active_operations"`
	ActiveRoomIDs          []string            `json:"active_room_ids,omitempty"`
	PausedRoomIDs          []string            `json:"paused_room_ids,omitempty"`
	RoomPauseIDs           map[string]string   `json:"room_pause_ids,omitempty"`
	ActiveOperationIDs     []string            `json:"active_operation_ids,omitempty"`
	ListenerHealth         MonitorHealth       `json:"listener_health,omitempty"`
	ListenerDegraded       bool                `json:"listener_degraded,omitempty"`
	ListenerDegradedReason string              `json:"listener_degraded_reason,omitempty"`
	PausedAt               string              `json:"paused_at,omitempty"`
	UpdatedAt              string              `json:"updated_at"`
}

// HumanTakeoverOptions configures a HumanTakeoverController.
type HumanTakeoverOptions struct {
	DaemonInstanceID      string
	Store                 *HumanTakeoverPrefsStore
	Monitor               InputMonitor
	Clock                 MonotonicClock
	PointerJitterPx       float64
	CountdownTickInterval time.Duration
	MonitorRestartBackoff []time.Duration
	MonitorStableDuration time.Duration
	OnStopControl         func()
	OnStopControlTarget   func(HumanTakeoverStopEvent)
}

type activeOpLease struct {
	opID             string
	meta             HumanTakeoverOperation
	epoch            uint64
	stopped          bool
	stopCh           chan struct{}
	status           HumanTakeoverStatus
	pauseID          string
	pausedAtWall     time.Time
	resumeAtMono     time.Duration
	resumeCh         chan struct{}
	pauseSigCh       chan struct{}
	requiredFreshRev uint64
	observedTargets  map[string]uint64
}

func (l *activeOpLease) isPaused() bool {
	return l != nil && !l.stopped && (l.status == HumanTakeoverStatusPausedCountdown || l.status == HumanTakeoverStatusPausedManual)
}

// HumanTakeoverController coordinates passive physical mouse/keyboard input
// detection, immediate CUA auto-pause, monotonic countdown auto-resume,
// persistent per-operation/per-target fresh-observation enforcement, and
// explicit user ResumeNow / KeepControl / StopControl actions.
type HumanTakeoverController struct {
	daemonInstanceID      string
	store                 *HumanTakeoverPrefsStore
	monitor               InputMonitor
	clock                 MonotonicClock
	jitterPx              float64
	tickInterval          time.Duration
	monitorRestartBackoff []time.Duration
	monitorStableDuration time.Duration
	onStopControl         func()
	onStopControlTarget   func(HumanTakeoverStopEvent)

	// prefsMu serializes UpdatePrefs read -> merge -> persist -> apply.
	// Lock order: prefsMu -> mu (never reversed).
	prefsMu sync.Mutex

	mu                     sync.Mutex
	closed                 bool
	prefs                  HumanTakeoverPrefs
	status                 HumanTakeoverStatus
	stateSeq               uint64
	pauseSeq               uint64
	pauseID                string
	currentEpoch           uint64
	stoppedEpoch           uint64
	nextAnonOpSeq          uint64
	activeOpMap            map[string]*activeOpLease
	activeOps              int // count of unstopped active leases
	pausedAtWall           time.Time
	resumeAtMono           time.Duration
	updatedAtWall          time.Time
	lastInputKind          InputKind
	hasPointerAnchor       bool
	anchorX                float64
	anchorY                float64
	selfPIDs               map[int]int
	selfInjectInFlight     int
	selfInjectUntilMono    time.Duration
	listenerHealth         MonitorHealth
	listenerDegraded       bool
	listenerDegradedReason string
	anonRequiredFreshRev   uint64
	anonObservedTargets    map[string]uint64

	// Monitor actor fields (serialized inside monitorActorLoop; never hold mu
	// across monitor.Start / monitor.Stop).
	monitorRunning               bool
	monitorStopping              bool
	monitorActorRunning          bool
	monitorActorDone             chan struct{}
	monitorWakeCh                chan struct{}
	monitorRetryCh               chan struct{}
	monitorWaiters               []chan struct{}
	monitorReadyCh               chan struct{}
	monitorStartedMono           time.Duration
	monitorRestartAttempts       int
	monitorRestartExhausted      bool
	monitorRestartBackoffPending bool
	monitorFatalGen              uint64
	monitorGen                   atomic.Uint64

	// Single O(1) countdown goroutine fields.
	countdownRunning bool
	countdownWake    chan struct{}
	countdownDone    chan struct{}

	// Coalescing async subscriber notifier so OS input callbacks never block
	// on Open Kitchen locks or disk I/O.
	closeCh         chan struct{}
	notifyWakeCh    chan struct{}
	notifyRunning   bool
	notifyDone      chan struct{}
	notifyPending   bool
	nextSubID       uint64
	subscribers     map[uint64]func(HumanTakeoverSnapshot)
	resumeCh        chan struct{}
	pauseSigCh      chan struct{}
	revision        atomic.Uint64
	freshObsPending atomic.Bool
	waiters         atomic.Int32
}

// NewHumanTakeoverController constructs a HumanTakeoverController with
// persisted local preferences (defaulting to enabled=true, 3s auto-resume).
func NewHumanTakeoverController(opts HumanTakeoverOptions) *HumanTakeoverController {
	clk := opts.Clock
	if clk == nil {
		clk = newRealMonoClock()
	}
	jitter := opts.PointerJitterPx
	if jitter <= 0 {
		jitter = DefaultPointerJitterPx
	}
	tick := opts.CountdownTickInterval
	if tick == 0 {
		tick = 250 * time.Millisecond
	}
	backoff := opts.MonitorRestartBackoff
	if len(backoff) == 0 {
		backoff = []time.Duration{250 * time.Millisecond, 1 * time.Second, 4 * time.Second}
	}
	stableDur := opts.MonitorStableDuration
	if stableDur <= 0 {
		stableDur = DefaultMonitorStableDuration
	}
	instanceID := strings.TrimSpace(opts.DaemonInstanceID)
	if instanceID == "" {
		instanceID = "ht-" + rand.Text()
	}
	prefs := DefaultHumanTakeoverPrefs()
	if opts.Store != nil {
		prefs = opts.Store.Load()
	}
	c := &HumanTakeoverController{
		daemonInstanceID:      instanceID,
		store:                 opts.Store,
		monitor:               opts.Monitor,
		clock:                 clk,
		jitterPx:              jitter,
		tickInterval:          tick,
		monitorRestartBackoff: backoff,
		monitorStableDuration: stableDur,
		onStopControl:         opts.OnStopControl,
		onStopControlTarget:   opts.OnStopControlTarget,
		prefs:                 prefs,
		status:                HumanTakeoverStatusIdle,
		currentEpoch:          1,
		activeOpMap:           map[string]*activeOpLease{},
		anonObservedTargets:   map[string]uint64{},
		updatedAtWall:         clk.NowWall(),
		selfPIDs:              map[int]int{},
		listenerHealth:        MonitorHealthIdle,
		monitorWakeCh:         make(chan struct{}, 1),
		monitorRetryCh:        make(chan struct{}, 1),
		countdownWake:         make(chan struct{}, 1),
		closeCh:               make(chan struct{}),
		notifyWakeCh:          make(chan struct{}, 1),
		subscribers:           map[uint64]func(HumanTakeoverSnapshot){},
		pauseSigCh:            make(chan struct{}),
	}
	if c.monitor == nil {
		c.monitor = newPlatformInputMonitor(c.isSelfPID)
	}
	return c
}

// DaemonInstanceID returns this controller's unique process instance ID.
func (c *HumanTakeoverController) DaemonInstanceID() string {
	if c == nil {
		return ""
	}
	return c.daemonInstanceID
}

// Prefs returns the current auto-pause configuration.
func (c *HumanTakeoverController) Prefs() HumanTakeoverPrefs {
	if c == nil {
		return DefaultHumanTakeoverPrefs()
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.prefs
}

func (c *HumanTakeoverController) ensureMonitorReadyOpenLocked() {
	if c.monitorReadyCh == nil {
		c.monitorReadyCh = make(chan struct{})
	}
}

func (c *HumanTakeoverController) closeMonitorReadyLocked() {
	if c.monitorReadyCh != nil {
		close(c.monitorReadyCh)
		c.monitorReadyCh = nil
	}
}

func (c *HumanTakeoverController) isMonitorPendingStartLocked() bool {
	if c.closed || c.monitor == nil || !c.prefs.Enabled || c.activeOps <= 0 {
		return false
	}
	if c.monitorStopping {
		return true
	}
	return !c.monitorRunning && !c.monitorRestartExhausted && !c.monitorRestartBackoffPending
}

func (c *HumanTakeoverController) recomputeAggregateStatusLocked() chan struct{} {
	var anyPaused bool
	var anyCountdown bool
	var earliestResume time.Duration
	var latestPauseID string
	var latestPausedAt time.Time

	for _, lease := range c.activeOpMap {
		if lease.stopped {
			continue
		}
		if lease.isPaused() {
			anyPaused = true
			if lease.pauseID != "" && (latestPauseID == "" || lease.pausedAtWall.After(latestPausedAt) || (lease.pausedAtWall.Equal(latestPausedAt) && lease.pauseID > latestPauseID)) {
				latestPauseID = lease.pauseID
				latestPausedAt = lease.pausedAtWall
			}
			if lease.status == HumanTakeoverStatusPausedCountdown {
				if !anyCountdown || lease.resumeAtMono < earliestResume {
					earliestResume = lease.resumeAtMono
				}
				anyCountdown = true
			}
		}
	}

	var globalResumeToClose chan struct{}
	if anyPaused {
		if anyCountdown {
			c.status = HumanTakeoverStatusPausedCountdown
			c.resumeAtMono = earliestResume
		} else {
			c.status = HumanTakeoverStatusPausedManual
			c.resumeAtMono = 0
		}
		c.pauseID = latestPauseID
		c.pausedAtWall = latestPausedAt
		if c.resumeCh == nil {
			c.resumeCh = make(chan struct{})
		}
	} else {
		c.status = c.activeStatusLocked()
		c.pauseID = ""
		c.pausedAtWall = time.Time{}
		c.resumeAtMono = 0
		if c.resumeCh != nil {
			globalResumeToClose = c.resumeCh
			c.resumeCh = nil
		}
		if c.pauseSigCh == nil {
			c.pauseSigCh = make(chan struct{})
		}
	}
	return globalResumeToClose
}

// UpdatePrefs validates, serializes, persists locally, and applies preference
// changes live. Empty patches are rejected and unchanged delay values do not
// reset an active countdown.
func (c *HumanTakeoverController) UpdatePrefs(patch HumanTakeoverPrefsPatch) (HumanTakeoverPrefs, error) {
	if c == nil {
		return DefaultHumanTakeoverPrefs(), nil
	}
	if patch.Enabled == nil && patch.ResumeDelaySeconds == nil {
		return c.Prefs(), ErrEmptyPrefsPatch
	}
	if patch.ResumeDelaySeconds != nil && !IsValidResumeDelaySeconds(*patch.ResumeDelaySeconds) {
		return c.Prefs(), errors.New("unsupported resume_delay_seconds; allowed values are 0, 2, 3, 5, 10")
	}

	c.prefsMu.Lock()
	defer c.prefsMu.Unlock()

	c.mu.Lock()
	if c.closed {
		p := c.prefs
		c.mu.Unlock()
		return p, ErrClosed
	}
	prev := c.prefs
	next := prev
	if patch.Enabled != nil {
		next.Enabled = *patch.Enabled
	}
	if patch.ResumeDelaySeconds != nil {
		next.ResumeDelaySeconds = *patch.ResumeDelaySeconds
	}
	next = NormalizeHumanTakeoverPrefs(next)
	c.mu.Unlock()

	if c.store != nil {
		if err := c.store.Save(next); err != nil {
			return c.Prefs(), err
		}
	}

	var wakeCountdown bool
	var needMonitorSync bool
	var toClose []chan struct{}

	c.mu.Lock()
	if c.closed {
		p := c.prefs
		c.mu.Unlock()
		return p, ErrClosed
	}
	c.prefs = next
	nowMono := c.clock.NowMono()
	c.updatedAtWall = c.clock.NowWall()
	c.stateSeq++

	if !next.Enabled {
		c.monitorRestartAttempts = 0
		c.monitorRestartExhausted = false
		c.monitorRestartBackoffPending = false
		c.closeMonitorReadyLocked()
		needMonitorSync = true
		var pausedLeases []*activeOpLease
		for _, lease := range c.activeOpMap {
			if lease.isPaused() {
				pausedLeases = append(pausedLeases, lease)
			} else if !lease.stopped {
				lease.status = HumanTakeoverStatusIdle
			}
		}
		if len(pausedLeases) > 0 {
			toClose = append(toClose, c.resumeLeasesLocked(pausedLeases)...)
			wakeCountdown = true
		} else if ch := c.recomputeAggregateStatusLocked(); ch != nil {
			toClose = append(toClose, ch)
		}
	} else {
		if !prev.Enabled {
			c.monitorRestartAttempts = 0
			c.monitorRestartExhausted = false
			c.monitorRestartBackoffPending = false
		}
		if c.activeOps > 0 {
			needMonitorSync = true
			for _, lease := range c.activeOpMap {
				if !lease.stopped && lease.status == HumanTakeoverStatusIdle {
					lease.status = HumanTakeoverStatusMonitoring
				}
			}
			if !c.monitorRunning {
				c.ensureMonitorReadyOpenLocked()
			}
		}
		// Only adjust active countdowns when ResumeDelaySeconds actually changed.
		if next.ResumeDelaySeconds != prev.ResumeDelaySeconds {
			for _, lease := range c.activeOpMap {
				if lease.stopped || lease.status != HumanTakeoverStatusPausedCountdown {
					continue
				}
				if next.ResumeDelaySeconds == 0 {
					lease.status = HumanTakeoverStatusPausedManual
					lease.resumeAtMono = 0
				} else {
					lease.resumeAtMono = nowMono + time.Duration(next.ResumeDelaySeconds)*time.Second
				}
				wakeCountdown = true
			}
		}
		if ch := c.recomputeAggregateStatusLocked(); ch != nil {
			toClose = append(toClose, ch)
		}
	}
	c.enqueueNotifyLocked()
	c.mu.Unlock()

	for _, ch := range toClose {
		close(ch)
	}
	if wakeCountdown {
		c.signalCountdownWake()
	}
	if needMonitorSync {
		c.syncMonitor(!next.Enabled)
	}
	return next, nil
}

// AcquireOperation marks one anonymous Computer Use operation as active.
func (c *HumanTakeoverController) AcquireOperation() func() {
	_, release := c.AcquireOperationWithMeta(HumanTakeoverOperation{})
	return release
}

// AcquireOperationWithMeta binds one Computer Use operation (with room/run/agent
// ownership metadata) to the controller lifetime, lazily starting OS physical
// input monitoring on 0 -> 1 and stopping it cleanly on 1 -> 0. Each newly
// registered task starts completely clean and never inherits pause state,
// pauseId, or fresh-observation requirements from completed unrelated tasks.
func (c *HumanTakeoverController) AcquireOperationWithMeta(meta HumanTakeoverOperation) (string, func()) {
	if c == nil {
		return "", func() {}
	}
	var shouldSyncMonitor bool
	var waitMonitor bool

	c.mu.Lock()
	if c.closed {
		c.mu.Unlock()
		return "", func() {}
	}
	opID := strings.TrimSpace(meta.OperationID)
	if opID == "" {
		c.nextAnonOpSeq++
		opID = "op-anon-" + strconv.FormatUint(c.nextAnonOpSeq, 10)
	}
	meta.OperationID = opID
	if existing, exists := c.activeOpMap[opID]; exists && !existing.stopped {
		// Re-entrant acquire for the same active operation ID: return no-op
		// release so the primary owner still governs the operation's full lifetime.
		existing.meta = mergeOpMeta(existing.meta, meta)
		c.mu.Unlock()
		return opID, func() {}
	}
	wasZero := c.activeOps == 0
	initialStatus := HumanTakeoverStatusIdle
	if c.prefs.Enabled {
		initialStatus = HumanTakeoverStatusMonitoring
	}
	lease := &activeOpLease{
		opID:            opID,
		meta:            meta,
		epoch:           c.currentEpoch,
		stopCh:          make(chan struct{}),
		status:          initialStatus,
		pauseSigCh:      make(chan struct{}),
		observedTargets: map[string]uint64{},
	}
	c.activeOpMap[opID] = lease
	c.activeOps++
	if wasZero {
		c.hasPointerAnchor = false
		c.monitorRestartAttempts = 0
		c.monitorRestartExhausted = false
		c.monitorRestartBackoffPending = false
		c.anonRequiredFreshRev = 0
		clear(c.anonObservedTargets)
		c.freshObsPending.Store(false)
		if c.prefs.Enabled {
			if !c.monitorRunning || c.monitorStopping {
				c.ensureMonitorReadyOpenLocked()
				c.listenerHealth = MonitorHealthUnavailable
				c.listenerDegraded = true
				c.listenerDegradedReason = "monitor_starting"
			}
			shouldSyncMonitor = true
			// Wait synchronously for Start() when no Stop() is currently in
			// progress; when Stop() is still running, return without deadlocking
			// while keeping monitorReadyCh open so WaitIfPausedFor refuses to
			// execute actions until the new monitor generation is actually ready.
			waitMonitor = !c.monitorStopping
		}
	}
	c.recomputeAggregateStatusLocked()
	c.updatedAtWall = c.clock.NowWall()
	c.stateSeq++
	c.enqueueNotifyLocked()
	c.mu.Unlock()

	if shouldSyncMonitor {
		c.syncMonitor(waitMonitor)
	}

	var once sync.Once
	return opID, func() {
		once.Do(func() {
			c.releaseOperation(opID)
		})
	}
}

func mergeOpMeta(prev, next HumanTakeoverOperation) HumanTakeoverOperation {
	if prev.RoomID == "" {
		prev.RoomID = next.RoomID
	}
	if prev.RunRef == "" {
		prev.RunRef = next.RunRef
	}
	if prev.AgentID == "" {
		prev.AgentID = next.AgentID
	}
	return prev
}

func (c *HumanTakeoverController) releaseOperation(opID string) {
	var needMonitorStop bool
	var wakeCountdown bool
	var toClose []chan struct{}
	var countdownDone chan struct{}

	c.mu.Lock()
	lease, exists := c.activeOpMap[opID]
	if !exists {
		c.mu.Unlock()
		return
	}
	delete(c.activeOpMap, opID)
	if lease.resumeCh != nil {
		toClose = append(toClose, lease.resumeCh)
		lease.resumeCh = nil
	}
	if !lease.stopped && c.activeOps > 0 {
		c.activeOps--
	}
	if c.activeOps == 0 {
		needMonitorStop = true
		c.lastInputKind = ""
		c.hasPointerAnchor = false
		c.anonRequiredFreshRev = 0
		clear(c.anonObservedTargets)
		c.freshObsPending.Store(false)
		c.closeMonitorReadyLocked()
		wakeCountdown = true
		countdownDone = c.countdownDone
	}
	if ch := c.recomputeAggregateStatusLocked(); ch != nil {
		toClose = append(toClose, ch)
	}
	c.updatedAtWall = c.clock.NowWall()
	c.stateSeq++
	c.enqueueNotifyLocked()
	c.mu.Unlock()

	for _, ch := range toClose {
		close(ch)
	}
	if wakeCountdown {
		c.signalCountdownWake()
	}
	if needMonitorStop {
		c.syncMonitor(true)
	}
	if countdownDone != nil {
		<-countdownDone
	}
}

func (c *HumanTakeoverController) syncMonitor(wait bool) {
	if c.monitor == nil {
		return
	}
	var done chan struct{}
	c.mu.Lock()
	if !c.monitorActorRunning {
		if c.closed && !c.monitorRunning {
			c.mu.Unlock()
			return
		}
		c.monitorActorRunning = true
		c.monitorActorDone = make(chan struct{})
		go c.monitorActorLoop(c.monitorActorDone)
	}
	if wait {
		done = make(chan struct{})
		c.monitorWaiters = append(c.monitorWaiters, done)
	}
	select {
	case c.monitorWakeCh <- struct{}{}:
	default:
	}
	c.mu.Unlock()

	if done != nil {
		select {
		case <-done:
		case <-c.closeCh:
		}
	}
}

func (c *HumanTakeoverController) monitorActorLoop(actorDone chan struct{}) {
	defer close(actorDone)
	for {
		c.mu.Lock()
		waiters := c.monitorWaiters
		c.monitorWaiters = nil
		wantRun := !c.closed && c.activeOps > 0 && c.prefs.Enabled && !c.monitorRestartExhausted && !c.monitorRestartBackoffPending
		running := c.monitorRunning
		c.mu.Unlock()

		if wantRun && !running {
			c.startMonitorInActor()
		} else if !wantRun && running {
			c.stopMonitorInActor()
		}

		c.mu.Lock()
		wantRunNow := !c.closed && c.activeOps > 0 && c.prefs.Enabled && !c.monitorRestartExhausted && !c.monitorRestartBackoffPending
		runningNow := c.monitorRunning
		if wantRunNow != runningNow {
			// Desired state flipped while Start/Stop was running (e.g. new
			// operation arrived while old monitor was stopping). Reconcile
			// before releasing waiters so callers never observe a half-stopped
			// monitor while activeOps > 0.
			c.monitorWaiters = append(waiters, c.monitorWaiters...)
			c.mu.Unlock()
			continue
		}
		// Drain and wake ALL waiters (both pre-transition and those that
		// arrived while Start/Stop was running) before sleeping or exiting so
		// Close() never orphans any blocked releaseOperation waiter.
		waiters = append(waiters, c.monitorWaiters...)
		c.monitorWaiters = nil
		for _, w := range waiters {
			close(w)
		}
		if c.closed && !runningNow {
			c.closeMonitorReadyLocked()
			c.monitorActorRunning = false
			c.mu.Unlock()
			return
		}
		c.mu.Unlock()

		select {
		case <-c.monitorWakeCh:
		case <-c.monitorRetryCh:
		}
	}
}

func (c *HumanTakeoverController) startMonitorInActor() {
	if c.monitor == nil {
		return
	}
	gen := c.monitorGen.Add(1)
	onSignal := func(sig InputSignal) {
		if c.monitorGen.Load() != gen {
			return
		}
		c.HandleSignal(sig)
	}
	onHealth := func(ev MonitorStatusEvent) {
		c.handleMonitorHealth(gen, ev)
	}

	var health MonitorStatusEvent
	var err error
	if hm, ok := c.monitor.(HealthAwareInputMonitor); ok {
		health, err = hm.StartWithHealth(onSignal, onHealth)
	} else {
		var degraded bool
		degraded, err = c.monitor.Start(onSignal)
		if err != nil {
			health = MonitorStatusEvent{Health: MonitorHealthUnavailable, Reason: "start_error"}
		} else if degraded {
			health = MonitorStatusEvent{Health: MonitorHealthUnavailable, Reason: "degraded"}
		} else {
			health = MonitorStatusEvent{Health: MonitorHealthActive}
		}
	}

	var scheduleRetry time.Duration
	c.mu.Lock()
	if c.monitorFatalGen == gen {
		// A fatal health event arrived synchronously/concurrently BEFORE
		// StartWithHealth returned (e.g. helper printed ready and exited
		// immediately). Preserve the fatal state and any scheduled backoff
		// retry instead of falsely marking the dead monitor as active.
		c.monitorRunning = false
		c.closeMonitorReadyLocked()
	} else if err != nil || health.Health == MonitorHealthUnavailable {
		c.monitorRunning = false
		c.listenerHealth = MonitorHealthUnavailable
		c.listenerDegraded = true
		c.listenerDegradedReason = health.Reason
		if c.listenerDegradedReason == "" {
			c.listenerDegradedReason = "unavailable"
		}
		if c.monitorRestartAttempts > 0 && c.monitorRestartAttempts < len(c.monitorRestartBackoff) && !c.closed && c.activeOps > 0 && c.prefs.Enabled {
			scheduleRetry = c.monitorRestartBackoff[c.monitorRestartAttempts]
			c.monitorRestartAttempts++
			c.monitorRestartBackoffPending = true
		} else {
			c.monitorRestartExhausted = true
		}
		c.closeMonitorReadyLocked()
	} else {
		c.monitorRunning = true
		c.monitorStartedMono = c.clock.NowMono()
		c.monitorRestartExhausted = false
		c.listenerHealth = health.Health
		c.listenerDegraded = health.Health == MonitorHealthDegraded
		c.listenerDegradedReason = health.Reason
		c.closeMonitorReadyLocked()
	}
	c.stateSeq++
	c.enqueueNotifyLocked()
	c.mu.Unlock()

	if scheduleRetry > 0 {
		c.scheduleMonitorRetry(gen, scheduleRetry)
	}
}

func (c *HumanTakeoverController) stopMonitorInActor() {
	if c.monitor == nil {
		return
	}
	// Advance monitorGen first so any in-flight native callbacks from the
	// stopping monitor are discarded immediately, and NEVER keep advertising
	// MonitorHealthActive while Stop() is blocking.
	c.monitorGen.Add(1)
	c.mu.Lock()
	c.monitorStopping = true
	c.monitorRunning = false
	if c.activeOps > 0 && c.prefs.Enabled && !c.closed {
		c.ensureMonitorReadyOpenLocked()
		c.listenerHealth = MonitorHealthUnavailable
		c.listenerDegraded = true
		c.listenerDegradedReason = "monitor_starting"
	} else {
		c.listenerHealth = MonitorHealthIdle
		c.listenerDegraded = false
		c.listenerDegradedReason = ""
	}
	c.stateSeq++
	c.enqueueNotifyLocked()
	c.mu.Unlock()

	c.monitor.Stop()

	c.mu.Lock()
	c.monitorStopping = false
	c.monitorRunning = false
	c.hasPointerAnchor = false
	if c.activeOps == 0 || !c.prefs.Enabled || c.closed {
		c.listenerHealth = MonitorHealthIdle
		c.listenerDegraded = false
		c.listenerDegradedReason = ""
		c.closeMonitorReadyLocked()
	}
	c.stateSeq++
	c.enqueueNotifyLocked()
	c.mu.Unlock()
}

func (c *HumanTakeoverController) scheduleMonitorRetry(gen uint64, delay time.Duration) {
	go func() {
		tm := c.clock.NewTimer(delay)
		defer tm.Stop()
		select {
		case <-c.closeCh:
			return
		case <-tm.C():
			c.mu.Lock()
			if c.closed || c.monitorGen.Load() != gen {
				c.mu.Unlock()
				return
			}
			c.monitorRestartBackoffPending = false
			c.mu.Unlock()
			select {
			case c.monitorRetryCh <- struct{}{}:
			default:
			}
		}
	}()
}

func (c *HumanTakeoverController) handleMonitorHealth(gen uint64, ev MonitorStatusEvent) {
	if c.monitorGen.Load() != gen {
		return
	}
	var scheduleRetry time.Duration

	c.mu.Lock()
	if c.closed || c.monitorGen.Load() != gen {
		c.mu.Unlock()
		return
	}
	c.listenerHealth = ev.Health
	c.listenerDegraded = ev.Health == MonitorHealthDegraded || ev.Health == MonitorHealthUnavailable
	c.listenerDegradedReason = ev.Reason
	if ev.Fatal {
		c.monitorFatalGen = gen
		c.monitorRunning = false
		if c.activeOps > 0 && c.prefs.Enabled {
			// Reset backoff attempts ONLY if the monitor ran stably for at
			// least monitorStableDuration; rapid ready->exit crash loops hit
			// the backoff cap and stay explicitly unavailable.
			if c.monitorStartedMono > 0 && c.clock.NowMono()-c.monitorStartedMono >= c.monitorStableDuration {
				c.monitorRestartAttempts = 0
			}
			if c.monitorRestartAttempts < len(c.monitorRestartBackoff) {
				scheduleRetry = c.monitorRestartBackoff[c.monitorRestartAttempts]
				c.monitorRestartAttempts++
				c.monitorRestartBackoffPending = true
			} else {
				c.monitorRestartExhausted = true
			}
		}
		c.closeMonitorReadyLocked()
	}
	c.updatedAtWall = c.clock.NowWall()
	c.stateSeq++
	c.enqueueNotifyLocked()
	c.mu.Unlock()

	if scheduleRetry > 0 {
		c.scheduleMonitorRetry(gen, scheduleRetry)
	}
}

// RegisterSelfPID adds a helper/driver PID (e.g. cua-driver) whose synthetic
// OS events must be ignored. Calls are reference-counted.
func (c *HumanTakeoverController) RegisterSelfPID(pid int) {
	if c == nil || pid <= 0 {
		return
	}
	c.mu.Lock()
	c.selfPIDs[pid]++
	c.mu.Unlock()
}

// UnregisterSelfPID releases a prior RegisterSelfPID reference.
func (c *HumanTakeoverController) UnregisterSelfPID(pid int) {
	if c == nil || pid <= 0 {
		return
	}
	c.mu.Lock()
	if count := c.selfPIDs[pid]; count <= 1 {
		delete(c.selfPIDs, pid)
	} else {
		c.selfPIDs[pid] = count - 1
	}
	c.mu.Unlock()
}

func (c *HumanTakeoverController) isSelfPID(pid int) bool {
	if c == nil || pid <= 0 {
		return false
	}
	c.mu.Lock()
	ok := c.selfPIDs[pid] > 0
	c.mu.Unlock()
	return ok
}

// BeginSelfInjection marks the narrow window around a CUA driver dispatch so
// ambiguous-source fallback monitors (like IOHIDSystem idle polling, which
// lack PID/source metadata) avoid false self-pauses. Verified physical input
// signals (AmbiguousSource == false) are NEVER suppressed by this window.
func (c *HumanTakeoverController) BeginSelfInjection(tail time.Duration) func() {
	if c == nil {
		return func() {}
	}
	if tail < 0 {
		tail = 0
	}
	c.mu.Lock()
	c.selfInjectInFlight++
	c.mu.Unlock()

	var once sync.Once
	return func() {
		once.Do(func() {
			c.mu.Lock()
			if c.selfInjectInFlight > 0 {
				c.selfInjectInFlight--
			}
			until := c.clock.NowMono() + tail
			if until > c.selfInjectUntilMono {
				c.selfInjectUntilMono = until
			}
			c.mu.Unlock()
		})
	}
}

// HandleSignal processes one non-content physical input presence signal.
// Self-injected events and sub-threshold pointer micro-jitter are discarded;
// real physical human input immediately pauses active CUA operations and
// arms/resets the monotonic countdown timer without ever blocking on downstream
// locks or I/O.
func (c *HumanTakeoverController) HandleSignal(sig InputSignal) {
	if c == nil {
		return
	}
	if sig.SelfInjected || sig.SourceUserData == SelfInjectMagic {
		return
	}
	switch sig.Kind {
	case InputKindPointer, InputKindKeyboard, InputKindScroll:
	default:
		return
	}

	var startCountdown bool
	var wakeCountdown bool
	var pauseSigsToClose []chan struct{}

	c.mu.Lock()
	if c.closed || !c.prefs.Enabled || c.activeOps <= 0 {
		c.mu.Unlock()
		return
	}
	if sig.SourcePID > 0 && c.selfPIDs[sig.SourcePID] > 0 {
		c.mu.Unlock()
		return
	}
	// Initial cursor anchor establishes baseline coordinates without pausing.
	if sig.IsAnchor {
		if sig.HasCoords && !math.IsNaN(sig.X) && !math.IsInf(sig.X, 0) && !math.IsNaN(sig.Y) && !math.IsInf(sig.Y, 0) {
			c.hasPointerAnchor = true
			c.anchorX = sig.X
			c.anchorY = sig.Y
		}
		c.mu.Unlock()
		return
	}
	nowMono := c.clock.NowMono()
	// ONLY suppress ambiguous-source fallback signals (e.g. HIDIdleTime polling)
	// during the narrow self-injection window; real physical OS events with
	// non-self provenance are NEVER swallowed.
	if sig.AmbiguousSource && (c.selfInjectInFlight > 0 || (c.selfInjectUntilMono > 0 && nowMono <= c.selfInjectUntilMono)) {
		c.mu.Unlock()
		return
	}

	// Micro-jitter suppression for bare pointer moves (clicks, scroll, and
	// keyboard presence always trigger immediately).
	if sig.Kind == InputKindPointer && !sig.Click && sig.HasCoords {
		if math.IsNaN(sig.X) || math.IsInf(sig.X, 0) || math.IsNaN(sig.Y) || math.IsInf(sig.Y, 0) {
			c.mu.Unlock()
			return
		}
		if !c.hasPointerAnchor {
			c.hasPointerAnchor = true
			c.anchorX = sig.X
			c.anchorY = sig.Y
			c.mu.Unlock()
			return
		}
		dist := math.Hypot(sig.X-c.anchorX, sig.Y-c.anchorY)
		if dist < c.jitterPx {
			c.mu.Unlock()
			return
		}
		c.anchorX = sig.X
		c.anchorY = sig.Y
	} else if sig.Kind == InputKindPointer && sig.HasCoords && !math.IsNaN(sig.X) && !math.IsNaN(sig.Y) {
		c.hasPointerAnchor = true
		c.anchorX = sig.X
		c.anchorY = sig.Y
	}

	nowWall := c.clock.NowWall()
	c.lastInputKind = sig.Kind
	c.updatedAtWall = nowWall

	var wavePauseID string
	anyCountdown := false
	for _, lease := range c.activeOpMap {
		if lease.stopped {
			continue
		}
		if !lease.isPaused() {
			if wavePauseID == "" {
				c.pauseSeq++
				wavePauseID = fmt.Sprintf("pause-%s-%d", c.daemonInstanceID, c.pauseSeq)
			}
			lease.pauseID = wavePauseID
			lease.pausedAtWall = nowWall
			if lease.resumeCh == nil {
				lease.resumeCh = make(chan struct{})
			}
			if lease.pauseSigCh != nil {
				pauseSigsToClose = append(pauseSigsToClose, lease.pauseSigCh)
				lease.pauseSigCh = nil
			}
		}
		// Keep explicit manual hold without re-arming auto-resume.
		if lease.status == HumanTakeoverStatusPausedManual || c.prefs.ResumeDelaySeconds == 0 {
			lease.status = HumanTakeoverStatusPausedManual
			lease.resumeAtMono = 0
		} else {
			lease.status = HumanTakeoverStatusPausedCountdown
			lease.resumeAtMono = nowMono + time.Duration(c.prefs.ResumeDelaySeconds)*time.Second
			anyCountdown = true
		}
	}
	if c.pauseSigCh != nil {
		pauseSigsToClose = append(pauseSigsToClose, c.pauseSigCh)
		c.pauseSigCh = nil
	}
	c.recomputeAggregateStatusLocked()

	if anyCountdown {
		if !c.countdownRunning {
			c.countdownRunning = true
			c.countdownDone = make(chan struct{})
			startCountdown = true
		} else {
			wakeCountdown = true
		}
	}

	c.stateSeq++
	c.enqueueNotifyLocked()
	c.mu.Unlock()

	for _, ch := range pauseSigsToClose {
		close(ch)
	}
	if startCountdown {
		go c.countdownLoop(c.countdownDone)
	} else if wakeCountdown {
		c.signalCountdownWake()
	}
}

func (c *HumanTakeoverController) signalCountdownWake() {
	select {
	case c.countdownWake <- struct{}{}:
	default:
	}
}

func (c *HumanTakeoverController) countdownLoop(done chan struct{}) {
	defer close(done)
	var timer MonotonicTimer
	stopTimer := func() {
		if timer != nil {
			timer.Stop()
			timer = nil
		}
	}
	defer stopTimer()

	for {
		c.mu.Lock()
		if c.closed || c.activeOps <= 0 {
			c.countdownRunning = false
			c.mu.Unlock()
			return
		}
		nowMono := c.clock.NowMono()
		var expired []*activeOpLease
		var earliest time.Duration
		hasPending := false
		for _, lease := range c.activeOpMap {
			if lease.stopped || lease.status != HumanTakeoverStatusPausedCountdown {
				continue
			}
			if lease.resumeAtMono <= nowMono {
				expired = append(expired, lease)
			} else {
				rem := lease.resumeAtMono - nowMono
				if !hasPending || rem < earliest {
					earliest = rem
					hasPending = true
				}
			}
		}
		if len(expired) > 0 {
			toClose := c.resumeLeasesLocked(expired)
			stillHasCountdown := c.status == HumanTakeoverStatusPausedCountdown
			if !stillHasCountdown {
				c.countdownRunning = false
			}
			c.enqueueNotifyLocked()
			c.mu.Unlock()
			for _, ch := range toClose {
				close(ch)
			}
			if !stillHasCountdown {
				return
			}
			continue
		}
		if !hasPending {
			c.countdownRunning = false
			c.mu.Unlock()
			return
		}

		waitDur := earliest
		isTick := false
		if c.tickInterval > 0 && len(c.subscribers) > 0 && waitDur > c.tickInterval {
			waitDur = c.tickInterval
			isTick = true
		}
		c.mu.Unlock()

		stopTimer()
		timer = c.clock.NewTimer(waitDur)
		select {
		case <-c.countdownWake:
			continue
		case <-timer.C():
			if isTick {
				c.mu.Lock()
				if !c.closed && c.status == HumanTakeoverStatusPausedCountdown {
					now := c.clock.NowMono()
					if c.resumeAtMono > now {
						c.stateSeq++
						c.enqueueNotifyLocked()
						c.mu.Unlock()
						continue
					}
				}
				c.mu.Unlock()
			}
		}
	}
}

// resumeLeasesLocked transitions ONLY the matched leases from paused to active
// monitoring, increments the freshness revision for those leases, and keeps
// the last trusted pointer anchor intact while the monitor remains running
// (P2-05) so the very first large physical pointer move after resume pauses.
func (c *HumanTakeoverController) resumeLeasesLocked(leases []*activeOpLease) []chan struct{} {
	if len(leases) == 0 {
		return nil
	}
	rev := c.revision.Add(1)
	c.freshObsPending.Store(true)
	c.anonRequiredFreshRev = rev

	var toClose []chan struct{}
	for _, lease := range leases {
		if lease == nil || lease.stopped {
			continue
		}
		lease.status = c.activeStatusLocked()
		lease.pauseID = ""
		lease.pausedAtWall = time.Time{}
		lease.resumeAtMono = 0
		lease.requiredFreshRev = rev
		if lease.resumeCh != nil {
			toClose = append(toClose, lease.resumeCh)
			lease.resumeCh = nil
		}
		if lease.pauseSigCh == nil {
			lease.pauseSigCh = make(chan struct{})
		}
	}
	c.updatedAtWall = c.clock.NowWall()
	c.stateSeq++
	if globalCh := c.recomputeAggregateStatusLocked(); globalCh != nil {
		toClose = append(toClose, globalCh)
	}
	return toClose
}

func (c *HumanTakeoverController) validateControlTargetLocked(
	target HumanTakeoverControlTarget,
	action string,
	requirePauseID bool,
) ([]*activeOpLease, error) {
	scope := strings.TrimSpace(target.Scope)
	roomID := strings.TrimSpace(target.RoomID)
	pauseID := strings.TrimSpace(target.PauseID)
	sessionID := strings.TrimSpace(target.SessionID)

	if scope != "room" && scope != "device" {
		return nil, ErrInvalidControlTarget
	}

	if scope == "device" {
		if roomID != "" {
			return nil, ErrInvalidControlTarget
		}
		if requirePauseID && pauseID == "" {
			return nil, ErrInvalidControlTarget
		}
		out := make([]*activeOpLease, 0, len(c.activeOpMap))
		var pausedMatches []*activeOpLease
		for _, lease := range c.activeOpMap {
			if lease.stopped {
				continue
			}
			out = append(out, lease)
			if pauseID != "" && lease.isPaused() && lease.pauseID == pauseID {
				pausedMatches = append(pausedMatches, lease)
			}
		}
		if pauseID != "" {
			if len(pausedMatches) == 0 {
				return nil, ErrStalePauseID
			}
			return pausedMatches, nil
		}
		return out, nil
	}

	// scope == "room": room_id is ALWAYS required; pause_id is required for
	// resume_now and keep_control so incomplete room payloads never silently
	// affect other rooms or act on stale pause generations.
	if roomID == "" {
		return nil, ErrInvalidControlTarget
	}
	if (action == "resume_now" || action == "keep_control") && pauseID == "" {
		return nil, ErrInvalidControlTarget
	}

	var matched []*activeOpLease
	for _, lease := range c.activeOpMap {
		if lease.stopped {
			continue
		}
		if lease.meta.RoomID != roomID {
			continue
		}
		if sessionID != "" && sessionID != "cua:human-takeover" && lease.opID != sessionID && lease.meta.RunRef != sessionID {
			continue
		}
		matched = append(matched, lease)
	}
	if len(matched) == 0 {
		return nil, ErrControlScopeMismatch
	}
	if pauseID != "" {
		var pausedMatches []*activeOpLease
		for _, lease := range matched {
			if lease.isPaused() && lease.pauseID == pauseID {
				pausedMatches = append(pausedMatches, lease)
			}
		}
		if len(pausedMatches) == 0 {
			return nil, ErrStalePauseID
		}
		return pausedMatches, nil
	}
	return matched, nil
}

// ResumeNow skips any remaining countdown (or releases manual hold) across
// active leases, flags forced fresh observation, and resumes immediately.
func (c *HumanTakeoverController) ResumeNow() HumanTakeoverSnapshot {
	snap, _ := c.resumeWithTarget(HumanTakeoverControlTarget{Scope: "device"}, false)
	return snap
}

// ResumeNowWithTarget validates scope, room ownership, and pause_id before
// resuming ONLY the matching leases (other paused rooms remain paused).
func (c *HumanTakeoverController) ResumeNowWithTarget(target HumanTakeoverControlTarget) (HumanTakeoverSnapshot, error) {
	return c.resumeWithTarget(target, target.Scope == "room")
}

// ResumeNowWithStrictTarget requires pause_id on both room and device scopes
// (used by external HTTP/IPC endpoints).
func (c *HumanTakeoverController) ResumeNowWithStrictTarget(target HumanTakeoverControlTarget) (HumanTakeoverSnapshot, error) {
	return c.resumeWithTarget(target, true)
}

func (c *HumanTakeoverController) resumeWithTarget(target HumanTakeoverControlTarget, requirePauseID bool) (HumanTakeoverSnapshot, error) {
	if c == nil {
		return HumanTakeoverSnapshot{Status: HumanTakeoverStatusIdle}, nil
	}
	var toClose []chan struct{}
	var wakeCountdown bool

	c.mu.Lock()
	nowMono := c.clock.NowMono()
	if !c.closed {
		matched, err := c.validateControlTargetLocked(target, "resume_now", requirePauseID)
		if err != nil {
			snap := c.snapshotLocked(nowMono)
			c.mu.Unlock()
			return snap, err
		}
		var pausedToResume []*activeOpLease
		for _, lease := range matched {
			if lease.isPaused() {
				pausedToResume = append(pausedToResume, lease)
			}
		}
		if len(pausedToResume) > 0 {
			toClose = c.resumeLeasesLocked(pausedToResume)
			wakeCountdown = true
			c.enqueueNotifyLocked()
		}
	}
	snap := c.snapshotLocked(nowMono)
	c.mu.Unlock()

	for _, ch := range toClose {
		close(ch)
	}
	if wakeCountdown {
		c.signalCountdownWake()
	}
	return snap, nil
}

// KeepControl cancels the automatic countdown and holds all active leases
// paused in manual takeover mode until ResumeNow or StopControl.
func (c *HumanTakeoverController) KeepControl() HumanTakeoverSnapshot {
	snap, _ := c.keepControlWithTarget(HumanTakeoverControlTarget{Scope: "device"}, false)
	return snap
}

// KeepControlWithTarget validates scope, room ownership, and pause_id before
// placing ONLY the matching leases into manual hold.
func (c *HumanTakeoverController) KeepControlWithTarget(target HumanTakeoverControlTarget) (HumanTakeoverSnapshot, error) {
	return c.keepControlWithTarget(target, target.Scope == "room")
}

// KeepControlWithStrictTarget requires pause_id on both room and device scopes
// (used by external HTTP/IPC endpoints).
func (c *HumanTakeoverController) KeepControlWithStrictTarget(target HumanTakeoverControlTarget) (HumanTakeoverSnapshot, error) {
	return c.keepControlWithTarget(target, true)
}

func (c *HumanTakeoverController) keepControlWithTarget(target HumanTakeoverControlTarget, requirePauseID bool) (HumanTakeoverSnapshot, error) {
	if c == nil {
		return HumanTakeoverSnapshot{Status: HumanTakeoverStatusIdle}, nil
	}
	var wakeCountdown bool
	var pauseSigsToClose []chan struct{}

	c.mu.Lock()
	nowMono := c.clock.NowMono()
	if !c.closed {
		matched, err := c.validateControlTargetLocked(target, "keep_control", requirePauseID)
		if err != nil {
			snap := c.snapshotLocked(nowMono)
			c.mu.Unlock()
			return snap, err
		}
		if len(matched) > 0 {
			nowWall := c.clock.NowWall()
			// Device-wide KeepControl() with no explicit pause_id mints a fresh
			// pause generation so any older pause_id is invalidated immediately.
			var newPauseID string
			if strings.TrimSpace(target.PauseID) == "" {
				c.pauseSeq++
				newPauseID = fmt.Sprintf("pause-%s-%d", c.daemonInstanceID, c.pauseSeq)
			}
			for _, lease := range matched {
				if lease.stopped {
					continue
				}
				if !lease.isPaused() {
					lease.pausedAtWall = nowWall
					if lease.resumeCh == nil {
						lease.resumeCh = make(chan struct{})
					}
					if lease.pauseSigCh != nil {
						pauseSigsToClose = append(pauseSigsToClose, lease.pauseSigCh)
						lease.pauseSigCh = nil
					}
				}
				if newPauseID != "" {
					lease.pauseID = newPauseID
					lease.pausedAtWall = nowWall
				} else if lease.pauseID == "" {
					c.pauseSeq++
					lease.pauseID = fmt.Sprintf("pause-%s-%d", c.daemonInstanceID, c.pauseSeq)
				}
				lease.status = HumanTakeoverStatusPausedManual
				lease.resumeAtMono = 0
			}
			if c.pauseSigCh != nil {
				pauseSigsToClose = append(pauseSigsToClose, c.pauseSigCh)
				c.pauseSigCh = nil
			}
			c.recomputeAggregateStatusLocked()
			c.updatedAtWall = nowWall
			c.stateSeq++
			wakeCountdown = true
			c.enqueueNotifyLocked()
		}
	}
	snap := c.snapshotLocked(nowMono)
	c.mu.Unlock()

	for _, ch := range pauseSigsToClose {
		close(ch)
	}
	if wakeCountdown {
		c.signalCountdownWake()
	}
	return snap, nil
}

// StopControl terminally stops all currently active operations on this device
// and aborts waiting CUA calls with ErrHumanKeptControl. Subsequent physical
// input cannot undo a terminal stop; only a new operation can start fresh.
func (c *HumanTakeoverController) StopControl() HumanTakeoverSnapshot {
	snap, _ := c.StopControlWithTarget(HumanTakeoverControlTarget{Scope: "device"})
	return snap
}

// StopControlWithTarget terminally stops either the targeted room/session
// operations or all operations on this device (when Scope=="device"), emitting
// an exact immutable snapshot of stopped operation IDs so delayed cleanup
// callbacks never cancel unleased or newly started operations.
func (c *HumanTakeoverController) StopControlWithTarget(target HumanTakeoverControlTarget) (HumanTakeoverSnapshot, error) {
	if c == nil {
		return HumanTakeoverSnapshot{Status: HumanTakeoverStatusIdle}, nil
	}
	var toClose []chan struct{}
	var wakeCountdown bool
	var stopMonitor bool
	var stopEvent HumanTakeoverStopEvent
	var onStop func()
	var onStopTarget func(HumanTakeoverStopEvent)

	c.mu.Lock()
	nowMono := c.clock.NowMono()
	if !c.closed {
		matched, err := c.validateControlTargetLocked(target, "stop_control", false)
		if err != nil {
			snap := c.snapshotLocked(nowMono)
			c.mu.Unlock()
			return snap, err
		}
		isDeviceScope := strings.TrimSpace(target.Scope) == "device"

		stoppedIDs := make([]string, 0, len(matched))
		for _, lease := range matched {
			if !lease.stopped {
				lease.stopped = true
				lease.status = HumanTakeoverStatusIdle
				lease.pauseID = ""
				lease.resumeAtMono = 0
				if c.activeOps > 0 {
					c.activeOps--
				}
				toClose = append(toClose, lease.stopCh)
				if lease.resumeCh != nil {
					toClose = append(toClose, lease.resumeCh)
					lease.resumeCh = nil
				}
			}
			stoppedIDs = append(stoppedIDs, lease.opID)
		}
		slices.Sort(stoppedIDs)

		if isDeviceScope || c.activeOps == 0 {
			c.stoppedEpoch = c.currentEpoch
			c.currentEpoch++
			c.hasPointerAnchor = false
			c.anonRequiredFreshRev = 0
			clear(c.anonObservedTargets)
			c.freshObsPending.Store(false)
			c.closeMonitorReadyLocked()
			wakeCountdown = true
			stopMonitor = true
		}
		if globalCh := c.recomputeAggregateStatusLocked(); globalCh != nil {
			toClose = append(toClose, globalCh)
		}
		c.updatedAtWall = c.clock.NowWall()
		c.stateSeq++
		c.revision.Add(1)

		stopEvent = HumanTakeoverStopEvent{
			Scope:        map[bool]string{true: "device", false: "room"}[isDeviceScope],
			RoomID:       strings.TrimSpace(target.RoomID),
			OperationIDs: slices.Clone(stoppedIDs),
		}
		onStop = c.onStopControl
		onStopTarget = c.onStopControlTarget
		c.enqueueNotifyLocked()
	}
	snap := c.snapshotLocked(nowMono)
	c.mu.Unlock()

	for _, ch := range toClose {
		close(ch)
	}
	if wakeCountdown {
		c.signalCountdownWake()
	}
	if stopMonitor {
		c.syncMonitor(false)
	}
	if onStopTarget != nil {
		onStopTarget(stopEvent)
	} else if onStop != nil && stopEvent.Scope == "device" {
		onStop()
	}
	return snap, nil
}

// IsPaused reports whether any active lease is currently held paused for human input.
func (c *HumanTakeoverController) IsPaused() bool {
	if c == nil {
		return false
	}
	c.mu.Lock()
	paused := !c.closed && c.isPausedLocked()
	c.mu.Unlock()
	return paused
}

// IsPausedFor reports whether opID specifically is currently held paused for
// human input (or whether any active lease is paused when opID is empty).
func (c *HumanTakeoverController) IsPausedFor(opID string) bool {
	if c == nil {
		return false
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.closed {
		return false
	}
	if opID != "" {
		if lease, ok := c.activeOpMap[opID]; ok {
			return lease.isPaused()
		}
		return false
	}
	return c.isPausedLocked()
}

// IsStoppedFor reports whether opID (or the current anonymous epoch when opID
// is empty) has been terminally stopped by StopControl.
func (c *HumanTakeoverController) IsStoppedFor(opID string) bool {
	if c == nil {
		return false
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if opID != "" {
		if lease, ok := c.activeOpMap[opID]; ok {
			return lease.stopped || lease.epoch <= c.stoppedEpoch
		}
		return false
	}
	if c.activeOps == 0 && c.stoppedEpoch > 0 && c.hasStoppedLeaseLocked() {
		return true
	}
	return false
}

func (c *HumanTakeoverController) hasStoppedLeaseLocked() bool {
	for _, lease := range c.activeOpMap {
		if lease.stopped {
			return true
		}
	}
	return false
}

// PauseSignal returns a channel closed immediately when human input pauses
// execution (or already closed if currently paused).
func (c *HumanTakeoverController) PauseSignal() <-chan struct{} {
	return c.PauseSignalFor("")
}

// PauseSignalFor returns a channel closed immediately when opID is paused for
// human input (or already closed if opID is already paused).
func (c *HumanTakeoverController) PauseSignalFor(opID string) <-chan struct{} {
	if c == nil {
		return nil
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if opID != "" {
		if lease, ok := c.activeOpMap[opID]; ok {
			if lease.isPaused() {
				ch := make(chan struct{})
				close(ch)
				return ch
			}
			if lease.pauseSigCh == nil {
				lease.pauseSigCh = make(chan struct{})
			}
			return lease.pauseSigCh
		}
	}
	if c.isPausedLocked() {
		ch := make(chan struct{})
		close(ch)
		return ch
	}
	if c.pauseSigCh == nil {
		c.pauseSigCh = make(chan struct{})
	}
	return c.pauseSigCh
}

// Revision increments every time execution resumes or stops after a human
// pause, letting callers detect stale pre-pause observations.
func (c *HumanTakeoverController) Revision() uint64 {
	if c == nil {
		return 0
	}
	return c.revision.Load()
}

// ConsumeFreshObservationRequired returns true once after a human-takeover
// resume for compatibility callers.
func (c *HumanTakeoverController) ConsumeFreshObservationRequired() bool {
	if c == nil {
		return false
	}
	return c.freshObsPending.Swap(false)
}

// RequiresFreshObservation reports whether opID must obtain a fresh visual/tree
// observation for targetKey before dispatching any mutating action. New
// operations never inherit fresh-observation requirements from earlier tasks.
func (c *HumanTakeoverController) RequiresFreshObservation(opID, targetKey string) (bool, uint64) {
	if c == nil {
		return false, 0
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	var reqRev uint64
	var obs map[string]uint64
	if opID != "" {
		lease, ok := c.activeOpMap[opID]
		if !ok {
			return false, 0
		}
		reqRev = lease.requiredFreshRev
		obs = lease.observedTargets
	} else {
		reqRev = c.anonRequiredFreshRev
		obs = c.anonObservedTargets
	}
	if reqRev == 0 {
		return false, 0
	}
	if isTargetObservedLocked(obs, targetKey, reqRev) {
		return false, reqRev
	}
	return true, reqRev
}

// isTargetObservedLocked enforces strict target binding with zero wildcard
// cross-window or cross-PID bleed:
//   - "desktop:<pid>:<wid>" is satisfied ONLY by exact "desktop:<pid>:<wid>" or
//     an explicit whole-desktop "desktop:full" observation.
//   - "desktop:pid:<pid>" is satisfied ONLY by "desktop:pid:<pid>", any concrete
//     window "desktop:<pid>:<wid>" of that SAME pid, or "desktop:full".
//   - "desktop:full" (untargeted move_cursor / untargeted run_script) is
//     satisfied ONLY by an explicit whole-desktop "desktop:full" observation.
//   - "browser:<session>:gen:<N>" is satisfied ONLY by exact match on that
//     session and page/tab generation.
func isTargetObservedLocked(obs map[string]uint64, targetKey string, reqRev uint64) bool {
	if len(obs) == 0 || targetKey == "" {
		return false
	}
	if obs[targetKey] >= reqRev {
		return true
	}
	if strings.HasPrefix(targetKey, "desktop:") {
		if obs["desktop:full"] >= reqRev {
			return true
		}
		if pidStr, ok := strings.CutPrefix(targetKey, "desktop:pid:"); ok && pidStr != "" {
			prefix := "desktop:" + pidStr + ":"
			for k, v := range obs {
				if strings.HasPrefix(k, prefix) && v >= reqRev {
					return true
				}
			}
		}
	}
	return false
}

// RecordFreshObservation marks targetKey as freshly observed for opID at
// observedAtRev (captured BEFORE the observation call started so a pause
// occurring mid-observation still invalidates it).
func (c *HumanTakeoverController) RecordFreshObservation(opID, targetKey string, observedAtRev uint64) {
	if c == nil || targetKey == "" || observedAtRev == 0 {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if opID != "" {
		if lease, ok := c.activeOpMap[opID]; ok {
			if lease.observedTargets == nil {
				lease.observedTargets = map[string]uint64{}
			}
			if observedAtRev > lease.observedTargets[targetKey] {
				lease.observedTargets[targetKey] = observedAtRev
			}
			return
		}
		return
	}
	if observedAtRev > c.anonObservedTargets[targetKey] {
		c.anonObservedTargets[targetKey] = observedAtRev
	}
}

// InvalidateFreshObservation revokes previously recorded fresh observations
// matching targetPrefix for opID (e.g. "browser:" after browser_tabs select /
// navigation, or "desktop:" after launch_app replaces the window), forcing a
// fresh observation before the next mutating action whenever this operation has
// an active post-pause freshness requirement.
func (c *HumanTakeoverController) InvalidateFreshObservation(opID, targetPrefix string) {
	if c == nil || targetPrefix == "" {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	var obs map[string]uint64
	if opID != "" {
		if lease, ok := c.activeOpMap[opID]; ok {
			obs = lease.observedTargets
		}
	} else {
		obs = c.anonObservedTargets
	}
	for k := range obs {
		if strings.HasPrefix(k, targetPrefix) {
			delete(obs, k)
		}
	}
}

var (
	obsHeaderPIDRe = regexp.MustCompile(`\bpid=(\d+)\b`)
	obsHeaderWIDRe = regexp.MustCompile(`\bwindow_id=(\d+)\b`)
)

// IsValidFreshObservationResult reports whether raw is a non-error JSON tool
// result containing at least one usable observation payload (non-empty text,
// non-empty image data, or non-empty structured accessibility/window content).
// Empty payloads such as `{"content":[]}` are rejected.
func IsValidFreshObservationResult(raw json.RawMessage) bool {
	if len(raw) == 0 {
		return false
	}
	var parsed struct {
		IsError bool `json:"isError"`
		Content []struct {
			Type string `json:"type"`
			Text string `json:"text"`
			Data string `json:"data"`
		} `json:"content"`
		Structured map[string]any `json:"structuredContent"`
	}
	if json.Unmarshal(raw, &parsed) != nil || parsed.IsError {
		return false
	}
	for _, item := range parsed.Content {
		if strings.TrimSpace(item.Text) != "" {
			return true
		}
		if item.Type == "image" && strings.TrimSpace(item.Data) != "" {
			return true
		}
	}
	for _, key := range []string{"tree", "tree_diff", "snapshot", "image", "screenshot"} {
		if s, ok := parsed.Structured[key].(string); ok && strings.TrimSpace(s) != "" {
			return true
		}
	}
	for _, key := range []string{"elements", "windows"} {
		if arr, ok := parsed.Structured[key].([]any); ok && len(arr) > 0 {
			return true
		}
	}
	return false
}

func extractJSONPositiveInt(m map[string]any, keys ...string) int64 {
	for _, k := range keys {
		raw, ok := m[k]
		if !ok || raw == nil {
			continue
		}
		switch v := raw.(type) {
		case float64:
			if v > 0 {
				return int64(v)
			}
		case int64:
			if v > 0 {
				return v
			}
		case int:
			if v > 0 {
				return int64(v)
			}
		case json.Number:
			if n, err := v.Int64(); err == nil && n > 0 {
				return n
			}
		}
	}
	return 0
}

// ResolveDesktopActionTargetKey computes the strict freshness target key for a
// mutating desktop action from its arguments. Untargeted actions map to
// "desktop:full" so observing a single window can never authorize them.
func ResolveDesktopActionTargetKey(method string, args json.RawMessage) string {
	if method == "get_desktop_state" {
		return "desktop:full"
	}
	var m map[string]any
	if json.Unmarshal(args, &m) == nil {
		pid := extractJSONPositiveInt(m, "pid")
		wid := extractJSONPositiveInt(m, "window_id", "windowId")
		if method == "run_script" {
			if sub, ok := m["args"].(map[string]any); ok {
				if pid == 0 {
					pid = extractJSONPositiveInt(sub, "pid")
				}
				if wid == 0 {
					wid = extractJSONPositiveInt(sub, "window_id", "windowId")
				}
			}
		}
		if pid > 0 && wid > 0 {
			return fmt.Sprintf("desktop:%d:%d", pid, wid)
		}
		if pid > 0 {
			return fmt.Sprintf("desktop:pid:%d", pid)
		}
	}
	return "desktop:full"
}

// ResolveDesktopActionTargetKeyFromMap computes the strict freshness target key
// from an already-decoded argument map (e.g. after window_id resolution).
func ResolveDesktopActionTargetKeyFromMap(method string, m map[string]any) string {
	if method == "get_desktop_state" {
		return "desktop:full"
	}
	if m != nil {
		pid := extractJSONPositiveInt(m, "pid")
		wid := extractJSONPositiveInt(m, "window_id", "windowId")
		if method == "run_script" {
			if sub, ok := m["args"].(map[string]any); ok {
				if pid == 0 {
					pid = extractJSONPositiveInt(sub, "pid")
				}
				if wid == 0 {
					wid = extractJSONPositiveInt(sub, "window_id", "windowId")
				}
			}
		}
		if pid > 0 && wid > 0 {
			return fmt.Sprintf("desktop:%d:%d", pid, wid)
		}
		if pid > 0 {
			return fmt.Sprintf("desktop:pid:%d", pid)
		}
	}
	return "desktop:full"
}

// ResolveDesktopObservedTargetKey validates raw as a non-empty observation and
// extracts the concrete observed target ("desktop:<pid>:<wid>" or
// "desktop:full"). Returns "" if the observation is empty/errored or if a
// get_window_state call lacks a concrete resolved pid AND window_id.
func ResolveDesktopObservedTargetKey(method string, args, result json.RawMessage) string {
	if !IsValidFreshObservationResult(result) {
		return ""
	}
	if method == "get_desktop_state" {
		return "desktop:full"
	}
	if method != "get_window_state" {
		return ""
	}
	var argMap map[string]any
	var pid, wid int64
	if json.Unmarshal(args, &argMap) == nil {
		pid = extractJSONPositiveInt(argMap, "pid")
		wid = extractJSONPositiveInt(argMap, "window_id", "windowId")
	}
	if pid == 0 || wid == 0 {
		var res struct {
			Content []struct {
				Text string `json:"text"`
			} `json:"content"`
			Structured map[string]any `json:"structuredContent"`
		}
		if json.Unmarshal(result, &res) == nil {
			if res.Structured != nil {
				if pid == 0 {
					pid = extractJSONPositiveInt(res.Structured, "pid")
				}
				if wid == 0 {
					wid = extractJSONPositiveInt(res.Structured, "window_id", "windowId")
				}
			}
			for _, item := range res.Content {
				if pid == 0 {
					if m := obsHeaderPIDRe.FindStringSubmatch(item.Text); len(m) == 2 {
						if n, err := strconv.ParseInt(m[1], 10, 64); err == nil && n > 0 {
							pid = n
						}
					}
				}
				if wid == 0 {
					if m := obsHeaderWIDRe.FindStringSubmatch(item.Text); len(m) == 2 {
						if n, err := strconv.ParseInt(m[1], 10, 64); err == nil && n > 0 {
							wid = n
						}
					}
				}
			}
		}
	}
	if pid > 0 && wid > 0 {
		return fmt.Sprintf("desktop:%d:%d", pid, wid)
	}
	return ""
}

// BrowserTargetKey builds a concrete session+generation freshness key so tab
// switches or navigations immediately invalidate prior page observations.
func BrowserTargetKey(sessionKey string, pageGen uint64) string {
	key := strings.TrimSpace(sessionKey)
	if key == "" {
		key = "default"
	}
	return fmt.Sprintf("browser:%s:gen:%d", key, pageGen)
}

// WaitIfPaused blocks without holding locks while execution is paused for
// human input.
func (c *HumanTakeoverController) WaitIfPaused(ctx context.Context) (bool, error) {
	return c.WaitIfPausedFor(ctx, "")
}

// WaitIfPausedFor blocks without holding locks while opID is paused for human
// input OR while a newly acquired monitor generation is still starting behind
// a draining Stop(), returning ErrHumanKeptControl immediately if opID (or its
// operation epoch) was terminally stopped.
func (c *HumanTakeoverController) WaitIfPausedFor(ctx context.Context, opID string) (bool, error) {
	if c == nil {
		return false, nil
	}
	resumedAny := false
	for {
		c.mu.Lock()
		if c.closed {
			c.mu.Unlock()
			if err := ctx.Err(); err != nil {
				return false, err
			}
			return false, nil
		}
		var opStopCh <-chan struct{}
		var lease *activeOpLease
		if opID != "" {
			if l, ok := c.activeOpMap[opID]; ok {
				if l.stopped || l.epoch <= c.stoppedEpoch {
					c.mu.Unlock()
					return false, ErrHumanKeptControl
				}
				lease = l
				opStopCh = l.stopCh
			}
		} else if c.activeOps == 0 && c.stoppedEpoch > 0 && c.hasStoppedLeaseLocked() {
			c.mu.Unlock()
			return false, ErrHumanKeptControl
		}

		// Never allow a newly acquired operation to proceed unprotected while
		// the previous monitor generation's Stop() is still blocking and the
		// new generation's Start() has not yet completed.
		if c.isMonitorPendingStartLocked() {
			c.ensureMonitorReadyOpenLocked()
			readyCh := c.monitorReadyCh
			c.mu.Unlock()
			select {
			case <-opStopCh:
				return false, ErrHumanKeptControl
			case <-readyCh:
				continue
			case <-c.closeCh:
				if err := ctx.Err(); err != nil {
					return false, err
				}
				return false, nil
			case <-ctx.Done():
				return false, ctx.Err()
			}
		}

		var paused bool
		var ch chan struct{}
		if lease != nil {
			paused = lease.isPaused()
			ch = lease.resumeCh
		} else if opID == "" {
			paused = c.isPausedLocked()
			ch = c.resumeCh
		}
		if !paused {
			c.mu.Unlock()
			return resumedAny, nil
		}
		c.waiters.Add(1)
		c.mu.Unlock()

		select {
		case <-opStopCh:
			c.waiters.Add(-1)
			return false, ErrHumanKeptControl
		case <-ch:
			c.waiters.Add(-1)
			c.mu.Lock()
			stopped := false
			if opID != "" {
				if l, ok := c.activeOpMap[opID]; ok {
					stopped = l.stopped || l.epoch <= c.stoppedEpoch
				}
			} else if c.activeOps == 0 && c.stoppedEpoch > 0 && c.hasStoppedLeaseLocked() {
				stopped = true
			}
			closed := c.closed
			c.mu.Unlock()
			if stopped {
				return false, ErrHumanKeptControl
			}
			if closed {
				if err := ctx.Err(); err != nil {
					return false, err
				}
				return false, nil
			}
			resumedAny = true
		case <-ctx.Done():
			c.waiters.Add(-1)
			return false, ctx.Err()
		}
	}
}

// Snapshot returns the current UI-safe live state snapshot.
func (c *HumanTakeoverController) Snapshot() HumanTakeoverSnapshot {
	if c == nil {
		return HumanTakeoverSnapshot{Status: HumanTakeoverStatusIdle}
	}
	c.mu.Lock()
	snap := c.snapshotLocked(c.clock.NowMono())
	c.mu.Unlock()
	return snap
}

// Subscribe registers a listener invoked asynchronously via a coalescing
// background worker whenever state or countdown changes.
func (c *HumanTakeoverController) Subscribe(cb func(HumanTakeoverSnapshot)) func() {
	if c == nil || cb == nil {
		return func() {}
	}
	c.mu.Lock()
	if c.closed {
		c.mu.Unlock()
		return func() {}
	}
	c.nextSubID++
	id := c.nextSubID
	c.subscribers[id] = cb
	if !c.notifyRunning {
		c.notifyRunning = true
		c.notifyDone = make(chan struct{})
		go c.notifyLoop(c.notifyDone)
	}
	c.mu.Unlock()

	var once sync.Once
	return func() {
		once.Do(func() {
			c.mu.Lock()
			delete(c.subscribers, id)
			c.mu.Unlock()
		})
	}
}

func (c *HumanTakeoverController) enqueueNotifyLocked() {
	if len(c.subscribers) == 0 || c.closed {
		return
	}
	c.notifyPending = true
	if !c.notifyRunning {
		c.notifyRunning = true
		c.notifyDone = make(chan struct{})
		go c.notifyLoop(c.notifyDone)
	}
	select {
	case c.notifyWakeCh <- struct{}{}:
	default:
	}
}

func (c *HumanTakeoverController) notifyLoop(done chan struct{}) {
	defer close(done)
	for {
		c.mu.Lock()
		for !c.notifyPending && !c.closed {
			c.mu.Unlock()
			<-c.notifyWakeCh
			c.mu.Lock()
		}
		if c.closed {
			c.notifyRunning = false
			c.mu.Unlock()
			return
		}
		c.notifyPending = false
		snap := c.snapshotLocked(c.clock.NowMono())
		subs := c.copySubscribersLocked()
		c.mu.Unlock()

		for _, fn := range subs {
			fn(snap)
		}
	}
}

// Close releases all monitors, timers, goroutines, and blocked waiters.
func (c *HumanTakeoverController) Close() {
	if c == nil {
		return
	}
	var toClose []chan struct{}
	var countdownDone chan struct{}
	var monitorActorDone chan struct{}
	var notifyDone chan struct{}

	c.mu.Lock()
	if c.closed {
		c.mu.Unlock()
		return
	}
	c.closed = true
	close(c.closeCh)
	c.closeMonitorReadyLocked()
	c.status = HumanTakeoverStatusIdle
	c.pauseID = ""
	for _, lease := range c.activeOpMap {
		if !lease.stopped {
			lease.stopped = true
			toClose = append(toClose, lease.stopCh)
		}
		if lease.resumeCh != nil {
			toClose = append(toClose, lease.resumeCh)
			lease.resumeCh = nil
		}
	}
	clear(c.activeOpMap)
	c.activeOps = 0
	c.pausedAtWall = time.Time{}
	c.resumeAtMono = 0
	if c.resumeCh != nil {
		toClose = append(toClose, c.resumeCh)
		c.resumeCh = nil
	}
	countdownDone = c.countdownDone
	monitorActorDone = c.monitorActorDone
	notifyDone = c.notifyDone
	clear(c.subscribers)
	select {
	case c.monitorWakeCh <- struct{}{}:
	default:
	}
	select {
	case c.notifyWakeCh <- struct{}{}:
	default:
	}
	c.mu.Unlock()

	for _, ch := range toClose {
		close(ch)
	}
	c.signalCountdownWake()
	if monitorActorDone != nil {
		<-monitorActorDone
	} else if c.monitor != nil {
		c.monitor.Stop()
	}
	if countdownDone != nil {
		<-countdownDone
	}
	if notifyDone != nil {
		<-notifyDone
	}
}

func (c *HumanTakeoverController) isPausedLocked() bool {
	return c.status == HumanTakeoverStatusPausedCountdown || c.status == HumanTakeoverStatusPausedManual
}

func (c *HumanTakeoverController) activeStatusLocked() HumanTakeoverStatus {
	if c.activeOps > 0 && c.prefs.Enabled {
		return HumanTakeoverStatusMonitoring
	}
	return HumanTakeoverStatusIdle
}

func (c *HumanTakeoverController) snapshotLocked(nowMono time.Duration) HumanTakeoverSnapshot {
	var remainingMs int64
	if c.status == HumanTakeoverStatusPausedCountdown && c.resumeAtMono > nowMono {
		remainingMs = (c.resumeAtMono - nowMono).Milliseconds()
	}
	var pausedAt string
	if !c.pausedAtWall.IsZero() {
		pausedAt = c.pausedAtWall.UTC().Format(time.RFC3339)
	}
	updatedAt := c.updatedAtWall
	if updatedAt.IsZero() {
		updatedAt = c.clock.NowWall()
	}
	roomSet := map[string]struct{}{}
	pausedRoomSet := map[string]struct{}{}
	roomPauseIDs := map[string]string{}
	opIDs := make([]string, 0, len(c.activeOpMap))
	for _, lease := range c.activeOpMap {
		if lease.stopped {
			continue
		}
		opIDs = append(opIDs, lease.opID)
		if lease.meta.RoomID != "" {
			roomSet[lease.meta.RoomID] = struct{}{}
			if lease.isPaused() {
				pausedRoomSet[lease.meta.RoomID] = struct{}{}
				if lease.pauseID != "" {
					roomPauseIDs[lease.meta.RoomID] = lease.pauseID
				}
			}
		}
	}
	slices.Sort(opIDs)
	roomIDs := make([]string, 0, len(roomSet))
	for r := range roomSet {
		roomIDs = append(roomIDs, r)
	}
	slices.Sort(roomIDs)
	pausedRoomIDs := make([]string, 0, len(pausedRoomSet))
	for r := range pausedRoomSet {
		pausedRoomIDs = append(pausedRoomIDs, r)
	}
	slices.Sort(pausedRoomIDs)
	if len(roomPauseIDs) == 0 {
		roomPauseIDs = nil
	}

	listenerHealth := c.listenerHealth
	listenerDegraded := c.listenerDegraded
	listenerReason := c.listenerDegradedReason
	if c.isMonitorPendingStartLocked() {
		listenerHealth = MonitorHealthUnavailable
		listenerDegraded = true
		if listenerReason == "" {
			listenerReason = "monitor_starting"
		}
	}

	return HumanTakeoverSnapshot{
		DaemonInstanceID:       c.daemonInstanceID,
		StateSeq:               c.stateSeq,
		PauseID:                c.pauseID,
		Status:                 c.status,
		Paused:                 c.isPausedLocked(),
		ManualHold:             c.status == HumanTakeoverStatusPausedManual,
		RemainingMs:            remainingMs,
		ResumeDelayMs:          int64(c.prefs.ResumeDelaySeconds) * 1000,
		LastInputKind:          c.lastInputKind,
		ActiveOperations:       c.activeOps,
		ActiveRoomIDs:          roomIDs,
		PausedRoomIDs:          pausedRoomIDs,
		RoomPauseIDs:           roomPauseIDs,
		ActiveOperationIDs:     opIDs,
		ListenerHealth:         listenerHealth,
		ListenerDegraded:       listenerDegraded,
		ListenerDegradedReason: listenerReason,
		PausedAt:               pausedAt,
		UpdatedAt:              updatedAt.UTC().Format(time.RFC3339),
	}
}

func (c *HumanTakeoverController) copySubscribersLocked() []func(HumanTakeoverSnapshot) {
	if len(c.subscribers) == 0 {
		return nil
	}
	out := make([]func(HumanTakeoverSnapshot), 0, len(c.subscribers))
	for _, fn := range c.subscribers {
		out = append(out, fn)
	}
	return out
}
