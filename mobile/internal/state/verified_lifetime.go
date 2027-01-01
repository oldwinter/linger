package state

import (
	"time"

	"github.com/oldwinter/linger/mobile/internal/config"
)

type hostSecretKey struct {
	hostID  string
	addedAt int64
}

func makeHostSecretKey(hostID string, addedAt time.Time) hostSecretKey {
	var nanos int64
	if !addedAt.IsZero() {
		nanos = addedAt.UTC().UnixNano()
	}
	return hostSecretKey{hostID: hostID, addedAt: nanos}
}

func (s *AppStore) bumpSecretWriteSeqLocked(hk hostSecretKey) {
	if hk.hostID == "" {
		return
	}
	if s.secretWriteSeqByHost == nil {
		s.secretWriteSeqByHost = map[hostSecretKey]uint64{}
	}
	s.secretWriteSeqByHost[hk]++
}

func (s *AppStore) secretWriteSeqForHostLocked(hk hostSecretKey) uint64 {
	if hk.hostID == "" || s.secretWriteSeqByHost == nil {
		return 0
	}
	return s.secretWriteSeqByHost[hk]
}

func (s *AppStore) snapshotSecretWriteSeq(hostID string, addedAt time.Time) uint64 {
	s.mu.RLock()
	seq := s.secretWriteSeqForHostLocked(makeHostSecretKey(hostID, addedAt))
	s.mu.RUnlock()
	return seq
}

func (s *AppStore) setPersistedSecretLocked(hostID string, addedAt time.Time, secret string) {
	if hostID == "" || secret == "" {
		return
	}
	hk := makeHostSecretKey(hostID, addedAt)
	if s.persistedSecretByHost == nil {
		s.persistedSecretByHost = map[hostSecretKey]string{}
	}
	s.persistedSecretByHost[hk] = secret
	s.bumpSecretWriteSeqLocked(hk)
}

func (s *AppStore) persistedSecretForHostLocked(hostID string, addedAt time.Time) string {
	if hostID == "" || s.persistedSecretByHost == nil {
		return ""
	}
	return s.persistedSecretByHost[makeHostSecretKey(hostID, addedAt)]
}

func (s *AppStore) setPersistedProofKeyLocked(hk hostSecretKey, key config.CredentialBinding) {
	if hk.hostID == "" || key == (config.CredentialBinding{}) {
		return
	}
	if s.persistedProofKeyByHost == nil {
		s.persistedProofKeyByHost = map[hostSecretKey]config.CredentialBinding{}
	}
	s.persistedProofKeyByHost[hk] = key
}

func (s *AppStore) persistedProofKeyForHostLocked(hk hostSecretKey) config.CredentialBinding {
	if hk.hostID == "" || s.persistedProofKeyByHost == nil {
		return config.CredentialBinding{}
	}
	return s.persistedProofKeyByHost[hk]
}

func (s *AppStore) hostMatchesKeyLocked(hk hostSecretKey) bool {
	if s.cfg == nil || hk.hostID == "" {
		return false
	}
	saved, ok := s.cfg.Host(hk.hostID)
	if !ok {
		return false
	}
	return hk.addedAt == 0 || makeHostSecretKey(saved.ID, saved.AddedAt).addedAt == hk.addedAt
}

func (s *AppStore) hasInFlightOrPendingSecretForHostLocked(hk hostSecretKey) bool {
	if hk.hostID == "" {
		return false
	}
	if s.inFlightSecretOp != nil && makeHostSecretKey(s.inFlightSecretOp.hostID, s.inFlightSecretOp.addedAt) == hk {
		return true
	}
	for i := range s.pendingPostDrainSecrets {
		op := &s.pendingPostDrainSecrets[i]
		if makeHostSecretKey(op.hostID, op.addedAt) == hk {
			return true
		}
	}
	if s.secretRepairInFlight != nil && s.secretRepairInFlight[hk] > 0 {
		return true
	}
	if s.pendingSecretRepairs != nil {
		if _, ok := s.pendingSecretRepairs[hk]; ok {
			return true
		}
	}
	return false
}

// reconcileConnectHostSecretLocked fences a ConnectHost LoadSecret read against
// stale or un-repaired revoked writes:
//   - If persistedSecretByHost[hk] is already populated (non-empty), never
//     overwrite it with LoadSecret's result; prefer the authoritative known
//     secret so an in-flight/unrepaired revoked write or older disk read never
//     poisons ConnectHost or Variant B fallback.
//   - Only seed persistedSecretByHost[hk] from LoadSecret when it is currently
//     empty, secretWriteSeqByHost[hk] stayed at startSeq, and no secret op or
//     compensating repair is in flight or pending for hk.
func (s *AppStore) reconcileConnectHostSecretLocked(hostID string, addedAt time.Time, loadedToken string, startSeq uint64) string {
	hk := makeHostSecretKey(hostID, addedAt)
	known := s.persistedSecretForHostLocked(hostID, addedAt)
	inFlightOrPending := s.hasInFlightOrPendingSecretForHostLocked(hk)
	seqAdvanced := s.secretWriteSeqForHostLocked(hk) != startSeq
	if known != "" {
		return known
	}
	if loadedToken != "" && !seqAdvanced && !inFlightOrPending {
		s.setPersistedSecretLocked(hostID, addedAt, loadedToken)
	}
	return loadedToken
}

func (s *AppStore) deleteHostKeyStateLocked(hk hostSecretKey) {
	delete(s.persistedSecretByHost, hk)
	delete(s.persistedProofKeyByHost, hk)
	delete(s.minValidVerifiedGenByHost, hk)
	delete(s.minValidAuthEpochByHost, hk)
	delete(s.lastVerifiedGenByHost, hk)
	delete(s.secretWriteSeqByHost, hk)
	delete(s.pendingSecretRepairs, hk)
	for g, vHost := range s.verifiedProofHost {
		if makeHostSecretKey(vHost.ID, vHost.AddedAt) == hk {
			delete(s.verifiedProofKey, g)
			delete(s.verifiedProofToken, g)
			delete(s.verifiedProofHost, g)
			delete(s.verifiedHostOpGen, g)
		}
	}
}

func (s *AppStore) collectHostKeysByIDLocked(hostID string) []hostSecretKey {
	if hostID == "" {
		return nil
	}
	seen := map[hostSecretKey]struct{}{}
	add := func(hk hostSecretKey) {
		if hk.hostID == hostID {
			seen[hk] = struct{}{}
		}
	}
	for hk := range s.persistedSecretByHost {
		add(hk)
	}
	for hk := range s.persistedProofKeyByHost {
		add(hk)
	}
	for hk := range s.minValidVerifiedGenByHost {
		add(hk)
	}
	for hk := range s.minValidAuthEpochByHost {
		add(hk)
	}
	for hk := range s.lastVerifiedGenByHost {
		add(hk)
	}
	for hk := range s.secretWriteSeqByHost {
		add(hk)
	}
	for hk := range s.pendingSecretRepairs {
		add(hk)
	}
	out := make([]hostSecretKey, 0, len(seen))
	for hk := range seen {
		out = append(out, hk)
	}
	return out
}

func (s *AppStore) retireReplacedHostSecretsLocked(hostID string, keepAddedAt int64) {
	for _, hk := range s.collectHostKeysByIDLocked(hostID) {
		if hk.addedAt == keepAddedAt {
			continue
		}
		delete(s.pendingSecretRepairs, hk)
		if !s.hasInFlightOrPendingSecretForHostLocked(hk) {
			s.deleteHostKeyStateLocked(hk)
		}
	}
}

func (s *AppStore) purgeAllHostSecretsLocked(hostID string) {
	for _, hk := range s.collectHostKeysByIDLocked(hostID) {
		s.deleteHostKeyStateLocked(hk)
	}
	for c, hk := range s.connHostByGen {
		if hk.hostID == hostID && c != s.connGen {
			delete(s.connHostByGen, c)
			delete(s.lastVerifiedGenByConn, c)
		}
	}
}

func (s *AppStore) cleanupReplacedHostKeyLocked(hk hostSecretKey) {
	if hk.hostID == "" || s.hostMatchesKeyLocked(hk) {
		return
	}
	delete(s.pendingSecretRepairs, hk)
	if !s.hasInFlightOrPendingSecretForHostLocked(hk) {
		s.deleteHostKeyStateLocked(hk)
	}
}

func (s *AppStore) recordConnHostLocked(connGen uint64, hk hostSecretKey) {
	if connGen == 0 || hk.hostID == "" {
		return
	}
	if s.connHostByGen == nil {
		s.connHostByGen = map[uint64]hostSecretKey{}
	}
	s.connHostByGen[connGen] = hk
}

func (s *AppStore) hostKeyForConnLocked(connGen, vGen uint64) hostSecretKey {
	if connGen != 0 && connGen == s.connGen {
		if s.identityHostID != "" {
			return makeHostSecretKey(s.identityHostID, s.profileAddedAt)
		}
		if hk, ok := s.connHostByGen[connGen]; ok && hk.hostID != "" {
			return hk
		}
		if s.cfg != nil {
			if active, ok := s.cfg.ActiveHost(); ok && active.ID != "" {
				return makeHostSecretKey(active.ID, active.AddedAt)
			}
		}
	}
	if connGen != 0 {
		if hk, ok := s.connHostByGen[connGen]; ok && hk.hostID != "" {
			return hk
		}
	}
	if vGen != 0 {
		if vHost, ok := s.verifiedProofHost[vGen]; ok && vHost.ID != "" {
			return makeHostSecretKey(vHost.ID, vHost.AddedAt)
		}
	}
	return hostSecretKey{}
}

func (s *AppStore) minValidVerifiedGenForHostLocked(hk hostSecretKey) uint64 {
	if hk.hostID == "" || s.minValidVerifiedGenByHost == nil {
		return 0
	}
	return s.minValidVerifiedGenByHost[hk]
}

func (s *AppStore) isVerifiedGenRevokedForHostLocked(hk hostSecretKey, vGen uint64) bool {
	if vGen == 0 {
		return false
	}
	return vGen < s.minValidVerifiedGenForHostLocked(hk)
}

func (s *AppStore) minValidAuthEpochForHostLocked(hk hostSecretKey) uint64 {
	if hk.hostID == "" || s.minValidAuthEpochByHost == nil {
		return 0
	}
	return s.minValidAuthEpochByHost[hk]
}

func (s *AppStore) advanceMinValidAuthEpochForHostLocked(hk hostSecretKey, minEpoch uint64) {
	if hk.hostID == "" || minEpoch == 0 {
		return
	}
	if s.minValidAuthEpochByHost == nil {
		s.minValidAuthEpochByHost = map[hostSecretKey]uint64{}
	}
	if minEpoch > s.minValidAuthEpochByHost[hk] {
		s.minValidAuthEpochByHost[hk] = minEpoch
	}
}

func (s *AppStore) reserveNextAuthEpochForHostLocked(hk hostSecretKey) uint64 {
	next := s.minValidAuthEpochForHostLocked(hk) + 1
	if next == 0 {
		next = 1
	}
	s.advanceMinValidAuthEpochForHostLocked(hk, next)
	return next
}

func (s *AppStore) beginVerifiedLifetimeLocked(connGen uint64, h config.HostProfile, key config.CredentialBinding, token string, scopeChanged bool) (vGen uint64, mintedNew bool) {
	hk := makeHostSecretKey(h.ID, h.AddedAt)
	s.recordConnHostLocked(connGen, hk)
	minValid := s.minValidVerifiedGenForHostLocked(hk)
	if !scopeChanged &&
		s.verifiedLifetimeGen != 0 &&
		!s.isVerifiedGenRevokedForHostLocked(hk, s.verifiedLifetimeGen) &&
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
	if s.nextVerifiedLifetimeGen < minValid {
		s.nextVerifiedLifetimeGen = minValid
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
	if s.lastVerifiedGenByHost == nil {
		s.lastVerifiedGenByHost = map[hostSecretKey]uint64{}
	}
	s.lastVerifiedGenByHost[hk] = vGen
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

func (s *AppStore) revokeHostKeyVerifiedLifetimeLocked(hk hostSecretKey) {
	if hk.hostID == "" {
		return
	}
	nextMin := s.nextVerifiedLifetimeGen + 1
	if s.minValidVerifiedGenByHost == nil {
		s.minValidVerifiedGenByHost = map[hostSecretKey]uint64{}
	}
	if nextMin > s.minValidVerifiedGenByHost[hk] {
		s.minValidVerifiedGenByHost[hk] = nextMin
	}
	delete(s.lastVerifiedGenByHost, hk)
	delete(s.persistedProofKeyByHost, hk)
	s.advanceMinValidAuthEpochForHostLocked(hk, s.minValidAuthEpochForHostLocked(hk)+1)
	s.pruneVerifiedLifetimeMapsLocked()
}

// revokeActiveVerifiedLifetimeLocked advances the per-host monotonic
// minValidVerifiedGenByHost and minValidAuthEpochByHost watermarks on explicit
// auth expiration, revocation, unpair, or account switch so older lifetimes
// for that exact host stay permanently fenced without invalidating another
// host's benignly disconnected queued renewal. When invoked for the active
// connection, it atomically bumps authEpoch and rolls back any unpersisted
// in-memory token to that host's persistedSecretByHost entry.
func (s *AppStore) revokeActiveVerifiedLifetimeLocked(connGen uint64) {
	if connGen == s.connGen {
		hk := s.hostKeyForConnLocked(connGen, s.verifiedLifetimeGen)
		if hk.hostID != "" {
			nextMin := s.nextVerifiedLifetimeGen + 1
			if s.minValidVerifiedGenByHost == nil {
				s.minValidVerifiedGenByHost = map[hostSecretKey]uint64{}
			}
			if nextMin > s.minValidVerifiedGenByHost[hk] {
				s.minValidVerifiedGenByHost[hk] = nextMin
			}
			delete(s.lastVerifiedGenByHost, hk)
			delete(s.persistedProofKeyByHost, hk)
		}
		if connGen != 0 {
			delete(s.lastVerifiedGenByConn, connGen)
		}
		s.verifiedLifetimeGen = 0
		if s.client != nil {
			var minEpoch uint64
			var persisted string
			if hk.hostID != "" {
				minEpoch = s.minValidAuthEpochForHostLocked(hk) + 1
				persisted = s.persistedSecretByHost[hk]
			}
			newEpoch := s.client.BumpAuthEpochAndSetTokenSilent(minEpoch, persisted, persisted != "")
			if hk.hostID != "" {
				s.advanceMinValidAuthEpochForHostLocked(hk, newEpoch)
			}
		} else if hk.hostID != "" {
			s.advanceMinValidAuthEpochForHostLocked(hk, s.minValidAuthEpochForHostLocked(hk)+1)
		}
	} else if connGen != 0 {
		oldVGen := s.lastVerifiedGenByConn[connGen]
		hk := s.hostKeyForConnLocked(connGen, oldVGen)
		if oldVGen != 0 {
			delete(s.lastVerifiedGenByConn, connGen)
			delete(s.verifiedProofKey, oldVGen)
			delete(s.verifiedProofToken, oldVGen)
			delete(s.verifiedProofHost, oldVGen)
			delete(s.verifiedHostOpGen, oldVGen)
			if hk.hostID != "" {
				activeSameHost := s.verifiedLifetimeGen != 0 && s.hostKeyForConnLocked(s.connGen, s.verifiedLifetimeGen) == hk
				if !activeSameHost || oldVGen < s.verifiedLifetimeGen {
					if s.minValidVerifiedGenByHost == nil {
						s.minValidVerifiedGenByHost = map[hostSecretKey]uint64{}
					}
					if oldVGen+1 > s.minValidVerifiedGenByHost[hk] {
						s.minValidVerifiedGenByHost[hk] = oldVGen + 1
					}
				}
				if !activeSameHost {
					delete(s.persistedProofKeyByHost, hk)
				}
			}
		}
		if hk.hostID != "" && s.hostKeyForConnLocked(s.connGen, s.verifiedLifetimeGen) != hk {
			s.advanceMinValidAuthEpochForHostLocked(hk, s.minValidAuthEpochForHostLocked(hk)+1)
		}
	}
	s.pruneVerifiedLifetimeMapsLocked()
}

func (s *AppStore) setVerifiedProofKeyLocked(vGen uint64, key config.CredentialBinding, token string) {
	if vGen == 0 || key == (config.CredentialBinding{}) {
		return
	}
	if vHost, ok := s.verifiedProofHost[vGen]; ok && vHost.ID != "" {
		if s.isVerifiedGenRevokedForHostLocked(makeHostSecretKey(vHost.ID, vHost.AddedAt), vGen) {
			return
		}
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

func (s *AppStore) authoritativePrevProofKeyForOpLocked(hk hostSecretKey, op pendingSecretOp) config.CredentialBinding {
	if cur := s.persistedProofKeyForHostLocked(hk); cur != (config.CredentialBinding{}) {
		return cur
	}
	return s.verifiedProofKeyForOpLocked(op)
}

func (s *AppStore) onProofAdvancedLocked(hk hostSecretKey, op pendingSecretOp, prevKey, nextKey config.CredentialBinding) {
	if nextKey == (config.CredentialBinding{}) {
		return
	}
	s.setPersistedProofKeyLocked(hk, nextKey)
	if s.verifiedProofKey == nil {
		s.verifiedProofKey = map[uint64]config.CredentialBinding{}
	}
	if op.secret != "" && s.verifiedProofToken == nil {
		s.verifiedProofToken = map[uint64]string{}
	}
	if op.verifiedGen != 0 && !s.isVerifiedGenRevokedForHostLocked(hk, op.verifiedGen) {
		s.verifiedProofKey[op.verifiedGen] = nextKey
		if op.secret != "" {
			s.verifiedProofToken[op.verifiedGen] = op.secret
		}
	}
	for g, vHost := range s.verifiedProofHost {
		if makeHostSecretKey(vHost.ID, vHost.AddedAt) == hk && !s.isVerifiedGenRevokedForHostLocked(hk, g) {
			s.verifiedProofKey[g] = nextKey
			if op.secret != "" {
				s.verifiedProofToken[g] = op.secret
			}
		}
	}
	if !s.closed && s.phase != PhaseExpired && s.identityHostID == op.hostID &&
		(op.addedAt.IsZero() || s.profileAddedAt.Equal(op.addedAt)) {
		if active, ok := s.cfg.ActiveHost(); ok && active.ID == op.hostID &&
			(op.addedAt.IsZero() || active.AddedAt.Equal(op.addedAt)) {
			if s.workspaceKey == prevKey || (s.connGen == op.connGen && s.outboxSessionLocked().Verified) {
				s.workspaceKey = nextKey
			}
		}
	}
	if s.closed && s.closedWhileVerifiedHost != nil &&
		s.closedWhileVerifiedHost.ID == op.hostID &&
		(op.addedAt.IsZero() || s.closedWhileVerifiedHost.AddedAt.Equal(op.addedAt)) {
		if s.closedWhileVerifiedKey == prevKey || s.closedWhileVerifiedConnGen == op.connGen {
			s.closedWhileVerifiedKey = nextKey
			if op.secret != "" {
				s.closedWhileVerifiedToken = op.secret
			}
		}
	}
	s.pruneVerifiedLifetimeMapsLocked()
}

func (s *AppStore) bindPendingPreBindSecretOpsLocked(
	connGen uint64,
	h config.HostProfile,
	prevEpoch, newEpoch, newVGen uint64,
	prevKey config.CredentialBinding,
) {
	hCopy := h
	upgrade := func(op *pendingSecretOp) {
		if op == nil {
			return
		}
		if op.connGen == connGen &&
			op.verifiedGen == 0 &&
			op.hostID == h.ID &&
			(op.addedAt.IsZero() || op.addedAt.Equal(h.AddedAt)) &&
			op.authEpoch == prevEpoch {
			op.authEpoch = newEpoch
			op.verifiedGen = newVGen
			op.verifiedHost = &hCopy
			op.prevWorkspaceKey = prevKey
		}
	}
	upgrade(s.inFlightSecretOp)
	for i := range s.pendingPostDrainSecrets {
		upgrade(&s.pendingPostDrainSecrets[i])
	}
}

func (s *AppStore) isPendingSecretOpRevokedLocked(op pendingSecretOp) bool {
	hk := makeHostSecretKey(op.hostID, op.addedAt)
	if !s.hostMatchesKeyLocked(hk) {
		return true
	}
	if op.verifiedGen != 0 {
		return s.isVerifiedGenRevokedForHostLocked(hk, op.verifiedGen)
	}
	// Pre-bind /me renewals (verifiedGen == 0) must never bypass fencing.
	if s.closed || s.connGen != op.connGen || op.authEpoch == 0 {
		return true
	}
	if s.client != nil && op.authEpoch < s.client.AuthEpoch() {
		return true
	}
	if op.authEpoch < s.minValidAuthEpochForHostLocked(hk) {
		return true
	}
	return false
}

// authoritativeSecretForHostLocked returns the latest authoritative secret that
// should reside on disk for hk across all strictly host-scoped tiers.
func (s *AppStore) authoritativeSecretForHostLocked(hk hostSecretKey) (string, time.Time, string) {
	if s.cfg == nil || hk.hostID == "" {
		return "", time.Time{}, ""
	}
	saved, ok := s.cfg.Host(hk.hostID)
	if !ok || (hk.addedAt != 0 && makeHostSecretKey(saved.ID, saved.AddedAt).addedAt != hk.addedAt) {
		return "", time.Time{}, ""
	}
	minValid := s.minValidVerifiedGenForHostLocked(hk)

	if !s.closed && s.phase != PhaseExpired &&
		s.outboxSessionLocked().Verified &&
		s.verifiedLifetimeGen != 0 && s.verifiedLifetimeGen >= minValid &&
		s.identityHostID == saved.ID {
		if active, ok := s.cfg.ActiveHost(); ok &&
			active.ID == saved.ID &&
			active.AddedAt.Equal(saved.AddedAt) {
			targetTok := s.verifiedProofToken[s.verifiedLifetimeGen]
			if targetTok == "" {
				targetTok = s.persistedSecretForHostLocked(active.ID, active.AddedAt)
			}
			if targetTok == "" && s.client != nil {
				targetTok = s.client.Token()
			}
			if targetTok != "" {
				return active.ID, active.AddedAt, targetTok
			}
		}
	}

	if s.closed && s.closedWhileVerifiedHost != nil &&
		s.closedWhileVerifiedGen != 0 && s.closedWhileVerifiedGen >= minValid &&
		s.closedWhileVerifiedHost.ID == saved.ID &&
		s.closedWhileVerifiedHost.AddedAt.Equal(saved.AddedAt) &&
		s.closedWhileVerifiedToken != "" {
		return s.closedWhileVerifiedHost.ID, s.closedWhileVerifiedHost.AddedAt, s.closedWhileVerifiedToken
	}

	if latestVGen := s.lastVerifiedGenByHost[hk]; latestVGen != 0 && latestVGen >= minValid {
		if vTok := s.verifiedProofToken[latestVGen]; vTok != "" {
			if vHost, ok := s.verifiedProofHost[latestVGen]; ok &&
				vHost.ID == saved.ID &&
				vHost.AddedAt.Equal(saved.AddedAt) {
				return vHost.ID, vHost.AddedAt, vTok
			}
		}
	}

	if persisted := s.persistedSecretByHost[hk]; persisted != "" {
		return saved.ID, saved.AddedAt, persisted
	}
	return "", time.Time{}, ""
}

// selectVariantBRepairTargetLocked selects the exact replacement secret for
// (op.hostID, op.addedAt) after a revoked SaveSecret write completed in flight.
func (s *AppStore) selectVariantBRepairTargetLocked(op pendingSecretOp) (string, time.Time, string) {
	if s.cfg == nil || s.cfg.HostOpGen(op.hostID) != op.hostOpGen {
		return "", time.Time{}, ""
	}
	hk := makeHostSecretKey(op.hostID, op.addedAt)
	hostID, addedAt, targetTok := s.authoritativeSecretForHostLocked(hk)
	if targetTok == "" || targetTok == op.secret {
		return "", time.Time{}, ""
	}
	return hostID, addedAt, targetTok
}

func (s *AppStore) runCompensatingSecretRepair(hk hostSecretKey, hostID string, addedAt time.Time, repairToken string, opHostOpGen uint64) {
	defer func() {
		s.mu.Lock()
		if s.secretRepairInFlight != nil {
			if s.secretRepairInFlight[hk] <= 1 {
				delete(s.secretRepairInFlight, hk)
			} else {
				s.secretRepairInFlight[hk]--
			}
		}
		s.cleanupReplacedHostKeyLocked(hk)
		s.mu.Unlock()
	}()
	if s.cfg.SaveSecretIfAddedAt(hostID, addedAt, repairToken) == nil {
		s.mu.Lock()
		delete(s.pendingSecretRepairs, hk)
		if s.cfg.HostOpGen(hostID) == opHostOpGen {
			s.setPersistedSecretLocked(hostID, addedAt, repairToken)
		}
		s.mu.Unlock()
		return
	}
	// First compensating repair failed: re-evaluate the latest authoritative
	// secret for hk under s.mu (picking up any concurrent rebind) and retry once.
	s.mu.Lock()
	retryHostID, retryAdded, retryToken := s.authoritativeSecretForHostLocked(hk)
	s.mu.Unlock()
	if retryToken == "" {
		return
	}
	if s.cfg.SaveSecretIfAddedAt(retryHostID, retryAdded, retryToken) == nil {
		s.mu.Lock()
		delete(s.pendingSecretRepairs, hk)
		if s.hostMatchesKeyLocked(hk) {
			s.setPersistedSecretLocked(retryHostID, retryAdded, retryToken)
		}
		s.mu.Unlock()
		return
	}
	// Persistent fault: defer repair to the next drain, ConnectHost, or Close
	// without spinning inside the current loop.
	s.mu.Lock()
	if s.hostMatchesKeyLocked(hk) {
		if s.pendingSecretRepairs == nil {
			s.pendingSecretRepairs = map[hostSecretKey]struct{}{}
		}
		s.pendingSecretRepairs[hk] = struct{}{}
		s.bumpSecretWriteSeqLocked(hk)
	}
	s.mu.Unlock()
}

func (s *AppStore) flushPendingSecretRepairsIfNeeded() {
	s.mu.RLock()
	hasRepairs := len(s.pendingSecretRepairs) > 0
	s.mu.RUnlock()
	if hasRepairs {
		s.drainPendingSecretOps()
	}
}

// flushPendingSecretRepairsOnce attempts each deferred compensating repair at
// most once (never spinning on persistent faults). Caller owns secretFlushActive.
func (s *AppStore) flushPendingSecretRepairsOnce() {
	if s.cfg == nil {
		return
	}
	s.mu.Lock()
	if len(s.pendingSecretRepairs) == 0 {
		s.mu.Unlock()
		return
	}
	keys := make([]hostSecretKey, 0, len(s.pendingSecretRepairs))
	for hk := range s.pendingSecretRepairs {
		keys = append(keys, hk)
	}
	s.mu.Unlock()

	for _, hk := range keys {
		s.mu.Lock()
		if _, stillPending := s.pendingSecretRepairs[hk]; !stillPending {
			s.mu.Unlock()
			continue
		}
		hostID, addedAt, repairToken := s.authoritativeSecretForHostLocked(hk)
		if repairToken == "" {
			delete(s.pendingSecretRepairs, hk)
			s.cleanupReplacedHostKeyLocked(hk)
			s.mu.Unlock()
			continue
		}
		if s.secretRepairInFlight == nil {
			s.secretRepairInFlight = map[hostSecretKey]int{}
		}
		s.secretRepairInFlight[hk]++
		s.mu.Unlock()

		err := s.cfg.SaveSecretIfAddedAt(hostID, addedAt, repairToken)

		s.mu.Lock()
		if s.secretRepairInFlight[hk] <= 1 {
			delete(s.secretRepairInFlight, hk)
		} else {
			s.secretRepairInFlight[hk]--
		}
		if err == nil {
			delete(s.pendingSecretRepairs, hk)
			if s.hostMatchesKeyLocked(hk) {
				s.setPersistedSecretLocked(hostID, addedAt, repairToken)
			}
		} else if !s.hostMatchesKeyLocked(hk) {
			delete(s.pendingSecretRepairs, hk)
		}
		s.cleanupReplacedHostKeyLocked(hk)
		s.mu.Unlock()
	}
}

func (s *AppStore) pruneVerifiedLifetimeMapsLocked() {
	for g, vHost := range s.verifiedProofHost {
		if s.isVerifiedGenRevokedForHostLocked(makeHostSecretKey(vHost.ID, vHost.AddedAt), g) {
			delete(s.verifiedProofKey, g)
			delete(s.verifiedProofToken, g)
			delete(s.verifiedProofHost, g)
			delete(s.verifiedHostOpGen, g)
		}
	}
	if len(s.verifiedProofKey) > 64 {
		pinned := map[uint64]bool{s.verifiedLifetimeGen: true}
		if s.inFlightSecretOp != nil && s.inFlightSecretOp.verifiedGen != 0 {
			pinned[s.inFlightSecretOp.verifiedGen] = true
		}
		for _, op := range s.pendingPostDrainSecrets {
			if op.verifiedGen != 0 {
				pinned[op.verifiedGen] = true
			}
		}
		for g := range s.verifiedProofKey {
			if !pinned[g] && g+64 < s.nextVerifiedLifetimeGen {
				delete(s.verifiedProofKey, g)
				delete(s.verifiedProofToken, g)
				delete(s.verifiedProofHost, g)
				delete(s.verifiedHostOpGen, g)
			}
		}
	}
	for c, vGen := range s.lastVerifiedGenByConn {
		hk := s.hostKeyForConnLocked(c, vGen)
		if (hk.hostID != "" && s.isVerifiedGenRevokedForHostLocked(hk, vGen)) ||
			(len(s.lastVerifiedGenByConn) > 64 && c != s.connGen && c+64 < s.connGen) {
			delete(s.lastVerifiedGenByConn, c)
			if c != s.connGen {
				delete(s.connHostByGen, c)
			}
		}
	}
	if len(s.connHostByGen) > 64 {
		for c := range s.connHostByGen {
			if c != s.connGen && c+64 < s.connGen {
				delete(s.connHostByGen, c)
			}
		}
	}
	for hk, vGen := range s.lastVerifiedGenByHost {
		if s.isVerifiedGenRevokedForHostLocked(hk, vGen) {
			delete(s.lastVerifiedGenByHost, hk)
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
	hk := makeHostSecretKey(hostID, addedAt)
	if reqAuthEpoch == 0 || (s.client != nil && s.client.AuthEpoch() != reqAuthEpoch) || reqAuthEpoch < s.minValidAuthEpochForHostLocked(hk) {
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
	if s.phase != PhaseExpired && s.outboxSessionLocked().Verified && s.verifiedLifetimeGen != 0 && !s.isVerifiedGenRevokedForHostLocked(hk, s.verifiedLifetimeGen) {
		hCopy := active
		op.verifiedGen = s.verifiedLifetimeGen
		op.verifiedHost = &hCopy
		op.prevWorkspaceKey = s.workspaceKey
	} else if s.phase != PhaseExpired {
		// Benign SetOnline(false) paused live verification while a request on
		// this connection was already in flight; preserve the active verified
		// lifetime chain as long as it was not revoked or replaced.
		if vGen := s.lastVerifiedGenByConn[myGen]; vGen != 0 && !s.isVerifiedGenRevokedForHostLocked(hk, vGen) {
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
	s.bumpSecretWriteSeqLocked(hk)
	deferNow := s.deferHostIOActiveLocked()
	s.mu.Unlock()
	if !deferNow {
		s.drainPendingSecretOps()
	}
}
