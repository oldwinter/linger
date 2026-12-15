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

type matchedLineageTarget struct {
	info      lineageProcessInfo
	ownership OwnershipSource
}

type lineageTargetKey struct {
	pid        int
	startToken string
}

type lineageSelector func(snapshot []lineageProcessInfo, byPID map[int]lineageProcessInfo, ancestors map[int]bool) (map[int]matchedLineageTarget, int)

type lineageReapOps struct {
	selfPID    int
	termGrace  time.Duration
	killGrace  time.Duration
	snapshot   func() ([]lineageProcessInfo, error)
	verify     func(pid int, startToken string) bool
	signalProc func(pid int, startToken string, sig syscall.Signal, revalidate func() bool) bool
}

func defaultLineageReapOps() lineageReapOps {
	return lineageReapOps{
		selfPID:    os.Getpid(),
		termGrace:  lineageTermGrace,
		killGrace:  lineageKillGrace,
		snapshot:   snapshotLineageProcesses,
		verify:     verifyProcessIdentity,
		signalProc: signalVerifiedLineageProcess,
	}
}

func hasForeignOrMissingOwnerDaemon(p lineageProcessInfo, selfPID int, currentInstance string, byPID map[int]lineageProcessInfo) bool {
	if !p.isManaged() {
		return false
	}
	ownerInst := p.envValue(EnvDaemonInstance)
	ownerPID, pidErr := strconv.Atoi(p.envValue(EnvDaemonPID))
	if ownerInst != "" && currentInstance != "" && ownerInst != currentInstance {
		// Foreign daemon tag: conservatively treat missing/unreadable ownerPID as alive.
		if pidErr != nil || ownerPID <= 1 {
			return true
		}
		return ownerPID != selfPID && isProcessAliveInHost(ownerPID, byPID)
	}
	if pidErr == nil && ownerPID > 1 && ownerPID != selfPID {
		return isProcessAliveInHost(ownerPID, byPID)
	}
	return false
}

func reapOperationLineagePlatform(opID, _ string) ReapReport {
	selfPID := os.Getpid()
	currentInstance := CurrentDaemonInstanceID()
	reapedKeys := make(map[string]bool)
	report := runLineageReap(func(snapshot []lineageProcessInfo, byPID map[int]lineageProcessInfo, ancestors map[int]bool) (map[int]matchedLineageTarget, int) {
		matched := make(map[int]matchedLineageTarget)
		skipped := 0
		for _, p := range snapshot {
			if p.PID <= 1 || p.PID == selfPID || ancestors[p.PID] || p.isDaemonBinary() {
				continue
			}
			if !p.isManaged() || p.envValue(EnvOperationID) != opID {
				continue
			}
			// Guard against touching a live foreign daemon instance's process
			// or a foreign-tagged process missing an authoritative owner PID.
			if hasForeignOrMissingOwnerDaemon(p, selfPID, currentInstance, byPID) {
				skipped++
				continue
			}
			matched[p.PID] = matchedLineageTarget{info: p, ownership: OwnershipManagedEnv}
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
			if entry.DaemonInstance != "" && currentInstance != "" && entry.DaemonInstance != currentInstance {
				if entry.DaemonPID <= 1 || (entry.DaemonPID != selfPID && isProcessAliveInHost(entry.DaemonPID, byPID)) {
					skipped++
					continue
				}
			} else if entry.DaemonPID > 1 && entry.DaemonPID != selfPID && isProcessAliveInHost(entry.DaemonPID, byPID) {
				skipped++
				continue
			}
			matched[p.PID] = matchedLineageTarget{info: p, ownership: OwnershipNativeLease}
			reapedKeys[lineageEntryKey(p.PID, p.StartToken)] = true
		}
		// Never fall back to unmanaged worktree/path matching: only verifiable
		// explicit ownership (IsKillableOwnership) and its direct PPID descendants
		// may be reaped, protecting user editors and terminals opened in worktrees.
		expandDescendants(
			snapshot,
			byPID,
			matched,
			selfPID,
			currentInstance,
			ancestors,
		)
		for pid, target := range matched {
			if !IsKillableOwnership(target.ownership) {
				delete(matched, pid)
				continue
			}
			reapedKeys[lineageEntryKey(target.info.PID, target.info.StartToken)] = true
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
	report := runLineageReap(func(snapshot []lineageProcessInfo, byPID map[int]lineageProcessInfo, ancestors map[int]bool) (map[int]matchedLineageTarget, int) {
		matched := make(map[int]matchedLineageTarget)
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
			matched[p.PID] = matchedLineageTarget{info: p, ownership: OwnershipManagedEnv}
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
			matched[p.PID] = matchedLineageTarget{info: p, ownership: OwnershipNativeLease}
			reapedKeys[lineageEntryKey(p.PID, p.StartToken)] = true
		}
		expandDescendants(snapshot, byPID, matched, selfPID, daemonInstance, ancestors)
		for pid, target := range matched {
			if !IsKillableOwnership(target.ownership) {
				delete(matched, pid)
				continue
			}
			reapedKeys[lineageEntryKey(target.info.PID, target.info.StartToken)] = true
		}
		return matched, 0
	})
	pruneAfterReap(reapedKeys)
	return report
}

func selectStaleOrphans(
	currentInstance string,
	currentPID int,
	selfPID int,
	registryEntries []TrackedLineageEntry,
	isAlive func(pid int, byPID map[int]lineageProcessInfo) bool,
) lineageSelector {
	return func(snapshot []lineageProcessInfo, byPID map[int]lineageProcessInfo, ancestors map[int]bool) (map[int]matchedLineageTarget, int) {
		matched := make(map[int]matchedLineageTarget)
		skipped := 0
		for _, p := range snapshot {
			if p.PID <= 1 || p.PID == selfPID || p.PID == currentPID || ancestors[p.PID] || p.isDaemonBinary() {
				continue
			}
			if !p.isManaged() {
				// Path-only correlation without explicit LINGERX_MANAGED=1 or a verified
				// lineage registry record does NOT prove LingerX ownership and must never
				// be reaped automatically.
				continue
			}
			ownerInst := p.envValue(EnvDaemonInstance)
			ownerPID, err := strconv.Atoi(p.envValue(EnvDaemonPID))
			if ownerInst != "" && currentInstance != "" && ownerInst == currentInstance && ownerPID == currentPID {
				skipped++
				continue
			}
			// Missing or unreadable ownerPID: conservatively skip even when PPID == 1
			// so a process with incomplete ownership metadata is never mistakenly reaped.
			if err != nil || ownerPID <= 1 {
				skipped++
				continue
			}
			if ownerPID == selfPID || ownerPID == currentPID {
				skipped++
				continue
			}
			// Strictly preserve processes whose owning daemon PID is still alive
			// (e.g. an active old daemon during L1 Keep-Alive Hot Update).
			if isAlive(ownerPID, byPID) {
				skipped++
				continue
			}
			matched[p.PID] = matchedLineageTarget{info: p, ownership: OwnershipManagedEnv}
		}
		// Match persisted PID+StartToken registry entries left behind by dead
		// daemon instances (survives macOS SIP envp stripping across restarts).
		for _, entry := range registryEntries {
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
			// Conservatively skip any registry entry missing an authoritative dead DaemonPID.
			if entry.DaemonPID <= 1 {
				skipped++
				continue
			}
			if entry.DaemonPID == selfPID || entry.DaemonPID == currentPID || isAlive(entry.DaemonPID, byPID) {
				skipped++
				continue
			}
			matched[p.PID] = matchedLineageTarget{info: p, ownership: OwnershipNativeLease}
		}
		expandDescendants(
			snapshot,
			byPID,
			matched,
			selfPID,
			currentInstance,
			ancestors,
		)
		for pid, target := range matched {
			if !IsKillableOwnership(target.ownership) {
				delete(matched, pid)
			}
		}
		return matched, skipped
	}
}

func reapStaleOrphansPlatform(currentInstance string, currentPID int, _ string) ReapReport {
	selfPID := os.Getpid()
	reapedKeys := make(map[string]bool)
	report := runLineageReap(func(snapshot []lineageProcessInfo, byPID map[int]lineageProcessInfo, ancestors map[int]bool) (map[int]matchedLineageTarget, int) {
		// Record every other live daemon binary so processes belonging to a live
		// sibling or previous daemon (L1 Keep-Alive Hot Update) are strictly preserved.
		otherLiveDaemons := make(map[int]bool)
		for _, p := range snapshot {
			if p.PID <= 1 || p.PID == selfPID || p.PID == currentPID || ancestors[p.PID] {
				continue
			}
			if p.isDaemonBinary() {
				otherLiveDaemons[p.PID] = true
			}
		}
		isOwnerAlive := func(pid int, index map[int]lineageProcessInfo) bool {
			return otherLiveDaemons[pid] || isProcessAliveInHost(pid, index)
		}
		selector := selectStaleOrphans(currentInstance, currentPID, selfPID, snapshotTrackedLineageEntriesPlatform(), isOwnerAlive)
		matched, skipped := selector(snapshot, byPID, ancestors)
		for pid, target := range matched {
			p := target.info
			if p.PID <= 1 || p.PID == selfPID || p.PID == currentPID || ancestors[p.PID] || p.isDaemonBinary() || otherLiveDaemons[p.PID] {
				delete(matched, pid)
				skipped++
				continue
			}
			reapedKeys[lineageEntryKey(p.PID, p.StartToken)] = true
		}
		return matched, skipped
	})
	pruneAfterReap(reapedKeys)
	return report
}

func pruneDeadLineageEntriesPlatform(entries []TrackedLineageEntry) {
	reapedKeys := make(map[string]bool, len(entries))
	for _, entry := range entries {
		if entry.PID > 1 && entry.StartToken != "" {
			reapedKeys[lineageEntryKey(entry.PID, entry.StartToken)] = true
		}
	}
	if len(reapedKeys) == 0 {
		return
	}
	pruneAfterReap(reapedKeys)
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

func expandDescendants(
	snapshot []lineageProcessInfo,
	byPID map[int]lineageProcessInfo,
	matched map[int]matchedLineageTarget,
	selfPID int,
	currentInstance string,
	ancestors map[int]bool,
) {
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
			parent, parentMatched := matched[p.PPID]
			if !parentMatched || !IsKillableOwnership(parent.ownership) {
				continue
			}
			if hasForeignOrMissingOwnerDaemon(p, selfPID, currentInstance, byPID) {
				continue
			}
			// If a managed child explicitly lost its ownerPID (unreadable/invalid),
			// do not blindly expand onto it unless its parent is a verified killable
			// root of the current daemon or dead daemon.
			if p.isManaged() {
				if rawOwner := p.envValue(EnvDaemonPID); rawOwner != "" {
					if ownerPID, err := strconv.Atoi(rawOwner); err != nil || ownerPID <= 1 {
						continue
					}
				}
			}
			matched[p.PID] = matchedLineageTarget{info: p, ownership: OwnershipDaemonDescendant}
			added = true
		}
		if !added {
			return
		}
	}
}

func runLineageReap(selector lineageSelector) ReapReport {
	return runLineageReapWith(selector, defaultLineageReapOps())
}

func runLineageReapWith(selector lineageSelector, ops lineageReapOps) ReapReport {
	snapshot, err := ops.snapshot()
	if err != nil || len(snapshot) == 0 {
		return ReapReport{}
	}
	byPID := make(map[int]lineageProcessInfo, len(snapshot))
	for _, p := range snapshot {
		byPID[p.PID] = p
	}
	ancestors := buildAncestors(ops.selfPID, byPID)
	targets, skipped := selector(snapshot, byPID, ancestors)
	if len(targets) == 0 {
		return ReapReport{Skipped: skipped}
	}

	seenKeys := make(map[lineageTargetKey]struct{}, len(targets))
	for _, t := range targets {
		seenKeys[lineageTargetKey{pid: t.info.PID, startToken: t.info.StartToken}] = struct{}{}
	}

	report := ReapReport{
		Matched: len(seenKeys),
		Skipped: skipped,
	}
	report.Signaled = signalVerifiedTargets(targets, syscall.SIGTERM, ops.signalProc, ops.verify)

	waitForTargetsGone(targets, ops.termGrace, ops.verify)

	// Second sweep re-evaluates eligibility from a fresh process scan so targets
	// that exited, changed identity, or became protected are REMOVED rather than
	// blindly kept, while newly spawned eligible descendants are picked up.
	rescan, rescanErr := ops.snapshot()
	if rescanErr != nil || len(rescan) == 0 {
		return report
	}
	rescanByPID := make(map[int]lineageProcessInfo, len(rescan))
	for _, p := range rescan {
		rescanByPID[p.PID] = p
	}
	rescanAncestors := buildAncestors(ops.selfPID, rescanByPID)
	freshTargets, _ := selector(rescan, rescanByPID, rescanAncestors)

	survivors := make(map[int]matchedLineageTarget, len(freshTargets))
	for pid, fresh := range freshTargets {
		if !IsKillableOwnership(fresh.ownership) {
			continue
		}
		if !ops.verify(pid, fresh.info.StartToken) {
			continue
		}
		survivors[pid] = fresh
		seenKeys[lineageTargetKey{pid: pid, startToken: fresh.info.StartToken}] = struct{}{}
	}
	report.Matched = len(seenKeys)

	if len(survivors) > 0 {
		report.Killed = signalVerifiedTargets(survivors, syscall.SIGKILL, ops.signalProc, ops.verify)
		waitForTargetsGone(survivors, ops.killGrace, ops.verify)
		for pid, target := range survivors {
			if ops.verify(pid, target.info.StartToken) {
				report.Remaining++
				report.Survivors = append(report.Survivors, ReapSurvivor{
					PID:        pid,
					StartToken: target.info.StartToken,
				})
			}
		}
	}
	return report
}

func signalVerifiedTargets(
	targets map[int]matchedLineageTarget,
	sig syscall.Signal,
	signalProc func(pid int, startToken string, sig syscall.Signal, revalidate func() bool) bool,
	verify func(pid int, startToken string) bool,
) int {
	selfPID := os.Getpid()
	ownPGID := syscall.Getpgrp()
	checkIdentity := func(pid int, startToken string) bool {
		if verify != nil {
			return verify(pid, startToken)
		}
		return verifyProcessIdentity(pid, startToken)
	}
	signaledCount := 0
	for _, target := range targets {
		p := target.info
		if !IsKillableOwnership(target.ownership) {
			continue
		}
		if p.PID <= 1 || p.PID == selfPID || p.PID == ownPGID || p.isDaemonBinary() {
			continue
		}
		if !checkIdentity(p.PID, p.StartToken) {
			continue
		}
		if signalProc(p.PID, p.StartToken, sig, nil) {
			signaledCount++
		}
	}
	return signaledCount
}

func waitForTargetsGone(targets map[int]matchedLineageTarget, budget time.Duration, verify func(pid int, startToken string) bool) {
	if len(targets) == 0 || budget <= 0 {
		return
	}
	deadline := time.Now().Add(budget)
	for {
		anyAlive := false
		for pid, target := range targets {
			if verify(pid, target.info.StartToken) {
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
