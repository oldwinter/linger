package app

import (
	"context"
	"crypto/rand"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentmessages"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentpackage"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentregistry"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/collaboration"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/commitments"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/retention"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/voice"

	"github.com/gin-gonic/gin"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/riverqueue/river"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/account"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/actionhome"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentconnectedapps"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcreationapproval"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentdirectmessage"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentdocument"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentroomhandoff"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentsendmessage"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/antigravityaccounts"
	artifactstore "github.com/simplexai-labs/linger/apps/teamhub/internal/artifact"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/benchmark"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/companionclient"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/composio"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/crew"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/directgoogle"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/document"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/documenttext"
	ent "github.com/simplexai-labs/linger/apps/teamhub/internal/enterprise/service"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/externalchannel"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/externalsource"
	idgen "github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/imchannel"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/jobs"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/localailab"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/localhealth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/localidentity"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/localmedia"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/lookaround"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/mailcanvas"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/mcpcontext"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/mcpserver"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/meetingworkspace"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/memoryclient"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/mobilegateway"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/mobilepush"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/needsyouinbox"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/notificationprefs"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/outboundguard"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/pairedphone"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/permissionreview"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/personalinsight"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/personalprofile"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/proactive"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/realtime"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/reminder"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/restartresume"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/roomagent"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/roomdocument"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/runcommunication"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/skill"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/taskdelegation"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/taskexecution"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/teambot"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/trustnet"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/typedcard"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/urlpreview"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/voicecaptureqa"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/voicekey"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/voicemedia"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/voicequicknotes"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/webhook"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/websearch"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/wikisync"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/workitem"
	"github.com/simplexai-labs/linger/secguard-go/airgap"
	"golang.org/x/sync/singleflight"
)

const presentationSequenceBatchSize = 100

const (
	skillPackageAuditPending int32 = iota
	skillPackageAuditReady
	skillPackageAuditFailed
)

// A failed Skill Package storage probe retries with a doubling delay up to this
// cap, so objects repaired after startup restore readiness.
const skillPackageProbeRetryMax = 10 * time.Minute

// App aggregates the Human API, PostgreSQL, Artifact Storage, the SSE Broker, and the optional Room Agent worker.
// Callers must call Close before the process exits, so long-lived connections and background workers stop before the connection pool closes.
type App struct {
	draining                        atomic.Bool
	closeOnce                       sync.Once
	closeDone                       chan struct{}
	cfg                             config.Config
	pool                            *pgxpool.Pool
	queries                         *store.Queries
	handler                         http.Handler
	documentPreviewHandler          http.Handler
	logger                          *slog.Logger
	broker                          *realtime.Broker
	roomPresence                    roomPresenceThrottle
	roomComposePresence             roomPresenceThrottle
	phoneRoomPresence               roomPresenceThrottle
	realtimeListener                *realtime.Listener
	streamsDone                     context.Context
	stopStreams                     context.CancelFunc
	activeStreamsMu                 sync.Mutex
	streamsStopped                  bool
	activeStreamsWG                 sync.WaitGroup
	roomTenants                     roomTenantCache
	sseWriteTimeoutOverride         time.Duration
	systemTelemetryIntervalOverride time.Duration
	herdrCoreWSOptionsOverride      *wsProxyOptions
	streamSessionChecker            func(context.Context, []byte) (store.GetActiveSessionRow, error)
	sessionLoaderOverride           func(context.Context, []byte) (store.GetActiveSessionRow, error)
	roomTenantsLookup               func(context.Context, []string) (map[string]string, error)
	roomParticipationLookup         func(context.Context, string, []string) map[string]bool
	localComputerGetter             func(context.Context, string) (agentruntimestate.LocalComputer, error)
	liveReplyRoomGetter             func(context.Context, string) (string, error)
	workerContext                   context.Context
	stopWorkers                     context.CancelFunc
	workerStartMu                   sync.Mutex
	workerMu                        sync.Mutex
	workersClosed                   bool
	workerWG                        sync.WaitGroup
	voiceWorkersReconciling         atomic.Bool
	writeFencePollInterval          time.Duration
	riverClient                     *river.Client[pgx.Tx]
	artifacts                       artifactstore.ObjectStore
	documentPreviews                *document.PreviewService
	documentRuntime                 *roomdocument.HTTPRuntime
	documentTextNormalizer          documenttext.Normalizer
	wikiDispatch                    *document.WikiRefreshDispatcher
	personalInsightsGenerate        bool
	signingKey                      []byte
	agentManagement                 roomagent.AgentManagement
	localComputers                  roomagent.LocalComputerManagement
	settleBrowserConnections        func(ctx context.Context, tenantID, ownerActorID, computerID string) error
	browserPairingWatchMu           sync.Mutex
	browserPairingWatchSeq          uint64
	browserPairingWatchCancel       map[string]browserPairingWatchEntry
	modelSourceSwitchMu             sync.Mutex
	modelSourceSwitchLocks          map[string]*modelSourceSwitchLock
	voiceMedia                      voicemedia.Plane
	// voiceKeys resolves the Soniox and xAI keys at each use.
	voiceKeys        *voicekey.Service
	voiceLocalASRURL string
	// voiceLocalSpeech is LINGER_LOCAL_SPEECH: off, transcription is cloud
	// Soniox alone and the local speech routes answer unavailable.
	voiceLocalSpeech bool
	// webSearch runs the Agents' web searches with the saved keys.
	webSearch                *websearch.Service
	activity                 localActivity
	runtimeModules           localRuntimeModules
	airgapSyncSeq            atomic.Uint64
	nodeServicesLoopbackOnce sync.Once
	nodeServicesLoopbackHTTP atomic.Pointer[http.Client]
	airgapGetFlight          singleflight.Group
	// urlPreview reads sites' framing rules for the Web link preview panel.
	urlPreview *urlpreview.Prober
	// reconcileVoiceWorkers wakes the Node Services voice workers after a key
	// is saved and reports whether they are ready; nil without a Node Services
	// link.
	reconcileVoiceWorkers             func(context.Context) (bool, error)
	voiceRecordings                   *voicemedia.LocalStagingStore
	accounts                          *account.Lifecycle
	passwordHashes                    *account.HashLimiter
	verifyPassword                    func(password, encoded string) (bool, error)
	loginFailures                     *loginFailures
	localSessionNonces                *localidentity.NonceCache
	workItems                         *workitem.Service
	waitingWatchdog                   *workitem.WaitingWatchdog
	reminders                         *reminder.Service
	antigravityAccountsCaller         antigravityaccounts.Caller
	taskExecutions                    *taskexecution.Service
	interruptReconnectTrigger         *taskexecution.InterruptReconnectTrigger
	restartResume                     *restartresume.Service
	readTaskProgress                  func(context.Context, string) (taskexecution.CoordinatorProgress, error)
	permissionReviews                 *permissionreview.Service
	outboundGuard                     *outboundguard.Service
	proactive                         *proactive.Service
	crew                              *crew.Service
	webhooks                          *webhook.Service
	externalChannels                  *externalchannel.Service
	externalAttribution               agentconnectedapps.ExternalAttributionResolver
	externalChannelTunnel             *externalchannel.TunnelClient
	voiceCaptureAnswerer              voicecaptureqa.Answerer
	voiceQuickNotes                   voicequicknotes.Writer
	agentRuntimeState                 *agentruntimestate.Service
	memoryTidy                        *agentruntimestate.MemoryTidyCoordinator
	localModelRuntimeReader           localModelRuntimeReader
	localModelAgents                  localModelAgentController
	staticMetricsDeps                 *staticMetricsHandlerDeps
	recordLocalSpeech                 func(context.Context, agentruntimestate.RecordLocalSpeechInput) (bool, error)
	recordLocalTts                    func(context.Context, agentruntimestate.RecordLocalTtsInput) error
	resolveRoomSpeech                 func(context.Context, string, string, bool) (voice.SpeechResolution, error)
	presentationSequences             *agentsendmessage.PresentationSequenceService
	typedCards                        *typedcard.Service
	needsYouInbox                     *needsyouinbox.Service
	actionHome                        *actionhome.Service
	mcpContexts                       mcpContextService
	mcpServers                        *mcpserver.Service
	agentMCPServerMutator             agentMCPServerMutationService
	lookAround                        *lookaround.Service
	agentAuth                         agentauth.Authorizer
	agentDirectMessages               agentDirectMessageService
	agentRoomHandoffs                 *agentroomhandoff.Service
	agentDocumentCreations            agentDocumentCreateService
	agentDocumentComments             *agentdocument.CommentTool
	agentDocumentSemanticMutations    agentDocumentSemanticService
	agentCLIDocuments                 agentCLIDocumentService
	agentSendMessages                 agentSendMessageService
	runCommunication                  *runcommunication.Service
	agentCreationApprovals            agentCreationApprovalService
	taskDelegation                    *taskdelegation.Service
	agentConnectedApps                *agentconnectedapps.Service
	connectorAccountList              func(ctx context.Context, token string) ([]agentconnectedapps.ConnectedApp, error)
	connectorBindTools                func(ctx context.Context, token string, input agentconnectedapps.BindToolsInput) ([]agentconnectedapps.AppTool, error)
	connectorCreateDecision           func(ctx context.Context, roomID, agentID, key string, digest []byte, command typedcard.DecisionCommand) (typedcard.CreateResult, error)
	cliActions                        *CliActionRegistry
	cliOwnershipVerifier              func(ctx context.Context, tenantID, agentActorID, sponsorActorID, computerID string) error
	hostOwnerAccountResolver          func(ctx context.Context) (string, error)
	agentPlacementResolver            func(ctx context.Context, tenantID, agentActorID string) (computerID, ownerActorID string, err error)
	agentLocalPlacementStatusLookup   func(ctx context.Context, tenantID, agentActorID string) (agentregistry.AgentLocalPlacementStatus, error)
	agentConfirmationStatusLookup     func(ctx context.Context, lookup typedcard.AgentConfirmationLookup) (typedcard.AgentConfirmationStatus, error)
	agentPendingConfirmationsReader   agentPendingConfirmationsReader
	agentCompositeViewReader          agentCompositeViewReader
	agentEventStreamReader            agentEventStreamReader
	agentEventStreamHeartbeatOverride time.Duration
	agentEventStreamTimeoutOverride   time.Duration
	cliCreateDecision                 func(ctx context.Context, roomID, agentID, key string, digest []byte, command typedcard.DecisionCommand) (typedcard.CreateResult, error)
	humanCliActionCreator             func(ctx context.Context, tenantID, humanActorID, computerID string, confirmation typedcard.CliActionConfirmationDecision) (typedcard.HumanCliActionConfirmationResult, error)
	cliConfirmationRoom               func(ctx context.Context, auth agentauth.Authorization) (string, error)
	cliComputerRuntimeSwitcher        func(ctx context.Context, input agentregistry.ComputerRuntimeSwitch) (agentregistry.ComputerRuntimeSwitchResult, error)
	memory                            *memoryclient.Client
	documents                         *document.Service
	collaboration                     *collaboration.Service
	agentSidebar                      agentSidebarService
	agentInbox                        agentInboxService
	agentRoomLifecycle                agentRoomLifecycleService
	agentMessagePins                  agentMessagePinsService
	agentSideChats                    agentSideChatService
	agentWikiPersonal                 agentWikiPersonalService
	agentLibraryGallery               agentLibraryGalleryService
	agentMeetingWorkspace             agentMeetingWorkspaceService
	agentWikiMemory                   agentWikiMemoryService
	agentStudio                       agentStudioService
	agentLifeAlchemy                  agentLifeAlchemyService
	agentPinnedWidgets                agentPinnedWidgetsService
	sessions                          *account.Sessions
	pairedPhones                      *pairedphone.Service
	notificationPrefs                 *notificationprefs.Service
	benchmarkHandler                  *benchmark.Handler
	localAiLab                        *localailab.Service
	localHealthOrchestrator           *localhealth.Orchestrator
	localMedia                        *localmedia.Service
	localMediaPlacement               func(ctx context.Context, tenantID, agentActorID string) (computerID, ownerID string, err error)
	mobileGateway                     *mobilegateway.Gateway
	mobileRelays                      mobileRelayStore
	mobileRelayEnvironment            string
	mobileRelayLinksOff               bool
	mobilePushServiceURL              string
	// mobileRelaySync makes each read of the node list and its hand-over to
	// the Gateway one step, so an older read never lands last.
	mobileRelaySync            sync.Mutex
	companion                  *companionclient.Service
	agents                     *agentregistry.Service
	agentPackages              agentPackageService
	vaultMirror                vaultMirrorService
	pinnedWidgets              pinnedWidgetService
	livePanelCompleterOverride agentpackage.PreviewCompleter
	livePanelCompleterOnce     sync.Once
	livePanelCompleterClient   agentpackage.PreviewCompleter
	agentPackagePreview        agentPackagePreviewService
	commitmentPreview          *commitments.Preview
	batchModel                 *agentpackage.LoopbackCompleter
	batchSlot                  chan struct{}
	lifeAlchemy                lifeAlchemyService
	wrappedLingerX             wrappedLingerXService
	opsCanvas                  opsCanvasService
	activitySummaries          activitySummaryService
	personalPulse              personalPulseService
	wikiSyncStoreOverride      wikiSyncStore
	wikiCorrectionSinkOverride WikiCorrectionSink
	wikiGardenSnapshots        wikisync.SnapshotStore
	wikiGardenStoreOverride    wikiGardenSnapshotStore
	wikiGardenGuideOverride    wikiGardenGuideRunner
	wikiGardenGuideOnce        sync.Once
	wikiGardenGuide            wikiGardenGuideRunner
	wikiGardenReadLimiterOnce  sync.Once
	wikiGardenReadLimiter      *wikiGardenIPRateLimiter
	agentMessages              *agentmessages.Service
	canvas                     *agentconnectedapps.Canvas
	mailCanvas                 *mailcanvas.Service
	meetingWorkspace           *meetingworkspace.Service
	voice                      *voice.Service
	agentCredentials           *agentcredential.Service
	tracking                   *reminder.TrackingService
	documentComments           *document.CommentService
	externalSources            *externalsource.Service
	imChannels                 *imchannel.Service
	googleDirect               *directgoogle.Service
	googleDirectSyncer         *directgoogle.ReconnectSyncer
	composioClient             *composio.Client
	enterprise                 *ent.Service
	enterpriseActivityUnreg    func()
	trustNet                   *trustnet.Service
	teamBots                   *teambot.Service
	personalInsights           *personalinsight.Service
	personalProfile            *personalprofile.Service
	accountProfiles            *account.ProfileService
	skillPackageAuditState     atomic.Int32
	retention                  *retention.Sweeper
	herdrCoreOps               herdrCoreOpCache
	hardwareAccelPendingSync   hardwareAccelPendingStore
	localModelOpIdem           localModelOpIdempotencyStore
}

// Deps are the outside systems TeamHub calls, and the seams a test observes
// them through. A nil field uses the production client built from Config, or
// nothing where Config leaves that system unconfigured.
type Deps struct {
	AgentManagement roomagent.AgentManagement
	LocalComputers  roomagent.LocalComputerManagement
	// Composio serves every connected app; nil uses the Composio API.
	Composio               externalsource.Provider
	WikiCandidates         document.WikiCandidateGenerator
	DocumentTextNormalizer documenttext.Normalizer
	VoiceMedia             voicemedia.Plane
	// VoiceKeyChecker checks a voice provider key before it is saved; nil
	// asks the provider's API.
	VoiceKeyChecker voicekey.Checker
	// WebSearch points web search at fake providers; zero fields use the
	// providers' APIs.
	WebSearch            websearch.Endpoints
	PersonalProfile      personalprofile.Generator
	PersonalInsight      personalinsight.Generator
	ProactiveEventJudge  proactive.EventJudge
	ProactiveEventTriage proactive.EventTriage
	// ProactiveClock overrides time.Now inside proactive.Service for
	// deterministic quiet-hours and calendar-day tests; nil uses time.Now.
	ProactiveClock func() time.Time
	// CrewDiagnoser overrides the live model diagnoser for crew diagnosis; nil uses core.models.
	CrewDiagnoser crew.Diagnoser
	// CrewClock overrides time.Now inside crew.Service for deterministic expiry/snooze tests; nil uses time.Now.
	CrewClock       func() time.Time
	PermissionJudge permissionreview.Judge
	// ReminderPrecheckRunner evaluates a Routine's optional precheck command
	// before waking an Agent.
	ReminderPrecheckRunner reminder.PrecheckRunner
	// ReminderQuotaGuard overrides the lock-free high-quota guard evaluated
	// before scheduled Routine runs in tests.
	ReminderQuotaGuard reminder.QuotaGuardEvaluator
	// MemoryTidyTrigger dispatches manual Agent working-memory consolidation
	// passes; nil defaults to the Node Services internal HTTP endpoint.
	MemoryTidyTrigger agentruntimestate.MemoryTidyTrigger
	// LookAroundRunner dispatches read-only proactive Look Around sweeps.
	LookAroundRunner lookaround.SweepRunner
	// AntigravityAccountsCaller dispatches owner-authorized read-only
	// Antigravity status inspection RPCs to connected Local Computer Daemons
	// via Node Services.
	AntigravityAccountsCaller antigravityaccounts.Caller
	// LocalMedia overrides the local multimodal image generation relay service.
	LocalMedia *localmedia.Service
	// RealtimeBroker lets a test watch committed-event wakes.
	RealtimeBroker *realtime.Broker
	// QueryTracer observes TeamHub database queries.
	QueryTracer pgx.QueryTracer
	// VerifyPassword replaces login's password check, so a test can hold a
	// login while it hashes.
	VerifyPassword func(password, encoded string) (bool, error)
	// CompanionAirGapChecker injects an external Air-Gapped zero-egress
	// policy hook into the Companion engine and Mobile Gateway.
	CompanionAirGapChecker companionclient.AirGapChecker
	// Enterprise optionally supplies a pre-built enterprise Service (for
	// example backed by MemoryRepository in fast unit tests).
	Enterprise *ent.Service
	// TrustNetwork optionally supplies a pre-built Trusted Person A2A Service.
	TrustNetwork *trustnet.Service
	// TeamBots optionally supplies a pre-built Enterprise Team Bots Service.
	TeamBots *teambot.Service
}

// Worker names one part of the background work StartWorkers starts.
type Worker int

const (
	// JobQueue is the River client; every job and sweep below runs on it.
	JobQueue Worker = iota + 1
	// RoomDocumentJobs are the Room Document event jobs and sweeps.
	RoomDocumentJobs
	// DocumentCommentSweep is the safety-net sweep for Document comment input.
	DocumentCommentSweep
	// AgentCredentialSweep deletes expired Agent CLI credentials.
	AgentCredentialSweep
	// PersonalWikiJobs dispatch Wiki refreshes to the LLM Wiki.
	PersonalWikiJobs
	// DocumentTextJobs sync the searchable text of Documents.
	DocumentTextJobs
	// ReminderJobs run Reminder schedules and the app listeners.
	ReminderJobs
	// VoiceJobs complete captures and recover recordings.
	VoiceJobs
	// PersonalProfileJobs generate Profiles from imported sources.
	PersonalProfileJobs
	// PersonalInsightJobs generate Personal Insights.
	PersonalInsightJobs
	// PresentationLoop paces presentation sequence delivery.
	PresentationLoop
	// SkillInstall reconciles the built-in Skills.
	SkillInstall
	// SkillPackageProbe checks Skill Package storage before /readyz passes;
	// skipping it reports ready at once.
	SkillPackageProbe
	// MobileGateway serves Paired Phones on the LAN listener and the Relay.
	MobileGateway
	// ExternalChannelTunnel maintains the optional outbound Relay connector
	// ingress tunnel for Slack, GitHub, and Linear webhooks.
	ExternalChannelTunnel
)

const defaultDatabaseMaxConnections int32 = 16

// PostgreSQL releases a backend's catalog cache and plans only when the backend
// exits, so pooled connections are recycled instead of growing for hours.
const (
	defaultDatabaseMaxConnLifetime       = 10 * time.Minute
	defaultDatabaseMaxConnLifetimeJitter = 2 * time.Minute
	defaultDatabaseMaxConnIdleTime       = time.Minute
)

// New builds a servable App from a complete Config (config.Load or
// config.ForTest): the database pool, the domain services, the routes and the
// realtime Listener. It starts no background work; call StartWorkers.
func New(ctx context.Context, cfg config.Config, deps Deps) (*App, error) {
	if err := validateConfig(cfg); err != nil {
		return nil, err
	}
	if err := linkAgentService(cfg, &deps); err != nil {
		return nil, err
	}
	signingKey, err := newSigningKey(cfg)
	if err != nil {
		return nil, err
	}
	pool, err := openDatabasePool(ctx, cfg, deps.QueryTracer)
	if err != nil {
		return nil, err
	}
	core, err := newCoreServices(cfg, deps, pool)
	if err != nil {
		pool.Close()
		return nil, err
	}
	a := newApp(cfg, deps, pool, signingKey, core)
	if cfg.AirgapHome != "" {
		airgap.InitFromEnvOrFile(cfg.AirgapHome)
	}
	if cfg.AirgapMode && !airgap.Enabled() {
		_, _ = airgap.SetEnabled(true, "env", false)
	}
	airgap.InstallDefaultTransportGuard(&a.activity.ledger, "sync", "unknown")
	if err := a.registerFeatures(ctx, cfg, deps, core); err != nil {
		a.closeBuilt()
		return nil, err
	}
	a.reminders.SetPaused(func() bool {
		return a.runtimeModules.isDisabled("routines-proactive")
	})
	if a.lookAround != nil {
		a.lookAround.SetPaused(func() bool {
			return a.runtimeModules.isDisabled("routines-proactive")
		})
	}
	a.retention = retention.NewSweeper(pool, a.retentionRules())
	a.handler = compressResponses(a.routes())
	a.documentPreviewHandler = compressResponses(a.documentPreviewRoutes())
	if err := a.startRealtimeListener(ctx); err != nil {
		a.closeBuilt()
		return nil, err
	}
	return a, nil
}

// coreServices are the services New builds before the App exists; a failure
// among them closes only the pool.
type coreServices struct {
	runtimeState           *agentruntimestate.Service
	artifacts              artifactstore.ObjectStore
	documentRuntime        *roomdocument.HTTPRuntime
	commentRuntime         document.Runtime
	documents              *document.Service
	documentTextNormalizer documenttext.Normalizer
	memory                 *memoryclient.Client
	wikiDispatch           *document.WikiRefreshDispatcher
	models                 *roomagent.ModelCallClient
}

func validateConfig(cfg config.Config) error {
	if cfg.DatabaseURL == "" {
		return errors.New("database URL is required")
	}
	if cfg.SessionTTL > cfg.EffectiveSessionMaxLifetime() {
		return errors.New("Session TTL must not exceed the Session maximum lifetime")
	}
	if cfg.RoomDocument.RuntimeURL != "" && cfg.NodeServicesInternalToken == "" {
		return errors.New("Document Runtime URL requires the Node Services credential")
	}
	return nil
}

// linkAgentService fills the Agent management seams a test left nil with the
// Agent Service gateway.
func linkAgentService(cfg config.Config, deps *Deps) error {
	// Node Services role links are on when the Node Services credential is set.
	if cfg.NodeServicesURL == "" || cfg.NodeServicesInternalToken == "" {
		return nil
	}
	gateway, err := roomagent.NewHTTPGateway(cfg.NodeServicesURL, cfg.NodeServicesInternalToken, nil)
	if err != nil {
		return fmt.Errorf("create Agent Service HTTP gateway: %w", err)
	}
	if deps.AgentManagement == nil {
		deps.AgentManagement = gateway
	}
	if deps.LocalComputers == nil {
		deps.LocalComputers = gateway
	}
	return nil
}

func newSigningKey(cfg config.Config) ([]byte, error) {
	// Without LINGER_SECRET_SEED a process signs with its own key, so preview
	// URLs and upload credentials do not survive a restart or reach another
	// replica.
	signingKey := []byte(cfg.SigningKey)
	if len(signingKey) == 0 {
		signingKey = make([]byte, 32)
		if _, err := rand.Read(signingKey); err != nil {
			return nil, fmt.Errorf("generate TeamHub signing key: %w", err)
		}
	}
	return signingKey, nil
}

func openDatabasePool(ctx context.Context, cfg config.Config, tracer pgx.QueryTracer) (*pgxpool.Pool, error) {
	poolConfig, err := newDatabasePoolConfig(cfg, tracer)
	if err != nil {
		return nil, err
	}
	pool, err := pgxpool.NewWithConfig(ctx, poolConfig)
	if err != nil {
		return nil, err
	}
	if err := pool.Ping(ctx); err != nil {
		pool.Close()
		return nil, err
	}
	return pool, nil
}

func newCoreServices(cfg config.Config, deps Deps, pool *pgxpool.Pool) (coreServices, error) {
	core := coreServices{runtimeState: agentruntimestate.New(pool)}
	storageMaxBytes := max(cfg.ArtifactMaxBytes, config.SkillPackageMaxFileBytes, cfg.CaptureMaxBytes)
	artifactStorage, err := artifactstore.NewLocalStore(cfg.ArtifactStorageRoot, storageMaxBytes)
	if err != nil {
		return coreServices{}, fmt.Errorf("configure artifact object storage: %w", err)
	}
	core.artifacts = artifactStorage
	if err := core.addDocuments(cfg, pool); err != nil {
		return coreServices{}, err
	}
	wikiCandidateGenerator, err := newWikiCandidateGenerator(cfg, deps.WikiCandidates)
	if err != nil {
		return coreServices{}, err
	}
	if core.documentTextNormalizer, err = newDocumentTextNormalizer(cfg, deps.DocumentTextNormalizer); err != nil {
		return coreServices{}, err
	}
	if cfg.NodeServicesURL != "" && cfg.NodeServicesInternalToken != "" {
		core.memory, err = memoryclient.New(cfg.NodeServicesURL, cfg.NodeServicesInternalToken)
		if err != nil {
			return coreServices{}, fmt.Errorf("configure Memory client: %w", err)
		}
	}
	if wikiCandidateGenerator != nil {
		core.wikiDispatch, err = document.NewWikiRefreshDispatcher(
			pool,
			artifactStorage,
			wikiCandidateGenerator,
			core.documents,
			document.WikiRefreshDispatchOptions{
				MaxAttempts: 5, GenerationTimeout: config.PersonalWikiGenerationTimeout,
			},
		)
		if err != nil {
			return coreServices{}, fmt.Errorf("configure unified Wiki dispatcher: %w", err)
		}
	}
	// Every TeamHub model call goes through the Agent Service, which runs it
	// on the owner's Agent Runtime; without that link the model features stay off.
	models, err := roomagent.NewModelCallClient(cfg.NodeServicesURL, cfg.NodeServicesInternalToken)
	if errors.Is(err, roomagent.ErrModelCallUnconfigured) {
		models, err = nil, nil
	}
	if err != nil {
		return coreServices{}, fmt.Errorf("configure Agent Service model calls: %w", err)
	}
	core.models = models
	return core, nil
}

// addDocuments builds the unified Document service, on the Document Runtime
// when one is configured.
func (core *coreServices) addDocuments(cfg config.Config, pool *pgxpool.Pool) error {
	if cfg.RoomDocument.RuntimeURL != "" {
		documentRuntime, err := roomdocument.NewHTTPRuntime(
			cfg.RoomDocument.RuntimeURL,
			cfg.NodeServicesInternalToken,
			nil,
		)
		if err != nil {
			return fmt.Errorf("configure Document Runtime: %w", err)
		}
		core.documentRuntime = documentRuntime
	}
	if core.documentRuntime == nil {
		core.documents = document.NewWithObjectStore(pool, core.artifacts)
	} else {
		core.commentRuntime = core.documentRuntime
		core.documents = document.NewWithRuntime(pool, core.documentRuntime, core.artifacts)
	}
	core.documents.ConfigureAssets(document.AssetOptions(cfg.RoomDocument.AssetQuotas))
	core.documents.ConfigureConnectionTokens(cfg.DocumentConnectionTokenKey)
	return nil
}

func newWikiCandidateGenerator(cfg config.Config, injected document.WikiCandidateGenerator) (document.WikiCandidateGenerator, error) {
	if injected != nil || cfg.NodeServicesURL == "" || cfg.NodeServicesInternalToken == "" {
		return injected, nil
	}
	generator, err := document.NewHTTPWikiCandidateGenerator(
		cfg.NodeServicesURL,
		cfg.NodeServicesInternalToken,
		&http.Client{Timeout: config.PersonalWikiGenerationTimeout},
	)
	if err != nil {
		return nil, fmt.Errorf("configure unified Wiki candidate generator: %w", err)
	}
	return generator, nil
}

func newDocumentTextNormalizer(cfg config.Config, injected documenttext.Normalizer) (documenttext.Normalizer, error) {
	// File Versions are normalized by the same LLM Wiki role that serves the
	// document normalization contract; without Node Services file Version
	// text jobs wait for a TeamHub that has one.
	if injected != nil || cfg.NodeServicesURL == "" || cfg.NodeServicesInternalToken == "" {
		return injected, nil
	}
	normalizer, err := documenttext.NewNormalizerClient(
		cfg.NodeServicesURL, cfg.NodeServicesInternalToken, &http.Client{Timeout: 3 * time.Minute},
	)
	if err != nil {
		return nil, fmt.Errorf("configure Document text normalizer: %w", err)
	}
	return normalizer, nil
}

// newApp assembles the App around the core services; it builds no feature.
func newApp(cfg config.Config, deps Deps, pool *pgxpool.Pool, signingKey []byte, core coreServices) *App {
	streamsDone, stopStreams := context.WithCancel(context.Background())
	broker := deps.RealtimeBroker
	if broker == nil {
		broker = realtime.NewBroker(cfg.SSEQueueCapacity)
	}
	workerContext, stopWorkers := context.WithCancel(context.Background())
	queries := store.New(pool)
	application := &App{
		cfg: cfg, pool: pool, queries: queries, logger: slog.Default(),
		broker: broker, streamsDone: streamsDone, stopStreams: stopStreams,
		workerContext: workerContext, stopWorkers: stopWorkers,
		artifacts: core.artifacts, documentPreviews: document.NewPreviewService(pool, core.artifacts, cfg.DocumentPreviewPublicOrigin, signingKey, previewLinkTTL(cfg)), signingKey: signingKey, agentManagement: deps.AgentManagement,
		localComputers:         deps.LocalComputers,
		memory:                 core.memory,
		documents:              core.documents,
		documentComments:       document.NewCommentService(pool, core.commentRuntime),
		documentRuntime:        core.documentRuntime,
		documentTextNormalizer: core.documentTextNormalizer,
		wikiDispatch:           core.wikiDispatch,
		wikiGardenSnapshots:    wikisync.NewPostgresSnapshotStore(pool),
		localSessionNonces:     localidentity.NewNonceCache(),
		benchmarkHandler:       benchmark.NewHandler(benchmark.NewService(benchmark.NewPostgresRepository(queries))),
		localAiLab:             localailab.NewService(queries),
		outboundGuard:          outboundguard.New(nil),
		cliActions:             NewCliActionRegistry(),
	}
	application.registerW1ACliActionHandlers()
	application.registerRoomCliActionHandlers()
	application.registerSideChatCliActionHandlers()
	application.registerWikiPersonalCliActionHandlers()
	application.registerLibraryGalleryCliActionHandlers()
	application.registerMeetingWorkspaceCliActionHandlers()
	application.registerWidgetCliActionHandlers()
	application.registerBriefingCliActionHandlers()
	broker.SetRoomTenantLookup(application.roomTenants.Lookup)
	return application
}

// registerFeatures builds every domain feature in dependency order; a
// feature reads only the ones registered before it.
func (a *App) registerFeatures(ctx context.Context, cfg config.Config, deps Deps, core coreServices) error {
	if err := a.registerVoice(cfg, deps, core.artifacts); err != nil {
		return err
	}
	if err := a.registerWebSearch(cfg, deps); err != nil {
		return err
	}
	if err := a.registerMCPServers(cfg); err != nil {
		return err
	}
	if model, err := agentpackage.NewLoopbackCompleter(cfg.LocalInferenceURL, agentpackage.DefaultPreviewTimeout); err == nil {
		a.commitmentPreview = &commitments.Preview{Model: model}
	}
	a.urlPreview = urlpreview.NewWithLedger(&a.activity.ledger)
	a.reminders = reminder.New(a.pool)
	if gateway, ok := a.agentManagement.(roomagent.RunManagement); ok {
		a.reminders.SetRunCanceler(func(ctx context.Context, req reminder.RunCancelRequest) (string, error) {
			res, err := gateway.CancelRun(ctx, roomagent.RunCancelCommand{
				RequestID: idgen.New("req"),
				RunID:     req.RunID,
				AgentID:   req.AgentID,
				RoomID:    req.RoomID,
			})
			return res.Status, err
		})
	}
	memoryTidyTrigger := deps.MemoryTidyTrigger
	if memoryTidyTrigger == nil && strings.TrimSpace(cfg.NodeServicesURL) != "" {
		memoryTidyTrigger = agentruntimestate.NewHTTPMemoryTidyTrigger(cfg.NodeServicesURL, cfg.NodeServicesInternalToken, nil)
	}
	a.memoryTidy = agentruntimestate.NewMemoryTidyCoordinator(memoryTidyTrigger, 0)
	if deps.ReminderPrecheckRunner != nil {
		a.reminders.SetPrecheckRunner(deps.ReminderPrecheckRunner)
	} else if cfg.RoutinePrecheck.Enabled {
		var serverFallback reminder.PrecheckRunner
		if cfg.RoutinePrecheck.ServerFallbackEnabled {
			serverFallback = reminder.NewPrecheckRunner(reminder.PrecheckRunnerConfig{
				Enabled: true,
				Timeout: cfg.RoutinePrecheck.Timeout,
			})
		}
		a.reminders.SetPrecheckRunner(reminder.NewDaemonPrecheckRunner(reminder.DaemonPrecheckConfig{
			Pool:            a.pool,
			NodeServicesURL: cfg.NodeServicesURL,
			InternalToken:   cfg.NodeServicesInternalToken,
			Timeout:         cfg.RoutinePrecheck.Timeout,
			Logger:          a.logger,
			ServerFallback:  serverFallback,
		}))
	}
	agentAuthorization := a.registerAgentAuthorization()
	if err := a.registerExternalApps(ctx, cfg.ExternalApps, deps.Composio, agentAuthorization); err != nil {
		return err
	}
	if err := a.registerGoogleDirect(cfg); err != nil {
		return err
	}
	// Feishu Mail listeners read their inbox through the connection service.
	a.reminders.SetFeishuMailFeed(a.externalSources)
	a.registerTasks()
	a.registerLookAround(cfg, deps)
	a.registerAntigravityAccounts(cfg, deps)
	if a.reminders != nil {
		if deps.ReminderQuotaGuard != nil {
			a.reminders.SetQuotaGuard(deps.ReminderQuotaGuard)
		} else if a.antigravityAccountsCaller != nil {
			a.reminders.SetQuotaGuard(reminder.NewAntigravityQuotaGuard(reminder.AntigravityQuotaGuardConfig{
				Pool:                      a.pool,
				AntigravityAccountsCaller: a.antigravityAccountsCaller,
				ThresholdPercent:          cfg.RoutinePrecheck.QuotaGuardThresholdPercent,
				IsAirGapped: func(ctx context.Context) bool {
					return airgap.Enabled() || a.isCompanionAirGapped(ctx)
				},
				Logger: a.logger,
			}))
		}
	}
	a.registerLocalMedia(cfg, deps)
	a.registerPersonalData(cfg, deps, core.models)
	a.registerNotificationPrefs()
	if err := a.registerProactive(cfg, deps, core.models); err != nil {
		return err
	}
	a.registerCrew(deps, core.models)
	if err := a.registerWebhooks(cfg); err != nil {
		return err
	}
	a.registerVoiceCaptureAnswerer(core.models)
	a.registerCollaboration(core.runtimeState, core.models)
	if err := a.registerExternalChannels(cfg); err != nil {
		return err
	}
	a.registerRoutineExternalDelivery(core.runtimeState)
	a.registerAgentTools(cfg, deps, agentAuthorization, core.models)
	a.registerAccounts(deps)
	if err := a.registerCompanion(cfg, deps); err != nil {
		return err
	}
	a.registerMobile(cfg.Mobile)
	a.registerMeetingWorkspace()
	a.registerVoiceService()
	if err := a.registerIMChannels(cfg); err != nil {
		return err
	}
	a.registerVaultMirror()
	a.registerActionHome()
	if err := a.registerEnterprise(cfg, deps); err != nil {
		return err
	}
	if err := a.registerTrustNetwork(cfg, deps); err != nil {
		return err
	}
	if err := a.registerTeamBots(cfg, deps); err != nil {
		return err
	}
	a.registerActivitySummaryLingerX(cfg)
	return nil
}

func (a *App) registerAgentAuthorization() *agentauth.Service {
	agentAuthorization := agentauth.New(a.pool)
	agentAuthorization.SetSigningKey(a.signingKey)
	agentAuthorization.SetConnectedApps(a.connectionProvidersConfigured)
	agentAuthorization.SetConnectedAppAccountChecker(a.directGoogleActionConfigured)
	a.agentAuth = agentAuthorization
	return agentAuthorization
}

func (a *App) registerTasks() {
	a.workItems = workitem.New(a.pool)
	a.waitingWatchdog = workitem.NewWaitingWatchdog(a.pool, workitem.WaitingWatchdogOptions{
		Logger: a.logger,
		WakeFn: func(ctx context.Context, tx pgx.Tx, wake workitem.WaitingWatchdogWake) error {
			return reminder.EnqueueTx(ctx, tx, reminder.Wake{
				Source:   reminder.SourceReview,
				TenantID: wake.TenantID,
				RoomID:   wake.RoomID,
				Author:   wake.Author,
				Agent:    wake.Agent,
				Body:     wake.Body,
			})
		},
	})
	taskExecutionService := taskexecution.New(a.pool)
	taskExecutionService.SetLogger(a.logger)
	if a.reminders != nil {
		taskExecutionService.SetQuotaWaitScheduler(func(ctx context.Context, tx pgx.Tx, req taskexecution.QuotaWaitRequest) error {
			_, err := a.reminders.ScheduleQuotaWaitTx(ctx, tx, reminder.QuotaWaitScheduleRequest{
				TenantID:         req.TenantID,
				RoomID:           req.RoomID,
				CreatedByActorID: req.CreatedByActorID,
				MentionActorID:   req.MentionActorID,
				TaskID:           req.TaskID,
				TaskTitle:        req.TaskTitle,
				Runtime:          req.Runtime,
				ResetsAt:         req.ResetsAt,
				ResumeAt:         req.ResumeAt,
				WaitReason:       req.WaitReason,
			})
			return err
		})
		a.reminders.SetQuotaTaskResumer(taskexecution.ResumeQuotaWaitingTaskTx)
	}
	a.taskExecutions = taskExecutionService
	a.interruptReconnectTrigger = taskexecution.NewInterruptReconnectTrigger(
		a.workerContext,
		taskExecutionService.SweepInterruptedTasksForComputer,
		taskexecution.InterruptReconnectTriggerOptions{
			Logger: a.logger,
		},
	)
	a.readTaskProgress = func(ctx context.Context, contextKey string) (taskexecution.CoordinatorProgress, error) {
		return taskexecution.ReadCoordinatorProgress(ctx, a.queries, contextKey)
	}
}

func (a *App) registerProactive(cfg config.Config, deps Deps, models *roomagent.ModelCallClient) error {
	eventJudge := deps.ProactiveEventJudge
	if eventJudge == nil && cfg.NodeServicesURL != "" {
		gateway, err := roomagent.NewHTTPGateway(cfg.NodeServicesURL, cfg.NodeServicesInternalToken, nil)
		if err != nil {
			return fmt.Errorf("create proactive event judge: %w", err)
		}
		eventJudge = proactive.AgentEventJudge(gateway.JudgeProactiveEvent)
	}
	a.proactive = proactive.New(a.pool, eventJudge, nil)
	a.proactive.SetLogger(a.logger)
	a.proactive.SetMaxRunningTasks(cfg.MaxRunningTasks)
	if deps.ProactiveEventTriage != nil {
		a.proactive.SetEventTriage(deps.ProactiveEventTriage)
	} else if deps.ProactiveEventJudge == nil && models != nil {
		a.proactive.SetEventTriage(proactive.NewModelEventTriage(models, a.logger))
	}
	if deps.ProactiveClock != nil {
		a.proactive.SetClock(deps.ProactiveClock)
	}
	a.proactive.SetNotificationPreferences(a.notificationPrefs)
	a.proactive.SetReminderService(a.reminders)
	return nil
}

func (a *App) registerVoiceCaptureAnswerer(models *roomagent.ModelCallClient) {
	if models != nil {
		a.voiceCaptureAnswerer = voicecaptureqa.NewAnswerer(models, voice.VoiceCaptureQuestionTimeout)
		a.voiceQuickNotes = voicequicknotes.NewWriter(models)
	}
}

// registerCollaboration builds Rooms, Agents and the typed cards they
// exchange.
func (a *App) registerCollaboration(runtimeState *agentruntimestate.Service, models *roomagent.ModelCallClient) {
	a.presentationSequences = agentsendmessage.NewPresentationSequenceService(a.pool)
	a.agentRuntimeState = runtimeState
	a.typedCards = typedcard.New(a.pool)
	a.typedCards.SetBackgroundApprovalTTL(a.cfg.BackgroundApprovalTTL)
	if a.taskExecutions != nil {
		a.typedCards.OnDecisionSettled(func(ctx context.Context, event typedcard.DecisionSettledEvent) error {
			if strings.TrimSpace(event.AlterEgoTaskID) == "" {
				return nil
			}
			_, err := a.taskExecutions.ExtendRunningAttemptDeadlineForHumanDecision(
				ctx,
				event.TenantID,
				event.AlterEgoTaskID,
				event.DecisionID,
			)
			if err != nil {
				a.log().WarnContext(ctx, "taskexecution.human_decision_deadline_extend_failed",
					"tenant_id", event.TenantID,
					"task_id", event.AlterEgoTaskID,
					"decision_id", event.DecisionID,
					"error", err,
				)
			}
			return nil
		})
	}
	if a.agentConnectedApps != nil {
		a.typedCards.SetConnectorWriteDraftEditor(a.agentConnectedApps)
	}
	a.needsYouInbox = needsyouinbox.New(a.pool, a.typedCards)
	a.collaboration = collaboration.New(a.pool, a.artifacts, a.documents, a.typedCards, a.signingKey, a.logger)
	a.agents = agentregistry.New(a.pool, a.artifacts, a.collaboration, a.agentManagement, a.logger)
	a.agentLocalPlacementStatusLookup = a.agents.LocalPlacementStatus
	a.agents.SetWorkItemService(a.workItems)
	a.registerAgentPackages()
	a.registerPinnedWidgets()
	a.registerLifeAlchemy()
	a.registerWrappedLingerX()
	a.registerOpsCanvas()
	a.registerPersonalPulse(models)
	a.restartResume = restartresume.New(a.pool, restartresume.Options{
		ParentCtx: a.workerContext,
		Logger:    a.logger,
	})
	if a.taskExecutions != nil {
		a.taskExecutions.SetInterruptRecoveryGate(a.restartResume)
		a.restartResume.SetTaskSweep(func(ctx context.Context) error {
			_, err := a.taskExecutions.SweepInterruptedTasks(ctx)
			return err
		})
	}
	runtimeState.OnLocalComputerOnline(a.agents.EnsureAnotherMe)
	runtimeState.OnLocalComputerOnline(a.onLocalComputerOnlineGoogleDirect)
	runtimeState.OnLocalComputerOnline(a.onLocalComputerOnlineInterruptResume)
	runtimeState.OnLocalComputerOffline(a.onLocalComputerOfflineInterruptResume)
	runtimeState.OnRunsInterrupted(a.restartResume.HandleInterruptedRuns)
	runtimeState.OnAgentLocalWorkSettled(a.agents.ApplyPendingRuntimeSwitchIfIdle)
	runtimeState.OnAgentLocalWorkSettled(a.restartResume.OnAgentWorkSettled)
	runtimeState.OnAgentLocalWorkSettled(a.onOpsCanvasAgentWorkSettled)
	runtimeState.OnAgentWorkReconcile(a.agents.ReconcilePendingRuntimeSwitches)
	a.typedCards.SetConnectionAuthorizer(a.externalSources)
	if a.localComputers != nil {
		a.typedCards.SetBrowserConnectionSkipper(localBrowserConnectionSkipper{app: a})
	}
	a.typedCards.SetOnboarding(a.collaboration.WriteOnboardingHandoff, a.onboardingConnections)
	// Do not post the heavy profile_setup_web_search card during onboarding;
	// lightweight web_search_tip notices guide users to Connectors -> Web search
	// after free local search runs. Keep DecisionKindProfileSetupWebSearch
	// registered so any already-open onboarding card settles cleanly.
	a.typedCards.SetOnboardingWebSearchNeeded(func(context.Context) bool { return false })
	a.registerDecisionExecutors()
	a.typedCards.SetHerdrDeliverer(a.deliverHerdrAnswer)
	a.typedCards.SetHerdrCoreDeliverer(a.deliverHerdrCoreAnswer)
}

// registerAgentTools builds the Agent CLI tools, each authorized by the
// current Agent identity.
func (a *App) registerAgentTools(cfg config.Config, deps Deps, agentAuthorization *agentauth.Service, models *roomagent.ModelCallClient) {
	a.mcpContexts = mcpcontext.New(a.pool, a.documents)
	a.agentDocumentComments = agentdocument.NewCommentTool(agentAuthorization, a.documentComments, a.documents)
	a.agentDocumentCreations = agentdocument.NewCreateTool(agentAuthorization, a.documents)
	a.agentDocumentSemanticMutations = agentdocument.NewSemanticTool(agentAuthorization, a.documents)
	a.agentDirectMessages = agentdirectmessage.New(a.pool, agentAuthorization)
	a.agentRoomHandoffs = agentroomhandoff.New(a.pool, agentAuthorization)
	messageSender := agentsendmessage.New(a.pool, agentAuthorization, a.documents, a.artifacts)
	a.agentSendMessages = messageSender
	a.runCommunication = &runcommunication.Service{Pool: a.pool, Auth: agentAuthorization, Messages: messageSender, Cards: a.typedCards}
	a.registerPermissionReview(cfg.PermissionReview, models, deps.PermissionJudge)
	a.agentCreationApprovals = agentcreationapproval.New(a.pool, agentAuthorization, a.typedCards)
	a.taskDelegation = taskdelegation.New(a.pool, agentAuthorization)
	a.taskDelegation.SetMaxRunningTasks(cfg.MaxRunningTasks)
}

// registerAccounts builds Accounts, Sessions, login and the Agent-facing
// services that hang off them.
func (a *App) registerAccounts(deps Deps) {
	a.accounts = account.NewLifecycle(a.pool)
	a.sessions = account.NewSessionsWithMaxLifetime(a.pool, a.cfg.EffectiveSessionMaxLifetime())
	a.agentMessages = agentmessages.New(a.pool)
	a.agentCredentials = agentcredential.NewWithSigningKey(a.pool, a.signingKey)
	a.tracking = reminder.NewTrackingService(a.pool)
	a.canvas = agentconnectedapps.NewCanvas(a.documents, a.artifacts)
	a.agentConnectedApps.SetCanvasReader(a.canvas)
	a.mailCanvas = mailcanvas.New(a.pool, a.documents, a.canvas, a.externalSources, a.composioClient)
	a.passwordHashes = account.NewHashLimiter(passwordHashPermits, passwordHashWait)
	a.verifyPassword = account.VerifyPassword
	if deps.VerifyPassword != nil {
		a.verifyPassword = deps.VerifyPassword
	}
	a.loginFailures = newLoginFailures()
}

func (a *App) registerVoiceService() {
	a.voice = voice.New(voice.Deps{
		Pool: a.pool, Artifacts: a.artifacts, Documents: a.documents, DocumentComments: a.documentComments, Collaboration: a.collaboration,
		Canvas: a.canvas, AgentConnectedApps: a.agentConnectedApps, Agents: a.agents, Reminders: a.reminders, WorkItems: a.workItems, TypedCards: a.typedCards,
		Memory: a.memory, LocalComputers: a.localComputers, Answerer: a.voiceCaptureAnswerer, QuickNotes: a.voiceQuickNotes, MeetingWorkspace: a.meetingWorkspace, VoiceMedia: a.voiceMedia, MaxRunningTasks: a.cfg.MaxRunningTasks, Logger: a.logger,
	})
}

func (a *App) startRealtimeListener(ctx context.Context) error {
	realtimeListener, err := realtime.NewListener(a.cfg.DatabaseURL, a.broker, a.logger)
	if err != nil {
		return fmt.Errorf("configure realtime Listener: %w", err)
	}
	if err := realtimeListener.Start(ctx); err != nil {
		return fmt.Errorf("start realtime Listener: %w", err)
	}
	a.realtimeListener = realtimeListener
	return nil
}

// SetRealtimeReconnectGate installs an optional gate on the App's realtime
// Listener reconnect loop for deterministic disconnect/reconcile tests.
func (a *App) SetRealtimeReconnectGate(gate func(context.Context)) {
	if a != nil && a.realtimeListener != nil {
		a.realtimeListener.SetReconnectGate(gate)
	}
}

// RealtimeListenerStatus reports the current status of the App's realtime
// Listener for tests and diagnostics.
func (a *App) RealtimeListenerStatus() realtime.ListenerStatus {
	if a == nil || a.realtimeListener == nil {
		return realtime.ListenerStatus{}
	}
	return a.realtimeListener.Status()
}

// retentionRules are the core rules plus voice's when voice media is on.
func (a *App) retentionRules() []retention.Rule {
	rules := slices.Clone(retention.Core)
	if a.voiceMedia != nil {
		rules = append(rules, retention.Voice...)
	}
	return rules
}

// closeBuilt releases what New built before it failed.
func (a *App) closeBuilt() {
	a.StopStreams()
	a.stopWorkers()
	if a.googleDirectSyncer != nil {
		a.googleDirectSyncer.Close()
	}
	if a.interruptReconnectTrigger != nil {
		a.interruptReconnectTrigger.Close()
	}
	if a.restartResume != nil {
		a.restartResume.Close()
	}
	if a.imChannels != nil {
		a.imChannels.Close()
	}
	if a.agentRuntimeState != nil {
		a.agentRuntimeState.Close()
	}
	if a.enterpriseActivityUnreg != nil {
		a.enterpriseActivityUnreg()
	}
	if a.enterprise != nil {
		a.enterprise.Close()
	}
	a.closeNodeServicesLoopbackClient()
	a.pool.Close()
}

// spawnWorker runs fn on a goroutine tracked by workerWG, guarded by workerMu
// so no caller can call workerWG.Add concurrently with or after CloseContext
// calls workerWG.Wait.
func (a *App) spawnWorker(fn func(context.Context)) bool {
	a.workerMu.Lock()
	if a.workersClosed || a.draining.Load() {
		a.workerMu.Unlock()
		return false
	}
	ctx := a.workerContext
	if ctx == nil {
		ctx = context.Background()
	}
	if ctx.Err() != nil {
		a.workerMu.Unlock()
		return false
	}
	a.workerWG.Add(1)
	a.workerMu.Unlock()

	go func() {
		defer a.workerWG.Done()
		fn(ctx)
	}()
	return true
}

// StartWorkers starts TeamHub's background work: the built-in Skill install,
// the River jobs and sweeps, the presentation loop and the Skill Package probe.
// A process calls it once, after New and before it serves. A test skips the
// parts it drives itself.
//
// When TEAMHUB_WRITE_FENCE_FILE exists on disk at startup, background workers
// are deferred asynchronously until the fence file is removed so the HTTP
// server starts immediately for /healthz and /v0/local/identity probes without
// issuing any background DB writes while an upgrade switch is unverified.
func (a *App) StartWorkers(ctx context.Context, skip ...Worker) error {
	fenceFile := strings.TrimSpace(a.cfg.WriteFenceFile)
	if fenceFile != "" && writeFenceActive(fenceFile) {
		a.logger.Info("deferring background workers while upgrade write fence is active", "fence_file", fenceFile)
		skipped := slices.Clone(skip)
		a.spawnWorker(func(workerCtx context.Context) {
			started := waitForWriteFence(ctx, workerCtx, fenceFile, a.writeFencePollInterval, func() error {
				a.workerStartMu.Lock()
				defer a.workerStartMu.Unlock()
				if a.draining.Load() || workerCtx.Err() != nil || ctx.Err() != nil {
					return nil
				}
				a.logger.Info("upgrade write fence cleared; starting deferred background workers", "fence_file", fenceFile)
				return a.startWorkersNow(workerCtx, skipped...)
			}, func(err error) {
				a.logger.Error("start deferred background workers", "error", err)
			})
			if !started {
				a.logger.Info("canceled deferred background workers before upgrade write fence cleared", "fence_file", fenceFile)
			}
		})
		return nil
	}
	a.workerStartMu.Lock()
	defer a.workerStartMu.Unlock()
	return a.startWorkersNow(ctx, skip...)
}

func (a *App) startWorkersNow(ctx context.Context, skip ...Worker) error {
	runs := func(worker Worker) bool { return !slices.Contains(skip, worker) }
	if runs(SkillInstall) {
		if err := skill.Ensure(ctx, a.pool, a.artifacts); err != nil {
			return fmt.Errorf("install built-in platform Skills: %w", err)
		}
	}
	var push *mobilepush.Worker
	if a.mobileGateway != nil {
		push = mobilepush.NewWorker(a.pool, a.mobileGateway.HostID(), &http.Client{
			Timeout: 20 * time.Second,
			// A grant goes only to the service the phone named, never on.
			CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
		}, a.logger, func(accountID, roomID string) bool {
			// The Web and the phone both send Room presence while the
			// Human looks at the Room; only this Human's own counts.
			return a.roomPresence.presentFor(accountID, roomID, time.Now())
		})
		push.SetDefaultPushServiceURL(a.mobilePushServiceURL).
			SetHostName(a.mobileGateway.ComputerName()).
			SetNotificationPreferences(a.notificationPrefs)
	}
	if runs(JobQueue) {
		if err := a.startJobs(ctx, runs, push); err != nil {
			return err
		}
	}
	if runs(SkillPackageProbe) {
		a.spawnWorker(func(workerCtx context.Context) {
			a.probeSkillPackageStorage(workerCtx)
		})
	} else {
		a.skillPackageAuditState.Store(skillPackageAuditReady)
	}
	if runs(MobileGateway) && a.mobileGateway != nil {
		a.startBrowserTakeoverAlerts(push)
		a.spawnWorker(func(workerCtx context.Context) {
			a.startMobileRelays(workerCtx)
			a.mobileGateway.Run(workerCtx)
		})
	}
	if runs(ExternalChannelTunnel) && a.externalChannelTunnel != nil {
		a.spawnWorker(func(workerCtx context.Context) {
			a.externalChannelTunnel.Run(workerCtx)
		})
	}
	if runs(PresentationLoop) {
		a.spawnWorker(func(workerCtx context.Context) {
			a.presentationSequences.Run(workerCtx, presentationSequenceBatchSize, func(err error) {
				a.logger.Error("drive presentation sequences", "error", err)
			})
		})
		a.spawnWorker(func(workerCtx context.Context) {
			a.runIMChannelWakeLoop(workerCtx)
		})
	}
	return nil
}

// startJobs registers the River workers and sweeps of every part that runs,
// resumes the work a stopped process left, and starts River.
func (a *App) startJobs(ctx context.Context, runs func(Worker) bool, push *mobilepush.Worker) error {
	features := newFeatureSet()
	if runs(VoiceJobs) {
		a.addVoiceJobs(features)
	}
	a.addExternalAppJobs(features, runs(ReminderJobs))
	a.addLookAroundJobs(features)
	if push != nil {
		mobilepush.AddWorker(features.workers, features.queues, push)
	}
	riverWorkers := features.workers
	document.AddJobWorkers(riverWorkers, a.documents, a.publishedWikiGraphUpdater())
	voice.AddPocketNoteTrackingWorker(riverWorkers, a.queries, a.pocketNoteTrackingRefresher())
	a.voice.AddCaptureQuickNotesWorker(riverWorkers)
	personalprofile.AddMemorySyncWorker(riverWorkers, a.personalProfile, a.profileMemorySyncer())
	if a.wikiDispatch != nil && runs(PersonalWikiJobs) {
		document.AddWikiRefreshDispatchWorker(riverWorkers, a.wikiDispatch)
	}
	if a.personalInsightsGenerate && runs(PersonalInsightJobs) {
		personalinsight.AddJobWorkers(riverWorkers, a.personalInsights)
	}
	if runs(PersonalProfileJobs) {
		personalprofile.AddJobWorkers(riverWorkers, a.personalProfile)
		if a.personalProfile.HasTimelineBackfiller() || a.personalProfile.HasActivitySyncer() {
			features.schedule(a.personalProfileSweepJobs(riverWorkers)...)
		}
	}
	if runs(ReminderJobs) {
		reminder.AddJobWorkers(riverWorkers, a.reminders, nil, a.logger)
		webhook.AddJobWorkers(riverWorkers, a.webhooks, a.logger)
	}
	proactive.AddEventWorker(riverWorkers, a.proactive, a.logger)
	reminder.AddWorker(riverWorkers, a.pool, a.logger)
	features.schedule(a.maintenanceJobs(riverWorkers, runs(AgentCredentialSweep))...)
	if runs(RoomDocumentJobs) {
		var disconnecter document.RuntimeDisconnecter
		if a.documentRuntime != nil {
			disconnecter = a.documentRuntime
		}
		document.AddRoomDocumentJobWorkers(riverWorkers, a.documents)
		river.AddWorker(riverWorkers, document.NewRuntimeDisconnectWorker(disconnecter, a.logger))
		// One collector serves every run, so a pass cut short resumes where it stopped.
		features.schedule(a.roomDocumentSweepJobs(riverWorkers, document.NewRetentionCollector(a.pool), a.documentRuntime != nil, runs(DocumentCommentSweep))...)
	}
	if runs(DocumentTextJobs) {
		textWorker := documenttext.NewWorker(a.queries, a.documents, a.artifacts, a.documentTextNormalizer, a.logger).
			WithOnReady(func(readyCtx context.Context, tenantID, documentID string) {
				a.documents.NotifyWikiDocumentFinalized(readyCtx, tenantID, documentID)
			})
		documenttext.AddJobWorkers(riverWorkers, textWorker)
	}
	river.AddWorker(riverWorkers, &stoppedTaskApprovalsWorker{app: a})
	river.AddWorker(riverWorkers, &stoppedRunApprovalsWorker{app: a})
	river.AddWorker(riverWorkers, a.collaboration.MessageAttachmentExpiryWorker())
	river.AddWorker(riverWorkers, &decisionRunWorker{app: a})
	a.mailCanvas.AddWorker(riverWorkers)
	river.AddWorker(riverWorkers, &decisionExpireWorker{app: a})
	taskexecution.AddJobWorkers(riverWorkers, a.pool)
	riverOptions := jobs.Options{
		Workers: riverWorkers, Queues: features.queues, Periodic: features.periodic,
		PersonalWikiConcurrency: config.PersonalWikiDispatchConcurrency, PollInterval: a.cfg.Jobs.PollInterval, TestOnly: a.cfg.Jobs.RiverTestOnly, Logger: a.logger,
	}
	riverClient, err := jobs.NewClient(a.pool, riverOptions)
	if err != nil {
		return fmt.Errorf("configure TeamHub jobs: %w", err)
	}
	// A Wiki dispatch attempt still marked running belongs to a process that
	// stopped or is stopping; the dispatch lock keeps the two apart.
	if err := document.ResumeInterruptedWikiDispatch(ctx, a.pool); err != nil {
		return fmt.Errorf("resume interrupted Wiki dispatch: %w", err)
	}
	for _, resume := range features.resume {
		if err := resume(ctx); err != nil {
			return fmt.Errorf("resume feature jobs: %w", err)
		}
	}
	if err := riverClient.Start(context.Background()); err != nil {
		return fmt.Errorf("start TeamHub jobs: %w", err)
	}
	a.riverClient = riverClient
	// River's queues poll rarely, so jobs that fall due later need this
	// notifier; it is woken on commit and sleeps until the next due time.
	dueNotifier := jobs.NewDueNotifier(a.pool, riverOptions, nil)
	a.broker.SetWorkWake(realtime.WorkRiverDueTopic, dueNotifier.Wake)
	a.spawnWorker(func(workerCtx context.Context) {
		dueNotifier.Run(workerCtx)
	})
	return nil
}

// publishedWikiGraphUpdater is the Memory client when Node Services are linked.
func (a *App) publishedWikiGraphUpdater() document.PublishedWikiGraphUpdater {
	if a.memory == nil {
		return nil
	}
	return a.memory
}

func (a *App) pocketNoteTrackingRefresher() voice.PocketNoteTrackingRefresher {
	if a.memory == nil {
		return nil
	}
	return a.memory
}

func (a *App) profileMemorySyncer() personalprofile.ProfileMemorySyncer {
	if a.memory == nil {
		return nil
	}
	return a.memory
}

// probeSkillPackageStorage keeps /readyz failing until Skill Package storage
// verifies, retrying from the configured delay and doubling up to a cap, so
// objects repaired with teamhub-skill-package-audit -repair-builtin need no
// restart.
func (a *App) probeSkillPackageStorage(ctx context.Context) {
	delay := a.cfg.Jobs.SkillPackageProbeRetry
	for {
		stats, err := skill.ProbePackageStorage(ctx, a.pool, a.artifacts)
		logFields := []any{
			"duration_ms", stats.Duration.Milliseconds(),
			"object_count", stats.ObjectCount,
			"bytes_verified", stats.BytesVerified,
		}
		if err == nil {
			a.logger.Info("probe Skill Package storage completed", logFields...)
			a.skillPackageAuditState.Store(skillPackageAuditReady)
			return
		}
		if ctx.Err() != nil {
			return
		}
		a.skillPackageAuditState.Store(skillPackageAuditFailed)
		a.logger.Error("probe Skill Package storage", append(logFields, "error", err, "retry_in_ms", delay.Milliseconds())...)
		retry := time.NewTimer(delay)
		select {
		case <-ctx.Done():
			retry.Stop()
			return
		case <-retry.C:
		}
		delay = min(2*delay, skillPackageProbeRetryMax)
	}
}

func newDatabasePoolConfig(cfg config.Config, tracer pgx.QueryTracer) (*pgxpool.Config, error) {
	connectionConfig, err := pgx.ParseConfig(cfg.DatabaseURL)
	if err != nil {
		return nil, err
	}
	configured := func(name string) bool {
		_, ok := connectionConfig.RuntimeParams[name]
		return ok
	}

	poolConfig, err := pgxpool.ParseConfig(cfg.DatabaseURL)
	if err != nil {
		return nil, err
	}
	if !configured("pool_max_conns") {
		poolConfig.MaxConns = defaultDatabaseMaxConnections
	}
	if !configured("pool_max_conn_lifetime") {
		poolConfig.MaxConnLifetime = defaultDatabaseMaxConnLifetime
	}
	if !configured("pool_max_conn_lifetime_jitter") {
		poolConfig.MaxConnLifetimeJitter = defaultDatabaseMaxConnLifetimeJitter
	}
	if !configured("pool_max_conn_idle_time") {
		poolConfig.MaxConnIdleTime = defaultDatabaseMaxConnIdleTime
	}
	// Named server-side statements would keep up to 512 plans per backend;
	// describing on the client keeps parameter typing without that memory.
	// pgx consumes default_query_exec_mode while parsing, so an explicit choice
	// is only visible in the connection string itself.
	if !strings.Contains(cfg.DatabaseURL, "default_query_exec_mode") {
		poolConfig.ConnConfig.DefaultQueryExecMode = pgx.QueryExecModeCacheDescribe
	}
	poolConfig.ConnConfig.Tracer = tracer
	return poolConfig, nil
}

// Handler returns the HTTP handler with the public routes and authentication middleware.
func (a *App) Handler() http.Handler { return a.handler }

// DocumentPreviewHandler returns the minimal read-only HTTP handler mounted on
// TEAMHUB_DOCUMENT_PREVIEW_HTTP_ADDRESS. It exposes only /healthz and
// /v0/document-previews/:token/* with zero authenticated API routes.
func (a *App) DocumentPreviewHandler() http.Handler { return a.documentPreviewHandler }

// StopStreams actively closes existing SSE, Voice Stream, and WebSocket proxy
// connections, but keeps the database and background workers running for the
// graceful shutdown phase.
func (a *App) StopStreams() {
	a.activeStreamsMu.Lock()
	a.streamsStopped = true
	stop := a.stopStreams
	a.activeStreamsMu.Unlock()
	if stop != nil {
		stop()
	}
}

func (a *App) trackActiveStream() bool {
	a.activeStreamsMu.Lock()
	defer a.activeStreamsMu.Unlock()
	if a.streamsStopped || (a.streamsDone != nil && a.streamsDone.Err() != nil) {
		return false
	}
	a.activeStreamsWG.Add(1)
	return true
}

func (a *App) untrackActiveStream() {
	a.activeStreamsWG.Done()
}

// Close stops long-lived connections and background workers, waits for the workers to exit, then closes the database connection pool.
func (a *App) Close() { _ = a.CloseContext(context.Background()) }

// BeginDrain makes readiness fail while HTTP remains available for route propagation.
func (a *App) BeginDrain() { a.draining.Store(true) }

// CloseContext retains dependencies until their users stop. A caller deadline
// bounds waiting; the process watchdog ends any non-cooperative cleanup.
func (a *App) CloseContext(ctx context.Context) error {
	a.BeginDrain()
	a.closeOnce.Do(func() {
		a.closeDone = make(chan struct{})
		a.StopStreams()
		a.workerMu.Lock()
		a.workersClosed = true
		a.workerMu.Unlock()
		if a.stopWorkers != nil {
			a.stopWorkers()
		}
		if closer, ok := a.vaultMirror.(interface{ BeginClose() }); ok {
			closer.BeginClose()
		}
		if a.imChannels != nil {
			a.imChannels.BeginClose()
		}
		if a.agentRuntimeState != nil {
			a.agentRuntimeState.BeginClose()
		}
		go func() {
			defer close(a.closeDone)
			a.stopRiverJobs()
			if a.googleDirectSyncer != nil {
				a.googleDirectSyncer.Close()
			}
			if a.interruptReconnectTrigger != nil {
				a.interruptReconnectTrigger.Close()
			}
			if a.restartResume != nil {
				a.restartResume.Close()
			}
			if a.activitySummaries != nil {
				a.activitySummaries.Close()
			}
			if a.vaultMirror != nil {
				a.vaultMirror.Close()
			}
			a.activeStreamsWG.Wait()
			a.workerWG.Wait()
			if a.voice != nil {
				a.voice.Close()
			}
			if a.documents != nil {
				a.documents.Close()
			}
			if a.realtimeListener != nil {
				a.realtimeListener.Close()
			}
			if a.enterpriseActivityUnreg != nil {
				a.enterpriseActivityUnreg()
			}
			if a.enterprise != nil {
				a.enterprise.Close()
			}
			if a.crew != nil {
				a.crew.Close()
			}
			if a.imChannels != nil {
				a.imChannels.Close()
			}
			if a.agentRuntimeState != nil {
				a.agentRuntimeState.Close()
			}
			a.closeNodeServicesLoopbackClient()
			if a.pool != nil {
				a.pool.Close()
			}
		}()
	})
	select {
	case <-a.closeDone:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

func (a *App) agentLibraryGalleryNoStoreMiddleware() gin.HandlerFunc {
	return func(c *gin.Context) {
		if c.Request != nil && c.Request.URL != nil && isStrictAgentAPINoStorePath(c.Request.URL.Path) {
			c.Header("Cache-Control", "no-store")
		}
		c.Next()
	}
}

func (a *App) routes() *gin.Engine {
	engine := gin.New()
	engine.Use(a.requestContext(), a.agentLibraryGalleryNoStoreMiddleware(), a.cors(), gin.Recovery(), a.rejectURLNULMiddleware(), a.writeFenceMiddleware())
	// health, login, and idempotent logout are the only routes that bypass requireSession;
	// all other resource APIs must be mounted under the authenticated group, and queries narrow permissions for Tenant/Room scopes.
	engine.GET("/healthz", a.healthz)
	engine.HEAD("/healthz", a.healthz)
	engine.GET("/readyz", a.readyz)
	engine.GET("/v0/document-previews/:token/*previewPath", a.serveDocumentPreview)
	engine.HEAD("/v0/document-previews/:token/*previewPath", a.headDocumentPreview)
	a.registerInternalRunTokenRoutes(engine)
	a.registerLocalMediaRoutes(engine)
	a.registerLocalAiLabAuxiliaryRoutes(engine)
	a.registerEnterpriseAuxiliaryRoutes(engine)
	a.registerContractRoutes(engine)
	return engine
}

func (a *App) documentPreviewRoutes() *gin.Engine {
	engine := gin.New()
	engine.Use(a.requestContext(), gin.Recovery(), a.writeFenceMiddleware())
	engine.GET("/healthz", a.documentPreviewHealthz)
	engine.HEAD("/healthz", a.documentPreviewHealthz)
	engine.GET("/v0/document-previews/:token/*previewPath", a.serveIsolatedDocumentPreview)
	engine.HEAD("/v0/document-previews/:token/*previewPath", a.headIsolatedDocumentPreview)
	return engine
}

func (a *App) documentPreviewHealthz(c *gin.Context) {
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, gin.H{"status": "ok"})
}

func (a *App) readyz(c *gin.Context) {
	if a.draining.Load() {
		a.writeError(c, http.StatusServiceUnavailable, "DRAINING", "service is draining")
		return
	}
	switch a.skillPackageAuditState.Load() {
	case skillPackageAuditPending:
		a.writeError(c, http.StatusServiceUnavailable, "SKILL_PACKAGE_AUDIT_PENDING", "Skill Package audit is still running")
		return
	case skillPackageAuditFailed:
		a.writeError(c, http.StatusServiceUnavailable, "SKILL_PACKAGE_AUDIT_FAILED", "Skill Package audit failed")
		return
	}
	a.healthz(c)
}

func (a *App) healthz(c *gin.Context) {
	ctx, cancel := context.WithTimeout(c.Request.Context(), time.Second)
	defer cancel()
	if err := a.pool.Ping(ctx); err != nil {
		a.writeError(c, http.StatusServiceUnavailable, "DATABASE_UNAVAILABLE", "database is unavailable")
		return
	}
	realtimeStatus := realtime.ListenerStatus{}
	if a.realtimeListener != nil {
		realtimeStatus = a.realtimeListener.Status()
		// Commit notifications are the only realtime wake path;
		// while the Listener reconnects, open streams see changes only on
		// their heartbeat.
		if !realtimeStatus.Connected {
			a.writeError(c, http.StatusServiceUnavailable, "REALTIME_LISTENER_DISCONNECTED", "realtime Listener is disconnected")
			return
		}
	}
	c.JSON(http.StatusOK, gin.H{"status": "ok", "realtime_listener": realtimeStatus})
}
