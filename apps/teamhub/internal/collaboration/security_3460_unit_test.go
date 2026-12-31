package collaboration

import (
	"context"
	"errors"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

func TestDeleteRoomMemberTxLocksBtwSideChatsAndAgentsInCanonicalOrder(t *testing.T) {
	t.Parallel()
	tx := &hardeningFakeTx{
		roomTenantID: "tenant_1",
		actors: map[string]store.Actor{
			"human_b": {ID: "human_b", TenantID: "tenant_1", Kind: "human"},
		},
		anotherMeByUser: map[string]string{
			"human_b": "agent_am",
		},
		btwSideChats: []store.ListActiveBtwSideChatIDsByParentRoomAndMemberRow{
			{ID: "btw_z", OwnedByActor: true},
			{ID: "btw_a", OwnedByActor: true},
		},
		deletionMembers: []store.ListRoomMembersForDeletionRow{
			{ActorID: "human_b", ActorKind: "human"},
			{ActorID: "agent_ws", ActorKind: "agent"},
		},
		// Stop cleanly after locking parent room members so lock order is verified.
		pendingDecision: map[string]bool{"human_b": true},
	}
	svc := &Service{queries: store.New(tx)}
	_, err := svc.deleteRoomMemberTx(t.Context(), tx, "account_owner", "room_1", "human_b")
	if !errors.Is(err, ErrPendingCardDecision) {
		t.Fatalf("err=%v want ErrPendingCardDecision", err)
	}
	want := []string{
		"advisory:room-membership|room_1",
		"advisory:room-membership|btw_a",
		"advisory:room-membership|btw_z",
		"advisory:agent-authority|agent_am",
		"advisory:agent-authority|agent_ws",
		"advisory:agent-authority|human_b",
		"lock_member:room_1:agent_am",
		"lock_member:room_1:human_b",
	}
	if !slices.Equal(tx.events, want) {
		t.Fatalf("delete member with /btw lock sequence:\ngot:  %v\nwant: %v", tx.events, want)
	}
}

func TestAgentEventsAndCompositeViewsEnforceAnotherMeAndDepthGuards3460(t *testing.T) {
	t.Parallel()

	required := []string{
		"parent.parent_room_id IS NULL",
		"public.room_member_states agent_dep",
		"public.agent_registrations am_reg",
		"am_reg.agent_type = 'anotherme'",
		"public.room_member_states owner_dep",
		"public.enterprise_memberships em",
		"em.status IN ('suspended', 'offboarded')",
	}

	q := &fakeAgentEventQuerier{rowResult: fakeAgentEventRow{values: []any{true}}}
	if _, err := isAgentAuthorizedEventRoom(context.Background(), q, "t1", "ag1", "r1"); err != nil {
		t.Fatal(err)
	}
	for _, req := range required {
		if !strings.Contains(q.lastSQL, req) {
			t.Errorf("isAgentAuthorizedEventRoom missing %q", req)
		}
	}

	if _, err := agentRoomEventBaselines(context.Background(), q, "t1", "ag1", []string{"r1"}); err != nil {
		t.Fatal(err)
	}
	for _, req := range append(slices.Clone(required), "GREATEST(") {
		if !strings.Contains(q.lastSQL, req) {
			t.Errorf("agentRoomEventBaselines missing %q", req)
		}
	}

	if _, err := agentAuthorizedRoomEventWatermarks(context.Background(), q, "t1", "ag1"); err != nil {
		t.Fatal(err)
	}
	for _, req := range append(slices.Clone(required), "r.parent_room_id IS NULL", "GREATEST(") {
		if !strings.Contains(q.lastSQL, req) {
			t.Errorf("agentAuthorizedRoomEventWatermarks missing %q", req)
		}
	}

	if _, err := readAgentRoomEventsThrough(context.Background(), q, AgentRoomEventScope{
		TenantID: "t1", AgentActorID: "ag1", SponsorActorID: "h1",
	}, "r1", 0, 10, 10); err != nil {
		t.Fatal(err)
	}
	for _, req := range append(slices.Clone(required), "GREATEST(") {
		if !strings.Contains(q.lastSQL, req) {
			t.Errorf("readAgentRoomEventsThrough missing %q", req)
		}
	}

	now := time.Now().UTC()
	cq := &fakeAgentEventQuerier{}
	_, _ = listAgentBriefActiveWorkItems(context.Background(), cq, AgentBriefScope{TenantID: "t1", AgentActorID: "ag1"}, 5)
	for _, req := range required {
		if !strings.Contains(cq.lastSQL, req) {
			t.Errorf("listAgentBriefActiveWorkItems missing %q", req)
		}
	}
	_, _ = listAgentBriefFailedRuns(context.Background(), cq, AgentBriefScope{TenantID: "t1", AgentActorID: "ag1"}, now.Add(-time.Hour), now, 5)
	for _, req := range required {
		if !strings.Contains(cq.lastSQL, req) {
			t.Errorf("listAgentBriefFailedRuns missing %q", req)
		}
	}
	_, _ = listAgentRoomCatchupMessages(context.Background(), cq, "t1", "ag1", "r1", now.Add(-time.Hour), now, 5)
	for _, req := range append(slices.Clone(required), "public.room_membership_event_floors f") {
		if !strings.Contains(cq.lastSQL, req) {
			t.Errorf("listAgentRoomCatchupMessages missing %q", req)
		}
	}
	_, _ = listAgentRoomCatchupRuns(context.Background(), cq, "t1", "ag1", "r1", now.Add(-time.Hour), now, 5)
	for _, req := range required {
		if !strings.Contains(cq.lastSQL, req) {
			t.Errorf("listAgentRoomCatchupRuns missing %q", req)
		}
	}
}
