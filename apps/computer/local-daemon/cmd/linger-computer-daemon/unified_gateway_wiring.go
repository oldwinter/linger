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

type piSpecLookup interface {
	PiSpecForModel(piModel string) (localmodels.DirectPiModelSpec, bool)
}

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
	out := make([]unifiedgateway.ModelInfo, 0, len(snap.Models))
	for _, m := range snap.Models {
		out = append(out, buildGatewayModelInfo(m, a.library))
	}
	return out
}

func (a *localModelsCatalogAdapter) ResolveModel(ctx context.Context, requestedID string) (unifiedgateway.ModelInfo, bool) {
	model, found, _ := unifiedgateway.ResolveUniqueModel(a.ListModels(ctx), requestedID)
	return model, found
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

// buildGatewayModelInfo resolves direct serving metadata strictly by exact
// normalized PiModel via Library.PiSpecForModel — never by BaseURL fallback —
// so multiple models sharing an oMLX endpoint (e.g. 127.0.0.1:8000) can never
// cross-route or expose a hidden model under another model's identity.
func buildGatewayModelInfo(m wire.LocalModel, lookup piSpecLookup) unifiedgateway.ModelInfo {
	name := strings.TrimSpace(m.DisplayName)
	if name == "" {
		name = strings.TrimSpace(m.Name)
	}
	if name == "" {
		name = m.ID
	}
	normalizedPiModel := localmodels.NormalizeLocalPiModel(m.PiModel)
	installed := m.State == "loaded" || m.State == "idle" || m.State == "loading"
	info := unifiedgateway.ModelInfo{
		ID:             m.ID,
		Name:           name,
		PiModel:        normalizedPiModel,
		State:          m.State,
		Engine:         m.Engine,
		ContextTokens:  m.ContextTokens,
		Vision:         m.Vision,
		Reasoning:      slices.Contains(m.Capabilities, "reasoning") || slices.Contains(m.Capabilities, "thinking"),
		MaxConcurrency: resolveModelConcurrency(m),
		Installed:      installed,
	}
	if lookup != nil && normalizedPiModel != "" {
		if spec, ok := lookup.PiSpecForModel(normalizedPiModel); ok {
			info.BaseURL = strings.TrimSpace(spec.BaseURL)
			info.ServedModel = strings.TrimSpace(spec.Model)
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
		}
	}
	return info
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
