package document

import (
	"context"
	"slices"
	"strings"
	"testing"
	"time"
)

func TestSearchContextBindingVisibility3134Postgres(t *testing.T) {
	ctx := context.Background()
	pool := setupIsolatedAccessSetPool(t)
	svc := New(pool)

	mustExec := func(sql string, args ...any) {
		t.Helper()
		if _, err := pool.Exec(ctx, sql, args...); err != nil {
			t.Fatalf("exec %q: %v", sql, err)
		}
	}

	const (
		tenantA, tenantB                       = "ten_3134_a", "ten_3134_b"
		accAlice, accBob, accAdmin, accMallory = "acc_3134_alice", "acc_3134_bob", "acc_3134_admin", "acc_3134_mallory"
		actAlice, actBob, actAdmin, actMallory = "act_3134_alice", "act_3134_bob", "act_3134_admin", "act_3134_mallory"
		agAliceAnotherMe                       = "ag_3134_alice_am"
		docShared, docAliceAgent, docTenantB   = "doc_3134_shared", "doc_3134_alice_ag", "doc_3134_tenant_b"
		roomAlicePrivate                       = "rm_3134_alice_priv"
		roomSharedAlpha                        = "rm_3134_shared_alpha"
		roomExMember                           = "rm_3134_ex_member"
		roomDeleting                           = "rm_3134_deleting"
		roomSuspended                          = "rm_3134_suspended"
		roomAliceAgentOnly                     = "rm_3134_alice_agent"
		roomTenantB                            = "rm_3134_tenant_b"
		wiAlicePrivate                         = "wi_3134_alice_priv"
		wiBobCreated                           = "wi_3134_bob_created"
		wiBobAssigned                          = "wi_3134_bob_assigned"
		wiBobDescRef                           = "wi_3134_bob_descref"
		wiBobCommentRef                        = "wi_3134_bob_commentref"
		wiBobGrant                             = "wi_3134_bob_grant"
		wiSuspended                            = "wi_3134_suspended"
		wiAliceAgentOnly                       = "wi_3134_alice_agent"
		wiTenantB                              = "wi_3134_tenant_b"
	)

	mustExec(`INSERT INTO accounts(id,email,password_hash) VALUES
		($1,'alice3134@ex.test','x'),
		($2,'bob3134@ex.test','x'),
		($3,'admin3134@ex.test','x'),
		($4,'mallory3134@ex.test','x')`,
		accAlice, accBob, accAdmin, accMallory)

	mustExec(`INSERT INTO actors(id,tenant_id,kind,display_name,account_id,handle) VALUES
		($1,$5,'human','Alice Owner',$7,NULL),
		($2,$5,'human','Bob Colleague',$8,NULL),
		($3,$5,'human','Admin Provisioner',$9,NULL),
		($4,$6,'human','Mallory External',$10,NULL),
		($11,$5,'agent','Alice AnotherMe',NULL,'alice-am-3134')`,
		actAlice, actBob, actAdmin, actMallory, tenantA, tenantB,
		accAlice, accBob, accAdmin, accMallory, agAliceAnotherMe)

	// Admin provisioned Alice's AnotherMe agent (#1398 pattern).
	mustExec(`INSERT INTO agent_registrations(
		actor_id,tenant_id,agent_management_id,status,instructions,runtime_model,
		created_by_actor_id,agent_type,represented_human_actor_id,user_artifact_owner_actor_id,
		computer_id,local_runtime_type,workspace_grant_id
	) VALUES($1,$2,'mgmt_3134_alice_am','active','inst','model',$3,'anotherme',$4,$4,'comp_1','codex','grant_1')`,
		agAliceAnotherMe, tenantA, actAdmin, actAlice)

	now := time.Date(2026, 12, 29, 8, 0, 0, 0, time.UTC)
	sha64 := strings.Repeat("e", 64)

	mustExec(`INSERT INTO rooms(id,tenant_id,name,created_by_actor_id,deletion_started_at,deletion_started_by_actor_id) VALUES
		($1,$8,'SECRET_PROJECT_TITAN_ACQUISITION',$10,NULL,NULL),
		($2,$8,'SHARED_ALPHA_ROOM',$10,NULL,NULL),
		($3,$8,'EX_MEMBER_OMEGA_ROOM',$10,NULL,NULL),
		($4,$8,'DELETING_GAMMA_ROOM',$10,$12,$10),
		($5,$8,'SUSPENDED_BINDING_DELTA_ROOM',$10,NULL,NULL),
		($6,$8,'ALICE_AGENT_PRIVATE_ROOM',$10,NULL,NULL),
		($7,$9,'CROSS_TENANT_TITAN_ACQUISITION_ROOM',$11,NULL,NULL)`,
		roomAlicePrivate, roomSharedAlpha, roomExMember, roomDeleting, roomSuspended,
		roomAliceAgentOnly, roomTenantB, tenantA, tenantB, actAlice, actMallory, now)

	mustExec(`INSERT INTO room_members(room_id,tenant_id,actor_id,role,added_by_actor_id) VALUES
		($1,$8,$10,'owner',$10),
		($2,$8,$10,'owner',$10),
		($2,$8,$11,'member',$10),
		($3,$8,$10,'owner',$10),
		($3,$8,$11,'member',$10),
		($4,$8,$10,'owner',$10),
		($4,$8,$11,'member',$10),
		($5,$8,$10,'owner',$10),
		($5,$8,$11,'member',$10),
		($6,$8,$10,'owner',$10),
		($6,$8,$12,'member',$10),
		($7,$9,$13,'owner',$13)`,
		roomAlicePrivate, roomSharedAlpha, roomExMember, roomDeleting, roomSuspended,
		roomAliceAgentOnly, roomTenantB, tenantA, tenantB, actAlice, actBob, agAliceAnotherMe, actMallory)

	for i, spec := range []struct{ id, tenant, title, creator string }{
		{wiAlicePrivate, tenantA, "SECRET_LAYOFF_BOB_Q1_PLAN", actAlice},
		{wiBobCreated, tenantA, "BOB_CREATED_ITEM_ZETA", actBob},
		{wiBobAssigned, tenantA, "BOB_ASSIGNED_ITEM_ETA", actAlice},
		{wiBobDescRef, tenantA, "BOB_DESCREF_ITEM_THETA", actAlice},
		{wiBobCommentRef, tenantA, "BOB_COMMENTREF_ITEM_IOTA", actAlice},
		{wiBobGrant, tenantA, "BOB_GRANTED_ITEM_KAPPA", actAlice},
		{wiSuspended, tenantA, "SUSPENDED_TASK_LAMBDA", actBob},
		{wiAliceAgentOnly, tenantA, "ALICE_AGENT_PRIVATE_TASK_MU", actAlice},
		{wiTenantB, tenantB, "CROSS_TENANT_LAYOFF_BOB_Q1_TASK", actMallory},
	} {
		mustExec(`INSERT INTO work_items(id,tenant_id,number,kind,title,created_by_actor_id,updated_by_actor_id)
			VALUES($1,$2,$3,'task',$4,$5,$5)`, spec.id, spec.tenant, i+1, spec.title, spec.creator)
	}

	mustExec(`INSERT INTO work_item_assignments(work_item_id,tenant_id,actor_id,assigned_by_actor_id) VALUES
		($1,$3,$4,$5),($2,$3,$6,$5)`,
		wiBobAssigned, wiAliceAgentOnly, tenantA, actBob, actAlice, agAliceAnotherMe)
	mustExec(`INSERT INTO work_item_description_references(work_item_id,tenant_id,actor_id,ordinal)
		VALUES($1,$2,$3,0)`, wiBobDescRef, tenantA, actBob)
	mustExec(`INSERT INTO work_item_comments(id,work_item_id,tenant_id,author_actor_id,body,segments)
		VALUES('wic_3134_1',$1,$2,$3,'review','[]'::jsonb)`, wiBobCommentRef, tenantA, actAlice)
	mustExec(`INSERT INTO work_item_comment_references(comment_id,work_item_id,tenant_id,actor_id)
		VALUES('wic_3134_1',$1,$2,$3)`, wiBobCommentRef, tenantA, actBob)
	mustExec(`INSERT INTO work_item_access_grants(work_item_id,tenant_id,actor_id,granted_by_actor_id)
		VALUES($1,$2,$3,$4)`, wiBobGrant, tenantA, actBob, actAlice)

	mustExec(`INSERT INTO documents(
		id,tenant_id,title,format,owner_actor_id,owner_actor_kind,
		creator_actor_id,creator_actor_kind,status,created_at,updated_at
	) VALUES
		($1,$4,'Quarterly Budget','plain_text',$6,'human',$6,'human','active',$9,$9),
		($2,$4,'Alice Agent Private Memo','plain_text',$7,'agent',$7,'agent','active',$9,$9),
		($3,$5,'Mallory Quarterly Budget','plain_text',$8,'human',$8,'human','active',$9,$9)`,
		docShared, docAliceAgent, docTenantB, tenantA, tenantB, actAlice, agAliceAnotherMe, actMallory, now)

	mustExec(`INSERT INTO document_texts(
		document_id,tenant_id,status,markdown,markdown_sha256,search_text,
		longest_line_bytes,source_kind,source_id
	) VALUES
		($1,$2,'ready','Approved fy2026 forecast numbers','`+sha64+`','Approved fy2026 forecast numbers',32,'file_version','ver_3134_shared')`,
		docShared, tenantA)

	// Share docShared directly with Bob and provisioning Admin as viewers.
	mustExec(`INSERT INTO document_direct_collaborators(
		id,tenant_id,document_id,target_actor_id,role,status,grantor_actor_id,version
	) VALUES
		('col_3134_bob',$1,$2,$3,'viewer','active',$5,1),
		('col_3134_admin',$1,$2,$4,'viewer','active',$5,1)`,
		tenantA, docShared, actBob, actAdmin, actAlice)

	// Bind docShared to Alice's private contexts, Bob-visible contexts, suspended/deleting contexts,
	// and Alice's AnotherMe contexts; bind docTenantB to Mallory's tenantB contexts.
	mustExec(`INSERT INTO document_context_bindings(
		id,tenant_id,document_id,binding_kind,room_id,work_item_id,role,status
	) VALUES
		('b_3134_rm_secret',$1,$3,'room',$5,NULL,'editor','active'),
		('b_3134_rm_shared',$1,$3,'room',$6,NULL,'editor','active'),
		('b_3134_rm_ex',$1,$3,'room',$7,NULL,'editor','active'),
		('b_3134_rm_del',$1,$3,'room',$8,NULL,'editor','active'),
		('b_3134_rm_susp',$1,$3,'room',$9,NULL,'editor','suspended'),
		('b_3134_rm_ag',$1,$3,'room',$10,NULL,'editor','active'),
		('b_3134_rm_tenb',$2,$4,'room',$11,NULL,'editor','active'),
		('b_3134_wi_secret',$1,$3,'task',NULL,$12,'editor','active'),
		('b_3134_wi_created',$1,$3,'task',NULL,$13,'editor','active'),
		('b_3134_wi_assigned',$1,$3,'task',NULL,$14,'editor','active'),
		('b_3134_wi_descref',$1,$3,'task',NULL,$15,'editor','active'),
		('b_3134_wi_commentref',$1,$3,'task',NULL,$16,'editor','active'),
		('b_3134_wi_grant',$1,$3,'task',NULL,$17,'editor','active'),
		('b_3134_wi_susp',$1,$3,'task',NULL,$18,'editor','suspended'),
		('b_3134_wi_ag',$1,$3,'task',NULL,$19,'editor','active'),
		('b_3134_wi_tenb',$2,$4,'task',NULL,$20,'editor','active')`,
		tenantA, tenantB, docShared, docTenantB,
		roomAlicePrivate, roomSharedAlpha, roomExMember, roomDeleting, roomSuspended, roomAliceAgentOnly, roomTenantB,
		wiAlicePrivate, wiBobCreated, wiBobAssigned, wiBobDescRef, wiBobCommentRef, wiBobGrant, wiSuspended, wiAliceAgentOnly, wiTenantB)

	searchIDs := func(t *testing.T, accountID, tenantID, query string) ([]string, []Document) {
		t.Helper()
		page, err := svc.Search(ctx, SearchInput{
			AccountID: accountID,
			TenantID:  tenantID,
			Query:     query,
			Limit:     50,
		})
		if err != nil {
			t.Fatalf("Search(account=%s, tenant=%s, q=%q): %v", accountID, tenantID, query, err)
		}
		ids := make([]string, len(page.Items))
		for i, item := range page.Items {
			ids[i] = item.ID
		}
		return ids, page.Items
	}

	t.Run("issue_3134_poc_private_room_and_work_item_oracle_blocked", func(t *testing.T) {
		for _, tenantFilter := range []string{"", tenantA} {
			for _, secretQuery := range []string{"TITAN_ACQUISITION", "LAYOFF_BOB_Q1"} {
				ids, _ := searchIDs(t, accBob, tenantFilter, secretQuery)
				if len(ids) != 0 {
					t.Errorf("Bob Search(tenant=%q, q=%q) returned hits=%d (%v), want 0",
						tenantFilter, secretQuery, len(ids), ids)
				}
			}
		}
	})

	t.Run("positive_controls_owner_visible_contexts_and_doc_text", func(t *testing.T) {
		// Alice sees her own private room and private work item in Search.
		for _, q := range []string{"TITAN_ACQUISITION", "LAYOFF_BOB_Q1", "ALICE_AGENT_PRIVATE_ROOM", "ALICE_AGENT_PRIVATE_TASK_MU"} {
			ids, _ := searchIDs(t, accAlice, tenantA, q)
			if !slices.Equal(ids, []string{docShared}) {
				t.Fatalf("Alice Search(%q) = %v, want [%s]", q, ids, docShared)
			}
		}
		// Bob still matches docShared via title, body, shared room, and all 5 visible task branches.
		for _, q := range []string{
			"Quarterly Budget",
			"fy2026 forecast",
			"SHARED_ALPHA_ROOM",
			"BOB_CREATED_ITEM_ZETA",
			"BOB_ASSIGNED_ITEM_ETA",
			"BOB_DESCREF_ITEM_THETA",
			"BOB_COMMENTREF_ITEM_IOTA",
			"BOB_GRANTED_ITEM_KAPPA",
		} {
			ids, _ := searchIDs(t, accBob, tenantA, q)
			if !slices.Equal(ids, []string{docShared}) {
				t.Fatalf("Bob Search(%q) = %v, want [%s]", q, ids, docShared)
			}
		}
	})

	t.Run("removed_room_member_loses_room_name_search_match", func(t *testing.T) {
		// Before removal, Bob is an active member of EX_MEMBER_OMEGA_ROOM.
		beforeIDs, _ := searchIDs(t, accBob, tenantA, "EX_MEMBER_OMEGA_ROOM")
		if !slices.Equal(beforeIDs, []string{docShared}) {
			t.Fatalf("Bob Search(EX_MEMBER_OMEGA_ROOM) before removal = %v, want [%s]", beforeIDs, docShared)
		}
		// Remove Bob from the room; active_room_members no longer contains Bob.
		mustExec(`DELETE FROM room_members WHERE room_id=$1 AND tenant_id=$2 AND actor_id=$3`,
			roomExMember, tenantA, actBob)
		afterIDs, _ := searchIDs(t, accBob, tenantA, "EX_MEMBER_OMEGA_ROOM")
		if len(afterIDs) != 0 {
			t.Fatalf("Bob Search(EX_MEMBER_OMEGA_ROOM) after removal = %v, want 0 hits", afterIDs)
		}
		// Alice remains an active member and still matches.
		aliceIDs, _ := searchIDs(t, accAlice, tenantA, "EX_MEMBER_OMEGA_ROOM")
		if !slices.Equal(aliceIDs, []string{docShared}) {
			t.Fatalf("Alice Search(EX_MEMBER_OMEGA_ROOM) = %v, want [%s]", aliceIDs, docShared)
		}
	})

	t.Run("deleting_rooms_suspended_bindings_cross_tenant_and_1398_admin_isolation", func(t *testing.T) {
		// Deleting room and suspended bindings must never match even for members/creators.
		for _, q := range []string{"DELETING_GAMMA_ROOM", "SUSPENDED_BINDING_DELTA_ROOM", "SUSPENDED_TASK_LAMBDA"} {
			if ids, _ := searchIDs(t, accBob, tenantA, q); len(ids) != 0 {
				t.Fatalf("Bob Search(%q) = %v, want 0 hits", q, ids)
			}
			if ids, _ := searchIDs(t, accAlice, tenantA, q); len(ids) != 0 {
				t.Fatalf("Alice Search(%q) = %v, want 0 hits", q, ids)
			}
		}
		// Alice cannot match Bob-only created work item.
		if ids, _ := searchIDs(t, accAlice, tenantA, "BOB_CREATED_ITEM_ZETA"); len(ids) != 0 {
			t.Fatalf("Alice Search(BOB_CREATED_ITEM_ZETA) = %v, want 0 hits", ids)
		}
		// Cross-tenant isolation: Bob cannot match tenantB names, Mallory cannot match tenantA names.
		for _, tf := range []string{"", tenantA, tenantB} {
			for _, q := range []string{"CROSS_TENANT_TITAN", "CROSS_TENANT_LAYOFF_BOB_Q1"} {
				if ids, _ := searchIDs(t, accBob, tf, q); len(ids) != 0 {
					t.Fatalf("Bob Search(tenant=%q, q=%q) = %v, want 0 hits", tf, q, ids)
				}
			}
		}
		for _, tf := range []string{"", tenantB, tenantA} {
			for _, q := range []string{"PROJECT_TITAN_ACQUISITION", "SHARED_ALPHA_ROOM", "BOB_CREATED_ITEM_ZETA"} {
				if ids, _ := searchIDs(t, accMallory, tf, q); len(ids) != 0 {
					t.Fatalf("Mallory Search(tenant=%q, q=%q) = %v, want 0 hits", tf, q, ids)
				}
			}
		}
		// Mallory searching substrings shared with tenantB rooms/tasks must only hit tenantB docs, never tenantA.
		for _, q := range []string{"TITAN_ACQUISITION", "LAYOFF_BOB_Q1"} {
			if ids, _ := searchIDs(t, accMallory, tenantA, q); len(ids) != 0 {
				t.Fatalf("Mallory Search(tenant=%q, q=%q) = %v, want 0 hits", tenantA, q, ids)
			}
			if ids, _ := searchIDs(t, accMallory, "", q); !slices.Equal(ids, []string{docTenantB}) {
				t.Fatalf("Mallory Search(tenant=\"\", q=%q) = %v, want [%s]", q, ids, docTenantB)
			}
		}
		// Provisioning Admin (#1398): Admin provisioned Alice's AnotherMe and has direct viewer
		// access to docShared, yet must not see Alice's agent doc or probe any of Alice's
		// private or agent-bound Room/Work Item names via Search.
		for _, q := range []string{
			"Alice Agent Private Memo",
			"TITAN_ACQUISITION",
			"LAYOFF_BOB_Q1",
			"ALICE_AGENT_PRIVATE_ROOM",
			"ALICE_AGENT_PRIVATE_TASK_MU",
			"SHARED_ALPHA_ROOM",
			"BOB_CREATED_ITEM_ZETA",
		} {
			if ids, _ := searchIDs(t, accAdmin, tenantA, q); len(ids) != 0 {
				t.Fatalf("Admin Search(%q) = %v, want 0 hits", q, ids)
			}
		}
		// Admin still finds docShared via its own visible title.
		if ids, _ := searchIDs(t, accAdmin, tenantA, "Quarterly Budget"); !slices.Equal(ids, []string{docShared}) {
			t.Fatalf("Admin Search(Quarterly Budget) = %v, want [%s]", ids, docShared)
		}
	})

	t.Run("strict_1to1_parity_between_search_and_listSourcesMany", func(t *testing.T) {
		contextQueries := []struct {
			kind, contextID, token string
		}{
			{"room", roomAlicePrivate, "TITAN_ACQUISITION"},
			{"room", roomSharedAlpha, "SHARED_ALPHA_ROOM"},
			{"room", roomExMember, "EX_MEMBER_OMEGA_ROOM"},
			{"room", roomDeleting, "DELETING_GAMMA_ROOM"},
			{"room", roomSuspended, "SUSPENDED_BINDING_DELTA_ROOM"},
			{"room", roomAliceAgentOnly, "ALICE_AGENT_PRIVATE_ROOM"},
			{"task", wiAlicePrivate, "LAYOFF_BOB_Q1"},
			{"task", wiBobCreated, "BOB_CREATED_ITEM_ZETA"},
			{"task", wiBobAssigned, "BOB_ASSIGNED_ITEM_ETA"},
			{"task", wiBobDescRef, "BOB_DESCREF_ITEM_THETA"},
			{"task", wiBobCommentRef, "BOB_COMMENTREF_ITEM_IOTA"},
			{"task", wiBobGrant, "BOB_GRANTED_ITEM_KAPPA"},
			{"task", wiSuspended, "SUSPENDED_TASK_LAMBDA"},
			{"task", wiAliceAgentOnly, "ALICE_AGENT_PRIVATE_TASK_MU"},
		}

		for _, acc := range []string{accAlice, accBob, accAdmin} {
			doc, err := svc.Get(ctx, acc, docShared)
			if err != nil {
				t.Fatalf("Get(%s, %s): %v", acc, docShared, err)
			}
			visibleContexts := make(map[string]Source, len(doc.From))
			for _, src := range doc.From {
				visibleContexts[src.BindingKind+":"+src.ContextID] = src
			}

			for _, cq := range contextQueries {
				key := cq.kind + ":" + cq.contextID
				_, visibleInSources := visibleContexts[key]
				ids, items := searchIDs(t, acc, tenantA, cq.token)
				matchedInSearch := slices.Contains(ids, docShared)
				if matchedInSearch != visibleInSources {
					t.Errorf("parity violation for account=%s context=%s (%s): matchedInSearch=%v visibleInSources=%v",
						acc, key, cq.token, matchedInSearch, visibleInSources)
				}
				for _, hit := range items {
					for _, src := range hit.From {
						if _, ok := visibleContexts[src.BindingKind+":"+src.ContextID]; !ok {
							t.Errorf("account=%s Search(%q) hydrated unexpected source %+v", acc, cq.token, src)
						}
					}
				}
			}
		}
	})
}
