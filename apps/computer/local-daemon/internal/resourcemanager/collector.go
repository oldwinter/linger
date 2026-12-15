package resourcemanager

import (
	"math"
	"os"
	"path/filepath"
	"runtime"
	"sort"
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
	pid         int
	startTimeNS int64
	memoryBytes int64
	observedAt  time.Time
}

// Service owns Resource Manager sampling, attribution, policy, and safe actions.
type Service struct {
	deps Dependencies

	policyMu        sync.RWMutex
	policy          ResourcePolicy
	policyPersisted bool

	stateMu         sync.Mutex
	prevCPU         map[cpuSampleKey]cpuSamplePoint
	knownOrphans    map[int]trackedOrphan
	lastOrphanCount int
	lastOrphanBytes int64
	homeDir         string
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
	if deps.ReapStaleOrphans == nil {
		deps.ReapStaleOrphans = colproc.ReapStaleOrphans
	}
	if deps.TrackedLineageEntries == nil && usingPlatformScanner {
		deps.TrackedLineageEntries = colproc.SnapshotTrackedLineageEntries
	}
	if deps.IsPIDAlive == nil {
		if usingPlatformScanner {
			deps.IsPIDAlive = isPIDAlivePlatform
		} else {
			deps.IsPIDAlive = func(int) bool { return false }
		}
	}
	if deps.VerifyProcessIdentity == nil {
		deps.VerifyProcessIdentity = verifyProcessIdentityPlatform
	}
	if deps.SignalProcess == nil {
		deps.SignalProcess = signalProcessPlatform
	}
	if deps.SignalVerifiedProcess == nil && usingPlatformScanner {
		deps.SignalVerifiedProcess = signalVerifiedProcessPlatform
	}
	if deps.SignalProcessGroup == nil {
		deps.SignalProcessGroup = signalProcessGroupPlatform
	}
	if deps.Now == nil {
		deps.Now = time.Now
	}

	homeDir, _ := os.UserHomeDir()
	svc := &Service{
		deps:         deps,
		prevCPU:      make(map[cpuSampleKey]cpuSamplePoint),
		knownOrphans: make(map[int]trackedOrphan),
		homeDir:      strings.TrimRight(homeDir, string(os.PathSeparator)),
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

// RecordOperationHygieneReport updates lightweight tracked orphan state when an
// operation finishes and leaves surviving processes behind, allowing /health to
// surface leftovers immediately without running full-host process scans.
func (s *Service) RecordOperationHygieneReport(_ string, report colproc.ReapReport) {
	if report.Remaining <= 0 {
		return
	}
	now := s.now()
	liveResPIDs := s.liveResidentPIDSet()

	s.stateMu.Lock()
	defer s.stateMu.Unlock()
	for _, surv := range report.Survivors {
		if surv.PID <= 1 || liveResPIDs[surv.PID] {
			continue
		}
		startNS, memBytes, ok := lookupSingleProcessBasicPlatform(surv.PID)
		if !ok {
			continue
		}
		s.knownOrphans[surv.PID] = trackedOrphan{
			pid:         surv.PID,
			startTimeNS: startNS,
			memoryBytes: memBytes,
			observedAt:  now,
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
		pid:         pid,
		startTimeNS: startTimeNS,
		memoryBytes: max(memoryBytes, 0),
		observedAt:  s.now(),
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
			if liveResPIDs[pid] || !s.deps.VerifyProcessIdentity(pid, entry.startTimeNS) {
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
	}
}

func (s *Service) collectHostMetrics() HostMetrics {
	snap := s.deps.SampleHostMemory()
	extras := s.deps.SampleHostExtras()
	policy := s.GetPolicy()

	pressure := "normal"
	if snap.HasPressure {
		switch snap.Pressure {
		case "normal", "warning", "critical":
			pressure = snap.Pressure
		}
	}
	const gib = float64(1 << 30)
	if policy.PressureStaggerEnabled {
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

type attributedProcess struct {
	raw             rawOSProcess
	category        string
	role            string
	tier            int
	ownershipSource colproc.OwnershipSource
	operationID     string
	agentID         string
	workitemID      string
	runtimeType     string
	isOrphan        bool
	isForeignDaemon bool
	canKill         bool
	killScope       string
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

	// Build unified CPU sample map covering both attributed nodes and requested
	// extra core service PIDs so delta CPU% is tracked cleanly across snapshots.
	cpuTargets := make(map[int]rawOSProcess, len(attributed)+len(extraPIDs))
	for pid, ap := range attributed {
		cpuTargets[pid] = ap.raw
	}
	for _, pid := range extraPIDs {
		if raw, ok := byPID[pid]; ok {
			cpuTargets[pid] = raw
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
	if len(extraPIDs) > 0 {
		nowNS := now.UnixNano()
		for _, pid := range extraPIDs {
			raw, ok := byPID[pid]
			if !ok {
				continue
			}
			if extraMetrics == nil {
				extraMetrics = make(map[string]PIDMetric, len(extraPIDs))
			}
			elapsedMs := int64(0)
			if raw.StartTimeNS > 0 && nowNS > raw.StartTimeNS {
				elapsedMs = (nowNS - raw.StartTimeNS) / int64(time.Millisecond)
			}
			extraMetrics[strconv.Itoa(pid)] = PIDMetric{
				PID:         pid,
				StartTimeNS: raw.StartTimeNS,
				MemoryBytes: raw.MemoryBytes,
				CPUPct:      cpuByPID[pid],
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
	s.stateMu.Lock()
	next := make(map[int]trackedOrphan)
	for pid, ap := range attributed {
		if ap.isOrphan && ap.canKill && !ap.isForeignDaemon && colproc.IsKillableOwnership(ap.ownershipSource) {
			next[pid] = trackedOrphan{
				pid:         pid,
				startTimeNS: ap.raw.StartTimeNS,
				memoryBytes: ap.raw.MemoryBytes,
				observedAt:  now,
			}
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

	activeOps := make(map[string]ActiveOperation)
	if s.deps.ActiveOperations != nil {
		for _, op := range s.deps.ActiveOperations() {
			if op.OperationID != "" {
				activeOps[op.OperationID] = op
			}
		}
	}
	resIdx := buildLiveResidentIndex(s.collectLiveResidents())

	trackedByPID := make(map[int]colproc.TrackedLineageEntry)
	if s.deps.TrackedLineageEntries != nil {
		for _, entry := range s.deps.TrackedLineageEntries() {
			if entry.PID > 1 && entry.StartToken != "" {
				trackedByPID[entry.PID] = entry
			}
		}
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
		ap.category = CategoryParkedResidents
		ap.role = RoleResident
		ap.operationID = res.LineageOpID
		ap.isOrphan = false
		ap.canKill = true
		ap.killScope = KillScopeTree
		return ap
	}

	// Tier 0: Exact PID match against live provider resident leases (covers both
	// parked and actively reused residents even if envp is stripped or holds an
	// earlier operation's LINGERX_OP_ID).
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
			ap.canKill = ap.category != CategoryCoreEngine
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
		entry, ok := trackedByPID[p.PID]
		if !ok || p.StartToken == "" || entry.StartToken != p.StartToken {
			continue
		}
		workitemID := colproc.ExtractWorkitemID(p.CWD, envVal(p, "PWD"))
		if res, okRes := resIdx.matchProcess(p, entry.OperationID); okRes {
			attributed[p.PID] = classifyResident(p, res, workitemID)
			continue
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
			canKill := cat != CategoryCoreEngine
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

	// Final hard invariant: display-only hints can NEVER be killable or orphans.
	for _, ap := range attributed {
		if !colproc.IsKillableOwnership(ap.ownershipSource) {
			ap.canKill = false
			ap.killScope = KillScopeNone
			ap.isOrphan = false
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
			ownership := parent.ownershipSource
			if colproc.IsKillableOwnership(ownership) {
				ownership = colproc.OwnershipDaemonDescendant
			}
			canKill := parent.canKill && !parent.isForeignDaemon && colproc.IsKillableOwnership(ownership)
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
				isOrphan:        parent.isOrphan && colproc.IsKillableOwnership(ownership),
				isForeignDaemon: parent.isForeignDaemon,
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

func (s *Service) buildProcessTree(attributed map[int]*attributedProcess, cpuByPID map[int]float64, now time.Time) ([]ProcessNode, map[int]*ProcessNode) {
	childrenByParent := make(map[int][]int)
	var rootPIDs []int
	nowNS := now.UnixNano()

	nodes := make(map[int]*ProcessNode, len(attributed))
	for pid, ap := range attributed {
		elapsedMs := int64(0)
		if ap.raw.StartTimeNS > 0 && nowNS > ap.raw.StartTimeNS {
			elapsedMs = (nowNS - ap.raw.StartTimeNS) / int64(time.Millisecond)
		}
		name := ap.raw.Name
		if name == "" && ap.raw.ExecPath != "" {
			name = filepath.Base(ap.raw.ExecPath)
		}
		nodes[pid] = &ProcessNode{
			PID:                pid,
			PPID:               ap.raw.PPID,
			PGID:               ap.raw.PGID,
			StartTimeNS:        ap.raw.StartTimeNS,
			Name:               name,
			Role:               ap.role,
			Category:           ap.category,
			AttributionTier:    ap.tier,
			OwnershipSource:    string(ap.ownershipSource),
			CommandSummary:     s.sanitizeCommandSummary(ap.raw),
			OperationID:        ap.operationID,
			AgentID:            ap.agentID,
			WorkitemID:         ap.workitemID,
			RuntimeType:        ap.runtimeType,
			MemoryBytes:        ap.raw.MemoryBytes,
			SubtreeMemoryBytes: ap.raw.MemoryBytes,
			CPUPct:             cpuByPID[pid],
			ElapsedMs:          elapsedMs,
			IsOrphan:           ap.isOrphan,
			CanKill:            ap.canKill,
			KillScope:          ap.killScope,
		}
	}

	for pid, ap := range attributed {
		parentPID := ap.raw.PPID
		if _, hasParent := nodes[parentPID]; hasParent && parentPID != pid {
			childrenByParent[parentPID] = append(childrenByParent[parentPID], pid)
		} else {
			rootPIDs = append(rootPIDs, pid)
		}
	}

	visited := make(map[int]bool, len(nodes))
	var assemble func(pid int) ProcessNode
	assemble = func(pid int) ProcessNode {
		visited[pid] = true
		node := *nodes[pid]
		childPIDs := childrenByParent[pid]
		sort.Ints(childPIDs)
		subtreeMem := node.MemoryBytes
		if len(childPIDs) > 0 {
			node.Children = make([]ProcessNode, 0, len(childPIDs))
			for _, childPID := range childPIDs {
				if visited[childPID] {
					continue
				}
				childNode := assemble(childPID)
				subtreeMem += childNode.SubtreeMemoryBytes
				node.Children = append(node.Children, childNode)
			}
			sort.Slice(node.Children, func(i, j int) bool {
				if node.Children[i].SubtreeMemoryBytes != node.Children[j].SubtreeMemoryBytes {
					return node.Children[i].SubtreeMemoryBytes > node.Children[j].SubtreeMemoryBytes
				}
				return node.Children[i].PID < node.Children[j].PID
			})
		}
		node.SubtreeMemoryBytes = subtreeMem
		nodes[pid].SubtreeMemoryBytes = subtreeMem
		return node
	}

	sort.Ints(rootPIDs)
	roots := make([]ProcessNode, 0, len(rootPIDs))
	for _, pid := range rootPIDs {
		if visited[pid] {
			continue
		}
		roots = append(roots, assemble(pid))
	}
	sort.Slice(roots, func(i, j int) bool {
		if roots[i].IsOrphan != roots[j].IsOrphan {
			return roots[i].IsOrphan
		}
		if roots[i].SubtreeMemoryBytes != roots[j].SubtreeMemoryBytes {
			return roots[i].SubtreeMemoryBytes > roots[j].SubtreeMemoryBytes
		}
		return roots[i].PID < roots[j].PID
	})
	return roots, nodes
}

func buildTaskSummaries(activeOps map[string]ActiveOperation, flatNodes map[int]*ProcessNode, backpressure bool) []TaskResourceEntry {
	byOp := make(map[string]*TaskResourceEntry, len(activeOps))
	for opID, op := range activeOps {
		byOp[opID] = &TaskResourceEntry{
			OperationID: opID,
			AgentID:     op.AgentID,
			RuntimeType: op.RuntimeType,
			Staggered:   backpressure && op.QueueWaitMs > 0,
		}
	}
	for _, node := range flatNodes {
		if node.OperationID == "" || node.IsOrphan || node.Category != CategoryActiveTasks {
			continue
		}
		entry, ok := byOp[node.OperationID]
		if !ok {
			continue
		}
		entry.SubtreeMemoryBytes += node.MemoryBytes
		entry.CPUPct = math.Round((entry.CPUPct+node.CPUPct)*10) / 10
		entry.ProcessCount++
		if entry.WorkitemID == "" && node.WorkitemID != "" {
			entry.WorkitemID = node.WorkitemID
		}
		if entry.AgentID == "" && node.AgentID != "" {
			entry.AgentID = node.AgentID
		}
		if node.ElapsedMs > entry.ElapsedMs {
			entry.ElapsedMs = node.ElapsedMs
		}
		if _, parentInSameOp := flatNodes[node.PPID]; !parentInSameOp || flatNodes[node.PPID].OperationID != node.OperationID {
			entry.RootPIDs = append(entry.RootPIDs, node.PID)
		}
	}
	out := make([]TaskResourceEntry, 0, len(byOp))
	for _, entry := range byOp {
		sort.Ints(entry.RootPIDs)
		out = append(out, *entry)
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].SubtreeMemoryBytes != out[j].SubtreeMemoryBytes {
			return out[i].SubtreeMemoryBytes > out[j].SubtreeMemoryBytes
		}
		return out[i].OperationID < out[j].OperationID
	})
	return out
}

func computeSummaryAndGroups(flatNodes map[int]*ProcessNode, models []LoadedModel, activeOps map[string]ActiveOperation) (SnapshotSummary, []ResourceGroup) {
	groupOrder := []string{
		CategoryOrphans,
		CategoryActiveTasks,
		CategoryLocalModels,
		CategoryParkedResidents,
		CategoryCoreEngine,
	}
	groupMap := make(map[string]*ResourceGroup, len(groupOrder))
	for _, id := range groupOrder {
		groupMap[id] = &ResourceGroup{ID: id}
	}

	var summary SnapshotSummary
	summary.ActiveOperationsCount = len(activeOps)
	summary.LoadedModelsCount = len(models)

	for _, node := range flatNodes {
		summary.TotalProcessCount++
		summary.TotalLingerXMemoryBytes += node.MemoryBytes
		grp := groupMap[node.Category]
		if grp == nil {
			grp = groupMap[CategoryCoreEngine]
		}
		grp.MemoryBytes += node.MemoryBytes
		grp.ProcessCount++
		if node.IsOrphan {
			grp.OrphanCount++
			summary.OrphanCount++
			summary.OrphanBytes += node.MemoryBytes
		}
		switch node.Category {
		case CategoryActiveTasks:
			summary.ActiveTasksBytes += node.MemoryBytes
		case CategoryLocalModels:
			summary.LocalModelsBytes += node.MemoryBytes
		case CategoryParkedResidents:
			summary.ParkedResidentsBytes += node.MemoryBytes
			summary.ParkedResidentsCount++
		case CategoryCoreEngine:
			summary.CoreEngineBytes += node.MemoryBytes
		}
	}

	var modelBytesFromCatalog int64
	for _, m := range models {
		if m.MemoryBytes > 0 {
			modelBytesFromCatalog += m.MemoryBytes
		}
	}
	if modelBytesFromCatalog > summary.LocalModelsBytes {
		delta := modelBytesFromCatalog - summary.LocalModelsBytes
		summary.LocalModelsBytes = modelBytesFromCatalog
		summary.TotalLingerXMemoryBytes += delta
		groupMap[CategoryLocalModels].MemoryBytes = modelBytesFromCatalog
	}

	var unloadableModelBytes int64
	for _, m := range models {
		if m.CanUnload && m.MemoryBytes > 0 {
			unloadableModelBytes += m.MemoryBytes
		}
	}
	summary.ReclaimableEstimateBytes = summary.OrphanBytes + summary.ParkedResidentsBytes + unloadableModelBytes

	groups := make([]ResourceGroup, 0, len(groupOrder))
	for _, id := range groupOrder {
		groups = append(groups, *groupMap[id])
	}
	return summary, groups
}

func collectAncestors(selfPID int, byPID map[int]rawOSProcess) map[int]bool {
	ancestors := make(map[int]bool)
	cur := selfPID
	for step := 0; step < 128; step++ {
		p, ok := byPID[cur]
		if !ok || p.PPID <= 1 || p.PPID == cur || ancestors[p.PPID] {
			break
		}
		ancestors[p.PPID] = true
		cur = p.PPID
	}
	return ancestors
}

func isEnvManaged(p rawOSProcess) bool {
	return p.Env != nil && strings.TrimSpace(p.Env[colproc.EnvManaged]) == "1"
}

func envVal(p rawOSProcess, key string) string {
	if p.Env == nil {
		return ""
	}
	return strings.TrimSpace(p.Env[key])
}

func isDaemonProcess(p rawOSProcess) bool {
	candidates := []string{p.ExecPath}
	if len(p.Args) > 0 {
		candidates = append(candidates, p.Args[0])
	}
	for _, c := range candidates {
		base := strings.TrimSuffix(strings.ToLower(filepath.Base(strings.TrimSpace(c))), ".exe")
		if base == "linger-computer-daemon" || strings.HasPrefix(base, "linger-computer-daemon-") {
			return true
		}
	}
	if p.ExecPath == "" {
		base := strings.TrimSuffix(strings.ToLower(filepath.Base(strings.TrimSpace(p.Name))), ".exe")
		return base == "linger-computer-" || base == "linger-computer"
	}
	return false
}
