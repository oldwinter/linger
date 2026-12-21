package lingercontext

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/registration"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
)

func TestAssistantVisibleWorkspaceBindsOnlyNewContextsAndPreservesExisting(t *testing.T) {
	root := t.TempDir()
	store, err := OpenViewStore(filepath.Join(root, "context-views.sqlite"), filepath.Join(root, "context-views"), nil)
	if err != nil {
		t.Fatalf("OpenViewStore: %v", err)
	}
	defer store.Close()

	visibleRootA := filepath.Join(root, "visible-root-a")
	visibleRootB := filepath.Join(root, "visible-root-b")
	currentVisibleDir := filepath.Join(visibleRootA, "Research")
	if err := os.MkdirAll(currentVisibleDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(visibleRootB, "Research"), 0o755); err != nil {
		t.Fatal(err)
	}

	store.SetAssistantWorkspaceResolver(func(agentID string) (string, error) {
		return currentVisibleDir, nil
	})

	manifestJSON := func(ctxKey string) ([]byte, string) {
		doc := map[string]any{
			"version":               1,
			"execution_context_key": ctxKey,
			"runtime_instance_id":   "inst-1",
			"mappings":              []any{},
			"skills":                []any{},
		}
		raw, _ := json.Marshal(doc)
		sum := sha256.Sum256(raw)
		return raw, hex.EncodeToString(sum[:])
	}

	m1Raw, m1Digest := manifestJSON("ctx-existing")
	m2Raw, m2Digest := manifestJSON("ctx-new-after-switch")

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/views/" + m1Digest:
			_, _ = w.Write(m1Raw)
		case "/views/" + m2Digest:
			_, _ = w.Write(m2Raw)
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	// 1. Create first context while configured to visibleRootA.
	rec1, err := store.Ensure(context.Background(), ViewRequest{
		TenantID:            "ten-1",
		RunnerID:            "run-1",
		AgentID:             "agent-research",
		WorkspaceGrantID:    "grant-1",
		ExecutionContextKey: "ctx-existing",
		RuntimeInstanceID:   "inst-1",
		ViewDigest:          m1Digest,
	}, ContentSource{ContentURL: srv.URL})
	if err != nil {
		t.Fatalf("Ensure ctx-existing: %v", err)
	}
	if rec1.VisibleWorkspacePath != filepath.Join(visibleRootA, "Research") {
		t.Fatalf("rec1.VisibleWorkspacePath=%q want %q", rec1.VisibleWorkspacePath, filepath.Join(visibleRootA, "Research"))
	}

	// 2. Switch configured visible folder to visibleRootB.
	currentVisibleDir = filepath.Join(visibleRootB, "Research")

	// Existing context MUST retain its original binding (cut-new, never disrupt existing).
	rec1Again, err := store.Ensure(context.Background(), ViewRequest{
		TenantID:            "ten-1",
		RunnerID:            "run-1",
		AgentID:             "agent-research",
		WorkspaceGrantID:    "grant-1",
		ExecutionContextKey: "ctx-existing",
		RuntimeInstanceID:   "inst-1",
		ViewDigest:          m1Digest,
	}, ContentSource{ContentURL: srv.URL})
	if err != nil {
		t.Fatalf("Ensure ctx-existing second time: %v", err)
	}
	if rec1Again.VisibleWorkspacePath != filepath.Join(visibleRootA, "Research") {
		t.Fatalf("existing context mutated VisibleWorkspacePath to %q, must stay %q", rec1Again.VisibleWorkspacePath, filepath.Join(visibleRootA, "Research"))
	}

	// 3. Brand-new context MUST pick up the new visibleRootB binding.
	rec2, err := store.Ensure(context.Background(), ViewRequest{
		TenantID:            "ten-1",
		RunnerID:            "run-1",
		AgentID:             "agent-research",
		WorkspaceGrantID:    "grant-1",
		ExecutionContextKey: "ctx-new-after-switch",
		RuntimeInstanceID:   "inst-1",
		ViewDigest:          m2Digest,
	}, ContentSource{ContentURL: srv.URL})
	if err != nil {
		t.Fatalf("Ensure ctx-new-after-switch: %v", err)
	}
	if rec2.VisibleWorkspacePath != filepath.Join(visibleRootB, "Research") {
		t.Fatalf("rec2.VisibleWorkspacePath=%q want %q", rec2.VisibleWorkspacePath, filepath.Join(visibleRootB, "Research"))
	}

	// 4. ExecutionResolver sets WorkingDirectory to VisibleWorkspacePath while
	// keeping CLIWorkspaceDirectory inside hidden StateDirectory context-views.
	resolver := ExecutionResolver{
		Providers: map[string]ProviderInstallation{
			"pi": {Type: "pi", ExecutablePath: "/usr/bin/pi"},
		},
		WorkspaceGrants: map[string]WorkspaceGrant{
			"grant-1": {GrantID: "grant-1", TenantID: "ten-1", Path: root},
		},
		Registrations: map[string]RegistrationBinding{
			"reg-1": {RegistrationID: "reg-1", TenantID: "ten-1", OwnerActorID: "owner-1", ProviderType: "pi", Status: registration.StatusOnline},
		},
		Views: store,
	}
	viewRefJSON, _ := json.Marshal(ViewRef{ViewDigest: m2Digest})
	semanticPayload := json.RawMessage(`{"kind":"run.start","runtime":{"type":"pi","model":"m1"},"input":{"text":"hello"}}`)
	spec, err := resolver.Resolve(context.Background(), protocol.Command{
		TenantID:            "ten-1",
		RunnerID:            "run-1",
		AgentID:             "agent-research",
		RegistrationID:      "reg-1",
		AssignmentRevision:  1,
		RuntimeType:         "pi",
		WorkspaceGrantID:    "grant-1",
		ExecutionContextKey: "ctx-new-after-switch",
		ContextViewRef:      viewRefJSON,
	}, semanticPayload)
	if err != nil {
		t.Fatalf("Resolve: %v", err)
	}
	if spec.WorkingDirectory != rec2.VisibleWorkspacePath {
		t.Fatalf("WorkingDirectory=%q want visible %q", spec.WorkingDirectory, rec2.VisibleWorkspacePath)
	}
	if spec.CLIWorkspaceDirectory != rec2.WorkspacePath {
		t.Fatalf("CLIWorkspaceDirectory=%q want hidden state workspace %q", spec.CLIWorkspaceDirectory, rec2.WorkspacePath)
	}
	if spec.Environment["LINGER_ASSISTANT_WORKSPACE"] != rec2.VisibleWorkspacePath {
		t.Fatalf("LINGER_ASSISTANT_WORKSPACE=%q want %q", spec.Environment["LINGER_ASSISTANT_WORKSPACE"], rec2.VisibleWorkspacePath)
	}
	if spec.Environment["LINGER_CONTEXT_WORKSPACE"] != rec2.WorkspacePath {
		t.Fatalf("LINGER_CONTEXT_WORKSPACE=%q want %q", spec.Environment["LINGER_CONTEXT_WORKSPACE"], rec2.WorkspacePath)
	}

	// 5. AgentContextSnapshots lists both retained contexts for storage manager inspection.
	snaps, err := store.AgentContextSnapshots(context.Background())
	if err != nil {
		t.Fatalf("AgentContextSnapshots: %v", err)
	}
	if len(snaps) != 2 {
		t.Fatalf("expected 2 snapshots, got %d", len(snaps))
	}
}
