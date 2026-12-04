package api_test

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/testutil"
)

func TestTLSSPKIPinningAndMITMRejection(t *testing.T) {
	srv, err := testutil.NewFakeServer(true)
	if err != nil {
		t.Fatalf("NewFakeServer(true): %v", err)
	}
	defer srv.Close()

	// Valid SPKI pin succeeds over TLS 1.3.
	client, err := api.NewClient(api.ClientConfig{
		BaseURL:        srv.URL,
		Mode:           api.AuthModeCompanion,
		Token:          srv.ValidToken,
		TLSFingerprint: srv.Fingerprint,
	})
	if err != nil {
		t.Fatalf("NewClient: %v", err)
	}
	info, err := client.GetCompanionInfo(context.Background())
	if err != nil {
		t.Fatalf("GetCompanionInfo with valid pin: %v", err)
	}
	if info.HostID != srv.HostID || info.TLSFingerprint != srv.Fingerprint {
		t.Fatalf("unexpected info: %+v", info)
	}
	if srv.ObservedOrigin != 0 || srv.ObservedSecFetch != 0 {
		t.Fatalf("client sent forbidden browser CSRF headers: origin=%d secFetch=%d", srv.ObservedOrigin, srv.ObservedSecFetch)
	}

	// Wrong SPKI pin fails handshake with ErrTLSFingerprintMismatch.
	wrongSum := sha256.Sum256([]byte("wrong-spki-pin"))
	wrongFP := base64.RawURLEncoding.EncodeToString(wrongSum[:])
	badPinClient, err := api.NewClient(api.ClientConfig{
		BaseURL:        srv.URL,
		Mode:           api.AuthModeCompanion,
		Token:          srv.ValidToken,
		TLSFingerprint: wrongFP,
	})
	if err != nil {
		t.Fatalf("NewClient bad pin: %v", err)
	}
	if _, err := badPinClient.GetCompanionInfo(context.Background()); !errors.Is(err, api.ErrTLSFingerprintMismatch) {
		t.Fatalf("expected ErrTLSFingerprintMismatch for wrong pin, got %v", err)
	}

	// MITM attack: second TLS server with a distinct ECDSA cert must be rejected by the pinned client.
	mitmSrv, err := testutil.NewFakeServer(true)
	if err != nil {
		t.Fatalf("NewFakeServer MITM: %v", err)
	}
	defer mitmSrv.Close()
	mitmClient, err := api.NewClient(api.ClientConfig{
		BaseURL:        mitmSrv.URL,
		Mode:           api.AuthModeCompanion,
		Token:          srv.ValidToken,
		TLSFingerprint: srv.Fingerprint, // pinned to original Desktop host
	})
	if err != nil {
		t.Fatalf("NewClient MITM: %v", err)
	}
	if _, err := mitmClient.GetCompanionInfo(context.Background()); !errors.Is(err, api.ErrTLSFingerprintMismatch) {
		t.Fatalf("expected ErrTLSFingerprintMismatch against MITM cert, got %v", err)
	}
}

func TestPlainHTTPPolicyEnforcement(t *testing.T) {
	if _, err := api.NewClient(api.ClientConfig{
		BaseURL:        "http://127.0.0.1:48210",
		AllowPlainHTTP: false,
	}); !errors.Is(err, api.ErrPlainHTTPDisallowed) {
		t.Fatalf("expected ErrPlainHTTPDisallowed, got %v", err)
	}
}

func TestCompanionPairingStatusRotateUnpairAndEndpoints(t *testing.T) {
	srv, err := testutil.NewFakeServer(true)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	defer srv.Close()

	// TOFU probe for PIN pairing verifies observed SPKI matches /companion/v1/info.
	tofu, err := api.ProbeCompanionTOFU(context.Background(), srv.URL, false)
	if err != nil {
		t.Fatalf("ProbeCompanionTOFU: %v", err)
	}
	if tofu.ShortCode != srv.ShortCode || tofu.ObservedFingerprint != srv.Fingerprint {
		t.Fatalf("unexpected TOFU result: %+v", tofu)
	}

	var latestToken string
	client, err := api.NewClient(api.ClientConfig{
		BaseURL:        srv.URL,
		Mode:           api.AuthModeNone,
		TLSFingerprint: tofu.ObservedFingerprint,
		OnTokenChanged: func(tok string) { latestToken = tok },
	})
	if err != nil {
		t.Fatalf("NewClient: %v", err)
	}

	pairResp, err := client.Pair(context.Background(), api.PairRequest{
		PIN:        srv.PairPIN,
		DeviceName: "Alex iPhone",
	})
	if err != nil {
		t.Fatalf("Pair: %v", err)
	}
	if pairResp.Token != srv.ValidToken || latestToken != srv.ValidToken {
		t.Fatalf("unexpected pair token: resp=%q cb=%q", pairResp.Token, latestToken)
	}

	st, err := client.GetCompanionStatus(context.Background())
	if err != nil {
		t.Fatalf("GetCompanionStatus: %v", err)
	}
	if st.RuntimeState != "ready" || st.ComputerID != "comp_mac_1" {
		t.Fatalf("unexpected companion status: %+v", st)
	}

	// Verify typed endpoints across all 5 tabs.
	ctx := context.Background()
	me, err := client.GetMe(ctx)
	if err != nil || me.Account.Email != "alex@linger.dev" {
		t.Fatalf("GetMe: %+v (%v)", me, err)
	}
	rooms, err := client.ListRooms(ctx, srv.TenantID, 50, "")
	if err != nil || len(rooms.Items) != 1 {
		t.Fatalf("ListRooms: %+v (%v)", rooms, err)
	}
	msgs, err := client.ListMessages(ctx, "room_general", 50, "")
	if err != nil || len(msgs.Items) != 2 {
		t.Fatalf("ListMessages: %+v (%v)", msgs, err)
	}
	created, err := client.CreateMessage(ctx, "room_general", api.CreateMessageRequest{RawMessage: "Ship it"}, "idem-1")
	if err != nil || created.RawMessage != "Ship it" {
		t.Fatalf("CreateMessage: %+v (%v)", created, err)
	}
	decided, err := client.DecideDecision(ctx, "dec_1", api.DecisionRequest{Decision: "approve", ExpectedVersion: 1})
	if err != nil || decided.Card == nil || decided.Card.Status != "approved" {
		t.Fatalf("DecideDecision: %+v (%v)", decided, err)
	}
	if runs, err := client.ListRoomRunStatuses(ctx, "room_general"); err != nil || len(runs) != 1 {
		t.Fatalf("ListRoomRunStatuses: %+v (%v)", runs, err)
	}
	if wis, err := client.ListWorkItems(ctx, srv.TenantID, "", 20, ""); err != nil || len(wis.Items) != 1 {
		t.Fatalf("ListWorkItems: %+v (%v)", wis, err)
	}
	if rts, err := client.ListRoomRoutines(ctx, "room_general"); err != nil || len(rts) != 1 {
		t.Fatalf("ListRoomRoutines: %+v (%v)", rts, err)
	}
	if notes, err := client.ListPocketNotes(ctx, srv.TenantID, 10, ""); err != nil || len(notes.Items) != 1 {
		t.Fatalf("ListPocketNotes: %+v (%v)", notes, err)
	}
	if docs, err := client.ListLibraryDocuments(ctx, 20, ""); err != nil || len(docs.Items) != 1 {
		t.Fatalf("ListLibraryDocuments: %+v (%v)", docs, err)
	}
	if models, err := client.GetLocalComputerModels(ctx, srv.TenantID, "comp_mac_1"); err != nil || len(models.Models) != 1 {
		t.Fatalf("GetLocalComputerModels: %+v (%v)", models, err)
	}
	if vp, err := client.GetVoiceMediaPolicy(ctx, srv.TenantID); err != nil || !vp.VoiceMediaSupported {
		t.Fatalf("GetVoiceMediaPolicy: %+v (%v)", vp, err)
	}

	// Token rotate updates active Bearer token and keeps requests working.
	rot, err := client.RotateCompanionToken(ctx)
	if err != nil || rot.Token == pairResp.Token {
		t.Fatalf("RotateCompanionToken: %+v (%v)", rot, err)
	}
	if _, err := client.GetCompanionStatus(ctx); err != nil {
		t.Fatalf("GetCompanionStatus after rotate: %v", err)
	}

	// Unpair invalidates the token immediately.
	unpair, err := client.UnpairCompanion(ctx)
	if err != nil || !unpair.Unpaired {
		t.Fatalf("UnpairCompanion: %+v (%v)", unpair, err)
	}
	if _, err := client.GetCompanionStatus(ctx); !errors.Is(err, api.ErrUnauthorized) {
		t.Fatalf("expected ErrUnauthorized after unpair, got %v", err)
	}
}

func TestDirectTeamHubLoginRenewAndFailover(t *testing.T) {
	srv, err := testutil.NewFakeServer(false)
	if err != nil {
		t.Fatalf("NewFakeServer(false): %v", err)
	}
	defer srv.Close()

	var capturedCookie string
	client, err := api.NewClient(api.ClientConfig{
		BaseURL:        "http://127.0.0.1:1", // unreachable LAN
		FallbackURL:    srv.URL,              // reachable fallback
		Mode:           api.AuthModeDirect,
		AllowPlainHTTP: true,
		OnTokenChanged: func(tok string) { capturedCookie = tok },
	})
	if err != nil {
		t.Fatalf("NewClient: %v", err)
	}
	res, err := client.ProbeAndSelectEndpoint(context.Background(), 200*time.Millisecond)
	if err != nil {
		t.Fatalf("ProbeAndSelectEndpoint: %v", err)
	}
	if res.Target.Via != "fallback" || client.BaseURL() != srv.URL {
		t.Fatalf("expected fallback selection, got %+v / %s", res, client.BaseURL())
	}

	sess, err := client.Login(context.Background(), "alex@linger.dev", "linger-pass")
	if err != nil {
		t.Fatalf("Login: %v", err)
	}
	if sess.Identity.Account.Email != "alex@linger.dev" || capturedCookie == "" {
		t.Fatalf("unexpected login session=%+v cookie=%q", sess, capturedCookie)
	}

	oldCookie := capturedCookie
	if _, err := client.RenewSession(context.Background()); err != nil {
		t.Fatalf("RenewSession: %v", err)
	}
	if capturedCookie == oldCookie {
		t.Fatal("expected RenewSession to capture rotated session cookie")
	}
	if err := client.Logout(context.Background()); err != nil {
		t.Fatalf("Logout: %v", err)
	}
	if client.Token() != "" {
		t.Fatal("expected token cleared after Logout")
	}
}

func TestAPIErrorAndClientNilSafetyAndEndpointValidation(t *testing.T) {
	var nilErr *api.APIError
	if got := nilErr.Error(); got != "" {
		t.Fatalf("(*APIError)(nil).Error() = %q, want empty", got)
	}
	var nilClient *api.Client
	nilClient.CloseIdleConnections()
	if err := nilClient.Close(); err != nil {
		t.Fatalf("(*Client)(nil).Close() = %v", err)
	}

	badBaseURLs := []string{
		"https://",
		"https:///only-path",
		"https://user:secret@host.example.com",
		"https://host.example.com?token=abc",
		"https://host.example.com#frag",
		"https://host.example.com\r\nX-Test: 1",
		"ftp://host.example.com",
	}
	for _, raw := range badBaseURLs {
		if _, err := api.NewClient(api.ClientConfig{BaseURL: raw, AllowPlainHTTP: true}); err == nil {
			t.Errorf("NewClient(%q) succeeded unexpectedly", raw)
		}
	}
}

func TestRequestPathAuthorityHijackAndCredentialRedaction(t *testing.T) {
	var hits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		// Echo sensitive headers back in a 500 error body to test redaction.
		w.WriteHeader(http.StatusInternalServerError)
		_, _ = w.Write([]byte(`{"error":{"code":"UPSTREAM_ERR","message":"failed auth Bearer super_secret_bearer_token_999 cookie teamhub_session=sess_secret_val token lmc_secretcompaniontoken123456 url https://alice:hunter2@host.local/?api_key=key_secret_99"}}`))
	}))
	defer srv.Close()

	client, err := api.NewClient(api.ClientConfig{
		BaseURL:        srv.URL,
		Mode:           api.AuthModeCompanion,
		Token:          "lmc_secretcompaniontoken123456",
		AllowPlainHTTP: true,
	})
	if err != nil {
		t.Fatalf("NewClient: %v", err)
	}
	defer func() { _ = client.Close() }()

	// Authority-hijacking and malformed paths must be rejected before any HTTP call.
	for _, badPath := range []string{
		"",
		"@evil.example.com/steal",
		".evil.example.com/steal",
		"//evil.example.com/steal",
		"/\\evil.example.com/steal",
		"/v0/me\r\nX-Injected: 1",
	} {
		if err := client.DoJSON(context.Background(), http.MethodGet, badPath, nil, nil); err == nil {
			t.Errorf("DoJSON(%q) succeeded unexpectedly", badPath)
		}
		if _, _, err := client.DoBytes(context.Background(), http.MethodGet, badPath, nil, nil); err == nil {
			t.Errorf("DoBytes(%q) succeeded unexpectedly", badPath)
		}
		if resp, err := client.OpenSSE(context.Background(), badPath); err == nil {
			_ = resp.Body.Close()
			t.Errorf("OpenSSE(%q) succeeded unexpectedly", badPath)
		}
	}
	if hits.Load() != 0 {
		t.Fatalf("malformed paths must not reach network, hits=%d", hits.Load())
	}

	// Upstream error echoing secrets must be redacted in both APIError and PresentError.
	err = client.DoJSON(context.Background(), http.MethodGet, "/v0/me", nil, nil)
	if err == nil {
		t.Fatal("expected 500 error")
	}
	presented := api.PresentError(err)
	for _, leak := range []string{
		"super_secret_bearer_token_999",
		"sess_secret_val",
		"lmc_secretcompaniontoken123456",
		"hunter2",
		"key_secret_99",
	} {
		if strings.Contains(err.Error(), leak) {
			t.Errorf("APIError.Error() leaked %q: %s", leak, err.Error())
		}
		if strings.Contains(presented, leak) {
			t.Errorf("PresentError() leaked %q: %s", leak, presented)
		}
	}
}

func TestRequestPushGrantRejectsPlainHTTPAndRedirects(t *testing.T) {
	// Plain HTTP to non-loopback host must be rejected.
	if _, err := api.RequestPushGrant(context.Background(), nil, "http://relay.example.com", "ExpoPushToken[abc]", "0123456789abcdef0123456789abcdef", "en"); err == nil {
		t.Fatal("expected plain HTTP non-loopback push service URL rejected")
	}
	// Embedded credentials in push service URL must be rejected.
	if _, err := api.RequestPushGrant(context.Background(), nil, "https://user:pass@relay.example.com", "ExpoPushToken[abc]", "0123456789abcdef0123456789abcdef", "en"); err == nil {
		t.Fatal("expected userinfo push service URL rejected")
	}

	// Redirect must NOT be followed so expo_token is never forwarded to another host.
	var targetHits atomic.Int32
	evilTarget := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		targetHits.Add(1)
		_, _ = w.Write([]byte(`{"grant":"stolen","expires_at":"2026-12-31T00:00:00Z"}`))
	}))
	defer evilTarget.Close()

	redirector := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, evilTarget.URL+"/v1/push/grants", http.StatusTemporaryRedirect)
	}))
	defer redirector.Close()

	if _, err := api.RequestPushGrant(context.Background(), redirector.Client(), redirector.URL, "ExpoPushToken[secret]", "0123456789abcdef0123456789abcdef", "en"); err == nil {
		t.Fatal("expected redirect response to fail without following")
	}
	if targetHits.Load() != 0 {
		t.Fatalf("redirect target must never receive push token, hits=%d", targetHits.Load())
	}
}

func TestTelemetrySSEStreamCancellationAndSizeCap(t *testing.T) {
	// 1. Oversized multi-line SSE data event (>2 MiB) fails closed without unbounded buffering.
	bigSSESrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		w.WriteHeader(http.StatusOK)
		chunk := "data: " + strings.Repeat("x", 64*1024) + "\n"
		for range 40 {
			_, _ = w.Write([]byte(chunk))
		}
		_, _ = w.Write([]byte("\n"))
	}))
	defer bigSSESrv.Close()

	client, err := api.NewClient(api.ClientConfig{
		BaseURL:        bigSSESrv.URL,
		Mode:           api.AuthModeCompanion,
		Token:          "lmc_test_sse_token_123456",
		AllowPlainHTTP: true,
	})
	if err != nil {
		t.Fatalf("NewClient: %v", err)
	}
	defer func() { _ = client.Close() }()

	if err := client.StreamLocalComputerSystemTelemetry(context.Background(), "t_1", "comp_1", func(api.SystemTelemetryView) bool {
		return true
	}); err == nil || !strings.Contains(err.Error(), "exceeds safety limit") {
		t.Fatalf("expected SSE size-limit error, got %v", err)
	}

	// 2. Context cancellation unblocks an idle SSE stream promptly without leaking body/goroutine.
	streamStarted := make(chan struct{})
	blockCh := make(chan struct{})
	defer close(blockCh)
	idleSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(": keepalive\n\n"))
		if f, ok := w.(http.Flusher); ok {
			f.Flush()
		}
		select {
		case <-streamStarted:
		default:
			close(streamStarted)
		}
		select {
		case <-r.Context().Done():
		case <-blockCh:
		}
	}))
	defer idleSrv.Close()

	idleClient, err := api.NewClient(api.ClientConfig{
		BaseURL:        idleSrv.URL,
		Mode:           api.AuthModeCompanion,
		Token:          "lmc_test_sse_token_654321",
		AllowPlainHTTP: true,
	})
	if err != nil {
		t.Fatalf("NewClient idle: %v", err)
	}
	defer func() { _ = idleClient.Close() }()

	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() {
		done <- idleClient.StreamLocalComputerSystemTelemetry(ctx, "t_1", "comp_1", func(api.SystemTelemetryView) bool {
			return true
		})
	}()
	<-streamStarted
	cancel()
	select {
	case err := <-done:
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("expected context.Canceled on idle SSE cancel, got %v", err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("StreamLocalComputerSystemTelemetry hung after context cancel")
	}
}

func TestClientConcurrentTokenHostSwitchAndTOFURaceSafe(t *testing.T) {
	srv1, err := testutil.NewFakeServer(true)
	if err != nil {
		t.Fatalf("NewFakeServer 1: %v", err)
	}
	defer srv1.Close()

	// Concurrent ProbeCompanionTOFU calls must have zero data races on observedFP.
	var tofuWG sync.WaitGroup
	for range 4 {
		tofuWG.Add(1)
		go func() {
			defer tofuWG.Done()
			res, err := api.ProbeCompanionTOFU(context.Background(), srv1.URL, false)
			if err != nil {
				t.Errorf("ProbeCompanionTOFU: %v", err)
				return
			}
			if res.ObservedFingerprint != srv1.Fingerprint {
				t.Errorf("TOFU fp = %q, want %q", res.ObservedFingerprint, srv1.Fingerprint)
			}
		}()
	}
	tofuWG.Wait()

	// Concurrent SetToken, ProbeAndSelectEndpoint, DoJSON, and AuthenticatedHTTPClient under -race.
	client, err := api.NewClient(api.ClientConfig{
		BaseURL:        srv1.URL,
		FallbackURL:    srv1.URL,
		Mode:           api.AuthModeCompanion,
		Token:          srv1.ValidToken,
		TLSFingerprint: srv1.Fingerprint,
	})
	if err != nil {
		t.Fatalf("NewClient: %v", err)
	}
	defer func() { _ = client.Close() }()

	authHTTP := client.AuthenticatedHTTPClient()
	var wg sync.WaitGroup
	for i := range 6 {
		wg.Add(1)
		go func(id int) {
			defer wg.Done()
			ctx := context.Background()
			for j := range 10 {
				switch (id + j) % 4 {
				case 0:
					client.SetToken(srv1.ValidToken)
				case 1:
					_, _ = client.ProbeAndSelectEndpoint(ctx, 500*time.Millisecond)
				case 2:
					_, _ = client.GetCompanionInfo(ctx)
				case 3:
					req, reqErr := http.NewRequestWithContext(ctx, http.MethodGet, client.BaseURL()+"/companion/v1/info", nil)
					if reqErr == nil {
						if resp, doErr := authHTTP.Do(req); doErr == nil {
							_ = resp.Body.Close()
						}
					}
				}
				_ = client.ActiveEndpoint()
				_ = client.ActiveRouteTier()
			}
		}(i)
	}
	wg.Wait()
}
