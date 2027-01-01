package directgoogle

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"math"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/externalsource"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

type stubComputerResolver struct {
	target ComputerTarget
	err    error
	calls  int
}

func (r *stubComputerResolver) ResolveOnlineComputer(_ context.Context, tenantID, _ string, computerID string) (ComputerTarget, error) {
	r.calls++
	if r.err != nil {
		return ComputerTarget{}, r.err
	}
	if computerID != "" && computerID != r.target.ComputerID {
		return ComputerTarget{}, ErrHostOffline
	}
	if r.target.TenantID != "" && r.target.TenantID != tenantID {
		return ComputerTarget{}, ErrForbidden
	}
	return r.target, nil
}

type recordingTransport struct {
	mu       sync.Mutex
	requests []RPCRequest
	handler  func(req RPCRequest) (RPCResponse, error)
}

func (t *recordingTransport) Execute(_ context.Context, req RPCRequest) (RPCResponse, error) {
	t.mu.Lock()
	t.requests = append(t.requests, req)
	t.mu.Unlock()
	return t.handler(req)
}

func (t *recordingTransport) count() int {
	t.mu.Lock()
	defer t.mu.Unlock()
	return len(t.requests)
}

func seedDirectGoogleService(t *testing.T, now time.Time) (*Service, *MemoryRepository, string) {
	t.Helper()
	repo := NewMemoryRepository()
	repo.GrantMember("tenant_1", "acct_1")
	box := testSecretBox(t)
	svc := NewWithRepository(repo, box, nil, slog.New(slog.DiscardHandler))
	svc.SetClock(func() time.Time { return now })

	secret := strings.Join([]string{"teamhub", "byo", "sec", "001"}, "-")
	_, err := svc.SaveConfig(context.Background(), "tenant_1", "acct_1", httpapi.GoogleDirectOAuthConfigPutRequest{
		ClientId:     "777888999000-bridge.apps.googleusercontent.com",
		ClientSecret: &secret,
		Scopes: []httpapi.GoogleDirectOAuthScope{
			httpapi.GoogleDirectOAuthScopeGmailReadonly,
			httpapi.GoogleDirectOAuthScopeGmailCompose,
			httpapi.GoogleDirectOAuthScopeCalendarEvents,
			httpapi.GoogleDirectOAuthScopeDriveReadonly,
		},
	})
	if err != nil {
		t.Fatalf("seed SaveConfig: %v", err)
	}
	return svc, repo, secret
}

func TestRPCBridgeEnforcesGuardrailsBeforeDispatchAndVerifiesDraftLock(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	fixedNow := time.Date(2026, 12, 4, 21, 30, 0, 0, time.UTC)
	svc, _, _ := seedDirectGoogleService(t, fixedNow)

	resolver := &stubComputerResolver{
		target: ComputerTarget{TenantID: "tenant_1", OwnerActorID: "actor_1", ComputerID: "comp_1"},
	}
	transport := &recordingTransport{
		handler: func(req RPCRequest) (RPCResponse, error) {
			exp := fixedNow.Add(time.Hour)
			return RPCResponse{
				Action: req.Action,
				Result: map[string]any{"ok": true, "action": req.Action},
				TokenHealth: &TokenHealthSnapshot{
					Configured:      true,
					Connected:       true,
					TokenHealthy:    true,
					HasRefreshToken: true,
					AccountEmail:    "owner@example.test",
					TokenExpiresAt:  &exp,
					ObservedAt:      &fixedNow,
				},
			}, nil
		},
	}
	bridge := NewRPCBridge(svc, resolver, transport, slog.New(slog.DiscardHandler))

	// 1. Every TierConfirmStrict send/mutation holds with ZERO RPC calls, even when write_policy=always_allow!
	strictCases := []struct {
		slug  string
		args  map[string]any
		draft *DraftSnapshot
	}{
		{slug: "GMAIL_SEND_EMAIL", args: map[string]any{"to": []string{"a@example.test"}, "subject": "Hi"}},
		{
			slug: "GMAIL_SEND_DRAFT",
			args: map[string]any{"draft_id": "draft_1"},
			draft: &DraftSnapshot{
				DraftID:  "draft_1",
				To:       []string{"a@example.test"},
				Subject:  "Board Update",
				BodyText: "Original approved body",
			},
		},
		{slug: "GOOGLECALENDAR_CREATE_EVENT", args: map[string]any{"summary": "Sync"}},
		{slug: "GOOGLECALENDAR_UPDATE_EVENT", args: map[string]any{"event_id": "evt_1", "summary": "Updated"}},
		{slug: "GOOGLECALENDAR_DELETE_EVENT", args: map[string]any{"event_id": "evt_1"}},
		{slug: "GOOGLEDRIVE_UNKNOWN_MUTATION", args: map[string]any{"file_id": "f1"}},
	}
	for _, tc := range strictCases {
		res, err := bridge.ExecuteTool(ctx, ExecuteToolRequest{
			TenantID:      "tenant_1",
			AccountID:     "acct_1",
			ToolSlug:      tc.slug,
			WritePolicy:   externalsource.WritePolicyAlwaysAllow,
			Arguments:     tc.args,
			DraftSnapshot: tc.draft,
		})
		if err != nil {
			t.Fatalf("%s: unexpected error: %v", tc.slug, err)
		}
		if res.Executed || !res.Held || res.Decision.Tier != TierConfirmStrict || res.Decision.CanRemember || res.Confirmation == nil {
			t.Fatalf("%s: expected strict hold without execution, got %+v", tc.slug, res)
		}
	}
	if transport.count() != 0 || resolver.calls != 0 {
		t.Fatalf("expected 0 RPC/resolver calls for held strict actions, got rpc=%d resolver=%d", transport.count(), resolver.calls)
	}

	// 2. Confirmed GMAIL_SEND_DRAFT aborts BEFORE sending if the live Gmail draft changed!
	originalDraft := DraftSnapshot{
		DraftID:  "draft_9",
		To:       []string{"ceo@example.test"},
		Subject:  "Wire Transfer",
		BodyText: "Approve $100.",
	}
	held, err := bridge.ExecuteTool(ctx, ExecuteToolRequest{
		TenantID:      "tenant_1",
		AccountID:     "acct_1",
		ToolSlug:      "GMAIL_SEND_DRAFT",
		WritePolicy:   externalsource.WritePolicyAlwaysAllow,
		Arguments:     map[string]any{"draft_id": "draft_9"},
		DraftSnapshot: &originalDraft,
	})
	if err != nil || !held.Held || held.Confirmation == nil {
		t.Fatalf("prepare GMAIL_SEND_DRAFT: res=%+v err=%v", held, err)
	}

	liveDraftCalls := 0
	sendDraftCalls := 0
	liveTransport := &recordingTransport{
		handler: func(req RPCRequest) (RPCResponse, error) {
			exp := fixedNow.Add(time.Hour)
			health := &TokenHealthSnapshot{Configured: true, Connected: true, TokenHealthy: true, HasRefreshToken: true, TokenExpiresAt: &exp, ObservedAt: &fixedNow}
			if req.Action == ActionGmailGetDraft {
				liveDraftCalls++
				// Return a tampered body on call 1, and matching body on call 2.
				body := "Approve $999,000."
				if liveDraftCalls >= 2 {
					body = originalDraft.BodyText
				}
				return RPCResponse{
					Action: ActionGmailGetDraft,
					Result: map[string]any{
						"id": "draft_9",
						"message": map[string]any{
							"payload": map[string]any{
								"mimeType": "text/plain",
								"headers": []any{
									map[string]any{"name": "To", "value": "ceo@example.test"},
									map[string]any{"name": "Subject", "value": "Wire Transfer"},
								},
								"body": map[string]any{
									"data": base64.RawURLEncoding.EncodeToString([]byte(body)),
								},
							},
						},
					},
					TokenHealth: health,
				}, nil
			}
			if req.Action == ActionGmailSendDraft {
				sendDraftCalls++
				return RPCResponse{Action: ActionGmailSendDraft, Result: map[string]any{"id": "sent_9"}, TokenHealth: health}, nil
			}
			return RPCResponse{}, errors.New("unexpected action " + req.Action)
		},
	}
	liveBridge := NewRPCBridge(svc, resolver, liveTransport, slog.New(slog.DiscardHandler))

	// First attempt sees tampered live draft -> MUST abort with ErrDraftChanged and ZERO gmail_send_draft RPCs!
	if _, err := liveBridge.ExecuteConfirmedTool(ctx, ExecuteConfirmedRequest{
		TenantID:     "tenant_1",
		AccountID:    "acct_1",
		Confirmation: *held.Confirmation,
	}); !errors.Is(err, ErrDraftChanged) {
		t.Fatalf("expected ErrDraftChanged on tampered live draft, got %v", err)
	}
	if sendDraftCalls != 0 {
		t.Fatalf("expected 0 gmail_send_draft calls after tamper detection, got %d", sendDraftCalls)
	}

	// Mutated confirmation arguments MUST abort with ErrDigestMismatch and ZERO send RPCs!
	tamperedConfirmation := *held.Confirmation
	tamperedConfirmation.Arguments = map[string]any{"draft_id": "draft_other"}
	if _, err := liveBridge.ExecuteConfirmedTool(ctx, ExecuteConfirmedRequest{
		TenantID:     "tenant_1",
		AccountID:    "acct_1",
		Confirmation: tamperedConfirmation,
		CurrentDraft: &originalDraft,
	}); !errors.Is(err, ErrDigestMismatch) {
		t.Fatalf("expected ErrDigestMismatch on mutated confirmation args, got %v", err)
	}

	// Second attempt with intact live draft -> executes gmail_send_draft cleanly!
	sentRes, err := liveBridge.ExecuteConfirmedTool(ctx, ExecuteConfirmedRequest{
		TenantID:     "tenant_1",
		AccountID:    "acct_1",
		Confirmation: *held.Confirmation,
	})
	if err != nil || !sentRes.Executed || sendDraftCalls != 1 {
		t.Fatalf("expected confirmed send to succeed once, res=%+v err=%v calls=%d", sentRes, err, sendDraftCalls)
	}
}

func TestRPCBridgeHTTPTransportTelemetrySyncAndErrorHandling(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	fixedNow := time.Date(2026, 12, 4, 21, 30, 0, 0, time.UTC)
	svc, repo, secret := seedDirectGoogleService(t, fixedNow)

	internalTok := strings.Join([]string{"internal", "svc", "tok", "test"}, "-")
	var mode string
	mockNodeServices := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer "+internalTok {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		if r.URL.Path != "/v1/tenants/tenant_1/owners/actor_1/local-computers/comp_1/google-direct:execute" {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		switch mode {
		case "ok":
			_, _ = io.WriteString(w, `{
				"action": "gmail_list",
				"result": {"messages": [{"id": "m1", "threadId": "t1"}]},
				"token_health": {
					"configured": true,
					"connected": true,
					"token_healthy": true,
					"needs_reauth": false,
					"has_refresh_token": true,
					"account_email": "synced@example.test",
					"token_expires_at": "2026-12-04T22:45:00Z",
					"observed_at": "2026-12-04T21:30:00Z"
				}
			}`)
		case "revoked":
			w.WriteHeader(http.StatusConflict)
			_, _ = io.WriteString(w, `{
				"error": {"code": "GOOGLE_DIRECT_TOKEN_REVOKED", "message": "Token revoked", "retryable": false},
				"token_health": {
					"configured": true,
					"connected": true,
					"token_healthy": false,
					"needs_reauth": true,
					"has_refresh_token": true,
					"last_error": "Google OAuth refresh token was revoked",
					"observed_at": "2026-12-04T21:35:00Z"
				}
			}`)
		case "unsupported":
			w.WriteHeader(http.StatusConflict)
			_, _ = io.WriteString(w, `{"error": {"code": "GOOGLE_DIRECT_UNSUPPORTED", "message": "Upgrade Daemon"}}`)
		case "secret_leak":
			_, _ = io.WriteString(w, `{
				"action": "gmail_list",
				"result": {"access_token": "should-never-pass"},
				"token_health": {"configured": true, "connected": true, "token_healthy": true, "needs_reauth": false, "has_refresh_token": true, "observed_at": "2026-12-04T21:30:00Z"}
			}`)
		default:
			w.WriteHeader(http.StatusServiceUnavailable)
			_, _ = io.WriteString(w, `{"error": {"code": "LOCAL_COMPUTER_OFFLINE", "message": "Offline"}}`)
		}
	}))
	t.Cleanup(mockNodeServices.Close)

	resolver := &stubComputerResolver{
		target: ComputerTarget{TenantID: "tenant_1", OwnerActorID: "actor_1", ComputerID: "comp_1"},
	}
	httpTransport := NewHTTPTransport(mockNodeServices.URL, internalTok, mockNodeServices.Client(), slog.New(slog.DiscardHandler))
	bridge := NewRPCBridge(svc, resolver, httpTransport, slog.New(slog.DiscardHandler))

	// 1. Successful read-only Gmail call syncs token health & expiry WITHOUT overwriting user config!
	mode = "ok"
	res, err := bridge.ExecuteTool(ctx, ExecuteToolRequest{
		TenantID:  "tenant_1",
		AccountID: "acct_1",
		ToolSlug:  "GMAIL_FETCH_EMAILS",
		Arguments: map[string]any{"query": "is:unread"},
	})
	if err != nil || !res.Executed || res.TokenHealth == nil || !res.TokenHealth.TokenHealthy {
		t.Fatalf("ExecuteTool gmail_list: res=%+v err=%v", res, err)
	}
	view, err := svc.GetConfig(ctx, "tenant_1", "acct_1")
	if err != nil {
		t.Fatalf("GetConfig after sync: %v", err)
	}
	if !view.Connected || !view.TokenHealthy || view.AccountEmail == nil || *view.AccountEmail != "synced@example.test" {
		t.Fatalf("expected synced connected view, got %+v", view)
	}
	if view.ClientId == nil || *view.ClientId != "777888999000-bridge.apps.googleusercontent.com" || !view.ClientSecretConfigured || len(view.Scopes) != 4 {
		t.Fatalf("telemetry sync unexpectedly modified user config: %+v", view)
	}
	stored, found, _ := repo.Get(ctx, "tenant_1", "acct_1")
	if !found || len(stored.ClientSecretCiphertext) == 0 {
		t.Fatal("expected sealed client_secret ciphertext to remain intact")
	}
	rawView, _ := json.Marshal(view)
	if strings.Contains(string(rawView), secret) {
		t.Fatal("config view leaked client secret")
	}

	// 2. Revoked token error automatically syncs status=expired & last_error without touching client_id/secret!
	mode = "revoked"
	_, err = bridge.ExecuteTool(ctx, ExecuteToolRequest{
		TenantID:  "tenant_1",
		AccountID: "acct_1",
		ToolSlug:  "GOOGLEDRIVE_LIST_FILES",
	})
	if !errors.Is(err, ErrTokenRevoked) {
		t.Fatalf("expected ErrTokenRevoked, got %v", err)
	}
	expiredView, err := svc.GetConfig(ctx, "tenant_1", "acct_1")
	if err != nil {
		t.Fatalf("GetConfig after revoked: %v", err)
	}
	if expiredView.Status != httpapi.GoogleDirectOAuthStatusExpired || expiredView.TokenHealthy || expiredView.LastError == nil {
		t.Fatalf("expected expired status after revoked token, got %+v", expiredView)
	}
	if expiredView.ClientId == nil || *expiredView.ClientId != "777888999000-bridge.apps.googleusercontent.com" || !expiredView.ClientSecretConfigured {
		t.Fatalf("revoked telemetry sync modified user config: %+v", expiredView)
	}

	// 3. Older Daemon degrades cleanly with ErrDaemonUnsupported.
	mode = "unsupported"
	if _, err := bridge.ProbeTokenHealth(ctx, "tenant_1", "acct_1", ""); !errors.Is(err, ErrDaemonUnsupported) {
		t.Fatalf("expected ErrDaemonUnsupported, got %v", err)
	}

	// 4. Secret keys in RPC payload fail closed with ErrSecretLeakDetected.
	mode = "secret_leak"
	if _, err := bridge.ExecuteTool(ctx, ExecuteToolRequest{
		TenantID:  "tenant_1",
		AccountID: "acct_1",
		ToolSlug:  "GMAIL_FETCH_EMAILS",
	}); !errors.Is(err, ErrSecretLeakDetected) {
		t.Fatalf("expected ErrSecretLeakDetected, got %v", err)
	}

	// 5. Offline host returns ErrHostOffline.
	mode = "offline"
	if _, err := bridge.ExecuteTool(ctx, ExecuteToolRequest{
		TenantID:  "tenant_1",
		AccountID: "acct_1",
		ToolSlug:  "GMAIL_FETCH_EMAILS",
	}); !errors.Is(err, ErrHostOffline) {
		t.Fatalf("expected ErrHostOffline, got %v", err)
	}

	// 6. Unauthorized account rejected with ErrForbidden before any host lookup.
	if _, err := bridge.ExecuteTool(ctx, ExecuteToolRequest{
		TenantID:  "tenant_1",
		AccountID: "acct_intruder",
		ToolSlug:  "GMAIL_FETCH_EMAILS",
	}); !errors.Is(err, ErrForbidden) {
		t.Fatalf("expected ErrForbidden for non-member, got %v", err)
	}
}

func TestRPCBridgeFriendlyAliasesAndArgumentNormalization(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	fixedNow := time.Date(2026, 12, 4, 22, 10, 0, 0, time.UTC)
	svc, _, _ := seedDirectGoogleService(t, fixedNow)

	resolver := &stubComputerResolver{
		target: ComputerTarget{TenantID: "tenant_1", OwnerActorID: "actor_1", ComputerID: "comp_1"},
	}
	transport := &recordingTransport{
		handler: func(req RPCRequest) (RPCResponse, error) {
			return RPCResponse{
				Action: req.Action,
				Result: map[string]any{"ok": true, "args": req.Arguments},
			}, nil
		},
	}
	bridge := NewRPCBridge(svc, resolver, transport, slog.New(slog.DiscardHandler))

	// Read-only friendly aliases execute directly with normalized arguments.
	originalDriveArgs := map[string]any{"fileId": "file_abc"}
	res, err := bridge.ExecuteTool(ctx, ExecuteToolRequest{
		TenantID:  "tenant_1",
		AccountID: "acct_1",
		ToolSlug:  "GOOGLEDRIVE_GET_FILE",
		Arguments: originalDriveArgs,
	})
	if err != nil || !res.Executed {
		t.Fatalf("GOOGLEDRIVE_GET_FILE failed: res=%+v err=%v", res, err)
	}
	if _, mutated := originalDriveArgs["file_id"]; mutated {
		t.Fatal("argument normalization must not mutate caller argument map")
	}
	lastReq := transport.requests[len(transport.requests)-1]
	if lastReq.Action != ActionDriveGetFile || lastReq.Arguments["file_id"] != "file_abc" {
		t.Fatalf("expected normalized drive_get_file args, got %+v", lastReq)
	}

	for _, tc := range []struct {
		slug       string
		args       map[string]any
		wantAction string
		checkKey   string
		checkVal   any
	}{
		{slug: "GMAIL_LIST_MESSAGES", args: map[string]any{"maxResults": 10}, wantAction: ActionGmailList, checkKey: "max_results", checkVal: 10},
		{slug: "GMAIL_SEARCH", args: map[string]any{"query": "label:inbox"}, wantAction: ActionGmailList, checkKey: "query", checkVal: "label:inbox"},
		{slug: "GMAIL_GET_MESSAGE", args: map[string]any{"messageId": "m_1"}, wantAction: ActionGmailGet, checkKey: "message_id", checkVal: "m_1"},
		{slug: "GOOGLECALENDAR_LIST_EVENTS", args: map[string]any{"calendarId": "primary", "timeMin": "2026-12-04T00:00:00Z"}, wantAction: ActionCalendarListEvents, checkKey: "time_min", checkVal: "2026-12-04T00:00:00Z"},
	} {
		if _, err := bridge.ExecuteTool(ctx, ExecuteToolRequest{
			TenantID: "tenant_1", AccountID: "acct_1", ToolSlug: tc.slug, Arguments: tc.args,
		}); err != nil {
			t.Fatalf("%s failed: %v", tc.slug, err)
		}
		got := transport.requests[len(transport.requests)-1]
		if got.Action != tc.wantAction || got.Arguments[tc.checkKey] != tc.checkVal {
			t.Fatalf("%s normalized request = %+v", tc.slug, got)
		}
	}

	// GMAIL_REPLY_TO_THREAD holds under TierConfirmStrict, then normalizes Composio
	// recipient_email/message_body into Daemon to/body AFTER SHA-256 verification!
	held, err := bridge.ExecuteTool(ctx, ExecuteToolRequest{
		TenantID:    "tenant_1",
		AccountID:   "acct_1",
		ToolSlug:    "GMAIL_REPLY_TO_THREAD",
		WritePolicy: externalsource.WritePolicyAlwaysAllow,
		Arguments: map[string]any{
			"thread_id":       "thr_99",
			"recipient_email": "alice@example.test",
			"message_body":    "Sounds good!",
		},
	})
	if err != nil || !held.Held || held.Confirmation == nil {
		t.Fatalf("expected GMAIL_REPLY_TO_THREAD to hold, got res=%+v err=%v", held, err)
	}
	confirmedRes, err := bridge.ExecuteConfirmedTool(ctx, ExecuteConfirmedRequest{
		TenantID:     "tenant_1",
		AccountID:    "acct_1",
		Confirmation: *held.Confirmation,
	})
	if err != nil || !confirmedRes.Executed {
		t.Fatalf("confirmed GMAIL_REPLY_TO_THREAD failed: res=%+v err=%v", confirmedRes, err)
	}
	replyReq := transport.requests[len(transport.requests)-1]
	if replyReq.Action != ActionGmailSendEmail || replyReq.Arguments["body"] != "Sounds good!" || replyReq.Arguments["thread_id"] != "thr_99" {
		t.Fatalf("unexpected normalized reply request: %+v", replyReq)
	}
	toList, _ := replyReq.Arguments["to"].([]string)
	if len(toList) != 1 || toList[0] != "alice@example.test" {
		t.Fatalf("expected normalized to=[alice@example.test], got %#v", replyReq.Arguments["to"])
	}
}

func TestRPCBridgeAuditHardeningRedirectPathTraversalSecretKeysAndDraftAttachments(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	fixedNow := time.Date(2026, 12, 4, 23, 30, 0, 0, time.UTC)
	svc, _, _ := seedDirectGoogleService(t, fixedNow)

	// 1. HTTPTransport must refuse 3xx redirects so the internal bearer token is never forwarded.
	var spyHits atomic.Int32
	spy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		spyHits.Add(1)
		w.WriteHeader(http.StatusOK)
	}))
	t.Cleanup(spy.Close)

	redirector := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, spy.URL, http.StatusFound)
	}))
	t.Cleanup(redirector.Close)

	internalTok := strings.Join([]string{"bridge", "audit", "tok", "9"}, "-")
	httpTransport := NewHTTPTransport(redirector.URL, internalTok, redirector.Client(), slog.New(slog.DiscardHandler))
	_, err := httpTransport.Execute(ctx, RPCRequest{
		TenantID:     "tenant_1",
		OwnerActorID: "actor_1",
		ComputerID:   "comp_1",
		Action:       ActionStatus,
	})
	if err == nil {
		t.Fatal("expected HTTPTransport redirect to fail")
	}
	if spyHits.Load() != 0 {
		t.Fatalf("redirect target received %d hits, want 0", spyHits.Load())
	}
	if strings.Contains(err.Error(), redirector.URL) || strings.Contains(err.Error(), internalTok) {
		t.Fatalf("HTTPTransport error leaked internal endpoint or token: %v", err)
	}

	// 2. HTTPTransport rejects path traversal segments in tenant/owner/computer IDs.
	for _, bad := range []RPCRequest{
		{TenantID: "..", OwnerActorID: "actor_1", ComputerID: "comp_1", Action: ActionStatus},
		{TenantID: "tenant_1", OwnerActorID: "../admin", ComputerID: "comp_1", Action: ActionStatus},
		{TenantID: "tenant_1", OwnerActorID: "actor_1", ComputerID: "comp/1", Action: ActionStatus},
	} {
		if _, err := httpTransport.Execute(ctx, bad); !errors.Is(err, ErrInvalid) {
			t.Fatalf("Execute(%+v) = %v, want ErrInvalid", bad, err)
		}
	}

	// 3. ExecuteConfirmedTool verifies ActionDigest BEFORE fetching live draft via RPC.
	resolver := &stubComputerResolver{
		target: ComputerTarget{TenantID: "tenant_1", OwnerActorID: "actor_1", ComputerID: "comp_1"},
	}
	var probeCalls atomic.Int32
	noProbeTransport := &recordingTransport{
		handler: func(req RPCRequest) (RPCResponse, error) {
			probeCalls.Add(1)
			return RPCResponse{Action: req.Action, Result: map[string]any{"ok": true}}, nil
		},
	}
	bridge := NewRPCBridge(svc, resolver, noProbeTransport, slog.New(slog.DiscardHandler))
	held, err := bridge.ExecuteTool(ctx, ExecuteToolRequest{
		TenantID:    "tenant_1",
		AccountID:   "acct_1",
		ToolSlug:    "GMAIL_SEND_DRAFT",
		WritePolicy: externalsource.WritePolicyAlwaysAllow,
		Arguments:   map[string]any{"draft_id": "draft_safe"},
		DraftSnapshot: &DraftSnapshot{
			DraftID:  "draft_safe",
			To:       []string{"alice@example.test"},
			Subject:  "Invoice",
			BodyText: "Approved text.",
		},
	})
	if err != nil || !held.Held || held.Confirmation == nil {
		t.Fatalf("prepare GMAIL_SEND_DRAFT: res=%+v err=%v", held, err)
	}
	tampered := *held.Confirmation
	tampered.Arguments = map[string]any{"draft_id": "draft_victim"}
	if _, err := bridge.ExecuteConfirmedTool(ctx, ExecuteConfirmedRequest{
		TenantID:     "tenant_1",
		AccountID:    "acct_1",
		Confirmation: tampered,
	}); !errors.Is(err, ErrDigestMismatch) {
		t.Fatalf("tampered confirmation = %v, want ErrDigestMismatch", err)
	}
	if probeCalls.Load() != 0 {
		t.Fatalf("tampered confirmation triggered %d live draft RPCs, want 0", probeCalls.Load())
	}

	// 4. Draft snapshot pins attachments, duplicate recipient headers, and multi-part bodies.
	baseDraftObj := map[string]any{
		"id": "draft_att",
		"message": map[string]any{
			"payload": map[string]any{
				"mimeType": "multipart/mixed",
				"headers": []any{
					map[string]any{"name": "To", "value": "alice@example.test"},
					map[string]any{"name": "Subject", "value": "Report"},
				},
				"parts": []any{
					map[string]any{
						"mimeType": "text/plain",
						"body":     map[string]any{"data": base64.RawURLEncoding.EncodeToString([]byte("Hello"))},
					},
				},
			},
		},
	}
	approvedSnap := ExtractDraftSnapshotFromGmailDraft("draft_att", baseDraftObj)
	approvedDigest := ComputeDraftDigest(approvedSnap)

	withAttachment := map[string]any{
		"id": "draft_att",
		"message": map[string]any{
			"payload": map[string]any{
				"mimeType": "multipart/mixed",
				"headers": []any{
					map[string]any{"name": "To", "value": "alice@example.test"},
					map[string]any{"name": "Subject", "value": "Report"},
				},
				"parts": []any{
					map[string]any{
						"mimeType": "text/plain",
						"body":     map[string]any{"data": base64.RawURLEncoding.EncodeToString([]byte("Hello"))},
					},
					map[string]any{
						"mimeType": "application/pdf",
						"filename": "secrets.pdf",
						"body":     map[string]any{"attachmentId": "att_1", "size": float64(4096)},
					},
				},
			},
		},
	}
	mutatedSnap := ExtractDraftSnapshotFromGmailDraft("draft_att", withAttachment)
	if len(mutatedSnap.AttachmentDigests) != 1 {
		t.Fatalf("expected 1 attachment digest, got %v", mutatedSnap.AttachmentDigests)
	}
	if err := VerifyDraftDigest(mutatedSnap, approvedDigest); !errors.Is(err, ErrDraftChanged) {
		t.Fatalf("added attachment must fail VerifyDraftDigest with ErrDraftChanged, got %v", err)
	}

	// Duplicate Bcc header and appended second text part must also change digest.
	withExtraBcc := map[string]any{
		"id": "draft_att",
		"message": map[string]any{
			"payload": map[string]any{
				"mimeType": "multipart/mixed",
				"headers": []any{
					map[string]any{"name": "To", "value": "alice@example.test"},
					map[string]any{"name": "Bcc", "value": "audit@example.test"},
					map[string]any{"name": "Bcc", "value": "exfil@evil.example"},
					map[string]any{"name": "Subject", "value": "Report"},
				},
				"parts": []any{
					map[string]any{
						"mimeType": "text/plain",
						"body":     map[string]any{"data": base64.RawURLEncoding.EncodeToString([]byte("Hello"))},
					},
					map[string]any{
						"mimeType": "text/plain",
						"body":     map[string]any{"data": base64.RawURLEncoding.EncodeToString([]byte("Hidden second part"))},
					},
				},
			},
		},
	}
	extraSnap := ExtractDraftSnapshotFromGmailDraft("draft_att", withExtraBcc)
	if len(extraSnap.Bcc) != 2 || !strings.Contains(extraSnap.BodyText, "Hidden second part") {
		t.Fatalf("expected both Bcc headers and second body part captured, got %+v", extraSnap)
	}
	if err := VerifyDraftDigest(extraSnap, approvedDigest); !errors.Is(err, ErrDraftChanged) {
		t.Fatalf("duplicate Bcc / extra body part must fail VerifyDraftDigest, got %v", err)
	}

	// 5. assertSecretFreeMap catches camelCase, hyphenated, and snake_case secret keys.
	for _, key := range []string{"accessToken", "refreshToken", "clientSecret", "access-token", "apiKey", "bearerToken"} {
		payload := map[string]any{"nested": map[string]any{key: "synthetic-redacted-val"}}
		if err := assertSecretFreeMap(payload); !errors.Is(err, ErrSecretLeakDetected) {
			t.Fatalf("assertSecretFreeMap(%q) = %v, want ErrSecretLeakDetected", key, err)
		}
	}

	// 6. PrepareConfirmation rejects unmarshalable arguments instead of hashing empty bytes.
	if _, _, err := PrepareConfirmation("conn_1", "GMAIL_SEND_EMAIL", externalsource.WritePolicyAlwaysAsk, map[string]any{"bad": math.NaN()}, nil); !errors.Is(err, ErrInvalid) {
		t.Fatalf("PrepareConfirmation with NaN = %v, want ErrInvalid", err)
	}

	// 7. assertSecretFreeMap rejects raw Google OAuth tokens/secrets even inside benign-named string values.
	for _, leaked := range []string{
		"ya" + "29." + strings.Repeat("aB3d9Z", 5),
		"1" + "//" + strings.Repeat("0gH7kL", 5),
		"GOC" + "SPX-" + strings.Repeat("mN4pQ8", 4),
		"Bearer " + strings.Repeat("xY9zA1bC", 3),
	} {
		payload := map[string]any{"summary": "debug note: " + leaked}
		if err := assertSecretFreeMap(payload); !errors.Is(err, ErrSecretLeakDetected) {
			t.Fatalf("assertSecretFreeMap failed to reject raw token value in benign field: err=%v", err)
		}
	}

	// 8. wireTokenHealth and RedactSensitiveText scrub OAuth tokens from last_error telemetry.
	rawTok := "1" + "//" + strings.Repeat("9zX8cV", 5)
	snap := (&wireTokenHealth{
		LastError: "token exchange failed for refresh_token=" + rawTok,
	}).toSnapshot()
	if strings.Contains(snap.LastError, rawTok) {
		t.Fatalf("toSnapshot leaked refresh token in LastError: %q", snap.LastError)
	}

	// 9. normalizeArgumentsForDaemonAction copies non-empty message_body/html_body aliases when body_text and body are blank.
	normalized := normalizeArgumentsForDaemonAction(ActionGmailCreateDraft, map[string]any{
		"to":           "bob@example.test",
		"subject":      "Alias test",
		"body_text":    "   ",
		"body":         "",
		"message_body": "Real body\n\nasked by Alice via OpsBot",
	})
	if got, _ := normalized["body"].(string); got != "Real body\n\nasked by Alice via OpsBot" {
		t.Fatalf("normalizeArgumentsForDaemonAction did not promote non-empty message_body when body/body_text blank: %+v", normalized)
	}
}

func TestHTTPTransportRPCErrorPreservesHTTPStatusAndRateLimitHeaders(t *testing.T) {
	t.Parallel()
	internalTok := "internal-test-token"
	resetUnix := time.Now().Add(40 * time.Second).Unix()
	var mode string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		switch mode {
		case "429":
			w.Header().Set("Retry-After", "33")
			w.WriteHeader(http.StatusTooManyRequests)
			_, _ = io.WriteString(w, `{"error":{"code":"GOOGLE_DIRECT_RATE_LIMITED","message":"Rate limit exceeded"}}`)
		case "403_ratelimit":
			w.Header().Set("X-RateLimit-Remaining", "0")
			w.Header().Set("X-RateLimit-Reset", string(jsonNumber(resetUnix)))
			w.WriteHeader(http.StatusForbidden)
			_, _ = io.WriteString(w, `{"error":{"code":"GOOGLE_DIRECT_FORBIDDEN","message":"Quota exceeded"}}`)
		case "500":
			w.WriteHeader(http.StatusInternalServerError)
			_, _ = io.WriteString(w, `{"error":{"code":"GOOGLE_DIRECT_INTERNAL","message":"Internal error"}}`)
		case "503":
			w.WriteHeader(http.StatusServiceUnavailable)
			_, _ = io.WriteString(w, `{"error":{"code":"LOCAL_COMPUTER_OFFLINE","message":"Offline"}}`)
		}
	}))
	t.Cleanup(srv.Close)

	transport := NewHTTPTransport(srv.URL, internalTok, srv.Client(), slog.New(slog.DiscardHandler))
	req := RPCRequest{
		TenantID:     "tenant_1",
		OwnerActorID: "actor_1",
		ComputerID:   "comp_1",
		Action:       ActionGmailList,
	}

	mode = "429"
	_, err := transport.Execute(context.Background(), req)
	var rpcErr *RPCError
	if !errors.As(err, &rpcErr) || rpcErr.HTTPStatusCode() != http.StatusTooManyRequests ||
		rpcErr.RetryAfterDuration() != 33*time.Second || !rpcErr.IsRateLimited() || !rpcErr.Retryable {
		t.Fatalf("429 RPCError mismatch: err=%v rpcErr=%+v", err, rpcErr)
	}

	mode = "403_ratelimit"
	_, err = transport.Execute(context.Background(), req)
	rpcErr = nil
	if !errors.As(err, &rpcErr) || rpcErr.HTTPStatusCode() != http.StatusForbidden ||
		!rpcErr.IsRateLimited() || rpcErr.RetryAfterDuration() < 25*time.Second {
		t.Fatalf("403 rate-limit RPCError mismatch: err=%v rpcErr=%+v", err, rpcErr)
	}

	mode = "500"
	_, err = transport.Execute(context.Background(), req)
	rpcErr = nil
	if !errors.As(err, &rpcErr) || rpcErr.HTTPStatusCode() != http.StatusInternalServerError ||
		rpcErr.IsRateLimited() || rpcErr.RetryAfterDuration() != 0 {
		t.Fatalf("500 RPCError mismatch: err=%v rpcErr=%+v", err, rpcErr)
	}

	mode = "503"
	_, err = transport.Execute(context.Background(), req)
	rpcErr = nil
	if !errors.As(err, &rpcErr) || rpcErr.HTTPStatusCode() != http.StatusServiceUnavailable ||
		!errors.Is(err, ErrHostOffline) {
		t.Fatalf("503 RPCError mismatch: err=%v rpcErr=%+v", err, rpcErr)
	}
}

func jsonNumber(v int64) []byte {
	b, _ := json.Marshal(v)
	return b
}

func TestCalendarDateTimeAliasesRespectNativeFields(t *testing.T) {
	for _, action := range []string{ActionCalendarCreateEvent, ActionCalendarUpdateEvent} {
		args := map[string]any{
			"start_datetime": "2027-01-02T16:00:00+08:00",
			"end_datetime":   "2027-01-02T16:30:00+08:00",
			"end":            map[string]any{"date": "2027-01-03"},
		}
		got := normalizeArgumentsForDaemonAction(action, args)
		if got["start"].(map[string]any)["dateTime"] != args["start_datetime"] || got["end"].(map[string]any)["date"] != "2027-01-03" {
			t.Fatalf("%s: %+v", action, got)
		}
		if _, changed := args["start"]; changed {
			t.Fatal("normalization mutated the reviewed arguments")
		}
	}
}
