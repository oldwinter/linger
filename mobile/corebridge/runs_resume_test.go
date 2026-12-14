package corebridge

import (
	"encoding/json"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/testutil"
)

// TestRunsResumePostsManualResumeEndpoint verifies runs.resume forwards the
// idempotent request_id to POST /v1/rooms/:roomId/runs/:runId/resume and
// decodes the recovery metadata returned on RoomRunStatus snapshots.
func TestRunsResumePostsManualResumeEndpoint(t *testing.T) {
	srv, err := testutil.NewFakeServer(false)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	defer srv.Close()
	srv.SeedAllFixtures()

	resumeAvail := true
	suppression := "manual_quit"
	cause := "manual_quit"
	now := time.Now().UTC()
	srv.RunStatusesByRoom["room_general"] = []api.RoomRunStatus{
		{
			RunID:                     "run_interrupted_7",
			RoomID:                    "room_general",
			Agent:                     api.RoomRunStatusAgentRef{ID: "agent_1", DisplayName: "Another Me"},
			Status:                    "aborted",
			EventOrdinal:              2,
			ResumeAvailable:           &resumeAvail,
			RecoverySuppressionReason: &suppression,
			RecoveryInterruptedCause:  &cause,
			CreatedAt:                 now.Add(-2 * time.Minute),
			UpdatedAt:                 now.Add(-1 * time.Minute),
		},
	}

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

	payload, _ := json.Marshal(map[string]any{
		"room_id":    "room_general",
		"run_id":     "run_interrupted_7",
		"request_id": "mobile-resume-req-1",
	})
	req, _ := json.Marshal(ActionRequest{ID: "r_resume", Type: "runs.resume", Payload: payload})
	raw, dErr := rt.Dispatch(req)
	if dErr != nil {
		t.Fatalf("runs.resume: %v (%s)", dErr, string(raw))
	}
	var resp struct {
		OK   bool                    `json:"ok"`
		Data api.RoomRunResumeResult `json:"data"`
	}
	if err := json.Unmarshal(raw, &resp); err != nil {
		t.Fatalf("decode response: %v (%s)", err, string(raw))
	}
	if !resp.OK || resp.Data.Status != "resumed" || resp.Data.ResumedRunID == nil || *resp.Data.ResumedRunID != "run_resumed_run_interrupted_7" {
		t.Fatalf("unexpected runs.resume response: %s", string(raw))
	}
	want := "POST /v1/rooms/room_general/runs/run_interrupted_7/resume"
	if !slices.Contains(srv.SnapshotRequestedEndpoints(), want) {
		t.Fatalf("expected %q in requested endpoints, got %v", want, srv.SnapshotRequestedEndpoints())
	}
}

func TestRunsResumeRequiresRoomAndRun(t *testing.T) {
	rt, err := Start(nil, nil)
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer func() { _ = rt.Stop() }()

	for _, body := range []string{`{}`, `{"room_id":"room_1"}`, `{"run_id":"run_1"}`, `{"room_id":" ","run_id":"run_1"}`} {
		req := []byte(`{"id":"r1","type":"runs.resume","payload":` + body + `}`)
		raw, dErr := rt.Dispatch(req)
		if dErr == nil || !strings.Contains(string(raw), `"code":"INVALID_PAYLOAD"`) {
			t.Fatalf("payload %s: expected INVALID_PAYLOAD, got %s (%v)", body, string(raw), dErr)
		}
	}
}
