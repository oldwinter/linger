package meetingworkspace

import (
	"testing"
	"time"
)

func TestMeetingWorkspaceStateVersionTokens(t *testing.T) {
	t.Parallel()

	ts := time.Date(2026, 12, 29, 5, 0, 0, 123456789, time.UTC)

	// Memo state version tokens.
	emptyTok := MemoStateVersion(Memo{CaptureSessionID: "cap_1", Version: 0})
	if emptyTok != "mmemo1:0:0" {
		t.Fatalf("empty memo token = %q, want mmemo1:0:0", emptyTok)
	}
	if v, parsedTS, ok := ParseMemoStateVersion(emptyTok); !ok || v != 0 || parsedTS != nil {
		t.Fatalf("ParseMemoStateVersion(empty) = (%d, %v, %v)", v, parsedTS, ok)
	}
	v1Tok := MemoStateVersion(Memo{CaptureSessionID: "cap_1", Version: 3, UpdatedAt: &ts})
	if v, parsedTS, ok := ParseMemoStateVersion(v1Tok); !ok || v != 3 || parsedTS == nil || !parsedTS.Equal(ts) {
		t.Fatalf("ParseMemoStateVersion(v3) = (%d, %v, %v)", v, parsedTS, ok)
	}
	for _, bad := range []string{"", "mmemo1:0:123", "mmemo1:-1:0", "mtrans1:1:0", "mmemo1:01:0", "mmemo1:1:abc"} {
		if _, _, ok := ParseMemoStateVersion(bad); ok {
			t.Errorf("expected ParseMemoStateVersion(%q) to fail", bad)
		}
	}

	// Transcript state version tokens.
	t0 := TranscriptStateVersion(TranscriptWorkspace{CaptureSessionID: "cap_1", RevisionVersion: 0})
	if t0 != "mtrans1:0:0" {
		t.Fatalf("empty transcript token = %q", t0)
	}
	t2 := TranscriptStateVersion(TranscriptWorkspace{CaptureSessionID: "cap_1", RevisionVersion: 2, UpdatedAt: &ts})
	if v, parsedTS, ok := ParseTranscriptStateVersion(t2); !ok || v != 2 || parsedTS == nil || !parsedTS.Equal(ts) {
		t.Fatalf("ParseTranscriptStateVersion(v2) = (%d, %v, %v)", v, parsedTS, ok)
	}
	for _, bad := range []string{"", "mtrans1:0:1", "mmemo1:2:0", "mtrans1:-1:0"} {
		if _, _, ok := ParseTranscriptStateVersion(bad); ok {
			t.Errorf("expected ParseTranscriptStateVersion(%q) to fail", bad)
		}
	}

	// Speaker state version tokens.
	absentSpk := SpeakerStateVersion("speaker_0", nil)
	if absentSpk != "mspk1:speaker_0:absent" || !ValidSpeakerStateVersion("speaker_0", absentSpk) {
		t.Fatalf("unexpected absent speaker token: %q", absentSpk)
	}
	boundSpk := SpeakerStateVersion("speaker_0", &SpeakerBinding{
		SpeakerID:   "speaker_0",
		DisplayName: "Alice",
		IsSelf:      true,
		UpdatedAt:   &ts,
	})
	if !ValidSpeakerStateVersion("speaker_0", boundSpk) {
		t.Fatalf("expected valid bound speaker token: %q", boundSpk)
	}
	if ValidSpeakerStateVersion("speaker_1", boundSpk) {
		t.Fatalf("speaker token must not validate for a different speaker_id")
	}
	for _, bad := range []string{"", "mspk1:speaker_0:short", "mspk1:speaker_0:ZZZZZZZZZZZZZZZZ", "mmemo1:0:0"} {
		if ValidSpeakerStateVersion("speaker_0", bad) {
			t.Errorf("expected ValidSpeakerStateVersion(%q) to fail", bad)
		}
	}

	// Hide state version tokens.
	hideTok := HideStateVersion("cap_1", false, 2, 5)
	if hideTok != "mhide1:cap_1:0:2:5" || !ValidHideStateVersion("cap_1", hideTok) {
		t.Fatalf("unexpected hide token: %q", hideTok)
	}
	if ValidHideStateVersion("cap_2", hideTok) {
		t.Fatalf("hide token must not validate for a different capture_id")
	}
	for _, bad := range []string{"", "mhide1:cap_1:2:0:0", "mhide1:cap_1:0:-1:0", "mhide1:cap_1:0:01:0"} {
		if ValidHideStateVersion("cap_1", bad) {
			t.Errorf("expected ValidHideStateVersion(%q) to fail", bad)
		}
	}
}
