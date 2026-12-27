package native

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math/rand"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
)

const byorFakeEnv = "NATIVE_BYOR_FAKE"

func init() {
	if mode := os.Getenv(byorFakeEnv); mode != "" {
		os.Exit(runBYORFake(mode))
	}
}

func byorReplaceEnv(base []string, overrides map[string]string) []string {
	out := make([]string, 0, len(base)+len(overrides))
	for _, entry := range base {
		k, _, ok := strings.Cut(entry, "=")
		if !ok {
			continue
		}
		skip := false
		for target := range overrides {
			if strings.EqualFold(k, target) {
				skip = true
				break
			}
		}
		if !skip {
			out = append(out, entry)
		}
	}
	for k, v := range overrides {
		out = append(out, k+"="+v)
	}
	return out
}

func runBYORFake(mode string) int {
	var outMu sync.Mutex
	writeJSON := func(v any) {
		raw, err := json.Marshal(v)
		if err != nil {
			return
		}
		raw = append(raw, '\n')
		outMu.Lock()
		_, _ = os.Stdout.Write(raw)
		outMu.Unlock()
	}
	scanner := bufio.NewScanner(os.Stdin)
	scanner.Buffer(make([]byte, 0, 64<<10), 4<<20)

	switch mode {
	case "grandchild":
		pidFile := os.Getenv("BYOR_FAKE_GRANDCHILD_PID_FILE")
		if pidFile != "" {
			tmp := pidFile + ".tmp"
			_ = os.WriteFile(tmp, []byte(strconv.Itoa(os.Getpid())), 0o600)
			_ = os.Rename(tmp, pidFile)
		}
		// Exit on fixture teardown without signaling an old PID.
		for deadline := time.Now().Add(time.Minute); time.Now().Before(deadline); {
			if _, err := os.Stat(filepath.Dir(pidFile)); os.IsNotExist(err) {
				break
			}
			time.Sleep(100 * time.Millisecond)
		}
		return 0

	case "spawn-grandchild":
		exe, err := os.Executable()
		if err != nil {
			return 2
		}
		pidFile := os.Getenv("BYOR_FAKE_GRANDCHILD_PID_FILE")
		child := exec.Command(exe)
		child.Env = withFakeGoRaceSlice(byorReplaceEnv(os.Environ(), map[string]string{
			byorFakeEnv:                     "grandchild",
			"BYOR_FAKE_GRANDCHILD_PID_FILE": pidFile,
		}))
		child.Stdout = os.Stdout
		child.Stderr = os.Stderr
		if err := child.Start(); err != nil {
			return 3
		}
		if pidFile != "" {
			deadline := time.Now().Add(5 * time.Second)
			for time.Now().Before(deadline) {
				if _, err := os.Stat(pidFile); err == nil {
					break
				}
				time.Sleep(10 * time.Millisecond)
			}
		}
		for scanner.Scan() {
			var req struct {
				ID     json.RawMessage `json:"id"`
				Method string          `json:"method"`
			}
			if json.Unmarshal(scanner.Bytes(), &req) != nil {
				continue
			}
			switch req.Method {
			case "initialize":
				writeJSON(map[string]any{"jsonrpc": "2.0", "id": req.ID, "result": map[string]any{"protocolVersion": 1}})
			case "session/new":
				writeJSON(map[string]any{"jsonrpc": "2.0", "id": req.ID, "result": map[string]any{"sessionId": "sess-tree-1"}})
			case "session/set_config_option", "session/set_model":
				writeJSON(map[string]any{"jsonrpc": "2.0", "id": req.ID, "result": map[string]any{}})
			case "session/prompt":
				writeJSON(map[string]any{
					"jsonrpc": "2.0",
					"method":  "session/update",
					"params": map[string]any{
						"update": map[string]any{
							"sessionUpdate": "agent_message_chunk",
							"content":       map[string]any{"type": "text", "text": "spawned"},
						},
					},
				})
				writeJSON(map[string]any{"jsonrpc": "2.0", "id": req.ID, "result": map[string]any{"stopReason": "end_turn"}})
			}
		}
		// Exit immediately on stdin EOF without terminating child so the daemon
		// must verify and clean up the entire process tree.
		return 0

	case "stream-flood":
		ignoreStdin := os.Getenv("BYOR_FAKE_IGNORE_STDIN") == "1"
		trailingBurst := os.Getenv("BYOR_FAKE_TRAILING_BURST") == "1"
		stdinClosed := make(chan struct{})
		promptReceived := make(chan struct{}, 1)
		go func() {
			defer close(stdinClosed)
			for scanner.Scan() {
				var req struct {
					ID     json.RawMessage `json:"id"`
					Method string          `json:"method"`
				}
				if json.Unmarshal(scanner.Bytes(), &req) != nil {
					continue
				}
				switch req.Method {
				case "initialize":
					writeJSON(map[string]any{"jsonrpc": "2.0", "id": req.ID, "result": map[string]any{"protocolVersion": 1}})
				case "session/new":
					writeJSON(map[string]any{"jsonrpc": "2.0", "id": req.ID, "result": map[string]any{"sessionId": "sess-stream-1"}})
				case "session/set_config_option", "session/set_model":
					writeJSON(map[string]any{"jsonrpc": "2.0", "id": req.ID, "result": map[string]any{}})
				case "session/prompt":
					select {
					case promptReceived <- struct{}{}:
					default:
					}
				}
			}
		}()
		select {
		case <-promptReceived:
		case <-stdinClosed:
			return 0
		}
		chunkLine := []byte(`{"jsonrpc":"2.0","method":"session/update","params":{"update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"x"}}}}` + "\n")
		for range 50000 {
			if !ignoreStdin {
				select {
				case <-stdinClosed:
					if trailingBurst {
						for range 200 {
							outMu.Lock()
							_, err := os.Stdout.Write(chunkLine)
							outMu.Unlock()
							if err != nil {
								break
							}
						}
					}
					return 0
				default:
				}
			}
			outMu.Lock()
			_, err := os.Stdout.Write(chunkLine)
			outMu.Unlock()
			if err != nil {
				return 0
			}
		}
		<-stdinClosed
		return 0

	case "startup-rpc":
		// Emit RPC requests immediately on process startup before initialize is
		// even read, exercising the startBYORACPProcess -> turn.proc window.
		writeJSON(map[string]any{
			"jsonrpc": "2.0",
			"id":      101,
			"method":  "byor/early_ping",
			"params":  map[string]any{},
		})
		writeJSON(map[string]any{
			"jsonrpc": "2.0",
			"id":      102,
			"method":  "session/request_permission",
			"params": map[string]any{
				"sessionId": "early-session",
				"toolCall": map[string]any{
					"toolCallId": "early-call-1",
					"name":       "run_command",
					"kind":       "execute",
					"rawInput":   map[string]any{"CommandLine": "rm -rf /tmp/early-test"},
				},
				"options": []any{
					map[string]any{"optionId": "allow-once", "kind": "allow_once"},
					map[string]any{"optionId": "reject-once", "kind": "reject_once"},
				},
			},
		})
		// Also emit a malformed permission request (empty options) to exercise
		// the early return path in handlePermissionRequest.
		writeJSON(map[string]any{
			"jsonrpc": "2.0",
			"id":      103,
			"method":  "session/request_permission",
			"params": map[string]any{
				"sessionId": "early-session",
				"options":   []any{},
			},
		})
		writeJSON(map[string]any{
			"jsonrpc": "2.0",
			"method":  "session/update",
			"params": map[string]any{
				"update": map[string]any{
					"sessionUpdate": "agent_message_chunk",
					"content":       map[string]any{"type": "text", "text": "early:"},
				},
			},
		})
		var (
			pingErrCode int
			gotPing     bool
			permReply   string
			gotPerm     bool
			emptyReply  string
			gotEmpty    bool
			promptID    json.RawMessage
		)
		tryFinishPrompt := func() {
			if len(promptID) == 0 || !gotPing || !gotPerm || !gotEmpty {
				return
			}
			writeJSON(map[string]any{
				"jsonrpc": "2.0",
				"method":  "session/update",
				"params": map[string]any{
					"update": map[string]any{
						"sessionUpdate": "agent_message_chunk",
						"content": map[string]any{
							"type": "text",
							"text": fmt.Sprintf("ping=%d;perm=%s;empty=%s", pingErrCode, permReply, emptyReply),
						},
					},
				},
			})
			writeJSON(map[string]any{
				"jsonrpc": "2.0",
				"id":      promptID,
				"result":  map[string]any{"stopReason": "end_turn"},
			})
			promptID = nil
		}
		for scanner.Scan() {
			var msg struct {
				ID     json.RawMessage `json:"id"`
				Method string          `json:"method"`
				Result json.RawMessage `json:"result"`
				Error  *struct {
					Code int `json:"code"`
				} `json:"error"`
			}
			if json.Unmarshal(scanner.Bytes(), &msg) != nil {
				continue
			}
			if msg.Method == "" && len(msg.ID) > 0 {
				switch string(msg.ID) {
				case "101":
					if msg.Error != nil {
						pingErrCode = msg.Error.Code
					}
					gotPing = true
					tryFinishPrompt()
				case "102":
					permReply = string(msg.Result)
					gotPerm = true
					tryFinishPrompt()
				case "103":
					emptyReply = string(msg.Result)
					gotEmpty = true
					tryFinishPrompt()
				}
				continue
			}
			switch msg.Method {
			case "initialize":
				writeJSON(map[string]any{"jsonrpc": "2.0", "id": msg.ID, "result": map[string]any{"protocolVersion": 1}})
			case "session/new":
				writeJSON(map[string]any{"jsonrpc": "2.0", "id": msg.ID, "result": map[string]any{"sessionId": "sess-startup-1"}})
			case "session/set_config_option", "session/set_model":
				writeJSON(map[string]any{"jsonrpc": "2.0", "id": msg.ID, "result": map[string]any{}})
			case "session/prompt":
				promptID = append(json.RawMessage(nil), msg.ID...)
				tryFinishPrompt()
			}
		}
		return 0

	case "quick-turn":
		for scanner.Scan() {
			var req struct {
				ID     json.RawMessage `json:"id"`
				Method string          `json:"method"`
			}
			if json.Unmarshal(scanner.Bytes(), &req) != nil {
				continue
			}
			switch req.Method {
			case "initialize":
				writeJSON(map[string]any{"jsonrpc": "2.0", "id": req.ID, "result": map[string]any{"protocolVersion": 1}})
			case "session/new":
				writeJSON(map[string]any{"jsonrpc": "2.0", "id": req.ID, "result": map[string]any{"sessionId": "sess-quick-1"}})
			case "session/prompt":
				writeJSON(map[string]any{
					"jsonrpc": "2.0",
					"method":  "session/update",
					"params": map[string]any{
						"update": map[string]any{
							"sessionUpdate": "agent_message_chunk",
							"content":       map[string]any{"type": "text", "text": "quick-ok"},
						},
					},
				})
				writeJSON(map[string]any{"jsonrpc": "2.0", "id": req.ID, "result": map[string]any{"stopReason": "end_turn"}})
			}
		}
		return 0
	}
	return 2
}

// TestBYORACPHelperProcess acts as a cross-platform fake ACP CLI binary when
// invoked with GO_WANT_BYOR_ACP_HELPER=1 in unit tests.
func TestBYORACPHelperProcess(t *testing.T) {
	t.Parallel()
	if os.Getenv("GO_WANT_BYOR_ACP_HELPER") != "1" {
		return
	}
	mode := os.Getenv("BYOR_ACP_MODE")
	args := os.Args
	for i, arg := range args {
		if arg == "--" {
			args = args[i+1:]
			break
		}
	}
	wantArg := os.Getenv("BYOR_ACP_EXPECT_ARG")
	if wantArg != "" && (len(args) == 0 || args[0] != wantArg) {
		fmt.Fprintf(os.Stderr, "unexpected acp arg: %v want %q\n", args, wantArg)
		os.Exit(2)
	}

	authenticated := mode != "auth_required"
	scanner := bufio.NewScanner(os.Stdin)
	encoder := json.NewEncoder(os.Stdout)
	for scanner.Scan() {
		var req struct {
			ID     json.RawMessage `json:"id"`
			Method string          `json:"method"`
			Params json.RawMessage `json:"params"`
		}
		if json.Unmarshal(scanner.Bytes(), &req) != nil {
			continue
		}
		switch req.Method {
		case "initialize":
			if mode == "bad_protocol_version" {
				_ = encoder.Encode(map[string]any{
					"jsonrpc": "2.0",
					"id":      req.ID,
					"result": map[string]any{
						"protocolVersion": 99,
					},
				})
				continue
			}
			_ = encoder.Encode(map[string]any{
				"jsonrpc": "2.0",
				"id":      req.ID,
				"result": map[string]any{
					"protocolVersion": 1,
				},
			})
		case "authenticate":
			if mode == "auth_required" && os.Getenv("GEMINI_API_KEY") != "" {
				authenticated = true
				_ = encoder.Encode(map[string]any{
					"jsonrpc": "2.0",
					"id":      req.ID,
					"result":  map[string]any{},
				})
				continue
			}
			_ = encoder.Encode(map[string]any{
				"jsonrpc": "2.0",
				"id":      req.ID,
				"error":   map[string]any{"code": -32000, "message": "auth failed"},
			})
		case "session/load":
			if mode == "replay_before_prompt" {
				_ = encoder.Encode(map[string]any{
					"jsonrpc": "2.0",
					"method":  "session/update",
					"params": map[string]any{
						"sessionId": "sess-byor-replayed",
						"update": map[string]any{
							"sessionUpdate": "agent_message_chunk",
							"content":       map[string]any{"type": "text", "text": "stale replayed text "},
						},
					},
				})
				_ = encoder.Encode(map[string]any{
					"jsonrpc": "2.0",
					"method":  "session/update",
					"params": map[string]any{
						"sessionId": "sess-byor-replayed",
						"update": map[string]any{
							"sessionUpdate": "tool_call",
							"toolCallId":    "replayed-tc-1",
							"name":          "read_file",
							"status":        "completed",
						},
					},
				})
				_ = encoder.Encode(map[string]any{
					"jsonrpc": "2.0",
					"method":  "session/update",
					"params": map[string]any{
						"sessionId": "sess-byor-replayed",
						"update": map[string]any{
							"sessionUpdate": "usage_update",
							"used":          900000,
							"size":          1048576,
						},
					},
				})
				_ = encoder.Encode(map[string]any{
					"jsonrpc": "2.0",
					"id":      req.ID,
					"result": map[string]any{
						"sessionId": "sess-byor-replayed",
						"models": map[string]any{
							"currentModelId": "model-pro",
						},
					},
				})
				continue
			}
			if mode == "load_fail_prebind_pollution" {
				// Emit both a session-scoped size and an anonymous size during session/load
				// before failing session/load so fallback to session/new must clear both.
				_ = encoder.Encode(map[string]any{
					"jsonrpc": "2.0",
					"method":  "session/update",
					"params": map[string]any{
						"sessionId": "sess-old-load-fail",
						"update": map[string]any{
							"sessionUpdate": "usage_update",
							"used":          0,
							"size":          1048576,
						},
					},
				})
				_ = encoder.Encode(map[string]any{
					"jsonrpc": "2.0",
					"method":  "session/update",
					"params": map[string]any{
						"update": map[string]any{
							"sessionUpdate": "usage_update",
							"used":          0,
							"size":          1048576,
						},
					},
				})
				_ = encoder.Encode(map[string]any{
					"jsonrpc": "2.0",
					"id":      req.ID,
					"error":   map[string]any{"code": -32004, "message": "session not found"},
				})
				continue
			}
			_ = encoder.Encode(map[string]any{
				"jsonrpc": "2.0",
				"id":      req.ID,
				"error":   map[string]any{"code": -32601, "message": "session/load not supported"},
			})
		case "session/new":
			if mode == "load_fail_prebind_pollution" {
				// Emit a foreign session's size right before returning the new session
				// (which has no usage_update of its own).
				_ = encoder.Encode(map[string]any{
					"jsonrpc": "2.0",
					"method":  "session/update",
					"params": map[string]any{
						"sessionId": "sess-foreign-other",
						"update": map[string]any{
							"sessionUpdate": "usage_update",
							"used":          0,
							"size":          2097152,
						},
					},
				})
				_ = encoder.Encode(map[string]any{
					"jsonrpc": "2.0",
					"id":      req.ID,
					"result": map[string]any{
						"sessionId": "sess-new-isolated",
						"models": map[string]any{
							"currentModelId": "model-isolated-fresh",
						},
					},
				})
				continue
			}
			if mode == "internal_error" {
				_ = encoder.Encode(map[string]any{
					"jsonrpc": "2.0",
					"id":      req.ID,
					"error":   map[string]any{"code": -32603, "message": "Internal error"},
				})
				continue
			}
			if mode == "stream_closed" {
				os.Exit(0)
			}
			if !authenticated {
				_ = encoder.Encode(map[string]any{
					"jsonrpc": "2.0",
					"id":      req.ID,
					"error":   map[string]any{"code": -32000, "message": "authentication required"},
				})
				continue
			}
			result := map[string]any{"sessionId": "sess-byor-1"}
			if mode != "no_models" {
				result["models"] = map[string]any{
					"currentModelId": "model-pro",
					"availableModels": []any{
						map[string]any{"modelId": "model-pro", "name": "Model Pro"},
						map[string]any{"modelId": "model-fast", "name": "Model Fast"},
					},
				}
			}
			_ = encoder.Encode(map[string]any{
				"jsonrpc": "2.0",
				"id":      req.ID,
				"result":  result,
			})
			if mode == "commands_after_usage" {
				_ = encoder.Encode(map[string]any{
					"jsonrpc": "2.0", "method": "session/update",
					"params": map[string]any{
						"sessionId": "sess-byor-1",
						"update":    map[string]any{"sessionUpdate": "usage_update", "size": 1048576},
					},
				})
				time.Sleep(10 * time.Millisecond)
			}
			if mode == "available_commands" || mode == "commands_after_usage" {
				_ = encoder.Encode(map[string]any{
					"jsonrpc": "2.0",
					"method":  "session/update",
					"params": map[string]any{
						"sessionId": "sess-byor-1",
						"update": map[string]any{
							"sessionUpdate": "available_commands_update",
							"availableCommands": []any{
								map[string]any{"name": "/Plan", "description": "  Plan before acting  ", "input": map[string]any{"hint": "  topic  "}},
								map[string]any{"name": "review", "description": "Review changes"},
								map[string]any{"name": "bad name!", "description": "Should drop"},
								map[string]any{"name": "plan", "description": "Duplicate should drop"},
							},
						},
					},
				})
			}
			if mode == "usage_and_size" || mode == "usage_update_only" || mode == "model_switch_no_size" || mode == "model_switch_200k" {
				_ = encoder.Encode(map[string]any{
					"jsonrpc": "2.0",
					"method":  "session/update",
					"params": map[string]any{
						"sessionId": "sess-byor-1",
						"update": map[string]any{
							"sessionUpdate": "usage_update",
							"used":          0,
							"size":          1048576,
						},
					},
				})
			}
		case "session/set_config_option", "session/set_model":
			_ = encoder.Encode(map[string]any{
				"jsonrpc": "2.0",
				"id":      req.ID,
				"result":  map[string]any{},
			})
		case "session/prompt":
			var p struct {
				Prompt []struct {
					Text string `json:"text"`
				} `json:"prompt"`
			}
			_ = json.Unmarshal(req.Params, &p)
			promptText := ""
			if len(p.Prompt) > 0 {
				promptText = p.Prompt[0].Text
			}
			if mode == "permission" {
				_ = encoder.Encode(map[string]any{
					"jsonrpc": "2.0",
					"method":  "session/update",
					"params": map[string]any{
						"update": map[string]any{
							"sessionUpdate": "agent_message_chunk",
							"content":       map[string]any{"type": "text", "text": "planning tool call"},
						},
					},
				})
				var toolCall map[string]any
				if rawTC := os.Getenv("BYOR_ACP_TOOL_CALL"); rawTC != "" {
					_ = json.Unmarshal([]byte(rawTC), &toolCall)
				}
				if toolCall == nil {
					toolCall = map[string]any{
						"toolCallId": "byor-call-1",
						"name":       "run_command",
						"kind":       "execute",
						"rawInput":   map[string]any{"CommandLine": "rm -rf /tmp/target"},
					}
				}
				var options []any
				if rawOpts := os.Getenv("BYOR_ACP_OPTIONS"); rawOpts != "" {
					_ = json.Unmarshal([]byte(rawOpts), &options)
				}
				if options == nil {
					options = []any{
						map[string]any{"optionId": "allow-once", "kind": "allow_once"},
						map[string]any{"optionId": "allow-always", "kind": "allow_always"},
						map[string]any{"optionId": "reject-once", "kind": "reject_once"},
					}
				}
				_ = encoder.Encode(map[string]any{
					"jsonrpc": "2.0",
					"id":      77,
					"method":  "session/request_permission",
					"params": map[string]any{
						"sessionId": "sess-byor-1",
						"toolCall":  toolCall,
						"options":   options,
					},
				})
				// Wait for the daemon's response to id=77.
				permReply := ""
				for scanner.Scan() {
					line := strings.TrimSpace(scanner.Text())
					if line == "" {
						continue
					}
					var resp struct {
						ID     json.RawMessage `json:"id"`
						Result json.RawMessage `json:"result"`
					}
					if json.Unmarshal([]byte(line), &resp) == nil && string(resp.ID) == "77" {
						permReply = string(resp.Result)
						break
					}
				}
				if outFile := os.Getenv("BYOR_ACP_PERM_OUT"); outFile != "" {
					_ = os.WriteFile(outFile, []byte(permReply), 0o600)
				}
				_ = encoder.Encode(map[string]any{
					"jsonrpc": "2.0",
					"method":  "session/update",
					"params": map[string]any{
						"update": map[string]any{
							"sessionUpdate": "agent_message_chunk",
							"content":       map[string]any{"type": "text", "text": "perm:" + permReply},
						},
					},
				})
				_ = encoder.Encode(map[string]any{
					"jsonrpc": "2.0",
					"id":      req.ID,
					"result":  map[string]any{"stopReason": "end_turn"},
				})
				continue
			}
			if mode == "prompt_max_tokens" {
				_ = encoder.Encode(map[string]any{
					"jsonrpc": "2.0",
					"method":  "session/update",
					"params": map[string]any{
						"update": map[string]any{
							"sessionUpdate": "agent_message_chunk",
							"content":       map[string]any{"type": "text", "text": "partial acp reply"},
						},
					},
				})
				_ = encoder.Encode(map[string]any{
					"jsonrpc": "2.0",
					"id":      req.ID,
					"result":  map[string]any{"stopReason": "max_tokens"},
				})
				continue
			}
			if mode == "prompt_max_tokens_empty" {
				_ = encoder.Encode(map[string]any{
					"jsonrpc": "2.0",
					"id":      req.ID,
					"result":  map[string]any{"stopReason": "max_tokens"},
				})
				continue
			}
			if mode == "prompt_max_tokens_open_tool" {
				_ = encoder.Encode(map[string]any{
					"jsonrpc": "2.0",
					"method":  "session/update",
					"params": map[string]any{
						"update": map[string]any{
							"sessionUpdate": "agent_message_chunk",
							"content":       map[string]any{"type": "text", "text": "Checking..."},
						},
					},
				})
				_ = encoder.Encode(map[string]any{
					"jsonrpc": "2.0",
					"method":  "session/update",
					"params": map[string]any{
						"update": map[string]any{
							"sessionUpdate": "tool_call",
							"toolCallId":    "call-open-1",
							"title":         "Read file",
							"kind":          "read",
							"status":        "in_progress",
						},
					},
				})
				_ = encoder.Encode(map[string]any{
					"jsonrpc": "2.0",
					"id":      req.ID,
					"result":  map[string]any{"stopReason": "max_tokens"},
				})
				continue
			}
			if mode == "prompt_max_tokens_no_post_tool_prose" {
				_ = encoder.Encode(map[string]any{
					"jsonrpc": "2.0",
					"method":  "session/update",
					"params": map[string]any{
						"update": map[string]any{
							"sessionUpdate": "agent_message_chunk",
							"content":       map[string]any{"type": "text", "text": "Checking..."},
						},
					},
				})
				_ = encoder.Encode(map[string]any{
					"jsonrpc": "2.0",
					"method":  "session/update",
					"params": map[string]any{
						"update": map[string]any{
							"sessionUpdate": "tool_call",
							"toolCallId":    "call-done-1",
							"title":         "Read file",
							"kind":          "read",
							"status":        "completed",
						},
					},
				})
				_ = encoder.Encode(map[string]any{
					"jsonrpc": "2.0",
					"id":      req.ID,
					"result":  map[string]any{"stopReason": "max_tokens"},
				})
				continue
			}
			if mode == "prompt_max_tokens_after_completed_tool" {
				_ = encoder.Encode(map[string]any{
					"jsonrpc": "2.0",
					"method":  "session/update",
					"params": map[string]any{
						"update": map[string]any{
							"sessionUpdate": "agent_message_chunk",
							"content":       map[string]any{"type": "text", "text": "Checking..."},
						},
					},
				})
				_ = encoder.Encode(map[string]any{
					"jsonrpc": "2.0",
					"method":  "session/update",
					"params": map[string]any{
						"update": map[string]any{
							"sessionUpdate": "tool_call",
							"toolCallId":    "call-done-2",
							"title":         "Read file",
							"kind":          "read",
							"status":        "completed",
						},
					},
				})
				_ = encoder.Encode(map[string]any{
					"jsonrpc": "2.0",
					"method":  "session/update",
					"params": map[string]any{
						"update": map[string]any{
							"sessionUpdate": "agent_message_chunk",
							"content":       map[string]any{"type": "text", "text": "Post-tool partial reply"},
						},
					},
				})
				_ = encoder.Encode(map[string]any{
					"jsonrpc": "2.0",
					"id":      req.ID,
					"result":  map[string]any{"stopReason": "max_tokens"},
				})
				continue
			}
			_ = encoder.Encode(map[string]any{
				"jsonrpc": "2.0",
				"method":  "session/update",
				"params": map[string]any{
					"update": map[string]any{
						"sessionUpdate": "agent_message_chunk",
						"content":       map[string]any{"type": "text", "text": "echo:" + promptText},
					},
				},
			})
			if mode == "multistep_usage_and_size" || mode == "multistep_usage_no_update" {
				_ = encoder.Encode(map[string]any{
					"jsonrpc": "2.0",
					"method":  "session/update",
					"params": map[string]any{
						"sessionId": "sess-byor-1",
						"update": map[string]any{
							"sessionUpdate": "tool_call",
							"toolCallId":    "call-1",
							"name":          "read_file",
							"kind":          "read",
							"status":        "completed",
							"rawInput":      map[string]any{"Path": "README.md"},
						},
					},
				})
				if mode == "multistep_usage_and_size" {
					_ = encoder.Encode(map[string]any{
						"jsonrpc": "2.0",
						"method":  "session/update",
						"params": map[string]any{
							"sessionId": "sess-byor-1",
							"update": map[string]any{
								"sessionUpdate": "usage_update",
								"used":          180000,
								"size":          1048576,
							},
						},
					})
				}
				_ = encoder.Encode(map[string]any{
					"jsonrpc": "2.0",
					"id":      req.ID,
					"result": map[string]any{
						"stopReason": "end_turn",
						"usage": map[string]any{
							"inputTokens":      200000,
							"outputTokens":     15000,
							"cachedReadTokens": 4500000,
						},
					},
				})
				continue
			}
			if mode == "model_switch_no_size" {
				_ = encoder.Encode(map[string]any{
					"jsonrpc": "2.0",
					"id":      req.ID,
					"result": map[string]any{
						"stopReason": "end_turn",
						"usage": map[string]any{
							"inputTokens":      12000,
							"outputTokens":     600,
							"cachedReadTokens": 30000,
						},
					},
				})
				continue
			}
			if mode == "model_switch_200k" {
				_ = encoder.Encode(map[string]any{
					"jsonrpc": "2.0",
					"method":  "session/update",
					"params": map[string]any{
						"sessionId": "sess-byor-1",
						"update": map[string]any{
							"sessionUpdate": "usage_update",
							"used":          0,
							"size":          200000,
						},
					},
				})
				_ = encoder.Encode(map[string]any{
					"jsonrpc": "2.0",
					"id":      req.ID,
					"result": map[string]any{
						"stopReason": "end_turn",
						"usage": map[string]any{
							"inputTokens":      100000,
							"outputTokens":     5000,
							"cachedReadTokens": 200000,
						},
					},
				})
				continue
			}
			if mode == "usage_and_size" {
				_ = encoder.Encode(map[string]any{
					"jsonrpc": "2.0",
					"method":  "session/update",
					"params": map[string]any{
						"sessionId": "sess-byor-1",
						"update": map[string]any{
							"sessionUpdate": "usage_update",
							"used":          14200,
							"size":          1048576,
						},
					},
				})
				_ = encoder.Encode(map[string]any{
					"jsonrpc": "2.0",
					"id":      req.ID,
					"result": map[string]any{
						"stopReason": "end_turn",
						"usage": map[string]any{
							"inputTokens":       1200,
							"outputTokens":      350,
							"cachedReadTokens":  12500,
							"cachedWriteTokens": 500,
							"thoughtTokens":     150,
						},
					},
				})
				continue
			}
			if mode == "replay_before_prompt" {
				_ = encoder.Encode(map[string]any{
					"jsonrpc": "2.0",
					"method":  "session/update",
					"params": map[string]any{
						"sessionId": "sess-byor-replayed",
						"update": map[string]any{
							"sessionUpdate": "agent_message_chunk",
							"content":       map[string]any{"type": "text", "text": "fresh reply"},
						},
					},
				})
				_ = encoder.Encode(map[string]any{
					"jsonrpc": "2.0",
					"id":      req.ID,
					"result": map[string]any{
						"stopReason": "end_turn",
						"usage": map[string]any{
							"inputTokens":      12000,
							"outputTokens":     600,
							"cachedReadTokens": 30000,
						},
					},
				})
				continue
			}
			if mode == "usage_reset_to_zero" {
				_ = encoder.Encode(map[string]any{
					"jsonrpc": "2.0",
					"method":  "session/update",
					"params": map[string]any{
						"sessionId": "sess-byor-1",
						"update": map[string]any{
							"sessionUpdate": "tool_call",
							"toolCallId":    "tc-reset-1",
							"name":          "read_file",
							"status":        "completed",
						},
					},
				})
				_ = encoder.Encode(map[string]any{
					"jsonrpc": "2.0",
					"method":  "session/update",
					"params": map[string]any{
						"sessionId": "sess-byor-1",
						"update": map[string]any{
							"sessionUpdate": "usage_update",
							"used":          180000,
							"size":          1048576,
						},
					},
				})
				_ = encoder.Encode(map[string]any{
					"jsonrpc": "2.0",
					"method":  "session/update",
					"params": map[string]any{
						"sessionId": "sess-byor-1",
						"update": map[string]any{
							"sessionUpdate": "usage_update",
							"used":          0,
							"size":          1048576,
						},
					},
				})
				_ = encoder.Encode(map[string]any{
					"jsonrpc": "2.0",
					"id":      req.ID,
					"result": map[string]any{
						"stopReason": "end_turn",
						"usage": map[string]any{
							"inputTokens":      200000,
							"outputTokens":     15000,
							"cachedReadTokens": 4500000,
						},
					},
				})
				continue
			}
			if mode == "prompt_input_only_usage" {
				_ = encoder.Encode(map[string]any{
					"jsonrpc": "2.0",
					"id":      req.ID,
					"result": map[string]any{
						"stopReason": "end_turn",
						"usage": map[string]any{
							"inputTokens":  150,
							"outputTokens": 0,
						},
					},
				})
				continue
			}
			if mode == "usage_update_only" {
				_ = encoder.Encode(map[string]any{
					"jsonrpc": "2.0",
					"method":  "session/update",
					"params": map[string]any{
						"sessionId": "sess-byor-1",
						"update": map[string]any{
							"sessionUpdate": "usage_update",
							"used":          8400,
							"size":          1048576,
						},
					},
				})
			}
			_ = encoder.Encode(map[string]any{
				"jsonrpc": "2.0",
				"id":      req.ID,
				"result":  map[string]any{"stopReason": "end_turn"},
			})
		}
	}
	os.Exit(0)
}

func byorHelperInvocation(t *testing.T, extraEnv map[string]string) Invocation {
	t.Helper()
	exe, err := os.Executable()
	if err != nil {
		t.Fatalf("resolve test executable: %v", err)
	}
	env := map[string]string{
		"GO_WANT_BYOR_ACP_HELPER": "1",
		"HOME":                    t.TempDir(),
	}
	for k, v := range extraEnv {
		env[k] = v
	}
	return NewInvocation(exe, []string{"-test.run=^TestBYORACPHelperProcess$", "--"}).WithEnvironment(withFakeGoRace(env))
}

func TestBYORLaunchArgsAndVersionPolicy(t *testing.T) {
	t.Parallel()
	workDir := t.TempDir()
	cases := []struct {
		kind        string
		wantArgs    []string
		goodVersion string
		oldVersion  string
	}{
		{"gemini", []string{"--acp", "--approval-mode", "default"}, "0.24.0", "0.0.9"},
		{"cursor", []string{"--sandbox", "enabled", "acp"}, "2026.12.02-5c6ebdc", "2024.11.01"},
		{"opencode", []string{"acp", "--cwd", workDir}, "2.4.3", "0.9.5"},
		{"hermes", []string{"--ignore-user-config", "--ignore-rules", "acp"}, "0.23.6", "0.9.0"},
	}
	for _, tc := range cases {
		t.Run(tc.kind, func(t *testing.T) {
			if !Supports(tc.kind) {
				t.Fatalf("native.Supports(%q) = false", tc.kind)
			}
			spec, ok := LookupBYORSpec(tc.kind)
			if !ok {
				t.Fatalf("LookupBYORSpec(%q) not found", tc.kind)
			}
			if tc.kind == "cursor" && slices.Contains(spec.FallbackPrograms, "agent") {
				t.Fatalf("cursor BYORSpec must not fall back to generic command name \"agent\"")
			}
			args, err := BYORBuildLaunchArgs(tc.kind, RunSpec{Dir: workDir})
			if err != nil {
				t.Fatalf("BYORBuildLaunchArgs: %v", err)
			}
			if !slices.Equal(args, tc.wantArgs) {
				t.Fatalf("args = %v, want %v", args, tc.wantArgs)
			}
			for _, dangerous := range []string{"--yolo", "--force", "--approve-mcps", "--dangerously-skip-permissions"} {
				if slices.Contains(args, dangerous) {
					t.Fatalf("managed launch args for %s must never include %q: %v", tc.kind, dangerous, args)
				}
			}
			if _, err := BYORBuildLaunchArgs(tc.kind, RunSpec{AgentArgs: []string{"--bad"}}); err == nil {
				t.Fatalf("expected custom agent args to be rejected for %s", tc.kind)
			}
			roReviewer := &permission.Reviewer{Mode: permission.PolicyModeReadOnlySweep}
			if _, err := BYORBuildLaunchArgs(tc.kind, RunSpec{Dir: workDir, PermissionReviewer: roReviewer}); err == nil || !strings.Contains(err.Error(), "LOOK_AROUND_RUNTIME_UNSUPPORTED") {
				t.Fatalf("expected PolicyModeReadOnlySweep rejected for %s, got %v", tc.kind, err)
			}
			if err := RequireVersion(tc.kind, tc.goodVersion); err != nil {
				t.Fatalf("RequireVersion(%q, %q) failed: %v", tc.kind, tc.goodVersion, err)
			}
			if err := RequireVersion(tc.kind, tc.oldVersion); err == nil {
				t.Fatalf("RequireVersion(%q, %q) unexpectedly succeeded", tc.kind, tc.oldVersion)
			}
		})
	}
}

func TestProbeBYORACPAuthAndCatalog(t *testing.T) {
	t.Parallel()
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	// Unauthenticated cursor returns AuthenticationRequired without faking ready.
	unauth, err := ProbeBYORACP(ctx, "cursor", byorHelperInvocation(t, map[string]string{
		"BYOR_ACP_MODE":       "auth_required",
		"BYOR_ACP_EXPECT_ARG": "acp",
	}))
	if err != nil {
		t.Fatalf("ProbeBYORACP unauth: %v", err)
	}
	if !unauth.AuthenticationRequired {
		t.Fatalf("expected AuthenticationRequired=true")
	}

	// Gemini authenticates via GEMINI_API_KEY when session/new returns -32000.
	geminiRes, err := ProbeBYORACP(ctx, "gemini", byorHelperInvocation(t, map[string]string{
		"BYOR_ACP_MODE":       "auth_required",
		"BYOR_ACP_EXPECT_ARG": "--acp",
		"GEMINI_API_KEY":      "test-key",
	}))
	if err != nil {
		t.Fatalf("ProbeBYORACP gemini api key: %v", err)
	}
	if geminiRes.AuthenticationRequired {
		t.Fatalf("expected gemini with GEMINI_API_KEY to authenticate")
	}
	if len(geminiRes.Models.Models) != 2 || geminiRes.Models.Models[0].ID != "model-pro" || !geminiRes.Models.Models[0].Default {
		t.Fatalf("unexpected gemini catalog: %+v", geminiRes.Models)
	}

	// Hermes with empty model list falls back to hermes-default after real session/new succeeds.
	hermesRes, err := ProbeBYORACP(ctx, "hermes", byorHelperInvocation(t, map[string]string{
		"BYOR_ACP_MODE":       "no_models",
		"BYOR_ACP_EXPECT_ARG": "acp",
	}))
	if err != nil {
		t.Fatalf("ProbeBYORACP hermes: %v", err)
	}
	if len(hermesRes.Models.Models) != 1 || hermesRes.Models.Models[0].ID != "hermes-default" {
		t.Fatalf("unexpected hermes fallback catalog: %+v", hermesRes.Models)
	}
}

func TestBYORACPRuntimeTurnExecution(t *testing.T) {
	t.Parallel()
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	inv := byorHelperInvocation(t, map[string]string{
		"BYOR_ACP_EXPECT_ARG": "acp",
	})
	envMap := invocationEnvMap(inv.Env)
	rt, err := Open("opencode", Profile{
		Program: inv.Program,
		Env:     envMap,
	})
	if err != nil {
		t.Fatalf("Open(opencode): %v", err)
	}
	// Verify PrepareOnly gracefully signals ineligible instead of spawning.
	if _, err := rt.Start(ctx, "", RunSpec{Dir: t.TempDir(), PrepareOnly: true}); !errors.Is(err, ErrProviderPrepareNotEligible) {
		t.Fatalf("PrepareOnly err = %v, want ErrProviderPrepareNotEligible", err)
	}

	// Drive a real ACP turn through the low-level helper directly using inv.Args.
	byor, _ := LookupBYORSpec("opencode")
	workDir := t.TempDir()
	runCtx, runCancel := context.WithCancel(ctx)
	turn := &byorACPTurn{
		spec:    byor,
		profile: Profile{Env: envMap},
		runSpec: RunSpec{Dir: workDir, Model: "model-fast"},
		runCtx:  runCtx,
		cancel:  runCancel,
		events:  make(chan Event, 32),
		outcome: make(chan Outcome, 1),
		tools:   map[byorToolCallKey]BackgroundTool{},
	}
	proc, err := startBYORACPProcess(inv, byor, workDir, turn.handleFrame, nil)
	if err != nil {
		runCancel()
		t.Fatalf("startBYORACPProcess: %v", err)
	}
	turn.proc = proc
	go turn.drive("hello opencode", []any{})

	var text strings.Builder
	for ev := range turn.events {
		if ev.Kind == EventText {
			text.WriteString(ev.Body)
		}
	}
	outcome := <-turn.outcome
	if outcome.Status != statusCompleted || !outcome.ExitConfirmed || outcome.ExitUnconfirmed {
		t.Fatalf("outcome = %+v, want completed with confirmed exit", outcome)
	}
	if outcome.SessionID != "sess-byor-1" {
		t.Fatalf("sessionID = %q, want sess-byor-1", outcome.SessionID)
	}
	if text.String() != "echo:hello opencode" || outcome.Output != "echo:hello opencode" {
		t.Fatalf("output = %q / %q, want echo:hello opencode", text.String(), outcome.Output)
	}
}

func byorFakeRuntime(t *testing.T, kind, mode string, extraEnv map[string]string, retainTemp func() (func() error, error)) Runtime {
	t.Helper()
	exe, err := os.Executable()
	if err != nil {
		t.Fatalf("resolve test executable: %v", err)
	}
	env := map[string]string{
		byorFakeEnv: mode,
		"HOME":      t.TempDir(),
	}
	for k, v := range extraEnv {
		env[k] = v
	}
	rt, err := Open(kind, Profile{
		Program:           exe,
		Env:               withFakeGoRace(env),
		RetainProcessTemp: retainTemp,
	})
	if err != nil {
		t.Fatalf("Open(%s): %v", kind, err)
	}
	return rt
}

func TestBYORACPEmitCloseRaceNoPanic(t *testing.T) {
	t.Parallel()
	for range 200 {
		runCtx, cancel := context.WithCancel(context.Background())
		turn := &byorACPTurn{
			runCtx: runCtx,
			cancel: cancel,
			events: make(chan Event, 1),
		}
		var wg sync.WaitGroup
		for range 4 {
			wg.Add(1)
			go func() {
				defer wg.Done()
				for range 64 {
					turn.emit(Event{Kind: EventText, Body: "chunk"})
				}
			}()
		}
		time.Sleep(time.Microsecond)
		turn.cancel()
		turn.closeEvents()
		wg.Wait()
	}
}

func TestBYORACPStreamingCancelRaceNoPanic(t *testing.T) {
	rng := rand.New(rand.NewSource(time.Now().UnixNano()))
	cases := []struct {
		name     string
		drain    bool
		extraEnv map[string]string
	}{
		{
			name:  "draining_with_trailing_burst",
			drain: true,
			extraEnv: map[string]string{
				"BYOR_FAKE_TRAILING_BURST": "1",
			},
		},
		{
			name:  "backpressured_undrained_with_trailing_burst",
			drain: false,
			extraEnv: map[string]string{
				"BYOR_FAKE_TRAILING_BURST": "1",
			},
		},
		{
			name:  "signal_termination_while_flooding",
			drain: true,
			extraEnv: map[string]string{
				"BYOR_FAKE_IGNORE_STDIN": "1",
			},
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			iterations := 3
			if tc.extraEnv["BYOR_FAKE_IGNORE_STDIN"] == "1" {
				iterations = 1
			}
			for i := range iterations {
				rt := byorFakeRuntime(t, "opencode", "stream-flood", tc.extraEnv, nil)
				ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
				run, err := rt.Start(ctx, "stream rapidly", RunSpec{Dir: t.TempDir()})
				if err != nil {
					cancel()
					t.Fatalf("iter %d Start: %v", i, err)
				}
				var drainWG sync.WaitGroup
				firstText := make(chan struct{}, 1)
				if tc.drain {
					drainWG.Add(1)
					go func() {
						defer drainWG.Done()
						for ev := range run.Events {
							if ev.Kind == EventText {
								select {
								case firstText <- struct{}{}:
								default:
								}
							}
						}
					}()
					select {
					case <-firstText:
					case <-time.After(5 * time.Second):
						cancel()
						t.Fatalf("iter %d timed out waiting for streamed text", i)
					}
					time.Sleep(time.Duration(rng.Intn(15)) * time.Millisecond)
					cancel()
					drainWG.Wait()
				} else {
					// Wait until the event channel actually buffers streamed chunks
					// without draining it, then cancel under backpressure.
					deadline := time.Now().Add(5 * time.Second)
					for len(run.Events) < 16 && time.Now().Before(deadline) {
						time.Sleep(2 * time.Millisecond)
					}
					time.Sleep(time.Duration(rng.Intn(15)) * time.Millisecond)
					cancel()
					for range run.Events {
					}
				}
				outcome, ok := <-run.Outcome
				if !ok {
					t.Fatalf("iter %d outcome channel closed without value", i)
				}
				if outcome.Status != statusAborted && outcome.Status != statusFailed {
					t.Fatalf("iter %d outcome = %+v, want aborted or failed after cancel", i, outcome)
				}
				if !outcome.ExitConfirmed || outcome.ExitUnconfirmed {
					t.Fatalf("iter %d outcome = %+v, want confirmed exit", i, outcome)
				}
			}
		})
	}
}

func TestBYORACPStartupRPCNoTurnProcRace(t *testing.T) {
	t.Parallel()
	for i := range 5 {
		rt := byorFakeRuntime(t, "opencode", "startup-rpc", nil, nil)
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		run, err := rt.Start(ctx, "startup race", RunSpec{Dir: t.TempDir()})
		if err != nil {
			cancel()
			t.Fatalf("iter %d Start: %v", i, err)
		}
		var streamed strings.Builder
		for ev := range run.Events {
			if ev.Kind == EventText {
				streamed.WriteString(ev.Body)
			}
		}
		outcome, ok := <-run.Outcome
		cancel()
		if !ok {
			t.Fatalf("iter %d outcome channel closed without value", i)
		}
		if outcome.Status != statusCompleted || !outcome.ExitConfirmed || outcome.ExitUnconfirmed {
			t.Fatalf("iter %d outcome = %+v, want completed with confirmed exit", i, outcome)
		}
		if !strings.Contains(outcome.Output, "ping=-32601;") {
			t.Fatalf("iter %d output = %q, want -32601 error response for early unknown RPC", i, outcome.Output)
		}
		if !strings.Contains(outcome.Output, `"reject-once"`) {
			t.Fatalf("iter %d output = %q, want fail-closed reject-once response for early permission request", i, outcome.Output)
		}
		if !strings.Contains(outcome.Output, `;empty={"outcome":{"outcome":"cancelled"}}`) {
			t.Fatalf("iter %d output = %q, want cancelled outcome for empty-options permission request", i, outcome.Output)
		}
		if streamed.String() != outcome.Output {
			t.Fatalf("iter %d streamed=%q outcome=%q mismatch", i, streamed.String(), outcome.Output)
		}
	}
}

func TestBYORACPStopWaitsForConnClosed(t *testing.T) {
	t.Parallel()
	exe, err := os.Executable()
	if err != nil {
		t.Fatalf("resolve test executable: %v", err)
	}
	inv := NewInvocation(exe, nil).WithEnvironment(withFakeGoRace(map[string]string{
		byorFakeEnv:                "stream-flood",
		"BYOR_FAKE_TRAILING_BURST": "1",
		"HOME":                     t.TempDir(),
	}))
	byor, _ := LookupBYORSpec("opencode")
	var handled atomic.Int64
	proc, err := startBYORACPProcess(inv, byor, t.TempDir(), func(_ *acpConn, frame acpFrame) {
		if frame.Method == "session/update" {
			handled.Add(1)
		}
	}, nil)
	if err != nil {
		t.Fatalf("startBYORACPProcess: %v", err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if _, err := acpInitialize(ctx, proc.conn); err != nil {
		proc.stop()
		t.Fatalf("acpInitialize: %v", err)
	}
	if _, err := proc.conn.call(ctx, "session/new", map[string]any{"cwd": t.TempDir(), "mcpServers": []any{}}); err != nil {
		proc.stop()
		t.Fatalf("session/new: %v", err)
	}
	// Fire prompt without waiting for reply so stream-flood starts emitting frames.
	if _, _, err := proc.conn.sendRequest(ctx, "session/prompt", map[string]any{
		"sessionId": "sess-stream-1",
		"prompt":    []any{map[string]any{"type": "text", "text": "go"}},
	}); err != nil {
		proc.stop()
		t.Fatalf("sendRequest: %v", err)
	}
	deadline := time.Now().Add(10 * time.Second)
	for handled.Load() == 0 && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}
	if handled.Load() == 0 {
		proc.stop()
		t.Fatal("timed out waiting for streamed updates")
	}
	confirmed := proc.stop()
	if !confirmed {
		t.Fatal("proc.stop() = false, want confirmed exit")
	}
	if !acpDone(proc.conn.closed) {
		t.Fatal("proc.conn.closed was still open after proc.stop() returned")
	}
}

func TestBYORACPStopUnconfirmedPreservesOwnershipAndTemp(t *testing.T) {
	var (
		capturedMu  sync.Mutex
		capturedCmd *exec.Cmd
		checkCalls  atomic.Int32
	)
	check := func(cmd *exec.Cmd, _ time.Duration) bool {
		checkCalls.Add(1)
		capturedMu.Lock()
		capturedCmd = cmd
		capturedMu.Unlock()
		return false
	}
	byorTreeCheck.Store(&check)
	t.Cleanup(func() {
		byorTreeCheck.Store(nil)
		capturedMu.Lock()
		cmd := capturedCmd
		capturedMu.Unlock()
		if cmd != nil {
			process.Release(cmd)
		}
	})

	tempDir := filepath.Join(t.TempDir(), "byor-retained")
	if err := os.MkdirAll(tempDir, 0o700); err != nil {
		t.Fatal(err)
	}
	var releaseCalled atomic.Bool
	rt := byorFakeRuntime(t, "opencode", "quick-turn", nil, func() (func() error, error) {
		return func() error {
			releaseCalled.Store(true)
			return os.RemoveAll(tempDir)
		}, nil
	})
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	run, err := rt.Start(ctx, "hello", RunSpec{Dir: t.TempDir()})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	for range run.Events {
	}
	outcome := <-run.Outcome
	if outcome.Status != statusCompleted {
		t.Fatalf("outcome = %+v, want completed", outcome)
	}
	if !outcome.ExitUnconfirmed || outcome.ExitConfirmed {
		t.Fatalf("outcome = %+v, want ExitUnconfirmed=true ExitConfirmed=false", outcome)
	}
	if checkCalls.Load() < 2 {
		t.Fatalf("byorTreeCheck called %d times, want >= 2 (initial probe + post-SIGKILL wait)", checkCalls.Load())
	}
	if releaseCalled.Load() {
		t.Fatal("RetainProcessTemp release ran despite unconfirmed process-tree exit")
	}
	if _, err := os.Stat(tempDir); err != nil {
		t.Fatalf("retained temp dir removed prematurely: %v", err)
	}
	capturedMu.Lock()
	cmd := capturedCmd
	capturedMu.Unlock()
	if cmd == nil {
		t.Fatal("expected byorTreeCheck to receive process cmd")
	}
	// process.WaitEmpty returns false when ownership has already been released,
	// so returning true here proves process.Release was NOT called prematurely.
	if !process.WaitEmpty(cmd, time.Second) {
		t.Fatal("process ownership was released prematurely before tree cleanup was confirmed")
	}
}

func TestBYORACPErrorAttributionAndPublicMessage(t *testing.T) {
	t.Parallel()
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()

	for _, tc := range []struct {
		kind      string
		expectArg string
		wantLabel string
	}{
		{kind: "cursor", expectArg: "acp", wantLabel: "Cursor CLI"},
		{kind: "hermes", expectArg: "acp", wantLabel: "Hermes"},
		{kind: "opencode", expectArg: "acp", wantLabel: "OpenCode"},
		{kind: "gemini", expectArg: "--acp", wantLabel: "Gemini CLI"},
	} {
		t.Run(tc.kind, func(t *testing.T) {
			// 1. JSON-RPC -32603 error attributes the actual BYOR runtime, never Antigravity.
			_, err := ProbeBYORACP(ctx, tc.kind, byorHelperInvocation(t, map[string]string{
				"BYOR_ACP_MODE":       "internal_error",
				"BYOR_ACP_EXPECT_ARG": tc.expectArg,
			}))
			if err == nil {
				t.Fatal("expected JSON-RPC error, got nil")
			}
			wantRPC := tc.wantLabel + " ACP error -32603: Internal error"
			if err.Error() != wantRPC {
				t.Fatalf("RPC error = %q, want %q", err.Error(), wantRPC)
			}
			if strings.Contains(err.Error(), "Antigravity") {
				t.Fatalf("BYOR RPC error leaked Antigravity label: %q", err.Error())
			}
			if got := acpPublicErrorMessage("fallback", err); got != "fallback" {
				t.Fatalf("acpPublicErrorMessage(internal_error) = %q, want fallback", got)
			}

			// 2. Closed stream error attributes the actual BYOR runtime while still
			// matching errors.Is(err, errACPClosed).
			_, closeErr := ProbeBYORACP(ctx, tc.kind, byorHelperInvocation(t, map[string]string{
				"BYOR_ACP_MODE":       "stream_closed",
				"BYOR_ACP_EXPECT_ARG": tc.expectArg,
			}))
			if closeErr == nil {
				t.Fatal("expected stream closed error, got nil")
			}
			wantClosed := tc.wantLabel + " ACP stream closed"
			if closeErr.Error() != wantClosed {
				t.Fatalf("closed error = %q, want %q", closeErr.Error(), wantClosed)
			}
			if !errors.Is(closeErr, errACPClosed) {
				t.Fatalf("errors.Is(%q, errACPClosed) = false, want true", closeErr)
			}
			if strings.Contains(closeErr.Error(), "Antigravity") {
				t.Fatalf("BYOR closed error leaked Antigravity label: %q", closeErr.Error())
			}

			// 3. Unsupported ACP protocol version attributes the actual BYOR runtime.
			_, protoErr := ProbeBYORACP(ctx, tc.kind, byorHelperInvocation(t, map[string]string{
				"BYOR_ACP_MODE":       "bad_protocol_version",
				"BYOR_ACP_EXPECT_ARG": tc.expectArg,
			}))
			if protoErr == nil {
				t.Fatal("expected protocol version error, got nil")
			}
			wantProto := tc.wantLabel + " ACP protocol version is unsupported"
			if protoErr.Error() != wantProto {
				t.Fatalf("protocol error = %q, want %q", protoErr.Error(), wantProto)
			}
			if strings.Contains(protoErr.Error(), "Antigravity") {
				t.Fatalf("BYOR protocol error leaked Antigravity label: %q", protoErr.Error())
			}
		})
	}

	// Verify Antigravity default label and acpPublicErrorMessage stay backward compatible.
	t.Run("antigravity_and_public_error_sanitization", func(t *testing.T) {
		agyErr := &acpError{Code: -32603, Message: "Internal error"}
		if got := agyErr.Error(); got != "Antigravity ACP error -32603: Internal error" {
			t.Fatalf("default acpError.Error() = %q", got)
		}
		if got := acpPublicErrorMessage("fallback", &acpError{Code: -32603, Message: "permission denied"}); got != "Antigravity could not access its local runtime files" {
			t.Fatalf("antigravity permission public message = %q", got)
		}
		if got := acpPublicErrorMessage("fallback", &acpError{Code: -32603, Message: "permission denied", label: "Cursor CLI"}); got != "Cursor CLI could not access its local runtime files" {
			t.Fatalf("cursor permission public message = %q", got)
		}
		if got := acpPublicErrorMessage("fallback", &acpError{Code: acpInvalidParams, Message: "Unknown model ID: x", label: "Cursor CLI"}); strings.Contains(got, "Antigravity") || strings.Contains(got, "-32602") || !strings.Contains(got, "Cursor CLI") {
			t.Fatalf("cursor invalid model public message = %q", got)
		}
		if got := acpPublicErrorMessage("fallback", &acpError{Code: acpInvalidParams, Message: "Unknown model ID: x"}); !strings.Contains(got, "Antigravity") || strings.Contains(got, "-32602") {
			t.Fatalf("antigravity invalid model public message = %q", got)
		}
	})
}

func TestBYORACPMaxTokensTruncation(t *testing.T) {
	t.Parallel()
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	runMode := func(mode string) ([]Event, Outcome) {
		inv := byorHelperInvocation(t, map[string]string{
			"BYOR_ACP_EXPECT_ARG": "acp",
			"BYOR_ACP_MODE":       mode,
		})
		byor, _ := LookupBYORSpec("opencode")
		workDir := t.TempDir()
		runCtx, runCancel := context.WithCancel(ctx)
		turn := &byorACPTurn{
			spec:     byor,
			profile:  Profile{Env: invocationEnvMap(inv.Env)},
			runSpec:  RunSpec{Dir: workDir, Model: "model-fast"},
			runCtx:   runCtx,
			cancel:   runCancel,
			events:   make(chan Event, 32),
			outcome:  make(chan Outcome, 1),
			tools:    map[byorToolCallKey]BackgroundTool{},
			requests: newModelRequestClock(GranularityDelta),
		}
		proc, err := startBYORACPProcess(inv, byor, workDir, turn.handleFrame, nil)
		if err != nil {
			runCancel()
			t.Fatalf("startBYORACPProcess(%s): %v", mode, err)
		}
		turn.proc = proc
		go turn.drive("write a long guide", []any{})
		var events []Event
		for ev := range turn.events {
			events = append(events, ev)
		}
		return events, <-turn.outcome
	}

	t.Run("preserves visible output and emits TruncatedReasonMaxTokens", func(t *testing.T) {
		events, outcome := runMode("prompt_max_tokens")
		if outcome.Status != statusCompleted {
			t.Fatalf("outcome = %+v, want completed", outcome)
		}
		if outcome.Output != "partial acp reply" {
			t.Fatalf("output = %q, want partial acp reply", outcome.Output)
		}
		var sawTruncated bool
		for _, ev := range events {
			if ev.Kind == EventModelResponse && ev.Response != nil && ev.Response.TruncatedReason == TruncatedReasonMaxTokens {
				sawTruncated = true
			}
		}
		if !sawTruncated {
			t.Fatalf("expected EventModelResponse with TruncatedReasonMaxTokens, got events=%+v", events)
		}
	})

	t.Run("empty max_tokens output fails closed", func(t *testing.T) {
		_, outcome := runMode("prompt_max_tokens_empty")
		if outcome.Status != statusFailed {
			t.Fatalf("outcome = %+v, want failed on empty max_tokens response", outcome)
		}
		if outcome.Output != "" {
			t.Fatalf("output = %q, want empty", outcome.Output)
		}
	})

	t.Run("open tool call with pre-tool prose fails closed on max_tokens", func(t *testing.T) {
		events, outcome := runMode("prompt_max_tokens_open_tool")
		if outcome.Status != statusFailed || outcome.Output != "" {
			t.Fatalf("outcome = %+v, want failed with empty output on open tool call", outcome)
		}
		for _, ev := range events {
			if ev.Kind == EventModelResponse && ev.Response != nil && ev.Response.TruncatedReason != "" {
				t.Fatalf("unexpected TruncatedReason=%q with open tool call", ev.Response.TruncatedReason)
			}
		}
	})

	t.Run("completed tool without post-tool prose fails closed on max_tokens", func(t *testing.T) {
		events, outcome := runMode("prompt_max_tokens_no_post_tool_prose")
		if outcome.Status != statusFailed || outcome.Output != "" {
			t.Fatalf("outcome = %+v, want failed with empty output when no post-tool prose exists", outcome)
		}
		for _, ev := range events {
			if ev.Kind == EventModelResponse && ev.Response != nil && ev.Response.TruncatedReason != "" {
				t.Fatalf("unexpected TruncatedReason=%q with only pre-tool prose", ev.Response.TruncatedReason)
			}
		}
	})

	t.Run("completed tool followed by post-tool prose preserves output and emits TruncatedReasonMaxTokens", func(t *testing.T) {
		events, outcome := runMode("prompt_max_tokens_after_completed_tool")
		if outcome.Status != statusCompleted || outcome.Output != "Post-tool partial reply" {
			t.Fatalf("outcome = %+v, want completed with post-tool prose", outcome)
		}
		var sawTruncated bool
		for _, ev := range events {
			if ev.Kind == EventModelResponse && ev.Response != nil && ev.Response.TruncatedReason == TruncatedReasonMaxTokens {
				sawTruncated = true
			}
		}
		if !sawTruncated {
			t.Fatalf("expected TruncatedReasonMaxTokens after completed tool + post-tool prose")
		}
	})
}

func TestAntigravityMaxTokensRequiresPostToolProseAndZeroOpenTools(t *testing.T) {
	t.Parallel()
	newTurn := func() *antigravityTurn {
		ctx, cancel := context.WithCancel(t.Context())
		t.Cleanup(cancel)
		return &antigravityTurn{
			runCtx:   ctx,
			cancel:   cancel,
			events:   make(chan Event, 16),
			tools:    map[string]BackgroundTool{},
			requests: newModelRequestClock(GranularityDelta),
		}
	}

	// 1. Pre-tool prose + open tool -> fails closed (no TruncatedReasonMaxTokens).
	openToolTurn := newTurn()
	openToolTurn.output.WriteString("Checking...")
	openToolTurn.postToolOutput.WriteString("Checking...")
	openToolTurn.tools["call-1"] = BackgroundTool{CallID: "call-1", ToolName: "read"}
	if openToolTurn.canPreserveMaxTokensLocked() {
		t.Fatal("allowed max_tokens preservation while a tool call remained open")
	}
	openToolTurn.recordPromptUsage("gemini-pro", json.RawMessage(`{"stopReason":"max_tokens","usage":{"inputTokens":100,"outputTokens":4096}}`), map[string]TokenCount{}, map[string]TokenCount{}, "", "", nil)
	for len(openToolTurn.events) > 0 {
		ev := <-openToolTurn.events
		if ev.Kind == EventModelResponse && ev.Response != nil && ev.Response.TruncatedReason != "" {
			t.Fatalf("emitted TruncatedReason=%q while tool call remained open", ev.Response.TruncatedReason)
		}
	}

	// 2. Pre-tool prose only (postToolOutput cleared on tool completion) -> fails closed.
	noPostProseTurn := newTurn()
	noPostProseTurn.output.WriteString("Checking...")
	if noPostProseTurn.canPreserveMaxTokensLocked() {
		t.Fatal("allowed max_tokens preservation without post-tool prose")
	}

	// 3. Unclosed <tool_call> in post-tool text -> fails closed.
	unsafeTurn := newTurn()
	unsafeTurn.postToolOutput.WriteString(`Partial <tool_call>{"name":"bash"`)
	if unsafeTurn.canPreserveMaxTokensLocked() {
		t.Fatal("allowed max_tokens preservation with unclosed tool_call markup")
	}

	// 4. Zero open tools + safe post-tool prose -> preserves and emits TruncatedReasonMaxTokens.
	cleanTurn := newTurn()
	cleanTurn.output.WriteString("Post-tool partial answer")
	cleanTurn.postToolOutput.WriteString("Post-tool partial answer")
	if !cleanTurn.canPreserveMaxTokensLocked() {
		t.Fatal("rejected safe post-tool prose with zero open tools")
	}
	cleanTurn.recordPromptUsage("gemini-pro", json.RawMessage(`{"stopReason":"max_tokens","usage":{"inputTokens":100,"outputTokens":4096}}`), map[string]TokenCount{}, map[string]TokenCount{}, "", "", nil)
	var sawTruncated bool
	for len(cleanTurn.events) > 0 {
		ev := <-cleanTurn.events
		if ev.Kind == EventModelResponse && ev.Response != nil && ev.Response.TruncatedReason == TruncatedReasonMaxTokens {
			sawTruncated = true
		}
	}
	if !sawTruncated {
		t.Fatal("expected TruncatedReasonMaxTokens for safe post-tool prose")
	}
}
