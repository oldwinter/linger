package e2e_test

import (
	"bufio"
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"fmt"
	"io"
	"net"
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
	"github.com/oldwinter/linger/mobile/internal/pushbridge"
	"github.com/oldwinter/linger/mobile/internal/relaytransport"
	"github.com/oldwinter/linger/mobile/internal/state"
)

type syncBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *syncBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(p)
}

func (b *syncBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String()
}

type recordingTCPProxy struct {
	ln     net.Listener
	target string

	mu   sync.Mutex
	seen bytes.Buffer
}

func startRecordingTCPProxy(t *testing.T, target string) *recordingTCPProxy {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen tcp proxy: %v", err)
	}
	p := &recordingTCPProxy{ln: ln, target: target}
	t.Cleanup(func() { _ = ln.Close() })
	go func() {
		for {
			client, err := ln.Accept()
			if err != nil {
				return
			}
			go p.pipe(client)
		}
	}()
	return p
}

func (p *recordingTCPProxy) addr() string { return p.ln.Addr().String() }

func (p *recordingTCPProxy) record(b []byte) {
	p.mu.Lock()
	_, _ = p.seen.Write(b)
	p.mu.Unlock()
}

func (p *recordingTCPProxy) captured() []byte {
	p.mu.Lock()
	defer p.mu.Unlock()
	return append([]byte(nil), p.seen.Bytes()...)
}

func (p *recordingTCPProxy) pipe(client net.Conn) {
	defer client.Close()
	upstream, err := net.DialTimeout("tcp", p.target, 5*time.Second)
	if err != nil {
		return
	}
	defer upstream.Close()

	var wg sync.WaitGroup
	wg.Add(2)
	copyTap := func(dst io.Writer, src io.Reader) {
		defer wg.Done()
		buf := make([]byte, 16*1024)
		for {
			n, rErr := src.Read(buf)
			if n > 0 {
				p.record(buf[:n])
				if _, wErr := dst.Write(buf[:n]); wErr != nil {
					return
				}
			}
			if rErr != nil {
				return
			}
		}
	}
	go copyTap(upstream, client)
	go copyTap(client, upstream)
	wg.Wait()
}

func freeLoopbackAddr(t *testing.T) string {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("allocate port: %v", err)
	}
	addr := ln.Addr().String()
	_ = ln.Close()
	return addr
}

func buildRepoBinary(t *testing.T, moduleDir, pkgPath, outName string) string {
	t.Helper()
	bin := filepath.Join(t.TempDir(), outName)
	cmd := exec.Command("go", "build", "-trimpath", "-o", bin, pkgPath)
	cmd.Dir = moduleDir
	cmd.Env = append(os.Environ(), "GOTOOLCHAIN=local", "CGO_ENABLED=0")
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("build %s in %s: %v\n%s", pkgPath, moduleDir, err, string(out))
	}
	return bin
}

func waitHTTPReady(t *testing.T, url string, timeout time.Duration) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	client := &http.Client{Timeout: 500 * time.Millisecond}
	for time.Now().Before(deadline) {
		resp, err := client.Get(url)
		if err == nil {
			_ = resp.Body.Close()
			if resp.StatusCode == http.StatusOK {
				return
			}
		}
		time.Sleep(30 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for %s", url)
}

func TestEndToEndRealRelayMobileGatewayNoiseFailoverAndPush(t *testing.T) {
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

	// 1. Start fake Expo push receiver to verify offline alerts delivered by real apps/relay.
	var expoMu sync.Mutex
	var expoDeliveries []map[string]any
	fakeExpo := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var batch []map[string]any
		if err := json.NewDecoder(r.Body).Decode(&batch); err != nil {
			http.Error(w, "bad json", http.StatusBadRequest)
			return
		}
		expoMu.Lock()
		expoDeliveries = append(expoDeliveries, batch...)
		expoMu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"data":[{"status":"ok","id":"receipt_e2e"}]}`)
	}))
	defer fakeExpo.Close()

	// 2. Build and start REAL apps/relay (with Push Service enabled).
	relayBin := buildRepoBinary(t, relayDir, "./cmd/relay", "relay-e2e")
	relayAddr := freeLoopbackAddr(t)
	sealKeyB64 := base64.StdEncoding.EncodeToString(bytes.Repeat([]byte{0x29}, 32))
	relayCmd := exec.Command(relayBin)
	relayCmd.Env = append(os.Environ(),
		"RELAY_HTTP_ADDRESS="+relayAddr,
		"RELAY_PUSH_SEAL_KEY="+sealKeyB64,
		"RELAY_PUSH_EXPO_ACCESS_TOKEN="+"expo_"+"e2e_access_tok",
		"RELAY_PUSH_EXPO_URL="+fakeExpo.URL,
	)
	var relayLogs syncBuffer
	relayCmd.Stdout = &relayLogs
	relayCmd.Stderr = &relayLogs
	if err := relayCmd.Start(); err != nil {
		t.Fatalf("start apps/relay: %v", err)
	}
	t.Cleanup(func() {
		_ = relayCmd.Process.Kill()
		_ = relayCmd.Wait()
	})
	waitHTTPReady(t, "http://"+relayAddr+"/healthz", 10*time.Second)

	// 3. Put a raw TCP wire-inspector proxy in front of apps/relay (for Noise_XK opacity checks)
	// AND an HTTPS reverse proxy for real TLS Push Service verification.
	wireProxy := startRecordingTCPProxy(t, relayAddr)
	relayOrigin, _ := url.Parse("http://" + relayAddr)
	tlsPushProxy := httptest.NewTLSServer(httputil.NewSingleHostReverseProxy(relayOrigin))
	defer tlsPushProxy.Close()

	caPEM := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: tlsPushProxy.Certificate().Raw})

	// 4. Build and start REAL apps/teamhub/internal/mobilegateway/testserver linked to apps/relay.
	gwBin := buildRepoBinary(t, teamhubDir, "./internal/mobilegateway/testserver", "mobilegateway-testserver")
	gwCmd := exec.Command(gwBin, "-push-trigger", "-push-ca-pem", string(caPEM), "ws://"+relayAddr)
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

	reader := bufio.NewReader(gwStdout)
	line, err := reader.ReadBytes('\n')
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
		t.Fatalf("parse testserver banner %q: %v", string(line), err)
	}
	if gwInfo.HostKey == "" || gwInfo.HostID == "" || gwInfo.ControlURL == "" {
		t.Fatalf("incomplete testserver banner: %+v", gwInfo)
	}

	// Wait briefly until mobilegateway's control link is registered on apps/relay.
	waitRelayHostRegistered(t, "ws://"+wireProxy.addr(), gwInfo.HostKey)

	// 5. Boot mobile AppStore backed by isolated temp storage + TLS push client.
	prefs := config.NewMemoryPreferencesBackend()
	secrets := config.NewMemorySecretsBackend()
	cfgStore := config.NewStore(prefs, secrets)
	store := state.NewAppStore(state.Options{
		ConfigStore:    cfgStore,
		DataDir:        t.TempDir(),
		PushHTTPClient: tlsPushProxy.Client(),
	})
	defer store.Close()

	// === Scenario A: Noise_XK Pairing + Encrypted HTTP/SSE Tunnel + Relay Opacity ===
	pairURI, err := discovery.FormatRelayPairingURI(discovery.RelayPairingPayload{
		Version: 1,
		Name:    "Test Computer",
		HostKey: gwInfo.HostKey,
		Invite:  "test-invite",
		Relay:   "ws://" + wireProxy.addr(),
	})
	if err != nil {
		t.Fatalf("FormatRelayPairingURI: %v", err)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()

	profile, err := store.PairWithURI(ctx, pairURI, false)
	if err != nil {
		t.Fatalf("PairWithURI(relay): %v\nrelay logs:\n%s", err, relayLogs.String())
	}

	// Wait for post-approval activation and initial workspace hydration
	// (identity verification, active API client, and SQLite workspace bind)
	// before sending authenticated RPCs or configuring push grants.
	waitCondition(t, 5*time.Second, func() bool {
		snap := store.Snapshot()
		return snap.Phase == state.PhaseConnected &&
			snap.RelayEncrypted &&
			snap.RelayPendingCode == "" &&
			snap.WorkspaceVerified &&
			store.Client() != nil &&
			store.Cache() != nil
	}, "AppStore to finish post-approval workspace hydration over Noise_XK Relay")

	// Verify encrypted POST + Needs You GET + SSE roundtrip over REAL apps/relay.
	const confidentialSecret = "E2EE_CONFIDENTIAL_PAYLOAD_778899"
	client := store.Client()
	if client == nil {
		t.Fatalf("expected active API client")
	}

	var echoed map[string]any
	if err := client.DoJSON(ctx, http.MethodPost, "/v0/rooms/room_e2e/messages", map[string]string{
		"text": confidentialSecret,
	}, &echoed); err != nil {
		t.Fatalf("encrypted POST over real apps/relay failed: %v", err)
	}
	if echoed["text"] != confidentialSecret {
		t.Fatalf("echoed payload mismatch: %+v", echoed)
	}

	inbox, err := client.GetNeedsYouInbox(ctx, "tenant_e2e", false, 50)
	if err != nil {
		t.Fatalf("GetNeedsYouInbox over real apps/relay failed: %v", err)
	}
	if inbox.Counts.NeedsYou != 2 || len(inbox.Decisions) != 1 || len(inbox.HerdrTerminals) != 1 {
		t.Fatalf("unexpected Needs You inbox over relay: %+v", inbox)
	}

	// Verify SSE streaming through real apps/relay works and closes cleanly.
	sseCtx, sseCancel := context.WithTimeout(ctx, 3*time.Second)
	sseResp, err := client.OpenSSE(sseCtx, "/v0/events")
	if err != nil {
		sseCancel()
		t.Fatalf("OpenSSE over real apps/relay: %v", err)
	}
	sseBuf := make([]byte, 128)
	n, err := sseResp.Body.Read(sseBuf)
	_ = sseResp.Body.Close()
	sseCancel()
	if err != nil || !strings.Contains(string(sseBuf[:n]), "event: tick") {
		t.Fatalf("unexpected SSE chunk over relay: n=%d data=%q err=%v", n, sseBuf[:n], err)
	}

	// Assert RELAY OPACITY: neither HTTP paths nor secret payload appeared in plaintext on the relay wire!
	wireBytes := wireProxy.captured()
	if len(wireBytes) == 0 {
		t.Fatalf("wire proxy captured 0 bytes; traffic did not traverse relay")
	}
	for _, forbidden := range []string{confidentialSecret, "/v0/rooms/room_e2e/messages", "/inbox/needs-you", "Approve bash tool call"} {
		if bytes.Contains(wireBytes, []byte(forbidden)) {
			t.Fatalf("SECURITY VIOLATION: relay wire leaked plaintext %q!", forbidden)
		}
	}

	// === Scenario C: Push Grant Registration & Offline Notification Trigger ===
	syntheticExpoToken := "ExpoPush" + "Token[e2e_device_token_987654]"
	pushStatus, err := store.ConfigureHostPush(ctx, profile.ID, true, true, true, false, tlsPushProxy.URL, syntheticExpoToken)
	if err != nil {
		t.Fatalf("ConfigureHostPush over Noise_XK Relay: %v", err)
	}
	if !pushStatus.GrantActive {
		t.Fatalf("expected GrantActive=true, got %+v", pushStatus)
	}
	if savedGrant, err := cfgStore.LoadPushGrant(profile.ID); err != nil || savedGrant == "" {
		t.Fatalf("expected sealed push grant saved in SecretsBackend, got %q err=%v", savedGrant, err)
	}

	// Trigger a pending approval decision card notification via real mobilepush -> real apps/relay Push Service -> fakeExpo.
	triggerPost(t, gwInfo.ControlURL+"/trigger/decision")
	// Trigger a blocked herdr-core terminal notification via real mobilepush -> real apps/relay Push Service -> fakeExpo.
	triggerPost(t, gwInfo.ControlURL+"/trigger/terminal-blocked")

	expoMu.Lock()
	deliveries := append([]map[string]any(nil), expoDeliveries...)
	expoMu.Unlock()
	if len(deliveries) != 2 {
		t.Fatalf("expected 2 offline push notifications delivered via apps/relay, got %d: %+v", len(deliveries), deliveries)
	}
	if deliveries[0]["to"] != syntheticExpoToken || deliveries[0]["body"] != "Linger needs your decision" || deliveries[0]["interruptionLevel"] != "time-sensitive" {
		t.Fatalf("unexpected decision push delivery: %+v", deliveries[0])
	}
	if deliveries[1]["to"] != syntheticExpoToken || deliveries[1]["body"] != "A coding terminal is waiting for input" || deliveries[1]["interruptionLevel"] != "time-sensitive" {
		t.Fatalf("unexpected terminal_blocked push delivery: %+v", deliveries[1])
	}

	// Verify notification tap routing in AppStore.
	store.HandlePushOpened(pushbridge.PushHandle{
		Kind:    "terminal_blocked",
		HostID:  gwInfo.HostID,
		RoomID:  "needs_you",
		EventID: "comp_e2e_main_claude",
	})
	if store.Snapshot().ActiveTab != state.TabLive {
		t.Fatalf("expected terminal_blocked tap to route to TabLive, got %d", store.Snapshot().ActiveTab)
	}

	// === Scenario B: Automatic 3-Tier Failover (Unreachable LAN + Unreachable Tailscale -> Real E2EE Relay) ===
	noisePriv, err := cfgStore.LoadNoisePrivateKey(profile.ID)
	if err != nil {
		t.Fatalf("LoadNoisePrivateKey: %v", err)
	}
	failoverHost := config.HostProfile{
		ID:             "host_failover_e2e",
		Name:           "Failover Studio Mac",
		Mode:           config.HostModeCompanion,
		PrimaryURL:     "http://127.0.0.1:1", // Tier 1 LAN: unreachable
		TailscaleURL:   "http://127.0.0.1:2", // Tier 2 Tailscale: unreachable
		RelayURL:       "ws://" + wireProxy.addr(),
		HostPublicKey:  gwInfo.HostKey,
		RelayHostID:    gwInfo.HostID,
		PreferredRoute: config.RoutePreferenceAuto,
		AllowPlainHTTP: true,
	}
	if err := cfgStore.UpsertHost(failoverHost); err != nil {
		t.Fatalf("UpsertHost failover: %v", err)
	}
	if err := cfgStore.SaveSecret(failoverHost.ID, "comp_"+"unused_after_failover"); err != nil {
		t.Fatalf("SaveSecret failover: %v", err)
	}
	if err := cfgStore.SaveNoisePrivateKey(failoverHost.ID, noisePriv); err != nil {
		t.Fatalf("SaveNoisePrivateKey failover: %v", err)
	}

	if err := store.ConnectHost(ctx, failoverHost.ID); err != nil {
		t.Fatalf("ConnectHost 3-tier failover to real apps/relay: %v", err)
	}
	snap := store.Snapshot()
	if snap.Phase != state.PhaseConnected || snap.ActiveVia != "relay" || !snap.RelayEncrypted {
		t.Fatalf("expected 3-tier failover onto E2EE Relay, got phase=%s via=%q encrypted=%v", snap.Phase, snap.ActiveVia, snap.RelayEncrypted)
	}
	if snap.NeedsYouCounts.NeedsYou != 2 || len(snap.BlockedTerminals) != 1 {
		t.Fatalf("expected Needs You inbox refreshed over failover relay, got counts=%+v terms=%d", snap.NeedsYouCounts, len(snap.BlockedTerminals))
	}
	// Verify DiagnosticsText includes sanitized relay & push info with ZERO secrets.
	diag := store.DiagnosticsText()
	if !strings.Contains(diag, "Noise_XK") || strings.Contains(diag, syntheticExpoToken) || strings.Contains(diag, base64.RawURLEncoding.EncodeToString(noisePriv)) {
		t.Fatalf("diagnostics output invalid or leaked secret:\n%s", diag)
	}
}

func waitRelayHostRegistered(t *testing.T, relayURL, hostKeyHex string) {
	t.Helper()
	pub, err := relaytransport.ParseKey(hostKeyHex)
	if err != nil {
		t.Fatalf("parse host key: %v", err)
	}
	probeKey, err := relaytransport.GenerateKeyPair()
	if err != nil {
		t.Fatalf("generate probe key: %v", err)
	}
	deadline := time.Now().Add(8 * time.Second)
	for time.Now().Before(deadline) {
		attemptCtx, cancel := context.WithTimeout(context.Background(), 800*time.Millisecond)
		_, dialErr := relaytransport.Dial(attemptCtx, relaytransport.DialConfig{
			EndpointURL:       relayURL,
			HostPublicKey:     pub,
			PhoneKey:          probeKey,
			Hello:             relaytransport.HelloPayload{Type: "resume"},
			HandshakeTimeout:  800 * time.Millisecond,
			KeepaliveInterval: -1,
		})
		cancel()
		// PHONE_UNKNOWN proves the real mobilegateway answered through apps/relay!
		var refused *relaytransport.RefusedError
		if dialErr != nil && strings.Contains(dialErr.Error(), "PHONE_UNKNOWN") {
			return
		}
		if dialErr != nil && refused == nil {
			time.Sleep(40 * time.Millisecond)
			continue
		}
		time.Sleep(40 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for mobilegateway to register on apps/relay")
}

func waitCondition(t *testing.T, timeout time.Duration, pred func() bool, desc string) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if pred() {
			return
		}
		time.Sleep(25 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for %s", desc)
}

func triggerPost(t *testing.T, endpoint string) {
	t.Helper()
	resp, err := http.Post(endpoint, "application/json", nil)
	if err != nil {
		t.Fatalf("POST %s: %v", endpoint, err)
	}
	body, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusAccepted {
		t.Fatalf("POST %s = %d: %s", endpoint, resp.StatusCode, fmt.Sprintf("%s", body))
	}
}
