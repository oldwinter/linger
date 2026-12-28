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

func (s *Store) ForgetWorkspaceProof(id string) error {
	if err := s.prefs.Delete(workspaceProofKey(id)); err != nil {
		return err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if len(s.workspaceProofs[id]) == 0 {
		return nil
	}
	nextProofs := cloneWorkspaceProofs(s.workspaceProofs)
	delete(nextProofs, id)
	nextMigrated := cloneWorkspaceProofMigrated(s.workspaceProofMigrated)
	nextMigrated[id] = true
	if err := s.persistHostsLocked(s.hosts, nextProofs, nextMigrated); err != nil {
		return err
	}
	s.workspaceProofs = nextProofs
	s.workspaceProofMigrated = nextMigrated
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
