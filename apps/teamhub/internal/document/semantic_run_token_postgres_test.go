package document

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"slices"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	artifactstore "github.com/simplexai-labs/linger/apps/teamhub/internal/artifact"
)

type stubDocumentRuntimeFull struct {
	applyFn  func(context.Context, ApplyRequest) (ApplyResult, error)
	exportFn func(context.Context, ExportRuntimeRequest) (ExportRuntimeResult, error)
}

func (r stubDocumentRuntimeFull) Import(context.Context, ImportRequest) (ImportedState, error) {
	return ImportedState{}, errors.New("not implemented")
}

func (r stubDocumentRuntimeFull) Apply(ctx context.Context, req ApplyRequest) (ApplyResult, error) {
	if r.applyFn != nil {
		return r.applyFn(ctx, req)
	}
	return ApplyResult{}, errors.New("not implemented")
}

func (r stubDocumentRuntimeFull) Export(ctx context.Context, req ExportRuntimeRequest) (ExportRuntimeResult, error) {
	if r.exportFn != nil {
		return r.exportFn(ctx, req)
	}
	return ExportRuntimeResult{}, errors.New("not implemented")
}

func TestApplySemanticMutationWithRunToken(t *testing.T) {
	dbURL := os.Getenv("TEST_DATABASE_URL")
	if dbURL == "" {
		t.Skip("TEST_DATABASE_URL not set")
	}

	ctx := context.Background()
	pool, err := pgxpool.New(ctx, dbURL)
	if err != nil {
		t.Fatalf("connect test db: %v", err)
	}
	defer pool.Close()

	suffix := fmt.Sprintf("rt2537_%d", time.Now().UnixNano())
	tenantID := "tenant_" + suffix
	orgID := "org_" + suffix
	memberID := "member_" + suffix
	accAlice := "acc_alice_" + suffix
	actorAlice := "actor_alice_" + suffix
	actorAgent := "actor_agent_" + suffix
	agentMgmt := "agent_mgmt_" + suffix
	roomID := "room_" + suffix
	wikiID := "wiki_" + suffix
	docPrimary := "doc_primary_" + suffix
	docSecondary := "doc_secondary_" + suffix
	docWiki := "doc_wiki_" + suffix
	revPrimary := "rev_primary_" + suffix
	revSecondary := "rev_secondary_" + suffix
	revWiki := "rev_wiki_" + suffix
	threadID := "thread_" + suffix
	roomCtxKey := "ctx_meta_" + suffix
	docCtxKey := "ctx_doc_" + suffix
	runRoom := "run_room_" + suffix
	runDoc := "run_doc_" + suffix
	runSweep := "run_sweep_" + suffix
	runTerminal := "run_terminal_" + suffix

	t.Cleanup(func() {
		cleanCtx := context.Background()
		for _, stmt := range []struct {
			sql  string
			args []any
		}{
			{`DELETE FROM command_replays WHERE scope=$1`, []any{"agent:" + actorAgent}},
			{`DELETE FROM room_document_comment_threads WHERE tenant_id=$1`, []any{tenantID}},
			{`DELETE FROM document_events WHERE tenant_id=$1`, []any{tenantID}},
			{`DELETE FROM document_assets WHERE tenant_id=$1`, []any{tenantID}},
			{`DELETE FROM document_context_bindings WHERE tenant_id=$1`, []any{tenantID}},
			{`DELETE FROM document_bodies WHERE document_id IN ($1,$2,$3)`, []any{docPrimary, docSecondary, docWiki}},
			{`DELETE FROM document_revisions WHERE tenant_id=$1`, []any{tenantID}},
			{`DELETE FROM documents WHERE tenant_id=$1`, []any{tenantID}},
			{`DELETE FROM personal_wikis WHERE tenant_id=$1`, []any{tenantID}},
			{`DELETE FROM agent_run_tokens WHERE tenant_id=$1`, []any{tenantID}},
			{`DELETE FROM agent_local_runs WHERE run_id IN ($1,$2,$3,$4)`, []any{runRoom, runDoc, runSweep, runTerminal}},
			{`DELETE FROM agent_execution_contexts WHERE tenant_id=$1`, []any{tenantID}},
			{`DELETE FROM agent_access_credentials WHERE tenant_id=$1`, []any{tenantID}},
			{`DELETE FROM agent_registrations WHERE tenant_id=$1`, []any{tenantID}},
			{`DELETE FROM enterprise_memberships WHERE tenant_id=$1`, []any{tenantID}},
			{`DELETE FROM enterprise_organizations WHERE id=$1`, []any{orgID}},
			{`DELETE FROM room_members WHERE tenant_id=$1`, []any{tenantID}},
			{`DELETE FROM rooms WHERE tenant_id=$1`, []any{tenantID}},
			{`DELETE FROM actors WHERE tenant_id=$1`, []any{tenantID}},
			{`DELETE FROM accounts WHERE id=$1`, []any{accAlice}},
		} {
			_, _ = pool.Exec(cleanCtx, stmt.sql, stmt.args...)
		}
	})

	baseBytes := []byte("base-state")
	baseSHA := documentBytesHash(baseBytes)
	seedQueries := []struct {
		sql  string
		args []any
	}{
		{`INSERT INTO accounts(id,email,password_hash) VALUES($1,$1||'@example.com','x')`, []any{accAlice}},
		{`INSERT INTO actors(id,tenant_id,kind,display_name,account_id,handle) VALUES
			($1,$2,'human','Alice',$3,NULL),
			($4,$2,'agent','Agent A',NULL,'agent-'||$4)`, []any{actorAlice, tenantID, accAlice, actorAgent}},
		{`INSERT INTO enterprise_organizations(id,tenant_id,slug,display_name,status) VALUES($1,$2,$3,'Org 2537','active')`,
			[]any{orgID, tenantID, "org-" + suffix}},
		{`INSERT INTO enterprise_memberships(id,org_id,tenant_id,account_id,actor_id,role,status,seat_occupied) VALUES
			($1,$2,$3,$4,$5,'member','active',true)`, []any{memberID, orgID, tenantID, accAlice, actorAlice}},
		{`INSERT INTO agent_registrations(
			actor_id,tenant_id,agent_management_id,status,instructions,runtime_model,created_by_actor_id,
			user_artifact_owner_actor_id,computer_id,local_runtime_type,workspace_grant_id
		) VALUES($1,$2,$3,'active','run token test','test-model',$4,$4,'comp_rt','codex','grant_rt')`,
			[]any{actorAgent, tenantID, agentMgmt, actorAlice}},
		{`INSERT INTO rooms(id,tenant_id,name,created_by_actor_id) VALUES($1,$2,'Test Room',$3)`,
			[]any{roomID, tenantID, actorAlice}},
		{`INSERT INTO room_members(room_id,tenant_id,actor_id,role,added_by_actor_id) VALUES
			($1,$2,$3,'owner',$3),
			($1,$2,$4,'member',$3)`, []any{roomID, tenantID, actorAlice, actorAgent}},
		{`INSERT INTO personal_wikis(id,tenant_id,owner_actor_id) VALUES($1,$2,$3)`, []any{wikiID, tenantID, actorAlice}},
		{`INSERT INTO documents(id,tenant_id,title,format,owner_actor_id,owner_actor_kind,creator_actor_id,creator_actor_kind,status) VALUES
			($1,$2,'Primary Doc','blocknote',$3,'human',$3,'human','active'),
			($4,$2,'Secondary Doc','blocknote',$3,'human',$3,'human','active'),
			($5,$2,'Wiki Page','blocknote',$6,'agent',$6,'agent','active')`,
			[]any{docPrimary, tenantID, actorAlice, docSecondary, docWiki, actorAgent}},
		{`INSERT INTO document_revisions(id,tenant_id,document_id,persisted_seq,state_vector,full_state_fingerprint,state_bytes,state_bytes_sha256,asset_manifest,created_by_actor_id) VALUES
			($1,$2,$3,1,'\x01',$4,$5,$4,'[]'::jsonb,$6),
			($7,$2,$8,1,'\x01',$4,$5,$4,'[]'::jsonb,$6),
			($9,$2,$10,1,'\x01',$4,$5,$4,'[]'::jsonb,$11)`,
			[]any{revPrimary, tenantID, docPrimary, baseSHA, baseBytes, actorAlice, revSecondary, docSecondary, revWiki, docWiki, actorAgent}},
		{`INSERT INTO document_bodies(document_id,seq,state,state_vector,asset_ids,thread_ids,last_editor_ids) VALUES
			($1,1,$2,'\x01',ARRAY[]::text[],ARRAY[]::text[],ARRAY[$3]::text[]),
			($4,1,$2,'\x01',ARRAY[]::text[],ARRAY[]::text[],ARRAY[$3]::text[]),
			($5,1,$2,'\x01',ARRAY[]::text[],ARRAY[]::text[],ARRAY[$6]::text[])`,
			[]any{docPrimary, baseBytes, actorAlice, docSecondary, docWiki, actorAgent}},
		{`INSERT INTO document_context_bindings(id,tenant_id,document_id,binding_kind,room_id,status,role) VALUES
			('bind_p_'||$1,$2,$3,'room',$4,'active','editor'),
			('bind_s_'||$1,$2,$5,'room',$4,'active','editor')`,
			[]any{suffix, tenantID, docPrimary, roomID, docSecondary}},
		{`INSERT INTO document_context_bindings(id,tenant_id,document_id,binding_kind,wiki_id,status,role) VALUES
			('bind_w_'||$1,$2,$3,'wiki_page',$4,'active','viewer')`,
			[]any{suffix, tenantID, docWiki, wikiID}},
		{`INSERT INTO room_document_comment_threads(
			id,tenant_id,document_id,current_anchor_id,anchor_status,created_by_actor_id,
			anchor_kind,anchor_quoted_text,anchor_block_id,anchor_context_before,anchor_context_after,
			anchor_version_number,anchor_created_by_actor_id
		) VALUES($1,$2,$3,$1||'_anchor','attached',$4,'selection','Quoted','blk_1','','',1,$4)`,
			[]any{threadID, tenantID, docPrimary, actorAlice}},
	}
	for i, q := range seedQueries {
		if _, err := pool.Exec(ctx, q.sql, q.args...); err != nil {
			t.Fatalf("seed query %d failed: %v", i, err)
		}
	}

	var membershipEpochID string
	if err := pool.QueryRow(ctx, `SELECT membership_epoch_id FROM room_members WHERE room_id=$1 AND actor_id=$2`,
		roomID, actorAgent).Scan(&membershipEpochID); err != nil {
		t.Fatalf("load membership epoch: %v", err)
	}
	for _, stmt := range []struct {
		sql  string
		args []any
	}{
		{`INSERT INTO agent_execution_contexts(
			context_key,tenant_id,agent_actor_id,agent_management_id,context_kind,
			target_residency,room_id,membership_epoch_id,room_kind
		) VALUES($1,$2,$3,$4,'meta','active',$5,$6,'collaboration')`,
			[]any{roomCtxKey, tenantID, actorAgent, agentMgmt, roomID, membershipEpochID}},
		{`INSERT INTO agent_execution_contexts(
			context_key,tenant_id,agent_actor_id,agent_management_id,context_kind,
			target_residency,document_id
		) VALUES($1,$2,$3,$4,'document','active',$5)`,
			[]any{docCtxKey, tenantID, actorAgent, agentMgmt, docPrimary}},
		{`INSERT INTO agent_local_runs(run_id,context_key,status,started_at) VALUES
			($1,$2,'running',clock_timestamp()),
			($3,$4,'running',clock_timestamp()),
			($5,$2,'queued',NULL),
			($6,$2,'queued',NULL)`,
			[]any{runRoom, roomCtxKey, runDoc, docCtxKey, runSweep, runTerminal}},
	} {
		if _, err := pool.Exec(ctx, stmt.sql, stmt.args...); err != nil {
			t.Fatalf("seed run context/run: %v", err)
		}
	}

	signingKey := []byte("test-signing-key-2537-32-bytes!!")
	credSvc := agentcredential.NewWithSigningKey(pool, signingKey)

	issueAndAuthRunToken := func(t *testing.T, input agentcredential.IssueRunTokenInput) (agentcredential.IssuedRunToken, *agentcredential.Principal) {
		t.Helper()
		issued, err := credSvc.IssueRunToken(ctx, input)
		if err != nil {
			t.Fatalf("IssueRunToken(%+v): %v", input, err)
		}
		principal, err := credSvc.Authenticate(ctx, issued.AccessToken)
		if err != nil {
			t.Fatalf("Authenticate(%s): %v", issued.JTI, err)
		}
		return issued, &principal
	}

	roomIssued, roomPrincipal := issueAndAuthRunToken(t, agentcredential.IssueRunTokenInput{
		AgentID:     agentMgmt,
		RunID:       runRoom,
		ContextKind: agentcredential.ContextKindRoom,
		ContextID:   roomID,
		PolicyMode:  agentcredential.PolicyModeDefault,
	})
	_, docPrincipal := issueAndAuthRunToken(t, agentcredential.IssueRunTokenInput{
		AgentID:     agentMgmt,
		RunID:       runDoc,
		ContextKind: agentcredential.ContextKindDocument,
		ContextID:   docPrimary,
		PolicyMode:  agentcredential.PolicyModeDefault,
	})
	sweepIssued, sweepPrincipal := issueAndAuthRunToken(t, agentcredential.IssueRunTokenInput{
		AgentID:     agentMgmt,
		RunID:       runSweep,
		ContextKind: agentcredential.ContextKindRoom,
		ContextID:   roomID,
		PolicyMode:  agentcredential.PolicyModeReadOnlySweep,
	})
	_, terminalPrincipal := issueAndAuthRunToken(t, agentcredential.IssueRunTokenInput{
		AgentID:     agentMgmt,
		RunID:       runTerminal,
		ContextKind: agentcredential.ContextKindRoom,
		ContextID:   roomID,
		PolicyMode:  agentcredential.PolicyModeDefault,
	})

	objects, err := artifactstore.NewLocalStore(t.TempDir(), 32<<20)
	if err != nil {
		t.Fatal(err)
	}

	var applyCalls atomic.Int32
	var lastAllowedAssets []string
	projectionBytes := []byte("# Updated by Run Token\n")
	projectionSHA := func(b []byte) string {
		sum := sha256.Sum256(b)
		return hex.EncodeToString(sum[:])
	}(projectionBytes)

	runtime := stubDocumentRuntimeFull{
		applyFn: func(ctx context.Context, req ApplyRequest) (ApplyResult, error) {
			n := applyCalls.Add(1)
			var seq int64
			if err := pool.QueryRow(ctx, `SELECT seq FROM document_bodies WHERE document_id=$1`, req.DocumentID).Scan(&seq); err != nil {
				return ApplyResult{}, err
			}
			if req.ExpectedSeq != nil && *req.ExpectedSeq != seq {
				return ApplyResult{ConflictReason: "stale_head"}, nil
			}
			assetIDs := []string{}
			if req.Semantic != nil && len(req.Semantic.AllowedAssetIDs) > 0 {
				assetIDs = append([]string(nil), req.Semantic.AllowedAssetIDs...)
			}
			lastAllowedAssets = assetIDs
			threadIDs := []string{threadID}
			nextState := []byte(fmt.Sprintf("state-%d", n))
			var nextSeq int64
			if err := pool.QueryRow(ctx, `UPDATE document_bodies
				SET seq=seq+1,state=$3,state_vector='\x02',asset_ids=$4,thread_ids=$5,
				    last_editor_ids=array_append(array_remove(last_editor_ids,$6::text),$6::text),
				    updated_at=clock_timestamp()
				WHERE document_id=$1 AND seq=$2 RETURNING seq`,
				req.DocumentID, seq, nextState, assetIDs, threadIDs, req.ActorID).Scan(&nextSeq); err != nil {
				return ApplyResult{}, err
			}
			title := "Primary Doc"
			if req.Semantic != nil && req.Semantic.CurrentTitle != "" {
				title = req.Semantic.CurrentTitle
			}
			var ops []map[string]any
			if req.Semantic != nil && json.Unmarshal(req.Semantic.Operations, &ops) == nil && len(ops) == 1 {
				if ops[0]["kind"] == "set_title" {
					if nextTitle, ok := ops[0]["title"].(string); ok && nextTitle != "" {
						title = nextTitle
					}
				}
			}
			return ApplyResult{
				Applied: true, Seq: nextSeq, StateHash: documentBytesHash(nextState),
				Title: title, CompleteAssetIDs: assetIDs, CompleteThreadIDs: threadIDs,
			}, nil
		},
		exportFn: func(_ context.Context, req ExportRuntimeRequest) (ExportRuntimeResult, error) {
			return ExportRuntimeResult{
				MediaType: "text/markdown", Bytes: projectionBytes,
				SizeBytes: int64(len(projectionBytes)), SHA256: projectionSHA,
				CompleteAssetIDs: req.CompleteAssetIDs, CompleteThreadIDs: req.CompleteThreadIDs,
				Warnings: req.Warnings,
			}, nil
		},
	}

	svc := NewWithRuntime(pool, runtime, objects)
	svc.ConfigureAssets(AssetOptions{StorageReserveBytes: 1})

	t.Run("asset upload followed by semantic mutation and idempotent replay succeeds with run token", func(t *testing.T) {
		png := []byte("\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x00\x01\x00\x00\x00\x01\x08\x06\x00\x00\x00")
		assetRes, err := svc.CreateAgentAsset(ctx, CreateAgentAssetInput{
			TenantID: tenantID, AgentID: agentMgmt, DocumentID: docPrimary,
			Filename: "chart.png", OperationID: "asset-op-" + suffix, Contents: bytes.NewReader(png),
		})
		if err != nil {
			t.Fatalf("CreateAgentAsset: %v", err)
		}

		beforeCalls := applyCalls.Load()
		input := ApplySemanticMutationInput{
			Principal:          roomPrincipal,
			TargetKind:         "room",
			TargetID:           roomID,
			DocumentID:         docPrimary,
			SourceInvocationID: "inv-asset-embed-" + suffix,
			SchemaVersion:      "blocknote-semantic-v1",
			SemanticChange: json.RawMessage(fmt.Sprintf(
				`[{"kind":"edit_document","parser_version":"markdown-v1","command":"image_insert_after","block_id":"blk_1","asset_id":%q}]`,
				assetRes.Asset.ID,
			)),
		}
		res, err := svc.ApplySemanticMutation(ctx, input)
		if err != nil || res.Status != SemanticMutationApplied || res.Replayed || applyCalls.Load() != beforeCalls+1 {
			t.Fatalf("ApplySemanticMutation with Run Token res=%+v calls=%d err=%v", res, applyCalls.Load()-beforeCalls, err)
		}
		if !slices.Contains(lastAllowedAssets, assetRes.Asset.ID) {
			t.Fatalf("uploaded asset %q missing from runtime allowed assets %v", assetRes.Asset.ID, lastAllowedAssets)
		}
		var replayCredID string
		if err := pool.QueryRow(ctx, `SELECT credential_id FROM command_replays WHERE key=$1`, input.SourceInvocationID).Scan(&replayCredID); err != nil {
			t.Fatalf("query command_replays credential_id: %v", err)
		}
		if replayCredID != roomIssued.JTI {
			t.Fatalf("command_replays.credential_id = %q, want %q", replayCredID, roomIssued.JTI)
		}

		replay, err := svc.ApplySemanticMutation(ctx, input)
		if err != nil || !replay.Replayed || replay.RevisionID != res.RevisionID || applyCalls.Load() != beforeCalls+1 {
			t.Fatalf("replay res=%+v calls=%d err=%v", replay, applyCalls.Load()-beforeCalls, err)
		}
	})

	t.Run("comment text replacement succeeds and replays with document run token", func(t *testing.T) {
		beforeCalls := applyCalls.Load()
		input := ApplyCommentTextReplacementInput{
			Principal:          docPrincipal,
			DocumentID:         docPrimary,
			ThreadID:           threadID,
			SourceInvocationID: "inv-comment-replace-" + suffix,
			Replacement:        "Updated by Run Token",
		}
		res, err := svc.ApplyCommentTextReplacement(ctx, input)
		if err != nil || res.Status != SemanticMutationApplied || res.Replayed ||
			string(res.CurrentMarkdown) != string(projectionBytes) || res.CurrentMarkdownSHA256 != projectionSHA ||
			applyCalls.Load() != beforeCalls+1 {
			t.Fatalf("ApplyCommentTextReplacement res=%+v calls=%d err=%v", res, applyCalls.Load()-beforeCalls, err)
		}
		replay, err := svc.ApplyCommentTextReplacement(ctx, input)
		if err != nil || !replay.Replayed || replay.RevisionID != res.RevisionID || applyCalls.Load() != beforeCalls+1 {
			t.Fatalf("ApplyCommentTextReplacement replay=%+v calls=%d err=%v", replay, applyCalls.Load()-beforeCalls, err)
		}
	})

	t.Run("CLI body replacement succeeds and replays with run token", func(t *testing.T) {
		var currentRevID string
		if err := pool.QueryRow(ctx, `SELECT current_document_revision_id($1)`, docPrimary).Scan(&currentRevID); err != nil {
			t.Fatalf("current revision: %v", err)
		}
		beforeCalls := applyCalls.Load()
		replaceInput := ReplaceAgentDocumentBodyInput{
			Principal:      roomPrincipal,
			DocumentID:     docPrimary,
			BaseRevisionID: currentRevID,
			OperationID:    "cli-op-run-token",
			Format:         "html",
			Content:        bytes.NewBufferString("<p>Replaced by Run Token</p>"),
		}
		first, err := svc.ReplaceAgentDocumentBody(ctx, replaceInput)
		if err != nil || first.Status != SemanticMutationApplied || first.Replayed || applyCalls.Load() != beforeCalls+1 {
			t.Fatalf("ReplaceAgentDocumentBody first=%+v calls=%d err=%v", first, applyCalls.Load()-beforeCalls, err)
		}
		replaceInput.Content = bytes.NewBufferString("<p>Replaced by Run Token</p>")
		replay, err := svc.ReplaceAgentDocumentBody(ctx, replaceInput)
		if err != nil || !replay.Replayed || replay.RevisionID != first.RevisionID || applyCalls.Load() != beforeCalls+1 {
			t.Fatalf("ReplaceAgentDocumentBody replay=%+v calls=%d err=%v", replay, applyCalls.Load()-beforeCalls, err)
		}
	})

	t.Run("read_only_sweep and cross-document run tokens and non-writable documents are rejected", func(t *testing.T) {
		beforeCalls := applyCalls.Load()

		// 1. Hydrated read_only_sweep Run Token must be rejected.
		if _, err := svc.ApplySemanticMutation(ctx, ApplySemanticMutationInput{
			Principal:          sweepPrincipal,
			TargetKind:         "room",
			TargetID:           roomID,
			DocumentID:         docPrimary,
			SourceInvocationID: "inv-sweep-hydrated-" + suffix,
			SchemaVersion:      "blocknote-semantic-v1",
			SemanticChange:     json.RawMessage(`[{"kind":"set_title","title":"Blocked"}]`),
		}); !errors.Is(err, ErrNotFound) {
			t.Fatalf("read_only_sweep hydrated err=%v, want ErrNotFound", err)
		}

		// 2. Bare Principal carrying a read_only_sweep run_token_* JTI with RunToken=nil must still be rejected via DB hydration.
		bareSweep := &agentcredential.Principal{
			CredentialID: sweepIssued.JTI,
			TenantID:     tenantID,
			AgentActorID: actorAgent,
			AgentID:      agentMgmt,
		}
		if _, err := svc.ApplySemanticMutation(ctx, ApplySemanticMutationInput{
			Principal:          bareSweep,
			TargetKind:         "room",
			TargetID:           roomID,
			DocumentID:         docPrimary,
			SourceInvocationID: "inv-sweep-bare-" + suffix,
			SchemaVersion:      "blocknote-semantic-v1",
			SemanticChange:     json.RawMessage(`[{"kind":"set_title","title":"Blocked"}]`),
		}); !errors.Is(err, ErrNotFound) {
			t.Fatalf("read_only_sweep bare principal err=%v, want ErrNotFound", err)
		}

		// 3. Document-scoped Run Token bound to docPrimary must not mutate docSecondary.
		if _, err := svc.ApplySemanticMutation(ctx, ApplySemanticMutationInput{
			Principal:          docPrincipal,
			TargetKind:         "document",
			TargetID:           docSecondary,
			DocumentID:         docSecondary,
			SourceInvocationID: "inv-cross-doc-" + suffix,
			SchemaVersion:      "blocknote-semantic-v1",
			SemanticChange:     json.RawMessage(`[{"kind":"set_title","title":"Cross Doc"}]`),
		}); !errors.Is(err, ErrNotFound) {
			t.Fatalf("cross-document run token err=%v, want ErrNotFound", err)
		}

		// 4. Read-only Wiki page must be rejected even with a valid Room Run Token.
		if _, err := svc.ApplySemanticMutation(ctx, ApplySemanticMutationInput{
			Principal:          roomPrincipal,
			TargetKind:         "room",
			TargetID:           roomID,
			DocumentID:         docWiki,
			SourceInvocationID: "inv-wiki-ro-" + suffix,
			SchemaVersion:      "blocknote-semantic-v1",
			SemanticChange:     json.RawMessage(`[{"kind":"set_title","title":"Wiki Edit"}]`),
		}); !errors.Is(err, ErrNotFound) {
			t.Fatalf("read-only wiki page err=%v, want ErrNotFound", err)
		}

		if applyCalls.Load() != beforeCalls {
			t.Fatalf("rejected mutations invoked runtime %d times", applyCalls.Load()-beforeCalls)
		}
	})

	t.Run("revoked expired and terminal-run tokens fail closed on initial execution and replay", func(t *testing.T) {
		// Terminal run status automatically revokes Run Tokens via DB trigger and verifyRunLivenessInTx.
		if _, err := pool.Exec(ctx, `UPDATE agent_local_runs SET status='succeeded',terminal='{"reason":"done"}'::jsonb,finished_at=clock_timestamp() WHERE run_id=$1`, runTerminal); err != nil {
			t.Fatalf("terminate run: %v", err)
		}
		if _, err := svc.ApplySemanticMutation(ctx, ApplySemanticMutationInput{
			Principal:          terminalPrincipal,
			TargetKind:         "room",
			TargetID:           roomID,
			DocumentID:         docPrimary,
			SourceInvocationID: "inv-terminal-" + suffix,
			SchemaVersion:      "blocknote-semantic-v1",
			SemanticChange:     json.RawMessage(`[{"kind":"set_title","title":"After Terminal"}]`),
		}); !errors.Is(err, ErrNotFound) {
			t.Fatalf("terminal run token err=%v, want ErrNotFound", err)
		}

		// Expired Run Token via clock advance fails closed on both replay and fresh mutation.
		expiredCtx := agentcredential.WithClock(ctx, func() time.Time { return time.Now().UTC().Add(2 * time.Hour) })
		if _, err := svc.ApplySemanticMutation(expiredCtx, ApplySemanticMutationInput{
			Principal:          roomPrincipal,
			TargetKind:         "room",
			TargetID:           roomID,
			DocumentID:         docPrimary,
			SourceInvocationID: "inv-asset-embed-" + suffix,
			SchemaVersion:      "blocknote-semantic-v1",
			SemanticChange:     json.RawMessage(`[{"kind":"set_title","title":"Expired Replay"}]`),
		}); !errors.Is(err, ErrNotFound) {
			t.Fatalf("expired run token replay err=%v, want ErrNotFound", err)
		}
		if _, err := svc.ApplySemanticMutation(expiredCtx, ApplySemanticMutationInput{
			Principal:          roomPrincipal,
			TargetKind:         "room",
			TargetID:           roomID,
			DocumentID:         docPrimary,
			SourceInvocationID: "inv-expired-fresh-" + suffix,
			SchemaVersion:      "blocknote-semantic-v1",
			SemanticChange:     json.RawMessage(`[{"kind":"set_title","title":"Expired Fresh"}]`),
		}); !errors.Is(err, ErrNotFound) {
			t.Fatalf("expired run token fresh err=%v, want ErrNotFound", err)
		}

		// Explicit revocation fails closed on both replay of an earlier mutation and fresh execution.
		if _, err := credSvc.RevokeRunTokens(ctx, tenantID, agentMgmt, "", roomIssued.JTI); err != nil {
			t.Fatalf("RevokeRunTokens: %v", err)
		}
		if _, err := svc.ApplySemanticMutation(ctx, ApplySemanticMutationInput{
			Principal:          roomPrincipal,
			TargetKind:         "room",
			TargetID:           roomID,
			DocumentID:         docPrimary,
			SourceInvocationID: "inv-asset-embed-" + suffix,
			SchemaVersion:      "blocknote-semantic-v1",
			SemanticChange:     json.RawMessage(`[{"kind":"set_title","title":"Revoked Replay"}]`),
		}); !errors.Is(err, ErrNotFound) {
			t.Fatalf("revoked run token replay err=%v, want ErrNotFound", err)
		}
		if _, err := svc.ApplySemanticMutation(ctx, ApplySemanticMutationInput{
			Principal:          roomPrincipal,
			TargetKind:         "room",
			TargetID:           roomID,
			DocumentID:         docPrimary,
			SourceInvocationID: "inv-revoked-fresh-" + suffix,
			SchemaVersion:      "blocknote-semantic-v1",
			SemanticChange:     json.RawMessage(`[{"kind":"set_title","title":"Revoked Fresh"}]`),
		}); !errors.Is(err, ErrNotFound) {
			t.Fatalf("revoked run token fresh err=%v, want ErrNotFound", err)
		}
	})

	t.Run("enterprise membership suspension blocks both durable credentials and run tokens", func(t *testing.T) {
		durableIssued, err := credSvc.IssueManagedFor(ctx, agentMgmt, "durable-2537", time.Hour)
		if err != nil {
			t.Fatalf("IssueManagedFor: %v", err)
		}
		durablePrincipal, err := credSvc.Authenticate(ctx, durableIssued.AccessToken)
		if err != nil {
			t.Fatalf("Authenticate durable: %v", err)
		}
		// Durable credential works while enterprise membership is active.
		res, err := svc.ApplySemanticMutation(ctx, ApplySemanticMutationInput{
			Principal:          &durablePrincipal,
			TargetKind:         "document",
			TargetID:           docPrimary,
			DocumentID:         docPrimary,
			SourceInvocationID: "inv-durable-active-" + suffix,
			SchemaVersion:      "blocknote-semantic-v1",
			SemanticChange:     json.RawMessage(`[{"kind":"set_title","title":"Durable Active"}]`),
		})
		if err != nil || res.Status != SemanticMutationApplied {
			t.Fatalf("durable active res=%+v err=%v", res, err)
		}

		// Suspend enterprise membership: both durable credential and document Run Token must fail closed.
		if _, err := pool.Exec(ctx, `UPDATE enterprise_memberships SET status='suspended' WHERE id=$1`, memberID); err != nil {
			t.Fatalf("suspend membership: %v", err)
		}
		if _, err := svc.ApplySemanticMutation(ctx, ApplySemanticMutationInput{
			Principal:          &durablePrincipal,
			TargetKind:         "document",
			TargetID:           docPrimary,
			DocumentID:         docPrimary,
			SourceInvocationID: "inv-durable-suspended-" + suffix,
			SchemaVersion:      "blocknote-semantic-v1",
			SemanticChange:     json.RawMessage(`[{"kind":"set_title","title":"Durable Suspended"}]`),
		}); !errors.Is(err, ErrNotFound) {
			t.Fatalf("suspended durable err=%v, want ErrNotFound", err)
		}
		if _, err := svc.ApplySemanticMutation(ctx, ApplySemanticMutationInput{
			Principal:          docPrincipal,
			TargetKind:         "document",
			TargetID:           docPrimary,
			DocumentID:         docPrimary,
			SourceInvocationID: "inv-run-token-suspended-" + suffix,
			SchemaVersion:      "blocknote-semantic-v1",
			SemanticChange:     json.RawMessage(`[{"kind":"set_title","title":"Run Token Suspended"}]`),
		}); !errors.Is(err, ErrNotFound) {
			t.Fatalf("suspended run token err=%v, want ErrNotFound", err)
		}
	})
}
