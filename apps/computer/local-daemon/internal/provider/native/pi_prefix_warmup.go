package native

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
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

// PiPrefixWarmupOptions configures scratch, work, and optional skills paths.
type PiPrefixWarmupOptions struct {
	ScratchDir string
	WorkDir    string
	SkillsDir  string
}

// WarmupPiPrefixWithResult runs a prefix warm-up using the managed Pi RPC and
// returns the reported prefilled token count when available.
func WarmupPiPrefixWithResult(ctx context.Context, profile Profile, opts PiPrefixWarmupOptions, instructionsFile, model, effort string, pin StrataPinSpec, mcpConfig json.RawMessage) (int, error) {
	if pin.Resident == "cache" && !pin.PrefillOnly {
		return 0, errors.New("Pi prefix warm-up resident \"cache\" requires prefill_only")
	}
	if pin.RequireTransactional && pin.Resident != "cache" {
		return 0, errors.New("Pi prefix warm-up require_transactional requires resident \"cache\"")
	}
	dir := strings.TrimSpace(opts.WorkDir)
	if dir == "" {
		dir = strings.TrimSpace(opts.ScratchDir)
	}
	if err := WarmupPiPrefix(ctx, profile, dir, instructionsFile, model, effort, pin, mcpConfig); err != nil {
		return 0, err
	}
	return 0, nil
}

// PiOMLXWarmupOptions configures an oMLX standard OpenAI max_tokens=1 Pi prefix
// warm-up turn so its deferred MCP exposure matches real Runs on the model.
// Prompt optionally sets the user turn message (default "."); hybrid GDN models
// (Qwen3.5/Qwen3.6) run two forked prompts ("a" and "b") against the identical
// static system prompt to establish a shared boundary snapshot (CD-10).
type PiOMLXWarmupOptions struct {
	ContextWindow int
	Prompt        string
}

// WarmupPiPrefix runs one tool-0-matching Pi RPC turn with prefill-only KV
// pinning enabled through the managed Pi extension, without writing a session
// file on disk. When effort is non-empty, Pi is launched with the matching
// --thinking level and reconciled against get_state before sending the warm-up
// prompt. When mcpConfig configures managed MCP servers, Pi loads them and
// exposes mcp__* tools in the warm-up turn's tool declarations.
func WarmupPiPrefix(ctx context.Context, profile Profile, dir, instructionsFile, model, effort string, pin StrataPinSpec, mcpConfig json.RawMessage) error {
	if strings.TrimSpace(pin.Name) == "" {
		return errors.New("Pi prefix warm-up requires a pin name")
	}
	pinJSON, err := json.Marshal(pin)
	if err != nil {
		return fmt.Errorf("encode Pi strata_pin payload: %w", err)
	}
	return warmupPiPrefixCore(ctx, profile, dir, instructionsFile, model, effort, mcpConfig, map[string]string{
		piStrataPinEnvKey:  string(pinJSON),
		piOMLXWarmupEnvKey: "",
	}, pin.PrefillOnly, ".")
}

// WarmupPiOMLXPrefix runs one tool-0-matching Pi RPC turn for oMLX using
// standard OpenAI max_tokens=1 prefill (without PolyStrata strata_pin) so oMLX
// persists the static system prompt + tool declaration prefix into its paged
// RAM / SSD KV cache.
func WarmupPiOMLXPrefix(ctx context.Context, profile Profile, dir, instructionsFile, model string, mcpConfig json.RawMessage, opts ...PiOMLXWarmupOptions) error {
	extraEnv := map[string]string{
		piOMLXWarmupEnvKey:       "1",
		piStrataPinEnvKey:        "",
		piDeferExternalMCPEnvKey: "1",
	}
	prompt := "."
	if len(opts) > 0 {
		if trimmed := strings.TrimSpace(opts[0].Prompt); trimmed != "" {
			prompt = trimmed
		}
	}
	if strings.TrimSpace(profile.LocalEngine) == "" {
		profile.LocalEngine = "omlx"
	}
	return warmupPiPrefixCore(ctx, profile, dir, instructionsFile, model, "", mcpConfig, extraEnv, true, prompt)
}

func warmupPiPrefixCore(
	ctx context.Context,
	profile Profile,
	dir, instructionsFile, model, effort string,
	mcpConfig json.RawMessage,
	extraEnv map[string]string,
	prefillOnly bool,
	prompt string,
) error {
	if err := piCheckExtension(profile.ManagedMCPExtension); err != nil {
		return err
	}
	if strings.TrimSpace(instructionsFile) == "" {
		return errors.New("Pi prefix warm-up requires an instructions file")
	}
	model = strings.TrimSpace(model)
	if isPiDefaultModelAlias(model) {
		return errors.New("Pi prefix warm-up requires a resolved model")
	}
	if strings.TrimSpace(dir) == "" {
		return errors.New("Pi prefix warm-up requires a working directory")
	}
	thinking, err := piThinkingLevel(strings.ToLower(strings.TrimSpace(effort)))
	if err != nil {
		return err
	}
	var mcp piMCPWiring
	if len(bytes.TrimSpace(mcpConfig)) > 0 {
		if mcp, err = piPrepareMCP(mcpConfig, profile.ManagedMCPExtension, dir); err != nil {
			return err
		}
		defer mcp.remove()
	}
	program, err := piResolveProgram(profile.Program)
	if err != nil {
		return err
	}
	if profile.Logger == nil {
		profile.Logger = slog.Default()
	}

	env := make(map[string]string, len(profile.Env)+len(extraEnv)+4)
	for key, value := range profile.Env {
		env[key] = value
	}
	for key, value := range extraEnv {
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

	args := append([]string{"--mode", "rpc", "--no-session"}, PiRPCResourceArgs(instructionsFile)...)
	args = append(args, "--model", model)
	if thinking != "" {
		args = append(args, "--thinking", thinking)
	}
	args = append(args, "--extension", profile.ManagedMCPExtension, "--tools", tools)

	procCtx, stop := context.WithCancel(context.Background())
	defer stop()
	cmd := ownedCommand(procCtx, profileInvocation(program, nil, env), args...)
	cmd.Dir, cmd.WaitDelay = dir, piChildPipeDrain
	proc, err := piLaunch(profile, cmd)
	if err != nil {
		return err
	}
	strataPinActive := strings.TrimSpace(env[piStrataPinEnvKey]) != ""
	proc.sessionDir, proc.cancel = dir, stop
	proc.strataPinActive = strataPinActive
	proc.providerEndpoints = piLoadProviderEndpoints(piAgentDirFromEnv(childEnvironment(env)))
	proc.res.bindLive(dir, profile, "", proc.pid, "pi", proc.alive)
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
		return fmt.Errorf("Pi prefix warm-up state could not be read: %w", err)
	}
	var catalog piCatalogState
	if err := json.Unmarshal(state.Data, &catalog); err != nil {
		cancelProbe()
		if thinking != "" {
			return fmt.Errorf("Pi prefix warm-up state could not be parsed for effort %q: %w", effort, err)
		}
		return fmt.Errorf("Pi prefix warm-up state could not be parsed: %w", err)
	}
	if err := validateWarmupStateModel(catalog.Model, model); err != nil {
		cancelProbe()
		return err
	}
	if thinking != "" {
		if err := reconcileExplicitWarmupThinking(probeCtx, proc, catalog, model, effort, thinking); err != nil {
			cancelProbe()
			return err
		}
	} else if clamped, ok := piStateThinkingLevel(catalog, ""); ok {
		if _, err := proc.call(probeCtx, "set_thinking_level", map[string]any{"level": clamped}, nil); err != nil {
			cancelProbe()
			return fmt.Errorf("Pi prefix warm-up thinking level could not be applied: %w", err)
		}
		verifyState, err := proc.call(probeCtx, "get_state", nil, nil)
		if err != nil {
			cancelProbe()
			return fmt.Errorf("Pi prefix warm-up state verification failed: %w", err)
		}
		var updated piCatalogState
		if err := json.Unmarshal(verifyState.Data, &updated); err != nil {
			cancelProbe()
			return fmt.Errorf("Pi prefix warm-up state verification returned invalid JSON: %w", err)
		}
		if err := validateWarmupStateModel(updated.Model, model); err != nil {
			cancelProbe()
			return err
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
	// Prefill-only warm-up stops generation right after prefilling the static
	// prefix, so backends may legitimately emit stopReason="length".
	turn.prefillOnly = prefillOnly
	if err := proc.bind(turn); err != nil {
		return err
	}
	if strings.TrimSpace(prompt) == "" {
		prompt = "."
	}
	go turn.drive(prompt)
	for range turn.events {
	}
	outcome := <-turn.outcome
	if outcome.Status != statusCompleted {
		if outcome.Error != "" {
			return fmt.Errorf("Pi prefix warm-up %s: %s", outcome.Status, outcome.Error)
		}
		return fmt.Errorf("Pi prefix warm-up finished with status %s", outcome.Status)
	}
	return nil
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
