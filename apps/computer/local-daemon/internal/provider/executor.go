package provider

import (
	"cmp"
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
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/redact"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/runcommunication"
	localworkspace "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
)

const operationMCPPrepareKind = "internal.mcp.prepare"

// This input-free run.start parks a Provider for the Context's next Run.
const operationProviderPrepareKind = "internal.provider.prepare"

// reasoningFlushDelay bounds how long Executor waits for a newline or closing
// heading before publishing buffered single-line thinking as its title.
const reasoningFlushDelay = 1500 * time.Millisecond

// PluginSkills is a snapshot of successfully mounted Computer-local Skills.
type PluginSkills struct {
	Root   string
	Prompt string
	Digest string
}

// ErrUIAdvisorKVUnsafe indicates that an out-of-band UI Advisor model call was
// intentionally skipped so a single-slot local inference engine does not evict
// the active Operation's conversation KV cache.
var ErrUIAdvisorKVUnsafe = errors.New("UI advisor skipped to preserve single-slot KV cache")

// OperationSpec binds one admitted operation to its runtime and negotiated features.
type OperationSpec struct {
	PluginSkills  PluginSkills
	Communication *runcommunication.Client `json:"-"`
	// PrepareRunCommunicationShape marks a Room provider prepare whose eventual
	// run.start is eligible for the managed run-communication MCP shape.
	PrepareRunCommunicationShape  bool         `json:"-"`
	OnAntigravityCredentialPinned func(string) `json:"-"`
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
	// OnBackgroundWaiting is called whenever the native Runtime enters
	// waiting_background so local desktop overlays can release promptly.
	OnBackgroundWaiting func() `json:"-"`
	// SupportsPrestartRuntimeStages enables queued retry and compaction observations.
	SupportsPrestartRuntimeStages bool
	// SupportsActivityProgress enables structured progress metadata on activity events.
	SupportsActivityProgress bool
	// SupportsModelResponseTelemetry enables optional engine, native timing, and
	// KV cache telemetry fields on model.responded wire events.
	SupportsModelResponseTelemetry bool
	// SupportsModelResponseTruncation enables optional truncated_reason on
	// model.responded wire events when negotiated via service_features.
	SupportsModelResponseTruncation bool
	// SupportsModelResponsePromptCache enables optional prompt_cache_ttl_seconds
	// and prompt_cache_expires_at on model.responded wire events when negotiated.
	SupportsModelResponsePromptCache bool
	// TeamHubCLIBin is the bundled TeamHub CLI directory; its command manifest
	// names the TeamHub commands that run without review.
	TeamHubCLIBin                           string
	PrepareNativeResume                     *native.NativeResumeMeasurement
	OperationKind                           string
	Provider                                string
	ExecutablePath                          string
	AccountEmail                            string
	AccountKeyHash                          string                                          `json:"-"`
	AccountIdentityKnown                    bool                                            `json:"-"`
	AntigravityLoginSource                  localworkspace.AntigravityCredentialStorageMode `json:"-"`
	AntigravityFileRetry                    bool                                            `json:"-"`
	AntigravityFileLogin                    localworkspace.AntigravityFileLogin             `json:"-"`
	ExecutableOverride                      string
	ExecutableOverrideSource                string
	WorkingDirectory, CLIWorkspaceDirectory string
	WorktreeIsolation                       *WorktreeBinding
	Model                                   string
	RequestedModel                          string
	DefaultModel                            string
	OfferedModels                           []string
	LocalEngine                             string
	PrefillProgress                         string
	PiUIBudget                              string
	PluginID                                string
	PluginName                              string
	PluginArgs                              []string
	CheckPluginGrant                        func(newProcess bool) bool `json:"-"`
	IsLocalPiProxy                          func(string) bool
	Prompt                                  string
	RuntimeDirectives                       *RuntimeDirectives
	ResumeSessionID                         string
	PreviousSession                         *PreviousSession
	Timeout                                 time.Duration
	Environment                             map[string]string
	ExtraArgs                               []string
	CustomArgs                              []string
	MCPConfig, MCPRelays                    json.RawMessage
	LocalVaultIDs                           []string
	MCPReady                                func(context.Context) error
	TrustedLocalMCPTools                    []string
	// InferencePriority optionally tags managed Kit Pi requests with
	// X-Skydive-Priority ("foreground" or "background").
	InferencePriority string
	// ColdCachePreviousContext applies only to a fresh retry requested by this Daemon.
	ColdCachePreviousContext bool
	// OnSessionStarted observes native turn starts and successful results, including
	// session IDs assigned by the runtime. It may be called more than once.
	OnSessionStarted func(sessionID string)
	// LocalEvidence describes the target of a local browser or desktop
	// call for the permission review.
	LocalEvidence func(ctx context.Context, tool, input string) *permission.Evidence
	// LocalAllowed reports whether a local browser or desktop call runs
	// without review.
	LocalAllowed    func(tool, input string) bool
	WaitingForHuman func() bool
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
	// StaticPrefixBytes is the byte length of the static prefix in SystemPrompt
	// immediately before StaticPrefixEndMarker was stripped; zero when no
	// marker was present or the static prefix was empty.
	StaticPrefixBytes int
	// SkillsIndexed reports that SystemPrompt already embeds the minimal Pi
	// skill index so the native Pi adapter must not append a duplicate block.
	SkillsIndexed         bool
	BaseInstructions      *string
	DeveloperInstructions *string
	TaskID                string
	ExecutionRunRef       string
	RegistrationID        string
	DaemonVersion         string
	CodexVersion          string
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
	// GitGateway optionally binds this Operation to a host-side loopback
	// scoped Git & GitHub capability lease (never exposing host PAT/SSH/Keychain).
	GitGateway *GitGatewayBinding
	// Ephemeral marks an isolated incognito/ephemeral session so local oMLX
	// requests send X-oMLX-Cache: off and neither read nor write prefix cache.
	Ephemeral bool
	// OMLXController bridges a managed loopback oMLX backend into Pi turns for
	// per-request prefill progress polling and single-request abort.
	OMLXController native.OMLXRequestController `json:"-"`
	// UIAdvisor runs a bounded, stateless out-of-band reasoning escalation for
	// Computer-Use and Browser-Use when an Operation hits a complex fork or
	// repeated impasse.
	UIAdvisor func(ctx context.Context, instructions, input string) (string, error) `json:"-"`
}

// ExternalGatewayBinding holds the capability-scoped loopback proxy endpoints
// minted by the Daemon for a single Tier 1 Harness Operation.
type ExternalGatewayBinding struct {
	ProviderID             string
	CodexProviderKey       string
	OpenAIBaseURL          string
	TokenlessOpenAIBaseURL string
	AnthropicBaseURL       string
	GeminiBaseURL          string
	AttributionKey         string
	CapabilityToken        string
	AirlockActive          bool
	VaultSessionID         string
	// SkipNativeOAuth suppresses copying host native credentials into an isolated
	// BYOR runtime home (e.g. Gemini oauth_creds.json, OpenCode auth.json) and
	// purges stale copies so explicit gateway authentication wins.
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
	// UIFeaturesJSON holds the canonical JSON-encoded rollout toggles from
	// computerconfig.UIFeatures.EncodeJSON() forwarded to the managed Pi extension.
	UIFeaturesJSON string
	// DisableMicroPrefix reverts the Daemon's local Pi compact skill-index
	// cutoff back to 16K when the micro_prefix rollout flag is off.
	DisableMicroPrefix bool
	// QuotaCooldown tracks account-level quota cooldowns for single-account
	// subscription runtimes so burst dispatches fail fast during cooldown.
	QuotaCooldown *QuotaCooldownTracker
	// AntigravityQuotaInspector is shared with the read-only vault handler.
	AntigravityQuotaInspector *AntigravityAccountInspector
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

// PiSessionHasHistory reports whether the Pi session for spec already has
// persisted conversation history on disk. Resolution and I/O errors fail closed
// (true) so speculative cold-Room warm-ups stay conservative.
func (e Executor) PiSessionHasHistory(spec OperationSpec) bool {
	if spec.Provider != "pi" {
		return false
	}
	env := cloneEnvironment(spec.Environment)
	if env == nil {
		env = make(map[string]string, 1)
	}
	hasRoot := false
	for k, v := range env {
		if strings.EqualFold(k, "LINGER_PI_SESSION_ROOT") && strings.TrimSpace(v) != "" {
			hasRoot = true
			break
		}
	}
	if !hasRoot {
		homePath, err := localworkspace.RuntimeHomePath(e.RuntimeHomeRoot, localworkspace.RuntimeHomeIdentity{
			TenantID: spec.TenantID, OwnerActorID: spec.OwnerActorID, AgentID: spec.AgentID,
			ScopeID: spec.ScopeID, ProviderType: spec.Provider,
		})
		if err != nil {
			return true
		}
		env["LINGER_PI_SESSION_ROOT"] = filepath.Join(homePath, "sessions")
	}
	return native.PiSessionHasHistory(
		native.Profile{Env: env},
		native.RunSpec{
			Dir:             spec.WorkingDirectory,
			ResumeID:        spec.ResumeSessionID,
			AssignSessionID: spec.CreateProviderSessionID,
		},
	)
}

type Result struct {
	Diagnostics native.RuntimeFailureDiagnostics
	FailureCode string
	// ModelLoadFailed says the Daemon could not load a local model before
	// the Runtime started. The cause is this Computer's resources, not a
	// provider refusing the model, so the model is not rejected.
	ModelLoadFailed bool
	// Retryable reports that a failed operation encountered transient local
	// resource contention (such as MemoryArbiter admission refusal) and is
	// safe to retry shortly.
	Retryable bool
	// ModelRejected says the Runtime explicitly rejected the requested model
	// ID itself, so the Daemon can evict stale catalog entries.
	ModelRejected bool
	// OfferedModelsCount records the offered-model count observed by the
	// Runtime when FailureCode is model_not_offered, if known.
	OfferedModelsCount      *int
	NativeResume            *native.NativeResumeMeasurement
	LastUsage               map[string]native.TokenCount
	CompactionCount         *int64
	CompactionPreTokens     *int64
	CompactionPostTokens    *int64
	CompactionFallbackModel string
	CleanupConfirmed        bool
	CleanupUnconfirmed      bool
	Status                  string
	Output                  string
	Error                   string
	PublicDetail            string
	Warnings                []string
	SessionID               string
	Usage                   map[string]native.TokenCount
	TurnID                  string
	// PreparedParked reports whether a Provider prepare left its process parked.
	PreparedParked bool
	// QuotaLimit is populated when a subscription runtime hits quota/rate limits
	// with no healthy failover profile remaining.
	QuotaLimit *QuotaLimitEvent
	// CooldownBlocked reports that the operation failed fast against an active
	// provider quota cooldown without spawning a provider subprocess.
	CooldownBlocked bool
	// AccountEmail holds strictly non-secret active account email observed for
	// the operation when relevant to diagnostics (e.g. Antigravity quota/auth).
	AccountEmail string
	// AccountIdentityKnown reports that AccountEmail (even when empty) was
	// authoritatively resolved for the operation's effective account, so callers
	// must not backfill from stale discovery or host account metadata.
	AccountIdentityKnown bool `json:"-"`
	// ExecutableOverride and ExecutableOverrideSource carry sanitized metadata
	// when the operation ran through an explicit custom executable override.
	ExecutableOverride       string
	ExecutableOverrideSource string
}

type Execution struct {
	interactions *native.HumanInteractionBridge
	Result       <-chan Result
	ready        chan struct{}
	readyOnce    sync.Once
	mu           sync.Mutex
	inputMu      sync.Mutex
	session      *native.Run
	done         bool
}

func (e *Execution) markReady() {
	e.readyOnce.Do(func() {
		close(e.ready)
	})
}

// WaitingForHuman reports whether this execution is currently blocked awaiting
// human approval or interactive input via its native interaction bridge (and
// not running automated machine requests such as stop hooks or machine
// permission reviews).
func (e *Execution) WaitingForHuman() bool {
	if e == nil {
		return false
	}
	e.mu.Lock()
	bridge, done := e.interactions, e.done
	e.mu.Unlock()
	if bridge == nil || done {
		return false
	}
	return bridge.WaitingForHuman()
}

// HasActiveMachineInteraction reports whether this execution currently has an
// automated non-human bridge request (such as a stop hook or machine
// permission review) in flight.
func (e *Execution) HasActiveMachineInteraction() bool {
	if e == nil {
		return false
	}
	e.mu.Lock()
	bridge, done := e.interactions, e.done
	e.mu.Unlock()
	if bridge == nil || done {
		return false
	}
	return bridge.HasActiveMachineRequest()
}

type SteerError struct {
	Effect       string
	Reason       string
	ActualTurnID string
	Message      string
}

func (spec OperationSpec) reportsTurnStart() bool {
	return native.Supports(spec.Provider)
}

// PrepareProvider is the run.start of spec without input: it parks a Codex,
// Claude, Pi, or Antigravity process for the spec's session without submitting
// a turn. The Run's attachments, its MCP servers and prompt, are connected
// when the Run adopts the process, so a prepare carries none. A compatible
// resident is left parked as it is.
func (e Executor) PrepareProvider(ctx context.Context, spec OperationSpec) (Result, error) {
	if spec.Provider != "codex" && spec.Provider != "claude" && spec.Provider != "pi" && spec.Provider != "antigravity" && spec.Provider != "acp" {
		return Result{}, errors.New("provider prepare is supported only for Codex, Claude, Pi, Antigravity, and ACP")
	}
	spec.OperationKind = operationProviderPrepareKind
	spec.Prompt = ""
	spec.MCPConfig = nil
	spec.MCPReady = nil
	spec.TrustedLocalMCPTools = nil
	spec.LocalEvidence = nil
	spec.LocalAllowed = nil
	spec.WaitingForHuman = nil
	spec.ResolveComputerTarget = nil
	spec.RegisterToolReviewer = nil
	// The daemon marks only Room prepares that will carry run communication.
	// Re-apply the runtime and policy gates here before passing the signal to
	// the native adapter so ordinary provider prepares remain unmodified.
	prepareRunCommunicationShape := spec.PrepareRunCommunicationShape &&
		native.RuntimeSupportsRunCommunication(spec.Provider) &&
		permission.PolicyModeFromEnv(spec.Environment) == permission.PolicyModeDefault
	spec.PrepareRunCommunicationShape = prepareRunCommunicationShape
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
	bridge, done := e.interactions, e.done
	e.mu.Unlock()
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
	session, done := e.session, e.done
	e.mu.Unlock()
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
	releaseGitGateway := func() {}
	if spec.GitGateway != nil && spec.GitGateway.Release != nil {
		origRelease := spec.GitGateway.Release
		var once sync.Once
		safeRelease := func() { once.Do(origRelease) }
		bound := *spec.GitGateway
		bound.Release = safeRelease
		spec.GitGateway = &bound
		releaseGitGateway = safeRelease
	}
	started := false
	defer func() {
		if !started {
			releaseExternalGateway()
			releaseGitGateway()
		}
	}()
	if emit == nil {
		return nil, errors.New("provider executor requires an event emitter")
	}
	if strings.TrimSpace(spec.Provider) == "" || strings.TrimSpace(spec.ExecutablePath) == "" {
		return nil, errors.New("provider and executable path are required")
	}
	spec.Provider = strings.TrimSpace(spec.Provider)
	spec.ExecutablePath = strings.TrimSpace(spec.ExecutablePath)
	if spec.WorkingDirectory == "" {
		return nil, errors.New("working directory is required")
	}
	if permission.PolicyModeFromEnv(spec.Environment) == permission.PolicyModeReadOnlySweep {
		resolvedExe, err := ResolveAndValidateReadOnlySweepRuntime(spec.Provider, spec.ExecutablePath, spec.CodexVersion, spec.Environment)
		if err != nil {
			return nil, err
		}
		if resolvedExe != "" {
			spec.ExecutablePath = resolvedExe
		}
	}
	// For isolated dsh operations without an external gateway, defer Air-Gap
	// preflight to startSingle after PrepareBYORRuntimeHomeWithOptions builds
	// the final managed DSH_HOME and overlay patch so stripped host routes
	// never bypass Air-Gapped Mode.
	if spec.Provider != "dsh" || spec.ExternalGateway != nil || e.RuntimeHomeRoot == "" {
		if execution := airgapBlockedExecution(spec); execution != nil {
			return execution, nil
		}
	}
	if spec.Provider == "antigravity" {
		login, err := recheckAntigravityLogin(ctx, e.TempBase, spec.ExecutablePath, spec.Environment, spec.AntigravityFileLogin, spec.AntigravityFileRetry)
		if err != nil {
			return nil, err
		}
		if login.LoginSource != "" {
			spec.AntigravityLoginSource, spec.AntigravityFileLogin = login.LoginSource, login.FileLogin
			spec.AccountEmail, spec.AccountKeyHash = SanitizePublicAccountEmail(login.AccountEmail), login.AccountKeyHash
			spec.AccountIdentityKnown = login.AccountIdentityKnown || spec.AccountEmail != "" || spec.AccountKeyHash != ""
		}
	}
	pinned := pinOperationIdentityStart(e, spec)
	if spec.OnAntigravityCredentialPinned != nil {
		spec.OnAntigravityCredentialPinned(pinned.credFingerprint)
	}
	if !pinned.checkProjectedLogin {
		if blocked := e.checkQuotaCooldown(ctx, spec, pinned); blocked != nil {
			return blocked, nil
		}
	}
	exec, err := e.startSingle(ctx, spec, emit, pinned)
	if err == nil {
		started = true
	}
	return exec, err
}

func (e Executor) checkQuotaCooldown(ctx context.Context, spec OperationSpec, pinned pinnedOperationIdentity) *Execution {
	// With a fallback key, either login could be active. Only the session
	// handshake can resolve that ambiguity without sending a model prompt.
	if spec.OperationKind == "run.start" && spec.ExternalGateway == nil && e.QuotaCooldown != nil && IsSubscriptionRuntime(spec.Provider) &&
		(spec.Provider != "antigravity" || native.AntigravityAPIKeyScope(spec.Environment) == "") {
		login := pinned.connectionLogin(spec, false)
		if scopeKey, active, cooling := e.checkLoginQuota(ctx, login, pinned); cooling {
			return buildQuotaCooldownBlockedExecution(e, login, scopeKey, active)
		}
	}
	return nil
}

func (e Executor) startSingle(ctx context.Context, spec OperationSpec, emit EmitFunc, pinned pinnedOperationIdentity) (*Execution, error) {
	var ownedPiOverlayDir string
	var piExtGwOverlayDir string
	var dshOverlayStage *dshReadOnlyStage
	var dshManagedProfileLease *localworkspace.DSHManagedProfileLease
	var keepDSHLeaseForUnconfirmedExit atomic.Bool
	var dshOverlayPatchPath string
	var dshBridgeModulePath string
	var releaseGatewayOnce sync.Once
	releaseGateway := func() {
		releaseGatewayOnce.Do(func() {
			if spec.ExternalGateway != nil && spec.ExternalGateway.Release != nil {
				spec.ExternalGateway.Release()
			}
			if spec.GitGateway != nil && spec.GitGateway.Release != nil {
				spec.GitGateway.Release()
			}
			// If shutdown ended with ExitUnconfirmed, ownership of the active
			// generation lease was handed off to the native exit reaper so GC
			// cannot delete the generation while the child may still be alive.
			if dshManagedProfileLease != nil && !keepDSHLeaseForUnconfirmedExit.Load() {
				_ = dshManagedProfileLease.Close()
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
			if dshOverlayStage != nil {
				_ = dshOverlayStage.Close()
			}
		}
	}()

	newBackend := e.NewBackend
	logger := e.Logger
	if logger == nil {
		logger = slog.Default()
	}
	readOnlySweep := permission.PolicyModeFromEnv(spec.Environment) == permission.PolicyModeReadOnlySweep
	if readOnlySweep {
		resolvedExe, err := ResolveAndValidateReadOnlySweepRuntime(spec.Provider, spec.ExecutablePath, spec.CodexVersion, spec.Environment)
		if err != nil {
			return nil, err
		}
		if resolvedExe != "" {
			spec.ExecutablePath = resolvedExe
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
	if spec.Provider == "antigravity" && spec.AntigravityFileRetry && spec.AntigravityLoginSource != localworkspace.AntigravityStorageAPIKey {
		// A recovered OAuth connection must not reuse a parked key session.
		removeAntigravityAPIKeys(environment)
	}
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
		// macOS's default shell (/bin/zsh) ignores TMPDIR for here-documents
		// (<<EOF), here-strings (<<<), and =(...) process substitutions,
		// defaulting to /tmp/zsh which Seatbelt denies. Route TMPPREFIX into
		// OperationTemp so zsh scratch files stay inside WritablePaths.
		deleteCaseInsensitiveKeys(environment, "TMPPREFIX")
		environment["TMPPREFIX"] = filepath.Join(operationTemp.Path, "zsh")
		if spec.Provider == "claude" {
			// Claude Code ignores TMPDIR for its /tmp/claude-<uid> bash scratch
			// directory unless CLAUDE_CODE_TMPDIR is set; routing it into
			// OperationTemp keeps Bash tool execution inside WritablePaths.
			deleteCaseInsensitiveKeys(environment, "CLAUDE_CODE_TMPDIR")
			environment["CLAUDE_CODE_TMPDIR"] = operationTemp.Path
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
		runtimeHome, err = localworkspace.PrepareCodexRuntimeHome(ctx, e.RuntimeHomeRoot, localworkspace.RuntimeHomeIdentity{
			TenantID: spec.TenantID, OwnerActorID: spec.OwnerActorID, AgentID: spec.AgentID,
			ScopeID: spec.ScopeID, ProviderType: spec.Provider,
		}, localworkspace.CodexHomeOptions{
			SharedHome:       sharedHome,
			UserHome:         environment["HOME"],
			CodexVersion:     spec.CodexVersion,
			ReadOnlySweep:    readOnlySweep,
			WorkingDirectory: spec.WorkingDirectory,
			PluginSkillRoot:  spec.PluginSkills.Root,
		}, logger, e.CodexModelSessionHome)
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
	var piSourceAgentDir string
	var piSweepAgentDir string
	if spec.Provider == "pi" {
		var err error
		environment, err = localworkspace.PiSourceEnvironment(environment)
		if err == nil {
			piSourceAgentDir = environment["PI_CODING_AGENT_DIR"]
		}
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
		} else if err == nil && readOnlySweep && operationTemp != nil && operationTemp.Path != "" {
			sweepAgentDir := filepath.Join(operationTemp.Path, "pi-sweep-agent")
			err = localworkspace.PreparePiReadOnlySweepOverlay(sweepAgentDir, piSourceAgentDir)
			if err == nil {
				environment["PI_CODING_AGENT_DIR"] = sweepAgentDir
				piSweepAgentDir = sweepAgentDir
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
		if readOnlySweep && operationTemp != nil && operationTemp.Path != "" {
			sweepSessions := filepath.Join(operationTemp.Path, "pi-sweep-sessions")
			if mkErr := os.MkdirAll(sweepSessions, 0o700); mkErr != nil {
				_ = runtimeHome.Close()
				_ = operationTemp.Close()
				return nil, mkErr
			}
			environment["LINGER_PI_SESSION_ROOT"] = sweepSessions
		} else {
			environment["LINGER_PI_SESSION_ROOT"] = filepath.Join(runtimeHome.Path, "sessions")
		}
		for k := range environment {
			if strings.EqualFold(k, native.PiPrefillProgressEnvKey) ||
				strings.EqualFold(k, native.PiUIBudgetEnvKey) ||
				strings.EqualFold(k, native.PiOMLXCacheOffEnvKey) ||
				strings.EqualFold(k, native.PiSkydivePriorityEnvKey) {
				delete(environment, k)
			}
		}
		if spec.OperationKind == "run.start" || spec.OperationKind == operationProviderPrepareKind {
			if spec.SupportsActivityProgress && spec.PrefillProgress != "" {
				environment[native.PiPrefillProgressEnvKey] = spec.PrefillProgress
			}
			if spec.PiUIBudget != "" {
				environment[native.PiUIBudgetEnvKey] = spec.PiUIBudget
			}
			effectiveModel := strings.TrimSpace(spec.Model)
			if effectiveModel == "" || effectiveModel == "default" || effectiveModel == "pi-default" {
				effectiveModel = strings.TrimSpace(spec.DefaultModel)
			}
			if priority := native.NormalizeSkydivePriority(spec.InferencePriority); priority != "" && native.IsManagedLocalKitModel(effectiveModel) {
				environment[native.PiSkydivePriorityEnvKey] = priority
			}
		}
		if spec.Ephemeral && (native.IsOMLXLocalEngine(spec.LocalEngine) || native.IsOMLXPiModel(spec.Model)) {
			environment[native.PiOMLXCacheOffEnvKey] = "1"
		}
		localModel := native.IsLocalOMLXModel(spec.Model, spec.LocalEngine) ||
			strings.HasPrefix(strings.ToLower(strings.TrimSpace(spec.Model)), "localmodels-")
		privacy := map[string]any{
			"local_only":      localModel,
			"memory_excluded": spec.Ephemeral,
		}
		if spec.ExternalGateway != nil {
			privacy["airlock"] = spec.ExternalGateway.AirlockActive
			privacy["boundary"] = "airlock"
		} else if localModel {
			privacy["boundary"] = "local_only"
		} else {
			privacy["boundary"] = "cloud"
		}
		if encoded, marshalErr := json.Marshal(privacy); marshalErr == nil {
			environment["LINGER_PI_COMPACTION_PRIVACY"] = string(encoded)
		}
	}
	if e.RuntimeHomeRoot != "" && spec.Provider == "antigravity" {
		pinned.projectedAdoption = resolveAntigravityAdoptedAccountHash(e.QuotaCooldown, spec, pinned)
		antigravityHome, antigravityErr := prepareAntigravityOperationHome(ctx, e.RuntimeHomeRoot, environment, spec, pinned, pinned.projectedAdoption, readOnlySweep, native.StopParkedAntigravityResidentForHome)
		if antigravityErr != nil {
			if operationTemp != nil {
				_ = operationTemp.Close()
			}
			return nil, antigravityErr
		}
		runtimeHome = antigravityHome
	}
	var dshEffectiveModel string
	var dshEffectiveDefaultModel string
	var dshExpectedProviderID string
	if e.RuntimeHomeRoot != "" && native.IsBYORACPRuntime(spec.Provider) {
		var byorOpts localworkspace.BYORHomeOptions
		if spec.Provider == "dsh" {
			if readOnlySweep {
				byorOpts.DSHReadOnlySweep = true
				byorOpts.DSHWithoutNativeWebTools = true
				byorOpts.DSHAllowHostPlugins = false
			} else {
				byorOpts.DSHWithoutNativeWebTools = spec.WithoutNativeWebTools
				if dshSettings, settingsErr := localworkspace.ReadDSHSettings(e.StateDirectory); settingsErr == nil {
					byorOpts.DSHAllowHostPlugins = dshSettings.AllowHostPlugins
				}
				if lease, leaseErr := localworkspace.AcquireActiveDSHManagedProfileLease(e.StateDirectory); leaseErr != nil {
					logger.Warn("dsh.managed_profile.lease_failed", "error", leaseErr)
				} else if lease != nil {
					dshManagedProfileLease = lease
					byorOpts.DSHManagedProfileDir = lease.ProfileDir
				}
			}
			byorOpts.DSHOuterOSSandbox = operationUsesRunSandbox(spec.OperationKind) && (runtime.GOOS == "darwin" || e.SandboxHelper != "")
			var opTempPath string
			if operationTemp != nil {
				opTempPath = operationTemp.Path
			}
			stage, stageErr := prepareDSHReadOnlyStage(opTempPath, e.TempBase, e.StateDirectory)
			if stageErr != nil {
				if operationTemp != nil {
					_ = operationTemp.Close()
				}
				return nil, stageErr
			}
			dshOverlayStage = stage
			byorOpts.DSHOverlayPatchDir = stage.Path()
		}
		if spec.ExternalGateway != nil {
			switch spec.Provider {
			case "opencode":
				byorOpts.SkipNativeOAuth = true
				if strings.TrimSpace(spec.ExternalGateway.OpenAIBaseURL) != "" {
					byorOpts.OpenCodeGateway = &localworkspace.BYOROpenCodeGatewayConfig{
						ProviderID: spec.ExternalGateway.ProviderID,
						BaseURL:    spec.ExternalGateway.OpenAIBaseURL,
						APIKeyEnv:  "LINGER_GATEWAY_API_KEY",
					}
				}
			case "dsh":
				byorOpts.SkipNativeOAuth = true
				gwBaseURL := strings.TrimSpace(spec.ExternalGateway.TokenlessOpenAIBaseURL)
				if gwBaseURL == "" {
					if operationTemp != nil {
						_ = operationTemp.Close()
					}
					return nil, errors.New("external gateway binding for DeepSeek Harness requires a tokenless loopback base URL")
				}
				gwProviderID := cmp.Or(strings.TrimSpace(spec.ExternalGateway.ProviderID), "extgw-magpie")
				gwModels := make([]localworkspace.DSHGatewayModel, 0, len(spec.OfferedModels))
				for _, rawID := range spec.OfferedModels {
					id := strings.TrimSpace(rawID)
					if id == "" || strings.EqualFold(id, native.DSHDefaultModelID) {
						continue
					}
					if _, _, mod, ok := native.DecodeDSHModelOptionValue(id); ok {
						id = mod
					}
					gwModels = append(gwModels, localworkspace.DSHGatewayModel{ID: id})
				}
				defaultModel := strings.TrimSpace(spec.Model)
				if defaultModel == "" || strings.EqualFold(defaultModel, native.DSHDefaultModelID) {
					defaultModel = strings.TrimSpace(spec.DefaultModel)
				}
				if _, _, mod, ok := native.DecodeDSHModelOptionValue(defaultModel); ok {
					defaultModel = mod
				}
				if defaultModel == "" {
					if len(gwModels) > 0 {
						defaultModel = gwModels[0].ID
					} else {
						defaultModel = "default"
					}
				}
				byorOpts.DSHGateway = &localworkspace.BYORDSHGatewayConfig{
					ProviderID:   gwProviderID,
					DisplayName:  "Magpie",
					BaseURL:      gwBaseURL,
					APIKeyEnv:    "LINGER_GATEWAY_API_KEY",
					DefaultModel: defaultModel,
					Models:       gwModels,
				}
				dshEffectiveModel = gwProviderID + "/" + defaultModel
				dshEffectiveDefaultModel = dshEffectiveModel
				dshExpectedProviderID = gwProviderID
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
		if spec.Provider == "dsh" {
			dshOverlayPatchPath = localworkspace.EnvLookup(byorOverrides, localworkspace.DSHOverlayPatchEnvKey)
			dshBridgeModulePath = localworkspace.EnvLookup(byorOverrides, localworkspace.DSHBridgeModuleEnvKey)
			if hardenErr := hardenDSHReadOnlyStageFiles(dshOverlayPatchPath, dshBridgeModulePath); hardenErr != nil {
				_ = runtimeHome.Close()
				if operationTemp != nil {
					_ = operationTemp.Close()
				}
				return nil, hardenErr
			}
		}
		environment = localworkspace.ApplyIsolatedVars(environment, byorOverrides)
	}
	if native.IsBYORACPRuntime(spec.Provider) {
		environment = scrubBYORUnrelatedSecrets(spec.Provider, environment)
		environment = applyBYORExternalGatewayEnv(spec.Provider, environment, spec.ExternalGateway)
	}
	// Authoritative Air-Gap preflight against the final managed DSH_HOME and
	// overlay patch after isolation so stripped host routes never bypass Air-Gap.
	if spec.Provider == "dsh" && e.RuntimeHomeRoot != "" {
		if execution := airgapBlockedExecutionForEnvironment(spec, environment); execution != nil {
			if runtimeHome != nil {
				_ = runtimeHome.Close()
			}
			if operationTemp != nil {
				_ = operationTemp.Close()
			}
			return execution, nil
		}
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
			inherited, capabilityErr = localworkspace.ConfigureClaudeContextHome(ctx, runtimeHome.Path, spec.ContextWorkspaceDir(), spec.PluginSkills.Root, environment, func() error {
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
	operationTempPath := ""
	if operationTemp != nil {
		operationTempPath = operationTemp.Path
	}
	retainProcessTemp := combineRetainProcessTemps(operationTemp, dshOverlayStage)
	runtimeHomePathForProfile := ""
	if runtimeHome != nil {
		runtimeHomePathForProfile = runtimeHome.Path
	}
	pinned.skipRuntimeHomeIdentity = pinned.skipsRuntimeHomeIdentity(spec, readOnlySweep)
	identityRuntimeHomePath := runtimeHomePathForProfile
	if pinned.skipRuntimeHomeIdentity {
		identityRuntimeHomePath = ""
	}
	pinOperationRuntimeHomeIdentity(&pinned, spec, identityRuntimeHomePath, environment)
	if pinned.checkProjectedLogin {
		// Retaining a file through a lookup failure does not authorize
		// sending a turn on an unrecognized account.
		var blocked *Execution
		var loginErr error
		if !pinned.acceptsProjectedLogin(spec) {
			loginErr = localworkspace.ErrAntigravityLoginUnavailable
		} else {
			blocked = e.checkQuotaCooldown(ctx, spec, pinned)
		}
		if loginErr != nil || blocked != nil {
			_ = runtimeHome.Close()
			if operationTemp != nil {
				_ = operationTemp.Close()
			}
			return blocked, loginErr
		}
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
	var antigravityUseHostKeychain *bool
	if spec.Provider == "antigravity" {
		useHostKeychain := pinned.hostKeychainActive && !pinned.fileWrapper
		antigravityUseHostKeychain = &useHostKeychain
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
	if spec.Provider == "dsh" {
		sealDSHReadOnlyStagePaths(sandboxPolicy, dshOverlayStage, dshOverlayPatchPath, dshBridgeModulePath)
	}
	if spec.Provider == "pi" && sandboxPolicy != nil {
		if piSourceAgentDir != "" {
			if readOnlySweep || piExtGwOverlayDir != "" {
				sandboxPolicy.ReadOnlyPaths = appendUniqueSandboxPath(sandboxPolicy.ReadOnlyPaths, piSourceAgentDir)
			} else {
				sandboxPolicy.WritablePaths = appendUniqueSandboxPath(sandboxPolicy.WritablePaths, piSourceAgentDir)
				sandboxPolicy.ReadOnlyPaths = appendDarwinPiConfigReadOnlyPaths(sandboxPolicy.ReadOnlyPaths, piSourceAgentDir, false)
			}
		}
		if piExtGwOverlayDir != "" {
			if ownedPiOverlayDir != "" {
				sandboxPolicy.WritablePaths = appendUniqueSandboxPath(sandboxPolicy.WritablePaths, piExtGwOverlayDir)
			}
			// Seal individual overlay config files on macOS Seatbelt rather than
			// the overlay directory itself so Pi can create *.lock directories
			// while proxy routing (models.json) and settings remain immutable.
			sandboxPolicy.ReadOnlyPaths = appendDarwinPiConfigReadOnlyPaths(sandboxPolicy.ReadOnlyPaths, piExtGwOverlayDir, true)
		}
		if piSweepAgentDir != "" {
			sandboxPolicy.ReadOnlyPaths = appendDarwinPiConfigReadOnlyPaths(sandboxPolicy.ReadOnlyPaths, piSweepAgentDir, true)
		}
	}
	environment = injectOperationLineageEnv(environment, spec)
	// DSH has its own strict environment sanitizer and does not support the
	// GitHub CLI loopback contract. Keep gateway bindings out of its child env.
	if spec.GitGateway != nil && spec.Provider != "dsh" {
		if environment == nil {
			environment = make(map[string]string)
		}
		applyGitGatewayEnvironment(environment, spec.GitGateway)
	}
	var dshProfileLeaseRelease func() error
	if dshManagedProfileLease != nil {
		lease := dshManagedProfileLease
		dshProfileLeaseRelease = lease.Close
	}
	backend, err := newBackend(spec.Provider, native.Profile{
		PluginSkillPrompt:          spec.PluginSkills.Prompt,
		PluginSkillRoot:            spec.PluginSkills.Root,
		AntigravityCredential:      pinned.credFingerprint,
		AntigravityFileWrapper:     pinned.fileWrapper,
		AntigravityUseHostKeychain: antigravityUseHostKeychain,
		RuntimeVersion:             spec.CodexVersion,
		Program:                    spec.ExecutablePath,
		ManagedMCPExtension:        e.PiMCPExtension,
		TeamHubCLIBin:              spec.TeamHubCLIBin,
		IsLocalPiProxy:             spec.IsLocalPiProxy,
		WindowsGitBashPath:         e.activeWindowsGitBashPath(),
		Env:                        environment,
		RetainProcessTemp:          retainProcessTemp,
		DSHProfileLeaseRelease:     dshProfileLeaseRelease,
		TempBase:                   e.TempBase,
		ContextKey:                 spec.ScopeID,
		ExecutionRunRef:            spec.ExecutionRunRef,
		AgentID:                    spec.AgentID,
		Logger:                     logger,
		TaskID:                     spec.TaskID,
		RuntimeID:                  spec.RegistrationID,
		ComputerVersion:            spec.DaemonVersion,
		CodexConfigArgs:            codexConfigArgs,
		CodexConfigDigest:          codexConfigDigest,
		CodexModelProvider:         codexModelProvider,
		PiConfigDigest:             piConfigDigest,
		ResidentSkillDigest:        residentSkillDigest,
		LocalEngine:                spec.LocalEngine,
		OMLXController:             spec.OMLXController,
		OMLXPrefillProgress:        (spec.OperationKind == "run.start" || spec.OperationKind == operationProviderPrepareKind) && spec.SupportsActivityProgress && (native.IsOMLXLocalEngine(spec.LocalEngine) || native.IsOMLXPiModel(spec.Model)),
		SandboxPolicy:              sandboxPolicy,
		SandboxApplyOptions:        sandboxOpts,
		OnSandboxCleanup:           registerSandboxCleanup,
		PluginID:                   spec.PluginID,
		PluginName:                 spec.PluginName,
		PluginArgs:                 slices.Clone(spec.PluginArgs),
		CheckPluginGrant:           spec.CheckPluginGrant,
	})
	if err != nil {
		runSandboxCleanups()
		if runtimeHome != nil {
			_ = runtimeHome.Close()
		}
		if operationTemp != nil {
			_ = operationTemp.Close()
		}
		if dshOverlayStage != nil {
			_ = dshOverlayStage.Close()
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
			if result.Status == "completed" && spec.OnSessionStarted != nil {
				spec.OnSessionStarted(result.SessionID)
			}
			if result.CleanupUnconfirmed && dshManagedProfileLease != nil {
				keepDSHLeaseForUnconfirmedExit.Store(true)
			}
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
			if dshOverlayStage != nil {
				if err := dshOverlayStage.Close(); err != nil {
					logger.Warn("DSH overlay stage cleanup failed", "path", dshOverlayStage.Path(), "error", err)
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
		// Reviews can arrive from concurrent tools and during backend startup.
		// The event loop publishes them in request order after run.started.
		var reviewMu sync.Mutex
		var reviews []native.Event
		reviewWake := make(chan struct{}, 1)
		queueEvents := func(events ...native.Event) {
			reviewMu.Lock()
			reviews = append(reviews, events...)
			reviewMu.Unlock()
			select {
			case reviewWake <- struct{}{}:
			default:
			}
		}
		observeReview := func(title string) func(string, string) {
			return func(id, outcome string) {
				queueEvents(native.Event{Kind: native.EventReview, ID: id, Title: title, Status: outcome})
			}
		}
		var reviewer *permission.Reviewer
		if spec.ReviewsPermissions() || readOnlySweep {
			reviewer = &permission.Reviewer{Requester: bridge, ObserveReview: observeReview("permission_review"), TeamHubCommands: teamhubCommands, ScriptScope: permission.ScriptScope(spec.AgentID, spec.ScopeID), LocalEvidence: spec.LocalEvidence, LocalAllowed: spec.LocalAllowed, ResolveComputerTarget: spec.ResolveComputerTarget, Environment: permission.Environment{
				RuntimeVersion: spec.CodexVersion, Platform: runtime.GOOS, Workspace: spec.WorkingDirectory,
			}}
			if readOnlySweep {
				reviewer.Mode = permission.PolicyModeReadOnlySweep
				reviewer.Environment.PolicyMode = permission.PolicyModeReadOnlySweep
			}
		}
		var stopHook native.StopHookFunc
		if spec.UsesStopHook() {
			stopHook = native.NewBridgeStopHook(bridge, spec.Provider, logger, observeReview("stop_review"))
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
		var communicationSeq atomic.Uint64
		runSpec := native.RunSpec{
			Communication:                spec.Communication,
			PrepareRunCommunicationShape: spec.PrepareRunCommunicationShape,
			ObserveCommunication: func(a runcommunication.BridgeAuditEvent) {
				// Runtime-specific MCP events lack the typed receipt marker that
				// suppresses another send after an uncertain or refused write.
				id := fmt.Sprintf("run-communication-%d", communicationSeq.Add(1))
				queueEvents(native.CommunicationEvents(id, a)...)
			},
			CodexVersion:          spec.CodexVersion,
			HumanInteraction:      questions,
			WaitingForHuman:       spec.WaitingForHuman,
			PermissionReviewer:    reviewer,
			StopHook:              stopHook,
			CodexPermissionHook:   codexHook,
			ShellTextHook:         e.ShellTextHook,
			UIFeaturesJSON:        e.UIFeaturesJSON,
			DisableMicroPrefix:    e.DisableMicroPrefix,
			RuntimeHome:           runtimeHomePath,
			Dir:                   spec.WorkingDirectory,
			SkillsDir:             spec.ContextWorkspaceDir(),
			SharedTaskLink:        permission.CodexTaskLink{Path: spec.SharedTask.WritableTaskLink, Target: spec.SharedTask.WritableTaskRoot},
			Model:                 cmp.Or(dshEffectiveModel, spec.Model),
			DefaultModel:          cmp.Or(dshEffectiveDefaultModel, spec.DefaultModel),
			ExpectedProviderID:    dshExpectedProviderID,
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
			SkillsIndexed:         spec.SkillsIndexed,
			BaseInstructions:      spec.BaseInstructions,
			DeveloperInstructions: spec.DeveloperInstructions,
			ExposeTurnStarted:     spec.OperationKind == "run.start",
			ClaudePolicy:          claudePolicy,
			Readiness:             readiness,
			RuntimeDirectives:     spec.RuntimeDirectives.Clone(),
		}
		var blockedByLogin *Result
		if spec.Provider == "antigravity" && spec.OperationKind == "run.start" && spec.ExternalGateway == nil && e.QuotaCooldown != nil {
			runSpec.AntigravityKeyExpected = spec.AntigravityLoginSource == localworkspace.AntigravityStorageAPIKey
			runSpec.AntigravityQuotaBlocked = func(apiKey bool) bool {
				login := pinned.connectionLogin(spec, apiKey)
				if scope, active, cooling := e.checkLoginQuota(executionCtx, login, pinned); cooling {
					blocked := quotaCooldownBlockedResult(e, login, scope, active)
					blockedByLogin = &blocked
				}
				return blockedByLogin != nil
			}
		}
		prompt := spec.Prompt
		if spec.GitGateway != nil && spec.Provider != "dsh" {
			prompt = appendGitGatewayUsageGuidance(prompt)
		}
		if spec.PreviousSession != nil && spec.ResumeSessionID == "" && spec.OperationKind == "run.start" {
			exportCtx, cancelExport := context.WithTimeout(executionCtx, previousContextExportTimeout)
			relPath, exported := exportPreviousContext(exportCtx, e.RuntimeHomeRoot, spec)
			cancelExport()
			if spec.ColdCachePreviousContext {
				prompt = injectColdCachePreviousContextHint(prompt, relPath)
			} else if exported {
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
			if failureCode == "authentication_required" {
				accountEmail, accountIdentityKnown, overridePath, overrideSource := resolveCompletedOperationFailureIdentity(spec, identityRuntimeHomePath, pinned)
				finish(Result{
					Status: "failed", FailureCode: failureCode, Error: err.Error(), PublicDetail: publicDetail,
					AccountEmail: accountEmail, AccountIdentityKnown: accountIdentityKnown,
					ExecutableOverride: overridePath, ExecutableOverrideSource: overrideSource,
				})
				return
			}
			finish(Result{Status: "failed", FailureCode: failureCode, Error: err.Error(), PublicDetail: publicDetail})
			return
		}
		execution.mu.Lock()
		execution.session = session
		execution.mu.Unlock()
		execution.markReady()
		var executionFailure string
		nativeRunStarted := spec.OperationKind == "run.start" && spec.reportsTurnStart()
		if spec.OperationKind == "run.start" && !nativeRunStarted {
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
		projection := eventProjection{
			operationID:                      spec.TaskID,
			canYield:                         spec.OperationKind == "run.start",
			supportsBackgroundWait:           spec.SupportsBackgroundWait,
			supportsPrestartRuntimeStages:    spec.SupportsPrestartRuntimeStages,
			supportsActivityProgress:         spec.SupportsActivityProgress,
			supportsModelResponseTelemetry:   spec.SupportsModelResponseTelemetry,
			supportsModelResponseTruncation:  spec.SupportsModelResponseTruncation,
			supportsModelResponsePromptCache: spec.SupportsModelResponsePromptCache,
			requireRunStarted:                nativeRunStarted,
		}
		openActivities := make(map[string]bool)
		emitEvent := func(emitCtx context.Context, event map[string]any) error {
			id, _ := event["activity_id"].(string)
			if event["type"] == "activity.finished" && !openActivities[id] {
				return nil
			}
			payload, err := json.Marshal(event)
			if err != nil {
				return fmt.Errorf("marshal provider event: %w", err)
			}
			if err := emit(emitCtx, protocol.Event{Type: protocol.EventOperationEvent, SentAt: time.Now().UTC(), Payload: payload}); err != nil {
				return fmt.Errorf("emit provider event: %w", err)
			}
			switch event["type"] {
			case "activity.started":
				openActivities[id] = true
			case "activity.finished":
				delete(openActivities, id)
			}
			return nil
		}
		var undeliveredFinishes []any
		emitProjected := func(events []any) {
			for _, projected := range events {
				event := projected.(map[string]any)
				if event["type"] == "activity.started" && event["kind"] == "response" && event["title"] == "prefilling_context" && executionCtx.Err() != nil {
					if id, _ := event["activity_id"].(string); id != "" && projection.phases["prefilling_context"] == id {
						delete(projection.phases, "prefilling_context")
						projection.cancelPendingPrefill()
						continue
					}
				}
				if err := emitEvent(ctx, event); err != nil {
					// Projection releases a finished activity before its ledger append.
					if event["type"] == "activity.finished" {
						undeliveredFinishes = append(undeliveredFinishes, event)
					}
					executionFailure = err.Error()
					cancelExecution()
				}
			}
		}
		drainReviews := func() {
			reviewMu.Lock()
			pending := reviews
			reviews = nil
			reviewMu.Unlock()
			for _, review := range pending {
				emitProjected(projection.project(review))
			}
		}
		var flushTimer *time.Timer
		var flushC <-chan time.Time
		var deadline time.Time
		syncTimer := func(next time.Time) {
			if next.Equal(deadline) {
				return
			}
			deadline = next
			if next.IsZero() {
				if flushTimer != nil {
					flushTimer.Stop()
				}
				flushC = nil
			} else {
				if flushTimer == nil {
					flushTimer = time.NewTimer(time.Until(next))
				} else {
					flushTimer.Reset(time.Until(next))
				}
				flushC = flushTimer.C
			}
		}
		defer func() {
			if flushTimer != nil {
				flushTimer.Stop()
			}
		}()

		cancelC := executionCtx.Done()
		var observedWarnings []string
		handleEvent := func(message native.Event) {
			if executionFailure != "" {
				return
			}
			if executionCtx.Err() != nil {
				projection.cancelPendingPrefill()
			}
			if message.Kind == native.EventLog && strings.TrimSpace(message.Body) != "" {
				detail := redact.Text(strings.TrimSpace(message.Body))
				if strings.EqualFold(message.Level, "warn") || strings.EqualFold(message.Level, "warning") || strings.EqualFold(message.Level, "error") {
					logger.Warn("runtime.operation.warning", "provider", spec.Provider, "detail", detail)
					if !slices.Contains(observedWarnings, detail) {
						observedWarnings = append(observedWarnings, detail)
					}
				} else {
					logger.Info("runtime.operation.log", "provider", spec.Provider, "detail", detail)
				}
				return
			}
			if spec.OperationKind == "run.start" && message.Kind == native.EventStatus && message.Status == "running" && message.TurnID == "" {
				return
			}
			if spec.OnSessionStarted != nil && message.Kind == native.EventStatus && message.TurnID != "" {
				spec.OnSessionStarted(message.SessionID)
			}
			if message.Kind == native.EventBackgroundWaiting && spec.OnBackgroundWaiting != nil {
				spec.OnBackgroundWaiting()
			}
			if message.Kind == native.EventText && (message.Body != "" || message.Output != "") {
				emittedResponseText = true
			}
			emitProjected(projection.project(message))
		}

	drainEvents:
		for {
			var reviewC <-chan struct{}
			if !nativeRunStarted || projection.runStarted {
				reviewC = reviewWake
			}
			select {
			case <-reviewC:
				if executionFailure == "" {
					drainReviews()
				}
			case <-cancelC:
				cancelC = nil
				projection.cancelPendingPrefill()
			case message, ok := <-session.Events:
				if !ok {
					syncTimer(time.Time{})
					break drainEvents
				}
				handleEvent(message)
			case <-flushC:
				deadline = time.Time{}
				flushC = nil
				if executionCtx.Err() != nil {
					projection.cancelPendingPrefill()
				}
				now := time.Now()
				// Before surfacing a due prefill deadline, drain already-buffered
				// native events so queued completions or near-completion updates win
				// without starving responding/reasoning timers or reviews elsewhere.
				if projection.hasDuePrefill(now) {
					maxDrain := max(cap(session.Events), 16)
				drainPrefillBacklog:
					for drained := 0; drained < maxDrain; drained++ {
						select {
						case message, ok := <-session.Events:
							if !ok {
								syncTimer(time.Time{})
								break drainEvents
							}
							handleEvent(message)
							if executionFailure != "" || !projection.hasDuePrefill(now) {
								break drainPrefillBacklog
							}
						default:
							break drainPrefillBacklog
						}
					}
					now = time.Now()
				}
				if executionFailure == "" {
					if executionCtx.Err() != nil {
						projection.cancelPendingPrefill()
					}
					emitProjected(projection.flushUntil(now))
				}
			}
			if executionFailure == "" {
				syncTimer(projection.nextDeadline())
			} else {
				syncTimer(time.Time{})
			}
		}
		providerResult, ok := <-session.Outcome
		if ok && providerResult.ExitUnconfirmed && dshManagedProfileLease != nil {
			// Immediately mark lease ownership transferred to the native exit
			// reaper as soon as ExitUnconfirmed is observed so NO subsequent
			// cleanup/marshal/emit error branch can prematurely close the lease.
			keepDSHLeaseForUnconfirmedExit.Store(true)
		}
		execution.mu.Lock()
		execution.done = true
		execution.mu.Unlock()
		if executionFailure == "" && (!nativeRunStarted || projection.runStarted) {
			drainReviews()
		}
		presentationStatus := providerResult.Status
		if !ok || executionFailure != "" {
			presentationStatus = "failed"
		}
		// The ledger still accepts terminal presentation events after Run cancellation.
		cleanupCtx, cancelCleanup := context.WithTimeout(context.WithoutCancel(ctx), 2*time.Second)
		defer cancelCleanup()
		for _, event := range append(undeliveredFinishes, projection.finishPendingActivities(presentationStatus)...) {
			if err := emitEvent(cleanupCtx, event.(map[string]any)); err != nil {
				logger.Warn("runtime.operation.presentation_cleanup_failed", "operation_id", spec.TaskID, "error", err)
			}
		}
		if !ok {
			finish(Result{Status: "failed", Error: "provider result channel closed without a result"})
			return
		}
		// A stopped Pi turn can release its resources without exiting its process.
		cleanupConfirmed := providerResult.ExitConfirmed || (providerResult.Parked && providerResult.Status == "cancelled")
		if executionFailure != "" {
			finish(Result{
				Status:             "failed",
				Error:              executionFailure,
				CleanupConfirmed:   cleanupConfirmed,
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
					finish(Result{
						Status:             "failed",
						Error:              fmt.Sprintf("marshal final provider output: %v", marshalErr),
						CleanupConfirmed:   cleanupConfirmed,
						CleanupUnconfirmed: providerResult.ExitUnconfirmed,
					})
					return
				}
				if emitErr := emit(ctx, protocol.Event{Type: protocol.EventOperationEvent, SentAt: time.Now().UTC(), Payload: payload}); emitErr != nil {
					finish(Result{
						Status:             "failed",
						Error:              fmt.Sprintf("emit final provider output: %v", emitErr),
						CleanupConfirmed:   cleanupConfirmed,
						CleanupUnconfirmed: providerResult.ExitUnconfirmed,
					})
					return
				}
			}
		}
		mergedWarnings := slices.Clone(providerResult.Warnings)
		for _, w := range observedWarnings {
			if !slices.Contains(mergedWarnings, w) {
				mergedWarnings = append(mergedWarnings, w)
			}
		}
		result := Result{
			Diagnostics:             providerResult.Diagnostics,
			FailureCode:             providerResult.FailureCode,
			ModelRejected:           providerResult.ModelRejected,
			OfferedModelsCount:      providerResult.OfferedModelsCount,
			CleanupConfirmed:        cleanupConfirmed,
			CleanupUnconfirmed:      providerResult.ExitUnconfirmed,
			Status:                  providerResult.Status,
			Output:                  providerResult.Output,
			Error:                   providerResult.Error,
			PublicDetail:            providerResult.PublicDetail,
			Warnings:                mergedWarnings,
			SessionID:               providerResult.SessionID,
			Usage:                   providerResult.Usage,
			LastUsage:               providerResult.LastUsage,
			NativeResume:            providerResult.NativeResume,
			CompactionCount:         providerResult.CompactionCount,
			CompactionPreTokens:     providerResult.CompactionPreTokens,
			CompactionPostTokens:    providerResult.CompactionPostTokens,
			CompactionFallbackModel: providerResult.CompactionFallbackModel,
			TurnID:                  providerResult.TurnID,
			PreparedParked:          spec.OperationKind == operationProviderPrepareKind && providerResult.Parked,
		}
		if blockedByLogin != nil {
			blockedByLogin.CleanupConfirmed, blockedByLogin.CleanupUnconfirmed = cleanupConfirmed, providerResult.ExitUnconfirmed
			finish(*blockedByLogin)
			return
		}
		resultSpec := pinned.connectionLogin(spec, providerResult.AntigravityAPIKey)
		applyCompletedOperationIdentityAndCooldown(e, resultSpec, identityRuntimeHomePath, pinned, &result)
		appendV8HeapOOMDiagnosticHint(logger, environment, spec, &result)
		finish(result)
	}()
	return execution, nil
}

func appendGitGatewayUsageGuidance(prompt string) string {
	const guidance = "\n\nThe scoped GitHub API gateway is available at $GITHUB_API_URL. For API requests, use: curl -fsS -H \"@$LINGER_GIT_GATEWAY_AUTH_HEADER_FILE\" \"$GITHUB_API_URL/repos/<owner>/<repo>\". GH_TOKEN and GITHUB_TOKEN are intentionally unavailable."
	return strings.TrimRight(prompt, "\n") + guidance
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
		event := map[string]any{"type": "tool.returned", "call_id": callID, "tool_name": toolName, "output": message.Output, "is_error": message.IsError || message.Status == "failed" || message.Status == "error" || message.Status == "cancelled" || message.Status == "canceled"}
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
		out := cloneEnvironment(env)
		if out != nil {
			deleteCaseInsensitiveKeys(out,
				"OPENCODE_API_KEY",
				"OPENCODE_AUTH_CONTENT",
				"OPENCODE_AUTH_PATH",
				"OPENCODE_AUTH_JSON",
				"LINGER_GATEWAY_API_KEY",
			)
		}
		if strings.TrimSpace(gw.OpenAIBaseURL) != "" {
			if out == nil {
				out = make(map[string]string, 1)
			}
			out["LINGER_GATEWAY_API_KEY"] = strings.TrimSpace(gw.AttributionKey)
		}
		return out
	case "dsh":
		out := cloneEnvironment(env)
		if out != nil {
			deleteCaseInsensitiveKeys(out,
				"DEEPSEEK_API_KEY",
				"LINGER_GATEWAY_API_KEY",
			)
		}
		if strings.TrimSpace(gw.TokenlessOpenAIBaseURL) != "" || strings.TrimSpace(gw.OpenAIBaseURL) != "" {
			if out == nil {
				out = make(map[string]string, 1)
			}
			out["LINGER_GATEWAY_API_KEY"] = cmp.Or(
				strings.TrimSpace(gw.CapabilityToken),
				strings.TrimSpace(gw.AttributionKey),
			)
		}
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

func appendUniqueSandboxPath(paths []string, raw string) []string {
	clean, ok := cleanAbsoluteSandboxCandidate(raw)
	if !ok || slices.Contains(paths, clean) {
		return paths
	}
	return append(paths, clean)
}

func appendDarwinPiConfigReadOnlyPaths(paths []string, dir string, includeAuth bool) []string {
	if runtime.GOOS != "darwin" {
		return paths
	}
	cleanDir, ok := cleanAbsoluteSandboxCandidate(dir)
	if !ok {
		return paths
	}
	files := []string{"models.json", "settings.json"}
	if includeAuth {
		files = append(files, "auth.json", "mcp-auth.json", "models-store.json")
	}
	for _, name := range files {
		candidate := filepath.Join(cleanDir, name)
		if pathExists(candidate) {
			paths = appendUniqueSandboxPath(paths, candidate)
		}
	}
	return paths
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
