package state

import (
	"context"
	"encoding/json"
	"strings"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/cache"
	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/i18n"
	"github.com/oldwinter/linger/mobile/internal/realtime"
	"github.com/oldwinter/linger/mobile/internal/relaytransport"
)

type preCloseScrubAuthKey struct{}

type preCloseCacheScrubJob struct {
	roomID            string
	liveIDs           []string
	withSet           map[string]bool
	liveRoomCopy      *api.RoomListItem
	draftText         string
	draftMeta         RoomDraftMeta
	draftSeq          uint64
	tenantID          string
	committedOutboxID map[int64]bool
}

type workspaceTeardown struct {
	oldCache        *cache.Store
	preCloseJobs    []preCloseCacheScrubJob
	scope           string
	closeDone       chan struct{}
	needsPrefsFlush bool
}

type pendingSecretOp struct {
	hostID           string
	addedAt          time.Time
	connGen          uint64
	authEpoch        uint64
	verifiedGen      uint64
	hostOpGen        uint64
	secret           string
	noisePriv        []byte
	verifiedHost     *config.HostProfile
	prevWorkspaceKey config.CredentialBinding
}

func (t workspaceTeardown) hasWork() bool {
	return t.oldCache != nil || len(t.preCloseJobs) > 0 || t.needsPrefsFlush
}

func (s *AppStore) takeWorkspaceCacheTeardownLocked() workspaceTeardown {
	old := s.cacheStore
	if old == nil {
		return workspaceTeardown{}
	}
	jobs := s.snapshotPreCloseCacheScrubJobsLocked()
	scope := s.workspaceScope
	s.cacheStore = nil
	var done chan struct{}
	if scope != "" {
		done = make(chan struct{})
		if s.closingWorkspaceScopes == nil {
			s.closingWorkspaceScopes = make(map[string][]chan struct{})
		}
		s.closingWorkspaceScopes[scope] = append(s.closingWorkspaceScopes[scope], done)
	}
	return workspaceTeardown{
		oldCache:     old,
		preCloseJobs: jobs,
		scope:        scope,
		closeDone:    done,
	}
}

func (s *AppStore) completeClosingWorkspaceScope(scope string, done chan struct{}) {
	if done == nil {
		return
	}
	s.mu.Lock()
	if waiters := s.closingWorkspaceScopes[scope]; len(waiters) > 0 {
		kept := waiters[:0]
		for _, ch := range waiters {
			if ch != done {
				kept = append(kept, ch)
			}
		}
		if len(kept) == 0 {
			delete(s.closingWorkspaceScopes, scope)
		} else {
			s.closingWorkspaceScopes[scope] = kept
		}
	}
	s.mu.Unlock()
	close(done)
}

func (s *AppStore) waitClosingWorkspaceScope(ctx context.Context, scope string) error {
	if scope == "" {
		return nil
	}
	for {
		s.mu.RLock()
		var waitCh chan struct{}
		if waiters := s.closingWorkspaceScopes[scope]; len(waiters) > 0 {
			waitCh = waiters[0]
		}
		s.mu.RUnlock()
		if waitCh == nil {
			return nil
		}
		select {
		case <-waitCh:
		case <-ctx.Done():
			return ctx.Err()
		}
	}
}

func (s *AppStore) waitAllClosingWorkspaceScopes() {
	for {
		s.mu.RLock()
		var waitCh chan struct{}
		for _, waiters := range s.closingWorkspaceScopes {
			if len(waiters) > 0 {
				waitCh = waiters[0]
				break
			}
		}
		s.mu.RUnlock()
		if waitCh == nil {
			return
		}
		<-waitCh
	}
}

func (s *AppStore) forgetWorkspaceProofInMemoryLocked(hostID string, expectedAddedAt time.Time, key config.CredentialBinding) bool {
	if s.cfg == nil || hostID == "" {
		return false
	}
	proof, shouldClear := s.cfg.WorkspaceProofFor(hostID, expectedAddedAt, key)
	if !shouldClear {
		return false
	}
	return s.cfg.ForgetWorkspaceProofIfMatchesInMemory(hostID, proof)
}

func (s *AppStore) snapshotPreCloseCacheScrubJobsLocked() []preCloseCacheScrubJob {
	if s.cacheStore == nil || (len(s.pendingCacheScrubs) == 0 && len(s.inFlightPhase2Scrubs) == 0) {
		return nil
	}
	rooms := make(map[string]map[string]bool)
	for rid, idSet := range s.pendingCacheScrubs {
		if len(idSet) == 0 {
			continue
		}
		if rooms[rid] == nil {
			rooms[rid] = make(map[string]bool, len(idSet))
		}
		for id := range idSet {
			rooms[rid][id] = true
		}
	}
	for rid, idCounts := range s.inFlightPhase2Scrubs {
		if len(idCounts) == 0 {
			continue
		}
		if rooms[rid] == nil {
			rooms[rid] = make(map[string]bool, len(idCounts))
		}
		for id, cnt := range idCounts {
			if cnt > 0 {
				rooms[rid][id] = true
			}
		}
	}
	var committedCopy map[int64]bool
	if len(s.committedOutboxItems) > 0 {
		committedCopy = make(map[int64]bool, len(s.committedOutboxItems))
		for id := range s.committedOutboxItems {
			committedCopy[id] = true
		}
	}
	jobs := make([]preCloseCacheScrubJob, 0, len(rooms))
	for rid, idSet := range rooms {
		if len(idSet) == 0 {
			continue
		}
		withSet := mergeRetractedSets(s.retractedSetForRoomLocked(rid), idSet)
		rawMeta := s.roomDraftMeta[rid]
		jobs = append(jobs, preCloseCacheScrubJob{
			roomID:       rid,
			liveIDs:      sortedIDsFromSet(withSet),
			withSet:      withSet,
			liveRoomCopy: s.liveScrubbedRoomCopyLocked(rid, withSet),
			draftText:    s.roomDrafts[rid],
			draftMeta: RoomDraftMeta{
				ReplyToID:        rawMeta.ReplyToID,
				InlineQuotes:     append([]InlineQuote(nil), rawMeta.InlineQuotes...),
				TargetComputerID: rawMeta.TargetComputerID,
			},
			draftSeq:          s.roomDraftSeq[rid],
			tenantID:          s.tenantID,
			committedOutboxID: committedCopy,
		})
	}
	return jobs
}

func syncPreCloseRoomDraftToCache(ctx context.Context, cs *cache.Store, job preCloseCacheScrubJob) error {
	if cs == nil || strings.TrimSpace(job.roomID) == "" {
		return nil
	}
	text := job.draftText
	meta := job.draftMeta
	if len(job.withSet) > 0 && (text != "" || meta.ReplyToID != "" || len(meta.InlineQuotes) > 0 || meta.TargetComputerID != "") {
		text, meta, _, _ = CleanDraftForRetracted(text, meta, job.withSet)
	}
	if text != "" || meta.ReplyToID != "" || len(meta.InlineQuotes) > 0 || meta.TargetComputerID != "" {
		return cs.SaveRoomDraftMeta(ctx, job.roomID, persistedRoomDraftRecord{
			Text:             text,
			ReplyToID:        meta.ReplyToID,
			InlineQuotes:     meta.InlineQuotes,
			TargetComputerID: meta.TargetComputerID,
		})
	}
	if job.draftSeq > 0 {
		return cs.DeleteRoomDraftMeta(ctx, job.roomID)
	}
	if len(job.withSet) == 0 {
		return nil
	}
	rawDrafts, err := cs.ListRoomDraftMeta(ctx)
	if err != nil {
		return err
	}
	raw, ok := rawDrafts[job.roomID]
	if !ok {
		return nil
	}
	var rec persistedRoomDraftRecord
	if json.Unmarshal([]byte(raw), &rec) != nil {
		return nil
	}
	cleanedText, cleanedMeta, bodyCh, replyCh := CleanDraftForRetracted(
		rec.Text,
		RoomDraftMeta{ReplyToID: rec.ReplyToID, InlineQuotes: rec.InlineQuotes, TargetComputerID: rec.TargetComputerID},
		job.withSet,
	)
	if !bodyCh && !replyCh {
		return nil
	}
	if cleanedText == "" && cleanedMeta.ReplyToID == "" && len(cleanedMeta.InlineQuotes) == 0 && cleanedMeta.TargetComputerID == "" {
		return cs.DeleteRoomDraftMeta(ctx, job.roomID)
	}
	return cs.SaveRoomDraftMeta(ctx, job.roomID, persistedRoomDraftRecord{
		Text:             cleanedText,
		ReplyToID:        cleanedMeta.ReplyToID,
		InlineQuotes:     cleanedMeta.InlineQuotes,
		TargetComputerID: cleanedMeta.TargetComputerID,
	})
}

func scrubPreCloseOutboxRows(ctx context.Context, cs *cache.Store, job preCloseCacheScrubJob) error {
	if cs == nil || len(job.withSet) == 0 {
		return nil
	}
	items, err := cs.ListOutboxByKind(ctx, "message.create")
	if err != nil {
		return err
	}
	var firstErr error
	for _, item := range items {
		if item.TargetID != job.roomID {
			continue
		}
		var pl messageOutboxPayload
		if json.Unmarshal([]byte(item.PayloadJSON), &pl) != nil {
			continue
		}
		if pl.DirectPeerID != "" || (pl.TenantID != "" && job.tenantID != "" && pl.TenantID != job.tenantID) {
			continue
		}
		cleaned, changed, shouldDrop := CleanOutboxPayloadForRetracted(pl, job.withSet)
		if !changed {
			continue
		}
		if pl.CommittedOnServer || job.committedOutboxID[item.ID] {
			cleaned.CommittedOnServer = true
			if err := cs.UpdateOutboxPayload(ctx, item.ID, cleaned); err != nil && firstErr == nil {
				firstErr = err
			}
			continue
		}
		if shouldDrop {
			if err := cs.AckOutbox(ctx, item.ID); err != nil && firstErr == nil {
				firstErr = err
			}
			continue
		}
		if err := cs.UpdateOutboxPayload(ctx, item.ID, cleaned); err != nil && firstErr == nil {
			firstErr = err
		}
	}
	return firstErr
}

// closeWorkspaceCacheWithPendingScrubs flushes every pending or in-flight
// retraction scrub to SQLite while old is still open, and then closes old so
// expiry or workspace teardown never drops SQLite retraction cleanup or races
// with an active Phase 2 write. It acquires cacheWriteMu and outboxMu in
// separate non-nested sections (strictly outside s.mu and messageDrainMu) so a
// paused outbox scrub on the old workspace never stalls cache writes for a
// newly bound workspace, and uses a bounded detached context so st.Close()
// cancelling closeCtx before bgWG.Wait() cannot abort pre-close durability.
func (s *AppStore) closeWorkspaceCacheWithPendingScrubs(td workspaceTeardown) error {
	defer s.completeClosingWorkspaceScope(td.scope, td.closeDone)
	old := td.oldCache
	if old == nil {
		return nil
	}
	jobs := td.preCloseJobs
	var firstErr error
	if len(jobs) > 0 {
		baseCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		closeCtx := context.WithValue(baseCtx, preCloseScrubAuthKey{}, old)

		s.cacheWriteMu.Lock()
		for _, job := range jobs {
			if _, err := old.ScrubRetractedRoomDataWithoutEmbedding(closeCtx, job.roomID, job.liveIDs, job.liveRoomCopy); err != nil && firstErr == nil {
				firstErr = err
			}
			if err := syncPreCloseRoomDraftToCache(closeCtx, old, job); err != nil && firstErr == nil {
				firstErr = err
			}
		}
		s.cacheWriteMu.Unlock()

		s.outboxMu.Lock()
		for _, job := range jobs {
			if err := scrubPreCloseOutboxRows(closeCtx, old, job); err != nil && firstErr == nil {
				firstErr = err
			}
		}
		s.outboxMu.Unlock()
	}
	_ = old.Close()
	return firstErr
}

func (s *AppStore) finishWorkspaceTeardown(td workspaceTeardown) error {
	if td.oldCache != nil {
		cacheTD := td
		s.bgWG.Go(func() {
			_ = s.closeWorkspaceCacheWithPendingScrubs(cacheTD)
		})
	}
	if td.needsPrefsFlush && s.cfg != nil {
		s.flushConfigPrefsOrDefer()
	}
	return nil
}

// finishWorkspaceTeardownSync flushes pre-close SQLite scrubs synchronously
// before returning so callers (such as quote-preflight A/401) can surface or
// clear CacheScrubError on the retraction event before invoking onRetracted.
func (s *AppStore) finishWorkspaceTeardownSync(td workspaceTeardown) error {
	var scrubErr error
	if td.oldCache != nil {
		scrubErr = s.closeWorkspaceCacheWithPendingScrubs(td)
	}
	if td.needsPrefsFlush && s.cfg != nil {
		_ = s.cfg.FlushPrefs()
	}
	return scrubErr
}

func (s *AppStore) deferHostIOActiveLocked() bool {
	return (s.drainDepth > 0 || s.deferHostIODepth > 0) && !s.closed
}

func (s *AppStore) enterDeferHostIO() (leave func()) {
	s.mu.Lock()
	s.deferHostIODepth++
	s.mu.Unlock()
	done := false
	return func() {
		if done {
			return
		}
		done = true
		s.mu.Lock()
		if s.deferHostIODepth > 0 {
			s.deferHostIODepth--
		}
		s.mu.Unlock()
		s.flushPostDrainEffects()
	}
}

func (s *AppStore) deferOrFinishTeardownsLocked(teardowns []workspaceTeardown, shouldNotify bool) (runNow bool) {
	if s.deferHostIOActiveLocked() {
		for _, td := range teardowns {
			if td.oldCache != nil {
				s.pendingPostDrainTeardowns = append(s.pendingPostDrainTeardowns, td)
			}
			if td.needsPrefsFlush {
				s.pendingPostDrainPrefsFlush = true
			}
		}
		if shouldNotify {
			s.pendingPostDrainNotify = true
		}
		return false
	}
	return true
}

func (s *AppStore) applyRenewedSecretProofLocked(op pendingSecretOp, nextKey config.CredentialBinding) (needPrefsFlush bool) {
	if s.cfg == nil {
		return false
	}
	if op.verifiedGen != 0 && s.isVerifiedGenRevokedLocked(op.verifiedGen) {
		return false
	}
	if s.cfg.HostOpGen(op.hostID) != op.hostOpGen {
		return false
	}
	if !s.closed {
		active, activeOK := s.cfg.ActiveHost()
		if activeOK && active.ID == op.hostID &&
			(op.addedAt.IsZero() || active.AddedAt.Equal(op.addedAt)) &&
			s.connGen == op.connGen && s.identityHostID == op.hostID {
			if s.phase == PhaseExpired {
				// Re-verifying GET /v0/me renewed the session cookie before
				// bindWorkspaceSession cleared PhaseExpired: keep workspaceKey
				// aligned with the newly persisted secret without writing proof
				// until bindWorkspaceSession verifies the workspace.
				if op.verifiedGen == 0 && (op.authEpoch == 0 || s.client == nil || s.client.AuthEpoch() == op.authEpoch) {
					s.workspaceKey = nextKey
					s.persistedSecret = op.secret
				}
				return false
			}
			s.workspaceKey = nextKey
			s.persistedSecret = op.secret
			if s.outboxSessionLocked().Verified {
				s.cfg.RememberWorkspaceInMemory(active, s.workspaceKey)
				if op.verifiedGen != 0 {
					s.setVerifiedProofKeyLocked(op.verifiedGen, nextKey, op.secret)
				}
				if s.verifiedLifetimeGen != 0 && !s.isVerifiedGenRevokedLocked(s.verifiedLifetimeGen) {
					s.setVerifiedProofKeyLocked(s.verifiedLifetimeGen, nextKey, op.secret)
				}
				return true
			}
			// Benign SetOnline(false) paused the workspace without revoking
			// auth or changing accounts: advance the verified lifetime proof.
			if op.verifiedGen != 0 && op.verifiedHost != nil {
				prevKey := s.verifiedProofKeyForOpLocked(op)
				if s.cfg.RememberWorkspaceIfPreviousMatches(*op.verifiedHost, prevKey, nextKey) {
					s.setVerifiedProofKeyLocked(op.verifiedGen, nextKey, op.secret)
					return true
				}
			}
			return false
		}
	}
	var (
		target  *config.HostProfile
		vGen    uint64
		prevKey = op.prevWorkspaceKey
	)
	if op.verifiedGen != 0 && op.verifiedHost != nil {
		target = op.verifiedHost
		vGen = op.verifiedGen
		prevKey = s.verifiedProofKeyForOpLocked(op)
	} else if s.closed && s.closedWhileVerifiedHost != nil &&
		s.closedWhileVerifiedConnGen == op.connGen &&
		s.closedWhileVerifiedHost.ID == op.hostID &&
		(op.addedAt.IsZero() || s.closedWhileVerifiedHost.AddedAt.Equal(op.addedAt)) {
		if s.closedWhileVerifiedGen == 0 || !s.isVerifiedGenRevokedLocked(s.closedWhileVerifiedGen) {
			target = s.closedWhileVerifiedHost
			vGen = s.closedWhileVerifiedGen
			prevKey = s.closedWhileVerifiedKey
			if vGen != 0 {
				if cur, ok := s.verifiedProofKey[vGen]; ok && cur != (config.CredentialBinding{}) {
					prevKey = cur
				}
			}
		}
	}
	if target == nil {
		return false
	}
	if s.cfg.RememberWorkspaceIfPreviousMatches(*target, prevKey, nextKey) {
		if vGen != 0 {
			s.setVerifiedProofKeyLocked(vGen, nextKey, op.secret)
		}
		if s.closed && s.closedWhileVerifiedConnGen == op.connGen {
			s.closedWhileVerifiedKey = nextKey
			s.closedWhileVerifiedToken = op.secret
		}
		return true
	}
	return false
}

func (s *AppStore) popPendingSecretOpOrClearActive() (pendingSecretOp, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.deferHostIOActiveLocked() || len(s.pendingPostDrainSecrets) == 0 {
		s.secretFlushActive = false
		return pendingSecretOp{}, false
	}
	op := s.pendingPostDrainSecrets[0]
	s.pendingPostDrainSecrets[0] = pendingSecretOp{}
	s.pendingPostDrainSecrets = s.pendingPostDrainSecrets[1:]
	if len(s.pendingPostDrainSecrets) == 0 {
		s.pendingPostDrainSecrets = nil
	}
	return op, true
}

func (s *AppStore) executePendingSecretOp(op pendingSecretOp) {
	if s.cfg == nil {
		return
	}
	// Variant A: never write an already-expired/revoked renewal to SecretsBackend.
	s.mu.RLock()
	preRevoked := (op.verifiedGen != 0 && s.isVerifiedGenRevokedLocked(op.verifiedGen)) ||
		(op.verifiedGen == 0 && op.authEpoch != 0 && s.connGen == op.connGen && s.client != nil && s.client.AuthEpoch() != op.authEpoch)
	s.mu.RUnlock()
	if preRevoked {
		return
	}
	if s.cfg.SaveSecretIfAddedAt(op.hostID, op.addedAt, op.secret) != nil {
		return
	}
	nextKey := config.BindCredentials(op.secret, op.noisePriv)
	var (
		needFlush    bool
		repairHostID string
		repairAdded  time.Time
		repairToken  string
	)
	s.mu.Lock()
	if op.verifiedGen != 0 && s.isVerifiedGenRevokedLocked(op.verifiedGen) {
		// Variant B: expiry (and possibly re-verification) happened while
		// SaveSecret was in flight on secretsIOMu. Re-persist the live verified
		// (or closed-while-verified / prior persisted) token so SecretsBackend
		// stays strictly in parity with workspace proof on disk.
		if !s.closed && s.phase != PhaseExpired &&
			s.outboxSessionLocked().Verified &&
			s.verifiedLifetimeGen >= s.minValidVerifiedGen &&
			s.client != nil && s.identityHostID == op.hostID {
			if active, ok := s.cfg.ActiveHost(); ok && active.ID == op.hostID && (op.addedAt.IsZero() || active.AddedAt.Equal(op.addedAt)) {
				if liveTok := s.client.Token(); liveTok != "" && liveTok != op.secret {
					repairHostID = active.ID
					repairAdded = active.AddedAt
					repairToken = liveTok
				}
			}
		} else if s.closed && s.closedWhileVerifiedHost != nil &&
			s.closedWhileVerifiedGen >= s.minValidVerifiedGen &&
			s.closedWhileVerifiedHost.ID == op.hostID &&
			(op.addedAt.IsZero() || s.closedWhileVerifiedHost.AddedAt.Equal(op.addedAt)) &&
			s.closedWhileVerifiedToken != "" && s.closedWhileVerifiedToken != op.secret {
			repairHostID = s.closedWhileVerifiedHost.ID
			repairAdded = s.closedWhileVerifiedHost.AddedAt
			repairToken = s.closedWhileVerifiedToken
		} else if s.cfg.HostOpGen(op.hostID) == op.hostOpGen {
			if latestVGen := s.lastVerifiedGenByConn[op.connGen]; latestVGen >= s.minValidVerifiedGen {
				if vTok := s.verifiedProofToken[latestVGen]; vTok != "" && vTok != op.secret {
					if vHost, ok := s.verifiedProofHost[latestVGen]; ok && vHost.ID == op.hostID && (op.addedAt.IsZero() || vHost.AddedAt.Equal(op.addedAt)) {
						repairHostID = vHost.ID
						repairAdded = vHost.AddedAt
						repairToken = vTok
					}
				}
			}
			if repairToken == "" && s.persistedSecret != "" && s.persistedSecret != op.secret {
				repairHostID = op.hostID
				repairAdded = op.addedAt
				repairToken = s.persistedSecret
			}
		}
	} else {
		needFlush = s.applyRenewedSecretProofLocked(op, nextKey)
	}
	s.mu.Unlock()
	if repairToken != "" {
		if s.cfg.SaveSecretIfAddedAt(repairHostID, repairAdded, repairToken) == nil {
			s.mu.Lock()
			if s.identityHostID == repairHostID {
				s.persistedSecret = repairToken
			}
			s.mu.Unlock()
		}
		return
	}
	if needFlush {
		_ = s.cfg.FlushPrefs()
	}
}

func (s *AppStore) executePendingSecretOpSafe(op pendingSecretOp) {
	defer func() {
		_ = recover()
	}()
	s.executePendingSecretOp(op)
}

// drainPendingSecretOps drains pendingPostDrainSecrets strictly in FIFO order
// under a single-drainer active latch (secretFlushActive) with zero AppStore
// locks held across SecretsBackend/PreferencesBackend I/O. If another goroutine
// is already actively draining (including when AppStore.Close is called from
// inside a SecretsBackend.Set hook), this call returns immediately so the
// active drainer owns persisting queued renewals without deadlocking on
// secretsIOMu.
func (s *AppStore) drainPendingSecretOps() {
	s.mu.Lock()
	if s.secretFlushActive || s.deferHostIOActiveLocked() || len(s.pendingPostDrainSecrets) == 0 {
		s.mu.Unlock()
		return
	}
	s.secretFlushActive = true
	s.mu.Unlock()

	active := true
	defer func() {
		if active {
			s.mu.Lock()
			s.secretFlushActive = false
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

	for {
		op, ok := s.popPendingSecretOpOrClearActive()
		if !ok {
			active = false
			return
		}
		s.executePendingSecretOp(op)
	}
}

func (s *AppStore) flushPostDrainEffects() {
	s.mu.Lock()
	if s.deferHostIOActiveLocked() {
		s.mu.Unlock()
		return
	}
	teardowns := s.pendingPostDrainTeardowns
	s.pendingPostDrainTeardowns = nil
	needFlush := s.pendingPostDrainPrefsFlush
	needNotify := s.pendingPostDrainNotify
	s.pendingPostDrainPrefsFlush = false
	s.pendingPostDrainNotify = false
	s.mu.Unlock()

	// Finish closing deferred workspace caches (releasing closingWorkspaceScopes)
	// strictly BEFORE invoking SecretsBackend.Set hooks so a hook waiting on
	// Close() can never deadlock in waitAllClosingWorkspaceScopes.
	for _, td := range teardowns {
		if td.oldCache != nil {
			_ = s.closeWorkspaceCacheWithPendingScrubs(td)
		}
		if td.needsPrefsFlush {
			needFlush = true
		}
	}
	s.drainPendingSecretOps()
	if needFlush && s.cfg != nil {
		_ = s.cfg.FlushPrefs()
	}
	if needNotify {
		s.notify()
	}
}

func (s *AppStore) flushPostDrainEffectsForClose() {
	s.mu.Lock()
	teardowns := s.pendingPostDrainTeardowns
	s.pendingPostDrainTeardowns = nil
	s.pendingPostDrainPrefsFlush = false
	s.pendingPostDrainNotify = false
	s.mu.Unlock()

	for _, td := range teardowns {
		_ = s.finishWorkspaceTeardownSync(td)
	}
	s.drainPendingSecretOps()
	s.waitAllClosingWorkspaceScopes()
}

func (s *AppStore) notifyOrDefer() {
	s.mu.Lock()
	if s.deferHostIOActiveLocked() {
		s.pendingPostDrainNotify = true
		s.mu.Unlock()
		return
	}
	s.mu.Unlock()
	s.notify()
}

func (s *AppStore) flushConfigPrefsOrDefer() {
	s.mu.Lock()
	if s.deferHostIOActiveLocked() {
		s.pendingPostDrainPrefsFlush = true
		s.mu.Unlock()
		return
	}
	s.mu.Unlock()
	if s.cfg != nil {
		_ = s.cfg.FlushPrefs()
	}
}

func (s *AppStore) enterOutboxDrainLocked() (unlockDrain func(), unlockDrainNoFlush func(), relockDrain func()) {
	s.mu.Lock()
	s.drainDepth++
	s.mu.Unlock()
	drainLocked := true
	unlockDrainNoFlush = func() {
		if drainLocked {
			s.mu.Lock()
			if s.drainDepth > 0 {
				s.drainDepth--
			}
			s.mu.Unlock()
			drainLocked = false
			s.messageDrainMu.Unlock()
		}
	}
	unlockDrain = func() {
		if drainLocked {
			unlockDrainNoFlush()
			s.flushPostDrainEffects()
		}
	}
	relockDrain = func() {
		if !drainLocked {
			s.messageDrainMu.Lock()
			s.mu.Lock()
			s.drainDepth++
			s.mu.Unlock()
			drainLocked = true
		}
	}
	return unlockDrain, unlockDrainNoFlush, relockDrain
}

func (s *AppStore) handleRelayRevoked(hostID string, gen uint64, err error) {
	s.handleRelayRevokedForPairing(hostID, gen, "", time.Time{}, err)
}

func (s *AppStore) handleRelayRevokedForPairing(hostID string, gen uint64, expectedHostPubKey string, expectedAddedAt time.Time, err error) {
	if !relaytransport.IsPhoneRevokedError(err) {
		return
	}
	var (
		streamCancel context.CancelFunc
		shouldNotify bool
		teardowns    []workspaceTeardown
		runNow       bool
	)
	s.mu.Lock()
	s.revokeActiveVerifiedLifetimeLocked(gen)
	if s.connGen != gen {
		// Even after teardown (Close/Disconnect) or a connGen bump, purge the
		// persisted workspace proof if s.cfg still holds the exact revoked
		// pairing identity (hostID, HostPublicKey, AddedAt). Never touch a
		// brand-new re-pairing whose HostPublicKey or AddedAt differs.
		if s.cfg != nil && hostID != "" && expectedHostPubKey != "" && !expectedAddedAt.IsZero() {
			if saved, ok := s.cfg.Host(hostID); ok &&
				saved.HostPublicKey == expectedHostPubKey &&
				saved.AddedAt.Equal(expectedAddedAt) {
				if s.forgetWorkspaceProofInMemoryLocked(hostID, expectedAddedAt, config.CredentialBinding{}) {
					teardowns = append(teardowns, workspaceTeardown{needsPrefsFlush: true})
				}
				activeHost, hasActive := s.cfg.ActiveHost()
				sameActivePairing := hasActive &&
					activeHost.ID == hostID &&
					activeHost.HostPublicKey == expectedHostPubKey &&
					activeHost.AddedAt.Equal(expectedAddedAt) &&
					s.profileAddedAt.Equal(expectedAddedAt) &&
					(s.identityHostID == "" || s.identityHostID == hostID)
				if sameActivePairing && (s.identityHostID == hostID || s.client != nil || s.connectCancel != nil || s.workspaceScope != "") {
					s.invalidateRefreshLocked()
					_, td := s.expireWorkspaceDeferredLocked()
					teardowns = append(teardowns, td)
					s.relayPendingCode = ""
					s.sseState = realtime.StateExpired
					s.transientError = api.PresentError(err)
					streamCancel = s.streamCancel
					s.streamCancel = nil
					s.stream = nil
					s.sseStreamGen++
					shouldNotify = true
				}
			}
		}
		runNow = s.deferOrFinishTeardownsLocked(teardowns, shouldNotify)
		s.mu.Unlock()
		if streamCancel != nil {
			streamCancel()
		}
		if runNow {
			for _, td := range teardowns {
				_ = s.finishWorkspaceTeardown(td)
			}
			if shouldNotify {
				s.notify()
			}
		}
		return
	}
	s.invalidateRefreshLocked()
	_, td := s.expireWorkspaceDeferredLocked()
	if hostID != "" && s.identityHostID != hostID && s.forgetWorkspaceProofInMemoryLocked(hostID, expectedAddedAt, config.CredentialBinding{}) {
		td.needsPrefsFlush = true
	}
	teardowns = append(teardowns, td)
	s.relayPendingCode = ""
	s.sseState = realtime.StateExpired
	s.transientError = api.PresentError(err)
	streamCancel = s.streamCancel
	s.streamCancel = nil
	s.stream = nil
	s.sseStreamGen++
	runNow = s.deferOrFinishTeardownsLocked(teardowns, true)
	s.mu.Unlock()
	if streamCancel != nil {
		streamCancel()
	}
	if runNow {
		for _, td := range teardowns {
			_ = s.finishWorkspaceTeardown(td)
		}
		s.notify()
	}
}

// applyRealtimeState updates connection state from an SSE lifecycle transition
// and emits a UI notify only when visible state actually changed, avoiding
// redundant full-screen repaints on repeated reconnect backoff ticks.
func (s *AppStore) applyRealtimeState(ctx context.Context, gen uint64, st realtime.StreamState, err error) bool {
	return s.applyRealtimeStateForStream(ctx, gen, 0, st, err)
}

func (s *AppStore) applyRealtimeStateForStream(ctx context.Context, gen, streamGen uint64, st realtime.StreamState, err error) bool {
	s.mu.Lock()
	if s.connGen != gen || s.phase == PhaseExpired {
		s.mu.Unlock()
		return false
	}
	if streamGen != 0 && (ctx.Err() != nil || s.sseStreamGen != streamGen) {
		s.mu.Unlock()
		return false
	}
	prevSSE := s.sseState
	prevPhase := s.phase
	prevOffline := s.offlineViewingCache
	prevErr := s.transientError
	s.sseState = st
	if s.online && prevSSE == realtime.StateConnected && !s.recheckIdentity && (st == realtime.StateReconnecting || st == realtime.StatePaused || st == realtime.StateDisconnected) {
		s.pauseWorkspaceLocked()
	}
	needHydrate := false
	var td workspaceTeardown
	switch st {
	case realtime.StateConnected:
		// Some older hosts omit stream.resync. Catch up once per reconnect here.
		needHydrate = s.recheckIdentity || s.phase != PhaseConnected || (s.streamSeen && prevSSE != realtime.StateConnected)
		s.streamSeen = true
		s.phase = PhaseConnected
		s.offlineViewingCache = false
		s.transientError = ""
	case realtime.StateReconnecting:
		s.phase = PhaseReconnecting
		if err != nil {
			s.transientError = i18n.Tf("state.toast.reconnecting_stream", map[string]any{"err": api.PresentError(err)})
		}
	case realtime.StateExpired:
		s.invalidateRefreshLocked()
		_, td = s.expireWorkspaceDeferredLocked()
		s.transientError = i18n.T("state.toast.session_expired")
	}
	changed := s.sseState != prevSSE ||
		s.phase != prevPhase ||
		s.offlineViewingCache != prevOffline ||
		s.transientError != prevErr
	if st == realtime.StateConnected && needHydrate {
		s.beginBackgroundDrainLocked()
	}
	runNow := true
	if td.hasWork() {
		runNow = s.deferOrFinishTeardownsLocked([]workspaceTeardown{td}, changed)
	} else if changed && s.deferHostIOActiveLocked() {
		s.pendingPostDrainNotify = true
		runNow = false
	}
	s.mu.Unlock()
	if st == realtime.StateConnected && needHydrate {
		s.scheduleCoalescedRefresh(ctx, gen)
		s.endBackgroundDrain()
	}
	if runNow {
		_ = s.finishWorkspaceTeardown(td)
		if changed {
			s.notify()
		}
	}
	return changed
}
