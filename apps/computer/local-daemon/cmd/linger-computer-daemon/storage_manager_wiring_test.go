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
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/sqlitedb"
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

func TestDaemonWiringUpgradeAdoptsOwnLegacyViewsWithoutLeakingForeignInstances(t *testing.T) {
	// Simulates two separate homes (A and B) whose pre-v0.12.0 legacy rows
	// (instance_id == "") coexist in a shared StateDirectory. Upgrading Home A
	// must immediately adopt ONLY Home A's (runner_id, tenant_id) rows so
	// StorageManager sees Home A's legacy files before any operation.start,
	// while keeping Home B's rows completely isolated until Home B boots.
	base := t.TempDir()
	homeDir := filepath.Join(base, "home")
	stateDir := filepath.Join(base, "state")
	if err := os.MkdirAll(stateDir, 0o700); err != nil {
		t.Fatal(err)
	}
	dbPath := filepath.Join(stateDir, "context-views.sqlite")
	cvDir := filepath.Join(stateDir, "context-views")

	manifestJSON := func(ctxKey string) ([]byte, string) {
		doc := map[string]any{
			"version":               1,
			"execution_context_key": ctxKey,
			"runtime_instance_id":   "rt-1",
			"mappings":              []any{},
			"skills":                []any{},
		}
		raw, _ := json.Marshal(doc)
		sum := sha256.Sum256(raw)
		return raw, hex.EncodeToString(sum[:])
	}
	mARaw, mADigest := manifestJSON("ctx-home-a-v0110")
	mBRaw, mBDigest := manifestJSON("ctx-home-b-v0110")
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/views/" + mADigest:
			_, _ = w.Write(mARaw)
		case "/views/" + mBDigest:
			_, _ = w.Write(mBRaw)
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	// Seed pre-v0.12.0 unowned rows for both Home A and Home B.
	viewsLegacy, err := lingercontext.OpenViewStore(dbPath, cvDir, nil)
	if err != nil {
		t.Fatalf("OpenViewStore legacy: %v", err)
	}
	recA, err := viewsLegacy.Ensure(context.Background(), lingercontext.ViewRequest{
		TenantID: "ten-home-a", RunnerID: "run-home-a", AgentID: "agent-home-a",
		WorkspaceGrantID: "grant-a", ExecutionContextKey: "ctx-home-a-v0110",
		RuntimeInstanceID: "rt-1", ViewDigest: mADigest,
	}, lingercontext.ContentSource{ContentURL: srv.URL})
	if err != nil {
		t.Fatalf("seed legacy A: %v", err)
	}
	recB, err := viewsLegacy.Ensure(context.Background(), lingercontext.ViewRequest{
		TenantID: "ten-home-b", RunnerID: "run-home-b", AgentID: "agent-home-b",
		WorkspaceGrantID: "grant-b", ExecutionContextKey: "ctx-home-b-v0110",
		RuntimeInstanceID: "rt-1", ViewDigest: mBDigest,
	}, lingercontext.ContentSource{ContentURL: srv.URL})
	if err != nil {
		t.Fatalf("seed legacy B: %v", err)
	}
	if err := os.MkdirAll(filepath.Join(recA.WorkspacePath, "playground"), 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(recA.WorkspacePath, "playground", "a.txt"), []byte("home-a-legacy"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(recB.WorkspacePath, "playground"), 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(recB.WorkspacePath, "playground", "b.txt"), []byte("home-b-legacy"), 0o600); err != nil {
		t.Fatal(err)
	}
	_ = viewsLegacy.Close()

	// 1. Upgrade and boot Home A following main.go's exact single-entry startup flow:
	// configureViewStoreInstanceOwnership runs once, then newDaemonStorageManager wires
	// StorageManager without triggering a duplicate SQLite write transaction.
	viewsA, err := lingercontext.OpenViewStore(dbPath, cvDir, nil)
	if err != nil {
		t.Fatalf("OpenViewStore A: %v", err)
	}
	cfgA := computerconfig.Config{
		ComputerID:                    "run-home-a",
		Owners:                        []computerconfig.Owner{{TenantID: "ten-home-a", OwnerActorID: "owner-a"}},
		StateDirectory:                stateDir,
		AssistantWorkspacesInstanceID: "inst-home-a",
	}
	adoptedA, err := configureViewStoreInstanceOwnership(context.Background(), viewsA, cfgA)
	if err != nil || adoptedA != 1 {
		t.Fatalf("configureViewStoreInstanceOwnership A = (%d, %v), want (1, nil)", adoptedA, err)
	}
	// Hold a real SQLite write lock across newDaemonStorageManager to prove it
	// never runs a redundant AdoptLegacyInstanceViews write transaction.
	lockDB, err := sqlitedb.Open(dbPath)
	if err != nil {
		t.Fatalf("open lockDB: %v", err)
	}
	lockTx, err := lockDB.Begin()
	if err != nil {
		_ = lockDB.Close()
		t.Fatalf("acquire write lock: %v", err)
	}
	svcA := newDaemonStorageManager(
		cfgA,
		"",
		homeDir,
		viewsA,
		func() *daemon.Daemon { return nil },
		func() *localtools.Manager { return nil },
	)
	_ = lockTx.Rollback()
	_ = lockDB.Close()

	sumA, err := svcA.AssistantWorkspacesSummary(context.Background())
	if err != nil {
		t.Fatalf("Summary A: %v", err)
	}
	if len(sumA.Assistants) != 1 || sumA.Assistants[0].AgentID != "agent-home-a" || !sumA.Assistants[0].Legacy.HasLegacyOutputs {
		t.Fatalf("Home A should immediately see ONLY agent-home-a legacy outputs, got %+v", sumA.Assistants)
	}
	if _, err := viewsA.Ensure(context.Background(), lingercontext.ViewRequest{
		TenantID: "ten-home-a", RunnerID: "run-home-a", AgentID: "agent-home-a",
		WorkspaceGrantID: "grant-a", ExecutionContextKey: "ctx-home-a-v0110",
		RuntimeInstanceID: "rt-1", ViewDigest: mADigest,
	}, lingercontext.ContentSource{ContentURL: srv.URL}); err != nil {
		t.Fatalf("Home A Ensure on adopted legacy context failed: %v", err)
	}
	if _, err := viewsA.CurrentView(context.Background(), "ctx-home-b-v0110", mBDigest); !errors.Is(err, lingercontext.ErrContextViewInstanceConflict) {
		t.Fatalf("Home A must NOT access Home B legacy context, got %v", err)
	}
	_ = viewsA.Close()

	// 2. Upgrade and boot Home B: adopts ONLY Home B's row and cannot touch Home A's row.
	viewsB, err := lingercontext.OpenViewStore(dbPath, cvDir, nil)
	if err != nil {
		t.Fatalf("OpenViewStore B: %v", err)
	}
	defer func() { _ = viewsB.Close() }()
	cfgB := computerconfig.Config{
		ComputerID:                    "run-home-b",
		Owners:                        []computerconfig.Owner{{TenantID: "ten-home-b", OwnerActorID: "owner-b"}},
		StateDirectory:                stateDir,
		AssistantWorkspacesInstanceID: "inst-home-b",
	}
	adoptedB, err := configureViewStoreInstanceOwnership(context.Background(), viewsB, cfgB)
	if err != nil || adoptedB != 1 {
		t.Fatalf("configureViewStoreInstanceOwnership B = (%d, %v), want (1, nil)", adoptedB, err)
	}
	svcB := newDaemonStorageManager(
		cfgB,
		"",
		homeDir,
		viewsB,
		func() *daemon.Daemon { return nil },
		func() *localtools.Manager { return nil },
	)
	sumB, err := svcB.AssistantWorkspacesSummary(context.Background())
	if err != nil {
		t.Fatalf("Summary B: %v", err)
	}
	if len(sumB.Assistants) != 1 || sumB.Assistants[0].AgentID != "agent-home-b" || !sumB.Assistants[0].Legacy.HasLegacyOutputs {
		t.Fatalf("Home B should immediately see ONLY agent-home-b legacy outputs, got %+v", sumB.Assistants)
	}
	if _, err := viewsB.CurrentView(context.Background(), "ctx-home-a-v0110", mADigest); !errors.Is(err, lingercontext.ErrContextViewInstanceConflict) {
		t.Fatalf("Home B must NOT access Home A adopted context, got %v", err)
	}
	migB, err := svcB.MigrateAssistantLegacyOutputs(context.Background(), storagemanager.AssistantWorkspaceMigrateRequest{
		AgentID: "agent-home-b",
	})
	if err != nil {
		t.Fatalf("Migrate B: %v", err)
	}
	if migB.Status != storagemanager.MigrationStatusCompleted || migB.CopiedFiles != 1 {
		t.Fatalf("expected Home B to migrate 1 legacy file, got %+v", migB)
	}
}
