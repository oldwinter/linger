package daemon

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"strings"
	"sync"
	"testing"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/assignment"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/localtools"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/mcpproxy"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
)

type slimRecordingBackend struct {
	mu       sync.Mutex
	captured []native.RunSpec
}

func (b *slimRecordingBackend) Start(_ context.Context, _ string, spec native.RunSpec) (*native.Run, error) {
	b.mu.Lock()
	b.captured = append(b.captured, spec)
	b.mu.Unlock()
	messages := make(chan native.Event)
	close(messages)
	results := make(chan native.Outcome, 1)
	results <- native.Outcome{Status: "completed", Output: "ok from slim agent", SessionID: "session-slim"}
	close(results)
	return &native.Run{Events: messages, Outcome: results}, nil
}

func (b *slimRecordingBackend) Close() error { return nil }

type slimTestOperationResolver struct {
	homeDir    string
	piAgentDir string
	workDir    string
}

func (r slimTestOperationResolver) Resolve(ctx context.Context, command protocol.Command, request json.RawMessage) (provider.OperationSpec, error) {
	spec, err := fakeOperationResolver{}.Resolve(ctx, command, request)
	if err != nil {
		return provider.OperationSpec{}, err
	}
	if r.workDir != "" {
		spec.WorkingDirectory = r.workDir
	}
	spec.Environment = map[string]string{
		"HOME":                r.homeDir,
		"PI_CODING_AGENT_DIR": r.piAgentDir,
	}
	return spec, nil
}

func (slimTestOperationResolver) ValidateAgentRunner(context.Context, protocol.Command, json.RawMessage) error {
	return nil
}

func TestOperationStartSucceedsWithoutManagedBrowserTools(t *testing.T) {
	t.Parallel()
	executable, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	slimManager, err := localtools.New(localtools.Options{
		StateDirectory:  t.TempDir(),
		NodePath:        executable,
		PlaywrightEntry: "",
		CuaPath:         "",
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if closeErr := slimManager.Close(); closeErr != nil {
			t.Error(closeErr)
		}
	})

	homeDir := t.TempDir()
	piAgentDir := t.TempDir()
	for _, runtimeType := range []string{"antigravity", "codex", "claude", "pi"} {
		t.Run(runtimeType, func(t *testing.T) {
			stream := &fakeStream{}
			backend := &slimRecordingBackend{}
			d, err := newTestDaemon(t, Options{
				ComputerID:        "computer-1",
				ControlPlane:      fakeControlPlane{stream: stream},
				IdentityStore:     fakeStore{},
				OperationResolver: slimTestOperationResolver{homeDir: homeDir, piAgentDir: piAgentDir, workDir: t.TempDir()},
				LocalTools:        slimManager,
				Executor: provider.Executor{
					RuntimeHomeRoot: t.TempDir(),
					NewBackend: func(string, native.Profile) (native.Runtime, error) {
						return backend, nil
					},
				},
			})
			if err != nil {
				t.Fatal(err)
			}
			d.openMCPProxies = mcpproxy.Open
			d.operationStream = stream

			cmd := daemonOperationStart("slim-op-"+runtimeType, "agent-"+runtimeType)
			cmd.OwnerActorID = "owner-1"
			cmd.RuntimeType = runtimeType
			cmd.Payload = json.RawMessage(`{"kind":"run.start","runtime":{"type":"` + runtimeType + `"},"input":{"type":"text","text":"hello"}}`)
			if err := d.handleOperationStart(t.Context(), stream, cmd); err != nil {
				t.Fatalf("handleOperationStart(%s) returned error: %v", runtimeType, err)
			}

			awaitAcceptedOperationEvent(t, stream, cmd.OperationID, protocol.EventOperationAccepted)
			completed := awaitAcceptedOperationEvent(t, stream, cmd.OperationID, protocol.EventOperationCompleted)
			if !strings.Contains(string(completed.Payload), "ok from slim agent") {
				t.Fatalf("unexpected completed payload: %s", completed.Payload)
			}

			backend.mu.Lock()
			defer backend.mu.Unlock()
			if len(backend.captured) != 1 {
				t.Fatalf("backend received %d starts, want 1", len(backend.captured))
			}
			cfg := string(backend.captured[0].MCPServers)
			if strings.Contains(cfg, `"browser"`) || strings.Contains(cfg, `"computer"`) {
				t.Fatalf("Slim operation unexpectedly injected browser/computer MCP servers: %s", cfg)
			}
		})
	}
}

func TestOperationStartSetupFailurePreservesActionableFailureDetail(t *testing.T) {
	t.Parallel()
	for _, optIn := range []bool{true, false} {
		name := "detail_disabled"
		if optIn {
			name = "detail_enabled"
		}
		t.Run(name, func(t *testing.T) {
			stream := &fakeStream{}
			setupErr := errors.New("runtime setup failed at /Users/alice/work/config.json Authorization: Bearer sk-secret1234567890abcdefghij")
			d, err := newTestDaemon(t, Options{
				ComputerID:        "computer-1",
				ControlPlane:      fakeControlPlane{stream: stream},
				IdentityStore:     fakeStore{},
				OperationResolver: fakeOperationResolver{},
				LocalTools: localToolBinderFunc(func(context.Context, provider.OperationSpec, mcpproxy.OperationIdentity, *mcpproxy.Set) error {
					return setupErr
				}),
			})
			if err != nil {
				t.Fatal(err)
			}
			d.openMCPProxies = mcpproxy.Open
			d.operationStream = stream
			d.runtimeFailureDetail.Store(optIn)

			cmd := daemonOperationStart("setup-fail-"+name, "agent-1")
			cmd.RuntimeType = "antigravity"
			cmd.Payload = json.RawMessage(`{"kind":"run.start","runtime":{"type":"antigravity"},"input":{"type":"text","text":"hello"}}`)
			if err := d.handleOperationStart(t.Context(), stream, cmd); err != nil {
				t.Fatalf("handleOperationStart returned error: %v", err)
			}

			failed := awaitAcceptedOperationEvent(t, stream, cmd.OperationID, protocol.EventOperationFailed)
			var payload struct {
				Failure struct {
					Code        string `json:"code"`
					RuntimeType string `json:"runtime_type"`
					Detail      string `json:"detail"`
				} `json:"failure"`
			}
			if err := json.Unmarshal(failed.Payload, &payload); err != nil {
				t.Fatalf("unmarshal operation.failed payload: %v (%s)", err, failed.Payload)
			}
			if payload.Failure.Code != "execution_failed" || payload.Failure.RuntimeType != "antigravity" {
				t.Fatalf("unexpected failure classification: %+v", payload.Failure)
			}
			if !optIn {
				if payload.Failure.Detail != "" {
					t.Fatalf("failure.detail must be omitted without runtime_failure_detail opt-in, got %q", payload.Failure.Detail)
				}
				return
			}
			if !strings.Contains(payload.Failure.Detail, "runtime setup failed at ~/work/config.json") {
				t.Fatalf("failure.detail lost actionable setup reason or failed home redaction: %q", payload.Failure.Detail)
			}
			if strings.Contains(payload.Failure.Detail, "/Users/alice") || strings.Contains(payload.Failure.Detail, "sk-secret1234567890") {
				t.Fatalf("failure.detail leaked home path or secret: %q", payload.Failure.Detail)
			}
		})
	}
}

func TestHandleComputerToolLiveBrowserReturnsPackNotInstalledDetailOnSlim(t *testing.T) {
	t.Parallel()
	executable, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	slimManager, err := localtools.New(localtools.Options{
		StateDirectory:  t.TempDir(),
		NodePath:        executable,
		PlaywrightEntry: "",
		CuaPath:         "",
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = slimManager.Close() })

	stream := &fakeStream{}
	assignments := newTestAssignments(t)
	if _, err := assignments.Apply(t.Context(), assignment.Command{
		Type:               protocol.CommandAgentRunnerEnsure,
		CommandID:          "assign-slim-1",
		TenantID:           "tenant-1",
		AgentID:            "agent-1",
		RunnerID:           "computer-1",
		RegistrationID:     "reg-1",
		AssignmentRevision: 1,
		RunnerRevision:     1,
		WorkspaceGrantID:   "grant-1",
		Runtime:            json.RawMessage(`{"type":"antigravity"}`),
	}, 0); err != nil {
		t.Fatal(err)
	}

	d, err := newTestDaemon(t, Options{
		ComputerID:        "computer-1",
		ControlPlane:      fakeControlPlane{stream: stream},
		IdentityStore:     fakeStore{},
		OperationResolver: fakeOperationResolver{},
		Assignments:       assignments,
		LocalTools:        slimManager,
		Owners:            []ComputerOwner{{TenantID: "tenant-1", OwnerActorID: "owner-1"}},
	})
	if err != nil {
		t.Fatal(err)
	}

	cmd := protocol.Command{
		Type:            protocol.CommandComputerToolCall,
		CommandID:       "cmd-live-browser-slim",
		ProtocolVersion: protocol.Version,
		RunnerID:        "computer-1",
		ConnectionEpoch: 1,
		TenantID:        "tenant-1",
		OwnerActorID:    "owner-1",
		AgentID:         "agent-1",
		Payload:         json.RawMessage(`{"tool_session_id":"voice-1","server":"browser","tool_name":"browser_snapshot","arguments":{},"deadline_ms":5000}`),
	}
	if err := d.handleComputerTool(t.Context(), stream, cmd); err != nil {
		t.Fatalf("handleComputerTool returned error: %v", err)
	}

	events := stream.snapshotEvents()
	if len(events) != 1 || events[0].Type != protocol.EventComputerToolResult {
		t.Fatalf("unexpected events: %+v", events)
	}
	var envelope struct {
		Result struct {
			Status string `json:"status"`
			Detail string `json:"detail"`
		} `json:"result"`
	}
	if err := json.Unmarshal(events[0].Payload, &envelope); err != nil {
		t.Fatalf("unmarshal computer tool result: %v (%s)", err, events[0].Payload)
	}
	if envelope.Result.Status != "browser_pack_not_installed" {
		t.Fatalf("result.status = %q, want browser_pack_not_installed", envelope.Result.Status)
	}
	if !strings.Contains(envelope.Result.Detail, "Settings > Optional Capability Packs") {
		t.Fatalf("result.detail = %q, want Settings > Optional Capability Packs guidance", envelope.Result.Detail)
	}
}
