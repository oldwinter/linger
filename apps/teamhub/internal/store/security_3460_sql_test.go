package store

import (
	"strings"
	"testing"
)

func TestSecurity3460VoiceAndParticipationSQLGuards(t *testing.T) {
	t.Parallel()

	commonRootAndEnterprise := []string{
		"room.deletion_started_at IS NULL",
		"access_room.parent_room_id IS NULL",
		"access_room.deleted_at IS NULL",
		"access_room.deletion_started_at IS NULL",
		"public.room_member_states departed",
		"departed.left_at IS NOT NULL",
		"public.enterprise_memberships em",
		"em.status IN ('suspended','offboarded')",
	}

	queries := map[string]struct {
		sql      string
		required []string
	}{
		"CreateVoiceSession": {
			sql: createVoiceSession,
			required: append(append([]string{}, commonRootAndEnterprise...),
				"room.side_chat_kind<>'btw'",
				"access_room.side_chat_kind<>'btw'",
				"em.account_id=caller.account_id",
			),
		},
		"GetVoiceSessionForAccount": {
			sql: getVoiceSessionForAccount,
			required: append(append([]string{}, commonRootAndEnterprise...),
				"public.room_membership_event_floors parent_floor",
				"public.room_membership_event_floors room_floor",
				"cap_ev.payload->>'status'='starting'",
			),
		},
		"GetActiveRecordingSessionForAuthSessionRoom": {
			sql: getActiveRecordingSessionForAuthSessionRoom,
			required: append(append([]string{}, commonRootAndEnterprise...),
				"public.room_membership_event_floors parent_floor",
				"capture.hidden_at IS NOT NULL",
			),
		},
		"InvalidateUnauthorizedVoiceSession": {
			sql: invalidateUnauthorizedVoiceSession,
			required: append(append([]string{}, commonRootAndEnterprise...),
				"AND NOT EXISTS",
				"em.account_id=caller.account_id",
			),
		},
		"CreateLiveKitCaptureSession": {
			sql: createLiveKitCaptureSession,
			required: append(append([]string{}, commonRootAndEnterprise...),
				"room.side_chat_kind<>'btw'",
				"em.account_id=caller.account_id",
			),
		},
		"GetActiveLiveKitCaptureForAccountRoom": {
			sql: getActiveLiveKitCaptureForAccountRoom,
			required: append(append([]string{}, commonRootAndEnterprise...),
				"capture.hidden_at IS NULL",
				"public.room_membership_event_floors parent_floor",
				"public.room_membership_event_floors room_floor",
				"cap_ev.payload->>'status'='starting'",
			),
		},
		"GetVoiceSessionPartialForAccount": {
			sql: getVoiceSessionPartialForAccount,
			required: append(append([]string{}, commonRootAndEnterprise...),
				"hc.hidden_at IS NOT NULL",
				"public.room_membership_event_floors parent_floor",
			),
		},
		"GetVoiceRuntimeSessionContext": {
			sql: getVoiceRuntimeSessionContext,
			required: append(append([]string{}, commonRootAndEnterprise...),
				"em.account_id=actor.account_id",
			),
		},
		"ListVoiceTranscriptEventsForAccount": {
			sql: listVoiceTranscriptEventsForAccount,
			required: append(append([]string{}, commonRootAndEnterprise...),
				"cap.hidden_at IS NULL",
				"public.room_membership_event_floors parent_floor",
				"public.room_membership_event_floors room_floor",
				"cap_ev.payload->>'status'='starting'",
			),
		},
		"GetVoiceStreamState": {
			sql: getVoiceStreamState,
			required: []string{
				"room.deletion_started_at IS NULL",
				"access_room.parent_room_id IS NULL",
				"access_room.deleted_at IS NULL",
				"access_room.deletion_started_at IS NULL",
				"public.room_member_states departed",
				"departed.left_at IS NOT NULL",
				"public.enterprise_memberships em",
				"em.status IN ('suspended', 'offboarded')",
				"em.account_id = caller.account_id",
				"hc.hidden_at IS NOT NULL",
				"public.room_membership_event_floors parent_floor",
			},
		},
		"ListVoiceTranscriptEventsAfterSeq": {
			sql: listVoiceTranscriptEventsAfterSeq,
			required: []string{
				"room.deletion_started_at IS NULL",
				"access_room.parent_room_id IS NULL",
				"access_room.deleted_at IS NULL",
				"access_room.deletion_started_at IS NULL",
				"public.room_member_states departed",
				"departed.left_at IS NOT NULL",
				"public.enterprise_memberships em",
				"em.status IN ('suspended', 'offboarded')",
				"em.account_id = caller.account_id",
				"cap.hidden_at IS NULL",
				"public.room_membership_event_floors parent_floor",
				"public.room_membership_event_floors room_floor",
				"cap_ev.payload ->> 'status' = 'starting'",
			},
		},
		"GetVoiceLiveReplySessionContext": {
			sql: getVoiceLiveReplySessionContext,
			required: append(append([]string{}, commonRootAndEnterprise...),
				"em.account_id=actor.account_id",
			),
		},
		"ListVoiceLiveTodayMessages": {
			sql: listVoiceLiveTodayMessages,
			required: append(append([]string{}, commonRootAndEnterprise...),
				"public.room_membership_event_floors parent_floor",
				"public.room_membership_event_floors room_floor",
				"message.room_seq>coalesce(room_floor.floor_room_seq,0)",
			),
		},
		"SearchVoiceLiveMessagesForAccount": {
			sql: searchVoiceLiveMessagesForAccount,
			required: []string{
				"caller_rejoin_floors AS MATERIALIZED",
				"public.enterprise_memberships em",
				"em.status IN ('suspended', 'offboarded')",
				"parent_room.parent_room_id IS NULL",
				"parent_room.deleted_at IS NULL",
				"parent_room.deletion_started_at IS NULL",
				"pr.parent_room_id IS NULL",
				"r.side_chat_kind <> 'btw'",
				"parent_room.side_chat_kind <> 'btw'",
				"public.room_member_states departure",
				"departure.left_at IS NOT NULL",
				"public.room_membership_event_floors f",
				"capture.hidden_at IS NULL",
				"public.hidden_meetings hm",
				"cap_ev.payload ->> 'status' = 'starting'",
			},
		},
		"ListActiveBtwSideChatIDsByParentRoomAndMember": {
			sql: listActiveBtwSideChatIDsByParentRoomAndMember,
			required: []string{
				"r.side_chat_kind = 'btw'",
				"r.deleted_at IS NULL",
				"r.deletion_started_at IS NULL",
				"r.owner_human_actor_id =",
			},
		},
		"AdvanceRoomParticipationEventFloors": {
			sql: advanceRoomParticipationEventFloors,
			required: []string{
				"INSERT INTO public.room_membership_event_floors",
				"ON CONFLICT (membership_epoch_id, room_id) DO UPDATE",
				"GREATEST(",
			},
		},
	}

	for name, tc := range queries {
		t.Run(name, func(t *testing.T) {
			for _, req := range tc.required {
				if !strings.Contains(tc.sql, req) {
					t.Errorf("%s missing required isolation guard %q", name, req)
				}
			}
		})
	}
}
