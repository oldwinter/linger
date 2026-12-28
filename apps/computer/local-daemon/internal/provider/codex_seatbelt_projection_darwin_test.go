//go:build darwin

package provider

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

	"github.com/pelletier/go-toml/v2"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process/sandbox"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
	localworkspace "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
)

func resolveCodex0179Binary(t *testing.T) string {
	t.Helper()
	candidates := make([]string, 0, 2)
	if path, err := exec.LookPath("codex"); err == nil {
		candidates = append(candidates, path)
	}
	if home, err := os.UserHomeDir(); err == nil && home != "" {
		candidates = append(candidates, filepath.Join(home, ".codex", "packages", "standalone", "current", "bin", "codex"))
	}
	for _, candidate := range candidates {
		if _, err := os.Stat(candidate); err != nil {
			continue
		}
		out, err := exec.Command(candidate, "--version").Output()
		if err == nil && strings.Contains(string(out), "0.179.0") {
			return candidate
		}
	}
	return ""
}

func TestCodexProjectedRuntimeHomeEnforcedUnderDarwinSeatbelt(t *testing.T) {
	if caps := sandbox.Probe(); !caps.Available || caps.Backend != sandbox.BackendSeatbelt {
		t.Skipf("macOS Seatbelt unavailable: %s", caps.DegradedReason)
	}

	root := t.TempDir()
	hostHome := filepath.Join(root, "host-home")
	sharedCodex := filepath.Join(hostHome, ".codex")
	runtimeHome := filepath.Join(root, "runtime-home")
	workDir := filepath.Join(root, "workspace")
	opTemp := filepath.Join(root, "op-temp")
	stateDir := filepath.Join(root, "state")
	teamhubBin := filepath.Join(root, "store", "teamhub-cli")
	webAccessConfig := filepath.Join(stateDir, "runtime", "web-access.json")

	for _, dir := range []string{sharedCodex, runtimeHome, workDir, opTemp, teamhubBin, filepath.Dir(webAccessConfig)} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}

	hostCatalog := filepath.Join(sharedCodex, "magpie-models.json")
	hostAuth := filepath.Join(sharedCodex, "auth.json")
	if err := os.WriteFile(hostCatalog, []byte(`{"models":[{"slug":"gpt-5.4"}]}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(hostAuth, []byte(`{"auth_mode":"apikey","OPENAI_API_KEY":"sk-synthetic-seatbelt"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	sourceConfig := fmt.Sprintf("model = \"gpt-5.4\"\nmodel_catalog_json = %q\n", hostCatalog)
	if err := os.WriteFile(filepath.Join(sharedCodex, "config.toml"), []byte(sourceConfig), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(webAccessConfig, []byte(`{"mode":"enabled"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	teamhubPath := filepath.Join(teamhubBin, "teamhub")
	if err := os.WriteFile(teamhubPath, []byte("#!/bin/sh\necho TEAMHUB_OK\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	// Seed a legacy symlink to verify PrepareCodexHome replaces it with a confined copy.
	if err := os.Symlink(hostAuth, filepath.Join(runtimeHome, "auth.json")); err != nil {
		t.Fatal(err)
	}

	if _, err := localworkspace.PrepareCodexHome(runtimeHome, localworkspace.CodexHomeOptions{
		SharedHome: sharedCodex,
		UserHome:   hostHome,
	}, nil); err != nil {
		t.Fatalf("PrepareCodexHome: %v", err)
	}

	var projectedCfg struct {
		ModelCatalogJSON string `toml:"model_catalog_json"`
	}
	rawCfg, err := os.ReadFile(filepath.Join(runtimeHome, "config.toml"))
	if err != nil {
		t.Fatal(err)
	}
	if err := toml.Unmarshal(rawCfg, &projectedCfg); err != nil {
		t.Fatal(err)
	}
	if projectedCfg.ModelCatalogJSON == "" || projectedCfg.ModelCatalogJSON == hostCatalog {
		t.Fatalf("projected model_catalog_json = %q, want path inside runtime home", projectedCfg.ModelCatalogJSON)
	}

	spec := OperationSpec{
		OperationKind:    "run.start",
		Provider:         "codex",
		WorkingDirectory: workDir,
		TeamHubCLIBin:    teamhubBin,
		Environment: map[string]string{
			"HOME":                     hostHome,
			"LINGER_WEB_ACCESS_CONFIG": webAccessConfig,
		},
	}
	policy, opts, err := buildOperationSandboxPolicy(spec, false, hostHome, runtimeHome, opTemp, "", stateDir, "", nil)
	if err != nil {
		t.Fatalf("buildOperationSandboxPolicy: %v", err)
	}
	if policy == nil {
		t.Fatal("expected non-nil sandbox policy")
	}

	script := strings.Join([]string{
		"set -eu",
		`cat "$PROJECTED_CATALOG" >/dev/null`,
		`cat "$PROJECTED_AUTH" >/dev/null`,
		`cat "$WEB_ACCESS_CONFIG" >/dev/null`,
		`out=$("$TEAMHUB_BIN/teamhub")`,
		`[ "$out" = "TEAMHUB_OK" ]`,
		`if cat "$HOST_CATALOG" >/dev/null 2>&1; then echo "HOST_CATALOG_LEAKED"; exit 11; fi`,
		`if cat "$HOST_AUTH" >/dev/null 2>&1; then echo "HOST_AUTH_LEAKED"; exit 12; fi`,
		`if printf 'tamper' > "$PROJECTED_CATALOG" 2>/dev/null; then echo "CATALOG_WRITABLE"; exit 13; fi`,
		`if printf 'tamper' > "$PROJECTED_CONFIG" 2>/dev/null; then echo "CONFIG_WRITABLE"; exit 14; fi`,
	}, "\n")
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "/bin/sh", "-c", script)
	cmd.Dir = workDir
	cmd.Env = []string{
		"PATH=/usr/bin:/bin",
		"HOME=" + hostHome,
		"PROJECTED_CATALOG=" + projectedCfg.ModelCatalogJSON,
		"PROJECTED_AUTH=" + filepath.Join(runtimeHome, "auth.json"),
		"PROJECTED_CONFIG=" + filepath.Join(runtimeHome, "config.toml"),
		"WEB_ACCESS_CONFIG=" + webAccessConfig,
		"TEAMHUB_BIN=" + teamhubBin,
		"HOST_CATALOG=" + hostCatalog,
		"HOST_AUTH=" + hostAuth,
	}
	applied, err := sandbox.Apply(cmd, *policy, opts)
	if err != nil {
		t.Fatalf("sandbox.Apply: %v", err)
	}
	if !applied.Enforced || applied.Backend != sandbox.BackendSeatbelt {
		t.Fatalf("sandbox.Apply = %+v, want enforced Seatbelt", applied)
	}
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("Seatbelt probe failed: %v\noutput:\n%s", err, out)
	}
}

type codexSeatbeltStub struct {
	mu           sync.Mutex
	expectedAuth string
	command      string
	authHeaders  []string
}

func (s *codexSeatbeltStub) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	body, err := io.ReadAll(r.Body)
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	var req map[string]any
	if err := json.Unmarshal(body, &req); err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	authHeader := r.Header.Get("Authorization")
	s.mu.Lock()
	s.authHeaders = append(s.authHeaders, authHeader)
	wantAuth := s.expectedAuth
	cmd := s.command
	s.mu.Unlock()
	if authHeader != wantAuth {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusUnauthorized)
		_, _ = io.WriteString(w, `{"error":{"message":"missing or wrong auth"}}`)
		return
	}

	hasOutput := false
	if input, ok := req["input"].([]any); ok {
		for _, raw := range input {
			if item, ok := raw.(map[string]any); ok && item["type"] == "function_call_output" {
				hasOutput = true
				break
			}
		}
	}

	var events []map[string]any
	if !hasOutput && cmd != "" {
		argsJSON, _ := json.Marshal(map[string]string{"cmd": cmd})
		item := map[string]any{
			"id": "fc-1", "type": "function_call", "status": "completed",
			"call_id": "call-1", "name": "exec_command", "arguments": string(argsJSON),
		}
		events = []map[string]any{
			{"type": "response.created", "response": map[string]any{"id": "resp-1", "status": "in_progress", "output": []any{}}},
			{"type": "response.output_item.added", "item": item, "output_index": 0},
			{"type": "response.function_call_arguments.done", "item_id": "fc-1", "output_index": 0, "arguments": string(argsJSON)},
			{"type": "response.output_item.done", "item": item, "output_index": 0},
			{"type": "response.completed", "response": map[string]any{
				"id": "resp-1", "object": "response", "created_at": 1, "status": "completed",
				"model": "gpt-5.4", "output": []any{item},
				"usage": map[string]any{"input_tokens": 1, "output_tokens": 1, "total_tokens": 2},
			}},
		}
	} else {
		msg := map[string]any{
			"id": "msg-2", "type": "message", "status": "completed", "role": "assistant",
			"content": []any{map[string]any{"type": "output_text", "text": "done"}},
		}
		events = []map[string]any{
			{"type": "response.created", "response": map[string]any{"id": "resp-2", "status": "in_progress", "output": []any{}}},
			{"type": "response.completed", "response": map[string]any{
				"id": "resp-2", "object": "response", "created_at": 1, "status": "completed",
				"model": "gpt-5.4", "output": []any{msg},
				"usage": map[string]any{"input_tokens": 1, "output_tokens": 1, "total_tokens": 2},
			}},
		}
	}

	var stream strings.Builder
	for _, ev := range events {
		encoded, _ := json.Marshal(ev)
		fmt.Fprintf(&stream, "event: %s\ndata: %s\n\n", ev["type"], encoded)
	}
	w.Header().Set("Content-Type", "text/event-stream")
	w.WriteHeader(http.StatusOK)
	_, _ = io.WriteString(w, stream.String())
}

func TestCodex0179NativeMemoryPolicyUnderProjectedSeatbeltE2E(t *testing.T) {
	if caps := sandbox.Probe(); !caps.Available || caps.Backend != sandbox.BackendSeatbelt {
		t.Skipf("macOS Seatbelt unavailable: %s", caps.DegradedReason)
	}
	codexBin := resolveCodex0179Binary(t)
	if codexBin == "" {
		t.Skip("official Codex 0.179.0 executable is unavailable")
	}

	stub := &codexSeatbeltStub{expectedAuth: "Bearer sk-synthetic-seatbelt-test"}
	modelServer := httptest.NewServer(stub)
	t.Cleanup(modelServer.Close)

	root := t.TempDir()
	hostHome := filepath.Join(root, "host-home")
	sharedCodex := filepath.Join(hostHome, ".codex")
	workDir := filepath.Join(root, "workspace")
	opTemp := filepath.Join(root, "op-temp")
	stateDir := filepath.Join(root, "state")
	teamhubBin := filepath.Join(root, "store", "teamhub-cli")
	webAccessConfig := filepath.Join(stateDir, "runtime", "web-access.json")
	for _, dir := range []string{sharedCodex, workDir, opTemp, teamhubBin, filepath.Dir(webAccessConfig)} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}

	hostCatalog := filepath.Join(sharedCodex, "magpie-models.json")
	hostAuth := filepath.Join(sharedCodex, "auth.json")
	syntheticCatalog := `{"models":[{"slug":"gpt-5.4","display_name":"GPT-5.4","description":"Synthetic catalog fixture","supported_reasoning_levels":[{"effort":"medium","description":"medium"}],"default_reasoning_level":"medium","shell_type":"unified_exec","visibility":"list","supported_in_api":true,"priority":1,"base_instructions":"test","support_verbosity":false,"truncation_policy":{"mode":"tokens","limit":10000},"supports_parallel_tool_calls":true,"experimental_supported_tools":[]}]}`
	if err := os.WriteFile(hostCatalog, []byte(syntheticCatalog), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(hostAuth, []byte(`{"auth_mode":"apikey","OPENAI_API_KEY":"sk-synthetic-seatbelt-test"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(webAccessConfig, []byte(`{"status":"ok"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(teamhubBin, "teamhub"), []byte("#!/bin/sh\ncat \"$LINGER_WEB_ACCESS_CONFIG\"\n"), 0o700); err != nil {
		t.Fatal(err)
	}

	sourceConfig := fmt.Sprintf(`model = "gpt-5.4"
model_provider = "stub"
model_catalog_json = %q

[features]
memories = true

[model_providers.stub]
name = "stub"
base_url = "%s/v1"
wire_api = "responses"
requires_openai_auth = true
`, hostCatalog, modelServer.URL)
	if err := os.WriteFile(filepath.Join(sharedCodex, "config.toml"), []byte(sourceConfig), 0o600); err != nil {
		t.Fatal(err)
	}

	startCodexRPC := func(t *testing.T, runtimeHome string, launchArgs []string) (
		call func(id int, method string, params map[string]any) map[string]any,
		notify func(method string, params map[string]any),
		events <-chan map[string]any,
		cleanup func(),
	) {
		t.Helper()
		spec := OperationSpec{
			OperationKind:    "run.start",
			Provider:         "codex",
			WorkingDirectory: workDir,
			TeamHubCLIBin:    teamhubBin,
			Environment: map[string]string{
				"HOME":                     hostHome,
				"LINGER_WEB_ACCESS_CONFIG": webAccessConfig,
			},
		}
		policy, opts, err := buildOperationSandboxPolicy(spec, false, hostHome, runtimeHome, opTemp, "", stateDir, "", nil)
		if err != nil {
			t.Fatalf("buildOperationSandboxPolicy: %v", err)
		}
		ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
		args := native.CodexAppServerArgs(launchArgs...)
		cmd := exec.CommandContext(ctx, codexBin, args...)
		cmd.Dir = workDir
		cmd.Env = []string{
			"HOME=" + hostHome,
			"CODEX_HOME=" + runtimeHome,
			"TMPDIR=" + opTemp,
			"TMP=" + opTemp,
			"TEMP=" + opTemp,
			"PATH=" + teamhubBin + ":/usr/bin:/bin",
			"LINGER_WEB_ACCESS_CONFIG=" + webAccessConfig,
		}
		applied, err := sandbox.Apply(cmd, *policy, opts)
		if err != nil {
			cancel()
			t.Fatalf("sandbox.Apply: %v", err)
		}
		if !applied.Enforced || applied.Backend != sandbox.BackendSeatbelt {
			cancel()
			t.Fatalf("sandbox.Apply = %+v, want enforced Seatbelt", applied)
		}
		stdin, err := cmd.StdinPipe()
		if err != nil {
			cancel()
			t.Fatal(err)
		}
		stdout, err := cmd.StdoutPipe()
		if err != nil {
			cancel()
			t.Fatal(err)
		}
		if err := cmd.Start(); err != nil {
			cancel()
			t.Fatalf("start codex: %v", err)
		}
		responses := make(chan map[string]any, 16)
		evCh := make(chan map[string]any, 128)
		go func() {
			scanner := bufio.NewScanner(stdout)
			scanner.Buffer(make([]byte, 0, 64*1024), 4*1024*1024)
			for scanner.Scan() {
				var msg map[string]any
				if json.Unmarshal(scanner.Bytes(), &msg) != nil {
					continue
				}
				if msg["id"] != nil {
					responses <- msg
				} else {
					evCh <- msg
				}
			}
			close(responses)
			close(evCh)
		}()
		writeMsg := func(msg map[string]any) {
			encoded, err := json.Marshal(msg)
			if err != nil {
				t.Fatal(err)
			}
			if _, err := fmt.Fprintf(stdin, "%s\n", encoded); err != nil {
				t.Fatal(err)
			}
		}
		call = func(id int, method string, params map[string]any) map[string]any {
			writeMsg(map[string]any{"jsonrpc": "2.0", "id": id, "method": method, "params": params})
			deadline := time.NewTimer(20 * time.Second)
			defer deadline.Stop()
			for {
				select {
				case resp, ok := <-responses:
					if !ok {
						t.Fatalf("codex closed before %s response", method)
					}
					if got, _ := resp["id"].(float64); int(got) == id {
						return resp
					}
				case <-deadline.C:
					t.Fatalf("timed out waiting for %s response", method)
				}
			}
		}
		notify = func(method string, params map[string]any) {
			if params == nil {
				params = map[string]any{}
			}
			writeMsg(map[string]any{"jsonrpc": "2.0", "method": method, "params": params})
		}
		cleanup = func() {
			_ = stdin.Close()
			if cmd.Process != nil {
				_ = cmd.Process.Kill()
			}
			_ = cmd.Wait()
			cancel()
		}
		return call, notify, evCh, cleanup
	}

	t.Run("unprojected host model_catalog_json triggers EPERM on config/read", func(t *testing.T) {
		rawHome := filepath.Join(root, "unprojected-home")
		if err := os.MkdirAll(rawHome, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(rawHome, "config.toml"), []byte(sourceConfig), 0o600); err != nil {
			t.Fatal(err)
		}
		call, notify, _, cleanup := startCodexRPC(t, rawHome, nil)
		defer cleanup()

		if resp := call(1, "initialize", map[string]any{"clientInfo": map[string]any{"name": "linger-repro", "version": "test"}}); resp["error"] != nil {
			t.Fatalf("initialize error: %v", resp["error"])
		}
		notify("initialized", nil)
		resp := call(2, "config/read", map[string]any{"cwd": workDir, "includeLayers": false})
		rpcErr, _ := resp["error"].(map[string]any)
		if rpcErr == nil {
			t.Fatalf("expected config/read to fail on unprojected ~/.codex catalog, got: %v", resp)
		}
		msg, _ := rpcErr["message"].(string)
		if !strings.Contains(msg, "failed to resolve feature override precedence") || !strings.Contains(msg, "Operation not permitted") {
			t.Fatalf("unexpected config/read error = %v", rpcErr)
		}
	})

	t.Run("projected runtime home passes config/read auth and teamhub under Seatbelt", func(t *testing.T) {
		projectedHome := filepath.Join(root, "projected-home")
		if err := os.MkdirAll(projectedHome, 0o700); err != nil {
			t.Fatal(err)
		}
		// Seed a legacy auth.json symlink to verify self-healing on upgrade.
		if err := os.Symlink(hostAuth, filepath.Join(projectedHome, "auth.json")); err != nil {
			t.Fatal(err)
		}
		projection, err := localworkspace.PrepareCodexHome(projectedHome, localworkspace.CodexHomeOptions{
			SharedHome: sharedCodex,
			UserHome:   hostHome,
		}, nil)
		if err != nil {
			t.Fatalf("PrepareCodexHome: %v", err)
		}

		launchArgs := append(projection.Args,
			"-c", fmt.Sprintf(`shell_environment_policy.set.PATH=%q`, teamhubBin+":/usr/bin:/bin"),
			"-c", fmt.Sprintf(`shell_environment_policy.set.LINGER_WEB_ACCESS_CONFIG=%q`, webAccessConfig),
		)
		call, notify, events, cleanup := startCodexRPC(t, projectedHome, launchArgs)
		defer cleanup()

		if resp := call(1, "initialize", map[string]any{"clientInfo": map[string]any{"name": "linger-test", "version": "test"}}); resp["error"] != nil {
			t.Fatalf("initialize error: %v", resp["error"])
		}
		notify("initialized", nil)

		configResp := call(2, "config/read", map[string]any{"cwd": workDir, "includeLayers": false})
		if configResp["error"] != nil {
			t.Fatalf("config/read failed after projection: %v", configResp["error"])
		}
		resultMap, _ := configResp["result"].(map[string]any)
		cfgMap, _ := resultMap["config"].(map[string]any)
		featuresMap, _ := cfgMap["features"].(map[string]any)
		if featuresMap["memories"] != false || featuresMap["memory_tool"] != false {
			t.Fatalf("native memory policy not disabled in config/read: %v", featuresMap)
		}

		threadResp := call(3, "thread/start", map[string]any{"cwd": workDir, "model": "gpt-5.4"})
		if threadResp["error"] != nil {
			t.Fatalf("thread/start error: %v", threadResp["error"])
		}
		threadID := threadResp["result"].(map[string]any)["thread"].(map[string]any)["id"].(string)

		stub.mu.Lock()
		stub.command = fmt.Sprintf("teamhub && ! cat %s 2>/dev/null && ! cat %s 2>/dev/null", hostCatalog, hostAuth)
		stub.mu.Unlock()

		turnResp := call(4, "turn/start", map[string]any{
			"threadId":      threadID,
			"input":         []any{map[string]any{"type": "text", "text": "verify projected home"}},
			"sandboxPolicy": map[string]any{"type": "externalSandbox", "networkAccess": "restricted"},
		})
		if turnResp["error"] != nil {
			t.Fatalf("turn/start error: %v", turnResp["error"])
		}

		var execItem map[string]any
		deadline := time.NewTimer(30 * time.Second)
		defer deadline.Stop()
	loop:
		for {
			select {
			case ev, ok := <-events:
				if !ok {
					t.Fatal("event stream closed before turn/completed")
				}
				switch ev["method"] {
				case "item/completed":
					params, _ := ev["params"].(map[string]any)
					if item, ok := params["item"].(map[string]any); ok && item["type"] == "commandExecution" {
						execItem = item
					}
				case "turn/completed":
					params, _ := ev["params"].(map[string]any)
					turn, _ := params["turn"].(map[string]any)
					if status, _ := turn["status"].(string); status != "completed" {
						t.Fatalf("turn/completed status = %q, error = %v", status, turn["error"])
					}
					break loop
				}
			case <-deadline.C:
				t.Fatal("timed out waiting for turn/completed")
			}
		}

		stub.mu.Lock()
		gotAuth := append([]string(nil), stub.authHeaders...)
		stub.mu.Unlock()
		if len(gotAuth) == 0 || gotAuth[0] != "Bearer sk-synthetic-seatbelt-test" {
			t.Fatalf("Authorization headers = %v, want Bearer sk-synthetic-seatbelt-test", gotAuth)
		}
		if execItem == nil || execItem["exitCode"] != float64(0) {
			t.Fatalf("exec_command failed: %v", execItem)
		}
		if out, _ := execItem["aggregatedOutput"].(string); !strings.Contains(out, `{"status":"ok"}`) {
			t.Fatalf("teamhub did not read web-access config: %q", out)
		}
	})
}
