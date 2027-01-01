package state

import (
	"context"
	"errors"
	"net/http"
	"strings"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/config"
)

const (
	// DefaultRoomOrgSyncDebounce coalesces rapid sidebar organization edits
	// (such as repeated move-up/move-down taps) into a single cloud PUT.
	DefaultRoomOrgSyncDebounce = 400 * time.Millisecond

	roomOrgSyncRequestTimeout = 15 * time.Second
)

func toAPISidebarOrganization(org config.RoomSidebarOrganization) api.RoomSidebarOrganization {
	norm := config.NormalizeRoomSidebarOrganization(org)
	sections := make([]api.RoomSidebarCustomSection, len(norm.CustomSections))
	for i, sec := range norm.CustomSections {
		sections[i] = api.RoomSidebarCustomSection{
			ID:      sec.ID,
			Name:    sec.Name,
			RoomIDs: append([]string{}, sec.RoomIDs...),
		}
	}
	collapsed := make(map[string]bool, len(norm.CollapsedSections))
	for k, v := range norm.CollapsedSections {
		if v {
			collapsed[k] = true
		}
	}
	return api.RoomSidebarOrganization{
		SortMode:          string(norm.SortMode),
		PinnedOrder:       append([]string{}, norm.PinnedOrder...),
		ManualOrder:       append([]string{}, norm.ManualOrder...),
		CustomSections:    sections,
		CollapsedSections: collapsed,
	}
}

func fromAPISidebarOrganization(raw api.RoomSidebarOrganization) config.RoomSidebarOrganization {
	sections := make([]config.RoomCustomSection, len(raw.CustomSections))
	for i, sec := range raw.CustomSections {
		sections[i] = config.RoomCustomSection{
			ID:      sec.ID,
			Name:    sec.Name,
			RoomIDs: append([]string{}, sec.RoomIDs...),
		}
	}
	collapsed := make(map[string]bool, len(raw.CollapsedSections))
	for k, v := range raw.CollapsedSections {
		if v {
			collapsed[k] = true
		}
	}
	return config.NormalizeRoomSidebarOrganization(config.RoomSidebarOrganization{
		SortMode:          config.RoomSidebarSortMode(raw.SortMode),
		PinnedOrder:       append([]string{}, raw.PinnedOrder...),
		ManualOrder:       append([]string{}, raw.ManualOrder...),
		CustomSections:    sections,
		CollapsedSections: collapsed,
	})
}

// isUnsupportedSidebarOrgError reports whether err indicates a legacy TeamHub
// server or Desktop Companion Gateway that does not support sidebar-organization
// cloud sync (404, 501, or gateway 403 FORBIDDEN_PATH).
func isUnsupportedSidebarOrgError(err error) bool {
	var apiErr *api.APIError
	if !errors.As(err, &apiErr) || apiErr == nil {
		return false
	}
	if apiErr.StatusCode == http.StatusNotFound || apiErr.StatusCode == http.StatusNotImplemented {
		return true
	}
	if apiErr.StatusCode == http.StatusForbidden && apiErr.IsCode("FORBIDDEN_PATH") {
		return true
	}
	return false
}

// resetRoomOrgSyncLocked clears all in-flight timers and sync state for the
// previous host/connection scope and returns cancel functions to invoke after
// releasing s.mu.
func (s *AppStore) resetRoomOrgSyncLocked() []context.CancelFunc {
	s.orgSyncGen++
	s.orgRevision++
	s.orgLastAppliedPutRev = s.orgRevision
	s.orgCloudDisabled = false
	s.orgSyncTenantID = ""
	s.orgPendingPush = false
	s.orgPutInFlight = false
	s.orgPutRerun = false
	if s.orgPutTimer != nil {
		s.orgPutTimer.Stop()
		s.orgPutTimer = nil
	}
	var cancels []context.CancelFunc
	if s.orgGetCancel != nil {
		cancels = append(cancels, s.orgGetCancel)
		s.orgGetCancel = nil
	}
	if s.orgPutCancel != nil {
		cancels = append(cancels, s.orgPutCancel)
		s.orgPutCancel = nil
	}
	return cancels
}

func invokeCancelFuncs(cancels []context.CancelFunc) {
	for _, cancel := range cancels {
		if cancel != nil {
			cancel()
		}
	}
}

// Stop in-flight synchronization without discarding a deferred local edit.
func (s *AppStore) pauseRoomOrgLocked() {
	pending, disabled, tenant := s.orgPendingPush, s.orgCloudDisabled, s.orgSyncTenantID
	invokeCancelFuncs(s.resetRoomOrgSyncLocked())
	s.orgPendingPush, s.orgCloudDisabled, s.orgSyncTenantID = pending, disabled, tenant
}

// noteLocalRoomOrgMutationLocked advances the monotonic orgRevision after a local
// edit and schedules a coalesced debounced cloud PUT when connected and enabled.
func (s *AppStore) noteLocalRoomOrgMutationLocked() {
	s.orgRevision++
	if s.orgCloudDisabled {
		return
	}
	s.orgPendingPush = true
	if !s.outboxSessionLocked().Online || s.client == nil || s.orgSyncTenantID == "" {
		return
	}
	s.scheduleRoomOrgPutLocked(s.orgSyncDebounce)
}

func (s *AppStore) scheduleRoomOrgPutLocked(delay time.Duration) {
	if s.orgCloudDisabled || !s.outboxSessionLocked().Online || s.client == nil || s.orgSyncTenantID == "" {
		return
	}
	if s.orgPutTimer != nil {
		s.orgPutTimer.Stop()
		s.orgPutTimer = nil
	}
	syncGen := s.orgSyncGen
	connGen := s.connGen
	targetRev := s.orgRevision
	if delay <= 0 {
		if s.orgPutInFlight {
			s.orgPutRerun = true
			return
		}
		s.startRoomOrgPutLocked(syncGen, connGen)
		return
	}
	s.orgPutTimer = time.AfterFunc(delay, func() {
		s.onRoomOrgPutTimer(syncGen, connGen, targetRev)
	})
}

func (s *AppStore) onRoomOrgPutTimer(syncGen, connGen, targetRev uint64) {
	s.mu.Lock()
	if s.orgSyncGen != syncGen || s.connGen != connGen || s.orgRevision != targetRev {
		s.mu.Unlock()
		return
	}
	// Clear the fired timer handle before checking connectivity/cloud state so
	// recovery via SetOnline(true) or RefreshActiveHost never treats a fired timer
	// as still pending.
	s.orgPutTimer = nil
	if s.orgCloudDisabled || !s.outboxSessionLocked().Online || s.client == nil || s.orgSyncTenantID == "" {
		s.mu.Unlock()
		return
	}
	if s.orgPutInFlight {
		s.orgPutRerun = true
		s.mu.Unlock()
		return
	}
	s.startRoomOrgPutLocked(syncGen, connGen)
	s.mu.Unlock()
}

func (s *AppStore) startRoomOrgPutLocked(syncGen, connGen uint64) {
	session := s.outboxSessionLocked()
	client := session.Client
	tenantID := s.orgSyncTenantID
	if client == nil || tenantID == "" || s.orgCloudDisabled || !session.Online || session.Scope == "" {
		return
	}
	parentCtx := s.connSessionCtx
	if parentCtx == nil {
		parentCtx = context.Background()
	}
	putCtx, putCancel := context.WithCancel(parentCtx)
	s.orgPutCancel = putCancel
	s.orgPutInFlight = true
	s.orgPutRerun = false
	s.orgSyncWG.Add(1)

	go s.runRoomOrgPutWorker(putCtx, putCancel, client, tenantID, syncGen, connGen)
}

func (s *AppStore) finishRoomOrgPutLocked(syncGen uint64) {
	if s.orgSyncGen != syncGen {
		return
	}
	s.orgPutInFlight = false
	s.orgPutRerun = false
	s.orgPutCancel = nil
}

func (s *AppStore) runRoomOrgPutWorker(
	workerCtx context.Context,
	workerCancel context.CancelFunc,
	client *api.Client,
	tenantID string,
	syncGen, connGen uint64,
) {
	defer s.orgSyncWG.Done()
	defer workerCancel()

	for {
		s.mu.Lock()
		session := s.outboxSessionLocked()
		if s.orgSyncGen != syncGen || s.connGen != connGen || session.Client != client ||
			s.orgCloudDisabled || !session.Online || session.Scope == "" || workerCtx.Err() != nil {
			s.finishRoomOrgPutLocked(syncGen)
			s.mu.Unlock()
			return
		}
		rev := s.orgRevision
		org := s.loadRoomOrganizationLocked()
		s.orgPutRerun = false
		s.mu.Unlock()

		reqCtx, reqCancel := context.WithTimeout(workerCtx, roomOrgSyncRequestTimeout)
		res, err := client.PutSidebarOrganization(reqCtx, tenantID, toAPISidebarOrganization(org))
		reqCancel()

		var shouldNotify bool
		s.mu.Lock()
		postSession := s.outboxSessionLocked()
		if s.orgSyncGen != syncGen || s.connGen != connGen || postSession.Client != client || postSession.Scope == "" {
			s.mu.Unlock()
			return
		}
		if err != nil {
			if workerCtx.Err() != nil {
				s.finishRoomOrgPutLocked(syncGen)
				s.mu.Unlock()
				return
			}
			if isUnsupportedSidebarOrgError(err) {
				s.orgCloudDisabled = true
				s.orgPendingPush = false
				s.finishRoomOrgPutLocked(syncGen)
				s.mu.Unlock()
				return
			}
			// Transient error: degrade silently to local-only without surfacing a UI error banner.
			s.orgPendingPush = true
			if s.orgPutRerun && s.online && s.orgPutTimer == nil {
				s.orgPutRerun = false
				s.mu.Unlock()
				continue
			}
			s.finishRoomOrgPutLocked(syncGen)
			s.mu.Unlock()
			return
		}

		// Reconcile server-normalized state only when no newer local edit superseded this PUT.
		needPrefsFlush := false
		if rev == s.orgRevision && rev >= s.orgLastAppliedPutRev {
			s.orgLastAppliedPutRev = rev
			s.orgPendingPush = false
			reconciled := fromAPISidebarOrganization(res.Organization)
			curLocal := s.loadRoomOrganizationLocked()
			if !config.RoomSidebarOrganizationsEqual(curLocal, reconciled) {
				if primary, authErr := s.authorizedRoomOrgScopeKeyLocked(); authErr == nil && primary != "" {
					if saveErr := s.cfg.SetRoomSidebarOrganizationInMemory(primary, reconciled); saveErr == nil {
						shouldNotify = true
						needPrefsFlush = true
					}
				}
			}
		}

		if s.orgPutRerun && s.online && !s.orgCloudDisabled && s.orgPutTimer == nil {
			s.orgPutRerun = false
			s.mu.Unlock()
			if needPrefsFlush {
				s.flushConfigPrefsOrDefer()
			}
			if shouldNotify {
				s.notify()
			}
			continue
		}

		s.finishRoomOrgPutLocked(syncGen)
		s.mu.Unlock()
		if needPrefsFlush {
			s.flushConfigPrefsOrDefer()
		}
		if shouldNotify {
			s.notify()
		}
		return
	}
}

// triggerRoomOrgCloudSync starts an async cloud pull (or pushes a deferred local
// edit) once RefreshActiveHost resolves tenantID for the active connection.
func (s *AppStore) triggerRoomOrgCloudSync(client *api.Client, connGen uint64, tenantID string) {
	tenantID = strings.TrimSpace(tenantID)
	if client == nil || tenantID == "" {
		return
	}
	var prevGetCancel context.CancelFunc

	s.mu.Lock()
	if s.connGen != connGen || s.outboxSessionLocked().Client != client || s.tenantID != tenantID {
		s.mu.Unlock()
		return
	}
	s.orgSyncTenantID = tenantID
	if s.orgCloudDisabled || !s.online {
		s.mu.Unlock()
		return
	}
	if s.orgPutTimer != nil || s.orgPutInFlight {
		s.mu.Unlock()
		return
	}
	if s.orgPendingPush {
		s.startRoomOrgPutLocked(s.orgSyncGen, connGen)
		s.mu.Unlock()
		return
	}
	prevGetCancel = s.orgGetCancel
	s.startRoomOrgGetLocked(client, tenantID, s.orgSyncGen, connGen)
	s.mu.Unlock()

	if prevGetCancel != nil {
		prevGetCancel()
	}
}

// onRoomOrgOnlineRecovered flushes any deferred local edit or pulls latest
// cloud organization when connectivity or app foreground state resumes.
func (s *AppStore) onRoomOrgOnlineRecovered() {
	var prevGetCancel context.CancelFunc

	s.mu.Lock()
	if !s.outboxSessionLocked().Online || s.client == nil || s.orgSyncTenantID == "" || s.orgCloudDisabled {
		s.mu.Unlock()
		return
	}
	if s.orgPutTimer != nil || s.orgPutInFlight {
		s.mu.Unlock()
		return
	}
	if s.orgPendingPush {
		s.startRoomOrgPutLocked(s.orgSyncGen, s.connGen)
		s.mu.Unlock()
		return
	}
	prevGetCancel = s.orgGetCancel
	s.startRoomOrgGetLocked(s.client, s.orgSyncTenantID, s.orgSyncGen, s.connGen)
	s.mu.Unlock()

	if prevGetCancel != nil {
		prevGetCancel()
	}
}

func (s *AppStore) startRoomOrgGetLocked(client *api.Client, tenantID string, syncGen, connGen uint64) {
	parentCtx := s.connSessionCtx
	if parentCtx == nil {
		parentCtx = context.Background()
	}
	getCtx, getCancel := context.WithCancel(parentCtx)
	s.orgGetCancel = getCancel
	startRev := s.orgRevision
	s.orgSyncWG.Add(1)

	go s.runRoomOrgGetWorker(getCtx, getCancel, client, tenantID, syncGen, connGen, startRev)
}

func (s *AppStore) runRoomOrgGetWorker(
	getCtx context.Context,
	getCancel context.CancelFunc,
	client *api.Client,
	tenantID string,
	syncGen, connGen, startRev uint64,
) {
	defer s.orgSyncWG.Done()
	defer getCancel()

	reqCtx, reqCancel := context.WithTimeout(getCtx, roomOrgSyncRequestTimeout)
	res, err := client.GetSidebarOrganization(reqCtx, tenantID)
	reqCancel()

	var shouldNotify bool
	s.mu.Lock()
	postSession := s.outboxSessionLocked()
	if s.orgSyncGen != syncGen || s.connGen != connGen || postSession.Client != client || postSession.Scope == "" {
		s.mu.Unlock()
		return
	}
	if err != nil {
		if getCtx.Err() == nil && isUnsupportedSidebarOrgError(err) {
			s.orgCloudDisabled = true
		}
		// Silent local-only fallback on offline, legacy 404/501/403, or transient errors.
		s.mu.Unlock()
		return
	}
	// Never let a stale GET overwrite edits performed after the GET began.
	if s.orgRevision != startRev || s.orgPutTimer != nil || s.orgPutInFlight || s.orgPendingPush {
		s.mu.Unlock()
		return
	}

	if strings.TrimSpace(res.UpdatedAt) != "" {
		remoteOrg := fromAPISidebarOrganization(res.Organization)
		curLocal := s.loadRoomOrganizationLocked()
		needPrefsFlush := false
		if primary, authErr := s.authorizedRoomOrgScopeKeyLocked(); authErr == nil && primary != "" && !config.RoomSidebarOrganizationsEqual(curLocal, remoteOrg) {
			if saveErr := s.cfg.SetRoomSidebarOrganizationInMemory(primary, remoteOrg); saveErr == nil {
				shouldNotify = true
				needPrefsFlush = true
			}
		}
		s.mu.Unlock()
		if needPrefsFlush {
			s.flushConfigPrefsOrDefer()
		}
		if shouldNotify {
			s.notify()
		}
		return
	}

	// Server has no saved organization yet (updated_at == ""):
	// losslessly upload existing non-default local organization once.
	localOrg := s.loadRoomOrganizationLocked()
	if !config.IsDefaultRoomSidebarOrganization(localOrg) && !s.orgCloudDisabled && postSession.Online {
		s.orgPendingPush = true
		s.startRoomOrgPutLocked(syncGen, connGen)
	}
	s.mu.Unlock()
}

// closeContextLocked returns the store-scoped context cancelled when Close
// begins. Caller must hold s.mu.Lock().
func (s *AppStore) closeContextLocked() context.Context {
	if s.closeCtx == nil {
		s.closeCtx, s.closeCancel = context.WithCancel(context.Background())
	}
	return s.closeCtx
}

// closeContext returns the store-scoped context cancelled when Close begins.
func (s *AppStore) closeContext() context.Context {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.closeContextLocked()
}

// Close disconnects the active session, stops background discovery and push bridge,
// cancels pending sync timers and HTTP requests, steals and flushes any deferred
// post-drain workspace teardowns, pending secret updates, and config preference
// mutations, and waits for in-flight background goroutines to exit cleanly.
//
// Concurrency contract:
//  1. Close intentionally waits for bgWG (bgWG.Wait()) and acquires prefsIOMu
//     via cfg.FlushPrefs() to fence all in-flight background workers and
//     PreferencesBackend writers before returning, guaranteeing no stale write
//     can overwrite disk after shutdown.
//  2. Consequently, PreferencesBackend and SecretsBackend implementations must
//     NOT synchronously block waiting for AppStore.Close() to return from
//     inside a prefs.Set call or a bgWG-owned background goroutine.
//  3. Manual caller-goroutine DrainMessageOutbox still releases
//     closingWorkspaceScopes strictly before invoking drainPendingSecretOps,
//     and Close never blocks on secretsIOMu if an active secret drainer owns
//     flushing queued renewals (secretFlushActive == true).
func (s *AppStore) Close() {
	s.mu.Lock()
	wasClosed := s.closed
	s.closed = true
	cancel := s.closeCancel
	s.pausedTargetOutbox = nil
	s.committedOutboxItems = nil
	s.committedOutboxOrder = nil
	stolenTeardowns := s.pendingPostDrainTeardowns
	s.pendingPostDrainTeardowns = nil
	s.pendingPostDrainPrefsFlush = false
	s.pendingPostDrainNotify = false
	if !wasClosed && s.cfg != nil {
		if active, activeOK := s.cfg.ActiveHost(); activeOK &&
			s.phase != PhaseExpired && s.outboxSessionLocked().Verified &&
			s.identityHostID == active.ID &&
			(s.profileAddedAt.IsZero() || s.profileAddedAt.Equal(active.AddedAt)) {
			hCopy := active
			s.closedWhileVerifiedHost = &hCopy
			s.closedWhileVerifiedConnGen = s.connGen
			s.closedWhileVerifiedGen = s.verifiedLifetimeGen
			s.closedWhileVerifiedKey = s.workspaceKey
			closedTok := s.verifiedProofToken[s.verifiedLifetimeGen]
			if closedTok == "" {
				closedTok = s.persistedSecretForHostLocked(active.ID, active.AddedAt)
			}
			if closedTok == "" && s.client != nil {
				closedTok = s.client.Token()
			}
			s.closedWhileVerifiedToken = closedTok
		}
	}
	s.mu.Unlock()
	s.retractedEmitMu.Lock()
	s.retractedEmitQueue = nil
	s.retractedEmitMu.Unlock()
	if cancel != nil {
		cancel()
	}
	s.StopDiscovery()
	s.StopPushBridge()
	s.closeEdgeStreams()
	s.Disconnect()
	for _, td := range stolenTeardowns {
		_ = s.finishWorkspaceTeardownSync(td)
	}
	s.drainPendingSecretOps()
	s.waitAllClosingWorkspaceScopes()
	s.orgSyncWG.Wait()
	s.bgWG.Wait()
	s.flushPostDrainEffectsForClose()
	s.flushPendingSecretRepairsSync(context.Background())
	if s.cfg != nil {
		_ = s.cfg.FlushPrefs()
	}
}
