package corebridge

import (
	"encoding/json"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/oldwinter/linger/mobile/internal/testutil"
)

// TestRunsRedeliverPostsUnconfirmedInputs pins the Live Run Watch "Resend
// undelivered messages" action: runs.redeliver must POST the TeamHub
// redeliver-unconfirmed-inputs endpoint for the given room and run.
func TestRunsRedeliverPostsUnconfirmedInputs(t *testing.T) {
	t.Parallel()
	srv, err := testutil.NewFakeServer(false)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	defer srv.Close()
	srv.SeedAllFixtures()

	cfg, _ := json.Marshal(StartConfig{
		DataDir:  t.TempDir(),
		CacheDir: t.TempDir(),
	})
	rt, err := StartWithOptions(cfg, newFakeHostBridge(), StartOptions{CoalesceWindow: 5 * time.Millisecond})
	if err != nil {
		t.Fatalf("StartWithOptions: %v", err)
	}
	defer func() { _ = rt.Stop() }()

	loginPayload, _ := json.Marshal(map[string]any{
		"url":              srv.URL,
		"email":            "alex@linger.dev",
		"password":         "linger-pass",
		"allow_plain_http": true,
	})
	loginReq, _ := json.Marshal(ActionRequest{ID: "r_login", Type: "auth.loginDirect", Payload: loginPayload})
	if raw, dErr := rt.Dispatch(loginReq); dErr != nil {
		t.Fatalf("auth.loginDirect: %v (%s)", dErr, string(raw))
	}

	payload, _ := json.Marshal(map[string]any{"room_id": "room_1", "run_id": "run_42"})
	req, _ := json.Marshal(ActionRequest{ID: "r_redeliver", Type: "runs.redeliver", Payload: payload})
	raw, dErr := rt.Dispatch(req)
	if dErr != nil {
		t.Fatalf("runs.redeliver: %v (%s)", dErr, string(raw))
	}
	var resp struct {
		OK   bool `json:"ok"`
		Data struct {
			Redelivered bool `json:"redelivered"`
		} `json:"data"`
	}
	if err := json.Unmarshal(raw, &resp); err != nil {
		t.Fatalf("decode response: %v (%s)", err, string(raw))
	}
	if !resp.OK || !resp.Data.Redelivered {
		t.Fatalf("expected ok redelivered response, got %s", string(raw))
	}
	want := "POST /v0/rooms/room_1/runs/run_42/redeliver-unconfirmed-inputs"
	if !slices.Contains(srv.SnapshotRequestedEndpoints(), want) {
		t.Fatalf("expected %q in requested endpoints, got %v", want, srv.SnapshotRequestedEndpoints())
	}
}

func TestRunsRedeliverRequiresRoomAndRun(t *testing.T) {
	t.Parallel()
	rt, err := Start(nil, nil)
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer func() { _ = rt.Stop() }()

	for _, body := range []string{`{}`, `{"room_id":"room_1"}`, `{"run_id":"run_1"}`, `{"room_id":" ","run_id":"run_1"}`} {
		req := []byte(`{"id":"r1","type":"runs.redeliver","payload":` + body + `}`)
		raw, dErr := rt.Dispatch(req)
		if dErr == nil || !strings.Contains(string(raw), `"code":"INVALID_PAYLOAD"`) {
			t.Fatalf("payload %s: expected INVALID_PAYLOAD, got %s (%v)", body, string(raw), dErr)
		}
	}
}
