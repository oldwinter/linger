package store

import (
	"strings"
	"testing"
)

func TestMeetingWorkspaceDepthCreatorHiddenAndEpochGuards3328(t *testing.T) {
	t.Parallel()

	group1 := map[string]string{
		"AuthorizeMeetingWorkspaceCapture":  authorizeMeetingWorkspaceCapture,
		"ForceMarkCaptureQuickNotesPending": forceMarkCaptureQuickNotesPending,
		"HideMeeting":                       hideMeeting,
	}
	for name, sqlText := range group1 {
		t.Run("group1/"+name, func(t *testing.T) {
			for _, required := range []string{
				"access_room.parent_room_id IS NULL",
				"capture.hidden_at IS NULL",
				"public.actors owner_actor",
				"public.enterprise_memberships em",
				"em.status IN ('suspended', 'offboarded')",
				"access_room.direct_human_actor_id",
				"access_room.channel_human_actor_id",
				"access_room.side_chat_kind = 'btw'",
				"public.room_membership_event_floors parent_floor",
				"public.room_membership_event_floors room_floor",
				"capture.created_at >= membership.joined_at",
				"cap_ev.event_type = 'capture.session.changed'",
				"prior_departure.participation_epoch_id IS DISTINCT FROM membership.membership_epoch_id",
				"prior_membership.event_type IN ('room.member.added', 'room.member.removed')",
			} {
				if !strings.Contains(sqlText, required) {
					t.Errorf("%s missing required #3328 guard %q", name, required)
				}
			}
			// Guard against reintroducing an unconditional creator OR bypass.
			for _, forbidden := range []string{
				"capture.created_by_actor_id = $1::text\n      OR EXISTS",
				"capture.created_by_actor_id = $3::text\n      OR EXISTS",
				"capture.created_by_actor_id = $3::text\n          OR EXISTS",
				"collaboration_membership_room_id",
			} {
				if strings.Contains(sqlText, forbidden) {
					t.Errorf("%s contains forbidden pattern %q", name, forbidden)
				}
			}
		})
	}

	group2 := map[string]struct {
		sql      string
		required []string
	}{
		"ListPulseFinalizedMeetingsWithNotesInRange": {
			sql: listPulseFinalizedMeetingsWithNotesInRange,
			required: []string{
				"public.room_membership_event_floors parent_floor",
				"public.room_membership_event_floors thread_floor",
				"has_parent_rejoin_floor",
				"rejoin_floor_active",
				"capture.created_at >= accessible.floor_joined_at",
				"cap_ev.event_type = 'capture.session.changed'",
			},
		},
		"ListRecentHumanConversationMessagesForPulse": {
			sql: listRecentHumanConversationMessagesForPulse,
			required: []string{
				"public.room_membership_event_floors parent_floor",
				"public.room_membership_event_floors thread_floor",
				"has_parent_rejoin_floor",
				"rejoin_floor_active",
				"msg.room_seq > accessible.target_floor_seq",
				"msg.created_at >= accessible.floor_joined_at",
				"msg_ev.event_type = 'message.created'",
			},
		},
		"ListRecentOwnerRoutineRunsForPulse": {
			sql: listRecentOwnerRoutineRunsForPulse,
			required: []string{
				"public.room_membership_event_floors parent_floor",
				"public.room_membership_event_floors thread_floor",
				"has_parent_rejoin_floor",
				"rejoin_floor_active",
				"run.started_at >= accessible.floor_joined_at",
				"run_msg.room_seq <= accessible.target_floor_seq",
			},
		},
		"ListRecentBidirectionalConversationsForPulse": {
			sql: listRecentBidirectionalConversationsForPulse,
			required: []string{
				"public.room_membership_event_floors parent_floor",
				"public.room_membership_event_floors thread_floor",
				"has_parent_rejoin_floor",
				"rejoin_floor_active",
				"msg.room_seq > accessible.target_floor_seq",
				"msg.created_at >= accessible.floor_joined_at",
				"msg_ev.event_type = 'message.created'",
			},
		},
		"ListOwnerFinalizedMeetingsInRange": {
			sql: listOwnerFinalizedMeetingsInRange,
			required: []string{
				"public.room_membership_event_floors parent_floor",
				"public.room_membership_event_floors thread_floor",
				"has_parent_rejoin_floor",
				"rejoin_floor_active",
				"capture.created_at >= accessible.floor_joined_at",
				"cap_ev.event_type = 'capture.session.changed'",
			},
		},
		"ListOwnerActivityDatesSince": {
			sql: listOwnerActivityDatesSince,
			required: []string{
				"public.room_membership_event_floors parent_floor",
				"public.room_membership_event_floors thread_floor",
				"has_parent_rejoin_floor",
				"rejoin_floor_active",
				"capture.created_at >= accessible.floor_joined_at",
				"cap_ev.event_type = 'capture.session.changed'",
			},
		},
	}
	for name, tc := range group2 {
		t.Run("group2/"+name, func(t *testing.T) {
			for _, req := range tc.required {
				if !strings.Contains(tc.sql, req) {
					t.Errorf("%s missing required #3328 guard %q", name, req)
				}
			}
			if strings.Contains(tc.sql, "collaboration_membership_room_id") {
				t.Errorf("%s must not invoke collaboration_membership_room_id", name)
			}
		})
	}
}
