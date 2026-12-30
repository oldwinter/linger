package store

import (
	"strings"
	"testing"
)

func TestDepartedMemberAndDeletingRoomGuards3194(t *testing.T) {
	t.Parallel()

	group1 := map[string]string{
		"AuthorizeMeetingWorkspaceCapture":  authorizeMeetingWorkspaceCapture,
		"ForceMarkCaptureQuickNotesPending": forceMarkCaptureQuickNotesPending,
		"HideMeeting":                       hideMeeting,
	}
	for name, sqlText := range group1 {
		t.Run("group1/"+name, func(t *testing.T) {
			for _, required := range []string{
				"room.deleted_at IS NULL",
				"room.deletion_started_at IS NULL",
				"access_room.deleted_at IS NULL",
				"access_room.deletion_started_at IS NULL",
				"departed.room_id = membership.room_id",
				"departed.participation_epoch_id = membership.membership_epoch_id",
				"departed.left_at IS NOT NULL",
			} {
				if !strings.Contains(sqlText, required) {
					t.Errorf("%s missing required guard %q", name, required)
				}
			}
			for _, forbidden := range []string{
				"departed.room_id = capture.room_id",
				"collaboration_membership_room_id",
			} {
				if strings.Contains(sqlText, forbidden) {
					t.Errorf("%s contains forbidden pattern %q", name, forbidden)
				}
			}
		})
	}

	group2 := map[string]string{
		"ListPulseFinalizedMeetingsWithNotesInRange":   listPulseFinalizedMeetingsWithNotesInRange,
		"ListRecentHumanConversationMessagesForPulse":  listRecentHumanConversationMessagesForPulse,
		"ListRecentOwnerRoutineRunsForPulse":           listRecentOwnerRoutineRunsForPulse,
		"ListRecentBidirectionalConversationsForPulse": listRecentBidirectionalConversationsForPulse,
		"ListOwnerFinalizedMeetingsInRange":            listOwnerFinalizedMeetingsInRange,
		"ListOwnerActivityDatesSince":                  listOwnerActivityDatesSince,
	}
	for name, sqlText := range group2 {
		t.Run("group2/"+name, func(t *testing.T) {
			for _, required := range []string{
				"member_rooms AS MATERIALIZED",
				"room.deleted_at IS NULL",
				"room.deletion_started_at IS NULL",
				"thread.deleted_at IS NULL",
				"thread.deletion_started_at IS NULL",
				"departed.room_id = membership.room_id",
				"departed.participation_epoch_id = membership.membership_epoch_id",
				"departed.left_at IS NOT NULL",
			} {
				if !strings.Contains(sqlText, required) {
					t.Errorf("%s missing required guard %q", name, required)
				}
			}
			if strings.Contains(sqlText, "collaboration_membership_room_id") {
				t.Errorf("%s must not call collaboration_membership_room_id per row", name)
			}
		})
	}
}
