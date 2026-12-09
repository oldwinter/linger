package provider

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process/sandbox"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/redact"
	localworkspace "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
)

const operationMCPPrepareKind = "internal.mcp.prepare"

// operationProviderPrepareKind is a run.start without input: it parks the
// Provider process the Context's next Run adopts.
const operationProviderPrepareKind = "internal.provider.prepare"

// reasoningFlushDelay bounds how long Executor waits for a newline or closing
// heading before publishing buffered single-line thinking as its title.
var reasoningFlushDelay = 1500 * time.Millisecond

type OperationSpec struct {
	// A continuation prompt requires the exact native history of the interrupted Task.
	ResumeAfterYield  bool
	HumanInteractions bool
	// PermissionReview sends the Runtime's own permission prompts to the
	// Runtime permission review (Agent Service declares it per Run).
	PermissionReview bool
	// StopHook asks Agent Service before a Runtime finishes a turn.
	StopHook bool
	// SupportsBackgroundWait reports whether Agent Service accepts
	// run.background_waiting and run.background_resumed events.
	SupportsBackgroundWait bool
	// TeamHubCLIBin is the bundled TeamHub CLI directory; its command manifest
	// names the TeamHub commands that run without review.
	TeamHubCLIBin        string
	PrepareNativeResume  *native.NativeResumeMeasurement
	OperationKind        string
	Provider             string
	ExecutablePath       string
	WorkingDirectory     string
	Model                string
	DefaultModel         string
	OfferedModels        []string
	LocalEngine          string
	Prompt               string
	ResumeSessionID      string
	PreviousSession      *PreviousSession
	Timeout              time.Duration
	Environment          map[string]string
	ExtraArgs            []string
	CustomArgs           []string
	MCPConfig            json.RawMessage
	MCPRelays            json.RawMessage
	MCPReady             func(context.Context) error
	TrustedLocalMCPTools []string
	// LocalEvidence describes the target of a local browser or desktop
	// call for the permission review.
	LocalEvidence func(ctx context.Context, tool, input string) *permission.Evidence
	// LocalAllowed reports whether a local browser or desktop call runs
	// without review.
	LocalAllowed func(tool, input string) bool
	// ResolveComputerTarget resolves the macOS application target for a
	// computer tool call before permission review.
	ResolveComputerTarget func(ctx context.Context, tool, input string) *permission.Desktop
	RegisterToolReviewer  func(*permission.Reviewer) (func(), error)
	ClaudeSkillNames      []string
	// ContextSkillDigest identifies the Skill packages of the Context View
	// the Daemon published into the workspace.
	ContextSkillDigest      string
	CreateProviderSessionID string
	ThinkingLevel           string
	ThreadName              string
	SystemPrompt            string
	BaseInstructions        *string
	DeveloperInstructions   *string
	TaskID                  string
	ExecutionRunRef         string
	RegistrationID          string
	DaemonVersion           string
	CodexVersion            string
	// WithoutNativeWebTools turns off the Runtime's own web search and page
	// fetch, which a model served through the localmodels gateway cannot run.
	WithoutNativeWebTools bool
	TenantID              string
	OwnerActorID          string
	AgentID               string
	ComputerID            string
	ScopeID               string
	// ContextWindow is the selected model's context length in tokens as
	// Runtime discovery resolved it; zero when unknown.
	ContextWindow int
	// SharedTask names the real shared Task directories the Context's
	// managed links reach; the Runtime is granted exactly these.
	SharedTask SharedTaskAccess
	// ExternalGateway optionally binds this Operation to an isolated,
	// capability-scoped loopback external-gateway proxy lease (never exposing
	// the upstream gateway's real port to child_env).
	ExternalGateway *ExternalGatewayBinding
}

// ExternalGatewayBinding holds the capability-scoped loopback proxy endpoints
// minted by the Daemon for a single Tier 1 Harness Operation.
type ExternalGatewayBinding struct {
	ProviderID       string
	CodexProviderKey string
	OpenAIBaseURL    string
	AnthropicBaseURL string
	GeminiBaseURL    string
	AttributionKey   string
	AirlockActive    bool
	// SkipNativeOAuth suppresses copying host OAuth credentials into an isolated
	// BYOR runtime home (e.g. Gemini oauth_creds.json) so API-key auth wins.
	SkipNativeOAuth bool
	// Release revokes the per-Operation capability lease and purges its Privacy
	// Airlock Vault session when the Operation terminates or fails to start.
	Release func()
}

// SharedTaskAccess is a Context's shared Task access. Both roles read their
// Room tasks directory; an alter_ego also writes its own Task directory.
// Neither grants the shared root.
type SharedTaskAccess struct {
	WritableTaskRoot string
	// WritableTaskLink is the workspace-relative link to WritableTaskRoot.
	WritableTaskLink  string
	ReadableTasksRoot string
}

type EmitFunc func(context.Context, protocol.Event) error

type BackendFactory func(string, native.Profile) (native.Runtime, error)

type Executor struct {
	NewBackend      BackendFactory
	Logger          *slog.Logger
	TempBase        string
	RuntimeHomeRoot string
	// CodexModelSessionHome is the model session's Codex home, one more source
	// of a models cache for a Context's new home.
	CodexModelSessionHome string
	PiMCPExtension        string
	WindowsGitBashPath    string
	// WindowsGitBashEnabled gates WindowsGitBashPath dynamically on whether the
	// connected Agent Service negotiated windows_git_bash. Nil enables
	// WindowsGitBashPath whenever non-empty.
	WindowsGitBashEnabled func() bool
	// ManagedPiRoots resolves the verified Linger-managed Pi profile roots
	// for syncing managed Pi settings.
	ManagedPiRoots func() []string
	// WithPiSettingsSync coordinates managed Pi settings.json writes with an
	// active model-source switch when provided.
	WithPiSettingsSync func(func())
	// ShellTextHook is the Daemon's own executable, which Runs start as
	// shell-text-hook before a shell command; empty runs no hook.
	ShellTextHook string
	// SandboxHelper is the Daemon's own executable invoked as `sandbox-exec`
	// on Linux to apply Landlock LSM confinement before execing a Runtime.
	SandboxHelper string
	// StateDirectory is the Daemon's private state directory so sandbox
	// policies deny access to Desktop bridge control files inside it.
	StateDirectory string
	// DesktopBridgeSocket is the active Desktop <-> Daemon Unix control socket
	// path, blocked from sandboxed Runtime subprocesses.
	DesktopBridgeSocket string
	// SubscriptionPool manages multi-subscription account failover and usage
	// telemetry when configured; nil keeps single-account behavior.
	SubscriptionPool *SubscriptionPool
	// AntigravityVault manages host-local native Antigravity accounts and
	// bucketed auto-failover (switchAntigravityAfterLimit) via CAS switching.
	AntigravityVault *AntigravityVault
	// QuotaCooldown tracks account-level quota cooldowns for single-account
	// subscription runtimes so burst dispatches fail fast during cooldown.
	QuotaCooldown *QuotaCooldownTracker
	// AntigravityCredentialFingerprint overrides zero-prompt Antigravity
	// credential revision lookup for QuotaCooldown scoping in tests.
	AntigravityCredentialFingerprint func(map[string]string) string
	// Now overrides time.Now for deterministic quota reset parsing in tests.
	Now func() time.Time
}

func (e Executor) antigravityCredentialFingerprint() func(map[string]string) string {
	if e.AntigravityCredentialFingerprint != nil {
		return e.AntigravityCredentialFingerprint
	}
	return localworkspace.AntigravityAccountIdentityFingerprint
}

func (e Executor) currentTime() time.Time {
	if e.Now != nil {
		return e.Now().UTC()
	}
	return time.Now().UTC()
}

func (e Executor) activeWindowsGitBashPath() string {
	if e.WindowsGitBashEnabled != nil && !e.WindowsGitBashEnabled() {
		return ""
	}
	return e.WindowsGitBashPath
}

// SyncPiCompactionSettings updates Linger-managed Pi compaction overrides for
// spec.Model and spec.ContextWindow off the Daemon admission lock.
func (e Executor) SyncPiCompactionSettings(spec OperationSpec) {
	if e.ManagedPiRoots == nil || spec.Provider != "pi" || spec.Model == "" || spec.Model == "default" || spec.Model == "pi-default" || spec.ContextWindow <= 0 {
		return
	}
	environment, err := localworkspace.PiSourceEnvironment(cloneEnvironment(spec.Environment))
	if err != nil {
		return
	}
	agentDir := environment["PI_CODING_AGENT_DIR"]
	if agentDir == "" {
		return
	}
	roots := e.ManagedPiRoots()
	syncOverride := func() {
		if syncErr := native.SyncPiCompactionModelOverride(agentDir, spec.Model, spec.ContextWindow, roots...); syncErr != nil && !errors.Is(syncErr, native.ErrUnmanagedPiAgentDir) {
			logger := e.Logger
			if logger == nil {
				logger = slog.Default()
			}
			logger.Warn("pi.compaction_settings_sync_failed", "model", spec.Model, "error", syncErr)
		}
	}
	if e.WithPiSettingsSync != nil {
		e.WithPiSettingsSync(syncOverride)
		return
	}
	syncOverride()
}

type Result struct {
	Diagnostics native.RuntimeFailureDiagnostics
	FailureCode string
	// ModelLoadFailed says the Daemon could not load a local model before
	// the Runtime started. The cause is this Computer's resources, not a
	// provider refusing the model, so the model is not rejected.
	ModelLoadFailed bool
	// ModelRejected says the Runtime explicitly rejected the requested model
	// ID itself, so the Daemon can evict stale catalog entries.
	ModelRejected bool
	// OfferedModelsCount records the offered-model count observed by the
	// Runtime when FailureCode is model_not_offered, if known.
	OfferedModelsCount *int
	NativeResume       *native.NativeResumeMeasurement
	LastUsage          map[string]native.TokenCount
	CompactionCount    *int64
	CleanupConfirmed   bool
	CleanupUnconfirmed bool
	Status             string
	Output             string
	Error              string
	PublicDetail       string
	SessionID          string
	Usage              map[string]native.TokenCount
	TurnID             string
	// PreparedParked reports whether a Provider prepare left its process parked.
	PreparedParked bool
	// QuotaLimit is populated when a subscription runtime hits quota/rate limits
	// with no healthy failover profile remaining.
	QuotaLimit *QuotaLimitEvent
	// CooldownBlocked reports that the operation failed fast against an active
	// provider quota cooldown without spawning a provider subprocess.
	CooldownBlocked bool
	// SubscriptionProfileID names the subscription pool profile used for this run.
	SubscriptionProfileID string
}

type Execution struct {
	interactions *native.HumanInteractionBridge
	Result       <-chan Result
	ready        chan struct{}
	readyOnce    sync.Once
	mu           sync.Mutex
	inputMu      sync.Mutex
	session      *native.Run
	delegate     *Execution
	done         bool
}

func (e *Execution) markReady() {
	e.readyOnce.Do(func() {
		close(e.ready)
	})
}

type SteerError struct {
	Effect       string
	Reason       string
	ActualTurnID string
	Message      string
}

// PrepareProvider is the run.start of spec without input: it parks a Codex,
// Claude, Pi, or Antigravity process for the spec's session without submitting
// a turn. The Run's attachments, its MCP servers and prompt, are connected
// when the Run adopts the process, so a prepare carries none. A compatible
// resident is left parked as it is.
func (e Executor) PrepareProvider(ctx context.Context, spec OperationSpec) (Result, error) {
	if spec.Provider != "codex" && spec.Provider != "claude" && spec.Provider != "pi" && spec.Provider != "antigravity" {
		return Result{}, errors.New("provider prepare is supported only for Codex, Claude, Pi, and Antigravity")
	}
	spec.OperationKind = operationProviderPrepareKind
	spec.Prompt = ""
	spec.MCPConfig = nil
	spec.MCPReady = nil
	spec.TrustedLocalMCPTools = nil
	spec.LocalEvidence = nil
	spec.LocalAllowed = nil
	spec.ResolveComputerTarget = nil
	spec.RegisterToolReviewer = nil
	execution, err := e.Start(ctx, spec, func(context.Context, protocol.Event) error { return nil })
	if err != nil {
		return Result{}, err
	}
	result, ok := <-execution.Result
	if !ok {
		return Result{}, errors.New("provider prepare closed without a result")
	}
	if result.CleanupUnconfirmed {
		return result, errors.Join(ErrPreparationCleanupUnconfirmed, errors.New(result.Error), context.Cause(ctx))
	}
	if result.FailureCode == "not_eligible" {
		if result.Error != "" {
			return result, fmt.Errorf("%w: %s", native.ErrProviderPrepareNotEligible, result.Error)
		}
		return result, native.ErrProviderPrepareNotEligible
	}
	if result.Status != "completed" {
		if result.Error == "" {
			result.Error = "provider prepare did not complete"
		}
		return result, errors.Join(errors.New(result.Error), context.Cause(ctx))
	}
	return result, nil
}

func (e *Execution) Respond(ctx context.Context, id string, payload json.RawMessage) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	e.mu.Lock()
	delegate, bridge, done := e.delegate, e.interactions, e.done
	e.mu.Unlock()
	if delegate != nil {
		return delegate.Respond(ctx, id, payload)
	}
	if bridge == nil || done {
		return &native.SteerError{Effect: "definitely_not_applied", Reason: "no_active_turn", Message: "Runtime interaction is no longer pending"}
	}
	return bridge.Respond(id, payload)
}

func (e *SteerError) Error() string { return e.Message }

var ErrPreparationCleanupUnconfirmed = errors.New("MCP preparation cleanup is unconfirmed")

// PrepareMCP materializes the same Codex runtime home and exact MCP config a
// run.start will use, then parks the bound app-server only after its MCP
// initialize/initialized/tools-list handshake is complete. No model turn is
// submitted and no Operation event is persisted.
func (e Executor) PrepareMCP(ctx context.Context, spec OperationSpec) (Result, error) {
	if spec.Provider != "codex" {
		return Result{}, errors.New("MCP preparation is supported only for Codex")
	}
	spec.OperationKind = operationMCPPrepareKind
	spec.Prompt = ""
	execution, err := e.Start(ctx, spec, func(context.Context, protocol.Event) error { return nil })
	if err != nil {
		return Result{}, err
	}
	result, ok := <-execution.Result
	if !ok {
		return Result{}, errors.New("Codex MCP preparation closed without a result")
	}
	if result.CleanupUnconfirmed {
		return result, errors.Join(ErrPreparationCleanupUnconfirmed, errors.New(result.Error), context.Cause(ctx))
	}
	if result.Status != "completed" {
		if result.Error == "" {
			result.Error = "Codex MCP preparation did not complete"
		}
		return result, errors.Join(errors.New(result.Error), context.Cause(ctx))
	}
	return result, nil
}

func (e *Execution) Input(ctx context.Context, request native.SteerRequest) (native.SteerAck, error) {
	e.inputMu.Lock()
	defer e.inputMu.Unlock()
	select {
	case <-ctx.Done():
		return native.SteerAck{}, ctx.Err()
	case <-e.ready:
	}
	e.mu.Lock()
	delegate, session, done := e.delegate, e.session, e.done
	e.mu.Unlock()
	if delegate != nil {
		return delegate.Input(ctx, request)
	}
	if done || session == nil || session.Steer == nil {
		return native.SteerAck{}, &SteerError{
			Effect: "definitely_not_applied", Reason: "no_active_turn",
			Message: "Provider has no active turn to steer",
		}
	}
	ack, err := session.Steer(ctx, request)
	if err == nil {
		return ack, nil
	}
	var providerErr *native.SteerError
	if errors.As(err, &providerErr) {
		return native.SteerAck{}, &SteerError{
			Effect: providerErr.Effect, Reason: providerErr.Reason,
			ActualTurnID: providerErr.ActualTurnID, Message: providerErr.Message,
		}
	}
	return native.SteerAck{}, err
}

func (e Executor) Start(ctx context.Context, spec OperationSpec, emit EmitFunc) (*Execution, error) {
	releaseExternalGateway := func() {}
	if spec.ExternalGateway != nil && spec.ExternalGateway.Release != nil {
		origRelease := spec.ExternalGateway.Release
		var once sync.Once
		safeRelease := func() { once.Do(origRelease) }
		bound := *spec.ExternalGateway
		bound.Release = safeRelease
		spec.ExternalGateway = &bound
		releaseExternalGateway = safeRelease
	}
	started := false
	defer func() {
		if !started {
			releaseExternalGateway()
		}
	}()
	if emit == nil {
		return nil, errors.New("provider executor requires an event emitter")
	}
	if spec.Provider == "" || spec.ExecutablePath == "" {
		return nil, errors.New("provider and executable path are required")
	}
	if spec.WorkingDirectory == "" {
		return nil, errors.New("working directory is required")
	}
	if permission.PolicyModeFromEnv(spec.Environment) == permission.PolicyModeReadOnlySweep {
		if err := ValidateReadOnlySweepRuntime(spec.Provider); err != nil {
			return nil, err
		}
	}
	if spec.OperationKind == "run.start" && spec.ExternalGateway == nil && e.SubscriptionPool != nil && IsSubscriptionRuntime(spec.Provider) && e.SubscriptionPool.HasProfiles(spec.Provider) {
		exec, err := e.startWithSubscriptionPool(ctx, spec, emit)
		if err == nil {
			started = true
		}
		return exec, err
	}
	if spec.OperationKind == "run.start" && spec.ExternalGateway == nil && strings.EqualFold(strings.TrimSpace(spec.Provider), "antigravity") && !localworkspace.AntigravityIsIsolatedHome(spec.Environment) && e.AntigravityVault != nil && e.AntigravityVault.HasEnabledAccounts() {
		exec, err := e.startWithAntigravityVault(ctx, spec, emit)
		if err == nil {
			started = true
		}
		return exec, err
	}
	if spec.OperationKind == "run.start" && spec.ExternalGateway == nil && e.QuotaCooldown != nil && IsSubscriptionRuntime(spec.Provider) {
		scopeKey, active, cooling := activeQuotaCooldownForSpec(e.QuotaCooldown, spec, e.antigravityCredentialFingerprint())
		if cooling {
			blockedCount, shouldLog := e.QuotaCooldown.NoteBlocked(scopeKey)
			if shouldLog {
				logger := e.Logger
				if logger == nil {
					logger = slog.Default()
				}
				retryAfterSec := max(int64(0), int64(active.ResetsAt.Sub(e.currentTime()).Round(time.Second)/time.Second))
				logger.Warn("runner.quota_cooldown.active",
					"provider", spec.Provider,
					"model_bucket", active.ModelBucket,
					"cooldown_until", active.ResetsAt.UTC().Format(time.RFC3339),
					"retry_after_seconds", retryAfterSec,
					"blocked_count", blockedCount,
				)
			}
			reason := FormatQuotaWaitReason(spec.Provider, active.ResetsAt)
			resultCh := make(chan Result, 1)
			execution := &Execution{Result: resultCh, ready: make(chan struct{}), done: true}
			execution.markReady()
			resultCh <- Result{
				Status:          "failed",
				FailureCode:     "rate_limited",
				Error:           reason,
				PublicDetail:    reason,
				CooldownBlocked: true,
				QuotaLimit: &QuotaLimitEvent{
					Runtime:           spec.Provider,
					ModelBucket:       active.ModelBucket,
					ResetsAt:          active.ResetsAt,
					ParsedResetTime:   active.ParsedResetTime,
					RawMessage:        reason,
					FallbackAvailable: false,
				},
			}
			close(resultCh)
			return execution, nil
		}
	}
	exec, err := e.startSingle(ctx, spec, emit)
	if err == nil {
		started = true
	}
	return exec, err
}

func (e Executor) startWithSubscriptionPool(ctx context.Context, spec OperationSpec, emit EmitFunc) (*Execution, error) {
	logger := e.Logger
	if logger == nil {
		logger = slog.Default()
	}
	targetModel := effectiveQuotaModel(spec)
	targetBucket := QuotaModelBucket(spec.Provider, targetModel)
	firstProfile, ok := e.SubscriptionPool.SelectHealthyForModel(spec.Provider, targetModel)
	if !ok {
		resultCh := make(chan Result, 1)
		execution := &Execution{Result: resultCh, ready: make(chan struct{}), done: true}
		execution.markReady()
		if earliest, hasReset := e.SubscriptionPool.EarliestResetForModel(spec.Provider, targetModel); hasReset {
			reason := FormatQuotaWaitReason(spec.Provider, *earliest)
			resultCh <- Result{
				Status:          "failed",
				FailureCode:     "rate_limited",
				Error:           reason,
				PublicDetail:    reason,
				CooldownBlocked: true,
				QuotaLimit: &QuotaLimitEvent{
					Runtime:           spec.Provider,
					ModelBucket:       targetBucket,
					ResetsAt:          *earliest,
					ParsedResetTime:   true,
					RawMessage:        reason,
					FallbackAvailable: false,
				},
			}
		} else {
			resultCh <- Result{
				Status:       "failed",
				FailureCode:  "authentication_required",
				Error:        "No healthy subscription profile is available for " + spec.Provider,
				PublicDetail: "No healthy subscription profile is available for " + spec.Provider,
			}
		}
		close(resultCh)
		return execution, nil
	}

	resultCh := make(chan Result, 1)
	execution := &Execution{Result: resultCh, ready: make(chan struct{})}
	go func() {
		defer close(resultCh)
		defer execution.markReady()

		tried := make([]string, 0, 4)
		currentProfile := firstProfile
		for attempt := 0; ; attempt++ {
			attemptSpec := spec
			attemptSpec.Environment = ApplyProfileEnvironment(spec.Provider, currentProfile, spec.Environment)
			if attempt > 0 {
				// Native sessions belong to the previous account; start a clean
				// native thread on failover while keeping the workspace context.
				attemptSpec.ResumeSessionID = ""
				attemptSpec.CreateProviderSessionID = ""
			}
			var emittedText atomic.Bool
			wrappedEmit := func(emitCtx context.Context, event protocol.Event) error {
				if isAssistantResponseEvent(event) {
					emittedText.Store(true)
				}
				return emit(emitCtx, event)
			}
			inner, startErr := e.startSingle(ctx, attemptSpec, wrappedEmit)
			var result Result
			if startErr != nil {
				result = Result{Status: "failed", Error: startErr.Error()}
			} else {
				execution.mu.Lock()
				execution.delegate = inner
				execution.mu.Unlock()
				select {
				case <-inner.ready:
					execution.markReady()
				case <-ctx.Done():
				}
				var recvOK bool
				result, recvOK = <-inner.Result
				if !recvOK {
					result = Result{Status: "failed", Error: "provider result channel closed without a result"}
				}
			}
			result.SubscriptionProfileID = currentProfile.ID
			if result.Status == "completed" {
				_, _ = e.SubscriptionPool.RecordUsage(currentProfile.ID, result.Usage)
				execution.mu.Lock()
				execution.done = true
				execution.mu.Unlock()
				resultCh <- result
				return
			}
			rawErr := firstNonEmpty(result.Error, result.PublicDetail)
			var event QuotaLimitEvent
			var isQuota bool
			if result.QuotaLimit != nil {
				event = *result.QuotaLimit
				event.ProfileID = currentProfile.ID
				isQuota = true
			} else {
				event, isQuota = classifyQuotaFailure(spec.Provider, currentProfile.ID, result, e.currentTime())
			}
			if isQuota {
				failureModel := effectiveQuotaFailureModel(spec, result)
				failureBucket := QuotaModelBucket(spec.Provider, failureModel)
				if strings.EqualFold(strings.TrimSpace(spec.Provider), "antigravity") &&
					failureBucket == AntigravityQuotaBucketAll &&
					(event.ModelBucket == AntigravityQuotaBucketGemini || event.ModelBucket == AntigravityQuotaBucket3P) {
					failureBucket = event.ModelBucket
				}
				event.ModelBucket = failureBucket
				_, fallbackAvail, _ := e.SubscriptionPool.MarkRateLimitedForBucket(currentProfile.ID, failureBucket, event.ResetsAt, event.RawMessage)
				tried = append(tried, currentProfile.ID)
				fallbackAvailable := false
				if fallbackAvail && ctx.Err() == nil {
					if nextProfile, hasNext := e.SubscriptionPool.SelectHealthyForBucket(spec.Provider, failureBucket, tried...); hasNext {
						if !emittedText.Load() {
							logger.Info("runtime.subscription.failover",
								"runtime", spec.Provider,
								"model_bucket", failureBucket,
								"from_profile_id", currentProfile.ID,
								"to_profile_id", nextProfile.ID,
								"resets_at", event.ResetsAt.Format(time.RFC3339),
							)
							currentProfile = nextProfile
							continue
						}
						fallbackAvailable = true
					}
				}
				if earliest, hasReset := e.SubscriptionPool.EarliestResetForBucket(spec.Provider, failureBucket); hasReset && earliest.Before(event.ResetsAt) {
					event.ResetsAt = *earliest
				}
				event.FallbackAvailable = fallbackAvailable
				result.FailureCode = "rate_limited"
				result.QuotaLimit = &event
				result.PublicDetail = FormatQuotaWaitReason(spec.Provider, event.ResetsAt)
				execution.mu.Lock()
				execution.done = true
				execution.mu.Unlock()
				resultCh <- result
				return
			}
			classified := ClassifyExecutionFailure(spec.Provider, spec.CodexVersion, result.Status, result.FailureCode, result.Diagnostics)
			if classified.Code == "authentication_required" {
				_, fallbackAvail, _ := e.SubscriptionPool.MarkAuthExpired(currentProfile.ID, rawErr)
				tried = append(tried, currentProfile.ID)
				if fallbackAvail && !emittedText.Load() && ctx.Err() == nil {
					if nextProfile, hasNext := e.SubscriptionPool.SelectHealthyForModel(spec.Provider, targetModel, tried...); hasNext {
						logger.Info("runtime.subscription.auth_failover",
							"runtime", spec.Provider,
							"from_profile_id", currentProfile.ID,
							"to_profile_id", nextProfile.ID,
						)
						currentProfile = nextProfile
						continue
					}
				}
			}
			execution.mu.Lock()
			execution.done = true
			execution.mu.Unlock()
			resultCh <- result
			return
		}
	}()
	return execution, nil
}

func (e Executor) startWithAntigravityVault(ctx context.Context, spec OperationSpec, emit EmitFunc) (*Execution, error) {
	logger := e.Logger
	if logger == nil {
		logger = slog.Default()
	}
	targetModel := effectiveQuotaModel(spec)
	targetBucket := AntigravityModelBucket(targetModel)
	firstAcct, preSwitched, ok := e.AntigravityVault.ActiveOrSelectHealthyForBucket(ctx, spec.Environment, targetBucket)
	if !ok {
		resultCh := make(chan Result, 1)
		execution := &Execution{Result: resultCh, ready: make(chan struct{}), done: true}
		execution.markReady()
		if earliest, hasReset := e.AntigravityVault.EarliestResetForBucket(targetBucket); hasReset {
			reason := FormatQuotaWaitReason(spec.Provider, *earliest)
			resultCh <- Result{
				Status:          "failed",
				FailureCode:     "rate_limited",
				Error:           reason,
				PublicDetail:    reason,
				CooldownBlocked: true,
				QuotaLimit: &QuotaLimitEvent{
					Runtime:           spec.Provider,
					ModelBucket:       targetBucket,
					ResetsAt:          *earliest,
					ParsedResetTime:   true,
					RawMessage:        reason,
					FallbackAvailable: false,
				},
			}
		} else {
			resultCh <- Result{
				Status:       "failed",
				FailureCode:  "authentication_required",
				Error:        "No healthy Antigravity Vault account is available",
				PublicDetail: "No healthy Antigravity Vault account is available",
			}
		}
		close(resultCh)
		return execution, nil
	}

	resultCh := make(chan Result, 1)
	execution := &Execution{Result: resultCh, ready: make(chan struct{})}
	go func() {
		defer close(resultCh)
		defer execution.markReady()

		tried := make([]string, 0, 4)
		currentAcct := firstAcct
		accountSwitched := preSwitched
		for attempt := 0; ; attempt++ {
			attemptSpec := spec
			if attempt > 0 || accountSwitched {
				// Native threads belong to the previous account; start a clean
				// native thread after any native account switch while keeping
				// workspace context intact.
				attemptSpec.ResumeSessionID = ""
				attemptSpec.CreateProviderSessionID = ""
			}
			var emittedText atomic.Bool
			wrappedEmit := func(emitCtx context.Context, event protocol.Event) error {
				if isAssistantResponseEvent(event) {
					emittedText.Store(true)
				}
				return emit(emitCtx, event)
			}
			inner, startErr := e.startSingle(ctx, attemptSpec, wrappedEmit)
			var result Result
			if startErr != nil {
				result = Result{Status: "failed", Error: startErr.Error()}
			} else {
				execution.mu.Lock()
				execution.delegate = inner
				execution.mu.Unlock()
				select {
				case <-inner.ready:
					execution.markReady()
				case <-ctx.Done():
				}
				var recvOK bool
				result, recvOK = <-inner.Result
				if !recvOK {
					result = Result{Status: "failed", Error: "provider result channel closed without a result"}
				}
			}
			result.SubscriptionProfileID = currentAcct.ID
			if result.Status == "completed" {
				_, _ = e.AntigravityVault.RecordUsage(currentAcct.ID, result.Usage)
				execution.mu.Lock()
				execution.done = true
				execution.mu.Unlock()
				resultCh <- result
				return
			}
			rawErr := firstNonEmpty(result.Error, result.PublicDetail)
			var event QuotaLimitEvent
			var isQuota bool
			if result.QuotaLimit != nil {
				event = *result.QuotaLimit
				event.ProfileID = currentAcct.ID
				isQuota = true
			} else {
				event, isQuota = classifyQuotaFailure(spec.Provider, currentAcct.ID, result, e.currentTime())
			}
			if isQuota {
				failureModel := effectiveQuotaFailureModel(spec, result)
				failureBucket := AntigravityModelBucket(failureModel)
				if failureBucket == AntigravityQuotaBucketAll &&
					(event.ModelBucket == AntigravityQuotaBucketGemini || event.ModelBucket == AntigravityQuotaBucket3P) {
					failureBucket = event.ModelBucket
				}
				event.ModelBucket = failureBucket
				_, _, _ = e.AntigravityVault.MarkRateLimitedForBucket(currentAcct.ID, failureBucket, event.ResetsAt, event.RawMessage)
				tried = append(tried, currentAcct.ID)
				fallbackAvailable := false
				if ctx.Err() == nil {
					nextAcct, switched, switchErr := e.AntigravityVault.SwitchAntigravityAfterLimit(ctx, spec.Environment, failureBucket, tried...)
					if switchErr == nil && switched {
						logger.Info("runtime.antigravity_vault.failover",
							"model_bucket", failureBucket,
							"from_account_id", currentAcct.ID,
							"to_account_id", nextAcct.ID,
							"resets_at", event.ResetsAt.Format(time.RFC3339),
							"retrying_turn", !emittedText.Load(),
						)
						if !emittedText.Load() {
							currentAcct = nextAcct
							accountSwitched = true
							continue
						}
						fallbackAvailable = true
					} else if switchErr != nil {
						logger.Warn("runtime.antigravity_vault.failover_failed",
							"model_bucket", failureBucket,
							"from_account_id", currentAcct.ID,
						)
					}
				}
				if earliest, hasReset := e.AntigravityVault.EarliestResetForBucket(failureBucket); hasReset && earliest.Before(event.ResetsAt) {
					event.ResetsAt = *earliest
				}
				event.FallbackAvailable = fallbackAvailable
				result.FailureCode = "rate_limited"
				result.QuotaLimit = &event
				result.PublicDetail = FormatQuotaWaitReason(spec.Provider, event.ResetsAt)
				execution.mu.Lock()
				execution.done = true
				execution.mu.Unlock()
				resultCh <- result
				return
			}
			classified := ClassifyExecutionFailure(spec.Provider, spec.CodexVersion, result.Status, result.FailureCode, result.Diagnostics)
			if classified.Code == "authentication_required" {
				_, _, _ = e.AntigravityVault.MarkAuthExpired(currentAcct.ID, rawErr)
				tried = append(tried, currentAcct.ID)
				if ctx.Err() == nil {
					nextAcct, switched, switchErr := e.AntigravityVault.SwitchAntigravityAfterLimit(ctx, spec.Environment, targetBucket, tried...)
					if switchErr == nil && switched {
						logger.Info("runtime.antigravity_vault.auth_failover",
							"from_account_id", currentAcct.ID,
							"to_account_id", nextAcct.ID,
							"retrying_turn", !emittedText.Load(),
						)
						if !emittedText.Load() {
							currentAcct = nextAcct
							accountSwitched = true
							continue
						}
					}
				}
			}
			execution.mu.Lock()
			execution.done = true
			execution.mu.Unlock()
			resultCh <- result
			return
		}
	}()
	return execution, nil
}

func isAssistantResponseEvent(event protocol.Event) bool {
	if event.Type != protocol.EventOperationEvent || len(event.Payload) == 0 {
		return false
	}
	var head struct {
		Type string `json:"type"`
	}
	if json.Unmarshal(event.Payload, &head) != nil {
		return false
	}
	switch head.Type {
	case "message.delta", "message.created", "message.updated", "message.completed", "response.delta", "response.completed":
		return true
	default:
		return false
	}
}

func (e Executor) startSingle(ctx context.Context, spec OperationSpec, emit EmitFunc) (*Execution, error) {
	var ownedPiOverlayDir string
	var piExtGwOverlayDir string
	var releaseGatewayOnce sync.Once
	releaseGateway := func() {
		releaseGatewayOnce.Do(func() {
			if spec.ExternalGateway != nil && spec.ExternalGateway.Release != nil {
				spec.ExternalGateway.Release()
			}
			if ownedPiOverlayDir != "" {
				_ = os.RemoveAll(ownedPiOverlayDir)
			}
		})
	}
	startedSuccessfully := false
	defer func() {
		if !startedSuccessfully {
			releaseGateway()
		}
	}()

	newBackend := e.NewBackend
	logger := e.Logger
	if logger == nil {
		logger = slog.Default()
	}
	readOnlySweep := permission.PolicyModeFromEnv(spec.Environment) == permission.PolicyModeReadOnlySweep
	if readOnlySweep {
		if err := ValidateReadOnlySweepRuntime(spec.Provider); err != nil {
			return nil, err
		}
		spec.PermissionReview = true
		spec.WithoutNativeWebTools = true
		spec.MCPConfig = nil
		spec.MCPRelays = nil
		spec.TrustedLocalMCPTools = nil
	}
	// An MCP or provider prepare resolves the authorization of the reviewed run
	// it precedes, so its Claude argv and Codex hook match that run's.
	authorization := spec
	if spec.OperationKind == operationMCPPrepareKind || spec.OperationKind == operationProviderPrepareKind {
		authorization.OperationKind = "run.start"
	}
	var teamhubCommands []permission.TeamHubCommand
	if authorization.ReviewsPermissions() && !readOnlySweep {
		// An unreadable manifest allows no TeamHub command: each is judged.
		var err error
		if teamhubCommands, err = permission.TeamHubAllowedCommands(spec.TeamHubCLIBin); err != nil {
			logger.Warn("runner.teamhub_command_manifest.unavailable", "operation_kind", spec.OperationKind, "cli_directory", spec.TeamHubCLIBin, "error", err)
		}
	}
	var claudePolicy *native.ClaudeToolPolicy
	if spec.Provider == "claude" {
		claudePolicy = &native.ClaudeToolPolicy{
			Workspace:     spec.WorkingDirectory,
			ReadOnlySweep: readOnlySweep,
		}
		if !readOnlySweep {
			claudePolicy.SkillNames = append([]string{}, spec.ClaudeSkillNames...)
			claudePolicy.MCPToolNames = append([]string(nil), spec.TrustedLocalMCPTools...)
		}
		if authorization.ReviewsPermissions() || readOnlySweep {
			claudePolicy.ReviewPermissions = true
			if !readOnlySweep {
				claudePolicy.AllowRules = permission.ClaudeAllowRules(teamhubCommands)
				claudePolicy.AllowRules = append(claudePolicy.AllowRules, permission.ClaudeSharedTaskRules(spec.SharedTask.WritableTaskRoot, spec.SharedTask.ReadableTasksRoot)...)
			}
		}
		var relays []struct {
			Name      string   `json:"name"`
			ToolNames []string `json:"tool_names"`
		}
		if len(spec.MCPRelays) > 0 {
			if err := json.Unmarshal(spec.MCPRelays, &relays); err != nil {
				return nil, errors.New("Claude MCP authorization descriptors are invalid")
			}
		}
		for _, relay := range relays {
			for _, tool := range relay.ToolNames {
				claudePolicy.MCPToolNames = append(claudePolicy.MCPToolNames, "mcp__"+relay.Name+"__"+tool)
			}
		}
	}
	if newBackend == nil {
		newBackend = native.Open
	}

	environment := cloneEnvironment(spec.Environment)
	hostHome := localworkspace.EnvLookup(environment, "HOME")
	if hostHome == "" {
		hostHome = localworkspace.EnvLookup(environment, "USERPROFILE")
	}

	var operationTemp *localworkspace.OperationTemp
	if e.TempBase != "" {
		var err error
		operationTemp, err = localworkspace.PrepareOperationTemp(e.TempBase)
		if err != nil {
			return nil, err
		}
		if environment == nil {
			environment = make(map[string]string)
		}
		// Route GOTMPDIR into OperationTemp too so killed Go build/test
		// subprocesses cannot leak go-build* trees in shared /tmp.
		for _, key := range []string{"TMPDIR", "TMP", "TEMP", "GOTMPDIR"} {
			environment[key] = operationTemp.Path
		}
	}
	var runtimeHome *localworkspace.RuntimeHome
	if e.RuntimeHomeRoot != "" && spec.Provider == "codex" {
		sharedHome, err := localworkspace.CodexSourceHome(environment)
		if err != nil {
			if operationTemp != nil {
				_ = operationTemp.Close()
			}
			return nil, err
		}
		runtimeHome, err = localworkspace.PrepareCodexRuntimeHomeForMode(ctx, e.RuntimeHomeRoot, sharedHome, localworkspace.RuntimeHomeIdentity{
			TenantID: spec.TenantID, OwnerActorID: spec.OwnerActorID, AgentID: spec.AgentID,
			ScopeID: spec.ScopeID, ProviderType: spec.Provider,
		}, spec.CodexVersion, readOnlySweep, logger, environment["HOME"], e.CodexModelSessionHome)
		if err != nil {
			if operationTemp != nil {
				_ = operationTemp.Close()
			}
			return nil, err
		}
		if environment == nil {
			environment = make(map[string]string)
		}
		environment["CODEX_HOME"] = runtimeHome.Path
	}

	if e.RuntimeHomeRoot != "" && spec.Provider == "claude" {
		claudeHome, claudeErr := localworkspace.PrepareClaudeRuntimeHome(ctx, e.RuntimeHomeRoot, localworkspace.RuntimeHomeIdentity{
			TenantID: spec.TenantID, OwnerActorID: spec.OwnerActorID, AgentID: spec.AgentID,
			ScopeID: spec.ScopeID, ProviderType: spec.Provider,
		})
		if claudeErr != nil {
			if operationTemp != nil {
				_ = operationTemp.Close()
			}
			return nil, claudeErr
		}
		runtimeHome = claudeHome
		if environment == nil {
			environment = make(map[string]string)
		}
		environment["LINGER_CLAUDE_SESSION_ROOT"] = filepath.Join(runtimeHome.Path, "sessions")
	}
	var piConfigDigest string
	if spec.Provider == "pi" {
		var err error
		environment, err = localworkspace.PiSourceEnvironment(environment)
		if err == nil && spec.ExternalGateway != nil && strings.TrimSpace(spec.ExternalGateway.OpenAIBaseURL) != "" {
			var overlayBase string
			if operationTemp != nil && operationTemp.Path != "" {
				overlayBase = filepath.Join(operationTemp.Path, "pi-extgw-agent")
			} else {
				overlayBase, err = os.MkdirTemp("", "linger-pi-extgw-*")
				if err == nil {
					ownedPiOverlayDir = overlayBase
				}
			}
			if err == nil {
				providerID := strings.TrimSpace(spec.ExternalGateway.ProviderID)
				if providerID == "" {
					providerID = "extgw-magpie"
				}
				err = localworkspace.PreparePiExternalGatewayOverlay(
					overlayBase,
					environment["PI_CODING_AGENT_DIR"],
					providerID,
					spec.ExternalGateway.OpenAIBaseURL,
					"magpie-lingerx-proxy",
				)
				if err == nil {
					environment["PI_CODING_AGENT_DIR"] = overlayBase
					piExtGwOverlayDir = overlayBase
				}
			}
		}
		if err == nil {
			piConfigDigest, err = localworkspace.PiConfigDigest(environment)
		}
		if err == nil {
			runtimeHome, err = localworkspace.PreparePiRuntimeHome(ctx, e.RuntimeHomeRoot, localworkspace.RuntimeHomeIdentity{
				TenantID: spec.TenantID, OwnerActorID: spec.OwnerActorID, AgentID: spec.AgentID,
				ScopeID: spec.ScopeID, ProviderType: spec.Provider,
			})
		}
		if err != nil {
			if operationTemp != nil {
				_ = operationTemp.Close()
			}
			return nil, err
		}
		environment["LINGER_PI_SESSION_ROOT"] = filepath.Join(runtimeHome.Path, "sessions")
	}
	if e.RuntimeHomeRoot != "" && spec.Provider == "antigravity" {
		antigravityHome, antigravityErr := localworkspace.PrepareAntigravityRuntimeHome(ctx, e.RuntimeHomeRoot, environment, localworkspace.RuntimeHomeIdentity{
			TenantID: spec.TenantID, OwnerActorID: spec.OwnerActorID, AgentID: spec.AgentID,
			ScopeID: spec.ScopeID, ProviderType: spec.Provider,
		}, retireAntigravityResident)
		if antigravityErr != nil {
			if operationTemp != nil {
				_ = operationTemp.Close()
			}
			return nil, antigravityErr
		}
		runtimeHome = antigravityHome
	}
	if e.RuntimeHomeRoot != "" && native.IsBYORACPRuntime(spec.Provider) {
		var byorOpts localworkspace.BYORHomeOptions
		if spec.ExternalGateway != nil {
			switch spec.Provider {
			case "opencode":
				if strings.TrimSpace(spec.ExternalGateway.OpenAIBaseURL) != "" {
					byorOpts.OpenCodeGateway = &localworkspace.BYOROpenCodeGatewayConfig{
						ProviderID: spec.ExternalGateway.ProviderID,
						BaseURL:    spec.ExternalGateway.OpenAIBaseURL,
						APIKeyEnv:  "LINGER_GATEWAY_API_KEY",
					}
				}
			case "gemini":
				byorOpts.SkipNativeOAuth = spec.ExternalGateway.SkipNativeOAuth
			}
		}
		byorHome, byorOverrides, byorErr := localworkspace.PrepareBYORRuntimeHomeWithOptions(ctx, e.RuntimeHomeRoot, environment, localworkspace.RuntimeHomeIdentity{
			TenantID: spec.TenantID, OwnerActorID: spec.OwnerActorID, AgentID: spec.AgentID,
			ScopeID: spec.ScopeID, ProviderType: spec.Provider,
		}, byorOpts)
		if byorErr != nil {
			if operationTemp != nil {
				_ = operationTemp.Close()
			}
			return nil, byorErr
		}
		runtimeHome = byorHome
		environment = localworkspace.ApplyIsolatedVars(environment, byorOverrides)
	}
	if native.IsBYORACPRuntime(spec.Provider) {
		environment = scrubBYORUnrelatedSecrets(spec.Provider, environment)
		environment = applyBYORExternalGatewayEnv(spec.Provider, environment, spec.ExternalGateway)
	}
	if spec.Provider == "claude" && spec.ExternalGateway != nil && strings.TrimSpace(spec.ExternalGateway.AnthropicBaseURL) != "" {
		environment = applyClaudeExternalGatewayEnv(environment, spec.ExternalGateway)
	}
	var codexConfigArgs []string
	var codexConfigDigest string
	var codexModelProvider string
	// A resident process serves only the Skills the Daemon delivered to it.
	residentSkillDigest := spec.ContextSkillDigest
	var codexHook *permission.CodexHook
	mcpConfig := append(json.RawMessage(nil), spec.MCPConfig...)
	if runtimeHome != nil {
		var capabilityErr error
		switch spec.Provider {
		case "codex":
			codexConfigArgs = slices.Clone(runtimeHome.ConfigArgs)
			codexConfigArgs = append(codexConfigArgs, localworkspace.CodexContextCLIArgs(environment)...)
			if spec.ExternalGateway != nil && strings.TrimSpace(spec.ExternalGateway.OpenAIBaseURL) != "" {
				environment, codexConfigArgs = applyCodexExternalGatewayConfig(environment, codexConfigArgs, spec.ExternalGateway)
			}
			codexConfigDigest = runtimeHome.ConfigDigest
			codexModelProvider = runtimeHome.ModelProvider
			skills := sha256.Sum256([]byte(runtimeHome.SkillDigest + "\x00" + spec.ContextSkillDigest))
			residentSkillDigest = hex.EncodeToString(skills[:])
			mcpConfig, capabilityErr = codexDirectLocalTools(mcpConfig, spec.TrustedLocalMCPTools)
			// A prepare binds the thread its Run reuses, so it carries the same
			// managed hooks as that Run; the binding fingerprint covers them. The
			// Run's MCP servers are attached when it adopts the process.
			if capabilityErr == nil && (authorization.ReviewsPermissions() || readOnlySweep || authorization.UsesStopHook()) {
				codexHook, mcpConfig, capabilityErr = prepareCodexHooks(runtimeHome.Path, teamhubCommands, mcpConfig, authorization.ReviewsPermissions() || readOnlySweep, authorization.UsesStopHook(), readOnlySweep)
			}

		case "claude":
			var inherited []string
			inherited, capabilityErr = localworkspace.ConfigureClaudeContextHome(runtimeHome.Path, spec.WorkingDirectory, environment, func() error {
				return retireClaudeResident(runtimeHome.Path)
			})
			if capabilityErr == nil && spec.ExternalGateway != nil && strings.TrimSpace(spec.ExternalGateway.AnthropicBaseURL) != "" {
				// Re-scrub any ambient host OAuth/auth token that inheritClaudeAuthEnvironment
				// may have merged from ~/.claude/settings.json so only the capability-scoped
				// loopback proxy endpoint and attribution key reach the child process.
				environment = applyClaudeExternalGatewayEnv(environment, spec.ExternalGateway)
			}
			// The Skill tool is authorized by name. Inherited Skills are
			// discovered here, after the Context's authorized Snapshot has
			// already filled the policy, so they are added from the projection
			// that actually created them rather than discovered twice.
			// Under read_only_sweep, Skill execution is disabled so inherited
			// Skills are never merged.
			if capabilityErr == nil && claudePolicy != nil && !readOnlySweep {
				claudePolicy.SkillNames = append(claudePolicy.SkillNames, inherited...)
			}
		}
		if capabilityErr != nil {
			_ = runtimeHome.Close()
			if operationTemp != nil {
				_ = operationTemp.Close()
			}
			return nil, capabilityErr
		}
	}
	if runtimeHome == nil && spec.Provider == "codex" && spec.ExternalGateway != nil && strings.TrimSpace(spec.ExternalGateway.OpenAIBaseURL) != "" {
		environment, codexConfigArgs = applyCodexExternalGatewayConfig(environment, codexConfigArgs, spec.ExternalGateway)
	}
	if runtimeHome != nil {
		logger = localDiagnosticLogger(runtimeHome.Path, spec, environment)
	}
	logger.Info("runtime.operation.start", "operation_id", spec.TaskID, "kind", spec.OperationKind)
	var retainProcessTemp func() (func() error, error)
	operationTempPath := ""
	if operationTemp != nil {
		retainProcessTemp = operationTemp.Retain
		operationTempPath = operationTemp.Path
	}
	runtimeHomePathForProfile := ""
	if runtimeHome != nil {
		runtimeHomePathForProfile = runtimeHome.Path
	}
	var sandboxCleanupsMu sync.Mutex
	var sandboxCleanups []func()
	registerSandboxCleanup := func(fn func()) {
		if fn == nil {
			return
		}
		sandboxCleanupsMu.Lock()
		sandboxCleanups = append(sandboxCleanups, fn)
		sandboxCleanupsMu.Unlock()
	}
	runSandboxCleanups := func() {
		sandboxCleanupsMu.Lock()
		cleanups := sandboxCleanups
		sandboxCleanups = nil
		sandboxCleanupsMu.Unlock()
		for i := len(cleanups) - 1; i >= 0; i-- {
			cleanups[i]()
		}
	}
	sandboxPolicy, sandboxOpts := buildOperationSandboxPolicy(spec, readOnlySweep, hostHome, runtimeHomePathForProfile, operationTempPath, e.SandboxHelper, e.StateDirectory, e.DesktopBridgeSocket, logger)
	if piExtGwOverlayDir != "" && sandboxPolicy != nil {
		sandboxPolicy.ReadOnlyPaths = append(sandboxPolicy.ReadOnlyPaths, piExtGwOverlayDir)
	}
	backend, err := newBackend(spec.Provider, native.Profile{
		Program:             spec.ExecutablePath,
		ManagedMCPExtension: e.PiMCPExtension,
		WindowsGitBashPath:  e.activeWindowsGitBashPath(),
		Env:                 environment,
		RetainProcessTemp:   retainProcessTemp,
		TempBase:            e.TempBase,
		ContextKey:          spec.ScopeID,
		AgentID:             spec.AgentID,
		Logger:              logger,
		TaskID:              spec.TaskID,
		RuntimeID:           spec.RegistrationID,
		ComputerVersion:     spec.DaemonVersion,
		CodexConfigArgs:     codexConfigArgs,
		CodexConfigDigest:   codexConfigDigest,
		CodexModelProvider:  codexModelProvider,
		PiConfigDigest:      piConfigDigest,
		ResidentSkillDigest: residentSkillDigest,
		LocalEngine:         spec.LocalEngine,
		SandboxPolicy:       sandboxPolicy,
		SandboxApplyOptions: sandboxOpts,
		OnSandboxCleanup:    registerSandboxCleanup,
	})
	if err != nil {
		runSandboxCleanups()
		if runtimeHome != nil {
			_ = runtimeHome.Close()
		}
		if operationTemp != nil {
			_ = operationTemp.Close()
		}
		return nil, fmt.Errorf("create %s provider: %w", spec.Provider, err)
	}
	startedSuccessfully = true
	resultCh := make(chan Result, 1)
	execution := &Execution{Result: resultCh, ready: make(chan struct{})}
	readiness := &native.ReadinessCounters{}
	go func() {
		defer close(resultCh)
		defer releaseGateway()
		executionCtx, cancelExecution := context.WithCancel(ctx)
		defer cancelExecution()
		finish := func(result Result) {
			releaseGateway()
			runSandboxCleanups()
			logger.Info("runtime.readiness", append([]any{"kind", spec.OperationKind}, readiness.LogAttrs()...)...)
			if result.Error != "" {
				logger.Error("runtime.operation.failed", "error", result.Error)
			} else {
				logger.Info("runtime.operation.finished", "kind", result.Status)
			}
			if runtimeHome != nil {
				_ = runtimeHome.Close()
			}
			if operationTemp != nil {
				if err := operationTemp.Close(); err != nil {
					logger.Warn("Operation temp cleanup failed", "path", operationTemp.Path, "error", err)
				}
			}
			resultCh <- result
		}
		var bridge *native.HumanInteractionBridge
		if (spec.HumanInteractions || spec.PermissionReview || spec.StopHook) && spec.OperationKind == "run.start" {
			bridge = native.NewHumanInteractionBridge(func(message native.Event) {
				payload, err := json.Marshal(map[string]any{"type": "human_interaction.requested", "request": message.Input})
				if err == nil {
					err = emit(ctx, protocol.Event{Type: protocol.EventOperationEvent, SentAt: time.Now().UTC(), Payload: payload})
				}
				if err != nil {
					cancelExecution()
				}
			})
			execution.mu.Lock()
			execution.interactions = bridge
			execution.mu.Unlock()
			defer bridge.Close()
		}
		// The bridge carries Room questions, permission reviews, and runtime
		// hooks, but only a Context with Room questions posts Codex's native
		// questions.
		var questions *native.HumanInteractionBridge
		if spec.HumanInteractions {
			questions = bridge
		}
		var reviewer *permission.Reviewer
		if spec.ReviewsPermissions() || readOnlySweep {
			reviewer = &permission.Reviewer{Requester: bridge, TeamHubCommands: teamhubCommands, ScriptScope: permission.ScriptScope(spec.AgentID, spec.ScopeID), LocalEvidence: spec.LocalEvidence, LocalAllowed: spec.LocalAllowed, ResolveComputerTarget: spec.ResolveComputerTarget, Environment: permission.Environment{
				RuntimeVersion: spec.CodexVersion, Platform: runtime.GOOS, Workspace: spec.WorkingDirectory,
			}}
			if readOnlySweep {
				reviewer.Mode = permission.PolicyModeReadOnlySweep
				reviewer.Environment.PolicyMode = permission.PolicyModeReadOnlySweep
			}
		}
		var stopHook native.StopHookFunc
		if spec.UsesStopHook() {
			stopHook = native.NewBridgeStopHook(bridge, spec.Provider, logger)
		}
		if spec.RegisterToolReviewer != nil {
			release, err := spec.RegisterToolReviewer(reviewer)
			if err != nil {
				finish(Result{Status: "failed", Error: err.Error()})
				return
			}
			defer release()
		}
		runtimeHomePath := ""
		if runtimeHome != nil {
			runtimeHomePath = runtimeHome.Path
		}
		runSpec := native.RunSpec{
			HumanInteraction:      questions,
			PermissionReviewer:    reviewer,
			StopHook:              stopHook,
			CodexPermissionHook:   codexHook,
			ShellTextHook:         e.ShellTextHook,
			RuntimeHome:           runtimeHomePath,
			Dir:                   spec.WorkingDirectory,
			SharedTaskLink:        permission.CodexTaskLink{Path: spec.SharedTask.WritableTaskLink, Target: spec.SharedTask.WritableTaskRoot},
			Model:                 spec.Model,
			DefaultModel:          spec.DefaultModel,
			OfferedModels:         slices.Clone(spec.OfferedModels),
			PrepareOnly:           spec.OperationKind == operationMCPPrepareKind || spec.OperationKind == operationProviderPrepareKind,
			WarmMCP:               spec.OperationKind == operationMCPPrepareKind,
			MCPReady:              spec.MCPReady,
			AssignSessionID:       spec.CreateProviderSessionID,
			ResumeID:              spec.ResumeSessionID,
			ResumeRequired:        spec.ResumeSessionID != "",
			Budget:                spec.Timeout,
			ComputerArgs:          append([]string(nil), spec.ExtraArgs...),
			AgentArgs:             append([]string(nil), spec.CustomArgs...),
			MCPServers:            mcpConfig,
			Effort:                spec.ThinkingLevel,
			ContextWindow:         spec.ContextWindow,
			WithoutNativeWebTools: spec.WithoutNativeWebTools,
			Title:                 spec.ThreadName,
			SystemPrompt:          spec.SystemPrompt,
			BaseInstructions:      spec.BaseInstructions,
			DeveloperInstructions: spec.DeveloperInstructions,
			ExposeTurnStarted:     spec.OperationKind == "run.start",
			ClaudePolicy:          claudePolicy,
			Readiness:             readiness,
		}
		prompt := spec.Prompt
		if spec.PreviousSession != nil && spec.ResumeSessionID == "" && spec.OperationKind == "run.start" {
			exportCtx, cancelExport := context.WithTimeout(executionCtx, previousContextExportTimeout)
			relPath, exported := exportPreviousContext(exportCtx, e.RuntimeHomeRoot, spec)
			cancelExport()
			if exported {
				prompt = injectPreviousContextHint(prompt, relPath)
			}
		}
		session, err := backend.Start(executionCtx, prompt, runSpec)
		if err != nil {
			execution.mu.Lock()
			execution.done = true
			execution.mu.Unlock()
			execution.markReady()
			failureCode := ""
			publicDetail := ""
			if errors.Is(err, native.ErrSessionNotFound) {
				failureCode = "session_not_found"
			} else if errors.Is(err, native.ErrProviderPrepareNotEligible) {
				failureCode = "not_eligible"
			} else if errors.Is(err, native.ErrPiModelAuthenticationRequired) {
				// The pre-flight has no provider response to diagnose, so the
				// code comes from the sentinel and not from the HTTP status.
				// Its message is the recovery hint the user must see, and it
				// is authored here so it is safe to publish.
				failureCode = "authentication_required"
				publicDetail = err.Error()
			}
			finish(Result{Status: "failed", FailureCode: failureCode, Error: err.Error(), PublicDetail: publicDetail})
			return
		}
		execution.mu.Lock()
		execution.session = session
		execution.mu.Unlock()
		execution.markReady()
		var executionFailure string
		if spec.OperationKind == "run.start" && !native.Supports(spec.Provider) {
			payload, marshalErr := json.Marshal(map[string]any{
				"type": "run.started", "turn_id": stableEventID("turn", spec.TaskID),
			})
			if marshalErr != nil {
				executionFailure = fmt.Sprintf("marshal synthetic turn: %v", marshalErr)
				cancelExecution()
			} else if emitErr := emit(ctx, protocol.Event{Type: protocol.EventOperationEvent, SentAt: time.Now().UTC(), Payload: payload}); emitErr != nil {
				executionFailure = fmt.Sprintf("emit synthetic turn: %v", emitErr)
				cancelExecution()
			}
		}
		emittedResponseText := false
		nativeRunStarted := spec.OperationKind == "run.start" && (spec.Provider == "codex" || spec.Provider == "claude" || spec.Provider == "pi" || spec.Provider == "antigravity")
		projection := eventProjection{
			operationID:            spec.TaskID,
			canYield:               spec.OperationKind == "run.start",
			supportsBackgroundWait: spec.SupportsBackgroundWait,
			requireRunStarted:      nativeRunStarted,
		}
		emitProjected := func(events []any) {
			for _, projected := range events {
				payload, marshalErr := json.Marshal(projected)
				if marshalErr != nil {
					executionFailure = fmt.Sprintf("marshal provider event: %v", marshalErr)
					cancelExecution()
					continue
				}
				if emitErr := emit(ctx, protocol.Event{
					Type:    protocol.EventOperationEvent,
					SentAt:  time.Now().UTC(),
					Payload: payload,
				}); emitErr != nil {
					executionFailure = fmt.Sprintf("emit provider event: %v", emitErr)
					cancelExecution()
				}
			}
		}
		var flushTimer *time.Timer
		var flushC <-chan time.Time
		stopFlushTimer := func() {
			if flushTimer == nil {
				return
			}
			if !flushTimer.Stop() {
				select {
				case <-flushTimer.C:
				default:
				}
			}
			flushC = nil
		}
		armFlushTimer := func() {
			delay := reasoningFlushDelay
			if delay <= 0 {
				return
			}
			if flushTimer == nil {
				flushTimer = time.NewTimer(delay)
			} else {
				if !flushTimer.Stop() {
					select {
					case <-flushTimer.C:
					default:
					}
				}
				flushTimer.Reset(delay)
			}
			flushC = flushTimer.C
		}
		defer stopFlushTimer()

	drainEvents:
		for {
			select {
			case message, ok := <-session.Events:
				if !ok {
					stopFlushTimer()
					break drainEvents
				}
				if executionFailure != "" {
					stopFlushTimer()
					continue
				}
				if spec.OperationKind == "run.start" && message.Kind == native.EventStatus && message.Status == "running" && message.TurnID == "" {
					continue
				}
				if message.Kind == native.EventText && (message.Body != "" || message.Output != "") {
					emittedResponseText = true
				}
				emitProjected(projection.project(message))
				if executionFailure == "" && projection.hasPendingReasoning() {
					armFlushTimer()
				} else {
					stopFlushTimer()
				}
			case <-flushC:
				flushC = nil
				if executionFailure == "" {
					emitProjected(projection.flushReasoning())
				}
			}
		}
		providerResult, ok := <-session.Outcome
		execution.mu.Lock()
		execution.done = true
		execution.mu.Unlock()
		if !ok {
			finish(Result{Status: "failed", Error: "provider result channel closed without a result"})
			return
		}
		if executionFailure != "" {
			finish(Result{
				Status:             "failed",
				Error:              executionFailure,
				CleanupConfirmed:   providerResult.ExitConfirmed,
				CleanupUnconfirmed: providerResult.ExitUnconfirmed,
			})
			return
		}
		// The Agent Service takes the stream's last text message as the reply and
		// requires it to equal the result's. When only one side has text, either a
		// Runtime that streams nothing or an empty final answer after streamed
		// commentary, a closing message carries the result's reply.
		resultHasText := providerResult.Output != ""
		if spec.OperationKind == "run.start" && providerResult.Status == "completed" &&
			emittedResponseText != resultHasText {
			for _, projected := range projection.project(native.Event{Kind: native.EventText, ID: stableEventID("message", spec.TaskID+"\x00final"), Body: providerResult.Output}) {
				payload, marshalErr := json.Marshal(projected)
				if marshalErr != nil {
					finish(Result{Status: "failed", Error: fmt.Sprintf("marshal final provider output: %v", marshalErr)})
					return
				}
				if emitErr := emit(ctx, protocol.Event{Type: protocol.EventOperationEvent, SentAt: time.Now().UTC(), Payload: payload}); emitErr != nil {
					finish(Result{Status: "failed", Error: fmt.Sprintf("emit final provider output: %v", emitErr)})
					return
				}
			}
		}
		if spec.OperationKind == "run.start" {
			// Best-effort presentation cleanup: never discard ExitConfirmed or
			// overwrite the native Result if the event ledger is full or ctx is
			// already canceled during preemption.
			for _, projected := range projection.finishPendingRetry(providerResult.Status) {
				payload, marshalErr := json.Marshal(projected)
				if marshalErr != nil {
					logger.Warn("runtime.operation.retry_close_marshal_failed", "operation_id", spec.TaskID, "error", marshalErr)
					continue
				}
				if emitErr := emit(ctx, protocol.Event{Type: protocol.EventOperationEvent, SentAt: time.Now().UTC(), Payload: payload}); emitErr != nil {
					logger.Warn("runtime.operation.retry_close_emit_failed", "operation_id", spec.TaskID, "error", emitErr)
				}
			}
		}
		result := Result{
			Diagnostics:        providerResult.Diagnostics,
			FailureCode:        providerResult.FailureCode,
			ModelRejected:      providerResult.ModelRejected,
			OfferedModelsCount: providerResult.OfferedModelsCount,
			CleanupConfirmed:   providerResult.ExitConfirmed,
			CleanupUnconfirmed: providerResult.ExitUnconfirmed,
			Status:             providerResult.Status,
			Output:             providerResult.Output,
			Error:              providerResult.Error,
			PublicDetail:       providerResult.PublicDetail,
			SessionID:          providerResult.SessionID,
			Usage:              providerResult.Usage,
			LastUsage:          providerResult.LastUsage,
			NativeResume:       providerResult.NativeResume,
			CompactionCount:    providerResult.CompactionCount,
			TurnID:             providerResult.TurnID,
			PreparedParked:     providerResult.Parked,
		}
		if spec.OperationKind == "run.start" && IsSubscriptionRuntime(spec.Provider) {
			antigravityVaultManaged := strings.EqualFold(strings.TrimSpace(spec.Provider), "antigravity") &&
				!localworkspace.AntigravityIsIsolatedHome(spec.Environment) &&
				e.AntigravityVault != nil &&
				e.AntigravityVault.HasEnabledAccounts()
			useSingleAccountCooldown := spec.ExternalGateway == nil &&
				e.QuotaCooldown != nil &&
				(e.SubscriptionPool == nil || !e.SubscriptionPool.HasProfiles(spec.Provider)) &&
				!antigravityVaultManaged
			if result.Status == "completed" {
				if useSingleAccountCooldown {
					credFn := e.antigravityCredentialFingerprint()
					bucket := quotaCooldownBucketForSpec(spec)
					e.QuotaCooldown.Clear(quotaCooldownScopeKeyFor(spec, credFn, bucket))
					if strings.EqualFold(strings.TrimSpace(spec.Provider), "antigravity") && bucket != AntigravityQuotaBucketAll {
						e.QuotaCooldown.Clear(quotaCooldownScopeKeyFor(spec, credFn, AntigravityQuotaBucketAll))
					}
				}
			} else if event, isQuota := classifyQuotaFailure(spec.Provider, "", result, e.currentTime()); isQuota {
				bucket := quotaCooldownBucketForFailure(spec, result)
				event.ModelBucket = bucket
				result.FailureCode = "rate_limited"
				result.QuotaLimit = &event
				if strings.TrimSpace(result.PublicDetail) == "" {
					result.PublicDetail = FormatQuotaWaitReason(spec.Provider, event.ResetsAt)
				}
				if useSingleAccountCooldown {
					scopeKey := quotaCooldownScopeKeyFor(spec, e.antigravityCredentialFingerprint(), bucket)
					if entered, active := e.QuotaCooldown.Record(scopeKey, event); entered {
						logger := e.Logger
						if logger == nil {
							logger = slog.Default()
						}
						retryAfterSec := max(int64(0), int64(active.ResetsAt.Sub(e.currentTime()).Round(time.Second)/time.Second))
						logger.Warn("runner.quota_cooldown.entered",
							"provider", spec.Provider,
							"model_bucket", active.ModelBucket,
							"cooldown_until", active.ResetsAt.UTC().Format(time.RFC3339),
							"retry_after_seconds", retryAfterSec,
							"parsed_reset_time", active.ParsedResetTime,
						)
					}
				}
			}
		}
		finish(result)
	}()
	return execution, nil
}

func thinkingTitle(title string) string {
	return clip(redact.Text(title), native.MaxReasoningTitleRunes)
}

func normalizeMessage(message native.Event, operationID string) any {
	messageID := message.ID
	if messageID == "" {
		messageID = stableEventID("message", operationID)
	}
	callID := message.InvocationID
	if callID == "" {
		callID = stableEventID("call", operationID+"\x00"+message.ToolName+"\x00"+message.Body)
	}
	// The Runner Gateway caps a tool name at 200 characters and fails the
	// Operation on a longer one; a Runtime may name a tool by its arguments.
	toolName := clip(message.ToolName, 200)
	if toolName == "" {
		toolName = "provider_tool"
	}
	switch message.Kind {
	case native.EventReasoning:
		event := map[string]any{"type": "status.changed", "status": "thinking"}
		// Titles taken from a Runtime's own thinking text may quote what it
		// read, so they are redacted and capped to the Runner Gateway limit.
		if title := thinkingTitle(message.Title); title != "" {
			event["title"] = title
		}
		return event
	case native.EventToolCall:
		event := map[string]any{"type": "tool.called", "call_id": callID, "tool_name": toolName, "input": message.Input}
		if !message.ObservedAt.IsZero() {
			event["observed_at_unix_ms"] = message.ObservedAt.UnixMilli()
		}
		return event
	case native.EventToolOutput:
		event := map[string]any{"type": "tool.returned", "call_id": callID, "tool_name": toolName, "output": message.Output, "is_error": message.Status == "failed" || message.Status == "error" || message.Status == "cancelled"}
		if !message.ObservedAt.IsZero() {
			event["observed_at_unix_ms"] = message.ObservedAt.UnixMilli()
		}
		return event
	case native.EventStatus:
		if message.TurnID != "" {
			event := map[string]any{"type": "run.started", "turn_id": message.TurnID}
			if message.ProcessReused != nil {
				event["process_reused"] = *message.ProcessReused
			}
			if !message.SentAt.IsZero() {
				event["dispatched_at_unix_ms"] = message.SentAt.UnixMilli()
			}
			if message.SessionID != "" {
				event["session"] = map[string]any{"threadId": message.SessionID}
			}
			return event
		}
		return map[string]any{"type": "status.changed", "status": "working"}
	default:
		content := message.Body
		if content == "" {
			content = message.Output
		}
		event := map[string]any{"type": "message.delta", "message_id": messageID, "delta": content}
		if !message.ObservedAt.IsZero() {
			event["observed_at_unix_ms"] = message.ObservedAt.UnixMilli()
		}
		return event
	}
}

func stableEventID(prefix, value string) string {
	digest := sha256.Sum256([]byte(value))
	return prefix + "-" + hex.EncodeToString(digest[:16])
}

func cloneEnvironment(input map[string]string) map[string]string {
	if len(input) == 0 {
		return nil
	}
	output := make(map[string]string, len(input))
	for key, value := range input {
		output[key] = value
	}
	return output
}

// retireClaudeResident stops the parked Claude process of a Runtime home, keyed
// like the Operation's LINGER_CLAUDE_SESSION_ROOT.
func retireClaudeResident(home string) error {
	return native.StopParkedClaudeResidentForCredentials(filepath.Join(home, "sessions"))
}

// retireAntigravityResident stops the parked Antigravity process of a Runtime
// home before its seeded credentials or settings change.
func retireAntigravityResident(home string) error {
	return native.StopParkedAntigravityResidentForHome(home)
}

// codexDirectLocalTools gives Codex the Daemon's own computer and browser
// tools as plain function tools, as Codex's computer-use plugin does with its
// REPL: outside code mode and never deferred. A call is then a JSON function
// call, not a script that wraps each tool in text(await tools.mcp__...).
func codexDirectLocalTools(mcpConfig json.RawMessage, localTools []string) (json.RawMessage, error) {
	if len(mcpConfig) == 0 || len(localTools) == 0 {
		return mcpConfig, nil
	}
	var parsed map[string]any
	if err := json.Unmarshal(mcpConfig, &parsed); err != nil {
		return nil, fmt.Errorf("Codex MCP configuration is invalid: %w", err)
	}
	servers, _ := parsed["mcpServers"].(map[string]any)
	for _, tool := range localTools {
		name, _, ok := strings.Cut(strings.TrimPrefix(tool, "mcp__"), "__")
		if settings, found := servers[name].(map[string]any); ok && found {
			settings["omit_tools_from"] = []any{"code_mode", "deferred"}
		}
	}
	return json.Marshal(parsed)
}

// prepareCodexHooks readies a Context's CODEX_HOME for managed Codex hooks:
// when review is enabled, execpolicy rules and MCP prompt overrides; for either
// review or stop hooks, the loopback Daemon hook endpoint and config.
func prepareCodexHooks(codexHome string, teamhubCommands []permission.TeamHubCommand, mcpConfig json.RawMessage, review, stop, readOnlySweep bool) (*permission.CodexHook, json.RawMessage, error) {
	if review || readOnlySweep {
		rules := permission.CodexRules(teamhubCommands)
		if readOnlySweep {
			rules = permission.CodexReadOnlySweepRules()
		}
		if err := permission.CodexWriteRules(codexHome, rules); err != nil {
			return nil, nil, fmt.Errorf("write Codex permission rules: %w", err)
		}
		var err error
		mcpConfig, err = permission.CodexPromptMCPTools(mcpConfig)
		if err != nil {
			return nil, nil, fmt.Errorf("Codex MCP configuration is invalid: %w", err)
		}
	}
	endpoint, err := permission.CodexSharedEndpoint()
	if err != nil {
		return nil, nil, fmt.Errorf("start Codex hook endpoint: %w", err)
	}
	executable, err := os.Executable()
	if err != nil {
		return nil, nil, fmt.Errorf("locate the Daemon for the Codex hook: %w", err)
	}
	return &permission.CodexHook{
		Endpoint:          endpoint,
		Config:            endpoint.HooksConfigFor(executable, review || readOnlySweep, stop),
		ReviewPermissions: review || readOnlySweep,
		StopHook:          stop,
		ReadOnlySweep:     readOnlySweep,
	}, mcpConfig, nil
}

var byorAlwaysScrubbedSecretKeys = map[string]struct{}{
	"AWS_ACCESS_KEY_ID":              {},
	"AWS_SECRET_ACCESS_KEY":          {},
	"AWS_SESSION_TOKEN":              {},
	"AWS_SECURITY_TOKEN":             {},
	"GITHUB_TOKEN":                   {},
	"GH_TOKEN":                       {},
	"GITLAB_TOKEN":                   {},
	"NPM_TOKEN":                      {},
	"PYPI_TOKEN":                     {},
	"GOOGLE_APPLICATION_CREDENTIALS": {},
	"DOCKER_AUTH_CONFIG":             {},
	"OPENAI_API_KEY":                 {},
	"ANTHROPIC_API_KEY":              {},
	"AZURE_OPENAI_API_KEY":           {},
}

// scrubBYORUnrelatedSecrets enforces per-runtime credential scoping for BYOR
// ACP subprocesses: only the selected runtime's own declared APIKeyEnv entries
// may pass through, while unrelated cloud/Git/provider keys are removed.
func scrubBYORUnrelatedSecrets(providerType string, vars map[string]string) map[string]string {
	if len(vars) == 0 {
		return vars
	}
	allowedForSelf := map[string]struct{}{}
	otherBYORKeys := map[string]struct{}{}
	for _, spec := range native.BYORSpecs {
		for _, key := range spec.APIKeyEnv {
			upper := strings.ToUpper(key)
			if spec.Kind == providerType {
				allowedForSelf[upper] = struct{}{}
			} else {
				otherBYORKeys[upper] = struct{}{}
			}
		}
	}
	out := make(map[string]string, len(vars))
	for k, v := range vars {
		upper := strings.ToUpper(k)
		if _, own := allowedForSelf[upper]; own {
			out[k] = v
			continue
		}
		if _, other := otherBYORKeys[upper]; other {
			continue
		}
		if _, blocked := byorAlwaysScrubbedSecretKeys[upper]; blocked {
			continue
		}
		if strings.HasPrefix(upper, "AWS_") {
			continue
		}
		out[k] = v
	}
	return out
}

func buildOperationSandboxPolicy(
	spec OperationSpec,
	readOnlySweep bool,
	hostHome, runtimeHomePath, operationTempPath, sandboxHelper, stateDir, desktopBridgeSocket string,
	logger *slog.Logger,
) (*sandbox.Policy, sandbox.ApplyOptions) {
	if spec.OperationKind != "run.start" {
		return nil, sandbox.ApplyOptions{}
	}
	var readOnlyPaths []string
	if spec.WorkingDirectory != "" && filepath.IsAbs(spec.WorkingDirectory) {
		if readOnlySweep {
			readOnlyPaths = append(readOnlyPaths, spec.WorkingDirectory)
		}
		teamhubCLIDir := filepath.Join(spec.WorkingDirectory, ".teamhub", "cli")
		if _, err := os.Lstat(teamhubCLIDir); err == nil {
			readOnlyPaths = append(readOnlyPaths, teamhubCLIDir)
		}
	}
	if runtimeHomePath != "" && filepath.IsAbs(runtimeHomePath) {
		switch spec.Provider {
		case "codex":
			if readOnlySweep {
				readOnlyPaths = append(readOnlyPaths, runtimeHomePath)
			} else {
				for _, rel := range []string{"config.toml", "hooks.json", "rules"} {
					candidate := filepath.Join(runtimeHomePath, rel)
					if _, err := os.Lstat(candidate); err == nil {
						readOnlyPaths = append(readOnlyPaths, candidate)
					}
				}
			}
		case "claude":
			if readOnlySweep {
				readOnlyPaths = append(readOnlyPaths, runtimeHomePath)
			} else if settings := filepath.Join(runtimeHomePath, "settings.json"); pathExists(settings) {
				readOnlyPaths = append(readOnlyPaths, settings)
			}
		case "gemini", "cursor", "opencode", "hermes":
			readOnlyPaths = append(readOnlyPaths, localworkspace.BYORManagedReadOnlyPaths(spec.Provider, runtimeHomePath)...)
		}
	}
	var writablePaths []string
	if operationTempPath != "" && filepath.IsAbs(operationTempPath) {
		writablePaths = append(writablePaths, operationTempPath)
	}
	if !readOnlySweep {
		if spec.WorkingDirectory != "" && filepath.IsAbs(spec.WorkingDirectory) {
			writablePaths = append(writablePaths, spec.WorkingDirectory)
		}
		if runtimeHomePath != "" && filepath.IsAbs(runtimeHomePath) {
			writablePaths = append(writablePaths, runtimeHomePath)
		}
	}
	var helperArgs []string
	if sandboxHelper != "" {
		helperArgs = []string{"sandbox-exec"}
	}
	basePolicy := sandbox.Policy{
		ReadOnlySweep: readOnlySweep,
		ReadOnlyPaths: readOnlyPaths,
		WritablePaths: writablePaths,
		DeniedPaths:   sandbox.DefaultSensitivePathsWithEnv(hostHome, spec.Environment),
	}.WithDesktopBridgeIsolation(stateDir, desktopBridgeSocket)
	policy := &basePolicy
	opts := sandbox.ApplyOptions{
		HelperExecutable:  sandboxHelper,
		HelperLeadingArgs: helperArgs,
		Logger:            logger,
	}
	return policy, opts
}

func deleteCaseInsensitiveKeys(values map[string]string, names ...string) {
	for key := range values {
		for _, target := range names {
			if strings.EqualFold(key, target) {
				delete(values, key)
				break
			}
		}
	}
}

func applyClaudeExternalGatewayEnv(env map[string]string, gw *ExternalGatewayBinding) map[string]string {
	if gw == nil || strings.TrimSpace(gw.AnthropicBaseURL) == "" {
		return env
	}
	out := cloneEnvironment(env)
	if out == nil {
		out = make(map[string]string, 2)
	}
	deleteCaseInsensitiveKeys(out, "ANTHROPIC_BASE_URL", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN")
	out["ANTHROPIC_BASE_URL"] = strings.TrimRight(strings.TrimSpace(gw.AnthropicBaseURL), "/")
	out["ANTHROPIC_API_KEY"] = strings.TrimSpace(gw.AttributionKey)
	return out
}

func applyCodexExternalGatewayConfig(env map[string]string, configArgs []string, gw *ExternalGatewayBinding) (map[string]string, []string) {
	if gw == nil || strings.TrimSpace(gw.OpenAIBaseURL) == "" {
		return env, configArgs
	}
	providerKey := strings.TrimSpace(gw.CodexProviderKey)
	if providerKey == "" {
		providerKey = "extgw_magpie"
	}
	baseURL := strings.TrimRight(strings.TrimSpace(gw.OpenAIBaseURL), "/")
	outEnv := cloneEnvironment(env)
	if outEnv == nil {
		outEnv = make(map[string]string, 1)
	}
	deleteCaseInsensitiveKeys(outEnv, "OPENAI_BASE_URL", "OPENAI_API_KEY", "LINGER_GATEWAY_API_KEY")
	outEnv["LINGER_GATEWAY_API_KEY"] = strings.TrimSpace(gw.AttributionKey)
	outArgs := append(slices.Clone(configArgs),
		"--config", fmt.Sprintf("model_provider=%q", providerKey),
		"--config", fmt.Sprintf("model_providers.%s.name=%q", providerKey, "Magpie"),
		"--config", fmt.Sprintf("model_providers.%s.base_url=%q", providerKey, baseURL),
		"--config", fmt.Sprintf("model_providers.%s.wire_api=%q", providerKey, "responses"),
		"--config", fmt.Sprintf("model_providers.%s.env_key=%q", providerKey, "LINGER_GATEWAY_API_KEY"),
	)
	return outEnv, outArgs
}

func applyBYORExternalGatewayEnv(providerType string, env map[string]string, gw *ExternalGatewayBinding) map[string]string {
	if gw == nil {
		return env
	}
	switch providerType {
	case "opencode":
		if strings.TrimSpace(gw.OpenAIBaseURL) == "" {
			return env
		}
		out := cloneEnvironment(env)
		if out == nil {
			out = make(map[string]string, 1)
		}
		deleteCaseInsensitiveKeys(out, "OPENCODE_API_KEY", "LINGER_GATEWAY_API_KEY")
		out["LINGER_GATEWAY_API_KEY"] = strings.TrimSpace(gw.AttributionKey)
		return out
	case "gemini":
		if strings.TrimSpace(gw.GeminiBaseURL) == "" {
			return env
		}
		out := cloneEnvironment(env)
		if out == nil {
			out = make(map[string]string, 2)
		}
		deleteCaseInsensitiveKeys(out, "GOOGLE_GEMINI_BASE_URL", "GEMINI_API_KEY", "GOOGLE_API_KEY")
		out["GOOGLE_GEMINI_BASE_URL"] = strings.TrimRight(strings.TrimSpace(gw.GeminiBaseURL), "/")
		out["GEMINI_API_KEY"] = strings.TrimSpace(gw.AttributionKey)
		return out
	default:
		// Tier 2 / direct-only runtimes (hermes, cursor) are never mutated.
		return env
	}
}

func pathExists(path string) bool {
	_, err := os.Lstat(path)
	return err == nil
}

// ReviewsPermissions reports whether this Operation answers the Runtime's own
// permission prompts through the Runtime permission review. Agent Service
// declares it per Run; session and preparation Operations never prompt.
func (spec OperationSpec) ReviewsPermissions() bool {
	return spec.PermissionReview && spec.OperationKind == "run.start"
}

// UsesStopHook reports whether this Operation asks Agent Service before a
// Runtime finishes its turn.
func (spec OperationSpec) UsesStopHook() bool {
	return spec.StopHook && spec.OperationKind == "run.start"
}
