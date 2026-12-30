package localmodels

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"maps"
	"math"
	"net/url"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/kitpolicy"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/redact"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
	"github.com/simplexai-labs/linger/secguard-go/airgap"
	"github.com/simplexai-labs/linger/secguard-go/networkactivity"
)

// Defaults for Options left zero.
const (
	defaultProgressInterval = 2 * time.Second
	defaultStatusTimeout    = 2 * time.Minute
	defaultActionTimeout    = 15 * time.Minute
	// maxRereadInterval bounds the backoff of status reads after failures.
	maxRereadInterval = time.Minute
	tailPollInterval  = 100 * time.Millisecond
	// maxEventLine bounds one streamed JSONL event line from a running job.
	maxEventLine = 1 << 20
	// maxStatusOutputBytes bounds a single buffered library status document
	// (aligned with the 4 MiB Runner Gateway frame limit for up to 1024 models).
	maxStatusOutputBytes = 4 << 20
	// defaultEnsureLoadTimeout bounds how long a Run waits for its model to
	// load before it starts.
	defaultEnsureLoadTimeout = 10 * time.Minute
	// firstReadTimeout bounds the status read a Run waits for when the
	// Library has none yet.
	firstReadTimeout = 5 * time.Second
	// defaultIdleUnloadTTL disables automatic idle unload by default so loaded
	// local models remain resident unless a positive Options.IdleUnloadTTL is
	// configured (avoiding half-unloaded state if gateway deregistration fails).
	defaultIdleUnloadTTL time.Duration = 0
	// defaultIdleSweepInterval bounds how often the idle sweeper checks for
	// loaded models past their idle TTL.
	defaultIdleSweepInterval = 30 * time.Second
	// Bounded capture for non-JSON stderr lines written to a job output file.
	maxJobStderrRingLines = 20
	maxJobStderrLineLen   = 400
	maxJobStderrLogLines  = 50
	jobStderrBurstLines   = 5
	jobStderrLogInterval  = 5 * time.Second
)

// Options configures a Library.
type Options struct {
	// StateDirectory locates the managed Pi profile even without a local
	// installation (for example with pluggable backends or remote Kit models).
	// When empty, Tool.StateDirectory is used.
	StateDirectory string
	// Tool is nil on a Computer the installer gave no localmodels tool.
	Tool *Tool
	// ToolHandle provides an atomic swappable tool handle shared across
	// Library, ModelSource, SpeechLibrary, and TtsLibrary. When nil, New wraps
	// Tool in a fresh ToolHandle.
	ToolHandle *ToolHandle
	// Backends lists optional pluggable local inference backends (such as oMLX)
	// whose snapshots and capabilities merge into the Library alongside or
	// independently of the legacy external localmodels Tool.
	Backends []LocalModelBackend
	// Environment is the base process environment of every tool call.
	Environment map[string]string
	// JobDirectory holds the output file of each running download or load.
	JobDirectory string
	// Publish receives every new snapshot, in order. It is called only from
	// Act and Refresh and the jobs they start.
	Publish func(wire.LocalModelsSnapshot)
	// RuntimeChanged is told that a model was loaded or unloaded, which
	// changes the model list Pi reports.
	RuntimeChanged func()
	// CatalogChanged is told that the downloaded library models the Pi
	// catalog lists changed, including on the first read that finds any.
	CatalogChanged func()
	// OnModelUnloaded runs synchronously after a local model is unloaded or
	// removed and purged from pi-home/.pi/agent/models.json, so the Daemon can
	// drop stale provider routing and parked Pi residents before replying.
	OnModelUnloaded func(modelID string)
	// ProgressInterval bounds how often job progress is published.
	ProgressInterval time.Duration
	StatusTimeout    time.Duration
	ActionTimeout    time.Duration
	// EnsureLoadTimeout bounds EnsureLoaded's wait for one model.
	EnsureLoadTimeout time.Duration
	// WarmupPrefix runs post-load static prefix warm-up for models with a Kit plan.
	WarmupPrefix func(ctx context.Context, target PrefixWarmupTarget) (bool, error)
	// WarmupOMLXPrefix runs post-load static prefix warm-up for loaded oMLX models.
	WarmupOMLXPrefix func(ctx context.Context, target PrefixWarmupTarget) (bool, error)
	// OnPrefixWarmupInvalidated runs after releasing Library locks whenever a
	// model's prefix warm-up state is semantically invalidated (empty piModel
	// invalidates all models). Process teardown via Close does not invoke it so
	// persisted pins survive restarts while local model engines stay running.
	OnPrefixWarmupInvalidated func(piModel string)
	// IdleUnloadTTL is how long a loaded model may sit unused before automatic
	// `library unload`. Zero or negative disables idle auto-unload (the default);
	// a positive duration enables the idle sweeper for that idle span.
	IdleUnloadTTL time.Duration
	// IdleSweepInterval controls how often the idle sweeper ticks. Zero uses
	// defaultIdleSweepInterval (30s).
	IdleSweepInterval time.Duration
	// HostTotalMemoryBytes and HostMetalWorkingSetBytes carry optional host
	// unified-memory limits (from sysctl / Metal on Darwin) for 24 GiB safety
	// ceilings when pool metadata omits total bytes.
	HostTotalMemoryBytes     uint64
	HostMetalWorkingSetBytes uint64
	// ManagedPiRoots caches verified managed Pi roots for Run startup sync.
	ManagedPiRoots *ManagedPiRootCache
	// WithPiSettingsSync coordinates managed Pi settings.json writes with an
	// active localmodels source apply when provided.
	WithPiSettingsSync func(func())
	// BeforeModelTeardown runs outside Library locks before an unload or restart.
	BeforeModelTeardown func()
	// MemoryArbiter optionally gates all local model loads, active execution
	// leases, and speculative prefix warm-ups against unified-memory budgets
	// and exclusive multimodal leases. Nil disables arbitration.
	MemoryArbiter MemoryArbiterGuard
	// Now overrides the clock; nil uses time.Now.
	Now func() time.Time
}

// Library publishes the Kit catalog and job events for one Computer.
// The first progress or result event accepts a download or load. An earlier
// error is a refusal. An expired UI deadline stops the answer, not the job.
// Kit workers survive the Daemon. On restart, reconcile their state through
// catalog snapshots until the live work finishes.
type Library struct {
	stateDirectory           string
	remoteChecks             map[string]chan struct{}
	remote                   map[string]*remoteLoad
	toolHandle               *ToolHandle
	backends                 []LocalModelBackend
	environment              map[string]string
	jobDirectory             string
	publish                  func(wire.LocalModelsSnapshot)
	runtimeChanged           func()
	catalogChanged           func()
	onModelUnloaded          func(modelID string)
	progressInterval         time.Duration
	statusTimeout            time.Duration
	actionTimeout            time.Duration
	ensureLoadTimeout        time.Duration
	idleUnloadTTL            time.Duration
	idleSweepInterval        time.Duration
	hostTotalMemoryBytes     uint64
	hostMetalWorkingSetBytes uint64
	managedPiRoots           *ManagedPiRootCache
	withPiSettingsSync       func(func())
	now                      func() time.Time
	healthCheck              func(ctx context.Context, healthURL string) bool
	ctx                      context.Context
	stop                     context.CancelFunc

	// refreshMu serializes status reads so an older read never replaces a
	// newer one, while allowing context-bound callers to abort waiting.
	refreshMu refreshMutex
	// publishMu orders updates of current with their Publish calls.
	publishMu sync.Mutex
	// wg counts the goroutines Close waits for. Every Add happens under mu
	// after checking closed, so none races with Close's Wait.
	wg sync.WaitGroup
	mu sync.Mutex
	// closing is set atomically at the entry of Close before acquiring mu so
	// pre-start critical sections holding mu observe an incoming close before
	// spawning a subprocess.
	closing   atomic.Bool
	closed    bool
	closeDone chan struct{}
	current   *wire.LocalModelsSnapshot
	specs     []DirectPiModelSpec
	specGen   uint64
	// loaded identifies the loaded models of the last status read; nil
	// before the first one.
	loaded *string
	// testWaiting, testInstallerBusy, and testAfterDiskLookup let tests order
	// goroutines deterministically. Nil outside tests.
	testWaiting                     func(id string)
	testInstallerBusy               func()
	testAfterDiskLookup             func()
	testBeforeSelectiveCommitRename func()
	// catalog identifies the models the Pi catalog lists from the last
	// status read (catalogKey); nil before the first one.
	catalog *string
	// unreadable is whether the last status read failed.
	unreadable                   bool
	jobs                         map[string]*job
	cancelledDownloads           map[string]bool
	downloadTracker              *downloadProgressTracker
	probes                       map[string]*activeProbe
	probeAttempts                map[string]probeTarget
	runtimeByModel               map[string]runtimeObservation
	engineTelemetryAuthBackoff   map[string]engineAuthBackoffEntry
	engineTelemetryPreferredAuth map[string]enginePreferredAuthEntry
	warmupPrefix                 func(ctx context.Context, target PrefixWarmupTarget) (bool, error)
	warmupOMLXPrefix             func(ctx context.Context, target PrefixWarmupTarget) (bool, error)
	beforeModelTeardown          func()
	onPrefixWarmupInvalidated    func(piModel string)
	prefetchCancel               context.CancelFunc
	prefetchActive               bool
	prefetchYieldInFlight        int
	prefetchUserPreempt          int
	stagedPrefetchTargets        map[string]string
	prefixWarmupInFlight         map[string][]<-chan struct{}
	prefixWarmups                map[string]*activePrefixWarmup
	prefixWarmed                 map[string]prefixWarmupFingerprint
	prefixWarmupRetries          map[string]prefixWarmupRetryState
	prefixWarmupRetryBaseDelay   time.Duration
	prefixWarmupMaxRetries       int
	// causes holds, by model, the cause the last job's error line gave. The
	// tool's status keeps only the code, so each read puts the cause back on
	// a row that still fails with that code.
	causes        map[string]*wire.LocalModelError
	lastProgress  time.Time
	progressTimer *time.Timer
	// progressTimerID tells a timer callback that already fired whether it
	// is still the pending one.
	progressTimerID uint64
	polling         bool
	// changed is closed and replaced whenever current changes; commits
	// counts those changes.
	changed chan struct{}
	commits uint64
	// leaseChanged is closed and replaced whenever a model's active use leases
	// drop to zero so low-priority background prefix warm-ups wake cleanly.
	leaseChanged chan struct{}
	// idlePreempt holds cancellation handles for low-priority idle warm-up steps
	// (such as background SSD disk pins) so AcquireUse interrupts them immediately.
	idlePreempt map[string][]*idleWarmupHandle
	// jobEnded holds, by model, commits at the moment its last supervised
	// job ended; only a later change reflects that job's outcome.
	jobEnded map[string]uint64
	// ensures serializes EnsureLoaded by model ID.
	ensures map[string]*ensureLoad
	// activity tracks active use leases and last-used timestamps by model ID
	// for idle auto-unload.
	activity map[string]*modelActivity
	// omlxBenchReservations coordinates OM6 benchmark admission with foreground
	// inference lease acquisition under mu without blocking foreground chat.
	omlxBenchReservations       map[*OMLXBackend]*omlxBenchReservation
	omlxBenchGen                uint64
	supplementalForegroundChats int
	// piInstances keeps a stable identity for each continuous model load.
	piInstances map[string]*PiModelInstance
	// kitGate protects child startup, shutdown and legacy pipe I/O. HTTP calls run outside it.
	kitGate         chan struct{}
	kitProcess      *kitProcess
	activeKitCalls  int  // guarded by mu
	kitStopDeferred bool // guarded by mu
	kitSyncPending  bool // guarded by mu
	// unloading tracks per-model reference-counted unload reservations so
	// concurrent unloads, load --unload, resets, and lease acquisition share
	// one atomic barrier under mu. unloadEpoch and unloadConfirmedEpoch track
	// per-model monotonic fences incremented when an unload reservation starts
	// and when an unload is confirmed so a slow pre-unload Refresh never
	// overwrites confirmed idle state back to loaded.
	unloading            map[string]int
	unloadingArb         map[string][]func()
	unloadEpoch          map[string]uint64
	unloadConfirmedEpoch map[string]uint64
	loadCommitEpoch      map[string]uint64
	unloadWaitCh         chan struct{}
	// pendingEngineUpgrades queues owner-requested in-place engine upgrades
	// deferred until the last active inference lease for that model releases.
	pendingEngineUpgrades map[string]pendingEngineUpgrade
	// engineUpgrades tracks live staging/restarting overlays by model ID.
	engineUpgrades map[string]*engineUpgradeOverlay
	// engineUpgradeNotices holds terminal rollback/failure notices overlaid onto
	// engine_update without altering model.State.
	engineUpgradeNotices map[string]*engineUpgradeNotice
	engineUpgradeSeq     uint64
	// activeUpgradeModels reserves per-model engine-upgrade occupancy under
	// l.mu before unlocking for pre-launch and holds it until
	// superviseEngineUpgrade claims engineUpgrades or the child exits (or
	// launch fails). activeUpgradeLaunches counts started engine-upgrade
	// processes after leavePreLaunch until engineUpgrades or child exit.
	activeUpgradeLaunches int
	activeUpgradeModels   map[string]int
	// healthURLs caches validated explicit loopback health_url endpoints from
	// runtime-index.json keyed by model ID so warm-cache health probes honor
	// custom health paths without extra disk I/O.
	healthURLs map[string]cachedHealthEndpoint
	// diskEngines caches Kit serving hints keyed by canonical
	// local Pi model selector for disk-synced models before a Python status
	// snapshot populates current.
	diskEngines map[string]piServingHints
	// settleOnce starts the one installer lock probe; settledCh closes when
	// it ends.
	settleOnce sync.Once
	settledCh  chan struct{}
	// settleWaited reports whether the installer lock probe found the lock
	// busy before settling; postSettleSnapshot reports whether current came
	// from an available status read that started after settling ended.
	settleWaited       bool
	postSettleSnapshot bool
	lastRefreshAt      time.Time
	installerLockWait  time.Duration
	installerLockRetry time.Duration
	kitSetupRunning    bool
	// bgRefreshRunning and bgRefreshPending (guarded by mu) coalesce async
	// background Refresh calls triggered by zero-Python fast paths while
	// ensuring any invalidation arriving mid-refresh triggers one trailing
	// Refresh after the in-flight one finishes.
	bgRefreshRunning bool
	bgRefreshPending bool
	// bgRefreshDelay defers the first background Refresh slightly off the
	// immediate user message -> provider_ready path.
	bgRefreshDelay time.Duration
	// backgroundRefresh overrides RefreshAsync in tests. Nil uses RefreshAsync.
	backgroundRefresh func()
	// lifecycleMu serializes full stop and startup restore operations.
	lifecycleMu sync.Mutex
	// restoreCancels tracks cancel functions for in-flight startup restores so
	// StopAll or Close preempts every restore (whether async or direct) before
	// cancelling pre-launch loads. Guarded by mu.
	activeLoadedPresets   map[string]*ModelPreset
	activePresetGen       map[string]uint64
	nextPresetGen         uint64
	modelBackends         map[string]LocalModelBackend
	ambiguousModelIDs     map[string]bool
	mixedOwnerModelIDs    map[string]bool
	rawPeerClaims         []rawModelOwnershipClaim
	selectiveCommitErrors map[string]*wire.LocalModelError
	// lastKnownProducerClaims retains each producer's ("base" or "backend:<i>")
	// last successfully observed raw model ownership & storage path claims
	// across failed and all-down unavailable refreshes (including rows past the
	// 1,024-row display cap) so a partially recovering producer can never
	// silently claim a model or storage directory owned by a still-down peer,
	// and a re-failing producer only carries forward rows from its authoritative
	// last successful snapshot rather than cumulative HandlesModel state.
	// Guarded by mu; each producer's entry is replaced ONLY on a successful read
	// by that producer.
	lastKnownProducerClaims map[string][]rawModelOwnershipClaim
	jitOrigins              map[string]jitModelOrigin
	restoreCancels          map[uint64]context.CancelFunc
	nextRestoreID           uint64
	// stopGen, stoppingCount, launchCtx/launchCancel, and activePreLaunch/preLaunchZero
	// (all guarded by mu) fence pre-launch startLoad / startJob goroutines
	// against StopAll so a preempted load or download cannot spawn a detached
	// localmodels child after StopAll begins.
	stopGen         uint64
	stoppingCount   int
	launchCtx       context.Context
	launchCancel    context.CancelFunc
	activePreLaunch int
	preLaunchZero   chan struct{}
	// crashRestart coordinates bounded crash auto-restart with epoch fencing
	// and circuit breaking for previously loaded local models. Guarded by mu.
	crashRestart *crashAutoRestartManager
	// loadReservations serializes manual/ensure/automatic loads per model
	// from admission through settled completion. Guarded by mu.
	loadReservations      map[string]*loadReservation
	nextLoadReservationID uint64
	// deferredUpgradeWaiters tracks active per-model waiter tokens waiting for
	// a blocking loadReservation to release before dispatching a queued
	// deferred engine upgrade. Guarded by mu.
	deferredUpgradeWaiters   map[string]uint64
	deferredUpgradeWaiterSeq uint64
	// crashFailureKinds holds producer-typed failure classifications by
	// model, and carriedRows marks rows preserved from cache after a
	// backend read failure (stale: excluded from promotion/stability).
	// Both guarded by mu.
	crashFailureKinds map[string]crashFailureKind
	carriedRows       map[string]bool
	// memoryArbiterGuard holds the optional centralized MemoryArbiterGuard.
	memoryArbiterGuard atomic.Pointer[memoryArbiterHolder]
}

type cachedHealthEndpoint struct {
	baseURL   string
	healthURL string
}

type modelActivity struct {
	activeLeases int
	lastUsedAt   time.Time
}

type job struct {
	action       Action
	cancelled    atomic.Bool
	autoRestart  bool
	ensureOrigin bool
	autoHandle   *crashAutoRestartJobHandle
}

// New returns a Library. Close stops its supervision; jobs keep running.
func New(options Options) *Library {
	ctx, stop := context.WithCancel(context.Background())
	launchCtx, launchCancel := context.WithCancel(ctx)
	idleUnloadTTL := defaultIdleUnloadTTL
	switch {
	case options.IdleUnloadTTL < 0:
		idleUnloadTTL = 0
	case options.IdleUnloadTTL > 0:
		idleUnloadTTL = options.IdleUnloadTTL
	}
	idleSweepInterval := options.IdleSweepInterval
	if idleSweepInterval <= 0 {
		idleSweepInterval = defaultIdleSweepInterval
	}
	nowFunc := options.Now
	if nowFunc == nil {
		nowFunc = time.Now
	}
	var backends []LocalModelBackend
	for _, backend := range options.Backends {
		if backend != nil {
			backends = append(backends, backend)
		}
	}
	handle := options.ToolHandle
	if handle == nil {
		handle = NewToolHandle(options.Tool)
	}
	library := &Library{
		stateDirectory: strings.TrimSpace(options.StateDirectory), remote: make(map[string]*remoteLoad), remoteChecks: make(map[string]chan struct{}),
		toolHandle: handle, backends: backends, environment: options.Environment, jobDirectory: options.JobDirectory,
		publish: options.Publish, runtimeChanged: options.RuntimeChanged, catalogChanged: options.CatalogChanged,
		onModelUnloaded:  options.OnModelUnloaded,
		progressInterval: options.ProgressInterval, statusTimeout: options.StatusTimeout, actionTimeout: options.ActionTimeout,
		ensureLoadTimeout:         options.EnsureLoadTimeout,
		warmupPrefix:              options.WarmupPrefix,
		warmupOMLXPrefix:          options.WarmupOMLXPrefix,
		beforeModelTeardown:       options.BeforeModelTeardown,
		onPrefixWarmupInvalidated: options.OnPrefixWarmupInvalidated,
		idleUnloadTTL:             idleUnloadTTL,
		idleSweepInterval:         idleSweepInterval,
		hostTotalMemoryBytes:      options.HostTotalMemoryBytes,
		hostMetalWorkingSetBytes:  options.HostMetalWorkingSetBytes,
		managedPiRoots:            options.ManagedPiRoots,
		withPiSettingsSync:        options.WithPiSettingsSync,
		now:                       nowFunc, healthCheck: gatewayAnswers, ctx: ctx, stop: stop, jobs: make(map[string]*job), downloadTracker: newDownloadProgressTracker(defaultDownloadStallGrace), probes: make(map[string]*activeProbe), probeAttempts: make(map[string]probeTarget),
		prefixWarmups: make(map[string]*activePrefixWarmup), prefixWarmupInFlight: make(map[string][]<-chan struct{}), prefixWarmed: make(map[string]prefixWarmupFingerprint),
		prefixWarmupRetries: make(map[string]prefixWarmupRetryState),
		causes:              make(map[string]*wire.LocalModelError),
		installerLockWait:   defaultInstallerLockWait, installerLockRetry: defaultInstallerLockRetry, settledCh: make(chan struct{}),
		changed: make(chan struct{}), leaseChanged: make(chan struct{}), idlePreempt: make(map[string][]*idleWarmupHandle), jobEnded: make(map[string]uint64), ensures: make(map[string]*ensureLoad),
		activity: make(map[string]*modelActivity), unloading: make(map[string]int),
		unloadEpoch:             make(map[string]uint64),
		unloadConfirmedEpoch:    make(map[string]uint64),
		loadCommitEpoch:         make(map[string]uint64),
		piInstances:             make(map[string]*PiModelInstance),
		kitGate:                 make(chan struct{}, 1),
		pendingEngineUpgrades:   make(map[string]pendingEngineUpgrade),
		engineUpgrades:          make(map[string]*engineUpgradeOverlay),
		engineUpgradeNotices:    make(map[string]*engineUpgradeNotice),
		activeUpgradeModels:     make(map[string]int),
		healthURLs:              make(map[string]cachedHealthEndpoint),
		diskEngines:             make(map[string]piServingHints),
		bgRefreshDelay:          250 * time.Millisecond,
		launchCtx:               launchCtx,
		launchCancel:            launchCancel,
		crashRestart:            newCrashAutoRestartManager(),
		loadReservations:        make(map[string]*loadReservation),
		deferredUpgradeWaiters:  make(map[string]uint64),
		crashFailureKinds:       make(map[string]crashFailureKind),
		carriedRows:             make(map[string]bool),
		lastKnownProducerClaims: make(map[string][]rawModelOwnershipClaim), jitOrigins: make(map[string]jitModelOrigin),
	}
	if options.MemoryArbiter != nil {
		library.SetMemoryArbiter(options.MemoryArbiter)
	}
	// Managed oMLX runtime restarts (tuning, rollback, reset-to-defaults)
	// fence and drain crash auto-restart through this Library for the
	// whole restart, regardless of which daemon caller drives them.
	for _, backend := range library.backends {
		if omlxBackend, ok := backend.(*OMLXBackend); ok {
			omlxBackend.setRestartFenceHook(library.FenceCrashAutoRestartsForTuning)
		}
	}
	if library.ensureLoadTimeout <= 0 {
		library.ensureLoadTimeout = defaultEnsureLoadTimeout
	}
	if library.progressInterval <= 0 {
		library.progressInterval = defaultProgressInterval
	}
	if library.statusTimeout <= 0 {
		library.statusTimeout = defaultStatusTimeout
	}
	if library.actionTimeout <= 0 {
		library.actionTimeout = defaultActionTimeout
	}
	if library.publish == nil {
		library.publish = func(wire.LocalModelsSnapshot) {}
	}
	if library.runtimeChanged == nil {
		library.runtimeChanged = func() {}
	}
	if library.catalogChanged == nil {
		library.catalogChanged = func() {}
	}
	if library.jobDirectory != "" {
		// Output files of jobs a previous Daemon started are no longer read.
		_ = os.RemoveAll(library.jobDirectory)
	}
	if idleUnloadTTL > 0 || library.hasPerModelIdleTTLPolicy() {
		library.ensureIdleSweeperRunning()
	}
	return library
}

// ToolHandle returns the atomic ToolHandle backing this Library.
func (l *Library) ToolHandle() *ToolHandle {
	if l == nil {
		return nil
	}
	return l.toolHandle
}

// ActiveInferenceLeaseCount reports the total number of active local model
// inference leases across all models. Used by unified 3+1 kit swaps to wait
// for active inference requests to drain without interrupting running turns.
func (l *Library) ActiveInferenceLeaseCount() int {
	if l == nil {
		return 0
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	total := 0
	for _, act := range l.activity {
		if act != nil {
			total += act.activeLeases
		}
	}
	return total
}

func (l *Library) cancelBackgroundPrefetchLocked() {
	if cancel := l.prefetchCancel; cancel != nil {
		l.prefetchCancel = nil
		cancel()
	}
}

// CancelBackgroundEnginePrefetch cancels a background engine prefetch pass.
func (l *Library) CancelBackgroundEnginePrefetch() {
	if l == nil {
		return
	}
	l.mu.Lock()
	l.cancelBackgroundPrefetchLocked()
	l.mu.Unlock()
}

func (l *Library) beginUserPrefetchPreemption() func() {
	if l == nil {
		return func() {}
	}
	l.mu.Lock()
	l.prefetchUserPreempt++
	l.cancelBackgroundPrefetchLocked()
	l.mu.Unlock()
	var once sync.Once
	return func() {
		once.Do(func() {
			l.mu.Lock()
			if l.prefetchUserPreempt > 0 {
				l.prefetchUserPreempt--
			}
			l.mu.Unlock()
		})
	}
}

// ActiveJobCount reports outstanding Kit calls and active download, load,
// unload, pre-launch, or adopted jobs. Active LLM inference leases are
// intentionally excluded so kit hot-swaps never wait on or interrupt chat turns.
func (l *Library) ActiveJobCount() int {
	if l == nil {
		return 0
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	count := len(l.jobs) + l.activePreLaunch + l.activeKitCalls + l.activeUpgradeLaunches + len(l.unloading)
	for id := range l.engineUpgrades {
		if _, counted := l.jobs[id]; !counted {
			count++
		}
	}
	if l.current != nil {
		for i := range l.current.Models {
			if l.isAdoptedJobLocked(&l.current.Models[i]) {
				count++
			}
		}
	}
	return count
}

func (l *Library) isStoppingOrClosed() bool {
	stopping, _ := l.stopState()
	return stopping
}

func (l *Library) stopState() (stopping bool, stopGen uint64) {
	if l == nil {
		return false, 0
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.closed || l.stoppingCount > 0, l.stopGen
}

func (l *Library) currentTool() *Tool {
	if l == nil {
		return nil
	}
	return l.toolHandle.Current()
}

// ManagedPythonPath returns the active Desktop-managed localmodels-python
// interpreter path when installed, or "" otherwise.
func (l *Library) ManagedPythonPath() string {
	tool := l.currentTool()
	if tool == nil {
		return ""
	}
	return strings.TrimSpace(tool.Python)
}

// Close stops supervision and polling, and returns only after the Library's
// goroutines have returned, so nothing it started writes into the job
// directory afterwards. Running jobs (the tool's download and load
// processes) continue.
func (l *Library) Close() {
	if l == nil {
		return
	}
	l.closing.Store(true)
	l.mu.Lock()
	if l.closed {
		done := l.closeDone
		l.mu.Unlock()
		if done != nil {
			<-done
		}
		return
	}
	done := make(chan struct{})
	l.closed = true
	l.closeDone = done
	l.notifyLifecycleWaitersLocked()
	for _, load := range l.remote {
		load.spec.kit.Close()
	}
	clear(l.remote)
	if l.progressTimer != nil {
		l.progressTimer.Stop()
		l.progressTimer = nil
	}
	warmupCancels := l.stopAllPrefixWarmupsLocked()
	l.cancelStartupRestoreLocked()
	l.cancelBackgroundPrefetchLocked()
	clear(l.pendingEngineUpgrades)
	clear(l.deferredUpgradeWaiters)
	closeCrashLogs := l.crashAutoRestartCancelAllLocked("close")
	if l.launchCancel != nil {
		l.launchCancel()
		l.launchCancel = nil
	}
	if l.stop != nil {
		l.stop()
	}
	l.mu.Unlock()
	defer close(done)
	invokeHookSafely("local_models.close_teardown_hook_panic", "", l.notifyBeforeModelTeardown)
	invokeHookSafely("local_models.close_cancel_panic", "", func() {
		invokeCancelFuncs(warmupCancels)
	})
	emitCrashLogEntries(closeCrashLogs)
	l.wg.Wait()
	if len(l.backends) > 0 {
		closeCtx, closeCancel := context.WithTimeout(context.Background(), OMLXDefaultGracefulShutdownTimeout)
		defer closeCancel()
		for _, backend := range l.backends {
			if err := backend.Close(closeCtx); err != nil {
				slog.Warn("local_models.backend_close_failed", "backend", backend.Name(), "error", err)
			}
		}
	}
	l.kitGate <- struct{}{}
	l.stopKitProcess()
	<-l.kitGate
}

func (l *Library) effectiveStateDir() string {
	if l == nil {
		return ""
	}
	if tool := l.currentTool(); tool != nil && strings.TrimSpace(tool.StateDirectory) != "" {
		return tool.StateDirectory
	}
	return l.stateDirectory
}

// HasAnySource reports whether this Library can serve local models via either
// an installed legacy localmodels tool or a registered pluggable backend.
func (l *Library) HasAnySource() bool {
	return l.hasAnySource()
}

func (l *Library) hasAnySource() bool {
	if l == nil {
		return false
	}
	tool := l.currentTool()
	return (tool != nil && tool.installed()) || len(l.backends) > 0
}

// track reserves n goroutines for Close to wait for, or reports false once
// the Library is closed.
func (l *Library) track(n int) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.closed || l.closing.Load() {
		return false
	}
	l.wg.Add(n)
	return true
}

// closedRefusal answers an action that arrives after Close.
var closedRefusal = wire.LocalModelActionRefusal{Code: CodeToolFailed, Detail: "local model supervision has stopped"}

// stoppingRefusal answers a load or download fenced by an in-flight StopAll.
var stoppingRefusal = wire.LocalModelActionRefusal{Code: CodeToolFailed, Detail: "local models are stopping"}

func (l *Library) launchRefusalLocked(gen uint64) *wire.LocalModelActionRefusal {
	if l.closed || l.closing.Load() {
		refusal := closedRefusal
		return &refusal
	}
	if l.stoppingCount > 0 || l.stopGen != gen {
		refusal := stoppingRefusal
		return &refusal
	}
	return nil
}

func (l *Library) checkLaunchAllowed(gen uint64) *wire.LocalModelActionRefusal {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.launchRefusalLocked(gen)
}

func (l *Library) enterPreLaunchLocked() (context.Context, uint64, *wire.LocalModelActionRefusal) {
	if l.closed || l.closing.Load() {
		refusal := closedRefusal
		return nil, 0, &refusal
	}
	if l.stoppingCount > 0 {
		refusal := stoppingRefusal
		return nil, 0, &refusal
	}
	l.cancelBackgroundPrefetchLocked()
	l.wg.Add(1)
	if l.activePreLaunch == 0 {
		l.preLaunchZero = make(chan struct{})
	}
	l.activePreLaunch++
	return l.launchCtx, l.stopGen, nil
}

func (l *Library) enterPreLaunch() (context.Context, uint64, *wire.LocalModelActionRefusal) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.enterPreLaunchLocked()
}

func (l *Library) leavePreLaunchLocked() {
	if l.activePreLaunch > 0 {
		l.activePreLaunch--
	}
	if l.activePreLaunch == 0 && l.preLaunchZero != nil {
		close(l.preLaunchZero)
		l.preLaunchZero = nil
	}
}

func (l *Library) leavePreLaunch() {
	l.mu.Lock()
	l.leavePreLaunchLocked()
	l.mu.Unlock()
}

// beginStopAll cancels any in-flight startup restore and background engine
// prefetch and fences all in-flight and incoming pre-launch startLoad /
// startJob goroutines so none can spawn a detached localmodels child after
// StopAll starts. Cancelling restore contexts before launchCancel ensures a
// preempted RestoreOnStartup observes context.Canceled rather than treating
// stoppingRefusal as a load error and clearing resume-models.json. The
// returned release function must be called when StopAll returns.
func (l *Library) beginStopAll() func() {
	l.mu.Lock()
	l.cancelStartupRestoreLocked()
	l.cancelBackgroundPrefetchLocked()
	clear(l.pendingEngineUpgrades)
	clear(l.deferredUpgradeWaiters)
	var warmupCancels []context.CancelFunc
	for id, active := range l.prefixWarmups {
		delete(l.prefixWarmups, id)
		if active.cancel != nil {
			warmupCancels = append(warmupCancels, active.cancel)
		}
	}
	for id := range l.idlePreempt {
		warmupCancels = append(warmupCancels, l.takeIdlePreemptLocked(id)...)
	}
	for id := range l.prefixWarmupRetries {
		l.clearPrefixWarmupRetryLocked(id)
	}
	clear(l.prefixWarmed)
	stopCrashLogs := l.crashAutoRestartCancelAllLocked("stop_all")
	l.stoppingCount++
	l.stopGen++
	if l.launchCancel != nil {
		l.launchCancel()
		l.launchCancel = nil
	}
	if !l.closed {
		l.launchCtx, l.launchCancel = context.WithCancel(l.ctx)
	}
	l.mu.Unlock()
	invokeHookSafely("local_models.stop_all_cancel_panic", "", func() {
		invokeCancelFuncs(warmupCancels)
	})
	emitCrashLogEntries(stopCrashLogs)

	var once sync.Once
	return func() {
		once.Do(func() {
			l.mu.Lock()
			if l.stoppingCount > 0 {
				l.stoppingCount--
			}
			l.mu.Unlock()
		})
	}
}

// waitPreLaunch waits until all pre-launch startLoad / startJob goroutines
// that entered before StopAll have exited or ctx expires.
func (l *Library) waitPreLaunch(ctx context.Context) {
	for {
		l.mu.Lock()
		ch := l.preLaunchZero
		l.mu.Unlock()
		if ch == nil {
			return
		}
		select {
		case <-ch:
		case <-ctx.Done():
			return
		}
	}
}

// Specs returns the last observed direct-mode Pi specs for loaded local models.
func (l *Library) Specs() []DirectPiModelSpec {
	l.mu.Lock()
	cloned := slices.Clone(l.specs)
	l.mu.Unlock()
	return l.annotateSpecOwnership(cloned)
}

// IsAmbiguousModelID reports whether multiple distinct configured backends
// claimed modelID in the most recent catalog snapshot. Preset writes and
// automatic ownership resolution fail closed on ambiguous IDs regardless of
// backend registration order.
func (l *Library) IsAmbiguousModelID(modelID string) bool {
	if l == nil {
		return false
	}
	id := strings.TrimSpace(modelID)
	if id == "" {
		return false
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.ambiguousModelIDs != nil && l.ambiguousModelIDs[id]
}

// IsMixedOwnerModelID reports whether a base catalog row and a pluggable
// backend claimed modelID with conflicting engine ownership (for example a
// non-oMLX base row colliding with an identically named oMLX backend row).
func (l *Library) IsMixedOwnerModelID(modelID string) bool {
	if l == nil {
		return false
	}
	id := strings.TrimSpace(modelID)
	if id == "" {
		return false
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.mixedOwnerModelIDs != nil && l.mixedOwnerModelIDs[id]
}

// omlxCatalogEligibilityView captures a single coherent post-refresh snapshot
// together with raw pre-collapse ambiguity, mixed-owner conflicts, carried
// freshness markers, backend producer ownership, and pre-truncation/pre-restore
// raw peer ownership & path claims under one mutex hold.
type omlxCatalogEligibilityView struct {
	snap          *wire.LocalModelsSnapshot
	ambiguous     map[string]bool
	mixedOwner    map[string]bool
	carried       map[string]bool
	backends      map[string]LocalModelBackend
	rawPeerClaims []rawModelOwnershipClaim
}

func (l *Library) eligibilityViewLocked() omlxCatalogEligibilityView {
	var snapCopy *wire.LocalModelsSnapshot
	if l.current != nil {
		cloned := cloneSnapshot(*l.current)
		snapCopy = &cloned
	}
	return omlxCatalogEligibilityView{
		snap:          snapCopy,
		ambiguous:     maps.Clone(l.ambiguousModelIDs),
		mixedOwner:    maps.Clone(l.mixedOwnerModelIDs),
		carried:       maps.Clone(l.carriedRows),
		backends:      maps.Clone(l.modelBackends),
		rawPeerClaims: cloneRawModelOwnershipClaims(l.rawPeerClaims),
	}
}

func (l *Library) currentEligibilityView() omlxCatalogEligibilityView {
	if l == nil {
		return omlxCatalogEligibilityView{}
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.eligibilityViewLocked()
}

func (l *Library) freshUniqueOMLXCatalogView(ctx context.Context) omlxCatalogEligibilityView {
	if l == nil {
		return omlxCatalogEligibilityView{}
	}
	if l.Snapshot() == nil {
		l.Refresh(ctx)
	}
	return l.currentEligibilityView()
}

func evaluateOMLXCatalogEligibility(view omlxCatalogEligibilityView, modelID string) (*wire.LocalModel, string, string) {
	id := strings.TrimSpace(modelID)
	if id == "" || view.snap == nil || !view.snap.Available {
		return nil, "invalid_model_id", "Model identifier is not present in the local model catalog."
	}
	if view.ambiguous != nil && view.ambiguous[id] {
		return nil, "ambiguous_model_id", "Model identifier is served by multiple local model entries."
	}
	if view.mixedOwner != nil && view.mixedOwner[id] {
		return nil, "ambiguous_model_id", "Model identifier has conflicting engine ownership across local catalog sources."
	}
	if view.carried != nil && view.carried[id] {
		return nil, "model_stale_unavailable", "Model catalog entry is stale after a local backend read failure."
	}
	var (
		matched *wire.LocalModel
		count   int
	)
	for i := range view.snap.Models {
		if view.snap.Models[i].ID == id {
			count++
			if matched == nil {
				copied := view.snap.Models[i]
				matched = &copied
			}
		}
	}
	if count > 1 {
		return nil, "ambiguous_model_id", "Model identifier is ambiguous across multiple local catalog entries."
	}
	if count == 0 || matched == nil {
		return nil, "invalid_model_id", "Model identifier is not present in the local model catalog."
	}
	if view.backends != nil {
		if producer := view.backends[id]; producer != nil {
			if _, isOMLX := producer.(*OMLXBackend); !isOMLX {
				return nil, "model_not_omlx", "Model identifier is owned by a non-oMLX engine."
			}
			if !isStrictOMLXEngine(matched.Engine) {
				return nil, "ambiguous_model_id", "Model identifier has conflicting non-oMLX catalog metadata."
			}
			return matched, "", ""
		}
	}
	if !isStrictOMLXEngine(matched.Engine) {
		return nil, "model_not_omlx", "Model identifier is not an oMLX-owned catalog entry."
	}
	return matched, "", ""
}

func (l *Library) backendProducerForModel(modelID string) LocalModelBackend {
	if l == nil {
		return nil
	}
	id := strings.TrimSpace(modelID)
	if id == "" {
		return nil
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.ambiguousModelIDs != nil && l.ambiguousModelIDs[id] {
		return nil
	}
	if l.modelBackends == nil {
		return nil
	}
	return l.modelBackends[id]
}

func (l *Library) omlxBackendForModel(modelID string, row *wire.LocalModel) *OMLXBackend {
	if l == nil {
		return nil
	}
	if l.IsAmbiguousModelID(modelID) {
		return nil
	}
	if row == nil && strings.TrimSpace(modelID) != "" {
		if snap := l.Snapshot(); snap != nil {
			id := strings.TrimSpace(modelID)
			for i := range snap.Models {
				if snap.Models[i].ID == id {
					copied := snap.Models[i]
					row = &copied
					break
				}
			}
		}
	}
	if producer := l.backendProducerForModel(modelID); producer != nil {
		if omlx, ok := producer.(*OMLXBackend); ok {
			return omlx
		}
		return nil
	}
	omlxList := l.OMLXBackends()
	if len(omlxList) == 0 {
		return nil
	}
	if row != nil {
		var matched *OMLXBackend
		for _, b := range omlxList {
			if b.HandlesModel(*row) {
				if matched != nil {
					// Ambiguous multi-oMLX ownership: fail closed.
					return nil
				}
				matched = b
			}
		}
		if matched != nil {
			return matched
		}
		if row.Endpoint != nil && strings.TrimSpace(row.Endpoint.BaseURL) != "" {
			want := normalizeEndpointURL(row.Endpoint.BaseURL)
			for _, b := range omlxList {
				if normalizeEndpointURL(b.BaseURL()+"/v1") == want {
					return b
				}
			}
		}
	}
	if len(omlxList) == 1 {
		if row == nil || NormalizePresetEngine(row.Engine) == EngineOMLX {
			return omlxList[0]
		}
	}
	return nil
}

func (l *Library) omlxBackendForSpec(modelID, baseURL string) *OMLXBackend {
	if producer := l.backendProducerForModel(modelID); producer != nil {
		omlx, _ := producer.(*OMLXBackend)
		return omlx
	}
	omlxList := l.OMLXBackends()
	if len(omlxList) == 0 {
		return nil
	}
	if base := strings.TrimSpace(baseURL); base != "" {
		want := normalizeEndpointURL(base)
		for _, b := range omlxList {
			if normalizeEndpointURL(b.BaseURL()+"/v1") == want || normalizeEndpointURL(b.BaseURL()) == want {
				return b
			}
		}
	}
	if len(omlxList) == 1 {
		return omlxList[0]
	}
	return nil
}

func (l *Library) annotateSpecOwnership(specs []DirectPiModelSpec) []DirectPiModelSpec {
	return l.annotateSpecOwnershipWithMeta(specs, nil)
}

func (l *Library) annotateSpecOwnershipWithMeta(specs []DirectPiModelSpec, meta *pendingSnapshotMeta) []DirectPiModelSpec {
	if l == nil || len(specs) == 0 {
		return specs
	}
	usePending := meta != nil && meta.hasData
	isAmbiguous := func(modelID string) bool {
		id := strings.TrimSpace(modelID)
		if id == "" {
			return false
		}
		if usePending {
			return (meta.ambiguousIDs != nil && meta.ambiguousIDs[id]) ||
				(meta.mixedOwnerIDs != nil && meta.mixedOwnerIDs[id])
		}
		return l.IsAmbiguousModelID(id) || l.IsMixedOwnerModelID(id)
	}
	backendForSpec := func(modelID, baseURL string) *OMLXBackend {
		if usePending {
			id := strings.TrimSpace(modelID)
			if id != "" && (meta.ambiguousIDs == nil || !meta.ambiguousIDs[id]) && meta.producerByID != nil {
				if producer := meta.producerByID[id]; producer != nil {
					omlx, _ := producer.(*OMLXBackend)
					return omlx
				}
			}
			omlxList := l.OMLXBackends()
			if len(omlxList) == 0 {
				return nil
			}
			if base := strings.TrimSpace(baseURL); base != "" {
				want := normalizeEndpointURL(base)
				for _, b := range omlxList {
					if normalizeEndpointURL(b.BaseURL()+"/v1") == want || normalizeEndpointURL(b.BaseURL()) == want {
						return b
					}
				}
			}
			if len(omlxList) == 1 {
				return omlxList[0]
			}
			return nil
		}
		return l.omlxBackendForSpec(modelID, baseURL)
	}
	out := make([]DirectPiModelSpec, len(specs))
	copy(out, specs)
	for i := range out {
		modelID := out[i].presetModelID()
		if isAmbiguous(modelID) {
			managed := false
			out[i].Managed = &managed
			continue
		}
		norm := NormalizePresetEngine(out[i].Engine)
		if norm == EngineOMLX {
			producer := backendForSpec(modelID, out[i].BaseURL)
			// Preserve an explicit Managed flag set by the producing backend
			// (for example Managed=false from an attached read-only oMLX
			// instance) instead of overwriting it from the first registered
			// backend.
			if out[i].Managed == nil {
				managed := producer != nil && producer.IsManaged()
				out[i].Managed = &managed
			}
			if producer != nil && out[i].NativeContextTokens == 0 {
				out[i].NativeContextTokens = producer.NativeContextTokens(modelID)
			}
		} else if isExternalReadOnlyEngine(norm, true) {
			managed := false
			out[i].Managed = &managed
		}
	}
	return out
}

// RefreshAsync schedules a coalesced background Refresh off the caller's
// critical path so full catalog and pool metadata are populated without
// blocking user requests. If another RefreshAsync arrives while one is already
// running, a single trailing Refresh runs immediately afterwards so post-unload
// or post-switch state is never overwritten by an older in-flight read.
func (l *Library) RefreshAsync() {
	if !l.hasAnySource() {
		return
	}
	l.mu.Lock()
	if l.closed {
		l.mu.Unlock()
		return
	}
	l.bgRefreshPending = true
	if l.bgRefreshRunning {
		l.mu.Unlock()
		return
	}
	l.bgRefreshRunning = true
	l.wg.Add(1)
	delay := l.bgRefreshDelay
	l.mu.Unlock()

	go func() {
		defer l.wg.Done()
		stopped := false
		defer func() {
			if stopped {
				return
			}
			l.mu.Lock()
			l.bgRefreshRunning = false
			if l.closed || l.ctx.Err() != nil {
				l.bgRefreshPending = false
			}
			l.mu.Unlock()
		}()
		first := true
		for {
			if first && delay > 0 {
				timer := time.NewTimer(delay)
				select {
				case <-l.ctx.Done():
					timer.Stop()
					return
				case <-timer.C:
				}
			}
			first = false
			l.mu.Lock()
			if l.closed || l.ctx.Err() != nil || !l.bgRefreshPending {
				l.bgRefreshRunning = false
				if l.closed || l.ctx.Err() != nil {
					l.bgRefreshPending = false
				}
				stopped = true
				l.mu.Unlock()
				return
			}
			l.bgRefreshPending = false
			l.mu.Unlock()
			l.Refresh(l.ctx)
		}
	}()
}

func (l *Library) scheduleBackgroundRefresh() {
	if l.backgroundRefresh != nil {
		l.backgroundRefresh()
		return
	}
	l.RefreshAsync()
}

type diskLoadedFastPathOptions struct {
	touchActivity   bool
	scheduleRefresh bool
}

func (l *Library) recordHealthURL(rec diskModelRecord) {
	if l == nil || rec.ID == "" || strings.TrimSpace(rec.HealthURL) == "" {
		return
	}
	base := rec.effectiveBaseURL()
	health := rec.healthURL()
	if base == "" || health == "" {
		return
	}
	l.mu.Lock()
	if l.healthURLs == nil {
		l.healthURLs = make(map[string]cachedHealthEndpoint)
	}
	l.healthURLs[rec.ID] = cachedHealthEndpoint{baseURL: base, healthURL: health}
	l.mu.Unlock()
}

func (l *Library) recordHealthURLIfStopGen(rec diskModelRecord, expectedStopGen uint64) bool {
	if l == nil {
		return false
	}
	base := rec.effectiveBaseURL()
	health := rec.healthURL()
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.closed || l.stoppingCount > 0 || l.stopGen != expectedStopGen {
		return false
	}
	if rec.ID != "" && strings.TrimSpace(rec.HealthURL) != "" && base != "" && health != "" {
		if l.healthURLs == nil {
			l.healthURLs = make(map[string]cachedHealthEndpoint)
		}
		l.healthURLs[rec.ID] = cachedHealthEndpoint{baseURL: base, healthURL: health}
	}
	return true
}

// tryDiskLoadedFastPath checks whether rec is a loaded on-disk model whose
// validated loopback /health endpoint answers 200 (300ms timeout, no proxy)
// and, if so, ensures pi-home/.pi/agent/models.json is synced.
func (l *Library) tryDiskLoadedFastPath(
	ctx context.Context,
	scan diskScanResult,
	rec diskModelRecord,
	opts diskLoadedFastPathOptions,
) bool {
	// A disk record cannot authenticate the live supervised process.
	if rec.State != "loaded" || l.currentTool().hasModelServer() {
		return false
	}
	l.mu.Lock()
	unloading := l.isUnloadingLocked(rec.ID)
	_, jobRunning := l.jobs[rec.ID]
	_, probing := l.probes[rec.ID]
	stopping := l.closed || l.stoppingCount > 0
	startStopGen := l.stopGen
	l.mu.Unlock()
	if unloading || jobRunning || probing || stopping {
		return false
	}
	healthURL := rec.healthURL()
	if healthURL == "" || !l.probeHealth(ctx, healthURL) {
		return false
	}
	if !l.recordHealthURLIfStopGen(rec, startStopGen) {
		return false
	}
	spec, ok := rec.toDirectPiSpec()
	if !ok {
		return false
	}
	l.ensureDiskPiProfileSynced(scan.records, spec, startStopGen)
	if opts.touchActivity && !l.touchActivityIfNotUnloading(rec.ID) {
		return false
	}
	if opts.scheduleRefresh {
		l.scheduleBackgroundRefresh()
	}
	return true
}

// directLoadStateFromDisk reports whether rec can bypass a pre-load
// `library status` fork and go straight to `library load <id>` (or immediate
// MODEL_NOT_DOWNLOADED for stopped downloads / INVALID_STATE for retired
// models). Loaded/starting records whose fast /health probe missed and
// HEALTH_CHECK_FAILED records fall through to Refresh so library status (2s
// probe) and needsUnloadBeforeLoad handle recovery authoritatively.
func (l *Library) directLoadStateFromDisk(ctx context.Context, rec diskModelRecord) (string, bool) {
	tool := l.currentTool()
	if ctx.Err() != nil || tool == nil {
		return "", false
	}
	l.mu.Lock()
	unloading := l.isUnloadingLocked(rec.ID)
	_, jobRunning := l.jobs[rec.ID]
	_, probing := l.probes[rec.ID]
	l.mu.Unlock()
	if unloading || jobRunning || probing || hasDiskJobFile(tool.StateDirectory, rec.ID) {
		return "", false
	}
	switch rec.State {
	case "idle":
		return "idle", true
	case "failed":
		if rec.ErrorCode == "" || rec.ErrorCode == "HEALTH_CHECK_FAILED" {
			return "", false
		}
		if slices.Contains(stoppedDownloadCodes, rec.ErrorCode) {
			return stateDownloadStopped, true
		}
		if rec.ErrorCode == "INVALID_STATE" {
			return stateInvalidState, true
		}
		return "failed", true
	default:
		return "", false
	}
}

// BootstrapDiskFastPath scans on-disk library records and ensures any already
// loaded, healthy local model is materialized in pi-home/.pi/agent/models.json
// without spawning Python.
func (l *Library) BootstrapDiskFastPath(ctx context.Context) {
	tool := l.currentTool()
	if tool == nil || !tool.installed() || tool.StateDirectory == "" || tool.hasModelServer() {
		return
	}
	stopping, startStopGen := l.stopState()
	if stopping {
		return
	}
	scan := readDiskModelRecords(tool.StateDirectory)
	for _, rec := range scan.records {
		if ctx.Err() != nil {
			return
		}
		if rec.State != "loaded" {
			continue
		}
		healthURL := rec.healthURL()
		if healthURL == "" || !l.probeHealth(ctx, healthURL) {
			continue
		}
		if !l.recordHealthURLIfStopGen(rec, startStopGen) {
			return
		}
		if spec, ok := rec.toDirectPiSpec(); ok {
			l.ensureDiskPiProfileSynced(scan.records, spec, startStopGen)
		}
	}
}

// PublishCachedIfFresh republishes the cached library snapshot on Gateway
// reconnect when it is recent and still matches on-disk records and loopback
// engine health, avoiding a cold Python `library status` fork.
func (l *Library) PublishCachedIfFresh(ctx context.Context) bool {
	if l == nil {
		return false
	}
	tool := l.currentTool()
	if tool == nil || !tool.installed() {
		l.Refresh(ctx)
		return true
	}
	if tool.ownsLifecycle() {
		// Let the HTTP catalog verify current loads instead of probing engine ports.
		return false
	}
	l.mu.Lock()
	if l.closed || l.current == nil || !l.current.Available {
		l.mu.Unlock()
		return false
	}
	snapshotTrusted := !l.settleWaited || l.postSettleSnapshot
	if !snapshotTrusted || l.lastRefreshAt.IsZero() || l.now().Sub(l.lastRefreshAt) > welcomeSnapshotCacheTTL {
		l.mu.Unlock()
		return false
	}
	if len(l.jobs) > 0 || len(l.unloading) > 0 || len(l.engineUpgrades) > 0 || len(l.activeUpgradeModels) > 0 || len(l.pendingEngineUpgrades) > 0 || l.hasAdoptedJobLocked(*l.current) {
		l.mu.Unlock()
		return false
	}
	cached := cloneSnapshot(*l.current)
	cachedCommits := l.commits
	l.mu.Unlock()

	if hasAnyDiskJobFiles(tool.StateDirectory) {
		return false
	}
	scan := readDiskModelRecords(tool.StateDirectory)
	if scan.hadParseErrors {
		return false
	}
	cachedLoaded := make(map[string]struct{})
	for _, row := range cached.Models {
		if row.State != "loaded" {
			continue
		}
		healthy := false
		if rec, found := matchDiskModelByID(scan.records, row.ID); found && rec.State == "loaded" && row.Endpoint != nil &&
			rec.effectiveBaseURL() == normalizeEndpointURL(row.Endpoint.BaseURL) && strings.TrimSpace(rec.HealthURL) != "" {
			if healthURL := rec.healthURL(); healthURL != "" && l.probeHealth(ctx, healthURL) {
				l.recordHealthURL(rec)
				healthy = true
			}
		} else {
			healthy = l.cachedLoadedHealthy(ctx, row)
		}
		if !healthy {
			return false
		}
		cachedLoaded[row.ID] = struct{}{}
	}
	if scan.dirExists {
		diskLoaded := make(map[string]struct{})
		for _, rec := range scan.records {
			if rec.State == "loaded" {
				diskLoaded[rec.ID] = struct{}{}
			}
		}
		if len(diskLoaded) != len(cachedLoaded) {
			return false
		}
		for id := range diskLoaded {
			if _, ok := cachedLoaded[id]; !ok {
				return false
			}
		}
	}

	l.publishMu.Lock()
	defer l.publishMu.Unlock()
	l.mu.Lock()
	closed := l.closed
	newerCommitted := l.commits != cachedCommits
	l.mu.Unlock()
	if closed {
		return false
	}
	if newerCommitted {
		// A concurrent Refresh or Act already committed and published a newer
		// snapshot on the live stream while we probed; do not overwrite it.
		return true
	}
	l.publishSafely(cached)
	return true
}

func mergeLoadedSpecsInto(existing, incoming []DirectPiModelSpec) []DirectPiModelSpec {
	if len(existing) == 0 {
		return slices.Clone(incoming)
	}
	out := slices.Clone(existing)
	for _, spec := range incoming {
		idx := slices.IndexFunc(out, func(cur DirectPiModelSpec) bool {
			return sameLocalPiModel(cur.PiModel, spec.PiModel) || (cur.Provider != "" && cur.Provider == spec.Provider && cur.Model == spec.Model)
		})
		if idx >= 0 {
			out[idx] = spec
		} else {
			out = append(out, spec)
		}
	}
	return out
}

func canonicalSpecPiModel(s DirectPiModelSpec) string {
	if strings.TrimSpace(s.PiModel) != "" {
		return s.PiModel
	}
	if s.Provider != "" && s.Model != "" {
		return s.Provider + "/" + s.Model
	}
	return ""
}

func sameDirectPiSpecConfig(a, b DirectPiModelSpec) bool {
	return a.Provider == b.Provider &&
		a.Model == b.Model &&
		sameLocalPiModel(canonicalSpecPiModel(a), canonicalSpecPiModel(b)) &&
		normalizeProviderBaseURLForMatch(a.BaseURL) == normalizeProviderBaseURLForMatch(b.BaseURL) &&
		a.ContextTokens == b.ContextTokens &&
		strings.TrimSpace(a.API) == strings.TrimSpace(b.API) &&
		a.Vision == b.Vision &&
		strings.TrimSpace(a.Name) == strings.TrimSpace(b.Name) &&
		strings.TrimSpace(a.APIKeyFile) == strings.TrimSpace(b.APIKeyFile) &&
		strings.TrimSpace(a.DefaultEffort) == strings.TrimSpace(b.DefaultEffort) &&
		reflect.DeepEqual(a.Adapter, b.Adapter) &&
		slices.Equal(a.Efforts, b.Efforts)
}

func (l *Library) ensureDiskPiProfileSynced(records []diskModelRecord, targetSpec DirectPiModelSpec, expectedStopGen uint64) {
	tool := l.currentTool()
	if tool == nil || tool.StateDirectory == "" {
		return
	}
	stateDir := tool.StateDirectory
	if targetSpec.PiModel == "" && targetSpec.Provider != "" && targetSpec.Model != "" {
		targetSpec.PiModel = targetSpec.Provider + "/" + targetSpec.Model
	}
	l.mu.Lock()
	if l.closed || l.stoppingCount > 0 || l.stopGen != expectedStopGen {
		l.mu.Unlock()
		return
	}
	l.recordDiskEnginesLocked(records)
	if rec, ok := matchDiskModelByPiModel(records, targetSpec.PiModel); ok {
		l.observePiModelLocked(rec.ID, targetSpec.PiModel, targetSpec.BaseURL)
		l.syncKitProcessLocked()
	}
	// Merge only targetSpec (never pre-unload disk records) and do not bump
	// specGen so an authoritative Refresh still prunes unloaded providers.
	l.specs = mergeLoadedSpecsInto(l.specs, []DirectPiModelSpec{targetSpec})
	l.mu.Unlock()
	if managedPiMatchesLocalSpec(stateDir, targetSpec) {
		return
	}
	syncProfile := func() {
		l.mu.Lock()
		stillCurrent := !l.closed && l.stoppingCount == 0 && l.stopGen == expectedStopGen && slices.ContainsFunc(l.specs, func(s DirectPiModelSpec) bool {
			return sameDirectPiSpecConfig(s, targetSpec)
		})
		l.mu.Unlock()
		if !stillCurrent {
			return
		}
		if _, _, err := upsertLocalPiModelSpecsWithActivePresets(stateDir, resolveUserHomeFromEnv(l.environment), []DirectPiModelSpec{targetSpec}, "", l.activeLoadedPresetsSnapshot()); err != nil {
			slog.Warn("local_models.pi_profile_sync_failed", "error", err)
		}
	}
	l.runWithPiSettingsSync("local_models.pi_profile_sync_panic", syncProfile)
}

// FastLoadedSpecsForApply returns loaded DirectPiModelSpecs and (when
// localModelID is set) its pi_model using cached state or on-disk records +
// loopback /health, avoiding a synchronous Python `library status` fork during
// ModelSource.Apply.
func (l *Library) FastLoadedSpecsForApply(ctx context.Context, localModelID string) (specs []DirectPiModelSpec, preferredPiModel string, ok bool) {
	if l == nil || !l.hasAnySource() {
		return nil, "", false
	}
	tool := l.currentTool()
	l.mu.Lock()
	read := l.current != nil
	known := read && l.current.Available
	snapshotTrusted := !l.settleWaited || l.postSettleSnapshot
	var cachedSnapshot wire.LocalModelsSnapshot
	if known {
		cachedSnapshot = cloneSnapshot(*l.current)
	}
	cachedSpecs := slices.Clone(l.specs)
	unloadingTarget := localModelID != "" && (l.isUnloadingLocked(localModelID) || l.isEngineRestartingLocked(localModelID))
	l.mu.Unlock()
	if unloadingTarget || slices.ContainsFunc(cachedSpecs, DirectPiModelSpec.kitExited) {
		return nil, "", false
	}
	if known && snapshotTrusted {
		effectiveSpecs := l.annotateSpecOwnership(specsFromSnapshot(l.effectiveStateDir(), cachedSnapshot, cachedSpecs))
		if localModelID != "" {
			index := slices.IndexFunc(cachedSnapshot.Models, func(model wire.LocalModel) bool { return model.ID == localModelID })
			if index >= 0 {
				row := cachedSnapshot.Models[index]
				if row.State == "loaded" && row.PiModel != "" && l.cachedLoadedHealthy(ctx, row) &&
					slices.ContainsFunc(effectiveSpecs, func(s DirectPiModelSpec) bool { return sameLocalPiModel(s.PiModel, row.PiModel) }) {
					return effectiveSpecs, row.PiModel, true
				}
			}
		} else {
			loadedCount := 0
			allHealthy := true
			for _, row := range cachedSnapshot.Models {
				if row.State != "loaded" {
					continue
				}
				loadedCount++
				if !l.cachedLoadedHealthy(ctx, row) {
					allHealthy = false
					break
				}
			}
			if loadedCount > 0 && allHealthy && len(effectiveSpecs) > 0 {
				return effectiveSpecs, "", true
			}
		}
	}

	if tool == nil || !tool.installed() || tool.StateDirectory == "" || tool.hasModelServer() {
		return nil, "", false
	}
	if localModelID != "" {
		scan, rec, found := findDiskModelByID(tool.StateDirectory, localModelID)
		if !found || rec.State != "loaded" {
			return nil, "", false
		}
		healthURL := rec.healthURL()
		if healthURL == "" || !l.probeHealth(ctx, healthURL) {
			return nil, "", false
		}
		l.recordHealthURL(rec)
		targetSpec, specOK := rec.toDirectPiSpec()
		if !specOK {
			return nil, "", false
		}
		if known {
			// If l.current already holds a stale or contradictory row for this
			// model (e.g. previously "absent" with empty pi_model) or another
			// row claiming the same pi_model, fall back to Refresh so
			// verifyLocalModelTarget checks a consistent snapshot.
			for _, row := range cachedSnapshot.Models {
				if row.ID == localModelID {
					if row.PiModel == "" || !sameLocalPiModel(row.PiModel, targetSpec.PiModel) {
						return nil, "", false
					}
					continue
				}
				if row.PiModel != "" && sameLocalPiModel(row.PiModel, targetSpec.PiModel) {
					return nil, "", false
				}
			}
		}
		loadedSpecs := collectLoadedDiskSpecs(scan.records, targetSpec)
		l.mu.Lock()
		l.recordDiskEnginesLocked(scan.records)
		l.specs = loadedSpecs
		l.mu.Unlock()
		if !read || !snapshotTrusted {
			l.scheduleBackgroundRefresh()
		}
		return loadedSpecs, targetSpec.PiModel, true
	}

	scan := readDiskModelRecords(tool.StateDirectory)
	var loadedSpecs []DirectPiModelSpec
	for _, rec := range scan.records {
		if rec.State != "loaded" {
			continue
		}
		l.mu.Lock()
		recUnloading := l.isUnloadingLocked(rec.ID) || l.isEngineRestartingLocked(rec.ID)
		l.mu.Unlock()
		if recUnloading {
			return nil, "", false
		}
		healthURL := rec.healthURL()
		if healthURL == "" || !l.probeHealth(ctx, healthURL) {
			return nil, "", false
		}
		l.recordHealthURL(rec)
		spec, specOK := rec.toDirectPiSpec()
		if !specOK {
			return nil, "", false
		}
		loadedSpecs = append(loadedSpecs, spec)
	}
	if len(loadedSpecs) == 0 {
		return nil, "", false
	}
	l.mu.Lock()
	l.recordDiskEnginesLocked(scan.records)
	l.specs = loadedSpecs
	l.mu.Unlock()
	if !read || !snapshotTrusted {
		l.scheduleBackgroundRefresh()
	}
	return loadedSpecs, "", true
}

// refreshMutex is a zero-value-usable, context-cancellable binary mutex for
// serializing Library status reads while remaining compatible with Lock,
// TryLock, and Unlock callers.
type refreshMutex struct {
	initOnce sync.Once
	ch       chan struct{}
}

func (m *refreshMutex) tokenCh() chan struct{} {
	m.initOnce.Do(func() {
		m.ch = make(chan struct{}, 1)
	})
	return m.ch
}

func (m *refreshMutex) Lock() {
	m.tokenCh() <- struct{}{}
}

func (m *refreshMutex) TryLock() bool {
	select {
	case m.tokenCh() <- struct{}{}:
		return true
	default:
		return false
	}
}

func (m *refreshMutex) LockContext(ctx context.Context) error {
	if ctx != nil && ctx.Err() != nil {
		return ctx.Err()
	}
	ch := m.tokenCh()
	select {
	case ch <- struct{}{}:
		return nil
	default:
	}
	if ctx == nil {
		ch <- struct{}{}
		return nil
	}
	select {
	case ch <- struct{}{}:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

func (m *refreshMutex) Unlock() {
	select {
	case <-m.tokenCh():
	default:
		panic("localmodels: unlock of unlocked refreshMutex")
	}
}

// Refresh reads the library now, syncs the managed direct-Pi local model
// profile, publishes the snapshot, and returns it.
func (l *Library) Refresh(ctx context.Context) wire.LocalModelsSnapshot {
	return l.refreshWithAllowedProbe(ctx, "")
}

// refreshAfterModelTransition runs a full status Refresh while allowing
// concurrency and serving-slot reconciliation for allowProbeModel even though
// its transition lease barrier is still held. This ensures post-upgrade and
// post-reload snapshots publish the live serving slot count before leases open.
func (l *Library) refreshAfterModelTransition(ctx context.Context, allowProbeModel string) wire.LocalModelsSnapshot {
	return l.refreshWithAllowedProbe(ctx, strings.TrimSpace(allowProbeModel))
}

// publishSafely invokes l.publish while isolating any panic from the
// subscriber callback so a throwing listener cannot crash timer goroutines or
// abort snapshot commits and lifecycle transitions.
func (l *Library) publishSafely(snapshot wire.LocalModelsSnapshot) {
	if l == nil || l.publish == nil {
		return
	}
	invokeHookSafely("local_models.publish_panic", "", func() {
		l.publish(snapshot)
	})
}

// runWithPiSettingsSync runs fn through l.withPiSettingsSync when configured
// (or directly when unset) while isolating any panic so a throwing settings
// sync coordinator never aborts a snapshot commit or transition cleanup.
func (l *Library) runWithPiSettingsSync(event string, fn func()) bool {
	if fn == nil {
		return false
	}
	if l != nil && l.withPiSettingsSync != nil {
		return invokeHookSafely(event, "", func() {
			l.withPiSettingsSync(fn)
		})
	}
	return invokeHookSafely(event, "", fn)
}

// detachProbeCancelLocked removes any active concurrency probe and cached
// runtime observation for modelID under l.mu and returns its cancel callback
// to be invoked AFTER unlocking l.mu so a panicking or re-entrant probe cancel
// can never deadlock l.mu or bypass caller rollback defers.
func (l *Library) detachProbeCancelLocked(modelID string) context.CancelFunc {
	if modelID == "" {
		return nil
	}
	delete(l.probeAttempts, modelID)
	delete(l.runtimeByModel, modelID)
	active, ok := l.probes[modelID]
	if !ok {
		return nil
	}
	delete(l.probes, modelID)
	return active.cancel
}

// cancelProbeOutsideLock detaches any active concurrency probe for modelID
// under l.mu and invokes its cancel callback after releasing l.mu.
func (l *Library) cancelProbeOutsideLock(modelID string) bool {
	if modelID == "" {
		return false
	}
	l.mu.Lock()
	cancel := l.detachProbeCancelLocked(modelID)
	l.mu.Unlock()
	if cancel == nil {
		return false
	}
	cancel()
	return true
}

// commitAfterModelTransition runs refreshAfterModelTransition while keeping
// the caller's transition lease barrier held. If Refresh panics before
// committing a fresh snapshot, it fails closed by clearing stale loaded state
// for modelID and publishing the updated snapshot before leases can reopen.
func (l *Library) commitAfterModelTransition(ctx context.Context, modelID, panicEvent string) (snap wire.LocalModelsSnapshot, panicked bool) {
	return l.commitAfterModelTransitionWithReleaseLocked(ctx, modelID, panicEvent, nil)
}

// commitAfterModelTransitionWithReleaseLocked behaves like
// commitAfterModelTransition and, when beforePublishLocked is non-nil, invokes
// it under l.mu right after the post-transition snapshot commits to l.current
// and right before releasing l.mu and publishing the snapshot so subscribers
// and ActiveJobCount observe the released transition barrier consistently.
func (l *Library) commitAfterModelTransitionWithReleaseLocked(
	ctx context.Context,
	modelID, panicEvent string,
	beforePublishLocked func(),
) (snap wire.LocalModelsSnapshot, panicked bool) {
	panicked = invokeHookSafely(panicEvent, modelID, func() {
		snap = l.refreshWithAllowedProbeAndHook(ctx, strings.TrimSpace(modelID), beforePublishLocked)
	})
	if !panicked {
		return snap, false
	}
	if strings.TrimSpace(modelID) != "" {
		l.markModelsUnloadedWithLoadEpoch(map[string]struct{}{modelID: {}}, nil)
		l.publishMu.Lock()
		var toPublish *wire.LocalModelsSnapshot
		l.mu.Lock()
		if beforePublishLocked != nil {
			beforePublishLocked()
		}
		if !l.closed && l.current != nil {
			l.advanceObservedAtLocked()
			l.applyEngineUpgradeOverlaysLocked(l.current)
			l.signalLocked()
			copied := l.prepareProgressPublishLocked()
			toPublish = &copied
		}
		l.mu.Unlock()
		if toPublish != nil {
			l.publishSafely(*toPublish)
		}
		l.publishMu.Unlock()
	}
	return snap, true
}

func (l *Library) refreshWithAllowedProbe(ctx context.Context, allowProbeModel string) wire.LocalModelsSnapshot {
	return l.refreshWithAllowedProbeAndHook(ctx, allowProbeModel, nil)
}

func (l *Library) refreshWithAllowedProbeAndHook(ctx context.Context, allowProbeModel string, beforePublishLocked func()) wire.LocalModelsSnapshot {
	if err := l.refreshMu.LockContext(ctx); err != nil {
		l.mu.Lock()
		current := l.currentSnapshotLocked()
		l.mu.Unlock()
		return current
	}
	defer l.refreshMu.Unlock()
	l.mu.Lock()
	if l.stoppingCount > 0 {
		current := l.currentSnapshotLocked()
		l.mu.Unlock()
		return current
	}
	startStopGen := l.stopGen
	startedJobs := l.jobsAtReadStartLocked()
	readCrashGen := l.crashRestartGenerationLocked()
	unloadFence := l.unloadFenceAtReadStartLocked()
	l.mu.Unlock()
	readAfterSettle := l.settled()
	tool, gen := l.toolHandle.Snapshot()
	snapshot, parsedSpecs, pendingMeta := l.read(ctx, tool, gen)
	return l.finishRefreshLocked(ctx, tool, gen, snapshot, parsedSpecs, pendingMeta, startStopGen, readAfterSettle, startedJobs, readCrashGen, true, unloadFence, allowProbeModel, beforePublishLocked)
}

// refreshForKitSwap reads the live deployment status from candidate
// newTool while holding refreshMu so concurrent Refresh calls never observe an
// unverified tool. If status mapping succeeds and does not wipe a previously
// populated catalog, onVerified swaps ToolHandle before the verified snapshot
// is committed and synced to Pi.
func (l *Library) refreshForKitSwap(
	callerCtx context.Context,
	verifyCtx context.Context,
	newTool *Tool,
	policy *kitpolicy.Policy,
	prevAvailable bool,
	prevModelCount int,
	stopGenBefore uint64,
	onVerified func(),
) error {
	l.refreshMu.Lock()
	defer l.refreshMu.Unlock()
	if stopping, stopGenNow := l.stopState(); stopping || stopGenNow != stopGenBefore {
		return &liveVerifyAbortError{code: "library_stopping", err: errors.New("local models library is stopping")}
	}
	if err := callerCtx.Err(); err != nil {
		return &liveVerifyAbortError{code: "canceled", err: err}
	}
	if newTool == nil || !newTool.installed() {
		return fmt.Errorf("%s: localmodels tool is not installed", CodeToolNotInstalled)
	}
	l.mu.Lock()
	startedJobs := l.jobsAtReadStartLocked()
	readCrashGen := l.crashRestartGenerationLocked()
	unloadFence := l.unloadFenceAtReadStartLocked()
	l.mu.Unlock()
	readAfterSettle := l.settled()
	snapshot, parsedSpecs, baseDupIDs, baseRawClaims, runErr := verifyKitCandidateWithRawClaims(verifyCtx, newTool, l.environment, policy, l.now())
	if stoppingAfter, stopGenAfter := l.stopState(); stoppingAfter || stopGenAfter != stopGenBefore {
		return &liveVerifyAbortError{code: "library_stopping", err: errors.New("local models library is stopping")}
	}
	if err := callerCtx.Err(); err != nil {
		return &liveVerifyAbortError{code: "canceled", err: err}
	}
	if verifyCtx.Err() != nil {
		return fmt.Errorf("post-swap library refresh timed out: %w", verifyCtx.Err())
	}
	if runErr != nil {
		return fmt.Errorf("post-swap live status failed: %w", runErr)
	}
	now := l.now()
	populateHostModelsDir(&snapshot, newTool)
	l.restoreCauses(&snapshot)
	baseTransientIDs := extractProducerTransientSignals(&snapshot)
	var pendingMeta pendingSnapshotMeta
	snapshot, parsedSpecs, pendingMeta = l.mergeConfiguredBackends(verifyCtx, now, snapshot, parsedSpecs, baseTransientIDs, baseDupIDs, baseRawClaims)
	if prevAvailable && prevModelCount > 0 && len(snapshot.Models) == 0 {
		return fmt.Errorf("post-swap library refresh returned 0 models (previously %d)", prevModelCount)
	}
	if onVerified != nil {
		onVerified()
	}
	newTool.CacheVersion(snapshot.ToolVersion)
	active, gen := l.toolHandle.Snapshot()
	if active == nil || *active != *newTool {
		return errors.New("Kit changed during verification")
	}
	committed := l.finishRefreshLocked(verifyCtx, active, gen, snapshot, parsedSpecs, pendingMeta, stopGenBefore, readAfterSettle, startedJobs, readCrashGen, true, unloadFence, "", nil)
	if stoppingAfter, stopGenAfter := l.stopState(); stoppingAfter || stopGenAfter != stopGenBefore {
		return &liveVerifyAbortError{code: "library_stopping", err: errors.New("local models library is stopping")}
	}
	if err := callerCtx.Err(); err != nil {
		return &liveVerifyAbortError{code: "canceled", err: err}
	}
	if verifyCtx.Err() != nil {
		return fmt.Errorf("post-swap library refresh timed out: %w", verifyCtx.Err())
	}
	if !committed.Available {
		return errors.New("could not activate the verified Kit and Pi profile")
	}
	return nil
}

func (l *Library) crashRestartGenerationLocked() uint64 {
	if l.crashRestart == nil {
		return 0
	}
	return l.crashRestart.generation
}

type unloadFenceSnapshot struct {
	active    bool
	started   map[string]uint64
	confirmed map[string]uint64
}

func (l *Library) unloadFenceAtReadStartLocked() unloadFenceSnapshot {
	fence := unloadFenceSnapshot{active: true}
	if len(l.unloadEpoch) > 0 {
		fence.started = make(map[string]uint64, len(l.unloadEpoch))
		for id, gen := range l.unloadEpoch {
			fence.started[id] = gen
		}
	}
	if len(l.unloadConfirmedEpoch) > 0 {
		fence.confirmed = make(map[string]uint64, len(l.unloadConfirmedEpoch))
		for id, gen := range l.unloadConfirmedEpoch {
			fence.confirmed[id] = gen
		}
	}
	return fence
}

func (l *Library) isUnloadConfirmedSinceLocked(id string, fence unloadFenceSnapshot) bool {
	if !fence.active {
		return false
	}
	return l.unloadConfirmedEpoch[id] != fence.confirmed[id]
}

func (l *Library) isUnloadStartedOrActiveSinceLocked(id string, fence unloadFenceSnapshot) bool {
	if !fence.active {
		return l.isUnloadingLocked(id)
	}
	return l.isUnloadingLocked(id) || l.unloadEpoch[id] != fence.started[id] || l.unloadConfirmedEpoch[id] != fence.confirmed[id]
}

// pruneUnloadedPools removes unloaded model holders from snapshot.Pools and
// subtracts their memory usage so a fenced or immediately unloaded snapshot
// never publishes stale pre-unload pool bytes.
func pruneUnloadedPools(snapshot *wire.LocalModelsSnapshot, unloadedIDs map[string]struct{}, unloadedPoolBytes map[string]uint64, unloadedPools map[string]bool) {
	if snapshot == nil || len(unloadedIDs) == 0 || len(snapshot.Pools) == 0 {
		return
	}
	loadedPools := make(map[string]bool, len(snapshot.Pools))
	for _, row := range snapshot.Models {
		if row.State == "loaded" {
			loadedPools[row.Pool] = true
		}
	}
	for i := range snapshot.Pools {
		pool := &snapshot.Pools[i]
		var removedHolderBytes uint64
		if len(pool.Holders) > 0 {
			remaining := make([]wire.LocalModelPoolHolder, 0, len(pool.Holders))
			for _, holder := range pool.Holders {
				if _, drop := unloadedIDs[holder.ID]; drop {
					removedHolderBytes += holder.Bytes
					continue
				}
				remaining = append(remaining, holder)
			}
			pool.Holders = remaining
		}
		deduct := removedHolderBytes
		if deduct == 0 {
			deduct = unloadedPoolBytes[pool.ID]
		}
		if deduct > 0 {
			if pool.UsedBytes > deduct {
				pool.UsedBytes -= deduct
			} else {
				pool.UsedBytes = 0
			}
		}
		if !loadedPools[pool.ID] && len(pool.Holders) == 0 && len(pool.ExternalHolders) == 0 &&
			(removedHolderBytes > 0 || unloadedPoolBytes[pool.ID] > 0 || unloadedPools[pool.ID] || len(snapshot.Pools) == 1) {
			pool.UsedBytes = 0
		}
	}
}

// fenceStaleLoadedRowsAfterUnloadLocked demotes any "loaded" row in snapshot
// whose model confirmed an unload after the status read started, preventing a
// slow pre-unload Refresh from resurrecting stale "loaded" state or pool usage
// after confirmed idle. Caller holds l.mu.
func (l *Library) fenceStaleLoadedRowsAfterUnloadLocked(snapshot *wire.LocalModelsSnapshot, fence unloadFenceSnapshot) (map[string]struct{}, map[string]struct{}) {
	if snapshot == nil || !snapshot.Available {
		return nil, nil
	}
	var fencedIDs map[string]struct{}
	var fencedPiModels map[string]struct{}
	var unloadedPoolBytes map[string]uint64
	var unloadedPools map[string]bool
	for i := range snapshot.Models {
		row := &snapshot.Models[i]
		if row.State != "loaded" {
			continue
		}
		if !l.isUnloadConfirmedSinceLocked(row.ID, fence) {
			continue
		}
		if fencedIDs == nil {
			fencedIDs = make(map[string]struct{})
			fencedPiModels = make(map[string]struct{})
		}
		fencedIDs[row.ID] = struct{}{}
		if norm := NormalizeLocalPiModel(row.PiModel); norm != "" {
			fencedPiModels[norm] = struct{}{}
		}
		if row.Pool != "" {
			if unloadedPools == nil {
				unloadedPools = make(map[string]bool)
			}
			unloadedPools[row.Pool] = true
		}
		if row.MemoryBytes > 0 {
			if unloadedPoolBytes == nil {
				unloadedPoolBytes = make(map[string]uint64)
			}
			unloadedPoolBytes[row.Pool] += row.MemoryBytes
		}
		targetState := "idle"
		if l.current != nil && l.current.Available {
			if cur := l.rowByIDLocked(row.ID); cur != nil && cur.State != "loaded" {
				targetState = cur.State
			}
		}
		row.State = targetState
		row.Endpoint = nil
		row.ConcurrencyProbing = nil
	}
	if len(fencedIDs) > 0 {
		pruneUnloadedPools(snapshot, fencedIDs, unloadedPoolBytes, unloadedPools)
	}
	return fencedIDs, fencedPiModels
}

func filterSpecsExcludingModels(specs []DirectPiModelSpec, excludedIDs, excludedPiModels map[string]struct{}) []DirectPiModelSpec {
	if len(specs) == 0 || (len(excludedIDs) == 0 && len(excludedPiModels) == 0) {
		return specs
	}
	excludedProviders := make(map[string]struct{}, len(excludedIDs)*2)
	for id := range excludedIDs {
		if pid := localPiProviderID(id); pid != "" {
			excludedProviders[pid] = struct{}{}
		}
		if omlxPID := localPiProviderID("omlx-" + id); omlxPID != "" {
			excludedProviders[omlxPID] = struct{}{}
		}
	}
	remaining := make([]DirectPiModelSpec, 0, len(specs))
	for _, spec := range specs {
		if _, dropID := excludedIDs[spec.ModelID]; dropID {
			continue
		}
		if _, dropProvider := excludedProviders[spec.Provider]; dropProvider {
			continue
		}
		if _, dropModel := excludedPiModels[NormalizeLocalPiModel(spec.PiModel)]; dropModel {
			continue
		}
		remaining = append(remaining, spec)
	}
	return remaining
}

func mergeModelIDSet(dst *map[string]struct{}, src map[string]struct{}) {
	if len(src) == 0 {
		return
	}
	if *dst == nil {
		*dst = make(map[string]struct{}, len(src))
	}
	for id := range src {
		(*dst)[id] = struct{}{}
	}
}

func (l *Library) finishRefreshLocked(
	ctx context.Context,
	tool *Tool, gen uint64,
	snapshot wire.LocalModelsSnapshot,
	parsedSpecs []DirectPiModelSpec,
	pendingMeta pendingSnapshotMeta,
	startStopGen uint64,
	readAfterSettle bool,
	startedJobs map[string]*job,
	readCrashGen uint64,
	hasReadCrashGen bool,
	unloadFence unloadFenceSnapshot,
	allowProbeModel string,
	beforePublishLocked func(),
) wire.LocalModelsSnapshot {
	if ctx.Err() != nil {
		// A read cut short by its caller says nothing about the library.
		return snapshot
	}
	var activeUnloadIDs map[string]struct{}
	var fencedBeforeCommit map[string]struct{}
	l.mu.Lock()
	if l.stoppingCount > 0 || l.stopGen != startStopGen {
		current := l.currentSnapshotLocked()
		l.mu.Unlock()
		return current
	}
	if snapshot.Available {
		fencedIDs, fencedPiModels := l.fenceStaleLoadedRowsAfterUnloadLocked(&snapshot, unloadFence)
		mergeModelIDSet(&fencedBeforeCommit, fencedIDs)
		parsedSpecs = filterSpecsExcludingModels(parsedSpecs, fencedIDs, fencedPiModels)
		for _, row := range snapshot.Models {
			if row.State == "loaded" && l.isUnloadStartedOrActiveSinceLocked(row.ID, unloadFence) {
				if allowProbeModel != "" && row.ID == allowProbeModel &&
					l.unloadEpoch[row.ID] == unloadFence.started[row.ID] &&
					l.unloadConfirmedEpoch[row.ID] == unloadFence.confirmed[row.ID] {
					continue
				}
				if activeUnloadIDs == nil {
					activeUnloadIDs = make(map[string]struct{})
				}
				activeUnloadIDs[row.ID] = struct{}{}
			}
		}
	}
	l.mu.Unlock()
	var effectiveSpecs []DirectPiModelSpec
	var refreshGen uint64
	var toolStateDir string
	if snapshot.Available {
		if len(activeUnloadIDs) == 0 {
			l.reconcileProbes(ctx, &snapshot, parsedSpecs)
		} else {
			probeSnap := cloneSnapshot(snapshot)
			probeSpecs := make([]DirectPiModelSpec, 0, len(parsedSpecs))
			for _, spec := range parsedSpecs {
				if _, skip := activeUnloadIDs[spec.libraryID]; skip {
					continue
				}
				probeSpecs = append(probeSpecs, spec)
			}
			for i := range probeSnap.Models {
				if _, skip := activeUnloadIDs[probeSnap.Models[i].ID]; skip {
					probeSnap.Models[i].State = "idle"
					probeSnap.Models[i].Endpoint = nil
					probeSnap.Models[i].ConcurrencyProbing = nil
				}
			}
			l.reconcileProbes(ctx, &probeSnap, probeSpecs)
			for i := range snapshot.Models {
				if _, skip := activeUnloadIDs[snapshot.Models[i].ID]; skip {
					continue
				}
				snapshot.Models[i].Concurrency = probeSnap.Models[i].Concurrency
				snapshot.Models[i].ConcurrencyProbing = probeSnap.Models[i].ConcurrencyProbing
			}
		}
		if ctx.Err() != nil {
			return snapshot
		}
		toolStateDir = l.effectiveStateDir()
		rawSpecs := l.annotateSpecOwnershipWithMeta(specsFromSnapshot(toolStateDir, snapshot, parsedSpecs), &pendingMeta)
		if len(rawSpecs) > 0 && tool != nil && tool.installed() {
			var kitSpecs []DirectPiModelSpec
			var backendSpecs []DirectPiModelSpec
			for _, spec := range rawSpecs {
				if isOMLXSpec(spec) || (spec.Managed != nil && !*spec.Managed) {
					backendSpecs = append(backendSpecs, spec)
				} else {
					kitSpecs = append(kitSpecs, spec)
				}
			}
			if len(kitSpecs) > 0 {
				client, err := l.modelClient(ctx, tool, gen)
				if err == nil {
					kitSpecs, err = client.bindChat(kitSpecs, snapshot.Models)
				}
				if err != nil {
					return l.commit(unavailable(CodeToolFailed, "Kit chat binding is unavailable", l.now()), readAfterSettle, startedJobs)
				}
				rawSpecs = make([]DirectPiModelSpec, 0, len(kitSpecs)+len(backendSpecs))
				rawSpecs = append(rawSpecs, kitSpecs...)
				rawSpecs = append(rawSpecs, backendSpecs...)
			}
		}
		l.mu.Lock()
		if l.stoppingCount > 0 || l.stopGen != startStopGen {
			current := l.currentSnapshotLocked()
			l.mu.Unlock()
			return current
		}
		fencedIDs, fencedPiModels := l.fenceStaleLoadedRowsAfterUnloadLocked(&snapshot, unloadFence)
		mergeModelIDSet(&fencedBeforeCommit, fencedIDs)
		effectiveSpecs = filterSpecsExcludingModels(rawSpecs, fencedIDs, fencedPiModels)
		l.specs = effectiveSpecs
		l.specGen++
		refreshGen = l.specGen
		l.mu.Unlock()
		if toolStateDir != "" {
			var bindingFailed bool
			syncProfile := func() {
				l.mu.Lock()
				skipStale := l.closed || l.stoppingCount > 0 || l.stopGen != startStopGen || l.specGen != refreshGen
				l.mu.Unlock()
				if skipStale {
					return
				}
				if _, _, err := syncLocalPiProfileWithActivePresets(toolStateDir, l.environment["HOME"], effectiveSpecs, "", l.activeLoadedPresetsSnapshot()); err != nil {
					for _, spec := range effectiveSpecs {
						if spec.kit != nil {
							bindingFailed = true
							break
						}
					}
					slog.Warn("local_models.pi_profile_sync_failed", "error", err)
				}
			}
			l.runWithPiSettingsSync("local_models.refresh_pi_profile_sync_panic", syncProfile)
			if bindingFailed {
				return l.commit(unavailable(CodeToolFailed, "Could not install the Kit chat profile", l.now()), readAfterSettle, startedJobs)
			}
		}
	} else {
		l.cancelAllProbes()
		invokeHookSafely("local_models.refresh_teardown_hook_panic", "", l.notifyBeforeModelTeardown)
	}
	invokeHookSafely("local_models.refresh_warmup_reconcile_panic", "", func() {
		l.reconcilePrefixWarmupsForRefresh(&snapshot, startStopGen, unloadFence)
	})
	var runtimeIndexHealth map[string]cachedHealthEndpoint
	if snapshot.Available && toolStateDir != "" {
		if idx, ok := readRuntimeIndex(toolStateDir); ok {
			runtimeIndexHealth = make(map[string]cachedHealthEndpoint, len(idx.models))
			for _, rec := range idx.models {
				if rec.State != "loaded" || strings.TrimSpace(rec.HealthURL) == "" {
					continue
				}
				if base, health := rec.effectiveBaseURL(), rec.healthURL(); base != "" && health != "" {
					runtimeIndexHealth[rec.ID] = cachedHealthEndpoint{baseURL: base, healthURL: health}
				}
			}
		}
	}
	changed := false
	catalogChanged := false
	l.mu.Lock()
	if l.stoppingCount > 0 || l.stopGen != startStopGen {
		current := l.currentSnapshotLocked()
		l.mu.Unlock()
		return current
	}
	if snapshot.Available {
		fencedIDs, fencedPiModels := l.fenceStaleLoadedRowsAfterUnloadLocked(&snapshot, unloadFence)
		mergeModelIDSet(&fencedBeforeCommit, fencedIDs)
		if len(fencedBeforeCommit) > 0 {
			for id := range fencedBeforeCommit {
				delete(runtimeIndexHealth, id)
				delete(l.healthURLs, id)
			}
			effectiveSpecs = filterSpecsExcludingModels(effectiveSpecs, fencedIDs, fencedPiModels)
		}
		if l.specGen == refreshGen {
			l.specs = effectiveSpecs
		}
		if runtimeIndexHealth != nil {
			l.healthURLs = runtimeIndexHealth
		} else {
			active := make(map[string]string, len(snapshot.Models))
			for _, row := range snapshot.Models {
				if row.State == "loaded" && row.Endpoint != nil {
					active[row.ID] = normalizeEndpointURL(row.Endpoint.BaseURL)
				}
			}
			for id, entry := range l.healthURLs {
				if activeBase, ok := active[id]; !ok || activeBase != entry.baseURL {
					delete(l.healthURLs, id)
				}
			}
		}
		key := loadedKey(snapshot)
		changed = l.loaded != nil && *l.loaded != key
		l.loaded = &key
		// The Pi catalog the Daemon reports also lists every downloaded
		// library model, so a finished download or a removal changes it too,
		// as does the first read that finds any.
		catalog := catalogKey(snapshot)
		// A read after a failed one also counts: the Pi catalog fell back to
		// the remembered entries meanwhile. On the first readable snapshot,
		// also notify when any row carries a PiModel (such as a retired
		// INVALID_STATE model) so stale pi-catalog.json entries are pruned.
		catalogChanged = (l.catalog == nil && (catalog != "" || hasAnyPiModel(snapshot))) || (l.catalog != nil && *l.catalog != catalog) || l.unreadable
		l.catalog = &catalog
		l.syncLoadedActivityLocked(snapshot)
	}
	l.unreadable = !snapshot.Available
	l.mu.Unlock()
	committed := l.commitWithUnloadFenceMetaAndPriorHook(snapshot, &pendingMeta, readAfterSettle, startedJobs, unloadFence, fencedBeforeCommit, beforePublishLocked)
	if committed.Available {
		l.syncPiCompactionSettings(committed)
	}
	// Loading or unloading changes the models pi-home/.pi/agent/models.json
	// exposes to Pi; Runtime diagnostics must be read again to list them.
	if changed {
		invokeHookSafely("local_models.refresh_runtime_changed_panic", "", l.runtimeChanged)
	}
	if catalogChanged {
		invokeHookSafely("local_models.refresh_catalog_changed_panic", "", l.catalogChanged)
	}
	l.reconcile(committed)
	l.observeCrashAutoRestartSnapshotGen(committed, readCrashGen, hasReadCrashGen)
	return committed
}

func (l *Library) syncPiCompactionSettings(snapshot wire.LocalModelsSnapshot) {
	stateDir := l.effectiveStateDir()
	if stateDir == "" {
		return
	}
	roots := staticManagedPiRoots(stateDir)
	if l.managedPiRoots != nil {
		l.managedPiRoots.Set(roots)
	}
	agentDir := ManagedPiDir(stateDir)
	if agentDir == "" {
		return
	}
	overrides := make(map[string]int, len(snapshot.Models))
	for _, row := range snapshot.Models {
		if !InPiCatalog(row) {
			continue
		}
		var cw int
		if row.State == "loaded" {
			cw = loadedEffectiveContextWindow(row)
		} else {
			cw = effectiveContextWindow(row)
		}
		if cw > 0 {
			overrides[row.PiModel] = cw
			if norm := NormalizeLocalPiModel(row.PiModel); norm != "" && norm != row.PiModel {
				overrides[norm] = cw
			}
		}
	}
	if len(overrides) == 0 {
		return
	}
	syncOverrides := func() {
		if err := native.SyncPiCompactionModelOverrides(agentDir, overrides, roots...); err != nil && !errors.Is(err, native.ErrUnmanagedPiAgentDir) {
			slog.Warn("local_models.pi_compaction_settings_sync_failed", "error", err)
		}
	}
	l.runWithPiSettingsSync("local_models.pi_compaction_sync_panic", syncOverrides)
}

// UnloadAllLoaded unloads every currently loaded local model and refreshes the
// library snapshot and managed Pi profile. Used when switching to subscription
// mode to release GPU/RAM.
func (l *Library) UnloadAllLoaded(ctx context.Context) {
	tool := l.currentTool()
	hasLegacyTool := tool != nil && tool.installed()
	// Invalidate every pending/in-flight automatic restart BEFORE any
	// loaded-only filtering or early return: a crashed (failed) model with
	// a pending timer is invisible to loaded-only selection, and switching
	// to subscription must never let its timer reload it afterwards.
	{
		var unloadAllLogs []crashLogEntry
		var settleChans []chan struct{}
		l.mu.Lock()
		if l.crashRestart != nil {
			// Unconditional generation bump at bulk-suppression entry so a
			// read that started before this call is always fenced, even
			// when no model has a tracked crash entry yet.
			l.crashRestart.generation++
			for id, st := range l.crashRestart.models {
				if st.pending != nil || st.desiredLoaded {
					settleChans = append(settleChans, l.crashSettleChansLocked(id)...)
					unloadAllLogs = append(unloadAllLogs, l.crashAutoRestartDisarmModelLocked(id, "unload_all")...)
				}
			}
		}
		l.mu.Unlock()
		emitCrashLogEntries(unloadAllLogs)
		waitCrashSettleChans(settleChans, crashTeardownSettleTimeout)
	}
	if !hasLegacyTool && !l.hasIdleUnloadableBackend() {
		return
	}
	var loadedIDs []string
	var resolved bool
	if !tool.ownsLifecycle() {
		loadedIDs, resolved = l.loadedModelIDsWithoutRefresh()
	}
	if !resolved {
		snapshot := l.Refresh(ctx)
		if !snapshot.Available {
			return
		}
		for _, row := range snapshot.Models {
			if row.State == "loaded" {
				loadedIDs = append(loadedIDs, row.ID)
			}
		}
	}
	if len(loadedIDs) == 0 {
		return
	}
	unloadedIDs := make(map[string]struct{}, len(loadedIDs))
	for _, modelID := range loadedIDs {
		l.mu.Lock()
		if l.closed {
			l.mu.Unlock()
			return
		}
		unloadAllLogs := l.crashAutoRestartDisarmModelLocked(modelID, "unload_all")
		ensure := l.ensures[modelID]
		if ensure == nil {
			ensure = &ensureLoad{turn: make(chan struct{}, 1)}
			l.ensures[modelID] = ensure
		}
		l.mu.Unlock()
		emitCrashLogEntries(unloadAllLogs)

		turnTimer := time.NewTimer(crashTeardownSettleTimeout)
		select {
		case ensure.turn <- struct{}{}:
			turnTimer.Stop()
		case <-turnTimer.C:
			// Automatic load did not settle after cancellation/kill; its
			// intent is already disarmed and the fence path reconciles any
			// stale backend side effect. Do not block teardown forever.
			slog.Info("local_models.unload_all_skipped_busy", "model", modelID)
			continue
		case <-ctx.Done():
			turnTimer.Stop()
			return
		case <-l.ctx.Done():
			turnTimer.Stop()
			return
		}
		if stop := func() bool {
			defer func() { <-ensure.turn }()

			l.mu.Lock()
			if l.closed {
				l.mu.Unlock()
				return true
			}
			if l.loadReservationHeldLocked(modelID) {
				l.mu.Unlock()
				slog.Info("local_models.unload_all_skipped_busy", "model", modelID)
				return false
			}
			releaseUnload, reserveErr := l.tryReserveUnloadContextLocked(ctx, []string{modelID}, false)
			if reserveErr != nil {
				l.mu.Unlock()
				slog.Info("local_models.unload_all_skipped_busy", "model", modelID)
				return false
			}
			unloadLoadEpoch := l.loadCommitEpoch[modelID]
			targetRow := wire.LocalModel{ID: modelID}
			if l.current != nil {
				if row := l.rowLocked(func(model wire.LocalModel) bool { return model.ID == modelID }); row != nil {
					targetRow = *row
				}
			}
			invalidated, warmupCancels := l.cancelPrefixWarmupLocked(modelID)
			l.mu.Unlock()
			defer releaseUnload()
			invokeCancelFuncs(warmupCancels)
			l.cancelProbeOutsideLock(modelID)
			l.notifyBeforeModelTeardown()
			l.notifyPrefixWarmupInvalidatedModels(invalidated)

			backend := l.idleUnloadBackendFor(targetRow)
			if backend == nil && !hasLegacyTool {
				return false
			}
			unloadCtx, cancel := context.WithTimeout(ctx, l.actionTimeout)
			var (
				exitCode int
				err      error
			)
			if backend != nil {
				err = backend.UnloadModel(unloadCtx, modelID)
			} else {
				snapTool, gen := l.toolHandle.Snapshot()
				if snapTool == nil {
					snapTool = tool
				}
				_, exitCode, err = l.runOnceWithTool(unloadCtx, snapTool, gen, Action{Name: ActionUnload, Model: modelID})
			}
			cancel()

			if err == nil && exitCode == 0 {
				l.finalizeUnloadedModelsWithLoadEpoch(map[string]uint64{modelID: unloadLoadEpoch})
				unloadedIDs[modelID] = struct{}{}
			} else {
				slog.Warn("local_models.unload_failed", "model", modelID, "exit_code", exitCode, "error", err)
			}
			return false
		}(); stop {
			return
		}
	}
	if len(unloadedIDs) > 0 {
		l.scheduleBackgroundRefresh()
	}
}

func (l *Library) loadedModelIDsWithoutRefresh() ([]string, bool) {
	l.mu.Lock()
	if len(l.jobs) > 0 {
		l.mu.Unlock()
		return nil, false
	}
	hasCached := l.current != nil && l.current.Available && (!l.settleWaited || l.postSettleSnapshot)
	seen := make(map[string]struct{})
	var ids []string
	if hasCached {
		for _, row := range l.current.Models {
			if row.State == "loaded" {
				if _, dup := seen[row.ID]; !dup {
					seen[row.ID] = struct{}{}
					ids = append(ids, row.ID)
				}
			}
		}
	}
	l.mu.Unlock()

	tool := l.currentTool()
	if tool == nil || !tool.installed() || tool.StateDirectory == "" {
		return ids, hasCached
	}
	if hasAnyDiskJobFiles(tool.StateDirectory) {
		return nil, false
	}
	scan := readDiskModelRecords(tool.StateDirectory)
	if scan.hadParseErrors {
		return nil, false
	}
	for _, rec := range scan.records {
		if rec.State == "loaded" {
			if _, dup := seen[rec.ID]; !dup {
				seen[rec.ID] = struct{}{}
				ids = append(ids, rec.ID)
			}
		}
	}
	return ids, true
}

func (l *Library) markModelsUnloaded(unloadedIDs map[string]struct{}) {
	l.markModelsUnloadedWithLoadEpoch(unloadedIDs, nil)
}

func (l *Library) markModelsUnloadedWithLoadEpoch(unloadedIDs map[string]struct{}, expectedLoadEpoch map[string]uint64) map[string]struct{} {
	l.mu.Lock()
	defer l.mu.Unlock()
	effectiveIDs := unloadedIDs
	if expectedLoadEpoch != nil {
		effectiveIDs = make(map[string]struct{}, len(unloadedIDs))
		for id := range unloadedIDs {
			if wantEpoch, checked := expectedLoadEpoch[id]; checked && l.loadCommitEpoch[id] != wantEpoch {
				continue
			}
			effectiveIDs[id] = struct{}{}
		}
	}
	if len(effectiveIDs) == 0 {
		return nil
	}
	if l.unloadEpoch == nil {
		l.unloadEpoch = make(map[string]uint64, len(effectiveIDs))
	}
	if l.unloadConfirmedEpoch == nil {
		l.unloadConfirmedEpoch = make(map[string]uint64, len(effectiveIDs))
	}
	unloadedProviders := make(map[string]struct{}, len(effectiveIDs)*2)
	unloadedPiModels := make(map[string]struct{}, len(effectiveIDs))
	for id := range effectiveIDs {
		l.unloadEpoch[id]++
		l.unloadConfirmedEpoch[id]++
		delete(l.piInstances, id)
		if pid := localPiProviderID(id); pid != "" {
			unloadedProviders[pid] = struct{}{}
		}
		if omlxPID := localPiProviderID("omlx-" + id); omlxPID != "" {
			unloadedProviders[omlxPID] = struct{}{}
		}
	}
	l.syncKitProcessLocked()
	if l.current != nil {
		var unloadedPoolBytes map[string]uint64
		var unloadedPools map[string]bool
		for i := range l.current.Models {
			row := &l.current.Models[i]
			if _, ok := effectiveIDs[row.ID]; !ok {
				continue
			}
			if norm := NormalizeLocalPiModel(row.PiModel); norm != "" {
				unloadedPiModels[norm] = struct{}{}
			}
			if row.State == "loaded" {
				if row.Pool != "" {
					if unloadedPools == nil {
						unloadedPools = make(map[string]bool)
					}
					unloadedPools[row.Pool] = true
				}
				if row.MemoryBytes > 0 {
					if unloadedPoolBytes == nil {
						unloadedPoolBytes = make(map[string]uint64)
					}
					unloadedPoolBytes[row.Pool] += row.MemoryBytes
				}
			}
			row.State = "idle"
			row.Endpoint = nil
		}
		pruneUnloadedPools(l.current, effectiveIDs, unloadedPoolBytes, unloadedPools)
		// Keep l.loaded untouched so the trailing Refresh detects the change
		// and fires runtimeChanged, and clear lastRefreshAt so a reconnect
		// reads fresh pool usage bytes instead of publishing stale pools.
		l.lastRefreshAt = time.Time{}
	}
	if len(l.specs) > 0 {
		remaining := make([]DirectPiModelSpec, 0, len(l.specs))
		for _, spec := range l.specs {
			if _, dropProvider := unloadedProviders[spec.Provider]; dropProvider {
				continue
			}
			if _, dropModel := unloadedPiModels[NormalizeLocalPiModel(spec.PiModel)]; dropModel {
				continue
			}
			remaining = append(remaining, spec)
		}
		l.specs = remaining
	}
	l.specGen++
	for id := range effectiveIDs {
		delete(l.healthURLs, id)
	}
	for key := range l.diskEngines {
		if _, dropModel := unloadedPiModels[key]; dropModel {
			delete(l.diskEngines, key)
			continue
		}
		if prefix, _, ok := strings.Cut(key, "/"); ok {
			if _, dropProvider := unloadedProviders[prefix]; dropProvider {
				delete(l.diskEngines, key)
			}
		}
	}
	return effectiveIDs
}

func (l *Library) syncLocalPiProfile(stateDir string, specs []DirectPiModelSpec) {
	if stateDir == "" {
		return
	}
	if err := l.syncLocalPiProfileStrict(stateDir, specs, l.activeLoadedPresetsSnapshot()); err != nil && !errors.Is(err, ErrPiProfileSyncBusy) {
		slog.Warn("local_models.pi_profile_sync_failed", "error", err)
	}
}

func (l *Library) syncLocalPiProfileStrict(stateDir string, specs []DirectPiModelSpec, activePresets map[string]*ModelPreset) error {
	if stateDir == "" {
		return nil
	}
	var (
		executed bool
		syncErr  error
	)
	syncProfile := func() {
		executed = true
		_, _, syncErr = syncLocalPiProfileWithActivePresets(stateDir, resolveUserHomeFromEnv(l.environment), specs, "", activePresets)
	}
	if l.withPiSettingsSync != nil {
		if l.runWithPiSettingsSync("local_models.pi_profile_sync_strict_panic", syncProfile) {
			return errors.New("pi profile settings sync panicked")
		}
		if !executed {
			return ErrPiProfileSyncBusy
		}
		return syncErr
	}
	syncProfile()
	return syncErr
}

// SyncPiProfileStrict synchronously updates the managed Pi profile for the
// library's current loaded specs and frozen active presets, propagating any
// read/parse/write error instead of swallowing it.
func (l *Library) SyncPiProfileStrict() error {
	if l == nil {
		return nil
	}
	stateDir := l.effectiveStateDir()
	if stateDir == "" {
		return nil
	}
	return l.syncLocalPiProfileStrict(stateDir, l.Specs(), l.activeLoadedPresetsSnapshot())
}

func (l *Library) finalizeUnloadedModelsWithLoadEpoch(expectedLoadEpoch map[string]uint64) {
	if len(expectedLoadEpoch) == 0 {
		return
	}
	unloadedIDs := make(map[string]struct{}, len(expectedLoadEpoch))
	for id := range expectedLoadEpoch {
		unloadedIDs[id] = struct{}{}
	}
	l.finalizeUnloadedModelsInternal(unloadedIDs, true, nil, expectedLoadEpoch)
}

func (l *Library) finalizeUnloadedModelsWithDisarm(unloadedIDs map[string]struct{}, disarmCrashRestart bool) {
	l.finalizeUnloadedModelsInternal(unloadedIDs, disarmCrashRestart, nil, nil)
}

func (l *Library) finalizeUnloadedModelsForReload(modelID string, preservePresetGen uint64) {
	id := strings.TrimSpace(modelID)
	if id == "" {
		return
	}
	var preserve map[string]uint64
	if preservePresetGen != 0 {
		preserve = map[string]uint64{id: preservePresetGen}
	}
	l.finalizeUnloadedModelsInternal(map[string]struct{}{id: {}}, true, preserve, nil)
}

func (l *Library) finalizeUnloadedModelsInternal(unloadedIDs map[string]struct{}, disarmCrashRestart bool, preservePresetGen map[string]uint64, expectedLoadEpoch map[string]uint64) {
	if len(unloadedIDs) == 0 {
		return
	}
	effectiveIDs := l.markModelsUnloadedWithLoadEpoch(unloadedIDs, expectedLoadEpoch)
	if len(effectiveIDs) == 0 {
		return
	}
	if disarmCrashRestart {
		var logs []crashLogEntry
		l.mu.Lock()
		for id := range effectiveIDs {
			logs = append(logs, l.crashAutoRestartDisarmModelLocked(id, "unload")...)
		}
		l.mu.Unlock()
		emitCrashLogEntries(logs)
	}
	l.mu.Lock()
	for id := range effectiveIDs {
		l.clearJITModelOriginLocked(id)
		if keepGen := preservePresetGen[id]; keepGen != 0 {
			delete(l.activeLoadedPresets, id)
			if !l.isPresetGenerationCurrentLocked(id, keepGen) {
				delete(l.activePresetGen, id)
			}
		} else {
			l.clearLoadedPresetLocked(id)
		}
	}
	l.mu.Unlock()
	for _, omlx := range l.OMLXBackends() {
		for id := range effectiveIDs {
			omlx.SetModelContextPreset(id, 0)
		}
	}
	if stateDir := l.effectiveStateDir(); stateDir != "" {
		l.syncLocalPiProfile(stateDir, l.Specs())
	}
	if l.onModelUnloaded == nil {
		return
	}
	ids := make([]string, 0, len(effectiveIDs))
	for id := range effectiveIDs {
		ids = append(ids, id)
	}
	slices.Sort(ids)
	for _, id := range ids {
		l.onModelUnloaded(id)
	}
}

// EnsureLoadedByID loads the downloaded library model identified by modelID
// unless it is already loaded, waiting until it finishes loading.
func (l *Library) EnsureLoadedByID(ctx context.Context, modelID string) error {
	if modelID == "" || !l.hasAnySource() {
		return nil
	}
	tool := l.currentTool()
	hasLegacyTool := tool != nil && tool.installed()
	waitedFrom := time.Now()
	if !l.settled() {
		if err := l.awaitSettled(ctx); err != nil {
			return err
		}
	}
	l.mu.Lock()
	read := l.current != nil
	known := read && l.current.Available
	cached := l.rowLocked(func(model wire.LocalModel) bool { return model.ID == modelID })
	unloading := cached != nil && (l.isUnloadingLocked(cached.ID) || l.isEngineRestartingLocked(cached.ID))
	snapshotTrusted := !l.settleWaited || l.postSettleSnapshot
	l.mu.Unlock()
	cachedLoadedUnhealthy := false
	failedCachedHealthURL := ""
	if known && snapshotTrusted && cached != nil && !unloading && cached.State == "loaded" {
		if l.cachedLoadedHealthy(ctx, *cached) {
			if err := l.CheckModelExecutionAllowed(cached.ID); err != nil {
				return err
			}
			if l.touchActivityIfNotUnloading(cached.ID) {
				return nil
			}
			unloading = true
		} else {
			cachedLoadedUnhealthy = true
			failedCachedHealthURL = l.resolvedCachedHealthURL(*cached)
		}
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	if !unloading && hasLegacyTool && tool.StateDirectory != "" && !tool.ownsLifecycle() {
		if scan, rec, found := findDiskModelByID(tool.StateDirectory, modelID); found {
			sameDeadURL := cachedLoadedUnhealthy && failedCachedHealthURL != "" && rec.healthURL() == failedCachedHealthURL
			needBgRefresh := !read || !snapshotTrusted || cached == nil || cached.State != "loaded" || cachedLoadedUnhealthy
			if !sameDeadURL && l.tryDiskLoadedFastPath(ctx, scan, rec, diskLoadedFastPathOptions{
				touchActivity:   true,
				scheduleRefresh: needBgRefresh,
			}) {
				if err := l.CheckModelExecutionAllowed(rec.ID); err != nil {
					return err
				}
				return nil
			}
			if state, direct := l.directLoadStateFromDisk(ctx, rec); direct && (!cachedLoadedUnhealthy || state == "idle" || notDownloaded(state)) {
				return l.ensureByIDDirect(ctx, rec.ID, state, waitedFrom)
			}
		}
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	snapshot := l.Refresh(ctx)
	if err := ctx.Err(); err != nil {
		return err
	}
	if !snapshot.Available {
		return &LocalModelLoadError{Code: CodeLoadFailed, ModelID: modelID}
	}
	index := slices.IndexFunc(snapshot.Models, func(model wire.LocalModel) bool { return model.ID == modelID })
	if index < 0 {
		return &LocalModelLoadError{Code: "MODEL_UNKNOWN", ModelID: modelID}
	}
	row := snapshot.Models[index]
	l.mu.Lock()
	unloading = l.isUnloadingLocked(row.ID) || l.isEngineRestartingLocked(row.ID)
	l.mu.Unlock()
	if !unloading && row.State == "loaded" {
		if err := l.CheckModelExecutionAllowed(row.ID); err != nil {
			return err
		}
		if l.touchActivityIfNotUnloading(row.ID) {
			return nil
		}
	}
	if !hasLegacyTool && l.loadBackendFor(row) == nil {
		return &LocalModelLoadError{Code: CodeLoadFailed, ModelID: modelID}
	}
	return l.ensureByID(ctx, row.ID, loadState(row), waitedFrom)
}

// pendingSnapshotMeta accumulates per-read producer ownership, pre-collapse
// ambiguity, mixed-owner conflict flags, typed failure signals, carried
// row freshness, pre-truncation/pre-restore raw peer path claims, and
// successful per-producer ownership snapshots off-lock during read(). It is
// ONLY installed onto Library atomically under l.mu alongside l.current = &snapshot
// so canceled, aborted, or unavailable reads never corrupt or wipe the previous
// committed metadata or last-known producer ownership.
type pendingSnapshotMeta struct {
	hasData              bool
	producerByID         map[string]LocalModelBackend
	ambiguousIDs         map[string]bool
	mixedOwnerIDs        map[string]bool
	transientIDs         map[string]bool
	preservedIDs         []string
	rawClaims            []rawModelOwnershipClaim
	producerClaimUpdates map[string][]rawModelOwnershipClaim
}

func backendProducerKey(index int) string {
	return fmt.Sprintf("backend:%d", index)
}

func (l *Library) snapshotLastKnownProducerClaims() map[string][]rawModelOwnershipClaim {
	if l == nil {
		return nil
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	if len(l.lastKnownProducerClaims) == 0 {
		return nil
	}
	out := make(map[string][]rawModelOwnershipClaim, len(l.lastKnownProducerClaims))
	for k, claims := range l.lastKnownProducerClaims {
		if claims == nil {
			out[k] = []rawModelOwnershipClaim{}
		} else {
			out[k] = cloneRawModelOwnershipClaims(claims)
		}
	}
	return out
}

func (l *Library) read(ctx context.Context, tool *Tool, gen uint64) (wire.LocalModelsSnapshot, []DirectPiModelSpec, pendingSnapshotMeta) {
	now := l.now()
	var baseSnapshot wire.LocalModelsSnapshot
	var baseSpecs []DirectPiModelSpec
	var baseDupIDs map[string]bool
	var baseRawClaims []rawModelOwnershipClaim
	if tool == nil || !tool.installed() {
		if l.toolHandle != nil && l.toolHandle.StartupFailed() {
			baseSnapshot = unavailable(CodeToolFailed, "Could not prepare Linger Model Runtime.", now)
		} else if l.toolHandle != nil && func() bool {
			state := l.toolHandle.state.Load()
			return state != nil && state.parkedReason == CodeToolInactive
		}() {
			baseSnapshot = unavailable(CodeToolInactive, "", now)
		} else {
			baseSnapshot = unavailable(CodeToolNotInstalled, "", now)
		}
	} else {
		readCtx, cancel := context.WithTimeout(ctx, l.statusTimeout)
		stdout, exitCode, err := l.libraryStatus(readCtx, tool, gen)
		cancel()
		if err != nil || exitCode != 0 {
			slog.Warn("local_models.status_failed", "exit_code", exitCode, "error", err)
			baseSnapshot = unavailable(CodeToolFailed, "localmodels did not report its library status", now)
		} else {
			snapshot, specs, dupIDs, rawClaims, mapErr := mapStatusWithSpecsAndRawClaims(stdout, now)
			if mapErr != nil {
				slog.Warn("local_models.status_invalid", "error", mapErr)
				baseSnapshot = unavailable(CodeToolFailed, "localmodels reported a library status outside its contract", now)
			} else {
				tool.CacheVersion(snapshot.ToolVersion)
				populateHostModelsDir(&snapshot, tool)
				l.restoreCauses(&snapshot)
				baseSnapshot = snapshot
				baseSpecs = specs
				baseDupIDs = dupIDs
				baseRawClaims = rawClaims
			}
		}
	}
	baseTransientIDs := extractProducerTransientSignals(&baseSnapshot)
	return l.mergeConfiguredBackends(ctx, now, baseSnapshot, baseSpecs, baseTransientIDs, baseDupIDs, baseRawClaims)
}

func (l *Library) mergeConfiguredBackends(
	ctx context.Context,
	now time.Time,
	baseSnapshot wire.LocalModelsSnapshot,
	baseSpecs []DirectPiModelSpec,
	baseTransientIDs map[string]bool,
	baseDupIDs map[string]bool,
	baseRawClaims []rawModelOwnershipClaim,
) (wire.LocalModelsSnapshot, []DirectPiModelSpec, pendingSnapshotMeta) {
	transientIDs := make(map[string]bool, len(baseTransientIDs))
	for id := range baseTransientIDs {
		transientIDs[id] = true
	}
	ambiguousIDs := make(map[string]bool, len(baseDupIDs))
	for id := range baseDupIDs {
		ambiguousIDs[id] = true
	}
	prevKnownProducers := l.snapshotLastKnownProducerClaims()
	producerClaimUpdates := make(map[string][]rawModelOwnershipClaim, len(l.backends)+1)
	baseSnapshotIDs := make(map[string]struct{}, len(baseSnapshot.Models))
	baseClaimsByID := make(map[string][]rawModelOwnershipClaim, max(len(baseRawClaims), len(baseSnapshot.Models)))
	var allRawClaims []rawModelOwnershipClaim
	if baseSnapshot.Available {
		for _, row := range baseSnapshot.Models {
			if _, dup := baseSnapshotIDs[row.ID]; dup {
				ambiguousIDs[row.ID] = true
				continue
			}
			baseSnapshotIDs[row.ID] = struct{}{}
		}
		if len(baseRawClaims) == 0 && len(baseSnapshot.Models) > 0 {
			baseRawClaims = make([]rawModelOwnershipClaim, 0, len(baseSnapshot.Models))
			for _, row := range baseSnapshot.Models {
				baseRawClaims = append(baseRawClaims, rawModelClaimFromModel(row))
			}
		}
		for _, claim := range baseRawClaims {
			if claim.ModelID == "" {
				continue
			}
			if len(baseClaimsByID[claim.ModelID]) > 0 {
				ambiguousIDs[claim.ModelID] = true
			}
			baseClaimsByID[claim.ModelID] = append(baseClaimsByID[claim.ModelID], claim)
		}
		allRawClaims = append(allRawClaims, baseRawClaims...)
		if len(baseRawClaims) == 0 {
			producerClaimUpdates["base"] = []rawModelOwnershipClaim{}
		} else {
			producerClaimUpdates["base"] = cloneRawModelOwnershipClaims(baseRawClaims)
		}
	} else if prevBase, ok := prevKnownProducers["base"]; ok && len(prevBase) > 0 {
		allRawClaims = append(allRawClaims, prevBase...)
	}
	if len(l.backends) == 0 {
		return baseSnapshot, baseSpecs, pendingSnapshotMeta{
			hasData:              true,
			ambiguousIDs:         ambiguousIDs,
			transientIDs:         transientIDs,
			rawClaims:            allRawClaims,
			producerClaimUpdates: producerClaimUpdates,
		}
	}
	backendSnapshots := make([]wire.LocalModelsSnapshot, 0, len(l.backends))
	backendSpecs := make([][]DirectPiModelSpec, 0, len(l.backends))
	producerByID := make(map[string]LocalModelBackend)
	mixedOwnerIDs := make(map[string]bool)
	recordProducer := func(id string, backend LocalModelBackend) {
		if id == "" || backend == nil {
			return
		}
		if existing, exists := producerByID[id]; !exists {
			producerByID[id] = backend
		} else if existing != backend {
			ambiguousIDs[id] = true
		}
	}
	checkMixedOwner := func(row wire.LocalModel, backend LocalModelBackend) {
		if row.ID == "" || backend == nil {
			return
		}
		_, backendIsOMLX := backend.(*OMLXBackend)
		rowIsOMLX := isStrictOMLXEngine(row.Engine)
		if backendIsOMLX != rowIsOMLX {
			mixedOwnerIDs[row.ID] = true
		}
		if baseClaims := baseClaimsByID[row.ID]; len(baseClaims) > 0 {
			if _, visibleInBase := baseSnapshotIDs[row.ID]; !visibleInBase {
				// Base catalog contained row.ID past the 1,024-row display cap,
				// so a backend inserting row.ID would shadow a truncated base entry.
				ambiguousIDs[row.ID] = true
			}
			for _, baseClaim := range baseClaims {
				baseIsOMLX := isStrictOMLXEngine(baseClaim.Engine)
				if baseIsOMLX != backendIsOMLX || baseIsOMLX != rowIsOMLX {
					mixedOwnerIDs[row.ID] = true
				}
			}
		}
	}
	type failedBackendEntry struct {
		key     string
		backend LocalModelBackend
	}
	var failedBackends []failedBackendEntry
	for idx, backend := range l.backends {
		key := backendProducerKey(idx)
		snap, specs, err := backend.Snapshot(ctx, now)
		if err != nil || !snap.Available {
			if err != nil {
				slog.Warn("local_models.backend_snapshot_failed", "backend", backend.Name(), "error", err)
			}
			failedBackends = append(failedBackends, failedBackendEntry{key: key, backend: backend})
			continue
		}
		if tc, ok := backend.(interface{ TransientCrashModelIDs() []string }); ok {
			for _, id := range tc.TransientCrashModelIDs() {
				transientIDs[id] = true
			}
		}
		if amb, ok := backend.(interface{ AmbiguousSnapshotModelIDs() []string }); ok {
			for _, id := range amb.AmbiguousSnapshotModelIDs() {
				ambiguousIDs[id] = true
			}
		}
		seenInBackend := make(map[string]struct{}, len(snap.Models))
		backendClaims := make([]rawModelOwnershipClaim, 0, len(snap.Models))
		for _, row := range snap.Models {
			if _, dup := seenInBackend[row.ID]; dup {
				ambiguousIDs[row.ID] = true
			} else {
				seenInBackend[row.ID] = struct{}{}
			}
			backendClaims = append(backendClaims, rawModelClaimFromModel(row))
			recordProducer(row.ID, backend)
			checkMixedOwner(row, backend)
		}
		allRawClaims = append(allRawClaims, backendClaims...)
		producerClaimUpdates[key] = backendClaims
		backendSnapshots = append(backendSnapshots, snap)
		backendSpecs = append(backendSpecs, specs)
	}
	merged, specs := mergeBackendSnapshots(baseSnapshot, baseSpecs, backendSnapshots, backendSpecs)

	// Re-apply last-known claims from ANY producer that failed in this pass
	// (including after an all-down unavailable refresh where prevView.snap is
	// empty): if a recovering producer claims a model that a still-down
	// producer previously owned, keep that model ambiguous/unconfirmed until
	// the down producer recovers with a fresh read proving it no longer owns it.
	if !baseSnapshot.Available {
		if prevBase := prevKnownProducers["base"]; len(prevBase) > 0 {
			for _, prevBaseClaim := range prevBase {
				id := prevBaseClaim.ModelID
				if id == "" {
					continue
				}
				if producer := producerByID[id]; producer != nil {
					ambiguousIDs[id] = true
					_, backendIsOMLX := producer.(*OMLXBackend)
					if isStrictOMLXEngine(prevBaseClaim.Engine) != backendIsOMLX {
						mixedOwnerIDs[id] = true
					}
				}
			}
		}
	}
	for _, failed := range failedBackends {
		if prevClaims, hasAuthoritative := prevKnownProducers[failed.key]; hasAuthoritative && len(prevClaims) > 0 {
			allRawClaims = append(allRawClaims, prevClaims...)
			for _, prevClaim := range prevClaims {
				id := prevClaim.ModelID
				if id == "" {
					continue
				}
				if existing, exists := producerByID[id]; exists && existing != failed.backend {
					ambiguousIDs[id] = true
				}
				if baseClaims := baseClaimsByID[id]; len(baseClaims) > 0 {
					ambiguousIDs[id] = true
					_, backendIsOMLX := failed.backend.(*OMLXBackend)
					for _, baseClaim := range baseClaims {
						if isStrictOMLXEngine(baseClaim.Engine) != backendIsOMLX || isStrictOMLXEngine(prevClaim.Engine) != backendIsOMLX {
							mixedOwnerIDs[id] = true
						}
					}
				}
			}
		}
	}

	// Preserve desired rows of backends whose read failed in this pass when
	// a peer (or the base) still produced an available snapshot: dropping
	// them would make the observer disarm their crash recovery merely
	// because one backend read blipped. Preserved rows are CARRIED (stale):
	// freshness metadata excludes them from promotion/stability/reset.
	// Restrict carry-forward strictly to committed ownership:
	//  - If an authoritative lastKnownProducerClaims entry exists for a failed
	//    backend (including an authoritative empty slice after a clean refresh
	//    without a model), carry ONLY IDs in that authoritative set;
	//  - Otherwise (the backend has never had a committed read yet), carry ONLY
	//    rows whose previous committed owner in prevView.backends explicitly
	//    equals failed.backend — NEVER consulting cumulative HandlesModel state.
	var preservedIDs []string
	if merged.Available && len(failedBackends) > 0 {
		prevView := l.currentEligibilityView()
		if prevView.snap != nil {
			present := make(map[string]struct{}, len(merged.Models))
			for _, row := range merged.Models {
				present[row.ID] = struct{}{}
			}
			for _, failed := range failedBackends {
				prevClaims, hasAuthoritative := prevKnownProducers[failed.key]
				var authoritativeIDs map[string]struct{}
				if hasAuthoritative {
					authoritativeIDs = make(map[string]struct{}, len(prevClaims))
					for _, c := range prevClaims {
						if c.ModelID != "" {
							authoritativeIDs[c.ModelID] = struct{}{}
						}
					}
				}
				for _, row := range prevView.snap.Models {
					if hasAuthoritative {
						if _, owned := authoritativeIDs[row.ID]; !owned {
							continue
						}
					} else if prevView.backends == nil || prevView.backends[row.ID] != failed.backend {
						continue
					}
					recordProducer(row.ID, failed.backend)
					checkMixedOwner(row, failed.backend)
					if prevView.ambiguous != nil && prevView.ambiguous[row.ID] {
						ambiguousIDs[row.ID] = true
					}
					if prevView.mixedOwner != nil && prevView.mixedOwner[row.ID] {
						mixedOwnerIDs[row.ID] = true
					}
					allRawClaims = append(allRawClaims, rawModelClaimFromModel(row))
					if _, exists := present[row.ID]; exists {
						continue
					}
					merged.Models = append(merged.Models, row)
					present[row.ID] = struct{}{}
					preservedIDs = append(preservedIDs, row.ID)
				}
			}
		}
	}
	return merged, specs, pendingSnapshotMeta{
		hasData:              true,
		producerByID:         producerByID,
		ambiguousIDs:         ambiguousIDs,
		mixedOwnerIDs:        mixedOwnerIDs,
		transientIDs:         transientIDs,
		preservedIDs:         preservedIDs,
		rawClaims:            allRawClaims,
		producerClaimUpdates: producerClaimUpdates,
	}
}

// applyPendingSnapshotMetaLocked atomically installs per-model backend
// ownership, pre-collapse ambiguity, mixed-owner conflict flags, typed failure
// kinds, carried (stale-preserved + job-window-restored) row freshness,
// pre-truncation/pre-restore raw peer path claims, and successful per-producer
// last-known ownership snapshots while holding l.mu right alongside
// l.current = &snapshot.
func (l *Library) applyPendingSnapshotMetaLocked(merged wire.LocalModelsSnapshot, meta *pendingSnapshotMeta, restoredStaleIDs []string) {
	prevAmbiguous := l.ambiguousModelIDs
	prevMixedOwner := l.mixedOwnerModelIDs
	prevRawPeerClaims := l.rawPeerClaims
	if l.carriedRows == nil {
		l.carriedRows = make(map[string]bool)
	}
	if meta == nil || !meta.hasData {
		if !merged.Available {
			l.modelBackends = nil
			l.ambiguousModelIDs = nil
			l.mixedOwnerModelIDs = nil
			l.rawPeerClaims = nil
			l.carriedRows = make(map[string]bool)
		}
		for _, id := range restoredStaleIDs {
			l.carriedRows[id] = true
		}
		return
	}
	if len(meta.producerClaimUpdates) > 0 {
		if l.lastKnownProducerClaims == nil {
			l.lastKnownProducerClaims = make(map[string][]rawModelOwnershipClaim, len(meta.producerClaimUpdates))
		}
		for key, claims := range meta.producerClaimUpdates {
			if claims == nil {
				l.lastKnownProducerClaims[key] = []rawModelOwnershipClaim{}
			} else {
				l.lastKnownProducerClaims[key] = cloneRawModelOwnershipClaims(claims)
			}
		}
	}
	preserved := make(map[string]bool, len(meta.preservedIDs)+len(restoredStaleIDs))
	for _, id := range meta.preservedIDs {
		preserved[id] = true
	}
	restoredSet := make(map[string]struct{}, len(restoredStaleIDs))
	for _, id := range restoredStaleIDs {
		preserved[id] = true
		restoredSet[id] = struct{}{}
		if prevAmbiguous != nil && prevAmbiguous[id] {
			if meta.ambiguousIDs == nil {
				meta.ambiguousIDs = make(map[string]bool)
			}
			meta.ambiguousIDs[id] = true
		}
		if prevMixedOwner != nil && prevMixedOwner[id] {
			if meta.mixedOwnerIDs == nil {
				meta.mixedOwnerIDs = make(map[string]bool)
			}
			meta.mixedOwnerIDs[id] = true
		}
	}
	l.modelBackends = meta.producerByID
	l.ambiguousModelIDs = meta.ambiguousIDs
	l.mixedOwnerModelIDs = meta.mixedOwnerIDs
	nextRawClaims := cloneRawModelOwnershipClaims(meta.rawClaims)
	if len(restoredSet) > 0 && len(prevRawPeerClaims) > 0 {
		for _, prevClaim := range prevRawPeerClaims {
			if _, ok := restoredSet[strings.TrimSpace(prevClaim.ModelID)]; ok {
				copied := prevClaim
				if len(prevClaim.FilePaths) > 0 {
					copied.FilePaths = slices.Clone(prevClaim.FilePaths)
				}
				nextRawClaims = append(nextRawClaims, copied)
			}
		}
	}
	l.rawPeerClaims = nextRawClaims
	if l.crashFailureKinds == nil {
		l.crashFailureKinds = make(map[string]crashFailureKind)
	}
	presentIDs := make(map[string]struct{}, len(merged.Models))
	for _, row := range merged.Models {
		presentIDs[row.ID] = struct{}{}
		if preserved[row.ID] {
			l.carriedRows[row.ID] = true
		} else {
			delete(l.carriedRows, row.ID)
		}
		if row.State == "failed" {
			kind := crashFailureKindForError(row.Error)
			if kind != crashKindPermanent && meta.transientIDs[row.ID] {
				// Explicit producer exit/liveness signal (managed-exit
				// crash snapshot, a backend's TransientCrashModelIDs, or
				// the legacy parser's typed TRANSIENT_CRASH cause).
				kind = crashKindTransientCrash
			}
			l.crashFailureKinds[row.ID] = kind
		} else {
			delete(l.crashFailureKinds, row.ID)
		}
	}
	for id := range l.carriedRows {
		if _, ok := presentIDs[id]; !ok {
			delete(l.carriedRows, id)
		}
	}
}

// populateHostModelsDir derives <base_dir>/models for older localmodels kits
// that omit host.models_dir so the weights folder is still surfaced accurately.
func populateHostModelsDir(snapshot *wire.LocalModelsSnapshot, tool *Tool) {
	if snapshot.Host != nil && snapshot.Host.ModelsDir == "" && tool != nil && tool.BaseDirectory != "" {
		modelsDir := clip(filepath.Join(filepath.Clean(tool.BaseDirectory), "models"), 4096)
		snapshot.Host.ModelsDir = modelsDir
		if snapshot.Host.ModelsDirExists == nil {
			info, statErr := os.Stat(modelsDir)
			exists := statErr == nil && info.IsDir()
			snapshot.Host.ModelsDirExists = &exists
		}
	}
}

// restoreCauses puts each kept cause and refusal detail back on its failed
// row when library status did not persist it, and forgets one whose row no
// longer fails with the code it came with.
func (l *Library) restoreCauses(snapshot *wire.LocalModelsSnapshot) {
	l.mu.Lock()
	defer l.mu.Unlock()
	for id, cause := range l.causes {
		index := slices.IndexFunc(snapshot.Models, func(model wire.LocalModel) bool { return model.ID == id })
		if index < 0 || snapshot.Models[index].Error == nil || snapshot.Models[index].Error.Code != cause.Code {
			delete(l.causes, id)
			continue
		}
		target := snapshot.Models[index].Error
		if target.Cause == "" && cause.Cause != "" {
			target.Cause, target.Path = cause.Cause, cause.Path
		}
		if target.Pool == "" && cause.Pool != "" {
			target.Pool = cause.Pool
		}
		if target.NeedBytes == nil && cause.NeedBytes != nil {
			v := *cause.NeedBytes
			target.NeedBytes = &v
		}
		if target.FreeBytes == nil && cause.FreeBytes != nil {
			v := *cause.FreeBytes
			target.FreeBytes = &v
		}
		if target.ShortfallBytes == nil && cause.ShortfallBytes != nil {
			v := *cause.ShortfallBytes
			target.ShortfallBytes = &v
		}
		if target.CanForce == nil && cause.CanForce != nil {
			v := *cause.CanForce
			target.CanForce = &v
		}
	}
	for id, commitErr := range l.selectiveCommitErrors {
		index := slices.IndexFunc(snapshot.Models, func(model wire.LocalModel) bool { return model.ID == id })
		if index < 0 {
			delete(l.selectiveCommitErrors, id)
			continue
		}
		if snapshot.Models[index].State == "downloading" || snapshot.Models[index].State == "loading" || snapshot.Models[index].State == "loaded" {
			delete(l.selectiveCommitErrors, id)
			continue
		}
		copied := *commitErr
		snapshot.Models[index].State = "failed"
		snapshot.Models[index].Error = &copied
	}
}

// loadedKey names the loaded models and their effective context windows; a
// change means Pi's model list or effective posture changed.
func loadedKey(snapshot wire.LocalModelsSnapshot) string {
	var loaded []string
	for _, model := range snapshot.Models {
		if model.State == "loaded" {
			loaded = append(loaded, fmt.Sprintf("%s:%d", model.ID, effectiveContextTokens(model)))
		}
	}
	sort.Strings(loaded)
	return strings.Join(loaded, "\x01")
}

func (l *Library) preserveSupervisedDownloadsLocked(snapshot *wire.LocalModelsSnapshot) {
	if l.current == nil || !l.current.Available || snapshot == nil || !snapshot.Available || len(l.jobs) == 0 {
		return
	}
	live := make(map[string]*wire.LocalModelDownloadProgress)
	for i := range l.current.Models {
		model := &l.current.Models[i]
		activeJob := l.jobs[model.ID]
		if activeJob != nil && activeJob.action.Name == ActionDownload && model.State == "downloading" && model.Download != nil {
			live[model.ID] = model.Download
		}
	}
	if len(live) == 0 {
		return
	}
	for i := range snapshot.Models {
		model := &snapshot.Models[i]
		prevDL, ok := live[model.ID]
		if !ok {
			continue
		}
		switch model.State {
		case "downloading":
			model.Download = mergeModelDownloadProgressWithTracker(l.downloadTracker, model.ID, prevDL, model.Download, l.now())
			model.Endpoint = nil
			model.Error = nil
			model.Note = nil
		case "absent":
			model.State = "downloading"
			model.Download = cloneDownloadProgress(prevDL)
			model.Endpoint = nil
			model.Error = nil
			model.Note = nil
		}
	}
}

func (l *Library) commit(snapshot wire.LocalModelsSnapshot, postSettle bool, startedJobs map[string]*job) wire.LocalModelsSnapshot {
	return l.commitWithUnloadFenceAndPrior(snapshot, postSettle, startedJobs, unloadFenceSnapshot{}, nil)
}

func (l *Library) commitWithUnloadFence(snapshot wire.LocalModelsSnapshot, postSettle bool, startedJobs map[string]*job, unloadFence unloadFenceSnapshot) wire.LocalModelsSnapshot {
	return l.commitWithUnloadFenceAndPrior(snapshot, postSettle, startedJobs, unloadFence, nil)
}

func (l *Library) commitWithUnloadFenceAndPrior(snapshot wire.LocalModelsSnapshot, postSettle bool, startedJobs map[string]*job, unloadFence unloadFenceSnapshot, priorFenced map[string]struct{}) wire.LocalModelsSnapshot {
	return l.commitWithUnloadFenceAndPriorHook(snapshot, postSettle, startedJobs, unloadFence, priorFenced, nil)
}

func (l *Library) commitWithUnloadFenceAndPriorHook(snapshot wire.LocalModelsSnapshot, postSettle bool, startedJobs map[string]*job, unloadFence unloadFenceSnapshot, priorFenced map[string]struct{}, beforePublishLocked func()) wire.LocalModelsSnapshot {
	return l.commitWithUnloadFenceMetaAndPriorHook(snapshot, nil, postSettle, startedJobs, unloadFence, priorFenced, beforePublishLocked)
}

func (l *Library) commitWithUnloadFenceMetaAndPriorHook(snapshot wire.LocalModelsSnapshot, meta *pendingSnapshotMeta, postSettle bool, startedJobs map[string]*job, unloadFence unloadFenceSnapshot, priorFenced map[string]struct{}, beforePublishLocked func()) wire.LocalModelsSnapshot {
	l.publishMu.Lock()
	defer l.publishMu.Unlock()
	l.mu.Lock()
	l.preserveSupervisedDownloadsLocked(&snapshot)
	restoredStaleIDs := l.keepRowsForJobsChangedDuringReadLocked(&snapshot, startedJobs)
	fencedAtCommit, _ := l.fenceStaleLoadedRowsAfterUnloadLocked(&snapshot, unloadFence)
	allFenced := make(map[string]struct{}, len(priorFenced)+len(fencedAtCommit))
	for id := range priorFenced {
		allFenced[id] = struct{}{}
	}
	for id := range fencedAtCommit {
		allFenced[id] = struct{}{}
	}
	l.applyEngineUpgradeOverlaysLocked(&snapshot)
	activeDownloads := make(map[string]struct{})
	for i := range snapshot.Models {
		if snapshot.Models[i].State == "downloading" {
			activeDownloads[snapshot.Models[i].ID] = struct{}{}
		}
	}
	l.downloadTracker.prune(activeDownloads)
	l.current = &snapshot
	l.applyPendingSnapshotMetaLocked(snapshot, meta, restoredStaleIDs)
	var clearOMLXCtxIDs []string
	if snapshot.Available {
		if len(allFenced) > 0 {
			for id := range allFenced {
				delete(l.healthURLs, id)
				delete(l.piInstances, id)
				if act := l.activity[id]; act != nil && act.activeLeases == 0 {
					delete(l.activity, id)
				}
			}
			l.lastRefreshAt = time.Time{}
		} else {
			l.lastRefreshAt = l.now()
		}
		if postSettle {
			l.postSettleSnapshot = true
		}
		nextEngines := make(map[string]piServingHints, len(snapshot.Models))
		for _, row := range snapshot.Models {
			if row.State == "failed" {
				// Never bump activePresetGen while an active load/recovery is
				// holding the reservation and a concurrent refresh still observes
				// the pre-load failed row.
				if l.jobs[row.ID] == nil && l.loadReservations[row.ID] == nil {
					l.clearLoadedPresetLocked(row.ID)
					clearOMLXCtxIDs = append(clearOMLXCtxIDs, row.ID)
				}
				continue
			}
			if row.State != "loaded" {
				if row.State != "loading" && l.jobs[row.ID] == nil && l.loadReservations[row.ID] == nil {
					if _, tracked := l.activeLoadedPresets[row.ID]; tracked {
						l.clearLoadedPresetLocked(row.ID)
						clearOMLXCtxIDs = append(clearOMLXCtxIDs, row.ID)
					}
				}
				continue
			}
			if observed := l.runtimeByModel[row.ID]; observed.matches(row) {
				if norm := NormalizeLocalPiModel(row.PiModel); norm != "" {
					nextEngines[norm] = piServingHints{observed.engineFamily, observed.progress}
				}
			} else if engine := l.rowEngineLocked(row); engine != "" {
				if norm := NormalizeLocalPiModel(row.PiModel); norm != "" {
					nextEngines[norm] = piServingHints{family: engine}
				}
			}
		}
		l.diskEngines = nextEngines
	} else {
		l.diskEngines = make(map[string]piServingHints)
	}
	if beforePublishLocked != nil {
		beforePublishLocked()
	}
	l.signalLocked()
	retryTargets, retryStopGen, retryWGAdded := l.collectReadyIdlePrefixWarmupRetriesLocked()
	// Progress lines edit current in place; receivers get their own copy
	// cloned before mu is released.
	published := cloneSnapshot(snapshot)
	l.mu.Unlock()
	retryStarted := false
	defer func() {
		if retryWGAdded && !retryStarted {
			l.wg.Done()
		}
	}()
	if len(clearOMLXCtxIDs) > 0 {
		for _, omlx := range l.OMLXBackends() {
			for _, id := range clearOMLXCtxIDs {
				omlx.SetModelContextPreset(id, 0)
			}
		}
	}
	l.publishSafely(published)
	if retryWGAdded {
		retryStarted = true
		go func(targets map[string]prefixWarmupFingerprint, stopGen uint64) {
			defer l.wg.Done()
			l.reconcileIdleDeferredPrefixWarmupRetries(targets, stopGen)
		}(retryTargets, retryStopGen)
	}
	return cloneSnapshot(published)
}

// A signed install can outlive the gateway request. Acknowledge scheduling
// once and let the updater publish progress and the verified library snapshot.
func (l *Library) startKitSetup(ctx context.Context, deadline time.Time) (*wire.LocalModelActionRefusal, bool) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if ctx.Err() != nil || !time.Now().Before(deadline) {
		return nil, false
	}
	if l.closed {
		return &closedRefusal, true
	}
	if l.stoppingCount > 0 {
		return &stoppingRefusal, true
	}
	if !l.kitSetupRunning {
		l.kitSetupRunning = true
		l.wg.Go(func() {
			defer func() {
				l.mu.Lock()
				l.kitSetupRunning = false
				l.mu.Unlock()
			}()
			if err := l.toolHandle.activate(l.ctx, true); err != nil && l.ctx.Err() == nil {
				l.refreshMu.Lock()
				defer l.refreshMu.Unlock()
				if l.currentTool() == nil {
					l.commit(unavailable(CodeToolFailed, "Could not prepare Linger Model Runtime.", l.now()), false, nil)
				}
			}
		})
	}
	return nil, true
}

// Act starts one action and returns the tool's answer: accepted (nil) or
// its refusal. deadline is when the requester stops waiting. When it passes
// before the tool has decided, answered is false: the Daemon does not guess
// an answer, the requester reports the action as unconfirmed, and the
// outcome reaches the owner through the snapshots published once the tool
// decides.
func (l *Library) Act(ctx context.Context, action Action, deadline time.Time) (refusal *wire.LocalModelActionRefusal, answered bool) {
	return l.actWithOrigin(ctx, action, deadline, false)
}

// actWithOrigin is Act with explicit load origin. EnsureLoaded JIT loads
// pass ensureOrigin=true: they fence/reserve like manual loads (so they can
// never overlap an automatic restart) but a settled success does not reset
// the crash circuit breaker; only an explicit manual success (or verified
// stability) does.
func (l *Library) actWithOrigin(ctx context.Context, action Action, deadline time.Time, ensureOrigin bool) (refusal *wire.LocalModelActionRefusal, answered bool) {
	action, replacement := l.prepareJITLoadAction(action, ensureOrigin)
	if action.Name == ActionLoad {
		if backend, engine := l.backendForModelLoad(action.Model); backend != nil {
			return l.runBackendLoadActionWithOptions(ctx, action.Model, backend, engine, deadline, backendLoadOptions{ensureOrigin: ensureOrigin, jitReplacement: replacement})
		}
		l.mu.Lock()
		known := l.current != nil
		l.mu.Unlock()
		if !known && l.hasLoadableBackend() {
			l.Refresh(ctx)
			if backend, engine := l.backendForModelLoad(action.Model); backend != nil {
				action, replacement = l.prepareJITLoadAction(action, ensureOrigin)
				return l.runBackendLoadActionWithOptions(ctx, action.Model, backend, engine, deadline, backendLoadOptions{ensureOrigin: ensureOrigin, jitReplacement: replacement})
			}
		}
	}
	if action.Name == ActionUnload {
		if backend, engine := l.backendForModelUnload(action.Model); backend != nil {
			l.mu.Lock()
			disarmLogs, settleChans := l.crashAutoRestartDisarmAndCaptureLocked(action.Model, "explicit_unload")
			l.mu.Unlock()
			emitCrashLogEntries(disarmLogs)
			return l.runBackendUnloadAction(ctx, action, backend, engine, deadline, settleChans)
		}
	}
	if action.Name == ActionRefresh && l.currentTool() == nil && l.toolHandle != nil {
		if u := l.toolHandle.updater; u != nil && !u.disabled {
			return l.startKitSetup(ctx, deadline)
		}
	}
	if err := l.toolHandle.activate(ctx, false); err != nil {
		if len(l.backends) == 0 {
			return &wire.LocalModelActionRefusal{Code: CodeToolFailed, Detail: "Could not prepare Linger Model Runtime."}, true
		}
		slog.Warn("local_models.kit_activate_failed_with_backends", "error", err)
	}
	tool := l.currentTool()
	if tool == nil || !tool.installed() {
		// Backend-only libraries have no legacy tool: Cancel/Remove/Unload
		// must still disarm pending automatic restarts before returning.
		if action.Name == ActionCancel || action.Name == ActionUnload || action.Name == ActionRemove {
			reason := "explicit_unload"
			if action.Name == ActionCancel {
				reason = "explicit_cancel"
			} else if action.Name == ActionRemove {
				reason = "explicit_remove"
			}
			l.mu.Lock()
			disarmLogs, settleChans := l.crashAutoRestartDisarmAndCaptureLocked(action.Model, reason)
			l.mu.Unlock()
			emitCrashLogEntries(disarmLogs)
			if action.Name != ActionCancel {
				if backend, engine := l.backendForModelUnload(action.Model); backend != nil {
					return l.runBackendUnloadAction(ctx, action, backend, engine, deadline, settleChans)
				}
			} else {
				waitCrashSettleChans(settleChans, crashTeardownSettleTimeout)
				return nil, true
			}
		}
		if action.Name == ActionRefresh {
			snapshot := l.Refresh(ctx)
			if len(l.backends) > 0 {
				if snapshot.Available {
					return nil, true
				}
				code := CodeToolFailed
				detail := ""
				if snapshot.Reason != nil {
					code = snapshot.Reason.Code
					detail = snapshot.Reason.Detail
				}
				return &wire.LocalModelActionRefusal{Code: code, Detail: detail}, true
			}
		}
		return &wire.LocalModelActionRefusal{Code: CodeToolNotInstalled}, true
	}
	switch action.Name {
	case ActionRefresh:
		if snapshot := l.Refresh(ctx); !snapshot.Available {
			code := CodeToolFailed
			detail := ""
			if snapshot.Reason != nil {
				code = snapshot.Reason.Code
				detail = snapshot.Reason.Detail
			}
			return &wire.LocalModelActionRefusal{Code: code, Detail: detail}, true
		}
		return nil, true
	case ActionDownload:
		action.StagingDir = ""
		l.mu.Lock()
		delete(l.selectiveCommitErrors, action.Model)
		l.mu.Unlock()
		var cleanedFiles []string
		if len(action.SelectedFiles) > 0 {
			var filesErr error
			cleanedFiles, filesErr = NormalizeOMLXActionSelectedFiles(action.SelectedFiles)
			if filesErr != nil {
				return &wire.LocalModelActionRefusal{
					Code:   "INVALID_SELECTED_FILES",
					Detail: "selected_files contains an invalid, duplicate, or disallowed relative filename",
				}, true
			}
			action.SelectedFiles = cleanedFiles
		}
		defer l.beginUserPrefetchPreemption()()
		l.mu.Lock()
		known := l.current != nil
		l.mu.Unlock()
		if !known {
			// Progress lines update the last snapshot; read one first.
			l.Refresh(ctx)
		}
		if len(cleanedFiles) > 0 {
			view := l.currentEligibilityView()
			if modelsDir := l.modelsDirForSnapshot(view.snap); modelsDir != "" {
				matchedRow, errCode, _ := evaluateOMLXCatalogEligibility(view, action.Model)
				if errCode != "" {
					return &wire.LocalModelActionRefusal{
						Code:   "INVALID_SELECTED_FILES",
						Detail: "selected_files download requires a fresh, uniquely oMLX-owned catalog model",
					}, true
				}
				if _, targetErr := ValidateSelectedDownloadTargetsForModelWithSnapshotAndPeers(modelsDir, action.Model, matchedRow, view.snap, view.rawPeerClaims, cleanedFiles); targetErr != nil {
					return &wire.LocalModelActionRefusal{
						Code:   "INVALID_SELECTED_FILES",
						Detail: "selected_files resolves outside the owning model weights directory, collides with another model, or traverses a symlink",
					}, true
				}
			}
		}
		return l.startJob(ctx, action, deadline)
	case ActionLoad:
		defer l.beginUserPrefetchPreemption()()
		if ensureOrigin {
			return l.startLoadWithOptions(ctx, action, deadline, startLoadOptions{ensureOrigin: true})
		}
		return l.startLoad(ctx, action, deadline, false)
	case ActionUpgradeEngine:
		defer l.beginUserPrefetchPreemption()()
		l.SuppressCrashAutoRestart(action.Model, "engine_upgrade")
		return l.startEngineUpgrade(ctx, action, deadline)
	case ActionCancel:
		defer l.beginUserPrefetchPreemption()()
		l.mu.Lock()
		if active, ok := l.jobs[action.Model]; ok && active != nil && active.action.Name == ActionDownload {
			if l.cancelledDownloads == nil {
				l.cancelledDownloads = make(map[string]bool)
			}
			l.cancelledDownloads[action.Model] = true
		}
		disarmLogs, settleChans := l.crashAutoRestartDisarmAndCaptureLocked(action.Model, "explicit_cancel")
		l.mu.Unlock()
		emitCrashLogEntries(disarmLogs)
		if l.cancelDeferredEngineUpgrade(action.Model) {
			return nil, true
		}
		return l.runAction(ctx, action, deadline, settleChans)
	case ActionUnload, ActionRemove:
		defer l.beginUserPrefetchPreemption()()
		reason := "explicit_unload"
		if action.Name == ActionRemove {
			reason = "explicit_remove"
		}
		l.mu.Lock()
		disarmLogs, settleChans := l.crashAutoRestartDisarmAndCaptureLocked(action.Model, reason)
		l.mu.Unlock()
		emitCrashLogEntries(disarmLogs)
		return l.runAction(ctx, action, deadline, settleChans)
	}
	return &wire.LocalModelActionRefusal{Code: CodeToolFailed, Detail: "unknown local model action"}, true
}

// catalogRowForModel returns a copy of the unique catalog snapshot row for
// modelID, or nil when modelID is absent or ambiguous.
func (l *Library) catalogRowForModel(modelID string) *wire.LocalModel {
	if l == nil {
		return nil
	}
	id := strings.TrimSpace(modelID)
	if id == "" {
		return nil
	}
	snap := l.Snapshot()
	if snap == nil {
		return nil
	}
	var matched *wire.LocalModel
	for i := range snap.Models {
		if snap.Models[i].ID == id {
			if matched != nil {
				return nil
			}
			copied := snap.Models[i]
			matched = &copied
		}
	}
	return matched
}

// RemoveModelIfIdle deletes an installed local model only when it has no active
// inference leases and no in-flight download/load job. It atomically reserves
// the non-forced unload barrier so concurrent AcquireUseChecked callers cannot
// race into a deleting model, and fails closed with CodeModelBusy without
// running the localmodels tool when the model is busy.
func (l *Library) RemoveModelIfIdle(ctx context.Context, modelID string, deadline time.Time) (*wire.LocalModelActionRefusal, bool) {
	if l == nil {
		return &wire.LocalModelActionRefusal{Code: CodeToolNotInstalled}, true
	}
	id := strings.TrimSpace(modelID)
	if !ValidModelID(id) {
		return &wire.LocalModelActionRefusal{Code: "INVALID_MODEL_ID", Detail: "invalid local model id"}, true
	}
	l.mu.Lock()
	if l.hasActiveLeasesLocked(id) || l.isUnloadingLocked(id) {
		l.mu.Unlock()
		return &wire.LocalModelActionRefusal{
			Code:   CodeModelBusy,
			Detail: "model has active inference requests or an unload in progress",
		}, true
	}
	if active := l.jobs[id]; active != nil || l.loadReservationHeldLocked(id) {
		l.mu.Unlock()
		return &wire.LocalModelActionRefusal{
			Code:   CodeModelBusy,
			Detail: "model has an active download or load job",
		}, true
	}
	if row := l.rowByIDLocked(id); row != nil && (row.State == "downloading" || row.State == "loading") {
		state := row.State
		l.mu.Unlock()
		return &wire.LocalModelActionRefusal{
			Code:   CodeModelBusy,
			Detail: "model is currently " + state,
		}, true
	}
	l.mu.Unlock()
	return l.Act(ctx, Action{
		Name:          ActionRemove,
		Model:         id,
		RespectLeases: true,
	}, deadline)
}

// runOnce runs a call that prints one JSON document and returns its stdout.
// Output goes to files and a timeout kills only the tool itself: a call may
// start or restart a long-lived server (the local model gateway) that
// inherits its output and process group, and that server must survive.
func (l *Library) runOnce(ctx context.Context, action Action) ([]byte, int, error) {
	tool, gen := l.toolHandle.Snapshot()
	return l.runOnceWithTool(ctx, tool, gen, action)
}

func (l *Library) runOnceWithTool(ctx context.Context, tool *Tool, gen uint64, action Action) ([]byte, int, error) {
	if tool == nil {
		return nil, -1, errors.New("localmodels tool is not configured")
	}
	if tool.hasManagement() {
		defer l.holdKit()()
		c, err := l.modelClient(ctx, tool, gen)
		if err != nil {
			return nil, -1, err
		}
		if action.Name == ActionRefresh {
			return c.librarySnapshot(ctx)
		}
		return c.runManagement(ctx, libraryActions, action)
	}
	limit := int64(maxEventLine)
	if action.Name == ActionRefresh {
		limit = maxStatusOutputBytes
	}
	output, stderrBytes, exitCode, err := tool.runBuffered(ctx, l.environment, l.jobDirectory, "job", limit, tool.arguments(action), nil)
	if exitCode != 0 && len(stderrBytes) > 0 {
		// Local diagnostics only: tool prose can name local paths.
		slog.Debug("local_models.tool_stderr", "action", action.Name, "stderr", string(stderrBytes))
	}
	return output, exitCode, err
}

func readBounded(path string, limit int64) ([]byte, error) {
	file, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer file.Close()
	return io.ReadAll(io.LimitReader(file, limit))
}

func (p *pendingAnswer) giveNonBlocking(refusal *wire.LocalModelActionRefusal) {
	select {
	case p.answer <- refusal:
	default:
	}
}

func (l *Library) bumpLoadCommitEpochLocked(modelID string) {
	if modelID == "" {
		return
	}
	if l.loadCommitEpoch == nil {
		l.loadCommitEpoch = make(map[string]uint64)
	}
	l.loadCommitEpoch[modelID]++
}

func (l *Library) tryAcquireLoadReservationForModelLocked(modelID, owner string) (*loadReservation, bool) {
	if l.isUnloadingLocked(modelID) {
		return nil, false
	}
	return l.tryAcquireLoadReservationLocked(modelID, owner)
}

func (l *Library) waitForLoadReservationAndUnload(ctx context.Context, modelID, owner string, out **loadReservation) bool {
	for {
		if ctx.Err() != nil || l.ctx.Err() != nil {
			return false
		}
		l.mu.Lock()
		if l.closed || l.closing.Load() {
			l.mu.Unlock()
			return false
		}
		if l.isUnloadingLocked(modelID) {
			if l.unloadWaitCh == nil {
				l.unloadWaitCh = make(chan struct{})
			}
			waitCh := l.unloadWaitCh
			l.mu.Unlock()
			select {
			case <-waitCh:
			case <-ctx.Done():
				return false
			case <-l.ctx.Done():
				return false
			}
			continue
		}
		if res, ok := l.tryAcquireLoadReservationLocked(modelID, owner); ok {
			*out = res
			l.mu.Unlock()
			return true
		}
		done := l.loadReservations[modelID].done
		l.mu.Unlock()
		select {
		case <-done:
		case <-ctx.Done():
			return false
		case <-l.ctx.Done():
			return false
		}
	}
}

// runAction answers unload, remove and cancel once the tool finishes.
func (l *Library) runAction(ctx context.Context, action Action, deadline time.Time, settleChans []chan struct{}) (*wire.LocalModelActionRefusal, bool) {
	if !l.track(1) {
		refusal := closedRefusal
		return &refusal, true
	}
	var target *job
	if action.Name == ActionCancel {
		l.mu.Lock()
		target = l.jobs[action.Model]
		l.mu.Unlock()
	}
	answer := newPendingAnswer()
	go func() {
		defer l.wg.Done()
		defer func() {
			if r := recover(); r != nil {
				slog.Error("local_models.action_worker_panic", "action", action.Name, "model", action.Model, "panic", redact.Text(fmt.Sprint(r)))
				answer.giveNonBlocking(&wire.LocalModelActionRefusal{
					Code:   CodeToolFailed,
					Detail: "localmodels action worker panicked",
				})
			}
		}()
		// Serialize teardown against an automatic load it just invalidated:
		// wait (bounded) for the cancelled/killed attempt and its supervised
		// child to settle before running the unload/remove tool, so nothing
		// can write "loaded" after this action is acknowledged. Manual jobs
		// are not in settleChans and keep their survival semantics.
		if len(settleChans) > 0 {
			waitCrashSettleChans(settleChans, crashTeardownSettleTimeout)
		}
		cancelledProbe := false
		marksUnloading := action.Name == ActionUnload || action.Name == ActionRemove
		releaseUnload := func() {}
		var unloadLoadEpoch uint64
		if marksUnloading {
			force := action.Force || action.ForceTerminate || (action.Name == ActionRemove && !action.RespectLeases)
			l.mu.Lock()
			if l.loadReservationHeldLocked(action.Model) || (l.jobs[action.Model] != nil && l.jobs[action.Model].action.Name == ActionLoad) {
				l.mu.Unlock()
				answer.give(&wire.LocalModelActionRefusal{
					Code:   CodeModelBusy,
					Detail: "model has a load in progress",
				})
				return
			}
			if action.RespectLeases {
				if l.jobs[action.Model] != nil {
					l.mu.Unlock()
					answer.give(&wire.LocalModelActionRefusal{
						Code:   CodeModelBusy,
						Detail: "model has an active download or load job",
					})
					return
				}
				if row := l.rowByIDLocked(action.Model); row != nil && (row.State == "downloading" || row.State == "loading") {
					state := row.State
					l.mu.Unlock()
					answer.give(&wire.LocalModelActionRefusal{
						Code:   CodeModelBusy,
						Detail: "model is currently " + state,
					})
					return
				}
			}
			var reserveErr error
			releaseUnload, reserveErr = l.tryReserveUnloadContextLocked(ctx, []string{action.Model}, force)
			if reserveErr != nil {
				l.mu.Unlock()
				answer.give(&wire.LocalModelActionRefusal{
					Code:   CodeModelBusy,
					Detail: "model has active inference requests or an unload in progress",
				})
				return
			}
			unloadLoadEpoch = l.loadCommitEpoch[action.Model]
			delete(l.pendingEngineUpgrades, action.Model)
			delete(l.engineUpgradeNotices, action.Model)
			invalidated, warmupCancels := l.cancelPrefixWarmupLocked(action.Model)
			l.mu.Unlock()
			defer releaseUnload()
			invokeCancelFuncs(warmupCancels)
			l.notifyBeforeModelTeardown()
			l.notifyPrefixWarmupInvalidatedModels(invalidated)
			cancelledProbe = l.cancelProbeOutsideLock(action.Model)
		}
		runCtx, cancel := context.WithTimeout(l.ctx, l.actionTimeout)
		defer cancel()
		stdout, exitCode, err := l.runOnce(runCtx, action)
		refusal := documentRefusal(stdout, exitCode, err)
		// The download can finish its cancellation and release its claim
		// before Kit replies. Only that exact job can confirm the outcome.
		if refusal != nil && refusal.Code == "INVALID_STATE" && target != nil && target.cancelled.Load() {
			refusal = nil
		}
		slog.Info("local_models.action_finished", "action", action.Name, "model", action.Model,
			"exit_code", exitCode, "refused", refusal != nil)
		// Publish the refreshed snapshot before answering a successful action so
		// the gateway receives the updated state ahead of the reply.
		if refusal == nil {
			if marksUnloading {
				l.finalizeUnloadedModelsWithLoadEpoch(map[string]uint64{action.Model: unloadLoadEpoch})
			}
			snap := l.Refresh(l.ctx)
			if marksUnloading {
				l.persistStandbyResumeIfIdle(snap)
			}
			releaseUnload()
			answer.give(nil)
			if action.Name != ActionCancel {
				l.runtimeChanged()
			}
			return
		}
		releaseUnload()
		answer.give(refusal)
		if answer.missed() || cancelledProbe {
			// Nobody heard the refusal, or an active concurrency probe was
			// cancelled before the refused call: refresh so the owner sees
			// accurate state.
			l.Refresh(l.ctx)
		}
	}()
	return answer.await(ctx, deadline)
}

func (l *Library) backendForModelLoad(modelID string) (LoadableBackend, string) {
	if modelID == "" || len(l.backends) == 0 {
		return nil, ""
	}
	l.mu.Lock()
	targetRow := wire.LocalModel{ID: modelID}
	if l.current != nil {
		if row := l.rowLocked(func(model wire.LocalModel) bool { return model.ID == modelID }); row != nil {
			targetRow = *row
		}
	}
	l.mu.Unlock()
	backend := l.loadBackendFor(targetRow)
	if backend == nil {
		return nil, ""
	}
	engine := normalizeModelTelemetryEngine(targetRow.Engine)
	if engine == "" {
		if named, ok := backend.(LocalModelBackend); ok {
			engine = normalizeModelTelemetryEngine(named.Name())
		}
	}
	return backend, engine
}

// unloadBackendModelForGeneration POSTs an unload bound to the original
// load's generation/exited when the backend supports it; otherwise it
// falls back to the plain unload.
func unloadBackendModelForGeneration(ctx context.Context, backend LoadableBackend, unloadable IdleUnloadableBackend, modelID string, expectGen uint64, expectExited chan struct{}) error {
	if bound, ok := backend.(interface {
		UnloadModelForGeneration(ctx context.Context, modelID string, expectGen uint64, expectExited chan struct{}) error
	}); ok && expectGen != 0 {
		return bound.UnloadModelForGeneration(ctx, modelID, expectGen, expectExited)
	}
	return unloadable.UnloadModel(ctx, modelID)
}

const (
	defaultDrainReconcileTimeout     = 10 * time.Second
	defaultDrainCleanupReserve       = 2 * time.Second
	defaultDrainReconcileMaxAttempts = 30
	defaultDrainReconcileInterval    = 100 * time.Millisecond
)

func drainCleanupReserveFor(totalTimeout time.Duration) time.Duration {
	if totalTimeout <= 0 {
		return 0
	}
	return min(defaultDrainCleanupReserve, totalTimeout/4)
}

// drainFencedBackendLoad reconciles a fenced automatic backend load whose
// worker returned after invalidation. A backend async load (HTTP 202) may
// still be running server-side: poll snapshot state under an independent
// bounded context until the load reaches a terminal state, corrective-
// unload if it landed loaded, and confirm idle. Reconciliation is strictly
// bounded by max duration (with corrective cleanup reserved inside the total
// deadline), max attempts, library shutdown, and unconfirmed-timeout /
// unload-abort errors so a missing row after timeout never loops indefinitely
// holding the reservation. When the original fenced load confirmed success
// (synchronously or via final async tracker settlement) and reconciliation
// exhausts its poll window with the row still hidden, a bounded
// same-generation corrective unload runs inside the remaining total deadline
// before releasing. Corrective cleanup is bound strictly to the owning
// reservation: if a newer owner holds the model, this stale worker must never
// unload it.
func (l *Library) drainFencedBackendLoad(backend LoadableBackend, modelID string, ownReservation *loadReservation, expectGen uint64, expectExited, expectDone chan struct{}, confirmedLoad ...bool) {
	l.drainFencedBackendLoadWithin(backend, modelID, ownReservation, expectGen, expectExited, expectDone, defaultDrainReconcileTimeout, confirmedLoad...)
}

func (l *Library) drainFencedBackendLoadWithin(backend LoadableBackend, modelID string, ownReservation *loadReservation, expectGen uint64, expectExited, expectDone chan struct{}, totalTimeout time.Duration, confirmedLoad ...bool) {
	unloadable, ok := backend.(IdleUnloadableBackend)
	if !ok {
		return
	}
	loadConfirmed := len(confirmedLoad) > 0 && confirmedLoad[0]
	// oMLX corrective cleanup requires an actual admitted operation
	// captured at admission; with none (gen == 0 on a generation-aware
	// backend) there is nothing to reconcile — release cleanly with
	// zero unload cleanup instead of falling through to plain unload.
	if expectGen == 0 {
		if _, genAware := backend.(interface {
			ProcessGenerationAndExited() (uint64, chan struct{})
		}); genAware {
			return
		}
	}
	owns := func() bool {
		if ownReservation == nil {
			return true
		}
		l.mu.Lock()
		defer l.mu.Unlock()
		return l.loadReservations != nil && l.loadReservations[modelID] == ownReservation
	}
	// Corrective cleanup stays bound to the ORIGINAL load's immutable
	// (generation, exited) captured at admission and carried in by the
	// caller — never resolved or recaptured here, so a replacement
	// generation's async operation overwriting backend records can never
	// rebind this drain. A zero expectGen (non-202 synchronous loads)
	// disables generation fencing for this drain.
	genStale := func() bool {
		if expectGen == 0 {
			return false
		}
		genBackend, ok := backend.(interface {
			ProcessGenerationAndExited() (uint64, chan struct{})
		})
		if !ok {
			return false
		}
		genNow, _ := genBackend.ProcessGenerationAndExited()
		return genNow != expectGen
	}
	hasUnconfirmedTimeout := func() bool {
		reporter, ok := backend.(interface {
			hasUnconfirmedAsyncLoadTimeout(modelID string, expectGen uint64) bool
		})
		return ok && reporter.hasUnconfirmedAsyncLoadTimeout(modelID, expectGen)
	}
	// Accepted async (HTTP 202) operations are owned by the backend until
	// confirmed terminal settlement, termination, or tracker timeout; a queued
	// loaded:false snapshot is not settlement. Wait for the ORIGINAL
	// operation's done channel (carried from admission) first and reject a
	// stale generation before any model-ID lookup, so a replacement operation
	// can never rebind this drain to its own settlement. Backends without a
	// carried done fall back to the model-ID settler lookup.
	waitOwnership := func() bool {
		if expectGen != 0 && genStale() {
			return false
		}
		if expectDone != nil {
			renewTimer := time.NewTimer(crashBackendDrainTimeout)
			defer renewTimer.Stop()
			for {
				if !owns() || genStale() {
					return false
				}
				select {
				case <-expectDone:
					return true
				case <-expectExited:
					return false
				case <-l.ctx.Done():
					return true
				case <-renewTimer.C:
					// Renew ownership checks; a poll window alone is
					// never treated as settlement.
					renewTimer.Reset(crashBackendDrainTimeout)
				}
			}
		}
		if settler, ok := backend.(interface {
			WaitModelLoadSettled(ctx context.Context, modelID string) error
		}); ok {
			// Ownership is retained by the backend across polling timeouts:
			// keep waiting (fresh bounded contexts) until actual settlement,
			// ownership loss, or library shutdown. A settlement timeout is
			// never treated as settled.
			for {
				if !owns() || genStale() || l.ctx.Err() != nil {
					break
				}
				settleCtx, settleCancel := context.WithTimeout(l.ctx, crashBackendDrainTimeout)
				err := settler.WaitModelLoadSettled(settleCtx, modelID)
				settleCancel()
				if err == nil {
					break
				}
			}
		}
		return true
	}
	if genStale() {
		return
	}
	// Install the corrective-unload barrier BEFORE waiting on backend
	// settlement so no new use lease can slip in while the async load finishes.
	l.mu.Lock()
	if ownReservation != nil && (l.loadReservations == nil || l.loadReservations[modelID] != ownReservation) {
		l.mu.Unlock()
		return
	}
	releaseCorrectiveUnload, reservedInvalidated, reservedCancels := l.reserveCorrectiveUnloadLocked(modelID)
	l.mu.Unlock()
	defer releaseCorrectiveUnload()
	invokeCancelFuncs(reservedCancels)

	if !waitOwnership() {
		return
	}
	if genStale() || !owns() {
		return
	}
	if !loadConfirmed && (expectDone != nil || expectGen != 0) {
		if reporter, ok := backend.(interface {
			confirmedAsyncLoadLoaded(modelID string, expectGen uint64, expectDone chan struct{}) bool
		}); ok && reporter.confirmedAsyncLoadLoaded(modelID, expectGen, expectDone) {
			loadConfirmed = true
		}
	}
	if totalTimeout <= 0 {
		totalTimeout = defaultDrainReconcileTimeout
	}
	cleanupReserve := drainCleanupReserveFor(totalTimeout)
	drainDeadline := time.Now().Add(totalTimeout)
	pollDeadline := drainDeadline.Add(-cleanupReserve)
	pollWindowTimer := time.NewTimer(time.Until(pollDeadline))
	defer pollWindowTimer.Stop()

	notifiedTeardown := false
	didCorrectiveUnload := false
	notifyCorrectiveTeardown := func() {
		l.mu.Lock()
		if l.unloadEpoch == nil {
			l.unloadEpoch = make(map[string]uint64)
		}
		l.unloadEpoch[modelID]++
		probeCancel := l.detachProbeCancelLocked(modelID)
		moreInvalidated, moreCancels := l.cancelPrefixWarmupLocked(modelID)
		if probeCancel != nil {
			moreCancels = append([]context.CancelFunc{probeCancel}, moreCancels...)
		}
		l.mu.Unlock()
		invokeCancelFuncs(moreCancels)
		if notifiedTeardown {
			return
		}
		notifiedTeardown = true
		var invalidated []string
		hasConcreteMore := false
		for _, item := range moreInvalidated {
			if item != "" {
				hasConcreteMore = true
				break
			}
		}
		for _, item := range reservedInvalidated {
			if item == "" && hasConcreteMore {
				continue
			}
			invalidated = append(invalidated, item)
		}
		reservedInvalidated = nil
		invalidated = append(invalidated, moreInvalidated...)
		l.notifyBeforeModelTeardown()
		l.notifyPrefixWarmupInvalidatedModels(invalidated)
	}

	correctiveUnloadOnExhaustion := func() {
		if !loadConfirmed || !owns() || genStale() {
			return
		}
		if runner, ok := backend.(interface{ Running() bool }); ok && !runner.Running() {
			return
		}
		if expectExited != nil {
			select {
			case <-expectExited:
				return
			default:
			}
		}
		if hasUnconfirmedTimeout() {
			return
		}
		if !time.Now().Before(drainDeadline) {
			return
		}
		l.mu.Lock()
		hasLeases := l.hasActiveLeasesLocked(modelID)
		l.mu.Unlock()
		if hasLeases {
			return
		}
		notifyCorrectiveTeardown()
		unloadDeadline := drainDeadline
		if maxDeadline := time.Now().Add(5 * time.Second); maxDeadline.Before(unloadDeadline) {
			unloadDeadline = maxDeadline
		}
		if l.ctx.Err() != nil {
			if cancelCap := time.Now().Add(cleanupReserve); cancelCap.Before(unloadDeadline) {
				unloadDeadline = cancelCap
			}
		}
		correctCtx, correctCancel := context.WithDeadline(context.Background(), unloadDeadline)
		defer correctCancel()
		if err := unloadBackendModelForGeneration(correctCtx, backend, unloadable, modelID, expectGen, expectExited); err != nil {
			slog.Warn("local_models.fenced_backend_drain_fallback_unload_failed", "model", modelID, "error", redact.Text(err.Error()))
		} else {
			l.finalizeUnloadedModelsWithDisarm(map[string]struct{}{modelID: {}}, false)
		}
	}
	refreshRow := func() (*wire.LocalModel, bool, bool) {
		remaining := time.Until(pollDeadline)
		if remaining <= 0 || l.ctx.Err() != nil {
			return nil, false, false
		}
		refreshCtx, cancel := context.WithTimeout(l.ctx, min(15*time.Second, remaining))
		defer cancel()
		if expectExited != nil {
			stopWatch := make(chan struct{})
			defer close(stopWatch)
			go func() {
				select {
				case <-expectExited:
					cancel()
				case <-stopWatch:
				}
			}()
		}
		l.Refresh(refreshCtx)
		if refreshCtx.Err() != nil {
			return nil, false, false
		}
		l.mu.Lock()
		defer l.mu.Unlock()
		return l.rowByIDLocked(modelID), l.carriedRows[modelID], true
	}
	ticker := time.NewTicker(defaultDrainReconcileInterval)
	defer ticker.Stop()
	// With the corrective unload barrier already held under l.mu, no new use
	// leases can enter; wait boundedly for any already-active leases to drain
	// to zero so corrective teardown never unloads a model underneath a live
	// caller.
	waitActiveLeasesDrained := func() bool {
		for {
			if !owns() || genStale() || !time.Now().Before(drainDeadline) {
				return false
			}
			if runner, ok := backend.(interface{ Running() bool }); ok && !runner.Running() {
				if didCorrectiveUnload && owns() && !genStale() {
					l.finalizeUnloadedModelsWithDisarm(map[string]struct{}{modelID: {}}, false)
				}
				return false
			}
			if expectExited != nil {
				select {
				case <-expectExited:
					if didCorrectiveUnload && owns() && !genStale() {
						l.finalizeUnloadedModelsWithDisarm(map[string]struct{}{modelID: {}}, false)
					}
					return false
				default:
				}
			}
			l.mu.Lock()
			if !l.hasActiveLeasesLocked(modelID) {
				l.mu.Unlock()
				return true
			}
			ch := l.leaseChanged
			if ch == nil {
				ch = make(chan struct{})
				l.leaseChanged = ch
			}
			l.mu.Unlock()
			select {
			case <-ch:
			case <-expectExited:
				if didCorrectiveUnload && owns() && !genStale() {
					l.finalizeUnloadedModelsWithDisarm(map[string]struct{}{modelID: {}}, false)
				}
				return false
			case <-l.ctx.Done():
				return false
			case <-ticker.C:
			}
		}
	}
	attempts := 0
	for {
		if !owns() || genStale() {
			return
		}
		if runner, ok := backend.(interface{ Running() bool }); ok && !runner.Running() {
			// Original child confirmed exited: queued work can never
			// commit on it, so settlement is confirmed by exit.
			if didCorrectiveUnload && owns() && !genStale() {
				l.finalizeUnloadedModelsWithDisarm(map[string]struct{}{modelID: {}}, false)
			}
			return
		}
		if hasUnconfirmedTimeout() {
			slog.Warn("local_models.fenced_backend_drain_unconfirmed_timeout", "model", modelID, "attempts", attempts)
			return
		}
		if l.ctx.Err() != nil {
			// Library closing: best-effort single corrective unload within the
			// remaining drain deadline if the load confirmed or last known row
			// is loaded and no active lease holds it, then stop draining
			// without waiting on Refresh.
			l.mu.Lock()
			row := l.rowByIDLocked(modelID)
			hasLeases := l.hasActiveLeasesLocked(modelID)
			l.mu.Unlock()
			if (loadConfirmed || (row != nil && row.State == "loaded")) && !hasLeases && owns() && !genStale() && time.Now().Before(drainDeadline) {
				notifyCorrectiveTeardown()
				unloadDeadline := drainDeadline
				if capDeadline := time.Now().Add(cleanupReserve); capDeadline.Before(unloadDeadline) {
					unloadDeadline = capDeadline
				}
				correctCtx, correctCancel := context.WithDeadline(context.Background(), unloadDeadline)
				err := unloadBackendModelForGeneration(correctCtx, backend, unloadable, modelID, expectGen, expectExited)
				correctCancel()
				if err == nil {
					l.finalizeUnloadedModelsWithDisarm(map[string]struct{}{modelID: {}}, false)
				}
			}
			return
		}
		if attempts >= defaultDrainReconcileMaxAttempts || !time.Now().Before(pollDeadline) {
			correctiveUnloadOnExhaustion()
			slog.Warn("local_models.fenced_backend_drain_exhausted", "model", modelID, "attempts", attempts)
			return
		}
		attempts++
		row, carried, refreshed := refreshRow()
		if !refreshed {
			continue
		}
		if row != nil {
			switch row.State {
			case "loading":
				// Server-side async load still in flight: wait boundedly for terminal.
			case "loaded":
				if !waitActiveLeasesDrained() {
					return
				}
				if !owns() || genStale() {
					return
				}
				if expectExited != nil {
					select {
					case <-expectExited:
						if didCorrectiveUnload && owns() && !genStale() {
							l.finalizeUnloadedModelsWithDisarm(map[string]struct{}{modelID: {}}, false)
						}
						return
					default:
					}
				}
				if !time.Now().Before(drainDeadline) {
					return
				}
				notifyCorrectiveTeardown()
				correctCtx, correctCancel := context.WithDeadline(l.ctx, drainDeadline)
				unloadErr := unloadBackendModelForGeneration(correctCtx, backend, unloadable, modelID, expectGen, expectExited)
				correctCancel()
				if unloadErr != nil && (errors.Is(unloadErr, ErrOMLXAsyncLoadUnconfirmed) ||
					errors.Is(unloadErr, ErrOMLXAsyncLoadTimeout) ||
					errors.Is(unloadErr, errOMLXDeliberateStop) ||
					errors.Is(unloadErr, errOMLXGenerationChanged) ||
					errors.Is(unloadErr, errOMLXProcessExited) ||
					errors.Is(unloadErr, errOMLXBackendClosed)) {
					slog.Warn("local_models.fenced_backend_drain_unload_aborted", "model", modelID, "attempts", attempts)
					return
				}
				didCorrectiveUnload = true
				// Loop boundedly to confirm a FRESH idle row (carried loaded rows
				// never confirm settlement).
			case "idle", "failed", "absent":
				if !carried {
					if didCorrectiveUnload {
						if row.State == "idle" {
							l.finalizeUnloadedModelsWithDisarm(map[string]struct{}{modelID: {}}, false)
						} else {
							l.mu.Lock()
							if l.unloadEpoch == nil {
								l.unloadEpoch = make(map[string]uint64)
							}
							if l.unloadConfirmedEpoch == nil {
								l.unloadConfirmedEpoch = make(map[string]uint64)
							}
							l.unloadEpoch[modelID]++
							l.unloadConfirmedEpoch[modelID]++
							delete(l.piInstances, modelID)
							delete(l.healthURLs, modelID)
							l.clearLoadedPresetLocked(modelID)
							l.mu.Unlock()
						}
					}
					// Fresh terminal row: load settled without landing
					// (or failed server-side). Nothing remains.
					return
				}
				// Carried rows are stale: keep polling boundedly for a fresh read.
			default:
				// downloading etc.: not terminal settlement yet.
			}
		}
		if (row == nil || row.State != "loaded") && hasUnconfirmedTimeout() {
			slog.Warn("local_models.fenced_backend_drain_unconfirmed_timeout", "model", modelID, "attempts", attempts)
			return
		}
		// Missing/carried rows are not immediate settlement, but reconciliation
		// remains strictly bounded by attempts, pollWindowTimer, and l.ctx.
		select {
		case <-expectExited:
			// Original child exited: corrective cleanup for it ends
			// now — never POST against a replacement process.
			if didCorrectiveUnload && owns() && !genStale() {
				l.finalizeUnloadedModelsWithDisarm(map[string]struct{}{modelID: {}}, false)
			}
			return
		case <-l.ctx.Done():
			// Re-enter the top-of-loop shutdown check for best-effort cleanup.
		case <-pollWindowTimer.C:
			correctiveUnloadOnExhaustion()
			slog.Warn("local_models.fenced_backend_drain_exhausted", "model", modelID, "attempts", attempts)
			return
		case <-ticker.C:
		}
	}
}

func (l *Library) runBackendLoadActionWithOptions(
	ctx context.Context,
	modelID string,
	backend LoadableBackend,
	engine string,
	deadline time.Time,
	opts backendLoadOptions,
) (*wire.LocalModelActionRefusal, bool) {
	// Manual/ensure admission reserves the model synchronously (and fences
	// any pending automatic restart) so a refresh observing the old failed
	// row can never schedule an overlapping automatic load while this
	// backend call is in flight.
	var reservation *loadReservation
	reservationWait := false
	if !opts.autoRestart {
		l.mu.Lock()
		logs := l.crashAutoRestartOnManualLoadStartLocked(modelID)
		if res, ok := l.tryAcquireLoadReservationForModelLocked(modelID, "manual"); ok {
			reservation = res
		} else {
			reservationWait = true
		}
		l.mu.Unlock()
		emitCrashLogEntries(logs)
	}
	if !l.track(1) {
		l.releaseLoadReservation(reservation)
		if opts.workerDoneClose != nil {
			opts.workerDoneClose()
		} else if opts.workerDone != nil {
			close(opts.workerDone)
		}
		refusal := closedRefusal
		return &refusal, true
	}
	answer := newPendingAnswer()
	go func() {
		defer l.wg.Done()
		if opts.workerDoneClose != nil {
			defer opts.workerDoneClose()
		} else if opts.workerDone != nil {
			defer close(opts.workerDone)
		}
		defer func() {
			if r := recover(); r != nil {
				slog.Error("local_models.backend_load_worker_panic", "model", modelID, "engine", engine, "panic", redact.Text(fmt.Sprint(r)))
				answer.giveNonBlocking(&wire.LocalModelActionRefusal{
					Code:   CodeLoadFailed,
					Detail: "backend model load worker panicked",
				})
			}
		}()
		defer func() {
			l.releaseLoadReservation(reservation)
		}()
		if reservationWait {
			if !l.waitForLoadReservationAndUnload(ctx, modelID, "manual", &reservation) {
				refusal := &wire.LocalModelActionRefusal{Code: CodeLoadTimeout, Detail: "timed out waiting for the model load reservation"}
				answer.give(refusal)
				return
			}
		}
		if opts.fenceLocked != nil {
			l.mu.Lock()
			allowed := opts.fenceLocked()
			l.mu.Unlock()
			if !allowed {
				refusal := crashRestartFencedRefusal
				answer.give(&refusal)
				return
			}
		}
		parentCtx := l.ctx
		if opts.attemptCtx != nil {
			parentCtx = opts.attemptCtx
		}
		// Centralize unified-memory admission inside the load worker so the
		// reservation stays task-bound until terminal publication or rollback,
		// independent of caller context cancellation.
		admitCtx, admitCancel := context.WithTimeout(parentCtx, l.actionTimeout)
		arbGrant, arbRefusal, _ := l.admitModelLoadForAction(admitCtx, modelID, opts.jitReplacement)
		admitCancel()
		if arbRefusal != nil {
			if opts.usePresetGen {
				nextGen, ok := l.invalidatePresetGenerationIfWithNext(modelID, opts.presetGen)
				if opts.reloadCapture != nil {
					opts.reloadCapture.recordInvalidation(nextGen, !ok)
				}
			}
			answer.give(arbRefusal)
			return
		}
		defer func() {
			if arbGrant != nil {
				arbGrant.Release()
			}
		}()
		if len(opts.jitReplacement) > 0 {
			if err := l.unloadJITReplacementModels(parentCtx, opts.jitReplacement); err != nil {
				answer.give(&wire.LocalModelActionRefusal{Code: CodeToolFailed, Detail: clip(redact.Text(err.Error()), 500)})
				return
			}
		}
		if opts.fenceLocked != nil {
			l.mu.Lock()
			allowed := opts.fenceLocked()
			l.mu.Unlock()
			if !allowed {
				refusal := crashRestartFencedRefusal
				answer.give(&refusal)
				return
			}
		}
		presetGen := opts.presetGen
		if !opts.usePresetGen {
			presetGen = l.BeginPresetReload(modelID)
		}
		runCtx, cancel := context.WithTimeout(parentCtx, l.actionTimeout)
		var (
			appliedPreset       *ModelPreset
			fencedOMLX          *OMLXBackend
			fencedExpectedEpoch uint64
			fencedLoadCtx       context.Context
			loadConfirmed       bool
			err                 error
		)
		if opts.usePresetGen && (runCtx.Err() != nil || !l.isPresetGenerationCurrent(modelID, presetGen)) {
			err = context.Canceled
		} else {
			if opts.useExplicitPreset {
				var (
					omlxBackend *OMLXBackend
					omlxRes     OMLXTuningApplyResult
				)
				appliedPreset, omlxBackend, omlxRes, err = l.applyExplicitPresetBeforeBackendLoad(runCtx, modelID, backend, opts.explicitPreset, !opts.autoRestart, opts.preAppliedOMLX, opts.preAppliedOMLXEpoch)
				if opts.reloadCapture != nil && omlxBackend != nil {
					opts.reloadCapture.recordOMLX(omlxBackend, omlxRes)
				}
				if err == nil && omlxBackend != nil && omlxRes.Applied {
					fencedOMLX = omlxBackend
					fencedExpectedEpoch = omlxRes.Epoch
					fencedLoadCtx = withExpectedOMLXTuningEpoch(runCtx, omlxBackend, omlxRes.Epoch)
				}
			} else {
				appliedPreset, err = l.applyModelPresetBeforeBackendLoad(runCtx, modelID, backend, !opts.autoRestart)
			}
			if err != nil {
				slog.Warn("local_models.preset_pre_load_apply_failed", "model", modelID, "engine", engine, "error", redact.Text(err.Error()))
			} else if opts.usePresetGen && (runCtx.Err() != nil || !l.isPresetGenerationCurrent(modelID, presetGen)) {
				err = context.Canceled
			} else {
				loadCtx := runCtx
				if fencedLoadCtx != nil {
					loadCtx = fencedLoadCtx
				}
				err = backend.LoadModel(loadCtx, modelID)
				if err == nil {
					loadConfirmed = true
				}
				if err == nil && fencedOMLX != nil {
					err = fencedOMLX.verifyTuningEpoch(fencedExpectedEpoch)
				}
			}
		}
		cancel()

		// Automatic restarts are fenced through completion: if teardown
		// invalidated this attempt while the backend load ran (or the
		// backend completed its load server-side despite client
		// cancellation), reconcile the stale side effect with a corrective
		// unload before answering, so an acknowledged unload is never
		// undone. Manual loads keep their ordinary survival semantics.
		if opts.fenceLocked != nil {
			l.mu.Lock()
			allowed := opts.fenceLocked()
			l.mu.Unlock()
			if !allowed {
				nextGen, ok := l.invalidatePresetGenerationIfWithNext(modelID, presetGen)
				if opts.reloadCapture != nil {
					opts.reloadCapture.recordInvalidation(nextGen, !ok)
				}
				func() {
					var drainGen uint64
					var drainExited, drainDone chan struct{}
					if opts.bindingSlot != nil {
						drainGen, drainExited, drainDone = opts.bindingSlot.gen, opts.bindingSlot.exited, opts.bindingSlot.done
					}
					l.drainFencedBackendLoad(backend, modelID, opts.workerReservation, drainGen, drainExited, drainDone, loadConfirmed)
				}()
				fenced := crashRestartFencedRefusal
				answer.give(&fenced)
				return
			}
		}

		if err == nil && opts.usePresetGen && (parentCtx.Err() != nil || !l.isPresetGenerationCurrent(modelID, presetGen)) {
			err = context.Canceled
		}
		if err == nil && fencedOMLX != nil {
			err = fencedOMLX.verifyTuningEpoch(fencedExpectedEpoch)
		}

		var refusal *wire.LocalModelActionRefusal
		if err != nil {
			refusalCode := CodeLoadFailed
			if errors.Is(err, errOMLXDeliberateStop) || errors.Is(err, errOMLXGenerationChanged) || errors.Is(err, errOMLXProcessExited) || (opts.usePresetGen && errors.Is(err, context.Canceled)) {
				// Deliberate-stop / generation fencing is cancellation,
				// never a retryable load failure.
				refusalCode = "CANCELLED"
			}
			refusal = &wire.LocalModelActionRefusal{
				Code:   refusalCode,
				Detail: clip(redact.Text(err.Error()), 500),
			}
		}
		slog.Info("local_models.action_finished", "action", ActionLoad, "model", modelID,
			"engine", engine, "refused", refusal != nil)
		if refusal == nil {
			if !l.FreezeLoadedPresetIfGeneration(modelID, presetGen, appliedPreset) {
				if opts.reloadCapture != nil {
					opts.reloadCapture.recordInvalidation(0, true)
				}
				staleRefusal := &wire.LocalModelActionRefusal{
					Code:   "CANCELLED",
					Detail: "model preset reload superseded or rolled back before completion",
				}
				answer.give(staleRefusal)
				return
			}
			l.mu.Lock()
			l.bumpLoadCommitEpochLocked(modelID)
			l.mu.Unlock()
			l.Refresh(parentCtx)
			jitAutoLoadCommitted := false
			l.mu.Lock()
			if row := l.rowByIDLocked(modelID); row != nil && row.State == "loaded" {
				l.setJITModelOriginLocked(modelID, opts.ensureOrigin)
				jitAutoLoadCommitted = opts.ensureOrigin
			}
			l.mu.Unlock()
			if jitAutoLoadCommitted {
				l.ensureIdleSweeperRunning()
			}
			l.syncModelIdleTTLToBackend(parentCtx, modelID)
			// Reset the crash breaker only for an explicit manual load whose
			// settled refresh confirms "loaded"; an ensure-origin success
			// leaves the budget to the verified stability window.
			if !opts.autoRestart && !opts.ensureOrigin {
				l.mu.Lock()
				resetLogs := l.crashAutoRestartOnManualLoadSuccessLocked(modelID)
				l.mu.Unlock()
				emitCrashLogEntries(resetLogs)
			} else if opts.ensureOrigin && !opts.autoRestart {
				l.mu.Lock()
				if row := l.rowByIDLocked(modelID); row != nil && row.State == "loaded" {
					l.crashAutoRestartPromoteLoadedLocked(modelID)
				}
				l.mu.Unlock()
			}
			answer.give(nil)
			l.runtimeChanged()
			return
		}
		nextGen, ok := l.invalidatePresetGenerationIfWithNext(modelID, presetGen)
		if opts.reloadCapture != nil {
			opts.reloadCapture.recordInvalidation(nextGen, !ok)
		}
		answer.give(refusal)
		if answer.missed() && parentCtx.Err() == nil {
			l.Refresh(parentCtx)
		}
	}()
	return answer.await(ctx, deadline)
}

func (l *Library) backendForModelUnload(modelID string) (IdleUnloadableBackend, string) {
	if modelID == "" || len(l.backends) == 0 {
		return nil, ""
	}
	l.mu.Lock()
	targetRow := wire.LocalModel{ID: modelID}
	if l.current != nil {
		if row := l.rowLocked(func(model wire.LocalModel) bool { return model.ID == modelID }); row != nil {
			targetRow = *row
		}
	}
	l.mu.Unlock()
	backend := l.idleUnloadBackendFor(targetRow)
	if backend == nil {
		return l.auxiliaryBackendForModelUnload(modelID)
	}
	engine := normalizeModelTelemetryEngine(targetRow.Engine)
	if engine == "" {
		if named, ok := backend.(LocalModelBackend); ok {
			engine = normalizeModelTelemetryEngine(named.Name())
		}
	}
	return backend, engine
}

func (l *Library) runBackendUnloadAction(
	ctx context.Context,
	action Action,
	backend IdleUnloadableBackend,
	engine string,
	deadline time.Time,
	settleChans []chan struct{},
) (*wire.LocalModelActionRefusal, bool) {
	modelID := action.Model
	if !l.track(1) {
		refusal := closedRefusal
		return &refusal, true
	}
	answer := newPendingAnswer()
	go func() {
		defer l.wg.Done()
		defer func() {
			if r := recover(); r != nil {
				slog.Error("local_models.backend_unload_worker_panic", "model", modelID, "engine", engine, "panic", redact.Text(fmt.Sprint(r)))
				answer.giveNonBlocking(&wire.LocalModelActionRefusal{
					Code:   CodeToolFailed,
					Detail: "backend model unload worker panicked",
				})
			}
		}()
		// Wait (bounded) for the invalidated automatic load worker to fully
		// reconcile (including any async-load drain) before unloading, so
		// the unload is never acknowledged and then undone by a completing
		// backend load. If settlement cannot be established in time, refuse
		// as busy instead of acking: suppression stays in force and the
		// worker's drain still reconciles when the server settles.
		if len(settleChans) > 0 {
			// Bound the wait by the caller's deadline (with margin) so an
			// explicit MODEL_BUSY reaches the caller before its deadline
			// expires instead of expiring unanswered.
			waitBound := crashBackendTeardownTimeout
			if d := time.Until(deadline); d > 0 && d < waitBound {
				waitBound = d - 250*time.Millisecond
			}
			var settled bool
			if waitBound > 0 {
				settled = waitCrashSettleChansTimeout(settleChans, waitBound)
			} else {
				settled = true
				for _, ch := range settleChans {
					if ch == nil {
						continue
					}
					select {
					case <-ch:
					default:
						settled = false
					}
				}
			}
			if !settled {
				answer.give(&wire.LocalModelActionRefusal{
					Code:   CodeModelBusy,
					Detail: "model load is still settling after cancellation",
				})
				return
			}
		}
		l.mu.Lock()
		if l.loadReservationHeldLocked(modelID) {
			l.mu.Unlock()
			answer.give(&wire.LocalModelActionRefusal{
				Code:   CodeModelBusy,
				Detail: "model has a load in progress",
			})
			return
		}
		releaseUnload, reserveErr := l.tryReserveUnloadContextLocked(ctx, []string{modelID}, action.Force || action.ForceTerminate)
		if reserveErr != nil {
			l.mu.Unlock()
			answer.give(&wire.LocalModelActionRefusal{
				Code:   CodeModelBusy,
				Detail: "model has active inference requests or an unload in progress",
			})
			return
		}
		unloadLoadEpoch := l.loadCommitEpoch[modelID]
		delete(l.pendingEngineUpgrades, modelID)
		delete(l.engineUpgradeNotices, modelID)
		invalidated, warmupCancels := l.cancelPrefixWarmupLocked(modelID)
		l.mu.Unlock()
		defer releaseUnload()
		invokeCancelFuncs(warmupCancels)
		l.notifyBeforeModelTeardown()
		l.notifyPrefixWarmupInvalidatedModels(invalidated)
		cancelledProbe := l.cancelProbeOutsideLock(modelID)

		runCtx, cancel := context.WithTimeout(l.ctx, l.actionTimeout)
		err := backend.UnloadModel(runCtx, modelID)
		cancel()

		var refusal *wire.LocalModelActionRefusal
		if err != nil {
			refusal = &wire.LocalModelActionRefusal{
				Code:   CodeToolFailed,
				Detail: clip(redact.Text(err.Error()), 500),
			}
		}
		slog.Info("local_models.action_finished", "action", ActionUnload, "model", modelID,
			"engine", engine, "refused", refusal != nil)
		if refusal == nil {
			l.finalizeUnloadedModelsWithLoadEpoch(map[string]uint64{modelID: unloadLoadEpoch})
			snap := l.Refresh(l.ctx)
			l.persistStandbyResumeIfIdle(snap)
			releaseUnload()
			answer.give(nil)
			l.runtimeChanged()
			return
		}
		releaseUnload()
		answer.give(refusal)
		if answer.missed() || cancelledProbe {
			l.Refresh(l.ctx)
		}
	}()
	return answer.await(ctx, deadline)
}

// documentRefusal reads the one result or error document of a JSON call.
func documentRefusal(stdout []byte, exitCode int, err error) *wire.LocalModelActionRefusal {
	if err != nil {
		return &wire.LocalModelActionRefusal{Code: CodeToolFailed, Detail: "localmodels did not finish"}
	}
	event, ok := parseEvent(bytes.TrimSpace(stdout))
	switch {
	case ok && event.Event == "result" && exitCode == 0:
		return nil
	case ok && event.Event == "error":
		return event.refusal()
	}
	return &wire.LocalModelActionRefusal{Code: CodeToolFailed, Detail: "localmodels exited without a result"}
}

// pendingAnswer carries the tool's one answer to the requester, who waits
// until its deadline. Whether the answer missed it is recorded, so the side
// that produced the answer knows to make the outcome visible another way.
type pendingAnswer struct {
	answer chan *wire.LocalModelActionRefusal
	late   atomic.Bool
}

func newPendingAnswer() *pendingAnswer {
	return &pendingAnswer{answer: make(chan *wire.LocalModelActionRefusal, 1)}
}

func (p *pendingAnswer) give(refusal *wire.LocalModelActionRefusal) { p.answer <- refusal }

// missed reports whether the requester stopped waiting before the answer.
func (p *pendingAnswer) missed() bool { return p.late.Load() }

func (p *pendingAnswer) await(ctx context.Context, deadline time.Time) (*wire.LocalModelActionRefusal, bool) {
	timer := time.NewTimer(time.Until(deadline))
	defer timer.Stop()
	select {
	case refusal := <-p.answer:
		return refusal, true
	case <-timer.C:
	case <-ctx.Done():
	}
	p.late.Store(true)
	// An answer given at the same moment still counts.
	select {
	case refusal := <-p.answer:
		return refusal, true
	default:
		return nil, false
	}
}

// startLoad waits for the installer's local-models lock if still settling,
// refreshes an untrusted pre-lock snapshot (joining an installer load when the
// lock was busy and the load is not forced), resets a stale loaded or
// health-check-failed model to idle if needed, and starts the load job before
// deadline. When skipPreloadRefresh is true, the caller has already settled
// and resolved the model from on-disk state, avoiding a redundant pre-load
// `library status` Python fork.
func (l *Library) startLoad(ctx context.Context, action Action, deadline time.Time, skipPreloadRefresh bool) (*wire.LocalModelActionRefusal, bool) {
	return l.startLoadWithOptions(ctx, action, deadline, startLoadOptions{skipPreloadRefresh: skipPreloadRefresh})
}

func (l *Library) startLoadWithOptions(ctx context.Context, action Action, deadline time.Time, opts startLoadOptions) (*wire.LocalModelActionRefusal, bool) {
	var startLogs []crashLogEntry
	// Manual/ensure admission reserves the model synchronously through
	// settled completion (released by the supervising goroutine once the
	// job settles), so no automatic load can overlap this load even before
	// the tool child prints its first line.
	var reservation *loadReservation
	reservationWait := false
	l.mu.Lock()
	if !opts.autoRestart {
		startLogs = append(startLogs, l.crashAutoRestartOnManualLoadStartLocked(action.Model)...)
		if res, ok := l.tryAcquireLoadReservationForModelLocked(action.Model, "manual"); ok {
			reservation = res
		} else {
			reservationWait = true
		}
	}
	for _, unloadID := range action.UnloadFirst {
		if unloadID != action.Model && (l.loadReservationHeldLocked(unloadID) ||
			l.hasActiveLeasesLocked(unloadID) ||
			l.unloading[unloadID] > 0 ||
			l.jobs[unloadID] != nil ||
			l.hasPendingOrActiveEngineUpgradeLocked(unloadID)) {
			continue
		}
		startLogs = append(startLogs, l.crashAutoRestartDisarmModelLocked(unloadID, "lru_eviction")...)
	}
	l.mu.Unlock()
	emitCrashLogEntries(startLogs)

	launchCtx, gen, refusal := l.enterPreLaunch()
	if refusal != nil {
		l.releaseLoadReservation(reservation)
		return refusal, true
	}
	answer := newPendingAnswer()
	go func() {
		defer l.wg.Done()
		defer func() {
			if r := recover(); r != nil {
				slog.Error("local_models.load_worker_panic", "model", action.Model, "panic", redact.Text(fmt.Sprint(r)))
				answer.giveNonBlocking(&wire.LocalModelActionRefusal{
					Code:   CodeLoadFailed,
					Detail: "model load worker panicked",
				})
			}
		}()
		defer l.leavePreLaunch()
		reservationTransferred := false
		defer func() {
			if !reservationTransferred {
				l.releaseLoadReservation(reservation)
			}
		}()
		if reservationWait {
			if !l.waitForLoadReservationAndUnload(launchCtx, action.Model, "manual", &reservation) {
				if fenced := l.checkLaunchAllowed(gen); fenced != nil {
					answer.give(fenced)
				} else {
					timeoutRefusal := wire.LocalModelActionRefusal{Code: CodeLoadTimeout, Detail: "timed out waiting for the model load reservation"}
					answer.give(&timeoutRefusal)
				}
				return
			}
		}
		checkFenced := func() *wire.LocalModelActionRefusal {
			l.mu.Lock()
			defer l.mu.Unlock()
			if r := l.launchRefusalLocked(gen); r != nil {
				return r
			}
			if opts.fenceLocked != nil && !opts.fenceLocked() {
				r := crashRestartFencedRefusal
				return &r
			}
			return nil
		}
		opCtx := launchCtx
		var stopAttemptBridge func() bool
		if opts.attemptCtx != nil {
			var cancelOp context.CancelFunc
			opCtx, cancelOp = context.WithCancel(launchCtx)
			defer cancelOp()
			stopAttemptBridge = context.AfterFunc(opts.attemptCtx, cancelOp)
			defer stopAttemptBridge()
		}
		settledBefore := l.settled()
		if !settledBefore {
			if err := l.awaitSettled(opCtx); err != nil {
				if fenced := checkFenced(); fenced != nil {
					answer.give(fenced)
				} else {
					refusal := closedRefusal
					answer.give(&refusal)
				}
				return
			}
		}
		if !opts.skipPreloadRefresh {
			l.mu.Lock()
			known := l.current != nil
			settleWaited := l.settleWaited
			snapshotTrusted := !settleWaited || l.postSettleSnapshot
			l.mu.Unlock()
			hadBusySettle := !snapshotTrusted || (!settledBefore && settleWaited)
			tool := l.currentTool()
			if hadBusySettle && !action.Force && len(action.UnloadFirst) == 0 && tool != nil && !tool.ownsLifecycle() {
				if scan, rec, found := findDiskModelByID(tool.StateDirectory, action.Model); found {
					if l.tryDiskLoadedFastPath(launchCtx, scan, rec, diskLoadedFastPathOptions{
						touchActivity:   true,
						scheduleRefresh: true,
					}) {
						if fenced := checkFenced(); fenced != nil {
							answer.give(fenced)
							return
						}
						if arbRefusal, _ := l.checkArbiterExecutionBeforeAction(action.Model); arbRefusal != nil {
							answer.give(arbRefusal)
							return
						}
						answer.give(nil)
						return
					}
				}
			}
			if !known || !snapshotTrusted {
				l.Refresh(launchCtx)
				if fenced := checkFenced(); fenced != nil {
					answer.give(fenced)
					return
				}
			}
			if hadBusySettle && !action.Force && len(action.UnloadFirst) == 0 {
				l.mu.Lock()
				row := l.rowLocked(func(model wire.LocalModel) bool { return model.ID == action.Model })
				unloading := row != nil && l.isUnloadingLocked(row.ID)
				var copied wire.LocalModel
				if row != nil {
					copied = *row
				}
				l.mu.Unlock()
				if row != nil {
					if !unloading && copied.State == "loaded" && l.cachedLoadedHealthy(launchCtx, copied) {
						if arbRefusal, _ := l.checkArbiterExecutionBeforeAction(copied.ID); arbRefusal != nil {
							answer.give(arbRefusal)
							return
						}
						if l.touchActivityIfNotUnloading(copied.ID) {
							if fenced := checkFenced(); fenced != nil {
								answer.give(fenced)
								return
							}
							answer.give(nil)
							return
						}
					}
					if copied.State == "loading" {
						if fenced := checkFenced(); fenced != nil {
							answer.give(fenced)
							return
						}
						answer.give(nil)
						return
					}
				}
			}
		}
		if fenced := checkFenced(); fenced != nil {
			answer.give(fenced)
			return
		}
		validatedPreset, presetErr := l.validateAndResolvePresetForToolLoad(action.Model)
		if presetErr != nil {
			slog.Warn("local_models.preset_pre_load_apply_failed", "model", action.Model, "error", redact.Text(presetErr.Error()))
			answer.give(&wire.LocalModelActionRefusal{
				Code:   CodeLoadFailed,
				Detail: clip(redact.Text(presetErr.Error()), 500),
			})
			return
		}
		// Centralize unified-memory admission before unloading peers, resetting,
		// or starting any child tool process; ownership transfers to
		// superviseJobWithMode until terminal state publication.
		arbGrant, arbRefusal, _ := l.admitModelLoadForAction(opCtx, action.Model, action.UnloadFirst)
		if arbRefusal != nil {
			if fenced := checkFenced(); fenced != nil {
				answer.give(fenced)
				return
			}
			answer.give(arbRefusal)
			return
		}
		arbGrantTransferred := false
		defer func() {
			if !arbGrantTransferred && arbGrant != nil {
				arbGrant.Release()
			}
		}()
		var releaseUnloadFirst func()
		unloadFirstTransferred := false
		defer func() {
			if !unloadFirstTransferred && releaseUnloadFirst != nil {
				releaseUnloadFirst()
			}
		}()
		// Per contracts/runner-gateway/envelope.schema.json, load.force ONLY
		// overrides memory safety limits; it MUST NEVER bypass active
		// inference use leases when unloading UnloadFirst targets or resetting
		// a HEALTH_CHECK_FAILED model before reload.
		const forceBypassLeases = false
		ownedReservationLocked := func() *loadReservation {
			if reservation != nil {
				return reservation
			}
			if opts.autoRestart && (opts.fenceLocked == nil || opts.fenceLocked()) {
				if res := l.loadReservations[action.Model]; res != nil && res.owner == "auto_restart" {
					return res
				}
			}
			return nil
		}
		if len(action.UnloadFirst) > 0 {
			l.mu.Lock()
			peerBusy := false
			for _, rawID := range action.UnloadFirst {
				unloadID := strings.TrimSpace(rawID)
				if unloadID == "" || unloadID == action.Model {
					continue
				}
				if l.loadReservationHeldLocked(unloadID) ||
					l.jobs[unloadID] != nil ||
					l.hasPendingOrActiveEngineUpgradeLocked(unloadID) {
					peerBusy = true
					break
				}
			}
			var (
				release    func()
				reserveErr error
			)
			if peerBusy {
				reserveErr = ErrModelInUse
			} else {
				release, reserveErr = l.tryReserveUnloadWithOwnedReservationLocked(action.UnloadFirst, forceBypassLeases, ownedReservationLocked())
			}
			if reserveErr != nil {
				l.mu.Unlock()
				answer.give(&wire.LocalModelActionRefusal{
					Code:   CodeModelBusy,
					Detail: "model has active inference requests or an unload in progress",
				})
				return
			}
			var invalidated []string
			var warmupCancels []context.CancelFunc
			for _, unloadID := range action.UnloadFirst {
				if probeCancel := l.detachProbeCancelLocked(unloadID); probeCancel != nil {
					warmupCancels = append(warmupCancels, probeCancel)
				}
				inv, cancels := l.cancelPrefixWarmupLocked(unloadID)
				invalidated = append(invalidated, inv...)
				warmupCancels = append(warmupCancels, cancels...)
			}
			l.mu.Unlock()
			releaseUnloadFirst = release
			invokeCancelFuncs(warmupCancels)
			l.notifyBeforeModelTeardown()
			l.notifyPrefixWarmupInvalidatedModels(invalidated)
			for _, unloadID := range action.UnloadFirst {
				l.cancelProbeOutsideLock(unloadID)
			}
		}
		refreshOnRefusal := false
		l.mu.Lock()
		if opts.fenceLocked != nil && !opts.fenceLocked() {
			l.mu.Unlock()
			r := crashRestartFencedRefusal
			answer.give(&r)
			return
		}
		needsReset := !l.currentTool().ownsLifecycle() && l.needsUnloadBeforeLoadLocked(action.Model)
		var releaseReset func()
		var resetInvalidated []string
		var resetCancels []context.CancelFunc
		if needsReset {
			if !slices.Contains(action.UnloadFirst, action.Model) {
				var reserveErr error
				releaseReset, reserveErr = l.tryReserveUnloadWithOwnedReservationLocked([]string{action.Model}, forceBypassLeases, ownedReservationLocked())
				if reserveErr != nil {
					l.mu.Unlock()
					answer.give(&wire.LocalModelActionRefusal{
						Code:   CodeModelBusy,
						Detail: "model has active inference requests or an unload in progress",
					})
					return
				}
			}
			if probeCancel := l.detachProbeCancelLocked(action.Model); probeCancel != nil {
				resetCancels = append(resetCancels, probeCancel)
			}
			var warmupCancels []context.CancelFunc
			resetInvalidated, warmupCancels = l.cancelPrefixWarmupLocked(action.Model)
			resetCancels = append(resetCancels, warmupCancels...)
		}
		l.mu.Unlock()
		if needsReset {
			if releaseReset != nil {
				defer releaseReset()
			}
			invokeCancelFuncs(resetCancels)
			l.notifyBeforeModelTeardown()
			l.notifyPrefixWarmupInvalidatedModels(resetInvalidated)
			l.cancelProbeOutsideLock(action.Model)
			unloadCtx, cancel := context.WithTimeout(opCtx, l.actionTimeout)
			stdout, exitCode, err := l.runOnce(unloadCtx, Action{Name: ActionUnload, Model: action.Model})
			cancel()
			if fenced := checkFenced(); fenced != nil {
				answer.give(fenced)
				return
			}
			refusal := documentRefusal(stdout, exitCode, err)
			slog.Info("local_models.action_finished", "action", ActionUnload, "model", action.Model,
				"exit_code", exitCode, "refused", refusal != nil, "reason", "reset_before_load")
			if refusal != nil {
				answer.give(refusal)
				if answer.missed() && launchCtx.Err() == nil {
					l.Refresh(launchCtx)
				}
				return
			}
			if opts.autoRestart {
				l.mu.Lock()
				if l.crashRestart != nil {
					if st := l.crashRestart.models[action.Model]; st != nil && st.pending != nil && (opts.fenceLocked == nil || opts.fenceLocked()) {
						st.resetToIdleByAutoRestart = true
					}
				}
				l.mu.Unlock()
			}
			l.finalizeUnloadedModelsWithDisarm(map[string]struct{}{action.Model: {}}, false)
			if releaseReset != nil {
				releaseReset()
			}
			refreshOnRefusal = true
		}
		if fenced := checkFenced(); fenced != nil {
			answer.give(fenced)
			return
		}
		unloadFirstTransferred = true
		reservationTransferred = l.launchJobWithOptions(launchCtx, action, answer, gen, jobLaunchOptions{
			refreshOnRefusal:   refreshOnRefusal,
			releaseUnloadFirst: releaseUnloadFirst,
			autoRestart:        opts.autoRestart,
			ensureOrigin:       opts.ensureOrigin,
			fenceLocked:        opts.fenceLocked,
			autoHandle:         opts.autoHandle,
			reservation:        reservation,
			arbiterGrant:       arbGrant,
			validatedPreset:    validatedPreset,
			hasValidatedPreset: true,
		})
		arbGrantTransferred = reservationTransferred
	}()
	return answer.await(ctx, deadline)
}

// startJob starts a download or load and answers from its first event.
func (l *Library) startJob(ctx context.Context, action Action, deadline time.Time) (*wire.LocalModelActionRefusal, bool) {
	launchCtx, gen, refusal := l.enterPreLaunch()
	if refusal != nil {
		return refusal, true
	}
	answer := newPendingAnswer()
	go func() {
		defer l.wg.Done()
		defer l.leavePreLaunch()
		l.launchJobWithOptions(launchCtx, action, answer, gen, jobLaunchOptions{})
	}()
	return answer.await(ctx, deadline)
}

type jobLaunchOptions struct {
	refreshOnRefusal   bool
	releaseUnloadFirst func()
	autoRestart        bool
	ensureOrigin       bool
	fenceLocked        func() bool
	autoHandle         *crashAutoRestartJobHandle
	reservation        *loadReservation
	arbiterGrant       MemoryAdmissionGrant
	validatedPreset    *ModelPreset
	hasValidatedPreset bool
}

// startLibraryStreamWithFence reserves the reader and publisher together
// before a mutation can be accepted. Neither belongs to the UI request's
// lifetime.
func (l *Library) startLibraryStreamWithFence(
	ctx context.Context,
	action Action,
	gen uint64,
	fenceLocked func() bool,
	autoHandle *crashAutoRestartJobHandle,
) (func(func([]byte) bool) jobTailResult, *wire.LocalModelActionRefusal) {
	l.mu.Lock()
	var reserveRefusal *wire.LocalModelActionRefusal
	if r := l.launchRefusalLocked(gen); r != nil {
		reserveRefusal = r
	} else if fenceLocked != nil && !fenceLocked() {
		r := crashRestartFencedRefusal
		reserveRefusal = &r
	} else {
		l.wg.Add(2)
	}
	l.mu.Unlock()
	if reserveRefusal != nil {
		return nil, reserveRefusal
	}
	ok := false
	defer func() {
		if !ok {
			l.wg.Add(-2)
		}
	}()
	tool, version := l.toolHandle.Snapshot()
	if tool == nil || !tool.installed() {
		return nil, &wire.LocalModelActionRefusal{Code: CodeToolNotInstalled}
	}
	var stageBaseDir string
	var pinnedWeightsRoot string
	var pinnedDestDir string
	stagedAction := action
	if action.Name == ActionDownload && len(action.SelectedFiles) > 0 {
		if strings.TrimSpace(tool.BaseDirectory) == "" {
			return nil, &wire.LocalModelActionRefusal{Code: CodeToolFailed, Detail: "selective download requires a configured weights base directory"}
		}
		if err := os.MkdirAll(tool.BaseDirectory, 0o700); err != nil {
			return nil, &wire.LocalModelActionRefusal{Code: CodeToolFailed, Detail: "could not prepare weights base directory"}
		}
		view := l.currentEligibilityView()
		modelsDir := l.modelsDirForSnapshot(view.snap)
		if modelsDir == "" {
			return nil, &wire.LocalModelActionRefusal{Code: CodeToolFailed, Detail: "selective download requires a configured weights directory"}
		}
		matchedRow, errCode, _ := evaluateOMLXCatalogEligibility(view, action.Model)
		if errCode != "" {
			return nil, &wire.LocalModelActionRefusal{
				Code:   "INVALID_SELECTED_FILES",
				Detail: "selected_files download requires a fresh, uniquely oMLX-owned catalog model",
			}
		}
		resolvedDest, targetErr := ValidateSelectedDownloadTargetsForModelWithSnapshotAndPeers(modelsDir, action.Model, matchedRow, view.snap, view.rawPeerClaims, action.SelectedFiles)
		if targetErr != nil {
			return nil, &wire.LocalModelActionRefusal{
				Code:   "INVALID_SELECTED_FILES",
				Detail: "selected_files resolves outside the owning model weights directory, collides with another model, or traverses a symlink",
			}
		}
		pinnedWeightsRoot = modelsDir
		pinnedDestDir = resolvedDest
		stageDir, mkErr := os.MkdirTemp(tool.BaseDirectory, ".omlx-selective-stage-*")
		if mkErr != nil {
			return nil, &wire.LocalModelActionRefusal{Code: CodeToolFailed, Detail: "could not create selective download staging directory"}
		}
		stageBaseDir = stageDir
		stagedAction.StagingDir = stageDir
	}
	defer func() {
		if !ok && stageBaseDir != "" {
			_ = os.RemoveAll(stageBaseDir)
		}
	}()
	failure := &wire.LocalModelActionRefusal{Code: CodeToolFailed, Detail: "the Computer could not start the model task"}
	if tool.hasManagement() {
		release := l.holdKit()
		defer func() {
			if !ok {
				release()
			}
		}()
		client, err := l.modelClient(ctx, tool, version)
		if err != nil {
			return nil, failure
		}
		job, err := client.startJob(ctx, libraryActions, stagedAction)
		if err != nil {
			return nil, failure
		}
		l.mu.Lock()
		fenced := l.launchRefusalLocked(gen)
		if fenced == nil && fenceLocked != nil && !fenceLocked() {
			r := crashRestartFencedRefusal
			fenced = &r
		}
		if fenced == nil && autoHandle != nil {
			autoHandle.setKillChild(func() { job.cancel(context.Background()) })
		}
		l.mu.Unlock()
		if fenced != nil {
			job.cancel(context.Background())
			return nil, fenced
		}
		ok = true
		return func(consume func([]byte) bool) jobTailResult {
			defer release()
			code, err := job.follow(l.ctx, func(raw []byte) { consume(raw) })
			if err != nil && l.ctx.Err() == nil {
				l.scheduleBackgroundRefresh()
			}
			return jobTailResult{
				exitCode:                  code,
				selectiveStageDir:         stageBaseDir,
				selectivePinnedWeightsDir: pinnedWeightsRoot,
				selectivePinnedDestDir:    pinnedDestDir,
			}
		}, nil
	}
	output, err := legacyOutput(l.jobDirectory)
	if err != nil {
		return nil, failure
	}
	runTool := *tool
	if stageBaseDir != "" {
		runTool.BaseDirectory = stageBaseDir
	}
	cmd := runTool.command(l.environment, stagedAction)
	cmd.Stdout, cmd.Stderr = output, output
	process.Prepare(cmd)
	err = cmd.Start()
	_ = output.Close()
	if err != nil {
		_ = os.Remove(output.Name())
		slog.Warn("local_models.job_start_failed", "action", action.Name, "error", err)
		return nil, failure
	}
	l.mu.Lock()
	fencedByStop := l.stoppingCount > 0 || l.stopGen != gen
	fencedByEpoch := !fencedByStop && fenceLocked != nil && !fenceLocked()
	if !fencedByStop && !fencedByEpoch && autoHandle != nil {
		jobCmd := cmd
		autoHandle.setKillChild(func() { _ = jobCmd.Process.Kill() })
	}
	l.mu.Unlock()
	if fencedByStop || fencedByEpoch {
		_ = cmd.Process.Kill()
		_ = cmd.Wait()
		_ = os.Remove(output.Name())
		refusal := stoppingRefusal
		if fencedByEpoch {
			refusal = crashRestartFencedRefusal
		}
		return nil, &refusal
	}
	exited, done := legacyExitWithDone(cmd)
	ok = true
	return func(consume func([]byte) bool) jobTailResult {
		res := l.tailLegacyWithDone(action, output.Name(), exited, done, consume)
		res.selectiveStageDir = stageBaseDir
		res.selectivePinnedWeightsDir = pinnedWeightsRoot
		res.selectivePinnedDestDir = pinnedDestDir
		return res
	}, nil
}

func readKitEvents[T any](l *Library, follow func(func([]byte) bool) jobTailResult, parse func([]byte) (T, bool), supervise func(<-chan T, <-chan jobTailResult)) {
	events := make(chan T, 64)
	ended := make(chan jobTailResult, 1)
	go func() {
		defer l.wg.Done()
		defer close(events)
		ended <- follow(func(raw []byte) bool {
			event, ok := parse(raw)
			if ok {
				select {
				case events <- event:
				case <-l.ctx.Done():
				}
			}
			return ok
		})
	}()
	go func() { defer l.wg.Done(); supervise(events, ended) }()
}

// launchJobWithOptions spawns a download or load job and supervises it,
// giving the first refusal or acceptance to answer. When refreshOnRefusal is
// true (a reset-unload already changed state on disk), any refusal refreshes
// the snapshot and signals runtimeChanged so the idle state is published. It
// reports whether supervision was spawned (reservation ownership transferred
// to the supervising goroutine).
func (l *Library) launchJobWithOptions(
	launchCtx context.Context,
	action Action,
	answer *pendingAnswer,
	gen uint64,
	opts jobLaunchOptions,
) bool {
	refreshOnRefusal := opts.refreshOnRefusal
	releaseUnloadFirst := opts.releaseUnloadFirst
	unloadFirstTransferred := false
	superviseSpawned := false
	defer func() {
		if !unloadFirstTransferred && releaseUnloadFirst != nil {
			releaseUnloadFirst()
		}
		if !superviseSpawned && opts.arbiterGrant != nil {
			opts.arbiterGrant.Release()
		}
		if !superviseSpawned && opts.autoHandle != nil {
			opts.autoHandle.closeDone()
		}
	}()
	validatedPreset := opts.validatedPreset
	hasValidatedPreset := opts.hasValidatedPreset
	if action.Name == ActionLoad && !hasValidatedPreset {
		resolved, presetErr := l.validateAndResolvePresetForToolLoad(action.Model)
		if presetErr != nil {
			slog.Warn("local_models.preset_pre_load_apply_failed", "model", action.Model, "error", redact.Text(presetErr.Error()))
			answer.give(&wire.LocalModelActionRefusal{
				Code:   CodeLoadFailed,
				Detail: clip(redact.Text(presetErr.Error()), 500),
			})
			return false
		}
		validatedPreset = resolved
		hasValidatedPreset = true
	}
	follow, refusal := l.startLibraryStreamWithFence(launchCtx, action, gen, opts.fenceLocked, opts.autoHandle)
	if refusal != nil {
		answer.give(refusal)
		if (refreshOnRefusal || answer.missed()) && launchCtx.Err() == nil {
			l.Refresh(launchCtx)
			if refreshOnRefusal {
				l.runtimeChanged()
			}
		}
		return false
	}
	unloadFirstTransferred = true
	superviseSpawned = true
	readKitEvents(l, follow, parseEvent, func(events <-chan libraryEvent, ended <-chan jobTailResult) {
		defer func() {
			if r := recover(); r != nil {
				slog.Error("local_models.supervise_job_panic", "action", action.Name, "model", action.Model, "panic", redact.Text(fmt.Sprint(r)))
				answer.giveNonBlocking(&wire.LocalModelActionRefusal{
					Code:   CodeToolFailed,
					Detail: "model job supervisor panicked",
				})
			}
		}()
		if releaseUnloadFirst != nil {
			defer releaseUnloadFirst()
		}
		l.superviseJobWithMode(action, events, ended, answer, refreshOnRefusal, jobSuperviseOptions{
			autoRestart:        opts.autoRestart,
			ensureOrigin:       opts.ensureOrigin,
			handle:             opts.autoHandle,
			reservation:        opts.reservation,
			arbiterGrant:       opts.arbiterGrant,
			validatedPreset:    validatedPreset,
			hasValidatedPreset: hasValidatedPreset,
		})
	})
	return true
}

type jobTailResult struct {
	exitCode                  int
	stderrTail                []string
	suppressed                int
	selectiveStageDir         string
	selectivePinnedWeightsDir string
	selectivePinnedDestDir    string
}

// Older installed Kits publish both upgrades and model actions to JSONL.
func (l *Library) tailLegacy(action Action, path string, exited <-chan int, consume func([]byte) bool) jobTailResult {
	return l.tailLegacyWithDone(action, path, exited, nil, consume)
}

func (l *Library) tailLegacyWithDone(action Action, path string, exited <-chan int, done <-chan struct{}, consume func([]byte) bool) jobTailResult {
	defer removeLegacyFiles(done, path)
	var (
		stderrRing []string
		logged     int
		suppressed int
		lastLogAt  time.Time
	)
	recordNonEvent := func(trimmed []byte) {
		if len(trimmed) == 0 {
			return
		}
		line := clip(redact.Text(string(trimmed)), maxJobStderrLineLen)
		if len(stderrRing) >= maxJobStderrRingLines {
			copy(stderrRing, stderrRing[1:])
			stderrRing[len(stderrRing)-1] = line
		} else {
			stderrRing = append(stderrRing, line)
		}
		now := l.now()
		if logged < maxJobStderrLogLines && (logged < jobStderrBurstLines || now.Sub(lastLogAt) >= jobStderrLogInterval) {
			attrs := []any{"action", action.Name, "model", action.Model, "line", line}
			if suppressed > 0 {
				attrs = append(attrs, "suppressed", suppressed)
				suppressed = 0
			}
			slog.Warn("local_models.job_stderr", attrs...)
			logged++
			lastLogAt = now
			return
		}
		suppressed++
	}
	code, _ := followLegacy(l.ctx, path, exited, func(line []byte) {
		if !consume(line) {
			recordNonEvent(line)
		}
	})
	return jobTailResult{exitCode: code, stderrTail: stderrRing, suppressed: suppressed}
}

// superviseJob answers the action from its first event, then follows the
// job to its end.
func (l *Library) superviseJob(action Action, events <-chan libraryEvent, ended <-chan jobTailResult, answer *pendingAnswer, refreshOnRefusal bool) {
	l.superviseJobWithMode(action, events, ended, answer, refreshOnRefusal, jobSuperviseOptions{})
}

type jobSuperviseOptions struct {
	autoRestart        bool
	ensureOrigin       bool
	handle             *crashAutoRestartJobHandle
	reservation        *loadReservation
	arbiterGrant       MemoryAdmissionGrant
	validatedPreset    *ModelPreset
	hasValidatedPreset bool
}

func (l *Library) superviseJobWithMode(action Action, events <-chan libraryEvent, ended <-chan jobTailResult, answer *pendingAnswer, refreshOnRefusal bool, opts jobSuperviseOptions) {
	autoRestart := opts.autoRestart
	var (
		ownedJob     *job
		presetGen    uint64
		reaped       bool
		panicRefusal *wire.LocalModelActionRefusal
	)
	clearOwnedJobLocked := func() {
		if ownedJob == nil {
			return
		}
		if l.jobs[action.Model] == ownedJob {
			delete(l.jobs, action.Model)
			l.jobEnded[action.Model] = l.commits
		}
		ownedJob = nil
	}
	// Defer #1 (runs LAST): clear ONLY the owned job, release the task-bound
	// arbiter reservation and load reservation, and report any recovered panic
	// refusal AFTER child drain, reap, and final Refresh have completed.
	defer func() {
		if ownedJob != nil {
			l.mu.Lock()
			clearOwnedJobLocked()
			l.downloadTracker.clear(action.Model)
			l.mu.Unlock()
		}
		if opts.arbiterGrant != nil {
			opts.arbiterGrant.Release()
		}
		if opts.handle != nil {
			opts.handle.closeDone()
		}
		l.releaseLoadReservation(opts.reservation)
		if panicRefusal != nil {
			answer.giveNonBlocking(panicRefusal)
		}
	}()
	// Defer #2 (runs FIRST on any panic): drain remaining events, reap the
	// spawned child, clear ONLY the owned job, and refresh real tool state
	// BEFORE Defer #1 releases occupancy or signals an error.
	defer func() {
		r := recover()
		if r == nil {
			return
		}
		slog.Error("local_models.supervise_job_panic", "action", action.Name, "model", action.Model, "panic", redact.Text(fmt.Sprint(r)))
		if !reaped {
			for range events {
			}
			<-ended
			reaped = true
		}
		l.mu.Lock()
		clearOwnedJobLocked()
		l.downloadTracker.clear(action.Model)
		l.mu.Unlock()
		if action.Name == ActionLoad && presetGen != 0 {
			l.InvalidatePresetGenerationIf(action.Model, presetGen)
		}
		if l.ctx.Err() == nil {
			invokeHookSafely("local_models.supervise_job_panic_refresh_panic", action.Model, func() {
				l.Refresh(l.ctx)
			})
		}
		panicRefusal = &wire.LocalModelActionRefusal{
			Code:   CodeToolFailed,
			Detail: "model job supervisor panicked",
		}
	}()
	active := &job{
		action:       action,
		autoRestart:  autoRestart,
		ensureOrigin: opts.ensureOrigin,
		autoHandle:   opts.handle,
	}
	answered := false
	accepted := false
	reply := func(refusal *wire.LocalModelActionRefusal) {
		if !answered {
			answered, accepted = true, refusal == nil
			// Registered before the answer: a caller that waits for the
			// accepted job must find it running.
			if accepted {
				var invalidated []string
				var warmupCancels []context.CancelFunc
				l.mu.Lock()
				if action.Name == ActionLoad {
					presetGen = l.nextPresetGenerationLocked(action.Model)
					if probeCancel := l.detachProbeCancelLocked(action.Model); probeCancel != nil {
						warmupCancels = append(warmupCancels, probeCancel)
					}
					inv, cancels := l.cancelPrefixWarmupLocked(action.Model)
					invalidated = append(invalidated, inv...)
					warmupCancels = append(warmupCancels, cancels...)
					for _, unloadModel := range action.UnloadFirst {
						if probeCancel := l.detachProbeCancelLocked(unloadModel); probeCancel != nil {
							warmupCancels = append(warmupCancels, probeCancel)
						}
						inv, cancels := l.cancelPrefixWarmupLocked(unloadModel)
						invalidated = append(invalidated, inv...)
						warmupCancels = append(warmupCancels, cancels...)
					}
				}
				if l.jobs[action.Model] == nil {
					l.jobs[action.Model] = active
					ownedJob = active
				}
				delete(l.causes, action.Model)
				l.mu.Unlock()
				invokeHookSafely("local_models.job_cancel_panic", action.Model, func() {
					invokeCancelFuncs(warmupCancels)
				})
				invokeHookSafely("local_models.job_invalidation_panic", action.Model, func() {
					l.notifyPrefixWarmupInvalidatedModels(invalidated)
				})
			}
			answer.give(refusal)
		}
	}
	var final *libraryEvent
	phaseGroup := ""
	var (
		sawDownloadPhase   bool
		maxDownloadDone    uint64
		maxDownloadTotal   uint64
		downloadSourceHint string
	)
	for event := range events {
		switch event.Event {
		case "progress":
			reply(nil)
			nextGroup := libraryEventPhaseGroup(event)
			if nextGroup == "download" {
				sawDownloadPhase = true
				if !math.IsNaN(event.Done) && !math.IsInf(event.Done, 0) && event.Done > 0 && event.Done < float64(math.MaxInt64) {
					if d := uint64(event.Done); d > maxDownloadDone {
						maxDownloadDone = d
					}
				}
				if !math.IsNaN(event.Total) && !math.IsInf(event.Total, 0) && event.Total > 0 && event.Total < float64(math.MaxInt64) {
					if tot := uint64(event.Total); tot > maxDownloadTotal {
						maxDownloadTotal = tot
					}
				}
				if src := strings.TrimSpace(event.Source); src != "" {
					downloadSourceHint = src
				}
			}
			if nextGroup != phaseGroup {
				phaseGroup = nextGroup
				if nextGroup == "download" {
					// Publish downloading right away so refreshes do not see the
					// stale absent state while library status runs. Loads wait for
					// phaseStarted so pool reservations and unloads appear atomically.
					invokeHookSafely("local_models.job_progress_panic", action.Model, func() {
						l.progress(event)
					})
				}
				invokeHookSafely("local_models.job_phase_panic", action.Model, func() {
					l.phaseStarted(event)
				})
			} else {
				invokeHookSafely("local_models.job_progress_panic", action.Model, func() {
					l.progress(event)
				})
			}
		case "result":
			reply(nil)
			final = &event
		case "error":
			reply(event.refusal())
			final = &event
		}
	}
	tailRes := <-ended
	reaped = true
	if tailRes.selectiveStageDir != "" {
		defer func(dir string) { _ = os.RemoveAll(dir) }(tailRes.selectiveStageDir)
	}
	exitCode := tailRes.exitCode
	if l.ctx.Err() != nil {
		return
	}
	if action.Name == ActionDownload && len(action.SelectedFiles) > 0 && final != nil && final.Event == "result" {
		var commitErr error
		switch {
		case strings.TrimSpace(tailRes.selectivePinnedWeightsDir) == "":
			commitErr = fmt.Errorf("%w: pinned weights directory unavailable for selective download commit", ErrInvalidSelectedDownloadFiles)
		case tailRes.selectiveStageDir == "":
			commitErr = fmt.Errorf("%w: private staging directory missing for selective download commit", ErrInvalidSelectedDownloadFiles)
		case strings.TrimSpace(tailRes.selectivePinnedDestDir) == "":
			commitErr = fmt.Errorf("%w: pinned model destination missing for selective download commit", ErrInvalidSelectedDownloadFiles)
		default:
			commitErr = l.commitSelectiveDownloadFenced(
				filepath.Join(tailRes.selectiveStageDir, "models"),
				action.Model,
				tailRes.selectivePinnedWeightsDir,
				tailRes.selectivePinnedDestDir,
				action.SelectedFiles,
			)
		}
		if commitErr != nil {
			slog.Warn("local_models.selective_download_commit_failed", "model", action.Model, "error", redact.Text(commitErr.Error()))
			final = &libraryEvent{
				Event:  "error",
				Code:   "DOWNLOAD_FAILED",
				Detail: "selective download placement failed manifest or safety verification",
			}
			l.mu.Lock()
			if l.selectiveCommitErrors == nil {
				l.selectiveCommitErrors = make(map[string]*wire.LocalModelError)
			}
			l.selectiveCommitErrors[action.Model] = &wire.LocalModelError{
				Code:   "DOWNLOAD_FAILED",
				Detail: "selective download placement failed manifest or safety verification",
			}
			l.mu.Unlock()
		} else {
			l.mu.Lock()
			delete(l.selectiveCommitErrors, action.Model)
			l.mu.Unlock()
		}
	}
	if !answered {
		noEventAttrs := []any{"action", action.Name, "model", action.Model, "exit_code", exitCode}
		if len(tailRes.stderrTail) > 0 {
			noEventAttrs = append(noEventAttrs, "stderr_tail", clipTail(strings.Join(tailRes.stderrTail, "\n"), 1000))
		}
		if tailRes.suppressed > 0 {
			noEventAttrs = append(noEventAttrs, "stderr_suppressed", tailRes.suppressed)
		}
		slog.Warn("local_models.job_without_events", noEventAttrs...)
		reply(&wire.LocalModelActionRefusal{Code: CodeToolFailed, Detail: "localmodels exited without a result"})
	}
	outcome := "failed"
	if final != nil && final.Event == "result" {
		outcome = "succeeded"
	} else if final != nil {
		outcome = final.Code
	}
	if action.Name == ActionDownload && outcome == "CANCELLED" && exitCode == 130 {
		active.cancelled.Store(true)
	}
	attrs := []any{"action", action.Name, "model", action.Model,
		"exit_code", exitCode, "outcome", outcome, "accepted", accepted}
	if final != nil && final.Event == "error" && strings.TrimSpace(final.Detail) != "" {
		// Local diagnostics only: redacted detail aids debugging gateway registration failures.
		attrs = append(attrs, "detail", redact.Text(clip(strings.TrimSpace(final.Detail), 500)))
	}
	if outcome != "succeeded" && len(tailRes.stderrTail) > 0 {
		attrs = append(attrs, "stderr_tail", clipTail(strings.Join(tailRes.stderrTail, "\n"), 1000))
	}
	if tailRes.suppressed > 0 {
		attrs = append(attrs, "stderr_suppressed", tailRes.suppressed)
	}
	slog.Info("local_models.job_finished", attrs...)
	if !accepted {
		if answer.missed() || refreshOnRefusal {
			// Nobody heard the refusal, or a reset-unload already moved the
			// model to idle; publish a fresh snapshot so state stays current.
			invokeHookSafely("local_models.job_refresh_panic", action.Model, func() {
				l.Refresh(l.ctx)
			})
			if refreshOnRefusal {
				invokeHookSafely("local_models.job_runtime_changed_panic", action.Model, l.runtimeChanged)
			}
		}
		return
	}
	jitAutoLoadCommitted := false
	l.mu.Lock()
	clearOwnedJobLocked()
	wasCancelledDownload := l.cancelledDownloads[action.Model]
	delete(l.cancelledDownloads, action.Model)
	l.downloadTracker.clear(action.Model)
	l.jobEnded[action.Model] = l.commits
	if action.Name == ActionLoad && final != nil && final.Event == "result" {
		if row := l.rowByIDLocked(action.Model); row != nil && row.State == "loaded" {
			l.setJITModelOriginLocked(action.Model, opts.ensureOrigin)
			jitAutoLoadCommitted = opts.ensureOrigin
		}
		delete(l.piInstances, action.Model)
		l.touchActivityLocked(action.Model)
		l.bumpLoadCommitEpochLocked(action.Model)
	}
	if final != nil && final.Event == "error" {
		if cause := final.cause(); cause != nil {
			l.causes[action.Model] = cause
		}
		if opts.handle != nil {
			refusal := final.refusal()
			opts.handle.hasTerminal = true
			opts.handle.terminalCode = refusal.Code
			opts.handle.terminalDet = refusal.Detail
			opts.handle.terminalShort = refusal.ShortfallBytes
			opts.handle.terminalCause = final.Cause
		}
	}
	l.mu.Unlock()
	if jitAutoLoadCommitted {
		l.ensureIdleSweeperRunning()
	}
	if action.Name == ActionDownload || sawDownloadPhase {
		transferState := "failed"
		if final != nil && final.Event == "result" {
			transferState = "complete"
		} else if wasCancelledDownload || (final != nil && final.Event == "error" && strings.EqualFold(strings.TrimSpace(final.Code), "CANCELLED")) {
			transferState = "cancelled"
		}
		receivedBytes := int64(maxDownloadDone)
		estimated := false
		if transferState == "complete" && receivedBytes == 0 && maxDownloadTotal > 0 {
			receivedBytes = int64(maxDownloadTotal)
			estimated = true
		}
		host := l.resolveDownloadTransferHost(action.Model, downloadSourceHint)
		networkactivity.Device.RecordTransfer(
			networkactivity.Scope{},
			networkactivity.SourceModel,
			"download",
			host,
			0,
			receivedBytes,
			estimated,
			transferState,
		)
	}
	if action.Name == ActionLoad && final != nil && final.Event == "result" {
		if opts.hasValidatedPreset {
			l.FreezeLoadedPresetIfGeneration(action.Model, presetGen, opts.validatedPreset)
		} else if clamped, _, presetErr := l.ResolveClampedPresetForModel(action.Model); presetErr == nil {
			l.FreezeLoadedPresetIfGeneration(action.Model, presetGen, clamped)
		} else {
			slog.Warn("local_models.preset_freeze_on_load_failed", "model", action.Model, "error", redact.Text(presetErr.Error()))
		}
		if tool := l.currentTool(); tool != nil && !tool.ownsLifecycle() {
			if models, exists := ReadResumeLocalModels(tool.StateDirectory); exists && len(models) == 0 {
				if err := ClearResumeLocalModels(tool.StateDirectory); err != nil {
					slog.Warn("local_models.standby_resume_clear_failed", "error", err)
				}
			}
		}
	} else if action.Name == ActionLoad && presetGen != 0 {
		l.InvalidatePresetGenerationIf(action.Model, presetGen)
	}
	invokeHookSafely("local_models.job_refresh_panic", action.Model, func() {
		l.Refresh(l.ctx)
	})
	// Reset the crash breaker only now: an explicit manual (never ensure,
	// never automatic) load whose settled refresh confirms "loaded". The
	// reset helper itself re-checks the settled row under mu.
	if action.Name == ActionLoad && final != nil && final.Event == "result" && !autoRestart && !opts.ensureOrigin {
		l.mu.Lock()
		manualResetLogs := l.crashAutoRestartOnManualLoadSuccessLocked(action.Model)
		l.mu.Unlock()
		emitCrashLogEntries(manualResetLogs)
	} else if action.Name == ActionLoad && final != nil && final.Event == "result" && opts.ensureOrigin && !autoRestart {
		l.mu.Lock()
		if row := l.rowByIDLocked(action.Model); row != nil && row.State == "loaded" {
			l.crashAutoRestartPromoteLoadedLocked(action.Model)
		}
		l.mu.Unlock()
	}
	if action.Name == ActionLoad {
		invokeHookSafely("local_models.job_runtime_changed_panic", action.Model, l.runtimeChanged)
	}
}

// commitSelectiveDownloadFenced performs all heavy manifest walk, temp file
// copy, and fsync I/O off-lock, then fences final live weights-root derivation,
// catalog ownership re-verification, destination equality against pinned
// preflight (pinnedWeightsRoot, pinnedDestDir), and fast metadata-only atomic
// os.Rename under l.mu so no concurrent catalog publication or models_dir
// relocation can race between ownership proof and rename.
func (l *Library) commitSelectiveDownloadFenced(
	stageModelsDir string,
	modelID string,
	pinnedWeightsRoot string,
	pinnedDestDir string,
	selected []string,
) error {
	initView := l.currentEligibilityView()
	initRow, initErrCode, initErrMsg := evaluateOMLXCatalogEligibility(initView, modelID)
	if initErrCode != "" {
		return fmt.Errorf("%w: pre-prepare ownership failed: %s (%s)", ErrInvalidSelectedDownloadFiles, initErrCode, initErrMsg)
	}
	initWeightsRoot := l.modelsDirForSnapshot(initView.snap)
	if initWeightsRoot == "" {
		return fmt.Errorf("%w: weights root unavailable before selective download preparation", ErrInvalidSelectedDownloadFiles)
	}
	if !samePhysicalPath(initWeightsRoot, pinnedWeightsRoot, selectiveVolumeCaseInsensitiveFn(initWeightsRoot)) {
		return fmt.Errorf("%w: weights root changed from pinned preflight directory before preparation", ErrInvalidSelectedDownloadFiles)
	}
	batch, err := PrepareStagedSelectedDownloadFilesForModelWithSnapshotAndPeers(
		stageModelsDir,
		initWeightsRoot,
		modelID,
		initRow,
		initView.snap,
		initView.rawPeerClaims,
		pinnedDestDir,
		selected,
	)
	if err != nil {
		return err
	}
	defer batch.Cleanup()

	l.mu.Lock()
	hook := l.testBeforeSelectiveCommitRename
	l.mu.Unlock()
	if hook != nil {
		hook()
	}

	l.mu.Lock()
	defer l.mu.Unlock()
	if l.closed {
		return fmt.Errorf("%w: library closed before selective download rename", ErrInvalidSelectedDownloadFiles)
	}
	liveView := l.eligibilityViewLocked()
	liveRow, liveErrCode, liveErrMsg := evaluateOMLXCatalogEligibility(liveView, modelID)
	if liveErrCode != "" {
		return fmt.Errorf("%w: fenced ownership failed before rename: %s (%s)", ErrInvalidSelectedDownloadFiles, liveErrCode, liveErrMsg)
	}
	liveWeightsRoot := l.modelsDirForSnapshot(liveView.snap)
	if liveWeightsRoot == "" {
		return fmt.Errorf("%w: live weights root unavailable before rename", ErrInvalidSelectedDownloadFiles)
	}
	caseInsensitive := selectiveVolumeCaseInsensitiveFn(liveWeightsRoot)
	if !samePhysicalPath(liveWeightsRoot, pinnedWeightsRoot, caseInsensitive) {
		return fmt.Errorf("%w: weights root changed from pinned directory before rename", ErrInvalidSelectedDownloadFiles)
	}
	liveDestDir, _, destErr := ValidateUniqueModelDestinationInSnapshotWithPeerClaims(liveWeightsRoot, modelID, liveRow, liveView.snap, liveView.rawPeerClaims)
	if destErr != nil {
		return destErr
	}
	if !samePhysicalPath(liveDestDir, pinnedDestDir, caseInsensitive) {
		return fmt.Errorf("%w: owning model destination changed from pinned directory before rename", ErrInvalidSelectedDownloadFiles)
	}
	if err := ValidateSelectedDownloadTargetsInDir(batch.destDir, batch.validSelected); err != nil {
		return err
	}
	for i := range batch.files {
		if err := os.Rename(batch.files[i].tmpPath, batch.files[i].target); err != nil {
			return err
		}
		batch.files[i].renamed = true
	}
	return nil
}

func (l *Library) resolveDownloadTransferHost(modelID, sourceHint string) string {
	trimmedHint := strings.TrimSpace(sourceHint)
	if trimmedHint != "" {
		if strings.EqualFold(trimmedHint, "modelscope") {
			return "modelscope.cn"
		}
		if strings.EqualFold(trimmedHint, "huggingface") {
			return "huggingface.co"
		}
		if parsed, err := url.Parse(trimmedHint); err == nil && parsed.Hostname() != "" {
			return parsed.Hostname()
		}
	}
	snap := l.Snapshot()
	if snap != nil {
		for _, m := range snap.Models {
			if strings.TrimSpace(m.ID) == modelID {
				if parsed, err := url.Parse(strings.TrimSpace(m.SourceURL)); err == nil && parsed.Hostname() != "" {
					return parsed.Hostname()
				}
				if m.Download != nil && strings.EqualFold(strings.TrimSpace(m.Download.Source), "modelscope") {
					return "modelscope.cn"
				}
				break
			}
		}
	}
	return "huggingface.co"
}

// phaseStarted rereads the library when a supervised job enters a phase.
// localmodels records what a phase reserves or frees (pool use and holders,
// the placement, models unloaded first) only in its status, which progress
// lines do not carry; the job's own line is newer than that status, so it is
// applied on top. A failed read keeps the last library with only the line
// applied, and hands the failed observation to reconcile, which rereads
// with backoff until a read succeeds: the job may stay in this phase for
// minutes, so recovery must not wait for its next phase.
func (l *Library) phaseStarted(event libraryEvent) {
	l.refreshMu.Lock()
	readAfterSettle := l.settled()
	l.mu.Lock()
	startedJobs := l.jobsAtReadStartLocked()
	unloadFence := l.unloadFenceAtReadStartLocked()
	l.mu.Unlock()
	tool, gen := l.toolHandle.Snapshot()
	snapshot, parsedSpecs, pendingMeta := l.read(l.ctx, tool, gen)
	if l.ctx.Err() != nil {
		l.refreshMu.Unlock()
		return
	}
	if !snapshot.Available {
		l.refreshMu.Unlock()
		l.applyProgressEvent(event, event.Phase == "load")
		l.reconcile(snapshot)
		return
	}
	if event.Phase == "load" || event.Phase == "warm" {
		applyProgress(&snapshot, event)
	}
	l.reconcileProbes(l.ctx, &snapshot, parsedSpecs)
	if l.ctx.Err() != nil {
		l.refreshMu.Unlock()
		return
	}
	l.publishMu.Lock()
	l.mu.Lock()
	if l.closed {
		l.mu.Unlock()
		l.publishMu.Unlock()
		l.refreshMu.Unlock()
		return
	}
	l.preserveSupervisedDownloadsLocked(&snapshot)
	restoredStaleIDs := l.keepRowsForJobsChangedDuringReadLocked(&snapshot, startedJobs)
	fencedPhase, _ := l.fenceStaleLoadedRowsAfterUnloadLocked(&snapshot, unloadFence)
	if len(fencedPhase) > 0 {
		l.lastRefreshAt = time.Time{}
	}
	if event.Phase != "load" && event.Phase != "warm" {
		applyProgressWithTracker(&snapshot, event, l.downloadTracker, l.now())
	}
	l.applyEngineUpgradeOverlaysLocked(&snapshot)
	key := loadedKey(snapshot)
	changed := l.loaded != nil && *l.loaded != key
	l.loaded = &key
	l.current = &snapshot
	l.applyPendingSnapshotMetaLocked(snapshot, &pendingMeta, restoredStaleIDs)
	if readAfterSettle {
		l.postSettleSnapshot = true
	}
	l.signalLocked()
	retryTargets, retryStopGen, retryWGAdded := l.collectReadyIdlePrefixWarmupRetriesLocked()
	var toPublish *wire.LocalModelsSnapshot
	if event.Phase == "load" {
		published := l.prepareProgressPublishLocked()
		toPublish = &published
	} else {
		toPublish = l.prepareThrottledPublishLocked()
	}
	l.mu.Unlock()
	l.refreshMu.Unlock()
	retryStarted := false
	defer func() {
		if retryWGAdded && !retryStarted {
			l.wg.Done()
		}
	}()
	func() {
		defer l.publishMu.Unlock()
		if toPublish != nil {
			l.publishSafely(*toPublish)
		}
	}()
	if retryWGAdded {
		retryStarted = true
		go func(targets map[string]prefixWarmupFingerprint, stopGen uint64) {
			defer l.wg.Done()
			l.reconcileIdleDeferredPrefixWarmupRetries(targets, stopGen)
		}(retryTargets, retryStopGen)
	}
	// A model unloaded first leaves Pi's catalog.
	if changed {
		l.runtimeChanged()
	}
}

// progress applies a progress line to the current snapshot and publishes
// it, at most once per progress interval; the last line of a burst is
// published when the interval ends.
func (l *Library) progress(event libraryEvent) {
	l.applyProgressEvent(event, false)
}

func (l *Library) applyProgressEvent(event libraryEvent, immediate bool) {
	l.publishMu.Lock()
	defer l.publishMu.Unlock()
	l.mu.Lock()
	if l.closed || l.current == nil || !applyProgressWithTracker(l.current, event, l.downloadTracker, l.now()) {
		l.mu.Unlock()
		return
	}
	l.signalLocked()
	var toPublish *wire.LocalModelsSnapshot
	if immediate {
		published := l.prepareProgressPublishLocked()
		toPublish = &published
	} else {
		toPublish = l.prepareThrottledPublishLocked()
	}
	l.mu.Unlock()
	if toPublish != nil {
		l.publishSafely(*toPublish)
	}
}

// prepareThrottledPublishLocked returns a cloned snapshot to publish now if
// the progress interval since the last publish has elapsed, or schedules a
// flush timer and returns nil. It runs with publishMu and mu held; the caller
// invokes l.publish outside mu.
func (l *Library) prepareThrottledPublishLocked() *wire.LocalModelsSnapshot {
	wait := l.progressInterval - l.now().Sub(l.lastProgress)
	if wait <= 0 {
		snapshot := l.prepareProgressPublishLocked()
		return &snapshot
	}
	if l.progressTimer == nil && !l.closed {
		l.progressTimerID++
		id := l.progressTimerID
		l.progressTimer = time.AfterFunc(wait, func() { l.flushProgress(id) })
	}
	return nil
}

func (l *Library) flushProgress(id uint64) {
	defer func() {
		if r := recover(); r != nil {
			slog.Error("local_models.flush_progress_panic", "panic", redact.Text(fmt.Sprint(r)))
		}
	}()
	l.publishMu.Lock()
	defer l.publishMu.Unlock()
	var (
		published wire.LocalModelsSnapshot
		ok        bool
	)
	func() {
		l.mu.Lock()
		defer l.mu.Unlock()
		if l.closed || l.ctx.Err() != nil || l.current == nil || l.progressTimer == nil || l.progressTimerID != id {
			return
		}
		published = l.prepareProgressPublishLocked()
		ok = true
	}()
	if !ok {
		return
	}
	l.publishSafely(published)
}

// prepareProgressPublishLocked clears the pending progress timer, updates
// lastProgress, and clones current for publication after mu is released.
// It runs with publishMu and mu held.
func (l *Library) prepareProgressPublishLocked() wire.LocalModelsSnapshot {
	if l.progressTimer != nil {
		l.progressTimer.Stop()
		l.progressTimer = nil
	}
	l.lastProgress = l.now()
	return cloneSnapshot(*l.current)
}

// libraryEventPhaseGroup collapses download, verify, and future byte-bearing
// download sub-phases into one reservation phase so multi-file transitions do
// not spawn redundant library status reads.
func libraryEventPhaseGroup(event libraryEvent) string {
	switch event.Phase {
	case "download", "verify":
		return "download"
	case "load", "warm":
		return event.Phase
	default:
		if bytesValue(event.Done) > 0 || bytesValue(event.Total) > 0 || bytesValue(event.BytesPerSecond) > 0 {
			return "download"
		}
		return event.Phase
	}
}

// applyProgress moves the progress line's model into downloading or
// loading. It reports whether the snapshot changed.
func applyProgress(snapshot *wire.LocalModelsSnapshot, event libraryEvent) bool {
	return applyProgressWithTracker(snapshot, event, nil, time.Time{})
}

func applyProgressWithTracker(
	snapshot *wire.LocalModelsSnapshot,
	event libraryEvent,
	tracker *downloadProgressTracker,
	now time.Time,
) bool {
	id := event.modelID()
	for index := range snapshot.Models {
		model := &snapshot.Models[index]
		if model.ID != id {
			continue
		}
		switch event.Phase {
		case "download", "verify":
			return applyModelDownloadProgress(model, event.Phase, event, tracker, now)
		case "load", "warm":
			tracker.clear(id)
			model.State, model.Download, model.Endpoint, model.Error, model.Note = "loading", nil, nil, nil, nil
			return true
		default:
			if bytesValue(event.Done) == 0 && bytesValue(event.Total) == 0 && bytesValue(event.BytesPerSecond) == 0 && model.State != "downloading" {
				return false
			}
			// Future download sub-phases map onto wire step "download" so
			// strict OpenAPI step enums remain valid while preserving bytes.
			return applyModelDownloadProgress(model, "download", event, tracker, now)
		}
	}
	return false
}

func applyModelDownloadProgress(
	model *wire.LocalModel,
	step string,
	event libraryEvent,
	tracker *downloadProgressTracker,
	now time.Time,
) bool {
	var prevDownload *wire.LocalModelDownloadProgress
	if model.State == "downloading" {
		prevDownload = model.Download
	}
	incoming := &wire.LocalModelDownloadProgress{
		Step:       step,
		DoneBytes:  bytesValue(event.Done),
		TotalBytes: bytesValue(event.Total),
		Source:     clip(strings.TrimSpace(event.Source), 200),
	}
	if step == "download" {
		rate := bytesValue(event.BytesPerSecond)
		incoming.BytesPerSecond = &rate
	}
	merged := mergeModelDownloadProgressWithTracker(tracker, model.ID, prevDownload, incoming, now)
	if model.State == "downloading" &&
		modelDownloadProgressEqual(model.Download, merged) &&
		model.Endpoint == nil &&
		model.Error == nil && model.Note == nil {
		return false
	}
	model.State, model.Download, model.Endpoint, model.Error, model.Note = "downloading", merged, nil, nil, nil
	return true
}

func cloneSnapshot(snapshot wire.LocalModelsSnapshot) wire.LocalModelsSnapshot {
	encoded, err := json.Marshal(snapshot)
	if err != nil {
		return snapshot
	}
	var clone wire.LocalModelsSnapshot
	if json.Unmarshal(encoded, &clone) != nil {
		return snapshot
	}
	return clone
}

// reconcile watches adopted downloads/loads from disk job files while their OS
// PIDs are alive (publishing throttled updates with zero Python forks) and runs
// an authoritative Refresh once a job finishes, disappears, exits, or cannot be
// read from disk, or when the last read failed (retrying with backoff).
func (l *Library) reconcile(snapshot wire.LocalModelsSnapshot) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.closed || l.polling || !l.needsRereadLocked(snapshot) {
		return
	}
	l.polling = true
	l.wg.Add(1)
	go l.pollAdopted(!snapshot.Available)
}

func (l *Library) pollAdopted(retryFailedRead bool) {
	defer l.wg.Done()
	delay := l.progressInterval
	timer := time.NewTimer(delay)
	defer timer.Stop()
	for {
		select {
		case <-l.ctx.Done():
			return
		case <-timer.C:
		}
		l.mu.Lock()
		if l.closed {
			l.polling = false
			l.mu.Unlock()
			return
		}
		available := !retryFailedRead && l.current != nil && l.current.Available
		var adoptedIDs []string
		if available {
			adoptedIDs = l.adoptedJobIDsLocked(*l.current)
			if len(adoptedIDs) == 0 {
				l.polling = false
				l.mu.Unlock()
				return
			}
		}
		stateDir := ""
		tool := l.currentTool()
		if tool != nil {
			stateDir = tool.StateDirectory
		}
		l.mu.Unlock()

		if available && !tool.hasManagement() {
			activeJobs := make([]diskLibraryJob, 0, len(adoptedIDs))
			allActive := true
			for _, id := range adoptedIDs {
				job, st := readDiskLibraryJob(stateDir, id)
				if st != diskJobActive {
					allActive = false
					break
				}
				activeJobs = append(activeJobs, job)
			}
			if allActive {
				l.applyDiskAdoptedJobs(activeJobs)
				delay = l.progressInterval
				timer.Reset(delay)
				continue
			}
		}

		next := l.Refresh(l.ctx)
		retryFailedRead = !next.Available
		l.mu.Lock()
		if l.closed || !l.needsRereadLocked(next) {
			l.polling = false
			l.mu.Unlock()
			return
		}
		l.mu.Unlock()
		if next.Available {
			delay = l.progressInterval
		} else {
			delay = min(2*delay, maxRereadInterval)
		}
		timer.Reset(delay)
	}
}

func (l *Library) adoptedJobIDsLocked(snapshot wire.LocalModelsSnapshot) []string {
	var ids []string
	for i := range snapshot.Models {
		model := &snapshot.Models[i]
		if l.isAdoptedJobLocked(model) {
			ids = append(ids, model.ID)
		}
	}
	return ids
}

func (l *Library) applyDiskAdoptedJobs(jobs []diskLibraryJob) {
	if len(jobs) == 0 {
		return
	}
	l.publishMu.Lock()
	defer l.publishMu.Unlock()
	l.mu.Lock()
	if l.closed || l.current == nil || !l.current.Available {
		l.mu.Unlock()
		return
	}
	changed := false
	immediate := false
	for _, job := range jobs {
		if _, supervised := l.jobs[job.Model]; supervised {
			continue
		}
		if _, probing := l.probes[job.Model]; probing {
			continue
		}
		rowChanged, rowImmediate := applyDiskLibraryJobWithTracker(l.current, job, l.downloadTracker, l.now())
		if rowChanged {
			changed = true
		}
		if rowImmediate {
			immediate = true
		}
	}
	if !changed {
		l.mu.Unlock()
		return
	}
	l.current.ObservedAt = l.now().UTC().Format(time.RFC3339Nano)
	l.signalLocked()
	var toPublish *wire.LocalModelsSnapshot
	if immediate {
		published := l.prepareProgressPublishLocked()
		toPublish = &published
	} else {
		toPublish = l.prepareThrottledPublishLocked()
	}
	l.mu.Unlock()
	if toPublish != nil {
		l.publishSafely(*toPublish)
	}
}

func applyDiskLibraryJob(snapshot *wire.LocalModelsSnapshot, job diskLibraryJob) (changed, immediate bool) {
	return applyDiskLibraryJobWithTracker(snapshot, job, nil, time.Time{})
}

func applyDiskLibraryJobWithTracker(
	snapshot *wire.LocalModelsSnapshot,
	job diskLibraryJob,
	tracker *downloadProgressTracker,
	now time.Time,
) (changed, immediate bool) {
	if snapshot == nil || !snapshot.Available {
		return false, false
	}
	for index := range snapshot.Models {
		model := &snapshot.Models[index]
		if model.ID != job.Model {
			continue
		}
		// Never revert a model that already transitioned to a terminal state
		// (idle, loaded, failed, absent) while reading disk job files.
		if model.State != "downloading" && model.State != "loading" {
			return false, false
		}
		switch job.Kind {
		case "download":
			step := "download"
			if job.Phase == "verify" {
				step = "verify"
			}
			var ratePtr *uint64
			if step == "download" {
				rate := job.BytesPerSecond
				ratePtr = &rate
			}
			prevState := model.State
			prevStep := ""
			if model.Download != nil {
				prevStep = model.Download.Step
			}
			merged := mergeModelDownloadProgressWithTracker(tracker, model.ID, model.Download, &wire.LocalModelDownloadProgress{
				Step:           step,
				DoneBytes:      job.Done,
				TotalBytes:     job.Total,
				BytesPerSecond: ratePtr,
				Source:         job.Source,
			}, now)
			if model.State == "downloading" &&
				modelDownloadProgressEqual(model.Download, merged) &&
				model.Endpoint == nil &&
				model.Error == nil && model.Note == nil {
				return false, false
			}
			model.State = "downloading"
			model.Download = merged
			model.Endpoint = nil
			model.Error = nil
			model.Note = nil
			return true, shouldPublishDownloadImmediately(prevState, prevStep, merged.Step, merged.DoneBytes, merged.TotalBytes)
		case "load":
			if model.State == "loading" && model.Download == nil &&
				model.Endpoint == nil &&
				model.Error == nil && model.Note == nil {
				return false, false
			}
			model.State = "loading"
			model.Download = nil
			model.Endpoint = nil
			model.Error = nil
			model.Note = nil
			return true, true
		default:
			return false, false
		}
	}
	return false, false
}

func (l *Library) needsRereadLocked(snapshot wire.LocalModelsSnapshot) bool {
	if !snapshot.Available {
		// A missing tool stays missing until the installer changes the
		// Computer config, which restarts the Daemon.
		return snapshot.Reason != nil && snapshot.Reason.Code == CodeToolFailed
	}
	return l.hasAdoptedJobLocked(snapshot)
}

func (l *Library) hasAdoptedJobLocked(snapshot wire.LocalModelsSnapshot) bool {
	for i := range snapshot.Models {
		if l.isAdoptedJobLocked(&snapshot.Models[i]) {
			return true
		}
	}
	return false
}

func (l *Library) isAdoptedJobLocked(model *wire.LocalModel) bool {
	if model.State != "downloading" && model.State != "loading" {
		return false
	}
	_, probing := l.probes[model.ID]
	_, supervised := l.jobs[model.ID]
	return !probing && !supervised
}

// LocalModelLoadError says why the model a Run names could not be made
// ready. Code carries the decision; the message is for display only.
type LocalModelLoadError struct {
	Code    string
	ModelID string
	// Retryable reports whether the failure is transient (such as unified
	// memory arbitration contention) and safe for callers to retry shortly.
	Retryable bool
	// Cause preserves the underlying error (such as airgap.ErrBlocked) for errors.Is/As.
	Cause error
}

func (e *LocalModelLoadError) Error() string {
	if e.Code == airgap.ErrorCodeCloudModelBlocked {
		return "Air-Gapped Mode is active: remote Kit endpoints are blocked. Switch to a local loopback model to continue."
	}
	if IsMemoryArbiterRefusalCode(e.Code) {
		return MemoryArbiterSafeMessage(e.Code)
	}
	if e.Code == CodeModelNotDownloaded {
		return fmt.Sprintf("local model %s is not downloaded on this Computer", e.ModelID)
	}
	return fmt.Sprintf("local model %s could not be loaded on this Computer (%s)", e.ModelID, e.Code)
}

// Unwrap returns the underlying cause error for errors.Is and errors.As checks.
func (e *LocalModelLoadError) Unwrap() error {
	if e == nil {
		return nil
	}
	return e.Cause
}

// EnsureLoaded codes that are not the tool's own.
const (
	CodeModelNotDownloaded = "MODEL_NOT_DOWNLOADED"
	CodeLoadFailed         = "LOAD_FAILED"
	CodeLoadTimeout        = "LOAD_TIMEOUT"
)

// errLibraryClosed ends an EnsureLoaded that Close interrupted.
var errLibraryClosed = errors.New("local model supervision has stopped")

// ensureLoad serializes EnsureLoaded for one model. turn holds one token
// while a caller works on the model; finishedAt and err, read and written
// only by the token's holder, record how its last load attempt ended.
type ensureLoad struct {
	turn       chan struct{}
	finishedAt time.Time
	err        error
}

// EnsureLoaded loads the library model whose pi_model is piModel when it is
// downloaded but not loaded, and waits until it is loaded. It returns nil
// at once when the last snapshot already shows the model loaded, and nil
// when piModel names no library model or the library cannot be read, so
// the Run proceeds as it would without this check. It never downloads a
// model and never unloads another one to make room: the tool refuses a
// load that does not fit, and that refusal is the error. A caller that
// stops waiting leaves the load running, so the next Run finds the model
// loaded; concurrent callers for one model share one load.
func (l *Library) EnsureLoaded(ctx context.Context, piModel string) error {
	piModel = NormalizeLocalPiModel(piModel)
	if IsRemoteKitModel(piModel) {
		return l.ensureRemoteKit(ctx, piModel)
	}
	if piModel == "" {
		return l.WaitPendingUnloads(ctx)
	}
	if IsByokRuntimeModel(piModel) {
		return nil
	}
	tool := l.currentTool()
	if tool == nil && IsLocalRuntimeModel(piModel) {
		if err := l.toolHandle.activate(ctx, false); err != nil {
			if len(l.backends) == 0 {
				return &LocalModelLoadError{Code: CodeToolFailed, ModelID: piModel}
			}
			slog.Warn("local_models.kit_activate_failed_with_backends", "error", err)
		}
		tool = l.currentTool()
	}
	if !l.hasAnySource() {
		if IsLocalRuntimeModel(piModel) {
			return &LocalModelLoadError{Code: CodeToolNotInstalled, ModelID: piModel}
		}
		return nil
	}
	hasLegacyTool := tool != nil && tool.installed()
	waitedFrom := time.Now()
	// On the path from a person's message to the model's first token: a
	// ready model, or one outside the library, must cost no tool call.
	l.mu.Lock()
	read := l.current != nil
	known := read && l.current.Available
	cached := l.rowLocked(func(model wire.LocalModel) bool { return sameLocalPiModel(model.PiModel, piModel) })
	l.mu.Unlock()
	if known && cached == nil {
		// pi_model is present while the model is on the Computer, and the
		// installer's stop changes nothing on disk.
		return nil
	}
	if !read && !IsLocalRuntimeModel(piModel) {
		// Non-library models (cloud subscriptions, BYOK) are outside the
		// localmodels library and must never wait on the installer lock or a
		// cold Python status read.
		return nil
	}
	if !l.settled() {
		if err := l.awaitSettled(ctx); err != nil {
			// Until the installer's stop has finished, a cached loaded row may be
			// about to be unloaded; wait for the lock before trusting it.
			return err
		}
	}
	verified, err := l.ensureChatBinding(ctx, piModel)
	if err != nil {
		return err
	}
	l.mu.Lock()
	read = l.current != nil
	known = read && l.current.Available
	cached = l.rowLocked(func(model wire.LocalModel) bool { return sameLocalPiModel(model.PiModel, piModel) })
	unloading := cached != nil && (l.isUnloadingLocked(cached.ID) || l.isEngineRestartingLocked(cached.ID))
	snapshotTrusted := !l.settleWaited || l.postSettleSnapshot
	l.mu.Unlock()
	if known && cached == nil {
		return nil
	}
	cachedLoadedUnhealthy := false
	failedCachedHealthURL := ""
	if known && snapshotTrusted && !unloading && cached.State == "loaded" {
		if verified || l.cachedLoadedHealthy(ctx, *cached) {
			if err := l.CheckModelExecutionAllowed(cached.ID); err != nil {
				return err
			}
			if l.touchActivityIfNotUnloading(cached.ID) {
				return nil
			}
			unloading = true
		} else {
			cachedLoadedUnhealthy = true
			failedCachedHealthURL = l.resolvedCachedHealthURL(*cached)
		}
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	if read && !known {
		// The library cannot be read now; reconcile rereads it in the
		// background, and the Run starts as it would without this check.
		return nil
	}
	// Zero-Python disk fast path on cold/untrusted cache, non-loaded cached
	// row, or externally unloaded/restarted cached loaded row: prefer
	// $LOCALMODELS_STATE/runtime-index.json (localmodels.runtime-index/v1)
	// with fallback to $LOCALMODELS_STATE/library/models/*.json + direct
	// loopback /health.
	if !unloading && hasLegacyTool && tool.StateDirectory != "" && !tool.ownsLifecycle() {
		if scan, rec, found := findDiskModelByPiModel(tool.StateDirectory, piModel); found {
			sameDeadURL := cachedLoadedUnhealthy && failedCachedHealthURL != "" && rec.healthURL() == failedCachedHealthURL
			needBgRefresh := !read || !snapshotTrusted || cached == nil || cached.State != "loaded" || cachedLoadedUnhealthy
			if !sameDeadURL && l.tryDiskLoadedFastPath(ctx, scan, rec, diskLoadedFastPathOptions{
				touchActivity:   true,
				scheduleRefresh: needBgRefresh,
			}) {
				if err := l.CheckModelExecutionAllowed(rec.ID); err != nil {
					return err
				}
				return nil
			}
			if state, direct := l.directLoadStateFromDisk(ctx, rec); direct && (!cachedLoadedUnhealthy || state == "idle" || notDownloaded(state)) {
				return l.ensureByIDDirect(ctx, rec.ID, state, waitedFrom)
			}
		}
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	readCtx := ctx
	if !read {
		// The first read of a Library this Run waits for: a tool that hangs
		// must not hold the Run for the whole status timeout.
		var cancel context.CancelFunc
		readCtx, cancel = context.WithTimeout(ctx, firstReadTimeout)
		defer cancel()
	}
	snapshot := l.Refresh(readCtx)
	if err := ctx.Err(); err != nil {
		return err
	}
	if readCtx.Err() != nil {
		// The read ran out of its budget; a read that finished meanwhile
		// still answers.
		latest := l.Snapshot()
		if latest == nil {
			return nil
		}
		snapshot = *latest
	}
	if !snapshot.Available {
		return nil
	}
	index := slices.IndexFunc(snapshot.Models, func(model wire.LocalModel) bool { return sameLocalPiModel(model.PiModel, piModel) })
	if index < 0 {
		return nil
	}
	row := snapshot.Models[index]
	l.mu.Lock()
	unloading = l.isUnloadingLocked(row.ID) || l.isEngineRestartingLocked(row.ID)
	l.mu.Unlock()
	if !unloading && row.State == "loaded" {
		if err := l.CheckModelExecutionAllowed(row.ID); err != nil {
			return err
		}
		if l.touchActivityIfNotUnloading(row.ID) {
			return nil
		}
	}
	if !hasLegacyTool && l.loadBackendFor(row) == nil {
		return nil
	}
	return l.ensureByID(ctx, row.ID, loadState(row), waitedFrom)
}

// ensureByID loads id, last seen in state, unless it is loaded, and waits
// for the outcome. Runs for one model take turns, so they share one load.
// state is loadState of the row; waitedFrom is when the caller started.
func (l *Library) ensureByID(ctx context.Context, id, state string, waitedFrom time.Time) error {
	return l.ensureByIDWithMode(ctx, id, state, waitedFrom, false)
}

func (l *Library) ensureByIDDirect(ctx context.Context, id, state string, waitedFrom time.Time) error {
	return l.ensureByIDWithMode(ctx, id, state, waitedFrom, true)
}

func (l *Library) ensureByIDWithMode(ctx context.Context, id, state string, waitedFrom time.Time, skipPreloadRefresh bool) error {
	const event = "local_models.ensure_load"
	if notDownloaded(state) {
		slog.Warn(event, "phase", "failed", "model", id, "code", CodeModelNotDownloaded, "ms", time.Since(waitedFrom).Milliseconds())
		return &LocalModelLoadError{Code: CodeModelNotDownloaded, ModelID: id}
	}
	if state == stateInvalidState {
		slog.Warn(event, "phase", "failed", "model", id, "code", "INVALID_STATE", "ms", time.Since(waitedFrom).Milliseconds())
		return &LocalModelLoadError{Code: "INVALID_STATE", ModelID: id}
	}
	l.mu.Lock()
	if l.closed {
		l.mu.Unlock()
		return errLibraryClosed
	}
	beforeTurn := l.commits
	ensure := l.ensures[id]
	if ensure == nil {
		ensure = &ensureLoad{turn: make(chan struct{}, 1)}
		l.ensures[id] = ensure
	}
	l.mu.Unlock()
	select {
	case ensure.turn <- struct{}{}:
	case <-ctx.Done():
		return ctx.Err()
	case <-l.ctx.Done():
		return errLibraryClosed
	}
	defer func() { <-ensure.turn }()
	// A load that finished while this caller waited for its turn failed just
	// now; starting another at once would fail the same way.
	if ensure.finishedAt.After(waitedFrom) && ensure.err != nil {
		return ensure.err
	}
	l.mu.Lock()
	snapshotTrusted := !l.settleWaited || l.postSettleSnapshot
	advanced := l.commits > beforeTurn
	var cachedRow *wire.LocalModel
	if row := l.rowLocked(func(model wire.LocalModel) bool { return model.ID == id }); row != nil {
		copied := *row
		cachedRow = &copied
	}
	_, running := l.jobs[id]
	restarting := l.isEngineRestartingLocked(id)
	l.mu.Unlock()
	if cachedRow != nil {
		rowState := loadState(*cachedRow)
		if rowState == "loaded" && !restarting {
			// Only trust a cached loaded row when post-settle state is trusted
			// and either a newer commit arrived while queued or live loopback
			// /health confirms the server is still answering.
			if snapshotTrusted && (advanced || l.cachedLoadedHealthy(ctx, *cachedRow)) {
				state = "loaded"
			}
		} else if advanced || state == "" {
			state = rowState
		}
	}
	if restarting || (running && state != "loaded") {
		// A load or in-place engine swap is active: wait for it, not a second load.
		state = "loading"
	}
	if state == "loaded" {
		if err := l.CheckModelExecutionAllowed(id); err != nil {
			return err
		}
		l.touchActivity(id)
		return nil
	}
	slog.Info(event, "phase", "started", "model", id, "state", state)
	err := l.loadWithMode(ctx, id, state, skipPreloadRefresh)
	if err == nil {
		l.touchActivity(id)
	}
	// Only an outcome of the load itself is shared with queued callers; a
	// caller whose budget ran out left the load running, and transient memory
	// arbiter contention must not poison subsequent callers after lease release.
	if ctx.Err() == nil && loadCodeOf(err) != CodeLoadTimeout && !IsMemoryArbiterRefusalCode(loadCodeOf(err)) {
		ensure.finishedAt, ensure.err = time.Now(), err
	}
	ms := time.Since(waitedFrom).Milliseconds()
	var loadErr *LocalModelLoadError
	switch {
	case err == nil:
		slog.Info(event, "phase", "succeeded", "model", id, "ms", ms)
	case errors.As(err, &loadErr):
		slog.Warn(event, "phase", "failed", "model", id, "code", loadErr.Code, "ms", ms)
	default:
		slog.Info(event, "phase", "failed", "model", id, "ms", ms, "error", err)
	}
	return err
}

// loadWithMode starts a load of id unless one runs, and waits for its outcome.
// The caller holds id's turn.
func (l *Library) loadWithMode(ctx context.Context, id, state string, skipPreloadRefresh bool) error {
	budget, cancel := context.WithTimeout(ctx, l.ensureLoadTimeout)
	defer cancel()
	// Read before the load starts: a job that ends before Act returns is
	// still observed, and jobs and jobEnded keep earlier changes out.
	l.mu.Lock()
	since := l.commits
	l.mu.Unlock()
	startedJob := false
	switch state {
	case "idle", "failed":
		var refusal *wire.LocalModelActionRefusal
		var answered bool
		// Ensure loads are automatic-origin for crash-breaker purposes and
		// use real elapsed deadlines for I/O waits (the injected clock is
		// policy time only and must never feed time.Until).
		if skipPreloadRefresh {
			action, replacement := l.prepareJITLoadAction(Action{Name: ActionLoad, Model: id}, true)
			action.UnloadFirst = replacement
			refusal, answered = l.startLoadWithOptions(budget, action, time.Now().Add(l.actionTimeout), startLoadOptions{skipPreloadRefresh: true, ensureOrigin: true})
		} else {
			refusal, answered = l.actWithOrigin(budget, Action{Name: ActionLoad, Model: id}, time.Now().Add(l.actionTimeout), true)
		}
		if !answered {
			if err := ctx.Err(); err != nil {
				return err
			}
			return &LocalModelLoadError{Code: CodeLoadTimeout, ModelID: id}
		}
		if refusal != nil {
			if l.ctx.Err() != nil {
				return errLibraryClosed
			}
			return &LocalModelLoadError{
				Code:      refusal.Code,
				ModelID:   id,
				Retryable: IsMemoryArbiterRefusalCode(refusal.Code),
			}
		}
		startedJob = true
	case "loading":
		// A load this or a previous Daemon started; the Library follows it.
	case stateInvalidState:
		return &LocalModelLoadError{Code: "INVALID_STATE", ModelID: id}
	default:
		return &LocalModelLoadError{Code: CodeModelNotDownloaded, ModelID: id}
	}
	return l.waitLoaded(ctx, budget, id, since, startedJob)
}

// waitLoaded waits until id is loaded or its load has ended otherwise. A
// row that is not loading counts as the outcome only once no supervised job
// for id runs and the snapshot changed after since and after that job ended:
// until then it may predate the job's first status. When requireSettled is
// true (load started a job), a loaded row also waits for settled so a forced
// reload on a dead gateway cannot accept the stale pre-unload loaded row.
func (l *Library) waitLoaded(ctx, budget context.Context, id string, since uint64, requireSettled bool) error {
	if l.testWaiting != nil {
		l.testWaiting(id)
	}
	for {
		l.mu.Lock()
		changed := l.changed
		available := l.current != nil && l.current.Available
		row := l.rowLocked(func(model wire.LocalModel) bool { return model.ID == id })
		_, running := l.jobs[id]
		restarting := l.isEngineRestartingLocked(id)
		pendingJobRefresh := false
		if ended, ok := l.jobEnded[id]; ok && l.commits <= ended {
			pendingJobRefresh = true
		}
		settled := !running && !restarting && !pendingJobRefresh && l.commits > since
		l.mu.Unlock()
		if available {
			switch {
			case row != nil && row.State == "loaded" && !restarting && !pendingJobRefresh && (!requireSettled || settled):
				return nil
			case restarting || pendingJobRefresh || !settled || (row != nil && row.State == "loading"):
			case row != nil && row.State == "failed" && row.Error != nil && row.Error.Code != "":
				return &LocalModelLoadError{Code: row.Error.Code, ModelID: id}
			default:
				// Unloaded, cancelled, or gone before it was loaded.
				return &LocalModelLoadError{Code: CodeLoadFailed, ModelID: id}
			}
		}
		select {
		case <-changed:
		case <-budget.Done():
			if err := ctx.Err(); err != nil {
				return err
			}
			return &LocalModelLoadError{Code: CodeLoadTimeout, ModelID: id}
		case <-l.ctx.Done():
			return errLibraryClosed
		}
	}
}

// rowLocked returns a copy of the current snapshot's first row that match
// accepts, or nil. It runs with mu held.
func (l *Library) rowLocked(match func(wire.LocalModel) bool) *wire.LocalModel {
	if l.current == nil {
		return nil
	}
	index := slices.IndexFunc(l.current.Models, match)
	if index < 0 {
		return nil
	}
	row := l.current.Models[index]
	return &row
}

// signalLocked wakes every waitLoaded after current changed. It runs with
// mu held.
func (l *Library) signalLocked() {
	l.commits++
	close(l.changed)
	l.changed = make(chan struct{})
}

// stoppedDownloadCodes mark a failed row as a download that stopped, not a
// failed load; the Web client's downloadStopped applies the same rule.
var stoppedDownloadCodes = []string{"DOWNLOAD_FAILED", "NETWORK_UNAVAILABLE", "DISK_INSUFFICIENT"}

const (
	// stateDownloadStopped is loadState's name for a stopped download.
	stateDownloadStopped = "download_stopped"
	// stateInvalidState is loadState's name for a failed row whose structured
	// error is INVALID_STATE (for example a retired model removed from this
	// release), which cannot be loaded or advertised in Pi's catalog.
	stateInvalidState = "invalid_state"
)

// loadState is the row's state for loading purposes: a failed row whose
// download stopped holds no complete model to load, and an INVALID_STATE
// failure marks a model that cannot be loaded in its current state.
func loadState(row wire.LocalModel) string {
	if row.State == "failed" && row.Error != nil {
		if slices.Contains(stoppedDownloadCodes, row.Error.Code) {
			return stateDownloadStopped
		}
		if row.Error.Code == "INVALID_STATE" {
			return stateInvalidState
		}
	}
	return row.State
}

// InPiCatalog reports whether the row is a model on this Computer that a Pi
// Run may name: it has a pi_model and is loaded, loading, or downloaded and
// loadable.
func InPiCatalog(row wire.LocalModel) bool {
	if row.PiModel == "" {
		return false
	}
	switch loadState(row) {
	case "idle", "loading", "loaded", "failed":
		return true
	}
	return false
}

// catalogKey names the pi_models InPiCatalog accepts.
func catalogKey(snapshot wire.LocalModelsSnapshot) string {
	var models []string
	for _, model := range snapshot.Models {
		if InPiCatalog(model) {
			models = append(models, model.PiModel)
		}
	}
	sort.Strings(models)
	return strings.Join(models, "\x01")
}

func hasAnyPiModel(snapshot wire.LocalModelsSnapshot) bool {
	for _, model := range snapshot.Models {
		if model.PiModel != "" {
			return true
		}
	}
	return false
}

// currentSnapshotLocked copies the last published snapshot. The caller holds l.mu.
func (l *Library) currentSnapshotLocked() wire.LocalModelsSnapshot {
	if l.current == nil {
		return unavailable(stoppingRefusal.Code, stoppingRefusal.Detail, l.now())
	}
	return cloneSnapshot(*l.current)
}

// Snapshot returns a copy of the last library snapshot, or nil before the
// first read.
func (l *Library) Snapshot() *wire.LocalModelsSnapshot {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.current == nil {
		return nil
	}
	snapshot := cloneSnapshot(*l.current)
	return &snapshot
}

func notDownloaded(state string) bool {
	return state == "absent" || state == "downloading" || state == stateDownloadStopped
}

func loadCodeOf(err error) string {
	var loadErr *LocalModelLoadError
	if errors.As(err, &loadErr) {
		return loadErr.Code
	}
	return ""
}

func (l *Library) isUnloadingLocked(id string) bool {
	return l.unloading[id] > 0
}

// WillLoad reports whether EnsureLoaded will load or wait on a load for
// piModel before the Runtime can start: true when the last snapshot shows a
// downloaded library model in idle, loading, or failed state, false when it is
// already loaded, not downloaded, or outside the library.
func (l *Library) WillLoad(piModel string) bool {
	if IsRemoteKitModel(piModel) {
		return false
	}
	tool := l.currentTool()
	hasLegacyTool := tool != nil && tool.installed()
	if piModel == "" || (!hasLegacyTool && !l.hasLoadableBackend()) {
		return false
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.current == nil || !l.current.Available {
		return false
	}
	row := l.rowLocked(func(model wire.LocalModel) bool { return sameLocalPiModel(model.PiModel, piModel) })
	if row == nil {
		return false
	}
	if !hasLegacyTool && l.loadBackendFor(*row) == nil {
		return false
	}
	if l.isUnloadingLocked(row.ID) || l.isEngineRestartingLocked(row.ID) {
		return true
	}
	switch loadState(*row) {
	case "idle", "loading", "failed":
		return true
	default:
		return false
	}
}

// IsLoadedHealthy reports whether piModel can answer without loading a standby
// local model: true for models outside the library or when the library cannot
// be read, true when the library model is loaded and healthy, and false when
// the library model is unloaded or unhealthy. Never starts a load.
func (l *Library) IsLoadedHealthy(ctx context.Context, piModel string) bool {
	if piModel == "" {
		return !l.HasPendingUnload()
	}
	if IsRemoteKitModel(piModel) {
		// Remote discovery never starts or loads an engine.
		return l.ensureRemoteKit(ctx, NormalizeLocalPiModel(piModel)) == nil
	}
	verified, err := l.ensureChatBinding(ctx, piModel)
	if err != nil {
		return false
	}
	tool := l.currentTool()
	if (tool == nil || !tool.installed()) && len(l.backends) == 0 {
		return !IsLocalRuntimeModel(piModel)
	}
	l.mu.Lock()
	read := l.current != nil
	if read {
		if !l.current.Available {
			l.mu.Unlock()
			return true
		}
		row := l.rowLocked(func(model wire.LocalModel) bool { return sameLocalPiModel(model.PiModel, piModel) })
		unloading := row != nil && (l.isUnloadingLocked(row.ID) || l.isEngineRestartingLocked(row.ID))
		l.mu.Unlock()
		if row == nil {
			return true
		}
		if unloading || row.State != "loaded" {
			return false
		}
		return verified || l.cachedLoadedHealthy(ctx, *row)
	}
	l.mu.Unlock()

	// Cold cache: inspect runtime-index.json (with fallback to
	// library/models/*.json) + loopback /health directly in Go without spawning
	// a 5s Python status call.
	if tool != nil && tool.StateDirectory != "" && !tool.ownsLifecycle() {
		if scan, rec, found := findDiskModelByPiModel(tool.StateDirectory, piModel); found {
			return l.tryDiskLoadedFastPath(ctx, scan, rec, diskLoadedFastPathOptions{})
		}
		if len(l.backends) == 0 {
			return !IsLocalRuntimeModel(piModel)
		}
	}

	if !IsLocalRuntimeModel(piModel) {
		return true
	}
	readCtx, cancel := context.WithTimeout(ctx, firstReadTimeout)
	l.Refresh(readCtx)
	cancel()
	l.mu.Lock()
	if l.current == nil || !l.current.Available {
		l.mu.Unlock()
		return true
	}
	row := l.rowLocked(func(model wire.LocalModel) bool { return sameLocalPiModel(model.PiModel, piModel) })
	unloading := row != nil && (l.isUnloadingLocked(row.ID) || l.isEngineRestartingLocked(row.ID))
	l.mu.Unlock()
	if row == nil {
		return true
	}
	if unloading || row.State != "loaded" {
		return false
	}
	return l.cachedLoadedHealthy(ctx, *row)
}

// ManagedPiDirFor returns this Library's managed Pi profile directory when
// piModel names a known local library model on this Computer, or "" otherwise.
// Used after EnsureLoaded wakes a standby model so a Pi Run whose admission
// predated the managed profile write still receives PI_CODING_AGENT_DIR.
func (l *Library) ManagedPiDirFor(piModel string) string {
	stateDir := l.effectiveStateDir()
	if piModel == "" || stateDir == "" {
		return ""
	}
	l.mu.Lock()
	if l.current != nil {
		if !l.current.Available {
			l.mu.Unlock()
			return ""
		}
		matched := l.rowLocked(func(model wire.LocalModel) bool { return sameLocalPiModel(model.PiModel, piModel) }) != nil
		l.mu.Unlock()
		if matched {
			return ManagedPiDir(stateDir)
		}
		return ""
	}
	l.mu.Unlock()
	if _, _, found := findDiskModelByPiModel(stateDir, piModel); found {
		return ManagedPiDir(stateDir)
	}
	return ""
}

// EngineSupportsNativeJSONSchema reports whether an inference engine natively
// enforces OpenAI-compatible response_format json_schema output without
// injecting schema text into the user prompt.
func EngineSupportsNativeJSONSchema(engine string) bool {
	switch strings.ToLower(strings.TrimSpace(engine)) {
	case "llama.cpp", EngineOMLX, EngineMLX:
		return true
	default:
		return false
	}
}

func (l *Library) backendHandlesRowLocked(row wire.LocalModel) bool {
	for _, backend := range l.backends {
		if loadable, ok := backend.(LoadableBackend); ok && loadable.HandlesModel(row) {
			return true
		}
		if unloadable, ok := backend.(IdleUnloadableBackend); ok && unloadable.HandlesModel(row) {
			return true
		}
		if backend.SupportsNativeJSONSchema(row) {
			return true
		}
	}
	return false
}

func (l *Library) backendSupportsNativeJSONSchemaLocked(row wire.LocalModel) bool {
	for _, backend := range l.backends {
		if backend.SupportsNativeJSONSchema(row) {
			return true
		}
	}
	return false
}

// SupportsNativeJSONSchema reports whether piModel names a known local library
// model backed by llama.cpp, oMLX, MLX, a registered pluggable backend, or a
// Kit-observed runtime that natively enforces JSON Schema and, when requested,
// streams unbuffered output.
func (l *Library) SupportsNativeJSONSchema(piModel string, streaming bool) bool {
	if l == nil || piModel == "" {
		return false
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.current == nil || !l.current.Available {
		return false
	}
	row := l.rowLocked(func(model wire.LocalModel) bool { return sameLocalPiModel(model.PiModel, piModel) })
	if row == nil {
		return false
	}
	if l.backendSupportsNativeJSONSchemaLocked(*row) || EngineSupportsNativeJSONSchema(row.Engine) {
		return true
	}
	if observed := l.runtimeByModel[row.ID]; observed.matches(*row) {
		return observed.jsonSchema && (!streaming || observed.streamingJSONSchema)
	}
	return false
}

func (l *Library) lookupProbeAuth(model wire.LocalModel, baseURL string) (requestModel, apiKey string, ok bool) {
	reqModel, key, _, found := l.lookupProbeAuthWithBinding(model, baseURL)
	return reqModel, key, found
}

func (l *Library) lookupProbeAuthWithBinding(model wire.LocalModel, baseURL string) (requestModel, apiKey, keyPath string, ok bool) {
	for _, backend := range l.backends {
		if provider, supported := backend.(BackendAuthBindingProvider); supported {
			if reqModel, key, resolvedPath, found := provider.LookupProbeAuthWithBinding(model, baseURL); found {
				return reqModel, key, resolvedPath, true
			}
		} else if provider, supported := backend.(BackendAuthProvider); supported {
			if reqModel, key, found := provider.LookupProbeAuth(model, baseURL); found {
				return reqModel, key, "", true
			}
		}
	}
	normalizedBase := normalizeEndpointURL(baseURL)
	if normalizedBase == "" {
		return "", "", "", false
	}
	l.mu.Lock()
	specs := slices.Clone(l.specs)
	l.mu.Unlock()
	for _, spec := range specs {
		if !sameEndpointRoot(spec.BaseURL, baseURL) {
			continue
		}
		matchesPi := model.PiModel != "" && sameLocalPiModel(spec.PiModel, model.PiModel)
		matchesID := model.ID != "" && (strings.TrimSpace(spec.Model) == strings.TrimSpace(model.ID) || strings.TrimSpace(spec.PiModel) == strings.TrimSpace(model.ID))
		if !matchesPi && !matchesID {
			continue
		}
		reqModel := strings.TrimSpace(spec.Model)
		if reqModel == "" {
			reqModel = model.ID
		}
		key := strings.TrimSpace(spec.APIKey)
		var resolvedPath string
		if trimmedPath := strings.TrimSpace(spec.APIKeyFile); trimmedPath != "" {
			resolvedPath = filepath.Clean(trimmedPath)
			if key == "" {
				if resolved := readLocalAPIKey(resolvedPath); resolved != defaultDirectAPIKey {
					key = resolved
				}
			}
		}
		return reqModel, key, resolvedPath, true
	}
	return "", "", "", false
}

func (l *Library) hasLoadableBackend() bool {
	for _, backend := range l.backends {
		if _, ok := backend.(LoadableBackend); ok {
			return true
		}
	}
	return false
}

func (l *Library) loadBackendFor(row wire.LocalModel) LoadableBackend {
	for _, backend := range l.backends {
		if loadable, ok := backend.(LoadableBackend); ok && loadable.HandlesModel(row) {
			return loadable
		}
	}
	return nil
}

func (l *Library) isModelPinnedByBackend(modelID string) bool {
	for _, backend := range l.backends {
		if pinned, ok := backend.(PinnedModelBackend); ok && pinned.IsModelPinned(modelID) {
			return true
		}
	}
	return false
}

func (l *Library) hasIdleUnloadableBackend() bool {
	for _, backend := range l.backends {
		if _, ok := backend.(IdleUnloadableBackend); ok {
			return true
		}
	}
	return false
}

func (l *Library) idleUnloadBackendFor(row wire.LocalModel) IdleUnloadableBackend {
	for _, backend := range l.backends {
		if unloadable, ok := backend.(IdleUnloadableBackend); ok && unloadable.HandlesModel(row) {
			return unloadable
		}
	}
	return nil
}

func normalizeModelTelemetryEngine(raw string) string {
	if strings.TrimSpace(raw) == "" {
		return ""
	}
	switch normalizeEngineName(raw) {
	case "polystrata", "strata":
		return "polystrata"
	case EngineOMLX:
		return EngineOMLX
	case EngineMLX:
		return EngineMLX
	case "llama.cpp":
		return "llama.cpp"
	default:
		return ""
	}
}

func (l *Library) recordDiskEnginesLocked(records []diskModelRecord) {
	if l.diskEngines == nil {
		l.diskEngines = make(map[string]piServingHints, len(records))
	}
	for _, rec := range records {
		if rec.State != "loaded" {
			continue
		}
		engine := kitFamily(rec.Engine)
		if engine == "" {
			continue
		}
		if norm := NormalizeLocalPiModel(rec.PiModel); norm != "" {
			l.diskEngines[norm] = piServingHints{engine, rec.Progress}
		}
		if spec, ok := rec.toDirectPiSpec(); ok {
			if norm := NormalizeLocalPiModel(spec.PiModel); norm != "" {
				l.diskEngines[norm] = piServingHints{engine, rec.Progress}
			}
		}
	}
}

type piServingHints struct{ family, progress string }

func (l *Library) rowEngineLocked(row wire.LocalModel) string {
	if engine := normalizeModelTelemetryEngine(row.Engine); engine != "" {
		return engine
	}
	for _, backend := range l.backends {
		if unloadable, ok := backend.(IdleUnloadableBackend); ok && unloadable.HandlesModel(row) {
			if engine := normalizeModelTelemetryEngine(backend.Name()); engine != "" {
				return engine
			}
		}
	}
	if row.PiModel != "" {
		for _, spec := range l.specs {
			if sameLocalPiModel(spec.PiModel, row.PiModel) {
				if engine := normalizeModelTelemetryEngine(spec.Engine); engine != "" {
					return engine
				}
			}
		}
	}
	return ""
}

// PiSpecForModel returns the active DirectPiModelSpec matching piModel, if any.
func (l *Library) PiSpecForModel(piModel string) (DirectPiModelSpec, bool) {
	if l == nil || strings.TrimSpace(piModel) == "" {
		return DirectPiModelSpec{}, false
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	for _, spec := range l.specs {
		if sameLocalPiModel(spec.PiModel, piModel) {
			return spec, true
		}
	}
	return DirectPiModelSpec{}, false
}

// EngineForModel returns the normalized serving engine ("polystrata", "omlx",
// "mlx", or "llama.cpp") for a known local library model selector, or "" when
// unknown. Both "polystrata" and CUDA-only "strata" rows normalize to
// "polystrata".
func (l *Library) EngineForModel(piModel string) string {
	if l == nil {
		return ""
	}
	norm := NormalizeLocalPiModel(piModel)
	if norm == "" {
		return ""
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.current != nil && l.current.Available {
		if row := l.rowLocked(func(model wire.LocalModel) bool { return sameLocalPiModel(model.PiModel, norm) }); row != nil {
			if engine := l.rowEngineLocked(*row); engine != "" {
				return engine
			}
		}
	}
	for _, spec := range l.specs {
		if sameLocalPiModel(spec.PiModel, norm) {
			if engine := normalizeModelTelemetryEngine(spec.Engine); engine != "" {
				return engine
			}
		}
	}
	return l.diskEngines[norm].family
}

func (l *Library) touchActivity(id string) {
	l.mu.Lock()
	l.touchActivityLocked(id)
	l.mu.Unlock()
}

func (l *Library) touchActivityIfNotUnloading(id string) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.isUnloadingLocked(id) || l.isEngineRestartingLocked(id) {
		return false
	}
	l.touchActivityLocked(id)
	return true
}

func (l *Library) touchActivityLocked(id string) {
	act := l.activity[id]
	if act == nil {
		act = &modelActivity{}
		l.activity[id] = act
	}
	act.lastUsedAt = l.now()
}

// syncLoadedActivityLocked initializes lastUsedAt for models already loaded on
// startup or loaded externally so reconnects never immediately unload them,
// and drops stale timestamps for models no longer loaded without active leases.
func (l *Library) syncLoadedActivityLocked(snapshot wire.LocalModelsSnapshot) {
	now := l.now()
	loaded := make(map[string]struct{})
	for _, model := range snapshot.Models {
		if model.State != "loaded" {
			continue
		}
		loaded[model.ID] = struct{}{}
		l.noteJITModelOriginLocked(model.ID, false)
		if model.Endpoint != nil {
			l.observePiModelLocked(model.ID, model.PiModel, model.Endpoint.BaseURL)
		} else {
			delete(l.piInstances, model.ID)
		}
		act := l.activity[model.ID]
		if act == nil {
			l.activity[model.ID] = &modelActivity{lastUsedAt: now}
		} else if act.lastUsedAt.IsZero() && act.activeLeases == 0 {
			act.lastUsedAt = now
		}
	}
	for id := range l.piInstances {
		if _, stillLoaded := loaded[id]; !stillLoaded {
			delete(l.piInstances, id)
		}
	}
	l.syncKitProcessLocked()
	for id, act := range l.activity {
		if _, stillLoaded := loaded[id]; !stillLoaded && act.activeLeases == 0 {
			delete(l.activity, id)
		}
	}
	for id := range l.jitOrigins {
		if _, stillLoaded := loaded[id]; !stillLoaded {
			delete(l.jitOrigins, id)
		}
	}
}

func (l *Library) runIdleSweeper() {
	var lastHealthCheck time.Time
	for {
		interval := l.idleSweepTick()
		timer := time.NewTimer(interval)
		select {
		case <-l.ctx.Done():
			timer.Stop()
			return
		case <-timer.C:
			l.sweepIdleModels()
			if due, now := l.idleHealthCheckDue(lastHealthCheck); due {
				lastHealthCheck = now
				l.checkLoadedModelsHealthForAutoRestart()
			}
		}
	}
}

func (l *Library) sweepIdleModels() {
	tool := l.currentTool()
	hasLegacyTool := tool != nil && tool.installed()
	if !hasLegacyTool && !l.hasIdleUnloadableBackend() {
		return
	}
	// Idle reclamation is a bulk suppression entry: fence stale reads
	// unconditionally before candidate selection.
	l.mu.Lock()
	if l.crashRestart != nil {
		l.crashRestart.generation++
	}
	l.mu.Unlock()
	type candidate struct {
		id     string
		ensure *ensureLoad
	}
	l.mu.Lock()
	if l.closed || l.current == nil || !l.current.Available {
		l.mu.Unlock()
		return
	}
	now := l.now()
	var candidates []candidate
	for _, model := range l.current.Models {
		if model.State != "loaded" || l.isModelPinnedByBackend(model.ID) {
			continue
		}
		if _, running := l.jobs[model.ID]; running {
			continue
		}
		if _, probing := l.probes[model.ID]; probing {
			continue
		}
		if _, warming := l.prefixWarmups[model.ID]; warming {
			continue
		}
		if l.hasPendingOrActiveEngineUpgradeLocked(model.ID) {
			continue
		}
		act := l.activity[model.ID]
		if act == nil || act.activeLeases > 0 || act.lastUsedAt.IsZero() || !l.idlePolicyExpiredLocked(model.ID, now) {
			continue
		}
		ensure := l.ensures[model.ID]
		if ensure == nil {
			ensure = &ensureLoad{turn: make(chan struct{}, 1)}
			l.ensures[model.ID] = ensure
		}
		candidates = append(candidates, candidate{id: model.ID, ensure: ensure})
	}
	l.mu.Unlock()

	for _, item := range candidates {
		if l.ctx.Err() != nil {
			return
		}
		// Never block waiting on an incoming JIT EnsureLoaded.
		select {
		case item.ensure.turn <- struct{}{}:
		default:
			continue
		}
		l.idleUnloadOne(item.id, item.ensure)
	}
}

func (l *Library) idleUnloadOne(id string, ensure *ensureLoad) {
	defer func() { <-ensure.turn }()
	l.mu.Lock()
	if l.closed || l.current == nil || !l.current.Available {
		l.mu.Unlock()
		return
	}
	row := l.rowLocked(func(model wire.LocalModel) bool { return model.ID == id })
	_, running := l.jobs[id]
	_, probing := l.probes[id]
	_, warming := l.prefixWarmups[id]
	act := l.activity[id]
	if row == nil || row.State != "loaded" || l.isModelPinnedByBackend(id) || running || probing || warming || l.loadReservationHeldLocked(id) || l.hasPendingOrActiveEngineUpgradeLocked(id) || act == nil || act.activeLeases > 0 || act.lastUsedAt.IsZero() {
		l.mu.Unlock()
		return
	}
	idleFor := l.now().Sub(act.lastUsedAt)
	if !l.idlePolicyExpiredLocked(id, l.now()) {
		l.mu.Unlock()
		return
	}
	targetRow := *row
	releaseUnload, reserveErr := l.tryReserveUnloadLocked([]string{id}, false)
	if reserveErr != nil {
		l.mu.Unlock()
		return
	}
	unloadLoadEpoch := l.loadCommitEpoch[id]
	invalidated, warmupCancels := l.cancelPrefixWarmupLocked(id)
	idleDisarmLogs := l.crashAutoRestartDisarmModelLocked(id, "idle_unload")
	l.mu.Unlock()
	defer releaseUnload()
	invokeCancelFuncs(warmupCancels)
	emitCrashLogEntries(idleDisarmLogs)
	l.notifyBeforeModelTeardown()
	l.notifyPrefixWarmupInvalidatedModels(invalidated)

	unloadCtx, cancel := context.WithTimeout(l.ctx, l.actionTimeout)
	if backend := l.idleUnloadBackendFor(targetRow); backend != nil {
		err := backend.UnloadModel(unloadCtx, id)
		cancel()
		if l.ctx.Err() != nil {
			return
		}
		if err != nil {
			slog.Warn("local_models.idle_unload_failed", "model", id, "engine", targetRow.Engine, "error", err)
			l.Refresh(l.ctx)
			return
		}
		l.finalizeUnloadedModelsWithLoadEpoch(map[string]uint64{id: unloadLoadEpoch})
		snap := l.Refresh(l.ctx)
		l.persistStandbyResumeIfIdle(snap)
		l.runtimeChanged()
		slog.Info("local_models.idle_unloaded", "model", id, "engine", targetRow.Engine, "idle_seconds", int64(idleFor.Seconds()))
		return
	}
	tool, gen := l.toolHandle.Snapshot()
	if tool == nil || !tool.installed() {
		cancel()
		return
	}
	stdout, exitCode, err := l.runOnceWithTool(unloadCtx, tool, gen, Action{Name: ActionUnload, Model: id})
	cancel()
	if l.ctx.Err() != nil {
		return
	}
	refusal := documentRefusal(stdout, exitCode, err)
	if refusal != nil {
		attrs := []any{"model", id, "code", refusal.Code, "exit_code", exitCode}
		if detail := strings.TrimSpace(refusal.Detail); detail != "" {
			// Redact before clipping so credentials straddling the 500-rune boundary are scrubbed.
			attrs = append(attrs, "detail", clip(redact.Text(detail), 500))
		}
		slog.Warn("local_models.idle_unload_failed", attrs...)
		l.Refresh(l.ctx)
		return
	}
	l.finalizeUnloadedModelsWithLoadEpoch(map[string]uint64{id: unloadLoadEpoch})
	snap := l.Refresh(l.ctx)
	l.persistStandbyResumeIfIdle(snap)
	l.runtimeChanged()
	slog.Info("local_models.idle_unloaded", "model", id, "idle_seconds", int64(idleFor.Seconds()))
}

func (l *Library) persistStandbyResumeIfIdle(snapshot wire.LocalModelsSnapshot) {
	tool := l.currentTool()
	if tool == nil || strings.TrimSpace(tool.StateDirectory) == "" || !snapshot.Available {
		return
	}
	for _, row := range snapshot.Models {
		if row.State == "loaded" || row.State == "loading" {
			return
		}
	}
	if err := persistResumeModels(tool.StateDirectory, nil, true); err != nil {
		slog.Warn("local_models.standby_resume_write_failed", "error", err)
	}
}
