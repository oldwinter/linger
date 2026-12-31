package store

import (
	"strings"
	"testing"
)

func TestSecurity3428Slice2CaptureDocumentIsolationSQLGuards(t *testing.T) {
	t.Parallel()

	queries := map[string]string{
		"ResolveHumanDocumentAccessV2Strict": resolveHumanDocumentAccessV2Strict,
		"GetEffectiveDocumentForHuman":       getEffectiveDocumentForHuman,
		"GetEffectiveDocumentsForHuman":      getEffectiveDocumentsForHuman,
		"ListRoomDocumentIDsForHuman":        listRoomDocumentIDsForHuman,
	}

	for name, sqlText := range queries {
		t.Run(name, func(t *testing.T) {
			for _, required := range []string{
				"public.capture_sessions",
				"transcript_document_id",
				"source_audio_document_id",
				"hidden_at IS NULL",
				"room.deleted_at IS NULL",
				"room.deletion_started_at IS NULL",
				"access_room.parent_room_id IS NULL",
				"access_room.deleted_at IS NULL",
				"access_room.deletion_started_at IS NULL",
				"room_membership_event_floors",
				"room_member_states",
				"capture.session.changed",
				"cap_ev.payload ->> 'status' = 'starting'",
				"blocked_capture_docs",
				"enterprise_memberships",
			} {
				if !strings.Contains(sqlText, required) {
					t.Errorf("%s missing required capture-isolation guard %q", name, required)
				}
			}
		})
	}
}
