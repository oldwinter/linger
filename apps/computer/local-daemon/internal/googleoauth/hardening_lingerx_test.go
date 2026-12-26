package googleoauth

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"mime"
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

// TestHardeningR2PercentEncodedAndEscapedJSONRedaction verifies P1-2:
// percent-encoded credentials, Bearer headers, Google token prefixes without
// word boundaries, and JSON values containing escaped quotes are redacted
// before UTF-8 rune truncation.
func TestHardeningR2PercentEncodedAndEscapedJSONRedaction(t *testing.T) {
	cases := []struct {
		name      string
		input     string
		forbidden []string
	}{
		{
			name:      "percent-encoded access_token with literal dot",
			input:     "upstream error: access_token%3Dya29.secret123",
			forbidden: []string{"ya29.secret123", "secret123"},
		},
		{
			name:      "percent-encoded access_token and refresh_token",
			input:     "redirect=https%3A%2F%2Fexample.test%2Fcb%3Faccess_token%3Dya29%2Esecret123%26refresh_token%3D1%2F%2FrefreshSecret99",
			forbidden: []string{"ya29%2Esecret123", "secret123", "refreshSecret99"},
		},
		{
			name:      "percent-encoded Authorization Bearer header",
			input:     "proxy failed Authorization%3A%20Bearer%20ya29.secret123%20upstream",
			forbidden: []string{"ya29.secret123", "secret123"},
		},
		{
			name:      "percent-encoded Bearer with encoded dot and plus separator",
			input:     "header=Bearer%20ya29%2EencBearer99 other=Bearer+plusTok88",
			forbidden: []string{"encBearer99", "plusTok88"},
		},
		{
			name:      "percent-encoded client_secret code_verifier id_token token and code",
			input:     "x%26client_secret%3DGOCSPX-secretClient99%26code_verifier%3DverifierVal88%26id_token%3DidTok77%26token%3DrawTok66%26code%3D4%2F0ASecretAuthCode55",
			forbidden: []string{"secretClient99", "verifierVal88", "idTok77", "rawTok66", "SecretAuthCode55"},
		},
		{
			name:      "bare Google token prefixes after percent-encoded delimiter",
			input:     "a%3Dya29%2EbareAccess11 b%3D1%2F%2FbareRefresh22 c%3DGOCSPX-bareClient33 d%3Dya29.bareAccess44",
			forbidden: []string{"bareAccess11", "bareRefresh22", "bareClient33", "bareAccess44"},
		},
		{
			name:      "JSON string values containing escaped quotes and backslashes",
			input:     `{"access_token":"tok\"innerSecret1\"end","refresh_token":"ref\"innerSecret2\\","client_secret":"sec\"innerSecret3"}`,
			forbidden: []string{"innerSecret1", "innerSecret2", "innerSecret3"},
		},
		{
			name:      "escaped JSON inside error message",
			input:     `upstream body: {\"access_token\":\"customEscJsonTok11\",\"code_verifier\":\"customEscVerifier22\",\"client_secret\":\"GOCSPX-escJsonSec33\"}`,
			forbidden: []string{"customEscJsonTok11", "customEscVerifier22", "escJsonSec33"},
		},
		{
			name:      "percent-encoded JSON secret fields",
			input:     `body=%7B%22access_token%22%3A%22pctJsonTok11%22%2C%22client_secret%22%3A%22pctJsonSec22%22%7D`,
			forbidden: []string{"pctJsonTok11", "pctJsonSec22"},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			apiErr := parseGoogleAPIError("oauth2", http.StatusBadGateway, []byte(tc.input))
			formatted := apiErr.Error()
			for _, secret := range tc.forbidden {
				if strings.Contains(formatted, secret) || strings.Contains(apiErr.Message, secret) {
					t.Fatalf("redaction leaked %q in %q", secret, formatted)
				}
			}
			if !strings.Contains(apiErr.Message, "[REDACTED]") {
				t.Fatalf("expected [REDACTED] placeholder in %q", apiErr.Message)
			}
		})
	}

	t.Run("redacts before UTF-8 truncation", func(t *testing.T) {
		raw := strings.Repeat("\u00e9", 290) + " access_token%3Dya29%2EtailSecret999"
		got := sanitizeErrorText(raw, maxErrorMessageRunes)
		if !utf8.ValidString(got) {
			t.Fatalf("sanitizeErrorText produced invalid UTF-8: %q", got)
		}
		if strings.Contains(got, "tailSecret999") || strings.Contains(got, "ya29") {
			t.Fatalf("sanitizeErrorText leaked secret near truncation boundary: %q", got)
		}
	})

	t.Run("preserves non-secret error codes", func(t *testing.T) {
		apiErr := parseGoogleAPIError("gmail", http.StatusForbidden, []byte(`{"error":{"code":403,"message":"Access denied for code=403","status":"PERMISSION_DENIED"}}`))
		if apiErr.Code != "PERMISSION_DENIED" {
			t.Fatalf("unexpected apiErr.Code = %q", apiErr.Code)
		}
		if !strings.Contains(apiErr.Message, "code=403") {
			t.Fatalf("short numeric code=403 was over-redacted: %q", apiErr.Message)
		}
	})
}

// TestHardeningR2LoopbackSessionExpiryTimerAndConcurrentClose verifies P1-3:
// Wait(context.Background()) unblocks with ErrStateExpired when StateTTL elapses
// without any callback, and unblocks promptly when Close() is called externally.
func TestHardeningR2LoopbackSessionExpiryTimerAndConcurrentClose(t *testing.T) {
	store := NewFileStore(t.TempDir(), WithPrivateFSOnly())
	mgr, err := NewManager(store)
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}

	t.Run("StateTTL expiry without callback unblocks Wait and closes listener", func(t *testing.T) {
		session, err := mgr.StartLoopbackSession(context.Background(), ConnectOptions{
			ClientID: "123456789012-ttl.apps.googleusercontent.com",
			Scopes:   DefaultScopes(),
			StateTTL: 60 * time.Millisecond,
		})
		if err != nil {
			t.Fatalf("StartLoopbackSession: %v", err)
		}
		t.Cleanup(func() { _ = session.Close() })

		waitErrCh := make(chan error, 1)
		go func() {
			_, wErr := session.Wait(context.Background())
			waitErrCh <- wErr
		}()

		select {
		case wErr := <-waitErrCh:
			if !errors.Is(wErr, ErrStateExpired) {
				t.Fatalf("Wait() after StateTTL without callback = %v, want ErrStateExpired", wErr)
			}
		case <-time.After(1 * time.Second):
			_ = session.Close()
			t.Fatal("Wait(context.Background()) hung after StateTTL elapsed without callback")
		}

		// Listener must be closed after expiry.
		client := &http.Client{Timeout: 200 * time.Millisecond}
		if resp, reqErr := client.Get(session.RedirectURI); reqErr == nil {
			_ = resp.Body.Close()
			t.Fatal("loopback listener remained open after StateTTL expiry")
		}
	})

	t.Run("external concurrent Close unblocks Wait and is idempotent", func(t *testing.T) {
		session, err := mgr.StartLoopbackSession(context.Background(), ConnectOptions{
			ClientID: "123456789012-close.apps.googleusercontent.com",
			Scopes:   DefaultScopes(),
			StateTTL: 5 * time.Minute,
		})
		if err != nil {
			t.Fatalf("StartLoopbackSession: %v", err)
		}

		waitErrCh := make(chan error, 1)
		go func() {
			_, wErr := session.Wait(context.Background())
			waitErrCh <- wErr
		}()

		time.Sleep(25 * time.Millisecond)

		var closeWG sync.WaitGroup
		for range 8 {
			closeWG.Add(1)
			go func() {
				defer closeWG.Done()
				_ = session.Close()
			}()
		}
		closeWG.Wait()

		select {
		case wErr := <-waitErrCh:
			if wErr == nil {
				t.Fatal("Wait() returned nil after external Close()")
			}
			if !errors.Is(wErr, context.Canceled) {
				t.Fatalf("Wait() after external Close() = %v, want wrapped context.Canceled", wErr)
			}
		case <-time.After(1 * time.Second):
			t.Fatal("Wait(context.Background()) hung after external Close()")
		}
	})

	t.Run("concurrent callback Close and short StateTTL are race-free", func(t *testing.T) {
		session, err := mgr.StartLoopbackSession(context.Background(), ConnectOptions{
			ClientID: "123456789012-race.apps.googleusercontent.com",
			Scopes:   DefaultScopes(),
			StateTTL: 30 * time.Millisecond,
		})
		if err != nil {
			t.Fatalf("StartLoopbackSession: %v", err)
		}
		var wg sync.WaitGroup
		wg.Add(3)
		go func() {
			defer wg.Done()
			_, _ = session.Wait(context.Background())
		}()
		go func() {
			defer wg.Done()
			time.Sleep(15 * time.Millisecond)
			_ = session.Close()
		}()
		go func() {
			defer wg.Done()
			time.Sleep(15 * time.Millisecond)
			client := &http.Client{Timeout: 200 * time.Millisecond}
			if resp, reqErr := client.Get(session.RedirectURI + "?state=" + url.QueryEscape(session.State) + "&error=access_denied"); reqErr == nil {
				_ = resp.Body.Close()
			}
		}()
		wg.Wait()
	})
}

// TestHardeningR2RFC2047SubjectFoldingAndLineLimits verifies P1-4:
// long non-ASCII subjects (emoji, CJK, mixed) fold into <= 75-byte RFC 2047
// encoded-words on UTF-8 rune boundaries so every physical header line stays
// well within RFC 5322's 998-byte limit and decodes losslessly.
func TestHardeningR2RFC2047SubjectFoldingAndLineLimits(t *testing.T) {
	cases := []struct {
		name    string
		subject string
	}{
		{
			name:    "80 emoji",
			subject: strings.Repeat("\U0001f600", 80),
		},
		{
			name:    "80 CJK runes",
			subject: strings.Repeat("\u6d4b", 80),
		},
		{
			name:    "long mixed CJK and ASCII",
			subject: strings.TrimSpace("\u9879\u76ee\u5468\u62a5 Q4 Review: " + strings.Repeat("\u5b89\u5168\u5ba1\u8ba1 ABC-123 ", 12)),
		},
	}

	dec := new(mime.WordDecoder)
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			raw, err := buildRFC2822Draft(GmailDraftInput{
				To:       []string{"alice@example.test"},
				Subject:  tc.subject,
				BodyText: "Body",
			})
			if err != nil {
				t.Fatalf("buildRFC2822Draft: %v", err)
			}
			headerBlock, _, ok := strings.Cut(raw, "\r\n\r\n")
			if !ok {
				t.Fatalf("draft missing header separator: %q", raw)
			}
			lines := strings.Split(headerBlock, "\r\n")
			var subjectParts []string
			inSubject := false
			for _, line := range lines {
				if len(line) > maxEmailSubjectBytes {
					t.Fatalf("physical header line exceeded %d bytes (%d bytes): %q", maxEmailSubjectBytes, len(line), line)
				}
				switch {
				case strings.HasPrefix(line, "Subject: "):
					inSubject = true
					part := strings.TrimPrefix(line, "Subject: ")
					if len(part) > 75 {
						t.Fatalf("encoded-word exceeded RFC 2047 75-byte limit (%d bytes): %q", len(part), part)
					}
					subjectParts = append(subjectParts, part)
				case inSubject && strings.HasPrefix(line, " "):
					part := strings.TrimPrefix(line, " ")
					if len(part) > 75 {
						t.Fatalf("folded encoded-word exceeded RFC 2047 75-byte limit (%d bytes): %q", len(part), part)
					}
					subjectParts = append(subjectParts, part)
				default:
					inSubject = false
				}
			}
			if len(subjectParts) == 0 {
				t.Fatal("missing Subject header in RFC 2822 draft")
			}
			decoded, err := dec.DecodeHeader(strings.Join(subjectParts, "\r\n "))
			if err != nil {
				t.Fatalf("mime.WordDecoder.DecodeHeader failed: %v", err)
			}
			if decoded != tc.subject {
				t.Fatalf("decoded subject mismatch:\ngot:  %q\nwant: %q", decoded, tc.subject)
			}
		})
	}

	t.Run("oversized pure ASCII subject exceeding 998 bytes with header name rejected", func(t *testing.T) {
		if _, err := buildRFC2822Draft(GmailDraftInput{
			To:      []string{"alice@example.test"},
			Subject: strings.Repeat("A", 995),
		}); !errors.Is(err, ErrInvalidInput) {
			t.Fatalf("expected ErrInvalidInput when 'Subject: ' + ASCII exceeds 998 bytes, got %v", err)
		}
	})
}

// TestHardeningR2CalendarIDWithHashEncoded verifies P2-1:
// official Google Calendar IDs containing '#' are accepted and percent-encoded
// as '%23' in the wire path instead of being rejected or truncated as fragments.
func TestHardeningR2CalendarIDWithHashEncoded(t *testing.T) {
	ctx := context.Background()
	var capturedPaths []string
	var mu sync.Mutex

	mux := http.NewServeMux()
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		capturedPaths = append(capturedPaths, r.URL.EscapedPath())
		mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		if strings.HasSuffix(r.URL.Path, "/events") {
			_, _ = io.WriteString(w, `{"items":[{"id":"hol-1","summary":"Holiday"}]}`)
			return
		}
		_, _ = io.WriteString(w, `{"id":"hol-1","summary":"Holiday"}`)
	})

	mgr, _ := newTestAdapterManager(t, mux)
	cal := NewCalendarClient(mgr)

	for _, calID := range []string{
		"en.usa#holiday@group.v.calendar.google.com",
		"#contacts@group.v.calendar.google.com",
	} {
		events, err := cal.ListEvents(ctx, calID, ListEventsOptions{MaxResults: 5})
		if err != nil {
			t.Fatalf("ListEvents(%q): %v", calID, err)
		}
		if len(events.Items) != 1 {
			t.Fatalf("ListEvents(%q) items = %+v", calID, events.Items)
		}
	}

	mu.Lock()
	gotPaths := append([]string(nil), capturedPaths...)
	mu.Unlock()
	wantPaths := []string{
		"/calendar/v3/calendars/en.usa%23holiday@group.v.calendar.google.com/events",
		"/calendar/v3/calendars/%23contacts@group.v.calendar.google.com/events",
	}
	if len(gotPaths) != len(wantPaths) {
		t.Fatalf("captured paths = %v, want %v", gotPaths, wantPaths)
	}
	for i := range wantPaths {
		if gotPaths[i] != wantPaths[i] {
			t.Fatalf("path[%d] = %q, want %q", i, gotPaths[i], wantPaths[i])
		}
	}

	for _, bad := range []string{"", ".", "..", "a/b", `a\b`, "a?b", "a%2fb", "a\x00b", "a\x1fb", "a\x7fb"} {
		if _, err := validatePathSegment("calendar_id", bad); !errors.Is(err, ErrInvalidInput) {
			t.Fatalf("validatePathSegment(%q) = %v, want ErrInvalidInput", bad, err)
		}
	}
}

// TestHardeningR2ExchangeAndSaveSkipsEmailWritebackOnClientSwitch verifies P2-2:
// if ClientID switches while exchangeAndSave is fetching the Gmail profile
// unlocked, the stale AccountEmail is NOT written onto the new client record.
func TestHardeningR2ExchangeAndSaveSkipsEmailWritebackOnClientSwitch(t *testing.T) {
	ctx := context.Background()
	clientA := "111111111111-racea.apps.googleusercontent.com"
	clientB := "222222222222-raceb.apps.googleusercontent.com"
	tokA := syntheticSecret("acc", "raceA", "1")

	profileEntered := make(chan struct{})
	releaseProfile := make(chan struct{})
	t.Cleanup(func() {
		select {
		case <-releaseProfile:
		default:
			close(releaseProfile)
		}
	})

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/token":
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"access_token":"`+tokA+`","token_type":"Bearer","expires_in":3600,"scope":"https://www.googleapis.com/auth/gmail.readonly"}`)
		case "/gmail/v1/users/me/profile":
			close(profileEntered)
			<-releaseProfile
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"emailAddress":"stale-client-a@example.test"}`)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	t.Cleanup(srv.Close)

	ep, err := TestEndpoints(Endpoints{
		TokenURL:  srv.URL + "/token",
		GmailBase: srv.URL,
	})
	if err != nil {
		t.Fatalf("TestEndpoints: %v", err)
	}
	store := NewFileStore(t.TempDir(), WithPrivateFSOnly())
	mgr, err := NewManager(store, WithEndpoints(ep))
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}

	exchangeDone := make(chan error, 1)
	go func() {
		_, exErr := mgr.exchangeAndSave(ctx, clientA, "", "code-a", "verifier-a", "http://127.0.0.1:1/oauth2/callback", []string{ScopeGmailReadonly})
		exchangeDone <- exErr
	}()

	<-profileEntered
	if _, err := mgr.SaveClientCredentials(ctx, clientB, "", []string{ScopeCalendarReadonly}); err != nil {
		t.Fatalf("SaveClientCredentials(clientB): %v", err)
	}
	close(releaseProfile)

	if exErr := <-exchangeDone; exErr != nil {
		t.Fatalf("exchangeAndSave(clientA): %v", exErr)
	}

	rec, found, err := store.Load(ctx)
	if err != nil || !found {
		t.Fatalf("store.Load: found=%v err=%v", found, err)
	}
	if rec.Credentials.ClientID != clientB {
		t.Fatalf("stored ClientID = %q, want %q", rec.Credentials.ClientID, clientB)
	}
	if rec.Credentials.AccountEmail != "" {
		t.Fatalf("concurrent exchangeAndSave polluted clientB AccountEmail with %q", rec.Credentials.AccountEmail)
	}
}

type hookStore struct {
	inner     Store
	onLoad    func(ctx context.Context) error
	onSave    func(ctx context.Context, record Record) error
	panicLoad atomic.Bool
	panicSave atomic.Bool
}

func (s *hookStore) Load(ctx context.Context) (Record, bool, error) {
	if s.panicLoad.Load() {
		panic("injected store load panic")
	}
	if s.onLoad != nil {
		if err := s.onLoad(ctx); err != nil {
			return Record{}, false, err
		}
	}
	return s.inner.Load(ctx)
}

func (s *hookStore) Save(ctx context.Context, record Record) error {
	if s.panicSave.Load() {
		panic("injected store save panic")
	}
	if s.onSave != nil {
		if err := s.onSave(ctx, record); err != nil {
			return err
		}
	}
	return s.inner.Save(ctx, record)
}

func (s *hookStore) Delete(ctx context.Context) error { return s.inner.Delete(ctx) }
func (s *hookStore) Backend() string                  { return s.inner.Backend() }

// TestHardeningR2StartLoopbackSessionRechecksCtxAfterStoreLoad verifies P2-3:
// if ctx is cancelled during store.Load, StartLoopbackSession fails closed
// without binding or returning a live loopback listener.
func TestHardeningR2StartLoopbackSessionRechecksCtxAfterStoreLoad(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	store := &hookStore{
		inner: NewFileStore(t.TempDir(), WithPrivateFSOnly()),
		onLoad: func(context.Context) error {
			cancel()
			return nil
		},
	}
	mgr, err := NewManager(store)
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}

	sess, err := mgr.StartLoopbackSession(ctx, ConnectOptions{
		ClientID: "123456789012-recheck.apps.googleusercontent.com",
		Scopes:   DefaultScopes(),
	})
	if sess != nil {
		_ = sess.Close()
		t.Fatal("StartLoopbackSession returned a live listener after ctx cancelled during store.Load")
	}
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("StartLoopbackSession err = %v, want context.Canceled", err)
	}
}

type countingReadCloser struct {
	r    io.Reader
	read *atomic.Int64
}

func (c *countingReadCloser) Read(p []byte) (int, error) {
	n, err := c.r.Read(p)
	c.read.Add(int64(n))
	return n, err
}

func (c *countingReadCloser) Close() error { return nil }

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

// TestHardeningR2RequestTokenErrorBodyBounded64KiB verifies P2-4:
// non-2xx responses from the token endpoint are bounded to 64 KiB instead of
// 5 MiB, never OOM on huge upstream error bodies, and return a structured APIError.
func TestHardeningR2RequestTokenErrorBodyBounded64KiB(t *testing.T) {
	var bytesRead atomic.Int64
	oversizedBody := append([]byte("upstream proxy error token=ya29.secretBigBody99 "), bytes.Repeat([]byte("X"), 512*1024)...)

	ep, err := TestEndpoints(Endpoints{TokenURL: "http://127.0.0.1:1/token"})
	if err != nil {
		t.Fatalf("TestEndpoints: %v", err)
	}
	httpClient := &http.Client{
		Transport: roundTripFunc(func(*http.Request) (*http.Response, error) {
			return &http.Response{
				StatusCode: http.StatusBadGateway,
				Header:     make(http.Header),
				Body: &countingReadCloser{
					r:    bytes.NewReader(oversizedBody),
					read: &bytesRead,
				},
			}, nil
		}),
	}
	store := NewFileStore(t.TempDir(), WithPrivateFSOnly())
	mgr, err := NewManager(store, WithEndpoints(ep), WithHTTPClient(httpClient))
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}

	_, err = mgr.requestToken(context.Background(), url.Values{"grant_type": {"refresh_token"}})
	var apiErr *APIError
	if !errors.As(err, &apiErr) || apiErr.StatusCode != http.StatusBadGateway {
		t.Fatalf("requestToken(502 oversized) err = %v, want 502 *APIError", err)
	}
	if strings.Contains(apiErr.Error(), "secretBigBody99") {
		t.Fatalf("APIError leaked token from oversized error body: %q", apiErr.Error())
	}
	if got := bytesRead.Load(); got > defaultMaxErrorBytes {
		t.Fatalf("requestToken read %d bytes from non-2xx body, want <= %d", got, defaultMaxErrorBytes)
	}
}

// TestHardeningR2TokenLockReleasedOnStorePanic verifies P2-5:
// a panic inside Store.Load or Store.Save that is recovered by the caller must
// never permanently leak Manager's 1-slot token lock semaphore.
func TestHardeningR2TokenLockReleasedOnStorePanic(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"access_token":"`+syntheticSecret("acc", "panic", "1")+`","token_type":"Bearer","expires_in":3600}`)
	}))
	t.Cleanup(srv.Close)

	ep, err := TestEndpoints(Endpoints{TokenURL: srv.URL + "/token"})
	if err != nil {
		t.Fatalf("TestEndpoints: %v", err)
	}
	store := &hookStore{inner: NewFileStore(t.TempDir(), WithPrivateFSOnly())}
	mgr, err := NewManager(store, WithEndpoints(ep))
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}

	t.Run("StartLoopbackSession Store.Load panic releases token lock", func(t *testing.T) {
		store.panicLoad.Store(true)
		panicked := false
		func() {
			defer func() {
				if recover() != nil {
					panicked = true
				}
			}()
			_, _ = mgr.StartLoopbackSession(context.Background(), ConnectOptions{
				ClientID: "123456789012-panic.apps.googleusercontent.com",
				Scopes:   DefaultScopes(),
			})
		}()
		store.panicLoad.Store(false)
		if !panicked {
			t.Fatal("expected injected Store.Load panic")
		}
		checkCtx, cancel := context.WithTimeout(context.Background(), 200*time.Millisecond)
		defer cancel()
		if _, err := mgr.Status(checkCtx); err != nil {
			t.Fatalf("Manager token lock deadlocked after recovered StartLoopbackSession panic: %v", err)
		}
	})

	t.Run("exchangeAndSave Store.Save panic releases token lock", func(t *testing.T) {
		store.panicSave.Store(true)
		panicked := false
		func() {
			defer func() {
				if recover() != nil {
					panicked = true
				}
			}()
			_, _ = mgr.exchangeAndSave(context.Background(), "123456789012-panic.apps.googleusercontent.com", "", "code", "verifier", "http://127.0.0.1:1/oauth2/callback", []string{ScopeCalendarReadonly})
		}()
		store.panicSave.Store(false)
		if !panicked {
			t.Fatal("expected injected Store.Save panic")
		}
		checkCtx, cancel := context.WithTimeout(context.Background(), 200*time.Millisecond)
		defer cancel()
		if _, err := mgr.Status(checkCtx); err != nil {
			t.Fatalf("Manager token lock deadlocked after recovered exchangeAndSave panic: %v", err)
		}
	})
}

// TestHardeningR2ValidateEndpointRejectsForceQuery verifies P3-1:
// bare trailing '?' (url.URL.ForceQuery), fragments, and userinfo are rejected
// by validateEndpointNoQuery and TestEndpoints.
func TestHardeningR2ValidateEndpointRejectsForceQuery(t *testing.T) {
	for _, ep := range []Endpoints{
		{TokenURL: "http://127.0.0.1:1/token?"},
		{RevokeURL: "http://127.0.0.1:1/revoke?"},
		{GmailBase: "http://127.0.0.1:1?"},
		{CalendarBase: "http://127.0.0.1:1/cal?"},
		{DriveBase: "http://127.0.0.1:1/drive?"},
	} {
		if _, err := TestEndpoints(ep); !errors.Is(err, ErrUnsafeEndpoint) {
			t.Fatalf("TestEndpoints(%+v) = %v, want ErrUnsafeEndpoint", ep, err)
		}
	}
	for _, raw := range []string{
		"http://127.0.0.1:1/token?",
		"http://127.0.0.1:1/token#frag",
		"http://127.0.0.1:1/token#",
		"http://user:pass@127.0.0.1:1/token",
	} {
		if err := validateEndpointNoQuery(raw); !errors.Is(err, ErrUnsafeEndpoint) {
			t.Fatalf("validateEndpointNoQuery(%q) = %v, want ErrUnsafeEndpoint", raw, err)
		}
	}
}

// TestHardeningR2KeychainItemNotFoundNoFallbackResurrection verifies P1-1 in a
// platform-independent manner (Darwin/Linux/Windows):
//  1. When Keychain is reachable and explicitly reports errSecItemNotFound
//     (found=false, err=nil), LoadExistingKey NEVER resurrects a stale
//     privatefs fallback key file to decrypt deleted credentials.
//  2. LoadOrCreateKey creates a fresh Keychain key instead of reusing the stale
//     fallback file and deterministically deletes the stale fallback key file.
//  3. When Keychain is unavailable/locked (err != nil), legitimate privatefs
//     fallback remains intact (and refuses creating a conflicting key if an
//     encrypted store already exists without a fallback key).
//  4. DeleteKey deterministically removes both Keychain and fallback keys.
func TestHardeningR2KeychainItemNotFoundNoFallbackResurrection(t *testing.T) {
	ctx := context.Background()

	t.Run("errSecItemNotFound never resurrects stale fallback key on read", func(t *testing.T) {
		dir := t.TempDir()
		// Seed a stale privatefs fallback key and an encrypted record sealed by it.
		fsStore := NewFileStore(dir, WithPrivateFSOnly())
		if err := fsStore.Save(ctx, Record{
			Credentials: Credentials{ClientID: "123456789012-stale.apps.googleusercontent.com", Scopes: DefaultScopes()},
			Token:       TokenSet{AccessToken: syntheticSecret("acc", "stale", "1"), RefreshToken: syntheticSecret("ref", "stale", "1")},
		}); err != nil {
			t.Fatalf("seed fallback store: %v", err)
		}
		staleKey, _, err := NewPrivateFSKeyProvider(dir).LoadExistingKey(ctx)
		if err != nil {
			t.Fatalf("read seeded fallback key: %v", err)
		}

		// Simulate accessible Keychain explicitly reporting errSecItemNotFound.
		provider := newKeychainBackedKeyProvider(dir, keychainBackendOps{
			read: func(context.Context) ([]byte, bool, error) {
				return nil, false, nil
			},
			write: func(context.Context, []byte) error {
				return errors.New("unexpected write during read")
			},
			delete: func(context.Context) error { return nil },
		})

		if gotKey, _, err := provider.LoadExistingKey(ctx); err == nil {
			t.Fatalf("LoadExistingKey resurrected stale fallback key (%x) on errSecItemNotFound", gotKey)
		}

		store := NewFileStore(dir, WithKeyProvider(provider))
		if _, found, err := store.Load(ctx); err == nil || found {
			t.Fatalf("FileStore.Load resurrected deleted record via stale fallback key: found=%v err=%v", found, err)
		}

		// LoadOrCreateKey on errSecItemNotFound must mint a fresh Keychain key
		// (distinct from staleKey) and delete the stale fallback key file.
		var writtenKey []byte
		provider.ops.write = func(_ context.Context, k []byte) error {
			writtenKey = append([]byte(nil), k...)
			return nil
		}
		newKey, backend, err := provider.LoadOrCreateKey(ctx)
		if err != nil {
			t.Fatalf("LoadOrCreateKey(errSecItemNotFound): %v", err)
		}
		if backend != keyBackendKeychn {
			t.Fatalf("backend = %q, want %q", backend, keyBackendKeychn)
		}
		if bytes.Equal(newKey, staleKey) {
			t.Fatal("LoadOrCreateKey reused stale fallback key instead of generating fresh Keychain key")
		}
		if !bytes.Equal(newKey, writtenKey) {
			t.Fatal("LoadOrCreateKey did not persist generated key into Keychain")
		}
		if _, statErr := os.Stat(filepath.Join(dir, keyFileName)); !errors.Is(statErr, os.ErrNotExist) {
			t.Fatalf("LoadOrCreateKey left stale fallback key file behind: statErr=%v", statErr)
		}
	})

	t.Run("platform keychain error preserves legitimate fallback and split-brain guard", func(t *testing.T) {
		lockedErr := errors.New("keychain locked or headless")

		// 1. Existing fallback key remains readable & reusable while Keychain is unavailable.
		dirWithFallback := t.TempDir()
		fsStore := NewFileStore(dirWithFallback, WithPrivateFSOnly())
		if err := fsStore.Save(ctx, Record{
			Credentials: Credentials{ClientID: "123456789012-fb.apps.googleusercontent.com", Scopes: DefaultScopes()},
			Token:       TokenSet{AccessToken: syntheticSecret("acc", "fb", "1")},
		}); err != nil {
			t.Fatalf("seed fallback store: %v", err)
		}
		fbProvider := newKeychainBackedKeyProvider(dirWithFallback, keychainBackendOps{
			read:   func(context.Context) ([]byte, bool, error) { return nil, false, lockedErr },
			write:  func(context.Context, []byte) error { return lockedErr },
			delete: func(context.Context) error { return nil },
		})
		if _, backend, err := fbProvider.LoadExistingKey(ctx); err != nil || backend != keyBackendFS {
			t.Fatalf("LoadExistingKey(locked with fallback) = (%q, %v), want (%q, nil)", backend, err, keyBackendFS)
		}
		if _, backend, err := fbProvider.LoadOrCreateKey(ctx); err != nil || backend != keyBackendFS {
			t.Fatalf("LoadOrCreateKey(locked with fallback) = (%q, %v), want (%q, nil)", backend, err, keyBackendFS)
		}

		// 2. Encrypted store without fallback key + locked Keychain must fail closed.
		dirSplitBrain := t.TempDir()
		if err := os.WriteFile(filepath.Join(dirSplitBrain, recordFileName), []byte("sealed-by-keychain"), 0o600); err != nil {
			t.Fatalf("seed sealed record: %v", err)
		}
		sbProvider := newKeychainBackedKeyProvider(dirSplitBrain, keychainBackendOps{
			read:   func(context.Context) ([]byte, bool, error) { return nil, false, lockedErr },
			write:  func(context.Context, []byte) error { return lockedErr },
			delete: func(context.Context) error { return nil },
		})
		if _, _, err := sbProvider.LoadOrCreateKey(ctx); !errors.Is(err, lockedErr) {
			t.Fatalf("LoadOrCreateKey(locked + existing enc, no fallback) = %v, want %v", err, lockedErr)
		}
		if _, statErr := os.Stat(filepath.Join(dirSplitBrain, keyFileName)); !errors.Is(statErr, os.ErrNotExist) {
			t.Fatalf("split-brain guard unexpectedly created fallback key file: %v", statErr)
		}

		// 3. Fresh headless dir (no enc, no fallback) degrades cleanly to privatefs.
		dirFresh := t.TempDir()
		freshProvider := newKeychainBackedKeyProvider(dirFresh, keychainBackendOps{
			read:   func(context.Context) ([]byte, bool, error) { return nil, false, lockedErr },
			write:  func(context.Context, []byte) error { return lockedErr },
			delete: func(context.Context) error { return nil },
		})
		if key, backend, err := freshProvider.LoadOrCreateKey(ctx); err != nil || backend != keyBackendFS || len(key) != masterKeySize {
			t.Fatalf("LoadOrCreateKey(fresh headless) = (len=%d, backend=%q, err=%v)", len(key), backend, err)
		}
	})

	t.Run("DeleteKey deterministically removes fallback file even when keychain delete fails", func(t *testing.T) {
		dir := t.TempDir()
		if _, _, err := NewPrivateFSKeyProvider(dir).LoadOrCreateKey(ctx); err != nil {
			t.Fatalf("seed fallback key: %v", err)
		}
		var keychainDeleted atomic.Bool
		provider := newKeychainBackedKeyProvider(dir, keychainBackendOps{
			read:  func(context.Context) ([]byte, bool, error) { return nil, false, nil },
			write: func(context.Context, []byte) error { return nil },
			delete: func(context.Context) error {
				keychainDeleted.Store(true)
				return errors.New("keychain delete failed")
			},
		})
		err := provider.DeleteKey(ctx)
		if err == nil || !keychainDeleted.Load() {
			t.Fatalf("DeleteKey = %v, keychainDeleted=%v", err, keychainDeleted.Load())
		}
		if _, statErr := os.Stat(filepath.Join(dir, keyFileName)); !errors.Is(statErr, os.ErrNotExist) {
			t.Fatalf("DeleteKey did not remove stale fallback key file: %v", statErr)
		}
	})
}
