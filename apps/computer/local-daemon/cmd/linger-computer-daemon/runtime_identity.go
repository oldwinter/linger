package main

import (
	"path/filepath"
	"strings"
	"sync"

	cfg "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/computerconfig"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
)

func daemonConfiguredPathSources(configured map[string]string, sourceEnvironment map[string]string) map[string]string {
	if len(configured) == 0 {
		return nil
	}
	sources := make(map[string]string, len(configured))
	for runtimeType, configuredPath := range configured {
		trimmed := strings.TrimSpace(configuredPath)
		if trimmed == "" {
			continue
		}
		if envPath := strings.TrimSpace(cfg.SelectedRuntimePath(sourceEnvironment, runtimeType)); envPath != "" && filepath.Clean(envPath) == filepath.Clean(trimmed) {
			sources[runtimeType] = "env"
		} else {
			sources[runtimeType] = "config"
		}
	}
	return sources
}

func appendRuntimeIdentityLogAttrs(attributes []any, diagnostic provider.RuntimeDiagnostic) []any {
	if diagnostic.AccountEmail != "" {
		attributes = append(attributes, "account_email", diagnostic.AccountEmail)
	}
	if diagnostic.ExecutableOverride != "" {
		attributes = append(attributes, "executable_override", diagnostic.ExecutableOverride)
		if diagnostic.ExecutableOverrideSource != "" {
			attributes = append(attributes, "executable_override_source", diagnostic.ExecutableOverrideSource)
		}
	}
	return attributes
}

// antigravityExecutableTracker detects changes to Antigravity's discovered
// executable path across refreshes so parked residents are invalidated even
// when status and version stay identical.
type antigravityExecutableTracker struct {
	mu   sync.Mutex
	path string
}

func antigravityExecutablePathFromDiscovery(result provider.DiscoveryResult) string {
	for _, diag := range result.Diagnostics {
		if diag.Type != "antigravity" {
			continue
		}
		switch diag.Status {
		case "ready", "authentication_required":
			if diag.ExecutablePath != "" {
				return diag.ExecutablePath
			}
			return result.Installations["antigravity"].ExecutablePath
		case "error":
			return diag.ExecutablePath
		default:
			return ""
		}
	}
	return result.Installations["antigravity"].ExecutablePath
}

func (t *antigravityExecutableTracker) changed(next provider.DiscoveryResult) bool {
	nextPath := antigravityExecutablePathFromDiscovery(next)
	t.mu.Lock()
	defer t.mu.Unlock()
	if nextPath == "" {
		for _, diagnostic := range next.Diagnostics {
			if diagnostic.Type == "antigravity" && diagnostic.Status == "error" {
				return false
			}
		}
	}
	if t.path == nextPath {
		return false
	}
	t.path = nextPath
	return true
}

func antigravityAccountKeyHashFromDiagnostics(diagnostics []provider.RuntimeDiagnostic) string {
	for _, diagnostic := range diagnostics {
		if diagnostic.Type == "antigravity" {
			if diagnostic.Status != "ready" {
				return ""
			}
			return strings.TrimSpace(diagnostic.AccountKeyHash)
		}
	}
	return ""
}

func antigravityObservationCached(diagnostics []provider.RuntimeDiagnostic) bool {
	for _, diagnostic := range diagnostics {
		if diagnostic.Type == "antigravity" {
			return diagnostic.AccountObservationCached || diagnostic.AccountIdentityInconclusive
		}
	}
	return false
}

// preserveInconclusiveIdentities preserves the previously confirmed ready
// account identity when a direct discovery call (such as model-source or
// runtime-setup refresh) completes with Status="ready" but an inconclusive
// host identity lookup, preventing empty identity fields from wiping Daemon
// state, ProviderCatalog, or published Gateway diagnostics.
func (i *runtimeInventory) preserveInconclusiveIdentities(next provider.DiscoveryResult) provider.DiscoveryResult {
	if i == nil || len(next.Diagnostics) == 0 {
		return next
	}
	hasInconclusive := false
	for _, diagnostic := range next.Diagnostics {
		if diagnostic.Status == "ready" && diagnostic.AccountIdentityInconclusive {
			hasInconclusive = true
			break
		}
	}
	if !hasInconclusive {
		return next
	}
	i.mu.Lock()
	previousByType := make(map[string]provider.RuntimeDiagnostic, len(i.diagnostics))
	for _, prev := range i.diagnostics {
		previousByType[prev.Type] = prev
	}
	i.mu.Unlock()

	diagnostics := make([]provider.RuntimeDiagnostic, len(next.Diagnostics))
	copy(diagnostics, next.Diagnostics)
	for idx := range diagnostics {
		diag := &diagnostics[idx]
		if diag.Status != "ready" || !diag.AccountIdentityInconclusive {
			continue
		}
		if diag.Type == "antigravity" {
			diag.AccountObservationCached = true
		}
		if prev, ok := previousByType[diag.Type]; ok && prev.Status == "ready" && prev.ExecutablePath == diag.ExecutablePath {
			if diag.AccountEmail == "" && diag.AccountKeyHash == "" && !diag.AccountIdentityKnown {
				diag.AccountEmail = prev.AccountEmail
				diag.AccountKeyHash = prev.AccountKeyHash
				diag.AccountIdentityKnown = prev.AccountIdentityKnown
			}
			if diag.AntigravityLoginSource == "" {
				diag.AntigravityLoginSource = prev.AntigravityLoginSource
				diag.AntigravityFileRetry = prev.AntigravityFileRetry
			}
		}
	}
	return provider.DiscoveryResult{
		Diagnostics:   diagnostics,
		Installations: provider.InstallationsFromDiagnostics(diagnostics),
	}
}

func (i *runtimeInventory) reconcileAntigravityBeforeCatalog(diagnostics []provider.RuntimeDiagnostic) {
	if i == nil || antigravityObservationCached(diagnostics) {
		return
	}
	i.mu.Lock()
	d := i.daemon
	i.mu.Unlock()
	if d != nil {
		d.ReconcileAntigravityDiscoveryBeforeCatalog(diagnostics)
	}
}

func (i *runtimeInventory) confirmAntigravityAfterCatalog(diagnostics []provider.RuntimeDiagnostic) {
	if i == nil || antigravityObservationCached(diagnostics) {
		return
	}
	keyHash := antigravityAccountKeyHashFromDiagnostics(diagnostics)
	if keyHash == "" {
		return
	}
	i.mu.Lock()
	d := i.daemon
	i.mu.Unlock()
	if d != nil {
		d.ConfirmAntigravityObservedAccount(keyHash)
	}
}

func (i *runtimeInventory) syncUnchangedGatewayAntigravityIdentityLocked(clonedRuntimes []string, clonedDiagnostics []provider.RuntimeDiagnostic) {
	i.runtimes, i.diagnostics = clonedRuntimes, clonedDiagnostics
	if antigravityObservationCached(clonedDiagnostics) {
		return
	}
	nextKeyHash := antigravityAccountKeyHashFromDiagnostics(clonedDiagnostics)
	changed := i.publishedAntigravityKeyHash != nextKeyHash
	i.publishedAntigravityKeyHash = nextKeyHash
	if changed && i.daemon != nil {
		i.daemon.SyncAntigravityAccountKeyHash(nextKeyHash)
	}
}
