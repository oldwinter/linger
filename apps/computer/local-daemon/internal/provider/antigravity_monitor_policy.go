package provider

import (
	"slices"
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
	localworkspace "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
)

// AntigravityIdentityConflictsWithPrevious reports whether next carries an
// authoritative identity, auth-mode, or executable signal that conflicts with
// previous, forbidding transient retention or model/metadata carry-over.
func AntigravityIdentityConflictsWithPrevious(previous, next RuntimeDiagnostic) bool {
	return antigravityIdentityConflictsWithPrevious(previous, next)
}

func antigravityIdentityConflictsWithPrevious(previous, next RuntimeDiagnostic) bool {
	if next.Type != "antigravity" {
		return false
	}
	if next.AntigravityExecutableWithdrawn {
		return true
	}
	if sameRuntimeDiagnosticIdentity(previous, next) {
		return false
	}
	if next.AntigravityLoginSource == localworkspace.AntigravityStorageAPIKey &&
		previous.AntigravityLoginSource != localworkspace.AntigravityStorageAPIKey {
		return true
	}
	if next.AntigravityLoginSource != "" && previous.AntigravityLoginSource != "" &&
		next.AntigravityLoginSource != previous.AntigravityLoginSource {
		return true
	}
	prevHash := strings.TrimSpace(previous.AccountKeyHash)
	nextHash := strings.TrimSpace(next.AccountKeyHash)
	prevFileHash := strings.TrimSpace(previous.AntigravityFileLogin.AccountKeyHash)
	nextFileHash := strings.TrimSpace(next.AntigravityFileLogin.AccountKeyHash)
	if nextHash != "" && prevHash != "" && nextHash != prevHash {
		return true
	}
	if nextHash != "" && prevHash == "" {
		return true
	}
	if next.AccountIdentityKnown && nextHash == "" && prevHash != "" {
		return true
	}
	if nextFileHash != "" && nextFileHash != prevFileHash &&
		((prevHash != "" && nextFileHash != prevHash) || prevFileHash != "" || prevHash == "") {
		return true
	}
	prevEmail := strings.TrimSpace(previous.AccountEmail)
	nextEmail := strings.TrimSpace(next.AccountEmail)
	if nextEmail != "" && prevEmail != "" && !strings.EqualFold(nextEmail, prevEmail) {
		return true
	}
	return nextEmail != "" && prevEmail == "" && prevHash == ""
}

func preserveInconclusiveAntigravityIdentity(d *RuntimeDiagnostic, previous RuntimeDiagnostic) {
	if d == nil || !d.AccountIdentityInconclusive || previous.Status != "ready" ||
		d.ExecutablePath != previous.ExecutablePath ||
		(d.Version != "" && previous.Version != "" && d.Version != previous.Version) {
		return
	}
	if d.Type == "antigravity" {
		if antigravityWrapperChanged(previous) || antigravityIdentityConflictsWithPrevious(previous, *d) {
			return
		}
		prevHash, nextHash := strings.TrimSpace(previous.AccountKeyHash), strings.TrimSpace(d.AccountKeyHash)
		prevEmail, nextEmail := strings.TrimSpace(previous.AccountEmail), strings.TrimSpace(d.AccountEmail)
		if (nextHash != "" && prevHash == "") || (nextEmail != "" && prevEmail == "") {
			return
		}
	}
	if d.Status == "error" {
		*d = previous
		d.Models = cloneRuntimeModels(previous.Models)
		d.AvailableCommands = native.CloneRuntimeCommands(previous.AvailableCommands)
		d.authProbeDegraded, d.AccountIdentityInconclusive, d.AccountObservationCached = true, true, true
		return
	}
	d.authProbeDegraded = true
	if d.AntigravityLoginSource != "" && d.AntigravityLoginSource != previous.AntigravityLoginSource {
		return
	}
	if d.Type == "antigravity" && d.AccountEmail == "" && d.AccountKeyHash == "" && !d.AccountIdentityKnown {
		// Never splice previous's live identity onto unbound/inconclusive models
		// from an unknown or earlier account; carry previous coherently as one
		// cached snapshot instead.
		*d = previous
		d.Models = cloneRuntimeModels(previous.Models)
		d.AvailableCommands = native.CloneRuntimeCommands(previous.AvailableCommands)
		d.authProbeDegraded, d.AccountIdentityInconclusive, d.AccountObservationCached = true, true, true
		return
	}
	if d.AntigravityLoginSource == "" {
		d.AntigravityFileLogin = previous.AntigravityFileLogin
		d.AntigravityLoginSource, d.AntigravityFileRetry = previous.AntigravityLoginSource, previous.AntigravityFileRetry
	}
	if d.AccountEmail == "" && d.AccountKeyHash == "" && !d.AccountIdentityKnown {
		d.AccountEmail, d.AccountKeyHash, d.AccountIdentityKnown = previous.AccountEmail, previous.AccountKeyHash, previous.AccountIdentityKnown
	}
	if len(d.AvailableCommands) == 0 && len(previous.AvailableCommands) > 0 {
		d.AvailableCommands = native.CloneRuntimeCommands(previous.AvailableCommands)
	}
}

func stampAntigravityObservedFingerprint(diagnostics []RuntimeDiagnostic, fp string, fpInc bool) []RuntimeDiagnostic {
	if fpInc || strings.TrimSpace(fp) == "" {
		return diagnostics
	}
	idx := slices.IndexFunc(diagnostics, func(d RuntimeDiagnostic) bool {
		return d.Type == "antigravity"
	})
	if idx < 0 {
		return diagnostics
	}
	diag := diagnostics[idx]
	if diag.Status != "ready" || diag.AccountObservationCached || diag.AccountIdentityInconclusive {
		return diagnostics
	}
	if strings.TrimSpace(diag.AntigravityObservedFingerprint) != "" {
		return diagnostics
	}
	out := slices.Clone(diagnostics)
	out[idx].AntigravityObservedFingerprint = strings.TrimSpace(fp)
	return out
}

func withAntigravitySourceOwnerGen(result DiscoveryResult, enabled bool, gen uint64) DiscoveryResult {
	if enabled {
		result.AntigravitySourceOwnerGen = gen
		result.HasAntigravitySourceOwnerGen = true
	}
	return result
}

func reconcileAntigravityWithOwner(
	owner AntigravityOwnerCoordinator,
	sourceOwnerGen uint64,
	current, next DiscoveryResult,
	env map[string]string,
	fallbackAllowed bool,
) DiscoveryResult {
	if owner == nil {
		return next
	}
	idx := slices.IndexFunc(next.Diagnostics, func(d RuntimeDiagnostic) bool {
		return d.Type == "antigravity"
	})
	if idx < 0 {
		return next
	}
	diag := next.Diagnostics[idx]
	var (
		prevDiag RuntimeDiagnostic
		hasPrev  bool
	)
	if prev := findRuntimeDiagnostic(current.Diagnostics, "antigravity"); prev != nil {
		prevDiag = *prev
		hasPrev = true
	}
	updated, applied := owner.ReconcileAntigravityLKG(sourceOwnerGen, prevDiag, hasPrev, diag, env, fallbackAllowed)
	if !applied && !(updated.AntigravityExecutableWithdrawn && !diag.AntigravityExecutableWithdrawn) {
		return next
	}
	diagnostics := slices.Clone(next.Diagnostics)
	diagnostics[idx] = updated
	return next.WithDiagnostics(diagnostics)
}

func antigravityHostFallbackDecision(
	preFP string, hasPre, preInc bool,
	postFP string, hasPost, postInc bool,
	accountCredChanged, retentionBlockedByCred bool,
) (fallbackAllowed, retentionAllowed, hostShifted bool) {
	hostShifted = hasPre && hasPost && preFP != postFP
	fallbackAllowed = !accountCredChanged && !hostShifted && !preInc && !postInc
	retentionAllowed = !retentionBlockedByCred && !hostShifted
	return fallbackAllowed, retentionAllowed, hostShifted
}

func antigravityRetentionBlockedByCredentialChange(
	accountCredChanged, antigravityCredChanged, hasLKG bool,
	diagnostics []RuntimeDiagnostic,
) bool {
	if antigravityCredChanged {
		return true
	}
	if !accountCredChanged {
		return false
	}
	if hasLKG {
		return true
	}
	diag := findRuntimeDiagnostic(diagnostics, "antigravity")
	if diag == nil {
		return false
	}
	return strings.TrimSpace(diag.AccountKeyHash) != "" ||
		strings.TrimSpace(diag.AccountEmail) != "" ||
		diag.AntigravityFileLogin.Independent
}

func shouldBlockAntigravityRetention(previous, next RuntimeDiagnostic, retentionAllowed bool) bool {
	if next.Type != "antigravity" {
		return false
	}
	if antigravityWrapperChanged(previous) || antigravityIdentityConflictsWithPrevious(previous, next) {
		return true
	}
	if !retentionAllowed && (!isAntigravityCustomWrapperDiagnostic(previous) || previous.AntigravityFileLogin.FollowsHost) {
		return true
	}
	return false
}

// canCarryPreviousModelsOnError reports whether an error diagnostic may keep
// or copy previous.Models from the preceding tick. For Antigravity, any
// identity conflict, API-key switch, executable withdrawal, blocked retention,
// or account-hash divergence strictly forbids carrying previous models or
// commands onto the error diagnostic.
func canCarryPreviousModelsOnError(previous, next RuntimeDiagnostic, antigravityRetentionAllowed bool) bool {
	if next.Type != "antigravity" {
		return next.Error == nil || !isRuntimeCatalogSpecificErrorCode(next.Error.Code)
	}
	if next.Status != "error" || next.AntigravityExecutableWithdrawn ||
		next.AntigravityLoginSource == localworkspace.AntigravityStorageAPIKey {
		return false
	}
	if shouldBlockAntigravityRetention(previous, next, antigravityRetentionAllowed) {
		return false
	}
	if strings.TrimSpace(next.AccountKeyHash) != strings.TrimSpace(previous.AccountKeyHash) {
		return false
	}
	if strings.TrimSpace(next.AntigravityFileLogin.AccountKeyHash) != strings.TrimSpace(previous.AntigravityFileLogin.AccountKeyHash) {
		return false
	}
	if next.AntigravityLoginSource != "" && next.AntigravityLoginSource != previous.AntigravityLoginSource {
		return false
	}
	return true
}

func clearNonReadyAntigravityCarryOver(diag *RuntimeDiagnostic) {
	if diag == nil || diag.Type != "antigravity" || diag.Status == "ready" {
		return
	}
	diag.Models = []RuntimeModel{}
	diag.AvailableCommands = nil
	diag.ModelCatalogError = ""
}

func isUnidentifiedAntigravityError(diag RuntimeDiagnostic) bool {
	if diag.Type != "antigravity" || diag.Status != "error" || diag.AntigravityExecutableWithdrawn {
		return false
	}
	return strings.TrimSpace(diag.AccountKeyHash) == "" &&
		!diag.AccountIdentityKnown &&
		diag.AntigravityLoginSource == "" &&
		strings.TrimSpace(diag.AntigravityFileLogin.AccountKeyHash) == ""
}

type antigravityMonitorBatch struct {
	owner            AntigravityOwnerCoordinator
	externalOwner    bool
	hasLKG           bool
	sourceOwnerGen   uint64
	preFP            string
	hasPreFP         bool
	preInc           bool
	postFP           string
	hasPostFP        bool
	postInc          bool
	hostShifted      bool
	accountCredChg   bool
	retentionBlocked bool
	observeCred      func([]RuntimeDiagnostic, DiscoveryOptions) (string, bool, bool)
	onHostShift      func(postFP string)
	tracker          *antigravityMonitorTracker
	onCredChanged    func(string)
	onCredSwitch     func(previousFingerprint, currentFingerprint string)
	requested        map[string]bool
}

func (b *antigravityMonitorBatch) checkHost(diags []RuntimeDiagnostic, discovery DiscoveryOptions) (fallbackAllowed, retentionAllowed bool) {
	b.postFP, b.hasPostFP, b.postInc = b.observeCred(diags, discovery)
	var shifted bool
	fallbackAllowed, retentionAllowed, shifted = antigravityHostFallbackDecision(
		b.preFP, b.hasPreFP, b.preInc,
		b.postFP, b.hasPostFP, b.postInc,
		b.accountCredChg, b.retentionBlocked,
	)
	if shifted {
		b.hostShifted = true
		b.onHostShift(b.postFP)
		b.sourceOwnerGen = antigravityMonitorApplyCredentialWithdrawal(
			b.owner, b.externalOwner, b.sourceOwnerGen,
			b.preFP, b.postFP, true,
			b.tracker, b.onCredChanged, b.onCredSwitch,
		)
		b.requested["antigravity"] = true
	}
	return fallbackAllowed, retentionAllowed
}

func (b *antigravityMonitorBatch) reconcileBatch(
	current, published, next DiscoveryResult,
	discovery DiscoveryOptions,
	active, runtimeBusy bool,
) (DiscoveryResult, bool) {
	fallbackAllowed, retentionAllowed := !b.accountCredChg, !b.retentionBlocked
	if active {
		fallbackAllowed, retentionAllowed = b.checkHost(next.Diagnostics, discovery)
	}
	if runtimeBusy {
		next = retainReadyRuntimesDuringInconclusiveProbesWithPolicy(current, published, next, retentionAllowed)
	}
	if b.hasLKG && active {
		next = reconcileAntigravityWithOwner(b.owner, b.sourceOwnerGen, current, next, discovery.Environment, fallbackAllowed)
	}
	return next, retentionAllowed
}

func (b *antigravityMonitorBatch) reconcileSupplemental(
	current, next DiscoveryResult,
	discovery DiscoveryOptions,
	probedTypes []string,
) DiscoveryResult {
	if !b.hasLKG || !slices.Contains(probedTypes, "antigravity") {
		return next
	}
	fallbackAllowed, _ := b.checkHost(next.Diagnostics, discovery)
	return reconcileAntigravityWithOwner(b.owner, b.sourceOwnerGen, current, next, discovery.Environment, fallbackAllowed)
}

func finalizeAntigravityBackfill(
	owner AntigravityOwnerCoordinator,
	externalOwner, hasLKG bool,
	sourceOwnerGen uint64,
	preFP string, hasPreFP, preInc bool,
	current, found DiscoveryResult,
	backfillRuntimes []string,
	discovery DiscoveryOptions,
	observeCred func([]RuntimeDiagnostic, DiscoveryOptions) (string, bool, bool),
) (merged DiscoveryResult, fresh bool) {
	postFP, hasPostFP, postInc := observeCred(found.Diagnostics, discovery)
	fallbackAllowed, _, hostShifted := antigravityHostFallbackDecision(preFP, hasPreFP, preInc, postFP, hasPostFP, postInc, false, false)
	if hostShifted {
		sourceOwnerGen = owner.WithdrawAntigravityForCredentialChange(sourceOwnerGen, preFP, postFP, true)
	}
	merged = MergeDiscoveryResult(current, found.Diagnostics)
	if hasLKG && slices.Contains(backfillRuntimes, "antigravity") {
		merged = reconcileAntigravityWithOwner(owner, sourceOwnerGen, current, merged, discovery.Environment, fallbackAllowed)
	}
	fresh = antigravityObservationAccepted(found.Diagnostics, merged.Diagnostics, backfillRuntimes)
	if fresh && !hostShifted {
		merged = merged.WithDiagnostics(stampAntigravityObservedFingerprint(merged.Diagnostics, postFP, postInc))
	}
	merged = withAntigravitySourceOwnerGen(withAntigravityObservationCached(merged, !fresh), externalOwner, sourceOwnerGen)
	return merged, fresh
}

func antigravityMonitorApplyPostProbe(
	owner AntigravityOwnerCoordinator,
	externalOwner bool,
	sourceOwnerGen uint64,
	next DiscoveryResult,
	antigravityFresh bool,
	credChanged bool,
	hostShifted bool,
	postFP string,
	postInc bool,
	tracker *antigravityMonitorTracker,
	quotaCooldown *QuotaCooldownTracker,
	onCredentialsChanged func(string),
	hasExternalPending func() bool,
) (updated DiscoveryResult, nextOwnerGen uint64, fresh bool, observedConflict bool, forceReconcile bool) {
	updated = next
	nextOwnerGen = sourceOwnerGen
	fresh = antigravityFresh
	if fresh && !hostShifted {
		updated = updated.WithDiagnostics(stampAntigravityObservedFingerprint(updated.Diagnostics, postFP, postInc))
	}
	updated = withAntigravityObservationCached(updated, !fresh)
	if agyDiag := findRuntimeDiagnostic(updated.Diagnostics, "antigravity"); agyDiag != nil && fresh {
		observedConflict = antigravityObservedAccountConflicts(updated.Diagnostics, fresh, quotaCooldown)
		prevFreshDiag := findRuntimeDiagnostic(tracker.previousFreshDiagnostics(), "antigravity")
		identityConflict := prevFreshDiag != nil && antigravityIdentityConflictsWithPrevious(*prevFreshDiag, *agyDiag)
		shouldNotify := !credChanged && !hostShifted && !tracker.awaitingHostObservation &&
			(observedConflict || identityConflict ||
				(antigravityDiagnosticAccountChanged(tracker.previousFreshDiagnostics(), updated.Diagnostics) &&
					(quotaCooldown == nil || agyDiag.Status != "ready" || !quotaCooldown.MatchesObservedAccount("antigravity", agyDiag.AccountKeyHash))))
		transition := owner.ObserveAntigravityIdentityTransition(nextOwnerGen, *agyDiag, shouldNotify)
		nextOwnerGen = transition.NextOwnerGen
		if transition.Stale {
			fresh = false
			updated = withAntigravityObservationCached(updated, true)
		} else if transition.ForcePublish || identityConflict {
			forceReconcile = true
		}
	}
	onCredsForTracker := onCredentialsChanged
	if externalOwner {
		onCredsForTracker = nil
	}
	trackerConflict, trackerForce := tracker.reconcilePostProbe(
		updated.Diagnostics,
		credChanged || hostShifted,
		fresh,
		quotaCooldown,
		onCredsForTracker,
		hasExternalPending,
	)
	observedConflict = observedConflict || trackerConflict
	forceReconcile = forceReconcile || trackerForce
	return updated, nextOwnerGen, fresh, observedConflict, forceReconcile
}

func antigravityMonitorApplyCredentialWithdrawal(
	owner AntigravityOwnerCoordinator,
	externalOwner bool,
	sourceOwnerGen uint64,
	previousFP, currentFP string,
	isSwitch bool,
	tracker *antigravityMonitorTracker,
	onCredentialsChanged func(string),
	onCredentialSwitch func(previousFingerprint, currentFingerprint string),
) uint64 {
	nextOwnerGen := owner.WithdrawAntigravityForCredentialChange(sourceOwnerGen, previousFP, currentFP, isSwitch)
	if !externalOwner {
		tracker.notifyHostCredentialsChanged(onCredentialsChanged, onCredentialSwitch, previousFP, currentFP)
	} else {
		tracker.awaitingHostObservation = true
		tracker.noteCredentialsNotified()
	}
	return nextOwnerGen
}
