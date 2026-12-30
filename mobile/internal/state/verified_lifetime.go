package state

import (
	"time"

	"github.com/oldwinter/linger/mobile/internal/config"
)

func (s *AppStore) beginVerifiedLifetimeLocked(connGen uint64, h config.HostProfile, key config.CredentialBinding, token string, scopeChanged bool) (vGen uint64, mintedNew bool) {
	if !scopeChanged &&
		s.verifiedLifetimeGen != 0 &&
		!s.isVerifiedGenRevokedLocked(s.verifiedLifetimeGen) &&
		s.lastVerifiedGenByConn[connGen] == s.verifiedLifetimeGen {
		vGen = s.verifiedLifetimeGen
		if s.verifiedProofHost != nil {
			s.verifiedProofHost[vGen] = h
		}
		if s.verifiedHostOpGen != nil && s.cfg != nil {
			s.verifiedHostOpGen[vGen] = s.cfg.HostOpGen(h.ID)
		}
		if key != (config.CredentialBinding{}) && s.verifiedProofKey != nil {
			s.verifiedProofKey[vGen] = key
		}
		if token != "" && s.verifiedProofToken != nil {
			s.verifiedProofToken[vGen] = token
		}
		return vGen, false
	}
	if s.nextVerifiedLifetimeGen < s.minValidVerifiedGen {
		s.nextVerifiedLifetimeGen = s.minValidVerifiedGen
	} else {
		s.nextVerifiedLifetimeGen++
	}
	if s.nextVerifiedLifetimeGen == 0 {
		s.nextVerifiedLifetimeGen = 1
	}
	vGen = s.nextVerifiedLifetimeGen
	s.verifiedLifetimeGen = vGen
	if s.lastVerifiedGenByConn == nil {
		s.lastVerifiedGenByConn = map[uint64]uint64{}
	}
	s.lastVerifiedGenByConn[connGen] = vGen
	if s.verifiedProofKey == nil {
		s.verifiedProofKey = map[uint64]config.CredentialBinding{}
	}
	s.verifiedProofKey[vGen] = key
	if token != "" {
		if s.verifiedProofToken == nil {
			s.verifiedProofToken = map[uint64]string{}
		}
		s.verifiedProofToken[vGen] = token
	}
	if s.verifiedProofHost == nil {
		s.verifiedProofHost = map[uint64]config.HostProfile{}
	}
	s.verifiedProofHost[vGen] = h
	if s.verifiedHostOpGen == nil {
		s.verifiedHostOpGen = map[uint64]uint64{}
	}
	if s.cfg != nil {
		s.verifiedHostOpGen[vGen] = s.cfg.HostOpGen(h.ID)
	}
	s.pruneVerifiedLifetimeMapsLocked()
	return vGen, true
}

// revokeActiveVerifiedLifetimeLocked advances the monotonic minValidVerifiedGen
// watermark on explicit auth expiration, revocation, unpair, or account switch
// so older verified lifetimes remain permanently fenced without bounded-map
// eviction. When invoked for the active connection, it also bumps the client's
// authEpoch and rolls back any unpersisted in-memory token to persistedSecret.
func (s *AppStore) revokeActiveVerifiedLifetimeLocked(connGen uint64) {
	if connGen == s.connGen {
		nextMin := s.nextVerifiedLifetimeGen + 1
		if nextMin > s.minValidVerifiedGen {
			s.minValidVerifiedGen = nextMin
		}
		if connGen != 0 {
			delete(s.lastVerifiedGenByConn, connGen)
		}
		s.verifiedLifetimeGen = 0
		if s.client != nil {
			s.client.BumpAuthEpoch()
			if s.persistedSecret != "" {
				s.client.SetTokenSilent(s.persistedSecret)
			}
		}
	} else if connGen != 0 {
		if oldVGen := s.lastVerifiedGenByConn[connGen]; oldVGen != 0 {
			delete(s.lastVerifiedGenByConn, connGen)
			delete(s.verifiedProofKey, oldVGen)
			delete(s.verifiedProofToken, oldVGen)
			delete(s.verifiedProofHost, oldVGen)
			delete(s.verifiedHostOpGen, oldVGen)
			if oldVGen+1 > s.minValidVerifiedGen && (s.verifiedLifetimeGen == 0 || oldVGen < s.verifiedLifetimeGen) {
				s.minValidVerifiedGen = oldVGen + 1
			}
		}
	}
	s.pruneVerifiedLifetimeMapsLocked()
}

func (s *AppStore) isVerifiedGenRevokedLocked(vGen uint64) bool {
	if vGen == 0 {
		return false
	}
	return vGen < s.minValidVerifiedGen
}

func (s *AppStore) setVerifiedProofKeyLocked(vGen uint64, key config.CredentialBinding, token string) {
	if vGen == 0 || key == (config.CredentialBinding{}) || vGen < s.minValidVerifiedGen {
		return
	}
	if s.verifiedProofKey == nil {
		s.verifiedProofKey = map[uint64]config.CredentialBinding{}
	}
	s.verifiedProofKey[vGen] = key
	if token != "" {
		if s.verifiedProofToken == nil {
			s.verifiedProofToken = map[uint64]string{}
		}
		s.verifiedProofToken[vGen] = token
	}
	s.pruneVerifiedLifetimeMapsLocked()
}

func (s *AppStore) verifiedProofKeyForOpLocked(op pendingSecretOp) config.CredentialBinding {
	if op.verifiedGen != 0 {
		if cur, ok := s.verifiedProofKey[op.verifiedGen]; ok && cur != (config.CredentialBinding{}) {
			return cur
		}
	}
	return op.prevWorkspaceKey
}

func (s *AppStore) pruneVerifiedLifetimeMapsLocked() {
	for g := range s.verifiedProofKey {
		if g < s.minValidVerifiedGen {
			delete(s.verifiedProofKey, g)
			delete(s.verifiedProofToken, g)
			delete(s.verifiedProofHost, g)
			delete(s.verifiedHostOpGen, g)
		}
	}
	if len(s.verifiedProofKey) > 64 {
		for g := range s.verifiedProofKey {
			if g != s.verifiedLifetimeGen && g+64 < s.nextVerifiedLifetimeGen {
				delete(s.verifiedProofKey, g)
				delete(s.verifiedProofToken, g)
				delete(s.verifiedProofHost, g)
				delete(s.verifiedHostOpGen, g)
			}
		}
	}
	for c, vGen := range s.lastVerifiedGenByConn {
		if vGen < s.minValidVerifiedGen || (len(s.lastVerifiedGenByConn) > 64 && c != s.connGen && c+64 < s.connGen) {
			delete(s.lastVerifiedGenByConn, c)
		}
	}
}

func (s *AppStore) handleTokenChanged(hostID string, addedAt time.Time, myGen uint64, newToken string, noisePriv []byte, reqAuthEpoch uint64) {
	s.mu.Lock()
	active, ok := s.cfg.ActiveHost()
	eligible := ok && active.ID == hostID && active.AddedAt.Equal(addedAt) && myGen == s.connGen && s.identityHostID == hostID
	if !eligible {
		s.mu.Unlock()
		return
	}
	if reqAuthEpoch != 0 && s.client != nil && s.client.AuthEpoch() != reqAuthEpoch {
		s.mu.Unlock()
		return
	}
	hostOpGen := s.cfg.HostOpGen(hostID)
	op := pendingSecretOp{
		hostID:    hostID,
		addedAt:   addedAt,
		connGen:   myGen,
		authEpoch: reqAuthEpoch,
		hostOpGen: hostOpGen,
		secret:    newToken,
		noisePriv: append([]byte(nil), noisePriv...),
	}
	if s.phase != PhaseExpired && s.outboxSessionLocked().Verified && s.verifiedLifetimeGen != 0 && !s.isVerifiedGenRevokedLocked(s.verifiedLifetimeGen) {
		hCopy := active
		op.verifiedGen = s.verifiedLifetimeGen
		op.verifiedHost = &hCopy
		op.prevWorkspaceKey = s.workspaceKey
	} else if s.phase != PhaseExpired {
		// Benign SetOnline(false) paused live verification while a request on
		// this connection was already in flight; preserve the active verified
		// lifetime chain as long as it was not revoked or replaced.
		if vGen := s.lastVerifiedGenByConn[myGen]; vGen != 0 && !s.isVerifiedGenRevokedLocked(vGen) {
			if vOpGen, ok := s.verifiedHostOpGen[vGen]; ok && vOpGen == hostOpGen {
				if vHost, ok := s.verifiedProofHost[vGen]; ok && vHost.ID == hostID && vHost.AddedAt.Equal(addedAt) {
					hCopy := vHost
					op.verifiedGen = vGen
					op.verifiedHost = &hCopy
					op.prevWorkspaceKey = s.verifiedProofKey[vGen]
				}
			}
		}
	}
	s.pendingPostDrainSecrets = append(s.pendingPostDrainSecrets, op)
	deferNow := s.deferHostIOActiveLocked()
	s.mu.Unlock()
	if !deferNow {
		s.drainPendingSecretOps()
	}
}
