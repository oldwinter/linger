package state

import (
	"context"
	"errors"
	"fmt"
	"net/url"
	"strings"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/deeplink"
	"github.com/oldwinter/linger/mobile/internal/discovery"
	"github.com/oldwinter/linger/mobile/internal/i18n"
	"github.com/oldwinter/linger/mobile/internal/pushbridge"
	"github.com/oldwinter/linger/mobile/internal/realtime"
	"github.com/oldwinter/linger/mobile/internal/relaytransport"
)

// PairWithRelayURI parses a TeamHub Noise_XK pairing URI (`linger://pair?d=...`
// or `lingerx://pair?d=...`), generates an X25519 phone key pair stored strictly
// in OS keychain/SecretsBackend, completes the Noise_XK pairing handshake, and
// activates the host (waiting asynchronously if desktop confirmation is pending).
func (s *AppStore) PairWithRelayURI(ctx context.Context, rawURI string) (config.HostProfile, error) {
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

	profile := config.HostProfile{
		ID:             profileID,
		Name:           payload.Name,
		Mode:           config.HostModeRelay,
		RelayURL:       primaryRelay,
		RelayURLs:      relays,
		RelaySPKIPins:  payload.RelaySPKIPins(),
		LANNoiseURLs:   payload.LAN,
		HostPublicKey:  payload.HostKey,
		RelayHostID:    hostID,
		PreferredRoute: config.RoutePreferenceAuto,
		PushServiceURL: derivePushServiceURL(primaryRelay),
		AddedAt:        time.Now().UTC(),
	}

	connCtx, connCancel := context.WithCancel(ctx)
	sessCtx, sessCancel := context.WithCancel(context.Background())
	s.mu.Lock()
	s.connGen++
	myGen := s.connGen
	orgCancels := s.resetRoomOrgSyncLocked()
	s.identity = nil
	s.identityHostID = ""
	prevConnectCancel := s.connectCancel
	s.connectCancel = connCancel
	prevSessionCancel := s.connSessionCancel
	s.connSessionCtx = sessCtx
	s.connSessionCancel = sessCancel
	prevStreamCancel := s.streamCancel
	s.streamCancel = nil
	s.stream = nil
	s.roomBodies = roomBodySync{}
	s.presentation = nil
	prevClient := s.client
	s.client = nil
	prevCache := s.cacheStore
	s.cacheStore = nil
	s.routineSession = &routineSession{}
	s.routines = nil
	s.rooms = nil
	s.tenantID = ""
	s.pendingRoutines = nil
	s.streamSeen = false
	s.refreshRunning = false
	s.refreshPending = false
	s.phase = PhaseConnecting
	s.sseState = realtime.StateDisconnected
	s.transientError = ""
	s.relayPendingCode = ""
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
	s.notify()

	client, err := api.NewClient(api.ClientConfig{
		RelayURL:        profile.RelayURL,
		RelayURLs:       profile.RelayURLs,
		RelaySPKIPins:   profile.RelaySPKIPins,
		LANNoiseURLs:    profile.LANNoiseURLs,
		HostPublicKey:   profile.HostPublicKey,
		PhonePrivateKey: phoneKey.Private,
		PreferredRoute:  profile.PreferredRoute,
		Mode:            api.AuthModeRelay,
		OnRouteChanged: func(via, ep string) {
			s.handleRouteChanged(myGen, via, ep)
		},
		OnRelayWelcome: func(w relaytransport.WelcomePayload) {
			s.mergeRelayWelcome(profileID, w)
		},
	})
	if err != nil {
		connCancel()
		sessCancel()
		s.SetTransientError(api.PresentError(err))
		return config.HostProfile{}, err
	}

	sess, welcome, err := client.PairViaRelay(connCtx, payload.Invite, s.deviceNameForPairing(), relaytransport.DefaultPlatform())
	if err != nil {
		_ = client.Close()
		connCancel()
		sessCancel()
		s.mu.Lock()
		if s.connGen == myGen {
			s.phase = PhaseDisconnected
			s.transientError = api.PresentError(err)
		}
		s.mu.Unlock()
		s.notify()
		return config.HostProfile{}, err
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
	if len(welcome.Relays) > 0 {
		urls := make([]string, 0, len(welcome.Relays))
		for _, r := range welcome.Relays {
			if strings.TrimSpace(r.URL) != "" {
				urls = append(urls, r.URL)
				if len(r.SPKIPins) > 0 {
					if key := relaytransport.NormalizeRelayEndpointKey(r.URL); key != "" {
						if profile.RelaySPKIPins == nil {
							profile.RelaySPKIPins = map[string][]string{}
						}
						profile.RelaySPKIPins[key] = append([]string(nil), r.SPKIPins...)
					}
				}
			}
		}
		if len(urls) > 0 {
			profile.RelayURLs = urls
			if profile.RelayURL == "" {
				profile.RelayURL = urls[0]
			}
		}
	}

	if err := s.cfg.SaveNoisePrivateKey(profile.ID, phoneKey.Private); err != nil {
		_ = client.Close()
		connCancel()
		sessCancel()
		s.SetTransientError(api.PresentError(err))
		return config.HostProfile{}, err
	}
	if err := s.cfg.UpsertHost(profile); err != nil {
		_ = client.Close()
		connCancel()
		sessCancel()
		s.SetTransientError(api.PresentError(err))
		return config.HostProfile{}, err
	}
	_ = s.cfg.SetActiveHost(profile.ID)

	if cacheStore, cacheErr := s.openHostCache(connCtx, profile.ID); cacheErr == nil {
		s.mu.Lock()
		if s.connGen == myGen {
			s.cacheStore = cacheStore
		} else {
			_ = cacheStore.Close()
		}
		s.mu.Unlock()
	}

	s.mu.Lock()
	if s.connGen != myGen {
		s.mu.Unlock()
		_ = client.Close()
		connCancel()
		return config.HostProfile{}, context.Canceled
	}
	s.client = client
	s.activeVia = client.ActiveVia()
	s.activeRouteTier = client.ActiveRouteTier()
	s.activeEndpoint = client.ActiveEndpoint()
	s.relayEncrypted = client.IsRelayEncrypted()
	if !s.rttPinned {
		s.rttMs = int(client.LastRTT().Milliseconds())
	}
	if sess.Pending() {
		s.relayPendingCode = sess.ConfirmationCode()
		s.phase = PhaseConnecting
		s.statusMessage = i18n.Tf("connect.relay_pending_code", map[string]any{"code": s.relayPendingCode})
	}
	s.mu.Unlock()
	s.notifyHTTPClientReady(client.AuthenticatedHTTPClient())
	s.notify()

	if sess.Pending() {
		go s.waitRelayApproval(sessCtx, myGen, profile.ID, client, sess)
		return profile, nil
	}

	return profile, s.finishRelayActivation(connCtx, sessCtx, myGen, profile, client)
}

func (s *AppStore) waitRelayApproval(sessCtx context.Context, myGen uint64, hostID string, client *api.Client, sess *relaytransport.Session) {
	if err := sess.WaitApproved(sessCtx); err != nil {
		s.mu.Lock()
		if s.connGen == myGen {
			s.relayPendingCode = ""
			s.phase = PhaseDisconnected
			s.transientError = api.PresentError(err)
		}
		s.mu.Unlock()
		s.notify()
		return
	}
	s.mu.Lock()
	if s.connGen != myGen {
		s.mu.Unlock()
		return
	}
	s.relayPendingCode = ""
	s.mu.Unlock()
	profile, ok := s.cfg.Host(hostID)
	if !ok {
		return
	}
	_ = s.finishRelayActivation(sessCtx, sessCtx, myGen, profile, client)
}

func (s *AppStore) finishRelayActivation(reqCtx, sessCtx context.Context, myGen uint64, profile config.HostProfile, client *api.Client) error {
	s.mu.Lock()
	if s.connGen != myGen || s.client != client {
		s.mu.Unlock()
		return context.Canceled
	}
	s.identityHostID = profile.ID
	s.mu.Unlock()
	if err := s.RefreshActiveHost(reqCtx); err != nil {
		s.mu.Lock()
		if s.connGen == myGen {
			s.phase = PhaseReconnecting
			s.transientError = api.PresentError(err)
		}
		s.mu.Unlock()
		s.startRealtime(client, myGen)
		s.notify()
		return err
	}
	s.startRealtime(client, myGen)
	profile.LastRTTMs = int(client.LastRTT().Milliseconds())
	_ = s.cfg.RecordHostConnection(profile.ID, profile.LastRTTMs)

	s.mu.Lock()
	if s.connGen == myGen {
		s.phase = PhaseConnected
		s.offlineViewingCache = false
		s.relayPendingCode = ""
		s.activeVia = client.ActiveVia()
		s.activeRouteTier = client.ActiveRouteTier()
		s.activeEndpoint = client.ActiveEndpoint()
		s.relayEncrypted = client.IsRelayEncrypted()
		if !s.rttPinned {
			s.rttMs = profile.LastRTTMs
		}
		s.transientError = ""
		s.statusMessage = i18n.Tf("state.toast.connected_to", map[string]any{"name": profile.Name})
	}
	s.mu.Unlock()
	if profile.PushEnabled {
		go func() {
			_, _ = s.SyncPushGrant(sessCtx)
		}()
	}
	s.notify()
	return nil
}

func (s *AppStore) handleRouteChanged(myGen uint64, via, endpoint string) {
	s.mu.Lock()
	if s.connGen != myGen {
		s.mu.Unlock()
		return
	}
	if s.client != nil {
		s.activeVia = s.client.ActiveVia()
		s.activeRouteTier = s.client.ActiveRouteTier()
		s.relayEncrypted = s.client.IsRelayEncrypted()
	} else {
		s.activeVia = via
	}
	if endpoint != "" {
		s.activeEndpoint = endpoint
	}
	s.mu.Unlock()
	s.notify()
}

func (s *AppStore) mergeRelayWelcome(hostID string, w relaytransport.WelcomePayload) {
	var relayURLs []string
	var relayPins map[string][]string
	for _, r := range w.Relays {
		if strings.TrimSpace(r.URL) != "" {
			relayURLs = append(relayURLs, r.URL)
			if len(r.SPKIPins) > 0 {
				if key := relaytransport.NormalizeRelayEndpointKey(r.URL); key != "" {
					if relayPins == nil {
						relayPins = map[string][]string{}
					}
					relayPins[key] = append([]string(nil), r.SPKIPins...)
				}
			}
		}
	}
	if strings.TrimSpace(w.Relay) != "" {
		relayURLs = append(relayURLs, w.Relay)
	}
	_, _ = s.cfg.UpdateHostRelayDiscovery(hostID, w.LAN, relayURLs, w.PhoneID, "")
	if len(relayPins) > 0 {
		_, _ = s.cfg.UpdateHostRelaySPKIPins(hostID, relayPins)
	}
}

// UpdateSavedHostRelay updates a saved host's E2EE Relay URL, pinned computer
// static public key, and preferred 3-tier route, ensuring a Noise phone keypair
// exists in keychain when relay credentials are configured.
func (s *AppStore) UpdateSavedHostRelay(hostID, relayURL, hostPublicKey, preferredRoute string) error {
	prof, ok := s.cfg.Host(hostID)
	if !ok {
		return errors.New(i18n.T("state.err.host_not_found"))
	}
	relayURL = strings.TrimRight(strings.TrimSpace(relayURL), "/")
	if relayURL != "" {
		if err := discovery.ValidateRelayURL(relayURL); err != nil {
			s.SetTransientError(api.PresentError(err))
			return err
		}
	}
	hostPublicKey = strings.TrimSpace(hostPublicKey)
	relayHostID := prof.RelayHostID
	if hostPublicKey != "" {
		pub, err := relaytransport.ParseKey(hostPublicKey)
		if err != nil {
			s.SetTransientError(api.PresentError(err))
			return err
		}
		hostPublicKey = relaytransport.EncodeKey(pub)
		relayHostID = relaytransport.HostIDOf(pub)
		if _, err := s.cfg.LoadNoisePrivateKey(hostID); err != nil {
			if kp, genErr := relaytransport.GenerateKeyPair(); genErr == nil {
				_ = s.cfg.SaveNoisePrivateKey(hostID, kp.Private)
			}
		}
	}
	pref := config.NormalizeRoutePreference(preferredRoute)
	if _, err := s.cfg.UpdateHostRelayConfig(hostID, relayURL, hostPublicKey, pref); err != nil {
		s.SetTransientError(api.PresentError(err))
		return err
	}
	if relayHostID != "" {
		_, _ = s.cfg.UpdateHostRelayDiscovery(hostID, nil, nil, "", relayHostID)
	}
	if ah, hasActive := s.cfg.ActiveHost(); hasActive && ah.ID == hostID {
		if client := s.Client(); client != nil {
			client.SetPreferredRoute(pref)
		}
	}
	s.ClearTransientError()
	s.SetStatusMessage(i18n.T("state.toast.host_updated"))
	s.notify()
	return nil
}

// SetHostPreferredRoute changes the 3-tier route preference ("auto", "lan",
// "tailscale", or "relay") for hostID and re-probes if it is the active host.
func (s *AppStore) SetHostPreferredRoute(ctx context.Context, hostID, route string) error {
	prof, ok := s.cfg.Host(hostID)
	if !ok {
		return errors.New(i18n.T("state.err.host_not_found"))
	}
	pref := config.NormalizeRoutePreference(route)
	if _, err := s.cfg.UpdateHostRelayConfig(hostID, prof.RelayURL, prof.HostPublicKey, pref); err != nil {
		s.SetTransientError(api.PresentError(err))
		return err
	}
	if ah, hasActive := s.cfg.ActiveHost(); hasActive && ah.ID == hostID {
		if client := s.Client(); client != nil {
			client.SetPreferredRoute(pref)
			if res, err := client.ProbeAndSelectEndpoint(ctx, discovery.DefaultLANProbeTimeout); err == nil {
				s.mu.Lock()
				s.activeVia = client.ActiveVia()
				s.activeRouteTier = client.ActiveRouteTier()
				s.activeEndpoint = client.ActiveEndpoint()
				s.relayEncrypted = client.IsRelayEncrypted()
				if !s.rttPinned {
					s.rttMs = int(res.RTT.Milliseconds())
				}
				s.mu.Unlock()
			}
		}
	}
	s.ClearTransientError()
	s.notify()
	return nil
}

// TryLANUpgrade probes in the background whether Tier-1 LAN is reachable again
// when the active host is currently failing over on Tailscale or Relay in Auto mode.
func (s *AppStore) TryLANUpgrade(ctx context.Context) {
	ah, ok := s.cfg.ActiveHost()
	if !ok || ah.EffectivePreferredRoute() != config.RoutePreferenceAuto {
		return
	}
	client := s.Client()
	if client == nil {
		return
	}
	tier := client.ActiveRouteTier()
	if tier == relaytransport.RouteLAN {
		return
	}
	probeCtx, cancel := context.WithTimeout(ctx, 2500*time.Millisecond)
	defer cancel()
	if res, err := client.ProbeAndSelectEndpoint(probeCtx, discovery.DefaultLANProbeTimeout); err == nil {
		s.mu.Lock()
		s.activeVia = client.ActiveVia()
		s.activeRouteTier = client.ActiveRouteTier()
		s.activeEndpoint = client.ActiveEndpoint()
		s.relayEncrypted = client.IsRelayEncrypted()
		if !s.rttPinned {
			s.rttMs = int(res.RTT.Milliseconds())
		}
		s.mu.Unlock()
		s.notify()
	}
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
	nextStatus := s.pushMgr.Status()
	s.mu.Lock()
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
	if h.Kind == "decision" && strings.TrimSpace(h.DecisionID) != "" {
		if uri := deeplink.BuildApprovalURI(h.DecisionID, h.RoomID, h.HostID, h.EventID); uri != "" {
			s.SetPendingDeepLink(uri)
			return
		}
	}
	if h.HostID != "" {
		for _, host := range s.cfg.Hosts() {
			if pushbridge.ResolveHostID(host) == h.HostID {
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
	if h.Kind == "terminal_blocked" || h.RoomID == "" || h.RoomID == "needs_you" {
		navTab = TabLive
		navPath = "/live"
		s.activeTab = navTab
		s.queuePlatformRouterLocked(navTab, navPath)
	} else {
		navTab = TabRooms
		navPath = "/rooms/" + h.RoomID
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
	if _, err := s.pushMgr.RegisterDevice(ctx, firebase); err != nil {
		s.mu.Lock()
		s.pushStatus = s.pushMgr.Status()
		s.mu.Unlock()
		s.SetTransientError(api.PresentError(err))
		s.notify()
		return err
	}
	_, err := s.SyncPushGrant(ctx)
	return err
}

// ConfigureHostPush updates push notification settings for the active host,
// optionally saves a manual Expo push token in keychain, and syncs the grant
// and preferences with Push Service and TeamHub.
func (s *AppStore) ConfigureHostPush(ctx context.Context, hostID string, enabled, replies, decisions, whenActive bool, serviceURL, manualToken string) (pushbridge.Status, error) {
	if _, ok := s.cfg.Host(hostID); !ok {
		return pushbridge.Status{}, errors.New(i18n.T("state.err.host_not_found"))
	}
	if strings.TrimSpace(manualToken) != "" && s.pushMgr != nil {
		if err := s.pushMgr.SaveToken(manualToken); err != nil {
			s.SetTransientError(api.PresentError(err))
			return pushbridge.Status{}, err
		}
	}
	if _, err := s.cfg.UpdateHostPushSettings(hostID, enabled, replies, decisions, whenActive, serviceURL); err != nil {
		s.SetTransientError(api.PresentError(err))
		return pushbridge.Status{}, err
	}
	if ah, hasActive := s.cfg.ActiveHost(); hasActive && ah.ID == hostID && s.Client() != nil {
		st, err := s.SyncPushGrant(ctx)
		if err != nil {
			s.SetTransientError(api.PresentError(err))
			return st, err
		}
		s.ClearTransientError()
		s.SetStatusMessage(i18n.T("settings.push.saved"))
		return st, nil
	}
	s.ClearTransientError()
	s.notify()
	return s.pushMgr.Status(), nil
}

// SyncPushGrant reconciles the active host's push grant and preferences with
// the Push Service and TeamHub using the current interface language.
func (s *AppStore) SyncPushGrant(ctx context.Context) (pushbridge.Status, error) {
	if s.pushMgr == nil {
		return pushbridge.Status{}, nil
	}
	ah, ok := s.cfg.ActiveHost()
	client := s.Client()
	if !ok || client == nil {
		st := s.pushMgr.Status()
		s.mu.Lock()
		s.pushStatus = st
		s.mu.Unlock()
		return st, nil
	}
	locale := i18n.ActiveLocale()
	st, err := s.pushMgr.SyncHostGrant(ctx, client, ah, locale)
	s.mu.Lock()
	s.pushStatus = st
	s.mu.Unlock()
	s.notify()
	return st, err
}

func derivePushServiceURL(relayURL string) string {
	trimmed := strings.TrimSpace(relayURL)
	if trimmed == "" {
		return api.DefaultPushServiceURL
	}
	u, err := url.Parse(trimmed)
	if err != nil || u.Host == "" {
		return api.DefaultPushServiceURL
	}
	switch strings.ToLower(u.Scheme) {
	case "wss", "https":
		return fmt.Sprintf("https://%s", u.Host)
	default:
		return api.DefaultPushServiceURL
	}
}
