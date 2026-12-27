package integration_test

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/document"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

func TestRunTokenDocumentWritesEndToEnd(t *testing.T) {
	allowParallelIntegrationTest(t)

	var (
		runtimeMu        sync.Mutex
		runtimePool      *pgxpool.Pool
		applyCalls       atomic.Int32
		lastApplyAssets  []string
		projectionOutput = []byte("# Run Token Comment Replacement\n")
	)

	// Custom fake Document Runtime HTTP server that supports import, apply
	// (advancing document_bodies in PostgreSQL just like the real Node
	// runtime), and markdown export.
	customRuntime := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		if req.Method != http.MethodPost {
			http.NotFound(w, req)
			return
		}
		if req.Header.Get("Authorization") != "Bearer "+nodeServicesInternalToken {
			http.Error(w, `{"code":"unauthenticated","message":"invalid token","retryable":false}`, http.StatusUnauthorized)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		switch {
		case req.URL.Path == "/internal/v1/documents/import":
			stateBytes := []byte{1, 2, 3, 4}
			digest := sha256.Sum256(stateBytes)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"state_bytes":        base64.StdEncoding.EncodeToString(stateBytes),
				"bytes_sha256":       hex.EncodeToString(digest[:]),
				"state_vector":       "AA==",
				"state_hash":         hex.EncodeToString(digest[:]),
				"state_hash_version": 1,
				"complete_references": map[string]any{
					"document_asset_ids":  []string{},
					"document_thread_ids": []string{},
				},
				"warnings": []string{},
			})
		case req.URL.Path == "/internal/v1/documents/export":
			var exportReq struct {
				State struct {
					CompleteReferences struct {
						DocumentAssetIDs  []string `json:"document_asset_ids"`
						DocumentThreadIDs []string `json:"document_thread_ids"`
					} `json:"complete_references"`
				} `json:"state"`
			}
			if err := json.NewDecoder(req.Body).Decode(&exportReq); err != nil {
				http.Error(w, `{"code":"invalid_request","message":"invalid export","retryable":false}`, http.StatusBadRequest)
				return
			}
			digest := sha256.Sum256(projectionOutput)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"media_type": "text/markdown",
				"bytes":      base64.StdEncoding.EncodeToString(projectionOutput),
				"size_bytes": len(projectionOutput),
				"sha256":     hex.EncodeToString(digest[:]),
				"complete_references": map[string]any{
					"document_asset_ids":  exportReq.State.CompleteReferences.DocumentAssetIDs,
					"document_thread_ids": exportReq.State.CompleteReferences.DocumentThreadIDs,
				},
				"warnings": []string{},
			})
		case strings.HasPrefix(req.URL.Path, "/internal/v1/documents/") && strings.HasSuffix(req.URL.Path, "/apply"):
			docID := strings.TrimSuffix(strings.TrimPrefix(req.URL.Path, "/internal/v1/documents/"), "/apply")
			var applyReq struct {
				ActorID     string `json:"actor_id"`
				ExpectedSeq *int64 `json:"expected_seq"`
				Change      *struct {
					Kind                    string            `json:"kind"`
					CurrentTitle            string            `json:"current_title"`
					AllowedDocumentAssetIDs []string          `json:"allowed_document_asset_ids"`
					Operations              []json.RawMessage `json:"operations"`
				} `json:"change"`
			}
			if err := json.NewDecoder(req.Body).Decode(&applyReq); err != nil {
				http.Error(w, `{"code":"invalid_request","message":"invalid apply","retryable":false}`, http.StatusBadRequest)
				return
			}
			runtimeMu.Lock()
			pool := runtimePool
			runtimeMu.Unlock()

			var seq int64
			var existingThreads []string
			if err := pool.QueryRow(req.Context(), `SELECT seq,thread_ids FROM document_bodies WHERE document_id=$1`, docID).Scan(&seq, &existingThreads); err != nil {
				http.Error(w, `{"code":"not_found","message":"missing body","retryable":false}`, http.StatusNotFound)
				return
			}
			if applyReq.ExpectedSeq != nil && *applyReq.ExpectedSeq != seq {
				_ = json.NewEncoder(w).Encode(map[string]any{"status": "conflicted", "reason": "stale_head"})
				return
			}
			n := applyCalls.Add(1)
			assetIDs := []string{}
			title := "Updated Document"
			if applyReq.Change != nil {
				if applyReq.Change.CurrentTitle != "" {
					title = applyReq.Change.CurrentTitle
				}
				if len(applyReq.Change.AllowedDocumentAssetIDs) > 0 {
					assetIDs = append([]string(nil), applyReq.Change.AllowedDocumentAssetIDs...)
				}
				for _, rawOp := range applyReq.Change.Operations {
					var op map[string]any
					if json.Unmarshal(rawOp, &op) == nil {
						if op["kind"] == "set_title" {
							if nextTitle, ok := op["title"].(string); ok && nextTitle != "" {
								title = nextTitle
							}
						}
						if op["kind"] == "replace_comment_text" {
							if tid, ok := op["thread_id"].(string); ok && tid != "" {
								existingThreads = []string{tid}
							}
						}
					}
				}
			}
			if existingThreads == nil {
				existingThreads = []string{}
			}
			runtimeMu.Lock()
			lastApplyAssets = append([]string(nil), assetIDs...)
			runtimeMu.Unlock()

			nextState := []byte(fmt.Sprintf("applied-state-%d", n))
			var nextSeq int64
			if err := pool.QueryRow(req.Context(), `UPDATE document_bodies
				SET seq=seq+1,state=$3,state_vector='\x02',asset_ids=$4,thread_ids=$5,
				    last_editor_ids=array_append(array_remove(last_editor_ids,$6::text),$6::text),
				    updated_at=clock_timestamp()
				WHERE document_id=$1 AND seq=$2 RETURNING seq`,
				docID, seq, nextState, assetIDs, existingThreads, applyReq.ActorID).Scan(&nextSeq); err != nil {
				http.Error(w, `{"code":"internal_error","message":"update failed","retryable":false}`, http.StatusInternalServerError)
				return
			}
			digest := sha256.Sum256(nextState)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"status":     "applied",
				"seq":        nextSeq,
				"state_hash": hex.EncodeToString(digest[:]),
				"title":      title,
				"complete_references": map[string]any{
					"document_asset_ids":  assetIDs,
					"document_thread_ids": existingThreads,
				},
			})
		default:
			http.NotFound(w, req)
		}
	}))
	registerIntegrationServerCleanup(t, customRuntime)

	env, alice := newRoomDocumentRealtimeEnvWithRuntimeOptions(t, 0, 0, 0, roomDocumentRuntimeTestOptions{
		revisionExport:             true,
		disableRoomDocumentWorkers: true,
		appOptions: []appOption{
			withConfig(func(cfg *config.Config) {
				cfg.RoomDocument.RuntimeURL = customRuntime.URL
			}),
		},
	})
	runtimeMu.Lock()
	runtimePool = env.pool
	runtimeMu.Unlock()

	ctx := t.Context()
	roomID := createPrivateRoom(t, env, alice, "Run Token Doc Writes", "run-token-doc-writes-room")
	addDocumentAgentToRoom(t, env, alice, roomID, "run-token-doc-writes-member")

	primaryDoc := createRoomDocumentForCommentRefs(t, env, alice, roomID, "Primary Doc", "rt-primary-doc")
	secondaryDoc := createRoomDocumentForCommentRefs(t, env, alice, roomID, "Secondary Doc", "rt-secondary-doc")
	thread := createPlainDocumentCommentThread(t, env, alice, primaryDoc, roomID, "rt-thread")
	attachDocumentAgentThread(t, env, alice, primaryDoc.ID, thread.ID, "rt-thread")

	// Create a read-only Personal Wiki page to test no-write-access rejection.
	wikiDocID := "doc_rt_wiki_ro"
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO personal_wikis(id,tenant_id,owner_actor_id)
		VALUES('wiki_rt_ro',$1,'actor_acme_alice') ON CONFLICT DO NOTHING;
		INSERT INTO documents(id,tenant_id,title,format,owner_actor_id,owner_actor_kind,creator_actor_id,creator_actor_kind,status)
		VALUES($2,$1,'Wiki Read Only','blocknote','actor_acme_official','agent','actor_acme_official','agent','active');
		INSERT INTO document_revisions(id,tenant_id,document_id,persisted_seq,state_vector,full_state_fingerprint,state_bytes,state_bytes_sha256,asset_manifest,created_by_actor_id)
		VALUES('rev_rt_wiki_ro',$1,$2,1,'\x01',repeat('a',64),'\x01',encode(sha256('\x01'::bytea),'hex'),'[]'::jsonb,'actor_acme_official');
		INSERT INTO document_bodies(document_id,seq,state,state_vector,asset_ids,thread_ids,last_editor_ids)
		VALUES($2,1,'\x01','\x01',ARRAY[]::text[],ARRAY[]::text[],ARRAY['actor_acme_official']::text[]);
		INSERT INTO document_context_bindings(id,tenant_id,document_id,binding_kind,wiki_id,status,role)
		VALUES('bind_rt_wiki_ro',$1,$2,'wiki_page','wiki_rt_ro','active','viewer');
	`, pgx.QueryExecModeSimpleProtocol, acmeTenant, wikiDocID); err != nil {
		t.Fatalf("seed wiki read-only doc: %v", err)
	}

	bootstrap, err := agentcredential.New(env.pool).IssueManaged(ctx, acmeOfficialAgentManagementID, "bootstrap-2537")
	if err != nil {
		t.Fatalf("issue bootstrap credential: %v", err)
	}

	// Reuse the meta execution context created when the Agent joined the Room,
	// then seed one running Room Meta Run plus queued Sweep, ExternalNonOwner,
	// and Terminal-Test Runs, and a running Document Run on primaryDoc.
	var metaCtxKey string
	if err := env.pool.QueryRow(ctx, `
		SELECT context_key FROM agent_execution_contexts
		WHERE tenant_id=$1 AND agent_actor_id='actor_acme_official' AND room_id=$2 AND context_kind='meta'
		LIMIT 1`, acmeTenant, roomID).Scan(&metaCtxKey); err != nil {
		t.Fatalf("lookup room meta context_key: %v", err)
	}
	if _, err := store.New(env.pool).CreateAgentLocalRun(ctx, store.CreateAgentLocalRunParams{
		RunID:      "run_rt_room_1",
		ContextKey: metaCtxKey,
	}); err != nil {
		t.Fatalf("create room run: %v", err)
	}
	if _, err := env.pool.Exec(ctx, `UPDATE agent_local_runs SET status='running',started_at=clock_timestamp() WHERE run_id='run_rt_room_1'`); err != nil {
		t.Fatalf("mark room run running: %v", err)
	}
	for _, queuedRunID := range []string{"run_rt_sweep_1", "run_rt_tainted_1", "run_rt_terminal_1"} {
		if _, err := store.New(env.pool).CreateAgentLocalRun(ctx, store.CreateAgentLocalRunParams{
			RunID:      queuedRunID,
			ContextKey: metaCtxKey,
		}); err != nil {
			t.Fatalf("create queued run %s: %v", queuedRunID, err)
		}
	}
	if _, err := env.pool.Exec(ctx, `
		UPDATE agent_local_runs
		SET external_taint='{"tainted":true,"asker_display_name":"External Eve"}'::jsonb
		WHERE run_id='run_rt_tainted_1'`); err != nil {
		t.Fatalf("taint run: %v", err)
	}
	if _, err := env.pool.Exec(ctx, `
		INSERT INTO agent_execution_contexts(
			context_key,tenant_id,agent_actor_id,agent_management_id,context_kind,
			target_residency,document_id
		) VALUES($1,$2,'actor_acme_official',$3,'document','active',$4)`,
		"ctx:doc:"+primaryDoc.ID, acmeTenant, acmeOfficialAgentManagementID, primaryDoc.ID); err != nil {
		t.Fatalf("insert document execution context: %v", err)
	}
	if _, err := store.New(env.pool).CreateAgentLocalRun(ctx, store.CreateAgentLocalRunParams{
		RunID:      "run_rt_doc_1",
		ContextKey: "ctx:doc:" + primaryDoc.ID,
	}); err != nil {
		t.Fatalf("create document local run: %v", err)
	}
	if _, err := env.pool.Exec(ctx, `UPDATE agent_local_runs SET status='running',started_at=clock_timestamp() WHERE run_id='run_rt_doc_1'`); err != nil {
		t.Fatalf("mark document run running: %v", err)
	}

	// Exchange bootstrap credentials for real server-signed th_run_* Run Tokens over HTTP.
	status, roomToken, raw := exchangeRunTokenHTTP(t, env, bootstrap.AccessToken, map[string]any{
		"run_id":       "run_rt_room_1",
		"context_kind": "room",
		"context_id":   roomID,
	})
	if status != http.StatusCreated {
		t.Fatalf("exchange room run token: %d %s", status, raw)
	}
	status, docToken, raw := exchangeRunTokenHTTP(t, env, bootstrap.AccessToken, map[string]any{
		"run_id":       "run_rt_doc_1",
		"context_kind": "document",
		"context_id":   primaryDoc.ID,
	})
	if status != http.StatusCreated {
		t.Fatalf("exchange document run token: %d %s", status, raw)
	}
	status, sweepToken, raw := exchangeRunTokenHTTP(t, env, bootstrap.AccessToken, map[string]any{
		"run_id":       "run_rt_sweep_1",
		"context_kind": "room",
		"context_id":   roomID,
		"policy_mode":  "read_only_sweep",
	})
	if status != http.StatusCreated {
		t.Fatalf("exchange sweep run token: %d %s", status, raw)
	}
	status, taintedToken, raw := exchangeRunTokenHTTP(t, env, bootstrap.AccessToken, map[string]any{
		"run_id":       "run_rt_tainted_1",
		"context_kind": "room",
		"context_id":   roomID,
	})
	if status != http.StatusCreated || !taintedToken.ExternalNonOwner {
		t.Fatalf("exchange tainted run token: %d %+v %s", status, taintedToken, raw)
	}
	status, terminalToken, raw := exchangeRunTokenHTTP(t, env, bootstrap.AccessToken, map[string]any{
		"run_id":       "run_rt_terminal_1",
		"context_kind": "room",
		"context_id":   roomID,
	})
	if status != http.StatusCreated {
		t.Fatalf("exchange terminal run token: %d %s", status, raw)
	}

	doRawHTTP := func(method, path, token, contentType string, body []byte) (int, []byte) {
		t.Helper()
		req, err := http.NewRequestWithContext(ctx, method, env.server.URL+path, bytes.NewReader(body))
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Authorization", "Bearer "+token)
		if contentType != "" {
			req.Header.Set("Content-Type", contentType)
		}
		resp, err := env.server.Client().Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		out, err := io.ReadAll(resp.Body)
		if err != nil {
			t.Fatal(err)
		}
		return resp.StatusCode, out
	}

	// 1. Asset upload -> semantic mutation embedding asset -> idempotent replay (exact #2537 repro).
	png := []byte("\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x00\x01\x00\x00\x00\x01\x08\x06\x00\x00\x00")
	assetPath := fmt.Sprintf("/api/agent/v1/files/%s/assets?filename=%s&operation_id=%s",
		url.PathEscape(primaryDoc.ID), url.QueryEscape("diagram.png"), url.QueryEscape("op-asset-2537-1"))
	code, body := doRawHTTP(http.MethodPost, assetPath, roomToken.AccessToken, "application/octet-stream", png)
	if code != http.StatusOK {
		t.Fatalf("upload asset with run token: status=%d body=%s", code, body)
	}
	var assetResp struct {
		AssetID string `json:"asset_id"`
	}
	if err := json.Unmarshal(body, &assetResp); err != nil || assetResp.AssetID == "" {
		t.Fatalf("decode asset upload response %s: %v", body, err)
	}

	semanticInv := testInvocationID("rt-semantic-embed-asset")
	semanticPayload := map[string]any{
		"document_id":    primaryDoc.ID,
		"invocation_id":  semanticInv,
		"schema_version": "blocknote-semantic-v1",
		"semantic_change": []map[string]any{{
			"kind":           "edit_document",
			"parser_version": "markdown-v1",
			"command":        "image_insert_after",
			"block_id":       "block_1",
			"asset_id":       assetResp.AssetID,
		}},
	}
	beforeCalls := applyCalls.Load()
	code, body = doAgentHTTP(t, env, http.MethodPost, "/api/agent/v1/document-semantic-mutations", roomToken.AccessToken, nil, semanticPayload)
	if code != http.StatusOK {
		t.Fatalf("POST /api/agent/v1/document-semantic-mutations with th_run_* status=%d body=%s", code, body)
	}
	var semanticResp struct {
		Status         string `json:"status"`
		Replayed       bool   `json:"replayed"`
		RevisionID     string `json:"revision_id"`
		HistoryEntryID string `json:"history_entry_id"`
	}
	if err := json.Unmarshal(body, &semanticResp); err != nil || semanticResp.Status != "applied" || semanticResp.Replayed || semanticResp.RevisionID == "" {
		t.Fatalf("semantic response=%+v raw=%s err=%v", semanticResp, body, err)
	}
	if applyCalls.Load() != beforeCalls+1 {
		t.Fatalf("expected 1 runtime apply call, got %d", applyCalls.Load()-beforeCalls)
	}
	runtimeMu.Lock()
	gotAssets := append([]string(nil), lastApplyAssets...)
	runtimeMu.Unlock()
	if !slices.Contains(gotAssets, assetResp.AssetID) {
		t.Fatalf("uploaded asset %s missing from runtime allowed assets %v", assetResp.AssetID, gotAssets)
	}
	var placedAsset bool
	if err := env.pool.QueryRow(ctx, `SELECT EXISTS(
		SELECT 1 FROM document_revisions revision
		CROSS JOIN jsonb_array_elements(revision.asset_manifest) manifest(value)
		WHERE revision.id=$1 AND manifest.value->>'asset_id'=$2
	)`, semanticResp.RevisionID, assetResp.AssetID).Scan(&placedAsset); err != nil || !placedAsset {
		t.Fatalf("uploaded asset %s not referenced in revision %s (placed=%v err=%v)", assetResp.AssetID, semanticResp.RevisionID, placedAsset, err)
	}
	var replayCredID string
	if err := env.pool.QueryRow(ctx, `SELECT credential_id FROM command_replays WHERE key=$1`, semanticInv).Scan(&replayCredID); err != nil {
		t.Fatalf("query command_replays credential_id: %v", err)
	}
	if replayCredID != roomToken.JTI {
		t.Fatalf("command_replays.credential_id=%q want %q", replayCredID, roomToken.JTI)
	}

	// Idempotent replay of the exact same semantic mutation succeeds without re-running Runtime.Apply.
	code, body = doAgentHTTP(t, env, http.MethodPost, "/api/agent/v1/document-semantic-mutations", roomToken.AccessToken, nil, semanticPayload)
	if code != http.StatusOK {
		t.Fatalf("semantic replay status=%d body=%s", code, body)
	}
	var replayResp struct {
		Status     string `json:"status"`
		Replayed   bool   `json:"replayed"`
		RevisionID string `json:"revision_id"`
	}
	if err := json.Unmarshal(body, &replayResp); err != nil || !replayResp.Replayed || replayResp.RevisionID != semanticResp.RevisionID || applyCalls.Load() != beforeCalls+1 {
		t.Fatalf("semantic replay=%+v calls=%d err=%v", replayResp, applyCalls.Load()-beforeCalls, err)
	}

	// 2. POST /api/agent/v1/document-comments/text-replacements + idempotent replay with Document Run Token.
	commentInv := testInvocationID("rt-comment-replace")
	commentPayload := map[string]any{
		"thread_id":     thread.ID,
		"replace_str":   "Revised via Run Token",
		"invocation_id": commentInv,
	}
	beforeCalls = applyCalls.Load()
	code, body = doAgentHTTP(t, env, http.MethodPost, "/api/agent/v1/document-comments/text-replacements", docToken.AccessToken, nil, commentPayload)
	if code != http.StatusOK {
		t.Fatalf("POST /api/agent/v1/document-comments/text-replacements with th_run_* status=%d body=%s", code, body)
	}
	var commentResp struct {
		Status                    string `json:"status"`
		Replayed                  bool   `json:"replayed"`
		RevisionID                string `json:"revision_id"`
		CurrentDocumentProjection *struct {
			SizeBytes int64  `json:"size_bytes"`
			SHA256    string `json:"sha256"`
		} `json:"current_document_projection"`
	}
	if err := json.Unmarshal(body, &commentResp); err != nil || commentResp.Status != "applied" || commentResp.Replayed ||
		commentResp.RevisionID == "" || commentResp.CurrentDocumentProjection == nil || commentResp.CurrentDocumentProjection.SizeBytes == 0 {
		t.Fatalf("comment replacement response=%+v raw=%s err=%v", commentResp, body, err)
	}
	code, body = doAgentHTTP(t, env, http.MethodPost, "/api/agent/v1/document-comments/text-replacements", docToken.AccessToken, nil, commentPayload)
	if code != http.StatusOK {
		t.Fatalf("comment replacement replay status=%d body=%s", code, body)
	}
	var commentReplay struct {
		Replayed   bool   `json:"replayed"`
		RevisionID string `json:"revision_id"`
	}
	if err := json.Unmarshal(body, &commentReplay); err != nil || !commentReplay.Replayed || commentReplay.RevisionID != commentResp.RevisionID || applyCalls.Load() != beforeCalls+1 {
		t.Fatalf("comment replacement replay=%+v calls=%d err=%v", commentReplay, applyCalls.Load()-beforeCalls, err)
	}

	// 3. POST /api/agent/v1/files/:documentId/body (HTML & blocks) + idempotent replay with Run Token.
	for _, tc := range []struct {
		name, format, opID, payload string
	}{
		{"html", "html", "rt-cli-body-html-1", "<p>Body replaced with Run Token</p>"},
		{"blocks", "blocks", "rt-cli-body-blocks-1", `{"schema_version":1,"blocks":[{"id":"b1","type":"paragraph","content":"Blocks replaced with Run Token"}]}`},
	} {
		var currentRevID string
		if err := env.pool.QueryRow(ctx, `SELECT current_document_revision_id($1)`, primaryDoc.ID).Scan(&currentRevID); err != nil {
			t.Fatalf("current revision: %v", err)
		}
		replacePath := fmt.Sprintf("/api/agent/v1/files/%s/body?base_revision_id=%s&operation_id=%s&format=%s",
			url.PathEscape(primaryDoc.ID), url.QueryEscape(currentRevID), url.QueryEscape(tc.opID), url.QueryEscape(tc.format))
		beforeCalls = applyCalls.Load()
		code, body = doRawHTTP(http.MethodPost, replacePath, roomToken.AccessToken, "text/plain", []byte(tc.payload))
		if code != http.StatusOK {
			t.Fatalf("POST /api/agent/v1/files/:id/body (%s) status=%d body=%s", tc.name, code, body)
		}
		var replaceResp struct {
			RevisionID string `json:"revision_id"`
			Replayed   bool   `json:"replayed"`
		}
		if err := json.Unmarshal(body, &replaceResp); err != nil || replaceResp.RevisionID == "" || replaceResp.Replayed {
			t.Fatalf("replace body (%s) resp=%+v raw=%s err=%v", tc.name, replaceResp, body, err)
		}
		code, body = doRawHTTP(http.MethodPost, replacePath, roomToken.AccessToken, "text/plain", []byte(tc.payload))
		if code != http.StatusOK {
			t.Fatalf("replace body (%s) replay status=%d body=%s", tc.name, code, body)
		}
		var replaceReplay struct {
			RevisionID string `json:"revision_id"`
			Replayed   bool   `json:"replayed"`
		}
		if err := json.Unmarshal(body, &replaceReplay); err != nil || !replaceReplay.Replayed || replaceReplay.RevisionID != replaceResp.RevisionID || applyCalls.Load() != beforeCalls+1 {
			t.Fatalf("replace body (%s) replay=%+v calls=%d err=%v", tc.name, replaceReplay, applyCalls.Load()-beforeCalls, err)
		}
	}

	// 4. Negative security matrix across all endpoints.
	var latestRevID string
	if err := env.pool.QueryRow(ctx, `SELECT current_document_revision_id($1)`, primaryDoc.ID).Scan(&latestRevID); err != nil {
		t.Fatalf("latest revision: %v", err)
	}
	latestBodyPath := fmt.Sprintf("/api/agent/v1/files/%s/body?base_revision_id=%s&operation_id=%s&format=html",
		url.PathEscape(primaryDoc.ID), url.QueryEscape(latestRevID), url.QueryEscape("rt-cli-body-neg-1"))
	beforeNegCalls := applyCalls.Load()

	// 4a. read_only_sweep Run Token -> HTTP 403 on all 3 write endpoints + asset upload.
	if code, body := doAgentHTTP(t, env, http.MethodPost, "/api/agent/v1/document-semantic-mutations", sweepToken.AccessToken, nil, map[string]any{
		"document_id": primaryDoc.ID, "invocation_id": testInvocationID("sweep-sem"), "schema_version": "blocknote-semantic-v1",
		"semantic_change": []map[string]any{{"kind": "set_title", "title": "Denied"}},
	}); code != http.StatusForbidden {
		t.Fatalf("read_only_sweep semantic status=%d want 403 body=%s", code, body)
	}
	if code, body := doAgentHTTP(t, env, http.MethodPost, "/api/agent/v1/document-comments/text-replacements", sweepToken.AccessToken, nil, map[string]any{
		"thread_id": thread.ID, "replace_str": "Denied", "invocation_id": testInvocationID("sweep-comment"),
	}); code != http.StatusForbidden {
		t.Fatalf("read_only_sweep comment replacement status=%d want 403 body=%s", code, body)
	}
	if code, body := doRawHTTP(http.MethodPost, latestBodyPath, sweepToken.AccessToken, "text/plain", []byte("<p>Denied</p>")); code != http.StatusForbidden {
		t.Fatalf("read_only_sweep body replace status=%d want 403 body=%s", code, body)
	}
	if code, body := doRawHTTP(http.MethodPost, assetPath, sweepToken.AccessToken, "application/octet-stream", png); code != http.StatusForbidden {
		t.Fatalf("read_only_sweep asset upload status=%d want 403 body=%s", code, body)
	}

	// 4b. ExternalNonOwner Run Token -> HTTP 403 on file body replace and asset upload.
	if code, body := doRawHTTP(http.MethodPost, latestBodyPath, taintedToken.AccessToken, "text/plain", []byte("<p>Tainted</p>")); code != http.StatusForbidden {
		t.Fatalf("ExternalNonOwner body replace status=%d want 403 body=%s", code, body)
	}
	if code, body := doRawHTTP(http.MethodPost, assetPath, taintedToken.AccessToken, "application/octet-stream", png); code != http.StatusForbidden {
		t.Fatalf("ExternalNonOwner asset upload status=%d want 403 body=%s", code, body)
	}

	// 4c. Cross-document Run Token bound to primaryDoc cannot mutate secondaryDoc.
	if code, body := doAgentHTTP(t, env, http.MethodPost, "/api/agent/v1/document-semantic-mutations", docToken.AccessToken, nil, map[string]any{
		"document_id": secondaryDoc.ID, "invocation_id": testInvocationID("cross-doc-sem"), "schema_version": "blocknote-semantic-v1",
		"semantic_change": []map[string]any{{"kind": "set_title", "title": "Hijack"}},
	}); code != http.StatusForbidden {
		t.Fatalf("cross-doc semantic status=%d want 403 body=%s", code, body)
	}
	var secondaryRevID string
	if err := env.pool.QueryRow(ctx, `SELECT current_document_revision_id($1)`, secondaryDoc.ID).Scan(&secondaryRevID); err != nil {
		t.Fatalf("secondary revision: %v", err)
	}
	crossDocBodyPath := fmt.Sprintf("/api/agent/v1/files/%s/body?base_revision_id=%s&operation_id=%s&format=html",
		url.PathEscape(secondaryDoc.ID), url.QueryEscape(secondaryRevID), url.QueryEscape("rt-cli-cross-doc-1"))
	if code, body := doRawHTTP(http.MethodPost, crossDocBodyPath, docToken.AccessToken, "text/plain", []byte("<p>Hijack</p>")); code != http.StatusForbidden {
		t.Fatalf("cross-doc body replace status=%d want 403 body=%s", code, body)
	}
	crossDocAssetUploadPath := fmt.Sprintf("/api/agent/v1/files/%s/assets?filename=%s&operation_id=%s",
		url.PathEscape(secondaryDoc.ID), url.QueryEscape("hijack.png"), url.QueryEscape("op-cross-doc-asset-1"))
	if code, body := doRawHTTP(http.MethodPost, crossDocAssetUploadPath, docToken.AccessToken, "application/octet-stream", png); code != http.StatusForbidden {
		t.Fatalf("cross-doc asset upload status=%d want 403 body=%s", code, body)
	}
	secondaryAssetUploadPath := fmt.Sprintf("/api/agent/v1/files/%s/assets?filename=%s&operation_id=%s",
		url.PathEscape(secondaryDoc.ID), url.QueryEscape("secondary.png"), url.QueryEscape("op-secondary-asset-1"))
	secAssetCode, secAssetBody := doRawHTTP(http.MethodPost, secondaryAssetUploadPath, roomToken.AccessToken, "application/octet-stream", png)
	if secAssetCode != http.StatusOK {
		t.Fatalf("seed secondary asset with room token: status=%d body=%s", secAssetCode, secAssetBody)
	}
	var secAssetResp struct {
		AssetID string `json:"asset_id"`
	}
	if err := json.Unmarshal(secAssetBody, &secAssetResp); err != nil || secAssetResp.AssetID == "" {
		t.Fatalf("decode secondary asset response %s: %v", secAssetBody, err)
	}
	crossDocAssetDownloadPath := fmt.Sprintf("/api/agent/v1/files/%s/assets/%s/content",
		url.PathEscape(secondaryDoc.ID), url.PathEscape(secAssetResp.AssetID))
	if code, body := doRawHTTP(http.MethodGet, crossDocAssetDownloadPath, docToken.AccessToken, "", nil); code != http.StatusForbidden {
		t.Fatalf("cross-doc asset download status=%d want 403 body=%s", code, body)
	}
	crossDocFileDownloadPath := fmt.Sprintf("/api/agent/v1/files/%s/content", url.PathEscape(secondaryDoc.ID))
	if code, body := doRawHTTP(http.MethodGet, crossDocFileDownloadPath, docToken.AccessToken, "", nil); code != http.StatusForbidden {
		t.Fatalf("cross-doc file download status=%d want 403 body=%s", code, body)
	}
	doRawHTTPWithHeaders := func(method, path, token, contentType string, headers map[string]string, body []byte) (int, []byte) {
		t.Helper()
		req, err := http.NewRequestWithContext(ctx, method, env.server.URL+path, bytes.NewReader(body))
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Authorization", "Bearer "+token)
		if contentType != "" {
			req.Header.Set("Content-Type", contentType)
		}
		for k, v := range headers {
			req.Header.Set(k, v)
		}
		resp, err := env.server.Client().Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		out, err := io.ReadAll(resp.Body)
		if err != nil {
			t.Fatal(err)
		}
		return resp.StatusCode, out
	}

	listFileIDs := func(token string, headers map[string]string, limit int, afterID string) []string {
		t.Helper()
		path := fmt.Sprintf("/api/agent/v1/files?limit=%d", limit)
		if afterID != "" {
			path += "&after_id=" + url.QueryEscape(afterID)
		}
		code, body := doRawHTTPWithHeaders(http.MethodGet, path, token, "", headers, nil)
		if code != http.StatusOK {
			t.Fatalf("GET %s status=%d want 200 body=%s", path, code, body)
		}
		var payload struct {
			Files []struct {
				DocumentID string `json:"document_id"`
			} `json:"files"`
		}
		if err := json.Unmarshal(body, &payload); err != nil {
			t.Fatalf("decode file list %s: %v", body, err)
		}
		ids := make([]string, 0, len(payload.Files))
		for _, f := range payload.Files {
			ids = append(ids, f.DocumentID)
		}
		return ids
	}

	walkFileIDs := func(token string, headers map[string]string, pageLimit int) []string {
		t.Helper()
		var collected []string
		after := ""
		for range 16 {
			page := listFileIDs(token, headers, pageLimit, after)
			if len(page) == 0 {
				break
			}
			collected = append(collected, page...)
			after = page[len(page)-1]
		}
		return collected
	}

	if got := listFileIDs(docToken.AccessToken, nil, 500, ""); !slices.Equal(got, []string{primaryDoc.ID}) {
		t.Fatalf("doc-scoped run token file list (limit=500) = %v, want [%s]", got, primaryDoc.ID)
	}
	if walked := walkFileIDs(docToken.AccessToken, nil, 1); !slices.Equal(walked, []string{primaryDoc.ID}) {
		t.Fatalf("doc-scoped run token file list (limit=1 walk) = %v, want [%s]", walked, primaryDoc.ID)
	}

	// Legacy th_agent_* credential with Document Context targeting the later of
	// primaryDoc and secondaryDoc must return identical exact document IDs under
	// both limit=500 and limit=1 cursor pagination.
	laterDocID := primaryDoc.ID
	if secondaryDoc.ID > laterDocID {
		laterDocID = secondaryDoc.ID
	}
	legacyDocHeaders := map[string]string{
		"X-TeamHub-Context-Kind": "document",
		"X-TeamHub-Context-Id":   laterDocID,
	}
	legacyFullIDs := listFileIDs(bootstrap.AccessToken, legacyDocHeaders, 500, "")
	if !slices.Equal(legacyFullIDs, []string{laterDocID}) {
		t.Fatalf("legacy doc-context file list (limit=500) = %v, want [%s]", legacyFullIDs, laterDocID)
	}
	legacyWalkedIDs := walkFileIDs(bootstrap.AccessToken, legacyDocHeaders, 1)
	if !slices.Equal(legacyWalkedIDs, legacyFullIDs) {
		t.Fatalf("legacy doc-context file list (limit=1 walk) = %v, want %v", legacyWalkedIDs, legacyFullIDs)
	}
	sameDocAssetDownloadPath := fmt.Sprintf("/api/agent/v1/files/%s/assets/%s/content",
		url.PathEscape(primaryDoc.ID), url.PathEscape(assetResp.AssetID))
	if code, body := doRawHTTP(http.MethodGet, sameDocAssetDownloadPath, docToken.AccessToken, "", nil); code != http.StatusOK || !bytes.Equal(body, png) {
		t.Fatalf("same-doc asset download status=%d len=%d", code, len(body))
	}
	sameDocFileDownloadPath := fmt.Sprintf("/api/agent/v1/files/%s/content", url.PathEscape(primaryDoc.ID))
	if code, body := doRawHTTP(http.MethodGet, sameDocFileDownloadPath, docToken.AccessToken, "", nil); code != http.StatusOK {
		t.Fatalf("same-doc file download status=%d want 200 body=%s", code, body)
	}

	// 4d. Agent without write access to target document (read-only Wiki page) -> HTTP 404.
	if code, body := doAgentHTTP(t, env, http.MethodPost, "/api/agent/v1/document-semantic-mutations", roomToken.AccessToken, nil, map[string]any{
		"document_id": wikiDocID, "invocation_id": testInvocationID("wiki-ro-sem"), "schema_version": "blocknote-semantic-v1",
		"semantic_change": []map[string]any{{"kind": "set_title", "title": "Wiki Overwrite"}},
	}); code != http.StatusNotFound {
		t.Fatalf("wiki read-only semantic status=%d want 404 body=%s", code, body)
	}
	wikiBodyPath := fmt.Sprintf("/api/agent/v1/files/%s/body?base_revision_id=rev_rt_wiki_ro&operation_id=rt-cli-wiki-ro-1&format=html",
		url.PathEscape(wikiDocID))
	if code, body := doRawHTTP(http.MethodPost, wikiBodyPath, roomToken.AccessToken, "text/plain", []byte("<p>Wiki Overwrite</p>")); code != http.StatusNotFound {
		t.Fatalf("wiki read-only body replace status=%d want 404 body=%s", code, body)
	}

	// 4e. Expired Run Token -> HTTP 401 across all 3 endpoints.
	expiredToken, err := agentcredential.SignRunToken([]byte(agentRunTokenSecret), agentcredential.RunTokenClaims{
		JTI:                "run_token_expired_e2e",
		TenantID:           acmeTenant,
		AgentActorID:       "actor_acme_official",
		AgentID:            acmeOfficialAgentManagementID,
		RunID:              "run_rt_room_1",
		ContextKind:        agentcredential.ContextKindRoom,
		ContextID:          roomID,
		PolicyMode:         agentcredential.PolicyModeDefault,
		AssignmentRevision: roomToken.AssignmentRevision,
		IAT:                time.Now().UTC().Add(-20 * time.Minute).Unix(),
		EXP:                time.Now().UTC().Add(-1 * time.Minute).Unix(),
	})
	if err != nil {
		t.Fatalf("sign expired token: %v", err)
	}
	if code, body := doAgentHTTP(t, env, http.MethodPost, "/api/agent/v1/document-semantic-mutations", expiredToken, nil, semanticPayload); code != http.StatusUnauthorized {
		t.Fatalf("expired semantic status=%d want 401 body=%s", code, body)
	}
	if code, body := doAgentHTTP(t, env, http.MethodPost, "/api/agent/v1/document-comments/text-replacements", expiredToken, nil, commentPayload); code != http.StatusUnauthorized {
		t.Fatalf("expired comment replacement status=%d want 401 body=%s", code, body)
	}
	if code, body := doRawHTTP(http.MethodPost, latestBodyPath, expiredToken, "text/plain", []byte("<p>Expired</p>")); code != http.StatusUnauthorized {
		t.Fatalf("expired body replace status=%d want 401 body=%s", code, body)
	}

	// 4f. Run transitioning to terminal status auto-revokes its Run Token -> HTTP 401.
	if _, err := env.pool.Exec(ctx, `UPDATE agent_local_runs SET status='succeeded',terminal='{"reason":"done"}'::jsonb,finished_at=clock_timestamp() WHERE run_id='run_rt_terminal_1'`); err != nil {
		t.Fatalf("complete terminal run: %v", err)
	}
	if code, body := doAgentHTTP(t, env, http.MethodPost, "/api/agent/v1/document-semantic-mutations", terminalToken.AccessToken, nil, map[string]any{
		"document_id": primaryDoc.ID, "invocation_id": testInvocationID("terminal-sem"), "schema_version": "blocknote-semantic-v1",
		"semantic_change": []map[string]any{{"kind": "set_title", "title": "After Terminal"}},
	}); code != http.StatusUnauthorized {
		t.Fatalf("terminal run semantic status=%d want 401 body=%s", code, body)
	}

	// 4g. Explicitly revoked Run Tokens -> HTTP 401 on initial execution AND idempotent replay across all 3 endpoints.
	if _, err := agentcredential.New(env.pool).RevokeRunTokens(ctx, acmeTenant, acmeOfficialAgentManagementID, "", roomToken.JTI); err != nil {
		t.Fatalf("revoke room token: %v", err)
	}
	if _, err := agentcredential.New(env.pool).RevokeRunTokens(ctx, acmeTenant, acmeOfficialAgentManagementID, "", docToken.JTI); err != nil {
		t.Fatalf("revoke doc token: %v", err)
	}
	if code, body := doAgentHTTP(t, env, http.MethodPost, "/api/agent/v1/document-semantic-mutations", roomToken.AccessToken, nil, semanticPayload); code != http.StatusUnauthorized {
		t.Fatalf("revoked semantic replay status=%d want 401 body=%s", code, body)
	}
	if code, body := doAgentHTTP(t, env, http.MethodPost, "/api/agent/v1/document-comments/text-replacements", docToken.AccessToken, nil, commentPayload); code != http.StatusUnauthorized {
		t.Fatalf("revoked comment replacement replay status=%d want 401 body=%s", code, body)
	}
	if code, body := doRawHTTP(http.MethodPost, latestBodyPath, roomToken.AccessToken, "text/plain", []byte("<p>Revoked</p>")); code != http.StatusUnauthorized {
		t.Fatalf("revoked body replace status=%d want 401 body=%s", code, body)
	}

	if applyCalls.Load() != beforeNegCalls {
		t.Fatalf("negative security checks invoked runtime %d times", applyCalls.Load()-beforeNegCalls)
	}
}

func TestRunTokenSemanticMutationSerializesWithAgentDeletion(t *testing.T) {
	allowParallelIntegrationTest(t)

	ctx := t.Context()
	db, pool, objects := newUnifiedDocumentSemanticMutationFixture(t)
	insertUnifiedDocumentRoomSemanticMutationBinding(t, ctx, db)

	var membershipEpochID string
	if err := pool.QueryRow(ctx, `SELECT membership_epoch_id FROM room_members WHERE room_id='room_document_a' AND actor_id='actor_agent_a'`).Scan(&membershipEpochID); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO agent_execution_contexts(
			context_key,tenant_id,agent_actor_id,agent_management_id,context_kind,
			target_residency,room_id,membership_epoch_id,room_kind
		) VALUES('ctx_rt_lock','tenant_document_a','actor_agent_a','agent_document_a','meta','active','room_document_a',$1,'collaboration');
		INSERT INTO agent_local_runs(run_id,context_key,status,started_at)
		VALUES('run_rt_lock','ctx_rt_lock','running',clock_timestamp());
	`, pgx.QueryExecModeSimpleProtocol, membershipEpochID); err != nil {
		t.Fatal(err)
	}

	credSvc := agentcredential.NewWithSigningKey(pool, []byte("test-signing-key-lock-32-bytes!!"))
	issued, err := credSvc.IssueRunToken(ctx, agentcredential.IssueRunTokenInput{
		AgentID:     "agent_document_a",
		RunID:       "run_rt_lock",
		ContextKind: agentcredential.ContextKindRoom,
		ContextID:   "room_document_a",
	})
	if err != nil {
		t.Fatal(err)
	}
	principal, err := credSvc.Authenticate(ctx, issued.AccessToken)
	if err != nil {
		t.Fatal(err)
	}

	runtimeStarted := make(chan struct{})
	releaseRuntime := make(chan struct{})
	calls := 0
	apply := semanticApply(pool, &calls)
	service := document.NewWithRuntime(pool, documentRuntimeStub{apply: func(
		ctx context.Context, input document.ApplyRequest,
	) (document.ApplyResult, error) {
		close(runtimeStarted)
		select {
		case <-releaseRuntime:
		case <-ctx.Done():
			return document.ApplyResult{}, ctx.Err()
		}
		return apply(ctx, input)
	}}, objects)

	type applyResult struct {
		result document.SemanticMutationResult
		err    error
	}
	resultCh := make(chan applyResult, 1)
	go func() {
		result, err := service.ApplySemanticMutation(ctx, semanticMutationInput(&principal, "invocation-rt-lock-deletion"))
		resultCh <- applyResult{result: result, err: err}
	}()
	select {
	case <-runtimeStarted:
	case <-time.After(30 * time.Second):
		t.Fatal("run token semantic mutation did not reach runtime")
	}

	deletion := make(chan error, 1)
	go func() {
		_, err := pool.Exec(ctx, `UPDATE agent_registrations SET status='revoked'
			WHERE actor_id='actor_agent_a' AND tenant_id='tenant_document_a'`)
		deletion <- err
	}()
	waitForBlockedQuery(t, &testEnv{pool: pool}, "SET status='revoked'")
	close(releaseRuntime)

	if got := receiveWithin(t, resultCh, 30*time.Second); got.err != nil || got.result.Status != document.SemanticMutationApplied {
		t.Fatalf("run token mutation before deletion result=%+v err=%v", got.result, got.err)
	}
	if err := receiveWithin(t, deletion, 30*time.Second); err != nil {
		t.Fatal(err)
	}
}
