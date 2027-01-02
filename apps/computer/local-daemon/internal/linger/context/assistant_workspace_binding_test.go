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

func TestAssistantVisibleWorkspaceAlignsSharedTaskAndLivePlayground(t *testing.T) {
	root := t.TempDir()
	store, err := OpenViewStore(filepath.Join(root, "context-views.sqlite"), filepath.Join(root, "context-views"), nil)
	if err != nil {
		t.Fatalf("OpenViewStore: %v", err)
	}
	defer store.Close()

	taskRoot := filepath.Join(root, "task-workspaces")
	if err := store.UseSharedTaskStorage(LocalSharedTaskStorage(taskRoot)); err != nil {
		t.Fatalf("UseSharedTaskStorage: %v", err)
	}

	visibleDir := filepath.Join(root, "visible-assistants", "Analyst")
	if err := os.MkdirAll(visibleDir, 0o755); err != nil {
		t.Fatal(err)
	}
	store.SetAssistantWorkspaceResolver(func(agentID string) (string, error) {
		return visibleDir, nil
	})

	metaKeyBytes, _ := json.Marshal([]string{"meta", "agent-analyst", "room", "room-1"})
	metaKey := string(metaKeyBytes)
	alterKeyBytes, _ := json.Marshal([]string{"alter_ego", "agent-analyst", "task-1"})
	alterKey := string(alterKeyBytes)

	makeManifest := func(ctxKey string, scope *SharedTaskScope) ([]byte, string) {
		doc := map[string]any{
			"version":               1,
			"execution_context_key": ctxKey,
			"runtime_instance_id":   "inst-1",
			"shared_task_scope":     scope,
			"mappings": []map[string]any{
				{"kind": "playground", "target_path": "playground", "access": "read_write", "files": []any{}},
			},
			"skills": []any{},
		}
		raw, _ := json.Marshal(doc)
		sum := sha256.Sum256(raw)
		return raw, hex.EncodeToString(sum[:])
	}

	metaRaw, metaDigest := makeManifest(metaKey, &SharedTaskScope{
		Version: 1, TenantID: "ten-1", AgentID: "agent-analyst", OriginRoomID: "room-1", Role: sharedTaskRoleMeta,
	})
	alterRaw, alterDigest := makeManifest(alterKey, &SharedTaskScope{
		Version: 1, TenantID: "ten-1", AgentID: "agent-analyst", OriginRoomID: "room-1", Role: sharedTaskRoleAlterEgo, TaskID: "task-1",
	})

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/views/" + metaDigest:
			_, _ = w.Write(metaRaw)
		case "/views/" + alterDigest:
			_, _ = w.Write(alterRaw)
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	// 1. Ensure alter_ego context -> playground/task-1 link MUST be created inside VisibleWorkspacePath!
	alterRec, err := store.Ensure(context.Background(), ViewRequest{
		TenantID: "ten-1", RunnerID: "run-1", AgentID: "agent-analyst",
		WorkspaceGrantID: "grant-1", ExecutionContextKey: alterKey,
		RuntimeInstanceID: "inst-1", ViewDigest: alterDigest,
	}, ContentSource{ContentURL: srv.URL})
	if err != nil {
		t.Fatalf("Ensure alter_ego: %v", err)
	}
	if alterRec.VisibleWorkspacePath != visibleDir {
		t.Fatalf("alterRec.VisibleWorkspacePath=%q want %q", alterRec.VisibleWorkspacePath, visibleDir)
	}
	visibleTaskLink := filepath.Join(visibleDir, "playground", "task-1")
	if info, lErr := os.Lstat(visibleTaskLink); lErr != nil || !directoryLink(info) {
		t.Fatalf("expected shared task link at %s, info=%v err=%v", visibleTaskLink, info, lErr)
	}
	// Writing through WorkingDirectory/playground/task-1 MUST be readable via PlaygroundDirectory!
	if err := os.WriteFile(filepath.Join(visibleTaskLink, "deliverable.md"), []byte("TASK-OUTPUT"), 0o600); err != nil {
		t.Fatalf("write deliverable through visible task link: %v", err)
	}
	taskPGDir, err := store.PlaygroundDirectory(context.Background(), "ten-1", "agent-analyst", PlaygroundFolder{
		TaskID: "task-1", OriginRoomID: "room-1",
	})
	if err != nil {
		t.Fatalf("PlaygroundDirectory(task): %v", err)
	}
	if data, err := os.ReadFile(filepath.Join(taskPGDir, "deliverable.md")); err != nil || string(data) != "TASK-OUTPUT" {
		t.Fatalf("task playground mismatch: data=%q err=%v", string(data), err)
	}

	// 2. Ensure meta context -> room playground under VisibleWorkspacePath/playground/room-1 aligns with live_playground!
	metaRec, err := store.Ensure(context.Background(), ViewRequest{
		TenantID: "ten-1", RunnerID: "run-1", AgentID: "agent-analyst",
		WorkspaceGrantID: "grant-1", ExecutionContextKey: metaKey,
		RuntimeInstanceID: "inst-1", ViewDigest: metaDigest,
	}, ContentSource{ContentURL: srv.URL})
	if err != nil {
		t.Fatalf("Ensure meta: %v", err)
	}
	roomDir := filepath.Join(visibleDir, "playground", "room-1")
	if err := os.MkdirAll(roomDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(roomDir, "summary.md"), []byte("ROOM-OUTPUT"), 0o600); err != nil {
		t.Fatal(err)
	}
	resolvedRoomPG, err := store.PlaygroundDirectory(context.Background(), "ten-1", "agent-analyst", PlaygroundFolder{RoomID: "room-1"})
	if err != nil {
		t.Fatalf("PlaygroundDirectory(room): %v", err)
	}
	if resolvedRoomPG != roomDir {
		t.Fatalf("room playground=%q want %q", resolvedRoomPG, roomDir)
	}
	if data, err := os.ReadFile(filepath.Join(resolvedRoomPG, "summary.md")); err != nil || string(data) != "ROOM-OUTPUT" {
		t.Fatalf("room playground file mismatch: data=%q err=%v", string(data), err)
	}

	// 3. ExecutionResolver sets WorkingDirectory = visibleDir, SharedTask.WritableTaskLink = playground/task-1,
	// while keeping CLIWorkspaceDirectory inside hidden StateDirectory.
	resolver := ExecutionResolver{
		Providers: map[string]ProviderInstallation{"pi": {Type: "pi", ExecutablePath: "/usr/bin/pi"}},
		WorkspaceGrants: map[string]WorkspaceGrant{
			"grant-1": {GrantID: "grant-1", TenantID: "ten-1", Path: root},
		},
		Registrations: map[string]RegistrationBinding{
			"reg-1": {RegistrationID: "reg-1", TenantID: "ten-1", OwnerActorID: "owner-1", ProviderType: "pi", Status: registration.StatusOnline},
		},
		Views: store,
	}
	alterRefJSON, _ := json.Marshal(ViewRef{ViewDigest: alterDigest})
	spec, err := resolver.Resolve(context.Background(), protocol.Command{
		TenantID: "ten-1", RunnerID: "run-1", AgentID: "agent-analyst",
		RegistrationID: "reg-1", AssignmentRevision: 1, RuntimeType: "pi",
		WorkspaceGrantID: "grant-1", ExecutionContextKey: alterKey, ContextViewRef: alterRefJSON,
	}, json.RawMessage(`{"kind":"run.start","runtime":{"type":"pi","model":"m1"},"input":{"text":"hi"}}`))
	if err != nil {
		t.Fatalf("Resolve: %v", err)
	}
	if spec.WorkingDirectory != visibleDir {
		t.Fatalf("WorkingDirectory=%q want %q", spec.WorkingDirectory, visibleDir)
	}
	if spec.CLIWorkspaceDirectory != alterRec.WorkspacePath {
		t.Fatalf("CLIWorkspaceDirectory=%q want hidden %q", spec.CLIWorkspaceDirectory, alterRec.WorkspacePath)
	}
	if spec.SharedTask.WritableTaskLink != filepath.Join("playground", "task-1") {
		t.Fatalf("WritableTaskLink=%q want playground/task-1", spec.SharedTask.WritableTaskLink)
	}
	if metaRec.WorkspacePath == visibleDir {
		t.Fatal("internal WorkspacePath must remain isolated inside StateDirectory")
	}
}

func TestAssistantVisibleWorkspaceRetriesPendingBindingAfterInterruptWithoutMovingLegacy(t *testing.T) {
	root := t.TempDir()
	store, err := OpenViewStore(filepath.Join(root, "context-views.sqlite"), filepath.Join(root, "context-views"), nil)
	if err != nil {
		t.Fatalf("OpenViewStore: %v", err)
	}
	defer store.Close()

	visibleDir := filepath.Join(root, "visible", "Research")
	if err := os.MkdirAll(visibleDir, 0o755); err != nil {
		t.Fatal(err)
	}

	makeManifest := func(ctxKey string) ([]byte, string) {
		doc := map[string]any{
			"version": 1, "execution_context_key": ctxKey, "runtime_instance_id": "inst-1",
			"mappings": []any{}, "skills": []any{},
		}
		raw, _ := json.Marshal(doc)
		sum := sha256.Sum256(raw)
		return raw, hex.EncodeToString(sum[:])
	}
	legacyRaw, legacyDigest := makeManifest("ctx-legacy-preexisting")
	retryRaw, retryDigest := makeManifest("ctx-retry-pending")

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/views/" + legacyDigest:
			_, _ = w.Write(legacyRaw)
		case "/views/" + retryDigest:
			_, _ = w.Write(retryRaw)
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	// 1. Pre-existing legacy context created when visible resolver was nil stays unbound forever.
	legacyRec, err := store.Ensure(context.Background(), ViewRequest{
		TenantID: "ten-1", RunnerID: "run-1", AgentID: "agent-r",
		WorkspaceGrantID: "grant-1", ExecutionContextKey: "ctx-legacy-preexisting",
		RuntimeInstanceID: "inst-1", ViewDigest: legacyDigest,
	}, ContentSource{ContentURL: srv.URL})
	if err != nil || legacyRec.VisibleWorkspacePath != "" {
		t.Fatalf("legacyRec=%+v err=%v", legacyRec, err)
	}

	// 2. Enable resolver, but fail first attempt during ready commit AFTER pending row is written!
	failResolver := true
	store.SetAssistantWorkspaceResolver(func(agentID string) (string, error) {
		if failResolver {
			return "", os.ErrPermission
		}
		return visibleDir, nil
	})

	if _, err := store.Ensure(context.Background(), ViewRequest{
		TenantID: "ten-1", RunnerID: "run-1", AgentID: "agent-r",
		WorkspaceGrantID: "grant-1", ExecutionContextKey: "ctx-retry-pending",
		RuntimeInstanceID: "inst-1", ViewDigest: retryDigest,
	}, ContentSource{ContentURL: srv.URL}); err == nil {
		t.Fatal("expected first attempt to fail when visible resolver fails")
	}

	// Attempt 2: resolver succeeds, but ready SQLite commit faults (simulating crash after pending write).
	failResolver = false
	store.visibleCommitFault = func() error { return os.ErrDeadlineExceeded }
	if _, err := store.Ensure(context.Background(), ViewRequest{
		TenantID: "ten-1", RunnerID: "run-1", AgentID: "agent-r",
		WorkspaceGrantID: "grant-1", ExecutionContextKey: "ctx-retry-pending",
		RuntimeInstanceID: "inst-1", ViewDigest: retryDigest,
	}, ContentSource{ContentURL: srv.URL}); err == nil {
		t.Fatal("expected second attempt to fail on injected ready-commit fault")
	}

	// Attempt 3: fault cleared -> retry MUST complete atomic binding to visibleDir!
	store.visibleCommitFault = nil
	boundRec, err := store.Ensure(context.Background(), ViewRequest{
		TenantID: "ten-1", RunnerID: "run-1", AgentID: "agent-r",
		WorkspaceGrantID: "grant-1", ExecutionContextKey: "ctx-retry-pending",
		RuntimeInstanceID: "inst-1", ViewDigest: retryDigest,
	}, ContentSource{ContentURL: srv.URL})
	if err != nil {
		t.Fatalf("retry Ensure failed: %v", err)
	}
	if boundRec.VisibleWorkspacePath != visibleDir {
		t.Fatalf("retried context lost visible binding: got %q want %q", boundRec.VisibleWorkspacePath, visibleDir)
	}

	// 3. Re-ensuring pre-existing legacy context MUST still remain unbound (cut-new, never move legacy).
	legacyAgain, err := store.Ensure(context.Background(), ViewRequest{
		TenantID: "ten-1", RunnerID: "run-1", AgentID: "agent-r",
		WorkspaceGrantID: "grant-1", ExecutionContextKey: "ctx-legacy-preexisting",
		RuntimeInstanceID: "inst-1", ViewDigest: legacyDigest,
	}, ContentSource{ContentURL: srv.URL})
	if err != nil {
		t.Fatalf("Ensure legacy again: %v", err)
	}
	if legacyAgain.VisibleWorkspacePath != "" {
		t.Fatalf("pre-existing legacy context was unexpectedly moved to %q", legacyAgain.VisibleWorkspacePath)
	}
}

func TestAssistantVisibleWorkspaceSameDigestReuseRepairsDeletedDirAndSingleAlterEgoLink(t *testing.T) {
	root := t.TempDir()
	store, err := OpenViewStore(filepath.Join(root, "context-views.sqlite"), filepath.Join(root, "context-views"), nil)
	if err != nil {
		t.Fatalf("OpenViewStore: %v", err)
	}
	defer store.Close()

	storage := LocalSharedTaskStorage(filepath.Join(root, "task-workspaces"))
	if err := store.UseSharedTaskStorage(storage); err != nil {
		t.Fatalf("UseSharedTaskStorage: %v", err)
	}

	boundVisibleDir := filepath.Join(root, "visible", "SoloAlterEgo")
	newerRootDir := filepath.Join(root, "visible", "NewerRootShouldNotRebind")
	activeTarget := boundVisibleDir
	store.SetAssistantWorkspaceResolver(func(agentID string) (string, error) {
		if err := os.MkdirAll(activeTarget, 0o750); err != nil {
			return "", err
		}
		return activeTarget, nil
	})
	validatorCalls := 0
	store.SetAssistantWorkspaceValidator(func(dir string) error {
		validatorCalls++
		return os.MkdirAll(dir, 0o750)
	})

	alterKeyBytes, _ := json.Marshal([]string{"alter_ego", "agent-solo", "task-solo-1"})
	alterKey := string(alterKeyBytes)
	manifestDoc := map[string]any{
		"version":               1,
		"execution_context_key": alterKey,
		"runtime_instance_id":   "inst-1",
		"shared_task_scope": map[string]any{
			"version":        1,
			"tenant_id":      "ten-1",
			"agent_id":       "agent-solo",
			"origin_room_id": "room-solo",
			"role":           "alter_ego",
			"task_id":        "task-solo-1",
		},
		"mappings": []map[string]any{
			{"kind": "playground", "target_path": "playground", "access": "read_write", "files": []any{}},
		},
		"skills": []any{},
	}
	raw, _ := json.Marshal(manifestDoc)
	sum := sha256.Sum256(raw)
	digest := hex.EncodeToString(sum[:])

	manifestFetches := 0
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/views/"+digest {
			manifestFetches++
			_, _ = w.Write(raw)
			return
		}
		http.NotFound(w, r)
	}))
	defer srv.Close()

	req := ViewRequest{
		TenantID:            "ten-1",
		RunnerID:            "runner-1",
		AgentID:             "agent-solo",
		WorkspaceGrantID:    "grant-1",
		ExecutionContextKey: alterKey,
		RuntimeInstanceID:   "inst-1",
		ViewDigest:          digest,
	}

	first, err := store.Ensure(context.Background(), req, ContentSource{ContentURL: srv.URL})
	if err != nil {
		t.Fatalf("initial Ensure failed: %v", err)
	}
	if first.VisibleWorkspacePath != boundVisibleDir {
		t.Fatalf("VisibleWorkspacePath=%q want %q", first.VisibleWorkspacePath, boundVisibleDir)
	}
	ownLink := filepath.Join(boundVisibleDir, "playground", "task-solo-1")
	if _, err := os.Lstat(ownLink); err != nil {
		t.Fatalf("expected initial alter_ego own task link at %s: %v", ownLink, err)
	}

	// Switch global resolver target to verify same-digest reuse repairs original
	// boundVisibleDir instead of rebinding to newerRootDir.
	activeTarget = newerRootDir

	// Externally delete the entire visible workspace directory!
	if err := os.RemoveAll(boundVisibleDir); err != nil {
		t.Fatal(err)
	}

	// Same-digest Ensure must repair boundVisibleDir, playground/, AND the single
	// AlterEgo's own task-solo-1 link cleanly without refetching the manifest (P1-1).
	reused, err := store.Ensure(context.Background(), req, ContentSource{ContentURL: srv.URL})
	if err != nil {
		t.Fatalf("same-digest Ensure after external deletion failed: %v", err)
	}
	if reused.VisibleWorkspacePath != boundVisibleDir {
		t.Fatalf("same-digest reuse changed bound path to %q want %q", reused.VisibleWorkspacePath, boundVisibleDir)
	}
	if validatorCalls != 1 {
		t.Fatalf("expected assistantWorkspaceValidator to repair missing bound dir once, got %d", validatorCalls)
	}
	if manifestFetches != 1 {
		t.Fatalf("expected same-digest repair without remote manifest refetch, got %d fetches", manifestFetches)
	}
	pgInfo, err := os.Lstat(filepath.Join(boundVisibleDir, "playground"))
	if err != nil || !realDirectory(pgInfo) {
		t.Fatalf("playground directory not restored as real dir: info=%v err=%v", pgInfo, err)
	}
	linkTarget, err := os.Readlink(ownLink)
	if err != nil {
		t.Fatalf("single alter_ego own task link was NOT restored at %s: %v", ownLink, err)
	}
	expectedTaskDir := filepath.Join(sharedTaskRoomDir(storage.root, storage.compactRoomComponents(*first.View.SharedTaskScope)), "task-solo-1")
	if filepath.Clean(linkTarget) != filepath.Clean(expectedTaskDir) {
		t.Fatalf("restored link target=%q want %q", linkTarget, expectedTaskDir)
	}
	if _, err := store.CurrentView(context.Background(), alterKey, digest); err != nil {
		t.Fatalf("CurrentView after same-digest repair failed: %v", err)
	}
}

func TestAssistantVisibleWorkspaceRebuildsWhenInternalAndVisibleDirsBothDeleted(t *testing.T) {
	root := t.TempDir()
	store, err := OpenViewStore(filepath.Join(root, "context-views.sqlite"), filepath.Join(root, "context-views"), nil)
	if err != nil {
		t.Fatalf("OpenViewStore: %v", err)
	}
	defer store.Close()

	storage := LocalSharedTaskStorage(filepath.Join(root, "task-workspaces"))
	if err := store.UseSharedTaskStorage(storage); err != nil {
		t.Fatalf("UseSharedTaskStorage: %v", err)
	}

	boundVisibleDir := filepath.Join(root, "visible", "BothDeletedAgent")
	newerRootDir := filepath.Join(root, "visible", "NewerShouldNotRebind")
	activeTarget := boundVisibleDir
	store.SetAssistantWorkspaceResolver(func(agentID string) (string, error) {
		if err := os.MkdirAll(activeTarget, 0o750); err != nil {
			return "", err
		}
		return activeTarget, nil
	})
	validatorCalls := 0
	store.SetAssistantWorkspaceValidator(func(dir string) error {
		validatorCalls++
		return os.MkdirAll(dir, 0o750)
	})

	alterKeyBytes, _ := json.Marshal([]string{"alter_ego", "agent-both-del", "task-both-1"})
	alterKey := string(alterKeyBytes)
	manifestDoc := map[string]any{
		"version":               1,
		"execution_context_key": alterKey,
		"runtime_instance_id":   "inst-1",
		"shared_task_scope": map[string]any{
			"version":        1,
			"tenant_id":      "ten-1",
			"agent_id":       "agent-both-del",
			"origin_room_id": "room-both",
			"role":           "alter_ego",
			"task_id":        "task-both-1",
		},
		"mappings": []map[string]any{
			{"kind": "playground", "target_path": "playground", "access": "read_write", "files": []any{}},
		},
		"skills": []any{},
	}
	raw, _ := json.Marshal(manifestDoc)
	sum := sha256.Sum256(raw)
	digest := hex.EncodeToString(sum[:])

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/views/"+digest {
			_, _ = w.Write(raw)
			return
		}
		http.NotFound(w, r)
	}))
	defer srv.Close()

	req := ViewRequest{
		TenantID:            "ten-1",
		RunnerID:            "runner-1",
		AgentID:             "agent-both-del",
		WorkspaceGrantID:    "grant-1",
		ExecutionContextKey: alterKey,
		RuntimeInstanceID:   "inst-1",
		ViewDigest:          digest,
	}

	first, err := store.Ensure(context.Background(), req, ContentSource{ContentURL: srv.URL})
	if err != nil {
		t.Fatalf("initial Ensure failed: %v", err)
	}
	if first.VisibleWorkspacePath != boundVisibleDir {
		t.Fatalf("VisibleWorkspacePath=%q want %q", first.VisibleWorkspacePath, boundVisibleDir)
	}

	// Switch resolver so we also prove rebuild preserves the original bound path.
	activeTarget = newerRootDir

	// Delete BOTH the internal hidden workspace AND the bound visible directory simultaneously (P2-1)!
	if err := os.RemoveAll(first.WorkspacePath); err != nil {
		t.Fatal(err)
	}
	if err := os.RemoveAll(boundVisibleDir); err != nil {
		t.Fatal(err)
	}

	rebuilt, err := store.Ensure(context.Background(), req, ContentSource{ContentURL: srv.URL})
	if err != nil {
		t.Fatalf("Ensure rebuild after simultaneous internal+visible deletion failed: %v", err)
	}
	if rebuilt.VisibleWorkspacePath != boundVisibleDir {
		t.Fatalf("rebuilt VisibleWorkspacePath=%q want original %q", rebuilt.VisibleWorkspacePath, boundVisibleDir)
	}
	if validatorCalls < 1 {
		t.Fatalf("expected validator to restore missing bound visible dir during rebuild, got %d calls", validatorCalls)
	}
	if info, err := os.Lstat(filepath.Join(boundVisibleDir, "playground")); err != nil || !realDirectory(info) {
		t.Fatalf("expected playground dir recreated under boundVisibleDir: info=%v err=%v", info, err)
	}
	ownLink := filepath.Join(boundVisibleDir, "playground", "task-both-1")
	if _, err := os.Readlink(ownLink); err != nil {
		t.Fatalf("expected alter_ego task link restored after rebuild at %s: %v", ownLink, err)
	}
}

func TestViewStoreEnsureVisibleResolverCallsAgentContextSnapshotsWithoutDeadlock(t *testing.T) {
	root := t.TempDir()
	store, err := OpenViewStore(filepath.Join(root, "context-views.sqlite"), filepath.Join(root, "context-views"), nil)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = store.Close() }()

	visibleDir := filepath.Join(root, "visible", "NoDeadlockAgent")
	if err := os.MkdirAll(visibleDir, 0o750); err != nil {
		t.Fatal(err)
	}

	var snapshotCalls int
	store.SetAssistantWorkspaceResolver(func(agentID string) (string, error) {
		snaps, snapErr := store.AgentContextSnapshots(context.Background())
		if snapErr != nil {
			return "", snapErr
		}
		snapshotCalls++
		_ = snaps
		return visibleDir, nil
	})

	keyBytes, _ := json.Marshal([]string{"meta", "agent-nodeadlock", "room", "room-1"})
	ctxKey := string(keyBytes)
	manifestDoc := map[string]any{
		"version":               1,
		"execution_context_key": ctxKey,
		"runtime_instance_id":   "inst-1",
		"mappings": []map[string]any{
			{"kind": "playground", "target_path": "playground", "access": "read_write", "files": []any{}},
		},
		"skills": []any{},
	}
	raw, _ := json.Marshal(manifestDoc)
	sum := sha256.Sum256(raw)
	digest := hex.EncodeToString(sum[:])

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/views/"+digest {
			_, _ = w.Write(raw)
			return
		}
		http.NotFound(w, r)
	}))
	defer srv.Close()

	rec, err := store.Ensure(context.Background(), ViewRequest{
		TenantID:            "ten-1",
		RunnerID:            "runner-1",
		AgentID:             "agent-nodeadlock",
		WorkspaceGrantID:    "grant-1",
		ExecutionContextKey: ctxKey,
		RuntimeInstanceID:   "inst-1",
		ViewDigest:          digest,
	}, ContentSource{ContentURL: srv.URL})
	if err != nil {
		t.Fatalf("Ensure deadlocked or failed when resolver queried AgentContextSnapshots: %v", err)
	}
	if rec.VisibleWorkspacePath != visibleDir {
		t.Fatalf("VisibleWorkspacePath=%q want %q", rec.VisibleWorkspacePath, visibleDir)
	}
	if snapshotCalls != 1 {
		t.Fatalf("expected 1 AgentContextSnapshots call inside resolver, got %d", snapshotCalls)
	}
}
