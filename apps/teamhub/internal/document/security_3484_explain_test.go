package document

import (
	"encoding/json"
	"fmt"
	"testing"

	"github.com/jackc/pgx/v5"
)

func TestSecurity3484PG17ExplainZeroTempSpills(t *testing.T) {
	pool, _ := setupIsolatedGalleryPool(t)
	ctx := t.Context()

	// Seed a multi-room dataset covering standalone uploads, withdrawn message
	// attachments, dual withdrawn messages, room-scoped binding provenance
	// events, departed room members, and suspended enterprise memberships.
	seedSQL := `
BEGIN;
INSERT INTO accounts(id, email, password_hash)
SELECT 'acc_ex3484_' || g, 'ex3484_' || g || '@sec.test', 'h' FROM generate_series(1, 20) g;
INSERT INTO actors(id, tenant_id, kind, display_name, account_id, handle)
SELECT 'act_ex3484_' || g, 'ten_ex3484', 'human', 'User ' || g, 'acc_ex3484_' || g, NULL FROM generate_series(1, 20) g
UNION ALL
SELECT 'ag_ex3484_1', 'ten_ex3484', 'agent', 'Agent 1', NULL, 'ag_ex3484_1';
INSERT INTO enterprise_organizations(id, tenant_id, slug, display_name, status)
VALUES ('org_ex3484', 'ten_ex3484', 'org-ex3484', 'Org Ex 3484', 'active');
INSERT INTO enterprise_memberships(id, org_id, tenant_id, account_id, actor_id, role, status, seat_occupied) VALUES
  ('em_ex3484_1', 'org_ex3484', 'ten_ex3484', 'acc_ex3484_1', 'act_ex3484_1', 'owner', 'active', true),
  ('em_ex3484_2', 'org_ex3484', 'ten_ex3484', 'acc_ex3484_2', NULL, 'member', 'suspended', false);
INSERT INTO agent_registrations(actor_id, tenant_id, agent_management_id, status, instructions, runtime_model, created_by_actor_id, computer_id, local_runtime_type, workspace_grant_id)
VALUES ('ag_ex3484_1', 'ten_ex3484', 'mgmt_ex3484_1', 'active', 'inst', 'm', 'act_ex3484_1', 'comp_ex3484_1', 'codex', 'grant_1');
INSERT INTO rooms(id, tenant_id, name, created_by_actor_id)
SELECT 'rm_ex3484_' || g, 'ten_ex3484', 'Explain Room ' || g, 'act_ex3484_1' FROM generate_series(1, 15) g;
INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, attachments, message_kind, created_at)
VALUES ('msg_ex3484_root', 'ten_ex3484', 'rm_ex3484_1', 'act_ex3484_1', 'thread root', '[{"type":"text","content":"root"}]'::jsonb, '[]'::jsonb, 'conversation', now() - interval '12 minutes');
INSERT INTO rooms(id, tenant_id, name, created_by_actor_id, parent_room_id, root_message_id)
VALUES ('rm_ex3484_1_t1', 'ten_ex3484', 'Explain Thread 1', 'act_ex3484_1', 'rm_ex3484_1', 'msg_ex3484_root');
INSERT INTO room_members(room_id, tenant_id, actor_id, role, added_by_actor_id, membership_epoch_id)
SELECT 'rm_ex3484_' || g, 'ten_ex3484', 'act_ex3484_1', 'owner', 'act_ex3484_1', 'ep_ex3484_1_' || g FROM generate_series(1, 15) g
UNION ALL
SELECT 'rm_ex3484_' || g, 'ten_ex3484', 'act_ex3484_3', 'member', 'act_ex3484_1', 'ep_ex3484_3_' || g FROM generate_series(1, 15) g;
INSERT INTO room_member_states(room_id, actor_id, left_at, left_room_seq, participation_epoch_id)
VALUES ('rm_ex3484_2', 'act_ex3484_3', now() - interval '1 hour', 0, 'ep_ex3484_3_2');
INSERT INTO documents(id, tenant_id, title, format, owner_actor_id, owner_actor_kind, creator_actor_id, creator_actor_kind, status, created_at, updated_at)
SELECT 'doc_ex3484_' || g, 'ten_ex3484', CASE WHEN g % 5 = 0 THEN 'Explain Target ' || g ELSE 'Doc ' || g END, 'plain_text',
       'act_ex3484_1', 'human', 'act_ex3484_1', 'human', 'active',
       now() - interval '10 minutes', now() - interval '10 minutes'
FROM generate_series(1, 200) g;
INSERT INTO document_versions(id, tenant_id, document_id, version_number, filename, representation_format, media_type, size_bytes, sha256, content_object_id, source, created_by_actor_id)
SELECT 'ver_ex3484_' || g, 'ten_ex3484', 'doc_ex3484_' || g, 1, 'f_' || g || '.txt', 'plain_text', 'text/plain', 512 + g, repeat('c', 64), 'obj_ex3484_' || g, 'ordinary_upload', 'act_ex3484_1'
FROM generate_series(1, 200) g;
UPDATE documents d SET current_version_id = 'ver_ex3484_' || substring(d.id FROM 12) WHERE d.tenant_id = 'ten_ex3484';
INSERT INTO document_texts(document_id, tenant_id, status, markdown, markdown_sha256, search_text, longest_line_bytes, source_kind, source_id)
SELECT 'doc_ex3484_' || g, 'ten_ex3484', 'ready', 'body explain target ' || g, repeat('d', 64), 'body explain target ' || g, 32, 'file_version', 'ver_ex3484_' || g
FROM generate_series(1, 200) g;
INSERT INTO document_context_bindings(id, tenant_id, document_id, binding_kind, room_id, status, role, created_at, updated_at)
SELECT 'bnd_ex3484_' || g, 'ten_ex3484', 'doc_ex3484_' || g, 'room', 'rm_ex3484_' || (1 + (g % 15)), 'active',
       CASE WHEN g IN (15, 30) THEN 'manager' ELSE 'editor' END,
       now() - interval '5 minutes', now() - interval '5 minutes'
FROM generate_series(1, 200) g;
INSERT INTO document_events(id, tenant_id, document_id, sequence, event_type, actor_id, resource_kind, resource_id, projection_version, occurred_at) VALUES
  ('de_ex3484_1', 'ten_ex3484', 'doc_ex3484_15', 1, 'document.created', 'act_ex3484_1', 'document_version', 'ver_ex3484_15', 1, now() - interval '10 minutes'),
  ('de_ex3484_2', 'ten_ex3484', 'doc_ex3484_15', 2, 'document.binding_updated', 'act_ex3484_1', 'binding_context', 'room_message_attachment:rm_ex3484_1|cmd1', 1, now() - interval '5 minutes'),
  ('de_ex3484_3', 'ten_ex3484', 'doc_ex3484_30', 1, 'document.created', 'act_ex3484_1', 'document_version', 'ver_ex3484_30', 1, now() - interval '10 minutes'),
  ('de_ex3484_4', 'ten_ex3484', 'doc_ex3484_30', 2, 'document.binding_updated', 'act_ex3484_1', 'binding_context', 'room_standalone:rm_ex3484_1|cmd2', 1, now() - interval '4 minutes');
INSERT INTO agent_execution_contexts(context_key, tenant_id, agent_actor_id, agent_management_id, context_kind, target_residency, room_id, membership_epoch_id, room_kind)
VALUES ('ctx_ex3484_1', 'ten_ex3484', 'ag_ex3484_1', 'mgmt_ex3484_1', 'meta', 'active', 'rm_ex3484_1', 'ep_ex3484_1_1', 'collaboration');
INSERT INTO messages(id, tenant_id, room_id, author_actor_id, body, segments, attachments, message_kind, created_at) VALUES
  ('msg_ex3484_w1', 'ten_ex3484', 'rm_ex3484_1', 'act_ex3484_1', 'withdrawn 1', '[{"type":"text","content":"w1"}]'::jsonb,
   '[{"id":"att_ex3484_1","document_id":"doc_ex3484_15","document_version_id":"ver_ex3484_15","filename":"f_15.txt","media_type":"text/plain","size_bytes":527,"sha256":"cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc"}]'::jsonb,
   'conversation', now() - interval '3 minutes'),
  ('msg_ex3484_w2', 'ten_ex3484', 'rm_ex3484_1', 'act_ex3484_1', 'withdrawn 2', '[{"type":"document","document_id":"doc_ex3484_30","presentation":"card"}]'::jsonb,
   '[]'::jsonb,
   'conversation', now() - interval '2 minutes');
INSERT INTO room_events(event_id, tenant_id, room_id, room_seq, event_type, actor_id, resource_id, payload, occurred_at) VALUES
  ('re_ex3484_1', 'ten_ex3484', 'rm_ex3484_1', 1, 'document.created', 'act_ex3484_1', 'doc_ex3484_15', '{"kind":"document.created"}'::jsonb, now() - interval '3 minutes'),
  ('re_ex3484_2', 'ten_ex3484', 'rm_ex3484_1', 2, 'message.created', 'act_ex3484_1', 'msg_ex3484_w1', '{"kind":"message.created"}'::jsonb, now() - interval '3 minutes'),
  ('re_ex3484_3', 'ten_ex3484', 'rm_ex3484_1', 3, 'message.created', 'act_ex3484_1', 'msg_ex3484_w2', '{"kind":"message.created"}'::jsonb, now() - interval '2 minutes');
UPDATE messages SET room_seq = 2 WHERE id = 'msg_ex3484_w1';
UPDATE messages SET room_seq = 3 WHERE id = 'msg_ex3484_w2';
INSERT INTO agent_runtime_inputs(context_key, input_id, payload, payload_hash, source_kind, source_message_id, source_inbox_id, status, selection_result) VALUES
  ('ctx_ex3484_1', 'in_ex3484_w1', '{"acceptedNotification":{"messages":[]}}'::jsonb, decode(repeat('11', 32), 'hex'),
   'inbox', 'msg_ex3484_w1', 'room:rm_ex3484_1', 'handled', '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb),
  ('ctx_ex3484_1', 'in_ex3484_w2', '{"acceptedNotification":{"messages":[]}}'::jsonb, decode(repeat('22', 32), 'hex'),
   'inbox', 'msg_ex3484_w2', 'room:rm_ex3484_1', 'handled', '{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb);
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
			args:              `'acc_ex3484_3','target',NULL::timestamptz,NULL::text,51,'ten_ex3484'::text,60`,
			requireZeroSubpln: true,
		},
		{
			name:              "searchHits_suspended",
			sql:               searchHitsSQL,
			args:              `'acc_ex3484_2','target',NULL::timestamptz,NULL::text,51,'ten_ex3484'::text,60`,
			requireZeroSubpln: true,
		},
		{
			name:              "storageSummary_active_with_withdrawn",
			sql:               activeStorageSummarySQL,
			args:              `'act_ex3484_3','ten_ex3484','acc_ex3484_3',20`,
			requireZeroSubpln: true,
		},
		{
			name:              "storageSummary_suspended",
			sql:               activeStorageSummarySQL,
			args:              `'act_ex3484_2','ten_ex3484','acc_ex3484_2',20`,
			requireZeroSubpln: true,
		},
		{
			name: "resolveHumanDocumentAccessV2Strict_sqlc",
			sql:  loadCompiledSQLCConst(t, "document_human_access.sql.go", "resolveHumanDocumentAccessV2Strict"),
			args: `'acc_ex3484_3','doc_ex3484_15'`,
		},
		{
			name: "getEffectiveDocumentForHuman_sqlc",
			sql:  loadCompiledSQLCConst(t, "document_human_access.sql.go", "getEffectiveDocumentForHuman"),
			args: `'acc_ex3484_3','doc_ex3484_15'`,
		},
		{
			name: "getEffectiveDocumentsForHuman_sqlc",
			sql:  loadCompiledSQLCConst(t, "document_human_access.sql.go", "getEffectiveDocumentsForHuman"),
			args: `ARRAY['doc_ex3484_15','doc_ex3484_30']::text[],'acc_ex3484_3'`,
		},
		{
			name: "listDocumentSourcesForHuman_sqlc",
			sql:  loadCompiledSQLCConst(t, "document_human_access.sql.go", "listDocumentSourcesForHuman"),
			args: `ARRAY['doc_ex3484_15','doc_ex3484_30']::text[],'acc_ex3484_3'`,
		},
		{
			name: "listRoomDocumentIDsForHuman_sqlc",
			sql:  loadCompiledSQLCConst(t, "document_room_access.sql.go", "listRoomDocumentIDsForHuman"),
			args: `false,NULL::timestamptz,'',20,'acc_ex3484_3','rm_ex3484_1'`,
		},
		{
			name: "getAccessibleVersionObjectKey_sqlc",
			sql:  loadCompiledSQLCConst(t, "message_attachment.sql.go", "getAccessibleVersionObjectKey"),
			args: `false,ARRAY['rm_ex3484_1']::text[],'act_ex3484_3','ver_ex3484_15','doc_ex3484_15'`,
		},
		{
			name: "getMessageAttachmentDocumentVersions_sqlc",
			sql:  loadCompiledSQLCConst(t, "message_attachment.sql.go", "getMessageAttachmentDocumentVersions"),
			args: `ARRAY['ver_ex3484_15','ver_ex3484_30']::text[],'rm_ex3484_1','ten_ex3484'`,
		},
		{
			name:         "lockCurrentMessageFileDocumentVersions_sqlc",
			sql:          loadCompiledSQLCConst(t, "message_attachment.sql.go", "lockCurrentMessageFileDocumentVersions"),
			args:         `ARRAY['doc_ex3484_15','doc_ex3484_30']::text[],'ten_ex3484','rm_ex3484_1'`,
			wrapRollback: true,
		},
		{
			name: "getAuthorizedMessageContextDocumentVersions_sqlc",
			sql:  loadCompiledSQLCConst(t, "message_attachment.sql.go", "getAuthorizedMessageContextDocumentVersions"),
			args: `ARRAY['ver_ex3484_15','ver_ex3484_30']::text[],'acc_ex3484_3','ten_ex3484'`,
		},
		{
			name:         "removeWithdrawnMessageReferences_sqlc",
			sql:          loadCompiledSQLCConst(t, "message_context_feedback.sql.go", "removeWithdrawnMessageReferences"),
			args:         `'ten_ex3484','rm_ex3484_1','msg_ex3484_w1'`,
			wrapRollback: true,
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
			stmt := fmt.Sprintf("sec3484_ex_%d_%d", i, j)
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
			t.Logf("PG17 EXPLAIN %-46s [%-13s]: exec=%.3fms subplans=%d temp_spills=0",
				tc.name, pm.name, envs[0].ExecutionTime, subPlans)
		}
	}
}
