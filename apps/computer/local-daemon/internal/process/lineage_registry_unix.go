//go:build darwin || linux

package process

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	lineageRegistryFileName   = "lineage-registry.json"
	lineageRegistryMaxAge     = 7 * 24 * time.Hour
	lineageRegistryMaxEntries = 2048
)

type lineageRegistryEntry struct {
	PID            int       `json:"pid"`
	StartToken     string    `json:"start_token"`
	OperationID    string    `json:"operation_id,omitempty"`
	LaunchID       string    `json:"launch_id,omitempty"`
	DaemonInstance string    `json:"daemon_instance,omitempty"`
	DaemonPID      int       `json:"daemon_pid,omitempty"`
	RecordedAt     time.Time `json:"recorded_at"`
	ancestorKeys   []string
	seedAnchorKey  string
}

type launchPGIDKey struct {
	opID           string
	pgid           int
	rootStartToken string
}

type lineageRegistryStore struct {
	mu                 sync.Mutex
	dir                string
	loadedDir          string
	entries            map[string]lineageRegistryEntry
	testFallbackGuards map[launchPGIDKey]*launchGuardState
	probeFn            func(pid int, startToken string) ProcessProbeStatus
	activeOpsFn        func() map[string]bool
	isOpActiveFn       func(opID string) bool
	beforeLockHook     func()
	maxEntries         int
}

func (s *lineageRegistryStore) fallbackGuard(opID string, pgid int, rootStartToken string) *launchGuardState {
	if s == nil || opID == "" || pgid <= 1 {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.testFallbackGuards == nil {
		s.testFallbackGuards = make(map[launchPGIDKey]*launchGuardState)
	}
	key := launchPGIDKey{opID: opID, pgid: pgid, rootStartToken: rootStartToken}
	if g, ok := s.testFallbackGuards[key]; ok {
		return g
	}
	g := newLaunchGuardState()
	s.testFallbackGuards[key] = g
	return g
}

func (s *lineageRegistryStore) revokeGuardOrphansLocked(guard *launchGuardState) {
	if guard == nil || len(guard.orphanEntryKeys) == 0 {
		return
	}
	changed := false
	for key := range guard.orphanEntryKeys {
		if guard.revokedOrphanKeys == nil {
			guard.revokedOrphanKeys = make(map[string]bool)
		}
		guard.revokedOrphanKeys[key] = true
		if _, ok := s.entries[key]; ok {
			delete(s.entries, key)
			changed = true
		}
	}
	clear(guard.orphanEntryKeys)
	if changed {
		s.persistLocked()
	}
}

func (s *lineageRegistryStore) invalidateLaunchGuard(guard *launchGuardState) {
	if s == nil || guard == nil {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	guard.tainted = true
	guard.orphanSweepClosed = true
	s.revokeGuardOrphansLocked(guard)
}

// retireLaunchGuard joins all in-flight scans for guard and permanently marks
// it retired under s.mu so no late scan can ever commit after Release.
func (s *lineageRegistryStore) retireLaunchGuard(guard *launchGuardState) {
	if s == nil || guard == nil {
		return
	}
	guard.scanMu.Lock()
	defer guard.scanMu.Unlock()
	s.mu.Lock()
	defer s.mu.Unlock()
	guard.retired = true
	guard.retiredAtomic.Store(true)
	guard.tainted = true
	guard.orphanSweepClosed = true
	gen := guard.nextGen.Add(1)
	if gen > guard.lastCommittedGen {
		guard.lastCommittedGen = gen
	}
}

func (s *lineageRegistryStore) isLaunchGuardTainted(guard *launchGuardState) bool {
	if s == nil || guard == nil {
		return false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	return guard.retired || guard.tainted
}

func (s *lineageRegistryStore) isLaunchGuardOrphanAdoptAllowed(guard *launchGuardState) bool {
	if s == nil || guard == nil {
		return false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	return !guard.retired && !guard.tainted && !guard.orphanSweepClosed
}

func invalidateLaunchGuardPlatform(guard *launchGuardState) {
	lineageRegistry.invalidateLaunchGuard(guard)
}

func retireLaunchGuardPlatform(guard *launchGuardState) {
	lineageRegistry.retireLaunchGuard(guard)
}

func (s *lineageRegistryStore) pruneDeadForLaunch(launchID string, probeFn func(pid int, startToken string) ProcessProbeStatus) {
	if s == nil || launchID == "" {
		return
	}
	if probeFn == nil {
		probeFn = s.probe
	}
	s.mu.Lock()
	s.ensureLoadedLocked()
	var candidates []lineageRegistryEntry
	for _, entry := range s.entries {
		if entry.LaunchID == launchID {
			candidates = append(candidates, entry)
		}
	}
	s.mu.Unlock()
	if len(candidates) == 0 {
		return
	}
	toDelete := make(map[string]string, len(candidates))
	for _, entry := range candidates {
		if probeFn(entry.PID, entry.StartToken) == ProbeExited {
			toDelete[lineageEntryKey(entry.PID, entry.StartToken)] = entry.StartToken
		}
	}
	if len(toDelete) == 0 {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	changed := false
	for key, tok := range toDelete {
		if cur, ok := s.entries[key]; ok && cur.StartToken == tok && cur.LaunchID == launchID {
			delete(s.entries, key)
			changed = true
		}
	}
	if changed {
		s.persistLocked()
	}
}

func pruneDeadLaunchEntriesPlatform(launchID string) {
	lineageRegistry.pruneDeadForLaunch(launchID, probeProcessIdentity)
}

var lineageRegistry = &lineageRegistryStore{
	entries: make(map[string]lineageRegistryEntry),
}

func (s *lineageRegistryStore) probe(pid int, startToken string) ProcessProbeStatus {
	if s != nil && s.probeFn != nil {
		return s.probeFn(pid, startToken)
	}
	return probeProcessIdentity(pid, startToken)
}

func (s *lineageRegistryStore) capLimit() int {
	if s != nil && s.maxEntries > 0 {
		return s.maxEntries
	}
	return lineageRegistryMaxEntries
}

func (s *lineageRegistryStore) liveActiveOps() map[string]bool {
	if s != nil && s.activeOpsFn != nil {
		return s.activeOpsFn()
	}
	return currentActiveOperationIDs()
}

// isOpActive queries live active operation state. Lock ordering invariant:
// callers may invoke isOpActive while holding s.mu; the daemon activeOperations
// mutex is a leaf lock and never acquires s.mu.
func (s *lineageRegistryStore) isOpActive(opID string) bool {
	if opID == "" {
		return false
	}
	if s != nil && s.isOpActiveFn != nil {
		return s.isOpActiveFn(opID)
	}
	if s != nil && s.activeOpsFn != nil {
		return s.activeOpsFn()[opID]
	}
	return isOperationActive(opID)
}

func lineageEntryKey(pid int, startToken string) string {
	return fmt.Sprintf("%d:%s", pid, startToken)
}

func setLineageRegistryDirPlatform(dir string) {
	lineageRegistry.mu.Lock()
	defer lineageRegistry.mu.Unlock()
	lineageRegistry.dir = dir
	lineageRegistry.loadedDir = ""
	if dir != "" {
		lineageRegistry.loadLocked()
	}
}

func (s *lineageRegistryStore) ensureLoadedLocked() {
	if s.dir == "" || s.loadedDir == s.dir {
		return
	}
	s.loadLocked()
}

func (s *lineageRegistryStore) loadLocked() {
	s.loadedDir = s.dir
	if s.dir == "" {
		return
	}
	raw, err := os.ReadFile(filepath.Join(s.dir, lineageRegistryFileName))
	if err != nil || len(raw) == 0 {
		return
	}
	var diskEntries []lineageRegistryEntry
	if err := json.Unmarshal(raw, &diskEntries); err != nil {
		return
	}
	cutoff := time.Now().UTC().Add(-lineageRegistryMaxAge)
	for _, entry := range diskEntries {
		if entry.PID <= 1 || entry.StartToken == "" {
			continue
		}
		// Age expiry may drop an entry ONLY when probing positively confirms
		// ProbeExited. ProbeAlive and ProbeUnknown entries MUST be retained.
		if !entry.RecordedAt.IsZero() && entry.RecordedAt.Before(cutoff) {
			if s.probe(entry.PID, entry.StartToken) == ProbeExited {
				continue
			}
		}
		key := lineageEntryKey(entry.PID, entry.StartToken)
		if _, exists := s.entries[key]; !exists {
			s.entries[key] = entry
		}
	}
}

func (s *lineageRegistryStore) persistLocked() {
	if s.dir == "" {
		return
	}
	entries := make([]lineageRegistryEntry, 0, len(s.entries))
	cutoff := time.Now().UTC().Add(-lineageRegistryMaxAge)
	for key, entry := range s.entries {
		if entry.PID <= 1 || entry.StartToken == "" {
			delete(s.entries, key)
			continue
		}
		if !entry.RecordedAt.IsZero() && entry.RecordedAt.Before(cutoff) {
			if s.probe(entry.PID, entry.StartToken) == ProbeExited {
				delete(s.entries, key)
				continue
			}
		}
		entries = append(entries, entry)
	}
	data, err := json.Marshal(entries)
	if err != nil {
		return
	}
	if err := os.MkdirAll(s.dir, 0o700); err != nil {
		return
	}
	tmp, err := os.CreateTemp(s.dir, ".lineage-registry-*.tmp")
	if err != nil {
		return
	}
	tmpPath := tmp.Name()
	cleanup := func() { _ = os.Remove(tmpPath) }
	if err := tmp.Chmod(0o600); err != nil {
		_ = tmp.Close()
		cleanup()
		return
	}
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		cleanup()
		return
	}
	if err := tmp.Close(); err != nil {
		cleanup()
		return
	}
	if err := os.Rename(tmpPath, filepath.Join(s.dir, lineageRegistryFileName)); err != nil {
		cleanup()
	}
}

func registryOwnershipConflicts(existing, incoming lineageRegistryEntry, isOpActive func(string) bool) bool {
	if existing.DaemonInstance != "" && incoming.DaemonInstance != "" && existing.DaemonInstance != incoming.DaemonInstance {
		return true
	}
	if existing.DaemonPID > 1 && incoming.DaemonPID > 1 && existing.DaemonPID != incoming.DaemonPID {
		return true
	}
	if existing.DaemonPID > 1 && incoming.DaemonPID <= 1 {
		return true
	}
	// Never overwrite an entry owned by another currently active operation
	// (even within the same daemon) with another operation's snapshot or tag.
	if existing.OperationID != "" && existing.OperationID != incoming.OperationID && isOpActive != nil && isOpActive(existing.OperationID) {
		return true
	}
	// Never overwrite an entry owned by a distinct launch within the same daemon.
	if existing.LaunchID != "" && incoming.LaunchID != "" && existing.LaunchID != incoming.LaunchID {
		return true
	}
	return false
}

func processOwnedByDifferentOrMissingDaemon(p lineageProcessInfo, targetInstance string, targetPID int) bool {
	if p.EnvTagConflict {
		return true
	}
	ownerInst := p.envValue(EnvDaemonInstance)
	rawOwnerPID := p.envValue(EnvDaemonPID)
	if !p.isManaged() {
		if rawOwnerPID != "" {
			ownerPID, err := strconv.Atoi(rawOwnerPID)
			if err != nil || ownerPID <= 1 {
				return true
			}
			if targetPID > 1 && ownerPID != targetPID {
				return true
			}
		}
		if ownerInst != "" && targetInstance != "" && ownerInst != targetInstance {
			return true
		}
		return false
	}
	if ownerPID, err := strconv.Atoi(rawOwnerPID); err != nil || ownerPID <= 1 {
		return true
	} else if targetPID > 1 && ownerPID != targetPID {
		return true
	}
	if targetInstance != "" && ownerInst != targetInstance {
		return true
	}
	return false
}

func (s *lineageRegistryStore) hasConflictingAncestorLocked(incoming lineageRegistryEntry) bool {
	for _, ancKey := range incoming.ancestorKeys {
		if ancKey == "" {
			continue
		}
		ancEntry, ok := s.entries[ancKey]
		if !ok {
			continue
		}
		if registryOwnershipConflicts(ancEntry, incoming, s.isOpActive) {
			return true
		}
	}
	return false
}

// recordBatch persists lineage ownership records under s.mu while querying
// live active operation status inside the critical section (never trusting a
// pre-lock activeOps snapshot).
func (s *lineageRegistryStore) recordBatch(entries []lineageRegistryEntry) {
	if len(entries) == 0 {
		return
	}
	if s.beforeLockHook != nil {
		s.beforeLockHook()
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.recordBatchLocked(entries)
}

func (s *lineageRegistryStore) recordBatchLocked(entries []lineageRegistryEntry) {
	if len(entries) == 0 {
		return
	}
	s.ensureLoadedLocked()
	changed := false
	sweptDeadOnCap := false
	capLimit := s.capLimit()
	now := time.Now().UTC()
	for _, entry := range entries {
		if entry.PID <= 1 || entry.StartToken == "" || entry.DaemonPID <= 1 {
			continue
		}
		if entry.RecordedAt.IsZero() {
			entry.RecordedAt = now
		}
		key := lineageEntryKey(entry.PID, entry.StartToken)
		existing, exists := s.entries[key]
		if exists {
			if registryOwnershipConflicts(existing, entry, s.isOpActive) {
				// Never overwrite a foreign daemon's, another active operation's,
				// or another launch's ownership record.
				continue
			}
			if existing.OperationID == entry.OperationID &&
				existing.LaunchID == entry.LaunchID &&
				existing.DaemonInstance == entry.DaemonInstance &&
				existing.DaemonPID == entry.DaemonPID {
				continue
			}
			if existing.LaunchID != "" && entry.LaunchID == "" {
				entry.LaunchID = existing.LaunchID
			}
		}
		if s.hasConflictingAncestorLocked(entry) {
			continue
		}
		if !exists && len(s.entries) >= capLimit && !sweptDeadOnCap {
			// Capacity pruning may remove ONLY positively confirmed ProbeExited
			// entries; ProbeAlive and ProbeUnknown entries are never evicted.
			sweptDeadOnCap = true
			for k, v := range s.entries {
				if s.probe(v.PID, v.StartToken) == ProbeExited {
					delete(s.entries, k)
				}
			}
		}
		entry.ancestorKeys = nil
		s.entries[key] = entry
		changed = true
	}
	if changed {
		s.persistLocked()
	}
}

// snapshotWithActiveOpsAndGuard copies registry entries, live active
// operations, and guard orphan provenance (orphanEntryKeys + revokedOrphanKeys
// + tainted) inside ONE single s.mu acquisition so a concurrent invalidation
// can never interleave between reading registry entries and reading provenance.
func (s *lineageRegistryStore) snapshotWithActiveOpsAndGuard(
	guard *launchGuardState,
	activeOpsFn func() map[string]bool,
) (entries []TrackedLineageEntry, activeOps map[string]bool, orphanKeys map[string]bool, revokedOrphans map[string]bool, guardTainted bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.ensureLoadedLocked()
	entries = make([]TrackedLineageEntry, 0, len(s.entries))
	for _, entry := range s.entries {
		entries = append(entries, TrackedLineageEntry{
			PID:            entry.PID,
			StartToken:     entry.StartToken,
			OperationID:    entry.OperationID,
			LaunchID:       entry.LaunchID,
			DaemonInstance: entry.DaemonInstance,
			DaemonPID:      entry.DaemonPID,
		})
	}
	if activeOpsFn != nil {
		activeOps = activeOpsFn()
	} else {
		activeOps = s.liveActiveOps()
	}
	if guard != nil {
		guardTainted = guard.retired || guard.tainted
		if len(guard.orphanEntryKeys) > 0 {
			orphanKeys = make(map[string]bool, len(guard.orphanEntryKeys))
			for k := range guard.orphanEntryKeys {
				orphanKeys[k] = true
			}
		}
		if len(guard.revokedOrphanKeys) > 0 {
			revokedOrphans = make(map[string]bool, len(guard.revokedOrphanKeys))
			for k := range guard.revokedOrphanKeys {
				revokedOrphans[k] = true
			}
		}
	}
	return entries, activeOps, orphanKeys, revokedOrphans, guardTainted
}

func hasIndependentLaunchEnvProof(p lineageProcessInfo, tags LineageTags, targetInstance string, targetPID int) bool {
	if tags.LaunchID == "" || tags.OperationID == "" || targetInstance == "" || targetPID <= 1 ||
		!p.envKnown() || !p.isManaged() || p.EnvTagConflict {
		return false
	}
	if p.envValue(EnvLaunchID) != tags.LaunchID {
		return false
	}
	if p.envValue(EnvOperationID) != tags.OperationID {
		return false
	}
	if p.envValue(EnvDaemonInstance) != targetInstance {
		return false
	}
	if p.envValue(EnvDaemonPID) != strconv.Itoa(targetPID) {
		return false
	}
	return true
}

// commitLaunchSnapshot atomically revalidates generation, taint, and the
// one-time orphan sweep latch, and inserts approved entries inside ONE single
// s.mu critical section so a concurrent invalidation can never interleave
// between orphan approval and registry insertion.
func (s *lineageRegistryStore) commitLaunchSnapshot(
	guard *launchGuardState,
	gen uint64,
	shouldInvalidate bool,
	claimOrphanSweep bool,
	pgidIndependent []lineageRegistryEntry,
	pgidDependent []lineageRegistryEntry,
	orphanDerived []lineageRegistryEntry,
) {
	s.commitLaunchSnapshotWithOrphanDescendants(
		guard, gen, shouldInvalidate, claimOrphanSweep,
		pgidIndependent, pgidDependent, orphanDerived, nil,
	)
}

func (s *lineageRegistryStore) commitLaunchSnapshotWithOrphanDescendants(
	guard *launchGuardState,
	gen uint64,
	shouldInvalidate bool,
	claimOrphanSweep bool,
	pgidIndependent []lineageRegistryEntry,
	pgidDependent []lineageRegistryEntry,
	orphanSweepEntries []lineageRegistryEntry,
	orphanDescendantEntries []lineageRegistryEntry,
) {
	if s == nil {
		return
	}
	if !shouldInvalidate && !claimOrphanSweep &&
		len(pgidIndependent) == 0 && len(pgidDependent) == 0 &&
		len(orphanSweepEntries) == 0 && len(orphanDescendantEntries) == 0 {
		return
	}
	if s.beforeLockHook != nil {
		s.beforeLockHook()
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	recordTrackedOrphansLocked := func(batch []lineageRegistryEntry) {
		if len(batch) == 0 {
			return
		}
		s.ensureLoadedLocked()
		candidateKeys := make([]string, 0, len(batch))
		for _, entry := range batch {
			key := lineageEntryKey(entry.PID, entry.StartToken)
			if _, existed := s.entries[key]; !existed {
				candidateKeys = append(candidateKeys, key)
			}
		}
		s.recordBatchLocked(batch)
		if guard != nil {
			for _, key := range candidateKeys {
				if _, inserted := s.entries[key]; inserted {
					if guard.orphanEntryKeys == nil {
						guard.orphanEntryKeys = make(map[string]bool)
					}
					guard.orphanEntryKeys[key] = true
				}
			}
		}
	}
	// Filter out any pgidIndependent entry whose seed registry anchor is
	// currently orphan-derived or has been revoked under s.mu, so a concurrent
	// invalidation can never promote an orphan-derived chain to independent.
	filterValidIndependentLocked := func(batch []lineageRegistryEntry) []lineageRegistryEntry {
		if guard == nil || len(batch) == 0 {
			return batch
		}
		kept := make([]lineageRegistryEntry, 0, len(batch))
		for _, entry := range batch {
			if entry.seedAnchorKey != "" {
				if guard.revokedOrphanKeys[entry.seedAnchorKey] || guard.orphanEntryKeys[entry.seedAnchorKey] {
					continue
				}
			}
			entry.seedAnchorKey = ""
			kept = append(kept, entry)
		}
		return kept
	}
	if guard != nil {
		if guard.retired {
			return
		}
		if shouldInvalidate {
			// Taint is a monotonic safety latch: even a delayed scan observing
			// leader reuse or contamination must permanently latch taint and
			// revoke any previously admitted disputed orphan-derived records
			// AND all transitive descendants derived from them.
			guard.tainted = true
			guard.orphanSweepClosed = true
			s.revokeGuardOrphansLocked(guard)
			if gen > 0 && gen < guard.lastCommittedGen {
				return
			}
			if gen > guard.lastCommittedGen {
				guard.lastCommittedGen = gen
			}
			// Birth-verified, PGID-independent records (for example a
			// replacement child carrying LINGERX_LAUNCH_ID or a birth-verified
			// separate-session parent chain) do not depend on the launch PGID
			// and are preserved across PGID drain/taint — excluding any entry
			// seeded from a revoked/disputed orphan anchor.
			validIndep := filterValidIndependentLocked(pgidIndependent)
			if len(validIndep) > 0 {
				s.recordBatchLocked(validIndep)
			}
			return
		}
		if gen > 0 && gen < guard.lastCommittedGen {
			// Reject stale generation completely at commit.
			return
		}
		if gen > guard.lastCommittedGen {
			guard.lastCommittedGen = gen
		}
		validIndep := filterValidIndependentLocked(pgidIndependent)
		if len(validIndep) > 0 {
			s.recordBatchLocked(validIndep)
			if len(guard.orphanEntryKeys) > 0 {
				for _, entry := range validIndep {
					delete(guard.orphanEntryKeys, lineageEntryKey(entry.PID, entry.StartToken))
				}
			}
		}
		if !guard.tainted {
			s.recordBatchLocked(pgidDependent)
			// Transitive descendants of already-admitted orphan entries inherit
			// orphan provenance so a later taint revokes the entire chain.
			recordTrackedOrphansLocked(orphanDescendantEntries)
		}
		if claimOrphanSweep && !guard.tainted && !guard.orphanSweepClosed {
			guard.orphanSweepClosed = true
			recordTrackedOrphansLocked(orphanSweepEntries)
		}
		return
	}
	toInsert := make([]lineageRegistryEntry, 0, len(pgidIndependent)+len(pgidDependent)+len(orphanSweepEntries)+len(orphanDescendantEntries))
	toInsert = append(toInsert, pgidIndependent...)
	toInsert = append(toInsert, pgidDependent...)
	toInsert = append(toInsert, orphanDescendantEntries...)
	if claimOrphanSweep {
		toInsert = append(toInsert, orphanSweepEntries...)
	}
	s.recordBatchLocked(toInsert)
}

func (s *lineageRegistryStore) snapshotEntries() []lineageRegistryEntry {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.ensureLoadedLocked()
	out := make([]lineageRegistryEntry, 0, len(s.entries))
	for _, entry := range s.entries {
		out = append(out, entry)
	}
	return out
}

// snapshotWith copies current tracked lineage entries and invokes fn inside the
// same s.mu critical section so callers can read live active operations at the
// exact same linearization point without any interleaved recordBatch writes.
// Lock ordering invariant: s.mu -> activeOperations (never reversed).
func (s *lineageRegistryStore) snapshotWith(fn func(entries []TrackedLineageEntry)) {
	if fn == nil {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.ensureLoadedLocked()
	out := make([]TrackedLineageEntry, 0, len(s.entries))
	for _, entry := range s.entries {
		out = append(out, TrackedLineageEntry{
			PID:            entry.PID,
			StartToken:     entry.StartToken,
			OperationID:    entry.OperationID,
			LaunchID:       entry.LaunchID,
			DaemonInstance: entry.DaemonInstance,
			DaemonPID:      entry.DaemonPID,
		})
	}
	fn(out)
}

func (s *lineageRegistryStore) snapshotWithActiveOps(activeOpsFn func() map[string]bool) ([]TrackedLineageEntry, map[string]bool) {
	var entries []TrackedLineageEntry
	var activeOps map[string]bool
	s.snapshotWith(func(snap []TrackedLineageEntry) {
		entries = snap
		if activeOpsFn != nil {
			activeOps = activeOpsFn()
		} else {
			activeOps = s.liveActiveOps()
		}
	})
	return entries, activeOps
}

func (s *lineageRegistryStore) pruneDead(
	liveByPID map[int]lineageProcessInfo,
	protectedKeys map[string]bool,
	probeFn func(pid int, startToken string) ProcessProbeStatus,
) {
	if probeFn == nil {
		probeFn = probeProcessIdentity
	}
	s.mu.Lock()
	s.ensureLoadedLocked()
	snapshot := make([]lineageRegistryEntry, 0, len(s.entries))
	for _, entry := range s.entries {
		snapshot = append(snapshot, entry)
	}
	s.mu.Unlock()

	toDelete := make(map[string]string)
	for _, entry := range snapshot {
		key := lineageEntryKey(entry.PID, entry.StartToken)
		if protectedKeys[key] {
			continue
		}
		if liveByPID != nil {
			if p, ok := liveByPID[entry.PID]; ok {
				if p.StartToken != "" && p.StartToken != entry.StartToken {
					// Positively observed the PID now belongs to a different process.
					toDelete[key] = entry.StartToken
				}
				// Otherwise positively observed alive with matching StartToken (or
				// unknown token): never delete.
				continue
			}
		}
		// Single-scan miss (!ok) or liveByPID==nil: deletion is permitted ONLY
		// when direct identity probing positively returns ProbeExited (ESRCH,
		// zombie, or a different StartToken). ProbeAlive and ProbeUnknown MUST
		// preserve the survivor entry for future verification.
		if probeFn(entry.PID, entry.StartToken) == ProbeExited {
			toDelete[key] = entry.StartToken
		}
	}
	if len(toDelete) == 0 {
		return
	}

	s.mu.Lock()
	defer s.mu.Unlock()
	changed := false
	for key, expectedToken := range toDelete {
		if cur, exists := s.entries[key]; exists && cur.StartToken == expectedToken {
			delete(s.entries, key)
			changed = true
		}
	}
	if changed {
		s.persistLocked()
	}
}

func ancestorRegistryKeys(ancestors []lineageProcessInfo) []string {
	if len(ancestors) == 0 {
		return nil
	}
	keys := make([]string, 0, len(ancestors))
	for _, anc := range ancestors {
		if anc.PID > 1 && anc.StartToken != "" {
			keys = append(keys, lineageEntryKey(anc.PID, anc.StartToken))
		}
	}
	return keys
}

func trackLineageProcessPlatform(pid int, expectedStartToken string, tags LineageTags) {
	trackLineageProcessIntoStore(pid, expectedStartToken, tags, inspectLiveLineageProcess, lineageRegistry)
}

func trackLineageProcessIntoStore(
	pid int,
	expectedStartToken string,
	tags LineageTags,
	inspectFn func(int) (lineageProcessInfo, bool),
	store *lineageRegistryStore,
) {
	if pid <= 1 || inspectFn == nil || store == nil {
		return
	}
	if tags.DaemonInstance == "" {
		tags.DaemonInstance = CurrentDaemonInstanceID()
	}
	if tags.DaemonPID <= 1 {
		tags.DaemonPID = os.Getpid()
	}
	liveProc, ok := inspectFn(pid)
	if !ok || liveProc.StartToken == "" {
		return
	}
	if expectedStartToken != "" && liveProc.StartToken != expectedStartToken {
		return
	}
	if liveProc.EnvTagConflict {
		return
	}
	if processOwnedByDifferentOrMissingDaemon(liveProc, tags.DaemonInstance, tags.DaemonPID) {
		return
	}
	if tags.OperationID != "" && hasOtherOpEnv(liveProc, tags.OperationID) {
		return
	}
	// Read registry entries and live activeOps atomically inside store.mu so no
	// concurrent recordBatch can interleave between the two reads; recordBatch
	// also re-checks live isOpActive under store.mu.
	liveAncInfos, _ := walkLiveLineageAncestors(liveProc, inspectFn)
	existingTracked, activeOps := store.snapshotWithActiveOps(nil)
	regIndex := indexRegistryEntriesByIdentity(existingTracked)
	if len(activeOps) > 0 {
		if tags.OperationID == "" && hasOtherActiveOpEnv(liveProc, "", activeOps) {
			return
		}
		if hasOtherActiveRegistryOp(liveProc.PID, liveProc.StartToken, tags.OperationID, activeOps, regIndex) {
			return
		}
		for _, anc := range liveAncInfos {
			if hasOtherActiveOpEnv(anc, tags.OperationID, activeOps) ||
				hasOtherActiveRegistryOp(anc.PID, anc.StartToken, tags.OperationID, activeOps, regIndex) {
				return
			}
		}
	}
	store.recordBatch([]lineageRegistryEntry{{
		PID:            pid,
		StartToken:     liveProc.StartToken,
		OperationID:    tags.OperationID,
		LaunchID:       tags.LaunchID,
		DaemonInstance: tags.DaemonInstance,
		DaemonPID:      tags.DaemonPID,
		RecordedAt:     time.Now().UTC(),
		ancestorKeys:   ancestorRegistryKeys(liveAncInfos),
	}})
}

func snapshotLineageDescendantsPlatform(rootPID int, rootStartToken string, tags LineageTags) {
	if rootStartToken == "" {
		rootPID = 0
	}
	if rootPID <= 1 && tags.OperationID == "" {
		return
	}
	snapshot, err := snapshotLineageProcesses()
	if err != nil || len(snapshot) == 0 {
		return
	}
	snapshotLineageDescendantsFromSnapshot(rootPID, rootStartToken, tags, os.Getpid(), snapshot, lineageRegistry)
}

func snapshotLaunchDescendantsPlatform(pgid, rootPID int, immutableRootToken string, rootExited bool, tags LineageTags, guard *launchGuardState) {
	sharedLaunchWatcher.snapshotNow(pgid, rootPID, immutableRootToken, rootExited, tags, guard)
}

func startTokenNotBefore(candidate, root string) bool {
	if candidate == "" || root == "" {
		return false
	}
	cSecStr, cFracStr, cDot := strings.Cut(candidate, ".")
	rSecStr, rFracStr, rDot := strings.Cut(root, ".")
	if cDot != rDot {
		return false
	}
	cSec, err1 := strconv.ParseUint(cSecStr, 10, 64)
	rSec, err2 := strconv.ParseUint(rSecStr, 10, 64)
	if err1 != nil || err2 != nil {
		return false
	}
	if !cDot {
		return cSec >= rSec
	}
	cFrac, err3 := strconv.ParseUint(cFracStr, 10, 64)
	rFrac, err4 := strconv.ParseUint(rFracStr, 10, 64)
	if err3 != nil || err4 != nil {
		return false
	}
	return cSec > rSec || (cSec == rSec && cFrac >= rFrac)
}

// snapshotLaunchDescendantsFromSnapshot records verified descendants for a
// tracked launch created by process.Start with an exclusive Setpgid process
// group (pgid == rootPID).
//
// In addition to standard env-tagged descendants, it:
//   - pins live birth-verified parent chains ACROSS PGIDs (capturing children
//     that call setsid()/setpgid(), including macOS SIP Apple binaries with
//     completely unreadable Env) while respecting all daemon/op/resident/start-
//     token vetoes; and
//   - permanently invalidates a launch's PGID as soon as leader reuse, PGID
//     drain (zero members), or foreign/other-op contamination is observed, and
//     closes one-time post-root-exit PGID orphan adoption immediately after the
//     first root-gone transition so later snapshots never misattribute an
//     unrelated PPID=1 orphan by PGID.
func snapshotLaunchDescendantsFromSnapshot(
	pgid int,
	rootPID int,
	immutableRootToken string,
	rootExited bool,
	tags LineageTags,
	selfPID int,
	snapshot []lineageProcessInfo,
	store *lineageRegistryStore,
	isProtectedResident func(pid int, opID string, ancestorPIDs []int) bool,
) {
	if store == nil {
		return
	}
	var guard *launchGuardState
	if pgid > 1 && tags.OperationID != "" {
		guard = store.fallbackGuard(tags.OperationID, pgid, immutableRootToken)
	}
	snapshotLaunchDescendantsFromSnapshotWithGuard(
		pgid, rootPID, immutableRootToken, rootExited, tags, selfPID, snapshot, store, isProtectedResident, guard, true,
	)
}

func snapshotLaunchDescendantsFromSnapshotWithGuard(
	pgid int,
	rootPID int,
	immutableRootToken string,
	rootExited bool,
	tags LineageTags,
	selfPID int,
	snapshot []lineageProcessInfo,
	store *lineageRegistryStore,
	isProtectedResident func(pid int, opID string, ancestorPIDs []int) bool,
	guard *launchGuardState,
	serialize bool,
) {
	if len(snapshot) == 0 || store == nil {
		return
	}
	if guard != nil && serialize {
		guard.scanMu.Lock()
		defer guard.scanMu.Unlock()
	}
	var gen uint64
	if guard != nil {
		gen = guard.nextGen.Add(1)
	}

	// Only run operation-wide snapshot fallback for legacy guard/launchID-less
	// callers; launch-scoped snapshots must never adopt sibling launches sharing
	// the same OperationID.
	if tags.LaunchID == "" {
		liveRootPID := rootPID
		liveRootToken := immutableRootToken
		if rootExited || liveRootToken == "" {
			liveRootPID = 0
			liveRootToken = ""
		}
		snapshotLineageDescendantsFromSnapshot(liveRootPID, liveRootToken, tags, selfPID, snapshot, store)
	}

	if (tags.OperationID == "" && tags.LaunchID == "") || immutableRootToken == "" || rootPID <= 1 {
		return
	}
	byPID := make(map[int]lineageProcessInfo, len(snapshot))
	for _, p := range snapshot {
		byPID[p.PID] = p
	}
	targetInstance := tags.DaemonInstance
	if targetInstance == "" {
		targetInstance = CurrentDaemonInstanceID()
	}
	targetPID := tags.DaemonPID
	if targetPID <= 1 {
		targetPID = selfPID
	}
	selfAncestors := buildAncestors(selfPID, byPID)
	selfPGID := byPID[selfPID].PGID
	targetDaemonPGID := byPID[targetPID].PGID
	if isProtectedResident == nil {
		isProtectedResident = isProtectedByLiveResident
	}

	existingEntries, activeOps, priorOrphanKeys, priorRevokedOrphans, guardAlreadyTainted := store.snapshotWithActiveOpsAndGuard(guard, nil)
	regIndex := indexRegistryEntriesByIdentity(existingEntries)

	rootProc, rootExists := byPID[rootPID]
	rootReused := rootExists && !isVerifiedRootProcess(rootProc, rootPID, immutableRootToken)
	rootAliveVerified := !rootExited && rootExists && isVerifiedRootProcess(rootProc, rootPID, immutableRootToken)

	// Compute PGID contamination across snapshot for foreign/other-op/resident
	// safety checks, and latch permanent PGID taint on leader reuse, PGID drain
	// (zero members), or contamination (committed atomically under store.mu).
	pgidContaminated := make(map[int]bool)
	otherActiveOpPGIDs := make(map[int]bool)
	targetOpPGIDs := make(map[int]bool)
	pgidMembersCount := 0
	for _, p := range snapshot {
		if p.PGID <= 1 {
			continue
		}
		if p.PGID == pgid {
			pgidMembersCount++
		}
		if tags.OperationID != "" && p.envKnown() && p.isManaged() && p.envValue(EnvOperationID) == tags.OperationID &&
			!hasOtherLaunchEnv(p, tags.LaunchID) &&
			!processOwnedByDifferentOrMissingDaemon(p, targetInstance, targetPID) &&
			!hasOtherActiveRegistryOp(p.PID, p.StartToken, tags.OperationID, activeOps, regIndex) {
			targetOpPGIDs[p.PGID] = true
		}
		if p.EnvTagConflict ||
			processOwnedByDifferentOrMissingDaemon(p, targetInstance, targetPID) ||
			hasForeignRegistryDaemon(p.PID, p.StartToken, targetInstance, targetPID, regIndex) ||
			(tags.OperationID != "" && hasOtherOpEnv(p, tags.OperationID)) ||
			hasOtherLaunchEnv(p, tags.LaunchID) ||
			hasOtherRegistryLaunch(p.PID, p.StartToken, tags.LaunchID, regIndex) ||
			hasOtherActiveRegistryOp(p.PID, p.StartToken, tags.OperationID, activeOps, regIndex) ||
			(!isVerifiedRootProcess(p, rootPID, immutableRootToken) && isProtectedResident(p.PID, p.envValue(EnvOperationID), collectAncestorsSlice(p.PID, byPID))) {
			pgidContaminated[p.PGID] = true
		}
		if len(activeOps) > 0 && p.PGID != selfPGID && p.PGID != targetDaemonPGID {
			if hasOtherActiveOpEnv(p, tags.OperationID, activeOps) ||
				hasOtherActiveRegistryOp(p.PID, p.StartToken, tags.OperationID, activeOps, regIndex) {
				if p.PID == p.PGID || !targetOpPGIDs[p.PGID] {
					otherActiveOpPGIDs[p.PGID] = true
				}
			}
		}
	}

	pgidUsable := pgid > 1 && pgid != selfPID && pgid != selfPGID && pgid != targetDaemonPGID
	shouldInvalidate := false
	if pgidUsable {
		if rootReused || pgidMembersCount == 0 || pgidContaminated[pgid] || guardAlreadyTainted || store.isLaunchGuardTainted(guard) {
			shouldInvalidate = true
			pgidUsable = false
		}
	}

	isLaunchDescendantVetoed := func(p lineageProcessInfo) bool {
		if p.PID <= 1 || p.PID == selfPID || selfAncestors[p.PID] || p.isDaemonBinary() || p.EnvTagConflict {
			return true
		}
		if p.StartToken == "" {
			return true
		}
		if p.PID == rootPID && !isVerifiedRootProcess(p, rootPID, immutableRootToken) {
			return true
		}
		if processOwnedByDifferentOrMissingDaemon(p, targetInstance, targetPID) ||
			hasForeignRegistryDaemon(p.PID, p.StartToken, targetInstance, targetPID, regIndex) {
			return true
		}
		if (tags.OperationID != "" && hasOtherOpEnv(p, tags.OperationID)) ||
			hasOtherLaunchEnv(p, tags.LaunchID) ||
			hasOtherRegistryLaunch(p.PID, p.StartToken, tags.LaunchID, regIndex) ||
			hasOtherActiveRegistryOp(p.PID, p.StartToken, tags.OperationID, activeOps, regIndex) {
			return true
		}
		if p.PGID > 1 && p.PGID != pgid && (p.PGID == selfPGID || p.PGID == targetDaemonPGID || otherActiveOpPGIDs[p.PGID]) {
			return true
		}
		for _, anc := range collectAncestorInfos(p.PID, byPID) {
			if anc.PID == rootPID && !isVerifiedRootProcess(anc, rootPID, immutableRootToken) {
				return true
			}
			if anc.EnvTagConflict ||
				processOwnedByDifferentOrMissingDaemon(anc, targetInstance, targetPID) ||
				hasForeignRegistryDaemon(anc.PID, anc.StartToken, targetInstance, targetPID, regIndex) ||
				hasOtherLaunchEnv(anc, tags.LaunchID) ||
				hasOtherRegistryLaunch(anc.PID, anc.StartToken, tags.LaunchID, regIndex) ||
				hasOtherActiveOpEnv(anc, tags.OperationID, activeOps) ||
				hasOtherActiveRegistryOp(anc.PID, anc.StartToken, tags.OperationID, activeOps, regIndex) {
				return true
			}
			if anc.PGID > 1 && anc.PGID != pgid && otherActiveOpPGIDs[anc.PGID] {
				return true
			}
			if !isVerifiedRootProcess(anc, rootPID, immutableRootToken) &&
				isProtectedResident(anc.PID, anc.envValue(EnvOperationID), nil) {
				return true
			}
		}
		return isProtectedResident(p.PID, p.envValue(EnvOperationID), collectAncestorsSlice(p.PID, byPID))
	}

	isPinEligibleChild := func(p lineageProcessInfo) (eligible bool, dependsOnLaunchPGID bool) {
		if isLaunchDescendantVetoed(p) {
			return false, false
		}
		if p.envKnown() {
			return true, false
		}
		// Strictly unreadable environment (e.g., macOS SIP Apple binaries with
		// nil Env and no tag conflict) may be pinned ONLY when its process group
		// is uncontaminated (for the launch's own PGID, only while !tainted; for
		// a child's separate PGID from setsid/setpgid, only while uncontaminated).
		if !p.EnvReadFailed || len(p.Env) != 0 || p.EnvTagConflict {
			return false, false
		}
		if p.PGID == pgid {
			if !pgidUsable {
				return false, false
			}
			return true, true
		}
		if p.PGID > 1 && (p.PGID == selfPGID || p.PGID == targetDaemonPGID || pgidContaminated[p.PGID]) {
			return false, false
		}
		return true, false
	}

	verifiedTree := make(map[int]lineageProcessInfo)
	verifiedOrphanDerived := make(map[int]bool)
	verifiedSeedAnchor := make(map[int]string)
	pinnedIndependent := make(map[int]lineageProcessInfo)
	pinnedPGIDDependent := make(map[int]lineageProcessInfo)
	pinnedOrphanSweep := make(map[int]lineageProcessInfo)
	pinnedOrphanDescendants := make(map[int]lineageProcessInfo)

	if rootAliveVerified && !isLaunchDescendantVetoed(rootProc) {
		verifiedTree[rootPID] = rootProc
		if tags.LaunchID != "" {
			pinnedIndependent[rootPID] = rootProc
		}
	}
	// Seed verifiedTree strictly from already birth-verified entries belonging
	// to THIS launch (LaunchID when present, or OperationID for legacy callers)
	// across ALL PGIDs so cross-PGID descendants continue to have their own
	// children pinned even after root exits, without ever stealing siblings.
	// Preserve orphan-derived provenance AND the seed registry anchor key so
	// transitive descendants cannot be promoted to PGID-independent if their
	// anchor was orphan-derived or concurrently revoked.
	for _, p := range snapshot {
		if _, exists := verifiedTree[p.PID]; exists || p.StartToken == "" {
			continue
		}
		if isLaunchDescendantVetoed(p) {
			continue
		}
		entryKey := lineageEntryKey(p.PID, p.StartToken)
		if tags.LaunchID != "" {
			if hasIndependentLaunchEnvProof(p, tags, targetInstance, targetPID) {
				verifiedTree[p.PID] = p
				pinnedIndependent[p.PID] = p
			} else if !priorRevokedOrphans[entryKey] && hasRegistryEntryForLaunch(regIndex, p.PID, p.StartToken, tags.LaunchID, tags.OperationID, targetInstance, targetPID) {
				verifiedTree[p.PID] = p
				verifiedSeedAnchor[p.PID] = entryKey
				if priorOrphanKeys[entryKey] {
					verifiedOrphanDerived[p.PID] = true
				}
			}
		} else {
			if !priorRevokedOrphans[entryKey] && hasMatchingOwnerRegistryEntry(p.PID, p.StartToken, tags.OperationID, "", targetInstance, targetPID, true, regIndex) {
				verifiedTree[p.PID] = p
				verifiedSeedAnchor[p.PID] = entryKey
				if priorOrphanKeys[entryKey] {
					verifiedOrphanDerived[p.PID] = true
				}
			} else if p.envKnown() && p.isManaged() && p.envValue(EnvOperationID) == tags.OperationID {
				verifiedTree[p.PID] = p
			}
		}
	}

	expandVerifiedTree := func(asOrphanSweep bool) {
		for changed := true; changed; {
			changed = false
			for _, p := range snapshot {
				if _, seen := verifiedTree[p.PID]; seen {
					continue
				}
				parent, parentVerified := verifiedTree[p.PPID]
				if !parentVerified {
					continue
				}
				if !startTokenNotBefore(p.StartToken, parent.StartToken) || !startTokenNotBefore(p.StartToken, immutableRootToken) {
					continue
				}
				eligible, dependsPGID := isPinEligibleChild(p)
				if !eligible {
					continue
				}
				verifiedTree[p.PID] = p
				independentProof := hasIndependentLaunchEnvProof(p, tags, targetInstance, targetPID)
				if !independentProof && verifiedSeedAnchor[parent.PID] != "" {
					verifiedSeedAnchor[p.PID] = verifiedSeedAnchor[parent.PID]
				}
				fromOrphan := !independentProof && (asOrphanSweep || verifiedOrphanDerived[parent.PID])
				switch {
				case asOrphanSweep && !independentProof:
					verifiedOrphanDerived[p.PID] = true
					pinnedOrphanSweep[p.PID] = p
				case fromOrphan:
					verifiedOrphanDerived[p.PID] = true
					pinnedOrphanDescendants[p.PID] = p
				case dependsPGID && !independentProof:
					pinnedPGIDDependent[p.PID] = p
				default:
					pinnedIndependent[p.PID] = p
				}
				changed = true
			}
		}
	}

	expandVerifiedTree(false)

	// One-time exclusive-PGID orphan adoption when root exited before the first
	// descendant snapshot ran (e.g., a fast-exiting shell wrapper that forked a
	// SIP /bin/sleep in its exclusive PGID). Claiming the sweep and inserting
	// orphan-derived entries occur atomically inside commitLaunchSnapshot under
	// store.mu, so concurrent tainting or stale generations always reject them.
	claimOrphanSweep := false
	if !rootExists && pgidUsable && (guard == nil || store.isLaunchGuardOrphanAdoptAllowed(guard)) {
		claimOrphanSweep = true
		for _, p := range snapshot {
			if p.PPID != 1 || p.PGID != pgid {
				continue
			}
			if _, seen := verifiedTree[p.PID]; seen {
				continue
			}
			if !p.EnvReadFailed || len(p.Env) != 0 || p.EnvTagConflict {
				continue
			}
			if !startTokenNotBefore(p.StartToken, immutableRootToken) {
				continue
			}
			eligible, _ := isPinEligibleChild(p)
			if !eligible {
				continue
			}
			verifiedTree[p.PID] = p
			verifiedOrphanDerived[p.PID] = true
			pinnedOrphanSweep[p.PID] = p
		}
		if len(pinnedOrphanSweep) > 0 {
			expandVerifiedTree(true)
		}
	}

	now := time.Now().UTC()
	toEntries := func(src map[int]lineageProcessInfo) []lineageRegistryEntry {
		if len(src) == 0 {
			return nil
		}
		batch := make([]lineageRegistryEntry, 0, len(src))
		for _, p := range src {
			batch = append(batch, lineageRegistryEntry{
				PID:            p.PID,
				StartToken:     p.StartToken,
				OperationID:    tags.OperationID,
				LaunchID:       tags.LaunchID,
				DaemonInstance: targetInstance,
				DaemonPID:      targetPID,
				RecordedAt:     now,
				ancestorKeys:   ancestorRegistryKeys(collectAncestorInfos(p.PID, byPID)),
				seedAnchorKey:  verifiedSeedAnchor[p.PID],
			})
		}
		return batch
	}

	store.commitLaunchSnapshotWithOrphanDescendants(
		guard,
		gen,
		shouldInvalidate,
		claimOrphanSweep,
		toEntries(pinnedIndependent),
		toEntries(pinnedPGIDDependent),
		toEntries(pinnedOrphanSweep),
		toEntries(pinnedOrphanDescendants),
	)
}

func registryEntriesAsTracked(entries []lineageRegistryEntry) []TrackedLineageEntry {
	if len(entries) == 0 {
		return nil
	}
	out := make([]TrackedLineageEntry, 0, len(entries))
	for _, entry := range entries {
		out = append(out, TrackedLineageEntry{
			PID:            entry.PID,
			StartToken:     entry.StartToken,
			OperationID:    entry.OperationID,
			LaunchID:       entry.LaunchID,
			DaemonInstance: entry.DaemonInstance,
			DaemonPID:      entry.DaemonPID,
		})
	}
	return out
}

func trackedEntriesForTarget(
	regIndex map[lineageTargetKey][]TrackedLineageEntry,
	pid int,
	startToken string,
) []TrackedLineageEntry {
	if startToken == "" || len(regIndex) == 0 {
		return nil
	}
	return regIndex[lineageTargetKey{pid: pid, startToken: startToken}]
}

func hasDifferentDaemonInstance(a, b string) bool {
	return a != "" && b != "" && a != b
}

func hasForeignRegistryDaemon(
	pid int,
	startToken string,
	targetInstance string,
	targetPID int,
	regIndex map[lineageTargetKey][]TrackedLineageEntry,
) bool {
	for _, entry := range trackedEntriesForTarget(regIndex, pid, startToken) {
		if hasDifferentDaemonInstance(entry.DaemonInstance, targetInstance) {
			return true
		}
		if entry.DaemonPID > 1 && targetPID > 1 && entry.DaemonPID != targetPID {
			return true
		}
	}
	return false
}

func snapshotLineageDescendantsFromSnapshot(
	rootPID int,
	rootStartToken string,
	tags LineageTags,
	selfPID int,
	snapshot []lineageProcessInfo,
	store *lineageRegistryStore,
) {
	if (rootPID <= 1 && tags.OperationID == "") || len(snapshot) == 0 || store == nil {
		return
	}
	byPID := make(map[int]lineageProcessInfo, len(snapshot))
	for _, p := range snapshot {
		byPID[p.PID] = p
	}
	targetInstance := tags.DaemonInstance
	if targetInstance == "" {
		targetInstance = CurrentDaemonInstanceID()
	}
	targetPID := tags.DaemonPID
	if targetPID <= 1 {
		targetPID = selfPID
	}
	ancestors := buildAncestors(selfPID, byPID)
	// Read existing registry entries and live activeOps atomically inside
	// store.mu; store.recordBatch also re-checks live isOpActive under store.mu.
	existingEntries, activeOps := store.snapshotWithActiveOps(nil)
	regIndex := indexRegistryEntriesByIdentity(existingEntries)

	selfPGID := byPID[selfPID].PGID
	targetDaemonPGID := byPID[targetPID].PGID
	targetOpPGIDs := make(map[int]bool)
	if tags.OperationID != "" {
		for _, p := range snapshot {
			if p.PGID <= 1 || p.PGID == selfPGID || p.PGID == targetDaemonPGID {
				continue
			}
			if p.envKnown() && p.isManaged() && p.envValue(EnvOperationID) == tags.OperationID &&
				!processOwnedByDifferentOrMissingDaemon(p, targetInstance, targetPID) &&
				!hasOtherActiveRegistryOp(p.PID, p.StartToken, tags.OperationID, activeOps, regIndex) {
				targetOpPGIDs[p.PGID] = true
			}
		}
	}
	otherActiveOpPGIDs := make(map[int]bool)
	if len(activeOps) > 0 {
		for _, p := range snapshot {
			if p.PGID <= 1 || p.PGID == selfPGID || p.PGID == targetDaemonPGID {
				continue
			}
			belongsToOtherActiveOp := hasOtherActiveOpEnv(p, tags.OperationID, activeOps) ||
				hasOtherActiveRegistryOp(p.PID, p.StartToken, tags.OperationID, activeOps, regIndex)
			if !belongsToOtherActiveOp {
				continue
			}
			if p.PID == p.PGID || !targetOpPGIDs[p.PGID] {
				otherActiveOpPGIDs[p.PGID] = true
			}
		}
	}

	matched := make(map[int]matchedLineageTarget)
	isForeignOrOtherOp := func(p lineageProcessInfo) bool {
		if processOwnedByDifferentOrMissingDaemon(p, targetInstance, targetPID) {
			return true
		}
		if hasForeignRegistryDaemon(p.PID, p.StartToken, targetInstance, targetPID, regIndex) {
			return true
		}
		if tags.OperationID != "" {
			if hasOtherOpEnv(p, tags.OperationID) {
				return true
			}
		} else if hasOtherActiveOpEnv(p, "", activeOps) {
			return true
		}
		if hasOtherActiveRegistryOp(p.PID, p.StartToken, tags.OperationID, activeOps, regIndex) {
			return true
		}
		if p.PGID > 1 && otherActiveOpPGIDs[p.PGID] {
			return true
		}
		for _, anc := range collectAncestorInfos(p.PID, byPID) {
			if processOwnedByDifferentOrMissingDaemon(anc, targetInstance, targetPID) {
				return true
			}
			if hasForeignRegistryDaemon(anc.PID, anc.StartToken, targetInstance, targetPID, regIndex) {
				return true
			}
			if hasOtherActiveOpEnv(anc, tags.OperationID, activeOps) {
				return true
			}
			if hasOtherActiveRegistryOp(anc.PID, anc.StartToken, tags.OperationID, activeOps, regIndex) {
				return true
			}
			if anc.PGID > 1 && otherActiveOpPGIDs[anc.PGID] {
				return true
			}
		}
		return false
	}
	// Never seed or expand through an exited or reused rootPID: rootPID is
	// trusted ONLY when rootStartToken is non-empty and matches the live
	// process's immutable birth StartToken.
	isUnverifiedRoot := func(p lineageProcessInfo) bool {
		return rootPID > 1 && p.PID == rootPID && !isVerifiedRootProcess(p, rootPID, rootStartToken)
	}
	if rootPID > 1 && rootStartToken != "" {
		if p, ok := byPID[rootPID]; ok &&
			isVerifiedRootProcess(p, rootPID, rootStartToken) &&
			p.PID != selfPID && !ancestors[p.PID] && !p.isDaemonBinary() && !isForeignOrOtherOp(p) {
			var rootOps map[string]bool
			if op := tags.OperationID; op != "" {
				rootOps = map[string]bool{op: true}
			} else if op := p.envValue(EnvOperationID); op != "" {
				rootOps = map[string]bool{op: true}
			}
			matched[p.PID] = matchedLineageTarget{info: p, ownership: OwnershipNativeLease, matchedOps: rootOps}
		}
	}
	if tags.OperationID != "" {
		for _, p := range snapshot {
			if p.PID <= 1 || p.PID == selfPID || ancestors[p.PID] || p.isDaemonBinary() {
				continue
			}
			if !p.envKnown() || !p.isManaged() || p.envValue(EnvOperationID) != tags.OperationID {
				continue
			}
			// Never match or relabel a process belonging to a foreign daemon,
			// missing an authoritative local owner PID, or under another active op.
			if isForeignOrOtherOp(p) {
				continue
			}
			matched[p.PID] = matchedLineageTarget{
				info:       p,
				ownership:  OwnershipManagedEnv,
				matchedOps: map[string]bool{tags.OperationID: true},
			}
		}
		for _, entry := range existingEntries {
			if entry.OperationID != tags.OperationID {
				continue
			}
			if entry.DaemonPID <= 1 || entry.DaemonPID != targetPID {
				continue
			}
			if entry.DaemonInstance != "" && targetInstance != "" && entry.DaemonInstance != targetInstance {
				continue
			}
			if p, ok := byPID[entry.PID]; ok && p.StartToken == entry.StartToken && p.PID != selfPID && !ancestors[p.PID] && !p.isDaemonBinary() && !isForeignOrOtherOp(p) {
				matched[p.PID] = matchedLineageTarget{
					info:       p,
					ownership:  OwnershipNativeLease,
					matchedOps: map[string]bool{tags.OperationID: true},
				}
			}
		}
	}
	if len(matched) == 0 {
		return
	}
	// Expand descendants strictly within the target daemon and operation boundary:
	// never absorb a child whose environment could not be read (EnvReadFailed=true),
	// a child tagged with a foreign daemon, missing ownerPID, another operation
	// (via live env, lineage registry, ancestors, or PGID), or any descendant of
	// an exited/reused rootPID.
	allowChild := func(p lineageProcessInfo, parent matchedLineageTarget) bool {
		if !p.envKnown() {
			return false
		}
		if !canInheritFromParentOps(p, parent.matchedOps) {
			return false
		}
		if isUnverifiedRoot(p) || isForeignOrOtherOp(p) {
			return false
		}
		for _, anc := range collectAncestorInfos(p.PID, byPID) {
			if isUnverifiedRoot(anc) {
				return false
			}
		}
		return true
	}
	expandDescendantsFiltered(snapshot, matched, selfPID, ancestors, allowChild)
	now := time.Now().UTC()
	batch := make([]lineageRegistryEntry, 0, len(matched))
	for _, target := range matched {
		p := target.info
		if isUnverifiedRoot(p) || isForeignOrOtherOp(p) {
			continue
		}
		// Never pre-register an unreadable-env non-root process from PPID/PGID
		// proximity; only the birth-verified root itself or descendants with
		// verified readable environment (EnvReadFailed=false) may be recorded.
		if !p.envKnown() && !isVerifiedRootProcess(p, rootPID, rootStartToken) {
			continue
		}
		batch = append(batch, lineageRegistryEntry{
			PID:            p.PID,
			StartToken:     p.StartToken,
			OperationID:    tags.OperationID,
			DaemonInstance: targetInstance,
			DaemonPID:      targetPID,
			RecordedAt:     now,
			ancestorKeys:   ancestorRegistryKeys(collectAncestorInfos(p.PID, byPID)),
		})
	}
	store.recordBatch(batch)
}

func snapshotOperationLineagePlatform(opID string) {
	snapshotLineageDescendantsPlatform(0, "", LineageTags{
		DaemonInstance: CurrentDaemonInstanceID(),
		DaemonPID:      os.Getpid(),
		OperationID:    opID,
	})
}

func snapshotTrackedLineageEntriesPlatform() []TrackedLineageEntry {
	raw := lineageRegistry.snapshotEntries()
	if len(raw) == 0 {
		return nil
	}
	out := make([]TrackedLineageEntry, 0, len(raw))
	for _, entry := range raw {
		out = append(out, TrackedLineageEntry{
			PID:            entry.PID,
			StartToken:     entry.StartToken,
			OperationID:    entry.OperationID,
			LaunchID:       entry.LaunchID,
			DaemonInstance: entry.DaemonInstance,
			DaemonPID:      entry.DaemonPID,
		})
	}
	return out
}

func snapshotTrackedLineageWithPlatform(fn trackedLineageVisitor) {
	lineageRegistry.snapshotWith(fn)
}
