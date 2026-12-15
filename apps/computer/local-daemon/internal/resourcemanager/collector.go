package resourcemanager

import (
	"math"
	"os"
	"path/filepath"
	"regexp"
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
	maxCommandSummaryLen  = 160
)

var secretRedactRe = regexp.MustCompile(`(?i)(bearer\s+[a-z0-9._~+/=-]+|sk-[a-z0-9_-]{8,}|gh[pousr]_[a-z0-9_]{8,}|(?:api[_-]?key|token|secret|password|passwd|authorization)\s*[:=]\s*\S+)`)

type cpuSampleKey struct {
	pid         int
	startTimeNS int64
}

type cpuSamplePoint struct {
	cpuNS     uint64
	sampledAt time.Time
}

// Service owns Resource Manager sampling, attribution, policy, and safe actions.
type Service struct {
	deps Dependencies

	policyMu sync.RWMutex
	policy   ResourcePolicy

	stateMu         sync.Mutex
	prevCPU         map[cpuSampleKey]cpuSamplePoint
	lastOrphanCount int
	lastOrphanBytes int64
	homeDir         string
}

// NewService creates a Resource Manager service, loads persisted policy if any,
// and applies live defaults immediately.
func NewService(deps Dependencies) *Service {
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
	if deps.VerifyProcessIdentity == nil {
		deps.VerifyProcessIdentity = verifyProcessIdentityPlatform
	}
	if deps.SignalProcess == nil {
		deps.SignalProcess = signalProcessPlatform
	}
	if deps.SignalProcessGroup == nil {
		deps.SignalProcessGroup = signalProcessGroupPlatform
	}
	if deps.Now == nil {
		deps.Now = time.Now
	}

	homeDir, _ := os.UserHomeDir()
	svc := &Service{
		deps:    deps,
		prevCPU: make(map[cpuSampleKey]cpuSamplePoint),
		homeDir: strings.TrimRight(homeDir, string(os.PathSeparator)),
	}
	svc.policy = svc.loadPolicyFromDisk()
	svc.applyLivePolicy(svc.policy)
	return svc
}

func (s *Service) now() time.Time {
	if s.deps.Now != nil {
		return s.deps.Now()
	}
	return time.Now()
}

// Health returns a lightweight zero-fork, zero-process-scan host health summary.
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

	s.stateMu.Lock()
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
		if snap.HasSwap && snap.SwapUsedBytes >= int64(policy.SwapCriticalGB*gib) {
			pressure = "critical"
		} else if snap.HasSwap && snap.SwapUsedBytes >= int64(policy.SwapWarningGB*gib) && pressure == "normal" {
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
	now := s.now()
	host := s.collectHostMetrics()
	policy := s.GetPolicy()

	rawProcs, err := s.deps.ScanHostProcesses()
	if err != nil {
		return ResourceSnapshot{}, err
	}

	attributed, activeOps := s.attributeProcesses(rawProcs, now)
	cpuByPID := s.computeCPUPercent(attributed, now, host.CPUCores)

	roots, flatNodes := s.buildProcessTree(attributed, cpuByPID, now)
	models := []LoadedModel{}
	if s.deps.LoadedModels != nil {
		if loaded := s.deps.LoadedModels(); loaded != nil {
			models = loaded
		}
	}
	tasks := buildTaskSummaries(activeOps, flatNodes, host.BackpressureActive)
	summary, groups := computeSummaryAndGroups(flatNodes, models, activeOps)

	s.stateMu.Lock()
	s.lastOrphanCount = summary.OrphanCount
	s.lastOrphanBytes = summary.OrphanBytes
	s.stateMu.Unlock()

	return ResourceSnapshot{
		SampledAtMs: now.UnixMilli(),
		Host:        host,
		Summary:     summary,
		Groups:      groups,
		Tasks:       tasks,
		Models:      models,
		Processes:   roots,
		Policy:      policy,
	}, nil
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
	parkedOpIDs := map[string]bool{}
	if s.deps.ParkedResidentOpIDs != nil {
		if m := s.deps.ParkedResidentOpIDs(); m != nil {
			parkedOpIDs = m
		}
	}
	var parkedHomes []string
	if s.deps.ParkedResidentHomes != nil {
		parkedHomes = s.deps.ParkedResidentHomes()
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
			raw:       selfProc,
			category:  CategoryCoreEngine,
			role:      RoleCore,
			tier:      1,
			canKill:   false,
			killScope: KillScopeNone,
		}
	}

	// Tier 1: Deterministic LINGERX_MANAGED=1 lineage environment tags.
	for _, p := range rawProcs {
		if p.PID <= 1 || p.PID == selfPID || ancestors[p.PID] || isDaemonProcess(p) {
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

		ap := &attributedProcess{
			raw:         p,
			tier:        1,
			operationID: opID,
			agentID:     agentID,
			workitemID:  workitemID,
		}
		if op, ok := activeOps[opID]; ok {
			if ap.agentID == "" {
				ap.agentID = op.AgentID
			}
			ap.runtimeType = op.RuntimeType
		}

		// Check foreign daemon instance ownership (L1 keep-alive hot update safety).
		if ownerInst != "" && currentInstance != "" && ownerInst != currentInstance {
			if ownerPID > 1 && ownerPID != selfPID && isPIDAlive(ownerPID, byPID) {
				ap.category = CategoryCoreEngine
				ap.role = RoleHelper
				ap.isForeignDaemon = true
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

		if ownerPID > 1 && ownerPID != selfPID && !isPIDAlive(ownerPID, byPID) {
			ap.category = CategoryOrphans
			ap.role = RoleOrphan
			ap.isOrphan = true
			ap.canKill = true
			ap.killScope = KillScopeTree
			attributed[p.PID] = ap
			continue
		}

		if opID != "" {
			if _, active := activeOps[opID]; active {
				ap.category = CategoryActiveTasks
				ap.role = classifyProcessRole(p, CategoryActiveTasks)
				ap.canKill = true
				ap.killScope = KillScopeOperation
			} else if parkedOpIDs[opID] || matchesAnyRoot(p, parkedHomes) {
				ap.category = CategoryParkedResidents
				ap.role = RoleResident
				ap.canKill = true
				ap.killScope = KillScopeTree
			} else if s.deps.IsRecentlyFinishedOp != nil && s.deps.IsRecentlyFinishedOp(opID, now, orphanSettlementGrace) {
				ap.category = CategoryActiveTasks
				ap.role = classifyProcessRole(p, CategoryActiveTasks)
				ap.canKill = true
				ap.killScope = KillScopeTree
			} else {
				ap.category = CategoryOrphans
				ap.role = RoleOrphan
				ap.isOrphan = true
				ap.canKill = true
				ap.killScope = KillScopeTree
			}
		} else if matchesAnyRoot(p, parkedHomes) {
			ap.category = CategoryParkedResidents
			ap.role = RoleResident
			ap.canKill = true
			ap.killScope = KillScopeTree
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

	// Direct children of current daemon that lack LINGERX_MANAGED=1 (local model servers, voice engines, MCP helpers).
	for _, p := range rawProcs {
		if p.PID <= 1 || p.PID == selfPID || ancestors[p.PID] || isDaemonProcess(p) {
			continue
		}
		if _, ok := attributed[p.PID]; ok {
			continue
		}
		if p.PPID == selfPID {
			cat := classifyManagedCategory(p, localModelsRoot)
			if matchesAnyRoot(p, parkedHomes) {
				cat = CategoryParkedResidents
			}
			canKill := cat != CategoryCoreEngine
			scope := KillScopeNone
			if canKill {
				scope = KillScopeTree
			}
			attributed[p.PID] = &attributedProcess{
				raw:       p,
				category:  cat,
				role:      classifyProcessRole(p, cat),
				tier:      2,
				canKill:   canKill,
				killScope: scope,
			}
		}
	}

	// Tier 2: PPID & PGID transitive closure (catches env-scrubbed and SIP-stripped children).
	ownPGID := 0
	if selfProc, ok := byPID[selfPID]; ok {
		ownPGID = selfProc.PGID
	}
	expandTier2Closure(rawProcs, attributed, selfPID, ownPGID, ancestors)

	// Tier 3: PPID == 1 CWD/argv fallback inside isolated workitem worktrees or runtime-homes.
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
			isParked := inRuntimeHome && matchesAnyRoot(p, parkedHomes)
			cat := CategoryOrphans
			role := RoleOrphan
			isOrphan := true
			if isParked {
				cat = CategoryParkedResidents
				role = RoleResident
				isOrphan = false
			}
			attributed[p.PID] = &attributedProcess{
				raw:        p,
				category:   cat,
				role:       role,
				tier:       3,
				workitemID: colproc.ExtractWorkitemID(p.CWD, envVal(p, "PWD")),
				isOrphan:   isOrphan,
				canKill:    true,
				killScope:  KillScopeTree,
			}
		}
		expandTier2Closure(rawProcs, attributed, selfPID, ownPGID, ancestors)
	}

	return attributed, activeOps
}

func expandTier2Closure(rawProcs []rawOSProcess, attributed map[int]*attributedProcess, selfPID, ownPGID int, ancestors map[int]bool) {
	for {
		added := false
		pgidOwner := make(map[int]*attributedProcess)
		for _, ap := range attributed {
			if ap.raw.PID == selfPID || ap.isForeignDaemon {
				continue
			}
			if ap.raw.PGID > 1 && ap.raw.PGID != ownPGID {
				if _, exists := pgidOwner[ap.raw.PGID]; !exists {
					pgidOwner[ap.raw.PGID] = ap
				}
			}
		}
		for _, p := range rawProcs {
			if p.PID <= 1 || p.PID == selfPID || ancestors[p.PID] || isDaemonProcess(p) {
				continue
			}
			if _, exists := attributed[p.PID]; exists {
				continue
			}
			var parent *attributedProcess
			if pp, ok := attributed[p.PPID]; ok && pp.raw.PID != selfPID {
				parent = pp
			} else if p.PGID > 1 && p.PGID != ownPGID {
				if gp, ok := pgidOwner[p.PGID]; ok {
					parent = gp
				}
			}
			if parent == nil {
				continue
			}
			canKill := parent.canKill && !parent.isForeignDaemon
			scope := parent.killScope
			if !canKill {
				scope = KillScopeNone
			}
			attributed[p.PID] = &attributedProcess{
				raw:             p,
				category:        parent.category,
				role:            classifyProcessRole(p, parent.category),
				tier:            2,
				operationID:     parent.operationID,
				agentID:         parent.agentID,
				workitemID:      parent.workitemID,
				runtimeType:     parent.runtimeType,
				isOrphan:        parent.isOrphan,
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

func (s *Service) computeCPUPercent(attributed map[int]*attributedProcess, now time.Time, cpuCores int) map[int]float64 {
	s.stateMu.Lock()
	defer s.stateMu.Unlock()

	maxPct := float64(max(cpuCores, 1)) * 100.0
	out := make(map[int]float64, len(attributed))
	nextPrev := make(map[cpuSampleKey]cpuSamplePoint, len(attributed))

	for pid, ap := range attributed {
		key := cpuSampleKey{pid: pid, startTimeNS: ap.raw.StartTimeNS}
		cur := cpuSamplePoint{cpuNS: ap.raw.CPUTimeNS, sampledAt: now}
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

func (s *Service) sanitizeCommandSummary(p rawOSProcess) string {
	var raw string
	if len(p.Args) > 0 {
		raw = strings.Join(p.Args, " ")
	} else if p.ExecPath != "" {
		raw = p.ExecPath
	} else {
		raw = p.Name
	}
	cleaned := secretRedactRe.ReplaceAllString(raw, "[REDACTED]")
	if s.homeDir != "" {
		cleaned = strings.ReplaceAll(cleaned, s.homeDir, "~")
	}
	cleaned = strings.Join(strings.Fields(cleaned), " ")
	if len(cleaned) > maxCommandSummaryLen {
		return cleaned[:maxCommandSummaryLen-1] + "…"
	}
	return cleaned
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

func isPIDAlive(pid int, byPID map[int]rawOSProcess) bool {
	if pid <= 1 {
		return false
	}
	_, ok := byPID[pid]
	return ok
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

func classifyManagedCategory(p rawOSProcess, localModelsRoot string) string {
	joined := strings.ToLower(p.Name + " " + p.ExecPath + " " + strings.Join(p.Args, " "))
	if localModelsRoot != "" && targetsDirectory(p, localModelsRoot) {
		return CategoryLocalModels
	}
	for _, marker := range []string{"omlx", "llama-server", "llama.cpp", "mlx_lm", "whisper", "kokoro", "sherpa", "local-speech", "local-tts"} {
		if strings.Contains(joined, marker) {
			return CategoryLocalModels
		}
	}
	return CategoryCoreEngine
}

func classifyProcessRole(p rawOSProcess, category string) string {
	if category == CategoryOrphans {
		return RoleOrphan
	}
	if category == CategoryLocalModels {
		return RoleModel
	}
	if category == CategoryParkedResidents {
		return RoleResident
	}
	name := strings.ToLower(p.Name)
	joined := strings.ToLower(p.Name + " " + p.ExecPath + " " + strings.Join(p.Args, " "))
	switch {
	case strings.Contains(joined, "chromium") || strings.Contains(joined, "chrome") || strings.Contains(joined, "playwright") || strings.Contains(joined, "webkit"):
		return RoleBrowser
	case strings.Contains(joined, "claude") || strings.Contains(joined, "codex") || strings.Contains(joined, "antigravity") || strings.Contains(joined, "pi-coding"):
		return RoleHarness
	case name == "sh" || name == "zsh" || name == "bash" || name == "fish" || name == "cmd.exe" || name == "pwsh":
		return RoleShell
	case strings.Contains(joined, "vite") || strings.Contains(joined, "tsc") || strings.Contains(joined, "esbuild") || strings.Contains(joined, "webpack") || strings.Contains(joined, "cargo") || strings.Contains(joined, "go test") || strings.Contains(joined, "vitest") || strings.Contains(joined, "jest") || strings.Contains(joined, "rustc"):
		return RoleBuild
	case category == CategoryActiveTasks:
		return RoleAgent
	default:
		return RoleHelper
	}
}

func targetsDirectory(p rawOSProcess, root string) bool {
	if strings.TrimSpace(root) == "" {
		return false
	}
	check := func(candidate string) bool {
		return isWithinDir(candidate, root)
	}
	if check(p.CWD) || check(envVal(p, "PWD")) || check(p.ExecPath) {
		return true
	}
	for _, arg := range p.Args {
		if check(arg) {
			return true
		}
		if _, rhs, ok := strings.Cut(arg, "="); ok && check(rhs) {
			return true
		}
	}
	return false
}

func targetsWorkitemWorktree(p rawOSProcess, root string) bool {
	if strings.TrimSpace(root) == "" {
		return false
	}
	check := func(candidate string) bool {
		if !isWithinDir(candidate, root) {
			return false
		}
		parts := strings.Split(filepath.ToSlash(filepath.Clean(candidate)), "/")
		for i := 0; i+1 < len(parts); i++ {
			seg := parts[i]
			if strings.HasPrefix(seg, "workitem_") &&
				len(seg) > len("workitem_") &&
				parts[i+1] == "wt" {
				return true
			}
		}
		return false
	}
	if check(p.CWD) || check(envVal(p, "PWD")) || check(p.ExecPath) {
		return true
	}
	for _, arg := range p.Args {
		if check(arg) {
			return true
		}
		if _, rhs, ok := strings.Cut(arg, "="); ok && check(rhs) {
			return true
		}
	}
	return false
}

func matchesAnyRoot(p rawOSProcess, roots []string) bool {
	for _, root := range roots {
		if root != "" && targetsDirectory(p, root) {
			return true
		}
	}
	return false
}

func isWithinDir(candidate, root string) bool {
	candidate = strings.TrimSpace(candidate)
	root = strings.TrimSpace(root)
	if candidate == "" || root == "" {
		return false
	}
	cleanRoot := filepath.Clean(root)
	roots := []string{cleanRoot}
	if resolved, err := filepath.EvalSymlinks(cleanRoot); err == nil && resolved != "" && filepath.Clean(resolved) != cleanRoot {
		roots = append(roots, filepath.Clean(resolved))
	}
	cleanCand := filepath.Clean(candidate)
	cands := []string{cleanCand}
	if resolved, err := filepath.EvalSymlinks(cleanCand); err == nil && resolved != "" && filepath.Clean(resolved) != cleanCand {
		cands = append(cands, filepath.Clean(resolved))
	}
	for _, r := range roots {
		for _, c := range cands {
			rel, err := filepath.Rel(r, c)
			if err != nil {
				continue
			}
			if rel == "." {
				return true
			}
			if rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
				return true
			}
		}
	}
	return false
}
