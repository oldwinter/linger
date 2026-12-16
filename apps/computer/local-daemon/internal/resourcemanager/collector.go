package resourcemanager

import (
	"math"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"

	colproc "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
	coltel "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/telemetry"
)

const (
	orphanSettlementGrace = 5 * time.Second
)

type cpuSampleKey struct {
	pid         int
	startTimeNS int64
}

type cpuSamplePoint struct {
	cpuNS     uint64
	sampledAt time.Time
}

type trackedOrphan struct {
	pid                 int
	startTimeNS         int64
	startToken          string
	operationID         string
	memoryBytes         int64
	observedAt          time.Time
	fromLifecycleReport bool
}

// Service owns Resource Manager sampling, attribution, policy, and safe actions.
type Service struct {
	deps Dependencies

	policyMu        sync.RWMutex
	policy          ResourcePolicy
	policyPersisted bool

	stateMu           sync.Mutex
	prevCPU           map[cpuSampleKey]cpuSamplePoint
	knownOrphans      map[int]trackedOrphan
	lastOrphanCount   int
	lastOrphanBytes   int64
	homeDir           string
	daemonStartedAtMs int64
}

// NewService creates a Resource Manager service, loads persisted policy if any,
// and applies live overrides ONLY when a persisted policy file exists so
// existing daemon environment defaults (e.g. LINGERX_CHILD_RESOURCE_GUARD) are
// preserved until the user explicitly saves a policy.
func NewService(deps Dependencies) *Service {
	usingPlatformScanner := deps.ScanHostProcesses == nil
	if deps.DaemonPID <= 0 {
		deps.DaemonPID = os.Getpid()
	}
	if strings.TrimSpace(deps.DaemonInstanceID) == "" {
		deps.DaemonInstanceID = colproc.CurrentDaemonInstanceID()
	}
	if deps.SampleHostMemory == nil {
		deps.SampleHostMemory = coltel.SampleHostMemoryFast
	}
	if deps.SampleHostExtras == nil {
		deps.SampleHostExtras = sampleHostExtrasPlatform
	}
	if deps.ScanHostProcesses == nil {
		deps.ScanHostProcesses = scanHostProcessesPlatform
	}
	if deps.InspectLiveProcess == nil && usingPlatformScanner {
		deps.InspectLiveProcess = inspectLiveProcessPlatform
	}
	if deps.SnapshotTrackedLineageWith == nil && deps.TrackedLineageEntries == nil && usingPlatformScanner {
		deps.SnapshotTrackedLineageWith = colproc.SnapshotTrackedLineageWith
	}
	if deps.TrackedLineageEntries == nil && usingPlatformScanner {
		deps.TrackedLineageEntries = colproc.SnapshotTrackedLineageEntries
	}
	if deps.PruneDeadLineage == nil && usingPlatformScanner {
		deps.PruneDeadLineage = colproc.PruneDeadLineageEntries
	}
	if deps.LookupSingleProcess == nil && usingPlatformScanner {
		deps.LookupSingleProcess = lookupSingleProcessBasicPlatform
	}
	if deps.IsPIDAlive == nil {
		if usingPlatformScanner {
			deps.IsPIDAlive = isPIDAlivePlatform
		} else {
			deps.IsPIDAlive = func(int) bool { return false }
		}
	}
	if deps.ProbeProcessIdentity == nil && deps.VerifyProcessIdentity == nil {
		deps.ProbeProcessIdentity = probeProcessIdentityPlatform
	}
	if deps.VerifyProcessIdentity == nil {
		deps.VerifyProcessIdentity = verifyProcessIdentityPlatform
	}
	if deps.SignalProcess == nil {
		deps.SignalProcess = signalProcessPlatform
	}
	if deps.SignalVerifiedProcessAtomic == nil && deps.SignalVerifiedProcess == nil && usingPlatformScanner {
		deps.SignalVerifiedProcessAtomic = signalVerifiedProcessAtomicPlatform
	}
	if deps.Now == nil {
		deps.Now = time.Now
	}

	homeDir, _ := os.UserHomeDir()
	daemonStartedAtMs := resolveDaemonProcessStartMs(deps.DaemonPID, lookupProcessStartTimeMsPlatform)
	svc := &Service{
		deps:              deps,
		prevCPU:           make(map[cpuSampleKey]cpuSamplePoint),
		knownOrphans:      make(map[int]trackedOrphan),
		homeDir:           strings.TrimRight(homeDir, string(os.PathSeparator)),
		daemonStartedAtMs: daemonStartedAtMs,
	}
	loaded, persisted := svc.loadPolicyFromDisk()
	svc.policy = loaded
	svc.policyPersisted = persisted
	if persisted {
		svc.applyLivePolicy(svc.policy)
	}
	return svc
}

func (s *Service) now() time.Time {
	if s.deps.Now != nil {
		return s.deps.Now()
	}
	return time.Now()
}

func resolveDaemonProcessStartMs(pid int, lookup func(int) (int64, bool)) int64 {
	if pid == os.Getpid() && lookup != nil {
		if startedMs, ok := lookup(pid); ok && startedMs > 0 {
			return startedMs
		}
	}
	return 0
}

// RecordOperationHygieneReport updates lightweight tracked orphan state when an
// operation finishes and leaves surviving processes behind, allowing /health to
// surface leftovers immediately without running full-host process scans.
func (s *Service) RecordOperationHygieneReport(opID string, report colproc.ReapReport) {
	if report.Remaining <= 0 {
		return
	}
	now := s.now()
	liveResPIDs := s.liveResidentPIDSet()
	lookup := s.deps.LookupSingleProcess
	if lookup == nil {
		lookup = lookupSingleProcessBasicPlatform
	}

	s.stateMu.Lock()
	defer s.stateMu.Unlock()
	for _, surv := range report.Survivors {
		if surv.PID <= 1 || liveResPIDs[surv.PID] {
			continue
		}
		startNS, liveToken, memBytes, ok := lookup(surv.PID)
		if !ok || startNS <= 0 {
			continue
		}
		// Reject reused PIDs whose current StartToken no longer matches the
		// survivor reported by operation hygiene.
		if surv.StartToken != "" && liveToken != "" && surv.StartToken != liveToken {
			continue
		}
		token := surv.StartToken
		if token == "" {
			token = liveToken
		}
		s.knownOrphans[surv.PID] = trackedOrphan{
			pid:                 surv.PID,
			startTimeNS:         startNS,
			startToken:          token,
			operationID:         strings.TrimSpace(opID),
			memoryBytes:         memBytes,
			observedAt:          now,
			fromLifecycleReport: true,
		}
	}
	s.recomputeOrphanCacheLocked()
}

// RecordObservedOrphan registers one verified orphan PID into the lightweight
// health cache (primarily for lifecycle hooks and unit tests).
func (s *Service) RecordObservedOrphan(pid int, startTimeNS, memoryBytes int64) {
	if pid <= 1 || startTimeNS <= 0 {
		return
	}
	s.stateMu.Lock()
	s.knownOrphans[pid] = trackedOrphan{
		pid:                 pid,
		startTimeNS:         startTimeNS,
		memoryBytes:         max(memoryBytes, 0),
		observedAt:          s.now(),
		fromLifecycleReport: true,
	}
	s.recomputeOrphanCacheLocked()
	s.stateMu.Unlock()
}

func (s *Service) recomputeOrphanCacheLocked() {
	count := len(s.knownOrphans)
	var totalBytes int64
	for _, entry := range s.knownOrphans {
		totalBytes += max(entry.memoryBytes, 0)
	}
	s.lastOrphanCount = count
	s.lastOrphanBytes = totalBytes
}

func (s *Service) liveResidentPIDSet() map[int]bool {
	residents := s.collectLiveResidents()
	if len(residents) == 0 {
		return nil
	}
	out := make(map[int]bool, len(residents))
	for _, res := range residents {
		if res.PID > 1 {
			out[res.PID] = true
		}
	}
	return out
}

func (s *Service) collectLiveResidents() []LiveResident {
	if s.deps.LiveResidents != nil {
		return s.deps.LiveResidents()
	}
	// Legacy fallback when unit tests only supply ParkedResidentOpIDs/Homes.
	var out []LiveResident
	if s.deps.ParkedResidentOpIDs != nil {
		for opID, parked := range s.deps.ParkedResidentOpIDs() {
			if parked && strings.TrimSpace(opID) != "" {
				out = append(out, LiveResident{
					LineageOpID: strings.TrimSpace(opID),
					Parked:      true,
				})
			}
		}
	}
	if s.deps.ParkedResidentHomes != nil {
		for _, home := range s.deps.ParkedResidentHomes() {
			if strings.TrimSpace(home) != "" {
				out = append(out, LiveResident{
					RuntimeHome: strings.TrimSpace(home),
					Parked:      true,
				})
			}
		}
	}
	return out
}

// Health returns a lightweight zero-fork, zero-full-scan host health summary.
// Previously observed orphan PIDs are pruned via O(k) single-PID kernel identity
// checks so resolved leftovers clear automatically without scanning the host.
func (s *Service) Health() HealthSummary {
	now := s.now()
	host := s.collectHostMetrics()
	activeCount := 0
	if s.deps.ActiveOperations != nil {
		activeCount = len(s.deps.ActiveOperations())
	}
	parkedCount := 0
	if s.deps.ParkedResidentCount != nil {
		parkedCount = s.deps.ParkedResidentCount()
	} else if s.deps.LiveResidents != nil {
		for _, res := range s.deps.LiveResidents() {
			if res.Parked {
				parkedCount++
			}
		}
	}
	var models []LoadedModel
	if s.deps.LoadedModels != nil {
		models = s.deps.LoadedModels()
	}
	var loadedModelBytes int64
	for _, m := range models {
		if m.CanUnload && m.MemoryBytes > 0 {
			loadedModelBytes += m.MemoryBytes
		}
	}

	liveResPIDs := s.liveResidentPIDSet()
	s.stateMu.Lock()
	if len(s.knownOrphans) > 0 {
		for pid, entry := range s.knownOrphans {
			if liveResPIDs[pid] || !s.verifyTrackedOrphanAlive(entry) {
				delete(s.knownOrphans, pid)
			}
		}
		s.recomputeOrphanCacheLocked()
	}
	orphanCount := s.lastOrphanCount
	orphanBytes := s.lastOrphanBytes
	s.stateMu.Unlock()

	reclaimable := orphanBytes + loadedModelBytes
	return HealthSummary{
		SampledAtMs:              now.UnixMilli(),
		HostMemoryPressure:       host.MemoryPressure,
		HostRAMTotalBytes:        host.RAMTotalBytes,
		HostRAMAvailableBytes:    host.RAMAvailableBytes,
		HostRAMUsedBytes:         host.RAMUsedBytes,
		HostSwapUsedBytes:        host.SwapUsedBytes,
		HostSwapTotalBytes:       host.SwapTotalBytes,
		HostCompressedBytes:      host.CompressedBytes,
		LoadAvg:                  host.LoadAvg,
		ActiveOperationsCount:    activeCount,
		ParkedResidentsCount:     parkedCount,
		LoadedModelsCount:        len(models),
		KnownOrphanCount:         orphanCount,
		KnownOrphanBytes:         orphanBytes,
		ReclaimableEstimateBytes: reclaimable,
		BackpressureActive:       host.BackpressureActive,
		DaemonPID:                s.deps.DaemonPID,
		DaemonInstanceID:         s.deps.DaemonInstanceID,
		DaemonStartedAtMs:        s.daemonStartedAtMs,
	}
}

func (s *Service) collectHostMetrics() HostMetrics {
	snap := s.deps.SampleHostMemory()
	extras := s.deps.SampleHostExtras()
	policy := s.GetPolicy()

	pressure := "normal"
	if snap.HasPressure && snap.NativePressure {
		switch snap.Pressure {
		case "normal", "warning", "critical":
			pressure = snap.Pressure
		}
	}
	const gib = float64(1 << 30)
	if snap.HasSwap && snap.SwapUsedBytes >= int64(math.Round(policy.SwapCriticalGB*gib)) {
		pressure = "critical"
	} else if snap.HasSwap && snap.SwapUsedBytes >= int64(math.Round(policy.SwapWarningGB*gib)) && pressure == "normal" {
		pressure = "warning"
	}
	if snap.HasRAMTotal && snap.HasRAMAvailable && snap.RAMTotalBytes > 0 {
		availPct := float64(snap.RAMAvailableBytes) / float64(snap.RAMTotalBytes) * 100
		if availPct < float64(policy.RAMCriticalAvailPct) {
			pressure = "critical"
		} else if availPct < float64(policy.RAMWarningAvailPct) && pressure == "normal" {
			pressure = "warning"
		}
	}

	usedBytes := int64(0)
	if snap.RAMTotalBytes > snap.RAMAvailableBytes {
		usedBytes = snap.RAMTotalBytes - snap.RAMAvailableBytes
	}
	cores := extras.CPUCores
	if cores <= 0 {
		cores = max(runtime.NumCPU(), 1)
	}
	return HostMetrics{
		Platform:           runtime.GOOS,
		RAMTotalBytes:      snap.RAMTotalBytes,
		RAMUsedBytes:       usedBytes,
		RAMAvailableBytes:  snap.RAMAvailableBytes,
		CompressedBytes:    extras.CompressedBytes,
		SwapUsedBytes:      snap.SwapUsedBytes,
		SwapTotalBytes:     extras.SwapTotalBytes,
		MemoryPressure:     pressure,
		BackpressureActive: policy.PressureStaggerEnabled && pressure != "normal",
		LoadAvg:            extras.LoadAvg,
		CPUCores:           cores,
	}
}

func (s *Service) verifyTrackedOrphanAlive(entry trackedOrphan) bool {
	if entry.pid <= 1 || entry.startTimeNS <= 0 {
		return false
	}
	if s.probeProcessIdentity(entry.pid, entry.startTimeNS) == colproc.ProbeExited {
		return false
	}
	// Never clear a cached orphan when a secondary single-PID lookup fails
	// (!ok) or when identity probing returned ProbeUnknown. Deletion requires
	// positive confirmation of exit (ProbeExited) or positive proof from a
	// successful lookup (ok == true) that the PID was replaced by a different
	// birth time or StartToken.
	if s.deps.LookupSingleProcess != nil {
		gotNS, gotToken, _, ok := s.deps.LookupSingleProcess(entry.pid)
		if ok {
			if gotNS > 0 && gotNS != entry.startTimeNS {
				return false
			}
			if entry.startToken != "" && gotToken != "" && gotToken != entry.startToken {
				return false
			}
		}
	}
	return true
}

type processTokenIdentity struct {
	pid        int
	startToken string
}

type attributedProcess struct {
	raw                rawOSProcess
	category           string
	role               string
	tier               int
	ownershipSource    colproc.OwnershipSource
	operationID        string
	agentID            string
	workitemID         string
	runtimeType        string
	isOrphan           bool
	isForeignDaemon    bool
	isResident         bool
	settlingGrace      bool
	canKill            bool
	killScope          string
	ancestorPIDs       []int
	ancestorIdentities []processTokenIdentity
}

// Snapshot performs an on-demand 4-tier LingerX process attribution pass.
func (s *Service) Snapshot() (ResourceSnapshot, error) {
	return s.SnapshotWithExtraPIDs(nil)
}

// SnapshotWithExtraPIDs performs an on-demand attribution pass and additionally
// returns live memory and CPU usage for requested same-UID PIDs (such as local
// core services) from the exact same OS scan without extra forks.
func (s *Service) SnapshotWithExtraPIDs(extraPIDs []int) (ResourceSnapshot, error) {
	now := s.now()
	host := s.collectHostMetrics()
	policy := s.GetPolicy()

	rawProcs, err := s.deps.ScanHostProcesses()
	if err != nil {
		return ResourceSnapshot{}, err
	}

	byPID := make(map[int]rawOSProcess, len(rawProcs))
	for _, p := range rawProcs {
		byPID[p.PID] = p
	}

	attributed, activeOps := s.attributeProcesses(rawProcs, now)

	// Build verified same-UID service descendant trees for supervisor-managed
	// local core services requested via ?extra_pids= (excluding the daemon, its
	// ancestors, and any PID already attributed to daemon/operations/residents).
	extraTrees := collectExtraServiceTrees(extraPIDs, rawProcs, byPID, attributed, s.deps.DaemonPID)

	// Build unified CPU sample map covering both attributed nodes and verified
	// extra core service tree members so delta CPU% is tracked cleanly across snapshots.
	cpuTargets := make(map[int]rawOSProcess, len(attributed)+len(extraPIDs)*2)
	for pid, ap := range attributed {
		cpuTargets[pid] = ap.raw
	}
	for _, members := range extraTrees {
		for _, member := range members {
			cpuTargets[member.PID] = member
		}
	}
	cpuByPID := s.computeCPUPercentRaw(cpuTargets, now, host.CPUCores)

	roots, flatNodes := s.buildProcessTree(attributed, cpuByPID, now)
	models := []LoadedModel{}
	if s.deps.LoadedModels != nil {
		if loaded := s.deps.LoadedModels(); loaded != nil {
			models = loaded
		}
	}
	tasks := buildTaskSummaries(activeOps, flatNodes, host.BackpressureActive)
	summary, groups := computeSummaryAndGroups(flatNodes, models, activeOps)

	var extraMetrics map[string]PIDMetric
	if len(extraTrees) > 0 {
		nowNS := now.UnixNano()
		extraMetrics = make(map[string]PIDMetric, len(extraTrees))
		for rootPID, members := range extraTrees {
			root := byPID[rootPID]
			var totalMem int64
			var totalCPU float64
			for _, member := range members {
				totalMem += max(member.MemoryBytes, 0)
				totalCPU += cpuByPID[member.PID]
			}
			elapsedMs := int64(0)
			if root.StartTimeNS > 0 && nowNS > root.StartTimeNS {
				elapsedMs = (nowNS - root.StartTimeNS) / int64(time.Millisecond)
			}
			extraMetrics[strconv.Itoa(rootPID)] = PIDMetric{
				PID:         rootPID,
				StartTimeNS: root.StartTimeNS,
				MemoryBytes: totalMem,
				CPUPct:      math.Round(totalCPU*10) / 10,
				ElapsedMs:   elapsedMs,
			}
		}
	}

	s.syncKnownOrphansFromAttributed(attributed, now)

	return ResourceSnapshot{
		SampledAtMs:     now.UnixMilli(),
		Host:            host,
		Summary:         summary,
		Groups:          groups,
		Tasks:           tasks,
		Models:          models,
		Processes:       roots,
		Policy:          policy,
		ExtraPIDMetrics: extraMetrics,
	}, nil
}

func (s *Service) syncKnownOrphansFromAttributed(attributed map[int]*attributedProcess, now time.Time) {
	liveResPIDs := s.liveResidentPIDSet()
	s.stateMu.Lock()
	next := make(map[int]trackedOrphan)
	for pid, ap := range attributed {
		if ap.isOrphan && ap.canKill && !ap.isForeignDaemon && !ap.isResident && colproc.IsKillableOwnership(ap.ownershipSource) {
			next[pid] = trackedOrphan{
				pid:         pid,
				startTimeNS: ap.raw.StartTimeNS,
				startToken:  ap.raw.StartToken,
				operationID: ap.operationID,
				memoryBytes: ap.raw.MemoryBytes,
				observedAt:  now,
			}
		}
	}
	// Preserve lifecycle-reported leftovers that are temporarily suppressed only
	// by the 5-second post-operation settlement grace window until they exit or
	// pass post-grace verification.
	for pid, prev := range s.knownOrphans {
		if _, already := next[pid]; already {
			continue
		}
		if liveResPIDs[pid] {
			continue
		}
		if ap, seen := attributed[pid]; seen {
			if ap.settlingGrace &&
				!ap.isForeignDaemon &&
				!ap.isResident &&
				ap.raw.StartTimeNS == prev.startTimeNS &&
				(prev.startToken == "" || ap.raw.StartToken == "" || prev.startToken == ap.raw.StartToken) {
				preserved := prev
				preserved.memoryBytes = ap.raw.MemoryBytes
				next[pid] = preserved
			}
			continue
		}
		// Single full-scan miss: retain prev (with its StartToken intact) unless
		// positively confirmed exited (ProbeExited or PID reused with different
		// StartTimeNS/StartToken).
		if s.verifyTrackedOrphanAlive(prev) {
			next[pid] = prev
		}
	}
	s.knownOrphans = next
	s.recomputeOrphanCacheLocked()
	s.stateMu.Unlock()
}

type liveResidentIndex struct {
	byPID            map[int]LiveResident
	byLineageOp      map[string][]LiveResident
	activeHomes      []string
	parkedHomes      []string
	activeByHome     map[string]LiveResident
	parkedByHome     map[string]LiveResident
	allLiveResidents []LiveResident
}

func buildLiveResidentIndex(residents []LiveResident) liveResidentIndex {
	idx := liveResidentIndex{
		byPID:            make(map[int]LiveResident, len(residents)),
		byLineageOp:      make(map[string][]LiveResident),
		activeByHome:     make(map[string]LiveResident),
		parkedByHome:     make(map[string]LiveResident),
		allLiveResidents: residents,
	}
	for _, r := range residents {
		if r.PID > 1 {
			idx.byPID[r.PID] = r
		}
		if r.LineageOpID != "" {
			idx.byLineageOp[r.LineageOpID] = append(idx.byLineageOp[r.LineageOpID], r)
		}
		if r.RuntimeHome != "" {
			clean := filepath.Clean(r.RuntimeHome)
			if r.Parked {
				idx.parkedHomes = append(idx.parkedHomes, clean)
				idx.parkedByHome[clean] = r
			} else {
				idx.activeHomes = append(idx.activeHomes, clean)
				idx.activeByHome[clean] = r
			}
		}
	}
	return idx
}

func (idx liveResidentIndex) matchProcess(p rawOSProcess, opID string) (LiveResident, bool) {
	if r, ok := idx.byPID[p.PID]; ok {
		return r, true
	}
	if opID != "" {
		if list := idx.byLineageOp[opID]; len(list) > 0 {
			// Prefer an actively leased (non-parked) resident if any shares this lineage op.
			for _, r := range list {
				if !r.Parked {
					return r, true
				}
			}
			return list[0], true
		}
	}
	for _, home := range idx.activeHomes {
		if targetsDirectory(p, home) {
			return idx.activeByHome[home], true
		}
	}
	for _, home := range idx.parkedHomes {
		if targetsDirectory(p, home) {
			return idx.parkedByHome[home], true
		}
	}
	return LiveResident{}, false
}

func (s *Service) isForeignDaemonAlive(ownerPID int, byPID map[int]rawOSProcess) bool {
	// Conservatively treat missing/invalid owner PID on a foreign daemon tag as
	// alive so incomplete enumeration or metadata loss never causes hot-update
	// sibling processes to be reaped.
	if ownerPID <= 1 {
		return true
	}
	if _, ok := byPID[ownerPID]; ok {
		return true
	}
	if s.deps.IsPIDAlive != nil {
		return s.deps.IsPIDAlive(ownerPID)
	}
	return true
}

func (s *Service) attributeProcesses(rawProcs []rawOSProcess, now time.Time) (map[int]*attributedProcess, map[string]ActiveOperation) {
	byPID := make(map[int]rawOSProcess, len(rawProcs))
	for _, p := range rawProcs {
		byPID[p.PID] = p
	}
	selfPID := s.deps.DaemonPID
	currentInstance := s.deps.DaemonInstanceID
	ancestors := collectAncestors(selfPID, byPID)

	otherLiveDaemons := make(map[int]bool)
	for _, p := range rawProcs {
		if p.PID != selfPID && isDaemonProcess(p) {
			otherLiveDaemons[p.PID] = true
		}
	}

	trackedList, activeList := s.snapshotTrackedLineageAndActiveOps()
	trackedByIdentity := make(map[processTokenIdentity][]colproc.TrackedLineageEntry)
	for _, entry := range trackedList {
		if entry.PID > 1 && entry.StartToken != "" {
			key := processTokenIdentity{pid: entry.PID, startToken: entry.StartToken}
			trackedByIdentity[key] = append(trackedByIdentity[key], entry)
		}
	}

	activeOps := make(map[string]ActiveOperation, len(activeList))
	for _, op := range activeList {
		if op.OperationID != "" {
			activeOps[op.OperationID] = op
		}
	}
	resIdx := buildLiveResidentIndex(s.collectLiveResidents())
	selectPreferredTrackedEntry := func(pid int, startToken string) (colproc.TrackedLineageEntry, bool) {
		if startToken == "" {
			return colproc.TrackedLineageEntry{}, false
		}
		entries := trackedByIdentity[processTokenIdentity{pid: pid, startToken: startToken}]
		if len(entries) == 0 {
			return colproc.TrackedLineageEntry{}, false
		}
		best := entries[0]
		bestRank := -1
		for _, entry := range entries {
			var rank int
			isForeign := entry.DaemonInstance != "" && currentInstance != "" && entry.DaemonInstance != currentInstance
			switch {
			case entry.DaemonPID <= 1:
				rank = 4
			case isForeign && entry.DaemonPID != selfPID && s.isForeignDaemonAlive(entry.DaemonPID, byPID):
				rank = 4
			case !isForeign && entry.DaemonPID != selfPID && s.isForeignDaemonAlive(entry.DaemonPID, byPID):
				rank = 4
			case entry.OperationID != "" && activeOps[entry.OperationID].OperationID != "":
				rank = 3
			case entry.OperationID != "" && s.deps.IsRecentlyFinishedOp != nil && s.deps.IsRecentlyFinishedOp(entry.OperationID, now, orphanSettlementGrace):
				rank = 2
			default:
				rank = 1
			}
			if rank > bestRank {
				best = entry
				bestRank = rank
			}
		}
		return best, true
	}

	taskWorkspacesRoot := ""
	runtimeHomesRoot := ""
	localModelsRoot := ""
	if strings.TrimSpace(s.deps.StateDirectory) != "" {
		taskWorkspacesRoot = filepath.Join(s.deps.StateDirectory, "task-workspaces")
		runtimeHomesRoot = filepath.Join(s.deps.StateDirectory, "runtime-homes")
		localModelsRoot = filepath.Join(s.deps.StateDirectory, "local-models")
	}

	attributed := make(map[int]*attributedProcess)

	// Daemon core self node (never killable via process tree kill).
	if selfProc, ok := byPID[selfPID]; ok {
		attributed[selfPID] = &attributedProcess{
			raw:             selfProc,
			category:        CategoryCoreEngine,
			role:            RoleCore,
			tier:            1,
			ownershipSource: colproc.OwnershipDaemonDescendant,
			canKill:         false,
			killScope:       KillScopeNone,
		}
	}

	classifyResident := func(p rawOSProcess, res LiveResident, fallbackWorkitem string) *attributedProcess {
		ap := &attributedProcess{
			raw:             p,
			tier:            1,
			ownershipSource: colproc.OwnershipNativeLease,
			agentID:         res.AgentID,
			workitemID:      fallbackWorkitem,
			runtimeType:     res.Provider,
			isResident:      true,
		}
		if !res.Parked {
			// Active reused resident: attribute to its current consumer operation
			// (never orphan, never directly killable via tree kill/reap_orphans).
			ap.category = CategoryActiveTasks
			ap.role = classifyProcessRole(p, CategoryActiveTasks)
			ap.isOrphan = false
			ap.canKill = false
			consumerOp := strings.TrimSpace(res.ConsumerOpID)
			if consumerOp != "" {
				ap.operationID = consumerOp
				if op, ok := activeOps[consumerOp]; ok {
					if ap.agentID == "" {
						ap.agentID = op.AgentID
					}
					if op.RuntimeType != "" {
						ap.runtimeType = op.RuntimeType
					}
					ap.killScope = KillScopeOperation
				} else {
					ap.killScope = KillScopeNone
				}
			} else {
				ap.killScope = KillScopeNone
			}
			return ap
		}
		// Parked residents MUST NEVER be signaled via terminate_tree/kill_tree:
		// a concurrent Operation can take() the parked resident between validation
		// and signaling. All resident eviction goes through residentTable locking.
		ap.category = CategoryParkedResidents
		ap.role = RoleResident
		ap.operationID = res.LineageOpID
		ap.isOrphan = false
		ap.canKill = false
		ap.killScope = KillScopeNone
		return ap
	}

	// Tier 0: Exact PID match (and verified descendants) against live provider
	// resident leases (covers both parked and actively reused residents even if
	// envp is stripped or holds an earlier operation's LINGERX_OP_ID).
	for _, p := range rawProcs {
		if p.PID <= 1 || p.PID == selfPID || ancestors[p.PID] || isDaemonProcess(p) {
			continue
		}
		if res, ok := resIdx.byPID[p.PID]; ok {
			workitemID := envVal(p, colproc.EnvWorkitemID)
			if workitemID == "" {
				workitemID = colproc.ExtractWorkitemID(p.CWD, envVal(p, "PWD"))
			}
			attributed[p.PID] = classifyResident(p, res, workitemID)
		} else if res, okAnc := matchResidentAncestor(p.PID, byPID, resIdx); okAnc {
			workitemID := envVal(p, colproc.EnvWorkitemID)
			if workitemID == "" {
				workitemID = colproc.ExtractWorkitemID(p.CWD, envVal(p, "PWD"))
			}
			attributed[p.PID] = classifyResident(p, res, workitemID)
		}
	}

	// Tier 1: Deterministic LINGERX_MANAGED=1 lineage environment tags.
	for _, p := range rawProcs {
		if p.PID <= 1 || p.PID == selfPID || ancestors[p.PID] || isDaemonProcess(p) {
			continue
		}
		if _, already := attributed[p.PID]; already {
			continue
		}
		if !isEnvManaged(p) {
			continue
		}
		ownerInst := envVal(p, colproc.EnvDaemonInstance)
		ownerPID, _ := strconv.Atoi(envVal(p, colproc.EnvDaemonPID))
		opID := envVal(p, colproc.EnvOperationID)
		agentID := envVal(p, colproc.EnvAgentID)
		workitemID := envVal(p, colproc.EnvWorkitemID)
		if workitemID == "" {
			workitemID = colproc.ExtractWorkitemID(p.CWD, envVal(p, "PWD"))
		}

		// Foreign daemon instance ownership (L1 keep-alive hot update safety).
		if ownerInst != "" && currentInstance != "" && ownerInst != currentInstance {
			ap := &attributedProcess{
				raw:             p,
				tier:            1,
				ownershipSource: colproc.OwnershipManagedEnv,
				operationID:     opID,
				agentID:         agentID,
				workitemID:      workitemID,
			}
			if ownerPID != selfPID && s.isForeignDaemonAlive(ownerPID, byPID) {
				ap.category = CategoryCoreEngine
				ap.role = RoleHelper
				ap.isForeignDaemon = true
				ap.isOrphan = false
				ap.canKill = false
				ap.killScope = KillScopeNone
				attributed[p.PID] = ap
				continue
			}
			ap.category = CategoryOrphans
			ap.role = RoleOrphan
			ap.isOrphan = true
			ap.canKill = true
			ap.killScope = KillScopeTree
			attributed[p.PID] = ap
			continue
		}

		if ownerPID > 1 && ownerPID != selfPID {
			if s.isForeignDaemonAlive(ownerPID, byPID) {
				attributed[p.PID] = &attributedProcess{
					raw:             p,
					category:        CategoryCoreEngine,
					role:            RoleHelper,
					tier:            1,
					ownershipSource: colproc.OwnershipManagedEnv,
					operationID:     opID,
					agentID:         agentID,
					workitemID:      workitemID,
					isForeignDaemon: true,
					isOrphan:        false,
					canKill:         false,
					killScope:       KillScopeNone,
				}
				continue
			}
			attributed[p.PID] = &attributedProcess{
				raw:             p,
				category:        CategoryOrphans,
				role:            RoleOrphan,
				tier:            1,
				ownershipSource: colproc.OwnershipManagedEnv,
				operationID:     opID,
				agentID:         agentID,
				workitemID:      workitemID,
				isOrphan:        true,
				canKill:         true,
				killScope:       KillScopeTree,
			}
			continue
		}

		// Missing/unreadable ownerPID: conservatively skip/protect unless
		// verifiable as a direct descendant of the current daemon.
		if ownerPID <= 1 && !isDescendantOf(p.PID, selfPID, byPID) {
			attributed[p.PID] = &attributedProcess{
				raw:             p,
				category:        CategoryCoreEngine,
				role:            RoleHelper,
				tier:            1,
				ownershipSource: colproc.OwnershipManagedEnv,
				operationID:     opID,
				agentID:         agentID,
				workitemID:      workitemID,
				isForeignDaemon: true,
				isOrphan:        false,
				canKill:         false,
				killScope:       KillScopeNone,
			}
			continue
		}

		// Protect any process belonging to a live (parked OR actively reused)
		// resident BEFORE checking whether its launch-time LINGERX_OP_ID ended.
		if res, ok := resIdx.matchProcess(p, opID); ok {
			ap := classifyResident(p, res, workitemID)
			if ap.agentID == "" {
				ap.agentID = agentID
			}
			attributed[p.PID] = ap
			continue
		}

		// Protect a process whose verified (PID, StartToken) is actively tracked
		// under another live or settling operation in the lineage registry, even
		// if its launch-time LINGERX_OP_ID still names an ended operation.
		if trackedEntry, okTracked := selectPreferredTrackedEntry(p.PID, p.StartToken); okTracked && trackedEntry.OperationID != "" && trackedEntry.OperationID != opID {
			if activeOp, isActive := activeOps[trackedEntry.OperationID]; isActive {
				attributed[p.PID] = &attributedProcess{
					raw:             p,
					category:        CategoryActiveTasks,
					role:            classifyProcessRole(p, CategoryActiveTasks),
					tier:            1,
					ownershipSource: colproc.OwnershipNativeLease,
					operationID:     trackedEntry.OperationID,
					agentID:         activeOp.AgentID,
					workitemID:      workitemID,
					runtimeType:     activeOp.RuntimeType,
					isOrphan:        false,
					canKill:         false,
					killScope:       KillScopeOperation,
				}
				continue
			}
			if s.deps.IsRecentlyFinishedOp != nil && s.deps.IsRecentlyFinishedOp(trackedEntry.OperationID, now, orphanSettlementGrace) {
				attributed[p.PID] = &attributedProcess{
					raw:             p,
					category:        CategoryActiveTasks,
					role:            classifyProcessRole(p, CategoryActiveTasks),
					tier:            1,
					ownershipSource: colproc.OwnershipNativeLease,
					operationID:     trackedEntry.OperationID,
					workitemID:      workitemID,
					isOrphan:        false,
					settlingGrace:   true,
					canKill:         false,
					killScope:       KillScopeNone,
				}
				continue
			}
		}

		ap := &attributedProcess{
			raw:             p,
			tier:            1,
			ownershipSource: colproc.OwnershipManagedEnv,
			operationID:     opID,
			agentID:         agentID,
			workitemID:      workitemID,
		}
		if op, ok := activeOps[opID]; ok {
			if ap.agentID == "" {
				ap.agentID = op.AgentID
			}
			ap.runtimeType = op.RuntimeType
		}

		if opID != "" {
			if _, active := activeOps[opID]; active {
				ap.category = CategoryActiveTasks
				ap.role = classifyProcessRole(p, CategoryActiveTasks)
				ap.isOrphan = false
				// Active operations are stopped gracefully via stop_operation rather
				// than bypassing runner lifecycle with raw tree signals.
				ap.canKill = false
				ap.killScope = KillScopeOperation
			} else if s.deps.IsRecentlyFinishedOp != nil && s.deps.IsRecentlyFinishedOp(opID, now, orphanSettlementGrace) {
				ap.category = CategoryActiveTasks
				ap.role = classifyProcessRole(p, CategoryActiveTasks)
				ap.isOrphan = false
				ap.settlingGrace = true
				ap.canKill = false
				ap.killScope = KillScopeNone
			} else {
				ap.category = CategoryOrphans
				ap.role = RoleOrphan
				ap.isOrphan = true
				ap.canKill = true
				ap.killScope = KillScopeTree
			}
		} else {
			ap.category = classifyManagedCategory(p, localModelsRoot)
			ap.role = classifyProcessRole(p, ap.category)
			ap.canKill = ap.category != CategoryCoreEngine && !p.EnvReadFailed
			if ap.canKill {
				ap.killScope = KillScopeTree
			} else {
				ap.killScope = KillScopeNone
			}
		}
		attributed[p.PID] = ap
	}

	// Tier 1b: Persisted lineage registry entries (verified PID+StartToken) for
	// SIP-stripped system binaries spawned by LingerX.
	for _, p := range rawProcs {
		if p.PID <= 1 || p.PID == selfPID || ancestors[p.PID] || isDaemonProcess(p) {
			continue
		}
		if _, already := attributed[p.PID]; already {
			continue
		}
		entry, ok := selectPreferredTrackedEntry(p.PID, p.StartToken)
		if !ok {
			continue
		}
		workitemID := colproc.ExtractWorkitemID(p.CWD, envVal(p, "PWD"))
		if res, okRes := resIdx.matchProcess(p, entry.OperationID); okRes {
			attributed[p.PID] = classifyResident(p, res, workitemID)
			continue
		}
		if liveEnvOp := envVal(p, colproc.EnvOperationID); liveEnvOp != "" {
			if op, active := activeOps[liveEnvOp]; active {
				attributed[p.PID] = &attributedProcess{
					raw:             p,
					category:        CategoryActiveTasks,
					role:            classifyProcessRole(p, CategoryActiveTasks),
					tier:            1,
					ownershipSource: colproc.OwnershipNativeLease,
					operationID:     liveEnvOp,
					agentID:         op.AgentID,
					workitemID:      workitemID,
					runtimeType:     op.RuntimeType,
					isOrphan:        false,
					canKill:         false,
					killScope:       KillScopeOperation,
				}
				continue
			}
			if s.deps.IsRecentlyFinishedOp != nil && s.deps.IsRecentlyFinishedOp(liveEnvOp, now, orphanSettlementGrace) {
				attributed[p.PID] = &attributedProcess{
					raw:             p,
					category:        CategoryActiveTasks,
					role:            classifyProcessRole(p, CategoryActiveTasks),
					tier:            1,
					ownershipSource: colproc.OwnershipNativeLease,
					operationID:     liveEnvOp,
					workitemID:      workitemID,
					isOrphan:        false,
					settlingGrace:   true,
					canKill:         false,
					killScope:       KillScopeNone,
				}
				continue
			}
			if entry.OperationID != "" && liveEnvOp != entry.OperationID {
				attributed[p.PID] = &attributedProcess{
					raw:             p,
					category:        CategoryCoreEngine,
					role:            RoleHelper,
					tier:            1,
					ownershipSource: colproc.OwnershipNativeLease,
					operationID:     liveEnvOp,
					workitemID:      workitemID,
					isOrphan:        false,
					canKill:         false,
					killScope:       KillScopeNone,
				}
				continue
			}
		}
		isForeign := entry.DaemonInstance != "" && currentInstance != "" && entry.DaemonInstance != currentInstance
		if isForeign {
			if entry.DaemonPID != selfPID && s.isForeignDaemonAlive(entry.DaemonPID, byPID) {
				attributed[p.PID] = &attributedProcess{
					raw:             p,
					category:        CategoryCoreEngine,
					role:            RoleHelper,
					tier:            1,
					ownershipSource: colproc.OwnershipNativeLease,
					operationID:     entry.OperationID,
					workitemID:      workitemID,
					isForeignDaemon: true,
					isOrphan:        false,
					canKill:         false,
					killScope:       KillScopeNone,
				}
				continue
			}
			attributed[p.PID] = &attributedProcess{
				raw:             p,
				category:        CategoryOrphans,
				role:            RoleOrphan,
				tier:            1,
				ownershipSource: colproc.OwnershipNativeLease,
				operationID:     entry.OperationID,
				workitemID:      workitemID,
				isOrphan:        true,
				canKill:         true,
				killScope:       KillScopeTree,
			}
			continue
		}
		if entry.DaemonPID <= 1 && !isDescendantOf(p.PID, selfPID, byPID) {
			attributed[p.PID] = &attributedProcess{
				raw:             p,
				category:        CategoryCoreEngine,
				role:            RoleHelper,
				tier:            1,
				ownershipSource: colproc.OwnershipNativeLease,
				operationID:     entry.OperationID,
				workitemID:      workitemID,
				isForeignDaemon: true,
				isOrphan:        false,
				canKill:         false,
				killScope:       KillScopeNone,
			}
			continue
		}
		if entry.OperationID != "" {
			if op, active := activeOps[entry.OperationID]; active {
				attributed[p.PID] = &attributedProcess{
					raw:             p,
					category:        CategoryActiveTasks,
					role:            classifyProcessRole(p, CategoryActiveTasks),
					tier:            1,
					ownershipSource: colproc.OwnershipNativeLease,
					operationID:     entry.OperationID,
					agentID:         op.AgentID,
					workitemID:      workitemID,
					runtimeType:     op.RuntimeType,
					isOrphan:        false,
					canKill:         false,
					killScope:       KillScopeOperation,
				}
				continue
			}
			if s.deps.IsRecentlyFinishedOp != nil && s.deps.IsRecentlyFinishedOp(entry.OperationID, now, orphanSettlementGrace) {
				attributed[p.PID] = &attributedProcess{
					raw:             p,
					category:        CategoryActiveTasks,
					role:            classifyProcessRole(p, CategoryActiveTasks),
					tier:            1,
					ownershipSource: colproc.OwnershipNativeLease,
					operationID:     entry.OperationID,
					workitemID:      workitemID,
					isOrphan:        false,
					settlingGrace:   true,
					canKill:         false,
					killScope:       KillScopeNone,
				}
				continue
			}
		}
		attributed[p.PID] = &attributedProcess{
			raw:             p,
			category:        CategoryOrphans,
			role:            RoleOrphan,
			tier:            1,
			ownershipSource: colproc.OwnershipNativeLease,
			operationID:     entry.OperationID,
			workitemID:      workitemID,
			isOrphan:        true,
			canKill:         true,
			killScope:       KillScopeTree,
		}
	}

	// Direct children of current daemon that lack LINGERX_MANAGED=1 (local model servers, voice engines, MCP helpers).
	for _, p := range rawProcs {
		if p.PID <= 1 || p.PID == selfPID || ancestors[p.PID] || isDaemonProcess(p) {
			continue
		}
		if _, ok := attributed[p.PID]; ok {
			continue
		}
		if p.PPID == selfPID {
			if res, okRes := resIdx.matchProcess(p, ""); okRes {
				attributed[p.PID] = classifyResident(p, res, colproc.ExtractWorkitemID(p.CWD, envVal(p, "PWD")))
				continue
			}
			cat := classifyManagedCategory(p, localModelsRoot)
			canKill := cat != CategoryCoreEngine && !p.EnvReadFailed && envVal(p, colproc.EnvOperationID) == ""
			scope := KillScopeNone
			if canKill {
				scope = KillScopeTree
			}
			attributed[p.PID] = &attributedProcess{
				raw:             p,
				category:        cat,
				role:            classifyProcessRole(p, cat),
				tier:            2,
				ownershipSource: colproc.OwnershipDaemonDescendant,
				canKill:         canKill,
				killScope:       scope,
			}
		}
	}

	// Tier 2a: Verifiable PPID transitive closure ONLY (preserves killable
	// ownership only along verified parent-child chains).
	expandPPIDClosure(rawProcs, attributed, selfPID, ancestors)

	// Tier 2b: Display-only PGID association hint (STRICTLY non-killable,
	// never orphan, never auto-reaped).
	ownPGID := 0
	if selfProc, ok := byPID[selfPID]; ok {
		ownPGID = selfProc.PGID
	}
	attachPGIDDisplayHints(rawProcs, attributed, selfPID, ownPGID, ancestors)

	// Tier 3: Display-only path correlation hints for PPID == 1 processes inside
	// task-workspaces or runtime-homes that lack explicit LingerX ownership.
	// STRICTLY can_kill=false, is_orphan=false, kill_scope=none so user editors
	// or terminals opened inside a worktree are NEVER marked killable or reaped.
	if taskWorkspacesRoot != "" || runtimeHomesRoot != "" {
		for _, p := range rawProcs {
			if p.PID <= 1 || p.PID == selfPID || ancestors[p.PID] || isDaemonProcess(p) {
				continue
			}
			if _, ok := attributed[p.PID]; ok {
				continue
			}
			if p.PPID != 1 {
				continue
			}
			inWorktree := taskWorkspacesRoot != "" && targetsWorkitemWorktree(p, taskWorkspacesRoot)
			inRuntimeHome := runtimeHomesRoot != "" && targetsDirectory(p, runtimeHomesRoot)
			if !inWorktree && !inRuntimeHome {
				continue
			}
			if len(otherLiveDaemons) > 0 {
				continue
			}
			attributed[p.PID] = &attributedProcess{
				raw:             p,
				category:        CategoryCoreEngine,
				role:            RoleHelper,
				tier:            3,
				ownershipSource: colproc.OwnershipPathHint,
				workitemID:      colproc.ExtractWorkitemID(p.CWD, envVal(p, "PWD")),
				isOrphan:        false,
				canKill:         false,
				killScope:       KillScopeNone,
			}
		}
	}

	// Final hard invariants:
	// 1. Display-only hints can NEVER be killable or orphans.
	// 2. Live resident subtrees (parked or active) can NEVER be tree-killed or
	//    reaped as orphans (eviction goes strictly through residentTable locking).
	// 3. Descendants of active or settling operations can NEVER be tree-killed
	//    or reaped as orphans even when their own env is stripped or stale.
	for pid, ap := range attributed {
		ap.ancestorPIDs = collectAncestorSlice(pid, byPID)
		if len(ap.ancestorPIDs) > 0 {
			ids := make([]processTokenIdentity, 0, len(ap.ancestorPIDs))
			for _, ancPID := range ap.ancestorPIDs {
				if ancRaw, okAnc := byPID[ancPID]; okAnc {
					ids = append(ids, processTokenIdentity{pid: ancPID, startToken: ancRaw.StartToken})
				} else {
					ids = append(ids, processTokenIdentity{pid: ancPID})
				}
			}
			ap.ancestorIdentities = ids
		}
		if !colproc.IsKillableOwnership(ap.ownershipSource) {
			ap.canKill = false
			ap.killScope = KillScopeNone
			ap.isOrphan = false
		}
		if ap.isResident || ap.category == CategoryParkedResidents {
			ap.isResident = true
			ap.canKill = false
			ap.isOrphan = false
			if ap.killScope != KillScopeOperation {
				ap.killScope = KillScopeNone
			}
		}
		for _, ancPID := range ap.ancestorPIDs {
			ancAP, okAnc := attributed[ancPID]
			if !okAnc {
				continue
			}
			if ancAP.operationID != "" {
				if _, isActive := activeOps[ancAP.operationID]; isActive {
					ap.canKill = false
					ap.isOrphan = false
					if ap.killScope != KillScopeOperation {
						ap.killScope = KillScopeNone
					}
					break
				}
			}
			if ancAP.settlingGrace {
				ap.canKill = false
				ap.isOrphan = false
				ap.settlingGrace = true
				if ap.killScope != KillScopeOperation {
					ap.killScope = KillScopeNone
				}
				break
			}
		}
	}

	return attributed, activeOps
}

func expandPPIDClosure(rawProcs []rawOSProcess, attributed map[int]*attributedProcess, selfPID int, ancestors map[int]bool) {
	for {
		added := false
		for _, p := range rawProcs {
			if p.PID <= 1 || p.PID == selfPID || ancestors[p.PID] || isDaemonProcess(p) {
				continue
			}
			if _, exists := attributed[p.PID]; exists {
				continue
			}
			parent, ok := attributed[p.PPID]
			if !ok || parent.raw.PID == selfPID {
				continue
			}
			// Fail closed: never derive killable or orphan attribution from PPID
			// ancestry for a process whose environment read failed (EnvReadFailed=true)
			// or whose parsed LINGERX_OP_ID belongs to a different operation.
			if p.EnvReadFailed {
				continue
			}
			if liveOp := envVal(p, colproc.EnvOperationID); liveOp != "" && liveOp != parent.operationID {
				continue
			}
			ownership := parent.ownershipSource
			if colproc.IsKillableOwnership(ownership) {
				ownership = colproc.OwnershipDaemonDescendant
			}
			canKill := parent.canKill && !parent.isForeignDaemon && !parent.isResident && colproc.IsKillableOwnership(ownership)
			scope := parent.killScope
			if !canKill && scope != KillScopeOperation {
				scope = KillScopeNone
			}
			attributed[p.PID] = &attributedProcess{
				raw:             p,
				category:        parent.category,
				role:            classifyProcessRole(p, parent.category),
				tier:            2,
				ownershipSource: ownership,
				operationID:     parent.operationID,
				agentID:         parent.agentID,
				workitemID:      parent.workitemID,
				runtimeType:     parent.runtimeType,
				isOrphan:        parent.isOrphan && !parent.isResident && colproc.IsKillableOwnership(ownership),
				isForeignDaemon: parent.isForeignDaemon,
				isResident:      parent.isResident,
				settlingGrace:   parent.settlingGrace,
				canKill:         canKill,
				killScope:       scope,
			}
			added = true
		}
		if !added {
			return
		}
	}
}

func attachPGIDDisplayHints(rawProcs []rawOSProcess, attributed map[int]*attributedProcess, selfPID, ownPGID int, ancestors map[int]bool) {
	pgidOwner := make(map[int]*attributedProcess)
	for _, ap := range attributed {
		if ap.raw.PID == selfPID || ap.isForeignDaemon || !colproc.IsKillableOwnership(ap.ownershipSource) {
			continue
		}
		if ap.raw.PGID > 1 && ap.raw.PGID != ownPGID {
			if _, exists := pgidOwner[ap.raw.PGID]; !exists {
				pgidOwner[ap.raw.PGID] = ap
			}
		}
	}
	if len(pgidOwner) == 0 {
		return
	}
	for _, p := range rawProcs {
		if p.PID <= 1 || p.PID == selfPID || ancestors[p.PID] || isDaemonProcess(p) {
			continue
		}
		if _, exists := attributed[p.PID]; exists {
			continue
		}
		if p.PGID <= 1 || p.PGID == ownPGID {
			continue
		}
		owner, ok := pgidOwner[p.PGID]
		if !ok {
			continue
		}
		attributed[p.PID] = &attributedProcess{
			raw:             p,
			category:        owner.category,
			role:            RoleHelper,
			tier:            2,
			ownershipSource: colproc.OwnershipPGIDHint,
			operationID:     owner.operationID,
			agentID:         owner.agentID,
			workitemID:      owner.workitemID,
			runtimeType:     owner.runtimeType,
			isOrphan:        false,
			isForeignDaemon: false,
			canKill:         false,
			killScope:       KillScopeNone,
		}
	}
}

func (s *Service) computeCPUPercentRaw(procs map[int]rawOSProcess, now time.Time, cpuCores int) map[int]float64 {
	s.stateMu.Lock()
	defer s.stateMu.Unlock()

	maxPct := float64(max(cpuCores, 1)) * 100.0
	out := make(map[int]float64, len(procs))
	nextPrev := make(map[cpuSampleKey]cpuSamplePoint, len(procs))

	for pid, raw := range procs {
		key := cpuSampleKey{pid: pid, startTimeNS: raw.StartTimeNS}
		cur := cpuSamplePoint{cpuNS: raw.CPUTimeNS, sampledAt: now}
		nextPrev[key] = cur
		prev, ok := s.prevCPU[key]
		if !ok || !now.After(prev.sampledAt) || cur.cpuNS < prev.cpuNS {
			out[pid] = 0
			continue
		}
		wallNS := float64(now.Sub(prev.sampledAt).Nanoseconds())
		if wallNS <= 0 {
			out[pid] = 0
			continue
		}
		pct := (float64(cur.cpuNS-prev.cpuNS) / wallNS) * 100.0
		if pct > maxPct {
			pct = maxPct
		}
		out[pid] = math.Round(pct*10) / 10
	}
	s.prevCPU = nextPrev
	return out
}
