package app

import (
	"crypto/hkdf"
	"crypto/sha256"
	"encoding/base64"
	"fmt"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/externalchannel"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/secretbox"
)

const (
	externalChannelHKDFSalt = "simplexai/external-channel-box/v1"
	externalChannelHKDFInfo = "external-channel-box-key"
)

// registerExternalChannels builds the external channel ACL and bidirectional
// bridge service, installs its attribution resolver on agentConnectedApps so
// non-Owner external triggers always lock approval to the Sponsor and apply
// the deterministic attribution watermark, and configures the optional
// persistent outbound Relay connector tunnel when configured.
func (a *App) registerExternalChannels(cfg config.Config) error {
	box, err := externalChannelSecretBox(cfg)
	if err != nil {
		return err
	}
	a.externalChannels = externalchannel.New(a.pool, box, a.typedCards, cfg.PublicWebURL)
	a.externalAttribution = a.externalChannels
	if a.agentConnectedApps != nil {
		a.agentConnectedApps.SetExternalAttributionResolver(a.externalChannels)
	}
	if !cfg.ExternalChannels.TunnelEnabled() {
		return nil
	}
	hostID := a.resolveConnectorRelayHostID(cfg)
	tunnel, err := externalchannel.NewTunnelClient(externalchannel.TunnelConfig{
		RelayBaseURL:     cfg.ExternalChannels.RelayURL,
		HostID:           hostID,
		IngressSecret:    cfg.ExternalChannels.RelaySecret,
		PinnedSPKISHA256: cfg.ExternalChannels.RelaySPKIPins,
		Ingest:           a.externalChannels.IngestInbound,
		Routes:           a.externalChannels.ListActiveRelayRoutes,
		Logger:           a.logger,
		ActivityLedger:   &a.activity.ledger,
	})
	if err != nil {
		return fmt.Errorf("configure external channel relay tunnel: %w", err)
	}
	a.externalChannelTunnel = tunnel
	a.externalChannels.SetOnBindingsChanged(tunnel.TriggerRouteSync)
	return nil
}

func (a *App) resolveConnectorRelayHostID(cfg config.Config) string {
	if cfg.ExternalChannels.RelayHostID != "" {
		return cfg.ExternalChannels.RelayHostID
	}
	if len(cfg.Mobile.StaticKeySecret) > 0 {
		return externalchannel.DeriveDeterministicHostID(cfg.Mobile.StaticKeySecret)
	}
	if len(a.signingKey) > 0 {
		return externalchannel.DeriveDeterministicHostID(a.signingKey)
	}
	return externalchannel.DeriveDeterministicHostID(cfg.ExternalChannels.RelaySecret)
}

func externalChannelSecretBox(cfg config.Config) (*secretbox.Box, error) {
	if cfg.ExternalApps.SecretEncryptionKey != "" {
		return secretBox(cfg.ExternalApps.SecretEncryptionKey)
	}
	if cfg.SigningKey == "" {
		return nil, nil
	}
	derived, err := hkdf.Key(sha256.New, []byte(cfg.SigningKey), []byte(externalChannelHKDFSalt), externalChannelHKDFInfo, 32)
	if err != nil {
		return nil, fmt.Errorf("derive external channel secret encryption key: %w", err)
	}
	return secretbox.New(base64.StdEncoding.EncodeToString(derived))
}
