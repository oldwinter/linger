// Package native adapts locally installed coding CLIs (Codex, Claude Code,
// Pi, Antigravity) to the Computer Daemon's Operation model.
package native

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process/sandbox"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/runcommunication"
)

// ErrSessionNotFound reports that a retained native session cannot be resumed
// on this Computer.
var ErrSessionNotFound = errors.New("native session not found")

// ErrProviderPrepareNotEligible reports that a Runtime installation or
// configuration cannot park a pre-started process for provider prepare.
var ErrProviderPrepareNotEligible = errors.New("provider prepare is not eligible")

// Kinds lists the Runtime kinds this package can open.
var Kinds = []string{"claude", "codex", "pi", "antigravity", "gemini", "cursor", "opencode", "hermes", "dsh"}

func Supports(kind string) bool {
	for _, known := range Kinds {
		if kind == known {
			return true
		}
	}
	return false
}

// Open returns the adapter for kind. It performs no I/O.
func Open(kind string, profile Profile) (Runtime, error) {
	if profile.Logger == nil {
		profile.Logger = slog.Default()
	}
	switch kind {
	case "claude":
		return wrapRunCommunicationRuntime("claude", profile, newClaudeRuntime(profile)), nil
	case "codex":
		return newCodexRuntime(profile), nil
	case "pi":
		return wrapRunCommunicationRuntime("pi", profile, newPiRuntime(profile)), nil
	case "antigravity":
		return wrapRunCommunicationRuntime("antigravity", profile, newAntigravityRuntime(profile)), nil
	case "gemini", "cursor", "opencode", "hermes", "dsh":
		rt, err := newBYORACPRuntime(kind, profile)
		if err != nil {
			return nil, err
		}
		if kind == "dsh" {
			return wrapRunCommunicationRuntime("dsh", profile, rt), nil
		}
		return rt, nil
	}
	return nil, fmt.Errorf("native runtime %q is unsupported", kind)
}

// Runtime acquires a provider process for one Operation.
type Runtime interface {
	// Start returns once the Operation is running. An error means nothing
	// runs and nothing must be drained.
	Start(ctx context.Context, prompt string, spec RunSpec) (*Run, error)
}

// Run is one running Operation. Drain Events until closed, then read one
// Outcome; a closed Outcome channel without a value means failure.
type Run struct {
	Events  <-chan Event
	Outcome <-chan Outcome
	// Steer is nil when the provider cannot inject input into a live turn.
	Steer func(context.Context, SteerRequest) (SteerAck, error)
}

// Profile is resolved by trusted Computer composition, never from wire paths.
type Profile struct {
	AntigravityCredential  string `json:"-"`
	AntigravityFileWrapper bool   `json:"-"`
	// AntigravityUseHostKeychain is the storage decision already reconciled by
	// Executor.Start. A nil value keeps direct native callers on the fallback
	// probe path. A non-nil value prevents a second Keychain probe during sweep
	// staging and keeps the projected store aligned with quota attribution.
	AntigravityUseHostKeychain *bool `json:"-"`
	// DSHBridgeNonce holds the parent-side cryptographic handshake nonce embedded
	// inside the declarative --patch for @lingerx/dsh-bridge. Kept exclusively in
	// parent memory and never forwarded into subprocess environment variables.
	DSHBridgeNonce string `json:"-"`
	// RuntimeVersion holds the discovered runtime CLI version (for example the
	// DeepSeek Harness version) so live bridge readiness binds to
	// (executablePath, runtimeVersion).
	RuntimeVersion      string
	Program             string
	Env                 map[string]string
	Logger              *slog.Logger
	ToolVersion         string
	ComputerVersion     string
	TaskID              string
	ExecutionRunRef     string
	RuntimeID           string
	ContextKey          string
	AgentID             string
	ManagedMCPExtension string
	TeamHubCLIBin       string
	IsLocalPiProxy      func(string) bool
	// WindowsGitBashPath holds the resolved non-WSL Git Bash executable on
	// Windows when available. Non-empty enables dual bash+powershell tools on
	// Windows Pi and passes shellPath explicitly to the managed Pi extension;
	// empty keeps Windows Pi in PowerShell-only mode.
	WindowsGitBashPath string
	CodexConfigArgs    []string
	// ResidentSkillDigest identifies the Skills the Daemon delivered to this
	// Operation. A parked process serves only the same digest.
	ResidentSkillDigest string
	// CodexConfigDigest identifies the configuration files the Daemon
	// projected into the Codex home, never what Codex wrote there later.
	CodexConfigDigest string
	// CodexModelProvider is the active model_provider resolved from the
	// projected Codex configuration; empty defaults to "openai".
	CodexModelProvider string
	// PiConfigDigest identifies the user's Pi settings.json and models.json as
	// the Daemon read them while preparing this Operation.
	PiConfigDigest string
	// LocalEngine carries a verified serving label for telemetry only.
	LocalEngine string
	// OMLXController bridges a managed loopback oMLX backend into Pi turns for
	// per-request prefill progress polling and single-request abort.
	OMLXController OMLXRequestController
	// OMLXPrefillProgress opts foreground managed oMLX Pi Runs into throttled
	// /admin/api/activity prefill progress polling when activity_progress is supported.
	OMLXPrefillProgress bool
	// LocalOnly enforces that Pi model invocations resolve strictly to an
	// explicitly bound Linger-managed local model (never empty/default or BYOK),
	// independent of LocalEngine (which may be non-empty for PolyStrata BYOK).
	LocalOnly bool
	// RetainProcessTemp is called once per provider process before spawn. The
	// returned release runs only after the process tree is confirmed gone.
	RetainProcessTemp func() (release func() error, err error)
	// DSHProfileLeaseRelease releases the active managed DSH extension
	// generation lease once the DSH subprocess tree is confirmed gone. When
	// shutdown ends with ExitUnconfirmed, the native exit reaper retains this
	// lease until the lingering process actually exits so GC cannot delete the
	// active generation prematurely.
	DSHProfileLeaseRelease func() error `json:"-"`
	// TempBase holds private temporary directories inside the Daemon's state
	// directory; empty falls back to the OS temporary directory.
	TempBase string
	// SandboxPolicy configures optional OS-level confinement applied when
	// spawning child Runtime processes.
	SandboxPolicy *sandbox.Policy
	// SandboxApplyOptions carries Linux helper executable and telemetry options
	// for SandboxPolicy.
	SandboxApplyOptions sandbox.ApplyOptions
	// OnSandboxCleanup registers host-side cleanup callbacks (such as unlocking
	// Windows read-only DACL seals) once a non-resident Operation finishes.
	// Resident runtimes that park a child across turns (such as Claude) retain
	// their child's sandbox cleanups until resident process teardown instead.
	OnSandboxCleanup func(func())
	// claudeTerminationGrace optionally overrides the default SIGTERM grace
	// window for spawned Claude processes in tests without mutating
	// package-global timeout variables.
	claudeTerminationGrace time.Duration
}

type RunSpec struct {
	// A stale discovery can be superseded in either direction. Check the
	// connection's actual login before session/prompt, including on reuse.
	AntigravityQuotaBlocked func(apiKey bool) bool `json:"-"`
	AntigravityKeyExpected  bool                   `json:"-"`

	CodexVersion         string
	Communication        *runcommunication.Client                `json:"-"`
	ObserveCommunication func(runcommunication.BridgeAuditEvent) `json:"-"`
	Dir                  string
	// SkillsDir optionally overrides where `.agents/skills` lives when Dir is
	// an isolated Git worktree distinct from the Context View workspace.
	SkillsDir    string
	Model        string
	DefaultModel string
	// ExpectedProviderID, when non-empty (such as during ExternalGateway
	// takeover on DeepSeek Harness), enforces fail-closed pre-prompt
	// verification that the live ACP session's active model belongs to this
	// provider and never silently falls back to deepseek-official.
	ExpectedProviderID string
	// OfferedModels lists the model IDs last discovered for this Runtime; empty
	// when discovery has no catalog. Used for diagnostics and user-facing
	// guidance when a requested model is rejected.
	OfferedModels   []string
	Budget          time.Duration
	ResumeID        string
	AssignSessionID string
	ResumeRequired  bool
	PrepareOnly     bool
	// PrepareRunCommunicationShape allows a Room provider prepare to install
	// the same resident MCP shape as its later run without starting a bridge.
	PrepareRunCommunicationShape bool
	WarmMCP                      bool
	MCPReady                     func(context.Context) error
	Title                        string
	SystemPrompt                 string
	// SkillsIndexed reports that SystemPrompt already embeds the minimal Pi
	// skill index (aligned with a warmed prefix), so piEffectiveSystemPrompt
	// must not append a duplicate <skills> block.
	SkillsIndexed         bool
	BaseInstructions      *string
	DeveloperInstructions *string
	ComputerArgs          []string
	AgentArgs             []string
	MCPServers            json.RawMessage
	Effort                string
	HumanInteraction      *HumanInteractionBridge
	WaitingForHuman       func() bool
	PermissionReviewer    *permission.Reviewer
	// RunCommunicationBridgeActive marks the exact runtime spec that has an
	// active loopback run-communication bridge. Runtime adapters use it to
	// bypass their outer MCP review for the four bridge tools only.
	RunCommunicationBridgeActive bool
	StopHook                     StopHookFunc
	CodexPermissionHook          *permission.CodexHook
	RuntimeHome                  string
	SharedTaskLink               permission.CodexTaskLink
	ClaudePolicy                 *ClaudeToolPolicy
	// ShellTextHook is the Daemon executable that Codex and the managed Pi
	// extension run as shell-text-hook before a shell command, to refuse a
	// TeamHub command whose text the shell would rewrite. Claude checks the
	// same rule in its own tool policy. Empty runs no hook.
	ShellTextHook string
	// UIFeaturesJSON holds the pre-resolved canonical JSON boolean map from
	// computerconfig.UIFeatures.EncodeJSON() forwarded to the managed Pi extension.
	UIFeaturesJSON string
	// DisableMicroPrefix reverts the local Pi compact skill-index cutoff from
	// 32K back to 16K when the micro_prefix rollout flag is off.
	DisableMicroPrefix bool
	// ContextWindow is the model's context length in tokens; zero when
	// unknown.
	ContextWindow int
	// WithoutNativeWebTools turns off Codex's web_search and Claude's
	// WebSearch and WebFetch: a model served through the localmodels gateway
	// cannot run provider-hosted search, and the Agent uses teamhub web.
	WithoutNativeWebTools bool
	// Readiness counts the spawns, sessions and recycles of this Operation.
	Readiness           *ReadinessCounters
	RuntimeDirectives   *RuntimeDirectives
	ExposeTurnStarted   bool
	StartupBudget       time.Duration
	FirstProgressBudget time.Duration
	SilenceBudget       time.Duration
	RetryBudget         time.Duration
}

// providerPrepare reports a provider prepare: a run.start without input
// that parks its process for the Context's next Run to adopt.
func (s RunSpec) providerPrepare() bool { return s.PrepareOnly && !s.WarmMCP }

type SteerRequest struct {
	ExpectedTurnID string
	Input          string
}

type SteerAck struct {
	TurnID string
}

// SteerError is a structured refusal of input. Effect "definitely_not_applied"
// is safe to retry; "uncertain" is not.
type SteerError struct {
	Effect         string
	Reason         string
	ExpectedTurnID string
	ActualTurnID   string
	Message        string
}

func (e *SteerError) Error() string { return e.Message }

type NativeResumeMeasurement struct {
	DurationMs int64  `json:"duration_ms"`
	Result     string `json:"result"`
}

// TokenCount: Input excludes cache reads and writes; Reasoning is part of Output.
type TokenCount struct {
	Input      int64
	Output     int64
	CacheRead  int64
	CacheWrite int64
	Reasoning  int64
}

type Outcome struct {
	// True only after ACP accepted the API-key method on this connection.
	AntigravityAPIKey bool `json:"-"`

	Parked bool
	Status string
	Output string
	Error  string
	// PublicDetail carries redacted-eligible, public-safe failure text set
	// only from structured provider/runtime notices (never CLI stderr).
	PublicDetail string
	// Warnings carries redacted non-fatal runtime warnings (for example when
	// a provider rejects or ignores an explicit reasoning_effort option write).
	Warnings    []string
	SessionID   string
	TurnID      string
	ElapsedMs   int64
	Diagnostics RuntimeFailureDiagnostics
	// FailureCode is a public failure code set only from a runtime-specific
	// structured signal; empty leaves classification to Diagnostics.
	FailureCode string
	// ModelRejected reports that the Runtime explicitly rejected the requested
	// model ID itself (rather than a thinking level or other option), so the
	// Daemon can evict stale cached catalog entries.
	ModelRejected bool
	// OfferedModelsCount records the number of offered models observed by the
	// Runtime when FailureCode is model_not_offered, if known.
	OfferedModelsCount   *int
	Usage                map[string]TokenCount
	LastUsage            map[string]TokenCount
	LastUsageUnavailable bool
	CompactionCount      *int64
	CompactionPreTokens  *int64
	CompactionPostTokens *int64
	NativeResume         *NativeResumeMeasurement
	ExitConfirmed        bool
	ExitUnconfirmed      bool
	ResumeRefused        bool
	// StopReason is the runtime's structured stopReason on the final assistant
	// message when reported (for example "stop", "length", "aborted", "error").
	StopReason string
	// InternalReason is a structured, secret-free failure cause sentinel
	// ("length", "aborted", "unsettled", "no_assistant", "prompt_error") for
	// deterministic background model-call classification.
	InternalReason string

	// retrySafe is Codex-internal: the attempt may be retried once.
	retrySafe bool
}

// Outcome statuses.
const (
	statusCompleted = "completed"
	statusFailed    = "failed"
	statusAborted   = "aborted"
	statusTimeout   = "timeout"
)
