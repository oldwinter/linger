package resourcemanager

import (
	"math"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
)

func collectExtraServiceTrees(
	extraPIDs []int,
	rawProcs []rawOSProcess,
	byPID map[int]rawOSProcess,
	attributed map[int]*attributedProcess,
	selfPID int,
) map[int][]rawOSProcess {
	if len(extraPIDs) == 0 {
		return nil
	}
	ancestors := collectAncestors(selfPID, byPID)
	childrenByPPID := make(map[int][]int, len(rawProcs))
	for _, p := range rawProcs {
		if p.PID > 1 && p.PPID > 1 && p.PPID != p.PID {
			childrenByPPID[p.PPID] = append(childrenByPPID[p.PPID], p.PID)
		}
	}

	seenIdentity := make(map[cpuSampleKey]bool)
	seenRoots := make(map[int]bool, len(extraPIDs))
	out := make(map[int][]rawOSProcess)
	for _, rootPID := range extraPIDs {
		if rootPID <= 1 || seenRoots[rootPID] {
			continue
		}
		seenRoots[rootPID] = true
		root, ok := byPID[rootPID]
		if !ok || root.PID == selfPID || ancestors[root.PID] || isDaemonProcess(root) {
			continue
		}
		if _, alreadyAttributed := attributed[root.PID]; alreadyAttributed {
			continue
		}

		queue := []rawOSProcess{root}
		var members []rawOSProcess
		visitedPID := map[int]bool{root.PID: true}
		for len(queue) > 0 {
			cur := queue[0]
			queue = queue[1:]
			idKey := cpuSampleKey{pid: cur.PID, startTimeNS: cur.StartTimeNS}
			if !seenIdentity[idKey] {
				seenIdentity[idKey] = true
				members = append(members, cur)
			}
			for _, childPID := range childrenByPPID[cur.PID] {
				if visitedPID[childPID] {
					continue
				}
				visitedPID[childPID] = true
				child, exists := byPID[childPID]
				if !exists || child.PID <= 1 || child.PID == selfPID || ancestors[child.PID] || isDaemonProcess(child) {
					continue
				}
				if child.UID != root.UID {
					continue
				}
				// Never double-count processes already attributed to the daemon,
				// active operations, parked residents, or local models.
				if _, alreadyAttributed := attributed[child.PID]; alreadyAttributed {
					continue
				}
				queue = append(queue, child)
			}
		}
		if len(members) > 0 {
			out[rootPID] = members
		}
	}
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
			BinaryName:         s.sanitizeBinaryName(ap.raw),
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

func collectAncestorSlice(pid int, byPID map[int]rawOSProcess) []int {
	var out []int
	seen := make(map[int]bool)
	cur := pid
	for step := 0; step < 128; step++ {
		p, ok := byPID[cur]
		if !ok || p.PPID <= 1 || p.PPID == cur || seen[p.PPID] {
			break
		}
		seen[p.PPID] = true
		out = append(out, p.PPID)
		cur = p.PPID
	}
	return out
}

func isDescendantOf(pid, ancestorPID int, byPID map[int]rawOSProcess) bool {
	if pid <= 1 || ancestorPID <= 1 || pid == ancestorPID {
		return false
	}
	seen := make(map[int]bool)
	cur := pid
	for step := 0; step < 128; step++ {
		p, ok := byPID[cur]
		if !ok || p.PPID <= 1 || p.PPID == cur || seen[p.PPID] {
			return false
		}
		if p.PPID == ancestorPID {
			return true
		}
		seen[p.PPID] = true
		cur = p.PPID
	}
	return false
}

func matchResidentAncestor(pid int, byPID map[int]rawOSProcess, resIdx liveResidentIndex) (LiveResident, bool) {
	if len(resIdx.byPID) == 0 {
		return LiveResident{}, false
	}
	seen := make(map[int]bool)
	cur := pid
	for step := 0; step < 128; step++ {
		p, ok := byPID[cur]
		if !ok || p.PPID <= 1 || p.PPID == cur || seen[p.PPID] {
			return LiveResident{}, false
		}
		if res, matched := resIdx.byPID[p.PPID]; matched {
			return res, true
		}
		seen[p.PPID] = true
		cur = p.PPID
	}
	return LiveResident{}, false
}

func isEnvManaged(p rawOSProcess) bool {
	return p.Env != nil && strings.TrimSpace(p.Env[process.EnvManaged]) == "1"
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

func (s *Service) expandPPIDClosure(rawProcs []rawOSProcess, byPID map[int]rawOSProcess, attributed map[int]*attributedProcess, selfPID int, ancestors map[int]bool) {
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
			// ancestry for a process whose environment read failed (EnvReadFailed=true),
			// whose lineage tags conflicted, whose partial env names a live foreign
			// daemon, or whose parsed LINGERX_OP_ID belongs to a different operation.
			if p.EnvReadFailed || p.EnvTagConflict || s.hasProtectedForeignOrInvalidDaemonEnv(p, byPID) {
				continue
			}
			if liveOp := envVal(p, process.EnvOperationID); liveOp != "" && liveOp != parent.operationID {
				continue
			}
			ownership := parent.ownershipSource
			if process.IsKillableOwnership(ownership) {
				ownership = process.OwnershipDaemonDescendant
			}
			canKill := parent.canKill && !parent.isForeignDaemon && !parent.isResident && process.IsKillableOwnership(ownership)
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
				isOrphan:        parent.isOrphan && !parent.isResident && process.IsKillableOwnership(ownership),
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
		if ap.raw.PID == selfPID || ap.isForeignDaemon || !process.IsKillableOwnership(ap.ownershipSource) {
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
			ownershipSource: process.OwnershipPGIDHint,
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
