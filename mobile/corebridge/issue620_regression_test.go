package corebridge

import (
	"encoding/json"
	"testing"
	"time"

	"github.com/oldwinter/linger/mobile/internal/testutil"
)

// TestPairProbePinReturnsNativeContract guards the pair.probePin envelope the
// Android/iOS pairing sheets consume: it must expose the observed TLS
// fingerprint and the desktop-visible short code before pairing, with stable
// snake_case keys (issue #620 item 3: PIN pairing never verified the host).
func TestPairProbePinReturnsNativeContract(t *testing.T) {
	t.Parallel()
	srv, err := testutil.NewFakeServer(true)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	defer srv.Close()

	cfg, _ := json.Marshal(StartConfig{
		DataDir:  t.TempDir(),
		CacheDir: t.TempDir(),
	})
	rt, err := StartWithOptions(cfg, newFakeHostBridge(), StartOptions{CoalesceWindow: 5 * time.Millisecond})
	if err != nil {
		t.Fatalf("StartWithOptions: %v", err)
	}
	defer func() { _ = rt.Stop() }()

	payload, _ := json.Marshal(map[string]any{
		"base_url":         srv.URL,
		"allow_plain_http": false,
	})
	req, _ := json.Marshal(ActionRequest{ID: "p1", Type: "pair.probePin", Payload: payload})
	raw, err := rt.Dispatch(req)
	if err != nil {
		t.Fatalf("pair.probePin: %v (%s)", err, string(raw))
	}

	var env struct {
		OK   bool           `json:"ok"`
		Data map[string]any `json:"data"`
	}
	if err := json.Unmarshal(raw, &env); err != nil {
		t.Fatalf("decode envelope: %v (%s)", err, string(raw))
	}
	if !env.OK {
		t.Fatalf("pair.probePin failed: %s", string(raw))
	}

	for _, key := range []string{
		"host_id",
		"host_name",
		"pairing_open",
		"tls",
		"tls_fingerprint",
		"observed_fingerprint",
		"short_code",
		"rtt_ms",
	} {
		if _, ok := env.Data[key]; !ok {
			t.Fatalf("pair.probePin payload missing %q: %s", key, string(raw))
		}
	}
	if got := env.Data["host_id"]; got != srv.HostID {
		t.Fatalf("host_id = %v, want %q", got, srv.HostID)
	}
	if got := env.Data["short_code"]; got != srv.ShortCode {
		t.Fatalf("short_code = %v, want %q", got, srv.ShortCode)
	}
	if got, _ := env.Data["observed_fingerprint"].(string); got == "" {
		t.Fatalf("observed_fingerprint must be non-empty so users can verify TOFU: %s", string(raw))
	}
	if got, _ := env.Data["tls"].(bool); !got {
		t.Fatalf("tls must be true for a TLS fake server: %s", string(raw))
	}
	// Exported Go field names must never leak into the native contract.
	for _, forbidden := range []string{"ObservedFingerprint", "ShortCode", "RTT"} {
		if _, ok := env.Data[forbidden]; ok {
			t.Fatalf("payload leaked Go field name %q: %s", forbidden, string(raw))
		}
	}
}

// TestDemoDecideCardAcceptsVerbAndLegacyOutcomes pins the TeamHub verb contract
// (issue #620 item 1): the backend only accepts "approve"/"deny", while the
// demo runtime historically echoed the raw argument as the outcome.
func TestDemoDecideCardAcceptsVerbAndLegacyOutcomes(t *testing.T) {
	t.Parallel()
	cfg, _ := json.Marshal(StartConfig{
		DataDir:  t.TempDir(),
		CacheDir: t.TempDir(),
		DemoMode: true,
	})
	rt, err := StartWithOptions(cfg, newFakeHostBridge(), StartOptions{CoalesceWindow: 5 * time.Millisecond})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer func() { _ = rt.Stop() }()

	for _, tc := range []struct {
		decision string
		want     string
	}{
		{"approve", "approved"},
		{"deny", "denied"},
		{"approved", "approved"},
		{"denied", "denied"},
	} {
		payload, _ := json.Marshal(map[string]any{
			"room_id":     "room_acme",
			"decision_id": "dec_tests",
			"decision":    tc.decision,
		})
		req, _ := json.Marshal(ActionRequest{ID: "d_" + tc.decision, Type: "rooms.decideCard", Payload: payload})
		raw, err := rt.Dispatch(req)
		if err != nil {
			t.Fatalf("rooms.decideCard(%q): %v (%s)", tc.decision, err, string(raw))
		}
		var env struct {
			OK   bool `json:"ok"`
			Data struct {
				Message struct {
					Card struct {
						Outcome string `json:"outcome"`
					} `json:"card"`
				} `json:"message"`
			} `json:"data"`
		}
		if err := json.Unmarshal(raw, &env); err != nil {
			t.Fatalf("decode rooms.decideCard(%q): %v (%s)", tc.decision, err, string(raw))
		}
		if got := env.Data.Message.Card.Outcome; got != tc.want {
			t.Fatalf("decision %q produced outcome %q, want %q", tc.decision, got, tc.want)
		}
	}
}

// TestWorkTransitionRoutineToggleAndPocketNoteSync pins the real-host Work tab
// write actions (issue #620 item 4): toggling work items, routines, and adding
// pocket notes must dispatch through CoreBridge to TeamHub instead of mutating
// local memory only.
func TestWorkTransitionRoutineToggleAndPocketNoteSync(t *testing.T) {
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
	loginReq, _ := json.Marshal(ActionRequest{ID: "w_login", Type: "auth.loginDirect", Payload: loginPayload})
	if raw, dErr := rt.Dispatch(loginReq); dErr != nil {
		t.Fatalf("auth.loginDirect: %v (%s)", dErr, string(raw))
	}

	snap := rt.Store().Snapshot()
	if len(snap.WorkItems) == 0 || len(snap.Routines) == 0 {
		t.Fatalf("expected seeded work items and routines, got wi=%d routines=%d", len(snap.WorkItems), len(snap.Routines))
	}
	wi := snap.WorkItems[0]
	routine := snap.Routines[0]

	// 1. Transition a work item to "done".
	wiPayload, _ := json.Marshal(map[string]any{
		"work_item_id": wi.ID,
		"state":        "done",
	})
	wiReq, _ := json.Marshal(ActionRequest{ID: "w_item", Type: "work.transitionItem", Payload: wiPayload})
	if raw, dErr := rt.Dispatch(wiReq); dErr != nil {
		t.Fatalf("work.transitionItem: %v (%s)", dErr, string(raw))
	}
	afterWI := rt.Store().Snapshot()
	foundDone := false
	for _, item := range afterWI.WorkItems {
		if item.ID == wi.ID && item.State == "done" {
			foundDone = true
			break
		}
	}
	if !foundDone {
		t.Fatalf("expected work item %s transitioned to done in snapshot, got %+v", wi.ID, afterWI.WorkItems)
	}

	// 2. Toggle a routine's enabled state.
	wantEnabled := !routine.Enabled
	rtPayload, _ := json.Marshal(map[string]any{
		"routine_id": routine.ID,
		"enabled":    wantEnabled,
	})
	rtReq, _ := json.Marshal(ActionRequest{ID: "w_routine", Type: "work.toggleRoutine", Payload: rtPayload})
	if raw, dErr := rt.Dispatch(rtReq); dErr != nil {
		t.Fatalf("work.toggleRoutine: %v (%s)", dErr, string(raw))
	}
	afterRT := rt.Store().Snapshot()
	foundRoutine := false
	for _, item := range afterRT.Routines {
		if item.ID == routine.ID && item.Enabled == wantEnabled {
			foundRoutine = true
			break
		}
	}
	if !foundRoutine {
		t.Fatalf("expected routine %s enabled=%v in snapshot, got %+v", routine.ID, wantEnabled, afterRT.Routines)
	}

	// 3. Append a pocket note to today's record.
	notePayload, _ := json.Marshal(map[string]any{"text": "Verify Wave-44A Android contract"})
	noteReq, _ := json.Marshal(ActionRequest{ID: "w_note", Type: "work.addPocketNote", Payload: notePayload})
	if raw, dErr := rt.Dispatch(noteReq); dErr != nil {
		t.Fatalf("work.addPocketNote: %v (%s)", dErr, string(raw))
	}
	afterNote := rt.Store().Snapshot()
	foundNote := false
	for _, n := range afterNote.PocketNotes {
		if n.Body != "" && (n.Body == "Verify Wave-44A Android contract" || len(n.Body) > len("Verify Wave-44A Android contract")) {
			foundNote = true
			break
		}
	}
	if !foundNote {
		t.Fatalf("expected appended pocket note in snapshot, got %+v", afterNote.PocketNotes)
	}
}
