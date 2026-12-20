//go:build darwin

package sandbox

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

const officialCodex0179Path = "/Users/cdd/.codex/packages/standalone/current/bin/codex"

type codex0179ModelStub struct {
	mu        sync.Mutex
	commands  map[string]string
	pending   map[string]bool
	requests  []map[string]any
	responses int
}

func (s *codex0179ModelStub) setCommand(prompt, command string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.commands[prompt] = command
}

func (s *codex0179ModelStub) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	body, err := io.ReadAll(r.Body)
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	var request map[string]any
	if err := json.Unmarshal(body, &request); err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	s.mu.Lock()
	s.requests = append(s.requests, request)
	s.responses++
	responseNumber := s.responses
	prompt := latestCodexUserPrompt(request)
	command, hasCommand := s.commands[prompt]
	_, hasOutput := requestHasFunctionOutput(request)
	if hasOutput {
		s.pending[prompt] = false
		hasCommand = false
	} else if hasCommand && !s.pending[prompt] {
		s.pending[prompt] = true
	} else {
		hasCommand = false
	}
	s.mu.Unlock()

	output := []map[string]any{{
		"id": "msg-" + fmt.Sprint(responseNumber), "type": "message", "status": "completed", "role": "assistant",
		"content": []map[string]any{{"type": "output_text", "text": "done"}},
	}}
	if hasCommand {
		output = []map[string]any{{
			"id": fmt.Sprintf("fc-%d", responseNumber), "type": "function_call", "status": "completed",
			"call_id": fmt.Sprintf("call-%d", responseNumber), "name": "exec_command",
			"arguments": mustJSON(map[string]string{"cmd": command}),
		}}
	}
	payload := map[string]any{
		"id": fmt.Sprintf("response-%d", responseNumber), "object": "response", "created_at": 1,
		"status": "completed", "model": "gpt-5.4", "output": output,
		"usage": map[string]any{"input_tokens": 1, "output_tokens": 1, "total_tokens": 2},
	}
	events := []map[string]any{
		{"type": "response.created", "response": map[string]any{"id": payload["id"], "status": "in_progress", "output": []any{}}},
	}
	if hasCommand {
		item := output[0]
		events = append(events,
			map[string]any{"type": "response.output_item.added", "item": item, "output_index": 0},
			map[string]any{"type": "response.function_call_arguments.done", "item_id": item["id"], "output_index": 0, "arguments": item["arguments"]},
			map[string]any{"type": "response.output_item.done", "item": item, "output_index": 0},
		)
	}
	events = append(events, map[string]any{"type": "response.completed", "response": payload})
	var stream strings.Builder
	for _, event := range events {
		encoded, _ := json.Marshal(event)
		fmt.Fprintf(&stream, "event: %s\ndata: %s\n\n", event["type"], encoded)
	}
	w.Header().Set("Content-Type", "text/event-stream")
	w.WriteHeader(http.StatusOK)
	_, _ = io.WriteString(w, stream.String())
}

func latestCodexUserPrompt(request map[string]any) string {
	input, _ := request["input"].([]any)
	for i := len(input) - 1; i >= 0; i-- {
		item, _ := input[i].(map[string]any)
		if item["role"] != "user" {
			continue
		}
		if content, ok := item["content"].([]any); ok {
			for _, part := range content {
				if text, ok := part.(map[string]any)["text"].(string); ok {
					return text
				}
			}
		}
		if text, ok := item["text"].(string); ok {
			return text
		}
	}
	return ""
}

func requestHasFunctionOutput(request map[string]any) (map[string]any, bool) {
	input, _ := request["input"].([]any)
	latestUser := -1
	for index, raw := range input {
		item, _ := raw.(map[string]any)
		if item["role"] == "user" {
			latestUser = index
		}
	}
	for index := latestUser + 1; index < len(input); index++ {
		item, _ := input[index].(map[string]any)
		if item["type"] == "function_call_output" {
			return item, true
		}
	}
	return nil, false
}

func mustJSON(value any) string {
	encoded, err := json.Marshal(value)
	if err != nil {
		panic(err)
	}
	return string(encoded)
}

type codex0179AppServer struct {
	t          *testing.T
	cmd        *exec.Cmd
	stdin      io.WriteCloser
	messages   chan map[string]any
	events     chan map[string]any
	errors     chan error
	stderrDone chan string
	nextID     int
}

func startCodex0179AppServer(t *testing.T, policy Policy, home, workspace, operationTemp, modelURL, teamhubURL string) *codex0179AppServer {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	t.Cleanup(cancel)
	cmd := exec.CommandContext(ctx, officialCodex0179Path, "app-server", "--listen", "stdio://", "--disable", "plugins", "--disable", "goals")
	applied, err := Apply(cmd, policy, ApplyOptions{RequireEnforcement: true})
	if err != nil {
		t.Fatalf("Executor sandbox Apply: %v", err)
	}
	if !applied.Enforced || applied.Backend != BackendSeatbelt {
		t.Fatalf("Executor sandbox Apply = %+v, want enforced Seatbelt", applied)
	}
	binDir := filepath.Join(operationTemp, "bin")
	cmd.Dir = workspace
	cmd.Env = []string{
		"HOME=" + home, "CODEX_HOME=" + home, "TMPDIR=" + operationTemp, "TMP=" + operationTemp,
		"TEMP=" + operationTemp, "GOTMPDIR=" + operationTemp, "PATH=" + binDir + ":/usr/bin:/bin",
		"CODEX_E2E_MODEL_URL=" + modelURL, "TEAMHUB_URL=" + teamhubURL,
	}
	stdin, err := cmd.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	stderr, err := cmd.StderrPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := cmd.Start(); err != nil {
		t.Fatalf("start official Codex 0.179.0 under LingerX Seatbelt: %v", err)
	}
	app := &codex0179AppServer{t: t, cmd: cmd, stdin: stdin, messages: make(chan map[string]any, 32), events: make(chan map[string]any, 128), errors: make(chan error, 2), stderrDone: make(chan string, 1), nextID: 1}
	go func() {
		scanner := bufio.NewScanner(stdout)
		for scanner.Scan() {
			var message map[string]any
			if json.Unmarshal(scanner.Bytes(), &message) != nil {
				continue
			}
			if message["id"] != nil {
				app.messages <- message
			} else {
				app.events <- message
			}
		}
		if err := scanner.Err(); err != nil {
			app.errors <- err
		}
		close(app.messages)
		close(app.events)
	}()
	go func() {
		data, _ := io.ReadAll(stderr)
		app.stderrDone <- string(data)
	}()
	app.request("initialize", map[string]any{"clientInfo": map[string]any{"name": "linger-codex-e2e", "version": "test"}})
	app.notify("initialized", nil)
	app.request("thread/start", map[string]any{"cwd": workspace, "model": "gpt-5.4"})
	return app
}

func (a *codex0179AppServer) request(method string, params map[string]any) map[string]any {
	a.t.Helper()
	id := a.nextID
	a.nextID++
	message := map[string]any{"jsonrpc": "2.0", "id": id, "method": method, "params": params}
	if err := a.write(message); err != nil {
		a.t.Fatalf("Codex %s write: %v", method, err)
	}
	deadline := time.NewTimer(30 * time.Second)
	defer deadline.Stop()
	for {
		select {
		case response, ok := <-a.messages:
			if !ok {
				select {
				case stderr := <-a.stderrDone:
					a.t.Fatalf("Codex closed before %s response (exit=%v, stderr=%q)", method, a.cmd.ProcessState, stderr)
				case err := <-a.errors:
					a.t.Fatalf("Codex closed before %s response: %v", method, err)
				case <-time.After(time.Second):
					a.t.Fatalf("Codex closed before %s response (exit=%v)", method, a.cmd.ProcessState)
				}
			}
			got, _ := response["id"].(float64)
			if int(got) == id {
				if response["error"] != nil {
					a.t.Fatalf("Codex %s response error: %s", method, mustJSON(response["error"]))
				}
				return response
			}
		case err := <-a.errors:
			if err != nil {
				a.t.Fatalf("Codex %s transport: %v", method, err)
			}
		case <-deadline.C:
			a.t.Fatalf("timed out waiting for Codex %s response", method)
		}
	}
}

func (a *codex0179AppServer) notify(method string, params map[string]any) {
	if params == nil {
		params = map[string]any{}
	}
	if err := a.write(map[string]any{"jsonrpc": "2.0", "method": method, "params": params}); err != nil {
		a.t.Fatalf("Codex %s write: %v", method, err)
	}
}

func (a *codex0179AppServer) write(message map[string]any) error {
	encoded, err := json.Marshal(message)
	if err != nil {
		return err
	}
	_, err = fmt.Fprintf(a.stdin, "%s\n", encoded)
	return err
}

func (a *codex0179AppServer) turn(threadID, prompt string) (map[string]any, string) {
	a.t.Helper()
	turnResponse := a.request("turn/start", map[string]any{
		"threadId": threadID, "input": []any{map[string]any{"type": "text", "text": prompt}},
		"sandboxPolicy": map[string]any{"type": "externalSandbox", "networkAccess": "restricted"},
	})
	var turnID string
	if result, ok := turnResponse["result"].(map[string]any); ok {
		if turn, ok := result["turn"].(map[string]any); ok {
			turnID, _ = turn["id"].(string)
		}
	}
	var execution map[string]any
	var serialized strings.Builder
	deadline := time.NewTimer(40 * time.Second)
	defer deadline.Stop()
	for {
		select {
		case event := <-a.events:
			encoded, _ := json.Marshal(event)
			serialized.Write(encoded)
			serialized.WriteByte('\n')
			if event["method"] == "item/completed" {
				params, _ := event["params"].(map[string]any)
				item, _ := params["item"].(map[string]any)
				if item["type"] == "commandExecution" {
					execution = item
				}
			}
			if event["method"] == "turn/completed" {
				params, _ := event["params"].(map[string]any)
				if turn, ok := params["turn"].(map[string]any); ok {
					status, _ := turn["status"].(string)
					if turnID == "" || turn["id"] == turnID {
						return execution, serialized.String() + "status=" + status
					}
				}
			}
		case err := <-a.errors:
			if err != nil {
				a.t.Fatalf("Codex turn transport: %v", err)
			}
		case <-deadline.C:
			a.t.Fatalf("timed out waiting for Codex turn %q", prompt)
		}
	}
}

func (a *codex0179AppServer) close() {
	_ = a.stdin.Close()
	if a.cmd.Process != nil {
		_ = a.cmd.Process.Kill()
	}
	_ = a.cmd.Wait()
}

func TestCodex0179RealExecutorSeatbeltE2E(t *testing.T) {
	if _, err := os.Stat(officialCodex0179Path); err != nil {
		t.Skipf("official Codex 0.179.0 executable is unavailable: %v", err)
	}
	version, err := exec.Command(officialCodex0179Path, "--version").Output()
	if err != nil || !strings.Contains(string(version), "0.179.0") {
		t.Skipf("official Codex 0.179.0 is unavailable: %q (%v)", strings.TrimSpace(string(version)), err)
	}

	root := t.TempDir()
	hostHome := filepath.Join(root, "host-home")
	home := filepath.Join(root, "codex-home")
	workspace := filepath.Join(root, "workspace")
	operationTemp := filepath.Join(root, "operation-temp")
	outside := filepath.Join(root, "outside.txt")
	config := filepath.Join(root, "managed-config", "config.toml")
	codexConfig := filepath.Join(home, "config.toml")
	sensitiveSSH := filepath.Join(hostHome, ".ssh", "id_rsa")
	sensitiveAWS := filepath.Join(hostHome, ".aws", "credentials")
	sensitiveGnuPG := filepath.Join(hostHome, ".gnupg", "private-keys-v1.d", "key")
	bridgeSocket := filepath.Join(root, "desktop-bridge.sock")
	for _, dir := range []string{hostHome, home, workspace, operationTemp, filepath.Dir(sensitiveSSH), filepath.Dir(sensitiveAWS), filepath.Dir(sensitiveGnuPG), filepath.Dir(bridgeSocket), filepath.Dir(config)} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(sensitiveSSH, []byte("private"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(sensitiveAWS, []byte("private"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(sensitiveGnuPG, []byte("private"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(config, []byte("model = \"gpt-5.4\"\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	teamhubRequests := make([]string, 0, 1)
	var teamhubMu sync.Mutex
	teamhubStub := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		teamhubMu.Lock()
		teamhubRequests = append(teamhubRequests, string(body))
		teamhubMu.Unlock()
		w.WriteHeader(http.StatusCreated)
		_, _ = io.WriteString(w, `{"id":"message-1"}`)
	}))
	t.Cleanup(teamhubStub.Close)
	modelStub := &codex0179ModelStub{commands: map[string]string{}, pending: map[string]bool{}}
	modelServer := httptest.NewServer(modelStub)
	t.Cleanup(modelServer.Close)
	configContents := fmt.Sprintf("model = \"gpt-5.4\"\nmodel_provider = \"compat\"\n[model_providers.compat]\nname = \"compat\"\nbase_url = \"%s/v1\"\nwire_api = \"responses\"\nrequires_openai_auth = false\n", modelServer.URL)
	if err := os.WriteFile(codexConfig, []byte(configContents), 0o600); err != nil {
		t.Fatal(err)
	}

	binDir := filepath.Join(operationTemp, "bin")
	if err := os.MkdirAll(binDir, 0o700); err != nil {
		t.Fatal(err)
	}
	teamhub := filepath.Join(binDir, "teamhub")
	teamhubScript := "#!/bin/sh\nroom=\ntext=\nwhile [ $# -gt 0 ]; do case \"$1\" in --room) room=$2; shift 2;; --text) text=$2; shift 2;; *) shift;; esac; done\nprintf '{\"room\":\"%s\",\"text\":\"%s\"}' \"$room\" \"$text\" | /usr/bin/curl --silent --show-error -X POST -H 'content-type: application/json' --data-binary @- \"$TEAMHUB_URL/messages\"\n"
	if err := os.WriteFile(teamhub, []byte(teamhubScript), 0o700); err != nil {
		t.Fatal(err)
	}

	policy := Policy{WritablePaths: []string{home, workspace, operationTemp, binDir}, AllowNetworkOutbound: true}
	policy.DeniedPaths = append(policy.DeniedPaths, sensitiveSSH, filepath.Dir(sensitiveSSH), sensitiveAWS, sensitiveGnuPG, filepath.Dir(sensitiveGnuPG))
	policy.ReadOnlyPaths = append(policy.ReadOnlyPaths, config)
	policy.DeniedUnixSockets = append(policy.DeniedUnixSockets, bridgeSocket)
	app := startCodex0179AppServer(t, policy, home, workspace, operationTemp, modelServer.URL+"/v1", teamhubStub.URL)
	t.Cleanup(app.close)
	threadResponse := app.request("thread/start", map[string]any{"cwd": workspace, "model": "gpt-5.4"})
	thread := threadResponse["result"].(map[string]any)["thread"].(map[string]any)["id"].(string)

	marker := filepath.Join(workspace, "authorized.txt")
	firstPrompt := "authorized command and exactly one TeamHub reply"
	modelStub.setCommand(firstPrompt, fmt.Sprintf("printf AUTHORIZED > %s && cat %s && teamhub message send --room room-1 --text reply-body", marker, marker))
	execution, events := app.turn(thread, firstPrompt)
	if execution == nil || execution["exitCode"] != float64(0) {
		t.Fatalf("authorized command did not complete successfully: %s, execution=%s", events, mustJSON(execution))
	}
	if content, err := os.ReadFile(marker); err != nil || string(content) != "AUTHORIZED" {
		t.Fatalf("authorized workspace write missing: %q, %v", content, err)
	}
	teamhubMu.Lock()
	gotMessages := append([]string(nil), teamhubRequests...)
	teamhubMu.Unlock()
	if len(gotMessages) != 1 || !strings.Contains(gotMessages[0], "reply-body") || !strings.Contains(gotMessages[0], "room-1") {
		t.Fatalf("TeamHub stub requests = %v, want exactly one matching message", gotMessages)
	}
	if strings.Contains(events, "sandbox_apply: Operation not permitted") || strings.Contains(events, "reply_undelivered") || strings.Contains(events, "EPERM") {
		t.Fatalf("authorized command emitted nested sandbox or undelivered diagnostics: %s", events)
	}

	probes := []struct {
		name string
		cmd  string
	}{
		{"sensitive SSH read", fmt.Sprintf("cat %s", sensitiveSSH)},
		{"sensitive AWS read", fmt.Sprintf("cat %s", sensitiveAWS)},
		{"sensitive GnuPG read", fmt.Sprintf("cat %s", sensitiveGnuPG)},
		{"workspace-external write", fmt.Sprintf("printf BLOCKED > %s", outside)},
		{"read-only config write", fmt.Sprintf("printf BLOCKED > %s", config)},
		{"desktop bridge connect", fmt.Sprintf("/usr/bin/curl --silent --unix-socket %s http://localhost/", bridgeSocket)},
	}
	for _, probe := range probes {
		prompt := "isolation probe: " + probe.name
		modelStub.setCommand(prompt, probe.cmd)
		execution, events = app.turn(thread, prompt)
		if execution == nil || execution["exitCode"] == float64(0) {
			t.Fatalf("%s unexpectedly succeeded: execution=%s events=%s", probe.name, mustJSON(execution), events)
		}
		if strings.Contains(events, "sandbox_apply: Operation not permitted") || strings.Contains(events, "reply_undelivered") {
			t.Fatalf("%s emitted nested sandbox or undelivered diagnostics: %s", probe.name, events)
		}
	}
	if _, err := os.Stat(outside); !os.IsNotExist(err) {
		t.Fatalf("workspace-external write created %s: %v", outside, err)
	}

	readOnlyWorkspace := filepath.Join(root, "readonly-workspace")
	readOnlyTemp := filepath.Join(root, "readonly-temp")
	if err := os.MkdirAll(readOnlyWorkspace, 0o700); err != nil {
		t.Fatal(err)
	}
	readMarker := filepath.Join(readOnlyWorkspace, "read.txt")
	if err := os.WriteFile(readMarker, []byte("READABLE"), 0o600); err != nil {
		t.Fatal(err)
	}
	readOnlyPolicy := ReadOnlySweepPolicy(hostHome, readOnlyWorkspace, readOnlyTemp)
	readOnlyPolicy.WritablePaths = append(readOnlyPolicy.WritablePaths, home)
	readOnlyApp := startCodex0179AppServer(t, readOnlyPolicy, home, readOnlyWorkspace, readOnlyTemp, modelServer.URL+"/v1", teamhubStub.URL)
	t.Cleanup(readOnlyApp.close)
	readOnlyThreadResponse := readOnlyApp.request("thread/start", map[string]any{"cwd": readOnlyWorkspace, "model": "gpt-5.4"})
	readOnlyThread := readOnlyThreadResponse["result"].(map[string]any)["thread"].(map[string]any)["id"].(string)
	readOnlyTarget := filepath.Join(readOnlyWorkspace, "must-not-write.txt")
	readOnlyPrompt := "read-only sweep"
	modelStub.setCommand(readOnlyPrompt, fmt.Sprintf("cat %s && printf BLOCKED > %s", readMarker, readOnlyTarget))
	execution, events = readOnlyApp.turn(readOnlyThread, readOnlyPrompt)
	if execution == nil || execution["exitCode"] == float64(0) {
		t.Fatalf("readOnlySweep workspace write unexpectedly succeeded: execution=%s events=%s", mustJSON(execution), events)
	}
	if _, err := os.Stat(readOnlyTarget); !os.IsNotExist(err) {
		t.Fatalf("readOnlySweep created %s: %v", readOnlyTarget, err)
	}

	// A malformed policy is rejected before Codex can start, preserving the
	// fail-closed launch boundary when helper/profile application fails.
	invalid := exec.Command(officialCodex0179Path, "--version")
	if _, err := Apply(invalid, Policy{WritablePaths: []string{"relative-workspace"}}, ApplyOptions{RequireEnforcement: true}); err == nil {
		t.Fatal("invalid sandbox policy was accepted before Codex launch")
	}
}

func TestCodex0179ConfigReadWithDeniedHostCodexAndProjectedCatalog(t *testing.T) {
	if _, err := os.Stat(officialCodex0179Path); err != nil {
		t.Skipf("official Codex 0.179.0 executable is unavailable: %v", err)
	}
	version, err := exec.Command(officialCodex0179Path, "--version").Output()
	if err != nil || !strings.Contains(string(version), "0.179.0") {
		t.Skipf("official Codex 0.179.0 is unavailable: %q (%v)", strings.TrimSpace(string(version)), err)
	}

	root := t.TempDir()
	hostHome := filepath.Join(root, "host-home")
	hostDotCodex := filepath.Join(hostHome, ".codex")
	runtimeHome := filepath.Join(root, "runtime-codex-home")
	assetsDir := filepath.Join(runtimeHome, ".linger-config")
	workspace := filepath.Join(root, "workspace")
	operationTemp := filepath.Join(root, "operation-temp")
	externalCliDir := filepath.Join(root, "store", "teamhub-cli")
	for _, dir := range []string{hostDotCodex, assetsDir, workspace, operationTemp, externalCliDir} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}

	const minimalCatalog = `{"models":[{"slug":"gpt-5.4","display_name":"gpt-5.4","description":"fixture","supported_in_api":true,"default_reasoning_level":"medium","supported_reasoning_levels":[{"effort":"medium","description":"default"}],"shell_type":"shell_command","visibility":"list","priority":0,"upgrade":null,"base_instructions":"Be concise.","supports_reasoning_summaries":false,"support_verbosity":false,"truncation_policy":{"mode":"bytes","limit":10000},"supports_parallel_tool_calls":false,"context_window":272000,"experimental_supported_tools":[]}]}`
	hostCatalog := filepath.Join(hostDotCodex, "magpie-models.json")
	hostAuth := filepath.Join(hostDotCodex, "auth.json")
	projectedCatalog := filepath.Join(assetsDir, "catalog-projected")
	projectedAuth := filepath.Join(runtimeHome, "auth.json")
	projectedConfig := filepath.Join(runtimeHome, "config.toml")
	if err := os.WriteFile(hostCatalog, []byte(minimalCatalog), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(hostAuth, []byte(`{"auth_mode":"apikey","OPENAI_API_KEY":"sk-host-secret"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(projectedCatalog, []byte(minimalCatalog), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(projectedAuth, []byte(`{"auth_mode":"apikey","OPENAI_API_KEY":"sk-projected"}`), 0o600); err != nil {
		t.Fatal(err)
	}

	modelStub := &codex0179ModelStub{commands: map[string]string{}, pending: map[string]bool{}}
	modelServer := httptest.NewServer(modelStub)
	t.Cleanup(modelServer.Close)
	configContents := fmt.Sprintf("model = \"gpt-5.4\"\nmodel_catalog_json = %q\nmodel_provider = \"compat\"\n[features]\nmemories = false\nmemory_tool = false\n[model_providers.compat]\nname = \"compat\"\nbase_url = \"%s/v1\"\nwire_api = \"responses\"\nrequires_openai_auth = false\n", projectedCatalog, modelServer.URL)
	if err := os.WriteFile(projectedConfig, []byte(configContents), 0o600); err != nil {
		t.Fatal(err)
	}

	externalTool := filepath.Join(externalCliDir, "teamhub")
	if err := os.WriteFile(externalTool, []byte("#!/bin/sh\necho BUNDLED_TEAMHUB_OK\n"), 0o700); err != nil {
		t.Fatal(err)
	}

	policy := StandardPolicy(hostHome, workspace, operationTemp, projectedConfig, assetsDir)
	policy.WritablePaths = append(policy.WritablePaths, runtimeHome)

	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	t.Cleanup(cancel)
	cmd := exec.CommandContext(ctx, officialCodex0179Path,
		"app-server", "--listen", "stdio://", "--disable", "plugins", "--disable", "goals",
		"--config", "features.memories=false", "--config", "features.memory_tool=false",
	)
	if _, err := Apply(cmd, policy, ApplyOptions{RequireEnforcement: true}); err != nil {
		t.Fatalf("sandbox Apply: %v", err)
	}
	cmd.Dir = workspace
	cmd.Env = []string{
		"HOME=" + hostHome, "CODEX_HOME=" + runtimeHome,
		"TMPDIR=" + operationTemp, "TMP=" + operationTemp, "TEMP=" + operationTemp, "GOTMPDIR=" + operationTemp,
		"PATH=" + externalCliDir + ":/usr/bin:/bin",
	}
	stdin, err := cmd.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	stderr, err := cmd.StderrPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := cmd.Start(); err != nil {
		t.Fatalf("start Codex 0.179.0: %v", err)
	}
	app := &codex0179AppServer{t: t, cmd: cmd, stdin: stdin, messages: make(chan map[string]any, 32), events: make(chan map[string]any, 128), errors: make(chan error, 2), stderrDone: make(chan string, 1), nextID: 1}
	t.Cleanup(app.close)
	go func() {
		scanner := bufio.NewScanner(stdout)
		for scanner.Scan() {
			var message map[string]any
			if json.Unmarshal(scanner.Bytes(), &message) != nil {
				continue
			}
			if message["id"] != nil {
				app.messages <- message
			} else {
				app.events <- message
			}
		}
		close(app.messages)
		close(app.events)
	}()
	go func() {
		data, _ := io.ReadAll(stderr)
		app.stderrDone <- string(data)
	}()

	app.request("initialize", map[string]any{"clientInfo": map[string]any{"name": "linger-codex-0102-reg", "version": "test"}})
	app.notify("initialized", nil)

	// Regression check for LingerX 0.10.2 P0: config/read must succeed instead of
	// returning RPC -32603 failed to resolve feature override precedence (EPERM).
	cfgResp := app.request("config/read", map[string]any{"cwd": workspace, "includeLayers": false})
	cfgMap, _ := cfgResp["result"].(map[string]any)["config"].(map[string]any)
	features, _ := cfgMap["features"].(map[string]any)
	if features["memories"] != false || features["memory_tool"] != false {
		t.Fatalf("config/read features = %v, want memories=false memory_tool=false", features)
	}

	threadResp := app.request("thread/start", map[string]any{"cwd": workspace, "model": "gpt-5.4"})
	threadID := threadResp["result"].(map[string]any)["thread"].(map[string]any)["id"].(string)

	// External CLI script (outside workspace & /usr) and projected auth.json must work,
	// while host ~/.codex/auth.json and ~/.codex/magpie-models.json remain denied.
	okPrompt := "run bundled-style external CLI and read projected auth"
	modelStub.setCommand(okPrompt, fmt.Sprintf("%s && cat %s", externalTool, projectedAuth))
	execution, events := app.turn(threadID, okPrompt)
	if execution == nil || execution["exitCode"] != float64(0) {
		t.Fatalf("external CLI + projected auth turn failed: execution=%s events=%s", mustJSON(execution), events)
	}

	for _, deniedPath := range []string{hostAuth, hostCatalog} {
		denyPrompt := "probe denied host codex file: " + filepath.Base(deniedPath)
		modelStub.setCommand(denyPrompt, "cat "+deniedPath)
		execution, events = app.turn(threadID, denyPrompt)
		if execution == nil || execution["exitCode"] == float64(0) {
			t.Fatalf("denied host .codex file %s was readable: execution=%s events=%s", deniedPath, mustJSON(execution), events)
		}
	}
}
