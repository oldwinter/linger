package native

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
	localworkspace "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
)

const maxAntigravityContextWindow = 100_000_000

var (
	antigravityProbeUsageWait        = 250 * time.Millisecond
	antigravityProbeUsageSettle      = 40 * time.Millisecond
	antigravityProbeCatalogWait      = 1200 * time.Millisecond
	antigravityProbeCatalogRetryWait = 4800 * time.Millisecond
)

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
}

// PrepareAntigravityProtocolProbe creates an empty isolated Gemini directory
// and ACP log path for `agy acp` protocol handshakes without copying any user
// credentials or settings. When tempBase is non-empty, it allocates a
// lock-tracked private directory via localworkspace.PrivateTempRoot under
// tempBase; when empty, it falls back to the hardened OS temporary directory.
// Preparation failures wrap ErrAntigravityProbePrepare.
func PrepareAntigravityProtocolProbe(tempBase string) ([]string, func(), error) {
	args, _, _, release, err := prepareAntigravityProbeWithAppData(tempBase)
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

func prepareAntigravityProbeWithAppData(tempBase string) ([]string, string, string, func(), error) {
	root, removeRoot, err := localworkspace.PrivateTempRoot(tempBase, "linger-antigravity-probe-")
	if err != nil {
		return nil, "", "", nil, wrapAntigravityProbePrepareError(err)
	}
	release := func() { _ = removeRoot() }
	geminiDir, logFile, err := prepareAntigravityIsolatedDir(root, nil, nil)
	if err != nil {
		release()
		return nil, "", "", nil, wrapAntigravityProbePrepareError(err)
	}
	workDir := filepath.Join(root, "workspace")
	if err := privatefs.EnsureDir(workDir); err != nil {
		release()
		return nil, "", "", nil, wrapAntigravityProbePrepareError(err)
	}
	args := []string{"--gemini-dir", geminiDir, "--log-file", logFile}
	return args, workDir, localworkspace.AntigravityAppDataDir(root), release, nil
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
	result, err := probeAntigravityLogin(ctx, inv, opts, env, identity, state, source, preferFile)
	if tryFile {
		if pending := errors.Join(err, ctx.Err()); pending != nil {
			return result.pendingFileChallenge(pending)
		}
		// Only an explicit ACP authentication challenge warrants a second
		// empty session in a fresh file-backed home. Never retry a prompt.
		result, err = probeAntigravityLogin(ctx, inv, opts, env, identity, state, localworkspace.AntigravityStorageFileStore, nil)
		result.FileRetry = result.LoginSource == localworkspace.AntigravityStorageAPIKey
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
	probeArgs, workDir, appDataDir, release, err := prepareAntigravityProbeWithAppData(opts.TempBase)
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
	observer := newAntigravityUsageObserver()
	proc, err := startACP(inv, workDir, nil, observer.handle, probeArgs...)
	if err != nil {
		return result, err
	}
	exchange := func(conn *acpConn) error {
		result.Stage = "initialize"
		if _, err := acpInitialize(ctx, conn); err != nil {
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
			result.Stage = "catalog"
			session = observer.waitConfigOptions(ctx, session)
		}
		hasModels := antigravitySessionHasModels(session)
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
				session = observer.waitConfigOptionsFor(ctx, antigravityCatalogRetryWait(ctx), retry, session)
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
	if err == nil && !result.AuthenticationRequired {
		if proc.conn.apiKeySelected.Load() {
			// A known, empty identity prevents discovery from filling in an
			// unrelated Google account from the host or the rejected file.
			result.LoginSource = localworkspace.AntigravityStorageAPIKey
			result.AccountIdentityKnown = true
			return result, nil
		}
		if source == "" {
			// A successful session cannot tell us which store was available.
			result.AccountIdentityInconclusive = true
			return result, nil
		}
		postRunTokenState := localworkspace.ReadAntigravityAppDataTokenState(appDataDir)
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

// antigravityContextWindowContext bounds best-effort context-window sweeping so
// it leaves headroom before an enclosing probe deadline for process teardown.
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
			SessionUpdate     string            `json:"sessionUpdate"`
			Size              json.RawMessage   `json:"size"`
			ConfigOptions     []acpConfigOption `json:"configOptions"`
			AvailableCommands json.RawMessage   `json:"availableCommands"`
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

// sweepInitialSession probes models on the initial session and accepts an
// explicit usage_update only while the session is clean; once any switch emits
// no usage_update (deduplicated or delayed), remaining models are deferred so
// a late frame from an earlier switch can never poison a later model.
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

// resolveDeferred verifies deferred models via explicit full-wait probes on
// fresh sessions, using an alternate-size anchor when deduplication suppresses
// an update from the default model.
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
func antigravityCatalog(session acpSession, windows map[string]int) ModelList {
	families := antigravityConfigOption(session.ConfigOptions, "model")
	var catalog catalogModels
	if families == nil {
		return catalog.list()
	}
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
	for _, family := range families.flattenedChoices() {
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

// antigravityLevels are the product reasoning efforts Antigravity also
// names, in ascending order.
var antigravityLevels = []string{"none", "low", "medium", "high", "xhigh", "max"}

// invocationEnvironment reads back the environment an Invocation carries.
func invocationEnvironment(inv Invocation) map[string]string {
	env := map[string]string{}
	entries := inv.Env
	if entries == nil {
		entries = os.Environ()
	}
	for _, entry := range entries {
		if key, value, ok := strings.Cut(entry, "="); ok {
			env[key] = value
		}
	}
	return env
}
