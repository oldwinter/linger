package state

import (
	"context"
	"errors"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/discovery"
	"github.com/oldwinter/linger/mobile/internal/i18n"
)

// HostProbeResult records the latest reachability & RTT probe for a saved desktop host.
type HostProbeResult struct {
	HostID    string
	Reachable bool
	Via       string // "lan" | "fallback" | "direct"
	RTTMs     int
	Error     string
	CheckedAt time.Time
}

// ProbeSavedHost checks reachability and RTT for one saved host using its pinned TLS
// SPKI fingerprint (or explicit AllowPlainHTTP flag) and optional Tailscale fallback.
func (s *AppStore) ProbeSavedHost(ctx context.Context, hostID string) HostProbeResult {
	prof, ok := s.cfg.Host(hostID)
	if !ok {
		return HostProbeResult{HostID: hostID, CheckedAt: time.Now()}
	}
	res := HostProbeResult{
		HostID:    hostID,
		CheckedAt: time.Now(),
	}

	probeCtx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()

	token, _ := s.cfg.LoadSecret(hostID)
	noisePriv, _ := s.cfg.LoadNoisePrivateKey(hostID)
	mode := api.AuthModeCompanion
	switch prof.Mode {
	case config.HostModeDirect:
		mode = api.AuthModeDirect
	case config.HostModeRelay:
		mode = api.AuthModeRelay
	}
	client, err := api.NewClient(api.ClientConfig{
		BaseURL:               prof.PrimaryURL,
		FallbackURL:           prof.TailscaleURL,
		RelayURL:              prof.ManualRelayURL,
		RelayURLs:             prof.EffectiveRelayURLs(),
		RelaySPKIPins:         prof.RelaySPKIPins,
		RelayStaticPublicKeys: prof.RelayStaticPublicKeys,
		LANNoiseURLs:          prof.LANNoiseURLs,
		VPNNoiseURLs:          prof.VPNNoiseURLs,
		HostPublicKey:         prof.HostPublicKey,
		PhonePrivateKey:       noisePriv,
		PreferredRoute:        prof.EffectivePreferredRoute(),
		Mode:                  mode,
		Token:                 token,
		TLSFingerprint:        prof.TLSFingerprint,
		AllowPlainHTTP:        prof.AllowPlainHTTP,
		Timeout:               3 * time.Second,
	})
	if err != nil {
		res.Error = api.PresentError(err)
		s.storeHostProbe(res)
		return res
	}
	defer func() { _ = client.Close() }()

	if prof.TailscaleURL != "" || prof.HasRelayConfig() || prof.Mode == config.HostModeRelay {
		probeRes, pErr := client.ProbeAndSelectEndpoint(probeCtx, discovery.DefaultLANProbeTimeout)
		if pErr != nil {
			res.Error = api.PresentError(pErr)
		} else {
			res.Reachable = true
			res.Via = probeRes.Target.Via
			res.RTTMs = int(probeRes.RTT.Milliseconds())
			if res.RTTMs < 1 {
				res.RTTMs = 1
			}
		}
	} else {
		start := time.Now()
		var pErr error
		if prof.Mode == config.HostModeCompanion {
			_, pErr = client.GetCompanionInfo(probeCtx)
		} else {
			_, pErr = client.GetSession(probeCtx)
		}
		if pErr != nil {
			res.Error = api.PresentError(pErr)
		} else {
			res.Reachable = true
			res.Via = "lan"
			if prof.Mode == config.HostModeDirect {
				res.Via = "direct"
			}
			res.RTTMs = int(time.Since(start).Milliseconds())
			if res.RTTMs < 1 {
				res.RTTMs = 1
			}
		}
	}

	if res.Reachable {
		updated, _ := s.cfg.UpdateHostRTT(hostID, res.RTTMs)
		if !updated {
			return res
		}
	} else if _, stillExists := s.cfg.Host(hostID); !stillExists {
		return res
	}
	s.storeHostProbe(res)
	return res
}

// ProbeAllSavedHosts probes every saved host in parallel (bounded concurrency) and
// publishes live reachability & RTT measurements into Snapshot.HostProbes.
func (s *AppStore) ProbeAllSavedHosts(ctx context.Context) map[string]HostProbeResult {
	hosts := s.cfg.Hosts()
	results := make(map[string]HostProbeResult, len(hosts))
	if len(hosts) == 0 {
		return results
	}

	sem := make(chan struct{}, 4)
	var mu sync.Mutex
	var wg sync.WaitGroup
	for _, h := range hosts {
		h := h
		wg.Add(1)
		go func() {
			defer wg.Done()
			select {
			case sem <- struct{}{}:
			case <-ctx.Done():
				return
			}
			defer func() { <-sem }()
			if ctx.Err() != nil {
				return
			}
			r := s.ProbeSavedHost(ctx, h.ID)
			mu.Lock()
			results[h.ID] = r
			mu.Unlock()
		}()
	}
	wg.Wait()
	return results
}

func (s *AppStore) storeHostProbe(res HostProbeResult) {
	if _, ok := s.cfg.Host(res.HostID); !ok {
		return
	}
	s.mu.Lock()
	if s.hostProbes == nil {
		s.hostProbes = map[string]HostProbeResult{}
	}
	if prev, ok := s.hostProbes[res.HostID]; ok && res.CheckedAt.Before(prev.CheckedAt) {
		s.mu.Unlock()
		return
	}
	s.hostProbes[res.HostID] = res
	s.mu.Unlock()
	// Guard against a concurrent UnpairHost removing the host right between the check and store.
	if _, ok := s.cfg.Host(res.HostID); !ok {
		s.mu.Lock()
		delete(s.hostProbes, res.HostID)
		s.mu.Unlock()
		return
	}
	s.notify()
}

// UpdateSavedHostMeta updates a saved host's display name and optional Tailscale fallback URL.
func (s *AppStore) UpdateSavedHostMeta(hostID, name, tailscaleURL string) error {
	prof, ok := s.cfg.Host(hostID)
	if !ok {
		return errors.New(i18n.T("state.err.host_not_found"))
	}
	name = strings.TrimSpace(name)
	if name == "" {
		return errors.New(i18n.T("state.err.host_name_required"))
	}
	tailscaleURL = strings.TrimSpace(tailscaleURL)
	if tailscaleURL != "" {
		u, err := url.Parse(tailscaleURL)
		if err != nil || u.Host == "" || (u.Scheme != "https" && u.Scheme != "http") {
			return errors.New(i18n.T("state.err.invalid_fallback_url"))
		}
		if u.Scheme == "http" && !prof.AllowPlainHTTP {
			return errors.New(i18n.T("state.err.plain_http_required"))
		}
		tailscaleURL = strings.TrimRight(tailscaleURL, "/")
	}

	updated, err := s.cfg.UpdateHostMeta(hostID, name, tailscaleURL)
	if err != nil {
		return err
	}
	if !updated {
		return errors.New(i18n.T("state.err.host_not_found"))
	}
	s.notify()
	return nil
}

// ReconnectActiveHost reconnects the active host profile and refreshes live Companion health.
func (s *AppStore) ReconnectActiveHost(ctx context.Context) error {
	ah, ok := s.cfg.ActiveHost()
	if !ok {
		return errors.New(i18n.T("state.err.host_not_found"))
	}
	if err := s.ConnectHost(ctx, ah.ID); err != nil {
		return err
	}
	if ah.Mode == config.HostModeCompanion {
		_, _ = s.FetchCompanionHealth(ctx)
	}
	return nil
}

// FetchCompanionHealth queries GET /companion/v1/health on the active Companion host.
func (s *AppStore) FetchCompanionHealth(ctx context.Context) (api.CompanionHealth, error) {
	session := s.SessionFor(ctx)
	cl := session.Client
	if cl == nil || cl.Mode() != api.AuthModeCompanion {
		return api.CompanionHealth{}, errors.New(i18n.T("state.err.companion_only"))
	}
	ctx, release := session.Bind(ctx)
	defer release()
	h, err := cl.GetCompanionHealth(ctx)
	if err != nil {
		return api.CompanionHealth{}, err
	}
	s.mu.Lock()
	if !s.sameWorkspaceSessionLocked(session) {
		s.mu.Unlock()
		return api.CompanionHealth{}, context.Canceled
	}
	cp := h
	s.companionHealth = &cp
	if !s.rttPinned {
		s.rttMs = int(cl.LastRTT().Milliseconds())
	}
	s.mu.Unlock()
	s.notify()
	return h, nil
}

// FetchCompanionDevices queries GET /companion/v1/devices on the active Companion host.
func (s *AppStore) FetchCompanionDevices(ctx context.Context) ([]api.CompanionDevice, error) {
	session := s.SessionFor(ctx)
	cl := session.Client
	if cl == nil || cl.Mode() != api.AuthModeCompanion {
		return nil, errors.New(i18n.T("state.err.companion_only"))
	}
	ctx, release := session.Bind(ctx)
	defer release()
	list, err := cl.ListCompanionDevices(ctx)
	if err != nil {
		return nil, err
	}
	s.mu.Lock()
	if !s.sameWorkspaceSessionLocked(session) {
		s.mu.Unlock()
		return nil, context.Canceled
	}
	s.companionDevices = append([]api.CompanionDevice(nil), list.Devices...)
	s.mu.Unlock()
	s.notify()
	return list.Devices, nil
}

// RevokeCompanionDevice revokes a paired peer device via POST /companion/v1/devices/:id/revoke
// and refreshes the paired devices list.
func (s *AppStore) RevokeCompanionDevice(ctx context.Context, deviceID string) error {
	session := s.SessionFor(ctx)
	cl := session.Client
	if cl == nil || cl.Mode() != api.AuthModeCompanion {
		return errors.New(i18n.T("state.err.companion_only"))
	}
	ctx, release := session.Bind(ctx)
	defer release()
	if _, err := cl.RevokeCompanionDevice(ctx, deviceID); err != nil {
		if !s.setTransientErrorForSession(session, api.PresentError(err)) {
			return context.Canceled
		}
		return err
	}
	if !s.clearTransientErrorForSession(session) {
		return context.Canceled
	}
	_, _ = s.FetchCompanionDevices(ctx)
	return nil
}
