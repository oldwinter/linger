package state

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"
	"sync/atomic"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/cache"
	"github.com/oldwinter/linger/mobile/internal/companion"
	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/deeplink"
	"github.com/oldwinter/linger/mobile/internal/discovery"
	"github.com/oldwinter/linger/mobile/internal/i18n"
	"github.com/oldwinter/linger/mobile/internal/pushbridge"
	"github.com/oldwinter/linger/mobile/internal/realtime"
	"github.com/oldwinter/linger/mobile/internal/relaytransport"
)

var (
	relayPendingResumeInitialBackoff = 1 * time.Second
	relayPendingResumeMaxBackoff     = 5 * time.Second
	relayPendingMaxWait              = 11 * time.Minute
	relayPendingResumeDialTimeout    = 15 * time.Second
)

func isTerminalRelayPendingError(err error) bool {
	if err == nil {
		return false
	}
	var refused *relaytransport.RefusedError
	if errors.As(err, &refused) {
		return true
	}
	if ce, ok := relaytransport.AsCloseError(err); ok {
		return ce.Code == relaytransport.CloseRefused
	}
	return false
}

func relayPendingErrorPhase(err error) ConnectionPhase {
	if relaytransport.IsPhoneRevokedError(err) {
		return PhaseExpired
	}
	return PhaseDisconnected
}

func (s *AppStore) forgetWorkspaceProofForRelayError(hostID string, err error) {
	if relayPendingErrorPhase(err) == PhaseExpired {
		_ = s.cfg.ForgetWorkspaceProof(hostID)
	}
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
	)
	s.mu.Lock()
	if s.connGen != gen {
		// A late revocation invalidates proof and downloads even after Close.
		// Match the exact saved pairing so a replacement stays untouched.
		if s.cfg != nil && hostID != "" && expectedHostPubKey != "" && !expectedAddedAt.IsZero() {
			if saved, ok := s.cfg.Host(hostID); ok &&
				saved.HostPublicKey == expectedHostPubKey &&
				saved.AddedAt.Equal(expectedAddedAt) {
				_ = s.cfg.ForgetWorkspaceProof(hostID)
				activeHost, hasActive := s.cfg.ActiveHost()
				sameActivePairing := hasActive &&
					activeHost.ID == hostID &&
					activeHost.HostPublicKey == expectedHostPubKey &&
					activeHost.AddedAt.Equal(expectedAddedAt) &&
					s.profileAddedAt.Equal(expectedAddedAt) &&
					(s.identityHostID == "" || s.identityHostID == hostID)
				if sameActivePairing && (s.identityHostID == hostID || s.client != nil || s.connectCancel != nil || s.workspaceScope != "") {
					s.invalidateRefreshLocked()
					s.expireWorkspaceLocked()
					s.relayPendingCode = ""
					s.sseState = realtime.StateExpired
					s.transientError = api.PresentError(err)
					streamCancel = s.streamCancel
					s.streamCancel = nil
					s.stream = nil
					shouldNotify = true
				} else {
					_ = s.attachments.removeScope(config.WorkspaceScope(saved, saved.AccountID, saved.TenantID))
				}
			}
		}
		s.mu.Unlock()
		if streamCancel != nil {
			streamCancel()
		}
		if shouldNotify {
			s.notify()
		}
		return
	}
	s.invalidateRefreshLocked()
	s.expireWorkspaceLocked()
	if hostID != "" && s.identityHostID != hostID {
		_ = s.cfg.ForgetWorkspaceProof(hostID)
	}
	s.relayPendingCode = ""
	s.sseState = realtime.StateExpired
	s.transientError = api.PresentError(err)
	streamCancel = s.streamCancel
	s.streamCancel = nil
	s.stream = nil
	s.mu.Unlock()
	if streamCancel != nil {
		streamCancel()
	}
	s.notify()
}

// PairWithRelayURI parses a TeamHub Noise_XK pairing URI (`linger://pair?d=...`
// or `lingerx://pair?d=...`), generates an X25519 phone key pair stored strictly
// in OS keychain/SecretsBackend, completes the Noise_XK pairing handshake, and
// activates the host (waiting asynchronously if desktop confirmation is pending).
func (s *AppStore) PairWithRelayURI(ctx context.Context, rawURI string) (config.HostProfile, error) {
	if ctx.Value(selectionKey{}) == nil {
		ctx = s.beginSelection(ctx)
	}
	payload, err := discovery.ParseRelayPairingURI(rawURI)
	if err != nil {
		s.SetTransientError(api.PresentError(err))
		return config.HostProfile{}, err
	}
	if payload.Expired(time.Now().UTC()) {
		err := &relaytransport.RefusedError{Code: "PAIRING_EXPIRED"}
		s.SetTransientError(api.PresentError(err))
		return config.HostProfile{}, err
	}

	phoneKey, err := relaytransport.GenerateKeyPair()
	if err != nil {
		s.SetTransientError(api.PresentError(err))
		return config.HostProfile{}, err
	}
	hostID := payload.HostID()
	profileID := "relay_" + hostID[:min(len(hostID), 12)]
	relays := payload.RelayURLs()
	primaryRelay := ""
	if len(relays) > 0 {
		primaryRelay = relays[0]
	}

	initialPins, initialStaticKeys, err := payload.ExtractRelaySecurity()
	if err != nil {
		s.SetTransientError(api.PresentError(err))
		return config.HostProfile{}, err
	}

	profile := config.HostProfile{
		ID:                    profileID,
		Name:                  payload.Name,
		Mode:                  config.HostModeRelay,
		RelayURL:              primaryRelay,
		RelayURLs:             relays,
		RelayListKnown:        true,
		RelaySPKIPins:         initialPins,
		RelayStaticPublicKeys: initialStaticKeys,
		LANNoiseURLs:          payload.LAN,
		VPNNoiseURLs:          payload.VPN,
		HostPublicKey:         payload.HostKey,
		RelayHostID:           hostID,
		PreferredRoute:        config.RoutePreferenceAuto,
		// A Relay advertisement never authorizes a push token recipient.
		AddedAt: time.Now().UTC(),
	}

	connCtx, connCancel := context.WithCancel(ctx)
	sessCtx, sessCancel := context.WithCancel(s.closeContext())
	s.mu.RLock()
	valid := s.selectionCurrentLocked(ctx)
	s.mu.RUnlock()
	if !valid {
		connCancel()
		sessCancel()
		return config.HostProfile{}, context.Canceled
	}

	var (
		clientPtr    atomic.Pointer[api.Client]
		committedGen atomic.Uint64
	)
	client, err := api.NewClient(api.ClientConfig{
		RelayURL:              profile.ManualRelayURL,
		RelayURLs:             profile.EffectiveRelayURLs(),
		RelaySPKIPins:         profile.RelaySPKIPins,
		RelayStaticPublicKeys: profile.RelayStaticPublicKeys,
		LANNoiseURLs:          profile.LANNoiseURLs,
		VPNNoiseURLs:          profile.VPNNoiseURLs,
		HostPublicKey:         profile.HostPublicKey,
		PhonePrivateKey:       phoneKey.Private,
		PreferredRoute:        profile.PreferredRoute,
		Mode:                  api.AuthModeRelay,
		OnRouteChanged: func(via, ep string) {
			if g := committedGen.Load(); g != 0 {
				s.handleRouteChanged(g, via, ep)
			}
		},
		OnRouteEvent: func(ev relaytransport.RouteEvent) {
			if g := committedGen.Load(); g != 0 {
				s.handleRouteEvent(g, ev)
			}
		},
		OnRTTUpdated: func(rtt time.Duration) {
			if g := committedGen.Load(); g != 0 {
				s.handleRTTUpdated(g, rtt)
			}
		},
		OnRelayWelcomeSeq: func(w relaytransport.WelcomePayload, installSeq uint64, sec relaytransport.WelcomeSecuritySnapshot) {
			if g := committedGen.Load(); g != 0 {
				_ = s.mergeRelayWelcomeWithSecurity(profileID, g, profile.AddedAt, installSeq, clientPtr.Load(), w, sec)
			}
		},
		OnRelayRevoked: func(err error) {
			if g := committedGen.Load(); g != 0 {
				s.handleRelayRevokedForPairing(profileID, g, profile.HostPublicKey, profile.AddedAt, err)
			}
		},
	})
	if err != nil {
		connCancel()
		sessCancel()
		s.SetTransientError(api.PresentError(err))
		return config.HostProfile{}, err
	}
	clientPtr.Store(client)

	sess, welcome, err := client.PairViaRelay(connCtx, payload.Invite, s.deviceNameForPairing(), relaytransport.DefaultPlatform())
	if err != nil {
		_ = client.Close()
		connCancel()
		sessCancel()
		s.mu.Lock()
		if s.selectionCurrentLocked(ctx) {
			s.transientError = api.PresentError(err)
		}
		s.mu.Unlock()
		s.notify()
		return config.HostProfile{}, err
	}

	// Validate host-advertised relay security batch before mutating profile.
	nodes := relaytransport.AdvertisedRelays(welcome.Relays, welcome.Relay)
	welcomePins, welcomeStaticKeys, secErr := relaytransport.ExtractRelaySecurityBatch(nodes)
	if secErr != nil {
		_ = client.Close()
		connCancel()
		sessCancel()
		s.mu.Lock()
		if s.selectionCurrentLocked(ctx) {
			s.transientError = api.PresentError(secErr)
		}
		s.mu.Unlock()
		s.notify()
		return config.HostProfile{}, secErr
	}

	// Merge host-advertised metadata from welcome.
	if strings.TrimSpace(welcome.Name) != "" {
		profile.Name = strings.TrimSpace(welcome.Name)
	}
	if strings.TrimSpace(welcome.PhoneID) != "" {
		profile.PhoneID = strings.TrimSpace(welcome.PhoneID)
	}
	if len(welcome.LAN) > 0 {
		profile.LANNoiseURLs = append([]string(nil), welcome.LAN...)
	}
	if welcome.VPN != nil {
		profile.VPNNoiseURLs = append([]string(nil), welcome.VPN...)
	}
	profile.SetAdvertisedRelays(welcome.RelayURLs())
	if len(welcomePins) > 0 {
		if profile.RelaySPKIPins == nil {
			profile.RelaySPKIPins = map[string][]string{}
		}
		for key, pins := range welcomePins {
			for existingKey := range profile.RelaySPKIPins {
				if existingKey != key && relaytransport.NormalizeRelayEndpointKey(existingKey) == key {
					delete(profile.RelaySPKIPins, existingKey)
				}
			}
			profile.RelaySPKIPins[key] = append([]string(nil), pins...)
		}
	}
	if len(welcomeStaticKeys) > 0 {
		if profile.RelayStaticPublicKeys == nil {
			profile.RelayStaticPublicKeys = map[string]string{}
		}
		for key, staticKey := range welcomeStaticKeys {
			for existingKey := range profile.RelayStaticPublicKeys {
				if existingKey != key && relaytransport.NormalizeRelayEndpointKey(existingKey) == key {
					delete(profile.RelayStaticPublicKeys, existingKey)
				}
			}
			profile.RelayStaticPublicKeys[key] = staticKey
		}
	}

	pending := sess.Pending()
	pendingCode := sess.ConfirmationCode()

	var (
		myGen             uint64
		orgCancels        []context.CancelFunc
		prevConnectCancel context.CancelFunc
		prevSessionCancel context.CancelFunc
		prevStreamCancel  context.CancelFunc
		prevClient        *api.Client
		prevCache         *cache.Store
		startWaiter       bool
	)
	s.mu.Lock()
	if !s.selectionCurrentLocked(connCtx) {
		s.mu.Unlock()
		_ = client.Close()
		connCancel()
		sessCancel()
		return config.HostProfile{}, context.Canceled
	}
	// Purge any pre-existing owner for profile.ID (active or inactive) BEFORE
	// SavePairing overwrites its AccountID/TenantID, even if SaveNoisePrivateKey fails.
	activeHost, hasActive := s.cfg.ActiveHost()
	prevActiveScope := s.attachmentScopeLocked()
	replaced, hadReplaced := s.cfg.Host(profile.ID)
	replacedScope := config.WorkspaceScope(replaced, replaced.AccountID, replaced.TenantID)
	activeIsReplaced := s.identityHostID == profile.ID || (hasActive && activeHost.ID == profile.ID)
	if prevActiveScope != "" && (activeIsReplaced || prevActiveScope == replacedScope) {
		if purgeErr := s.attachments.purge(prevActiveScope); purgeErr != nil {
			s.mu.Unlock()
			_ = client.Close()
			connCancel()
			sessCancel()
			return config.HostProfile{}, purgeErr
		}
	}
	if hadReplaced && replacedScope != prevActiveScope {
		if purgeErr := s.attachments.removeScope(replacedScope); purgeErr != nil {
			s.mu.Unlock()
			_ = client.Close()
			connCancel()
			sessCancel()
			return config.HostProfile{}, purgeErr
		}
	}
	if saveErr := s.cfg.SavePairing(profile, func() error { return s.cfg.SaveNoisePrivateKey(profile.ID, phoneKey.Private) }); saveErr != nil {
		if active, ok := s.cfg.ActiveHost(); ok && active.ID == profile.ID &&
			(s.client != nil || s.connectCancel != nil) && !s.profileAddedAt.Equal(active.AddedAt) {
			s.disconnectLocked() // consumes s.mu
		} else {
			s.mu.Unlock()
		}
		_ = client.Close()
		connCancel()
		sessCancel()
		s.SetTransientError(api.PresentError(saveErr))
		return config.HostProfile{}, saveErr
	}
	if activeErr := s.cfg.SetActiveHost(profile.ID); activeErr != nil {
		if active, ok := s.cfg.ActiveHost(); ok && active.ID == profile.ID &&
			(s.client != nil || s.connectCancel != nil) && !s.profileAddedAt.Equal(active.AddedAt) {
			s.disconnectLocked() // consumes s.mu
		} else {
			s.mu.Unlock()
		}
		_ = client.Close()
		connCancel()
		sessCancel()
		s.SetTransientError(api.PresentError(activeErr))
		return config.HostProfile{}, activeErr
	}
	s.connGen++
	s.appliedRefreshSeq = 0
	s.observedAccountID = ""
	s.observedIdentitySeq = 0
	myGen = s.connGen
	committedGen.Store(myGen)
	orgCancels = s.resetRoomOrgSyncLocked()
	s.switchWorkspaceLocked(prevActiveScope, "")
	s.workspaceKey = config.BindCredentials("", phoneKey.Private)
	s.identityHostID = ""
	s.profileAddedAt = profile.AddedAt
	prevConnectCancel = s.connectCancel
	s.connectCancel = connCancel
	prevSessionCancel = s.connSessionCancel
	s.connSessionCtx = sessCtx
	s.connSessionCancel = sessCancel
	prevStreamCancel = s.streamCancel
	s.streamCancel = nil
	s.stream = nil
	prevClient = s.client
	s.client = client
	s.lastCommittedRouteSeq = 0
	s.lastWelcomeInstallSeq = 0
	if tr := client.RelayTransport(); tr != nil {
		if _, _, liveSeq := tr.ActiveRouteWithSeq(); liveSeq > s.lastWelcomeInstallSeq {
			s.lastWelcomeInstallSeq = liveSeq
		}
	}
	prevCache = s.cacheStore
	s.cacheStore = nil
	s.pendingRoutines = nil
	s.streamSeen = false
	s.refreshRunning = false
	s.refreshPending = false
	s.phase = PhaseConnecting
	s.sseState = realtime.StateDisconnected
	s.transientError = ""
	s.relayPendingCode = ""
	s.syncClientRouteLocked(client)
	if !s.rttPinned {
		s.rttMs = int(client.LastRTT().Milliseconds())
	}
	if pending {
		s.relayPendingCode = pendingCode
		s.statusMessage = i18n.Tf("connect.relay_pending_code", map[string]any{"code": s.relayPendingCode})
		if sessCtx.Err() == nil {
			s.bgWG.Add(1)
			startWaiter = true
		}
	}
	s.suspendSeq++
	s.mu.Unlock()

	invokeCancelFuncs(orgCancels)
	if prevConnectCancel != nil {
		prevConnectCancel()
	}
	if prevSessionCancel != nil {
		prevSessionCancel()
	}
	if prevStreamCancel != nil {
		prevStreamCancel()
	}
	if prevClient != nil {
		_ = prevClient.Close()
	}
	if prevCache != nil {
		_ = prevCache.Close()
	}
	s.syncSuspendTargets()
	s.notifyHTTPClientReady(client.AuthenticatedHTTPClient())
	s.notify()

	if pending {
		connCancel()
		if startWaiter {
			go func() {
				defer s.bgWG.Done()
				s.waitRelayApproval(sessCtx, myGen, profile.ID, client, sess)
			}()
		}
		return profile, nil
	}

	return profile, s.finishRelayActivation(connCtx, sessCtx, myGen, profile, client)
}

func (s *AppStore) waitRelayApproval(sessCtx context.Context, myGen uint64, hostID string, client *api.Client, sess *relaytransport.Session) {
	waitCtx, waitCancel := context.WithTimeout(sessCtx, relayPendingMaxWait)
	defer waitCancel()

	failPending := func(err error) {
		var streamCancel context.CancelFunc
		s.mu.Lock()
		if s.connGen == myGen {
			s.relayPendingCode = ""
			if relayPendingErrorPhase(err) == PhaseExpired {
				s.invalidateRefreshLocked()
				s.expireWorkspaceLocked()
				if hostID != "" && s.identityHostID != hostID {
					_ = s.cfg.ForgetWorkspaceProof(hostID)
				}
				s.sseState = realtime.StateExpired
				streamCancel = s.streamCancel
				s.streamCancel = nil
				s.stream = nil
			} else {
				// A local approval timeout can leave the Noise transport open.
				s.transientError = api.PresentError(err)
				s.statusMessage = ""
				s.disconnectLocked()
				return
			}
			s.transientError = api.PresentError(err)
			s.statusMessage = ""
		}
		s.mu.Unlock()
		if streamCancel != nil {
			streamCancel()
		}
		s.notify()
	}

	backoff := relayPendingResumeInitialBackoff
	for {
		if err := sess.WaitApproved(waitCtx); err == nil {
			break
		} else {
			if sessCtx.Err() != nil {
				return
			}
			if waitCtx.Err() != nil {
				failPending(&relaytransport.RefusedError{Code: "PAIRING_EXPIRED"})
				return
			}
			if isTerminalRelayPendingError(err) {
				failPending(err)
				return
			}
		}

		// A transient disconnect (Wi-Fi blip, screen lock, NAT/keepalive drop, or
		// transport route switch) does not cancel the pending pairing on TeamHub.
		// Resume with the saved phone key to observe approval, rejection, expiry,
		// or continue waiting with the same confirmation code.
		tr := client.RelayTransport()
		if tr == nil {
			failPending(relaytransport.ErrSessionClosed)
			return
		}
		if live := tr.Session(); live != nil && live != sess {
			sess = live
			if !sess.Pending() {
				break
			}
			if code := sess.ConfirmationCode(); code != "" {
				s.mu.Lock()
				if s.connGen == myGen && s.relayPendingCode != code {
					s.relayPendingCode = code
					s.statusMessage = i18n.Tf("connect.relay_pending_code", map[string]any{"code": code})
				}
				s.mu.Unlock()
				s.notify()
			}
			continue
		}

		timer := time.NewTimer(backoff)
		select {
		case <-waitCtx.Done():
			timer.Stop()
			if sessCtx.Err() != nil {
				return
			}
			failPending(&relaytransport.RefusedError{Code: "PAIRING_EXPIRED"})
			return
		case <-timer.C:
		}
		if backoff < relayPendingResumeMaxBackoff {
			backoff = min(backoff*2, relayPendingResumeMaxBackoff)
		}

		s.mu.RLock()
		stale := s.connGen != myGen || s.client != client
		s.mu.RUnlock()
		if stale {
			return
		}

		dialCtx, dialCancel := context.WithTimeout(waitCtx, relayPendingResumeDialTimeout)
		resumed, dialErr := tr.EnsureConnected(dialCtx)
		dialCancel()
		if dialErr != nil {
			if sessCtx.Err() != nil {
				return
			}
			if waitCtx.Err() != nil {
				failPending(&relaytransport.RefusedError{Code: "PAIRING_EXPIRED"})
				return
			}
			if isTerminalRelayPendingError(dialErr) {
				failPending(dialErr)
				return
			}
			continue
		}
		sess = resumed
		backoff = relayPendingResumeInitialBackoff
		if !sess.Pending() {
			break
		}
		if code := sess.ConfirmationCode(); code != "" {
			s.mu.Lock()
			if s.connGen == myGen {
				s.relayPendingCode = code
				s.syncClientRouteLocked(client)
				s.statusMessage = i18n.Tf("connect.relay_pending_code", map[string]any{"code": code})
			}
			s.mu.Unlock()
			s.notify()
		}
	}

	s.mu.RLock()
	stale := s.connGen != myGen || s.client != client
	s.mu.RUnlock()
	if stale {
		return
	}
	profile, ok := s.cfg.Host(hostID)
	if !ok {
		return
	}
	s.activateApprovedRelayHost(sessCtx, myGen, profile, client)
}

func (s *AppStore) activateApprovedRelayHost(sessCtx context.Context, myGen uint64, profile config.HostProfile, client *api.Client) {
	profile.LastRTTMs = int(client.LastRTT().Milliseconds())

	s.mu.Lock()
	if !s.currentConnectionLocked(myGen, profile, client) {
		s.mu.Unlock()
		return
	}
	_ = s.cfg.RecordHostConnection(profile.ID, profile.LastRTTMs)
	s.identityHostID = profile.ID
	s.phase = PhaseConnected
	s.offlineViewingCache = false
	s.relayPendingCode = ""
	s.syncClientRouteLocked(client)
	if !s.rttPinned {
		s.rttMs = profile.LastRTTMs
	}
	s.transientError = ""
	s.statusMessage = i18n.Tf("state.toast.connected_to", map[string]any{"name": profile.Name})
	s.beginBackgroundDrainLocked()
	s.mu.Unlock()
	s.notify()

	// Hydrate workspace asynchronously after the atomic Connected transition so
	// mobile UIs leave the confirmation screen immediately and never drop the
	// transition on an intermediate RefreshActiveHost notification.
	s.bgWG.Go(func() {
		ended := false
		finishDrain := func() {
			if !ended {
				ended = true
				s.endBackgroundDrain()
			}
		}
		defer finishDrain()
		bgCtx, prof := sessCtx, profile
		if err := s.RefreshActiveHost(bgCtx); err != nil {
			if bgCtx.Err() != nil {
				return
			}
			if identityDenied(err) {
				s.handleRelayRefreshDenial(myGen, client, err)
			} else if s.markInitialRefreshRetry(myGen, prof, client, err) {
				s.notify()
			}
			return
		}
		if !s.recordRefreshedConnection(bgCtx, myGen, prof, client) {
			return
		}
		s.drainOutboxes(bgCtx)
		finishDrain()
		if prof.PushEnabled {
			_, _ = s.SyncPushGrant(bgCtx)
		}
	})

	s.startRealtime(client, myGen)
}

func (s *AppStore) finishRelayActivation(reqCtx, sessCtx context.Context, myGen uint64, profile config.HostProfile, client *api.Client) error {
	s.mu.Lock()
	if !s.currentConnectionLocked(myGen, profile, client) {
		s.mu.Unlock()
		return context.Canceled
	}
	s.identityHostID = profile.ID
	s.mu.Unlock()
	if err := s.RefreshActiveHost(reqCtx); err != nil {
		if identityDenied(err) {
			s.handleRelayRefreshDenial(myGen, client, err)
		} else if s.markInitialRefreshRetry(myGen, profile, client, err) {
			s.startRealtime(client, myGen)
			s.notify()
		}
		return err
	}
	profile.LastRTTMs = int(client.LastRTT().Milliseconds())
	s.mu.Lock()
	if !s.currentConnectionLocked(myGen, profile, client) {
		s.mu.Unlock()
		return context.Canceled
	}
	_ = s.cfg.RecordHostConnection(profile.ID, profile.LastRTTMs)
	s.phase = PhaseConnected
	s.offlineViewingCache = false
	s.relayPendingCode = ""
	s.syncClientRouteLocked(client)
	if !s.rttPinned {
		s.rttMs = profile.LastRTTMs
	}
	s.transientError = ""
	s.statusMessage = i18n.Tf("state.toast.connected_to", map[string]any{"name": profile.Name})
	s.beginBackgroundDrainLocked()
	s.mu.Unlock()
	s.startRealtime(client, myGen)
	s.bgWG.Go(func() {
		defer s.endBackgroundDrain()
		s.drainOutboxes(sessCtx)
	})
	if profile.PushEnabled {
		s.bgWG.Go(func() {
			_, _ = s.SyncPushGrant(sessCtx)
		})
	}
	s.notify()
	return nil
}

// RefreshActiveHost can mark the workspace expired before returning the
// denial. Still deliver its error for the same client, without enabling retry.
func (s *AppStore) handleRelayRefreshDenial(gen uint64, client *api.Client, err error) {
	s.mu.Lock()
	if s.connGen != gen || s.client != client {
		s.mu.Unlock()
		return
	}
	streamCancel := s.setRelayRefreshFailureLocked(err)
	s.mu.Unlock()
	if streamCancel != nil {
		streamCancel()
	}
	s.notify()
}

// setRelayRefreshFailureLocked handles an authoritative access denial.
// Transient failures use markInitialRefreshRetry with the original pairing.
func (s *AppStore) setRelayRefreshFailureLocked(err error) context.CancelFunc {
	s.invalidateRefreshLocked()
	s.expireWorkspaceLocked()
	s.sseState = realtime.StateExpired
	streamCancel := s.streamCancel
	s.streamCancel = nil
	s.stream = nil
	s.transientError = api.PresentError(err)
	return streamCancel
}

func (s *AppStore) handleRouteChanged(myGen uint64, via, endpoint string) {
	s.mu.Lock()
	if s.connGen != myGen || s.phase == PhaseExpired {
		s.mu.Unlock()
		return
	}
	if s.client != nil {
		snap := s.client.RouteStateSnapshot()
		if !s.applyClientRouteSnapshotLocked(snap) {
			s.mu.Unlock()
			return
		}
	} else {
		s.activeVia = via
		if endpoint != "" {
			s.activeEndpoint = endpoint
		}
	}
	s.mu.Unlock()
	s.notify()
}

func (s *AppStore) handleRouteEvent(myGen uint64, ev relaytransport.RouteEvent) {
	s.mu.Lock()
	if s.connGen != myGen || s.phase == PhaseExpired || (ev.Reason == "try_lan_upgrade" && s.suspended) {
		s.mu.Unlock()
		return
	}
	cb := s.onRouteEvent
	emit := true
	if s.client != nil {
		snap := s.client.RouteStateSnapshot()
		applied := s.applyClientRouteSnapshotLocked(snap)
		// Suppress stale callbacks whose target tier no longer matches the
		// client's live route (e.g. concurrent fallback moved off LAN).
		if !applied || (ev.ToTier != "" && snap.Tier != "" && ev.ToTier != snap.Tier) {
			emit = false
		}
	}
	s.mu.Unlock()
	if emit && cb != nil {
		cb(ev)
	}
	s.notify()
}

func (s *AppStore) handleRTTUpdated(myGen uint64, rtt time.Duration) {
	s.mu.Lock()
	if s.connGen != myGen || s.phase == PhaseExpired {
		s.mu.Unlock()
		return
	}
	rttMs := int(rtt.Milliseconds())
	if !s.rttPinned {
		s.rttMs = rttMs
	}
	s.routeDiag.RTTMs = rtt.Milliseconds()
	s.routeDiag.UpdatedAt = time.Now().UTC()
	s.mu.Unlock()
	s.notify()
}

func mergeCumulativeWelcomePins(base, overlay map[string][]string) map[string][]string {
	if len(base) == 0 {
		return overlay
	}
	out := make(map[string][]string, len(base)+len(overlay))
	for k, pins := range base {
		out[k] = append([]string(nil), pins...)
	}
	for k, pins := range overlay {
		out[k] = append([]string(nil), pins...)
	}
	return out
}

func mergeCumulativeWelcomeKeys(base, overlay map[string]string) map[string]string {
	if len(base) == 0 {
		return overlay
	}
	out := make(map[string]string, len(base)+len(overlay))
	for k, v := range base {
		out[k] = v
	}
	for k, v := range overlay {
		out[k] = v
	}
	return out
}

func (s *AppStore) mergeRelayWelcome(hostID string, connGen uint64, addedAt time.Time, w relaytransport.WelcomePayload) error {
	return s.mergeRelayWelcomeWithSecurity(hostID, connGen, addedAt, 0, nil, w, relaytransport.WelcomeSecuritySnapshot{})
}

func (s *AppStore) mergeRelayWelcomeWithSeq(
	hostID string,
	connGen uint64,
	addedAt time.Time,
	installSeq uint64,
	client *api.Client,
	w relaytransport.WelcomePayload,
) error {
	return s.mergeRelayWelcomeWithSecurity(hostID, connGen, addedAt, installSeq, client, w, relaytransport.WelcomeSecuritySnapshot{})
}

func (s *AppStore) mergeRelayWelcomeWithSecurity(
	hostID string,
	connGen uint64,
	addedAt time.Time,
	installSeq uint64,
	client *api.Client,
	w relaytransport.WelcomePayload,
	cumSec relaytransport.WelcomeSecuritySnapshot,
) error {
	nodes := relaytransport.AdvertisedRelays(w.Relays, w.Relay)
	relayPins, relayStaticKeys, secErr := relaytransport.ExtractRelaySecurityBatch(nodes)
	mergedPins := mergeCumulativeWelcomePins(cumSec.SPKIPins, relayPins)
	mergedKeys := mergeCumulativeWelcomeKeys(cumSec.StaticPublicKeys, relayStaticKeys)

	isSupersededByLiveLocked := func() bool {
		if installSeq == 0 {
			return false
		}
		if installSeq <= s.lastWelcomeInstallSeq {
			return true
		}
		liveClient := client
		if liveClient == nil {
			liveClient = s.client
		}
		if liveClient != nil {
			if tr := liveClient.RelayTransport(); tr != nil {
				_, _, liveSeq := tr.ActiveRouteWithSeq()
				if liveSeq > installSeq {
					return true
				}
			}
		}
		return false
	}

	s.welcomePersistMu.Lock()
	s.mu.Lock()
	if s.connGen != connGen || s.phase == PhaseExpired {
		s.mu.Unlock()
		s.welcomePersistMu.Unlock()
		return nil
	}
	if isSupersededByLiveLocked() {
		s.mu.Unlock()
		s.welcomePersistMu.Unlock()
		return nil
	}
	if s.identityHostID != "" && s.identityHostID != hostID {
		s.mu.Unlock()
		s.welcomePersistMu.Unlock()
		return nil
	}
	active, activeOK := s.cfg.ActiveHost()
	if !activeOK || active.ID != hostID {
		s.mu.Unlock()
		s.welcomePersistMu.Unlock()
		return nil
	}
	prof, ok := s.cfg.Host(hostID)
	if !ok {
		s.mu.Unlock()
		s.welcomePersistMu.Unlock()
		return nil
	}
	if !addedAt.IsZero() && !prof.AddedAt.Equal(addedAt) {
		s.mu.Unlock()
		s.welcomePersistMu.Unlock()
		return nil
	}
	if !s.profileAddedAt.IsZero() && !s.profileAddedAt.Equal(prof.AddedAt) {
		s.mu.Unlock()
		s.welcomePersistMu.Unlock()
		return nil
	}
	if secErr != nil {
		s.transientError = api.PresentError(secErr)
		s.mu.Unlock()
		s.welcomePersistMu.Unlock()
		s.notify()
		return secErr
	}
	rebindProof := strings.TrimSpace(w.PhoneID) != "" &&
		strings.TrimSpace(w.PhoneID) != prof.PhoneID &&
		s.outboxSessionLocked().Verified &&
		s.workspaceKey != (config.CredentialBinding{})
	_, err := s.cfg.ApplyHostRelayWelcomeUpdate(hostID, config.HostRelayWelcomeUpdate{
		LANNoiseURLs:          w.LAN,
		RelayURLs:             w.RelayURLs(),
		VPNNoiseURLs:          w.VPN,
		PhoneID:               w.PhoneID,
		RelaySPKIPins:         mergedPins,
		RelayStaticPublicKeys: mergedKeys,
		RebindWorkspaceProof:  rebindProof,
		WorkspaceKey:          s.workspaceKey,
	})
	if err != nil {
		if isSupersededByLiveLocked() {
			s.mu.Unlock()
			s.welcomePersistMu.Unlock()
			return nil
		}
		s.transientError = api.PresentError(err)
		s.mu.Unlock()
		s.welcomePersistMu.Unlock()
		s.notify()
		return err
	}
	if installSeq > s.lastWelcomeInstallSeq {
		s.lastWelcomeInstallSeq = installSeq
	}
	s.mu.Unlock()
	s.welcomePersistMu.Unlock()
	return nil
}

// UpdateSavedHostRelay applies a partial form and ensures a Noise phone key when needed.
func (s *AppStore) UpdateSavedHostRelay(hostID string, update config.HostRelayUpdate) error {
	if update.RelayURL != nil {
		if url := strings.TrimRight(strings.TrimSpace(*update.RelayURL), "/"); url != "" {
			if err := discovery.ValidateRelayURL(url); err != nil {
				s.SetTransientError(api.PresentError(err))
				return err
			}
		}
	}
	// Route configuration belongs to the connection even while /me is pending.
	s.mu.Lock()
	before, exists := s.cfg.Host(hostID)
	if !exists {
		s.mu.Unlock()
		return errors.New(i18n.T("state.err.host_not_found"))
	}
	ok, err := s.cfg.UpdateHostRelayConfig(hostID, update)
	if err != nil || !ok {
		s.mu.Unlock()
		if err == nil {
			return errors.New(i18n.T("state.err.host_not_found"))
		}
		s.SetTransientError(api.PresentError(err))
		return err
	}
	s.transientError = ""
	s.statusMessage = i18n.T("state.toast.host_updated")
	if after, ok := s.cfg.Host(hostID); ok && before.Mode == config.HostModeRelay && before.HostPublicKey != after.HostPublicKey {
		_ = s.attachments.removeScope(config.WorkspaceScope(before, before.AccountID, before.TenantID))
	}
	h, active := s.cfg.ActiveHost()
	// A pending connection belongs to this profile even before identityHostID is set.
	pending := s.identityHostID == "" && (s.client != nil || s.connectCancel != nil)
	if !active || h.ID != hostID || !s.profileAddedAt.Equal(before.AddedAt) || (!pending && s.identityHostID != hostID) {
		s.mu.Unlock()
		s.notify()
		return nil
	}
	client, gen := s.client, s.connGen
	routingChanged := before.ManualRelayURL != h.ManualRelayURL ||
		!slices.Equal(before.EffectiveRelayURLs(), h.EffectiveRelayURLs()) ||
		before.EffectivePreferredRoute() != h.EffectivePreferredRoute()
	if before.HostPublicKey != h.HostPublicKey || (client == nil && routingChanged) {
		// Never let an old client verify a different computer, or a pending
		// probe install a client for a withdrawn route.
		s.selection++
		s.disconnectLocked() // consumes s.mu, cancels even a pending connect
		return nil
	}
	prefSeqBefore := s.preferredRouteSaveSeqByHost[hostID]
	if update.PreferredRoute != nil {
		s.bumpPreferredRouteSaveSeqLocked(hostID)
		if client != nil {
			client.SetPreferredRoute(h.EffectivePreferredRoute())
			s.syncPreferredRouteLocked(client)
		}
	}
	afterWithdrawHook := s.testAfterRelayWithdraw
	s.mu.Unlock()
	if client != nil {
		withdrew := update.RelayURL != nil && client.SetRelayRoutes(h.ManualRelayURL, h.EffectiveRelayURLs())
		if withdrew {
			if afterWithdrawHook != nil {
				afterWithdrawHook()
			}
			// Closing a cached Noise session only clears route state when Relay was the
			// active route; if a direct route (LAN/Tailscale/VPN) is still active, preserve
			// and monotonically sync that direct route instead of blanking committed fields.
			s.mu.Lock()
			if s.connGen == gen && s.client == client {
				snap := client.RouteStateSnapshot()
				if client.RelayTransport().Session() == nil {
					if !snap.RelayEncrypted && snap.Tier != "" && snap.Tier != relaytransport.RouteRelay {
						s.applyClientRouteSnapshotLocked(snap)
					} else {
						s.activeVia, s.activeEndpoint, s.activeRouteTier = "", "", ""
						s.relayEncrypted = false
						s.routeDiag = relaytransport.RouteDiagnostics{}
						if s.preferredRouteSaveSeqByHost[hostID] > prefSeqBefore {
							curPref := snap.Diag.PreferredRoute
							if curPref == "" && s.cfg != nil {
								if ah, ok := s.cfg.ActiveHost(); ok &&
									ah.ID == hostID &&
									(s.identityHostID == "" || ah.ID == s.identityHostID) &&
									(s.profileAddedAt.IsZero() || s.profileAddedAt.Equal(ah.AddedAt)) {
									curPref = ah.EffectivePreferredRoute()
								}
							}
							if curPref != "" {
								s.routeDiag.PreferredRoute = relaytransport.NormalizePreferredRoute(curPref)
							}
						}
						if snap.Seq > s.lastCommittedRouteSeq {
							s.lastCommittedRouteSeq = snap.Seq
						}
					}
				} else if update.PreferredRoute != nil {
					s.syncPreferredRouteLocked(client)
				}
			}
			s.mu.Unlock()
		}
	}
	s.notify()
	return nil
}

func (s *AppStore) bumpPreferredRouteSaveSeqLocked(hostID string) {
	if hostID == "" {
		return
	}
	if s.preferredRouteSaveSeqByHost == nil {
		s.preferredRouteSaveSeqByHost = make(map[string]uint64)
	}
	s.preferredRouteSaveSeqByHost[hostID]++
}

func (s *AppStore) syncPreferredRouteLocked(client *api.Client) {
	snap := client.RouteStateSnapshot()
	if snap.Diag.ActiveTier != "" {
		s.applyClientRouteSnapshotLocked(snap)
		return
	}
	// Never overwrite with a stale local pref captured before an async probe:
	// always read the current authoritative preference from the live client
	// snapshot (falling back to the saved active host profile if empty).
	curPref := snap.Diag.PreferredRoute
	if curPref == "" && s.cfg != nil {
		if ah, ok := s.cfg.ActiveHost(); ok &&
			(s.identityHostID == "" || ah.ID == s.identityHostID) &&
			(s.profileAddedAt.IsZero() || s.profileAddedAt.Equal(ah.AddedAt)) {
			curPref = ah.EffectivePreferredRoute()
		}
	}
	if curPref != "" && (snap.Seq == 0 || snap.Seq >= s.lastCommittedRouteSeq) {
		s.routeDiag.PreferredRoute = relaytransport.NormalizePreferredRoute(curPref)
	}
	if snap.Seq > s.lastCommittedRouteSeq {
		s.lastCommittedRouteSeq = snap.Seq
	}
}

// SetHostPreferredRoute changes the 3-tier route preference ("auto", "lan",
// "tailscale", or "relay") for hostID and re-probes if it is the active host.
func (s *AppStore) SetHostPreferredRoute(ctx context.Context, hostID, route string) error {
	pref := config.NormalizeRoutePreference(route)

	var (
		probeClient *api.Client
		session     OutboxSession
		ah          config.HostProfile
		shouldProbe bool
	)
	s.mu.Lock()
	if _, ok := s.cfg.Host(hostID); !ok {
		s.mu.Unlock()
		return errors.New(i18n.T("state.err.host_not_found"))
	}
	if _, err := s.cfg.UpdateHostRoutePreference(hostID, pref); err != nil {
		s.mu.Unlock()
		s.SetTransientError(api.PresentError(err))
		return err
	}
	s.bumpPreferredRouteSaveSeqLocked(hostID)
	session = sessionFor(ctx, s.outboxSessionLocked())
	hasActive := false
	if s.cfg != nil {
		if h, ok := s.cfg.ActiveHost(); ok &&
			(s.identityHostID == "" || h.ID == s.identityHostID) &&
			(s.profileAddedAt.IsZero() || s.profileAddedAt.Equal(h.AddedAt)) {
			ah, hasActive = h, true
		}
	}
	if hasActive && ah.ID == hostID && s.client != nil && s.phase != PhaseExpired {
		// Persist + publish PreferredRoute atomically under s.mu -> c.mu -> tr.mu
		// so concurrent saves can never invert; network probes run strictly outside locks.
		s.client.SetPreferredRoute(ah.EffectivePreferredRoute())
		s.syncPreferredRouteLocked(s.client)
		if s.online && session.Client != nil && session.Client == s.client {
			probeClient = s.client
			shouldProbe = true
		} else {
			s.transientError = ""
		}
	} else {
		s.transientError = ""
	}
	s.mu.Unlock()

	if !shouldProbe {
		s.notify()
		return nil
	}

	probeCtx, release := session.Bind(ctx)
	defer release()
	res, err := probeClient.ProbeAndSelectEndpoint(probeCtx, discovery.DefaultLANProbeTimeout)
	if err != nil {
		if relaytransport.IsPhoneRevokedError(err) {
			s.handleRelayRevokedForPairing(hostID, session.connGen, ah.HostPublicKey, ah.AddedAt, err)
			return err
		}
		s.mu.Lock()
		matchedConn := s.connGen == session.connGen && s.client == probeClient
		if matchedConn {
			s.syncPreferredRouteLocked(probeClient)
		}
		matchedSession := s.sameWorkspaceSessionLocked(session)
		if matchedSession {
			s.transientError = ""
		}
		s.mu.Unlock()
		if matchedConn || matchedSession {
			s.notify()
		}
		return nil
	}
	s.mu.Lock()
	if !s.sameWorkspaceSessionLocked(session) {
		s.mu.Unlock()
		return context.Canceled
	}
	s.syncPreferredRouteLocked(probeClient)
	if !s.rttPinned {
		s.rttMs = int(res.RTT.Milliseconds())
	}
	s.transientError = ""
	s.mu.Unlock()
	s.notify()
	return nil
}

// TryLANUpgrade probes in the background whether Tier-1 LAN is reachable again
// when the active host is currently failing over on Tailscale or Relay in Auto
// mode. It leaves the active session untouched if LAN is still unreachable and
// reports whether an upgrade occurred.
func (s *AppStore) TryLANUpgrade(ctx context.Context) bool {
	return s.tryLANUpgrade(ctx, 0)
}

func (s *AppStore) tryLANUpgrade(ctx context.Context, expectedEpoch uint64) bool {
	s.mu.RLock()
	awaitingApproval := s.relayPendingCode != ""
	locked := s.biometricLocked
	suspended := s.suspended
	expired := s.phase == PhaseExpired
	connGen := s.connGen
	hostID := s.identityHostID
	curEpoch := s.resumeEpoch
	// Transport selection must remain available for identity revalidation.
	client := s.client
	ah, ok := s.cfg.ActiveHost()
	if ok && hostID != "" && ah.ID != hostID {
		ok = false
	}
	s.mu.RUnlock()
	if expectedEpoch != 0 && curEpoch != expectedEpoch {
		return false
	}
	targetEpoch := expectedEpoch
	if targetEpoch == 0 {
		targetEpoch = curEpoch
	}
	if awaitingApproval || locked || suspended || expired {
		return false
	}
	if !ok || ah.EffectivePreferredRoute() != config.RoutePreferenceAuto {
		return false
	}
	if client == nil || ctx.Err() != nil {
		return false
	}
	if client.ActiveRouteTier() == relaytransport.RouteLAN {
		s.mu.RLock()
		committedTier := s.activeRouteTier
		s.mu.RUnlock()
		if committedTier == relaytransport.RouteLAN {
			return false
		}
		canReconcile := func() bool {
			return ctx.Err() == nil &&
				!s.suspendedAtomic.Load() &&
				s.resumeEpochAtomic.Load() == targetEpoch
		}
		return s.publishUpgradedRoute(connGen, targetEpoch, client, ctx, ctx, canReconcile)
	}
	probeCtx, cancel := context.WithTimeout(ctx, 2500*time.Millisecond)
	defer cancel()
	canInstall := func() bool {
		return probeCtx.Err() == nil &&
			!s.suspendedAtomic.Load() &&
			s.resumeEpochAtomic.Load() == targetEpoch
	}
	upgraded, _, _, err := client.TryLANUpgradeFenced(probeCtx, canInstall)
	if err != nil {
		if relaytransport.IsPhoneRevokedError(err) {
			s.handleRelayRevokedForPairing(ah.ID, connGen, ah.HostPublicKey, ah.AddedAt, err)
		}
		return false
	}
	if !upgraded {
		return false
	}
	return s.publishUpgradedRoute(connGen, targetEpoch, client, ctx, probeCtx, canInstall)
}

// publishUpgradedRoute commits a fenced LAN upgrade into AppStore strictly under
// s.mu checking !s.suspended, originating resumeEpoch, and live canInstall, then
// reading client.RouteStateSnapshot() ONCE inside s.mu so a concurrent reprobe or
// failover off LAN can never commit stale LAN diagnostics or emit a to=lan event.
func (s *AppStore) publishUpgradedRoute(
	connGen, targetEpoch uint64,
	client *api.Client,
	ctx, probeCtx context.Context,
	canInstall func() bool,
) bool {
	s.mu.RLock()
	hook := s.testBeforeLANRoutePublish
	s.mu.RUnlock()
	if hook != nil {
		hook()
	}
	s.mu.Lock()
	if s.connGen != connGen || s.client != client || s.phase == PhaseExpired ||
		s.relayPendingCode != "" || s.biometricLocked || s.suspended || s.resumeEpoch != targetEpoch ||
		ctx.Err() != nil || probeCtx.Err() != nil ||
		(canInstall != nil && !canInstall()) {
		s.mu.Unlock()
		return false
	}
	snap := client.RouteStateSnapshot()
	if snap.Tier != relaytransport.RouteLAN {
		// Client already fell back from LAN before we acquired s.mu: align
		// committed route/diagnostics monotonically if newer, and emit ZERO
		// stale to=lan callbacks.
		if snap.Seq > s.lastCommittedRouteSeq && s.applyClientRouteSnapshotLocked(snap) {
			s.mu.Unlock()
			s.notify()
			return false
		}
		s.mu.Unlock()
		return false
	}
	if snap.Seq > 0 && snap.Seq < s.lastCommittedRouteSeq {
		s.mu.Unlock()
		return false
	}
	if s.activeRouteTier == relaytransport.RouteLAN && snap.Seq <= s.lastCommittedRouteSeq {
		s.mu.Unlock()
		return false
	}
	s.applyClientRouteSnapshotLocked(snap)
	var emitEv *relaytransport.RouteEvent
	if snap.Diag.LastTransition != nil && snap.Diag.LastTransition.ToTier == relaytransport.RouteLAN {
		evCopy := *snap.Diag.LastTransition
		emitEv = &evCopy
	}
	cb := s.onRouteEvent
	s.mu.Unlock()
	if cb != nil && emitEv != nil {
		cb(*emitEv)
	}
	s.notify()
	return true
}

// FetchCompanionCloudStatus reads the signed-in Human's read-only LingerX
// Companion sync, cloud snapshots, Relay posture, and entitlement summary from
// TeamHub (`/v0/tenants/:tenantId/companion/status`) and caches it in state.
func (s *AppStore) FetchCompanionCloudStatus(ctx context.Context) (companion.ReadOnlySummary, error) {
	session := s.SessionFor(ctx)
	client := session.Client
	if client == nil || session.Scope == "" {
		return companion.ReadOnlySummary{}, errors.New("state: not connected")
	}
	tenantID := strings.TrimSpace(session.TenantID)
	if tenantID == "" {
		return companion.ReadOnlySummary{}, errors.New("state: active tenant ID is unavailable")
	}
	ctx, release := session.Bind(ctx)
	defer release()
	summary, err := client.GetCompanionCloudStatus(ctx, tenantID)
	if err != nil {
		return companion.ReadOnlySummary{}, err
	}
	s.mu.Lock()
	if !s.sameWorkspaceSessionLocked(session) {
		s.mu.Unlock()
		return companion.ReadOnlySummary{}, context.Canceled
	}
	cp := cloneCompanionReadOnlySummary(summary)
	s.companionCloudStatus = &cp
	s.mu.Unlock()
	s.notify()
	return summary, nil
}

func cloneRouteDiagnostics(d relaytransport.RouteDiagnostics) relaytransport.RouteDiagnostics {
	if d.LastTransition != nil {
		ev := *d.LastTransition
		d.LastTransition = &ev
	}
	return d
}

func cloneCompanionReadOnlySummary(src companion.ReadOnlySummary) companion.ReadOnlySummary {
	if src.Features != nil {
		src.Features = append([]string(nil), src.Features...)
	}
	if src.LANAddresses != nil {
		src.LANAddresses = append([]string(nil), src.LANAddresses...)
	}
	if src.TailscaleAddresses != nil {
		src.TailscaleAddresses = append([]string(nil), src.TailscaleAddresses...)
	}
	if src.VPNAddresses != nil {
		src.VPNAddresses = append([]string(nil), src.VPNAddresses...)
	}
	if src.ManualVirtualNetHosts != nil {
		src.ManualVirtualNetHosts = append([]string(nil), src.ManualVirtualNetHosts...)
	}
	if src.ExpiresAt != nil {
		t := *src.ExpiresAt
		src.ExpiresAt = &t
	}
	if src.GraceUntil != nil {
		t := *src.GraceUntil
		src.GraceUntil = &t
	}
	if src.LastSyncedAt != nil {
		t := *src.LastSyncedAt
		src.LastSyncedAt = &t
	}
	if src.LatestSnapshotAt != nil {
		t := *src.LatestSnapshotAt
		src.LatestSnapshotAt = &t
	}
	return src
}

// StartPushBridge attaches OS push token refresh, foreground message, and
// notification-tap listeners. Safe to call multiple times.
func (s *AppStore) StartPushBridge() {
	if s.pushMgr == nil {
		return
	}
	s.pushMgr.SetLiveActivityCallbacks(
		func(st *pushbridge.LiveHandoffState) {
			s.setLiveHandoffState(st)
		},
		func(rawURI string) {
			s.SetPendingDeepLink(rawURI)
		},
	)
	s.pushMgr.Start(
		func(_ string) {
			go func() {
				_, _ = s.SyncPushGrant(context.Background())
			}()
		},
		func(_ pushbridge.PushHandle) {
			s.mu.RLock()
			if s.biometricLocked || s.phase == PhaseExpired {
				s.mu.RUnlock()
				return
			}
			sessCtx := s.connSessionCtx
			gen := s.connGen
			s.mu.RUnlock()
			if sessCtx != nil {
				s.scheduleCoalescedRefresh(sessCtx, gen)
			}
		},
		func(h pushbridge.PushHandle) {
			s.HandlePushOpened(h)
		},
	)
	s.mu.Lock()
	nextStatus := s.pushMgr.Status()
	changed := s.pushStatus != nextStatus
	s.pushStatus = nextStatus
	s.mu.Unlock()
	if changed {
		s.notify()
	}
}

// StopPushBridge tears down OS push listeners.
func (s *AppStore) StopPushBridge() {
	if s.pushMgr != nil {
		s.pushMgr.Close()
	}
}

// HandlePushOpened routes the app to the Room, Approval Focus, or Needs You view
// named by a tapped content-free push notification handle.
func (s *AppStore) HandlePushOpened(h pushbridge.PushHandle) {
	if s.IsBiometricLocked() {
		return
	}
	kind := strings.TrimSpace(h.Kind)
	decisionID := strings.TrimSpace(h.DecisionID)
	roomID := strings.TrimSpace(h.RoomID)
	hostID := strings.TrimSpace(h.HostID)
	eventID := strings.TrimSpace(h.EventID)

	if hostID != "" && !deeplink.IsValidID(hostID) {
		hostID = ""
	}
	if kind == "decision" && decisionID != "" {
		uri := deeplink.BuildApprovalURI(decisionID, roomID, hostID, eventID)
		if uri == "" {
			return
		}
		if s.IsBiometricLocked() {
			return
		}
		s.SetPendingDeepLink(uri)
		return
	}

	routeToLive := kind == "terminal_blocked" || roomID == "" || roomID == "needs_you"
	if !routeToLive && !deeplink.IsValidID(roomID) {
		return
	}

	if hostID != "" {
		for _, host := range s.cfg.Hosts() {
			if pushbridge.ResolveHostID(host) == hostID {
				ah, hasActive := s.cfg.ActiveHost()
				if !hasActive || ah.ID != host.ID {
					go func(id string) {
						_ = s.ConnectHost(context.Background(), id)
					}(host.ID)
				}
				break
			}
		}
	}
	var navTab int
	var navPath string
	s.mu.Lock()
	if s.biometricLocked {
		s.mu.Unlock()
		return
	}
	if routeToLive {
		navTab = TabLive
		navPath = "/live"
		s.activeTab = navTab
		s.queuePlatformRouterLocked(navTab, navPath)
	} else {
		navTab = TabRooms
		navPath = "/rooms/" + roomID
		s.activeTab = navTab
		s.queuePlatformRouterLocked(navTab, navPath)
	}
	sessCtx := s.connSessionCtx
	gen := s.connGen
	s.mu.Unlock()
	s.emitNavigate(navTab, navPath)
	if sessCtx != nil {
		s.scheduleCoalescedRefresh(sessCtx, gen)
	}
	s.notify()
}

// RegisterOSPush requests OS notification permission (APNs / FCM) and stores
// the resulting token strictly in SecretsBackend, then syncs the active host grant.
func (s *AppStore) RegisterOSPush(ctx context.Context, firebase *pushbridge.FirebaseConfig) error {
	if s.pushMgr == nil {
		return errors.ErrUnsupported
	}
	if s.IsBiometricLocked() {
		return errors.New("state: workspace is biometric locked")
	}
	if s.isWorkspaceContextStale(ctx) {
		return context.Canceled
	}
	session := s.SessionFor(ctx)
	if session.Generation != 0 {
		var release context.CancelFunc
		ctx, release = session.Bind(ctx)
		defer release()
	}
	if _, err := s.pushMgr.RegisterDevice(ctx, firebase); err != nil {
		s.mu.Lock()
		if !s.sameWorkspaceSessionLocked(session) {
			s.mu.Unlock()
			return context.Canceled
		}
		s.pushStatus = s.pushMgr.Status()
		s.transientError = api.PresentError(err)
		s.mu.Unlock()
		s.notify()
		return err
	}
	s.mu.RLock()
	stillSame := s.sameWorkspaceSessionLocked(session)
	s.mu.RUnlock()
	if !stillSame || ctx.Err() != nil {
		return context.Canceled
	}
	_, err := s.SyncPushGrant(ctx)
	return err
}

// ConfigureHostPush updates push notification settings for the active host,
// optionally saves a manual Expo push token in keychain, and syncs the grant
// and preferences with Push Service and TeamHub.
func (s *AppStore) ConfigureHostPush(ctx context.Context, hostID string, enabled, replies, decisions, whenActive bool, serviceURL, manualToken string) (pushbridge.Status, error) {
	if s.IsBiometricLocked() {
		return pushbridge.Status{}, errors.New("state: workspace is biometric locked")
	}
	if s.isWorkspaceContextStale(ctx) {
		return pushbridge.Status{}, context.Canceled
	}
	session, ah, hasActive := s.sessionWithHostFor(ctx)
	if session.Generation != 0 {
		if !hasActive || session.Scope == "" || session.hostID != hostID {
			return pushbridge.Status{}, context.Canceled
		}
		var release context.CancelFunc
		ctx, release = session.Bind(ctx)
		defer release()
	}
	if _, ok := s.cfg.Host(hostID); !ok {
		return pushbridge.Status{}, errors.New(i18n.T("state.err.host_not_found"))
	}
	if err := api.ValidatePushServiceURL(serviceURL, false); err != nil {
		s.setTransientErrorForSession(session, api.PresentError(err))
		return pushbridge.Status{}, err
	}
	s.mu.RLock()
	stillSame := s.sameWorkspaceSessionLocked(session) && !s.biometricLocked
	s.mu.RUnlock()
	if !stillSame || ctx.Err() != nil {
		return pushbridge.Status{}, context.Canceled
	}
	if strings.TrimSpace(manualToken) != "" && s.pushMgr != nil {
		if err := s.pushMgr.SaveToken(manualToken); err != nil {
			s.setTransientErrorForSession(session, api.PresentError(err))
			return pushbridge.Status{}, err
		}
	}
	s.mu.RLock()
	stillSame = s.sameWorkspaceSessionLocked(session) && !s.biometricLocked
	s.mu.RUnlock()
	if !stillSame || ctx.Err() != nil {
		return pushbridge.Status{}, context.Canceled
	}
	if _, err := s.cfg.UpdateHostPushSettings(hostID, enabled, replies, decisions, whenActive, serviceURL); err != nil {
		s.setTransientErrorForSession(session, api.PresentError(err))
		return pushbridge.Status{}, err
	}
	if hasActive && ah.ID == hostID && session.Client != nil {
		updatedHost, ok := s.cfg.Host(hostID)
		if !ok || !updatedHost.AddedAt.Equal(ah.AddedAt) {
			return pushbridge.Status{}, context.Canceled
		}
		st, err := s.syncPushGrantForSession(ctx, session, updatedHost)
		if err != nil {
			if !errors.Is(err, context.Canceled) {
				s.setTransientErrorForSession(session, api.PresentError(err))
			}
			return st, err
		}
		s.mu.Lock()
		if !s.sameWorkspaceSessionLocked(session) {
			s.mu.Unlock()
			return pushbridge.Status{}, context.Canceled
		}
		s.transientError = ""
		s.statusMessage = i18n.T("settings.push.saved")
		s.mu.Unlock()
		s.notify()
		return st, nil
	}
	if !s.clearTransientErrorForSession(session) {
		return pushbridge.Status{}, context.Canceled
	}
	if s.pushMgr == nil {
		return pushbridge.Status{}, nil
	}
	return s.Snapshot().PushStatus, nil
}

// SyncPushGrant reconciles the active host's push grant and preferences with
// the Push Service and TeamHub using the current interface language.
func (s *AppStore) SyncPushGrant(ctx context.Context) (pushbridge.Status, error) {
	if s.pushMgr == nil {
		return pushbridge.Status{}, nil
	}
	if s.isWorkspaceContextStale(ctx) {
		return pushbridge.Status{}, context.Canceled
	}
	session, ah, ok := s.sessionWithHostFor(ctx)
	if !ok || session.Client == nil {
		if s.IsBiometricLocked() {
			return pushbridge.Status{}, nil
		}
		s.mu.Lock()
		if s.biometricLocked {
			s.mu.Unlock()
			return pushbridge.Status{}, nil
		}
		if s.client == nil || s.phase == PhaseExpired {
			st := s.pushMgr.ResetHostStatus()
			s.pushStatus = st
			s.mu.Unlock()
			return st, nil
		}
		st := s.pushStatus
		s.mu.Unlock()
		return st, nil
	}
	return s.syncPushGrantForSession(ctx, session, ah)
}

func (s *AppStore) syncPushGrantForSession(ctx context.Context, session OutboxSession, ah config.HostProfile) (pushbridge.Status, error) {
	if s.pushMgr == nil {
		return pushbridge.Status{}, nil
	}
	if session.Client == nil {
		return pushbridge.Status{}, errors.New("state: not connected")
	}
	if session.Scope == "" || session.Generation == 0 || !session.Verified {
		return pushbridge.Status{}, errors.New("state: workspace identity is unavailable")
	}
	ctx, release := session.Bind(ctx)
	defer release()
	locale := i18n.ActiveLocale()
	st, err := s.pushMgr.SyncHostGrant(ctx, session.Client, ah, locale)
	s.mu.Lock()
	if !s.sameWorkspaceSessionLocked(session) {
		s.mu.Unlock()
		return pushbridge.Status{}, context.Canceled
	}
	if err == nil || !errors.Is(err, context.Canceled) {
		s.pushStatus = st
	}
	s.mu.Unlock()
	s.notify()
	return st, err
}

func snapshotClientRoute(clientRef *api.Client) *api.ClientRouteSnapshot {
	if clientRef == nil {
		return nil
	}
	snap := clientRef.RouteStateSnapshot()
	return &snap
}

type snapshotRouteFields struct {
	activeVia       string
	activeRouteTier string
	activeEndpoint  string
	relayEncrypted  bool
	routeDiag       relaytransport.RouteDiagnostics
}

func (s *AppStore) snapshotRouteAndCompanionLocked(liveRoute *api.ClientRouteSnapshot) (snapshotRouteFields, *companion.ReadOnlySummary, int) {
	rf := snapshotRouteFields{
		activeVia:       s.activeVia,
		activeRouteTier: s.activeRouteTier,
		activeEndpoint:  s.activeEndpoint,
		relayEncrypted:  s.relayEncrypted,
		routeDiag:       cloneRouteDiagnostics(s.routeDiag),
	}
	// Project ALL FIVE route fields strictly from ONE source:
	// - Strictly newer liveRoute (liveRoute.Seq > s.lastCommittedRouteSeq) when unlocked,
	//   unsuspended, and not awaiting relay approval: project all 5 fields from liveRoute.
	// - Equal or older liveRoute (liveRoute.Seq <= s.lastCommittedRouteSeq): keep all 5
	//   committed AppStore fields together (never overlay RouteDiagnostics alone).
	if !s.suspended && !s.biometricLocked && s.relayPendingCode == "" &&
		liveRoute != nil && liveRoute.Diag.ActiveTier != "" &&
		liveRoute.Seq > s.lastCommittedRouteSeq {
		rf.activeVia = liveRoute.Via
		rf.activeRouteTier = liveRoute.Tier
		rf.activeEndpoint = liveRoute.Endpoint
		rf.relayEncrypted = liveRoute.RelayEncrypted
		rf.routeDiag = cloneRouteDiagnostics(liveRoute.Diag)
	}
	var cloudStatusCopy *companion.ReadOnlySummary
	if s.companionCloudStatus != nil {
		cs := cloneCompanionReadOnlySummary(*s.companionCloudStatus)
		cloudStatusCopy = &cs
	}
	rttMs := s.rttMs
	if !s.rttPinned && rf.routeDiag.RTTMs > 0 {
		rttMs = int(rf.routeDiag.RTTMs)
	}
	return rf, cloudStatusCopy, rttMs
}

func (s *AppStore) applyClientRouteSnapshotLocked(snap api.ClientRouteSnapshot) bool {
	if snap.Seq > 0 && snap.Seq < s.lastCommittedRouteSeq {
		return false
	}
	s.activeVia = snap.Via
	if snap.Tier != "" {
		s.activeRouteTier = snap.Tier
	}
	if snap.Endpoint != "" {
		s.activeEndpoint = snap.Endpoint
	}
	s.relayEncrypted = snap.RelayEncrypted
	if snap.Diag.ActiveTier != "" {
		s.routeDiag = cloneRouteDiagnostics(snap.Diag)
		if !s.rttPinned && snap.Diag.RTTMs > 0 {
			s.rttMs = int(snap.Diag.RTTMs)
		}
	}
	if snap.Seq > s.lastCommittedRouteSeq {
		s.lastCommittedRouteSeq = snap.Seq
	}
	return true
}

func (s *AppStore) syncClientRouteLocked(client *api.Client) {
	if client == nil {
		return
	}
	snap := client.RouteStateSnapshot()
	s.activeVia = snap.Via
	s.activeRouteTier = snap.Tier
	s.activeEndpoint = snap.Endpoint
	s.relayEncrypted = snap.RelayEncrypted
	s.routeDiag = cloneRouteDiagnostics(snap.Diag)
	if !s.rttPinned && snap.Diag.RTTMs > 0 {
		s.rttMs = int(snap.Diag.RTTMs)
	}
	s.lastCommittedRouteSeq = snap.Seq
}

func appendRouteTransparencyDiagnostics(b *strings.Builder, diag relaytransport.RouteDiagnostics) {
	if diag.ActiveTier == "" {
		return
	}
	relayHost := diag.RelayHost
	if relayHost == "" {
		relayHost = i18n.T("common.none")
	}
	b.WriteString(i18n.Tf("state.diag.route_transparency", map[string]any{
		"tier":       diag.ActiveTier,
		"relay_host": relayHost,
		"static_pin": fmt.Sprintf("%v", diag.StaticPublicKeyPinned),
		"spki_pin":   fmt.Sprintf("%v", diag.SPKIPinned),
		"e2ee":       fmt.Sprintf("%v", diag.EndToEndEncrypted),
	}) + "\n")
}
