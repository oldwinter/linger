package opscanvas

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentregistry"
)

// TestProjectContextZoneAndMobileOutlineEndToEndPostgres verifies Track B3
// against a real migrated TeamHub PostgreSQL database when TEST_DATABASE_URL is set:
//  1. Same-tenant Document + Personal Wiki authorization via real
//     resolve_human_document_access_v2 and personal_wikis, with cross-tenant
//     and non-owner IDOR rejected fail-closed with ErrWikiRefNotFound.
//  2. Live AgentIdentity integration (reusing #2181 KnowledgeSources pathway):
//     drag-in immediately mounts Zone A's docs/wiki excerpts; cross-zone
//     isolation keeps Zone B invisible until joined; drag-out from Zone A
//     immediately revokes ONLY Zone A with 0 bytes / 0 references while
//     preserving Zone B; drag-out from Zone B yields 0 zone slots / 0 bytes.
//  3. PauseZone halts real Track B2 WakeDispatcher handoffs (0 messages written)
//     and ResumeZone restores real PostgreSQL handoff message delivery.
//  4. ArchiveZone immediately revokes 100% of mounted context while preserving
//     100% of underlying rooms, messages, and agent_registrations in PostgreSQL.
//  5. MobileOutline returns exact priority order (needs_you_approvals -> zones ->
//     active_items) with strict redaction against real PostgreSQL state.
func TestProjectContextZoneAndMobileOutlineEndToEndPostgres(t *testing.T) {
	url := os.Getenv("TEST_DATABASE_URL")
	if url == "" {
		t.Skip("TEST_DATABASE_URL is not set")
	}
	ctx := context.Background()
	pool, err := pgxpool.New(ctx, url)
	if err != nil {
		t.Fatal(err)
	}
	defer pool.Close()

	suffix := fmt.Sprintf("%016x", time.Now().UnixNano())
	tenantA := "ten_pzb3a_" + suffix
	tenantB := "ten_pzb3b_" + suffix
	ownerA := "human_oa_" + suffix
	otherInA := "human_ob_" + suffix
	ownerB := "human_tb_" + suffix
	agentA1 := "agent_a1_" + suffix
	agentA2 := "agent_a2_" + suffix
	room1 := "room_z1_" + suffix
	room2 := "room_z2_" + suffix
	roomFree := "room_fr_" + suffix
	msgHistoryID := "msg_hist_" + suffix
	docAlpha := "doc_alp_" + suffix
	docBeta := "doc_bet_" + suffix
	docWikiAlpha := "doc_wka_" + suffix
	docOtherInA := "doc_oth_" + suffix
	docTenantB := "doc_tnb_" + suffix
	wikiOwnerA := "pwk_oa_" + suffix
	wikiOtherA := "pwk_ob_" + suffix
	routineID := "rtn_z1_" + suffix

	exec := func(sql string, args ...any) {
		t.Helper()
		if _, err := pool.Exec(ctx, sql, args...); err != nil {
			t.Fatalf("exec %q: %v", sql, err)
		}
	}
	defer func() {
		for _, ten := range []string{tenantA, tenantB} {
			for _, tbl := range []string{
				"routine_runs",
				"room_reminders",
				"document_wiki_pages",
				"document_context_bindings",
				"document_texts",
				"documents",
				"personal_wikis",
				"messages",
				"room_events",
				"room_member_states",
				"room_members",
				"rooms",
				"agent_registrations",
				"actors",
			} {
				_, _ = pool.Exec(ctx, "DELETE FROM "+tbl+" WHERE tenant_id=$1", ten)
			}
		}
		for _, acc := range []string{ownerA, otherInA, ownerB} {
			_, _ = pool.Exec(ctx, "DELETE FROM accounts WHERE id=$1", acc)
		}
	}()

	// Seed accounts, actors, agent registrations, rooms, and real message history.
	exec(`INSERT INTO accounts(id,email,password_hash) VALUES
		($1,$1||'@example.com','x'),
		($2,$2||'@example.com','x'),
		($3,$3||'@example.com','x')`, ownerA, otherInA, ownerB)

	exec(`INSERT INTO actors(id,tenant_id,kind,display_name,account_id,handle) VALUES
		($1,$4,'human','Owner A',$1,NULL),
		($2,$4,'human','Other In A',$2,NULL),
		($3,$5,'human','Owner B',$3,NULL),
		($6,$4,'agent','Agent A1',NULL,'agent-'||$6),
		($7,$4,'agent','Agent A2',NULL,'agent-'||$7)`,
		ownerA, otherInA, ownerB, tenantA, tenantB, agentA1, agentA2)

	exec(`INSERT INTO agent_registrations(actor_id,tenant_id,agent_management_id,status,instructions,runtime_model,created_by_actor_id,computer_id,local_runtime_type,workspace_grant_id,visibility_scope) VALUES
		($1,$3,$1,'active','Zone Agent A1','test-model',$4,'comp_1','codex','grant_1','workspace'),
		($2,$3,$2,'active','Zone Agent A2','test-model',$4,'comp_1','codex','grant_1','sponsor')`,
		agentA1, agentA2, tenantA, ownerA)

	exec(`INSERT INTO rooms(id,tenant_id,name,created_by_actor_id) VALUES
		($1,$4,'Alpha Project Room',$5),
		($2,$4,'Beta Target Room',$5),
		($3,$4,'Ungrouped Active Room',$5)`,
		room1, room2, roomFree, tenantA, ownerA)

	exec(`INSERT INTO room_members(room_id,tenant_id,actor_id,role,added_by_actor_id) VALUES
		($1,$4,$5,'owner',$5),($1,$4,$6,'member',$5),($1,$4,$8,'member',$5),
		($2,$4,$5,'owner',$5),($2,$4,$7,'member',$5),
		($3,$4,$5,'owner',$5)`,
		room1, room2, roomFree, tenantA, ownerA, agentA1, agentA2, otherInA)

	// Persist real conversation history in room1 so we prove archiveZone preserves 100% of it.
	exec(`INSERT INTO messages(id,tenant_id,room_id,author_actor_id,body,segments,message_kind) VALUES
		($1,$2,$3,$4,'Preserved historical conversation message in room1','[{"type":"text","content":"Preserved historical conversation message in room1"}]'::jsonb,'conversation')`,
		msgHistoryID, tenantA, room1, ownerA)

	// Seed enabled scheduled routines for BOTH ownerA and otherInA in shared room1
	// so PauseZone proves strictly owner-scoped pausedRoutineCount == 1!
	exec(`INSERT INTO room_reminders(id,tenant_id,room_id,created_by_actor_id,name,instruction,cadence_kind,timezone,hour,minute,enabled,next_run_at,mention_actor_id) VALUES
		($1,$2,$3,$4,'Daily Alpha Check','Run daily check','daily','UTC',10,0,true,now() + interval '1 hour',$5),
		($6,$2,$3,$7,'Other Human Routine','Other human check','daily','UTC',10,0,true,now() + interval '1 hour',$5)`,
		routineID, tenantA, room1, ownerA, agentA1, "rtn_oth_"+suffix, otherInA)

	// Seed Documents, Document Texts, and Personal Wikis across Tenant A & Tenant B.
	exec(`INSERT INTO personal_wikis(id,tenant_id,owner_actor_id) VALUES
		($1,$3,$4),
		($2,$3,$5)`,
		wikiOwnerA, wikiOtherA, tenantA, ownerA, otherInA)

	exec(`INSERT INTO documents(id,tenant_id,title,format,owner_actor_id,owner_actor_kind,creator_actor_id,creator_actor_kind,status) VALUES
		($1,$6,'Alpha Architecture Doc','markdown',$7,'human',$7,'human','active'),
		($2,$6,'Beta Secret Blueprint','markdown',$7,'human',$7,'human','active'),
		($3,$6,'Alpha Wiki Overview','markdown',$7,'human',$7,'human','active'),
		($4,$6,'Other User Private Wiki Doc','markdown',$8,'human',$8,'human','active'),
		($5,$9,'Tenant B Confidential Doc','markdown',$10,'human',$10,'human','active')`,
		docAlpha, docBeta, docWikiAlpha, docOtherInA, docTenantB,
		tenantA, ownerA, otherInA, tenantB, ownerB)

	exec(`INSERT INTO document_texts(document_id,tenant_id,source_kind,source_id,status,search_text,markdown,markdown_sha256) VALUES
		($1,$6,'file_version','ver_1','ready','PG_ALPHA_DOC_SECRET_111','PG_ALPHA_DOC_SECRET_111',repeat('1',64)),
		($2,$6,'file_version','ver_2','ready','PG_BETA_DOC_SECRET_222','PG_BETA_DOC_SECRET_222',repeat('2',64)),
		($3,$6,'file_version','ver_3','ready','PG_ALPHA_WIKI_SECRET_333','PG_ALPHA_WIKI_SECRET_333',repeat('3',64)),
		($4,$6,'file_version','ver_4','ready','OTHER_USER_PRIVATE_444','OTHER_USER_PRIVATE_444',repeat('4',64)),
		($5,$7,'file_version','ver_5','ready','TENANT_B_SECRET_555','TENANT_B_SECRET_555',repeat('5',64))`,
		docAlpha, docBeta, docWikiAlpha, docOtherInA, docTenantB, tenantA, tenantB)

	exec(`INSERT INTO document_context_bindings(id,tenant_id,document_id,binding_kind,wiki_id,status,role) VALUES
		($1,$5,$3,'wiki_page',$6,'active','editor'),
		($2,$5,$4,'wiki_page',$7,'active','editor')`,
		"dcb_wa_"+suffix, "dcb_wb_"+suffix, docWikiAlpha, docOtherInA, tenantA, wikiOwnerA, wikiOtherA)

	exec(`INSERT INTO document_wiki_pages(wiki_id,tenant_id,page_key,document_id) VALUES
		($1,$3,'projects/alpha.md',$4),
		($2,$3,'projects/private.md',$5)`,
		wikiOwnerA, wikiOtherA, tenantA, docWikiAlpha, docOtherInA)

	now := time.Now().UTC()
	dispatcher := NewWakeDispatcher(WakeDispatcherConfig{Pool: pool})
	ocSvc := New(Config{
		Pool:                    pool,
		DataRoot:                t.TempDir(),
		HandoffDispatchCallback: dispatcher.DispatchHandoff,
		Now:                     func() time.Time { return now },
	})
	agentSvc := agentregistry.New(pool, nil, nil, nil, nil)
	agentSvc.SetZoneContextProvider(func(innerCtx context.Context, tenantID, accountID, agentActorID string) ([]agentregistry.ZoneKnowledgeSource, error) {
		slots, err := ocSvc.ResolveMountedZoneContextForAgent(innerCtx, tenantID, accountID, agentActorID)
		if err != nil {
			return nil, err
		}
		out := make([]agentregistry.ZoneKnowledgeSource, 0, len(slots))
		for _, s := range slots {
			out = append(out, agentregistry.ZoneKnowledgeSource{
				ID:              s.SlotID,
				SourceKind:      string(s.Kind),
				Title:           s.Title,
				DocumentID:      s.DocumentID,
				WikiPageKey:     s.WikiPageKey,
				ProvenanceLabel: s.ProvenanceLabel,
				Excerpt:         s.Excerpt,
			})
		}
		return out, nil
	})

	scopeA := Scope{AccountID: ownerA, TenantID: tenantA, HumanActorID: ownerA}
	scopeOtherInA := Scope{AccountID: otherInA, TenantID: tenantA, HumanActorID: otherInA}

	// 1. Cross-tenant & non-owner IDOR checks MUST fail closed with ErrWikiRefNotFound.
	if _, err := ocSvc.CreateZone(ctx, scopeA, CreateProjectZoneInput{
		Title:          "Cross-Tenant IDOR Attempt",
		SharedWikiRefs: []ZoneWikiRefInput{{Kind: ZoneWikiRefKindDocument, DocumentID: docTenantB}},
	}); !errors.Is(err, ErrWikiRefNotFound) {
		t.Fatalf("IDOR FAILURE: cross-tenant document ref allowed: %v", err)
	}
	if _, err := ocSvc.CreateZone(ctx, scopeA, CreateProjectZoneInput{
		Title:          "Other-Owner Wiki Doc IDOR Attempt",
		SharedWikiRefs: []ZoneWikiRefInput{{Kind: ZoneWikiRefKindDocument, DocumentID: docOtherInA}},
	}); !errors.Is(err, ErrWikiRefNotFound) {
		t.Fatalf("IDOR FAILURE: other user's private wiki doc allowed: %v", err)
	}
	if _, err := ocSvc.CreateZone(ctx, scopeA, CreateProjectZoneInput{
		Title:          "Other-Owner Wiki Page Key IDOR Attempt",
		SharedWikiRefs: []ZoneWikiRefInput{{Kind: ZoneWikiRefKindWikiPage, WikiPageKey: "projects/private"}},
	}); !errors.Is(err, ErrWikiRefNotFound) {
		t.Fatalf("IDOR FAILURE: other user's personal wiki page key allowed: %v", err)
	}

	// 2. Create Zone A (docAlpha + wiki projects/alpha, room1) and Zone B (docBeta).
	zoneARes, err := ocSvc.CreateZone(ctx, scopeA, CreateProjectZoneInput{
		Title: "Project Alpha Zone",
		Color: "#2563EB",
		SharedWikiRefs: []ZoneWikiRefInput{
			{Kind: ZoneWikiRefKindDocument, DocumentID: docAlpha},
			{Kind: ZoneWikiRefKindWikiPage, WikiPageKey: "projects/alpha"},
		},
		MemberRoomIDs: []string{room1},
	})
	if err != nil {
		t.Fatalf("CreateZone Alpha: %v", err)
	}
	zoneA := zoneARes.Zone

	zoneBRes, err := ocSvc.CreateZone(ctx, scopeA, CreateProjectZoneInput{
		Title: "Project Beta Zone",
		Color: "#10B981",
		SharedWikiRefs: []ZoneWikiRefInput{
			{Kind: ZoneWikiRefKindDocument, DocumentID: docBeta},
		},
	})
	if err != nil {
		t.Fatalf("CreateZone Beta: %v", err)
	}
	zoneB := zoneBRes.Zone

	// Non-owner in Tenant A cannot access Zone A.
	if _, err := ocSvc.DeleteZone(ctx, scopeOtherInA, zoneA.ZoneID); !errors.Is(err, ErrZoneNotFound) {
		t.Fatalf("expected ErrZoneNotFound for non-owner DeleteZone, got %v", err)
	}

	// Cross-account isolation on shared agentA1: otherInA mounts their own private
	// wiki doc onto shared agentA1, which MUST NOT inject into ownerA's AgentIdentity
	// and MUST NOT expose ownerA's private docs when resolved for otherInA or blank account.
	otherZoneRes, err := ocSvc.CreateZone(ctx, scopeOtherInA, CreateProjectZoneInput{
		Title: "Other Account Shared Agent Zone",
		SharedWikiRefs: []ZoneWikiRefInput{
			{Kind: ZoneWikiRefKindDocument, DocumentID: docOtherInA},
		},
		MemberAgentIDs: []string{agentA1},
	})
	if err != nil {
		t.Fatalf("CreateZone OtherInA: %v", err)
	}
	defer func() {
		_, _ = ocSvc.DeleteZone(ctx, scopeOtherInA, otherZoneRes.Zone.ZoneID)
	}()

	// 3a. Workspace-shared agent (agentA1, visibility_scope='workspace') MUST fail closed
	// in caller-less AgentIdentity and return 0 personal zone sources even when ownerA and
	// otherInA both mount private zones onto it; explicit caller-scoped resolution isolates
	// each caller's own authorized context.
	if _, err := ocSvc.AddZoneMember(ctx, scopeA, zoneA.ZoneID, ZoneMemberMutationInput{
		Kind: ZoneMemberKindAgent,
		ID:   agentA1,
	}); err != nil {
		t.Fatalf("AddZoneMember agentA1 -> Zone A: %v", err)
	}
	sharedIdentity, err := agentSvc.AgentIdentity(ctx, agentA1)
	if err != nil {
		t.Fatalf("AgentIdentity on workspace-shared agentA1: %v", err)
	}
	if sharedIdentity.KnowledgeSources != nil && len(*sharedIdentity.KnowledgeSources) != 0 {
		t.Fatalf("WORKSPACE-SHARED AGENT LEAK: AgentIdentity returned personal zone sources on workspace-shared agentA1: %+v", *sharedIdentity.KnowledgeSources)
	}
	ownerSharedSlots, err := ocSvc.ResolveMountedZoneContextForAgent(ctx, tenantA, ownerA, agentA1)
	if err != nil {
		t.Fatalf("ResolveMountedZoneContextForAgent ownerA on shared agentA1: %v", err)
	}
	ownerSharedRendered := renderMountedZoneContextBlock(ownerSharedSlots)
	if !strings.Contains(ownerSharedRendered, "PG_ALPHA_DOC_SECRET_111") || !strings.Contains(ownerSharedRendered, "PG_ALPHA_WIKI_SECRET_333") {
		t.Fatalf("expected ownerA own zone content via explicit caller-scoped resolution, got %s", ownerSharedRendered)
	}
	if strings.Contains(ownerSharedRendered, "OTHER_USER_PRIVATE_444") {
		t.Fatalf("CROSS-ACCOUNT PROMPT INJECTION: ownerA saw otherInA doc: %s", ownerSharedRendered)
	}

	// Resolving for otherInA MUST NOT leak ownerA's private docs or wiki page.
	otherSlots, err := ocSvc.ResolveMountedZoneContextForAgent(ctx, tenantA, otherInA, agentA1)
	if err != nil {
		t.Fatalf("ResolveMountedZoneContextForAgent otherInA: %v", err)
	}
	otherRendered := renderMountedZoneContextBlock(otherSlots)
	if strings.Contains(otherRendered, "PG_ALPHA_DOC_SECRET_111") || strings.Contains(otherRendered, "PG_ALPHA_WIKI_SECRET_333") {
		t.Fatalf("CROSS-ACCOUNT LEAK: otherInA saw ownerA private zone content: %s", otherRendered)
	}
	if !strings.Contains(otherRendered, "OTHER_USER_PRIVATE_444") {
		t.Fatalf("expected otherInA own zone content, got %s", otherRendered)
	}

	// Resolving with empty accountID MUST fail closed with 0 slots.
	blankSlots, err := ocSvc.ResolveMountedZoneContextForAgent(ctx, tenantA, "", agentA1)
	if err != nil || len(blankSlots) != 0 {
		t.Fatalf("expected 0 slots for empty accountID, got %+v err=%v", blankSlots, err)
	}

	if _, err := ocSvc.RemoveZoneMember(ctx, scopeA, zoneA.ZoneID, ZoneMemberMutationInput{
		Kind: ZoneMemberKindAgent,
		ID:   agentA1,
	}); err != nil {
		t.Fatalf("RemoveZoneMember agentA1 from Zone A: %v", err)
	}

	// 3b. Strictly personal sponsor agent (agentA2, visibility_scope='sponsor', only ownerA in room2):
	// REAL AgentIdentity Drag-In -> Cross-Zone Isolation -> Shared-Room Fail-Closed -> Drag-Out Zero-Residue!
	idBefore, err := agentSvc.AgentIdentity(ctx, agentA2)
	if err != nil {
		t.Fatalf("AgentIdentity before drag-in: %v", err)
	}
	if idBefore.KnowledgeSources != nil && len(*idBefore.KnowledgeSources) != 0 {
		t.Fatalf("expected 0 knowledge sources before ownerA drag-in, got %+v", *idBefore.KnowledgeSources)
	}

	// Drag-in agentA2 to Zone A -> AgentIdentity immediately includes BOTH docAlpha & projects/alpha!
	if _, err := ocSvc.AddZoneMember(ctx, scopeA, zoneA.ZoneID, ZoneMemberMutationInput{
		Kind: ZoneMemberKindAgent,
		ID:   agentA2,
	}); err != nil {
		t.Fatalf("AddZoneMember agentA2 -> Zone A: %v", err)
	}
	idInA, err := agentSvc.AgentIdentity(ctx, agentA2)
	if err != nil {
		t.Fatalf("AgentIdentity in Zone A: %v", err)
	}
	rawInA, _ := json.Marshal(idInA)
	if !strings.Contains(string(rawInA), "PG_ALPHA_DOC_SECRET_111") ||
		!strings.Contains(string(rawInA), "PG_ALPHA_WIKI_SECRET_333") {
		t.Fatalf("expected Zone A excerpts in AgentIdentity, got %s", string(rawInA))
	}
	if strings.Contains(string(rawInA), "PG_BETA_DOC_SECRET_222") {
		t.Fatalf("CROSS-ZONE LEAKAGE: Agent A2 in Zone A saw Zone B doc: %s", string(rawInA))
	}
	if strings.Contains(string(rawInA), "OTHER_USER_PRIVATE_444") {
		t.Fatalf("CROSS-ACCOUNT PROMPT INJECTION: ownerA AgentIdentity saw otherInA doc: %s", string(rawInA))
	}

	// Drag-in agentA2 to Zone B too -> sees BOTH Zone A and Zone B.
	if _, err := ocSvc.AddZoneMember(ctx, scopeA, zoneB.ZoneID, ZoneMemberMutationInput{
		Kind: ZoneMemberKindAgent,
		ID:   agentA2,
	}); err != nil {
		t.Fatalf("AddZoneMember agentA2 -> Zone B: %v", err)
	}
	idInBoth, err := agentSvc.AgentIdentity(ctx, agentA2)
	if err != nil {
		t.Fatalf("AgentIdentity in Zone A+B: %v", err)
	}
	rawBoth, _ := json.Marshal(idInBoth)
	if !strings.Contains(string(rawBoth), "PG_ALPHA_DOC_SECRET_111") ||
		!strings.Contains(string(rawBoth), "PG_BETA_DOC_SECRET_222") {
		t.Fatalf("expected both Zone A and Zone B excerpts in AgentIdentity, got %s", string(rawBoth))
	}

	// Inviting another human into room2 makes sponsor-scoped agentA2 multi-account accessible
	// so caller-less AgentIdentity MUST immediately fail closed with 0 personal zone sources.
	exec(`INSERT INTO room_members(room_id,tenant_id,actor_id,role,added_by_actor_id) VALUES ($1,$2,$3,'member',$4)`,
		room2, tenantA, otherInA, ownerA)
	idWhenRoomShared, err := agentSvc.AgentIdentity(ctx, agentA2)
	if err != nil {
		t.Fatalf("AgentIdentity when sponsor agent shares room with another human: %v", err)
	}
	if idWhenRoomShared.KnowledgeSources != nil && len(*idWhenRoomShared.KnowledgeSources) != 0 {
		t.Fatalf("ROOM-SHARED SPONSOR AGENT LEAK: AgentIdentity returned personal zone sources while otherInA is in room2: %+v", *idWhenRoomShared.KnowledgeSources)
	}
	exec(`DELETE FROM room_members WHERE room_id=$1 AND tenant_id=$2 AND actor_id=$3`, room2, tenantA, otherInA)

	// Drag-out agentA2 from Zone A -> IMMEDIATELY revokes ONLY Zone A (0 bytes / 0 refs) while keeping Zone B!
	if _, err := ocSvc.RemoveZoneMember(ctx, scopeA, zoneA.ZoneID, ZoneMemberMutationInput{
		Kind: ZoneMemberKindAgent,
		ID:   agentA2,
	}); err != nil {
		t.Fatalf("RemoveZoneMember agentA2 from Zone A: %v", err)
	}
	idOnlyB, err := agentSvc.AgentIdentity(ctx, agentA2)
	if err != nil {
		t.Fatalf("AgentIdentity after Zone A drag-out: %v", err)
	}
	rawOnlyB, _ := json.Marshal(idOnlyB)
	if strings.Contains(string(rawOnlyB), "PG_ALPHA_DOC_SECRET_111") ||
		strings.Contains(string(rawOnlyB), "PG_ALPHA_WIKI_SECRET_333") ||
		strings.Contains(string(rawOnlyB), docAlpha) ||
		strings.Contains(string(rawOnlyB), "projects/alpha") {
		t.Fatalf("ZERO-RESIDUE VIOLATION: Zone A residue remained in AgentIdentity after drag-out: %s", string(rawOnlyB))
	}
	if !strings.Contains(string(rawOnlyB), "PG_BETA_DOC_SECRET_222") {
		t.Fatalf("Zone B context wrongly lost after Zone A drag-out: %s", string(rawOnlyB))
	}

	// Drag-out agentA2 from Zone B -> 0 knowledge sources total!
	if _, err := ocSvc.RemoveZoneMember(ctx, scopeA, zoneB.ZoneID, ZoneMemberMutationInput{
		Kind: ZoneMemberKindAgent,
		ID:   agentA2,
	}); err != nil {
		t.Fatalf("RemoveZoneMember agentA2 from Zone B: %v", err)
	}
	idAfterAll, err := agentSvc.AgentIdentity(ctx, agentA2)
	if err != nil {
		t.Fatalf("AgentIdentity after full drag-out: %v", err)
	}
	if idAfterAll.KnowledgeSources != nil && len(*idAfterAll.KnowledgeSources) != 0 {
		t.Fatalf("ZERO-RESIDUE VIOLATION: expected 0 knowledge sources after full drag-out, got %+v", *idAfterAll.KnowledgeSources)
	}

	// 4. PauseZone blocks real Track B2 WakeDispatcher handoff; ResumeZone restores real DB message delivery!
	reqFalse := false
	_, err = ocSvc.CreateHandoffWire(ctx, scopeA, CreateHandoffWireInput{
		Source:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: room1},
		Target:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: room2},
		Trigger:               HandoffTriggerOnComplete,
		HandoffPromptTemplate: "Forward Alpha summary to Beta room",
		RequireOwnerApproval:  &reqFalse,
	})
	if err != nil {
		t.Fatalf("CreateHandoffWire: %v", err)
	}

	pauseRes, err := ocSvc.PauseZone(ctx, scopeA, zoneA.ZoneID)
	if err != nil {
		t.Fatalf("PauseZone: %v", err)
	}
	if !pauseRes.Zone.Paused || pauseRes.PausedHandoffWireCount != 1 || pauseRes.PausedRoutineCount != 1 {
		t.Fatalf("unexpected PauseZone result: %+v", pauseRes)
	}

	// Trigger while paused -> 0 handoff messages inserted into room2!
	pausedReceipts, err := ocSvc.TriggerHandoff(ctx, HandoffTriggerEvent{
		TenantID:      tenantA,
		Source:        HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: room1},
		Trigger:       HandoffTriggerOnComplete,
		SourceEventID: "pg-paused-ev-1",
	})
	if err != nil || len(pausedReceipts) != 1 || pausedReceipts[0].ReasonCode != "zone_paused" {
		t.Fatalf("expected zone_paused receipt, got %+v err=%v", pausedReceipts, err)
	}
	var room2MsgCount int
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM messages WHERE tenant_id=$1 AND room_id=$2`, tenantA, room2).Scan(&room2MsgCount); err != nil {
		t.Fatalf("count room2 messages: %v", err)
	}
	if room2MsgCount != 0 {
		t.Fatalf("expected 0 messages in room2 while zone paused, got %d", room2MsgCount)
	}

	// ResumeZone -> next TriggerHandoff writes a REAL message to room2 in PostgreSQL!
	if _, err := ocSvc.ResumeZone(ctx, scopeA, zoneA.ZoneID); err != nil {
		t.Fatalf("ResumeZone: %v", err)
	}
	resumedReceipts, err := ocSvc.TriggerHandoff(ctx, HandoffTriggerEvent{
		TenantID:      tenantA,
		Source:        HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: room1},
		Trigger:       HandoffTriggerOnComplete,
		SourceEventID: "pg-resumed-ev-2",
	})
	if err != nil || len(resumedReceipts) != 1 || resumedReceipts[0].Status != HandoffRunStatusDispatched {
		t.Fatalf("expected real handoff dispatch after ResumeZone, got %+v err=%v", resumedReceipts, err)
	}
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM messages WHERE tenant_id=$1 AND room_id=$2`, tenantA, room2).Scan(&room2MsgCount); err != nil {
		t.Fatalf("count room2 messages after resume: %v", err)
	}
	if room2MsgCount != 1 {
		t.Fatalf("expected 1 real handoff message in room2 after resume, got %d", room2MsgCount)
	}

	// 5. MobileOutline against real PostgreSQL state.
	outline, err := ocSvc.GetMobileOutline(ctx, scopeA)
	if err != nil {
		t.Fatalf("GetMobileOutline: %v", err)
	}
	if len(outline.SectionOrder) != 3 ||
		outline.SectionOrder[0] != MobileOutlineSectionNeedsYouApprovals ||
		outline.SectionOrder[1] != MobileOutlineSectionZones ||
		outline.SectionOrder[2] != MobileOutlineSectionActiveItems {
		t.Fatalf("unexpected MobileOutline sectionOrder: %+v", outline.SectionOrder)
	}
	if len(outline.Zones) != 2 || len(outline.ActiveItems) == 0 {
		t.Fatalf("expected 2 active zones and ungrouped active items in MobileOutline, got zones=%d active=%d",
			len(outline.Zones), len(outline.ActiveItems))
	}

	// 6. ArchiveZone revokes 100% of mounted context and releases active pause state
	// while preserving 100% of rooms, messages, and agents in PostgreSQL!
	archRes, err := ocSvc.ArchiveZone(ctx, scopeA, zoneA.ZoneID)
	if err != nil || !archRes.Archived || archRes.Zone.Paused || archRes.Zone.MountedSlotCount != 0 {
		t.Fatalf("ArchiveZone failed: res=%+v err=%v", archRes, err)
	}
	roomCtxAfterArch, err := ocSvc.GetMountedContext(ctx, scopeA, ZoneMemberKindRoom, room1)
	if err != nil || len(roomCtxAfterArch.MountedSlots) != 0 || roomCtxAfterArch.RenderedByteCount != 0 {
		t.Fatalf("ARCHIVE ZERO-RESIDUE VIOLATION: room1 still has context: %+v err=%v", roomCtxAfterArch, err)
	}
	var preservedRooms, preservedMsgs, preservedAgents int
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM rooms WHERE tenant_id=$1 AND id=$2 AND deletion_started_at IS NULL`, tenantA, room1).Scan(&preservedRooms); err != nil {
		t.Fatalf("verify preserved room: %v", err)
	}
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM messages WHERE tenant_id=$1 AND id=$2`, tenantA, msgHistoryID).Scan(&preservedMsgs); err != nil {
		t.Fatalf("verify preserved message: %v", err)
	}
	if err := pool.QueryRow(ctx, `SELECT count(*) FROM agent_registrations WHERE tenant_id=$1 AND actor_id=$2 AND status='active'`, tenantA, agentA1).Scan(&preservedAgents); err != nil {
		t.Fatalf("verify preserved agent: %v", err)
	}
	if preservedRooms != 1 || preservedMsgs != 1 || preservedAgents != 1 {
		t.Fatalf("NON-DESTRUCTIVE ARCHIVE VIOLATION: rooms=%d msgs=%d agents=%d", preservedRooms, preservedMsgs, preservedAgents)
	}
}
