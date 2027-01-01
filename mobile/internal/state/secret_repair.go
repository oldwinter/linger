package state

import (
	"context"
	"time"

	"github.com/oldwinter/linger/mobile/internal/config"
)

func (s *AppStore) clearSecretFlushActiveLocked() {
	s.secretFlushActive = false
	if s.secretFlushDone != nil {
		close(s.secretFlushDone)
		s.secretFlushDone = nil
	}
}

func (s *AppStore) runDrainerBody() {
	active := true
	defer func() {
		if active {
			s.mu.Lock()
			s.clearSecretFlushActiveLocked()
			s.mu.Unlock()
		}
	}()
	defer func() {
		if !active {
			return
		}
		for {
			op, ok := s.popPendingSecretOpOrClearActive()
			if !ok {
				active = false
				return
			}
			s.executePendingSecretOpSafe(op)
		}
	}()

	s.flushPendingSecretRepairsOnce()
	for {
		op, ok := s.popPendingSecretOpOrClearActive()
		if !ok {
			active = false
			return
		}
		s.executePendingSecretOp(op)
	}
}

func (s *AppStore) workspaceProofForExpireLocked(hostID string, addedAt time.Time, key config.CredentialBinding) ([]byte, bool) {
	if s.cfg == nil || hostID == "" {
		return nil, false
	}
	proof, shouldClear := s.cfg.WorkspaceProofFor(hostID, addedAt, key)
	if shouldClear {
		return proof, true
	}
	if persistedKey := s.persistedProofKeyForHostLocked(makeHostSecretKey(hostID, addedAt)); persistedKey != (config.CredentialBinding{}) && persistedKey != key {
		return s.cfg.WorkspaceProofFor(hostID, addedAt, persistedKey)
	}
	return nil, false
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
	for c, connHK := range s.connHostByGen {
		if connHK == hk && c != s.connGen {
			delete(s.connHostByGen, c)
			delete(s.lastVerifiedGenByConn, c)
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
	for _, vHost := range s.verifiedProofHost {
		add(makeHostSecretKey(vHost.ID, vHost.AddedAt))
	}
	for _, hk := range s.connHostByGen {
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

// flushPendingSecretRepairsSync joins any currently active compensating-repair
// owner until it completes and then claims ownership for one fresh synchronous
// repair pass over any entries still remaining in pendingSecretRepairs. It never
// blocks when only a regular (non-repair) secret write holds secretFlushActive,
// preserving deadlock freedom for SecretsBackend.Set hooks awaiting Close().
func (s *AppStore) flushPendingSecretRepairsSync(ctx context.Context) {
	if s.cfg == nil {
		return
	}
	if ctx == nil {
		ctx = context.Background()
	}
	attemptedOwnPass := false
	for {
		s.mu.Lock()
		hasPending := len(s.pendingSecretRepairs) > 0
		hasActiveRepair := len(s.secretRepairInFlight) > 0
		if !hasPending && !hasActiveRepair {
			s.mu.Unlock()
			return
		}
		if s.secretFlushActive {
			doneCh := s.secretFlushDone
			s.mu.Unlock()
			if doneCh == nil {
				return
			}
			select {
			case <-doneCh:
				continue
			case <-ctx.Done():
				return
			}
		}
		if attemptedOwnPass || !hasPending {
			s.mu.Unlock()
			return
		}
		attemptedOwnPass = true
		s.secretFlushActive = true
		s.secretFlushDone = make(chan struct{})
		s.mu.Unlock()

		s.runDrainerBody()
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
