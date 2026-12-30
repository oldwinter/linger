package config

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"strings"
	"time"
)

// WorkspaceScope identifies data, not the current connection. Pairing again
// as the same user must recover the same database, including its outbox keys.
func WorkspaceScope(h HostProfile, account, tenant string) string {
	if strings.TrimSpace(h.ID) == "" || strings.TrimSpace(account) == "" {
		return ""
	}
	// A relay profile ID is only a display prefix. Preview slots also have
	// a constant ID, so use their actual endpoint as the host discriminator.
	host := h.ID
	switch {
	case h.Mode == HostModeRelay:
		host = h.HostPublicKey
	case h.Mode == HostModeDirect || h.ID == "preview_host":
		host = h.PrimaryURL
	}
	if host == "" {
		return ""
	}
	data, _ := json.Marshal([]string{"workspace-v1", string(h.Mode), host, tenant, account})
	digest := sha256.Sum256(data)
	return hex.EncodeToString(digest[:])
}

// CredentialBinding is process-local. Only a proof tied to a particular
// profile incarnation is stored in preferences, never the credential.
type CredentialBinding [sha256.Size]byte

func BindCredentials(token string, privateKey []byte) CredentialBinding {
	if token == "" && len(privateKey) == 0 {
		return CredentialBinding{}
	}
	data, _ := json.Marshal([]string{token, hex.EncodeToString(privateKey)})
	return sha256.Sum256(data)
}

func workspaceProofKey(id string) string { return "linger.workspace.v1." + id }

func (key CredentialBinding) proof(h HostProfile) []byte {
	scope := WorkspaceScope(h, h.AccountID, h.TenantID)
	if scope == "" || key == (CredentialBinding{}) {
		return nil
	}
	data, _ := json.Marshal([]string{scope, h.ID, h.PrimaryURL, h.DeviceID, h.PhoneID, h.AddedAt.UTC().Format(time.RFC3339Nano)})
	mac := hmac.New(sha256.New, key[:])
	mac.Write(data)
	return mac.Sum(nil)
}

func workspaceBindingChanged(prev, next HostProfile) bool {
	return prev.ID != next.ID ||
		prev.Mode != next.Mode ||
		prev.HostPublicKey != next.HostPublicKey ||
		prev.PrimaryURL != next.PrimaryURL ||
		prev.AccountID != next.AccountID ||
		prev.TenantID != next.TenantID ||
		prev.DeviceID != next.DeviceID ||
		prev.PhoneID != next.PhoneID ||
		!prev.AddedAt.Equal(next.AddedAt)
}

func (s *Store) CanResumeWorkspace(h HostProfile, key CredentialBinding) bool {
	want := key.proof(h)
	if len(want) == 0 {
		return false
	}
	s.mu.RLock()
	defer s.mu.RUnlock()
	if proof := s.workspaceProofs[h.ID]; len(proof) > 0 {
		return hmac.Equal(want, proof)
	}
	if s.workspaceProofMigrated[h.ID] {
		return false
	}
	legacy := s.legacyWorkspaceProofs[h.ID]
	return len(legacy) > 0 && hmac.Equal(want, legacy)
}

// HasEmbeddedWorkspaceProof reports whether an in-memory embedded workspace
// proof matching (h, key) is already present, performing zero prefs I/O.
func (s *Store) HasEmbeddedWorkspaceProof(h HostProfile, key CredentialBinding) bool {
	want := key.proof(h)
	if len(want) == 0 {
		return false
	}
	s.mu.RLock()
	proof := s.workspaceProofs[h.ID]
	ok := len(proof) > 0 && hmac.Equal(want, proof)
	s.mu.RUnlock()
	return ok
}

// RememberWorkspaceInMemory updates the embedded workspace proof in RAM and
// marks preferences dirty for a subsequent lock-free FlushPrefs() call.
func (s *Store) RememberWorkspaceInMemory(h HostProfile, key CredentialBinding) {
	proof := key.proof(h)
	s.mu.Lock()
	defer s.mu.Unlock()
	for i := range s.hosts {
		if s.hosts[i].ID == h.ID {
			s.workspaceProofMigrated[h.ID] = true
			delete(s.legacyWorkspaceProofs, h.ID)
			if len(proof) > 0 {
				s.workspaceProofs[h.ID] = append([]byte(nil), proof...)
			} else {
				delete(s.workspaceProofs, h.ID)
			}
			s.hostsRev++
			s.hostsDirty = true
			s.appendPendingPrefDeleteLocked(workspaceProofKey(h.ID))
			return
		}
	}
	legacyKey := workspaceProofKey(h.ID)
	if s.legacyWorkspaceProofs == nil {
		s.legacyWorkspaceProofs = map[string][]byte{}
	}
	if len(proof) > 0 {
		s.legacyWorkspaceProofs[h.ID] = append([]byte(nil), proof...)
	} else {
		delete(s.legacyWorkspaceProofs, h.ID)
	}
	s.setPendingLegacyProofLocked(legacyKey, proof)
	s.hostsRev++
}

func (s *Store) RememberWorkspace(h HostProfile, key CredentialBinding) error {
	s.RememberWorkspaceInMemory(h, key)
	return s.FlushPrefs()
}

// WorkspaceProofFor returns the ownership-matched workspace proof bytes for
// host id using only in-memory config state (zero prefs I/O). It returns
// shouldClear=false if expectedAddedAt is non-zero and the host has already
// been replaced by a newer pairing incarnation, or if key derives a proof that
// differs from the current embedded proof.
func (s *Store) WorkspaceProofFor(id string, expectedAddedAt time.Time, key CredentialBinding) (proof []byte, shouldClear bool) {
	if id == "" {
		return nil, false
	}
	s.mu.RLock()
	defer s.mu.RUnlock()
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
	if found && !expectedAddedAt.IsZero() && !host.AddedAt.Equal(expectedAddedAt) {
		return nil, false
	}
	cur := s.workspaceProofs[id]
	if found && key != (CredentialBinding{}) {
		if derived := key.proof(host); len(derived) > 0 {
			if len(cur) > 0 && !hmac.Equal(cur, derived) {
				return nil, false
			}
			return derived, true
		}
	}
	if len(cur) > 0 {
		return append([]byte(nil), cur...), true
	}
	return nil, true
}

func (s *Store) ForgetWorkspaceProof(id string) error {
	return s.forgetWorkspaceProof(id, nil, false)
}

// ForgetWorkspaceProofIfMatchesInMemory applies an ownership-checked workspace
// proof clear strictly in RAM and schedules persistence for FlushPrefs() with
// zero prefs I/O under s.mu.
func (s *Store) ForgetWorkspaceProofIfMatchesInMemory(id string, expectedProof []byte) (changed bool) {
	if id == "" {
		return false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.forgetWorkspaceProofLocked(id, expectedProof, len(expectedProof) == 0)
}

// ForgetWorkspaceProofIfMatches revokes the workspace proof for id only when
// the stored proof matches expectedProof (or, when expectedProof is empty,
// deletes an unmigrated legacy pref key without touching any newly-written
// embedded proof). All prefs I/O executes strictly outside s.mu through
// FlushPrefs() (writing linger.hosts.v1 FIRST, then deleting legacy keys).
func (s *Store) ForgetWorkspaceProofIfMatches(id string, expectedProof []byte) error {
	if len(expectedProof) == 0 {
		return s.forgetWorkspaceProof(id, nil, true)
	}
	return s.forgetWorkspaceProof(id, expectedProof, false)
}

func (s *Store) forgetWorkspaceProofLocked(id string, expectedProof []byte, legacyOnly bool) bool {
	cur := s.workspaceProofs[id]
	migrated := s.workspaceProofMigrated[id]
	if legacyOnly {
		if len(cur) > 0 || migrated {
			return false
		}
		delete(s.legacyWorkspaceProofs, id)
		s.appendPendingPrefDeleteLocked(workspaceProofKey(id))
		s.hostsRev++
		return true
	}
	if len(expectedProof) > 0 && len(cur) > 0 && !hmac.Equal(cur, expectedProof) {
		return false
	}
	if len(cur) > 0 {
		delete(s.workspaceProofs, id)
		delete(s.legacyWorkspaceProofs, id)
		s.workspaceProofMigrated[id] = true
		s.hostsDirty = true
		s.appendPendingPrefDeleteLocked(workspaceProofKey(id))
		s.hostsRev++
		return true
	}
	if len(expectedProof) == 0 {
		delete(s.legacyWorkspaceProofs, id)
		s.appendPendingPrefDeleteLocked(workspaceProofKey(id))
		s.hostsRev++
		return true
	}
	if !migrated {
		if legacy := s.legacyWorkspaceProofs[id]; len(legacy) > 0 && hmac.Equal(legacy, expectedProof) {
			delete(s.legacyWorkspaceProofs, id)
		}
		s.appendPendingCondDeleteLocked(workspaceProofKey(id), expectedProof)
		s.hostsRev++
		return true
	}
	return false
}

func (s *Store) forgetWorkspaceProof(id string, expectedProof []byte, legacyOnly bool) error {
	s.mu.Lock()
	prevProof := append([]byte(nil), s.workspaceProofs[id]...)
	prevMigrated := s.workspaceProofMigrated[id]
	prevLegacy := append([]byte(nil), s.legacyWorkspaceProofs[id]...)
	prevDirty := s.hostsDirty
	hadEmbedded := len(prevProof) > 0
	changed := s.forgetWorkspaceProofLocked(id, expectedProof, legacyOnly)
	myRev := s.hostsRev
	s.mu.Unlock()
	if !changed {
		return nil
	}
	s.prefsIOMu.Lock()
	defer s.prefsIOMu.Unlock()
	return s.flushForgetWorkspaceProofUnderIOMu(id, prevProof, prevMigrated, prevLegacy, prevDirty, hadEmbedded, myRev)
}

func (s *Store) forgetWorkspaceProofUnderIOMu(id string, expectedProof []byte, legacyOnly bool) error {
	s.mu.Lock()
	prevProof := append([]byte(nil), s.workspaceProofs[id]...)
	prevMigrated := s.workspaceProofMigrated[id]
	prevLegacy := append([]byte(nil), s.legacyWorkspaceProofs[id]...)
	prevDirty := s.hostsDirty
	hadEmbedded := len(prevProof) > 0
	changed := s.forgetWorkspaceProofLocked(id, expectedProof, legacyOnly)
	myRev := s.hostsRev
	s.mu.Unlock()
	if !changed {
		return nil
	}
	return s.flushForgetWorkspaceProofUnderIOMu(id, prevProof, prevMigrated, prevLegacy, prevDirty, hadEmbedded, myRev)
}

func (s *Store) flushForgetWorkspaceProofUnderIOMu(
	id string,
	prevProof []byte,
	prevMigrated bool,
	prevLegacy []byte,
	prevDirty bool,
	hadEmbedded bool,
	myRev uint64,
) error {
	res := s.flushPrefsDetailedUnderIOMu()
	if res.err != nil && !res.hostsPersisted && hadEmbedded {
		s.mu.Lock()
		if s.hostsDirty && s.hostsRev == myRev && !prevDirty {
			s.workspaceProofs[id] = prevProof
			if prevMigrated {
				s.workspaceProofMigrated[id] = true
			} else {
				delete(s.workspaceProofMigrated, id)
			}
			if len(prevLegacy) > 0 {
				s.legacyWorkspaceProofs[id] = prevLegacy
			} else {
				delete(s.legacyWorkspaceProofs, id)
			}
			s.hostsDirty = false
			s.removePendingPrefDeleteLocked(workspaceProofKey(id))
			s.hostsRev++
		}
		s.mu.Unlock()
	}
	return res.err
}

// SavePairing brackets preference and secure-storage writes with a durable
// barrier. An interrupted replacement can never combine a new endpoint with
// an old credential. A new successful pairing clears the barrier.
func (s *Store) SavePairing(h HostProfile, saveCredential func() error) error {
	return s.SavePairingIfOpGen(h, 0, saveCredential)
}

func (s *Store) PairingComplete(id string) bool {
	var pending bool
	return !s.prefs.Get("linger.pairing.pending."+id, &pending) || !pending
}
