package provider

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/redact"
	localworkspace "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

// RuntimeCommandInput describes optional argument hints for an ACP slash command.
type RuntimeCommandInput = native.RuntimeCommandInput

// RuntimeCommand describes one slash command advertised by an ACP Runtime.
type RuntimeCommand = native.RuntimeCommand

// RuntimeDirectives carries structured slash-command directives for an Operation.
type RuntimeDirectives = native.RuntimeDirectives

type RuntimeDiagnostic struct {
	Type                     string         `json:"type"`
	Status                   string         `json:"status"`
	Protocol                 string         `json:"protocol"`
	CheckedAt                time.Time      `json:"checked_at"`
	Version                  string         `json:"version,omitempty"`
	AvailableVersion         string         `json:"available_version,omitempty"`
	AccountEmail             string         `json:"account_email,omitempty"`
	ExecutableOverride       string         `json:"executable_override,omitempty"`
	ExecutableOverrideSource string         `json:"executable_override_source,omitempty"`
	Models                   []RuntimeModel `json:"models"`
	Health                   *RuntimeHealth `json:"health,omitempty"`
	ModelCatalogError        string         `json:"model_catalog_error,omitempty"`
	// AvailableCommands lists ACP slash commands advertised via available_commands_update.
	AvailableCommands []RuntimeCommand `json:"available_commands,omitempty"`
	// Preferred marks the Runtime the person chose at installation.
	Preferred      bool             `json:"preferred,omitempty"`
	Error          *DiagnosticError `json:"error,omitempty"`
	ExecutablePath string           `json:"-"`
	EntryPath      string           `json:"-"`
	ExecutionPath  string           `json:"-"`
	// Local-only effective account identity metadata for cooldown scoping and
	// wrapper switch detection; never serialized on the wire or logged.
	AccountKeyHash         string                                          `json:"-"`
	AccountIdentityKnown   bool                                            `json:"-"`
	AntigravityLoginSource localworkspace.AntigravityCredentialStorageMode `json:"-"`
	AntigravityFileRetry   bool                                            `json:"-"`
	AntigravityFileLogin   localworkspace.AntigravityFileLogin             `json:"-"`
	// AccountObservationCached marks a replayed or retained diagnostic that did
	// not come from a fresh accepted probe in the current refresh cycle, so
	// callers must not treat it as a fresh identity confirmation or conflict.
	AccountObservationCached bool `json:"-"`
	// Internal provenance: only an authentication probe failure may be
	// retried without rerunning version and protocol discovery.
	authProbeFailed bool
	// authProbeTimedOut marks a diagnostic failure caused by an inconclusive
	// deadline exceeded timeout rather than a definite logout or exit error.
	authProbeTimedOut bool
	// authProbeFailureKind preserves why a protocol-verified auth probe failed
	// so provider/ACP errors are not presented as authentication failures.
	authProbeFailureKind runtimeProbeFailureKind
	// authProbeDegraded records that a ready Runtime retained its cached ready
	// state across one or more inconclusive probe failures while retrying with
	// exponential backoff.
	authProbeDegraded bool
	// AccountIdentityInconclusive records that a ready probe could not verify
	// the active host account identity (for example during a transient Keychain
	// or Orca IPC timeout) so callers preserve the previously confirmed identity
	// and never clear rejected models or wipe Daemon identity state.
	AccountIdentityInconclusive bool `json:"-"`
	// Local-only provenance fields for single-owner verification and executable
	// withdrawal detection; never serialized on the wire.
	AntigravityObservedFingerprint string `json:"-"`
	AntigravityExecFingerprint     string `json:"-"`
	AntigravityExecutableWithdrawn bool   `json:"-"`
	// searchPath is the PATH this observation searched and executable the
	// file it probed, so the monitor can notice an install or upgrade
	// without a full discovery (changedInstallations).
	searchPath string
	executable os.FileInfo
	// candidatePaths and candidateInfos record every canonical candidate
	// considered during discovery so changedInstallations notices when a new
	// fallback appears behind an incompatible higher-priority executable.
	candidatePaths []string
	candidateInfos []os.FileInfo
}

type RuntimeModel struct {
	ID                     string   `json:"id"`
	Label                  string   `json:"label"`
	AllowedReasoningEffort []string `json:"allowed_reasoning_effort"`
	DefaultReasoningEffort string   `json:"default_reasoning_effort,omitempty"`
	// ContextWindow is the model's context length in tokens, as
	// newGetModelLink resolves it; zero when unknown.
	ContextWindow int `json:"context_window,omitempty"`
	// Link is how the Runtime reaches the model, linkAPI or linkSubscription.
	Link string `json:"link,omitempty"`
	// IsDefault marks the model the Runtime runs when none is selected.
	IsDefault bool `json:"is_default,omitempty"`
	// Concurrency is an explicitly configured or statically probed maximum
	// concurrent request limit (for example from BYOK settings or private
	// llama.cpp /props); zero when automatic.
	Concurrency int `json:"concurrency,omitempty"`
	// resolved is the concrete model an alias runs, which a gateway lists.
	resolved string
}

// OnAPILink reports whether the Runtime reaches the model through an API
// gateway and key in its own configuration rather than a vendor subscription.
func (m RuntimeModel) OnAPILink() bool { return m.Link == linkAPI }

type DiagnosticError struct {
	Code    string `json:"code"`
	Message string `json:"message"`
}

// Structured runtime diagnostic error codes emitted across the Runner Gateway
// and OpenAPI contracts.
const (
	RuntimeErrorCodeDiagnosticFailed      = "RUNTIME_DIAGNOSTIC_FAILED"
	RuntimeErrorCodeProxyUnreachable      = "RUNTIME_PROXY_UNREACHABLE"
	RuntimeErrorCodeCatalogUpstreamFailed = "RUNTIME_CATALOG_UPSTREAM_FAILED"
	RuntimeErrorCodeCatalogTimeout        = "RUNTIME_CATALOG_TIMEOUT"
	RuntimeErrorCodeCatalogEmpty          = "RUNTIME_CATALOG_EMPTY"
	RuntimeErrorCodeCatalogStale          = "RUNTIME_CATALOG_STALE"
)

func isRuntimeDiagnosticErrorCode(code string) bool {
	switch code {
	case RuntimeErrorCodeDiagnosticFailed,
		RuntimeErrorCodeProxyUnreachable,
		RuntimeErrorCodeCatalogUpstreamFailed,
		RuntimeErrorCodeCatalogTimeout,
		RuntimeErrorCodeCatalogEmpty:
		return true
	default:
		return false
	}
}

func isRuntimeCatalogSpecificErrorCode(code string) bool {
	switch code {
	case RuntimeErrorCodeProxyUnreachable,
		RuntimeErrorCodeCatalogUpstreamFailed,
		RuntimeErrorCodeCatalogTimeout,
		RuntimeErrorCodeCatalogEmpty,
		RuntimeErrorCodeCatalogStale:
		return true
	default:
		return false
	}
}

// StripRuntimeCatalogDiagnosticCodes downgrades structured catalog diagnostic
// error codes to legacy wire values for Agent Services that have not advertised
// runtime_catalog_diagnostic_codes.
func StripRuntimeCatalogDiagnosticCodes(observations []RuntimeDiagnostic) ([]RuntimeDiagnostic, bool) {
	changed := false
	for _, observation := range observations {
		if observation.Error != nil && isRuntimeCatalogSpecificErrorCode(observation.Error.Code) {
			changed = true
			break
		}
	}
	if !changed {
		return observations, false
	}
	filtered := slices.Clone(observations)
	for i := range filtered {
		if filtered[i].Error == nil || !isRuntimeCatalogSpecificErrorCode(filtered[i].Error.Code) {
			continue
		}
		if filtered[i].Status == "ready" && filtered[i].Error.Code == RuntimeErrorCodeCatalogStale {
			filtered[i].Error = nil
			continue
		}
		copied := *filtered[i].Error
		copied.Code = RuntimeErrorCodeDiagnosticFailed
		filtered[i].Error = &copied
	}
	return filtered, true
}

type DiscoveryResult struct {
	PluginInventory              *wire.PluginInventory
	Diagnostics                  []RuntimeDiagnostic
	Installations                map[string]RuntimeDiagnostic
	AntigravitySourceOwnerGen    uint64 `json:"-"`
	HasAntigravitySourceOwnerGen bool   `json:"-"`
}

// WithDiagnostics returns a copy of r with Diagnostics replaced and
// Installations rebuilt while faithfully preserving PluginInventory and
// Antigravity ownership generation metadata.
func (r DiscoveryResult) WithDiagnostics(diagnostics []RuntimeDiagnostic) DiscoveryResult {
	out := r
	out.Diagnostics = diagnostics
	out.Installations = InstallationsFromDiagnostics(diagnostics)
	return out
}

// MergeDiscoveryResult merges additions into base while preserving base's
// PluginInventory and Antigravity ownership generation metadata.
func MergeDiscoveryResult(base DiscoveryResult, additions []RuntimeDiagnostic) DiscoveryResult {
	merged := MergeRuntimeDiagnostics(base.Diagnostics, additions)
	return base.WithDiagnostics(merged.Diagnostics)
}

type DiscoveryOptions struct {
	RuntimeHomeRoot string
	// TempBase holds per-probe temporary directories inside the Daemon's
	// private state directory; empty falls back to the OS temporary directory.
	TempBase        string
	ConfiguredPaths map[string]string
	// ConfiguredPathSources optionally records where each ConfiguredPaths entry
	// originated ("env" for LINGER_<TYPE>_PATH or "config" for runtime_paths).
	ConfiguredPathSources map[string]string
	// ManagedPaths holds installer- or harness-managed Runtime executables
	// checked after user PATH and macOS app bundles, and before BundledPaths.
	ManagedPaths map[string]string
	BundledPaths map[string]string
	Environment  map[string]string
	Timeout      time.Duration
	// Runtimes limits discovery to these types; empty diagnoses every Runtime.
	Runtimes []string
	// PreferredRuntime is the type whose diagnostic is marked Preferred.
	PreferredRuntime string
	// SkipModelCatalog skips model catalog listing after protocol and
	// authentication verification (used by stateless setup/auth probes).
	SkipModelCatalog bool
	// PinnedVersions maps Runtime kind to the release pinned by this Computer
	// for managed installation so discovery can report AvailableVersion
	// when strictly newer than the active executable's Version.
	PinnedVersions map[string]string
	// AuthProbeAttempts carries the monitor's per-runtime backoff attempt into
	// full discovery. Without this, full discovery logs every ACP failure as
	// attempt=1 even when the backoff state has escalated.
	AuthProbeAttempts map[string]int
}

type runtimeDefinition struct {
	Type, Command, Protocol string
	FallbackCommands        []string
}

var runtimeDefinitions = []runtimeDefinition{
	{Type: "codex", Command: "codex", Protocol: "app-server"},
	{Type: "claude", Command: "claude", Protocol: "stream-json"},
	{Type: "pi", Command: "pi", Protocol: "rpc"},
	{Type: "antigravity", Command: "agy", Protocol: "acp"},
	{Type: "gemini", Command: "gemini", Protocol: "acp"},
	// Cursor's installer has also shipped an `agent` compatibility entry. Keep
	// looking for it after the canonical cursor-agent name, but only admit
	// Cursor-located entries (including symlinks resolving into a Cursor
	// installation). An arbitrary `agent` binary or unrelated symlink is a
	// common non-Cursor tool and must never become a Cursor candidate.
	{Type: "cursor", Command: "cursor-agent", Protocol: "acp", FallbackCommands: []string{"agent"}},
	{Type: "opencode", Command: "opencode", Protocol: "acp"},
	{Type: "hermes", Command: "hermes", Protocol: "acp"},
	{Type: "dsh", Command: "dsh", Protocol: "acp"},
}

// AllRuntimeTypes returns every supported Runtime type in canonical discovery order.
func AllRuntimeTypes() []string {
	types := make([]string, len(runtimeDefinitions))
	for i, definition := range runtimeDefinitions {
		types[i] = definition.Type
	}
	return types
}

// ResolveExecutable resolves the highest-priority executable path for kind
// using the same search and newer-managed promotion order as Runtime discovery.
func ResolveExecutable(ctx context.Context, kind string, options DiscoveryOptions) (string, error) {
	definitionIndex := slices.IndexFunc(runtimeDefinitions, func(definition runtimeDefinition) bool {
		return definition.Type == kind
	})
	if definitionIndex < 0 {
		return "", errors.New("Unsupported runtime type")
	}
	definition := runtimeDefinitions[definitionIndex]
	candidates := resolveExecutableCandidates(ctx, definition.Type, definition.Command, options)
	if len(candidates) == 0 {
		return "", errors.New("Runtime executable not found")
	}
	budget := options.Timeout
	if budget <= 0 {
		budget = discoveryStageBudget
	}
	walk, cancel := context.WithTimeout(ctx, candidateWalkBudget(definition.Type, budget))
	defer cancel()
	candidates = prioritizeNewerManagedCandidate(walk, definition.Type, candidates, options, budget)
	if definition.Type == "cursor" {
		return resolveCursorExecutable(ctx, walk, candidates, options, budget)
	}
	selected := candidates[0]
	for _, candidate := range candidates {
		if !candidate.versionChecked || (candidate.versionErr == nil && native.RequireVersion(definition.Type, candidate.probedVersion) == nil) {
			selected = candidate
			break
		}
	}
	if selected.entry != "" {
		return selected.entry, nil
	}
	return selected.canonical, nil
}

func resolveCursorExecutable(ctx, walk context.Context, candidates []executableCandidate, options DiscoveryOptions, budget time.Duration) (string, error) {
	var fallback *executableCandidate
	for _, candidate := range candidates {
		explicit := cursorCandidateIsExplicit(candidate, options)
		if cursorExecutablePathLooksForeign(candidate.entry) || cursorExecutablePathLooksForeign(candidate.canonical) {
			if explicit {
				return "", errors.New("Configured Cursor executable is not a supported Cursor CLI binary")
			}
			continue
		}
		if !candidate.versionChecked {
			if err := ctx.Err(); err != nil {
				return "", err
			}
			if err := walk.Err(); err != nil {
				return "", err
			}
			command := native.NewInvocation(candidate.canonical, nil).WithEnvironment(options.Environment)
			candidate.probedVersion, candidate.versionErr = discoverCandidateVersion(walk, "cursor", candidate, options, command, budget)
			candidate.versionChecked = true
		}
		if err := ctx.Err(); err != nil {
			return "", err
		}
		if err := walk.Err(); err != nil {
			return "", err
		}
		if candidate.versionErr != nil {
			if explicit || errors.Is(candidate.versionErr, context.Canceled) {
				return "", candidate.versionErr
			}
			continue
		}
		if !cursorExecutableIdentity(candidate, candidate.probedVersion) {
			if explicit {
				return "", errors.New("Configured Cursor executable is not a supported Cursor CLI binary")
			}
			continue
		}
		if err := ctx.Err(); err != nil {
			return "", err
		}
		if err := walk.Err(); err != nil {
			return "", err
		}
		if native.RequireVersion("cursor", candidate.probedVersion) == nil {
			if candidate.entry != "" {
				return candidate.entry, nil
			}
			return candidate.canonical, nil
		}
		if explicit {
			if candidate.entry != "" {
				return candidate.entry, nil
			}
			return candidate.canonical, nil
		}
		if fallback == nil {
			copyCandidate := candidate
			fallback = &copyCandidate
		}
	}
	if err := ctx.Err(); err != nil {
		return "", err
	}
	if err := walk.Err(); err != nil {
		return "", err
	}
	if fallback != nil {
		if fallback.entry != "" {
			return fallback.entry, nil
		}
		return fallback.canonical, nil
	}
	return "", errors.New("Cursor executable not found")
}

// MergeRuntimeDiagnostics combines base diagnostics with additions, replacing
// matching types and ordering known Runtimes in canonical discovery order.
func MergeRuntimeDiagnostics(base, additions []RuntimeDiagnostic) DiscoveryResult {
	byType := make(map[string]RuntimeDiagnostic, len(base)+len(additions))
	for _, diagnostic := range base {
		byType[diagnostic.Type] = diagnostic
	}
	for _, diagnostic := range additions {
		byType[diagnostic.Type] = diagnostic
	}
	merged := make([]RuntimeDiagnostic, 0, len(byType))
	for _, definition := range runtimeDefinitions {
		if diagnostic, ok := byType[definition.Type]; ok {
			merged = append(merged, diagnostic)
			delete(byType, definition.Type)
		}
	}
	if len(byType) > 0 {
		for _, source := range [][]RuntimeDiagnostic{base, additions} {
			for _, diagnostic := range source {
				if value, ok := byType[diagnostic.Type]; ok {
					merged = append(merged, value)
					delete(byType, diagnostic.Type)
				}
			}
		}
	}
	return DiscoveryResult{
		Diagnostics:   merged,
		Installations: InstallationsFromDiagnostics(merged),
	}
}

// ValidateRuntimeSelection accepts an omitted scope or a nonempty unique supported subset.
func ValidateRuntimeSelection(types []string) error {
	if types == nil {
		return nil
	}
	if len(types) == 0 {
		return errors.New("Runtime selection must not be empty")
	}
	seen := make(map[string]bool, len(types))
	for _, kind := range types {
		supported := kind == "acp"
		for _, definition := range runtimeDefinitions {
			supported = supported || definition.Type == kind
		}
		if !supported || seen[kind] {
			return errors.New("Runtime selection must contain unique supported types")
		}
		seen[kind] = true
	}
	return nil
}

// discoveryStageBudget is each discovery stage's default budget; tests lower it
// while no discovery runs.
var discoveryStageBudget = defaultDiscoveryStageBudget(runtime.GOOS)

func defaultDiscoveryStageBudget(goos string) time.Duration {
	if goos == "windows" || goos == "linux" {
		return 30 * time.Second
	}
	return 15 * time.Second
}

func Discover(ctx context.Context, options DiscoveryOptions) (DiscoveryResult, error) {
	options.Environment = terminalEnvironment(ctx, platformEnvironment(options.Environment))
	return discoverResolved(ctx, options), nil
}

func discoverResolved(ctx context.Context, options DiscoveryOptions) DiscoveryResult {
	budget := options.Timeout
	if budget <= 0 {
		budget = discoveryStageBudget
	}
	definitions := runtimeDefinitions
	if len(options.Runtimes) > 0 {
		definitions = slices.DeleteFunc(slices.Clone(runtimeDefinitions), func(definition runtimeDefinition) bool {
			return !slices.Contains(options.Runtimes, definition.Type)
		})
	}
	observations := make([]RuntimeDiagnostic, len(definitions))
	var workers sync.WaitGroup
	for index, definition := range definitions {
		workers.Go(func() {
			observations[index] = diagnose(ctx, definition.Type, definition.Command, definition.Protocol, options, budget)
			observations[index].Preferred = definition.Type == options.PreferredRuntime
		})
	}
	workers.Wait()
	return DiscoveryResult{Diagnostics: observations, Installations: InstallationsFromDiagnostics(observations)}
}

type executableCandidate struct {
	entry          string
	canonical      string
	source         string
	probedVersion  string
	versionChecked bool
	versionErr     error
}

const maxRuntimeDiscoveryCandidates = 64

func diagnose(ctx context.Context, kind, executable, protocol string, options DiscoveryOptions, budget time.Duration) RuntimeDiagnostic {
	base := RuntimeDiagnostic{
		Type:       kind,
		Protocol:   protocol,
		CheckedAt:  time.Now().UTC(),
		Models:     []RuntimeModel{},
		searchPath: options.Environment["PATH"],
	}
	candidates := resolveExecutableCandidates(ctx, kind, executable, options)
	if len(candidates) == 0 {
		base.Status = "not_installed"
		base.Error = &DiagnosticError{Code: "RUNTIME_NOT_INSTALLED", Message: "Runtime executable not found"}
		return base
	}
	candidatePaths := make([]string, len(candidates))
	candidateInfos := make([]os.FileInfo, len(candidates))
	for i, candidate := range candidates {
		candidatePaths[i] = candidate.canonical
		candidateInfos[i], _ = os.Stat(candidate.canonical)
	}
	// One deadline bounds the whole walk at a single candidate's worst case, so
	// a host with several slow candidates cannot multiply startup discovery;
	// lower-priority fallbacks spend only what earlier candidates left.
	walk, cancel := context.WithTimeout(ctx, candidateWalkBudget(kind, budget))
	defer cancel()
	candidates = prioritizeNewerManagedCandidate(walk, kind, candidates, options, budget)
	var knownOutdatedCursor *RuntimeDiagnostic
	if kind == "cursor" {
		for _, candidate := range candidates {
			if !candidate.versionChecked || candidate.versionErr != nil {
				continue
			}
			if cursorExecutablePathLooksForeign(candidate.entry) || cursorExecutablePathLooksForeign(candidate.canonical) {
				continue
			}
			if !cursorExecutableIdentity(candidate, candidate.probedVersion) {
				continue
			}
			var old *native.VersionTooOldError
			if err := native.RequireVersion(kind, candidate.probedVersion); errors.As(err, &old) {
				diagnostic, _ := diagnoseCandidate(walk, kind, protocol, candidate, options, budget)
				diagnostic.searchPath = base.searchPath
				diagnostic.candidatePaths = candidatePaths
				diagnostic.candidateInfos = candidateInfos
				knownOutdatedCursor = &diagnostic
				break
			}
		}
	}
	var firstFailure *RuntimeDiagnostic
	firstFailureIsUnverifiedFallbackAgent := false
	for index, candidate := range candidates {
		attempt, definitive := diagnoseCandidate(walk, kind, protocol, candidate, options, budget)
		attempt.searchPath = base.searchPath
		attempt.candidatePaths = candidatePaths
		attempt.candidateInfos = candidateInfos
		if attempt.Status == "ready" || attempt.Status == "authentication_required" {
			return attempt
		}
		if kind == "cursor" && cursorCandidateIsExplicit(candidate, options) {
			return attempt
		}
		if !isSkippedNonCursorDiagnostic(attempt) {
			if firstFailure == nil ||
				(kind == "cursor" && firstFailureIsUnverifiedFallbackAgent && attempt.Status == "incompatible") {
				copyFailure := attempt
				firstFailure = &copyFailure
				firstFailureIsUnverifiedFallbackAgent = kind == "cursor" &&
					!cursorCandidateIsExplicit(candidate, options) &&
					isGenericCursorAgentName(candidate.entry) &&
					attempt.Status == "error" &&
					!attempt.authProbeFailed
			}
		}
		// A timeout says nothing about the candidate itself; moving on would
		// pin a lower-priority copy until a candidate file changes. A walk
		// cut short reports the highest-priority failure instead.
		if !definitive && walk.Err() == nil {
			return attempt
		}
		if walk.Err() != nil || index+1 >= len(candidates) {
			break
		}
		code, reason := "", ""
		if attempt.Error != nil {
			code = attempt.Error.Code
			reason = redact.Text(attempt.Error.Message)
		}
		slog.Warn("runner.runtime_discovery.candidate_skipped",
			"runtime_type", kind,
			"source", candidate.source,
			"entry", redactCandidatePath(candidate.entry, options.Environment),
			"executable", redactCandidatePath(candidate.canonical, options.Environment),
			"status", attempt.Status,
			"code", code,
			"reason", reason,
			"remaining_candidates", len(candidates)-index-1,
		)
	}
	if kind == "cursor" && ctx.Err() == nil && knownOutdatedCursor != nil &&
		(firstFailure == nil || firstFailureIsUnverifiedFallbackAgent) {
		return *knownOutdatedCursor
	}
	if firstFailure != nil {
		return *firstFailure
	}
	base.Status = "not_installed"
	base.Error = &DiagnosticError{Code: "RUNTIME_NOT_INSTALLED", Message: "Runtime executable not found"}
	base.candidatePaths = candidatePaths
	base.candidateInfos = candidateInfos
	return base
}

func isSkippedNonCursorDiagnostic(diagnostic RuntimeDiagnostic) bool {
	return diagnostic.Status == "not_installed" && diagnostic.Error != nil && diagnostic.Error.Code == "RUNTIME_NON_CURSOR_SKIPPED"
}

// prioritizeNewerManagedCandidate compares a harness-managed candidate against
// host PATH and app-bundle candidates when both exist, promoting the managed
// binary ahead of an older compatible host binary so one-click pinned updates
// take effect without modifying the user's global PATH, while newer
// user-upgraded PATH binaries still win automatically. Explicit configured
// overrides always remain first.
func prioritizeNewerManagedCandidate(ctx context.Context, kind string, candidates []executableCandidate, options DiscoveryOptions, budget time.Duration) []executableCandidate {
	managedIdx := slices.IndexFunc(candidates, func(c executableCandidate) bool {
		return c.source == "managed"
	})
	if managedIdx <= 0 {
		return candidates
	}
	if kind == "cursor" && cursorCandidateIsExplicit(candidates[0], options) {
		return candidates
	}
	firstHost := -1
	for i := 0; i < managedIdx; i++ {
		if candidates[i].source == "path" || candidates[i].source == "app_bundle" {
			firstHost = i
			break
		}
	}
	if firstHost < 0 {
		return candidates
	}
	versionEnv := options.Environment
	if kind == "claude" {
		versionEnv = native.ClaudeEnvironment(options.Environment)
	}
	probeOne := func(candidate *executableCandidate) (string, error) {
		if candidate.versionChecked {
			return candidate.probedVersion, candidate.versionErr
		}
		ver, err := discoverCandidateVersion(ctx, kind, *candidate, options, native.NewInvocation(candidate.canonical, nil).WithEnvironment(versionEnv), budget)
		candidate.versionChecked = true
		candidate.versionErr = err
		if err != nil {
			return "", err
		}
		candidate.probedVersion = ver
		return ver, nil
	}
	ordered := slices.Clone(candidates)
	if kind == "cursor" && (cursorExecutablePathLooksForeign(ordered[managedIdx].entry) || cursorExecutablePathLooksForeign(ordered[managedIdx].canonical)) {
		return ordered
	}
	managedVer, managedErr := probeOne(&ordered[managedIdx])
	if managedErr != nil || (kind == "cursor" && !cursorExecutableIdentity(ordered[managedIdx], managedVer)) || native.RequireVersion(kind, managedVer) != nil {
		return ordered
	}
	for i := firstHost; i < managedIdx; i++ {
		if ordered[i].source != "path" && ordered[i].source != "app_bundle" {
			continue
		}
		if kind == "cursor" && cursorCandidateIsExplicit(ordered[i], options) {
			return ordered
		}
		if kind == "cursor" && (cursorExecutablePathLooksForeign(ordered[i].entry) || cursorExecutablePathLooksForeign(ordered[i].canonical)) {
			continue
		}
		hostVer, hostErr := probeOne(&ordered[i])
		if hostErr != nil {
			// A timeout/cancel says nothing about the candidate itself; stop
			// promoting while preserving the cached error so diagnoseCandidate
			// will not waste a second full timeout on the same binary. For a
			// non-explicit Cursor candidate that timed out while the enclosing
			// walk still has budget, keep checking later host binaries because
			// diagnose skips unverified Cursor timeouts.
			if ctx.Err() != nil || errors.Is(hostErr, context.Canceled) {
				return ordered
			}
			if errors.Is(hostErr, context.DeadlineExceeded) {
				if kind != "cursor" || cursorCandidateIsExplicit(ordered[i], options) {
					return ordered
				}
				continue
			}
			continue
		}
		if kind == "cursor" && !cursorExecutableIdentity(ordered[i], hostVer) {
			continue
		}
		if native.RequireVersion(kind, hostVer) != nil || native.VersionNewer(managedVer, hostVer) {
			managed := ordered[managedIdx]
			copy(ordered[i+1:managedIdx+1], ordered[i:managedIdx])
			ordered[i] = managed
		}
		return ordered
	}
	return ordered
}

// StripAvailableVersions returns a copy of observations with AvailableVersion
// cleared, along with whether any entry changed. Used before runner.welcome
// reveals service_features and when talking to an Agent Service that has not
// advertised runtime_available_version.
func StripAvailableVersions(observations []RuntimeDiagnostic) ([]RuntimeDiagnostic, bool) {
	changed := false
	for _, observation := range observations {
		if observation.AvailableVersion != "" {
			changed = true
			break
		}
	}
	if !changed {
		return observations, false
	}
	filtered := slices.Clone(observations)
	for i := range filtered {
		filtered[i].AvailableVersion = ""
	}
	return filtered, true
}

// StripRuntimeIdentityDiagnostics returns a copy of observations with
// AccountEmail, ExecutableOverride, and ExecutableOverrideSource cleared,
// along with whether any entry changed. Used before runner.welcome reveals
// service_features and when talking to an Agent Service that has not
// advertised runtime_identity_diagnostics.
func StripRuntimeIdentityDiagnostics(observations []RuntimeDiagnostic) ([]RuntimeDiagnostic, bool) {
	changed := false
	for _, observation := range observations {
		if observation.AccountEmail != "" || observation.ExecutableOverride != "" || observation.ExecutableOverrideSource != "" {
			changed = true
			break
		}
	}
	if !changed {
		return observations, false
	}
	filtered := slices.Clone(observations)
	for i := range filtered {
		filtered[i].AccountEmail = ""
		filtered[i].ExecutableOverride = ""
		filtered[i].ExecutableOverrideSource = ""
	}
	return filtered, true
}

// StripRuntimeHealth returns a copy of observations without health results for
// Agent Services that have not advertised runtime_health.
func StripRuntimeHealth(observations []RuntimeDiagnostic) ([]RuntimeDiagnostic, bool) {
	changed := false
	for _, observation := range observations {
		if observation.Health != nil {
			changed = true
			break
		}
	}
	if !changed {
		return observations, false
	}
	filtered := slices.Clone(observations)
	for i := range filtered {
		filtered[i].Health = nil
	}
	return filtered, true
}

// SanitizePublicAccountEmail validates and returns a strictly non-secret
// account email string suitable for logs and wire diagnostics, or "" when
// invalid or redacted.
func SanitizePublicAccountEmail(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || len(trimmed) > 254 {
		return ""
	}
	for _, r := range trimmed {
		if r < 0x20 || r == 0x7f || unicode.IsSpace(r) {
			return ""
		}
	}
	at := strings.IndexByte(trimmed, '@')
	if at <= 0 || at >= len(trimmed)-1 || strings.LastIndexByte(trimmed, '@') != at {
		return ""
	}
	redacted := redact.Text(trimmed)
	if redacted != trimmed || strings.Contains(redacted, "[REDACTED") {
		return ""
	}
	return trimmed
}

// SanitizeExecutableOverride returns a home-redacted, control-character-free,
// wire-bounded path for an explicit custom executable override.
func SanitizeExecutableOverride(path string, environment map[string]string) string {
	redacted := redactCandidatePath(path, environment)
	if redacted == "" {
		return ""
	}
	var cleaned strings.Builder
	cleaned.Grow(len(redacted))
	for _, r := range redacted {
		if r < 0x20 || r == 0x7f {
			continue
		}
		cleaned.WriteRune(r)
	}
	trimmed := strings.TrimSpace(cleaned.String())
	if trimmed == "" {
		return ""
	}
	return truncateRunes(trimmed, 240)
}

// NormalizeExecutableOverrideSource constrains override origin labels to the
// wire enum ("env" or "config").
func NormalizeExecutableOverrideSource(source string) string {
	switch strings.ToLower(strings.TrimSpace(source)) {
	case "env":
		return "env"
	case "config":
		return "config"
	default:
		return ""
	}
}

func configuredPathMatchesCandidate(configured string, candidate executableCandidate) bool {
	trimmed := strings.TrimSpace(configured)
	if trimmed == "" {
		return false
	}
	if candidateKey(trimmed) == candidateKey(candidate.entry) {
		return true
	}
	canonical, err := canonicalExecutable(trimmed)
	if err != nil {
		return false
	}
	return candidateKey(canonical) == candidateKey(candidate.canonical)
}

// candidateWalkStages is one candidate's worst case in stage budgets: two
// version attempts, the protocol phase, and the catalog phase.
const candidateWalkStages = 4

// cursorCandidateWalkStages leaves enough stages for a timed-out fallback
// candidate and a later Cursor CLI's version and protocol probes.
const cursorCandidateWalkStages = 6

func candidateWalkBudget(kind string, budget time.Duration) time.Duration {
	if kind == "cursor" {
		return cursorCandidateWalkStages * budget
	}
	return candidateWalkStages * budget
}

// diagnoseCandidate probes one executable. definitive reports a failure that
// rules this candidate out (execution error, unusable or too-old version,
// failed handshake), the only failures that let discovery try the next one.
func diagnoseCandidate(ctx context.Context, kind, protocol string, candidate executableCandidate, options DiscoveryOptions, budget time.Duration) (_ RuntimeDiagnostic, definitive bool) {
	observation := RuntimeDiagnostic{
		Type:           kind,
		Protocol:       protocol,
		CheckedAt:      time.Now().UTC(),
		Models:         []RuntimeModel{},
		EntryPath:      candidate.entry,
		ExecutablePath: candidate.canonical,
		ExecutionPath:  options.Environment["PATH"],
	}
	overrideSource := NormalizeExecutableOverrideSource(options.ConfiguredPathSources[kind])
	if candidate.source == "configured" || (overrideSource == "env" && configuredPathMatchesCandidate(options.ConfiguredPaths[kind], candidate)) {
		if sanitizedPath := SanitizeExecutableOverride(candidate.entry, options.Environment); sanitizedPath != "" {
			observation.ExecutableOverride = sanitizedPath
			if overrideSource != "" {
				observation.ExecutableOverrideSource = overrideSource
			} else {
				observation.ExecutableOverrideSource = "config"
			}
		}
	}
	observation.executable, _ = os.Stat(candidate.canonical)
	if kind == "antigravity" {
		if inspected := localworkspace.InspectAntigravityExecutable(candidate.canonical, observation.ExecutableOverride); inspected.RegularFile {
			observation.executable = inspected.Info
			observation.AntigravityExecFingerprint = inspected.Fingerprint
		}
	}
	reject := func(status, code, message string) RuntimeDiagnostic {
		observation.Status = status
		if status == "error" {
			observation.AvailableVersion = ""
		}
		observation.Error = &DiagnosticError{Code: code, Message: message}
		return observation
	}
	if kind == "cursor" && (cursorExecutablePathLooksForeign(candidate.entry) || cursorExecutablePathLooksForeign(candidate.canonical)) {
		if cursorCandidateIsExplicit(candidate, options) {
			return reject("incompatible", "RUNTIME_INCOMPATIBLE", "Configured Cursor executable is not a supported Cursor CLI binary"), true
		}
		return reject("not_installed", "RUNTIME_NON_CURSOR_SKIPPED", "Skipped a non-Cursor executable while searching for Cursor CLI"), true
	}
	version, versionErr := candidate.probedVersion, candidate.versionErr
	if !candidate.versionChecked {
		versionEnv := options.Environment
		if kind == "claude" {
			versionEnv = native.ClaudeEnvironment(options.Environment)
		}
		command := native.NewInvocation(candidate.canonical, nil).WithEnvironment(versionEnv)
		version, versionErr = discoverCandidateVersion(ctx, kind, candidate, options, command, budget)
	}
	if versionErr != nil {
		timedOutOrCanceled := ctx.Err() != nil || errors.Is(versionErr, context.DeadlineExceeded) || errors.Is(versionErr, context.Canceled)
		if kind == "cursor" {
			if cursorCandidateIsExplicit(candidate, options) {
				if timedOutOrCanceled {
					return reject("error", "RUNTIME_DIAGNOSTIC_FAILED", "Runtime version probe failed"), false
				}
				return reject("error", "RUNTIME_DIAGNOSTIC_FAILED", "Runtime version probe failed"), true
			}
			if !timedOutOrCanceled && isGenericCursorAgentName(candidate.entry) {
				return reject("not_installed", "RUNTIME_NON_CURSOR_SKIPPED", "Skipped a non-Cursor executable while searching for Cursor CLI"), true
			}
			interrupted := ctx.Err() != nil || errors.Is(versionErr, context.Canceled)
			return reject("error", "RUNTIME_DIAGNOSTIC_FAILED", "Runtime version probe failed"), !interrupted
		}
		return reject("error", "RUNTIME_DIAGNOSTIC_FAILED", "Runtime version probe failed"), !timedOutOrCanceled
	}
	observation.Version = version
	if kind == "cursor" && !cursorExecutableIdentity(candidate, version) {
		if cursorCandidateIsExplicit(candidate, options) {
			return reject("incompatible", "RUNTIME_INCOMPATIBLE", "Configured Cursor executable is not a supported Cursor CLI binary"), true
		}
		return reject("not_installed", "RUNTIME_NON_CURSOR_SKIPPED", "Skipped a non-Cursor executable while searching for Cursor CLI"), true
	}
	if kind != "pi" && candidate.source != "configured" {
		if pinned := strings.TrimSpace(options.PinnedVersions[kind]); pinned != "" && native.VersionNewer(pinned, version) {
			observation.AvailableVersion = pinned
		}
	}
	if err := native.RequireVersion(kind, version); err != nil {
		var old *native.VersionTooOldError
		if errors.As(err, &old) {
			return reject("incompatible", "RUNTIME_INCOMPATIBLE", err.Error()), true
		}
		return reject("error", "RUNTIME_DIAGNOSTIC_FAILED", "Runtime version could not be verified"), true
	}
	// A cold --version process may exhaust its attempt under startup load.
	// Protocol handshake and authentication each receive their own bounded
	// phase inside the enclosing candidate walk deadline so a slow handshake
	// does not starve the authentication probe.
	environment := options.Environment
	if kind == "codex" {
		// Discovery lists models, so its home reuses a Context's catalog
		// instead of fetching it on every refresh.
		prepCtx, prepCancel := context.WithTimeout(ctx, budget)
		prepared, release, err := localworkspace.CodexProbeEnvironment(prepCtx, environment, version, codexProbeModelsCache(options.RuntimeHomeRoot), options.TempBase)
		prepCancel()
		if err != nil {
			return reject("error", "RUNTIME_DIAGNOSTIC_FAILED", "Codex diagnostic home could not be prepared"), false
		}
		defer release()
		environment = prepared
	}
	outcome := probeRuntime(ctx, kind, candidate.canonical, environment, budget, probeOptions{
		runtimeHomeRoot:               options.RuntimeHomeRoot,
		tempBase:                      options.TempBase,
		runtimeVersion:                version,
		skipModelCatalog:              options.SkipModelCatalog,
		skipAntigravityContextWindows: options.SkipModelCatalog,
		antigravityCustomWrapper:      kind == "antigravity" && localworkspace.IsCustomAntigravityWrapperPath(candidate.canonical, observation.ExecutableOverride),
		attempt:                       options.AuthProbeAttempts[kind],
		defaultTimeout:                options.Timeout <= 0,
	})
	observation.Status = outcome.Status
	observation.authProbeFailed = outcome.protocolVerified && outcome.Status == "error" && isRuntimeDiagnosticErrorCode(outcome.Code)
	observation.authProbeTimedOut = outcome.Status == "error" && isRuntimeDiagnosticErrorCode(outcome.Code) && outcome.timedOut
	observation.authProbeFailureKind = outcome.failureKind
	if outcome.Status == "ready" {
		observation.applyReadyIdentity(outcome)
	} else {
		observation.applyNonReadyIdentity(outcome)
		observation.Error = &DiagnosticError{Code: outcome.Code, Message: outcome.Message}
	}
	// Catalogs use live protocol exchanges. Preserve a failed protocol/auth
	// probe instead of replacing it with a second failure from model discovery.
	// Logged-out Claude must not receive an initialize request.
	catalogAllowed := !options.SkipModelCatalog && (outcome.Status == "ready" || ((kind == "codex" || kind == "pi") && outcome.Status == "authentication_required"))
	if catalogAllowed {
		catalogCtx, stop := context.WithTimeout(ctx, budget)
		observation.Models, observation.ModelCatalogError = probedRuntimeModels(catalogCtx, kind, candidate.canonical, environment, outcome, options.TempBase)
		if observation.ModelCatalogError == "" {
			getModelLink := newGetModelLink(catalogCtx, kind, environment)
			for i := range observation.Models {
				link := getModelLink(observation.Models[i])
				observation.Models[i].Link, observation.Models[i].ContextWindow = link.link, link.window
			}
		}
		stop()
		if observation.ModelCatalogError != "" {
			observation.Models = []RuntimeModel{}
			observation.authProbeFailed = false
			return reject("error", "RUNTIME_DIAGNOSTIC_FAILED", observation.ModelCatalogError), false
		}
	}

	if kind == "cursor" && !outcome.protocolVerified && !cursorCandidateIsExplicit(candidate, options) && outcome.timedOut && ctx.Err() == nil {
		return observation, true
	}
	return observation, !outcome.protocolVerified && outcome.Status == "incompatible"
}

func redactCandidatePath(path string, environment map[string]string) string {
	cleaned := redact.Text(strings.TrimSpace(path))
	if cleaned == "" {
		return ""
	}
	env := platformEnvironment(environment)
	home := strings.TrimRight(env["HOME"], `/\`)
	if home == "" {
		if userHome, err := os.UserHomeDir(); err == nil {
			home = strings.TrimRight(userHome, `/\`)
		}
	}
	if home != "" && len(strings.FieldsFunc(home, func(r rune) bool { return r == '/' || r == '\\' })) >= 2 {
		matched := false
		if runtime.GOOS == "windows" {
			if len(cleaned) >= len(home) && strings.EqualFold(cleaned[:len(home)], home) {
				matched = len(cleaned) == len(home) || cleaned[len(home)] == '\\' || cleaned[len(home)] == '/'
			}
		} else if strings.HasPrefix(cleaned, home) {
			matched = len(cleaned) == len(home) || cleaned[len(home)] == '/'
		}
		if matched {
			cleaned = "~" + cleaned[len(home):]
		}
	}
	return cleaned
}

// discoverCandidateVersion probes one candidate's --version output. Non-explicit
// fallback `agent` entries for Cursor get a single bounded attempt so a hanging
// non-Cursor binary cannot consume two full budgets and starve a valid Cursor
// CLI later in PATH.
func discoverCandidateVersion(ctx context.Context, kind string, candidate executableCandidate, options DiscoveryOptions, command native.Invocation, budget time.Duration) (string, error) {
	if kind == "cursor" && !cursorCandidateIsExplicit(candidate, options) && isGenericCursorAgentName(candidate.entry) {
		probe, cancel := context.WithTimeout(ctx, budget)
		defer cancel()
		version, err := native.ProbeVersion(probe, command)
		if err == nil && probe.Err() != nil {
			return "", probe.Err()
		}
		return version, err
	}
	return discoverRuntimeVersion(ctx, command, budget)
}

// discoverRuntimeVersion retries a timed-out cold start once, after ProbeVersion
// has reaped its owned process tree. Each attempt has a fresh budget; the caller
// context bounds the entire discovery. Execution and cleanup errors are final.
func discoverRuntimeVersion(ctx context.Context, command native.Invocation, budget time.Duration) (string, error) {
	for attempt := 0; ; attempt++ {
		probe, cancel := context.WithTimeout(ctx, budget)
		version, err := native.ProbeVersion(probe, command)
		if err == nil && probe.Err() != nil {
			version, err = "", probe.Err()
		}
		cancel()
		if err == nil || attempt == 1 || ctx.Err() != nil || !versionProbeTimedOut(err) {
			return version, err
		}
	}
}

func versionProbeTimedOut(err error) bool {
	// Do not retry a timeout joined with a process-tree cleanup failure.
	// Unwrap follows ordinary error wrappers but stops at joined errors.
	for err != nil {
		if err == context.DeadlineExceeded { //nolint:errorlint // joined cleanup errors must not classify as a retryable timeout
			return true
		}
		err = errors.Unwrap(err)
	}
	return false
}

// probedRuntimeModels uses the catalog the probe already read, or discovers
// it.
func probedRuntimeModels(ctx context.Context, kind, executable string, environment map[string]string, outcome runtimeProbeOutcome, tempBase string) ([]RuntimeModel, string) {
	if outcome.catalog != nil {
		if kind == "antigravity" && len(outcome.catalog.Models) == 0 {
			return []RuntimeModel{}, "Antigravity returned no selectable models"
		}
		return catalogModels(*outcome.catalog, nil)
	}
	return discoverRuntimeModels(ctx, kind, executable, environment, tempBase)
}

func discoverRuntimeModels(ctx context.Context, kind, executable string, environment map[string]string, tempBase string) ([]RuntimeModel, string) {
	inv := native.NewInvocation(executable, nil).WithEnvironment(environment)
	if kind == "antigravity" {
		catalog, err := native.DiscoverAntigravityModels(ctx, inv, tempBase)
		if errors.Is(err, native.ErrAntigravityProbePrepare) {
			slog.Warn("runner.runtime_models.prepare_failed", "runtime_type", kind, "error", redact.Text(err.Error()))
			return []RuntimeModel{}, "Antigravity diagnostic environment could not be prepared"
		}
		return catalogModels(catalog, err)
	}
	if kind == "dsh" {
		return catalogModels(native.DiscoverDSHModels(ctx, inv, tempBase))
	}
	return catalogModels(native.DiscoverModels(ctx, kind, inv))
}

func catalogModels(catalog native.ModelList, err error) ([]RuntimeModel, string) {
	if err == nil {
		models := NormalizeRuntimeModels(catalog.Models)
		if len(models) > 0 || len(catalog.Models) == 0 {
			return models, ""
		}
		err = errors.New("Runtime model catalog has no usable entries")
	}
	return []RuntimeModel{}, boundedModelCatalogError(err)
}

// NormalizeRuntimeModels bounds a catalog after any routing prefixes have been applied.
func NormalizeRuntimeModels(catalog []native.ModelOption) []RuntimeModel {
	// Retain default entries before applying the 100-model wire limit so a
	// configured gateway or local default near the end of a large catalog is
	// not dropped before overlay shaping runs.
	ordered := make([]native.ModelOption, 0, len(catalog))
	for _, entry := range catalog {
		if entry.Default {
			ordered = append(ordered, entry)
		}
	}
	for _, entry := range catalog {
		if !entry.Default {
			ordered = append(ordered, entry)
		}
	}
	result := make([]RuntimeModel, 0, min(MaxRuntimeModels, len(ordered)))
	seen := make(map[string]bool)
	for _, entry := range ordered {
		id := strings.TrimSpace(entry.ID)
		if id == "" || len([]rune(id)) > MaxRuntimeModelTextRunes || seen[id] {
			continue
		}
		seen[id] = true
		label := strings.TrimSpace(entry.Label)
		if label == "" {
			label = id
		}
		model := RuntimeModel{ID: id, Label: ClipRuntimeModelLabel(label), AllowedReasoningEffort: []string{}, IsDefault: entry.Default, resolved: strings.TrimSpace(entry.Resolved)}
		if entry.ContextWindow > 0 && entry.ContextWindow <= maxModelContextWindow {
			model.ContextWindow = entry.ContextWindow
		}
		if entry.Effort != nil {
			for _, effort := range entry.Effort.Options {
				if ValidRuntimeReasoningEffort(effort.Value) && !slices.Contains(model.AllowedReasoningEffort, effort.Value) {
					model.AllowedReasoningEffort = append(model.AllowedReasoningEffort, effort.Value)
					if len(model.AllowedReasoningEffort) == MaxRuntimeModelReasoningEfforts {
						break
					}
				}
			}
			if slices.Contains(model.AllowedReasoningEffort, entry.Effort.Default) {
				model.DefaultReasoningEffort = entry.Effort.Default
			}
		}
		result = append(result, model)
		if len(result) == MaxRuntimeModels {
			break
		}
	}
	return result
}

// Bounds of a Runtime's model catalog: how many models it lists, how many
// reasoning efforts a model lists, and how many runes a model ID or label may have.
const (
	MaxRuntimeModels                = 100
	MaxRuntimeModelReasoningEfforts = 32
	MaxRuntimeModelTextRunes        = 160
)

// MaxRuntimeModelContextWindow is the largest context window a catalog
// reports, as the Runner Gateway schema bounds it.
const MaxRuntimeModelContextWindow = maxModelContextWindow

// MaxRuntimeModelConcurrency is the largest explicit or statically probed
// concurrency limit a catalog model reports, as the Runner Gateway schema
// bounds it.
const MaxRuntimeModelConcurrency = 32

// ValidRuntimeModel reports whether model has the shape NormalizeRuntimeModels
// gives every catalog entry, which the Runner Gateway schema accepts: an ID
// and a label within the bound, known and distinct reasoning efforts with
// the default among them, a context window within the bound, and a known
// link.
func ValidRuntimeModel(model RuntimeModel) bool {
	if strings.TrimSpace(model.ID) != model.ID || model.ID == "" || len([]rune(model.ID)) > MaxRuntimeModelTextRunes ||
		model.Label == "" || len([]rune(model.Label)) > MaxRuntimeModelTextRunes || model.AllowedReasoningEffort == nil ||
		len(model.AllowedReasoningEffort) > MaxRuntimeModelReasoningEfforts {
		return false
	}
	for index, effort := range model.AllowedReasoningEffort {
		if !ValidRuntimeReasoningEffort(effort) || slices.Contains(model.AllowedReasoningEffort[:index], effort) {
			return false
		}
	}
	if model.DefaultReasoningEffort != "" && !slices.Contains(model.AllowedReasoningEffort, model.DefaultReasoningEffort) {
		return false
	}
	if model.ContextWindow < 0 || model.ContextWindow > maxModelContextWindow {
		return false
	}
	if model.Concurrency < 0 || model.Concurrency > MaxRuntimeModelConcurrency {
		return false
	}
	return model.Link == "" || model.Link == linkAPI || model.Link == linkSubscription
}

// ClipRuntimeModelLabel cuts a model label to the catalog bound.
func ClipRuntimeModelLabel(label string) string {
	return truncateRunes(label, MaxRuntimeModelTextRunes)
}

// ValidRuntimeReasoningEffort reports whether value matches the wire
// reasoning-effort token grammar.
func ValidRuntimeReasoningEffort(value string) bool {
	return native.ValidEffortToken(value)
}

// LegacyRuntimeReasoningEffort reports whether value is one of the seven
// reasoning efforts accepted by Agent Services before dynamic_reasoning_efforts.
func LegacyRuntimeReasoningEffort(value string) bool {
	switch value {
	case "none", "low", "medium", "high", "xhigh", "max", "ultra":
		return true
	default:
		return false
	}
}

// FilterLegacyReasoningEfforts returns a copy of observations with any
// non-legacy reasoning efforts removed from each model's catalog, and reports
// whether anything was removed.
func FilterLegacyReasoningEfforts(observations []RuntimeDiagnostic) ([]RuntimeDiagnostic, bool) {
	changed := false
	filtered := make([]RuntimeDiagnostic, len(observations))
	for i, diagnostic := range observations {
		filtered[i] = diagnostic
		if diagnostic.Models == nil {
			continue
		}
		models := make([]RuntimeModel, len(diagnostic.Models))
		for j, model := range diagnostic.Models {
			models[j] = model
			if model.AllowedReasoningEffort != nil {
				kept := make([]string, 0, len(model.AllowedReasoningEffort))
				for _, effort := range model.AllowedReasoningEffort {
					if LegacyRuntimeReasoningEffort(effort) {
						kept = append(kept, effort)
					} else {
						changed = true
					}
				}
				models[j].AllowedReasoningEffort = kept
			}
			if model.DefaultReasoningEffort != "" && !LegacyRuntimeReasoningEffort(model.DefaultReasoningEffort) {
				models[j].DefaultReasoningEffort = ""
				changed = true
			}
		}
		filtered[i].Models = models
	}
	if !changed {
		return observations, false
	}
	return filtered, true
}

// StripRuntimeModelConcurrency returns a copy of observations with every
// model's explicit concurrency cleared to zero so older Agent Services that do
// not accept RuntimeModel.concurrency can decode the frame, and reports whether
// anything was stripped.
func StripRuntimeModelConcurrency(observations []RuntimeDiagnostic) ([]RuntimeDiagnostic, bool) {
	changed := false
	stripped := make([]RuntimeDiagnostic, len(observations))
	for i, diagnostic := range observations {
		stripped[i] = diagnostic
		if diagnostic.Models == nil {
			continue
		}
		models := make([]RuntimeModel, len(diagnostic.Models))
		for j, model := range diagnostic.Models {
			models[j] = model
			if model.Concurrency != 0 {
				models[j].Concurrency = 0
				changed = true
			}
		}
		stripped[i].Models = models
	}
	if !changed {
		return observations, false
	}
	return stripped, true
}
func truncateRunes(value string, limit int) string {
	characters := []rune(value)
	return string(characters[:min(len(characters), max(limit, 0))])
}
func boundedModelCatalogError(err error) string {
	if err == nil || strings.TrimSpace(err.Error()) == "" {
		return "Runtime model discovery failed"
	}
	return truncateRunes(redact.Text(strings.TrimSpace(err.Error())), 240)
}

func candidateKey(canonical string) string {
	cleaned := filepath.Clean(canonical)
	if runtime.GOOS == "windows" {
		return strings.ToLower(cleaned)
	}
	return cleaned
}

func stripWindowsExecutableExt(base string) string {
	lower := strings.ToLower(base)
	for _, ext := range []string{".exe", ".com", ".cmd", ".bat", ".ps1"} {
		if strings.HasSuffix(lower, ext) {
			return lower[:len(lower)-len(ext)]
		}
	}
	return lower
}

func isGenericCursorAgentName(entry string) bool {
	normalized := strings.ReplaceAll(strings.TrimSpace(entry), "\\", "/")
	if normalized == "" {
		return false
	}
	base := strings.TrimRight(normalized, "/")
	if base == "" {
		return false
	}
	if idx := strings.LastIndexByte(base, '/'); idx >= 0 {
		base = base[idx+1:]
	}
	return stripWindowsExecutableExt(base) == "agent"
}

func isUserHomeSegment(parts []string, index int) bool {
	if index <= 0 || index >= len(parts)-1 {
		return false
	}
	parent := parts[index-1]
	if parent != "users" && parent != "home" {
		return false
	}
	if index >= 2 && (parts[index-2] == "users" || parts[index-2] == "home") {
		return false
	}
	return true
}

func cursorPathIdentifiesCursor(path string) bool {
	normalized := strings.ToLower(strings.ReplaceAll(strings.TrimSpace(path), "\\", "/"))
	if normalized == "" {
		return false
	}
	parts := strings.FieldsFunc(normalized, func(r rune) bool { return r == '/' })
	for i, part := range parts {
		// Never treat an OS user-home directory segment (/Users/<user>/...,
		// /home/<user>/..., C:\Users\<user>\...) as Cursor installation evidence.
		if isUserHomeSegment(parts, i) {
			continue
		}
		stem := stripWindowsExecutableExt(part)
		if stem == "cursor" || stem == ".cursor" || stem == "cursor.app" ||
			strings.HasPrefix(stem, "cursor-agent") || strings.HasPrefix(stem, "cursor-cli") {
			return true
		}
	}
	return false
}

func cursorAgentEntryEligible(entry, canonical string) bool {
	if cursorExecutablePathLooksForeign(entry) || cursorExecutablePathLooksForeign(canonical) {
		return false
	}
	return cursorPathIdentifiesCursor(entry) || cursorPathIdentifiesCursor(canonical)
}

func cursorExecutablePathLooksForeign(path string) bool {
	normalized := strings.ToLower(strings.ReplaceAll(strings.TrimSpace(path), "\\", "/"))
	if normalized == "" {
		return false
	}
	parts := strings.FieldsFunc(normalized, func(r rune) bool { return r == '/' })
	if len(parts) == 0 {
		return false
	}
	baseStem := stripWindowsExecutableExt(parts[len(parts)-1])
	if baseStem == "grok" || strings.HasPrefix(baseStem, "grok-") || baseStem == "agent-host" || strings.HasPrefix(baseStem, "agent-host-") {
		return true
	}
	for i, part := range parts[:len(parts)-1] {
		if part == ".grok" {
			return true
		}
		// A username such as /Users/agent-host-ci is not an installation marker.
		if isUserHomeSegment(parts, i) {
			continue
		}
		if part == "agent-host" || strings.HasPrefix(part, "agent-host-") || strings.HasPrefix(part, "grok-") {
			return true
		}
	}
	return false
}

func cursorCandidateIsExplicit(candidate executableCandidate, options DiscoveryOptions) bool {
	if candidate.source == "configured" {
		return true
	}
	override := strings.TrimSpace(options.ConfiguredPaths["cursor"])
	return override != "" && configuredPathMatchesCandidate(override, candidate)
}

// cursorExecutableIdentity accepts every version shape currently emitted by
// Cursor CLI, including bare calendar versions and cursor-agent-prefixed
// versions. A version from a clearly foreign banner is rejected before the
// generic minimum-version check so an incompatible Grok shim cannot masquerade
// as an outdated Cursor installation.
func cursorExecutableIdentity(candidate executableCandidate, version string) bool {
	if cursorExecutablePathLooksForeign(candidate.entry) || cursorExecutablePathLooksForeign(candidate.canonical) {
		return false
	}
	trimmed := strings.TrimSpace(version)
	if trimmed == "" {
		return false
	}
	lower := strings.ToLower(trimmed)
	for _, prefix := range []string{"grok ", "grok-cli", "xai grok", "agent-host ", "claude ", "gemini ", "opencode ", "hermes "} {
		if strings.HasPrefix(lower, prefix) {
			return false
		}
	}
	if strings.Contains(lower, "cursor") {
		return true
	}
	fields := strings.Fields(trimmed)
	if len(fields) == 0 {
		return false
	}
	versionToken := strings.TrimPrefix(fields[0], "v")
	versionPart := versionToken
	if cut := strings.IndexAny(versionPart, "-+"); cut >= 0 {
		versionPart = versionPart[:cut]
	}
	parts := strings.Split(versionPart, ".")
	if len(parts) != 3 {
		return false
	}
	for _, part := range parts {
		if part == "" {
			return false
		}
		for _, r := range part {
			if r < '0' || r > '9' {
				return false
			}
		}
	}
	// Bare numeric output is the format used by Cursor's calendar releases.
	// A generic `agent` entry (including Windows executable extensions) is
	// accepted only when its entry or resolved install path identifies Cursor.
	if isGenericCursorAgentName(candidate.entry) {
		return cursorPathIdentifiesCursor(candidate.entry) || cursorPathIdentifiesCursor(candidate.canonical)
	}
	return true
}

func resolveExecutableCandidates(_ context.Context, kind, name string, options DiscoveryOptions) []executableCandidate {
	seen := make(map[string]struct{})
	var candidates []executableCandidate
	hostSearchCount := 0
	add := func(entry, source string, explicit bool) {
		if entry == "" {
			return
		}
		isHostSearch := !explicit && (source == "path" || source == "app_bundle")
		if isHostSearch && hostSearchCount >= maxRuntimeDiscoveryCandidates {
			return
		}
		canonical, err := canonicalExecutable(entry)
		if err != nil {
			return
		}
		if kind == "cursor" && !explicit {
			if cursorExecutablePathLooksForeign(entry) || cursorExecutablePathLooksForeign(canonical) {
				return
			}
			if isGenericCursorAgentName(entry) && !cursorAgentEntryEligible(entry, canonical) {
				return
			}
		}
		key := candidateKey(canonical)
		if _, ok := seen[key]; ok {
			return
		}
		seen[key] = struct{}{}
		if isHostSearch {
			hostSearchCount++
		}
		candidates = append(candidates, executableCandidate{
			entry:     entry,
			canonical: canonical,
			source:    source,
		})
	}
	// Pi is strictly Linger-managed (bundled or harness .runtime) for local
	// models and BYOK; never discover user-installed Pi binaries from PATH.
	if kind == "pi" {
		if selected := options.ConfiguredPaths[kind]; selected != "" {
			add(selected, "configured", true)
			if options.ManagedPaths[kind] == "" && options.BundledPaths[kind] == "" {
				return candidates
			}
		}
		add(options.ManagedPaths[kind], "managed", false)
		add(options.BundledPaths[kind], "bundled", false)
		return candidates
	}
	env := platformEnvironment(options.Environment)
	pathValue, hasPath := env["PATH"]
	if (kind != "cursor" && pathValue == "") || (kind == "cursor" && !hasPath) {
		pathValue = os.Getenv("PATH")
	}
	pathCandidates := executableCandidates(name, pathValue, env)
	for _, definition := range runtimeDefinitions {
		if definition.Type == kind {
			for _, fallback := range definition.FallbackCommands {
				pathCandidates = append(pathCandidates, executableCandidates(fallback, pathValue, env)...)
			}
			break
		}
	}
	var appBundleCandidates []string
	switch runtime.GOOS {
	case "darwin":
		appBundleCandidates = resolveMacApplicationBundleCandidates(kind, env["HOME"])
	case "windows":
		appBundleCandidates = resolveWindowsDesktopCLICandidatesWithEnv(kind, env)
	}
	if kind == "dsh" {
		// Align with Orca's multi-path precedence on macOS/Windows: check
		// DeepSeek Harness Desktop bundled CLI before generic PATH entries.
		if selected := options.ConfiguredPaths[kind]; selected != "" {
			source := configuredCandidateSource(selected, pathCandidates, appBundleCandidates)
			add(selected, source, true)
			if source == "configured" && options.ManagedPaths[kind] == "" && options.BundledPaths[kind] == "" {
				return candidates
			}
		}
		for _, candidate := range appBundleCandidates {
			add(candidate, "app_bundle", false)
		}
		for _, candidate := range pathCandidates {
			add(candidate, "path", false)
		}
		add(options.ManagedPaths[kind], "managed", false)
		add(options.BundledPaths[kind], "bundled", false)
		return candidates
	}
	if selected := options.ConfiguredPaths[kind]; selected != "" {
		source := configuredCandidateSource(selected, pathCandidates, appBundleCandidates)
		if kind == "cursor" {
			source = "configured"
		}
		add(selected, source, true)
		if source == "configured" && options.ManagedPaths[kind] == "" && options.BundledPaths[kind] == "" {
			// An explicit configured path outside host PATH/app bundles without
			// managed or bundled fallbacks stays exclusive so discovery does not
			// silently switch to PATH.
			return candidates
		}
	}
	for _, candidate := range pathCandidates {
		add(candidate, "path", false)
	}
	for _, candidate := range appBundleCandidates {
		add(candidate, "app_bundle", false)
	}
	add(options.ManagedPaths[kind], "managed", false)
	add(options.BundledPaths[kind], "bundled", false)
	return candidates
}

// configuredCandidateSource classifies a ConfiguredPaths entry as "path" or
// "app_bundle" when it resolves to the same binary already discovered on the
// host PATH or desktop app bundle (for example a host binary persisted into
// computer.json during Desktop First-Run Setup). Only paths outside those
// standard host locations remain "configured", preserving explicit overrides
// while letting host-PATH installs surface AvailableVersion and adopt newer
// ManagedPaths updates.
func configuredCandidateSource(selected string, pathCandidates, appBundleCandidates []string) string {
	canonicalSelected, err := canonicalExecutable(selected)
	if err != nil {
		return "configured"
	}
	selectedKey := candidateKey(canonicalSelected)
	for _, candidate := range pathCandidates {
		if canonical, candErr := canonicalExecutable(candidate); candErr == nil && candidateKey(canonical) == selectedKey {
			return "path"
		}
	}
	for _, candidate := range appBundleCandidates {
		if canonical, candErr := canonicalExecutable(candidate); candErr == nil && candidateKey(canonical) == selectedKey {
			return "app_bundle"
		}
	}
	return "configured"
}

// Windows Claude Desktop stores versioned Claude Code binaries under
// %APPDATA%\Claude\claude-code\<version>\claude.exe (or nested under a hash dir).
// DeepSeek Harness Desktop ships its CLI under %LOCALAPPDATA%\Programs\DeepSeek Harness\resources\runtime\cli\bin
// and %ProgramFiles%\DeepSeek Harness\resources\runtime\cli\bin.
func resolveWindowsDesktopCLICandidates(kind, appData string) []string {
	if kind != "claude" || strings.TrimSpace(appData) == "" {
		return nil
	}
	return resolveClaudeDesktopManagedCLICandidatesAt(filepath.Join(appData, "Claude", "claude-code"), "claude.exe")
}

func resolveWindowsDesktopCLICandidatesWithEnv(kind string, env map[string]string) []string {
	if kind == "dsh" {
		var found []string
		for _, candidate := range native.DSHAppBundleCandidates("windows", "", env["HOME"], env) {
			if _, err := canonicalExecutable(candidate); err == nil {
				found = append(found, candidate)
			}
		}
		return found
	}
	return resolveWindowsDesktopCLICandidates(kind, env["APPDATA"])
}

// macOS desktop apps ship their CLI inside the app bundle or Application Support,
// outside PATH.
var macApplicationRelativePaths = map[string][][]string{
	"codex": {
		{"Applications", "Codex.app", "Contents", "Resources", "codex"},
		{"Applications", "Codex.app", "Contents", "Resources", "codex-cli", "bin", "codex"},
		{"Applications", "ChatGPT.app", "Contents", "Resources", "codex-cli", "bin", "codex"},
	},
	"claude": {
		{"Applications", "Claude.app", "Contents", "Resources", "claude"},
	},
	"dsh": {
		{"Applications", "DeepSeek Harness.app", "Contents", "Resources", "runtime", "cli", "bin", "dsh"},
	},
}

var macApplicationSystemRoot = "/"

func resolveMacApplicationBundleCandidates(kind, home string) []string {
	return resolveMacApplicationBundleCandidatesIn(kind, macApplicationSystemRoot, home)
}

func resolveMacApplicationBundleCandidatesIn(kind, systemRoot, home string) []string {
	var found []string
	if paths := macApplicationRelativePaths[kind]; len(paths) > 0 {
		parents := []string{systemRoot}
		if strings.TrimSpace(home) != "" {
			parents = append(parents, home)
		}
		for _, parts := range paths {
			for _, parent := range parents {
				candidate := filepath.Join(append([]string{parent}, parts...)...)
				if _, err := canonicalExecutable(candidate); err == nil {
					found = append(found, candidate)
				}
			}
		}
	}
	if kind == "claude" && strings.TrimSpace(home) != "" {
		found = append(found, resolveClaudeDesktopManagedCLICandidatesAt(
			filepath.Join(home, "Library", "Application Support", "Claude", "claude-code"),
			"claude",
		)...)
	}
	if kind == "dsh" {
		for _, candidate := range native.DSHAppBundleCandidates("darwin", systemRoot, home, nil) {
			if _, err := canonicalExecutable(candidate); err == nil && !slices.Contains(found, candidate) {
				found = append(found, candidate)
			}
		}
	}
	return found
}

// Claude Desktop downloads versioned Claude Code bundles into
// ~/Library/Application Support/Claude/claude-code/<version>/<hash>/claude.app/Contents/MacOS/claude
// (or <version>/claude on earlier releases, and %APPDATA%\Claude\claude-code\<version>\claude.exe
// on Windows). Pick the highest semver first.
func resolveClaudeDesktopManagedCLICandidatesAt(root, binaryName string) []string {
	entries, err := os.ReadDir(root)
	if err != nil {
		return nil
	}
	versions := make([]string, 0, len(entries))
	for _, entry := range entries {
		if entry.IsDir() {
			versions = append(versions, entry.Name())
		}
	}
	slices.SortFunc(versions, func(a, b string) int {
		return compareNumericVersions(b, a)
	})
	var found []string
	for _, version := range versions {
		versionDir := filepath.Join(root, version)
		direct := filepath.Join(versionDir, binaryName)
		if _, err := canonicalExecutable(direct); err == nil {
			found = append(found, direct)
		}
		children, err := os.ReadDir(versionDir)
		if err != nil {
			continue
		}
		// Prefer verified sub-bundles when more than one hash folder exists.
		var verified, unverified []string
		for _, child := range children {
			if !child.IsDir() {
				continue
			}
			hashDir := filepath.Join(versionDir, child.Name())
			candidates := []string{
				filepath.Join(hashDir, "claude.app", "Contents", "MacOS", binaryName),
				filepath.Join(hashDir, binaryName),
			}
			for _, candidate := range candidates {
				if _, err := canonicalExecutable(candidate); err != nil {
					continue
				}
				if _, err := os.Stat(filepath.Join(hashDir, ".verified")); err == nil {
					verified = append(verified, candidate)
				} else {
					unverified = append(unverified, candidate)
				}
			}
		}
		found = append(found, verified...)
		found = append(found, unverified...)
	}
	return found
}

func compareNumericVersions(a, b string) int {
	pa := strings.Split(a, ".")
	pb := strings.Split(b, ".")
	limit := max(len(pa), len(pb))
	for i := 0; i < limit; i++ {
		var sa, sb string
		if i < len(pa) {
			sa = pa[i]
		}
		if i < len(pb) {
			sb = pb[i]
		}
		na, errA := strconv.Atoi(sa)
		nb, errB := strconv.Atoi(sb)
		if errA == nil && errB == nil {
			if na != nb {
				if na < nb {
					return -1
				}
				return 1
			}
			continue
		}
		if cmp := strings.Compare(sa, sb); cmp != 0 {
			return cmp
		}
	}
	return 0
}

// GatewayDiagnostics drops optional ACP runtime diagnostics when their CLI is
// not installed. An Agent Service released before a newer ACP runtime existed
// rejects a runner.hello that names it, so a Computer without those CLIs stays
// able to connect. The control API keeps the full list.
func GatewayDiagnostics(observations []RuntimeDiagnostic) []RuntimeDiagnostic {
	kept := slices.DeleteFunc(slices.Clone(observations), func(observation RuntimeDiagnostic) bool {
		if observation.Status != "not_installed" {
			return false
		}
		return observation.Type == "antigravity" || native.IsBYORACPRuntime(observation.Type)
	})
	// The hello requires at least one diagnostic.
	if len(kept) == 0 {
		return observations
	}
	return kept
}

func canonicalExecutable(path string) (string, error) {
	if !filepath.IsAbs(path) {
		return "", os.ErrNotExist
	}
	resolved, err := resolveFinalPath(path)
	if err != nil {
		return "", err
	}
	info, err := os.Stat(resolved)
	if err != nil {
		return "", err
	}
	if !executableMode(info.Mode()) {
		return "", os.ErrNotExist
	}
	return resolved, nil
}

var (
	// ErrRuntimeExecutableUnavailable means the entry no longer resolves to a usable executable.
	ErrRuntimeExecutableUnavailable = errors.New("Runtime executable entry is unavailable; waiting for full Runtime discovery")
	// ErrRuntimeExecutableChanged means discovery must validate a different canonical target.
	ErrRuntimeExecutableChanged = errors.New("Runtime executable entry changed; waiting for full Runtime discovery")
)

func executableMode(mode os.FileMode) bool {
	if runtime.GOOS == "windows" {
		// Windows Store / MSIX App Execution Aliases report ModeIrregular.
		return !mode.IsDir() && (mode.IsRegular() || mode&os.ModeIrregular != 0)
	}
	return mode.IsRegular() && mode.Perm()&0o111 != 0
}

// ResolvePluginExecutable resolves a trusted local plugin command (either an
// absolute path or a bare command name on PATH) to its entry path, canonical
// executable path, and file modification timestamp.
func ResolvePluginExecutable(command string, environment map[string]string) (entryPath, canonicalPath string, modUnixNs int64) {
	trimmed := strings.TrimSpace(command)
	if trimmed == "" {
		return "", "", 0
	}
	var candidates []string
	if filepath.IsAbs(trimmed) {
		candidates = []string{trimmed}
	} else {
		env := platformEnvironment(environment)
		pathValue := env["PATH"]
		if pathValue == "" {
			pathValue = os.Getenv("PATH")
		}
		candidates = executableCandidates(trimmed, pathValue, env)
	}
	for _, entry := range candidates {
		canonical, err := canonicalExecutable(entry)
		if err != nil {
			continue
		}
		info, statErr := os.Stat(canonical)
		if statErr != nil {
			continue
		}
		return entry, canonical, info.ModTime().UnixNano()
	}
	return "", "", 0
}

func ValidateRuntimeExecutable(entry, expected string) error {
	resolved, err := canonicalExecutable(entry)
	if err != nil {
		return ErrRuntimeExecutableUnavailable
	}
	if resolved != expected {
		return ErrRuntimeExecutableChanged
	}
	return nil
}
func environmentList(environment map[string]string) []string {
	entries := make([]string, 0, len(environment))
	for key, value := range environment {
		entries = append(entries, key+"="+value)
	}
	slices.Sort(entries)
	return entries
}
func DiagnosticsJSON(observations []RuntimeDiagnostic) (json.RawMessage, error) {
	wire := slices.Clone(observations)
	for i := range wire {
		line, _, _ := strings.Cut(strings.TrimSpace(wire[i].Version), "\n")
		line, _, _ = strings.Cut(line, "\r")
		wire[i].Version = truncateRunes(redact.Text(strings.TrimSpace(line)), 120)
		wire[i].AccountEmail = SanitizePublicAccountEmail(wire[i].AccountEmail)
		wire[i].ExecutableOverride = SanitizeExecutableOverride(wire[i].ExecutableOverride, nil)
		wire[i].ExecutableOverrideSource = NormalizeExecutableOverrideSource(wire[i].ExecutableOverrideSource)
		if wire[i].ExecutableOverride == "" {
			wire[i].ExecutableOverrideSource = ""
		}
		wire[i].AvailableCommands = native.SanitizeRuntimeCommands(wire[i].AvailableCommands, redact.Text)
	}
	return json.Marshal(wire)
}

// codexProbeModelsCache is the peers a diagnostic home seeds its models cache
// from: the Context homes under runtimeHomeRoot and the source home.
func codexProbeModelsCache(runtimeHomeRoot string) *localworkspace.CodexModelsCachePeers {
	peers := &localworkspace.CodexModelsCachePeers{}
	if runtimeHomeRoot != "" {
		peers.Roots = []string{localworkspace.CodexRuntimeHomesDir(runtimeHomeRoot)}
	}
	return peers
}
