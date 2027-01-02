package daemon

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/atlasvideos"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/googleoauth"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/assignment"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/clicredential"
	lingercontext "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/context"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/dshplugins"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/herdrcore"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/herdrcore/lifecycle"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/herdrcore/transcript"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/localtools"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/mcpproxy"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/registration"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/transport"
	lhealth "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localhealth"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels/multimodal"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/redact"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/telemetry"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/worktree"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/worldradio"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

type gatewayStream = transport.Stream

// SelfUpdater receives the Gateway signals that drive a Computer self-upgrade.
type SelfUpdater interface {
	WelcomeAccepted(ctx context.Context, target *protocol.TargetRelease)
	// ConnectionStarted reports a new connection attempt.
	ConnectionStarted()
	// ConnectionFailed reports a connection that ended before runner.welcome.
	ConnectionFailed(err error, failure transport.ConnectionFailure)
}

type Options struct {
	ControlPlane        transport.ControlPlane
	IdentityStore       transport.IdentityStore
	Executor            provider.Executor
	Ledger              OperationLedgerStore
	Registrations       registration.Store
	Assignments         assignment.Store
	ContextViews        *lingercontext.ViewStore
	LocalSkills         LocalSkillCatalog
	LocalTools          LocalToolBinder
	BrowserConnections  BrowserConnections
	ComputerPermissions ComputerPermissions
	Owners              []ComputerOwner
	CLICredentials      *clicredential.Store
	// GitGateway is supplied only by the host Sponsor. The zero value grants
	// no repository access and starts no listener.
	GitGateway GitGatewayServiceOptions
	// TeamHubCLIBin is the bundled TeamHub CLI directory; live voice cards
	// post through it as the Agent.
	TeamHubCLIBin string
	// WindowsGitBash reports whether a usable non-WSL Git Bash executable is
	// available on this Windows Computer. Nil indicates a non-Windows Computer.
	WindowsGitBash    *bool
	ComputerID        string
	OperationResolver OperationResolver
	RetryDelay        func(attempt int) time.Duration
	DisplayName       string
	Runtimes          []string
	EnabledRuntimes   []string
	// StartupBackfillPending reports whether startup runtime discovery still has
	// a background backfill in flight.
	StartupBackfillPending bool
	RuntimeDiagnostics     json.RawMessage
	PluginInventory        *wire.PluginInventory
	WorkspaceGrants        json.RawMessage
	// WorkspaceGrantRoots maps grant_id to its authorized host RootPath for
	// sandboxed local capability RPCs such as Routine prechecks.
	WorkspaceGrantRoots map[string]lingercontext.WorkspaceGrant
	StateDirectory      string
	RuntimeHomeRoot     string
	AntigravityHome     string
	// AntigravityAccountKeyHash holds the strictly local-only effective
	// Antigravity account hash observed at startup discovery (never serialized
	// on the wire or logged).
	AntigravityAccountKeyHash string `json:"-"`
	RuntimeObservations       []transport.RegistrationObservation
	// OnModelUnavailable learns that the Runtime login refused a model, so
	// the Computer can stop offering it.
	OnModelUnavailable func(runtimeType, modelID string)
	// CaptureModelRejectionSnapshot pins the Runtime's credential fingerprint
	// and invalidation generation at operation start so late model refusals
	// after an account switch cannot poison the new account.
	CaptureModelRejectionSnapshot func(runtimeType string) provider.RejectionSnapshot
	// OnModelUnavailableWithSnapshot records a model refusal against the
	// operation's start-time snapshot, dropping stale refusals after switches.
	OnModelUnavailableWithSnapshot func(runtimeType, modelID string, snapshot provider.RejectionSnapshot)
	// OnRuntimeAuthFailure notifies the caller when a live non-BYOK operation
	// fails with authentication_required so the diagnostic monitor can re-probe
	// that Runtime immediately without waiting for the next healthy refresh cycle.
	OnRuntimeAuthFailure func(runtimeType string)
	// ModelInvokeUnready reports whether runtimeType lists models but has
	// none loaded to answer a model call that names none.
	ModelInvokeUnready func(runtimeType string) bool
	// ModelInvoker runs model invocations; nil answers each with runtime_unavailable.
	ModelInvoker ModelInvoker
	// HerdrPanes answers blocked herdr agent panes; nil when herdr is not
	// installed, and the herdr tool then reports herdr_unavailable.
	HerdrPanes HerdrPanes
	// HerdrCore talks to the user's herdr-core (hc) runtime; nil when
	// herdr-core is not installed, and herdr_core tools report herdr_core_unavailable.
	HerdrCore HerdrCoreClient
	// HerdrCoreDiscover re-probes herdr-core installation on demand or after
	// socket loss without spawning interactive login shells.
	HerdrCoreDiscover func() (HerdrCoreClient, bool)
	// HerdrCoreSessionRepairer overrides the macOS login session detector and
	// explicit user-triggered repair coordinator in tests.
	HerdrCoreSessionRepairer *herdrcore.SessionRepairer
	// HerdrCorePaneHealth overrides the dual-channel pane health evaluator.
	HerdrCorePaneHealth *herdrcore.PaneHealthEvaluator
	// HerdrCoreTranscript overrides the native Go 7-engine transcript v2 engine.
	HerdrCoreTranscript *transcript.Engine
	// HerdrCorePTYUsage overrides host PTY telemetry sampling in tests.
	HerdrCorePTYUsage func() (*lifecycle.PTYUsage, error)
	// HerdrCoreStream overrides the outbound PTY attach WebSocket target; when
	// zero, Daemon derives it from transport.GatewayControlPlane.
	HerdrCoreStream HerdrCoreStreamTarget
	// Worktrees manages isolated Git worktrees and confined workspace inspection.
	// When nil and StateDirectory is set, Daemon initializes a default Manager
	// beneath <StateDirectory>/worktrees.
	Worktrees *worktree.Manager
	// UIAdvisorModel optionally names an explicit high-capability model for
	// out-of-band Computer-Use and Browser-Use Advisor escalations.
	UIAdvisorModel string
	// LocalModels runs owner-chosen localmodels library actions; nil
	// refuses each with TOOL_NOT_INSTALLED.
	LocalModels LocalModelLibrary
	// LocalModelsStateDir is the shared directory holding model-source.json,
	// byok.json, and managed pi-home/.pi/agent.
	LocalModelsStateDir string
	// DefaultIdleUnloadTTL records the host's startup factory-default idle
	// unload TTL (e.g. 10m on <=24 GiB Apple Silicon macOS) so one-click
	// parameter resets restore the true default instead of disabling unload.
	DefaultIdleUnloadTTL time.Duration
	// BasePiAgentDir is an optional non-managed PI_CODING_AGENT_DIR from the
	// user's base environment restored when a Pi call targets a personal model.
	BasePiAgentDir string
	// LocalModelsKit manages decoupled localmodels kit updates; nil refuses
	// kit update commands with KIT_UPDATE_DISABLED.
	LocalModelsKit LocalModelsKitUpdater
	// LocalSpeech runs localmodels speech actions and loopback ASR
	// transcriptions; nil refuses each with TOOL_NOT_INSTALLED.
	LocalSpeech LocalSpeechLibrary
	// LocalTts runs localmodels tts actions and loopback TTS synthesis; nil
	// refuses each with TOOL_NOT_INSTALLED.
	LocalTts LocalTtsLibrary
	// LocalMedia manages 24 GiB unified memory multimodal arbitration and the
	// loopback HTTP mflux image generation gateway. When nil and StateDirectory
	// or LocalModels is set, Daemon initializes a default instance automatically.
	LocalMedia *LocalMediaService
	// WorldRadio overrides the loopback World Radio HTTP/SSE gateway. When nil
	// and StateDirectory is set, Daemon initializes a default instance automatically.
	WorldRadio *worldradio.Gateway
	// WorldRadioAllowedOrigins registers additional CORS origins (such as the
	// configured Hub server origin) permitted to call the loopback World Radio gateway.
	WorldRadioAllowedOrigins []string
	// AtlasVideos overrides the loopback Evolution Atlas release videos gateway.
	// When nil and StateDirectory is set, Daemon initializes a default instance.
	AtlasVideos *atlasvideos.Gateway
	// ModelSource inspects, tests and switches the Computer's active model source.
	ModelSource ModelSourceManager
	// DownloadSourceFile is Linger's private installer/region.json. Empty disables
	// download-source commands.
	DownloadSourceFile string
	// LegacyDownloadSourceFile is the legacy runtime/region.json path checked
	// only for a method:user preference and cleaned up on convergence.
	LegacyDownloadSourceFile string
	// DownloadSourceEnv is the environment whose SIMPLEX_REGION overrides a saved preference.
	DownloadSourceEnv map[string]string
	// SystemTelemetry samples rootless host hardware and local LLM inference metrics.
	SystemTelemetry SystemTelemetryProvider
	// TelemetryTracker records privacy-safe numeric inference call metadata.
	TelemetryTracker *telemetry.Tracker
	// AntigravityInspector inspects read-only Antigravity account status
	// (via Orca when running, or native agy CLI single-account state otherwise).
	AntigravityInspector *provider.AntigravityAccountInspector
	// AntigravityEnv resolves the live host environment for read-only
	// Antigravity status inspection.
	AntigravityEnv func() map[string]string
	// AntigravityCLIExecutable resolves the discovered official `agy` binary
	// for proactive live quota refreshes when Orca's cached snapshot is stale.
	AntigravityCLIExecutable func(ctx context.Context, env map[string]string) string
	// OnAntigravityRefreshRequested notifies the runtime monitor to immediately
	// re-probe Antigravity when an on-demand inspection observes a newer account
	// or recovered state.
	OnAntigravityRefreshRequested func()
	// GoogleOAuth manages local Direct Google OAuth credentials, token refresh,
	// and SSRF-locked Gmail/Calendar/Drive REST calls. When nil and
	// StateDirectory is set, Daemon initializes a default encrypted FileStore
	// aligned with `linger-computer google connect`.
	GoogleOAuth *googleoauth.Manager
	// RuntimeSetup installs or updates managed local runtimes and drives their
	// browser OAuth and API key flows.
	RuntimeSetup RuntimeSetupManager
	// WarmupRoomPrefix runs one detached Layer-2 cold-Room ephemeral prefix
	// warm-up turn for a single-Agent Meta Room. Nil disables it.
	WarmupRoomPrefix func(ctx context.Context, req RoomPrefixWarmupRequest) (int, error)
	// ProbeRoomWarmupCapabilities returns the Kit's decision for a cold Room.
	ProbeRoomWarmupCapabilities func(ctx context.Context, model string) localmodels.RoomWarmupPlan
	// SampleHostMemory overrides host RAM/swap memory pressure sampling (defaults to telemetry.SampleHostMemoryFast).
	SampleHostMemory func() telemetry.HostMemorySnapshot
	// LocalVaults manages zero-copy Obsidian / Markdown local vaults and FTS5 indexes.
	LocalVaults *localVaultService
	// AudioProvider optionally injects the Phase 3 Sherpa-ONNX / MLX Audio provider.
	// When nil and StateDirectory is set, Daemon initializes a default instance.
	AudioProvider *multimodal.AudioProvider
	// InitialMode starts the Daemon in "full" (default) or "gateway_only".
	InitialMode string
	// StandaloneGatewayOnly locks the Daemon into zero-TeamHub gateway_only
	// mode where no Runner Gateway ControlPlane is configured.
	StandaloneGatewayOnly bool
	// OnModeChange is invoked synchronously on reversible full <-> gateway_only
	// transitions so the host process can suspend/resume non-model watchers.
	OnModeChange func(mode string)
	// LookupDSHRuntime resolves the exact DeepSeek Harness executable path,
	// version, and environment selected by runtime discovery so extension
	// management shares the same binary as chat and probes.
	LookupDSHRuntime dshplugins.DSHRuntimeLookup
	// PinnedMinimalSkills holds minimal-tier Pi skill entries currently pinned
	// by prefix warm-up so matching Runs align their <skills> block before the
	// static-prefix boundary.
	PinnedMinimalSkills *native.PinnedMinimalSkillsCache
	// MCPToolsBaselineStore optionally overrides the persistent per-MCP-server
	// tools/list baseline digest store (defaults to StateDirectory when set).
	MCPToolsBaselineStore *mcpproxy.ToolBaselineStore
	// Plugin configures and probes locally trusted external ACP 1.0 CLI plugins.
	Plugin PluginManager
}

// HerdrPanes types the owner's answer into a herdr agent pane that is still
// blocked on the question it answers.
type HerdrPanes interface {
	Answer(ctx context.Context, paneID string, stateChangeSeq uint64, text string) (string, error)
}

type OperationResolver interface {
	Resolve(context.Context, protocol.Command, json.RawMessage) (provider.OperationSpec, error)
}

type LocalSkillCatalog interface {
	Handle(context.Context, json.RawMessage) (json.RawMessage, error)
}

type LocalToolBinder interface {
	Bind(context.Context, provider.OperationSpec, mcpproxy.OperationIdentity, *mcpproxy.Set) error
	// BindUI runs after Bind and publishes the script entry over its drivers.
	BindUI(context.Context, provider.OperationSpec, mcpproxy.OperationIdentity, *mcpproxy.Set) error
}

// preparedLocalToolAdopter is optional: a LocalToolBinder that updates bound
// start-time OperationSpec fields (such as Prompt and UIAdvisor) when a
// speculatively prepared MCP Set is adopted by run.start implements it.
type preparedLocalToolAdopter interface {
	AdoptOperationSpec(mcpproxy.OperationIdentity, provider.OperationSpec)
}

// localToolPrewarmer is optional: a LocalToolBinder that can discover its tool
// catalog ahead of the first Operation implements it.
type localToolPrewarmer interface {
	Prewarm(context.Context)
}

type localModelSnapshotProvider interface {
	Snapshot() *wire.LocalModelsSnapshot
}

type airlockAwareModelSource interface {
	SetAirlockProvider(provider localmodels.AirlockProvider)
}

const airlockGatewayReconcileTimeout = 10 * time.Second

// computerUseController is optional: a LocalToolBinder that tracks active
// desktop Computer Use apps and supports stopping them implements it.
type computerUseController interface {
	ActiveComputerUseApps() []localtools.ComputerUseApp
	StopComputerUseApp(bundleID string, pid int)
	StopAllComputerUse()
	SetComputerAutomationEnabled(enabled bool)
}

// backgroundWaitComputerUseReleaser is optional: a LocalToolBinder that can
// release an Operation's desktop overlay when the Operation enters
// waiting_background implements it.
type backgroundWaitComputerUseReleaser interface {
	ReleaseOperationComputerUse(mcpproxy.OperationIdentity)
}

type Daemon struct {
	controlPlane                    transport.ControlPlane
	identityStore                   transport.IdentityStore
	executor                        provider.Executor
	protocolVersion                 string
	computerID                      string
	operationResolver               OperationResolver
	enabledRuntimes                 []string
	startupBackfillPending          atomic.Bool
	reportRuntimeDiagnosticsPending atomic.Bool
	ledger                          OperationLedgerStore
	idleSweeperMu                   sync.Mutex
	idleSweeper                     *managedIdleMemorySweeper
	registrations                   registration.Store
	assignments                     assignment.Store
	contextViews                    *lingercontext.ViewStore
	localSkills                     LocalSkillCatalog
	localTools                      LocalToolBinder
	localVaults                     *localVaultService
	herdrPanes                      HerdrPanes
	herdrCoreMu                     sync.Mutex
	herdrCoreProbeFlight            *herdrCoreProbeFlight
	herdrCoreLastProbe              time.Time
	herdrCore                       HerdrCoreClient
	herdrCoreDiscover               func() (HerdrCoreClient, bool)
	herdrCoreRepairer               *herdrcore.SessionRepairer
	herdrCorePaneHealth             *herdrcore.PaneHealthEvaluator
	herdrCoreTranscript             *transcript.Engine
	herdrCoreUX                     *herdrCoreUXState
	herdrCoreUXTickInterval         time.Duration
	herdrCorePTYUsage               func() (*lifecycle.PTYUsage, error)
	herdrCoreStreamTarget           HerdrCoreStreamTarget
	// gatewayOrigin is the Hub's HTTP(S) origin derived from a non-loopback
	// Runner Gateway URL, used to rescue loopback URLs from older Hubs.
	gatewayOrigin string
	worktrees     *worktree.Manager
	// feishuMail runs TeamHub's Feishu Mail calls through the owner's lark-cli.
	feishuMail                     *localtools.FeishuMail
	browserConnections             BrowserConnections
	computerPermissions            ComputerPermissions
	owners                         []ComputerOwner
	cliCredentials                 *clicredential.Store
	windowsGitBash                 *bool
	teamhubCLIBin                  string
	onModelUnavailable             func(runtimeType, modelID string)
	captureModelRejectionSnapshot  func(runtimeType string) provider.RejectionSnapshot
	onModelUnavailableWithSnapshot func(runtimeType, modelID string, snapshot provider.RejectionSnapshot)
	onRuntimeAuthFailure           func(runtimeType string)
	modelInvokeUnready             func(runtimeType string) bool
	openMCPProxies                 func(context.Context, json.RawMessage, mcpproxy.OperationIdentity) (*mcpproxy.Set, error)
	mcpToolsBaseline               *mcpproxy.ToolBaselineStore
	connectionEpoch                uint64
	// contentURL is the current connection's context_content_url, read by
	// dispatch workers that bring a Context to its View.
	contentURL atomic.Pointer[string]
	// runCommunicationMu protects the last validated TeamHub capability and the
	// per-room grant observations used to decide resident prepare shaping.
	runCommunicationMu            sync.Mutex
	runCommunicationServerID      string
	runCommunicationServerCapable bool
	runCommunicationContextGrants map[string]bool
	// byokEndpoint holds whether the current Agent Service declared
	// serviceFeatureByokEndpoint in its welcome.
	byokEndpoint atomic.Bool
	// byokConcurrency holds whether the current Agent Service declared
	// serviceFeatureByokConcurrency in its welcome.
	byokConcurrency atomic.Bool
	// byokDisplayName holds whether the current Agent Service declared
	// serviceFeatureByokDisplayName in its welcome.
	byokDisplayName  atomic.Bool
	selfHostedModels atomic.Bool
	// directPiModelSource holds whether the current Agent Service declared
	// serviceFeatureDirectPiModelSource in its welcome.
	directPiModelSource atomic.Bool
	// localGatewayV1 holds whether the current Agent Service declared
	// serviceFeatureLocalGatewayV1 in its welcome.
	localGatewayV1 atomic.Bool
	// antigravityModelSource holds whether the current Agent Service declared
	// serviceFeatureAntigravityModelSource in its welcome.
	antigravityModelSource atomic.Bool
	// localModelsDiagnostics holds whether the current Agent Service declared
	// serviceFeatureLocalModelsDiagnostics in its welcome.
	localModelsDiagnostics atomic.Bool
	// localModelsEngine holds whether the current Agent Service declared
	// serviceFeatureLocalModelsEngine in its welcome.
	localModelsEngine atomic.Bool
	// localModelsConcurrencyProbe holds whether the current Agent Service
	// declared serviceFeatureLocalModelsConcurrencyProbe in its welcome.
	localModelsConcurrencyProbe atomic.Bool
	// localModelsExternalHolders holds whether the current Agent Service
	// declared serviceFeatureLocalModelsExternalHolders in its welcome.
	localModelsExternalHolders atomic.Bool
	// localModelsStorage holds whether the current Agent Service declared
	// serviceFeatureLocalModelsStorage in its welcome.
	localModelsStorage atomic.Bool
	// localModelsAdmissionV2 holds whether the current Agent Service declared
	// serviceFeatureLocalModelsAdmissionV2 in its welcome.
	localModelsAdmissionV2 atomic.Bool
	// localModelsCatalogV2 holds whether the current Agent Service declared
	// serviceFeatureLocalModelsCatalogV2 in its welcome.
	localModelsCatalogV2 atomic.Bool
	// localModelsBestForTier holds whether the current Agent Service declared
	// serviceFeatureLocalModelsBestForTier in its welcome.
	localModelsBestForTier atomic.Bool
	// localModelsDownloadSource holds whether the current Agent Service declared
	// serviceFeatureLocalModelsDownloadSource in its welcome.
	localModelsDownloadSource atomic.Bool
	// localModelsForwardCompat holds whether the current Agent Service declared
	// serviceFeatureLocalModelsForwardCompat in its welcome.
	localModelsForwardCompat atomic.Bool
	// localModelsKitUpdate holds whether the current Agent Service declared
	// serviceFeatureLocalModelsKitUpdate in its welcome.
	localModelsKitUpdate atomic.Bool
	// localModelsKitCurrentEngines holds whether the current Agent Service
	// declared serviceFeatureLocalModelsKitCurrentEngines in its welcome.
	localModelsKitCurrentEngines atomic.Bool
	// localModelsKitAutoUpdate holds whether the current Agent Service declared
	// serviceFeatureLocalModelsKitAutoUpdate in its welcome.
	localModelsKitAutoUpdate atomic.Bool
	// localModelsEngineUpgrade holds whether the current Agent Service declared
	// serviceFeatureLocalModelsEngineUpgrade in its welcome.
	localModelsEngineUpgrade atomic.Bool
	// localSpeechForwardCompat holds whether the current Agent Service declared
	// serviceFeatureLocalSpeechForwardCompat in its welcome.
	localSpeechForwardCompat atomic.Bool
	remoteAudioMetadata      atomic.Bool
	localModelsInactive      atomic.Bool
	downloadSourceFile       string
	legacyDownloadSourceFile string
	downloadSourceEnv        map[string]string
	// downloadSourceMu serializes set and redetect so region.json writes do not overlap.
	downloadSourceMu sync.Mutex
	// localModelLoadingStatus holds whether the current Agent Service declared
	// serviceFeatureLocalModelLoadingStatus in its welcome.
	localModelLoadingStatus   atomic.Bool
	prestartRuntimeStages     atomic.Bool
	activityProgress          atomic.Bool
	mcpDiagnosis              atomic.Bool
	mcpToolsBaselineFeature   atomic.Bool
	mcpDiagnosisTimeout       time.Duration
	mcpDiagnosisPostExitGrace time.Duration
	modelResponseTelemetry    atomic.Bool
	modelResponseTruncation   atomic.Bool
	modelResponsePromptCache  atomic.Bool
	// modelInvokeOutcomes holds whether the current Agent Service declared
	// serviceFeatureModelInvokeOutcomes in its welcome.
	modelInvokeOutcomes atomic.Bool
	// modelInvokeFailureCode holds whether the current Agent Service declared
	// serviceFeatureModelInvokeFailureCode in its welcome.
	modelInvokeFailureCode atomic.Bool
	// localHealthTuning holds whether the current Agent Service declared
	// serviceFeatureLocalHealthTuning in its welcome.
	localHealthTuning atomic.Bool
	healthMu          sync.RWMutex
	healthService     *lhealth.Service
	healthCollector   *telemetry.Collector
	welcomeSeen       bool
	prewarmOnce       sync.Once
	welcomedAt        time.Time
	daemonID          string
	activeMu          sync.Mutex
	admissionMu       sync.Mutex
	// localModelUnavailable holds whether the current Agent Service declared
	// serviceFeatureLocalModelUnavailable in its welcome.
	localModelUnavailable atomic.Bool
	// modelGatewayUnavailable holds whether the current Agent Service declared
	// serviceFeatureModelGatewayUnavailable in its welcome.
	modelGatewayUnavailable atomic.Bool
	// byokAuthenticationFailed holds whether the current Agent Service declared
	// serviceFeatureByokAuthenticationFailed in its welcome.
	byokAuthenticationFailed atomic.Bool
	// runtimeFailureDetail holds whether the current Agent Service declared
	// serviceFeatureRuntimeFailureDetail in its welcome.
	runtimeFailureDetail atomic.Bool
	// quotaLimitMetadata holds whether the current Agent Service declared
	// serviceFeatureQuotaLimitMetadata in its welcome.
	quotaLimitMetadata atomic.Bool
	// antigravityVault holds whether the current Agent Service declared
	// serviceFeatureAntigravityVault in its welcome.
	antigravityVault     atomic.Bool
	antigravityInspector *provider.AntigravityAccountInspector
	antigravityEnv       func() map[string]string
	antigravityRefresh   func()
	// googleDirect holds whether the current Agent Service declared
	// serviceFeatureGoogleDirect in its welcome.
	googleDirect atomic.Bool
	googleOAuth  *googleoauth.Manager
	// operationBackgroundWait holds whether the current Agent Service declared
	// serviceFeatureOperationBackgroundWait in its welcome.
	operationBackgroundWait atomic.Bool
	// dynamicReasoningEfforts holds whether the current Agent Service declared
	// serviceFeatureDynamicReasoningEfforts in its welcome.
	dynamicReasoningEfforts atomic.Bool
	// herdrCoreV1 holds whether the current Agent Service declared
	// serviceFeatureHerdrCoreV1 in its welcome.
	herdrCoreV1 atomic.Bool
	// herdrCoreStream holds whether the current Agent Service declared
	// serviceFeatureHerdrCoreStream in its welcome.
	herdrCoreStream atomic.Bool
	// herdrCoreStatusKind holds whether the current Agent Service declared
	// serviceFeatureHerdrCoreStatusKind in its welcome.
	herdrCoreStatusKind atomic.Bool
	// herdrCorePhoneAlertGate holds whether the current Agent Service declared
	// serviceFeatureHerdrCorePhoneAlertGate in its welcome.
	herdrCorePhoneAlertGate atomic.Bool
	herdrCoreViewer         atomic.Bool
	// windowsGitBashFeature holds whether the current Agent Service declared
	// serviceFeatureWindowsGitBash in its welcome.
	windowsGitBashFeature atomic.Bool
	// runtimeAvailableVersion holds whether the current Agent Service declared
	// serviceFeatureRuntimeAvailableVersion in its welcome.
	runtimeAvailableVersion atomic.Bool
	// runtimeIdentityDiagnostics holds whether the current Agent Service declared
	// serviceFeatureRuntimeIdentityDiagnostics in its welcome.
	runtimeIdentityDiagnostics atomic.Bool
	// runtimeHealth holds whether the current Agent Service declared
	// serviceFeatureRuntimeHealth in its welcome.
	runtimeHealth                 atomic.Bool
	runtimeCommands               atomic.Bool
	runtimeCatalogDiagnosticCodes atomic.Bool
	// sandboxPassport holds whether the current Agent Service declared
	// serviceFeatureSandboxPassport in its welcome.
	sandboxPassport atomic.Bool
	// dshRuntime holds whether the current Agent Service declared
	// serviceFeatureDSHRuntime in its welcome, allowing "dsh" in runtime
	// diagnostics, registrations, and usage payloads.
	dshRuntime atomic.Bool
	// dshExtensions holds whether the current Agent Service declared
	// serviceFeatureDSHExtensions in its welcome.
	dshExtensions atomic.Bool
	cliTools      atomic.Bool
	// antigravityHistory holds whether the current Agent Service declared
	// serviceFeatureAntigravityHistory in its welcome.
	antigravityHistory atomic.Bool
	// antigravityUsageProvider holds whether the current Agent Service declared
	// serviceFeatureAntigravityUsageProvider in its welcome.
	antigravityUsageProvider atomic.Bool
	// piUsageProvider holds whether the current Agent Service declared
	// serviceFeaturePiUsageProvider in its welcome.
	piUsageProvider atomic.Bool
	// byorUsageProvider holds whether the current Agent Service declared
	// serviceFeatureBYORUsageProvider in its welcome.
	byorUsageProvider atomic.Bool
	// modelInvokeUsageDetails holds whether the current Agent Service declared
	// serviceFeatureModelInvokeUsageDetails in its welcome.
	modelInvokeUsageDetails atomic.Bool
	// modelInvokeDelta holds whether the current Agent Service declared
	// serviceFeatureModelInvokeDelta in its welcome.
	modelInvokeDelta atomic.Bool
	// sessionCompactUsage holds whether the current Agent Service declared
	// serviceFeatureSessionCompactUsage in its welcome.
	sessionCompactUsage atomic.Bool
	// compactionTokenDetails holds whether the current Agent Service declared
	// serviceFeatureCompactionTokenDetails in its welcome.
	compactionTokenDetails atomic.Bool
	// browserPairing holds whether the current Agent Service declared
	// serviceFeatureBrowserPairing in its welcome.
	browserPairing atomic.Bool
	// localPlugins holds whether the current Agent Service declared
	// serviceFeaturePlugins in its welcome.
	localPlugins atomic.Bool
	// runnerDraining holds whether the current Agent Service declared
	// serviceFeatureRunnerDraining in its welcome.
	runnerDraining atomic.Bool
	// hostMemoryPressureFeature holds whether the current Agent Service declared
	// serviceFeatureHostMemoryPressure in its welcome.
	hostMemoryPressureFeature atomic.Bool
	// hostMemoryPressurePolicyFeature holds whether the current Agent Service
	// accepts host_memory_pressure_policy in runner.heartbeat.
	hostMemoryPressurePolicyFeature atomic.Bool
	// systemTelemetryPinnedSource holds whether the current Agent Service accepts
	// pinned_retrieval_source on capability.system_telemetry snapshots.
	systemTelemetryPinnedSource atomic.Bool
	lastHostMemoryPressure      atomic.Value // string ("normal" | "warning" | "critical")
	idleEvictInFlight           atomic.Bool
	sampleHostMemory            func() telemetry.HostMemorySnapshot
	// routinePrecheck holds whether the current Agent Service declared
	// serviceFeatureRoutinePrecheck in its welcome.
	routinePrecheck atomic.Bool
	// lookAroundProbe holds whether the current Agent Service declared
	// serviceFeatureLookAroundProbe in its welcome.
	lookAroundProbe atomic.Bool
	// agentTaskWorktree holds whether the current Agent Service declared
	// serviceFeatureAgentTaskWorktree in its welcome.
	agentTaskWorktree   atomic.Bool
	lookAroundWakeCheck wakeCheckFunc
	workspaceGrantRoots map[string]lingercontext.WorkspaceGrant
	// localPluginSetup holds whether the current Agent Service declared
	// serviceFeaturePluginSetup in its welcome.
	localPluginSetup atomic.Bool
	// localPluginMedia holds whether the current Agent Service declared
	// serviceFeaturePluginMedia in its welcome.
	localPluginMedia atomic.Bool
	// authorityRevision counts, under admissionMu, the commands that can change
	// what an accepted Operation may start with: Registration snapshots, Agent
	// Runner commands and Context commands. A start whose revision is unchanged
	// after its off-lock MCP preparation needs no second Resolve.
	authorityRevision uint64
	activeOperations  map[string]*activeOperation
	// migratingAgents tracks per-agent legacy output migrations holding an
	// admission gate under activeMu so operations and migrations never race.
	migratingAgents map[string]int
	// A yielded Operation whose native cleanup is unknown still occupies this
	// Computer. Its Runtime refuses new work until the Daemon restarts.
	uncleanOperations        []OperationIdentity
	preparationMu            sync.Mutex
	preparedOperations       map[string]*preparedOperation
	providerPrepareMu        sync.Mutex
	providerPrepares         map[string]*providerPrepare
	sessionCompactMu         sync.Mutex
	sessionCompacts          map[string]*sessionCompact
	takeParkedSession        func(runtimeType, contextKey string) parkedSession
	touchParkedResident      func(runtimeType, contextKey string) bool
	modelInvoker             ModelInvoker
	modelInvokeMu            sync.Mutex
	modelInvokes             map[string]*modelInvoke
	localModels              LocalModelLibrary
	defaultIdleUnloadTTL     time.Duration
	resetDefaultsMu          cancellableMutex
	piSessionCache           piSessionCache
	localModelsStateDir      string
	basePiAgentDir           string
	localModelsKit           LocalModelsKitUpdater
	localSpeech              LocalSpeechLibrary
	localTts                 LocalTtsLibrary
	audioProvider            *multimodal.AudioProvider
	localMedia               *LocalMediaService
	worldRadio               *worldradio.Gateway
	atlasVideos              *atlasvideos.Gateway
	explicitWorldRadio       *worldradio.Gateway
	explicitAtlasVideos      *atlasvideos.Gateway
	worldRadioAllowedOrigins []string
	externalGateway          *ExternalGatewayService
	gitGateway               *GitGatewayService
	modelSource              ModelSourceManager
	localPlugin              PluginManager
	systemTelemetry          SystemTelemetryProvider
	localAiControl           *LocalAiController
	telemetryTracker         *telemetry.Tracker
	uiAdvisorModel           string
	// dialNetwork opens and closes one connection for the reachability check
	// after a failed model call; nil dials for real.
	dialNetwork         func(ctx context.Context, network, address string) error
	runtimeSetup        RuntimeSetupManager
	pinnedMinimalSkills *native.PinnedMinimalSkillsCache
	// localModelsMu orders runner.local_models sends with their revision.
	localModelsMu             sync.Mutex
	localModelsRevision       uint64
	localModelsPublishTimeout time.Duration
	// localModelsKitMu orders runner.local_models_kit sends, revision, and throttle state.
	localModelsKitMu             sync.Mutex
	localModelsKitRevision       uint64
	localModelsKitLastState      localmodels.KitUpdateState
	localModelsKitLastSent       time.Time
	localModelsKitActionMu       sync.Mutex
	localModelsKitActionInFlight bool
	// localSpeechMu orders runner.local_speech sends with their revision.
	localSpeechMu       sync.Mutex
	localSpeechRevision uint64
	lastSpeechBase      *wire.LocalSpeechSnapshot
	// localTtsMu orders runner.local_tts sends with their revision.
	localTtsMu       sync.Mutex
	localTtsRevision uint64
	lastTtsBase      *wire.LocalTtsSnapshot
	ttsStreamsMu     sync.Mutex
	ttsStreams       map[string]*ttsStreamEntry
	// welcomeBootstrapMu serializes and cancels overlapping welcome capability
	// refreshes so reconnects never launch a 3-way parallel Python startup burst.
	welcomeBootstrapMu     sync.Mutex
	welcomeBootstrapCancel context.CancelFunc
	welcomeBootstrapGen    uint64
	welcomeRefreshStagger  time.Duration
	operationWG            sync.WaitGroup
	inputWG                sync.WaitGroup
	preparationWG          sync.WaitGroup
	roomWarmupWG           sync.WaitGroup
	warmupRoomPrefix       func(ctx context.Context, req RoomPrefixWarmupRequest) (int, error)
	probeRoomWarmupCaps    func(ctx context.Context, model string) localmodels.RoomWarmupPlan
	roomWarmupDebounce     time.Duration
	roomWarmupTimeout      time.Duration
	// roomWarmupMu is strictly a leaf lock protecting Layer-2 Room prefix warm-up
	// state; never acquire another lock while holding roomWarmupMu.
	roomWarmupMu                    sync.Mutex
	roomWarmupClosed                bool
	roomWarmupSuspended             bool
	roomWarmupRunning               int
	roomWarmupGen                   uint64
	roomWarmupCapGen                uint64
	roomWarmupActive                roomWarmupSlot
	roomContextRuntimeEpoch         uint64
	roomComposeSeq                  uint64
	roomWarmupLatestSeq             uint64
	roomContextRuntimes             map[string]roomContextRuntimeRecord
	roomPrepareAgents               map[string]roomPrepareRecord
	roomWarmupWarmed                map[string]roomWarmupWarmedEntry
	roomWarmupCapCache              map[string]roomWarmupCapEntry
	cleanupWG                       sync.WaitGroup
	herdrCoreStreamsMu              sync.Mutex
	herdrCoreStreams                map[string]*herdrCoreAttachBridge
	herdrCoreStreamsCloseGen        uint64
	herdrCoreStreamsWG              sync.WaitGroup
	airlockReconcileMu              sync.Mutex
	airlockReconcileCancel          context.CancelFunc
	airlockReconcileWG              sync.WaitGroup
	capabilityCommands              capabilityCommandTracker
	capabilityRejectWriter          atomic.Pointer[capabilityRejectWriter]
	capabilityRejectQueueLimit      int
	heartbeat                       connectionHeartbeat
	heartbeatNotify                 chan struct{}
	draining                        bool
	closing                         bool
	updateDrainEpoch                uint64
	selfUpdate                      SelfUpdater
	retryDelay                      func(int) time.Duration
	stableConnection                time.Duration
	now                             func() time.Time
	displayName                     string
	runtimes                        []string
	runtimeDiagnostics              json.RawMessage
	pluginInventory                 *wire.PluginInventory
	antigravityAccountKeyHash       string
	antigravityState                antigravityIdentityState
	hasAntigravityPendingCredGen    bool
	antigravityPendingCredGen       uint64
	antigravityRefreshInFlight      bool
	antigravityRefreshSeq           uint64
	antigravityRefreshInFlightSeq   uint64
	antigravityRefreshTarget        string
	antigravityRefreshRequestedAt   time.Time
	antigravityLastProbedHostTarget string
	workspaceGrants                 json.RawMessage
	stateDirectory                  string
	runtimeHomeRoot                 string
	antigravityHome                 string
	runtimeObservations             []transport.RegistrationObservation
	inventoryMu                     sync.RWMutex
	diagnosticsRevision             uint64
	connectionMu                    sync.Mutex
	diagnosticsStream               transport.Stream
	sentDiagnosticsRevision         uint64
	// localModelsStream is the live connection when its Agent Service
	// accepts runner.local_models; nil otherwise.
	localModelsStream transport.Stream
	// localModelsKitStream is the live connection when its Agent Service
	// accepts runner.local_models_kit; nil otherwise.
	localModelsKitStream transport.Stream
	// localSpeechStream is the live connection when its Agent Service
	// accepts runner.local_speech; nil otherwise.
	localSpeechStream transport.Stream
	// localTtsStream is the live connection when its Agent Service
	// accepts runner.local_tts; nil otherwise.
	localTtsStream  transport.Stream
	operationStream transport.Stream
	// dispatcher is the live connection's command dispatcher. It is atomic so
	// DrainIfIdle can read it under admissionMu without taking connectionMu.
	dispatcher           atomic.Pointer[commandDispatcher]
	contextDispatchLimit int
	fatalMu              sync.Mutex
	fatalErr             error
	gatewayStateMu       sync.RWMutex
	reconciled           bool
	gatewayState         string
	// welcomedEpochs are the connection epochs this process was welcomed
	// with, under gatewayStateMu. A start sent on any other epoch was sent to
	// an earlier Daemon process.
	welcomedEpochs map[uint64]bool
	locallyStopped map[string]bool
	shutdownReason string

	// Reversible full <-> gateway_only mode supervision.
	modeTransitionMu      sync.Mutex
	modeMu                sync.Mutex
	mode                  string
	standaloneGatewayOnly bool
	modeChanged           chan struct{}
	runCtx                context.Context
	connCancel            context.CancelFunc
	meshCancel            context.CancelFunc
	meshDone              chan struct{}
	automationPrefEnabled bool
	worldRadioAirGapped   bool
	atlasVideosAirGapped  bool
	onModeChange          func(mode string)
}

type activeOperation struct {
	identity                OperationIdentity
	ctx                     context.Context
	cancel                  context.CancelCauseFunc
	execution               *provider.Execution
	reason                  string
	mcpProxies              *mcpproxy.Set
	releaseLocalModel       func()
	terminalCommitted       bool
	queueWaitMs             *uint64
	telemetryModelResponses int
	telemetryRecordedTokens int64
	telemetryStartedAt      time.Time
	inputMu                 sync.Mutex
	finishing               bool
	pendingInputs           map[string]*pendingOperationInput
	rejectionSnapshot       provider.RejectionSnapshot
	hasRejectionSnapshot    bool
	waitingForHuman         func() bool
	airlockSessionID        string
}

func New(options Options) (*Daemon, error) {
	if options.ControlPlane == nil && !options.StandaloneGatewayOnly {
		return nil, errors.New("daemon requires a control plane")
	}
	if options.IdentityStore == nil {
		return nil, errors.New("daemon requires an identity store")
	}
	if options.ComputerID == "" {
		return nil, errors.New("daemon requires a Computer identity")
	}
	if options.OperationResolver == nil {
		return nil, errors.New("daemon requires a local Operation resolver")
	}
	if err := provider.ValidateRuntimeSelection(options.EnabledRuntimes); err != nil {
		return nil, err
	}
	if err := validateRuntimeInventoryScope(options.EnabledRuntimes, options.Runtimes, options.RuntimeDiagnostics, options.RuntimeObservations); err != nil {
		return nil, err
	}
	if options.Ledger == nil || options.Registrations == nil || options.Assignments == nil {
		return nil, errors.New("daemon requires Operation, Registration and Assignment stores")
	}
	executor := options.Executor
	if executor.QuotaCooldown == nil {
		executor.QuotaCooldown = provider.NewQuotaCooldownTracker(executor.Now)
	}
	antigravityInspector := options.AntigravityInspector
	if antigravityInspector == nil {
		antigravityInspector = provider.NewAntigravityAccountInspector(provider.AntigravityAccountInspectorOptions{
			Environment: options.AntigravityEnv,
			ResolveCLI:  options.AntigravityCLIExecutable,
		})
	}
	executor.AntigravityQuotaInspector = antigravityInspector
	var windowsGitBash *bool
	if options.WindowsGitBash != nil {
		enabled := *options.WindowsGitBash
		windowsGitBash = &enabled
	}
	initialMode, modeErr := NormalizeDaemonMode(options.InitialMode)
	if modeErr != nil {
		return nil, modeErr
	}
	if options.StandaloneGatewayOnly {
		initialMode = DaemonModeGatewayOnly
	}
	initialGatewayState := "connecting"
	if initialMode == DaemonModeGatewayOnly {
		initialGatewayState = GatewayStateGatewayOnly
	}
	localMedia := resolveDefaultLocalMedia(options.LocalMedia, options.StateDirectory, options.LocalModels)
	var sharedArbiter *multimodal.MemoryArbiter
	if localMedia != nil {
		sharedArbiter = localMedia.arbiter
	}
	if sharedArbiter != nil && options.LocalModels != nil {
		if setter, ok := options.LocalModels.(interface {
			SetMemoryArbiter(localmodels.MemoryArbiterGuard)
		}); ok {
			hasExisting := false
			if checker, ok := options.LocalModels.(interface{ HasMemoryArbiter() bool }); ok {
				hasExisting = checker.HasMemoryArbiter()
			}
			if options.LocalMedia != nil || !hasExisting {
				setter.SetMemoryArbiter(sharedArbiter)
			}
		}
		if localMedia != nil && localMedia.yieldPublisher != nil {
			if pubSetter, ok := options.LocalModels.(interface {
				SetMemoryArbiterYieldPublisher(*localmodels.MemoryArbiterYieldPublisher)
			}); ok {
				pubSetter.SetMemoryArbiterYieldPublisher(localMedia.yieldPublisher)
			}
		}
	}
	audioProvider := resolveDefaultAudioProvider(options.AudioProvider, options.StateDirectory, options.LocalModelsStateDir, options.LocalModels, sharedArbiter)
	if localMedia != nil && audioProvider != nil {
		localMedia.SetAudioMemoryProbe(audioProvider.ResidentMemory)
	}
	d := &Daemon{
		uiAdvisorModel:                 strings.TrimSpace(options.UIAdvisorModel),
		controlPlane:                   options.ControlPlane,
		pinnedMinimalSkills:            options.PinnedMinimalSkills,
		identityStore:                  options.IdentityStore,
		executor:                       executor,
		gitGateway:                     NewGitGatewayService(options.GitGateway),
		antigravityInspector:           antigravityInspector,
		antigravityEnv:                 options.AntigravityEnv,
		antigravityRefresh:             options.OnAntigravityRefreshRequested,
		googleOAuth:                    resolveGoogleOAuthManager(options.GoogleOAuth, options.StateDirectory),
		protocolVersion:                protocol.Version,
		computerID:                     options.ComputerID,
		operationResolver:              options.OperationResolver,
		enabledRuntimes:                append([]string(nil), options.EnabledRuntimes...),
		activeOperations:               make(map[string]*activeOperation),
		preparedOperations:             make(map[string]*preparedOperation),
		providerPrepares:               make(map[string]*providerPrepare),
		sessionCompacts:                make(map[string]*sessionCompact),
		takeParkedSession:              takeNativeParkedSession,
		touchParkedResident:            native.TouchParkedResidentForContextRuntime,
		warmupRoomPrefix:               options.WarmupRoomPrefix,
		probeRoomWarmupCaps:            options.ProbeRoomWarmupCapabilities,
		sampleHostMemory:               options.SampleHostMemory,
		modelInvoker:                   options.ModelInvoker,
		modelInvokes:                   make(map[string]*modelInvoke),
		localModels:                    options.LocalModels,
		defaultIdleUnloadTTL:           options.DefaultIdleUnloadTTL,
		localModelsStateDir:            options.LocalModelsStateDir,
		basePiAgentDir:                 options.BasePiAgentDir,
		localSpeech:                    options.LocalSpeech,
		localTts:                       options.LocalTts,
		audioProvider:                  audioProvider,
		localMedia:                     localMedia,
		ttsStreams:                     make(map[string]*ttsStreamEntry),
		modelSource:                    options.ModelSource,
		localPlugin:                    options.Plugin,
		downloadSourceFile:             options.DownloadSourceFile,
		legacyDownloadSourceFile:       options.LegacyDownloadSourceFile,
		downloadSourceEnv:              options.DownloadSourceEnv,
		systemTelemetry:                options.SystemTelemetry,
		localAiControl:                 NewLocalAiController(options.ComputerID),
		telemetryTracker:               options.TelemetryTracker,
		runtimeSetup:                   options.RuntimeSetup,
		welcomeRefreshStagger:          defaultWelcomeRefreshStagger,
		contextDispatchLimit:           defaultContextDispatchLimit,
		capabilityCommands:             capabilityCommandTracker{maxConcurrent: defaultCapabilityCommandLimit},
		retryDelay:                     defaultRetryDelay(options.RetryDelay),
		stableConnection:               stableGatewayConnection,
		now:                            time.Now,
		displayName:                    options.DisplayName,
		runtimes:                       append([]string(nil), options.Runtimes...),
		runtimeDiagnostics:             append(json.RawMessage(nil), options.RuntimeDiagnostics...),
		pluginInventory:                options.PluginInventory,
		antigravityAccountKeyHash:      strings.TrimSpace(options.AntigravityAccountKeyHash),
		antigravityState:               antigravityIdentityStateFromJSON(options.RuntimeDiagnostics, options.AntigravityAccountKeyHash),
		workspaceGrants:                append(json.RawMessage(nil), options.WorkspaceGrants...),
		workspaceGrantRoots:            cloneWorkspaceGrantRoots(options.WorkspaceGrantRoots),
		stateDirectory:                 options.StateDirectory,
		runtimeHomeRoot:                options.RuntimeHomeRoot,
		antigravityHome:                options.AntigravityHome,
		runtimeObservations:            append([]transport.RegistrationObservation(nil), options.RuntimeObservations...),
		diagnosticsRevision:            nextRevisionAbove(1, options.RuntimeObservations),
		gatewayState:                   initialGatewayState,
		locallyStopped:                 make(map[string]bool),
		welcomedEpochs:                 make(map[uint64]bool),
		mode:                           initialMode,
		standaloneGatewayOnly:          options.StandaloneGatewayOnly,
		modeChanged:                    make(chan struct{}, 1),
		automationPrefEnabled:          true,
		onModeChange:                   options.OnModeChange,
		explicitWorldRadio:             options.WorldRadio,
		explicitAtlasVideos:            options.AtlasVideos,
		worldRadioAllowedOrigins:       append([]string(nil), options.WorldRadioAllowedOrigins...),
		ledger:                         options.Ledger,
		registrations:                  options.Registrations,
		assignments:                    options.Assignments,
		contextViews:                   options.ContextViews,
		localSkills:                    options.LocalSkills,
		localTools:                     options.LocalTools,
		localVaults:                    options.LocalVaults,
		feishuMail:                     localtools.NewFeishuMail(),
		browserConnections:             options.BrowserConnections,
		computerPermissions:            options.ComputerPermissions,
		owners:                         options.Owners,
		cliCredentials:                 options.CLICredentials,
		windowsGitBash:                 windowsGitBash,
		teamhubCLIBin:                  options.TeamHubCLIBin,
		openMCPProxies:                 mcpproxy.Open,
		mcpToolsBaseline:               resolveMCPToolsBaselineStore(options.MCPToolsBaselineStore, options.StateDirectory),
		onModelUnavailable:             options.OnModelUnavailable,
		captureModelRejectionSnapshot:  options.CaptureModelRejectionSnapshot,
		onModelUnavailableWithSnapshot: options.OnModelUnavailableWithSnapshot,
		onRuntimeAuthFailure:           options.OnRuntimeAuthFailure,
		herdrPanes:                     options.HerdrPanes,
		herdrCore:                      options.HerdrCore,
		herdrCoreDiscover:              options.HerdrCoreDiscover,
		herdrCoreRepairer:              options.HerdrCoreSessionRepairer,
		herdrCorePaneHealth:            options.HerdrCorePaneHealth,
		herdrCoreTranscript:            options.HerdrCoreTranscript,
		herdrCorePTYUsage:              options.HerdrCorePTYUsage,
		herdrCoreStreamTarget:          resolveHerdrCoreStreamTarget(options.HerdrCoreStream, options.ControlPlane),
		gatewayOrigin:                  gatewayHTTPOrigin(options.ControlPlane),
		worktrees:                      resolveWorktreeManager(options.Worktrees, options.StateDirectory),
		herdrCoreStreams:               make(map[string]*herdrCoreAttachBridge),
		heartbeatNotify:                make(chan struct{}, 1),
		modelInvokeUnready:             options.ModelInvokeUnready,
	}
	if d.cliCredentials != nil && d.gatewayOrigin != "" {
		d.cliCredentials.SetURLRewriter(d.resolveGatewayLoopbackURL)
	}
	if d.localAiControl != nil {
		d.localAiControl.SetDisplayName(d.displayName)
		if d.localVaults != nil {
			d.localAiControl.SetLocalVaults(d.localVaults)
		}
		if d.systemTelemetry != nil {
			d.localAiControl.SetSystemTelemetry(d.systemTelemetry)
			if rollup, ok := d.systemTelemetry.(PerfRollupProvider); ok {
				d.localAiControl.SetPerfRollupProvider(rollup)
			}
		}
		d.localAiControl.SetHubSearchConfig(options.DownloadSourceFile, options.LegacyDownloadSourceFile, options.DownloadSourceEnv)
		d.localAiControl.SetDecisionWaitTimeout(defaultLocalAiDecisionWaitTimeout)
		d.localAiControl.SetHasActiveOperation(func() bool {
			d.activeMu.Lock()
			defer d.activeMu.Unlock()
			return len(d.activeOperations) > 0
		})
		if d.stateDirectory != "" {
			d.localAiControl.SetStateDir(d.stateDirectory)
		}
		if d.mcpToolsBaseline != nil {
			d.localAiControl.SetMCPToolsBaselineStore(d.mcpToolsBaseline)
		}
		if options.LookupDSHRuntime != nil {
			d.localAiControl.SetDSHRuntimeLookup(options.LookupDSHRuntime)
		}
		if d.localMedia != nil {
			if strings.TrimSpace(d.computerID) != "" {
				d.localMedia.SetComputerID(d.computerID)
			}
			d.localAiControl.SetLocalMedia(d.localMedia)
		}
		if d.audioProvider != nil {
			if !d.audioProvider.HasRemoteAudioSelector() {
				d.audioProvider.SetRemoteAudioSelector(d.remoteAudioSelector)
			}
			d.audioProvider.SetChangeCallbacks(d.republishMergedLocalSpeech, d.republishMergedLocalTts)
			d.localAiControl.SetOnHardwareAccelChange(func(enabled bool) {
				d.audioProvider.ReloadHardwareAccel(enabled)
			})
		}
		if d.stateDirectory != "" {
			d.externalGateway = NewExternalGatewayService(ExternalGatewayServiceOptions{
				StateDir: d.stateDirectory,
				Env:      options.DownloadSourceEnv,
				Airlock:  d.localAiControl,
			})
			d.localAiControl.SetExternalGateway(d.externalGateway)
		}
		if snapshotter, ok := d.localModels.(localModelSnapshotProvider); ok {
			d.localAiControl.SetLocalModelsSnapshotter(snapshotter.Snapshot)
		}
		wireLocalAiControllerLocalFallback(d.localAiControl, d.localModels)
		if airlockSource, ok := d.modelSource.(airlockAwareModelSource); ok {
			airlockSource.SetAirlockProvider(d.localAiControl)
			d.localAiControl.SetOnAirlockPolicyChange(func() {
				d.reconcileAirlockGateway()
			})
		}
		if breakerAware, ok := d.localTools.(interface {
			SetOutboundBreaker(localtools.OutboundBreaker)
		}); ok {
			breakerAware.SetOutboundBreaker(d.localAiControl)
		}
		if blockedAware, ok := d.localTools.(interface {
			SetCuaBlockedApps(*permission.CuaBlockedAppsStore)
		}); ok {
			blockedAware.SetCuaBlockedApps(d.localAiControl.CuaBlockedAppsStore())
		}
		if runningAware, ok := d.localTools.(interface {
			ListRunningCuaApps(context.Context) ([]permission.RunningCuaApp, error)
		}); ok {
			d.localAiControl.SetRunningCuaAppsLister(runningAware.ListRunningCuaApps)
		}
	}
	if options.LocalModelsKit != nil {
		d.SetLocalModelsKitUpdater(options.LocalModelsKit)
	}
	if initialMode != DaemonModeGatewayOnly {
		d.worldRadio = resolveDefaultWorldRadio(d, options.WorldRadio, options.WorldRadioAllowedOrigins)
		d.atlasVideos = resolveDefaultAtlasVideos(d, options.AtlasVideos, options.WorldRadioAllowedOrigins)
	} else {
		d.worldRadio = options.WorldRadio
		d.atlasVideos = options.AtlasVideos
	}
	d.startupBackfillPending.Store(options.StartupBackfillPending)
	return d, nil
}

// LocalAiControl exposes the Daemon's live Privacy Airlock and Compute Mesh
// controller, or nil when disabled.
func (d *Daemon) LocalAiControl() *LocalAiController {
	if d == nil {
		return nil
	}
	return d.localAiControl
}

// QuotaCooldown exposes the Daemon's in-memory subscription quota cooldown
// tracker so runtime monitoring can confirm or invalidate adopted wrapper
// accounts cleanly without double invalidation.
func (d *Daemon) QuotaCooldown() *provider.QuotaCooldownTracker {
	if d == nil {
		return nil
	}
	return d.executor.QuotaCooldown
}

func (d *Daemon) reconcileAirlockGateway() {
	if d == nil || d.modelSource == nil {
		return
	}
	d.admissionMu.Lock()
	if d.closing {
		d.admissionMu.Unlock()
		return
	}
	d.airlockReconcileMu.Lock()
	if d.airlockReconcileCancel != nil {
		d.airlockReconcileCancel()
	}
	ctx, cancel := context.WithTimeout(context.Background(), airlockGatewayReconcileTimeout)
	d.airlockReconcileCancel = cancel
	d.airlockReconcileWG.Add(1)
	d.airlockReconcileMu.Unlock()
	d.admissionMu.Unlock()

	go func() {
		defer d.airlockReconcileWG.Done()
		defer cancel()
		if err := d.modelSource.EnsureGateway(ctx, "pi"); err != nil && ctx.Err() == nil {
			slog.Warn("privacy.airlock.gateway_reconcile_failed", "error", redact.Text(err.Error()))
		}
	}()
}

func (d *Daemon) cancelAirlockReconcile() {
	d.airlockReconcileMu.Lock()
	cancel := d.airlockReconcileCancel
	d.airlockReconcileCancel = nil
	d.airlockReconcileMu.Unlock()
	if cancel != nil {
		cancel()
	}
}

// LocalMedia exposes the Daemon's multimodal memory arbiter and loopback local
// media gateway service, or nil when disabled.
func (d *Daemon) LocalMedia() *LocalMediaService {
	if d == nil {
		return nil
	}
	return d.localMedia
}

// LocalMediaGatewayURL returns the active loopback URL of the local media HTTP
// gateway, or empty if not running.
func (d *Daemon) LocalMediaGatewayURL() string {
	if d == nil || d.localMedia == nil {
		return ""
	}
	return d.localMedia.GatewayURL()
}

// WindowsGitBashActive reports whether this Computer has a usable non-WSL Git
// Bash executable and the connected Agent Service negotiated windows_git_bash.
func (d *Daemon) WindowsGitBashActive() bool {
	return d.windowsGitBash != nil && *d.windowsGitBash && d.windowsGitBashFeature.Load()
}

// WindowsGitBashReport returns the negotiated windows_git_bash state to
// advertise on Windows Computers, or nil on non-Windows Computers or when the
// connected Agent Service did not advertise windows_git_bash.
func (d *Daemon) WindowsGitBashReport() *bool {
	if d.windowsGitBash == nil || !d.windowsGitBashFeature.Load() {
		return nil
	}
	enabled := *d.windowsGitBash
	return &enabled
}

// ByokDisplayNameReport returns true once the connected Agent Service declares
// the byok_display_name welcome feature so the service knows this Daemon
// accepts optional BYOK display_name fields without relying on release versions.
func (d *Daemon) ByokDisplayNameReport() *bool {
	if !d.byokDisplayName.Load() {
		return nil
	}
	enabled := true
	return &enabled
}

// Run loads or creates the Daemon Identity and keeps the Gateway stream
// connected until ctx ends or a terminal configuration error stops redials.
func (d *Daemon) Run(ctx context.Context) error {
	if base := d.operationTempBase(); base != "" {
		native.ConfigureAntigravityHookTempBase(base)
	}
	if d.localMedia != nil && d.stateDirectory != "" {
		if mediaErr := d.localMedia.Start(); mediaErr != nil {
			slog.Warn("local_media.gateway_start_failed", "error", mediaErr)
		}
	}
	d.modeTransitionMu.Lock()
	d.modeMu.Lock()
	d.runCtx = ctx
	initialMode := d.mode
	d.modeMu.Unlock()
	if initialMode != DaemonModeGatewayOnly {
		d.startFullModeSubsystems(ctx)
	} else {
		d.setGatewayState(GatewayStateGatewayOnly)
		if controller, ok := d.localTools.(computerUseController); ok {
			controller.SetComputerAutomationEnabled(false)
		}
	}
	d.modeTransitionMu.Unlock()
	if d.localAiControl != nil && d.localAiControl.AirlockActive() {
		if _, ok := d.modelSource.(airlockAwareModelSource); ok {
			d.reconcileAirlockGateway()
		}
	}
	defer func() {
		// Drain off-loop capability commands before closing audio, media,
		// external gateway, and runtime-setup dependencies they may still use.
		d.capabilityCommands.closeAndCancel()
		d.capabilityCommands.wait()
		d.modeTransitionMu.Lock()
		d.modeMu.Lock()
		d.runCtx = nil
		d.modeMu.Unlock()
		d.stopFullModeSubsystems(context.Background())
		d.modeTransitionMu.Unlock()
		d.gitGateway.Close()
		if d.externalGateway != nil {
			d.externalGateway.Close()
		}
		if d.audioProvider != nil {
			closeCtx, closeCancel := context.WithTimeout(context.Background(), 3*time.Second)
			_ = d.audioProvider.Close(closeCtx)
			closeCancel()
		}
		if d.localMedia != nil {
			closeCtx, closeCancel := context.WithTimeout(context.Background(), 3*time.Second)
			_ = d.localMedia.Close(closeCtx)
			closeCancel()
		}
		_, _ = native.StopAllParkedResidents()
		_ = native.CloseAntigravitySharedHookEndpoint()
		d.executor.QuotaCooldown.Close()
		if d.stateDirectory != "" {
			native.ConfigureAntigravityHookTempBase("")
		}
		if d.modelInvoker != nil {
			d.modelInvoker.Close()
		}
		if d.runtimeSetup != nil {
			d.runtimeSetup.Close()
		}
	}()
	deviceIdentity, err := d.identityStore.LoadOrCreate(ctx)
	if err != nil {
		return err
	}
	d.daemonID = deviceIdentity.DaemonID
	var quickRedialUntil time.Time
	for attempt := 0; ; attempt++ {
		if d.waitWhileGatewayOnly(ctx) {
			return ctx.Err()
		}
		d.setGatewayState("connecting")
		d.resetConnectionWelcome()
		if d.selfUpdate != nil {
			d.selfUpdate.ConnectionStarted()
		}
		connCtx, cancelConn := context.WithCancel(ctx)
		d.setActiveConnCancel(cancelConn)
		// Re-check mode after publishing connCancel so a concurrent SetMode
		// cannot miss cancelling this connection attempt.
		if d.DaemonMode() == DaemonModeGatewayOnly {
			cancelConn()
			d.setActiveConnCancel(nil)
			attempt = -1
			continue
		}
		err := d.runConnectionWithCancel(ctx, connCtx, deviceIdentity)
		cancelConn()
		d.setActiveConnCancel(nil)
		if fatalErr := d.fatalError(); fatalErr != nil {
			return fatalErr
		}
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if d.DaemonMode() == DaemonModeGatewayOnly {
			// Intentional park in gateway_only mode: zero reconnect noise.
			attempt = -1
			continue
		}
		d.setGatewayState("connecting")
		if err != nil {
			slog.Warn("Runner Gateway connection ended", "error", redact.Text(err.Error()))
		}
		welcomeSeen, _, welcomedAt := d.connectionWelcomeState()
		if err != nil && !welcomeSeen && d.selfUpdate != nil {
			d.selfUpdate.ConnectionFailed(err, transport.ClassifyConnectionFailure(err))
		}
		var authenticationError *transport.AuthenticationError
		if errors.As(err, &authenticationError) {
			d.setGatewayState("authentication-failed")
			<-ctx.Done()
			return ctx.Err()
		}
		var upgradeRequired *transport.UpgradeRequiredError
		if errors.As(err, &upgradeRequired) {
			d.setGatewayState("upgrade-required")
			<-ctx.Done()
			return ctx.Err()
		}
		var daemonIdentityInUse *transport.DaemonIdentityInUseError
		if errors.As(err, &daemonIdentityInUse) {
			d.setGatewayState("identity-conflict")
			<-ctx.Done()
			return ctx.Err()
		}
		if transport.IsGatewayRestart(err) {
			if !d.now().Before(quickRedialUntil) {
				slog.Info("Runner Gateway is restarting; redialing at the shortest delay", "window", gatewayRestartRedialWindow)
			}
			quickRedialUntil = d.now().Add(gatewayRestartRedialWindow)
		}
		if welcomeSeen && time.Since(welcomedAt) >= d.stableConnection {
			attempt = 0
		}
		var delay time.Duration
		if d.now().Before(quickRedialUntil) {
			delay = d.retryDelay(0)
		} else {
			delay = d.retryDelay(attempt)
		}
		timer := time.NewTimer(delay)
		select {
		case <-ctx.Done():
			timer.Stop()
			return ctx.Err()
		case <-d.modeChanged:
			timer.Stop()
			attempt = -1
		case <-timer.C:
		}
	}
}

func (d *Daemon) reportFatal(err error) {
	if err == nil {
		return
	}
	d.fatalMu.Lock()
	if d.fatalErr != nil {
		d.fatalMu.Unlock()
		return
	}
	d.fatalErr = err
	d.fatalMu.Unlock()

	d.Drain()
	d.connectionMu.Lock()
	stream := d.operationStream
	d.connectionMu.Unlock()
	if stream != nil {
		_ = stream.Close()
	}
}

func (d *Daemon) fatalError() error {
	d.fatalMu.Lock()
	defer d.fatalMu.Unlock()
	return d.fatalErr
}

func (d *Daemon) ActiveOperationCount() int {
	d.activeMu.Lock()
	defer d.activeMu.Unlock()
	return len(d.activeOperations)
}

// SetHumanWaitChangeHook registers a callback fired whenever a synchronous
// human approval wait (such as Privacy Airlock blocked-decision resolution)
// starts or completes so desktop status observers wake promptly.
func (d *Daemon) SetHumanWaitChangeHook(fn func()) {
	if d == nil || d.localAiControl == nil {
		return
	}
	d.localAiControl.SetOnHumanWaitChange(fn)
}

// ActiveExecutingOperationCount returns the number of active Operations that
// are actively executing rather than paused waiting for human approval/input
// (including native questions, phone waits, and synchronous Privacy Airlock
// human approval waiters).
func (d *Daemon) ActiveExecutingOperationCount() int {
	type opSnapshot struct {
		execution        *provider.Execution
		mcpProxies       *mcpproxy.Set
		waitingForHuman  func() bool
		airlockSessionID string
	}
	d.activeMu.Lock()
	ops := make([]opSnapshot, 0, len(d.activeOperations))
	for _, op := range d.activeOperations {
		if op == nil {
			continue
		}
		ops = append(ops, opSnapshot{
			execution:        op.execution,
			mcpProxies:       op.mcpProxies,
			waitingForHuman:  op.waitingForHuman,
			airlockSessionID: op.airlockSessionID,
		})
	}
	localAi := d.localAiControl
	d.activeMu.Unlock()

	if len(ops) == 0 {
		return 0
	}

	var airlockWaiters map[string]int
	if localAi != nil {
		airlockWaiters = localAi.WaitingHumanDecisionSessions()
	}

	executing := 0
	for _, op := range ops {
		if op.execution != nil && op.execution.HasActiveMachineInteraction() {
			executing++
			continue
		}
		// Classify each active operation strictly by its own human-wait state
		// (deduplicating interaction-bridge waits and Privacy Airlock waiters
		// on the same operation so one operation can never deduct another).
		waiting := (op.execution != nil && op.execution.WaitingForHuman()) ||
			(op.mcpProxies != nil && op.mcpProxies.WaitingForHuman()) ||
			(op.waitingForHuman != nil && op.waitingForHuman()) ||
			(op.airlockSessionID != "" && airlockWaiters[op.airlockSessionID] > 0)
		if !waiting {
			executing++
		}
	}
	return executing
}

// ActiveModelInvokeCount returns the number of in-flight one-shot model
// invocations.
func (d *Daemon) ActiveModelInvokeCount() int {
	d.modelInvokeMu.Lock()
	defer d.modelInvokeMu.Unlock()
	return len(d.modelInvokes)
}

// ActiveComputerUseApps returns the desktop applications currently controlled
// by active Computer Use Operations.
func (d *Daemon) ActiveComputerUseApps() []localtools.ComputerUseApp {
	controller, ok := d.localTools.(computerUseController)
	if !ok {
		return nil
	}
	return controller.ActiveComputerUseApps()
}

// StopComputerUseApp stops the ScreenCaptureKit overlay for the given
// application and cancels active Computer Use Operations targeting it.
func (d *Daemon) StopComputerUseApp(bundleID string, pid int) {
	if controller, ok := d.localTools.(computerUseController); ok {
		controller.StopComputerUseApp(bundleID, pid)
	}
}

// StopAllComputerUse stops all active ScreenCaptureKit overlays and cancels all
// active Computer Use Operations.
func (d *Daemon) StopAllComputerUse() {
	if controller, ok := d.localTools.(computerUseController); ok {
		controller.StopAllComputerUse()
	}
}

// SetComputerAutomationEnabled gates future Computer Use tool registration and
// stops active sessions and embedded cua-driver when disabled.
func (d *Daemon) SetComputerAutomationEnabled(enabled bool) {
	d.modeMu.Lock()
	d.automationPrefEnabled = enabled
	inGatewayOnly := d.mode == DaemonModeGatewayOnly
	d.modeMu.Unlock()
	if inGatewayOnly && enabled {
		// Record user preference without waking cua-driver while in gateway_only.
		return
	}
	if controller, ok := d.localTools.(computerUseController); ok {
		controller.SetComputerAutomationEnabled(enabled)
	}
}

// ContentURL returns the active Agent Service context content URL, or an empty
// string when the Daemon is not connected.
func (d *Daemon) ContentURL() string {
	if current := d.contentURL.Load(); current != nil {
		return *current
	}
	return ""
}

func (d *Daemon) DrainIfIdle() int {
	d.admissionMu.Lock()
	defer d.admissionMu.Unlock()
	d.activeMu.Lock()
	activeCount := len(d.activeOperations)
	d.activeMu.Unlock()
	d.preparationMu.Lock()
	preparationCount := len(d.preparedOperations)
	d.preparationMu.Unlock()
	// Queued and executing Context commands are work a self-update must not cut
	// off, and unacknowledged events live only in this process's memory.
	if active := activeCount + preparationCount + d.dispatcher.Load().activeCount() + d.ledger.Unacknowledged(); active > 0 {
		return active
	}
	if !d.draining {
		d.updateDrainEpoch++
	}
	d.draining = true
	d.notifyHeartbeat()
	return 0
}

// SetSelfUpdater attaches the upgrade manager. Call it before Run.
func (d *Daemon) SetSelfUpdater(updater SelfUpdater) {
	d.selfUpdate = updater
}

// IsDraining reports whether new admissions are currently paused.
func (d *Daemon) IsDraining() bool {
	d.admissionMu.Lock()
	defer d.admissionMu.Unlock()
	return d.draining
}

// IsClosing reports whether permanent terminal shutdown has started.
func (d *Daemon) IsClosing() bool {
	d.admissionMu.Lock()
	defer d.admissionMu.Unlock()
	return d.closing
}

// DrainingState reports whether new admissions are currently paused and the
// structured reason when set.
func (d *Daemon) DrainingState() (bool, string) {
	d.admissionMu.Lock()
	defer d.admissionMu.Unlock()
	return d.draining, d.shutdownReason
}

// UpdateDrainSnapshot reports the atomic live workload observed immediately
// after engaging the reversible admission drain fence under admissionMu.
type UpdateDrainSnapshot struct {
	Draining           bool
	ActiveOperations   int
	ActiveModelInvokes int
}

// BeginUpdateDrain engages a reversible admission drain fence without closing
// the Daemon or cancelling in-flight Operations. New operation starts are
// rejected with retryable EXECUTION_NOT_ADMITTED and an immediate heartbeat
// notifies the Runner Gateway so queued Runs pause cleanly until the fence
// clears or the Daemon restarts.
func (d *Daemon) BeginUpdateDrain(reason string) bool {
	return d.BeginUpdateDrainWithSnapshot(reason).Draining
}

// BeginUpdateDrainWithSnapshot atomically engages the reversible admission
// drain fence under admissionMu and returns the live active operation and
// model invocation counts observed while holding the fence lock so callers
// can eliminate TOCTOU races between status polling and upgrade switches.
func (d *Daemon) BeginUpdateDrainWithSnapshot(reason string) UpdateDrainSnapshot {
	if reason == "" {
		reason = UpdateInstallShutdownReason
	}
	d.admissionMu.Lock()
	if d.closing {
		d.admissionMu.Unlock()
		return UpdateDrainSnapshot{
			Draining:           false,
			ActiveOperations:   d.ActiveOperationCount(),
			ActiveModelInvokes: d.ActiveModelInvokeCount(),
		}
	}
	changed := !d.draining || d.shutdownReason != reason
	if !d.draining {
		d.updateDrainEpoch++
	}
	d.draining = true
	d.shutdownReason = reason
	d.activeMu.Lock()
	activeCount := len(d.activeOperations)
	d.activeMu.Unlock()
	d.preparationMu.Lock()
	preparedCount := len(d.preparedOperations)
	d.preparationMu.Unlock()
	d.modelInvokeMu.Lock()
	modelInvokes := len(d.modelInvokes)
	d.modelInvokeMu.Unlock()
	activeOps := activeCount + preparedCount + d.dispatcher.Load().activeCount() + d.ledger.Unacknowledged()
	d.admissionMu.Unlock()
	if changed {
		d.notifyHeartbeat()
	}
	return UpdateDrainSnapshot{
		Draining:           true,
		ActiveOperations:   activeOps,
		ActiveModelInvokes: modelInvokes,
	}
}

// EndUpdateDrain lifts a reversible update drain fence so the Daemon and
// Runner Gateway resume admitting queued Runs immediately, and restores
// suspended Layer-2 Room prefix warm-up availability. It does nothing once
// terminal shutdown has started.
func (d *Daemon) EndUpdateDrain() bool {
	d.admissionMu.Lock()
	if d.closing {
		d.admissionMu.Unlock()
		return false
	}
	d.updateDrainEpoch++
	wasDraining := d.draining
	d.draining = false
	d.shutdownReason = ""
	d.resumeRoomPrefixWarmup()
	d.admissionMu.Unlock()
	if wasDraining {
		d.notifyHeartbeat()
	}
	return wasDraining
}

// ResumeAdmission reopens admissions closed by DrainIfIdle after an abandoned
// upgrade. It does nothing once shutdown has started.
func (d *Daemon) ResumeAdmission() {
	d.EndUpdateDrain()
}

func (d *Daemon) notifyHeartbeat() {
	if d.heartbeatNotify == nil {
		return
	}
	select {
	case d.heartbeatNotify <- struct{}{}:
	default:
	}
}

// DesktopQuitStopTasksReason is the structured operation.cancelled reason
// recorded when the user confirms "Quit and Stop Tasks" in the Desktop app.
const DesktopQuitStopTasksReason = "desktop_quit_stop_tasks"

// UpdateInstallShutdownReason is the structured operation.cancelled reason
// recorded when the Desktop app stops active tasks to install an update.
const UpdateInstallShutdownReason = "update_install"

// HostRestartShutdownReason is the structured operation.cancelled reason
// recorded when the Desktop app restarts the host daemon.
const HostRestartShutdownReason = "host_restart"

const defaultShutdownReason = "Local Computer Daemon is shutting down"

// Drain stops admissions and cancels in-flight Operations with the default
// shutdown reason.
func (d *Daemon) Drain() {
	d.DrainWithReason("")
}

// BeginTerminalDrain synchronously establishes permanent terminal shutdown
// fencing on the calling goroutine: it advances the monotonic drain epoch,
// marks the Daemon closing and draining, permanently closes Layer-2 Room
// prefix warm-up, cancels active work, and notifies the heartbeat loop
// without blocking on network or worker teardown.
func (d *Daemon) BeginTerminalDrain(reason string) {
	if reason == "" {
		reason = defaultShutdownReason
	}
	if dispatch := d.dispatcher.Load(); dispatch != nil {
		dispatch.cancel()
	}
	d.admissionMu.Lock()
	d.updateDrainEpoch++
	d.closing = true
	d.draining = true
	d.shutdownReason = reason
	d.cancelPreparedOperations("")
	d.cancelProviderPrepares(providerPrepareAll, "drain")
	d.closeRoomPrefixWarmup()
	d.cancelSessionCompacts(sessionCompactAll, "drain")
	d.cancelModelInvokes("drain")
	d.cancelAllTtsStreams()
	d.cancelWelcomeBootstrap()
	d.cancelAirlockReconcile()
	d.capabilityCommands.closeAndCancel()
	d.activeMu.Lock()
	for _, active := range d.activeOperations {
		if active.reason == "" {
			active.reason = reason
		}
		active.cancel(nil)
	}
	d.activeMu.Unlock()
	d.admissionMu.Unlock()
	d.notifyHeartbeat()
}

// DrainWithReason stops admissions and cancels in-flight Operations, assigning
// reason to each active Operation that does not already have one.
func (d *Daemon) DrainWithReason(reason string) {
	d.BeginTerminalDrain(reason)
	d.closeHerdrCoreStreams("daemon_draining")
}

func (d *Daemon) isUpdateDrainEpochCurrent(epoch uint64) bool {
	d.admissionMu.Lock()
	defer d.admissionMu.Unlock()
	return !d.closing && d.draining && d.updateDrainEpoch == epoch
}

// BeginUpdateInterrupt synchronously engages the reversible update drain fence,
// advances the monotonic update-drain epoch, suspends Layer-2 Room prefix
// warm-ups without permanently closing them, and cancels active in-flight work.
// Callers that wait asynchronously for teardown must pass the returned epoch to
// WaitForUpdateInterrupt so a later EndUpdateDrain or bridge disconnect cannot
// be overwritten by a delayed goroutine.
//
// Compatibility boundary: older Daemon binaries execute the entire
// interrupt_for_update handler in a detached goroutine, so a newer Desktop
// client connected to an older Daemon must not assume that sending an interrupt
// or returning from a callback means the older Daemon has switched admission
// state or completed teardown. This Daemon performs the admission-state switch
// and cancellation initiation synchronously and fences the asynchronous wait by
// monotonic epoch.
func (d *Daemon) BeginUpdateInterrupt(reason string) (uint64, bool) {
	if reason == "" {
		reason = UpdateInstallShutdownReason
	}
	d.admissionMu.Lock()
	if d.closing {
		d.admissionMu.Unlock()
		return 0, false
	}
	d.updateDrainEpoch++
	epoch := d.updateDrainEpoch
	d.draining = true
	d.shutdownReason = reason
	d.cancelPreparedOperations("")
	d.cancelProviderPrepares(providerPrepareAll, "drain")
	d.suspendRoomPrefixWarmup()
	d.cancelSessionCompacts(sessionCompactAll, "drain")
	d.cancelModelInvokes("drain")
	d.cancelAllTtsStreams()
	d.activeMu.Lock()
	for _, active := range d.activeOperations {
		if active.reason == "" {
			active.reason = reason
		}
		active.cancel(nil)
	}
	d.activeMu.Unlock()
	d.admissionMu.Unlock()
	d.notifyHeartbeat()
	return epoch, true
}

// WaitForUpdateInterrupt closes active PTY attach streams for the matching
// update-drain epoch and waits until interrupted operations, model invokes,
// Room prefix warm-ups, and unacknowledged terminal events finish, ctx is
// canceled, or the update-drain epoch advances.
func (d *Daemon) WaitForUpdateInterrupt(ctx context.Context, epoch uint64) {
	if epoch == 0 || ctx.Err() != nil {
		return
	}
	if !d.isUpdateDrainEpochCurrent(epoch) {
		return
	}
	d.closeHerdrCoreStreamsForEpoch(epoch, "daemon_draining")

	ticker := time.NewTicker(10 * time.Millisecond)
	defer ticker.Stop()
	for {
		if !d.isUpdateDrainEpochCurrent(epoch) {
			return
		}
		activeOps := d.ActiveOperationCount()
		activeModels := d.ActiveModelInvokeCount()
		activeWarmups := d.activeRoomWarmupCount()
		unacked := d.ledger.Unacknowledged()
		if activeOps == 0 && activeModels == 0 && activeWarmups == 0 && (unacked == 0 || d.GatewayState() != "connected") {
			return
		}
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}

// InterruptForUpdate engages the update drain fence and interrupts active
// in-flight Operations and model invokes with a structured update reason
// without terminating the Daemon process or closing its Runner Gateway stream.
// It waits until active work finishes and unacknowledged terminal events flush
// or ctx expires.
func (d *Daemon) InterruptForUpdate(ctx context.Context, reason string) {
	epoch, ok := d.BeginUpdateInterrupt(reason)
	if !ok {
		return
	}
	d.WaitForUpdateInterrupt(ctx, epoch)
}

// WaitForTerminalDrain closes active PTY attach bridges and waits until
// Operations finish and the live Gateway stream acknowledges their terminal
// events or ctx ends. Callers should call BeginTerminalDrain first.
func (d *Daemon) WaitForTerminalDrain(ctx context.Context) {
	d.closeHerdrCoreStreams("daemon_draining")
	done := make(chan struct{})
	go func() {
		defer close(done)
		d.WaitForOperations()
	}()
	select {
	case <-done:
	case <-ctx.Done():
		return
	}
	ticker := time.NewTicker(10 * time.Millisecond)
	defer ticker.Stop()
	for d.ledger.Unacknowledged() > 0 && d.GatewayState() == "connected" {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}

// DrainAndWait stops admissions, cancels in-flight Operations with reason, and
// waits until Operations finish and the live Gateway stream acknowledges their
// terminal events or ctx ends.
func (d *Daemon) DrainAndWait(ctx context.Context, reason string) {
	d.BeginTerminalDrain(reason)
	d.WaitForTerminalDrain(ctx)
}

func (d *Daemon) WaitForOperations() {
	// Workers may start Operations and preparations, so they finish first.
	d.dispatcher.Load().waitWorkers()
	d.preparationWG.Wait()
	d.roomWarmupWG.Wait()
	d.operationWG.Wait()
	d.inputWG.Wait()
	d.cleanupWG.Wait()
	d.herdrCoreStreamsWG.Wait()
	d.airlockReconcileWG.Wait()
	d.capabilityCommands.wait()
}

func mustJSON(value any) json.RawMessage {
	encoded, err := json.Marshal(value)
	if err != nil {
		panic(err)
	}
	return encoded
}
