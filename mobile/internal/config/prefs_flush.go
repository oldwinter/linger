package config

import (
	"crypto/hmac"
	"errors"
	"fmt"
	"slices"
	"strings"
	"time"
)

type conditionalLegacyDelete struct {
	key           string
	expectedProof []byte
}

type legacyProofSet struct {
	key   string
	proof []byte
}

type pendingPrefsBatch struct {
	writeHosts    bool
	hostsRecords  []storedHostProfile
	writeApp      bool
	appVal        storedPreferences
	writeRoomOrgs bool
	roomOrgsVal   map[string]RoomSidebarOrganization
	legacySets    []legacyProofSet
	legacyDeletes []string
	condDeletes   []conditionalLegacyDelete
}

func buildStoredHostRecords(hosts []HostProfile, proofs map[string][]byte, migrated map[string]bool) []storedHostProfile {
	records := make([]storedHostProfile, len(hosts))
	for i, h := range hosts {
		rec := storedHostProfile{HostProfile: h}
		if proof := proofs[h.ID]; len(proof) > 0 {
			rec.WorkspaceProof = append([]byte(nil), proof...)
			rec.WorkspaceProofMigrated = true
		} else if migrated[h.ID] {
			rec.WorkspaceProofMigrated = true
		}
		records[i] = rec
	}
	return records
}

func cloneRoomOrgsMap(in map[string]RoomSidebarOrganization) map[string]RoomSidebarOrganization {
	if len(in) == 0 {
		return nil
	}
	out := make(map[string]RoomSidebarOrganization, len(in))
	for k, v := range in {
		out[k] = CloneRoomSidebarOrganization(v)
	}
	return out
}

func (s *Store) hasPendingPrefsLocked() bool {
	return s.hostsDirty ||
		s.appDirty ||
		s.roomOrgsDirty ||
		len(s.pendingLegacySets) > 0 ||
		len(s.pendingPrefDeletes) > 0 ||
		len(s.pendingCondDeletes) > 0
}

func (s *Store) appendPendingPrefDeleteLocked(key string) {
	if key == "" {
		return
	}
	if !slices.Contains(s.pendingPrefDeletes, key) {
		s.pendingPrefDeletes = append(s.pendingPrefDeletes, key)
	}
}

func (s *Store) removePendingPrefDeleteLocked(key string) {
	if key == "" {
		return
	}
	s.pendingPrefDeletes = slices.DeleteFunc(s.pendingPrefDeletes, func(k string) bool { return k == key })
	s.pendingCondDeletes = slices.DeleteFunc(s.pendingCondDeletes, func(cd conditionalLegacyDelete) bool { return cd.key == key })
}

func (s *Store) stealPendingPrefsBatchLocked() pendingPrefsBatch {
	var batch pendingPrefsBatch
	if s.hostsDirty {
		batch.writeHosts = true
		batch.hostsRecords = buildStoredHostRecords(s.hosts, s.workspaceProofs, s.workspaceProofMigrated)
		s.hostsDirty = false
	}
	if s.appDirty {
		batch.writeApp = true
		batch.appVal = storedPreferences{AppPreferences: s.app.Clone(), SelectedHostID: s.app.ActiveHostID}
		s.appDirty = false
	}
	if s.roomOrgsDirty {
		batch.writeRoomOrgs = true
		batch.roomOrgsVal = cloneRoomOrgsMap(s.roomOrgs)
		s.roomOrgsDirty = false
	}
	if len(s.pendingLegacySets) > 0 {
		batch.legacySets = s.pendingLegacySets
		s.pendingLegacySets = nil
	}
	if len(s.pendingPrefDeletes) > 0 {
		batch.legacyDeletes = s.pendingPrefDeletes
		s.pendingPrefDeletes = nil
	}
	if len(s.pendingCondDeletes) > 0 {
		batch.condDeletes = s.pendingCondDeletes
		s.pendingCondDeletes = nil
	}
	return batch
}

func (s *Store) requeueFailedPrefsBatchLocked(batch pendingPrefsBatch) {
	if batch.writeHosts {
		s.hostsDirty = true
	}
	if batch.writeApp {
		s.appDirty = true
	}
	if batch.writeRoomOrgs {
		s.roomOrgsDirty = true
	}
	if len(batch.legacySets) > 0 {
		s.pendingLegacySets = append(batch.legacySets, s.pendingLegacySets...)
	}
	if len(batch.legacyDeletes) > 0 {
		for _, k := range batch.legacyDeletes {
			s.appendPendingPrefDeleteLocked(k)
		}
	}
	if len(batch.condDeletes) > 0 {
		s.pendingCondDeletes = append(batch.condDeletes, s.pendingCondDeletes...)
	}
}

// executePrefsBatch writes pending preference state strictly outside s.mu.
// CRITICAL ORDER: linger.hosts.v1 is persisted FIRST before deleting any
// legacy workspace proof keys so a concurrent Store.Load() or reopen can never
// resurrect a revoked proof from stale hosts JSON.
func (s *Store) executePrefsBatch(batch *pendingPrefsBatch) error {
	if batch.writeHosts {
		if err := s.prefs.Set(prefsHostsKey, batch.hostsRecords); err != nil {
			return err
		}
		batch.writeHosts = false
	}
	if batch.writeApp {
		if err := s.prefs.Set(prefsAppKey, batch.appVal); err != nil {
			return err
		}
		batch.writeApp = false
	}
	if batch.writeRoomOrgs {
		if len(batch.roomOrgsVal) == 0 {
			if err := s.prefs.Delete(prefsRoomOrgsKey); err != nil {
				return err
			}
		} else {
			if err := s.prefs.Set(prefsRoomOrgsKey, batch.roomOrgsVal); err != nil {
				return err
			}
		}
		batch.writeRoomOrgs = false
	}
	for len(batch.legacySets) > 0 {
		ls := batch.legacySets[0]
		if err := s.prefs.Set(ls.key, ls.proof); err != nil {
			return err
		}
		batch.legacySets = batch.legacySets[1:]
	}
	for len(batch.legacyDeletes) > 0 {
		key := batch.legacyDeletes[0]
		if err := s.prefs.Delete(key); err != nil {
			return err
		}
		batch.legacyDeletes = batch.legacyDeletes[1:]
	}
	for len(batch.condDeletes) > 0 {
		cd := batch.condDeletes[0]
		var saved []byte
		if s.prefs.Get(cd.key, &saved) && hmac.Equal(saved, cd.expectedProof) {
			if err := s.prefs.Delete(cd.key); err != nil {
				return err
			}
		}
		batch.condDeletes = batch.condDeletes[1:]
	}
	return nil
}

type hostMutationSnapshot struct {
	hosts        []HostProfile
	proofs       map[string][]byte
	migrated     map[string]bool
	prevDirty    bool
	myRev        uint64
	addedDeletes []string
}

func (s *Store) captureHostRollbackLocked() hostMutationSnapshot {
	return hostMutationSnapshot{
		hosts:     slices.Clone(s.hosts),
		proofs:    cloneWorkspaceProofs(s.workspaceProofs),
		migrated:  cloneWorkspaceProofMigrated(s.workspaceProofMigrated),
		prevDirty: s.hostsDirty,
	}
}

func (s *Store) flushHostRollback(snap hostMutationSnapshot) error {
	err, hostsWriteFailed := s.flushPrefsDetailed()
	if err != nil && hostsWriteFailed {
		s.mu.Lock()
		if s.hostsRev == snap.myRev {
			s.hosts = snap.hosts
			s.workspaceProofs = snap.proofs
			s.workspaceProofMigrated = snap.migrated
			s.hostsDirty = snap.prevDirty
			for _, k := range snap.addedDeletes {
				s.removePendingPrefDeleteLocked(k)
			}
			s.hostsRev++
		}
		s.mu.Unlock()
	}
	return err
}

func (s *Store) executePrefsBatchSafe(batch *pendingPrefsBatch) {
	defer func() {
		_ = recover()
	}()
	_ = s.executePrefsBatch(batch)
}

// FlushPrefs drains all dirty in-memory config mutations to PreferencesBackend
// through a single lock-free drainer loop with unlimited convergence to the
// latest hostsRev. Never holds s.mu across prefs.Get/Set/Delete so host
// preference bridges can safely re-enter Store getters and mutators.
func (s *Store) FlushPrefs() error {
	err, _ := s.flushPrefsDetailed()
	return err
}

func (s *Store) flushPrefsDetailed() (err error, hostsWriteFailed bool) {
	s.mu.Lock()
	if s.prefsFlushing || !s.hasPendingPrefsLocked() {
		s.mu.Unlock()
		return nil, false
	}
	s.prefsFlushing = true
	s.mu.Unlock()

	active := true
	defer func() {
		if active {
			s.mu.Lock()
			s.prefsFlushing = false
			s.mu.Unlock()
		}
	}()
	// Panic-unwind defer: finish flushing any remaining dirty state safely
	// (isolating secondary panics) and clear prefsFlushing atomically so the
	// drainer can never remain stuck after a host prefs hook panics.
	defer func() {
		if !active {
			return
		}
		for {
			s.mu.Lock()
			if !s.hasPendingPrefsLocked() {
				s.prefsFlushing = false
				active = false
				s.mu.Unlock()
				return
			}
			batch := s.stealPendingPrefsBatchLocked()
			s.mu.Unlock()
			s.executePrefsBatchSafe(&batch)
		}
	}()

	for {
		s.mu.Lock()
		if !s.hasPendingPrefsLocked() {
			s.prefsFlushing = false
			active = false
			s.mu.Unlock()
			return nil, false
		}
		batch := s.stealPendingPrefsBatchLocked()
		s.mu.Unlock()

		if execErr := s.executePrefsBatch(&batch); execErr != nil {
			hostsFailed := batch.writeHosts
			s.mu.Lock()
			s.requeueFailedPrefsBatchLocked(batch)
			s.prefsFlushing = false
			active = false
			s.mu.Unlock()
			return execErr, hostsFailed
		}
	}
}

// UpdateActiveHostIdentityInMemory records a verified account and tenant in RAM
// without performing prefs I/O so callers can flush strictly after releasing
// higher-level locks.
func (s *Store) UpdateActiveHostIdentityInMemory(id, accountID, tenantID string) (current bool, changed bool) {
	accountID = strings.TrimSpace(accountID)
	s.mu.Lock()
	defer s.mu.Unlock()
	if id == "" || id != s.app.ActiveHostID {
		return false, false
	}
	for i := range s.hosts {
		if s.hosts[i].ID != id {
			continue
		}
		if accountID == "" {
			accountID = s.hosts[i].AccountID
		}
		if s.hosts[i].AccountID == accountID && s.hosts[i].TenantID == tenantID {
			return true, false
		}
		candidate := cloneHostProfile(s.hosts[i])
		candidate.AccountID, candidate.TenantID = accountID, tenantID
		s.hosts[i] = candidate
		s.hostsDirty = true
		s.hostsRev++
		return true, true
	}
	return false, false
}

// UpdateActiveHostIdentityAndClearProofInMemory atomically updates the active
// host's identity (for example, clearing tenant on 403) and revokes the matched
// old workspace proof in RAM with zero prefs I/O under s.mu.
func (s *Store) UpdateActiveHostIdentityAndClearProofInMemory(id, accountID, tenantID string, expectedProof []byte) (current bool) {
	accountID = strings.TrimSpace(accountID)
	s.mu.Lock()
	defer s.mu.Unlock()
	s.forgetWorkspaceProofLocked(id, expectedProof, len(expectedProof) == 0)
	if id == "" || id != s.app.ActiveHostID {
		return false
	}
	for i := range s.hosts {
		if s.hosts[i].ID != id {
			continue
		}
		if accountID == "" {
			accountID = s.hosts[i].AccountID
		}
		if s.hosts[i].AccountID != accountID || s.hosts[i].TenantID != tenantID {
			candidate := cloneHostProfile(s.hosts[i])
			candidate.AccountID, candidate.TenantID = accountID, tenantID
			s.hosts[i] = candidate
			s.hostsDirty = true
			s.hostsRev++
		}
		return true
	}
	return false
}

// UpdateActiveHostIdentity records a verified account and tenant together. An
// authoritative empty tenant clears the previous offline selection. The
// boolean reports whether this host is still active, even on a no-op.
func (s *Store) UpdateActiveHostIdentity(id, accountID, tenantID string) (current bool, err error) {
	accountID = strings.TrimSpace(accountID)
	s.mu.Lock()
	if id == "" || id != s.app.ActiveHostID {
		s.mu.Unlock()
		return false, nil
	}
	for i := range s.hosts {
		if s.hosts[i].ID != id {
			continue
		}
		if accountID == "" {
			accountID = s.hosts[i].AccountID
		}
		if s.hosts[i].AccountID == accountID && s.hosts[i].TenantID == tenantID {
			s.mu.Unlock()
			return true, nil
		}
		candidate := cloneHostProfile(s.hosts[i])
		candidate.AccountID, candidate.TenantID = accountID, tenantID
		snap := s.stageHostMutationLocked(i, candidate)
		s.mu.Unlock()
		if err := s.flushHostRollback(snap); err != nil {
			return false, err
		}
		return true, nil
	}
	s.mu.Unlock()
	return false, nil
}

// SetActiveHostInMemory updates ActiveHostID in RAM without prefs I/O so
// callers holding higher-level locks can flush strictly after unlocking.
func (s *Store) SetActiveHostInMemory(id string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if id != "" {
		found := false
		for _, h := range s.hosts {
			if h.ID == id {
				found = true
				break
			}
		}
		if !found {
			return fmt.Errorf("config: host %q not found", id)
		}
	}
	s.app.ActiveHostID = id
	s.appDirty = true
	s.hostsRev++
	return nil
}

// SetActiveHost sets the active host ID and persists preferences outside s.mu.
func (s *Store) SetActiveHost(id string) error {
	s.mu.Lock()
	if id != "" {
		found := false
		for _, h := range s.hosts {
			if h.ID == id {
				found = true
				break
			}
		}
		if !found {
			s.mu.Unlock()
			return fmt.Errorf("config: host %q not found", id)
		}
	}
	prevApp := s.app.Clone()
	prevDirty := s.appDirty
	s.app.ActiveHostID = id
	s.appDirty = true
	s.hostsRev++
	myRev := s.hostsRev
	s.mu.Unlock()
	if err := s.FlushPrefs(); err != nil {
		s.mu.Lock()
		if s.hostsRev == myRev {
			s.app = prevApp
			s.appDirty = prevDirty
			s.hostsRev++
		}
		s.mu.Unlock()
		return err
	}
	return nil
}

// RoomSidebarOrganization returns the persisted Room sidebar organization for
// scopeKey along with whether a non-default entry exists.
func (s *Store) RoomSidebarOrganization(scopeKey string) (RoomSidebarOrganization, bool) {
	key := strings.TrimSpace(scopeKey)
	if key == "" {
		return DefaultRoomSidebarOrganization(), false
	}
	s.mu.RLock()
	org, ok := s.roomOrgs[key]
	s.mu.RUnlock()
	if !ok {
		return DefaultRoomSidebarOrganization(), false
	}
	return CloneRoomSidebarOrganization(org), true
}

// SetRoomSidebarOrganizationInMemory updates the Room sidebar organization in
// RAM without prefs I/O so callers can flush strictly after releasing locks.
func (s *Store) SetRoomSidebarOrganizationInMemory(scopeKey string, org RoomSidebarOrganization) error {
	key := strings.TrimSpace(scopeKey)
	if key == "" {
		return errors.New("config: room organization scope key is required")
	}
	norm := NormalizeRoomSidebarOrganization(org)
	s.mu.Lock()
	if s.roomOrgs == nil {
		s.roomOrgs = map[string]RoomSidebarOrganization{}
	}
	if IsDefaultRoomSidebarOrganization(norm) {
		delete(s.roomOrgs, key)
	} else {
		s.roomOrgs[key] = norm
	}
	s.roomOrgsDirty = true
	s.hostsRev++
	s.mu.Unlock()
	return nil
}

// SetRoomSidebarOrganization normalizes and persists the Room sidebar
// organization for scopeKey outside s.mu.
func (s *Store) SetRoomSidebarOrganization(scopeKey string, org RoomSidebarOrganization) error {
	if err := s.SetRoomSidebarOrganizationInMemory(scopeKey, org); err != nil {
		return err
	}
	return s.FlushPrefs()
}

// DeleteRoomSidebarOrganization deletes the saved Room organization for scopeKey.
func (s *Store) DeleteRoomSidebarOrganization(scopeKey string) error {
	key := strings.TrimSpace(scopeKey)
	if key == "" {
		return nil
	}
	s.mu.Lock()
	if _, ok := s.roomOrgs[key]; !ok {
		s.mu.Unlock()
		return nil
	}
	delete(s.roomOrgs, key)
	s.roomOrgsDirty = true
	s.hostsRev++
	s.mu.Unlock()
	return s.FlushPrefs()
}

// RecordHostConnectionInMemory updates LastConnectedAt and LastRTTMs in RAM
// without prefs I/O so callers can flush strictly after releasing AppStore.mu.
func (s *Store) RecordHostConnectionInMemory(id string, rttMs int) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	for i := range s.hosts {
		if s.hosts[i].ID == id {
			candidate := cloneHostProfile(s.hosts[i])
			candidate.LastConnectedAt = time.Now().UTC()
			candidate.LastRTTMs = rttMs
			s.hosts[i] = candidate
			s.hostsDirty = true
			s.hostsRev++
			return true
		}
	}
	return false
}
