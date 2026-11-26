package provider

import (
	"context"
	"encoding/json"
	"errors"
	"maps"
	"os"
	"path/filepath"
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
	localworkspace "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
)

func invokePiModel(ctx context.Context, request ModelInvokeRequest, installed ModelInvokeRuntime, work, scratch string) ModelInvokeResult {
	if request.Mode == ModelInvokeWorkspace {
		return ModelInvokeResult{
			Outcome: ModelInvokeUnsupported,
			Reason:  "Pi background calls do not run file tools",
		}
	}
	baseEnv := maps.Clone(installed.Environment)
	if len(request.Environment) > 0 {
		if baseEnv == nil {
			baseEnv = make(map[string]string, len(request.Environment))
		}
		for key, value := range request.Environment {
			baseEnv[key] = value
		}
	}
	environment, err := localworkspace.PiSourceEnvironment(modelInvokeEnvironment(baseEnv, scratch))
	if err != nil {
		return ModelInvokeResult{Outcome: ModelInvokeRuntimeUnavailable, Reason: "Pi background profile is unavailable"}
	}
	instructions := structuredModelInvokeInstructions(request)
	instructionsFile := ""
	if instructions != "" {
		instructionsFile = filepath.Join(scratch, "instructions.md")
		if err := os.WriteFile(instructionsFile, []byte(instructions), 0o600); err != nil {
			return ModelInvokeResult{Outcome: ModelInvokeFailed, Reason: "Could not prepare Pi background instructions"}
		}
	}
	invokeCtx, cancel := context.WithTimeout(ctx, modelInvokeTimeout(request.Timeout))
	defer cancel()
	answer, model, err := native.InvokePiModel(
		invokeCtx, native.Profile{Program: installed.ExecutablePath, Env: environment},
		work, instructionsFile, request.Model, request.Input, request.ReasoningEffort,
	)
	var result ModelInvokeResult
	switch {
	case invokeCtx.Err() != nil:
		result = classifyModelInvokeFailure(ctx, invokeCtx, err, "", "")
	case err != nil || answer.Status != "completed" || !answer.ExitConfirmed:
		result = classifyPiModelInvokeFailure(err, answer)
	case len(answer.Output) > ModelInvokeMaxTextBytes:
		result = ModelInvokeResult{Outcome: ModelInvokeOutputLimited, Reason: "Pi background reply exceeds 1 MiB"}
	default:
		result = ModelInvokeResult{Outcome: ModelInvokeCompleted, Text: answer.Output}
	}
	if result.Outcome == ModelInvokeCompleted && request.Mode == ModelInvokeStructured {
		result.Text = stripMarkdownJSONFence(result.Text)
	}
	return attachNativeModelInvokeOutcome(result, model, answer.Usage)
}

func stripMarkdownJSONFence(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if !strings.HasPrefix(trimmed, "```") {
		return raw
	}
	newline := strings.IndexByte(trimmed, '\n')
	if newline < 0 {
		return raw
	}
	inner := strings.TrimRight(trimmed[newline+1:], " \t\r\n")
	if !strings.HasSuffix(inner, "```") {
		return raw
	}
	candidate := strings.TrimSpace(strings.TrimSuffix(inner, "```"))
	if candidate == "" || !json.Valid([]byte(candidate)) {
		return raw
	}
	return candidate
}

// classifyPiModelInvokeFailure maps Pi background call errors to sanitized
// structured outcomes without forwarding raw Pi messages that may contain
// provider URLs or credentials.
func classifyPiModelInvokeFailure(err error, answer native.Outcome) ModelInvokeResult {
	if errors.Is(err, native.ErrPiUnsupportedEffort) {
		return ModelInvokeResult{Outcome: ModelInvokeFailed, Reason: "Pi background reasoning effort is unsupported"}
	}
	if err == nil && answer.FailureCode == "context_too_long" {
		return ModelInvokeResult{Outcome: ModelInvokeContextTooLong, Reason: "Model invocation prompt exceeds the model context window"}
	}
	return classifyNativeModelInvokeFailure("Pi", err, answer, false)
}
