package main

import (
	"context"
	"log/slog"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/unifiedgateway"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

type localModelsCatalogAdapter struct {
	library *localmodels.Library
}

func (a *localModelsCatalogAdapter) ListModels(_ context.Context) []unifiedgateway.ModelInfo {
	if a == nil || a.library == nil {
		return nil
	}
	snap := a.library.Snapshot()
	if snap == nil || !snap.Available {
		return nil
	}
	specs := a.library.Specs()
	out := make([]unifiedgateway.ModelInfo, 0, len(snap.Models))
	for _, m := range snap.Models {
		out = append(out, buildGatewayModelInfo(m, specs))
	}
	return out
}

func (a *localModelsCatalogAdapter) ResolveModel(ctx context.Context, requestedID string) (unifiedgateway.ModelInfo, bool) {
	for _, m := range a.ListModels(ctx) {
		if unifiedgateway.MatchModelID(m, requestedID) {
			return m, true
		}
	}
	return unifiedgateway.ModelInfo{}, false
}

func (a *localModelsCatalogAdapter) EnsureLoaded(ctx context.Context, modelID string) error {
	if a == nil || a.library == nil {
		return nil
	}
	return a.library.EnsureLoadedByID(ctx, modelID)
}

func (a *localModelsCatalogAdapter) AcquireLease(piModel string) (func(), bool) {
	if a == nil || a.library == nil {
		return func() {}, false
	}
	_, release, ok := a.library.AcquireUseChecked(piModel)
	return release, ok
}

func buildGatewayModelInfo(m wire.LocalModel, specs []localmodels.DirectPiModelSpec) unifiedgateway.ModelInfo {
	name := strings.TrimSpace(m.DisplayName)
	if name == "" {
		name = strings.TrimSpace(m.Name)
	}
	if name == "" {
		name = m.ID
	}
	installed := m.State == "loaded" || m.State == "idle" || m.State == "loading"
	info := unifiedgateway.ModelInfo{
		ID:             m.ID,
		Name:           name,
		PiModel:        localmodels.NormalizeLocalPiModel(m.PiModel),
		State:          m.State,
		Engine:         m.Engine,
		ContextTokens:  m.ContextTokens,
		Vision:         m.Vision,
		Reasoning:      slices.Contains(m.Capabilities, "reasoning") || slices.Contains(m.Capabilities, "thinking"),
		MaxConcurrency: resolveModelConcurrency(m),
		Installed:      installed,
	}
	if m.Endpoint != nil {
		info.BaseURL = strings.TrimSpace(m.Endpoint.BaseURL)
	}
	for _, spec := range specs {
		if sameSpecForModel(spec, m) {
			if info.BaseURL == "" {
				info.BaseURL = strings.TrimSpace(spec.BaseURL)
			}
			if info.ServedModel == "" {
				info.ServedModel = strings.TrimSpace(spec.Model)
			}
			if spec.ContextTokens > 0 && info.ContextTokens == 0 {
				info.ContextTokens = spec.ContextTokens
			}
			if spec.Vision {
				info.Vision = true
			}
			if len(spec.Efforts) > 0 {
				info.Efforts = slices.Clone(spec.Efforts)
				info.Reasoning = true
			}
			info.DefaultEffort = spec.DefaultEffort
			info.ThinkingControl = spec.ThinkingControl
			info.APIKey = resolveGatewaySpecAPIKey(spec)
			break
		}
	}
	if info.ServedModel == "" {
		info.ServedModel = info.ID
	}
	return info
}

func sameSpecForModel(spec localmodels.DirectPiModelSpec, m wire.LocalModel) bool {
	if m.PiModel != "" && strings.EqualFold(localmodels.NormalizeLocalPiModel(spec.PiModel), localmodels.NormalizeLocalPiModel(m.PiModel)) {
		return true
	}
	if m.Endpoint != nil && m.Endpoint.BaseURL != "" && strings.EqualFold(strings.TrimRight(strings.TrimSpace(spec.BaseURL), "/"), strings.TrimRight(strings.TrimSpace(m.Endpoint.BaseURL), "/")) {
		return true
	}
	return strings.EqualFold(strings.TrimSpace(spec.Model), strings.TrimSpace(m.ID))
}

func resolveModelConcurrency(m wire.LocalModel) int {
	if m.Concurrency != nil && *m.Concurrency > 0 {
		return int(*m.Concurrency)
	}
	if m.EffectivePosture != nil && m.EffectivePosture.Slots > 0 {
		return int(m.EffectivePosture.Slots)
	}
	if strings.EqualFold(strings.TrimSpace(m.Engine), "omlx") {
		return localmodels.OMLXDefaultMaxConcurrentRequests
	}
	// Conservative default of 1 for unprobed / small-VRAM local engines.
	return 1
}

func resolveGatewaySpecAPIKey(spec localmodels.DirectPiModelSpec) string {
	if key := strings.TrimSpace(spec.APIKey); key != "" {
		return key
	}
	path := strings.TrimSpace(spec.APIKeyFile)
	if path == "" || !filepath.IsAbs(path) {
		return ""
	}
	info, err := os.Lstat(path)
	if err != nil || !info.Mode().IsRegular() || info.Size() > 64<<10 {
		return ""
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(raw))
}

func newDaemonUnifiedGateway(stateDir string, localModels *localmodels.Library) (*unifiedgateway.Service, http.Handler) {
	svc, err := unifiedgateway.NewService(unifiedgateway.Options{
		StateDirectory: stateDir,
		Catalog:        &localModelsCatalogAdapter{library: localModels},
	})
	if err != nil {
		slog.Warn("unified_gateway.init_failed", "error", err)
		return nil, nil
	}
	if err := svc.StartIfEnabled(); err != nil {
		slog.Warn("unified_gateway.autostart_failed", "error", err)
	}
	return svc, svc.ControlHTTPHandler()
}
