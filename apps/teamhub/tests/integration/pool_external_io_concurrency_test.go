package integration_test

import (
	"bytes"
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	artifactstore "github.com/simplexai-labs/linger/apps/teamhub/internal/artifact"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/composio"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/document"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/externalsource"
	teamhubinternal "github.com/simplexai-labs/linger/contracts-go/teamhubinternal"
)

func openLimitedPool(t *testing.T, databaseURL string, maxConns int32) *pgxpool.Pool {
	t.Helper()
	poolConfig, err := pgxpool.ParseConfig(databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	poolConfig.MaxConns = maxConns
	pool, err := pgxpool.NewWithConfig(t.Context(), poolConfig)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	return pool
}

func withPoolMaxConnsParam(t *testing.T, rawURL string, maxConns string) string {
	t.Helper()
	parsed, err := url.Parse(rawURL)
	if err != nil {
		t.Fatal(err)
	}
	query := parsed.Query()
	query.Set("pool_max_conns", maxConns)
	parsed.RawQuery = query.Encode()
	return parsed.String()
}

// TestVoiceLiveExecuteToolCallsDoNotSelfDeadlockSmallPool verifies that
// concurrent Voice Live tool calls carrying different document_ids do not pin
// PostgreSQL transactions/connections across nested pool queries and slow
// external HTTP calls on a 2-connection pool.
func TestVoiceLiveExecuteToolCallsDoNotSelfDeadlockSmallPool(t *testing.T) {
	allowParallelIntegrationTest(t)
	var computes atomic.Int32
	var slowEntered atomic.Int32
	bothInFlight := make(chan struct{})
	var bothOnce sync.Once
	var delayRenames atomic.Bool
	replaced := make(chan string, 64)
	var bodies *pgxpool.Pool
	baseRuntime := canvasRuntime(t, &computes, replaced, func() *pgxpool.Pool { return bodies })
	proxyServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if delayRenames.Load() && strings.HasSuffix(r.URL.Path, "/apply") {
			if slowEntered.Add(1) >= 2 {
				bothOnce.Do(func() { close(bothInFlight) })
			}
			select {
			case <-bothInFlight:
			case <-time.After(10 * time.Second):
			case <-r.Context().Done():
				return
			}
			time.Sleep(500 * time.Millisecond)
		}
		proxyReq, err := http.NewRequestWithContext(r.Context(), r.Method, baseRuntime.URL+r.URL.RequestURI(), r.Body)
		if err != nil {
			http.Error(w, err.Error(), http.StatusInternalServerError)
			return
		}
		proxyReq.Header = r.Header.Clone()
		resp, err := baseRuntime.Client().Do(proxyReq)
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadGateway)
			return
		}
		defer resp.Body.Close()
		var buf bytes.Buffer
		_, _ = buf.ReadFrom(resp.Body)
		for k, vals := range resp.Header {
			for _, v := range vals {
				w.Header().Add(k, v)
			}
		}
		w.WriteHeader(resp.StatusCode)
		_, _ = w.Write(buf.Bytes())
	}))
	registerIntegrationServerCleanup(t, proxyServer)

	env, _, _, sessionID := newVoiceLiveRoom(t, func(cfg *config.Config) {
		cfg.DatabaseURL = withPoolMaxConnsParam(t, cfg.DatabaseURL, "2")
		cfg.RoomDocument.RuntimeURL = proxyServer.URL
	})
	bodies = env.pool

	callTool := func(turnID, callID, name string, arguments map[string]any) map[string]any {
		encoded, _ := json.Marshal(arguments)
		var result teamhubinternal.VoiceLiveToolResult
		decode(t, voiceRuntimeCall(t, env, http.MethodPost, "/internal/v1/voice/live-tool-calls", map[string]any{
			"voice_session_id": sessionID, "turn_id": turnID, "call_id": callID, "name": name, "arguments": string(encoded),
		}, http.StatusOK), &result)
		var output map[string]any
		if err := json.Unmarshal([]byte(result.Output), &output); err != nil {
			t.Fatalf("%s output=%s", callID, result.Output)
		}
		return output
	}

	docA, _ := callTool("lt_open_a", "open-a", "create_document", map[string]any{"title": "Doc A", "content": "Body A"})["document_id"].(string)
	docB, _ := callTool("lt_open_b", "open-b", "create_document", map[string]any{"title": "Doc B", "content": "Body B"})["document_id"].(string)
	if docA == "" || docB == "" {
		t.Fatalf("failed to create documents: docA=%q docB=%q", docA, docB)
	}

	delayRenames.Store(true)
	var wg sync.WaitGroup
	results := make([]map[string]any, 2)
	for i, tc := range []struct {
		callID, docID, title string
	}{
		{"rename-a", docA, "Doc A Renamed"},
		{"rename-b", docB, "Doc B Renamed"},
	} {
		wg.Add(1)
		go func(idx int, callID, docID, title string) {
			defer wg.Done()
			results[idx] = callTool("lt_concurrent", callID, "rename_document", map[string]any{
				"document_id": docID, "title": title,
			})
		}(i, tc.callID, tc.docID, tc.title)
	}

	// Wait until both rename tool calls are concurrently inside the slow external
	// runtime HTTP call, then confirm /healthz still succeeds on the 2-conn pool.
	select {
	case <-bothInFlight:
	case <-time.After(15 * time.Second):
		t.Fatal("concurrent voice live tool calls did not both enter runtime HTTP call (possible pool deadlock)")
	}
	healthResp, err := http.Get(env.server.URL + "/healthz")
	if err != nil {
		t.Fatalf("/healthz failed during concurrent live tool calls: %v", err)
	}
	_ = healthResp.Body.Close()
	if healthResp.StatusCode != http.StatusOK {
		t.Fatalf("/healthz status=%d want 200 during concurrent live tool calls", healthResp.StatusCode)
	}

	wg.Wait()
	for i, res := range results {
		if res["status"] != "renamed" {
			t.Fatalf("rename[%d]=%v want status=renamed", i, res)
		}
	}
	if countRows(t, env, `SELECT count(*) FROM documents WHERE id=$1 AND title='Doc A Renamed'`, docA) != 1 ||
		countRows(t, env, `SELECT count(*) FROM documents WHERE id=$1 AND title='Doc B Renamed'`, docB) != 1 {
		t.Fatal("renamed titles were not persisted")
	}
}

// TestNativeImportMigrationWorkerDoesNotDeadlockSmallPool verifies that two
// concurrent NativeImportMigrationWorker runs with embedded image assets and
// 500ms runtime.Import latency complete without self-deadlocking a MaxConns=2
// connection pool.
func TestNativeImportMigrationWorkerDoesNotDeadlockSmallPool(t *testing.T) {
	allowParallelIntegrationTest(t)
	ctx := t.Context()
	databaseURL := newIntegrationDatabase(t)
	adminPool := openLimitedPool(t, databaseURL, 4)

	objects, err := artifactstore.NewLocalStore(t.TempDir(), 50<<20)
	if err != nil {
		t.Fatal(err)
	}
	const encodedPNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aX1cAAAAASUVORK5CYII="
	sourceA := []byte("# Doc A\n\n![imgA](data:image/png;base64," + encodedPNG + ")")
	sourceB := []byte("# Doc B\n\n![imgB](data:image/png;base64," + encodedPNG + ")")

	seedPendingImport := func(docID, verID, filename string, content []byte) {
		t.Helper()
		obj, putErr := objects.Put(ctx, bytes.NewReader(content))
		if putErr != nil {
			t.Fatal(putErr)
		}
		if _, execErr := adminPool.Exec(ctx, `
			INSERT INTO documents(id,tenant_id,title,format,owner_actor_id,owner_actor_kind,creator_actor_id,creator_actor_kind,status)
			VALUES($1,$2,$3,'markdown','actor_acme_alice','human','actor_acme_alice','human','active')
		`, docID, acmeTenant, filename); execErr != nil {
			t.Fatal(execErr)
		}
		if _, execErr := adminPool.Exec(ctx, `
			INSERT INTO document_versions(id,tenant_id,document_id,version_number,filename,representation_format,media_type,size_bytes,sha256,content_object_id,source,created_by_actor_id)
			VALUES($1,$2,$3,1,$4,'markdown','text/markdown',$5,$6,$7,'ordinary_upload','actor_acme_alice')
		`, verID, acmeTenant, docID, filename, obj.Size, hex.EncodeToString(obj.SHA256[:]), obj.Key); execErr != nil {
			t.Fatal(execErr)
		}
		if _, execErr := adminPool.Exec(ctx, `
			UPDATE documents SET current_version_id=$2,native_import_status='pending',native_import_source_version_id=$2 WHERE id=$1
		`, docID, verID); execErr != nil {
			t.Fatal(execErr)
		}
	}
	seedPendingImport("doc_ni_a", "ver_ni_a", "alpha.md", sourceA)
	seedPendingImport("doc_ni_b", "ver_ni_b", "beta.md", sourceB)

	smallPool := openLimitedPool(t, databaseURL, 2)
	var inImport atomic.Int32
	bothInImport := make(chan struct{})
	var bothOnce sync.Once
	releaseImport := make(chan struct{})
	materializer := func(importCtx context.Context, in document.ImportRequest) (document.ImportedState, error) {
		if inImport.Add(1) >= 2 {
			bothOnce.Do(func() { close(bothInImport) })
		}
		select {
		case <-releaseImport:
		case <-time.After(15 * time.Second):
			return document.ImportedState{}, errors.New("timed out waiting for releaseImport")
		case <-importCtx.Done():
			return document.ImportedState{}, importCtx.Err()
		}
		time.Sleep(500 * time.Millisecond)
		state := []byte("imported:" + in.OperationID)
		return document.ImportedState{
			StateBytes: state, StateBytesSHA256: unifiedDocumentDigest(state), StateVector: []byte{1},
			FullStateFingerprint: unifiedDocumentDigest(state), StateHashVersion: 1,
			CompleteAssetIDs: append([]string(nil), in.AllowedAssetIDs...), CompleteThreadIDs: []string{},
		}, nil
	}

	service := document.NewWithRuntime(smallPool, documentRuntimeStub{importer: materializer}, objects)
	service.ConfigureAssets(document.AssetOptions{StorageReserveBytes: 1})
	worker := document.NewNativeImportMigrationWorker(service)

	var wg sync.WaitGroup
	errs := make([]error, 2)
	worked := make([]bool, 2)
	for i, docID := range []string{"doc_ni_a", "doc_ni_b"} {
		wg.Add(1)
		go func(idx int, id string) {
			defer wg.Done()
			worked[idx], errs[idx] = worker.RunDocument(ctx, id)
		}(i, docID)
	}
	select {
	case <-bothInImport:
	case <-time.After(15 * time.Second):
		close(releaseImport)
		t.Fatal("concurrent native imports did not both enter runtime.Import (possible pool deadlock)")
	}
	if acquired := smallPool.Stat().AcquiredConns(); acquired != 0 {
		close(releaseImport)
		t.Fatalf("acquired pool connections during runtime.Import=%d want 0", acquired)
	}
	if err := smallPool.Ping(ctx); err != nil {
		close(releaseImport)
		t.Fatalf("smallPool.Ping failed during concurrent native imports: %v", err)
	}
	close(releaseImport)
	wg.Wait()

	for i := range errs {
		if errs[i] != nil || !worked[i] {
			t.Fatalf("native import[%d]: worked=%t err=%v", i, worked[i], errs[i])
		}
	}
	for _, docID := range []string{"doc_ni_a", "doc_ni_b"} {
		var status, format string
		var assets int
		if err := adminPool.QueryRow(ctx, `SELECT d.native_import_status,d.format,(SELECT count(*) FROM document_assets WHERE document_id=d.id AND status='available') FROM documents d WHERE d.id=$1`, docID).Scan(&status, &format, &assets); err != nil {
			t.Fatal(err)
		}
		if status != "completed" || format != "blocknote" || assets != 1 {
			t.Fatalf("%s: status=%s format=%s assets=%d", docID, status, format, assets)
		}
	}
}

// TestDocumentDuplicateDoesNotHoldTxAcrossExternalIOOnSmallPool verifies that
// concurrent Document.Duplicate calls with assets and 500ms runtime.Import
// latency do not hold database transactions/connections across object copies or
// Runtime HTTP calls on a MaxConns=2 pool.
func TestDocumentDuplicateDoesNotHoldTxAcrossExternalIOOnSmallPool(t *testing.T) {
	allowParallelIntegrationTest(t)
	ctx := t.Context()
	databaseURL := newIntegrationDatabase(t)
	adminPool := openLimitedPool(t, databaseURL, 4)

	objectRoot := t.TempDir()
	objects, err := artifactstore.NewLocalStore(objectRoot, 50<<20)
	if err != nil {
		t.Fatal(err)
	}
	seedNativeDocWithAsset := func(docID, revID, assetID, title string, assetPayload []byte) {
		t.Helper()
		obj, putErr := objects.Put(ctx, bytes.NewReader(assetPayload))
		if putErr != nil {
			t.Fatal(putErr)
		}
		sha := hex.EncodeToString(obj.SHA256[:])
		manifest, _ := json.Marshal([]map[string]any{{"asset_id": assetID, "sha256": sha, "size_bytes": obj.Size}})
		state := []byte("state-" + docID)
		stateSHA := unifiedDocumentDigest(state)
		if _, execErr := adminPool.Exec(ctx, `
			INSERT INTO documents(id,tenant_id,title,format,native_representation_format,owner_actor_id,owner_actor_kind,creator_actor_id,creator_actor_kind,status)
			VALUES($1,$2,$3,'blocknote','markdown','actor_acme_alice','human','actor_acme_alice','human','active')
		`, docID, acmeTenant, title); execErr != nil {
			t.Fatal(execErr)
		}
		if _, execErr := adminPool.Exec(ctx, `
			INSERT INTO document_placements(id,tenant_id,scope_kind,owner_human_actor_id,node_kind,document_id,sort_key)
			VALUES('pl_'||$1,$2,'personal','actor_acme_alice','document',$1,$1)
		`, docID, acmeTenant); execErr != nil {
			t.Fatal(execErr)
		}
		if _, execErr := adminPool.Exec(ctx, `
			INSERT INTO document_assets(id,tenant_id,document_id,filename,media_type,sha256,size_bytes,content_object_id,status)
			VALUES($1,$2,$3,'asset.bin','application/octet-stream',$4,$5,$6,'available')
		`, assetID, acmeTenant, docID, sha, obj.Size, obj.Key); execErr != nil {
			t.Fatal(execErr)
		}
		if _, execErr := adminPool.Exec(ctx, `
			INSERT INTO document_revisions(id,tenant_id,document_id,persisted_seq,state_vector,full_state_fingerprint,state_bytes,state_bytes_sha256,asset_manifest,thread_manifest,created_by_actor_id)
			VALUES($1,$2,$3,0,'\x01',$4,$5,$4,$6::jsonb,ARRAY[]::text[],'actor_acme_alice')
		`, revID, acmeTenant, docID, stateSHA, state, string(manifest)); execErr != nil {
			t.Fatal(execErr)
		}
		if _, execErr := adminPool.Exec(ctx, `
			INSERT INTO document_bodies(document_id,seq,state,state_vector,asset_ids,thread_ids,last_editor_ids)
			VALUES($1,0,$2,'\x01',ARRAY[$3],ARRAY[]::text[],ARRAY['actor_acme_alice'])
		`, docID, state, assetID); execErr != nil {
			t.Fatal(execErr)
		}
	}
	seedNativeDocWithAsset("doc_dup_a", "rev_dup_a", "asset_dup_a", "Alpha", []byte("alpha-asset-bytes"))
	seedNativeDocWithAsset("doc_dup_b", "rev_dup_b", "asset_dup_b", "Beta", []byte("beta-asset-bytes"))

	smallPool := openLimitedPool(t, databaseURL, 2)
	var inImport atomic.Int32
	bothInImport := make(chan struct{})
	var bothOnce sync.Once
	releaseImport := make(chan struct{})
	importer := func(importCtx context.Context, in document.ImportRequest) (document.ImportedState, error) {
		if inImport.Add(1) >= 2 {
			bothOnce.Do(func() { close(bothInImport) })
		}
		select {
		case <-releaseImport:
		case <-time.After(15 * time.Second):
			return document.ImportedState{}, errors.New("timed out waiting for releaseImport")
		case <-importCtx.Done():
			return document.ImportedState{}, importCtx.Err()
		}
		time.Sleep(500 * time.Millisecond)
		state := []byte("copied:" + in.OperationID)
		stateSHA := unifiedDocumentDigest(state)
		return document.ImportedState{
			StateBytes: state, StateBytesSHA256: stateSHA, StateVector: []byte{2},
			FullStateFingerprint: stateSHA, StateHashVersion: 1,
			CompleteAssetIDs: []string{in.AssetMappings[0].TargetAssetID}, CompleteThreadIDs: []string{},
		}, nil
	}

	service := document.NewWithRuntime(smallPool, documentRuntimeStub{importer: importer}, objects)
	var wg sync.WaitGroup
	results := make([]document.DuplicateDocumentResult, 2)
	errs := make([]error, 2)
	for i, docID := range []string{"doc_dup_a", "doc_dup_b"} {
		wg.Add(1)
		go func(idx int, id string) {
			defer wg.Done()
			results[idx], errs[idx] = service.Duplicate(ctx, document.DuplicateDocumentInput{
				AccountID: "account_alice", DocumentID: id,
			})
		}(i, docID)
	}
	select {
	case <-bothInImport:
	case <-time.After(15 * time.Second):
		close(releaseImport)
		t.Fatal("concurrent duplicates did not both enter runtime.Import (possible pool deadlock)")
	}
	if acquired := smallPool.Stat().AcquiredConns(); acquired != 0 {
		close(releaseImport)
		t.Fatalf("acquired pool connections during Duplicate runtime.Import=%d want 0", acquired)
	}
	if err := smallPool.Ping(ctx); err != nil {
		close(releaseImport)
		t.Fatalf("smallPool.Ping failed during concurrent duplicates: %v", err)
	}
	close(releaseImport)
	wg.Wait()

	for i := range errs {
		if errs[i] != nil || results[i].Document.ID == "" {
			t.Fatalf("duplicate[%d]: result=%+v err=%v", i, results[i], errs[i])
		}
	}

	// Verify failed runtime import still cleans up newly copied objects.
	beforeEntries, err := os.ReadDir(objectRoot)
	if err != nil {
		t.Fatal(err)
	}
	failingService := document.NewWithRuntime(smallPool, documentRuntimeStub{importer: func(context.Context, document.ImportRequest) (document.ImportedState, error) {
		return document.ImportedState{}, errors.New("boom")
	}}, objects)
	if _, err := failingService.Duplicate(ctx, document.DuplicateDocumentInput{
		AccountID: "account_alice", DocumentID: "doc_dup_a",
	}); !errors.Is(err, document.ErrRuntimeUnavailable) {
		t.Fatalf("failing duplicate err=%v want ErrRuntimeUnavailable", err)
	}
	afterEntries, err := os.ReadDir(objectRoot)
	if err != nil {
		t.Fatal(err)
	}
	if len(afterEntries) != len(beforeEntries) {
		t.Fatalf("failed Duplicate leaked copied objects: before=%d after=%d", len(beforeEntries), len(afterEntries))
	}
}

// TestExternalSourceDoesNotDeadlockSmallPoolAndCleansUpOrphanLinks verifies:
//  1. Concurrent CreateConnection calls (including ensureAuthConfig + 500ms
//     CreateConnectionLink) hold 0 pool connections across HTTP on MaxConns=2.
//  2. A CreateReauthorization whose row revision changes during CreateConnectionLink
//     fails with ErrStaleRevision and enqueues CleanupArgs to revoke the orphan.
//  3. Two concurrent connection reconcile checks run cleanly on a MaxConns=2 pool
//     without self-deadlocking on resolveUpstreamBinding or final DB writes.
func TestExternalSourceDoesNotDeadlockSmallPoolAndCleansUpOrphanLinks(t *testing.T) {
	allowParallelIntegrationTest(t)
	ctx := t.Context()
	databaseURL := newIntegrationDatabase(t)
	adminPool := openLimitedPool(t, databaseURL, 6)
	smallPool := openLimitedPool(t, databaseURL, 2)

	fake := newFakeComposio(t)
	var linkCalls atomic.Int32
	bothLinksInFlight := make(chan struct{})
	var bothLinksOnce sync.Once
	releaseLinks := make(chan struct{})
	var delayLinks atomic.Bool
	delayLinks.Store(true)

	fake.setIntercept(func(_ http.ResponseWriter, r *http.Request) bool {
		if delayLinks.Load() && r.Method == http.MethodPost && r.URL.Path == "/api/v3.1/connected_accounts/link" {
			if linkCalls.Add(1) >= 2 {
				bothLinksOnce.Do(func() { close(bothLinksInFlight) })
			}
			select {
			case <-releaseLinks:
			case <-time.After(15 * time.Second):
			case <-r.Context().Done():
				return false
			}
			time.Sleep(500 * time.Millisecond)
		}
		return false
	})

	provider := &countedConnectionGmail{fakeGmailProvider: &fakeGmailProvider{identityEmail: "alice@example.test"}}
	service := fake.externalSources(t, smallPool, provider)

	// 1. Two concurrent CreateConnection calls on MaxConns=2 with 500ms HTTP delay.
	var wg sync.WaitGroup
	conns := make([]externalsource.Connection, 2)
	errs := make([]error, 2)
	for i, appKey := range []string{"gmail", "slack"} {
		wg.Add(1)
		go func(idx int, key string) {
			defer wg.Done()
			conns[idx], errs[idx] = service.CreateConnection(ctx, "account_alice", key)
		}(i, appKey)
	}
	select {
	case <-bothLinksInFlight:
	case <-time.After(15 * time.Second):
		close(releaseLinks)
		t.Fatal("concurrent CreateConnection calls did not overlap in HTTP")
	}
	// Both goroutines are concurrently inside CreateConnectionLink HTTP; zero
	// connections from smallPool may be held during external HTTP.
	if acquired := smallPool.Stat().AcquiredConns(); acquired != 0 {
		close(releaseLinks)
		t.Fatalf("acquired pool connections while both CreateConnection HTTP calls in flight=%d want 0", acquired)
	}
	if err := smallPool.Ping(ctx); err != nil {
		close(releaseLinks)
		t.Fatalf("smallPool.Ping failed while two CreateConnection HTTP calls were in flight: %v", err)
	}
	close(releaseLinks)
	wg.Wait()
	for i := range errs {
		if errs[i] != nil || conns[i].ID == "" {
			t.Fatalf("CreateConnection[%d]: conn=%+v err=%v", i, conns[i], errs[i])
		}
	}

	// 2. CreateReauthorization whose row revision changes while CreateConnectionLink
	// is in flight must return ErrStaleRevision and asynchronously revoke the orphan.
	delayLinks.Store(false)
	gmailConn := conns[0]
	if _, err := adminPool.Exec(ctx, `UPDATE external_connections SET status='expired',active_since=now(),remote_principal_key='gmail:alice@example.test',identity_label='alice@example.test' WHERE id=$1`, gmailConn.ID); err != nil {
		t.Fatal(err)
	}
	var bumpedOnce sync.Once
	fake.setIntercept(func(_ http.ResponseWriter, r *http.Request) bool {
		if r.Method == http.MethodPost && r.URL.Path == "/api/v3.1/connected_accounts/link" {
			bumpedOnce.Do(func() {
				_, _ = adminPool.Exec(ctx, `UPDATE external_connections SET revision=revision+1 WHERE id=$1`, gmailConn.ID)
			})
		}
		return false
	})
	if _, err := service.CreateReauthorization(ctx, "account_alice", gmailConn.ID, gmailConn.Revision); !errors.Is(err, externalsource.ErrStaleRevision) {
		t.Fatalf("CreateReauthorization after concurrent revision bump err=%v want ErrStaleRevision", err)
	}
	var orphanUpstream string
	if err := adminPool.QueryRow(ctx, `SELECT upstream_id FROM external_connection_upstreams WHERE revoke_requested_at IS NOT NULL ORDER BY created_at DESC LIMIT 1`).Scan(&orphanUpstream); err != nil || orphanUpstream == "" {
		t.Fatalf("orphan upstream not recorded with revoke_requested_at: upstream=%q err=%v", orphanUpstream, err)
	}

	// 3. Two concurrent reconcile checks on MaxConns=2 + orphan cleanup worker.
	fake.seedAccount(t, adminPool, "up_reconcile_1", "account_alice", "gmail", composio.ConnectionActive)
	fake.seedAccount(t, adminPool, "up_reconcile_2", "account_alice", "gmail", composio.ConnectionActive)
	if _, err := adminPool.Exec(ctx, `
		INSERT INTO external_connections(id,account_id,provider,upstream_connection_id,status,identity_label,remote_principal_key,next_status_check_at)
		VALUES
		  ('conn_rec_1','account_alice','gmail','up_reconcile_1','active','a@example.test','gmail:a@example.test',now()),
		  ('conn_rec_2','account_alice','gmail','up_reconcile_2','active','b@example.test','gmail:b@example.test',now())
	`); err != nil {
		t.Fatal(err)
	}

	var statusCalls atomic.Int32
	bothStatusInFlight := make(chan struct{})
	var bothStatusOnce sync.Once
	fake.setIntercept(func(_ http.ResponseWriter, r *http.Request) bool {
		if r.Method == http.MethodGet && (strings.HasSuffix(r.URL.Path, "/up_reconcile_1") || strings.HasSuffix(r.URL.Path, "/up_reconcile_2")) {
			if statusCalls.Add(1) >= 2 {
				bothStatusOnce.Do(func() { close(bothStatusInFlight) })
			}
			select {
			case <-bothStatusInFlight:
			case <-time.After(10 * time.Second):
			case <-r.Context().Done():
				return false
			}
			time.Sleep(500 * time.Millisecond)
		}
		return false
	})

	if err := service.EnqueueDueConnectionReconciles(ctx); err != nil {
		t.Fatal(err)
	}
	// Run River workers on adminPool while service executes every check/cleanup DB
	// call against smallPool (MaxConns=2).
	stopJobs := startExternalJobs(t, adminPool, service)
	defer stopJobs()

	select {
	case <-bothStatusInFlight:
	case <-time.After(15 * time.Second):
		t.Fatal("two concurrent connection reconciles did not overlap in Composio HTTP on MaxConns=2")
	}
	if !waitForExternalSource(func() bool {
		var checked int
		_ = adminPool.QueryRow(ctx, `SELECT count(*) FROM external_connections WHERE id IN ('conn_rec_1','conn_rec_2') AND status_checked_at IS NOT NULL`).Scan(&checked)
		return checked == 2 && slices.Contains(fake.revokedAccounts(), orphanUpstream)
	}) {
		t.Fatalf("concurrent reconciles or orphan revoke did not finish: revoked=%v want %q", fake.revokedAccounts(), orphanUpstream)
	}
}
