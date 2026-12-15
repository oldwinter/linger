//go:build darwin || linux

package process

import (
	"errors"
	"os"
	"strconv"
	"syscall"
	"time"
)

const (
	lineageTermGrace    = 250 * time.Millisecond
	lineageKillGrace    = 300 * time.Millisecond
	lineagePollInterval = 20 * time.Millisecond
)

type lineageSelector func(snapshot []lineageProcessInfo, byPID map[int]lineageProcessInfo, ancestors map[int]bool) (map[int]lineageProcessInfo, int)

func reapOperationLineagePlatform(opID, worktreePath string) ReapReport {
	selfPID := os.Getpid()
	currentInstance := CurrentDaemonInstanceID()
	reapedKeys := make(map[string]bool)
	report := runLineageReap(func(snapshot []lineageProcessInfo, byPID map[int]lineageProcessInfo, ancestors map[int]bool) (map[int]lineageProcessInfo, int) {
		matched := make(map[int]lineageProcessInfo)
		skipped := 0
		for _, p := range snapshot {
			if p.PID <= 1 || p.PID == selfPID || ancestors[p.PID] || p.isDaemonBinary() {
				continue
			}
			if !p.isManaged() || p.envValue(EnvOperationID) != opID {
				continue
			}
			// Guard against touching a live foreign daemon instance's process.
			ownerInst := p.envValue(EnvDaemonInstance)
			ownerPID, _ := strconv.Atoi(p.envValue(EnvDaemonPID))
			if ownerInst != "" && ownerInst != currentInstance && ownerPID > 1 && ownerPID != selfPID {
				if isProcessAliveInHost(ownerPID, byPID) {
					skipped++
					continue
				}
			}
			matched[p.PID] = p
		}
		// Match tracked PID+StartToken entries for opID (catches macOS SIP
		// system binaries such as /bin/sh, /bin/zsh, /bin/sleep whose envp is
		// stripped by KERN_PROCARGS2).
		for _, entry := range lineageRegistry.snapshotEntries() {
			if entry.OperationID != opID {
				continue
			}
			p, ok := byPID[entry.PID]
			if !ok || p.StartToken != entry.StartToken {
				continue
			}
			if p.PID <= 1 || p.PID == selfPID || ancestors[p.PID] || p.isDaemonBinary() {
				continue
			}
			if entry.DaemonInstance != "" && entry.DaemonInstance != currentInstance && entry.DaemonPID > 1 && entry.DaemonPID != selfPID {
				if isProcessAliveInHost(entry.DaemonPID, byPID) {
					skipped++
					continue
				}
			}
			matched[p.PID] = p
			reapedKeys[lineageEntryKey(p.PID, p.StartToken)] = true
		}
		// Fallback for processes anchored inside an isolated workitem_*/wt
		// worktree (works on macOS via PROC_PIDVNODEPATHINFO even when SIP
		// strips envp and the parent has already exited).
		if isIsolatedWorkitemWorktreePath(worktreePath) {
			for _, p := range snapshot {
				if p.PID <= 1 || p.PID == selfPID || ancestors[p.PID] || p.isDaemonBinary() {
					continue
				}
				if _, already := matched[p.PID]; already {
					continue
				}
				if p.isManaged() {
					if otherOp := p.envValue(EnvOperationID); otherOp != "" && otherOp != opID {
						continue
					}
					ownerInst := p.envValue(EnvDaemonInstance)
					ownerPID, _ := strconv.Atoi(p.envValue(EnvDaemonPID))
					if ownerInst != "" && ownerInst != currentInstance && ownerPID > 1 && ownerPID != selfPID && isProcessAliveInHost(ownerPID, byPID) {
						skipped++
						continue
					}
				}
				if processTargetsExactWorktree(p, worktreePath) {
					matched[p.PID] = p
				}
			}
		}
		expandDescendants(snapshot, matched, selfPID, ancestors)
		for _, p := range matched {
			reapedKeys[lineageEntryKey(p.PID, p.StartToken)] = true
		}
		return matched, skipped
	})
	pruneAfterReap(reapedKeys)
	return report
}

func reapDaemonLineagePlatform(daemonInstance string, daemonPID int) ReapReport {
	selfPID := os.Getpid()
	wantPID := strconv.Itoa(daemonPID)
	reapedKeys := make(map[string]bool)
	report := runLineageReap(func(snapshot []lineageProcessInfo, byPID map[int]lineageProcessInfo, ancestors map[int]bool) (map[int]lineageProcessInfo, int) {
		matched := make(map[int]lineageProcessInfo)
		for _, p := range snapshot {
			if p.PID <= 1 || p.PID == selfPID || ancestors[p.PID] || p.isDaemonBinary() {
				continue
			}
			if !p.isManaged() {
				continue
			}
			if p.envValue(EnvDaemonInstance) != daemonInstance {
				continue
			}
			if gotPID := p.envValue(EnvDaemonPID); gotPID != "" && gotPID != wantPID {
				continue
			}
			matched[p.PID] = p
		}
		for _, entry := range lineageRegistry.snapshotEntries() {
			if entry.DaemonInstance != daemonInstance {
				continue
			}
			if entry.DaemonPID > 1 && entry.DaemonPID != daemonPID {
				continue
			}
			p, ok := byPID[entry.PID]
			if !ok || p.StartToken != entry.StartToken {
				continue
			}
			if p.PID <= 1 || p.PID == selfPID || ancestors[p.PID] || p.isDaemonBinary() {
				continue
			}
			matched[p.PID] = p
			reapedKeys[lineageEntryKey(p.PID, p.StartToken)] = true
		}
		expandDescendants(snapshot, matched, selfPID, ancestors)
		for _, p := range matched {
			reapedKeys[lineageEntryKey(p.PID, p.StartToken)] = true
		}
		return matched, 0
	})
	pruneAfterReap(reapedKeys)
	return report
}

func reapStaleOrphansPlatform(currentInstance string, currentPID int, taskWorkspacesRoot string) ReapReport {
	selfPID := os.Getpid()
	reapedKeys := make(map[string]bool)
	report := runLineageReap(func(snapshot []lineageProcessInfo, byPID map[int]lineageProcessInfo, ancestors map[int]bool) (map[int]lineageProcessInfo, int) {
		otherLiveDaemons := make(map[int]bool)
		for _, p := range snapshot {
			if p.PID <= 1 || p.PID == selfPID || p.PID == currentPID {
				continue
			}
			if p.isDaemonBinary() {
				otherLiveDaemons[p.PID] = true
			}
		}

		matched := make(map[int]lineageProcessInfo)
		skipped := 0
		for _, p := range snapshot {
			if p.PID <= 1 || p.PID == selfPID || p.PID == currentPID || ancestors[p.PID] || p.isDaemonBinary() {
				continue
			}
			if p.isManaged() {
				ownerInst := p.envValue(EnvDaemonInstance)
				ownerPID, err := strconv.Atoi(p.envValue(EnvDaemonPID))
				if ownerInst != "" && currentInstance != "" && ownerInst == currentInstance && ownerPID == currentPID {
					skipped++
					continue
				}
				if err == nil && ownerPID > 1 {
					if ownerPID == selfPID || ownerPID == currentPID {
						skipped++
						continue
					}
					// Strictly preserve processes whose owning daemon PID is still alive
					// (e.g. an active old daemon during L1 Keep-Alive Hot Update).
					if isProcessAliveInHost(ownerPID, byPID) {
						skipped++
						continue
					}
					matched[p.PID] = p
					continue
				}
				// Tagged process missing a valid owner PID: only reap if reparented to init
				// and no other daemon instance is running on this host.
				if p.PPID == 1 && len(otherLiveDaemons) == 0 {
					matched[p.PID] = p
				} else {
					skipped++
				}
				continue
			}
			// Path-only correlation without explicit LINGERX_MANAGED=1 or a verified
			// lineage registry record does NOT prove LingerX ownership (could be a
			// user editor/terminal opened inside task-workspaces/) and must never be
			// reaped automatically.
		}
		// Match persisted PID+StartToken registry entries left behind by dead
		// daemon instances (survives macOS SIP envp stripping across restarts).
		for _, entry := range lineageRegistry.snapshotEntries() {
			p, ok := byPID[entry.PID]
			if !ok || p.StartToken != entry.StartToken {
				continue
			}
			if p.PID <= 1 || p.PID == selfPID || p.PID == currentPID || ancestors[p.PID] || p.isDaemonBinary() {
				continue
			}
			if entry.DaemonInstance != "" && currentInstance != "" && entry.DaemonInstance == currentInstance && entry.DaemonPID == currentPID {
				skipped++
				continue
			}
			if entry.DaemonPID > 1 {
				if entry.DaemonPID == selfPID || entry.DaemonPID == currentPID || isProcessAliveInHost(entry.DaemonPID, byPID) {
					skipped++
					continue
				}
				matched[p.PID] = p
				reapedKeys[lineageEntryKey(p.PID, p.StartToken)] = true
				continue
			}
			if p.PPID == 1 && len(otherLiveDaemons) == 0 {
				matched[p.PID] = p
				reapedKeys[lineageEntryKey(p.PID, p.StartToken)] = true
			} else {
				skipped++
			}
		}
		expandDescendants(snapshot, matched, selfPID, ancestors)
		for _, p := range matched {
			reapedKeys[lineageEntryKey(p.PID, p.StartToken)] = true
		}
		return matched, skipped
	})
	pruneAfterReap(reapedKeys)
	return report
}

func pruneAfterReap(reapedKeys map[string]bool) {
	snapshot, err := snapshotLineageProcesses()
	var liveByPID map[int]lineageProcessInfo
	if err == nil {
		liveByPID = make(map[int]lineageProcessInfo, len(snapshot))
		for _, p := range snapshot {
			liveByPID[p.PID] = p
		}
	}
	// Only remove reaped keys that are actually no longer alive with that StartToken.
	remove := make(map[string]bool, len(reapedKeys))
	for key := range reapedKeys {
		remove[key] = true
	}
	for _, entry := range lineageRegistry.snapshotEntries() {
		key := lineageEntryKey(entry.PID, entry.StartToken)
		if !remove[key] {
			continue
		}
		if liveByPID != nil {
			if p, alive := liveByPID[entry.PID]; alive && p.StartToken == entry.StartToken {
				delete(remove, key)
			}
		}
	}
	lineageRegistry.pruneDead(liveByPID, remove)
}

func isProcessAliveInHost(pid int, byPID map[int]lineageProcessInfo) bool {
	if pid <= 1 {
		return false
	}
	if _, ok := byPID[pid]; ok {
		return true
	}
	err := syscall.Kill(pid, 0)
	return !errors.Is(err, syscall.ESRCH)
}

func buildAncestors(selfPID int, byPID map[int]lineageProcessInfo) map[int]bool {
	ancestors := make(map[int]bool)
	cur := selfPID
	for steps := 0; steps < 128; steps++ {
		info, ok := byPID[cur]
		if !ok || info.PPID <= 1 || info.PPID == cur || ancestors[info.PPID] {
			break
		}
		ancestors[info.PPID] = true
		cur = info.PPID
	}
	return ancestors
}

func expandDescendants(snapshot []lineageProcessInfo, matched map[int]lineageProcessInfo, selfPID int, ancestors map[int]bool) {
	if len(matched) == 0 {
		return
	}
	for {
		added := false
		for _, p := range snapshot {
			if p.PID <= 1 || p.PID == selfPID || ancestors[p.PID] || p.isDaemonBinary() {
				continue
			}
			if _, exists := matched[p.PID]; exists {
				continue
			}
			if _, parentMatched := matched[p.PPID]; parentMatched {
				matched[p.PID] = p
				added = true
			}
		}
		if !added {
			return
		}
	}
}

func runLineageReap(selector lineageSelector) ReapReport {
	snapshot, err := snapshotLineageProcesses()
	if err != nil || len(snapshot) == 0 {
		return ReapReport{}
	}
	byPID := make(map[int]lineageProcessInfo, len(snapshot))
	for _, p := range snapshot {
		byPID[p.PID] = p
	}
	selfPID := os.Getpid()
	ancestors := buildAncestors(selfPID, byPID)
	targets, skipped := selector(snapshot, byPID, ancestors)
	if len(targets) == 0 {
		return ReapReport{Skipped: skipped}
	}

	report := ReapReport{
		Matched: len(targets),
		Skipped: skipped,
	}
	report.Signaled = signalVerifiedTargets(snapshot, targets, ancestors, syscall.SIGTERM)

	waitForTargetsGone(targets, lineageTermGrace)

	// Second sweep catches any grandchildren spawned during the SIGTERM grace window
	// as well as survivors that ignored SIGTERM.
	survivors := make(map[int]lineageProcessInfo)
	for pid, info := range targets {
		if verifyProcessIdentity(pid, info.StartToken) {
			survivors[pid] = info
		}
	}
	if rescan, err := snapshotLineageProcesses(); err == nil && len(rescan) > 0 {
		rescanByPID := make(map[int]lineageProcessInfo, len(rescan))
		for _, p := range rescan {
			rescanByPID[p.PID] = p
		}
		rescanAncestors := buildAncestors(selfPID, rescanByPID)
		extra, _ := selector(rescan, rescanByPID, rescanAncestors)
		for pid, info := range extra {
			if _, exists := survivors[pid]; !exists {
				survivors[pid] = info
				if _, prev := targets[pid]; !prev {
					report.Matched++
				}
			}
		}
		snapshot = rescan
		ancestors = rescanAncestors
	}

	if len(survivors) > 0 {
		report.Killed = signalVerifiedTargets(snapshot, survivors, ancestors, syscall.SIGKILL)
		waitForTargetsGone(survivors, lineageKillGrace)
		for pid, info := range survivors {
			if verifyProcessIdentity(pid, info.StartToken) {
				report.Remaining++
				report.Survivors = append(report.Survivors, ReapSurvivor{
					PID:        pid,
					StartToken: info.StartToken,
				})
			}
		}
	}
	return report
}

func signalVerifiedTargets(snapshot []lineageProcessInfo, targets map[int]lineageProcessInfo, ancestors map[int]bool, sig syscall.Signal) int {
	ownPGID := syscall.Getpgrp()
	selfPID := os.Getpid()

	pgidMembers := make(map[int][]lineageProcessInfo)
	for _, p := range snapshot {
		if p.PGID > 1 {
			pgidMembers[p.PGID] = append(pgidMembers[p.PGID], p)
		}
	}

	safePGIDs := make(map[int]bool)
	for _, target := range targets {
		pgid := target.PGID
		if pgid <= 1 || pgid == ownPGID {
			continue
		}
		if _, decided := safePGIDs[pgid]; decided {
			continue
		}
		members := pgidMembers[pgid]
		safe := len(members) > 0
		for _, m := range members {
			if m.PID <= 1 || m.PID == selfPID || ancestors[m.PID] || m.isDaemonBinary() {
				safe = false
				break
			}
			t, inTargets := targets[m.PID]
			if !inTargets || t.StartToken != m.StartToken || !verifyProcessIdentity(m.PID, t.StartToken) {
				safe = false
				break
			}
		}
		safePGIDs[pgid] = safe
	}

	signaledCount := 0
	signaledPGIDs := make(map[int]bool)
	for _, target := range targets {
		if !verifyProcessIdentity(target.PID, target.StartToken) {
			continue
		}
		if safePGIDs[target.PGID] {
			if !signaledPGIDs[target.PGID] {
				signaledPGIDs[target.PGID] = true
				_ = syscall.Kill(-target.PGID, sig)
			}
			signaledCount++
			continue
		}
		if err := syscall.Kill(target.PID, sig); err == nil {
			signaledCount++
		}
	}
	return signaledCount
}

func waitForTargetsGone(targets map[int]lineageProcessInfo, budget time.Duration) {
	if len(targets) == 0 || budget <= 0 {
		return
	}
	deadline := time.Now().Add(budget)
	for {
		anyAlive := false
		for pid, info := range targets {
			if verifyProcessIdentity(pid, info.StartToken) {
				anyAlive = true
				break
			}
		}
		if !anyAlive || !time.Now().Before(deadline) {
			return
		}
		remaining := time.Until(deadline)
		sleep := lineagePollInterval
		if remaining < sleep {
			sleep = remaining
		}
		time.Sleep(sleep)
	}
}
