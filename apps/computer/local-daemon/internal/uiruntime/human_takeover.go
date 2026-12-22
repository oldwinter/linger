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
	Scope     string // "room" | "device" | ""
}

// HumanTakeoverStopEvent describes which operations were terminally stopped by
// a user StopControl action.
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
	OnStopControl         func()
	OnStopControlTarget   func(HumanTakeoverStopEvent)
}

type activeOpLease struct {
	opID             string
	meta             HumanTakeoverOperation
	epoch            uint64
	stopped          bool
	stopCh           chan struct{}
	requiredFreshRev uint64
	observedTargets  map[string]uint64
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
	manualHoldPreserved    bool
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
	lastResumedRev         uint64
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
	monitorRestartAttempts       int
	monitorRestartExhausted      bool
	monitorRestartBackoffPending bool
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
	var resumeChToClose chan struct{}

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
		c.manualHoldPreserved = false
		c.monitorRestartAttempts = 0
		c.monitorRestartExhausted = false
		needMonitorSync = true
		if c.isPausedLocked() {
			c.status = c.activeStatusLocked()
			c.pauseID = ""
			c.pausedAtWall = time.Time{}
			c.resumeAtMono = 0
			rev := c.revision.Add(1)
			c.markFreshObsRequiredLocked(rev)
			resumeChToClose = c.resumeCh
			c.resumeCh = nil
			c.pauseSigCh = make(chan struct{})
			wakeCountdown = true
		} else {
			c.status = c.activeStatusLocked()
		}
	} else {
		if !prev.Enabled {
			c.monitorRestartAttempts = 0
			c.monitorRestartExhausted = false
		}
		if c.activeOps > 0 {
			needMonitorSync = true
			if c.status == HumanTakeoverStatusIdle {
				c.status = HumanTakeoverStatusMonitoring
			}
		}
		// Only adjust an active countdown when ResumeDelaySeconds actually changed.
		if c.status == HumanTakeoverStatusPausedCountdown && next.ResumeDelaySeconds != prev.ResumeDelaySeconds {
			if next.ResumeDelaySeconds == 0 {
				c.status = HumanTakeoverStatusPausedManual
				c.resumeAtMono = 0
				wakeCountdown = true
			} else {
				c.resumeAtMono = nowMono + time.Duration(next.ResumeDelaySeconds)*time.Second
				wakeCountdown = true
			}
		}
	}
	c.enqueueNotifyLocked()
	c.mu.Unlock()

	if resumeChToClose != nil {
		close(resumeChToClose)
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
// input monitoring on 0 -> 1 and stopping it cleanly on 1 -> 0.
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
	if existing, exists := c.activeOpMap[opID]; exists {
		// Re-entrant acquire for the same operation ID: return no-op release
		// so the primary owner still governs the operation's full lifetime.
		existing.meta = mergeOpMeta(existing.meta, meta)
		c.mu.Unlock()
		return opID, func() {}
	}
	wasZero := c.activeOps == 0
	lease := &activeOpLease{
		opID:            opID,
		meta:            meta,
		epoch:           c.currentEpoch,
		stopCh:          make(chan struct{}),
		observedTargets: map[string]uint64{},
	}
	if c.lastResumedRev > 0 && c.freshObsPending.Load() {
		lease.requiredFreshRev = c.lastResumedRev
	}
	c.activeOpMap[opID] = lease
	c.activeOps++
	if wasZero {
		c.hasPointerAnchor = false
		c.monitorRestartAttempts = 0
		c.monitorRestartExhausted = false
		if c.prefs.Enabled {
			if c.manualHoldPreserved {
				c.status = HumanTakeoverStatusPausedManual
				if c.pauseID == "" {
					c.pauseSeq++
					c.pauseID = fmt.Sprintf("pause-%s-%d", c.daemonInstanceID, c.pauseSeq)
				}
				if c.resumeCh == nil {
					c.resumeCh = make(chan struct{})
				}
				c.pauseSigCh = nil
			} else if c.status == HumanTakeoverStatusIdle {
				c.status = HumanTakeoverStatusMonitoring
			}
			shouldSyncMonitor = true
			// Wait synchronously for Start() when no Stop() is currently in
			// progress so callers can observe events immediately; avoid waiting
			// while a Stop() is blocked so concurrent Stop + Acquire never deadlocks.
			waitMonitor = !c.monitorStopping
		}
	}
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
	var resumeChToClose chan struct{}
	var countdownDone chan struct{}

	c.mu.Lock()
	lease, exists := c.activeOpMap[opID]
	if !exists {
		c.mu.Unlock()
		return
	}
	delete(c.activeOpMap, opID)
	if !lease.stopped && c.activeOps > 0 {
		c.activeOps--
	}
	if c.activeOps == 0 {
		needMonitorStop = true
		preserveManual := c.status == HumanTakeoverStatusPausedManual
		c.manualHoldPreserved = preserveManual
		if preserveManual {
			// Keep manual hold preserved across short-call releases while
			// releasing OS hooks until the next operation resumes/acquires.
			c.resumeAtMono = 0
		} else {
			c.status = HumanTakeoverStatusIdle
			c.pauseID = ""
			c.pausedAtWall = time.Time{}
			c.resumeAtMono = 0
			c.lastInputKind = ""
			c.hasPointerAnchor = false
			if c.resumeCh != nil {
				resumeChToClose = c.resumeCh
				c.resumeCh = nil
			}
			c.pauseSigCh = make(chan struct{})
		}
		wakeCountdown = true
		countdownDone = c.countdownDone
	}
	c.updatedAtWall = c.clock.NowWall()
	c.stateSeq++
	c.enqueueNotifyLocked()
	c.mu.Unlock()

	if resumeChToClose != nil {
		close(resumeChToClose)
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
		<-done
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
		for _, w := range waiters {
			close(w)
		}
		if c.closed && !runningNow {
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

	c.mu.Lock()
	if err != nil || health.Health == MonitorHealthUnavailable {
		c.monitorRunning = false
		c.listenerHealth = MonitorHealthUnavailable
		c.listenerDegraded = true
		c.listenerDegradedReason = health.Reason
		if c.listenerDegradedReason == "" {
			c.listenerDegradedReason = "unavailable"
		}
		c.monitorRestartExhausted = true
	} else {
		c.monitorRunning = true
		c.monitorRestartAttempts = 0
		c.monitorRestartExhausted = false
		c.listenerHealth = health.Health
		c.listenerDegraded = health.Health == MonitorHealthDegraded
		c.listenerDegradedReason = health.Reason
	}
	c.stateSeq++
	c.enqueueNotifyLocked()
	c.mu.Unlock()
}

func (c *HumanTakeoverController) stopMonitorInActor() {
	if c.monitor == nil {
		return
	}
	// Advance monitorGen first so any in-flight native callbacks from the
	// stopping monitor are discarded immediately.
	c.monitorGen.Add(1)
	c.mu.Lock()
	c.monitorStopping = true
	c.mu.Unlock()

	c.monitor.Stop()

	c.mu.Lock()
	c.monitorStopping = false
	c.monitorRunning = false
	if c.activeOps == 0 || !c.prefs.Enabled || c.closed {
		c.listenerHealth = MonitorHealthIdle
		c.listenerDegraded = false
		c.listenerDegradedReason = ""
	}
	c.stateSeq++
	c.enqueueNotifyLocked()
	c.mu.Unlock()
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
		c.monitorRunning = false
		if c.activeOps > 0 && c.prefs.Enabled {
			if c.monitorRestartAttempts < len(c.monitorRestartBackoff) {
				scheduleRetry = c.monitorRestartBackoff[c.monitorRestartAttempts]
				c.monitorRestartAttempts++
				c.monitorRestartBackoffPending = true
			} else {
				c.monitorRestartExhausted = true
			}
		}
	}
	c.updatedAtWall = c.clock.NowWall()
	c.stateSeq++
	c.enqueueNotifyLocked()
	c.mu.Unlock()

	if scheduleRetry > 0 {
		go func(delay time.Duration) {
			tm := c.clock.NewTimer(delay)
			defer tm.Stop()
			select {
			case <-c.closeCh:
				return
			case <-tm.C():
				c.mu.Lock()
				c.monitorRestartBackoffPending = false
				closed := c.closed
				c.mu.Unlock()
				if !closed {
					select {
					case c.monitorRetryCh <- struct{}{}:
					default:
					}
				}
			}
		}(scheduleRetry)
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
// real physical human input immediately pauses CUA and arms/resets the
// monotonic countdown timer without ever blocking on downstream locks or I/O.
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
	var pauseSigToClose chan struct{}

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

	wasPaused := c.isPausedLocked()
	if !wasPaused {
		c.pausedAtWall = nowWall
		c.pauseSeq++
		c.pauseID = fmt.Sprintf("pause-%s-%d", c.daemonInstanceID, c.pauseSeq)
		if c.resumeCh == nil {
			c.resumeCh = make(chan struct{})
		}
		pauseSigToClose = c.pauseSigCh
		c.pauseSigCh = nil
	}

	// If already in explicit manual hold (Keep Control or manual-only preset),
	// keep manual hold without re-arming auto-resume.
	if c.status == HumanTakeoverStatusPausedManual || c.prefs.ResumeDelaySeconds == 0 {
		c.status = HumanTakeoverStatusPausedManual
		c.resumeAtMono = 0
	} else {
		c.status = HumanTakeoverStatusPausedCountdown
		c.resumeAtMono = nowMono + time.Duration(c.prefs.ResumeDelaySeconds)*time.Second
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

	if pauseSigToClose != nil {
		close(pauseSigToClose)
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
		if c.closed || c.status != HumanTakeoverStatusPausedCountdown || c.activeOps <= 0 {
			c.countdownRunning = false
			c.mu.Unlock()
			return
		}
		nowMono := c.clock.NowMono()
		remaining := c.resumeAtMono - nowMono
		if remaining <= 0 {
			c.countdownRunning = false
			resumeCh := c.completeResumeLocked()
			c.enqueueNotifyLocked()
			c.mu.Unlock()
			if resumeCh != nil {
				close(resumeCh)
			}
			return
		}

		waitDur := remaining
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

func (c *HumanTakeoverController) markFreshObsRequiredLocked(rev uint64) {
	c.lastResumedRev = rev
	c.freshObsPending.Store(true)
	for _, lease := range c.activeOpMap {
		if !lease.stopped {
			lease.requiredFreshRev = rev
		}
	}
}

func (c *HumanTakeoverController) completeResumeLocked() chan struct{} {
	c.status = c.activeStatusLocked()
	c.pauseID = ""
	c.manualHoldPreserved = false
	c.pausedAtWall = time.Time{}
	c.resumeAtMono = 0
	c.hasPointerAnchor = false
	c.updatedAtWall = c.clock.NowWall()
	c.stateSeq++
	rev := c.revision.Add(1)
	c.markFreshObsRequiredLocked(rev)
	resumeCh := c.resumeCh
	c.resumeCh = nil
	c.pauseSigCh = make(chan struct{})
	return resumeCh
}

func (c *HumanTakeoverController) validateControlTargetLocked(target HumanTakeoverControlTarget, requirePaused bool) ([]*activeOpLease, error) {
	if target.PauseID != "" {
		if !c.isPausedLocked() || c.pauseID != target.PauseID {
			return nil, ErrStalePauseID
		}
	} else if requirePaused && !c.isPausedLocked() {
		return nil, ErrStalePauseID
	}

	if target.Scope == "device" {
		out := make([]*activeOpLease, 0, len(c.activeOpMap))
		for _, lease := range c.activeOpMap {
			if !lease.stopped {
				out = append(out, lease)
			}
		}
		return out, nil
	}

	if roomID := strings.TrimSpace(target.RoomID); roomID != "" {
		var matched []*activeOpLease
		for _, lease := range c.activeOpMap {
			if !lease.stopped && lease.meta.RoomID == roomID {
				matched = append(matched, lease)
			}
		}
		if len(matched) == 0 {
			return nil, ErrControlScopeMismatch
		}
		return matched, nil
	}

	if sid := strings.TrimSpace(target.SessionID); sid != "" && sid != "cua:human-takeover" {
		var matched []*activeOpLease
		for _, lease := range c.activeOpMap {
			if !lease.stopped && (lease.opID == sid || lease.meta.RunRef == sid) {
				matched = append(matched, lease)
			}
		}
		if len(matched) == 0 {
			return nil, ErrControlScopeMismatch
		}
		return matched, nil
	}

	out := make([]*activeOpLease, 0, len(c.activeOpMap))
	for _, lease := range c.activeOpMap {
		if !lease.stopped {
			out = append(out, lease)
		}
	}
	return out, nil
}

// ResumeNow skips any remaining countdown (or releases manual hold), flags
// forced fresh observation, and resumes paused CUA execution immediately.
func (c *HumanTakeoverController) ResumeNow() HumanTakeoverSnapshot {
	snap, _ := c.ResumeNowWithTarget(HumanTakeoverControlTarget{Scope: "device"})
	return snap
}

// ResumeNowWithTarget validates pause/scope ownership before resuming.
func (c *HumanTakeoverController) ResumeNowWithTarget(target HumanTakeoverControlTarget) (HumanTakeoverSnapshot, error) {
	if c == nil {
		return HumanTakeoverSnapshot{Status: HumanTakeoverStatusIdle}, nil
	}
	var resumeCh chan struct{}
	var wakeCountdown bool

	c.mu.Lock()
	nowMono := c.clock.NowMono()
	if !c.closed {
		if target.PauseID != "" || target.RoomID != "" || (target.SessionID != "" && target.SessionID != "cua:human-takeover") {
			if _, err := c.validateControlTargetLocked(target, target.PauseID != ""); err != nil {
				snap := c.snapshotLocked(nowMono)
				c.mu.Unlock()
				return snap, err
			}
		}
		if c.isPausedLocked() || c.manualHoldPreserved {
			resumeCh = c.completeResumeLocked()
			wakeCountdown = true
			c.enqueueNotifyLocked()
		}
	}
	snap := c.snapshotLocked(nowMono)
	c.mu.Unlock()

	if resumeCh != nil {
		close(resumeCh)
	}
	if wakeCountdown {
		c.signalCountdownWake()
	}
	return snap, nil
}

// KeepControl cancels the automatic countdown and holds automation paused in
// manual takeover mode until the user explicitly chooses ResumeNow or StopControl.
func (c *HumanTakeoverController) KeepControl() HumanTakeoverSnapshot {
	snap, _ := c.KeepControlWithTarget(HumanTakeoverControlTarget{Scope: "device"})
	return snap
}

// KeepControlWithTarget validates pause/scope ownership before entering manual hold.
func (c *HumanTakeoverController) KeepControlWithTarget(target HumanTakeoverControlTarget) (HumanTakeoverSnapshot, error) {
	if c == nil {
		return HumanTakeoverSnapshot{Status: HumanTakeoverStatusIdle}, nil
	}
	var wakeCountdown bool
	var pauseSigToClose chan struct{}

	c.mu.Lock()
	nowMono := c.clock.NowMono()
	if !c.closed {
		if target.PauseID != "" || target.RoomID != "" || (target.SessionID != "" && target.SessionID != "cua:human-takeover") {
			if _, err := c.validateControlTargetLocked(target, target.PauseID != ""); err != nil {
				snap := c.snapshotLocked(nowMono)
				c.mu.Unlock()
				return snap, err
			}
		}
		if c.isPausedLocked() || c.activeOps > 0 {
			if !c.isPausedLocked() {
				c.pausedAtWall = c.clock.NowWall()
				c.pauseSeq++
				c.pauseID = fmt.Sprintf("pause-%s-%d", c.daemonInstanceID, c.pauseSeq)
				if c.resumeCh == nil {
					c.resumeCh = make(chan struct{})
				}
				pauseSigToClose = c.pauseSigCh
				c.pauseSigCh = nil
			}
			c.status = HumanTakeoverStatusPausedManual
			c.manualHoldPreserved = true
			c.resumeAtMono = 0
			c.updatedAtWall = c.clock.NowWall()
			c.stateSeq++
			wakeCountdown = true
			c.enqueueNotifyLocked()
		}
	}
	snap := c.snapshotLocked(nowMono)
	c.mu.Unlock()

	if pauseSigToClose != nil {
		close(pauseSigToClose)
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
// operations or all operations on this device (when Scope=="device").
func (c *HumanTakeoverController) StopControlWithTarget(target HumanTakeoverControlTarget) (HumanTakeoverSnapshot, error) {
	if c == nil {
		return HumanTakeoverSnapshot{Status: HumanTakeoverStatusIdle}, nil
	}
	var resumeCh chan struct{}
	var wakeCountdown bool
	var stopMonitor bool
	var stopChs []chan struct{}
	var stopEvent HumanTakeoverStopEvent
	var onStop func()
	var onStopTarget func(HumanTakeoverStopEvent)

	c.mu.Lock()
	nowMono := c.clock.NowMono()
	if !c.closed {
		matched, err := c.validateControlTargetLocked(target, false)
		if err != nil {
			snap := c.snapshotLocked(nowMono)
			c.mu.Unlock()
			return snap, err
		}
		isDeviceScope := target.Scope == "device" || (strings.TrimSpace(target.RoomID) == "" && (strings.TrimSpace(target.SessionID) == "" || target.SessionID == "cua:human-takeover"))

		stoppedIDs := make([]string, 0, len(matched))
		for _, lease := range matched {
			if !lease.stopped {
				lease.stopped = true
				if c.activeOps > 0 {
					c.activeOps--
				}
				stopChs = append(stopChs, lease.stopCh)
			}
			stoppedIDs = append(stoppedIDs, lease.opID)
		}
		slices.Sort(stoppedIDs)

		if isDeviceScope || c.activeOps == 0 {
			c.stoppedEpoch = c.currentEpoch
			c.currentEpoch++
			c.status = HumanTakeoverStatusIdle
			c.pauseID = ""
			c.manualHoldPreserved = false
			c.pausedAtWall = time.Time{}
			c.resumeAtMono = 0
			c.hasPointerAnchor = false
			c.updatedAtWall = c.clock.NowWall()
			c.stateSeq++
			rev := c.revision.Add(1)
			c.markFreshObsRequiredLocked(rev)
			resumeCh = c.resumeCh
			c.resumeCh = nil
			c.pauseSigCh = make(chan struct{})
			wakeCountdown = true
			stopMonitor = true
		} else {
			c.updatedAtWall = c.clock.NowWall()
			c.stateSeq++
			c.revision.Add(1)
		}
		stopEvent = HumanTakeoverStopEvent{
			Scope:        map[bool]string{true: "device", false: "room"}[isDeviceScope],
			RoomID:       strings.TrimSpace(target.RoomID),
			OperationIDs: stoppedIDs,
		}
		onStop = c.onStopControl
		onStopTarget = c.onStopControlTarget
		c.enqueueNotifyLocked()
	}
	snap := c.snapshotLocked(nowMono)
	c.mu.Unlock()

	for _, ch := range stopChs {
		close(ch)
	}
	if resumeCh != nil {
		close(resumeCh)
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

// IsPaused reports whether human input currently holds CUA paused.
func (c *HumanTakeoverController) IsPaused() bool {
	if c == nil {
		return false
	}
	c.mu.Lock()
	paused := !c.closed && c.isPausedLocked()
	c.mu.Unlock()
	return paused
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

// PauseSignal returns a channel that is closed immediately when human input
// pauses execution (or is already closed if currently paused). Callers can
// select on it to interrupt long waits without polling.
func (c *HumanTakeoverController) PauseSignal() <-chan struct{} {
	if c == nil {
		return nil
	}
	c.mu.Lock()
	defer c.mu.Unlock()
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
// resume for compatibility callers. Operation-scoped callers should prefer
// RequiresFreshObservation / RecordFreshObservation so freshness persists
// across executions and is cleared only by a verified observation of the
// matching target.
func (c *HumanTakeoverController) ConsumeFreshObservationRequired() bool {
	if c == nil {
		return false
	}
	return c.freshObsPending.Swap(false)
}

// RequiresFreshObservation reports whether opID must obtain a fresh visual/tree
// observation for targetKey before dispatching any mutating action.
func (c *HumanTakeoverController) RequiresFreshObservation(opID, targetKey string) (bool, uint64) {
	if c == nil {
		return false, 0
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	var reqRev uint64
	var obs map[string]uint64
	if opID != "" {
		if lease, ok := c.activeOpMap[opID]; ok {
			reqRev = lease.requiredFreshRev
			obs = lease.observedTargets
		}
	}
	if reqRev == 0 {
		reqRev = c.lastResumedRev
		if obs == nil {
			obs = c.anonObservedTargets
		}
	}
	if reqRev == 0 {
		return false, 0
	}
	if isTargetObservedLocked(obs, targetKey, reqRev) {
		return false, reqRev
	}
	return true, reqRev
}

func isTargetObservedLocked(obs map[string]uint64, targetKey string, reqRev uint64) bool {
	if len(obs) == 0 {
		return false
	}
	if obs[targetKey] >= reqRev {
		return true
	}
	switch {
	case strings.HasPrefix(targetKey, "desktop:"):
		if obs["desktop:*"] >= reqRev {
			return true
		}
		if targetKey == "desktop:*" {
			for k, v := range obs {
				if strings.HasPrefix(k, "desktop:") && v >= reqRev {
					return true
				}
			}
		}
	case strings.HasPrefix(targetKey, "browser:"):
		if obs["browser:*"] >= reqRev {
			return true
		}
		if targetKey == "browser:*" {
			for k, v := range obs {
				if strings.HasPrefix(k, "browser:") && v >= reqRev {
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
	}
	if observedAtRev > c.anonObservedTargets[targetKey] {
		c.anonObservedTargets[targetKey] = observedAtRev
	}
}

// WaitIfPaused blocks without holding locks while execution is paused for
// human input.
func (c *HumanTakeoverController) WaitIfPaused(ctx context.Context) (bool, error) {
	return c.WaitIfPausedFor(ctx, "")
}

// WaitIfPausedFor blocks without holding locks while execution is paused for
// human input, returning ErrHumanKeptControl immediately if opID (or its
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
		if opID != "" {
			if lease, ok := c.activeOpMap[opID]; ok {
				if lease.stopped || lease.epoch <= c.stoppedEpoch {
					c.mu.Unlock()
					return false, ErrHumanKeptControl
				}
				opStopCh = lease.stopCh
			}
		} else if c.activeOps == 0 && c.stoppedEpoch > 0 && c.hasStoppedLeaseLocked() {
			c.mu.Unlock()
			return false, ErrHumanKeptControl
		}
		if !c.isPausedLocked() {
			c.mu.Unlock()
			return resumedAny, nil
		}
		ch := c.resumeCh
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
				if lease, ok := c.activeOpMap[opID]; ok {
					stopped = lease.stopped || lease.epoch <= c.stoppedEpoch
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
	var resumeCh chan struct{}
	var countdownDone chan struct{}
	var monitorActorDone chan struct{}
	var notifyDone chan struct{}
	var stopChs []chan struct{}

	c.mu.Lock()
	if c.closed {
		c.mu.Unlock()
		return
	}
	c.closed = true
	close(c.closeCh)
	c.status = HumanTakeoverStatusIdle
	c.pauseID = ""
	c.manualHoldPreserved = false
	for _, lease := range c.activeOpMap {
		if !lease.stopped {
			lease.stopped = true
			stopChs = append(stopChs, lease.stopCh)
		}
	}
	clear(c.activeOpMap)
	c.activeOps = 0
	c.pausedAtWall = time.Time{}
	c.resumeAtMono = 0
	resumeCh = c.resumeCh
	c.resumeCh = nil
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

	for _, ch := range stopChs {
		close(ch)
	}
	if resumeCh != nil {
		close(resumeCh)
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
	opIDs := make([]string, 0, len(c.activeOpMap))
	for _, lease := range c.activeOpMap {
		if lease.stopped {
			continue
		}
		opIDs = append(opIDs, lease.opID)
		if lease.meta.RoomID != "" {
			roomSet[lease.meta.RoomID] = struct{}{}
		}
	}
	slices.Sort(opIDs)
	roomIDs := make([]string, 0, len(roomSet))
	for r := range roomSet {
		roomIDs = append(roomIDs, r)
	}
	slices.Sort(roomIDs)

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
		ActiveOperationIDs:     opIDs,
		ListenerHealth:         c.listenerHealth,
		ListenerDegraded:       c.listenerDegraded,
		ListenerDegradedReason: c.listenerDegradedReason,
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
