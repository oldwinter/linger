package localailab

import (
	"context"
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

type fakeConfigStore struct {
	privacy map[string]store.LocalPrivacyRouterConfig
	mesh    map[string]store.LocalComputeMeshConfig
}

func (f *fakeConfigStore) GetLocalPrivacyRouterConfig(_ context.Context, arg store.GetLocalPrivacyRouterConfigParams) (store.LocalPrivacyRouterConfig, error) {
	row, ok := f.privacy[arg.TenantID+"::"+arg.ComputerID]
	if !ok {
		return store.LocalPrivacyRouterConfig{}, pgx.ErrNoRows
	}
	return row, nil
}

func (f *fakeConfigStore) UpsertLocalPrivacyRouterConfig(_ context.Context, arg store.UpsertLocalPrivacyRouterConfigParams) (store.LocalPrivacyRouterConfig, error) {
	row := store.LocalPrivacyRouterConfig{
		TenantID:            arg.TenantID,
		ComputerID:          arg.ComputerID,
		PolicyJson:          arg.PolicyJson,
		GlossaryJson:        arg.GlossaryJson,
		RoutingPoliciesJson: arg.RoutingPoliciesJson,
		ReferenceModelID:    arg.ReferenceModelID,
	}
	f.privacy[arg.TenantID+"::"+arg.ComputerID] = row
	return row, nil
}

func (f *fakeConfigStore) GetLocalComputeMeshConfig(_ context.Context, computerID string) (store.LocalComputeMeshConfig, error) {
	row, ok := f.mesh[computerID]
	if !ok {
		return store.LocalComputeMeshConfig{}, pgx.ErrNoRows
	}
	return row, nil
}

func (f *fakeConfigStore) UpsertLocalComputeMeshConfig(_ context.Context, arg store.UpsertLocalComputeMeshConfigParams) (store.LocalComputeMeshConfig, error) {
	row := store.LocalComputeMeshConfig{
		ComputerID:      arg.ComputerID,
		GameModeEnabled: arg.GameModeEnabled,
	}
	f.mesh[arg.ComputerID] = row
	return row, nil
}

func TestLocalAiLabServicePersistence(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	svc := NewService(&fakeConfigStore{
		privacy: map[string]store.LocalPrivacyRouterConfig{},
		mesh:    map[string]store.LocalComputeMeshConfig{},
	})

	cfg, err := svc.GetPrivacyRouterConfig(ctx, "tenant_1", "comp_1")
	if err != nil {
		t.Fatalf("GetPrivacyRouterConfig defaults: %v", err)
	}
	if cfg.Policy.Mode != "standard" || cfg.ReferenceModelID != "claude-sonnet-4-5" {
		t.Fatalf("unexpected default config: %+v", cfg)
	}

	cfg.Policy.Mode = "strict"
	cfg.Glossary = []GlossaryEntry{{Term: "Project Nightingale", Category: "CUSTOM_TERM", WholeWord: true}}
	cfg.ReferenceModelID = "gpt-4o"
	saved, err := svc.SavePrivacyRouterConfig(ctx, cfg)
	if err != nil {
		t.Fatalf("SavePrivacyRouterConfig: %v", err)
	}
	if saved.Policy.Mode != "strict" || len(saved.Glossary) != 1 || saved.ReferenceModelID != "gpt-4o" {
		t.Fatalf("unexpected saved config: %+v", saved)
	}

	meshCfg, err := svc.SetComputeMeshGameMode(ctx, "comp_1", false)
	if err != nil {
		t.Fatalf("SetComputeMeshGameMode: %v", err)
	}
	if meshCfg.GameModeEnabled {
		t.Fatalf("expected game_mode_enabled=false")
	}
}
