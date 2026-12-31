package document

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
)

type secExplainNode struct {
	NodeType           string           `json:"Node Type"`
	ParentRelationship string           `json:"Parent Relationship"`
	TempReadBlocks     int64            `json:"Temp Read Blocks"`
	TempWrittenBlocks  int64            `json:"Temp Written Blocks"`
	Plans              []secExplainNode `json:"Plans"`
}

type secExplainEnvelope struct {
	Plan          secExplainNode `json:"Plan"`
	ExecutionTime float64        `json:"Execution Time"`
}

func walkSecExplainNodes(node secExplainNode, fn func(secExplainNode)) {
	fn(node)
	for _, child := range node.Plans {
		walkSecExplainNodes(child, fn)
	}
}

func loadCompiledSQLCConst(t *testing.T, relFile, constName string) string {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join("..", "store", relFile))
	if err != nil {
		t.Fatalf("read %s: %v", relFile, err)
	}
	marker := "const " + constName + " = `"
	start := strings.Index(string(raw), marker)
	if start < 0 {
		t.Fatalf("const %s not found in %s", constName, relFile)
	}
	rest := string(raw)[start+len(marker):]
	end := strings.IndexByte(rest, '`')
	if end < 0 {
		t.Fatalf("unterminated const %s in %s", constName, relFile)
	}
	return strings.TrimSpace(rest[:end])
}

func TestSecurity3410_3411_3412_PG17ExplainZeroTempSpills(t *testing.T) {
	pool, _ := setupIsolatedGalleryPool(t)
	ctx := t.Context()

	// Seed a multi-room dataset including departed members, enterprise memberships,
	// and withdrawn queued inbox messages so every new CTE path executes non-trivially.
	seedSQL := `
BEGIN;
INSERT INTO accounts(id, email, password_hash)
SELECT 'acc_ex_' || g, 'ex' || g || '@3410.test', 'h' FROM generate_series(1, 20) g;
INSERT INTO actors(id, tenant_id, kind, display_name, account_id, handle)
SELECT 'act_ex_' || g, 'ten_ex', 'human', 'User ' || g, 'acc_ex_' || g, NULL FROM generate_series(1, 20) g
UNION ALL
SELECT 'ag_ex_1', 'ten_ex', 'agent', 'Agent 1', NULL, 'ag_ex_1';
INSERT INTO enterprise_organizations(id, tenant_id, slug, display_name, status)
VALUES ('org_ex', 'ten_ex', 'org-ex', 'Org Ex', 'active');
INSERT INTO enterprise_memberships(id, org_id, tenant_id, account_id, actor_id, role, status, seat_occupied) VALUES
  ('em_ex_1', 'org_ex', 'ten_ex', 'acc_ex_1', 'act_ex_1', 'owner', 'active', true),
  ('em_ex_2', 'org_ex', 'ten_ex', 'acc_ex_2', NULL, 'member', 'suspended', false);
INSERT INTO local_computers(computer_id, display_name, status, owner_tenant_id, owner_actor_id, last_seen_at)
VALUES ('comp_ex_1', 'Comp 1', 'online', 'ten_ex', 'act_ex_1', now());
INSERT INTO agent_registrations(actor_id, tenant_id, agent_management_id, status, instructions, runtime_model, created_by_actor_id, computer_id, local_runtime_type, workspace_grant_id)
VALUES ('ag_ex_1', 'ten_ex', 'mgmt_ex_1', 'active', 'inst', 'm', 'act_ex_1', 'comp_ex_1', 'codex', 'grant_1');
INSERT INTO agent_access_credentials(id, token_hash, tenant_id, agent_actor_id, agent_management_id, label, assignment_revision)
VALUES ('cred_ex_1', decode(repeat('ab', 32), 'hex'), 'ten_ex', 'ag_ex_1', 'mgmt_ex_1', 'ex', 1);
INSERT INTO rooms(id, tenant_id, name, created_by_actor_id)
SELECT 'rm_ex_' || g, 'ten_ex', 'Explain Room ' || g, 'act_ex_1' FROM generate_series(1, 15) g;
INSERT INTO room_members(room_id, tenant_id, actor_id, role, added_by_actor_id, membership_epoch_id)
SELECT 'rm_ex_' || g, 'ten_ex', 'act_ex_1', 'owner', 'act_ex_1', 'ep_ex_1_' || g FROM generate_series(1, 15) g
UNION ALL
SELECT 'rm_ex_' || g, 'ten_ex', 'act_ex_3', 'member', 'act_ex_1', 'ep_ex_3_' || g FROM generate_series(1, 15) g;
INSERT INTO room_member_states(room_id, actor_id, left_at, left_room_seq, participation_epoch_id)
VALUES ('rm_ex_2', 'act_ex_3', now() - interval '1 hour', 0, 'ep_ex_3_2');
INSERT INTO documents(id, tenant_id, title, format, owner_actor_id, owner_actor_kind, creator_actor_id, creator_actor_kind, status)
SELECT 'doc_ex_' || g, 'ten_ex', CASE WHEN g % 5 = 0 THEN 'Explain Target ' || g ELSE 'Doc ' || g END, 'plain_text',
       'act_ex_1', 'human', 'act_ex_1', 'human', 'active' FROM generate_series(1, 200) g;
INSERT INTO document_versions(id, tenant_id, document_id, version_number, filename, representation_format, media_type, size_bytes, sha256, content_object_id, source, created_by_actor_id)
SELECT 'ver_ex_' || g, 'ten_ex', 'doc_ex_' || g, 1, 'f_' || g || '.txt', 'plain_text', 'text/plain', 512 + g, repeat('c', 64), 'obj_ex_' || g, 'ordinary_upload', 'act_ex_1'
FROM generate_series(1, 200) g;
UPDATE documents d SET current_version_id = 'ver_' || substring(d.id FROM 5) WHERE d.tenant_id = 'ten_ex';
INSERT INTO document_texts(document_id, tenant_id, status, markdown, markdown_sha256, search_text, longest_line_bytes, source_kind, source_id)
SELECT 'doc_ex_' || g, 'ten_ex', 'ready', 'body explain target ' || g, repeat('d', 64), 'body explain target ' || g, 32, 'file_version', 'ver_ex_' || g
FROM generate_series(1, 200) g;
INSERT INTO document_context_bindings(id, tenant_id, document_id, binding_kind, room_id, status, role)
SELECT 'bnd_ex_' || g, 'ten_ex', 'doc_ex_' || g, 'room', 'rm_ex_' || (1 + (g % 15)), 'active', 'editor'
FROM generate_series(1, 200) g;
INSERT INTO agent_execution_contexts(context_key, tenant_id, agent_actor_id, agent_management_id, context_kind, target_residency, room_id, membership_epoch_id, room_kind)
VALUES ('ctx_ex_1', 'ten_ex', 'ag_ex_1', 'mgmt_ex_1', 'meta', 'active', 'rm_ex_1', 'ep_ex_1_1', 'collaboration');
INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, attachments, message_kind)
VALUES ('msg_ex_w1', 'ten_ex', 'rm_ex_1', 'act_ex_1', 'withdrawn', '[{"type":"text","content":"w"}]'::jsonb,
        '[{"id":"att_ex_1","document_id":"doc_ex_15","document_version_id":"ver_ex_15","filename":"f_15.txt","media_type":"text/plain","size_bytes":527,"sha256":"cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc"}]'::jsonb,
        'conversation');
INSERT INTO agent_runtime_inputs(context_key, input_id, payload, payload_hash, source_kind, source_message_id, source_inbox_id, status, selection_result)
VALUES ('ctx_ex_1', 'in_ex_w1', '{"acceptedNotification":{"messages":[]}}'::jsonb, decode(repeat('11', 32), 'hex'),
        'inbox', 'msg_ex_w1', 'room:rm_ex_1', 'handled', '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb);
COMMIT;
ANALYZE;
`
	if _, err := pool.Exec(ctx, seedSQL); err != nil {
		t.Fatalf("seed explain fixture: %v", err)
	}

	conn, err := pool.Acquire(ctx)
	if err != nil {
		t.Fatalf("acquire conn: %v", err)
	}
	defer conn.Release()

	// Auth query mirrors agentcredential.AuthenticateInTx with dual-path enterprise exclusion.
	authSQL := `SELECT credential.id, registration.tenant_id
		FROM agent_access_credentials credential
		JOIN agent_registrations registration
		  ON registration.actor_id = credential.agent_actor_id
		 AND registration.tenant_id = credential.tenant_id
		 AND registration.agent_management_id = credential.agent_management_id
		 AND registration.status = 'active'
		WHERE credential.token_hash = $1
		  AND ` + agentcredential.LiveSQL + `
		  AND NOT EXISTS (
		      SELECT 1 FROM enterprise_memberships em
		      WHERE em.tenant_id = registration.tenant_id
		        AND em.actor_id IN (registration.created_by_actor_id, registration.represented_human_actor_id, registration.user_artifact_owner_actor_id)
		        AND em.status <> 'active'
		  )
		  AND NOT EXISTS (
		      SELECT 1 FROM actors a
		      JOIN enterprise_memberships em ON em.tenant_id = a.tenant_id AND em.account_id = a.account_id
		      WHERE a.tenant_id = registration.tenant_id
		        AND a.id IN (registration.created_by_actor_id, registration.represented_human_actor_id, registration.user_artifact_owner_actor_id)
		        AND a.account_id IS NOT NULL AND em.status <> 'active'
		  )
		  AND NOT EXISTS (
		      SELECT 1 FROM local_computers lc
		      JOIN enterprise_memberships em ON em.tenant_id = lc.owner_tenant_id AND em.actor_id = lc.owner_actor_id
		      WHERE lc.computer_id = registration.computer_id AND lc.owner_tenant_id = registration.tenant_id AND em.status <> 'active'
		  )
		  AND NOT EXISTS (
		      SELECT 1 FROM local_computers lc
		      JOIN actors a ON a.tenant_id = lc.owner_tenant_id AND a.id = lc.owner_actor_id
		      JOIN enterprise_memberships em ON em.tenant_id = a.tenant_id AND em.account_id = a.account_id
		      WHERE lc.computer_id = registration.computer_id AND lc.owner_tenant_id = registration.tenant_id
		        AND a.account_id IS NOT NULL AND em.status <> 'active'
		  )`

	getVersionKeySQL := loadCompiledSQLCConst(t, "message_attachment.sql.go", "getAccessibleVersionObjectKey")
	resolveStrictSQL := loadCompiledSQLCConst(t, "document_human_access.sql.go", "resolveHumanDocumentAccessV2Strict")
	listRoomDocsSQL := loadCompiledSQLCConst(t, "document_room_access.sql.go", "listRoomDocumentIDsForHuman")
	removeWithdrawnSQL := loadCompiledSQLCConst(t, "message_context_feedback.sql.go", "removeWithdrawnMessageReferences")

	cases := []struct {
		name              string
		sql               string
		args              string
		requireZeroSubpln bool
		wrapRollback      bool
	}{
		{
			name:              "searchHits_active_with_withdrawn",
			sql:               searchHitsSQL,
			args:              `'acc_ex_3','target',NULL::timestamptz,NULL::text,51,'ten_ex'::text,60`,
			requireZeroSubpln: true,
		},
		{
			name:              "searchHits_suspended",
			sql:               searchHitsSQL,
			args:              `'acc_ex_2','target',NULL::timestamptz,NULL::text,51,'ten_ex'::text,60`,
			requireZeroSubpln: true,
		},
		{
			name:              "storageSummary_active_with_withdrawn",
			sql:               activeStorageSummarySQL,
			args:              `'act_ex_3','ten_ex','acc_ex_3',20`,
			requireZeroSubpln: true,
		},
		{
			name:              "storageSummary_suspended",
			sql:               activeStorageSummarySQL,
			args:              `'act_ex_2','ten_ex','acc_ex_2',20`,
			requireZeroSubpln: true,
		},
		{
			name: "getAccessibleVersionObjectKey_sqlc",
			sql:  getVersionKeySQL,
			args: `false,ARRAY['rm_ex_1']::text[],'act_ex_3','ver_ex_15','doc_ex_15'`,
		},
		{
			name: "resolveHumanDocumentAccessV2Strict_sqlc",
			sql:  resolveStrictSQL,
			args: `'acc_ex_3','doc_ex_15'`,
		},
		{
			name: "listRoomDocumentIDsForHuman_sqlc",
			sql:  listRoomDocsSQL,
			args: `false,NULL::timestamptz,'',20,'acc_ex_3','rm_ex_1'`,
		},
		{
			name:         "removeWithdrawnMessageReferences_sqlc",
			sql:          removeWithdrawnSQL,
			args:         `'ten_ex','rm_ex_1','msg_ex_w1'`,
			wrapRollback: true,
		},
		{
			name: "agentcredential_dual_path_auth",
			sql:  authSQL,
			args: `decode(repeat('ab', 32), 'hex')`,
		},
	}

	modes := []struct {
		name    string
		mode    string
		warmups int
	}{
		{"force_custom", "force_custom_plan", 0},
		{"force_generic", "force_generic_plan", 0},
		{"auto_warm", "auto", 7},
	}

	for i, tc := range cases {
		for j, pm := range modes {
			stmt := fmt.Sprintf("sec3410_ex_%d_%d", i, j)
			if _, err := conn.Exec(ctx, "SET plan_cache_mode = "+pm.mode, pgx.QueryExecModeSimpleProtocol); err != nil {
				t.Fatalf("SET plan_cache_mode: %v", err)
			}
			if _, err := conn.Exec(ctx, "PREPARE "+stmt+" AS "+tc.sql, pgx.QueryExecModeSimpleProtocol); err != nil {
				t.Fatalf("PREPARE %s (%s): %v", tc.name, pm.mode, err)
			}
			execSQL := "EXECUTE " + stmt + "(" + tc.args + ")"
			for w := 0; w < pm.warmups; w++ {
				if tc.wrapRollback {
					if _, err := conn.Exec(ctx, "BEGIN", pgx.QueryExecModeSimpleProtocol); err != nil {
						t.Fatalf("BEGIN warmup %s: %v", tc.name, err)
					}
				}
				rows, err := conn.Query(ctx, execSQL, pgx.QueryExecModeSimpleProtocol)
				if err != nil {
					if tc.wrapRollback {
						_, _ = conn.Exec(ctx, "ROLLBACK", pgx.QueryExecModeSimpleProtocol)
					}
					t.Fatalf("warmup %s (%s): %v", tc.name, pm.mode, err)
				}
				for rows.Next() {
				}
				rows.Close()
				if tc.wrapRollback {
					if _, err := conn.Exec(ctx, "ROLLBACK", pgx.QueryExecModeSimpleProtocol); err != nil {
						t.Fatalf("ROLLBACK warmup %s: %v", tc.name, err)
					}
				}
			}
			if tc.wrapRollback {
				if _, err := conn.Exec(ctx, "BEGIN", pgx.QueryExecModeSimpleProtocol); err != nil {
					t.Fatalf("BEGIN explain %s: %v", tc.name, err)
				}
			}
			var raw []byte
			explainErr := conn.QueryRow(ctx, "EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) "+execSQL, pgx.QueryExecModeSimpleProtocol).Scan(&raw)
			if tc.wrapRollback {
				_, _ = conn.Exec(ctx, "ROLLBACK", pgx.QueryExecModeSimpleProtocol)
			}
			_, _ = conn.Exec(ctx, "DEALLOCATE "+stmt, pgx.QueryExecModeSimpleProtocol)
			if explainErr != nil {
				t.Fatalf("EXPLAIN %s (%s): %v", tc.name, pm.mode, explainErr)
			}

			var envs []secExplainEnvelope
			if err := json.Unmarshal(raw, &envs); err != nil || len(envs) != 1 {
				t.Fatalf("unmarshal EXPLAIN %s (%s): %v", tc.name, pm.mode, err)
			}
			var tempRead, tempWritten int64
			var subPlans int
			walkSecExplainNodes(envs[0].Plan, func(n secExplainNode) {
				tempRead += n.TempReadBlocks
				tempWritten += n.TempWrittenBlocks
				if n.ParentRelationship == "SubPlan" {
					subPlans++
				}
			})
			if tempRead != 0 || tempWritten != 0 {
				t.Fatalf("PG17 EXPLAIN %s [%s] temp spill detected: read=%d written=%d\n%s",
					tc.name, pm.name, tempRead, tempWritten, string(raw))
			}
			if tc.requireZeroSubpln && subPlans != 0 {
				t.Fatalf("PG17 EXPLAIN %s [%s] subplans=%d want 0\n%s",
					tc.name, pm.name, subPlans, string(raw))
			}
			t.Logf("PG17 EXPLAIN %-40s [%-13s]: exec=%.3fms subplans=%d temp_spills=0",
				tc.name, pm.name, envs[0].ExecutionTime, subPlans)
		}
	}
}
