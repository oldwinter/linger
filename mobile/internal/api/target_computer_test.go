package api

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestCreateMessageRequestTargetComputerJSONOmitEmptyAndExplicit(t *testing.T) {
	unset := CreateMessageRequest{
		RawMessage: "hello",
		Segments:   []MessageSegment{{Type: "text", Content: "hello"}},
	}
	rawUnset, err := json.Marshal(unset)
	if err != nil {
		t.Fatalf("marshal unset: %v", err)
	}
	if strings.Contains(string(rawUnset), "target_computer_id") {
		t.Fatalf("expected target_computer_id omitted when unset, got %s", string(rawUnset))
	}

	pinned := CreateMessageRequest{
		RawMessage:       "run locally",
		Segments:         []MessageSegment{{Type: "text", Content: "run locally"}},
		TargetComputerID: "comp_macbook_a",
	}
	rawPinned, err := json.Marshal(pinned)
	if err != nil {
		t.Fatalf("marshal pinned: %v", err)
	}
	var decoded map[string]any
	if err := json.Unmarshal(rawPinned, &decoded); err != nil {
		t.Fatalf("unmarshal pinned: %v", err)
	}
	if decoded["target_computer_id"] != "comp_macbook_a" {
		t.Fatalf("target_computer_id=%v, want comp_macbook_a", decoded["target_computer_id"])
	}

	var msg Message
	if err := json.Unmarshal([]byte(`{"id":"msg_1","tenant_id":"ten_1","room_id":"room_1","raw_message":"hi","target_computer_id":"comp_macbook_a"}`), &msg); err != nil {
		t.Fatalf("unmarshal message: %v", err)
	}
	if msg.TargetComputerID != "comp_macbook_a" {
		t.Fatalf("Message.TargetComputerID=%q, want comp_macbook_a", msg.TargetComputerID)
	}
}

func TestClassifyTargetComputerError(t *testing.T) {
	cases := []struct {
		name     string
		err      error
		wantCode string
		wantOK   bool
	}{
		{
			name:     "offline 409",
			err:      &APIError{StatusCode: 409, Code: "TARGET_COMPUTER_OFFLINE", Message: "offline"},
			wantCode: ErrCodeTargetComputerOffline,
			wantOK:   true,
		},
		{
			name:     "unavailable 403",
			err:      &APIError{StatusCode: 403, Code: "TARGET_COMPUTER_UNAVAILABLE", Message: "unavailable"},
			wantCode: ErrCodeTargetComputerUnavailable,
			wantOK:   true,
		},
		{
			name:     "mismatch 409",
			err:      &APIError{StatusCode: 409, Code: "TARGET_COMPUTER_MISMATCH", Message: "mismatch"},
			wantCode: ErrCodeTargetComputerMismatch,
			wantOK:   true,
		},
		{
			name:     "wrapped lowercase alias",
			err:      fmt.Errorf("send: %w", &APIError{StatusCode: 403, Code: "computer_revoked"}),
			wantCode: ErrCodeTargetComputerUnavailable,
			wantOK:   true,
		},
		{
			name:     "transient 503 is not target computer error",
			err:      &APIError{StatusCode: 503, Code: "SERVICE_UNAVAILABLE", Message: "retry"},
			wantCode: "",
			wantOK:   false,
		},
		{
			name:     "plain network error is not target computer error",
			err:      errors.New("dial tcp: connection refused"),
			wantCode: "",
			wantOK:   false,
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got, ok := ClassifyTargetComputerError(tc.err)
			if ok != tc.wantOK || got != tc.wantCode {
				t.Fatalf("ClassifyTargetComputerError() = (%q, %v), want (%q, %v)", got, ok, tc.wantCode, tc.wantOK)
			}
			if IsTargetComputerError(tc.err) != tc.wantOK {
				t.Fatalf("IsTargetComputerError() = %v, want %v", IsTargetComputerError(tc.err), tc.wantOK)
			}
		})
	}
}

func TestTargetComputerDisambiguationAndAvailability(t *testing.T) {
	computers := []LocalComputer{
		{ComputerID: "comp_1111_shared01", DisplayName: "MacBook Pro", Status: "online", UpgradeRequired: false},
		{ComputerID: "comp_2222_shared01", DisplayName: "  macbook pro ", Status: "offline", UpgradeRequired: false},
		{ComputerID: "comp_3333_unique99", DisplayName: "Studio Mini", Status: "online", UpgradeRequired: true},
	}

	if !IsLocalComputerAvailable(computers[0]) {
		t.Fatal("expected online non-upgrade computer to be available")
	}
	if IsLocalComputerAvailable(computers[1]) {
		t.Fatal("expected offline computer to be unavailable")
	}
	if IsLocalComputerAvailable(computers[2]) {
		t.Fatal("expected upgrade_required computer to be unavailable")
	}

	// Colliding 8-char suffix "shared01" must expand until unique ("1_shared01" vs "2_shared01").
	shortA := ShortComputerID(computers[0].ComputerID, computers)
	shortB := ShortComputerID(computers[1].ComputerID, computers)
	if shortA == shortB {
		t.Fatalf("expected colliding suffixes to expand uniquely, got %q == %q", shortA, shortB)
	}
	if shortA != "1_shared01" || shortB != "2_shared01" {
		t.Fatalf("unexpected expanded short IDs: %q, %q", shortA, shortB)
	}

	if !HasDuplicateComputerDisplayName(computers[0], computers) || !HasDuplicateComputerDisplayName(computers[1], computers) {
		t.Fatal("expected case-insensitive trimmed duplicate display names to be detected")
	}
	if HasDuplicateComputerDisplayName(computers[2], computers) {
		t.Fatal("expected unique display name Studio Mini not to be flagged duplicate")
	}

	labelA := DisambiguatedComputerLabel(computers[0], computers)
	if labelA != "MacBook Pro \u00b7 1_shared01" {
		t.Fatalf("DisambiguatedComputerLabel(A) = %q", labelA)
	}
	labelUnique := DisambiguatedComputerLabel(computers[2], computers)
	if labelUnique != "Studio Mini" {
		t.Fatalf("DisambiguatedComputerLabel(unique) = %q", labelUnique)
	}
	msgLabel := MessageComputerLabel(computers[0].ComputerID, computers[0].DisplayName, "Computer", computers)
	if msgLabel != "MacBook Pro \u00b7 1_shared01" {
		t.Fatalf("MessageComputerLabel = %q", msgLabel)
	}
	fallbackLabel := MessageComputerLabel("comp_missing", "", "Computer", computers)
	if fallbackLabel != "Computer \u00b7 comp_missing" {
		t.Fatalf("fallback MessageComputerLabel = %q", fallbackLabel)
	}
}

func TestListLocalComputersDecodesDuplicateNames(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet || r.URL.Path != "/v0/tenants/ten_1/local-computers" {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"items":[
			{"computer_id":"comp_mac_alpha01","display_name":"MacBook Pro","status":"online","upgrade_required":false,"runtimes":[],"workspace_grants":[]},
			{"computer_id":"comp_mac_bravo02","display_name":"MacBook Pro","status":"offline","upgrade_required":false,"runtimes":[],"workspace_grants":[]}
		]}`))
	}))
	defer srv.Close()

	cl, err := NewClient(ClientConfig{
		BaseURL:        srv.URL,
		Mode:           AuthModeCompanion,
		Token:          "tok_test",
		AllowPlainHTTP: true,
	})
	if err != nil {
		t.Fatalf("NewClient: %v", err)
	}
	items, err := cl.ListLocalComputers(context.Background(), "ten_1")
	if err != nil {
		t.Fatalf("ListLocalComputers: %v", err)
	}
	if len(items) != 2 || items[0].ComputerID != "comp_mac_alpha01" || items[1].Status != "offline" {
		t.Fatalf("unexpected items: %+v", items)
	}
}
