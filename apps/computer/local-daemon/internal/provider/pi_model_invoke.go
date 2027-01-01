package provider

import (
	"context"
	"errors"
	"maps"
	"os"
	"path/filepath"
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
	localworkspace "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
)

func piModelInvokeEnvironment(installed ModelInvokeRuntime, request ModelInvokeRequest, scratch string) (map[string]string, error) {
	baseEnv := maps.Clone(installed.Environment)
	if len(request.Environment) > 0 {
		if baseEnv == nil {
			baseEnv = make(map[string]string, len(request.Environment))
		}
		for key, value := range request.Environment {
			baseEnv[key] = value
		}
	}
	scrubbed := modelInvokeEnvironment(baseEnv, scratch)
	// Preserve the daemon-validated LINGER_TOOLS_NODE_PATH from installed.Environment
	// (never from request.Environment) so bundled/staged Pi runs in shared-Node
	// layouts without a sibling runtime/bin/node.
	if toolsNode := strings.TrimSpace(localworkspace.EnvLookup(installed.Environment, "LINGER_TOOLS_NODE_PATH")); toolsNode != "" && filepath.IsAbs(toolsNode) {
		scrubbed["LINGER_TOOLS_NODE_PATH"] = toolsNode
	}
	env, err := localworkspace.PiSourceEnvironment(scrubbed)
	if err != nil {
		return nil, err
	}
	for key := range env {
		if strings.EqualFold(key, native.PiSkydivePriorityEnvKey) {
			delete(env, key)
		}
	}
	if priority := native.NormalizeSkydivePriority(request.InferencePriority); priority != "" && native.IsManagedLocalKitModel(request.Model) {
		env[native.PiSkydivePriorityEnvKey] = priority
	}
	return env, nil
}

func invokePiModel(
	ctx context.Context,
	request ModelInvokeRequest,
	installed ModelInvokeRuntime,
	piMCPExtension string,
	work, scratch string,
	retainTemp func() (func() error, error),
) ModelInvokeResult {
	if request.Mode == ModelInvokeWorkspace {
		return ModelInvokeResult{
			Outcome: ModelInvokeUnsupported,
			Reason:  "Pi background calls do not run file tools",
		}
	}
	environment, err := piModelInvokeEnvironment(installed, request, scratch)
	if err != nil {
		return ModelInvokeResult{Outcome: ModelInvokeRuntimeUnavailable, Reason: "Pi background profile is unavailable"}
	}
	// Keep --system-prompt strictly static so local KV and cloud prefix caches
	// never invalidate on output schema changes.
	instructionsFile := ""
	if request.Instructions != "" {
		instructionsFile = filepath.Join(scratch, "instructions.md")
		if err := os.WriteFile(instructionsFile, []byte(request.Instructions), 0o600); err != nil {
			return ModelInvokeResult{Outcome: ModelInvokeFailed, Reason: "Could not prepare Pi background instructions"}
		}
	}
	extensionFile := ""
	prompt := request.Input
	isOMLX := native.IsLocalOMLXModel(request.Model, request.LocalEngine)
	for k := range environment {
		if strings.EqualFold(k, native.PiOMLXCacheStoreOffEnvKey) || strings.EqualFold(k, native.PiOMLXCacheOffEnvKey) {
			delete(environment, k)
		}
	}
	reqOpts := native.PiRequestOptions{
		ReasoningBudgetTokens: request.PiReasoningBudgetTokens,
		ReasoningBudgetField:  request.PiReasoningBudgetField,
		Temperature:           request.Temperature,
		TopP:                  request.TopP,
		TopK:                  request.TopK,
		MinP:                  request.MinP,
		PresencePenalty:       request.PresencePenalty,
		RepetitionPenalty:     request.RepetitionPenalty,
		MaxTokens:             request.MaxTokens,
		DisableThinking:       request.PiDisableThinking,
	}
	if request.Mode == ModelInvokeStructured {
		if request.PiNativeJSONSchema {
			if err := native.ValidatePiNativeOutputSchema(request.OutputSchema); err != nil {
				return ModelInvokeResult{Outcome: ModelInvokeFailed, Reason: "Pi native output schema is invalid"}
			}
			reqOpts.Schema = request.OutputSchema
		} else {
			prompt = structuredModelInvokeInput(request)
		}
	}
	reqOpts = native.ApplyLocalOMLXRequestOptions(reqOpts, request.Model, request.LocalEngine, request.ReasoningEffort)
	if reqOpts.NeedsExtension() || (isOMLX && environment[native.PiSkydivePriorityEnvKey] != "") {
		extensionFile, err = native.WritePiRequestOptionsExtension(scratch, reqOpts)
		if err != nil {
			if errors.Is(err, native.ErrPiInvalidOutputSchema) {
				return ModelInvokeResult{Outcome: ModelInvokeFailed, Reason: "Pi native output schema is invalid"}
			}
			return ModelInvokeResult{Outcome: ModelInvokeFailed, Reason: "Could not prepare Pi request options extension"}
		}
		if isOMLX {
			environment[native.PiOMLXCacheStoreOffEnvKey] = "1"
			if request.OMLXCacheOff {
				environment[native.PiOMLXCacheOffEnvKey] = "1"
			}
		}
	}
	if extensionFile == "" && isOMLX {
		extensionFile, err = native.WritePiOMLXCacheStoreOffExtension(scratch)
		if err != nil {
			return ModelInvokeResult{Outcome: ModelInvokeFailed, Reason: "Could not prepare Pi oMLX cache header extension"}
		}
		if request.OMLXCacheOff {
			environment[native.PiOMLXCacheOffEnvKey] = "1"
		}
	}
	if extensionFile == "" && environment[native.PiSkydivePriorityEnvKey] != "" && native.IsManagedLocalKitModel(request.Model) {
		extensionFile, err = native.WritePiPriorityExtension(scratch)
		if err != nil {
			return ModelInvokeResult{Outcome: ModelInvokeFailed, Reason: "Could not prepare Pi priority extension"}
		}
	}
	invokeCtx, cancel := context.WithTimeout(ctx, modelInvokeTimeout(request.Timeout))
	defer cancel()
	answer, model, err := native.InvokePiModelStreaming(
		invokeCtx,
		native.Profile{
			Program:             installed.ExecutablePath,
			Env:                 environment,
			ManagedMCPExtension: piMCPExtension,
			LocalEngine:         request.LocalEngine,
			LocalOnly:           request.LocalOnly,
			OMLXController:      request.OMLXController,
			RetainProcessTemp:   retainTemp,
		},
		work, scratch, instructionsFile, extensionFile, request.Model, prompt, request.ReasoningEffort, request.OnDelta,
	)
	var result ModelInvokeResult
	switch {
	case invokeCtx.Err() != nil:
		result = classifyModelInvokeFailure(ctx, invokeCtx, err, "", "")
	case err != nil || answer.Status != "completed" || !answer.ExitConfirmed:
		result = classifyPiModelInvokeFailure(err, answer)
		if err == nil && answer.ExitConfirmed && answer.Status == "failed" && answer.FailureCode == "" &&
			result.Outcome == ModelInvokeFailed && request.PiPromptExceedsContext != nil &&
			model == request.Model && piUncodedBadRequest(answer.Error) &&
			request.PiPromptExceedsContext(invokeCtx, request.Instructions, prompt) {
			result = ModelInvokeResult{Outcome: ModelInvokeContextTooLong, Reason: "Model invocation prompt exceeds the model context window"}
		}
	case len(answer.Output) > ModelInvokeMaxTextBytes:
		result = ModelInvokeResult{Outcome: ModelInvokeOutputLimited, Reason: "Pi background reply exceeds 1 MiB"}
	default:
		result = ModelInvokeResult{Outcome: ModelInvokeCompleted, Text: answer.Output}
	}
	return attachNativeModelInvokeOutcome(result, model, answer.Usage, answer.LastUsage)
}

// An uncoded rejection is ambiguous. Only a load-bound counter can confirm
// input overflow before splitting a batch.
func piUncodedBadRequest(raw string) bool {
	apiErr, ok := native.ParseStructuredAPIError(raw)
	return ok && apiErr.StatusCode != nil && *apiErr.StatusCode == 400 &&
		apiErr.Type == "invalid_request_error" && apiErr.Code == ""
}

// classifyPiModelInvokeFailure maps Pi background call errors to sanitized
// structured outcomes without forwarding raw Pi messages that may contain
// provider URLs or credentials.
func classifyPiModelInvokeFailure(err error, answer native.Outcome) ModelInvokeResult {
	if errors.Is(err, native.ErrPiInvalidOutputSchema) {
		return ModelInvokeResult{Outcome: ModelInvokeFailed, Reason: "Pi native output schema is invalid"}
	}
	if errors.Is(err, native.ErrPiUnsupportedEffort) {
		return ModelInvokeResult{Outcome: ModelInvokeFailed, Reason: "Pi background reasoning effort is unsupported"}
	}
	if errors.Is(err, native.ErrPiModelAuthenticationRequired) {
		return ModelInvokeResult{Outcome: ModelInvokeRuntimeUnavailable, Reason: "Pi requires a configured local model or BYOK provider"}
	}
	if err == nil && answer.FailureCode == "context_too_long" {
		return ModelInvokeResult{Outcome: ModelInvokeContextTooLong, Reason: "Model invocation prompt exceeds the model context window"}
	}
	return classifyNativeModelInvokeFailure("Pi", err, answer, false)
}
