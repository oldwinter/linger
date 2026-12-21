package uiruntime

import (
	"context"
	"encoding/json"
	"errors"
	"math"
	"os"
	"path/filepath"
	"slices"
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
	// DefaultSelfInjectTail is the short post-dispatch settle tail for
	// synthetic OS pointer echoes after a CUA action returns.
	DefaultSelfInjectTail = 180 * time.Millisecond
)

// ErrHumanKeptControl is returned to paused CUA waiters when the user
// explicitly stops automation to keep full control of the computer.
var ErrHumanKeptControl = WithErrorCode(
	errors.New("computer control stopped so the user can keep control"),
	"COMPUTER_USER_TOOK_OVER",
)

// AllowedResumeDelaySeconds enumerates the supported auto-resume countdown
// presets in seconds. 0 means manual resume only (no automatic countdown).
var AllowedResumeDelaySeconds = []int{0, 2, 3, 5, 10}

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

// Save writes preferences atomically via a temporary file in the same directory.
func (s *HumanTakeoverPrefsStore) Save(prefs HumanTakeoverPrefs) error {
	if s == nil || s.path == "" {
		return nil
	}
	prefs = NormalizeHumanTakeoverPrefs(prefs)
	s.mu.Lock()
	defer s.mu.Unlock()

	dir := filepath.Dir(s.path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	payload := struct {
		Version            int  `json:"version"`
		Enabled            bool `json:"enabled"`
		ResumeDelaySeconds int  `json:"resume_delay_seconds"`
	}{
		Version:            1,
		Enabled:            prefs.Enabled,
		ResumeDelaySeconds: prefs.ResumeDelaySeconds,
	}
	encoded, err := json.MarshalIndent(payload, "", "  ")
	if err != nil {
		return err
	}
	encoded = append(encoded, '\n')

	tmp, err := os.CreateTemp(dir, ".cua-human-takeover-*.tmp")
	if err != nil {
		return err
	}
	tmpPath := tmp.Name()
	cleanupTmp := true
	defer func() {
		if cleanupTmp {
			_ = os.Remove(tmpPath)
		}
	}()
	if err := tmp.Chmod(0o600); err != nil {
		_ = tmp.Close()
		return err
	}
	if _, err := tmp.Write(encoded); err != nil {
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
	cleanupTmp = false
	return nil
}

// HumanTakeoverSnapshot is the UI-safe, privacy-clean snapshot of live human
// intervention pause state. It contains zero keycodes, text, or window titles.
type HumanTakeoverSnapshot struct {
	Status           HumanTakeoverStatus `json:"status"`
	Paused           bool                `json:"paused"`
	ManualHold       bool                `json:"manual_hold"`
	RemainingMs      int64               `json:"remaining_ms"`
	ResumeDelayMs    int64               `json:"resume_delay_ms"`
	LastInputKind    InputKind           `json:"last_input_kind,omitempty"`
	ActiveOperations int                 `json:"active_operations"`
	ListenerDegraded bool                `json:"listener_degraded,omitempty"`
	PausedAt         string              `json:"paused_at,omitempty"`
	UpdatedAt        string              `json:"updated_at"`
}

// MonotonicTimer abstracts time.Timer for deterministic unit tests.
type MonotonicTimer interface {
	C() <-chan time.Time
	Stop() bool
	Reset(d time.Duration) bool
}

// MonotonicClock abstracts monotonic elapsed readings and wall timestamps so
// countdowns are immune to system wall-clock jumps and fully testable.
type MonotonicClock interface {
	NowMono() time.Duration
	NowWall() time.Time
	NewTimer(d time.Duration) MonotonicTimer
}

type realMonotonicTimer struct {
	t *time.Timer
}

func (r realMonotonicTimer) C() <-chan time.Time        { return r.t.C }
func (r realMonotonicTimer) Stop() bool                 { return r.t.Stop() }
func (r realMonotonicTimer) Reset(d time.Duration) bool { return r.t.Reset(d) }

type realMonotonicClock struct {
	origin time.Time
}

func newRealMonotonicClock() MonotonicClock {
	return &realMonotonicClock{origin: time.Now()}
}

func (c *realMonotonicClock) NowMono() time.Duration {
	// time.Since(origin) uses Go's embedded monotonic reading and ignores
	// system wall-clock adjustments.
	return time.Since(c.origin)
}

func (c *realMonotonicClock) NowWall() time.Time {
	return time.Now()
}

func (c *realMonotonicClock) NewTimer(d time.Duration) MonotonicTimer {
	if d < 0 {
		d = 0
	}
	return realMonotonicTimer{t: time.NewTimer(d)}
}

// HumanTakeoverOptions configures a HumanTakeoverController.
type HumanTakeoverOptions struct {
	Store           *HumanTakeoverPrefsStore
	Monitor         InputMonitor
	Clock           MonotonicClock
	PointerJitterPx float64
	// CountdownTickInterval controls periodic subscriber updates while in
	// paused_countdown; zero defaults to 250ms. Negative disables tick updates.
	CountdownTickInterval time.Duration
	// OnStopControl is an optional callback invoked outside locks when the user
	// explicitly chooses Stop Control so active operations can cancel cleanly.
	OnStopControl func()
}

// HumanTakeoverController coordinates passive physical input monitoring,
// automatic pause on real human mouse/keyboard activity, monotonic countdown
// auto-resume, forced fresh observation after resume, and explicit user
// Resume Now / Keep Control / Stop Control commands.
type HumanTakeoverController struct {
	store         *HumanTakeoverPrefsStore
	clock         MonotonicClock
	jitterPx      float64
	tickInterval  time.Duration
	onStopControl func()

	// monitorMu serializes platform InputMonitor Start/Stop calls.
	// Lock-order invariant: NEVER acquire monitorMu while holding mu.
	monitorMu      sync.Mutex
	monitor        InputMonitor
	monitorRunning bool

	mu sync.Mutex

	closed           bool
	prefs            HumanTakeoverPrefs
	activeOps        int
	listenerDegraded bool
	status           HumanTakeoverStatus
	lastInputKind    InputKind
	pausedAtWall     time.Time
	resumeAtMono     time.Duration
	updatedAtWall    time.Time

	hasPointerAnchor bool
	anchorX          float64
	anchorY          float64

	selfPIDs            map[int]int
	selfInjectInFlight  int
	selfInjectUntilMono time.Duration

	// Waiter synchronization channels.
	resumeCh   chan struct{} // closed on resume/close/disable/stop
	pauseSigCh chan struct{} // closed when transitioning into pause
	stopped    bool          // set by StopControl for current paused cycle
	waiters    atomic.Int32

	// Countdown loop lifecycle (at most 1 goroutine during paused_countdown).
	countdownRunning bool
	countdownWake    chan struct{}
	countdownDone    chan struct{}

	// Monotonic counters for fresh-observation enforcement.
	revision        atomic.Uint64
	freshObsPending atomic.Bool

	// Subscribers (notified asynchronously without holding mu).
	nextSubID   uint64
	subscribers map[uint64]func(HumanTakeoverSnapshot)
}

// NewHumanTakeoverController constructs a ready controller with local prefs.
func NewHumanTakeoverController(opts HumanTakeoverOptions) *HumanTakeoverController {
	clk := opts.Clock
	if clk == nil {
		clk = newRealMonotonicClock()
	}
	jitter := opts.PointerJitterPx
	if jitter <= 0 {
		jitter = DefaultPointerJitterPx
	}
	tick := opts.CountdownTickInterval
	if tick == 0 {
		tick = 250 * time.Millisecond
	}
	prefs := DefaultHumanTakeoverPrefs()
	if opts.Store != nil {
		prefs = opts.Store.Load()
	}
	c := &HumanTakeoverController{
		store:         opts.Store,
		clock:         clk,
		jitterPx:      jitter,
		tickInterval:  tick,
		onStopControl: opts.OnStopControl,
		prefs:         NormalizeHumanTakeoverPrefs(prefs),
		status:        HumanTakeoverStatusIdle,
		updatedAtWall: clk.NowWall(),
		selfPIDs:      map[int]int{os.Getpid(): 1},
		pauseSigCh:    make(chan struct{}),
		countdownWake: make(chan struct{}, 1),
		subscribers:   map[uint64]func(HumanTakeoverSnapshot){},
	}
	if opts.Monitor != nil {
		c.monitor = opts.Monitor
	} else {
		c.monitor = newPlatformInputMonitor(c.isSelfPID)
	}
	return c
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

// UpdatePrefs validates, persists locally, and applies preference changes live.
func (c *HumanTakeoverController) UpdatePrefs(patch HumanTakeoverPrefsPatch) (HumanTakeoverPrefs, error) {
	if c == nil {
		return DefaultHumanTakeoverPrefs(), nil
	}
	if patch.ResumeDelaySeconds != nil && !IsValidResumeDelaySeconds(*patch.ResumeDelaySeconds) {
		return c.Prefs(), errors.New("unsupported resume_delay_seconds; allowed values are 0, 2, 3, 5, 10")
	}

	c.mu.Lock()
	if c.closed {
		p := c.prefs
		c.mu.Unlock()
		return p, ErrClosed
	}
	next := c.prefs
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

	var shouldStartMonitor, shouldStopMonitor bool
	var wakeCountdown bool
	var resumeChToClose chan struct{}
	var snap HumanTakeoverSnapshot
	var subs []func(HumanTakeoverSnapshot)

	c.mu.Lock()
	if c.closed {
		p := c.prefs
		c.mu.Unlock()
		return p, ErrClosed
	}
	c.prefs = next
	nowMono := c.clock.NowMono()
	c.updatedAtWall = c.clock.NowWall()

	if !next.Enabled {
		// Disabling auto-pause releases any active pause immediately and stops
		// OS input monitoring.
		shouldStopMonitor = true
		if c.isPausedLocked() {
			c.status = c.activeStatusLocked()
			c.pausedAtWall = time.Time{}
			c.resumeAtMono = 0
			c.stopped = false
			c.revision.Add(1)
			c.freshObsPending.Store(true)
			resumeChToClose = c.resumeCh
			c.resumeCh = nil
			c.pauseSigCh = make(chan struct{})
			wakeCountdown = true
		} else {
			c.status = c.activeStatusLocked()
		}
	} else {
		if c.activeOps > 0 {
			shouldStartMonitor = true
			if c.status == HumanTakeoverStatusIdle {
				c.status = HumanTakeoverStatusMonitoring
			}
		}
		// If currently paused in countdown and user changed the preset:
		if c.status == HumanTakeoverStatusPausedCountdown {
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
	snap = c.snapshotLocked(nowMono)
	subs = c.copySubscribersLocked()
	c.mu.Unlock()

	if resumeChToClose != nil {
		close(resumeChToClose)
	}
	if wakeCountdown {
		c.signalCountdownWake()
	}
	if shouldStopMonitor {
		c.stopMonitor()
	} else if shouldStartMonitor {
		c.ensureMonitorStarted()
	}
	c.notifySubscribers(subs, snap)
	return next, nil
}

// AcquireOperation marks one Computer Use operation as active, lazily starting
// OS physical input monitoring on 0 -> 1 and releasing it cleanly on 1 -> 0.
func (c *HumanTakeoverController) AcquireOperation() func() {
	if c == nil {
		return func() {}
	}
	var startMonitor bool
	var snap HumanTakeoverSnapshot
	var subs []func(HumanTakeoverSnapshot)

	c.mu.Lock()
	if c.closed {
		c.mu.Unlock()
		return func() {}
	}
	c.activeOps++
	if c.activeOps == 1 {
		c.hasPointerAnchor = false
		c.stopped = false
		if c.prefs.Enabled {
			if c.status == HumanTakeoverStatusIdle {
				c.status = HumanTakeoverStatusMonitoring
			}
			startMonitor = true
		}
	}
	nowMono := c.clock.NowMono()
	c.updatedAtWall = c.clock.NowWall()
	snap = c.snapshotLocked(nowMono)
	subs = c.copySubscribersLocked()
	c.mu.Unlock()

	if startMonitor {
		c.ensureMonitorStarted()
	}
	c.notifySubscribers(subs, snap)

	var once sync.Once
	return func() {
		once.Do(func() {
			c.releaseOperation()
		})
	}
}

func (c *HumanTakeoverController) releaseOperation() {
	var stopMonitor bool
	var wakeCountdown bool
	var resumeChToClose chan struct{}
	var countdownDone chan struct{}
	var snap HumanTakeoverSnapshot
	var subs []func(HumanTakeoverSnapshot)

	c.mu.Lock()
	if c.activeOps > 0 {
		c.activeOps--
	}
	if c.activeOps == 0 {
		stopMonitor = true
		c.status = HumanTakeoverStatusIdle
		c.pausedAtWall = time.Time{}
		c.resumeAtMono = 0
		c.lastInputKind = ""
		c.hasPointerAnchor = false
		c.stopped = false
		if c.resumeCh != nil {
			resumeChToClose = c.resumeCh
			c.resumeCh = nil
		}
		c.pauseSigCh = make(chan struct{})
		wakeCountdown = true
		countdownDone = c.countdownDone
	}
	nowMono := c.clock.NowMono()
	c.updatedAtWall = c.clock.NowWall()
	snap = c.snapshotLocked(nowMono)
	subs = c.copySubscribersLocked()
	c.mu.Unlock()

	if resumeChToClose != nil {
		close(resumeChToClose)
	}
	if wakeCountdown {
		c.signalCountdownWake()
	}
	if stopMonitor {
		c.stopMonitor()
	}
	if countdownDone != nil {
		<-countdownDone
	}
	c.notifySubscribers(subs, snap)
}

func (c *HumanTakeoverController) ensureMonitorStarted() {
	c.monitorMu.Lock()
	if c.monitorRunning || c.monitor == nil {
		c.monitorMu.Unlock()
		return
	}
	c.mu.Lock()
	shouldRun := !c.closed && c.activeOps > 0 && c.prefs.Enabled
	c.mu.Unlock()
	if !shouldRun {
		c.monitorMu.Unlock()
		return
	}
	degraded, err := c.monitor.Start(c.HandleSignal)
	if err == nil && !degraded {
		c.monitorRunning = true
	}
	c.monitorMu.Unlock()

	c.mu.Lock()
	changed := c.listenerDegraded != (degraded || err != nil)
	c.listenerDegraded = degraded || err != nil
	if !changed {
		c.mu.Unlock()
		return
	}
	snap := c.snapshotLocked(c.clock.NowMono())
	subs := c.copySubscribersLocked()
	c.mu.Unlock()
	c.notifySubscribers(subs, snap)
}

func (c *HumanTakeoverController) stopMonitor() {
	c.monitorMu.Lock()
	wasRunning := c.monitorRunning
	c.monitorRunning = false
	mon := c.monitor
	c.monitorMu.Unlock()

	if wasRunning && mon != nil {
		mon.Stop()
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

// BeginSelfInjection marks the start of a CUA-injected input RPC so any OS
// synthetic event echo emitted during dispatch (plus the short post-call tail)
// never triggers a false self-pause. Call the returned function in a defer.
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
// real human input immediately pauses CUA and arms/resets the monotonic timer.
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
	var snap HumanTakeoverSnapshot
	var subs []func(HumanTakeoverSnapshot)

	c.mu.Lock()
	if c.closed || !c.prefs.Enabled || c.activeOps <= 0 {
		c.mu.Unlock()
		return
	}
	if sig.SourcePID > 0 && c.selfPIDs[sig.SourcePID] > 0 {
		c.mu.Unlock()
		return
	}
	nowMono := c.clock.NowMono()
	if c.selfInjectInFlight > 0 || (c.selfInjectUntilMono > 0 && nowMono <= c.selfInjectUntilMono) {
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
	c.stopped = false

	wasPaused := c.isPausedLocked()
	if !wasPaused {
		c.pausedAtWall = nowWall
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

	snap = c.snapshotLocked(nowMono)
	subs = c.copySubscribersLocked()
	c.mu.Unlock()

	if pauseSigToClose != nil {
		close(pauseSigToClose)
	}
	if startCountdown {
		go c.countdownLoop(c.countdownDone)
	} else if wakeCountdown {
		c.signalCountdownWake()
	}
	c.notifySubscribers(subs, snap)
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
			snap, subs, resumeCh := c.completeResumeLocked(nowMono)
			c.mu.Unlock()
			if resumeCh != nil {
				close(resumeCh)
			}
			c.notifySubscribers(subs, snap)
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
						snap := c.snapshotLocked(now)
						subs := c.copySubscribersLocked()
						c.mu.Unlock()
						c.notifySubscribers(subs, snap)
						continue
					}
				}
				c.mu.Unlock()
			}
		}
	}
}

func (c *HumanTakeoverController) completeResumeLocked(nowMono time.Duration) (HumanTakeoverSnapshot, []func(HumanTakeoverSnapshot), chan struct{}) {
	c.status = c.activeStatusLocked()
	c.pausedAtWall = time.Time{}
	c.resumeAtMono = 0
	c.hasPointerAnchor = false
	c.stopped = false
	c.updatedAtWall = c.clock.NowWall()
	c.revision.Add(1)
	c.freshObsPending.Store(true)
	resumeCh := c.resumeCh
	c.resumeCh = nil
	c.pauseSigCh = make(chan struct{})
	return c.snapshotLocked(nowMono), c.copySubscribersLocked(), resumeCh
}

// ResumeNow skips any remaining countdown (or releases manual hold), flags
// forced fresh observation, and resumes paused CUA execution immediately.
func (c *HumanTakeoverController) ResumeNow() HumanTakeoverSnapshot {
	if c == nil {
		return HumanTakeoverSnapshot{Status: HumanTakeoverStatusIdle}
	}
	var resumeCh chan struct{}
	var wakeCountdown bool

	c.mu.Lock()
	nowMono := c.clock.NowMono()
	var snap HumanTakeoverSnapshot
	var subs []func(HumanTakeoverSnapshot)
	if !c.closed && c.isPausedLocked() {
		snap, subs, resumeCh = c.completeResumeLocked(nowMono)
		wakeCountdown = true
	} else {
		snap = c.snapshotLocked(nowMono)
		subs = c.copySubscribersLocked()
	}
	c.mu.Unlock()

	if resumeCh != nil {
		close(resumeCh)
	}
	if wakeCountdown {
		c.signalCountdownWake()
	}
	c.notifySubscribers(subs, snap)
	return snap
}

// KeepControl cancels the automatic countdown and holds automation paused in
// manual takeover mode so the user owns mouse/keyboard indefinitely until they
// explicitly click Resume Now or Stop Control.
func (c *HumanTakeoverController) KeepControl() HumanTakeoverSnapshot {
	if c == nil {
		return HumanTakeoverSnapshot{Status: HumanTakeoverStatusIdle}
	}
	var wakeCountdown bool
	var pauseSigToClose chan struct{}

	c.mu.Lock()
	nowMono := c.clock.NowMono()
	if !c.closed && (c.isPausedLocked() || c.activeOps > 0) {
		if !c.isPausedLocked() {
			c.pausedAtWall = c.clock.NowWall()
			if c.resumeCh == nil {
				c.resumeCh = make(chan struct{})
			}
			pauseSigToClose = c.pauseSigCh
			c.pauseSigCh = nil
		}
		c.status = HumanTakeoverStatusPausedManual
		c.resumeAtMono = 0
		c.stopped = false
		c.updatedAtWall = c.clock.NowWall()
		wakeCountdown = true
	}
	snap := c.snapshotLocked(nowMono)
	subs := c.copySubscribersLocked()
	c.mu.Unlock()

	if pauseSigToClose != nil {
		close(pauseSigToClose)
	}
	if wakeCountdown {
		c.signalCountdownWake()
	}
	c.notifySubscribers(subs, snap)
	return snap
}

// StopControl cancels any countdown or manual hold and aborts waiting CUA
// calls with ErrHumanKeptControl so control returns completely to the user.
func (c *HumanTakeoverController) StopControl() HumanTakeoverSnapshot {
	if c == nil {
		return HumanTakeoverSnapshot{Status: HumanTakeoverStatusIdle}
	}
	var resumeCh chan struct{}
	var wakeCountdown bool
	var onStop func()

	c.mu.Lock()
	nowMono := c.clock.NowMono()
	if !c.closed {
		c.stopped = true
		c.status = HumanTakeoverStatusIdle
		c.pausedAtWall = time.Time{}
		c.resumeAtMono = 0
		c.hasPointerAnchor = false
		c.updatedAtWall = c.clock.NowWall()
		c.revision.Add(1)
		c.freshObsPending.Store(true)
		resumeCh = c.resumeCh
		c.resumeCh = nil
		c.pauseSigCh = make(chan struct{})
		wakeCountdown = true
		onStop = c.onStopControl
	}
	snap := c.snapshotLocked(nowMono)
	subs := c.copySubscribersLocked()
	c.mu.Unlock()

	if resumeCh != nil {
		close(resumeCh)
	}
	if wakeCountdown {
		c.signalCountdownWake()
	}
	if onStop != nil {
		onStop()
	}
	c.notifySubscribers(subs, snap)
	return snap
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
// resume so callers invalidate cached window baselines/screenshots.
func (c *HumanTakeoverController) ConsumeFreshObservationRequired() bool {
	if c == nil {
		return false
	}
	return c.freshObsPending.Swap(false)
}

// WaitIfPaused blocks without holding locks while execution is paused for
// human input. Returns resumed=true after auto-resume or ResumeNow(), or
// ErrHumanKeptControl when the user chooses StopControl(), or ctx.Err().
func (c *HumanTakeoverController) WaitIfPaused(ctx context.Context) (bool, error) {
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
		if c.stopped {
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
		case <-ch:
			c.waiters.Add(-1)
			c.mu.Lock()
			stopped := c.stopped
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

// Subscribe registers a listener invoked whenever state or countdown changes.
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

// Close releases all monitors, timers, goroutines, and blocked waiters.
func (c *HumanTakeoverController) Close() {
	if c == nil {
		return
	}
	var resumeCh chan struct{}
	var countdownDone chan struct{}

	c.mu.Lock()
	if c.closed {
		c.mu.Unlock()
		return
	}
	c.closed = true
	c.status = HumanTakeoverStatusIdle
	c.activeOps = 0
	c.pausedAtWall = time.Time{}
	c.resumeAtMono = 0
	resumeCh = c.resumeCh
	c.resumeCh = nil
	countdownDone = c.countdownDone
	clear(c.subscribers)
	c.mu.Unlock()

	if resumeCh != nil {
		close(resumeCh)
	}
	c.signalCountdownWake()
	c.stopMonitor()
	if countdownDone != nil {
		<-countdownDone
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
	return HumanTakeoverSnapshot{
		Status:           c.status,
		Paused:           c.isPausedLocked(),
		ManualHold:       c.status == HumanTakeoverStatusPausedManual,
		RemainingMs:      remainingMs,
		ResumeDelayMs:    int64(c.prefs.ResumeDelaySeconds) * 1000,
		LastInputKind:    c.lastInputKind,
		ActiveOperations: c.activeOps,
		ListenerDegraded: c.listenerDegraded,
		PausedAt:         pausedAt,
		UpdatedAt:        updatedAt.UTC().Format(time.RFC3339),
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

func (c *HumanTakeoverController) notifySubscribers(subs []func(HumanTakeoverSnapshot), snap HumanTakeoverSnapshot) {
	for _, fn := range subs {
		fn(snap)
	}
}
