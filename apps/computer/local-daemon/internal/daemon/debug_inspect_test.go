package daemon

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/assignment"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/registration"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	localworkspace "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
)

func TestDebugInspectWarmDetachedBypassesStaleOrUnmaterializedContextView(t *testing.T) {
	runtimeRoot := filepath.Join(t.TempDir(), "runtime-homes")
	contextKey := `["meta","agent-1","room","room-1"]`

	// Seed an Antigravity transcript in the isolated RuntimeHome.
	home, err := localworkspace.RuntimeHomePath(runtimeRoot, localworkspace.RuntimeHomeIdentity{
		TenantID: "tenant-1", OwnerActorID: "owner-1", AgentID: "agent-1",
		ScopeID: contextKey, ProviderType: "antigravity",
	})
	if err != nil {
		t.Fatal(err)
	}
	logsDir := filepath.Join(localworkspace.AntigravityAppDataDir(home), "brain", "conv-upgrade-1", ".system_generated", "logs")
	if err := os.MkdirAll(logsDir, 0o700); err != nil {
		t.Fatal(err)
	}
	transcript := `{"type":"USER_INPUT","step_index":0,"created_at":"2026-12-15T03:11:56Z","content":"post-upgrade context"}` + "\n"
	if err := os.WriteFile(filepath.Join(logsDir, "transcript.jsonl"), []byte(transcript), 0o600); err != nil {
		t.Fatal(err)
	}

	// Materialize an older Context View on the Daemon (simulating pre-upgrade state).
	views, _ := readyTestContextView(t, protocol.Command{
		TenantID: "tenant-1", RunnerID: "computer-1", AgentID: "agent-1", WorkspaceGrantID: "grant-1",
		ExecutionContextKey: contextKey, RuntimeInstanceID: contextKey,
	})
	registrations := newTestRegistrations(t)
	if _, err := registrations.Apply(context.Background(), registration.Observation{
		RegistrationID: "reg-agy-1",
		Key: registration.Key{
			DaemonID: "daemon-1", TenantID: "tenant-1", OwnerActorID: "owner-1", ProviderType: "antigravity",
		},
		Status:   registration.StatusOnline,
		Revision: 1,
	}); err != nil {
		t.Fatal(err)
	}

	stream := &fakeStream{}
	d, err := newTestDaemon(t, Options{
		ComputerID:        "computer-1",
		ControlPlane:      fakeControlPlane{stream: stream},
		IdentityStore:     fakeStore{},
		ContextViews:      views,
		Registrations:     registrations,
		RuntimeHomeRoot:   runtimeRoot,
		OperationResolver: prepareOperationResolver{workingDirectory: t.TempDir()},
	})
	if err != nil {
		t.Fatal(err)
	}
	d.daemonID = "daemon-1"
	if _, err := d.assignments.Apply(context.Background(), assignment.Command{
		Type: protocol.CommandAgentRunnerEnsure, CommandID: "assign-agy", RunnerID: "computer-1",
		TenantID: "tenant-1", AgentID: "agent-1", RegistrationID: "reg-agy-1",
		AssignmentRevision: 3, RunnerRevision: 2, WorkspaceGrantID: "grant-1",
		Runtime: json.RawMessage(`{"type":"antigravity"}`),
	}, 0); err != nil {
		t.Fatal(err)
	}
	welcome := protocol.Command{
		Type: protocol.CommandRunnerWelcome, CommandID: "cmd-welcome", ProtocolVersion: "2",
		RunnerID: "computer-1", ConnectionEpoch: 1,
		ServiceFeatures: []string{serviceFeatureAntigravityHistory},
	}
	if err := d.acceptRunnerWelcome(t.Context(), t.Context(), stream, welcome, 0); err != nil {
		t.Fatal(err)
	}

	// A non-detached command with a new unmaterialized view_digest still reports context_view_conflict.
	unmaterializedDigest := strings.Repeat("d", 64)
	viewBoundCmd := protocol.Command{
		Type: protocol.CommandDebugInspect, CommandID: "cmd-view-bound", ProtocolVersion: "2",
		TenantID: "tenant-1", RunnerID: "computer-1", AgentID: "agent-1",
		RegistrationID: "reg-agy-1", AssignmentRevision: 3, ConnectionEpoch: 1, RunnerRevision: 2,
		WorkspaceGrantID: "grant-1", ExecutionContextKey: contextKey, RuntimeInstanceID: contextKey,
		ViewDigest: unmaterializedDigest,
		Payload:    json.RawMessage(`{"request":{"kind":"history","runtime":{"type":"antigravity"},"session":{"threadId":"conv-upgrade-1"},"limit":10}}`),
	}
	conflictStream := &fakeStream{}
	if err := d.handleDebugInspect(context.Background(), conflictStream, viewBoundCmd); err != nil {
		t.Fatal(err)
	}
	if got := string(conflictStream.snapshotEvents()[0].Payload); !strings.Contains(got, `"reason":"context_view_conflict"`) {
		t.Fatalf("non-detached stale view_digest payload = %s, want context_view_conflict", got)
	}

	// Warm detached command (exact Runner identity, no view_digest) reads transcript
	// cleanly even while d.contextViews holds an older digest.
	warmDetachedCmd := protocol.Command{
		Type: protocol.CommandDebugInspect, CommandID: "cmd-warm-detached", ProtocolVersion: "2",
		TenantID: "tenant-1", RunnerID: "computer-1", AgentID: "agent-1",
		RegistrationID: "reg-agy-1", AssignmentRevision: 3, ConnectionEpoch: 1, RunnerRevision: 2,
		WorkspaceGrantID: "grant-1", ExecutionContextKey: contextKey, RuntimeInstanceID: contextKey,
		Payload: json.RawMessage(`{"detached_history":true,"request":{"kind":"history","runtime":{"type":"antigravity"},"session":{"threadId":"conv-upgrade-1"},"limit":10}}`),
	}
	warmStream := &fakeStream{}
	if err := d.handleDebugInspect(context.Background(), warmStream, warmDetachedCmd); err != nil {
		t.Fatal(err)
	}
	events := warmStream.snapshotEvents()
	if len(events) != 1 || events[0].ViewDigest != "" {
		t.Fatalf("warm detached events = %+v", events)
	}
	var resp struct {
		Status  string `json:"status"`
		Source  string `json:"source"`
		Records []struct {
			NativeRecord map[string]any `json:"native_record"`
		} `json:"records"`
	}
	if err := json.Unmarshal(events[0].Payload, &resp); err != nil {
		t.Fatal(err)
	}
	if resp.Status != "available" || resp.Source != "antigravity_transcript" || len(resp.Records) != 1 || resp.Records[0].NativeRecord["content"] != "post-upgrade context" {
		t.Fatalf("warm detached response = %s", events[0].Payload)
	}

	// Same warm detached read also succeeds when the Context has never been
	// materialized in d.contextViews at all (e.g., fresh maintenance activation).
	freshContextKey := `["meta","agent-1","room","room-unmaterialized"]`
	freshHome, err := localworkspace.RuntimeHomePath(runtimeRoot, localworkspace.RuntimeHomeIdentity{
		TenantID: "tenant-1", OwnerActorID: "owner-1", AgentID: "agent-1",
		ScopeID: freshContextKey, ProviderType: "antigravity",
	})
	if err != nil {
		t.Fatal(err)
	}
	freshLogsDir := filepath.Join(localworkspace.AntigravityAppDataDir(freshHome), "brain", "conv-fresh-1", ".system_generated", "logs")
	if err := os.MkdirAll(freshLogsDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(freshLogsDir, "transcript.jsonl"), []byte(transcript), 0o600); err != nil {
		t.Fatal(err)
	}
	freshCmd := warmDetachedCmd
	freshCmd.CommandID = "cmd-fresh-unmaterialized"
	freshCmd.ExecutionContextKey = freshContextKey
	freshCmd.RuntimeInstanceID = freshContextKey
	freshCmd.Payload = json.RawMessage(`{"detached_history":true,"request":{"kind":"history","runtime":{"type":"antigravity"},"session":{"threadId":"conv-fresh-1"},"limit":10}}`)
	freshStream := &fakeStream{}
	if err := d.handleDebugInspect(context.Background(), freshStream, freshCmd); err != nil {
		t.Fatal(err)
	}
	if got := string(freshStream.snapshotEvents()[0].Payload); !strings.Contains(got, `"status":"available"`) {
		t.Fatalf("unmaterialized warm detached response = %s, want available", got)
	}
}

func TestDebugInspectWarmDetachedSecurityBoundaries(t *testing.T) {
	runtimeRoot := filepath.Join(t.TempDir(), "runtime-homes")
	contextKey := `["meta","agent-1","room","room-sec"]`
	home, err := localworkspace.RuntimeHomePath(runtimeRoot, localworkspace.RuntimeHomeIdentity{
		TenantID: "tenant-1", OwnerActorID: "owner-1", AgentID: "agent-1",
		ScopeID: contextKey, ProviderType: "codex",
	})
	if err != nil {
		t.Fatal(err)
	}
	sessions := filepath.Join(home, "sessions", "2026", "12", "15")
	if err := os.MkdirAll(sessions, 0o700); err != nil {
		t.Fatal(err)
	}
	rollout := `{"timestamp":"2026-12-15T03:11:56Z","type":"session_meta","payload":{"id":"thread-sec","base_instructions":"secret"}}` + "\n" +
		`{"timestamp":"2026-12-15T03:11:57Z","type":"event_msg","payload":{"type":"agent_message","message":"private"}}` + "\n"
	if err := os.WriteFile(filepath.Join(sessions, "rollout-thread-sec.jsonl"), []byte(rollout), 0o600); err != nil {
		t.Fatal(err)
	}

	registrations := newTestRegistrations(t)
	if _, err := registrations.Apply(context.Background(), registration.Observation{
		RegistrationID: "reg-codex-1",
		Key: registration.Key{
			DaemonID: "daemon-1", TenantID: "tenant-1", OwnerActorID: "owner-1", ProviderType: "codex",
		},
		Status:   registration.StatusOnline,
		Revision: 1,
	}); err != nil {
		t.Fatal(err)
	}

	d, err := newTestDaemon(t, Options{
		ComputerID:        "computer-1",
		ControlPlane:      fakeControlPlane{stream: &fakeStream{}},
		IdentityStore:     fakeStore{},
		Registrations:     registrations,
		RuntimeHomeRoot:   runtimeRoot,
		OperationResolver: prepareOperationResolver{workingDirectory: t.TempDir()},
	})
	if err != nil {
		t.Fatal(err)
	}
	d.daemonID = "daemon-1"
	if _, err := d.assignments.Apply(context.Background(), assignment.Command{
		Type: protocol.CommandAgentRunnerEnsure, CommandID: "assign-codex", RunnerID: "computer-1",
		TenantID: "tenant-1", AgentID: "agent-1", RegistrationID: "reg-codex-1",
		AssignmentRevision: 4, RunnerRevision: 2, WorkspaceGrantID: "grant-1",
		Runtime: json.RawMessage(`{"type":"codex"}`),
	}, 0); err != nil {
		t.Fatal(err)
	}

	baseCmd := protocol.Command{
		Type: protocol.CommandDebugInspect, CommandID: "cmd-base", ProtocolVersion: "2",
		TenantID: "tenant-1", RunnerID: "computer-1", AgentID: "agent-1",
		RegistrationID: "reg-codex-1", AssignmentRevision: 4, ConnectionEpoch: 1, RunnerRevision: 2,
		WorkspaceGrantID: "grant-1", ExecutionContextKey: contextKey, RuntimeInstanceID: contextKey,
		Payload: json.RawMessage(`{"detached_history":true,"request":{"kind":"history","runtime":{"type":"codex"},"session":{"threadId":"thread-sec"},"limit":5}}`),
	}

	// Sanity check: exact warm detached command succeeds.
	okStream := &fakeStream{}
	if err := d.handleDebugInspect(context.Background(), okStream, baseCmd); err != nil {
		t.Fatal(err)
	}
	if got := string(okStream.snapshotEvents()[0].Payload); !strings.Contains(got, `"status":"available"`) {
		t.Fatalf("baseline warm detached command = %s, want available", got)
	}

	deniedCases := []struct {
		name   string
		mutate func(*protocol.Command)
	}{
		{"wrong_tenant", func(c *protocol.Command) { c.TenantID = "tenant-other" }},
		{"wrong_agent", func(c *protocol.Command) { c.AgentID = "agent-other" }},
		{"wrong_grant", func(c *protocol.Command) { c.WorkspaceGrantID = "grant-other" }},
		{"wrong_registration", func(c *protocol.Command) { c.RegistrationID = "reg-other" }},
		{"stale_assignment_revision", func(c *protocol.Command) { c.AssignmentRevision = 3 }},
		{"stale_runner_revision", func(c *protocol.Command) { c.RunnerRevision = 1 }},
		{"partial_identity_runner_revision_only", func(c *protocol.Command) {
			c.RegistrationID = ""
			c.AssignmentRevision = 0
			c.RunnerRevision = 99
		}},
		{"partial_identity_assignment_revision_only", func(c *protocol.Command) {
			c.RegistrationID = ""
			c.AssignmentRevision = 4
			c.RunnerRevision = 2
		}},
		{"partial_identity_registration_without_revision", func(c *protocol.Command) {
			c.AssignmentRevision = 0
		}},
		{"mismatched_runtime_type", func(c *protocol.Command) {
			c.Payload = json.RawMessage(`{"detached_history":true,"request":{"kind":"history","runtime":{"type":"claude"},"session":{"threadId":"thread-sec"},"limit":5}}`)
		}},
		{"detached_with_view_digest", func(c *protocol.Command) {
			c.ViewDigest = strings.Repeat("e", 64)
		}},
	}

	for _, tc := range deniedCases {
		t.Run(tc.name, func(t *testing.T) {
			cmd := baseCmd
			cmd.CommandID = "cmd-" + tc.name
			tc.mutate(&cmd)
			out := &fakeStream{}
			if err := d.handleDebugInspect(context.Background(), out, cmd); err != nil {
				t.Fatal(err)
			}
			var resp struct {
				Status  string `json:"status"`
				Records []any  `json:"records"`
			}
			if err := json.Unmarshal(out.snapshotEvents()[0].Payload, &resp); err != nil {
				t.Fatal(err)
			}
			if resp.Status != "unavailable" || len(resp.Records) != 0 {
				t.Fatalf("%s unexpectedly allowed read: %s", tc.name, out.snapshotEvents()[0].Payload)
			}
		})
	}

	// Removed assignment must also deny warm detached inspection.
	if _, err := d.assignments.Apply(context.Background(), assignment.Command{
		Type: protocol.CommandAgentRunnerRemove, CommandID: "remove-codex", RunnerID: "computer-1",
		TenantID: "tenant-1", AgentID: "agent-1", RegistrationID: "reg-codex-1",
		AssignmentRevision: 4, RunnerRevision: 3, WorkspaceGrantID: "grant-1",
	}, 0); err != nil {
		t.Fatal(err)
	}
	removedStream := &fakeStream{}
	if err := d.handleDebugInspect(context.Background(), removedStream, baseCmd); err != nil {
		t.Fatal(err)
	}
	if got := string(removedStream.snapshotEvents()[0].Payload); !strings.Contains(got, `"status":"unavailable"`) {
		t.Fatalf("removed assignment allowed warm detached read: %s", got)
	}

	// Nil assignment store must fail closed without panicking.
	d.assignments = nil
	nilStoreStream := &fakeStream{}
	if err := d.handleDebugInspect(context.Background(), nilStoreStream, baseCmd); err != nil {
		t.Fatal(err)
	}
	if got := string(nilStoreStream.snapshotEvents()[0].Payload); !strings.Contains(got, `"status":"unavailable"`) {
		t.Fatalf("nil assignments store allowed read: %s", got)
	}
}
