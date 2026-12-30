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
	seq           uint64
}

type legacyProofSet struct {
	key   string
	proof []byte
	seq   uint64
}

type prefDeleteEntry struct {
	key string
	seq uint64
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
	s.prefOpSeq++
	if s.pendingPrefDeletes == nil {
		s.pendingPrefDeletes = map[string]uint64{}
	}
	s.pendingPrefDeletes[key] = s.prefOpSeq
	delete(s.pendingLegacySets, key)
}

func (s *Store) removePendingPrefDeleteLocked(key string) {
	if key == "" {
		return
	}
	delete(s.pendingPrefDeletes, key)
	s.pendingCondDeletes = slices.DeleteFunc(s.pendingCondDeletes, func(cd conditionalLegacyDelete) bool { return cd.key == key })
}

func (s *Store) setPendingLegacyProofLocked(key string, proof []byte) {
	if key == "" {
		return
	}
	s.prefOpSeq++
	delete(s.pendingPrefDeletes, key)
	s.pendingCondDeletes = slices.DeleteFunc(s.pendingCondDeletes, func(cd conditionalLegacyDelete) bool { return cd.key == key })
	if s.pendingLegacySets == nil {
		s.pendingLegacySets = map[string]legacyProofSet{}
	}
	s.pendingLegacySets[key] = legacyProofSet{
		key:   key,
		proof: append([]byte(nil), proof...),
		seq:   s.prefOpSeq,
	}
}

func (s *Store) appendPendingCondDeleteLocked(key string, expectedProof []byte) {
	if key == "" {
		return
	}
	s.prefOpSeq++
	s.pendingCondDeletes = append(s.pendingCondDeletes, conditionalLegacyDelete{
		key:           key,
		expectedProof: append([]byte(nil), expectedProof...),
		seq:           s.prefOpSeq,
	})
}

func (s *Store) beginInFlightPrefsOp() {
	s.mu.Lock()
	s.inFlightPrefsOps++
	s.mu.Unlock()
}

func (s *Store) endInFlightPrefsOp() {
	s.mu.Lock()
	s.inFlightPrefsOps--
	s.mu.Unlock()
}

type hostMutationSnapshot struct {
	hosts        []HostProfile
	proofs       map[string][]byte
	migrated     map[string]bool
	legacyProofs map[string][]byte
	prevDirty    bool
	myRev        uint64
	addedDeletes []string
}

type removeHostRollbackSnapshot struct {
	hostID             string
	opGen              uint64
	hadHost            bool
	removedHost        HostProfile
	removedIdx         int
	hadProof           bool
	removedProof       []byte
	hadMigrated        bool
	removedMigrated    bool
	prevHostsDirty     bool
	myHostsRev         uint64
	removedRoomOrgs    map[string]RoomSidebarOrganization
	removedRoomOrgRevs map[string]uint64
	prevRoomOrgsDirty  bool
	myRoomOrgsRev      uint64
}

type flushPrefsResult struct {
	err               error
	hostsPersisted    bool
	prefsPersisted    bool
	roomOrgsPersisted bool
}

// HostWriteToken flushes a staged in-memory host profile mutation to
// PreferencesBackend strictly outside s.mu, rolling back RAM if the
// linger.hosts.v1 write fails and no newer writer superseded the revision.
type HostWriteToken struct {
	store *Store
	snap  hostMutationSnapshot
	valid bool
}

// Flush persists the staged host mutation serialized under prefsIOMu.
func (t HostWriteToken) Flush() error {
	if !t.valid || t.store == nil {
		return nil
	}
	return t.store.flushHostRollback(t.snap)
}

func (s *Store) captureHostRollbackLocked() hostMutationSnapshot {
	return hostMutationSnapshot{
		hosts:        slices.Clone(s.hosts),
		proofs:       cloneWorkspaceProofs(s.workspaceProofs),
		migrated:     cloneWorkspaceProofMigrated(s.workspaceProofMigrated),
		legacyProofs: cloneWorkspaceProofs(s.legacyWorkspaceProofs),
		prevDirty:    s.hostsDirty,
	}
}

func (s *Store) flushHostRollback(snap hostMutationSnapshot) error {
	s.prefsIOMu.Lock()
	defer s.prefsIOMu.Unlock()
	return s.flushHostRollbackUnderIOMu(snap)
}

func (s *Store) flushHostRollbackUnderIOMu(snap hostMutationSnapshot) error {
	res := s.flushPrefsDetailedUnderIOMu()
	if res.err != nil && !res.hostsPersisted {
		s.mu.Lock()
		if s.hostsDirty && s.hostsRev == snap.myRev && !snap.prevDirty {
			s.hosts = snap.hosts
			s.workspaceProofs = snap.proofs
			s.workspaceProofMigrated = snap.migrated
			s.legacyWorkspaceProofs = snap.legacyProofs
			s.hostsDirty = false
			for _, k := range snap.addedDeletes {
				s.removePendingPrefDeleteLocked(k)
			}
			s.hostsRev++
		}
		s.mu.Unlock()
	}
	return res.err
}

// flushRemoveHostRollbackUnderIOMu performs targeted per-host and per-scope
// restoration if RemoveHostIfOpGen fails before linger.hosts.v1 persists,
// preserving concurrent mutations to unrelated hosts and room organization
// scopes.
func (s *Store) flushRemoveHostRollbackUnderIOMu(snap removeHostRollbackSnapshot) error {
	res := s.flushPrefsDetailedUnderIOMu()
	if res.err != nil && !res.hostsPersisted {
		s.mu.Lock()
		if s.hostOpCurrentLocked(snap.hostID, snap.opGen) {
			if snap.hadHost {
				present := false
				for _, h := range s.hosts {
					if h.ID == snap.hostID {
						present = true
						break
					}
				}
				if !present {
					insertAt := snap.removedIdx
					if insertAt < 0 {
						insertAt = 0
					}
					if insertAt > len(s.hosts) {
						insertAt = len(s.hosts)
					}
					s.hosts = slices.Insert(s.hosts, insertAt, cloneHostProfile(snap.removedHost))
					if snap.hadProof {
						if s.workspaceProofs == nil {
							s.workspaceProofs = map[string][]byte{}
						}
						s.workspaceProofs[snap.hostID] = append([]byte(nil), snap.removedProof...)
					}
					if snap.hadMigrated {
						if s.workspaceProofMigrated == nil {
							s.workspaceProofMigrated = map[string]bool{}
						}
						s.workspaceProofMigrated[snap.hostID] = snap.removedMigrated
					}
					if !snap.prevHostsDirty && s.hostsRev == snap.myHostsRev {
						s.hostsDirty = false
					} else {
						s.hostsDirty = true
					}
					s.hostsRev++
				}
			}
			if len(snap.removedRoomOrgs) > 0 && !res.roomOrgsPersisted {
				if s.roomOrgs == nil {
					s.roomOrgs = map[string]RoomSidebarOrganization{}
				}
				restoredAny := false
				skippedAny := false
				for key, org := range snap.removedRoomOrgs {
					if s.roomOrgScopeRev[key] != snap.removedRoomOrgRevs[key] {
						skippedAny = true
						continue
					}
					if _, exists := s.roomOrgs[key]; !exists {
						s.roomOrgs[key] = CloneRoomSidebarOrganization(org)
						s.bumpRoomOrgScopeRevLocked(key)
						restoredAny = true
					}
				}
				if restoredAny {
					if !skippedAny && !snap.prevRoomOrgsDirty && s.roomOrgsRev == snap.myRoomOrgsRev {
						s.roomOrgsDirty = false
					} else {
						s.roomOrgsDirty = true
					}
					s.roomOrgsRev++
				} else if skippedAny {
					s.roomOrgsDirty = true
				}
			}
		}
		s.mu.Unlock()
	}
	return res.err
}

func (s *Store) flushAppRollback(prevApp AppPreferences, prevDirty bool, myPrefsRev uint64) error {
	s.prefsIOMu.Lock()
	defer s.prefsIOMu.Unlock()
	return s.flushAppRollbackUnderIOMu(prevApp, prevDirty, myPrefsRev)
}

func (s *Store) flushAppRollbackUnderIOMu(prevApp AppPreferences, prevDirty bool, myPrefsRev uint64) error {
	res := s.flushPrefsDetailedUnderIOMu()
	if res.err != nil && !res.prefsPersisted {
		s.mu.Lock()
		if s.appDirty && s.prefsRev == myPrefsRev && !prevDirty {
			s.app = prevApp
			s.appDirty = false
			s.prefsRev++
		}
		s.mu.Unlock()
	}
	return res.err
}

// FlushPrefs drains all dirty in-memory config mutations to PreferencesBackend
// serialized under prefsIOMu with zero RAM lock (s.mu) held across prefs I/O
// and unlimited convergence to the latest revision. Dirty flags and pending
// deletes are cleared only AFTER their corresponding prefs calls succeed, so
// concurrent writers never overwrite newer state on disk.
//
// Concurrency contract: FlushPrefs acquires prefsIOMu unconditionally so
// callers such as AppStore.Close() strictly fence every in-flight
// PreferencesBackend writer before returning. PreferencesBackend
// implementations must not synchronously wait for AppStore.Close() or re-enter
// FlushPrefs from inside a Set/Delete callback.
func (s *Store) FlushPrefs() error {
	s.prefsIOMu.Lock()
	defer s.prefsIOMu.Unlock()
	return s.flushPrefsDetailedUnderIOMu().err
}

func (s *Store) flushPrefsDetailedUnderIOMu() (res flushPrefsResult) {
	s.beginInFlightPrefsOp()
	defer s.endInFlightPrefsOp()

	for {
		s.mu.Lock()
		if !s.hasPendingPrefsLocked() {
			s.mu.Unlock()
			return res
		}
		hostsRev := s.hostsRev
		hostsDirty := s.hostsDirty
		var hostsRecords []storedHostProfile
		if hostsDirty {
			hostsRecords = buildStoredHostRecords(s.hosts, s.workspaceProofs, s.workspaceProofMigrated)
		}
		prefsRev := s.prefsRev
		appDirty := s.appDirty
		var appVal storedPreferences
		if appDirty {
			appVal = storedPreferences{AppPreferences: s.app.Clone(), SelectedHostID: s.app.ActiveHostID}
		}
		roomOrgsRev := s.roomOrgsRev
		roomOrgsDirty := s.roomOrgsDirty
		var roomOrgsVal map[string]RoomSidebarOrganization
		if roomOrgsDirty {
			roomOrgsVal = cloneRoomOrgsMap(s.roomOrgs)
		}
		var legacySets []legacyProofSet
		if len(s.pendingLegacySets) > 0 {
			legacySets = make([]legacyProofSet, 0, len(s.pendingLegacySets))
			for _, ls := range s.pendingLegacySets {
				legacySets = append(legacySets, legacyProofSet{
					key:   ls.key,
					proof: append([]byte(nil), ls.proof...),
					seq:   ls.seq,
				})
			}
		}
		var deletes []prefDeleteEntry
		if len(s.pendingPrefDeletes) > 0 {
			deletes = make([]prefDeleteEntry, 0, len(s.pendingPrefDeletes))
			for k, seq := range s.pendingPrefDeletes {
				deletes = append(deletes, prefDeleteEntry{key: k, seq: seq})
			}
		}
		var condDeletes []conditionalLegacyDelete
		if len(s.pendingCondDeletes) > 0 {
			condDeletes = make([]conditionalLegacyDelete, len(s.pendingCondDeletes))
			copy(condDeletes, s.pendingCondDeletes)
		}
		s.mu.Unlock()

		// CRITICAL ORDER: persist linger.hosts.v1 FIRST, app/roomOrgs/legacy
		// sets SECOND, and legacy key deletes LAST so a concurrent Store.Load()
		// or reopen never resurrects a revoked proof from stale hosts JSON.
		if hostsDirty {
			if err := s.prefs.Set(prefsHostsKey, hostsRecords); err != nil {
				res.err = err
				return res
			}
			res.hostsPersisted = true
			s.mu.Lock()
			if s.hostsRev == hostsRev {
				s.hostsDirty = false
			}
			s.mu.Unlock()
		}
		if appDirty {
			if err := s.prefs.Set(prefsAppKey, appVal); err != nil {
				res.err = err
				return res
			}
			res.prefsPersisted = true
			s.mu.Lock()
			if s.prefsRev == prefsRev {
				s.appDirty = false
			}
			s.mu.Unlock()
		}
		if roomOrgsDirty {
			var orgErr error
			if len(roomOrgsVal) == 0 {
				orgErr = s.prefs.Delete(prefsRoomOrgsKey)
			} else {
				orgErr = s.prefs.Set(prefsRoomOrgsKey, roomOrgsVal)
			}
			if orgErr != nil {
				res.err = orgErr
				return res
			}
			res.roomOrgsPersisted = true
			s.mu.Lock()
			if s.roomOrgsRev == roomOrgsRev {
				s.roomOrgsDirty = false
			}
			s.mu.Unlock()
		}
		for _, ls := range legacySets {
			if err := s.prefs.Set(ls.key, ls.proof); err != nil {
				res.err = err
				return res
			}
			s.mu.Lock()
			if cur, ok := s.pendingLegacySets[ls.key]; ok && cur.seq == ls.seq {
				delete(s.pendingLegacySets, ls.key)
			}
			s.mu.Unlock()
		}
		for _, d := range deletes {
			if err := s.prefs.Delete(d.key); err != nil {
				res.err = err
				return res
			}
			s.mu.Lock()
			if curSeq, ok := s.pendingPrefDeletes[d.key]; ok && curSeq == d.seq {
				delete(s.pendingPrefDeletes, d.key)
			}
			s.mu.Unlock()
		}
		for _, cd := range condDeletes {
			var saved []byte
			if s.prefs.Get(cd.key, &saved) && hmac.Equal(saved, cd.expectedProof) {
				if err := s.prefs.Delete(cd.key); err != nil {
					res.err = err
					return res
				}
			}
			s.mu.Lock()
			s.pendingCondDeletes = slices.DeleteFunc(s.pendingCondDeletes, func(e conditionalLegacyDelete) bool {
				return e.seq == cd.seq
			})
			s.mu.Unlock()
		}

		s.mu.Lock()
		converged := !s.hasPendingPrefsLocked()
		s.mu.Unlock()
		if converged {
			return res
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
	s.prefsRev++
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
	s.prefsRev++
	s.hostsRev++
	myPrefsRev := s.prefsRev
	s.mu.Unlock()
	return s.flushAppRollback(prevApp, prevDirty, myPrefsRev)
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

func (s *Store) bumpRoomOrgScopeRevLocked(scopeKey string) uint64 {
	if s.roomOrgScopeRev == nil {
		s.roomOrgScopeRev = map[string]uint64{}
	}
	s.roomOrgScopeRev[scopeKey]++
	return s.roomOrgScopeRev[scopeKey]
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
	s.bumpRoomOrgScopeRevLocked(key)
	s.roomOrgsDirty = true
	s.roomOrgsRev++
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
	s.bumpRoomOrgScopeRevLocked(key)
	if _, ok := s.roomOrgs[key]; !ok {
		s.mu.Unlock()
		return nil
	}
	delete(s.roomOrgs, key)
	s.roomOrgsDirty = true
	s.roomOrgsRev++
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
