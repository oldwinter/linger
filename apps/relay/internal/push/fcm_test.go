package push

import (
	"context"
	"crypto"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

var (
	cachedRSA2048Once sync.Once
	cachedRSA2048Key  *rsa.PrivateKey
	cachedRSA2048PEM  []byte
	cachedRSA2048Err  error
)

func generateTestRSAKey(t *testing.T, bits int) (*rsa.PrivateKey, []byte) {
	t.Helper()
	if bits == 2048 {
		cachedRSA2048Once.Do(func() {
			key, err := rsa.GenerateKey(rand.Reader, 2048)
			if err != nil {
				cachedRSA2048Err = err
				return
			}
			der, err := x509.MarshalPKCS8PrivateKey(key)
			if err != nil {
				cachedRSA2048Err = err
				return
			}
			cachedRSA2048Key = key
			cachedRSA2048PEM = pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: der})
		})
		if cachedRSA2048Err != nil {
			t.Fatalf("generate rsa key: %v", cachedRSA2048Err)
		}
		return cachedRSA2048Key, append([]byte(nil), cachedRSA2048PEM...)
	}
	key, err := rsa.GenerateKey(rand.Reader, bits)
	if err != nil {
		t.Fatalf("generate rsa key: %v", err)
	}
	der, err := x509.MarshalPKCS8PrivateKey(key)
	if err != nil {
		t.Fatalf("marshal pkcs8 rsa key: %v", err)
	}
	return key, pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: der})
}

func verifyRS256JWT(t *testing.T, jwt string, pub *rsa.PublicKey) (map[string]any, map[string]any) {
	t.Helper()
	parts := strings.Split(jwt, ".")
	if len(parts) != 3 {
		t.Fatalf("jwt has %d segments, want 3", len(parts))
	}
	headerRaw, err := base64.RawURLEncoding.DecodeString(parts[0])
	if err != nil {
		t.Fatalf("decode header: %v", err)
	}
	claimsRaw, err := base64.RawURLEncoding.DecodeString(parts[1])
	if err != nil {
		t.Fatalf("decode claims: %v", err)
	}
	sigRaw, err := base64.RawURLEncoding.DecodeString(parts[2])
	if err != nil {
		t.Fatalf("decode signature: %v", err)
	}
	digest := sha256.Sum256([]byte(parts[0] + "." + parts[1]))
	if err := rsa.VerifyPKCS1v15(pub, crypto.SHA256, digest[:], sigRaw); err != nil {
		t.Fatalf("rs256 jwt signature verification failed: %v", err)
	}
	header := map[string]any{}
	claims := map[string]any{}
	if err := json.Unmarshal(headerRaw, &header); err != nil {
		t.Fatalf("unmarshal header: %v", err)
	}
	if err := json.Unmarshal(claimsRaw, &claims); err != nil {
		t.Fatalf("unmarshal claims: %v", err)
	}
	return header, claims
}

func TestFCMBackendRS256AssertionOAuth2AndDelivery(t *testing.T) {
	t.Parallel()
	key, keyPEM := generateTestRSAKey(t, 2048)
	now := time.Date(2026, 12, 4, 16, 0, 0, 0, time.UTC)
	const serviceAccount = "fcm-sender@linger-prod.iam.gserviceaccount.com"
	const projectID = "linger-prod"
	const regToken = "fcm_android_token_example:APA91bHun4MxP5egoKMwt2KZFBaFUH-1RYqx"

	var oauthGrantType, oauthAssertion string
	var oauthURL string
	oauthSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if err := r.ParseForm(); err != nil {
			t.Errorf("parse oauth form: %v", err)
		}
		oauthGrantType = r.FormValue("grant_type")
		oauthAssertion = r.FormValue("assertion")
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"access_token":"ya29.test-access-token-1","expires_in":3600,"token_type":"Bearer"}`)
	}))
	t.Cleanup(oauthSrv.Close)
	oauthURL = oauthSrv.URL

	type fcmReq struct {
		path string
		auth string
		body map[string]any
	}
	var got []fcmReq
	fcmSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		got = append(got, fcmReq{
			path: r.URL.Path,
			auth: r.Header.Get("Authorization"),
			body: body,
		})
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"name":"projects/linger-prod/messages/0:1234"}`)
	}))
	t.Cleanup(fcmSrv.Close)

	backend, err := NewFCMBackend(FCMConfig{
		ProjectID:     projectID,
		ClientEmail:   serviceAccount,
		PrivateKeyPEM: keyPEM,
		Endpoint:      fcmSrv.URL,
		TokenURL:      oauthURL,
		Client:        fcmSrv.Client(),
		Now:           func() time.Time { return now },
	})
	if err != nil {
		t.Fatalf("NewFCMBackend: %v", err)
	}

	status, err := backend.Deliver(context.Background(), Alert{
		Token: regToken,
		Title: alertTitle,
		Body:  alertBody("terminal_blocked", "en"),
		Kind:  "terminal_blocked",
		Level: "time-sensitive",
		Data: map[string]string{
			"kind":     "terminal_blocked",
			"host_id":  host,
			"room_id":  "room_7",
			"event_id": "evt_7",
		},
	})
	if err != nil || status != DeliveryOK {
		t.Fatalf("Deliver = (%v, %v), want (DeliveryOK, nil)", status, err)
	}

	if oauthGrantType != fcmJWTBearerGrant {
		t.Fatalf("grant_type = %q, want %q", oauthGrantType, fcmJWTBearerGrant)
	}
	header, claims := verifyRS256JWT(t, oauthAssertion, &key.PublicKey)
	if header["alg"] != "RS256" || header["typ"] != "JWT" {
		t.Fatalf("assertion header = %v", header)
	}
	if claims["iss"] != serviceAccount ||
		claims["scope"] != fcmMessagingScope ||
		claims["aud"] != oauthURL ||
		int64(claims["iat"].(float64)) != now.Unix() ||
		int64(claims["exp"].(float64)) != now.Add(time.Hour).Unix() {
		t.Fatalf("assertion claims = %v", claims)
	}

	if len(got) != 1 {
		t.Fatalf("captured %d FCM sends, want 1", len(got))
	}
	if got[0].path != "/v1/projects/"+projectID+"/messages:send" {
		t.Fatalf("FCM path = %q", got[0].path)
	}
	if got[0].auth != "Bearer ya29.test-access-token-1" {
		t.Fatalf("FCM auth = %q", got[0].auth)
	}
	msg := got[0].body["message"].(map[string]any)
	if msg["token"] != regToken {
		t.Fatalf("message.token = %v", msg["token"])
	}
	notif := msg["notification"].(map[string]any)
	if notif["title"] != "Linger" || notif["body"] != "A coding terminal is waiting for input" {
		t.Fatalf("message.notification = %v", notif)
	}
	androidCfg := msg["android"].(map[string]any)
	if androidCfg["priority"] != "HIGH" || androidCfg["collapse_key"] != "terminal_blocked:room_7" {
		t.Fatalf("message.android = %v", androidCfg)
	}
	androidNotif := androidCfg["notification"].(map[string]any)
	if androidNotif["channel_id"] != "terminal_blocked" ||
		androidNotif["notification_priority"] != "PRIORITY_HIGH" ||
		androidNotif["tag"] != "terminal_blocked:room_7" ||
		androidNotif["sound"] != "default" {
		t.Fatalf("message.android.notification = %v", androidNotif)
	}
	data := msg["data"].(map[string]any)
	if data["kind"] != "terminal_blocked" || data["host_id"] != host || data["room_id"] != "room_7" || data["event_id"] != "evt_7" {
		t.Fatalf("message.data = %v", data)
	}
}

func TestFCMBackendOAuth2CachingDeduplicationAndEarlyRefresh(t *testing.T) {
	t.Parallel()
	_, keyPEM := generateTestRSAKey(t, 2048)
	var clockMu sync.Mutex
	now := time.Date(2026, 12, 4, 16, 0, 0, 0, time.UTC)
	getNow := func() time.Time {
		clockMu.Lock()
		defer clockMu.Unlock()
		return now
	}
	setNow := func(next time.Time) {
		clockMu.Lock()
		now = next
		clockMu.Unlock()
	}

	var oauthCalls atomic.Int32
	oauthGate := make(chan struct{})
	firstExchangeStarted := make(chan struct{})

	oauthSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		n := oauthCalls.Add(1)
		if n == 1 {
			close(firstExchangeStarted)
			<-oauthGate
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = fmt.Fprintf(w, `{"access_token":"ya29.token-%d","expires_in":3600}`, n)
	}))
	t.Cleanup(oauthSrv.Close)

	var rejectUnauthorized atomic.Bool
	var authMu sync.Mutex
	var seenAuth []string
	fcmSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		authMu.Lock()
		seenAuth = append(seenAuth, r.Header.Get("Authorization"))
		authMu.Unlock()
		if rejectUnauthorized.Swap(false) {
			w.WriteHeader(http.StatusUnauthorized)
			_, _ = io.WriteString(w, `{"error":{"code":401,"status":"UNAUTHENTICATED"}}`)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"name":"projects/p/messages/1"}`)
	}))
	t.Cleanup(fcmSrv.Close)

	backend, err := NewFCMBackend(FCMConfig{
		ProjectID:     "p",
		ClientEmail:   "svc@p.iam.gserviceaccount.com",
		PrivateKeyPEM: keyPEM,
		Endpoint:      fcmSrv.URL,
		TokenURL:      oauthSrv.URL,
		Client:        fcmSrv.Client(),
		Now:           getNow,
	})
	if err != nil {
		t.Fatalf("NewFCMBackend: %v", err)
	}

	alert := Alert{
		Token: "fcm_reg_token_concurrent_123456",
		Title: alertTitle,
		Body:  alertBody("decision", "en"),
		Kind:  "decision",
		Level: "time-sensitive",
		Data:  map[string]string{"kind": "decision", "room_id": "room_1"},
	}

	const workers = 10
	var wg sync.WaitGroup
	for range workers {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if st, err := backend.Deliver(context.Background(), alert); err != nil || st != DeliveryOK {
				t.Errorf("concurrent Deliver = (%v, %v)", st, err)
			}
		}()
	}
	<-firstExchangeStarted
	time.Sleep(5 * time.Millisecond)
	close(oauthGate)
	wg.Wait()

	if got := oauthCalls.Load(); got != 1 {
		t.Fatalf("concurrent cold cache triggered %d OAuth2 exchanges, want 1", got)
	}

	// Still cached at +54m (5m early refresh threshold is at +55m).
	setNow(getNow().Add(54 * time.Minute))
	if _, err := backend.Deliver(context.Background(), alert); err != nil {
		t.Fatalf("Deliver before early refresh: %v", err)
	}
	if got := oauthCalls.Load(); got != 1 {
		t.Fatalf("OAuth2 exchanges at +54m = %d, want 1", got)
	}

	// Early refresh triggers at +55m.
	setNow(getNow().Add(time.Minute))
	if _, err := backend.Deliver(context.Background(), alert); err != nil {
		t.Fatalf("Deliver at early refresh: %v", err)
	}
	if got := oauthCalls.Load(); got != 2 {
		t.Fatalf("OAuth2 exchanges at +55m = %d, want 2", got)
	}

	// 401 from FCM invalidates the cached access token for the subsequent send.
	rejectUnauthorized.Store(true)
	if _, err := backend.Deliver(context.Background(), alert); err == nil {
		t.Fatal("expected 401 delivery error")
	}
	if _, err := backend.Deliver(context.Background(), alert); err != nil {
		t.Fatalf("Deliver after 401 refresh: %v", err)
	}
	if got := oauthCalls.Load(); got != 3 {
		t.Fatalf("OAuth2 exchanges after 401 invalidation = %d, want 3", got)
	}
	authMu.Lock()
	lastAuth := seenAuth[len(seenAuth)-1]
	authMu.Unlock()
	if lastAuth != "Bearer ya29.token-3" {
		t.Fatalf("last Authorization = %q, want Bearer ya29.token-3", lastAuth)
	}
}

func TestFCMBackendPermanentFailureClassification(t *testing.T) {
	t.Parallel()
	_, keyPEM := generateTestRSAKey(t, 2048)
	oauthSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = io.WriteString(w, `{"access_token":"ya29.tok","expires_in":3600}`)
	}))
	t.Cleanup(oauthSrv.Close)

	cases := []struct {
		name     string
		status   int
		body     string
		wantGone bool
		wantErr  bool
	}{
		{
			name:   "404_unregistered_detail",
			status: http.StatusNotFound,
			body: `{
				"error": {
					"code": 404,
					"message": "Requested entity was not found.",
					"status": "NOT_FOUND",
					"details": [{"@type":"type.googleapis.com/google.firebase.fcm.v1.FcmError","errorCode":"UNREGISTERED"}]
				}
			}`,
			wantGone: true,
		},
		{
			name:     "400_invalid_argument",
			status:   http.StatusBadRequest,
			body:     `{"error":{"code":400,"status":"INVALID_ARGUMENT"}}`,
			wantGone: true,
		},
		{
			name:     "403_sender_id_mismatch",
			status:   http.StatusForbidden,
			body:     `{"error":{"code":403,"status":"PERMISSION_DENIED","details":[{"errorCode":"SENDER_ID_MISMATCH"}]}}`,
			wantGone: true,
		},
		{
			name:    "404_not_found_without_unregistered_does_not_evict",
			status:  http.StatusNotFound,
			body:    `{"error":{"code":404,"status":"NOT_FOUND"}}`,
			wantErr: true,
		},
		{
			name:    "503_unavailable_transient",
			status:  http.StatusServiceUnavailable,
			body:    `{"error":{"code":503,"status":"UNAVAILABLE"}}`,
			wantErr: true,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			fcmSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				w.WriteHeader(tc.status)
				_, _ = io.WriteString(w, tc.body)
			}))
			t.Cleanup(fcmSrv.Close)

			backend, err := NewFCMBackend(FCMConfig{
				ProjectID:     "linger-test",
				ClientEmail:   "svc@linger-test.iam.gserviceaccount.com",
				PrivateKeyPEM: keyPEM,
				Endpoint:      fcmSrv.URL,
				TokenURL:      oauthSrv.URL,
				Client:        fcmSrv.Client(),
			})
			if err != nil {
				t.Fatalf("NewFCMBackend: %v", err)
			}
			gotStatus, err := backend.Deliver(context.Background(), Alert{
				Token: "fcm_reg_token_example_123456",
				Title: alertTitle,
				Body:  "body",
				Kind:  "message",
				Level: "active",
				Data:  map[string]string{"kind": "message", "room_id": "room_1"},
			})
			if tc.wantErr && err == nil {
				t.Fatal("expected error, got nil")
			}
			if !tc.wantErr && err != nil {
				t.Fatalf("unexpected error: %v", err)
			}
			if tc.wantGone && gotStatus != DeliveryGone {
				t.Fatalf("status = %v, want DeliveryGone", gotStatus)
			}
			if !tc.wantGone && gotStatus == DeliveryGone {
				t.Fatal("unexpected DeliveryGone on transient/config error")
			}
		})
	}
}

func TestFCMBackendSecurityHardening(t *testing.T) {
	t.Parallel()
	_, keyPEM := generateTestRSAKey(t, 2048)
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

	// Redirect blocked during OAuth2 token exchange.
	b1, err := NewFCMBackend(FCMConfig{
		ProjectID:     "p",
		ClientEmail:   "svc@p.iam.gserviceaccount.com",
		PrivateKeyPEM: keyPEM,
		Endpoint:      spy.URL,
		TokenURL:      redirector.URL,
		Client:        redirector.Client(),
	})
	if err != nil {
		t.Fatalf("NewFCMBackend: %v", err)
	}
	if _, err := b1.Deliver(context.Background(), Alert{
		Token: "fcm_token_redirect_test_1", Title: alertTitle, Body: "b", Kind: "message", Level: "active",
		Data: map[string]string{"kind": "message", "room_id": "r1"},
	}); err == nil {
		t.Fatal("expected OAuth2 redirect to fail")
	}
	if spyHits.Load() != 0 {
		t.Fatalf("spy hit %d times on OAuth2 redirect, want 0", spyHits.Load())
	}

	// Redirect blocked during FCM v1 send.
	oauthOK := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = io.WriteString(w, `{"access_token":"ya29.secret","expires_in":3600}`)
	}))
	t.Cleanup(oauthOK.Close)
	b2, err := NewFCMBackend(FCMConfig{
		ProjectID:     "p",
		ClientEmail:   "svc@p.iam.gserviceaccount.com",
		PrivateKeyPEM: keyPEM,
		Endpoint:      redirector.URL,
		TokenURL:      oauthOK.URL,
		Client:        redirector.Client(),
	})
	if err != nil {
		t.Fatalf("NewFCMBackend: %v", err)
	}
	if _, err := b2.Deliver(context.Background(), Alert{
		Token: "fcm_token_redirect_test_2", Title: alertTitle, Body: "b", Kind: "message", Level: "active",
		Data: map[string]string{"kind": "message", "room_id": "r1"},
	}); err == nil {
		t.Fatal("expected FCM send redirect to fail")
	}
	if spyHits.Load() != 0 {
		t.Fatalf("spy hit %d times on FCM redirect, want 0", spyHits.Load())
	}

	// Reject ECDSA key and weak 1024-bit RSA key.
	_, ecPEM := generateTestAPNsKey(t, elliptic.P256())
	if _, err := NewFCMBackend(FCMConfig{
		ProjectID: "p", ClientEmail: "svc@p.iam.gserviceaccount.com", PrivateKeyPEM: ecPEM,
	}); err == nil {
		t.Fatal("expected ECDSA key to be rejected by FCM backend")
	}
	_, weakRSA := generateTestRSAKey(t, 1024)
	if _, err := NewFCMBackend(FCMConfig{
		ProjectID: "p", ClientEmail: "svc@p.iam.gserviceaccount.com", PrivateKeyPEM: weakRSA,
	}); err == nil {
		t.Fatal("expected 1024-bit RSA key to be rejected by FCM backend")
	}
}

func TestFCMAuditHardeningLeaderCancelOverflowAndPathTraversal(t *testing.T) {
	t.Parallel()
	_, keyPEM := generateTestRSAKey(t, 2048)

	// 1. Reject path-traversal ProjectID and control chars in ClientEmail.
	for name, cfg := range map[string]FCMConfig{
		"dotdot_project": {ProjectID: "..", ClientEmail: "svc@p.iam.gserviceaccount.com", PrivateKeyPEM: keyPEM},
		"slash_project":  {ProjectID: "proj/evil", ClientEmail: "svc@p.iam.gserviceaccount.com", PrivateKeyPEM: keyPEM},
		"email_crlf":     {ProjectID: "p", ClientEmail: "svc@p.iam.gserviceaccount.com\r\nX: 1", PrivateKeyPEM: keyPEM},
	} {
		if _, err := NewFCMBackend(cfg); err == nil {
			t.Fatalf("%s: expected invalid FCM config to be rejected", name)
		}
	}

	// 2. Reject CR/LF in OAuth2 access_token.
	badTokOAuth := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = io.WriteString(w, `{"access_token":"bad\r\nX-Injected: 1","expires_in":3600}`)
	}))
	t.Cleanup(badTokOAuth.Close)
	badTokBackend, err := NewFCMBackend(FCMConfig{
		ProjectID: "p", ClientEmail: "svc@p.iam.gserviceaccount.com", PrivateKeyPEM: keyPEM,
		Endpoint: badTokOAuth.URL, TokenURL: badTokOAuth.URL, Client: badTokOAuth.Client(),
	})
	if err != nil {
		t.Fatalf("NewFCMBackend: %v", err)
	}
	if _, err := badTokBackend.oauthAccessToken(context.Background()); err == nil {
		t.Fatal("expected CR/LF access_token from OAuth2 endpoint to be rejected")
	}

	// 3. Extreme expires_in clamps safely without int64 overflow.
	if ttl := clampFCMTokenTTL(math.MaxInt64); ttl <= 0 || ttl > time.Duration(fcmMaxTokenTTLSeconds)*time.Second {
		t.Fatalf("clampFCMTokenTTL(MaxInt64) = %v, want bounded positive duration", ttl)
	}

	// 4. Leader cancellation unblocks leader promptly while deduplicated waiter still succeeds.
	exchangeStarted := make(chan struct{})
	releaseExchange := make(chan struct{})
	oauthTokenVal := strings.Join([]string{"ya29", "fcm", "leader", "cancel"}, ".")
	oauthSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		close(exchangeStarted)
		<-releaseExchange
		_, _ = io.WriteString(w, `{"access_token":"`+oauthTokenVal+`","expires_in":3600}`)
	}))
	t.Cleanup(oauthSrv.Close)

	var clockMu sync.Mutex
	fixedNow := time.Date(2026, 12, 4, 23, 50, 0, 0, time.UTC)
	getNow := func() time.Time {
		clockMu.Lock()
		defer clockMu.Unlock()
		return fixedNow
	}

	backend, err := NewFCMBackend(FCMConfig{
		ProjectID: "p", ClientEmail: "svc@p.iam.gserviceaccount.com", PrivateKeyPEM: keyPEM,
		Endpoint: oauthSrv.URL, TokenURL: oauthSrv.URL, Client: oauthSrv.Client(), Now: getNow,
	})
	if err != nil {
		t.Fatalf("NewFCMBackend: %v", err)
	}

	leaderCtx, leaderCancel := context.WithCancel(context.Background())
	leaderDone := make(chan error, 1)
	go func() {
		_, err := backend.oauthAccessToken(leaderCtx)
		leaderDone <- err
	}()
	<-exchangeStarted

	waiterDone := make(chan struct {
		tok string
		err error
	}, 1)
	go func() {
		tok, err := backend.oauthAccessToken(context.Background())
		waiterDone <- struct {
			tok string
			err error
		}{tok: tok, err: err}
	}()
	time.Sleep(20 * time.Millisecond)

	// Cancel leader BEFORE OAuth server responds: leader must return promptly.
	leaderCancel()
	select {
	case err := <-leaderDone:
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("leader error = %v, want context.Canceled", err)
		}
	case <-time.After(time.Second):
		t.Fatal("leader blocked waiting for exchange after ctx cancellation")
	}

	// Release OAuth server: waiter must receive the exchanged token cleanly.
	close(releaseExchange)
	select {
	case res := <-waiterDone:
		if res.err != nil || res.tok != oauthTokenVal {
			t.Fatalf("waiter = (%q, %v), want (%q, nil)", res.tok, res.err, oauthTokenVal)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("waiter timed out waiting for shared token exchange")
	}
}
