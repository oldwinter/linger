package native

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"maps"
	"net"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/redact"
	localworkspace "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
	"github.com/simplexai-labs/linger/secguard-go/airgap"
)

const (
	maxAntigravityContextWindow            = 100_000_000
	defaultAntigravityProbeCatalogWait     = 1200 * time.Millisecond
	defaultAntigravityProbeCatalogRetry    = 4800 * time.Millisecond
	antigravityACPLogTailBytes             = 64 * 1024
	antigravityCatalogFailureSummaryMaxLen = 200
)

var (
	antigravityProbeUsageWait             = 250 * time.Millisecond
	antigravityProbeUsageSettle           = 40 * time.Millisecond
	antigravityProbeCatalogWait           = defaultAntigravityProbeCatalogWait
	antigravityProbeCatalogRetryWait      = defaultAntigravityProbeCatalogRetry
	antigravityProbeCatalogDynamicMaxWait = 10 * time.Second
	antigravityProxyFallbackMinRemaining  = 10 * time.Second
	antigravityLoopbackDialTimeout        = 150 * time.Millisecond
	antigravityLoopbackDialContext        = func(ctx context.Context, network, address string) (net.Conn, error) {
		dialer := net.Dialer{Timeout: antigravityLoopbackDialTimeout}
		return dialer.DialContext(ctx, network, address)
	}
)

// AntigravityCatalogFailureKind classifies why an authenticated `agy acp`
// session/new returned zero selectable models based on sanitized acp.log and
// stderr forensics.
type AntigravityCatalogFailureKind string

// Classified failure kinds produced by empty-catalog Antigravity forensics.
const (
	CatalogFailureNone                  AntigravityCatalogFailureKind = ""
	CatalogFailureProxyRefused          AntigravityCatalogFailureKind = "proxy_refused"
	CatalogFailureProxyError            AntigravityCatalogFailureKind = "proxy_error"
	CatalogFailureUpstreamNetwork       AntigravityCatalogFailureKind = "upstream_network"
	CatalogFailureUpstreamQuotaOrServer AntigravityCatalogFailureKind = "upstream_quota_or_server"
	CatalogFailureWaitTimeout           AntigravityCatalogFailureKind = "wait_timeout"
	CatalogFailureEmptyResponse         AntigravityCatalogFailureKind = "empty_response"
)

// AntigravityCatalogFailure records the classified cause and redacted
// single-line summary for an empty-catalog Antigravity probe.
type AntigravityCatalogFailure struct {
	Kind    AntigravityCatalogFailureKind
	Summary string
}

// OverrideAntigravityProbeTimingsForTest overrides the Antigravity probe
// catalog and usage wait durations and returns a restore callback.
func OverrideAntigravityProbeTimingsForTest(catalogWait, catalogRetryWait, usageWait, usageSettle time.Duration) func() {
	prevCatalog, prevRetry, prevUsage, prevSettle := antigravityProbeCatalogWait, antigravityProbeCatalogRetryWait, antigravityProbeUsageWait, antigravityProbeUsageSettle
	if catalogWait > 0 {
		antigravityProbeCatalogWait = catalogWait
	}
	if catalogRetryWait > 0 {
		antigravityProbeCatalogRetryWait = catalogRetryWait
	}
	if usageWait > 0 {
		antigravityProbeUsageWait = usageWait
	}
	if usageSettle > 0 {
		antigravityProbeUsageSettle = usageSettle
	}
	return func() {
		antigravityProbeCatalogWait = prevCatalog
		antigravityProbeCatalogRetryWait = prevRetry
		antigravityProbeUsageWait = prevUsage
		antigravityProbeUsageSettle = prevSettle
	}
}

// ErrAntigravityProbePrepare marks failures preparing the isolated local
// temporary environment for an Antigravity probe before launching `agy acp`.
var ErrAntigravityProbePrepare = errors.New("Antigravity diagnostic environment could not be prepared")

func wrapAntigravityProbePrepareError(err error) error {
	return fmt.Errorf("%w: %w", ErrAntigravityProbePrepare, err)
}

// AntigravityProbe reports authentication, model availability, and the
// non-secret active account email plus local-only effective account key hash
// and login source when observable. An explicit login requirement
// remains authoritative even when process cleanup fails.
type AntigravityProbe struct {
	// Stage identifies the last probe step for local failure diagnostics.
	Stage                       string
	AuthenticationRequired      bool
	Models                      ModelList
	AvailableCommands           []RuntimeCommand
	AccountEmail                string
	AccountIdentityKnown        bool                                            `json:"-"`
	AccountIdentityInconclusive bool                                            `json:"-"`
	AccountKeyHash              string                                          `json:"-"`
	LoginSource                 localworkspace.AntigravityCredentialStorageMode `json:"-"`
	FileLogin                   localworkspace.AntigravityFileLogin             `json:"-"`
	FileRetry                   bool                                            `json:"-"`
	CatalogFailure              *AntigravityCatalogFailure                      `json:"-"`
}

// PrepareAntigravityProtocolProbe creates an empty isolated Gemini directory
// and ACP log path for `agy acp` protocol handshakes without copying any user
// credentials or settings.
func PrepareAntigravityProtocolProbe(tempBase string) ([]string, func(), error) {
	args, _, _, _, release, err := prepareAntigravityProbeWithAppData(tempBase)
	return args, release, err
}

func antigravityBackgroundSeed(ctx context.Context, env map[string]string, fileWrapper, apiKeyFallback bool, login localworkspace.AntigravityFileLogin) *localworkspace.AntigravityRuntimeHomeOptions {
	if apiKeyFallback || fileWrapper && login.Independent {
		return &localworkspace.AntigravityRuntimeHomeOptions{UseHostKeychain: true}
	}
	_, state, active := localworkspace.ReadAntigravityHostActivePublicIdentityStateContext(ctx, env)
	if localworkspace.AntigravityHostLoginSource(state, active) == "" {
		if login.Wrapper && !fileWrapper {
			login.AccountKeyHash = ""
		}
		return &localworkspace.AntigravityRuntimeHomeOptions{PreserveLogin: true, ExpectedAccountKeyHash: login.AccountKeyHash}
	}
	return &localworkspace.AntigravityRuntimeHomeOptions{UseHostKeychain: login.UseKeychain(active, fileWrapper)}
}

func prepareAntigravityIsolatedDir(baseDir string, env map[string]string, seed *localworkspace.AntigravityRuntimeHomeOptions) (string, string, error) {
	geminiDir := localworkspace.AntigravityGeminiDir(baseDir)
	appDataDir := localworkspace.AntigravityAppDataDir(baseDir)
	for _, dir := range []string{baseDir, geminiDir, appDataDir} {
		if err := privatefs.EnsureDir(dir); err != nil {
			return "", "", err
		}
	}
	if seed != nil {
		if err := localworkspace.SeedAntigravityAppDataDirWithOptions(appDataDir, env, *seed); err != nil {
			return "", "", err
		}
	}
	return geminiDir, localworkspace.AntigravityACPLogPath(baseDir), nil
}

func prepareAntigravityProbeWithAppData(tempBase string) ([]string, string, string, string, func(), error) {
	root, removeRoot, err := localworkspace.PrivateTempRoot(tempBase, "linger-antigravity-probe-")
	if err != nil {
		return nil, "", "", "", nil, wrapAntigravityProbePrepareError(err)
	}
	release := func() { _ = removeRoot() }
	geminiDir, logFile, err := prepareAntigravityIsolatedDir(root, nil, nil)
	if err != nil {
		release()
		return nil, "", "", "", nil, wrapAntigravityProbePrepareError(err)
	}
	workDir := filepath.Join(root, "workspace")
	if err := privatefs.EnsureDir(workDir); err != nil {
		release()
		return nil, "", "", "", nil, wrapAntigravityProbePrepareError(err)
	}
	args := []string{"--gemini-dir", geminiDir, "--log-file", logFile}
	return args, workDir, localworkspace.AntigravityAppDataDir(root), logFile, release, nil
}

// AntigravityProbeOptions controls how ProbeAntigravityWithOptions probes
// `agy acp`.
type AntigravityProbeOptions struct {
	// TempBase holds per-probe temporary directories inside the Daemon's
	// private state directory; empty falls back to the hardened OS temp dir.
	TempBase string
	// SkipModelCatalog stops after the first authenticated session/new.
	SkipModelCatalog bool
	// SkipContextWindows lets steady-state authentication refreshes carry
	// previously resolved windows forward.
	SkipContextWindows bool
	// CustomWrapper signals that the probe invoked a custom wrapper
	// (for example an account-locking wrapper) rather than the official `agy`
	// binary.
	CustomWrapper bool
}

// ProbeAntigravity opens an empty ACP session inside a temporary isolated
// Gemini directory and removes that directory after `agy acp` exits, so
// probing never persists 0-step conversations or ACP logs under the user's
// ~/.gemini/antigravity-cli store. When tempBase is non-empty, it allocates a
// lock-tracked private directory via localworkspace.PrivateTempRoot under
// tempBase; when empty, it falls back to the hardened OS temporary directory.
// Preparation failures wrap ErrAntigravityProbePrepare. HOME/USERPROFILE stays
// unchanged so OS keyring auth and GEMINI_API_KEY continue working alongside
// the copied file-based OAuth token and settings.
func ProbeAntigravity(ctx context.Context, inv Invocation, tempBase string) (AntigravityProbe, error) {
	return ProbeAntigravityWithOptions(ctx, inv, AntigravityProbeOptions{
		TempBase:      tempBase,
		CustomWrapper: localworkspace.IsCustomAntigravityWrapperPath(inv.Program, ""),
	})
}

// ProbeAntigravityWithOptions is ProbeAntigravity with explicit probe options.
func ProbeAntigravityWithOptions(ctx context.Context, inv Invocation, opts AntigravityProbeOptions) (AntigravityProbe, error) {
	result := AntigravityProbe{Stage: "prepare"}
	if err := ctx.Err(); err != nil {
		return result, err
	}
	if airgap.Enabled() {
		return result, airgap.NewCloudModelBlockedError(
			"Air-Gapped Mode is active: Antigravity cloud probe is blocked.",
		)
	}
	env := invocationEnvironment(inv)
	sourceDir := localworkspace.AntigravityUserAppDataDir(env)
	if sourceDir == "" {
		return result, errors.New("Antigravity probe requires HOME")
	}
	// A script can simply forward to agy. First ask for an empty session
	// without exposing a stale file login to a Keychain-capable process.
	identity, state, keychain := localworkspace.ReadAntigravityHostActivePublicIdentityStateContext(ctx, env)
	source := localworkspace.AntigravityHostLoginSource(state, keychain)
	if source == "" {
		// The initial session, catalog retry and context-window sessions
		// must all remain inconclusive rather than selecting another login.
		for name := range env {
			if slices.Contains(antigravityAPIKeyEnv, strings.ToUpper(name)) {
				delete(env, name)
			}
		}
		inv = inv.WithEnvironment(env)
	}
	tryFile := false
	preferFile := func() bool {
		tryFile = keychain && opts.CustomWrapper && localworkspace.ReadAntigravityAppDataTokenState(sourceDir).Exists
		return tryFile
	}
	effectiveSource := source
	result, err := probeAntigravityLogin(ctx, inv, opts, env, identity, state, effectiveSource, preferFile)
	if tryFile {
		if pending := errors.Join(err, ctx.Err()); pending != nil {
			return result.pendingFileChallenge(pending)
		}
		if airgap.Enabled() {
			return result, airgap.NewCloudModelBlockedError(
				"Air-Gapped Mode is active: Antigravity cloud probe is blocked.",
			)
		}
		// Only an explicit ACP authentication challenge warrants a second
		// empty session in a fresh file-backed home. Never retry a prompt.
		effectiveSource = localworkspace.AntigravityStorageFileStore
		result, err = probeAntigravityLogin(ctx, inv, opts, env, identity, state, effectiveSource, nil)
		result.FileRetry = result.LoginSource == localworkspace.AntigravityStorageAPIKey
	}
	// Single immediate direct-connect self-heal retry when a dead loopback
	// proxy caused agy acp to return an empty model catalog. Never run while
	// Air-Gapped Mode is active (including if airgap was enabled mid-probe).
	if err == nil && !airgap.Enabled() && !result.AuthenticationRequired && !opts.SkipModelCatalog &&
		len(result.Models.Models) == 0 &&
		result.CatalogFailure != nil && result.CatalogFailure.Kind == CatalogFailureProxyRefused &&
		envHasLoopbackProxy(env) && antigravityHasRemainingBudget(ctx, antigravityProxyFallbackMinRemaining) {
		cleanEnv := stripLoopbackProxyEnv(ctx, env, result.CatalogFailure.Summary)
		if len(cleanEnv) < len(env) && !airgap.Enabled() {
			cleanInv := inv.WithEnvironment(cleanEnv)
			retryResult, retryErr := probeAntigravityLogin(ctx, cleanInv, opts, cleanEnv, identity, state, effectiveSource, nil)
			if retryErr == nil && !retryResult.AuthenticationRequired && len(retryResult.Models.Models) > 0 {
				slog.Info("runner.runtime_auth.proxy_fallback_recovered",
					"runtime_type", "antigravity",
					"models", len(retryResult.Models.Models),
				)
				if tryFile {
					retryResult.FileRetry = retryResult.LoginSource == localworkspace.AntigravityStorageAPIKey
				}
				return retryResult, nil
			}
			if retryResult.AuthenticationRequired {
				return retryResult, retryErr
			}
			// Preserve an authoritative auth-mode or identity transition observed
			// during the direct-connect retry (such as OAuth rejected -> API key
			// with an empty catalog) rather than masking it with the first result.
			if retryErr == nil && (retryResult.LoginSource == localworkspace.AntigravityStorageAPIKey ||
				retryResult.AccountIdentityInconclusive ||
				(retryResult.AccountIdentityKnown && retryResult.AccountKeyHash != result.AccountKeyHash)) {
				if tryFile {
					retryResult.FileRetry = retryResult.LoginSource == localworkspace.AntigravityStorageAPIKey
				}
				return retryResult, nil
			}
		}
	}
	return result, err
}

// Only the Keychain attempt was challenged. An unconfirmed process exit or
// cancellation before the file attempt cannot establish a full sign-out.
func (p AntigravityProbe) pendingFileChallenge(err error) (AntigravityProbe, error) {
	p.AuthenticationRequired = false
	p.AccountIdentityInconclusive = true
	return p, err
}

func probeAntigravityLogin(ctx context.Context, inv Invocation, opts AntigravityProbeOptions, env map[string]string,
	identity localworkspace.AntigravityPublicIdentity, lookupState localworkspace.AntigravityIdentityLookupState,
	source localworkspace.AntigravityCredentialStorageMode, preferFile func() bool,
) (AntigravityProbe, error) {
	result := AntigravityProbe{Stage: "prepare"}
	probeArgs, workDir, appDataDir, logFile, release, err := prepareAntigravityProbeWithAppData(opts.TempBase)
	if err != nil {
		return result, err
	}
	defer release()
	homeOptions := localworkspace.AntigravityRuntimeHomeOptions{UseHostKeychain: source != localworkspace.AntigravityStorageFileStore}
	if err := localworkspace.SeedAntigravityAppDataDirWithOptions(appDataDir, env, homeOptions); err != nil {
		return result, wrapAntigravityProbePrepareError(err)
	}
	preRunTokenState := localworkspace.ReadAntigravityAppDataTokenState(appDataDir)
	var seed localworkspace.AntigravityPublicIdentity
	if opts.CustomWrapper && preRunTokenState.Exists {
		seed, _ = localworkspace.ReadAntigravityPublicIdentityInAppDataDir(appDataDir)
	}
	result.Stage = "start"
	if err := ctx.Err(); err != nil {
		return result, err
	}
	if airgap.Enabled() {
		return result, airgap.NewCloudModelBlockedError(
			"Air-Gapped Mode is active: Antigravity cloud probe is blocked.",
		)
	}
	observer := newAntigravityUsageObserver()
	proc, err := startACP(inv, workDir, nil, observer.handle, probeArgs...)
	if err != nil {
		return result, err
	}
	exchange := func(conn *acpConn) error {
		result.Stage = "initialize"
		if _, err := acpInitializeNamed(ctx, conn, "Antigravity"); err != nil {
			return err
		}
		openSession := func() (acpSession, bool, error) {
			var deferKey func() bool
			if result.Stage == "session_new" {
				deferKey = preferFile
			}
			raw, err := acpOpenSession(ctx, conn, env, deferKey, func() (json.RawMessage, error) {
				return conn.call(ctx, "session/new", map[string]any{"cwd": workDir, "mcpServers": []any{}})
			})
			if acpNeedsAuth(err) {
				// We deliberately withheld files when the Keychain lookup
				// failed. A challenge in that empty home cannot prove logout.
				if source == "" {
					result.AccountIdentityInconclusive = true
					return acpSession{}, false, localworkspace.ErrAntigravityLoginUnavailable
				}
				return acpSession{}, true, nil
			}
			if err != nil {
				return acpSession{}, false, err
			}
			var session acpSession
			if json.Unmarshal(raw, &session) != nil || session.SessionID == "" {
				return acpSession{}, false, errors.New("Antigravity session/new returned no session")
			}
			return session, false, nil
		}
		result.Stage = "session_new"
		session, needsAuth, err := openSession()
		if err != nil || needsAuth || opts.SkipModelCatalog {
			result.AuthenticationRequired = needsAuth
			if err == nil && !needsAuth {
				observer.waitCommands(ctx, session.SessionID, antigravityProbeUsageSettle)
				result.AvailableCommands = observer.availableCommands(session.SessionID)
			}
			return err
		}
		if !antigravitySessionHasModels(session) {
			if envHasLoopbackProxy(env) && classifyAntigravityEmptyCatalog(logFile, "", env).Kind == CatalogFailureProxyRefused {
				return ctx.Err()
			}
			result.Stage = "catalog"
			session = observer.waitConfigOptions(ctx, session)
		}
		hasModels := antigravitySessionHasModels(session)
		if !hasModels && envHasLoopbackProxy(env) && classifyAntigravityEmptyCatalog(logFile, "", env).Kind == CatalogFailureProxyRefused {
			return ctx.Err()
		}
		if (!hasModels || !antigravitySessionHasAvailableModels(session)) && ctx.Err() == nil {
			// An isolated CLI may publish families late. One retry can
			// recover both families and availableModels (reasoning efforts).
			result.Stage = "session_retry"
			retry, retryNeedsAuth, retryErr := openSession()
			retryHasModels := antigravitySessionHasModels(retry)
			switch {
			case retryNeedsAuth:
				result.AuthenticationRequired = true
				return nil
			case retryErr != nil && !hasModels:
				// Updates preceding the retry error have already been delivered.
				if err := ctx.Err(); err != nil {
					return err
				}
				updated, ok := observer.updatedSession(session)
				if !ok {
					return retryErr
				}
				session = updated
			case !hasModels && !retryHasModels:
				// Either session can publish its catalog while the retry is in flight.
				result.Stage = "catalog_retry"
				session = observer.waitConfigOptionsFor(ctx, antigravityDynamicCatalogRetryWait(ctx), retry, session)
			case retryHasModels && (!hasModels || antigravitySessionHasAvailableModels(retry)):
				session = retry
			case antigravitySessionHasAvailableModels(retry):
				session.Models = retry.Models
			}
		}
		if !antigravitySessionHasModels(session) {
			return ctx.Err()
		}
		var windows map[string]int
		if !opts.SkipContextWindows {
			windowCtx, windowCancel := antigravityContextWindowContext(ctx)
			windows = probeAntigravityContextWindows(windowCtx, conn, env, workDir, observer, session)
			windowCancel()
		} else {
			observer.waitCommands(ctx, session.SessionID, antigravityProbeUsageSettle)
		}
		result.Models = antigravityCatalog(session, windows)
		result.AvailableCommands = observer.availableCommands(session.SessionID)
		return nil
	}
	err = exchange(proc.conn)
	if !proc.stop() && err == nil {
		result.Stage = "shutdown"
		err = errors.New("Antigravity probe process did not exit")
	}
	if err == nil && !result.AuthenticationRequired && !opts.SkipModelCatalog && len(result.Models.Models) == 0 {
		failure := classifyAntigravityEmptyCatalog(logFile, proc.sanitizedStderr(), env)
		result.CatalogFailure = &failure
		slog.Warn("runner.runtime_auth.empty_catalog",
			"runtime_type", "antigravity",
			"stage", result.Stage,
			"failure_kind", string(failure.Kind),
			"summary", failure.Summary,
		)
	}
	if !result.AuthenticationRequired {
		if proc.conn.antigravityAPIKeySelected() {
			// A known, empty identity prevents discovery and startup LKG from
			// borrowing an unrelated Google account from the host or rejected
			// file, even when catalog fetch or teardown fails after selection.
			result.LoginSource = localworkspace.AntigravityStorageAPIKey
			result.AccountIdentityKnown = true
			return result, err
		}
		if err != nil {
			postRunTokenState := localworkspace.ReadAntigravityAppDataTokenState(appDataDir)
			if opts.CustomWrapper && preRunTokenState.ModifiedComparedTo(postRunTokenState) {
				result.LoginSource = localworkspace.AntigravityStorageFileStore
				if login, ok := localworkspace.ReadAntigravityPublicIdentityInAppDataDir(appDataDir); ok {
					result.AccountIdentityKnown = true
					result.AccountEmail = strings.TrimSpace(login.Email)
					result.AccountKeyHash = strings.TrimSpace(login.AccountKeyHash)
					result.FileLogin = localworkspace.AntigravityFileLogin{
						HasSubject:     login.Subject != "",
						AccountKeyHash: login.AccountKeyHash,
						Wrapper:        true,
						Independent:    login.AccountKeyHash != "" && login.AccountKeyHash != seed.AccountKeyHash,
					}
				} else {
					result.AccountIdentityInconclusive = true
				}
			} else if source == "" {
				result.AccountIdentityInconclusive = true
			}
			return result, err
		}
		if source == "" {
			// A successful session cannot tell us which store was available.
			result.AccountIdentityInconclusive = true
			return result, nil
		}
		postRunTokenState := localworkspace.ReadAntigravityAppDataTokenState(appDataDir)
		if source == localworkspace.AntigravityStorageFileStore && preRunTokenState.Exists && !postRunTokenState.Exists {
			// Seeded file login disappeared mid-probe; fail closed rather than
			// attributing the session to the pre-run account.
			result.LoginSource = localworkspace.AntigravityStorageFileStore
			result.AccountIdentityInconclusive = true
			return result, nil
		}
		signal := localworkspace.AntigravityProbeIdentitySignal{
			TokenModified:             preRunTokenState.ModifiedComparedTo(postRunTokenState),
			KeyringUnavailableCreated: preRunTokenState.KeyringMarkerCreatedComparedTo(postRunTokenState),
			CustomWrapper:             opts.CustomWrapper && source == localworkspace.AntigravityStorageFileStore,
			// Only the second, file-backed attempt runs without a fallback.
			KeychainRejected: preferFile == nil,
		}
		result.LoginSource = source
		if signal.CustomWrapper || signal.TokenModified || signal.KeyringUnavailableCreated {
			result.LoginSource = localworkspace.AntigravityStorageFileStore
			identity, lookupState = localworkspace.ResolveAntigravityProbePublicIdentityState(ctx, appDataDir, signal, env)
			// A file-backed handshake without a readable account must not
			// be backfilled from a different host login during discovery.
			result.AccountIdentityKnown = lookupState == localworkspace.AntigravityIdentityAbsent
		}
		if result.LoginSource == localworkspace.AntigravityStorageFileStore {
			login, _ := localworkspace.ReadAntigravityPublicIdentityInAppDataDir(appDataDir)
			// Unified-only file stores have a local quota identity even when
			// their payload is opaque. An untouched legacy seed does not.
			if lookupState == localworkspace.AntigravityIdentityAbsent && postRunTokenState.Unified && login.AccountKeyHash != "" {
				identity, lookupState = login, localworkspace.AntigravityIdentityKnown
			}
			result.FileLogin = localworkspace.AntigravityFileLogin{
				HasSubject:     login.Subject != "",
				AccountKeyHash: login.AccountKeyHash,
				Wrapper:        opts.CustomWrapper,
				FollowsHost:    !opts.CustomWrapper || signal.CustomWrapper && !signal.KeychainRejected && !signal.TokenModified && !signal.KeyringUnavailableCreated,
				Independent:    opts.CustomWrapper && signal.TokenModified && login.AccountKeyHash != "" && login.AccountKeyHash != seed.AccountKeyHash,
			}
		}
		switch lookupState {
		case localworkspace.AntigravityIdentityKnown:
			result.AccountIdentityKnown = true
			result.AccountEmail = strings.TrimSpace(identity.Email)
			result.AccountKeyHash = strings.TrimSpace(identity.AccountKeyHash)
		case localworkspace.AntigravityIdentityInconclusive:
			result.AccountIdentityInconclusive = true
		}
	}
	return result, err
}

// DiscoverAntigravityModels lists the models of the signed-in account. When
// tempBase is non-empty, it allocates a lock-tracked private directory via
// localworkspace.PrivateTempRoot under tempBase; when empty, it falls back to
// the hardened OS temporary directory. Preparation failures wrap
// ErrAntigravityProbePrepare.
func DiscoverAntigravityModels(ctx context.Context, inv Invocation, tempBase string) (ModelList, error) {
	probe, err := ProbeAntigravity(ctx, inv, tempBase)
	if probe.AuthenticationRequired {
		return ModelList{}, errors.Join(errors.New("Antigravity sign-in is required to list models"), err)
	}
	if err != nil {
		return ModelList{}, err
	}
	if len(probe.Models.Models) == 0 {
		return ModelList{}, errors.New("Antigravity returned no selectable models")
	}
	return probe.Models, nil
}

func antigravitySessionHasModels(session acpSession) bool {
	return len(antigravityCatalog(session, nil).Models) > 0
}

func antigravitySessionHasAvailableModels(session acpSession) bool {
	return session.Models != nil && len(session.Models.AvailableModels) > 0
}

func hasAntigravityModelOptions(options []acpConfigOption) bool {
	return len(antigravityCatalog(acpSession{ConfigOptions: options}, nil).Models) > 0
}

func antigravityContextWindowContext(ctx context.Context) (context.Context, context.CancelFunc) {
	deadline, ok := ctx.Deadline()
	if !ok {
		return ctx, func() {}
	}
	remaining := time.Until(deadline)
	if remaining <= 2*time.Second {
		return ctx, func() {}
	}
	return context.WithTimeout(ctx, remaining-time.Second)
}

type antigravitySessionUsage struct {
	latestSize        int
	usageSeq          uint64
	cmdSeq            uint64
	configOptions     []acpConfigOption
	availableCommands []RuntimeCommand
}

type antigravityUsageObserver struct {
	mu       sync.Mutex
	sessions map[string]*antigravitySessionUsage
	notifyCh chan struct{}
}

func newAntigravityUsageObserver() *antigravityUsageObserver {
	return &antigravityUsageObserver{
		sessions: map[string]*antigravitySessionUsage{},
		notifyCh: make(chan struct{}, 1),
	}
}

func (o *antigravityUsageObserver) sessionLocked(sessionID string) *antigravitySessionUsage {
	state, ok := o.sessions[sessionID]
	if !ok {
		state = &antigravitySessionUsage{}
		o.sessions[sessionID] = state
	}
	return state
}

func (o *antigravityUsageObserver) handle(frame acpFrame) {
	if frame.Method != "session/update" {
		return
	}
	var envelope struct {
		SessionID string `json:"sessionId"`
		Update    struct {
			SessionUpdate     string           `json:"sessionUpdate"`
			Size              json.RawMessage  `json:"size"`
			ConfigOptions     acpConfigOptions `json:"configOptions"`
			AvailableCommands json.RawMessage  `json:"availableCommands"`
		} `json:"update"`
	}
	if json.Unmarshal(frame.Params, &envelope) != nil || envelope.SessionID == "" {
		return
	}
	switch envelope.Update.SessionUpdate {
	case "usage_update":
		size, ok := parseAntigravityContextWindow(envelope.Update.Size)
		if !ok {
			size = 0
		}
		o.mu.Lock()
		state := o.sessionLocked(envelope.SessionID)
		state.latestSize = size
		state.usageSeq++
		o.mu.Unlock()
		o.signal()
	case "available_commands_update":
		commands := parseACPAvailableCommands(envelope.Update.AvailableCommands)
		o.mu.Lock()
		state := o.sessionLocked(envelope.SessionID)
		state.cmdSeq++
		if len(commands) > 0 {
			state.availableCommands = commands
		}
		o.mu.Unlock()
		o.signal()
	case "config_option_update":
		if hasAntigravityModelOptions(envelope.Update.ConfigOptions) {
			o.mu.Lock()
			state := o.sessionLocked(envelope.SessionID)
			state.configOptions = envelope.Update.ConfigOptions
			o.mu.Unlock()
			o.signal()
		}
	}
}

func (o *antigravityUsageObserver) updatedSession(session acpSession) (acpSession, bool) {
	o.mu.Lock()
	defer o.mu.Unlock()
	state := o.sessions[session.SessionID]
	if state == nil || len(state.configOptions) == 0 {
		return session, false
	}
	session.ConfigOptions = state.configOptions
	return session, true
}

func antigravityCatalogRetryWait(ctx context.Context) time.Duration {
	wait := antigravityProbeCatalogWait
	if wait <= 0 {
		return wait
	}
	deadline, ok := ctx.Deadline()
	if !ok {
		return wait
	}
	maxRetry := antigravityProbeCatalogRetryWait
	if scaled := wait * 4; scaled < maxRetry {
		maxRetry = scaled
	}
	if maxRetry <= wait {
		return wait
	}
	// Expand catalog_retry patience when the enclosing probe budget has ample
	// headroom (such as production 15s-30s probes), leaving room for context
	// window sweeps and clean shutdown while keeping tight caller budgets
	// deterministic.
	if headroom := time.Until(deadline) / 3; headroom > wait {
		return min(headroom, maxRetry)
	}
	return wait
}

// antigravityDynamicCatalogRetryWait widens the catalog_retry patience up to
// min(time.Until(deadline)/2, antigravityProbeCatalogDynamicMaxWait) under
// production defaults while preserving shortened test budgets and immediate
// wake-up on config_option_update.
func antigravityDynamicCatalogRetryWait(ctx context.Context) time.Duration {
	base := antigravityCatalogRetryWait(ctx)
	if antigravityProbeCatalogWait != defaultAntigravityProbeCatalogWait ||
		antigravityProbeCatalogRetryWait != defaultAntigravityProbeCatalogRetry {
		return base
	}
	deadline, ok := ctx.Deadline()
	if !ok {
		return base
	}
	half := time.Until(deadline) / 2
	if half <= 0 || antigravityProbeCatalogDynamicMaxWait <= 0 {
		return base
	}
	dynamic := min(half, antigravityProbeCatalogDynamicMaxWait)
	if dynamic > base {
		return dynamic
	}
	return base
}

func (o *antigravityUsageObserver) waitConfigOptions(ctx context.Context, primary acpSession, fallbacks ...acpSession) acpSession {
	return o.waitConfigOptionsFor(ctx, antigravityProbeCatalogWait, primary, fallbacks...)
}

func (o *antigravityUsageObserver) waitConfigOptionsFor(ctx context.Context, wait time.Duration, primary acpSession, fallbacks ...acpSession) acpSession {
	check := func() (acpSession, bool) {
		if session, ok := o.updatedSession(primary); ok {
			return session, true
		}
		for _, fallback := range fallbacks {
			if session, ok := o.updatedSession(fallback); ok {
				return session, true
			}
		}
		return primary, false
	}
	if session, ok := check(); ok {
		return session
	}
	timer := time.NewTimer(wait)
	defer timer.Stop()
	for {
		select {
		case <-o.notifyCh:
			if session, ok := check(); ok {
				return session
			}
			continue
		case <-timer.C:
		case <-ctx.Done():
		}
		session, _ := check()
		return session
	}
}

func (o *antigravityUsageObserver) signal() {
	select {
	case o.notifyCh <- struct{}{}:
	default:
	}
}

func (o *antigravityUsageObserver) snapshot(sessionID string) (usageSeq, cmdSeq uint64) {
	o.mu.Lock()
	defer o.mu.Unlock()
	state, ok := o.sessions[sessionID]
	if !ok {
		return 0, 0
	}
	return state.usageSeq, state.cmdSeq
}

func (o *antigravityUsageObserver) availableCommands(sessionID string) []RuntimeCommand {
	o.mu.Lock()
	defer o.mu.Unlock()
	if state := o.sessions[sessionID]; state != nil && len(state.availableCommands) > 0 {
		return CloneRuntimeCommands(state.availableCommands)
	}
	for _, state := range o.sessions {
		if len(state.availableCommands) > 0 {
			return CloneRuntimeCommands(state.availableCommands)
		}
	}
	return nil
}

func (o *antigravityUsageObserver) waitCommands(ctx context.Context, sessionID string, maxWait time.Duration) {
	hasCmd := func() bool {
		o.mu.Lock()
		defer o.mu.Unlock()
		state := o.sessions[sessionID]
		return state != nil && state.cmdSeq > 0
	}
	if hasCmd() || maxWait <= 0 {
		return
	}
	timer := time.NewTimer(maxWait)
	defer timer.Stop()
	for {
		select {
		case <-o.notifyCh:
			if hasCmd() {
				return
			}
		case <-timer.C:
			return
		case <-ctx.Done():
			return
		}
	}
}

// wait blocks until a new usage_update arrives for sessionID after
// prevUsageSeq, or until totalWait expires or ctx is cancelled. When
// settleAfterCmd > 0, observing available_commands_update for sessionID after
// prevCmdSeq arms a shorter settle window (for model switches where agy omits
// repeated usage_update notifications for an unchanged context size); passing
// settleAfterCmd <= 0 disables early settling after available_commands_update.
// sawCmd reports whether available_commands_update was observed for sessionID
// after prevCmdSeq.
func (o *antigravityUsageObserver) wait(
	ctx context.Context,
	sessionID string,
	prevUsageSeq, prevCmdSeq uint64,
	totalWait, settleAfterCmd time.Duration,
) (size int, gotUsage, sawCmd bool) {
	check := func() (int, bool, bool) {
		o.mu.Lock()
		defer o.mu.Unlock()
		state, ok := o.sessions[sessionID]
		if !ok {
			return 0, false, false
		}
		return state.latestSize, state.usageSeq > prevUsageSeq, state.cmdSeq > prevCmdSeq
	}
	size, gotUsage, sawCmd = check()
	if gotUsage {
		return size, true, sawCmd
	}
	if totalWait <= 0 {
		return 0, false, sawCmd
	}
	totalTimer := time.NewTimer(totalWait)
	defer totalTimer.Stop()
	var settleTimer *time.Timer
	var settleC <-chan time.Time
	armSettle := func() {
		if settleAfterCmd <= 0 || settleTimer != nil {
			return
		}
		settleTimer = time.NewTimer(settleAfterCmd)
		settleC = settleTimer.C
	}
	defer func() {
		if settleTimer != nil {
			settleTimer.Stop()
		}
	}()
	if sawCmd {
		armSettle()
	}
	for {
		select {
		case <-o.notifyCh:
			size, gotUsage, sawCmd = check()
			if gotUsage {
				return size, true, sawCmd
			}
			if sawCmd {
				armSettle()
			}
		case <-settleC:
			size, gotUsage, sawCmd = check()
			if gotUsage {
				return size, true, sawCmd
			}
			return 0, false, sawCmd
		case <-totalTimer.C:
			size, gotUsage, sawCmd = check()
			if gotUsage {
				return size, true, sawCmd
			}
			return 0, false, sawCmd
		case <-ctx.Done():
			size, gotUsage, sawCmd = check()
			if gotUsage {
				return size, true, sawCmd
			}
			return 0, false, sawCmd
		}
	}
}

func parseAntigravityContextWindow(raw json.RawMessage) (int, bool) {
	trimmed := strings.TrimSpace(string(raw))
	if trimmed == "" {
		return 0, false
	}
	for i := 0; i < len(trimmed); i++ {
		if trimmed[i] < '0' || trimmed[i] > '9' {
			return 0, false
		}
	}
	size, err := strconv.Atoi(trimmed)
	if err != nil || size <= 0 || size > maxAntigravityContextWindow {
		return 0, false
	}
	return size, true
}

type antigravityWindowProber struct {
	conn         *acpConn
	env          map[string]string
	workDir      string
	observer     *antigravityUsageObserver
	seenSessions map[string]struct{}
}

type antigravitySweepResult struct {
	windows       map[string]int
	unresolved    []string
	altAnchor     string
	altAnchorSize int
	candidateAlt  string
}

func probeAntigravityContextWindows(
	ctx context.Context,
	conn *acpConn,
	env map[string]string,
	workDir string,
	observer *antigravityUsageObserver,
	session acpSession,
) map[string]int {
	initialSize, gotNew, _ := observer.wait(ctx, session.SessionID, 0, 0, antigravityProbeUsageWait, 0)
	if !gotNew || initialSize <= 0 {
		return nil
	}
	families := antigravityConfigOption(session.ConfigOptions, "model")
	if families == nil {
		return map[string]int{}
	}
	prober := &antigravityWindowProber{
		conn:         conn,
		env:          env,
		workDir:      workDir,
		observer:     observer,
		seenSessions: map[string]struct{}{session.SessionID: {}},
	}
	sweep := prober.sweepInitialSession(ctx, session.SessionID, families, initialSize)
	if len(sweep.unresolved) > 0 && ctx.Err() == nil {
		prober.resolveDeferred(ctx, initialSize, &sweep)
	}
	return sweep.windows
}

func (p *antigravityWindowProber) switchModel(
	ctx context.Context,
	sessionID, model string,
	settle time.Duration,
) (size int, gotUsage, ok bool) {
	uSeq, cSeq := p.observer.snapshot(sessionID)
	if _, err := p.conn.call(ctx, "session/set_config_option", map[string]any{
		"sessionId": sessionID,
		"configId":  "model",
		"value":     model,
	}); err != nil {
		return 0, false, false
	}
	size, gotUsage, _ = p.observer.wait(ctx, sessionID, uSeq, cSeq, antigravityProbeUsageWait, settle)
	return size, gotUsage, true
}

func (p *antigravityWindowProber) openFreshSession(ctx context.Context) (sessionID string, initialSize int, ok bool) {
	if ctx.Err() != nil {
		return "", 0, false
	}
	raw, err := acpOpenSession(ctx, p.conn, p.env, nil, func() (json.RawMessage, error) {
		return p.conn.call(ctx, "session/new", map[string]any{"cwd": p.workDir, "mcpServers": []any{}})
	})
	if err != nil {
		return "", 0, false
	}
	var fresh acpSession
	if json.Unmarshal(raw, &fresh) != nil || fresh.SessionID == "" {
		return "", 0, false
	}
	if _, seen := p.seenSessions[fresh.SessionID]; seen {
		return "", 0, false
	}
	p.seenSessions[fresh.SessionID] = struct{}{}
	size, gotUsage, _ := p.observer.wait(ctx, fresh.SessionID, 0, 0, antigravityProbeUsageWait, 0)
	if !gotUsage || size <= 0 {
		return "", 0, false
	}
	return fresh.SessionID, size, true
}

func (p *antigravityWindowProber) probeModelOnFreshSession(
	ctx context.Context,
	anchor string,
	anchorSize int,
	model string,
) (size int, gotUsage, sessionOK bool) {
	sid, freshSize, ok := p.openFreshSession(ctx)
	if !ok {
		return 0, false, false
	}
	if anchor != "" && freshSize != anchorSize {
		anchorGotSize, anchorGotUsage, switched := p.switchModel(ctx, sid, anchor, 0)
		if !switched || !anchorGotUsage || anchorGotSize != anchorSize {
			return 0, false, false
		}
	}
	size, gotUsage, switched := p.switchModel(ctx, sid, model, 0)
	if !switched {
		return 0, false, true
	}
	return size, gotUsage, true
}

func (p *antigravityWindowProber) sweepInitialSession(
	ctx context.Context,
	sessionID string,
	families *acpConfigOption,
	initialSize int,
) antigravitySweepResult {
	res := antigravitySweepResult{windows: map[string]int{}}
	seen := map[string]bool{}
	if families.CurrentValue != "" {
		seen[families.CurrentValue] = true
		res.windows[families.CurrentValue] = initialSize
	}
	dirty := false
	for _, opt := range families.flattenedChoices() {
		if opt.Value == "" || seen[opt.Value] {
			continue
		}
		if ctx.Err() != nil {
			break
		}
		seen[opt.Value] = true
		size, gotUsage, ok := p.switchModel(ctx, sessionID, opt.Value, antigravityProbeUsageSettle)
		if !ok {
			continue
		}
		if !gotUsage {
			dirty = true
			res.unresolved = append(res.unresolved, opt.Value)
			continue
		}
		if dirty {
			res.unresolved = append(res.unresolved, opt.Value)
			if size > 0 && size != initialSize && res.candidateAlt == "" {
				res.candidateAlt = opt.Value
			}
			continue
		}
		if size > 0 {
			res.windows[opt.Value] = size
			if res.altAnchor == "" && size != initialSize {
				res.altAnchor = opt.Value
				res.altAnchorSize = size
			}
		}
	}
	return res
}

func (p *antigravityWindowProber) findAlternateAnchor(
	ctx context.Context,
	initialSize int,
	sweep *antigravitySweepResult,
) (probedFromDefault, confirmedInvalid map[string]bool, sessionOK bool) {
	probedFromDefault = map[string]bool{}
	confirmedInvalid = map[string]bool{}
	if sweep.altAnchor != "" {
		return probedFromDefault, confirmedInvalid, true
	}
	candidates := sweep.unresolved
	if sweep.candidateAlt != "" {
		candidates = make([]string, 0, len(sweep.unresolved)+1)
		candidates = append(candidates, sweep.candidateAlt)
		candidates = append(candidates, sweep.unresolved...)
	}
	for _, model := range candidates {
		if ctx.Err() != nil {
			return probedFromDefault, confirmedInvalid, false
		}
		if sweep.windows[model] > 0 || confirmedInvalid[model] || probedFromDefault[model] {
			continue
		}
		probedFromDefault[model] = true
		size, gotUsage, ok := p.probeModelOnFreshSession(ctx, "", 0, model)
		if !ok {
			return probedFromDefault, confirmedInvalid, false
		}
		if !gotUsage {
			continue
		}
		if size <= 0 {
			confirmedInvalid[model] = true
			continue
		}
		sweep.windows[model] = size
		if size != initialSize {
			sweep.altAnchor = model
			sweep.altAnchorSize = size
			break
		}
	}
	return probedFromDefault, confirmedInvalid, true
}

func (p *antigravityWindowProber) resolveDeferred(
	ctx context.Context,
	initialSize int,
	sweep *antigravitySweepResult,
) {
	probedFromDefault, confirmedInvalid, ok := p.findAlternateAnchor(ctx, initialSize, sweep)
	if !ok {
		return
	}
	for _, model := range sweep.unresolved {
		if ctx.Err() != nil {
			break
		}
		if sweep.windows[model] > 0 || confirmedInvalid[model] {
			continue
		}
		if !probedFromDefault[model] {
			size, gotUsage, ok := p.probeModelOnFreshSession(ctx, "", 0, model)
			if !ok {
				break
			}
			if gotUsage {
				if size > 0 {
					sweep.windows[model] = size
				}
				continue
			}
		}
		if sweep.altAnchor == "" {
			continue
		}
		size, gotUsage, ok := p.probeModelOnFreshSession(ctx, sweep.altAnchor, sweep.altAnchorSize, model)
		if !ok {
			break
		}
		if gotUsage && size > 0 {
			sweep.windows[model] = size
		}
	}
}

// antigravityCatalog turns a session's model selector into the catalog.
// Antigravity selects a model family and a thinking level separately, and
// names each family-and-level pair "<family>-<level>" in availableModels;
// a family's explicit pairs take precedence over the session selector.
// When configOptions omits a populated "model" entry, it falls back to
// inferring model families and effort options from session.Models.AvailableModels.
func antigravityCatalog(session acpSession, windows map[string]int) ModelList {
	families := antigravityConfigOption(session.ConfigOptions, "model")
	var choices []acpFlattenedConfigChoice
	if families != nil {
		choices = families.flattenedChoices()
	}
	if len(choices) == 0 {
		return antigravityCatalogFromAvailableModels(session, windows)
	}
	var catalog catalogModels
	var pairs []string
	current := ""
	if session.Models != nil {
		for _, model := range session.Models.AvailableModels {
			pairs = append(pairs, model.ModelID)
		}
		current = session.Models.CurrentModelID
	}
	var fallback effortCatalog
	fallbackDefault := ""
	if thought := antigravityConfigOption(session.ConfigOptions, "thought_level"); thought != nil {
		if strings.TrimSpace(thought.ID) != "" {
			for _, choice := range thought.flattenedChoices() {
				level := strings.TrimSpace(choice.Value)
				if ValidEffortToken(level) {
					fallback.add(level, strings.TrimSpace(choice.Description))
				}
			}
			fallbackDefault = strings.TrimSpace(thought.CurrentValue)
		}
	}
	for _, family := range choices {
		var efforts effortCatalog
		for _, level := range antigravityLevels {
			if slices.Contains(pairs, family.Value+"-"+level) {
				efforts.add(level, "")
			}
		}
		isCurrent := family.Value == families.CurrentValue
		defaultEffort := ""
		if len(efforts.options) == 0 {
			if isCurrent {
				efforts = fallback
				defaultEffort = fallbackDefault
			}
		} else if isCurrent {
			defaultEffort, _ = strings.CutPrefix(current, family.Value+"-")
		}
		catalog.add(ModelOption{
			ID: family.Value, Label: family.Name, Provider: "antigravity",
			Default: isCurrent, Effort: efforts.support(defaultEffort),
			ContextWindow: windows[family.Value],
		})
	}
	return catalog.list()
}

func antigravityCatalogFromAvailableModels(session acpSession, windows map[string]int) ModelList {
	var catalog catalogModels
	if session.Models == nil || len(session.Models.AvailableModels) == 0 {
		return catalog.list()
	}
	type inferredFamily struct {
		id      string
		label   string
		efforts map[string]bool
	}
	order := make([]string, 0, len(session.Models.AvailableModels))
	byFamily := make(map[string]*inferredFamily, len(session.Models.AvailableModels))
	for _, entry := range session.Models.AvailableModels {
		modelID := strings.TrimSpace(entry.ModelID)
		if modelID == "" {
			continue
		}
		familyID, level := splitAntigravityModelEffort(modelID)
		label := deriveAntigravityFamilyLabel(strings.TrimSpace(entry.Name), familyID, level)
		fam, exists := byFamily[familyID]
		if !exists {
			fam = &inferredFamily{
				id:      familyID,
				label:   label,
				efforts: make(map[string]bool),
			}
			byFamily[familyID] = fam
			order = append(order, familyID)
		} else if fam.label == "" || fam.label == fam.id {
			if label != "" && label != familyID {
				fam.label = label
			}
		}
		if level != "" {
			fam.efforts[level] = true
		}
	}
	currentID := strings.TrimSpace(session.Models.CurrentModelID)
	currentFamily, currentLevel := splitAntigravityModelEffort(currentID)
	for _, familyID := range order {
		fam := byFamily[familyID]
		var efforts effortCatalog
		for _, level := range antigravityLevels {
			if fam.efforts[level] {
				efforts.add(level, "")
			}
		}
		isCurrent := currentID != "" && (currentID == fam.id || currentFamily == fam.id)
		defaultEffort := ""
		if isCurrent && len(efforts.options) > 0 && currentLevel != "" && fam.efforts[currentLevel] {
			defaultEffort = currentLevel
		}
		label := fam.label
		if label == "" {
			label = fam.id
		}
		catalog.add(ModelOption{
			ID: fam.id, Label: label, Provider: "antigravity",
			Default: isCurrent, Effort: efforts.support(defaultEffort),
			ContextWindow: windows[fam.id],
		})
	}
	return catalog.list()
}

func splitAntigravityModelEffort(modelID string) (familyID, level string) {
	for _, candidate := range antigravityLevels {
		suffix := "-" + candidate
		if strings.HasSuffix(modelID, suffix) && len(modelID) > len(suffix) {
			return modelID[:len(modelID)-len(suffix)], candidate
		}
	}
	return modelID, ""
}

func deriveAntigravityFamilyLabel(rawName, familyID, level string) string {
	name := strings.TrimSpace(rawName)
	if name == "" {
		return familyID
	}
	if level == "" {
		return name
	}
	lower := strings.ToLower(name)
	for _, suffix := range []string{
		" (" + level + ")",
		" [" + level + "]",
		" - " + level,
	} {
		if strings.HasSuffix(lower, suffix) && len(name) > len(suffix) {
			return strings.TrimSpace(name[:len(name)-len(suffix)])
		}
	}
	return name
}

var (
	antigravityEmailRedactRe       = regexp.MustCompile(`[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}`)
	antigravityQuerySecretRedactRe = regexp.MustCompile(`(?i)([?&](?:key|api_key|apikey|token|access_token|refresh_token|id_token|auth|secret|signature|sig|password|code)=)[^&\s"'<>]+`)
)

func sanitizeAntigravityCatalogSummary(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return ""
	}
	cleaned := redact.Text(trimmed)
	cleaned = antigravityQuerySecretRedactRe.ReplaceAllString(cleaned, "${1}[REDACTED]")
	cleaned = antigravityEmailRedactRe.ReplaceAllString(cleaned, "[REDACTED EMAIL]")
	cleaned = strings.Join(strings.Fields(cleaned), " ")
	runes := []rune(cleaned)
	if len(runes) > antigravityCatalogFailureSummaryMaxLen {
		return string(runes[:antigravityCatalogFailureSummaryMaxLen-3]) + "..."
	}
	return cleaned
}

func readAntigravityLogTail(path string, maxBytes int64) string {
	if strings.TrimSpace(path) == "" || maxBytes <= 0 {
		return ""
	}
	file, err := os.Open(filepath.Clean(path))
	if err != nil {
		return ""
	}
	defer func() { _ = file.Close() }()
	info, err := file.Stat()
	if err != nil || info.IsDir() || info.Size() <= 0 {
		return ""
	}
	offset := int64(0)
	if info.Size() > maxBytes {
		offset = info.Size() - maxBytes
	}
	if offset > 0 {
		if _, err := file.Seek(offset, io.SeekStart); err != nil {
			return ""
		}
	}
	data, err := io.ReadAll(io.LimitReader(file, maxBytes))
	if err != nil {
		return ""
	}
	return string(data)
}

func classifyAntigravityEmptyCatalog(logFile, sanitizedStderr string, env map[string]string) AntigravityCatalogFailure {
	logTail := readAntigravityLogTail(logFile, antigravityACPLogTailBytes)
	combined := strings.TrimSpace(logTail + "\n" + sanitizedStderr)
	if combined == "" {
		return AntigravityCatalogFailure{Kind: CatalogFailureEmptyResponse}
	}
	rawLines := strings.Split(combined, "\n")
	lines := make([]string, 0, len(rawLines))
	for _, line := range rawLines {
		trimmed := strings.TrimSpace(line)
		if trimmed != "" {
			lines = append(lines, trimmed)
		}
	}
	hasLoopbackProxy := envHasLoopbackProxy(env)
	matchBottomUp := func(pred func(lower string) bool) (string, bool) {
		for i := len(lines) - 1; i >= 0; i-- {
			lower := strings.ToLower(lines[i])
			if pred(lower) {
				return sanitizeAntigravityCatalogSummary(lines[i]), true
			}
		}
		return "", false
	}

	// 1. Loopback / proxy connection refused.
	if summary, ok := matchBottomUp(func(lower string) bool {
		refused := strings.Contains(lower, "connection refused") ||
			strings.Contains(lower, "actively refused") ||
			strings.Contains(lower, "econnrefused")
		if !refused {
			return false
		}
		if strings.Contains(lower, "proxyconnect") || strings.Contains(lower, "proxy") {
			return true
		}
		return hasLoopbackProxy && (strings.Contains(lower, "127.0.0.1") ||
			strings.Contains(lower, "localhost") ||
			strings.Contains(lower, "::1"))
	}); ok {
		return AntigravityCatalogFailure{Kind: CatalogFailureProxyRefused, Summary: summary}
	}

	// 2. Other proxy errors (407, 502 via proxy, proxyconnect, SOCKS errors).
	if summary, ok := matchBottomUp(func(lower string) bool {
		if strings.Contains(lower, "proxyconnect") ||
			strings.Contains(lower, "proxy authentication") ||
			strings.Contains(lower, "proxy error") {
			return true
		}
		if strings.Contains(lower, "proxy") &&
			(strings.Contains(lower, "407") || strings.Contains(lower, "502") || strings.Contains(lower, "bad gateway") || strings.Contains(lower, "socks")) {
			return true
		}
		return strings.Contains(lower, "socks5") || strings.Contains(lower, "socks4")
	}); ok {
		return AntigravityCatalogFailure{Kind: CatalogFailureProxyError, Summary: summary}
	}

	// 3. Upstream quota (429) or 5xx server failure.
	if summary, ok := matchBottomUp(func(lower string) bool {
		return strings.Contains(lower, "429") ||
			strings.Contains(lower, "resource_exhausted") ||
			strings.Contains(lower, "too many requests") ||
			strings.Contains(lower, "rate limit") ||
			strings.Contains(lower, "http 500") ||
			strings.Contains(lower, "http 502") ||
			strings.Contains(lower, "http 503") ||
			strings.Contains(lower, "http 504") ||
			strings.Contains(lower, "status 500") ||
			strings.Contains(lower, "status 502") ||
			strings.Contains(lower, "status 503") ||
			strings.Contains(lower, "status 504") ||
			strings.Contains(lower, "statuscode=500") ||
			strings.Contains(lower, "statuscode=502") ||
			strings.Contains(lower, "statuscode=503") ||
			strings.Contains(lower, "statuscode=504") ||
			strings.Contains(lower, "internal server error") ||
			strings.Contains(lower, "service unavailable") ||
			strings.Contains(lower, "bad gateway") ||
			strings.Contains(lower, "gateway timeout")
	}); ok {
		return AntigravityCatalogFailure{Kind: CatalogFailureUpstreamQuotaOrServer, Summary: summary}
	}

	// 4. Upstream network / TLS / DNS / EOF failures.
	if summary, ok := matchBottomUp(func(lower string) bool {
		if strings.Contains(lower, "i/o timeout") ||
			strings.Contains(lower, "no such host") ||
			strings.Contains(lower, "tls:") ||
			strings.Contains(lower, "x509:") ||
			strings.Contains(lower, "connection reset") ||
			strings.Contains(lower, "network is unreachable") ||
			strings.Contains(lower, "dial tcp") ||
			strings.Contains(lower, "broken pipe") ||
			strings.Contains(lower, "unexpected eof") ||
			strings.Contains(lower, ": eof") ||
			strings.HasSuffix(lower, " eof") {
			return true
		}
		if (strings.Contains(lower, "loadcodeassist") || strings.Contains(lower, "fetchavailablemodels") || strings.Contains(lower, "cloudcode")) &&
			(strings.Contains(lower, "error") || strings.Contains(lower, "failed") || strings.Contains(lower, "eof") || strings.Contains(lower, "timeout")) {
			return true
		}
		return false
	}); ok {
		return AntigravityCatalogFailure{Kind: CatalogFailureUpstreamNetwork, Summary: summary}
	}

	// 5. Explicit empty response (upstream succeeded with 0 models).
	if summary, ok := matchBottomUp(func(lower string) bool {
		return strings.Contains(lower, "availablemodels: []") ||
			strings.Contains(lower, "\"availablemodels\":[]") ||
			strings.Contains(lower, "0 models") ||
			strings.Contains(lower, "models=0") ||
			strings.Contains(lower, "returned no models") ||
			strings.Contains(lower, "empty model")
	}); ok {
		return AntigravityCatalogFailure{Kind: CatalogFailureEmptyResponse, Summary: summary}
	}

	// 6. Fetch still in flight / wait timeout before models arrived.
	if summary, ok := matchBottomUp(func(lower string) bool {
		return strings.Contains(lower, "loadcodeassist") ||
			strings.Contains(lower, "fetchavailablemodels") ||
			strings.Contains(lower, "fetching models") ||
			strings.Contains(lower, "in flight") ||
			strings.Contains(lower, "in-flight") ||
			strings.Contains(lower, "pending") ||
			strings.Contains(lower, "timed out") ||
			strings.Contains(lower, "wait timeout")
	}); ok {
		return AntigravityCatalogFailure{Kind: CatalogFailureWaitTimeout, Summary: summary}
	}

	return AntigravityCatalogFailure{
		Kind:    CatalogFailureEmptyResponse,
		Summary: sanitizeAntigravityCatalogSummary(lines[len(lines)-1]),
	}
}

func parseLoopbackProxyHostPort(raw string) (string, bool) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", false
	}
	parsed, err := url.Parse(trimmed)
	if err != nil || parsed.Host == "" {
		return "", false
	}
	host := strings.TrimSpace(parsed.Hostname())
	if host == "" {
		return "", false
	}
	isLoopback := strings.EqualFold(host, "localhost")
	if !isLoopback {
		if ip := net.ParseIP(host); ip != nil && ip.IsLoopback() {
			isLoopback = true
		}
	}
	if !isLoopback {
		return "", false
	}
	port := parsed.Port()
	if port == "" {
		switch strings.ToLower(parsed.Scheme) {
		case "https":
			port = "443"
		case "socks5", "socks5h", "socks4", "socks":
			port = "1080"
		default:
			port = "80"
		}
	}
	return net.JoinHostPort(strings.ToLower(host), port), true
}

func isLoopbackProxyValue(raw string) bool {
	_, ok := parseLoopbackProxyHostPort(raw)
	return ok
}

func envHasLoopbackProxy(env map[string]string) bool {
	for key, val := range env {
		upper := strings.ToUpper(key)
		switch upper {
		case "HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY", "LINGER_RUNTIME_HTTPS_PROXY", "LINGER_RUNTIME_HTTP_PROXY":
			if isLoopbackProxyValue(val) {
				return true
			}
		}
	}
	return false
}

var refusedLoopbackDialPattern = regexp.MustCompile(`(?i)\bdial\s+tcp[46]?\s+(\[[^\]]+\]:\d+|[a-z0-9.-]+:\d+)`)

func extractRefusedLoopbackHostPort(summary string) string {
	match := refusedLoopbackDialPattern.FindStringSubmatch(summary)
	if len(match) < 2 {
		return ""
	}
	host, port, err := net.SplitHostPort(match[1])
	if err != nil || host == "" || port == "" {
		return ""
	}
	if !strings.EqualFold(host, "localhost") {
		ip := net.ParseIP(host)
		if ip == nil || !ip.IsLoopback() {
			return ""
		}
	}
	return net.JoinHostPort(strings.ToLower(host), port)
}

func isLoopbackProxyDialRefused(err error) bool {
	if err == nil {
		return false
	}
	if errors.Is(err, syscall.ECONNREFUSED) {
		return true
	}
	lower := strings.ToLower(err.Error())
	return strings.Contains(lower, "connection refused") ||
		strings.Contains(lower, "actively refused")
}

func isLoopbackHostPortAlive(ctx context.Context, hostPort string) bool {
	if hostPort == "" {
		return true
	}
	if ctx == nil {
		ctx = context.Background()
	}
	if ctx.Err() != nil {
		return true
	}
	probeCtx, cancel := context.WithTimeout(ctx, antigravityLoopbackDialTimeout)
	defer cancel()
	conn, err := antigravityLoopbackDialContext(probeCtx, "tcp", hostPort)
	if err == nil {
		_ = conn.Close()
		return true
	}
	if ctx.Err() != nil {
		return true
	}
	return !isLoopbackProxyDialRefused(err)
}

// stripLoopbackProxyEnv removes ONLY dead or explicitly refused loopback proxy
// entries from env, preserving any distinct live loopback proxy or non-loopback
// proxy configured on another environment variable.
func stripLoopbackProxyEnv(ctx context.Context, env map[string]string, failureSummary string) map[string]string {
	cleaned := maps.Clone(env)
	refusedHostPort := extractRefusedLoopbackHostPort(failureSummary)
	aliveCache := map[string]bool{}
	for key, val := range cleaned {
		upper := strings.ToUpper(key)
		switch upper {
		case "HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY", "LINGER_RUNTIME_HTTPS_PROXY", "LINGER_RUNTIME_HTTP_PROXY":
			hostPort, ok := parseLoopbackProxyHostPort(val)
			if !ok {
				continue
			}
			if refusedHostPort != "" && strings.EqualFold(hostPort, refusedHostPort) {
				delete(cleaned, key)
				continue
			}
			alive, checked := aliveCache[hostPort]
			if !checked {
				alive = isLoopbackHostPortAlive(ctx, hostPort)
				aliveCache[hostPort] = alive
			}
			if !alive {
				delete(cleaned, key)
			}
		}
	}
	return cleaned
}

func antigravityHasRemainingBudget(ctx context.Context, minRemaining time.Duration) bool {
	if ctx.Err() != nil {
		return false
	}
	deadline, ok := ctx.Deadline()
	if !ok {
		return true
	}
	return time.Until(deadline) >= minRemaining
}

// antigravityLevels are the product reasoning efforts Antigravity also
// names, in ascending order.
var antigravityLevels = []string{"none", "low", "medium", "high", "xhigh", "max"}
