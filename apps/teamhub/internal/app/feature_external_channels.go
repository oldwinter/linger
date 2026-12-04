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
// bridge service and installs its attribution resolver on agentConnectedApps
// so non-Owner external triggers always lock approval to the Sponsor and apply
// the deterministic attribution watermark.
func (a *App) registerExternalChannels(cfg config.Config) error {
	box, err := externalChannelSecretBox(cfg)
	if err != nil {
		return err
	}
	a.externalChannels = externalchannel.New(a.pool, box, a.typedCards, cfg.PublicWebURL)
	if a.agentConnectedApps != nil {
		a.agentConnectedApps.SetExternalAttributionResolver(a.externalChannels)
	}
	return nil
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
