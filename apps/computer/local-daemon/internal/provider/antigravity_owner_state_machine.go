package provider

import (
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
	localworkspace "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
)

// AntigravityIdentityTransitionOutcome reports the atomic result of committing
// an incompatible Antigravity identity transition (such as A -> B, explicit
// logout, or executable withdrawal) through the single ownership state machine.
type AntigravityIdentityTransitionOutcome struct {
	NextOwnerGen uint64
	ForcePublish bool
	Stale        bool
}

// AntigravityOwnerCoordinator is the single authoritative ownership state
// machine enforcing one monotonic ownerGen and one strict lock hierarchy
// (inventory.mu -> lkgCache.mu) across RuntimeMonitor, AntigravityLKGCache,
// and runtimeInventory.
type AntigravityOwnerCoordinator interface {
	CurrentAntigravityOwnerGen() uint64
	ReconcileAntigravityLKG(
		sourceOwnerGen uint64,
		previous RuntimeDiagnostic,
		hasPrevious bool,
		next RuntimeDiagnostic,
		env map[string]string,
		fallbackAllowed bool,
	) (RuntimeDiagnostic, bool)
	WithdrawAntigravityForCredentialChange(
		sourceOwnerGen uint64,
		previousFP, currentFP string,
		isSwitch bool,
	) uint64
	ObserveAntigravityIdentityTransition(
		sourceOwnerGen uint64,
		next RuntimeDiagnostic,
		notifyCredentialsChanged bool,
	) AntigravityIdentityTransitionOutcome
}

// LocalAntigravityOwnerCoordinator implements AntigravityOwnerCoordinator for
// standalone monitor sessions that do not share a Daemon runtimeInventory.
// It enforces the exact same mu -> lkgCache.mu lock hierarchy and monotonic
// ownerGen CAS fencing.
type LocalAntigravityOwnerCoordinator struct {
	mu             sync.Mutex
	ownerGen       uint64
	cache          *AntigravityLKGCache
	credFP         string
	hasCredFP      bool
	accountKeyHash string
	accountEmail   string
	execPath       string
	version        string
	ready          bool
	withdrawn      bool
}

// NewLocalAntigravityOwnerCoordinator constructs a standalone owner state
// machine seeded from initial diagnostics and backed by cache.
func NewLocalAntigravityOwnerCoordinator(cache *AntigravityLKGCache, initial []RuntimeDiagnostic) *LocalAntigravityOwnerCoordinator {
	coord := &LocalAntigravityOwnerCoordinator{
		ownerGen: 1,
		cache:    cache,
	}
	if agy := findRuntimeDiagnostic(initial, "antigravity"); agy != nil {
		coord.execPath = agy.ExecutablePath
		coord.version = agy.Version
		if agy.Status == "ready" && !agy.AccountIdentityInconclusive {
			coord.ready = true
			coord.accountKeyHash = strings.TrimSpace(agy.AccountKeyHash)
			coord.accountEmail = strings.TrimSpace(agy.AccountEmail)
			if cache != nil && !agy.AccountObservationCached && !agy.authProbeDegraded && len(agy.Models) > 0 {
				cache.SaveFromDiagnostic(*agy)
			}
		}
	}
	return coord
}

// CurrentAntigravityOwnerGen returns the current monotonic owner generation.
func (c *LocalAntigravityOwnerCoordinator) CurrentAntigravityOwnerGen() uint64 {
	if c == nil {
		return 0
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.ownerGen
}

// ReconcileAntigravityLKG reconciles next with the LKG cache strictly under
// c.mu -> cache.mu while validating sourceOwnerGen == c.ownerGen so stale
// completions from an older owner never clobber a newer verified owner.
func (c *LocalAntigravityOwnerCoordinator) ReconcileAntigravityLKG(
	sourceOwnerGen uint64,
	previous RuntimeDiagnostic,
	hasPrevious bool,
	next RuntimeDiagnostic,
	env map[string]string,
	fallbackAllowed bool,
) (RuntimeDiagnostic, bool) {
	if c == nil || c.cache == nil || next.Type != "antigravity" {
		return next, false
	}
	var (
		inspected localworkspace.AntigravityExecutableInspection
		execValid = true
	)
	if next.Status == "ready" || isTransientAntigravityCatalogFailure(next) {
		inspected, execValid = InspectAntigravityDiagnosticExecutable(next)
	}

	c.mu.Lock()
	defer c.mu.Unlock()
	if sourceOwnerGen != c.ownerGen {
		return next, false
	}
	if next.AccountObservationCached {
		return next, false
	}
	if !execValid || next.AntigravityExecutableWithdrawn ||
		(hasPrevious && ((previous.ExecutablePath != "" && next.ExecutablePath != "" && previous.ExecutablePath != next.ExecutablePath) ||
			(previous.Version != "" && next.Version != "" && previous.Version != next.Version))) {
		c.cache.Invalidate("antigravity")
		if !execValid || next.AntigravityExecutableWithdrawn {
			c.ownerGen++
			c.ready = false
			c.withdrawn = true
			c.accountKeyHash = ""
			c.accountEmail = ""
			return QuarantinedAntigravityDiagnostic(next, true), false
		}
	} else if (next.Status == "ready" || isTransientAntigravityCatalogFailure(next)) &&
		!FastVerifyAntigravityExecutableUnchanged(next, inspected) {
		c.cache.Invalidate("antigravity")
		c.ownerGen++
		c.ready = false
		c.withdrawn = true
		c.accountKeyHash = ""
		c.accountEmail = ""
		return QuarantinedAntigravityDiagnostic(next, true), false
	}

	prevHash := ""
	if hasPrevious && fallbackAllowed && !c.withdrawn &&
		!antigravityIdentityConflictsWithPrevious(previous, next) &&
		(previous.ExecutablePath == "" || next.ExecutablePath == "" || previous.ExecutablePath == next.ExecutablePath) &&
		(previous.Version == "" || next.Version == "" || previous.Version == next.Version) {
		prevHash = strings.TrimSpace(previous.AccountKeyHash)
	}
	updated, applied := c.cache.ReconcileAntigravityDiagnostic(next, env, prevHash)
	if !applied {
		if next.Status == "ready" && len(next.Models) > 0 && !next.authProbeDegraded && !next.AccountIdentityInconclusive {
			c.ready = true
			c.withdrawn = false
			c.accountKeyHash = strings.TrimSpace(next.AccountKeyHash)
			c.accountEmail = strings.TrimSpace(next.AccountEmail)
			c.execPath = next.ExecutablePath
			c.version = next.Version
		}
		return next, false
	}
	if hasPrevious && !antigravityIdentityConflictsWithPrevious(previous, next) &&
		updated.AccountEmail == "" && previous.AccountEmail != "" &&
		previous.AccountKeyHash != "" && previous.AccountKeyHash == updated.AccountKeyHash {
		updated.AccountEmail = previous.AccountEmail
		updated.AccountIdentityKnown = previous.AccountIdentityKnown
		updated.AntigravityLoginSource = previous.AntigravityLoginSource
		updated.AntigravityFileLogin = previous.AntigravityFileLogin
		updated.AntigravityFileRetry = previous.AntigravityFileRetry
	}
	return updated, true
}

// WithdrawAntigravityForCredentialChange atomically purges LKG and advances
// ownerGen under c.mu -> cache.mu unless a newer owner already matches
// currentFP.
func (c *LocalAntigravityOwnerCoordinator) WithdrawAntigravityForCredentialChange(
	sourceOwnerGen uint64,
	previousFP, currentFP string,
	isSwitch bool,
) uint64 {
	if c == nil {
		return sourceOwnerGen
	}
	currFP := strings.TrimSpace(currentFP)
	c.mu.Lock()
	defer c.mu.Unlock()
	if isSwitch && c.hasCredFP && currFP != "" && c.credFP == currFP && !c.withdrawn {
		return c.ownerGen
	}
	if sourceOwnerGen != 0 && sourceOwnerGen != c.ownerGen {
		return c.ownerGen
	}
	if c.cache != nil {
		c.cache.Invalidate("antigravity")
	}
	c.ownerGen++
	c.ready = false
	c.withdrawn = true
	c.accountKeyHash = ""
	c.accountEmail = ""
	if currFP != "" {
		c.credFP = currFP
		c.hasCredFP = true
	} else {
		c.credFP = ""
		c.hasCredFP = false
	}
	return c.ownerGen
}

// ObserveAntigravityIdentityTransition atomically commits incompatible
// identity transitions (A -> B, logout, refusal, or executable withdrawal)
// under c.mu -> cache.mu using conditional InvalidateIfAccountNot when a
// successor identity is verified and unconditional Invalidate otherwise.
func (c *LocalAntigravityOwnerCoordinator) ObserveAntigravityIdentityTransition(
	sourceOwnerGen uint64,
	next RuntimeDiagnostic,
	_ bool,
) AntigravityIdentityTransitionOutcome {
	if c == nil {
		return AntigravityIdentityTransitionOutcome{NextOwnerGen: sourceOwnerGen}
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if sourceOwnerGen != c.ownerGen {
		return AntigravityIdentityTransitionOutcome{NextOwnerGen: c.ownerGen, Stale: true}
	}
	nextHash := strings.TrimSpace(next.AccountKeyHash)
	nextEmail := strings.TrimSpace(next.AccountEmail)
	nextReady := next.Status == "ready" && !next.AccountIdentityInconclusive
	accountChanged := c.ready && nextReady && AntigravityAccountIdentityChanged(c.accountEmail, c.accountKeyHash, nextEmail, nextHash)
	droppedReady := c.ready && !nextReady
	execWithdrawn := next.AntigravityExecutableWithdrawn
	if !accountChanged && !droppedReady && !execWithdrawn {
		return AntigravityIdentityTransitionOutcome{NextOwnerGen: c.ownerGen}
	}
	keepHash := ""
	if nextReady && !next.AccountObservationCached && isValidLKGAccountKeyHash(nextHash) && !execWithdrawn {
		keepHash = nextHash
	}
	if c.cache != nil {
		if keepHash != "" {
			c.cache.InvalidateIfAccountNot("antigravity", keepHash)
		} else {
			c.cache.Invalidate("antigravity")
		}
	}
	c.ownerGen++
	c.ready = false
	c.withdrawn = !nextReady || execWithdrawn
	if !nextReady || execWithdrawn {
		c.accountKeyHash = ""
		c.accountEmail = ""
	}
	return AntigravityIdentityTransitionOutcome{
		NextOwnerGen: c.ownerGen,
		ForcePublish: true,
	}
}

// InspectAntigravityDiagnosticExecutable inspects diag's canonical executable
// via Slice 2A's single-handle InspectAntigravityExecutable and validates
// EntryPath, FileInfo continuity, and recorded SHA-256 digest consistency.
func InspectAntigravityDiagnosticExecutable(diag RuntimeDiagnostic) (localworkspace.AntigravityExecutableInspection, bool) {
	if diag.Type != "antigravity" {
		return localworkspace.AntigravityExecutableInspection{}, true
	}
	rawExe := strings.TrimSpace(diag.ExecutablePath)
	if !isValidLKGExecutablePath(rawExe) {
		return localworkspace.AntigravityExecutableInspection{}, false
	}
	cleanExe := filepath.Clean(rawExe)
	entryPath := strings.TrimSpace(diag.EntryPath)
	if entryPath != "" {
		if strings.ContainsRune(entryPath, 0) || ValidateRuntimeExecutable(entryPath, cleanExe) != nil {
			return localworkspace.AntigravityExecutableInspection{}, false
		}
	}
	inspected := localworkspace.InspectAntigravityExecutable(cleanExe, diag.ExecutableOverride)
	hasRealBinding := diag.executable != nil ||
		diag.AntigravityFileLogin.Script != nil ||
		strings.TrimSpace(diag.AntigravityExecFingerprint) != ""
	if hasRealBinding {
		if !inspected.RegularFile || inspected.Info == nil || strings.TrimSpace(inspected.Fingerprint) == "" {
			return inspected, false
		}
		if !antigravityInspectionMatchesProbeInfo(inspected, diag.executable, diag.AntigravityFileLogin.Script) {
			return inspected, false
		}
		if recordedFP := strings.TrimSpace(diag.AntigravityExecFingerprint); recordedFP != "" && inspected.Fingerprint != recordedFP {
			return inspected, false
		}
		return inspected, true
	}
	if inspected.RegularFile {
		return inspected, strings.TrimSpace(inspected.Fingerprint) != ""
	}
	return inspected, inspected.NotExist && !inspected.CustomWrapper
}

// FastVerifyAntigravityExecutableUnchanged performs an O(1) Lstat and
// EntryPath check under lock against an earlier off-lock
// InspectAntigravityDiagnosticExecutable result without re-hashing the binary.
func FastVerifyAntigravityExecutableUnchanged(diag RuntimeDiagnostic, inspected localworkspace.AntigravityExecutableInspection) bool {
	if diag.Type != "antigravity" {
		return true
	}
	rawExe := strings.TrimSpace(diag.ExecutablePath)
	if !isValidLKGExecutablePath(rawExe) {
		return false
	}
	cleanExe := filepath.Clean(rawExe)
	if entryPath := strings.TrimSpace(diag.EntryPath); entryPath != "" {
		if strings.ContainsRune(entryPath, 0) || ValidateRuntimeExecutable(entryPath, cleanExe) != nil {
			return false
		}
	}
	return verifyExecutableUnchangedSinceInspection(cleanExe, inspected)
}

// QuarantinedAntigravityDiagnostic builds a fail-closed placeholder diagnostic
// stripping models and account metadata when Antigravity's executable or host
// ownership becomes invalid before publication.
func QuarantinedAntigravityDiagnostic(diag RuntimeDiagnostic, execWithdrawn bool) RuntimeDiagnostic {
	msg := "Antigravity account state changed; rechecking"
	if execWithdrawn {
		msg = "Antigravity executable changed; rechecking"
	}
	out := RuntimeDiagnostic{
		Type:                           "antigravity",
		Status:                         "error",
		Protocol:                       diag.Protocol,
		CheckedAt:                      time.Now().UTC(),
		Version:                        diag.Version,
		AvailableVersion:               diag.AvailableVersion,
		ExecutableOverride:             diag.ExecutableOverride,
		ExecutableOverrideSource:       diag.ExecutableOverrideSource,
		Models:                         []RuntimeModel{},
		Preferred:                      diag.Preferred,
		Error:                          &DiagnosticError{Code: RuntimeErrorCodeDiagnosticFailed, Message: msg},
		ExecutablePath:                 diag.ExecutablePath,
		EntryPath:                      diag.EntryPath,
		ExecutionPath:                  diag.ExecutionPath,
		AccountObservationCached:       true,
		AntigravityExecutableWithdrawn: execWithdrawn,
		searchPath:                     diag.searchPath,
		candidatePaths:                 slices.Clone(diag.candidatePaths),
		candidateInfos:                 slices.Clone(diag.candidateInfos),
	}
	return out
}

// applyNonReadyIdentity records authoritative local-only identity and store
// provenance from a failed probe (such as empty-catalog custom wrapper switch
// A -> B or rejected OAuth -> API key) while clearing wire AccountEmail and
// wiping all identity metadata on explicit authentication_required or terminal
// statuses.
func (d *RuntimeDiagnostic) applyNonReadyIdentity(outcome runtimeProbeOutcome) {
	d.AccountEmail, d.AccountKeyHash, d.AccountIdentityKnown = "", "", false
	d.AntigravityLoginSource = ""
	d.AntigravityFileRetry = false
	d.AntigravityFileLogin = localworkspace.AntigravityFileLogin{}
	d.AntigravityObservedFingerprint = ""
	d.AntigravityExecutableWithdrawn = false
	d.AccountIdentityInconclusive = outcome.accountIdentityInconclusive
	if outcome.Status != "error" || outcome.accountIdentityInconclusive {
		return
	}
	hasSignal := outcome.accountIdentityKnown ||
		strings.TrimSpace(outcome.accountKeyHash) != "" ||
		strings.TrimSpace(outcome.accountEmail) != "" ||
		outcome.antigravityLoginSource != "" ||
		strings.TrimSpace(outcome.antigravityFileLogin.AccountKeyHash) != ""
	if !hasSignal {
		return
	}
	d.AntigravityLoginSource = outcome.antigravityLoginSource
	d.AntigravityFileRetry = outcome.antigravityFileRetry
	d.AntigravityFileLogin = outcome.antigravityFileLogin
	if isAntigravityCustomWrapperDiagnostic(*d) && d.AntigravityFileLogin.Wrapper {
		d.AntigravityFileLogin.Script = d.executable
	}
	d.AccountKeyHash = strings.TrimSpace(outcome.accountKeyHash)
	d.AccountIdentityKnown = outcome.accountIdentityKnown || d.AccountKeyHash != "" || strings.TrimSpace(outcome.accountEmail) != ""
}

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
	if nextEmail != "" && prevEmail == "" && prevHash == "" {
		return true
	}
	return false
}

// AntigravityCarriedLacksContinuity reports whether a carried or cached ready
// Antigravity diagnostic lacks continuity with live ready Antigravity state
// (different account, store, route, version, executable, or digest).
func AntigravityCarriedLacksContinuity(live, carried RuntimeDiagnostic) bool {
	if live.Type != "antigravity" || carried.Type != "antigravity" || live.Status != "ready" || carried.Status != "ready" {
		return false
	}
	if live.ExecutablePath != carried.ExecutablePath {
		return true
	}
	if live.Version != "" && carried.Version != "" && live.Version != carried.Version {
		return true
	}
	if live.AntigravityExecFingerprint != "" && carried.AntigravityExecFingerprint != "" &&
		live.AntigravityExecFingerprint != carried.AntigravityExecFingerprint {
		return true
	}
	if AntigravityAccountIdentityChanged(live.AccountEmail, live.AccountKeyHash, carried.AccountEmail, carried.AccountKeyHash) {
		return true
	}
	if live.AntigravityLoginSource != "" && carried.AntigravityLoginSource != "" &&
		live.AntigravityLoginSource != carried.AntigravityLoginSource {
		return true
	}
	if live.AntigravityFileLogin.Route() != carried.AntigravityFileLogin.Route() {
		return true
	}
	return false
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

func sameRuntimeModels(left, right []RuntimeModel) bool {
	if len(left) == 0 && len(right) == 0 {
		return true
	}
	return reflect.DeepEqual(left, right)
}

func sameRuntimeCommands(left, right []RuntimeCommand) bool {
	if len(left) == 0 && len(right) == 0 {
		return true
	}
	return reflect.DeepEqual(left, right)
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
	if diag.Type != "antigravity" || diag.Status != "error" {
		return false
	}
	if diag.AntigravityExecutableWithdrawn {
		return false
	}
	return strings.TrimSpace(diag.AccountKeyHash) == "" &&
		!diag.AccountIdentityKnown &&
		diag.AntigravityLoginSource == "" &&
		strings.TrimSpace(diag.AntigravityFileLogin.AccountKeyHash) == ""
}

// AntigravityExecutableInfoForTest binds an os.FileInfo onto an Antigravity
// diagnostic for deterministic executable-replacement tests across packages.
func AntigravityExecutableInfoForTest(diag *RuntimeDiagnostic, info os.FileInfo, execFingerprint string) {
	if diag == nil {
		return
	}
	diag.executable = info
	diag.AntigravityExecFingerprint = strings.TrimSpace(execFingerprint)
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

func antigravityResultConclusive(result DiscoveryResult) bool {
	diagnostic := findRuntimeDiagnostic(result.Diagnostics, "antigravity")
	if diagnostic == nil || diagnostic.authProbeFailed || diagnostic.AccountIdentityInconclusive {
		return false
	}
	return diagnostic.Status == "ready" || diagnostic.Status == "authentication_required"
}

func antigravityWrapperChanged(diagnostic RuntimeDiagnostic) bool {
	if diagnostic.AntigravityFileLogin.Script != nil {
		return runtimeExecutableChanged(diagnostic)
	}
	return diagnostic.Status == "error" && runtimeExecutableChanged(diagnostic) && isAntigravityCustomWrapperDiagnostic(diagnostic)
}
