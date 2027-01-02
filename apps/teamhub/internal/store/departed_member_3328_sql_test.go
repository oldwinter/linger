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
				"capture.created_at >= GREATEST(",
				"COALESCE(parent_floor.updated_at, membership.joined_at)",
				"COALESCE(room_floor.updated_at, membership.joined_at)",
				"SELECT MAX(rejoin_ev.occurred_at)",
				"cap_ev.event_type = 'capture.session.changed'",
				"cap_ev.payload ->> 'status' = 'starting'",
				"cap_ev.room_seq > coalesce(room_floor.floor_room_seq, 0)",
				"ORDER BY cap_ev.room_seq ASC",
				"prior_departure.participation_epoch_id IS DISTINCT FROM membership.membership_epoch_id",
				"prior_removed.event_type = 'room.member.removed'",
				"prior_left.event_type = 'room.participation.changed'",
				"prior_left.payload ->> 'status' = 'left'",
				"prior_added.event_type = 'room.member.added'",
				"OFFSET 1",
			} {
				if !strings.Contains(sqlText, required) {
					t.Errorf("%s missing required #3328 guard %q", name, required)
				}
			}
			// Guard against reintroducing an unconditional creator OR bypass,
			// single-added backfill false rejoin, or created_at-gated room_seq.
			for _, forbidden := range []string{
				"capture.created_by_actor_id = $1::text\n      OR EXISTS",
				"capture.created_by_actor_id = $3::text\n      OR EXISTS",
				"capture.created_by_actor_id = $3::text\n          OR EXISTS",
				"collaboration_membership_room_id",
				"prior_membership.event_type IN ('room.member.added', 'room.member.removed')",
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
				"prior_removed.event_type = 'room.member.removed'",
				"prior_left.event_type = 'room.participation.changed'",
				"prior_added.event_type = 'room.member.added'",
				"OFFSET 1",
				"cap_ev.room_seq > accessible.target_floor_seq",
				"ORDER BY cap_ev.room_seq ASC",
				"capture.created_at >= accessible.floor_joined_at",
				"cap_ev.event_type = 'capture.session.changed'",
				"cap_ev.payload ->> 'status' = 'starting'",
			},
		},
		"ListRecentHumanConversationMessagesForPulse": {
			sql: listRecentHumanConversationMessagesForPulse,
			required: []string{
				"public.room_membership_event_floors parent_floor",
				"public.room_membership_event_floors thread_floor",
				"has_parent_rejoin_floor",
				"rejoin_floor_active",
				"prior_removed.event_type = 'room.member.removed'",
				"prior_left.event_type = 'room.participation.changed'",
				"prior_added.event_type = 'room.member.added'",
				"OFFSET 1",
				"msg.room_seq > accessible.target_floor_seq",
				"msg_ev.room_seq > accessible.target_floor_seq",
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
				"prior_removed.event_type = 'room.member.removed'",
				"prior_left.event_type = 'room.participation.changed'",
				"prior_added.event_type = 'room.member.added'",
				"OFFSET 1",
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
				"prior_removed.event_type = 'room.member.removed'",
				"prior_left.event_type = 'room.participation.changed'",
				"prior_added.event_type = 'room.member.added'",
				"OFFSET 1",
				"msg.room_seq > accessible.target_floor_seq",
				"msg_ev.room_seq > accessible.target_floor_seq",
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
				"prior_removed.event_type = 'room.member.removed'",
				"prior_left.event_type = 'room.participation.changed'",
				"prior_added.event_type = 'room.member.added'",
				"OFFSET 1",
				"cap_ev.room_seq > accessible.target_floor_seq",
				"ORDER BY cap_ev.room_seq ASC",
				"capture.created_at >= accessible.floor_joined_at",
				"cap_ev.event_type = 'capture.session.changed'",
				"cap_ev.payload ->> 'status' = 'starting'",
			},
		},
		"ListOwnerActivityDatesSince": {
			sql: listOwnerActivityDatesSince,
			required: []string{
				"public.room_membership_event_floors parent_floor",
				"public.room_membership_event_floors thread_floor",
				"has_parent_rejoin_floor",
				"rejoin_floor_active",
				"prior_removed.event_type = 'room.member.removed'",
				"prior_left.event_type = 'room.participation.changed'",
				"prior_added.event_type = 'room.member.added'",
				"OFFSET 1",
				"cap_ev.room_seq > accessible.target_floor_seq",
				"ORDER BY cap_ev.room_seq ASC",
				"capture.created_at >= accessible.floor_joined_at",
				"cap_ev.event_type = 'capture.session.changed'",
				"cap_ev.payload ->> 'status' = 'starting'",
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
			for _, forbidden := range []string{
				"collaboration_membership_room_id",
				"prior_membership.event_type IN ('room.member.added', 'room.member.removed')",
			} {
				if strings.Contains(tc.sql, forbidden) {
					t.Errorf("%s contains forbidden pattern %q", name, forbidden)
				}
			}
		})
	}
}

func TestSecurity3428Part1CaptureAndVoiceSQLGuards(t *testing.T) {
	t.Parallel()

	queries := map[string]struct {
		sql      string
		required []string
	}{
		"SearchVoiceLiveMeetings": {
			sql: searchVoiceLiveMeetings,
			required: []string{
				"access_room.parent_room_id IS NULL",
				"access_room.deleted_at IS NULL",
				"access_room.deletion_started_at IS NULL",
				"public.enterprise_memberships em",
				"em.status IN ('suspended', 'offboarded')",
				"em.actor_id = caller.id",
				"em.account_id = caller.account_id",
				"public.room_membership_event_floors parent_floor",
				"public.room_membership_event_floors room_floor",
				"cap_ev.event_type = 'capture.session.changed'",
				"cap_ev.payload ->> 'status' = 'starting'",
				"cap_ev.room_seq > coalesce(room_floor.floor_room_seq, 0)",
				"prior_departure.participation_epoch_id IS DISTINCT FROM member.membership_epoch_id",
				"prior_removed.event_type = 'room.member.removed'",
				"prior_left.event_type = 'room.participation.changed'",
				"prior_added.event_type = 'room.member.added'",
			},
		},
		"GetOwnedLiveKitCaptureForAccount": {
			sql: getOwnedLiveKitCaptureForAccount,
			required: []string{
				"room.deletion_started_at IS NULL",
				"access_room.parent_room_id IS NULL",
				"access_room.deleted_at IS NULL",
				"access_room.deletion_started_at IS NULL",
				"capture.hidden_at IS NULL",
				"public.enterprise_memberships em",
				"em.status IN ('suspended', 'offboarded')",
				"em.actor_id = caller.id",
				"em.account_id = caller.account_id",
				"access_room.direct_human_actor_id = caller.id",
				"access_room.channel_human_actor_id = caller.id",
				"access_room.side_chat_kind = 'btw'",
				"public.room_membership_event_floors parent_floor",
				"public.room_membership_event_floors room_floor",
				"cap_ev.event_type = 'capture.session.changed'",
				"cap_ev.payload ->> 'status' = 'starting'",
				"cap_ev.room_seq > coalesce(room_floor.floor_room_seq, 0)",
			},
		},
		"GetCaptureSessionForAccount": {
			sql: getCaptureSessionForAccount,
			required: []string{
				"room.deletion_started_at IS NULL",
				"access_room.parent_room_id IS NULL",
				"access_room.deleted_at IS NULL",
				"access_room.deletion_started_at IS NULL",
				"session.hidden_at IS NULL",
				"public.enterprise_memberships em",
				"em.status IN ('suspended', 'offboarded')",
				"em.actor_id = caller.id",
				"em.account_id = caller.account_id",
				"access_room.direct_human_actor_id = caller.id",
				"access_room.channel_human_actor_id = caller.id",
				"access_room.side_chat_kind = 'btw'",
				"public.room_membership_event_floors parent_floor",
				"public.room_membership_event_floors room_floor",
				"cap_ev.event_type = 'capture.session.changed'",
				"cap_ev.payload ->> 'status' = 'starting'",
				"cap_ev.room_seq > coalesce(room_floor.floor_room_seq, 0)",
				"FOR KEY SHARE OF membership",
			},
		},
	}

	for name, tc := range queries {
		t.Run(name, func(t *testing.T) {
			for _, req := range tc.required {
				if !strings.Contains(tc.sql, req) {
					t.Errorf("%s missing required #3428 guard %q", name, req)
				}
			}
		})
	}
}
