package api

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
)

func TestCancelRoomRunWithRequestIDForwardsIdempotentKeyAndDecodesStatus(t *testing.T) {
	var mu sync.Mutex
	var receivedReqIDs []string
	var nextStatus string = "cancel_requested"
	var failWith503 bool

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.URL.Path != "/v0/rooms/room_1/runs/run_7/cancel" {
			http.NotFound(w, r)
			return
		}
		var body struct {
			RequestID string `json:"request_id"`
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			http.Error(w, "bad body", http.StatusBadRequest)
			return
		}
		mu.Lock()
		receivedReqIDs = append(receivedReqIDs, body.RequestID)
		status := nextStatus
		shouldFail := failWith503
		mu.Unlock()

		w.Header().Set("Content-Type", "application/json")
		if shouldFail {
			w.WriteHeader(http.StatusServiceUnavailable)
			_, _ = w.Write([]byte(`{"error":{"code":"RUN_CANCEL_UNCONFIRMED","message":"Cancellation is not confirmed"}}`))
			return
		}
		_ = json.NewEncoder(w).Encode(RoomRunCancelResult{
			RunID:        "run_7",
			Status:       status,
			AgentActorID: "act_bot",
			MessageIDs:   []string{"msg_1"},
		})
	}))
	defer srv.Close()

	client, err := NewClient(ClientConfig{
		BaseURL:        srv.URL,
		Mode:           AuthModeCompanion,
		Token:          "lmc_test_tok",
		AllowPlainHTTP: true,
	})
	if err != nil {
		t.Fatalf("NewClient: %v", err)
	}
	ctx := context.Background()

	// 1. 503 failure returns real HTTP error.
	mu.Lock()
	failWith503 = true
	mu.Unlock()
	if _, err := client.CancelRoomRunWithRequestID(ctx, "room_1", "run_7", "req-stop-1"); err == nil {
		t.Fatalf("expected error on HTTP 503, got nil")
	} else {
		var apiErr *APIError
		if !errors.As(err, &apiErr) || apiErr.StatusCode != http.StatusServiceUnavailable {
			t.Fatalf("expected 503 APIError, got %T %v", err, err)
		}
	}

	// 2. Retry with identical request_id receives cancel_requested.
	mu.Lock()
	failWith503 = false
	nextStatus = "cancel_requested"
	mu.Unlock()
	res, err := client.CancelRoomRunWithRequestID(ctx, "room_1", "run_7", "req-stop-1")
	if err != nil {
		t.Fatalf("retry CancelRoomRunWithRequestID: %v", err)
	}
	if res.Status != "cancel_requested" || res.RunID != "run_7" {
		t.Fatalf("unexpected cancel_requested result: %+v", res)
	}

	// 3. Confirmed terminal status is preserved faithfully.
	mu.Lock()
	nextStatus = "canceled"
	mu.Unlock()
	res, err = client.CancelRoomRunWithRequestID(ctx, "room_1", "run_7", "req-stop-1")
	if err != nil {
		t.Fatalf("confirmed CancelRoomRunWithRequestID: %v", err)
	}
	if res.Status != "canceled" {
		t.Fatalf("expected status canceled, got %q", res.Status)
	}

	mu.Lock()
	defer mu.Unlock()
	if len(receivedReqIDs) != 3 {
		t.Fatalf("expected 3 requests, got %d (%v)", len(receivedReqIDs), receivedReqIDs)
	}
	for i, got := range receivedReqIDs {
		if got != "req-stop-1" {
			t.Fatalf("request %d had request_id %q, want req-stop-1", i, got)
		}
	}
}

func TestCancelRoomRunWithRequestIDRejectsMismatchedRunIDAndAllowsOmittedRunID(t *testing.T) {
	var body string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(body))
	}))
	defer srv.Close()

	client, err := NewClient(ClientConfig{
		BaseURL:        srv.URL,
		Mode:           AuthModeCompanion,
		Token:          "lmc_test_tok",
		AllowPlainHTTP: true,
	})
	if err != nil {
		t.Fatalf("NewClient: %v", err)
	}
	ctx := context.Background()

	// Mismatched non-empty run_id must fail closed.
	body = `{"run_id":"run_other","status":"canceled"}`
	if _, err := client.CancelRoomRunWithRequestID(ctx, "room_1", "run_7", "req-mismatch"); err == nil {
		t.Fatalf("expected error on mismatched run_id, got nil")
	}

	// Legacy server omitting run_id stays compatible and fills requested run_id.
	body = `{"status":"cancel_requested"}`
	res, err := client.CancelRoomRunWithRequestID(ctx, "room_1", "run_7", "req-legacy")
	if err != nil {
		t.Fatalf("expected omitted run_id to succeed, got %v", err)
	}
	if res.RunID != "run_7" || res.Status != "cancel_requested" {
		t.Fatalf("unexpected legacy receipt: %+v", res)
	}
}
