package corebridge

import (
	"encoding/json"
	"os"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/testutil"
)

func startConnectedDecisionRuntime(t *testing.T) (*Runtime, *testutil.FakeServer) {
	t.Helper()
	srv, err := testutil.NewFakeServer(false)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	t.Cleanup(srv.Close)
	srv.SeedAllFixtures()

	cfg, _ := json.Marshal(StartConfig{
		DataDir:  t.TempDir(),
		CacheDir: t.TempDir(),
	})
	rt, err := StartWithOptions(cfg, newFakeHostBridge(), StartOptions{CoalesceWindow: 5 * time.Millisecond})
	if err != nil {
		t.Fatalf("StartWithOptions: %v", err)
	}
	t.Cleanup(func() { _ = rt.Stop() })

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
	return rt, srv
}

func TestDecisionsScreenshotFetchesAndCaches(t *testing.T) {
	t.Parallel()
	rt, srv := startConnectedDecisionRuntime(t)

	// First fetch hits server and caches file on disk.
	req1, _ := json.Marshal(ActionRequest{
		ID:      "r_shot_1",
		Type:    "decisions.screenshot",
		Payload: json.RawMessage(`{"decision_id":"dec_1"}`),
	})
	raw1, err := rt.Dispatch(req1)
	if err != nil {
		t.Fatalf("decisions.screenshot: %v (%s)", err, string(raw1))
	}
	var resp1 struct {
		OK   bool             `json:"ok"`
		Data MediaFetchResult `json:"data"`
	}
	if err := json.Unmarshal(raw1, &resp1); err != nil {
		t.Fatalf("unmarshal resp1: %v", err)
	}
	if !resp1.OK || resp1.Data.Cached || resp1.Data.Path == "" || resp1.Data.Bytes == 0 {
		t.Fatalf("unexpected first screenshot result: %+v", resp1)
	}
	if resp1.Data.Mime != "image/png" {
		t.Fatalf("expected image/png mime, got %q", resp1.Data.Mime)
	}
	if _, statErr := os.Stat(resp1.Data.Path); statErr != nil {
		t.Fatalf("cached screenshot file missing at %q: %v", resp1.Data.Path, statErr)
	}
	if !slices.Contains(srv.SnapshotRequestedEndpoints(), "GET /v0/decisions/dec_1/screenshot") {
		t.Fatalf("expected GET /v0/decisions/dec_1/screenshot, got %v", srv.SnapshotRequestedEndpoints())
	}

	// Second fetch serves from cache without hitting server again.
	req2, _ := json.Marshal(ActionRequest{
		ID:      "r_shot_2",
		Type:    "decisions.screenshot",
		Payload: json.RawMessage(`{"decision_id":"dec_1"}`),
	})
	raw2, err := rt.Dispatch(req2)
	if err != nil {
		t.Fatalf("decisions.screenshot cached: %v (%s)", err, string(raw2))
	}
	var resp2 struct {
		OK   bool             `json:"ok"`
		Data MediaFetchResult `json:"data"`
	}
	if err := json.Unmarshal(raw2, &resp2); err != nil {
		t.Fatalf("unmarshal resp2: %v", err)
	}
	if !resp2.OK || !resp2.Data.Cached || resp2.Data.Path != resp1.Data.Path {
		t.Fatalf("expected cached hit on second call, got %+v", resp2)
	}

	// force_refresh bypasses cache.
	req3, _ := json.Marshal(ActionRequest{
		ID:      "r_shot_3",
		Type:    "decisions.screenshot",
		Payload: json.RawMessage(`{"decision_id":"dec_1","force_refresh":true}`),
	})
	raw3, err := rt.Dispatch(req3)
	if err != nil {
		t.Fatalf("decisions.screenshot force_refresh: %v (%s)", err, string(raw3))
	}
	var resp3 struct {
		OK   bool             `json:"ok"`
		Data MediaFetchResult `json:"data"`
	}
	if err := json.Unmarshal(raw3, &resp3); err != nil {
		t.Fatalf("unmarshal resp3: %v", err)
	}
	if !resp3.OK || resp3.Data.Cached {
		t.Fatalf("expected fresh download with force_refresh=true, got %+v", resp3)
	}
}

func TestMailCanvasGetSendDecline(t *testing.T) {
	t.Parallel()
	rt, srv := startConnectedDecisionRuntime(t)

	// 1. mail.get
	getReq, _ := json.Marshal(ActionRequest{
		ID:      "r_mail_get",
		Type:    "mail.get",
		Payload: json.RawMessage(`{"document_id":"doc_mail_1"}`),
	})
	rawGet, err := rt.Dispatch(getReq)
	if err != nil {
		t.Fatalf("mail.get: %v (%s)", err, string(rawGet))
	}
	var getResp struct {
		OK   bool                `json:"ok"`
		Data MailCanvasResultDTO `json:"data"`
	}
	if err := json.Unmarshal(rawGet, &getResp); err != nil {
		t.Fatalf("unmarshal mail.get: %v", err)
	}
	if !getResp.OK || getResp.Data.DocumentID != "doc_mail_1" || getResp.Data.Mail.Status != "draft" || getResp.Data.Mail.SourceDigest == "" {
		t.Fatalf("unexpected mail.get response: %+v", getResp)
	}

	// 2. mail.send echoes source_digest
	sendPayload, _ := json.Marshal(map[string]any{
		"document_id":   "doc_mail_1",
		"source_digest": getResp.Data.Mail.SourceDigest,
	})
	sendReq, _ := json.Marshal(ActionRequest{ID: "r_mail_send", Type: "mail.send", Payload: sendPayload})
	rawSend, err := rt.Dispatch(sendReq)
	if err != nil {
		t.Fatalf("mail.send: %v (%s)", err, string(rawSend))
	}
	var sendResp struct {
		OK   bool                `json:"ok"`
		Data MailCanvasResultDTO `json:"data"`
	}
	if err := json.Unmarshal(rawSend, &sendResp); err != nil {
		t.Fatalf("unmarshal mail.send: %v", err)
	}
	if !sendResp.OK || sendResp.Data.Mail.Status != "sent" {
		t.Fatalf("expected sent mail canvas, got %+v", sendResp)
	}

	// 3. mail.decline
	decReq, _ := json.Marshal(ActionRequest{
		ID:      "r_mail_decline",
		Type:    "mail.decline",
		Payload: json.RawMessage(`{"document_id":"doc_mail_2"}`),
	})
	rawDec, err := rt.Dispatch(decReq)
	if err != nil {
		t.Fatalf("mail.decline: %v (%s)", err, string(rawDec))
	}
	var decResp struct {
		OK   bool                `json:"ok"`
		Data MailCanvasResultDTO `json:"data"`
	}
	if err := json.Unmarshal(rawDec, &decResp); err != nil {
		t.Fatalf("unmarshal mail.decline: %v", err)
	}
	if !decResp.OK || decResp.Data.Mail.Status != "declined" {
		t.Fatalf("expected declined mail canvas, got %+v", decResp)
	}

	endpoints := srv.SnapshotRequestedEndpoints()
	for _, want := range []string{
		"GET /v0/documents/doc_mail_1/mail",
		"POST /v0/documents/doc_mail_1/mail",
		"POST /v0/documents/doc_mail_2/mail/decline",
	} {
		if !slices.Contains(endpoints, want) {
			t.Fatalf("expected endpoint %q in %v", want, endpoints)
		}
	}
}

func TestJuryGuardDebateAndVerdictCommit(t *testing.T) {
	t.Parallel()
	rt, srv := startConnectedDecisionRuntime(t)

	// 1. rooms.juryGuard
	guardReq, _ := json.Marshal(ActionRequest{ID: "r_guard", Type: "rooms.juryGuard"})
	rawGuard, err := rt.Dispatch(guardReq)
	if err != nil {
		t.Fatalf("rooms.juryGuard: %v (%s)", err, string(rawGuard))
	}
	var guardResp struct {
		OK   bool                      `json:"ok"`
		Data api.JuryMemoryGuardStatus `json:"data"`
	}
	if err := json.Unmarshal(rawGuard, &guardResp); err != nil {
		t.Fatalf("unmarshal guard: %v", err)
	}
	if !guardResp.OK || guardResp.Data.MaxActiveDebates <= 0 {
		t.Fatalf("unexpected jury guard response: %+v", guardResp)
	}

	// 2. rooms.juryDebate
	debatePayload, _ := json.Marshal(api.LocalArenaDebateRequest{
		Topic: "Should we adopt SQLite WAL mode for offline mobile cache?",
		Personas: []api.LocalArenaDebatePersonaInput{
			{PresetID: "pragmatic_architect", ModelID: api.DefaultJuryLocalModelID, Provider: api.JuryProviderLocal},
			{PresetID: "paranoid_security", ModelID: api.DefaultJuryLocalModelID, Provider: api.JuryProviderLocal},
		},
		Rounds: 2,
	})
	debateReq, _ := json.Marshal(ActionRequest{ID: "r_debate", Type: "rooms.juryDebate", Payload: debatePayload})
	rawDebate, err := rt.Dispatch(debateReq)
	if err != nil {
		t.Fatalf("rooms.juryDebate: %v (%s)", err, string(rawDebate))
	}
	var debateResp struct {
		OK   bool                         `json:"ok"`
		Data api.LocalArenaDebateResponse `json:"data"`
	}
	if err := json.Unmarshal(rawDebate, &debateResp); err != nil {
		t.Fatalf("unmarshal debate: %v", err)
	}
	if !debateResp.OK || debateResp.Data.VerdictCard.SchemaVersion != 1 || len(debateResp.Data.VerdictCard.Jurors) < 2 {
		t.Fatalf("unexpected debate response: %+v", debateResp)
	}

	// 3. rooms.juryVerdict commits single collapsed card with Idempotency-Key
	commitPayload, _ := json.Marshal(map[string]any{
		"room_id":         "room_1",
		"verdict_card":    debateResp.Data.VerdictCard,
		"format":          api.RoomJuryFormatHTMLCard,
		"idempotency_key": "mob-jury-test-idem-1",
	})
	commitReq, _ := json.Marshal(ActionRequest{ID: "r_commit", Type: "rooms.juryVerdict", Payload: commitPayload})
	rawCommit, err := rt.Dispatch(commitReq)
	if err != nil {
		t.Fatalf("rooms.juryVerdict: %v (%s)", err, string(rawCommit))
	}
	var commitResp struct {
		OK   bool                            `json:"ok"`
		Data api.PostRoomJuryVerdictResponse `json:"data"`
	}
	if err := json.Unmarshal(rawCommit, &commitResp); err != nil {
		t.Fatalf("unmarshal juryVerdict: %v", err)
	}
	if !commitResp.OK || len(commitResp.Data.Message.Segments) == 0 {
		t.Fatalf("expected committed message with html_fragment segment, got %+v", commitResp)
	}
	if _, ok := api.ExtractJuryVerdictCardFromHTML(commitResp.Data.Message.Segments[0].HTML); !ok {
		t.Fatalf("expected extractable jury verdict card HTML in %q", commitResp.Data.Message.Segments[0].HTML)
	}
	if !slices.Contains(srv.SnapshotRequestedEndpoints(), "POST /v0/rooms/room_1/jury-verdicts") {
		t.Fatalf("expected POST /v0/rooms/room_1/jury-verdicts in %v", srv.SnapshotRequestedEndpoints())
	}
}

func TestDecisionActionsValidationAndDisconnectedErrors(t *testing.T) {
	t.Parallel()
	rt, err := Start(nil, nil)
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	defer func() { _ = rt.Stop() }()

	invalidCases := []struct {
		action  string
		payload string
	}{
		{"decisions.screenshot", `{}`},
		{"decisions.screenshot", `{"decision_id":"  "}`},
		{"mail.get", `{}`},
		{"mail.send", `{"document_id":"doc_1"}`},
		{"mail.send", `{"source_digest":"sha256:abc"}`},
		{"mail.decline", `{}`},
		{"rooms.juryDebate", `{"topic":"","personas":[]}`},
		{"rooms.juryDebate", `{"topic":"Test","personas":[{"presetId":"a","modelId":"m"}]}`},
		{"rooms.juryVerdict", `{"room_id":"","verdict_card":{"schema_version":1}}`},
		{"rooms.juryVerdict", `{"room_id":"room_1","verdict_card":{"schema_version":2}}`},
	}
	for _, tc := range invalidCases {
		req, _ := json.Marshal(ActionRequest{ID: "r_inv", Type: tc.action, Payload: json.RawMessage(tc.payload)})
		raw, dErr := rt.Dispatch(req)
		if dErr == nil || !strings.Contains(string(raw), `"code":"INVALID_PAYLOAD"`) {
			t.Fatalf("%s %s: expected INVALID_PAYLOAD, got %s (%v)", tc.action, tc.payload, string(raw), dErr)
		}
	}

	disconnectedCases := []struct {
		action  string
		payload string
	}{
		{"decisions.screenshot", `{"decision_id":"dec_1"}`},
		{"mail.get", `{"document_id":"doc_1"}`},
		{"mail.send", `{"document_id":"doc_1","source_digest":"sha256:1"}`},
		{"mail.decline", `{"document_id":"doc_1"}`},
		{"rooms.juryGuard", `{}`},
		{"rooms.juryVerdict", `{"room_id":"room_1","verdict_card":{"schema_version":1,"debate_id":"d1","topic":"T","jurors":[{"persona_id":"a","name":"A"}]}}`},
	}
	for _, tc := range disconnectedCases {
		req, _ := json.Marshal(ActionRequest{ID: "r_nc", Type: tc.action, Payload: json.RawMessage(tc.payload)})
		raw, dErr := rt.Dispatch(req)
		if dErr == nil || !strings.Contains(string(raw), `"code":"NOT_CONNECTED"`) {
			t.Fatalf("%s disconnected: expected NOT_CONNECTED, got %s (%v)", tc.action, string(raw), dErr)
		}
	}
}

func TestDecodeDecideCardPayloadSupportsExtendedFields(t *testing.T) {
	t.Parallel()
	// 1. Top-level note + selected_option_id + expected_version + approval_scope + links
	raw := json.RawMessage(`{
		"room_id": "room_1",
		"decision_id": "dec_q",
		"decision": "submit",
		"expected_version": 3,
		"note": "Looks safe for staging",
		"question_id": "q_env",
		"selected_option_id": "staging",
		"approval_scope": "task",
		"remember": true,
		"links": ["https://github.com/org/repo"]
	}`)
	p, err := decodeDecideCardPayload(raw)
	if err != nil {
		t.Fatalf("decodeDecideCardPayload: %v", err)
	}
	if p.Request.Decision != "submit" || p.Request.ExpectedVersion != 3 {
		t.Fatalf("unexpected decision/version: %+v", p.Request)
	}
	if p.Request.Comment == nil || *p.Request.Comment != "Looks safe for staging" {
		t.Fatalf("expected note mapped to Comment, got %+v", p.Request.Comment)
	}
	if !p.Request.Remember || p.Request.ApprovalScope != "task" {
		t.Fatalf("expected remember/approval_scope preserved, got %+v", p.Request)
	}
	if len(p.Request.Links) != 1 || p.Request.Links[0] != "https://github.com/org/repo" {
		t.Fatalf("expected links preserved, got %+v", p.Request.Links)
	}
	ans, ok := p.Request.Answers["q_env"]
	if !ok || len(ans.Selected) != 1 || ans.Selected[0] != "staging" {
		t.Fatalf("expected selected_option_id mapped to answers[q_env], got %+v", p.Request.Answers)
	}

	// 2. Nested payload alias with multi-select answers
	raw2 := json.RawMessage(`{
		"room_id": "room_1",
		"decision_id": "dec_q2",
		"payload": {
			"decision": "submit",
			"expected_version": 2,
			"answers": {
				"q1": "opt_a",
				"q2": ["opt_b", "opt_c"]
			}
		}
	}`)
	p2, err := decodeDecideCardPayload(raw2)
	if err != nil {
		t.Fatalf("decodeDecideCardPayload alias: %v", err)
	}
	if p2.Request.Decision != "submit" || p2.Request.ExpectedVersion != 2 || len(p2.Request.Answers) != 2 {
		t.Fatalf("unexpected alias decode: %+v", p2.Request)
	}
	if p2.Request.Answers["q1"].Multi || !p2.Request.Answers["q2"].Multi {
		t.Fatalf("expected q1 single and q2 multi, got %+v", p2.Request.Answers)
	}
}
