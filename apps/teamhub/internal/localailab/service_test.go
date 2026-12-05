package localailab

import (
	"context"
	"errors"
	"math"
	"sync"
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

type fakeConfigStore struct {
	mu      sync.Mutex
	privacy map[string]store.LocalPrivacyRouterConfig
	mesh    map[string]store.LocalComputeMeshConfig
}

func (f *fakeConfigStore) GetLocalPrivacyRouterConfig(_ context.Context, arg store.GetLocalPrivacyRouterConfigParams) (store.LocalPrivacyRouterConfig, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	row, ok := f.privacy[arg.TenantID+"::"+arg.ComputerID]
	if !ok {
		return store.LocalPrivacyRouterConfig{}, pgx.ErrNoRows
	}
	return row, nil
}

func (f *fakeConfigStore) UpsertLocalPrivacyRouterConfig(_ context.Context, arg store.UpsertLocalPrivacyRouterConfigParams) (store.LocalPrivacyRouterConfig, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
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
	f.mu.Lock()
	defer f.mu.Unlock()
	row, ok := f.mesh[computerID]
	if !ok {
		return store.LocalComputeMeshConfig{}, pgx.ErrNoRows
	}
	return row, nil
}

func (f *fakeConfigStore) UpsertLocalComputeMeshConfig(_ context.Context, arg store.UpsertLocalComputeMeshConfigParams) (store.LocalComputeMeshConfig, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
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

func TestLocalAiLabTenantIsolationAndKeyCollisionResistance(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	svc := NewService(nil)

	// Pairs ("a", "b::c") and ("a::b", "c") previously collided on "a::b::c".
	cfgA, err := svc.GetPrivacyRouterConfig(ctx, "a", "b::c")
	if err != nil {
		t.Fatalf("get cfgA: %v", err)
	}
	cfgA.Policy.Mode = "strict"
	cfgA.Glossary = []GlossaryEntry{{Term: "TenantASecret", Category: "CUSTOM_TERM"}}
	if _, err := svc.SavePrivacyRouterConfig(ctx, cfgA); err != nil {
		t.Fatalf("save cfgA: %v", err)
	}

	cfgB, err := svc.GetPrivacyRouterConfig(ctx, "a::b", "c")
	if err != nil {
		t.Fatalf("get cfgB: %v", err)
	}
	if cfgB.Policy.Mode != "standard" || len(cfgB.Glossary) != 0 {
		t.Fatalf("cross-tenant key collision leaked tenant A config into tenant B: %+v", cfgB)
	}

	// Invalid / empty / traversal tenant and computer IDs must be rejected.
	badIDs := []string{"", "   ", "../evil", "tenant/1", "comp\\1", "id\x00bad", "id?query"}
	for _, bad := range badIDs {
		if _, err := svc.GetPrivacyRouterConfig(ctx, bad, "comp_1"); !errors.Is(err, ErrInvalidInput) {
			t.Fatalf("expected ErrInvalidInput for tenant %q, got %v", bad, err)
		}
		if _, err := svc.GetPrivacyRouterConfig(ctx, "tenant_1", bad); !errors.Is(err, ErrInvalidInput) {
			t.Fatalf("expected ErrInvalidInput for computer %q, got %v", bad, err)
		}
		if _, err := svc.GetComputeMeshConfig(ctx, bad); !errors.Is(err, ErrInvalidInput) {
			t.Fatalf("expected ErrInvalidInput for mesh computer %q, got %v", bad, err)
		}
		if _, err := svc.SetComputeMeshGameMode(ctx, bad, true); !errors.Is(err, ErrInvalidInput) {
			t.Fatalf("expected ErrInvalidInput for set mesh computer %q, got %v", bad, err)
		}
	}
}

func TestLocalAiLabValidationAndFailClosedAirlock(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	svc := NewService(nil)

	base, err := svc.GetPrivacyRouterConfig(ctx, "tenant_1", "comp_1")
	if err != nil {
		t.Fatalf("get base: %v", err)
	}

	// Unsupported policy mode is rejected.
	badMode := clonePrivacyRouterConfig(base)
	badMode.Policy.Mode = "bypass_all"
	if _, err := svc.SavePrivacyRouterConfig(ctx, badMode); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for bad mode, got %v", err)
	}

	// Negative MaxHighRiskBeforeBlock is rejected.
	negRisk := clonePrivacyRouterConfig(base)
	negRisk.Policy.MaxHighRiskBeforeBlock = -1
	if _, err := svc.SavePrivacyRouterConfig(ctx, negRisk); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for negative threshold, got %v", err)
	}

	// Unknown taskKind and unsupported tier are rejected.
	badKind := clonePrivacyRouterConfig(base)
	badKind.RoutingPolicies["__proto__"] = TaskRoutingPolicy{Tier: "local_only"}
	if _, err := svc.SavePrivacyRouterConfig(ctx, badKind); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for unknown taskKind, got %v", err)
	}

	badTier := clonePrivacyRouterConfig(base)
	p := badTier.RoutingPolicies["deep_coding"]
	p.Tier = "cloud_unfiltered"
	badTier.RoutingPolicies["deep_coding"] = p
	if _, err := svc.SavePrivacyRouterConfig(ctx, badTier); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for unknown tier, got %v", err)
	}

	// NaN MinConfidence is rejected.
	nanConf := clonePrivacyRouterConfig(base)
	pNan := nanConf.RoutingPolicies["deep_coding"]
	pNan.MinConfidence = math.NaN()
	nanConf.RoutingPolicies["deep_coding"] = pNan
	if _, err := svc.SavePrivacyRouterConfig(ctx, nanConf); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for NaN confidence, got %v", err)
	}

	// Invalid ReferenceModelID (leading dash or whitespace) is rejected.
	badModel := clonePrivacyRouterConfig(base)
	badModel.ReferenceModelID = "--evil-flag"
	if _, err := svc.SavePrivacyRouterConfig(ctx, badModel); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for leading-dash model ID, got %v", err)
	}

	// Oversized glossary is rejected.
	hugeGlossary := clonePrivacyRouterConfig(base)
	hugeGlossary.Glossary = make([]GlossaryEntry, maxGlossaryEntries+1)
	for i := range hugeGlossary.Glossary {
		hugeGlossary.Glossary[i] = GlossaryEntry{Term: "term", Category: "CUSTOM_TERM"}
	}
	if _, err := svc.SavePrivacyRouterConfig(ctx, hugeGlossary); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for oversized glossary, got %v", err)
	}

	// cloud_with_airlock forces RequirePrivacyAirlockOnCloud=true fail-closed.
	downgrade := clonePrivacyRouterConfig(base)
	dc := downgrade.RoutingPolicies["deep_coding"]
	dc.Tier = "cloud_with_airlock"
	dc.RequirePrivacyAirlockOnCloud = false
	downgrade.RoutingPolicies["deep_coding"] = dc
	saved, err := svc.SavePrivacyRouterConfig(ctx, downgrade)
	if err != nil {
		t.Fatalf("save cloud_with_airlock: %v", err)
	}
	if !saved.RoutingPolicies["deep_coding"].RequirePrivacyAirlockOnCloud {
		t.Fatalf("cloud_with_airlock must force RequirePrivacyAirlockOnCloud=true")
	}
}

func TestLocalAiLabDecodeCorruptedDBRowFailsClosed(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	st := &fakeConfigStore{
		privacy: map[string]store.LocalPrivacyRouterConfig{
			"tenant_1::comp_1": {
				TenantID:            "tenant_1",
				ComputerID:          "comp_1",
				PolicyJson:          []byte(`{"mode":"evil_mode","block_categories":["PRIVATE_KEY","bad cat!"],"max_high_risk_before_block":-5}`),
				GlossaryJson:        []byte(`[{"term":"ValidTerm","category":"CUSTOM_TERM"},{"term":"bad\u0000term","category":"CUSTOM_TERM"}]`),
				RoutingPoliciesJson: []byte(`{"deep_coding":{"tier":"cloud_with_airlock","latencyBudgetMs":-1,"minConfidence":5.0,"requirePrivacyAirlockOnCloud":false},"evil_kind":{"tier":"cloud_direct"}}`),
				ReferenceModelID:    "--bad-model",
			},
		},
		mesh: map[string]store.LocalComputeMeshConfig{},
	}
	svc := NewService(st)
	cfg, err := svc.GetPrivacyRouterConfig(ctx, "tenant_1", "comp_1")
	if err != nil {
		t.Fatalf("GetPrivacyRouterConfig: %v", err)
	}
	if cfg.Policy.Mode != "standard" {
		t.Fatalf("invalid stored mode should fall back to standard, got %q", cfg.Policy.Mode)
	}
	if cfg.Policy.MaxHighRiskBeforeBlock != 0 {
		t.Fatalf("negative threshold should fall back to 0, got %d", cfg.Policy.MaxHighRiskBeforeBlock)
	}
	if len(cfg.Policy.BlockCategories) != 1 || cfg.Policy.BlockCategories[0] != "PRIVATE_KEY" {
		t.Fatalf("unexpected sanitized block categories: %v", cfg.Policy.BlockCategories)
	}
	if len(cfg.Glossary) != 1 || cfg.Glossary[0].Term != "ValidTerm" {
		t.Fatalf("unexpected sanitized glossary: %+v", cfg.Glossary)
	}
	if _, exists := cfg.RoutingPolicies["evil_kind"]; exists {
		t.Fatalf("unknown routing taskKind must be dropped on decode")
	}
	dc := cfg.RoutingPolicies["deep_coding"]
	if !dc.RequirePrivacyAirlockOnCloud || dc.LatencyBudgetMs <= 0 || dc.MinConfidence < 0 || dc.MinConfidence > 1 {
		t.Fatalf("corrupted routing policy was not normalized fail-closed: %+v", dc)
	}
	if cfg.ReferenceModelID != "claude-sonnet-4-5" {
		t.Fatalf("invalid stored reference model should fall back to default, got %q", cfg.ReferenceModelID)
	}
}

func TestLocalAiLabInMemoryConcurrentAccessIsRaceFree(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	svc := NewService(nil)

	const workers = 12
	const iterations = 40
	var wg sync.WaitGroup
	wg.Add(workers)
	for w := 0; w < workers; w++ {
		go func(id int) {
			defer wg.Done()
			for i := 0; i < iterations; i++ {
				cfg, err := svc.GetPrivacyRouterConfig(ctx, "tenant_race", "comp_race")
				if err != nil {
					t.Errorf("worker %d get: %v", id, err)
					return
				}
				// Mutate returned map and slices aggressively to ensure deep copy isolation.
				cfg.Policy.Mode = "strict"
				cfg.Policy.BlockCategories = append(cfg.Policy.BlockCategories, "EMAIL")
				cfg.Glossary = append(cfg.Glossary, GlossaryEntry{Term: "Codename", Category: "CUSTOM_TERM"})
				p := cfg.RoutingPolicies["meeting_notes"]
				p.Tier = "local_only"
				cfg.RoutingPolicies["meeting_notes"] = p

				saved, err := svc.SavePrivacyRouterConfig(ctx, cfg)
				if err != nil {
					t.Errorf("worker %d save: %v", id, err)
					return
				}
				// Mutate returned saved object after Save returns.
				saved.RoutingPolicies["meeting_notes"] = TaskRoutingPolicy{Tier: "cloud_direct"}
				if len(saved.Policy.BlockCategories) > 0 {
					saved.Policy.BlockCategories[0] = "MUTATED"
				}
			}
		}(w)
	}
	wg.Wait()

	// Cancelled context must be honored on in-memory operations.
	cancelledCtx, cancel := context.WithCancel(ctx)
	cancel()
	if _, err := svc.GetPrivacyRouterConfig(cancelledCtx, "tenant_race", "comp_race"); !errors.Is(err, context.Canceled) {
		t.Fatalf("expected context.Canceled, got %v", err)
	}
}
