package main

import (
	"context"
	"maps"
	"slices"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/daemon"
	lingercontext "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/context"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
)

const runtimeMonitorCredentialWatchInterval = 1 * time.Second

func startAntigravityCredentialCheckChannel(
	ctx context.Context,
	resolveEnv func() map[string]string,
) <-chan struct{} {
	ch := make(chan struct{}, 1)
	provider.StartAntigravityCredentialWatcher(ctx, resolveEnv, runtimeMonitorCredentialWatchInterval, func() {
		select {
		case ch <- struct{}{}:
		default:
		}
	})
	return ch
}

func antigravityRefreshRequester(target chan<- string) func() {
	return func() {
		select {
		case target <- "antigravity":
		default:
		}
	}
}

func antigravityCredentialsChangedHandler(localDaemon *daemon.Daemon, inventory *runtimeInventory) func(string) {
	return func(runtimeType string) {
		if runtimeType != "antigravity" {
			return
		}
		if inventory != nil {
			sourceGen := inventory.CurrentAntigravityOwnerGen()
			inventory.withdrawAntigravityAndNotify(sourceGen, "", "", false, localDaemon)
			return
		}
		if localDaemon != nil {
			localDaemon.NotifyAntigravityCredentialsChanged()
		}
	}
}

func antigravityCredentialSwitchHandler(localDaemon *daemon.Daemon, inventory *runtimeInventory) func(previousFingerprint, currentFingerprint string) {
	return func(previousFingerprint, currentFingerprint string) {
		if inventory != nil {
			sourceGen := inventory.CurrentAntigravityOwnerGen()
			inventory.withdrawAntigravityAndNotify(sourceGen, previousFingerprint, currentFingerprint, true, localDaemon)
			return
		}
		if localDaemon != nil {
			localDaemon.NotifyAntigravityCredentialSwitch(previousFingerprint, currentFingerprint)
		}
	}
}

func cloneProviderInstallations(src map[string]lingercontext.ProviderInstallation) map[string]lingercontext.ProviderInstallation {
	if src == nil {
		return nil
	}
	return maps.Clone(src)
}

func findAntigravityDiagnostic(diagnostics []provider.RuntimeDiagnostic) (provider.RuntimeDiagnostic, bool) {
	for _, d := range diagnostics {
		if d.Type == "antigravity" {
			return d, true
		}
	}
	return provider.RuntimeDiagnostic{}, false
}

func hasReadyAntigravityDiagnostic(diagnostics []provider.RuntimeDiagnostic) bool {
	d, ok := findAntigravityDiagnostic(diagnostics)
	return ok && d.Status == "ready"
}

func isCarriedReadyAntigravity(diagnostics []provider.RuntimeDiagnostic) bool {
	d, ok := findAntigravityDiagnostic(diagnostics)
	return ok && d.Status == "ready" && (d.AccountObservationCached || d.AccountIdentityInconclusive)
}

func antigravityReadyAccountChanged(previous, next []provider.RuntimeDiagnostic) bool {
	prevDiag, prevOK := findAntigravityDiagnostic(previous)
	nextDiag, nextOK := findAntigravityDiagnostic(next)
	if !prevOK || !nextOK || prevDiag.Status != "ready" || nextDiag.Status != "ready" {
		return false
	}
	return provider.AntigravityAccountIdentityChanged(prevDiag.AccountEmail, prevDiag.AccountKeyHash, nextDiag.AccountEmail, nextDiag.AccountKeyHash)
}

func quarantineReadyAntigravityForCommit(
	diagnostics []provider.RuntimeDiagnostic,
	nextProviders map[string]lingercontext.ProviderInstallation,
	nextRuntimes []string,
	placeholder provider.RuntimeDiagnostic,
) ([]provider.RuntimeDiagnostic, map[string]lingercontext.ProviderInstallation, []string) {
	patchedDiags := slices.Clone(diagnostics)
	for idx := range patchedDiags {
		if patchedDiags[idx].Type == "antigravity" {
			patchedDiags[idx] = placeholder
			break
		}
	}
	patchedRuntimes := make([]string, 0, len(nextRuntimes))
	for _, rt := range nextRuntimes {
		if rt != "antigravity" {
			patchedRuntimes = append(patchedRuntimes, rt)
		}
	}
	var patchedProviders map[string]lingercontext.ProviderInstallation
	if nextProviders != nil {
		patchedProviders = make(map[string]lingercontext.ProviderInstallation, len(nextProviders))
		for k, v := range nextProviders {
			if k != "antigravity" {
				patchedProviders[k] = v
			}
		}
	}
	return patchedDiags, patchedProviders, patchedRuntimes
}

func preserveLiveAntigravityOverStale(
	diagnostics []provider.RuntimeDiagnostic,
	nextProviders map[string]lingercontext.ProviderInstallation,
	nextRuntimes []string,
	liveDiagnostics []provider.RuntimeDiagnostic,
	liveProviders map[string]lingercontext.ProviderInstallation,
	liveCatalog *lingercontext.ProviderCatalog,
) ([]provider.RuntimeDiagnostic, map[string]lingercontext.ProviderInstallation, []string) {
	patchedDiags := slices.Clone(diagnostics)
	liveAgy, hasLiveAgy := findAntigravityDiagnostic(liveDiagnostics)
	idx := slices.IndexFunc(patchedDiags, func(d provider.RuntimeDiagnostic) bool {
		return d.Type == "antigravity"
	})
	if idx >= 0 {
		if hasLiveAgy {
			patchedDiags[idx] = liveAgy
		} else {
			patchedDiags = slices.Delete(patchedDiags, idx, idx+1)
		}
	} else if hasLiveAgy {
		patchedDiags = append(patchedDiags, liveAgy)
	}
	liveInstalled := hasLiveAgy && (liveAgy.Status == "ready" || liveAgy.Status == "authentication_required") && liveAgy.ExecutablePath != ""
	patchedRuntimes := make([]string, 0, len(nextRuntimes)+1)
	for _, rt := range nextRuntimes {
		if rt == "antigravity" && !liveInstalled {
			continue
		}
		patchedRuntimes = append(patchedRuntimes, rt)
	}
	if liveInstalled && !slices.Contains(patchedRuntimes, "antigravity") {
		patchedRuntimes = append(patchedRuntimes, "antigravity")
		slices.Sort(patchedRuntimes)
	}
	var patchedProviders map[string]lingercontext.ProviderInstallation
	if nextProviders != nil {
		patchedProviders = cloneProviderInstallations(nextProviders)
		delete(patchedProviders, "antigravity")
		if liveInstalled {
			if liveInst, ok := liveProviders["antigravity"]; ok {
				patchedProviders["antigravity"] = liveInst
			} else if liveCatalog != nil {
				if liveInst, ok, err := liveCatalog.Lookup(context.Background(), "antigravity"); err == nil && ok {
					patchedProviders["antigravity"] = liveInst
				}
			}
		}
	}
	return patchedDiags, patchedProviders, patchedRuntimes
}

func (i *runtimeInventory) dispatchFencedDaemonNotify(
	expectedOwnerGen, expectedPublishGen uint64,
	d *daemon.Daemon,
	notifyChanged, notifySwitch bool,
	prevFP, currFP string,
) {
	if d == nil {
		return
	}
	i.publishMu.Lock()
	defer i.publishMu.Unlock()
	i.mu.Lock()
	current := i.antigravityOwnerGen == expectedOwnerGen && i.publishGen == expectedPublishGen
	i.mu.Unlock()
	if !current {
		return
	}
	if notifySwitch && prevFP != "" && currFP != "" {
		d.NotifyAntigravityCredentialSwitch(prevFP, currFP)
	} else if notifyChanged {
		d.NotifyAntigravityCredentialsChanged()
	}
}
