package state

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"net"
	"net/url"
	"os"
	"runtime"
	"strings"
	"time"
	"unicode"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/discovery"
	"github.com/oldwinter/linger/mobile/internal/i18n"
	"github.com/oldwinter/linger/mobile/internal/relaytransport"
)

// PairWithURI parses either a TeamHub Noise_XK Relay URI (`linger://pair?d=...`)
// or a Companion Gateway pairing URI (`lingerx://pair?v=1&...`), saves profile &
// keychain secrets, and connects.
func (s *AppStore) PairWithURI(ctx context.Context, rawURI string, allowPlainHTTP bool) (config.HostProfile, error) {
	ctx = s.beginSelection(ctx)
	if discovery.IsRelayPairingURI(rawURI) {
		return s.PairWithRelayURI(ctx, rawURI)
	}
	payload, err := discovery.ParsePairingURI(rawURI)
	if err != nil {
		s.SetTransientError(api.PresentError(err))
		return config.HostProfile{}, err
	}
	if !payload.TLS && !allowPlainHTTP {
		err := errors.New(i18n.T("state.err.plain_http_required"))
		s.SetTransientError(api.PresentError(err))
		return config.HostProfile{}, err
	}

	client, err := api.NewClient(api.ClientConfig{
		BaseURL:        payload.PrimaryURL(),
		FallbackURL:    payload.TailscaleURL(),
		Mode:           api.AuthModeNone,
		TLSFingerprint: payload.TLSFingerprint,
		AllowPlainHTTP: !payload.TLS && allowPlainHTTP,
	})
	if err != nil {
		s.SetTransientError(api.PresentError(err))
		return config.HostProfile{}, err
	}
	defer client.CloseIdleConnections()

	if payload.TailscaleURL() != "" {
		_, _ = client.ProbeAndSelectEndpoint(ctx, discovery.DefaultLANProbeTimeout)
	}

	pairReq := api.PairRequest{
		Code:       payload.Code,
		DeviceName: s.deviceNameForPairing(),
		Platform:   runtime.GOOS,
		AppVersion: s.currentAppVersion(),
	}
	pairResp, err := client.Pair(ctx, pairReq)
	if err != nil && ctx.Err() == nil && payload.TailscaleURL() != "" && client.ActiveVia() != "fallback" && isTransportFailoverError(err) {
		if fbClient, fbErr := api.NewClient(api.ClientConfig{
			BaseURL:        payload.TailscaleURL(),
			Mode:           api.AuthModeNone,
			TLSFingerprint: payload.TLSFingerprint,
			AllowPlainHTTP: !payload.TLS && allowPlainHTTP,
		}); fbErr == nil {
			defer fbClient.CloseIdleConnections()
			if fbResp, retryErr := fbClient.Pair(ctx, pairReq); retryErr == nil {
				pairResp = fbResp
				err = nil
			} else {
				err = retryErr
			}
		}
	}
	if err != nil {
		s.SetTransientError(api.PresentError(err))
		return config.HostProfile{}, err
	}

	relayHostID := ""
	if payload.HostKey != "" {
		if pub, kErr := relaytransport.ParseKey(payload.HostKey); kErr == nil {
			relayHostID = relaytransport.HostIDOf(pub)
		}
	}
	profile := config.HostProfile{
		ID:             pairResp.HostID,
		Name:           firstNonEmpty(pairResp.HostName, payload.Name),
		Mode:           config.HostModeCompanion,
		PrimaryURL:     payload.PrimaryURL(),
		TailscaleURL:   payload.TailscaleURL(),
		RelayURL:       payload.RelayURL,
		HostPublicKey:  payload.HostKey,
		RelayHostID:    relayHostID,
		PreferredRoute: config.RoutePreferenceAuto,
		TLS:            payload.TLS,
		TLSFingerprint: firstNonEmpty(payload.TLSFingerprint, pairResp.TLSFingerprint),
		AllowPlainHTTP: !payload.TLS && allowPlainHTTP,
		DeviceID:       pairResp.DeviceID,
		TenantID:       pairResp.TenantID,
		SessionMode:    pairResp.SessionMode,
		AddedAt:        time.Now().UTC(),
	}
	if err := s.saveAndActivateHost(ctx, profile, pairResp.Token, true); err != nil {
		return config.HostProfile{}, err
	}
	return profile, nil
}

// ProbePINHost probes a LAN/Tailscale host via TOFU so the user can visually
// verify ShortFingerprint (XXXX-XXXX-XXXX-XXXX) before submitting a 6-digit PIN.
func (s *AppStore) ProbePINHost(ctx context.Context, baseURL string, allowPlainHTTP bool) (api.TOFUProbeResult, error) {
	res, err := api.ProbeCompanionTOFU(ctx, baseURL, allowPlainHTTP)
	if err != nil {
		s.SetTransientError(api.PresentError(err))
		return api.TOFUProbeResult{}, err
	}
	s.ClearTransientError()
	return res, nil
}

// NormalizePairingPIN strips whitespace and hyphens from a user-entered
// pairing PIN (such as "482 915" or "482-915") before validation or submission.
func NormalizePairingPIN(raw string) string {
	var b strings.Builder
	b.Grow(len(raw))
	for _, r := range raw {
		if unicode.IsSpace(r) || r == '-' || r == '\u2010' || r == '\u2013' || r == '\u2014' {
			continue
		}
		b.WriteRune(r)
	}
	return b.String()
}

// IsValidPairingPIN reports whether raw normalizes to exactly 6 ASCII digits.
func IsValidPairingPIN(raw string) bool {
	pin := NormalizePairingPIN(raw)
	if len(pin) != 6 {
		return false
	}
	for i := 0; i < len(pin); i++ {
		if pin[i] < '0' || pin[i] > '9' {
			return false
		}
	}
	return true
}

// PairWithPIN completes PIN pairing after the user confirms the host fingerprint.
func (s *AppStore) PairWithPIN(ctx context.Context, baseURL, pin, confirmedFP string, allowPlainHTTP bool) (config.HostProfile, error) {
	ctx = s.beginSelection(ctx)
	pin = NormalizePairingPIN(pin)
	if !IsValidPairingPIN(pin) {
		err := errors.New(i18n.T("state.err.pin_six_digits"))
		s.SetTransientError(api.PresentError(err))
		return config.HostProfile{}, err
	}
	isTLS := strings.HasPrefix(strings.ToLower(strings.TrimSpace(baseURL)), "https://")
	client, err := api.NewClient(api.ClientConfig{
		BaseURL:        baseURL,
		Mode:           api.AuthModeNone,
		TLSFingerprint: confirmedFP,
		AllowPlainHTTP: !isTLS && allowPlainHTTP,
	})
	if err != nil {
		s.SetTransientError(api.PresentError(err))
		return config.HostProfile{}, err
	}
	defer client.CloseIdleConnections()

	pairResp, err := client.Pair(ctx, api.PairRequest{
		PIN:        pin,
		DeviceName: s.deviceNameForPairing(),
		Platform:   runtime.GOOS,
		AppVersion: s.currentAppVersion(),
	})
	if err != nil {
		s.SetTransientError(api.PresentError(err))
		return config.HostProfile{}, err
	}

	var tsURL string
	if info, infoErr := client.GetCompanionInfo(ctx); infoErr == nil && len(info.Addresses.Tailscale) > 0 {
		tsURL = buildTailscaleFallbackURL(baseURL, info.Addresses.Tailscale)
	}

	profile := config.HostProfile{
		ID:             pairResp.HostID,
		Name:           firstNonEmpty(pairResp.HostName, baseURL),
		Mode:           config.HostModeCompanion,
		PrimaryURL:     strings.TrimRight(baseURL, "/"),
		TailscaleURL:   tsURL,
		TLS:            isTLS,
		TLSFingerprint: firstNonEmpty(confirmedFP, pairResp.TLSFingerprint),
		AllowPlainHTTP: !isTLS && allowPlainHTTP,
		DeviceID:       pairResp.DeviceID,
		TenantID:       pairResp.TenantID,
		SessionMode:    pairResp.SessionMode,
		AddedAt:        time.Now().UTC(),
	}
	if err := s.saveAndActivateHost(ctx, profile, pairResp.Token, true); err != nil {
		return config.HostProfile{}, err
	}
	return profile, nil
}

// LoginDirect signs in directly to a remote or self-hosted TeamHub URL with email + password.
func (s *AppStore) LoginDirect(ctx context.Context, rawURL, email, password string, allowPlainHTTP bool) (config.HostProfile, error) {
	ctx = s.beginSelection(ctx)
	rawURL = strings.TrimRight(strings.TrimSpace(rawURL), "/")
	isTLS := strings.HasPrefix(strings.ToLower(rawURL), "https://")
	var capturedCookie string
	client, err := api.NewClient(api.ClientConfig{
		BaseURL:        rawURL,
		Mode:           api.AuthModeDirect,
		AllowPlainHTTP: !isTLS && allowPlainHTTP,
		OnTokenChanged: func(tok string) { capturedCookie = tok },
	})
	if err != nil {
		s.SetTransientError(api.PresentError(err))
		return config.HostProfile{}, err
	}
	defer client.CloseIdleConnections()

	sess, err := client.Login(ctx, strings.TrimSpace(email), password)
	if err != nil {
		s.SetTransientError(api.PresentError(err))
		return config.HostProfile{}, err
	}
	if capturedCookie == "" {
		err := errors.New(i18n.T("state.err.no_session_cookie"))
		s.SetTransientError(api.PresentError(err))
		return config.HostProfile{}, err
	}

	hostLabel := rawURL
	if u, err := url.Parse(rawURL); err == nil && u.Host != "" {
		hostLabel = u.Host
	}
	h := sha256.Sum256([]byte(rawURL + "|" + strings.ToLower(strings.TrimSpace(email))))
	hostID := "direct_" + hex.EncodeToString(h[:6])
	tenantID := ""
	if len(sess.Identity.Actors) > 0 {
		tenantID = sess.Identity.Actors[0].TenantID
	}

	profile := config.HostProfile{
		ID:             hostID,
		Name:           hostLabel,
		Mode:           config.HostModeDirect,
		PrimaryURL:     rawURL,
		TLS:            isTLS,
		AllowPlainHTTP: !isTLS && allowPlainHTTP,
		TenantID:       tenantID,
		SessionMode:    "direct",
		AccountEmail:   sess.Identity.Account.Email,
		AddedAt:        time.Now().UTC(),
	}
	if err := s.saveAndActivateHost(ctx, profile, capturedCookie, false); err != nil {
		return config.HostProfile{}, err
	}
	return profile, nil
}

// ConfigurePreviewHost connects directly with CLI preview flags (--host-url, --token).
func (s *AppStore) ConfigurePreviewHost(ctx context.Context, hostURL, token, tlsFP string, allowPlainHTTP bool) error {
	ctx = s.beginSelection(ctx)
	hostURL = strings.TrimRight(strings.TrimSpace(hostURL), "/")
	isTLS := strings.HasPrefix(strings.ToLower(hostURL), "https://")
	profile := config.HostProfile{
		ID:             "preview_host",
		Name:           "Preview Desktop",
		Mode:           config.HostModeCompanion,
		PrimaryURL:     hostURL,
		TLS:            isTLS,
		TLSFingerprint: tlsFP,
		AllowPlainHTTP: !isTLS && allowPlainHTTP,
		SessionMode:    "dedicated",
		AddedAt:        time.Now().UTC(),
	}
	return s.saveAndActivateHost(ctx, profile, token, false)
}

const pairInitialRefreshWait = 500 * time.Millisecond

type selectionKey struct{}

// Reserve the choice before any network operation. A late pairing response
// must not replace a newer selection, even when both use the same profile ID.
func (s *AppStore) beginSelection(ctx context.Context) context.Context {
	s.mu.Lock()
	defer s.mu.Unlock()
	if ctx.Err() == nil {
		s.selection++
	}
	return context.WithValue(ctx, selectionKey{}, s.selection)
}

func (s *AppStore) selectionCurrentLocked(ctx context.Context) bool {
	return ctx.Err() == nil && ctx.Value(selectionKey{}) == s.selection
}

// AutoConnectHost must yield to any explicit action taken during startup.
func (s *AppStore) AutoConnectHost(ctx context.Context, id string) error {
	return s.connectHost(context.WithValue(ctx, selectionKey{}, uint64(0)), id, false)
}

func (s *AppStore) saveAndActivateHost(ctx context.Context, profile config.HostProfile, secret string, paired bool) error {
	s.pairingMu.Lock()
	s.mu.RLock()
	current := s.selectionCurrentLocked(ctx)
	s.mu.RUnlock()
	s.pairingMu.Unlock()
	if !current {
		return context.Canceled
	}
	// Run SavePairing strictly outside pairingMu, s.mu, and config.Store.mu so
	// host preference/secret bridges can re-enter Snapshot/ReplaySession/etc.
	err := s.cfg.SavePairing(profile, func() error {
		if profile.HasRelayConfig() {
			if _, err := s.cfg.LoadNoisePrivateKey(profile.ID); err != nil {
				kp, err := relaytransport.GenerateKeyPair()
				if err != nil {
					return err
				}
				if err := s.cfg.SaveNoisePrivateKey(profile.ID, kp.Private); err != nil {
					return err
				}
			}
		}
		return s.cfg.SaveSecret(profile.ID, secret)
	})
	// Retire the old session before publishing a new pairing for its ID.
	// SavePairing can replace the profile even if the credential write fails.
	s.pairingMu.Lock()
	s.mu.Lock()
	if active, ok := s.cfg.ActiveHost(); ok && active.ID == profile.ID &&
		(s.client != nil || s.connectCancel != nil) && !s.profileAddedAt.Equal(active.AddedAt) {
		s.disconnectLocked() // consumes s.mu
	} else {
		s.mu.Unlock()
	}
	s.pairingMu.Unlock()
	if err != nil {
		s.SetTransientError(api.PresentError(err))
		return err
	}
	s.ClearTransientError()
	s.SetStatusMessage(i18n.Tf("state.toast.connected_to", map[string]any{"name": profile.Name}))
	return s.connectHost(ctx, profile.ID, paired)
}

func (s *AppStore) bestEffortRemoteUnpairInactive(ctx context.Context, host config.HostProfile) {
	switch host.Mode {
	case config.HostModeCompanion:
		token, err := s.cfg.LoadSecret(host.ID)
		if err != nil || strings.TrimSpace(token) == "" {
			return
		}
		client, err := api.NewClient(api.ClientConfig{
			BaseURL:        host.PrimaryURL,
			FallbackURL:    host.TailscaleURL,
			Mode:           api.AuthModeCompanion,
			Token:          token,
			TLSFingerprint: host.TLSFingerprint,
			AllowPlainHTTP: host.AllowPlainHTTP,
			Timeout:        3 * time.Second,
		})
		if err != nil {
			return
		}
		defer func() { _ = client.Close() }()
		if host.TailscaleURL != "" {
			_, _ = client.ProbeAndSelectEndpoint(ctx, 1*time.Second)
		}
		_, _ = client.UnpairCompanion(ctx)
	case config.HostModeDirect:
		token, err := s.cfg.LoadSecret(host.ID)
		if err != nil || strings.TrimSpace(token) == "" {
			return
		}
		client, err := api.NewClient(api.ClientConfig{
			BaseURL:        host.PrimaryURL,
			Mode:           api.AuthModeDirect,
			Token:          token,
			AllowPlainHTTP: host.AllowPlainHTTP,
			Timeout:        3 * time.Second,
		})
		if err != nil {
			return
		}
		defer func() { _ = client.Close() }()
		_ = client.Logout(ctx)
	case config.HostModeRelay:
		noisePriv, err := s.cfg.LoadNoisePrivateKey(host.ID)
		if err != nil || len(noisePriv) != 32 {
			return
		}
		client, err := api.NewClient(api.ClientConfig{
			RelayURL:              host.ManualRelayURL,
			RelayURLs:             host.EffectiveRelayURLs(),
			RelaySPKIPins:         host.RelaySPKIPins,
			RelayStaticPublicKeys: host.RelayStaticPublicKeys,
			LANNoiseURLs:          host.LANNoiseURLs,
			VPNNoiseURLs:          host.VPNNoiseURLs,
			HostPublicKey:         host.HostPublicKey,
			PhonePrivateKey:       noisePriv,
			PreferredRoute:        host.EffectivePreferredRoute(),
			Mode:                  api.AuthModeRelay,
			Timeout:               3 * time.Second,
		})
		if err != nil {
			return
		}
		defer func() { _ = client.Close() }()
		_ = client.DeletePhonePushGrant(ctx)
	}
}

func sanitizeDeviceName(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return ""
	}
	var b strings.Builder
	for _, r := range trimmed {
		if r < 0x20 || r == 0x7f {
			continue
		}
		b.WriteRune(r)
	}
	clean := strings.TrimSpace(b.String())
	runes := []rune(clean)
	if len(runes) > 64 {
		clean = strings.TrimSpace(string(runes[:64]))
	}
	return clean
}

func (s *AppStore) deviceNameForPairing() string {
	if s != nil {
		s.mu.RLock()
		custom := s.deviceName
		s.mu.RUnlock()
		if custom != "" {
			return custom
		}
	}
	return defaultDeviceName()
}

func defaultDeviceName() string {
	host, err := os.Hostname()
	if err == nil {
		trimmed := strings.TrimSpace(host)
		lower := strings.ToLower(trimmed)
		if trimmed != "" && lower != "localhost" && lower != "localhost.localdomain" {
			return i18n.WindowTitle(trimmed)
		}
	}
	return i18n.T("app.title")
}

func isTransportFailoverError(err error) bool {
	if err == nil {
		return false
	}
	var apiErr *api.APIError
	if errors.As(err, &apiErr) {
		return false
	}
	if errors.Is(err, api.ErrTLSFingerprintMismatch) ||
		errors.Is(err, api.ErrPlainHTTPDisallowed) ||
		errors.Is(err, api.ErrUnauthorized) ||
		errors.Is(err, context.Canceled) {
		return false
	}
	return true
}

// buildTailscaleFallbackURL prefers IPv4 Tailscale addresses over IPv6 and
// formats IPv6 literals with brackets via net.JoinHostPort.
func buildTailscaleFallbackURL(baseURL string, addrs []string) string {
	u, err := url.Parse(strings.TrimSpace(baseURL))
	if err != nil || u.Scheme == "" {
		return ""
	}
	port := u.Port()
	if port == "" {
		port = fmt.Sprintf("%d", discovery.DefaultCompanionPort)
	}
	selected := ""
	for _, raw := range addrs {
		candidate := strings.TrimSpace(raw)
		if candidate == "" {
			continue
		}
		if ip := net.ParseIP(candidate); ip != nil && ip.To4() != nil {
			selected = candidate
			break
		}
		if selected == "" {
			selected = candidate
		}
	}
	if selected == "" {
		return ""
	}
	return (&url.URL{
		Scheme: u.Scheme,
		Host:   net.JoinHostPort(selected, port),
	}).String()
}

func firstNonEmpty(values ...string) string {
	for _, v := range values {
		if strings.TrimSpace(v) != "" {
			return strings.TrimSpace(v)
		}
	}
	return ""
}

// RotateActiveToken calls POST /companion/v1/token/rotate and persists the new secret.
func (s *AppStore) RotateActiveToken(ctx context.Context) error {
	if s.isWorkspaceContextStale(ctx) {
		return context.Canceled
	}
	session, ah, ok := s.sessionWithHostFor(ctx)
	client := session.Client
	if client == nil || !ok || ah.Mode != config.HostModeCompanion || session.Scope == "" || session.Generation == 0 || !session.Verified {
		return errors.New(i18n.T("state.err.token_rotation_companion"))
	}
	ctx, release := session.Bind(ctx)
	defer release()
	resp, err := client.RotateCompanionToken(ctx)
	if err != nil {
		if !s.setTransientErrorForSession(session, api.PresentError(err)) {
			return context.Canceled
		}
		return err
	}
	s.mu.RLock()
	active, activeOK := s.cfg.ActiveHost()
	eligible := s.sameWorkspaceSessionLocked(session) && activeOK && active.ID == ah.ID && active.AddedAt.Equal(ah.AddedAt) && ctx.Err() == nil
	s.mu.RUnlock()
	if !eligible {
		return context.Canceled
	}
	err = s.cfg.SaveSecret(ah.ID, resp.Token)
	var noise []byte
	if err == nil {
		noise, _ = s.cfg.LoadNoisePrivateKey(ah.ID)
	}
	s.mu.Lock()
	active, activeOK = s.cfg.ActiveHost()
	if !s.sameWorkspaceSessionLocked(session) || !activeOK || active.ID != ah.ID || !active.AddedAt.Equal(ah.AddedAt) || ctx.Err() != nil {
		s.mu.Unlock()
		return context.Canceled
	}
	if err == nil {
		s.workspaceKey = config.BindCredentials(resp.Token, noise)
		s.cfg.RememberWorkspaceInMemory(active, s.workspaceKey)
	} else {
		s.transientError = api.PresentError(err)
		s.mu.Unlock()
		s.notify()
		return err
	}
	s.mu.Unlock()
	if flushErr := s.cfg.FlushPrefs(); flushErr != nil {
		s.mu.Lock()
		s.transientError = api.PresentError(flushErr)
		s.mu.Unlock()
		s.notify()
		return flushErr
	}
	s.mu.Lock()
	s.transientError = ""
	s.statusMessage = i18n.T("state.toast.token_rotated")
	s.mu.Unlock()
	s.notify()
	return nil
}

// UnpairHost revokes the remote Companion device (best-effort) and deletes the saved profile.
func (s *AppStore) UnpairHost(ctx context.Context, hostID string) error {
	ctx = s.beginSelection(ctx)
	if ctx.Err() != nil {
		return ctx.Err()
	}
	host, ok := s.cfg.Host(hostID)
	if !ok {
		return nil
	}
	unpairCtx, unpairCancel := context.WithTimeout(ctx, 3*time.Second)
	defer unpairCancel()
	s.mu.RLock()
	activeHost, hasActive := s.cfg.ActiveHost()
	client := s.outboxSessionLocked().Client
	valid := s.selectionCurrentLocked(ctx)
	s.mu.RUnlock()
	if !valid {
		return context.Canceled
	}
	if hasActive && activeHost.ID == hostID {
		if client != nil {
			if host.Mode == config.HostModeCompanion {
				_, _ = client.UnpairCompanion(unpairCtx)
			} else if host.Mode == config.HostModeRelay {
				_ = client.DeletePhonePushGrant(unpairCtx)
			} else {
				_ = client.Logout(unpairCtx)
			}
		}
	} else {
		s.bestEffortRemoteUnpairInactive(unpairCtx, host)
	}
	s.pairingMu.Lock()
	s.mu.RLock()
	valid = s.selectionCurrentLocked(ctx)
	s.mu.RUnlock()
	active, ok := s.cfg.ActiveHost()
	s.pairingMu.Unlock()
	if !valid {
		return context.Canceled
	}
	err := s.cfg.RemoveHost(hostID)
	s.pairingMu.Lock()
	s.mu.Lock()
	if err == nil {
		delete(s.hostProbes, hostID)
	}
	if ok && active.ID == hostID {
		s.disconnectLocked()
	} else {
		s.mu.Unlock()
	}
	s.pairingMu.Unlock()
	if err != nil {
		s.SetTransientError(api.PresentError(err))
		return err
	}
	s.ClearTransientError()
	s.SetStatusMessage(i18n.Tf("state.toast.removed_host", map[string]any{"name": host.Name}))
	return nil
}
