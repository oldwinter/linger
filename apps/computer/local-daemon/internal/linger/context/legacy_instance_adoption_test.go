package lingercontext

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/sqlitedb"
)

func seedRawV0110Store(
	t *testing.T,
	dbPath string,
	viewsRoot string,
	withInstanceCol bool,
	insert func(exec func(query string, args ...any)),
) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(dbPath), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(viewsRoot, 0o700); err != nil {
		t.Fatal(err)
	}
	db, err := sqlitedb.Open(dbPath)
	if err != nil {
		t.Fatalf("sqlitedb.Open: %v", err)
	}
	defer func() { _ = db.Close() }()

	if _, err := db.Exec(`CREATE TABLE context_views_v3 (
		execution_context_key TEXT PRIMARY KEY,
		view_json TEXT NOT NULL,
		workspace_path TEXT NOT NULL,
		ready INTEGER NOT NULL CHECK (ready IN (0,1)),
		pending_projection_json TEXT
	) STRICT`); err != nil {
		t.Fatalf("create context_views_v3: %v", err)
	}
	if withInstanceCol {
		if _, err := db.Exec(`ALTER TABLE context_views_v3 ADD COLUMN instance_id TEXT NOT NULL DEFAULT ''`); err != nil {
			t.Fatalf("alter context_views_v3: %v", err)
		}
	}
	insert(func(query string, args ...any) {
		t.Helper()
		if _, err := db.Exec(query, args...); err != nil {
			t.Fatalf("exec %q: %v", query, err)
		}
	})
}

func makeEmptyViewManifest(ctxKey, runtimeInstanceID string) ([]byte, string) {
	doc := map[string]any{
		"version":               1,
		"execution_context_key": ctxKey,
		"runtime_instance_id":   runtimeInstanceID,
		"mappings":              []any{},
		"skills":                []any{},
	}
	raw, _ := json.Marshal(doc)
	sum := sha256.Sum256(raw)
	return raw, hex.EncodeToString(sum[:])
}

func TestAdoptLegacyInstanceViewsDirectAndIntermediateUpgrade(t *testing.T) {
	for _, withInstanceCol := range []bool{false, true} {
		name := "v0.11.0_without_instance_id_column"
		if withInstanceCol {
			name = "v0.12.0_with_empty_instance_id_column"
		}
		t.Run(name, func(t *testing.T) {
			root := t.TempDir()
			dbPath := filepath.Join(root, "context-views.sqlite")
			viewsRoot := filepath.Join(root, "context-views")

			_, dReady := makeEmptyViewManifest("ctx-ready", "rt-1")
			_, dPending := makeEmptyViewManifest("ctx-pending", "rt-2")
			_, dOtherTenant := makeEmptyViewManifest("ctx-other-tenant", "rt-3")

			wsReady := contextWorkspace(viewsRoot, "ctx-ready")
			wsPending := contextWorkspace(viewsRoot, "ctx-pending")
			wsOther := contextWorkspace(viewsRoot, "ctx-other-tenant")
			for _, ws := range []string{wsReady, wsPending, wsOther} {
				if err := os.MkdirAll(ws, 0o700); err != nil {
					t.Fatal(err)
				}
			}

			viewReady, _ := json.Marshal(View{
				TenantID: "ten-1", RunnerID: "run-1", AgentID: "agent-1",
				WorkspaceGrantID: "grant-1", ExecutionContextKey: "ctx-ready",
				RuntimeInstanceID: "rt-1", ViewDigest: dReady,
			})
			viewPending, _ := json.Marshal(View{
				TenantID: "ten-2", RunnerID: "run-1", AgentID: "agent-2",
				WorkspaceGrantID: "grant-1", ExecutionContextKey: "ctx-pending",
				RuntimeInstanceID: "rt-2", ViewDigest: dPending,
			})
			viewOtherTenant, _ := json.Marshal(View{
				TenantID: "ten-foreign", RunnerID: "run-1", AgentID: "agent-3",
				WorkspaceGrantID: "grant-1", ExecutionContextKey: "ctx-other-tenant",
				RuntimeInstanceID: "rt-3", ViewDigest: dOtherTenant,
			})
			pendingMeta, _ := json.Marshal(pendingProjection{
				Ownership: projectionOwnership{ReadOnlyFiles: map[string][]projectionFileVersion{}},
			})

			seedRawV0110Store(t, dbPath, viewsRoot, withInstanceCol, func(exec func(string, ...any)) {
				exec(`INSERT INTO context_views_v3(execution_context_key, view_json, workspace_path, ready, pending_projection_json) VALUES(?, ?, ?, 1, NULL)`,
					"ctx-ready", string(viewReady), wsReady)
				exec(`INSERT INTO context_views_v3(execution_context_key, view_json, workspace_path, ready, pending_projection_json) VALUES(?, ?, ?, 0, ?)`,
					"ctx-pending", string(viewPending), wsPending, string(pendingMeta))
				exec(`INSERT INTO context_views_v3(execution_context_key, view_json, workspace_path, ready, pending_projection_json) VALUES(?, ?, ?, 1, NULL)`,
					"ctx-other-tenant", string(viewOtherTenant), wsOther)
				// Corrupted view_json row must never break adoption of valid rows.
				exec(`INSERT INTO context_views_v3(execution_context_key, view_json, workspace_path, ready, pending_projection_json) VALUES(?, ?, ?, 1, NULL)`,
					"ctx-corrupt", "{not-valid-json", filepath.Join(viewsRoot, "corrupt"))
			})

			store, err := OpenViewStore(dbPath, viewsRoot, nil)
			if err != nil {
				t.Fatalf("OpenViewStore: %v", err)
			}
			defer func() { _ = store.Close() }()
			store.SetInstanceID("default-inst-1")

			adopted, err := store.AdoptLegacyInstanceViews(context.Background(), LegacyInstanceOwner{
				RunnerID:  "run-1",
				TenantIDs: []string{"ten-1", "ten-2", "ten-1", "  "},
			})
			if err != nil {
				t.Fatalf("AdoptLegacyInstanceViews: %v", err)
			}
			if adopted != 2 {
				t.Fatalf("adopted = %d, want 2 (ready + pending owned rows)", adopted)
			}

			// Repeated adoption is strictly idempotent.
			adoptedAgain, err := store.AdoptLegacyInstanceViews(context.Background(), LegacyInstanceOwner{
				RunnerID:  "run-1",
				TenantIDs: []string{"ten-1", "ten-2"},
			})
			if err != nil {
				t.Fatalf("second AdoptLegacyInstanceViews: %v", err)
			}
			if adoptedAgain != 0 {
				t.Fatalf("second adopted = %d, want 0", adoptedAgain)
			}

			// Owned ready row is readable via CurrentView and listed in AgentContextSnapshots.
			rec, err := store.CurrentView(context.Background(), "ctx-ready", dReady)
			if err != nil {
				t.Fatalf("CurrentView(ctx-ready): %v", err)
			}
			if rec.InstanceID != "default-inst-1" {
				t.Fatalf("rec.InstanceID = %q, want default-inst-1", rec.InstanceID)
			}
			snaps, err := store.AgentContextSnapshots(context.Background())
			if err != nil {
				t.Fatalf("AgentContextSnapshots: %v", err)
			}
			if len(snaps) != 2 {
				t.Fatalf("AgentContextSnapshots len = %d, want 2 (%+v)", len(snaps), snaps)
			}

			// Foreign-tenant unowned row remains rejected fail-closed.
			if _, err := store.CurrentView(context.Background(), "ctx-other-tenant", dOtherTenant); !errors.Is(err, ErrContextViewInstanceConflict) {
				t.Fatalf("CurrentView(ctx-other-tenant) = %v, want ErrContextViewInstanceConflict", err)
			}
		})
	}
}

func TestAdoptLegacyInstanceViewsFailClosedForForeignAndConflictingOwners(t *testing.T) {
	root := t.TempDir()
	dbPath := filepath.Join(root, "context-views.sqlite")
	viewsRoot := filepath.Join(root, "context-views")

	_, d1 := makeEmptyViewManifest("ctx-unowned-clean", "rt-1")
	_, d2 := makeEmptyViewManifest("ctx-same-inst-existing", "rt-2")
	_, d3 := makeEmptyViewManifest("ctx-unowned-conflict-tenant", "rt-3")
	_, d4 := makeEmptyViewManifest("ctx-foreign-claimed-tenant", "rt-4")
	_, d5 := makeEmptyViewManifest("ctx-foreign-direct", "rt-5")

	for _, key := range []string{"ctx-unowned-clean", "ctx-same-inst-existing", "ctx-unowned-conflict-tenant", "ctx-foreign-claimed-tenant", "ctx-foreign-direct"} {
		if err := os.MkdirAll(contextWorkspace(viewsRoot, key), 0o700); err != nil {
			t.Fatal(err)
		}
	}

	encode := func(tenantID, runnerID, agentID, key, rt, digest string) string {
		raw, _ := json.Marshal(View{
			TenantID: tenantID, RunnerID: runnerID, AgentID: agentID,
			WorkspaceGrantID: "grant-1", ExecutionContextKey: key,
			RuntimeInstanceID: rt, ViewDigest: digest,
		})
		return string(raw)
	}

	seedRawV0110Store(t, dbPath, viewsRoot, true, func(exec func(string, ...any)) {
		// Tenant A: has one unowned row + one row already owned by inst-a -> inst-a MAY adopt unowned row.
		exec(`INSERT INTO context_views_v3 VALUES(?, ?, ?, 1, NULL, '')`,
			"ctx-unowned-clean", encode("ten-a", "run-1", "agent-a", "ctx-unowned-clean", "rt-1", d1), contextWorkspace(viewsRoot, "ctx-unowned-clean"))
		exec(`INSERT INTO context_views_v3 VALUES(?, ?, ?, 1, NULL, 'inst-a')`,
			"ctx-same-inst-existing", encode("ten-a", "run-1", "agent-a", "ctx-same-inst-existing", "rt-2", d2), contextWorkspace(viewsRoot, "ctx-same-inst-existing"))

		// Tenant B: has one unowned row + one row ALREADY owned by inst-foreign -> inst-a MUST NOT adopt!
		exec(`INSERT INTO context_views_v3 VALUES(?, ?, ?, 1, NULL, '')`,
			"ctx-unowned-conflict-tenant", encode("ten-b", "run-1", "agent-b", "ctx-unowned-conflict-tenant", "rt-3", d3), contextWorkspace(viewsRoot, "ctx-unowned-conflict-tenant"))
		exec(`INSERT INTO context_views_v3 VALUES(?, ?, ?, 1, NULL, 'inst-foreign')`,
			"ctx-foreign-claimed-tenant", encode("ten-b", "run-1", "agent-b", "ctx-foreign-claimed-tenant", "rt-4", d4), contextWorkspace(viewsRoot, "ctx-foreign-claimed-tenant"))

		// Direct foreign row under Tenant A owned by inst-other -> NEVER overwritten.
		exec(`INSERT INTO context_views_v3 VALUES(?, ?, ?, 1, NULL, 'inst-other')`,
			"ctx-foreign-direct", encode("ten-c", "run-1", "agent-c", "ctx-foreign-direct", "rt-5", d5), contextWorkspace(viewsRoot, "ctx-foreign-direct"))
	})

	store, err := OpenViewStore(dbPath, viewsRoot, nil)
	if err != nil {
		t.Fatalf("OpenViewStore: %v", err)
	}
	defer func() { _ = store.Close() }()

	// Empty instance ID -> no-op.
	if adopted, err := store.AdoptLegacyInstanceViews(context.Background(), LegacyInstanceOwner{
		RunnerID: "run-1", TenantIDs: []string{"ten-a", "ten-b", "ten-c"},
	}); err != nil || adopted != 0 {
		t.Fatalf("uninstanced AdoptLegacyInstanceViews = (%d, %v), want (0, nil)", adopted, err)
	}

	store.SetInstanceID("inst-a")

	// Empty RunnerID or empty TenantIDs -> strict no-op.
	if adopted, err := store.AdoptLegacyInstanceViews(context.Background(), LegacyInstanceOwner{
		RunnerID: "", TenantIDs: []string{"ten-a"},
	}); err != nil || adopted != 0 {
		t.Fatalf("empty runner AdoptLegacyInstanceViews = (%d, %v), want (0, nil)", adopted, err)
	}
	if adopted, err := store.AdoptLegacyInstanceViews(context.Background(), LegacyInstanceOwner{
		RunnerID: "run-1", TenantIDs: nil,
	}); err != nil || adopted != 0 {
		t.Fatalf("empty tenants AdoptLegacyInstanceViews = (%d, %v), want (0, nil)", adopted, err)
	}

	// Now adopt for (run-1, [ten-a, ten-b, ten-c]): ONLY ctx-unowned-clean under ten-a should be adopted.
	adopted, err := store.AdoptLegacyInstanceViews(context.Background(), LegacyInstanceOwner{
		RunnerID:  "run-1",
		TenantIDs: []string{"ten-a", "ten-b", "ten-c"},
	})
	if err != nil {
		t.Fatalf("AdoptLegacyInstanceViews: %v", err)
	}
	if adopted != 1 {
		t.Fatalf("adopted = %d, want 1 (only ctx-unowned-clean)", adopted)
	}

	if _, err := store.CurrentView(context.Background(), "ctx-unowned-clean", d1); err != nil {
		t.Fatalf("expected ctx-unowned-clean to be adopted: %v", err)
	}
	for _, blocked := range []struct {
		key    string
		digest string
	}{
		{"ctx-unowned-conflict-tenant", d3},
		{"ctx-foreign-claimed-tenant", d4},
		{"ctx-foreign-direct", d5},
	} {
		if _, err := store.CurrentView(context.Background(), blocked.key, blocked.digest); !errors.Is(err, ErrContextViewInstanceConflict) {
			t.Fatalf("CurrentView(%s) = %v, want ErrContextViewInstanceConflict", blocked.key, err)
		}
	}

	// Closed store returns ErrContextClosed.
	if err := store.Close(); err != nil {
		t.Fatal(err)
	}
	if _, err := store.AdoptLegacyInstanceViews(context.Background(), LegacyInstanceOwner{
		RunnerID: "run-1", TenantIDs: []string{"ten-a"},
	}); !errors.Is(err, ErrContextClosed) {
		t.Fatalf("closed AdoptLegacyInstanceViews = %v, want ErrContextClosed", err)
	}
}

func TestAdoptLegacyInstanceViewsConcurrentEnsureAndIdempotency(t *testing.T) {
	root := t.TempDir()
	dbPath := filepath.Join(root, "context-views.sqlite")
	viewsRoot := filepath.Join(root, "context-views")

	const contextCount = 8
	manifests := make(map[string][]byte, contextCount)
	digests := make([]string, contextCount)
	keys := make([]string, contextCount)

	seedRawV0110Store(t, dbPath, viewsRoot, false, func(exec func(string, ...any)) {
		for i := range contextCount {
			key := fmt.Sprintf("ctx-concurrent-%d", i)
			keys[i] = key
			raw, digest := makeEmptyViewManifest(key, "rt-1")
			manifests[digest] = raw
			digests[i] = digest
			ws := contextWorkspace(viewsRoot, key)
			if err := os.MkdirAll(ws, 0o700); err != nil {
				t.Fatal(err)
			}
			encoded, _ := json.Marshal(View{
				TenantID: "ten-race", RunnerID: "run-race", AgentID: fmt.Sprintf("agent-%d", i),
				WorkspaceGrantID: "grant-1", ExecutionContextKey: key,
				RuntimeInstanceID: "rt-1", ViewDigest: digest,
			})
			exec(`INSERT INTO context_views_v3(execution_context_key, view_json, workspace_path, ready, pending_projection_json) VALUES(?, ?, ?, 1, NULL)`,
				key, string(encoded), ws)
		}
	})

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		digest := r.URL.Path[len("/views/"):]
		if raw, ok := manifests[digest]; ok {
			_, _ = w.Write(raw)
			return
		}
		http.NotFound(w, r)
	}))
	defer srv.Close()

	store, err := OpenViewStore(dbPath, viewsRoot, srv.Client())
	if err != nil {
		t.Fatalf("OpenViewStore: %v", err)
	}
	defer func() { _ = store.Close() }()
	store.SetInstanceID("default-race-inst")

	owner := LegacyInstanceOwner{RunnerID: "run-race", TenantIDs: []string{"ten-race"}}
	adopted, err := store.AdoptLegacyInstanceViews(context.Background(), owner)
	if err != nil || adopted != contextCount {
		t.Fatalf("initial AdoptLegacyInstanceViews = (%d, %v), want (%d, nil)", adopted, err, contextCount)
	}

	var wg sync.WaitGroup
	errs := make(chan error, contextCount*3)
	for i := range contextCount {
		for range 2 {
			wg.Add(1)
			go func(idx int) {
				defer wg.Done()
				rec, ensureErr := store.Ensure(context.Background(), ViewRequest{
					TenantID: "ten-race", RunnerID: "run-race", AgentID: fmt.Sprintf("agent-%d", idx),
					WorkspaceGrantID: "grant-1", ExecutionContextKey: keys[idx],
					RuntimeInstanceID: "rt-1", ViewDigest: digests[idx],
				}, ContentSource{ContentURL: srv.URL})
				if ensureErr != nil {
					errs <- fmt.Errorf("Ensure(%s): %w", keys[idx], ensureErr)
					return
				}
				if rec.InstanceID != "default-race-inst" {
					errs <- fmt.Errorf("Ensure(%s) instance_id=%q", keys[idx], rec.InstanceID)
				}
			}(i)
		}
		wg.Add(1)
		go func() {
			defer wg.Done()
			n, adoptErr := store.AdoptLegacyInstanceViews(context.Background(), owner)
			if adoptErr != nil {
				errs <- fmt.Errorf("repeat AdoptLegacyInstanceViews: %w", adoptErr)
			} else if n != 0 {
				errs <- fmt.Errorf("repeat AdoptLegacyInstanceViews adopted=%d, want 0", n)
			}
		}()
	}
	wg.Wait()
	close(errs)
	for err := range errs {
		t.Error(err)
	}
}

func TestAdoptLegacyInstanceViewsSQLiteBusyRetriesAndRecovers(t *testing.T) {
	root := t.TempDir()
	dbPath := filepath.Join(root, "context-views.sqlite")
	viewsRoot := filepath.Join(root, "context-views")

	_, digest := makeEmptyViewManifest("ctx-busy-recover", "rt-1")
	ws := contextWorkspace(viewsRoot, "ctx-busy-recover")
	if err := os.MkdirAll(ws, 0o700); err != nil {
		t.Fatal(err)
	}
	encoded, _ := json.Marshal(View{
		TenantID: "ten-busy", RunnerID: "run-busy", AgentID: "agent-busy",
		WorkspaceGrantID: "grant-1", ExecutionContextKey: "ctx-busy-recover",
		RuntimeInstanceID: "rt-1", ViewDigest: digest,
	})
	seedRawV0110Store(t, dbPath, viewsRoot, true, func(exec func(string, ...any)) {
		exec(`INSERT INTO context_views_v3 VALUES(?, ?, ?, 1, NULL, '')`,
			"ctx-busy-recover", string(encoded), ws)
	})

	store, err := OpenViewStore(dbPath, viewsRoot, nil)
	if err != nil {
		t.Fatalf("OpenViewStore: %v", err)
	}
	defer func() { _ = store.Close() }()
	store.SetInstanceID("default-busy-inst")
	if _, err := store.db.Exec(`PRAGMA busy_timeout = 25`); err != nil {
		t.Fatalf("set busy_timeout: %v", err)
	}
	store.adoptBusyMaxAttempts = 5
	store.adoptBusyInitialWait = 25 * time.Millisecond
	store.adoptBusyMaxWait = 50 * time.Millisecond

	blockerDB, err := sqlitedb.Open(dbPath)
	if err != nil {
		t.Fatalf("open blocker db: %v", err)
	}
	defer func() { _ = blockerDB.Close() }()
	blockerTx, err := blockerDB.Begin()
	if err != nil {
		t.Fatalf("acquire blocker write lock: %v", err)
	}
	// Release the write lock after attempt 1 fails with SQLITE_BUSY so retry succeeds.
	released := make(chan struct{})
	go func() {
		time.Sleep(60 * time.Millisecond)
		_ = blockerTx.Rollback()
		close(released)
	}()

	adopted, err := store.AdoptLegacyInstanceViews(context.Background(), LegacyInstanceOwner{
		RunnerID: "run-busy", TenantIDs: []string{"ten-busy"},
	})
	<-released
	if err != nil {
		t.Fatalf("AdoptLegacyInstanceViews after brief write lock = %v, want nil", err)
	}
	if adopted != 1 {
		t.Fatalf("adopted = %d, want 1", adopted)
	}
	rec, err := store.CurrentView(context.Background(), "ctx-busy-recover", digest)
	if err != nil || rec.InstanceID != "default-busy-inst" {
		t.Fatalf("CurrentView after recovery = (%+v, %v)", rec, err)
	}
}

func TestAdoptLegacyInstanceViewsSQLiteBusyExhaustedAndCancel(t *testing.T) {
	root := t.TempDir()
	dbPath := filepath.Join(root, "context-views.sqlite")
	viewsRoot := filepath.Join(root, "context-views")

	_, digest := makeEmptyViewManifest("ctx-busy-exhausted", "rt-1")
	ws := contextWorkspace(viewsRoot, "ctx-busy-exhausted")
	if err := os.MkdirAll(ws, 0o700); err != nil {
		t.Fatal(err)
	}
	encoded, _ := json.Marshal(View{
		TenantID: "ten-busy", RunnerID: "run-busy", AgentID: "agent-busy",
		WorkspaceGrantID: "grant-1", ExecutionContextKey: "ctx-busy-exhausted",
		RuntimeInstanceID: "rt-1", ViewDigest: digest,
	})
	seedRawV0110Store(t, dbPath, viewsRoot, true, func(exec func(string, ...any)) {
		exec(`INSERT INTO context_views_v3 VALUES(?, ?, ?, 1, NULL, '')`,
			"ctx-busy-exhausted", string(encoded), ws)
	})

	store, err := OpenViewStore(dbPath, viewsRoot, nil)
	if err != nil {
		t.Fatalf("OpenViewStore: %v", err)
	}
	defer func() { _ = store.Close() }()
	store.SetInstanceID("default-busy-inst")
	if _, err := store.db.Exec(`PRAGMA busy_timeout = 20`); err != nil {
		t.Fatalf("set busy_timeout: %v", err)
	}
	store.adoptBusyMaxAttempts = 3
	store.adoptBusyInitialWait = 15 * time.Millisecond
	store.adoptBusyMaxWait = 30 * time.Millisecond

	blockerDB, err := sqlitedb.Open(dbPath)
	if err != nil {
		t.Fatalf("open blocker db: %v", err)
	}
	defer func() { _ = blockerDB.Close() }()
	blockerTx, err := blockerDB.Begin()
	if err != nil {
		t.Fatalf("acquire blocker write lock: %v", err)
	}
	defer func() { _ = blockerTx.Rollback() }()

	owner := LegacyInstanceOwner{RunnerID: "run-busy", TenantIDs: []string{"ten-busy"}}

	// 1. Sustained write lock past retry budget returns ErrContextStorage + ErrContextStorageBusy,
	// never ErrContextConflict or ErrContextViewInstanceConflict.
	adopted, err := store.AdoptLegacyInstanceViews(context.Background(), owner)
	if adopted != 0 {
		t.Fatalf("adopted under lock = %d, want 0", adopted)
	}
	if !errors.Is(err, ErrContextStorage) || !errors.Is(err, ErrContextStorageBusy) {
		t.Fatalf("exhausted busy err = %v, want ErrContextStorage + ErrContextStorageBusy", err)
	}
	if errors.Is(err, ErrContextConflict) || errors.Is(err, ErrContextViewInstanceConflict) {
		t.Fatalf("exhausted busy err MUST NOT match ErrContextConflict: %v", err)
	}

	// 2. Context cancellation during backoff returns context.Canceled immediately.
	cancelCtx, cancel := context.WithTimeout(context.Background(), 25*time.Millisecond)
	defer cancel()
	_, cancelErr := store.AdoptLegacyInstanceViews(cancelCtx, owner)
	if !errors.Is(cancelErr, context.DeadlineExceeded) {
		t.Fatalf("canceled busy err = %v, want context.DeadlineExceeded", cancelErr)
	}
	if errors.Is(cancelErr, ErrContextConflict) {
		t.Fatalf("deadline err MUST NOT match ErrContextConflict: %v", cancelErr)
	}

	// 3. Once the write lock is released, the very next call succeeds immediately.
	if err := blockerTx.Rollback(); err != nil {
		t.Fatalf("release blocker write lock: %v", err)
	}
	adopted, err = store.AdoptLegacyInstanceViews(context.Background(), owner)
	if err != nil || adopted != 1 {
		t.Fatalf("AdoptLegacyInstanceViews after unlock = (%d, %v), want (1, nil)", adopted, err)
	}
}

func TestIsLegacyUnownedInstanceConflictDistinguishesLegacyFromForeign(t *testing.T) {
	root := t.TempDir()
	dbPath := filepath.Join(root, "context-views.sqlite")
	viewsRoot := filepath.Join(root, "context-views")

	encode := func(tenantID, runnerID, agentID, key, digest string) string {
		raw, _ := json.Marshal(View{
			TenantID: tenantID, RunnerID: runnerID, AgentID: agentID,
			WorkspaceGrantID: "grant-1", ExecutionContextKey: key,
			RuntimeInstanceID: "rt-1", ViewDigest: digest,
		})
		return string(raw)
	}

	_, dOwnLegacy := makeEmptyViewManifest("ctx-own-legacy", "rt-1")
	_, dForeignInst := makeEmptyViewManifest("ctx-foreign-inst", "rt-1")
	_, dForeignTenant := makeEmptyViewManifest("ctx-foreign-tenant", "rt-1")
	_, dForeignRunner := makeEmptyViewManifest("ctx-foreign-runner", "rt-1")

	for _, key := range []string{"ctx-own-legacy", "ctx-foreign-inst", "ctx-foreign-tenant", "ctx-foreign-runner"} {
		if err := os.MkdirAll(contextWorkspace(viewsRoot, key), 0o700); err != nil {
			t.Fatal(err)
		}
	}

	seedRawV0110Store(t, dbPath, viewsRoot, true, func(exec func(string, ...any)) {
		exec(`INSERT INTO context_views_v3 VALUES(?, ?, ?, 1, NULL, '')`,
			"ctx-own-legacy", encode("ten-1", "run-1", "agent-1", "ctx-own-legacy", dOwnLegacy), contextWorkspace(viewsRoot, "ctx-own-legacy"))
		exec(`INSERT INTO context_views_v3 VALUES(?, ?, ?, 1, NULL, 'inst-foreign')`,
			"ctx-foreign-inst", encode("ten-1", "run-1", "agent-2", "ctx-foreign-inst", dForeignInst), contextWorkspace(viewsRoot, "ctx-foreign-inst"))
		exec(`INSERT INTO context_views_v3 VALUES(?, ?, ?, 1, NULL, '')`,
			"ctx-foreign-tenant", encode("ten-other", "run-1", "agent-3", "ctx-foreign-tenant", dForeignTenant), contextWorkspace(viewsRoot, "ctx-foreign-tenant"))
		exec(`INSERT INTO context_views_v3 VALUES(?, ?, ?, 1, NULL, '')`,
			"ctx-foreign-runner", encode("ten-1", "run-other", "agent-4", "ctx-foreign-runner", dForeignRunner), contextWorkspace(viewsRoot, "ctx-foreign-runner"))
	})

	store, err := OpenViewStore(dbPath, viewsRoot, nil)
	if err != nil {
		t.Fatalf("OpenViewStore: %v", err)
	}
	defer func() { _ = store.Close() }()

	// Instanced store checks.
	store.SetInstanceID("inst-local")

	_, err = store.Ensure(context.Background(), ViewRequest{
		TenantID: "ten-1", RunnerID: "run-1", AgentID: "agent-1",
		WorkspaceGrantID: "grant-1", ExecutionContextKey: "ctx-own-legacy",
		RuntimeInstanceID: "rt-1", ViewDigest: dOwnLegacy,
	}, ContentSource{})
	if !errors.Is(err, ErrContextConflict) || !errors.Is(err, ErrContextViewInstanceConflict) || !IsLegacyUnownedInstanceConflict(err) {
		t.Fatalf("own legacy row err = %v, want ErrContextViewInstanceConflict with IsLegacyUnownedInstanceConflict=true", err)
	}

	for _, tc := range []struct {
		name    string
		key     string
		agentID string
		digest  string
	}{
		{name: "explicit_foreign_instance", key: "ctx-foreign-inst", agentID: "agent-2", digest: dForeignInst},
		{name: "unowned_foreign_tenant", key: "ctx-foreign-tenant", agentID: "agent-3", digest: dForeignTenant},
		{name: "unowned_foreign_runner", key: "ctx-foreign-runner", agentID: "agent-4", digest: dForeignRunner},
	} {
		t.Run(tc.name, func(t *testing.T) {
			_, ensureErr := store.Ensure(context.Background(), ViewRequest{
				TenantID: "ten-1", RunnerID: "run-1", AgentID: tc.agentID,
				WorkspaceGrantID: "grant-1", ExecutionContextKey: tc.key,
				RuntimeInstanceID: "rt-1", ViewDigest: tc.digest,
			}, ContentSource{})
			if !errors.Is(ensureErr, ErrContextConflict) || !errors.Is(ensureErr, ErrContextViewInstanceConflict) {
				t.Fatalf("Ensure(%s) err = %v, want ErrContextViewInstanceConflict", tc.name, ensureErr)
			}
			if IsLegacyUnownedInstanceConflict(ensureErr) {
				t.Fatalf("Ensure(%s) MUST NOT set IsLegacyUnownedInstanceConflict: %v", tc.name, ensureErr)
			}
		})
	}

	// Uninstanced store encountering an instanced row MUST NOT be marked as adoptable legacy conflict.
	store.SetInstanceID("")
	_, err = store.Ensure(context.Background(), ViewRequest{
		TenantID: "ten-1", RunnerID: "run-1", AgentID: "agent-2",
		WorkspaceGrantID: "grant-1", ExecutionContextKey: "ctx-foreign-inst",
		RuntimeInstanceID: "rt-1", ViewDigest: dForeignInst,
	}, ContentSource{})
	if !errors.Is(err, ErrContextViewInstanceConflict) || IsLegacyUnownedInstanceConflict(err) {
		t.Fatalf("uninstanced store seeing instanced row err = %v, want non-legacy ErrContextViewInstanceConflict", err)
	}
}

func TestAdoptLegacyInstanceViewsBoundsWaitAndDoesNotBlockSnapshots(t *testing.T) {
	root := t.TempDir()
	dbPath := filepath.Join(root, "context-views.sqlite")
	viewsRoot := filepath.Join(root, "context-views")

	_, dOwned := makeEmptyViewManifest("ctx-already-owned", "rt-1")
	_, dLegacy := makeEmptyViewManifest("ctx-unowned-locked", "rt-2")
	for _, key := range []string{"ctx-already-owned", "ctx-unowned-locked"} {
		if err := os.MkdirAll(contextWorkspace(viewsRoot, key), 0o700); err != nil {
			t.Fatal(err)
		}
	}
	encode := func(agentID, key, rt, digest string) string {
		raw, _ := json.Marshal(View{
			TenantID: "ten-bound", RunnerID: "run-bound", AgentID: agentID,
			WorkspaceGrantID: "grant-1", ExecutionContextKey: key,
			RuntimeInstanceID: rt, ViewDigest: digest,
		})
		return string(raw)
	}
	seedRawV0110Store(t, dbPath, viewsRoot, true, func(exec func(string, ...any)) {
		exec(`INSERT INTO context_views_v3 VALUES(?, ?, ?, 1, NULL, 'inst-bound')`,
			"ctx-already-owned", encode("agent-owned", "ctx-already-owned", "rt-1", dOwned), contextWorkspace(viewsRoot, "ctx-already-owned"))
		exec(`INSERT INTO context_views_v3 VALUES(?, ?, ?, 1, NULL, '')`,
			"ctx-unowned-locked", encode("agent-legacy", "ctx-unowned-locked", "rt-2", dLegacy), contextWorkspace(viewsRoot, "ctx-unowned-locked"))
	})

	// Deliberately use production defaults (default 5000ms SQLite busy_timeout,
	// no test overrides on adopt retry/busy settings).
	store, err := OpenViewStore(dbPath, viewsRoot, nil)
	if err != nil {
		t.Fatalf("OpenViewStore: %v", err)
	}
	defer func() { _ = store.Close() }()
	store.SetInstanceID("inst-bound")

	var initialBusyTimeout int64
	if err := store.db.QueryRow(`PRAGMA busy_timeout`).Scan(&initialBusyTimeout); err != nil {
		t.Fatalf("read initial busy_timeout: %v", err)
	}
	if initialBusyTimeout != 5000 {
		t.Fatalf("initial busy_timeout = %d, want 5000", initialBusyTimeout)
	}

	blockerDB, err := sqlitedb.Open(dbPath)
	if err != nil {
		t.Fatalf("open blocker db: %v", err)
	}
	defer func() { _ = blockerDB.Close() }()
	blockerTx, err := blockerDB.Begin()
	if err != nil {
		t.Fatalf("acquire blocker write lock: %v", err)
	}
	defer func() { _ = blockerTx.Rollback() }()

	owner := LegacyInstanceOwner{RunnerID: "run-bound", TenantIDs: []string{"ten-bound"}}

	// 1. Short 120ms deadline under active SQLite write lock MUST return
	// promptly (< 500ms, never dragging to 5s) while concurrent
	// AgentContextSnapshots calls also complete promptly (< 500ms).
	shortCtx, cancel := context.WithTimeout(context.Background(), 120*time.Millisecond)
	defer cancel()

	type adoptResult struct {
		elapsed time.Duration
		err     error
	}
	adoptCh := make(chan adoptResult, 1)
	go func() {
		started := time.Now()
		_, adoptErr := store.AdoptLegacyInstanceViews(shortCtx, owner)
		adoptCh <- adoptResult{elapsed: time.Since(started), err: adoptErr}
	}()

	// Stagger slightly so AdoptLegacyInstanceViews is actively inside its
	// SQLite busy wait, then verify AgentContextSnapshots is not stalled.
	time.Sleep(10 * time.Millisecond)
	for i := range 3 {
		snapStart := time.Now()
		snaps, snapErr := store.AgentContextSnapshots(context.Background())
		snapElapsed := time.Since(snapStart)
		if snapErr != nil {
			t.Fatalf("concurrent AgentContextSnapshots[%d]: %v", i, snapErr)
		}
		if len(snaps) != 1 || snaps[0].ExecutionContextKey != "ctx-already-owned" {
			t.Fatalf("concurrent AgentContextSnapshots[%d] = %+v, want [ctx-already-owned]", i, snaps)
		}
		if snapElapsed >= 500*time.Millisecond {
			t.Fatalf("concurrent AgentContextSnapshots[%d] blocked for %v, want < 500ms", i, snapElapsed)
		}
	}

	res := <-adoptCh
	if res.elapsed >= 500*time.Millisecond {
		t.Fatalf("AdoptLegacyInstanceViews(120ms deadline) took %v, want < 500ms", res.elapsed)
	}
	if !errors.Is(res.err, context.DeadlineExceeded) && !errors.Is(res.err, ErrContextStorageBusy) {
		t.Fatalf("AdoptLegacyInstanceViews(120ms deadline) err = %v, want DeadlineExceeded or ErrContextStorageBusy", res.err)
	}
	if errors.Is(res.err, ErrContextConflict) {
		t.Fatalf("AdoptLegacyInstanceViews(120ms deadline) MUST NOT return ErrContextConflict: %v", res.err)
	}

	// 2. Even without a short deadline, an exhausting AdoptLegacyInstanceViews
	// retry loop must never stall concurrent AgentContextSnapshots and must
	// cleanly restore the pooled connection's PRAGMA busy_timeout.
	noDeadlineCh := make(chan adoptResult, 1)
	go func() {
		started := time.Now()
		_, adoptErr := store.AdoptLegacyInstanceViews(context.Background(), owner)
		noDeadlineCh <- adoptResult{elapsed: time.Since(started), err: adoptErr}
	}()
	time.Sleep(15 * time.Millisecond)
	snapStart := time.Now()
	snaps, snapErr := store.AgentContextSnapshots(context.Background())
	snapElapsed := time.Since(snapStart)
	if snapErr != nil || len(snaps) != 1 || snaps[0].ExecutionContextKey != "ctx-already-owned" {
		t.Fatalf("concurrent AgentContextSnapshots during no-deadline adopt = (%+v, %v)", snaps, snapErr)
	}
	if snapElapsed >= 500*time.Millisecond {
		t.Fatalf("concurrent AgentContextSnapshots during no-deadline adopt blocked for %v, want < 500ms", snapElapsed)
	}
	noDeadlineRes := <-noDeadlineCh
	if !errors.Is(noDeadlineRes.err, ErrContextStorage) || !errors.Is(noDeadlineRes.err, ErrContextStorageBusy) {
		t.Fatalf("no-deadline adopt err = %v, want ErrContextStorage + ErrContextStorageBusy", noDeadlineRes.err)
	}
	if errors.Is(noDeadlineRes.err, ErrContextConflict) {
		t.Fatalf("no-deadline adopt MUST NOT return ErrContextConflict: %v", noDeadlineRes.err)
	}

	// 3. Pooled connection's original PRAGMA busy_timeout must be cleanly
	// restored with zero pragma pollution.
	var afterBusyTimeout int64
	if err := store.db.QueryRow(`PRAGMA busy_timeout`).Scan(&afterBusyTimeout); err != nil {
		t.Fatalf("read busy_timeout after adopt: %v", err)
	}
	if afterBusyTimeout != initialBusyTimeout {
		t.Fatalf("busy_timeout after adopt = %d, want restored %d", afterBusyTimeout, initialBusyTimeout)
	}

	// 4. Releasing the lock allows immediate adoption and snapshot visibility.
	if err := blockerTx.Rollback(); err != nil {
		t.Fatalf("release blocker write lock: %v", err)
	}
	adopted, err := store.AdoptLegacyInstanceViews(context.Background(), owner)
	if err != nil || adopted != 1 {
		t.Fatalf("AdoptLegacyInstanceViews after unlock = (%d, %v), want (1, nil)", adopted, err)
	}
	snapsAfter, err := store.AgentContextSnapshots(context.Background())
	if err != nil || len(snapsAfter) != 2 {
		t.Fatalf("AgentContextSnapshots after adopt = (%d, %v), want (2, nil)", len(snapsAfter), err)
	}
}
