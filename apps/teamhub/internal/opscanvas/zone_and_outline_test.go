package opscanvas

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"sync"
	"testing"
	"time"
)

type fakeZoneContextResolver struct {
	mu           sync.RWMutex
	docs         map[string]ZoneWikiRefContent // key: tenantID\x00accountID\x00docID
	wikis        map[string]ZoneWikiRefContent // key: tenantID\x00humanActorID\x00pageKey
	wikisByAcc   map[string]ZoneWikiRefContent // key: tenantID\x00accountID\x00pageKey
	wikiAccOwner map[string]string             // key: tenantID\x00humanActorID\x00pageKey -> accountID
	revoked      map[string]bool               // key: refID
}

func newFakeZoneContextResolver() *fakeZoneContextResolver {
	return &fakeZoneContextResolver{
		docs:         make(map[string]ZoneWikiRefContent),
		wikis:        make(map[string]ZoneWikiRefContent),
		wikisByAcc:   make(map[string]ZoneWikiRefContent),
		wikiAccOwner: make(map[string]string),
		revoked:      make(map[string]bool),
	}
}

func (f *fakeZoneContextResolver) addDoc(tenantID, accountID, docID, title, content string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.docs[tenantID+"\x00"+accountID+"\x00"+docID] = ZoneWikiRefContent{
		Ref: ZoneWikiRef{
			RefID:      "doc:" + docID,
			Kind:       ZoneWikiRefKindDocument,
			DocumentID: docID,
			Title:      title,
			ReadOnly:   true,
		},
		Content: content,
	}
}

func (f *fakeZoneContextResolver) addWiki(tenantID, humanActorID, pageKey, docID, title, content string) {
	f.addWikiForAccount(tenantID, "", humanActorID, pageKey, docID, title, content)
}

func (f *fakeZoneContextResolver) addWikiForAccount(tenantID, accountID, humanActorID, pageKey, docID, title, content string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	canonical := canonicalZoneWikiPageKey(pageKey)
	item := ZoneWikiRefContent{
		Ref: ZoneWikiRef{
			RefID:       "wiki:" + canonical,
			Kind:        ZoneWikiRefKindWikiPage,
			DocumentID:  docID,
			WikiPageKey: canonical,
			Title:       title,
			ReadOnly:    true,
		},
		Content: content,
	}
	humanKey := tenantID + "\x00" + humanActorID + "\x00" + canonical
	f.wikis[humanKey] = item
	if accountID != "" {
		f.wikisByAcc[tenantID+"\x00"+accountID+"\x00"+canonical] = item
		f.wikiAccOwner[humanKey] = accountID
	}
}

func (f *fakeZoneContextResolver) AuthorizeWikiRef(_ context.Context, scope Scope, input ZoneWikiRefInput) (ZoneWikiRef, error) {
	f.mu.RLock()
	defer f.mu.RUnlock()
	if strings.TrimSpace(scope.TenantID) == "" || strings.TrimSpace(scope.AccountID) == "" {
		return ZoneWikiRef{}, ErrWikiRefNotFound
	}
	switch input.Kind {
	case ZoneWikiRefKindDocument:
		item, ok := f.docs[scope.TenantID+"\x00"+scope.AccountID+"\x00"+input.DocumentID]
		if !ok || f.revoked[item.Ref.RefID] {
			return ZoneWikiRef{}, fmt.Errorf("%w: document %s", ErrWikiRefNotFound, input.DocumentID)
		}
		return item.Ref, nil
	case ZoneWikiRefKindWikiPage:
		canonical := canonicalZoneWikiPageKey(input.WikiPageKey)
		humanKey := scope.TenantID + "\x00" + scope.HumanActorID + "\x00" + canonical
		item, ok := f.wikis[humanKey]
		if ownerAcc, bound := f.wikiAccOwner[humanKey]; bound && ownerAcc != scope.AccountID {
			ok = false
		}
		if !ok || f.revoked[item.Ref.RefID] {
			return ZoneWikiRef{}, fmt.Errorf("%w: wiki_page %s", ErrWikiRefNotFound, canonical)
		}
		return item.Ref, nil
	default:
		return ZoneWikiRef{}, ErrInvalidInput
	}
}

func (f *fakeZoneContextResolver) LoadAuthorizedWikiRefContent(_ context.Context, scope Scope, ref ZoneWikiRef) (ZoneWikiRefContent, bool, error) {
	f.mu.RLock()
	defer f.mu.RUnlock()
	if strings.TrimSpace(scope.TenantID) == "" || strings.TrimSpace(scope.AccountID) == "" {
		return ZoneWikiRefContent{}, false, nil
	}
	if f.revoked[ref.RefID] {
		return ZoneWikiRefContent{}, false, nil
	}
	switch ref.Kind {
	case ZoneWikiRefKindDocument:
		item, ok := f.docs[scope.TenantID+"\x00"+scope.AccountID+"\x00"+ref.DocumentID]
		return item, ok, nil
	case ZoneWikiRefKindWikiPage:
		canonical := canonicalZoneWikiPageKey(ref.WikiPageKey)
		if strings.TrimSpace(scope.HumanActorID) != "" {
			humanKey := scope.TenantID + "\x00" + scope.HumanActorID + "\x00" + canonical
			item, ok := f.wikis[humanKey]
			if ownerAcc, bound := f.wikiAccOwner[humanKey]; bound && ownerAcc != scope.AccountID {
				return ZoneWikiRefContent{}, false, nil
			}
			return item, ok, nil
		}
		item, ok := f.wikisByAcc[scope.TenantID+"\x00"+scope.AccountID+"\x00"+canonical]
		return item, ok, nil
	default:
		return ZoneWikiRefContent{}, false, nil
	}
}

type fakeZoneReader struct {
	mu   sync.RWMutex
	raw  map[string]RawState
	done map[string]bool
}

func (r *fakeZoneReader) LoadRawState(_ context.Context, scope Scope, _ time.Time) (RawState, error) {
	r.mu.RLock()
	defer r.mu.RUnlock()
	return r.raw[scope.TenantID], nil
}

func (r *fakeZoneReader) NodeSucceeded(_ context.Context, tenantID, nodeID string) (bool, error) {
	r.mu.RLock()
	defer r.mu.RUnlock()
	return r.done[tenantID+"\x00"+nodeID], nil
}

func TestProjectContextZoneDragInDragOutZeroResidueAndCrossZoneIsolation(t *testing.T) {
	ctx := context.Background()
	now := time.Date(2026, 12, 26, 12, 0, 0, 0, time.UTC)

	reader := &fakeZoneReader{
		raw: map[string]RawState{
			"ten_1": {
				Rooms: []RoomRecord{
					{ID: "room_alpha", Name: "Alpha Room", UpdatedAt: now},
					{ID: "room_beta", Name: "Beta Room", UpdatedAt: now},
				},
				Agents: []AgentRecord{
					{ActorID: "agent_1", DisplayName: "Coder Alpha", UpdatedAt: now},
					{ActorID: "agent_2", DisplayName: "Reviewer Beta", UpdatedAt: now},
				},
			},
		},
	}
	resolver := newFakeZoneContextResolver()
	resolver.addDoc("ten_1", "acc_owner", "doc_alpha", "Alpha Spec", "ALPHA_ONLY_BLUEPRINT_TOKEN_111 with sk-secret-12345678901234567890")
	resolver.addWiki("ten_1", "human_owner", "projects/beta", "doc_beta", "Beta Wiki", "BETA_ONLY_RUNBOOK_TOKEN_222")
	resolver.addDoc("ten_2", "acc_other", "doc_cross_tenant", "Other Tenant Doc", "CROSS_TENANT_SECRET")

	var invalidations int
	svc := New(Config{
		Reader:              reader,
		ZoneContextResolver: resolver,
		DataRoot:            t.TempDir(),
		EventPublisher: func(_ context.Context, _ string) {
			invalidations++
		},
		Now: func() time.Time { return now },
	})

	ownerScope := Scope{AccountID: "acc_owner", TenantID: "ten_1", HumanActorID: "human_owner"}
	otherAccountScope := Scope{AccountID: "acc_stranger", TenantID: "ten_1", HumanActorID: "human_stranger"}

	// 1. Cross-tenant / unauthorized shared_wiki_refs MUST fail closed with ErrWikiRefNotFound (zero IDOR).
	_, err := svc.CreateZone(ctx, ownerScope, CreateProjectZoneInput{
		Title: "Illegal Cross-Tenant Zone",
		SharedWikiRefs: []ZoneWikiRefInput{
			{Kind: ZoneWikiRefKindDocument, DocumentID: "doc_cross_tenant"},
		},
	})
	if !errors.Is(err, ErrWikiRefNotFound) {
		t.Fatalf("expected ErrWikiRefNotFound for cross-tenant doc, got %v", err)
	}

	// 2. Invisible member MUST fail closed with ErrNodeNotFound.
	_, err = svc.CreateZone(ctx, ownerScope, CreateProjectZoneInput{
		Title:          "Invisible Member Zone",
		MemberAgentIDs: []string{"agent_nonexistent"},
	})
	if !errors.Is(err, ErrNodeNotFound) {
		t.Fatalf("expected ErrNodeNotFound for invisible member, got %v", err)
	}

	// 3. Create Zone A (doc_alpha) and Zone B (projects/beta).
	resA, err := svc.CreateZone(ctx, ownerScope, CreateProjectZoneInput{
		OperationID: "op-zone-alpha",
		Title:       "Project Alpha",
		Color:       "#2563EB",
		SharedWikiRefs: []ZoneWikiRefInput{
			{Kind: ZoneWikiRefKindDocument, DocumentID: "doc_alpha"},
		},
		MemberRoomIDs: []string{"room_alpha"},
	})
	if err != nil {
		t.Fatalf("CreateZone Alpha: %v", err)
	}
	if resA.IdempotentReplay || resA.Zone.MountedSlotCount != 1 {
		t.Fatalf("unexpected Zone A create result: %+v", resA)
	}
	// Idempotent replay with same operationId succeeds without duplicating.
	replayA, err := svc.CreateZone(ctx, ownerScope, CreateProjectZoneInput{
		OperationID: "op-zone-alpha",
		Title:       "Project Alpha",
		Color:       "#2563EB",
		SharedWikiRefs: []ZoneWikiRefInput{
			{Kind: ZoneWikiRefKindDocument, DocumentID: "doc_alpha"},
		},
		MemberRoomIDs: []string{"room_alpha"},
	})
	if err != nil || !replayA.IdempotentReplay || replayA.Zone.ZoneID != resA.Zone.ZoneID {
		t.Fatalf("expected idempotent replay for Zone A, got res=%+v err=%v", replayA, err)
	}

	resB, err := svc.CreateZone(ctx, ownerScope, CreateProjectZoneInput{
		Title: "Project Beta",
		Color: "4",
		SharedWikiRefs: []ZoneWikiRefInput{
			{Kind: ZoneWikiRefKindWikiPage, WikiPageKey: "projects/beta"},
		},
		MemberAgentIDs: []string{"agent_2"},
	})
	if err != nil {
		t.Fatalf("CreateZone Beta: %v", err)
	}

	// 4. Other account in the same tenant cannot read, modify, or delete owner's zone.
	otherZones, err := svc.ListZones(ctx, otherAccountScope, true)
	if err != nil || len(otherZones) != 0 {
		t.Fatalf("expected 0 zones for other account, got len=%d err=%v", len(otherZones), err)
	}
	if _, err := svc.PauseZone(ctx, otherAccountScope, resA.Zone.ZoneID); !errors.Is(err, ErrZoneNotFound) {
		t.Fatalf("expected ErrZoneNotFound for cross-account pause, got %v", err)
	}

	// 5. Before drag-in: agent_1 has 0 mounted slots and 0 bytes!
	ctxBefore, err := svc.GetMountedContext(ctx, ownerScope, ZoneMemberKindAgent, "agent_1")
	if err != nil {
		t.Fatalf("GetMountedContext before drag-in: %v", err)
	}
	if len(ctxBefore.MountedSlots) != 0 || ctxBefore.RenderedByteCount != 0 || ctxBefore.RenderedContextBlock != "" {
		t.Fatalf("expected 0 slots / 0 bytes before drag-in, got %+v", ctxBefore)
	}

	// 6. Drag-in agent_1 into Zone A -> immediately mounts doc_alpha (with secret redacted!).
	addRes, err := svc.AddZoneMember(ctx, ownerScope, resA.Zone.ZoneID, ZoneMemberMutationInput{
		Kind: ZoneMemberKindAgent,
		ID:   "agent_1",
	})
	if err != nil || !addRes.Changed || addRes.MountedRefCount != 1 {
		t.Fatalf("AddZoneMember agent_1 -> Zone A failed: res=%+v err=%v", addRes, err)
	}
	ctxMountedA, err := svc.GetMountedContext(ctx, ownerScope, ZoneMemberKindAgent, "agent_1")
	if err != nil {
		t.Fatalf("GetMountedContext after drag-in: %v", err)
	}
	if len(ctxMountedA.MountedSlots) != 1 || ctxMountedA.MountedSlots[0].DocumentID != "doc_alpha" {
		t.Fatalf("expected doc_alpha mounted, got %+v", ctxMountedA.MountedSlots)
	}
	if !strings.Contains(ctxMountedA.RenderedContextBlock, "ALPHA_ONLY_BLUEPRINT_TOKEN_111") {
		t.Fatalf("expected Alpha blueprint token in rendered context block, got %q", ctxMountedA.RenderedContextBlock)
	}
	if strings.Contains(ctxMountedA.RenderedContextBlock, "sk-secret-12345678901234567890") {
		t.Fatalf("credential leaked into mounted context block: %q", ctxMountedA.RenderedContextBlock)
	}
	// Cross-zone isolation: agent_1 in Zone A NEVER sees Zone B's context!
	if strings.Contains(ctxMountedA.RenderedContextBlock, "BETA_ONLY_RUNBOOK_TOKEN_222") {
		t.Fatalf("cross-zone leakage: agent_1 saw Zone B context: %q", ctxMountedA.RenderedContextBlock)
	}

	// 7. Drag-in agent_1 into Zone B as well -> sees BOTH Zone A and Zone B.
	if _, err := svc.AddZoneMember(ctx, ownerScope, resB.Zone.ZoneID, ZoneMemberMutationInput{
		Kind: ZoneMemberKindAgent,
		ID:   "agent_1",
	}); err != nil {
		t.Fatalf("AddZoneMember agent_1 -> Zone B: %v", err)
	}
	ctxBoth, err := svc.GetMountedContext(ctx, ownerScope, ZoneMemberKindAgent, "agent_1")
	if err != nil {
		t.Fatalf("GetMountedContext both zones: %v", err)
	}
	if len(ctxBoth.MountedSlots) != 2 ||
		!strings.Contains(ctxBoth.RenderedContextBlock, "ALPHA_ONLY_BLUEPRINT_TOKEN_111") ||
		!strings.Contains(ctxBoth.RenderedContextBlock, "BETA_ONLY_RUNBOOK_TOKEN_222") {
		t.Fatalf("expected both Zone A and Zone B context mounted, got %+v", ctxBoth)
	}

	// 8. Drag-out agent_1 from Zone A ONLY -> IMMEDIATELY revokes ONLY Zone A while preserving Zone B!
	remA, err := svc.RemoveZoneMember(ctx, ownerScope, resA.Zone.ZoneID, ZoneMemberMutationInput{
		Kind: ZoneMemberKindAgent,
		ID:   "agent_1",
	})
	if err != nil || !remA.Changed || remA.RevokedRefCount != 1 {
		t.Fatalf("RemoveZoneMember agent_1 from Zone A failed: res=%+v err=%v", remA, err)
	}
	ctxOnlyB, err := svc.GetMountedContext(ctx, ownerScope, ZoneMemberKindAgent, "agent_1")
	if err != nil {
		t.Fatalf("GetMountedContext after Zone A drag-out: %v", err)
	}
	if len(ctxOnlyB.MountedSlots) != 1 || ctxOnlyB.MountedSlots[0].ZoneID != resB.Zone.ZoneID {
		t.Fatalf("expected ONLY Zone B slot remaining, got %+v", ctxOnlyB.MountedSlots)
	}
	if strings.Contains(ctxOnlyB.RenderedContextBlock, "ALPHA_ONLY_BLUEPRINT_TOKEN_111") ||
		strings.Contains(ctxOnlyB.RenderedContextBlock, "doc_alpha") {
		t.Fatalf("RESIDUE VIOLATION: Zone A context still present after drag-out: %q", ctxOnlyB.RenderedContextBlock)
	}
	if !strings.Contains(ctxOnlyB.RenderedContextBlock, "BETA_ONLY_RUNBOOK_TOKEN_222") {
		t.Fatalf("Zone B context was wrongly revoked on Zone A drag-out: %q", ctxOnlyB.RenderedContextBlock)
	}

	// 9. Drag-out agent_1 from Zone B -> 0 slots / 0 bytes total!
	if _, err := svc.RemoveZoneMember(ctx, ownerScope, resB.Zone.ZoneID, ZoneMemberMutationInput{
		Kind: ZoneMemberKindAgent,
		ID:   "agent_1",
	}); err != nil {
		t.Fatalf("RemoveZoneMember agent_1 from Zone B: %v", err)
	}
	ctxZero, err := svc.GetMountedContext(ctx, ownerScope, ZoneMemberKindAgent, "agent_1")
	if err != nil {
		t.Fatalf("GetMountedContext after full drag-out: %v", err)
	}
	if len(ctxZero.MountedSlots) != 0 || ctxZero.RenderedByteCount != 0 || ctxZero.RenderedContextBlock != "" || len(ctxZero.ActiveZoneIDs) != 0 {
		t.Fatalf("ZERO-RESIDUE VIOLATION: expected 0 slots and 0 bytes after drag-out, got %+v", ctxZero)
	}

	// 10. Room-level drag-out zero-residue check on room_alpha.
	roomBefore, err := svc.GetMountedContext(ctx, ownerScope, ZoneMemberKindRoom, "room_alpha")
	if err != nil || len(roomBefore.MountedSlots) != 1 {
		t.Fatalf("expected room_alpha to mount Zone A ref, got %+v err=%v", roomBefore, err)
	}
	if _, err := svc.RemoveZoneMember(ctx, ownerScope, resA.Zone.ZoneID, ZoneMemberMutationInput{
		Kind: ZoneMemberKindRoom,
		ID:   "room_alpha",
	}); err != nil {
		t.Fatalf("RemoveZoneMember room_alpha: %v", err)
	}
	roomAfter, err := svc.GetMountedContext(ctx, ownerScope, ZoneMemberKindRoom, "room_alpha")
	if err != nil || len(roomAfter.MountedSlots) != 0 || roomAfter.RenderedByteCount != 0 {
		t.Fatalf("ROOM ZERO-RESIDUE VIOLATION: expected 0 slots / 0 bytes after room drag-out, got %+v err=%v", roomAfter, err)
	}

	if invalidations == 0 {
		t.Fatal("expected ops-canvas SSE invalidations on zone mutations")
	}
}

func TestProjectContextZonePauseResumeArchiveAndHandoffRoutineBlocking(t *testing.T) {
	ctx := context.Background()
	now := time.Date(2026, 12, 26, 12, 30, 0, 0, time.UTC)

	reader := &fakeZoneReader{
		raw: map[string]RawState{
			"ten_p": {
				Rooms: []RoomRecord{
					{ID: "room_in", Name: "Zone Room", ActiveRunCount: 1, UpdatedAt: now},
					{ID: "room_out", Name: "Outside Room", UpdatedAt: now},
				},
				Agents: []AgentRecord{
					{ActorID: "agent_in", DisplayName: "Zone Agent", ActiveRunStatus: "running", ActiveRunID: "run_1", ActiveRunRoomID: "room_in", UpdatedAt: now},
					{ActorID: "agent_out", DisplayName: "Outside Agent", UpdatedAt: now},
				},
				Automations: []AutomationRecord{
					{ID: "rtn_in", Name: "Zone Routine", RoomID: "room_in", OwnerAccountID: "acc_1", Enabled: true, CadenceKind: "daily", UpdatedAt: now},
					{ID: "rtn_in_other_acc", Name: "Other Account Routine In Shared Room", RoomID: "room_in", OwnerAccountID: "acc_2", Enabled: true, CadenceKind: "daily", UpdatedAt: now},
					{ID: "rtn_out", Name: "Outside Routine", RoomID: "room_out", OwnerAccountID: "acc_1", Enabled: true, CadenceKind: "daily", UpdatedAt: now},
				},
			},
		},
	}
	resolver := newFakeZoneContextResolver()
	resolver.addDoc("ten_p", "acc_1", "doc_1", "Zone Playbook", "PLAYBOOK_CONTEXT_DATA")

	var dispatchedOps []string
	svc := New(Config{
		Reader:              reader,
		ZoneContextResolver: resolver,
		DataRoot:            t.TempDir(),
		HandoffDispatchCallback: func(_ context.Context, ev HandoffDispatchEvent) (HandoffDispatchReceipt, error) {
			dispatchedOps = append(dispatchedOps, ev.OperationID)
			return HandoffDispatchReceipt{MessageID: "msg_" + ev.OperationID}, nil
		},
		HandoffRiskAssessor: &safeTestRiskAssessor{},
		Now:                 func() time.Time { return now },
	})

	scope := Scope{AccountID: "acc_1", TenantID: "ten_p", HumanActorID: "human_1"}
	zoneRes, err := svc.CreateZone(ctx, scope, CreateProjectZoneInput{
		Title:          "Release Zone",
		SharedWikiRefs: []ZoneWikiRefInput{{Kind: ZoneWikiRefKindDocument, DocumentID: "doc_1"}},
		MemberRoomIDs:  []string{"room_in"},
		MemberAgentIDs: []string{"agent_in"},
	})
	if err != nil {
		t.Fatalf("CreateZone: %v", err)
	}
	zoneID := zoneRes.Zone.ZoneID

	// Create one auto-dispatch wire inside zone AND one approval-gated wire inside zone.
	reqFalse := false
	reqTrue := true
	autoWire, err := svc.CreateHandoffWire(ctx, scope, CreateHandoffWireInput{
		Source:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room_in"},
		Target:                HandoffEndpoint{Kind: HandoffEndpointKindAgent, ID: "agent_out"},
		Trigger:               HandoffTriggerOnComplete,
		HandoffPromptTemplate: "Auto handoff from zone room",
		RequireOwnerApproval:  &reqFalse,
	})
	if err != nil {
		t.Fatalf("CreateHandoffWire auto: %v", err)
	}
	approvalWire, err := svc.CreateHandoffWire(ctx, scope, CreateHandoffWireInput{
		Source:                HandoffEndpoint{Kind: HandoffEndpointKindAgent, ID: "agent_in"},
		Target:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room_out"},
		Trigger:               HandoffTriggerOnComplete,
		HandoffPromptTemplate: "Approval handoff from zone agent",
		RequireOwnerApproval:  &reqTrue,
	})
	if err != nil {
		t.Fatalf("CreateHandoffWire approval: %v", err)
	}

	// Create another account's wire on the same shared room_in -> agent_out
	// to prove Account A pausing Zone Z NEVER pauses Account B's handoff wires!
	otherScope := Scope{AccountID: "acc_2", TenantID: "ten_p", HumanActorID: "human_2"}
	if _, err := svc.CreateHandoffWire(ctx, otherScope, CreateHandoffWireInput{
		Source:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room_in"},
		Target:                HandoffEndpoint{Kind: HandoffEndpointKindAgent, ID: "agent_out"},
		Trigger:               HandoffTriggerOnComplete,
		HandoffPromptTemplate: "Account 2 independent handoff from shared room",
		RequireOwnerApproval:  &reqFalse,
	}); err != nil {
		t.Fatalf("CreateHandoffWire acc_2: %v", err)
	}

	// Trigger approvalWire BEFORE pause so it enters awaiting_approval.
	pendingReceipts, err := svc.TriggerHandoff(ctx, HandoffTriggerEvent{
		TenantID:      "ten_p",
		Source:        HandoffEndpoint{Kind: HandoffEndpointKindAgent, ID: "agent_in"},
		Trigger:       HandoffTriggerOnComplete,
		SourceEventID: "ev-before-pause",
	})
	if err != nil || len(pendingReceipts) != 1 || pendingReceipts[0].Status != HandoffRunStatusAwaitingApproval {
		t.Fatalf("expected awaiting_approval run before pause, got %+v err=%v", pendingReceipts, err)
	}

	// Pause the zone!
	pauseRes, err := svc.PauseZone(ctx, scope, zoneID)
	if err != nil {
		t.Fatalf("PauseZone: %v", err)
	}
	if !pauseRes.Zone.Paused || pauseRes.Zone.PausedAt == nil {
		t.Fatalf("expected zone.Paused=true with PausedAt, got %+v", pauseRes.Zone)
	}
	if pauseRes.PausedHandoffWireCount != 2 || pauseRes.CancelledPendingHandoffCount != 1 || pauseRes.PausedRoutineCount != 1 {
		t.Fatalf("unexpected pause counts: %+v", pauseRes)
	}

	// Verify routine pause checker is strictly owner-scoped: paused ONLY for
	// acc_1's own routines in zone members, NEVER for acc_2 or empty owner!
	if paused, _ := svc.IsRoutinePausedByZone(ctx, "ten_p", "acc_1", "room_in", ""); !paused {
		t.Fatal("expected acc_1 room_in routine to report paused by zone")
	}
	if paused, reason := svc.IsRoutinePausedByZone(ctx, "ten_p", "acc_2", "room_in", "agent_in"); paused || reason != "" {
		t.Fatalf("CROSS-ACCOUNT PAUSE LEAKAGE: acc_2 routine reported paused=%v reason=%q", paused, reason)
	}
	if paused, reason := svc.IsRoutinePausedByZone(ctx, "ten_p", "", "room_in", "agent_in"); paused || reason != "" {
		t.Fatalf("UNOWNED ROUTINE PAUSE LEAKAGE: empty owner reported paused=%v reason=%q", paused, reason)
	}
	if paused, _ := svc.IsRoutinePausedByZone(ctx, "ten_p", "acc_1", "room_out", "agent_out"); paused {
		t.Fatal("expected acc_1 room_out/agent_out routine NOT to be paused")
	}

	// Trigger while zone is paused -> acc_1's wire MUST NOT dispatch (zone_paused),
	// while acc_2's wire on the same shared room_in dispatches unaffected!
	pausedReceipts, err := svc.TriggerHandoff(ctx, HandoffTriggerEvent{
		TenantID:      "ten_p",
		Source:        HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room_in"},
		Trigger:       HandoffTriggerOnComplete,
		SourceEventID: "ev-while-paused",
	})
	if err != nil {
		t.Fatalf("TriggerHandoff while paused: %v", err)
	}
	if len(dispatchedOps) != 1 {
		t.Fatalf("expected ONLY acc_2's wire to dispatch while acc_1's zone is paused, got dispatched=%v", dispatchedOps)
	}
	var gotZonePaused, gotOtherDispatched bool
	for _, rec := range pausedReceipts {
		if rec.Status == HandoffRunStatusCancelled && rec.ReasonCode == "zone_paused" {
			gotZonePaused = true
		}
		if rec.Status == HandoffRunStatusDispatched {
			gotOtherDispatched = true
		}
	}
	if !gotZonePaused || !gotOtherDispatched {
		t.Fatalf("expected both acc_1 zone_paused and acc_2 dispatched receipts, got %+v", pausedReceipts)
	}

	// Stale approval on zone-paused wire fails closed with ErrZonePaused.
	if _, err := svc.ApproveHandoffWireRun(ctx, scope, approvalWire.Wire.WireID, pendingReceipts[0].OperationID); !errors.Is(err, ErrZonePaused) {
		t.Fatalf("expected ErrZonePaused approving handoff in paused zone, got %v", err)
	}

	// Resume the zone -> new handoff trigger dispatches normally and routine checker clears!
	resumeRes, err := svc.ResumeZone(ctx, scope, zoneID)
	if err != nil {
		t.Fatalf("ResumeZone: %v", err)
	}
	if resumeRes.Zone.Paused || resumeRes.ResumedHandoffWireCount != 2 || resumeRes.ResumedRoutineCount != 1 {
		t.Fatalf("unexpected resume result: %+v", resumeRes)
	}
	if paused, _ := svc.IsRoutinePausedByZone(ctx, "ten_p", "acc_1", "room_in", ""); paused {
		t.Fatal("expected acc_1 room_in routine not paused after ResumeZone")
	}
	resumedReceipts, err := svc.TriggerHandoff(ctx, HandoffTriggerEvent{
		TenantID:      "ten_p",
		Source:        HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room_in"},
		Trigger:       HandoffTriggerOnComplete,
		SourceEventID: "ev-after-resume",
	})
	if err != nil || len(resumedReceipts) != 2 || len(dispatchedOps) != 3 {
		t.Fatalf("expected both acc_1 and acc_2 dispatch after resume, got receipts=%+v dispatched=%v err=%v", resumedReceipts, dispatchedOps, err)
	}

	// P3-3: Already-dispatched /approve replay MUST return 200 idempotentReplay=true
	// even if the enclosing zone is later paused!
	apRun2, err := svc.TriggerHandoff(ctx, HandoffTriggerEvent{
		TenantID:      "ten_p",
		Source:        HandoffEndpoint{Kind: HandoffEndpointKindAgent, ID: "agent_in"},
		Trigger:       HandoffTriggerOnComplete,
		SourceEventID: "ev-for-approve-replay",
	})
	if err != nil || len(apRun2) != 1 || apRun2[0].Status != HandoffRunStatusAwaitingApproval {
		t.Fatalf("expected awaiting_approval run for replay check, got %+v err=%v", apRun2, err)
	}
	approvedFirst, err := svc.ApproveHandoffWireRun(ctx, scope, approvalWire.Wire.WireID, apRun2[0].OperationID)
	if err != nil || approvedFirst.IdempotentReplay || approvedFirst.Receipt.Status != HandoffRunStatusDispatched {
		t.Fatalf("initial ApproveHandoffWireRun failed: res=%+v err=%v", approvedFirst, err)
	}
	if _, err := svc.PauseZone(ctx, scope, zoneID); err != nil {
		t.Fatalf("re-PauseZone before replay check: %v", err)
	}
	approvedReplay, err := svc.ApproveHandoffWireRun(ctx, scope, approvalWire.Wire.WireID, apRun2[0].OperationID)
	if err != nil || !approvedReplay.IdempotentReplay || approvedReplay.Receipt.Status != HandoffRunStatusDispatched {
		t.Fatalf("P3-3 VIOLATION: expected idempotent replay on already-dispatched run even when zone paused, got res=%+v err=%v", approvedReplay, err)
	}
	_ = autoWire

	// Archive the zone -> releases active pause state (Paused=false), immediately
	// revokes context slots with 0 residue, rejects edits, preserves counts!
	archRes, err := svc.ArchiveZone(ctx, scope, zoneID)
	if err != nil {
		t.Fatalf("ArchiveZone: %v", err)
	}
	if !archRes.Archived || archRes.Zone.ArchivedAt == nil || archRes.Zone.Paused || archRes.Zone.PausedAt != nil ||
		archRes.Zone.MountedSlotCount != 0 ||
		archRes.RevokedMemberCount != 2 || archRes.RevokedSlotCount != 2 ||
		archRes.PreservedRoomCount != 1 || archRes.PreservedAgentCount != 1 {
		t.Fatalf("unexpected archive result: %+v", archRes)
	}
	if paused, _ := svc.IsRoutinePausedByZone(ctx, "ten_p", "acc_1", "room_in", "agent_in"); paused {
		t.Fatal("archived zone must release active pause enforcement on routines")
	}
	agentCtxAfterArch, err := svc.GetMountedContext(ctx, scope, ZoneMemberKindAgent, "agent_in")
	if err != nil || len(agentCtxAfterArch.MountedSlots) != 0 || agentCtxAfterArch.RenderedByteCount != 0 {
		t.Fatalf("ARCHIVE ZERO-RESIDUE VIOLATION for agent_in: %+v err=%v", agentCtxAfterArch, err)
	}
	roomCtxAfterArch, err := svc.GetMountedContext(ctx, scope, ZoneMemberKindRoom, "room_in")
	if err != nil || len(roomCtxAfterArch.MountedSlots) != 0 || roomCtxAfterArch.RenderedByteCount != 0 {
		t.Fatalf("ARCHIVE ZERO-RESIDUE VIOLATION for room_in: %+v err=%v", roomCtxAfterArch, err)
	}

	// Mutating archived zone fails closed with ErrZoneArchived.
	newTitle := "Should Fail"
	if _, err := svc.UpdateZone(ctx, scope, zoneID, UpdateProjectZoneInput{Title: &newTitle}); !errors.Is(err, ErrZoneArchived) {
		t.Fatalf("expected ErrZoneArchived on update, got %v", err)
	}
	if _, err := svc.ResumeZone(ctx, scope, zoneID); !errors.Is(err, ErrZoneArchived) {
		t.Fatalf("expected ErrZoneArchived on resume, got %v", err)
	}
	if _, err := svc.AddZoneMember(ctx, scope, zoneID, ZoneMemberMutationInput{Kind: ZoneMemberKindAgent, ID: "agent_out"}); !errors.Is(err, ErrZoneArchived) {
		t.Fatalf("expected ErrZoneArchived on addMember, got %v", err)
	}

	// Active list excludes archived zone; includeArchived=true includes it.
	activeList, err := svc.ListZones(ctx, scope, false)
	if err != nil || len(activeList) != 0 {
		t.Fatalf("expected 0 active zones after archive, got %d err=%v", len(activeList), err)
	}
	allList, err := svc.ListZones(ctx, scope, true)
	if err != nil || len(allList) != 1 || allList[0].ArchivedAt == nil {
		t.Fatalf("expected 1 archived zone with includeArchived=true, got %+v err=%v", allList, err)
	}
}

func TestMobileOutlineStrictPriorityOrderingRedactionAndBounds(t *testing.T) {
	ctx := context.Background()
	now := time.Date(2026, 12, 26, 14, 0, 0, 0, time.UTC)

	reader := &fakeZoneReader{
		raw: map[string]RawState{
			"ten_m": {
				Rooms: []RoomRecord{
					{ID: "room_z1", Name: "Payments /Users/alice/secret/key.pem", ActiveRunCount: 1, UpdatedAt: now},
					{ID: "room_z2", Name: "Paused Docs", UpdatedAt: now.Add(-time.Minute)},
					{ID: "room_free_work", Name: "Ungrouped Live Room sk-12345678901234567890", ActiveRunCount: 1, UpdatedAt: now},
					{ID: "room_free_done", Name: "Archived Old Room", Archived: true, UpdatedAt: now.Add(-time.Hour)},
				},
				Agents: []AgentRecord{
					{ActorID: "agent_z1", DisplayName: "Ops Bot", ActiveRunStatus: "running", ActiveRunRoomID: "room_z1", UpdatedAt: now},
					{ActorID: "agent_free", DisplayName: "Standby Agent", UpdatedAt: now.Add(-2 * time.Minute)},
				},
				Tasks: []TaskRecord{
					{ID: "task_free_1", Number: 42, Title: "Ship B3 ghp_1234567890abcdefghij1234567890abcdef", State: "in_progress", ActiveRunStatus: "running", UpdatedAt: now},
					{ID: "task_done_1", Number: 41, Title: "Finished Task", State: "resolved", Resolution: "completed", UpdatedAt: now.Add(-time.Hour)},
				},
				Approvals: []ApprovalRecord{
					{
						DecisionID:   "dec_1",
						DecisionKind: "runtime_permission",
						Title:        "Approve bash /Users/alice/.ssh/id_rsa with sk-12345678901234567890",
						RoomID:       "room_z1",
						AgentID:      "agent_z1",
						CreatedAt:    now,
					},
				},
			},
		},
	}
	resolver := newFakeZoneContextResolver()
	resolver.addDoc("ten_m", "acc_m", "doc_m", "Spec", "Body")

	svc := New(Config{
		Reader:              reader,
		ZoneContextResolver: resolver,
		DataRoot:            t.TempDir(),
		HandoffRiskAssessor: &safeTestRiskAssessor{},
		Now:                 func() time.Time { return now },
	})
	scope := Scope{AccountID: "acc_m", TenantID: "ten_m", HumanActorID: "human_m"}

	z1, err := svc.CreateZone(ctx, scope, CreateProjectZoneInput{
		Title:          "Zone With Red Light sk-12345678901234567890",
		Color:          "#EF4444",
		SharedWikiRefs: []ZoneWikiRefInput{{Kind: ZoneWikiRefKindDocument, DocumentID: "doc_m"}},
		MemberRoomIDs:  []string{"room_z1"},
		MemberAgentIDs: []string{"agent_z1"},
	})
	if err != nil {
		t.Fatalf("CreateZone z1: %v", err)
	}
	z2, err := svc.CreateZone(ctx, scope, CreateProjectZoneInput{
		Title:         "Calm Paused Zone",
		MemberRoomIDs: []string{"room_z2"},
	})
	if err != nil {
		t.Fatalf("CreateZone z2: %v", err)
	}
	if _, err := svc.PauseZone(ctx, scope, z2.Zone.ZoneID); err != nil {
		t.Fatalf("PauseZone z2: %v", err)
	}

	outline, err := svc.GetMobileOutline(ctx, scope)
	if err != nil {
		t.Fatalf("GetMobileOutline: %v", err)
	}

	// 1. Strict section order: needs_you_approvals -> zones -> active_items.
	if len(outline.SectionOrder) != 3 ||
		outline.SectionOrder[0] != MobileOutlineSectionNeedsYouApprovals ||
		outline.SectionOrder[1] != MobileOutlineSectionZones ||
		outline.SectionOrder[2] != MobileOutlineSectionActiveItems {
		t.Fatalf("unexpected sectionOrder: %+v", outline.SectionOrder)
	}

	// 2. Needs-You approvals prioritized first with whitelisted safe title (zero secret/path leakage!).
	if len(outline.NeedsYouApprovals) != 1 {
		t.Fatalf("expected 1 needs_you approval, got %+v", outline.NeedsYouApprovals)
	}
	ap := outline.NeedsYouApprovals[0]
	if ap.Title != "Pending approval" || ap.ZoneID != z1.Zone.ZoneID {
		t.Fatalf("unexpected approval item: %+v", ap)
	}

	// 3. Zones sorted with red-light zone first, paused zone second.
	if len(outline.Zones) != 2 {
		t.Fatalf("expected 2 zones, got %+v", outline.Zones)
	}
	if outline.Zones[0].ZoneID != z1.Zone.ZoneID || outline.Zones[0].RedLightCount != 1 || outline.Zones[0].Paused {
		t.Fatalf("expected red-light zone first, got %+v", outline.Zones[0])
	}
	if outline.Zones[1].ZoneID != z2.Zone.ZoneID || !outline.Zones[1].Paused {
		t.Fatalf("expected paused zone second, got %+v", outline.Zones[1])
	}

	// 4. Ungrouped active items exclude grouped entities and archived/done noise, ordered working > waiting.
	for _, it := range outline.ActiveItems {
		if it.NodeID == RoomNodeID("room_z1") || it.NodeID == AgentNodeID("agent_z1") {
			t.Fatalf("grouped node leaked into ungrouped activeItems: %+v", it)
		}
		if it.NodeID == RoomNodeID("room_free_done") || it.NodeID == TaskNodeID("task_done_1") {
			t.Fatalf("completed/archived node leaked into ungrouped activeItems: %+v", it)
		}
	}
	if len(outline.ActiveItems) < 2 || outline.ActiveItems[0].Status != NodeStatusWorking {
		t.Fatalf("expected working ungrouped item first, got %+v", outline.ActiveItems)
	}

	// 5. Hard redaction check across the entire outline payload.
	serialized := fmt.Sprintf("%+v", outline)
	for _, forbidden := range []string{
		"sk-12345678901234567890",
		"ghp_1234567890abcdefghij1234567890abcdef",
		"/Users/alice",
		"id_rsa",
		"key.pem",
	} {
		if strings.Contains(serialized, forbidden) {
			t.Fatalf("SECRET/PATH LEAKAGE in mobile outline: found %q in %s", forbidden, serialized)
		}
	}
}

type safeTestRiskAssessor struct{}

func (s *safeTestRiskAssessor) AssessHandoffRisk(_ context.Context, _ HandoffRiskRequest) (HandoffRiskDecision, error) {
	return HandoffRiskDecision{}, nil
}

func TestProjectContextZoneConcurrentDragInDragOutAndPauseRace(t *testing.T) {
	ctx := context.Background()
	now := time.Date(2026, 12, 26, 16, 0, 0, 0, time.UTC)

	reader := &fakeZoneReader{
		raw: map[string]RawState{
			"ten_race": {
				Rooms:  []RoomRecord{{ID: "room_r1", Name: "Race Room", UpdatedAt: now}},
				Agents: []AgentRecord{{ActorID: "agent_r1", DisplayName: "Race Agent", UpdatedAt: now}},
			},
		},
	}
	resolver := newFakeZoneContextResolver()
	resolver.addDoc("ten_race", "acc_r", "doc_r1", "Race Doc", "CONCURRENT_DOC_BODY")

	svc := New(Config{
		Reader:              reader,
		ZoneContextResolver: resolver,
		DataRoot:            t.TempDir(),
		HandoffRiskAssessor: &safeTestRiskAssessor{},
		Now:                 func() time.Time { return now },
	})
	scope := Scope{AccountID: "acc_r", TenantID: "ten_race", HumanActorID: "human_r"}
	zRes, err := svc.CreateZone(ctx, scope, CreateProjectZoneInput{
		Title:          "Concurrent Zone",
		SharedWikiRefs: []ZoneWikiRefInput{{Kind: ZoneWikiRefKindDocument, DocumentID: "doc_r1"}},
	})
	if err != nil {
		t.Fatalf("CreateZone: %v", err)
	}

	var wg sync.WaitGroup
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func(iter int) {
			defer wg.Done()
			for j := 0; j < 6; j++ {
				if (iter+j)%2 == 0 {
					_, _ = svc.AddZoneMember(ctx, scope, zRes.Zone.ZoneID, ZoneMemberMutationInput{Kind: ZoneMemberKindAgent, ID: "agent_r1"})
					_, _ = svc.PauseZone(ctx, scope, zRes.Zone.ZoneID)
				} else {
					_, _ = svc.RemoveZoneMember(ctx, scope, zRes.Zone.ZoneID, ZoneMemberMutationInput{Kind: ZoneMemberKindAgent, ID: "agent_r1"})
					_, _ = svc.ResumeZone(ctx, scope, zRes.Zone.ZoneID)
				}
				_, _ = svc.GetMountedContext(ctx, scope, ZoneMemberKindAgent, "agent_r1")
				_, _ = svc.GetMobileOutline(ctx, scope)
			}
		}(i)
	}
	wg.Wait()

	// Final drag-out must deterministically converge to 0 slots / 0 bytes.
	if _, err := svc.RemoveZoneMember(ctx, scope, zRes.Zone.ZoneID, ZoneMemberMutationInput{Kind: ZoneMemberKindAgent, ID: "agent_r1"}); err != nil {
		t.Fatalf("final RemoveZoneMember: %v", err)
	}
	finalCtx, err := svc.GetMountedContext(ctx, scope, ZoneMemberKindAgent, "agent_r1")
	if err != nil || len(finalCtx.MountedSlots) != 0 || finalCtx.RenderedByteCount != 0 {
		t.Fatalf("expected 0 slots / 0 bytes after concurrent storm + drag-out, got %+v err=%v", finalCtx, err)
	}
}

func TestValidateZoneWikiPageKeySegments(t *testing.T) {
	validCases := []struct {
		raw  string
		want string
	}{
		{raw: "notes/a..b.md", want: "notes/a..b.md"},
		{raw: "notes/a..b", want: "notes/a..b.md"},
		{raw: "projects/q4-release", want: "projects/q4-release.md"},
		{raw: "PROJECTS/Alpha.MD", want: "projects/alpha.md"},
	}
	for _, tc := range validCases {
		got, err := validateZoneWikiPageKey(tc.raw)
		if err != nil || got != tc.want {
			t.Errorf("validateZoneWikiPageKey(%q) = (%q, %v), want (%q, nil)", tc.raw, got, err, tc.want)
		}
	}

	invalidCases := []string{
		"",
		".",
		"..",
		".md",
		"/.md",
		"notes/../secret.md",
		"../secret.md",
		"./a.md",
		"notes/./a.md",
		"notes//a.md",
		"notes/..",
		"notes/.",
		"notes/*.md",
		`notes\secret.md`,
	}
	for _, raw := range invalidCases {
		if got, err := validateZoneWikiPageKey(raw); !errors.Is(err, ErrInvalidInput) {
			t.Errorf("validateZoneWikiPageKey(%q) = (%q, %v), want ErrInvalidInput", raw, got, err)
		}
	}
}
