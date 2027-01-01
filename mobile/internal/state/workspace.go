package state

import (
	"context"
	"errors"
	"path/filepath"
	"strings"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/cache"
	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/pushbridge"
	"github.com/oldwinter/linger/mobile/internal/realtime"
	"github.com/oldwinter/linger/mobile/internal/relaytransport"
)

// The generation also changes when a single client is rebound by a refresh.
// connGen alone cannot distinguish those sessions or a lock/unlock cycle.
func (s *AppStore) advanceWorkspaceLocked() {
	if s.workspaceCancel != nil {
		s.workspaceCancel()
	}
	s.presentation = nil
	s.workspaceGen++
	s.workspaceCtx, s.workspaceCancel = context.WithCancel(context.Background())
	s.cancelActiveEdgeStreamForReset()
	if s.pushMgr != nil {
		s.pushMgr.FenceWorkspace(s.workspaceGen)
	}
}

func (s *AppStore) resetWorkspaceLocked() {
	s.advanceWorkspaceLocked()
	if s.workspaceScope != "" {
		s.statusMessage = ""
		if s.workspaceDrafts == nil {
			s.workspaceDrafts = make(map[string]map[string]string)
		}
		s.workspaceDrafts[s.workspaceScope] = s.roomDrafts
		if s.workspaceDraftMeta == nil {
			s.workspaceDraftMeta = make(map[string]map[string]RoomDraftMeta)
		}
		s.workspaceDraftMeta[s.workspaceScope] = cloneDraftMetaMap(s.roomDraftMeta)
		s.preservePendingScrubsForScopeLocked(s.workspaceScope)
		s.invalidateSidecarLoadedCacheLocked(s.workspaceScope)
	}
	s.workspaceScope = ""
	s.recheckIdentity = false
	s.rechecking = nil
	s.resetStudioStateLocked()
	s.resetPinnedWidgetsLocked()
	s.resetHelpersStateLocked()
	s.roomBodies.stopRetryTimer()
	s.roomBodies = roomBodySync{}
	s.cancelAllInFlightSendsLocked()
	s.memQuickAsks = nil
	s.memHandoffs = nil
	s.liveHandoff = nil
	if s.pushMgr != nil {
		s.pushStatus = s.pushMgr.ResetWorkspaceState()
	} else {
		s.pushStatus = pushbridge.Status{}
	}
	s.allHelperAgents = nil
	s.pendingQuickAsks = 0
	s.pendingHandoffs = 0
	resetStatsTicket := s.cacheStatsTicketGen.Add(1)
	s.cacheStats = cache.CacheStats{}
	s.cacheStatsAppliedTicket = resetStatsTicket
	s.quickAskCountAppliedTicket = resetStatsTicket
	s.edgeHandoffCountAppliedTicket = resetStatsTicket
	s.companionStatus = nil
	s.identity = nil
	s.tenants = nil
	s.tenantID = ""
	s.rooms = nil
	s.activeRuns = nil
	s.workItems = nil
	s.routines = nil
	s.routineSession = nil
	s.pocketNotes = nil
	s.documents = nil
	s.computers = nil
	s.computersLoaded = false
	s.pausedTargetOutbox = nil
	s.committedOutboxItems = nil
	s.committedOutboxOrder = nil
	s.exhaustedOutboxItems = nil
	s.exhaustedOutboxOrder = nil
	s.outboxMinAttempts = nil
	s.outboxLaggingMinAttempts = nil
	s.localModels = nil
	s.offlineViewingCache = false
	s.actors = nil
	s.agents = nil
	s.agentAvailability = map[string]api.TenantAgentAvailabilitySnapshot{}
	s.skillManifests = nil
	s.modelSource = nil
	s.roomMessages = map[string][]api.Message{}
	s.roomHasMore = map[string]bool{}
	s.roomNextCursor = map[string]string{}
	s.roomDrafts = map[string]string{}
	s.roomDraftMeta = map[string]RoomDraftMeta{}
	s.roomDraftSeq = map[string]uint64{}
	s.roomPins = map[string][]api.Message{}
	s.retractedMessages = map[string]map[string]bool{}
	s.retractedRoomOrder = map[string][]string{}
	s.retractedOrder = nil
	s.retractedTotal = 0
	s.inferredRetractedSeq = map[string]map[string]int64{}
	s.pendingCacheScrubs = map[string]map[string]bool{}
	s.pendingCacheScrubConfirmed = nil
	s.inFlightCacheScrubs = nil
	s.inFlightCacheScrubConfirmed = nil
	s.cancelAttemptSeq = map[string]uint64{}
	s.runMutationSeq = map[string]uint64{}
	s.recentTerminalRuns = map[string]terminalRunWatermark{}
	s.runPresEvents = map[string][]api.RuntimePresentationEvent{}
	s.pendingDecisions = nil
	s.workingRoomIDs = map[string]bool{}
	s.companionHealth = nil
	s.companionDevices = nil
	s.companionCloudStatus = nil
	s.needsYouAvailable = false
	s.needsYouCounts = api.NeedsYouInboxCounts{}
	s.blockedTerminals = nil
	s.waitingWorkItems = nil
	s.needsYouDecisions = nil
	s.snoozedDecisions = nil
	s.snoozedWorkItems = nil
	s.snoozedTerminals = nil
	s.runningTasks = nil
	s.runningTasksByRoom = nil
}

func (s *AppStore) outboxSessionLocked() OutboxSession {
	v := OutboxSession{Generation: s.workspaceGen, Lifetime: s.workspaceCtx, connGen: s.connGen, offlineGen: s.offlineGen}
	if s.biometricLocked || s.phase == PhaseExpired {
		return v
	}
	if s.workspaceScope != "" {
		h, ok := s.cfg.ActiveHost()
		if !ok || h.ID != s.identityHostID || s.workspaceScope != config.WorkspaceScope(h, h.AccountID, h.TenantID) || !s.profileAddedAt.Equal(h.AddedAt) {
			return v
		}
		v.Scope = s.workspaceScope
		v.hostID = h.ID
		if (s.recheckIdentity || s.identity == nil) && s.client != nil {
			v.MediaBase = s.client.BaseURL()
		}
		v.Verified = !s.recheckIdentity && s.identity != nil && s.identity.Account.ID == h.AccountID && s.tenantID == h.TenantID
	} else if s.workspaceGen != 0 || s.identityHostID != "" {
		return v
	} else if s.cfg != nil {
		if h, ok := s.cfg.ActiveHost(); ok {
			v.hostID = h.ID
		}
	}
	v.Cache, v.TenantID = s.cacheStore, s.tenantID
	if v.Verified || s.workspaceGen == 0 {
		v.Client, v.Online = s.client, s.online
	}
	return v
}

// ClientForActiveVoice returns the active API client, endpoint, and connection
// lifetime context strictly for an already-established voice session lease while
// biometric lock is active or across same-owner workspace generation increments
// (e.g. G7 -> G9), failing closed if scope is empty or if the host disconnected,
// expired, or switched accounts/workspaces.
func (s *AppStore) ClientForActiveVoice(scope, hostID string, expectedClient *api.Client) (*api.Client, string, context.Context, bool) {
	if expectedClient == nil || strings.TrimSpace(hostID) == "" || strings.TrimSpace(scope) == "" {
		return nil, "", nil, false
	}
	s.mu.RLock()
	defer s.mu.RUnlock()
	if s.client == nil || s.client != expectedClient || s.phase == PhaseExpired {
		return nil, "", nil, false
	}
	if s.cfg == nil {
		return nil, "", nil, false
	}
	h, ok := s.cfg.ActiveHost()
	if !ok || h.ID != hostID {
		return nil, "", nil, false
	}
	if s.workspaceScope != scope {
		return nil, "", nil, false
	}
	return s.client, s.activeEndpoint, s.connSessionCtx, true
}

func (s *AppStore) openWorkspace(ctx context.Context, scope, tenant string) (*cache.Store, error) {
	if scope == "" {
		return nil, errors.New("state: workspace owner unavailable")
	}
	path := ":memory:"
	if s.dataDir != "" {
		path = filepath.Join(s.dataDir, "cache", "workspaces-v1", scope+".sqlite")
	}
	var cs *cache.Store
	var err error
	cs, err = cache.OpenWorkspace(ctx, path, tenant, s.cacheOpener, func(op context.Context) bool {
		v := s.SessionFor(op)
		return v.Scope == scope && (cs == nil || v.Cache == cs)
	})
	if err == nil {
		s.attachCacheEmbedder(cs)
	}
	return cs, err
}

// Only a current identity response or an exact match to a previously verified
// credential can reach this point. A host-only database has no such proof.
// Leave it untouched, including all drafts, queue rows and WAL files.
func (s *AppStore) bindWorkspace(ctx context.Context, client *api.Client, gen, seq uint64, me *api.CurrentIdentity, tenant string) error {
	_, _, err := s.bindWorkspaceSession(ctx, client, gen, seq, me, tenant, OutboxSession{})
	return err
}

func (s *AppStore) bindWorkspaceSession(
	ctx context.Context,
	client *api.Client,
	gen, seq uint64,
	me *api.CurrentIdentity,
	tenant string,
	expectedSession OutboxSession,
) (OutboxSession, bool, error) {
	s.workspaceMu.Lock()
	defer s.workspaceMu.Unlock()
	s.mu.Lock()
	h, ok := s.cfg.ActiveHost()
	if err := ctx.Err(); err != nil {
		s.mu.Unlock()
		return OutboxSession{}, false, err
	}
	if !ok || s.connGen != gen || s.client != client || s.identityHostID != h.ID || (!s.profileAddedAt.IsZero() && !s.profileAddedAt.Equal(h.AddedAt)) || s.biometricLocked {
		s.mu.Unlock()
		return OutboxSession{}, false, context.Canceled
	}
	if seq < s.appliedRefreshSeq {
		sess, supErr := s.supersededRefreshOutcomeLocked(ctx, gen, client, expectedSession)
		s.mu.Unlock()
		return sess, true, supErr
	}
	account := h.AccountID
	if me == nil {
		if !s.selectionCurrentLocked(ctx) || s.phase == PhaseExpired || s.workspaceScope != "" || !s.cfg.CanResumeWorkspace(h, s.workspaceKey) {
			s.mu.Unlock()
			return OutboxSession{}, false, context.Canceled
		}
		tenant = h.TenantID
	} else {
		account = strings.TrimSpace(me.Account.ID)
		if account == "" {
			s.mu.Unlock()
			return OutboxSession{}, false, errors.New("state: account identity unavailable")
		}
		if seq < s.observedIdentitySeq && s.observedAccountID != account {
			s.mu.Unlock()
			return OutboxSession{}, false, context.Canceled
		}
		current, err := s.cfg.UpdateActiveHostIdentity(h.ID, account, tenant)
		if err != nil || !current {
			s.expireWorkspaceLocked()
			s.mu.Unlock()
			if err != nil {
				return OutboxSession{}, false, err
			}
			return OutboxSession{}, false, context.Canceled
		}
		h.AccountID, h.TenantID = account, tenant
		s.appliedRefreshSeq = seq
	}
	scope := config.WorkspaceScope(h, account, tenant)
	if scope == "" {
		s.mu.Unlock()
		return OutboxSession{}, false, context.Canceled
	}
	changed := s.workspaceScope != scope
	old := s.cacheStore
	if changed {
		if s.workspaceScope != "" {
			cancels := s.resetRoomOrgSyncLocked()
			invokeCancelFuncs(cancels)
		}
		// The first bind follows a clean connection reset. Keep a room
		// selected while the initial identity lookup was running.
		current := s.roomBodies.current
		first := s.workspaceScope == ""
		s.resetWorkspaceLocked()
		if first {
			s.roomBodies.current = current
		}
		s.cacheStore = nil
		s.workspaceScope = scope
		s.profileAddedAt = h.AddedAt
		s.routineSession = &routineSession{tenant: tenant}
		if drafts := s.workspaceDrafts[scope]; drafts != nil {
			s.roomDrafts = drafts
			delete(s.workspaceDrafts, scope)
		}
		if draftMeta := s.workspaceDraftMeta[scope]; draftMeta != nil {
			s.roomDraftMeta = draftMeta
			delete(s.workspaceDraftMeta, scope)
		}
	} else if s.identity == nil && me != nil {
		s.advanceWorkspaceLocked()
	}
	s.restorePendingScrubsForScopeLocked(scope)
	s.identity = me
	if me != nil && seq >= s.observedIdentitySeq {
		s.observedIdentitySeq = seq
		s.observedAccountID = account
	}
	s.recheckIdentity = false
	if me != nil && s.phase == PhaseExpired {
		s.phase = PhaseReconnecting
	}
	s.tenantID = tenant
	if me != nil && s.presentation == nil {
		// Ordinals belong to the same workspace generation as the events.
		// A late response can only advance its detached tracker's cursor.
		bound := context.WithValue(s.workspaceCtx, workspaceContextKey{}, s.outboxSessionLocked())
		s.presentation = realtime.NewRunPresentationTracker(client, func(_, runID string, ev api.RuntimePresentationEvent) {
			s.appendRunPresentationEvent(bound, gen, runID, ev)
			s.notify()
		})
	}
	if me != nil && !s.cfg.CanResumeWorkspace(h, s.workspaceKey) {
		_ = s.cfg.RememberWorkspace(h, s.workspaceKey)
	}
	boundSession := s.outboxSessionLocked()
	open := s.cacheStore == nil
	epoch := s.workspaceGen
	s.mu.Unlock()
	if changed && old != nil {
		_ = old.Close()
	}
	if !open {
		return boundSession, false, nil
	}
	cs, err := s.openWorkspace(ctx, scope, tenant)
	if err != nil {
		if ctx.Err() != nil {
			return OutboxSession{}, false, ctx.Err()
		}
		// Online work remains available without storage; verify this bind
		// was not superseded while openWorkspace ran.
		s.mu.RLock()
		if s.workspaceGen != epoch || s.connGen != gen || s.client != client || ctx.Err() != nil {
			s.mu.RUnlock()
			return OutboxSession{}, false, context.Canceled
		}
		boundSession = s.outboxSessionLocked()
		s.mu.RUnlock()
		return boundSession, false, nil
	}
	s.mu.Lock()
	if s.workspaceGen != epoch || s.connGen != gen || ctx.Err() != nil {
		s.mu.Unlock()
		_ = cs.Close()
		return OutboxSession{}, false, context.Canceled
	}
	s.invalidateSidecarLoadedCacheLocked(scope)
	s.cacheStore = cs
	boundSession = s.outboxSessionLocked()
	s.mu.Unlock()
	s.hydrateFromCache(ctx, cs, tenant)
	return boundSession, false, nil
}

func (s *AppStore) resumeOffline(ctx context.Context, client *api.Client, gen uint64, h config.HostProfile) {
	// The network deadline can expire after all transport candidates
	// time out. Allow only bounded local work in that case. bindWorkspace
	// still checks the selection, revocation, lock, generation and proof.
	if errors.Is(ctx.Err(), context.DeadlineExceeded) {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(context.WithoutCancel(ctx), 2*time.Second)
		defer cancel()
	}
	_ = s.bindWorkspace(ctx, client, gen, 0, nil, h.TenantID)
}

// A reachability or stream gap invalidates network authority, including
// in-flight receipts. The proven local owner and queued work remain available.
func (s *AppStore) pauseWorkspaceLocked() {
	if s.workspaceScope == "" || s.recheckIdentity {
		return
	}
	// Explicit reachability changes and the SSE callback can report the same
	// loss together. One loss creates one new workspace lifetime.
	s.invalidateRefreshLocked()
	s.advanceWorkspaceLocked()
	s.pauseRoomOrgLocked()
	s.rechecking = nil
	s.recheckIdentity = true
}

// waitRecheck blocks until any active reachability identity recheck finishes
// so a connection-level full refresh never starts in parallel with it.
func (s *AppStore) waitRecheck(ctx context.Context) {
	s.mu.RLock()
	ready := s.rechecking
	s.mu.RUnlock()
	if ready == nil {
		return
	}
	select {
	case <-ctx.Done():
	case <-ready:
	}
}

// ReplaySession joins an in-flight reachability check for an immediate
// manual retry. A changed owner must never inherit the caller's intent.
func (s *AppStore) ReplaySession(ctx context.Context) OutboxSession {
	s.mu.RLock()
	v, ready := sessionFor(ctx, s.outboxSessionLocked()), s.rechecking
	s.mu.RUnlock()
	if ready == nil || v.Client != nil || v.Scope == "" {
		return v
	}
	select {
	case <-ctx.Done():
		return OutboxSession{}
	case <-v.Lifetime.Done():
		return OutboxSession{}
	case <-ready:
	}
	now := s.SessionFor(ctx)
	if now.Generation != v.Generation {
		return OutboxSession{}
	}
	return now
}

func (s *AppStore) resumeWorkspace(ctx context.Context) {
	if ctx.Err() != nil {
		return
	}
	s.mu.RLock()
	refresh := s.identityHostID != "" && !s.biometricLocked && s.online
	s.mu.RUnlock()
	if refresh {
		session, err := s.refreshHost(ctx, nil, nil, true)
		if err != nil || !session.Verified {
			return
		}
		_ = s.RetryPendingCacheScrubs(ctx)
		s.drainOutboxesForSession(ctx, session)
		return
	}
	_ = s.RetryPendingCacheScrubs(ctx)
	s.drainOutboxes(ctx)
}

// BindWorkspace captures one immutable session for all stages of a bridge
// action, including a fallback write after a failed request.
type workspaceContextKey struct{}
type workspaceParentCtxKey struct{}

// workspaceSessionBoundCanceledError wraps context.Canceled so downstream
// callers (such as net/http returning context.Cause) satisfy
// errors.Is(err, context.Canceled) and keep the standard error text, while
// sameOwnerCacheContext can distinguish session-lifetime cancel from caller cancel.
type workspaceSessionBoundCanceledError struct{}

func (workspaceSessionBoundCanceledError) Error() string { return context.Canceled.Error() }
func (workspaceSessionBoundCanceledError) Unwrap() error { return context.Canceled }

var errWorkspaceSessionBoundCanceled error = workspaceSessionBoundCanceledError{}

func (v OutboxSession) Bind(ctx context.Context) (context.Context, context.CancelFunc) {
	if ctx == nil {
		ctx = context.Background()
	}
	// Preserve the outermost non-Bind parent across nested Bind calls (e.g.
	// CoreBridge Dispatch binding once and SendMessage binding again) so
	// same-owner generation bumps never mask an uncanceled root caller.
	if ctx.Value(workspaceParentCtxKey{}) == nil {
		ctx = context.WithValue(ctx, workspaceParentCtxKey{}, ctx)
	}
	ctx = context.WithValue(ctx, workspaceContextKey{}, v)
	boundCtx, cancel := context.WithCancelCause(ctx)
	if v.Lifetime == nil {
		return boundCtx, func() { cancel(nil) }
	}
	stop := context.AfterFunc(v.Lifetime, func() {
		cancel(errWorkspaceSessionBoundCanceled)
	})
	return boundCtx, func() {
		stop()
		cancel(nil)
	}
}

func (s *AppStore) SessionFor(ctx context.Context) OutboxSession {
	return sessionFor(ctx, s.OutboxSession())
}

// isWorkspaceContextStale reports whether ctx is canceled or bound to a
// superseded workspace session.
func (s *AppStore) isWorkspaceContextStale(ctx context.Context) bool {
	if ctx != nil && ctx.Err() != nil {
		return true
	}
	if ctx == nil {
		return false
	}
	if v, ok := ctx.Value(workspaceContextKey{}).(OutboxSession); ok {
		current := s.OutboxSession()
		return v.Generation != current.Generation || v.Scope != current.Scope || v.connGen != current.connGen
	}
	return false
}

// sessionWithHostFor captures the active workspace session and its matching
// active host profile atomically under a single read lock, preventing split
// ActiveHost/SessionFor reads across concurrent host switches.
func (s *AppStore) sessionWithHostFor(ctx context.Context) (OutboxSession, config.HostProfile, bool) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	session := sessionFor(ctx, s.outboxSessionLocked())
	if s.cfg == nil {
		return session, config.HostProfile{}, false
	}
	h, ok := s.cfg.ActiveHost()
	if !ok {
		return session, config.HostProfile{}, false
	}
	if s.identityHostID != "" && h.ID != s.identityHostID {
		return session, config.HostProfile{}, false
	}
	if !s.profileAddedAt.IsZero() && !s.profileAddedAt.Equal(h.AddedAt) {
		return session, config.HostProfile{}, false
	}
	return session, h, true
}

// sameWorkspaceSessionLocked reports whether expected still matches the live
// workspace session. Caller must hold s.mu (read or write).
func (s *AppStore) sameWorkspaceSessionLocked(expected OutboxSession) bool {
	current := s.outboxSessionLocked()
	// bindWorkspace publishes the verified identity before opening SQLite.
	// An RPC started then owns no handle. A captured handle must still match.
	cacheMatches := current.Cache == expected.Cache ||
		(expected.Cache == nil && expected.Verified && current.Verified)
	return current.Generation == expected.Generation &&
		current.connGen == expected.connGen &&
		current.Scope == expected.Scope &&
		current.TenantID == expected.TenantID &&
		current.Client == expected.Client &&
		cacheMatches &&
		current.hostID == expected.hostID
}

func (s *AppStore) setTransientErrorForSession(session OutboxSession, msg string) bool {
	s.mu.Lock()
	if !s.sameWorkspaceSessionLocked(session) {
		s.mu.Unlock()
		return false
	}
	s.transientError = strings.TrimSpace(msg)
	s.mu.Unlock()
	s.notify()
	return true
}

func (s *AppStore) clearTransientErrorForSession(session OutboxSession) bool {
	s.mu.Lock()
	if !s.sameWorkspaceSessionLocked(session) {
		s.mu.Unlock()
		return false
	}
	s.transientError = ""
	s.mu.Unlock()
	s.notify()
	return true
}

func (s *AppStore) setStatusMessageForSession(session OutboxSession, msg string) bool {
	if !s.setStatusMessageNoNotifyForSession(session, msg) {
		return false
	}
	s.notify()
	return true
}

func (s *AppStore) setStatusMessageNoNotifyForSession(session OutboxSession, msg string) bool {
	s.mu.Lock()
	if !s.sameWorkspaceSessionLocked(session) {
		s.mu.Unlock()
		return false
	}
	s.statusMessage = strings.TrimSpace(msg)
	s.mu.Unlock()
	return true
}

func sessionFor(ctx context.Context, current OutboxSession) OutboxSession {
	if v, ok := ctx.Value(workspaceContextKey{}).(OutboxSession); ok && (v.Generation != current.Generation || v.Scope != current.Scope || v.connGen != current.connGen) {
		return OutboxSession{}
	}
	if ctx.Err() != nil {
		return OutboxSession{}
	}
	return current
}

func (s *AppStore) CacheFor(ctx context.Context) *cache.Store { return s.SessionFor(ctx).Cache }

// RefreshCacheStats publishes queue counts only for the visit that changed them.
// Callers notify their own observers after the rest of the mutation is complete.
func (s *AppStore) RefreshCacheStats(ctx context.Context, session OutboxSession) {
	if session.Cache == nil {
		return
	}
	s.mu.RLock()
	if sessionFor(ctx, s.outboxSessionLocked()) != session {
		s.mu.RUnlock()
		return
	}
	statsGuard := s.snapshotCacheStatsGuardLocked(session.Cache)
	s.mu.RUnlock()
	stats, err := session.Cache.Stats(ctx)
	if err != nil {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.sameWorkspaceSessionLocked(session) {
		s.applyCacheStatsIfCurrentLocked(statsGuard, stats)
	}
}

func (s *AppStore) expireWorkspaceLocked() {
	s.phase = PhaseExpired
	s.observedAccountID = ""
	s.clearWorkspaceLocked()
}

// A change of account invalidates the old owner's data and offline proof,
// even when the connection is still authorized for the new account.
func (s *AppStore) clearWorkspaceLocked() {
	invokeCancelFuncs(s.resetRoomOrgSyncLocked())
	old := s.cacheStore
	s.cacheStore = nil
	s.resetWorkspaceLocked()
	if old != nil {
		s.bgWG.Go(func() {
			_ = old.Close()
		})
	}
	if s.identityHostID != "" {
		_ = s.cfg.ForgetWorkspaceProof(s.identityHostID)
	}
}

// A stale response, including a permanent error, must not consume a
// pending item. An authentication or phone revocation failure revokes replay
// for the whole batch and clears workspace proof immediately.
func (s *AppStore) acceptReplayResult(session OutboxSession, err error) bool {
	accepted, needsNotify := s.acceptReplayResultNoNotify(session, err)
	if needsNotify {
		s.notify()
	}
	return accepted
}

func isReplayAuthFailure(err error) bool {
	return errors.Is(err, api.ErrUnauthorized) || relaytransport.IsPhoneRevokedError(err)
}

func (s *AppStore) acceptReplayResultNoNotify(session OutboxSession, err error) (accepted bool, needsNotify bool) {
	s.mu.Lock()
	if s.workspaceGen != session.Generation || s.connGen != session.connGen {
		s.mu.Unlock()
		return false, false
	}
	if !isReplayAuthFailure(err) {
		s.mu.Unlock()
		return true, false
	}
	s.invalidateRefreshLocked()
	s.expireWorkspaceLocked()
	if relaytransport.IsPhoneRevokedError(err) {
		s.sseState = realtime.StateExpired
		s.transientError = api.PresentError(err)
	}
	streamCancel := s.streamCancel
	s.streamCancel = nil
	s.stream = nil
	s.mu.Unlock()
	if streamCancel != nil {
		streamCancel()
	}
	return false, true
}

func (s *AppStore) invalidateRefreshLocked() {
	s.refreshSeq++
	s.appliedRefreshSeq = s.refreshSeq
}

// IsBiometricLocked reports whether the app overlay is currently biometric-locked.
func (s *AppStore) IsBiometricLocked() bool {
	s.mu.RLock()
	locked := s.biometricLocked
	s.mu.RUnlock()
	return locked
}

func (s *AppStore) setBiometricLockedLocked(locked bool) bool {
	if s.biometricLocked == locked {
		return false
	}
	hasPending := false
	if locked && s.workspaceScope != "" {
		hasPending = s.preservePendingScrubsForScopeLocked(s.workspaceScope)
		s.invalidateSidecarLoadedCacheLocked(s.workspaceScope)
	}
	s.biometricLocked = locked
	if locked {
		s.pauseRoomOrgLocked()
		s.recheckIdentity = s.workspaceScope != ""
		s.liveHandoff = nil
		if s.pushMgr != nil {
			s.pushMgr.ResetLiveActivityState()
		}
	} else if s.workspaceScope != "" {
		s.invalidateSidecarLoadedCacheLocked(s.workspaceScope)
		s.restorePendingScrubsForScopeLocked(s.workspaceScope)
	}
	s.invalidateRefreshLocked()
	s.advanceWorkspaceLocked()
	return hasPending
}

// SetBiometricLocked locks or unlocks the app overlay.
func (s *AppStore) SetBiometricLocked(locked bool) {
	s.mu.Lock()
	lockScope := ""
	if locked {
		lockScope = s.workspaceScope
	}
	hasPending := s.setBiometricLockedLocked(locked)
	var (
		unlockSession OutboxSession
		unlockCache   *cache.Store
	)
	if !locked && s.workspaceScope != "" && s.cacheStore != nil {
		unlockSession = s.outboxSessionLocked()
		unlockCache = s.cacheStore
	}
	resume := !locked && s.client != nil && s.online && s.identityHostID != ""
	ctx := s.connSessionCtx
	if resume && ctx != nil {
		s.beginBackgroundDrainLocked()
	}
	var (
		reconcileClient *api.Client
		reconcileGen    uint64
		reconcileEpoch  uint64
		reconcileCtx    context.Context
	)
	if !locked && !s.suspended && s.client != nil &&
		s.phase != PhaseExpired && s.relayPendingCode == "" &&
		s.activeRouteTier != "" && s.activeRouteTier != relaytransport.RouteLAN {
		reconcileClient = s.client
		reconcileGen = s.connGen
		reconcileEpoch = s.resumeEpoch
		if s.connSessionCtx != nil {
			reconcileCtx = s.connSessionCtx
		} else {
			reconcileCtx = context.Background()
		}
	}
	s.mu.Unlock()
	if locked && lockScope != "" && hasPending {
		s.snapshotAndSyncPendingCacheScrubsFile(lockScope)
	}
	if !locked && unlockCache != nil {
		_, _ = s.reconcilePendingCacheScrubsOnMount(s.closeContext(), unlockSession, unlockCache)
	}
	if reconcileClient != nil && reconcileCtx.Err() == nil {
		s.publishUpgradedRoute(
			reconcileGen,
			reconcileEpoch,
			reconcileClient,
			reconcileCtx,
			reconcileCtx,
			func() bool {
				return reconcileCtx.Err() == nil &&
					!s.suspendedAtomic.Load() &&
					s.resumeEpochAtomic.Load() == reconcileEpoch
			},
		)
	}
	if resume && ctx != nil {
		s.bgWG.Go(func() {
			defer s.endBackgroundDrain()
			s.resumeWorkspace(ctx)
		})
	}
	s.notify()
}
