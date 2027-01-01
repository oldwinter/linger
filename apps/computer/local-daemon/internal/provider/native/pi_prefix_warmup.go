package native

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"math"
	"os"
	"runtime"
	"strings"
)

const (
	piWarmupEnvKey     = "LINGER_PI_PREFIX_WARMUP"
	piOMLXWarmupEnvKey = "LINGER_PI_OMLX_WARMUP"
)

// PiWarmupRequest holds the Kit's validated, additive options for one session-free prefill.
type PiWarmupRequest struct {
	Headers   map[string]string         `json:"headers"`
	ExtraBody map[string]map[string]any `json:"extra_body"`
}

// PiPrefixWarmupOptions configures scratch files, Pi child working directory,
// and optional skills directory for a one-shot Pi prefix warm-up turn.
type PiPrefixWarmupOptions struct {
	ContextWindow      int
	DisableMicroPrefix bool
	AllowEffortClamp   bool
	ScratchDir         string
	WorkDir            string
	SkillsDir          string
	// ToolFree matches model calls, which declare no tools in the prompt.
	ToolFree bool
}

// PiOMLXWarmupOptions configures an oMLX standard OpenAI max_tokens=1 Pi prefix
// warm-up turn so its deferred MCP exposure, thinking level, working/scratch
// directories, and optional skills match real Runs on the model.
// Prompt optionally sets the user turn message (default "."); hybrid GDN models
// (Qwen3.5/Qwen3.6) run two forked prompts ("a" and "b") against the identical
// static system prompt to establish a shared boundary snapshot (CD-10).
type PiOMLXWarmupOptions struct {
	ContextWindow      int
	DisableMicroPrefix bool
	Effort             string
	Prompt             string
	ScratchDir         string
	SkillsDir          string
}

// WarmupPiPrefix runs one tool-0-matching Pi RPC turn with prefill-only KV
// pinning enabled through the managed Pi extension, without writing a session
// file on disk. When effort is non-empty, Pi is launched with the matching
// --thinking level and reconciled against get_state before sending the warm-up
// prompt. When mcpConfig configures managed MCP servers, Pi loads them and
// exposes mcp__* tools in the warm-up turn's tool declarations.
func WarmupPiPrefix(ctx context.Context, profile Profile, dir, instructionsFile, model, effort string, request PiWarmupRequest, mcpConfig json.RawMessage, opts ...PiPrefixWarmupOptions) error {
	var opt PiPrefixWarmupOptions
	if len(opts) > 0 {
		opt = opts[0]
	}
	if strings.TrimSpace(opt.ScratchDir) == "" {
		opt.ScratchDir = dir
	}
	if strings.TrimSpace(opt.WorkDir) == "" {
		opt.WorkDir = dir
	}
	_, err := WarmupPiPrefixWithResult(ctx, profile, opt, instructionsFile, model, effort, request, mcpConfig)
	return err
}

// WarmupPiPrefixWithResult runs one tool-0-matching Pi RPC prefix warm-up turn
// with explicit scratch, working, and optional skills directories, returning
// the total prefilled prompt tokens reported by Pi's turn usage.
func WarmupPiPrefixWithResult(
	ctx context.Context,
	profile Profile,
	opts PiPrefixWarmupOptions,
	instructionsFile, model, effort string,
	request PiWarmupRequest,
	mcpConfig json.RawMessage,
) (int, error) {
	if err := ctx.Err(); err != nil {
		return 0, err
	}
	if len(request.ExtraBody) == 0 {
		return 0, errors.New("Pi prefix warm-up requires request options")
	}
	options, err := json.Marshal(request)
	if err != nil {
		return 0, fmt.Errorf("encode Pi warm-up options: %w", err)
	}
	return warmupPiPrefixCore(ctx, profile, opts, instructionsFile, model, effort, mcpConfig, string(options), map[string]string{
		piOMLXWarmupEnvKey: "",
	}, ".")
}

// WarmupPiOMLXPrefix runs one tool-0-matching Pi RPC turn for oMLX using
// standard OpenAI max_tokens=1 prefill (without PolyStrata strata_pin) so oMLX
// persists the static system prompt + tool declaration prefix into its paged
// RAM / SSD KV cache.
func WarmupPiOMLXPrefix(ctx context.Context, profile Profile, dir, instructionsFile, model string, mcpConfig json.RawMessage, opts ...PiOMLXWarmupOptions) error {
	_, err := WarmupPiOMLXPrefixWithResult(ctx, profile, dir, instructionsFile, model, mcpConfig, opts...)
	return err
}

// WarmupPiOMLXPrefixWithResult runs one tool-0-matching Pi RPC turn for oMLX
// using standard OpenAI max_tokens=1 prefill and returns the reported prompt
// token count from Pi's turn usage.
func WarmupPiOMLXPrefixWithResult(
	ctx context.Context,
	profile Profile,
	dir, instructionsFile, model string,
	mcpConfig json.RawMessage,
	opts ...PiOMLXWarmupOptions,
) (int, error) {
	var opt PiOMLXWarmupOptions
	if len(opts) > 0 {
		opt = opts[0]
	}
	if strings.TrimSpace(profile.LocalEngine) == "" {
		profile.LocalEngine = "omlx"
	}
	return warmupPiPrefixCore(ctx, profile, PiPrefixWarmupOptions{
		ScratchDir:         opt.ScratchDir,
		WorkDir:            dir,
		SkillsDir:          opt.SkillsDir,
		ContextWindow:      opt.ContextWindow,
		DisableMicroPrefix: opt.DisableMicroPrefix,
		AllowEffortClamp:   true,
	}, instructionsFile, model, opt.Effort, mcpConfig, "", map[string]string{
		piOMLXWarmupEnvKey: "1",
	}, strings.TrimSpace(opt.Prompt))
}

func warmupPiPrefixCore(
	ctx context.Context,
	profile Profile,
	opts PiPrefixWarmupOptions,
	instructionsFile, model, effort string,
	mcpConfig json.RawMessage,
	warmupOptionsJSON string,
	extraEnv map[string]string,
	prompt string,
) (int, error) {
	if err := ctx.Err(); err != nil {
		return 0, err
	}
	if err := piCheckExtension(profile.ManagedMCPExtension); err != nil {
		return 0, err
	}
	if strings.TrimSpace(instructionsFile) == "" {
		return 0, errors.New("Pi prefix warm-up requires an instructions file")
	}
	model = strings.TrimSpace(model)
	if isPiDefaultModelAlias(model) {
		return 0, errors.New("Pi prefix warm-up requires a resolved model")
	}
	scratchDir := strings.TrimSpace(opts.ScratchDir)
	if scratchDir == "" {
		scratchDir = strings.TrimSpace(opts.WorkDir)
	}
	if scratchDir == "" {
		return 0, errors.New("Pi prefix warm-up requires a working directory")
	}
	workDir := strings.TrimSpace(opts.WorkDir)
	if workDir == "" {
		workDir = scratchDir
	}
	skillsDir := strings.TrimSpace(opts.SkillsDir)
	thinking, err := piThinkingLevel(strings.ToLower(strings.TrimSpace(effort)))
	if err != nil {
		return 0, err
	}
	if err := ctx.Err(); err != nil {
		return 0, err
	}
	var mcp piMCPWiring
	if len(bytes.TrimSpace(mcpConfig)) > 0 {
		if mcp, err = piPrepareMCP(mcpConfig, profile.ManagedMCPExtension, scratchDir); err != nil {
			return 0, err
		}
		defer mcp.remove()
	}
	program, err := piResolveProgram(profile.Program)
	if err != nil {
		return 0, err
	}
	if profile.Logger == nil {
		profile.Logger = slog.Default()
	}

	env := make(map[string]string, len(profile.Env)+len(extraEnv)+5)
	for key, value := range profile.Env {
		if strings.EqualFold(key, PiPrefillProgressEnvKey) ||
			strings.EqualFold(key, PiUIBudgetEnvKey) ||
			strings.EqualFold(key, PiSkydivePriorityEnvKey) {
			continue
		}
		env[key] = value
	}
	delete(env, PiPrefillProgressEnvKey)
	delete(env, PiUIBudgetEnvKey)
	for key, value := range extraEnv {
		if value == "" {
			delete(env, key)
			continue
		}
		env[key] = value
	}
	if usesMinimalSkillIndex(RunSpec{Model: model, ContextWindow: opts.ContextWindow, DisableMicroPrefix: opts.DisableMicroPrefix}) {
		env[piDeferExternalMCPEnvKey] = "1"
	} else {
		env[piDeferExternalMCPEnvKey] = "0"
	}
	if IsManagedLocalKitModel(model) {
		env[PiSkydivePriorityEnvKey] = SkydivePriorityBackground
	}

	piExtensionNodePath(env, profile.ManagedMCPExtension)
	hasWindowsGitBash := runtime.GOOS == "windows" && strings.TrimSpace(profile.WindowsGitBashPath) != ""
	if hasWindowsGitBash {
		env[piGitBashPathEnvKey] = strings.TrimSpace(profile.WindowsGitBashPath)
	}
	tools := piBaseToolsFor(runtime.GOOS, hasWindowsGitBash)
	if mcp.wired() {
		env[piMCPConfigEnvKey] = mcp.configPath
		tools += ",tool_search,mcp__*"
	}

	args := append([]string{"--mode", "rpc", "--no-session"}, PiRPCResourceArgs(instructionsFile)...)
	args = append(args, "--model", model)
	if thinking != "" {
		args = append(args, "--thinking", thinking)
	}
	if skillsDir != "" {
		if info, statErr := os.Stat(skillsDir); statErr == nil && info.IsDir() {
			args = append(args, "--skill", skillsDir)
		}
	}
	args = append(args, "--extension", profile.ManagedMCPExtension)
	if opts.ToolFree {
		args = append(args, "--no-tools")
	} else {
		args = append(args, "--tools", tools)
	}

	if err := ctx.Err(); err != nil {
		return 0, err
	}
	procCtx, stop := context.WithCancel(context.Background())
	defer stop()
	// Normal provider environments always discard warm-up options.
	invocation := profileInvocation(program, nil, env)
	if warmupOptionsJSON != "" {
		invocation.Env = append(invocation.Env, piWarmupEnvKey+"="+warmupOptionsJSON)
	}
	cmd := ownedCommand(procCtx, invocation, args...)
	cmd.Dir, cmd.WaitDelay = workDir, piChildPipeDrain
	proc, err := piLaunch(profile, cmd)
	if err != nil {
		return 0, err
	}
	proc.sessionDir, proc.cancel = scratchDir, stop
	proc.providerEndpoints = piLoadProviderEndpoints(piAgentDirFromEnv(childEnvironment(env)))
	proc.res.bindLive(workDir, profile, "", proc.pid, "pi", proc.alive)
	proc.run()
	defer func() {
		if proc.stop() {
			piResidents.forget(proc)
		} else {
			piResidents.hold(proc)
		}
	}()

	probeCtx, cancelProbe := context.WithTimeout(ctx, piStartupBudget)
	state, err := proc.call(probeCtx, "get_state", nil, nil)
	if err != nil {
		cancelProbe()
		return 0, fmt.Errorf("Pi prefix warm-up state could not be read: %w", err)
	}
	var catalog piCatalogState
	unmarshalErr := json.Unmarshal(state.Data, &catalog)
	if unmarshalErr != nil {
		cancelProbe()
		if thinking != "" && !opts.AllowEffortClamp {
			return 0, fmt.Errorf("Pi prefix warm-up state could not be parsed for effort %q: %w", effort, unmarshalErr)
		}
		return 0, fmt.Errorf("Pi prefix warm-up state could not be parsed: %w", unmarshalErr)
	}
	if err := validateWarmupStateModel(catalog.Model, model); err != nil {
		cancelProbe()
		return 0, err
	}
	if thinking != "" && !opts.AllowEffortClamp {
		if err := reconcileExplicitWarmupThinking(probeCtx, proc, catalog, model, effort, thinking); err != nil {
			cancelProbe()
			return 0, err
		}
	} else if clamped, ok := piStateThinkingLevel(catalog, thinking); ok {
		if _, err := proc.call(probeCtx, "set_thinking_level", map[string]any{"level": clamped}, nil); err != nil {
			cancelProbe()
			return 0, fmt.Errorf("Pi prefix warm-up thinking level could not be applied: %w", err)
		}
		verifyState, err := proc.call(probeCtx, "get_state", nil, nil)
		if err != nil {
			cancelProbe()
			return 0, fmt.Errorf("Pi prefix warm-up state verification failed: %w", err)
		}
		var updated piCatalogState
		if err := json.Unmarshal(verifyState.Data, &updated); err != nil {
			cancelProbe()
			return 0, fmt.Errorf("Pi prefix warm-up state verification returned invalid JSON: %w", err)
		}
		if err := validateWarmupStateModel(updated.Model, model); err != nil {
			cancelProbe()
			return 0, err
		}
	}
	cancelProbe()

	runCtx, cancel := context.WithCancel(ctx)
	defer cancel()
	turn := newPiTurn(runCtx, cancel, proc, false, releaseFence{}, profile.Logger)
	turn.operationID = profile.TaskID
	turn.oneShot = true
	turn.contextWindow = opts.ContextWindow
	turn.localEngine = normalizePiLocalEngine(profile.LocalEngine)
	// Prefill-only warm-up stops generation right after prefilling the static
	// prefix, so backends may legitimately emit stopReason="length".
	turn.prefillOnly = true
	if err := proc.bind(turn); err != nil {
		return 0, err
	}
	if strings.TrimSpace(prompt) == "" {
		prompt = "."
	}
	go turn.drive(prompt)
	var eventPromptTokens int64
	for ev := range turn.events {
		if ev.Kind == EventModelResponse && !ev.IsError && ev.Response != nil {
			u := ev.Response.Usage
			eventPromptTokens = piSaturatingAddInt64(
				eventPromptTokens,
				piSaturatingAddInt64(piSaturatingAddInt64(u.Input, u.CacheRead), u.CacheWrite),
			)
		}
	}
	outcome := <-turn.outcome
	if outcome.Status != statusCompleted {
		if outcome.Error != "" {
			return 0, fmt.Errorf("Pi prefix warm-up %s: %s", outcome.Status, outcome.Error)
		}
		return 0, fmt.Errorf("Pi prefix warm-up finished with status %s", outcome.Status)
	}
	var totalPromptTokens int64
	for _, count := range outcome.Usage {
		promptTokens := piSaturatingAddInt64(piSaturatingAddInt64(count.Input, count.CacheRead), count.CacheWrite)
		totalPromptTokens = piSaturatingAddInt64(totalPromptTokens, promptTokens)
	}
	if totalPromptTokens == 0 && eventPromptTokens > 0 {
		totalPromptTokens = eventPromptTokens
	}
	if totalPromptTokens > math.MaxInt {
		totalPromptTokens = math.MaxInt
	}
	return int(totalPromptTokens), nil
}

func validateWarmupStateModel(reported piCatalogModel, requestedModel string) error {
	requestedModel = strings.TrimSpace(requestedModel)
	if isPiDefaultModelAlias(requestedModel) {
		return fmt.Errorf("%w: Pi prefix warm-up requires a resolved model, got %q", errPiModelMismatch, requestedModel)
	}
	if !IsManagedPiProvider(reported.Provider) {
		return fmt.Errorf("%w: Pi prefix warm-up resolved unmanaged provider %q", ErrPiModelAuthenticationRequired, piQualifiedModel(reported.Provider, reported.ID))
	}
	qualified := piQualifiedModel(reported.Provider, reported.ID)
	if strings.TrimSpace(reported.ID) == "" || !piModelMatchesRequested(requestedModel, qualified) {
		return fmt.Errorf("%w: Pi prefix warm-up resolved model %q does not match requested model %q", errPiModelMismatch, qualified, requestedModel)
	}
	return nil
}

// reconcileExplicitWarmupThinking fails closed when an explicit warm-up effort
// is unsupported or clamped by Pi's active model profile so a disk pin is never
// stored under a mismatched effort slot name.
func reconcileExplicitWarmupThinking(
	ctx context.Context,
	proc *piProcess,
	catalog piCatalogState,
	model, effort, requestedThinking string,
) error {
	if err := validateWarmupStateModel(catalog.Model, model); err != nil {
		return err
	}
	wantCanonical := canonicalEffortName(requestedThinking)
	if catalog.Model.Reasoning {
		support := piEffortSupport(catalog.Model.ThinkingLevelMap, "")
		if support == nil {
			return fmt.Errorf("Pi model %q has no thinking capability map for warm-up effort %q", model, effort)
		}
		clamped := piClampThinkingToSupport(requestedThinking, support)
		if canonicalEffortName(clamped) != wantCanonical {
			return fmt.Errorf("Pi model %q does not support warm-up effort %q (effective level %q)", model, effort, clamped)
		}
	} else if wantCanonical != "none" {
		return fmt.Errorf("Pi model %q does not support reasoning for warm-up effort %q", model, effort)
	}
	if canonicalEffortName(catalog.ThinkingLevel) == wantCanonical {
		return nil
	}
	if _, err := proc.call(ctx, "set_thinking_level", map[string]any{"level": requestedThinking}, nil); err != nil {
		return fmt.Errorf("Pi prefix warm-up thinking level %q could not be applied: %w", requestedThinking, err)
	}
	verifyState, err := proc.call(ctx, "get_state", nil, nil)
	if err != nil {
		return fmt.Errorf("Pi prefix warm-up state verification failed for effort %q: %w", effort, err)
	}
	var updated piCatalogState
	if err := json.Unmarshal(verifyState.Data, &updated); err != nil {
		return fmt.Errorf("Pi prefix warm-up state verification returned invalid JSON for effort %q: %w", effort, err)
	}
	if err := validateWarmupStateModel(updated.Model, model); err != nil {
		return err
	}
	if canonicalEffortName(updated.ThinkingLevel) != wantCanonical {
		return fmt.Errorf("Pi prefix warm-up thinking level mismatch: requested %q, effective %q", requestedThinking, updated.ThinkingLevel)
	}
	return nil
}
