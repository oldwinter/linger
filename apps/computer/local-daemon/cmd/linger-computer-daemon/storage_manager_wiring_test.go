package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/computerconfig"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/daemon"
	lingercontext "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/context"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/localtools"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/storagemanager"
)

func TestNewDaemonStorageManagerAllowsSandboxHomeWithoutWeakeningProtection(t *testing.T) {
	// Mirrors p0-agent-runtime-e2e.test.ts on macOS/Linux where HOME is a
	// temporary sandbox directory under /var/folders/... or /tmp/... and
	// computer.json sits directly inside HOME alongside a sibling state dir.
	sandboxHome := t.TempDir()
	stateDir := filepath.Join(sandboxHome, "state")
	if err := os.MkdirAll(stateDir, 0o700); err != nil {
		t.Fatal(err)
	}
	configPath := filepath.Join(sandboxHome, "computer.json")
	rawStateDir, _ := json.Marshal(stateDir)
	rawCfg := `{"runner_id":"r-sandbox","display_name":"Sandbox","gateway":{"url":"wss://gw.example/v1","token_env":"TOKEN"},"state_directory":` + string(rawStateDir) + `,"workspace_grants":[]}`
	if err := os.WriteFile(configPath, []byte(rawCfg), 0o600); err != nil {
		t.Fatal(err)
	}

	if shouldProtectConfigDir(filepath.Dir(configPath), sandboxHome) {
		t.Fatalf("expected configDir == HOME (%q) not to block entire HOME tree", sandboxHome)
	}

	svc := newDaemonStorageManager(
		computerconfig.Config{StateDirectory: stateDir},
		configPath,
		sandboxHome,
		nil,
		func() *daemon.Daemon { return nil },
		func() *localtools.Manager { return nil },
	)

	// Default visible workspace under $HOME/LingerX/Assistants/<agent> must succeed.
	created, err := svc.ResolveOrCreateAssistantWorkspaceForNewContext("agent-p0-sandbox")
	if err != nil {
		t.Fatalf("ResolveOrCreateAssistantWorkspaceForNewContext in sandbox HOME failed: %v", err)
	}
	if _, statErr := os.Stat(created); statErr != nil {
		t.Fatalf("expected visible dir %q to exist: %v", created, statErr)
	}

	// Production protections must remain intact: HOME itself, stateDir,
	// computer.json, ~/.ssh, and OS directories must still be rejected.
	for _, blocked := range []string{
		sandboxHome,
		stateDir,
		filepath.Join(stateDir, "nested"),
		configPath,
		filepath.Join(sandboxHome, ".ssh"),
	} {
		if err := svc.EnsureSafeExistingVisibleWorkspace(blocked); err == nil {
			t.Fatalf("expected protected path %q to be rejected", blocked)
		}
	}

	// Normal production layout: configPath inside a dedicated app directory
	// (e.g. $HOME/Library/Application Support/LingerX/computer/config.json)
	// must still protect the entire configDir!
	prodConfigDir := filepath.Join(sandboxHome, "app-config", "computer")
	prodConfigPath := filepath.Join(prodConfigDir, "config.json")
	if !shouldProtectConfigDir(prodConfigDir, sandboxHome) {
		t.Fatalf("expected dedicated configDir %q to remain protected", prodConfigDir)
	}
	prodSvc := newDaemonStorageManager(
		computerconfig.Config{StateDirectory: filepath.Join(prodConfigDir, "state")},
		prodConfigPath,
		sandboxHome,
		nil,
		func() *daemon.Daemon { return nil },
		func() *localtools.Manager { return nil },
	)
	if err := prodSvc.EnsureSafeExistingVisibleWorkspace(filepath.Join(prodConfigDir, "escape")); err == nil {
		t.Fatalf("expected subdir inside dedicated configDir %q to remain blocked", prodConfigDir)
	}
}

func TestSharedStateDirectoryViewStoreIsolatesContextsAcrossInstances(t *testing.T) {
	// Round 6 P1-01: Instances A and B share the exact same StateDirectory and
	// context-views.sqlite. Unowned (instance_id == "") and Instance A rows MUST
	// NEVER appear in Instance B's summary, preview reservations, or migration,
	// and switching back to Instance A MUST preserve A's contexts and files!
	base := t.TempDir()
	homeDir := filepath.Join(base, "home")
	stateDir := filepath.Join(base, "state")
	if err := os.MkdirAll(stateDir, 0o700); err != nil {
		t.Fatal(err)
	}
	dbPath := filepath.Join(stateDir, "context-views.sqlite")
	cvDir := filepath.Join(stateDir, "context-views")

	manifestJSON := func(ctxKey string, runtimeInstance string) ([]byte, string) {
		doc := map[string]any{
			"version":               1,
			"execution_context_key": ctxKey,
			"runtime_instance_id":   runtimeInstance,
			"mappings":              []any{},
			"skills":                []any{},
		}
		raw, _ := json.Marshal(doc)
		sum := sha256.Sum256(raw)
		return raw, hex.EncodeToString(sum[:])
	}
	mLegacyRaw, mLegacyDigest := manifestJSON("ctx-unowned-legacy", "rt-1")
	mLegacyV2Raw, mLegacyV2Digest := manifestJSON("ctx-unowned-legacy", "rt-2")
	mARaw, mADigest := manifestJSON("ctx-inst-a-owned", "rt-1")
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/views/" + mLegacyDigest:
			_, _ = w.Write(mLegacyRaw)
		case "/views/" + mLegacyV2Digest:
			_, _ = w.Write(mLegacyV2Raw)
		case "/views/" + mADigest:
			_, _ = w.Write(mARaw)
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	// 1. Seed an unowned pre-isolation context row (instance_id == "") with legacy output.
	viewsUnowned, err := lingercontext.OpenViewStore(dbPath, cvDir, nil)
	if err != nil {
		t.Fatalf("OpenViewStore unowned: %v", err)
	}
	recUnowned, err := viewsUnowned.Ensure(context.Background(), lingercontext.ViewRequest{
		TenantID:            "ten-legacy",
		RunnerID:            "run-1",
		AgentID:             "agent-unowned",
		WorkspaceGrantID:    "grant-1",
		ExecutionContextKey: "ctx-unowned-legacy",
		RuntimeInstanceID:   "rt-1",
		ViewDigest:          mLegacyDigest,
	}, lingercontext.ContentSource{ContentURL: srv.URL})
	if err != nil {
		t.Fatalf("Ensure unowned: %v", err)
	}
	if err := os.MkdirAll(filepath.Join(recUnowned.WorkspacePath, "playground"), 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(recUnowned.WorkspacePath, "playground", "unowned.txt"), []byte("secret-unowned"), 0o600); err != nil {
		t.Fatal(err)
	}
	_ = viewsUnowned.Close()

	// 2. Boot Instance A with real shared ViewStore and create Instance A's context + legacy output.
	viewsA, err := lingercontext.OpenViewStore(dbPath, cvDir, nil)
	if err != nil {
		t.Fatalf("OpenViewStore A: %v", err)
	}
	svcA := newDaemonStorageManager(
		computerconfig.Config{
			StateDirectory:                stateDir,
			AssistantWorkspacesInstanceID: "inst-shared-a",
		},
		"",
		homeDir,
		viewsA,
		func() *daemon.Daemon { return nil },
		func() *localtools.Manager { return nil },
	)
	recA, err := viewsA.Ensure(context.Background(), lingercontext.ViewRequest{
		TenantID:            "ten-a",
		RunnerID:            "run-1",
		AgentID:             "agent-alpha",
		WorkspaceGrantID:    "grant-1",
		ExecutionContextKey: "ctx-inst-a-owned",
		RuntimeInstanceID:   "rt-1",
		ViewDigest:          mADigest,
	}, lingercontext.ContentSource{ContentURL: srv.URL})
	if err != nil {
		t.Fatalf("Ensure A: %v", err)
	}
	if err := os.MkdirAll(filepath.Join(recA.WorkspacePath, "playground"), 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(recA.WorkspacePath, "playground", "alpha.txt"), []byte("alpha-data"), 0o600); err != nil {
		t.Fatal(err)
	}

	sumA, err := svcA.AssistantWorkspacesSummary(context.Background())
	if err != nil {
		t.Fatalf("Summary A: %v", err)
	}
	if len(sumA.Assistants) != 1 || sumA.Assistants[0].AgentID != "agent-alpha" || !sumA.Assistants[0].Legacy.HasLegacyOutputs {
		t.Fatalf("expected ONLY inst-shared-a agent-alpha with legacy output, got %+v", sumA.Assistants)
	}
	_ = viewsA.Close()

	// 3. Switch to Instance B opening the EXACT SAME context-views.sqlite & StateDirectory.
	viewsB, err := lingercontext.OpenViewStore(dbPath, cvDir, nil)
	if err != nil {
		t.Fatalf("OpenViewStore B: %v", err)
	}
	svcB := newDaemonStorageManager(
		computerconfig.Config{
			StateDirectory:                stateDir,
			AssistantWorkspacesInstanceID: "inst-shared-b",
		},
		"",
		homeDir,
		viewsB,
		func() *daemon.Daemon { return nil },
		func() *localtools.Manager { return nil },
	)
	// Round 7 P1-01: BEFORE querying or migrating, Instance B tries to:
	// (a) reuse Instance A's key K with identical owner & digest,
	// (b) re-project unowned key K with identical owner & NEW digest, and
	// (c) read A's/unowned views via CurrentView.
	// ALL MUST fail with ErrContextViewInstanceConflict and NEVER claim/mutate!
	if _, err := viewsB.Ensure(context.Background(), lingercontext.ViewRequest{
		TenantID:            "ten-a",
		RunnerID:            "run-1",
		AgentID:             "agent-alpha",
		WorkspaceGrantID:    "grant-1",
		ExecutionContextKey: "ctx-inst-a-owned",
		RuntimeInstanceID:   "rt-1",
		ViewDigest:          mADigest,
	}, lingercontext.ContentSource{ContentURL: srv.URL}); !errors.Is(err, lingercontext.ErrContextViewInstanceConflict) || !errors.Is(err, lingercontext.ErrContextConflict) {
		t.Fatalf("Instance B Ensure MUST reject reusing A's context key with instance conflict, got err=%v", err)
	}
	if _, err := viewsB.Ensure(context.Background(), lingercontext.ViewRequest{
		TenantID:            "ten-legacy",
		RunnerID:            "run-1",
		AgentID:             "agent-unowned",
		WorkspaceGrantID:    "grant-1",
		ExecutionContextKey: "ctx-unowned-legacy",
		RuntimeInstanceID:   "rt-2",
		ViewDigest:          mLegacyV2Digest,
	}, lingercontext.ContentSource{ContentURL: srv.URL}); !errors.Is(err, lingercontext.ErrContextViewInstanceConflict) || !errors.Is(err, lingercontext.ErrContextConflict) {
		t.Fatalf("Instance B Ensure MUST reject claiming unowned context key with new digest, got err=%v", err)
	}
	if _, err := viewsB.CurrentView(context.Background(), "ctx-inst-a-owned", mADigest); !errors.Is(err, lingercontext.ErrContextViewInstanceConflict) {
		t.Fatalf("Instance B CurrentView MUST reject A's context key, got err=%v", err)
	}
	if _, err := viewsB.CurrentView(context.Background(), "ctx-unowned-legacy", mLegacyDigest); !errors.Is(err, lingercontext.ErrContextViewInstanceConflict) {
		t.Fatalf("Instance B CurrentView MUST reject unowned context key, got err=%v", err)
	}
	sumB, err := svcB.AssistantWorkspacesSummary(context.Background())
	if err != nil {
		t.Fatalf("Summary B: %v", err)
	}
	if len(sumB.Assistants) != 0 {
		t.Fatalf("Instance A or unowned contexts leaked into Instance B summary: %+v", sumB.Assistants)
	}
	// Attempting to migrate agent-alpha or agent-unowned from Instance B MUST see Status=empty and copy 0 files!
	for _, agentID := range []string{"agent-alpha", "agent-unowned"} {
		migB, err := svcB.MigrateAssistantLegacyOutputs(context.Background(), storagemanager.AssistantWorkspaceMigrateRequest{
			AgentID: agentID,
		})
		if err != nil {
			t.Fatalf("Migrate B (%s): %v", agentID, err)
		}
		if migB.Status != storagemanager.MigrationStatusEmpty || migB.CopiedFiles != 0 || migB.InstanceID != "inst-shared-b" {
			t.Fatalf("Instance B migrated %s legacy files! got %+v", agentID, migB)
		}
	}
	_ = viewsB.Close()

	// 4. Uninstanced ViewStore (instance_id == "") MUST see ONLY unowned rows in
	// AgentContextSnapshots (exact match WHERE instance_id = '') and reject A's key!
	viewsUnowned2, err := lingercontext.OpenViewStore(dbPath, cvDir, nil)
	if err != nil {
		t.Fatalf("OpenViewStore unowned2: %v", err)
	}
	unownedSnaps, err := viewsUnowned2.AgentContextSnapshots(context.Background())
	if err != nil {
		t.Fatalf("AgentContextSnapshots unowned2: %v", err)
	}
	if len(unownedSnaps) != 1 || unownedSnaps[0].AgentID != "agent-unowned" || unownedSnaps[0].ExecutionContextKey != "ctx-unowned-legacy" {
		t.Fatalf("uninstanced AgentContextSnapshots MUST return ONLY unowned rows, got %+v", unownedSnaps)
	}
	if _, err := viewsUnowned2.Ensure(context.Background(), lingercontext.ViewRequest{
		TenantID:            "ten-a",
		RunnerID:            "run-1",
		AgentID:             "agent-alpha",
		WorkspaceGrantID:    "grant-1",
		ExecutionContextKey: "ctx-inst-a-owned",
		RuntimeInstanceID:   "rt-1",
		ViewDigest:          mADigest,
	}, lingercontext.ContentSource{ContentURL: srv.URL}); !errors.Is(err, lingercontext.ErrContextViewInstanceConflict) {
		t.Fatalf("uninstanced Ensure MUST reject instanced A key, got err=%v", err)
	}
	_ = viewsUnowned2.Close()

	// 5. Switch back to Instance A: agent-alpha's context and legacy file MUST still be intact and migrate cleanly!
	viewsA2, err := lingercontext.OpenViewStore(dbPath, cvDir, nil)
	if err != nil {
		t.Fatalf("OpenViewStore A2: %v", err)
	}
	defer viewsA2.Close()
	svcA2 := newDaemonStorageManager(
		computerconfig.Config{
			StateDirectory:                stateDir,
			AssistantWorkspacesInstanceID: "inst-shared-a",
		},
		"",
		homeDir,
		viewsA2,
		func() *daemon.Daemon { return nil },
		func() *localtools.Manager { return nil },
	)
	if _, err := viewsA2.Ensure(context.Background(), lingercontext.ViewRequest{
		TenantID:            "ten-a",
		RunnerID:            "run-1",
		AgentID:             "agent-alpha",
		WorkspaceGrantID:    "grant-1",
		ExecutionContextKey: "ctx-inst-a-owned",
		RuntimeInstanceID:   "rt-1",
		ViewDigest:          mADigest,
	}, lingercontext.ContentSource{ContentURL: srv.URL}); err != nil {
		t.Fatalf("Instance A2 Ensure after B rejection failed: %v", err)
	}
	migA, err := svcA2.MigrateAssistantLegacyOutputs(context.Background(), storagemanager.AssistantWorkspaceMigrateRequest{
		AgentID: "agent-alpha",
	})
	if err != nil {
		t.Fatalf("Migrate A2: %v", err)
	}
	if migA.Status != storagemanager.MigrationStatusCompleted || migA.CopiedFiles != 1 || migA.InstanceID != "inst-shared-a" {
		t.Fatalf("expected A2 migration to copy 1 file for inst-shared-a, got %+v", migA)
	}
}
