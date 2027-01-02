package main

import (
	"context"
	"encoding/json"
	"slices"
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/computerconfig"
	lingercontext "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/context"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/plugins"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
	localworkspace "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
)

type finalizedStartupSnapshot struct {
	rawDiscovered           provider.DiscoveryResult
	discovered              provider.DiscoveryResult
	providers               map[string]lingercontext.ProviderInstallation
	runtimes                []string
	diagnosticsJSON         json.RawMessage
	needsAntigravityRecheck bool
	ownerFP                 string
	hasOwnerFP              bool
	execInfo                localworkspace.AntigravityExecutableInspection
	hasExecInfo             bool
	antigravityWithdrawn    bool
}

// applyStartupAntigravityLKGCache validates the startup Antigravity executable
// and reconciles it with the persisted LKG cache fail-closed. Rejected OAuth
// falling back to API-key auth with an empty catalog, conflicting accounts,
// inconclusive identities, and withdrawn executables purge stale LKG state and
// never borrow host OAuth from env.
func applyStartupAntigravityLKGCache(discovered provider.DiscoveryResult, env map[string]string, cache *provider.AntigravityLKGCache) provider.DiscoveryResult {
	idx := slices.IndexFunc(discovered.Diagnostics, func(d provider.RuntimeDiagnostic) bool {
		return d.Type == "antigravity"
	})
	if idx < 0 {
		return discovered
	}
	diag := discovered.Diagnostics[idx]
	if diag.Status == "ready" || diag.Status == "error" {
		if _, execValid := provider.InspectAntigravityDiagnosticExecutable(diag); !execValid {
			if cache != nil {
				cache.Invalidate("antigravity")
			}
			diagnostics := slices.Clone(discovered.Diagnostics)
			diagnostics[idx] = provider.QuarantinedAntigravityDiagnostic(diag, true)
			return discovered.WithDiagnostics(diagnostics)
		}
	}
	if cache == nil {
		return discovered
	}
	preFP, preInc := localworkspace.AntigravityAccountIdentityFingerprintChecked(env)
	updated, applied := cache.ReconcileAntigravityDiagnostic(diag, env, "")
	if !applied {
		if diag.Status == "ready" && !diag.AccountObservationCached && !diag.AccountIdentityInconclusive &&
			strings.TrimSpace(diag.AntigravityObservedFingerprint) == "" {
			if postFP, postInc := localworkspace.AntigravityAccountIdentityFingerprintChecked(env); !preInc && !postInc && preFP != "" && preFP == postFP {
				diagnostics := slices.Clone(discovered.Diagnostics)
				diagnostics[idx].AntigravityObservedFingerprint = postFP
				return discovered.WithDiagnostics(diagnostics)
			}
		}
		return discovered
	}
	if updated.Status == "ready" && strings.TrimSpace(updated.AntigravityObservedFingerprint) == "" {
		if postFP, postInc := localworkspace.AntigravityAccountIdentityFingerprintChecked(env); !preInc && !postInc && preFP != "" && preFP == postFP {
			updated.AntigravityObservedFingerprint = postFP
		}
	}
	diagnostics := slices.Clone(discovered.Diagnostics)
	diagnostics[idx] = updated
	return discovered.WithDiagnostics(diagnostics)
}

// finalizeStartupDiscovery produces ONE finalized post-enrichment startup
// snapshot shared coherently by ProviderCatalog, runtimeInventory, Daemon,
// controlController, and RuntimeMonitor. If Antigravity's executable is
// replaced/withdrawn or its host identity shifts during startup enrichment,
// stale LKG is purged, both discovered and rawDiscovered are quarantined
// coherently, and needsAntigravityRecheck is set to trigger an immediate
// monitor recheck.
func finalizeStartupDiscovery(
	ctx context.Context,
	rawDiscovered provider.DiscoveryResult,
	shapeDiscovered func(provider.DiscoveryResult, plugins.Snapshot) provider.DiscoveryResult,
	pluginSnapshot plugins.Snapshot,
	providerEnvironment map[string]string,
	localModelsStateDir string,
	localPlugins *plugins.Manager,
	cache *provider.AntigravityLKGCache,
	standaloneGateway bool,
	readHostFP func(map[string]string) (string, bool),
) (finalizedStartupSnapshot, error) {
	if readHostFP == nil {
		readHostFP = localworkspace.AntigravityAccountIdentityFingerprintChecked
	}
	if !standaloneGateway {
		rawDiscovered = applyStartupAntigravityLKGCache(rawDiscovered, providerEnvironment, cache)
	}
	discovered := shapeDiscovered(rawDiscovered, pluginSnapshot)
	if !standaloneGateway {
		enriched := provider.EnrichRuntimeDiagnostics(ctx, discovered.Diagnostics, provider.HealthTriggerStartup)
		discovered = discovered.WithDiagnostics(enriched)
	}

	snap := finalizedStartupSnapshot{
		rawDiscovered: rawDiscovered,
		discovered:    discovered,
	}
	if idx := slices.IndexFunc(discovered.Diagnostics, func(d provider.RuntimeDiagnostic) bool {
		return d.Type == "antigravity"
	}); idx >= 0 {
		diag := discovered.Diagnostics[idx]
		switch {
		case diag.AntigravityExecutableWithdrawn:
			if cache != nil {
				cache.Invalidate("antigravity")
			}
			snap.needsAntigravityRecheck = true
			snap.antigravityWithdrawn = true
		case diag.Status == "ready":
			liveFP, liveInc := readHostFP(providerEnvironment)
			inspected, execValid := provider.InspectAntigravityDiagnosticExecutable(diag)
			probeFP := strings.TrimSpace(diag.AntigravityObservedFingerprint)
			fpMismatch := probeFP != "" && (liveInc || liveFP == "" || probeFP != liveFP)
			if !execValid || fpMismatch {
				if cache != nil {
					cache.Invalidate("antigravity")
				}
				placeholder := provider.QuarantinedAntigravityDiagnostic(diag, !execValid)
				discDiags := slices.Clone(discovered.Diagnostics)
				discDiags[idx] = placeholder
				snap.discovered = discovered.WithDiagnostics(discDiags)
				if rawIdx := slices.IndexFunc(rawDiscovered.Diagnostics, func(d provider.RuntimeDiagnostic) bool {
					return d.Type == "antigravity"
				}); rawIdx >= 0 {
					rawDiags := slices.Clone(rawDiscovered.Diagnostics)
					rawDiags[rawIdx] = placeholder
					snap.rawDiscovered = rawDiscovered.WithDiagnostics(rawDiags)
				}
				snap.needsAntigravityRecheck = true
				snap.antigravityWithdrawn = true
			} else {
				snap.execInfo = inspected
				snap.hasExecInfo = true
				if !liveInc && liveFP != "" {
					snap.ownerFP = liveFP
					snap.hasOwnerFP = true
				}
			}
		}
	}

	snap.providers, snap.runtimes = providerInstallations(snap.discovered, providerEnvironment, localModelsStateDir, localPlugins)
	diagnosticsJSON, err := provider.DiagnosticsJSON(provider.GatewayDiagnostics(snap.discovered.Diagnostics))
	if err != nil {
		return finalizedStartupSnapshot{}, err
	}
	snap.diagnosticsJSON = diagnosticsJSON
	return snap, nil
}

func newStartupRuntimeInventory(
	computer computerconfig.Config,
	rejected *provider.RejectedModels,
	lkgCache *provider.AntigravityLKGCache,
	providerCatalog *lingercontext.ProviderCatalog,
	snap finalizedStartupSnapshot,
	revision uint64,
) (*runtimeInventory, error) {
	inventory, err := newRuntimeInventory(computer, rejected, snap.runtimes, snap.discovered, revision)
	if err != nil {
		return nil, err
	}
	inventory.mu.Lock()
	inventory.lkgCache = lkgCache
	inventory.providerCatalog = providerCatalog
	inventory.providers = cloneProviderInstallations(snap.providers)
	inventory.antigravityWithdrawn = snap.antigravityWithdrawn
	if snap.hasOwnerFP {
		inventory.antigravityCredFP = snap.ownerFP
		inventory.hasAntigravityCredFP = true
	}
	if snap.hasExecInfo {
		inventory.antigravityExecInfo = snap.execInfo
		inventory.hasAntigravityExecInfo = true
	}
	inventory.mu.Unlock()
	return inventory, nil
}
