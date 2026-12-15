package daemon

import (
	"encoding/json"
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
)

type antigravityIdentityState struct {
	present        bool
	status         string
	version        string
	accountEmail   string
	accountKeyHash string
	cached         bool
}

func normalizeAntigravityIdentityState(present bool, status, version, accountEmail, accountKeyHash string) antigravityIdentityState {
	trimmedStatus := strings.TrimSpace(status)
	if !present || trimmedStatus == "" || trimmedStatus == "not_installed" {
		return antigravityIdentityState{}
	}
	state := antigravityIdentityState{
		present:      true,
		status:       trimmedStatus,
		version:      strings.TrimSpace(version),
		accountEmail: strings.TrimSpace(accountEmail),
	}
	if trimmedStatus == "ready" {
		state.accountKeyHash = strings.TrimSpace(accountKeyHash)
	}
	return state
}

func antigravityIdentityStateFromJSON(raw json.RawMessage, accountKeyHash string) antigravityIdentityState {
	diag, ok := runtimeDiagnosticFor(raw, "antigravity")
	return normalizeAntigravityIdentityState(ok, diag.Status, diag.Version, diag.AccountEmail, accountKeyHash)
}

func antigravityIdentityStateFromDiagnostics(diagnostics []provider.RuntimeDiagnostic) antigravityIdentityState {
	for _, diag := range diagnostics {
		if diag.Type == "antigravity" {
			state := normalizeAntigravityIdentityState(true, diag.Status, diag.Version, diag.AccountEmail, diag.AccountKeyHash)
			state.cached = diag.AccountObservationCached
			return state
		}
	}
	return antigravityIdentityState{}
}

func antigravityIdentityTransition(prev, next antigravityIdentityState) (changed bool, accountOnly bool) {
	if !prev.present && !next.present {
		return false, false
	}
	if prev.status != next.status {
		return true, false
	}
	if prev.status != "ready" {
		return false, false
	}
	if prev.version != next.version {
		return true, false
	}
	if provider.AntigravityAccountIdentityChanged(prev.accountEmail, prev.accountKeyHash, next.accountEmail, next.accountKeyHash) {
		return true, true
	}
	return false, false
}

func (d *Daemon) reconcileAntigravityStateLocked(next antigravityIdentityState, finalizeConfirm bool) bool {
	if next.cached {
		return false
	}
	prev := d.antigravityState
	changed, accountOnly := antigravityIdentityTransition(prev, next)
	d.antigravityState = next
	d.antigravityAccountKeyHash = next.accountKeyHash

	tracker := d.executor.QuotaCooldown
	pendingCred := d.hasAntigravityPendingCredGen
	pendingGen := d.antigravityPendingCredGen
	d.hasAntigravityPendingCredGen = false
	d.antigravityPendingCredGen = 0

	if next.present && next.status == "ready" && tracker != nil {
		if next.accountKeyHash != "" && tracker.MatchesObservedAccount("antigravity", next.accountKeyHash) {
			if finalizeConfirm {
				tracker.ConfirmObservedAccount("antigravity", next.accountKeyHash)
			}
			if !changed || accountOnly || pendingCred {
				return false
			}
			return true
		}
		if tracker.HasConflictingObservedAccount("antigravity", next.accountKeyHash) {
			return true
		}
	}
	if !changed {
		return false
	}
	if pendingCred {
		if tracker == nil || tracker.Generation("antigravity") == pendingGen {
			return false
		}
	}
	return true
}

// NotifyAntigravityCredentialsChanged invalidates Antigravity residents and
// cooldowns once for an external credential or account switch and records the
// resulting cooldown generation so the immediately following discovery commit
// does not double-invalidate the same transition.
func (d *Daemon) NotifyAntigravityCredentialsChanged() {
	d.InvalidateAntigravityResidents("credentials_changed")
	gen := uint64(0)
	if d.executor.QuotaCooldown != nil {
		gen = d.executor.QuotaCooldown.Generation("antigravity")
	}
	d.inventoryMu.Lock()
	d.hasAntigravityPendingCredGen = true
	d.antigravityPendingCredGen = gen
	d.inventoryMu.Unlock()
}

// ReconcileAntigravityDiscoveryBeforeCatalog reconciles Antigravity's discovered
// identity before the caller replaces ProviderCatalog so any genuinely new
// account invalidates prior residents and cooldowns once before new operations
// can resolve the updated catalog, while confirming an already-adopted observed
// wrapper account preserves its active cooldown.
func (d *Daemon) ReconcileAntigravityDiscoveryBeforeCatalog(diagnostics []provider.RuntimeDiagnostic) {
	next := antigravityIdentityStateFromDiagnostics(diagnostics)
	d.inventoryMu.Lock()
	shouldInvalidate := d.reconcileAntigravityStateLocked(next, false)
	d.inventoryMu.Unlock()
	if shouldInvalidate {
		d.InvalidateAntigravityResidents("credentials_changed")
	}
}

// ConfirmAntigravityObservedAccount retires a matching pre-refresh observed
// Antigravity identity after ProviderCatalog has been updated to carry the
// confirmed account hash.
func (d *Daemon) ConfirmAntigravityObservedAccount(antigravityAccountKeyHash string) {
	if d == nil || d.executor.QuotaCooldown == nil {
		return
	}
	d.executor.QuotaCooldown.ConfirmObservedAccount("antigravity", antigravityAccountKeyHash)
}

// SyncAntigravityAccountKeyHash records a local-only effective Antigravity
// account key hash change when wire diagnostics stayed identical (for example
// a wrapper switching between two email-less accounts) and invalidates parked
// residents and quota cooldowns while Antigravity is ready, unless the hash
// confirms an already-adopted observed account or was already reconciled.
func (d *Daemon) SyncAntigravityAccountKeyHash(antigravityAccountKeyHash string) {
	nextHash := strings.TrimSpace(antigravityAccountKeyHash)
	d.inventoryMu.Lock()
	next := d.antigravityState
	if next.present && next.status == "ready" {
		next.accountKeyHash = nextHash
	} else {
		next.accountKeyHash = ""
	}
	shouldInvalidate := d.reconcileAntigravityStateLocked(next, true)
	d.inventoryMu.Unlock()

	if shouldInvalidate {
		d.InvalidateAntigravityResidents("credentials_changed")
	}
}

func antigravityInventoryChanged(previous, next json.RawMessage) bool {
	return antigravityInventoryChangedWithAccountHash(previous, next, "", "")
}

func antigravityInventoryChangedWithAccountHash(previous, next json.RawMessage, prevAccountKeyHash, nextAccountKeyHash string) bool {
	prev, prevOK := runtimeDiagnosticFor(previous, "antigravity")
	curr, currOK := runtimeDiagnosticFor(next, "antigravity")
	if !prevOK && !currOK {
		return false
	}
	if prev.Status != curr.Status {
		return true
	}
	if prev.Status != "ready" {
		return false
	}
	if prev.Version != curr.Version {
		return true
	}
	return provider.AntigravityAccountIdentityChanged(prev.AccountEmail, prevAccountKeyHash, curr.AccountEmail, nextAccountKeyHash)
}
