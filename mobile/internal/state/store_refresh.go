package state

import (
	"context"
	"errors"
	"strings"
	"sync"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/helpers"
	"github.com/oldwinter/linger/mobile/internal/i18n"
	"github.com/oldwinter/linger/mobile/internal/realtime"
	"github.com/oldwinter/linger/mobile/internal/relaytransport"
)

func (s *AppStore) beginRefreshAttempt(recheck chan struct{}, requireOnline bool) (*api.Client, uint64, uint64, OutboxSession) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.client == nil || s.biometricLocked || (requireOnline && !s.online) || (recheck != nil && (s.rechecking != recheck || !s.online)) {
		return nil, s.connGen, 0, OutboxSession{}
	}
	s.refreshSeq++
	return s.client, s.connGen, s.refreshSeq, s.outboxSessionLocked()
}

func identityDenied(err error) bool {
	if relaytransport.IsPhoneRevokedError(err) {
		return true
	}
	var response *api.APIError
	return errors.Is(err, api.ErrUnauthorized) || errors.As(err, &response) && response.StatusCode == 403
}

func (s *AppStore) revokeRefresh(client *api.Client, gen, seq uint64) {
	var (
		streamCancel context.CancelFunc
		td           workspaceTeardown
	)
	s.mu.Lock()
	if s.client == client && s.connGen == gen && seq >= s.appliedRefreshSeq {
		s.appliedRefreshSeq = seq
		_, td = s.expireWorkspaceDeferredLocked()
		s.sseState = realtime.StateExpired
		streamCancel = s.streamCancel
		s.streamCancel = nil
		s.stream = nil
		s.sseStreamGen++
	}
	s.mu.Unlock()
	_ = s.finishWorkspaceTeardown(td)
	if streamCancel != nil {
		streamCancel()
	}
	s.notifyOrDefer()
}

// supersededRefreshOutcomeLocked classifies an in-flight refresh superseded by
// a newer sequence on the same connection. Caller must hold s.mu (read or write).
//
//   - If the connection/client changed, the workspace is currently unbound or
//     unverified, or the live verified workspace no longer matches the exact
//     pinned (host, scope, tenant, generation) captured before supersession
//     (for example switched to a different account or tenant, started unbound,
//     or advanced to a newer generation), return context.Canceled so callers
//     never report false success or adopt a newer workspace's outbox session.
//   - If a previously paused or verified pinned (host, scope, tenant, generation)
//     is now verified and identical to expectedSession, return (cur, nil) when
//     online so reconnect replay is preserved, or (empty, nil) when offline so
//     offline replay stays suppressed.
func (s *AppStore) supersededRefreshOutcomeLocked(
	ctx context.Context,
	connGen uint64,
	client *api.Client,
	expectedSession OutboxSession,
) (OutboxSession, error) {
	if ctx != nil {
		if err := ctx.Err(); err != nil {
			return OutboxSession{}, err
		}
	}
	if s.connGen != connGen || s.client != client {
		return OutboxSession{}, context.Canceled
	}
	cur := s.outboxSessionLocked()
	if !cur.Verified || cur.Scope == "" || cur.Client != client {
		return OutboxSession{}, context.Canceled
	}
	if expectedSession.hostID == "" ||
		expectedSession.Scope == "" ||
		expectedSession.Generation == 0 ||
		cur.Scope != expectedSession.Scope ||
		cur.TenantID != expectedSession.TenantID ||
		cur.hostID != expectedSession.hostID ||
		cur.Generation != expectedSession.Generation {
		return OutboxSession{}, context.Canceled
	}
	if !cur.Online {
		return OutboxSession{}, nil
	}
	return cur, nil
}

// supersededTransientErrorOutcome checks whether a non-auth, non-cancellation
// network error occurred on a refresh attempt already superseded by a newer
// refresh that verified the exact same pinned online workspace owner. When so,
// it preserves that verified online replay session; otherwise it returns origErr.
func (s *AppStore) supersededTransientErrorOutcome(
	ctx context.Context,
	connGen uint64,
	client *api.Client,
	myRefreshSeq uint64,
	expectedSession OutboxSession,
	origErr error,
) (OutboxSession, error) {
	if identityDenied(origErr) {
		return OutboxSession{}, origErr
	}
	if ctx != nil {
		if err := ctx.Err(); err != nil {
			return OutboxSession{}, err
		}
	}
	if hook := s.testBeforeSupersededErrLock; hook != nil {
		hook()
	}
	s.mu.RLock()
	defer s.mu.RUnlock()
	if ctx != nil {
		if err := ctx.Err(); err != nil {
			return OutboxSession{}, err
		}
	}
	if s.connGen != connGen || s.client != client || myRefreshSeq >= s.appliedRefreshSeq {
		return OutboxSession{}, origErr
	}
	sess, supErr := s.supersededRefreshOutcomeLocked(ctx, connGen, client, expectedSession)
	if supErr != nil || !sess.Verified || !sess.Online {
		return OutboxSession{}, origErr
	}
	return sess, nil
}

func (s *AppStore) preserveUnloadedHelperSlicesLocked(
	tenantID string,
	agentsLoaded, workItemsLoaded bool,
	agents, allAgents *[]api.TenantAgent,
	workItems *[]api.WorkItem,
) {
	if tenantID != s.tenantID {
		return
	}
	if !agentsLoaded {
		*agents = append([]api.TenantAgent(nil), s.agents...)
		*allAgents = append([]api.TenantAgent(nil), s.allHelperAgents...)
	}
	if !workItemsLoaded {
		*workItems = append([]api.WorkItem(nil), s.workItems...)
	}
}

// RefreshActiveHost fetches identity, companion status, rooms, work items,
// routines, pocket notes, documents, computers, and updates SQLite cache.
func (s *AppStore) RefreshActiveHost(ctx context.Context) error {
	_, err := s.refreshHost(ctx, nil, nil, false)
	return err
}

// A reachability check needs only the identity leg. The stream already
// schedules a full catch-up, including the per-room routine refreshes.
func (s *AppStore) refreshHost(ctx context.Context, targets routineRooms, recheck chan struct{}, requireOnline bool) (OutboxSession, error) {
	client, connGen, myRefreshSeq, pinnedSession := s.beginRefreshAttempt(recheck, requireOnline)
	if client == nil {
		return OutboxSession{}, errors.New(i18n.T("state.err.not_connected"))
	}

	me, err := client.GetMe(ctx)
	accountID := strings.TrimSpace(me.Account.ID)
	if err != nil || accountID == "" {
		if err == nil {
			err = api.ErrUnauthorized
		}
		if identityDenied(err) {
			s.revokeRefresh(client, connGen, myRefreshSeq)
			return OutboxSession{}, err
		}
		return s.supersededTransientErrorOutcome(ctx, connGen, client, myRefreshSeq, pinnedSession, err)
	}

	// Check legacy proof resumability outside s.mu so no prefs.Get runs under s.mu.
	s.mu.RLock()
	hPre, okPre := s.cfg.ActiveHost()
	keyPre := s.workspaceKey
	s.mu.RUnlock()
	canResumePre := okPre && s.cfg.CanResumeWorkspace(hPre, keyPre)

	// Revoke a previous binding as soon as the authenticated account
	// changes, including when the following tenant request fails or stalls.
	s.mu.Lock()
	if err := ctx.Err(); err != nil {
		s.mu.Unlock()
		return OutboxSession{}, err
	}
	if s.connGen != connGen || s.client != client {
		s.mu.Unlock()
		return OutboxSession{}, context.Canceled
	}
	if myRefreshSeq < s.appliedRefreshSeq {
		sess, supErr := s.supersededRefreshOutcomeLocked(ctx, connGen, client, pinnedSession)
		s.mu.Unlock()
		return sess, supErr
	}
	accountChanged := false
	var td workspaceTeardown
	if myRefreshSeq < s.observedIdentitySeq {
		if s.observedAccountID != accountID {
			// A newer refresh already observed a different account (even if unchanged
			// from the active binding and even if its subsequent /tenants failed).
			s.mu.Unlock()
			return OutboxSession{}, context.Canceled
		}
	} else {
		h, ok := s.cfg.ActiveHost()
		hasBinding := s.workspaceScope != "" || s.identity != nil || s.cacheStore != nil || (ok && (s.cfg.HasEmbeddedWorkspaceProof(h, s.workspaceKey) || canResumePre))
		lastAccount := s.observedAccountID
		if lastAccount == "" && ok && h.ID == s.identityHostID {
			lastAccount = strings.TrimSpace(h.AccountID)
		}
		identityChanged := lastAccount != "" && lastAccount != accountID
		if identityChanged {
			// Always fence older in-flight refreshes when a newer refresh observes
			// a different identity, even if workspace data was already cleared.
			s.appliedRefreshSeq = myRefreshSeq
		}
		accountChanged = identityChanged && hasBinding
		if accountChanged {
			td = s.clearWorkspaceDeferredLocked()
			if recheck != nil {
				s.rechecking = recheck
			}
		}
		s.observedIdentitySeq = myRefreshSeq
		s.observedAccountID = accountID
	}
	s.mu.Unlock()
	_ = s.finishWorkspaceTeardown(td)
	if accountChanged {
		s.notifyOrDefer()
	}

	tenants, tenantErr := client.ListTenants(ctx)
	if identityDenied(tenantErr) {
		// Loss of tenant access is an authoritative directory update for
		// a previously verified session. It is not proof of a tenantless
		// workspace. Hide its data and leave the original database intact.
		accessErr := tenantErr
		s.mu.Lock()
		if s.connGen != connGen || s.client != client || myRefreshSeq < s.appliedRefreshSeq {
			s.mu.Unlock()
			return OutboxSession{}, context.Canceled
		}
		clearTenant := !errors.Is(tenantErr, api.ErrUnauthorized) && !relaytransport.IsPhoneRevokedError(tenantErr) && s.workspaceScope != ""
		hostID := s.identityHostID
		addedAt := s.profileAddedAt
		key := s.workspaceKey
		// Capture old verified tenant proof BEFORE clearing TenantID so the
		// matched old proof is revoked atomically in RAM alongside identity
		// update (zero prefs I/O under s.mu or config.Store.mu).
		var (
			oldProof    []byte
			shouldClear bool
		)
		if clearTenant && hostID != "" {
			oldProof, shouldClear = s.workspaceProofForExpireLocked(hostID, addedAt, key)
		}
		s.appliedRefreshSeq = myRefreshSeq
		_, td := s.expireWorkspaceDeferredLocked()
		if clearTenant && hostID != "" {
			if shouldClear {
				s.cfg.UpdateActiveHostIdentityAndClearProofInMemory(hostID, me.Account.ID, "", oldProof)
			} else {
				s.cfg.UpdateActiveHostIdentityInMemory(hostID, me.Account.ID, "")
			}
			td.needsPrefsFlush = true
		}
		if relaytransport.IsPhoneRevokedError(tenantErr) {
			s.sseState = realtime.StateExpired
		}
		streamCancel := s.streamCancel
		s.streamCancel = nil
		s.stream = nil
		s.sseStreamGen++
		s.mu.Unlock()
		_ = s.finishWorkspaceTeardown(td)
		if streamCancel != nil {
			streamCancel()
		}
		s.notifyOrDefer()
		return OutboxSession{}, accessErr
	}
	tenantID := ""
	if len(tenants) > 0 {
		tenantID = tenants[0].ID
	} else if len(me.Actors) > 0 {
		tenantID = me.Actors[0].TenantID
	}
	if tenantErr != nil && tenantID == "" && !routineAccessLost(tenantErr) {
		// Without an actor fallback a transient error cannot establish that
		// the previous tenant is gone.
		return s.supersededTransientErrorOutcome(ctx, connGen, client, myRefreshSeq, pinnedSession, tenantErr)
	}

	var compStatus *api.CompanionStatus
	if client.Mode() == api.AuthModeCompanion {
		st, stErr := client.GetCompanionStatus(ctx)
		if identityDenied(stErr) {
			s.revokeRefresh(client, connGen, myRefreshSeq)
			return OutboxSession{}, stErr
		}
		if stErr == nil {
			compStatus = &st
			s.mu.Lock()
			h, ok := s.cfg.ActiveHost()
			if ok && h.DeviceID != "" && st.HostID != "" && h.Mode == config.HostModeCompanion && st.HostID != h.ID && s.connGen == connGen && s.client == client && myRefreshSeq >= s.appliedRefreshSeq {
				s.appliedRefreshSeq = myRefreshSeq
				_, td := s.expireWorkspaceDeferredLocked()
				s.mu.Unlock()
				_ = s.finishWorkspaceTeardown(td)
				s.notifyOrDefer()
				return OutboxSession{}, api.ErrUnauthorized
			}
			s.mu.Unlock()
		}
	}
	s.mu.RLock()
	if err := ctx.Err(); err != nil {
		s.mu.RUnlock()
		return OutboxSession{}, err
	}
	if s.connGen != connGen || s.client != client {
		s.mu.RUnlock()
		return OutboxSession{}, context.Canceled
	}
	if myRefreshSeq < s.appliedRefreshSeq {
		sess, supErr := s.supersededRefreshOutcomeLocked(ctx, connGen, client, pinnedSession)
		s.mu.RUnlock()
		return sess, supErr
	}
	if myRefreshSeq < s.observedIdentitySeq && s.observedAccountID != accountID {
		s.mu.RUnlock()
		return OutboxSession{}, context.Canceled
	}
	beforeBindHook := s.testBeforeBindWorkspace
	s.mu.RUnlock()
	if beforeBindHook != nil {
		beforeBindHook()
	}
	session, superseded, err := s.bindWorkspaceSession(ctx, client, connGen, myRefreshSeq, &me, tenantID, pinnedSession)
	if err != nil || superseded {
		return session, err
	}
	s.mu.RLock()
	afterBindHook := s.testAfterBindWorkspace
	s.mu.RUnlock()
	if afterBindHook != nil {
		afterBindHook()
	}
	if !session.Verified || session.Client != client {
		return OutboxSession{}, context.Canceled
	}
	if recheck != nil {
		return session, nil
	}
	ctx, cancel := session.Bind(ctx)
	defer cancel()
	var rooms []api.RoomListItem
	var activeRuns []api.RoomRunStatus
	var runningTasks []api.TenantRunningTask
	runningRoomSet := map[string]bool{}
	var workItems []api.WorkItem
	var roomsLoaded, directoryComplete, agentsLoaded, workItemsLoaded bool
	var notes []api.PocketNote
	var docs []api.Document
	var computers []api.LocalComputer
	var computersLoaded bool
	var localModels *api.LocalModelsView
	var modelSource *api.ModelSourceView
	var actors []api.Actor
	var agents []api.TenantAgent
	var allAgents []api.TenantAgent
	var avail []api.TenantAgentAvailabilitySnapshot
	var skills []api.SkillManifest
	var needsYouAvailable bool
	var needsYouCounts api.NeedsYouInboxCounts
	var blockedTerminals []api.NeedsYouInboxHerdrTerminalItem
	var snoozedTerminals []api.NeedsYouInboxHerdrTerminalItem
	var waitingWorkItems []api.NeedsYouInboxWorkItemEntry
	var snoozedWorkItems []api.NeedsYouInboxWorkItemEntry
	var needsYouDecisions []PendingDecisionItem
	var snoozedDecisions []PendingDecisionItem
	var studioSnap *api.LiveStudioSnapshotResponse
	var studioSyncedAt time.Time
	var pinnedList *api.PinnedWidgetListResponse
	var pinnedSyncedAt time.Time
	var backendHelpers []helpers.Helper
	var backendHelpersLoaded bool
	var roomActivityLoaded bool
	var activityPreGetSeq uint64
	fetchedRunStatusRooms := make(map[string]bool)
	failedRunStatusRooms := make(map[string]bool)
	roomPreGetSeq := make(map[string]uint64)
	s.mu.RLock()
	pinnedStartGen := s.pinnedWidgetsMutGen
	helperBackend := s.helperBackend
	currentRoomID := strings.TrimSpace(s.roomBodies.current)
	s.mu.RUnlock()

	var revokedMu sync.Mutex
	var revokedErr error
	noteRevoked := func(err error) {
		if !relaytransport.IsPhoneRevokedError(err) {
			return
		}
		revokedMu.Lock()
		if revokedErr == nil {
			revokedErr = err
		}
		revokedMu.Unlock()
	}

	if tenantID != "" {
		const maxRefreshConcurrency = 6
		sem := make(chan struct{}, maxRefreshConcurrency)
		var wg sync.WaitGroup
		runBounded := func(fn func()) {
			wg.Add(1)
			go func() {
				defer wg.Done()
				select {
				case sem <- struct{}{}:
					defer func() { <-sem }()
				case <-ctx.Done():
					return
				}
				fn()
			}()
		}

		runBounded(func() {
			if ny, nyErr := client.GetNeedsYouInbox(ctx, tenantID, true, 100); nyErr == nil {
				needsYouAvailable = true
				needsYouCounts = ny.Counts
				needsYouDecisions, snoozedDecisions = partitionNeedsYouDecisions(ny.Decisions)
				waitingWorkItems, snoozedWorkItems = partitionNeedsYouWorkItems(ny.WaitingWorkItems)
				blockedTerminals, snoozedTerminals = partitionNeedsYouTerminals(ny.HerdrTerminals)
			} else {
				noteRevoked(nyErr)
			}
		})
		runBounded(func() {
			if rp, rErr := client.ListRooms(ctx, tenantID, 50, ""); rErr == nil {
				rooms = rp.Items
				roomsLoaded = true
				directoryComplete = !rp.Page.HasMore && (rp.Page.NextCursor == nil || *rp.Page.NextCursor == "")
			} else if routineAccessLost(rErr) {
				roomsLoaded, directoryComplete = true, true
			} else {
				noteRevoked(rErr)
			}
		})
		runBounded(func() {
			s.mu.RLock()
			activityPreGetSeq = s.nextRunMutationSeq
			s.mu.RUnlock()
			if act, aErr := client.GetRoomActivity(ctx, tenantID); aErr == nil {
				roomActivityLoaded = true
				runningTasks = NormalizeRunningTasks(act.RunningTasks)
				seenRooms := make(map[string]bool, len(act.RunningRoomIDs)+len(act.FailedRoomIDs)+1)
				roomsToFetch := make([]string, 0, len(act.RunningRoomIDs)+len(act.FailedRoomIDs)+1)
				addRoom := func(rid string, isRunning bool) {
					rid = strings.TrimSpace(rid)
					if rid == "" {
						return
					}
					if isRunning {
						runningRoomSet[rid] = true
					}
					if !seenRooms[rid] {
						seenRooms[rid] = true
						roomsToFetch = append(roomsToFetch, rid)
					}
				}
				for _, rid := range act.RunningRoomIDs {
					addRoom(rid, true)
				}
				for _, rid := range act.FailedRoomIDs {
					addRoom(rid, false)
				}
				if currentRoomID != "" {
					addRoom(currentRoomID, false)
				}
				runsByID := make(map[string]api.RoomRunStatus)
				for _, rid := range roomsToFetch {
					s.mu.RLock()
					roomPreGetSeq[rid] = s.nextRunMutationSeq
					s.mu.RUnlock()
					if runs, rsErr := client.ListRoomRunStatuses(ctx, rid); rsErr == nil {
						fetchedRunStatusRooms[rid] = true
						for _, r := range runs {
							if r.RunID != "" {
								if r.RoomID == "" {
									r.RoomID = rid
								}
								runsByID[r.RunID] = r
							}
						}
					} else {
						noteRevoked(rsErr)
						failedRunStatusRooms[rid] = true
					}
				}
				for _, r := range runsByID {
					activeRuns = append(activeRuns, r)
				}
			} else {
				noteRevoked(aErr)
			}
		})
		runBounded(func() {
			if ap, aErr := client.ListActors(ctx, tenantID, 100, ""); aErr == nil {
				actors = ap.Items
			} else {
				noteRevoked(aErr)
			}
		})
		runBounded(func() {
			if ag, aErr := client.ListTenantAgentsFiltered(ctx, tenantID, "all", "", ""); aErr == nil {
				allAgents = ag.Items
				activeOnly := make([]api.TenantAgent, 0, len(ag.Items))
				for _, item := range ag.Items {
					if !strings.EqualFold(strings.TrimSpace(item.Status), "archived") && item.ArchivedAt == nil {
						activeOnly = append(activeOnly, item)
					}
				}
				agents = activeOnly
				agentsLoaded = true
			} else if ag, fallbackErr := client.ListTenantAgents(ctx, tenantID); fallbackErr == nil {
				agents = ag.Items
				allAgents = ag.Items
				agentsLoaded = true
			} else {
				noteRevoked(aErr)
				noteRevoked(fallbackErr)
			}
		})
		runBounded(func() {
			if av, aErr := client.ListTenantAgentAvailability(ctx, tenantID); aErr == nil {
				avail = av
			} else {
				noteRevoked(aErr)
			}
		})
		runBounded(func() {
			if sk, sErr := client.ListSkillManifests(ctx, tenantID); sErr == nil {
				skills = sk.Items
			} else {
				noteRevoked(sErr)
			}
		})
		runBounded(func() {
			if wp, wErr := client.ListWorkItems(ctx, tenantID, "", 50, ""); wErr == nil {
				workItems = wp.Items
				workItemsLoaded = true
			} else {
				noteRevoked(wErr)
			}
		})
		runBounded(func() {
			if np, nErr := client.ListPocketNotes(ctx, tenantID, 14, ""); nErr == nil {
				notes = np.Items
			} else {
				noteRevoked(nErr)
			}
		})
		runBounded(func() {
			if cs, cErr := client.ListLocalComputers(ctx, tenantID); cErr == nil {
				computers = cs
				computersLoaded = true
				if len(cs) > 0 {
					if lm, lmErr := client.GetLocalComputerModels(ctx, tenantID, cs[0].ComputerID); lmErr == nil {
						localModels = &lm
					} else {
						noteRevoked(lmErr)
					}
					if ms, msErr := client.GetLocalComputerModelSource(ctx, tenantID, cs[0].ComputerID); msErr == nil {
						modelSource = &ms
					} else {
						noteRevoked(msErr)
					}
				}
			} else {
				noteRevoked(cErr)
			}
		})
		runBounded(func() {
			if stSnap, stErr := client.GetLiveStudioSnapshot(ctx, tenantID); stErr == nil {
				studioSnap = cloneStudioSnapshot(&stSnap)
				studioSyncedAt = time.Now().UTC()
			} else {
				noteRevoked(stErr)
			}
		})
		runBounded(func() {
			if pwList, pwErr := client.ListPinnedWidgets(ctx, tenantID); pwErr == nil {
				cp := pwList
				pinnedList = &cp
				pinnedSyncedAt = time.Now().UTC()
			} else {
				noteRevoked(pwErr)
			}
		})
		runBounded(func() {
			if dp, dErr := client.ListLibraryDocuments(ctx, 50, ""); dErr == nil {
				docs = dp.Items
			} else {
				noteRevoked(dErr)
			}
		})
		if helperBackend != nil {
			runBounded(func() {
				if hs, supported, hErr := helperBackend.ListHelpers(ctx, client, tenantID); hErr == nil && supported {
					backendHelpers = hs
					backendHelpersLoaded = true
				} else {
					noteRevoked(hErr)
				}
			})
		}
		wg.Wait()
	} else {
		if dp, dErr := client.ListLibraryDocuments(ctx, 50, ""); dErr == nil {
			docs = dp.Items
		} else {
			noteRevoked(dErr)
		}
	}

	if revokedErr != nil {
		s.revokeRefresh(client, connGen, myRefreshSeq)
		return OutboxSession{}, revokedErr
	}

	s.mu.RLock()
	if err := ctx.Err(); err != nil {
		s.mu.RUnlock()
		return OutboxSession{}, err
	}
	if s.connGen != connGen || s.client != client {
		s.mu.RUnlock()
		return OutboxSession{}, context.Canceled
	}
	if myRefreshSeq < s.appliedRefreshSeq {
		sess, supErr := s.supersededRefreshOutcomeLocked(ctx, connGen, client, session)
		s.mu.RUnlock()
		return sess, supErr
	}
	s.mu.RUnlock()

	// Reconcile membership even on directory or unrelated invalidations.

	if err := s.refreshRoutines(ctx, client, tenantID, rooms, targets, directoryComplete); err != nil {
		return s.supersededTransientErrorOutcome(ctx, connGen, client, myRefreshSeq, session, err)
	}

	// Legacy fallback: only scan the first 12 rooms when connected to an older host
	// that does not expose /v0/tenants/{tenantId}/inbox/needs-you.
	scannedMsgs := map[string][]api.Message{}
	if !needsYouAvailable {
		for i, rm := range rooms {
			if i >= 12 {
				break
			}
			if mp, mErr := client.ListMessages(ctx, rm.ID, 30, ""); mErr == nil {
				scannedMsgs[rm.ID] = mp.Items
			}
		}
	}

	s.mu.Lock()
	if err := ctx.Err(); err != nil {
		s.mu.Unlock()
		return OutboxSession{}, err
	}
	if s.connGen != connGen || s.client != client {
		s.mu.Unlock()
		return OutboxSession{}, context.Canceled
	}
	if myRefreshSeq < s.appliedRefreshSeq {
		sess, supErr := s.supersededRefreshOutcomeLocked(ctx, connGen, client, session)
		s.mu.Unlock()
		return sess, supErr
	}
	if s.outboxSessionLocked().Generation != session.Generation {
		s.mu.Unlock()
		return OutboxSession{}, context.Canceled
	}
	s.tenants = tenants
	if !roomsLoaded && tenantID == s.tenantID {
		rooms = append([]api.RoomListItem(nil), s.rooms...)
	}
	sameTenant := tenantID == s.tenantID
	s.preserveUnloadedHelperSlicesLocked(tenantID, agentsLoaded, workItemsLoaded, &agents, &allAgents, &workItems)
	s.tenantID = tenantID
	s.companionStatus = compStatus
	// Clone slices so post-unlock cache upserts cannot race with store mutations,
	// and scrub room LatestMessage previews against tombstones so a withdrawn
	// RAM tail is never reused in Snapshot().Rooms or SQLite rooms.
	type discoveredRoomRetraction struct {
		roomID string
		msgID  string
	}
	var discoveredRetractions []discoveredRoomRetraction
	s.rooms = append([]api.RoomListItem(nil), rooms...)
	for i := range s.rooms {
		rm := &s.rooms[i]
		if rm.LatestMessage == nil {
			continue
		}
		if isRetractedMessageKind(rm.LatestMessage.MessageKind) {
			if mid := strings.TrimSpace(rm.LatestMessage.ID); mid != "" {
				s.recordRetractedIDLocked(rm.ID, mid)
				discoveredRetractions = append(discoveredRetractions, discoveredRoomRetraction{roomID: rm.ID, msgID: mid})
			}
		}
		tombstones := s.retractedSetForRoomLocked(rm.ID)
		if isRetractedMessageKind(rm.LatestMessage.MessageKind) || tombstones[strings.TrimSpace(rm.LatestMessage.ID)] {
			rm.LatestMessage = s.latestCleanRoomMessageSummaryLocked(rm.ID, tombstones)
		}
	}
	if roomActivityLoaded {
		s.mergeHostRefreshRunsLocked(activeRuns, failedRunStatusRooms, roomPreGetSeq, activityPreGetSeq, sameTenant)
		s.runningTasks = runningTasks
		s.runningTasksByRoom = GroupRunningTasksByRoom(runningTasks)
	} else if !sameTenant {
		s.activeRuns = nil
		s.pruneCancelAttemptSeqLocked()
		s.pruneRunMutationSeqLocked()
		s.runningTasks = nil
		s.runningTasksByRoom = nil
	}
	s.actors = actors
	s.agents = agents
	s.allHelperAgents = allAgents
	s.agentAvailability = make(map[string]api.TenantAgentAvailabilitySnapshot, len(avail))
	for _, av := range avail {
		s.agentAvailability[av.ActorID] = av
	}
	s.skillManifests = skills
	s.needsYouAvailable = needsYouAvailable
	s.needsYouCounts = needsYouCounts
	s.blockedTerminals = blockedTerminals
	s.snoozedTerminals = snoozedTerminals
	s.waitingWorkItems = waitingWorkItems
	s.snoozedWorkItems = snoozedWorkItems
	s.needsYouDecisions = needsYouDecisions
	s.snoozedDecisions = snoozedDecisions
	if studioSnap != nil {
		s.studioSnapshot = studioSnap
		s.studioErr = ""
		s.studioLastSyncedAt = studioSyncedAt
	}
	if pinnedList != nil && s.pinnedWidgetsMutGen == pinnedStartGen {
		s.applyPinnedWidgetListLocked(*pinnedList, pinnedSyncedAt)
	}
	s.workItems = append([]api.WorkItem(nil), workItems...)
	s.pocketNotes = append([]api.PocketNote(nil), notes...)
	s.documents = append([]api.Document(nil), docs...)
	if computersLoaded {
		s.computers = computers
		s.computersLoaded = true
	} else if !sameTenant {
		s.computers = nil
		s.computersLoaded = false
	}
	if localModels != nil {
		lmCopy := *localModels
		s.localModels = &lmCopy
	} else {
		s.localModels = nil
	}
	s.modelSource = modelSource
	s.workingRoomIDs = make(map[string]bool)
	for rid := range runningRoomSet {
		// Only fall back to the coarser room-activity flag when run-level statuses
		// were not successfully fetched and merged for that room.
		if !fetchedRunStatusRooms[rid] {
			s.workingRoomIDs[rid] = true
		}
	}
	for _, run := range s.activeRuns {
		if run.Status == "active" && !run.Replied {
			s.workingRoomIDs[run.RoomID] = true
		}
	}
	for roomID, msgs := range scannedMsgs {
		for _, m := range msgs {
			if m.IsRetracted() {
				if mid := strings.TrimSpace(m.ID); mid != "" {
					discoveredRetractions = append(discoveredRetractions, discoveredRoomRetraction{roomID: roomID, msgID: mid})
				}
			}
		}
		// The legacy inbox scan can finish after a newer detail page.
		if roomID != s.roomBodies.current {
			s.roomMessages[roomID] = s.filterMessagesAgainstTombstonesLocked(roomID, msgs)
		}
	}
	s.rebuildPendingDecisionsLocked()
	var freshHelpers []helpers.Helper
	if backendHelpersLoaded {
		s.helpers = cloneHelpers(backendHelpers)
		s.attachRecoveredDraftsLocked()
		freshHelpers = cloneHelpers(s.helpers)
	} else {
		freshHelpers = s.rebuildHelpersFromStateLocked()
	}
	if !s.rttPinned {
		s.rttMs = int(client.LastRTT().Milliseconds())
	}
	s.offlineViewingCache = false
	s.transientError = ""
	cs := s.cacheStore
	s.mu.Unlock()

	if len(discoveredRetractions) > 0 {
		// Execute confirmed refresh retraction cleanup under store-scoped
		// closeContext strictly BEFORE optional room cache/embedder work so
		// caller cancellation inside the embedder can never strand withdrawn
		// messages or drafts in RAM or SQLite.
		scrubSess := session
		if scrubSess.Cache == nil {
			scrubSess.Cache = cs
		}
		scrubCtx := s.closeContext()
		byRoom := make(map[string][]string, len(discoveredRetractions))
		roomOrder := make([]string, 0, len(discoveredRetractions))
		for _, dr := range discoveredRetractions {
			if _, seen := byRoom[dr.roomID]; !seen {
				roomOrder = append(roomOrder, dr.roomID)
			}
			byRoom[dr.roomID] = append(byRoom[dr.roomID], dr.msgID)
		}
		for _, rid := range roomOrder {
			s.applyRetractionsForSession(scrubCtx, scrubSess, rid, byRoom[rid], false)
		}
	}

	if tenantID != "" {
		s.triggerRoomOrgCloudSync(client, connGen, tenantID)
	}

	if cs != nil && ctx.Err() == nil {
		// Re-verify generation before touching SQLite cache so a concurrent
		// Disconnect() cannot race with cache writes or stats updates.
		s.mu.RLock()
		if err := ctx.Err(); err != nil {
			s.mu.RUnlock()
			return OutboxSession{}, err
		}
		sameConn := s.connGen == connGen && s.client == client && s.cacheStore == cs
		superseded := myRefreshSeq < s.appliedRefreshSeq
		var supSession OutboxSession
		var supErr error
		if sameConn && superseded {
			supSession, supErr = s.supersededRefreshOutcomeLocked(ctx, connGen, client, session)
		}
		s.mu.RUnlock()
		if !sameConn {
			return OutboxSession{}, context.Canceled
		}
		if superseded {
			return supSession, supErr
		}
		_ = s.writeRoomsToCache(ctx, session, cs, rooms)
		_ = cs.UpsertWorkItems(ctx, workItems)
		if tenantID != "" {
			_ = cs.UpsertPocketNotes(ctx, tenantID, notes)
			_ = cs.ReplaceHelpers(ctx, tenantID, freshHelpers)
		}
		_ = cs.UpsertDocuments(ctx, docs)
		if localModels != nil {
			_ = cs.SaveLocalModelsSnapshot(ctx, localModels.Computer.ComputerID, *localModels)
		}
		s.cacheStatsMu.Lock()
		if st, err := cs.Stats(ctx); err == nil {
			s.mu.Lock()
			if s.connGen == connGen && s.client == client && s.cacheStore == cs && myRefreshSeq >= s.appliedRefreshSeq && s.outboxSessionLocked().Generation == session.Generation {
				s.cacheStats = st
			}
			s.mu.Unlock()
		}
		s.cacheStatsMu.Unlock()
	}
	// Revalidate supersession and active binding after cache persistence so an
	// unbound reset or owner change during UpsertRooms never returns nil.
	s.mu.RLock()
	if err := ctx.Err(); err != nil {
		s.mu.RUnlock()
		return OutboxSession{}, err
	}
	if s.connGen != connGen || s.client != client {
		s.mu.RUnlock()
		return OutboxSession{}, context.Canceled
	}
	if myRefreshSeq < s.appliedRefreshSeq {
		sess, supErr := s.supersededRefreshOutcomeLocked(ctx, connGen, client, session)
		s.mu.RUnlock()
		return sess, supErr
	}
	cur := s.outboxSessionLocked()
	stillBound := cur.Verified && cur.Scope != "" &&
		cur.Scope == session.Scope &&
		cur.TenantID == session.TenantID &&
		cur.hostID == session.hostID &&
		cur.Generation == session.Generation &&
		cur.Client == client &&
		(cs == nil || s.cacheStore == cs)
	s.mu.RUnlock()
	if !stillBound {
		return OutboxSession{}, context.Canceled
	}
	s.notify()
	return cur, nil
}
