package provider

import (
	"context"
	"log/slog"
	"maps"
	"slices"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
	ws "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
)

// IsCustomAntigravityWrapperPath reports whether overridePath points to a custom
// Antigravity wrapper rather than the official agy executable.
func IsCustomAntigravityWrapperPath(canonicalPath, overridePath string) bool {
	return ws.IsCustomAntigravityWrapperPath(canonicalPath, overridePath)
}

func isAntigravityCustomWrapperDiagnostic(diagnostic RuntimeDiagnostic) bool {
	return diagnostic.Type == "antigravity" && ws.IsCustomAntigravityWrapperPath(diagnostic.ExecutablePath, diagnostic.ExecutableOverride)
}

func resolveAntigravityAdoptedAccountHash(tracker *QuotaCooldownTracker, spec OperationSpec, pinned pinnedOperationIdentity) string {
	if pinned.adoptedIdentity {
		return pinned.accountKeyHash
	}
	if tracker != nil && spec.AntigravityLoginSource == "" {
		if adopted := tracker.AdoptedAccountKeyHashForExecutable(spec.Provider, spec.ExecutablePath); adopted != "" {
			return adopted
		}
	}
	// Discovery may already have verified the wrapper before its first Run.
	if spec.AccountIdentityKnown && pinned.fileWrapper && spec.AntigravityLoginSource != ws.AntigravityStorageKeychain {
		return spec.AccountKeyHash
	}
	return ""
}

func prepareAntigravityOperationHome(
	ctx context.Context,
	runtimeHomeRoot string,
	environment map[string]string,
	spec OperationSpec,
	pinned pinnedOperationIdentity,
	adoptedAccountKeyHash string,
	readOnlySweep bool,
	retire func(string) error,
) (*ws.RuntimeHome, error) {
	expected := strings.TrimSpace(pinned.accountKeyHash)
	if expected == "" {
		expected = strings.TrimSpace(spec.AccountKeyHash)
	}
	if pinned.hostStoreUnknown && (spec.AntigravityLoginSource != ws.AntigravityStorageFileStore || spec.AntigravityFileLogin.Wrapper && !pinned.fileWrapper) {
		return nil, ws.ErrAntigravityLoginUnavailable
	}
	useHostKeychain := pinned.hostKeychainActive && !pinned.fileWrapper
	options := ws.AntigravityRuntimeHomeOptions{
		ExpectedAccountKeyHash: expected,
		AdoptedAccountKeyHash:  strings.TrimSpace(adoptedAccountKeyHash),
		UseHostKeychain:        useHostKeychain,
		SkipKeychainProjection: pinned.skipsRuntimeHomeIdentity(spec, readOnlySweep),
		PreserveLogin:          pinned.hostStoreUnknown,
		IndependentWrapper:     pinned.independentWrapper,
	}
	login := spec.AntigravityFileLogin
	if login.Independent && (login.HasSubject || spec.AccountEmail != "") && spec.AccountIdentityKnown &&
		login.AccountKeyHash == expected && spec.AccountKeyHash == expected {
		options.ConfirmedIndependent = &login
		options.ConfirmedEmail = spec.AccountEmail
	}
	return ws.PrepareAntigravityRuntimeHomeWithOptions(
		ctx,
		runtimeHomeRoot,
		environment,
		ws.RuntimeHomeIdentity{
			TenantID:     spec.TenantID,
			OwnerActorID: spec.OwnerActorID,
			AgentID:      spec.AgentID,
			ScopeID:      spec.ScopeID,
			ProviderType: spec.Provider,
		},
		retire,
		options,
	)
}

func antigravityWatchPaths(env map[string]string) (sourceDir, keyringMarkerFile, keychainDBPath string) {
	return ws.AntigravityUserAppDataDir(env), ws.AntigravityKeyringUnavailableFile, ws.AntigravityKeychainLoginDBPath(env)
}

func invalidateAntigravityOrcaCache() {
	ws.InvalidateAntigravityOrcaIdentityCache()
}

// AntigravityHostActiveAccountChanged invalidates any cached Orca identity and
// reports whether the live host Antigravity account differs from the cached
// ready state (or whether the cached state is not ready while a host account
// is active). It returns false when host identity lookup is inconclusive.
func AntigravityHostActiveAccountChanged(env map[string]string, present bool, status, accountEmail, accountKeyHash string) bool {
	ws.InvalidateAntigravityOrcaIdentityCache()
	activeID, state, _ := ws.ReadAntigravityHostActivePublicIdentityState(env)
	if state != ws.AntigravityIdentityKnown {
		return false
	}
	if !present || status != "ready" {
		return true
	}
	return AntigravityAccountIdentityChanged(accountEmail, accountKeyHash, activeID.Email, activeID.AccountKeyHash)
}

type pinnedOperationIdentity struct {
	baseScope                    string
	credFingerprint              string
	discoveryAccountKeyHash      string
	accountKeyHash               string
	adoptedIdentity              bool
	adoptedEmail                 string
	adoptedIdentityKnown         bool
	preRunRuntimeHomeHash        string
	preRunRuntimeHomeState       ws.AntigravityAppDataTokenState
	preRunRuntimeHomeIdentity    ws.AntigravityPublicIdentity
	hasPreRunRuntimeHomeIdentity bool
	keychainProjected            bool
	skipRuntimeHomeIdentity      bool
	quotaGeneration              uint64
	accountEmail                 string
	accountIdentityKnown         bool
	overridePath                 string
	overrideSource               string
	hostIdentity                 ws.AntigravityPublicIdentity
	hasHostIdentity              bool
	hostActiveIdentity           ws.AntigravityPublicIdentity
	hasHostActiveIdentity        bool
	hostKeychainActive           bool
	hostStoreUnknown             bool
	checkProjectedLogin          bool
	projectedAdoption            string
	independentWrapper           bool
	fileWrapper                  bool
	resumedKeychain              bool
}

// PreserveInconclusiveIdentity carries a previous ready observation only
// within the same login store. A confirmed store can lack a public account.
func (d *RuntimeDiagnostic) PreserveInconclusiveIdentity(previous RuntimeDiagnostic) {
	if !d.AccountIdentityInconclusive || previous.Status != "ready" || d.ExecutablePath != previous.ExecutablePath ||
		d.Version != "" && previous.Version != "" && d.Version != previous.Version {
		return
	}
	if d.Status == "error" {
		*d = previous
		d.AvailableCommands = native.CloneRuntimeCommands(previous.AvailableCommands)
		d.authProbeDegraded, d.AccountIdentityInconclusive, d.AccountObservationCached = true, true, true
		return
	}
	d.authProbeDegraded = true
	if d.AntigravityLoginSource == "" {
		d.AntigravityFileLogin = previous.AntigravityFileLogin
		d.AntigravityLoginSource, d.AntigravityFileRetry = previous.AntigravityLoginSource, previous.AntigravityFileRetry
	} else if d.AntigravityLoginSource != previous.AntigravityLoginSource {
		return
	}
	if d.AccountEmail == "" && d.AccountKeyHash == "" && !d.AccountIdentityKnown {
		d.AccountEmail, d.AccountKeyHash, d.AccountIdentityKnown = previous.AccountEmail, previous.AccountKeyHash, previous.AccountIdentityKnown
	}
	if len(d.AvailableCommands) == 0 && len(previous.AvailableCommands) > 0 {
		d.AvailableCommands = native.CloneRuntimeCommands(previous.AvailableCommands)
	}
}

func (d *RuntimeDiagnostic) applyReadyIdentity(outcome runtimeProbeOutcome) {
	if cmds := outcome.availableCommands.clone(); len(cmds) > 0 {
		d.AvailableCommands = cmds
	} else if !outcome.accountIdentityInconclusive {
		d.AvailableCommands = nil
	}
	d.AntigravityFileLogin = outcome.antigravityFileLogin
	if isAntigravityCustomWrapperDiagnostic(*d) {
		d.AntigravityFileLogin.Script = d.executable
	}
	d.AntigravityLoginSource, d.AntigravityFileRetry = outcome.antigravityLoginSource, outcome.antigravityFileRetry
	d.AccountEmail, d.AccountKeyHash, d.AccountIdentityKnown = "", "", false
	d.AccountIdentityInconclusive = outcome.accountIdentityInconclusive
	if d.AccountIdentityInconclusive {
		return
	}
	// A probe's store and account are one observation. Looking up the
	// host again could pair a Keychain session with a file identity.
	d.AccountEmail = SanitizePublicAccountEmail(outcome.accountEmail)
	d.AccountKeyHash = strings.TrimSpace(outcome.accountKeyHash)
	d.AccountIdentityKnown = outcome.accountIdentityKnown || d.AccountEmail != "" || d.AccountKeyHash != ""
}

func resolveEffectiveOperationAccountEmail(spec OperationSpec, runtimeHomePath, cachedEmail string) string {
	email, _ := resolveEffectiveOperationAccountIdentity(spec, runtimeHomePath, cachedEmail, false)
	return email
}

func resolveEffectiveOperationAccountIdentity(
	spec OperationSpec,
	runtimeHomePath, cachedEmail string,
	cachedIdentityKnown bool,
) (accountEmail string, identityKnown bool) {
	if strings.EqualFold(strings.TrimSpace(spec.Provider), "antigravity") {
		if spec.AntigravityLoginSource == ws.AntigravityStorageAPIKey {
			return "", true
		}
		if runtimeHomePath != "" {
			if isolated, ok := ws.ReadAntigravityRuntimeHomePublicIdentity(runtimeHomePath); ok {
				if email := SanitizePublicAccountEmail(isolated.Email); email != "" {
					return email, true
				}
				keychainMode := spec.AntigravityLoginSource == ws.AntigravityStorageKeychain ||
					ws.AntigravityRuntimeHomeKeychainProjected(runtimeHomePath)
				if !keychainMode {
					if host, hostOK := ws.ReadAntigravityLocalPublicIdentity(spec.Environment); hostOK &&
						ws.AntigravitySameAccount(isolated, host) {
						if email := SanitizePublicAccountEmail(host.Email); email != "" {
							return email, true
						}
					}
				}
				if active, activeOK := ws.ReadAntigravityHostActivePublicIdentity(spec.Environment); activeOK &&
					ws.AntigravitySameAccount(isolated, active) {
					if email := SanitizePublicAccountEmail(active.Email); email != "" {
						return email, true
					}
				}
				return "", true
			}
		}
		if email := SanitizePublicAccountEmail(cachedEmail); email != "" {
			return email, true
		}
		if cachedIdentityKnown {
			return "", true
		}
		if email := SanitizePublicAccountEmail(spec.AccountEmail); email != "" {
			return email, true
		}
		if spec.AccountIdentityKnown {
			return "", true
		}
		if identity, ok := ws.ReadAntigravityHostActivePublicIdentity(spec.Environment); ok {
			return SanitizePublicAccountEmail(identity.Email), true
		}
		return "", false
	}
	if email := SanitizePublicAccountEmail(cachedEmail); email != "" {
		return email, true
	}
	if cachedIdentityKnown {
		return "", true
	}
	if email := SanitizePublicAccountEmail(spec.AccountEmail); email != "" {
		return email, true
	}
	return "", spec.AccountIdentityKnown
}

func resolveOperationFailureIdentity(
	spec OperationSpec,
	runtimeHomePath, cachedEmail string,
	cachedIdentityKnown bool,
	environment map[string]string,
) (accountEmail string, identityKnown bool, overridePath, overrideSource string) {
	accountEmail, identityKnown = resolveEffectiveOperationAccountIdentity(spec, runtimeHomePath, cachedEmail, cachedIdentityKnown)
	overridePath = SanitizeExecutableOverride(spec.ExecutableOverride, environment)
	if overridePath != "" {
		overrideSource = NormalizeExecutableOverrideSource(spec.ExecutableOverrideSource)
	}
	return accountEmail, identityKnown, overridePath, overrideSource
}

func (p pinnedOperationIdentity) usesFileWrapper(spec OperationSpec) bool {
	// A native executable may have replaced the probed script in place.
	if p.hostStoreUnknown {
		return spec.AntigravityLoginSource == ws.AntigravityStorageFileStore &&
			ws.IsCustomAntigravityWrapperPath(spec.ExecutablePath, spec.ExecutableOverride)
	}
	if p.hostKeychainActive && spec.AntigravityLoginSource != "" {
		return spec.AntigravityLoginSource.UsesFileWrapper(spec.ExecutablePath, spec.ExecutableOverride)
	}
	if !ws.IsCustomAntigravityWrapperPath(spec.ExecutablePath, spec.ExecutableOverride) {
		return false
	}
	if !p.hostKeychainActive {
		return true
	}
	// Direct callers without a store can still pin the discovered file
	// account, including a grant with the same subject as the Keychain.
	return spec.AccountIdentityKnown && p.discoveryAccountKeyHash != "" &&
		(p.discoveryAccountKeyHash != p.hostActiveIdentity.AccountKeyHash ||
			p.discoveryAccountKeyHash == p.hostIdentity.AccountKeyHash)
}

func pinOperationIdentityStart(e Executor, spec OperationSpec) pinnedOperationIdentity {
	pinned := pinnedOperationIdentity{}
	if strings.EqualFold(strings.TrimSpace(spec.Provider), "antigravity") {
		pinned.credFingerprint = strings.TrimSpace(e.antigravityCredentialFingerprint()(spec.Environment))
		pinned.baseScope = quotaCooldownBaseScopeKey(spec, pinned.credFingerprint)
		pinned.discoveryAccountKeyHash = strings.TrimSpace(spec.AccountKeyHash)
		var state ws.AntigravityIdentityLookupState
		pinned.hostActiveIdentity, state, pinned.hostKeychainActive = ws.ReadAntigravityHostActivePublicIdentityState(spec.Environment)
		pinned.hasHostActiveIdentity = state == ws.AntigravityIdentityKnown
		live := ws.AntigravityHostLoginSource(state, pinned.hostKeychainActive)
		pinned.hostStoreUnknown = live == ""
		// A definite Keychain exit changes the candidate even while discovery
		// still names that Keychain. Never infer this transition from a timeout.
		fileCandidate := spec.AntigravityLoginSource != "" && (live == ws.AntigravityStorageFileStore || spec.AntigravityLoginSource != ws.AntigravityStorageKeychain)
		isCustomWrapper := ws.IsCustomAntigravityWrapperPath(spec.ExecutablePath, spec.ExecutableOverride)
		// Under native macOS Keychain mode, skip reading host
		// antigravity-oauth-token* files. Only direct callers without a
		// discovered login source on a custom wrapper need host file identity
		// to disambiguate usesFileWrapper while Keychain is active.
		if pinned.hostKeychainActive && isCustomWrapper && spec.AntigravityLoginSource == "" &&
			spec.AccountIdentityKnown && pinned.discoveryAccountKeyHash != "" {
			pinned.hostIdentity, pinned.hasHostIdentity = ws.ReadAntigravityFileIdentity(spec.Environment, fileCandidate)
		}
		pinned.fileWrapper = pinned.usesFileWrapper(spec)
		obs, adopted, generation := e.QuotaCooldown.resolveObservedIdentityForExecutable(spec.Provider, pinned.baseScope, spec.ExecutablePath, pinned.discoveryAccountKeyHash, pinned.fileWrapper)
		pinned.accountKeyHash, pinned.adoptedEmail, pinned.adoptedIdentityKnown = obs.accountKeyHash, obs.accountEmail, obs.accountIdentityKnown
		pinned.adoptedIdentity, pinned.quotaGeneration = adopted, generation
		pinned.independentWrapper = pinned.fileWrapper && (spec.AntigravityFileLogin.Independent || adopted && obs.wrapper && obs.hasAdoptionLineage)
		if !pinned.independentWrapper && spec.AntigravityFileLogin.UseKeychain(pinned.hostKeychainActive, pinned.fileWrapper) {
			pinned.fileWrapper = false
		}
		if (!pinned.hostKeychainActive || pinned.fileWrapper) && !pinned.hasHostIdentity {
			pinned.hostIdentity, pinned.hasHostIdentity = ws.ReadAntigravityFileIdentity(spec.Environment, fileCandidate)
		}
		useFile := fileCandidate && (pinned.fileWrapper || !pinned.hostKeychainActive)
		pinned.checkProjectedLogin = e.RuntimeHomeRoot != "" && useFile
		if !pinned.fileWrapper && obs.wrapper && spec.AntigravityLoginSource != "" {
			pinned.accountKeyHash, pinned.adoptedEmail = "", ""
			pinned.adoptedIdentity, pinned.adoptedIdentityKnown = false, true
		}
		if useFile && (pinned.hostStoreUnknown || pinned.independentWrapper) && pinned.accountKeyHash == "" {
			pinned.accountKeyHash = spec.AntigravityFileLogin.AccountKeyHash
		}
		pinned.resumedKeychain = pinned.hostKeychainActive && !pinned.fileWrapper &&
			(spec.AntigravityLoginSource == ws.AntigravityStorageFileStore || obs.wrapper ||
				spec.AntigravityLoginSource == "" && pinned.hasHostIdentity && pinned.accountKeyHash == pinned.hostIdentity.AccountKeyHash)
		if pinned.resumedKeychain && !pinned.hasHostActiveIdentity {
			// Without public Keychain metadata for this connection,
			// use its credential scope and suppress the old script's label.
			pinned.accountKeyHash, pinned.adoptedEmail = "", ""
			pinned.adoptedIdentity, pinned.adoptedIdentityKnown = false, true
		}
		// A refresh retires observations but keeps login limits. Check the
		// projected grant even if discovery reported a key or no public ID.
		if useFile && !pinned.hostStoreUnknown && !pinned.adoptedIdentity && !pinned.independentWrapper {
			pinned.accountKeyHash = pinned.hostIdentity.AccountKeyHash
			pinned.adoptedEmail = SanitizePublicAccountEmail(pinned.hostIdentity.Email)
			pinned.adoptedIdentityKnown = true
		}
		// A confirmed native Keychain login takes precedence over a script
		// previously observed at this path, even before discovery catches up.
		if pinned.hasHostActiveIdentity && !pinned.fileWrapper && (pinned.hostKeychainActive || !pinned.adoptedIdentity) {
			activeHash := strings.TrimSpace(pinned.hostActiveIdentity.AccountKeyHash)
			if activeHash != "" && pinned.accountKeyHash != activeHash {
				pinned.adoptedIdentity = false
				pinned.accountKeyHash = activeHash
				pinned.adoptedEmail = SanitizePublicAccountEmail(pinned.hostActiveIdentity.Email)
				pinned.adoptedIdentityKnown = true
			}
		}
		return pinned
	}
	pinned.quotaGeneration = e.QuotaCooldown.Generation(spec.Provider)
	return pinned
}

func runtimeHomeIdentityMatchesUntouchedHostSeed(
	isolated ws.AntigravityPublicIdentity,
	postState ws.AntigravityAppDataTokenState,
	pinned pinnedOperationIdentity,
) bool {
	if pinned.keychainProjected && !pinned.fileWrapper {
		// Under host-Keychain projection, the isolated Runtime home holds the
		// active host Keychain grant and agy may refresh access_token in place
		// during a run. Preserve the host Keychain identity unless a confirmed
		// different account was written so routine refreshes are never
		// misclassified as a custom fileWrapper or spurious account switch.
		if pinned.hasPreRunRuntimeHomeIdentity && ws.AntigravityConfirmedDifferentAccount(pinned.preRunRuntimeHomeIdentity, isolated) {
			return false
		}
		if pinned.hasHostActiveIdentity && ws.AntigravityConfirmedDifferentAccount(pinned.hostActiveIdentity, isolated) {
			return false
		}
		return true
	}
	if pinned.preRunRuntimeHomeState.ModifiedComparedTo(postState) ||
		pinned.preRunRuntimeHomeState.KeyringMarkerCreatedComparedTo(postState) {
		// Child process or wrapper created, replaced, or modified the isolated
		// token file or keyring-unavailable marker during this run; always
		// treat it as authoritative.
		return false
	}
	if pinned.hostKeychainActive && !pinned.fileWrapper &&
		pinned.hasHostIdentity &&
		ws.AntigravitySameAccount(isolated, pinned.hostIdentity) {
		return true
	}
	if pinned.accountKeyHash == "" || !pinned.hasHostIdentity {
		return false
	}
	isolatedHash := strings.TrimSpace(isolated.AccountKeyHash)
	if isolatedHash == "" || isolatedHash == pinned.accountKeyHash {
		return false
	}
	if pinned.preRunRuntimeHomeHash != "" && isolatedHash != pinned.preRunRuntimeHomeHash {
		return false
	}
	return ws.AntigravitySameAccount(isolated, pinned.hostIdentity)
}

// A fresh Context for a verified independent wrapper starts empty. It must
// never inherit a different grant, even from another Context of that wrapper.
func (p pinnedOperationIdentity) acceptsProjectedLogin(spec OperationSpec) bool {
	hash := p.preRunRuntimeHomeHash
	if p.independentWrapper {
		return hash == "" || hash == p.projectedAdoption || hash == spec.AntigravityFileLogin.AccountKeyHash
	}
	if !p.hostStoreUnknown {
		return true
	}
	return hash != "" && (hash == spec.AntigravityFileLogin.AccountKeyHash || hash == p.discoveryAccountKeyHash ||
		p.fileWrapper && hash == p.projectedAdoption)
}

// Discovery describes a previous connection. Pin the OAuth candidate even if
// that connection fell back to a key, then use ACP's selection for this turn.
func (p pinnedOperationIdentity) connectionLogin(spec OperationSpec, apiKey bool) OperationSpec {
	if apiKey {
		spec.AntigravityLoginSource = ws.AntigravityStorageAPIKey
	} else if p.resumedKeychain {
		spec.AntigravityLoginSource = ws.AntigravityStorageKeychain
		spec.AccountKeyHash, spec.AccountEmail, spec.AccountIdentityKnown = p.accountKeyHash, p.hostActiveIdentity.Email, true
	} else if spec.AntigravityLoginSource == ws.AntigravityStorageAPIKey || p.checkProjectedLogin {
		spec.AntigravityLoginSource = ws.AntigravityStorageFileStore
		if p.hostKeychainActive && !p.fileWrapper {
			spec.AntigravityLoginSource = ws.AntigravityStorageKeychain
		}
	}
	return spec
}

// skipsRuntimeHomeIdentity reports whether an Antigravity read_only_sweep
// intentionally leaves persistent realRuntimeHome untouched (projecting
// directly from host Keychain into ephemeral opTemp instead), so identity
// pinning and completion/quota attribution must ignore persistent
// realRuntimeHome and rely on the active host Keychain identity.
func (p pinnedOperationIdentity) skipsRuntimeHomeIdentity(spec OperationSpec, readOnlySweep bool) bool {
	return strings.EqualFold(strings.TrimSpace(spec.Provider), "antigravity") &&
		readOnlySweep &&
		p.hostKeychainActive &&
		!p.fileWrapper
}

func pinOperationRuntimeHomeIdentity(
	pinned *pinnedOperationIdentity,
	spec OperationSpec,
	runtimeHomePath string,
	environment map[string]string,
) {
	effectiveHomePath := runtimeHomePath
	if pinned.skipRuntimeHomeIdentity {
		effectiveHomePath = ""
	} else if strings.EqualFold(strings.TrimSpace(spec.Provider), "antigravity") && runtimeHomePath != "" {
		pinned.keychainProjected = ws.AntigravityRuntimeHomeKeychainProjected(runtimeHomePath)
		pinned.preRunRuntimeHomeState = ws.ReadAntigravityRuntimeHomeTokenState(runtimeHomePath)
		if preRun, ok := ws.ReadAntigravityRuntimeHomePublicIdentity(runtimeHomePath); ok {
			pinned.preRunRuntimeHomeIdentity = preRun
			pinned.hasPreRunRuntimeHomeIdentity = true
			pinned.preRunRuntimeHomeHash = strings.TrimSpace(preRun.AccountKeyHash)
			// Reconciliation may have followed the new host grant or kept
			// the wrapper's own grant across a host credential generation.
			if pinned.checkProjectedLogin && pinned.preRunRuntimeHomeHash != "" &&
				(pinned.preRunRuntimeHomeHash == pinned.projectedAdoption || pinned.preRunRuntimeHomeHash == pinned.hostIdentity.AccountKeyHash) {
				pinned.accountKeyHash = pinned.preRunRuntimeHomeHash
				pinned.adoptedEmail, pinned.adoptedIdentityKnown = SanitizePublicAccountEmail(preRun.Email), true
			}
			if runtimeHomeIdentityMatchesUntouchedHostSeed(preRun, pinned.preRunRuntimeHomeState, *pinned) {
				effectiveHomePath = ""
			}
		}
	}
	pinned.accountEmail, pinned.accountIdentityKnown, pinned.overridePath, pinned.overrideSource =
		resolveOperationFailureIdentity(pinned.connectionLogin(spec, false), effectiveHomePath, pinned.adoptedEmail, pinned.adoptedIdentityKnown, environment)
}

func resolveCompletedOperationFailureIdentity(
	spec OperationSpec,
	runtimeHomePath string,
	pinned pinnedOperationIdentity,
) (accountEmail string, identityKnown bool, overridePath, overrideSource string) {
	var observed ws.AntigravityPublicIdentity
	hasObserved := false
	if !pinned.skipRuntimeHomeIdentity && strings.EqualFold(strings.TrimSpace(spec.Provider), "antigravity") && runtimeHomePath != "" {
		postState := ws.ReadAntigravityRuntimeHomeTokenState(runtimeHomePath)
		if candidate, ok := ws.ReadAntigravityRuntimeHomePublicIdentity(runtimeHomePath); ok &&
			!runtimeHomeIdentityMatchesUntouchedHostSeed(candidate, postState, pinned) {
			observed = candidate
			hasObserved = true
		}
	}
	return resolveCompletedOperationFailureIdentityWithObserved(spec, observed, hasObserved, pinned)
}

func resolveCompletedOperationFailureIdentityWithObserved(
	spec OperationSpec,
	observed ws.AntigravityPublicIdentity,
	hasObserved bool,
	pinned pinnedOperationIdentity,
) (accountEmail string, identityKnown bool, overridePath, overrideSource string) {
	overridePath = pinned.overridePath
	overrideSource = pinned.overrideSource
	if strings.EqualFold(strings.TrimSpace(spec.Provider), "antigravity") && hasObserved {
		if email := SanitizePublicAccountEmail(observed.Email); email != "" {
			return email, true, overridePath, overrideSource
		}
		if pinned.hasHostActiveIdentity && ws.AntigravitySameAccount(observed, pinned.hostActiveIdentity) {
			if email := SanitizePublicAccountEmail(pinned.hostActiveIdentity.Email); email != "" {
				return email, true, overridePath, overrideSource
			}
		}
		if pinned.hasHostIdentity && ws.AntigravitySameAccount(observed, pinned.hostIdentity) {
			if email := SanitizePublicAccountEmail(pinned.hostIdentity.Email); email != "" {
				return email, true, overridePath, overrideSource
			}
		}
		return "", true, overridePath, overrideSource
	}
	return pinned.accountEmail, pinned.accountIdentityKnown, overridePath, overrideSource
}

func applyCompletedOperationIdentityAndCooldown(
	e Executor,
	spec OperationSpec,
	runtimeHomePath string,
	pinned pinnedOperationIdentity,
	result *Result,
) {
	isAntigravity := strings.EqualFold(strings.TrimSpace(spec.Provider), "antigravity")
	apiKey := isAntigravity && spec.AntigravityLoginSource == ws.AntigravityStorageAPIKey
	var observed ws.AntigravityPublicIdentity
	hasObserved := false
	if apiKey {
		// ACP may have rejected a previously discovered file grant. Never
		// adopt that file or the host account on an API-key turn.
		pinned.accountEmail, pinned.accountIdentityKnown = "", true
	} else if isAntigravity && !pinned.skipRuntimeHomeIdentity && runtimeHomePath != "" {
		postState := ws.ReadAntigravityRuntimeHomeTokenState(runtimeHomePath)
		if candidate, ok := ws.ReadAntigravityRuntimeHomePublicIdentity(runtimeHomePath); ok &&
			!runtimeHomeIdentityMatchesUntouchedHostSeed(candidate, postState, pinned) {
			observed = candidate
			hasObserved = true
		}
	}
	resolvedEmail, resolvedIdentityKnown, overridePath, overrideSource :=
		resolveCompletedOperationFailureIdentityWithObserved(spec, observed, hasObserved, pinned)
	if result.Status != "completed" {
		result.AccountEmail = resolvedEmail
		result.AccountIdentityKnown = resolvedIdentityKnown
		result.ExecutableOverride = overridePath
		result.ExecutableOverrideSource = overrideSource
	}
	if spec.OperationKind != "run.start" || !IsSubscriptionRuntime(spec.Provider) {
		return
	}
	useSingleAccountCooldown := spec.ExternalGateway == nil && e.QuotaCooldown != nil
	useExternalGatewayCooldown := spec.ExternalGateway != nil && e.QuotaCooldown != nil
	credChanged := isAntigravity && !apiKey && strings.TrimSpace(e.antigravityCredentialFingerprint()(spec.Environment)) != pinned.credFingerprint
	effectiveAccountKeyHash := pinned.accountKeyHash
	shouldAdoptObserved := false
	if isAntigravity && hasObserved {
		if observedHash := strings.TrimSpace(observed.AccountKeyHash); observedHash != "" {
			if pinned.accountKeyHash != "" {
				if observedHash != pinned.accountKeyHash {
					effectiveAccountKeyHash = observedHash
					shouldAdoptObserved = true
				}
			} else if !pinned.hasHostIdentity || !ws.AntigravitySameAccount(observed, pinned.hostIdentity) {
				effectiveAccountKeyHash = observedHash
				shouldAdoptObserved = true
			}
		}
	}
	isWrapperObserved := isAntigravity && hasObserved &&
		(pinned.fileWrapper ||
			(shouldAdoptObserved && (!pinned.hasHostIdentity || !ws.AntigravitySameAccount(observed, pinned.hostIdentity)) &&
				(!pinned.hasHostActiveIdentity || !ws.AntigravitySameAccount(observed, pinned.hostActiveIdentity))))
	if useSingleAccountCooldown && isWrapperObserved && !shouldAdoptObserved && !credChanged {
		e.QuotaCooldown.confirmWrapperIdentity(spec.ExecutablePath, pinned, observed.AccountKeyHash, resolvedEmail)
	}
	if result.Status == "completed" {
		if useExternalGatewayCooldown {
			clearExternalGatewayQuotaCooldown(e, spec, pinned)
			return
		}
		if useSingleAccountCooldown && !credChanged {
			if shouldAdoptObserved {
				e.QuotaCooldown.adoptObservedIdentityForExecutableWithWrapperIfGeneration(
					spec.Provider,
					pinned.baseScope,
					spec.ExecutablePath,
					pinned.discoveryAccountKeyHash,
					effectiveAccountKeyHash,
					resolvedEmail,
					resolvedIdentityKnown,
					isWrapperObserved,
					pinned.quotaGeneration,
				)
				return
			}
			bucket := quotaCooldownBucketForSpec(spec)
			scopeKey := quotaCooldownScopeKeyWithIdentity(spec, pinned.credFingerprint, effectiveAccountKeyHash, bucket)
			// A blocked login never starts a prompt. Any active deadline now
			// belongs to a concurrent request and must expire on its own.
			if antigravityLoginQuota(scopeKey) {
				return
			}
			e.QuotaCooldown.ClearIfGeneration(scopeKey, spec.Provider, pinned.quotaGeneration)
			if isAntigravity && bucket != AntigravityQuotaBucketAll {
				e.QuotaCooldown.ClearIfGeneration(quotaCooldownScopeKeyWithIdentity(spec, pinned.credFingerprint, effectiveAccountKeyHash, AntigravityQuotaBucketAll), spec.Provider, pinned.quotaGeneration)
			}
		}
		return
	}
	event, isQuota := classifyQuotaFailure(spec.Provider, "", *result, e.currentTime())
	if !isQuota {
		if useSingleAccountCooldown && !credChanged && shouldAdoptObserved {
			e.QuotaCooldown.adoptObservedIdentityForExecutableWithWrapperIfGeneration(
				spec.Provider,
				pinned.baseScope,
				spec.ExecutablePath,
				pinned.discoveryAccountKeyHash,
				effectiveAccountKeyHash,
				resolvedEmail,
				resolvedIdentityKnown,
				isWrapperObserved,
				pinned.quotaGeneration,
			)
		}
		return
	}
	bucket := quotaCooldownBucketForFailure(spec, *result)
	event.ModelBucket = bucket
	event.AccountEmail = result.AccountEmail
	event.AccountIdentityKnown = result.AccountIdentityKnown
	result.FailureCode = "rate_limited"
	result.QuotaLimit = &event
	if strings.TrimSpace(result.PublicDetail) == "" {
		result.PublicDetail = FormatQuotaWaitReason(spec.Provider, event.ResetsAt)
	}
	if useExternalGatewayCooldown {
		recordExternalGatewayQuotaCooldown(e, spec, pinned, *result, event)
		return
	}
	if useSingleAccountCooldown {
		scopeKey := quotaCooldownScopeKeyWithIdentity(spec, pinned.credFingerprint, effectiveAccountKeyHash, bucket)
		// A credential rotation can race an isolated wrapper's 429. Retain
		// confirmed login limits, but never adopt a stale observation.
		if credChanged && !antigravityLoginQuota(scopeKey) {
			return
		}
		var (
			entered bool
			active  QuotaCooldown
			applied bool
		)
		if isAntigravity && !isWrapperObserved && !shouldAdoptObserved && !credChanged && bucket != AntigravityQuotaBucketAll {
			event.antigravitySubject = pinned.quotaSubject(spec)
		}
		if shouldAdoptObserved && !credChanged {
			entered, active, applied = e.QuotaCooldown.adoptObservedAndRecordForExecutableWithWrapperIfGeneration(
				spec.Provider,
				pinned.baseScope,
				spec.ExecutablePath,
				pinned.discoveryAccountKeyHash,
				effectiveAccountKeyHash,
				resolvedEmail,
				resolvedIdentityKnown,
				isWrapperObserved,
				scopeKey,
				event,
				pinned.quotaGeneration,
			)
		} else {
			entered, active, applied = e.QuotaCooldown.RecordIfGeneration(scopeKey, event, spec.Provider, pinned.quotaGeneration)
		}
		if applied && entered {
			logger := e.Logger
			if logger == nil {
				logger = slog.Default()
			}
			retryAfterSec := cooldownRetryAfterSeconds(active.ResetsAt, e.currentTime())
			logger.Warn("runner.quota_cooldown.entered", appendOperationIdentityLogAttrs([]any{
				"provider", spec.Provider, "model_bucket", active.ModelBucket,
				"cooldown_until", active.ResetsAt.UTC().Format(time.RFC3339),
				"retry_after_seconds", retryAfterSec, "parsed_reset_time", active.ParsedResetTime,
			}, result.AccountEmail, result.ExecutableOverride)...)
		}
	}
}

func sameRuntimeDiagnosticIdentity(left, right RuntimeDiagnostic) bool {
	if l, r := left.AntigravityFileLogin.Script, right.AntigravityFileLogin.Script; (l == nil) != (r == nil) || l != nil && fileInfoChanged(l, r) {
		return false
	}
	return left.AccountEmail == right.AccountEmail &&
		left.AccountKeyHash == right.AccountKeyHash &&
		left.AccountIdentityKnown == right.AccountIdentityKnown &&
		left.AntigravityLoginSource == right.AntigravityLoginSource &&
		left.AntigravityFileRetry == right.AntigravityFileRetry &&
		left.AntigravityFileLogin.Route() == right.AntigravityFileLogin.Route() &&
		left.ExecutableOverride == right.ExecutableOverride &&
		left.ExecutableOverrideSource == right.ExecutableOverrideSource
}

// AntigravityAccountIdentityChanged reports whether the effective Antigravity
// account changed between two ready observations using either the local-only
// effective account key hash or the public account email (including transitions
// to or from an email-less wrapper account).
func AntigravityAccountIdentityChanged(prevEmail, prevAccountKeyHash, currEmail, currAccountKeyHash string) bool {
	prevHash := strings.TrimSpace(prevAccountKeyHash)
	currHash := strings.TrimSpace(currAccountKeyHash)
	if prevHash != "" || currHash != "" {
		if prevHash != currHash {
			return true
		}
	}
	return !strings.EqualFold(strings.TrimSpace(prevEmail), strings.TrimSpace(currEmail))
}

func antigravityDiagnosticAccountChanged(previous, next []RuntimeDiagnostic) bool {
	prev := findRuntimeDiagnostic(previous, "antigravity")
	curr := findRuntimeDiagnostic(next, "antigravity")
	if prev == nil || curr == nil || prev.Status != "ready" || curr.Status != "ready" {
		return false
	}
	return AntigravityAccountIdentityChanged(prev.AccountEmail, prev.AccountKeyHash, curr.AccountEmail, curr.AccountKeyHash)
}

func antigravityObservationAccepted(rawObserved, final []RuntimeDiagnostic, probedTypes []string) bool {
	if len(probedTypes) > 0 && !slices.Contains(probedTypes, "antigravity") {
		return false
	}
	raw := findRuntimeDiagnostic(rawObserved, "antigravity")
	curr := findRuntimeDiagnostic(final, "antigravity")
	if raw == nil || curr == nil {
		return false
	}
	if raw.Status != curr.Status {
		return false
	}
	if curr.Status == "ready" {
		if curr.authProbeDegraded || curr.AccountIdentityInconclusive || raw.AccountIdentityInconclusive {
			return false
		}
		if len(raw.Models) == 0 && len(curr.Models) > 0 {
			return false
		}
	}
	return true
}

func markAntigravityObservationFresh(alreadyFresh bool, rawObserved, final []RuntimeDiagnostic, probedTypes []string) bool {
	if alreadyFresh {
		return true
	}
	return antigravityObservationAccepted(rawObserved, final, probedTypes)
}

func withAntigravityObservationCached(result DiscoveryResult, cached bool) DiscoveryResult {
	index := slices.IndexFunc(result.Diagnostics, func(diag RuntimeDiagnostic) bool {
		return diag.Type == "antigravity"
	})
	if index < 0 {
		return result
	}
	diagnostics := slices.Clone(result.Diagnostics)
	diagnostics[index].AccountObservationCached = cached
	installations := maps.Clone(result.Installations)
	if inst, ok := installations["antigravity"]; ok {
		inst.AccountObservationCached = cached
		installations["antigravity"] = inst
	}
	return DiscoveryResult{
		Diagnostics:   diagnostics,
		Installations: installations,
	}
}

// antigravityMonitorTracker tracks fresh Antigravity identity observations and
// deferred credential-change reconciliation across MonitorRuntimeDiagnostics
// ticks so neither a cached/timeout tick nor a failed Gateway publish can drop
// a pending credential reconciliation or miss a subsequent fresh account switch.
type antigravityMonitorTracker struct {
	lastFresh               *RuntimeDiagnostic
	pendingCredReconcile    bool
	awaitingHostObservation bool
	lastApplyFailed         bool
}

func newAntigravityMonitorTracker(initial []RuntimeDiagnostic) antigravityMonitorTracker {
	return antigravityMonitorTracker{
		lastFresh: cloneRuntimeDiagnosticPtr(findRuntimeDiagnostic(initial, "antigravity")),
	}
}

func cloneRuntimeDiagnosticPtr(diag *RuntimeDiagnostic) *RuntimeDiagnostic {
	if diag == nil {
		return nil
	}
	copied := *diag
	return &copied
}

func (m *antigravityMonitorTracker) noteCredentialsNotified() {
	m.pendingCredReconcile = true
}

func (m *antigravityMonitorTracker) notifyHostCredentialsChanged(
	onCredentialsChanged func(string),
	onCredentialSwitch func(previousFingerprint, currentFingerprint string),
	previousFingerprint, currentFingerprint string,
) {
	switch {
	case onCredentialSwitch != nil:
		onCredentialSwitch(previousFingerprint, currentFingerprint)
	case onCredentialsChanged != nil:
		onCredentialsChanged("antigravity")
	default:
		return
	}
	m.awaitingHostObservation = true
	m.noteCredentialsNotified()
}

func (m *antigravityMonitorTracker) recordBackfill(fresh bool, diagnostics []RuntimeDiagnostic) {
	if fresh {
		m.noteFreshObservation(diagnostics)
	}
}

func (m *antigravityMonitorTracker) noteFreshObservation(diagnostics []RuntimeDiagnostic) {
	m.lastFresh = cloneRuntimeDiagnosticPtr(findRuntimeDiagnostic(diagnostics, "antigravity"))
}

func (m *antigravityMonitorTracker) previousFreshDiagnostics() []RuntimeDiagnostic {
	if m.lastFresh == nil {
		return nil
	}
	return []RuntimeDiagnostic{*m.lastFresh}
}

func (m *antigravityMonitorTracker) needsFreshReconciliation(
	freshObservation bool,
	hasExternalPending func() bool,
) bool {
	if !freshObservation {
		return false
	}
	if m.pendingCredReconcile || m.lastApplyFailed {
		return true
	}
	return hasExternalPending != nil && hasExternalPending()
}

func (m *antigravityMonitorTracker) reconcilePostProbe(
	next []RuntimeDiagnostic,
	alreadyNotified bool,
	freshObservation bool,
	tracker *QuotaCooldownTracker,
	onCredentialsChanged func(string),
	hasExternalPending func() bool,
) (observedConflict, forceReconcile bool) {
	observedConflict = antigravityObservedAccountConflicts(next, freshObservation, tracker)
	if notifyAntigravityAccountSwitch(
		m.previousFreshDiagnostics(),
		next,
		alreadyNotified || m.awaitingHostObservation,
		freshObservation,
		observedConflict,
		tracker,
		onCredentialsChanged,
	) {
		m.noteCredentialsNotified()
	}
	if freshObservation {
		// A failed publish still consumes this observation. A later switch
		// needs its own invalidation even while publication is pending.
		m.awaitingHostObservation = false
		m.noteFreshObservation(next)
	}
	return observedConflict, m.needsFreshReconciliation(freshObservation, hasExternalPending)
}

func (m *antigravityMonitorTracker) recordPublishOutcome(freshObservation bool, err error) {
	if !freshObservation {
		return
	}
	if err != nil {
		m.lastApplyFailed = true
		return
	}
	m.pendingCredReconcile = false
	m.lastApplyFailed = false
}

func antigravityObservedAccountConflicts(next []RuntimeDiagnostic, freshObservation bool, tracker *QuotaCooldownTracker) bool {
	if !freshObservation || tracker == nil {
		return false
	}
	curr := findRuntimeDiagnostic(next, "antigravity")
	if curr == nil || curr.Status != "ready" || curr.AccountObservationCached {
		return false
	}
	return tracker.HasConflictingObservedAccount("antigravity", curr.AccountKeyHash)
}

func shouldSkipUnchangedMonitorPublish(
	envChanged, catalogReconciled, antigravityCredChanged, observedConflict, forceAntigravityReconcile bool,
	published, shaped []RuntimeDiagnostic,
) bool {
	return !envChanged && !catalogReconciled && !antigravityCredChanged && !observedConflict && !forceAntigravityReconcile && sameRuntimeDiagnostics(published, shaped)
}

func notifyAntigravityAccountSwitch(
	previous, next []RuntimeDiagnostic,
	alreadyNotified bool,
	freshObservation bool,
	observedConflict bool,
	tracker *QuotaCooldownTracker,
	onCredentialsChanged func(string),
) bool {
	if alreadyNotified || !freshObservation || onCredentialsChanged == nil {
		return false
	}
	if observedConflict {
		onCredentialsChanged("antigravity")
		return true
	}
	if !antigravityDiagnosticAccountChanged(previous, next) {
		return false
	}
	if tracker != nil {
		if curr := findRuntimeDiagnostic(next, "antigravity"); curr != nil &&
			curr.Status == "ready" &&
			tracker.MatchesObservedAccount("antigravity", curr.AccountKeyHash) {
			return false
		}
	}
	onCredentialsChanged("antigravity")
	return true
}

func appendOperationIdentityLogAttrs(attrs []any, accountEmail, overridePath string) []any {
	if accountEmail != "" {
		attrs = append(attrs, "account_email", accountEmail)
	}
	if overridePath != "" {
		attrs = append(attrs, "executable_override", overridePath)
	}
	return attrs
}

func cooldownRetryAfterSeconds(resetsAt, now time.Time) int64 {
	return max(int64(0), int64(resetsAt.Sub(now).Round(time.Second)/time.Second))
}

func buildQuotaCooldownBlockedExecution(e Executor, spec OperationSpec, scopeKey string, active QuotaCooldown) *Execution {
	resultCh := make(chan Result, 1)
	execution := &Execution{Result: resultCh, ready: make(chan struct{}), done: true}
	execution.markReady()
	resultCh <- quotaCooldownBlockedResult(e, spec, scopeKey, active)
	close(resultCh)
	return execution
}

func quotaCooldownBlockedResult(e Executor, spec OperationSpec, scopeKey string, active QuotaCooldown) Result {
	accountEmail, accountIdentityKnown, overridePath, overrideSource := resolveOperationFailureIdentity(spec, "", active.AccountEmail, active.AccountIdentityKnown, spec.Environment)
	if blockedCount, shouldLog := e.QuotaCooldown.NoteBlocked(scopeKey); shouldLog {
		logger := e.Logger
		if logger == nil {
			logger = slog.Default()
		}
		logger.Warn("runner.quota_cooldown.active", appendOperationIdentityLogAttrs([]any{
			"provider", spec.Provider, "model_bucket", active.ModelBucket,
			"cooldown_until", active.ResetsAt.UTC().Format(time.RFC3339),
			"retry_after_seconds", cooldownRetryAfterSeconds(active.ResetsAt, e.currentTime()), "blocked_count", blockedCount,
		}, accountEmail, overridePath)...)
	}
	reason := FormatQuotaWaitReason(spec.Provider, active.ResetsAt)
	return Result{
		Status: "failed", FailureCode: "rate_limited", Error: reason, PublicDetail: reason, CooldownBlocked: true,
		AccountEmail: accountEmail, AccountIdentityKnown: accountIdentityKnown,
		ExecutableOverride: overridePath, ExecutableOverrideSource: overrideSource,
		QuotaLimit: &QuotaLimitEvent{
			Runtime: spec.Provider, AccountEmail: accountEmail, AccountIdentityKnown: accountIdentityKnown,
			ModelBucket: active.ModelBucket, ResetsAt: active.ResetsAt, ParsedResetTime: active.ParsedResetTime,
			RawMessage: reason, FallbackAvailable: false,
		},
	}
}

// RefreshAndReadAntigravityHostActiveIdentity invalidates the cached Orca
// identity and returns the host's currently active public Antigravity identity
// when confirmed, propagating the caller's context.
func RefreshAndReadAntigravityHostActiveIdentity(ctx context.Context, env map[string]string) (email, subject, accountKeyHash string, known bool) {
	ws.InvalidateAntigravityOrcaIdentityCache()
	activeID, lookupState, _ := ws.ReadAntigravityHostActivePublicIdentityStateContext(ctx, env)
	if lookupState != ws.AntigravityIdentityKnown {
		return "", "", "", false
	}
	return activeID.Email, activeID.Subject, activeID.AccountKeyHash, true
}
