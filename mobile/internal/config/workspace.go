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
	var embedded []byte
	if proof := s.workspaceProofs[h.ID]; len(proof) > 0 {
		embedded = append([]byte(nil), proof...)
	}
	migrated := s.workspaceProofMigrated[h.ID]
	s.mu.RUnlock()
	if len(embedded) > 0 {
		return hmac.Equal(want, embedded)
	}
	if migrated {
		return false
	}
	var saved []byte
	return s.prefs.Get(workspaceProofKey(h.ID), &saved) && hmac.Equal(want, saved)
}

func (s *Store) RememberWorkspace(h HostProfile, key CredentialBinding) error {
	proof := key.proof(h)
	s.mu.Lock()
	for i := range s.hosts {
		if s.hosts[i].ID == h.ID {
			nextProofs := cloneWorkspaceProofs(s.workspaceProofs)
			nextMigrated := cloneWorkspaceProofMigrated(s.workspaceProofMigrated)
			nextMigrated[h.ID] = true
			if len(proof) > 0 {
				nextProofs[h.ID] = append([]byte(nil), proof...)
			} else {
				delete(nextProofs, h.ID)
			}
			err := s.persistHostsLocked(s.hosts, nextProofs, nextMigrated)
			if err == nil {
				s.workspaceProofs = nextProofs
				s.workspaceProofMigrated = nextMigrated
			}
			s.mu.Unlock()
			if err != nil {
				return err
			}
			_ = s.prefs.Delete(workspaceProofKey(h.ID))
			return nil
		}
	}
	s.mu.Unlock()
	return s.prefs.Set(workspaceProofKey(h.ID), proof)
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

// ForgetWorkspaceProofIfMatches revokes the workspace proof for id only when
// the stored proof matches expectedProof (or, when expectedProof is empty,
// deletes an unmigrated legacy pref key without touching any newly-written
// embedded proof). All prefs I/O executes strictly outside s.mu so host
// preference bridges can re-enter Store getters without deadlocking.
func (s *Store) ForgetWorkspaceProofIfMatches(id string, expectedProof []byte) error {
	if len(expectedProof) == 0 {
		return s.forgetWorkspaceProof(id, nil, true)
	}
	return s.forgetWorkspaceProof(id, expectedProof, false)
}

func (s *Store) forgetWorkspaceProof(id string, expectedProof []byte, legacyOnly bool) error {
	s.mu.Lock()
	cur := s.workspaceProofs[id]
	migrated := s.workspaceProofMigrated[id]
	if legacyOnly {
		hasEmbedded := len(cur) > 0
		s.mu.Unlock()
		if hasEmbedded || migrated {
			return nil
		}
		return s.prefs.Delete(workspaceProofKey(id))
	}
	if len(expectedProof) > 0 && len(cur) > 0 && !hmac.Equal(cur, expectedProof) {
		s.mu.Unlock()
		return nil
	}
	hadEmbedded := len(cur) > 0
	var (
		prevProof    []byte
		prevMigrated bool
		mySeq        uint64
		records      []storedHostProfile
	)
	if hadEmbedded {
		prevProof = append([]byte(nil), cur...)
		prevMigrated = migrated
		delete(s.workspaceProofs, id)
		s.workspaceProofMigrated[id] = true
		s.hostsWriteSeq++
		mySeq = s.hostsWriteSeq
		records = buildStoredHostRecords(s.hosts, s.workspaceProofs, s.workspaceProofMigrated)
	}
	s.mu.Unlock()

	rollback := func() {
		if !hadEmbedded {
			return
		}
		s.mu.Lock()
		if s.hostsWriteSeq == mySeq {
			s.workspaceProofs[id] = prevProof
			if prevMigrated {
				s.workspaceProofMigrated[id] = true
			} else {
				delete(s.workspaceProofMigrated, id)
			}
			s.hostsWriteSeq++
		}
		s.mu.Unlock()
	}

	if len(expectedProof) == 0 || hadEmbedded {
		if err := s.prefs.Delete(workspaceProofKey(id)); err != nil {
			rollback()
			return err
		}
	} else if !migrated {
		var saved []byte
		if s.prefs.Get(workspaceProofKey(id), &saved) && hmac.Equal(saved, expectedProof) {
			if err := s.prefs.Delete(workspaceProofKey(id)); err != nil {
				return err
			}
		}
	}
	if !hadEmbedded {
		return nil
	}
	for attempt := 0; attempt < 4; attempt++ {
		if err := s.prefs.Set(prefsHostsKey, records); err != nil {
			if attempt == 0 {
				rollback()
			}
			return err
		}
		s.mu.RLock()
		if s.hostsWriteSeq == mySeq {
			s.mu.RUnlock()
			return nil
		}
		mySeq = s.hostsWriteSeq
		records = buildStoredHostRecords(s.hosts, s.workspaceProofs, s.workspaceProofMigrated)
		s.mu.RUnlock()
	}
	return nil
}

// SavePairing brackets preference and secure-storage writes with a durable
// barrier. An interrupted replacement can never combine a new endpoint with
// an old credential. A new successful pairing clears the barrier.
func (s *Store) SavePairing(h HostProfile, saveCredential func() error) error {
	key := "linger.pairing.pending." + h.ID
	if err := s.prefs.Set(key, true); err != nil {
		return err
	}
	if err := s.ForgetWorkspaceProof(h.ID); err != nil {
		return err
	}
	if err := s.UpsertHost(h); err != nil {
		return err
	}
	if err := saveCredential(); err != nil {
		return err
	}
	return s.prefs.Delete(key)
}

func (s *Store) PairingComplete(id string) bool {
	var pending bool
	return !s.prefs.Get("linger.pairing.pending."+id, &pending) || !pending
}
