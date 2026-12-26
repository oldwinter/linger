package corebridge

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/http/httputil"
	"net/url"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/testutil"
)

func TestRunsCancelForwardsRequestIDAndSurfacesUnconfirmedAndConfirmedStates(t *testing.T) {
	t.Parallel()
	srv, err := testutil.NewFakeServer(false)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	defer srv.Close()
	srv.SeedAllFixtures()

	var mode atomic.Int32 // 0 = 503, 1 = cancel_requested, 2 = canceled
	var mu sync.Mutex
	var seenReqIDs []string

	targetURL, err := url.Parse(srv.URL)
	if err != nil {
		t.Fatalf("url.Parse: %v", err)
	}
	rp := httputil.NewSingleHostReverseProxy(targetURL)
	proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodPost && r.URL.Path == "/v0/rooms/room_general/runs/run_live_1/cancel" {
			var body struct {
				RequestID string `json:"request_id"`
			}
			_ = json.NewDecoder(r.Body).Decode(&body)
			mu.Lock()
			seenReqIDs = append(seenReqIDs, body.RequestID)
			mu.Unlock()

			w.Header().Set("Content-Type", "application/json")
			switch mode.Load() {
			case 0:
				w.WriteHeader(http.StatusServiceUnavailable)
				_, _ = w.Write([]byte(`{"error":{"code":"RUN_CANCEL_UNCONFIRMED","message":"Cancellation not confirmed"}}`))
			case 1:
				_, _ = w.Write([]byte(`{"run_id":"run_live_1","status":"cancel_requested"}`))
			case 2:
				_, _ = w.Write([]byte(`{"run_id":"run_live_1","status":"canceled"}`))
			}
			return
		}
		rp.ServeHTTP(w, r)
	}))
	defer proxy.Close()

	now := time.Now().UTC()
	srv.RunStatusesByRoom["room_general"] = []api.RoomRunStatus{
		{
			RunID:     "run_live_1",
			RoomID:    "room_general",
			Agent:     api.RoomRunStatusAgentRef{ID: "act_bot", DisplayName: "Scout"},
			Status:    "active",
			CreatedAt: now,
			UpdatedAt: now,
		},
	}

	cfg, _ := json.Marshal(StartConfig{DataDir: t.TempDir(), CacheDir: t.TempDir()})
	rt, err := StartWithOptions(cfg, newFakeHostBridge(), StartOptions{CoalesceWindow: 5 * time.Millisecond})
	if err != nil {
		t.Fatalf("StartWithOptions: %v", err)
	}
	defer func() { _ = rt.Stop() }()

	loginPayload, _ := json.Marshal(map[string]any{
		"url":              proxy.URL,
		"email":            "alex@linger.dev",
		"password":         "linger-pass",
		"allow_plain_http": true,
	})
	loginReq, _ := json.Marshal(ActionRequest{ID: "r_login", Type: "auth.loginDirect", Payload: loginPayload})
	if raw, dErr := rt.Dispatch(loginReq); dErr != nil {
		t.Fatalf("auth.loginDirect: %v (%s)", dErr, string(raw))
	}

	dispatchCancel := func(id, reqID string) ([]byte, error) {
		payload, _ := json.Marshal(map[string]any{
			"room_id":    "room_general",
			"run_id":     "run_live_1",
			"request_id": reqID,
		})
		req, _ := json.Marshal(ActionRequest{ID: id, Type: "runs.cancel", Payload: payload})
		return rt.Dispatch(req)
	}

	// 1. 503 returns ok=false with structured delivery_failed receipt and does NOT flip run to aborted.
	mode.Store(0)
	raw, dErr := dispatchCancel("c_503", "stop-req-42")
	if dErr == nil {
		t.Fatalf("expected error on 503, got %s", string(raw))
	}
	var errResp struct {
		OK   bool `json:"ok"`
		Data struct {
			RoomID            string `json:"room_id"`
			RunID             string `json:"run_id"`
			RequestID         string `json:"request_id"`
			Status            string `json:"status"`
			ConfirmedTerminal bool   `json:"confirmed_terminal"`
		} `json:"data"`
	}
	if err := json.Unmarshal(raw, &errResp); err != nil {
		t.Fatalf("unmarshal 503 response: %v (%s)", err, string(raw))
	}
	if errResp.OK || errResp.Data.Status != "delivery_failed" || errResp.Data.RequestID != "stop-req-42" || errResp.Data.ConfirmedTerminal {
		t.Fatalf("unexpected 503 response payload: %s", string(raw))
	}
	if runs := rt.Store().RoomRunStatuses("room_general"); len(runs) != 1 || runs[0].Status != "active" {
		t.Fatalf("503 cancel must leave run active, got %+v", runs)
	}

	// 2. cancel_requested returns ok=true, cancel_requested=true, confirmed_terminal=false, run stays active.
	mode.Store(1)
	raw, dErr = dispatchCancel("c_req", "stop-req-42")
	if dErr != nil {
		t.Fatalf("cancel_requested dispatch failed: %v (%s)", dErr, string(raw))
	}
	var okResp struct {
		OK   bool `json:"ok"`
		Data struct {
			Status            string `json:"status"`
			RequestID         string `json:"request_id"`
			CancelRequested   bool   `json:"cancel_requested"`
			Canceled          bool   `json:"canceled"`
			ConfirmedTerminal bool   `json:"confirmed_terminal"`
		} `json:"data"`
	}
	if err := json.Unmarshal(raw, &okResp); err != nil {
		t.Fatalf("unmarshal cancel_requested response: %v (%s)", err, string(raw))
	}
	if !okResp.OK || okResp.Data.Status != "cancel_requested" || !okResp.Data.CancelRequested || okResp.Data.ConfirmedTerminal || okResp.Data.RequestID != "stop-req-42" {
		t.Fatalf("unexpected cancel_requested payload: %s", string(raw))
	}
	if runs := rt.Store().RoomRunStatuses("room_general"); len(runs) != 1 || runs[0].Status != "active" {
		t.Fatalf("cancel_requested must leave run active in store, got %+v", runs)
	}

	// 3. Confirmed canceled returns confirmed_terminal=true and transitions run.
	mode.Store(2)
	raw, dErr = dispatchCancel("c_done", "stop-req-42")
	if dErr != nil {
		t.Fatalf("canceled dispatch failed: %v (%s)", dErr, string(raw))
	}
	if err := json.Unmarshal(raw, &okResp); err != nil {
		t.Fatalf("unmarshal canceled response: %v (%s)", err, string(raw))
	}
	if !okResp.OK || okResp.Data.Status != "canceled" || !okResp.Data.ConfirmedTerminal || !okResp.Data.Canceled {
		t.Fatalf("unexpected canceled payload: %s", string(raw))
	}
	if runs := rt.Store().RoomRunStatuses("room_general"); len(runs) != 1 || runs[0].Status != "aborted" {
		t.Fatalf("server-confirmed canceled should mark run aborted, got %+v", runs)
	}

	mu.Lock()
	defer mu.Unlock()
	if len(seenReqIDs) != 3 || seenReqIDs[0] != "stop-req-42" || seenReqIDs[1] != "stop-req-42" || seenReqIDs[2] != "stop-req-42" {
		t.Fatalf("expected idempotent request_id stop-req-42 on all 3 calls, got %v", seenReqIDs)
	}
}

func TestRunsCancelRequiresRoomAndRun(t *testing.T) {
	t.Parallel()
	rt, err := Start(nil, nil)
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer func() { _ = rt.Stop() }()

	for _, body := range []string{`{}`, `{"room_id":"r1"}`, `{"run_id":"run1"}`, `{"room_id":" ","run_id":"run1"}`} {
		req := []byte(`{"id":"c1","type":"runs.cancel","payload":` + body + `}`)
		raw, dErr := rt.Dispatch(req)
		if dErr == nil || !strings.Contains(string(raw), `"code":"INVALID_PAYLOAD"`) {
			t.Fatalf("payload %s: expected INVALID_PAYLOAD, got %s (%v)", body, string(raw), dErr)
		}
	}
}
