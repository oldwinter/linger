package googleoauth

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
	"unicode/utf8"
)

// TestHardeningErrorRedactionAndUTF8Truncation verifies that upstream error
// bodies echoing Google tokens/secrets or multi-byte UTF-8 never leak secrets,
// never emit raw control characters, and never split UTF-8 code points.
func TestHardeningErrorRedactionAndUTF8Truncation(t *testing.T) {
	accessTok := "ya29." + syntheticSecret("a0AfB", "secretAccess", "99887766")
	refreshTok := "1//" + syntheticSecret("0gSecret", "RefreshTok", "55443322")
	clientSec := "GOCSPX-" + syntheticSecret("SecretClient", "Key", "11223344")
	authCode := syntheticSecret("4/0ASecret", "AuthCode", "778899")
	bearerTok := syntheticSecret("custom", "bearer", "leak", "001")

	cases := []struct {
		name    string
		status  int
		body    string
		secrets []string
	}{
		{
			name:    "raw proxy echo with Bearer and form tokens",
			status:  http.StatusBadGateway,
			body:    "upstream failed: Authorization: Bearer " + bearerTok + " refresh_token=" + refreshTok + "&client_secret=" + clientSec + "&code=" + authCode,
			secrets: []string{bearerTok, refreshTok, clientSec, authCode},
		},
		{
			name:    "oauth json error_description echoing google token prefixes",
			status:  http.StatusBadRequest,
			body:    `{"error":"invalid_grant","error_description":"rejected token ` + accessTok + ` with secret ` + clientSec + `"}`,
			secrets: []string{accessTok, clientSec},
		},
		{
			name:    "raw json body with secret fields",
			status:  http.StatusInternalServerError,
			body:    `{"debug":{"access_token":"` + accessTok + `","refresh_token":"` + refreshTok + `","client_secret":"` + clientSec + `"}}`,
			secrets: []string{accessTok, refreshTok, clientSec},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			apiErr := parseGoogleAPIError("oauth2", tc.status, []byte(tc.body))
			formatted := apiErr.Error()
			for _, secret := range tc.secrets {
				if strings.Contains(formatted, secret) || strings.Contains(apiErr.Message, secret) {
					t.Fatalf("APIError leaked secret %q in %q", secret, formatted)
				}
			}
			if !strings.Contains(apiErr.Message, "[REDACTED]") {
				t.Fatalf("expected [REDACTED] placeholder in %q", apiErr.Message)
			}
		})
	}

	t.Run("UTF8 rune boundary truncation and control char stripping", func(t *testing.T) {
		// Leading 1-byte 'a' + 200 2-byte runes ensures byte index 300 lands mid-rune.
		multiByte := "a" + strings.Repeat("\u00e9", 200) + "\x00\x1b[31m"
		truncated := truncateErrorText(multiByte)
		if !utf8.ValidString(truncated) {
			t.Fatalf("truncateErrorText split a multi-byte UTF-8 rune: %q", truncated)
		}
		ctrlOnly := "hello\x00\x1bworld"
		if got := truncateErrorText(ctrlOnly); strings.ContainsAny(got, "\x00\x1b") {
			t.Fatalf("truncateErrorText retained raw control characters: %q", got)
		}
	})

	t.Run("Disconnect RevokeWarning redacts echoed tokens", func(t *testing.T) {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.WriteHeader(http.StatusBadGateway)
			_, _ = io.WriteString(w, "proxy error for token="+refreshTok+" Authorization: Bearer "+accessTok)
		}))
		t.Cleanup(srv.Close)

		ep, err := TestEndpoints(Endpoints{RevokeURL: srv.URL + "/revoke"})
		if err != nil {
			t.Fatalf("TestEndpoints: %v", err)
		}
		store := NewFileStore(t.TempDir(), WithPrivateFSOnly())
		if err := store.Save(context.Background(), Record{
			Credentials: Credentials{ClientID: "123456789012-err.apps.googleusercontent.com", Scopes: DefaultScopes()},
			Token:       TokenSet{AccessToken: accessTok, RefreshToken: refreshTok},
		}); err != nil {
			t.Fatalf("Save: %v", err)
		}
		mgr, err := NewManager(store, WithEndpoints(ep))
		if err != nil {
			t.Fatalf("NewManager: %v", err)
		}
		disc, err := mgr.Disconnect(context.Background(), true)
		if err != nil {
			t.Fatalf("Disconnect: %v", err)
		}
		if strings.Contains(disc.RevokeWarning, refreshTok) || strings.Contains(disc.RevokeWarning, accessTok) {
			t.Fatalf("Disconnect.RevokeWarning leaked token: %q", disc.RevokeWarning)
		}
	})
}

// TestHardeningLoopbackExpiredStateHeadersAndCancelledStart verifies:
// 1. StartLoopbackSession fails fast on a cancelled context and rejects invalid client secrets.
// 2. Expired state callback immediately unblocks Wait() with ErrStateExpired.
// 3. Callback response sets Referrer-Policy, X-Frame-Options, and CSP frame-ancestors 'none'.
func TestHardeningLoopbackExpiredStateHeadersAndCancelledStart(t *testing.T) {
	var nowMu sync.Mutex
	current := time.Date(2026, 12, 26, 10, 0, 0, 0, time.UTC)
	clock := func() time.Time {
		nowMu.Lock()
		defer nowMu.Unlock()
		return current
	}

	store := NewFileStore(t.TempDir(), WithPrivateFSOnly())
	mgr, err := NewManager(store, WithClock(clock))
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}

	t.Run("cancelled context fails before binding socket", func(t *testing.T) {
		cancelledCtx, cancel := context.WithCancel(context.Background())
		cancel()
		if sess, err := mgr.StartLoopbackSession(cancelledCtx, ConnectOptions{
			ClientID: "123456789012-cancel.apps.googleusercontent.com",
			Scopes:   DefaultScopes(),
		}); err == nil {
			_ = sess.Close()
			t.Fatal("StartLoopbackSession succeeded on already-cancelled context")
		}
	})

	t.Run("invalid client secret rejected up front", func(t *testing.T) {
		if sess, err := mgr.StartLoopbackSession(context.Background(), ConnectOptions{
			ClientID:     "123456789012-badsec.apps.googleusercontent.com",
			ClientSecret: "bad\r\nsecret",
			Scopes:       DefaultScopes(),
		}); !errors.Is(err, ErrInvalidInput) {
			if sess != nil {
				_ = sess.Close()
			}
			t.Fatalf("StartLoopbackSession(bad secret) err = %v, want ErrInvalidInput", err)
		}
	})

	t.Run("expired state fails fast and sets callback security headers", func(t *testing.T) {
		session, err := mgr.StartLoopbackSession(context.Background(), ConnectOptions{
			ClientID: "123456789012-expire.apps.googleusercontent.com",
			Scopes:   DefaultScopes(),
			StateTTL: time.Minute,
		})
		if err != nil {
			t.Fatalf("StartLoopbackSession: %v", err)
		}
		t.Cleanup(func() { _ = session.Close() })

		waitCh := make(chan error, 1)
		go func() {
			waitCtx, waitCancel := context.WithTimeout(context.Background(), 2*time.Second)
			defer waitCancel()
			_, waitErr := session.Wait(waitCtx)
			waitCh <- waitErr
		}()

		nowMu.Lock()
		current = current.Add(2 * time.Minute)
		nowMu.Unlock()

		resp, err := http.Get(session.RedirectURI + "?state=" + url.QueryEscape(session.State) + "&code=late-code")
		if err != nil {
			t.Fatalf("callback GET: %v", err)
		}
		_ = resp.Body.Close()

		if resp.StatusCode != http.StatusBadRequest {
			t.Fatalf("expired callback status = %d, want 400", resp.StatusCode)
		}
		if got := resp.Header.Get("Referrer-Policy"); got != "no-referrer" {
			t.Errorf("Referrer-Policy = %q, want no-referrer", got)
		}
		if got := resp.Header.Get("X-Frame-Options"); got != "DENY" {
			t.Errorf("X-Frame-Options = %q, want DENY", got)
		}
		if csp := resp.Header.Get("Content-Security-Policy"); !strings.Contains(csp, "frame-ancestors 'none'") {
			t.Errorf("Content-Security-Policy = %q, want frame-ancestors 'none'", csp)
		}

		select {
		case waitErr := <-waitCh:
			if !errors.Is(waitErr, ErrStateExpired) {
				t.Fatalf("Wait() on expired state = %v, want ErrStateExpired", waitErr)
			}
		case <-time.After(500 * time.Millisecond):
			t.Fatal("Wait() hung after expired state callback instead of failing fast with ErrStateExpired")
		}
	})
}

// TestHardeningClientIDSwitchIsolatesSecretsAndTokens verifies that switching
// to a different OAuth ClientID never inherits the previous client's
// ClientSecret, RefreshToken, AccessToken, or AccountEmail.
func TestHardeningClientIDSwitchIsolatesSecretsAndTokens(t *testing.T) {
	ctx := context.Background()
	clientA := "111111111111-clienta.apps.googleusercontent.com"
	secretA := syntheticSecret("sec", "clientA", "001")
	accessA := syntheticSecret("acc", "clientA", "001")
	refreshA := syntheticSecret("ref", "clientA", "001")

	clientB := "222222222222-clientb.apps.googleusercontent.com"
	accessB := syntheticSecret("acc", "clientB", "002")

	var capturedSecretForB atomic.Value
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/token":
			body, _ := io.ReadAll(r.Body)
			form, _ := url.ParseQuery(string(body))
			if form.Get("client_id") == clientB {
				capturedSecretForB.Store(form.Get("client_secret"))
			}
			w.Header().Set("Content-Type", "application/json")
			// Intentionally omit refresh_token in response to test isolation.
			_, _ = io.WriteString(w, `{"access_token":"`+accessB+`","token_type":"Bearer","expires_in":3600,"scope":"https://www.googleapis.com/auth/calendar.readonly"}`)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	t.Cleanup(srv.Close)

	ep, err := TestEndpoints(Endpoints{
		AuthURL:   srv.URL + "/auth",
		TokenURL:  srv.URL + "/token",
		RevokeURL: srv.URL + "/revoke",
	})
	if err != nil {
		t.Fatalf("TestEndpoints: %v", err)
	}

	store := NewFileStore(t.TempDir(), WithPrivateFSOnly())
	if err := store.Save(ctx, Record{
		Credentials: Credentials{
			ClientID:     clientA,
			ClientSecret: secretA,
			Scopes:       []string{ScopeGmailReadonly},
			AccountEmail: "alice-a@example.test",
		},
		Token: TokenSet{
			AccessToken:  accessA,
			RefreshToken: refreshA,
			TokenType:    "Bearer",
			Scopes:       []string{ScopeGmailReadonly},
			ExpiresAt:    time.Now().Add(time.Hour).UTC(),
		},
	}); err != nil {
		t.Fatalf("seed clientA: %v", err)
	}

	mgr, err := NewManager(store, WithEndpoints(ep))
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}

	t.Run("loopback connect for clientB isolates secret refresh and email", func(t *testing.T) {
		session, err := mgr.StartLoopbackSession(ctx, ConnectOptions{
			ClientID: clientB,
			Scopes:   []string{ScopeCalendarReadonly},
		})
		if err != nil {
			t.Fatalf("StartLoopbackSession(clientB): %v", err)
		}
		waitDone := make(chan struct {
			status StatusReport
			err    error
		}, 1)
		go func() {
			st, wErr := session.Wait(ctx)
			waitDone <- struct {
				status StatusReport
				err    error
			}{status: st, err: wErr}
		}()
		cbResp, err := http.Get(session.RedirectURI + "?state=" + url.QueryEscape(session.State) + "&code=code-for-b")
		if err != nil {
			t.Fatalf("callback GET: %v", err)
		}
		_ = cbResp.Body.Close()

		res := <-waitDone
		if res.err != nil {
			t.Fatalf("Wait(clientB): %v", res.err)
		}
		if got, _ := capturedSecretForB.Load().(string); got != "" {
			t.Errorf("clientB token exchange leaked clientA secret: %q", got)
		}
		if res.status.ClientSecretConfigured {
			t.Error("clientB status unexpectedly reported ClientSecretConfigured=true from clientA")
		}
		if res.status.HasRefreshToken {
			t.Error("clientB unexpectedly inherited clientA refresh_token")
		}
		if res.status.AccountEmail != "" {
			t.Errorf("clientB unexpectedly inherited clientA AccountEmail %q", res.status.AccountEmail)
		}
	})

	t.Run("SaveClientCredentials switching clientID clears prior tokens and secret", func(t *testing.T) {
		clientC := "333333333333-clientc.apps.googleusercontent.com"
		statusC, err := mgr.SaveClientCredentials(ctx, clientC, "", []string{ScopeDriveReadonly})
		if err != nil {
			t.Fatalf("SaveClientCredentials(clientC): %v", err)
		}
		if statusC.Connected || statusC.HasRefreshToken || statusC.ClientSecretConfigured {
			t.Fatalf("switching ClientID via SaveClientCredentials retained old connection/secret: %+v", statusC)
		}
	})

	t.Run("SaveClientCredentials same clientID preserves existing secret", func(t *testing.T) {
		clientC := "333333333333-clientc.apps.googleusercontent.com"
		secC := syntheticSecret("sec", "clientC", "keep")
		st1, err := mgr.SaveClientCredentials(ctx, clientC, secC, []string{ScopeDriveReadonly})
		if err != nil || !st1.ClientSecretConfigured {
			t.Fatalf("SaveClientCredentials(clientC with secret) = (%+v, %v)", st1, err)
		}
		st2, err := mgr.SaveClientCredentials(ctx, clientC, "", []string{ScopeDriveReadonly, ScopeGmailReadonly})
		if err != nil || !st2.ClientSecretConfigured {
			t.Fatalf("SaveClientCredentials(same clientC, empty secret) dropped stored secret: (%+v, %v)", st2, err)
		}
	})
}

// TestHardeningContextAwareTokenLockAndStoreSaveCancellation verifies:
//  1. FileStore.Save with a cancelled context does not create directories or
//     overwrite the encrypted store file.
//  2. A caller waiting for Status/AccessToken respects ctx.Done() even while
//     another goroutine is blocked in a slow token refresh HTTP request.
func TestHardeningContextAwareTokenLockAndStoreSaveCancellation(t *testing.T) {
	t.Run("FileStore.Save cancelled context creates nothing on disk", func(t *testing.T) {
		cancelDir := filepath.Join(t.TempDir(), "should-not-exist")
		cancelStore := NewFileStore(cancelDir, WithPrivateFSOnly())
		cancelledCtx, cancel := context.WithCancel(context.Background())
		cancel()
		if err := cancelStore.Save(cancelledCtx, Record{
			Credentials: Credentials{ClientID: "123456789012-ctx.apps.googleusercontent.com"},
		}); !errors.Is(err, context.Canceled) {
			t.Fatalf("FileStore.Save(cancelled) = %v, want context.Canceled", err)
		}
		if _, statErr := os.Stat(cancelDir); !errors.Is(statErr, os.ErrNotExist) {
			t.Fatalf("FileStore.Save(cancelled) created store directory on disk: statErr=%v", statErr)
		}
	})

	t.Run("Status respects ctx deadline while token refresh is slow", func(t *testing.T) {
		refreshStarted := make(chan struct{})
		releaseRefresh := make(chan struct{})
		t.Cleanup(func() {
			select {
			case <-releaseRefresh:
			default:
				close(releaseRefresh)
			}
		})

		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			close(refreshStarted)
			<-releaseRefresh
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"access_token":"`+syntheticSecret("acc", "slow", "2")+`","expires_in":3600}`)
		}))
		t.Cleanup(srv.Close)

		ep, err := TestEndpoints(Endpoints{TokenURL: srv.URL + "/token"})
		if err != nil {
			t.Fatalf("TestEndpoints: %v", err)
		}
		fixedNow := time.Date(2026, 12, 26, 12, 0, 0, 0, time.UTC)
		store := NewFileStore(t.TempDir(), WithPrivateFSOnly())
		if err := store.Save(context.Background(), Record{
			Credentials: Credentials{ClientID: "123456789012-lock.apps.googleusercontent.com", Scopes: DefaultScopes()},
			Token: TokenSet{
				AccessToken:  syntheticSecret("acc", "expired", "1"),
				RefreshToken: syntheticSecret("ref", "valid", "1"),
				ExpiresAt:    fixedNow.Add(-time.Minute),
			},
		}); err != nil {
			t.Fatalf("seed store: %v", err)
		}
		mgr, err := NewManager(store, WithEndpoints(ep), WithClock(func() time.Time { return fixedNow }))
		if err != nil {
			t.Fatalf("NewManager: %v", err)
		}

		slowDone := make(chan error, 1)
		go func() {
			_, tokErr := mgr.AccessToken(context.Background())
			slowDone <- tokErr
		}()

		<-refreshStarted

		shortCtx, shortCancel := context.WithTimeout(context.Background(), 40*time.Millisecond)
		defer shortCancel()
		statusCh := make(chan error, 1)
		start := time.Now()
		go func() {
			_, statusErr := mgr.Status(shortCtx)
			statusCh <- statusErr
		}()

		select {
		case statusErr := <-statusCh:
			elapsed := time.Since(start)
			if !errors.Is(statusErr, context.DeadlineExceeded) {
				t.Errorf("Status(shortCtx) while refresh in flight = %v, want context.DeadlineExceeded", statusErr)
			}
			if elapsed > 300*time.Millisecond {
				t.Errorf("Status(shortCtx) blocked too long (%v) instead of respecting ctx.Done()", elapsed)
			}
		case <-time.After(400 * time.Millisecond):
			t.Error("Status(shortCtx) blocked on uninterruptible tokenMu while slow refresh was in flight")
		}

		close(releaseRefresh)
		if err := <-slowDone; err != nil {
			t.Fatalf("in-flight slow AccessToken failed: %v", err)
		}
	})
}

// TestHardeningSmallMaxBytes401RefreshAndTransientGetRetry verifies:
//  1. DownloadFile with a small maxBytes still handles 401 token refresh and 404 APIError
//     instead of failing with ErrResponseTooLarge on the JSON error payload.
//  2. Idempotent GET retries transient 429/503 responses and succeeds, while
//     non-idempotent POST mutations NEVER retry on 503.
//  3. Transient retry backoff immediately aborts on ctx cancellation.
func TestHardeningSmallMaxBytes401RefreshAndTransientGetRetry(t *testing.T) {
	ctx := context.Background()
	refreshedTok := syntheticSecret("acc", "smallcap", "refreshed")
	var downloadAttempts atomic.Int32
	var getRetryAttempts atomic.Int32
	var postAttempts atomic.Int32
	var cancelRetryAttempts atomic.Int32

	mux := http.NewServeMux()
	mux.HandleFunc("/token", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"access_token":"`+refreshedTok+`","token_type":"Bearer","expires_in":3600}`)
	})
	mux.HandleFunc("/drive/v3/files/tiny-file", func(w http.ResponseWriter, r *http.Request) {
		n := downloadAttempts.Add(1)
		if n == 1 {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusUnauthorized)
			_, _ = io.WriteString(w, `{"error":{"code":401,"message":"Request had invalid authentication credentials. Expected OAuth 2 access token.","status":"UNAUTHENTICATED"}}`)
			return
		}
		if r.Header.Get("Authorization") != "Bearer "+refreshedTok {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		_, _ = io.WriteString(w, "ok-20-byte-file-data")
	})
	mux.HandleFunc("/drive/v3/files/missing-file", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusNotFound)
		_, _ = io.WriteString(w, `{"error":{"code":404,"message":"File not found: missing-file (long Google REST error envelope exceeding small caller cap).","status":"NOT_FOUND"}}`)
	})
	mux.HandleFunc("/gmail/v1/users/me/messages/flaky-msg", func(w http.ResponseWriter, _ *http.Request) {
		n := getRetryAttempts.Add(1)
		if n == 1 {
			w.Header().Set("Retry-After", "0")
			w.WriteHeader(http.StatusTooManyRequests)
			_, _ = io.WriteString(w, `{"error":{"code":429,"message":"Rate Limit Exceeded","status":"RESOURCE_EXHAUSTED"}}`)
			return
		}
		if n == 2 {
			w.WriteHeader(http.StatusServiceUnavailable)
			_, _ = io.WriteString(w, `{"error":{"code":503,"message":"Backend unavailable","status":"UNAVAILABLE"}}`)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"id":"flaky-msg","threadId":"thr-flaky","snippet":"recovered"}`)
	})
	mux.HandleFunc("/gmail/v1/users/me/messages/send", func(w http.ResponseWriter, _ *http.Request) {
		postAttempts.Add(1)
		w.WriteHeader(http.StatusServiceUnavailable)
		_, _ = io.WriteString(w, `{"error":{"code":503,"message":"Temporary outage","status":"UNAVAILABLE"}}`)
	})
	mux.HandleFunc("/gmail/v1/users/me/messages/slow-retry-after", func(w http.ResponseWriter, _ *http.Request) {
		cancelRetryAttempts.Add(1)
		w.Header().Set("Retry-After", "60")
		w.WriteHeader(http.StatusTooManyRequests)
		_, _ = io.WriteString(w, `{"error":{"code":429,"message":"Too many requests","status":"RESOURCE_EXHAUSTED"}}`)
	})

	mgr, _ := newTestAdapterManager(t, mux)
	drive := NewDriveClient(mgr)
	gmail := NewGmailClient(mgr)

	t.Run("small maxBytes still refreshes on 401", func(t *testing.T) {
		data, err := drive.DownloadFile(ctx, "tiny-file", 32)
		if err != nil {
			t.Fatalf("DownloadFile(maxBytes=32) after 401 failed: %v", err)
		}
		if string(data) != "ok-20-byte-file-data" {
			t.Fatalf("DownloadFile data = %q, want ok-20-byte-file-data", string(data))
		}
	})

	t.Run("small maxBytes parses structured 404 APIError", func(t *testing.T) {
		_, err := drive.DownloadFile(ctx, "missing-file", 32)
		var apiErr *APIError
		if !errors.As(err, &apiErr) || !apiErr.IsNotFound() {
			t.Fatalf("DownloadFile(missing, maxBytes=32) err = %v, want 404 *APIError", err)
		}
	})

	t.Run("idempotent GET retries transient 429 and 503", func(t *testing.T) {
		msg, err := gmail.GetMessage(ctx, "flaky-msg", "minimal")
		if err != nil {
			t.Fatalf("GetMessage(flaky-msg) did not recover from transient 429/503: %v", err)
		}
		if msg.Snippet != "recovered" || getRetryAttempts.Load() != 3 {
			t.Fatalf("GetMessage = %+v attempts=%d, want recovered in 3 attempts", msg, getRetryAttempts.Load())
		}
	})

	t.Run("non-idempotent POST never retries on 503", func(t *testing.T) {
		_, err := gmail.SendMessage(ctx, GmailDraftInput{
			To:       []string{"recipient@example.test"},
			Subject:  "No duplicate send",
			BodyText: "Body",
		})
		if err == nil {
			t.Fatal("expected 503 error from SendMessage")
		}
		if got := postAttempts.Load(); got != 1 {
			t.Fatalf("SendMessage retried non-idempotent POST: attempts=%d, want 1", got)
		}
	})

	t.Run("Retry-After backoff aborts immediately on ctx cancel", func(t *testing.T) {
		cancelCtx, cancel := context.WithTimeout(ctx, 60*time.Millisecond)
		defer cancel()
		start := time.Now()
		_, err := gmail.GetMessage(cancelCtx, "slow-retry-after", "minimal")
		elapsed := time.Since(start)
		if !errors.Is(err, context.DeadlineExceeded) {
			t.Fatalf("GetMessage(slow-retry-after) err = %v, want context.DeadlineExceeded", err)
		}
		if elapsed > 300*time.Millisecond {
			t.Fatalf("transient retry sleep ignored ctx cancellation: elapsed=%v", elapsed)
		}
	})
}

// TestHardeningInputAndEndpointBoundaries verifies:
//  1. validatePathSegment rejects ASCII control characters (e.g., \x0b, \x1b, \x7f).
//  2. Gmail draft builder rejects control characters in recipients/subject, caps
//     oversized subjects, and RFC 2047-encodes non-ASCII UTF-8 subjects.
//  3. Endpoints reject query strings on API base/token/revoke URLs.
func TestHardeningInputAndEndpointBoundaries(t *testing.T) {
	t.Run("path segment rejects ASCII control characters", func(t *testing.T) {
		for _, badID := range []string{"msg\x1b[31m", "msg\x0bid", "msg\x7f", "msg\tid"} {
			if _, err := validatePathSegment("message_id", badID); !errors.Is(err, ErrInvalidInput) {
				t.Fatalf("validatePathSegment(%q) = %v, want ErrInvalidInput", badID, err)
			}
		}
	})

	t.Run("Gmail draft rejects control chars and oversized subject", func(t *testing.T) {
		if _, err := buildRFC2822Draft(GmailDraftInput{
			To:      []string{"alice@example.test\x0bBcc: evil@example.test"},
			Subject: "Test",
		}); !errors.Is(err, ErrInvalidInput) {
			t.Fatalf("expected ErrInvalidInput for control char in recipient, got %v", err)
		}
		if _, err := buildRFC2822Draft(GmailDraftInput{
			To:      []string{"alice@example.test"},
			Subject: "Bad\x1bSubject",
		}); !errors.Is(err, ErrInvalidInput) {
			t.Fatalf("expected ErrInvalidInput for control char in subject, got %v", err)
		}
		if _, err := buildRFC2822Draft(GmailDraftInput{
			To:      []string{"alice@example.test"},
			Subject: strings.Repeat("A", 1200),
		}); !errors.Is(err, ErrInvalidInput) {
			t.Fatalf("expected ErrInvalidInput for oversized subject (>998 chars), got %v", err)
		}
	})

	t.Run("Gmail draft RFC 2047 encodes non-ASCII UTF-8 subject", func(t *testing.T) {
		var capturedRaw string
		mux := http.NewServeMux()
		mux.HandleFunc("/gmail/v1/users/me/drafts", func(w http.ResponseWriter, r *http.Request) {
			var body struct {
				Message struct {
					Raw string `json:"raw"`
				} `json:"message"`
			}
			_ = json.NewDecoder(r.Body).Decode(&body)
			decoded, _ := base64.RawURLEncoding.DecodeString(body.Message.Raw)
			capturedRaw = string(decoded)
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"id":"draft-utf8","message":{"id":"m-utf8","threadId":"t-utf8"}}`)
		})
		mgr, _ := newTestAdapterManager(t, mux)
		if _, err := NewGmailClient(mgr).CreateDraft(context.Background(), GmailDraftInput{
			To:       []string{"alice@example.test"},
			Subject:  "Caf\u00e9 Q4 Review",
			BodyText: "Hello",
		}); err != nil {
			t.Fatalf("CreateDraft(UTF-8): %v", err)
		}
		if !strings.Contains(capturedRaw, "Subject: =?utf-8?q?") {
			t.Fatalf("wire draft did not contain RFC 2047 encoded subject: %q", capturedRaw)
		}
	})

	t.Run("endpoints reject query strings on API base token and revoke URLs", func(t *testing.T) {
		for _, ep := range []Endpoints{
			{GmailBase: "http://127.0.0.1:8080?inject=1"},
			{TokenURL: "http://127.0.0.1:8080/token?client_secret=leak"},
			{RevokeURL: "http://127.0.0.1:8080/revoke?token=leak"},
		} {
			if _, err := TestEndpoints(ep); !errors.Is(err, ErrUnsafeEndpoint) {
				t.Fatalf("TestEndpoints(%+v) = %v, want ErrUnsafeEndpoint", ep, err)
			}
		}
	})

	t.Run("keychain split-brain guard refuses fallback when encrypted store already exists", func(t *testing.T) {
		dir := t.TempDir()
		lockedErr := errors.New("keychain locked")
		if shouldRefuseFallbackKey(lockedErr, dir) {
			t.Fatal("should allow privatefs fallback on fresh directory without encrypted store")
		}
		if err := os.WriteFile(filepath.Join(dir, recordFileName), []byte("sealed"), 0o600); err != nil {
			t.Fatalf("seed record file: %v", err)
		}
		if !shouldRefuseFallbackKey(lockedErr, dir) {
			t.Fatal("must refuse creating conflicting fallback key when encrypted store exists and Keychain read failed")
		}
		if shouldRefuseFallbackKey(nil, dir) {
			t.Fatal("must not refuse when Keychain explicitly reported item not found (nil readErr)")
		}
	})

	t.Run("Retry-After parser handles seconds HTTP-date and safety cap", func(t *testing.T) {
		now := time.Date(2026, 12, 26, 12, 0, 0, 0, time.UTC)
		if d, ok := parseRetryAfterHeader("1", now); !ok || d != time.Second {
			t.Fatalf("parseRetryAfterHeader(1) = (%v, %t), want (1s, true)", d, ok)
		}
		if d, ok := parseRetryAfterHeader("120", now); !ok || d != maxTransientRetryWait {
			t.Fatalf("parseRetryAfterHeader(120) = (%v, %t), want (%v, true)", d, ok, maxTransientRetryWait)
		}
		futureDate := now.Add(500 * time.Millisecond).UTC().Format(http.TimeFormat)
		if d, ok := parseRetryAfterHeader(futureDate, now); !ok || d < 0 || d > maxTransientRetryWait {
			t.Fatalf("parseRetryAfterHeader(HTTP-date) = (%v, %t), want bounded duration", d, ok)
		}
		if _, ok := parseRetryAfterHeader("garbage", now); ok {
			t.Fatal("parseRetryAfterHeader(garbage) unexpectedly succeeded")
		}
	})
}
