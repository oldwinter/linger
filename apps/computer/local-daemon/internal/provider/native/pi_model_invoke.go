package native

import (
	"context"
	_ "embed"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"maps"
	"path/filepath"
	"strings"
	"unicode/utf8"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
)

// PiOMLXCacheStoreOffEnvKey instructs one-shot Pi background extensions to set
// X-oMLX-Cache-Store: off so auxiliary calls do not evict hot dialog KV blocks.
const PiOMLXCacheStoreOffEnvKey = "LINGER_PI_OMLX_CACHE_STORE_OFF"

// PiOMLXCacheOffEnvKey instructs Pi extensions to set X-oMLX-Cache: off so
// incognito/ephemeral chats and pure probes neither read nor write oMLX >= v0.8.6
// prefix cache blocks.
const PiOMLXCacheOffEnvKey = "LINGER_PI_OMLX_CACHE_OFF"

//go:embed pi_structured_output.mjs
var piStructuredOutputExtensionSource []byte

//go:embed pi_omlx_cache_off.mjs
var piOMLXCacheOffExtensionSource []byte

// IsOMLXLocalEngine reports whether engine names a local oMLX or MLX server
// that supports X-oMLX-Cache-Store: off cache-pollution protection.
func IsOMLXLocalEngine(engine string) bool {
	normalized := normalizePiLocalEngine(engine)
	return normalized == "omlx" || normalized == "mlx"
}

// IsOMLXPiModel reports whether model names a direct local oMLX- or MLX-backed
// Pi model ID. Models routed via extgw-magpie/* return false so direct loopback
// oMLX headers (X-oMLX-Cache-Store: off) are never sent through external gateways.
func IsOMLXPiModel(model string) bool {
	lower := strings.ToLower(strings.TrimSpace(model))
	if lower == "" || IsExternalGatewayPiModel(lower) || IsByokPiModel(lower) {
		return false
	}
	lower = strings.TrimPrefix(lower, "localmodels-library/")
	return strings.HasPrefix(lower, "localmodels-lib-omlx-") ||
		strings.HasPrefix(lower, "localmodels-lib-mlx-") ||
		strings.HasPrefix(lower, "omlx/") ||
		strings.HasPrefix(lower, "omlx-") ||
		strings.HasPrefix(lower, "o-mlx/") ||
		strings.HasPrefix(lower, "o-mlx-") ||
		strings.HasPrefix(lower, "mlx/") ||
		strings.HasPrefix(lower, "mlx-")
}

// WritePiOMLXCacheStoreOffExtension writes a minimal Pi extension into
// scratchDir that attaches X-oMLX-Cache-Store: off to outbound provider headers
// for one-shot background calls (summaries, title generation, extraction).
func WritePiOMLXCacheStoreOffExtension(scratchDir string) (string, error) {
	if err := privatefs.EnsureDir(scratchDir); err != nil {
		return "", err
	}
	extPath := filepath.Join(scratchDir, "pi_omlx_cache_off.mjs")
	if err := privatefs.WriteFile(extPath, piOMLXCacheOffExtensionSource, true); err != nil {
		return "", err
	}
	return extPath, nil
}

// PiSamplingDefaults carries family-level sampling fallbacks applied only when
// neither the caller nor Pi's saved model settings (samplingParams /
// samplingParamsByThinkingLevel) already specify a field.
type PiSamplingDefaults struct {
	Temperature       *float64 `json:"temperature,omitempty"`
	TopP              *float64 `json:"top_p,omitempty"`
	TopK              *int     `json:"top_k,omitempty"`
	MinP              *float64 `json:"min_p,omitempty"`
	PresencePenalty   *float64 `json:"presence_penalty,omitempty"`
	RepetitionPenalty *float64 `json:"repetition_penalty,omitempty"`
}

func (d *PiSamplingDefaults) hasAny() bool {
	return d != nil && (d.Temperature != nil ||
		d.TopP != nil ||
		d.TopK != nil ||
		d.MinP != nil ||
		d.PresencePenalty != nil ||
		d.RepetitionPenalty != nil)
}

// PiRequestOptions configures outbound provider request overrides injected by
// the embedded before_provider_request Pi extension.
type PiRequestOptions struct {
	Schema                json.RawMessage     `json:"schema,omitempty"`
	Messages              []map[string]string `json:"messages,omitempty"`
	ReasoningBudgetTokens int                 `json:"reasoning_budget_tokens,omitempty"`
	ReasoningBudgetField  string              `json:"reasoning_budget_field,omitempty"`
	Temperature           *float64            `json:"temperature,omitempty"`
	TopP                  *float64            `json:"top_p,omitempty"`
	TopK                  *int                `json:"top_k,omitempty"`
	MinP                  *float64            `json:"min_p,omitempty"`
	PresencePenalty       *float64            `json:"presence_penalty,omitempty"`
	RepetitionPenalty     *float64            `json:"repetition_penalty,omitempty"`
	SamplingDefaults      *PiSamplingDefaults `json:"sampling_defaults,omitempty"`
	MaxTokens             int                 `json:"max_tokens,omitempty"`
	DisableThinking       bool                `json:"disable_thinking,omitempty"`
	LocalModel            bool                `json:"local_model,omitempty"`
	LoRAAdapter           string              `json:"lora_adapter,omitempty"`
}

// NeedsExtension reports whether any request override requires loading the
// before_provider_request Pi extension.
func (o PiRequestOptions) NeedsExtension() bool {
	return o.Schema != nil ||
		len(o.Messages) > 0 ||
		o.ReasoningBudgetTokens > 0 ||
		o.Temperature != nil ||
		o.TopP != nil ||
		o.TopK != nil ||
		o.MinP != nil ||
		o.PresencePenalty != nil ||
		o.RepetitionPenalty != nil ||
		o.SamplingDefaults.hasAny() ||
		o.MaxTokens > 0 ||
		o.DisableThinking ||
		strings.TrimSpace(o.LoRAAdapter) != ""
}

// WritePiStructuredOutputExtension writes the request options and the embedded minimal
// before_provider_request extension into scratchDir and returns the extension
// path to pass to `pi --extension`.
func WritePiStructuredOutputExtension(scratchDir string, schema json.RawMessage, reasoningBudget int) (string, error) {
	if err := ValidatePiNativeOutputSchema(schema); err != nil {
		return "", err
	}
	return WritePiRequestOptionsExtension(scratchDir, PiRequestOptions{
		Schema:                schema,
		ReasoningBudgetTokens: reasoningBudget,
	})
}

// ErrPiInvalidOutputSchema reports that a caller supplied an empty, invalid
// UTF-8, or malformed native JSON output schema that is not a valid JSON object.
var ErrPiInvalidOutputSchema = errors.New("Pi native output schema is invalid JSON")

// ErrPiInvalidOMLXLoRAAdapter reports that a per-request oMLX LoRA adapter
// identifier failed strict safety validation.
var ErrPiInvalidOMLXLoRAAdapter = errors.New("invalid per-request oMLX LoRA adapter identifier")

// ValidatePiOMLXLoRAAdapter validates an optional per-request oMLX LoRA
// adapter identifier, forbidding whitespace, path traversal (".."), absolute
// paths, leading "-", backslashes, query/fragment/percent characters, and
// control characters.
func ValidatePiOMLXLoRAAdapter(raw string) (string, error) {
	if raw == "" {
		return "", nil
	}
	if raw != strings.TrimSpace(raw) || len(raw) > 160 {
		return "", ErrPiInvalidOMLXLoRAAdapter
	}
	if strings.HasPrefix(raw, "/") || strings.HasSuffix(raw, "/") || strings.HasPrefix(raw, "-") ||
		strings.Contains(raw, "..") || strings.Contains(raw, "//") ||
		(len(raw) >= 2 && raw[1] == ':' && ((raw[0] >= 'a' && raw[0] <= 'z') || (raw[0] >= 'A' && raw[0] <= 'Z'))) {
		return "", ErrPiInvalidOMLXLoRAAdapter
	}
	for i := 0; i < len(raw); i++ {
		c := raw[i]
		isAlphaNum := (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9')
		if !isAlphaNum && c != '.' && c != '_' && c != '-' && c != ':' && c != '/' {
			return "", ErrPiInvalidOMLXLoRAAdapter
		}
	}
	return raw, nil
}

func isJSONWhitespaceByte(b byte) bool {
	return b == ' ' || b == '\t' || b == '\r' || b == '\n'
}

func trimJSONWhitespace(raw []byte) []byte {
	start := 0
	for start < len(raw) && isJSONWhitespaceByte(raw[start]) {
		start++
	}
	end := len(raw)
	for end > start && isJSONWhitespaceByte(raw[end-1]) {
		end--
	}
	return raw[start:end]
}

func hasPiNativeOutputSchema(raw json.RawMessage) bool {
	return len(trimJSONWhitespace(raw)) > 0
}

// ValidatePiNativeOutputSchema validates an explicitly required native JSON
// output schema. The exact raw bytes must be valid UTF-8 encoding a single
// valid RFC 8259 JSON object (optional RFC 8259 whitespace around it only),
// never empty or whitespace-only.
func ValidatePiNativeOutputSchema(raw json.RawMessage) error {
	trimmed := trimJSONWhitespace(raw)
	if len(trimmed) == 0 || !utf8.Valid(raw) || !json.Valid(raw) || trimmed[0] != '{' {
		return ErrPiInvalidOutputSchema
	}
	return nil
}

// validateOptionalPiNativeOutputSchema validates PiRequestOptions.Schema when
// populated. Nil keeps schema omitted for plain-text calls; any explicitly
// supplied non-nil value (including empty or whitespace-only bytes) must be a
// valid UTF-8 JSON object.
func validateOptionalPiNativeOutputSchema(raw json.RawMessage) (json.RawMessage, error) {
	if raw == nil {
		return nil, nil
	}
	if err := ValidatePiNativeOutputSchema(raw); err != nil {
		return nil, err
	}
	return raw, nil
}

// WritePiRequestOptionsExtension writes outbound request options (optional JSON
// schema, sampling temperature, max_tokens, reasoning budget, and explicit
// enable_thinking=false disable) and the embedded before_provider_request
// extension into scratchDir.
func WritePiRequestOptionsExtension(scratchDir string, opts PiRequestOptions) (string, error) {
	schema, err := validateOptionalPiNativeOutputSchema(opts.Schema)
	if err != nil {
		return "", err
	}
	opts.Schema = schema
	if opts.LoRAAdapter != "" {
		validLoRA, loraErr := ValidatePiOMLXLoRAAdapter(opts.LoRAAdapter)
		if loraErr != nil {
			return "", loraErr
		}
		opts.LoRAAdapter = validLoRA
	}
	if err := privatefs.EnsureDir(scratchDir); err != nil {
		return "", err
	}
	opts = sanitizePiRequestOptionsSampling(opts)
	data, err := json.Marshal(opts)
	if err != nil {
		return "", err
	}
	if err := privatefs.WriteFile(filepath.Join(scratchDir, "structured.json"), data, true); err != nil {
		return "", err
	}
	extPath := filepath.Join(scratchDir, "pi_structured_output.mjs")
	if err := privatefs.WriteFile(extPath, piStructuredOutputExtensionSource, true); err != nil {
		return "", err
	}
	return extPath, nil
}

// An explicit message list excludes Pi's runtime metadata (including its
// working directory) from requests that produce public text.
func writePiStructuredOutputExtension(scratchDir string, schema json.RawMessage, messages []map[string]string, reasoningBudget int) (string, error) {
	if err := ValidatePiNativeOutputSchema(schema); err != nil {
		return "", err
	}
	return WritePiRequestOptionsExtension(scratchDir, PiRequestOptions{
		Schema:                schema,
		Messages:              messages,
		ReasoningBudgetTokens: reasoningBudget,
	})
}

// WritePiPriorityExtension writes only the embedded minimal Pi extension
// without structured.json so plain-text and prompt-guided tool-free calls can
// propagate opt-in X-Skydive-Priority headers to managed Kits without forcing
// response_format json_schema.
func WritePiPriorityExtension(scratchDir string) (string, error) {
	if err := privatefs.EnsureDir(scratchDir); err != nil {
		return "", err
	}
	extPath := filepath.Join(scratchDir, "pi_structured_output.mjs")
	if err := privatefs.WriteFile(extPath, piStructuredOutputExtensionSource, true); err != nil {
		return "", err
	}
	return extPath, nil
}

// InvokePiModel runs a single tool-free RPC turn on Pi, using model when
// specified (or Pi's default model when omitted), with the same Pi profile
// and event handling as managed execution but no persistent session. scratchDir
// isolates per-call residency tracking when callers share an empty working
// directory. It returns the model Pi ran.
func InvokePiModel(ctx context.Context, profile Profile, dir, scratchDir, instructionsFile, model, prompt, effort string) (Outcome, string, error) {
	return InvokePiModelWithExtension(ctx, profile, dir, scratchDir, instructionsFile, "", model, prompt, effort)
}

// InvokePiModelWithExtension runs a single tool-free RPC turn on Pi and
// optionally loads extensionFile (used to inject native response_format
// json_schema on capable endpoints such as llama.cpp, oMLX, and MLX, or
// X-oMLX-Cache-Store: off for one-shot auxiliary calls).
func InvokePiModelWithExtension(ctx context.Context, profile Profile, dir, scratchDir, instructionsFile, extensionFile, model, prompt, effort string) (outcome Outcome, reportedModel string, err error) {
	return InvokePiModelStreaming(ctx, profile, dir, scratchDir, instructionsFile, extensionFile, model, prompt, effort, nil)
}

// InvokePiModelStreaming runs a single tool-free RPC turn on Pi, optionally
// loading extensionFile and forwarding incremental text chunks to onDelta.
func InvokePiModelStreaming(ctx context.Context, profile Profile, dir, scratchDir, instructionsFile, extensionFile, model, prompt, effort string, onDelta func(string)) (outcome Outcome, reportedModel string, err error) {
	return invokePiModelStreaming(ctx, profile, dir, scratchDir, instructionsFile, extensionFile, model, prompt, effort, onDelta, nil)
}

const (
	localModelsLibraryPrefix   = "localmodels-library/"
	localModelsLibraryIDPrefix = "localmodels-lib-"
)

func normalizePiModelSelector(model string) string {
	trimmed := strings.TrimSpace(model)
	if rest, ok := strings.CutPrefix(trimmed, localModelsLibraryPrefix); ok {
		if strings.HasPrefix(rest, localModelsLibraryIDPrefix) {
			return rest
		}
	}
	return trimmed
}

func isPiDefaultModelAlias(model string) bool {
	normalized := strings.ToLower(strings.TrimSpace(model))
	return normalized == "" || normalized == piDefaultModel || normalized == "default"
}

func piModelMatchesRequested(requested, reported string) bool {
	req := normalizePiModelSelector(requested)
	if isPiDefaultModelAlias(req) {
		return true
	}
	rep := normalizePiModelSelector(reported)
	return rep != "" && rep == req
}

func invokePiModelStreaming(ctx context.Context, profile Profile, dir, scratchDir, instructionsFile, extensionFile, model, prompt, effort string, onDelta func(string), requiredEndpoint *piProviderEndpointMeta) (outcome Outcome, reportedModel string, err error) {
	thinking, err := piThinkingLevel(effort)
	if err != nil {
		return Outcome{}, "", err
	}
	requireLocalModel := profile.LocalOnly
	if requireLocalModel {
		if isPiDefaultModelAlias(model) || !IsLocalManagedPiModel(model) {
			return Outcome{}, "", errors.New("Pi local model constraint requires an explicit managed local model")
		}
	} else if requiredEndpoint != nil {
		if isPiDefaultModelAlias(model) || !IsManagedPiModel(model) {
			return Outcome{}, "", errors.New("Pi pinned endpoint constraint requires an explicit managed model")
		}
	} else if model != "" && model != piDefaultModel && !IsManagedPiModel(model) {
		return Outcome{}, "", ErrPiModelAuthenticationRequired
	}
	args := append([]string{"--mode", "rpc", "--no-session", "--no-tools"}, PiRPCResourceArgs(instructionsFile)...)
	if extensionFile != "" {
		args = append(args, "--extension", extensionFile)
	}
	if model != "" && model != piDefaultModel {
		args = append(args, "--model", model)
	}
	if thinking != "" {
		args = append(args, "--thinking", thinking)
	}
	profile.Logger = slog.Default()
	env := profile.Env
	if extensionFile != "" && profile.ManagedMCPExtension != "" {
		env = maps.Clone(profile.Env)
		if env == nil {
			env = make(map[string]string, 2)
		}
		piExtensionNodePath(env, profile.ManagedMCPExtension)
	}
	procCtx, stop := context.WithCancel(context.Background())
	defer stop()
	var releaseTemp func() error
	if profile.RetainProcessTemp != nil {
		var retainErr error
		if releaseTemp, retainErr = profile.RetainProcessTemp(); retainErr != nil {
			return Outcome{}, "", retainErr
		}
	}
	cmd := ownedCommand(procCtx, profileInvocation(profile.Program, nil, env).WithSandbox(profile.SandboxPolicy, profile.SandboxApplyOptions, profile.OnSandboxCleanup), args...)
	cmd.Dir, cmd.WaitDelay = dir, piChildPipeDrain
	proc, err := piLaunch(profile, cmd)
	if err != nil {
		if releaseTemp != nil {
			_ = releaseTemp()
		}
		return Outcome{}, "", err
	}
	residencyKey := scratchDir
	if residencyKey == "" {
		residencyKey = dir
	}
	proc.sessionDir, proc.cancel, proc.releaseTemp = residencyKey, stop, releaseTemp
	proc.providerEndpoints = piLoadProviderEndpoints(piAgentDirFromEnv(childEnvironment(env)))
	proc.res.bindLive(residencyKey, profile, "", proc.pid, "pi", proc.alive)
	proc.run()
	defer func() {
		var confirmed bool
		if ctx.Err() != nil {
			confirmed = proc.stopAfterAbort()
		} else {
			confirmed = proc.stop()
		}
		if confirmed {
			piResidents.forget(proc)
		} else {
			piResidents.hold(proc)
		}
		outcome.ExitConfirmed = confirmed
		outcome.ExitUnconfirmed = !confirmed
	}()

	probeCtx, cancelProbe := context.WithTimeout(ctx, piStartupBudget)
	state, err := proc.call(probeCtx, "get_state", nil, nil)
	var catalog piCatalogState
	if err != nil || json.Unmarshal(state.Data, &catalog) != nil {
		cancelProbe()
		return Outcome{}, "", errors.New("Pi background model state could not be read")
	}
	if !IsManagedPiProvider(catalog.Model.Provider) {
		cancelProbe()
		return Outcome{}, "", ErrPiModelAuthenticationRequired
	}
	if requireLocalModel && !IsLocalManagedPiProvider(catalog.Model.Provider) {
		cancelProbe()
		return Outcome{}, "", errors.New("Pi local model constraint rejected non-local resolved provider")
	}
	reportedModel = piQualifiedModel(catalog.Model.Provider, catalog.Model.ID)
	if strings.TrimSpace(catalog.Model.ID) == "" || !piModelMatchesRequested(model, reportedModel) {
		cancelProbe()
		if requiredEndpoint != nil {
			return Outcome{}, "", errors.New("Pi local reply model changed before the request")
		}
		return Outcome{}, "", fmt.Errorf("%w: Pi resolved model %q does not match requested model %q", errPiModelMismatch, reportedModel, strings.TrimSpace(model))
	}
	if requiredEndpoint != nil && (reportedModel != model || proc.providerEndpoints[catalog.Model.Provider] != *requiredEndpoint) {
		cancelProbe()
		return Outcome{}, "", errors.New("Pi local reply model changed before the request")
	}
	if clamped, ok := piStateThinkingLevel(catalog, thinking); ok {
		if _, err := proc.call(probeCtx, "set_thinking_level", map[string]any{"level": clamped}, nil); err != nil {
			cancelProbe()
			return Outcome{}, "", errors.New("Pi background thinking level could not be applied")
		}
	}
	cancelProbe()
	runCtx, cancel := context.WithCancel(ctx)
	defer cancel()
	turn := newPiTurn(runCtx, cancel, proc, false, releaseFence{}, profile.Logger)
	turn.operationID = profile.TaskID
	turn.localEngine = normalizePiLocalEngine(profile.LocalEngine)
	turn.omlxController = profile.OMLXController
	turn.oneShot = true
	turn.contextWindow = piModelPositiveInt(catalog.Model.ContextWindow)
	turn.maxTokens = piModelPositiveInt(catalog.Model.MaxTokens)
	if err := proc.bind(turn); err != nil {
		return Outcome{}, "", err
	}
	go turn.drive(prompt)
	for event := range turn.events {
		if onDelta != nil && event.Kind == EventText && event.Body != "" {
			onDelta(event.Body)
		}
	}
	return <-turn.outcome, reportedModel, nil
}
