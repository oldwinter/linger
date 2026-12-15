package app

import (
	"crypto/hkdf"
	"crypto/sha256"
	"encoding/base64"
	"fmt"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/secretbox"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/webhook"
)

const (
	webhookSecretBoxSalt = "simplexai/webhook-secret-box/v1"
	webhookSecretBoxInfo = "webhook-secrets"
)

// registerWebhooks builds the inbound webhook gateway backed by AES-256-GCM
// secret storage and the proactive event service.
func (a *App) registerWebhooks(cfg config.Config) error {
	box, err := webhookSecretBox(cfg)
	if err != nil {
		return err
	}
	a.webhooks = webhook.New(a.pool, box, a.proactive)
	if a.composioClient != nil {
		a.webhooks.SetOAuthProvisioning(a.composioClient, cfg.PublicWebURL, &a.activity.ledger)
	}
	return nil
}

// webhookSecretBox prefers TEAMHUB_SECRET_ENCRYPTION_KEY and falls back to an
// HKDF-derived 32-byte key from LINGER_SECRET_SEED (cfg.SigningKey) so
// self-hosted installs with a stable seed can seal webhook secrets across
// restarts. Without either key it returns nil so the service reports storage
// unavailable instead of sealing secrets with an ephemeral key.
func webhookSecretBox(cfg config.Config) (*secretbox.Box, error) {
	if cfg.ExternalApps.SecretEncryptionKey != "" {
		return secretBox(cfg.ExternalApps.SecretEncryptionKey)
	}
	if cfg.SigningKey == "" {
		return nil, nil
	}
	derived, err := hkdf.Key(sha256.New, []byte(cfg.SigningKey), []byte(webhookSecretBoxSalt), webhookSecretBoxInfo, 32)
	if err != nil {
		return nil, fmt.Errorf("derive webhook secret encryption key: %w", err)
	}
	return secretbox.New(base64.StdEncoding.EncodeToString(derived))
}
