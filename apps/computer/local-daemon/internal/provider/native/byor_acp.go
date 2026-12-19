package native

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
)

// BYORSpec describes one Bring-Your-Own-Runtime coding CLI driven over the
// Agent Client Protocol (ACP) stdio JSON-RPC 2.0 interface.
type BYORSpec struct {
	Kind              string
	DisplayName       string
	DefaultProgram    string
	FallbackPrograms  []string
	ACPArgs           []string
	SafePrefixArgs    []string
	SafeSuffixArgs    []string
	DefaultModelID    string
	DefaultModelLabel string
	APIKeyEnv         []string
	AuthMethodID      string
	SignInHint        string
}

// BYORSpecs lists the supported BYOR ACP Runtime adapters in canonical order.
var BYORSpecs = []BYORSpec{
	{
		Kind:              "gemini",
		DisplayName:       "Gemini CLI",
		DefaultProgram:    "gemini",
		ACPArgs:           []string{"--acp"},
		SafeSuffixArgs:    []string{"--approval-mode", "default"},
		DefaultModelID:    "gemini-default",
		DefaultModelLabel: "Gemini default",
		APIKeyEnv:         []string{"GEMINI_API_KEY", "GOOGLE_API_KEY"},
		AuthMethodID:      "gemini-api-key",
		SignInHint:        "Run gemini and sign in with Google, or set GEMINI_API_KEY",
	},
	{
		Kind:              "cursor",
		DisplayName:       "Cursor CLI",
		DefaultProgram:    "cursor-agent",
		ACPArgs:           []string{"acp"},
		SafePrefixArgs:    []string{"--sandbox", "enabled"},
		DefaultModelID:    "cursor-default",
		DefaultModelLabel: "Cursor default",
		APIKeyEnv:         []string{"CURSOR_API_KEY"},
		SignInHint:        "Run cursor-agent login, or set CURSOR_API_KEY",
	},
	{
		Kind:              "opencode",
		DisplayName:       "OpenCode",
		DefaultProgram:    "opencode",
		ACPArgs:           []string{"acp"},
		DefaultModelID:    "opencode-default",
		DefaultModelLabel: "OpenCode default",
		APIKeyEnv:         []string{"OPENCODE_API_KEY"},
		SignInHint:        "Run opencode auth login, or configure a provider key in OpenCode",
	},
	{
		Kind:              "hermes",
		DisplayName:       "Hermes",
		DefaultProgram:    "hermes",
		ACPArgs:           []string{"acp"},
		SafePrefixArgs:    []string{"--ignore-user-config", "--ignore-rules"},
		DefaultModelID:    "hermes-default",
		DefaultModelLabel: "Hermes default",
		APIKeyEnv:         []string{"HERMES_API_KEY"},
		SignInHint:        "Run hermes login, or configure your Hermes provider credentials",
	},
}

var byorSpecByKind = func() map[string]BYORSpec {
	m := make(map[string]BYORSpec, len(BYORSpecs))
	for _, spec := range BYORSpecs {
		m[spec.Kind] = spec
	}
	return m
}()

// LookupBYORSpec returns the ACP runtime specification for kind when supported.
func LookupBYORSpec(kind string) (BYORSpec, bool) {
	spec, ok := byorSpecByKind[kind]
	return spec, ok
}

// IsBYORACPRuntime reports whether kind is one of the BYOR ACP runtimes.
func IsBYORACPRuntime(kind string) bool {
	_, ok := byorSpecByKind[kind]
	return ok
}

// BYORACPArgs returns a copy of the CLI arguments used to start kind in ACP mode.
func BYORACPArgs(kind string) ([]string, bool) {
	spec, ok := byorSpecByKind[kind]
	if !ok {
		return nil, false
	}
	return append([]string(nil), spec.ACPArgs...), true
}

// BYORBuildLaunchArgs constructs the managed CLI launch arguments for a BYOR
// ACP runtime, injecting mandatory approval/sandbox flags and rejecting custom
// launch arguments and unsupported read_only_sweep invocations.
func BYORBuildLaunchArgs(kind string, spec RunSpec) ([]string, error) {
	byor, ok := byorSpecByKind[kind]
	if !ok {
		return nil, fmt.Errorf("BYOR runtime %q is unsupported", kind)
	}
	if spec.PermissionReviewer != nil && spec.PermissionReviewer.PolicyMode() == permission.PolicyModeReadOnlySweep {
		return nil, fmt.Errorf("LOOK_AROUND_RUNTIME_UNSUPPORTED: BYOR runtime %q does not support PolicyModeReadOnlySweep", kind)
	}
	if len(spec.ComputerArgs) > 0 || len(spec.AgentArgs) > 0 {
		return nil, fmt.Errorf("%s accepts no custom launch arguments", byor.DisplayName)
	}
	args := make([]string, 0, len(byor.SafePrefixArgs)+len(byor.ACPArgs)+len(byor.SafeSuffixArgs)+2)
	args = append(args, byor.SafePrefixArgs...)
	args = append(args, byor.ACPArgs...)
	args = append(args, byor.SafeSuffixArgs...)
	if kind == "opencode" && strings.TrimSpace(spec.Dir) != "" {
		args = append(args, "--cwd", spec.Dir)
	}
	return args, nil
}

// BYORProbeResult is the outcome of probing a BYOR ACP CLI for protocol
// handshake, authentication status, and selectable models.
type BYORProbeResult struct {
	AuthenticationRequired bool
	Models                 ModelList
}

func invocationEnvMap(entries []string) map[string]string {
	env := make(map[string]string, len(entries))
	for _, entry := range entries {
		if k, v, ok := strings.Cut(entry, "="); ok {
			env[k] = v
		}
	}
	return env
}

const (
	// byorProbeUsageSettle bounds how long ProbeBYORACP waits for an optional
	// asynchronous usage_update notification right after session/new.
	byorProbeUsageSettle = 75 * time.Millisecond
)

var (
	byorContextWindowsMu sync.RWMutex
	byorContextWindows   = map[string]int{}
)

func byorContextWindowKey(kind, modelID string) string {
	return strings.TrimSpace(kind) + "\x00" + strings.TrimSpace(modelID)
}

// RecordBYORContextWindow caches a positive context window discovered via ACP
// usage_update for a BYOR runtime model so subsequent catalog probes expose it.
func RecordBYORContextWindow(kind, modelID string, size int) {
	if size <= 0 || strings.TrimSpace(kind) == "" || strings.TrimSpace(modelID) == "" {
		return
	}
	byorContextWindowsMu.Lock()
	byorContextWindows[byorContextWindowKey(kind, modelID)] = size
	byorContextWindowsMu.Unlock()
}

// LookupBYORContextWindow returns the last discovered positive context window
// for a BYOR runtime model, or 0 when never observed.
func LookupBYORContextWindow(kind, modelID string) int {
	if strings.TrimSpace(kind) == "" || strings.TrimSpace(modelID) == "" {
		return 0
	}
	byorContextWindowsMu.RLock()
	size := byorContextWindows[byorContextWindowKey(kind, modelID)]
	byorContextWindowsMu.RUnlock()
	return size
}

type byorPromptUsage struct {
	InputTokens       int64 `json:"inputTokens"`
	OutputTokens      int64 `json:"outputTokens"`
	ThoughtTokens     int64 `json:"thoughtTokens"`
	CachedReadTokens  int64 `json:"cachedReadTokens"`
	CachedWriteTokens int64 `json:"cachedWriteTokens"`

	InputTokensSnake       int64 `json:"input_tokens"`
	OutputTokensSnake      int64 `json:"output_tokens"`
	ThoughtTokensSnake     int64 `json:"thought_tokens"`
	CachedReadTokensSnake  int64 `json:"cached_read_tokens"`
	CachedWriteTokensSnake int64 `json:"cached_write_tokens"`
}

func (u byorPromptUsage) resolved() (inTok, outTok, thoughtTok, cacheRead, cacheWrite int64) {
	inTok = max(u.InputTokens, 0)
	if inTok == 0 {
		inTok = max(u.InputTokensSnake, 0)
	}
	outTok = max(u.OutputTokens, 0)
	if outTok == 0 {
		outTok = max(u.OutputTokensSnake, 0)
	}
	thoughtTok = max(u.ThoughtTokens, 0)
	if thoughtTok == 0 {
		thoughtTok = max(u.ThoughtTokensSnake, 0)
	}
	cacheRead = max(u.CachedReadTokens, 0)
	if cacheRead == 0 {
		cacheRead = max(u.CachedReadTokensSnake, 0)
	}
	cacheWrite = max(u.CachedWriteTokens, 0)
	if cacheWrite == 0 {
		cacheWrite = max(u.CachedWriteTokensSnake, 0)
	}
	return inTok, outTok, thoughtTok, cacheRead, cacheWrite
}

func (u byorPromptUsage) nonzero() bool {
	inTok, outTok, thoughtTok, cacheRead, cacheWrite := u.resolved()
	return inTok > 0 || outTok > 0 || thoughtTok > 0 || cacheRead > 0 || cacheWrite > 0
}

func (u byorPromptUsage) count() TokenCount {
	inTok, outTok, thoughtTok, cacheRead, cacheWrite := u.resolved()
	return TokenCount{
		Input:      inTok,
		Output:     outTok + thoughtTok,
		CacheRead:  cacheRead,
		CacheWrite: cacheWrite,
		Reasoning:  thoughtTok,
	}
}

func parseBYORUsageUpdate(params json.RawMessage) (sessionID string, used *int64, size int, isUsageUpdate bool, isCommandsUpdate bool) {
	var envelope struct {
		SessionID string    `json:"sessionId"`
		Update    acpUpdate `json:"update"`
	}
	if json.Unmarshal(params, &envelope) != nil {
		return "", nil, 0, false, false
	}
	switch envelope.Update.SessionUpdate {
	case "usage_update":
		if parsedSize, ok := parseAntigravityContextWindow(envelope.Update.Size); ok && parsedSize > 0 {
			size = parsedSize
		}
		if envelope.Update.Used != nil && *envelope.Update.Used > 0 {
			val := *envelope.Update.Used
			used = &val
		}
		return envelope.SessionID, used, size, true, false
	case "available_commands_update":
		return envelope.SessionID, nil, 0, false, true
	default:
		return envelope.SessionID, nil, 0, false, false
	}
}

// ProbeBYORACP starts a BYOR ACP runtime, completes the ACP initialize
// handshake, opens an empty session to verify authentication, and extracts any
// models and optional usage_update context window advertised by the session.
func ProbeBYORACP(ctx context.Context, kind string, inv Invocation) (BYORProbeResult, error) {
	byor, ok := byorSpecByKind[kind]
	if !ok {
		return BYORProbeResult{}, fmt.Errorf("BYOR runtime %q is unsupported", kind)
	}
	envMap := invocationEnvMap(inv.Env)
	dir := strings.TrimSpace(envMap["HOME"])
	if dir == "" || !filepath.IsAbs(dir) {
		dir = os.TempDir()
	}

	var (
		probeMu       sync.Mutex
		probeSizeByID = map[string]int{}
		probeAnySize  int
		probeDone     bool
		probeNotify   = make(chan struct{}, 1)
	)
	signalProbe := func() {
		select {
		case probeNotify <- struct{}{}:
		default:
		}
	}
	proc, err := startBYORACPProcess(inv, byor, dir, func(_ *acpConn, frame acpFrame) {
		if frame.Method != "session/update" {
			return
		}
		sid, _, size, isUsage, isCmd := parseBYORUsageUpdate(frame.Params)
		if !isUsage && !isCmd {
			return
		}
		probeMu.Lock()
		if isUsage && size > 0 {
			if sid != "" {
				probeSizeByID[sid] = size
			}
			probeAnySize = size
			probeDone = true
		} else if isCmd {
			probeDone = true
		}
		probeMu.Unlock()
		signalProbe()
	}, nil)
	if err != nil {
		return BYORProbeResult{}, err
	}
	defer proc.stop()

	if _, err := acpInitialize(ctx, proc.conn); err != nil {
		return BYORProbeResult{}, err
	}
	raw, err := byorOpenSession(ctx, proc.conn, byor, envMap, func() (json.RawMessage, error) {
		return proc.conn.call(ctx, "session/new", map[string]any{
			"cwd":        dir,
			"mcpServers": []any{},
		})
	})
	if err != nil {
		if acpNeedsAuth(err) {
			return BYORProbeResult{AuthenticationRequired: true}, nil
		}
		return BYORProbeResult{}, err
	}
	var session acpSession
	if err := json.Unmarshal(raw, &session); err != nil {
		return BYORProbeResult{}, fmt.Errorf("%s returned invalid session payload: %w", byor.DisplayName, err)
	}

	// Give CLIs that emit usage_update asynchronously right after session/new a
	// brief bounded window without stalling silent CLIs.
	readDiscoveredSize := func() (int, bool) {
		probeMu.Lock()
		defer probeMu.Unlock()
		if session.SessionID != "" {
			if sz := probeSizeByID[session.SessionID]; sz > 0 {
				return sz, true
			}
		}
		if probeAnySize > 0 {
			return probeAnySize, true
		}
		return 0, probeDone
	}
	discoveredSize, settled := readDiscoveredSize()
	if !settled && discoveredSize == 0 {
		timer := time.NewTimer(byorProbeUsageSettle)
		select {
		case <-probeNotify:
		case <-proc.conn.closed:
		case <-ctx.Done():
		case <-timer.C:
		}
		timer.Stop()
		discoveredSize, _ = readDiscoveredSize()
	}

	return BYORProbeResult{
		Models: byorCatalogFromSession(byor, session, discoveredSize),
	}, nil
}

// DiscoverBYORModels lists selectable models from a BYOR ACP CLI.
func DiscoverBYORModels(ctx context.Context, kind string, inv Invocation) (ModelList, error) {
	res, err := ProbeBYORACP(ctx, kind, inv)
	if err != nil {
		return ModelList{}, err
	}
	if res.AuthenticationRequired {
		return ModelList{}, errors.New("Runtime authentication is required")
	}
	return res.Models, nil
}

func byorCatalogFromSession(byor BYORSpec, session acpSession, discoveredContextWindow int) ModelList {
	var models catalogModels
	var defaultID string
	if session.Models != nil {
		defaultID = strings.TrimSpace(session.Models.CurrentModelID)
		for _, entry := range session.Models.AvailableModels {
			id := strings.TrimSpace(entry.ModelID)
			if id == "" {
				continue
			}
			label := strings.TrimSpace(entry.Name)
			if label == "" {
				label = id
			}
			isDefault := defaultID != "" && id == defaultID
			cw := LookupBYORContextWindow(byor.Kind, id)
			if isDefault && discoveredContextWindow > 0 {
				cw = discoveredContextWindow
				RecordBYORContextWindow(byor.Kind, id, discoveredContextWindow)
			}
			models.add(ModelOption{
				ID:            id,
				Label:         label,
				Provider:      byor.Kind,
				Default:       isDefault,
				ContextWindow: cw,
			})
		}
	}
	for _, option := range session.ConfigOptions {
		if option.ID != "model" && option.Category != "model" {
			continue
		}
		current := strings.TrimSpace(option.CurrentValue)
		for _, opt := range option.Options {
			id := strings.TrimSpace(opt.Value)
			if id == "" {
				continue
			}
			label := strings.TrimSpace(opt.Name)
			if label == "" {
				label = id
			}
			isDefault := current != "" && id == current
			cw := LookupBYORContextWindow(byor.Kind, id)
			if isDefault && discoveredContextWindow > 0 {
				cw = discoveredContextWindow
				RecordBYORContextWindow(byor.Kind, id, discoveredContextWindow)
			}
			models.add(ModelOption{
				ID:            id,
				Label:         label,
				Provider:      byor.Kind,
				Default:       isDefault,
				ContextWindow: cw,
			})
		}
	}
	if len(models.models) == 0 {
		cw := LookupBYORContextWindow(byor.Kind, byor.DefaultModelID)
		if discoveredContextWindow > 0 {
			cw = discoveredContextWindow
			RecordBYORContextWindow(byor.Kind, byor.DefaultModelID, discoveredContextWindow)
		}
		models.add(ModelOption{
			ID:            byor.DefaultModelID,
			Label:         byor.DefaultModelLabel,
			Provider:      byor.Kind,
			Default:       true,
			ContextWindow: cw,
		})
	} else {
		hasDefault := false
		for i := range models.models {
			if models.models[i].Default {
				hasDefault = true
				if discoveredContextWindow > 0 && models.models[i].ContextWindow == 0 {
					models.models[i].ContextWindow = discoveredContextWindow
					RecordBYORContextWindow(byor.Kind, models.models[i].ID, discoveredContextWindow)
				}
				break
			}
		}
		if !hasDefault {
			models.models[0].Default = true
			if discoveredContextWindow > 0 && models.models[0].ContextWindow == 0 {
				models.models[0].ContextWindow = discoveredContextWindow
				RecordBYORContextWindow(byor.Kind, models.models[0].ID, discoveredContextWindow)
			}
		}
	}
	return ModelList{Models: models.models}
}

func byorHasAPIKey(byor BYORSpec, env map[string]string) bool {
	for _, key := range byor.APIKeyEnv {
		if strings.TrimSpace(env[key]) != "" {
			return true
		}
	}
	return false
}

func byorOpenSession(ctx context.Context, conn *acpConn, byor BYORSpec, env map[string]string, open func() (json.RawMessage, error)) (json.RawMessage, error) {
	raw, err := open()
	if !acpNeedsAuth(err) || byor.AuthMethodID == "" || !byorHasAPIKey(byor, env) {
		return raw, err
	}
	if _, authErr := conn.call(ctx, "authenticate", map[string]any{"methodId": byor.AuthMethodID}); authErr != nil {
		return nil, err
	}
	return open()
}

const (
	byorExitWait       = 500 * time.Millisecond
	byorTermWait       = time.Second
	byorKillWait       = 2 * time.Second
	byorGroupWait      = 3 * time.Second
	byorPipeDrain      = time.Second
	byorPipeGraceDrain = 50 * time.Millisecond
)

// byorTreeCheck replaces the process-tree emptiness check in tests.
var byorTreeCheck atomic.Pointer[func(*exec.Cmd, time.Duration) bool]

func byorTreeGone(cmd *exec.Cmd, budget time.Duration) bool {
	if check := byorTreeCheck.Load(); check != nil {
		return (*check)(cmd, budget)
	}
	return process.WaitEmpty(cmd, budget)
}

type byorACPProcess struct {
	cmd             *exec.Cmd
	stdin           *os.File
	stdout          *os.File
	pipeReader      *acpPipeReader
	conn            *acpConn
	cancel          context.CancelFunc
	lineageOpID     string
	workDir         string
	exited          chan struct{}
	waitErr         error
	stopOnce        sync.Once
	stopConfirmed   bool
	closeStdoutOnce sync.Once
}

func startBYORACPProcess(inv Invocation, byor BYORSpec, dir string, handle func(*acpConn, acpFrame), launchArgs []string) (*byorACPProcess, error) {
	stdinRead, stdinWrite, err := os.Pipe()
	if err != nil {
		return nil, err
	}
	stdoutRead, stdoutWrite, err := os.Pipe()
	if err != nil {
		_ = stdinRead.Close()
		_ = stdinWrite.Close()
		return nil, err
	}
	procCtx, cancel := context.WithCancel(context.Background())
	args := append([]string(nil), launchArgs...)
	if len(args) == 0 {
		args = append([]string(nil), byor.ACPArgs...)
	}
	cmd := ownedCommand(procCtx, inv, args...)
	cmd.Dir = dir
	cmd.WaitDelay = antigravityPipeDrain
	cmd.Stdin, cmd.Stdout, cmd.Stderr = stdinRead, stdoutWrite, nil
	startErr := process.Start(cmd)
	_ = stdinRead.Close()
	_ = stdoutWrite.Close()
	if startErr != nil {
		cancel()
		_ = stdinWrite.Close()
		_ = stdoutRead.Close()
		return nil, fmt.Errorf("%s could not be started: %w", byor.DisplayName, ExplainExecError(startErr))
	}
	p := &byorACPProcess{
		cmd:         cmd,
		stdin:       stdinWrite,
		stdout:      stdoutRead,
		pipeReader:  newACPPipeReader(stdoutRead),
		cancel:      cancel,
		lineageOpID: lineageOpIDFromEnvSlice(inv.Env),
		workDir:     dir,
		exited:      make(chan struct{}),
	}
	var conn *acpConn
	var wrappedHandle func(acpFrame)
	if handle != nil {
		wrappedHandle = func(frame acpFrame) {
			handle(conn, frame)
		}
	}
	conn = newACPConnWithLabel(stdinWrite, wrappedHandle, byor.DisplayName)
	p.conn = conn
	go func() {
		p.waitErr = process.Wait(cmd)
		close(p.exited)
	}()
	go func() {
		p.conn.serve(p.pipeReader)
		p.pipeReader.markClosed()
	}()
	return p, nil
}

func (p *byorACPProcess) closeStdout() {
	p.closeStdoutOnce.Do(func() {
		_ = p.stdout.Close()
	})
}

func (p *byorACPProcess) closeStdoutAsync() {
	go p.closeStdout()
}

func (p *byorACPProcess) stop() bool {
	if p == nil {
		return true
	}
	p.stopOnce.Do(func() {
		p.stopConfirmed = p.stopTree()
	})
	return p.stopConfirmed
}

func (p *byorACPProcess) stopTree() bool {
	go func() { _ = p.stdin.Close() }()
	exited := acpWait(p.exited, byorExitWait)
	if !exited {
		_ = process.Signal(p.cmd, syscall.SIGTERM)
		exited = acpWait(p.exited, byorTermWait)
		if !exited {
			_ = process.Signal(p.cmd, syscall.SIGKILL)
			p.closeStdoutAsync()
			exited = acpWait(p.exited, byorKillWait)
		}
	}
	confirmed := false
	if exited {
		confirmed = byorTreeGone(p.cmd, 100*time.Millisecond)
		if !confirmed {
			_ = process.Signal(p.cmd, syscall.SIGKILL)
			confirmed = byorTreeGone(p.cmd, byorGroupWait)
		}
	} else {
		_ = process.Signal(p.cmd, syscall.SIGKILL)
	}
	if p.lineageOpID != "" {
		_ = process.ReapOperationLineage(p.lineageOpID, p.workDir)
	}
	if !confirmed {
		p.closeStdoutAsync()
		acpWait(p.conn.closed, byorPipeDrain)
		return false
	}
	if acpWait(p.conn.closed, byorPipeGraceDrain) {
		p.closeStdout()
	} else {
		p.closeStdoutAsync()
		acpWait(p.conn.closed, byorPipeDrain)
	}
	p.cancel()
	process.Release(p.cmd)
	return true
}

type byorACPRuntime struct {
	spec    BYORSpec
	profile Profile
}

func newBYORACPRuntime(kind string, profile Profile) (Runtime, error) {
	byor, ok := byorSpecByKind[kind]
	if !ok {
		return nil, fmt.Errorf("native runtime %q is unsupported", kind)
	}
	return &byorACPRuntime{spec: byor, profile: profile}, nil
}

func (r *byorACPRuntime) resolveProgram() (string, error) {
	program := strings.TrimSpace(r.profile.Program)
	if program != "" {
		if filepath.IsAbs(program) {
			return program, nil
		}
		return exec.LookPath(program)
	}
	candidates := append([]string{r.spec.DefaultProgram}, r.spec.FallbackPrograms...)
	var lastErr error
	for _, candidate := range candidates {
		resolved, err := exec.LookPath(candidate)
		if err == nil {
			return resolved, nil
		}
		lastErr = err
	}
	if lastErr != nil {
		return "", lastErr
	}
	return "", fmt.Errorf("%s executable not found", r.spec.DisplayName)
}

func (r *byorACPRuntime) Start(ctx context.Context, prompt string, spec RunSpec) (*Run, error) {
	if spec.PrepareOnly {
		return nil, ErrProviderPrepareNotEligible
	}
	if permission.PolicyModeFromEnv(r.profile.Env) == permission.PolicyModeReadOnlySweep ||
		(spec.PermissionReviewer != nil && spec.PermissionReviewer.PolicyMode() == permission.PolicyModeReadOnlySweep) {
		return nil, fmt.Errorf("LOOK_AROUND_RUNTIME_UNSUPPORTED: BYOR runtime %q does not support PolicyModeReadOnlySweep", r.spec.Kind)
	}
	if spec.AssignSessionID != "" {
		return nil, fmt.Errorf("%s names its own sessions", r.spec.DisplayName)
	}
	launchArgs, err := BYORBuildLaunchArgs(r.spec.Kind, spec)
	if err != nil {
		return nil, err
	}
	if spec.Dir == "" || !filepath.IsAbs(spec.Dir) {
		return nil, fmt.Errorf("%s requires an absolute working directory", r.spec.DisplayName)
	}
	if strings.TrimSpace(prompt) == "" {
		return nil, fmt.Errorf("%s requires a non-empty prompt", r.spec.DisplayName)
	}
	mcpServers, err := acpMCPServers(mcpNamespace(spec.MCPServers))
	if err != nil {
		return nil, err
	}
	program, err := r.resolveProgram()
	if err != nil {
		return nil, err
	}
	var releaseTemp func() error
	if r.profile.RetainProcessTemp != nil {
		if releaseTemp, err = r.profile.RetainProcessTemp(); err != nil {
			return nil, fmt.Errorf("%s process temp directory could not be retained: %w", r.spec.DisplayName, err)
		}
	}

	turn := &byorACPTurn{
		spec:        r.spec,
		profile:     r.profile,
		runSpec:     spec,
		events:      make(chan Event, antigravityEventBuffer),
		outcome:     make(chan Outcome, 1),
		tools:       map[string]BackgroundTool{},
		requests:    newModelRequestClock(GranularityDelta),
		releaseTemp: releaseTemp,
	}
	runCtx, cancel := budgetContext(ctx, spec.Budget)
	turn.runCtx = runCtx
	turn.cancel = cancel

	inv := profileInvocation(program, nil, r.profile.Env).WithSandbox(r.profile.SandboxPolicy, r.profile.SandboxApplyOptions, r.profile.OnSandboxCleanup)
	proc, err := startBYORACPProcess(inv, r.spec, spec.Dir, turn.handleFrame, launchArgs)
	if err != nil {
		cancel()
		if releaseTemp != nil {
			_ = releaseTemp()
		}
		return nil, err
	}
	turn.proc = proc
	spec.Readiness.spawned()
	spec.Readiness.session(spec.ResumeID != "")
	go turn.drive(prompt, mcpServers)
	return &Run{Events: turn.events, Outcome: turn.outcome}, nil
}

type byorACPTurn struct {
	spec        BYORSpec
	profile     Profile
	runSpec     RunSpec
	runCtx      context.Context
	cancel      context.CancelFunc
	proc        *byorACPProcess
	events      chan Event
	outcome     chan Outcome
	releaseTemp func() error

	emitMu       sync.RWMutex
	eventsClosed bool

	mu                        sync.Mutex
	textID                    string
	output                    strings.Builder
	sawActivity               bool
	tools                     map[string]BackgroundTool
	transcript                acpTranscriptBuffer
	requests                  *modelRequestClock
	sessionID                 string
	activeModel               string
	switchingModel            bool
	prompting                 bool
	discoveredContextWindow   int
	pendingContextWindowBySID map[string]int
	pendingContextWindowAnon  int
	latestUsedTokens          *int64
	toolCallCount             int
}

func (t *byorACPTurn) transcriptSnapshot() []permission.TranscriptEntry {
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.transcript.snapshot()
}

func (t *byorACPTurn) emit(event Event) {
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

func (t *byorACPTurn) closeEvents() {
	t.emitMu.Lock()
	if !t.eventsClosed {
		t.eventsClosed = true
		close(t.events)
	}
	t.emitMu.Unlock()
}

func (t *byorACPTurn) handleFrame(conn *acpConn, frame acpFrame) {
	switch frame.Method {
	case "session/update":
		t.handleSessionUpdate(frame.Params)
	case "session/request_permission":
		if len(frame.ID) > 0 {
			go t.handlePermissionRequest(conn, frame.ID, frame.Params)
		}
	default:
		if len(frame.ID) > 0 && conn != nil {
			_ = conn.respondError(frame.ID, -32601, "method not supported")
		}
	}
}

func (t *byorACPTurn) handlePermissionRequest(conn *acpConn, id json.RawMessage, params json.RawMessage) {
	var req struct {
		ToolCall acpUpdate             `json:"toolCall"`
		Options  []acpPermissionOption `json:"options"`
	}
	if json.Unmarshal(params, &req) != nil || len(req.Options) == 0 {
		if conn != nil {
			_ = conn.respond(id, acpPermissionOutcome(nil, false))
		}
		return
	}
	allow := false
	if reviewer := t.runSpec.PermissionReviewer; reviewer != nil {
		toolName := antigravityToolName(req.ToolCall)
		input := normalizeToolInput(antigravityInput(req.ToolCall.RawInput))
		isCmd := isACPCommandCall(req.ToolCall, toolName, input)
		prepared := prepareToolReview(
			t.spec.Kind,
			req.ToolCall,
			toolName,
			isCmd,
			input,
			t.runSpec.Dir,
			reviewer,
			t.transcriptSnapshot(),
		)
		if !prepared.localDeny {
			verdict := reviewer.Review(t.runCtx, prepared.request)
			allow = verdict.Decision == permission.Allow
		}
	}
	if conn != nil {
		_ = conn.respond(id, acpPermissionOutcome(req.Options, allow))
	}
}

func (t *byorACPTurn) handleSessionUpdate(params json.RawMessage) {
	var envelope struct {
		SessionID string    `json:"sessionId"`
		Update    acpUpdate `json:"update"`
	}
	if json.Unmarshal(params, &envelope) != nil {
		return
	}
	update := envelope.Update
	rawSize := envelope.Update.Size
	observed := time.Now()
	if update.SessionUpdate == "usage_update" {
		size, hasSize := parseAntigravityContextWindow(rawSize)
		sid := strings.TrimSpace(envelope.SessionID)
		t.mu.Lock()
		if t.sessionID != "" {
			if sid != "" && sid != t.sessionID {
				t.mu.Unlock()
				return
			}
			if hasSize && size > 0 && !t.switchingModel {
				t.discoveredContextWindow = size
				if t.activeModel != "" {
					RecordBYORContextWindow(t.spec.Kind, t.activeModel, size)
				}
			}
		} else if hasSize && size > 0 && !t.switchingModel {
			// Isolate pre-bind context window sizes by sessionId so a foreign
			// session or failed session/load cannot pollute a new session.
			if sid != "" {
				if t.pendingContextWindowBySID == nil {
					t.pendingContextWindowBySID = map[string]int{}
				}
				t.pendingContextWindowBySID[sid] = size
			} else {
				t.pendingContextWindowAnon = size
			}
		}
		if t.prompting && update.Used != nil {
			if *update.Used > 0 {
				used := *update.Used
				t.latestUsedTokens = &used
			} else {
				t.latestUsedTokens = nil
			}
		}
		t.mu.Unlock()
		return
	}
	t.mu.Lock()
	prompting := t.prompting
	t.mu.Unlock()
	if !prompting {
		return
	}
	switch update.SessionUpdate {
	case "agent_message_chunk":
		text := acpContentText(update.Content, "user")
		if text == "" {
			return
		}
		if t.requests != nil {
			t.requests.item("", observed)
		}
		t.mu.Lock()
		if t.textID == "" {
			t.textID = t.spec.Kind + "-text-" + piRandomHex(12)
			t.output.Reset()
		}
		id := t.textID
		t.sawActivity = true
		t.output.WriteString(text)
		t.transcript.appendAssistantChunk(text)
		t.mu.Unlock()
		t.emit(Event{Kind: EventText, ObservedAt: observed, ID: id, ModelMessageID: update.MessageID, Body: text})
	case "agent_thought_chunk":
		if text := acpContentText(update.Content, ""); text != "" {
			if t.requests != nil {
				t.requests.item("", observed)
			}
			t.mu.Lock()
			t.sawActivity = true
			t.mu.Unlock()
			t.emit(Event{Kind: EventReasoning, ObservedAt: observed, ModelMessageID: update.MessageID, Body: text})
		}
	case "tool_call":
		if t.requests != nil {
			t.requests.item("", observed)
		}
		toolName := antigravityToolName(update)
		callID := antigravityInvocationID(update.ToolCallID)
		t.mu.Lock()
		t.sawActivity = true
		t.toolCallCount++
		t.textID = ""
		t.tools[update.ToolCallID] = BackgroundTool{CallID: callID, ToolName: toolName, StartedAt: observed}
		t.transcript.appendToolCall(toolName, update.RawInput)
		t.mu.Unlock()
		t.emit(Event{
			Kind:          EventToolCall,
			ObservedAt:    observed,
			ToolName:      toolName,
			InvocationID:  callID,
			Input:         antigravityInput(update.RawInput),
			ActivityKind:  antigravityActivity(toolName, update.Kind),
			ActivityTitle: update.Title,
		})
		t.emitToolResult(update, observed)
	case "tool_call_update":
		t.emitToolResult(update, observed)
	}
}

func (t *byorACPTurn) emitToolResult(update acpUpdate, observed time.Time) {
	if update.Status != "completed" && update.Status != "failed" {
		return
	}
	t.mu.Lock()
	bgTool, open := t.tools[update.ToolCallID]
	delete(t.tools, update.ToolCallID)
	t.mu.Unlock()
	if !open {
		return
	}
	output := acpToolOutput(update.Content)
	if output == "" && len(update.RawOutput) > 0 && string(update.RawOutput) != "null" {
		output = piText(update.RawOutput)
	}
	t.mu.Lock()
	t.transcript.appendToolResult(bgTool.ToolName, output)
	t.mu.Unlock()
	t.emit(Event{
		Kind:         EventToolOutput,
		ObservedAt:   observed,
		Status:       antigravityToolStatus(update),
		InvocationID: antigravityInvocationID(update.ToolCallID),
		Output:       output,
	})
}

func byorComposePrompt(prompt string, spec RunSpec, resumed bool) string {
	if resumed {
		return prompt
	}
	var sections []string
	if spec.BaseInstructions != nil && strings.TrimSpace(*spec.BaseInstructions) != "" {
		sections = append(sections, strings.TrimSpace(*spec.BaseInstructions))
	} else if strings.TrimSpace(spec.SystemPrompt) != "" {
		sections = append(sections, strings.TrimSpace(spec.SystemPrompt))
	}
	if spec.DeveloperInstructions != nil && strings.TrimSpace(*spec.DeveloperInstructions) != "" {
		sections = append(sections, strings.TrimSpace(*spec.DeveloperInstructions))
	}
	if len(sections) == 0 {
		return prompt
	}
	return strings.Join(sections, "\n\n") + "\n\n" + prompt
}

func (t *byorACPTurn) drive(prompt string, mcpServers []any) {
	started := time.Now()
	outcome := t.exchange(prompt, mcpServers)
	outcome.ElapsedMs = time.Since(started).Milliseconds()
	t.cancel()
	confirmed := t.proc.stop()
	outcome.ExitConfirmed = confirmed
	outcome.ExitUnconfirmed = !confirmed
	if confirmed && t.releaseTemp != nil {
		_ = t.releaseTemp()
	}
	t.closeEvents()
	t.outcome <- outcome
	close(t.outcome)
}

func (t *byorACPTurn) exchange(prompt string, mcpServers []any) Outcome {
	if _, err := acpInitialize(t.runCtx, t.proc.conn); err != nil {
		code, diag := acpErrorFailure(err)
		return Outcome{Status: statusFailed, FailureCode: code, Diagnostics: diag, Error: t.spec.DisplayName + " initialize failed: " + err.Error()}
	}

	var session acpSession
	resumed := false
	if t.runSpec.ResumeID != "" {
		raw, err := byorOpenSession(t.runCtx, t.proc.conn, t.spec, t.profile.Env, func() (json.RawMessage, error) {
			return t.proc.conn.call(t.runCtx, "session/load", map[string]any{
				"sessionId":  t.runSpec.ResumeID,
				"cwd":        t.runSpec.Dir,
				"mcpServers": mcpServers,
			})
		})
		if err == nil {
			_ = json.Unmarshal(raw, &session)
			if session.SessionID == "" {
				session.SessionID = t.runSpec.ResumeID
			}
			resumed = true
		} else {
			t.mu.Lock()
			t.discoveredContextWindow = 0
			clear(t.pendingContextWindowBySID)
			t.pendingContextWindowAnon = 0
			t.mu.Unlock()
			if t.runSpec.ResumeRequired {
				return Outcome{Status: statusFailed, ResumeRefused: true, Error: t.spec.DisplayName + " session resume failed: " + err.Error()}
			}
		}
	}

	if session.SessionID == "" {
		raw, err := byorOpenSession(t.runCtx, t.proc.conn, t.spec, t.profile.Env, func() (json.RawMessage, error) {
			return t.proc.conn.call(t.runCtx, "session/new", map[string]any{
				"cwd":        t.runSpec.Dir,
				"mcpServers": mcpServers,
			})
		})
		if err != nil {
			code, diag := acpErrorFailure(err)
			return Outcome{Status: statusFailed, FailureCode: code, Diagnostics: diag, Error: t.spec.DisplayName + " session/new failed: " + err.Error()}
		}
		if err := json.Unmarshal(raw, &session); err != nil || session.SessionID == "" {
			return Outcome{Status: statusFailed, Error: t.spec.DisplayName + " returned no session ID"}
		}
	}

	initialModel := byorSessionCurrentModel(session)
	model := strings.TrimSpace(t.runSpec.Model)
	needsSwitch := model != "" && model != t.spec.DefaultModelID &&
		(initialModel == "" || !strings.EqualFold(model, initialModel))
	t.mu.Lock()
	t.sessionID = session.SessionID
	if preSize := t.pendingContextWindowBySID[session.SessionID]; preSize > 0 {
		t.discoveredContextWindow = preSize
	} else if t.pendingContextWindowAnon > 0 {
		t.discoveredContextWindow = t.pendingContextWindowAnon
	} else {
		t.discoveredContextWindow = 0
	}
	clear(t.pendingContextWindowBySID)
	t.pendingContextWindowAnon = 0
	if t.discoveredContextWindow > 0 && initialModel != "" {
		RecordBYORContextWindow(t.spec.Kind, initialModel, t.discoveredContextWindow)
	}
	if needsSwitch {
		t.switchingModel = true
		t.discoveredContextWindow = 0
		t.activeModel = ""
	}
	t.mu.Unlock()

	var switchErr error
	if model != "" && model != t.spec.DefaultModelID {
		if _, err := t.proc.conn.call(t.runCtx, "session/set_config_option", map[string]any{
			"sessionId": session.SessionID,
			"configId":  "model",
			"value":     model,
		}); err != nil {
			_, switchErr = t.proc.conn.call(t.runCtx, "session/set_model", map[string]any{
				"sessionId": session.SessionID,
				"modelId":   model,
			})
		}
	}

	usageModel := model
	if usageModel == "" || usageModel == t.spec.DefaultModelID {
		if initialModel != "" {
			usageModel = initialModel
		}
	}
	if needsSwitch && switchErr != nil && initialModel != "" {
		usageModel = initialModel
	}
	if usageModel == "" {
		usageModel = t.spec.DefaultModelID
	}
	windowModelKnown := !needsSwitch || switchErr == nil || initialModel != ""
	t.mu.Lock()
	t.switchingModel = false
	if needsSwitch {
		// Discard any pre-switch usage_update.size sent for initialModel
		// before the model switch completed; only post-switch updates apply.
		t.discoveredContextWindow = 0
	}
	if windowModelKnown {
		t.activeModel = usageModel
		if !needsSwitch && t.discoveredContextWindow > 0 {
			RecordBYORContextWindow(t.spec.Kind, usageModel, t.discoveredContextWindow)
		}
	} else {
		t.activeModel = ""
	}
	t.mu.Unlock()

	turnID := t.spec.Kind + "-turn-" + piRandomHex(8)
	t.emit(Event{Kind: EventStatus, SentAt: time.Now(), SessionID: session.SessionID, TurnID: turnID})

	effectivePrompt := byorComposePrompt(prompt, t.runSpec, resumed)
	t.mu.Lock()
	t.prompting = true
	t.toolCallCount = 0
	t.latestUsedTokens = nil
	t.output.Reset()
	t.textID = ""
	t.sawActivity = false
	clear(t.tools)
	t.mu.Unlock()
	if t.requests != nil {
		t.requests.begin("", time.Now())
	}
	rawPrompt, err := t.proc.conn.call(t.runCtx, "session/prompt", map[string]any{
		"sessionId": session.SessionID,
		"prompt":    []any{map[string]any{"type": "text", "text": effectivePrompt}},
	})
	if err != nil {
		t.mu.Lock()
		t.prompting = false
		t.mu.Unlock()
		if errors.Is(err, context.Canceled) {
			return Outcome{Status: statusAborted, SessionID: session.SessionID, TurnID: turnID, Error: t.spec.DisplayName + " turn was cancelled"}
		}
		if errors.Is(err, context.DeadlineExceeded) {
			return Outcome{Status: statusTimeout, SessionID: session.SessionID, TurnID: turnID, Error: t.spec.DisplayName + " turn timed out"}
		}
		code, diag := acpErrorFailure(err)
		return Outcome{Status: statusFailed, SessionID: session.SessionID, TurnID: turnID, FailureCode: code, Diagnostics: diag, Error: t.spec.DisplayName + " session/prompt failed: " + err.Error()}
	}

	var promptRes struct {
		StopReason string           `json:"stopReason"`
		Usage      *byorPromptUsage `json:"usage"`
	}
	_ = json.Unmarshal(rawPrompt, &promptRes)

	t.mu.Lock()
	t.prompting = false
	output := t.output.String()
	latestUsed := t.latestUsedTokens
	discoveredSize := t.discoveredContextWindow
	activeModel := t.activeModel
	toolCalls := t.toolCallCount
	t.mu.Unlock()
	if discoveredSize > 0 && activeModel != "" {
		RecordBYORContextWindow(t.spec.Kind, activeModel, discoveredSize)
	}

	var observedUsed int64
	if latestUsed != nil && *latestUsed > 0 {
		observedUsed = *latestUsed
	}
	contextWindow := int64(discoveredSize)
	if contextWindow == 0 && activeModel != "" {
		contextWindow = int64(LookupBYORContextWindow(t.spec.Kind, activeModel))
	}

	var usageMap, lastUsageMap map[string]TokenCount
	if promptRes.Usage != nil && promptRes.Usage.nonzero() {
		count := promptRes.Usage.count()
		usageMap = map[string]TokenCount{usageModel: count}
		switch {
		case acpPromptUsageMatchesSingleStep(count, observedUsed, toolCalls, contextWindow):
			lastUsageMap = map[string]TokenCount{usageModel: count}
			if t.requests != nil {
				now := time.Now()
				msgID := ""
				if observedUsed > 0 {
					msgID = "usage-verified-step-1"
				}
				resp := t.requests.respond(ModelResponse{Model: usageModel, MessageID: msgID, Usage: count}, now)
				t.emit(Event{Kind: EventModelResponse, ObservedAt: now, Response: &resp})
			}
		case observedUsed > 0 && !tokenCountExceedsContextWindow(TokenCount{Input: observedUsed}, contextWindow):
			usedCount := TokenCount{Input: observedUsed}
			lastUsageMap = map[string]TokenCount{usageModel: usedCount}
			if t.requests != nil {
				now := time.Now()
				resp := t.requests.respond(ModelResponse{Model: usageModel, Usage: usedCount}, now)
				t.emit(Event{Kind: EventModelResponse, ObservedAt: now, Response: &resp})
			}
		}
	} else if observedUsed > 0 {
		count := TokenCount{Input: observedUsed}
		usageMap = map[string]TokenCount{usageModel: count}
		if !tokenCountExceedsContextWindow(count, contextWindow) {
			lastUsageMap = map[string]TokenCount{usageModel: count}
			if t.requests != nil {
				now := time.Now()
				resp := t.requests.respond(ModelResponse{Model: usageModel, Usage: count}, now)
				t.emit(Event{Kind: EventModelResponse, ObservedAt: now, Response: &resp})
			}
		}
	}

	switch promptRes.StopReason {
	case "", "end_turn":
		return Outcome{Status: statusCompleted, SessionID: session.SessionID, TurnID: turnID, Output: output, Usage: usageMap, LastUsage: lastUsageMap}
	case "cancelled":
		return Outcome{Status: statusAborted, SessionID: session.SessionID, TurnID: turnID, Output: output, Usage: usageMap, LastUsage: lastUsageMap, Error: t.spec.DisplayName + " turn was cancelled"}
	default:
		return Outcome{Status: statusFailed, SessionID: session.SessionID, TurnID: turnID, Output: output, Usage: usageMap, LastUsage: lastUsageMap, Error: t.spec.DisplayName + " stopped the turn: " + promptRes.StopReason}
	}
}
