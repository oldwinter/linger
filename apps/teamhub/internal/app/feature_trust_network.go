package app

import (
	"context"
	"crypto/hkdf"
	"crypto/sha256"
	"encoding/base64"
	"fmt"
	"strings"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/secretbox"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/trustnet"
	"github.com/simplexai-labs/linger/secguard-go/airgap"
)

const (
	trustNetSecretBoxSalt = "simplexai/trust-network-secret-box/v1"
	trustNetSecretBoxInfo = "trust-network-identity-and-payloads"
)

// registerTrustNetwork wires TeamHub's C-side E2EE Trusted Person A2A Network
// onto PostgreSQL (or a test-injected Service), Companion Cloud's blind relay,
// Air-Gapped Mode hard disconnect, Enterprise security policy locks, and the
// local Network Activity Monitor ledger.
func (a *App) registerTrustNetwork(cfg config.Config, deps Deps) error {
	if deps.TrustNetwork != nil {
		a.trustNet = deps.TrustNetwork
		return nil
	}
	box, err := trustNetworkSecretBox(cfg)
	if err != nil {
		return err
	}
	var repo trustnet.Repository
	if a.pool != nil {
		repo = trustnet.NewPostgresRepository(a.pool)
	} else {
		repo = trustnet.NewMemoryRepository()
	}
	a.trustNet = trustnet.NewService(repo, box, trustnet.Options{
		CompanionLink: a.resolveTrustNetworkCompanionLink,
		Ledger:        &a.activity.ledger,
		Logger:        a.logger,
	})
	return nil
}

func (a *App) resolveTrustNetworkCompanionLink(ctx context.Context, tenantID, accountID string) trustnet.CompanionLink {
	airGapped := airgap.Enabled()
	if !airGapped && a.cfg.Enterprise.Mode && a.enterprise != nil && strings.TrimSpace(tenantID) != "" {
		if pol, err := a.enterprise.GetSecurityPolicy(ctx, tenantID); err == nil {
			if pol.AirgapZeroEgress || !pol.AllowMobileRelay {
				airGapped = true
			}
		}
	}
	if airGapped {
		return trustnet.CompanionLink{AirGapped: true}
	}
	if a.companion == nil {
		return trustnet.CompanionLink{
			EndpointURL: strings.TrimRight(strings.TrimSpace(a.cfg.Companion.Endpoint), "/"),
			AirGapped:   a.cfg.Companion.AirGapped,
		}
	}
	endpointURL, relayURL, bearerToken, compAirGapped := a.companion.PeerRelayLink(ctx, tenantID, accountID)
	return trustnet.CompanionLink{
		EndpointURL: endpointURL,
		RelayURL:    relayURL,
		AuthToken:   bearerToken,
		AirGapped:   airGapped || compAirGapped,
	}
}

func trustNetworkSecretBox(cfg config.Config) (*secretbox.Box, error) {
	if strings.TrimSpace(cfg.ExternalApps.SecretEncryptionKey) != "" {
		return secretBox(cfg.ExternalApps.SecretEncryptionKey)
	}
	if cfg.SigningKey == "" {
		return nil, nil
	}
	derived, err := hkdf.Key(sha256.New, []byte(cfg.SigningKey), []byte(trustNetSecretBoxSalt), trustNetSecretBoxInfo, 32)
	if err != nil {
		return nil, fmt.Errorf("derive trust network secret encryption key: %w", err)
	}
	return secretbox.New(base64.StdEncoding.EncodeToString(derived))
}
