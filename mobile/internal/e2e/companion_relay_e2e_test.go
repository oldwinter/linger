package e2e_test

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/http/httputil"
	"net/url"
	"os/exec"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/discovery"
	"github.com/oldwinter/linger/mobile/internal/state"
)

// Exercise the actual phone transport with Companion Cloud and TeamHub's
// test gateway. Only the loopback TLS terminator and business data are fixtures.
func TestCompanionRelayMobileNoiseOverWSS(t *testing.T) {
	root := repoRoot(t)
	cloudBin := buildRepoBinary(t, filepath.Join(root, "services", "companion-cloud"), "./cmd/companion-cloud", "companion-cloud")
	gatewayBin := buildRepoBinary(t, filepath.Join(root, "apps", "teamhub"), "./internal/mobilegateway/testserver", "mobile-gateway")
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	addr := freeLoopbackAddr(t)
	wire := startRecordingTCPProxy(t, addr)
	upstream := &url.URL{Scheme: "http", Host: wire.addr()}
	var authenticatedHost, misplacedAuth atomic.Bool
	var expected atomic.Value
	proxy := httputil.NewSingleHostReverseProxy(upstream)
	tlsProxy := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if auth := r.Header.Get("Authorization"); auth != "" {
			if r.URL.Path == "/v1/host" && auth == expected.Load() {
				authenticatedHost.Store(true)
			} else {
				misplacedAuth.Store(true)
			}
		}
		proxy.ServeHTTP(w, r)
	}))
	defer tlsProxy.Close()
	origin := "wss" + strings.TrimPrefix(tlsProxy.URL, "https")
	digest := sha256.Sum256(tlsProxy.Certificate().RawSubjectPublicKeyInfo)
	pin := base64.RawURLEncoding.EncodeToString(digest[:])
	dir := t.TempDir()
	cloud := exec.CommandContext(ctx, cloudBin, "serve", "--mode", "self-hosted", "--listen", addr, "--data-dir", dir, "--public-url", tlsProxy.URL, "--relay-public-url", origin)
	cloud.Env = []string{"HOME=" + dir, "TMPDIR=" + dir, "COMPANION_RELAY_SPKI_PINS=" + pin}
	if err := cloud.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = cloud.Process.Kill(); _ = cloud.Wait() }()
	waitHTTPReady(t, "http://"+addr+"/readyz", 8*time.Second)
	resp, err := tlsProxy.Client().Get(tlsProxy.URL + "/v1/relay/info")
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	var info struct {
		URL  string   `json:"relay_url"`
		Key  string   `json:"static_public_key"`
		Pins []string `json:"spki_pins"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&info); err != nil || resp.StatusCode != 200 || info.URL != origin || len(info.Pins) != 1 || info.Pins[0] != pin || info.Key == "" {
		t.Fatalf("incorrect public relay metadata: %v", err)
	}
	// Register a disposable owner only on this test's isolated origin.
	registration, err := tlsProxy.Client().Post(tlsProxy.URL+"/v1/auth/register", "application/json", strings.NewReader(`{"email":"phone@example.invalid","password":"synthetic-loopback-test","device_name":"Loopback"}`))
	if err != nil {
		t.Fatal(err)
	}
	defer registration.Body.Close()
	var owner struct {
		Token string `json:"access_token"`
	}
	if err = json.NewDecoder(registration.Body).Decode(&owner); err != nil || owner.Token == "" {
		t.Fatalf("owner registration failed: HTTP %d", registration.StatusCode)
	}
	expected.Store("Bearer " + owner.Token)
	gateway := exec.CommandContext(ctx, gatewayBin, "-pinned-relay")
	gateway.Env = []string{"HOME=" + dir, "TMPDIR=" + dir}
	stdin, err := gateway.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	out, err := gateway.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err = gateway.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = stdin.Close(); _ = gateway.Process.Kill(); _ = gateway.Wait() }()
	if err := json.NewEncoder(stdin).Encode(map[string]string{"URL": info.URL, "Pin": pin, "Identity": info.Key, "Token": owner.Token}); err != nil {
		t.Fatal(err)
	}
	var gw struct {
		Key string `json:"host_key"`
	}
	if err := json.NewDecoder(out).Decode(&gw); err != nil || gw.Key == "" {
		t.Fatalf("gateway banner: %v", err)
	}
	waitRelayHostRegistered(t, "ws://"+addr, gw.Key)
	uri, err := discovery.FormatRelayPairingURI(discovery.RelayPairingPayload{
		Version: 1, HostKey: gw.Key, Name: "Loopback", Invite: "test-invite",
		Relays: []discovery.RelayEndpoint{{ID: "relay_companion", URL: info.URL, SPKIPins: info.Pins, StaticPublicKey: info.Key}},
	})
	if err != nil {
		t.Fatal(err)
	}
	client := state.NewAppStore(state.Options{ConfigStore: config.NewStore(config.NewMemoryPreferencesBackend(), config.NewMemorySecretsBackend()), DataDir: t.TempDir()})
	defer client.Close()
	profile, err := client.PairWithURI(ctx, uri, false)
	if err != nil {
		t.Fatal(err)
	}
	if profile.PushServiceURL != "" {
		t.Fatal("relay URL was repurposed for push tokens")
	}
	waitCondition(t, 5*time.Second, func() bool {
		s := client.Snapshot()
		return s.Phase == state.PhaseConnected &&
			s.RelayEncrypted &&
			s.RelayPendingCode == "" &&
			s.WorkspaceVerified &&
			client.Client() != nil &&
			client.Cache() != nil
	}, "encrypted phone session and workspace hydration")
	const payload = "synthetic companion payload"
	var echo struct {
		Text string `json:"text"`
	}
	if err := client.Client().DoJSON(ctx, http.MethodPost, "/v0/rooms/room_e2e/messages", map[string]string{"text": payload}, &echo); err != nil || echo.Text != payload {
		t.Fatalf("phone echo: %v", err)
	}
	if !authenticatedHost.Load() || misplacedAuth.Load() {
		t.Fatal("owner credential was not confined to the WSS host control link")
	}
	raw := wire.captured()
	if !bytes.Contains(raw, []byte("GET /v1/connect/")) || bytes.Contains(raw, []byte(payload)) || bytes.Contains(raw, []byte("/v0/rooms/")) {
		t.Fatal("missing relay splice or visible application plaintext after TLS termination")
	}
}
