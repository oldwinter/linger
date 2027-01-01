package native

import (
	"bufio"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"slices"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/runtimehistory"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/redact"
	localworkspace "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
)

const (
	antigravityDefaultModel = "antigravity-default"
	antigravityEventBuffer  = acpEventBuffer
	antigravityWriteGuide   = "For workspace files, use write_file or edit_file with a Path relative to the current working directory. Linger resolves it before execution. Do not copy the workspace hash into the path."
)

var (
	errAntigravityWake                  = errors.New("Antigravity woken by user input")
	antigravityHookEndpointFunc         = AntigravitySharedHookEndpoint
	antigravityReadOnlyHookEndpointFunc = AntigravityReadOnlySweepHookEndpoint
	antigravityBeforeWakePrompt         func()
	antigravityOnSteerQueued            func()
)

func (e *AntigravityHookEndpoint) bindTurn(_ *acpTurn, _ string) func() { return func() {} }
func (*AntigravityHookEndpoint) promptGuide() string                    { return antigravityWriteGuide }

func isAntigravityReadOnlySweep(profile Profile, spec RunSpec) bool {
	if spec.PermissionReviewer != nil && spec.PermissionReviewer.PolicyMode() == permission.PolicyModeReadOnlySweep {
		return true
	}
	return permission.PolicyModeFromEnv(profile.Env) == permission.PolicyModeReadOnlySweep
}
func antigravityHookConfig(logger *slog.Logger) (*AntigravityHookEndpoint, []string) {
	ep, err := antigravityHookEndpointFunc()
	if err != nil {
		if logger != nil {
			logger.Warn("antigravity.hook_endpoint_unavailable", "error", err)
		}
		return nil, nil
	}
	return ep, []string{"--add-dir", ep.Dir()}
}

func antigravityReadOnlyHookConfig() (*AntigravityHookEndpoint, []string, error) {
	ep, err := antigravityReadOnlyHookEndpointFunc()
	if err != nil {
		return nil, nil, fmt.Errorf("Antigravity read_only_sweep requires PreToolUse hook endpoint: %w", err)
	}
	if ep == nil {
		return nil, nil, errors.New("Antigravity read_only_sweep requires PreToolUse hook endpoint")
	}
	return ep, []string{"--add-dir", ep.Dir()}, nil
}

func antigravityLaunchArgs(runtimeHome string, hookArgs []string) ([]string, error) {
	clean := cleanAntigravityRuntimeHome(runtimeHome)
	if clean == "" {
		return hookArgs, nil
	}
	if !filepath.IsAbs(clean) {
		return nil, errors.New("Antigravity Runtime home must be absolute")
	}
	args := make([]string, 0, 4+len(hookArgs))
	args = append(args,
		"--gemini-dir", localworkspace.AntigravityGeminiDir(clean),
		"--log-file", localworkspace.AntigravityACPLogPath(clean),
	)
	args = append(args, hookArgs...)
	return args, nil
}

// antigravityQuietWindow is how long a session with no open tool call must
// stay silent before a background continuation counts as finished.
// Antigravity starts the continuation about four seconds after the command
// finishes. Tests lower it.
var antigravityQuietWindow = 15 * time.Second

// antigravityBackgroundLimit bounds that wait, since a production Run has no
// budget and a background command, such as a server, may never finish.
// Tests lower it.
var antigravityBackgroundLimit = 30 * time.Minute

// antigravityBackgroundWallCap is the absolute wall-clock ceiling while
// waiting on background tools (including paused human-approval waits) so an
// orphaned interaction can never hold a turn indefinitely. Tests may lower it.
var antigravityBackgroundWallCap = 24 * time.Hour

// antigravityRuntime manages `agy acp` processes. Residency-capable servers
// park in antigravityResidents for Room-presence pre-starts and cross-turn
// reuse; legacy servers run one-shot per Operation.
type antigravityRuntime struct{ profile Profile }

func newAntigravityRuntime(profile Profile) Runtime { return &antigravityRuntime{profile: profile} }

func antigravityResolveProgram(program string) (string, error) {
	if program == "" {
		program = "agy"
	}
	if filepath.IsAbs(program) {
		return program, nil
	}
	return exec.LookPath(program)
}

func antigravityPromptHash(prompt string) string {
	sum := sha256.Sum256([]byte(prompt))
	return hex.EncodeToString(sum[:])
}

func antigravityWaitingForHumanCheck(spec RunSpec) func() bool {
	if spec.WaitingForHuman == nil && spec.HumanInteraction == nil {
		return nil
	}
	return func() bool {
		if spec.WaitingForHuman != nil && spec.WaitingForHuman() {
			return true
		}
		return spec.HumanInteraction != nil && spec.HumanInteraction.WaitingForHuman()
	}
}

// antigravitySettledRun is a Run that never launched a turn: its events are
// closed and its single Outcome is ready.
func antigravitySettledRun(outcome Outcome) *Run {
	events := make(chan Event)
	close(events)
	outcomes := make(chan Outcome, 1)
	outcomes <- outcome
	close(outcomes)
	return &Run{Events: events, Outcome: outcomes}
}

// prestart launches `agy acp` ahead of a Room-presence Run, checks ACP
// capabilities, warms the backend with session/list without creating any
// conversation, and parks the unbound process for the Context's next Run.
func (r *antigravityRuntime) prestart(ctx context.Context, spec RunSpec, program, key string) (*Run, error) {
	if key == "" || !antigravityResidents.enabled() {
		return nil, fmt.Errorf("%w: Antigravity residency is unavailable", ErrProviderPrepareNotEligible)
	}
	if isAntigravityReadOnlySweep(r.profile, spec) || antigravitySandboxReadOnlySweep(r.profile) {
		return nil, fmt.Errorf("%w: Antigravity read_only_sweep does not prestart residents", ErrProviderPrepareNotEligible)
	}
	fence := captureReleaseFence(r.profile)
	epoch := antigravityResidents.currentEpoch()
	hookEP, hookArgs := antigravityHookConfig(r.profile.Logger)
	if _, err := antigravityLaunchArgs(spec.RuntimeHome, hookArgs); err != nil {
		return nil, err
	}
	hookDir := ""
	if hookEP != nil {
		hookDir = hookEP.Dir()
	}
	mcpShape, _, mcpEligible := residentMCPShape(spec.MCPServers)
	wantShape := antigravityShapeFor(program, r.profile, spec, hookDir, mcpShape, mcpEligible)

	live, fields := antigravityResidents.peek(key, antigravityMismatch(wantShape, spec))
	if live && len(fields) == 0 {
		antigravityResidents.touch(key)
		return antigravitySettledRun(Outcome{Status: statusCompleted, SessionID: spec.ResumeID}), nil
	}
	reason := "spawn"
	if live {
		reason = "incompatible"
	}
	stopped, err := antigravityResidents.stopWhere(reason, func(proc *acpProcess) bool { return proc.res.key == key }, r.profile.Logger)
	for range stopped {
		spec.Readiness.recycled(reason, fields)
	}
	if err != nil {
		return nil, err
	}

	var releaseTemp func() error
	if r.profile.RetainProcessTemp != nil {
		if releaseTemp, err = r.profile.RetainProcessTemp(); err != nil {
			return nil, fmt.Errorf("Antigravity process temp directory could not be retained: %w", err)
		}
	}
	launchEnv, err := prepareAntigravityLaunchEnv(ctx, r.profile, spec, hookDir, hookArgs)
	if err != nil {
		if releaseTemp != nil {
			_ = releaseTemp()
		}
		return nil, err
	}
	releaseAllTemp := chainAntigravityCleanup(launchEnv.cleanup, releaseTemp)
	proc, err := startACP(antigravityInvocation(program, r.profile, launchEnv), spec.Dir, r.profile.Logger, nil, launchEnv.launchArgs...)
	if err != nil {
		if releaseAllTemp != nil {
			_ = releaseAllTemp()
		}
		return nil, err
	}
	proc.runtimeHome = launchEnv.runtimeHome
	proc.res.bindEpoch(epoch)
	proc.res.bindLive(key, r.profile, cleanAntigravityRuntimeHome(spec.RuntimeHome), proc.pid, "antigravity", proc.alive)
	proc.hookEP = hookEP
	proc.storeRoot = launchEnv.storeRoot
	proc.releaseTemp = releaseAllTemp
	spec.Readiness.spawned()

	caps, err := acpInitialize(ctx, proc.conn)
	if err != nil {
		antigravityResidents.retire(proc)
		if hint := proc.sanitizedStderr(); hint != "" {
			return nil, fmt.Errorf("initialize Antigravity pre-start: %w; antigravity stderr: %s", err, hint)
		}
		return nil, fmt.Errorf("initialize Antigravity pre-start: %w", err)
	}
	if !caps.supportsResidency() {
		antigravityResidents.retire(proc)
		return nil, fmt.Errorf("%w: Antigravity ACP server lacks session list or resume support", ErrProviderPrepareNotEligible)
	}
	_, err = acpOpenSession(ctx, proc.conn, r.profile.Env, nil, func() (json.RawMessage, error) {
		return proc.conn.call(ctx, "session/list", map[string]any{"cwd": spec.Dir})
	})
	if err != nil {
		antigravityResidents.retire(proc)
		if acpNeedsAuth(err) {
			return nil, errors.New("Antigravity sign-in is required")
		}
		return nil, fmt.Errorf("warm Antigravity pre-start: %w", err)
	}
	proc.caps = caps
	proc.agyShape = wantShape
	if !antigravityResidents.park(proc, fence, true, r.profile.Logger, spec.Readiness) {
		antigravityResidents.retire(proc)
		return nil, errors.New("Antigravity provider prepare could not park the process")
	}
	return antigravitySettledRun(Outcome{Status: statusCompleted, SessionID: spec.ResumeID, Parked: true}), nil
}

func (r *antigravityRuntime) Start(ctx context.Context, prompt string, spec RunSpec) (*Run, error) {
	if spec.AssignSessionID != "" {
		return nil, errors.New("Antigravity names its own sessions")
	}
	if len(spec.ComputerArgs) > 0 || len(spec.AgentArgs) > 0 {
		return nil, errors.New("Antigravity accepts no custom launch arguments")
	}
	if spec.Dir == "" || !filepath.IsAbs(spec.Dir) {
		return nil, errors.New("Antigravity requires an absolute working directory")
	}
	if spec.PrepareOnly {
		if spec.WarmMCP {
			return nil, errors.New("Antigravity has no MCP prepare")
		}
		program, err := antigravityResolveProgram(r.profile.Program)
		if err != nil {
			return nil, err
		}
		return r.prestart(ctx, spec, program, antigravityResidentKey(r.profile))
	}
	if strings.TrimSpace(prompt) == "" {
		effective, _, applied := applyAntigravityDirectives(prompt, spec.RuntimeDirectives)
		if len(applied) == 0 || strings.TrimSpace(effective) == "" {
			return nil, errors.New("Antigravity requires a non-empty prompt")
		}
	}
	if spec.Model != "" && spec.Model != antigravityDefaultModel && !ValidAntigravityModelID(spec.Model) {
		offeredCount := len(spec.OfferedModels)
		msg := FormatAntigravityModelNotOffered(spec.Model, spec.OfferedModels)
		if r.profile.Logger != nil {
			r.profile.Logger.Warn("antigravity.model.not_offered",
				"provider", "antigravity",
				"requested_model", spec.Model,
				"offered_models_count", offeredCount,
				"failure_code", "model_not_offered",
				"source", "syntax",
			)
		}
		return antigravitySettledRun(Outcome{
			Status:             statusFailed,
			FailureCode:        "model_not_offered",
			Error:              msg,
			PublicDetail:       msg,
			ModelRejected:      true,
			OfferedModelsCount: &offeredCount,
			ExitConfirmed:      true,
		}), nil
	}
	mcpConfig := mcpNamespace(spec.MCPServers)
	directServers, err := acpMCPServers(mcpConfig)
	if err != nil {
		return nil, err
	}
	mcpShape, targets, mcpEligible := residentMCPShape(mcpConfig)
	program, err := antigravityResolveProgram(r.profile.Program)
	if err != nil {
		return nil, err
	}
	key := antigravityResidentKey(r.profile)
	fence := captureReleaseFence(r.profile)
	epoch := antigravityResidents.currentEpoch()
	readOnlySweep := isAntigravityReadOnlySweep(r.profile, spec)
	var hookEP *AntigravityHookEndpoint
	var hookArgs []string
	if readOnlySweep {
		hookEP, hookArgs, err = antigravityReadOnlyHookConfig()
		if err != nil {
			return nil, err
		}
	} else {
		hookEP, hookArgs = antigravityHookConfig(r.profile.Logger)
	}
	if _, err := antigravityLaunchArgs(spec.RuntimeHome, hookArgs); err != nil {
		return nil, err
	}
	hookDir := ""
	if hookEP != nil {
		hookDir = hookEP.Dir()
	}
	wantShape := antigravityShapeFor(program, r.profile, spec, hookDir, mcpShape, mcpEligible)

	canReuse := antigravityCanReuseResident(readOnlySweep, r.profile, key)
	if canReuse {
		proc, adopted, err := antigravityResidents.take(key, antigravityMismatch(wantShape, spec), r.profile.Logger, spec.Readiness)
		if err != nil {
			return nil, err
		}
		if proc != nil {
			proc.res.bindConsumer(r.profile)
			run, stale, err := r.reuse(ctx, proc, prompt, spec, mcpConfig, directServers, targets, mcpEligible, wantShape, fence, adopted)
			if err != nil || !stale {
				return run, err
			}
		}
	}

	if err := antigravityResidents.stopKey(key, r.profile.Logger, spec.Readiness); err != nil {
		return nil, err
	}
	parkEligible := canReuse && mcpEligible
	var front *mcpFront
	servers := directServers
	if parkEligible && len(targets) > 0 {
		if front, err = newMCPFront(); err != nil {
			return nil, fmt.Errorf("Antigravity MCP front could not start: %w", err)
		}
		if err = front.Bind(targets); err != nil {
			front.Close()
			return nil, err
		}
		rewritten, rewriteErr := front.Rewrite(mcpConfig)
		if rewriteErr != nil {
			front.Close()
			return nil, rewriteErr
		}
		if servers, err = acpMCPServers(rewritten); err != nil {
			front.Close()
			return nil, err
		}
	}
	var releaseTemp func() error
	if r.profile.RetainProcessTemp != nil {
		if releaseTemp, err = r.profile.RetainProcessTemp(); err != nil {
			front.Close()
			return nil, fmt.Errorf("Antigravity process temp directory could not be retained: %w", err)
		}
	}
	launchEnv, err := prepareAntigravityLaunchEnv(ctx, r.profile, spec, hookDir, hookArgs)
	if err != nil {
		front.Close()
		if releaseTemp != nil {
			_ = releaseTemp()
		}
		return nil, err
	}
	releaseAllTemp := chainAntigravityCleanup(launchEnv.cleanup, releaseTemp)
	runCtx, cancel := pauseAwareBudgetContext(ctx, spec.Budget, 0, antigravityWaitingForHumanCheck(spec))
	proc, err := startACP(antigravityInvocation(program, r.profile, launchEnv), spec.Dir, r.profile.Logger, nil, launchEnv.launchArgs...)
	if err != nil {
		cancel()
		front.Close()
		if releaseAllTemp != nil {
			_ = releaseAllTemp()
		}
		return nil, err
	}
	proc.runtimeHome = launchEnv.runtimeHome
	proc.res.bindEpoch(epoch)
	proc.res.bindLive(key, r.profile, cleanAntigravityRuntimeHome(spec.RuntimeHome), proc.pid, "antigravity", proc.alive)
	proc.front = front
	proc.hookEP = hookEP
	proc.storeRoot = launchEnv.storeRoot
	proc.releaseTemp = releaseAllTemp
	var parkShape *antigravityShape
	if parkEligible {
		parkShape = wantShape
	}
	turn := newAntigravityTurn(runCtx, cancel, r.profile, spec, proc, false, false, fence, parkShape)
	if err := proc.bind(turn); err != nil {
		cancel()
		antigravityResidents.retire(proc)
		return nil, err
	}
	spec.Readiness.spawned()
	spec.Readiness.session(spec.ResumeID != "")
	go turn.drive(prompt, servers)
	return &Run{Events: turn.events, Outcome: turn.outcome, Steer: turn.steer}, nil
}

// reuse runs a turn on a taken resident process. stale reports that the
// process could not be reused and the caller should fall back to a cold spawn.
func (r *antigravityRuntime) reuse(
	ctx context.Context, proc *acpProcess, prompt string, spec RunSpec,
	mcpConfig json.RawMessage, directServers []any, targets map[string]string, mcpEligible bool,
	wantShape *antigravityShape, fence releaseFence, adopted bool,
) (run *Run, stale bool, err error) {
	retireStale := func() (*Run, bool, error) {
		antigravityResidents.note(proc.res.loggerOr(r.profile.Logger), proc, "recycled", "stale", nil, false)
		spec.Readiness.recycled("stale", nil)
		if !antigravityResidents.retire(proc) {
			return nil, false, errResidentRecycleUnconfirmed
		}
		return nil, true, nil
	}
	if !proc.alive() {
		return retireStale()
	}
	var servers []any
	var parkShape *antigravityShape
	if mcpEligible {
		parkShape = wantShape
	}
	if adopted {
		switch {
		case mcpEligible && len(targets) > 0:
			front, frontErr := newMCPFront()
			if frontErr != nil {
				antigravityResidents.retire(proc)
				return nil, false, fmt.Errorf("Antigravity MCP front could not start: %w", frontErr)
			}
			if bindErr := front.Bind(targets); bindErr != nil {
				front.Close()
				antigravityResidents.retire(proc)
				return nil, false, bindErr
			}
			rewritten, rewriteErr := front.Rewrite(mcpConfig)
			if rewriteErr != nil {
				front.Close()
				antigravityResidents.retire(proc)
				return nil, false, rewriteErr
			}
			servers, err = acpMCPServers(rewritten)
			if err != nil {
				front.Close()
				antigravityResidents.retire(proc)
				return nil, false, err
			}
			proc.front = front
		case mcpEligible:
			servers = []any{}
		default:
			servers = directServers
			parkShape = nil
		}
	} else {
		if len(targets) > 0 {
			if proc.front == nil {
				return retireStale()
			}
			if err := proc.front.Bind(targets); err != nil {
				antigravityResidents.retire(proc)
				return nil, false, err
			}
		}
		servers = nil
	}
	runCtx, cancel := pauseAwareBudgetContext(ctx, spec.Budget, 0, antigravityWaitingForHumanCheck(spec))
	turn := newAntigravityTurn(runCtx, cancel, r.profile, spec, proc, true, adopted, fence, parkShape)
	if err := proc.bind(turn); err != nil {
		cancel()
		if !adopted {
			proc.front.Unbind()
		}
		return retireStale()
	}
	proc.resetStderr()
	go turn.drive(prompt, servers)
	return &Run{Events: turn.events, Outcome: turn.outcome, Steer: turn.steer}, false, nil
}

func newAntigravityTurn(
	runCtx context.Context, cancel context.CancelFunc, profile Profile, spec RunSpec, proc *acpProcess,
	reused, adopted bool, fence releaseFence, parkShape *antigravityShape,
) *antigravityTurn {
	var hookEP *AntigravityHookEndpoint
	if proc != nil {
		hookEP, _ = proc.hookEP.(*AntigravityHookEndpoint)
	}
	return &antigravityTurn{
		profile: profile, spec: spec, proc: proc, runCtx: runCtx, cancel: cancel,
		reused: reused, adopted: adopted, fence: fence, parkShape: parkShape,
		turnID: "antigravity-turn-" + piRandomHex(12),
		hookEP: hookEP,
		events: make(chan Event, antigravityEventBuffer), outcome: make(chan Outcome, 1),
		wakeCh: make(chan struct{}, 1), settleCh: make(chan struct{}), configOptionsCh: make(chan struct{}, 1), done: make(chan struct{}),
		tools: map[string]BackgroundTool{}, daemonTools: map[string]bool{}, calls: map[string]acpUpdate{}, phase: "running",
		requests: newModelRequestClock(GranularityDelta),
	}
}

type antigravitySteer struct {
	text    string
	done    chan error
	claimed bool
	once    sync.Once
}

func (s *antigravitySteer) resolve(err error) {
	s.once.Do(func() { s.done <- err })
}

type antigravityTokens = acpTokens

// recordTurnLink persists the mapping from native Antigravity turn keys
// written at or after this turn's transcript offset to t.turnID.
func (t *acpTurn) recordTurnLink(force bool) {
	t.mu.Lock()
	if !force && t.turnLinked {
		t.mu.Unlock()
		return
	}
	appDataDir := t.appDataDir
	sessionID := t.sessionID
	offset := t.transcriptOffset
	turnID := t.turnID
	t.mu.Unlock()
	if appDataDir == "" || sessionID == "" || turnID == "" || offset < 0 {
		return
	}
	if !force {
		// ACP can stream many chunks between transcript writes.
		size := antigravityTranscriptOffset(appDataDir, sessionID)
		if size < 0 {
			return
		}
		t.mu.Lock()
		if t.turnLinked || t.sessionID != sessionID || t.turnID != turnID || size == t.transcriptSizeChecked {
			t.mu.Unlock()
			return
		}
		t.transcriptSizeChecked = size
		t.mu.Unlock()
	}
	if recorded, err := runtimehistory.RecordAntigravityTurn(appDataDir, sessionID, turnID, offset); err == nil && recorded {
		t.mu.Lock()
		t.turnLinked = true
		t.mu.Unlock()
	}
}

func (p *acpProcess) noteTranscriptPath(req AntigravityHookRequest) {
	if p == nil || req.TranscriptPath == "" {
		return
	}
	p.mu.Lock()
	if p.sessionID == "" || p.sessionID == req.ConversationID {
		p.transcriptPath = req.TranscriptPath
	}
	p.mu.Unlock()
}

// antigravityTurn is the one prompt of an Operation.
type antigravityTurn struct {
	profile    Profile
	spec       RunSpec
	proc       *acpProcess
	runCtx     context.Context
	cancel     context.CancelFunc
	reused     bool
	adopted    bool
	compaction bool
	fence      releaseFence
	parkShape  *antigravityShape
	turnID     string
	hookEP     *AntigravityHookEndpoint
	earlyExit  bool

	events          chan Event
	outcome         chan Outcome
	wakeCh          chan struct{}
	settleCh        chan struct{}
	settleOnce      sync.Once
	configOptionsCh chan struct{}
	done            chan struct{}
	emitMu          sync.RWMutex
	eventsClosed    bool
	requests        *modelRequestClock

	mu sync.Mutex
	// prompting is set once session/prompt is sent; updates before it are
	// the history session/load replays and belong to earlier turns.
	prompting bool
	// replayedPrompts counts the user prompts session/load replayed.
	replayedPrompts int
	// background is set when the turn enters background wait so the process is
	// never parked with a background continuation in flight.
	background bool
	// fullyIdle is set when the runtime's Stop hook reports fullyIdle=true, so
	// unclosed ACP tool records do not force a 30-minute background wait.
	fullyIdle bool
	// backgroundSettled is set when a background wait is settled early (either
	// daemon-only tools or a confirmed final Room reply with shell-only open
	// commands).
	backgroundSettled bool
	// backgroundReplyChecked suppresses duplicate read-only StopHook queries
	// between Stop(fullyIdle=false) and end_turn when no tool activity changed.
	backgroundReplyChecked bool
	// sawActivity records whether the prompted turn observed any reasoning,
	// tool call, or plan. Antigravity surfaces some upstream refusals as a
	// plain agent_message_chunk followed by end_turn with no usage or activity.
	sawActivity           bool
	stopHookBlocked       bool
	goalActive            bool
	appliedDirectives     []string
	availableCommands     []RuntimeCommand
	phase                 string
	ended                 bool
	wokenByUser           bool
	steers                []*antigravitySteer
	unregisterHook        func()
	sessionID             string
	appDataDir            string
	transcriptOffset      int64
	transcriptSizeChecked int64
	turnLinked            bool
	preTokens             *int64
	promptToolCalls       int
	promptUsedTokens      *int64
	promptUsedObservedAt  time.Time
	promptFirstItemAt     time.Time
	latestContextSize     int64
	textID                string
	output                strings.Builder
	postToolOutput        strings.Builder
	lastMessageChunk      string
	tools                 map[string]BackgroundTool
	// daemonTools marks open ACP tool calls explicitly started with
	// IsDaemon=true; they still stream progress/output but never hold the turn
	// in waiting_background.
	daemonTools map[string]bool
	calls       map[string]acpUpdate
	// Last progress per started call. Keep the IDs through the turn so a repeated
	// start cannot reopen a finished activity.
	publishedTools map[string]string
	transcript     acpTranscriptBuffer
	// lastUpdate is when the prompted session last reported anything.
	lastUpdate             time.Time
	configOptions          []acpConfigOption
	configOptionsSessionID string
}

func (t *antigravityTurn) transcriptSnapshot() []permission.TranscriptEntry {
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.transcript.snapshot()
}

func (t *antigravityTurn) rememberCall(update acpUpdate) {
	t.mu.Lock()
	defer t.mu.Unlock()
	if _, terminal := antigravityTerminalStatus(update.Status); terminal || update.ToolCallID == "" {
		delete(t.calls, update.ToolCallID)
		return
	}
	if t.calls == nil {
		t.calls = make(map[string]acpUpdate)
	}
	t.calls[update.ToolCallID] = t.calls[update.ToolCallID].merge(update)
}

func (t *antigravityTurn) reportedCalls() map[string]acpUpdate {
	t.mu.Lock()
	defer t.mu.Unlock()
	if len(t.calls) == 0 {
		return nil
	}
	out := make(map[string]acpUpdate, len(t.calls))
	for id, call := range t.calls {
		out[id] = call
	}
	return out
}

func (t *antigravityTurn) unregister() {
	t.mu.Lock()
	unreg := t.unregisterHook
	t.unregisterHook = nil
	t.mu.Unlock()
	if unreg != nil {
		unreg()
	}
}

func (t *antigravityTurn) triggerWake() {
	select {
	case t.wakeCh <- struct{}{}:
	default:
	}
}

func (t *antigravityTurn) triggerSettle() {
	t.settleOnce.Do(func() {
		close(t.settleCh)
	})
}

func (t *antigravityTurn) takeSteersLocked() []*antigravitySteer {
	if len(t.steers) == 0 {
		return nil
	}
	steers := t.steers
	for _, s := range steers {
		s.claimed = true
	}
	t.steers = nil
	return steers
}

func (t *antigravityTurn) rejectSteersLocked() {
	actual := ""
	for _, s := range t.steers {
		s.resolve(&SteerError{
			Effect:         "definitely_not_applied",
			Reason:         "no_active_turn",
			ExpectedTurnID: t.turnID,
			ActualTurnID:   actual,
			Message:        "Antigravity turn ended before applying the steered input",
		})
	}
	t.steers = nil
}

func (t *antigravityTurn) waitingToolsLocked() []BackgroundTool {
	if len(t.tools) == 0 {
		return nil
	}
	tools := make([]BackgroundTool, 0, len(t.tools))
	for id, tool := range t.tools {
		if t.daemonTools[id] {
			continue
		}
		tools = append(tools, tool)
	}
	if len(tools) == 0 {
		return nil
	}
	sort.Slice(tools, func(i, j int) bool {
		if !tools[i].StartedAt.Equal(tools[j].StartedAt) {
			return tools[i].StartedAt.Before(tools[j].StartedAt)
		}
		return tools[i].CallID < tools[j].CallID
	})
	return tools
}

func (t *antigravityTurn) hasWaitingToolsLocked() bool {
	for id := range t.tools {
		if !t.daemonTools[id] {
			return true
		}
	}
	return false
}

func (t *antigravityTurn) checkBackgroundReplyConfirmed(ctx context.Context, stopHook StopHookFunc) bool {
	if stopHook == nil || ctx.Err() != nil {
		return false
	}
	decision := stopHook(ctx, StopHookRequest{
		Runtime:        "antigravity",
		BackgroundWait: true,
	})
	return decision.ReplyConfirmed
}

func (t *antigravityTurn) emit(event Event) {
	if t.compaction {
		return
	}
	t.emitMu.RLock()
	defer t.emitMu.RUnlock()
	if t.eventsClosed || t.runCtx.Err() != nil {
		return
	}
	select {
	case t.events <- event:
	case <-t.runCtx.Done():
	}
}

func (t *antigravityTurn) finish(outcome Outcome) {
	t.mu.Lock()
	t.ended = true
	t.rejectSteersLocked()
	t.mu.Unlock()
	t.unregister()
	close(t.done)
	t.cancel()
	t.emitMu.Lock()
	t.eventsClosed = true
	close(t.events)
	t.emitMu.Unlock()
	t.outcome <- outcome
	close(t.outcome)
}

func (t *antigravityTurn) steer(ctx context.Context, request SteerRequest) (SteerAck, error) {
	if err := ctx.Err(); err != nil {
		return SteerAck{}, err
	}
	t.mu.Lock()
	if t.ended || t.backgroundSettled || t.runCtx.Err() != nil || request.ExpectedTurnID != t.turnID {
		ended := t.ended || t.backgroundSettled
		actual := t.turnID
		if ended {
			actual = ""
		}
		t.mu.Unlock()
		reason := "no_active_turn"
		if !ended && request.ExpectedTurnID != actual {
			reason = "target_mismatch"
		}
		return SteerAck{}, &SteerError{
			Effect:         "definitely_not_applied",
			Reason:         reason,
			ExpectedTurnID: request.ExpectedTurnID,
			ActualTurnID:   actual,
			Message:        "Antigravity has no matching active turn",
		}
	}
	steer := &antigravitySteer{text: request.Input, done: make(chan error, 1)}
	t.steers = append(t.steers, steer)
	wake := t.phase == "waiting_background"
	t.mu.Unlock()
	if fn := antigravityOnSteerQueued; fn != nil {
		fn()
	}
	if fn := acpOnSteerQueued; fn != nil {
		fn()
	}
	if wake {
		t.triggerWake()
	}
	select {
	case err := <-steer.done:
		if err != nil {
			return SteerAck{}, err
		}
		return SteerAck{TurnID: t.turnID}, nil
	case <-t.done:
		select {
		case err := <-steer.done:
			if err != nil {
				return SteerAck{}, err
			}
			return SteerAck{TurnID: t.turnID}, nil
		default:
		}
		return SteerAck{}, &SteerError{
			Effect:         "definitely_not_applied",
			Reason:         "no_active_turn",
			ExpectedTurnID: request.ExpectedTurnID,
			ActualTurnID:   "",
			Message:        "Antigravity turn ended before applying the steered input",
		}
	case <-ctx.Done():
		t.mu.Lock()
		withdrawn := false
		if !steer.claimed {
			if idx := slices.Index(t.steers, steer); idx >= 0 {
				t.steers = slices.Delete(t.steers, idx, idx+1)
				withdrawn = true
			}
		}
		t.mu.Unlock()
		if withdrawn {
			return SteerAck{}, &SteerError{
				Effect:         "definitely_not_applied",
				Reason:         "no_active_turn",
				ExpectedTurnID: request.ExpectedTurnID,
				ActualTurnID:   t.turnID,
				Message:        "Antigravity steer request was cancelled before delivery",
			}
		}
		select {
		case err := <-steer.done:
			if err != nil {
				return SteerAck{}, err
			}
			return SteerAck{TurnID: t.turnID}, nil
		case <-t.done:
			select {
			case err := <-steer.done:
				if err != nil {
					return SteerAck{}, err
				}
				return SteerAck{TurnID: t.turnID}, nil
			default:
			}
			return SteerAck{}, &SteerError{
				Effect:         "uncertain",
				Reason:         "transport",
				ExpectedTurnID: request.ExpectedTurnID,
				ActualTurnID:   "",
				Message:        "Antigravity steer delivery could not be confirmed",
			}
		}
	}
}

var antigravityFileTools = []string{"write_file", "write_to_file", "edit_file", "replace_file_content", "multi_replace_file_content"}
var antigravityPathKeys = []string{"Path", "TargetFile", "AbsolutePath", "path", "file_path"}

// The process identifies the active turn, not the child's working directory.
// Older CLIs lack a root ID, which the endpoint fills from the active registration.
func (req AntigravityHookRequest) fileDir(runDir string) string {
	if req.RootConversationID == "" || req.RootConversationID == req.ConversationID {
		return runDir
	}
	if len(req.WorkspacePaths) == 0 || permission.OtherContextView(runDir, req.CWD) {
		return ""
	}
	return permission.ResolveWorkspaceDir(req.WorkspacePaths[0], req.CWD)
}

func (t *antigravityTurn) filePathHook(tool string, args map[string]any, dir string, acp *acpUpdate) AntigravityHookResponse {
	tool = strings.ToLower(strings.TrimSpace(tool))
	source := "hook"
	keys := antigravityPathKeys
	if acp != nil {
		source = "acp"
		kind := strings.ToLower(strings.TrimSpace(acp.Kind))
		// An MCP tool edits or deletes its server's own objects, not local files.
		_, mcp := activityForMCPToolName(tool)
		if mcp || !slices.Contains(antigravityFileTools, tool) && !slices.Contains([]string{"edit", "delete", "move"}, kind) {
			return AntigravityHookResponse{}
		}
		if kind == "move" {
			keys = slices.Concat(keys, []string{"Destination", "DestinationPath", "NewPath", "to", "destination", "destination_path", "new_path"})
		}
	}
	deny := func(reason string) AntigravityHookResponse {
		if logger := t.profile.Logger; logger != nil {
			if acp != nil {
				// Arbitrary input keys can themselves contain paths or user data.
				logger = logger.With("input_key_count", len(args), "has_locations", len(acp.Locations) != 0)
			}
			logger.Warn("antigravity.file_path_denied", "source", source, "tool_name", tool, "reason", reason)
		}
		message := "Invalid file path. Use a path relative to the current workspace: " + dir + ". Use an absolute path for external files."
		if dir == "" {
			message = "Cannot verify the working directory. Retry with an absolute path in your own workspace."
		}
		return AntigravityHookResponse{Decision: "deny", Reason: message}
	}
	// Validate every target before returning any overwrite. ACP can only reject.
	var overwrite map[string]string
	found := false
	check := func(key, target string) string {
		found = true
		if target == "" || strings.TrimLeftFunc(target, unicode.IsSpace) != target {
			return "invalid_path"
		}
		if !filepath.IsAbs(target) {
			if dir == "" {
				return "unknown_working_directory"
			}
			if !filepath.IsLocal(target) {
				return "nonlocal_path"
			}
			// Preserve the original parent components for both path checks.
			target = strings.TrimSuffix(dir, string(filepath.Separator)) + string(filepath.Separator) + target
			if acp == nil {
				if overwrite == nil {
					overwrite = make(map[string]string)
				}
				overwrite[key] = filepath.Clean(target)
			}
		}
		if permission.OtherContextView(t.spec.Dir, target) {
			return "outside_context_workspace"
		}
		return ""
	}
	for _, key := range keys {
		if args[key] == nil {
			continue
		}
		path, _ := args[key].(string)
		if reason := check(key, path); reason != "" {
			return deny(reason)
		}
	}
	if acp != nil {
		for _, location := range acp.Locations {
			if reason := check("", location.Path); reason != "" {
				return deny(reason)
			}
		}
	}
	if !found {
		return deny("missing_path")
	}
	return AntigravityHookResponse{Decision: "allow", Overwrite: overwrite}
}

func (t *antigravityTurn) onHook(hookCtx context.Context, req AntigravityHookRequest) AntigravityHookResponse {
	t.proc.noteTranscriptPath(req)
	switch req.HookEventName {
	case "PreInvocation":
		if t.compaction {
			return AntigravityHookResponse{}
		}
		t.mu.Lock()
		if t.ended || t.runCtx.Err() != nil {
			t.mu.Unlock()
			return AntigravityHookResponse{}
		}
		emitResumed := false
		trigger := "background_continuation"
		t.fullyIdle = false
		t.backgroundReplyChecked = false
		if t.phase == "waiting_background" {
			t.phase = "running"
			if t.wokenByUser {
				trigger = "user_input"
				t.wokenByUser = false
			}
			emitResumed = true
		} else if t.wokenByUser {
			t.wokenByUser = false
		}
		steers := t.takeSteersLocked()
		t.mu.Unlock()
		if emitResumed {
			if t.profile.Logger != nil {
				t.profile.Logger.Info("antigravity.hook.background_resumed", "session_id", req.ConversationID, "trigger", trigger)
			}
			t.emit(Event{
				Kind:              EventBackgroundResumed,
				ObservedAt:        time.Now(),
				BackgroundTrigger: trigger,
			})
		}
		if len(steers) == 0 {
			return AntigravityHookResponse{}
		}
		if t.profile.Logger != nil {
			t.profile.Logger.Info("antigravity.hook.steer_injected", "session_id", req.ConversationID, "invocation_num", req.InvocationNum, "count", len(steers))
		}
		steps := make([]AntigravityInjectStep, 0, len(steers))
		for _, s := range steers {
			steps = append(steps, AntigravityInjectStep{UserMessage: s.text})
			s.resolve(nil)
		}
		return AntigravityHookResponse{InjectSteps: steps}

	case "PreToolUse":
		return t.evaluatePreToolUse(req)

	case "Stop":
		if t.compaction {
			return AntigravityHookResponse{}
		}
		stopCtx, stopCancel := context.WithCancel(hookCtx)
		defer stopCancel()
		stopWatcher := context.AfterFunc(t.runCtx, stopCancel)
		defer stopWatcher()
		// Drain ACP stdout notifications written before this out-of-band HTTP
		// hook so tool state and text message boundaries reflect prior frames.
		t.proc.drainStdout(stopCtx)
		cleanStop := (req.TerminationReason == "" || req.TerminationReason == "NO_TOOL_CALL") &&
			strings.TrimSpace(req.Error) == ""
		daemonOnly := false
		if req.FullyIdle != nil && !*req.FullyIdle {
			t.mu.Lock()
			if t.ended || t.runCtx.Err() != nil {
				t.mu.Unlock()
				return AntigravityHookResponse{}
			}
			tools := t.waitingToolsLocked()
			hasAnyOpenTools := len(t.tools) > 0
			hasSteers := len(t.steers) > 0
			stopHook := t.spec.StopHook
			alreadySettled := t.backgroundSettled
			checkReply := cleanStop && !alreadySettled && !t.backgroundReplyChecked && len(tools) > 0 && !hasSteers && stopHook != nil && allShellBackgroundTools(tools)
			if checkReply {
				t.backgroundReplyChecked = true
			}
			daemonOnly = cleanStop && !hasSteers && !alreadySettled && len(tools) == 0 && hasAnyOpenTools
			t.mu.Unlock()

			if !daemonOnly {
				replyConfirmed := false
				if checkReply {
					replyConfirmed = t.checkBackgroundReplyConfirmed(stopCtx, stopHook)
				}
				t.mu.Lock()
				if t.ended || t.runCtx.Err() != nil {
					t.mu.Unlock()
					return AntigravityHookResponse{}
				}
				tools = t.waitingToolsLocked()
				hasAnyOpenTools = len(t.tools) > 0
				hasSteers = len(t.steers) > 0
				if replyConfirmed && !hasSteers && allShellBackgroundTools(tools) {
					t.background = true
					t.backgroundSettled = true
					toolCount := len(tools)
					t.mu.Unlock()
					if t.profile.Logger != nil {
						t.profile.Logger.Info("antigravity.hook.background_wait_settled",
							"session_id", req.ConversationID, "reason", "reply_confirmed", "tool_count", toolCount)
					}
					t.triggerSettle()
					return AntigravityHookResponse{}
				}
				emitWaiting := false
				if len(tools) > 0 {
					if hasSteers {
						// Wake immediately rather than advertising background idle wait when
						// a steer is already waiting.
					} else if t.phase != "waiting_background" {
						t.phase = "waiting_background"
						t.background = true
						emitWaiting = true
					}
				}
				t.mu.Unlock()
				if hasAnyOpenTools && hasSteers {
					t.triggerWake()
				} else if emitWaiting {
					if t.profile.Logger != nil {
						t.profile.Logger.Info("antigravity.hook.background_waiting", "session_id", req.ConversationID, "tool_count", len(tools))
					}
					t.emit(Event{
						Kind:            EventBackgroundWaiting,
						ObservedAt:      time.Now(),
						BackgroundTools: tools,
					})
				}
				return AntigravityHookResponse{}
			}
		}
		t.mu.Lock()
		if req.FullyIdle != nil && *req.FullyIdle {
			t.fullyIdle = true
		}
		eligible := cleanStop && t.spec.StopHook != nil && !t.ended && t.runCtx.Err() == nil && (!t.hasWaitingToolsLocked() || t.fullyIdle) && len(t.steers) == 0
		goalActive := t.goalActive
		alreadyBlocked := t.stopHookBlocked
		stopHookActive := antigravityStopHookActive(req, goalActive, alreadyBlocked)
		stopHook := t.spec.StopHook
		t.mu.Unlock()
		if eligible {
			decision := stopHook(stopCtx, StopHookRequest{
				Runtime:        "antigravity",
				StopHookActive: stopHookActive,
			})
			if decision.Action == "block" && (!goalActive || !alreadyBlocked) {
				reason := strings.TrimSpace(decision.Reason)
				if reason != "" {
					t.proc.drainStdout(stopCtx)
					t.mu.Lock()
					if t.ended || t.runCtx.Err() != nil || (t.goalActive && t.stopHookBlocked) {
						t.mu.Unlock()
						return AntigravityHookResponse{}
					}
					t.fullyIdle = false
					t.backgroundReplyChecked = false
					t.stopHookBlocked = true
					t.textID = ""
					t.mu.Unlock()
					if t.profile.Logger != nil {
						t.profile.Logger.Info("antigravity.hook.stop_blocked",
							"session_id", req.ConversationID,
							"execution_num", req.ExecutionNum,
							"goal_active", goalActive,
							"stop_hook_active", stopHookActive,
						)
					}
					return AntigravityHookResponse{Decision: "continue", Reason: reason}
				}
			}
		}
		if daemonOnly {
			t.mu.Lock()
			if !t.ended && t.runCtx.Err() == nil && !t.backgroundSettled && len(t.tools) > 0 {
				if len(t.steers) > 0 {
					t.mu.Unlock()
					t.triggerWake()
					return AntigravityHookResponse{}
				}
				if !t.hasWaitingToolsLocked() {
					t.background = true
					t.backgroundSettled = true
					t.mu.Unlock()
					if t.profile.Logger != nil {
						t.profile.Logger.Info("antigravity.hook.background_wait_settled",
							"session_id", req.ConversationID, "reason", "daemon_tools_only")
					}
					t.triggerSettle()
					return AntigravityHookResponse{}
				}
			}
			t.mu.Unlock()
		}
		return AntigravityHookResponse{}
	}
	return AntigravityHookResponse{}
}

func (t *antigravityTurn) evaluatePreToolUse(req AntigravityHookRequest) AntigravityHookResponse {
	if t.compaction {
		return AntigravityHookResponse{Decision: "deny", Reason: "Tools are disabled during compaction."}
	}
	if isAntigravityReadOnlySweep(t.profile, t.spec) {
		return t.evaluateReadOnlySweepPreToolUse(req)
	}
	if req.fileChange() {
		return t.filePathHook(req.ToolCall.Name, req.ToolCall.Args, req.fileDir(t.spec.Dir), nil)
	}
	if t.spec.ShellTextHook != "" && runtime.GOOS != "windows" && req.ToolCall != nil {
		toolName := strings.ToLower(strings.TrimSpace(req.ToolCall.Name))
		if toolName == "" || toolName == "run_command" {
			cmd, _ := req.ToolCall.Args["CommandLine"].(string)
			if cmd == "" {
				cmd, _ = req.ToolCall.Args["command"].(string)
			}
			if cmd != "" && permission.ShellTextRewritten(cmd) {
				if t.profile.Logger != nil {
					t.profile.Logger.Info("antigravity.hook.shell_text_denied", "session_id", req.ConversationID, "tool_name", req.ToolCall.Name)
				}
				return AntigravityHookResponse{Decision: "deny", Reason: permission.ShellTextMessage}
			}
		}
	}
	return AntigravityHookResponse{Decision: "allow"}
}

// onChildHook handles lifecycle callbacks emitted by child/subagent
// conversations spawned inside this turn's `agy acp` process. Tool calls still
// enforce the parent turn's PreToolUse policy, while PreInvocation and Stop do
// not consume the parent turn's steers, phase transitions, or StopHook.
func (t *antigravityTurn) onChildHook(_ context.Context, req AntigravityHookRequest) AntigravityHookResponse {
	if req.HookEventName == "PreToolUse" {
		return t.evaluatePreToolUse(req)
	}
	return AntigravityHookResponse{}
}

func (t *antigravityTurn) logSessionEvent(level slog.Level, msg string, attrs ...any) {
	if t.profile.Logger != nil {
		t.profile.Logger.Log(context.Background(), level, msg, attrs...)
	}
	if def := slog.Default(); def != nil && def != t.profile.Logger {
		def.Log(context.Background(), level, msg, attrs...)
	}
}

func (t *antigravityTurn) park(outcome Outcome) bool {
	p := t.proc
	t.mu.Lock()
	clean := !t.background && len(t.tools) == 0 && t.sessionID != ""
	t.mu.Unlock()
	if outcome.Status != statusCompleted || t.runCtx.Err() != nil || !clean ||
		p.agyShape == nil || !p.caps.supportsResidency() || !p.alive() ||
		!antigravityResidents.enabled() {
		return false
	}
	p.mu.Lock()
	if t.runCtx.Err() != nil || p.res.isStopping() || p.turn != t {
		p.mu.Unlock()
		return false
	}
	p.turn = nil
	p.mu.Unlock()
	p.front.Unbind()
	if !antigravityResidents.park(p, t.fence, false, t.profile.Logger, t.spec.Readiness) {
		return false
	}
	t.finish(outcome)
	return true
}

func (t *antigravityTurn) drive(prompt string, servers []any) {
	outcome := t.exchange(prompt, servers)
	outcome.AntigravityAPIKey = t.proc.conn.apiKeySelected.Load()
	if status := interruptedStatus(t.runCtx); status != "" && outcome.Status != statusCompleted {
		outcome.Status, outcome.FailureCode, outcome.Diagnostics = status, "", RuntimeFailureDiagnostics{}
		if outcome.Error == "" {
			outcome.Error = "Antigravity turn was " + status
		}
		if outcome.PublicDetail == "" {
			outcome.PublicDetail = outcome.Error
		}
	}
	t.mu.Lock()
	outcome.SessionID = t.sessionID
	t.mu.Unlock()
	if t.park(outcome) {
		return
	}
	t.proc.unbind(t)
	exitedBeforeStop := !t.proc.alive() || t.earlyExit
	confirmed := t.proc.stop()
	outcome.ExitConfirmed = confirmed
	outcome.ExitUnconfirmed = !confirmed
	if confirmed {
		antigravityResidents.forget(t.proc)
	} else {
		antigravityResidents.hold(t.proc)
	}
	applyAntigravityExitDiagnostics(&outcome, t.proc, exitedBeforeStop, t.earlyExit)
	t.finish(outcome)
}

// exchange opens or updates the session, applies model and thinking options,
// and runs the prompt to its stop reason.
func (t *antigravityTurn) exchange(prompt string, servers []any) Outcome {
	started := time.Now()
	conn, spec := t.proc.conn, t.spec
	// Give a restored Google sign-in a chance before checking a previously
	// selected key. On a challenge, avoid reauthenticating a cooling key.
	var deferKey func() bool
	if spec.AntigravityKeyExpected && spec.AntigravityQuotaBlocked != nil {
		deferKey = func() bool { return spec.AntigravityQuotaBlocked(true) }
	}
	// Only a managed PreToolUse hook can resolve relative paths for agy.
	if t.hookEP != nil {
		if spec.SystemPrompt != "" {
			spec.SystemPrompt += "\n\n"
		}
		spec.SystemPrompt += antigravityWriteGuide
	}
	failed := func(code, message string) Outcome {
		return Outcome{Status: statusFailed, FailureCode: code, Error: message, PublicDetail: message, ElapsedMs: time.Since(started).Milliseconds()}
	}
	quotaBlocked := func() bool {
		return spec.AntigravityQuotaBlocked != nil && spec.AntigravityQuotaBlocked(conn.apiKeySelected.Load())
	}
	failedWithErr := func(fallbackPublic, internalMessage string, err error) Outcome {
		code, diag := acpErrorFailure(err)
		return Outcome{
			Status:       statusFailed,
			FailureCode:  code,
			Error:        internalMessage,
			PublicDetail: acpPublicErrorMessage(fallbackPublic, err),
			Diagnostics:  diag,
			ElapsedMs:    time.Since(started).Milliseconds(),
		}
	}
	buildSessionParams := func(mcpServers []any, resumeID string) map[string]any {
		if mcpServers == nil {
			mcpServers = []any{}
		}
		params := map[string]any{"cwd": spec.Dir, "mcpServers": mcpServers}
		if spec.SystemPrompt != "" {
			params["_meta"] = map[string]any{"antigravity": map[string]any{"systemPrompt": map[string]any{"append": spec.SystemPrompt}}}
		}
		if resumeID != "" {
			params["sessionId"] = resumeID
		}
		return params
	}
	openNewSession := func(mcpServers []any, staleID, staleReason string) (acpSession, *Outcome) {
		raw, err := acpOpenSession(t.runCtx, conn, t.profile.Env, deferKey, func() (json.RawMessage, error) {
			return conn.call(t.runCtx, "session/new", buildSessionParams(mcpServers, ""))
		})
		if acpNeedsAuth(err) {
			out := failed("authentication_required", "Antigravity sign-in is required")
			return acpSession{}, &out
		}
		if err != nil {
			fallback := "Antigravity could not start a new session"
			if staleID != "" {
				fallback = "Antigravity could not start a new session after the previous session expired"
			}
			out := failedWithErr(fallback, "Antigravity session/new failed: "+err.Error(), err)
			return acpSession{}, &out
		}
		var session acpSession
		if json.Unmarshal(raw, &session) != nil || session.SessionID == "" {
			out := failed("", "Antigravity session/new returned no session")
			return acpSession{}, &out
		}
		if staleID != "" {
			t.logSessionEvent(slog.LevelWarn, "antigravity.session.dropped_stale_created_new",
				"provider", "antigravity",
				"stale_session_id", staleID,
				"new_session_id", session.SessionID,
				"reason", "session_not_found",
				"cause", staleReason,
				"detail", "dropped stale session -> created new",
			)
		}
		return session, nil
	}
	// Wait until session/resume, session/load, or stale-session fallback
	// session/new settles the authoritative sessionID before emitting
	// run.started so scheduler_yield and session checkpoints always record the
	// active replacement session ID instead of a deleted ResumeID.
	resumed := spec.ResumeID != ""

	var sessionID string
	if !t.reused || t.adopted {
		var caps acpCapabilities
		if !t.reused {
			var err error
			if caps, err = acpInitialize(t.runCtx, conn); err != nil {
				return t.initializeFailed(started, err)
			}
			t.proc.caps = caps
			if caps.supportsResidency() && t.parkShape != nil {
				t.proc.agyShape = t.parkShape
			}
		} else {
			caps = t.proc.caps
			spec.Readiness.session(resumed)
		}
		var session acpSession
		if !resumed {
			var failOut *Outcome
			session, failOut = openNewSession(servers, "", "")
			if failOut != nil {
				return *failOut
			}
		} else {
			method := "session/load"
			if caps.SessionResume {
				method = "session/resume"
			}
			params := buildSessionParams(servers, spec.ResumeID)
			raw, err := acpOpenSession(t.runCtx, conn, t.profile.Env, deferKey, func() (json.RawMessage, error) {
				return conn.call(t.runCtx, method, params)
			})
			if acpNeedsAuth(err) {
				return failed("authentication_required", "Antigravity sign-in is required")
			}
			staleReason := ""
			if method == "session/resume" && acpIsSessionNotFound(err) {
				// Follow ACP's recovery hint ("retry, or load it with session/load")
				// once before discarding the session so stored history survives a
				// cold session/resume read error after restart.
				t.mu.Lock()
				t.replayedPrompts = 0
				t.mu.Unlock()
				loadRaw, loadErr := acpOpenSession(t.runCtx, conn, t.profile.Env, deferKey, func() (json.RawMessage, error) {
					return conn.call(t.runCtx, "session/load", buildSessionParams(servers, spec.ResumeID))
				})
				if acpNeedsAuth(loadErr) {
					return failed("authentication_required", "Antigravity sign-in is required")
				}
				switch {
				case loadErr == nil:
					t.mu.Lock()
					replayed := t.replayedPrompts
					t.mu.Unlock()
					if replayed > 0 {
						raw = loadRaw
						t.logSessionEvent(slog.LevelInfo, "antigravity.session.recovered_via_load",
							"provider", "antigravity",
							"session_id", spec.ResumeID,
							"replayed_prompts", replayed,
						)
					} else {
						staleReason = "session_load_empty_replay"
					}
				case acpIsSessionNotFound(loadErr):
					staleReason = "session_resume_and_load_not_found"
				default:
					return failedWithErr("Antigravity could not load the previous session", "Antigravity session/load failed: "+loadErr.Error(), loadErr)
				}
			} else if err != nil {
				if acpIsSessionNotFound(err) {
					staleReason = method + "_not_found"
				} else {
					return failedWithErr("Antigravity could not resume the previous session", "Antigravity "+method+" failed: "+err.Error(), err)
				}
			} else if method == "session/load" {
				t.mu.Lock()
				replayed := t.replayedPrompts
				t.mu.Unlock()
				// session/load accepts an id Antigravity never stored and only the
				// prompt fails. A stored session holds at least the prompt of the
				// turn that made it, so a load that replays no prompt found no
				// session.
				if replayed == 0 {
					staleReason = "session_load_empty_replay"
				}
			}
			if staleReason != "" {
				var failOut *Outcome
				session, failOut = openNewSession(servers, spec.ResumeID, staleReason)
				if failOut != nil {
					return *failOut
				}
			} else if json.Unmarshal(raw, &session) != nil || session.SessionID == "" {
				session.SessionID = spec.ResumeID
			}
		}
		sessionID = session.SessionID
		if quotaBlocked() {
			return failed("rate_limited", "Antigravity cooldown is active")
		}
		if t.adopted {
			t.proc.agyShape = t.parkShape
		}
		offeredModels, offeredPairs, defaultModel, effort := t.initialSessionOptions(session)
		t.mu.Lock()
		t.sessionID = sessionID
		t.mu.Unlock()
		t.proc.mu.Lock()
		t.proc.sessionID = sessionID
		t.proc.sessionMCPServers = slices.Clone(servers)
		t.proc.systemPromptHash = antigravityPromptHash(spec.SystemPrompt)
		t.proc.defaultModel = defaultModel
		t.proc.defaultEffort = effort.current
		t.proc.offeredModels = slices.Clone(offeredModels)
		t.proc.offeredModelPairs = slices.Clone(offeredPairs)
		t.proc.effort = effort
		t.proc.appliedModel = defaultModel
		t.proc.explicitModelSet = false
		t.proc.explicitEffortSet = false
		t.proc.mu.Unlock()

		if spec.Model != "" && spec.Model != antigravityDefaultModel && spec.Model != defaultModel {
			options, _, failOut := t.configureModelOption(started, sessionID, spec.Model, true, offeredModels, offeredPairs, defaultModel)
			if failOut != nil {
				return *failOut
			}
			effort = effort.refreshed(options)
			t.proc.mu.Lock()
			t.proc.appliedModel = spec.Model
			t.proc.explicitModelSet = true
			t.proc.effort = effort
			t.proc.mu.Unlock()
		}
		if spec.Effort != "" && spec.Effort != effort.current {
			if failure := t.configureEffort(started, sessionID, effort, spec.Effort, true); failure != nil {
				return *failure
			}
		}
	} else {
		t.proc.mu.Lock()
		sessionID = t.proc.sessionID
		savedMCPServers := slices.Clone(t.proc.sessionMCPServers)
		currentPromptHash := t.proc.systemPromptHash
		defaultModel := t.proc.defaultModel
		defaultEffort := t.proc.defaultEffort
		offeredModels := slices.Clone(t.proc.offeredModels)
		offeredPairs := slices.Clone(t.proc.offeredModelPairs)
		effort := t.proc.effort
		appliedModel := t.proc.appliedModel
		explicitModelSet := t.proc.explicitModelSet
		explicitEffortSet := t.proc.explicitEffortSet
		t.proc.mu.Unlock()

		// A parked key session already identified its login. Avoid a resume
		// (or replacement session) for a key that cannot send a prompt.
		if conn.apiKeySelected.Load() && quotaBlocked() {
			return failed("rate_limited", "Antigravity cooldown is active")
		}
		wantPromptHash := antigravityPromptHash(spec.SystemPrompt)
		if wantPromptHash != currentPromptHash {
			// Passing an empty mcpServers list keeps the already-attached MCP
			// connections intact without opening duplicates.
			params := map[string]any{
				"sessionId":  sessionID,
				"cwd":        spec.Dir,
				"mcpServers": []any{},
				"_meta": map[string]any{
					"antigravity": map[string]any{
						"systemPrompt": map[string]any{"append": spec.SystemPrompt},
					},
				},
			}
			raw, err := acpOpenSession(t.runCtx, conn, t.profile.Env, deferKey, func() (json.RawMessage, error) {
				return conn.call(t.runCtx, "session/resume", params)
			})
			if acpNeedsAuth(err) {
				return failed("authentication_required", "Antigravity sign-in is required")
			}
			if acpIsSessionNotFound(err) {
				freshSession, failOut := openNewSession(savedMCPServers, sessionID, "resident_session_resume_not_found")
				if failOut != nil {
					return *failOut
				}
				sessionID = freshSession.SessionID
				offeredModels, offeredPairs, defaultModel, effort = t.initialSessionOptions(freshSession)
				defaultEffort = effort.current
				appliedModel = defaultModel
				explicitModelSet = false
				explicitEffortSet = false
				t.proc.mu.Lock()
				t.proc.sessionID = sessionID
				t.proc.systemPromptHash = wantPromptHash
				t.proc.defaultModel = defaultModel
				t.proc.defaultEffort = defaultEffort
				t.proc.offeredModels = slices.Clone(offeredModels)
				t.proc.offeredModelPairs = slices.Clone(offeredPairs)
				t.proc.effort = effort
				t.proc.appliedModel = appliedModel
				t.proc.explicitModelSet = false
				t.proc.explicitEffortSet = false
				t.proc.mu.Unlock()
			} else if err != nil {
				return failedWithErr("Antigravity could not update the active session", "Antigravity session/resume failed: "+err.Error(), err)
			} else {
				var session acpSession
				if json.Unmarshal(raw, &session) == nil && len(session.ConfigOptions) > 0 {
					appliedModel = acpConfigValue(session.ConfigOptions, "model")
					effort = effort.refreshed(session.ConfigOptions)
					refreshedModels, refreshedPairs := antigravitySessionModels(session)
					if len(refreshedModels) > 0 {
						offeredModels = refreshedModels
					}
					if len(refreshedPairs) > 0 {
						offeredPairs = refreshedPairs
					}
				}
				t.proc.mu.Lock()
				t.proc.systemPromptHash = wantPromptHash
				t.proc.offeredModels = slices.Clone(offeredModels)
				t.proc.offeredModelPairs = slices.Clone(offeredPairs)
				t.proc.effort = effort
				t.proc.appliedModel = appliedModel
				t.proc.mu.Unlock()
			}
		}
		t.mu.Lock()
		t.sessionID = sessionID
		t.mu.Unlock()

		if quotaBlocked() {
			return failed("rate_limited", "Antigravity cooldown is active")
		}
		modelRequested := spec.Model != "" && spec.Model != antigravityDefaultModel
		targetModel := ""
		if modelRequested {
			targetModel = spec.Model
		} else if explicitModelSet {
			targetModel = defaultModel
		}
		modelChanged := false
		if targetModel != "" && targetModel != appliedModel {
			options, _, failOut := t.configureModelOption(started, sessionID, targetModel, modelRequested, offeredModels, offeredPairs, defaultModel)
			if failOut != nil {
				return *failOut
			}
			appliedModel = targetModel
			explicitModelSet = modelRequested
			modelChanged = true
			effort = effort.refreshed(options)
			t.proc.mu.Lock()
			t.proc.appliedModel = appliedModel
			t.proc.effort = effort
			t.proc.explicitModelSet = explicitModelSet
			t.proc.mu.Unlock()
		} else if !modelRequested && explicitModelSet {
			t.proc.mu.Lock()
			t.proc.explicitModelSet = false
			t.proc.mu.Unlock()
		}

		effortRequested := spec.Effort != ""
		targetEffort := ""
		if effortRequested {
			targetEffort = spec.Effort
		} else if explicitEffortSet {
			targetEffort = defaultEffort
		}
		if targetEffort != "" && (targetEffort != effort.current || modelChanged) {
			if failure := t.configureEffort(started, sessionID, effort, targetEffort, effortRequested); failure != nil {
				return *failure
			}
		} else if !effortRequested && explicitEffortSet {
			t.proc.mu.Lock()
			t.proc.explicitEffortSet = false
			t.proc.mu.Unlock()
		}
	}

	// A concurrent turn may have reached quota while configuration was in flight.
	if quotaBlocked() {
		return failed("rate_limited", "Antigravity cooldown is active")
	}
	effectivePrompt, goalActive, appliedDirectives := applyAntigravityDirectives(prompt, spec.RuntimeDirectives)
	t.mu.Lock()
	t.goalActive = goalActive
	t.appliedDirectives = appliedDirectives
	t.mu.Unlock()
	if t.hookEP != nil {
		isolatedStoreRoot := ""
		if t.proc.runtimeHome != "" {
			isolatedStoreRoot = t.proc.storeRoot
		}
		unreg := t.hookEP.RegisterWithScope(sessionID, t.onHook, antigravityHookScope{
			processID:         t.proc.hookID,
			isolatedStoreRoot: isolatedStoreRoot,
			workspaceDir:      spec.Dir,
			childHandler:      t.onChildHook,
		})
		t.mu.Lock()
		t.unregisterHook = unreg
		t.mu.Unlock()
	}
	defer t.unregister()

	t.mu.Lock()
	t.prompting = true
	t.mu.Unlock()
	dispatched := time.Now()
	t.started(sessionID, dispatched)
	modelName := spec.Model
	if modelName == "" {
		modelName = antigravityDefaultModel
	}
	totalUsage := map[string]TokenCount{}
	lastUsage := map[string]TokenCount{}
	hasUsage := false
	hasNonzeroUsage := false
	appDataDir := t.proc.storeRoot
	if appDataDir == "" {
		appDataDir = antigravityAppDataDir(spec.RuntimeHome, t.profile.Env)
	}
	transcriptOffset := antigravityTranscriptOffset(appDataDir, sessionID)
	stepTranscriptOffset := transcriptOffset
	acpLogPath := antigravityACPLogPath(t.proc.runtimeHome)
	acpLogOffset := antigravityFileOffset(acpLogPath)
	t.mu.Lock()
	t.appDataDir = appDataDir
	t.transcriptOffset = transcriptOffset
	t.transcriptSizeChecked = transcriptOffset
	t.turnLinked = false
	t.mu.Unlock()
	promptFailed := func(code, message string, diagnostics RuntimeFailureDiagnostics) Outcome {
		t.recordTurnLink(true)
		outcome := failed(code, message)
		outcome.Diagnostics = diagnostics
		compactions, preTokens, postTokens := summarizeAntigravityCompaction(appDataDir, sessionID, transcriptOffset, t.resolveTranscriptPrimaryModel(spec.Model))
		outcome.CompactionCount = &compactions
		outcome.CompactionPreTokens = preTokens
		outcome.CompactionPostTokens = postTokens
		if hasUsage {
			outcome.Usage = totalUsage
			if len(lastUsage) > 0 {
				outcome.LastUsage = lastUsage
			}
		}
		return outcome
	}
	promptErrOutcome := func(err error) Outcome {
		if errors.Is(err, errACPClosed) {
			return promptFailed("", "Antigravity exited before the turn finished", RuntimeFailureDiagnostics{})
		}
		code, diag := acpErrorFailure(err)
		outcome := promptFailed(code, "Antigravity session/prompt failed: "+err.Error(), diag)
		var rpc *acpError
		if errors.As(err, &rpc) {
			outcome.PublicDetail = acpPublicErrorMessage("Antigravity could not complete the turn", err)
		}
		return outcome
	}
	queue := newACPPromptQueue()
	var releases []func()
	defer func() {
		for _, release := range releases {
			release()
		}
	}()
	var activeGen uint64 = 1
	release, err := t.launchPrompt(sessionID, effectivePrompt, activeGen, queue)
	if err != nil {
		return promptErrOutcome(err)
	}
	releases = append(releases, release)

	var stopReason string
prompts:
	for {
		res, ok := queue.pop()
		if !ok {
			select {
			case <-queue.ready:
				continue
			case <-t.settleCh:
				_, _ = t.cancelPrompt(sessionID)
				stopReason = "end_turn"
				grace := time.NewTimer(acpSettleCancelWait)
			drainSettled:
				for {
					if res, ok := queue.pop(); ok {
						if res.err == nil {
							_, gotUsage, nonzeroUsage := t.recordPromptUsage(modelName, res.raw, totalUsage, lastUsage, appDataDir, sessionID, &stepTranscriptOffset)
							if gotUsage {
								hasUsage = true
							}
							if nonzeroUsage {
								hasNonzeroUsage = true
							}
						}
						if res.gen >= activeGen {
							break drainSettled
						}
						continue
					}
					select {
					case <-queue.ready:
						continue
					case <-grace.C:
						break drainSettled
					case <-t.proc.conn.closed:
						break drainSettled
					case <-t.runCtx.Done():
						break drainSettled
					}
				}
				grace.Stop()
				break prompts
			case <-t.wakeCh:
				nextLogOffset := antigravityFileOffset(acpLogPath)
				sent, wakeRelease, wakeErr := t.sendWakePrompt(sessionID, &activeGen, queue, appDataDir, &stepTranscriptOffset)
				if wakeRelease != nil {
					releases = append(releases, wakeRelease)
				}
				if wakeErr != nil {
					return promptErrOutcome(wakeErr)
				}
				if sent {
					acpLogOffset = nextLogOffset
				}
				continue
			case <-t.runCtx.Done():
				_, _ = t.cancelPrompt(sessionID)
				return promptFailed("", "Antigravity session/prompt failed: "+t.runCtx.Err().Error(), RuntimeFailureDiagnostics{})
			case <-t.proc.conn.closed:
				res, ok = queue.pop()
				if !ok {
					return promptFailed("", "Antigravity exited before the turn finished", RuntimeFailureDiagnostics{})
				}
			}
		}
		if res.err != nil {
			if res.gen < activeGen {
				continue
			}
			if t.runCtx.Err() != nil {
				_, _ = t.cancelPrompt(sessionID)
			}
			return promptErrOutcome(res.err)
		}
		if res.gen < activeGen {
			gotUsage, nonzeroUsage := recordSupersededPromptBillingUsage(modelName, res.raw, totalUsage)
			if gotUsage {
				hasUsage = true
			}
			if nonzeroUsage {
				hasNonzeroUsage = true
			}
			continue
		}
		reason, gotUsage, nonzeroUsage := t.recordPromptUsage(modelName, res.raw, totalUsage, lastUsage, appDataDir, sessionID, &stepTranscriptOffset)
		if gotUsage {
			hasUsage = true
		}
		if nonzeroUsage {
			hasNonzeroUsage = true
		}
		stopReason = reason
		if stopReason != "end_turn" {
			break
		}
		sentWakePrompt := false
		for !sentWakePrompt {
			t.mu.Lock()
			if t.fullyIdle || t.backgroundSettled {
				stillWaiting := t.phase == "waiting_background"
				if stillWaiting {
					t.phase = "running"
				}
				t.mu.Unlock()
				if stillWaiting {
					t.emit(Event{Kind: EventBackgroundResumed, ObservedAt: time.Now(), BackgroundTrigger: "background_continuation"})
				}
				break
			}
			openTools := t.waitingToolsLocked()
			hasSteers := len(t.steers) > 0
			wasWaiting := t.phase == "waiting_background"
			if len(openTools) == 0 {
				if wasWaiting {
					t.phase = "running"
				}
				t.mu.Unlock()
				if wasWaiting {
					t.emit(Event{Kind: EventBackgroundResumed, ObservedAt: time.Now(), BackgroundTrigger: "background_continuation"})
				}
				break
			}
			if hasSteers {
				t.mu.Unlock()
				nextLogOffset := antigravityFileOffset(acpLogPath)
				sent, wakeRelease, wakeErr := t.sendWakePrompt(sessionID, &activeGen, queue, appDataDir, &stepTranscriptOffset)
				if wakeRelease != nil {
					releases = append(releases, wakeRelease)
				}
				if wakeErr != nil {
					return promptErrOutcome(wakeErr)
				}
				if sent {
					acpLogOffset = nextLogOffset
					sentWakePrompt = true
					break
				}
				continue
			}
			checkReply := !t.backgroundReplyChecked && t.spec.StopHook != nil && allShellBackgroundTools(openTools)
			stopHook := t.spec.StopHook
			if checkReply {
				t.backgroundReplyChecked = true
			}
			t.mu.Unlock()

			if checkReply && t.checkBackgroundReplyConfirmed(t.runCtx, stopHook) {
				t.mu.Lock()
				if !t.ended && t.runCtx.Err() == nil && len(t.steers) == 0 && allShellBackgroundTools(t.waitingToolsLocked()) {
					t.background = true
					t.backgroundSettled = true
					wasWaitingNow := t.phase == "waiting_background"
					if wasWaitingNow {
						t.phase = "running"
					}
					toolCount := len(t.waitingToolsLocked())
					t.mu.Unlock()
					if t.profile.Logger != nil {
						t.profile.Logger.Info("runtime.turn.background_wait_settled",
							"provider", "antigravity", "source", "end_turn", "reason", "reply_confirmed", "tool_count", toolCount)
					}
					if wasWaitingNow {
						t.emit(Event{Kind: EventBackgroundResumed, ObservedAt: time.Now(), BackgroundTrigger: "background_continuation"})
					}
					break
				}
				t.mu.Unlock()
			}

			t.mu.Lock()
			if t.fullyIdle || t.backgroundSettled {
				stillWaiting := t.phase == "waiting_background"
				if stillWaiting {
					t.phase = "running"
				}
				t.mu.Unlock()
				if stillWaiting {
					t.emit(Event{Kind: EventBackgroundResumed, ObservedAt: time.Now(), BackgroundTrigger: "background_continuation"})
				}
				break
			}
			openTools = t.waitingToolsLocked()
			hasSteers = len(t.steers) > 0
			wasWaiting = t.phase == "waiting_background"
			if len(openTools) == 0 {
				if wasWaiting {
					t.phase = "running"
				}
				t.mu.Unlock()
				if wasWaiting {
					t.emit(Event{Kind: EventBackgroundResumed, ObservedAt: time.Now(), BackgroundTrigger: "background_continuation"})
				}
				break
			}
			if hasSteers {
				t.mu.Unlock()
				nextLogOffset := antigravityFileOffset(acpLogPath)
				sent, wakeRelease, wakeErr := t.sendWakePrompt(sessionID, &activeGen, queue, appDataDir, &stepTranscriptOffset)
				if wakeRelease != nil {
					releases = append(releases, wakeRelease)
				}
				if wakeErr != nil {
					return promptErrOutcome(wakeErr)
				}
				if sent {
					acpLogOffset = nextLogOffset
					sentWakePrompt = true
					break
				}
				continue
			}
			emitWaiting := !wasWaiting
			t.phase = "waiting_background"
			t.background = true
			// The continuation's text is a new message.
			t.textID = ""
			t.mu.Unlock()
			if emitWaiting {
				t.emit(Event{Kind: EventBackgroundWaiting, ObservedAt: time.Now(), BackgroundTools: openTools})
			}
			bgErr := t.awaitBackgroundOrWake()
			if errors.Is(bgErr, errAntigravityWake) {
				nextLogOffset := antigravityFileOffset(acpLogPath)
				sent, wakeRelease, wakeErr := t.sendWakePrompt(sessionID, &activeGen, queue, appDataDir, &stepTranscriptOffset)
				if wakeRelease != nil {
					releases = append(releases, wakeRelease)
				}
				if wakeErr != nil {
					return promptErrOutcome(wakeErr)
				}
				if sent {
					acpLogOffset = nextLogOffset
					sentWakePrompt = true
					break
				}
				continue
			}
			if errors.Is(bgErr, errACPClosed) {
				return promptFailed("", "Antigravity exited before the turn finished", RuntimeFailureDiagnostics{})
			}
			if bgErr != nil {
				_, _ = t.cancelPrompt(sessionID)
				stopReason = "cancelled"
				break
			}
			t.mu.Lock()
			stillWaiting := t.phase == "waiting_background"
			if stillWaiting {
				t.phase = "running"
			}
			t.mu.Unlock()
			if stillWaiting {
				t.emit(Event{Kind: EventBackgroundResumed, ObservedAt: time.Now(), BackgroundTrigger: "background_continuation"})
			}
			break
		}
		if !sentWakePrompt {
			break
		}
	}
	t.recordTurnLink(true)
	outcome := Outcome{ElapsedMs: time.Since(started).Milliseconds()}
	compactions, preTokens, postTokens := summarizeAntigravityCompaction(appDataDir, sessionID, transcriptOffset, t.resolveTranscriptPrimaryModel(spec.Model))
	outcome.CompactionCount = &compactions
	outcome.CompactionPreTokens = preTokens
	outcome.CompactionPostTokens = postTokens
	t.mu.Lock()
	// Untrimmed, as the reply Agent Service reads from the stream.
	outcome.Output = t.output.String()
	canPreserveMaxTokens := t.canPreserveMaxTokensLocked()
	truncatedOutput := t.postToolOutput.String()
	lastMessageChunk := t.lastMessageChunk
	sawActivity := t.sawActivity
	t.mu.Unlock()
	if hasUsage {
		outcome.Usage = totalUsage
		if len(lastUsage) > 0 {
			outcome.LastUsage = lastUsage
		}
	}
	switch stopReason {
	case "end_turn", "max_tokens":
		if stopReason == "max_tokens" && !canPreserveMaxTokens {
			outcome.Status = statusFailed
			outcome.Error = "Antigravity stopped the turn: " + stopReason
			outcome.PublicDetail = outcome.Error
			outcome.Output = ""
		} else if !hasNonzeroUsage && !sawActivity {
			acpLogErr := readAntigravityACPLogExecutorError(acpLogPath, sessionID, acpLogOffset)
			if allowDirectiveZeroTokenCompletion(appliedDirectives, stopReason, outcome.Output, lastMessageChunk, acpLogErr) {
				outcome.Status = statusCompleted
			} else {
				outcome.Status = statusFailed
				outcome.Error = strings.TrimSpace(outcome.Output)
				if acpLogErr != "" {
					failureCode, diag, _ := parseAntigravityExecutorError(acpLogErr)
					outcome.FailureCode = failureCode
					outcome.Diagnostics = diag
					if outcome.Error == "" {
						outcome.Error = acpLogErr
					}
				}
				if outcome.Error == "" {
					outcome.Error = "Antigravity ended the turn without a model response"
				}
				outcome.PublicDetail = outcome.Error
				outcome.Output = ""
			}
		} else if failure, ok := detectAntigravityMidTurnFailure(acpLogPath, sessionID, acpLogOffset, lastMessageChunk, outcome.Output); ok {
			outcome.Status = statusFailed
			outcome.FailureCode = failure.failureCode
			outcome.Diagnostics = failure.diagnostics
			outcome.Error = failure.message
			outcome.PublicDetail = failure.message
			outcome.Output = ""
			if t.profile.Logger != nil {
				statusCode := 0
				if failure.diagnostics.StatusCode != nil {
					statusCode = *failure.diagnostics.StatusCode
				}
				t.profile.Logger.Warn("antigravity.turn.inline_executor_error",
					"session_id", sessionID,
					"failure_code", failure.failureCode,
					"diagnostic_code", failure.diagnostics.Code,
					"status_code", statusCode,
					"from_acp_log", failure.fromACPLog,
				)
			}
		} else {
			if stopReason == "max_tokens" {
				outcome.Output = truncatedOutput
			}
			outcome.Status = statusCompleted
		}
	case "cancelled":
		outcome.Status, outcome.Error = statusAborted, "Antigravity turn was cancelled"
	default:
		outcome.Status, outcome.Error = statusFailed, "Antigravity stopped the turn: "+stopReason
		outcome.PublicDetail = outcome.Error
	}
	return outcome
}

func (t *antigravityTurn) launchPrompt(sessionID, text string, gen uint64, queue *acpPromptQueue) (func(), error) {
	t.mu.Lock()
	t.promptToolCalls = 0
	t.promptUsedTokens = nil
	t.promptUsedObservedAt = time.Time{}
	t.promptFirstItemAt = time.Time{}
	t.postToolOutput.Reset()
	t.mu.Unlock()
	release, err := t.proc.conn.sendRequestCallback(t.runCtx, "session/prompt", map[string]any{
		"sessionId": sessionID,
		"prompt":    []any{map[string]any{"type": "text", "text": text}},
	}, func(frame acpFrame) {
		var rpcErr error
		if frame.Error != nil {
			rpcErr = frame.Error
		}
		queue.push(acpPromptResult{gen: gen, raw: frame.Result, err: rpcErr})
	})
	if err != nil {
		return nil, err
	}
	t.requests.begin("", time.Now())
	return release, nil
}

func (t *antigravityTurn) sendWakePrompt(
	sessionID string,
	activeGen *uint64,
	queue *acpPromptQueue,
	appDataDir string,
	stepTranscriptOffset *int64,
) (bool, func(), error) {
	if fn := antigravityBeforeWakePrompt; fn != nil {
		fn()
	}
	if fn := acpBeforeWakePrompt; fn != nil {
		fn()
	}
	t.mu.Lock()
	steers := t.takeSteersLocked()
	if len(steers) == 0 {
		t.mu.Unlock()
		return false, nil, nil
	}
	wasWaiting := t.phase == "waiting_background"
	t.phase = "running"
	t.fullyIdle = false
	t.backgroundReplyChecked = false
	t.wokenByUser = true
	t.textID = ""
	t.lastMessageChunk = ""
	t.mu.Unlock()
	if wasWaiting {
		t.emit(Event{
			Kind:              EventBackgroundResumed,
			ObservedAt:        time.Now(),
			BackgroundTrigger: "user_input",
		})
	}
	parts := make([]string, 0, len(steers))
	for _, s := range steers {
		parts = append(parts, s.text)
	}
	var nextStepOffset int64
	if stepTranscriptOffset != nil {
		nextStepOffset = antigravityTranscriptOffset(appDataDir, sessionID)
	}
	*activeGen++
	release, err := t.launchPrompt(sessionID, strings.Join(parts, "\n\n"), *activeGen, queue)
	if err != nil {
		for _, s := range steers {
			s.resolve(&SteerError{
				Effect:         "definitely_not_applied",
				Reason:         "transport",
				ExpectedTurnID: t.turnID,
				ActualTurnID:   t.turnID,
				Message:        "Antigravity prompt wake could not be sent: " + err.Error(),
			})
		}
		return false, nil, err
	}
	if stepTranscriptOffset != nil {
		*stepTranscriptOffset = nextStepOffset
	}
	for _, s := range steers {
		s.resolve(nil)
	}
	return true, release, nil
}

// awaitBackgroundOrWake holds a turn that ended while a tool call still runs,
// waiting until all open tools finish and the session goes quiet, or until
// new user input wakes the turn via wakeCh. Active wait time pauses whenever
// the turn is waiting for human input/approval, subject to a 24h wall-clock cap.
func (t *antigravityTurn) awaitBackgroundOrWake() error {
	t.mu.Lock()
	open := !t.fullyIdle && !t.backgroundSettled && t.hasWaitingToolsLocked()
	t.mu.Unlock()
	if !open {
		return nil
	}
	if t.profile.Logger != nil {
		t.profile.Logger.Info("runtime.turn.background_wait", "provider", "antigravity")
	}
	tickInterval := antigravityQuietWindow / 30
	if tickInterval < time.Millisecond {
		tickInterval = time.Millisecond
	}
	if tickInterval > 500*time.Millisecond {
		tickInterval = 500 * time.Millisecond
	}
	tick := time.NewTicker(tickInterval)
	defer tick.Stop()
	wallCap := antigravityBackgroundWallCap
	if wallCap <= 0 {
		wallCap = 24 * time.Hour
	}
	if wallCap < antigravityBackgroundLimit {
		wallCap = antigravityBackgroundLimit
	}
	wallStart := time.Now()
	lastTick := wallStart
	var activeElapsed time.Duration
	waitingForHuman := func() bool {
		if t.spec.WaitingForHuman != nil && t.spec.WaitingForHuman() {
			return true
		}
		return t.spec.HumanInteraction != nil && t.spec.HumanInteraction.WaitingForHuman()
	}
	for {
		select {
		case <-t.settleCh:
			return nil
		case <-t.wakeCh:
			return errAntigravityWake
		case <-t.runCtx.Done():
			return t.runCtx.Err()
		case <-t.proc.conn.closed:
			return errACPClosed
		case now := <-tick.C:
			delta := now.Sub(lastTick)
			if delta < 0 {
				delta = 0
			}
			lastTick = now
			waiting := waitingForHuman()
			if !waiting {
				activeElapsed += delta
			}
			if activeElapsed >= antigravityBackgroundLimit || now.Sub(wallStart) >= wallCap {
				if t.profile.Logger != nil {
					t.profile.Logger.Warn("runtime.turn.background_limit", "provider", "antigravity")
				}
				return nil
			}
			if waiting {
				continue
			}
			t.mu.Lock()
			settled := t.fullyIdle || t.backgroundSettled || (!t.hasWaitingToolsLocked() && time.Since(t.lastUpdate) >= antigravityQuietWindow)
			t.mu.Unlock()
			if settled {
				return nil
			}
		}
	}
}

// cancelPrompt asks Antigravity to end the running prompt. The process is
// stopped right after, so the cancelled stop reason is not awaited.
func (t *antigravityTurn) cancelPrompt(sessionID string) (json.RawMessage, error) {
	_ = t.proc.conn.notify("session/cancel", map[string]any{"sessionId": sessionID})
	return nil, t.runCtx.Err()
}

func (t *antigravityTurn) configure(sessionID, option, value string) ([]acpConfigOption, error) {
	raw, err := t.proc.conn.call(t.runCtx, "session/set_config_option", map[string]any{"sessionId": sessionID, "configId": option, "value": value})
	if err != nil {
		return nil, err
	}
	var result struct {
		ConfigOptions acpConfigOptions `json:"configOptions"`
	}
	_ = json.Unmarshal(raw, &result)
	return result.ConfigOptions, nil
}

// handle runs on the ACP reader for every notification and agent request.
func (t *antigravityTurn) handle(frame acpFrame) {
	switch frame.Method {
	case "session/update":
		t.update(frame.Params, time.Now())
	case "session/request_permission":
		calls := t.reportedCalls()
		go t.permission(frame, calls)
	default:
		if len(frame.ID) > 0 {
			_ = t.proc.conn.respondError(frame.ID, -32601, "method not supported by Linger")
		}
	}
}

// started reports the turn-started status, which carries the session: the
// checkpoint a first Run reports for its new session.
func (t *antigravityTurn) started(sessionID string, at time.Time) {
	if !t.spec.ExposeTurnStarted {
		return
	}
	reused := t.reused
	t.emit(Event{Kind: EventStatus, Status: "running", TurnID: t.turnID, SessionID: sessionID, ProcessReused: &reused, SentAt: at})
}

func (t *antigravityTurn) update(params json.RawMessage, observed time.Time) {
	var envelope struct {
		SessionID string    `json:"sessionId"`
		Update    acpUpdate `json:"update"`
	}
	if json.Unmarshal(params, &envelope) != nil {
		return
	}
	update := envelope.Update
	var parsedAvailableCommands []RuntimeCommand
	if update.SessionUpdate == "available_commands_update" {
		parsedAvailableCommands = parseACPAvailableCommands(update.AvailableCommands)
	}
	t.mu.Lock()
	if envelope.SessionID != "" && t.sessionID != "" && envelope.SessionID != t.sessionID {
		t.mu.Unlock()
		return
	}
	prompting := t.prompting
	notifyConfigOptions := false
	if update.SessionUpdate == "config_option_update" && len(antigravityConfigOptionValues(update.ConfigOptions, "model")) > 0 {
		t.configOptions = slices.Clone(update.ConfigOptions)
		t.configOptionsSessionID = envelope.SessionID
		notifyConfigOptions = true
	}
	if len(parsedAvailableCommands) > 0 {
		t.availableCommands = parsedAvailableCommands
	}
	if update.SessionUpdate == "usage_update" {
		if size, hasSize := parseAntigravityContextWindow(update.Size); hasSize && size > 0 {
			t.latestContextSize = int64(size)
		}
	}
	if !prompting && update.SessionUpdate == "user_message_chunk" {
		t.replayedPrompts++
	}
	resumedFromWait := false
	if prompting {
		t.lastUpdate = observed
		switch update.SessionUpdate {
		case "agent_message_chunk", "agent_thought_chunk", "tool_call", "plan":
			t.fullyIdle = false
			if update.SessionUpdate == "tool_call" {
				t.backgroundReplyChecked = false
			}
			if t.phase == "waiting_background" {
				t.phase = "running"
				resumedFromWait = true
			}
		}
	}
	t.mu.Unlock()
	if notifyConfigOptions {
		select {
		case t.configOptionsCh <- struct{}{}:
		default:
		}
	}
	if !prompting {
		return
	}
	t.recordTurnLink(false)
	if resumedFromWait {
		t.emit(Event{Kind: EventBackgroundResumed, ObservedAt: observed, BackgroundTrigger: "background_continuation"})
	}
	switch update.SessionUpdate {
	case "agent_message_chunk":
		text := acpContentText(update.Content, "user")
		if text == "" {
			return
		}
		t.requests.item("", observed)
		t.mu.Lock()
		if t.promptFirstItemAt.IsZero() {
			t.promptFirstItemAt = observed
		}
		if t.textID == "" {
			// The reply is the last message, as Agent Service reads the
			// stream, so a new message replaces the output.
			t.textID = "antigravity-text-" + piRandomHex(12)
			t.output.Reset()
			t.postToolOutput.Reset()
		}
		id := t.textID
		t.output.WriteString(text)
		if len(t.tools) == 0 {
			t.postToolOutput.WriteString(text)
		}
		t.lastMessageChunk = text
		t.transcript.appendAssistantChunk(text)
		t.mu.Unlock()
		t.emit(Event{Kind: EventText, ObservedAt: observed, ID: id, ModelMessageID: update.MessageID, Body: text, StreamingText: true})
	case "agent_thought_chunk":
		if text := acpContentText(update.Content, ""); text != "" {
			t.mu.Lock()
			if t.promptFirstItemAt.IsZero() {
				t.promptFirstItemAt = observed
			}
			t.sawActivity = true
			t.lastMessageChunk = ""
			t.mu.Unlock()
			t.requests.item("", observed)
			t.emit(Event{Kind: EventReasoning, ObservedAt: observed, ModelMessageID: update.MessageID, Body: text})
		}
	case "tool_call":
		t.rememberCall(update)
		toolName := antigravityToolName(update)
		callID := antigravityInvocationID(update.ToolCallID)
		parsedInput := antigravityInput(update.RawInput)
		// Text after a tool call is a new message.
		t.mu.Lock()
		if _, published := t.publishedTools[update.ToolCallID]; published {
			t.mu.Unlock()
			return
		}
		if t.publishedTools == nil {
			t.publishedTools = make(map[string]string)
		}
		t.publishedTools[update.ToolCallID] = ""
		t.promptToolCalls++
		t.sawActivity = true
		t.textID = ""
		t.postToolOutput.Reset()
		t.lastMessageChunk = ""
		t.tools[update.ToolCallID] = BackgroundTool{CallID: callID, ToolName: toolName, StartedAt: observed}
		if isDaemonToolInput(parsedInput) {
			if t.daemonTools == nil {
				t.daemonTools = make(map[string]bool)
			}
			t.daemonTools[update.ToolCallID] = true
		}
		t.transcript.appendToolCall(toolName, update.RawInput)
		t.mu.Unlock()
		t.emit(Event{
			Kind: EventToolCall, ObservedAt: observed, ToolName: toolName, InvocationID: callID,
			Input: parsedInput, ActivityKind: antigravityActivity(toolName, update.Kind),
		})
		t.toolResult(update, observed)
	case "tool_call_update":
		t.rememberCall(update)
		if _, terminal := antigravityTerminalStatus(update.Status); terminal {
			t.toolResult(update, observed)
		} else {
			t.toolProgress(update, observed)
		}
	case "usage_update":
		if update.Used != nil {
			t.mu.Lock()
			if *update.Used > 0 {
				used := *update.Used
				t.promptUsedTokens = &used
				t.promptUsedObservedAt = observed
				if t.compaction && t.preTokens == nil {
					t.preTokens = &used
				}
			} else {
				t.promptUsedTokens = nil
				t.promptUsedObservedAt = time.Time{}
			}
			t.mu.Unlock()
		}
	case "plan":
		t.mu.Lock()
		t.sawActivity = true
		t.lastMessageChunk = ""
		t.mu.Unlock()
		steps := make([]any, 0, len(update.Entries))
		for _, entry := range update.Entries {
			if entry.Content == "" {
				continue
			}
			status := entry.Status
			if status != "in_progress" && status != "completed" {
				status = "pending"
			}
			steps = append(steps, map[string]any{"content": entry.Content, "status": status})
		}
		t.emit(Event{Kind: EventPlan, Input: map[string]any{"steps": steps}})
	case "available_commands_update":
		// Session command snapshot is already updated above; do not mark sawActivity.
	}
}

func (t *antigravityTurn) toolProgress(update acpUpdate, observed time.Time) {
	detail := strings.TrimSpace(update.Title)
	if detail == "" {
		detail = strings.TrimSpace(acpToolOutput(update.Content))
	}
	if detail == "" {
		return
	}
	detail = redact.Text(detail)
	const maxDetailRunes = 200
	if utf8.RuneCountInString(detail) > maxDetailRunes {
		detail = strings.TrimSpace(string([]rune(detail)[:maxDetailRunes]))
	}

	t.mu.Lock()
	tool, open := t.tools[update.ToolCallID]
	if !open || detail == t.publishedTools[update.ToolCallID] {
		t.mu.Unlock()
		return
	}
	t.publishedTools[update.ToolCallID] = detail
	t.mu.Unlock()
	t.emit(Event{Kind: EventToolProgress, ObservedAt: observed, InvocationID: tool.CallID, Body: detail})
}

// toolResult emits a tool call's result once, when it reaches a terminal
// status.
func (t *antigravityTurn) toolResult(update acpUpdate, observed time.Time) {
	if _, terminal := antigravityTerminalStatus(update.Status); !terminal {
		return
	}
	t.mu.Lock()
	bgTool, open := t.tools[update.ToolCallID]
	if open {
		delete(t.tools, update.ToolCallID)
		delete(t.daemonTools, update.ToolCallID)
		t.publishedTools[update.ToolCallID] = ""
		t.postToolOutput.Reset()
		t.backgroundReplyChecked = false
	}
	t.mu.Unlock()
	if !open {
		return
	}
	t.requests.ready("", observed)
	output := acpToolOutput(update.Content)
	if output == "" && len(update.RawOutput) > 0 && string(update.RawOutput) != "null" {
		output = piText(update.RawOutput)
	}
	t.mu.Lock()
	t.transcript.appendToolResult(bgTool.ToolName, output)
	t.mu.Unlock()
	t.emit(Event{Kind: EventToolOutput, ObservedAt: observed, Status: antigravityToolStatus(update), InvocationID: antigravityInvocationID(update.ToolCallID), Output: output})
}

// antigravityInput normalizes Antigravity's PascalCase tool parameters into the
// canonical lowercase keys shared across runtimes while preserving the original
// fields.
func antigravityInput(raw json.RawMessage) map[string]any {
	var input map[string]any
	if json.Unmarshal(raw, &input) != nil {
		return nil
	}
	for _, alias := range []struct {
		from string
		to   string
	}{
		{"CommandLine", "command"},
		{"AbsolutePath", "file_path"},
		{"TargetFile", "file_path"},
		{"Path", "path"},
		{"DirectoryPath", "path"},
		{"SearchPath", "path"},
		{"SearchDirectory", "path"},
		{"Query", "query"},
		{"Pattern", "pattern"},
		{"Url", "url"},
	} {
		value, ok := input[alias.from].(string)
		if !ok || value == "" {
			continue
		}
		if _, named := input[alias.to]; !named {
			input[alias.to] = value
		}
	}
	return input
}

// antigravityTerminalStatus recognizes every ACP tool-call terminal status and
// normalizes cancellation spellings to "cancelled".
func antigravityTerminalStatus(status string) (string, bool) {
	switch status {
	case "completed", "failed", "declined":
		return status, true
	case "cancelled", "canceled":
		return "cancelled", true
	default:
		return "", false
	}
}

// antigravityToolStatus is a tool call's terminal status. run_command reports
// a command that exits non-zero as completed, with its exit code in the raw
// output, and structured tool failures may also carry an error flag or field.
func antigravityToolStatus(update acpUpdate) string {
	status, ok := antigravityTerminalStatus(update.Status)
	if !ok {
		status = update.Status
	}
	var output struct {
		ExitCode *int   `json:"exit_code"`
		Error    string `json:"error"`
		IsError  bool   `json:"is_error"`
		IsErrCC  bool   `json:"isError"`
	}
	if status == "completed" && json.Unmarshal(update.RawOutput, &output) == nil {
		if (output.ExitCode != nil && *output.ExitCode != 0) ||
			strings.TrimSpace(output.Error) != "" ||
			output.IsError ||
			output.IsErrCC {
			return "failed"
		}
	}
	return status
}

// permission answers session/request_permission: through the Run's
// permission review when it has one, otherwise with allow_once, as
// the Runtime runs with the Agent's full local authority. It never selects
// allow_always so child runtimes cannot persist session-wide auto-approvals.
func (t *antigravityTurn) permission(frame acpFrame, calls ...map[string]acpUpdate) {
	var request struct {
		ToolCall acpUpdate             `json:"toolCall"`
		Options  []acpPermissionOption `json:"options"`
	}
	if json.Unmarshal(frame.Params, &request) != nil {
		_ = t.proc.conn.respondError(frame.ID, -32602, "invalid permission request")
		return
	}
	// ACP can omit the tool name and may be the only check when hooks
	// are unavailable. Check the target before any automatic approval.
	call := request.ToolCall
	if len(calls) > 0 && calls[0] != nil {
		call = calls[0][request.ToolCall.ToolCallID].merge(request.ToolCall)
	}
	tool, input := antigravityToolName(call), antigravityInput(call.RawInput)
	allow := !t.compaction && t.filePathHook(tool, input, t.spec.Dir, &call).Decision != "deny"
	if allow && (isAntigravityReadOnlySweep(t.profile, t.spec) || !shouldAutoAllowActiveRunCommunicationACPCall(t.spec, call)) {
		reviewer := t.spec.PermissionReviewer
		if reviewer == nil && isAntigravityReadOnlySweep(t.profile, t.spec) {
			reviewer = &permission.Reviewer{
				Mode: permission.PolicyModeReadOnlySweep,
				Environment: permission.Environment{
					Workspace:  t.spec.Dir,
					PolicyMode: permission.PolicyModeReadOnlySweep,
				},
			}
		}
		if reviewer != nil {
			prepared := antigravityPreparedReview(call, t.spec.Dir, reviewer, t.transcriptSnapshot())
			if prepared.localDeny {
				allow = false
			} else {
				allow = reviewer.Review(t.runCtx, prepared.request).Decision == permission.Allow
			}
		}
	}
	wanted := []string{"reject_once", "reject_always"}
	if allow {
		wanted = []string{"allow_once", "allow_always"}
	}
	for _, kind := range wanted {
		for _, option := range request.Options {
			if option.Kind == kind {
				_ = t.proc.conn.respond(frame.ID, map[string]any{"outcome": map[string]any{"outcome": "selected", "optionId": option.OptionID}})
				return
			}
		}
	}
	_ = t.proc.conn.respond(frame.ID, acpPermissionOutcome(request.Options, allow))
}

func (t *antigravityTurn) evaluateReadOnlySweepPreToolUse(req AntigravityHookRequest) AntigravityHookResponse {
	if req.ToolCall == nil {
		return AntigravityHookResponse{
			Decision: "deny",
			Reason:   permission.ReadOnlySweepBlockedPrefix + "missing tool call payload",
		}
	}
	toolName := strings.TrimSpace(req.ToolCall.Name)
	if toolName == "" {
		return AntigravityHookResponse{
			Decision: "deny",
			Reason:   permission.ReadOnlySweepBlockedPrefix + "missing tool name",
		}
	}
	rawInput, err := json.Marshal(req.ToolCall.Args)
	if err != nil {
		return AntigravityHookResponse{
			Decision: "deny",
			Reason:   permission.ReadOnlySweepBlockedPrefix + "unparseable tool arguments",
		}
	}
	call := acpUpdate{
		ToolCallID: req.ToolCall.ID,
		Name:       toolName,
		RawInput:   rawInput,
	}
	reviewer := t.spec.PermissionReviewer
	if reviewer == nil || reviewer.PolicyMode() != permission.PolicyModeReadOnlySweep {
		reviewer = &permission.Reviewer{
			Mode: permission.PolicyModeReadOnlySweep,
			Environment: permission.Environment{
				Workspace:  t.spec.Dir,
				PolicyMode: permission.PolicyModeReadOnlySweep,
			},
		}
	}
	prepared := antigravityPreparedReview(call, t.spec.Dir, reviewer, t.transcriptSnapshot())
	if prepared.localDeny {
		reason := strings.TrimSpace(prepared.denyMsg)
		if reason == "" {
			reason = permission.ReadOnlySweepBlockedPrefix + "tool call blocked by read_only_sweep policy"
		}
		if t.profile.Logger != nil {
			t.profile.Logger.Info("antigravity.hook.read_only_sweep_denied", "session_id", req.ConversationID, "tool_name", toolName, "reason", reason)
		}
		return AntigravityHookResponse{Decision: "deny", Reason: reason}
	}
	verdict := permission.EvaluateReadOnlySweep(prepared.request, t.spec.Dir)
	if verdict.Decision != permission.Allow {
		reason := strings.TrimSpace(verdict.Message)
		if reason == "" {
			reason = permission.ReadOnlySweepBlockedPrefix + "tool call blocked by read_only_sweep policy"
		}
		if t.profile.Logger != nil {
			t.profile.Logger.Info("antigravity.hook.read_only_sweep_denied", "session_id", req.ConversationID, "tool_name", toolName, "reason", reason)
		}
		return AntigravityHookResponse{Decision: "deny", Reason: reason}
	}
	return AntigravityHookResponse{Decision: "allow"}
}

func antigravityPreparedReview(call acpUpdate, workspace string, reviewer *permission.Reviewer, transcript []permission.TranscriptEntry) preparedToolReview {
	toolName := antigravityToolName(call)
	input := normalizeToolInput(antigravityInput(call.RawInput))
	isCmd := isACPCommandCall(call, toolName, input)
	return prepareToolReview("antigravity", call, toolName, isCmd, input, workspace, reviewer, transcript)
}

// antigravityReview builds the permission review of one tool call.
func antigravityReview(call acpUpdate, workspace string) permission.Request {
	return antigravityPreparedReview(call, workspace, nil, nil).request
}

// recordTurnLink persists the mapping from native Antigravity turn keys
// written at or after this turn's transcript offset to t.turnID.
func (t *antigravityTurn) recordTurnLink(force bool) {
	t.mu.Lock()
	if !force && t.turnLinked {
		t.mu.Unlock()
		return
	}
	appDataDir := t.appDataDir
	sessionID := t.sessionID
	offset := t.transcriptOffset
	turnID := t.turnID
	t.mu.Unlock()
	if appDataDir == "" || sessionID == "" || turnID == "" || offset < 0 {
		return
	}
	if !force {
		// ACP can stream many chunks between transcript writes.
		size := antigravityTranscriptOffset(appDataDir, sessionID)
		if size < 0 {
			return
		}
		t.mu.Lock()
		if t.turnLinked || t.sessionID != sessionID || t.turnID != turnID || size == t.transcriptSizeChecked {
			t.mu.Unlock()
			return
		}
		t.transcriptSizeChecked = size
		t.mu.Unlock()
	}
	if recorded, err := runtimehistory.RecordAntigravityTurn(appDataDir, sessionID, turnID, offset); err == nil && recorded {
		t.mu.Lock()
		t.turnLinked = true
		t.mu.Unlock()
	}
}

// antigravityToolName is the tool's own name, such as run_command, falling back
// to the ACP kind rather than update.Title, which can contain unredacted raw
// command lines or sensitive arguments.
func antigravityToolName(update acpUpdate) string {
	if update.Name != "" {
		return update.Name
	}
	if update.Kind != "" {
		return update.Kind
	}
	return "tool"
}

// antigravityToolActivities classifies known Antigravity built-in tools when
// ACP omits or generalizes the kind field.
var antigravityToolActivities = map[string]string{
	"view_file":         ActivityRead,
	"view_file_outline": ActivityRead,
	"view_code_item":    ActivityRead,
	"read_file":         ActivityRead,
	"grep_search":       ActivitySearch,
	"find_by_name":      ActivitySearch,
	"list_dir":          ActivitySearch,
	"search_web":        ActivitySearch,
	"read_url_content":  ActivityBrowse,
	"browser_subagent":  ActivityBrowse,
	"run_command":       ActivityCommand,
}

// antigravityActivity maps an ACP tool call to the Runtime-neutral class,
// checking qualified MCP tool names first so browser MCP calls classify as
// browse even when ACP reports a generic kind.
func antigravityActivity(toolName, kind string) string {
	if mcpKind, ok := activityForMCPToolName(toolName); ok {
		return mcpKind
	}
	switch kind {
	case "read":
		return ActivityRead
	case "edit", "delete", "move":
		return ActivityFileChange
	case "search":
		return ActivitySearch
	case "execute":
		return ActivityCommand
	case "fetch":
		return ActivityBrowse
	}
	if slices.Contains(antigravityFileTools, toolName) {
		return ActivityFileChange
	}
	if namedKind, ok := antigravityToolActivities[toolName]; ok {
		return namedKind
	}
	return ActivityTool
}

func antigravityInvocationID(native string) string {
	sum := sha256.Sum256([]byte(native))
	return "antigravity-call-" + hex.EncodeToString(sum[:])
}

type acpMCPOptions struct {
	AbsoluteStdioCommands         bool
	SkipUnsupportedHTTPTransports bool
	WorkDir                       string
	Env                           map[string]string
	Logger                        *slog.Logger
}

func acpMCPServersWithOptions(config json.RawMessage, opts acpMCPOptions) ([]any, error) {
	_, servers, ok := decodeMCPDocument(config)
	if !ok {
		return nil, errors.New("MCP configuration must be an object with an mcpServers object")
	}
	names := make([]string, 0, len(servers))
	for name := range servers {
		names = append(names, name)
	}
	sort.Strings(names)
	out := make([]any, 0, len(names))
	for _, name := range names {
		server, ok := servers[name].(map[string]any)
		if name == "" || !ok {
			return nil, errors.New("MCP server requires a name and object configuration")
		}
		kind, _ := server["type"].(string)
		url, _ := server["url"].(string)
		command, _ := server["command"].(string)
		switch {
		case command != "":
			resolvedCmd := command
			if opts.AbsoluteStdioCommands && !filepath.IsAbs(resolvedCmd) {
				found, foundOK := resolveStdioMCPCommandPath(resolvedCmd, opts.WorkDir, opts.Env)
				if !foundOK {
					logger := opts.Logger
					if logger == nil {
						logger = slog.Default()
					}
					logger.Warn("acp.mcp.stdio_command_unresolved",
						"server", name,
						"command", redact.Text(filepath.Base(resolvedCmd)),
					)
					continue
				}
				resolvedCmd = found
			}
			args := []any{}
			if list, ok := server["args"].([]any); ok {
				args = list
			}
			out = append(out, map[string]any{"name": name, "command": resolvedCmd, "args": args, "env": acpPairs(server["env"])})
		case url != "":
			if kind == "" || strings.EqualFold(kind, "streamable-http") {
				kind = "http"
			}
			normalizedKind := strings.ToLower(kind)
			if opts.SkipUnsupportedHTTPTransports && normalizedKind != "http" {
				logger := opts.Logger
				if logger == nil {
					logger = slog.Default()
				}
				logger.Warn("acp.mcp.transport_skipped",
					"server", name,
					"transport", normalizedKind,
				)
				continue
			}
			out = append(out, map[string]any{"type": normalizedKind, "name": name, "url": url, "headers": acpPairs(server["headers"])})
		default:
			return nil, fmt.Errorf("MCP server %s has neither a command nor a URL", name)
		}
	}
	return out, nil
}

func resolveStdioMCPCommandPath(command, workDir string, env map[string]string) (string, bool) {
	trimmed := strings.TrimSpace(command)
	if trimmed == "" {
		return "", false
	}
	if filepath.IsAbs(trimmed) {
		return trimmed, true
	}
	// Relative paths containing a path separator (e.g. ./bin/mcp or
	// scripts/server) must resolve against the Operation's working directory
	// rather than the Daemon's process CWD or PATH.
	if strings.ContainsAny(trimmed, "/\\") {
		base := strings.TrimSpace(workDir)
		if base == "" || !filepath.IsAbs(base) {
			return "", false
		}
		joined := filepath.Clean(filepath.Join(base, trimmed))
		for _, candidate := range stdioExecutableCandidates(filepath.Dir(joined), filepath.Base(joined)) {
			info, err := os.Stat(candidate)
			if err != nil || info.IsDir() {
				continue
			}
			if runtime.GOOS != "windows" && info.Mode().Perm()&0o111 == 0 {
				continue
			}
			return candidate, true
		}
		return "", false
	}
	if pathVal := localworkspace.EnvLookup(env, "PATH"); pathVal != "" {
		for _, dir := range filepath.SplitList(pathVal) {
			if dir == "" || !filepath.IsAbs(dir) {
				continue
			}
			for _, candidate := range stdioExecutableCandidates(dir, trimmed) {
				info, err := os.Stat(candidate)
				if err != nil || info.IsDir() {
					continue
				}
				if runtime.GOOS != "windows" && info.Mode().Perm()&0o111 == 0 {
					continue
				}
				return candidate, true
			}
		}
	}
	resolved, err := exec.LookPath(trimmed)
	if err != nil {
		return "", false
	}
	abs, err := filepath.Abs(resolved)
	if err != nil || !filepath.IsAbs(abs) {
		return "", false
	}
	return abs, true
}

func stdioExecutableCandidates(dir, name string) []string {
	if runtime.GOOS != "windows" || filepath.Ext(name) != "" {
		return []string{filepath.Join(dir, name)}
	}
	return []string{
		filepath.Join(dir, name+".exe"),
		filepath.Join(dir, name+".cmd"),
		filepath.Join(dir, name+".bat"),
		filepath.Join(dir, name+".com"),
		filepath.Join(dir, name),
	}
}

const (
	antigravityTranscriptMaxScanBytes = 64 << 20
	antigravityACPLogMaxScanBytes     = 4 << 20
	antigravityExecutorErrorMarker    = "] agent executor error: "
)

var (
	antigravityHTTPStatusPattern = regexp.MustCompile(`(?:\bHTTP\s+|\(\s*code\s+|\bError\s+)([45][0-9]{2})\b`)
	antigravityRPCStatusPattern  = regexp.MustCompile(`\b(RESOURCE_EXHAUSTED|ResourceExhausted|UNAVAILABLE|Unavailable|INTERNAL|Internal|DEADLINE_EXCEEDED|DeadlineExceeded|UNAUTHENTICATED|Unauthenticated|PERMISSION_DENIED|PermissionDenied|NOT_FOUND|NotFound|FAILED_PRECONDITION|FailedPrecondition|INVALID_ARGUMENT|InvalidArgument|API_KEY_INVALID)\b`)
)

type antigravityMidTurnFailure struct {
	failureCode string
	diagnostics RuntimeFailureDiagnostics
	message     string
	fromACPLog  bool
}

func antigravityACPLogPath(runtimeHome string) string {
	clean := cleanAntigravityRuntimeHome(runtimeHome)
	if clean == "" {
		return ""
	}
	return localworkspace.AntigravityACPLogPath(clean)
}

func antigravityFileOffset(path string) int64 {
	if path == "" {
		return 0
	}
	info, err := os.Stat(path)
	if err != nil || info.Size() < 0 {
		return 0
	}
	return info.Size()
}

func antigravityInlineWarningChunk(chunk string) string {
	normalized := strings.ReplaceAll(chunk, "\r\n", "\n")
	if !strings.HasPrefix(normalized, "\n⚠ ") || !strings.HasSuffix(normalized, "\n") {
		return ""
	}
	return strings.TrimSpace(normalized)
}

func detectAntigravityMidTurnFailure(
	acpLogPath, sessionID string,
	acpLogOffset int64,
	lastMessageChunk, output string,
) (antigravityMidTurnFailure, bool) {
	inlineWarning := antigravityInlineWarningChunk(lastMessageChunk)
	if acpLogErr := readAntigravityACPLogExecutorError(acpLogPath, sessionID, acpLogOffset); acpLogErr != "" {
		// Corroborate with the turn's terminal inline warning chunk or empty
		// output so a recovered error (for example from a subagent or retry
		// before normal final text) does not fail a healthy reply.
		if inlineWarning != "" || strings.TrimSpace(output) == "" {
			failureCode, diag, _ := parseAntigravityExecutorError(acpLogErr)
			message := inlineWarning
			if message == "" {
				message = acpLogErr
			}
			return antigravityMidTurnFailure{
				failureCode: failureCode,
				diagnostics: diag,
				message:     message,
				fromACPLog:  true,
			}, true
		}
	}
	if acpLogPath == "" && inlineWarning != "" {
		if failureCode, diag, structured := parseAntigravityExecutorError(inlineWarning); structured {
			return antigravityMidTurnFailure{
				failureCode: failureCode,
				diagnostics: diag,
				message:     inlineWarning,
			}, true
		}
	}
	return antigravityMidTurnFailure{}, false
}

// readAntigravityACPLogExecutorError scans the acp.log delta written during the
// active turn for glog error entries recording an `agent executor error:`.
func readAntigravityACPLogExecutorError(logPath, sessionID string, startOffset int64) string {
	if logPath == "" {
		return ""
	}
	file, err := os.Open(logPath)
	if err != nil {
		return ""
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil || info.Size() <= 0 {
		return ""
	}
	size := info.Size()
	if startOffset < 0 || size < startOffset {
		startOffset = 0
	}
	remaining := size - startOffset
	if remaining <= 0 {
		return ""
	}
	skipFirstPartialLine := false
	if remaining > antigravityACPLogMaxScanBytes {
		startOffset = size - antigravityACPLogMaxScanBytes
		remaining = antigravityACPLogMaxScanBytes
		skipFirstPartialLine = true
	}
	if startOffset > 0 {
		if _, err := file.Seek(startOffset, io.SeekStart); err != nil {
			return ""
		}
	}
	reader := bufio.NewReader(io.LimitReader(file, remaining))
	if skipFirstPartialLine {
		if _, err := reader.ReadBytes('\n'); err != nil {
			return ""
		}
	}
	toolConfirmMarker := ""
	if sessionID != "" {
		toolConfirmMarker = "Tool confirmation for conversation " + sessionID
	}
	var lastErr string
	for {
		lineBytes, readErr := reader.ReadBytes('\n')
		if len(lineBytes) > 0 {
			line := strings.TrimRight(string(lineBytes), "\r\n")
			if len(line) >= 2 && line[0] == 'E' && line[1] >= '0' && line[1] <= '9' {
				if idx := strings.Index(line, antigravityExecutorErrorMarker); idx >= 0 {
					if detail := strings.TrimSpace(line[idx+len(antigravityExecutorErrorMarker):]); detail != "" {
						lastErr = detail
					}
				}
			} else if toolConfirmMarker != "" && strings.Contains(line, toolConfirmMarker) {
				lastErr = ""
			}
		}
		if readErr != nil {
			break
		}
	}
	return lastErr
}

func normalizeAntigravityRPCStatus(token string) string {
	switch token {
	case "RESOURCE_EXHAUSTED", "ResourceExhausted":
		return "RESOURCE_EXHAUSTED"
	case "UNAVAILABLE", "Unavailable":
		return "UNAVAILABLE"
	case "INTERNAL", "Internal":
		return "INTERNAL"
	case "DEADLINE_EXCEEDED", "DeadlineExceeded":
		return "DEADLINE_EXCEEDED"
	case "UNAUTHENTICATED", "Unauthenticated":
		return "UNAUTHENTICATED"
	case "PERMISSION_DENIED", "PermissionDenied":
		return "PERMISSION_DENIED"
	case "NOT_FOUND", "NotFound":
		return "NOT_FOUND"
	case "FAILED_PRECONDITION", "FailedPrecondition":
		return "FAILED_PRECONDITION"
	case "INVALID_ARGUMENT", "InvalidArgument":
		return "INVALID_ARGUMENT"
	case "API_KEY_INVALID":
		return "API_KEY_INVALID"
	default:
		return ""
	}
}

func parseAntigravityExecutorError(raw string) (string, RuntimeFailureDiagnostics, bool) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", RuntimeFailureDiagnostics{}, false
	}
	var (
		failureCode string
		diag        RuntimeFailureDiagnostics
		structured  bool
	)
	if apiErr, ok := ParseStructuredAPIError(trimmed); ok {
		structured = true
		failureCode, diag = ClassifyStructuredAPIError(apiErr)
		if diag.Code == "" && apiErr.Code != "" {
			diag.Code = apiErr.Code
		}
	}
	if diag.StatusCode == nil {
		if match := antigravityHTTPStatusPattern.FindStringSubmatch(trimmed); len(match) == 2 {
			if status, err := strconv.Atoi(match[1]); err == nil && isHTTPErrorStatus(int64(status)) {
				diag.StatusCode = intPointer(status)
				structured = true
			}
		}
	}
	rpcCode := ""
	if match := antigravityRPCStatusPattern.FindStringSubmatch(trimmed); len(match) == 2 {
		rpcCode = normalizeAntigravityRPCStatus(match[1])
	}
	if rpcCode != "" {
		structured = true
		if diag.Code == "" {
			diag.Code = rpcCode
		}
		if failureCode == "" {
			mappedCode, mappedDiag := ClassifyStructuredAPIError(StructuredAPIError{
				Code:       rpcCode,
				StatusCode: diag.StatusCode,
			})
			if mappedCode != "" {
				failureCode = mappedCode
			}
			if mappedDiag.Code != "" {
				diag.Code = mappedDiag.Code
			}
			if mappedDiag.StatusCode != nil && diag.StatusCode == nil {
				diag.StatusCode = mappedDiag.StatusCode
			}
		}
		if failureCode == "" {
			switch rpcCode {
			case "API_KEY_INVALID":
				failureCode = "authentication_required"
			case "DEADLINE_EXCEEDED":
				failureCode = "model_service_error"
			}
		}
	}
	if failureCode == "" && diag.StatusCode != nil {
		switch {
		case *diag.StatusCode == 429:
			failureCode = "rate_limited"
		case *diag.StatusCode == 401:
			failureCode = "authentication_required"
		case *diag.StatusCode >= 500 && *diag.StatusCode <= 599:
			failureCode = "model_service_error"
		}
	}
	return failureCode, diag, structured
}

func antigravityAppDataDir(runtimeHome string, env map[string]string) string {
	if clean := cleanAntigravityRuntimeHome(runtimeHome); clean != "" {
		return localworkspace.AntigravityAppDataDir(clean)
	}
	return localworkspace.AntigravityUserAppDataDir(env)
}
