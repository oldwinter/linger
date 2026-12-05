package daemon

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/googleoauth"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

func syntheticGoogleSecret(parts ...string) string {
	return strings.Join(parts, "-")
}

func newTestGoogleDirectDaemon(t *testing.T, handler http.Handler, now func() time.Time) (*Daemon, string, string, string) {
	t.Helper()
	srv := httptest.NewServer(handler)
	t.Cleanup(srv.Close)

	ep, err := googleoauth.TestEndpoints(googleoauth.Endpoints{
		TokenURL:     srv.URL + "/token",
		RevokeURL:    srv.URL + "/revoke",
		GmailBase:    srv.URL,
		CalendarBase: srv.URL,
		DriveBase:    srv.URL,
	})
	if err != nil {
		t.Fatalf("TestEndpoints: %v", err)
	}
	clientSecret := syntheticGoogleSecret("gdirect", "client", "sec", "001")
	accessToken := syntheticGoogleSecret("gdirect", "access", "tok", "001")
	refreshToken := syntheticGoogleSecret("gdirect", "refresh", "tok", "001")

	store := googleoauth.NewFileStore(t.TempDir(), googleoauth.WithPrivateFSOnly())
	if err := store.Save(context.Background(), googleoauth.Record{
		Credentials: googleoauth.Credentials{
			ClientID:     "555666777888-daemon.apps.googleusercontent.com",
			ClientSecret: clientSecret,
			Scopes: []string{
				googleoauth.ScopeGmailReadonly,
				googleoauth.ScopeGmailCompose,
				googleoauth.ScopeCalendarReadonly,
				googleoauth.ScopeCalendarEvents,
				googleoauth.ScopeDriveReadonly,
			},
			AccountEmail: "owner@example.test",
		},
		Token: googleoauth.TokenSet{
			AccessToken:  accessToken,
			RefreshToken: refreshToken,
			TokenType:    "Bearer",
			Scopes: []string{
				googleoauth.ScopeGmailReadonly,
				googleoauth.ScopeGmailCompose,
				googleoauth.ScopeCalendarReadonly,
				googleoauth.ScopeCalendarEvents,
				googleoauth.ScopeDriveReadonly,
			},
			ExpiresAt: now().Add(45 * time.Minute).UTC(),
		},
	}); err != nil {
		t.Fatalf("seed googleoauth store: %v", err)
	}

	mgr, err := googleoauth.NewManager(store, googleoauth.WithEndpoints(ep), googleoauth.WithClock(now))
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}

	d := &Daemon{
		computerID:      "comp-gdirect-1",
		protocolVersion: protocol.Version,
		owners:          []ComputerOwner{{TenantID: "tenant-1", OwnerActorID: "actor-1"}},
		googleOAuth:     mgr,
		now:             now,
	}
	return d, clientSecret, accessToken, refreshToken
}

func assertNoGoogleSecretsInPayload(t *testing.T, payload []byte, secrets ...string) {
	t.Helper()
	text := string(payload)
	for _, secret := range secrets {
		if secret != "" && strings.Contains(text, secret) {
			t.Fatalf("wire payload leaked secret value %q: %s", secret, text)
		}
	}
	for _, forbiddenKey := range []string{`"access_token"`, `"refresh_token"`, `"client_secret"`} {
		if strings.Contains(text, forbiddenKey) {
			t.Fatalf("wire payload leaked forbidden key %s: %s", forbiddenKey, text)
		}
	}
}

func TestHandleGoogleDirectCommandOwnershipExpiryAndActions(t *testing.T) {
	t.Parallel()
	fixedNow := time.Date(2026, 12, 4, 21, 0, 0, 0, time.UTC)
	refreshedAccess := syntheticGoogleSecret("gdirect", "access", "tok", "rotated")
	var expiredOnce atomic.Bool

	mux := http.NewServeMux()
	mux.HandleFunc("/token", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"access_token":"`+refreshedAccess+`","token_type":"Bearer","expires_in":7200}`)
	})
	mux.HandleFunc("/gmail/v1/users/me/messages", func(w http.ResponseWriter, r *http.Request) {
		if !expiredOnce.Swap(true) {
			w.WriteHeader(http.StatusUnauthorized)
			_, _ = io.WriteString(w, `{"error":{"code":401,"message":"Invalid Credentials","status":"UNAUTHENTICATED"}}`)
			return
		}
		if r.URL.Query().Get("q") != "label:inbox" {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"messages":[{"id":"m1","threadId":"t1"}],"resultSizeEstimate":1}`)
	})
	mux.HandleFunc("/gmail/v1/users/me/messages/m1", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"id":"m1","threadId":"t1","snippet":"Launch plan"}`)
	})
	mux.HandleFunc("/gmail/v1/users/me/drafts", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			w.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"id":"d1","message":{"id":"md1","threadId":"t1"}}`)
	})
	mux.HandleFunc("/calendar/v3/calendars/primary/events", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.Method {
		case http.MethodGet:
			_, _ = io.WriteString(w, `{"items":[{"id":"e1","summary":"Review"}]}`)
		case http.MethodPost:
			_, _ = io.WriteString(w, `{"id":"e2","summary":"Planning","location":"Room 1"}`)
		default:
			w.WriteHeader(http.StatusMethodNotAllowed)
		}
	})
	mux.HandleFunc("/calendar/v3/calendars/primary/events/e2", func(w http.ResponseWriter, r *http.Request) {
		switch r.Method {
		case http.MethodGet:
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"id":"e2","summary":"Planning","location":"Room 1"}`)
		case http.MethodPatch:
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"id":"e2","summary":"Planning","location":"Room 2"}`)
		case http.MethodDelete:
			w.WriteHeader(http.StatusNoContent)
		default:
			w.WriteHeader(http.StatusMethodNotAllowed)
		}
	})
	mux.HandleFunc("/drive/v3/files", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"files":[{"id":"f1","name":"Roadmap.pdf","mimeType":"application/pdf"}]}`)
	})
	mux.HandleFunc("/drive/v3/files/f1", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"id":"f1","name":"Roadmap.pdf","mimeType":"application/pdf"}`)
	})

	d, clientSecret, accessToken, refreshToken := newTestGoogleDirectDaemon(t, mux, func() time.Time { return fixedNow })
	stream := &lockedTestStream{}
	validExpiry := fixedNow.Add(time.Minute).Format(time.RFC3339Nano)

	sendCmd := func(frame wire.CapabilityGoogleDirect) protocol.Event {
		t.Helper()
		payload, err := json.Marshal(frame)
		if err != nil {
			t.Fatalf("marshal command: %v", err)
		}
		before := len(stream.snapshot())
		if err := d.handleGoogleDirectCommand(context.Background(), stream, protocol.Command{
			Type:            protocol.CommandCapabilityGoogleDirect,
			ProtocolVersion: protocol.Version,
			CommandID:       frame.CommandID,
			RunnerID:        frame.RunnerID,
			ConnectionEpoch: frame.ConnectionEpoch,
			Payload:         payload,
		}); err != nil {
			t.Fatalf("handleGoogleDirectCommand(%s): %v", frame.CommandID, err)
		}
		events := stream.snapshot()
		if len(events) != before+1 {
			t.Fatalf("expected 1 response event for %s, got %d", frame.CommandID, len(events)-before)
		}
		ev := events[len(events)-1]
		assertNoGoogleSecretsInPayload(t, ev.Payload, clientSecret, accessToken, refreshToken, refreshedAccess)
		return ev
	}

	makeFrame := func(cmdID, action string, args map[string]any) wire.CapabilityGoogleDirect {
		var rawArgs json.RawMessage
		if args != nil {
			rawArgs, _ = json.Marshal(args)
		}
		return wire.CapabilityGoogleDirect{
			ProtocolVersion: wire.ProtocolVersion,
			CommandID:       cmdID,
			RunnerID:        "comp-gdirect-1",
			TenantID:        "tenant-1",
			OwnerActorID:    "actor-1",
			ConnectionEpoch: 4,
			ExpiresAt:       validExpiry,
			Type:            wire.TypeExecute,
			Kind:            wire.KindGoogleDirect,
			Action:          action,
			Arguments:       rawArgs,
		}
	}

	// 1. Ownership mismatches (wrong ownerActorID, wrong tenantID, wrong runnerID) must fail closed without leaking token health.
	for name, mutate := range map[string]func(*wire.CapabilityGoogleDirect){
		"wrong_owner":  func(f *wire.CapabilityGoogleDirect) { f.OwnerActorID = "intruder" },
		"wrong_tenant": func(f *wire.CapabilityGoogleDirect) { f.TenantID = "tenant-other" },
		"wrong_runner": func(f *wire.CapabilityGoogleDirect) { f.RunnerID = "comp-other" },
	} {
		frame := makeFrame("cmd-forbid-"+name, "status", nil)
		mutate(&frame)
		ev := sendCmd(frame)
		if ev.Type != protocol.EventCapabilityGoogleDirectFailed {
			t.Fatalf("%s: expected failed event, got %s", name, ev.Type)
		}
		var failed wire.CapabilityGoogleDirectFailed
		if err := json.Unmarshal(ev.Payload, &failed); err != nil {
			t.Fatalf("%s: unmarshal failed: %v", name, err)
		}
		if failed.Error.Code != "GOOGLE_DIRECT_FORBIDDEN" || failed.TokenHealth != nil {
			t.Fatalf("%s: expected GOOGLE_DIRECT_FORBIDDEN with nil token_health, got %+v", name, failed)
		}
	}

	// 2. Expired command is rejected with retryable GOOGLE_DIRECT_EXPIRED.
	expiredFrame := makeFrame("cmd-expired", "status", nil)
	expiredFrame.ExpiresAt = fixedNow.Add(-time.Second).Format(time.RFC3339Nano)
	expiredEv := sendCmd(expiredFrame)
	if expiredEv.Type != protocol.EventCapabilityGoogleDirectFailed {
		t.Fatalf("expected failed event for expired command, got %s", expiredEv.Type)
	}
	var expiredResp wire.CapabilityGoogleDirectFailed
	_ = json.Unmarshal(expiredEv.Payload, &expiredResp)
	if expiredResp.Error.Code != "GOOGLE_DIRECT_EXPIRED" || !expiredResp.Error.Retryable {
		t.Fatalf("unexpected expired error: %+v", expiredResp.Error)
	}

	// 3. Gmail list triggers 401 refresh and reports rotated expiry in token_health!
	listEv := sendCmd(makeFrame("cmd-gmail-list", "gmail_list", map[string]any{"query": "label:inbox", "max_results": 5}))
	if listEv.Type != protocol.EventCapabilityGoogleDirectSucceeded {
		t.Fatalf("gmail_list failed: %s", string(listEv.Payload))
	}
	var listResp wire.CapabilityGoogleDirectSucceeded
	if err := json.Unmarshal(listEv.Payload, &listResp); err != nil {
		t.Fatalf("unmarshal gmail_list: %v", err)
	}
	if !listResp.TokenHealth.Connected || !listResp.TokenHealth.TokenHealthy || listResp.TokenHealth.AccountEmail != "owner@example.test" {
		t.Fatalf("unexpected token health: %+v", listResp.TokenHealth)
	}
	expectedRotatedExpiry := fixedNow.Add(2 * time.Hour).UTC().Format(time.RFC3339Nano)
	if listResp.TokenHealth.TokenExpiresAt != expectedRotatedExpiry {
		t.Fatalf("expected rotated token_expires_at %s, got %s", expectedRotatedExpiry, listResp.TokenHealth.TokenExpiresAt)
	}

	// 4. Gmail get & create draft.
	if ev := sendCmd(makeFrame("cmd-gmail-get", "gmail_get", map[string]any{"message_id": "m1"})); ev.Type != protocol.EventCapabilityGoogleDirectSucceeded {
		t.Fatalf("gmail_get failed: %s", string(ev.Payload))
	}
	if ev := sendCmd(makeFrame("cmd-gmail-draft", "gmail_create_draft", map[string]any{
		"to": []string{"team@example.test"}, "subject": "Update", "body_text": "Ready.",
	})); ev.Type != protocol.EventCapabilityGoogleDirectSucceeded {
		t.Fatalf("gmail_create_draft failed: %s", string(ev.Payload))
	}

	// 5. Calendar list/get/create/update/delete.
	for _, tc := range []struct {
		id     string
		action string
		args   map[string]any
	}{
		{"cmd-cal-list", "calendar_list_events", map[string]any{"calendar_id": "primary", "single_events": true}},
		{"cmd-cal-create", "calendar_create_event", map[string]any{
			"calendar_id": "primary",
			"summary":     "Planning",
			"start":       map[string]any{"dateTime": "2026-12-06T10:00:00Z"},
			"end":         map[string]any{"dateTime": "2026-12-06T11:00:00Z"},
		}},
		{"cmd-cal-get", "calendar_get_event", map[string]any{"calendar_id": "primary", "event_id": "e2"}},
		{"cmd-cal-update", "calendar_update_event", map[string]any{"calendar_id": "primary", "event_id": "e2", "location": "Room 2"}},
		{"cmd-cal-delete", "calendar_delete_event", map[string]any{"calendar_id": "primary", "event_id": "e2"}},
	} {
		if ev := sendCmd(makeFrame(tc.id, tc.action, tc.args)); ev.Type != protocol.EventCapabilityGoogleDirectSucceeded {
			t.Fatalf("%s (%s) failed: %s", tc.id, tc.action, string(ev.Payload))
		}
	}

	// 6. Drive list & get.
	if ev := sendCmd(makeFrame("cmd-drive-list", "drive_list_files", map[string]any{"query": "trashed = false"})); ev.Type != protocol.EventCapabilityGoogleDirectSucceeded {
		t.Fatalf("drive_list_files failed: %s", string(ev.Payload))
	}
	if ev := sendCmd(makeFrame("cmd-drive-get", "drive_get_file", map[string]any{"file_id": "f1"})); ev.Type != protocol.EventCapabilityGoogleDirectSucceeded {
		t.Fatalf("drive_get_file failed: %s", string(ev.Payload))
	}

	// 7. Status probe returns secret-free report.
	if ev := sendCmd(makeFrame("cmd-status", "status", nil)); ev.Type != protocol.EventCapabilityGoogleDirectSucceeded {
		t.Fatalf("status failed: %s", string(ev.Payload))
	}
}

func TestHandleGoogleDirectCommandRevokedTokenReportsNeedsReauth(t *testing.T) {
	t.Parallel()
	fixedNow := time.Date(2026, 12, 4, 21, 0, 0, 0, time.UTC)

	mux := http.NewServeMux()
	mux.HandleFunc("/token", func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusBadRequest)
		_, _ = io.WriteString(w, `{"error":"invalid_grant","error_description":"Token has been expired or revoked."}`)
	})
	mux.HandleFunc("/gmail/v1/users/me/messages", func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusUnauthorized)
		_, _ = io.WriteString(w, `{"error":{"code":401,"message":"Invalid Credentials","status":"UNAUTHENTICATED"}}`)
	})

	d, clientSecret, accessToken, refreshToken := newTestGoogleDirectDaemon(t, mux, func() time.Time { return fixedNow })
	stream := &lockedTestStream{}
	frame := wire.CapabilityGoogleDirect{
		ProtocolVersion: wire.ProtocolVersion,
		CommandID:       "cmd-revoked",
		RunnerID:        "comp-gdirect-1",
		TenantID:        "tenant-1",
		OwnerActorID:    "actor-1",
		ConnectionEpoch: 1,
		ExpiresAt:       fixedNow.Add(time.Minute).Format(time.RFC3339Nano),
		Type:            wire.TypeExecute,
		Kind:            wire.KindGoogleDirect,
		Action:          "gmail_list",
	}
	payload, _ := json.Marshal(frame)
	if err := d.handleGoogleDirectCommand(context.Background(), stream, protocol.Command{
		Type:            protocol.CommandCapabilityGoogleDirect,
		ProtocolVersion: protocol.Version,
		CommandID:       frame.CommandID,
		RunnerID:        frame.RunnerID,
		ConnectionEpoch: frame.ConnectionEpoch,
		Payload:         payload,
	}); err != nil {
		t.Fatalf("handleGoogleDirectCommand: %v", err)
	}
	events := stream.snapshot()
	if len(events) != 1 || events[0].Type != protocol.EventCapabilityGoogleDirectFailed {
		t.Fatalf("expected 1 failed event, got %+v", events)
	}
	assertNoGoogleSecretsInPayload(t, events[0].Payload, clientSecret, accessToken, refreshToken)
	var failed wire.CapabilityGoogleDirectFailed
	if err := json.Unmarshal(events[0].Payload, &failed); err != nil {
		t.Fatalf("unmarshal failed: %v", err)
	}
	if failed.Error.Code != "GOOGLE_DIRECT_TOKEN_REVOKED" || failed.TokenHealth == nil || !failed.TokenHealth.NeedsReauth || failed.TokenHealth.TokenHealthy {
		t.Fatalf("expected GOOGLE_DIRECT_TOKEN_REVOKED with needs_reauth=true, got %+v", failed)
	}
}

func TestHandleGoogleDirectCommandTimeoutPreservesHealthyTokenTelemetry(t *testing.T) {
	t.Parallel()
	unblock := make(chan struct{})
	t.Cleanup(func() { close(unblock) })

	mux := http.NewServeMux()
	mux.HandleFunc("/gmail/v1/users/me/messages", func(w http.ResponseWriter, r *http.Request) {
		select {
		case <-r.Context().Done():
		case <-unblock:
		}
	})

	d, clientSecret, accessToken, refreshToken := newTestGoogleDirectDaemon(t, mux, time.Now)
	stream := &lockedTestStream{}
	frame := wire.CapabilityGoogleDirect{
		ProtocolVersion: wire.ProtocolVersion,
		CommandID:       "cmd-timeout-health",
		RunnerID:        "comp-gdirect-1",
		TenantID:        "tenant-1",
		OwnerActorID:    "actor-1",
		ConnectionEpoch: 2,
		ExpiresAt:       time.Now().Add(80 * time.Millisecond).UTC().Format(time.RFC3339Nano),
		Type:            wire.TypeExecute,
		Kind:            wire.KindGoogleDirect,
		Action:          "gmail_list",
	}
	payload, _ := json.Marshal(frame)
	if err := d.handleGoogleDirectCommand(context.Background(), stream, protocol.Command{
		Type:            protocol.CommandCapabilityGoogleDirect,
		ProtocolVersion: protocol.Version,
		CommandID:       frame.CommandID,
		RunnerID:        frame.RunnerID,
		ConnectionEpoch: frame.ConnectionEpoch,
		Payload:         payload,
	}); err != nil {
		t.Fatalf("handleGoogleDirectCommand: %v", err)
	}
	events := stream.snapshot()
	if len(events) != 1 || events[0].Type != protocol.EventCapabilityGoogleDirectFailed {
		t.Fatalf("expected 1 failed event, got %+v", events)
	}
	assertNoGoogleSecretsInPayload(t, events[0].Payload, clientSecret, accessToken, refreshToken)
	var failed wire.CapabilityGoogleDirectFailed
	if err := json.Unmarshal(events[0].Payload, &failed); err != nil {
		t.Fatalf("unmarshal failed: %v", err)
	}
	if failed.Error.Code != "GOOGLE_DIRECT_EXPIRED" || !failed.Error.Retryable {
		t.Fatalf("expected retryable GOOGLE_DIRECT_EXPIRED, got %+v", failed.Error)
	}
	if failed.TokenHealth == nil || !failed.TokenHealth.Configured || !failed.TokenHealth.Connected || !failed.TokenHealth.TokenHealthy || failed.TokenHealth.LastError != "" {
		t.Fatalf("command timeout must preserve healthy local token telemetry without deadline poisoning, got %+v", failed.TokenHealth)
	}
}

func TestDecodeGmailDraftArgsFallsBackWhenBodyTextWhitespaceOnly(t *testing.T) {
	t.Parallel()
	got, err := decodeGmailDraftArgs(json.RawMessage(`{"to":"bob@example.test","subject":"Hi","body_text":"   ","body":"Watermarked body\n\nasked by Alice via OpsBot"}`))
	if err != nil {
		t.Fatalf("decodeGmailDraftArgs: %v", err)
	}
	if got.BodyText != "Watermarked body\n\nasked by Alice via OpsBot" {
		t.Fatalf("BodyText = %q, want fallback to body", got.BodyText)
	}
}
