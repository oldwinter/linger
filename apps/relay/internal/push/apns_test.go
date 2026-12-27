package push

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"errors"
	"io"
	"math/big"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func generateTestAPNsKey(t *testing.T, curve elliptic.Curve) (*ecdsa.PrivateKey, []byte) {
	t.Helper()
	key, err := ecdsa.GenerateKey(curve, rand.Reader)
	if err != nil {
		t.Fatalf("generate ecdsa key: %v", err)
	}
	der, err := x509.MarshalPKCS8PrivateKey(key)
	if err != nil {
		t.Fatalf("marshal pkcs8 key: %v", err)
	}
	return key, pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: der})
}

func verifyES256JWT(t *testing.T, jwt string, pub *ecdsa.PublicKey) (map[string]any, map[string]any) {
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
		t.Fatalf("decode sig: %v", err)
	}
	if len(sigRaw) != 64 {
		t.Fatalf("es256 signature len = %d, want 64", len(sigRaw))
	}
	digest := sha256.Sum256([]byte(parts[0] + "." + parts[1]))
	r := new(big.Int).SetBytes(sigRaw[:32])
	s := new(big.Int).SetBytes(sigRaw[32:])
	if !ecdsa.Verify(pub, digest[:], r, s) {
		t.Fatal("es256 jwt signature verification failed")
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

func TestAPNsBackendES256JWTAndHTTP2Delivery(t *testing.T) {
	t.Parallel()
	key, keyPEM := generateTestAPNsKey(t, elliptic.P256())
	now := time.Date(2026, 12, 4, 15, 0, 0, 0, time.UTC)
	deviceToken := strings.Repeat("ab", 32)

	type captured struct {
		protoMajor int
		path       string
		headers    http.Header
		body       map[string]any
	}
	var mu sync.Mutex
	var got []captured

	srv := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		mu.Lock()
		got = append(got, captured{
			protoMajor: r.ProtoMajor,
			path:       r.URL.Path,
			headers:    r.Header.Clone(),
			body:       body,
		})
		mu.Unlock()
		w.WriteHeader(http.StatusOK)
	}))
	srv.EnableHTTP2 = true
	srv.StartTLS()
	t.Cleanup(srv.Close)

	backend, err := NewAPNsBackend(APNsConfig{
		KeyID:         "KEY1234567",
		TeamID:        "TEAM987654",
		BundleID:      "com.example.linger",
		PrivateKeyPEM: keyPEM,
		Endpoint:      srv.URL,
		Client:        srv.Client(),
		Now:           func() time.Time { return now },
	})
	if err != nil {
		t.Fatalf("NewAPNsBackend: %v", err)
	}

	status, err := backend.Deliver(context.Background(), Alert{
		Token: deviceToken,
		Title: alertTitle,
		Body:  alertBody("terminal_blocked", "en"),
		Kind:  "terminal_blocked",
		Level: "time-sensitive",
		Data: map[string]string{
			"kind":     "terminal_blocked",
			"host_id":  host,
			"room_id":  "room_42",
			"event_id": "evt_99",
		},
	})
	if err != nil || status != DeliveryOK {
		t.Fatalf("Deliver = (%v, %v), want (DeliveryOK, nil)", status, err)
	}

	mu.Lock()
	defer mu.Unlock()
	if len(got) != 1 {
		t.Fatalf("captured %d requests, want 1", len(got))
	}
	req := got[0]
	if req.protoMajor != 2 {
		t.Fatalf("expected HTTP/2 delivery, got HTTP/%d", req.protoMajor)
	}
	if req.path != "/3/device/"+deviceToken {
		t.Fatalf("path = %q, want %q", req.path, "/3/device/"+deviceToken)
	}
	if req.headers.Get("apns-topic") != "com.example.linger" ||
		req.headers.Get("apns-push-type") != "alert" ||
		req.headers.Get("apns-priority") != "10" ||
		req.headers.Get("apns-collapse-id") != "terminal_blocked:room_42" {
		t.Fatalf("unexpected APNs headers: %v", req.headers)
	}

	authHeader := req.headers.Get("Authorization")
	if !strings.HasPrefix(authHeader, "bearer ") {
		t.Fatalf("Authorization header = %q, want bearer prefix", authHeader)
	}
	jwtHeader, jwtClaims := verifyES256JWT(t, strings.TrimPrefix(authHeader, "bearer "), &key.PublicKey)
	if jwtHeader["alg"] != "ES256" || jwtHeader["kid"] != "KEY1234567" {
		t.Fatalf("jwt header = %v", jwtHeader)
	}
	if jwtClaims["iss"] != "TEAM987654" || int64(jwtClaims["iat"].(float64)) != now.Unix() {
		t.Fatalf("jwt claims = %v", jwtClaims)
	}

	aps := req.body["aps"].(map[string]any)
	if aps["interruption-level"] != "time-sensitive" || aps["sound"] != "default" || aps["thread-id"] != "room_42" {
		t.Fatalf("unexpected aps payload: %v", aps)
	}
	apsAlert := aps["alert"].(map[string]any)
	if apsAlert["title"] != "Linger" || apsAlert["body"] != "A coding terminal is waiting for input" {
		t.Fatalf("unexpected aps.alert: %v", apsAlert)
	}
	data := req.body["data"].(map[string]any)
	if data["kind"] != "terminal_blocked" || data["host_id"] != host || data["room_id"] != "room_42" || data["event_id"] != "evt_99" {
		t.Fatalf("unexpected custom data: %v", data)
	}
}

func TestAPNsBackendTokenCachingAndRefresh(t *testing.T) {
	t.Parallel()
	key, keyPEM := generateTestAPNsKey(t, elliptic.P256())
	var clockMu sync.Mutex
	now := time.Date(2026, 12, 4, 15, 0, 0, 0, time.UTC)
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

	var mu sync.Mutex
	var tokens []string
	var failExpired atomic.Bool

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		tokens = append(tokens, strings.TrimPrefix(r.Header.Get("Authorization"), "bearer "))
		mu.Unlock()
		if failExpired.Swap(false) {
			w.WriteHeader(http.StatusForbidden)
			_, _ = io.WriteString(w, `{"reason":"ExpiredProviderToken"}`)
			return
		}
		w.WriteHeader(http.StatusOK)
	}))
	t.Cleanup(srv.Close)

	backend, err := NewAPNsBackend(APNsConfig{
		KeyID:         "KEY1234567",
		TeamID:        "TEAM987654",
		BundleID:      "com.example.linger",
		PrivateKeyPEM: keyPEM,
		Endpoint:      srv.URL,
		Client:        srv.Client(),
		Now:           getNow,
	})
	if err != nil {
		t.Fatalf("NewAPNsBackend: %v", err)
	}

	alert := Alert{
		Token: strings.Repeat("cd", 32),
		Title: alertTitle,
		Body:  alertBody("decision", "en"),
		Kind:  "decision",
		Level: "time-sensitive",
		Data:  map[string]string{"kind": "decision", "host_id": host, "room_id": "room_1", "event_id": "e1"},
	}

	// Concurrent sends within the 45-minute window reuse one cached JWT.
	var wg sync.WaitGroup
	for range 8 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if st, err := backend.Deliver(context.Background(), alert); err != nil || st != DeliveryOK {
				t.Errorf("concurrent Deliver = (%v, %v)", st, err)
			}
		}()
	}
	wg.Wait()

	setNow(now.Add(44*time.Minute + 59*time.Second))
	if _, err := backend.Deliver(context.Background(), alert); err != nil {
		t.Fatalf("Deliver before refresh: %v", err)
	}

	mu.Lock()
	firstToken := tokens[0]
	for i, tok := range tokens {
		if tok != firstToken {
			t.Fatalf("token[%d] rotated early", i)
		}
	}
	mu.Unlock()

	// Advancing to 45m triggers a fresh ES256 JWT with the new iat.
	setNow(getNow().Add(time.Second))
	if _, err := backend.Deliver(context.Background(), alert); err != nil {
		t.Fatalf("Deliver after 45m: %v", err)
	}
	mu.Lock()
	refreshedToken := tokens[len(tokens)-1]
	mu.Unlock()
	if refreshedToken == firstToken {
		t.Fatal("expected APNs JWT to refresh at 45m")
	}
	_, claims := verifyES256JWT(t, refreshedToken, &key.PublicKey)
	if int64(claims["iat"].(float64)) != getNow().Unix() {
		t.Fatalf("refreshed iat = %v, want %d", claims["iat"], getNow().Unix())
	}

	// 403 ExpiredProviderToken invalidates the cached token immediately.
	failExpired.Store(true)
	if _, err := backend.Deliver(context.Background(), alert); err == nil {
		t.Fatal("expected error on 403 ExpiredProviderToken")
	}
	setNow(getNow().Add(time.Second))
	if _, err := backend.Deliver(context.Background(), alert); err != nil {
		t.Fatalf("Deliver after invalidation: %v", err)
	}
	mu.Lock()
	afterInvalidate := tokens[len(tokens)-1]
	mu.Unlock()
	if afterInvalidate == refreshedToken {
		t.Fatal("expected cached APNs JWT to be invalidated after ExpiredProviderToken")
	}
}

func TestAPNsBackendPermanentFailureClassification(t *testing.T) {
	t.Parallel()
	_, keyPEM := generateTestAPNsKey(t, elliptic.P256())
	cases := []struct {
		name     string
		status   int
		body     string
		wantGone bool
		wantErr  bool
	}{
		{"410_unregistered", http.StatusGone, `{"reason":"Unregistered","timestamp":1733300000}`, true, false},
		{"400_bad_device_token", http.StatusBadRequest, `{"reason":"BadDeviceToken"}`, true, false},
		{"400_wrong_topic", http.StatusBadRequest, `{"reason":"DeviceTokenNotForTopic"}`, true, false},
		{"500_transient", http.StatusInternalServerError, `{"reason":"InternalServerError"}`, false, true},
		{"429_throttled", http.StatusTooManyRequests, `{"reason":"TooManyRequests"}`, false, true},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				w.WriteHeader(tc.status)
				_, _ = io.WriteString(w, tc.body)
			}))
			t.Cleanup(srv.Close)

			backend, err := NewAPNsBackend(APNsConfig{
				KeyID:         "KEY1234567",
				TeamID:        "TEAM987654",
				BundleID:      "com.example.linger",
				PrivateKeyPEM: keyPEM,
				Endpoint:      srv.URL,
				Client:        srv.Client(),
			})
			if err != nil {
				t.Fatalf("NewAPNsBackend: %v", err)
			}
			gotStatus, err := backend.Deliver(context.Background(), Alert{
				Token: strings.Repeat("ef", 32),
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
				t.Fatal("unexpected DeliveryGone on transient failure")
			}
		})
	}
}

func TestAPNsBackendSandboxEndpointsAndHardening(t *testing.T) {
	t.Parallel()
	_, keyPEM := generateTestAPNsKey(t, elliptic.P256())

	prod, err := NewAPNsBackend(APNsConfig{
		KeyID: "K1", TeamID: "T1", BundleID: "com.example.app", PrivateKeyPEM: keyPEM,
	})
	if err != nil {
		t.Fatalf("prod NewAPNsBackend: %v", err)
	}
	if prod.endpoint != DefaultAPNsProductionEndpoint {
		t.Fatalf("prod endpoint = %q, want %q", prod.endpoint, DefaultAPNsProductionEndpoint)
	}

	sandbox, err := NewAPNsBackend(APNsConfig{
		KeyID: "K1", TeamID: "T1", BundleID: "com.example.app", PrivateKeyPEM: keyPEM, Sandbox: true,
	})
	if err != nil {
		t.Fatalf("sandbox NewAPNsBackend: %v", err)
	}
	if sandbox.endpoint != DefaultAPNsSandboxEndpoint {
		t.Fatalf("sandbox endpoint = %q, want %q", sandbox.endpoint, DefaultAPNsSandboxEndpoint)
	}

	// Redirects must never be followed on credential-bearing APNs requests.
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

	redirBackend, err := NewAPNsBackend(APNsConfig{
		KeyID: "K1", TeamID: "T1", BundleID: "com.example.app",
		PrivateKeyPEM: keyPEM, Endpoint: redirector.URL, Client: redirector.Client(),
	})
	if err != nil {
		t.Fatalf("NewAPNsBackend: %v", err)
	}
	secretToken := "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
	_, err = redirBackend.Deliver(context.Background(), Alert{
		Token: secretToken, Title: alertTitle, Body: "body", Kind: "message", Level: "active",
		Data: map[string]string{"kind": "message", "room_id": strings.Repeat("r", 100)},
	})
	if err == nil {
		t.Fatal("expected redirect to fail")
	}
	if spyHits.Load() != 0 {
		t.Fatalf("redirect target received %d hits, want 0", spyHits.Load())
	}
	if strings.Contains(err.Error(), secretToken) {
		t.Fatalf("APNs error leaked device token: %v", err)
	}

	// Oversized room_id hashes cleanly to <= 64 bytes for apns-collapse-id.
	if cid := collapseKey("terminal_blocked", strings.Repeat("r", 100)); len(cid) != 64 {
		t.Fatalf("oversized collapseKey len = %d, want 64", len(cid))
	}

	// Invalid key types / curves are rejected at startup.
	_, p384PEM := generateTestAPNsKey(t, elliptic.P384())
	if _, err := NewAPNsBackend(APNsConfig{
		KeyID: "K1", TeamID: "T1", BundleID: "com.example.app", PrivateKeyPEM: p384PEM,
	}); err == nil {
		t.Fatal("expected P-384 key to be rejected")
	}
	rsaKey, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	rsaDER, _ := x509.MarshalPKCS8PrivateKey(rsaKey)
	rsaPEM := pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: rsaDER})
	if _, err := NewAPNsBackend(APNsConfig{
		KeyID: "K1", TeamID: "T1", BundleID: "com.example.app", PrivateKeyPEM: rsaPEM,
	}); err == nil {
		t.Fatal("expected RSA key to be rejected by APNs backend")
	}
}

func TestAPNsAuditHardeningControlCharsMultiBlockPEMAndNestedURLError(t *testing.T) {
	t.Parallel()
	key, _ := generateTestAPNsKey(t, elliptic.P256())
	ecDER, err := x509.MarshalECPrivateKey(key)
	if err != nil {
		t.Fatalf("MarshalECPrivateKey: %v", err)
	}
	// Simulate openssl ecparam -genkey output (EC PARAMETERS block followed by EC PRIVATE KEY).
	multiBlockPEM := append(
		pem.EncodeToMemory(&pem.Block{Type: "EC PARAMETERS", Bytes: []byte{0x06, 0x08, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07}}),
		pem.EncodeToMemory(&pem.Block{Type: "EC PRIVATE KEY", Bytes: ecDER})...,
	)
	if _, err := NewAPNsBackend(APNsConfig{
		KeyID: "KEY1234567", TeamID: "TEAM123456", BundleID: "com.example.linger", PrivateKeyPEM: multiBlockPEM,
	}); err != nil {
		t.Fatalf("expected multi-block EC PEM to parse, got %v", err)
	}

	// Header injection via control characters in KeyID / TeamID / BundleID must fail closed.
	for name, cfg := range map[string]APNsConfig{
		"key_crlf":    {KeyID: "K1\r\nX: 1", TeamID: "T1", BundleID: "com.example.app", PrivateKeyPEM: multiBlockPEM},
		"team_lf":     {KeyID: "K1", TeamID: "T1\nInject", BundleID: "com.example.app", PrivateKeyPEM: multiBlockPEM},
		"bundle_crlf": {KeyID: "K1", TeamID: "T1", BundleID: "com.example.app\r\napns-priority: 1", PrivateKeyPEM: multiBlockPEM},
	} {
		if _, err := NewAPNsBackend(cfg); err == nil {
			t.Fatalf("%s: expected control-character config to be rejected", name)
		}
	}

	// Doubly-nested *url.Error must strip every layer so device token paths never leak.
	secretDevice := strings.Repeat("9a", 32)
	nested := &url.Error{
		Op:  "Post",
		URL: "https://api.push.apple.com/3/device/" + secretDevice,
		Err: &url.Error{
			Op:  "proxyconnect",
			URL: "https://api.push.apple.com/3/device/" + secretDevice,
			Err: errors.New("connection refused"),
		},
	}
	unwrapped := unwrapURLError(nested)
	if strings.Contains(unwrapped.Error(), secretDevice) || unwrapped.Error() != "connection refused" {
		t.Fatalf("unwrapURLError leaked token or failed to unwrap nested url.Error: %v", unwrapped)
	}
}
