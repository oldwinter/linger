package native

import (
	"bufio"
	"context"
	"encoding/json"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestPiRawToolCallParsingAndRepair(t *testing.T) {
	t.Parallel()

	allowed := map[string]bool{
		"read":        true,
		"write":       true,
		"bash":        true,
		"tool_search": true,
	}

	t.Run("parses valid xml, special token, fenced tool_call, arrays, and function envelopes", func(t *testing.T) {
		t.Parallel()
		input := strings.Join([]string{
			`Let me check.`,
			`<tool_call>{"name": "read", "arguments": {"path": "go.mod"}}</tool_call>`,
			`<|tool_call|>{"function": {"name": "bash", "arguments": "{\"command\": \"go version\"}"}}<|/tool_call|>`,
			"```tool_call",
			`[{"name": "tool_search", "parameters": {"query": "computer"}}]`,
			"```",
		}, "\n")

		calls, ok := piParseAllowedRawToolCalls(input, allowed)
		if !ok {
			t.Fatalf("expected valid raw tool calls to parse")
		}
		if len(calls) != 3 {
			t.Fatalf("len(calls) = %d, want 3: %+v", len(calls), calls)
		}
		if calls[0].Name != "read" || calls[0].Arguments["path"] != "go.mod" {
			t.Fatalf("call[0] = %+v", calls[0])
		}
		if calls[1].Name != "bash" || calls[1].Arguments["command"] != "go version" {
			t.Fatalf("call[1] = %+v", calls[1])
		}
		if calls[2].Name != "tool_search" || calls[2].Arguments["query"] != "computer" {
			t.Fatalf("call[2] = %+v", calls[2])
		}
	})

	t.Run("repairs trailing commas, unescaped newlines/tabs, inner json fence, and embedded close tags", func(t *testing.T) {
		t.Parallel()
		input := "<tool_call>\n```json\n{\"name\": \"write\", \"arguments\": {\"path\": \"a.txt\", \"content\": \"hello\nworld\t</tool_call>\",},}\n```\n</tool_call>"
		calls, ok := piParseAllowedRawToolCalls(input, allowed)
		if !ok || len(calls) != 1 {
			t.Fatalf("expected repaired call, got ok=%v calls=%+v", ok, calls)
		}
		if calls[0].Name != "write" || calls[0].Arguments["content"] != "hello\nworld\t</tool_call>" {
			t.Fatalf("repaired call = %+v", calls[0])
		}
	})

	t.Run("ignores markdown fences, inline backticks, and blockquotes", func(t *testing.T) {
		t.Parallel()
		examples := []string{
			"```xml\n<tool_call>{\"name\":\"read\",\"arguments\":{\"path\":\"a.go\"}}</tool_call>\n```",
			"```json\n<tool_call>{\"name\":\"read\",\"arguments\":{\"path\":\"a.go\"}}</tool_call>\n```",
			"```\n<tool_call>{\"name\":\"read\",\"arguments\":{\"path\":\"a.go\"}}</tool_call>\n```",
			"~~~\n<tool_call>{\"name\":\"read\",\"arguments\":{\"path\":\"a.go\"}}</tool_call>\n~~~",
			"````markdown\n```tool_call\n{\"name\":\"read\",\"arguments\":{\"path\":\"a.go\"}}\n```\n````",
			"Inline `<tool_call>{\"name\":\"read\",\"arguments\":{\"path\":\"a.go\"}}</tool_call>` example.",
			"> <tool_call>{\"name\":\"read\",\"arguments\":{\"path\":\"a.go\"}}</tool_call>",
		}
		for _, text := range examples {
			if piHasUnrecoveredRawToolCall(text) {
				t.Fatalf("piHasUnrecoveredRawToolCall(%q) = true, want false", text)
			}
			if calls, ok := piParseAllowedRawToolCalls(text, allowed); ok || len(calls) != 0 {
				t.Fatalf("piParseAllowedRawToolCalls(%q) = (%+v, %v), want empty/false", text, calls, ok)
			}
		}
	})

	t.Run("fails closed on unregistered tools, prototype pollution, malformed payloads, and bounds", func(t *testing.T) {
		t.Parallel()
		rejected := []string{
			`<tool_call>{"name": "undeclared_tool", "arguments": {}}</tool_call>`,
			`<tool_call>{"name": "invalid_tool_call", "arguments": {}}</tool_call>`,
			`<tool_call>{"name": "read", "arguments": {"path": "a.go", "__proto__": {"x": 1}}}</tool_call>`,
			`<tool_call>{"name": "read", "arguments": {"constructor": {}}}</tool_call>`,
			`<tool_call>{"name": "read", "arguments": {"prototype": {}}}</tool_call>`,
			`<tool_call>not json prose</tool_call>`,
			`<tool_call>   </tool_call>`,
			`<tool_call>{"name": "read", "arguments": {"path": "a.go"}}`,
			`<tool_call><tool_call>{"name": "read", "arguments": {"path": "a.go"}}</tool_call></tool_call>`,
			`<tool_call>{"name": "read", "arguments": [1, 2]}</tool_call>`,
			`<tool_call>{"name": "read", "arguments": {"path": "a.go",,}}</tool_call>`,
		}
		for _, text := range rejected {
			if calls, ok := piParseAllowedRawToolCalls(text, allowed); ok {
				t.Fatalf("expected rejection for %q, got %+v", text, calls)
			}
		}

		// Exceeds max call count.
		var many strings.Builder
		for range piRawToolCallMaxCalls + 1 {
			many.WriteString(`<tool_call>{"name": "read", "arguments": {"path": "x.go"}}</tool_call>`)
		}
		if _, ok := piParseAllowedRawToolCalls(many.String(), allowed); ok {
			t.Fatal("expected rejection when call count exceeds piRawToolCallMaxCalls")
		}

		// Exceeds max nesting depth.
		deep := `{"name":"read","arguments":` + strings.Repeat(`{"a":`, piRawToolCallMaxDepth+2) + `1` + strings.Repeat(`}`, piRawToolCallMaxDepth+2) + `}`
		if _, ok := piRepairRawToolCallJSON(deep); ok {
			t.Fatal("expected rejection when JSON nesting exceeds piRawToolCallMaxDepth")
		}

		// Oversized block (> 32 KiB).
		big := `<tool_call>{"name":"read","arguments":{"path":"` + strings.Repeat("a", piRawToolCallMaxBlockBytes+64) + `"}}</tool_call>`
		if _, ok := piParseAllowedRawToolCalls(big, allowed); ok {
			t.Fatal("expected rejection for oversized raw tool_call block")
		}
		if !piHasUnrecoveredRawToolCall(big) {
			t.Fatal("expected oversized JSON-like raw tool_call block to be flagged as unrecovered leak")
		}

		// Non-JSON prose inside <tool_call> is not treated as an unrecovered JSON tool call leak.
		if piHasUnrecoveredRawToolCall("<tool_call>plain prose example</tool_call>") {
			t.Fatal("expected non-JSON prose inside <tool_call> not to trigger leak detection")
		}
	})

	t.Run("runs in linear time on large adversarial inputs", func(t *testing.T) {
		t.Parallel()
		inputs := []string{
			"`" + strings.Repeat("a", 200_000),
			"<tool_call>" + strings.Repeat(",   ", 8_000) + "</tool_call>",
			strings.Repeat("> <tool_call>{\"name\":\"read\"}</tool_call>\n", 4_000),
			strings.Repeat("[", 10_000) + strings.Repeat("]", 10_000),
		}
		start := time.Now()
		for _, in := range inputs {
			_, _ = piParseAllowedRawToolCalls(in, allowed)
			_ = piHasUnrecoveredRawToolCall(in)
		}
		if elapsed := time.Since(start); elapsed > 500*time.Millisecond {
			t.Fatalf("adversarial scan took %v, expected linear-time < 500ms", elapsed)
		}
	})
}

func TestPiIsLocalRawToolCallModel(t *testing.T) {
	t.Parallel()

	if !piIsLocalRawToolCallModel("", "", "localmodels-lib-qwen3-8b", "qwen3-8b") {
		t.Fatal("localmodels-lib-* provider must be classified local")
	}
	if !piIsLocalRawToolCallModel("omlx", "omlx/qwen3.5-9b", "", "") {
		t.Fatal("oMLX model must be classified local")
	}
	if !piIsLocalRawToolCallModel("llama.cpp", "", "", "") {
		t.Fatal("localEngine llama.cpp without non-local provider must be classified local")
	}
	if piIsLocalRawToolCallModel("", "anthropic/claude-sonnet-4-5", "anthropic", "claude-sonnet-4-5") {
		t.Fatal("anthropic cloud model must never be classified local")
	}
	if piIsLocalRawToolCallModel("", "openai/gpt-5", "openai", "gpt-5") {
		t.Fatal("openai cloud model must never be classified local")
	}
	if piIsLocalRawToolCallModel("", "google/gemini-2.5-pro", "google", "gemini-2.5-pro") {
		t.Fatal("google cloud model must never be classified local")
	}
	if piIsLocalRawToolCallModel("polystrata", "localmodels-byok/qwen3-8b", "localmodels-byok", "qwen3-8b") {
		t.Fatal("BYOK model must never be classified local even with LocalEngine=polystrata")
	}
	if piIsLocalRawToolCallModel("omlx", "extgw-magpie/qwen3-8b", "extgw-magpie", "qwen3-8b") {
		t.Fatal("external gateway model must never be classified local")
	}
}

type inProcessPiScriptStep struct {
	provider string
	model    string
	text     string
}

func runInProcessPiTurnScript(t *testing.T, localEngine, requestedModel string, steps []inProcessPiScriptStep) (Outcome, []string) {
	t.Helper()

	sessionDir := t.TempDir()
	contextDir := t.TempDir()
	sessionID := "pi-raw-tc-" + piRandomHex(6)
	header, err := json.Marshal(map[string]any{
		"type": "session",
		"id":   sessionID,
		"cwd":  contextDir,
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(sessionDir, "2026-01-01_"+sessionID+".jsonl"), append(header, '\n'), 0o600); err != nil {
		t.Fatal(err)
	}

	stdinR, stdinW, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	stdoutR, stdoutW, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	stderrR, stderrW, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_ = stdinR.Close()
		_ = stdinW.Close()
		_ = stdoutR.Close()
		_ = stdoutW.Close()
		_ = stderrR.Close()
		_ = stderrW.Close()
	})
	closed := make(chan struct{})
	stderrDone := make(chan struct{})
	exited := make(chan struct{})

	go func() {
		_, _ = io.Copy(io.Discard, stderrR)
		close(stderrDone)
	}()

	proc := &piProcess{
		sessionID:  sessionID,
		sessionDir: sessionDir,
		contextDir: contextDir,
		stdin:      stdinW,
		stdout:     stdoutR,
		stderrR:    stderrR,
		closed:     closed,
		stderrDone: stderrDone,
		exited:     exited,
		pending:    map[string]chan piReply{},
	}
	proc.res.bind(filepath.Join(sessionDir, sessionID), Profile{ContextKey: "ctx-" + sessionID, AgentID: "agent-raw-tc"})
	t.Cleanup(func() {
		piResidents.forget(proc)
	})

	var promptsMu sync.Mutex
	var prompts []string

	stateProvider, stateModel := "localmodels-lib-qwen3-8b", "qwen3-8b"
	if len(steps) > 0 && steps[0].provider != "" {
		stateProvider, stateModel = steps[0].provider, steps[0].model
	}

	go func() {
		defer func() {
			_ = stdoutW.Close()
			_ = stderrW.Close()
			close(exited)
		}()
		writeFrame := func(v any) {
			raw, _ := json.Marshal(v)
			_, _ = stdoutW.Write(append(raw, '\n'))
		}
		scanner := bufio.NewScanner(stdinR)
		promptIdx := 0
		for scanner.Scan() {
			var req map[string]any
			if json.Unmarshal(scanner.Bytes(), &req) != nil {
				continue
			}
			id, _ := req["id"].(string)
			cmd, _ := req["type"].(string)
			switch cmd {
			case "get_state":
				writeFrame(map[string]any{
					"type":    "response",
					"id":      id,
					"command": "get_state",
					"success": true,
					"data": map[string]any{
						"sessionId": sessionID,
						"model": map[string]any{
							"provider":      stateProvider,
							"id":            stateModel,
							"contextWindow": 32768,
							"maxTokens":     4096,
						},
						"isStreaming": false,
					},
				})
			case "clear_queue":
				writeFrame(map[string]any{
					"type":    "response",
					"id":      id,
					"command": "clear_queue",
					"success": true,
					"data":    map[string]any{"steering": []string{}, "followUp": []string{}},
				})
			case "prompt":
				msg, _ := req["message"].(string)
				promptsMu.Lock()
				prompts = append(prompts, msg)
				promptsMu.Unlock()
				step := steps[min(promptIdx, len(steps)-1)]
				promptIdx++
				writeFrame(map[string]any{
					"type":    "response",
					"id":      id,
					"command": "prompt",
					"success": true,
					"data":    map[string]any{"disposition": "started"},
				})
				writeFrame(map[string]any{"type": "agent_start"})
				writeFrame(map[string]any{
					"type": "message_end",
					"message": map[string]any{
						"role":       "assistant",
						"provider":   step.provider,
						"model":      step.model,
						"stopReason": "stop",
						"content":    []any{map[string]any{"type": "text", "text": step.text}},
					},
				})
				writeFrame(map[string]any{"type": "agent_end"})
				writeFrame(map[string]any{"type": "agent_settled"})
			}
		}
	}()

	go proc.read()

	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	t.Cleanup(cancel)
	turn := newPiTurn(ctx, cancel, proc, false, releaseFence{}, nil)
	turn.localEngine = localEngine
	turn.requestedModel = requestedModel
	if err := proc.bind(turn); err != nil {
		t.Fatal(err)
	}

	go turn.drive("Run the requested step")
	go func() {
		for range turn.events {
		}
	}()

	outcome := <-turn.outcome
	promptsMu.Lock()
	gotPrompts := append([]string(nil), prompts...)
	promptsMu.Unlock()
	return outcome, gotPrompts
}

func TestPiTurnRawToolCallLeakBoundedRecoveryAndCloudPassthrough(t *testing.T) {
	treeStub := func(*exec.Cmd, time.Duration) bool { return true }
	prevTree := piTreeCheck.Swap(&treeStub)
	t.Cleanup(func() { piTreeCheck.Store(prevTree) })

	t.Run("local model recovers on bounded retry after unrecovered raw tool_call leak", func(t *testing.T) {
		outcome, prompts := runInProcessPiTurnScript(t, "omlx", "localmodels-lib-qwen3-8b/qwen3-8b", []inProcessPiScriptStep{
			{
				provider: "localmodels-lib-qwen3-8b",
				model:    "qwen3-8b",
				text:     `<tool_call>{"name": "undeclared_tool", "arguments": {"x": 1}}</tool_call>`,
			},
			{
				provider: "localmodels-lib-qwen3-8b",
				model:    "qwen3-8b",
				text:     "Recovered cleanly with a direct answer.",
			},
		})
		if outcome.Status != statusCompleted {
			t.Fatalf("outcome = %+v, want completed after bounded retry", outcome)
		}
		if outcome.Output != "Recovered cleanly with a direct answer." {
			t.Fatalf("output = %q, want recovered answer", outcome.Output)
		}
		if len(prompts) != 2 {
			t.Fatalf("prompts count = %d, want 2: %q", len(prompts), prompts)
		}
		if prompts[1] != piRawToolCallRetryText {
			t.Fatalf("retry prompt = %q, want %q", prompts[1], piRawToolCallRetryText)
		}
	})

	t.Run("local model fails cleanly with invalid_tool_call diagnostics after bounded retries exhaust", func(t *testing.T) {
		outcome, prompts := runInProcessPiTurnScript(t, "omlx", "localmodels-lib-qwen3-8b/qwen3-8b", []inProcessPiScriptStep{
			{
				provider: "localmodels-lib-qwen3-8b",
				model:    "qwen3-8b",
				text:     `<tool_call>{"name": "undeclared_tool", "arguments": {}}</tool_call>`,
			},
		})
		if outcome.Status != statusFailed {
			t.Fatalf("outcome = %+v, want failed after exhausting retries", outcome)
		}
		if outcome.Error != piRawToolCallFailureText {
			t.Fatalf("outcome.Error = %q, want %q", outcome.Error, piRawToolCallFailureText)
		}
		if outcome.Diagnostics.Code != "invalid_tool_call" {
			t.Fatalf("outcome.Diagnostics.Code = %q, want invalid_tool_call", outcome.Diagnostics.Code)
		}
		if len(prompts) != 1+piMaxInvalidToolCallRetries {
			t.Fatalf("prompts count = %d, want %d", len(prompts), 1+piMaxInvalidToolCallRetries)
		}
	})

	t.Run("cloud gateway model passes through untouched without local raw tool_call retries", func(t *testing.T) {
		outcome, prompts := runInProcessPiTurnScript(t, "", "extgw-magpie/claude-sonnet-4-5", []inProcessPiScriptStep{
			{
				provider: "extgw-magpie",
				model:    "claude-sonnet-4-5",
				text:     `<tool_call>{"name": "undeclared_tool", "arguments": {}}</tool_call>`,
			},
		})
		if outcome.Status != statusCompleted {
			t.Fatalf("cloud gateway outcome = %+v, want completed pass-through", outcome)
		}
		if len(prompts) != 1 {
			t.Fatalf("cloud gateway prompts count = %d, want 1 (no local retries)", len(prompts))
		}

		// Direct applyMessageEnd check for built-in cloud provider IDs as well.
		for _, prov := range []string{"anthropic", "openai", "google"} {
			turn := newTestPiTurn(t)
			turn.apply(piEventFrame{
				Type:    "message_end",
				Message: json.RawMessage(`{"role":"assistant","provider":"` + prov + `","model":"model-x","stopReason":"stop","content":[{"type":"text","text":"<tool_call>{\"name\":\"undeclared_tool\",\"arguments\":{}}</tool_call>"}]}`),
			}, time.Now())
			if turn.rawToolCallLeak || turn.failure != "" {
				t.Fatalf("cloud provider %q must never trigger rawToolCallLeak (leak=%v failure=%q)", prov, turn.rawToolCallLeak, turn.failure)
			}
		}
	})

	t.Run("BYOK model passes through untouched even when LocalEngine is populated", func(t *testing.T) {
		outcome, prompts := runInProcessPiTurnScript(t, "polystrata", "localmodels-byok/qwen3-8b", []inProcessPiScriptStep{
			{
				provider: "localmodels-byok",
				model:    "qwen3-8b",
				text:     `<tool_call>{"name": "undeclared_tool", "arguments": {}}</tool_call>`,
			},
		})
		if outcome.Status != statusCompleted {
			t.Fatalf("BYOK outcome = %+v, want completed pass-through", outcome)
		}
		if len(prompts) != 1 {
			t.Fatalf("BYOK prompts count = %d, want 1 (no local retries)", len(prompts))
		}
	})

	t.Run("local model markdown code fence example does not trigger retry", func(t *testing.T) {
		fenced := "Use this format:\n```xml\n<tool_call>{\"name\":\"read\",\"arguments\":{\"path\":\"a.go\"}}</tool_call>\n```"
		outcome, prompts := runInProcessPiTurnScript(t, "omlx", "localmodels-lib-qwen3-8b/qwen3-8b", []inProcessPiScriptStep{
			{
				provider: "localmodels-lib-qwen3-8b",
				model:    "qwen3-8b",
				text:     fenced,
			},
		})
		if outcome.Status != statusCompleted {
			t.Fatalf("fenced example outcome = %+v, want completed", outcome)
		}
		if len(prompts) != 1 {
			t.Fatalf("fenced example prompts count = %d, want 1", len(prompts))
		}
	})
}
