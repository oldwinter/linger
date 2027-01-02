package provider

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"log/slog"
	"maps"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"slices"
	"strings"
	"time"

	localworkspace "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
)

// RuntimeMonitorOptions configures periodic Runtime diagnostic monitoring.
type RuntimeMonitorOptions struct {
	Initial   DiscoveryResult
	Discovery DiscoveryOptions
	// ResolveDiscovery returns the live DiscoveryOptions when Runtime profile
	// environments or executable paths can change without restarting the Daemon.
	ResolveDiscovery      func() DiscoveryOptions
	RefreshInterval       time.Duration
	FullRefreshEveryTicks int
	// ReadyRefreshInterval sets the minimum interval between routine periodic
	// re-probes (both auth-only and scheduled full discovery ticks) for a
	// Runtime that is already ready, not degraded by recent probe failures, and
	// unchanged in its executable, environment, terminal PATH, and watched
	// credential/config files. When positive, healthy ready Runtimes are skipped
	// until ReadyRefreshInterval elapses and due healthy Runtimes are staggered
	// to at most one per tick to avoid parallel cold-start contention. Zero
	// disables ready-state throttling.
	ReadyRefreshInterval time.Duration
	// SteadyAuthRefreshEveryTicks throttles ready-runtime auth probes when set.
	SteadyAuthRefreshEveryTicks map[string]int
	// OnAntigravityCredentialsChanged observes local credential fingerprint changes.
	OnAntigravityCredentialsChanged func()
	OnChanged                       func(DiscoveryResult) error
	// OnBackfillComplete runs once after startup backfill probing finishes.
	OnBackfillComplete func()
	OnError            func(error)
	Discover           func(context.Context, DiscoveryOptions) (DiscoveryResult, error)
	// TerminalEnvironment caches the login-shell PATH across full discovery
	// ticks when Discover is nil. When nil, the monitor creates its own cache.
	TerminalEnvironment *TerminalEnvironmentCache
	// Shape projects each DiscoveryResult after full discovery or
	// authentication refresh (for example applying a persisted BYOK catalog
	// overlay) before diffing against current diagnostics or publishing.
	Shape func(DiscoveryResult) DiscoveryResult
	// RefreshAllowed reports whether periodic discovery and authentication
	// refreshes should run. Nil means allowed.
	RefreshAllowed     func() bool
	FullRefreshAllowed func() bool
	// BeforePeriodicRefresh refreshes managed profiles on idle full ticks.
	// Explicit refresh requests already follow a profile write.
	BeforePeriodicRefresh func(context.Context)
	// RuntimeBusy reports an active operation. A running operation proves its
	// Runtime works, so an inconclusive auth probe then keeps the ready state.
	RuntimeBusy func() bool
	// Refresh asks for a full discovery before the next scheduled one, for
	// example after a local model load changed Pi's model list. The request
	// waits while FullRefreshAllowed is false.
	Refresh <-chan struct{}
	// Reshape publishes a changed overlay without rediscovering unrelated runtimes.
	Reshape <-chan struct{}
	// RefreshRuntime asks for an immediate targeted re-probe of the named
	// Runtime type (for example after a live operation fails with
	// authentication_required), bypassing ready-state throttling and backoff.
	RefreshRuntime <-chan string
	// CheckCredentials wakes the monitor to re-evaluate external credential
	// fingerprints (for example after a lightweight filesystem or Keychain-DB
	// stat change) without running any CLI probes unless a credential
	// fingerprint actually changed.
	CheckCredentials <-chan struct{}
	// InitialPublished is what the caller already published for Initial,
	// such as the hello's diagnostics; nil publishes Shape(Initial).
	InitialPublished *DiscoveryResult
	// BackfillRuntimes names Runtime types deferred from startup discovery so the
	// monitor probes and merges them immediately after startup without waiting
	// for the first periodic refresh tick.
	BackfillRuntimes []string
	// AntigravityCredentialFingerprint overrides the zero-prompt Antigravity
	// account identity probe used to detect external account switches without
	// invalidating quota cooldowns on routine OAuth token refreshes. Defaults
	// to localworkspace.AntigravityAccountIdentityFingerprint.
	AntigravityCredentialFingerprint func(map[string]string) string
	// OnCredentialsChanged is called when a Runtime's external credential
	// revision changes between monitor ticks so the Daemon can immediately
	// invalidate parked residents, quota cooldowns, and rejected models.
	OnCredentialsChanged func(runtimeType string)
	// OnAntigravityCredentialSwitch is the fingerprint-aware counterpart to
	// OnCredentialsChanged for host Antigravity credential switches. When set,
	// it receives both the retiring and newly active fingerprints so cooldowns
	// and in-flight operations already running on the new account are preserved.
	OnAntigravityCredentialSwitch func(previousFingerprint, currentFingerprint string)
	// AntigravityRefreshGeneration optionally returns the monotonic sequence
	// number of an in-flight urgent Antigravity refresh request (0 when idle),
	// captured before probing so only probes started at or after that request
	// can settle it.
	AntigravityRefreshGeneration func() uint64
	// OnAntigravityRefreshSettled is called after a fresh accepted Antigravity
	// probe completes -- even when diagnostics were unchanged and OnChanged was
	// skipped -- so the caller can settle the matching urgent refresh request
	// generation and avoid repeated post-TTL urgent probe storms.
	OnAntigravityRefreshSettled func(seq uint64, freshReady bool)
	// OnCatalogObserved is called when a real, non-cached probe started at
	// observedAt finishes with status "ready" and a fresh model catalog for
	// runtimeType. Returning true tells the monitor that externally filtered
	// catalog visibility changed (for example, a previously rejected model was
	// reconciled) so OnChanged runs even when the unshaped diagnostics match
	// what was last published.
	OnCatalogObserved func(runtimeType string, observedAt time.Time, models []RuntimeModel) bool
	// AntigravityCredentialFingerprintChecked is the inconclusive-aware variant
	// of AntigravityCredentialFingerprint. When inconclusive is true (e.g. a
	// transient macOS Keychain timeout), the monitor keeps the last verified
	// fingerprint and does not trigger a false credential change or backoff reset.
	AntigravityCredentialFingerprintChecked func(map[string]string) (string, bool)
	// MemoryPressure returns the host's current memory pressure tier ("normal",
	// "warning", or "critical"). When non-normal while RuntimeBusy() is true,
	// routine cold-start CLI auth probes are skipped to avoid compounding swap.
	MemoryPressure func() string
	// QuotaCooldown optionally links the Daemon's active quota cooldown tracker
	// so confirming an effective wrapper account already adopted by a live
	// execution does not falsely fire OnCredentialsChanged and wipe its active
	// cooldown, while a conflicting discovery refresh invalidates the stale
	// adopted account.
	QuotaCooldown *QuotaCooldownTracker
	// HasPendingAntigravityCredentialReconciliation optionally reports whether
	// the caller holds an unconsumed Antigravity credential-change notification
	// that must be reconciled on the next fresh accepted Antigravity probe even
	// when diagnostics match what was last published.
	HasPendingAntigravityCredentialReconciliation func() bool
	// CatalogLKGCache optionally persists and serves Last-Known-Good (LKG)
	// Antigravity model catalogs across transient probe failures and restarts,
	// capping degraded retry backoff at RuntimeCatalogLKGMaxBackoff (5m).
	CatalogLKGCache *AntigravityLKGCache
	// AntigravityOwner optionally binds the monitor to the single authoritative
	// Antigravity ownership state machine (runtimeInventory in the Daemon) so
	// all probes, LKG updates, and withdrawals share one monotonic ownerGen and
	// one strict lock order (inventory.mu -> lkgCache.mu).
	AntigravityOwner AntigravityOwnerCoordinator
}

const transientRuntimeFailureThreshold = 3

// MonitorRuntimeDiagnostics periodically refreshes Runtime authentication and
// full discovery state until ctx ends or OnChanged/OnError aborts.
func MonitorRuntimeDiagnostics(ctx context.Context, options RuntimeMonitorOptions) error {
	if options.RefreshInterval <= 0 || options.FullRefreshEveryTicks < 1 || options.OnChanged == nil {
		return errors.New("Runtime diagnostic monitor options are invalid")
	}
	resolveDiscovery := func() DiscoveryOptions {
		if options.ResolveDiscovery != nil {
			return options.ResolveDiscovery()
		}
		return options.Discovery
	}
	// current is what discovery and the authentication probes found, the
	// input of the next probe and of the retain rules, which compare a
	// Runtime's own status and probe provenance. published is current after
	// Shape, which adds catalog entries and statuses no probe produced (a
	// BYOK catalog, the local models Pi lists only while loaded): it is what
	// OnChanged reports and what the next result is compared against.
	// Feeding a shaped result back into a probe would keep those entries
	// after the condition that added them is gone.
	shape := func(result DiscoveryResult) DiscoveryResult {
		if options.Shape == nil {
			return result
		}
		shaped := options.Shape(result)
		if !shaped.HasAntigravitySourceOwnerGen && result.HasAntigravitySourceOwnerGen {
			shaped.AntigravitySourceOwnerGen = result.AntigravitySourceOwnerGen
			shaped.HasAntigravitySourceOwnerGen = true
		}
		return shaped
	}
	current := options.Initial
	owner := options.AntigravityOwner
	if owner == nil {
		owner = NewLocalAntigravityOwnerCoordinator(options.CatalogLKGCache, current.Diagnostics)
	}
	hasLKG := options.CatalogLKGCache != nil || options.AntigravityOwner != nil
	var published DiscoveryResult
	if options.InitialPublished != nil {
		published = *options.InitialPublished
	} else {
		published = shape(current)
	}
	antigravityTracker := newAntigravityMonitorTracker(current.Diagnostics)
	activeDiscovery := resolveDiscovery()
	prevEnv := maps.Clone(activeDiscovery.Environment)
	prevPaths := maps.Clone(activeDiscovery.ConfiguredPaths)
	prevManaged := maps.Clone(activeDiscovery.ManagedPaths)
	prevBundled := maps.Clone(activeDiscovery.BundledPaths)
	prevPinned := maps.Clone(activeDiscovery.PinnedVersions)
	lastObservedAntigravityFP := localworkspace.AntigravityAuthFingerprint(activeDiscovery.Environment)
	lastAntigravityAuthFingerprint := ""
	if antigravityResultConclusive(current) {
		lastAntigravityAuthFingerprint = lastObservedAntigravityFP
	}
	notifyAntigravityCredentialsIfChanged := func(currentFP string) {
		if currentFP == "" {
			return
		}
		if lastObservedAntigravityFP == "" {
			lastObservedAntigravityFP = currentFP
			return
		}
		if currentFP == lastObservedAntigravityFP {
			return
		}
		lastObservedAntigravityFP = currentFP
		if options.OnAntigravityCredentialsChanged != nil {
			options.OnAntigravityCredentialsChanged()
		}
	}
	antigravityCredCheckedFn := options.AntigravityCredentialFingerprintChecked
	if antigravityCredCheckedFn == nil {
		if options.AntigravityCredentialFingerprint != nil {
			legacyFn := options.AntigravityCredentialFingerprint
			antigravityCredCheckedFn = func(env map[string]string) (string, bool) {
				return legacyFn(env), false
			}
		} else {
			antigravityCredCheckedFn = localworkspace.AntigravityAccountIdentityFingerprintChecked
		}
	}
	observeAntigravityCred := func(diagnostics []RuntimeDiagnostic, discovery DiscoveryOptions) (fingerprint string, ok bool, inconclusive bool) {
		diag := findRuntimeDiagnostic(diagnostics, "antigravity")
		if diag == nil || diag.Status == "not_installed" {
			return "", false, false
		}
		fp, inc := antigravityCredCheckedFn(discovery.Environment)
		if inc {
			return "", false, true
		}
		return fp, true, false
	}
	prevAntigravityCred, hasPrevAntigravityCred, _ := observeAntigravityCred(current.Diagnostics, activeDiscovery)
	prevCredFingerprints := observeRuntimeCredentials(current.Diagnostics, activeDiscovery)
	transientFailures := make(map[string]int)
	stabilityWindow := authProbeStabilityWindow(options.RefreshInterval, options.ReadyRefreshInterval)
	fullRefreshPeriod := time.Duration(options.FullRefreshEveryTicks) * options.RefreshInterval
	backoff := newRuntimeProbeBackoff()
	startNow := time.Now()
	lastReadyVerifiedAt := make(map[string]time.Time)
	var (
		prevResolvedPath    string
		hasPrevResolvedPath bool
	)
	for _, diagnostic := range current.Diagnostics {
		if !hasPrevResolvedPath && diagnostic.ExecutionPath != "" {
			prevResolvedPath = diagnostic.ExecutionPath
			hasPrevResolvedPath = true
		}
		if diagnostic.Status == "ready" && !diagnostic.authProbeDegraded && !diagnostic.AccountIdentityInconclusive {
			verifiedAt := startNow
			if !diagnostic.CheckedAt.IsZero() && !diagnostic.CheckedAt.After(startNow) {
				verifiedAt = diagnostic.CheckedAt
			}
			lastReadyVerifiedAt[diagnostic.Type] = verifiedAt
		}
		if diagnostic.Status == "error" && diagnostic.authProbeTimedOut {
			backoff.recordFailure(diagnostic.Type, true, startNow, startNow, options.RefreshInterval, stabilityWindow)
		}
	}
	termCache := options.TerminalEnvironment
	if termCache == nil && options.Discover == nil {
		termCache = NewTerminalEnvironmentCache()
	}
	discoverWithResolvedEnv := func(ctx context.Context, discoverOptions DiscoveryOptions, resolvedEnv map[string]string, forceTerminalCapture bool) (DiscoveryResult, error) {
		discoverOptions = withAuthProbeAttempts(discoverOptions, backoff, time.Now(), stabilityWindow)
		if options.Discover != nil {
			return options.Discover(ctx, discoverOptions)
		}
		resolved := discoverOptions
		if resolvedEnv != nil {
			resolved.Environment = resolvedEnv
		} else {
			resolved.Environment = termCache.Resolve(ctx, discoverOptions.Environment, forceTerminalCapture)
		}
		prevResolvedPath = resolved.Environment["PATH"]
		hasPrevResolvedPath = true
		return discoverResolved(ctx, resolved), nil
	}
	discover := func(ctx context.Context, discoverOptions DiscoveryOptions, forceTerminalCapture bool) (DiscoveryResult, error) {
		return discoverWithResolvedEnv(ctx, discoverOptions, nil, forceTerminalCapture)
	}
	requested := false
	backfillCompleted := len(options.BackfillRuntimes) == 0
	completeBackfill := func() {
		if backfillCompleted || options.OnBackfillComplete == nil {
			return
		}
		backfillCompleted = true
		options.OnBackfillComplete()
	}
	catalogReconciled := false
	requestedRuntimes := make(map[string]bool)
	if len(options.BackfillRuntimes) > 0 {
		if err := ctx.Err(); err != nil {
			return context.Cause(ctx)
		}
		if options.RefreshAllowed == nil || options.RefreshAllowed() {
			sourceOwnerGen := owner.CurrentAntigravityOwnerGen()
			preBackfillFP, hasPreBackfillFP, preBackfillInc := observeAntigravityCred(current.Diagnostics, activeDiscovery)
			targeted := activeDiscovery
			targeted.Runtimes = slices.Clone(options.BackfillRuntimes)
			backfillAntigravityFP := localworkspace.AntigravityAuthFingerprint(activeDiscovery.Environment)
			probeStarted := time.Now()
			found, err := discover(ctx, targeted, false)
			if err != nil {
				if ctx.Err() != nil {
					return context.Cause(ctx)
				}
				if options.OnError == nil {
					return err
				}
				options.OnError(err)
				requested = true
			} else {
				now := time.Now()
				postBackfillFP, hasPostBackfillFP, postBackfillInc := observeAntigravityCred(found.Diagnostics, activeDiscovery)
				backfillFallbackAllowed, _, backfillHostShifted := antigravityHostFallbackDecision(
					preBackfillFP, hasPreBackfillFP, preBackfillInc,
					postBackfillFP, hasPostBackfillFP, postBackfillInc,
					false, false,
				)
				if backfillHostShifted {
					sourceOwnerGen = owner.WithdrawAntigravityForCredentialChange(sourceOwnerGen, preBackfillFP, postBackfillFP, true)
				}
				updateBackoffForDiagnosticsWithLKG(backoff, current, published, found.Diagnostics, options.BackfillRuntimes, false, probeStarted, now, options.RefreshInterval, stabilityWindow, hasLKG)
				observeReadyCatalogs(options.OnCatalogObserved, found.Diagnostics, options.BackfillRuntimes, probeStarted, false)
				merged := MergeDiscoveryResult(current, found.Diagnostics)
				if hasLKG && slices.Contains(options.BackfillRuntimes, "antigravity") {
					merged = reconcileAntigravityWithOwner(owner, sourceOwnerGen, current, merged, activeDiscovery.Environment, backfillFallbackAllowed)
				}
				backfillFresh := antigravityObservationAccepted(found.Diagnostics, merged.Diagnostics, options.BackfillRuntimes)
				if backfillFresh && !backfillHostShifted {
					merged = merged.WithDiagnostics(stampAntigravityObservedFingerprint(merged.Diagnostics, postBackfillFP, postBackfillInc))
				}
				merged = withAntigravityObservationCached(merged, !backfillFresh)
				if options.AntigravityOwner != nil {
					merged.AntigravitySourceOwnerGen = sourceOwnerGen
					merged.HasAntigravitySourceOwnerGen = true
				}
				antigravityTracker.recordBackfill(backfillFresh, merged.Diagnostics)
				recordVerifiedReadyDiagnostics(lastReadyVerifiedAt, found.Diagnostics, merged.Diagnostics, options.BackfillRuntimes, transientFailures, now)
				shaped := shape(merged)
				if err := options.OnChanged(shaped); err != nil {
					antigravityTracker.recordPublishOutcome(backfillFresh, err)
					if options.OnError != nil {
						options.OnError(err)
						requested = true
					} else {
						return err
					}
				} else {
					antigravityTracker.recordPublishOutcome(backfillFresh, nil)
					current, published = merged, shaped
					if slices.Contains(options.BackfillRuntimes, "antigravity") && antigravityResultConclusive(found) {
						lastAntigravityAuthFingerprint = backfillAntigravityFP
					}
					if fp, ok, inc := observeAntigravityCred(current.Diagnostics, activeDiscovery); !inc {
						prevAntigravityCred, hasPrevAntigravityCred = fp, ok
					}
					prevCredFingerprints = observeRuntimeCredentials(current.Diagnostics, activeDiscovery)
					completeBackfill()
				}
			}
		} else {
			requested = true
		}
	}
	ticker := time.NewTicker(options.RefreshInterval)
	defer ticker.Stop()
	for tick := 0; ; {
		if err := ctx.Err(); err != nil {
			return context.Cause(ctx)
		}
		isTick := false
		checkCredentialsOnly := false
		select {
		case <-ctx.Done():
			return context.Cause(ctx)
		case <-ticker.C:
			tick++
			isTick = true
		case <-options.Reshape:
			if options.RefreshAllowed != nil && !options.RefreshAllowed() {
				continue
			}
			reshapeInput := current
			if options.AntigravityOwner != nil {
				reshapeInput.AntigravitySourceOwnerGen = owner.CurrentAntigravityOwnerGen()
				reshapeInput.HasAntigravitySourceOwnerGen = true
			}
			shaped := shape(reshapeInput)
			if !sameRuntimeDiagnostics(published.Diagnostics, shaped.Diagnostics) || !reflect.DeepEqual(published.PluginInventory, shaped.PluginInventory) {
				if err := options.OnChanged(shaped); err != nil {
					if options.OnError == nil {
						return err
					}
					options.OnError(err)
					continue
				}
				published = shaped
			}
			continue
		case <-options.Refresh:
			requested = true
		case kind := <-options.RefreshRuntime:
			if kind != "" {
				requestedRuntimes[kind] = true
			}
		case <-options.CheckCredentials:
			checkCredentialsOnly = true
		}
		if options.RefreshAllowed != nil && !options.RefreshAllowed() {
			continue
		}
		activeDiscovery = resolveDiscovery()
		envChanged := !maps.Equal(prevEnv, activeDiscovery.Environment) ||
			!maps.Equal(prevPaths, activeDiscovery.ConfiguredPaths) ||
			!maps.Equal(prevManaged, activeDiscovery.ManagedPaths) ||
			!maps.Equal(prevBundled, activeDiscovery.BundledPaths) ||
			!maps.Equal(prevPinned, activeDiscovery.PinnedVersions)
		antigravityAuthFPChanged := false
		if findRuntimeDiagnostic(current.Diagnostics, "antigravity") != nil {
			currentFP := localworkspace.AntigravityAuthFingerprint(activeDiscovery.Environment)
			antigravityAuthFPChanged = currentFP != "" && lastObservedAntigravityFP != "" && currentFP != lastObservedAntigravityFP
			notifyAntigravityCredentialsIfChanged(currentFP)
		}
		nextAntigravityCred, hasNextAntigravityCred, antigravityCredInconclusive := observeAntigravityCred(current.Diagnostics, activeDiscovery)
		accountCredentialChanged := !antigravityCredInconclusive && hasPrevAntigravityCred && hasNextAntigravityCred && nextAntigravityCred != prevAntigravityCred
		// A changed auth fingerprint is already being handled by the immediate
		// auth probe. Keep the public diagnostics unchanged until that probe has
		// established a status transition, while still notifying credential
		// lifecycle consumers below.
		antigravityCredChanged := accountCredentialChanged && !antigravityAuthFPChanged
		sourceOwnerGen := owner.CurrentAntigravityOwnerGen()
		if accountCredentialChanged {
			previousAntigravityCred := prevAntigravityCred
			prevAntigravityCred = nextAntigravityCred
			sourceOwnerGen = antigravityMonitorApplyCredentialWithdrawal(
				owner, options.AntigravityOwner != nil, sourceOwnerGen,
				previousAntigravityCred, nextAntigravityCred, !antigravityAuthFPChanged,
				&antigravityTracker, options.OnCredentialsChanged, options.OnAntigravityCredentialSwitch,
			)
			backoff.reset("antigravity")
			delete(lastReadyVerifiedAt, "antigravity")
			requestedRuntimes["antigravity"] = true
		} else if !antigravityCredInconclusive && !hasPrevAntigravityCred && hasNextAntigravityCred {
			prevAntigravityCred, hasPrevAntigravityCred = nextAntigravityCred, true
		}
		nextCredFingerprints := observeRuntimeCredentials(current.Diagnostics, activeDiscovery)
		for kind, nextFP := range nextCredFingerprints {
			if prevFP, existed := prevCredFingerprints[kind]; existed && nextFP != prevFP {
				requestedRuntimes[kind] = true
			}
		}
		prevCredFingerprints = nextCredFingerprints
		if antigravityAuthFPChanged {
			// The auth fingerprint change is handled by the zero-prompt auth
			// refresh below. Avoid routing it through targeted discovery, which
			// cannot verify the changed credential without a configured path.
			delete(requestedRuntimes, "antigravity")
			backoff.reset("antigravity")
			delete(lastReadyVerifiedAt, "antigravity")
		}
		for kind := range requestedRuntimes {
			if len(activeDiscovery.Runtimes) > 0 && !slices.Contains(activeDiscovery.Runtimes, kind) {
				delete(requestedRuntimes, kind)
				continue
			}
			backoff.reset(kind)
			delete(lastReadyVerifiedAt, kind)
		}
		executablesChanged := runtimeExecutablesChanged(current.Diagnostics)
		if shouldSkipCredentialsOnlyMonitorWake(checkCredentialsOnly, requested, envChanged, executablesChanged, antigravityCredChanged, requestedRuntimes) {
			continue
		}
		antigravityUrgentRefreshSeq := captureAntigravityRefreshGeneration(options.AntigravityRefreshGeneration)
		scheduledFull := isTick && tick%options.FullRefreshEveryTicks == 0
		fullAllowed := options.FullRefreshAllowed == nil || options.FullRefreshAllowed()
		var resolvedEnv map[string]string
		terminalPathChanged := false
		if scheduledFull && fullAllowed && !requested && !envChanged && !executablesChanged && !antigravityCredChanged &&
			options.Discover == nil && termCache != nil {
			resolvedEnv = termCache.Resolve(ctx, activeDiscovery.Environment, false)
			if hasPrevResolvedPath && resolvedEnv["PATH"] != prevResolvedPath {
				terminalPathChanged = true
			}
			prevResolvedPath = resolvedEnv["PATH"]
			hasPrevResolvedPath = true
		}
		var next DiscoveryResult
		var err error
		var probedTypes []string
		var rawObserved []RuntimeDiagnostic
		didFullDiscovery := false
		antigravityFresh := false
		antigravityProbed := false
		antigravityConclusive := false
		sampledAntigravityFP := ""
		skippedAuthRefresh := make(map[string]bool)
		forceFull := requested || envChanged || executablesChanged || terminalPathChanged
		busyUnderMemoryPressure := options.RuntimeBusy != nil && options.RuntimeBusy() &&
			options.MemoryPressure != nil && isElevatedMemoryPressure(options.MemoryPressure())
		if busyUnderMemoryPressure && !forceFull && len(requestedRuntimes) == 0 {
			slog.Debug("runtime_monitor.routine_probe_skipped_memory_pressure",
				"pressure", options.MemoryPressure(),
			)
			continue
		}
		preBatchFP, hasPreBatchFP, preBatchInc := nextAntigravityCred, hasNextAntigravityCred, antigravityCredInconclusive
		postBatchFP, hasPostBatchFP, postBatchInc := preBatchFP, hasPreBatchFP, preBatchInc
		hostShiftedDuringProbe := false
		antigravityRetentionBlocked := antigravityRetentionBlockedByCredentialChange(accountCredentialChanged, antigravityCredChanged, hasLKG, current.Diagnostics)
		checkPostBatchHost := func(diags []RuntimeDiagnostic) (fallbackAllowed, retentionAllowed bool) {
			postBatchFP, hasPostBatchFP, postBatchInc = observeAntigravityCred(diags, activeDiscovery)
			var shifted bool
			fallbackAllowed, retentionAllowed, shifted = antigravityHostFallbackDecision(
				preBatchFP, hasPreBatchFP, preBatchInc,
				postBatchFP, hasPostBatchFP, postBatchInc,
				accountCredentialChanged, antigravityRetentionBlocked,
			)
			if shifted {
				hostShiftedDuringProbe = true
				prevAntigravityCred, hasPrevAntigravityCred = postBatchFP, true
				sourceOwnerGen = antigravityMonitorApplyCredentialWithdrawal(
					owner, options.AntigravityOwner != nil, sourceOwnerGen,
					preBatchFP, postBatchFP, true,
					&antigravityTracker, options.OnCredentialsChanged, options.OnAntigravityCredentialSwitch,
				)
				requestedRuntimes["antigravity"] = true
			}
			return fallbackAllowed, retentionAllowed
		}
		if (forceFull || scheduledFull) && fullAllowed {
			if scheduledFull && !requested && options.BeforePeriodicRefresh != nil {
				options.BeforePeriodicRefresh(ctx)
			}
			if forceFull {
				backoff.resetAll()
				clear(lastReadyVerifiedAt)
				sampledAntigravityFP = localworkspace.AntigravityAuthFingerprint(activeDiscovery.Environment)
				probeStarted := time.Now()
				next, err = discoverWithResolvedEnv(ctx, activeDiscovery, resolvedEnv, executablesChanged)
				if err == nil {
					didFullDiscovery = true
					clear(requestedRuntimes)
					now := time.Now()
					rawObserved = next.Diagnostics
					antigravityProbed = findRuntimeDiagnostic(next.Diagnostics, "antigravity") != nil
					antigravityConclusive = antigravityResultConclusive(next)
					updateBackoffForDiagnosticsWithLKG(backoff, current, published, next.Diagnostics, nil, envChanged, probeStarted, now, options.RefreshInterval, stabilityWindow, hasLKG)
					catalogReconciled = observeReadyCatalogs(options.OnCatalogObserved, rawObserved, nil, probeStarted, catalogReconciled)
					next.PluginInventory = current.PluginInventory
				}
			} else {
				now := time.Now()
				dueRuntimes, anySkipped := filterDueDiscoveryRuntimes(
					activeDiscovery,
					current.Diagnostics,
					backoff,
					transientFailures,
					lastReadyVerifiedAt,
					requestedRuntimes,
					options.ReadyRefreshInterval,
					now,
				)
				switch {
				case !anySkipped:
					sampledAntigravityFP = localworkspace.AntigravityAuthFingerprint(activeDiscovery.Environment)
					next, err = discoverWithResolvedEnv(ctx, activeDiscovery, resolvedEnv, false)
					if err == nil {
						didFullDiscovery = true
						clear(requestedRuntimes)
						doneNow := time.Now()
						rawObserved = next.Diagnostics
						antigravityProbed = findRuntimeDiagnostic(next.Diagnostics, "antigravity") != nil
						antigravityConclusive = antigravityResultConclusive(next)
						updateBackoffForDiagnosticsWithLKG(backoff, current, published, next.Diagnostics, nil, envChanged, now, doneNow, options.RefreshInterval, stabilityWindow, hasLKG)
						catalogReconciled = observeReadyCatalogs(options.OnCatalogObserved, rawObserved, nil, now, catalogReconciled)
						next.PluginInventory = current.PluginInventory
					}
				case len(dueRuntimes) == 0:
					next = current
				default:
					targeted := activeDiscovery
					targeted.Runtimes = dueRuntimes
					sampledAntigravityFP = localworkspace.AntigravityAuthFingerprint(activeDiscovery.Environment)
					var found DiscoveryResult
					found, err = discoverWithResolvedEnv(ctx, targeted, resolvedEnv, false)
					if err == nil {
						for _, kind := range dueRuntimes {
							delete(requestedRuntimes, kind)
						}
						doneNow := time.Now()
						probedTypes = dueRuntimes
						rawObserved = found.Diagnostics
						antigravityProbed = slices.Contains(dueRuntimes, "antigravity") && findRuntimeDiagnostic(found.Diagnostics, "antigravity") != nil
						antigravityConclusive = antigravityResultConclusive(found)
						updateBackoffForDiagnosticsWithLKG(backoff, current, published, found.Diagnostics, dueRuntimes, envChanged, now, doneNow, options.RefreshInterval, stabilityWindow, hasLKG)
						catalogReconciled = observeReadyCatalogs(options.OnCatalogObserved, rawObserved, dueRuntimes, now, catalogReconciled)
						next = MergeDiscoveryResult(current, found.Diagnostics)
					}
				}
			}
			if err == nil {
				requested = false
				prevEnv = maps.Clone(activeDiscovery.Environment)
				prevPaths = maps.Clone(activeDiscovery.ConfiguredPaths)
				prevManaged = maps.Clone(activeDiscovery.ManagedPaths)
				prevBundled = maps.Clone(activeDiscovery.BundledPaths)
				prevPinned = maps.Clone(activeDiscovery.PinnedVersions)
				if !antigravityProbed && findRuntimeDiagnostic(current.Diagnostics, "antigravity") != nil {
					skippedAuthRefresh["antigravity"] = true
				}
				fallbackAllowed, retentionAllowed := !accountCredentialChanged, !antigravityRetentionBlocked
				if !skippedAuthRefresh["antigravity"] {
					fallbackAllowed, retentionAllowed = checkPostBatchHost(next.Diagnostics)
				}
				if hasLKG && !skippedAuthRefresh["antigravity"] {
					next = reconcileAntigravityWithOwner(owner, sourceOwnerGen, current, next, activeDiscovery.Environment, fallbackAllowed)
				}
				next = retainReadyRuntimesDuringTransientFailuresWithPolicy(current, published, next, transientFailures, envChanged, retentionAllowed, skippedAuthRefresh)
				if transientFailures["antigravity"] > 0 {
					antigravityConclusive = false
				}
				if len(rawObserved) > 0 {
					recordVerifiedReadyDiagnostics(lastReadyVerifiedAt, rawObserved, next.Diagnostics, probedTypes, transientFailures, time.Now())
					refreshObservedCredentialsFor(prevCredFingerprints, next.Diagnostics, activeDiscovery, probedTypes)
					antigravityFresh = antigravityObservationAccepted(rawObserved, next.Diagnostics, probedTypes)
				}
			}
		} else {
			baseResult := current
			var urgentFullTypes []string
			if len(requestedRuntimes) > 0 && fullAllowed {
				urgentFullTypes = sortedRequestedRuntimes(requestedRuntimes)
			} else if isTick && !fullAllowed && executablesChanged && codexEntryRetargeted(current.Diagnostics, activeDiscovery) {
				// Existing turns keep their process. New turns cannot use the stale
				// entry, so validate just Codex without waiting for global idle.
				urgentFullTypes = []string{"codex"}
			}
			if len(urgentFullTypes) > 0 {
				targeted := activeDiscovery
				targeted.Runtimes = urgentFullTypes
				sampledAntigravityFP = localworkspace.AntigravityAuthFingerprint(activeDiscovery.Environment)
				urgentStarted := time.Now()
				var found DiscoveryResult
				found, err = discover(ctx, targeted, executablesChanged)
				if err == nil {
					for _, kind := range urgentFullTypes {
						delete(requestedRuntimes, kind)
					}
					doneNow := time.Now()
					updateBackoffForDiagnosticsWithLKG(backoff, current, published, found.Diagnostics, urgentFullTypes, envChanged, urgentStarted, doneNow, options.RefreshInterval, stabilityWindow, hasLKG)
					catalogReconciled = observeReadyCatalogs(options.OnCatalogObserved, found.Diagnostics, urgentFullTypes, urgentStarted, catalogReconciled)
					antigravityProbed = slices.Contains(urgentFullTypes, "antigravity") && findRuntimeDiagnostic(found.Diagnostics, "antigravity") != nil
					antigravityConclusive = antigravityResultConclusive(found)
					merged := MergeDiscoveryResult(current, found.Diagnostics)
					fallbackAllowed, retentionAllowed := !accountCredentialChanged, !antigravityRetentionBlocked
					if antigravityProbed {
						fallbackAllowed, retentionAllowed = checkPostBatchHost(merged.Diagnostics)
					}
					if hasLKG && antigravityProbed {
						merged = reconcileAntigravityWithOwner(owner, sourceOwnerGen, current, merged, activeDiscovery.Environment, fallbackAllowed)
					}
					baseResult = retainReadyRuntimesDuringTransientFailuresWithPolicy(current, published, merged, transientFailures, envChanged, retentionAllowed)
					antigravityFresh = markAntigravityObservationFresh(antigravityFresh, found.Diagnostics, baseResult.Diagnostics, urgentFullTypes)
					recordVerifiedReadyDiagnostics(lastReadyVerifiedAt, found.Diagnostics, baseResult.Diagnostics, urgentFullTypes, transientFailures, doneNow)
					refreshObservedCredentialsFor(prevCredFingerprints, baseResult.Diagnostics, activeDiscovery, urgentFullTypes)
				}
			}
			if err == nil {
				if !isTick && !requested && len(requestedRuntimes) == 0 {
					next = baseResult
				} else {
					allowRoutineReadyRefresh := (isTick || requested) && (options.ReadyRefreshInterval <= 0 || !fullAllowed || options.ReadyRefreshInterval < fullRefreshPeriod)
					onlyUrgent := !isTick && !requested
					authStarted := time.Now()
					var authProbed []string
					var authCatalogObserved map[string]time.Time
					steadyAuthRefreshEveryTicks := maps.Clone(options.SteadyAuthRefreshEveryTicks)
					if antigravityAuthFPChanged || func() bool {
						antigravityAuthFP := localworkspace.AntigravityAuthFingerprint(activeDiscovery.Environment)
						return antigravityAuthFP == "" || antigravityAuthFP != lastAntigravityAuthFingerprint
					}() {
						if steadyAuthRefreshEveryTicks == nil {
							steadyAuthRefreshEveryTicks = make(map[string]int)
						}
						steadyAuthRefreshEveryTicks["antigravity"] = 1
					}
					next, authProbed, authCatalogObserved, err = refreshRuntimeAuthenticationScheduled(
						ctx,
						baseResult,
						activeDiscovery,
						scheduledFull,
						backoff,
						transientFailures,
						lastReadyVerifiedAt,
						requestedRuntimes,
						urgentFullTypes,
						options.ReadyRefreshInterval,
						allowRoutineReadyRefresh,
						onlyUrgent,
						stabilityWindow,
						authStarted,
						steadyAuthRefreshEveryTicks,
						tick,
					)
					if err == nil {
						for _, kind := range authProbed {
							delete(requestedRuntimes, kind)
						}
						rawAuthObserved := next.Diagnostics
						doneNow := time.Now()
						if len(authProbed) > 0 {
							if slices.Contains(authProbed, "antigravity") {
								antigravityProbed = true
								antigravityConclusive = antigravityResultConclusive(DiscoveryResult{Diagnostics: rawAuthObserved})
							}
							updateBackoffForDiagnosticsWithLKG(backoff, baseResult, published, rawAuthObserved, authProbed, envChanged, authStarted, doneNow, options.RefreshInterval, stabilityWindow, hasLKG)
						}
						catalogReconciled = observeReadyCatalogsByRuntime(options.OnCatalogObserved, rawAuthObserved, authCatalogObserved, catalogReconciled)
						if !antigravityProbed && findRuntimeDiagnostic(baseResult.Diagnostics, "antigravity") != nil {
							skippedAuthRefresh["antigravity"] = true
						}
						fallbackAllowed, retentionAllowed := !accountCredentialChanged, !antigravityRetentionBlocked
						if !skippedAuthRefresh["antigravity"] {
							fallbackAllowed, retentionAllowed = checkPostBatchHost(next.Diagnostics)
						}
						if options.RuntimeBusy != nil && options.RuntimeBusy() {
							next = retainReadyRuntimesDuringInconclusiveProbesWithPolicy(baseResult, published, next, retentionAllowed)
						}
						if hasLKG && !skippedAuthRefresh["antigravity"] {
							next = reconcileAntigravityWithOwner(owner, sourceOwnerGen, baseResult, next, activeDiscovery.Environment, fallbackAllowed)
						}
						next = retainReadyRuntimesDuringTransientFailuresWithPolicy(baseResult, published, next, transientFailures, envChanged, retentionAllowed, skippedAuthRefresh)
						if transientFailures["antigravity"] > 0 {
							antigravityConclusive = false
						}
						if len(authProbed) > 0 {
							recordVerifiedReadyDiagnostics(lastReadyVerifiedAt, rawAuthObserved, next.Diagnostics, authProbed, transientFailures, doneNow)
							refreshObservedCredentialsFor(prevCredFingerprints, next.Diagnostics, activeDiscovery, authProbed)
							antigravityFresh = markAntigravityObservationFresh(antigravityFresh, rawAuthObserved, next.Diagnostics, authProbed)
						}
					}
				}
			}
			// No Operation runs on a Runtime that is not installed or too old,
			// so its rediscovery waits neither for the full cadence nor for
			// active Operations to finish.
			var changedTypes []string
			if err == nil && isTick {
				if changed := changedInstallations(ctx, next.Diagnostics, activeDiscovery, termCache); len(changed) > 0 {
					changedTypes = changed
					for _, kind := range changed {
						backoff.reset(kind)
						delete(lastReadyVerifiedAt, kind)
					}
					targeted := activeDiscovery
					targeted.Runtimes = changed
					installStarted := time.Now()
					var found DiscoveryResult
					if found, err = discover(ctx, targeted, false); err == nil {
						doneNow := time.Now()
						updateBackoffForDiagnosticsWithLKG(backoff, current, published, found.Diagnostics, changed, envChanged, installStarted, doneNow, options.RefreshInterval, stabilityWindow, hasLKG)
						catalogReconciled = observeReadyCatalogs(options.OnCatalogObserved, found.Diagnostics, changed, installStarted, catalogReconciled)
						next = withRuntimeDiagnostics(next, found.Diagnostics, changed)
						if hasLKG && slices.Contains(changed, "antigravity") {
							fallbackAllowed, _ := checkPostBatchHost(next.Diagnostics)
							next = reconcileAntigravityWithOwner(owner, sourceOwnerGen, current, next, activeDiscovery.Environment, fallbackAllowed)
						}
						antigravityFresh = markAntigravityObservationFresh(antigravityFresh, found.Diagnostics, next.Diagnostics, changed)
						recordVerifiedReadyDiagnostics(lastReadyVerifiedAt, found.Diagnostics, next.Diagnostics, changed, transientFailures, doneNow)
						refreshObservedCredentialsFor(prevCredFingerprints, next.Diagnostics, activeDiscovery, changed)
					}
				}
			}
			// A Runtime whose protocol handshake timed out never became
			// protocol-verified, so auth-only ticks skip it. Rediscover it on
			// the first idle tick once its backoff expires instead of locking
			// it out until FullRefreshEveryTicks.
			if err == nil && isTick && fullAllowed {
				skipTypes := slices.Concat(urgentFullTypes, changedTypes)
				if timedOut := dueTimedOutProtocolRuntimes(next.Diagnostics, activeDiscovery, backoff, skipTypes, time.Now()); len(timedOut) > 0 && (options.RuntimeBusy == nil || !options.RuntimeBusy()) {
					targeted := activeDiscovery
					targeted.Runtimes = timedOut
					if slices.Contains(timedOut, "antigravity") {
						sampledAntigravityFP = localworkspace.AntigravityAuthFingerprint(activeDiscovery.Environment)
					}
					retryStarted := time.Now()
					var found DiscoveryResult
					if found, err = discover(ctx, targeted, false); err == nil {
						doneNow := time.Now()
						updateBackoffForDiagnosticsWithLKG(backoff, current, published, found.Diagnostics, timedOut, envChanged, retryStarted, doneNow, options.RefreshInterval, stabilityWindow, hasLKG)
						catalogReconciled = observeReadyCatalogs(options.OnCatalogObserved, found.Diagnostics, timedOut, retryStarted, catalogReconciled)
						if slices.Contains(timedOut, "antigravity") && findRuntimeDiagnostic(found.Diagnostics, "antigravity") != nil {
							antigravityProbed = true
							antigravityConclusive = antigravityResultConclusive(found)
						}
						next = withRuntimeDiagnostics(next, found.Diagnostics, timedOut)
						if hasLKG && slices.Contains(timedOut, "antigravity") {
							fallbackAllowed, _ := checkPostBatchHost(next.Diagnostics)
							next = reconcileAntigravityWithOwner(owner, sourceOwnerGen, current, next, activeDiscovery.Environment, fallbackAllowed)
						}
						antigravityFresh = markAntigravityObservationFresh(antigravityFresh, found.Diagnostics, next.Diagnostics, timedOut)
						recordVerifiedReadyDiagnostics(lastReadyVerifiedAt, found.Diagnostics, next.Diagnostics, timedOut, transientFailures, doneNow)
						refreshObservedCredentialsFor(prevCredFingerprints, next.Diagnostics, activeDiscovery, timedOut)
					}
				}
			}
		}
		if err != nil {
			if options.OnError != nil {
				options.OnError(err)
				continue
			}
			return err
		}
		var observedConflict, forceAntigravityReconcile bool
		next, sourceOwnerGen, antigravityFresh, observedConflict, forceAntigravityReconcile = antigravityMonitorApplyPostProbe(
			owner, options.AntigravityOwner != nil, sourceOwnerGen,
			next, antigravityFresh, antigravityCredChanged, hostShiftedDuringProbe,
			postBatchFP, postBatchInc, &antigravityTracker, options.QuotaCooldown,
			options.OnCredentialsChanged, options.HasPendingAntigravityCredentialReconciliation,
		)
		suppressCachedExternalReconciliation := (!antigravityFresh || func() bool {
			diagnostic := findRuntimeDiagnostic(next.Diagnostics, "antigravity")
			return diagnostic != nil && isUnidentifiedAntigravityError(*diagnostic)
		}()) &&
			!antigravityAuthFPChanged &&
			!antigravityCredChanged &&
			!hostShiftedDuringProbe &&
			options.HasPendingAntigravityCredentialReconciliation != nil &&
			options.HasPendingAntigravityCredentialReconciliation()
		if suppressCachedExternalReconciliation {
			// An externally delivered credential notification has already asked
			// the next accepted probe to reconcile the account. Do not publish a
			// retained transient result from the interim probe, because callers
			// may consume that publication as the reconciliation result before
			// the fresh probe arrives.
			current = next
			continue
		}
		if options.AntigravityOwner != nil {
			next.AntigravitySourceOwnerGen = sourceOwnerGen
			next.HasAntigravitySourceOwnerGen = true
		}
		shaped := shape(next)
		if reflect.DeepEqual(published.PluginInventory, shaped.PluginInventory) &&
			shouldSkipUnchangedMonitorPublish(envChanged, catalogReconciled, antigravityCredChanged, observedConflict, forceAntigravityReconcile, published.Diagnostics, shaped.Diagnostics) {
			// Retain internal probe provenance even when the public status did not
			// change; only this provenance permits a safe auth-only recovery.
			current = next
			if antigravityProbed && antigravityConclusive {
				lastAntigravityAuthFingerprint = sampledAntigravityFP
			}
			settleAntigravityUrgentRefresh(options.OnAntigravityRefreshSettled, antigravityFresh, antigravityUrgentRefreshSeq, next.Diagnostics)
			if cred, ok, inc := observeAntigravityCred(current.Diagnostics, activeDiscovery); !inc {
				if !ok {
					prevAntigravityCred, hasPrevAntigravityCred = "", false
				} else if !hasPrevAntigravityCred {
					prevAntigravityCred, hasPrevAntigravityCred = cred, true
				}
			}
			continue
		}
		if err := options.OnChanged(shaped); err != nil {
			antigravityTracker.recordPublishOutcome(antigravityFresh, err)
			if options.OnError != nil {
				options.OnError(err)
				continue
			}
			return err
		}
		antigravityTracker.recordPublishOutcome(antigravityFresh, nil)
		settleAntigravityUrgentRefresh(options.OnAntigravityRefreshSettled, antigravityFresh, antigravityUrgentRefreshSeq, next.Diagnostics)
		current, published = next, shaped
		if didFullDiscovery {
			completeBackfill()
		}
		if antigravityProbed && antigravityConclusive {
			lastAntigravityAuthFingerprint = sampledAntigravityFP
		}
		catalogReconciled = false
		if cred, ok, inc := observeAntigravityCred(current.Diagnostics, activeDiscovery); !inc {
			if !ok {
				prevAntigravityCred, hasPrevAntigravityCred = "", false
			} else if !hasPrevAntigravityCred {
				prevAntigravityCred, hasPrevAntigravityCred = cred, true
			}
		}
	}
}

func isElevatedMemoryPressure(pressure string) bool {
	switch strings.ToLower(strings.TrimSpace(pressure)) {
	case "warning", "critical":
		return true
	default:
		return false
	}
}

// publishedReady reports whether runtimeType was published ready. The
// retain rules restore the previous unshaped diagnostic but decide on what
// was published: a Shape can report a Runtime ready that its own probe did
// not (Pi made ready by the Computer's local models), and a failed probe of
// that Runtime must be retained just as one of a natively ready Runtime.
func publishedReady(current, published DiscoveryResult, runtimeType string) bool {
	for _, result := range []DiscoveryResult{current, published} {
		if previous := findRuntimeDiagnostic(result.Diagnostics, runtimeType); previous != nil && previous.Status == "ready" {
			return true
		}
	}
	return false
}

func retainReadyRuntimesDuringTransientFailures(current, published, next DiscoveryResult, failures map[string]int, envChanged bool, skipped ...map[string]bool) DiscoveryResult {
	return retainReadyRuntimesDuringTransientFailuresWithPolicy(current, published, next, failures, envChanged, true, skipped...)
}

func retainReadyRuntimesDuringTransientFailuresWithPolicy(current, published, next DiscoveryResult, failures map[string]int, envChanged, antigravityRetentionAllowed bool, skipped ...map[string]bool) DiscoveryResult {
	diagnostics := append([]RuntimeDiagnostic(nil), next.Diagnostics...)
	var skippedTypes map[string]bool
	if len(skipped) > 0 {
		skippedTypes = skipped[0]
	}
	for index := range diagnostics {
		if skippedTypes != nil && skippedTypes[diagnostics[index].Type] {
			continue
		}
		previous := findRuntimeDiagnostic(current.Diagnostics, diagnostics[index].Type)
		// A verified wrapper's ready state, identity and catalog belong to
		// that file, even when its replacement reports the same CLI version.
		if previous == nil || (previous.AntigravityFileLogin.Script != nil && runtimeExecutableChanged(*previous)) {
			delete(failures, diagnostics[index].Type)
			if previous != nil {
				clearNonReadyAntigravityCarryOver(&diagnostics[index])
			}
			continue
		}
		if shouldBlockAntigravityRetention(*previous, diagnostics[index], antigravityRetentionAllowed) {
			delete(failures, diagnostics[index].Type)
			clearNonReadyAntigravityCarryOver(&diagnostics[index])
			continue
		}
		antigravityVersionChanged := diagnostics[index].Type == "antigravity" && previous.Version != "" && diagnostics[index].Version != "" && previous.Version != diagnostics[index].Version
		sameExecutable := previous.ExecutablePath == diagnostics[index].ExecutablePath &&
			(diagnostics[index].Type != "antigravity" || !antigravityVersionChanged) &&
			(diagnostics[index].Type == "antigravity" || !runtimeExecutableChanged(*previous))
		// A timeout, canceled probe, or Runtime-owned ACP failure on a previously
		// verified ready Runtime is inconclusive rather than proof of logout.
		// Retain the cached ready state with degraded provenance while backoff
		// schedules retries. A definite authentication_required result never
		// sets this failure kind and transitions immediately.
		if !envChanged && sameExecutable && diagnostics[index].Status == "ready" &&
			diagnostics[index].Error != nil && diagnostics[index].Error.Code == RuntimeErrorCodeCatalogStale &&
			len(diagnostics[index].Models) > 0 {
			delete(failures, diagnostics[index].Type)
			continue
		}
		if !envChanged && sameExecutable && publishedReady(current, published, diagnostics[index].Type) &&
			diagnostics[index].Status == "error" && isInconclusiveRuntimeProbeFailure(diagnostics[index]) {
			retained := *previous
			retained.authProbeDegraded = true
			diagnostics[index] = retained
			delete(failures, diagnostics[index].Type)
			continue
		}
		if !envChanged && sameExecutable && diagnostics[index].Status == "error" && diagnostics[index].AccountIdentityInconclusive && previous.Status == "ready" {
			diagnostics[index].PreserveInconclusiveIdentity(*previous)
			delete(failures, diagnostics[index].Type)
			continue
		}
		transient := false
		if publishedReady(current, published, diagnostics[index].Type) {
			switch diagnostics[index].Status {
			case "not_installed":
				// A CLI self-update can briefly unlink the executable; wait for
				// consecutive misses before publishing not_installed.
				transient = true
			case "incompatible", "error":
				transient = sameExecutable && (diagnostics[index].Type != "codex" || diagnostics[index].ModelCatalogError == "")
			case "ready":
				// Never let a transient empty catalog refresh wipe a previously
				// populated ready model list while environment and executable
				// are unchanged.
				transient = !envChanged && sameExecutable && previous.Status == "ready" &&
					len(previous.Models) > 0 && len(diagnostics[index].Models) == 0
			}
		}
		if transient {
			failures[diagnostics[index].Type]++
			if failures[diagnostics[index].Type] < transientRuntimeFailureThreshold {
				diagnostics[index] = *previous
				continue
			}
			delete(failures, diagnostics[index].Type)
		} else {
			delete(failures, diagnostics[index].Type)
			if diagnostics[index].Status == "ready" && !diagnostics[index].AccountIdentityInconclusive {
				diagnostics[index].authProbeDegraded = false
			}
		}
		if !envChanged && sameExecutable && diagnostics[index].Status == "ready" {
			diagnostics[index].PreserveInconclusiveIdentity(*previous)
		}
		// Keep the last known model list when a non-catalog error (such as an
		// auth probe timeout during full discovery) fails for the same
		// executable, so cached models are not wiped to zero and auth-only
		// recovery restores the full catalog. Never carry previous models onto
		// conflicting, API-key, or account-divergent Antigravity errors.
		if diagnostics[index].Status == "error" {
			if canCarryPreviousModelsOnError(*previous, diagnostics[index], antigravityRetentionAllowed) {
				if !envChanged && sameExecutable &&
					diagnostics[index].ModelCatalogError == "" && len(diagnostics[index].Models) == 0 && len(previous.Models) > 0 {
					diagnostics[index].Models = slices.Clone(previous.Models)
				}
			} else {
				clearNonReadyAntigravityCarryOver(&diagnostics[index])
			}
		}
	}
	return next.WithDiagnostics(diagnostics)
}

func isInconclusiveRuntimeProbeFailure(diagnostic RuntimeDiagnostic) bool {
	return diagnostic.authProbeTimedOut ||
		diagnostic.authProbeFailureKind == runtimeProbeFailureCanceled ||
		(diagnostic.authProbeFailureKind == runtimeProbeFailureACP && diagnostic.Type != "antigravity")
}

// retainReadyRuntimesDuringInconclusiveProbes keeps a ready Runtime ready
// when its auth probe neither succeeded nor reported a logout, which a busy
// machine causes by timing the probe out. A real logout still goes through.
func retainReadyRuntimesDuringInconclusiveProbes(current, published, next DiscoveryResult) DiscoveryResult {
	return retainReadyRuntimesDuringInconclusiveProbesWithPolicy(current, published, next, true)
}

func retainReadyRuntimesDuringInconclusiveProbesWithPolicy(current, published, next DiscoveryResult, antigravityRetentionAllowed bool) DiscoveryResult {
	diagnostics := append([]RuntimeDiagnostic(nil), next.Diagnostics...)
	changed := false
	for index := range diagnostics {
		previous := findRuntimeDiagnostic(current.Diagnostics, diagnostics[index].Type)
		if previous == nil || !publishedReady(current, published, diagnostics[index].Type) || !diagnostics[index].authProbeFailed {
			continue
		}
		if shouldBlockAntigravityRetention(*previous, diagnostics[index], antigravityRetentionAllowed) {
			clearNonReadyAntigravityCarryOver(&diagnostics[index])
			changed = true
			continue
		}
		diagnostics[index] = *previous
		changed = true
	}
	if !changed {
		return next
	}
	return next.WithDiagnostics(diagnostics)
}

func findRuntimeDiagnostic(diagnostics []RuntimeDiagnostic, runtimeType string) *RuntimeDiagnostic {
	for index := range diagnostics {
		if diagnostics[index].Type == runtimeType {
			return &diagnostics[index]
		}
	}
	return nil
}

func isHealthyReadyRuntime(
	diag *RuntimeDiagnostic,
	transientFailures map[string]int,
	backoff *runtimeProbeBackoff,
) bool {
	if diag == nil || diag.Status != "ready" || diag.authProbeDegraded || diag.AccountIdentityInconclusive {
		return false
	}
	if transientFailures[diag.Type] > 0 {
		return false
	}
	if backoff.isDegraded(diag.Type) {
		return false
	}
	return true
}

func recordVerifiedReadyDiagnostics(
	lastReadyVerifiedAt map[string]time.Time,
	observed []RuntimeDiagnostic,
	retained []RuntimeDiagnostic,
	onlyTypes []string,
	transientFailures map[string]int,
	now time.Time,
) {
	if lastReadyVerifiedAt == nil {
		return
	}
	for _, diagnostic := range observed {
		if len(onlyTypes) > 0 && !slices.Contains(onlyTypes, diagnostic.Type) {
			continue
		}
		if diagnostic.Status != "ready" {
			// Retain the previous ready timestamp across transient failures
			// only while the retained diagnostic stays ready; clear it once
			// the runtime transitions out of ready.
			if after := findRuntimeDiagnostic(retained, diagnostic.Type); after == nil || after.Status != "ready" {
				delete(lastReadyVerifiedAt, diagnostic.Type)
			}
			continue
		}
		if diagnostic.AccountIdentityInconclusive || transientFailures[diagnostic.Type] > 0 {
			continue
		}
		if after := findRuntimeDiagnostic(retained, diagnostic.Type); after != nil && after.authProbeDegraded {
			continue
		}
		lastReadyVerifiedAt[diagnostic.Type] = now
	}
}

func sortedRequestedRuntimes(requested map[string]bool) []string {
	types := make([]string, 0, len(requested))
	for _, definition := range runtimeDefinitions {
		if requested[definition.Type] {
			types = append(types, definition.Type)
		}
	}
	for kind := range requested {
		if !slices.Contains(types, kind) {
			types = append(types, kind)
		}
	}
	return types
}

func observeRuntimeCredentials(diagnostics []RuntimeDiagnostic, discovery DiscoveryOptions) map[string]string {
	fingerprints := make(map[string]string, len(diagnostics))
	for _, diagnostic := range diagnostics {
		if diagnostic.Type == "antigravity" || diagnostic.Status == "not_installed" {
			continue
		}
		if fp := runtimeCredentialFingerprint(diagnostic.Type, discovery.Environment); fp != "" {
			fingerprints[diagnostic.Type] = fp
		}
	}
	return fingerprints
}

func refreshObservedCredentialsFor(
	fingerprints map[string]string,
	diagnostics []RuntimeDiagnostic,
	discovery DiscoveryOptions,
	onlyTypes []string,
) {
	if fingerprints == nil {
		return
	}
	for _, diagnostic := range diagnostics {
		if diagnostic.Type == "antigravity" {
			continue
		}
		if len(onlyTypes) > 0 && !slices.Contains(onlyTypes, diagnostic.Type) {
			continue
		}
		if diagnostic.Status == "not_installed" {
			delete(fingerprints, diagnostic.Type)
			continue
		}
		if fp := runtimeCredentialFingerprint(diagnostic.Type, discovery.Environment); fp != "" {
			fingerprints[diagnostic.Type] = fp
		} else {
			delete(fingerprints, diagnostic.Type)
		}
	}
}

// runtimeCredentialFingerprint hashes stat-only metadata (existence, mode,
// size, mtime, symlink target) for the watched auth and config files of
// runtimeType without reading secret contents or spawning subprocesses.
func runtimeCredentialFingerprint(runtimeType string, environment map[string]string) string {
	paths := runtimeCredentialWatchPaths(runtimeType, environment)
	if len(paths) == 0 {
		return ""
	}
	sum := sha256.New()
	for _, path := range paths {
		entry := inspectWatchedPath(filepath.Clean(path))
		_, _ = fmt.Fprintf(
			sum,
			"%s\x00%t\x00%d\x00%d\x00%d\x00%t\x00%s\x00%t\x00%d\x00%d\x00%d\n",
			entry.path,
			entry.exists,
			entry.mode,
			entry.size,
			entry.modTime,
			entry.isSymlink,
			entry.linkTarget,
			entry.targetOK,
			entry.targetMode,
			entry.targetSize,
			entry.targetMod,
		)
	}
	return hex.EncodeToString(sum.Sum(nil))
}

func runtimeCredentialWatchPaths(runtimeType string, environment map[string]string) []string {
	home := localworkspace.EnvLookup(environment, "HOME")
	if home == "" {
		home = localworkspace.EnvLookup(environment, "USERPROFILE")
	}
	switch runtimeType {
	case "codex":
		dir := localworkspace.EnvLookup(environment, "CODEX_HOME")
		if dir == "" && home != "" {
			dir = filepath.Join(home, ".codex")
		}
		if dir == "" {
			return nil
		}
		return []string{
			filepath.Join(dir, "auth.json"),
			filepath.Join(dir, "config.toml"),
		}
	case "claude":
		dir := localworkspace.EnvLookup(environment, "CLAUDE_CONFIG_DIR")
		if dir == "" && home != "" {
			dir = filepath.Join(home, ".claude")
		}
		if dir == "" {
			return nil
		}
		return []string{
			filepath.Join(dir, ".credentials.json"),
			filepath.Join(dir, "settings.json"),
		}
	case "pi":
		dir := localworkspace.EnvLookup(environment, "PI_CODING_AGENT_DIR")
		if dir == "" && home != "" {
			dir = filepath.Join(home, ".pi", "agent")
		}
		if dir == "" {
			return nil
		}
		return []string{
			filepath.Join(dir, "auth.json"),
			filepath.Join(dir, "models.json"),
			filepath.Join(dir, "settings.json"),
		}
	case "gemini":
		var dir string
		if explicit := localworkspace.EnvLookup(environment, "GEMINI_CLI_HOME"); explicit != "" {
			dir = filepath.Join(explicit, ".gemini")
		} else if home != "" {
			dir = filepath.Join(home, ".gemini")
		}
		if dir == "" {
			return nil
		}
		return []string{
			filepath.Join(dir, "oauth_creds.json"),
			filepath.Join(dir, "google_accounts.json"),
			filepath.Join(dir, "settings.json"),
		}
	case "cursor":
		dir := localworkspace.EnvLookup(environment, "CURSOR_CONFIG_DIR")
		if dir == "" && home != "" {
			dir = filepath.Join(home, ".cursor")
		}
		if dir == "" {
			return nil
		}
		return []string{
			filepath.Join(dir, "auth.json"),
		}
	case "opencode":
		var paths []string
		dataDir := localworkspace.EnvLookup(environment, "XDG_DATA_HOME")
		if dataDir != "" {
			dataDir = filepath.Join(dataDir, "opencode")
		} else if home != "" {
			dataDir = filepath.Join(home, ".local", "share", "opencode")
		}
		if dataDir != "" {
			paths = append(paths, filepath.Join(dataDir, "auth.json"))
		}
		configDir := localworkspace.EnvLookup(environment, "XDG_CONFIG_HOME")
		if configDir != "" {
			configDir = filepath.Join(configDir, "opencode")
		} else if home != "" {
			configDir = filepath.Join(home, ".config", "opencode")
		}
		if configDir != "" {
			paths = append(paths, filepath.Join(configDir, "opencode.json"))
		}
		if explicitConfig := strings.TrimSpace(localworkspace.EnvLookup(environment, "OPENCODE_CONFIG")); explicitConfig != "" && filepath.IsAbs(explicitConfig) {
			paths = append(paths, explicitConfig)
		}
		return paths
	case "hermes":
		dir := localworkspace.EnvLookup(environment, "HERMES_HOME")
		if dir == "" && home != "" {
			dir = filepath.Join(home, ".hermes")
		}
		if dir == "" {
			return nil
		}
		return []string{
			filepath.Join(dir, "auth.json"),
			filepath.Join(dir, "config.yaml"),
		}
	case "dsh":
		dir := localworkspace.EnvLookup(environment, "DSH_HOME")
		if dir == "" && home != "" {
			dir = filepath.Join(home, ".dsh")
		}
		if dir == "" {
			return nil
		}
		return []string{
			filepath.Join(dir, localworkspace.DSHCredentialsFileName),
			filepath.Join(dir, "cordis.patch.yml"),
			filepath.Join(dir, "profiles", "acp", "cordis.patch.yml"),
		}
	default:
		return nil
	}
}

func filterDueDiscoveryRuntimes(
	options DiscoveryOptions,
	current []RuntimeDiagnostic,
	backoff *runtimeProbeBackoff,
	transientFailures map[string]int,
	lastReadyVerifiedAt map[string]time.Time,
	urgent map[string]bool,
	readyRefreshInterval time.Duration,
	now time.Time,
) (due []string, anySkipped bool) {
	candidates := options.Runtimes
	if len(candidates) == 0 {
		candidates = AllRuntimeTypes()
		for _, diagnostic := range current {
			if !slices.Contains(candidates, diagnostic.Type) {
				candidates = append(candidates, diagnostic.Type)
			}
		}
	}
	due = make([]string, 0, len(candidates))
	var (
		selectedHealthyKind string
		selectedHealthyAt   time.Time
		hasSelectedHealthy  bool
		dueHealthyCount     int
	)
	for _, kind := range candidates {
		diag := findRuntimeDiagnostic(current, kind)
		// A failed discovery has executable metadata but no verified Script.
		// Give a replacement wrapper its own budget, even after exhaustion.
		if kind == "antigravity" && diag != nil && antigravityWrapperChanged(*diag) {
			backoff.reset(kind)
			due = append(due, kind)
			continue
		}
		if !urgent[kind] && backoff.shouldSkip(kind, now) {
			anySkipped = true
			continue
		}
		if readyRefreshInterval > 0 && !urgent[kind] && isHealthyReadyRuntime(diag, transientFailures, backoff) {
			verifiedAt, hasVerified := lastReadyVerifiedAt[kind]
			if hasVerified && now.Sub(verifiedAt) < readyRefreshInterval {
				anySkipped = true
				continue
			}
			dueHealthyCount++
			if !hasSelectedHealthy || verifiedAt.Before(selectedHealthyAt) {
				selectedHealthyKind = kind
				selectedHealthyAt = verifiedAt
				hasSelectedHealthy = true
			}
			continue
		}
		due = append(due, kind)
	}
	if hasSelectedHealthy {
		due = append(due, selectedHealthyKind)
		if dueHealthyCount > 1 {
			anySkipped = true
		}
	}
	return due, anySkipped
}

func updateBackoffForDiagnosticsWithLKG(
	backoff *runtimeProbeBackoff,
	current, published DiscoveryResult,
	observed []RuntimeDiagnostic,
	onlyTypes []string,
	envChanged bool,
	startedAt, finishedAt time.Time,
	refreshInterval, stabilityWindow time.Duration,
	antigravityLKGEnabled bool,
) {
	if backoff == nil {
		return
	}
	for _, diagnostic := range observed {
		if len(onlyTypes) > 0 && !slices.Contains(onlyTypes, diagnostic.Type) {
			continue
		}
		switch {
		case diagnostic.Status == "ready" && diagnostic.AccountIdentityInconclusive:
			// A session without an identity observation cannot prove recovery.
			continue
		case diagnostic.Status == "ready" && diagnostic.Error != nil && diagnostic.Error.Code == RuntimeErrorCodeCatalogStale:
			// Stale LKG fallback still counts as a transient failure for retry
			// backoff (capped at 5 minutes, never permanently exhausted).
			attempt, delay, _ := backoff.recordFailureWithCap(diagnostic.Type, diagnostic.authProbeTimedOut, startedAt, finishedAt, refreshInterval, stabilityWindow, RuntimeCatalogLKGMaxBackoff, false)
			if delay > 0 {
				slog.Warn("runner.runtime_auth.probe_backoff",
					"runtime_type", diagnostic.Type,
					"reason", probeFailureReason(diagnostic.authProbeTimedOut, false),
					"attempt", attempt,
					"backoff_ms", delay.Milliseconds(),
					"retained_ready", true,
				)
			}
		case diagnostic.Status == "ready":
			if backoff.recordSuccess(diagnostic.Type, finishedAt, stabilityWindow) {
				slog.Info("runner.runtime_auth.probe_recovered", "runtime_type", diagnostic.Type)
			}
		case diagnostic.Status == "authentication_required":
			backoff.recordAuthRequired(diagnostic.Type)

		// A broken wrapper can fail on --version, before the auth probe runs.
		case diagnostic.Status == "error" &&
			(diagnostic.authProbeTimedOut || diagnostic.authProbeFailed || isAntigravityCustomWrapperDiagnostic(diagnostic)):
			previous := findRuntimeDiagnostic(current.Diagnostics, diagnostic.Type)
			retainedReady := false
			if !envChanged && previous != nil && !runtimeExecutableChanged(*previous) &&
				previous.ExecutablePath == diagnostic.ExecutablePath &&
				publishedReady(current, published, diagnostic.Type) &&
				isInconclusiveRuntimeProbeFailure(diagnostic) {
				retainedReady = true
			}
			capDelay := maxAuthProbeBackoff
			allowExhaust := true
			if antigravityLKGEnabled && diagnostic.Type == "antigravity" {
				capDelay = RuntimeCatalogLKGMaxBackoff
				allowExhaust = false
			}
			attempt, delay, exhausted := backoff.recordFailureWithCap(diagnostic.Type, diagnostic.authProbeTimedOut, startedAt, finishedAt, refreshInterval, stabilityWindow, capDelay, allowExhaust)
			switch {
			case exhausted:
				slog.Warn("runner.runtime_auth.probe_backoff_exhausted",
					"runtime_type", diagnostic.Type,
					"attempt", attempt,
					"max_attempts", maxConsecutiveAuthProbeTimeouts,
					"retained_ready", retainedReady,
				)
			case delay > 0:
				slog.Warn("runner.runtime_auth.probe_backoff",
					"runtime_type", diagnostic.Type,
					"reason", probeFailureReason(diagnostic.authProbeTimedOut, false),
					"attempt", attempt,
					"backoff_ms", delay.Milliseconds(),
					"retained_ready", retainedReady,
				)
			}
		default:
			backoff.reset(diagnostic.Type)
		}
	}
}

// RefreshRuntimeAuthentication re-probes authentication for ready and
// authentication-required Runtimes in current without repeating full discovery.
func RefreshRuntimeAuthentication(ctx context.Context, current DiscoveryResult, options DiscoveryOptions) (DiscoveryResult, error) {
	return refreshRuntimeAuthentication(ctx, current, options, false)
}

func refreshRuntimeAuthentication(ctx context.Context, current DiscoveryResult, options DiscoveryOptions, retryFailed bool) (DiscoveryResult, error) {
	result, _, _, err := refreshRuntimeAuthenticationScheduled(ctx, current, options, retryFailed, nil, nil, nil, nil, nil, 0, true, false, 0, time.Now(), nil, 0)
	if err == nil {
		for i := range result.Diagnostics {
			if previous := findRuntimeDiagnostic(current.Diagnostics, result.Diagnostics[i].Type); previous != nil {
				result.Diagnostics[i].PreserveInconclusiveIdentity(*previous)
			}
		}
		result.Installations = InstallationsFromDiagnostics(result.Diagnostics)
	}
	return result, err
}

// A full discovery cannot run during an active operation. Retry only previously
// verified executables whose authentication probe failed, at the slower full
// discovery cadence, so a transient error can recover without restarting.
func refreshRuntimeAuthenticationScheduled(
	ctx context.Context,
	current DiscoveryResult,
	options DiscoveryOptions,
	retryFailed bool,
	backoff *runtimeProbeBackoff,
	transientFailures map[string]int,
	lastReadyVerifiedAt map[string]time.Time,
	urgent map[string]bool,
	skipTypes []string,
	readyRefreshInterval time.Duration,
	allowRoutineReadyRefresh bool,
	onlyUrgent bool,
	stabilityWindow time.Duration,
	now time.Time,
	steadyAuthRefreshEveryTicks map[string]int,
	tick int,
) (DiscoveryResult, []string, map[string]time.Time, error) {
	diagnostics := append([]RuntimeDiagnostic(nil), current.Diagnostics...)
	var (
		selectedHealthyIdx = -1
		selectedHealthyAt  time.Time
	)
	if !onlyUrgent && readyRefreshInterval > 0 && allowRoutineReadyRefresh {
		for index := range diagnostics {
			diagnostic := diagnostics[index]
			if slices.Contains(skipTypes, diagnostic.Type) || urgent[diagnostic.Type] {
				continue
			}
			if runtimeExecutableChanged(diagnostic) || diagnostic.ExecutablePath == "" {
				continue
			}
			policy := runtimeDetectionPolicies[diagnostic.Type]
			if !policy.authenticationRefresh || policy.authenticationProbe == nil {
				continue
			}
			if backoff.shouldSkip(diagnostic.Type, now) {
				continue
			}
			if !isHealthyReadyRuntime(&diagnostic, transientFailures, backoff) {
				continue
			}
			verifiedAt, hasVerified := lastReadyVerifiedAt[diagnostic.Type]
			if hasVerified && now.Sub(verifiedAt) < readyRefreshInterval {
				continue
			}
			if selectedHealthyIdx < 0 || verifiedAt.Before(selectedHealthyAt) {
				selectedHealthyIdx = index
				selectedHealthyAt = verifiedAt
			}
		}
	}
	var probedTypes []string
	var catalogObservedAt map[string]time.Time
	for index := range diagnostics {
		if err := ctx.Err(); err != nil {
			return DiscoveryResult{}, nil, nil, context.Cause(ctx)
		}
		previousDiag := current.Diagnostics[index]
		diagnostic := diagnostics[index]
		if slices.Contains(skipTypes, diagnostic.Type) {
			continue
		}
		if onlyUrgent && !urgent[diagnostic.Type] {
			continue
		}
		if runtimeExecutableChanged(diagnostic) {
			// Active operations keep their process. Only full discovery can
			// validate a replacement executable, never an auth-only probe.
			continue
		}
		isUrgent := urgent[diagnostic.Type]
		if shouldSkipAuthDiagnosticRefresh(diagnostic, retryFailed, isUrgent) {
			continue
		}
		policy := runtimeDetectionPolicies[diagnostic.Type]
		if !policy.authenticationRefresh || policy.authenticationProbe == nil {
			continue
		}
		if !isUrgent && backoff.shouldSkip(diagnostic.Type, now) {
			continue
		}
		if !isUrgent && diagnostic.Status == "ready" {
			every := steadyAuthRefreshEveryTicks[diagnostic.Type]
			if every > 1 && tick%every != 0 {
				continue
			}
		}
		if readyRefreshInterval > 0 && !isUrgent && isHealthyReadyRuntime(&diagnostic, transientFailures, backoff) {
			if !allowRoutineReadyRefresh || index != selectedHealthyIdx {
				continue
			}
		}
		environment := maps.Clone(options.Environment)
		if diagnostic.ExecutionPath != "" {
			if environment == nil {
				environment = make(map[string]string)
			}
			environment["PATH"] = diagnostic.ExecutionPath
		}
		attempt := backoff.nextAttempt(diagnostic.Type, now, stabilityWindow)
		probeStarted := time.Now()
		outcome := refreshAuthenticationProbe(ctx, diagnostic, environment, options, attempt, isUrgent)
		probedTypes = append(probedTypes, diagnostic.Type)
		diagnostic.Status = outcome.Status
		diagnostic.AccountObservationCached = false
		diagnostic.authProbeFailed = outcome.Status == "error" && isRuntimeDiagnosticErrorCode(outcome.Code)
		diagnostic.authProbeTimedOut = diagnostic.authProbeFailed && outcome.timedOut
		diagnostic.authProbeFailureKind = outcome.failureKind
		diagnostic.CheckedAt = time.Now().UTC()
		if outcome.Status == "ready" {
			diagnostic.Error = nil
			diagnostic.authProbeDegraded = outcome.accountIdentityInconclusive
			diagnostic.applyReadyIdentity(outcome)
		} else {
			diagnostic.applyNonReadyIdentity(outcome)
			diagnostic.Error = &DiagnosticError{Code: outcome.Code, Message: outcome.Message}
			if !canCarryPreviousModelsOnError(previousDiag, diagnostic, true) {
				clearNonReadyAntigravityCarryOver(&diagnostic)
			}
			// Preserve the raw failure for backoff before retaining a ready view.
			diagnostics[index] = diagnostic
			continue
		}
		if (diagnostic.Type == "pi" || diagnostic.Type == "antigravity") && diagnostic.Status == "ready" {
			previousModels := diagnostic.Models
			if diagnostic.Type == "antigravity" && antigravityIdentityConflictsWithPrevious(previousDiag, diagnostic) {
				previousModels = nil
			}
			catalogBudget := boundedAuthTimeout(options.Timeout)
			if diagnostic.Type == "antigravity" {
				catalogBudget = boundedAntigravityAuthTimeout(options.Timeout)
			}
			catalogCtx, cancel := context.WithTimeout(ctx, catalogBudget)
			diagnostic.Models, diagnostic.ModelCatalogError = probedRuntimeModels(catalogCtx, diagnostic.Type, diagnostic.ExecutablePath, environment, outcome, options.TempBase)
			if diagnostic.ModelCatalogError == "" {
				carryOrResolveModelLinks(catalogCtx, diagnostic.Type, environment, previousModels, diagnostic.Models)
			}
			cancel()
			if diagnostic.ModelCatalogError != "" {
				diagnostic.Status, diagnostic.authProbeFailed, diagnostic.authProbeTimedOut = "error", false, false
				diagnostic.authProbeFailureKind = runtimeProbeFailureNone
				diagnostic.Error = &DiagnosticError{Code: "RUNTIME_DIAGNOSTIC_FAILED", Message: diagnostic.ModelCatalogError}
			} else if !diagnostic.AccountIdentityInconclusive {
				catalogObservedAt = recordAuthCatalogObservation(catalogObservedAt, diagnostic.Type, probeStarted, diagnostic.Models)
			}
		}
		diagnostics[index] = diagnostic
	}
	return current.WithDiagnostics(diagnostics), probedTypes, catalogObservedAt, nil
}

// carryOrResolveModelLinks reuses Link and ContextWindow from previousModels by
// ID so steady-state authentication refreshes do not re-query a gateway's
// /models endpoint every tick, while newly observed models (such as after
// recovering from authentication_required) still resolve their link and window.
func carryOrResolveModelLinks(ctx context.Context, kind string, environment map[string]string, previousModels, models []RuntimeModel) {
	known := make(map[string]RuntimeModel, len(previousModels))
	for _, model := range previousModels {
		if model.Link != "" {
			known[model.ID] = model
		}
	}
	var getModelLink func(RuntimeModel) modelLink
	for i := range models {
		if prev, ok := known[models[i].ID]; ok {
			models[i].Link = prev.Link
			if kind == "antigravity" && models[i].ContextWindow > 0 && models[i].ContextWindow <= maxModelContextWindow {
				continue
			}
			if prev.ContextWindow > 0 {
				models[i].ContextWindow = prev.ContextWindow
			}
			continue
		}
		if getModelLink == nil {
			getModelLink = newGetModelLink(ctx, kind, environment)
		}
		link := getModelLink(models[i])
		models[i].Link, models[i].ContextWindow = link.link, link.window
	}
}

func hasResolvedModelLinks(models []RuntimeModel) bool {
	if len(models) == 0 {
		return false
	}
	for _, model := range models {
		if model.Link == "" {
			return false
		}
	}
	return true
}

func refreshAuthenticationProbe(ctx context.Context, diagnostic RuntimeDiagnostic, environment map[string]string, options DiscoveryOptions, attempt int, urgent bool) runtimeProbeOutcome {
	budget := boundedAuthTimeoutForRuntime(diagnostic.Type, options.Timeout)
	probeOpts := probeOptions{
		runtimeHomeRoot:               options.RuntimeHomeRoot,
		tempBase:                      options.TempBase,
		runtimeVersion:                diagnostic.Version,
		attempt:                       attempt,
		skipAntigravityContextWindows: shouldSkipAntigravityContextWindowSweep(diagnostic, urgent),
		antigravityCustomWrapper:      isAntigravityCustomWrapperDiagnostic(diagnostic),
	}
	if diagnostic.Type != "codex" {
		return probeRuntimeAuthentication(ctx, diagnostic.Type, diagnostic.ExecutablePath, environment, budget, probeOpts)
	}
	probe, cancel := context.WithTimeout(ctx, budget)
	defer cancel()
	// An authentication probe lists no models, so its home needs no cache.
	prepared, release, err := localworkspace.CodexProbeEnvironment(probe, environment, diagnostic.Version, nil, options.TempBase)
	if err != nil {
		return runtimeProbeOutcome{Status: "error", Code: "RUNTIME_DIAGNOSTIC_FAILED", Message: "Codex diagnostic home could not be prepared"}
	}
	defer release()
	return probeRuntimeAuthentication(probe, diagnostic.Type, diagnostic.ExecutablePath, prepared, budget, probeOpts)
}

// dueTimedOutProtocolRuntimes returns Runtimes currently in error due to a
// protocol handshake timeout (not a protocol-verified auth probe failure)
// whose backoff window has expired and which have not already been probed in
// this tick.
func dueTimedOutProtocolRuntimes(
	diagnostics []RuntimeDiagnostic,
	options DiscoveryOptions,
	backoff *runtimeProbeBackoff,
	skipTypes []string,
	now time.Time,
) []string {
	var due []string
	for _, diagnostic := range diagnostics {
		if diagnostic.Status != "error" || !diagnostic.authProbeTimedOut || diagnostic.authProbeFailed {
			continue
		}
		if slices.Contains(skipTypes, diagnostic.Type) {
			continue
		}
		if len(options.Runtimes) > 0 && !slices.Contains(options.Runtimes, diagnostic.Type) {
			continue
		}
		if backoff.shouldSkip(diagnostic.Type, now) {
			continue
		}
		due = append(due, diagnostic.Type)
	}
	return due
}

// changedInstallations names the Runtimes discovery found not installed or
// too old whose executable has since appeared or been replaced, by searching
// the PATH that discovery searched. It only stats files, so it runs on every
// tick; the rediscovery it asks for runs the probes.
func changedInstallations(ctx context.Context, diagnostics []RuntimeDiagnostic, options DiscoveryOptions, termCache *TerminalEnvironmentCache) []string {
	environment := platformEnvironment(maps.Clone(options.Environment))
	if runtime.GOOS == "windows" && termCache != nil {
		environment = termCache.Resolve(ctx, environment, false)
	}
	if environment == nil {
		environment = make(map[string]string)
	}
	refreshedWindowsPath := environment["PATH"]
	var changed []string
	for _, diagnostic := range diagnostics {
		if diagnostic.Status != "not_installed" && diagnostic.Status != "incompatible" {
			continue
		}
		searchPath := diagnostic.searchPath
		if runtime.GOOS == "windows" && refreshedWindowsPath != "" {
			searchPath = mergeWindowsSearchPath(refreshedWindowsPath, "", diagnostic.searchPath)
		}
		if searchPath == "" {
			continue
		}
		definition := slices.IndexFunc(runtimeDefinitions, func(definition runtimeDefinition) bool { return definition.Type == diagnostic.Type })
		if definition < 0 {
			continue
		}
		diagnosticEnv := maps.Clone(environment)
		diagnosticEnv["PATH"] = searchPath
		candidates := resolveExecutableCandidates(ctx, diagnostic.Type, runtimeDefinitions[definition].Command,
			DiscoveryOptions{
				ConfiguredPaths: options.ConfiguredPaths,
				ManagedPaths:    options.ManagedPaths,
				BundledPaths:    options.BundledPaths,
				Environment:     diagnosticEnv,
			})
		if len(candidates) == 0 {
			// A removed executable turns a Runtime that was too old into one
			// that is not installed, and removing the last tracked skipped
			// candidate must clear stale candidatePaths.
			if diagnostic.Status == "incompatible" || len(diagnostic.candidatePaths) > 0 {
				changed = append(changed, diagnostic.Type)
			}
			continue
		}
		if len(diagnostic.candidatePaths) > 0 {
			if candidateSetChanged(candidates, diagnostic.candidatePaths, diagnostic.candidateInfos) {
				changed = append(changed, diagnostic.Type)
			}
			continue
		}
		if diagnostic.Status == "not_installed" {
			changed = append(changed, diagnostic.Type)
			continue
		}
		canonical := candidates[0].canonical
		if canonical != diagnostic.ExecutablePath {
			changed = append(changed, diagnostic.Type)
			continue
		}
		// An upgrade in place (npm replaces the package, an installer rewrites
		// the binary) keeps the path but not the file.
		info, err := os.Stat(canonical)
		if previous := diagnostic.executable; err == nil && previous != nil && fileInfoChanged(info, previous) {
			changed = append(changed, diagnostic.Type)
		}
	}
	return changed
}

func candidateSetChanged(candidates []executableCandidate, previousPaths []string, previousInfos []os.FileInfo) bool {
	if len(candidates) != len(previousPaths) {
		return true
	}
	for i, candidate := range candidates {
		if candidate.canonical != previousPaths[i] {
			return true
		}
		info, err := os.Stat(candidate.canonical)
		if err != nil {
			return true
		}
		if i < len(previousInfos) && previousInfos[i] != nil && fileInfoChanged(info, previousInfos[i]) {
			return true
		}
	}
	return false
}

func fileInfoChanged(current, previous os.FileInfo) bool {
	return !os.SameFile(current, previous) || !current.ModTime().Equal(previous.ModTime()) || current.Size() != previous.Size()
}

// withRuntimeDiagnostics replaces the diagnostics of types with those found.
func withRuntimeDiagnostics(result DiscoveryResult, found []RuntimeDiagnostic, types []string) DiscoveryResult {
	diagnostics := slices.Clone(result.Diagnostics)
	for _, replacement := range found {
		if !slices.Contains(types, replacement.Type) {
			continue
		}
		if index := slices.IndexFunc(diagnostics, func(diagnostic RuntimeDiagnostic) bool { return diagnostic.Type == replacement.Type }); index >= 0 {
			diagnostics[index] = replacement
		}
	}
	return result.WithDiagnostics(diagnostics)
}

func codexEntryRetargeted(diagnostics []RuntimeDiagnostic, options DiscoveryOptions) bool {
	if len(options.Runtimes) > 0 && !slices.Contains(options.Runtimes, "codex") {
		return false
	}
	d := findRuntimeDiagnostic(diagnostics, "codex")
	return d != nil && (d.Status == "ready" || d.Status == "authentication_required") &&
		d.EntryPath != "" && d.ExecutablePath != "" &&
		errors.Is(ValidateRuntimeExecutable(d.EntryPath, d.ExecutablePath), ErrRuntimeExecutableChanged)
}

func runtimeExecutableChanged(diagnostic RuntimeDiagnostic) bool {
	if diagnostic.EntryPath != "" && diagnostic.ExecutablePath != "" &&
		ValidateRuntimeExecutable(diagnostic.EntryPath, diagnostic.ExecutablePath) != nil {
		return true
	}
	if diagnostic.ExecutablePath != "" && diagnostic.executable != nil {
		info, err := os.Stat(diagnostic.ExecutablePath)
		if err != nil || fileInfoChanged(info, diagnostic.executable) {
			return true
		}
	}
	return false
}

func runtimeExecutablesChanged(diagnostics []RuntimeDiagnostic) bool {
	for _, diagnostic := range diagnostics {
		// Antigravity upgrades are validated on the regular full-refresh cadence.
		// Its ACP auth refresh must not retire an active resident before the
		// version change has been confirmed by full discovery.
		if diagnostic.Type == "antigravity" {
			continue
		}
		if (diagnostic.Status == "ready" || diagnostic.Status == "authentication_required") && runtimeExecutableChanged(diagnostic) {
			return true
		}
	}
	return false
}

// InstallationsFromDiagnostics indexes ready and authentication-required
// Runtimes with a resolved executable path by Runtime type.
func InstallationsFromDiagnostics(diagnostics []RuntimeDiagnostic) map[string]RuntimeDiagnostic {
	installations := make(map[string]RuntimeDiagnostic)
	for _, diagnostic := range diagnostics {
		if diagnostic.ExecutablePath != "" && (diagnostic.Status == "ready" || diagnostic.Status == "authentication_required") {
			installations[diagnostic.Type] = diagnostic
		}
	}
	return installations
}

func sameRuntimeDiagnostics(left, right []RuntimeDiagnostic) bool {
	if len(left) != len(right) {
		return false
	}
	for index := range left {
		if left[index].Type != right[index].Type || left[index].Status != right[index].Status ||
			left[index].ModelCatalogError != right[index].ModelCatalogError || !sameRuntimeModels(left[index].Models, right[index].Models) ||
			!sameRuntimeCommands(left[index].AvailableCommands, right[index].AvailableCommands) ||
			left[index].Protocol != right[index].Protocol || left[index].Version != right[index].Version ||
			left[index].AvailableVersion != right[index].AvailableVersion ||
			!sameRuntimeDiagnosticIdentity(left[index], right[index]) ||
			left[index].EntryPath != right[index].EntryPath || left[index].ExecutionPath != right[index].ExecutionPath ||
			left[index].ExecutablePath != right[index].ExecutablePath || !sameDiagnosticError(left[index].Error, right[index].Error) {
			return false
		}
	}
	return true
}

func sameDiagnosticError(left, right *DiagnosticError) bool {
	if left == nil || right == nil {
		return left == nil && right == nil
	}
	return left.Code == right.Code && left.Message == right.Message
}
