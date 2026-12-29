package provider

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"path/filepath"
	"strings"
	"sync"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
	localworkspace "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
)

func claudeModelInvocation(ctx context.Context, request ModelInvokeRequest, environment map[string]string, root, configRoot, tempBase string, installed ModelInvokeRuntime) (modelInvocation, error) {
	var prepared map[string]string
	var release func()
	var err error
	if configRoot == "" {
		var releaseErr func() error
		prepared, releaseErr, err = localworkspace.ClaudeProbeEnvironment(ctx, environment, tempBase)
		if releaseErr != nil {
			release = func() { _ = releaseErr() }
		}
	} else {
		prepared, err = localworkspace.ClaudeModelInvokeEnvironment(ctx, configRoot, environment)
	}
	if err != nil {
		return modelInvocation{}, fmt.Errorf("prepare Claude credentials: %w", err)
	}
	prepared = native.ClaudeEnvironment(prepared)
	systemPromptFile := ""
	if request.Mode != ModelInvokeWorkspace && request.Instructions != "" {
		systemPromptFile = filepath.Join(root, "system-prompt.md")
		if err := privatefs.WriteFile(systemPromptFile, []byte(request.Instructions), true); err != nil {
			if release != nil {
				release()
			}
			return modelInvocation{}, fmt.Errorf("write Claude system prompt: %w", err)
		}
	}
	streaming := request.OnDelta != nil && (request.Mode == ModelInvokeStructured || request.Mode == ModelInvokeText)
	var (
		stdout    io.Writer
		reported  native.ClaudeStreamResult
		parseOnce sync.Once
		parseErr  error
	)
	if streaming {
		streamEvents := newClaudeInvokeStreamEvents(request.Mode, request.OnDelta)
		stdout = streamEvents
		parse := func() error {
			parseOnce.Do(func() {
				out, err := streamEvents.result()
				if err != nil {
					parseErr = err
					return
				}
				reported = out
			})
			return parseErr
		}
		return claudePreparedInvocation(request, prepared, release, installed, stdout, &reported, parse, true, systemPromptFile), nil
	}
	buffered := &boundedProbeBuffer{limit: modelInvokeMaxJSONOutputBytes}
	stdout = buffered
	parse := func() error {
		parseOnce.Do(func() {
			if buffered.overflow {
				parseErr = errors.New("Runtime reply exceeds the model invocation limit")
				return
			}
			if json.Unmarshal([]byte(buffered.String()), &reported) != nil {
				parseErr = errors.New("Runtime reply is not valid JSON output")
			}
		})
		return parseErr
	}
	return claudePreparedInvocation(request, prepared, release, installed, stdout, &reported, parse, false, systemPromptFile), nil
}

func claudePreparedInvocation(
	request ModelInvokeRequest,
	prepared map[string]string,
	release func(),
	installed ModelInvokeRuntime,
	stdout io.Writer,
	reported *native.ClaudeStreamResult,
	parse func() error,
	streaming bool,
	systemPromptFile string,
) modelInvocation {
	requestedModel := strings.TrimSpace(request.Model)
	effort := claudeModelInvokeEffort(installed, requestedModel, request.ReasoningEffort)
	inv := modelInvocation{
		args:        claudeModelInvokeArgsWithStreaming(request.Mode, effort, requestedModel, request.OutputSchema, streaming, systemPromptFile),
		environment: prepared,
		stdout:      stdout,
		model:       requestedModel,
		release:     release,
		reply: func() (ModelInvokeResult, error) {
			if err := parse(); err != nil {
				return ModelInvokeResult{}, err
			}
			if reported.IsError {
				return ModelInvokeResult{}, errors.New(reported.Result)
			}
			text := reported.Result
			if request.Mode == ModelInvokeStructured && len(reported.StructuredOutput) != 0 && string(reported.StructuredOutput) != "null" {
				text = string(reported.StructuredOutput)
			}
			if len(text) > ModelInvokeMaxTextBytes {
				return ModelInvokeResult{}, errors.New("Runtime reply exceeds 1 MiB")
			}
			if strings.TrimSpace(text) == "" && request.Mode != ModelInvokeWorkspace {
				return ModelInvokeResult{}, errors.New("Runtime exited without a reply")
			}
			return ModelInvokeResult{Text: text, Model: reported.SingleModel(), Usage: claudeStreamResultUsage(*reported)}, nil
		},
		failure: func() string {
			if parse() == nil && reported.IsError {
				return reported.Result
			}
			return ""
		},
		diagnostics: func() (string, native.RuntimeFailureDiagnostics) {
			if parse() != nil {
				return "", native.RuntimeFailureDiagnostics{}
			}
			var diag native.RuntimeFailureDiagnostics
			if reported.APIErrorStatus != 0 {
				status := int(reported.APIErrorStatus)
				diag.StatusCode = &status
			}
			if strings.TrimSpace(reported.TerminalReason) == "prompt_too_long" {
				return "context_too_long", diag
			}
			return "", diag
		},
		usage: func() *ModelInvokeUsage {
			if parse() == nil {
				return claudeStreamResultUsage(*reported)
			}
			return nil
		},
		reportedModel: func() string {
			if parse() == nil {
				return reported.SingleModel()
			}
			return ""
		},
	}
	if systemPromptFile != "" {
		inv.hasStdin = true
		inv.stdin = request.Input
	}
	return inv
}

// claudeModelInvokeArgs builds the claude -p argv for non-streaming calls
// (all background tasks). --safe-mode turns off CLAUDE.md, Skills, hooks, MCP
// servers and plugins while sign-in still works; the prompt is read from stdin.
func claudeModelInvokeArgs(mode, effort, model string, schema json.RawMessage) []string {
	return claudeModelInvokeArgsWithStreaming(mode, effort, model, schema, false, "")
}

func claudeModelInvokeArgsWithStreaming(mode, effort, model string, schema json.RawMessage, streaming bool, systemPromptFile string) []string {
	var args []string
	if streaming {
		args = []string{"-p", "--output-format", "stream-json", "--verbose", "--include-partial-messages"}
	} else {
		args = []string{"-p", "--output-format", "json"}
	}
	if systemPromptFile != "" {
		args = append(args, "--system-prompt-file", systemPromptFile)
	}
	if model != "" {
		args = append(args, "--model", model)
	}
	if mode == ModelInvokeStructured {
		args = append(args, "--json-schema", string(schema))
	}
	if mode == ModelInvokeWorkspace {
		args = append(args, "--tools", claudeWorkspaceTools, "--restricted", "--permission-mode", "acceptEdits")
	} else {
		args = append(args, "--tools", "", "--permission-mode", "dontAsk")
	}
	args = append(args, "--safe-mode", "--strict-mcp-config", "--no-session-persistence",
		"--disable-slash-commands")
	switch effort {
	case "":
	case "none":
		args = append(args, "--thinking", "disabled")
	default:
		args = append(args, "--effort", effort)
	}
	return args
}

// claudeInvokeStreamEvents adapts the shared native.ClaudeStreamParser to an
// io.Writer for one-shot `claude -p --output-format stream-json --verbose
// --include-partial-messages` calls, forwarding incremental reply chunks to
// onDelta while capturing the final `result` frame.
type claudeInvokeStreamEvents struct {
	onDelta func(string)

	mu        sync.Mutex
	line      []byte
	skipping  bool
	overflow  bool
	hasResult bool
	reported  native.ClaudeStreamResult
	parser    *native.ClaudeStreamParser
}

func newClaudeInvokeStreamEvents(mode string, onDelta func(string)) *claudeInvokeStreamEvents {
	return &claudeInvokeStreamEvents{
		onDelta: onDelta,
		parser:  native.NewClaudeStreamParser(mode == ModelInvokeStructured),
	}
}

func (e *claudeInvokeStreamEvents) Write(value []byte) (int, error) {
	var deltas []string
	e.mu.Lock()
	for remaining := value; len(remaining) > 0; {
		end := bytes.IndexByte(remaining, '\n')
		chunk := remaining
		if end >= 0 {
			chunk = remaining[:end]
		}
		if !e.skipping {
			if len(e.line)+len(chunk) > modelInvokeMaxJSONOutputBytes {
				e.line, e.skipping, e.overflow = e.line[:0], true, true
			} else {
				e.line = append(e.line, chunk...)
			}
		}
		if end < 0 {
			break
		}
		if !e.skipping {
			if delta := e.observeLocked(e.line); delta != "" {
				deltas = append(deltas, delta)
			}
		}
		e.line, e.skipping = e.line[:0], false
		remaining = remaining[end+1:]
	}
	e.mu.Unlock()
	if e.onDelta != nil {
		for _, delta := range deltas {
			e.onDelta(delta)
		}
	}
	return len(value), nil
}

func (e *claudeInvokeStreamEvents) result() (native.ClaudeStreamResult, error) {
	var trailingDelta string
	e.mu.Lock()
	if !e.skipping && len(bytes.TrimSpace(e.line)) > 0 {
		trailingDelta = e.observeLocked(e.line)
		e.line = e.line[:0]
	}
	overflow := e.overflow
	hasResult := e.hasResult
	reported := e.reported
	e.mu.Unlock()
	if trailingDelta != "" && e.onDelta != nil {
		e.onDelta(trailingDelta)
	}
	if overflow {
		return native.ClaudeStreamResult{}, errors.New("Runtime reply exceeds the model invocation limit")
	}
	if !hasResult {
		return native.ClaudeStreamResult{}, errors.New("Runtime reply is not valid JSON output")
	}
	return reported, nil
}

func (e *claudeInvokeStreamEvents) observeLocked(line []byte) string {
	delta, res := e.parser.ObserveLine(line)
	if res != nil {
		e.reported = *res
		e.hasResult = true
	}
	return delta
}

func claudeStreamResultUsage(o native.ClaudeStreamResult) *ModelInvokeUsage {
	input, cached, cacheWrite, output, reasoning, ok := o.UsageTotals()
	if !ok {
		return nil
	}
	return &ModelInvokeUsage{
		InputTokens:           input,
		CachedInputTokens:     cached,
		CacheWriteInputTokens: cacheWrite,
		OutputTokens:          output,
		ReasoningTokens:       reasoning,
	}
}
