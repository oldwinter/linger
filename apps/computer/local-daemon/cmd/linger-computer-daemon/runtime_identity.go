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

func (t *antigravityExecutableTracker) changed(next provider.DiscoveryResult) bool {
	nextPath := next.Installations["antigravity"].ExecutablePath
	t.mu.Lock()
	defer t.mu.Unlock()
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
			return diagnostic.AccountObservationCached
		}
	}
	return false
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
