package config

import (
	"context"
	"crypto/hmac"
	"encoding/base64"
	"errors"
	"fmt"
	"strings"
	"time"
)

// BeginHostOp allocates and returns a new monotonic lifecycle generation for
// hostID so concurrent same-ID pairing, preview configuration, and unpair
// operations fence every prefs and secrets step against superseded writers.
func (s *Store) BeginHostOp(hostID string) uint64 {
	id := strings.TrimSpace(hostID)
	if id == "" {
		return 0
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.hostOpGen == nil {
		s.hostOpGen = map[string]uint64{}
	}
	s.hostOpGen[id]++
	return s.hostOpGen[id]
}

// HostOpGen returns the latest lifecycle generation claimed for hostID.
func (s *Store) HostOpGen(hostID string) uint64 {
	id := strings.TrimSpace(hostID)
	if id == "" {
		return 0
	}
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.hostOpGen[id]
}

func (s *Store) hostOpCurrentLocked(id string, opGen uint64) bool {
	if opGen == 0 {
		return true
	}
	return s.hostOpGen[id] == opGen
}

func (s *Store) hostOpCurrent(id string, opGen uint64) bool {
	if opGen == 0 {
		return true
	}
	s.mu.RLock()
	ok := s.hostOpGen[id] == opGen
	s.mu.RUnlock()
	return ok
}

// SavePairingIfOpGen brackets preference and secure-storage writes with a
// durable barrier while fencing every prefs and secrets phase on opGen (when
// non-zero). prefsIOMu and secretsIOMu are acquired in separate non-nested
// sections so callbacks and concurrent operations never deadlock or interleave
// out of order.
func (s *Store) SavePairingIfOpGen(h HostProfile, opGen uint64, saveCredential func() error) error {
	id := strings.TrimSpace(h.ID)
	if id == "" {
		return errors.New("config: host ID is required")
	}
	pendingKey := "linger.pairing.pending." + id

	// Phase 1: pending marker + proof revocation + host upsert under prefsIOMu.
	if err := s.savePairingPrefsPhase(h, id, pendingKey, opGen); err != nil {
		return err
	}

	// Phase 2: secure-storage callback strictly outside prefsIOMu.
	if !s.hostOpCurrent(id, opGen) {
		return context.Canceled
	}
	if err := saveCredential(); err != nil {
		return err
	}

	// Phase 3: clear pending marker under prefsIOMu only if still current.
	s.prefsIOMu.Lock()
	defer s.prefsIOMu.Unlock()
	s.beginInFlightPrefsOp()
	defer s.endInFlightPrefsOp()
	if !s.hostOpCurrent(id, opGen) {
		return context.Canceled
	}
	return s.prefs.Delete(pendingKey)
}

func (s *Store) savePairingPrefsPhase(h HostProfile, id, pendingKey string, opGen uint64) error {
	s.prefsIOMu.Lock()
	defer s.prefsIOMu.Unlock()
	s.beginInFlightPrefsOp()
	defer s.endInFlightPrefsOp()

	if !s.hostOpCurrent(id, opGen) {
		return context.Canceled
	}
	if err := s.prefs.Set(pendingKey, true); err != nil {
		return err
	}
	if !s.hostOpCurrent(id, opGen) {
		return context.Canceled
	}
	if err := s.forgetWorkspaceProofUnderIOMu(id, nil, false); err != nil {
		return err
	}
	if !s.hostOpCurrent(id, opGen) {
		return context.Canceled
	}
	return s.upsertHostUnderIOMu(h, opGen)
}

// RemoveHostIfOpGen removes a host profile, clears active host if it matched,
// and deletes its secrets while fencing every prefs and secrets step on opGen
// (when non-zero). prefsIOMu and secretsIOMu are never nested.
func (s *Store) RemoveHostIfOpGen(id string, opGen uint64) error {
	if err := s.removeHostPrefsPhase(id, opGen); err != nil {
		return err
	}
	s.secretsIOMu.Lock()
	defer s.secretsIOMu.Unlock()
	if !s.hostOpCurrent(id, opGen) {
		return context.Canceled
	}
	_ = s.secrets.Delete(secretKeyForHost(id))
	_ = s.secrets.Delete(noiseKeyForHost(id))
	_ = s.secrets.Delete(pushGrantKeyForHost(id))
	return nil
}

func (s *Store) removeHostPrefsPhase(id string, opGen uint64) error {
	s.prefsIOMu.Lock()
	defer s.prefsIOMu.Unlock()
	s.beginInFlightPrefsOp()
	defer s.endInFlightPrefsOp()

	if !s.hostOpCurrent(id, opGen) {
		return context.Canceled
	}
	// Delete any legacy workspace proof BEFORE deselecting or removing the host
	// record so a storage failure leaves the host intact for clean retry.
	if err := s.prefs.Delete(workspaceProofKey(id)); err != nil {
		return err
	}
	if !s.hostOpCurrent(id, opGen) {
		return context.Canceled
	}

	// Persist deselection before removing the host list entry.
	s.mu.Lock()
	if !s.hostOpCurrentLocked(id, opGen) {
		s.mu.Unlock()
		return context.Canceled
	}
	wasActive := s.app.ActiveHostID == id
	var prevApp AppPreferences
	var prevAppDirty bool
	var myPrefsRev uint64
	if wasActive {
		prevApp = s.app.Clone()
		prevAppDirty = s.appDirty
		s.app.ActiveHostID = ""
		s.appDirty = true
		s.prefsRev++
		s.hostsRev++
		myPrefsRev = s.prefsRev
	}
	s.mu.Unlock()
	if wasActive {
		if err := s.flushAppRollbackUnderIOMu(prevApp, prevAppDirty, myPrefsRev); err != nil {
			return err
		}
	}

	s.mu.Lock()
	if !s.hostOpCurrentLocked(id, opGen) {
		s.mu.Unlock()
		return context.Canceled
	}
	snap := removeHostRollbackSnapshot{
		hostID:            id,
		opGen:             opGen,
		prevHostsDirty:    s.hostsDirty,
		prevRoomOrgsDirty: s.roomOrgsDirty,
	}
	filtered := make([]HostProfile, 0, len(s.hosts))
	for i, h := range s.hosts {
		if h.ID == id {
			if !snap.hadHost {
				snap.hadHost = true
				snap.removedHost = cloneHostProfile(h)
				snap.removedIdx = i
			}
			continue
		}
		filtered = append(filtered, h)
	}
	if p, ok := s.workspaceProofs[id]; ok {
		snap.hadProof = true
		snap.removedProof = append([]byte(nil), p...)
	}
	if m, ok := s.workspaceProofMigrated[id]; ok {
		snap.hadMigrated = true
		snap.removedMigrated = m
	}
	nextProofs := cloneWorkspaceProofs(s.workspaceProofs)
	delete(nextProofs, id)
	nextMigrated := cloneWorkspaceProofMigrated(s.workspaceProofMigrated)
	delete(nextMigrated, id)
	nextLegacy := cloneWorkspaceProofs(s.legacyWorkspaceProofs)
	delete(nextLegacy, id)
	s.hosts = filtered
	s.workspaceProofs = nextProofs
	s.workspaceProofMigrated = nextMigrated
	s.legacyWorkspaceProofs = nextLegacy
	s.hostsDirty = true
	hostOrgPrefix := "host:" + strings.TrimSpace(id)
	for key, org := range s.roomOrgs {
		if key == hostOrgPrefix || strings.HasPrefix(key, hostOrgPrefix+":") {
			if snap.removedRoomOrgs == nil {
				snap.removedRoomOrgs = map[string]RoomSidebarOrganization{}
				snap.removedRoomOrgRevs = map[string]uint64{}
			}
			snap.removedRoomOrgs[key] = CloneRoomSidebarOrganization(org)
			delete(s.roomOrgs, key)
			snap.removedRoomOrgRevs[key] = s.bumpRoomOrgScopeRevLocked(key)
			s.roomOrgsDirty = true
			s.roomOrgsRev++
		}
	}
	snap.myRoomOrgsRev = s.roomOrgsRev
	s.hostsRev++
	snap.myHostsRev = s.hostsRev
	s.mu.Unlock()
	return s.flushRemoveHostRollbackUnderIOMu(snap)
}

// SaveSecretIfOpGen stores or deletes the auth secret for hostID under
// secretsIOMu only if hostOpGen[hostID] still matches opGen (when non-zero).
func (s *Store) SaveSecretIfOpGen(hostID string, opGen uint64, secret string) error {
	id := strings.TrimSpace(hostID)
	if id == "" {
		return errors.New("config: host ID is required for secret")
	}
	s.secretsIOMu.Lock()
	defer s.secretsIOMu.Unlock()
	if !s.hostOpCurrent(id, opGen) {
		return context.Canceled
	}
	if secret == "" {
		return s.secrets.Delete(secretKeyForHost(id))
	}
	return s.secrets.Set(secretKeyForHost(id), []byte(secret))
}

// SaveSecretIfAddedAt stores the auth secret for hostID under secretsIOMu only
// if hostID still exists in RAM with the exact expectedAddedAt incarnation.
func (s *Store) SaveSecretIfAddedAt(hostID string, expectedAddedAt time.Time, secret string) error {
	id := strings.TrimSpace(hostID)
	if id == "" {
		return errors.New("config: host ID is required for secret")
	}
	s.secretsIOMu.Lock()
	defer s.secretsIOMu.Unlock()
	saved, ok := s.Host(id)
	if !ok || (!expectedAddedAt.IsZero() && !saved.AddedAt.Equal(expectedAddedAt)) {
		return context.Canceled
	}
	if secret == "" {
		return s.secrets.Delete(secretKeyForHost(id))
	}
	return s.secrets.Set(secretKeyForHost(id), []byte(secret))
}

// DeleteSecretIfOpGen deletes the auth secret for hostID under secretsIOMu only
// if hostOpGen[hostID] still matches opGen (when non-zero).
func (s *Store) DeleteSecretIfOpGen(hostID string, opGen uint64) error {
	id := strings.TrimSpace(hostID)
	if id == "" {
		return nil
	}
	s.secretsIOMu.Lock()
	defer s.secretsIOMu.Unlock()
	if !s.hostOpCurrent(id, opGen) {
		return context.Canceled
	}
	return s.secrets.Delete(secretKeyForHost(id))
}

// SaveNoisePrivateKeyIfOpGen stores or deletes the 32-byte X25519 private key
// for hostID under secretsIOMu only if hostOpGen[hostID] still matches opGen.
func (s *Store) SaveNoisePrivateKeyIfOpGen(hostID string, opGen uint64, privateKey []byte) error {
	id := strings.TrimSpace(hostID)
	if id == "" {
		return errors.New("config: host ID is required for noise private key")
	}
	if len(privateKey) > 0 && len(privateKey) != 32 {
		return fmt.Errorf("config: noise private key has %d bytes, want 32", len(privateKey))
	}
	s.secretsIOMu.Lock()
	defer s.secretsIOMu.Unlock()
	if !s.hostOpCurrent(id, opGen) {
		return context.Canceled
	}
	if len(privateKey) == 0 {
		return s.secrets.Delete(noiseKeyForHost(id))
	}
	encoded := base64.RawURLEncoding.EncodeToString(privateKey)
	return s.secrets.Set(noiseKeyForHost(id), []byte(encoded))
}

// RememberWorkspaceIfPreviousMatches atomically replaces an existing verified
// workspace proof in RAM only when the stored host profile matches expected's
// incarnation, account, and tenant and still validates prevKey (preventing
// revoked sessions or switched accounts from re-arming proof).
func (s *Store) RememberWorkspaceIfPreviousMatches(expected HostProfile, prevKey, nextKey CredentialBinding) bool {
	id := strings.TrimSpace(expected.ID)
	if id == "" {
		return false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	var (
		host  HostProfile
		found bool
	)
	for i := range s.hosts {
		if s.hosts[i].ID == id {
			host = s.hosts[i]
			found = true
			break
		}
	}
	if !found ||
		(!expected.AddedAt.IsZero() && !host.AddedAt.Equal(expected.AddedAt)) ||
		host.AccountID != expected.AccountID ||
		host.TenantID != expected.TenantID {
		return false
	}
	wantPrev := prevKey.proof(host)
	if len(wantPrev) == 0 {
		return false
	}
	matched := false
	if emb := s.workspaceProofs[id]; len(emb) > 0 {
		matched = hmac.Equal(wantPrev, emb)
	} else if !s.workspaceProofMigrated[id] {
		if leg := s.legacyWorkspaceProofs[id]; len(leg) > 0 {
			matched = hmac.Equal(wantPrev, leg)
		}
	}
	if !matched {
		return false
	}
	nextProof := nextKey.proof(host)
	if len(nextProof) == 0 {
		return false
	}
	s.workspaceProofMigrated[id] = true
	delete(s.legacyWorkspaceProofs, id)
	s.workspaceProofs[id] = append([]byte(nil), nextProof...)
	s.hostsRev++
	s.hostsDirty = true
	s.appendPendingPrefDeleteLocked(workspaceProofKey(id))
	return true
}
