package app

import (
	"context"
	"crypto/hkdf"
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"fmt"
	"path"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/companionclient"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/document"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/secretbox"
	"github.com/simplexai-labs/linger/secguard-go/airgap"
)

const (
	companionSecretBoxSalt = "simplexai/companion-secret-box/v1"
	companionSecretBoxInfo = "companion-client-secrets"
)

// registerCompanion constructs TeamHub's local LingerX Companion engine backed
// by PostgreSQL state, AAD-bound secretbox encryption, networkactivity
// observability, and Agent Package v2.0 + Living Wiki sync adapters.
func (a *App) registerCompanion(cfg config.Config, deps Deps) error {
	box, err := companionSecretBox(cfg)
	if err != nil {
		return err
	}
	repo := companionclient.NewPostgresRepository(a.pool)
	adapters := []companionclient.SyncSourceAdapter{}
	if a.agentPackages != nil {
		adapters = append(adapters, companionclient.NewAgentPackageSyncAdapter(a.agentPackages))
	}
	adapters = append(adapters, companionclient.NewWikiSyncAdapter(appCompanionWikiBridge{app: a}))

	a.companion = companionclient.NewService(repo, box, companionclient.Options{
		DefaultEndpoint:      cfg.Companion.Endpoint,
		EnvAirGapped:         cfg.Companion.AirGapped,
		EnvEntitlementPubKey: cfg.Companion.EntitlementPublicKey,
		DefaultDeviceName:    computerName(),
		ActivityLedger:       &a.activity.ledger,
		ExternalAirGapChecker: func(ctx context.Context, tenantID, userID string) bool {
			return airgap.Enabled() || (deps.CompanionAirGapChecker != nil && deps.CompanionAirGapChecker(ctx, tenantID, userID))
		},
		Logger:   a.logger,
		Adapters: adapters,
	})
	return nil
}

// companionSecretBox prefers TEAMHUB_SECRET_ENCRYPTION_KEY and falls back to an
// HKDF-derived 32-byte key from LINGER_SECRET_SEED (cfg.SigningKey) so
// Companion session tokens, master keys, and entitlement tokens remain sealed
// with AAD across restarts. Without either key it returns nil so plaintext
// secrets are never stored.
func companionSecretBox(cfg config.Config) (*secretbox.Box, error) {
	if cfg.ExternalApps.SecretEncryptionKey != "" {
		return secretBox(cfg.ExternalApps.SecretEncryptionKey)
	}
	if cfg.SigningKey == "" {
		return nil, nil
	}
	derived, err := hkdf.Key(sha256.New, []byte(cfg.SigningKey), []byte(companionSecretBoxSalt), companionSecretBoxInfo, 32)
	if err != nil {
		return nil, fmt.Errorf("derive companion secret encryption key: %w", err)
	}
	return secretbox.New(base64.StdEncoding.EncodeToString(derived))
}

func (a *App) isCompanionAirGapped(ctx context.Context) bool {
	if airgap.Enabled() {
		return true
	}
	if a.companion != nil {
		return a.companion.IsAirGapped(ctx, "", "")
	}
	return a.cfg.Companion.AirGapped
}

type appCompanionWikiBridge struct {
	app *App
}

func (b appCompanionWikiBridge) ListWikiPages(ctx context.Context, tenantID, accountID string) ([]companionclient.SyncFile, error) {
	if b.app == nil {
		return nil, nil
	}
	syncStore := b.app.wikiSyncStore()
	wiki, err := syncStore.GetPersonalWiki(ctx, accountID, tenantID)
	if errors.Is(err, document.ErrNotFound) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	rev, err := syncStore.GetCurrentWikiDocumentRevision(ctx, wiki.OwnerActorID)
	if errors.Is(err, document.ErrNotFound) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	updatedAt := rev.PublishedAt.UTC()
	if updatedAt.IsZero() {
		updatedAt = time.Now().UTC()
	}
	var totalBytes int64
	out := make([]companionclient.SyncFile, 0, len(rev.Pages))
	for _, page := range rev.Pages {
		markdown, readErr := readWikiPageMarkdown(ctx, syncStore, wiki.OwnerActorID, rev.ID, page, &totalBytes)
		if readErr != nil {
			return nil, readErr
		}
		out = append(out, companionclient.SyncFile{
			Path:      page.PageKey,
			Content:   []byte(markdown),
			UpdatedAt: updatedAt,
		})
	}
	return out, nil
}

func (b appCompanionWikiBridge) WriteWikiPages(ctx context.Context, tenantID, accountID string, files []companionclient.SyncFile) error {
	if b.app == nil || b.app.documents == nil {
		return nil
	}
	syncStore := b.app.wikiSyncStore()
	wiki, err := syncStore.GetPersonalWiki(ctx, accountID, tenantID)
	if errors.Is(err, document.ErrNotFound) {
		return nil
	}
	if err != nil {
		return err
	}
	for _, f := range files {
		if f.Deleted {
			continue
		}
		cleanKey := strings.TrimLeft(strings.TrimSpace(f.Path), "/")
		if cleanKey == "" {
			continue
		}
		_, upsertErr := b.app.documents.UpsertMailWikiSource(ctx, document.UpsertWikiSourceInput{
			TenantID:     tenantID,
			OwnerActorID: wiki.OwnerActorID,
			SourceKey:    "companion-sync/" + cleanKey,
			Filename:     path.Base(cleanKey),
			Content:      f.Content,
		})
		if upsertErr != nil {
			return upsertErr
		}
	}
	return nil
}
