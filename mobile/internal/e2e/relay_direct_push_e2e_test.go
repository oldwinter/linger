package e2e_test

import (
	"bufio"
	"bytes"
	"context"
	"crypto"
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
	"net/http/httputil"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/discovery"
	"github.com/oldwinter/linger/mobile/internal/i18n"
	"github.com/oldwinter/linger/mobile/internal/pushbridge"
	"github.com/oldwinter/linger/mobile/internal/state"
)

type mutablePushProvider struct {
	mu    sync.Mutex
	token string
}

func (p *mutablePushProvider) SetToken(tok string) {
	p.mu.Lock()
	p.token = tok
	p.mu.Unlock()
}

func (p *mutablePushProvider) Configure(context.Context, pushbridge.FirebaseConfig) error { return nil }
func (p *mutablePushProvider) Register(context.Context) (string, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.token, nil
}
func (p *mutablePushProvider) OnToken(func(string)) func()   { return func() {} }
func (p *mutablePushProvider) OnMessage(func([]byte)) func() { return func() {} }
func (p *mutablePushProvider) OnOpened(func([]byte)) func()  { return func() {} }

const directRelayHarnessMain = `package main

import (
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"time"

	"github.com/simplexai-labs/linger/apps/relay/internal/push"
	"github.com/simplexai-labs/linger/apps/relay/internal/relay"
)

func main() {
	if err := run(); err != nil {
		fmt.Fprintf(os.Stderr, "relay-direct-e2e: %v\n", err)
		os.Exit(1)
	}
}

func run() error {
	logger := slog.New(slog.NewJSONHandler(os.Stdout, nil))
	addr := os.Getenv("RELAY_HTTP_ADDRESS")
	sealKey, err := base64.StdEncoding.DecodeString(os.Getenv("RELAY_PUSH_SEAL_KEY"))
	if err != nil {
		return err
	}
	caPEM, err := os.ReadFile(os.Getenv("RELAY_TEST_CA_PEM_FILE"))
	if err != nil {
		return err
	}
	pool := x509.NewCertPool()
	if !pool.AppendCertsFromPEM(caPEM) {
		return fmt.Errorf("append test CA PEM failed")
	}
	httpClient := &http.Client{
		Timeout: 10 * time.Second,
		Transport: &http.Transport{
			ForceAttemptHTTP2: true,
			TLSClientConfig: &tls.Config{
				MinVersion: tls.VersionTLS12,
				RootCAs:    pool,
			},
		},
	}

	apnsKeyPEM, err := os.ReadFile(os.Getenv("RELAY_APNS_PRIVATE_KEY_FILE"))
	if err != nil {
		return err
	}
	fcmKeyPEM, err := os.ReadFile(os.Getenv("RELAY_FCM_PRIVATE_KEY_FILE"))
	if err != nil {
		return err
	}

	srv := relay.New(relay.Options{Logger: logger})
	pushSvc, err := push.New(push.Options{
		SealKey:       sealKey,
		Client:        httpClient,
		Logger:        logger,
		ClientAddress: srv.ClientAddress,
		APNs: &push.APNsConfig{
			KeyID:         os.Getenv("RELAY_APNS_KEY_ID"),
			TeamID:        os.Getenv("RELAY_APNS_TEAM_ID"),
			BundleID:      os.Getenv("RELAY_APNS_BUNDLE_ID"),
			PrivateKeyPEM: apnsKeyPEM,
			Endpoint:      os.Getenv("RELAY_TEST_APNS_ENDPOINT"),
			Client:        httpClient,
		},
		FCM: &push.FCMConfig{
			ProjectID:     os.Getenv("RELAY_FCM_PROJECT_ID"),
			ClientEmail:   os.Getenv("RELAY_FCM_CLIENT_EMAIL"),
			PrivateKeyPEM: fcmKeyPEM,
			Endpoint:      os.Getenv("RELAY_TEST_FCM_ENDPOINT"),
			TokenURL:      os.Getenv("RELAY_TEST_FCM_TOKEN_URL"),
			Client:        httpClient,
		},
	})
	if err != nil {
		return err
	}
	mux := http.NewServeMux()
	pushSvc.Register(mux)
	mux.Handle("/", srv.Handler())
	httpServer := &http.Server{
		Addr:              addr,
		Handler:           mux,
		ReadHeaderTimeout: 10 * time.Second,
	}
	return httpServer.ListenAndServe()
}
`

func buildDirectRelayHarness(t *testing.T, relayDir string) string {
	t.Helper()
	realRelayDir, err := filepath.EvalSymlinks(relayDir)
	if err != nil {
		realRelayDir = relayDir
	}
	tmpDir := t.TempDir()
	harnessPath := filepath.Join(tmpDir, "main.go")
	if err := os.WriteFile(harnessPath, []byte(directRelayHarnessMain), 0o600); err != nil {
		t.Fatalf("write relay harness: %v", err)
	}
	overlayObj := map[string]map[string]string{
		"Replace": {
			filepath.Join(realRelayDir, "cmd", "relay", "main.go"): harnessPath,
		},
	}
	overlayBytes, err := json.Marshal(overlayObj)
	if err != nil {
		t.Fatalf("marshal overlay: %v", err)
	}
	overlayPath := filepath.Join(tmpDir, "overlay.json")
	if err := os.WriteFile(overlayPath, overlayBytes, 0o600); err != nil {
		t.Fatalf("write overlay: %v", err)
	}
	bin := filepath.Join(tmpDir, "relay-direct-e2e")
	cmd := exec.Command("go", "build", "-trimpath", "-overlay="+overlayPath, "-o", bin, "./cmd/relay")
	cmd.Dir = realRelayDir
	cmd.Env = append(os.Environ(), "GOTOOLCHAIN=local", "CGO_ENABLED=0")
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("build overlaid apps/relay: %v\n%s", err, string(out))
	}
	return bin
}

func generateEphemeralAPNsKeyFile(t *testing.T) (*ecdsa.PrivateKey, string) {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatalf("generate ephemeral P-256 key: %v", err)
	}
	der, err := x509.MarshalPKCS8PrivateKey(key)
	if err != nil {
		t.Fatalf("marshal P-256 pkcs8: %v", err)
	}
	path := filepath.Join(t.TempDir(), "apns.p8")
	if err := os.WriteFile(path, pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: der}), 0o600); err != nil {
		t.Fatalf("write ephemeral APNs key: %v", err)
	}
	return key, path
}

func generateEphemeralFCMKeyFile(t *testing.T) (*rsa.PrivateKey, string) {
	t.Helper()
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatalf("generate ephemeral RSA key: %v", err)
	}
	der, err := x509.MarshalPKCS8PrivateKey(key)
	if err != nil {
		t.Fatalf("marshal RSA pkcs8: %v", err)
	}
	path := filepath.Join(t.TempDir(), "fcm.pem")
	if err := os.WriteFile(path, pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: der}), 0o600); err != nil {
		t.Fatalf("write ephemeral FCM key: %v", err)
	}
	return key, path
}

func verifyE2EES256JWT(jwt string, pub *ecdsa.PublicKey) (map[string]any, map[string]any, error) {
	parts := strings.Split(jwt, ".")
	if len(parts) != 3 {
		return nil, nil, errors.New("invalid ES256 JWT format")
	}
	headerRaw, err := base64.RawURLEncoding.DecodeString(parts[0])
	if err != nil {
		return nil, nil, err
	}
	claimsRaw, err := base64.RawURLEncoding.DecodeString(parts[1])
	if err != nil {
		return nil, nil, err
	}
	sigRaw, err := base64.RawURLEncoding.DecodeString(parts[2])
	if err != nil || len(sigRaw) != 64 {
		return nil, nil, errors.New("invalid ES256 signature length")
	}
	digest := sha256.Sum256([]byte(parts[0] + "." + parts[1]))
	r := new(big.Int).SetBytes(sigRaw[:32])
	s := new(big.Int).SetBytes(sigRaw[32:])
	if !ecdsa.Verify(pub, digest[:], r, s) {
		return nil, nil, errors.New("ES256 signature verification failed")
	}
	header, claims := map[string]any{}, map[string]any{}
	if err := json.Unmarshal(headerRaw, &header); err != nil {
		return nil, nil, err
	}
	if err := json.Unmarshal(claimsRaw, &claims); err != nil {
		return nil, nil, err
	}
	return header, claims, nil
}

func verifyE2ERS256JWT(jwt string, pub *rsa.PublicKey) (map[string]any, map[string]any, error) {
	parts := strings.Split(jwt, ".")
	if len(parts) != 3 {
		return nil, nil, errors.New("invalid RS256 JWT format")
	}
	headerRaw, err := base64.RawURLEncoding.DecodeString(parts[0])
	if err != nil {
		return nil, nil, err
	}
	claimsRaw, err := base64.RawURLEncoding.DecodeString(parts[1])
	if err != nil {
		return nil, nil, err
	}
	sigRaw, err := base64.RawURLEncoding.DecodeString(parts[2])
	if err != nil {
		return nil, nil, err
	}
	digest := sha256.Sum256([]byte(parts[0] + "." + parts[1]))
	if err := rsa.VerifyPKCS1v15(pub, crypto.SHA256, digest[:], sigRaw); err != nil {
		return nil, nil, err
	}
	header, claims := map[string]any{}, map[string]any{}
	if err := json.Unmarshal(headerRaw, &header); err != nil {
		return nil, nil, err
	}
	if err := json.Unmarshal(claimsRaw, &claims); err != nil {
		return nil, nil, err
	}
	return header, claims, nil
}

func TestEndToEndRealRelayDirectAPNsAndFCMPushDelivery(t *testing.T) {
	t.Cleanup(func() { i18n.SetPreference(config.LanguageEN) })

	repoRoot, err := filepath.Abs(filepath.Join("..", "..", ".."))
	if err != nil {
		t.Fatalf("resolve repo root: %v", err)
	}
	relayDir := filepath.Join(repoRoot, "apps", "relay")
	teamhubDir := filepath.Join(repoRoot, "apps", "teamhub")
	if _, err := os.Stat(filepath.Join(relayDir, "go.mod")); err != nil {
		t.Skipf("apps/relay not present in checkout: %v", err)
	}
	if _, err := os.Stat(filepath.Join(teamhubDir, "go.mod")); err != nil {
		t.Skipf("apps/teamhub not present in checkout: %v", err)
	}

	const (
		apnsKeyID       = "E2EKEY1234"
		apnsTeamID      = "E2ETEAM567"
		apnsBundleID    = "com.lingerx.mobile.e2e"
		fcmProjectID    = "lingerx-e2e-proj"
		fcmClientEmail  = "push-e2e@lingerx-e2e-proj.iam.gserviceaccount.com"
		fcmAccessToken  = "e2e_ephemeral_fcm_oauth_bearer_tok"
		nativeAPNsUpper = "AABBCCDD0123456789ABCDEF0123456789ABCDEF0123456789ABCDEF01234567"
		nativeFCMToken  = "cX9e2eAndroidToken_42:APA91bDirectFCMDeliveryTest_0123456789"
	)
	nativeAPNsLower := strings.ToLower(nativeAPNsUpper)

	apnsKey, apnsKeyFile := generateEphemeralAPNsKeyFile(t)
	fcmKey, fcmKeyFile := generateEphemeralFCMKeyFile(t)

	// 1. Start ephemeral HTTP/2 TLS APNs receiver verifying real ES256 provider JWTs.
	type apnsDelivery struct {
		ProtoMajor int
		Path       string
		Topic      string
		PushType   string
		Priority   string
		CollapseID string
		RawBody    []byte
		Payload    map[string]any
	}
	var apnsMu sync.Mutex
	var apnsDeliveries []apnsDelivery
	fakeAPNs := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		auth := r.Header.Get("Authorization")
		if !strings.HasPrefix(auth, "bearer ") {
			http.Error(w, `{"reason":"MissingProviderToken"}`, http.StatusForbidden)
			return
		}
		header, claims, err := verifyE2EES256JWT(strings.TrimPrefix(auth, "bearer "), &apnsKey.PublicKey)
		if err != nil || header["kid"] != apnsKeyID || claims["iss"] != apnsTeamID {
			http.Error(w, `{"reason":"InvalidProviderToken"}`, http.StatusForbidden)
			return
		}
		raw, _ := io.ReadAll(r.Body)
		var decoded map[string]any
		if err := json.Unmarshal(raw, &decoded); err != nil {
			http.Error(w, `{"reason":"BadMessageId"}`, http.StatusBadRequest)
			return
		}
		apnsMu.Lock()
		apnsDeliveries = append(apnsDeliveries, apnsDelivery{
			ProtoMajor: r.ProtoMajor,
			Path:       r.URL.Path,
			Topic:      r.Header.Get("apns-topic"),
			PushType:   r.Header.Get("apns-push-type"),
			Priority:   r.Header.Get("apns-priority"),
			CollapseID: r.Header.Get("apns-collapse-id"),
			RawBody:    raw,
			Payload:    decoded,
		})
		apnsMu.Unlock()
		w.WriteHeader(http.StatusOK)
	}))
	fakeAPNs.EnableHTTP2 = true
	fakeAPNs.StartTLS()
	defer fakeAPNs.Close()

	// 2. Start ephemeral FCM OAuth2 token server + FCM HTTP v1 receiver.
	var oauthMu sync.Mutex
	var oauthExchanges int
	var fakeOAuthURL string
	fakeOAuth := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if err := r.ParseForm(); err != nil {
			http.Error(w, `{"error":"invalid_request"}`, http.StatusBadRequest)
			return
		}
		assertion := r.FormValue("assertion")
		header, claims, err := verifyE2ERS256JWT(assertion, &fcmKey.PublicKey)
		if err != nil || header["alg"] != "RS256" || claims["iss"] != fcmClientEmail || claims["aud"] != fakeOAuthURL {
			http.Error(w, `{"error":"invalid_grant"}`, http.StatusUnauthorized)
			return
		}
		oauthMu.Lock()
		oauthExchanges++
		oauthMu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"access_token":"`+fcmAccessToken+`","expires_in":3600,"token_type":"Bearer"}`)
	}))
	defer fakeOAuth.Close()
	fakeOAuthURL = fakeOAuth.URL

	type fcmDelivery struct {
		Path    string
		Message map[string]any
	}
	var fcmMu sync.Mutex
	var fcmDeliveries []fcmDelivery
	fakeFCM := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer "+fcmAccessToken {
			http.Error(w, `{"error":{"status":"UNAUTHENTICATED"}}`, http.StatusUnauthorized)
			return
		}
		var body struct {
			Message map[string]any `json:"message"`
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			http.Error(w, `{"error":{"status":"INVALID_ARGUMENT"}}`, http.StatusBadRequest)
			return
		}
		fcmMu.Lock()
		fcmDeliveries = append(fcmDeliveries, fcmDelivery{
			Path:    r.URL.Path,
			Message: body.Message,
		})
		fcmMu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"name":"projects/`+fcmProjectID+`/messages/e2e_ok"}`)
	}))
	defer fakeFCM.Close()

	// Combine test server certificates into a single temporary CA bundle for apps/relay.
	var caBundle bytes.Buffer
	for _, srv := range []*httptest.Server{fakeAPNs, fakeOAuth, fakeFCM} {
		caBundle.Write(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: srv.Certificate().Raw}))
	}
	caBundlePath := filepath.Join(t.TempDir(), "test-ca.pem")
	if err := os.WriteFile(caBundlePath, caBundle.Bytes(), 0o600); err != nil {
		t.Fatalf("write CA bundle: %v", err)
	}

	// 3. Build and launch REAL apps/relay configured with direct APNs + direct FCM (no Expo backend).
	relayBin := buildDirectRelayHarness(t, relayDir)
	relayAddr := freeLoopbackAddr(t)
	sealKeyB64 := base64.StdEncoding.EncodeToString(bytes.Repeat([]byte{0x42}, 32))
	relayCmd := exec.Command(relayBin)
	relayCmd.Env = append(os.Environ(),
		"RELAY_HTTP_ADDRESS="+relayAddr,
		"RELAY_PUSH_SEAL_KEY="+sealKeyB64,
		"RELAY_TEST_CA_PEM_FILE="+caBundlePath,
		"RELAY_APNS_KEY_ID="+apnsKeyID,
		"RELAY_APNS_TEAM_ID="+apnsTeamID,
		"RELAY_APNS_BUNDLE_ID="+apnsBundleID,
		"RELAY_APNS_PRIVATE_KEY_FILE="+apnsKeyFile,
		"RELAY_TEST_APNS_ENDPOINT="+fakeAPNs.URL,
		"RELAY_FCM_PROJECT_ID="+fcmProjectID,
		"RELAY_FCM_CLIENT_EMAIL="+fcmClientEmail,
		"RELAY_FCM_PRIVATE_KEY_FILE="+fcmKeyFile,
		"RELAY_TEST_FCM_ENDPOINT="+fakeFCM.URL,
		"RELAY_TEST_FCM_TOKEN_URL="+fakeOAuth.URL,
	)
	var relayLogs syncBuffer
	relayCmd.Stdout = &relayLogs
	relayCmd.Stderr = &relayLogs
	if err := relayCmd.Start(); err != nil {
		t.Fatalf("start real apps/relay direct harness: %v", err)
	}
	t.Cleanup(func() {
		_ = relayCmd.Process.Kill()
		_ = relayCmd.Wait()
		if t.Failed() {
			t.Logf("relay logs:\n%s", relayLogs.String())
		}
	})
	waitHTTPReady(t, "http://"+relayAddr+"/healthz", 10*time.Second)

	relayOrigin, _ := url.Parse("http://" + relayAddr)
	tlsPushProxy := httptest.NewTLSServer(httputil.NewSingleHostReverseProxy(relayOrigin))
	defer tlsPushProxy.Close()
	proxyCAPEM := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: tlsPushProxy.Certificate().Raw})

	// 4. Build and launch REAL apps/teamhub/internal/mobilegateway/testserver linked to apps/relay.
	gwBin := buildRepoBinary(t, teamhubDir, "./internal/mobilegateway/testserver", "mobilegateway-direct-push")
	gwCmd := exec.Command(gwBin, "-push-trigger", "-push-ca-pem", string(proxyCAPEM), "ws://"+relayAddr)
	gwStdin, err := gwCmd.StdinPipe()
	if err != nil {
		t.Fatalf("gw stdin pipe: %v", err)
	}
	gwStdout, err := gwCmd.StdoutPipe()
	if err != nil {
		t.Fatalf("gw stdout pipe: %v", err)
	}
	var gwStderr syncBuffer
	gwCmd.Stderr = &gwStderr
	if err := gwCmd.Start(); err != nil {
		t.Fatalf("start mobilegateway testserver: %v", err)
	}
	t.Cleanup(func() {
		_ = gwStdin.Close()
		_ = gwCmd.Process.Kill()
		_ = gwCmd.Wait()
	})

	line, err := bufio.NewReader(gwStdout).ReadBytes('\n')
	if err != nil {
		t.Fatalf("read testserver banner: %v (stderr: %s)", err, gwStderr.String())
	}
	var gwInfo struct {
		URL        string `json:"url"`
		HostKey    string `json:"host_key"`
		HostID     string `json:"host_id"`
		ControlURL string `json:"control_url"`
	}
	if err := json.Unmarshal(line, &gwInfo); err != nil {
		t.Fatalf("parse testserver banner: %v", err)
	}
	waitRelayHostRegistered(t, "ws://"+relayAddr, gwInfo.HostKey)

	// 5. Boot Mobile AppStore with native OS push provider and NO Expo TokenExchanger!
	osProvider := &mutablePushProvider{token: nativeAPNsUpper}
	cfgStore := config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend())
	store := state.NewAppStore(state.Options{
		ConfigStore:    cfgStore,
		DataDir:        t.TempDir(),
		PushProvider:   osProvider,
		PushHTTPClient: tlsPushProxy.Client(),
	})
	defer store.Close()

	pairURI, err := discovery.FormatRelayPairingURI(discovery.RelayPairingPayload{
		Version: 1,
		Name:    "Direct Push Mac",
		HostKey: gwInfo.HostKey,
		Invite:  "test-invite",
		Relay:   "ws://" + relayAddr,
	})
	if err != nil {
		t.Fatalf("FormatRelayPairingURI: %v", err)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()

	profile, err := store.PairWithURI(ctx, pairURI, false)
	if err != nil {
		t.Fatalf("PairWithURI: %v\nrelay logs:\n%s", err, relayLogs.String())
	}
	waitCondition(t, 5*time.Second, func() bool {
		snap := store.Snapshot()
		return snap.Phase == state.PhaseConnected &&
			snap.RelayEncrypted &&
			snap.RelayPendingCode == "" &&
			snap.WorkspaceVerified &&
			store.Client() != nil &&
			store.Cache() != nil
	}, "AppStore Noise_XK Relay connection and workspace hydration")

	// === Phase 1: One-tap iOS Direct APNs grant sealing -> PUT /v0/me/phone/push-grant -> real HTTP/2 APNs alerts ===
	apnsStatus, err := store.ConfigureHostPush(ctx, profile.ID, true, true, true, false, tlsPushProxy.URL, "")
	if err != nil {
		t.Fatalf("one-tap direct APNs ConfigureHostPush: %v\nrelay logs:\n%s", err, relayLogs.String())
	}
	if !apnsStatus.GrantActive || apnsStatus.TokenKind != pushbridge.TokenKindAPNs || apnsStatus.Transport != pushbridge.TransportModeDirectAPNs {
		t.Fatalf("unexpected direct APNs status: %+v", apnsStatus)
	}

	triggerPost(t, gwInfo.ControlURL+"/trigger/decision")
	triggerPost(t, gwInfo.ControlURL+"/trigger/terminal-blocked")

	apnsMu.Lock()
	gotAPNs := append([]apnsDelivery(nil), apnsDeliveries...)
	apnsMu.Unlock()
	if len(gotAPNs) != 2 {
		t.Fatalf("expected 2 direct APNs HTTP/2 alerts, got %d (relay logs:\n%s)", len(gotAPNs), relayLogs.String())
	}
	wantAPNsPath := "/3/device/" + nativeAPNsLower
	wantAPNsKinds := []struct {
		kind string
		body string
	}{
		{"decision", "Linger needs your decision"},
		{"terminal_blocked", "A coding terminal is waiting for input"},
	}
	for i, want := range wantAPNsKinds {
		d := gotAPNs[i]
		if d.ProtoMajor != 2 || d.Path != wantAPNsPath || d.Topic != apnsBundleID || d.PushType != "alert" || d.Priority != "10" || d.CollapseID == "" {
			t.Fatalf("APNs delivery[%d] headers/path invalid: %+v", i, d)
		}
		aps, _ := d.Payload["aps"].(map[string]any)
		alert, _ := aps["alert"].(map[string]any)
		if alert["title"] != "Linger" || alert["body"] != want.body || aps["interruption-level"] != "time-sensitive" {
			t.Fatalf("APNs delivery[%d] aps mismatch: %+v", i, aps)
		}
		handle, ok := pushbridge.ParsePushHandle(d.RawBody)
		if !ok || handle.Kind != want.kind || handle.HostID != gwInfo.HostID {
			t.Fatalf("APNs delivery[%d] ParsePushHandle = (%+v, %v), want kind=%s host=%s", i, handle, ok, want.kind, gwInfo.HostID)
		}
	}

	// === Phase 2: One-tap Android Direct FCM grant sealing -> PUT /v0/me/phone/push-grant -> real FCM HTTP v1 alerts ===
	osProvider.SetToken(nativeFCMToken)
	if err := store.RegisterOSPush(ctx, nil); err != nil {
		t.Fatalf("one-tap direct FCM RegisterOSPush: %v\nrelay logs:\n%s", err, relayLogs.String())
	}
	fcmStatus := store.Snapshot().PushStatus
	if !fcmStatus.GrantActive || fcmStatus.TokenKind != pushbridge.TokenKindFCM || fcmStatus.Transport != pushbridge.TransportModeDirectFCM {
		t.Fatalf("unexpected direct FCM status: %+v", fcmStatus)
	}

	triggerPost(t, gwInfo.ControlURL+"/trigger/decision")
	triggerPost(t, gwInfo.ControlURL+"/trigger/terminal-blocked")

	oauthMu.Lock()
	gotOAuth := oauthExchanges
	oauthMu.Unlock()
	if gotOAuth != 1 {
		t.Fatalf("expected 1 cached OAuth2 token exchange for FCM alerts, got %d", gotOAuth)
	}

	fcmMu.Lock()
	gotFCM := append([]fcmDelivery(nil), fcmDeliveries...)
	fcmMu.Unlock()
	if len(gotFCM) != 2 {
		t.Fatalf("expected 2 direct FCM HTTP v1 alerts, got %d (relay logs:\n%s)", len(gotFCM), relayLogs.String())
	}
	wantFCMPath := "/v1/projects/" + fcmProjectID + "/messages:send"
	for i, want := range wantAPNsKinds {
		d := gotFCM[i]
		if d.Path != wantFCMPath || d.Message["token"] != nativeFCMToken {
			t.Fatalf("FCM delivery[%d] target mismatch: path=%q token=%v", i, d.Path, d.Message["token"])
		}
		notif, _ := d.Message["notification"].(map[string]any)
		if notif["title"] != "Linger" || notif["body"] != want.body {
			t.Fatalf("FCM delivery[%d] notification mismatch: %+v", i, notif)
		}
		androidCfg, _ := d.Message["android"].(map[string]any)
		androidNotif, _ := androidCfg["notification"].(map[string]any)
		if androidNotif["channel_id"] != want.kind || androidNotif["notification_priority"] != "PRIORITY_HIGH" {
			t.Fatalf("FCM delivery[%d] android notification mismatch: %+v", i, androidNotif)
		}
		dataBytes, _ := json.Marshal(d.Message["data"])
		handle, ok := pushbridge.ParsePushHandle(dataBytes)
		if !ok || handle.Kind != want.kind || handle.HostID != gwInfo.HostID {
			t.Fatalf("FCM delivery[%d] ParsePushHandle = (%+v, %v), want kind=%s host=%s", i, handle, ok, want.kind, gwInfo.HostID)
		}
	}

	// === Phase 3: Direct-only Relay rejects Expo Push Token with 503 BACKEND_NOT_CONFIGURED ===
	expoToken := "ExpoPush" + "Token[e2e_direct_only_reject_42]"
	_, expoErr := store.ConfigureHostPush(ctx, profile.ID, true, true, true, false, tlsPushProxy.URL, expoToken)
	if !errors.Is(expoErr, pushbridge.ErrBackendNotConfigured) {
		t.Fatalf("expected ErrBackendNotConfigured from direct-only apps/relay, got %v", expoErr)
	}
	for _, lang := range []config.LanguagePreference{config.LanguageEN, config.LanguageZhHans} {
		i18n.SetPreference(lang)
		if got, want := pushbridge.PresentError(expoErr), i18n.T("settings.push.err_backend_not_configured_expo"); got != want {
			t.Errorf("locale %s: PresentError(503) = %q, want %q", lang, got, want)
		}
	}

	// Ensure DiagnosticsText never leaks raw APNs or FCM device tokens.
	diag := store.DiagnosticsText()
	for _, secret := range []string{nativeAPNsUpper, nativeAPNsLower, nativeFCMToken, expoToken} {
		if strings.Contains(diag, secret) {
			t.Fatalf("DiagnosticsText leaked push token %q:\n%s", secret, diag)
		}
	}
}
