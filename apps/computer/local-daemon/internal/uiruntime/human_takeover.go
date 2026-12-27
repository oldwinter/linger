package uiruntime

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"math"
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
	OperationID  string
	RoomID       string
	RunRef       string
	AgentID      string
	WorkspaceDir string
}

// HumanTakeoverLeaseRef uniquely identifies one acquired Computer Use lease.
// LeaseToken is globally monotonic and never reused even if OperationID repeats.
type HumanTakeoverLeaseRef struct {
	OperationID string
	LeaseToken  uint64
}

// HumanTakeoverControlTarget scopes a ResumeNow, KeepControl, or StopControl
// command to a specific pause generation, room, or session.
type HumanTakeoverControlTarget struct {
	PauseID           string
	RoomID            string
	SessionID         string
	Scope             string // "room" | "device"
	FaultStopReason   string // "listener_unavailable" for unpaused fault stop only
	FaultStopToken    string // opaque token bound to daemon + room/scope + exact active lease set
	MonitorGeneration uint64
}

// HumanTakeoverStopEvent describes the exact immutable snapshot of operation
// leases terminally stopped by a user StopControl action.
type HumanTakeoverStopEvent struct {
	Scope        string
	RoomID       string
	OperationIDs []string
	Leases       []HumanTakeoverLeaseRef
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

// HumanTakeoverRoomState describes one room's independent human-takeover state
// so manual hold in room A and countdown in room B never bleed across rooms.
type HumanTakeoverRoomState struct {
	Status             HumanTakeoverStatus     `json:"status"`
	Paused             bool                    `json:"paused"`
	ManualHold         bool                    `json:"manual_hold"`
	PauseID            string                  `json:"pause_id,omitempty"`
	FaultStopToken     string                  `json:"fault_stop_token,omitempty"`
	RemainingMs        int64                   `json:"remaining_ms"`
	LastInputKind      InputKind               `json:"last_input_kind,omitempty"`
	ActiveOperations   int                     `json:"active_operations"`
	PendingCapsule     *TakeoverHintCapsule    `json:"pending_capsule,omitempty"`
	LastCapsuleOutcome *TakeoverCapsuleOutcome `json:"last_capsule_outcome,omitempty"`
}

// HumanTakeoverSnapshot is the UI-safe state published over SSE and HTTP.
// It contains zero keystroke content, coordinates, or raw sensitive window text.
type HumanTakeoverSnapshot struct {
	DaemonInstanceID       string                            `json:"daemon_instance_id,omitempty"`
	StateSeq               uint64                            `json:"state_seq"`
	PauseID                string                            `json:"pause_id,omitempty"`
	FaultStopToken         string                            `json:"fault_stop_token,omitempty"`
	Status                 HumanTakeoverStatus               `json:"status"`
	Paused                 bool                              `json:"paused"`
	ManualHold             bool                              `json:"manual_hold"`
	RemainingMs            int64                             `json:"remaining_ms"`
	ResumeDelayMs          int64                             `json:"resume_delay_ms"`
	LastInputKind          InputKind                         `json:"last_input_kind,omitempty"`
	ActiveOperations       int                               `json:"active_operations"`
	ActiveRoomIDs          []string                          `json:"active_room_ids,omitempty"`
	PausedRoomIDs          []string                          `json:"paused_room_ids,omitempty"`
	RoomPauseIDs           map[string]string                 `json:"room_pause_ids,omitempty"`
	RoomStates             map[string]HumanTakeoverRoomState `json:"room_states,omitempty"`
	ActiveOperationIDs     []string                          `json:"active_operation_ids,omitempty"`
	MonitorGeneration      uint64                            `json:"monitor_generation,omitempty"`
	ListenerHealth         MonitorHealth                     `json:"listener_health,omitempty"`
	ListenerDegraded       bool                              `json:"listener_degraded,omitempty"`
	ListenerDegradedReason string                            `json:"listener_degraded_reason,omitempty"`
	PendingCapsule         *TakeoverHintCapsule              `json:"pending_capsule,omitempty"`
	LastCapsuleOutcome     *TakeoverCapsuleOutcome           `json:"last_capsule_outcome,omitempty"`
	PausedAt               string                            `json:"paused_at,omitempty"`
	UpdatedAt              string                            `json:"updated_at"`
}

// HumanTakeoverOptions configures a HumanTakeoverController.
type HumanTakeoverOptions struct {
	DaemonInstanceID          string
	Store                     *HumanTakeoverPrefsStore
	Monitor                   InputMonitor
	Clock                     MonotonicClock
	PointerJitterPx           float64
	CountdownTickInterval     time.Duration
	MonitorRestartBackoff     []time.Duration
	MonitorStableDuration     time.Duration
	OnStopControl             func()
	OnStopControlTarget       func(HumanTakeoverStopEvent)
	BoundarySnapshotter       func(ctx context.Context, op HumanTakeoverOperation) (TakeoverBoundarySnapshot, error)
	CapsuleSummarizer         func(ctx context.Context, req TakeoverSummaryRequest) (string, error)
	PrivacyExclusions         []PrivacyExclusionRule
	PrivacyExclusionsProvider func() []PrivacyExclusionRule
	WorkspaceResolver         func(op HumanTakeoverOperation) string
	OnHintRemembered          func(roomID, workspaceDir string)
	CapsuleTTL                time.Duration
}

type activeOpLease struct {
	leaseToken             uint64
	opID                   string
	meta                   HumanTakeoverOperation
	epoch                  uint64
	revision               uint64
	stopped                bool
	stopCh                 chan struct{}
	status                 HumanTakeoverStatus
	pauseID                string
	pauseCapture           *pauseCaptureSlot
	capsulePauseID         string
	capsuleFreshObsPending bool
	capsuleSynthesis       *inFlightCapsuleSynthesis
	lastInputKind          InputKind
	pausedAtWall           time.Time
	resumeAtMono           time.Duration
	resumeCh               chan struct{}
	pauseSigCh             chan struct{}
	requiredFreshRev       uint64
	observedTargets        map[string]uint64
}

func (l *activeOpLease) isPaused() bool {
	return l != nil && !l.stopped && (l.status == HumanTakeoverStatusPausedCountdown || l.status == HumanTakeoverStatusPausedManual)
}

// HumanTakeoverController coordinates passive physical mouse/keyboard input
// detection, immediate CUA auto-pause, monotonic countdown auto-resume,
// persistent per-operation/per-target fresh-observation enforcement, and
// explicit user ResumeNow / KeepControl / StopControl actions.
type HumanTakeoverController struct {
	daemonInstanceID          string
	faultStopSecret           string
	store                     *HumanTakeoverPrefsStore
	monitor                   InputMonitor
	clock                     MonotonicClock
	jitterPx                  float64
	tickInterval              time.Duration
	monitorRestartBackoff     []time.Duration
	monitorStableDuration     time.Duration
	onStopControl             func()
	onStopControlTarget       func(HumanTakeoverStopEvent)
	boundarySnapshotter       func(ctx context.Context, op HumanTakeoverOperation) (TakeoverBoundarySnapshot, error)
	capsuleSummarizer         func(ctx context.Context, req TakeoverSummaryRequest) (string, error)
	privacyExclusionsProvider func() []PrivacyExclusionRule
	workspaceResolver         func(op HumanTakeoverOperation) string
	onHintRemembered          func(roomID, workspaceDir string)
	capsuleTTL                time.Duration
	capsuleCtx                context.Context
	capsuleCancel             context.CancelFunc
	capsuleWG                 sync.WaitGroup

	// prefsMu serializes UpdatePrefs read -> merge -> persist -> apply.
	// Lock order: prefsMu -> mu (never reversed).
	prefsMu sync.Mutex

	// capsulePersistMu serializes RememberTakeoverCapsule disk writes against
	// concurrent privacy exclusion updates and capsule dismissals.
	// Lock order: capsulePersistMu -> mu (never reversed).
	capsulePersistMu sync.Mutex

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
	nextLeaseToken         uint64
	leasesByToken          map[uint64]*activeOpLease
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
	monitorStartedGen            uint64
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

	// Co-driving takeover demonstration capsule state (guarded by mu).
	privacyExclusions     []PrivacyExclusionRule
	privacyFailClosed     bool
	awaitingFreshObs      map[string]*awaitingFreshObsSlot
	pendingCapsule        *pendingCapsuleRecord
	roomPendingCapsules   map[string]*pendingCapsuleRecord
	lastCapsuleOutcome    *TakeoverCapsuleOutcome
	roomCapsuleOutcomes   map[string]*TakeoverCapsuleOutcome
	sensitiveSkippedCount uint64
	nextSynthesisGen      uint64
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
	capsuleCtx, capsuleCancel := context.WithCancel(context.Background())
	c := &HumanTakeoverController{
		daemonInstanceID:          instanceID,
		faultStopSecret:           rand.Text(),
		store:                     opts.Store,
		monitor:                   opts.Monitor,
		clock:                     clk,
		jitterPx:                  jitter,
		tickInterval:              tick,
		monitorRestartBackoff:     backoff,
		monitorStableDuration:     stableDur,
		onStopControl:             opts.OnStopControl,
		onStopControlTarget:       opts.OnStopControlTarget,
		boundarySnapshotter:       opts.BoundarySnapshotter,
		capsuleSummarizer:         opts.CapsuleSummarizer,
		privacyExclusionsProvider: opts.PrivacyExclusionsProvider,
		workspaceResolver:         opts.WorkspaceResolver,
		onHintRemembered:          opts.OnHintRemembered,
		capsuleTTL:                opts.CapsuleTTL,
		capsuleCtx:                capsuleCtx,
		capsuleCancel:             capsuleCancel,
		privacyExclusions:         slices.Clone(opts.PrivacyExclusions),
		prefs:                     prefs,
		status:                    HumanTakeoverStatusIdle,
		currentEpoch:              1,
		leasesByToken:             map[uint64]*activeOpLease{},
		activeOpMap:               map[string]*activeOpLease{},
		anonObservedTargets:       map[string]uint64{},
		updatedAtWall:             clk.NowWall(),
		selfPIDs:                  map[int]int{},
		listenerHealth:            MonitorHealthIdle,
		monitorWakeCh:             make(chan struct{}, 1),
		monitorRetryCh:            make(chan struct{}, 1),
		countdownWake:             make(chan struct{}, 1),
		closeCh:                   make(chan struct{}),
		notifyWakeCh:              make(chan struct{}, 1),
		subscribers:               map[uint64]func(HumanTakeoverSnapshot){},
		pauseSigCh:                make(chan struct{}),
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

// IsMonitorPendingStart reports whether the controller has active operations
// whose OS input monitor is still starting behind a draining Stop().
func (c *HumanTakeoverController) IsMonitorPendingStart() bool {
	if c == nil {
		return false
	}
	c.mu.Lock()
	pending := c.isMonitorPendingStartLocked()
	c.mu.Unlock()
	return pending
}

func isHigherPriorityPausedLease(candidate, current *activeOpLease) bool {
	if candidate == nil {
		return false
	}
	if current == nil {
		return true
	}
	candManual := candidate.status == HumanTakeoverStatusPausedManual
	curManual := current.status == HumanTakeoverStatusPausedManual
	if candManual != curManual {
		// Manual hold takes priority over countdown because manual hold never
		// auto-resumes and requires explicit user action.
		return candManual
	}
	if !candManual {
		// Among countdowns, surface the earliest-expiring countdown first.
		if candidate.resumeAtMono != current.resumeAtMono {
			return candidate.resumeAtMono < current.resumeAtMono
		}
	}
	if !candidate.pausedAtWall.Equal(current.pausedAtWall) {
		return candidate.pausedAtWall.After(current.pausedAtWall)
	}
	if candidate.pauseID != current.pauseID {
		return candidate.pauseID > current.pauseID
	}
	return candidate.leaseToken > current.leaseToken
}

func (c *HumanTakeoverController) computeFaultStopTokenLocked(scope, roomID string, leases []*activeOpLease) string {
	if len(leases) == 0 {
		return ""
	}
	tokens := make([]uint64, 0, len(leases))
	for _, l := range leases {
		if l != nil && !l.stopped && l.leaseToken != 0 {
			tokens = append(tokens, l.leaseToken)
		}
	}
	if len(tokens) == 0 {
		return ""
	}
	slices.Sort(tokens)
	var b strings.Builder
	b.WriteString(c.faultStopSecret)
	b.WriteByte(0)
	b.WriteString(c.daemonInstanceID)
	b.WriteByte(0)
	b.WriteString(scope)
	b.WriteByte(0)
	b.WriteString(roomID)
	b.WriteByte(0)
	b.WriteString(strconv.FormatUint(c.monitorGen.Load(), 10))
	for _, tok := range tokens {
		b.WriteByte(',')
		b.WriteString(strconv.FormatUint(tok, 10))
	}
	sum := sha256.Sum256([]byte(b.String()))
	return fmt.Sprintf("ft-%x", sum[:12])
}

func (c *HumanTakeoverController) recomputeAggregateStatusLocked() chan struct{} {
	var primaryCountdown *activeOpLease
	var primaryManual *activeOpLease

	for _, lease := range c.leasesByToken {
		if lease.stopped || !lease.isPaused() {
			continue
		}
		if lease.status == HumanTakeoverStatusPausedCountdown {
			if primaryCountdown == nil ||
				lease.resumeAtMono < primaryCountdown.resumeAtMono ||
				(lease.resumeAtMono == primaryCountdown.resumeAtMono && lease.pausedAtWall.After(primaryCountdown.pausedAtWall)) ||
				(lease.resumeAtMono == primaryCountdown.resumeAtMono && lease.pausedAtWall.Equal(primaryCountdown.pausedAtWall) && lease.pauseID > primaryCountdown.pauseID) {
				primaryCountdown = lease
			}
		} else if isHigherPriorityPausedLease(lease, primaryManual) {
			primaryManual = lease
		}
	}

	var globalResumeToClose chan struct{}
	if primaryCountdown != nil {
		// Keep aggregate status at paused_countdown whenever any lease has an
		// active countdown so countdownLoop continues ticking for that lease,
		// and align aggregate pauseID / pausedAt / resumeAtMono with that same
		// countdown lease.
		c.status = HumanTakeoverStatusPausedCountdown
		c.resumeAtMono = primaryCountdown.resumeAtMono
		c.pauseID = primaryCountdown.pauseID
		c.pausedAtWall = primaryCountdown.pausedAtWall
		if c.resumeCh == nil {
			c.resumeCh = make(chan struct{})
		}
	} else if primaryManual != nil {
		c.status = HumanTakeoverStatusPausedManual
		c.resumeAtMono = 0
		c.pauseID = primaryManual.pauseID
		c.pausedAtWall = primaryManual.pausedAtWall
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
		for _, lease := range c.leasesByToken {
			c.cancelCapsuleLocked(lease)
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
			for _, lease := range c.leasesByToken {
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
			for _, lease := range c.leasesByToken {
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
	_, release := c.AcquireOperationLease(HumanTakeoverOperation{})
	return release
}

// AcquireOperationWithMeta binds one Computer Use operation (with room/run/agent
// ownership metadata) to the controller lifetime, lazily starting OS physical
// input monitoring on 0 -> 1 and stopping it cleanly on 1 -> 0. Each newly
// registered task starts completely clean and never inherits pause state,
// pauseId, or fresh-observation requirements from completed unrelated tasks.
func (c *HumanTakeoverController) AcquireOperationWithMeta(meta HumanTakeoverOperation) (string, func()) {
	ref, release := c.AcquireOperationLease(meta)
	return ref.OperationID, release
}

// AcquireOperationLease acquires a non-reusable LeaseToken for meta so delayed
// release() calls or stop callbacks from an earlier generation can NEVER detach
// or cancel a subsequent generation that reuses the same OperationID string.
func (c *HumanTakeoverController) AcquireOperationLease(meta HumanTakeoverOperation) (HumanTakeoverLeaseRef, func()) {
	if c == nil {
		return HumanTakeoverLeaseRef{}, func() {}
	}
	var shouldSyncMonitor bool
	var waitMonitor bool

	c.mu.Lock()
	if c.closed {
		c.mu.Unlock()
		return HumanTakeoverLeaseRef{}, func() {}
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
		ref := HumanTakeoverLeaseRef{OperationID: opID, LeaseToken: existing.leaseToken}
		c.mu.Unlock()
		return ref, func() {}
	}
	c.nextLeaseToken++
	leaseToken := c.nextLeaseToken
	wasZero := c.activeOps == 0
	initialStatus := HumanTakeoverStatusIdle
	if c.prefs.Enabled {
		initialStatus = HumanTakeoverStatusMonitoring
	}
	lease := &activeOpLease{
		leaseToken:      leaseToken,
		opID:            opID,
		meta:            meta,
		epoch:           c.currentEpoch,
		stopCh:          make(chan struct{}),
		status:          initialStatus,
		pauseSigCh:      make(chan struct{}),
		observedTargets: map[string]uint64{},
	}
	c.leasesByToken[leaseToken] = lease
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

	ref := HumanTakeoverLeaseRef{OperationID: opID, LeaseToken: leaseToken}
	var once sync.Once
	return ref, func() {
		once.Do(func() {
			c.releaseOperationByToken(leaseToken)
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
	if prev.WorkspaceDir == "" {
		prev.WorkspaceDir = next.WorkspaceDir
	}
	return prev
}

func (c *HumanTakeoverController) releaseOperationByToken(leaseToken uint64) {
	var needMonitorStop bool
	var wakeCountdown bool
	var toClose []chan struct{}
	var countdownDone chan struct{}

	c.mu.Lock()
	lease, exists := c.leasesByToken[leaseToken]
	if !exists {
		c.mu.Unlock()
		return
	}
	c.cancelCapsuleLocked(lease)
	delete(c.leasesByToken, leaseToken)
	// Only remove from activeOpMap if this exact lease is still the current
	// entry for lease.opID; never clobber a newer generation that reused opID.
	if c.activeOpMap[lease.opID] == lease {
		delete(c.activeOpMap, lease.opID)
	}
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
		c.monitorStartedGen = 0
		c.monitorStartedMono = 0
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
		c.monitorStartedGen = gen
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
	c.monitorStartedGen = 0
	c.monitorStartedMono = 0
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
			// Reset backoff attempts ONLY if THIS exact generation completed
			// startup cleanly and ran stably for at least monitorStableDuration;
			// synchronous fatal callbacks before StartWithHealth returns have
			// monitorStartedGen != gen and NEVER reset the backoff counter.
			if c.monitorStartedGen == gen && c.monitorStartedMono > 0 && c.clock.NowMono()-c.monitorStartedMono >= c.monitorStableDuration {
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
		c.monitorStartedGen = 0
		c.monitorStartedMono = 0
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
	for _, lease := range c.leasesByToken {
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
			lease.lastInputKind = sig.Kind
			c.scheduleBeforeBoundaryCaptureLocked(lease)
			if lease.resumeCh == nil {
				lease.resumeCh = make(chan struct{})
			}
			if lease.pauseSigCh != nil {
				pauseSigsToClose = append(pauseSigsToClose, lease.pauseSigCh)
				lease.pauseSigCh = nil
			}
		} else {
			lease.lastInputKind = sig.Kind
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
		for _, lease := range c.leasesByToken {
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
			resumeJobs := c.collectResumeCaptureJobsLocked(expired)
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
			c.launchResumeCaptureJobs(resumeJobs)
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
		targetMono := nowMono + waitDur
		c.mu.Unlock()

		notifyTickIfStillPaused := func() {
			if !isTick {
				return
			}
			c.mu.Lock()
			if !c.closed && c.status == HumanTakeoverStatusPausedCountdown {
				now := c.clock.NowMono()
				if c.resumeAtMono > now {
					c.stateSeq++
					c.enqueueNotifyLocked()
				}
			}
			c.mu.Unlock()
		}

		stopTimer()
		rem := targetMono - c.clock.NowMono()
		if rem <= 0 {
			notifyTickIfStillPaused()
			continue
		}
		timer = c.clock.NewTimer(rem)
		if c.clock.NowMono() >= targetMono {
			// Clock reached or passed targetMono while arming the timer; stop
			// the overshot timer immediately and re-evaluate deadline now.
			stopTimer()
			notifyTickIfStillPaused()
			continue
		}
		select {
		case <-c.countdownWake:
			continue
		case <-timer.C():
			notifyTickIfStillPaused()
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
		lease.lastInputKind = ""
		lease.pausedAtWall = time.Time{}
		lease.resumeAtMono = 0
		lease.revision = rev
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
	faultReason := strings.TrimSpace(target.FaultStopReason)
	faultToken := strings.TrimSpace(target.FaultStopToken)

	if scope != "room" && scope != "device" {
		return nil, ErrInvalidControlTarget
	}
	if scope == "device" && roomID != "" {
		return nil, ErrInvalidControlTarget
	}
	if scope == "room" && roomID == "" {
		return nil, ErrInvalidControlTarget
	}
	if action != "stop_control" && (faultReason != "" || faultToken != "" || target.MonitorGeneration > 0) {
		return nil, ErrInvalidControlTarget
	}
	if pauseID != "" && (faultReason != "" || faultToken != "") {
		return nil, ErrInvalidControlTarget
	}

	// Build the COMPLETE unstopped candidate set for this room or device FIRST.
	// Never pre-filter scope=="room" by session_id before validating room pause
	// state or computing the room's fault_stop_token: room pause IDs and room
	// fault tokens are issued over the full room lease set, so shrinking the
	// set by an adjacent card's session_id would both accept stale tokens when
	// a new lease joins the room and reject valid room stops/resumes.
	candidates := make([]*activeOpLease, 0, len(c.leasesByToken))
	for _, lease := range c.leasesByToken {
		if lease.stopped {
			continue
		}
		if scope == "room" && lease.meta.RoomID != roomID {
			continue
		}
		candidates = append(candidates, lease)
	}
	if scope == "room" && len(candidates) == 0 {
		return nil, ErrControlScopeMismatch
	}
	_ = sessionID

	if action == "stop_control" {
		if pauseID != "" {
			var pausedMatches []*activeOpLease
			for _, lease := range candidates {
				if lease.isPaused() && lease.pauseID == pauseID {
					pausedMatches = append(pausedMatches, lease)
				}
			}
			if len(pausedMatches) == 0 {
				return nil, ErrStalePauseID
			}
			return pausedMatches, nil
		}
		if !requirePauseID {
			return candidates, nil
		}
		// Strict external stop_control without pause_id:
		// NEVER allowed while any candidate is paused (caller MUST prove
		// current pause_id). Allowed ONLY for unpaused listener-unavailable
		// fault stop with explicit FaultStopReason=="listener_unavailable"
		// AND a valid FaultStopToken bound to this daemon, scope/room, monitor
		// generation, and exact current active lease set.
		anyCandidatePaused := false
		for _, lease := range candidates {
			if lease.isPaused() {
				anyCandidatePaused = true
				break
			}
		}
		if anyCandidatePaused {
			return nil, ErrInvalidControlTarget
		}
		if faultReason != "listener_unavailable" || faultToken == "" {
			return nil, ErrInvalidControlTarget
		}
		if len(candidates) == 0 {
			return nil, ErrControlScopeMismatch
		}
		listenerUnhealthy := c.listenerHealth == MonitorHealthUnavailable || c.listenerDegraded || c.isMonitorPendingStartLocked()
		if !listenerUnhealthy {
			return nil, ErrStalePauseID
		}
		if target.MonitorGeneration > 0 && target.MonitorGeneration != c.monitorGen.Load() {
			return nil, ErrStalePauseID
		}
		expectedToken := c.computeFaultStopTokenLocked(scope, roomID, candidates)
		if expectedToken == "" || faultToken != expectedToken {
			return nil, ErrStalePauseID
		}
		return candidates, nil
	}

	// resume_now / keep_control
	if requirePauseID && pauseID == "" {
		return nil, ErrInvalidControlTarget
	}
	if pauseID != "" {
		var pausedMatches []*activeOpLease
		for _, lease := range candidates {
			if lease.isPaused() && lease.pauseID == pauseID {
				pausedMatches = append(pausedMatches, lease)
			}
		}
		if len(pausedMatches) == 0 {
			return nil, ErrStalePauseID
		}
		return pausedMatches, nil
	}
	return candidates, nil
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
	var resumeJobs []takeoverResumeCaptureJob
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
			resumeJobs = c.collectResumeCaptureJobsLocked(pausedToResume)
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
	c.launchResumeCaptureJobs(resumeJobs)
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
					c.cancelCapsuleLocked(lease)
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
	snap, _ := c.stopWithTarget(HumanTakeoverControlTarget{Scope: "device"}, false)
	return snap
}

// StopControlWithTarget terminally stops either the targeted room/session
// operations or matching operations on this device, emitting an exact
// immutable snapshot of stopped (OperationID, LeaseToken) pairs so delayed
// cleanup callbacks never cancel unleased or newly started generations.
func (c *HumanTakeoverController) StopControlWithTarget(target HumanTakeoverControlTarget) (HumanTakeoverSnapshot, error) {
	return c.stopWithTarget(target, false)
}

// StopControlWithStrictTarget requires pause_id whenever any targeted lease is
// paused, and permits unpaused stop ONLY with FaultStopReason=="listener_unavailable"
// while the listener is unhealthy (used by external HTTP/IPC endpoints).
func (c *HumanTakeoverController) StopControlWithStrictTarget(target HumanTakeoverControlTarget) (HumanTakeoverSnapshot, error) {
	return c.stopWithTarget(target, true)
}

func (c *HumanTakeoverController) stopWithTarget(target HumanTakeoverControlTarget, requirePauseID bool) (HumanTakeoverSnapshot, error) {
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
		matched, err := c.validateControlTargetLocked(target, "stop_control", requirePauseID)
		if err != nil {
			snap := c.snapshotLocked(nowMono)
			c.mu.Unlock()
			return snap, err
		}
		isDeviceScope := strings.TrimSpace(target.Scope) == "device"

		stoppedIDs := make([]string, 0, len(matched))
		stoppedLeases := make([]HumanTakeoverLeaseRef, 0, len(matched))
		stopRev := c.revision.Add(1)
		for _, lease := range matched {
			if !lease.stopped {
				c.cancelCapsuleLocked(lease)
				lease.stopped = true
				lease.status = HumanTakeoverStatusIdle
				lease.pauseID = ""
				lease.lastInputKind = ""
				lease.resumeAtMono = 0
				lease.revision = stopRev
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
			stoppedLeases = append(stoppedLeases, HumanTakeoverLeaseRef{
				OperationID: lease.opID,
				LeaseToken:  lease.leaseToken,
			})
		}
		slices.Sort(stoppedIDs)
		slices.SortFunc(stoppedLeases, func(a, b HumanTakeoverLeaseRef) int {
			if a.OperationID != b.OperationID {
				return strings.Compare(a.OperationID, b.OperationID)
			}
			if a.LeaseToken < b.LeaseToken {
				return -1
			}
			if a.LeaseToken > b.LeaseToken {
				return 1
			}
			return 0
		})

		// Advance the global stopped epoch and tear down monitoring ONLY when
		// zero active leases remain. If a pause_id-scoped device stop stopped
		// Room B while Room A is still actively running, Room A MUST stay
		// unstopped, counted as active, and protected by the monitor.
		if c.activeOps == 0 {
			c.stoppedEpoch = c.currentEpoch
			c.currentEpoch++
			c.hasPointerAnchor = false
			c.anonRequiredFreshRev = 0
			clear(c.anonObservedTargets)
			c.freshObsPending.Store(false)
			c.closeMonitorReadyLocked()
			wakeCountdown = true
			stopMonitor = true
		} else {
			wakeCountdown = true
		}
		if globalCh := c.recomputeAggregateStatusLocked(); globalCh != nil {
			toClose = append(toClose, globalCh)
		}
		c.updatedAtWall = c.clock.NowWall()
		c.stateSeq++

		stopEvent = HumanTakeoverStopEvent{
			Scope:        map[bool]string{true: "device", false: "room"}[isDeviceScope],
			RoomID:       strings.TrimSpace(target.RoomID),
			OperationIDs: slices.Clone(stoppedIDs),
			Leases:       slices.Clone(stoppedLeases),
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
	} else if onStop != nil && stopEvent.Scope == "device" && len(stopEvent.Leases) > 0 {
		onStop()
	}
	return snap, nil
}

func (c *HumanTakeoverController) resolveLeaseLocked(leaseToken uint64, opID string) *activeOpLease {
	if leaseToken != 0 {
		return c.leasesByToken[leaseToken]
	}
	if opID != "" {
		return c.activeOpMap[opID]
	}
	return nil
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
	return c.IsPausedForLease(0, opID)
}

// IsPausedForLease reports whether the exact lease identified by leaseToken
// (or opID fallback when leaseToken==0) is currently held paused.
func (c *HumanTakeoverController) IsPausedForLease(leaseToken uint64, opID string) bool {
	if c == nil {
		return false
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.closed {
		return false
	}
	if leaseToken != 0 || opID != "" {
		if lease := c.resolveLeaseLocked(leaseToken, opID); lease != nil {
			return lease.isPaused()
		}
		return false
	}
	return c.isPausedLocked()
}

// IsStoppedFor reports whether opID (or the current anonymous epoch when opID
// is empty) has been terminally stopped by StopControl.
func (c *HumanTakeoverController) IsStoppedFor(opID string) bool {
	return c.IsStoppedForLease(0, opID)
}

// IsStoppedForLease reports whether the exact lease identified by leaseToken
// (or opID fallback when leaseToken==0) has been terminally stopped.
func (c *HumanTakeoverController) IsStoppedForLease(leaseToken uint64, opID string) bool {
	if c == nil {
		return false
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if leaseToken != 0 || opID != "" {
		if lease := c.resolveLeaseLocked(leaseToken, opID); lease != nil {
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
	for _, lease := range c.leasesByToken {
		if lease.stopped {
			return true
		}
	}
	return false
}

// PauseSignal returns a channel closed immediately when human input pauses
// execution (or already closed if currently paused).
func (c *HumanTakeoverController) PauseSignal() <-chan struct{} {
	return c.PauseSignalForLease(0, "")
}

// PauseSignalFor returns a channel closed immediately when opID is paused for
// human input (or already closed if opID is already paused).
func (c *HumanTakeoverController) PauseSignalFor(opID string) <-chan struct{} {
	return c.PauseSignalForLease(0, opID)
}

// PauseSignalForLease returns a channel closed immediately when the exact lease
// is paused for human input.
func (c *HumanTakeoverController) PauseSignalForLease(leaseToken uint64, opID string) <-chan struct{} {
	if c == nil {
		return nil
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if leaseToken != 0 || opID != "" {
		if lease := c.resolveLeaseLocked(leaseToken, opID); lease != nil {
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

// LeaseRevision returns the monotonic takeover revision for a specific lease
// (identified by leaseToken or opID fallback) so resuming or stopping Room B
// never invalidates queued actions or form fills in an unaffected Room A.
func (c *HumanTakeoverController) LeaseRevision(leaseToken uint64, opID string) uint64 {
	if c == nil {
		return 0
	}
	if leaseToken == 0 && opID == "" {
		return c.revision.Load()
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if lease := c.resolveLeaseLocked(leaseToken, opID); lease != nil {
		return lease.revision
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
	return c.RequiresFreshObservationForLease(0, opID, targetKey)
}

// RequiresFreshObservationForLease checks post-pause fresh-observation
// requirements scoped strictly to leaseToken (or opID fallback).
func (c *HumanTakeoverController) RequiresFreshObservationForLease(leaseToken uint64, opID, targetKey string) (bool, uint64) {
	if c == nil {
		return false, 0
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	var reqRev uint64
	var obs map[string]uint64
	if leaseToken != 0 || opID != "" {
		lease := c.resolveLeaseLocked(leaseToken, opID)
		if lease == nil {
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
//   - "desktop:<pid>:<wid>" is satisfied ONLY by exact "desktop:<pid>:<wid>".
//   - "desktop:pid:<pid>" is satisfied ONLY by "desktop:pid:<pid>" or a
//     concrete observed window "desktop:<pid>:<wid>" of that SAME pid.
//   - "desktop:launch" (untargeted launch_app by bundle_id/name) is satisfied
//     ONLY after the current lease completes a valid post-resume desktop or
//     window observation ("desktop:*"), never before re-observing.
//   - "desktop:screen" (untargeted move_cursor) is satisfied ONLY by a real
//     full-screen image observation ("desktop:screen").
//   - "desktop:full" (untargeted run_script) is NEVER unlocked by single-window
//     or window-list-only desktop reads.
//   - "browser:<session>:gen:<N>" is satisfied ONLY by exact match on that
//     session and page/tab generation.
func isTargetObservedLocked(obs map[string]uint64, targetKey string, reqRev uint64) bool {
	if len(obs) == 0 || targetKey == "" {
		return false
	}
	if obs[targetKey] >= reqRev {
		return true
	}
	if targetKey == "desktop:launch" {
		for k, v := range obs {
			if strings.HasPrefix(k, "desktop:") && v >= reqRev {
				return true
			}
		}
		return false
	}
	if pidStr, ok := strings.CutPrefix(targetKey, "desktop:pid:"); ok && pidStr != "" {
		prefix := "desktop:" + pidStr + ":"
		for k, v := range obs {
			if strings.HasPrefix(k, prefix) && v >= reqRev {
				return true
			}
		}
	}
	return false
}

// RecordFreshObservation marks targetKey as freshly observed for opID at
// observedAtRev (captured BEFORE the observation call started so a pause
// occurring mid-observation still invalidates it).
func (c *HumanTakeoverController) RecordFreshObservation(opID, targetKey string, observedAtRev uint64) {
	c.RecordFreshObservationForLease(0, opID, targetKey, observedAtRev)
}

// RecordFreshObservationForLease marks targetKey as freshly observed for the
// exact lease identified by leaseToken (or opID fallback).
func (c *HumanTakeoverController) RecordFreshObservationForLease(leaseToken uint64, opID, targetKey string, observedAtRev uint64) {
	if c == nil || targetKey == "" || observedAtRev == 0 {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if leaseToken != 0 || opID != "" {
		if lease := c.resolveLeaseLocked(leaseToken, opID); lease != nil {
			if lease.observedTargets == nil {
				lease.observedTargets = map[string]uint64{}
			}
			if observedAtRev > lease.observedTargets[targetKey] {
				lease.observedTargets[targetKey] = observedAtRev
			}
		}
		return
	}
	if observedAtRev > c.anonObservedTargets[targetKey] {
		c.anonObservedTargets[targetKey] = observedAtRev
	}
}

// InvalidateFreshObservation revokes previously recorded fresh observations
// matching targetPrefix for opID (e.g. "browser:" after browser_tabs select /
// navigation / post-click URL change, or "desktop:" after launch_app).
func (c *HumanTakeoverController) InvalidateFreshObservation(opID, targetPrefix string) {
	c.InvalidateFreshObservationForLease(0, opID, targetPrefix)
}

// InvalidateFreshObservationForLease revokes recorded fresh observations
// matching targetPrefix for the exact lease identified by leaseToken.
func (c *HumanTakeoverController) InvalidateFreshObservationForLease(leaseToken uint64, opID, targetPrefix string) {
	if c == nil || targetPrefix == "" {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	var obs map[string]uint64
	if leaseToken != 0 || opID != "" {
		if lease := c.resolveLeaseLocked(leaseToken, opID); lease != nil {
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
	obsHeaderPIDRe     = regexp.MustCompile(`\bpid=(\d+)\b`)
	obsHeaderWIDRe     = regexp.MustCompile(`\bwindow_id=(\d+)\b`)
	obsAXElementLineRe = regexp.MustCompile(`(?m)^\s*(?:[-*+]\s+)?\[\d+\]\s+\S+`)
	obsPlaywrightRefRe = regexp.MustCompile(`(?m)(?:^###\s+Page\b|^\s*-\s+Page URL:|\[ref=|\bref=[A-Za-z0-9_-]+)`)
)

func hasObservationTextEvidence(text string) bool {
	trimmed := strings.TrimSpace(text)
	if trimmed == "" {
		return false
	}
	if obsAXElementLineRe.MatchString(trimmed) {
		return true
	}
	if obsPlaywrightRefRe.MatchString(trimmed) {
		return true
	}
	// Structured driver window snapshot header with snapshot_id (even for an
	// empty window tree) is a genuine observation; plain status/error strings
	// such as "No window available" are NOT.
	if strings.Contains(trimmed, "snapshot_id=") {
		return true
	}
	return false
}

// IsValidFreshObservationResult reports whether raw is a non-error JSON tool
// result containing genuine visual, accessibility-tree, or structured
// observation content. Empty payloads (`{"content":[]}`) and plain non-tree
// status/error text (such as `"No window available"`) are rejected.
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
		if item.Type == "image" && strings.TrimSpace(item.Data) != "" {
			return true
		}
		if hasObservationTextEvidence(item.Text) {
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

// extractJSONPositiveIntStrict scans EVERY supported alias key in m and
// requires all populated non-null aliases to be valid positive integers and
// agree on the same value. Any present non-null malformed alias (e.g. "bad",
// 0, -1, non-integer float, empty string, object) or disagreeing values
// (e.g. {"window_id": 77, "windowId": 88}) symmetrically fails closed
// regardless of alias order.
func extractJSONPositiveIntStrict(m map[string]any, keys ...string) (int64, bool) {
	var found int64
	for _, k := range keys {
		raw, ok := m[k]
		if !ok || raw == nil {
			continue
		}
		var n int64
		var valid bool
		switch v := raw.(type) {
		case float64:
			if !math.IsNaN(v) && !math.IsInf(v, 0) && v > 0 && math.Trunc(v) == v && v < 9223372036854775808.0 {
				n, valid = int64(v), true
			}
		case int64:
			if v > 0 {
				n, valid = v, true
			}
		case int:
			if v > 0 {
				n, valid = int64(v), true
			}
		case json.Number:
			if parsed, err := v.Int64(); err == nil && parsed > 0 {
				n, valid = parsed, true
			}
		case string:
			if parsed, err := strconv.ParseInt(strings.TrimSpace(v), 10, 64); err == nil && parsed > 0 {
				n, valid = parsed, true
			}
		}
		if !valid {
			return 0, true
		}
		if found > 0 && found != n {
			return 0, true
		}
		found = n
	}
	return found, false
}

// stripQuotedText removes double-quoted string literals (honoring backslash
// escapes) from a header metadata line so quoted window titles such as
// title="Editor" do not hide unquoted pid=/window_id= attributes, while
// preventing spoofed key=value pairs inside quoted strings from matching.
func stripQuotedText(line string) string {
	if !strings.Contains(line, `"`) {
		return line
	}
	var b strings.Builder
	b.Grow(len(line))
	inQuotes := false
	escaped := false
	for i := 0; i < len(line); i++ {
		ch := line[i]
		if inQuotes {
			if escaped {
				escaped = false
				continue
			}
			if ch == '\\' {
				escaped = true
				continue
			}
			if ch == '"' {
				inQuotes = false
				b.WriteByte(' ')
			}
			continue
		}
		if ch == '"' {
			inQuotes = true
			b.WriteByte(' ')
			continue
		}
		b.WriteByte(ch)
	}
	return b.String()
}

// extractTrustedHeaderTarget parses pid= and window_id= ONLY from leading
// metadata header lines appearing BEFORE any accessibility element row
// (`[N] ...` or `- [N] ...`). Quoted substrings (e.g. title="...") are stripped
// before scanning so quoted titles never hide real header attributes and never
// spoof metadata. Conflicting values across header lines set conflict=true.
func extractTrustedHeaderTarget(text string) (pid, wid int64, conflict bool) {
	for line := range strings.SplitSeq(text, "\n") {
		trimmed := strings.TrimSpace(line)
		if trimmed == "" {
			continue
		}
		if obsAXElementLineRe.MatchString(trimmed) ||
			strings.HasPrefix(trimmed, "[") ||
			strings.HasPrefix(trimmed, "- [") ||
			strings.HasPrefix(trimmed, "* [") ||
			strings.HasPrefix(trimmed, "+ [") {
			// Reached accessibility tree element rows; stop scanning headers.
			break
		}
		unquoted := stripQuotedText(trimmed)
		for _, m := range obsHeaderPIDRe.FindAllStringSubmatch(unquoted, -1) {
			if len(m) != 2 {
				continue
			}
			if n, err := strconv.ParseInt(m[1], 10, 64); err == nil && n > 0 {
				if pid > 0 && pid != n {
					return 0, 0, true
				}
				pid = n
			}
		}
		for _, m := range obsHeaderWIDRe.FindAllStringSubmatch(unquoted, -1) {
			if len(m) != 2 {
				continue
			}
			if n, err := strconv.ParseInt(m[1], 10, 64); err == nil && n > 0 {
				if wid > 0 && wid != n {
					return 0, 0, true
				}
				wid = n
			}
		}
	}
	return pid, wid, false
}

// ResolveDesktopActionTargetKeys computes all strict freshness target keys
// required by a desktop action, sharing step-by-step run_actions resolution
// between Runtime and localtools so a freshly observed window batch is allowed
// while any batch mixing an unobserved window is rejected.
func ResolveDesktopActionTargetKeys(method string, args json.RawMessage) []string {
	if method == "run_actions" {
		var batch struct {
			Actions []json.RawMessage `json:"actions"`
		}
		if json.Unmarshal(args, &batch) != nil || len(batch.Actions) == 0 {
			return []string{"desktop:full"}
		}
		seen := make(map[string]struct{}, len(batch.Actions))
		keys := make([]string, 0, len(batch.Actions))
		for _, raw := range batch.Actions {
			var step struct {
				Tool string `json:"tool"`
			}
			_ = json.Unmarshal(raw, &step)
			k := ResolveDesktopActionTargetKey(step.Tool, raw)
			if _, dup := seen[k]; !dup {
				seen[k] = struct{}{}
				keys = append(keys, k)
			}
		}
		if len(keys) == 0 {
			return []string{"desktop:full"}
		}
		return keys
	}
	return []string{ResolveDesktopActionTargetKey(method, args)}
}

// ResolveDesktopActionTargetKey computes the strict freshness target key for a
// mutating desktop action from its arguments. Untargeted actions map to
// "desktop:screen" (move_cursor), "desktop:launch" (launch_app), or
// "desktop:full" (run_script, etc.) so observing a single window can never
// authorize untargeted scripts or cross-window inputs.
func ResolveDesktopActionTargetKey(method string, args json.RawMessage) string {
	var m map[string]any
	if json.Unmarshal(args, &m) == nil {
		return ResolveDesktopActionTargetKeyFromMap(method, m)
	}
	if method == "move_cursor" {
		return "desktop:screen"
	}
	if method == "launch_app" {
		return "desktop:launch"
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
		pid, pidConflict := extractJSONPositiveIntStrict(m, "pid", "app_pid", "appPid")
		wid, widConflict := extractJSONPositiveIntStrict(m, "window_id", "windowId")
		if pidConflict || widConflict {
			return "desktop:full"
		}
		if method == "run_script" {
			if sub, ok := m["args"].(map[string]any); ok {
				subPID, subPIDConflict := extractJSONPositiveIntStrict(sub, "pid", "app_pid", "appPid")
				subWID, subWIDConflict := extractJSONPositiveIntStrict(sub, "window_id", "windowId")
				if subPIDConflict || subWIDConflict {
					return "desktop:full"
				}
				if pid == 0 {
					pid = subPID
				}
				if wid == 0 {
					wid = subWID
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
	if method == "move_cursor" {
		return "desktop:screen"
	}
	if method == "launch_app" {
		return "desktop:launch"
	}
	return "desktop:full"
}

// ResolveDesktopObservedTargetKey returns the first concrete target key
// authorized by a desktop observation result, or "" when rejected.
func ResolveDesktopObservedTargetKey(method string, args, result json.RawMessage) string {
	keys := ResolveDesktopObservedTargetKeys(method, args, result)
	if len(keys) == 0 {
		return ""
	}
	return keys[0]
}

// ResolveDesktopObservedTargetKeys validates result as a genuine non-empty
// observation and extracts ONLY concrete observed target keys:
//   - For get_window_state: verifies returned structured/header metadata does
//     not conflict with requested (pid, window_id), ignores widget body text,
//     and requires concrete (pid, window_id).
//   - For get_desktop_state: authorizes ONLY concrete (pid, window_id) entries
//     actually listed in structuredContent.windows (plus "desktop:screen" ONLY
//     when a full-screen image payload is present) — NEVER wildcard "desktop:full"
//     that would unlock unlisted PIDs.
func ResolveDesktopObservedTargetKeys(method string, args, result json.RawMessage) []string {
	if !IsValidFreshObservationResult(result) {
		return nil
	}
	var res struct {
		Content []struct {
			Type string `json:"type"`
			Text string `json:"text"`
			Data string `json:"data"`
		} `json:"content"`
		Structured map[string]any `json:"structuredContent"`
	}
	if json.Unmarshal(result, &res) != nil {
		return nil
	}

	switch method {
	case "get_window_state":
		var argMap map[string]any
		var argPID, argWID int64
		if json.Unmarshal(args, &argMap) == nil {
			var argPIDConflict, argWIDConflict bool
			argPID, argPIDConflict = extractJSONPositiveIntStrict(argMap, "pid", "app_pid", "appPid")
			argWID, argWIDConflict = extractJSONPositiveIntStrict(argMap, "window_id", "windowId")
			if argPIDConflict || argWIDConflict {
				return nil
			}
		}
		var resPID, resWID int64
		if res.Structured != nil {
			var resPIDConflict, resWIDConflict bool
			resPID, resPIDConflict = extractJSONPositiveIntStrict(res.Structured, "pid", "app_pid", "appPid")
			resWID, resWIDConflict = extractJSONPositiveIntStrict(res.Structured, "window_id", "windowId")
			if resPIDConflict || resWIDConflict {
				return nil
			}
		}
		// Scan EVERY text content block and require ALL trusted sources
		// (structuredContent and leading header lines) to agree — never stop
		// early when structuredContent is populated and never fall back to
		// request arguments when the response lacks trusted window identity.
		for _, item := range res.Content {
			hp, hw, conflict := extractTrustedHeaderTarget(item.Text)
			if conflict {
				return nil
			}
			if hp > 0 {
				if resPID > 0 && resPID != hp {
					return nil
				}
				resPID = hp
			}
			if hw > 0 {
				if resWID > 0 && resWID != hw {
					return nil
				}
				resWID = hw
			}
		}
		// Reject observations lacking trusted returned window identity or
		// conflicting with requested target.
		if resPID <= 0 || resWID <= 0 {
			return nil
		}
		if (argPID > 0 && argPID != resPID) || (argWID > 0 && argWID != resWID) {
			return nil
		}
		return []string{fmt.Sprintf("desktop:%d:%d", resPID, resWID)}

	case "get_desktop_state":
		seen := map[string]struct{}{}
		var keys []string
		addKey := func(k string) {
			if k == "" {
				return
			}
			if _, ok := seen[k]; ok {
				return
			}
			seen[k] = struct{}{}
			keys = append(keys, k)
		}
		if res.Structured != nil {
			if rawWins, ok := res.Structured["windows"].([]any); ok {
				for _, entry := range rawWins {
					winMap, ok := entry.(map[string]any)
					if !ok {
						continue
					}
					p, pConflict := extractJSONPositiveIntStrict(winMap, "pid", "app_pid", "appPid")
					w, wConflict := extractJSONPositiveIntStrict(winMap, "window_id", "windowId")
					if pConflict || wConflict {
						return nil
					}
					if p > 0 && w > 0 {
						addKey(fmt.Sprintf("desktop:%d:%d", p, w))
					}
				}
			}
		}
		hasImage := false
		for _, item := range res.Content {
			if item.Type == "image" && strings.TrimSpace(item.Data) != "" {
				hasImage = true
			}
		}
		if hasImage {
			addKey("desktop:screen")
		}
		return keys

	default:
		return nil
	}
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
	return c.WaitIfPausedForLease(ctx, 0, "")
}

// WaitIfPausedFor blocks without holding locks while opID is paused for human
// input OR while a newly acquired monitor generation is still starting behind
// a draining Stop().
func (c *HumanTakeoverController) WaitIfPausedFor(ctx context.Context, opID string) (bool, error) {
	return c.WaitIfPausedForLease(ctx, 0, opID)
}

// WaitIfPausedForLease blocks without holding locks while the exact lease
// (identified by leaseToken or opID fallback) is paused for human input OR
// while a newly acquired monitor generation is still starting behind a
// draining Stop(), returning ErrHumanKeptControl immediately if stopped.
func (c *HumanTakeoverController) WaitIfPausedForLease(ctx context.Context, leaseToken uint64, opID string) (bool, error) {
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
		if leaseToken != 0 || opID != "" {
			if l := c.resolveLeaseLocked(leaseToken, opID); l != nil {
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
		} else if leaseToken == 0 && opID == "" {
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
			if leaseToken != 0 || opID != "" {
				if l := c.resolveLeaseLocked(leaseToken, opID); l != nil {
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
	c.reconcilePendingCapsulesAgainstProvider()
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
	if c.capsuleCancel != nil {
		c.capsuleCancel()
	}
	c.pendingCapsule = nil
	clear(c.roomPendingCapsules)
	clear(c.awaitingFreshObs)
	c.closeMonitorReadyLocked()
	c.status = HumanTakeoverStatusIdle
	c.pauseID = ""
	for _, lease := range c.leasesByToken {
		if !lease.stopped {
			c.cancelCapsuleLocked(lease)
			lease.stopped = true
			toClose = append(toClose, lease.stopCh)
		}
		if lease.resumeCh != nil {
			toClose = append(toClose, lease.resumeCh)
			lease.resumeCh = nil
		}
	}
	clear(c.leasesByToken)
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
	c.capsuleWG.Wait()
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
	c.pruneExpiredCapsulesLocked(nowMono)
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
	type roomAcc struct {
		activeOps     int
		activeLeases  []*activeOpLease
		primaryPaused *activeOpLease
	}
	roomAccs := map[string]*roomAcc{}
	allActiveLeases := make([]*activeOpLease, 0, len(c.leasesByToken))
	opIDs := make([]string, 0, len(c.leasesByToken))
	for _, lease := range c.leasesByToken {
		if lease.stopped {
			continue
		}
		allActiveLeases = append(allActiveLeases, lease)
		opIDs = append(opIDs, lease.opID)
		if lease.meta.RoomID != "" {
			rid := lease.meta.RoomID
			roomSet[rid] = struct{}{}
			acc := roomAccs[rid]
			if acc == nil {
				acc = &roomAcc{}
				roomAccs[rid] = acc
			}
			acc.activeOps++
			acc.activeLeases = append(acc.activeLeases, lease)
			if lease.isPaused() {
				pausedRoomSet[rid] = struct{}{}
				if isHigherPriorityPausedLease(lease, acc.primaryPaused) {
					acc.primaryPaused = lease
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
	listenerUnhealthy := listenerHealth == MonitorHealthUnavailable || listenerDegraded

	var roomStates map[string]HumanTakeoverRoomState
	if len(roomAccs) > 0 {
		roomStates = make(map[string]HumanTakeoverRoomState, len(roomAccs))
		for rid, acc := range roomAccs {
			rs := HumanTakeoverRoomState{
				Status:           c.activeStatusLocked(),
				ActiveOperations: acc.activeOps,
			}
			if p := acc.primaryPaused; p != nil {
				// Derive status, manualHold, remainingMs, pauseId, and
				// lastInputKind from the SAME primary paused lease so displayed
				// mode and action buttons always target the exact same pause.
				rs.Paused = true
				rs.PauseID = p.pauseID
				if p.pauseID != "" {
					roomPauseIDs[rid] = p.pauseID
				}
				kind := p.lastInputKind
				if kind == "" {
					kind = c.lastInputKind
				}
				rs.LastInputKind = kind
				if p.status == HumanTakeoverStatusPausedManual {
					rs.Status = HumanTakeoverStatusPausedManual
					rs.ManualHold = true
					rs.RemainingMs = 0
				} else {
					rs.Status = HumanTakeoverStatusPausedCountdown
					if p.resumeAtMono > nowMono {
						rs.RemainingMs = (p.resumeAtMono - nowMono).Milliseconds()
					}
				}
			} else if listenerUnhealthy && len(acc.activeLeases) > 0 {
				rs.FaultStopToken = c.computeFaultStopTokenLocked("room", rid, acc.activeLeases)
			}
			if rec := c.roomPendingCapsules[rid]; rec != nil {
				cp := rec.capsule
				rs.PendingCapsule = &cp
			}
			if out := c.roomCapsuleOutcomes[rid]; out != nil {
				cp := *out
				rs.LastCapsuleOutcome = &cp
			}
			roomStates[rid] = rs
		}
	}
	for rid, rec := range c.roomPendingCapsules {
		if rec == nil {
			continue
		}
		if _, exists := roomStates[rid]; exists {
			continue
		}
		if roomStates == nil {
			roomStates = make(map[string]HumanTakeoverRoomState, len(c.roomPendingCapsules))
		}
		cp := rec.capsule
		rs := HumanTakeoverRoomState{
			Status:         HumanTakeoverStatusIdle,
			PendingCapsule: &cp,
		}
		if out := c.roomCapsuleOutcomes[rid]; out != nil {
			ocp := *out
			rs.LastCapsuleOutcome = &ocp
		}
		roomStates[rid] = rs
	}
	if len(roomPauseIDs) == 0 {
		roomPauseIDs = nil
	}

	var deviceFaultStopToken string
	if !c.isPausedLocked() && listenerUnhealthy && len(allActiveLeases) > 0 {
		deviceFaultStopToken = c.computeFaultStopTokenLocked("device", "", allActiveLeases)
	}

	var pendingCapsule *TakeoverHintCapsule
	if c.pendingCapsule != nil {
		cp := c.pendingCapsule.capsule
		pendingCapsule = &cp
	}
	var lastCapsuleOutcome *TakeoverCapsuleOutcome
	if c.lastCapsuleOutcome != nil {
		cp := *c.lastCapsuleOutcome
		lastCapsuleOutcome = &cp
	}

	return HumanTakeoverSnapshot{
		DaemonInstanceID:       c.daemonInstanceID,
		StateSeq:               c.stateSeq,
		PauseID:                c.pauseID,
		FaultStopToken:         deviceFaultStopToken,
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
		RoomStates:             roomStates,
		ActiveOperationIDs:     opIDs,
		MonitorGeneration:      c.monitorGen.Load(),
		ListenerHealth:         listenerHealth,
		ListenerDegraded:       listenerDegraded,
		ListenerDegradedReason: listenerReason,
		PendingCapsule:         pendingCapsule,
		LastCapsuleOutcome:     lastCapsuleOutcome,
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
