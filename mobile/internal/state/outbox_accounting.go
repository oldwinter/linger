package state

import (
	"context"
	"strings"

	"github.com/oldwinter/linger/mobile/internal/cache"
)

// outboxAttemptAccountedError marks a send/preflight failure whose SQLite
// attempt increment or MaxOutboxAttempts/permanent exhaustion has already been
// persisted (for example, before unlocking messageDrainMu to run host
// retraction callbacks) so drainMessageOutboxItems does not double-charge it.
type outboxAttemptAccountedError struct {
	err       error
	exhausted bool
}

func (e outboxAttemptAccountedError) Error() string { return e.err.Error() }
func (e outboxAttemptAccountedError) Unwrap() error { return e.err }

type outboxAccountingKey struct {
	scope  string
	itemID int64
}

// pendingOutboxAccounting records a failed SQLite ACK/attempt accounting write
// for an outbox item after an already-observed server failure (such as a 1-shot
// ACK DELETE fault). Keyed by canonical workspaceScope so disconnect + relogin
// into the same workspace still enforces the barrier before any network GET or
// POST for the item.
type pendingOutboxAccounting struct {
	permanent bool
	origErr   error
}

func (s *AppStore) ackOutboxItem(
	ctx context.Context,
	cs *cache.Store,
	item cache.OutboxItem,
	onAck func(cache.OutboxItem),
) error {
	s.outboxMu.Lock()
	ackErr := cs.AckOutbox(ctx, item.ID)
	if ackErr == nil && onAck != nil {
		onAck(item)
	}
	s.outboxMu.Unlock()
	return ackErr
}

func (s *AppStore) recordOutboxTransientFailure(
	ctx context.Context,
	cs *cache.Store,
	item cache.OutboxItem,
	sendErr error,
	onAck func(cache.OutboxItem),
) (exhausted bool, missing bool, dbErr error) {
	// Read the authoritative live SQLite Attempts count under outboxMu.Lock()
	// so re-entrant drains that already incremented Attempts never miss
	// exhaustion at MaxOutboxAttempts.
	s.outboxMu.Lock()
	liveItem, exists, getErr := cs.GetOutboxItem(ctx, item.ID)
	if getErr != nil {
		s.outboxMu.Unlock()
		return false, false, getErr
	}
	if !exists {
		if onAck != nil {
			onAck(item)
		}
		s.outboxMu.Unlock()
		return false, true, nil
	}
	if liveItem.Attempts+1 >= cache.MaxOutboxAttempts {
		ackErr := cs.AckOutbox(ctx, item.ID)
		if ackErr == nil && onAck != nil {
			onAck(liveItem)
		}
		s.outboxMu.Unlock()
		return ackErr == nil, false, ackErr
	}
	markErr := cs.MarkOutboxAttempt(ctx, item.ID, sendErr.Error())
	s.outboxMu.Unlock()
	return false, false, markErr
}

func (s *AppStore) recordUnresolvedOutboxAccounting(scope string, itemID int64, permanent bool, origErr error) {
	if scope == "" || itemID <= 0 {
		return
	}
	s.outboxMu.Lock()
	if s.outboxUnresolvedAccounting == nil {
		s.outboxUnresolvedAccounting = map[outboxAccountingKey]pendingOutboxAccounting{}
	}
	s.outboxUnresolvedAccounting[outboxAccountingKey{scope: scope, itemID: itemID}] = pendingOutboxAccounting{
		permanent: permanent,
		origErr:   origErr,
	}
	s.outboxMu.Unlock()
}

func (s *AppStore) clearUnresolvedOutboxAccounting(scope string, itemID int64) {
	if scope == "" || itemID <= 0 {
		return
	}
	s.outboxMu.Lock()
	delete(s.outboxUnresolvedAccounting, outboxAccountingKey{scope: scope, itemID: itemID})
	s.outboxMu.Unlock()
}

func (s *AppStore) clearUnresolvedOutboxAccountingForScope(scope string) {
	if scope == "" {
		return
	}
	s.outboxMu.Lock()
	for k := range s.outboxUnresolvedAccounting {
		if k.scope == scope {
			delete(s.outboxUnresolvedAccounting, k)
		}
	}
	s.outboxMu.Unlock()
}

// resolvePendingOutboxAccounting completes any unresolved SQLite ACK or attempt
// accounting barrier for (scope, item.ID) BEFORE drainMessageOutboxItems issues
// any network preflight GET or POST. If completion fails again, it fails closed
// with fatalErr so the item is never replayed or POSTed.
func (s *AppStore) resolvePendingOutboxAccounting(
	scope string,
	cs *cache.Store,
	item cache.OutboxItem,
	onAck func(cache.OutboxItem),
) (handled bool, skip bool, lastItemErr error, fatalErr error) {
	if scope == "" {
		return false, false, nil, nil
	}
	key := outboxAccountingKey{scope: scope, itemID: item.ID}
	s.outboxMu.Lock()
	pending, ok := s.outboxUnresolvedAccounting[key]
	s.outboxMu.Unlock()
	if !ok {
		return false, false, nil, nil
	}

	accCtx := s.closeContext()
	if pending.permanent {
		if ackErr := s.ackOutboxItem(accCtx, cs, item, onAck); ackErr != nil {
			return true, false, nil, ackErr
		}
		s.clearUnresolvedOutboxAccounting(scope, item.ID)
		return true, true, pending.origErr, nil
	}
	exhausted, missing, dbErr := s.recordOutboxTransientFailure(accCtx, cs, item, pending.origErr, onAck)
	if dbErr != nil {
		return true, false, nil, dbErr
	}
	s.clearUnresolvedOutboxAccounting(scope, item.ID)
	if exhausted || missing {
		return true, true, pending.origErr, nil
	}
	return false, false, nil, nil
}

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

func (s *AppStore) collectOutboxInlineQuoteTargetIDs(pl messageOutboxPayload) []string {
	seen := make(map[string]bool)
	var ids []string
	for _, q := range pl.InlineQuotes {
		id := strings.TrimSpace(q.MessageID)
		if id == "" || seen[id] {
			continue
		}
		seen[id] = true
		ids = append(ids, id)
	}
	if _, _, hasBlock := extractLeadingBlockquote(normalizeQuoteNewlines(pl.RawMessage)); hasBlock {
		for _, cid := range pl.ContextMessageIDs {
			cid = strings.TrimSpace(cid)
			if cid == "" || seen[cid] {
				continue
			}
			seen[cid] = true
			ids = append(ids, cid)
		}
	}
	return ids
}

func collectAllPayloadRefIDs(contextIDs []string, quotes []InlineQuote) []string {
	seen := make(map[string]bool)
	var ids []string
	for _, cid := range contextIDs {
		cid = strings.TrimSpace(cid)
		if cid == "" || seen[cid] {
			continue
		}
		seen[cid] = true
		ids = append(ids, cid)
	}
	for _, q := range quotes {
		id := strings.TrimSpace(q.MessageID)
		if id == "" || seen[id] {
			continue
		}
		seen[id] = true
		ids = append(ids, id)
	}
	return ids
}
