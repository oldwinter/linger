//go:build darwin || linux

package process

import (
	"errors"
	"fmt"
	"maps"
	"os"
	"slices"
	"strings"
	"sync"
	"time"

	"golang.org/x/sys/unix"
)

var launchWatcherBackoff = []time.Duration{
	20 * time.Millisecond,
	40 * time.Millisecond,
	80 * time.Millisecond,
	200 * time.Millisecond,
	500 * time.Millisecond,
}

const launchWatcherCoalesceWindow = 10 * time.Millisecond

type procMetaCacheKey struct {
	pid        int
	startToken string
	ppid       int
	pgid       int
	name       string
}

type procMetaCacheVal struct {
	execPath       string
	args           []string
	env            map[string]string
	envReadFailed  bool
	envTagConflict bool
}

type watchedLaunch struct {
	lease      *ownership
	pgid       int
	rootPID    int
	rootToken  string
	tags       LineageTags
	guard      *launchGuardState
	step       int
	nextDue    time.Time
	scanned    bool
	lastDigest string
}

type launchWatcherHub struct {
	mu                  sync.Mutex
	launches            map[*ownership]*watchedLaunch
	wake                chan struct{}
	running             bool
	metaCache           map[procMetaCacheKey]procMetaCacheVal
	selfPID             int
	basicScan           func() ([]lineageProcessInfo, error)
	enrich              func(*lineageProcessInfo)
	now                 func() time.Time
	store               *lineageRegistryStore
	isProtectedResident func(pid int, opID string, ancestorPIDs []int) bool
	liveResidentPIDs    func() []int
	backoff             []time.Duration
}

func newLaunchWatcherHub() *launchWatcherHub {
	return &launchWatcherHub{
		launches:            make(map[*ownership]*watchedLaunch),
		wake:                make(chan struct{}, 1),
		metaCache:           make(map[procMetaCacheKey]procMetaCacheVal),
		basicScan:           snapshotBasicProcessesPlatform,
		enrich:              enrichCandidateProcessPlatform,
		now:                 time.Now,
		store:               lineageRegistry,
		isProtectedResident: isProtectedByLiveResident,
		liveResidentPIDs:    currentLiveResidentPIDs,
		backoff:             launchWatcherBackoff,
	}
}

var sharedLaunchWatcher = newLaunchWatcherHub()

func (h *launchWatcherHub) currentSelfPID() int {
	if h.selfPID > 0 {
		return h.selfPID
	}
	return os.Getpid()
}

func (h *launchWatcherHub) currentNow() time.Time {
	if h.now != nil {
		return h.now()
	}
	return time.Now()
}

func (h *launchWatcherHub) currentStore() *lineageRegistryStore {
	if h.store != nil {
		return h.store
	}
	return lineageRegistry
}

func (h *launchWatcherHub) delayForStep(step int) time.Duration {
	schedule := h.backoff
	if len(schedule) == 0 {
		schedule = launchWatcherBackoff
	}
	if step < 0 {
		step = 0
	}
	if step >= len(schedule) {
		step = len(schedule) - 1
	}
	return schedule[step]
}

func (h *launchWatcherHub) notifyWake() {
	select {
	case h.wake <- struct{}{}:
	default:
	}
}

func (h *launchWatcherHub) register(lease *ownership, pgid, rootPID int, rootToken string, tags LineageTags, guard *launchGuardState) {
	if lease == nil || pgid <= 1 || rootPID <= 1 || rootToken == "" || (tags.OperationID == "" && tags.LaunchID == "") {
		return
	}
	if guard.isRetired() {
		return
	}
	now := h.currentNow()
	h.mu.Lock()
	if guard.isRetired() {
		h.mu.Unlock()
		return
	}
	h.launches[lease] = &watchedLaunch{
		lease:     lease,
		pgid:      pgid,
		rootPID:   rootPID,
		rootToken: rootToken,
		tags:      tags,
		guard:     guard,
		step:      0,
		nextDue:   now.Add(h.delayForStep(0)),
	}
	if !h.running {
		h.running = true
		go h.loop()
	}
	h.mu.Unlock()
	if guard.isRetired() {
		h.unregister(lease)
		return
	}
	h.notifyWake()
}

func (h *launchWatcherHub) unregister(lease *ownership) {
	if lease == nil {
		return
	}
	lease.mu.Lock()
	launchID := lease.launchID
	rootPID := lease.lineageRootPID
	lease.mu.Unlock()

	h.mu.Lock()
	delete(h.launches, lease)
	h.evictLaunchLocked(launchID, rootPID)
	h.mu.Unlock()
	h.notifyWake()
}

func (h *launchWatcherHub) evictLaunch(launchID string, pids ...int) {
	h.mu.Lock()
	h.evictLaunchLocked(launchID, pids...)
	h.mu.Unlock()
}

func (h *launchWatcherHub) evictLaunchLocked(launchID string, pids ...int) {
	if len(h.metaCache) == 0 {
		return
	}
	if len(h.launches) == 0 {
		clear(h.metaCache)
		return
	}
	pidSet := make(map[int]bool, len(pids))
	for _, pid := range pids {
		if pid > 1 {
			pidSet[pid] = true
		}
	}
	for k, v := range h.metaCache {
		if pidSet[k.pid] || (launchID != "" && v.env[EnvLaunchID] == launchID) {
			delete(h.metaCache, k)
		}
	}
}

func evictLaunchWatcherCachePlatform(launchID string, rootPID int) {
	sharedLaunchWatcher.evictLaunch(launchID, rootPID)
}

// computePeriodicSweepTimeout computes the epoll/wait timeout in milliseconds
// from an absolute monotonic deadline so frequent non-timeout wakes never
// starve periodic child sweeps.
func computePeriodicSweepTimeout(
	now time.Time,
	nextSweepAt time.Time,
	activeCount int,
	interval time.Duration,
) (timeoutMs int, updatedNext time.Time) {
	if activeCount <= 0 {
		return -1, time.Time{}
	}
	if nextSweepAt.IsZero() {
		nextSweepAt = now.Add(interval)
	}
	rem := nextSweepAt.Sub(now)
	if rem <= 0 {
		return 0, nextSweepAt
	}
	ms := int((rem + time.Millisecond - 1) / time.Millisecond)
	if ms < 1 {
		ms = 1
	}
	return ms, nextSweepAt
}

// epollWaitWithDeadline retries wait on EINTR using an absolute monotonic
// deadline derived once from msec so repeated signal interruptions shrink the
// remaining wait time monotonically instead of starving periodic sweeps.
func epollWaitWithDeadline(
	now func() time.Time,
	wait func(msec int) (int, error),
	msec int,
) (int, error) {
	if msec <= 0 {
		for {
			n, err := wait(msec)
			if errors.Is(err, unix.EINTR) {
				if msec == 0 {
					return 0, nil
				}
				continue
			}
			return n, err
		}
	}
	if now == nil {
		now = time.Now
	}
	deadline := now().Add(time.Duration(msec) * time.Millisecond)
	for {
		rem := deadline.Sub(now())
		if rem <= 0 {
			return 0, nil
		}
		remMs := int((rem + time.Millisecond - 1) / time.Millisecond)
		if remMs < 1 {
			remMs = 1
		}
		n, err := wait(remMs)
		if errors.Is(err, unix.EINTR) {
			continue
		}
		return n, err
	}
}

func collectSortedUniqueGuards(specs []dueLaunchSpec) []*launchGuardState {
	var guards []*launchGuardState
	seen := make(map[*launchGuardState]bool, len(specs))
	for _, spec := range specs {
		if spec.guard == nil || seen[spec.guard] {
			continue
		}
		seen[spec.guard] = true
		guards = append(guards, spec.guard)
	}
	slices.SortFunc(guards, func(a, b *launchGuardState) int {
		if a.id < b.id {
			return -1
		}
		if a.id > b.id {
			return 1
		}
		return 0
	})
	return guards
}

func (h *launchWatcherHub) loop() {
	for {
		h.mu.Lock()
		if len(h.launches) == 0 {
			h.running = false
			clear(h.metaCache)
			h.mu.Unlock()
			return
		}
		now := h.currentNow()
		var earliest time.Time
		for _, wl := range h.launches {
			if earliest.IsZero() || wl.nextDue.Before(earliest) {
				earliest = wl.nextDue
			}
		}
		h.mu.Unlock()

		wait := earliest.Sub(now)
		if wait > 0 {
			timer := time.NewTimer(wait)
			select {
			case <-h.wake:
				timer.Stop()
				continue
			case <-timer.C:
			}
		}
		h.scanDueLockedEntries(h.currentNow())
	}
}

type dueLaunchSpec struct {
	entry      *watchedLaunch
	pgid       int
	rootPID    int
	rootToken  string
	rootExited bool
	tags       LineageTags
	guard      *launchGuardState
}

func (h *launchWatcherHub) scanDueLockedEntries(now time.Time) {
	h.mu.Lock()
	due := make([]dueLaunchSpec, 0, len(h.launches))
	horizon := now.Add(launchWatcherCoalesceWindow)
	for lease, wl := range h.launches {
		if wl.nextDue.After(horizon) {
			continue
		}
		lease.mu.Lock()
		started := lease.started
		rootExited := lease.rootExited
		lease.mu.Unlock()
		if !started {
			delete(h.launches, lease)
			continue
		}
		due = append(due, dueLaunchSpec{
			entry:      wl,
			pgid:       wl.pgid,
			rootPID:    wl.rootPID,
			rootToken:  wl.rootToken,
			rootExited: rootExited,
			tags:       wl.tags,
			guard:      wl.guard,
		})
	}
	h.mu.Unlock()
	if len(due) == 0 {
		return
	}
	h.scanSpecs(due, false, now)
}

func (h *launchWatcherHub) snapshotNow(pgid, rootPID int, immutableRootToken string, rootExited bool, tags LineageTags, guard *launchGuardState) {
	if tags.OperationID == "" && tags.LaunchID == "" && (rootExited || immutableRootToken == "" || rootPID <= 1) {
		return
	}
	h.scanSpecs([]dueLaunchSpec{{
		pgid:       pgid,
		rootPID:    rootPID,
		rootToken:  immutableRootToken,
		rootExited: rootExited,
		tags:       tags,
		guard:      guard,
	}}, true, h.currentNow())
}

func (h *launchWatcherHub) scanSpecs(specs []dueLaunchSpec, forceFresh bool, now time.Time) {
	if len(specs) == 0 {
		return
	}
	// Serialize the entire per-launch capture -> enrich -> commit pipeline
	// under guard.scanMu (acquired in deterministic guard.id order) so a later
	// scan can never overtake an earlier scan paused inside enrichment.
	guards := collectSortedUniqueGuards(specs)
	for _, g := range guards {
		g.scanMu.Lock()
	}
	defer func() {
		for i := len(guards) - 1; i >= 0; i-- {
			guards[i].scanMu.Unlock()
		}
	}()

	basicScan := h.basicScan
	if basicScan == nil {
		basicScan = snapshotBasicProcessesPlatform
	}
	basic, err := basicScan()
	if err != nil || len(basic) == 0 {
		if !forceFresh {
			h.advanceScheduleAfterError(specs, now)
		}
		return
	}

	selfPID := h.currentSelfPID()
	store := h.currentStore()
	existingEntries, _ := store.snapshotWithActiveOps(nil)

	basicByPID := make(map[int]lineageProcessInfo, len(basic))
	childrenByPPID := make(map[int][]int, len(basic))
	pgidMembers := make(map[int][]int)
	for _, p := range basic {
		basicByPID[p.PID] = p
		if p.PPID > 1 {
			childrenByPPID[p.PPID] = append(childrenByPPID[p.PPID], p.PID)
		}
		if p.PGID > 1 {
			pgidMembers[p.PGID] = append(pgidMembers[p.PGID], p.PID)
		}
	}

	regPIDsByOp := make(map[string][]int)
	regPIDsByLaunch := make(map[string][]int)
	allRegPIDs := make(map[int]bool, len(existingEntries))
	for _, entry := range existingEntries {
		if entry.PID <= 1 {
			continue
		}
		allRegPIDs[entry.PID] = true
		if entry.OperationID != "" {
			regPIDsByOp[entry.OperationID] = append(regPIDsByOp[entry.OperationID], entry.PID)
		}
		if entry.LaunchID != "" {
			regPIDsByLaunch[entry.LaunchID] = append(regPIDsByLaunch[entry.LaunchID], entry.PID)
		}
	}

	// Build per-launch candidate sets and their union using cheap PID/PPID/PGID
	// links only, avoiding per-PID procargs2/environ syscalls on unrelated apps.
	// Use an independent visited set per walk so already-present candidates still
	// have their full PPID ancestor chains traversed and included.
	unionCandidates := make(map[int]bool, 16)
	addWithAncestors := func(pid int, dst map[int]bool) {
		visited := make(map[int]bool, 8)
		cur := pid
		for steps := 0; steps < 128 && cur > 1; steps++ {
			if visited[cur] {
				return
			}
			visited[cur] = true
			info, ok := basicByPID[cur]
			if !ok {
				return
			}
			dst[cur] = true
			if info.PPID <= 1 || info.PPID == cur {
				return
			}
			cur = info.PPID
		}
	}
	addWithAncestors(selfPID, unionCandidates)
	for regPID := range allRegPIDs {
		addWithAncestors(regPID, unionCandidates)
	}
	if h.liveResidentPIDs != nil {
		for _, resPID := range h.liveResidentPIDs() {
			addWithAncestors(resPID, unionCandidates)
		}
	}

	perSpecCandidates := make([]map[int]bool, len(specs))
	perSpecDigests := make([]string, len(specs))
	for i, spec := range specs {
		cands := make(map[int]bool, 8)
		queue := make([]int, 0, 8)
		enqueue := func(pid int) {
			if pid <= 1 || cands[pid] {
				return
			}
			if _, ok := basicByPID[pid]; !ok {
				return
			}
			cands[pid] = true
			queue = append(queue, pid)
		}
		if spec.rootPID > 1 {
			enqueue(spec.rootPID)
		}
		if spec.pgid > 1 {
			for _, pid := range pgidMembers[spec.pgid] {
				enqueue(pid)
			}
		}
		if spec.tags.LaunchID != "" {
			for _, pid := range regPIDsByLaunch[spec.tags.LaunchID] {
				enqueue(pid)
			}
		} else if spec.tags.OperationID != "" {
			for _, pid := range regPIDsByOp[spec.tags.OperationID] {
				enqueue(pid)
			}
		}
		// Transitive PPID closure across ALL PGIDs captures children/grandchildren
		// that call setsid() or setpgid() while keeping scan cost proportional to
		// the launch tree instead of the whole host.
		for len(queue) > 0 {
			parentPID := queue[0]
			queue = queue[1:]
			for _, childPID := range childrenByPPID[parentPID] {
				enqueue(childPID)
			}
		}
		// Add ancestors for every candidate so veto/foreign-parent checks see
		// the exact same ancestor chain as a full-table scan.
		initial := make([]int, 0, len(cands))
		for pid := range cands {
			initial = append(initial, pid)
		}
		for _, pid := range initial {
			addWithAncestors(pid, cands)
		}
		if spec.tags.DaemonPID > 1 {
			addWithAncestors(spec.tags.DaemonPID, cands)
		}
		for pid := range cands {
			unionCandidates[pid] = true
		}
		perSpecCandidates[i] = cands
		if !forceFresh {
			perSpecDigests[i] = buildLaunchCandidateDigest(spec.rootExited, cands, basicByPID)
		}
	}

	// Determine which specs actually need processing (first scan, changed tree,
	// rootExited transition, or forced synchronous snapshot).
	activeSpecs := make([]int, 0, len(specs))
	maxStep := len(h.backoff) - 1
	if maxStep < 0 {
		maxStep = len(launchWatcherBackoff) - 1
	}
	if forceFresh {
		for i := range specs {
			activeSpecs = append(activeSpecs, i)
		}
	} else {
		h.mu.Lock()
		for i, spec := range specs {
			wl := spec.entry
			if wl == nil || !wl.scanned || wl.lastDigest != perSpecDigests[i] {
				activeSpecs = append(activeSpecs, i)
				continue
			}
			if wl.step < maxStep {
				wl.step++
			}
			wl.nextDue = now.Add(h.delayForStep(wl.step))
		}
		h.mu.Unlock()
	}
	if len(activeSpecs) == 0 {
		h.pruneMetaCache(basicByPID)
		return
	}

	enrich := h.enrich
	if enrich == nil {
		enrich = enrichCandidateProcessPlatform
	}

	var prevCache map[procMetaCacheKey]procMetaCacheVal
	if !forceFresh {
		h.mu.Lock()
		prevCache = maps.Clone(h.metaCache)
		h.mu.Unlock()
	}

	enriched := make([]lineageProcessInfo, 0, len(unionCandidates))
	var updatedCache map[procMetaCacheKey]procMetaCacheVal
	if !forceFresh {
		updatedCache = make(map[procMetaCacheKey]procMetaCacheVal, len(unionCandidates))
	}
	for pid := range unionCandidates {
		info, ok := basicByPID[pid]
		if !ok {
			continue
		}
		key := procMetaCacheKey{
			pid:        info.PID,
			startToken: info.StartToken,
			ppid:       info.PPID,
			pgid:       info.PGID,
			name:       info.Name,
		}
		if !forceFresh {
			if cached, hit := prevCache[key]; hit {
				info.ExecPath = cached.execPath
				info.Args = cached.args
				info.Env = cached.env
				info.EnvReadFailed = cached.envReadFailed
				info.EnvTagConflict = cached.envTagConflict
				updatedCache[key] = cached
				enriched = append(enriched, info)
				continue
			}
		}
		enrich(&info)
		if updatedCache != nil {
			updatedCache[key] = procMetaCacheVal{
				execPath:       info.ExecPath,
				args:           info.Args,
				env:            maps.Clone(info.Env),
				envReadFailed:  info.EnvReadFailed,
				envTagConflict: info.EnvTagConflict,
			}
		}
		enriched = append(enriched, info)
	}

	h.mu.Lock()
	if !forceFresh {
		if len(h.launches) == 0 {
			clear(h.metaCache)
		} else {
			h.metaCache = updatedCache
		}
	} else if len(h.launches) == 0 {
		// Never accumulate metaCache entries on forced snapshots when no
		// polling watcher is active (e.g. Darwin kqueue / Linux pidfd paths).
		clear(h.metaCache)
	} else {
		// Prune stale PIDs from active polling cache.
		for k := range h.metaCache {
			p, ok := basicByPID[k.pid]
			if !ok || p.StartToken != k.startToken || p.PPID != k.ppid || p.PGID != k.pgid || p.Name != k.name {
				delete(h.metaCache, k)
			}
		}
	}
	h.mu.Unlock()

	isProtected := h.isProtectedResident
	if isProtected == nil {
		isProtected = isProtectedByLiveResident
	}
	for _, idx := range activeSpecs {
		spec := specs[idx]
		if spec.guard != nil {
			snapshotLaunchDescendantsFromSnapshotWithGuard(
				spec.pgid,
				spec.rootPID,
				spec.rootToken,
				spec.rootExited,
				spec.tags,
				selfPID,
				enriched,
				store,
				isProtected,
				spec.guard,
				false, // scanMu already held across capture + enrich + commit
			)
		} else {
			snapshotLaunchDescendantsFromSnapshot(
				spec.pgid,
				spec.rootPID,
				spec.rootToken,
				spec.rootExited,
				spec.tags,
				selfPID,
				enriched,
				store,
				isProtected,
			)
		}
	}

	if !forceFresh {
		h.mu.Lock()
		for _, idx := range activeSpecs {
			wl := specs[idx].entry
			if wl == nil {
				continue
			}
			digest := perSpecDigests[idx]
			if wl.scanned && wl.lastDigest != digest {
				// Tree changed: return to fast polling briefly to catch chained forks.
				wl.step = 0
			} else if wl.step < maxStep {
				wl.step++
			}
			wl.scanned = true
			wl.lastDigest = digest
			wl.nextDue = now.Add(h.delayForStep(wl.step))
		}
		h.mu.Unlock()
	}
}

func (h *launchWatcherHub) advanceScheduleAfterError(specs []dueLaunchSpec, now time.Time) {
	maxStep := len(h.backoff) - 1
	if maxStep < 0 {
		maxStep = len(launchWatcherBackoff) - 1
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	for _, spec := range specs {
		wl := spec.entry
		if wl == nil {
			continue
		}
		if wl.step < maxStep {
			wl.step++
		}
		wl.nextDue = now.Add(h.delayForStep(wl.step))
	}
}

func (h *launchWatcherHub) pruneMetaCache(liveByPID map[int]lineageProcessInfo) {
	h.mu.Lock()
	defer h.mu.Unlock()
	for k := range h.metaCache {
		p, ok := liveByPID[k.pid]
		if !ok || p.StartToken != k.startToken || p.PPID != k.ppid || p.PGID != k.pgid || p.Name != k.name {
			delete(h.metaCache, k)
		}
	}
}

func buildLaunchCandidateDigest(rootExited bool, cands map[int]bool, byPID map[int]lineageProcessInfo) string {
	pids := make([]int, 0, len(cands))
	for pid := range cands {
		pids = append(pids, pid)
	}
	slices.Sort(pids)
	var b strings.Builder
	if rootExited {
		b.WriteByte('1')
	} else {
		b.WriteByte('0')
	}
	for _, pid := range pids {
		p := byPID[pid]
		fmt.Fprintf(&b, "|%d:%s:%d:%d:%s", p.PID, p.StartToken, p.PPID, p.PGID, p.Name)
	}
	return b.String()
}
