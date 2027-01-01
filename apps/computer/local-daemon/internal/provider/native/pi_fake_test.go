package native

import (
	"bufio"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"
)

// The test binary doubles as a fake Pi when piFakeEnv is set. It is
// dispatched from init so the shared TestMain stays untouched.
const (
	piFakeEnv       = "NATIVE_PI_FAKE"
	piFakeRecordEnv = "PI_FAKE_RECORD"
	piFakeArgvEnv   = "PI_FAKE_ARGV"
	piFakeAuthEnv   = "PI_FAKE_AUTH_COMMANDS"
	piFakeStatusEnv = "PI_FAKE_AUTH_STATUS"
	piFakeChildEnv  = "PI_FAKE_CHILD_PID"
	piFakeLogEnv    = "PI_FAKE_COMMANDS"
	// piFakeDialogEnv names the file the review mode appends each
	// extension UI response to.
	piFakeDialogEnv = "PI_FAKE_DIALOGS"
)

func init() {
	switch mode := os.Getenv(piFakeEnv); mode {
	case "":
	case "sleep":
		time.Sleep(time.Minute)
		os.Exit(0)
	case "catalog":
		os.Exit(piFakeCatalog())
	case "invoke-clamp":
		os.Exit(piFakeInvokeClamp(os.Args[1:]))
	case "prefix-warmup", "prefix-warmup-cancel", "prefix-warmup-length", "prefix-warmup-error", "prefix-warmup-zero-usage",
		"prefix-warmup-reasoning", "prefix-warmup-reasoning-with-off", "prefix-warmup-clamped", "prefix-warmup-bad-state", "prefix-warmup-non-reasoning":
		os.Exit(piFakePrefixWarmup(mode, os.Args[1:]))
	case "resident":
		os.Exit(piResidentFake(os.Args[1:]))
	case "room-reply":
		os.Exit(piFakeRoomReply(os.Args[1:]))
	default:
		os.Exit(piFake(mode, os.Args[1:]))
	}
}

type piFakeProcess struct {
	mode        string
	sessionDir  string
	sessionID   string
	modelSpec   string
	thinking    string
	out         sync.Mutex
	cleared     bool
	promptCount int
	reviewDue   map[string]bool
}

func (f *piFakeProcess) send(value any) {
	encoded, _ := json.Marshal(value)
	f.out.Lock()
	defer f.out.Unlock()
	_, _ = os.Stdout.Write(append(encoded, '\n'))
}

func (f *piFakeProcess) reply(id, command string, data any) {
	f.send(map[string]any{"type": "response", "id": id, "command": command, "success": true, "data": data})
}

func (f *piFakeProcess) assistantEnd(text, stopReason, errorMessage string) {
	f.assistantEndWithUsage(text, stopReason, errorMessage, 2, 3)
}

func (f *piFakeProcess) assistantEndWithUsage(text, stopReason, errorMessage string, inputTokens, outputTokens int) {
	f.assistantEndWithDetails(text, stopReason, errorMessage, inputTokens, outputTokens, nil)
}

func (f *piFakeProcess) assistantEndWithDiagnostics(text, stopReason, errorMessage string, diagnostics []any) {
	f.assistantEndWithDetails(text, stopReason, errorMessage, 2, 3, diagnostics)
}

func (f *piFakeProcess) assistantEndWithDetails(text, stopReason, errorMessage string, inputTokens, outputTokens int, diagnostics []any) {
	message := map[string]any{
		"role": "assistant", "model": "fixture/model", "stopReason": stopReason, "errorMessage": errorMessage,
		"content": []any{map[string]any{"type": "text", "text": text}},
		"usage":   map[string]any{"input": inputTokens, "output": outputTokens, "cacheRead": 0, "cacheWrite": 0, "totalTokens": inputTokens + outputTokens},
	}
	if len(diagnostics) > 0 {
		message["diagnostics"] = diagnostics
	}
	f.send(map[string]any{"type": "message_end", "message": message})
}

func (f *piFakeProcess) providerStatus(requestMaxTokens, modelMaxTokens, contextWindow int) {
	payload, _ := json.Marshal(map[string]any{
		"requestMaxTokens": requestMaxTokens,
		"modelMaxTokens":   modelMaxTokens,
		"contextWindow":    contextWindow,
	})
	f.send(map[string]any{
		"type":       "extension_ui_request",
		"id":         "status-" + piRandomHex(6),
		"method":     "setStatus",
		"statusKey":  piProviderRequestStatusKey,
		"statusText": string(payload),
	})
}

func (f *piFakeProcess) writeSessionHeader() {
	cwd, _ := os.Getwd()
	header, _ := json.Marshal(map[string]any{"type": "session", "id": f.sessionID, "cwd": cwd})
	_ = os.WriteFile(filepath.Join(f.sessionDir, "fixture_"+f.sessionID+".jsonl"), append(header, '\n'), 0o600)
}

func (f *piFakeProcess) finish() {
	f.writeSessionHeader()
	f.send(map[string]any{"type": "message_start", "message": map[string]any{"role": "assistant"}})
	f.send(map[string]any{"type": "message_update", "assistantMessageEvent": map[string]any{"type": "text_delta", "delta": "done"}})
	f.assistantEnd("done", "stop", "")
	f.send(map[string]any{"type": "agent_end"})
	f.send(map[string]any{"type": "agent_settled", "aborted": false})
}

func (f *piFakeProcess) tool(id, name string, isError bool) {
	f.send(map[string]any{"type": "tool_execution_start", "toolName": name, "toolCallId": id, "args": map[string]any{"command": "ls"}})
	f.send(map[string]any{"type": "tool_execution_end", "toolName": name, "toolCallId": id, "result": "output of " + id, "isError": isError})
}

func piFake(mode string, args []string) int {
	if len(args) >= 5 && args[0] == "auth" && args[1] == "check" && args[2] == "--model" && args[4] == "--json" {
		return piAuthCheckFake(args)
	}
	f := &piFakeProcess{mode: mode, thinking: "medium"}
	for i := 0; i+1 < len(args); i++ {
		switch args[i] {
		case "--session-dir":
			f.sessionDir = args[i+1]
		case "--session-id":
			f.sessionID = args[i+1]
		case "--model":
			f.modelSpec = args[i+1]
		case "--thinking":
			f.thinking = args[i+1]
		}
	}
	if f.sessionDir == "" || f.sessionID == "" {
		return 21
	}
	if mode == "startup-stderr-exit" {
		if msg := os.Getenv("PI_FAKE_STDERR"); msg != "" {
			fmt.Fprintln(os.Stderr, msg)
		}
		return 1
	}
	if path := os.Getenv(piFakeArgvEnv); path != "" {
		_ = os.WriteFile(path, []byte(strings.Join(args, "\n")), 0o600)
		_ = os.WriteFile(path+".node_path", []byte(os.Getenv(piNodePathKey)), 0o600)
		_ = os.WriteFile(path+".shell_text_hook", []byte(os.Getenv(piShellTextHookEnvKey)), 0o600)
		_ = os.WriteFile(path+".git_bash_path", []byte(os.Getenv(piGitBashPathEnvKey)), 0o600)
	}
	reader := bufio.NewReader(os.Stdin)
	for {
		line, err := reader.ReadBytes('\n')
		if err == io.EOF {
			return 0
		}
		if err != nil {
			return 23
		}
		var command struct {
			ID      string `json:"id"`
			Type    string `json:"type"`
			Message string `json:"message"`
			Level   string `json:"level"`
		}
		if json.Unmarshal(line, &command) != nil {
			return 22
		}
		if command.Type == "extension_ui_response" {
			if code := f.dialogAnswered(line); code >= 0 {
				return code
			}
			continue
		}
		if path := os.Getenv(piFakeLogEnv); path != "" {
			if log, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_APPEND, 0o600); err == nil {
				entry := command.Type
				if command.Level != "" {
					entry += ":" + command.Level
				}
				_, _ = log.WriteString(entry + "\n")
				_ = log.Close()
			}
		}
		if code := f.handle(command.ID, command.Type, command.Message, command.Level); code >= 0 {
			return code
		}
	}
}

func piAuthCheckFake(args []string) int {
	if os.Getenv("PI_FAKE_AUTH_HANG") != "" {
		time.Sleep(time.Minute)
	}
	if path := os.Getenv(piFakeAuthEnv); path != "" {
		if f, err := os.OpenFile(path, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600); err == nil {
			_, _ = f.WriteString(strings.Join(args, "\n") + "\n")
			_ = f.Close()
		}
		_ = os.WriteFile(path+".child_env", []byte(os.Getenv("PI_AUTH_PREFLIGHT_MARKER")), 0o600)
	}
	switch status := os.Getenv(piFakeStatusEnv); status {
	case "", "ready":
		fmt.Println(`{"status":"ready"}`)
	case "not_ready":
		fmt.Println(`{"status":"not_ready"}`)
		return 1
	case "provider_not_found":
		fmt.Println(`{"status":"not_ready","reason":"provider_not_found"}`)
		return 1
	case "invalid":
		// Pi exits 2 for invalid, its own bad-state verdict.
		fmt.Println(`{"status":"invalid"}`)
		return 2
	case "not-json":
		fmt.Println("not json")
		return 7
	default:
		fmt.Fprintf(os.Stderr, "unexpected auth status %q\n", status)
		return 2
	}
	return 0
}

// handle returns an exit code, or -1 to keep reading.
func (f *piFakeProcess) handle(id, kind, message, level string) int {
	switch kind {
	case "get_state":
		if f.mode == "clamp-state" {
			f.reply(id, kind, map[string]any{
				"sessionId": f.sessionID,
				"model": map[string]any{
					"provider":  "localmodels",
					"id":        "Spark-X2.6-4B-Q8_0",
					"reasoning": true,
					// Realistic bifrost_models.py map: "off" is omitted, producing ["none", "low", "high"].
					"thinkingLevelMap": map[string]any{
						"minimal": nil,
						"low":     "low",
						"medium":  nil,
						"high":    "high",
					},
				},
				"thinkingLevel": f.thinking,
			})
			return -1
		}
		stateData := map[string]any{"sessionId": f.sessionID}
		providerName := "localmodels-byok"
		modelID := "model"
		if p, id, ok := strings.Cut(f.modelSpec, "/"); ok && p != "" && id != "" {
			providerName = p
			modelID = id
		}
		if modelFile := os.Getenv("PI_FAKE_STATE_MODEL_FILE"); modelFile != "" {
			if rawOverride, err := os.ReadFile(modelFile); err == nil {
				trimmed := strings.TrimSpace(string(rawOverride))
				if p, id, ok := strings.Cut(trimmed, "/"); ok {
					providerName = p
					modelID = id
				} else {
					providerName = "localmodels"
					modelID = trimmed
				}
			}
		} else if override, hasOverride := os.LookupEnv("PI_FAKE_STATE_MODEL"); hasOverride {
			if p, id, ok := strings.Cut(strings.TrimSpace(override), "/"); ok {
				providerName = p
				modelID = id
			} else {
				providerName = "localmodels"
				modelID = strings.TrimSpace(override)
			}
		} else if rawProvider, ok := os.LookupEnv("PI_FAKE_STATE_PROVIDER"); ok {
			providerName = rawProvider
		}
		modelMeta := map[string]any{"provider": providerName, "id": modelID}
		if rawWindow := os.Getenv("PI_FAKE_CONTEXT_WINDOW"); rawWindow != "" {
			if window, err := strconv.Atoi(rawWindow); err == nil && window > 0 {
				modelMeta["contextWindow"] = window
			}
		}
		if rawMax := os.Getenv("PI_FAKE_MAX_TOKENS"); rawMax != "" {
			if maxTokens, err := strconv.Atoi(rawMax); err == nil && maxTokens > 0 {
				modelMeta["maxTokens"] = maxTokens
			}
		}
		if providerName != "" {
			stateData["model"] = modelMeta
		}
		f.reply(id, kind, stateData)
		switch f.mode {
		case "pressure":
			noise := map[string]any{"type": "noise", "pad": strings.Repeat("x", 38)}
			for range 8000 {
				f.send(noise)
			}
		case "blocked":
			time.Sleep(time.Minute)
			return 0
		}
	case "set_thinking_level":
		f.thinking = level
		f.reply(id, kind, nil)
	case "prompt":
		f.promptCount++
		if path := os.Getenv(piFakeRecordEnv); path != "" {
			_ = os.WriteFile(path, []byte(message), 0o600)
		}
		if f.mode == "handled" {
			f.reply(id, kind, map[string]any{"disposition": "handled"})
			return -1
		}
		f.reply(id, kind, map[string]any{"disposition": "started"})
		if f.mode == "exit-early" {
			return 0
		}
		f.send(map[string]any{"type": "agent_start"})
		return f.act()
	case "steer":
		if f.mode == "steer-race" {
			f.send(map[string]any{"type": "agent_end"})
		}
		f.reply(id, kind, map[string]any{"disposition": "queued"})
		if f.mode == "steer" {
			// Pi shows a steered message as a user message before the next reply.
			user := map[string]any{"role": "user", "content": []any{map[string]any{"type": "text", "text": message}}}
			f.send(map[string]any{"type": "message_start", "message": user})
			f.send(map[string]any{"type": "message_end", "message": user})
		}
		f.finish()
	case "clear_queue":
		f.cleared = true
		if f.mode == "exit-during-clear" {
			return 0
		}
		if f.mode == "abort-during-clear" {
			f.assistantEnd("", "aborted", "Request was aborted")
			f.send(map[string]any{"type": "agent_settled", "aborted": true})
		}
		f.reply(id, kind, nil)
	case "abort":
		if !f.cleared {
			return 24
		}
		if f.mode == "slow-abort" {
			// Keep reading until the Daemon closes stdin during cleanup.
			return -1
		}
		if f.mode == "length-compact-cancel" || f.mode == "overflow-compact-cancel" {
			f.send(map[string]any{"type": "compaction_end", "reason": "overflow", "result": nil, "aborted": true, "willRetry": false})
			f.send(map[string]any{"type": "agent_settled", "aborted": true})
			f.reply(id, kind, nil)
			return -1
		}
		if f.mode == "complete-on-abort" {
			f.finish()
			f.reply(id, kind, nil)
			return -1
		}
		f.assistantEnd("", "aborted", "Request was aborted")
		if f.mode == "missing-settle" {
			return -1
		}
		if f.mode == "slow-settle" || f.mode == "slow-settle-compaction-failure" || f.mode == "slow-idle-settle" {
			time.Sleep(500 * time.Millisecond)
		}
		// Pi also accepts abort on an idle session. Its settle identifies
		// whether the command interrupted the active turn.
		f.send(map[string]any{"type": "agent_settled", "aborted": f.mode != "abort-after-settle" && f.mode != "slow-idle-settle"})
		if f.mode == "abort-rejected" {
			f.send(map[string]any{"type": "response", "command": kind, "id": id, "success": false, "error": "turn already ended"})
			return -1
		}
		f.reply(id, kind, nil)
	default:
		return 25
	}
	return -1
}

func (f *piFakeProcess) act() int {
	switch f.mode {
	case "steer", "steer-race", "steer-unconsumed", "complete-on-abort", "abort-during-clear", "abort-rejected",
		"abort-after-settle", "exit-during-clear", "slow-abort", "slow-settle", "slow-idle-settle", "missing-settle":
	case "slow-settle-compaction-failure":
		f.send(map[string]any{
			"type":       "extension_ui_request",
			"id":         "status-" + piRandomHex(6),
			"method":     "setStatus",
			"statusKey":  piCompactionFailureStatusKey,
			"statusText": `{"code":"context_too_long","status":"unexecutable","reason":"threshold","abortRequested":true,"detail":"Compaction input too large"}`,
		})
	case "model-aborted", "model-aborted-exit", "model-aborted-hold", "model-aborted-crash":
		f.assistantEnd("", "aborted", "Request was aborted")
		if f.mode == "model-aborted-crash" {
			return 23
		}
		if f.mode == "model-aborted-exit" {
			return 0
		}
		if f.mode != "model-aborted-hold" {
			f.send(map[string]any{"type": "agent_settled", "aborted": false})
		}
	case "model-error":
		f.assistantEnd("", "error", "Request was aborted")
		f.send(map[string]any{"type": "agent_settled", "aborted": false})
	case "invalid-tool-call-recover":
		if f.promptCount == 1 {
			if drift := os.Getenv("PI_FAKE_DRIFT_STATE_MODEL_AFTER_FIRST_PROMPT"); drift != "" {
				if modelFile := os.Getenv("PI_FAKE_STATE_MODEL_FILE"); modelFile != "" {
					_ = os.WriteFile(modelFile, []byte(drift), 0o600)
				}
			}
			f.assistantEnd("", "error", `{"error":{"code":"invalid_tool_call","message":"invalid JSON arguments"}}`)
		} else {
			cwd, _ := os.Getwd()
			header, _ := json.Marshal(map[string]any{"type": "session", "id": f.sessionID, "cwd": cwd})
			_ = os.WriteFile(filepath.Join(f.sessionDir, "fixture_"+f.sessionID+".jsonl"), append(header, '\n'), 0o600)
			f.assistantEnd("Recovered cleanly after invalid_tool_call.", "stop", "")
		}
		f.send(map[string]any{"type": "agent_end"})
		f.send(map[string]any{"type": "agent_settled", "aborted": false})
	case "invalid-tool-call-exhaust":
		f.assistantEnd("", "error", `{"error":{"code":"invalid_tool_call","message":"malformed tool call"}}`)
		f.send(map[string]any{"type": "agent_end"})
		f.send(map[string]any{"type": "agent_settled", "aborted": false})
	case "model-error-diagnostics":
		f.assistantEndWithDiagnostics("", "error", "Quota exceeded", []any{
			map[string]any{
				"type":    "provider_error",
				"error":   map[string]any{"code": "RESOURCE_EXHAUSTED"},
				"details": map[string]any{"status": 429},
			},
		})
		f.send(map[string]any{"type": "agent_settled", "aborted": false})
	case "model-error-diagnostics-crash":
		f.assistantEndWithDiagnostics("", "error", "Upstream unavailable", []any{
			map[string]any{
				"type":    "provider_error",
				"error":   map[string]any{"code": "UNAVAILABLE"},
				"details": map[string]any{"httpStatusCode": 503},
			},
		})
		return 23
	case "api-error-llama-numeric":
		f.assistantEnd("", "error", `400: {"type":"exceed_context_size_error","code":400,"message":"request exceeds context"}`)
		f.send(map[string]any{"type": "agent_end"})
		f.send(map[string]any{"type": "agent_settled", "aborted": false})
	case "api-error-auth":
		f.assistantEnd("", "error", `{"error":{"code":"invalid_api_key","message":"bad key"}}`)
		f.send(map[string]any{"type": "agent_end"})
		f.send(map[string]any{"type": "agent_settled", "aborted": false})
	case "api-error-rate-limit":
		f.assistantEnd("", "error", `{"error":{"code":"rate_limit_exceeded","message":"too many requests"}}`)
		f.send(map[string]any{"type": "agent_end"})
		f.send(map[string]any{"type": "agent_settled", "aborted": false})
	case "api-error-anthropic-rate-limit":
		f.assistantEnd("", "error", `{"type":"error","error":{"type":"rate_limit_error","message":"per-minute rate limit"}}`)
		f.send(map[string]any{"type": "agent_end"})
		f.send(map[string]any{"type": "agent_settled", "aborted": false})
	case "api-error-model-not-found":
		f.assistantEnd("", "error", `{"error":{"code":"model_not_found","message":"unknown model"}}`)
		f.send(map[string]any{"type": "agent_end"})
		f.send(map[string]any{"type": "agent_settled", "aborted": false})
	case "api-error-service":
		f.assistantEnd("", "error", `{"error":{"type":"overloaded_error","message":"overloaded"}}`)
		f.send(map[string]any{"type": "agent_end"})
		f.send(map[string]any{"type": "agent_settled", "aborted": false})
	case "api-error-bodyless-429":
		f.assistantEnd("", "error", "429 status code (no body)")
		f.send(map[string]any{"type": "agent_end"})
		f.send(map[string]any{"type": "agent_settled", "aborted": false})
	case "api-error-429-insufficient-quota":
		f.assistantEnd("", "error", `429: {"code":"insufficient_quota","message":"quota exceeded"}`)
		f.send(map[string]any{"type": "agent_end"})
		f.send(map[string]any{"type": "agent_settled", "aborted": false})
	case "compaction-overflow":
		f.assistantEnd("", "error", `400 {"type":"error","error":{"type":"invalid_request_error","message":"prompt is too long: 210000 tokens > 200000 maximum"}}`)
		f.send(map[string]any{"type": "compaction_start", "reason": "overflow"})
		f.send(map[string]any{"type": "compaction_end", "reason": "overflow", "result": nil, "aborted": false, "willRetry": false, "errorMessage": "compaction failed"})
		f.send(map[string]any{"type": "agent_end"})
		f.send(map[string]any{"type": "agent_settled", "aborted": false})
	case "compaction-overflow-after-stop":
		cwd, _ := os.Getwd()
		header, _ := json.Marshal(map[string]any{"type": "session", "id": f.sessionID, "cwd": cwd})
		_ = os.WriteFile(filepath.Join(f.sessionDir, "fixture_"+f.sessionID+".jsonl"), append(header, '\n'), 0o600)
		f.send(map[string]any{"type": "message_start", "message": map[string]any{"role": "assistant"}})
		f.send(map[string]any{"type": "message_update", "assistantMessageEvent": map[string]any{"type": "text_delta", "delta": "done"}})
		f.assistantEnd("done", "stop", "")
		f.send(map[string]any{"type": "compaction_start", "reason": "overflow"})
		f.send(map[string]any{"type": "compaction_end", "reason": "overflow", "result": nil, "aborted": false, "willRetry": false, "errorMessage": "compaction failed"})
		f.send(map[string]any{"type": "agent_end"})
		f.send(map[string]any{"type": "agent_settled", "aborted": false})
	case "compaction-overflow-structured-after-stop":
		cwd, _ := os.Getwd()
		header, _ := json.Marshal(map[string]any{"type": "session", "id": f.sessionID, "cwd": cwd})
		_ = os.WriteFile(filepath.Join(f.sessionDir, "fixture_"+f.sessionID+".jsonl"), append(header, '\n'), 0o600)
		f.send(map[string]any{"type": "message_start", "message": map[string]any{"role": "assistant"}})
		f.send(map[string]any{"type": "message_update", "assistantMessageEvent": map[string]any{"type": "text_delta", "delta": "done"}})
		f.assistantEnd("done", "stop", "")
		f.send(map[string]any{"type": "compaction_start", "reason": "overflow"})
		f.send(map[string]any{"type": "compaction_end", "reason": "overflow", "result": nil, "aborted": false, "willRetry": false, "errorMessage": `{"error":{"code":"context_length_exceeded","message":"too long"}}`})
		f.send(map[string]any{"type": "agent_end"})
		f.send(map[string]any{"type": "agent_settled", "aborted": false})
	case "length-context-clamped":
		f.providerStatus(1, 8192, 16384)
		f.send(map[string]any{"type": "message_start", "message": map[string]any{"role": "assistant"}})
		f.assistantEndWithUsage("", "length", "", 13000, 1)
		f.send(map[string]any{"type": "agent_end"})
		f.send(map[string]any{"type": "agent_settled", "aborted": false})
	case "length-unclamped-output-cap":
		f.providerStatus(4096, 4096, 16384)
		f.send(map[string]any{"type": "message_start", "message": map[string]any{"role": "assistant"}})
		f.assistantEndWithUsage("", "length", "", 1000, 4096)
		f.send(map[string]any{"type": "agent_end"})
		f.send(map[string]any{"type": "agent_settled", "aborted": false})
	case "length-clamped-no-leak":
		f.providerStatus(1, 8192, 16384)
		f.send(map[string]any{"type": "message_start", "message": map[string]any{"role": "assistant"}})
		f.assistantEndWithUsage("", "toolUse", "", 13000, 1)
		f.tool("call_read", "read", false)
		f.send(map[string]any{"type": "message_start", "message": map[string]any{"role": "assistant"}})
		f.assistantEndWithUsage("", "length", "", 1000, 4096)
		f.send(map[string]any{"type": "agent_end"})
		f.send(map[string]any{"type": "agent_settled", "aborted": false})
	case "length-overflow":
		f.send(map[string]any{"type": "message_start", "message": map[string]any{"role": "assistant"}})
		f.assistantEndWithUsage("partial", "length", "", 16000, 400)
		f.send(map[string]any{"type": "agent_end"})
		f.send(map[string]any{"type": "agent_settled", "aborted": false})
	case "length-max-tokens":
		f.writeSessionHeader()
		f.send(map[string]any{"type": "message_start", "message": map[string]any{"role": "assistant"}})
		f.assistantEndWithUsage("partial", "length", "", 1000, 4096)
		f.send(map[string]any{"type": "agent_end"})
		f.send(map[string]any{"type": "agent_settled", "aborted": false})
	case "length-near-window":
		f.writeSessionHeader()
		f.send(map[string]any{"type": "message_start", "message": map[string]any{"role": "assistant"}})
		f.assistantEndWithUsage("partial", "length", "", 12200, 4096)
		f.send(map[string]any{"type": "agent_end"})
		f.send(map[string]any{"type": "agent_settled", "aborted": false})
	case "length-output-cap-at-window":
		f.writeSessionHeader()
		f.send(map[string]any{"type": "message_start", "message": map[string]any{"role": "assistant"}})
		f.assistantEndWithUsage("partial", "length", "", 12288, 4096)
		f.send(map[string]any{"type": "agent_end"})
		f.send(map[string]any{"type": "agent_settled", "aborted": false})
	case "length-window-below-max":
		f.send(map[string]any{"type": "message_start", "message": map[string]any{"role": "assistant"}})
		f.assistantEndWithUsage("partial", "length", "", 12000, 4384)
		f.send(map[string]any{"type": "agent_end"})
		f.send(map[string]any{"type": "agent_settled", "aborted": false})
	case "length-zero-output-overflow":
		f.send(map[string]any{"type": "message_start", "message": map[string]any{"role": "assistant"}})
		f.assistantEndWithUsage("", "length", "", 16300, 0)
		f.send(map[string]any{"type": "agent_end"})
		f.send(map[string]any{"type": "agent_settled", "aborted": false})
	case "length-compact-cancel", "length-timeout":
		f.send(map[string]any{"type": "message_start", "message": map[string]any{"role": "assistant"}})
		f.assistantEndWithUsage("", "length", "", 16000, 400)
		f.send(map[string]any{"type": "compaction_start", "reason": "overflow"})
	case "overflow-compact-cancel", "overflow-timeout":
		f.assistantEnd("", "error", `{"error":{"code":"context_length_exceeded","message":"too long"}}`)
		f.send(map[string]any{"type": "compaction_start", "reason": "overflow"})
	case "compaction-retry-success":
		f.assistantEnd("", "error", `400 {"type":"exceed_context_size_error","code":400,"message":"too long"}`)
		f.send(map[string]any{"type": "compaction_start", "reason": "overflow"})
		f.send(map[string]any{"type": "compaction_end", "reason": "overflow", "result": map[string]any{"summary": "compacted"}, "aborted": false, "willRetry": true})
		f.finish()
	case "length-thinking":
		f.send(map[string]any{"type": "message_start", "message": map[string]any{"role": "assistant"}})
		f.send(map[string]any{"type": "message_update", "assistantMessageEvent": map[string]any{"type": "thinking_start"}})
		f.send(map[string]any{"type": "message_update", "assistantMessageEvent": map[string]any{"type": "thinking_delta", "delta": "thinking..."}})
		f.send(map[string]any{"type": "message_update", "assistantMessageEvent": map[string]any{"type": "thinking_end", "content": "thinking..."}})
		f.send(map[string]any{"type": "message_end", "message": map[string]any{
			"role": "assistant", "model": "fixture/model", "stopReason": "length",
			"content": []any{map[string]any{"type": "thinking", "thinking": "thinking..."}},
			"usage":   map[string]any{"input": 8000, "output": 16, "cacheRead": 0, "cacheWrite": 0, "totalTokens": 8016},
		}})
		f.send(map[string]any{"type": "agent_end"})
		f.send(map[string]any{"type": "agent_settled", "aborted": false})
	case "length-after-tool":
		f.writeSessionHeader()
		f.tool("call_read", "read", false)
		f.send(map[string]any{"type": "message_start", "message": map[string]any{"role": "assistant"}})
		f.send(map[string]any{"type": "message_update", "assistantMessageEvent": map[string]any{"type": "text_delta", "delta": "partial"}})
		f.assistantEnd("partial", "length", "")
		f.send(map[string]any{"type": "agent_end"})
		f.send(map[string]any{"type": "agent_settled", "aborted": false})
	case "retry":
		f.assistantEnd("", "error", "retryable")
		f.send(map[string]any{"type": "agent_end"})
		f.send(map[string]any{"type": "auto_retry_start"})
		f.send(map[string]any{"type": "agent_start"})
		f.send(map[string]any{"type": "auto_retry_end", "success": true})
		f.finish()
	case "cancel":
		program, _ := os.Executable()
		child := exec.Command(program)
		child.Env = withFakeGoRaceSlice([]string{piFakeEnv + "=sleep"})
		if err := child.Start(); err != nil {
			return 26
		}
		_ = os.WriteFile(os.Getenv(piFakeChildEnv), []byte(fmt.Sprintf("%d\n", child.Process.Pid)), 0o600)
	case "tool-failure":
		f.tool("call_bash", "bash", true)
		f.finish()
	case "requests":
		f.send(map[string]any{"type": "message_start", "message": map[string]any{"role": "assistant"}})
		f.send(map[string]any{"type": "message_update", "assistantMessageEvent": map[string]any{"type": "thinking_delta", "delta": "plan"}})
		f.send(map[string]any{"type": "message_end", "message": map[string]any{
			"role": "assistant", "model": "fixture/model", "stopReason": "toolUse",
			"content": []any{map[string]any{"type": "toolCall", "id": "call_ls", "name": "bash"}},
			"usage":   map[string]any{"input": 4, "output": 1, "cacheRead": 0, "cacheWrite": 0, "totalTokens": 5},
		}})
		f.tool("call_ls", "bash", false)
		f.finish()
	case "review":
		f.reviewDue = map[string]bool{"ui-other": true, "ui-review": true}
		// Another extension's dialog first: the Daemon cancels it.
		f.send(map[string]any{"type": "extension_ui_request", "id": "ui-other", "method": "confirm", "title": "Clear session?", "message": "x"})
		f.send(map[string]any{"type": "extension_ui_request", "id": "ui-notify", "method": "notify", "message": "x"})
		call, _ := json.Marshal(map[string]any{"toolName": "bash", "input": map[string]any{"command": "git push"}})
		f.send(map[string]any{"type": "extension_ui_request", "id": "ui-review", "method": "input", "title": piReviewDialog, "placeholder": string(call)})
	case "composite":
		f.tool("call_shared|fc_first", "read", false)
		f.tool("call_shared|fc_second", "read", false)
		f.finish()
	case "clamp-state":
		if f.thinking != "off" && f.thinking != "low" && f.thinking != "high" {
			f.assistantEnd("", "error", "Unexpected reasoning effort "+f.thinking)
			f.send(map[string]any{"type": "agent_end"})
			f.send(map[string]any{"type": "agent_settled", "aborted": false})
			return -1
		}
		cwd, _ := os.Getwd()
		header, _ := json.Marshal(map[string]any{"type": "session", "id": f.sessionID, "cwd": cwd})
		_ = os.WriteFile(filepath.Join(f.sessionDir, "fixture_"+f.sessionID+".jsonl"), append(header, '\n'), 0o600)
		f.send(map[string]any{"type": "message_start", "message": map[string]any{"role": "assistant"}})
		f.assistantEnd("effort:"+f.thinking, "stop", "")
		f.send(map[string]any{"type": "agent_end"})
		f.send(map[string]any{"type": "agent_settled", "aborted": false})
	case "room-reply-main":
		if f.promptCount == 1 {
			if initial := os.Getenv("PI_FAKE_INITIAL_OUTPUT"); initial != "" {
				cwd, _ := os.Getwd()
				header, _ := json.Marshal(map[string]any{"type": "session", "id": f.sessionID, "cwd": cwd})
				_ = os.WriteFile(filepath.Join(f.sessionDir, "fixture_"+f.sessionID+".jsonl"), append(header, '\n'), 0o600)
				f.send(map[string]any{"type": "message_start", "message": map[string]any{"role": "assistant"}})
				f.send(map[string]any{"type": "message_update", "assistantMessageEvent": map[string]any{"type": "text_delta", "delta": initial}})
				f.assistantEnd(initial, "stop", "")
				f.send(map[string]any{"type": "agent_end"})
				f.send(map[string]any{"type": "agent_settled", "aborted": false})
				return -1
			}
		}
		f.finish()
	default:
		f.finish()
	}
	return -1
}

// dialogAnswered records every response, including unexpected and duplicate IDs.
// A review turn finishes only after both dialogs are on disk, in either order.
func (f *piFakeProcess) dialogAnswered(line []byte) int {
	if path := os.Getenv(piFakeDialogEnv); path != "" || f.mode == "review" {
		log, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_APPEND, 0o600)
		if err == nil {
			_, writeErr := log.Write(line)
			err = errors.Join(writeErr, log.Close())
		}
		if err != nil && f.mode == "review" {
			fmt.Fprintln(os.Stderr, "record Pi review response:", err)
			return 27
		}
	}
	var answer struct{ ID string }
	if json.Unmarshal(line, &answer) != nil {
		return 22
	}
	if f.mode == "review" {
		if !f.reviewDue[answer.ID] {
			return -1
		}
		delete(f.reviewDue, answer.ID)
		if len(f.reviewDue) == 0 {
			f.finish()
		}
	} else if answer.ID == "ui-review" {
		f.finish()
	}
	return -1
}

// piFakeCatalog answers each catalog request with an unrelated rejected
// reply first, then the real one.
func piFakeCatalog() int {
	reader := bufio.NewScanner(os.Stdin)
	for reader.Scan() {
		var request struct{ ID, Type string }
		if json.Unmarshal(reader.Bytes(), &request) != nil {
			return 22
		}
		fmt.Printf(`{"type":"response","id":"unrelated-%s","command":%q,"success":false,"error":"no"}`+"\n", request.ID, request.Type)
		fmt.Println(`{"type":"noise"}`)
		switch request.ID {
		case "linger-state":
			fmt.Println(`{"type":"response","id":"linger-state","command":"get_state","success":true,"data":{"model":{"provider":"localmodels-byok","id":"reasoner"},"thinkingLevel":"high"}}`)
		case "linger-models":
			fmt.Println(`{"type":"response","id":"linger-models","command":"get_available_models","success":true,"data":{"models":[` +
				`{"provider":"anthropic","id":"claude-sonnet-4-5","reasoning":true},` +
				`{"provider":"openai","id":"gpt-5","reasoning":true},` +
				`{"provider":"localmodels-byok","id":"reasoner","reasoning":true,"thinkingLevelMap":{"minimal":null,"max":"maximum"}},` +
				`{"provider":" localmodels-byok ","id":"fast","reasoning":false},` +
				`{"provider":"localmodels-byok","id":"reasoner","reasoning":false},` +
				`{"provider":"","id":"orphan","reasoning":true}]}}`)
		default:
			return 25
		}
	}
	return 0
}

// piFakeInvokeClamp emulates one-shot InvokePiModel RPC mode with a model
// whose thinkingLevelMap restricts reasoning to ["low", "high"].
func piFakeInvokeClamp(args []string) int {
	if path := os.Getenv(piFakeArgvEnv); path != "" {
		_ = os.WriteFile(path, []byte(strings.Join(args, "\n")), 0o600)
		_ = os.WriteFile(path+".node_path", []byte(os.Getenv(piNodePathKey)), 0o600)
	}
	thinking := "medium"
	stateProvider := "localmodels"
	stateModelID := "Spark-X2.6-4B-Q8_0"
	for i := 0; i+1 < len(args); i++ {
		switch args[i] {
		case "--thinking":
			thinking = args[i+1]
		case "--model":
			if p, id, ok := strings.Cut(strings.TrimSpace(args[i+1]), "/"); ok && p != "" && id != "" {
				stateProvider = p
				stateModelID = id
			}
		}
	}
	if override, hasOverride := os.LookupEnv("PI_FAKE_STATE_MODEL"); hasOverride {
		if p, id, ok := strings.Cut(strings.TrimSpace(override), "/"); ok {
			stateProvider = p
			stateModelID = id
		} else {
			stateProvider = "localmodels"
			stateModelID = strings.TrimSpace(override)
		}
	}
	activeModel := piQualifiedModel(stateProvider, stateModelID)
	if activeModel == "" {
		activeModel = "localmodels/Spark-X2.6-4B-Q8_0"
	}
	send := func(value any) {
		encoded, _ := json.Marshal(value)
		_, _ = os.Stdout.Write(append(encoded, '\n'))
	}
	reader := bufio.NewReader(os.Stdin)
	for {
		line, err := reader.ReadBytes('\n')
		if err == io.EOF {
			return 0
		}
		if err != nil {
			return 23
		}
		var command struct {
			ID      string `json:"id"`
			Type    string `json:"type"`
			Message string `json:"message"`
			Level   string `json:"level"`
		}
		if json.Unmarshal(line, &command) != nil {
			return 22
		}
		if path := os.Getenv(piFakeLogEnv); path != "" {
			if log, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_APPEND, 0o600); err == nil {
				entry := command.Type
				if command.Level != "" {
					entry += ":" + command.Level
				}
				_, _ = log.WriteString(entry + "\n")
				_ = log.Close()
			}
		}
		switch command.Type {
		case "get_state":
			thinkingMap := map[string]any{
				"minimal": nil,
				"low":     "low",
				"medium":  nil,
				"high":    "high",
			}
			if os.Getenv("PI_FAKE_DISABLE_OFF") == "1" {
				thinkingMap["off"] = nil
			}
			modelData := map[string]any{
				"provider":         stateProvider,
				"id":               stateModelID,
				"reasoning":        true,
				"thinkingLevelMap": thinkingMap,
			}
			if rawWindow := os.Getenv("PI_FAKE_CONTEXT_WINDOW"); rawWindow != "" {
				if window, err := strconv.Atoi(rawWindow); err == nil && window > 0 {
					modelData["contextWindow"] = window
				}
			}
			if rawMax := os.Getenv("PI_FAKE_MAX_TOKENS"); rawMax != "" {
				if maxTokens, err := strconv.Atoi(rawMax); err == nil && maxTokens > 0 {
					modelData["maxTokens"] = maxTokens
				}
			}
			send(map[string]any{
				"type": "response", "id": command.ID, "command": "get_state", "success": true,
				"data": map[string]any{
					"model":         modelData,
					"thinkingLevel": thinking,
				},
			})
		case "set_thinking_level":
			thinking = command.Level
			send(map[string]any{"type": "response", "id": command.ID, "command": "set_thinking_level", "success": true})
		case "prompt":
			if command.Message == "length" || command.Message == "length-max-tokens" || command.Message == "length-overflow" ||
				command.Message == "length-near-window" || command.Message == "length-output-cap-at-window" ||
				command.Message == "length-window-below-max" || command.Message == "length-zero-output-overflow" {
				inputTokens, outputTokens := 500, 16
				switch command.Message {
				case "length-max-tokens":
					inputTokens, outputTokens = 1000, 4096
				case "length-overflow":
					inputTokens, outputTokens = 16000, 400
				case "length-near-window":
					inputTokens, outputTokens = 12200, 4096
				case "length-output-cap-at-window":
					inputTokens, outputTokens = 12288, 4096
				case "length-window-below-max":
					inputTokens, outputTokens = 12000, 4384
				case "length-zero-output-overflow":
					inputTokens, outputTokens = 16300, 0
				}
				send(map[string]any{"type": "response", "id": command.ID, "command": "prompt", "success": true, "data": map[string]any{"disposition": "started"}})
				send(map[string]any{"type": "agent_start"})
				send(map[string]any{"type": "message_start", "message": map[string]any{"role": "assistant"}})
				send(map[string]any{"type": "message_end", "message": map[string]any{
					"role": "assistant", "model": activeModel,
					"stopReason": "length", "content": []any{},
					"usage": map[string]any{"input": inputTokens, "output": outputTokens, "cacheRead": 0, "cacheWrite": 0},
				}})
				send(map[string]any{"type": "agent_end"})
				send(map[string]any{"type": "agent_settled", "aborted": false})
				continue
			}
			if thinking != "off" && thinking != "low" && thinking != "high" {
				send(map[string]any{"type": "response", "id": command.ID, "command": "prompt", "success": true, "data": map[string]any{"disposition": "started"}})
				send(map[string]any{"type": "agent_start"})
				send(map[string]any{"type": "message_end", "message": map[string]any{
					"role": "assistant", "model": activeModel,
					"stopReason": "error", "errorMessage": "Unexpected reasoning effort " + thinking,
					"content": []any{},
				}})
				send(map[string]any{"type": "agent_end"})
				send(map[string]any{"type": "agent_settled", "aborted": false})
				continue
			}
			send(map[string]any{"type": "response", "id": command.ID, "command": "prompt", "success": true, "data": map[string]any{"disposition": "started"}})
			send(map[string]any{"type": "agent_start"})
			send(map[string]any{"type": "message_start", "message": map[string]any{"role": "assistant"}})
			send(map[string]any{"type": "message_end", "message": map[string]any{
				"role": "assistant", "model": activeModel, "stopReason": "stop",
				"content": []any{map[string]any{"type": "text", "text": `{"ok":true,"effort":"` + thinking + `"}`}},
				"usage":   map[string]any{"input": 5, "output": 4, "cacheRead": 0, "cacheWrite": 0},
			}})
			send(map[string]any{"type": "agent_end"})
			send(map[string]any{"type": "agent_settled", "aborted": false})
		default:
			return 25
		}
	}
}

// piFakePrefixWarmup emulates one-shot Pi prefix warm-up turns launched by
// WarmupPiPrefix.
func piFakePrefixWarmup(mode string, args []string) int {
	if path := os.Getenv(piFakeArgvEnv); path != "" {
		_ = os.WriteFile(path, []byte(strings.Join(args, "\n")), 0o600)
	}
	var setThinkingLevel string
	writeRecord := func(prompt string) {
		path := os.Getenv(piFakeRecordEnv)
		if path == "" {
			return
		}
		mcpConfigPath := os.Getenv(piMCPConfigEnvKey)
		var mcpConfig string
		var mcpConfigMode uint32
		if mcpConfigPath != "" {
			if data, err := os.ReadFile(mcpConfigPath); err == nil {
				mcpConfig = string(data)
			}
			if info, err := os.Lstat(mcpConfigPath); err == nil {
				mcpConfigMode = uint32(info.Mode().Perm())
			}
		}
		cwd, _ := os.Getwd()
		encoded, _ := json.Marshal(map[string]any{
			"prompt":              prompt,
			"cwd":                 cwd,
			"warmup":              os.Getenv(piWarmupEnvKey),
			"omlx_warmup":         os.Getenv(piOMLXWarmupEnvKey),
			"defer_external_mcp":  os.Getenv(piDeferExternalMCPEnvKey),
			"skydive_priority":    os.Getenv(PiSkydivePriorityEnvKey),
			"lowercase_priority":  os.Getenv("linger_pi_skydive_priority"),
			"node_path":           os.Getenv(piNodePathKey),
			"inherited_node_path": os.Getenv(piInheritedNodePathKey),
			"mcp_config_path":     mcpConfigPath,
			"mcp_config":          mcpConfig,
			"mcp_config_mode":     mcpConfigMode,
			"set_thinking_level":  setThinkingLevel,
		})
		_ = os.WriteFile(path, encoded, 0o600)
	}
	send := func(value any) {
		encoded, _ := json.Marshal(value)
		_, _ = os.Stdout.Write(append(encoded, '\n'))
	}
	defaultProvider := "localmodels"
	defaultModelID := "test-qwen"
	for i := 0; i+1 < len(args); i++ {
		if args[i] == "--model" {
			if p, id, ok := strings.Cut(strings.TrimSpace(args[i+1]), "/"); ok && p != "" && id != "" {
				defaultProvider = p
				defaultModelID = id
			}
		}
	}
	resolveWarmupModel := func() (string, string) {
		providerName, modelID := defaultProvider, defaultModelID
		if modelFile := os.Getenv("PI_FAKE_STATE_MODEL_FILE"); modelFile != "" {
			if rawOverride, err := os.ReadFile(modelFile); err == nil {
				trimmed := strings.TrimSpace(string(rawOverride))
				if p, id, ok := strings.Cut(trimmed, "/"); ok {
					providerName = p
					modelID = id
				} else {
					providerName = "localmodels"
					modelID = trimmed
				}
			}
		} else if override, hasOverride := os.LookupEnv("PI_FAKE_STATE_MODEL"); hasOverride {
			trimmed := strings.TrimSpace(override)
			if p, id, ok := strings.Cut(trimmed, "/"); ok {
				providerName = p
				modelID = id
			} else {
				providerName = "localmodels"
				modelID = trimmed
			}
		}
		return providerName, modelID
	}
	currentThinking := "off"
	if mode == "prefix-warmup-reasoning" || mode == "prefix-warmup-reasoning-with-off" || mode == "prefix-warmup-clamped" {
		currentThinking = "low"
	}
	reader := bufio.NewReader(os.Stdin)
	for {
		line, err := reader.ReadBytes('\n')
		if err == io.EOF {
			return 0
		}
		if err != nil {
			return 23
		}
		var command struct {
			ID      string `json:"id"`
			Type    string `json:"type"`
			Message string `json:"message"`
			Level   string `json:"level"`
		}
		if json.Unmarshal(line, &command) != nil {
			return 22
		}
		switch command.Type {
		case "get_state":
			if mode == "prefix-warmup-bad-state" {
				send(map[string]any{
					"type": "response", "id": command.ID, "command": "get_state", "success": true,
					"data": "not-an-object",
				})
				continue
			}
			providerName, modelID := resolveWarmupModel()
			modelData := map[string]any{"provider": providerName, "id": modelID}
			switch mode {
			case "prefix-warmup-reasoning":
				modelData["reasoning"] = true
				modelData["thinkingLevelMap"] = map[string]any{
					"off":     nil,
					"minimal": nil,
					"low":     "low",
					"medium":  nil,
					"high":    "high",
					"xhigh":   "xhigh",
					"max":     nil,
				}
			case "prefix-warmup-reasoning-with-off":
				modelData["reasoning"] = true
				modelData["thinkingLevelMap"] = map[string]any{
					"off":     "none",
					"minimal": nil,
					"low":     "low",
					"medium":  nil,
					"high":    "high",
					"xhigh":   "xhigh",
					"max":     nil,
				}
			case "prefix-warmup-clamped":
				modelData["reasoning"] = true
				modelData["thinkingLevelMap"] = map[string]any{
					"off":     nil,
					"minimal": nil,
					"low":     "low",
					"medium":  nil,
					"high":    "high",
					"xhigh":   nil,
					"max":     nil,
				}
			case "prefix-warmup-non-reasoning":
				modelData["reasoning"] = false
			}
			send(map[string]any{
				"type": "response", "id": command.ID, "command": "get_state", "success": true,
				"data": map[string]any{
					"model":         modelData,
					"thinkingLevel": currentThinking,
				},
			})
		case "set_thinking_level":
			setThinkingLevel = command.Level
			currentThinking = command.Level
			if drift := os.Getenv("PI_FAKE_DRIFT_STATE_MODEL_AFTER_SET_THINKING"); drift != "" {
				if modelFile := os.Getenv("PI_FAKE_STATE_MODEL_FILE"); modelFile != "" {
					_ = os.WriteFile(modelFile, []byte(drift), 0o600)
				}
			}
			send(map[string]any{"type": "response", "id": command.ID, "command": "set_thinking_level", "success": true})
		case "prompt":
			writeRecord(command.Message)
			send(map[string]any{
				"type": "response", "id": command.ID, "command": "prompt", "success": true,
				"data": map[string]any{"disposition": "started"},
			})
			send(map[string]any{"type": "agent_start"})
			if mode == "prefix-warmup-cancel" {
				if logPath := os.Getenv(piFakeLogEnv); logPath != "" {
					_ = os.WriteFile(logPath, []byte("prompted\n"), 0o600)
				}
				continue
			}
			stopReason := "stop"
			errorMessage := ""
			if mode == "prefix-warmup-length" {
				stopReason = "length"
			} else if mode == "prefix-warmup-error" {
				stopReason = "error"
				errorMessage = `400: {"type":"exceed_context_size_error","code":400,"message":"prefix exceeds context"}`
			}
			usage := map[string]any{"input": 100, "output": 0, "cacheRead": 0, "cacheWrite": 100}
			if mode == "prefix-warmup-zero-usage" {
				usage = nil
			}
			providerName, modelID := resolveWarmupModel()
			send(map[string]any{"type": "message_start", "message": map[string]any{"role": "assistant"}})
			msg := map[string]any{
				"role":         "assistant",
				"model":        piQualifiedModel(providerName, modelID),
				"stopReason":   stopReason,
				"errorMessage": errorMessage,
				"content":      []any{},
			}
			if usage != nil {
				msg["usage"] = usage
			}
			send(map[string]any{"type": "message_end", "message": msg})
			send(map[string]any{"type": "agent_end"})
			send(map[string]any{"type": "agent_settled", "aborted": false})
		case "clear_queue":
			send(map[string]any{"type": "response", "id": command.ID, "command": "clear_queue", "success": true})
		case "abort":
			send(map[string]any{"type": "agent_settled", "aborted": true})
			send(map[string]any{"type": "response", "id": command.ID, "command": "abort", "success": true})
		default:
			return 25
		}
	}
}
