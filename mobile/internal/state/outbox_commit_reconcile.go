package state

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"strings"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/cache"
	"github.com/oldwinter/linger/mobile/internal/i18n"
	"github.com/oldwinter/linger/mobile/internal/relaytransport"
)

const maxCommittedOutboxItems = 512

func (s *AppStore) registerInFlightSend(ctx context.Context, roomID string, refIDs []string) (uint64, context.Context, *inFlightSend, bool) {
	refSet := make(map[string]bool, len(refIDs))
	for _, raw := range refIDs {
		if id := strings.TrimSpace(raw); id != "" {
			refSet[id] = true
		}
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if len(refSet) > 0 {
		tombstones := s.retractedSetForRoomLocked(roomID)
		for id := range refSet {
			if tombstones[id] {
				return 0, ctx, nil, true
			}
		}
	}
	sendCtx, cancel := context.WithCancel(ctx)
	s.nextInFlightSendID++
	id := s.nextInFlightSendID
	entry := &inFlightSend{
		roomID:    roomID,
		refMsgIDs: refSet,
		cancel:    cancel,
	}
	if s.inFlightSends == nil {
		s.inFlightSends = map[uint64]*inFlightSend{}
	}
	s.inFlightSends[id] = entry
	return id, sendCtx, entry, false
}

func (s *AppStore) unregisterInFlightSend(id uint64, entry *inFlightSend) {
	if id == 0 && entry == nil {
		return
	}
	s.mu.Lock()
	delete(s.inFlightSends, id)
	s.mu.Unlock()
	if entry != nil && entry.cancel != nil {
		entry.cancel()
	}
}

func (s *AppStore) cancelInFlightSendsLocked(roomID string, withdrawn map[string]bool) {
	if len(s.inFlightSends) == 0 || len(withdrawn) == 0 {
		return
	}
	for _, entry := range s.inFlightSends {
		if entry == nil || entry.roomID != roomID || len(entry.refMsgIDs) == 0 {
			continue
		}
		for refID := range entry.refMsgIDs {
			if withdrawn[refID] {
				entry.retracted.Store(true)
				if entry.cancel != nil {
					entry.cancel()
				}
				break
			}
		}
	}
}

func (s *AppStore) cancelAllInFlightSendsLocked() {
	for id, entry := range s.inFlightSends {
		if entry != nil && entry.cancel != nil {
			entry.cancel()
		}
		delete(s.inFlightSends, id)
	}
}

func (s *AppStore) hasAnyRetractedRef(roomID string, refIDs []string) bool {
	if len(refIDs) == 0 {
		return false
	}
	s.mu.RLock()
	defer s.mu.RUnlock()
	tombstones := s.retractedSetForRoomLocked(roomID)
	for _, raw := range refIDs {
		if id := strings.TrimSpace(raw); id != "" && tombstones[id] {
			return true
		}
	}
	return false
}

// scrubOutboxRowsUnderOutboxMu scrubs withdrawn quote references from queued
// message.create rows while the caller holds s.outboxMu.Lock() (obeying lock
// order outboxMu -> s.mu). Every row verifies workspace ownership so a paused
// scrub resuming after Close or workspace switch never mutates a new workspace.
func (s *AppStore) scrubOutboxRowsUnderOutboxMu(
	ctx context.Context,
	scope string,
	tenantID string,
	cs *cache.Store,
	gen uint64,
	roomID string,
	withdrawn map[string]bool,
) (int, int, error) {
	items, err := cs.ListOutbox(ctx)
	if err != nil {
		return 0, 0, err
	}
	s.mu.RLock()
	betweenHook := s.testBetweenScrubOutboxRows
	s.mu.RUnlock()
	outboxUpdated := 0
	outboxDropped := 0
	var firstErr error
	for _, item := range items {
		if item.Kind != "message.create" || item.TargetID != roomID {
			continue
		}
		if betweenHook != nil {
			betweenHook(roomID, item.ID)
		}
		var pl messageOutboxPayload
		if json.Unmarshal([]byte(item.PayloadJSON), &pl) != nil {
			continue
		}
		if pl.TenantID != "" && tenantID != "" && pl.TenantID != tenantID {
			continue
		}
		s.mu.RLock()
		sameWS := s.sameWorkspaceCacheLocked(scope, tenantID, cs, gen)
		isCommitted := pl.CommittedOnServer
		if sameWS && !isCommitted {
			_, isCommitted = s.committedOutboxItems[item.ID]
		}
		s.mu.RUnlock()
		if !sameWS {
			return outboxUpdated, outboxDropped, firstErr
		}
		cleaned, changed, shouldDrop := CleanOutboxPayloadForRetracted(pl, withdrawn)
		if !changed {
			continue
		}
		if !s.sameWorkspaceCache(scope, tenantID, cs, gen) {
			return outboxUpdated, outboxDropped, firstErr
		}
		if isCommitted {
			cleaned.CommittedOnServer = true
			if updErr := cs.UpdateOutboxPayload(ctx, item.ID, cleaned); updErr != nil {
				if firstErr == nil {
					firstErr = updErr
				}
			} else {
				outboxUpdated++
			}
			continue
		}
		if shouldDrop {
			if ackErr := cs.AckOutbox(ctx, item.ID); ackErr != nil {
				if firstErr == nil {
					firstErr = ackErr
				}
			} else {
				s.mu.Lock()
				if s.sameWorkspaceCacheLocked(scope, tenantID, cs, gen) {
					delete(s.pausedTargetOutbox, item.ID)
					delete(s.committedOutboxItems, item.ID)
					if len(s.committedOutboxItems) == 0 {
						s.committedOutboxOrder = nil
					}
				}
				s.mu.Unlock()
				outboxDropped++
			}
			continue
		}
		if updErr := cs.UpdateOutboxPayload(ctx, item.ID, cleaned); updErr != nil {
			if firstErr == nil {
				firstErr = updErr
			}
		} else {
			outboxUpdated++
		}
	}
	return outboxUpdated, outboxDropped, firstErr
}

func (s *AppStore) scrubOutboxPayloadBeforeSend(
	dCtx context.Context,
	session OutboxSession,
	item *cache.OutboxItem,
	roomID string,
	pl *messageOutboxPayload,
	notifyCleared bool,
	statusChanged *bool,
) (alreadyCommitted bool, err error) {
	itemID := item.ID
	markStatus := func(msg string) {
		if s.setStatusMessageNoNotifyForSession(session, msg) && statusChanged != nil {
			*statusChanged = true
		}
	}
	s.outboxMu.Lock()
	liveItem, exists, getErr := session.Cache.GetOutboxItem(dCtx, itemID)
	if getErr != nil {
		s.outboxMu.Unlock()
		return false, wrapOutboxPreflightReadError(getErr)
	}
	s.mu.RLock()
	sameWS := s.sameWorkspaceCacheLocked(session.Scope, session.TenantID, session.Cache, session.Generation)
	inMemCommitted := false
	if sameWS {
		_, inMemCommitted = s.committedOutboxItems[itemID]
	}
	knownWithdrawn := s.retractedSetForRoomLocked(roomID)
	s.mu.RUnlock()
	if !exists {
		if sameWS {
			s.clearPausedTargetOutboxItem(itemID)
			s.clearCommittedOutboxItem(itemID)
		}
		s.outboxMu.Unlock()
		if len(knownWithdrawn) > 0 {
			if _, changed, shouldDrop := CleanOutboxPayloadForRetracted(*pl, knownWithdrawn); changed && shouldDrop {
				markStatus(i18n.T("state.toast.retracted_outbox_dropped"))
				return false, cache.PermanentOutboxError(ErrQuotedMessageWithdrawn)
			}
		}
		return false, cache.ErrSkipOutboxItem
	}
	if !sameWS {
		s.outboxMu.Unlock()
		return false, cache.ErrStopOutboxDrain
	}
	*item = liveItem
	livePl := *pl
	if liveItem.PayloadJSON != "" {
		var reloaded messageOutboxPayload
		if uErr := json.Unmarshal([]byte(liveItem.PayloadJSON), &reloaded); uErr != nil {
			s.outboxMu.Unlock()
			return false, cache.PermanentOutboxError(uErr)
		}
		livePl = reloaded
	}
	if livePl.CommittedOnServer || inMemCommitted {
		*pl = livePl
		s.outboxMu.Unlock()
		return true, nil
	}
	clearedQuote := false
	if len(knownWithdrawn) > 0 {
		if cleaned, changed, shouldDrop := CleanOutboxPayloadForRetracted(livePl, knownWithdrawn); changed {
			if shouldDrop {
				s.outboxMu.Unlock()
				markStatus(i18n.T("state.toast.retracted_outbox_dropped"))
				return false, cache.PermanentOutboxError(ErrQuotedMessageWithdrawn)
			}
			livePl = cleaned
			if updErr := session.Cache.UpdateOutboxPayload(dCtx, itemID, livePl); updErr != nil {
				s.outboxMu.Unlock()
				return false, wrapOutboxPreflightReadError(updErr)
			}
			clearedQuote = true
		}
	}
	*pl = livePl
	s.outboxMu.Unlock()
	if clearedQuote && notifyCleared {
		markStatus(i18n.T("state.toast.retracted_outbox_cleared"))
	}
	return false, nil
}

// preflightOutboxQuotes validates every surviving quoted message on the live
// outbox row before POST. When an in-flight GET is interrupted by a local or
// remote retraction, it reloads and scrubs the live row from SQLite, releases
// messageDrainMu around host callbacks and scrubbed-message embedding, and
// continues validating every remaining surviving quote target until all are
// verified or the bounded churn cap fails closed. Confirmed withdrawals are
// always applied before returning on any subsequent target error.
func (s *AppStore) preflightOutboxQuotes(
	dCtx context.Context,
	callerCtx context.Context,
	session OutboxSession,
	item *cache.OutboxItem,
	roomID string,
	pl *messageOutboxPayload,
	sendID *uint64,
	sendCtx *context.Context,
	sendEntry **inFlightSend,
	cleanupSend func(),
	unlockDrainNoFlush func(),
	relockDrain func(),
	onAck func(cache.OutboxItem),
	pendingNotify *bool,
	pendingTeardowns *[]workspaceTeardown,
) (alreadyCommitted bool, err error) {
	checkedOK := make(map[string]bool)
	maxRounds := max(8, len(pl.InlineQuotes)+len(pl.ContextMessageIDs)+4)
	for round := 0; ; round++ {
		if round >= maxRounds {
			return false, cache.ErrSkipOutboxItem
		}
		committed, scrubErr := s.scrubOutboxPayloadBeforeSend(dCtx, session, item, roomID, pl, true, pendingNotify)
		if scrubErr != nil {
			return false, scrubErr
		}
		if committed {
			s.scheduleRetractionCatchup(callerCtx, session, roomID)
			return true, nil
		}
		cleanupSend()
		refIDs := collectAllPayloadRefIDs(pl.ContextMessageIDs, pl.InlineQuotes)
		id, nextCtx, entry, alreadyRetracted := s.registerInFlightSend(dCtx, roomID, refIDs)
		if alreadyRetracted {
			continue
		}
		*sendID = id
		*sendCtx = nextCtx
		*sendEntry = entry

		quoteTargets := s.collectOutboxInlineQuoteTargetIDs(*pl)
		var pendingTargets []string
		for _, tid := range quoteTargets {
			if !checkedOK[tid] {
				pendingTargets = append(pendingTargets, tid)
			}
		}
		if len(pendingTargets) == 0 {
			return false, nil
		}

		var (
			pendingEffects    []retractionPostLockEffects
			firstCheckErr     error
			replayTeardownErr error
			stopDrain         bool
			interrupted       bool
		)
		for idx, targetID := range pendingTargets {
			if callerErr := callerCtx.Err(); callerErr != nil {
				firstCheckErr = callerErr
				break
			}
			if dCtx.Err() != nil {
				stopDrain = true
				break
			}
			checked, checkErr := session.Client.GetMessage(*sendCtx, roomID, targetID)
			if *sendEntry != nil && (*sendEntry).retracted.Load() {
				interrupted = true
				break
			}
			if errors.Is(checkErr, api.ErrUnauthorized) || relaytransport.IsPhoneRevokedError(checkErr) {
				replayTeardownErr = checkErr
				stopDrain = true
				break
			}
			if s.OutboxSession() != session {
				stopDrain = true
				break
			}
			withdrawn := false
			if checkErr != nil {
				if isMessageUnavailableError(checkErr) {
					withdrawn = true
				} else {
					firstCheckErr = classifyOutboxSendError(checkErr)
					break
				}
			} else if checked.IsRetracted() {
				withdrawn = true
			}
			if withdrawn {
				// Persist Phase 1 + Phase 2 immediately before issuing the next
				// target's GET so a concurrent SSE expiry during GET B never
				// drops A's RAM or SQLite cleanup.
				cleanupSend()
				eff := s.applyRetractionsPhase1And2Only(s.closeContext(), session, roomID, []string{targetID}, true, 0, false)
				pendingEffects = append(pendingEffects, eff)
				if s.OutboxSession() != session {
					stopDrain = true
					break
				}
				s.outboxMu.RLock()
				_, stillExists, _ := session.Cache.GetOutboxItem(s.closeContext(), item.ID)
				s.outboxMu.RUnlock()
				if !stillExists {
					break
				}
				if callerErr := callerCtx.Err(); callerErr != nil {
					firstCheckErr = callerErr
					break
				}
				if dCtx.Err() != nil {
					stopDrain = true
					break
				}
				if remaining := pendingTargets[idx+1:]; len(remaining) > 0 {
					id, nextCtx, entry, alreadyRetracted := s.registerInFlightSend(dCtx, roomID, remaining)
					if alreadyRetracted {
						interrupted = true
						break
					}
					*sendID = id
					*sendCtx = nextCtx
					*sendEntry = entry
				}
				continue
			}
			checkedOK[targetID] = true
		}
		isCallerCancel := firstCheckErr != nil && (callerCtx.Err() != nil || dCtx.Err() != nil)
		if len(pendingEffects) > 0 {
			cleanupSend()
			var (
				teardown   workspaceTeardown
				expiredGen uint64
			)
			if replayTeardownErr != nil {
				var needsNotify bool
				_, needsNotify, expiredGen, teardown = s.acceptReplayResultNoNotify(session, replayTeardownErr)
				if needsNotify && pendingNotify != nil {
					*pendingNotify = true
				}
			} else if stopDrain {
				s.mu.RLock()
				if s.phase == PhaseExpired && s.workspaceScope == "" && s.lastExpiredFromGen == session.Generation {
					expiredGen = s.workspaceGen
				}
				s.mu.RUnlock()
			}
			if stopDrain {
				for i := range pendingEffects {
					pendingEffects[i].scrubbedSurviving = nil
					if expiredGen != 0 && pendingEffects[i].hasEmit {
						pendingEffects[i].emitItem.allowExpired = true
						pendingEffects[i].emitItem.expiredWorkspaceGen = expiredGen
					}
				}
			}
			var accountedErr error
			if firstCheckErr != nil && !stopDrain && !isCallerCancel {
				accCtx := s.closeContext()
				if errors.Is(firstCheckErr, cache.ErrPermanentOutboxFailure) {
					if ackErr := s.ackOutboxItem(accCtx, session.Cache, *item, onAck); ackErr != nil {
						s.recordUnresolvedOutboxAccounting(session.Scope, item.ID, true, firstCheckErr)
						accountedErr = wrapOutboxPreflightReadError(ackErr)
					} else {
						accountedErr = outboxAttemptAccountedError{err: firstCheckErr, exhausted: true}
					}
				} else if exhausted, _, accErr := s.recordOutboxTransientFailure(accCtx, session.Cache, *item, firstCheckErr, onAck); accErr != nil {
					s.recordUnresolvedOutboxAccounting(session.Scope, item.ID, false, firstCheckErr)
					accountedErr = wrapOutboxPreflightReadError(accErr)
				} else {
					accountedErr = outboxAttemptAccountedError{err: firstCheckErr, exhausted: exhausted}
				}
			}
			// Release messageDrainMu and finish closing the expired workspace cache
			// (releasing closingWorkspaceScopes) strictly BEFORE flushing deferred
			// post-drain secret/prefs hooks so a secrets.Set hook waiting on Close()
			// can never deadlock on waitAllClosingWorkspaceScopes.
			unlockDrainNoFlush()
			if teardown.hasWork() {
				preCloseErr := s.finishWorkspaceTeardownSync(teardown)
				for i := range pendingEffects {
					if preCloseErr == nil {
						pendingEffects[i].ev.CacheScrubError = ""
						pendingEffects[i].emitItem.ev.CacheScrubError = ""
					} else if pendingEffects[i].ev.CacheScrubError == "" {
						pendingEffects[i].ev.CacheScrubError = preCloseErr.Error()
						pendingEffects[i].emitItem.ev.CacheScrubError = preCloseErr.Error()
					}
				}
			}
			s.flushPostDrainEffects()
			for _, eff := range pendingEffects {
				s.runRetractionPostLockEffects(eff)
			}
			relockDrain()
			if accountedErr != nil {
				return false, accountedErr
			}
			if isCallerCancel {
				return false, wrapOutboxPreflightReadError(firstCheckErr)
			}
			if stopDrain || dCtx.Err() != nil || s.OutboxSession() != session {
				return false, cache.ErrStopOutboxDrain
			}
			if firstCheckErr != nil {
				return false, firstCheckErr
			}
			continue
		}
		if replayTeardownErr != nil {
			_, needsNotify, _, teardown := s.acceptReplayResultNoNotify(session, replayTeardownErr)
			if needsNotify && pendingNotify != nil {
				*pendingNotify = true
			}
			if pendingTeardowns != nil && teardown.hasWork() {
				*pendingTeardowns = append(*pendingTeardowns, teardown)
			}
			return false, cache.ErrStopOutboxDrain
		}
		if stopDrain {
			return false, cache.ErrStopOutboxDrain
		}
		if firstCheckErr != nil {
			if isCallerCancel {
				return false, wrapOutboxPreflightReadError(firstCheckErr)
			}
			return false, firstCheckErr
		}
		if interrupted {
			continue
		}
		committed, scrubErr = s.scrubOutboxPayloadBeforeSend(dCtx, session, item, roomID, pl, true, pendingNotify)
		if scrubErr != nil {
			return false, scrubErr
		}
		if committed {
			s.scheduleRetractionCatchup(callerCtx, session, roomID)
			return true, nil
		}
		if *sendEntry != nil && (*sendEntry).retracted.Load() {
			continue
		}
		allVerified := true
		for _, tid := range s.collectOutboxInlineQuoteTargetIDs(*pl) {
			if !checkedOK[tid] {
				allVerified = false
				break
			}
		}
		if allVerified {
			return false, nil
		}
	}
}

func normalizeCreateMessageRequest(req api.CreateMessageRequest) api.CreateMessageRequest {
	if req.Segments == nil {
		if req.RawMessage != "" {
			req.Segments = []api.MessageSegment{{Type: "text", Content: req.RawMessage}}
		} else {
			req.Segments = []api.MessageSegment{}
		}
	}
	return req
}

func wireCreateMessagePayloadSHA256(req api.CreateMessageRequest) string {
	raw, err := json.Marshal(normalizeCreateMessageRequest(req))
	if err != nil {
		sum := sha256.Sum256([]byte(req.RawMessage))
		return hex.EncodeToString(sum[:])
	}
	sum := sha256.Sum256(raw)
	return hex.EncodeToString(sum[:])
}

func isIdempotencyKeyReusedError(err error) bool {
	var apiErr *api.APIError
	return errors.As(err, &apiErr) &&
		apiErr.StatusCode == http.StatusConflict &&
		strings.EqualFold(strings.TrimSpace(apiErr.Code), "IDEMPOTENCY_KEY_REUSED")
}

func createMessageWithStatus(
	ctx context.Context,
	client *api.Client,
	roomID string,
	req api.CreateMessageRequest,
	idempotencyKey string,
) (api.Message, int, error) {
	req = normalizeCreateMessageRequest(req)
	headers := map[string]string{}
	if idempotencyKey != "" {
		headers["Idempotency-Key"] = idempotencyKey
	}
	var out api.Message
	status, err := client.DoJSONWithStatus(ctx, http.MethodPost, fmt.Sprintf("/v0/rooms/%s/messages", url.PathEscape(roomID)), req, headers, &out)
	return out, status, err
}

func (s *AppStore) scheduleRetractionCatchup(callerCtx context.Context, session OutboxSession, roomID string) {
	if roomID == "" {
		return
	}
	s.mu.Lock()
	if s.sameWorkspaceCacheLocked(session.Scope, session.TenantID, session.Cache, session.Generation) {
		catchupCtx := s.connSessionCtx
		if catchupCtx == nil || catchupCtx.Err() != nil {
			catchupCtx = s.workspaceCtx
		}
		if catchupCtx == nil || catchupCtx.Err() != nil {
			catchupCtx = callerCtx
		}
		s.queueRoomBodyLocked(catchupCtx, s.connGen, roomID, 0)
	}
	s.mu.Unlock()
}

// mutateOutboxPayloadUnderOutboxMu reloads the live SQLite outbox row under
// outboxMu.Lock(), applies mutate, persists it, and updates *pl.
func (s *AppStore) mutateOutboxPayloadUnderOutboxMu(
	dCtx context.Context,
	cs *cache.Store,
	itemID int64,
	pl *messageOutboxPayload,
	mutate func(*messageOutboxPayload),
) error {
	s.outboxMu.Lock()
	liveItem, exists, getErr := cs.GetOutboxItem(dCtx, itemID)
	if getErr != nil {
		s.outboxMu.Unlock()
		return wrapOutboxPreflightReadError(getErr)
	}
	if !exists {
		s.mu.Lock()
		sameCache := cs != nil && s.cacheStore == cs
		if sameCache {
			delete(s.pausedTargetOutbox, itemID)
			delete(s.committedOutboxItems, itemID)
			if len(s.committedOutboxItems) == 0 {
				s.committedOutboxOrder = nil
			}
		}
		s.mu.Unlock()
		s.outboxMu.Unlock()
		return cache.ErrSkipOutboxItem
	}
	if liveItem.PayloadJSON != "" {
		var reloaded messageOutboxPayload
		if uErr := json.Unmarshal([]byte(liveItem.PayloadJSON), &reloaded); uErr == nil {
			*pl = reloaded
		}
	}
	mutate(pl)
	updErr := cs.UpdateOutboxPayload(dCtx, itemID, *pl)
	s.outboxMu.Unlock()
	if updErr != nil {
		return wrapOutboxPreflightReadError(updErr)
	}
	return nil
}

// prepareOutboxWALBeforePost atomically reloads the live SQLite outbox row,
// verifies workspace ownership and server-commit state, scrubs any newly
// retracted structured quotes, and persists the Pre-POST WAL
// (AttemptedIdempotencyKey + AttemptedPayloadSHA256) under a single
// outboxMu.Lock() before wire POST.
func (s *AppStore) prepareOutboxWALBeforePost(
	dCtx context.Context,
	session OutboxSession,
	item cache.OutboxItem,
	roomID string,
	effectiveKey string,
	pl *messageOutboxPayload,
	sendID *uint64,
	sendCtx *context.Context,
	sendEntry **inFlightSend,
	cleanupSend func(),
) (alreadyCommitted bool, err error) {
	rebindNeeded := false
	for attempts := 0; attempts < max(4, len(pl.InlineQuotes)+len(pl.ContextMessageIDs)+2); attempts++ {
		s.outboxMu.Lock()
		liveItem, exists, getErr := session.Cache.GetOutboxItem(dCtx, item.ID)
		if getErr != nil {
			s.outboxMu.Unlock()
			return false, wrapOutboxPreflightReadError(getErr)
		}
		if !exists {
			s.mu.Lock()
			if s.sameWorkspaceCacheLocked(session.Scope, session.TenantID, session.Cache, session.Generation) {
				delete(s.pausedTargetOutbox, item.ID)
				delete(s.committedOutboxItems, item.ID)
				if len(s.committedOutboxItems) == 0 {
					s.committedOutboxOrder = nil
				}
			}
			s.mu.Unlock()
			s.outboxMu.Unlock()
			return false, cache.ErrSkipOutboxItem
		}
		if liveItem.PayloadJSON != "" {
			var reloaded messageOutboxPayload
			if uErr := json.Unmarshal([]byte(liveItem.PayloadJSON), &reloaded); uErr != nil {
				s.outboxMu.Unlock()
				return false, cache.PermanentOutboxError(uErr)
			}
			prevRaw, _ := json.Marshal(*pl)
			if liveItem.PayloadJSON != string(prevRaw) {
				rebindNeeded = true
			}
			*pl = reloaded
		}
		s.mu.RLock()
		sameWS := s.sameWorkspaceCacheLocked(session.Scope, session.TenantID, session.Cache, session.Generation)
		inMemCommitted := false
		if sameWS {
			_, inMemCommitted = s.committedOutboxItems[item.ID]
		}
		latestWithdrawn := s.retractedSetForRoomLocked(roomID)
		s.mu.RUnlock()
		if !sameWS {
			s.outboxMu.Unlock()
			return false, cache.ErrStopOutboxDrain
		}
		if pl.CommittedOnServer || inMemCommitted {
			s.outboxMu.Unlock()
			return true, nil
		}

		payloadModified := false
		clearedQuote := false
		if roomID != "" && len(latestWithdrawn) > 0 {
			if cleaned, changed, shouldDrop := CleanOutboxPayloadForRetracted(*pl, latestWithdrawn); changed {
				if shouldDrop {
					s.outboxMu.Unlock()
					s.setStatusMessageNoNotifyForSession(session, i18n.T("state.toast.retracted_outbox_dropped"))
					return false, cache.PermanentOutboxError(ErrQuotedMessageWithdrawn)
				}
				*pl = cleaned
				payloadModified = true
				clearedQuote = true
				rebindNeeded = true
			}
		}
		if strings.TrimSpace(pl.AttemptedIdempotencyKey) == "" {
			pl.AttemptedIdempotencyKey = effectiveKey
			pl.AttemptedPayloadSHA256 = wireCreateMessagePayloadSHA256(pl.CreateMessageRequest)
			payloadModified = true
		}
		if payloadModified {
			if updErr := session.Cache.UpdateOutboxPayload(dCtx, item.ID, *pl); updErr != nil {
				s.outboxMu.Unlock()
				return false, wrapOutboxPreflightReadError(updErr)
			}
		}
		s.outboxMu.Unlock()
		if clearedQuote {
			s.setStatusMessageNoNotifyForSession(session, i18n.T("state.toast.retracted_outbox_cleared"))
		}

		if strings.TrimSpace(pl.RawMessage) == "" && len(pl.AttachmentUploadIDs) == 0 && len(pl.Segments) == 0 {
			s.setStatusMessageNoNotifyForSession(session, i18n.T("state.toast.retracted_outbox_dropped"))
			return false, cache.PermanentOutboxError(ErrQuotedMessageWithdrawn)
		}
		if roomID != "" && (rebindNeeded || (*sendEntry != nil && (*sendEntry).retracted.Load())) {
			cleanupSend()
			survivingRefs := collectAllPayloadRefIDs(pl.ContextMessageIDs, pl.InlineQuotes)
			id, nextCtx, entry, alreadyRetracted := s.registerInFlightSend(dCtx, roomID, survivingRefs)
			if alreadyRetracted {
				rebindNeeded = true
				continue
			}
			*sendID = id
			*sendCtx = nextCtx
			*sendEntry = entry
		}
		return false, nil
	}
	if strings.TrimSpace(pl.RawMessage) != "" || len(pl.AttachmentUploadIDs) > 0 || len(pl.Segments) > 0 {
		return false, cache.ErrSkipOutboxItem
	}
	s.setStatusMessageNoNotifyForSession(session, i18n.T("state.toast.retracted_outbox_dropped"))
	return false, cache.PermanentOutboxError(ErrQuotedMessageWithdrawn)
}

// sendOutboxMessageWithRetractionRetry posts a message.create outbox row using
// a durable Pre-POST Write-Ahead Log (AttemptedIdempotencyKey +
// AttemptedPayloadSHA256) and atomic server-side same-key 409
// IDEMPOTENCY_KEY_REUSED reconciliation:
//   - Before the first wire POST, WAL records (K1, sha256(B1)) in SQLite under
//     outboxMu.Lock() (failing closed without POSTing if SQLite UPDATE fails).
//   - If a quote retraction mutates an auto-keyed payload to surviving user text
//     B2, the retry sends B2 under the EXACT SAME Idempotency-Key K1:
//   - If POST 1 never committed -> TeamHub accepts (K1, B2) with 201 Created.
//   - If POST 1 already committed -> TeamHub atomically returns 409
//     IDEMPOTENCY_KEY_REUSED; because WAL proves auto-generated (K1, B1) != B2,
//     this is server-authoritative proof of commit (0 duplicate commits, 0 loss).
//   - Caller-supplied ClientMessageIDs (!StoreGeneratedClientMsgID) never
//     reinterpret 409 as our own commit.
//   - Once HTTP 2xx or WAL-matched 409 proves commit, both in-memory
//     committedOutboxItems and SQLite CommittedOnServer=true are marked so even
//     simultaneous SQLite UPDATE + AckOutbox DELETE faults never re-POST.
func (s *AppStore) sendOutboxMessageWithRetractionRetry(
	dCtx context.Context,
	callerCtx context.Context,
	session OutboxSession,
	item cache.OutboxItem,
	roomID string,
	pl *messageOutboxPayload,
	sendID *uint64,
	sendCtx *context.Context,
	sendEntry **inFlightSend,
	cleanupSend func(),
) (api.Message, bool, error) {
	markCommitted := func() {
		s.mu.RLock()
		beforeRecordHook := s.testBeforeRecordCommittedOutbox
		s.mu.RUnlock()
		if beforeRecordHook != nil {
			beforeRecordHook(item.ID)
		}
		if !s.recordCommittedOutboxItem(session, item.ID) {
			return
		}
		commitCtx, ok := s.storeScrubContext(session.Scope, session.TenantID, session.Cache, session.Generation)
		if !ok {
			return
		}
		_ = s.mutateOutboxPayloadUnderOutboxMu(commitCtx, session.Cache, item.ID, pl, func(cur *messageOutboxPayload) {
			cur.CommittedOnServer = true
		})
	}

	for attempt := 0; ; attempt++ {
		if pl.CommittedOnServer || s.hasCommittedOutboxItem(item.ID) {
			s.scheduleRetractionCatchup(callerCtx, session, roomID)
			return api.Message{}, true, nil
		}
		if *sendEntry != nil && (*sendEntry).retracted.Load() {
			if roomID == "" {
				s.setStatusMessageNoNotifyForSession(session, i18n.T("state.toast.retracted_outbox_dropped"))
				return api.Message{}, false, cache.PermanentOutboxError(ErrQuotedMessageWithdrawn)
			}
			if recErr := s.reconcileOutboxItemBeforePost(
				dCtx, session, item, roomID, pl, sendID, sendCtx, sendEntry, cleanupSend,
			); recErr != nil {
				return api.Message{}, false, recErr
			}
			if pl.CommittedOnServer || s.hasCommittedOutboxItem(item.ID) {
				s.scheduleRetractionCatchup(callerCtx, session, roomID)
				return api.Message{}, true, nil
			}
		}

		effectiveKey := item.IdempotencyKey
		alreadyCommitted, prepErr := s.prepareOutboxWALBeforePost(
			dCtx, session, item, roomID, effectiveKey, pl, sendID, sendCtx, sendEntry, cleanupSend,
		)
		if prepErr != nil {
			return api.Message{}, false, prepErr
		}
		if alreadyCommitted || pl.CommittedOnServer || s.hasCommittedOutboxItem(item.ID) {
			s.scheduleRetractionCatchup(callerCtx, session, roomID)
			return api.Message{}, true, nil
		}

		attemptedReq := normalizeCreateMessageRequest(pl.CreateMessageRequest)
		currentDigest := wireCreateMessagePayloadSHA256(attemptedReq)
		walPriorMutated := pl.StoreGeneratedClientMsgID &&
			strings.TrimSpace(pl.AttemptedIdempotencyKey) == effectiveKey &&
			strings.TrimSpace(pl.AttemptedPayloadSHA256) != "" &&
			strings.TrimSpace(pl.AttemptedPayloadSHA256) != currentDigest

		postRefs := collectAllPayloadRefIDs(pl.ContextMessageIDs, pl.InlineQuotes)
		msg, statusCode, sendErr := createMessageWithStatus(*sendCtx, session.Client, roomID, attemptedReq, effectiveKey)

		// HTTP 2xx received (including body-read cancel after status line flushed):
		// record in-memory + durable CommittedOnServer so AckOutbox faults never re-POST.
		if sendErr == nil || (statusCode >= http.StatusOK && statusCode < http.StatusMultipleChoices) {
			retracted := (*sendEntry != nil && (*sendEntry).retracted.Load()) || s.hasAnyRetractedRef(roomID, postRefs)
			markCommitted()
			if retracted || sendErr != nil {
				s.scheduleRetractionCatchup(callerCtx, session, roomID)
				return msg, true, nil
			}
			return msg, false, nil
		}

		// Atomic server-authoritative conflict resolution: ONLY auto-generated
		// keys whose WAL proves a prior mutated payload B1 != B2 can resolve
		// 409 IDEMPOTENCY_KEY_REUSED as committed; caller-supplied keys or
		// unchanged bodies fail closed as genuine permanent 409 errors.
		if isIdempotencyKeyReusedError(sendErr) {
			if walPriorMutated {
				markCommitted()
				s.scheduleRetractionCatchup(callerCtx, session, roomID)
				return api.Message{}, true, nil
			}
			return msg, false, sendErr
		}

		retracted := (*sendEntry != nil && (*sendEntry).retracted.Load()) || s.hasAnyRetractedRef(roomID, postRefs)
		if !retracted {
			return msg, false, sendErr
		}
		s.scheduleRetractionCatchup(callerCtx, session, roomID)
		if dCtx.Err() != nil || s.OutboxSession() != session {
			return api.Message{}, false, cache.ErrStopOutboxDrain
		}
		if roomID == "" {
			s.setStatusMessageNoNotifyForSession(session, i18n.T("state.toast.retracted_outbox_dropped"))
			return api.Message{}, false, cache.PermanentOutboxError(ErrQuotedMessageWithdrawn)
		}
		if recErr := s.reconcileOutboxItemBeforePost(
			dCtx, session, item, roomID, pl, sendID, sendCtx, sendEntry, cleanupSend,
		); recErr != nil {
			return api.Message{}, false, recErr
		}
		if attempt >= maxOutboxPostRetractionRebinds {
			return api.Message{}, false, cache.ErrSkipOutboxItem
		}
	}
}
