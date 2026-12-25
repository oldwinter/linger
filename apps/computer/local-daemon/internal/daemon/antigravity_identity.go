package daemon

import (
	"encoding/json"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
	localworkspace "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
)

type antigravityLogin struct {
	source      localworkspace.AntigravityCredentialStorageMode
	fileRetry   bool
	fileWrapper bool
	route       string
}

type antigravityIdentityState struct {
	present            bool
	status             string
	version            string
	lastReadyVersion   string
	accountEmail       string
	accountKeyHash     string
	executableOverride string
	login              antigravityLogin
	cached             bool
	inconclusive       bool
}

func (s antigravityIdentityState) usesFileWrapper() bool {
	if s.login.source != "" {
		return s.login.fileWrapper
	}
	return provider.IsCustomAntigravityWrapperPath("", s.executableOverride)
}

func normalizeAntigravityIdentityState(present bool, status, version, accountEmail, accountKeyHash, executableOverride string) antigravityIdentityState {
	trimmedStatus := strings.TrimSpace(status)
	if !present || trimmedStatus == "" || trimmedStatus == "not_installed" {
		return antigravityIdentityState{}
	}
	state := antigravityIdentityState{
		present:            true,
		status:             trimmedStatus,
		version:            strings.TrimSpace(version),
		accountEmail:       strings.TrimSpace(accountEmail),
		executableOverride: strings.TrimSpace(executableOverride),
	}
	if trimmedStatus == "ready" {
		state.accountKeyHash = strings.TrimSpace(accountKeyHash)
	}
	return state
}

func antigravityIdentityStateFromJSON(raw json.RawMessage, accountKeyHash string) antigravityIdentityState {
	diag, ok := runtimeDiagnosticFor(raw, "antigravity")
	return normalizeAntigravityIdentityState(ok, diag.Status, diag.Version, diag.AccountEmail, accountKeyHash, diag.ExecutableOverride)
}

func antigravityIdentityStateFromDiagnostics(diagnostics []provider.RuntimeDiagnostic) antigravityIdentityState {
	for _, diag := range diagnostics {
		if diag.Type == "antigravity" {
			state := normalizeAntigravityIdentityState(true, diag.Status, diag.Version, diag.AccountEmail, diag.AccountKeyHash, diag.ExecutableOverride)
			state.cached = diag.AccountObservationCached
			state.inconclusive = diag.AccountIdentityInconclusive
			if state.status == "ready" {
				state.login = antigravityLogin{
					source:      diag.AntigravityLoginSource,
					fileRetry:   diag.AntigravityFileRetry,
					route:       diag.AntigravityFileLogin.Route(),
					fileWrapper: !diag.AntigravityFileLogin.FollowsHost && diag.AntigravityLoginSource.UsesFileWrapper(diag.AntigravityFileRetry, diag.ExecutablePath, diag.ExecutableOverride),
				}
			}
			return state
		}
	}
	return antigravityIdentityState{}
}

type antigravityTransition struct {
	changed            bool
	loginChanged       bool
	readyToReady       bool
	versionChanged     bool
	accountChanged     bool
	accountHashChanged bool
}

func antigravityIdentityTransition(prev, next antigravityIdentityState) antigravityTransition {
	if !prev.present && !next.present {
		return antigravityTransition{}
	}
	loginChanged := prev.login.source != "" && next.login.source != "" && prev.login != next.login
	if prev.status != next.status {
		// A transient diagnostic error is not proof that the account or parked
		// runtime became unusable. Invalidate only when the failed probe reports
		// a different executable version from the last verified ready version.
		if prev.status == "ready" && next.status == "error" {
			return antigravityTransition{changed: prev.version != "" && next.version != "" && prev.version != next.version}
		}
		// A fresh resident created while the diagnostic was in error must remain
		// usable after recovery. The error transition already handled any version
		// change that required invalidation. An error without a version leaves the
		// last verified version authoritative until recovery reveals a replacement.
		if prev.status == "error" && next.status == "ready" {
			replaced := prev.version == "" && prev.lastReadyVersion != "" && next.version != "" && prev.lastReadyVersion != next.version
			return antigravityTransition{changed: replaced || loginChanged, loginChanged: loginChanged}
		}
		return antigravityTransition{changed: true}
	}
	if prev.status == "error" {
		return antigravityTransition{changed: prev.lastReadyVersion != "" && next.version != "" && prev.lastReadyVersion != next.version}
	}
	if prev.status != "ready" {
		return antigravityTransition{}
	}
	versionChanged := prev.version != next.version
	accountChanged := provider.AntigravityAccountIdentityChanged(prev.accountEmail, prev.accountKeyHash, next.accountEmail, next.accountKeyHash)
	accountHashChanged := prev.accountKeyHash != next.accountKeyHash
	return antigravityTransition{
		changed:            versionChanged || accountChanged || loginChanged,
		loginChanged:       loginChanged,
		readyToReady:       true,
		versionChanged:     versionChanged,
		accountChanged:     accountChanged,
		accountHashChanged: accountHashChanged,
	}
}

type antigravityReconcileAction struct {
	reason              string
	preserveAccountHash string
	residentsOnly       bool
}

func (d *Daemon) reconcileAntigravityStateLocked(next antigravityIdentityState, finalizeConfirm bool) antigravityReconcileAction {
	prev := d.antigravityState
	tr := antigravityIdentityTransition(prev, next)
	if (next.cached || next.inconclusive) && !(next.inconclusive && tr.loginChanged) {
		// Startup JSON and a prior logout carry no store. Keep the locally
		// verified route without confirming an account or settling a refresh.
		if next.inconclusive && prev.login.source == "" && next.login.source != "" {
			if prev.status != "ready" {
				d.antigravityState = next
			} else {
				d.antigravityState.login = next.login
			}
		}
		return antigravityReconcileAction{}
	}
	if next.status == "error" {
		// Preserve the last verified store across transient errors. Recovery
		// can reveal a replacement even at the same version and account.
		next.login = prev.login
	}
	if prev.status == "ready" && prev.version != "" {
		next.lastReadyVersion = prev.version
	} else {
		next.lastReadyVersion = prev.lastReadyVersion
	}
	if next.status == "ready" && next.version != "" {
		next.lastReadyVersion = next.version
	}
	if next.status == "error" && tr.changed && next.version != "" {
		next.lastReadyVersion = next.version
	}
	d.antigravityState = next
	d.antigravityAccountKeyHash = next.accountKeyHash
	// Only the monitor knows which urgent request preceded this probe.
	// SettleAntigravityUrgentRefresh applies its captured sequence after publish.
	if !next.present || next.status != "ready" {
		d.antigravityLastProbedHostTarget = ""
	}

	tracker := d.executor.QuotaCooldown
	pendingCred := d.hasAntigravityPendingCredGen
	pendingGen := d.antigravityPendingCredGen
	d.hasAntigravityPendingCredGen = false
	d.antigravityPendingCredGen = 0

	// Even matching public subjects cannot make a resident switch stores.
	// A credential notification may already have retired the old process.
	if tr.loginChanged {
		if pendingCred && (tracker == nil || tracker.Generation("antigravity") == pendingGen) {
			// The credential switch retired only the previous fingerprint. A
			// session on the new fingerprint can still have the old login route.
			if prev.login.route != next.login.route {
				return antigravityReconcileAction{reason: "credentials_changed", residentsOnly: true}
			}
			return antigravityReconcileAction{}
		}
		return antigravityReconcileAction{reason: "credentials_changed"}
	}

	pureVersionUpgrade := tr.readyToReady && tr.versionChanged && !tr.accountChanged && !tr.accountHashChanged
	preserveHashForAccountSwitch := func() string {
		if pureVersionUpgrade || !next.present || next.status != "ready" {
			return ""
		}
		return next.accountKeyHash
	}

	if next.present && next.status == "ready" && tracker != nil {
		if next.accountKeyHash != "" && tracker.MatchesObservedAccount("antigravity", next.accountKeyHash) {
			if finalizeConfirm {
				tracker.ConfirmObservedAccount("antigravity", next.accountKeyHash)
			}
			if !tr.changed || pendingCred {
				return antigravityReconcileAction{}
			}
			if tr.readyToReady {
				if !tr.versionChanged {
					return antigravityReconcileAction{}
				}
				if tr.accountHashChanged {
					// Incoming fresh ready-to-ready hash switch (e.g. B -> C)
					// matches a live-adopted account alongside a simultaneous
					// CLI version bump: stop stale parked residents from the
					// previous CLI version while preserving the live-adopted
					// account and its active cooldowns.
					return antigravityReconcileAction{reason: "version_changed"}
				}
			}
			return antigravityReconcileAction{
				reason:              "credentials_changed",
				preserveAccountHash: preserveHashForAccountSwitch(),
			}
		}
		if tracker.HasConflictingObservedAccount("antigravity", next.accountKeyHash) {
			return antigravityReconcileAction{
				reason:              "credentials_changed",
				preserveAccountHash: next.accountKeyHash,
			}
		}
	}
	if !tr.changed {
		return antigravityReconcileAction{}
	}
	if pendingCred {
		if tracker == nil || tracker.Generation("antigravity") == pendingGen {
			return antigravityReconcileAction{}
		}
	}
	return antigravityReconcileAction{
		reason:              "credentials_changed",
		preserveAccountHash: preserveHashForAccountSwitch(),
	}
}

// HasPendingAntigravityCredentialNotification reports whether an external
// Antigravity credential-change notification is awaiting reconciliation by the
// next fresh accepted Antigravity discovery observation.
func (d *Daemon) HasPendingAntigravityCredentialNotification() bool {
	if d == nil {
		return false
	}
	d.inventoryMu.RLock()
	defer d.inventoryMu.RUnlock()
	return d.hasAntigravityPendingCredGen
}

// AntigravityUrgentRefreshSeq returns the monotonic request generation of any
// currently in-flight urgent Antigravity refresh (or 0 when none is in flight).
func (d *Daemon) AntigravityUrgentRefreshSeq() uint64 {
	if d == nil {
		return 0
	}
	d.inventoryMu.RLock()
	defer d.inventoryMu.RUnlock()
	if !d.antigravityRefreshInFlight {
		return 0
	}
	return d.antigravityRefreshInFlightSeq
}

// SettleAntigravityUrgentRefresh settles an in-flight urgent Antigravity
// refresh request whose generation is <= seq after a fresh accepted probe
// finishes, even when the monitor skipped OnChanged because public diagnostics
// were unchanged. Requests queued after seq remain unsettled.
func (d *Daemon) SettleAntigravityUrgentRefresh(seq uint64, freshReady bool) {
	if d == nil || seq == 0 {
		return
	}
	d.inventoryMu.Lock()
	defer d.inventoryMu.Unlock()
	if !d.antigravityRefreshInFlight || d.antigravityRefreshInFlightSeq == 0 || d.antigravityRefreshInFlightSeq > seq {
		return
	}
	if freshReady && d.antigravityRefreshTarget != "" {
		d.antigravityLastProbedHostTarget = d.antigravityRefreshTarget
	}
	d.antigravityRefreshInFlight = false
	d.antigravityRefreshInFlightSeq = 0
	d.antigravityRefreshTarget = ""
	d.antigravityRefreshRequestedAt = time.Time{}
}

// NotifyAntigravityCredentialsChanged invalidates Antigravity residents and
// cooldowns once for an external credential or account switch and records the
// resulting cooldown generation so the immediately following discovery commit
// does not double-invalidate the same transition.
func (d *Daemon) NotifyAntigravityCredentialsChanged() {
	d.InvalidateAntigravityResidents("credentials_changed")
	d.recordAntigravityPendingCredentialNotification()
}

// NotifyAntigravityCredentialSwitch invalidates retired Antigravity credentials
// (previousFingerprint) while preserving cooldowns and in-flight operations
// already running under currentFingerprint.
func (d *Daemon) NotifyAntigravityCredentialSwitch(previousFingerprint, currentFingerprint string) {
	d.InvalidateAntigravityResidentsForCredentialSwitch("credentials_changed", previousFingerprint, currentFingerprint)
	d.recordAntigravityPendingCredentialNotification()
}

func (d *Daemon) recordAntigravityPendingCredentialNotification() {
	gen := uint64(0)
	if d.executor.QuotaCooldown != nil {
		gen = d.executor.QuotaCooldown.Generation("antigravity")
	}
	d.inventoryMu.Lock()
	d.hasAntigravityPendingCredGen = true
	d.antigravityPendingCredGen = gen
	d.antigravityLastProbedHostTarget = ""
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
	action := d.reconcileAntigravityStateLocked(next, false)
	d.inventoryMu.Unlock()
	if action.reason != "" {
		d.invalidateAntigravityForReconcile(action)
	}
}

func (d *Daemon) invalidateAntigravityForReconcile(action antigravityReconcileAction) {
	if action.residentsOnly {
		d.invalidateAntigravityResidentsWithQuotaClear(action.reason, nil)
		return
	}
	if action.reason == "credentials_changed" && action.preserveAccountHash != "" {
		d.InvalidateAntigravityResidentsForAccountSwitch(action.reason, action.preserveAccountHash)
		return
	}
	d.InvalidateAntigravityResidents(action.reason)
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
	next.cached = false
	next.inconclusive = false
	action := d.reconcileAntigravityStateLocked(next, true)
	d.inventoryMu.Unlock()

	if action.reason != "" {
		d.invalidateAntigravityForReconcile(action)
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
