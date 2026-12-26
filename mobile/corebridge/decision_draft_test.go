package corebridge

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/oldwinter/linger/mobile/internal/api"
)

func TestMobileDraftRoundTrip(t *testing.T) {
	digest := "sha256:" + strings.Repeat("a", 64)
	var card api.DecisionRequestedMessageCard
	if err := json.Unmarshal([]byte(`{"payload_digest":"`+digest+`"}`), &card); err != nil || card.PayloadDigest != digest {
		t.Fatal("card lost the observed digest")
	}
	payload, err := decodeDecideCardPayload(json.RawMessage(`{"room_id":"r","decision_id":"d","request":{"decision":"approve","expected_version":3,"expected_payload_digest":"` + digest + `","edited_body":"  revised  "}}`))
	if err != nil || payload.Request.ExpectedPayloadDigest != digest || payload.Request.ExpectedVersion != 3 ||
		payload.Request.EditedBody == nil || *payload.Request.EditedBody != "  revised  " {
		t.Fatalf("request lost the version or edit: %v", err)
	}
	raw, err := json.Marshal(api.DecisionRequest{Decision: "deny", ExpectedVersion: 3})
	if err != nil || strings.Contains(string(raw), "edited_body") || strings.Contains(string(raw), "payload_digest") {
		t.Fatal("unexpected optional fields in a legacy request")
	}
}
