package localtools

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"maps"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/computerconfig"
	vault "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/credentialvault"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/mcpproxy"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/uiruntime"
)

// Options contains locally resolved installation paths. No wire request can
// supply a tool executable or persistent profile path.
type Options struct {
	TakeoverPath, TakeoverSecret string
	StateDirectory               string
	NodePath                     string
	PlaywrightEntry              string
	CuaPath                      string
	ComputerID                   string
	DisplayName                  string
	NativeHostExecutable         string
	// CuaEmbedded requires an embedded Cua child whose OS grants are attributed
	// to Linger. When CuaSocket is empty on macOS, Manager itself supervises the
	// signed `cua-driver serve --embedded` child so Computer Use survives
	// Desktop shell restarts across updates while staying attributed to Linger.
	// When CuaSocket is non-empty, an external embedding host owns the process.
	CuaEmbedded bool
	CuaSocket   string
	// WindowShareHelperPath optionally points to the macOS ScreenCaptureKit
	// window-share watcher helper; empty auto-discovers next to the daemon.
	WindowShareHelperPath string
	// UIFeatures overrides rollout toggles; nil resolves from Environment.
	UIFeatures     *computerconfig.UIFeatures
	CLICredentials CLICredentialLookup
	Environment    map[string]string
	// CredentialVault optionally wires the Local Fill-Not-Reveal Credential
	// Vault into browser MCP tools (vault_list, vault_fill) and direct DOM
	// injection for Inline Secure Form cards.
	CredentialVault *vault.Service
	// HumanTakeoverMonitor optionally overrides the platform physical input
	// monitor (used by tests to inject deterministic or no-op monitors).
	HumanTakeoverMonitor uiruntime.InputMonitor
	// HumanTakeoverBoundarySnapshotter optionally overrides read-only boundary
	// AX snapshot capture for takeover demonstration capsules.
	HumanTakeoverBoundarySnapshotter func(ctx context.Context, op uiruntime.HumanTakeoverOperation) (uiruntime.TakeoverBoundarySnapshot, error)
	// HumanTakeoverCapsuleSummarizer optionally supplies a local background
	// small-model summarizer for privacy-cleared AX diffs.
	HumanTakeoverCapsuleSummarizer func(ctx context.Context, req uiruntime.TakeoverSummaryRequest) (string, error)
	// HumanTakeoverPrivacyExclusions seeds #1952 Privacy Shield exclusions.
	HumanTakeoverPrivacyExclusions []uiruntime.PrivacyExclusionRule
}

// defaultHumanTakeoverMonitorFn is nil in production binaries (using the real
// platform OS physical input monitor) and can be set in _test.go init() to
// isolate non-takeover unit tests from host mouse/keyboard activity.
var defaultHumanTakeoverMonitorFn func() uiruntime.InputMonitor

type Manager struct {
	takeover *takeoverBridge
	// liveSlot admits one Live browser call at a time; see lockLive.
	liveSlot     chan struct{}
	liveSessions map[string]*liveBrowserSession
	options      Options
	uiFeatures   computerconfig.UIFeatures
	// goos overrides runtime.GOOS in tests.
	goos                       string
	env                        []string
	journal                    *actionJournal
	mu                         sync.Mutex
	cuaLaunch                  sync.Mutex
	cuaInputGeneration         atomic.Uint64
	computerAutomationDisabled atomic.Bool
	// cuaEmbedded* tracks the daemon-hosted macOS embedded `cua-driver` child
	// when CuaEmbedded is true and CuaSocket is empty. Guarded by cuaEmbeddedMu.
	cuaEmbeddedMu      sync.Mutex
	cuaEmbeddedCmd     *exec.Cmd
	cuaEmbeddedIn      io.WriteCloser
	cuaEmbeddedDir     string
	cuaEmbeddedSocket  string
	cuaEmbeddedDone    chan struct{}
	cuaEmbeddedStopped bool
	// verifyCuaBinaryFn is a test seam; nil runs macOS codesign --verify --strict.
	verifyCuaBinaryFn func(ctx context.Context, executable string) error
	// cuaGrant is the running `cua-driver permissions grant`, at most one.
	cuaGrantMu sync.Mutex
	cuaGrant   *exec.Cmd
	// lanes admit one call at a time to the desktop and to each Agent's
	// browser; see holdLane. Guarded by laneMu.
	laneMu sync.Mutex
	lanes  map[string]chan struct{}
	// browserJournals are the action journals of browser lanes and of seats
	// in the everyday Chrome by path, including those of earlier Daemons.
	// Guarded by laneMu.
	browserJournals map[string]*actionJournal
	// focus keeps browser calls apart from desktop input that depends on
	// the front window or the clipboard; see holdFocus.
	focus focusGate
	// externalLease tracks an external foreground physical desktop holder
	// (such as Skydive drive mode) with TTL auto-expiry.
	externalLease externalForegroundLease
	operations    map[*operation]bool
	browsers      map[string]*nativeBrowser
	// browserMu serializes the private browser connection records.
	browserMu sync.Mutex
	// pairing holds asynchronous Linger Chrome extension pairing requests,
	// single-use launch tickets, and live Native Messaging push subscribers.
	pairing browserPairingState
	// noEverydayChrome marks a Linux desktop: it has no everyday Chrome
	// profile lookup, so its Agents keep their own browser.
	noEverydayChrome bool
	// chromeProfiles admits one Operation at a time to each seat in an
	// everyday Chrome profile, so tabs, refs and downloads of two tasks never
	// mix; see userChromeSeat.
	chromeProfiles map[string]chan struct{}
	// userChromeSessions keeps idle connections to everyday Chrome for the
	// next task of the same Agent; see checkoutUserChrome.
	userChromeSessions map[string]*userChromeSession
	// userChromeStray holds idle everyday Chrome sessions whose stop was
	// not confirmed; cleanup retries and the daemon stop close them again.
	userChromeStray    []*userChromeSession
	ownerDisconnectGen map[string]uint64
	closingUserChrome  bool
	// agentBrowserSessions keeps idle Playwright MCP + CDP proxy pairs for
	// dedicated Agent browsers; see checkoutAgentBrowser.
	agentBrowserSessions map[string]*agentBrowserSession
	agentBrowserStray    []*agentBrowserSession
	closingAgentBrowser  bool
	// idleCua and idleLinux retain one warm, cleanly reset desktop driver
	// client across Operations to avoid repeated process cold starts.
	idleCua      *pooledCuaClient
	closingCua   bool
	idleLinux    *pooledLinuxClient
	closingLinux bool
	// catalogMu serializes discovery so concurrent misses start one catalog.
	catalogMu sync.Mutex
	cachedKey catalogKey
	cached    *toolCatalog
	// activeStorageDirsMu tracks transient computer-tools directories currently
	// used outside an Operation (Prewarm catalog and browser-verify-* probes)
	// and serializes cleanup claims against concurrent Prewarm/probe starts so
	// Storage Manager never deletes an active probe or prewarm pass.
	activeStorageDirsMu   sync.Mutex
	activeStorageDirsCond *sync.Cond
	activeStorageDirs     map[string]int
	cleaningStorageDirs   map[string]bool
	// browserToolsSkippedOnce ensures missing optional browser tools are logged
	// once per daemon lifetime rather than on every Operation.
	browserToolsSkippedOnce sync.Once
	// agentChromeOwner is the Operation that holds the Computer's shared
	// everyday browser lease; see claimAgentChrome and isAgentChrome.
	// Guarded by mu.
	agentChromeOwner *operation
	// sharedWindows holds, by bundle id, the user's own browser the Computer
	// works in, such as their everyday Chrome, Edge, Firefox, or Safari, and
	// the windows in it that the Computer opened; see launchEverydayBrowser
	// and launchAgentSafari.
	sharedWindows map[string]sharedWindow
	// paceMu guards the persisted pace record of the Computer's own browser,
	// paceLast (when that browser last finished an input), and paceWindow
	// (recent input timestamps for sliding-window burst pacing); see
	// paceAgentChrome.
	paceMu     sync.Mutex
	paceLast   time.Time
	paceWindow []time.Time
	// computerUseMu guards computerUseWindows, tracking the desktop windows
	// currently operated by active Operations. Lock-order invariant: never
	// acquire op.cuaMu while holding computerUseMu, because windowShareWatcher
	// readLoop callbacks acquire computerUseMu and watcher close waits for
	// readLoop to exit.
	computerUseMu      sync.Mutex
	computerUseWindows map[*operation]map[uint32]activeComputerUseWindow
	// windowShareMu guards windowShare, the shared macOS ScreenCaptureKit +
	// floating PiP helper across all active Operations so concurrent CUA tasks
	// stack in one preview deck. Never hold windowShareMu while calling close().
	windowShareMu sync.Mutex
	windowShare   *windowShareWatcher
	// cuaOverlayIdleTimeout overrides defaultCuaOverlayIdleTimeout in tests.
	cuaOverlayIdleTimeout time.Duration
	// routeMu guards persisted per-owner Domain Route Memory.
	routeMu      sync.Mutex
	domainRoutes map[string]map[string]domainRouteRecord
	// openKitchen coordinates live browser viewport frames, automatic takeover
	// checkpoints, emergency stop, and isolated profile session management.
	openKitchen        *openKitchenHub
	openKitchenSitesMu sync.Mutex
	browserEnvMu       sync.Mutex
	// browserEnvLockMu guards browserEnvLocks and browserEnvCookieImportLocks;
	// per-env RWMutexes serialize environment deletion against concurrent
	// launches, cookie imports, and visited-site writes, while per-env import
	// mutexes serialize cookie import transactions within one environment.
	// Lock order:
	//   browserEnvLocks[id] -> browserEnvCookieImportLocks[id] -> mu / openKitchen.mu -> browserEnvMu -> openKitchenSitesMu
	browserEnvLockMu            sync.Mutex
	browserEnvLocks             map[string]*sync.RWMutex
	browserEnvCookieImportLocks map[string]*sync.Mutex
	browserEnvGlobalJarGen      uint64                    // guarded by browserEnvMu
	browserEnvJarGen            map[string]uint64         // guarded by browserEnvMu
	deletingBrowserEnvs         map[string]bool           // guarded by browserEnvMu
	launchingBrowsers           map[*nativeBrowser]string // guarded by mu
	// afterBrowserEnvJarSavedHook is a test seam invoked after disk jar save.
	afterBrowserEnvJarSavedHook func(envID, domain string)
	// cuaPip unifies Watch PiP policy sync for macOS native FloatingPIP and
	// hosts the cross-platform throttled CUA Watch PiP feed.
	cuaPip *cuaPipController
	// humanTakeover coordinates passive physical mouse/keyboard auto-pause and
	// monotonic countdown auto-resume across desktop CUA and Open Kitchen.
	humanTakeover          *uiruntime.HumanTakeoverController
	humanTakeoverUnsub     func()
	takeoverBoundaryMu     sync.Mutex
	takeoverBoundaries     map[string]uiruntime.TakeoverBoundarySnapshot
	takeoverRoomWorkspaces map[string]string
	// learnedHintsMu guards persisted enum-only per-owner UI Quirk Hints.
	learnedHintsMu sync.Mutex
	learnedHints   map[string]map[string]learnedUIHintRecord
	// openCuaSession is a test seam; nil means openCua.
	openCuaSession func(context.Context, *operation) (*cuaSession, []tool, error)
	// verifyUserChromeFn is a test seam; nil means verifyUserChrome.
	verifyUserChromeFn func(context.Context, *browserConnection) error
	// startVerifyUserChromeClientFn is a test seam; nil means op.startUserChromeBrowser.
	startVerifyUserChromeClientFn func(context.Context, *operation, *browserConnection) (*mcpClient, error)
	// outboundBreaker enforces per-domain rate limits and 429/403 circuit
	// breaking across browser calls (LingerX Track T07).
	outboundBreaker OutboundBreaker
	cuaBlockedApps  *permission.CuaBlockedAppsStore
	// credentialVault holds the optional Local Fill-Not-Reveal Vault service.
	credentialVault *vault.Service
	// vaultInjectionInFlight counts active credential injections across this
	// Manager so screenshot frames stay suppressed during sensitive DOM fills.
	vaultInjectionInFlight atomic.Int32
	// secureFormClientFn is a test seam for ExecuteSecureFormFill.
	secureFormClientFn func(ctx context.Context, agentID, operationID string) (secureFormBrowserClient, func(), error)
}

func New(options Options) (*Manager, error) {
	if !filepath.IsAbs(options.StateDirectory) {
		return nil, errors.New("local tools require a state directory")
	}
	features := computerconfig.UIFeaturesFromEnv(options.Environment)
	if options.UIFeatures != nil {
		features = *options.UIFeatures
	}
	m := &Manager{options: options, uiFeatures: features, operations: map[*operation]bool{}, browsers: map[string]*nativeBrowser{}, chromeProfiles: map[string]chan struct{}{}, noEverydayChrome: runtime.GOOS == "linux", credentialVault: options.CredentialVault}
	m.initCuaBlockedApps(options.StateDirectory)
	m.cuaPip = newCuaPipController(m)
	m.openKitchen = newOpenKitchenHub(m)
	prefsStore := uiruntime.NewHumanTakeoverPrefsStore(filepath.Join(options.StateDirectory, "computer-tools", "cua-human-takeover-prefs.json"))
	htMonitor := options.HumanTakeoverMonitor
	if htMonitor == nil && defaultHumanTakeoverMonitorFn != nil {
		htMonitor = defaultHumanTakeoverMonitorFn()
	}
	m.humanTakeover = uiruntime.NewHumanTakeoverController(uiruntime.HumanTakeoverOptions{
		DaemonInstanceID:    m.openKitchen.DaemonInstanceID(),
		Store:               prefsStore,
		Monitor:             htMonitor,
		OnStopControl:       m.handleHumanTakeoverStop,
		OnStopControlTarget: m.handleHumanTakeoverStopTarget,
		BoundarySnapshotter: m.captureTakeoverBoundarySnapshot,
		CapsuleSummarizer:   options.HumanTakeoverCapsuleSummarizer,
		PrivacyExclusions:   options.HumanTakeoverPrivacyExclusions,
		WorkspaceResolver:   m.resolveTakeoverHintsWorkspaceDir,
		OnHintRemembered:    m.recordRememberedTakeoverHintsWorkspace,
	})
	initSucceeded := false
	defer func() {
		if initSucceeded {
			return
		}
		if m.humanTakeoverUnsub != nil {
			m.humanTakeoverUnsub()
			m.humanTakeoverUnsub = nil
		}
		if m.humanTakeover != nil {
			m.humanTakeover.Close()
		}
		if m.openKitchen != nil {
			m.openKitchen.Close()
		}
		if m.cuaPip != nil {
			m.cuaPip.Close()
		}
	}()
	if options.CredentialVault != nil {
		options.CredentialVault.SetSecureFormFiller(m.ExecuteSecureFormFill)
	}
	// In particular, do not inherit NODE_OPTIONS, Playwright MCP overrides,
	// model keys, Gateway credentials, or ambient browser profiles.
	m.env = childEnvironment(options.Environment)
	if nativeDesktop() {
		var err error
		m.journal, err = openJournal(filepath.Join(options.StateDirectory, "computer-tools", "action.json"))
		if err != nil {
			return nil, err
		}
		if err := m.openBrowserJournals(); err != nil {
			return nil, err
		}
		// The Computer no longer asks the user to quit their Chrome, so the
		// record of that question is gone too.
		if err := os.Remove(filepath.Join(options.StateDirectory, "computer-tools", "everyday-chrome-quit")); err != nil && !errors.Is(err, os.ErrNotExist) {
			slog.Warn("agent_browser.retire_quit_record_failed", "error", err)
		}
		if runtime.GOOS == "darwin" && options.CuaPath != "" {
			warmupMacCGQueryAsync()
		}
	}
	bridge, err := startTakeover(options.TakeoverPath, options.TakeoverSecret)
	if err != nil {
		return nil, err
	}
	m.takeover = bridge
	// Subscribe only after all fallible initialization succeeds so error paths
	// never spawn or leak the controller's notifyLoop goroutine.
	m.humanTakeoverUnsub = m.humanTakeover.Subscribe(func(_ uiruntime.HumanTakeoverSnapshot) {
		if m.openKitchen != nil {
			m.openKitchen.NotifyHumanTakeoverChanged()
		}
	})
	initSucceeded = true
	return m, nil
}

// HumanTakeover returns the local physical-input auto-pause controller.
func (m *Manager) HumanTakeover() *uiruntime.HumanTakeoverController {
	if m == nil {
		return nil
	}
	return m.humanTakeover
}

func (m *Manager) handleHumanTakeoverStop() {
	m.handleHumanTakeoverStopTarget(uiruntime.HumanTakeoverStopEvent{Scope: "device"})
}

func (m *Manager) handleHumanTakeoverStopTarget(ev uiruntime.HumanTakeoverStopEvent) {
	if m == nil {
		return
	}
	// An empty frozen stop snapshot MUST be a no-op (never fall back to
	// StopAllComputerUse and cancel unleased operations or unrelated rooms).
	if len(ev.Leases) == 0 && len(ev.OperationIDs) == 0 {
		return
	}
	if ev.Scope == "device" {
		m.takeover.revoke()
	}
	if len(ev.Leases) > 0 {
		m.StopComputerUseForLeases(ev.Leases)
		if m.openKitchen != nil {
			ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
			defer cancel()
			m.openKitchen.StopSessionsForLeases(ctx, ev.Leases)
		}
		return
	}
	m.StopComputerUseForTarget(ev.RoomID, ev.OperationIDs)
	if m.openKitchen != nil {
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		m.openKitchen.StopSessionsForTarget(ctx, ev.RoomID, ev.OperationIDs)
	}
}

// pauseGateEnabled reports whether this Manager enables mid-operation PiP pause
// coordination (macOS only, when the pip rollout flag is active).
func (m *Manager) pauseGateEnabled() bool {
	if m == nil || !m.features().PiP {
		return false
	}
	if m.goos != "" {
		return m.goos == "darwin"
	}
	return runtime.GOOS == "darwin" && !m.localLinux()
}

// features returns the resolved UI rollout toggle set for this Manager.
func (m *Manager) features() computerconfig.UIFeatures {
	if m == nil {
		return computerconfig.DefaultUIFeatures()
	}
	return m.uiFeatures
}

type operation struct {
	manager              *Manager
	set                  *mcpproxy.Set
	spec                 provider.OperationSpec
	identity             mcpproxy.OperationIdentity
	directory            string
	releaseTransientDir  func()
	playwrightSocketsDir string
	ctx                  context.Context
	cancel               context.CancelFunc
	mu                   sync.Mutex
	closing              bool
	cleanupFinished      bool
	retrying             bool
	active               sync.WaitGroup
	servers              []*toolServer
	boundCatalogs        map[string][]tool
	uiExec               *uiExecution
	browserCatalog       *mcpClient
	browser              *mcpClient
	// userChromeSession is the shared connection behind browser in the
	// owner's everyday Chrome; the Operation returns it instead of closing it.
	userChromeSession *userChromeSession
	// agentBrowserSession is the pooled Playwright MCP + CDP proxy behind
	// browser and nativeProxy for an Agent's dedicated browser.
	agentBrowserSession *agentBrowserSession
	// preview serves workspace files over a private loopback URL for file://
	// browser_navigate calls without granting Chromium unrestricted file://.
	preview       *workspacePreview
	nativeBrowser *nativeBrowser
	nativeProxy   *nativeCDPProxy
	browserEnvID  string
	cua           *cuaSession
	// computerErr reports a missing desktop driver. Browser and file tools
	// stay available without it.
	computerErr error
	// label names this Operation's journal sessions.
	label string
	// userChrome is the owner's everyday Chrome, resolved when the Operation
	// binds or, with chromeRequired, when the owner connects it during the
	// task. connectMu guards it; nil selects the dedicated Agent profile.
	userChrome              *browserConnection
	userChromeDisconnectGen uint64
	// chromeRequired is set when Chrome is the everyday browser but is not
	// connected: browser calls wait for the owner instead of falling back.
	chromeRequired     bool
	connectMu          sync.Mutex
	userChromeVerified bool
	userChromeRejected atomic.Bool
	// browserCalls admits one browser call of this Operation at a time; see
	// holdBrowserCalls.
	browserCalls     chan struct{}
	browserCallsOnce sync.Once
	// profileMu guards releaseProfile and chromeSeat while a call waits for
	// the seat.
	profileMu      sync.Mutex
	releaseProfile func()
	chromeSeat     string
	browserUnknown *actionReceipt
	// browserUnknownUser marks an unknown action sent to the owner's Chrome.
	browserUnknownUser bool
	// live marks a Live call's Operation, which waits less for the profile.
	live bool
	// linux is the native X11 driver; linuxUnconfirmed marks an unprobed or
	// uncleaned helper whose cleanup must succeed before a replacement starts.
	// linuxUnknown is its unresolved input. elements numbers the Linux
	// desktop's accessibility elements.
	linux            *mcpClient
	linuxUnconfirmed bool
	linuxUnknown     *actionReceipt
	// linuxWindow is the X11 id of the window active in the Agent's last
	// observation. Input waits for the Agent to see a window the user
	// brought forward since.
	linuxWindow  []byte
	linuxSettler actionSettler
	elements     elementIndex
	// pages and reads remember what the Agent last saw in the browser and
	// in each desktop window, for the permission review.
	pages browserPages
	reads windowReads
	// lastBrowserURL remembers the latest non-challenge page URL seen in this
	// Operation's browser session so bot-wall redirects to third-party
	// challenge hosts attribute Domain Route Memory to the originating site.
	// botWallSites tracks registrable domains that encountered a bot wall in
	// this Operation so a subsequent launch_app upgrade records user_authorized.
	// Guarded by mu.
	lastBrowserURL string
	botWallSites   map[string]bool
	// cuaMu guards cua reads, replacements, and clears (ensureCua, close,
	// computerEvidence, StopComputerUseApp, and StopAllComputerUse) as well as
	// cuaUnconfirmed. Lock-order invariant: never acquire cuaMu while holding
	// manager.computerUseMu, and never wait on windowShareWatcher.close() while
	// holding cuaMu. cuaUnconfirmed means a failed open left a client whose
	// cleanup is unconfirmed; it stays in cua for close and blocks any second
	// client.
	cuaMu          sync.Mutex
	cuaUnconfirmed bool
	// cuaOverlayMu serializes desktop overlay watch/release transitions, idle
	// timer lifecycle, and cuaOverlayClosed for this Operation. Lock-order
	// invariant: cuaOverlayMu precedes manager.computerUseMu, cuaMu,
	// pauseGate.mu, and windowShareWatcher.mu; never acquire cuaOverlayMu
	// while holding any of those locks.
	cuaOverlayMu       sync.Mutex
	cuaActiveCalls     int
	cuaIdleTimer       *time.Timer
	cuaIdleGen         uint64
	cuaOverlayClosed   bool
	pauseGate          *pauseGate
	openKitchenGate    *pauseGate
	openKitchenStopped atomic.Bool
	// Human takeover lease fields guarded by op.mu (unified with op.closing so
	// concurrent first acquire and op.close are race-free and single-flight).
	htStarting            bool
	htReadyCh             chan struct{}
	htOpID                string
	htLeaseToken          uint64
	htRelease             func()
	browserPageGen        atomic.Uint64
	outputGuard           *toolOutputGuard
	secretScrubber        *vault.SecretScrubber
	vaultBrowserCallFn    func(ctx context.Context, name string, args json.RawMessage) (json.RawMessage, error)
	vaultFillInFlight     atomic.Int32
	vaultScreenGuardMu    sync.Mutex
	vaultScreenGuardURL   string
	vaultScreenGuardUntil time.Time
	unknown               bool
	// chromeInputs counts the inputs this task sent the Computer's own
	// Chrome, chromeBlocked names the check it reported there, and
	// chromeSites are the sites it opened there; see paceAgentChrome.
	// linuxAgentBrowser marks a Linux Operation running in paced agent-browser
	// mode. Guarded by mu.
	chromeInputs      int
	chromeBlocked     string
	takeoverStopped   bool
	phoneReports      bool
	chromeSites       map[string]bool
	linuxAgentBrowser bool
	// chromeHeld holds each window this task opened with launch_app to
	// what it showed after the task's last input there, chromePID is the
	// browser they belong to and chromeWindow the latest of them; see
	// checkAgentChromeTabs. Guarded by mu.
	chromeHeld   map[float64]heldTabs
	chromePID    int
	chromeWindow float64
	closeOnce    sync.Once
	closeErr     error
}

func (m *Manager) Bind(ctx context.Context, spec provider.OperationSpec, identity mcpproxy.OperationIdentity, set *mcpproxy.Set) error {
	if m.journal == nil {
		return nil
	}
	if spec.AgentID == "" || !filepath.IsAbs(spec.WorkingDirectory) {
		return errors.New("local tool Operation identity is incomplete")
	}
	if !m.HasManagedBrowserTools() {
		m.logBrowserToolsSkippedOnce()
		return nil
	}
	sum := sha256.Sum256([]byte(identity.OperationID + "\x00" + identity.ExecutionLeaseID))
	directory := filepath.Join(m.options.StateDirectory, "computer-tools", "operations", hex.EncodeToString(sum[:]))
	if err := privatefs.EnsureDir(directory); err != nil {
		return err
	}
	opCtx, cancel := context.WithCancel(ctx)
	var gate *pauseGate
	if m.pauseGateEnabled() {
		gate = newPauseGate(defaultMaxPauseBudget)
	}
	op := &operation{manager: m, set: set, spec: spec, identity: identity, directory: directory, ctx: opCtx, cancel: cancel, label: "linger-" + rand.Text(), pauseGate: gate, openKitchenGate: newPauseGate(defaultMaxPauseBudget), outputGuard: newToolOutputGuardWithScope(spec, directory, identity.OperationID+"\x00"+identity.ExecutionLeaseID), secretScrubber: vault.NewSecretScrubber(0, 0)}
	var err error
	// The owner's saved connection, read now, applies to this whole task.
	// Capture the owner's disconnect generation under browserMu so a disconnect
	// or replacement that happens before the first browser call invalidates the
	// cached credential immediately. Operation input never supplies a credential.
	owner := browserOwner(spec.TenantID, spec.OwnerActorID)
	m.browserMu.Lock()
	op.userChromeDisconnectGen = m.ownerDisconnectGeneration(owner)
	if op.userChrome, err = m.loadBrowserConnection(spec.TenantID, spec.OwnerActorID); err != nil {
		// A damaged record fails only browser calls, never by falling
		// back to the Agent profile; desktop and file tools still work.
		op.userChrome = &browserConnection{State: browserTokenInvalid}
	}
	m.browserMu.Unlock()
	// A token the extension already rejected would open another connect
	// page in the user's Chrome and wait out the relay on every task.
	if op.userChrome != nil && op.userChrome.State == browserTokenInvalid {
		op.userChromeRejected.Store(true)
	}
	// An opt-in handoff host starts unconnected owners in the isolated Agent
	// profile. Never substitute that profile for an existing connection.
	op.chromeRequired = m.takeover == nil && op.userChrome == nil && m.everydayChromeForOwner(spec.TenantID, spec.OwnerActorID)
	catalog, err := m.toolCatalog(ctx, op)
	if err != nil {
		closeErr := op.close()
		if errors.Is(err, ErrManagedBrowserToolsNotInstalled) {
			m.logBrowserToolsSkippedOnce()
			return closeErr
		}
		return errors.Join(err, closeErr)
	}
	computerTools := catalog.computer
	// The cached list is shared; the browser mode belongs to this owner.
	browserTools := describeBrowserMode(slices.Clone(catalog.browser), op.userChrome != nil, op.chromeRequired, m.userChromeSupported())
	if m.getCredentialVault() != nil {
		browserTools = append(browserTools, vaultBrowserTools()...)
	}
	op.boundCatalogs = map[string][]tool{
		"computer": slices.Clone(computerTools),
		"browser":  slices.Clone(browserTools),
	}
	computerCall, browserCall := op.computerCall, op.browserCall
	computerResolveTarget := op.guardTarget(op.resolveCrossOSAppTarget)
	type localToolBinding struct {
		name          string
		tools         []tool
		call          func(context.Context, string, json.RawMessage) (json.RawMessage, error)
		evidence      func(context.Context, string, json.RawMessage) *permission.Evidence
		allowed       func(string, json.RawMessage) bool
		resolveTarget func(context.Context, string, json.RawMessage) *permission.Desktop
	}
	bindings := make([]localToolBinding, 0, 2)
	if !m.computerAutomationDisabled.Load() {
		bindings = append(bindings, localToolBinding{"computer", computerTools, computerCall, op.computerEvidence, nil, computerResolveTarget})
	}
	bindings = append(bindings, localToolBinding{"browser", browserTools, browserCall, op.browserEvidence, op.browserAllowed, nil})
	for _, binding := range bindings {
		bindingGate := op.pauseGate
		if binding.name == "browser" && op.openKitchenGate != nil {
			bindingGate = op.openKitchenGate
		}
		server, err := openToolServerWithOptions(opCtx, identity, binding.tools, op.wrap(binding.call), mcpproxy.LocalToolTimeout, bindingGate, op.outputGuard)
		if err != nil {
			return errors.Join(err, op.close())
		}
		server.scrub = op.scrubSensitiveBytes
		server.scrubErr = op.scrubSensitiveString
		op.servers = append(op.servers, server)
		names := make([]string, 0, len(binding.tools))
		for _, tool := range binding.tools {
			names = append(names, tool.Name)
		}
		if err := set.AddLocal(mcpproxy.LocalBinding{Name: binding.name, URL: server.url, ToolNames: names, WaitReady: server.waitReady, Close: op.close, Evidence: op.guard(binding.evidence), Allowed: binding.allowed, ResolveTarget: binding.resolveTarget}); err != nil {
			return errors.Join(err, op.close())
		}
	}
	m.mu.Lock()
	m.operations[op] = true
	m.mu.Unlock()
	return nil
}

func (m *Manager) operationForIdentity(identity mcpproxy.OperationIdentity) *operation {
	if m == nil || identity.OperationID == "" {
		return nil
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	for op := range m.operations {
		if op.identity.OperationID == identity.OperationID && op.identity.ExecutionLeaseID == identity.ExecutionLeaseID {
			return op
		}
	}
	return nil
}

func (op *operation) ensureHumanTakeoverActive() string {
	if op == nil || op.manager == nil || op.manager.humanTakeover == nil {
		return ""
	}
	for {
		op.mu.Lock()
		if op.closing {
			id := op.htOpID
			op.mu.Unlock()
			return id
		}
		if op.htRelease != nil {
			id := op.htOpID
			op.mu.Unlock()
			return id
		}
		if op.htStarting {
			waitCh := op.htReadyCh
			op.mu.Unlock()
			<-waitCh
			continue
		}
		op.htStarting = true
		readyCh := make(chan struct{})
		op.htReadyCh = readyCh
		opID := strings.TrimSpace(op.identity.OperationID)
		if opID == "" {
			opID = strings.TrimSpace(op.label)
		}
		meta := uiruntime.HumanTakeoverOperation{
			OperationID:  opID,
			RoomID:       strings.TrimSpace(op.spec.ScopeID),
			RunRef:       strings.TrimSpace(op.spec.ExecutionRunRef),
			AgentID:      strings.TrimSpace(op.spec.AgentID),
			WorkspaceDir: strings.TrimSpace(op.spec.ContextWorkspaceDir()),
		}
		op.mu.Unlock()

		leaseRef, release := op.manager.humanTakeover.AcquireOperationLease(meta)

		op.mu.Lock()
		op.htStarting = false
		op.htReadyCh = nil
		closing := op.closing
		if !closing {
			op.htOpID = leaseRef.OperationID
			op.htLeaseToken = leaseRef.LeaseToken
			op.htRelease = release
		}
		close(readyCh)
		op.mu.Unlock()

		if closing {
			release()
		}
		return leaseRef.OperationID
	}
}

func (op *operation) humanTakeoverLeaseToken() uint64 {
	if op == nil {
		return 0
	}
	op.mu.Lock()
	tok := op.htLeaseToken
	op.mu.Unlock()
	return tok
}

func (op *operation) humanTakeoverOpID() string {
	if op == nil {
		return ""
	}
	op.mu.Lock()
	id := op.htOpID
	op.mu.Unlock()
	if id != "" {
		return id
	}
	if trimmed := strings.TrimSpace(op.identity.OperationID); trimmed != "" {
		return trimmed
	}
	return strings.TrimSpace(op.label)
}

func (op *operation) releaseHumanTakeover() {
	if op == nil {
		return
	}
	for {
		op.mu.Lock()
		if op.htStarting {
			waitCh := op.htReadyCh
			op.mu.Unlock()
			<-waitCh
			continue
		}
		rel := op.htRelease
		op.htRelease = nil
		op.htLeaseToken = 0
		op.mu.Unlock()
		if rel != nil {
			rel()
		}
		return
	}
}

// AdoptOperationSpec updates start-time OperationSpec fields (such as Prompt
// and UIAdvisor) when run.start adopts a speculatively prepared MCP Set.
func (m *Manager) AdoptOperationSpec(identity mcpproxy.OperationIdentity, spec provider.OperationSpec) {
	op := m.operationForIdentity(identity)
	if op == nil {
		return
	}
	op.mu.Lock()
	// Other tools read the prepared spec without locking. Only the advisor
	// needs the start-time prompt and callback, under its own lock.
	ui := op.uiExec
	op.mu.Unlock()
	if ui != nil {
		ui.setOperationSpec(spec)
	}
}

func (op *operation) invalidateCuaSnapshotsAfterPause() {
	if op == nil {
		return
	}
	op.cuaMu.Lock()
	session := op.cua
	op.cuaMu.Unlock()
	if session != nil {
		session.invalidateSnapshotsAfterPause()
	}
}

// ActiveTransientDirsSnapshot returns the cleaned paths of transient
// computer-tools directories currently in use by Prewarm, browser connection
// verification, or retained Operations whose transport cleanup is unconfirmed.
func (m *Manager) ActiveTransientDirsSnapshot() []string {
	if m == nil {
		return nil
	}
	seen := make(map[string]struct{})
	// Lock order: m.mu -> m.activeStorageDirsMu (never reversed).
	m.mu.Lock()
	for op := range m.operations {
		if op != nil && op.directory != "" {
			seen[filepath.Clean(op.directory)] = struct{}{}
		}
	}
	m.mu.Unlock()

	m.activeStorageDirsMu.Lock()
	for dir, count := range m.activeStorageDirs {
		if count > 0 {
			seen[dir] = struct{}{}
		}
	}
	m.activeStorageDirsMu.Unlock()

	if len(seen) == 0 {
		return nil
	}
	out := make([]string, 0, len(seen))
	for dir := range seen {
		out = append(out, dir)
	}
	return out
}

func transientDirOverlaps(a, b string) bool {
	if a == "" || b == "" {
		return false
	}
	cleanA := filepath.Clean(a)
	cleanB := filepath.Clean(b)
	if cleanA == cleanB {
		return true
	}
	sep := string(filepath.Separator)
	return strings.HasPrefix(cleanA, cleanB+sep) || strings.HasPrefix(cleanB, cleanA+sep)
}

func (m *Manager) ensureActiveStorageDirsCondLocked() {
	if m.activeStorageDirsCond == nil {
		m.activeStorageDirsCond = sync.NewCond(&m.activeStorageDirsMu)
	}
}

func (m *Manager) acquireTransientDir(dir string) func() {
	if m == nil || dir == "" {
		return func() {}
	}
	cleaned := filepath.Clean(dir)
	m.activeStorageDirsMu.Lock()
	m.ensureActiveStorageDirsCondLocked()
	for {
		blocked := false
		for cleaningDir := range m.cleaningStorageDirs {
			if transientDirOverlaps(cleaningDir, cleaned) {
				blocked = true
				break
			}
		}
		if !blocked {
			break
		}
		m.activeStorageDirsCond.Wait()
	}
	if m.activeStorageDirs == nil {
		m.activeStorageDirs = make(map[string]int)
	}
	m.activeStorageDirs[cleaned]++
	m.activeStorageDirsMu.Unlock()
	var once sync.Once
	return func() {
		once.Do(func() {
			m.activeStorageDirsMu.Lock()
			if m.activeStorageDirs[cleaned] <= 1 {
				delete(m.activeStorageDirs, cleaned)
			} else {
				m.activeStorageDirs[cleaned]--
			}
			m.activeStorageDirsMu.Unlock()
		})
	}
}

// TryClaimTransientDirForCleanup atomically claims dir for Storage Manager
// cleanup only when no Prewarm, browser-verify probe, or retained Operation
// owns it. While claimed, concurrent acquireTransientDir callers block until
// the returned release callback runs, closing the snapshot-to-delete TOCTOU
// window.
func (m *Manager) TryClaimTransientDirForCleanup(dir string) (func(), bool) {
	if m == nil || dir == "" {
		return func() {}, true
	}
	cleaned := filepath.Clean(dir)
	// Lock order: m.mu -> m.activeStorageDirsMu (matches ActiveTransientDirsSnapshot).
	m.mu.Lock()
	defer m.mu.Unlock()
	for op := range m.operations {
		if op != nil && transientDirOverlaps(op.directory, cleaned) {
			return nil, false
		}
	}
	m.activeStorageDirsMu.Lock()
	defer m.activeStorageDirsMu.Unlock()
	for cleaningDir := range m.cleaningStorageDirs {
		if transientDirOverlaps(cleaningDir, cleaned) {
			return nil, false
		}
	}
	for activeDir, count := range m.activeStorageDirs {
		if count > 0 && transientDirOverlaps(activeDir, cleaned) {
			return nil, false
		}
	}
	if m.cleaningStorageDirs == nil {
		m.cleaningStorageDirs = make(map[string]bool)
	}
	m.cleaningStorageDirs[cleaned] = true
	var once sync.Once
	return func() {
		once.Do(func() {
			m.activeStorageDirsMu.Lock()
			delete(m.cleaningStorageDirs, cleaned)
			if m.activeStorageDirsCond != nil {
				m.activeStorageDirsCond.Broadcast()
			}
			m.activeStorageDirsMu.Unlock()
		})
	}, true
}

// Prewarm discovers the tool catalog outside any Operation, so the first Bind
// finds it cached. On macOS this starts the shared Cua service in the
// background (open -g, --no-permissions-gate); it was verified to show no
// permission prompt and not take focus. An Agent that never uses computer
// tools gets only that one background launch. Failures are dropped here and
// left to the first Bind, which retries discovery as before.
func (m *Manager) Prewarm(ctx context.Context) {
	if runtime.GOOS == "darwin" && m.options.CuaPath != "" {
		warmupMacCGQueryAsync()
	}
	if m.journal == nil {
		return
	}
	if !m.HasManagedBrowserTools() {
		return
	}
	directory := filepath.Join(m.options.StateDirectory, "computer-tools", "catalog")
	releaseDir := m.acquireTransientDir(directory)
	if err := privatefs.EnsureDir(directory); err != nil {
		releaseDir()
		return
	}
	opCtx, cancel := context.WithCancel(ctx)
	spec := provider.OperationSpec{WorkingDirectory: directory}
	op := &operation{
		manager:             m,
		spec:                spec,
		directory:           directory,
		ctx:                 opCtx,
		cancel:              cancel,
		label:               "linger-" + rand.Text(),
		releaseTransientDir: releaseDir,
	}
	_, _ = m.toolCatalog(ctx, op)
	// Keep releaseDir held if transport cleanup is unconfirmed so op remains
	// protected in m.operations until releaseDirectories() succeeds.
	if err := op.close(); err == nil {
		releaseDir()
	}
}

// toolCatalog is the final per-server tool list. toolServer only reads it, so
// one cached copy serves every Operation on the same installation.
type toolCatalog struct {
	computer []tool
	browser  []tool
	// computerErr is a failed Cua open. Such a catalog is reused only for
	// cuaRetryAfter, so concurrent Binds do not each wait out the open.
	computerErr error
	discovered  time.Time
}

const cuaRetryAfter = 30 * time.Second

// fileStamp identifies one installed file. A replaced executable or entry
// changes its size or modification time and forces rediscovery.
type fileStamp struct {
	path    string
	size    int64
	modTime int64
}

type catalogKey struct {
	node, playwright, cua fileStamp
}

func stampFile(path string, missing error) (fileStamp, error) {
	info, err := os.Stat(path)
	if err != nil {
		return fileStamp{}, missing
	}
	return fileStamp{path: path, size: info.Size(), modTime: info.ModTime().UnixNano()}, nil
}

func (m *Manager) installationKey() (catalogKey, error) {
	var key catalogKey
	var err error
	if key.node, err = stampFile(m.options.NodePath, ErrManagedBrowserToolsNotInstalled); err != nil {
		return catalogKey{}, err
	}
	if key.playwright, err = stampFile(m.options.PlaywrightEntry, ErrManagedBrowserToolsNotInstalled); err != nil {
		return catalogKey{}, err
	}
	// A missing Cua driver keeps a zero stamp: discovery then binds the
	// unavailable computer tools, which toolCatalog retries after a while.
	if filepath.IsAbs(m.options.CuaPath) {
		key.cua, _ = stampFile(m.options.CuaPath, nil)
	}
	return key, nil
}

// toolCatalog returns the cached tool lists for the current installation. A
// miss runs discovery under catalogMu. A desktop driver can be repaired
// without a reinstall, so a catalog without Cua expires after cuaRetryAfter.
func (m *Manager) toolCatalog(ctx context.Context, op *operation) (*toolCatalog, error) {
	m.catalogMu.Lock()
	defer m.catalogMu.Unlock()
	key, err := m.installationKey()
	if err != nil {
		return nil, err
	}
	if m.cached != nil && m.cachedKey == key && (m.cached.computerErr == nil || time.Since(m.cached.discovered) < cuaRetryAfter) {
		op.computerErr = m.cached.computerErr
		return m.cached, nil
	}
	catalog, err := m.discoverCatalog(ctx, op)
	if err != nil {
		return nil, err
	}
	catalog.computerErr, catalog.discovered = op.computerErr, time.Now()
	m.cachedKey, m.cached = key, catalog
	return catalog, nil
}

// discoverCatalog starts the discovery Cua session on macOS and keeps it as
// op.cua, so a miss needs no second client. A Cua failure keeps the computer
// server bound with the reason; browser and file tools still work.
func (m *Manager) discoverCatalog(ctx context.Context, op *operation) (*toolCatalog, error) {
	var computerTools []tool
	if m.computerAutomationDisabled.Load() {
		computerTools = nil
	} else if m.localLinux() {
		if _, op.computerErr = op.ensureLinux(ctx); op.computerErr == nil {
			computerTools = nativeLinuxTools()
		} else {
			computerTools = unavailableComputerTools()
		}
	} else if op.cua, computerTools, op.computerErr = m.openCua(ctx, op); op.computerErr != nil {
		if op.cua != nil {
			op.cua.unregisterSelfPID()
			if err := op.cua.client.close(); err != nil {
				return nil, errors.Join(op.computerErr, err)
			}
			op.cua = nil
		}
		computerTools = unavailableComputerTools()
	}
	// tools/list does not open a browser. The deliberately unreachable CDP
	// endpoint also prevents any accidental launch while discovering tools.
	discovery, err := op.startBrowser(ctx, "http://127.0.0.1:1", "catalog")
	op.browserCatalog = discovery
	if err != nil {
		return nil, err
	}
	browserTools, err := discovery.tools(ctx)
	err = errors.Join(err, discovery.close())
	if err != nil {
		return nil, err
	}
	op.browserCatalog = nil
	// Installation and arbitrary executable-code tools would escape the
	// managed browser lifecycle. Keep the pinned ordinary browser tool set.
	browserTools = filterBrowserTools(browserTools)
	return &toolCatalog{computer: computerTools, browser: browserTools}, nil
}

// ensureCua starts the macOS Cua client on first use and caches only a
// success. ctx is the tool call's context and bounds only the open, because
// startClient keeps the child's lifetime on its own context. A failed open
// closes its client; if that cleanup is unconfirmed, the client stays in
// op.cua for op.close and later calls fail instead of opening a second one.
func (op *operation) ensureCua(ctx context.Context) (*cuaSession, error) {
	if op.manager.computerAutomationDisabled.Load() {
		return nil, errors.New("computer-automation core module is disabled")
	}
	// Close a session-owned window-share watcher after releasing cuaMu so its
	// readLoop callback cannot deadlock with StopComputerUseApp/StopAllComputerUse.
	var oldWatcher *windowShareWatcher
	defer func() {
		if oldWatcher != nil {
			oldWatcher.close()
		}
	}()
	op.cuaMu.Lock()
	defer op.cuaMu.Unlock()
	if op.cuaUnconfirmed {
		return nil, errors.New("Cua client cleanup is unconfirmed; the Operation must close before Cua can start again")
	}
	if op.cua != nil && !op.cua.retired() {
		return op.cua, nil
	}
	open := op.manager.openCuaSession
	var (
		session *cuaSession
		err     error
	)
	if open != nil {
		session, _, err = open(ctx, op)
	} else {
		session, _, err = op.manager.openCuaWithCatalog(ctx, op, false)
	}
	if err != nil {
		if session == nil {
			return nil, err
		}
		session.unregisterSelfPID()
		closeErr := session.client.close()
		if closeErr == nil {
			return nil, err
		}
		op.cua, op.cuaUnconfirmed = session, true
		return nil, errors.Join(err, closeErr)
	}
	if previous := op.cua; previous != nil {
		previous.unregisterSelfPID()
		// The Manager's shared watcher keeps this operation's watches across replacements.
		if !previous.windowShareShared {
			oldWatcher = previous.windowShare
		}
		// A session replacing one whose driver stopped keeps the app it
		// brought forward, so a user who switched apps meanwhile has still
		// taken over.
		previous.mu.Lock()
		leased := previous.leased
		previous.mu.Unlock()
		session.mu.Lock()
		session.leased = leased
		session.mu.Unlock()
	}
	op.cua = session
	return session, nil
}

func (op *operation) computerCall(ctx context.Context, name string, args json.RawMessage) (json.RawMessage, error) {
	if op.computerErr != nil {
		return nil, op.computerUnavailable()
	}
	if op.manager.localLinux() {
		result, err := op.linuxComputerCall(ctx, name, args)
		return compactScreenshots(result), err
	}
	cua, err := op.ensureCua(ctx)
	if err != nil {
		return nil, err
	}
	return cua.call(ctx, name, args)
}

func (op *operation) browserCall(ctx context.Context, name string, args json.RawMessage) (json.RawMessage, error) {
	if name == vaultListToolName {
		return op.vaultListCall(args)
	}
	if err := op.refuseBrowserOnChromeSite(name, args); err != nil {
		return nil, err
	}
	return op.runOpenKitchenBrowserCall(ctx, name, args)
}

// EnableOpenKitchenAutoPause configures whether detected login/QR/2FA/CAPTCHA
// blockers pause browser execution in place until the user hands control back.
func (m *Manager) EnableOpenKitchenAutoPause(enabled bool) {
	if m != nil && m.openKitchen != nil {
		m.openKitchen.SetAutoPause(enabled)
	}
}

func (op *operation) wrap(call func(context.Context, string, json.RawMessage) (json.RawMessage, error)) func(context.Context, string, json.RawMessage) (json.RawMessage, error) {
	return func(ctx context.Context, name string, args json.RawMessage) (json.RawMessage, error) {
		op.mu.Lock()
		if op.closing {
			op.mu.Unlock()
			return nil, errors.New("Operation tools are closed")
		}
		op.active.Add(1)
		op.mu.Unlock()
		defer op.active.Done()
		return call(ctx, name, args)
	}
}

// desktopLane is the desktop of the signed-in user, which every Cua and
// native Linux call shares, with the Computer's own browser that Cua drives.
// Each Agent's Playwright browser, the Agent Chrome or the owner's connected
// Chrome, is a lane of its own: those calls go over CDP or the extension.
const desktopLane = "desktop"

// browserLane names the lane of one Agent's Playwright browser. All browser
// calls of an Operation share it, also after the owner connects their Chrome
// mid-task, and every task of the Agent shares that Agent's Chrome.
func browserLane(agentID string) string { return "browser:" + agentID }

// chromeProfileJournal names the action journal of one seat in the owner's
// everyday Chrome. Its lock is the seat's slot; see acquireChromeProfile.
func chromeProfileJournal(seat string) string { return "chrome:" + seat }

// laneHeld marks a context whose call already holds the named lane.
type laneHeld struct{ lane string }

// lane returns the slot that admits one call of a lane at a time.
func (m *Manager) lane(name string) chan struct{} {
	m.laneMu.Lock()
	defer m.laneMu.Unlock()
	if m.lanes == nil {
		m.lanes = map[string]chan struct{}{}
	}
	if m.lanes[name] == nil {
		m.lanes[name] = make(chan struct{}, 1)
	}
	return m.lanes[name]
}

// browserJournalPrefix starts the file name of every browser action record.
const browserJournalPrefix = "action-browser-"

// openBrowserJournals reads the browser action records an earlier Daemon
// left, so an unknown one blocks desktop input that needs the front window
// before its Agent calls the browser again.
func (m *Manager) openBrowserJournals() error {
	paths, err := filepath.Glob(filepath.Join(filepath.Dir(m.journal.path), browserJournalPrefix+"*.json"))
	if err != nil {
		return err
	}
	m.browserJournals = map[string]*actionJournal{}
	for _, path := range paths {
		if m.browserJournals[path], err = openJournal(path); err != nil {
			return err
		}
	}
	return nil
}

// browserActionUnknown describes a browser action whose outcome is unknown,
// in any Agent's browser or everyday Chrome seat, or returns "" when none is.
func (m *Manager) browserActionUnknown() string {
	m.laneMu.Lock()
	defer m.laneMu.Unlock()
	for _, path := range slices.Sorted(maps.Keys(m.browserJournals)) {
		if unknown := m.browserJournals[path].unknownAction(); unknown != "" {
			return unknown
		}
	}
	return ""
}

// namedJournal returns the action journal of an Agent's browser lane or of a
// seat in the everyday Chrome; desktop input uses m.journal. It opens on first
// use and reads its file, so a record left before a restart blocks its lane or
// seat again.
func (m *Manager) namedJournal(name string) (*actionJournal, error) {
	m.laneMu.Lock()
	defer m.laneMu.Unlock()
	sum := sha256.Sum256([]byte(name))
	path := filepath.Join(filepath.Dir(m.journal.path), browserJournalPrefix+hex.EncodeToString(sum[:16])+".json")
	if journal := m.browserJournals[path]; journal != nil {
		return journal, nil
	}
	journal, err := openJournal(path)
	if err != nil {
		return nil, err
	}
	if m.browserJournals == nil {
		m.browserJournals = map[string]*actionJournal{}
	}
	m.browserJournals[path] = journal
	return journal, nil
}

// holdLane takes a lane unless ctx already holds it, so a run_actions call
// keeps the screen and the clipboard until it ends. A cancelled call stops
// waiting. Only a browser handoff holds both, desktop first. Browser calls take their lane only after
// their Chrome profile, so a call never waits for a profile while it holds a
// lane.
func (m *Manager) holdLane(ctx context.Context, name string) (context.Context, func(), error) {
	if ctx.Value(laneHeld{name}) != nil {
		return ctx, func() {}, nil
	}
	slot := m.lane(name)
	select {
	case slot <- struct{}{}:
		return context.WithValue(ctx, laneHeld{name}, true), func() { <-slot }, nil
	case <-ctx.Done():
		// The wait's end is detail; the call classifies as not sent only.
		if name == desktopLane {
			return ctx, nil, codedErrorf("COMPUTER_BUSY", "another task was using the screen until this call ended (%v): %w", ctx.Err(), errNotSent)
		}
		return ctx, nil, codedErrorf("COMPUTER_BUSY", "another task of this Agent was using its browser until this call ended (%v): %w", ctx.Err(), errNotSent)
	}
}

func (op *operation) markUnknown() { op.mu.Lock(); op.unknown = true; op.mu.Unlock() }

func (op *operation) startBrowser(ctx context.Context, endpoint, suffix string) (*mcpClient, error) {
	config := map[string]any{"browser": map[string]any{"cdpEndpoint": endpoint, "cdpTimeout": 30000}}
	return op.startPlaywright(ctx, config, nil, nil, suffix, process.Run)
}

// browserOutput is where Playwright writes this Operation's screenshots,
// downloads and page snapshots.
func (op *operation) browserOutput() string {
	sum := sha256.Sum256([]byte(op.directory))
	return filepath.Join(op.spec.WorkingDirectory, ".linger", "browser-output", hex.EncodeToString(sum[:8]))
}

func (op *operation) startPlaywright(ctx context.Context, config map[string]any, args, secrets []string, suffix string, run func(context.Context, *exec.Cmd, time.Duration) error) (*mcpClient, error) {
	if op.playwrightSocketsDir == "" {
		var err error
		if op.playwrightSocketsDir, err = playwrightSocketsDir(); err != nil {
			return nil, err
		}
	}
	return op.manager.startPlaywright(ctx, playwrightLaunch{config: config, args: args, secrets: secrets,
		configPath: filepath.Join(op.directory, "browser-"+suffix+".json"), socketsDir: op.playwrightSocketsDir,
		output: op.browserOutput(), cwd: op.spec.WorkingDirectory, run: run})
}

type playwrightLaunch struct {
	config                              map[string]any
	args, secrets                       []string
	configPath, socketsDir, output, cwd string
	run                                 func(context.Context, *exec.Cmd, time.Duration) error
}

// playwrightSocketsDir is the root Playwright appends a domain and socket
// name to. TMPDIR can contain a long Computer state path, exceeding Unix
// limits.
func playwrightSocketsDir() (string, error) {
	base := os.TempDir()
	if runtime.GOOS != "windows" {
		base = "/tmp"
	}
	return os.MkdirTemp(base, "linger-pw-")
}

func (m *Manager) startPlaywright(ctx context.Context, launch playwrightLaunch) (*mcpClient, error) {
	if !m.hasConfiguredManagedBrowserPaths() {
		return nil, ErrManagedBrowserToolsNotInstalled
	}
	if err := ensureConfinedBrowserOutputDir(launch.cwd, launch.output); err != nil {
		return nil, err
	}
	launch.config["capabilities"] = []string{"vision"}
	launch.config["codegen"] = "none"
	launch.config["outputDir"] = launch.output
	data, _ := json.Marshal(launch.config)
	if err := privatefs.WriteFile(launch.configPath, data, false); err != nil {
		return nil, err
	}
	environment := append(append(append([]string{}, m.env...), "PWTEST_SOCKETS_DIR="+launch.socketsDir), launch.secrets...)
	argv := append([]string{m.options.PlaywrightEntry, "--config", launch.configPath}, launch.args...)
	return startClientWith(ctx, launch.run, m.options.NodePath, argv, launch.cwd, environment)
}

// describeBrowserMode tells the Agent which Chrome the browser tools drive,
// so it neither promises the user's logins nor asks for a debugging relaunch.
// A Computer that cannot connect the everyday browser, such as Linux, never
// suggests the connection card.
func describeBrowserMode(tools []tool, userChrome, chromeRequired, connectable bool) []tool {
	note := " Browser mode: a dedicated Agent Chrome profile, not the user's everyday Chrome, so the user's sign-ins are absent. To use their own signed-in Chrome when the task needs their sign-ins, run `teamhub browser connect` to post a connection card for them; never ask them for a token in a message, and never ask them to relaunch Chrome with --remote-debugging-port."
	switch {
	case !connectable:
		note = " Browser mode: a dedicated Agent Chrome profile, not the user's everyday browser, so the user's sign-ins are absent. This Computer cannot connect the user's everyday browser; when a task needs an account, ask the user to sign in inside this browser window, and never ask for a password or token in a message."
	case userChrome:
		note = " Browser mode: the user's own signed-in Chrome, through the connected browser extension. Work in your own tab and act with the user's logins only as the task requires."
	case chromeRequired:
		note = " Browser mode: the user's own signed-in Chrome, which they have not connected yet. When a browser call returns BROWSER_CONNECTION_REQUIRED, run `teamhub browser connect` to post a connection card for them and end your turn; the card result wakes you. Never ask for a token in a message, and never switch to another browser or tool to avoid this."
	}
	for index := range tools {
		if tools[index].Name == "browser_navigate" || tools[index].Name == "browser_tabs" {
			tools[index].Description += note + browserEnvToolNote
		}
		if tools[index].Name == "browser_navigate" {
			tools[index].Description += siteSkillNote
		}
	}
	return attachBrowserEnvToToolSchemas(tools)
}

// siteSkillNote leaves the choice of tools on a site to a Skill written for
// it. Public pages are read with these faster tools from a profile without
// the user's sign-ins, so a site that flags them flags no account of the
// user's; the user's account on a site that blocks automated browsers is
// used through the computer tools, since this browser leaves automation
// traces in their pages.
const siteSkillNote = " When a Skill covers the site, follow its choice of tools, even when it asks for the computer tools instead of these. Pages any visitor can read without signing in, such as listings, search results or public threads, are read with these browser tools on any site, including social networks and marketplaces, while they use the dedicated Agent Chrome profile. The user's signed-in account on a site that watches for automated browsers, and every write for the user there, go through the computer tools, in the Computer's own window of the user's everyday browser, never through these browser tools: they drive the page in a way such sites detect. If a site answers these tools with a captcha, a block page or a sign-in wall, switch to the computer tools for it."

func filterBrowserTools(catalog []tool) []tool {
	var result []tool
	for _, item := range catalog {
		if browserTools[item.Name] {
			result = append(result, item)
		}
	}
	return result
}

func (op *operation) close() error {
	op.closeOnce.Do(func() {
		defer func() { op.mu.Lock(); op.cleanupFinished = true; op.mu.Unlock() }()
		op.mu.Lock()
		op.closing = true
		op.mu.Unlock()
		op.manager.mu.Lock()
		if op.manager.agentChromeOwner == op {
			op.manager.agentChromeOwner = nil
		}
		op.manager.mu.Unlock()
		op.closeCuaOverlay()
		op.manager.clearComputerUseOperation(op)
		op.releaseHumanTakeover()
		if op.pauseGate != nil {
			op.pauseGate.Close()
		}
		if op.openKitchenGate != nil {
			op.openKitchenGate.Close()
		}
		if op.manager != nil && op.manager.openKitchen != nil {
			op.manager.openKitchen.FinishOperation(op)
		}
		if op.outputGuard != nil {
			op.outputGuard.Close()
		}
		if op.secretScrubber != nil {
			op.secretScrubber.Clear()
		}
		op.cancel()
		for _, server := range op.servers {
			_ = server.server.Close()
		}
		op.active.Wait()
		op.preview.close()
		browser := op.browser
		proxyOwnedByPool := false
		if session := op.userChromeSession; session != nil {
			// The session owns browser. One whose close is unconfirmed stays
			// with this task, so cleanup retries reach its original child.
			healthy := op.browserUnknown == nil && !op.userChromeRejected.Load()
			browser = nil
			if err := op.manager.releaseUserChrome(session, healthy); err != nil {
				op.closeErr = errors.Join(op.closeErr, err)
			} else {
				op.browser, op.userChromeSession = nil, nil
			}
		} else if session := op.takeAgentBrowserSession(); session != nil {
			healthy := op.browserUnknown == nil
			browser = nil
			proxyOwnedByPool = true
			if err := op.manager.releaseAgentBrowser(session, healthy); err != nil {
				op.restoreAgentBrowserSessionIfNil(session)
				op.closeErr = errors.Join(op.closeErr, err)
			} else {
				op.browser, op.nativeProxy = nil, nil
			}
		}
		// No call of this task runs any more, so its seat in the everyday
		// Chrome passes on once its Playwright child has stopped. A failing
		// cleanup step unrelated to that Chrome keeps this task for retries
		// but must not keep the owner's Chrome from every later task. A child
		// whose exit is unconfirmed keeps the seat: a second relay must not
		// take its place.
		if op.userChromeSession == nil {
			op.releaseChromeProfile()
		}
		op.closeErr = errors.Join(op.closeErr, op.browserCatalog.close(), browser.close())
		if !proxyOwnedByPool {
			op.closeErr = errors.Join(op.closeErr, op.closeNativeProxy())
		}
		op.cuaMu.Lock()
		cua := op.cua
		op.cuaMu.Unlock()
		cuaDrained := false
		if cua != nil {
			if cuaErr := cua.closeAndPool(); cuaErr != nil {
				op.closeErr = errors.Join(op.closeErr, cuaErr)
			} else {
				cuaDrained = true
				if cua.isPooled() {
					op.cuaMu.Lock()
					if op.cua == cua {
						op.cua = nil
					}
					op.cuaMu.Unlock()
				}
			}
		}
		op.cuaMu.Lock()
		hadLinux := op.linux != nil
		op.cuaMu.Unlock()
		if !hadLinux {
			op.mu.Lock()
			hadLinux = op.linuxUnknown != nil
			op.mu.Unlock()
		}
		linuxErr := op.closeLinux()
		op.closeErr = errors.Join(op.closeErr, linuxErr)
		linuxDrained := hadLinux && linuxErr == nil
		if op.closeErr == nil {
			op.closeErr = op.settleBrowserUnknown()
		} else if op.browserUnknown != nil {
			op.closeErr = errors.Join(op.closeErr, mcpproxy.ErrCleanupUnconfirmed)
		}
		op.mu.Lock()
		unknown := op.unknown
		op.mu.Unlock()
		if unknown && ((!cuaDrained && !linuxDrained) || op.closeErr != nil) {
			op.closeErr = errors.Join(op.closeErr, mcpproxy.ErrCleanupUnconfirmed)
		}
		if op.closeErr == nil {
			op.releaseDirectories()
		} else {
			// Bind can fail before publishing a tool server. Retain that
			// original owner too, without exposing a half-initialized op.
			op.manager.mu.Lock()
			op.manager.operations[op] = true
			op.manager.mu.Unlock()
		}
	})
	return op.closeErr
}

// Call only after every owned tool transport has confirmed cleanup.
func (op *operation) releaseDirectories() {
	_ = os.RemoveAll(op.directory)
	op.releaseSocketsDir()
	op.releaseChromeProfile()
	if op.releaseTransientDir != nil {
		op.releaseTransientDir()
	}
	op.manager.mu.Lock()
	delete(op.manager.operations, op)
	op.manager.mu.Unlock()
}

func (op *operation) releaseSocketsDir() {
	if op.playwrightSocketsDir != "" {
		_ = os.RemoveAll(op.playwrightSocketsDir)
	}
}

func (m *Manager) Close() error {
	if m.takeover != nil {
		m.takeover.revoke()
		_ = m.takeover.server.Close()
	}
	m.mu.Lock()
	ops := make([]*operation, 0, len(m.operations))
	for op := range m.operations {
		ops = append(ops, op)
	}
	m.mu.Unlock()
	var errs []error
	for _, op := range ops {
		errs = append(errs, op.close())
		// Each Operation owns only its stdio proxy; the shared service stops
		// once below, after every proxy closed. Only close op.cua if it was
		// not already returned to the idle pool.
		if op.cua != nil && !op.cua.isPooled() {
			errs = append(errs, op.cua.client.close())
		}
	}
	errs = append(errs, m.closeUserChrome(), m.closeAgentBrowserSessions(), m.closeIdleCua(true), m.closeIdleLinux(true))
	m.closePairingStreams()
	// Stop whichever Cua service this Daemon owns: standalone CuaDriver.app or
	// daemon-hosted embedded `cua-driver`. An external embedding host that
	// supplied an explicit CuaSocket owns and stops its own service.
	if !m.options.CuaEmbedded {
		m.stopCuaGrant()
		errs = append(errs, m.stopCuaService())
	} else if m.options.CuaSocket == "" {
		errs = append(errs, m.stopEmbeddedCuaService(true))
	}
	m.mu.Lock()
	for _, browser := range m.browsers {
		stopErr := browser.close()
		errs = append(errs, stopErr)
		if stopErr == nil {
			for _, op := range ops {
				if op.getNativeBrowser() == browser {
					op.mu.Lock()
					errs = append(errs, op.browserUnknown.finish(true))
					op.mu.Unlock()
				}
			}
		}
	}
	m.mu.Unlock()
	if m.humanTakeoverUnsub != nil {
		m.humanTakeoverUnsub()
		m.humanTakeoverUnsub = nil
	}
	if m.humanTakeover != nil {
		m.humanTakeover.Close()
	}
	if m.openKitchen != nil {
		m.openKitchen.Close()
	}
	if m.cuaPip != nil {
		m.cuaPip.Close()
	}
	m.closeSharedWindowShare()
	closeMacQueryHelper()
	return errors.Join(errs...)
}

var cleanupTimeout = 10 * time.Second

func cleanupContext() (context.Context, context.CancelFunc) {
	return context.WithTimeout(context.Background(), cleanupTimeout)
}

// browserTools comes from the pinned official catalog. Do not grant new tools
// merely because a package adds one in a later release.
var browserTools = map[string]bool{"browser_close": true, "browser_resize": true, "browser_console_messages": true, "browser_handle_dialog": true, "browser_file_upload": true, "browser_fill_form": true, "browser_press_key": true, "browser_type": true, "browser_navigate": true, "browser_navigate_back": true, "browser_network_requests": true, "browser_take_screenshot": true, "browser_snapshot": true, "browser_click": true, "browser_mouse_click_xy": true, "browser_mouse_wheel": true, "browser_drag": true, "browser_hover": true, "browser_select_option": true, "browser_tabs": true, "browser_wait_for": true}

// ended reports whether the Operation has begun to close.
func (op *operation) ended() bool {
	op.mu.Lock()
	defer op.mu.Unlock()
	return op.closing
}

func (m *Manager) resolveUIOutputGuard(spec provider.OperationSpec, identity mcpproxy.OperationIdentity) *toolOutputGuard {
	if op := m.operationForIdentity(identity); op != nil && op.outputGuard != nil {
		return op.outputGuard
	}
	return newToolOutputGuard(spec, "")
}

var (
	guardOperationSpillDir = mcpproxy.OperationSpillDir
	guardWriteSpillFile    = mcpproxy.WriteSpillFile
	guardSpillFileBytes    = mcpproxy.SpillFileBytes
)
