package app

import (
	"context"
	"errors"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/companionclient"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	ent "github.com/simplexai-labs/linger/apps/teamhub/internal/enterprise/service"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/mobilegateway"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/mobilerelay"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/pairedphone"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/proactive"
	"github.com/simplexai-labs/linger/secguard-go/airgap"
)

type mobileRelayStore interface {
	Prepare(context.Context, string) error
	Enabled(context.Context) (bool, error)
	SetAllEnabled(context.Context, bool) (bool, error)
	List(context.Context) ([]mobilerelay.Node, error)
	Create(context.Context, string, string, bool) (mobilerelay.Node, error)
	SetEnabled(context.Context, string, bool) (mobilerelay.Node, error)
	Remove(context.Context, string) error
}

// registerMobile builds the Paired Phones store and, when the deployment has a
// secret seed, the Mobile Gateway. The Gateway dispatches into a.handler,
// which New builds after the features, so it resolves it per request. Its
// Relay nodes come from the stored list once the workers start.
func (a *App) registerMobile(cfg config.MobileConfig) {
	var reviewInvite *pairedphone.ReviewInvite
	if cfg.ReviewInvite.Token != "" {
		parsed, err := pairedphone.NewReviewInvite(
			cfg.ReviewInvite.Token,
			cfg.ReviewInvite.AccountEmail,
			cfg.ReviewInvite.ExpiresAt,
		)
		if err != nil {
			a.logger.Error("mobile.review_invite_invalid", "error", err)
		} else {
			reviewInvite = parsed
		}
	}
	a.pairedPhones = pairedphone.NewWithReviewInvite(a.pool, reviewInvite)
	a.pairedPhones.SetSessionLifetimePolicy(a.enterpriseSessionMaxLifetime)
	if a.cfg.Enterprise.Mode {
		a.pairedPhones.SetAccountAccessChecker(a.checkMobilePhoneAccountAccess)
	}
	a.mobileRelays = mobilerelay.New(a.pool)
	a.mobileRelayEnvironment = cfg.RelayURL
	a.mobileRelayLinksOff = cfg.RelayLinksOff
	a.mobilePushServiceURL = cfg.PushServiceURL
	if len(cfg.StaticKeySecret) == 0 {
		return
	}
	key, err := mobilegateway.NewStaticKey(cfg.StaticKeySecret)
	if err != nil {
		a.logger.Error("mobile.gateway_unavailable", "error", err)
		return
	}
	manualHostsPath := ""
	tunnelPath := ""
	relayChainPath := ""
	if strings.TrimSpace(a.cfg.AirgapHome) != "" {
		manualHostsPath = filepath.Join(strings.TrimSpace(a.cfg.AirgapHome), "mobile-virtual-net-hosts.json")
		tunnelPath = filepath.Join(strings.TrimSpace(a.cfg.AirgapHome), "mobile-intranet-tunnel.json")
		relayChainPath = filepath.Join(strings.TrimSpace(a.cfg.AirgapHome), "mobile-relay-chain.json")
	}
	a.mobileGateway = mobilegateway.New(mobilegateway.Config{
		Key:                       key,
		ComputerName:              computerName(),
		LANAddress:                cfg.LANAddress,
		VoiceBridgeURL:            voiceBridgeURL(a.cfg.NodeServicesURL),
		VoiceBridgeToken:          a.cfg.NodeServicesInternalToken,
		ActivityLedger:            &a.activity.ledger,
		ManualVirtualNetHostsPath: manualHostsPath,
		TunnelSettingsPath:        tunnelPath,
		RelayChainSettingsPath:    relayChainPath,
		TunnelOwner:               a.intranetTunnelOwner,
		ValidateSession:           a.validateMobilePhoneSession,
		AirGapped: func() bool {
			return airgap.Enabled() || a.isCompanionAirGapped(context.Background())
		},
	}, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		a.handler.ServeHTTP(w, r)
	}), a.pairedPhones, a.logger)
	if a.proactive != nil {
		a.proactive.SetBlockedTerminalPushEnqueuer(proactive.EnqueueBlockedTerminalPushTx)
	}
}

// checkMobilePhoneAccountAccess verifies that accountID still holds an active
// enterprise membership in tenantID before Paired Phone pairing, approval, or
// Noise session resume can proceed.
func (a *App) checkMobilePhoneAccountAccess(ctx context.Context, tenantID, accountID string) error {
	if a == nil || !a.cfg.Enterprise.Mode {
		return nil
	}
	if a.enterprise == nil {
		return errors.New("enterprise service is not configured")
	}
	if _, mErr := a.enterprise.ResolvePrincipalMembership(ctx, tenantID, accountID); mErr != nil {
		if errors.Is(mErr, ent.ErrMemberOffboarded) {
			return mobilegateway.ErrPhoneRevoked
		}
		if errors.Is(mErr, ent.ErrMemberSuspended) {
			return mobilegateway.ErrSessionExpired
		}
		return mErr
	}
	return nil
}

// validateMobilePhoneSession verifies that a live Paired Phone still holds an
// active, unclamped device Session, a non-removed paired_phones record, and
// active enterprise membership when enterprise mode is enabled. Any error or
// inactive state fails closed so privileged socket streams and live Noise
// connections never outlive session revocation, policy tightening, or
// member offboarding.
func (a *App) validateMobilePhoneSession(ctx context.Context, phone mobilegateway.Phone) (mobilegateway.SessionStatus, error) {
	if phone.Pending || phone.ID == "" || len(phone.SessionDigest) == 0 || a.pairedPhones == nil || a.sessions == nil {
		return mobilegateway.SessionStatus{}, mobilegateway.ErrSessionExpired
	}
	sess, err := a.activeStreamSession(ctx, phone.SessionDigest)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return mobilegateway.SessionStatus{}, mobilegateway.ErrSessionExpired
		}
		return mobilegateway.SessionStatus{}, err
	}
	if sess.ID == "" || sess.AccountID == "" {
		return mobilegateway.SessionStatus{}, mobilegateway.ErrSessionExpired
	}
	if a.cfg.Enterprise.Mode {
		if a.enterprise == nil {
			return mobilegateway.SessionStatus{}, errors.New("enterprise service is not configured")
		}
		if _, mErr := a.enterprise.ResolvePrincipalMembership(ctx, sess.HumanTenantID, sess.AccountID); mErr != nil {
			if errors.Is(mErr, ent.ErrMemberOffboarded) || errors.Is(mErr, ent.ErrMemberSuspended) {
				return mobilegateway.SessionStatus{}, mobilegateway.ErrPhoneRevoked
			}
			return mobilegateway.SessionStatus{}, mErr
		}
	}
	pairedPhoneID, err := a.pairedPhones.PhoneForSession(ctx, sess.ID)
	if err != nil {
		if errors.Is(err, pairedphone.ErrNotFound) {
			return mobilegateway.SessionStatus{}, mobilegateway.ErrPhoneRevoked
		}
		return mobilegateway.SessionStatus{}, err
	}
	if pairedPhoneID != phone.ID {
		return mobilegateway.SessionStatus{}, mobilegateway.ErrPhoneRevoked
	}
	return mobilegateway.SessionStatus{
		AccountID: sess.AccountID,
		SessionID: sess.ID,
		ExpiresAt: sess.ExpiresAt.Time.UTC(),
	}, nil
}

// startMobileRelays seeds an explicit operator URL, then reconciles links.
func (a *App) startMobileRelays(ctx context.Context) {
	if a.mobileRelayLinksOff {
		a.syncMobileRelays(ctx)
		return
	}
	if err := a.mobileRelays.Prepare(ctx, a.mobileRelayEnvironment); err != nil {
		a.logger.Error("mobile.relays_unavailable", "error", err)
	}
	a.syncMobileRelays(ctx)
}

// syncMobileRelays hands the Gateway the enabled nodes after the list
// changed, enforcing Air-Gapped hard-disconnect and injecting any enabled
// LingerX Companion Relay node with its StaticPublicKey and SPKIPins.
func (a *App) syncMobileRelays(ctx context.Context) {
	if a.mobileGateway == nil {
		return
	}
	a.mobileRelaySync.Lock()
	defer a.mobileRelaySync.Unlock()
	// The change is already stored; a caller that stops waiting must not
	// leave the Gateway on the old list.
	noCancel := context.WithoutCancel(ctx)
	if a.mobileGateway.ApplyRelayRestrictions(a.isCompanionAirGapped(noCancel), a.mobileRelayLinksOff) {
		return
	}
	// Reconcile or clear the list before lifting a previous flight-mode
	// block, including when preferences are disabled or unavailable.
	defer a.mobileGateway.SetAirGapped(false)
	// The deployment switch also governs Companion. Drop stale links if
	// preferences cannot be read rather than dialing with unknown consent.
	if a.mobileRelays == nil {
		a.mobileGateway.SetRelays(nil)
		return
	}
	enabled, err := a.mobileRelays.Enabled(noCancel)
	if err != nil || !enabled {
		if err != nil {
			a.logger.Error("mobile.relays_unavailable", "error", err)
		}
		a.mobileGateway.SetRelays(nil)
		return
	}
	nodes, err := a.mobileRelays.List(noCancel)
	if err != nil {
		a.logger.Error("mobile.relays_unavailable", "error", err)
		a.mobileGateway.SetRelays(nil)
		return
	}
	relays := make([]mobilegateway.Relay, 0, len(nodes))
	seenURLs := map[string]struct{}{}
	for i, node := range nodes {
		origin, err := mobilerelay.NormalizeURL(node.URL)
		if err != nil {
			nodes[i].Enabled = false
			continue
		}
		nodes[i].URL = origin
		// An explicit opt-out also blocks a matching Companion advertisement.
		if !node.Enabled {
			seenURLs[origin] = struct{}{}
		}
	}
	if a.companion != nil {
		companionRelays, err := a.companion.ActiveRelayNodes(noCancel)
		if err != nil {
			a.logger.Error("companion.relays_unavailable", "error", err)
		} else {
			for _, node := range companionRelays {
				normalized, validErr := companionclient.ValidatePublicRelayURL(node.URL)
				if validErr != nil {
					continue
				}
				if _, dup := seenURLs[normalized]; dup {
					continue
				}
				seenURLs[normalized] = struct{}{}
				relays = append(relays, mobilegateway.Relay{
					ID:              "relay_companion",
					URL:             normalized,
					Label:           "LingerX Companion Relay",
					PublicOnly:      true,
					SPKIPins:        node.SPKIPins,
					StaticPublicKey: node.StaticPublicKey,
					AuthToken:       node.AuthToken,
				})
			}
		}
	}
	// Merge enabled host-configured hot-standby chain relays (carrying bare-IP
	// SHA-256 certificate pins and active-first priority order).
	for _, chainRelay := range a.mobileGateway.ActiveChainRelays() {
		if _, seen := seenURLs[chainRelay.URL]; seen {
			continue
		}
		seenURLs[chainRelay.URL] = struct{}{}
		relays = append(relays, chainRelay)
	}
	// Prefer a verified Companion identity over an unpinned duplicate.
	for _, node := range nodes {
		if _, seen := seenURLs[node.URL]; seen || !node.Enabled {
			continue
		}
		seenURLs[node.URL] = struct{}{}
		relays = append(relays, mobilegateway.Relay{ID: node.ID, URL: node.URL, Label: node.Label, PublicOnly: node.PublicOnly})
	}
	a.mobileGateway.SetRelays(relays)
}

// computerName is the name a phone shows for this computer.
func computerName() string {
	name, err := os.Hostname()
	if err != nil || strings.TrimSpace(name) == "" {
		return "Linger"
	}
	return strings.TrimSuffix(name, ".local")
}

// voiceBridgeURL is the Voice Bridge websocket on Node Services.
func voiceBridgeURL(nodeServicesURL string) string {
	parsed, err := url.Parse(nodeServicesURL)
	if err != nil || parsed.Host == "" {
		return ""
	}
	switch parsed.Scheme {
	case "https":
		parsed.Scheme = "wss"
	default:
		parsed.Scheme = "ws"
	}
	parsed.Path = "/v1/voice-bridge"
	return parsed.String()
}
