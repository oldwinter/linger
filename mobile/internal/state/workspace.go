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
	s.lastExpiredFromGen = 0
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
	s.cacheStats = cache.CacheStats{}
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
	s.inFlightPhase2Scrubs = map[string]map[string]int{}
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
	s.mu.RLock()
	closed := s.closed
	s.mu.RUnlock()
	if closed {
		return nil, context.Canceled
	}
	if err := s.waitClosingWorkspaceScope(ctx, scope); err != nil {
		return nil, err
	}
	s.mu.RLock()
	closed = s.closed
	s.mu.RUnlock()
	if closed {
		return nil, context.Canceled
	}
	path := ":memory:"
	if s.dataDir != "" {
		path = filepath.Join(s.dataDir, "cache", "workspaces-v1", scope+".sqlite")
	}
	var cs *cache.Store
	var err error
	cs, err = cache.OpenWorkspace(ctx, path, tenant, s.cacheOpener, func(op context.Context) bool {
		if authorized, ok := op.Value(preCloseScrubAuthKey{}).(*cache.Store); ok && authorized != nil && authorized == cs {
			return true
		}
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
	session, superseded, postTD, needPrefsFlush, err := s.bindWorkspaceSessionUnderLock(ctx, client, gen, seq, me, tenant, expectedSession)
	s.workspaceMu.Unlock()
	if postTD.hasWork() {
		_ = s.finishWorkspaceTeardown(postTD)
	}
	if needPrefsFlush {
		s.flushConfigPrefsOrDefer()
	}
	return session, superseded, err
}

func (s *AppStore) bindWorkspaceSessionUnderLock(
	ctx context.Context,
	client *api.Client,
	gen, seq uint64,
	me *api.CurrentIdentity,
	tenant string,
	expectedSession OutboxSession,
) (OutboxSession, bool, workspaceTeardown, bool, error) {
	var canResumeOffline bool
	if me == nil {
		s.mu.RLock()
		hPre, okPre := s.cfg.ActiveHost()
		keyPre := s.workspaceKey
		s.mu.RUnlock()
		if okPre {
			canResumeOffline = s.cfg.CanResumeWorkspace(hPre, keyPre)
		}
	}
	s.mu.Lock()
	h, ok := s.cfg.ActiveHost()
	if err := ctx.Err(); err != nil {
		s.mu.Unlock()
		return OutboxSession{}, false, workspaceTeardown{}, false, err
	}
	if s.closed || !ok || s.connGen != gen || s.client != client || s.identityHostID != h.ID || (!s.profileAddedAt.IsZero() && !s.profileAddedAt.Equal(h.AddedAt)) || s.biometricLocked {
		s.mu.Unlock()
		return OutboxSession{}, false, workspaceTeardown{}, false, context.Canceled
	}
	if seq < s.appliedRefreshSeq {
		sess, supErr := s.supersededRefreshOutcomeLocked(ctx, gen, client, expectedSession)
		s.mu.Unlock()
		return sess, true, workspaceTeardown{}, false, supErr
	}
	account := h.AccountID
	needPrefsFlush := false
	if me == nil {
		if !s.selectionCurrentLocked(ctx) || s.phase == PhaseExpired || s.workspaceScope != "" || (!s.cfg.HasEmbeddedWorkspaceProof(h, s.workspaceKey) && !canResumeOffline) {
			s.mu.Unlock()
			return OutboxSession{}, false, workspaceTeardown{}, false, context.Canceled
		}
		tenant = h.TenantID
	} else {
		account = strings.TrimSpace(me.Account.ID)
		if account == "" {
			s.mu.Unlock()
			return OutboxSession{}, false, workspaceTeardown{}, false, errors.New("state: account identity unavailable")
		}
		if seq < s.observedIdentitySeq && s.observedAccountID != account {
			s.mu.Unlock()
			return OutboxSession{}, false, workspaceTeardown{}, false, context.Canceled
		}
		current, idChanged := s.cfg.UpdateActiveHostIdentityInMemory(h.ID, account, tenant)
		if !current {
			_, td := s.expireWorkspaceDeferredLocked()
			s.mu.Unlock()
			return OutboxSession{}, false, td, false, context.Canceled
		}
		if idChanged {
			needPrefsFlush = true
		}
		h.AccountID, h.TenantID = account, tenant
		s.appliedRefreshSeq = seq
	}
	scope := config.WorkspaceScope(h, account, tenant)
	if scope == "" {
		s.mu.Unlock()
		return OutboxSession{}, false, workspaceTeardown{}, needPrefsFlush, context.Canceled
	}
	changed := s.workspaceScope != scope
	var prevTD workspaceTeardown
	if changed {
		prevTD = s.takeWorkspaceCacheTeardownLocked()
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
	if me != nil && !s.cfg.HasEmbeddedWorkspaceProof(h, s.workspaceKey) {
		s.cfg.RememberWorkspaceInMemory(h, s.workspaceKey)
		needPrefsFlush = true
	}
	boundSession := s.outboxSessionLocked()
	if me != nil && boundSession.Verified {
		s.beginVerifiedLifetimeLocked(gen, h, s.workspaceKey, changed)
	}
	open := s.cacheStore == nil
	epoch := s.workspaceGen
	s.mu.Unlock()
	if changed && prevTD.oldCache != nil {
		_ = s.finishWorkspaceTeardown(prevTD)
	}
	if !open {
		return boundSession, false, workspaceTeardown{}, needPrefsFlush, nil
	}
	cs, err := s.openWorkspace(ctx, scope, tenant)
	if err != nil {
		if ctx.Err() != nil {
			return OutboxSession{}, false, workspaceTeardown{}, needPrefsFlush, ctx.Err()
		}
		// Online work remains available without storage; verify this bind
		// was not superseded while openWorkspace ran.
		s.mu.RLock()
		if s.closed || s.workspaceGen != epoch || s.connGen != gen || s.client != client || ctx.Err() != nil {
			s.mu.RUnlock()
			return OutboxSession{}, false, workspaceTeardown{}, needPrefsFlush, context.Canceled
		}
		boundSession = s.outboxSessionLocked()
		s.mu.RUnlock()
		return boundSession, false, workspaceTeardown{}, needPrefsFlush, nil
	}
	s.mu.Lock()
	if s.closed || s.workspaceGen != epoch || s.connGen != gen || ctx.Err() != nil {
		s.mu.Unlock()
		_ = cs.Close()
		return OutboxSession{}, false, workspaceTeardown{}, needPrefsFlush, context.Canceled
	}
	s.cacheStore = cs
	boundSession = s.outboxSessionLocked()
	s.mu.Unlock()
	s.hydrateFromCache(ctx, cs, tenant)
	return boundSession, false, workspaceTeardown{}, needPrefsFlush, nil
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
	if session.Cache == nil || s.SessionFor(ctx) != session {
		return
	}
	s.cacheStatsMu.Lock()
	defer s.cacheStatsMu.Unlock()
	stats, err := session.Cache.Stats(ctx)
	if err != nil {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.sameWorkspaceSessionLocked(session) {
		s.cacheStats = stats
	}
}

// refreshCacheStatsForCache reads SQLite stats and updates s.cacheStats
// strictly under cacheStatsMu -> s.mu so concurrent mutations and background
// refreshes can never publish a stale queue count projection.
func (s *AppStore) refreshCacheStatsForCache(ctx context.Context, cs *cache.Store) {
	if cs == nil {
		return
	}
	s.cacheStatsMu.Lock()
	defer s.cacheStatsMu.Unlock()
	stats, err := cs.Stats(ctx)
	if err != nil {
		return
	}
	s.mu.Lock()
	if s.cacheStore == cs {
		s.cacheStats = stats
	}
	s.mu.Unlock()
}

func (s *AppStore) beginVerifiedLifetimeLocked(connGen uint64, h config.HostProfile, key config.CredentialBinding, scopeChanged bool) uint64 {
	if !scopeChanged &&
		s.verifiedLifetimeGen != 0 &&
		!s.isVerifiedGenRevokedLocked(s.verifiedLifetimeGen) &&
		s.lastVerifiedGenByConn[connGen] == s.verifiedLifetimeGen {
		vGen := s.verifiedLifetimeGen
		if s.verifiedProofHost != nil {
			s.verifiedProofHost[vGen] = h
		}
		if s.verifiedHostOpGen != nil && s.cfg != nil {
			s.verifiedHostOpGen[vGen] = s.cfg.HostOpGen(h.ID)
		}
		if key != (config.CredentialBinding{}) && s.verifiedProofKey != nil && s.verifiedProofKey[vGen] == (config.CredentialBinding{}) {
			s.verifiedProofKey[vGen] = key
		}
		return vGen
	}
	s.nextVerifiedLifetimeGen++
	vGen := s.nextVerifiedLifetimeGen
	s.verifiedLifetimeGen = vGen
	if s.lastVerifiedGenByConn == nil {
		s.lastVerifiedGenByConn = map[uint64]uint64{}
	}
	s.lastVerifiedGenByConn[connGen] = vGen
	if s.verifiedProofKey == nil {
		s.verifiedProofKey = map[uint64]config.CredentialBinding{}
	}
	s.verifiedProofKey[vGen] = key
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
	return vGen
}

func (s *AppStore) markVerifiedGenRevokedLocked(vGen uint64) {
	if vGen == 0 {
		return
	}
	if s.revokedVerifiedGens == nil {
		s.revokedVerifiedGens = map[uint64]struct{}{}
	}
	s.revokedVerifiedGens[vGen] = struct{}{}
	s.pruneVerifiedLifetimeMapsLocked()
}

func (s *AppStore) revokeActiveVerifiedLifetimeLocked(connGen uint64) {
	if connGen != 0 {
		if vGen := s.lastVerifiedGenByConn[connGen]; vGen != 0 {
			s.markVerifiedGenRevokedLocked(vGen)
			delete(s.lastVerifiedGenByConn, connGen)
		}
	}
	if s.connGen == connGen && s.verifiedLifetimeGen != 0 {
		s.markVerifiedGenRevokedLocked(s.verifiedLifetimeGen)
		s.verifiedLifetimeGen = 0
	}
}

func (s *AppStore) isVerifiedGenRevokedLocked(vGen uint64) bool {
	if vGen == 0 {
		return false
	}
	_, ok := s.revokedVerifiedGens[vGen]
	return ok
}

func (s *AppStore) setVerifiedProofKeyLocked(vGen uint64, key config.CredentialBinding) {
	if vGen == 0 || key == (config.CredentialBinding{}) {
		return
	}
	if s.verifiedProofKey == nil {
		s.verifiedProofKey = map[uint64]config.CredentialBinding{}
	}
	s.verifiedProofKey[vGen] = key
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
	if len(s.revokedVerifiedGens) > 64 {
		for g := range s.revokedVerifiedGens {
			if g+64 < s.nextVerifiedLifetimeGen {
				delete(s.revokedVerifiedGens, g)
			}
		}
	}
	if len(s.verifiedProofKey) > 64 {
		for g := range s.verifiedProofKey {
			if g != s.verifiedLifetimeGen && g+64 < s.nextVerifiedLifetimeGen {
				delete(s.verifiedProofKey, g)
				delete(s.verifiedProofHost, g)
				delete(s.verifiedHostOpGen, g)
			}
		}
	}
	if len(s.lastVerifiedGenByConn) > 64 {
		for c := range s.lastVerifiedGenByConn {
			if c != s.connGen && c+64 < s.connGen {
				delete(s.lastVerifiedGenByConn, c)
			}
		}
	}
}

func (s *AppStore) handleTokenChanged(hostID string, addedAt time.Time, myGen uint64, newToken string, noisePriv []byte) {
	s.mu.Lock()
	active, ok := s.cfg.ActiveHost()
	eligible := ok && active.ID == hostID && active.AddedAt.Equal(addedAt) && myGen == s.connGen && s.identityHostID == hostID
	if !eligible {
		s.mu.Unlock()
		return
	}
	hostOpGen := s.cfg.HostOpGen(hostID)
	op := pendingSecretOp{
		hostID:    hostID,
		addedAt:   addedAt,
		connGen:   myGen,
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

func (s *AppStore) expireWorkspaceDeferredLocked() (uint64, workspaceTeardown) {
	prevGen := s.workspaceGen
	s.revokeActiveVerifiedLifetimeLocked(s.connGen)
	s.phase = PhaseExpired
	s.observedAccountID = ""
	td := s.clearWorkspaceDeferredLocked()
	s.lastExpiredFromGen = prevGen
	return s.workspaceGen, td
}

// A change of account invalidates the old owner's data and offline proof,
// even when the connection is still authorized for the new account. Callers
// must run the returned workspaceTeardown strictly after releasing s.mu (and
// messageDrainMu) so pending SQLite scrubs flush before closing oldCache and
// host preference bridges never re-enter under locks.
func (s *AppStore) clearWorkspaceDeferredLocked() workspaceTeardown {
	s.revokeActiveVerifiedLifetimeLocked(s.connGen)
	invokeCancelFuncs(s.resetRoomOrgSyncLocked())
	td := s.takeWorkspaceCacheTeardownLocked()
	hostID := s.identityHostID
	addedAt := s.profileAddedAt
	key := s.workspaceKey
	s.resetWorkspaceLocked()
	td.needsPrefsFlush = s.forgetWorkspaceProofInMemoryLocked(hostID, addedAt, key)
	return td
}

// A stale response, including a permanent error, must not consume a
// pending item. An authentication or phone revocation failure revokes replay
// for the whole batch and clears workspace proof immediately after unlocking.
func (s *AppStore) acceptReplayResult(session OutboxSession, err error) bool {
	accepted, needsNotify, _, td := s.acceptReplayResultNoNotify(session, err)
	_ = s.finishWorkspaceTeardown(td)
	if needsNotify {
		s.notify()
	}
	return accepted
}

func (s *AppStore) acceptReplayResultNoNotify(session OutboxSession, err error) (accepted bool, needsNotify bool, expiredGen uint64, td workspaceTeardown) {
	s.mu.Lock()
	if s.workspaceGen != session.Generation || s.connGen != session.connGen {
		s.mu.Unlock()
		return false, false, 0, workspaceTeardown{}
	}
	if !errors.Is(err, api.ErrUnauthorized) && !relaytransport.IsPhoneRevokedError(err) {
		s.mu.Unlock()
		return true, false, 0, workspaceTeardown{}
	}
	s.invalidateRefreshLocked()
	expiredGen, td = s.expireWorkspaceDeferredLocked()
	s.sseState = realtime.StateExpired
	if relaytransport.IsPhoneRevokedError(err) {
		s.transientError = api.PresentError(err)
	}
	streamCancel := s.streamCancel
	s.streamCancel = nil
	s.stream = nil
	s.sseStreamGen++
	s.mu.Unlock()
	if streamCancel != nil {
		streamCancel()
	}
	return false, true, expiredGen, td
}

func (s *AppStore) invalidateRefreshLocked() {
	s.refreshSeq++
	s.appliedRefreshSeq = s.refreshSeq
}
