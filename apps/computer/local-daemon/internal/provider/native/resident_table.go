package native

import (
	"context"
	"errors"
	"log/slog"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
	localworkspace "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
)

var (
	liveResidentMu      sync.Mutex
	liveResidentEntries = map[*residency]struct{}{}
)

// HasLiveResidentWithLineageOpID reports whether any live (parked or actively
// reused) resident process was launched under or is currently serving opID.
func HasLiveResidentWithLineageOpID(opID string) bool {
	opID = strings.TrimSpace(opID)
	if opID == "" {
		return false
	}
	for _, snap := range LiveResidentSnapshots() {
		if snap.LineageOpID == opID || snap.ConsumerOpID == opID {
			return true
		}
	}
	return false
}

const (
	// Allow for firmware, kernel, and integrated GPU reservations on 48 GiB
	// Linux and Windows hosts while keeping 32 and 36 GiB hosts in the low tier.
	highRAMHostThresholdBytes = uint64(44) << 30
	lowRAMResidentCap         = 8
	highRAMResidentCap        = 24
)

func defaultResidentCapForRAM(totalRAMBytes uint64) int {
	if totalRAMBytes >= highRAMHostThresholdBytes {
		return highRAMResidentCap
	}
	return lowRAMResidentCap
}

// DefaultResidentCap is how many parked processes each provider keeps in
// one Computer process. It scales by reported RAM (8 below 44 GiB, 24 at 44 GiB
// and above). A cap of 0 turns residency off for a provider.
var DefaultResidentCap = defaultResidentCapForRAM(hostTotalMemoryBytes())

// DefaultSharedResidentIdleCap bounds the total number of idle parked resident
// processes retained across all providers in one Daemon process without ever
// limiting active running Operations.
const DefaultSharedResidentIdleCap = 6

// DefaultPrestartIdle is how long a process a prepare parked waits for a Run
// before it is reclaimed.
const DefaultPrestartIdle = 20 * time.Minute

// DefaultResidentIdleTTL is how long a run-parked idle resident process is kept
// warm before being reclaimed to return memory to the host.
const DefaultResidentIdleTTL = 15 * time.Minute

var (
	globalResidentParkSeq atomic.Uint64
	sharedResidentIdleCap atomic.Int64
	sharedResidentIdleTTL atomic.Int64
)

func init() {
	sharedResidentIdleCap.Store(DefaultSharedResidentIdleCap)
	sharedResidentIdleTTL.Store(int64(DefaultResidentIdleTTL))
	process.SetProtectedResidentChecker(isProtectedLiveResidentProcess)
	process.SetLiveResidentPIDsProvider(liveResidentPIDs)
}

func liveResidentPIDs() []int {
	snaps := LiveResidentSnapshots()
	if len(snaps) == 0 {
		return nil
	}
	pids := make([]int, 0, len(snaps))
	for _, snap := range snaps {
		if snap.PID > 1 {
			pids = append(pids, snap.PID)
		}
	}
	return pids
}

func isProtectedLiveResidentProcess(pid int, opID string, ancestorPIDs []int) bool {
	snaps := LiveResidentSnapshots()
	if len(snaps) == 0 {
		return false
	}
	trimmedOp := strings.TrimSpace(opID)
	for _, snap := range snaps {
		if snap.PID > 1 {
			if snap.PID == pid {
				return true
			}
			for _, anc := range ancestorPIDs {
				if anc == snap.PID {
					return true
				}
			}
		}
		if trimmedOp != "" && (snap.LineageOpID == trimmedOp || snap.ConsumerOpID == trimmedOp) {
			return true
		}
	}
	return false
}

// SetSharedResidentIdleCap updates the daemon-wide idle parked resident cap
// across providers, immediately trims any currently parked entries exceeding
// limit, and returns the previous value. A negative value disables the shared
// cap; 0 evicts all parked idle residents and prevents new idle parking.
func SetSharedResidentIdleCap(limit int) int {
	prev := int(sharedResidentIdleCap.Swap(int64(limit)))
	if limit >= 0 {
		enforceSharedResidentIdleCap(nil, "")
	}
	return prev
}

// SharedResidentIdleCap returns the active daemon-wide idle parked resident cap.
func SharedResidentIdleCap() int {
	return int(sharedResidentIdleCap.Load())
}

// errResidentRecycleUnconfirmed is shared by every provider: a parked or
// held process could not be confirmed gone, so its key stays fenced.
var errResidentRecycleUnconfirmed = errors.New("provider resident recycle: process tree exit could not be confirmed")

// residentProcess is a provider process that can park in a residentTable.
// Providers never hold their own process lock while they call the table;
// the table may call alive and residentAttrs under its lock.
type residentProcess interface {
	comparable
	residency() *residency
	// alive is the provider's own liveness test.
	alive() bool
	// stop confirms the process tree is gone. Implementations route it
	// through residency.stop so that stops of one process are serialized.
	stop() bool
	// residentAttrs are the provider fields of resident log events.
	residentAttrs() []any
}

// residency is the table-facing state every provider process carries.
// key, contextKey and agentID are fixed at spawn.
type residency struct {
	credential  string
	key         string
	contextKey  string
	agentID     string
	lineageOpID string
	runtimeHome string
	hasEpoch    bool
	epoch       uint64

	mu sync.Mutex
	// prestart marks a process a provider prepare parked that no Run has
	// taken yet. Only adoption and the idle reclaim treat it differently.
	prestart     bool
	parked       bool
	pid          int
	provider     string
	consumerOpID string
	aliveFn      func() bool
	owner        *slog.Logger
	// parkedOwner is the logger of the Operation that parked this resident.
	// take must not replace it with the incoming Operation's logger: a recycle
	// seals parkedOwner, and sealing the incoming logger drops that Operation.
	parkedOwner       *slog.Logger
	lineageRegistered bool

	homeLeaseMu sync.Mutex
	releaseHome func()

	stopping               atomic.Bool
	urgentUnconfirmed      atomic.Bool
	signaledWhileUnsettled atomic.Bool
	unreapedExit           atomic.Bool
	reapOnce               sync.Once
	stopMu                 sync.Mutex
	confirmed              bool
	confirmedCh            chan struct{}
	inFlight               *residentStopCall
}

type residentStopCall struct {
	done      chan struct{}
	confirmed bool
}

// bindLive atomically records all residency metadata (key, Context/Agent/op
// scope, runtimeHome, OS PID, provider, and liveness probe) under r.mu and
// publishes the entry to liveResidentEntries once, so LiveResidentSnapshots
// never observes an intermediate PID==0 state.
func (r *residency) bindLive(key string, profile Profile, runtimeHome string, pid int, provider string, aliveFn func() bool) {
	opID := lineageOpIDFromEnvMap(profile.Env)
	if opID == "" {
		opID = strings.TrimSpace(profile.TaskID)
	}
	cleanedHome := cleanRuntimeHome(runtimeHome)
	trimmedProvider := strings.TrimSpace(provider)
	if pid <= 1 {
		slog.Error("provider.resident.bind_invalid_pid",
			"provider", trimmedProvider,
			"pid", pid,
			"key", key,
			"lineage_op_id", opID,
		)
	}
	r.mu.Lock()
	r.key = key
	r.contextKey = profile.ContextKey
	r.agentID = profile.AgentID
	r.credential = profile.AntigravityCredential
	r.lineageOpID = opID
	r.consumerOpID = opID
	r.parked = false
	if cleanedHome != "" {
		r.runtimeHome = cleanedHome
	}
	if pid > 1 {
		r.pid = pid
	}
	if trimmedProvider != "" {
		r.provider = trimmedProvider
	}
	if aliveFn != nil {
		r.aliveFn = aliveFn
	}
	r.mu.Unlock()
	if !r.isConfirmedStopped() {
		r.registerLive()
	}
}

// bind fixes the process's key and its Context and Agent scope.
func (r *residency) bind(key string, profile Profile) {
	opID := lineageOpIDFromEnvMap(profile.Env)
	if opID == "" {
		opID = strings.TrimSpace(profile.TaskID)
	}
	r.mu.Lock()
	r.key = key
	r.contextKey = profile.ContextKey
	r.agentID = profile.AgentID
	r.credential = profile.AntigravityCredential
	r.lineageOpID = opID
	r.consumerOpID = opID
	r.parked = false
	r.mu.Unlock()
	r.registerLive()
}

// bindProcess records the OS PID, provider label, and liveness probe for this
// resident so Resource Manager and operation hygiene protect both parked and
// actively reused residents by exact PID and consumer operation.
func (r *residency) bindProcess(pid int, provider string, aliveFn func() bool) {
	trimmedProvider := strings.TrimSpace(provider)
	if pid <= 1 {
		r.mu.Lock()
		key := r.key
		opID := r.lineageOpID
		r.mu.Unlock()
		slog.Error("provider.resident.bind_invalid_pid",
			"provider", trimmedProvider,
			"pid", pid,
			"key", key,
			"lineage_op_id", opID,
		)
	}
	r.mu.Lock()
	if pid > 1 {
		r.pid = pid
	}
	if trimmedProvider != "" {
		r.provider = trimmedProvider
	}
	if aliveFn != nil {
		r.aliveFn = aliveFn
	}
	r.mu.Unlock()
	if !r.isConfirmedStopped() {
		r.registerLive()
	}
}

// bindConsumer updates the active consumer operation ID when an existing
// parked resident is taken and reused by a subsequent Operation.
func (r *residency) bindConsumer(profile Profile) {
	opID := lineageOpIDFromEnvMap(profile.Env)
	if opID == "" {
		opID = strings.TrimSpace(profile.TaskID)
	}
	r.setConsumerOpID(opID)
}

func (r *residency) setConsumerOpID(opID string) {
	r.mu.Lock()
	r.consumerOpID = strings.TrimSpace(opID)
	r.parked = false
	r.mu.Unlock()
	if !r.isConfirmedStopped() {
		r.registerLive()
	}
}

func (r *residency) markParked(provider string, pid int, aliveFn func() bool) {
	r.mu.Lock()
	r.parked = true
	r.consumerOpID = ""
	if r.provider == "" && provider != "" {
		r.provider = provider
	}
	if r.pid <= 1 && pid > 1 {
		r.pid = pid
	}
	if r.aliveFn == nil && aliveFn != nil {
		r.aliveFn = aliveFn
	}
	r.mu.Unlock()
	if !r.isConfirmedStopped() {
		r.registerLive()
	}
}

func (r *residency) markTaken() {
	r.mu.Lock()
	r.parked = false
	r.mu.Unlock()
}

func (r *residency) registerLive() {
	r.mu.Lock()
	if r.lineageRegistered {
		r.mu.Unlock()
		return
	}
	r.lineageRegistered = true
	r.mu.Unlock()

	liveResidentMu.Lock()
	liveResidentEntries[r] = struct{}{}
	liveResidentMu.Unlock()
}

func (r *residency) unregisterLineageOp() {
	r.mu.Lock()
	if !r.lineageRegistered {
		r.mu.Unlock()
		return
	}
	r.lineageRegistered = false
	r.parked = false
	r.consumerOpID = ""
	r.mu.Unlock()

	liveResidentMu.Lock()
	delete(liveResidentEntries, r)
	liveResidentMu.Unlock()
}

// bindRuntimeHome records the isolated Runtime home directory the process uses
// so residency can hold `.resident_lock` while parked and match targeted prune
// stops across every provider.
func (r *residency) bindRuntimeHome(home string) {
	cleaned := cleanRuntimeHome(home)
	r.mu.Lock()
	r.runtimeHome = cleaned
	r.mu.Unlock()
}

func (r *residency) runtimeHomeValue() string {
	r.mu.Lock()
	home := r.runtimeHome
	r.mu.Unlock()
	return home
}

func (r *residency) matchesRuntimeHome(home string) bool {
	r.mu.Lock()
	runtimeHome := r.runtimeHome
	key := r.key
	r.mu.Unlock()
	if sameRuntimeHomePath(runtimeHome, home) {
		return true
	}
	if runtimeHome != "" || key == "" {
		return false
	}
	return sameRuntimeHomePath(key, home) ||
		sameRuntimeHomePath(claudeRuntimeHomePath("", key), home) ||
		sameRuntimeHomePath(piRuntimeHomePath("", key), home)
}

func (r *residency) isConfirmedStopped() bool {
	r.stopMu.Lock()
	confirmed := r.confirmed
	r.stopMu.Unlock()
	return confirmed
}

// retainRuntimeHome ensures this resident holds a reference-counted
// `.resident_lock` on its managed Runtime home so periodic and external CLI
// `runtime-homes prune` runs never delete the directory under a live process.
// It reports true only when this call newly acquired the lease.
func (r *residency) retainRuntimeHome() bool {
	runtimeHome := r.runtimeHomeValue()
	if runtimeHome == "" || r.isConfirmedStopped() {
		return false
	}
	r.homeLeaseMu.Lock()
	if r.releaseHome != nil {
		r.homeLeaseMu.Unlock()
		return false
	}
	release, err := localworkspace.RetainManagedRuntimeHomeResident(runtimeHome)
	if err != nil || release == nil {
		r.homeLeaseMu.Unlock()
		return false
	}
	r.releaseHome = release
	r.homeLeaseMu.Unlock()
	if r.isConfirmedStopped() {
		r.releaseRuntimeHomeLease()
		return false
	}
	return true
}

func (r *residency) releaseRuntimeHomeLease() {
	r.homeLeaseMu.Lock()
	release := r.releaseHome
	r.releaseHome = nil
	r.homeLeaseMu.Unlock()
	if release != nil {
		release()
	}
}

// bindEpoch fixes the table invalidation epoch observed before spawn.
func (r *residency) bindEpoch(epoch uint64) {
	r.hasEpoch = true
	r.epoch = epoch
}

// stop runs tree at most once at a time. A confirmed stop is final; a stop
// that overlaps a running one waits for it and reports its result.
func (r *residency) stop(tree func() bool) bool {
	return r.stopBounded(0, tree)
}

// stopBounded runs tree at most once at a time and caps waiting behind an
// already-in-flight stop to maxWait when maxWait > 0 so urgent abort teardown
// never blocks unboundedly behind a slow graceful stopTree call.
func (r *residency) stopBounded(maxWait time.Duration, tree func() bool) bool {
	r.stopMu.Lock()
	if r.confirmed {
		r.stopMu.Unlock()
		return true
	}
	if call := r.inFlight; call != nil {
		r.stopMu.Unlock()
		if maxWait > 0 {
			select {
			case <-call.done:
				return call.confirmed
			default:
			}
			timer := time.NewTimer(maxWait)
			defer timer.Stop()
			select {
			case <-call.done:
				return call.confirmed
			case <-timer.C:
				return false
			}
		}
		<-call.done
		return call.confirmed
	}
	call := &residentStopCall{done: make(chan struct{})}
	r.inFlight = call
	r.stopping.Store(true)
	r.stopMu.Unlock()

	confirmed := tree()
	r.finishStopCall(call, confirmed)
	return confirmed
}

// finalizeConfirmed waits for any in-flight stop to finish and, whenever an
// overlapping stop returns unconfirmed, retries serialized finalization with
// tree so resource release and exit confirmation finish before returning true.
func (r *residency) finalizeConfirmed(tree func() bool) bool {
	for {
		r.stopMu.Lock()
		if r.confirmed {
			r.stopMu.Unlock()
			return true
		}
		if call := r.inFlight; call != nil {
			r.stopMu.Unlock()
			<-call.done
			if call.confirmed {
				return true
			}
			continue
		}
		call := &residentStopCall{done: make(chan struct{})}
		r.inFlight = call
		r.stopping.Store(true)
		r.stopMu.Unlock()

		confirmed := tree()
		r.finishStopCall(call, confirmed)
		return confirmed
	}
}

func (r *residency) finishStopCall(call *residentStopCall, confirmed bool) {
	r.stopMu.Lock()
	call.confirmed = confirmed
	r.confirmed = r.confirmed || confirmed
	if r.confirmed {
		r.closeConfirmedLocked()
	}
	r.inFlight = nil
	r.stopMu.Unlock()
	if confirmed {
		r.releaseRuntimeHomeLease()
		r.unregisterLineageOp()
	}
	close(call.done)
}

func waitStopCallWithContext(ctx context.Context, call *residentStopCall, maxWaitAfterCancel time.Duration) bool {
	select {
	case <-call.done:
		return call.confirmed
	case <-ctx.Done():
		if maxWaitAfterCancel <= 0 {
			<-call.done
			return call.confirmed
		}
		select {
		case <-call.done:
			return call.confirmed
		default:
		}
		timer := time.NewTimer(maxWaitAfterCancel)
		defer timer.Stop()
		select {
		case <-call.done:
			return call.confirmed
		case <-timer.C:
			return false
		}
	}
}

// stopWithContext runs tree at most once at a time like stop, while watching
// ctx so a cancellation arriving mid-teardown bounds waiting to maxWaitAfterCancel.
func (r *residency) stopWithContext(ctx context.Context, maxWaitAfterCancel time.Duration, tree func() bool) bool {
	if ctx == nil {
		return r.stop(tree)
	}
	r.stopMu.Lock()
	if r.confirmed {
		r.stopMu.Unlock()
		return true
	}
	if call := r.inFlight; call != nil {
		r.stopMu.Unlock()
		return waitStopCallWithContext(ctx, call, maxWaitAfterCancel)
	}
	call := &residentStopCall{done: make(chan struct{})}
	r.inFlight = call
	r.stopping.Store(true)
	r.stopMu.Unlock()

	go func() {
		r.finishStopCall(call, tree())
	}()

	return waitStopCallWithContext(ctx, call, maxWaitAfterCancel)
}

func (r *residency) confirmedChan() <-chan struct{} {
	r.stopMu.Lock()
	defer r.stopMu.Unlock()
	if r.confirmedCh == nil {
		r.confirmedCh = make(chan struct{})
		if r.confirmed {
			close(r.confirmedCh)
		}
	}
	return r.confirmedCh
}

func (r *residency) closeConfirmedLocked() {
	if r.confirmedCh == nil {
		return
	}
	select {
	case <-r.confirmedCh:
	default:
		close(r.confirmedCh)
	}
}

func (r *residency) isStopping() bool { return r.stopping.Load() }

// isPrestart reports a parked provider prepare no Run has taken yet.
func (r *residency) isPrestart() bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.prestart
}

func (r *residency) setOwner(logger *slog.Logger) {
	if logger == nil {
		return
	}
	r.mu.Lock()
	r.owner = logger
	r.mu.Unlock()
}

func (r *residency) setParkedOwner(logger *slog.Logger) {
	r.mu.Lock()
	r.parkedOwner = logger
	r.mu.Unlock()
}

// parkedLogger is the logger of the Operation that parked this resident.
func (r *residency) parkedLogger() *slog.Logger {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.parkedOwner
}

// loggerOr is the owner logger, else fallback (which may be nil).
func (r *residency) loggerOr(fallback *slog.Logger) *slog.Logger {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.owner != nil {
		return r.owner
	}
	return fallback
}

type residentEntry[P residentProcess] struct {
	proc            P
	parkSeq         uint64
	globalParkSeq   uint64
	parkedAt        time.Time
	idleSeq         uint64
	idleTimer       *time.Timer
	parkedIdleSeq   uint64
	parkedIdleTimer *time.Timer
	retiring        bool
}

func (e *residentEntry[P]) stopIdleTimerLocked() {
	if e.idleTimer != nil {
		e.idleTimer.Stop()
		e.idleTimer = nil
	}
	if e.parkedIdleTimer != nil {
		e.parkedIdleTimer.Stop()
		e.parkedIdleTimer = nil
	}
}

// residentTable keeps at most one process per key for one provider: parked
// and reusable, or retiring until its exit is confirmed.
type residentTable[P residentProcess] struct {
	provider string

	mu                sync.Mutex
	limit             int
	idle              time.Duration
	parkedIdle        time.Duration
	seq               uint64
	epoch             uint64
	retiredCredential string
	entries           map[string]*residentEntry[P]
}

func newResidentTable[P residentProcess](provider string) *residentTable[P] {
	idleTTL := time.Duration(sharedResidentIdleTTL.Load())
	if idleTTL <= 0 {
		idleTTL = DefaultResidentIdleTTL
	}
	return &residentTable[P]{
		provider:   provider,
		limit:      DefaultResidentCap,
		idle:       DefaultPrestartIdle,
		parkedIdle: idleTTL,
		entries:    map[string]*residentEntry[P]{},
	}
}

// setIdle replaces the prestart idle reclaim delay and returns the previous one. It is
// the test seam for the idle reclaim.
func (t *residentTable[P]) setIdle(idle time.Duration) time.Duration {
	t.mu.Lock()
	defer t.mu.Unlock()
	previous := t.idle
	t.idle = idle
	return previous
}

// setParkedIdle replaces the run-parked idle TTL, immediately reschedules all
// currently parked non-prestart entries against their original idle start time
// (reclaiming overdue entries immediately), and returns the previous TTL.
func (t *residentTable[P]) setParkedIdle(idle time.Duration) time.Duration {
	now := time.Now()
	var overdue []P

	t.mu.Lock()
	previous := t.parkedIdle
	t.parkedIdle = idle
	for _, entry := range t.entries {
		if entry.retiring || entry.proc.residency().isPrestart() {
			continue
		}
		if entry.parkedIdleTimer != nil {
			entry.parkedIdleTimer.Stop()
			entry.parkedIdleTimer = nil
		}
		entry.parkedIdleSeq++
		if idle <= 0 {
			continue
		}
		parkedAt := entry.parkedAt
		if parkedAt.IsZero() {
			parkedAt = now
			entry.parkedAt = now
		}
		remaining := idle - now.Sub(parkedAt)
		if remaining <= 0 {
			entry.stopIdleTimerLocked()
			entry.retiring = true
			overdue = append(overdue, entry.proc)
			continue
		}
		p, parkSeq, parkedSeq := entry.proc, entry.parkSeq, entry.parkedIdleSeq
		entry.parkedIdleTimer = time.AfterFunc(remaining, func() { t.reclaimParkedIdle(p, parkSeq, parkedSeq) })
	}
	t.mu.Unlock()

	for _, p := range overdue {
		t.noteUnowned(p, "idle")
		go t.retire(p)
	}
	return previous
}

// setCap replaces the cap and returns the previous one. It is the test seam
// for residency; production keeps DefaultResidentCap.
func (t *residentTable[P]) setCap(limit int) int {
	t.mu.Lock()
	defer t.mu.Unlock()
	previous := t.limit
	t.limit = limit
	return previous
}

func (t *residentTable[P]) enabled() bool {
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.limit > 0
}

func (t *residentTable[P]) currentEpoch() uint64 {
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.epoch
}

func (t *residentTable[P]) live(p P) bool {
	return !p.residency().isStopping() && p.alive()
}

// note logs one resident event. withMismatch adds the mismatch attribute,
// which take recycles carry.
func (t *residentTable[P]) note(logger *slog.Logger, p P, event, reason string, mismatch []string, withMismatch bool) {
	if logger == nil {
		return
	}
	attrs := append([]any{"reason", reason}, p.residentAttrs()...)
	if withMismatch {
		attrs = append(attrs, "mismatch", strings.Join(mismatch, ","))
	}
	logger.Info(t.provider+" resident "+event, attrs...)
}

// noteUnowned records a recycle no running Operation caused in the Daemon log,
// where it can be found without knowing the Operation, and in the
// diagnostics of the Operation that last owned the process.
func (t *residentTable[P]) noteUnowned(p P, reason string) {
	t.note(slog.Default(), p, "recycled", reason, nil, false)
	if owner := p.residency().loggerOr(nil); owner != nil && owner != slog.Default() {
		t.note(owner, p, "recycled", reason, nil, false)
	}
}

// armIdleTimerLocked schedules (or reschedules) idle reclamation for entry.
// Prestarts use t.idle via idleTimer/idleSeq; run-parked residents use
// t.parkedIdle via parkedIdleTimer/parkedIdleSeq so prestart generation
// tracking stays isolated.
// The caller must hold t.mu.
func (t *residentTable[P]) armIdleTimerLocked(entry *residentEntry[P]) {
	entry.stopIdleTimerLocked()
	if entry.retiring {
		return
	}
	if entry.proc.residency().isPrestart() {
		if t.idle <= 0 {
			return
		}
		entry.idleSeq++
		p, parkSeq, idleSeq := entry.proc, entry.parkSeq, entry.idleSeq
		entry.idleTimer = time.AfterFunc(t.idle, func() { t.reclaimIdle(p, parkSeq, idleSeq) })
		return
	}
	if t.parkedIdle <= 0 {
		return
	}
	entry.parkedIdleSeq++
	p, parkSeq, parkedSeq := entry.proc, entry.parkSeq, entry.parkedIdleSeq
	entry.parkedIdleTimer = time.AfterFunc(t.parkedIdle, func() { t.reclaimParkedIdle(p, parkSeq, parkedSeq) })
}

// touch reports whether key has a live, non-retiring parked process and renews
// its idle reclaim deadline.
func (t *residentTable[P]) touch(key string) bool {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.limit <= 0 {
		return false
	}
	entry := t.entries[key]
	if entry == nil || entry.retiring || !t.live(entry.proc) {
		return false
	}
	entry.parkedAt = time.Now()
	t.armIdleTimerLocked(entry)
	return true
}

// peek reports whether a live entry is parked under key and, when it is,
// the fields that keep it from serving the caller. It changes nothing.
func (t *residentTable[P]) peek(key string, mismatch func(P) []string) (bool, []string) {
	t.mu.Lock()
	entry := t.entries[key]
	if t.limit <= 0 || entry == nil || entry.retiring {
		t.mu.Unlock()
		return false, nil
	}
	p := entry.proc
	t.mu.Unlock()
	if !t.live(p) {
		return false, nil
	}
	return true, mismatch(p)
}

// take removes and returns a live compatible process parked under key.
// adopted is true when the process was an unadopted prepare. A dead or
// incompatible entry is retired before take returns; an unconfirmed stop
// fails the take.
func (t *residentTable[P]) take(key string, mismatch func(P) []string, logger *slog.Logger, counters *ReadinessCounters) (proc P, adopted bool, err error) {
	var zero P
	for {
		t.mu.Lock()
		entry := t.entries[key]
		if t.limit <= 0 || entry == nil {
			t.mu.Unlock()
			return zero, false, nil
		}
		p, wasRetiring := entry.proc, entry.retiring
		p.residency().setOwner(logger)
		t.mu.Unlock()

		// Liveness and the mismatch rules may read files; keep them outside
		// the lock and check the entry again afterwards.
		expired := wasRetiring || !t.live(p)
		var fields []string
		if !expired {
			fields = mismatch(p)
		}

		t.mu.Lock()
		if t.entries[key] != entry || entry.retiring != wasRetiring {
			t.mu.Unlock()
			continue
		}
		res := p.residency()
		if !expired && len(fields) == 0 {
			entry.stopIdleTimerLocked()
			delete(t.entries, key)
			res.mu.Lock()
			adopted, res.prestart = res.prestart, false
			res.parked = false
			res.mu.Unlock()
			t.mu.Unlock()
			if adopted {
				t.note(res.loggerOr(logger), p, "adopted", "run_started", nil, false)
			} else {
				t.note(res.loggerOr(logger), p, "reused", "turn_started", nil, false)
			}
			return p, adopted, nil
		}
		entry.stopIdleTimerLocked()
		entry.retiring = true
		t.mu.Unlock()
		reason := "incompatible"
		if expired {
			reason, fields = "expired", nil
		}
		t.note(res.loggerOr(logger), p, "recycled", reason, fields, true)
		// A process another release already retires is not this Operation's work.
		if !wasRetiring {
			counters.recycled(reason, fields)
		}
		if !t.retire(p) {
			return zero, false, errResidentRecycleUnconfirmed
		}
		return zero, false, nil
	}
}

// takeContext removes and returns the live process parked for a Context,
// with the release fence a later park must pass. An unadopted prepare is
// left alone: a Run is about to adopt it.
func (t *residentTable[P]) takeContext(contextKey string, logger *slog.Logger) (proc P, fence releaseFence, ok bool) {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.limit <= 0 || contextKey == "" {
		return proc, fence, false
	}
	for key, entry := range t.entries {
		res := entry.proc.residency()
		if entry.retiring || res.contextKey != contextKey || res.isPrestart() || !t.live(entry.proc) {
			continue
		}
		fence = captureReleaseFence(Profile{ContextKey: res.contextKey, AgentID: res.agentID})
		entry.stopIdleTimerLocked()
		delete(t.entries, key)
		res.markTaken()
		res.setOwner(logger)
		t.note(logger, entry.proc, "taken", "compaction", nil, false)
		return entry.proc, fence, true
	}
	return proc, fence, false
}

func (t *residentTable[P]) invalidatedLocked(res *residency) bool {
	return (res.hasEpoch && res.epoch != t.epoch) || (res.credential != "" && res.credential == t.retiredCredential)
}

func residentPIDOf(p any) int {
	if getter, ok := p.(interface{ residentPID() int }); ok {
		return getter.residentPID()
	}
	return 0
}

// park registers p under its key for a later take. prestart marks a process
// a provider prepare parked; only such a process is reclaimed when idle.
func (t *residentTable[P]) park(p P, fence releaseFence, prestart bool, logger *slog.Logger, counters *ReadinessCounters) bool {
	res := p.residency()
	if res.key == "" || !t.enabled() || !t.live(p) {
		return false
	}
	if isRegisteredResidentStore(t) && SharedResidentIdleCap() == 0 {
		return false
	}
	retainedNow := res.retainRuntimeHome()
	parked := false
	defer func() {
		if retainedNow && !parked {
			res.releaseRuntimeHomeLease()
		}
	}()
	t.mu.Lock()
	if t.invalidatedLocked(res) {
		t.mu.Unlock()
		t.note(res.loggerOr(logger), p, "recycled", "credentials_changed", nil, false)
		counters.recycled("credentials_changed", nil)
		return false
	}
	if other := t.entries[res.key]; other != nil && other.proc != p {
		// The other owner's exit path takes the table lock, so retire it
		// without holding the lock.
		other.stopIdleTimerLocked()
		other.retiring = true
		t.mu.Unlock()
		t.note(other.proc.residency().loggerOr(logger), other.proc, "recycled", "spawn", nil, false)
		counters.recycled("spawn", nil)
		if !t.retire(other.proc) {
			return false
		}
		t.mu.Lock()
		if again := t.entries[res.key]; again != nil && again.proc != p {
			t.mu.Unlock()
			return false
		}
	}
	if !fence.admits(res) {
		t.mu.Unlock()
		t.note(res.loggerOr(logger), p, "recycled", "released", nil, false)
		counters.recycled("released", nil)
		return false
	}
	if t.invalidatedLocked(res) {
		t.mu.Unlock()
		t.note(res.loggerOr(logger), p, "recycled", "credentials_changed", nil, false)
		counters.recycled("credentials_changed", nil)
		return false
	}
	res.mu.Lock()
	res.prestart = prestart
	if logger != nil {
		res.owner = logger
	}
	res.mu.Unlock()
	res.markParked(t.provider, residentPIDOf(p), p.alive)
	t.seq++
	parkSeq := t.seq
	globalSeq := globalResidentParkSeq.Add(1)
	if prev := t.entries[res.key]; prev != nil {
		prev.stopIdleTimerLocked()
	}
	entry := &residentEntry[P]{proc: p, parkSeq: parkSeq, globalParkSeq: globalSeq, parkedAt: time.Now()}
	t.entries[res.key] = entry
	victims := t.capVictimsLocked(p)
	t.armIdleTimerLocked(entry)
	t.mu.Unlock()

	parked = true
	res.setParkedOwner(logger)
	t.note(res.loggerOr(logger), p, "parked", "turn_completed", nil, false)
	// Cap victims are other Contexts' processes; their recycle is not work
	// this Operation did to get its own.
	for _, victim := range victims {
		t.noteUnowned(victim, "cap")
		go t.retire(victim)
	}
	if isRegisteredResidentStore(t) {
		enforceSharedResidentIdleCap(t, res.key)
	}
	return true
}

// reclaimIdle retires the prestart p when it still belongs to the parking
// parkSeq and idle timer generation idleSeq. A Run that takes the prestart and
// parks it again gives it a new parkSeq and no idle delay, and a presence
// touch advances idleSeq, so any earlier timer passes it by.
func (t *residentTable[P]) reclaimIdle(p P, parkSeq, idleSeq uint64) {
	key := p.residency().key
	t.mu.Lock()
	entry := t.entries[key]
	if entry == nil || entry.proc != p || entry.retiring || entry.parkSeq != parkSeq || entry.idleSeq != idleSeq {
		t.mu.Unlock()
		return
	}
	entry.stopIdleTimerLocked()
	entry.retiring = true
	t.mu.Unlock()
	t.noteUnowned(p, "idle")
	t.retire(p)
}

// reclaimParkedIdle retires a run-parked resident when its idle TTL expires
// without being reused or touched.
func (t *residentTable[P]) reclaimParkedIdle(p P, parkSeq, parkedSeq uint64) {
	key := p.residency().key
	t.mu.Lock()
	entry := t.entries[key]
	if entry == nil || entry.proc != p || entry.retiring || entry.parkSeq != parkSeq || entry.parkedIdleSeq != parkedSeq {
		t.mu.Unlock()
		return
	}
	entry.stopIdleTimerLocked()
	entry.retiring = true
	t.mu.Unlock()
	t.noteUnowned(p, "idle")
	t.retire(p)
}

// capVictimsLocked marks entries retiring until the non-retiring count fits
// the cap: prestarts no Run has used go first, then the least recently
// parked. The process just parked is spared.
func (t *residentTable[P]) capVictimsLocked(parked P) []P {
	var victims []P
	for {
		var oldest *residentEntry[P]
		count := 0
		for _, entry := range t.entries {
			if entry.retiring {
				continue
			}
			count++
			if entry.proc == parked {
				continue
			}
			prestart := entry.proc.residency().isPrestart()
			if oldest == nil {
				oldest = entry
				continue
			}
			oldestPrestart := oldest.proc.residency().isPrestart()
			if prestart != oldestPrestart {
				if prestart {
					oldest = entry
				}
				continue
			}
			if entry.parkSeq < oldest.parkSeq {
				oldest = entry
			}
		}
		if count <= t.limit || oldest == nil {
			return victims
		}
		oldest.stopIdleTimerLocked()
		oldest.retiring = true
		victims = append(victims, oldest.proc)
	}
}

type urgentResidentStopper interface {
	stopUrgentIfHeld() bool
}

type asyncResidentReaper interface {
	startDetachedReaper()
}

// retire stops p while its entry stays in the table. A confirmed stop
// removes the entry; an unconfirmed one holds p as retiring.
func (t *residentTable[P]) retire(p P) bool {
	var confirmed bool
	if p.residency().urgentUnconfirmed.Load() {
		if stopper, ok := any(p).(urgentResidentStopper); ok {
			confirmed = stopper.stopUrgentIfHeld()
		} else {
			confirmed = p.stop()
		}
	} else {
		confirmed = p.stop()
	}
	if confirmed {
		t.forget(p)
		return true
	}
	t.hold(p)
	return false
}

// forget removes p's entry when the key still maps to p.
func (t *residentTable[P]) forget(p P) {
	res := p.residency()
	key := res.key
	t.mu.Lock()
	if entry := t.entries[key]; entry != nil && entry.proc == p {
		entry.stopIdleTimerLocked()
		delete(t.entries, key)
	}
	t.mu.Unlock()
	res.releaseRuntimeHomeLease()
	res.unregisterLineageOp()
}

// hold keeps p as retiring under its key, unless another process owns the
// key, so that no spawn on the key starts before p's exit is confirmed.
func (t *residentTable[P]) hold(p P) {
	res := p.residency()
	key := res.key
	if key == "" {
		return
	}
	if res.isConfirmedStopped() {
		t.forget(p)
		return
	}
	res.retainRuntimeHome()
	t.mu.Lock()
	if res.isConfirmedStopped() {
		if entry := t.entries[key]; entry != nil && entry.proc == p {
			entry.stopIdleTimerLocked()
			delete(t.entries, key)
		}
		t.mu.Unlock()
		res.releaseRuntimeHomeLease()
		res.unregisterLineageOp()
		return
	}
	switch entry := t.entries[key]; {
	case entry == nil:
		t.seq++
		t.entries[key] = &residentEntry[P]{proc: p, parkSeq: t.seq, retiring: true}
	case entry.proc == p:
		entry.stopIdleTimerLocked()
		entry.retiring = true
	}
	t.mu.Unlock()
	if reaper, ok := any(p).(asyncResidentReaper); ok {
		reaper.startDetachedReaper()
	}
}

// markWhere marks every matching entry retiring and logs it. Nothing is
// stopped yet.
func (t *residentTable[P]) markWhere(reason string, match func(P) bool, fallback *slog.Logger) []P {
	t.mu.Lock()
	var marked []P
	for _, entry := range t.entries {
		if match(entry.proc) {
			entry.stopIdleTimerLocked()
			entry.retiring = true
			marked = append(marked, entry.proc)
		}
	}
	t.mu.Unlock()
	for _, p := range marked {
		t.note(p.residency().loggerOr(fallback), p, "recycled", reason, nil, false)
	}
	return marked
}

// retireAllCount retires every process concurrently, returning the number of
// confirmed stops plus the shared recycle error if any stop was unconfirmed.
func (t *residentTable[P]) retireAllCount(procs []P) (int, error) {
	var wg sync.WaitGroup
	var confirmed atomic.Int64
	var unconfirmed atomic.Bool
	for _, p := range procs {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if t.retire(p) {
				confirmed.Add(1)
			} else {
				unconfirmed.Store(true)
			}
		}()
	}
	wg.Wait()
	if unconfirmed.Load() {
		return int(confirmed.Load()), errResidentRecycleUnconfirmed
	}
	return int(confirmed.Load()), nil
}

// retireAll retires every process concurrently. It fails with the shared
// recycle error when any stop was unconfirmed.
func (t *residentTable[P]) retireAll(procs []P) error {
	_, err := t.retireAllCount(procs)
	return err
}

// stopWhere marks and retires every matching entry and returns the count.
func (t *residentTable[P]) stopWhere(reason string, match func(P) bool, fallback *slog.Logger) (int, error) {
	marked := t.markWhere(reason, match, fallback)
	return len(marked), t.retireAll(marked)
}

// invalidateAll atomically advances the table invalidation epoch and marks
// every entry retiring under the table lock, then retires them all.
func (t *residentTable[P]) invalidateAll(reason string, fallback *slog.Logger) (int, error) {
	t.mu.Lock()
	t.epoch++
	t.retiredCredential = ""
	var marked []P
	for _, entry := range t.entries {
		entry.stopIdleTimerLocked()
		entry.retiring = true
		marked = append(marked, entry.proc)
	}
	t.mu.Unlock()
	for _, p := range marked {
		t.note(p.residency().loggerOr(fallback), p, "recycled", reason, nil, false)
	}
	return len(marked), t.retireAll(marked)
}

// stopKey stops whatever holds key before a fresh spawn on it.
func (t *residentTable[P]) stopKey(key string, logger *slog.Logger, counters *ReadinessCounters) error {
	if key == "" {
		return nil
	}
	stopped, err := t.stopWhere("spawn", func(p P) bool { return p.residency().key == key }, logger)
	for range stopped {
		counters.recycled("spawn", nil)
	}
	return err
}

// retireScope implements residentStore.
func (t *residentTable[P]) retireScope(match func(*residency) bool) (int, func() error) {
	marked := t.markWhere("release", func(p P) bool { return match(p.residency()) }, slog.Default())
	return len(marked), func() error { return t.retireAll(marked) }
}

// retireHome implements residentStore.
func (t *residentTable[P]) retireHome(reason, homePath string) (int, func() error) {
	marked := t.markWhere(reason, func(p P) bool { return p.residency().matchesRuntimeHome(homePath) }, slog.Default())
	return len(marked), func() error { return t.retireAll(marked) }
}

// retireIdle implements residentStore, evicting all currently parked idle
// residents without touching active turns or advancing global release fences.
func (t *residentTable[P]) retireIdle(reason string) (int, func() (int, error)) {
	t.mu.Lock()
	var marked []P
	for _, entry := range t.entries {
		if entry.retiring {
			continue
		}
		entry.stopIdleTimerLocked()
		entry.retiring = true
		marked = append(marked, entry.proc)
	}
	t.mu.Unlock()
	for _, p := range marked {
		t.noteUnowned(p, reason)
	}
	return len(marked), func() (int, error) { return t.retireAllCount(marked) }
}

// hasResidentForHome implements residentStore.
func (t *residentTable[P]) hasResidentForHome(homePath string) bool {
	t.mu.Lock()
	defer t.mu.Unlock()
	for _, entry := range t.entries {
		if entry.proc.residency().matchesRuntimeHome(homePath) && (entry.retiring || t.live(entry.proc)) {
			return true
		}
	}
	return false
}

// parkedFor implements residentStore.
func (t *residentTable[P]) parkedFor(contextKey string) bool {
	t.mu.Lock()
	defer t.mu.Unlock()
	for _, entry := range t.entries {
		if !entry.retiring && entry.proc.residency().contextKey == contextKey && t.live(entry.proc) {
			return true
		}
	}
	return false
}

// prestartIdleSeqFor implements residentStore.
func (t *residentTable[P]) prestartIdleSeqFor(contextKey string) uint64 {
	t.mu.Lock()
	defer t.mu.Unlock()
	for _, entry := range t.entries {
		if !entry.retiring && entry.proc.residency().contextKey == contextKey && entry.proc.residency().isPrestart() && t.live(entry.proc) {
			return entry.idleSeq
		}
	}
	return 0
}

// idleCandidates implements residentStore, returning non-retiring parked entries.
func (t *residentTable[P]) idleCandidates() []idleResidentCandidate {
	t.mu.Lock()
	defer t.mu.Unlock()
	if len(t.entries) == 0 {
		return nil
	}
	out := make([]idleResidentCandidate, 0, len(t.entries))
	for key, entry := range t.entries {
		if entry.retiring {
			continue
		}
		out = append(out, idleResidentCandidate{
			store:         t,
			key:           key,
			parkSeq:       entry.parkSeq,
			globalParkSeq: entry.globalParkSeq,
			prestart:      entry.proc.residency().isPrestart(),
		})
	}
	return out
}

// evictIdleCandidate implements residentStore, retiring one parked entry by
// exact key and parkSeq asynchronously when the shared daemon cap is exceeded.
func (t *residentTable[P]) evictIdleCandidate(key string, parkSeq uint64, reason string) bool {
	t.mu.Lock()
	entry := t.entries[key]
	if entry == nil || entry.retiring || entry.parkSeq != parkSeq {
		t.mu.Unlock()
		return false
	}
	entry.stopIdleTimerLocked()
	entry.retiring = true
	p := entry.proc
	t.mu.Unlock()
	t.noteUnowned(p, reason)
	go t.retire(p)
	return true
}

// touchParkedFor implements residentStore.
func (t *residentTable[P]) touchParkedFor(contextKey string) bool {
	t.mu.Lock()
	defer t.mu.Unlock()
	found := false
	for _, entry := range t.entries {
		if entry.retiring || entry.proc.residency().contextKey != contextKey || !t.live(entry.proc) {
			continue
		}
		found = true
		entry.parkedAt = time.Now()
		t.armIdleTimerLocked(entry)
	}
	return found
}

// parkedSnapshots implements residentStore.
func (t *residentTable[P]) parkedSnapshots() []ParkedResidentSnapshot {
	t.mu.Lock()
	defer t.mu.Unlock()
	if len(t.entries) == 0 {
		return nil
	}
	out := make([]ParkedResidentSnapshot, 0, len(t.entries))
	for _, entry := range t.entries {
		if entry.retiring {
			continue
		}
		r := entry.proc.residency()
		r.mu.Lock()
		snap := ParkedResidentSnapshot{
			Provider:    t.provider,
			AgentID:     r.agentID,
			ContextKey:  r.contextKey,
			LineageOpID: r.lineageOpID,
			RuntimeHome: r.runtimeHome,
			Prestart:    r.prestart,
		}
		r.mu.Unlock()
		out = append(out, snap)
	}
	return out
}
