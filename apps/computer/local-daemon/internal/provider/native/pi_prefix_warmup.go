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
// one-shot Pi prefix warm-up turn via LINGER_PI_STRATA_PIN. Only fields
// accepted by PolyStrata's strict request validator are serialized.
type StrataPinSpec struct {
	Name        string `json:"name"`
	PrefillOnly bool   `json:"prefill_only"`
	Resident    string `json:"resident,omitempty"`
	Anchor      string `json:"anchor,omitempty"`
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
// file on disk. When mcpConfig configures managed MCP servers, Pi loads them
// and exposes mcp__* tools in the warm-up turn's tool declarations.
func WarmupPiPrefix(ctx context.Context, profile Profile, dir, instructionsFile, model string, pin StrataPinSpec, mcpConfig json.RawMessage) error {
	if strings.TrimSpace(pin.Name) == "" {
		return errors.New("Pi prefix warm-up requires a pin name")
	}
	pinJSON, err := json.Marshal(pin)
	if err != nil {
		return fmt.Errorf("encode Pi strata_pin payload: %w", err)
	}
	return warmupPiPrefixCore(ctx, profile, dir, instructionsFile, model, mcpConfig, map[string]string{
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
		piOMLXWarmupEnvKey: "1",
		piStrataPinEnvKey:  "",
	}
	prompt := "."
	if len(opts) > 0 {
		if opts[0].ContextWindow > 0 && opts[0].ContextWindow <= piMinimalSkillsMaxContextWindow {
			extraEnv[piDeferExternalMCPEnvKey] = "1"
		}
		if trimmed := strings.TrimSpace(opts[0].Prompt); trimmed != "" {
			prompt = trimmed
		}
	}
	if strings.TrimSpace(profile.LocalEngine) == "" {
		profile.LocalEngine = "omlx"
	}
	return warmupPiPrefixCore(ctx, profile, dir, instructionsFile, model, mcpConfig, extraEnv, true, prompt)
}

func warmupPiPrefixCore(
	ctx context.Context,
	profile Profile,
	dir, instructionsFile, model string,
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
	if strings.TrimSpace(model) == "" || model == piDefaultModel {
		return errors.New("Pi prefix warm-up requires a resolved model")
	}
	if strings.TrimSpace(dir) == "" {
		return errors.New("Pi prefix warm-up requires a working directory")
	}
	var mcp piMCPWiring
	var err error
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
	args = append(args, "--model", model, "--extension", profile.ManagedMCPExtension, "--tools", tools)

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
	proc.res.bind(dir, profile)
	proc.run()
	defer func() {
		if proc.stop() {
			piResidents.forget(proc)
		} else {
			piResidents.hold(proc)
		}
	}()

	probeCtx, cancelProbe := context.WithTimeout(ctx, piStartupBudget)
	_, err = proc.call(probeCtx, "get_state", nil, nil)
	cancelProbe()
	if err != nil {
		return fmt.Errorf("Pi prefix warm-up state could not be read: %w", err)
	}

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
