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
	piStrataPinEnvKey  = "LINGER_PI_STRATA_PIN"
	piOMLXWarmupEnvKey = "LINGER_PI_OMLX_WARMUP"
)

// StrataPinSpec describes the PolyStrata `strata_pin` payload attached to a
// one-shot Pi prefix warm-up turn via LINGER_PI_STRATA_PIN. Resident uses the
// canonical values "ram" (kept in host RAM) and "disk" (persisted on SSD with
// lazy on-demand loading). Only fields accepted by PolyStrata's strict request
// validator are serialized.
type StrataPinSpec struct {
	Name                 string `json:"name"`
	PrefillOnly          bool   `json:"prefill_only"`
	Resident             string `json:"resident,omitempty"`
	Anchor               string `json:"anchor,omitempty"`
	RequireTransactional bool   `json:"require_transactional,omitempty"`
}

// PiPrefixWarmupOptions configures scratch files, Pi child working directory,
// optional skills directory, and context/micro-prefix settings for a one-shot
// Pi prefix warm-up turn.
type PiPrefixWarmupOptions struct {
	ScratchDir         string
	WorkDir            string
	SkillsDir          string
	ContextWindow      int
	DisableMicroPrefix bool
}

// WarmupPiPrefixWithResult runs one tool-0-matching Pi RPC prefix warm-up turn
// with explicit scratch, working, and optional skills directories, returning
// the total prefilled prompt tokens reported by Pi's turn usage.
func WarmupPiPrefixWithResult(
	ctx context.Context,
	profile Profile,
	opts PiPrefixWarmupOptions,
	instructionsFile, model, effort string,
	pin StrataPinSpec,
	mcpConfig json.RawMessage,
) (int, error) {
	if err := ctx.Err(); err != nil {
		return 0, err
	}
	if strings.TrimSpace(pin.Name) == "" {
		return 0, errors.New("Pi prefix warm-up requires a pin name")
	}
	if pin.Resident == "cache" && !pin.PrefillOnly {
		return 0, errors.New("Pi prefix warm-up resident \"cache\" requires prefill_only")
	}
	if pin.RequireTransactional && pin.Resident != "cache" {
		return 0, errors.New("Pi prefix warm-up require_transactional requires resident \"cache\"")
	}
	pinJSON, err := json.Marshal(pin)
	if err != nil {
		return 0, fmt.Errorf("encode Pi strata_pin payload: %w", err)
	}
	deferExternal := "1"
	if !usesMinimalSkillIndex(RunSpec{
		Model:              model,
		ContextWindow:      opts.ContextWindow,
		DisableMicroPrefix: opts.DisableMicroPrefix,
	}) {
		deferExternal = "0"
	}
	extraEnv := map[string]string{
		piStrataPinEnvKey:        string(pinJSON),
		piOMLXWarmupEnvKey:       "",
		piDeferExternalMCPEnvKey: deferExternal,
	}
	return warmupPiPrefixCore(ctx, profile, piPrefixWarmupCoreParams{
		scratchDir:       opts.ScratchDir,
		workDir:          opts.WorkDir,
		skillsDir:        opts.SkillsDir,
		instructionsFile: instructionsFile,
		model:            model,
		effort:           effort,
		contextWindow:    opts.ContextWindow,
		mcpConfig:        mcpConfig,
		extraEnv:         extraEnv,
		prefillOnly:      pin.PrefillOnly,
		strictEffort:     pin.Resident != "cache",
		prompt:           ".",
	})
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
func WarmupPiPrefix(ctx context.Context, profile Profile, dir, instructionsFile, model, effort string, pin StrataPinSpec, mcpConfig json.RawMessage, opts ...PiPrefixWarmupOptions) error {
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
	_, err := WarmupPiPrefixWithResult(ctx, profile, opt, instructionsFile, model, effort, pin, mcpConfig)
	return err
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
	deferExternal := "1"
	if !usesMinimalSkillIndex(RunSpec{
		Model:              model,
		ContextWindow:      opt.ContextWindow,
		DisableMicroPrefix: opt.DisableMicroPrefix,
	}) {
		deferExternal = "0"
	}
	extraEnv := map[string]string{
		piOMLXWarmupEnvKey:       "1",
		piStrataPinEnvKey:        "",
		piDeferExternalMCPEnvKey: deferExternal,
	}
	prompt := "."
	if trimmed := strings.TrimSpace(opt.Prompt); trimmed != "" {
		prompt = trimmed
	}
	if strings.TrimSpace(profile.LocalEngine) == "" {
		profile.LocalEngine = "omlx"
	}
	scratchDir := strings.TrimSpace(opt.ScratchDir)
	if scratchDir == "" {
		scratchDir = dir
	}
	return warmupPiPrefixCore(ctx, profile, piPrefixWarmupCoreParams{
		scratchDir:       scratchDir,
		workDir:          dir,
		skillsDir:        opt.SkillsDir,
		instructionsFile: instructionsFile,
		model:            model,
		effort:           opt.Effort,
		contextWindow:    opt.ContextWindow,
		mcpConfig:        mcpConfig,
		extraEnv:         extraEnv,
		prefillOnly:      true,
		strictEffort:     false,
		prompt:           prompt,
	})
}

type piPrefixWarmupCoreParams struct {
	scratchDir       string
	workDir          string
	skillsDir        string
	instructionsFile string
	model            string
	effort           string
	contextWindow    int
	mcpConfig        json.RawMessage
	extraEnv         map[string]string
	prefillOnly      bool
	strictEffort     bool
	prompt           string
}

func warmupPiPrefixCore(
	ctx context.Context,
	profile Profile,
	params piPrefixWarmupCoreParams,
) (int, error) {
	if err := ctx.Err(); err != nil {
		return 0, err
	}
	if err := piCheckExtension(profile.ManagedMCPExtension); err != nil {
		return 0, err
	}
	if strings.TrimSpace(params.instructionsFile) == "" {
		return 0, errors.New("Pi prefix warm-up requires an instructions file")
	}
	model := strings.TrimSpace(params.model)
	if isPiDefaultModelAlias(model) {
		return 0, errors.New("Pi prefix warm-up requires a resolved model")
	}
	scratchDir := strings.TrimSpace(params.scratchDir)
	workDir := strings.TrimSpace(params.workDir)
	if workDir == "" {
		workDir = scratchDir
	}
	if scratchDir == "" {
		scratchDir = workDir
	}
	if workDir == "" {
		return 0, errors.New("Pi prefix warm-up requires a working directory")
	}
	thinking, err := piThinkingLevel(strings.ToLower(strings.TrimSpace(params.effort)))
	if err != nil {
		return 0, err
	}
	if err := ctx.Err(); err != nil {
		return 0, err
	}
	var mcp piMCPWiring
	if len(bytes.TrimSpace(params.mcpConfig)) > 0 {
		if mcp, err = piPrepareMCP(params.mcpConfig, profile.ManagedMCPExtension, scratchDir); err != nil {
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

	env := make(map[string]string, len(profile.Env)+len(params.extraEnv)+4)
	for key, value := range profile.Env {
		env[key] = value
	}
	for key, value := range params.extraEnv {
		if value == "" {
			delete(env, key)
			continue
		}
		env[key] = value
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

	args := append([]string{"--mode", "rpc", "--no-session"}, PiRPCResourceArgs(params.instructionsFile)...)
	args = append(args, "--model", model)
	if thinking != "" {
		args = append(args, "--thinking", thinking)
	}
	if skillsDir := strings.TrimSpace(params.skillsDir); skillsDir != "" {
		if info, statErr := os.Stat(skillsDir); statErr == nil && info.IsDir() {
			args = append(args, "--skill", skillsDir)
		}
	}
	args = append(args, "--extension", profile.ManagedMCPExtension, "--tools", tools)

	if err := ctx.Err(); err != nil {
		return 0, err
	}
	procCtx, stop := context.WithCancel(context.Background())
	defer stop()
	cmd := ownedCommand(procCtx, profileInvocation(program, nil, env), args...)
	cmd.Dir, cmd.WaitDelay = workDir, piChildPipeDrain
	proc, err := piLaunch(profile, cmd)
	if err != nil {
		return 0, err
	}
	strataPinActive := strings.TrimSpace(env[piStrataPinEnvKey]) != ""
	proc.sessionDir, proc.cancel = scratchDir, stop
	proc.strataPinActive = strataPinActive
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
	if err := json.Unmarshal(state.Data, &catalog); err != nil {
		cancelProbe()
		if thinking != "" {
			return 0, fmt.Errorf("Pi prefix warm-up state could not be parsed for effort %q: %w", params.effort, err)
		}
		return 0, fmt.Errorf("Pi prefix warm-up state could not be parsed: %w", err)
	}
	if err := validateWarmupStateModel(catalog.Model, model); err != nil {
		cancelProbe()
		return 0, err
	}
	if thinking != "" && params.strictEffort {
		if err := reconcileExplicitWarmupThinking(probeCtx, proc, catalog, model, params.effort, thinking); err != nil {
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
	turn.strataPinActive = strataPinActive
	turn.localEngine = normalizePiLocalEngine(profile.LocalEngine)
	turn.contextWindow = params.contextWindow
	// Prefill-only warm-up stops generation right after prefilling the static
	// prefix, so backends may legitimately emit stopReason="length".
	turn.prefillOnly = params.prefillOnly
	if err := proc.bind(turn); err != nil {
		return 0, err
	}
	prompt := params.prompt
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
