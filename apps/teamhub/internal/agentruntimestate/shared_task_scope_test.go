package agentruntimestate

import (
	"reflect"
	"testing"
)

func TestSharedTaskScopeUsesFrozenCoordinatorRoom(t *testing.T) {
	roomMeta := `["meta","agent-a","room","room-origin"]`
	specialistCoordinatorMeta := `["meta","agent-b","room","room-origin"]`
	coordinators := map[taskContextKey]taskContextMetadata{
		{tenantID: "tenant-a", taskID: "task-shared", participantAgentID: "agent-a"}: {
			coordinatorContextKey: roomMeta, coordinatorAgentID: "agent-a", sameSponsor: true,
		},
		{tenantID: "tenant-a", taskID: "task-cross-room", participantAgentID: "agent-a"}: {
			coordinatorContextKey: `["meta","agent-a"]`, coordinatorAgentID: "agent-a", sameSponsor: true,
		},
		{tenantID: "tenant-a", taskID: "task-specialist-same-sponsor", participantAgentID: "agent-a"}: {
			coordinatorContextKey: specialistCoordinatorMeta, coordinatorAgentID: "agent-b", sameSponsor: true,
		},
		{tenantID: "tenant-a", taskID: "task-specialist-other-sponsor", participantAgentID: "agent-a"}: {
			coordinatorContextKey: specialistCoordinatorMeta, coordinatorAgentID: "agent-b", sameSponsor: false,
		},
		{tenantID: "tenant-a", taskID: "task-specialist-coord-mismatch", participantAgentID: "agent-a"}: {
			coordinatorContextKey: specialistCoordinatorMeta, coordinatorAgentID: "agent-c", sameSponsor: true,
		},
		{tenantID: "tenant-a", taskID: "task-other-participant", participantAgentID: "agent-c"}: {
			coordinatorContextKey: specialistCoordinatorMeta, coordinatorAgentID: "agent-b", sameSponsor: true,
		},
		{tenantID: "tenant-a", taskID: "task-alter-ego", participantAgentID: "agent-a"}: {
			coordinatorContextKey: `["alter_ego","agent-a","task-parent"]`, coordinatorAgentID: "agent-a", sameSponsor: true,
		},
		{tenantID: "tenant-b", taskID: "task-tenant", participantAgentID: "agent-a"}: {
			coordinatorContextKey: roomMeta, coordinatorAgentID: "agent-a", sameSponsor: true,
		},
	}
	for _, test := range []struct {
		name   string
		tenant string
		ref    ContextRef
		want   *SharedTaskScope
	}{
		{"room meta", "tenant-a", ContextRef{Kind: "meta", AgentID: "agent-a", RoomID: "room-1"},
			&SharedTaskScope{Version: 1, TenantID: "tenant-a", AgentID: "agent-a", OriginRoomID: "room-1", Role: "meta"}},
		{"cross-room meta", "tenant-a", ContextRef{Kind: "meta", AgentID: "agent-a"}, nil},
		{"document", "tenant-a", ContextRef{Kind: "document", AgentID: "agent-a", DocumentID: "doc-1"}, nil},
		{"alter_ego of room meta", "tenant-a", ContextRef{Kind: "alter_ego", AgentID: "agent-a", TaskID: "task-shared"},
			&SharedTaskScope{Version: 1, TenantID: "tenant-a", AgentID: "agent-a", OriginRoomID: "room-origin", Role: "alter_ego", TaskID: "task-shared"}},
		{"alter_ego of same-sponsor specialist delegation", "tenant-a", ContextRef{Kind: "alter_ego", AgentID: "agent-a", TaskID: "task-specialist-same-sponsor"},
			&SharedTaskScope{Version: 1, TenantID: "tenant-a", AgentID: "agent-b", OriginRoomID: "room-origin", Role: "alter_ego", TaskID: "task-specialist-same-sponsor"}},
		{"human-created task", "tenant-a", ContextRef{Kind: "alter_ego", AgentID: "agent-a", TaskID: "task-none"}, nil},
		{"cross-room coordinator", "tenant-a", ContextRef{Kind: "alter_ego", AgentID: "agent-a", TaskID: "task-cross-room"}, nil},
		{"other sponsor specialist coordinator", "tenant-a", ContextRef{Kind: "alter_ego", AgentID: "agent-a", TaskID: "task-specialist-other-sponsor"}, nil},
		{"mismatched coordinator registration", "tenant-a", ContextRef{Kind: "alter_ego", AgentID: "agent-a", TaskID: "task-specialist-coord-mismatch"}, nil},
		{"non-participant agent", "tenant-a", ContextRef{Kind: "alter_ego", AgentID: "agent-a", TaskID: "task-other-participant"}, nil},
		{"alter_ego coordinator", "tenant-a", ContextRef{Kind: "alter_ego", AgentID: "agent-a", TaskID: "task-alter-ego"}, nil},
		{"other tenant", "tenant-a", ContextRef{Kind: "alter_ego", AgentID: "agent-a", TaskID: "task-tenant"}, nil},
	} {
		if got := sharedTaskScope(test.tenant, test.ref, coordinators[taskContextKey{tenantID: test.tenant, taskID: test.ref.TaskID, participantAgentID: test.ref.AgentID}]); !reflect.DeepEqual(got, test.want) {
			t.Errorf("%s: scope=%+v want %+v", test.name, got, test.want)
		}
	}
}
