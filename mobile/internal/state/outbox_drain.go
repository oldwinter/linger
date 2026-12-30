package state

import (
	"context"
	"encoding/json"
	"errors"
	"slices"
	"strings"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/cache"
	"github.com/oldwinter/linger/mobile/internal/i18n"
)

const maxOutboxPostRetractionRebinds = 4

// outboxPreflightReadError wraps local SQLite outbox read/update failures that
// happen before any network send attempt so drainMessageOutboxItems aborts the
// drain without consuming an attempt, ACK-deleting the row, or clearing a
// paused target-computer marker.
type outboxPreflightReadError struct {
	err error
}

func (e outboxPreflightReadError) Error() string { return e.err.Error() }
func (e outboxPreflightReadError) Unwrap() error { return e.err }

func wrapOutboxPreflightReadError(err error) error {
	if err == nil {
		return nil
	}
	return outboxPreflightReadError{err: err}
}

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

// sameWorkspaceCacheLocked reports whether (scope, tenantID, cs) still refers
// to the active unlocked, non-expired, non-closed workspace cache. Same-owner
// reachability transitions (SetOnline(false/true)) advance workspaceGen without
// changing scope, tenant, or cache handle and remain matched, while real
// workspace switches, disconnects, biometric locks, expirations, and Close
// fail closed. Caller must hold s.mu (read or write).
func (s *AppStore) sameWorkspaceCacheLocked(scope, tenantID string, cs *cache.Store, gen uint64) bool {
	if s.biometricLocked || s.phase == PhaseExpired {
		return false
	}
	if s.closeCtx != nil && s.closeCtx.Err() != nil {
		return false
	}
	if cs != nil && s.cacheStore != cs {
		return false
	}
	if scope != "" {
		if s.workspaceScope != scope {
			return false
		}
		if tenantID != "" && s.tenantID != "" && s.tenantID != tenantID {
			return false
		}
		return true
	}
	return s.workspaceScope == "" && s.workspaceGen == gen
}

func (s *AppStore) sameWorkspaceCache(scope, tenantID string, cs *cache.Store, gen uint64) bool {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.sameWorkspaceCacheLocked(scope, tenantID, cs, gen)
}

// storeScrubContext returns the store-scoped closeContext when (scope, tenantID, cs)
// still matches the active unlocked, non-expired, non-closed workspace cache.
// Retraction cache scrubs are a store-level security invariant and must NEVER
// inherit caller RPC cancellation or ephemeral session.Bind cancellation.
func (s *AppStore) storeScrubContext(scope, tenantID string, cs *cache.Store, gen uint64) (context.Context, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if !s.sameWorkspaceCacheLocked(scope, tenantID, cs, gen) {
		return nil, false
	}
	closeCtx := s.closeContextLocked()
	if closeCtx.Err() != nil {
		return nil, false
	}
	return closeCtx, true
}

// sameOwnerCacheContext builds a local SQLite context decoupled strictly from
// ephemeral session.Bind(ctx) workspaceGen cancellations
// (errWorkspaceSessionBoundCanceled, e.g. SetOnline(true) advancing
// workspaceGen on the same workspace) while still honoring genuine caller
// cancellation (both pre-Bind and post-Bind WithCancel(boundCtx)), s.Close(),
// and real workspace ownership checks.
func (s *AppStore) sameOwnerCacheContext(ctx context.Context, session OutboxSession, cs *cache.Store) (context.Context, context.CancelFunc, error) {
	var rootParent context.Context
	if ctx != nil {
		if rawRoot, ok := ctx.Value(workspaceParentCtxKey{}).(context.Context); ok {
			rootParent = rawRoot
		}
	}
	if ctx != nil && ctx.Err() != nil {
		if !errors.Is(context.Cause(ctx), errWorkspaceSessionBoundCanceled) {
			return nil, nil, ctx.Err()
		}
		if rootParent != nil && rootParent.Err() != nil {
			return nil, nil, rootParent.Err()
		}
	} else if rootParent != nil && rootParent.Err() != nil {
		return nil, nil, rootParent.Err()
	}

	s.mu.Lock()
	// Re-check ctx and rootParent cancellation AFTER acquiring s.mu.Lock() so a
	// post-Bind caller cancel (WithCancel(boundCtx)) firing while parked on
	// s.mu.Lock() can never slip into an uncanceled dbCtx.
	if ctx != nil && ctx.Err() != nil {
		if !errors.Is(context.Cause(ctx), errWorkspaceSessionBoundCanceled) {
			s.mu.Unlock()
			return nil, nil, ctx.Err()
		}
		if rootParent != nil && rootParent.Err() != nil {
			s.mu.Unlock()
			return nil, nil, rootParent.Err()
		}
	} else if rootParent != nil && rootParent.Err() != nil {
		s.mu.Unlock()
		return nil, nil, rootParent.Err()
	}
	if !s.sameWorkspaceCacheLocked(session.Scope, session.TenantID, cs, session.Generation) {
		s.mu.Unlock()
		return nil, nil, context.Canceled
	}
	closeCtx := s.closeContextLocked()
	s.mu.Unlock()
	if closeCtx.Err() != nil {
		return nil, nil, closeCtx.Err()
	}

	dbCtx, cancel := context.WithCancelCause(closeCtx)
	var stopRoot, stopCtx func() bool
	if rootParent != nil {
		stopRoot = context.AfterFunc(rootParent, func() {
			cancel(context.Cause(rootParent))
		})
	}
	if ctx != nil && ctx != rootParent {
		stopCtx = context.AfterFunc(ctx, func() {
			cause := context.Cause(ctx)
			if errors.Is(cause, errWorkspaceSessionBoundCanceled) &&
				s.sameWorkspaceCache(session.Scope, session.TenantID, cs, session.Generation) {
				return
			}
			cancel(cause)
		})
	}
	cleanup := func() {
		if stopCtx != nil {
			stopCtx()
		}
		if stopRoot != nil {
			stopRoot()
		}
		cancel(nil)
	}
	// Final synchronous check closes the narrow window between s.mu.Unlock() and
	// context.AfterFunc (which runs asynchronously if ctx is already Done).
	if ctx != nil && ctx.Err() != nil && !errors.Is(context.Cause(ctx), errWorkspaceSessionBoundCanceled) {
		cleanup()
		return nil, nil, ctx.Err()
	}
	if rootParent != nil && rootParent.Err() != nil {
		cleanup()
		return nil, nil, rootParent.Err()
	}
	return dbCtx, cleanup, nil
}

// sameOfflineWorkspaceLocked reports whether session and cs still belong to
// the active unlocked, non-expired workspace owner. Same-owner reconnects
// (e.g. SetOnline(true) advancing workspaceGen without switching account,
// tenant, host, or cache handle) remain authorized while account/host/tenant
// switches, disconnects, biometric locks, and expirations fail closed.
// Caller must hold s.mu (read or write).
func (s *AppStore) sameOfflineWorkspaceLocked(session OutboxSession, cs *cache.Store) (OutboxSession, bool) {
	cur := s.outboxSessionLocked()
	if s.biometricLocked || s.phase == PhaseExpired || cs == nil || s.cacheStore != cs || cur.Cache != cs {
		return OutboxSession{}, false
	}
	if s.closeCtx != nil && s.closeCtx.Err() != nil {
		return OutboxSession{}, false
	}
	if session.Scope != "" {
		if cur.Scope != session.Scope || cur.TenantID != session.TenantID ||
			cur.hostID != session.hostID || cur.connGen != session.connGen {
			return OutboxSession{}, false
		}
		return cur, true
	}
	if s.workspaceGen != session.Generation || cur.connGen != session.connGen {
		return OutboxSession{}, false
	}
	return cur, true
}

// scheduleLateOutboxDrainIfRecovered starts a tracked background outbox drain
// if the same workspace is already online, connected, and verified when an
// offline enqueue commits (preventing stranded rows after a pre-first-SSE
// recovery drain finished on an empty queue).
func (s *AppStore) scheduleLateOutboxDrainIfRecovered(cs *cache.Store, scope, tenantID string) {
	if cs == nil || scope == "" {
		return
	}
	var recoverSession OutboxSession
	var recoverCtx context.Context
	s.mu.Lock()
	cur := s.outboxSessionLocked()
	if cur.Verified && cur.Online && cur.Client != nil &&
		cur.Scope != "" && cur.Scope == scope &&
		cur.TenantID == tenantID && cur.Cache == cs &&
		(s.phase == PhaseConnected || s.phase == PhaseReconnecting) {
		recoverSession = cur
		recoverCtx = s.connSessionCtx
		if recoverCtx == nil {
			recoverCtx = s.closeContextLocked()
		}
		s.beginBackgroundDrainLocked()
	}
	s.mu.Unlock()
	if recoverSession.Verified {
		s.bgWG.Go(func() {
			defer s.endBackgroundDrain()
			s.drainOutboxesForSession(recoverCtx, recoverSession)
		})
	}
}

// enqueueMessageOutbox commits an offline message.create row while serializing
// against retraction scrubs and target-computer pause restoration under
// s.outboxMu -> s.mu. If the same workspace recovered online and verified while
// the SQLite INSERT was in flight (even if SetOnline(true) advanced
// workspaceGen), it clears the pre-enqueue draft in RAM and SQLite first and
// then schedules a tracked background drain immediately so the committed row is
// never stranded and a delayed draft delete can never wipe a restored draft.
func (s *AppStore) enqueueMessageOutbox(
	ctx context.Context,
	session OutboxSession,
	cs *cache.Store,
	ikey, roomID string,
	pl messageOutboxPayload,
	expectedDraftSeq uint64,
	preserveDraft bool,
) (api.Message, error) {
	dbCtx, cancelDB, ctxErr := s.sameOwnerCacheContext(ctx, session, cs)
	if ctxErr != nil {
		return api.Message{}, ctxErr
	}
	defer cancelDB()

	var (
		dropped    bool
		cleared    bool
		staleOwner bool
		curSession OutboxSession
	)
	enqueueErr := func() error {
		s.outboxMu.RLock()
		defer s.outboxMu.RUnlock()
		s.mu.RLock()
		if _, ok := s.sameOfflineWorkspaceLocked(session, cs); !ok {
			s.mu.RUnlock()
			return context.Canceled
		}
		latestWithdrawn := s.retractedSetForRoomLocked(roomID)
		s.mu.RUnlock()
		if len(latestWithdrawn) > 0 {
			cleaned, changed, shouldDrop := CleanOutboxPayloadForRetracted(pl, latestWithdrawn)
			if changed {
				if shouldDrop {
					dropped = true
					return nil
				}
				pl = cleaned
			}
		}
		if err := cs.EnqueueOutbox(dbCtx, ikey, "message.create", roomID, pl); err != nil {
			return err
		}
		// Clear the pre-enqueue RAM draft before releasing outboxMu so no
		// concurrent pauseTargetComputerOutboxItem (which acquires outboxMu.Lock)
		// can restore a paused draft before this clear completes.
		s.mu.Lock()
		cur, ok := s.sameOfflineWorkspaceLocked(session, cs)
		if !ok {
			staleOwner = true
		} else {
			curSession = cur
			if !preserveDraft && s.roomDraftSeq[roomID] == expectedDraftSeq {
				delete(s.roomDrafts, roomID)
				delete(s.roomDraftMeta, roomID)
				s.roomDraftSeq[roomID]++
				cleared = true
			}
		}
		s.mu.Unlock()
		return nil
	}()
	if enqueueErr != nil {
		return api.Message{}, enqueueErr
	}
	if dropped {
		if !preserveDraft {
			s.ClearDraftIfSeq(roomID, expectedDraftSeq)
		}
		s.setStatusMessageForSession(session, i18n.T("state.toast.retracted_quote_cleared"))
		return api.Message{}, ErrQuotedMessageWithdrawn
	}
	if staleOwner {
		return api.Message{}, context.Canceled
	}
	// Finish syncing the cleared composer draft to SQLite strictly BEFORE
	// launching a late recovery drain using store-scoped closeContext so
	// post-commit caller cancellation never abandons a stale disk-only draft.
	if cleared {
		s.writeRoomDraftToCache(s.closeContext(), curSession, cs, roomID, "", RoomDraftMeta{})
	}
	s.RefreshCacheStats(dbCtx, curSession)
	s.setStatusMessageForSession(curSession, i18n.T("state.toast.offline_queued_outbox"))
	s.scheduleLateOutboxDrainIfRecovered(cs, curSession.Scope, curSession.TenantID)
	return api.Message{}, nil
}

// drainMessageOutboxItems replays message.create outbox rows while serializing
// SQLite list/ack/attempt mutations and paused-marker cleanup against exclusive
// retraction scrubs under s.outboxMu (never holding outboxMu across sendFn I/O
// and never touching cacheWriteMu).
func (s *AppStore) drainMessageOutboxItems(
	ctx context.Context,
	cs *cache.Store,
	matchFn func(cache.OutboxItem) bool,
	sendFn func(context.Context, cache.OutboxItem) error,
	onAck func(cache.OutboxItem),
) (sent int, err error) {
	s.mu.RLock()
	beforeListHook := s.testBeforeDrainOutboxMuLock
	s.mu.RUnlock()
	if beforeListHook != nil {
		beforeListHook()
	}

	s.outboxMu.RLock()
	items, err := cs.ListOutboxByKind(ctx, "message.create")
	s.outboxMu.RUnlock()
	if err != nil {
		return 0, err
	}
	if matchFn != nil {
		items = slices.DeleteFunc(items, func(item cache.OutboxItem) bool { return !matchFn(item) })
	}
	var lastErr error
	for _, item := range items {
		if ctx.Err() != nil {
			return sent, ctx.Err()
		}
		if sendErr := sendFn(ctx, item); sendErr != nil {
			if errors.Is(sendErr, cache.ErrSkipOutboxItem) {
				continue
			}
			if errors.Is(sendErr, cache.ErrStopOutboxDrain) {
				return sent, lastErr
			}
			var preflightErr outboxPreflightReadError
			if errors.As(sendErr, &preflightErr) {
				return sent, preflightErr.err
			}
			var accountedErr outboxAttemptAccountedError
			if errors.As(sendErr, &accountedErr) {
				if accountedErr.exhausted {
					lastErr = accountedErr.err
					continue
				}
				return sent, accountedErr.err
			}
			if errors.Is(sendErr, cache.ErrPermanentOutboxFailure) {
				if ackErr := s.ackOutboxItem(ctx, cs, item, onAck); ackErr != nil {
					return sent, ackErr
				}
				lastErr = sendErr
				continue
			}
			exhausted, _, dbErr := s.recordOutboxTransientFailure(ctx, cs, item, sendErr, onAck)
			if dbErr != nil {
				return sent, dbErr
			}
			if exhausted {
				lastErr = sendErr
				continue
			}
			return sent, sendErr
		}
		if ackErr := s.ackOutboxItem(ctx, cs, item, onAck); ackErr != nil {
			return sent, ackErr
		}
		sent++
	}
	return sent, lastErr
}

// reconcileOutboxItemBeforePost re-reads the live outbox row and current
// tombstones after target-computer preflight I/O (ListLocalComputers) or a
// quote-retraction cancel during CreateMessage. If a mixed quote+text row was
// sanitized while I/O was in flight, it preserves the surviving user text and
// re-binds a fresh cancelable in-flight send strictly to the surviving quote
// references.
func (s *AppStore) reconcileOutboxItemBeforePost(
	dCtx context.Context,
	session OutboxSession,
	item cache.OutboxItem,
	roomID string,
	pl *messageOutboxPayload,
	sendID *uint64,
	sendCtx *context.Context,
	sendEntry **inFlightSend,
	cleanupSend func(),
) error {
	maxAttempts := max(4, len(pl.InlineQuotes)+len(pl.ContextMessageIDs)+2)
	for attempts := 0; attempts < maxAttempts; attempts++ {
		s.outboxMu.Lock()
		liveItem, exists, getErr := session.Cache.GetOutboxItem(dCtx, item.ID)
		if getErr != nil {
			s.outboxMu.Unlock()
			return wrapOutboxPreflightReadError(getErr)
		}
		if !exists {
			s.clearPausedTargetOutboxItem(item.ID)
			s.clearCommittedOutboxItem(item.ID)
			s.outboxMu.Unlock()
			return cache.ErrSkipOutboxItem
		}
		livePl := *pl
		payloadChanged := false
		if liveItem.PayloadJSON != "" {
			var reloaded messageOutboxPayload
			if uErr := json.Unmarshal([]byte(liveItem.PayloadJSON), &reloaded); uErr != nil {
				s.outboxMu.Unlock()
				return cache.PermanentOutboxError(uErr)
			}
			prevRaw, _ := json.Marshal(*pl)
			if liveItem.PayloadJSON != string(prevRaw) {
				payloadChanged = true
			}
			livePl = reloaded
		}
		clearedQuote := false
		if latestWithdrawn := s.retractedSetForRoom(roomID); len(latestWithdrawn) > 0 {
			if cleaned, changed, shouldDrop := CleanOutboxPayloadForRetracted(livePl, latestWithdrawn); changed {
				if shouldDrop {
					// Row is still live in SQLite: leave pausedTargetOutbox intact
					// until AckOutbox succeeds in drainMessageOutboxItems.
					s.outboxMu.Unlock()
					s.setStatusMessageNoNotifyForSession(session, i18n.T("state.toast.retracted_outbox_dropped"))
					return cache.PermanentOutboxError(ErrQuotedMessageWithdrawn)
				}
				livePl = cleaned
				payloadChanged = true
				if updErr := session.Cache.UpdateOutboxPayload(dCtx, item.ID, livePl); updErr != nil {
					s.outboxMu.Unlock()
					return wrapOutboxPreflightReadError(updErr)
				}
				clearedQuote = true
			}
		}
		s.outboxMu.Unlock()
		if clearedQuote {
			s.setStatusMessageNoNotifyForSession(session, i18n.T("state.toast.retracted_outbox_cleared"))
		}

		if strings.TrimSpace(livePl.RawMessage) == "" && len(livePl.AttachmentUploadIDs) == 0 && len(livePl.Segments) == 0 {
			s.setStatusMessageNoNotifyForSession(session, i18n.T("state.toast.retracted_outbox_dropped"))
			return cache.PermanentOutboxError(ErrQuotedMessageWithdrawn)
		}
		*pl = livePl

		retracted := *sendEntry != nil && (*sendEntry).retracted.Load()
		if !retracted && !payloadChanged {
			return nil
		}

		cleanupSend()
		survivingRefs := collectAllPayloadRefIDs(pl.ContextMessageIDs, pl.InlineQuotes)
		id, nextCtx, entry, alreadyRetracted := s.registerInFlightSend(dCtx, roomID, survivingRefs)
		if !alreadyRetracted {
			*sendID = id
			*sendCtx = nextCtx
			*sendEntry = entry
			return nil
		}
	}
	if strings.TrimSpace(pl.RawMessage) != "" || len(pl.AttachmentUploadIDs) > 0 || len(pl.Segments) > 0 {
		// Never ACK-delete surviving user content if stacked retractions hit
		// the in-place rebind cap; leave the row intact without incrementing attempts.
		return cache.ErrSkipOutboxItem
	}
	s.setStatusMessageNoNotifyForSession(session, i18n.T("state.toast.retracted_outbox_dropped"))
	return cache.PermanentOutboxError(ErrQuotedMessageWithdrawn)
}

func mergeRetractedSets(a, b map[string]bool) map[string]bool {
	if len(a) == 0 && len(b) == 0 {
		return nil
	}
	out := make(map[string]bool, len(a)+len(b))
	for id, v := range a {
		if v {
			out[id] = true
		}
	}
	for id, v := range b {
		if v {
			out[id] = true
		}
	}
	return out
}

func sortedIDsFromSet(set map[string]bool) []string {
	if len(set) == 0 {
		return nil
	}
	out := make([]string, 0, len(set))
	for id, v := range set {
		if v {
			out = append(out, id)
		}
	}
	slices.Sort(out)
	return out
}

func (s *AppStore) hasPendingCacheScrubForRoom(roomID string) bool {
	if strings.TrimSpace(roomID) == "" {
		return false
	}
	s.mu.RLock()
	defer s.mu.RUnlock()
	return len(s.pendingCacheScrubs[roomID]) > 0
}

// syncRoomDraftToCacheUnderCacheMu reconciles SQLite room_draft_meta strictly
// from the current live RAM draft/meta and live tombstone set while the caller
// holds s.cacheWriteMu.Lock() (obeying cacheWriteMu -> s.mu). Never writes a
// stale pre-lock draft snapshot over newer edits, restores, or retractions.
func (s *AppStore) syncRoomDraftToCacheUnderCacheMu(
	ctx context.Context,
	cs *cache.Store,
	scope string,
	tenantID string,
	gen uint64,
	roomID string,
	extraWithdrawn map[string]bool,
) (bodyCleared, replyCleared bool, text string, meta RoomDraftMeta, err error) {
	if cs == nil || strings.TrimSpace(roomID) == "" {
		return false, false, "", RoomDraftMeta{}, nil
	}
	s.mu.RLock()
	if !s.sameWorkspaceCacheLocked(scope, tenantID, cs, gen) {
		s.mu.RUnlock()
		return false, false, "", RoomDraftMeta{}, nil
	}
	text = s.roomDrafts[roomID]
	rawMeta := s.roomDraftMeta[roomID]
	meta = RoomDraftMeta{
		ReplyToID:        rawMeta.ReplyToID,
		InlineQuotes:     append([]InlineQuote(nil), rawMeta.InlineQuotes...),
		TargetComputerID: rawMeta.TargetComputerID,
	}
	draftSeq := s.roomDraftSeq[roomID]
	liveWithdrawn := s.retractedSetForRoomLocked(roomID)
	s.mu.RUnlock()

	withdrawn := mergeRetractedSets(liveWithdrawn, extraWithdrawn)
	if len(withdrawn) > 0 && (text != "" || meta.ReplyToID != "" || len(meta.InlineQuotes) > 0 || meta.TargetComputerID != "") {
		text, meta, bodyCleared, replyCleared = CleanDraftForRetracted(text, meta, withdrawn)
	}
	if text != "" || meta.ReplyToID != "" || len(meta.InlineQuotes) > 0 || meta.TargetComputerID != "" {
		err = cs.SaveRoomDraftMeta(ctx, roomID, persistedRoomDraftRecord{
			Text:             text,
			ReplyToID:        meta.ReplyToID,
			InlineQuotes:     meta.InlineQuotes,
			TargetComputerID: meta.TargetComputerID,
		})
		return bodyCleared, replyCleared, text, meta, err
	}
	if draftSeq > 0 {
		err = cs.DeleteRoomDraftMeta(ctx, roomID)
		return bodyCleared, replyCleared, "", RoomDraftMeta{}, err
	}
	if len(withdrawn) == 0 {
		return false, false, "", RoomDraftMeta{}, nil
	}
	rawDrafts, lErr := cs.ListRoomDraftMeta(ctx)
	if lErr != nil {
		return false, false, "", RoomDraftMeta{}, lErr
	}
	raw, ok := rawDrafts[roomID]
	if !ok {
		return false, false, "", RoomDraftMeta{}, nil
	}
	var rec persistedRoomDraftRecord
	if json.Unmarshal([]byte(raw), &rec) != nil {
		return false, false, "", RoomDraftMeta{}, nil
	}
	cleanedText, cleanedMeta, bodyCh, replyCh := CleanDraftForRetracted(
		rec.Text,
		RoomDraftMeta{ReplyToID: rec.ReplyToID, InlineQuotes: rec.InlineQuotes, TargetComputerID: rec.TargetComputerID},
		withdrawn,
	)
	if !bodyCh && !replyCh {
		return false, false, "", RoomDraftMeta{}, nil
	}
	if cleanedText == "" && cleanedMeta.ReplyToID == "" && len(cleanedMeta.InlineQuotes) == 0 && cleanedMeta.TargetComputerID == "" {
		err = cs.DeleteRoomDraftMeta(ctx, roomID)
	} else {
		err = cs.SaveRoomDraftMeta(ctx, roomID, persistedRoomDraftRecord{
			Text:             cleanedText,
			ReplyToID:        cleanedMeta.ReplyToID,
			InlineQuotes:     cleanedMeta.InlineQuotes,
			TargetComputerID: cleanedMeta.TargetComputerID,
		})
	}
	return bodyCh, replyCh, cleanedText, cleanedMeta, err
}

func (s *AppStore) writeRoomDraftToCache(ctx context.Context, session OutboxSession, cs *cache.Store, roomID, _ string, _ RoomDraftMeta) {
	if cs == nil || strings.TrimSpace(roomID) == "" {
		return
	}
	s.cacheWriteMu.Lock()
	defer s.cacheWriteMu.Unlock()
	dbCtx, cancelDB, ctxErr := s.sameOwnerCacheContext(ctx, session, cs)
	if ctxErr != nil {
		return
	}
	defer cancelDB()
	_, _, _, _, err := s.syncRoomDraftToCacheUnderCacheMu(dbCtx, cs, session.Scope, session.TenantID, session.Generation, roomID, nil)
	if err != nil {
		s.mu.Lock()
		if s.sameWorkspaceCacheLocked(session.Scope, session.TenantID, cs, session.Generation) {
			if tombstones := s.retractedSetForRoomLocked(roomID); len(tombstones) > 0 {
				s.recordPendingCacheScrubLocked(roomID, sortedIDsFromSet(tombstones))
			}
		}
		s.mu.Unlock()
	}
}

func (s *AppStore) rejectWithdrawnDraftSend(
	ctx context.Context,
	session OutboxSession,
	cs *cache.Store,
	roomID string,
	expectedDraftSeq uint64,
	preserveDraft bool,
) (api.Message, error) {
	cleared := false
	s.mu.Lock()
	if !preserveDraft && s.roomDraftSeq[roomID] == expectedDraftSeq {
		_, hadDraft := s.roomDrafts[roomID]
		_, hadMeta := s.roomDraftMeta[roomID]
		delete(s.roomDrafts, roomID)
		delete(s.roomDraftMeta, roomID)
		s.roomDraftSeq[roomID]++
		cleared = hadDraft || hadMeta
	}
	s.mu.Unlock()
	if cleared {
		s.writeRoomDraftToCache(ctx, session, cs, roomID, "", RoomDraftMeta{})
	} else if !preserveDraft && cs != nil && s.hasPendingCacheScrubForRoom(roomID) {
		s.maybeFlushPendingCacheScrubs(ctx, session, cs)
	}
	s.setStatusMessageForSession(session, i18n.T("state.toast.retracted_quote_cleared"))
	return api.Message{}, ErrQuotedMessageWithdrawn
}

// writeRoomMessagesToCache implements a 3-step inversion so slow loopback HTTP
// embedding NEVER blocks retractions, NEVER delays SQLite row writes, and NEVER
// resurrects a deleted message or overwrites a newer scrubbed/edited body:
//  1. Pure-SQLite UpsertMessagesWithoutEmbedding immediately under cacheWriteMu.RLock.
//  2. ComputeMessageEmbeddings outside ALL locks (cacheWriteMu & outboxMu FREE).
//  3. Guarded vector-only UpsertMessageEmbeddingsIfPresent under cacheWriteMu.RLock.
func (s *AppStore) writeRoomMessagesStep1PureSQLite(
	ctx context.Context,
	session OutboxSession,
	cs *cache.Store,
	roomID string,
	msgs []api.Message,
) (filtered []api.Message, scrubbedSurviving []api.Message, scrubCtx context.Context, reconciled bool, err error) {
	if cs == nil || len(msgs) == 0 {
		return nil, nil, nil, false, nil
	}
	s.mu.RLock()
	hook := s.testBeforeCacheUpsert
	s.mu.RUnlock()
	if hook != nil {
		hook(roomID)
	}

	if s.PendingCacheScrubCount() > 0 {
		s.cacheWriteMu.Lock()
		scrubbedSurviving, scrubCtx, reconciled, _ = s.flushPendingCacheScrubsUnderCacheMu(ctx, session, cs)
		s.cacheWriteMu.Unlock()
	}

	// Step 1: Immediate pure-SQLite upsert under cacheWriteMu.RLock (zero HTTP).
	s.cacheWriteMu.RLock()
	s.mu.RLock()
	if s.biometricLocked || s.cacheStore != cs ||
		(s.workspaceGen != 0 && (s.workspaceGen != session.Generation || s.workspaceScope != session.Scope)) {
		s.mu.RUnlock()
		s.cacheWriteMu.RUnlock()
		return nil, scrubbedSurviving, scrubCtx, reconciled, context.Canceled
	}
	filtered = s.filterMessagesReadOnlyLocked(roomID, msgs)
	s.mu.RUnlock()
	if len(filtered) == 0 {
		s.cacheWriteMu.RUnlock()
		return nil, scrubbedSurviving, scrubCtx, reconciled, nil
	}
	upsertErr := cs.UpsertMessagesWithoutEmbedding(ctx, filtered)
	s.cacheWriteMu.RUnlock()
	return filtered, scrubbedSurviving, scrubCtx, reconciled, upsertErr
}

func (s *AppStore) embedRoomMessagesStep2And3(
	ctx context.Context,
	session OutboxSession,
	cs *cache.Store,
	roomID string,
	filtered []api.Message,
) error {
	if cs == nil || len(filtered) == 0 {
		return nil
	}
	// Step 2: Compute embeddings strictly outside ALL locks.
	recs := cs.ComputeMessageEmbeddings(filtered)
	if len(recs) == 0 {
		return nil
	}
	if err := ctx.Err(); err != nil {
		return err
	}

	// Step 3: Guarded vector-ONLY write under cacheWriteMu.RLock (never writes
	// messages or search_fts; skips rows deleted or changed during Step 2).
	s.cacheWriteMu.RLock()
	defer s.cacheWriteMu.RUnlock()
	s.mu.RLock()
	if s.biometricLocked || s.cacheStore != cs ||
		(s.workspaceGen != 0 && (s.workspaceGen != session.Generation || s.workspaceScope != session.Scope)) {
		s.mu.RUnlock()
		return context.Canceled
	}
	tombstones := s.retractedSetForRoomLocked(roomID)
	liveRecs := make([]cache.EmbeddingRecord, 0, len(recs))
	for _, rec := range recs {
		if tombstones[rec.EntityID] {
			continue
		}
		liveRecs = append(liveRecs, rec)
	}
	s.mu.RUnlock()
	if len(liveRecs) == 0 {
		return nil
	}
	return cs.UpsertMessageEmbeddingsIfPresent(ctx, roomID, liveRecs)
}

func (s *AppStore) writeRoomMessagesToCache(ctx context.Context, session OutboxSession, cs *cache.Store, roomID string, msgs []api.Message) error {
	filtered, scrubbedSurviving, scrubCtx, reconciled, err := s.writeRoomMessagesStep1PureSQLite(ctx, session, cs, roomID, msgs)
	if reconciled {
		s.notify()
	}
	if len(scrubbedSurviving) > 0 {
		s.refreshScrubbedMessageEmbeddings(scrubCtx, session.Scope, session.TenantID, cs, session.Generation, scrubbedSurviving)
	}
	if err != nil || len(filtered) == 0 {
		return err
	}
	return s.embedRoomMessagesStep2And3(ctx, session, cs, roomID, filtered)
}

// writeRoomsToCache implements the same 3-step inversion as
// writeRoomMessagesToCache: pure-SQLite UpsertRoomsWithoutEmbedding first under
// cacheWriteMu.RLock, ComputeRoomEmbeddings outside ALL locks, then guarded
// vector-ONLY UpsertRoomEmbeddingsIfPresent under cacheWriteMu.RLock.
func (s *AppStore) writeRoomsToCache(ctx context.Context, session OutboxSession, cs *cache.Store, rooms []api.RoomListItem) error {
	if cs == nil || len(rooms) == 0 {
		return nil
	}
	s.maybeFlushPendingCacheScrubs(ctx, session, cs)

	// Step 1: Immediate pure-SQLite upsert under cacheWriteMu.Lock() (zero HTTP),
	// reconciling strictly from live RAM s.rooms under cacheWriteMu -> s.mu.RLock()
	// so a stale pre-callback refresh slice can never resurrect a retracted preview
	// even after its ID aged out of the 512-entry tombstone FIFO.
	s.cacheWriteMu.Lock()
	s.mu.RLock()
	if !s.sameWorkspaceCacheLocked(session.Scope, session.TenantID, cs, session.Generation) ||
		(s.workspaceGen != 0 && s.workspaceGen != session.Generation) {
		s.mu.RUnlock()
		s.cacheWriteMu.Unlock()
		return context.Canceled
	}
	scrubbed := s.reconcileRoomsForCacheLocked(rooms)
	s.mu.RUnlock()
	if len(scrubbed) == 0 {
		s.cacheWriteMu.Unlock()
		return nil
	}
	upsertErr := cs.UpsertRoomsWithoutEmbedding(ctx, scrubbed)
	s.cacheWriteMu.Unlock()
	if upsertErr != nil {
		return upsertErr
	}

	// Step 2: Compute room embeddings strictly outside ALL locks.
	recs := cs.ComputeRoomEmbeddings(scrubbed)
	if len(recs) == 0 {
		return nil
	}
	if err := ctx.Err(); err != nil {
		return err
	}

	// Step 3: Guarded vector-ONLY write under cacheWriteMu.RLock (never writes
	// rooms or search_fts; skips rows deleted or renamed during Step 2).
	s.cacheWriteMu.RLock()
	defer s.cacheWriteMu.RUnlock()
	s.mu.RLock()
	if s.biometricLocked || s.cacheStore != cs ||
		(s.workspaceGen != 0 && (s.workspaceGen != session.Generation || s.workspaceScope != session.Scope)) {
		s.mu.RUnlock()
		return context.Canceled
	}
	s.mu.RUnlock()
	return cs.UpsertRoomEmbeddingsIfPresent(ctx, recs)
}

func (s *AppStore) refreshScrubbedMessageEmbeddings(
	scrubCtx context.Context,
	scope string,
	tenantID string,
	cs *cache.Store,
	gen uint64,
	surviving []api.Message,
) {
	if cs == nil || len(surviving) == 0 || (scrubCtx != nil && scrubCtx.Err() != nil) {
		return
	}
	recs := cs.ComputeMessageEmbeddings(surviving)
	if len(recs) == 0 {
		return
	}
	s.cacheWriteMu.RLock()
	defer s.cacheWriteMu.RUnlock()
	s.mu.RLock()
	if !s.sameWorkspaceCacheLocked(scope, tenantID, cs, gen) {
		s.mu.RUnlock()
		return
	}
	byRoom := make(map[string][]cache.EmbeddingRecord)
	for _, rec := range recs {
		if withdrawn := s.retractedSetForRoomLocked(rec.RoomID); withdrawn[rec.EntityID] {
			continue
		}
		byRoom[rec.RoomID] = append(byRoom[rec.RoomID], rec)
	}
	s.mu.RUnlock()
	for rid, roomRecs := range byRoom {
		_ = cs.UpsertMessageEmbeddingsIfPresent(scrubCtx, rid, roomRecs)
	}
}
