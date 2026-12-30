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
			// Both Branch 1 (root rooms) and Branch 2 (child thread expansion)
			// must enforce mr.parent_room_id IS NULL so grandchild threads under
			// a deleting/deleted ancestor cannot bypass ancestor checks.
			_, afterUnion, hasUnion := strings.Cut(sqlText, "UNION ALL")
			if !hasUnion {
				t.Fatalf("%s missing UNION ALL between Branch 1 and Branch 2", name)
			}
			branch2End := strings.Index(afterUnion, ")")
			if branch2End < 0 {
				branch2End = len(afterUnion)
			}
			var branch2 string
			switch {
			case strings.Contains(afterUnion, "\nSELECT\n"):
				branch2, _, _ = strings.Cut(afterUnion, "\nSELECT\n")
			case strings.Contains(afterUnion, "\nSELECT "):
				branch2, _, _ = strings.Cut(afterUnion, "\nSELECT ")
			default:
				branch2 = afterUnion[:branch2End]
			}
			if !strings.Contains(branch2, "mr.parent_room_id IS NULL") {
				t.Errorf("%s Branch 2 missing mr.parent_room_id IS NULL guard:\n%s", name, branch2)
			}
			if strings.Contains(sqlText, "collaboration_membership_room_id") {
				t.Errorf("%s must not call collaboration_membership_room_id per row", name)
			}
		})
	}
}
