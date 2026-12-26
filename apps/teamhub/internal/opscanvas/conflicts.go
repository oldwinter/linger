package opscanvas

import (
	"crypto/sha256"
	"encoding/hex"
	"path"
	"sort"
	"strings"
)

// DetectConflicts inspects real observable OccupancySignals from active nodes
// and returns deterministic concurrent overlap conflicts. When no two distinct
// active nodes share a real workspace, worktree, branch, or explicit resource
// lock, it honestly returns an empty non-nil slice.
func DetectConflicts(signals []OccupancySignal) []Conflict {
	active := make([]OccupancySignal, 0, len(signals))
	for _, sig := range signals {
		if !sig.Active || strings.TrimSpace(sig.NodeID) == "" {
			continue
		}
		active = append(active, sig)
	}
	if len(active) < 2 {
		return []Conflict{}
	}

	sort.Slice(active, func(i, j int) bool {
		if active[i].NodeID != active[j].NodeID {
			return active[i].NodeID < active[j].NodeID
		}
		if active[i].RunID != active[j].RunID {
			return active[i].RunID < active[j].RunID
		}
		return active[i].TaskID < active[j].TaskID
	})

	seen := make(map[string]struct{})
	conflicts := make([]Conflict, 0)

	addConflict := func(a, b OccupancySignal, reason ConflictReasonKind, rawKey string, severity ConflictSeverity) {
		nodeA, nodeB := canonicalPair(a.NodeID, b.NodeID)
		if nodeA == "" || nodeB == "" || nodeA == nodeB {
			return
		}
		resourceKey := SanitizeSingleLine(rawKey, MaxResourceKeyRunes)
		if resourceKey == "" {
			return
		}
		dedupeKey := nodeA + "\x00" + nodeB + "\x00" + string(reason) + "\x00" + resourceKey
		if _, exists := seen[dedupeKey]; exists {
			return
		}
		seen[dedupeKey] = struct{}{}
		conflicts = append(conflicts, Conflict{
			ConflictID:  deterministicConflictID(nodeA, nodeB, reason, resourceKey),
			NodeA:       nodeA,
			NodeB:       nodeB,
			ReasonKind:  reason,
			ResourceKey: resourceKey,
			Severity:    severity,
		})
	}

	for i := 0; i < len(active); i++ {
		for j := i + 1; j < len(active); j++ {
			a, b := active[i], active[j]
			if a.NodeID == b.NodeID || isSameExecution(a, b) {
				continue
			}

			// 1. Explicit resource locks (highest specificity).
			for _, lockKey := range sharedResourceLocks(a.ResourceLocks, b.ResourceLocks) {
				addConflict(a, b, ConflictReasonResourceLock, "lock:"+lockKey, ConflictSeverityCritical)
			}

			// 2. Identical Git worktree target on the same known host computer.
			wtA, wtB := normalizeRef(a.WorktreeRef), normalizeRef(b.WorktreeRef)
			if wtA != "" && wtA == wtB && sameComputer(a.ComputerID, b.ComputerID) {
				addConflict(a, b, ConflictReasonWorktreeOverlap, "worktree:"+wtA, ConflictSeverityCritical)
			}

			// 3. Identical mutable Git branch target on the same known host computer.
			brA, brB := normalizeRef(a.BranchRef), normalizeRef(b.BranchRef)
			if brA != "" && brA == brB && sameComputer(a.ComputerID, b.ComputerID) {
				scopePrefix := "branch:" + strings.TrimSpace(a.ComputerID) + "/"
				addConflict(a, b, ConflictReasonBranchOverlap, scopePrefix+brA, ConflictSeverityCritical)
			}

			// 4. Shared non-isolated workspace path or (computer, workspace_grant_id).
			// Skip workspace overlap when both executions are isolated in distinct worktrees.
			if a.WorktreeIsolated && b.WorktreeIsolated && (wtA != wtB || wtA == "") && (brA != brB || brA == "") {
				continue
			}
			if overlapPath, ok := overlappingWorkspacePath(a, b); ok {
				key := "workspace:" + overlapPath
				if a.ComputerID != "" && a.ComputerID == b.ComputerID {
					key = "workspace:" + a.ComputerID + ":" + overlapPath
				}
				addConflict(a, b, ConflictReasonWorkspaceOverlap, key, ConflictSeverityWarning)
			} else if a.ComputerID != "" && a.ComputerID == b.ComputerID &&
				a.WorkspaceGrantID != "" && a.WorkspaceGrantID == b.WorkspaceGrantID {
				key := "workspace:" + a.ComputerID + "/" + a.WorkspaceGrantID
				addConflict(a, b, ConflictReasonWorkspaceOverlap, key, ConflictSeverityWarning)
			}
		}
	}

	sort.Slice(conflicts, func(i, j int) bool {
		if conflicts[i].Severity != conflicts[j].Severity {
			return conflicts[i].Severity == ConflictSeverityCritical
		}
		if conflicts[i].ReasonKind != conflicts[j].ReasonKind {
			return conflicts[i].ReasonKind < conflicts[j].ReasonKind
		}
		if conflicts[i].NodeA != conflicts[j].NodeA {
			return conflicts[i].NodeA < conflicts[j].NodeA
		}
		if conflicts[i].NodeB != conflicts[j].NodeB {
			return conflicts[i].NodeB < conflicts[j].NodeB
		}
		return conflicts[i].ResourceKey < conflicts[j].ResourceKey
	})

	return conflicts
}

// isSameExecution suppresses false-positive self-conflicts between an Agent
// node and the Task or Room node representing the exact same active execution.
func isSameExecution(a, b OccupancySignal) bool {
	if a.RunID != "" && a.RunID == b.RunID {
		return true
	}
	if a.TaskID != "" && a.TaskID == b.TaskID {
		return true
	}
	// An agent executing inside a room or task is the actor of that node, not a rival writer.
	if a.NodeKind == NodeKindAgent && b.AgentID != "" && a.AgentID == b.AgentID {
		if b.NodeKind == NodeKindTask || b.NodeKind == NodeKindRoom || b.NodeKind == NodeKindSideChat {
			return true
		}
	}
	if b.NodeKind == NodeKindAgent && a.AgentID != "" && a.AgentID == b.AgentID {
		if a.NodeKind == NodeKindTask || a.NodeKind == NodeKindRoom || a.NodeKind == NodeKindSideChat {
			return true
		}
	}
	// A room hosting a task is the container of that task, not a competing workspace writer.
	if (a.NodeKind == NodeKindRoom || a.NodeKind == NodeKindSideChat) && b.NodeKind == NodeKindTask && a.RoomID != "" && a.RoomID == b.RoomID {
		return true
	}
	if (b.NodeKind == NodeKindRoom || b.NodeKind == NodeKindSideChat) && a.NodeKind == NodeKindTask && a.RoomID != "" && a.RoomID == b.RoomID {
		return true
	}
	return false
}

// sameComputer requires both signals to name the same non-empty host computer
// so two executions on unknown or distinct machines never trigger false
// host-local ref or path conflicts.
func sameComputer(a, b string) bool {
	a, b = strings.TrimSpace(a), strings.TrimSpace(b)
	return a != "" && a == b
}

func sharedResourceLocks(locksA, locksB []string) []string {
	if len(locksA) == 0 || len(locksB) == 0 {
		return nil
	}
	setA := make(map[string]struct{}, len(locksA))
	for _, raw := range locksA {
		if norm := normalizeRef(raw); norm != "" {
			setA[norm] = struct{}{}
		}
	}
	var shared []string
	seen := make(map[string]struct{})
	for _, raw := range locksB {
		norm := normalizeRef(raw)
		if norm == "" {
			continue
		}
		if _, ok := setA[norm]; ok {
			if _, dup := seen[norm]; !dup {
				seen[norm] = struct{}{}
				shared = append(shared, norm)
			}
		}
	}
	sort.Strings(shared)
	return shared
}

func overlappingWorkspacePath(a, b OccupancySignal) (string, bool) {
	if !sameComputer(a.ComputerID, b.ComputerID) {
		return "", false
	}
	pathA := normalizeWorkspacePath(a.WorkspacePath)
	pathB := normalizeWorkspacePath(b.WorkspacePath)
	if pathA == "" || pathB == "" {
		return "", false
	}
	if pathA == pathB {
		return pathA, true
	}
	if isPathAncestor(pathA, pathB) {
		return pathA, true
	}
	if isPathAncestor(pathB, pathA) {
		return pathB, true
	}
	return "", false
}

func normalizeWorkspacePath(raw string) string {
	trimmed := strings.TrimSpace(strings.ReplaceAll(raw, "\\", "/"))
	if trimmed == "" {
		return ""
	}
	cleaned := path.Clean(trimmed)
	if cleaned == "." || cleaned == "/" {
		return ""
	}
	return cleaned
}

func isPathAncestor(ancestor, descendant string) bool {
	if ancestor == "" || descendant == "" || len(ancestor) >= len(descendant) {
		return false
	}
	if !strings.HasPrefix(descendant, ancestor) {
		return false
	}
	return descendant[len(ancestor)] == '/'
}

func normalizeRef(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return ""
	}
	return trimmed
}

func canonicalPair(a, b string) (string, string) {
	a, b = strings.TrimSpace(a), strings.TrimSpace(b)
	if a > b {
		return b, a
	}
	return a, b
}

func deterministicConflictID(nodeA, nodeB string, reason ConflictReasonKind, resourceKey string) string {
	sum := sha256.Sum256([]byte(nodeA + "\x00" + nodeB + "\x00" + string(reason) + "\x00" + resourceKey))
	return "cfl_" + hex.EncodeToString(sum[:8])
}
