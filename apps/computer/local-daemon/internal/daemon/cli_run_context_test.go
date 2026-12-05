package daemon

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/clicredential"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/transport"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
)

type workspaceResolver struct {
	workspace string
}

func (r workspaceResolver) Resolve(_ context.Context, command protocol.Command, request json.RawMessage) (provider.OperationSpec, error) {
	var semantic struct {
		Kind string `json:"kind"`
	}
	if err := json.Unmarshal(request, &semantic); err != nil {
		return provider.OperationSpec{}, err
	}
	return provider.OperationSpec{
		OperationKind: semantic.Kind, Provider: command.RuntimeType,
		ExecutablePath: "/bin/codex", WorkingDirectory: r.workspace, Prompt: "hello",
		ResumeSessionID: "thread",
	}, nil
}

func (workspaceResolver) ValidateAgentRunner(context.Context, protocol.Command, json.RawMessage) error {
	return nil
}

// runContextProbe records the run.json bytes visible when the provider starts.
type runContextProbe struct {
	mu      sync.Mutex
	started int
	seen    []string
	path    string
}

func (p *runContextProbe) Start(context.Context, string, native.RunSpec) (*native.Run, error) {
	data, _ := os.ReadFile(p.path)
	p.mu.Lock()
	p.started++
	p.seen = append(p.seen, strings.TrimSpace(string(data)))
	p.mu.Unlock()
	messages := make(chan native.Event)
	results := make(chan native.Outcome, 1)
	close(messages)
	results <- native.Outcome{Status: "completed"}
	close(results)
	return &native.Run{Events: messages, Outcome: results}, nil
}

const cliRunTestToken = "th_agent_" + "0123456789abcdefghijklmnopqrstuvwxyzABCDEFG"
const cliRunTestRunTokenA = "th_run_eyJydW5faWQiOiJydW5fb25lIn0." + "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
const cliRunTestRunTokenB = "th_run_eyJydW5faWQiOiJydW5fdHdvIn0." + "BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB"

// seededCLICredentials stores the Agent's credential for tenant-1 and agent-1.
func seededCLICredentials(t *testing.T) *clicredential.Store {
	t.Helper()
	store, err := clicredential.Open(filepath.Join(t.TempDir(), "agent-cli-credentials"))
	if err != nil {
		t.Fatal(err)
	}
	putCLICredential(t, store, cliRunTestToken)
	return store
}

func putCLICredential(t *testing.T, store *clicredential.Store, token string) {
	t.Helper()
	profile := clicredential.Profile{URL: "https://teamhub.example", TenantID: "tenant-1", AgentID: "agent-1"}
	if _, err := store.Put("tenant-1", "agent-1", profile, token, 1); err != nil {
		t.Fatal(err)
	}
}

// startOperation sends one operation payload with the seeded credentials.
func startOperation(t *testing.T, workspace, payload string, probe *runContextProbe) string {
	t.Helper()
	return startOperationWith(t, workspace, payload, probe, seededCLICredentials(t))
}

// startOperationWith sends one operation payload and returns the terminal event type.
func startOperationWith(t *testing.T, workspace, payload string, probe *runContextProbe, store *clicredential.Store) string {
	t.Helper()
	device, err := transport.GenerateIdentity()
	if err != nil {
		t.Fatal(err)
	}
	start := protocol.Command{
		Type: protocol.CommandOperationStart, CommandID: "start", ProtocolVersion: "1.2",
		TenantID: "tenant-1", RunnerID: "computer-1", RegistrationID: "reg-1", AssignmentRevision: 1,
		AgentID: "agent-1", OperationID: fmt.Sprintf("op-%d", operationCounter.Add(1)), ConnectionEpoch: 7, RunnerRevision: 1,
		Generation: 1, ExecutionLeaseID: "lease-1", WorkspaceGrantID: "grant-1", RuntimeType: "codex",
		ExecutionContextKey: "context-1", RuntimeInstanceID: "runtime-1", ContextViewRef: testContextViewRef, Payload: json.RawMessage(payload),
	}
	stream := &fakeStream{commands: []protocol.Command{{Type: "runner.welcome", ConnectionEpoch: 7}, start}}
	daemon, err := newTestDaemon(t, Options{
		ComputerID: "computer-1", ControlPlane: fakeControlPlane{stream: stream},
		IdentityStore: fakeStore{value: device}, OperationResolver: workspaceResolver{workspace: workspace},
		CLICredentials: store,
		Executor: provider.Executor{NewBackend: func(string, native.Profile) (native.Runtime, error) {
			return probe, nil
		}},
	})
	if err != nil {
		t.Fatal(err)
	}
	daemon.daemonID = device.DaemonID
	if err := daemon.runConnection(context.Background(), device); !errors.Is(err, io.EOF) {
		t.Fatalf("runConnection() error = %v", err)
	}
	deadline := time.Now().Add(10 * time.Second)
	for {
		events := stream.snapshotEvents()
		if len(events) > 0 {
			switch last := events[len(events)-1].Type; last {
			case protocol.EventOperationCompleted, protocol.EventOperationFailed, protocol.EventOperationCancelled:
				return last
			}
		}
		if time.Now().After(deadline) {
			t.Fatal("operation did not reach a terminal event")
		}
		time.Sleep(time.Millisecond)
	}
}

var operationCounter atomic.Int64

func cliWorkspace(t *testing.T, withConfig bool) (string, *runContextProbe) {
	t.Helper()
	root := t.TempDir()
	directory := filepath.Join(root, ".teamhub", "cli")
	if withConfig {
		if err := os.MkdirAll(directory, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(directory, "config.json"), []byte(`{"version":1}`), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	return root, &runContextProbe{path: filepath.Join(directory, "run.json")}
}

func TestRunStartWritesRunContextBeforeProviderStart(t *testing.T) {
	root, probe := cliWorkspace(t, true)
	first := `{"kind":"run.start","runtime":{"type":"codex"},"input":{"type":"text","text":"hello"},"cli_run_context":{"run_id":"run_one","run_token":"` + cliRunTestRunTokenA + `","scope":{"kind":"room","id":"room-1"}}}`
	if got := startOperation(t, root, first, probe); got != protocol.EventOperationCompleted {
		t.Fatalf("terminal = %s", got)
	}
	second := `{"kind":"run.start","runtime":{"type":"codex"},"input":{"type":"text","text":"hello"},"cli_run_context":{"run_id":"run_two","run_token":"` + cliRunTestRunTokenB + `","scope":{"kind":"room","id":"room-1"}}}`
	if got := startOperation(t, root, second, probe); got != protocol.EventOperationCompleted {
		t.Fatalf("terminal = %s", got)
	}
	third := `{"kind":"run.start","runtime":{"type":"codex"},"input":{"type":"text","text":"hello"}}`
	startOperation(t, root, third, probe)
	// A Run without a scope has no run.json at all, and run.json never leaks run_token.
	want := []string{`{"run_id":"run_one"}`, `{"run_id":"run_two"}`, ""}
	if strings.Join(probe.seen, "|") != strings.Join(want, "|") {
		t.Fatalf("run.json seen at provider start = %v, want %v", probe.seen, want)
	}
}

func TestRunStartWithoutScopeWritesNoCLIFiles(t *testing.T) {
	root, probe := cliWorkspace(t, false)
	startOperation(t, root, `{"kind":"run.start","runtime":{"type":"codex"},"cli_run_context":{"run_id":"run_one"}}`, probe)
	if probe.started != 1 {
		t.Fatalf("provider starts = %d", probe.started)
	}
	if _, err := os.Stat(filepath.Join(root, ".teamhub")); !os.IsNotExist(err) {
		t.Fatalf("unexpected .teamhub: %v", err)
	}
}

func TestRunStartWithoutScopeRemovesStaleCLIFiles(t *testing.T) {
	root, probe := cliWorkspace(t, true)
	if err := os.WriteFile(probe.path, []byte(`{"run_id":"stale"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	startOperation(t, root, `{"kind":"run.start","runtime":{"type":"codex"}}`, probe)
	for _, name := range []string{"config.json", "run.json"} {
		if _, err := os.Stat(filepath.Join(root, ".teamhub", "cli", name)); !os.IsNotExist(err) {
			t.Fatalf("%s survived a Run without scope: %v", name, err)
		}
	}
}

func TestRunStartWritesIsolatedRunTokenAndNeverExposesBootstrapCredential(t *testing.T) {
	root, probe := cliWorkspace(t, false)
	store := seededCLICredentials(t)
	payload := `{"kind":"run.start","runtime":{"type":"codex"},"cli_run_context":{"run_id":"run_one","run_token":"` + cliRunTestRunTokenA + `","scope":{"kind":"task","id":"task-1"}}}`
	if got := startOperationWith(t, root, payload, probe, store); got != protocol.EventOperationCompleted {
		t.Fatalf("terminal = %s", got)
	}
	data, err := os.ReadFile(filepath.Join(root, ".teamhub", "cli", "config.json"))
	if err != nil {
		t.Fatal(err)
	}
	var config struct {
		Profiles map[string]struct {
			TokenFile string `json:"token_file"`
			Scope     struct {
				Kind string `json:"kind"`
				ID   string `json:"id"`
			} `json:"scope"`
		} `json:"profiles"`
	}
	if err := json.Unmarshal(data, &config); err != nil {
		t.Fatal(err)
	}
	profile := config.Profiles["runtime"]
	installation, err := store.Lookup("tenant-1", "agent-1")
	if err != nil {
		t.Fatal(err)
	}
	if profile.TokenFile != "token" || profile.TokenFile == installation.CredentialPath || profile.Scope.Kind != "task" || profile.Scope.ID != "task-1" {
		t.Fatalf("config profile = %+v", profile)
	}
	token, err := os.ReadFile(filepath.Join(root, ".teamhub", "cli", "token"))
	if err != nil || string(token) != cliRunTestRunTokenA+"\n" {
		t.Fatalf("workspace token content = %q, %v", token, err)
	}
	if strings.Contains(string(data), "daemon-bootstrap") || strings.Contains(string(token), cliRunTestToken) {
		t.Fatal("workspace CLI files leaked daemon bootstrap credential")
	}
}

func TestRunStartWithoutRunTokenFailsClosedBeforeProviderStart(t *testing.T) {
	root, probe := cliWorkspace(t, false)
	store := seededCLICredentials(t)
	payload := `{"kind":"run.start","runtime":{"type":"codex"},"cli_run_context":{"scope":{"kind":"room","id":"room-1"}}}`
	if got := startOperationWith(t, root, payload, probe, store); got != protocol.EventOperationFailed {
		t.Fatalf("terminal = %s, want failed", got)
	}
	if probe.started != 0 {
		t.Fatal("provider started without a short-lived Run Token")
	}
	if _, err := os.Stat(filepath.Join(root, ".teamhub", "cli", "config.json")); !os.IsNotExist(err) {
		t.Fatalf("config written without Run Token: %v", err)
	}
}

func TestRunStartExchangesBootstrapTokenWhenRunTokenOmittedAndRefreshes(t *testing.T) {
	var refreshCalls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.URL.Path != "/api/agent/v1/run-tokens/refresh" {
			http.NotFound(w, r)
			return
		}
		if r.Header.Get("Authorization") != "Bearer "+cliRunTestToken {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		call := refreshCalls.Add(1)
		tok := cliRunTestRunTokenA
		if call > 1 {
			tok = cliRunTestRunTokenB
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"token_id":     fmt.Sprintf("rtok_%d", call),
			"access_token": tok,
			"agent_id":     "agent-1",
			"tenant_id":    "tenant-1",
			"run_id":       "run_refresh_1",
			"expires_at":   time.Now().UTC().Add(15 * time.Minute).Format(time.RFC3339),
		})
	}))
	defer server.Close()

	store, err := clicredential.Open(filepath.Join(t.TempDir(), "agent-cli-credentials"))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := store.Put("tenant-1", "agent-1", clicredential.Profile{
		URL: server.URL, TenantID: "tenant-1", AgentID: "agent-1",
	}, cliRunTestToken, 1); err != nil {
		t.Fatal(err)
	}

	root, probe := cliWorkspace(t, false)
	payload := `{"kind":"run.start","runtime":{"type":"codex"},"cli_run_context":{"run_id":"run_refresh_1","scope":{"kind":"room","id":"room-1"}}}`
	if got := startOperationWith(t, root, payload, probe, store); got != protocol.EventOperationCompleted {
		t.Fatalf("terminal = %s, want completed via bootstrap exchange", got)
	}
	if refreshCalls.Load() != 1 {
		t.Fatalf("refresh calls = %d, want 1", refreshCalls.Load())
	}
	token, err := os.ReadFile(filepath.Join(root, ".teamhub", "cli", "token"))
	if err != nil || string(token) != cliRunTestRunTokenA+"\n" {
		t.Fatalf("exchanged token = %q, %v", token, err)
	}

	// Verify fetchRefreshedRunToken rejects th_run_* bearer / returns updated token cleanly.
	fresh, expiry, status, err := fetchRefreshedRunToken(context.Background(), server.Client(), clicredential.Profile{
		URL: server.URL, TenantID: "tenant-1", AgentID: "agent-1",
	}, cliRunTestToken, "run_refresh_1")
	if err != nil || status != http.StatusOK || fresh != cliRunTestRunTokenB || expiry.IsZero() {
		t.Fatalf("fetchRefreshedRunToken = %q, %v, %d, %v", fresh, expiry, status, err)
	}
}

func TestRunStartWithoutInstalledCredentialFailsBeforeProviderStart(t *testing.T) {
	root, probe := cliWorkspace(t, false)
	empty, err := clicredential.Open(filepath.Join(t.TempDir(), "agent-cli-credentials"))
	if err != nil {
		t.Fatal(err)
	}
	payload := `{"kind":"run.start","runtime":{"type":"codex"},"cli_run_context":{"run_token":"` + cliRunTestRunTokenA + `","scope":{"kind":"room","id":"room-1"}}}`
	if got := startOperationWith(t, root, payload, probe, empty); got != protocol.EventOperationFailed {
		t.Fatalf("terminal = %s", got)
	}
	if probe.started != 0 {
		t.Fatal("provider started without the TeamHub CLI credential")
	}
	if _, err := os.Stat(filepath.Join(root, ".teamhub", "cli", "config.json")); !os.IsNotExist(err) {
		t.Fatalf("config written without a credential: %v", err)
	}
}

func TestRunStartBootstrapRotationPreservesWorkspaceTokenIsolation(t *testing.T) {
	root, probe := cliWorkspace(t, false)
	store := seededCLICredentials(t)
	payloadA := `{"kind":"run.start","runtime":{"type":"codex"},"cli_run_context":{"run_id":"run_one","run_token":"` + cliRunTestRunTokenA + `","scope":{"kind":"room","id":"room-1"}}}`
	if got := startOperationWith(t, root, payloadA, probe, store); got != protocol.EventOperationCompleted {
		t.Fatalf("first terminal = %s", got)
	}
	installation, err := store.Lookup("tenant-1", "agent-1")
	if err != nil {
		t.Fatal(err)
	}
	rotated := "th_agent_" + "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789abcdefg"
	if _, err := store.Put("tenant-1", "agent-1", clicredential.Profile{URL: "https://teamhub.example", TenantID: "tenant-1", AgentID: "agent-1"}, rotated, 2); err != nil {
		t.Fatal(err)
	}
	payloadB := `{"kind":"run.start","runtime":{"type":"codex"},"cli_run_context":{"run_id":"run_two","run_token":"` + cliRunTestRunTokenB + `","scope":{"kind":"room","id":"room-1"}}}`
	if got := startOperationWith(t, root, payloadB, probe, store); got != protocol.EventOperationCompleted {
		t.Fatalf("second terminal = %s", got)
	}
	bootData, err := os.ReadFile(installation.CredentialPath)
	if err != nil || string(bootData) != rotated+"\n" {
		t.Fatalf("bootstrap file after rotation = %q, %v", bootData, err)
	}
	runTokenData, err := os.ReadFile(filepath.Join(root, ".teamhub", "cli", "token"))
	if err != nil || string(runTokenData) != cliRunTestRunTokenB+"\n" {
		t.Fatalf("workspace token after second run = %q, %v", runTokenData, err)
	}
}

func TestRunStartRejectsInvalidRunContextBeforeProviderStart(t *testing.T) {
	for name, payload := range map[string]string{
		"non-object": `{"kind":"run.start","runtime":{"type":"codex"},"cli_run_context":[1]}`,
		"oversized":  `{"kind":"run.start","runtime":{"type":"codex"},"cli_run_context":{"pad":"` + strings.Repeat("x", 16*1024) + `"}}`,
	} {
		t.Run(name, func(t *testing.T) {
			root, probe := cliWorkspace(t, true)
			if got := startOperation(t, root, payload, probe); got != protocol.EventOperationFailed {
				t.Fatalf("terminal = %s", got)
			}
			if probe.started != 0 {
				t.Fatal("provider started despite an invalid cli_run_context")
			}
			if _, err := os.Stat(probe.path); !os.IsNotExist(err) {
				t.Fatalf("run.json written: %v", err)
			}
		})
	}
}

func TestSessionResumeDoesNotTouchRunContext(t *testing.T) {
	root, probe := cliWorkspace(t, true)
	if err := os.WriteFile(probe.path, []byte(`{"run_id":"keep"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	startOperation(t, root, `{"kind":"session.resume","runtime":{"type":"codex"},"session":{"thread_id":"thread"},"cli_run_context":{"run_id":"other"}}`, probe)
	data, _ := os.ReadFile(probe.path)
	if string(data) != `{"run_id":"keep"}` {
		t.Fatalf("session.resume rewrote run.json: %s", data)
	}
}
