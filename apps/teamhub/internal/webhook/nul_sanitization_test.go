package webhook

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"testing"
)

func TestInboundWebhookNULSanitizationAndTargetValidation1409(t *testing.T) {
	t.Parallel()

	rawBody := []byte(`{"action":"opened\u0000evil","key\u0000bad":"val\u0000bad","nested":{"items":["a\u0000b"]},"pull_request":{"number":7,"title":"Fix\u0000bug","body":"hello\u0000world"},"repository":{"full_name":"org/repo\u0000x"}}`)
	doc, err := decodeWebhookObject(rawBody)
	if err != nil {
		t.Fatalf("decodeWebhookObject failed: %v", err)
	}
	encoded, err := json.Marshal(doc)
	if err != nil {
		t.Fatalf("marshal sanitized doc: %v", err)
	}
	if strings.Contains(string(encoded), `\u0000`) || strings.ContainsRune(string(encoded), 0) {
		t.Fatalf("sanitized doc still contains NUL byte: %s", string(encoded))
	}

	ep := Endpoint{
		ID:           "wh_test",
		TenantID:     "tenant_1",
		OwnerActorID: "human_1",
		Name:         "CI Hook",
		Adapter:      AdapterGitHub,
	}
	headers := http.Header{
		"X-GitHub-Event":    []string{"pull_request\x00x"},
		"X-GitHub-Delivery": []string{"deliv\x00123"},
	}
	summary := ApplyPick(doc, nil)
	parsed, err := buildEvent(ep, headers, rawBody, doc, summary, "whd_1")
	if err != nil {
		t.Fatalf("buildEvent failed: %v", err)
	}
	for label, val := range map[string]string{
		"EventType":      parsed.EventType,
		"SubjectKey":     parsed.SubjectKey,
		"DedupeKey":      parsed.DedupeKey,
		"Event.Source":   parsed.Event.Source,
		"Event.Summary":  parsed.Event.Summary,
		"Event.External": parsed.Event.ExternalID,
		"Event.Kind":     parsed.Event.Kind,
		"Event.State":    parsed.Event.State,
	} {
		if strings.ContainsRune(val, 0) {
			t.Fatalf("%s still contains NUL byte: %q", label, val)
		}
	}

	roomNUL := "room\x00evil"
	agentNUL := "agent\x00evil"
	auth := Authority{TenantID: "tenant_1", OwnerActorID: "human_1"}
	if _, _, err := validateTargets(context.Background(), nil, auth, &roomNUL, nil); !errors.Is(err, ErrInvalid) {
		t.Fatalf("validateTargets(nul room) err = %v, want ErrInvalid", err)
	}
	if _, _, err := validateTargets(context.Background(), nil, auth, nil, &agentNUL); !errors.Is(err, ErrInvalid) {
		t.Fatalf("validateTargets(nul agent) err = %v, want ErrInvalid", err)
	}
}
