package agentsendmessage

import "testing"

func TestHashItemsTracksMessageSourceAndContent(t *testing.T) {
	items := []PresentationItem{{Content: "first", PauseBefore: PresentationPauseNone}, {Content: "second", PauseBefore: PresentationPauseBrief}}
	base := string(hashItems("room_1", "", items))
	if base == string(hashItems("room_1", "message_source", items)) {
		t.Fatal("business source must be part of idempotency")
	}
	items[1].Content = "changed"
	if base == string(hashItems("room_1", "", items)) {
		t.Fatal("message content must change request hash")
	}
}
