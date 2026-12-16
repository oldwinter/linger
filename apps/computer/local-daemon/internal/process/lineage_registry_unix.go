//go:build darwin || linux

package process

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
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
	DaemonInstance string    `json:"daemon_instance,omitempty"`
	DaemonPID      int       `json:"daemon_pid,omitempty"`
	RecordedAt     time.Time `json:"recorded_at"`
}

type lineageRegistryStore struct {
	mu        sync.Mutex
	dir       string
	loadedDir string
	entries   map[string]lineageRegistryEntry
}

var lineageRegistry = &lineageRegistryStore{
	entries: make(map[string]lineageRegistryEntry),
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
		if !entry.RecordedAt.IsZero() && entry.RecordedAt.Before(cutoff) {
			continue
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
		if entry.PID <= 1 || entry.StartToken == "" || (!entry.RecordedAt.IsZero() && entry.RecordedAt.Before(cutoff)) {
			delete(s.entries, key)
			continue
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

func registryOwnershipConflicts(existing, incoming lineageRegistryEntry) bool {
	if existing.DaemonInstance != "" && incoming.DaemonInstance != "" && existing.DaemonInstance != incoming.DaemonInstance {
		return true
	}
	if existing.DaemonPID > 1 && incoming.DaemonPID > 1 && existing.DaemonPID != incoming.DaemonPID {
		return true
	}
	if existing.DaemonPID > 1 && incoming.DaemonPID <= 1 {
		return true
	}
	return false
}

func processOwnedByDifferentOrMissingDaemon(p lineageProcessInfo, targetInstance string, targetPID int) bool {
	if !p.isManaged() {
		return false
	}
	ownerInst := p.envValue(EnvDaemonInstance)
	ownerPID, err := strconv.Atoi(p.envValue(EnvDaemonPID))
	if err != nil || ownerPID <= 1 {
		return true
	}
	if ownerInst != "" && targetInstance != "" && ownerInst != targetInstance {
		return true
	}
	if targetPID > 1 && ownerPID != targetPID {
		return true
	}
	return false
}

func (s *lineageRegistryStore) recordBatch(entries []lineageRegistryEntry) {
	if len(entries) == 0 {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.ensureLoadedLocked()
	changed := false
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
			if registryOwnershipConflicts(existing, entry) {
				// Never overwrite a foreign daemon's ownership record with local ownership.
				continue
			}
			if existing.OperationID == entry.OperationID &&
				existing.DaemonInstance == entry.DaemonInstance &&
				existing.DaemonPID == entry.DaemonPID {
				continue
			}
		}
		if !exists && len(s.entries) >= lineageRegistryMaxEntries {
			// Evict oldest entry when bounded capacity is reached.
			var oldestKey string
			var oldestTime time.Time
			for k, v := range s.entries {
				if oldestKey == "" || v.RecordedAt.Before(oldestTime) {
					oldestKey = k
					oldestTime = v.RecordedAt
				}
			}
			if oldestKey != "" {
				delete(s.entries, oldestKey)
			}
		}
		s.entries[key] = entry
		changed = true
	}
	if changed {
		s.persistLocked()
	}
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

func trackLineageProcessPlatform(pid int, tags LineageTags) {
	if pid <= 1 {
		return
	}
	if tags.DaemonInstance == "" {
		tags.DaemonInstance = CurrentDaemonInstanceID()
	}
	if tags.DaemonPID <= 1 {
		tags.DaemonPID = os.Getpid()
	}
	liveProc, ok := inspectLiveLineageProcess(pid)
	if !ok || liveProc.StartToken == "" {
		return
	}
	if processOwnedByDifferentOrMissingDaemon(liveProc, tags.DaemonInstance, tags.DaemonPID) {
		return
	}
	if tags.OperationID != "" && hasOtherOpEnv(liveProc, tags.OperationID) {
		return
	}
	lineageRegistry.recordBatch([]lineageRegistryEntry{{
		PID:            pid,
		StartToken:     liveProc.StartToken,
		OperationID:    tags.OperationID,
		DaemonInstance: tags.DaemonInstance,
		DaemonPID:      tags.DaemonPID,
		RecordedAt:     time.Now().UTC(),
	}})
}

func snapshotLineageDescendantsPlatform(rootPID int, tags LineageTags) {
	if rootPID <= 1 && tags.OperationID == "" {
		return
	}
	snapshot, err := snapshotLineageProcesses()
	if err != nil || len(snapshot) == 0 {
		return
	}
	snapshotLineageDescendantsFromSnapshot(rootPID, tags, os.Getpid(), snapshot, lineageRegistry)
}

func snapshotLineageDescendantsFromSnapshot(
	rootPID int,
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
	matched := make(map[int]matchedLineageTarget)
	activeOps := currentActiveOperationIDs()
	isForeignOrOtherOp := func(p lineageProcessInfo) bool {
		if processOwnedByDifferentOrMissingDaemon(p, targetInstance, targetPID) {
			return true
		}
		if tags.OperationID == "" {
			return false
		}
		if hasOtherOpEnv(p, tags.OperationID) {
			return true
		}
		for _, anc := range collectAncestorInfos(p.PID, byPID) {
			if hasOtherActiveOpEnv(anc, tags.OperationID, activeOps) {
				return true
			}
		}
		return false
	}
	if rootPID > 1 {
		if p, ok := byPID[rootPID]; ok && p.PID != selfPID && !ancestors[p.PID] && !p.isDaemonBinary() && !isForeignOrOtherOp(p) {
			matched[p.PID] = matchedLineageTarget{info: p, ownership: OwnershipNativeLease}
		}
	}
	if tags.OperationID != "" {
		for _, p := range snapshot {
			if p.PID <= 1 || p.PID == selfPID || ancestors[p.PID] || p.isDaemonBinary() {
				continue
			}
			if !p.isManaged() || p.envValue(EnvOperationID) != tags.OperationID {
				continue
			}
			// Never match or relabel a process belonging to a foreign daemon,
			// missing an authoritative local owner PID, or under another active op.
			if isForeignOrOtherOp(p) {
				continue
			}
			matched[p.PID] = matchedLineageTarget{info: p, ownership: OwnershipManagedEnv}
		}
		for _, entry := range store.snapshotEntries() {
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
				matched[p.PID] = matchedLineageTarget{info: p, ownership: OwnershipNativeLease}
			}
		}
	}
	if len(matched) == 0 {
		return
	}
	// Expand descendants strictly within the target daemon and operation boundary:
	// never absorb a child tagged with a foreign daemon, missing ownerPID, or
	// another operation.
	allowChild := func(p lineageProcessInfo) bool {
		return !isForeignOrOtherOp(p)
	}
	expandDescendantsFiltered(snapshot, matched, selfPID, ancestors, allowChild)
	now := time.Now().UTC()
	batch := make([]lineageRegistryEntry, 0, len(matched))
	for _, target := range matched {
		p := target.info
		if isForeignOrOtherOp(p) {
			continue
		}
		batch = append(batch, lineageRegistryEntry{
			PID:            p.PID,
			StartToken:     p.StartToken,
			OperationID:    tags.OperationID,
			DaemonInstance: targetInstance,
			DaemonPID:      targetPID,
			RecordedAt:     now,
		})
	}
	store.recordBatch(batch)
}

func snapshotOperationLineagePlatform(opID string) {
	snapshotLineageDescendantsPlatform(0, LineageTags{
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
			DaemonInstance: entry.DaemonInstance,
			DaemonPID:      entry.DaemonPID,
		})
	}
	return out
}
