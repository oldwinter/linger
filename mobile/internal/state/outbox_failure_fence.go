package state

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"

	"github.com/oldwinter/linger/mobile/internal/cache"
)

const maxExhaustedOutboxItems = 512

// outboxRuntimeState groups workspace-scoped outbox exhaustion fences,
// monotonic cache-stats sequencing, and per-scope pending cache scrubs that
// survive resetWorkspaceLocked across 401 expiry / reconnect cycles.
// All fields are guarded by s.mu.
type outboxRuntimeState struct {
	exhaustedOutboxItems        map[int64]error
	exhaustedOutboxOrder        []int64
	cacheStatsSeq               uint64
	workspacePendingCacheScrubs map[string]map[string]map[string]bool
}

// outboxAttemptAccountedError marks a preflight/send failure whose SQLite
// attempt increment, exhaustion fence, or MaxOutboxAttempts ACK-deletion was
// already recorded under outboxMu.Lock() before releasing messageDrainMu.
type outboxAttemptAccountedError struct {
	err          error
	continueNext bool
}

func (e outboxAttemptAccountedError) Error() string { return e.err.Error() }
func (e outboxAttemptAccountedError) Unwrap() error { return e.err }

func (s *AppStore) recordCommittedOutboxItem(session OutboxSession, itemID int64) bool {
	if itemID <= 0 {
		return false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if !s.sameWorkspaceCacheLocked(session.Scope, session.TenantID, session.Cache, session.Generation) {
		return false
	}
	if s.committedOutboxItems == nil {
		s.committedOutboxItems = map[int64]struct{}{}
	}
	if _, exists := s.committedOutboxItems[itemID]; exists {
		return true
	}
	s.committedOutboxItems[itemID] = struct{}{}
	s.committedOutboxOrder = append(s.committedOutboxOrder, itemID)
	for len(s.committedOutboxItems) > maxCommittedOutboxItems && len(s.committedOutboxOrder) > 0 {
		oldest := s.committedOutboxOrder[0]
		s.committedOutboxOrder = s.committedOutboxOrder[1:]
		delete(s.committedOutboxItems, oldest)
	}
	if len(s.committedOutboxOrder) > maxCommittedOutboxItems*2 {
		compacted := make([]int64, 0, len(s.committedOutboxItems))
		for _, id := range s.committedOutboxOrder {
			if _, ok := s.committedOutboxItems[id]; ok {
				compacted = append(compacted, id)
			}
		}
		s.committedOutboxOrder = compacted
	}
	return true
}

func (s *AppStore) hasCommittedOutboxItem(itemID int64) bool {
	if itemID <= 0 {
		return false
	}
	s.mu.RLock()
	defer s.mu.RUnlock()
	_, ok := s.committedOutboxItems[itemID]
	return ok
}

func (s *AppStore) clearCommittedOutboxItem(itemID int64) {
	if itemID <= 0 {
		return
	}
	s.mu.Lock()
	delete(s.committedOutboxItems, itemID)
	if len(s.committedOutboxItems) == 0 {
		s.committedOutboxOrder = nil
	}
	s.mu.Unlock()
}

func (s *AppStore) recordExhaustedOutboxItem(cs *cache.Store, itemID int64, cause error) {
	if itemID <= 0 {
		return
	}
	if cause == nil {
		cause = errors.New("state: outbox item exhausted")
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if cs != nil && s.cacheStore != cs {
		return
	}
	if s.exhaustedOutboxItems == nil {
		s.exhaustedOutboxItems = map[int64]error{}
	}
	if _, exists := s.exhaustedOutboxItems[itemID]; exists {
		return
	}
	s.exhaustedOutboxItems[itemID] = cause
	s.exhaustedOutboxOrder = append(s.exhaustedOutboxOrder, itemID)
	for len(s.exhaustedOutboxItems) > maxExhaustedOutboxItems && len(s.exhaustedOutboxOrder) > 0 {
		oldest := s.exhaustedOutboxOrder[0]
		s.exhaustedOutboxOrder = s.exhaustedOutboxOrder[1:]
		delete(s.exhaustedOutboxItems, oldest)
	}
	if len(s.exhaustedOutboxOrder) > maxExhaustedOutboxItems*2 {
		compacted := make([]int64, 0, len(s.exhaustedOutboxItems))
		for _, id := range s.exhaustedOutboxOrder {
			if _, ok := s.exhaustedOutboxItems[id]; ok {
				compacted = append(compacted, id)
			}
		}
		s.exhaustedOutboxOrder = compacted
	}
}

func (s *AppStore) exhaustedOutboxItemError(cs *cache.Store, itemID int64) (error, bool) {
	if itemID <= 0 {
		return nil, false
	}
	s.mu.RLock()
	defer s.mu.RUnlock()
	if cs != nil && s.cacheStore != cs {
		return nil, false
	}
	err, ok := s.exhaustedOutboxItems[itemID]
	return err, ok
}

func (s *AppStore) clearExhaustedOutboxItem(itemID int64) {
	if itemID <= 0 {
		return
	}
	s.mu.Lock()
	delete(s.exhaustedOutboxItems, itemID)
	if len(s.exhaustedOutboxItems) == 0 {
		s.exhaustedOutboxOrder = nil
	}
	s.mu.Unlock()
}

// recordOutboxItemFailure charges sendErr against item in SQLite under
// outboxMu.Lock() using store-scoped closeContext so caller ctx cancellation
// never aborts fifth-attempt accounting or ACK-deletion. When AckOutbox or
// fifth-attempt lookup fails with a storage error, item.ID is fenced in
// exhaustedOutboxItems so no re-entrant or subsequent drain can issue an extra
// GET or POST past cache.MaxOutboxAttempts.
func (s *AppStore) recordOutboxItemFailure(
	cs *cache.Store,
	item cache.OutboxItem,
	sendErr error,
	onAck func(cache.OutboxItem),
) (continueNext bool, retErr error) {
	opCtx := s.closeContext()
	if errors.Is(sendErr, cache.ErrPermanentOutboxFailure) {
		s.outboxMu.Lock()
		ackErr := cs.AckOutbox(opCtx, item.ID)
		if ackErr == nil {
			s.clearExhaustedOutboxItem(item.ID)
			if onAck != nil {
				onAck(item)
			}
		} else {
			s.recordExhaustedOutboxItem(cs, item.ID, sendErr)
		}
		s.outboxMu.Unlock()
		if ackErr != nil {
			return false, ackErr
		}
		return true, sendErr
	}
	s.outboxMu.Lock()
	liveItem, exists, getErr := cs.GetOutboxItem(opCtx, item.ID)
	if getErr != nil {
		if item.Attempts+1 >= cache.MaxOutboxAttempts {
			s.recordExhaustedOutboxItem(cs, item.ID, sendErr)
		}
		s.outboxMu.Unlock()
		return false, getErr
	}
	if !exists {
		s.clearExhaustedOutboxItem(item.ID)
		if onAck != nil {
			onAck(item)
		}
		s.outboxMu.Unlock()
		return false, sendErr
	}
	if liveItem.Attempts+1 >= cache.MaxOutboxAttempts {
		ackErr := cs.AckOutbox(opCtx, item.ID)
		if ackErr == nil {
			s.clearExhaustedOutboxItem(item.ID)
			if onAck != nil {
				onAck(liveItem)
			}
		} else {
			s.recordExhaustedOutboxItem(cs, item.ID, sendErr)
		}
		s.outboxMu.Unlock()
		if ackErr != nil {
			return false, ackErr
		}
		return true, sendErr
	}
	markErr := cs.MarkOutboxAttempt(opCtx, item.ID, sendErr.Error())
	s.outboxMu.Unlock()
	if markErr != nil {
		return false, markErr
	}
	return false, sendErr
}

func clonePendingCacheScrubs(src map[string]map[string]bool) map[string]map[string]bool {
	if len(src) == 0 {
		return nil
	}
	out := make(map[string]map[string]bool, len(src))
	for rid, ids := range src {
		if len(ids) == 0 {
			continue
		}
		cp := make(map[string]bool, len(ids))
		for id, v := range ids {
			if v {
				cp[id] = true
			}
		}
		if len(cp) > 0 {
			out[rid] = cp
		}
	}
	if len(out) == 0 {
		return nil
	}
	return out
}

func (s *AppStore) pendingCacheScrubsFilePath(scope string) string {
	if s.dataDir == "" || strings.TrimSpace(scope) == "" {
		return ""
	}
	return filepath.Join(s.dataDir, "cache", "workspaces-v1", scope+".pending-scrubs.json")
}

// syncPendingCacheScrubsFile mirrors non-empty pending tombstone IDs (opaque
// roomID/messageID pairs only, never message plaintext) beside the workspace
// SQLite file so even persistent SQLite UPDATE faults before 401 expiry are
// scrubbed immediately when the workspace reopens.
func (s *AppStore) syncPendingCacheScrubsFile(scope string, pending map[string]map[string]bool) {
	path := s.pendingCacheScrubsFilePath(scope)
	if path == "" {
		return
	}
	if len(pending) == 0 {
		_ = os.Remove(path)
		return
	}
	serialized := make(map[string][]string, len(pending))
	for rid, idSet := range pending {
		if ids := sortedIDsFromSet(idSet); len(ids) > 0 {
			serialized[rid] = ids
		}
	}
	if len(serialized) == 0 {
		_ = os.Remove(path)
		return
	}
	raw, err := json.Marshal(serialized)
	if err != nil {
		return
	}
	_ = os.MkdirAll(filepath.Dir(path), 0o700)
	_ = os.WriteFile(path, raw, 0o600)
}

func (s *AppStore) snapshotAndSyncPendingCacheScrubsFile(scope string) {
	if s.dataDir == "" || strings.TrimSpace(scope) == "" {
		return
	}
	s.mu.RLock()
	var snap map[string]map[string]bool
	if s.workspaceScope == scope {
		snap = clonePendingCacheScrubs(s.pendingCacheScrubs)
	} else if saved := s.workspacePendingCacheScrubs[scope]; len(saved) > 0 {
		snap = clonePendingCacheScrubs(saved)
	}
	s.mu.RUnlock()
	s.syncPendingCacheScrubsFile(scope, snap)
}

func (s *AppStore) loadPendingCacheScrubsFile(scope string) map[string][]string {
	path := s.pendingCacheScrubsFilePath(scope)
	if path == "" {
		return nil
	}
	raw, err := os.ReadFile(path)
	if err != nil || len(raw) == 0 {
		return nil
	}
	var loaded map[string][]string
	if json.Unmarshal(raw, &loaded) != nil {
		return nil
	}
	return loaded
}

func (s *AppStore) reconcilePendingCacheScrubsOnMount(ctx context.Context, session OutboxSession, cs *cache.Store) {
	if cs == nil || session.Scope == "" {
		return
	}
	if diskPending := s.loadPendingCacheScrubsFile(session.Scope); len(diskPending) > 0 {
		s.mu.Lock()
		if s.sameWorkspaceCacheLocked(session.Scope, session.TenantID, cs, session.Generation) {
			for rid, ids := range diskPending {
				if len(ids) == 0 {
					continue
				}
				s.recordPendingCacheScrubLocked(rid, ids)
				for _, id := range ids {
					s.recordRetractedIDLocked(rid, id)
				}
			}
		}
		s.mu.Unlock()
	}
	if s.PendingCacheScrubCount() > 0 {
		s.maybeFlushPendingCacheScrubs(s.closeContext(), session, cs)
	}
}

// flushPendingCacheScrubsBeforeExpiry performs a bounded synchronous retry of
// any failed retraction SQLite scrubs (e.g., transient outbox payload UPDATE
// error) before 401 auth expiry closes the workspace cache. Caller must obey
// messageDrainMu -> cacheWriteMu -> outboxMu -> s.mu.
func (s *AppStore) flushPendingCacheScrubsBeforeExpiry(session OutboxSession) {
	if session.Cache == nil || s.PendingCacheScrubCount() == 0 {
		return
	}
	s.cacheWriteMu.Lock()
	_, _, _, _ = s.flushPendingCacheScrubsUnderCacheMu(s.closeContext(), session, session.Cache)
	s.cacheWriteMu.Unlock()
}
