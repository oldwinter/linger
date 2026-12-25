package native

import (
	"bytes"
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/redact"
	localworkspace "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
	"github.com/simplexai-labs/linger/secguard-go/airgap"
	"github.com/simplexai-labs/linger/secguard-go/networkactivity"
)

// BYORSpec describes one Bring-Your-Own-Runtime coding CLI driven over the
// Agent Client Protocol (ACP) stdio JSON-RPC 2.0 interface.
type BYORSpec struct {
	Kind                string
	DisplayName         string
	DefaultProgram      string
	FallbackPrograms    []string
	ACPArgs             []string
	SafePrefixArgs      []string
	SafeSuffixArgs      []string
	DefaultModelID      string
	DefaultModelLabel   string
	APIKeyEnv           []string
	AuthMethodID        string
	SignInHint          string
	ResumePreference    string
	AbsoluteMCPCommands bool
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
	{
		Kind:                "dsh",
		DisplayName:         "DeepSeek Harness",
		DefaultProgram:      "dsh",
		ACPArgs:             []string{"--profile", "acp"},
		DefaultModelID:      DSHDefaultModelID,
		DefaultModelLabel:   "DeepSeek Harness default",
		APIKeyEnv:           []string{"DEEPSEEK_API_KEY"},
		SignInHint:          "Run dsh login, or set DEEPSEEK_API_KEY",
		ResumePreference:    "resume",
		AbsoluteMCPCommands: true,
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
		if kind != "dsh" || !localworkspace.DSHBridgeAvailable() {
			return nil, fmt.Errorf("LOOK_AROUND_RUNTIME_UNSUPPORTED: BYOR runtime %q does not support PolicyModeReadOnlySweep", kind)
		}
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
	AvailableCommands      []RuntimeCommand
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

func parseBYORUsageUpdate(params json.RawMessage) (sessionID string, used *int64, size int, isUsageUpdate bool, isCommandsUpdate bool, commands []RuntimeCommand) {
	var envelope struct {
		SessionID string    `json:"sessionId"`
		Update    acpUpdate `json:"update"`
	}
	if json.Unmarshal(params, &envelope) != nil {
		return "", nil, 0, false, false, nil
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
		return envelope.SessionID, used, size, true, false, nil
	case "available_commands_update":
		return envelope.SessionID, nil, 0, false, true, parseACPAvailableCommands(envelope.Update.AvailableCommands)
	default:
		return envelope.SessionID, nil, 0, false, false, nil
	}
}

// ProbeBYORACP starts a BYOR ACP runtime, completes the ACP initialize
// handshake, opens an empty session to verify authentication, and extracts any
// models and optional usage_update context window advertised by the session.
func ProbeBYORACP(ctx context.Context, kind string, inv Invocation) (BYORProbeResult, error) {
	if kind == "dsh" {
		return ProbeDSHACP(ctx, inv, "")
	}
	return probeBYORACPWithArgs(ctx, kind, inv, nil)
}

func parseNonEmptyACPSession(raw json.RawMessage) (acpSession, error) {
	var session acpSession
	if err := json.Unmarshal(raw, &session); err != nil {
		return acpSession{}, err
	}
	trimmed := strings.TrimSpace(session.SessionID)
	if trimmed == "" {
		return acpSession{}, errors.New("empty sessionId")
	}
	session.SessionID = trimmed
	return session, nil
}

func parseResumedACPSession(raw json.RawMessage, fallbackResumeID string) (acpSession, error) {
	trimmedRaw := bytes.TrimSpace(raw)
	if len(trimmedRaw) > 0 && string(trimmedRaw) != "null" {
		var fields map[string]json.RawMessage
		if err := json.Unmarshal(trimmedRaw, &fields); err != nil {
			return acpSession{}, err
		}
		if rawID, present := fields["sessionId"]; present {
			var sid string
			if err := json.Unmarshal(rawID, &sid); err != nil || strings.TrimSpace(sid) == "" {
				return acpSession{}, errors.New("empty sessionId")
			}
		}
		var session acpSession
		if err := json.Unmarshal(trimmedRaw, &session); err != nil {
			return acpSession{}, err
		}
		session.SessionID = strings.TrimSpace(session.SessionID)
		if session.SessionID == "" {
			session.SessionID = strings.TrimSpace(fallbackResumeID)
		}
		if session.SessionID == "" {
			return acpSession{}, errors.New("empty sessionId")
		}
		return session, nil
	}
	fallback := strings.TrimSpace(fallbackResumeID)
	if fallback == "" {
		return acpSession{}, errors.New("empty sessionId")
	}
	return acpSession{SessionID: fallback}, nil
}

func envLookupPresent(env map[string]string, key string) (string, bool) {
	if v, ok := env[key]; ok {
		return v, true
	}
	for k, v := range env {
		if strings.EqualFold(k, key) {
			return v, true
		}
	}
	return "", false
}

func lookPathInEnvironment(name string, env map[string]string) (string, error) {
	trimmed := strings.TrimSpace(name)
	if trimmed == "" {
		return "", errors.New("executable name is empty")
	}
	if filepath.IsAbs(trimmed) {
		return trimmed, nil
	}
	if strings.ContainsAny(trimmed, `/\`) {
		found, err := exec.LookPath(trimmed)
		if err != nil {
			return "", err
		}
		if abs, absErr := filepath.Abs(found); absErr == nil {
			return abs, nil
		}
		return found, nil
	}
	envPath, hasPath := envLookupPresent(env, "PATH")
	if !hasPath {
		found, err := exec.LookPath(trimmed)
		if err != nil {
			return "", err
		}
		if abs, absErr := filepath.Abs(found); absErr == nil {
			return abs, nil
		}
		return found, nil
	}
	if strings.TrimSpace(envPath) == "" {
		return "", &exec.Error{Name: trimmed, Err: exec.ErrNotFound}
	}
	if envPath == os.Getenv("PATH") {
		found, err := exec.LookPath(trimmed)
		if err != nil {
			return "", err
		}
		if abs, absErr := filepath.Abs(found); absErr == nil {
			return abs, nil
		}
		return found, nil
	}
	exts := []string{""}
	if runtime.GOOS == "windows" && filepath.Ext(trimmed) == "" {
		rawExt := localworkspace.EnvLookup(env, "PATHEXT")
		if rawExt == "" {
			rawExt = os.Getenv("PATHEXT")
		}
		if rawExt == "" {
			rawExt = ".COM;.EXE;.BAT;.CMD"
		}
		exts = nil
		for _, part := range strings.Split(rawExt, ";") {
			part = strings.TrimSpace(part)
			if part != "" {
				exts = append(exts, part)
			}
		}
		if len(exts) == 0 {
			exts = []string{".EXE", ".CMD", ".BAT"}
		}
	}
	for _, dir := range filepath.SplitList(envPath) {
		if strings.TrimSpace(dir) == "" {
			dir = "."
		}
		for _, ext := range exts {
			candidate := filepath.Join(dir, trimmed+ext)
			info, err := os.Stat(candidate)
			if err != nil || info.IsDir() {
				continue
			}
			if runtime.GOOS != "windows" && info.Mode()&0o111 == 0 {
				continue
			}
			if abs, absErr := filepath.Abs(candidate); absErr == nil {
				return abs, nil
			}
			return candidate, nil
		}
	}
	return "", &exec.Error{Name: trimmed, Err: exec.ErrNotFound}
}

// ResolveBYORProgram resolves the exact executable path for a BYOR ACP runtime
// using the exact same precedence as byorACPRuntime.Start: an explicit
// configured program (absolute or resolved on PATH) or the runtime's
// DefaultProgram and FallbackPrograms resolved on env["PATH"] (or process PATH).
func ResolveBYORProgram(kind, configuredProgram string, env map[string]string) (string, error) {
	byor, ok := byorSpecByKind[strings.ToLower(strings.TrimSpace(kind))]
	if !ok {
		return "", fmt.Errorf("native runtime %q is unsupported", kind)
	}
	program := strings.TrimSpace(configuredProgram)
	if program != "" {
		if filepath.IsAbs(program) {
			return program, nil
		}
		return lookPathInEnvironment(program, env)
	}
	candidates := append([]string{byor.DefaultProgram}, byor.FallbackPrograms...)
	var lastErr error
	for _, candidate := range candidates {
		resolved, err := lookPathInEnvironment(candidate, env)
		if err == nil {
			return resolved, nil
		}
		lastErr = err
	}
	if lastErr != nil {
		return "", lastErr
	}
	return "", fmt.Errorf("%s executable not found", byor.DisplayName)
}

func probeBYORACPWithArgs(ctx context.Context, kind string, inv Invocation, launchArgs []string) (BYORProbeResult, error) {
	return probeBYORACPWithArgsAndDefault(ctx, kind, inv, launchArgs, "", "", "")
}

func probeBYORACPWithArgsAndDefault(ctx context.Context, kind string, inv Invocation, launchArgs []string, fallbackDefaultID, expectedBridgeNonce, runtimeVersion string) (BYORProbeResult, error) {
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
		probeMu           sync.Mutex
		probeSizeByID     = map[string]int{}
		probeAnySize      int
		probeCommandsByID = map[string][]RuntimeCommand{}
		probeAnyCommands  []RuntimeCommand
		probeDone         bool
		probeNotify       = make(chan struct{}, 1)
		bridgeObserved    *dshBridgeReadyParams
	)
	expectedBridgeNonce = strings.TrimSpace(expectedBridgeNonce)
	if kind == "dsh" {
		if expectedBridgeNonce == "" {
			expectedBridgeNonce = strings.TrimSpace(localworkspace.EnvLookup(envMap, localworkspace.DSHBridgeNonceEnvKey))
		}
		for k := range envMap {
			if strings.EqualFold(k, localworkspace.DSHBridgeNonceEnvKey) {
				delete(envMap, k)
			}
		}
		inv = inv.WithEnvironment(envMap)
	}
	signalProbe := func() {
		select {
		case probeNotify <- struct{}{}:
		default:
		}
	}
	proc, err := startBYORACPProcess(inv, byor, dir, func(_ *acpConn, frame acpFrame) {
		if kind == "dsh" && frame.Method == localworkspace.DSHBridgeReadyMethod {
			if parsed, ok := parseDSHBridgeReadyParams(frame.Params); ok {
				probeMu.Lock()
				bridgeObserved = &parsed
				probeMu.Unlock()
				signalProbe()
			}
			return
		}
		if frame.Method != "session/update" {
			return
		}
		sid, _, size, isUsage, isCmd, cmds := parseBYORUsageUpdate(frame.Params)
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
			if len(cmds) > 0 {
				if sid != "" {
					probeCommandsByID[sid] = cmds
				}
				probeAnyCommands = cmds
			}
			probeDone = true
		}
		probeMu.Unlock()
		signalProbe()
	}, launchArgs)
	if err != nil {
		if kind == "dsh" {
			localworkspace.RevokeDSHBridgeVerification(inv.Program, runtimeVersion, "DeepSeek Harness probe subprocess failed to start")
		}
		return BYORProbeResult{}, err
	}
	defer proc.stop()

	caps, err := acpInitialize(ctx, proc.conn)
	if err != nil {
		if kind == "dsh" {
			localworkspace.RevokeDSHBridgeVerification(inv.Program, runtimeVersion, "ACP initialize failed before bridge verification")
		}
		return BYORProbeResult{}, err
	}
	effectiveDSHVersion := cmp.Or(strings.TrimSpace(runtimeVersion), strings.TrimSpace(caps.AgentVersion))
	raw, err := byorOpenSession(ctx, proc.conn, byor, envMap, func() (json.RawMessage, error) {
		return proc.conn.call(ctx, "session/new", map[string]any{
			"cwd":        dir,
			"mcpServers": []any{},
		})
	})
	if err != nil {
		if kind == "dsh" {
			localworkspace.RevokeDSHBridgeVerification(inv.Program, effectiveDSHVersion, "ACP session/new failed before bridge verification completed")
		}
		if acpNeedsAuth(err) {
			return BYORProbeResult{AuthenticationRequired: true}, nil
		}
		return BYORProbeResult{}, err
	}
	session, err := parseNonEmptyACPSession(raw)
	if err != nil {
		if kind == "dsh" {
			localworkspace.RevokeDSHBridgeVerification(inv.Program, effectiveDSHVersion, "ACP session/new returned missing or invalid sessionId")
		}
		return BYORProbeResult{}, fmt.Errorf("%s returned invalid session payload: %w", byor.DisplayName, err)
	}
	// Record live @lingerx/dsh-bridge readiness ONLY after the full probe
	// (initialize + session/new + valid session payload) AND live bridge
	// handshake have all succeeded, bound strictly to (program, runtimeVersion).
	if kind == "dsh" && expectedBridgeNonce != "" {
		probeMu.Lock()
		obs := bridgeObserved
		probeMu.Unlock()
		recordDSHBridgeLiveVerification(inv.Program, effectiveDSHVersion, expectedBridgeNonce, true, obs)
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

	probeMu.Lock()
	var discoveredCommands []RuntimeCommand
	if session.SessionID != "" && len(probeCommandsByID[session.SessionID]) > 0 {
		discoveredCommands = CloneRuntimeCommands(probeCommandsByID[session.SessionID])
	} else if len(probeAnyCommands) > 0 {
		discoveredCommands = CloneRuntimeCommands(probeAnyCommands)
	}
	probeMu.Unlock()

	return BYORProbeResult{
		Models:            byorCatalogFromSessionWithDefault(byor, session, discoveredSize, fallbackDefaultID),
		AvailableCommands: discoveredCommands,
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

// ACP categories describe intent, but only the advertised ID can be written.
func byorEffortOption(options []acpConfigOption) *acpConfigOption {
	for i := range options {
		opt := &options[i]
		if opt.ID == "reasoning_effort" || (opt.Category == "thought_level" && strings.TrimSpace(opt.ID) != "") {
			return opt
		}
	}
	return nil
}

// DSH advertises an empty string for provider default. OpenCode and Hermes
// advertise the literal "default". Keep the wire value for writes.
func byorEffortToken(value string) string {
	return strings.TrimSpace(cmp.Or(value, "default"))
}

func byorSessionEffortSupport(options []acpConfigOption) *EffortSupport {
	opt := byorEffortOption(options)
	if opt == nil {
		return nil
	}
	var efforts effortCatalog
	for _, choice := range opt.flattenedChoices() {
		val := byorEffortToken(choice.Value)
		if !ValidEffortToken(val) {
			continue
		}
		efforts.add(val, strings.TrimSpace(choice.Description))
	}
	return efforts.support(byorEffortToken(opt.CurrentValue))
}

func byorCatalogFromSession(byor BYORSpec, session acpSession, discoveredContextWindow int) ModelList {
	return byorCatalogFromSessionWithDefault(byor, session, discoveredContextWindow, "")
}

func byorCatalogFromSessionWithDefault(byor BYORSpec, session acpSession, discoveredContextWindow int, fallbackDefaultID string) ModelList {
	var models catalogModels
	var defaultID string
	sessionEffort := byorSessionEffortSupport(session.ConfigOptions)
	if session.Models != nil {
		defaultID = strings.TrimSpace(session.Models.CurrentModelID)
		if byor.Kind == "dsh" {
			if c, _, _, ok := DecodeDSHModelOptionValue(defaultID); ok {
				defaultID = c
			}
		}
		for _, entry := range session.Models.AvailableModels {
			id := strings.TrimSpace(entry.ModelID)
			if byor.Kind == "dsh" {
				if c, _, _, ok := DecodeDSHModelOptionValue(id); ok {
					id = c
				}
			}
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
				Effort:        sessionEffort,
				ContextWindow: cw,
			})
		}
	}
	for _, option := range session.ConfigOptions {
		if option.ID != "model" && option.Category != "model" {
			continue
		}
		current := strings.TrimSpace(option.CurrentValue)
		if byor.Kind == "dsh" {
			if c, _, _, ok := DecodeDSHModelOptionValue(current); ok {
				current = c
			}
		}
		for _, opt := range option.flattenedChoices() {
			rawVal := strings.TrimSpace(opt.Value)
			id := rawVal
			if byor.Kind == "dsh" {
				if c, _, _, ok := DecodeDSHModelOptionValue(rawVal); ok {
					id = c
				}
			}
			if id == "" {
				continue
			}
			label := strings.TrimSpace(opt.Name)
			if label == "" {
				label = id
			}
			isDefault := current != "" && (id == current || rawVal == option.CurrentValue)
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
				Effort:        sessionEffort,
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
			Effort:        sessionEffort,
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
		if !hasDefault && strings.TrimSpace(fallbackDefaultID) != "" {
			want := strings.TrimSpace(fallbackDefaultID)
			for i := range models.models {
				if strings.EqualFold(models.models[i].ID, want) {
					models.models[i].Default = true
					hasDefault = true
					if discoveredContextWindow > 0 && models.models[i].ContextWindow == 0 {
						models.models[i].ContextWindow = discoveredContextWindow
						RecordBYORContextWindow(byor.Kind, models.models[i].ID, discoveredContextWindow)
					}
					break
				}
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
	return ResolveBYORProgram(r.spec.Kind, r.profile.Program, r.profile.Env)
}

func (r *byorACPRuntime) Start(ctx context.Context, prompt string, spec RunSpec) (*Run, error) {
	if spec.PrepareOnly {
		return nil, ErrProviderPrepareNotEligible
	}
	readOnlySweep := permission.PolicyModeFromEnv(r.profile.Env) == permission.PolicyModeReadOnlySweep ||
		(spec.PermissionReviewer != nil && spec.PermissionReviewer.PolicyMode() == permission.PolicyModeReadOnlySweep)
	expectedProfileNonce := strings.TrimSpace(r.profile.DSHBridgeNonce)
	if expectedProfileNonce == "" {
		expectedProfileNonce = strings.TrimSpace(localworkspace.EnvLookup(r.profile.Env, localworkspace.DSHBridgeNonceEnvKey))
	}
	if readOnlySweep {
		if r.spec.Kind != "dsh" || !localworkspace.DSHBridgeAvailable() {
			return nil, fmt.Errorf("LOOK_AROUND_RUNTIME_UNSUPPORTED: BYOR runtime %q does not support PolicyModeReadOnlySweep", r.spec.Kind)
		}
		if strings.TrimSpace(localworkspace.EnvLookup(r.profile.Env, localworkspace.DSHOverlayPatchEnvKey)) == "" ||
			strings.TrimSpace(localworkspace.EnvLookup(r.profile.Env, localworkspace.DSHBridgeModuleEnvKey)) == "" ||
			expectedProfileNonce == "" ||
			strings.TrimSpace(localworkspace.EnvLookup(r.profile.Env, localworkspace.DSHBridgeReadOnlyEnvKey)) != "1" {
			return nil, fmt.Errorf("LOOK_AROUND_RUNTIME_UNSUPPORTED: DeepSeek Harness read_only_sweep requires @lingerx/dsh-bridge hard enforcement overlay")
		}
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
	childEnv := r.profile.Env
	dshHostPlugins := false
	dshEffectiveHome := ""
	dshOverlayPatchPath := ""
	dshBridgeExpectedNonce := ""
	if r.spec.Kind == "dsh" {
		if !readOnlySweep && strings.TrimSpace(localworkspace.EnvLookup(childEnv, localworkspace.DSHProfileNameEnvKey)) == "linger-acp" {
			for i := 0; i+1 < len(launchArgs); i++ {
				if launchArgs[i] == "--profile" {
					launchArgs[i+1] = "linger-acp"
					break
				}
			}
		}
		if patchPath := strings.TrimSpace(localworkspace.EnvLookup(childEnv, localworkspace.DSHOverlayPatchEnvKey)); patchPath != "" {
			launchArgs = append(launchArgs, "--patch", patchPath)
			dshOverlayPatchPath = patchPath
		}
		dshBridgeExpectedNonce = expectedProfileNonce
		hostHome := localworkspace.EnvLookup(childEnv, "HOME")
		if hostHome == "" {
			hostHome = localworkspace.EnvLookup(childEnv, "USERPROFILE")
		}
		dshEffectiveHome = localworkspace.ResolveHostDSHHome(childEnv, hostHome)
		dshHostPlugins = !readOnlySweep && strings.TrimSpace(localworkspace.EnvLookup(childEnv, localworkspace.DSHHostPluginsEnvKey)) == "1"
		sanitized := SanitizeDSHEnvironment(childEnv)
		for k := range sanitized {
			if strings.EqualFold(k, localworkspace.DSHOverlayPatchEnvKey) ||
				strings.EqualFold(k, localworkspace.DSHHostPluginsEnvKey) ||
				strings.EqualFold(k, localworkspace.DSHBridgeModuleEnvKey) ||
				strings.EqualFold(k, localworkspace.DSHBridgeReadOnlyEnvKey) ||
				strings.EqualFold(k, localworkspace.DSHBridgeNonceEnvKey) ||
				strings.EqualFold(k, localworkspace.DSHProfileNameEnvKey) {
				delete(sanitized, k)
			}
		}
		childEnv = sanitized
	}
	mcpServers, err := acpMCPServersWithOptions(mcpNamespace(spec.MCPServers), acpMCPOptions{
		AbsoluteStdioCommands:         r.spec.AbsoluteMCPCommands,
		SkipUnsupportedHTTPTransports: r.spec.Kind == "dsh",
		WorkDir:                       spec.Dir,
		Env:                           childEnv,
		Logger:                        r.profile.Logger,
	})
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

	dshRuntimeVersion := cmp.Or(strings.TrimSpace(r.profile.RuntimeVersion), strings.TrimSpace(spec.CodexVersion))
	turn := &byorACPTurn{
		spec:                   r.spec,
		profile:                r.profile,
		runSpec:                spec,
		events:                 make(chan Event, antigravityEventBuffer),
		outcome:                make(chan Outcome, 1),
		tools:                  map[byorToolCallKey]BackgroundTool{},
		toolCalls:              map[byorToolCallKey]acpUpdate{},
		requests:               newModelRequestClock(GranularityDelta),
		releaseTemp:            releaseTemp,
		dshProfileLeaseRelease: r.profile.DSHProfileLeaseRelease,
		dshProgram:             program,
		dshRuntimeVersion:      dshRuntimeVersion,
		dshHostPlugins:         dshHostPlugins,
		dshEffectiveHome:       dshEffectiveHome,
		dshOverlayPatchPath:    dshOverlayPatchPath,
		dshReadOnlySweep:       readOnlySweep,
		dshBridgeExpectedNonce: dshBridgeExpectedNonce,
	}
	runCtx, cancel := budgetContext(ctx, spec.Budget)
	turn.runCtx = runCtx
	turn.cancel = cancel

	inv := profileInvocation(program, nil, childEnv).WithSandbox(r.profile.SandboxPolicy, r.profile.SandboxApplyOptions, r.profile.OnSandboxCleanup)
	proc, err := startBYORACPProcess(inv, r.spec, spec.Dir, turn.handleFrame, launchArgs)
	if err != nil {
		if r.spec.Kind == "dsh" {
			localworkspace.RevokeDSHBridgeVerification(program, dshRuntimeVersion, "DeepSeek Harness process failed to start")
		}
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

type byorToolCallKey struct {
	sessionID  string
	toolCallID string
}

type byorPermissionSnapshot struct {
	toolCall   acpUpdate
	options    []acpPermissionOption
	transcript []permission.TranscriptEntry
}

func cloneACPUpdate(in acpUpdate) acpUpdate {
	out := in
	if len(in.RawInput) > 0 {
		out.RawInput = append(json.RawMessage(nil), in.RawInput...)
	}
	if len(in.RawOutput) > 0 {
		out.RawOutput = append(json.RawMessage(nil), in.RawOutput...)
	}
	if len(in.Content) > 0 {
		out.Content = append(json.RawMessage(nil), in.Content...)
	}
	if len(in.Locations) > 0 {
		out.Locations = slices.Clone(in.Locations)
	}
	return out
}

func isNonNullJSON(raw json.RawMessage) bool {
	trimmed := strings.TrimSpace(string(raw))
	return trimmed != "" && trimmed != "null"
}

type byorACPTurn struct {
	spec                   BYORSpec
	profile                Profile
	runSpec                RunSpec
	runCtx                 context.Context
	cancel                 context.CancelFunc
	proc                   *byorACPProcess
	events                 chan Event
	outcome                chan Outcome
	releaseTemp            func() error
	dshProfileLeaseRelease func() error
	dshProgram             string
	dshRuntimeVersion      string
	dshHostPlugins         bool
	dshEffectiveHome       string
	dshOverlayPatchPath    string
	dshReadOnlySweep       bool
	dshBridgeExpectedNonce string

	emitMu       sync.RWMutex
	eventsClosed bool

	mu                        sync.Mutex
	textID                    string
	output                    strings.Builder
	postToolOutput            strings.Builder
	sawActivity               bool
	tools                     map[byorToolCallKey]BackgroundTool
	toolCalls                 map[byorToolCallKey]acpUpdate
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
	dshBridgeReady            *dshBridgeReadyParams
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
	case localworkspace.DSHBridgeReadyMethod:
		if t.spec.Kind == "dsh" {
			if parsed, ok := parseDSHBridgeReadyParams(frame.Params); ok {
				t.mu.Lock()
				t.dshBridgeReady = &parsed
				t.mu.Unlock()
			}
		}
	case "session/update":
		t.handleSessionUpdate(frame.Params)
	case "session/request_permission":
		if len(frame.ID) > 0 {
			// Freeze an immutable, deep-copied permission snapshot synchronously
			// on the frame-reader goroutine before any later tool_call_update
			// can delete or reuse the toolCallId.
			snapshot, ok := t.capturePermissionSnapshot(frame.Params)
			if !ok {
				if conn != nil {
					_ = conn.respond(frame.ID, acpPermissionOutcome(nil, false))
				}
				return
			}
			go t.reviewPermissionSnapshot(conn, frame.ID, snapshot)
		}
	default:
		if len(frame.ID) > 0 && conn != nil {
			_ = conn.respondError(frame.ID, -32601, "method not supported")
		}
	}
}

func byorToolName(kind string, update acpUpdate) string {
	if update.Name != "" {
		return update.Name
	}
	if kind == "dsh" {
		if title := strings.TrimSpace(update.Title); title != "" && validCatalogToken(title) {
			return title
		}
	}
	return antigravityToolName(update)
}

func (t *byorACPTurn) resolveToolCallKeyLocked(sessionID, toolCallID string) byorToolCallKey {
	sid := strings.TrimSpace(sessionID)
	if sid == "" {
		sid = t.sessionID
	}
	return byorToolCallKey{sessionID: sid, toolCallID: toolCallID}
}

func (t *byorACPTurn) lookupToolCallLocked(sessionID, toolCallID string) (acpUpdate, bool, BackgroundTool, bool) {
	key := t.resolveToolCallKeyLocked(sessionID, toolCallID)
	prior, hasPrior := t.toolCalls[key]
	bg, hasBg := t.tools[key]
	if !hasPrior && !hasBg && key.sessionID != "" {
		anonKey := byorToolCallKey{sessionID: "", toolCallID: toolCallID}
		prior, hasPrior = t.toolCalls[anonKey]
		bg, hasBg = t.tools[anonKey]
	}
	return prior, hasPrior, bg, hasBg
}

func (t *byorACPTurn) enrichPermissionToolCallLocked(sessionID string, call acpUpdate) acpUpdate {
	enriched := cloneACPUpdate(call)
	if enriched.ToolCallID == "" {
		return enriched
	}
	hasRawInput := isNonNullJSON(enriched.RawInput)
	hasIdentity := enriched.Name != "" || (t.spec.Kind == "dsh" && strings.TrimSpace(enriched.Title) != "")
	if hasRawInput && hasIdentity {
		return enriched
	}
	prior, hasPrior, bg, hasBg := t.lookupToolCallLocked(sessionID, enriched.ToolCallID)
	if hasPrior {
		if enriched.Name == "" {
			enriched.Name = prior.Name
		}
		if enriched.Title == "" {
			enriched.Title = prior.Title
		}
		if enriched.Kind == "" {
			enriched.Kind = prior.Kind
		}
		if !hasRawInput && isNonNullJSON(prior.RawInput) {
			enriched.RawInput = append(json.RawMessage(nil), prior.RawInput...)
		}
		if len(enriched.Locations) == 0 && len(prior.Locations) > 0 {
			enriched.Locations = slices.Clone(prior.Locations)
		}
	}
	if enriched.Name == "" && hasBg && bg.ToolName != "" && bg.ToolName != "tool" && bg.ToolName != "other" {
		enriched.Name = bg.ToolName
	}
	return enriched
}

func (t *byorACPTurn) capturePermissionSnapshot(params json.RawMessage) (byorPermissionSnapshot, bool) {
	var req struct {
		SessionID string                `json:"sessionId"`
		ToolCall  acpUpdate             `json:"toolCall"`
		Options   []acpPermissionOption `json:"options"`
	}
	if json.Unmarshal(params, &req) != nil || len(req.Options) == 0 {
		return byorPermissionSnapshot{}, false
	}
	t.mu.Lock()
	enriched := t.enrichPermissionToolCallLocked(req.SessionID, req.ToolCall)
	transcript := t.transcript.snapshot()
	t.mu.Unlock()
	return byorPermissionSnapshot{
		toolCall:   enriched,
		options:    append([]acpPermissionOption(nil), req.Options...),
		transcript: transcript,
	}, true
}

func (t *byorACPTurn) reviewPermissionSnapshot(conn *acpConn, id json.RawMessage, snapshot byorPermissionSnapshot) {
	allow := false
	if reviewer := t.runSpec.PermissionReviewer; reviewer != nil {
		toolName := byorToolName(t.spec.Kind, snapshot.toolCall)
		input := normalizeToolInput(antigravityInput(snapshot.toolCall.RawInput))
		isCmd := isACPCommandCall(snapshot.toolCall, toolName, input)
		prepared := prepareToolReview(
			t.spec.Kind,
			snapshot.toolCall,
			toolName,
			isCmd,
			input,
			t.runSpec.Dir,
			reviewer,
			snapshot.transcript,
		)
		if !prepared.localDeny {
			verdict := reviewer.Review(t.runCtx, prepared.request)
			allow = verdict.Decision == permission.Allow
		}
	}
	if conn != nil {
		_ = conn.respond(id, acpPermissionOutcome(snapshot.options, allow))
	}
}

// handlePermissionRequest synchronously captures a frozen snapshot and runs
// the permission review (retained for direct unit tests).
func (t *byorACPTurn) handlePermissionRequest(conn *acpConn, id json.RawMessage, params json.RawMessage) {
	snapshot, ok := t.capturePermissionSnapshot(params)
	if !ok {
		if conn != nil {
			_ = conn.respond(id, acpPermissionOutcome(nil, false))
		}
		return
	}
	t.reviewPermissionSnapshot(conn, id, snapshot)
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
		t.mu.Lock()
		if t.textID == "" {
			t.textID = t.spec.Kind + "-text-" + piRandomHex(12)
			t.output.Reset()
			t.postToolOutput.Reset()
		}
		id := t.textID
		t.sawActivity = true
		t.output.WriteString(text)
		if len(t.tools) == 0 {
			t.postToolOutput.WriteString(text)
		}
		t.transcript.appendAssistantChunk(text)
		t.mu.Unlock()
		if t.requests != nil {
			t.requests.item("", observed)
		}
		t.emit(Event{Kind: EventText, ObservedAt: observed, ID: id, ModelMessageID: update.MessageID, Body: text})
	case "agent_thought_chunk":
		if text := acpContentText(update.Content, ""); text != "" {
			t.mu.Lock()
			t.sawActivity = true
			t.mu.Unlock()
			if t.requests != nil {
				t.requests.item("", observed)
			}
			t.emit(Event{Kind: EventReasoning, ObservedAt: observed, ModelMessageID: update.MessageID, Body: text})
		}
	case "tool_call":
		if t.requests != nil {
			t.requests.item("", observed)
		}
		toolName := byorToolName(t.spec.Kind, update)
		callID := antigravityInvocationID(update.ToolCallID)
		sid := strings.TrimSpace(envelope.SessionID)
		t.mu.Lock()
		key := t.resolveToolCallKeyLocked(sid, update.ToolCallID)
		t.sawActivity = true
		t.toolCallCount++
		t.textID = ""
		t.postToolOutput.Reset()
		if t.tools == nil {
			t.tools = map[byorToolCallKey]BackgroundTool{}
		}
		if t.toolCalls == nil {
			t.toolCalls = map[byorToolCallKey]acpUpdate{}
		}
		t.tools[key] = BackgroundTool{CallID: callID, ToolName: toolName, StartedAt: observed}
		t.toolCalls[key] = cloneACPUpdate(update)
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
		t.emitToolResult(sid, update, observed)
	case "tool_call_update":
		sid := strings.TrimSpace(envelope.SessionID)
		if update.Status != "completed" && update.Status != "failed" {
			t.mergeNonTerminalToolCallUpdate(sid, update, observed)
			return
		}
		t.emitToolResult(sid, update, observed)
	}
}

func (t *byorACPTurn) mergeNonTerminalToolCallUpdate(sessionID string, update acpUpdate, observed time.Time) {
	if update.ToolCallID == "" {
		return
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	key := t.resolveToolCallKeyLocked(sessionID, update.ToolCallID)
	if t.toolCalls == nil {
		t.toolCalls = map[byorToolCallKey]acpUpdate{}
	}
	if t.tools == nil {
		t.tools = map[byorToolCallKey]BackgroundTool{}
	}
	merged, exists := t.toolCalls[key]
	if !exists && key.sessionID != "" {
		anonKey := byorToolCallKey{sessionID: "", toolCallID: update.ToolCallID}
		if prev, ok := t.toolCalls[anonKey]; ok {
			merged = prev
			exists = true
			delete(t.toolCalls, anonKey)
			if bg, okBg := t.tools[anonKey]; okBg {
				t.tools[key] = bg
				delete(t.tools, anonKey)
			}
		}
	}
	if !exists {
		merged = cloneACPUpdate(update)
	} else {
		if update.Name != "" {
			merged.Name = update.Name
		}
		if update.Title != "" {
			merged.Title = update.Title
		}
		if update.Kind != "" {
			merged.Kind = update.Kind
		}
		if isNonNullJSON(update.RawInput) {
			merged.RawInput = append(json.RawMessage(nil), update.RawInput...)
		}
		if len(update.Locations) > 0 {
			merged.Locations = slices.Clone(update.Locations)
		}
		if update.Status != "" {
			merged.Status = update.Status
		}
	}
	t.toolCalls[key] = merged
	resolvedName := byorToolName(t.spec.Kind, merged)
	if bg, okBg := t.tools[key]; okBg {
		if resolvedName != "" && resolvedName != "tool" && resolvedName != "other" {
			bg.ToolName = resolvedName
			t.tools[key] = bg
		}
	} else {
		t.tools[key] = BackgroundTool{
			CallID:    antigravityInvocationID(update.ToolCallID),
			ToolName:  resolvedName,
			StartedAt: observed,
		}
		t.postToolOutput.Reset()
	}
}

func (t *byorACPTurn) emitToolResult(sessionID string, update acpUpdate, observed time.Time) {
	if update.Status != "completed" && update.Status != "failed" {
		return
	}
	t.mu.Lock()
	key := t.resolveToolCallKeyLocked(sessionID, update.ToolCallID)
	bgTool, open := t.tools[key]
	if !open && key.sessionID != "" {
		anonKey := byorToolCallKey{sessionID: "", toolCallID: update.ToolCallID}
		bgTool, open = t.tools[anonKey]
		delete(t.tools, anonKey)
		delete(t.toolCalls, anonKey)
	}
	delete(t.tools, key)
	delete(t.toolCalls, key)
	t.postToolOutput.Reset()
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

func (t *byorACPTurn) applyReasoningEffortOption(sessionID string, options []acpConfigOption, requested string) (updatedOptions []acpConfigOption, rpcAttempted bool, err error) {
	logger := t.profile.Logger
	if logger == nil {
		logger = slog.Default()
	}
	requested = strings.TrimSpace(requested)
	if requested == "" {
		return nil, false, nil
	}
	if !ValidEffortToken(requested) {
		return nil, false, fmt.Errorf("%s received an invalid reasoning_effort token", t.spec.DisplayName)
	}
	opt := byorEffortOption(options)
	if opt == nil {
		if strings.EqualFold(requested, "default") {
			return nil, false, nil
		}
		logger.Warn("acp.reasoning_effort.missing_option",
			"provider", t.spec.Kind,
			"requested", requested,
		)
		return nil, false, fmt.Errorf("%s session did not advertise reasoning_effort option for requested effort %q", t.spec.DisplayName, requested)
	}
	configID := opt.ID
	choices := opt.flattenedChoices()
	match := slices.IndexFunc(choices, func(choice acpFlattenedConfigChoice) bool {
		token := byorEffortToken(choice.Value)
		return ValidEffortToken(token) && strings.EqualFold(token, requested)
	})
	if match < 0 {
		logger.Warn("acp.reasoning_effort.unsupported",
			"provider", t.spec.Kind,
			"requested", requested,
		)
		return nil, false, fmt.Errorf("%s does not offer reasoning_effort=%q", t.spec.DisplayName, requested)
	}
	wireValue := choices[match].Value
	if opt.CurrentValue == wireValue {
		return nil, false, nil
	}
	rawCfg, callErr := t.proc.conn.call(t.runCtx, "session/set_config_option", map[string]any{
		"sessionId": sessionID,
		"configId":  configID,
		"value":     wireValue,
	})
	if callErr != nil {
		logger.Warn("acp.reasoning_effort.apply_failed",
			"provider", t.spec.Kind,
			"config_id", configID,
			"value", wireValue,
			"error", redact.Text(callErr.Error()),
		)
		return nil, false, fmt.Errorf("%s failed to apply reasoning_effort=%q: %w", t.spec.DisplayName, wireValue, callErr)
	}
	var cfgRes struct {
		ConfigOptions []acpConfigOption `json:"configOptions"`
	}
	if json.Unmarshal(rawCfg, &cfgRes) == nil && len(cfgRes.ConfigOptions) > 0 {
		var postOpt *acpConfigOption
		for i := range cfgRes.ConfigOptions {
			if cfgRes.ConfigOptions[i].ID == configID {
				postOpt = &cfgRes.ConfigOptions[i]
				break
			}
		}
		if postOpt == nil {
			logger.Warn("acp.reasoning_effort.not_confirmed",
				"provider", t.spec.Kind,
				"config_id", configID,
				"requested", wireValue,
			)
			return cfgRes.ConfigOptions, true, fmt.Errorf("%s did not confirm reasoning_effort=%q in updated configOptions", t.spec.DisplayName, wireValue)
		}
		actual := strings.TrimSpace(postOpt.CurrentValue)
		if !strings.EqualFold(actual, strings.TrimSpace(wireValue)) {
			logger.Warn("acp.reasoning_effort.ignored",
				"provider", t.spec.Kind,
				"config_id", configID,
				"requested", wireValue,
				"actual", redact.Text(actual),
			)
			return cfgRes.ConfigOptions, true, fmt.Errorf("%s ignored reasoning_effort=%q (active value remained %q)", t.spec.DisplayName, wireValue, redact.Text(actual))
		}
		return cfgRes.ConfigOptions, true, nil
	}
	if t.spec.Kind == "dsh" {
		logger.Warn("acp.reasoning_effort.not_confirmed",
			"provider", t.spec.Kind,
			"config_id", configID,
			"requested", wireValue,
		)
		return nil, true, fmt.Errorf("%s did not return configOptions confirming reasoning_effort=%q", t.spec.DisplayName, wireValue)
	}
	return nil, true, nil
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

const (
	byorReaperCheckBudget    = 200 * time.Millisecond
	byorReaperInitialBackoff = 200 * time.Millisecond
	byorReaperMaxBackoff     = 5 * time.Second
)

// reapUnconfirmedDSHProcessTree waits asynchronously for a lingering DSH
// subprocess tree to exit before releasing the managed profile generation
// lease. When ownership/tree checks fail or return false rapidly (for example
// on transient OS query errors), it uses capped exponential backoff so the
// reaper never busy-spins while strictly keeping the lease held until tree exit
// is genuinely confirmed.
func reapUnconfirmedDSHProcessTree(
	proc *byorACPProcess,
	initialBackoff, maxBackoff time.Duration,
	releaseLease func() error,
) {
	if initialBackoff <= 0 {
		initialBackoff = byorReaperInitialBackoff
	}
	if maxBackoff < initialBackoff {
		maxBackoff = initialBackoff
	}
	if proc != nil {
		if proc.exited != nil {
			<-proc.exited
		}
		backoff := initialBackoff
		for {
			if byorTreeGone(proc.cmd, byorReaperCheckBudget) {
				break
			}
			if proc.cmd != nil {
				_ = process.Signal(proc.cmd, syscall.SIGKILL)
			}
			timer := time.NewTimer(backoff)
			<-timer.C
			backoff = min(backoff*2, maxBackoff)
		}
		if proc.cancel != nil {
			proc.cancel()
		}
		if proc.cmd != nil {
			process.Release(proc.cmd)
		}
	}
	if releaseLease != nil {
		_ = releaseLease()
	}
}

func (t *byorACPTurn) drive(prompt string, mcpServers []any) {
	started := time.Now()
	outcome := t.exchange(prompt, mcpServers)
	outcome.ElapsedMs = time.Since(started).Milliseconds()
	t.cancel()
	confirmed := t.proc.stop()
	outcome.ExitConfirmed = confirmed
	outcome.ExitUnconfirmed = !confirmed
	if confirmed {
		if t.releaseTemp != nil {
			_ = t.releaseTemp()
		}
		if t.dshProfileLeaseRelease != nil {
			_ = t.dshProfileLeaseRelease()
		}
	} else if t.dshProfileLeaseRelease != nil {
		// Hand off ONLY the active managed DSH generation lease to the
		// asynchronous exit reaper so GC cannot reclaim the generation while a
		// lingering subprocess tree may still be executing (preserving the
		// existing invariant that retained process temp directories stay sealed
		// whenever shutdown is unconfirmed).
		go reapUnconfirmedDSHProcessTree(
			t.proc,
			byorReaperInitialBackoff,
			byorReaperMaxBackoff,
			t.dshProfileLeaseRelease,
		)
	}
	t.closeEvents()
	t.outcome <- outcome
	close(t.outcome)
}

func (t *byorACPTurn) exchange(prompt string, mcpServers []any) Outcome {
	caps, err := acpInitialize(t.runCtx, t.proc.conn)
	if err != nil {
		if t.spec.Kind == "dsh" {
			localworkspace.RevokeDSHBridgeVerification(t.dshProgram, t.dshRuntimeVersion, "DeepSeek Harness ACP initialize failed")
		}
		code, diag := acpErrorFailure(err)
		errMsg := t.spec.DisplayName + " initialize failed: " + err.Error()
		publicDetail := ""
		if t.spec.Kind == "dsh" && t.dshHostPlugins {
			if hint := dshHostPluginStdoutDiagnostic(err, t.proc.conn.nonJSONStdoutSample()); hint != "" {
				errMsg = hint
				publicDetail = hint
			}
		}
		return Outcome{Status: statusFailed, FailureCode: code, Diagnostics: diag, Error: errMsg, PublicDetail: publicDetail}
	}
	effectiveDSHVersion := cmp.Or(strings.TrimSpace(t.dshRuntimeVersion), strings.TrimSpace(caps.AgentVersion))

	var session acpSession
	resumed := false
	resumeID := strings.TrimSpace(t.runSpec.ResumeID)
	if resumeID != "" {
		primaryMethod := "session/load"
		fallbackMethod := "session/resume"
		if caps.SessionResume || t.spec.ResumePreference == "resume" {
			primaryMethod = "session/resume"
			fallbackMethod = "session/load"
		}
		resumeParams := map[string]any{
			"sessionId":  resumeID,
			"cwd":        t.runSpec.Dir,
			"mcpServers": mcpServers,
		}
		raw, resumeErr := byorOpenSession(t.runCtx, t.proc.conn, t.spec, t.profile.Env, func() (json.RawMessage, error) {
			return t.proc.conn.call(t.runCtx, primaryMethod, resumeParams)
		})
		if resumeErr != nil && acpIsMethodNotFound(resumeErr) {
			raw, resumeErr = byorOpenSession(t.runCtx, t.proc.conn, t.spec, t.profile.Env, func() (json.RawMessage, error) {
				return t.proc.conn.call(t.runCtx, fallbackMethod, resumeParams)
			})
		}
		if resumeErr == nil {
			parsedSession, parseErr := parseResumedACPSession(raw, resumeID)
			if parseErr != nil {
				if t.spec.Kind == "dsh" {
					localworkspace.RevokeDSHBridgeVerification(t.dshProgram, effectiveDSHVersion, "DeepSeek Harness session resume returned invalid or blank sessionId")
				}
				return Outcome{Status: statusFailed, Error: t.spec.DisplayName + " returned no session ID"}
			}
			session = parsedSession
			resumed = true
		} else {
			t.mu.Lock()
			t.discoveredContextWindow = 0
			clear(t.pendingContextWindowBySID)
			t.pendingContextWindowAnon = 0
			t.mu.Unlock()
			if acpNeedsAuth(resumeErr) {
				code, diag := acpErrorFailure(resumeErr)
				return Outcome{Status: statusFailed, FailureCode: code, Diagnostics: diag, Error: t.spec.DisplayName + " session resume failed: " + resumeErr.Error()}
			}
			// Stale/unresumable session errors recover cleanly into session/new
			// unless the caller strictly forbids a fresh session on a non-dsh
			// runtime. dsh-specific resume refusals stay isolated to dsh.
			recoverableNotFound := acpIsSessionNotFound(resumeErr)
			if t.spec.Kind == "dsh" {
				recoverableNotFound = dshIsRecoverableSessionError(resumeErr)
			}
			if t.runSpec.ResumeRequired && (!recoverableNotFound || t.spec.Kind != "dsh") {
				return Outcome{Status: statusFailed, ResumeRefused: true, Error: t.spec.DisplayName + " session resume failed: " + resumeErr.Error()}
			}
		}
	}

	if strings.TrimSpace(session.SessionID) == "" {
		raw, err := byorOpenSession(t.runCtx, t.proc.conn, t.spec, t.profile.Env, func() (json.RawMessage, error) {
			return t.proc.conn.call(t.runCtx, "session/new", map[string]any{
				"cwd":        t.runSpec.Dir,
				"mcpServers": mcpServers,
			})
		})
		if err != nil {
			if t.spec.Kind == "dsh" {
				localworkspace.RevokeDSHBridgeVerification(t.dshProgram, effectiveDSHVersion, "DeepSeek Harness ACP session/new failed")
			}
			code, diag := acpErrorFailure(err)
			return Outcome{Status: statusFailed, FailureCode: code, Diagnostics: diag, Error: t.spec.DisplayName + " session/new failed: " + err.Error()}
		}
		parsedSession, parseErr := parseNonEmptyACPSession(raw)
		if parseErr != nil {
			if t.spec.Kind == "dsh" {
				localworkspace.RevokeDSHBridgeVerification(t.dshProgram, effectiveDSHVersion, "DeepSeek Harness returned missing or blank sessionId")
			}
			return Outcome{Status: statusFailed, Error: t.spec.DisplayName + " returned no session ID"}
		}
		session = parsedSession
	}

	initialModel := byorSessionCurrentModelForKind(t.spec.Kind, session)
	model := strings.TrimSpace(t.runSpec.Model)
	wireModel := model
	canonicalRequestedModel := model
	if t.spec.Kind == "dsh" && model != "" && model != t.spec.DefaultModelID {
		wireModel, canonicalRequestedModel = ResolveDSHModelOptionValue(model, session)
	}
	needsSwitch := canonicalRequestedModel != "" && canonicalRequestedModel != t.spec.DefaultModelID &&
		(initialModel == "" || !strings.EqualFold(canonicalRequestedModel, initialModel))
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
	returnedConfigOptions := false
	// confirmedActiveModel tracks ONLY the active model reported by the latest
	// ACP session response or configOptions update (never fabricated from the
	// request). configWriteUnconfirmed records when a config write succeeded
	// without returning confirmable configOptions.
	confirmedActiveModel := initialModel
	configWriteUnconfirmed := false
	modelRequested := canonicalRequestedModel != "" && canonicalRequestedModel != t.spec.DefaultModelID
	if wireModel != "" && modelRequested {
		rawCfg, err := t.proc.conn.call(t.runCtx, "session/set_config_option", map[string]any{
			"sessionId": session.SessionID,
			"configId":  "model",
			"value":     wireModel,
		})
		if err == nil {
			var cfgRes struct {
				ConfigOptions []acpConfigOption `json:"configOptions"`
			}
			if json.Unmarshal(rawCfg, &cfgRes) == nil && len(cfgRes.ConfigOptions) > 0 {
				session.ConfigOptions = cfgRes.ConfigOptions
				if t.spec.Kind == "dsh" {
					// Clear any earlier frame's session.Models so it can never
					// shadow updated configOptions.
					session.Models = nil
				}
				returnedConfigOptions = true
				postModel := byorSessionCurrentModelForKind(t.spec.Kind, session)
				confirmedActiveModel = postModel
				configWriteUnconfirmed = postModel == ""
			} else {
				confirmedActiveModel = ""
				configWriteUnconfirmed = true
			}
		} else {
			confirmedActiveModel = ""
			configWriteUnconfirmed = true
			_, switchErr = t.proc.conn.call(t.runCtx, "session/set_model", map[string]any{
				"sessionId": session.SessionID,
				"modelId":   wireModel,
			})
		}
	}

	var warnings []string
	if effort := strings.TrimSpace(t.runSpec.Effort); effort != "" {
		updatedOpts, effortRPCSucceeded, effortErr := t.applyReasoningEffortOption(session.SessionID, session.ConfigOptions, effort)
		if effortRPCSucceeded {
			if len(updatedOpts) > 0 {
				session.ConfigOptions = updatedOpts
				if t.spec.Kind == "dsh" {
					session.Models = nil
				}
				returnedConfigOptions = true
				postEffortModel := byorSessionCurrentModelForKind(t.spec.Kind, session)
				confirmedActiveModel = postEffortModel
				configWriteUnconfirmed = postEffortModel == ""
			} else {
				confirmedActiveModel = ""
				configWriteUnconfirmed = true
			}
		}
		if effortErr != nil {
			warning := redact.Text(effortErr.Error())
			warnings = append(warnings, warning)
			// Emit as EventLog (warning) and retain on Outcome.Warnings so
			// executor.go logs and preserves the warning instead of dropping it
			// inside status.changed.
			t.emit(Event{
				Kind:       EventLog,
				Level:      "warn",
				ObservedAt: time.Now(),
				SessionID:  session.SessionID,
				Body:       warning,
			})
		}
	}

	postSwitchModel := ""
	if returnedConfigOptions {
		postSwitchModel = byorSessionCurrentModelForKind(t.spec.Kind, session)
	}
	switchMismatch := needsSwitch && switchErr == nil && returnedConfigOptions &&
		postSwitchModel != "" && !strings.EqualFold(postSwitchModel, canonicalRequestedModel)
	switchFailed := needsSwitch && (switchErr != nil || switchMismatch)

	effectiveActiveModel := initialModel
	if t.spec.Kind == "dsh" {
		effectiveActiveModel = confirmedActiveModel
	} else if needsSwitch && !switchFailed {
		effectiveActiveModel = cmp.Or(postSwitchModel, canonicalRequestedModel)
	}

	dshModelMismatch := modelRequested && confirmedActiveModel != "" &&
		!strings.EqualFold(confirmedActiveModel, canonicalRequestedModel)
	dshSwitchFailed := switchErr != nil || configWriteUnconfirmed || dshModelMismatch ||
		(modelRequested && confirmedActiveModel == "")

	// Fail-closed Air-Gap verification AFTER all ACP config writes (model and
	// reasoning_effort) and BEFORE dispatching session/prompt on dsh:
	// strictly require server-confirmed configOptions proving a validated local
	// loopback route; never accept unconfirmed/empty responses or cloud reverts,
	// and always record a 0-byte blocked_by_airgap audit event on refusal.
	if t.spec.Kind == "dsh" && airgap.Enabled() {
		scope := networkactivity.RoomScope(t.profile.ContextKey, t.profile.AgentID, t.profile.ExecutionRunRef)
		if airgapErr := verifyDSHAirgapActiveRoute(
			t.dshEffectiveHome,
			t.dshOverlayPatchPath,
			confirmedActiveModel,
			dshSwitchFailed,
			canonicalRequestedModel,
			scope,
		); airgapErr != nil {
			return Outcome{
				Status:       statusFailed,
				SessionID:    session.SessionID,
				FailureCode:  airgap.FailureCodeCloudModelBlocked,
				Warnings:     warnings,
				Error:        airgapErr.Error(),
				PublicDetail: airgapErr.Error(),
			}
		}
	}

	// Fail-closed ExternalGateway verification AFTER all ACP config writes
	// (model and reasoning_effort) and BEFORE dispatching session/prompt:
	// confirm the final verified provider + model pair stayed on the managed
	// gateway and was never rewritten back to deepseek-official or another model.
	if t.spec.Kind == "dsh" && strings.TrimSpace(t.runSpec.ExpectedProviderID) != "" {
		wantProv := strings.TrimSpace(t.runSpec.ExpectedProviderID)
		_, activeProv, activeMod, decodedOK := DecodeDSHModelOptionValue(confirmedActiveModel)
		pairMatchesRequest := !modelRequested || strings.EqualFold(confirmedActiveModel, canonicalRequestedModel)
		if dshSwitchFailed || !decodedOK || !strings.EqualFold(activeProv, wantProv) || activeMod == "" || !pairMatchesRequest {
			msg := fmt.Sprintf(
				"DeepSeek Harness final active model (%q) does not match managed external gateway route (%s, requested %q); refusing to send prompt.",
				confirmedActiveModel,
				wantProv,
				canonicalRequestedModel,
			)
			return Outcome{
				Status:       statusFailed,
				SessionID:    session.SessionID,
				Warnings:     warnings,
				Error:        msg,
				PublicDetail: "DeepSeek Harness could not activate the managed gateway model route.",
			}
		}
	}

	// Fail-closed explicit model verification AFTER all ACP config writes
	// (model and reasoning_effort) and BEFORE dispatching session/prompt on dsh:
	// whenever an explicit model was requested (even outside Air-Gap or
	// ExternalGateway), require server-confirmed configOptions proving the
	// requested model actually became active; never dispatch session/prompt or
	// estimate usage from an unconfirmed request.
	if t.spec.Kind == "dsh" && modelRequested && (dshSwitchFailed || confirmedActiveModel == "" || !strings.EqualFold(confirmedActiveModel, canonicalRequestedModel)) {
		msg := fmt.Sprintf(
			"DeepSeek Harness could not confirm requested model %q (final active model: %q); refusing to send prompt.",
			canonicalRequestedModel,
			confirmedActiveModel,
		)
		return Outcome{
			Status:       statusFailed,
			SessionID:    session.SessionID,
			Warnings:     warnings,
			Error:        msg,
			PublicDetail: "DeepSeek Harness could not confirm the requested model.",
		}
	}

	usageModel := effectiveActiveModel
	if t.spec.Kind == "dsh" {
		// On dsh, never attribute usage to an unconfirmed request or stale
		// initial model when the latest ACP configOptions did not confirm one.
		if usageModel == "" {
			usageModel = t.spec.DefaultModelID
		}
	} else {
		if usageModel == "" || usageModel == t.spec.DefaultModelID {
			if canonicalRequestedModel != "" && canonicalRequestedModel != t.spec.DefaultModelID && !switchFailed {
				usageModel = canonicalRequestedModel
			} else if initialModel != "" {
				usageModel = initialModel
			}
		}
		if usageModel == "" {
			usageModel = t.spec.DefaultModelID
		}
	}
	windowModelKnown := !needsSwitch || !switchFailed || initialModel != ""
	if t.spec.Kind == "dsh" {
		windowModelKnown = !dshSwitchFailed && confirmedActiveModel != ""
	}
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

	// Fail-closed live bridge handshake verification BEFORE session/prompt
	// whenever DeepSeek Harness runs in PolicyModeReadOnlySweep: require the
	// active child subprocess to have proven bridge version, active read-only
	// policy, matching cryptographic nonce, and real tools/pre-execute hook
	// registration. Never trust static embedded source availability alone.
	if t.spec.Kind == "dsh" && t.dshReadOnlySweep {
		t.mu.Lock()
		observed := t.dshBridgeReady
		t.mu.Unlock()
		if ok, reason := recordDSHBridgeLiveVerification(t.dshProgram, effectiveDSHVersion, t.dshBridgeExpectedNonce, true, observed); !ok {
			msg := fmt.Sprintf("LOOK_AROUND_RUNTIME_UNSUPPORTED: %s; refusing to send session/prompt", reason)
			return Outcome{
				Status:       statusFailed,
				SessionID:    session.SessionID,
				FailureCode:  "LOOK_AROUND_RUNTIME_UNSUPPORTED",
				Warnings:     warnings,
				Error:        msg,
				PublicDetail: "DeepSeek Harness read-only protection could not be verified in this runtime.",
			}
		}
	}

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
	clear(t.toolCalls)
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
			return Outcome{Status: statusAborted, SessionID: session.SessionID, TurnID: turnID, Warnings: warnings, Error: t.spec.DisplayName + " turn was cancelled"}
		}
		if errors.Is(err, context.DeadlineExceeded) {
			return Outcome{Status: statusTimeout, SessionID: session.SessionID, TurnID: turnID, Warnings: warnings, Error: t.spec.DisplayName + " turn timed out"}
		}
		code, diag := acpErrorFailure(err)
		return Outcome{Status: statusFailed, SessionID: session.SessionID, TurnID: turnID, FailureCode: code, Diagnostics: diag, Warnings: warnings, Error: t.spec.DisplayName + " session/prompt failed: " + err.Error()}
	}

	var promptRes struct {
		StopReason string           `json:"stopReason"`
		Usage      *byorPromptUsage `json:"usage"`
	}
	_ = json.Unmarshal(rawPrompt, &promptRes)

	t.mu.Lock()
	t.prompting = false
	output := t.output.String()
	canPreserveMaxTokens := t.canPreserveMaxTokensLocked()
	truncatedOutput := t.postToolOutput.String()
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

	byorEngine := strings.ToLower(strings.TrimSpace(t.spec.Kind))
	if byorEngine == "" {
		byorEngine = "acp"
	}
	truncatedReason := ""
	if promptRes.StopReason == "max_tokens" && canPreserveMaxTokens {
		truncatedReason = TruncatedReasonMaxTokens
	}
	emittedModelResponse := false
	var usageMap, lastUsageMap map[string]TokenCount
	if promptRes.Usage != nil && promptRes.Usage.nonzero() {
		count := promptRes.Usage.count()
		usageMap = map[string]TokenCount{usageModel: count}
		switch {
		case acpPromptUsageMatchesSingleStep(count, observedUsed, toolCalls, contextWindow):
			lastUsageMap = map[string]TokenCount{usageModel: count}
			if t.requests != nil {
				now := time.Now()
				msgID := "usage-step-1"
				if observedUsed > 0 {
					msgID = "usage-verified-step-1"
				}
				resp := t.requests.respond(ModelResponse{Model: usageModel, MessageID: msgID, Usage: count, Engine: byorEngine, TruncatedReason: truncatedReason}, now)
				if toolCalls > 0 {
					// Turn-end ACP usage spans tool execution after firstItemAt,
					// so it is a whole-turn item response rather than an isolated
					// token decode stream.
					resp.Granularity = GranularityItem
				}
				t.emit(Event{Kind: EventModelResponse, ObservedAt: now, Response: &resp})
				emittedModelResponse = true
			}
		case observedUsed > 0 && !tokenCountExceedsContextWindow(TokenCount{Input: observedUsed}, contextWindow):
			usedCount := TokenCount{Input: observedUsed}
			lastUsageMap = map[string]TokenCount{usageModel: usedCount}
			if t.requests != nil {
				now := time.Now()
				resp := t.requests.respond(ModelResponse{Model: usageModel, MessageID: "context-used-step-1", Usage: usedCount, Engine: byorEngine, TruncatedReason: truncatedReason}, now)
				resp.Granularity = GranularityItem
				t.emit(Event{Kind: EventModelResponse, ObservedAt: now, Response: &resp})
				emittedModelResponse = true
			}
		}
	} else if observedUsed > 0 {
		// Pure context-window occupancy (`usage_update.used`) is NOT turn token
		// consumption: keep `usageMap` nil so billing/fallback run usage never
		// records or sums window occupancy (e.g. 8192 / 8342), while preserving
		// `lastUsageMap` and `context-used-step-1` for context occupancy telemetry.
		count := TokenCount{Input: observedUsed}
		if !tokenCountExceedsContextWindow(count, contextWindow) {
			lastUsageMap = map[string]TokenCount{usageModel: count}
			if t.requests != nil {
				now := time.Now()
				resp := t.requests.respond(ModelResponse{Model: usageModel, MessageID: "context-used-step-1", Usage: count, Engine: byorEngine, TruncatedReason: truncatedReason}, now)
				resp.Granularity = GranularityItem
				t.emit(Event{Kind: EventModelResponse, ObservedAt: now, Response: &resp})
				emittedModelResponse = true
			}
		}
	}
	if truncatedReason != "" && !emittedModelResponse {
		now := time.Now()
		resp := ModelResponse{Model: usageModel, Engine: byorEngine, TruncatedReason: truncatedReason}
		if t.requests != nil {
			resp = t.requests.respond(resp, now)
		}
		if toolCalls > 0 || t.requests == nil {
			resp.Granularity = GranularityItem
		}
		t.emit(Event{Kind: EventModelResponse, ObservedAt: now, Response: &resp})
	}

	switch promptRes.StopReason {
	case "", "end_turn":
		return Outcome{Status: statusCompleted, SessionID: session.SessionID, TurnID: turnID, Output: output, Usage: usageMap, LastUsage: lastUsageMap, Warnings: warnings}
	case "max_tokens":
		if canPreserveMaxTokens {
			return Outcome{Status: statusCompleted, SessionID: session.SessionID, TurnID: turnID, Output: truncatedOutput, Usage: usageMap, LastUsage: lastUsageMap, Warnings: warnings}
		}
		return Outcome{Status: statusFailed, SessionID: session.SessionID, TurnID: turnID, Output: "", Usage: usageMap, LastUsage: lastUsageMap, Warnings: warnings, Error: t.spec.DisplayName + " stopped the turn: " + promptRes.StopReason}
	case "cancelled":
		return Outcome{Status: statusAborted, SessionID: session.SessionID, TurnID: turnID, Output: output, Usage: usageMap, LastUsage: lastUsageMap, Warnings: warnings, Error: t.spec.DisplayName + " turn was cancelled"}
	default:
		return Outcome{Status: statusFailed, SessionID: session.SessionID, TurnID: turnID, Output: output, Usage: usageMap, LastUsage: lastUsageMap, Warnings: warnings, Error: t.spec.DisplayName + " stopped the turn: " + promptRes.StopReason}
	}
}

func (t *byorACPTurn) canPreserveMaxTokensLocked() bool {
	if len(t.tools) > 0 {
		return false
	}
	text := t.postToolOutput.String()
	return piHasVisibleText(text) && !piTextHasUnsafeTruncatedControl(text)
}
