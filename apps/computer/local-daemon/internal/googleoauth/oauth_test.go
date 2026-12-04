package googleoauth

import (
	"context"
	"errors"
	"io"
	"math"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func syntheticSecret(parts ...string) string {
	return strings.Join(parts, "-")
}

func TestPKCEAndStateNonce(t *testing.T) {
	pair, err := GeneratePKCE()
	if err != nil {
		t.Fatalf("GeneratePKCE: %v", err)
	}
	if pair.Method != "S256" {
		t.Fatalf("method = %q, want S256", pair.Method)
	}
	if len(pair.CodeVerifier) != 43 {
		t.Fatalf("verifier len = %d, want 43", len(pair.CodeVerifier))
	}
	if !VerifyPKCE(pair.CodeVerifier, pair.CodeChallenge) {
		t.Fatal("VerifyPKCE returned false for valid pair")
	}
	if VerifyPKCE(pair.CodeVerifier+"x", pair.CodeChallenge) {
		t.Fatal("VerifyPKCE accepted tampered verifier")
	}
	if strings.Contains(pair.String(), pair.CodeVerifier) {
		t.Fatal("PKCEPair.String leaked code verifier")
	}

	now := time.Date(2026, 12, 4, 12, 0, 0, 0, time.UTC)
	clock := func() time.Time { return now }
	nonce, err := NewStateNonce(2*time.Minute, clock)
	if err != nil {
		t.Fatalf("NewStateNonce: %v", err)
	}
	if err := nonce.Consume("wrong-state"); !errors.Is(err, ErrInvalidState) {
		t.Fatalf("wrong state error = %v, want ErrInvalidState", err)
	}
	if err := nonce.Consume(nonce.Value()); err != nil {
		t.Fatalf("first valid Consume failed: %v", err)
	}
	// Single-use enforcement: replay must fail.
	if err := nonce.Consume(nonce.Value()); !errors.Is(err, ErrInvalidState) {
		t.Fatalf("replay Consume error = %v, want ErrInvalidState", err)
	}

	expiring, err := NewStateNonce(1*time.Minute, clock)
	if err != nil {
		t.Fatalf("NewStateNonce expiring: %v", err)
	}
	now = now.Add(2 * time.Minute)
	if err := expiring.Consume(expiring.Value()); !errors.Is(err, ErrStateExpired) {
		t.Fatalf("expired Consume error = %v, want ErrStateExpired", err)
	}
}

func TestScopesNormalization(t *testing.T) {
	normalized, err := NormalizeScopes([]string{
		"drive.readonly",
		"https://www.googleapis.com/auth/gmail.readonly",
		"gmail.readonly",
	})
	if err != nil {
		t.Fatalf("NormalizeScopes: %v", err)
	}
	keys := ScopeKeys(normalized)
	if len(keys) != 2 || keys[0] != ScopeGmailReadonly || keys[1] != ScopeDriveReadonly {
		t.Fatalf("keys = %v, want [gmail.readonly drive.readonly]", keys)
	}
	if _, err := NormalizeScopes([]string{"https://mail.google.com/"}); !errors.Is(err, ErrInvalidScope) {
		t.Fatalf("over-privileged scope error = %v, want ErrInvalidScope", err)
	}
	if _, err := NormalizeScopes(nil); !errors.Is(err, ErrInvalidScope) {
		t.Fatalf("empty scopes error = %v, want ErrInvalidScope", err)
	}
}

func TestEndpointsSSRFProtection(t *testing.T) {
	if err := ValidateOfficialGoogleURL(DefaultTokenEndpoint); err != nil {
		t.Fatalf("official token URL rejected: %v", err)
	}
	badURLs := []string{
		"http://oauth2.googleapis.com/token",
		"https://evil.example.com/token",
		"https://user:pass@oauth2.googleapis.com/token",
		"https://oauth2.googleapis.com:8443/token",
		"http://169.254.169.254/latest/meta-data/",
		"http://127.0.0.1:8080/token",
	}
	for _, raw := range badURLs {
		if err := ValidateOfficialGoogleURL(raw); !errors.Is(err, ErrUnsafeEndpoint) {
			t.Fatalf("ValidateOfficialGoogleURL(%q) = %v, want ErrUnsafeEndpoint", raw, err)
		}
	}
	if _, err := TestEndpoints(Endpoints{TokenURL: "https://evil.example.com/token"}); !errors.Is(err, ErrUnsafeEndpoint) {
		t.Fatalf("TestEndpoints accepted non-loopback URL: %v", err)
	}
}

func TestEncryptedFileStoreAndRedaction(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "google-oauth")
	store := NewFileStore(dir, WithPrivateFSOnly())

	clientSecret := syntheticSecret("test", "client", "sec", "998877")
	accessToken := syntheticSecret("test", "access", "tok", "112233")
	refreshToken := syntheticSecret("test", "refresh", "tok", "445566")

	rec := Record{
		Credentials: Credentials{
			ClientID:     "123456789012-demo.apps.googleusercontent.com",
			ClientSecret: clientSecret,
			Scopes:       DefaultScopes(),
			AccountEmail: "owner@example.test",
		},
		Token: TokenSet{
			AccessToken:  accessToken,
			RefreshToken: refreshToken,
			TokenType:    "Bearer",
			Scopes:       DefaultScopes(),
			ExpiresAt:    time.Now().Add(time.Hour).UTC(),
		},
	}

	// Verify String/GoString never emit secret values.
	for _, formatted := range []string{rec.String(), rec.GoString(), rec.Credentials.String(), rec.Token.String()} {
		if strings.Contains(formatted, clientSecret) || strings.Contains(formatted, accessToken) || strings.Contains(formatted, refreshToken) {
			t.Fatalf("formatted output leaked secret: %s", formatted)
		}
	}

	ctx := context.Background()
	if err := store.Save(ctx, rec); err != nil {
		t.Fatalf("Save: %v", err)
	}
	rawFile, err := os.ReadFile(filepath.Join(dir, recordFileName))
	if err != nil {
		t.Fatalf("read encrypted file: %v", err)
	}
	rawText := string(rawFile)
	if strings.Contains(rawText, clientSecret) || strings.Contains(rawText, accessToken) || strings.Contains(rawText, refreshToken) {
		t.Fatal("encrypted file on disk contained plaintext secrets")
	}
	if runtime.GOOS != "windows" {
		info, err := os.Stat(filepath.Join(dir, recordFileName))
		if err != nil {
			t.Fatalf("stat encrypted file: %v", err)
		}
		if info.Mode().Perm()&0o077 != 0 {
			t.Fatalf("encrypted file mode = %o, want owner-only 0600", info.Mode().Perm())
		}
	}

	loaded, found, err := store.Load(ctx)
	if err != nil || !found {
		t.Fatalf("Load: found=%v err=%v", found, err)
	}
	if loaded.Credentials.ClientSecret != clientSecret || loaded.Token.RefreshToken != refreshToken {
		t.Fatal("decrypted record did not round-trip credentials/tokens")
	}

	// Tampered ciphertext must fail AES-GCM authentication.
	rawFile[len(rawFile)-1] ^= 0xff
	if err := os.WriteFile(filepath.Join(dir, recordFileName), rawFile, 0o600); err != nil {
		t.Fatalf("tamper file: %v", err)
	}
	if _, _, err := store.Load(ctx); err == nil {
		t.Fatal("expected AES-GCM decryption error for tampered ciphertext")
	}

	if err := store.Delete(ctx); err != nil {
		t.Fatalf("Delete: %v", err)
	}
	if err := store.Delete(ctx); err != nil {
		t.Fatalf("second Delete should be idempotent: %v", err)
	}
}

func TestLoopbackPKCEFlowRefreshDeduplicationAndDisconnect(t *testing.T) {
	ctx := context.Background()
	clientID := "987654321098-testapp.apps.googleusercontent.com"
	clientSecret := syntheticSecret("secret", "byo", "001")
	initialAccess := syntheticSecret("acc", "initial", "001")
	initialRefresh := syntheticSecret("ref", "initial", "001")
	rotatedAccess := syntheticSecret("acc", "rotated", "002")
	rotatedRefresh := syntheticSecret("ref", "rotated", "002")

	var capturedChallenge string
	var refreshCalls atomic.Int32
	var revokedToken atomic.Value

	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/token":
			body, _ := io.ReadAll(r.Body)
			form, _ := url.ParseQuery(string(body))
			switch form.Get("grant_type") {
			case "authorization_code":
				if form.Get("client_id") != clientID || form.Get("client_secret") != clientSecret {
					w.WriteHeader(http.StatusUnauthorized)
					_, _ = io.WriteString(w, `{"error":"invalid_client"}`)
					return
				}
				if !VerifyPKCE(form.Get("code_verifier"), capturedChallenge) {
					w.WriteHeader(http.StatusBadRequest)
					_, _ = io.WriteString(w, `{"error":"invalid_grant","error_description":"pkce mismatch"}`)
					return
				}
				w.Header().Set("Content-Type", "application/json")
				_, _ = io.WriteString(w, `{"access_token":"`+initialAccess+`","refresh_token":"`+initialRefresh+`","token_type":"Bearer","expires_in":3600,"scope":"https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/calendar.readonly"}`)
			case "refresh_token":
				time.Sleep(25 * time.Millisecond)
				refreshCalls.Add(1)
				if form.Get("refresh_token") != initialRefresh {
					w.WriteHeader(http.StatusBadRequest)
					_, _ = io.WriteString(w, `{"error":"invalid_grant","error_description":"token revoked"}`)
					return
				}
				w.Header().Set("Content-Type", "application/json")
				_, _ = io.WriteString(w, `{"access_token":"`+rotatedAccess+`","refresh_token":"`+rotatedRefresh+`","token_type":"Bearer","expires_in":3600}`)
			default:
				w.WriteHeader(http.StatusBadRequest)
			}
		case "/revoke":
			body, _ := io.ReadAll(r.Body)
			form, _ := url.ParseQuery(string(body))
			revokedToken.Store(form.Get("token"))
			w.WriteHeader(http.StatusOK)
		case "/gmail/v1/users/me/profile":
			if r.Header.Get("Authorization") != "Bearer "+initialAccess {
				w.WriteHeader(http.StatusUnauthorized)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"emailAddress":"alice@example.test","messagesTotal":42,"threadsTotal":12,"historyId":"1001"}`)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer server.Close()

	ep, err := TestEndpoints(Endpoints{
		AuthURL:   server.URL + "/auth",
		TokenURL:  server.URL + "/token",
		RevokeURL: server.URL + "/revoke",
		GmailBase: server.URL,
	})
	if err != nil {
		t.Fatalf("TestEndpoints: %v", err)
	}

	var nowMu sync.Mutex
	currentTime := time.Date(2026, 12, 4, 15, 0, 0, 0, time.UTC)
	nowFn := func() time.Time {
		nowMu.Lock()
		defer nowMu.Unlock()
		return currentTime
	}

	store := NewFileStore(t.TempDir(), WithPrivateFSOnly())
	mgr, err := NewManager(store, WithEndpoints(ep), WithClock(nowFn))
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}

	session, err := mgr.StartLoopbackSession(ctx, ConnectOptions{
		ClientID:     clientID,
		ClientSecret: clientSecret,
		Scopes:       []string{ScopeGmailReadonly, ScopeCalendarReadonly},
		StateTTL:     2 * time.Minute,
	})
	if err != nil {
		t.Fatalf("StartLoopbackSession: %v", err)
	}
	parsedAuth, err := url.Parse(session.AuthorizeURL)
	if err != nil {
		t.Fatalf("parse AuthorizeURL: %v", err)
	}
	capturedChallenge = parsedAuth.Query().Get("code_challenge")
	if parsedAuth.Query().Get("code_challenge_method") != "S256" {
		t.Fatalf("unexpected code_challenge_method = %q", parsedAuth.Query().Get("code_challenge_method"))
	}

	// Bad state should return HTTP 400 and keep waiting for the legitimate callback.
	badResp, err := http.Get(session.RedirectURI + "?state=tampered&code=bad")
	if err != nil {
		t.Fatalf("bad callback GET: %v", err)
	}
	_ = badResp.Body.Close()
	if badResp.StatusCode != http.StatusBadRequest {
		t.Fatalf("bad state status = %d, want 400", badResp.StatusCode)
	}

	// Valid callback completes Wait().
	waitDone := make(chan struct {
		status StatusReport
		err    error
	}, 1)
	go func() {
		st, waitErr := session.Wait(ctx)
		waitDone <- struct {
			status StatusReport
			err    error
		}{status: st, err: waitErr}
	}()

	goodResp, err := http.Get(session.RedirectURI + "?state=" + url.QueryEscape(session.State) + "&code=auth-code-123")
	if err != nil {
		t.Fatalf("good callback GET: %v", err)
	}
	_ = goodResp.Body.Close()
	if goodResp.StatusCode != http.StatusOK {
		t.Fatalf("valid callback status = %d, want 200", goodResp.StatusCode)
	}

	outcome := <-waitDone
	if outcome.err != nil {
		t.Fatalf("Wait failed: %v", outcome.err)
	}
	if !outcome.status.Connected || outcome.status.AccountEmail != "alice@example.test" {
		t.Fatalf("unexpected status after connect: %+v", outcome.status)
	}

	// Advance clock past expiry and fire 12 concurrent AccessToken() calls:
	// mutex deduplication must trigger exactly ONE refresh HTTP call and rotate refresh token.
	nowMu.Lock()
	currentTime = currentTime.Add(65 * time.Minute)
	nowMu.Unlock()

	var wg sync.WaitGroup
	errs := make(chan error, 12)
	tokens := make(chan string, 12)
	for range 12 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			tok, tokErr := mgr.AccessToken(ctx)
			if tokErr != nil {
				errs <- tokErr
				return
			}
			tokens <- tok
		}()
	}
	wg.Wait()
	close(errs)
	close(tokens)
	for tokErr := range errs {
		t.Fatalf("concurrent AccessToken error: %v", tokErr)
	}
	for tok := range tokens {
		if tok != rotatedAccess {
			t.Fatalf("got access token %q, want rotated token", tok)
		}
	}
	if calls := refreshCalls.Load(); calls != 1 {
		t.Fatalf("refresh calls = %d, want 1 (mutex deduplication)", calls)
	}

	// Disconnect must revoke the rotated refresh token remotely and wipe disk state.
	disc, err := mgr.Disconnect(ctx, true)
	if err != nil {
		t.Fatalf("Disconnect: %v", err)
	}
	if !disc.Disconnected || !disc.RemoteRevoked {
		t.Fatalf("unexpected disconnect result: %+v", disc)
	}
	if got, _ := revokedToken.Load().(string); got != rotatedRefresh {
		t.Fatalf("revoked token mismatch: got %q", got)
	}
	postStatus, err := mgr.Status(ctx)
	if err != nil {
		t.Fatalf("post-disconnect Status: %v", err)
	}
	if postStatus.Configured || postStatus.Connected {
		t.Fatalf("expected clean state after disconnect, got %+v", postStatus)
	}
}

type trackingExistingKeyProvider struct {
	key           []byte
	existingErr   error
	createCalls   atomic.Int32
	existingCalls atomic.Int32
}

func (p *trackingExistingKeyProvider) LoadExistingKey(ctx context.Context) ([]byte, string, error) {
	p.existingCalls.Add(1)
	if ctx != nil {
		if err := ctx.Err(); err != nil {
			return nil, "", err
		}
	}
	if p.existingErr != nil {
		return nil, "", p.existingErr
	}
	return append([]byte(nil), p.key...), keyBackendKeychn, nil
}

func (p *trackingExistingKeyProvider) LoadOrCreateKey(ctx context.Context) ([]byte, string, error) {
	p.createCalls.Add(1)
	if ctx != nil {
		if err := ctx.Err(); err != nil {
			return nil, "", err
		}
	}
	return append([]byte(nil), p.key...), keyBackendKeychn, nil
}

func (p *trackingExistingKeyProvider) DeleteKey(_ context.Context) error { return nil }

func TestFileStoreLoadNeverCreatesKeyOrClobbersOnCancelledContext(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "google-oauth-ro")
	masterKey := make([]byte, masterKeySize)
	for i := range masterKey {
		masterKey[i] = byte(i + 7)
	}
	provider := &trackingExistingKeyProvider{key: masterKey}
	store := NewFileStore(dir, WithKeyProvider(provider))

	rec := Record{
		Credentials: Credentials{
			ClientID:     "123456789012-ro.apps.googleusercontent.com",
			ClientSecret: syntheticSecret("sec", "ro", "1"),
			Scopes:       DefaultScopes(),
		},
		Token: TokenSet{
			AccessToken:  syntheticSecret("acc", "ro", "1"),
			RefreshToken: syntheticSecret("ref", "ro", "1"),
		},
	}
	if err := store.Save(context.Background(), rec); err != nil {
		t.Fatalf("Save: %v", err)
	}
	if provider.createCalls.Load() != 1 {
		t.Fatalf("Save createCalls = %d, want 1", provider.createCalls.Load())
	}

	// Load with a cancelled context must fail fast and MUST NOT invoke LoadOrCreateKey.
	cancelledCtx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, _, err := store.Load(cancelledCtx); !errors.Is(err, context.Canceled) {
		t.Fatalf("Load(cancelled) = %v, want context.Canceled", err)
	}
	if provider.createCalls.Load() != 1 || provider.existingCalls.Load() != 1 {
		t.Fatalf("cancelled Load must use LoadExistingKey only: create=%d existing=%d",
			provider.createCalls.Load(), provider.existingCalls.Load())
	}

	// PrivateFS-only store: Load when key file is absent must NOT create a new google_oauth.key.
	privateDir := filepath.Join(t.TempDir(), "google-oauth-privatefs")
	privateStore := NewFileStore(privateDir, WithPrivateFSOnly())
	if err := privateStore.Save(context.Background(), rec); err != nil {
		t.Fatalf("privateStore.Save: %v", err)
	}
	if err := os.Remove(filepath.Join(privateDir, keyFileName)); err != nil {
		t.Fatalf("remove master key: %v", err)
	}
	if _, _, err := privateStore.Load(context.Background()); err == nil {
		t.Fatal("expected Load without master key to fail")
	}
	if _, statErr := os.Stat(filepath.Join(privateDir, keyFileName)); !errors.Is(statErr, os.ErrNotExist) {
		t.Fatalf("Load unexpectedly created a new master key file: statErr=%v", statErr)
	}
}

func TestOAuthTokenSanitizationExpiresOverflowAndQueryRedaction(t *testing.T) {
	ctx := context.Background()
	fixedNow := time.Date(2026, 12, 4, 23, 0, 0, 0, time.UTC)

	var mode atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/token":
			w.Header().Set("Content-Type", "application/json")
			switch mode.Load() {
			case 0:
				// Malicious CR/LF in access_token must be rejected.
				_, _ = io.WriteString(w, `{"access_token":"bad\r\nX-Injected: 1","expires_in":3600}`)
			default:
				// Extreme expires_in must not overflow time.Duration into the past.
				_, _ = io.WriteString(w, `{"access_token":"`+syntheticSecret("acc", "clamped", "1")+`","expires_in":9223372036854775807}`)
			}
		case "/gmail/v1/users/me/messages":
			// Redirect fails client.Do with *url.Error carrying sensitive ?q=... query.
			http.Redirect(w, r, "https://evil.example.test/steal", http.StatusFound)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	t.Cleanup(srv.Close)

	ep, err := TestEndpoints(Endpoints{
		TokenURL:  srv.URL + "/token",
		RevokeURL: srv.URL + "/revoke",
		GmailBase: srv.URL,
	})
	if err != nil {
		t.Fatalf("TestEndpoints: %v", err)
	}
	store := NewFileStore(filepath.Join(t.TempDir(), "oauth-hardening"), WithPrivateFSOnly())
	seedTok := syntheticSecret("acc", "seed", "1")
	seedRef := syntheticSecret("ref", "seed", "1")
	if err := store.Save(ctx, Record{
		Credentials: Credentials{
			ClientID:     "123456789012-harden.apps.googleusercontent.com",
			ClientSecret: syntheticSecret("sec", "harden", "1"),
			Scopes:       DefaultScopes(),
		},
		Token: TokenSet{
			AccessToken:  seedTok,
			RefreshToken: seedRef,
			ExpiresAt:    fixedNow.Add(-time.Minute),
		},
	}); err != nil {
		t.Fatalf("Save: %v", err)
	}
	mgr, err := NewManager(store, WithEndpoints(ep), WithClock(func() time.Time { return fixedNow }))
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}

	// 1. CR/LF token injection is rejected.
	mode.Store(0)
	if _, err := mgr.AccessToken(ctx); err == nil {
		t.Fatal("expected CR/LF access_token to be rejected")
	}

	// 2. Extreme expires_in (math.MaxInt64) clamps safely without integer overflow.
	mode.Store(1)
	tok, err := mgr.AccessToken(ctx)
	if err != nil || tok != syntheticSecret("acc", "clamped", "1") {
		t.Fatalf("AccessToken with huge expires_in = (%q, %v)", tok, err)
	}
	status, err := mgr.Status(ctx)
	if err != nil || status.TokenExpiresAt == nil {
		t.Fatalf("Status = (%+v, %v)", status, err)
	}
	if !status.TokenExpiresAt.After(fixedNow) || status.TokenExpiresAt.Sub(fixedNow) > time.Duration(maxOAuthExpiresInSeconds)*time.Second {
		t.Fatalf("clamped TokenExpiresAt = %v (now=%v), expected within 365d future", status.TokenExpiresAt, fixedNow)
	}
	_ = math.MaxInt64

	// 3. Gmail transport errors must NOT leak sensitive search query parameters (?q=...).
	sensitiveQuery := "secret-bank-wire-code-991827"
	_, err = NewGmailClient(mgr).ListMessages(ctx, ListMessagesOptions{Query: sensitiveQuery})
	if err == nil {
		t.Fatal("expected redirect error from Gmail ListMessages")
	}
	if strings.Contains(err.Error(), sensitiveQuery) {
		t.Fatalf("Gmail API transport error leaked sensitive query parameter: %v", err)
	}
}
