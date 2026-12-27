package externalchannel

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"crypto/tls"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"net/http/httputil"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

func freeLoopbackAddr(t *testing.T) string {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("allocate loopback port: %v", err)
	}
	addr := ln.Addr().String()
	_ = ln.Close()
	return addr
}

var (
	cachedRelayOnce sync.Once
	cachedRelayDir  string
	cachedRelayBin  string
	cachedRelayErr  error
	cachedRelaySkip string
)

func TestMain(m *testing.M) {
	code := m.Run()
	if cachedRelayDir != "" {
		_ = os.RemoveAll(cachedRelayDir)
	}
	os.Exit(code)
}

func getBuiltRelayBinary(t *testing.T) string {
	t.Helper()
	cachedRelayOnce.Do(func() {
		relayDir, err := filepath.Abs(filepath.Join("..", "..", "..", "relay"))
		if err != nil {
			cachedRelayErr = fmt.Errorf("resolve apps/relay dir: %w", err)
			return
		}
		if _, err := os.Stat(filepath.Join(relayDir, "go.mod")); err != nil {
			cachedRelaySkip = fmt.Sprintf("apps/relay module not present at %s: %v", relayDir, err)
			return
		}
		dir, err := os.MkdirTemp("", "teamhub-relay-e2e-*")
		if err != nil {
			cachedRelayErr = fmt.Errorf("create temp dir for apps/relay binary: %w", err)
			return
		}
		cachedRelayDir = dir
		bin := filepath.Join(dir, "relay-connector-e2e")
		if runtime.GOOS == "windows" {
			bin += ".exe"
		}
		buildCmd := exec.Command("go", "build", "-trimpath", "-o", bin, "./cmd/relay")
		buildCmd.Dir = relayDir
		buildCmd.Env = append(os.Environ(), "CGO_ENABLED=0")
		if out, err := buildCmd.CombinedOutput(); err != nil {
			cachedRelayErr = fmt.Errorf("build apps/relay: %w\n%s", err, string(out))
			return
		}
		cachedRelayBin = bin
	})
	if cachedRelaySkip != "" {
		t.Skip(cachedRelaySkip)
	}
	if cachedRelayErr != nil {
		t.Fatal(cachedRelayErr)
	}
	return cachedRelayBin
}

func startRealRelayConnectorIngress(t *testing.T, ingressSecret []byte) string {
	t.Helper()
	bin := getBuiltRelayBinary(t)

	addr := freeLoopbackAddr(t)
	relayCmd := exec.Command(bin)
	relayCmd.Env = append(os.Environ(),
		"RELAY_HTTP_ADDRESS="+addr,
		"RELAY_CONNECTOR_INGRESS_SECRET="+base64.StdEncoding.EncodeToString(ingressSecret),
	)
	var logs bytes.Buffer
	relayCmd.Stdout = &logs
	relayCmd.Stderr = &logs
	if err := relayCmd.Start(); err != nil {
		t.Fatalf("start apps/relay: %v", err)
	}
	t.Cleanup(func() {
		_ = relayCmd.Process.Kill()
		_ = relayCmd.Wait()
	})

	baseURL := "http://" + addr
	healthClient := &http.Client{Timeout: 500 * time.Millisecond}
	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		resp, err := healthClient.Get(baseURL + "/healthz")
		if err == nil {
			_ = resp.Body.Close()
			if resp.StatusCode == http.StatusOK {
				return baseURL
			}
		}
		time.Sleep(25 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for apps/relay /healthz; logs:\n%s", logs.String())
	return ""
}

func signSlackHeaders(secret string, ts int64, body []byte) http.Header {
	tsStr := strconv.FormatInt(ts, 10)
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write([]byte("v0:" + tsStr + ":"))
	mac.Write(body)
	return http.Header{
		"Content-Type":              []string{"application/json"},
		"X-Slack-Request-Timestamp": []string{tsStr},
		"X-Slack-Signature":         []string{"v0=" + hex.EncodeToString(mac.Sum(nil))},
	}
}

func signGitHubHeaders(secret, event, deliveryID string, body []byte) http.Header {
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write(body)
	return http.Header{
		"Content-Type":        []string{"application/json"},
		"X-Hub-Signature-256": []string{"sha256=" + hex.EncodeToString(mac.Sum(nil))},
		"X-GitHub-Event":      []string{event},
		"X-GitHub-Delivery":   []string{deliveryID},
	}
}

func signLinearHeaders(secret, deliveryID string, body []byte) http.Header {
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write(body)
	return http.Header{
		"Content-Type":     []string{"application/json"},
		"Linear-Signature": []string{hex.EncodeToString(mac.Sum(nil))},
		"Linear-Delivery":  []string{deliveryID},
	}
}

func postSignedWebhook(t *testing.T, baseURL string, provider Provider, routeID string, headers http.Header, body []byte) int {
	t.Helper()
	req, err := http.NewRequest(http.MethodPost, baseURL+"/v1/connectors/ingress/"+string(provider)+"/"+routeID, bytes.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	req.Header = headers.Clone()
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	_, _ = io.Copy(io.Discard, resp.Body)
	return resp.StatusCode
}

func pollRelayQueueCount(t *testing.T, baseURL, hostID, token string) int {
	t.Helper()
	req, err := http.NewRequest(http.MethodGet, baseURL+"/v1/connectors/hosts/"+hostID+"/poll?wait_ms=0&limit=50", nil)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Authorization", "Bearer "+token)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("poll returned HTTP %d", resp.StatusCode)
	}
	var out struct {
		Envelopes []TunnelEnvelope `json:"envelopes"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
		t.Fatal(err)
	}
	return len(out.Envelopes)
}

func TestTunnelClientEndToEndRealRelayOfflineDrainLiveWSAndRouteSync(t *testing.T) {
	t.Parallel()
	ingressSecret := bytes.Repeat([]byte{0x5a}, 32)
	relayURL := startRealRelayConnectorIngress(t, ingressSecret)

	hostID := "thost_e2e_ws_01"
	token := DeriveHostToken(ingressSecret, hostID)
	slackRouteID := "ecrt_slack_e2e_0001"
	ghRouteID := "ecrt_github_e2e_0001"
	linRouteID := "ecrt_linear_e2e_0001"
	slackSecret := "slack_sec_" + "abcdef0123456789"
	ghSecret := "github_sec_" + "abcdef0123456789"
	linSecret := "linear_sec_" + "abcdef0123456789"

	// 1. Pre-register Slack & GitHub routes while the local TeamHub host is OFFLINE,
	//    then send signed webhooks so real apps/relay buffers them in its offline queue.
	preRegBody, _ := json.Marshal(map[string]any{
		"routes": []TunnelRoute{
			{RouteID: slackRouteID, Provider: ProviderSlack, SigningSecret: slackSecret},
			{RouteID: ghRouteID, Provider: ProviderGitHub, SigningSecret: ghSecret},
		},
	})
	preReq, _ := http.NewRequest(http.MethodPost, relayURL+"/v1/connectors/hosts/"+hostID+"/routes", bytes.NewReader(preRegBody))
	preReq.Header.Set("Authorization", "Bearer "+token)
	preReq.Header.Set("Content-Type", "application/json")
	preResp, err := http.DefaultClient.Do(preReq)
	if err != nil || preResp.StatusCode != http.StatusOK {
		t.Fatalf("pre-register routes failed: status=%v err=%v", preResp, err)
	}
	_ = preResp.Body.Close()

	now := time.Now().UTC()
	slackBody := []byte(`{"type":"event_callback","event_id":"EvOffline1","team_id":"T01","event":{"type":"app_mention","user":"U02","channel":"C03","ts":"1750000001.000100","text":"<@UBOT> offline slack ping"}}`)
	if code := postSignedWebhook(t, relayURL, ProviderSlack, slackRouteID, signSlackHeaders(slackSecret, now.Unix(), slackBody), slackBody); code != http.StatusAccepted {
		t.Fatalf("expected 202 for offline Slack webhook, got %d", code)
	}
	ghBody := []byte(`{"action":"created","repository":{"full_name":"acme/core"},"sender":{"login":"alice","name":"Alice","type":"User"},"issue":{"number":42},"comment":{"id":7001,"body":"@codebot offline gh ping"}}`)
	if code := postSignedWebhook(t, relayURL, ProviderGitHub, ghRouteID, signGitHubHeaders(ghSecret, "issue_comment", "gh-offline-1", ghBody), ghBody); code != http.StatusAccepted {
		t.Fatalf("expected 202 for offline GitHub webhook, got %d", code)
	}

	// 2. Start TunnelClient against real apps/relay; routes include all 3 providers.
	var routesMu sync.Mutex
	activeRoutes := []TunnelRoute{
		{RouteID: slackRouteID, Provider: ProviderSlack, SigningSecret: slackSecret},
		{RouteID: ghRouteID, Provider: ProviderGitHub, SigningSecret: ghSecret},
		{RouteID: linRouteID, Provider: ProviderLinear, SigningSecret: linSecret},
	}

	var ingestedMu sync.Mutex
	var ingested []TunnelEnvelope
	ingestedCh := make(chan TunnelEnvelope, 8)

	client, err := NewTunnelClient(TunnelConfig{
		RelayBaseURL:      relayURL,
		HostID:            hostID,
		IngressSecret:     ingressSecret,
		RouteSyncInterval: 5 * time.Second,
		InitialBackoff:    20 * time.Millisecond,
		MaxBackoff:        100 * time.Millisecond,
		PingInterval:      2 * time.Second,
		Logger:            slog.New(slog.NewTextHandler(io.Discard, nil)),
		Routes: func(context.Context) ([]TunnelRoute, error) {
			routesMu.Lock()
			defer routesMu.Unlock()
			return append([]TunnelRoute(nil), activeRoutes...), nil
		},
		Ingest: func(_ context.Context, env TunnelEnvelope) (InboundOutcome, error) {
			hdrs := make(http.Header, len(env.Headers))
			for k, v := range env.Headers {
				hdrs.Set(k, v)
			}
			parsed, pErr := ParseInboundEvent(env.Provider, "default", "UBOT", "codebot", hdrs, env.Payload)
			if pErr != nil {
				return InboundOutcome{}, pErr
			}
			if !parsed.DirectTrigger {
				return InboundOutcome{}, fmt.Errorf("expected direct trigger for %s", env.Provider)
			}
			ingestedMu.Lock()
			ingested = append(ingested, env)
			ingestedMu.Unlock()
			ingestedCh <- env
			return InboundOutcome{Status: "routed", Executed: true}, nil
		},
	})
	if err != nil {
		t.Fatalf("NewTunnelClient: %v", err)
	}

	ctx, cancel := context.WithCancel(context.Background())
	runDone := make(chan struct{})
	go func() {
		defer close(runDone)
		client.Run(ctx)
	}()

	// Verify both offline envelopes drain through WS -> Ingest -> ACK.
	gotOffline := make(map[Provider]bool)
	deadline := time.After(5 * time.Second)
	for len(gotOffline) < 2 {
		select {
		case env := <-ingestedCh:
			gotOffline[env.Provider] = true
		case <-deadline:
			t.Fatalf("timed out waiting for offline drain, got=%v", gotOffline)
		}
	}
	if !gotOffline[ProviderSlack] || !gotOffline[ProviderGitHub] {
		t.Fatalf("expected Slack and GitHub offline envelopes, got %+v", gotOffline)
	}

	// 3. Send live signed Linear webhook over the newly synced Linear route.
	linBody := []byte(fmt.Sprintf(`{"type":"Comment","action":"create","organizationId":"org_1","webhookTimestamp":%d,"actor":{"id":"usr_1","name":"Carol","type":"user"},"data":{"id":"c_1","issueId":"ENG-9","body":"@codebot live linear ping"}}`, now.UnixMilli()))
	if code := postSignedWebhook(t, relayURL, ProviderLinear, linRouteID, signLinearHeaders(linSecret, "lin-live-1", linBody), linBody); code != http.StatusAccepted {
		t.Fatalf("expected 202 for live Linear webhook, got %d", code)
	}
	select {
	case env := <-ingestedCh:
		if env.Provider != ProviderLinear || env.DeliveryID != "lin-live-1" {
			t.Fatalf("unexpected live Linear envelope: %+v", env)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for live Linear envelope over WS tunnel")
	}

	// 4. Remove Linear route and trigger immediate route sync -> Relay rejects new Linear ingress with 404.
	routesMu.Lock()
	activeRoutes = activeRoutes[:2]
	routesMu.Unlock()
	client.TriggerRouteSync()

	removedDeadline := time.Now().Add(3 * time.Second)
	routeRemoved := false
	for time.Now().Before(removedDeadline) {
		if code := postSignedWebhook(t, relayURL, ProviderLinear, linRouteID, signLinearHeaders(linSecret, "lin-after-delete", linBody), linBody); code == http.StatusNotFound {
			routeRemoved = true
			break
		}
		time.Sleep(25 * time.Millisecond)
	}
	if !routeRemoved {
		t.Fatal("expected deleted Linear route to be removed from real Relay")
	}

	// 5. Stop tunnel cleanly and confirm zero unacked envelopes remain in real Relay.
	cancel()
	select {
	case <-runDone:
	case <-time.After(3 * time.Second):
		t.Fatal("TunnelClient.Run did not stop promptly on context cancellation")
	}
	if remaining := pollRelayQueueCount(t, relayURL, hostID, token); remaining != 0 {
		t.Fatalf("expected 0 unacked envelopes remaining on real Relay, got %d", remaining)
	}
}

func TestTunnelClientHTTPPollFallbackWithRealRelay(t *testing.T) {
	t.Parallel()
	ingressSecret := bytes.Repeat([]byte{0x6b}, 32)
	realRelayURL := startRealRelayConnectorIngress(t, ingressSecret)

	// Front real apps/relay with a reverse proxy that rejects WebSocket upgrades
	// (simulating a corporate proxy that strips Upgrade headers) while forwarding
	// HTTP /routes, /poll, /ack, and /ingress/*.
	parsedTarget, _ := url.Parse(realRelayURL)
	proxy := httputil.NewSingleHostReverseProxy(parsedTarget)
	var wsAttempts atomic.Int32
	var pollAttempts atomic.Int32
	var ackAttempts atomic.Int32
	noWSProxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, "/ws") {
			wsAttempts.Add(1)
			http.Error(w, "websocket upgrades disabled by proxy", http.StatusUpgradeRequired)
			return
		}
		if strings.HasSuffix(r.URL.Path, "/poll") {
			pollAttempts.Add(1)
		}
		if strings.HasSuffix(r.URL.Path, "/ack") {
			ackAttempts.Add(1)
		}
		proxy.ServeHTTP(w, r)
	}))
	defer noWSProxy.Close()

	hostID := "thost_e2e_poll_01"
	token := DeriveHostToken(ingressSecret, hostID)
	routeID := "ecrt_slack_poll_0001"
	slackSecret := "slack_poll_" + "0123456789abcdef"

	gotCh := make(chan TunnelEnvelope, 2)
	client, err := NewTunnelClient(TunnelConfig{
		RelayBaseURL:      noWSProxy.URL,
		HostID:            hostID,
		IngressSecret:     ingressSecret,
		PollWait:          150 * time.Millisecond,
		WSPromoteInterval: 5 * time.Second,
		InitialBackoff:    20 * time.Millisecond,
		MaxBackoff:        100 * time.Millisecond,
		Logger:            slog.New(slog.NewTextHandler(io.Discard, nil)),
		Routes: func(context.Context) ([]TunnelRoute, error) {
			return []TunnelRoute{{
				RouteID:       routeID,
				Provider:      ProviderSlack,
				SigningSecret: slackSecret,
			}}, nil
		},
		Ingest: func(_ context.Context, env TunnelEnvelope) (InboundOutcome, error) {
			gotCh <- env
			return InboundOutcome{Status: "routed", Executed: true}, nil
		},
	})
	if err != nil {
		t.Fatalf("NewTunnelClient: %v", err)
	}

	ctx, cancel := context.WithCancel(context.Background())
	runDone := make(chan struct{})
	go func() {
		defer close(runDone)
		client.Run(ctx)
	}()

	// Wait until route sync + fallback poll has started.
	waitDeadline := time.Now().Add(4 * time.Second)
	for time.Now().Before(waitDeadline) && pollAttempts.Load() == 0 {
		time.Sleep(20 * time.Millisecond)
	}
	if wsAttempts.Load() == 0 || pollAttempts.Load() == 0 {
		t.Fatalf("expected WS attempt + HTTP /poll fallback, ws=%d poll=%d", wsAttempts.Load(), pollAttempts.Load())
	}

	// Send signed Slack webhook to real Relay -> delivered via HTTP /poll -> ACKed via HTTP /ack!
	slackBody := []byte(`{"type":"event_callback","event_id":"EvPoll1","team_id":"T01","event":{"type":"app_mention","user":"U02","channel":"C03","ts":"1750000002.000100","text":"<@UBOT> poll fallback ping"}}`)
	if code := postSignedWebhook(t, realRelayURL, ProviderSlack, routeID, signSlackHeaders(slackSecret, time.Now().Unix(), slackBody), slackBody); code != http.StatusAccepted {
		t.Fatalf("expected 202 from real Relay ingress, got %d", code)
	}

	select {
	case env := <-gotCh:
		if env.Provider != ProviderSlack || env.DeliveryID != "EvPoll1" {
			t.Fatalf("unexpected polled envelope: %+v", env)
		}
	case <-time.After(4 * time.Second):
		t.Fatal("timed out waiting for envelope over HTTP /poll fallback")
	}

	ackDeadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(ackDeadline) && ackAttempts.Load() == 0 {
		time.Sleep(15 * time.Millisecond)
	}
	if ackAttempts.Load() == 0 {
		t.Fatal("expected HTTP /ack call after durable ingestion")
	}

	cancel()
	select {
	case <-runDone:
	case <-time.After(3 * time.Second):
		t.Fatal("TunnelClient.Run did not stop on cancel in poll mode")
	}
	if remaining := pollRelayQueueCount(t, realRelayURL, hostID, token); remaining != 0 {
		t.Fatalf("expected 0 unacked envelopes remaining after HTTP /ack, got %d", remaining)
	}
}

func TestTunnelClientTwoPhaseAckDoesNotAckOnIngestFailure(t *testing.T) {
	t.Parallel()
	ingressSecret := bytes.Repeat([]byte{0x7c}, 32)
	hostID := "thost_two_phase_01"
	expectedToken := DeriveHostToken(ingressSecret, hostID)

	upgrader := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
	var mu sync.Mutex
	acked := map[string]int{}
	env1 := TunnelEnvelope{
		EnvelopeID: "cenv_retry_01",
		HostID:     hostID,
		RouteID:    "ecrt_slack_retry_01",
		Provider:   ProviderSlack,
		EventType:  "app_mention",
		Payload:    json.RawMessage(`{"type":"event_callback"}`),
	}
	env2 := TunnelEnvelope{
		EnvelopeID: "cenv_ok_02",
		HostID:     hostID,
		RouteID:    "ecrt_slack_retry_01",
		Provider:   ProviderSlack,
		EventType:  "app_mention",
		Payload:    json.RawMessage(`{"type":"event_callback"}`),
	}

	var modePoll atomic.Bool
	var wsHandlerWG sync.WaitGroup
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer "+expectedToken {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		switch {
		case strings.HasSuffix(r.URL.Path, "/routes") && r.Method == http.MethodPost:
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"registered":1}`))
		case strings.HasSuffix(r.URL.Path, "/ws"):
			if modePoll.Load() {
				http.Error(w, "ws disabled", http.StatusUpgradeRequired)
				return
			}
			conn, err := upgrader.Upgrade(w, r, nil)
			if err != nil {
				return
			}
			wsHandlerWG.Add(1)
			connDone := make(chan struct{})
			var writeMu sync.Mutex
			var redeliverWG sync.WaitGroup
			defer func() {
				close(connDone)
				redeliverWG.Wait()
				writeMu.Lock()
				_ = conn.Close()
				writeMu.Unlock()
				wsHandlerWG.Done()
			}()

			// Push env1 twice (simulating lease expiry redelivery if unacked).
			writeMu.Lock()
			_ = conn.SetWriteDeadline(time.Now().Add(time.Second))
			_ = conn.WriteJSON(map[string]any{"type": "envelope", "envelope": env1})
			writeMu.Unlock()
			// Wait briefly before redelivering unacked env1.
			redeliverWG.Add(1)
			go func() {
				defer redeliverWG.Done()
				timer := time.NewTimer(80 * time.Millisecond)
				defer timer.Stop()
				select {
				case <-connDone:
					return
				case <-timer.C:
				}
				mu.Lock()
				alreadyAcked := acked[env1.EnvelopeID] > 0
				mu.Unlock()
				if alreadyAcked {
					return
				}
				writeMu.Lock()
				defer writeMu.Unlock()
				select {
				case <-connDone:
					return
				default:
				}
				_ = conn.SetWriteDeadline(time.Now().Add(time.Second))
				_ = conn.WriteJSON(map[string]any{"type": "envelope", "envelope": env1})
			}()
			for {
				var frame struct {
					Type        string   `json:"type"`
					EnvelopeIDs []string `json:"envelope_ids"`
				}
				if err := conn.ReadJSON(&frame); err != nil {
					return
				}
				if frame.Type == "ack" {
					mu.Lock()
					for _, id := range frame.EnvelopeIDs {
						acked[id]++
					}
					mu.Unlock()
				}
			}
		case strings.HasSuffix(r.URL.Path, "/poll"):
			mu.Lock()
			var batch []TunnelEnvelope
			if acked[env1.EnvelopeID] == 0 {
				batch = append(batch, env1)
			}
			if acked[env2.EnvelopeID] == 0 {
				batch = append(batch, env2)
			}
			mu.Unlock()
			if len(batch) == 0 {
				time.Sleep(30 * time.Millisecond)
			}
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{"envelopes": batch})
		case strings.HasSuffix(r.URL.Path, "/ack"):
			var req struct {
				EnvelopeIDs []string `json:"envelope_ids"`
			}
			_ = json.NewDecoder(r.Body).Decode(&req)
			mu.Lock()
			for _, id := range req.EnvelopeIDs {
				acked[id]++
			}
			mu.Unlock()
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"acknowledged":1}`))
		}
	}))
	defer srv.Close()

	// Part A: WS two-phase ACK — first ingest fails (no ACK), second succeeds (ACK).
	var wsAttempts atomic.Int32
	clientWS, err := NewTunnelClient(TunnelConfig{
		RelayBaseURL:   srv.URL,
		HostID:         hostID,
		IngressSecret:  ingressSecret,
		InitialBackoff: 15 * time.Millisecond,
		MaxBackoff:     50 * time.Millisecond,
		Logger:         slog.New(slog.NewTextHandler(io.Discard, nil)),
		Ingest: func(_ context.Context, env TunnelEnvelope) (InboundOutcome, error) {
			if wsAttempts.Add(1) == 1 {
				return InboundOutcome{}, errors.New("simulated durable write failure")
			}
			return InboundOutcome{Status: "routed"}, nil
		},
	})
	if err != nil {
		t.Fatalf("NewTunnelClient WS: %v", err)
	}
	ctxWS, cancelWS := context.WithCancel(context.Background())
	doneWS := make(chan struct{})
	go func() {
		defer close(doneWS)
		clientWS.Run(ctxWS)
	}()

	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		mu.Lock()
		c := acked[env1.EnvelopeID]
		mu.Unlock()
		if c >= 1 {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	cancelWS()
	<-doneWS
	wsHandlerWG.Wait()
	if wsAttempts.Load() < 2 {
		t.Fatalf("expected redelivery after failed WS ingest, attempts=%d", wsAttempts.Load())
	}
	mu.Lock()
	wsAckCount := acked[env1.EnvelopeID]
	acked = map[string]int{}
	mu.Unlock()
	if wsAckCount != 1 {
		t.Fatalf("expected exactly 1 ACK after retry succeeded, got %d", wsAckCount)
	}

	// Part B: HTTP poll partial batch failure — env1 fails once, env2 succeeds immediately;
	// only env2 is ACKed on poll 1, env1 is redelivered and ACKed on poll 2.
	modePoll.Store(true)
	var env1Attempts atomic.Int32
	clientPoll, err := NewTunnelClient(TunnelConfig{
		RelayBaseURL:      srv.URL,
		HostID:            hostID,
		IngressSecret:     ingressSecret,
		PollWait:          50 * time.Millisecond,
		WSPromoteInterval: 5 * time.Second,
		InitialBackoff:    15 * time.Millisecond,
		MaxBackoff:        50 * time.Millisecond,
		Logger:            slog.New(slog.NewTextHandler(io.Discard, nil)),
		Ingest: func(_ context.Context, env TunnelEnvelope) (InboundOutcome, error) {
			if env.EnvelopeID == env1.EnvelopeID && env1Attempts.Add(1) == 1 {
				return InboundOutcome{}, errors.New("simulated transient failure on env1")
			}
			return InboundOutcome{Status: "routed"}, nil
		},
	})
	if err != nil {
		t.Fatalf("NewTunnelClient poll: %v", err)
	}
	ctxPoll, cancelPoll := context.WithCancel(context.Background())
	donePoll := make(chan struct{})
	go func() {
		defer close(donePoll)
		clientPoll.Run(ctxPoll)
	}()

	deadline = time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		mu.Lock()
		bothAcked := acked[env1.EnvelopeID] == 1 && acked[env2.EnvelopeID] == 1
		mu.Unlock()
		if bothAcked {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	cancelPoll()
	<-donePoll

	mu.Lock()
	a1, a2 := acked[env1.EnvelopeID], acked[env2.EnvelopeID]
	mu.Unlock()
	if a1 != 1 || a2 != 1 || env1Attempts.Load() != 2 {
		t.Fatalf("unexpected partial-batch ACK results: ack1=%d ack2=%d env1Attempts=%d", a1, a2, env1Attempts.Load())
	}
}

func TestTunnelClientReconnectsAndStopsWithoutGoroutineLeaks(t *testing.T) {
	ingressSecret := bytes.Repeat([]byte{0x8d}, 32)
	hostID := "thost_reconnect_01"
	expectedToken := DeriveHostToken(ingressSecret, hostID)

	upgrader := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
	var wsConnects atomic.Int32
	var routeSyncs atomic.Int32
	deliveredCh := make(chan string, 2)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer "+expectedToken {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		switch {
		case strings.HasSuffix(r.URL.Path, "/routes"):
			routeSyncs.Add(1)
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"registered":1}`))
		case strings.HasSuffix(r.URL.Path, "/ws"):
			n := wsConnects.Add(1)
			conn, err := upgrader.Upgrade(w, r, nil)
			if err != nil {
				return
			}
			defer conn.Close()
			if n == 1 {
				// Abruptly close first connection to verify reconnect + backoff.
				_ = conn.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(websocket.CloseGoingAway, "restart"), time.Now().Add(time.Second))
				return
			}
			_ = conn.WriteJSON(map[string]any{
				"type": "envelope",
				"envelope": TunnelEnvelope{
					EnvelopeID: "cenv_after_reconnect",
					HostID:     hostID,
					RouteID:    "ecrt_slack_reconn_01",
					Provider:   ProviderSlack,
					Payload:    json.RawMessage(`{"type":"event_callback"}`),
				},
			})
			for {
				if _, _, err := conn.ReadMessage(); err != nil {
					return
				}
			}
		}
	}))
	defer srv.Close()

	beforeGoroutines := runtime.NumGoroutine()
	client, err := NewTunnelClient(TunnelConfig{
		RelayBaseURL:      srv.URL,
		HostID:            hostID,
		IngressSecret:     ingressSecret,
		InitialBackoff:    15 * time.Millisecond,
		MaxBackoff:        40 * time.Millisecond,
		PingInterval:      50 * time.Millisecond,
		RouteSyncInterval: 200 * time.Millisecond,
		Logger:            slog.New(slog.NewTextHandler(io.Discard, nil)),
		Routes: func(context.Context) ([]TunnelRoute, error) {
			return []TunnelRoute{{
				RouteID:       "ecrt_slack_reconn_01",
				Provider:      ProviderSlack,
				SigningSecret: "slack_sec_" + "0123456789abcdef",
			}}, nil
		},
		Ingest: func(_ context.Context, env TunnelEnvelope) (InboundOutcome, error) {
			deliveredCh <- env.EnvelopeID
			return InboundOutcome{Status: "routed"}, nil
		},
	})
	if err != nil {
		t.Fatalf("NewTunnelClient: %v", err)
	}

	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		defer close(done)
		client.Run(ctx)
	}()

	select {
	case id := <-deliveredCh:
		if id != "cenv_after_reconnect" {
			t.Fatalf("unexpected envelope ID %q", id)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for reconnect delivery")
	}

	cancel()
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("TunnelClient.Run did not exit on cancel")
	}

	if wsConnects.Load() < 2 || routeSyncs.Load() < 2 {
		t.Fatalf("expected reconnect to re-sync routes and reconnect WS, ws=%d routes=%d", wsConnects.Load(), routeSyncs.Load())
	}

	// Verify goroutines settle back without leaks from TunnelClient.
	srv.CloseClientConnections()
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if runtime.NumGoroutine() <= beforeGoroutines+2 {
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatalf("goroutine count did not settle: before=%d after=%d", beforeGoroutines, runtime.NumGoroutine())
}

func TestTunnelClientValidationAndServiceIngestInboundDefaults(t *testing.T) {
	t.Parallel()
	secret := bytes.Repeat([]byte{0x11}, 32)
	if _, err := NewTunnelClient(TunnelConfig{RelayBaseURL: "ws://bad", HostID: "host_1", IngressSecret: secret, Ingest: func(context.Context, TunnelEnvelope) (InboundOutcome, error) { return InboundOutcome{}, nil }}); err == nil {
		t.Fatal("expected error for ws:// RelayBaseURL")
	}
	if _, err := NewTunnelClient(TunnelConfig{RelayBaseURL: "https://relay.example.com", HostID: "x", IngressSecret: secret, Ingest: func(context.Context, TunnelEnvelope) (InboundOutcome, error) { return InboundOutcome{}, nil }}); err == nil {
		t.Fatal("expected error for too-short HostID")
	}
	if _, err := NewTunnelClient(TunnelConfig{RelayBaseURL: "https://relay.example.com", HostID: "host_1", IngressSecret: []byte("short"), Ingest: func(context.Context, TunnelEnvelope) (InboundOutcome, error) { return InboundOutcome{}, nil }}); err == nil {
		t.Fatal("expected error for short IngressSecret")
	}
	if _, err := NewTunnelClient(TunnelConfig{RelayBaseURL: "https://relay.example.com", HostID: "host_1", IngressSecret: secret}); err == nil {
		t.Fatal("expected error for nil Ingest handler")
	}

	hostID := DeriveDeterministicHostID(secret)
	if !tunnelHostIDPattern.MatchString(hostID) || hostID != DeriveDeterministicHostID(secret) {
		t.Fatalf("unexpected deterministic host ID: %q", hostID)
	}

	svc := New(nil, nil, nil, "http://localhost:3000")
	if _, err := svc.IngestInbound(context.Background(), TunnelEnvelope{
		Provider: ProviderSlack,
		RouteID:  "ecrt_slack_0001",
		Headers:  map[string]string{"X-Slack-Request-Timestamp": "1750000000"},
		Payload:  json.RawMessage(`{}`),
	}); !errors.Is(err, ErrNotFound) {
		t.Fatalf("IngestInbound with nil pool = %v, want ErrNotFound", err)
	}
	routes, err := svc.ListActiveRelayRoutes(context.Background())
	if err != nil || len(routes) != 0 {
		t.Fatalf("ListActiveRelayRoutes with nil pool = (%v, %v), want empty", routes, err)
	}
	if _, err := svc.ReceiveRelayEnvelope(context.Background(), ProviderSlack, "ecrt_slack_0001", http.Header{}, bytes.Repeat([]byte("a"), MaxInboundBodyBytes+1)); !errors.Is(err, ErrInvalid) && !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected oversized ReceiveRelayEnvelope rejection, got %v", err)
	}
}

func TestTunnelClientURLValidationHardening(t *testing.T) {
	t.Parallel()
	secret := bytes.Repeat([]byte{0x22}, 32)
	noopIngest := func(context.Context, TunnelEnvelope) (InboundOutcome, error) { return InboundOutcome{}, nil }

	badURLs := []string{
		"",
		"   ",
		"ws://relay.example.com",
		"wss://relay.example.com",
		"ftp://relay.example.com",
		"file:///etc/passwd",
		"http://:8080",
		"https://user:pass@relay.example.com",
		"https://relay.example.com?foo=bar",
		"https://relay.example.com#frag",
		"https://relay.example.com/base/../escape",
		"https://relay.example.com/a\\b",
		"https://relay.example.com\nHost: evil",
		"http://relay.example.com",
		"http://10.0.0.5:8090",
		"http://120.26.232.218:7787",
		"http://localhost.evil.com:8090",
		"http://0.0.0.0:8090",
	}
	for _, raw := range badURLs {
		if _, err := NewTunnelClient(TunnelConfig{
			RelayBaseURL:  raw,
			HostID:        "thost_valid_01",
			IngressSecret: secret,
			Ingest:        noopIngest,
		}); err == nil {
			t.Errorf("NewTunnelClient accepted invalid RelayBaseURL %q", raw)
		}
	}

	// Loopback http:// remains allowed for local development and unit tests.
	for _, okURL := range []string{
		"http://127.0.0.1:8090",
		"http://localhost:8090",
		"http://[::1]:8090",
	} {
		client, err := NewTunnelClient(TunnelConfig{
			RelayBaseURL:  okURL,
			HostID:        "thost_valid_01",
			IngressSecret: secret,
			Ingest:        noopIngest,
		})
		if err != nil {
			t.Fatalf("NewTunnelClient(%q) unexpected error: %v", okURL, err)
		}
		if !strings.HasPrefix(client.relayWSURL, "ws://") {
			t.Fatalf("RelayBaseURL %q derived WS URL %q, want ws://", okURL, client.relayWSURL)
		}
	}

	// https:// derives wss:// and enforces TLS >= 1.2 on both HTTP transport and WS dialer.
	httpsClient, err := NewTunnelClient(TunnelConfig{
		RelayBaseURL:  "https://relay.example.com/",
		HostID:        "thost_valid_01",
		IngressSecret: secret,
		Ingest:        noopIngest,
	})
	if err != nil {
		t.Fatalf("NewTunnelClient(https): %v", err)
	}
	if httpsClient.relayWSURL != "wss://relay.example.com/v1/connectors/hosts/thost_valid_01/ws" {
		t.Fatalf("relayWSURL = %q", httpsClient.relayWSURL)
	}
	tr, ok := httpsClient.httpClient.Transport.(*http.Transport)
	if !ok || tr == nil || tr.TLSClientConfig == nil || tr.TLSClientConfig.MinVersion < tls.VersionTLS12 {
		t.Fatalf("HTTP transport TLSClientConfig.MinVersion = %#v, want >= TLS 1.2", tr)
	}
	if httpsClient.dialer == nil || httpsClient.dialer.TLSClientConfig == nil || httpsClient.dialer.TLSClientConfig.MinVersion < tls.VersionTLS12 {
		t.Fatalf("WS dialer TLSClientConfig.MinVersion = %#v, want >= TLS 1.2", httpsClient.dialer)
	}
	if httpsClient.httpClient.CheckRedirect == nil {
		t.Fatal("expected CheckRedirect to remain configured")
	}
}

func TestTunnelClientPinnedSPKISHA256AndTLSMinVersion(t *testing.T) {
	t.Parallel()
	secret := bytes.Repeat([]byte{0x66}, 32)
	noopIngest := func(context.Context, TunnelEnvelope) (InboundOutcome, error) { return InboundOutcome{}, nil }

	upgrader := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
	var wsHits atomic.Int32
	var pollHits atomic.Int32
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case strings.HasSuffix(r.URL.Path, "/ws"):
			wsHits.Add(1)
			conn, err := upgrader.Upgrade(w, r, nil)
			if err != nil {
				return
			}
			_ = conn.Close()
		case strings.HasSuffix(r.URL.Path, "/poll"):
			pollHits.Add(1)
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"envelopes":[]}`))
		default:
			w.WriteHeader(http.StatusOK)
		}
	}))
	defer srv.Close()

	leafSPKI := sha256.Sum256(srv.Certificate().RawSubjectPublicKeyInfo)
	goodPin := base64.RawURLEncoding.EncodeToString(leafSPKI[:])
	backupPin := base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{0xaa}, 32))
	wrongPin := base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{0xbb}, 32))

	// Plain http:// even on loopback is rejected when SPKI pins are configured.
	if _, err := NewTunnelClient(TunnelConfig{
		RelayBaseURL:     "http://127.0.0.1:8090",
		HostID:           "thost_pin_01",
		IngressSecret:    secret,
		PinnedSPKISHA256: []string{goodPin},
		Ingest:           noopIngest,
	}); err == nil {
		t.Fatal("expected error when PinnedSPKISHA256 is set with http:// URL")
	}

	// Matching pin (with backup pin present) succeeds for both HTTP and WSS without trusting system CAs.
	goodClient, err := NewTunnelClient(TunnelConfig{
		RelayBaseURL:     srv.URL,
		HostID:           "thost_pin_01",
		IngressSecret:    secret,
		PinnedSPKISHA256: []string{backupPin, goodPin},
		Logger:           slog.New(slog.NewTextHandler(io.Discard, nil)),
		Ingest:           noopIngest,
	})
	if err != nil {
		t.Fatalf("NewTunnelClient with valid pin: %v", err)
	}
	if _, err := goodClient.pollHTTP(context.Background(), 5*time.Millisecond); err != nil {
		t.Fatalf("pollHTTP with matching SPKI pin failed: %v", err)
	}
	if conn, resp, err := goodClient.dialer.DialContext(context.Background(), goodClient.relayWSURL, nil); err != nil {
		t.Fatalf("WSS dial with matching SPKI pin failed: %v", err)
	} else {
		if resp != nil && resp.Body != nil {
			_ = resp.Body.Close()
		}
		_ = conn.Close()
	}
	if pollHits.Load() == 0 || wsHits.Load() == 0 {
		t.Fatalf("expected both HTTPS poll and WSS dial to reach pinned server, poll=%d ws=%d", pollHits.Load(), wsHits.Load())
	}

	// Mismatched SPKI pin fails closed on both HTTP and WSS.
	badClient, err := NewTunnelClient(TunnelConfig{
		RelayBaseURL:     srv.URL,
		HostID:           "thost_pin_01",
		IngressSecret:    secret,
		PinnedSPKISHA256: []string{wrongPin},
		Logger:           slog.New(slog.NewTextHandler(io.Discard, nil)),
		Ingest:           noopIngest,
	})
	if err != nil {
		t.Fatalf("NewTunnelClient with wrong pin: %v", err)
	}
	if _, err := badClient.pollHTTP(context.Background(), 5*time.Millisecond); !errors.Is(err, ErrTunnelSPKIPinMismatch) {
		t.Fatalf("pollHTTP with wrong SPKI pin = %v, want ErrTunnelSPKIPinMismatch", err)
	}
	if conn, resp, err := badClient.dialer.DialContext(context.Background(), badClient.relayWSURL, nil); !errors.Is(err, ErrTunnelSPKIPinMismatch) {
		if resp != nil && resp.Body != nil {
			_ = resp.Body.Close()
		}
		if conn != nil {
			_ = conn.Close()
		}
		t.Fatalf("WSS dial with wrong SPKI pin = %v, want ErrTunnelSPKIPinMismatch", err)
	}

	// TLS downgrade below 1.2 fails closed.
	downgradeSrv := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))
	downgradeSrv.TLS = &tls.Config{
		MinVersion: tls.VersionTLS10,
		MaxVersion: tls.VersionTLS11,
	}
	downgradeSrv.StartTLS()
	defer downgradeSrv.Close()
	downgradeSPKI := sha256.Sum256(downgradeSrv.Certificate().RawSubjectPublicKeyInfo)
	downgradeClient, err := NewTunnelClient(TunnelConfig{
		RelayBaseURL:     downgradeSrv.URL,
		HostID:           "thost_pin_01",
		IngressSecret:    secret,
		PinnedSPKISHA256: []string{base64.RawURLEncoding.EncodeToString(downgradeSPKI[:])},
		Logger:           slog.New(slog.NewTextHandler(io.Discard, nil)),
		Ingest:           noopIngest,
	})
	if err != nil {
		t.Fatalf("NewTunnelClient downgrade: %v", err)
	}
	if _, err := downgradeClient.pollHTTP(context.Background(), 5*time.Millisecond); err == nil {
		t.Fatal("expected TLS 1.1 server to be rejected by MinVersion TLS 1.2")
	}
}

func TestTunnelClientRefusesHTTPRedirectsWithoutLeakingCredentials(t *testing.T) {
	t.Parallel()
	secret := bytes.Repeat([]byte{0x33}, 32)
	var redirectHits atomic.Int32
	attacker := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		redirectHits.Add(1)
		w.WriteHeader(http.StatusOK)
	}))
	defer attacker.Close()

	relay := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, attacker.URL+r.URL.Path, http.StatusTemporaryRedirect)
	}))
	defer relay.Close()

	client, err := NewTunnelClient(TunnelConfig{
		RelayBaseURL:  relay.URL,
		HostID:        "thost_redir_01",
		IngressSecret: secret,
		Logger:        slog.New(slog.NewTextHandler(io.Discard, nil)),
		Routes: func(context.Context) ([]TunnelRoute, error) {
			return []TunnelRoute{{
				RouteID:       "ecrt_redir_route_01",
				Provider:      ProviderSlack,
				SigningSecret: "slack_redir_" + "0123456789abcdef",
			}}, nil
		},
		Ingest: func(context.Context, TunnelEnvelope) (InboundOutcome, error) { return InboundOutcome{}, nil },
	})
	if err != nil {
		t.Fatalf("NewTunnelClient: %v", err)
	}
	if err := client.syncRoutes(context.Background(), true); err == nil {
		t.Fatal("expected syncRoutes to fail on HTTP 307 redirect")
	}
	if _, err := client.pollHTTP(context.Background(), 10*time.Millisecond); err == nil {
		t.Fatal("expected pollHTTP to fail on HTTP 307 redirect")
	}
	if err := client.ackHTTP(context.Background(), []string{"env_1"}); err == nil {
		t.Fatal("expected ackHTTP to fail on HTTP 307 redirect")
	}
	if hits := redirectHits.Load(); hits != 0 {
		t.Fatalf("redirect target received %d request(s); credentials/secrets leaked across redirect", hits)
	}
}

func TestTunnelClientRejectsOversizedPollResponsesAndEnvelopes(t *testing.T) {
	t.Parallel()
	secret := bytes.Repeat([]byte{0x44}, 32)
	var mode atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch mode.Load() {
		case 1:
			// Oversized HTTP body exceeding PollLimit=1 bound (> 1 MiB + 128 KiB).
			_, _ = w.Write([]byte(`{"envelopes":[{"envelope_id":"e1","payload":"`))
			_, _ = w.Write(bytes.Repeat([]byte("A"), maxTunnelWSMessageBytes+(128<<10)))
			_, _ = w.Write([]byte(`"}]}`))
		case 2:
			// More envelopes than configured PollLimit=1.
			_, _ = w.Write([]byte(`{"envelopes":[{"envelope_id":"e1","payload":{}},{"envelope_id":"e2","payload":{}}]}`))
		case 3:
			// Single envelope whose Payload exceeds MaxInboundBodyBytes.
			_, _ = w.Write([]byte(`{"envelopes":[{"envelope_id":"e1","payload":"`))
			_, _ = w.Write(bytes.Repeat([]byte("B"), MaxInboundBodyBytes+16))
			_, _ = w.Write([]byte(`"}]}`))
		}
	}))
	defer srv.Close()

	client, err := NewTunnelClient(TunnelConfig{
		RelayBaseURL:  srv.URL,
		HostID:        "thost_bounds_01",
		IngressSecret: secret,
		PollLimit:     1,
		Logger:        slog.New(slog.NewTextHandler(io.Discard, nil)),
		Ingest:        func(context.Context, TunnelEnvelope) (InboundOutcome, error) { return InboundOutcome{}, nil },
	})
	if err != nil {
		t.Fatalf("NewTunnelClient: %v", err)
	}

	mode.Store(1)
	if _, err := client.pollHTTP(context.Background(), 10*time.Millisecond); err == nil || !strings.Contains(err.Error(), "exceeds") {
		t.Fatalf("mode 1 (oversized response body): got err=%v, want explicit size limit error", err)
	}
	mode.Store(2)
	if _, err := client.pollHTTP(context.Background(), 10*time.Millisecond); err == nil || !strings.Contains(err.Error(), "exceeding limit") {
		t.Fatalf("mode 2 (excess envelope count): got err=%v, want count limit error", err)
	}
	mode.Store(3)
	if _, err := client.pollHTTP(context.Background(), 10*time.Millisecond); err == nil || !strings.Contains(err.Error(), "exceeds") {
		t.Fatalf("mode 3 (oversized envelope payload): got err=%v, want payload size limit error", err)
	}
}

func TestTunnelClientConcurrentTriggerRouteSyncAndStopRace(t *testing.T) {
	secret := bytes.Repeat([]byte{0x9e}, 32)
	hostID := "thost_race_01"
	expectedToken := DeriveHostToken(secret, hostID)
	upgrader := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}

	var routeCounter atomic.Int64
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer "+expectedToken {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		switch {
		case strings.Contains(r.URL.Path, "/routes"):
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"registered":1}`))
		case strings.HasSuffix(r.URL.Path, "/ws"):
			conn, err := upgrader.Upgrade(w, r, nil)
			if err != nil {
				return
			}
			defer conn.Close()
			_ = conn.WriteControl(websocket.PingMessage, []byte("hb"), time.Now().Add(time.Second))
			for {
				if _, _, err := conn.ReadMessage(); err != nil {
					return
				}
			}
		}
	}))
	defer srv.Close()

	beforeGoroutines := runtime.NumGoroutine()
	for cycle := range 3 {
		client, err := NewTunnelClient(TunnelConfig{
			RelayBaseURL:      srv.URL,
			HostID:            hostID,
			IngressSecret:     secret,
			InitialBackoff:    10 * time.Millisecond,
			MaxBackoff:        30 * time.Millisecond,
			PingInterval:      15 * time.Millisecond,
			RouteSyncInterval: 20 * time.Millisecond,
			Logger:            slog.New(slog.NewTextHandler(io.Discard, nil)),
			Routes: func(context.Context) ([]TunnelRoute, error) {
				n := routeCounter.Add(1)
				return []TunnelRoute{{
					RouteID:       fmt.Sprintf("ecrt_race_route_%04d", n%3),
					Provider:      ProviderSlack,
					SigningSecret: "slack_race_" + "0123456789abcdef",
				}}, nil
			},
			Ingest: func(context.Context, TunnelEnvelope) (InboundOutcome, error) {
				return InboundOutcome{Status: "routed"}, nil
			},
		})
		if err != nil {
			t.Fatalf("cycle %d NewTunnelClient: %v", cycle, err)
		}

		ctx, cancel := context.WithCancel(context.Background())
		runDone := make(chan struct{})
		go func() {
			defer close(runDone)
			client.Run(ctx)
		}()

		var triggerWG sync.WaitGroup
		for range 8 {
			triggerWG.Add(1)
			go func() {
				defer triggerWG.Done()
				for range 25 {
					client.TriggerRouteSync()
					time.Sleep(time.Millisecond)
				}
			}()
		}
		time.Sleep(25 * time.Millisecond)
		cancel()
		triggerWG.Wait()
		select {
		case <-runDone:
		case <-time.After(3 * time.Second):
			t.Fatalf("cycle %d: TunnelClient.Run did not stop promptly", cycle)
		}
	}

	srv.CloseClientConnections()
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if runtime.NumGoroutine() <= beforeGoroutines+3 {
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatalf("goroutine count did not settle after race cycles: before=%d after=%d", beforeGoroutines, runtime.NumGoroutine())
}

func TestTunnelClientImmediateEmptyPollIsPaced(t *testing.T) {
	t.Parallel()
	secret := bytes.Repeat([]byte{0xaf}, 32)
	var polls atomic.Int32
	firstPoll := make(chan struct{})
	var firstPollOnce sync.Once
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case strings.HasSuffix(r.URL.Path, "/ws"):
			http.Error(w, "ws disabled", http.StatusUpgradeRequired)
		case strings.HasSuffix(r.URL.Path, "/poll"):
			polls.Add(1)
			firstPollOnce.Do(func() { close(firstPoll) })
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"envelopes":[]}`))
		default:
			w.WriteHeader(http.StatusOK)
		}
	}))
	defer srv.Close()

	client, err := NewTunnelClient(TunnelConfig{
		RelayBaseURL:      srv.URL,
		HostID:            "thost_pace_01",
		IngressSecret:     secret,
		PollWait:          500 * time.Millisecond,
		InitialBackoff:    40 * time.Millisecond,
		MaxBackoff:        80 * time.Millisecond,
		WSPromoteInterval: 5 * time.Second,
		Logger:            slog.New(slog.NewTextHandler(io.Discard, nil)),
		Ingest:            func(context.Context, TunnelEnvelope) (InboundOutcome, error) { return InboundOutcome{}, nil },
	})
	if err != nil {
		t.Fatalf("NewTunnelClient: %v", err)
	}

	ctx, cancel := context.WithCancel(context.Background())
	runDone := make(chan struct{})
	go func() {
		defer close(runDone)
		client.Run(ctx)
	}()

	select {
	case <-firstPoll:
	case <-time.After(3 * time.Second):
		cancel()
		<-runDone
		t.Fatal("timed out waiting for first HTTP /poll fallback request")
	}

	time.Sleep(160 * time.Millisecond)
	cancel()
	<-runDone

	if count := polls.Load(); count == 0 || count > 15 {
		t.Fatalf("immediate empty /poll was not bounded/paced: got %d requests in 160ms pacing window", count)
	}
}

func TestTunnelClientKeepalivePingsContinueDuringSlowRouteSync(t *testing.T) {
	secret := bytes.Repeat([]byte{0xbc}, 32)
	hostID := "thost_slow_sync_01"
	expectedToken := DeriveHostToken(secret, hostID)
	upgrader := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}

	var wsConnects atomic.Int32
	var routePostCount atomic.Int32
	var routeSyncBlocked atomic.Bool
	var pingsWhileBlocked atomic.Int32

	wsConnected := make(chan struct{})
	var wsConnectedOnce sync.Once
	sync2Started := make(chan struct{})
	var sync2StartedOnce sync.Once
	releaseSync2 := make(chan struct{})
	sync2Finished := make(chan struct{})
	var sync2FinishedOnce sync.Once
	sync3Started := make(chan struct{})
	var sync3StartedOnce sync.Once
	testDone := make(chan struct{})

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer "+expectedToken {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		switch {
		case strings.HasSuffix(r.URL.Path, "/routes") && r.Method == http.MethodPost:
			_, _ = io.Copy(io.Discard, r.Body)
			switch routePostCount.Add(1) {
			case 1:
				w.WriteHeader(http.StatusOK)
				_, _ = w.Write([]byte(`{"registered":1}`))
			case 2:
				routeSyncBlocked.Store(true)
				sync2StartedOnce.Do(func() { close(sync2Started) })
				select {
				case <-releaseSync2:
				case <-r.Context().Done():
				case <-testDone:
				}
				routeSyncBlocked.Store(false)
				sync2FinishedOnce.Do(func() { close(sync2Finished) })
				if r.Context().Err() == nil {
					w.WriteHeader(http.StatusOK)
					_, _ = w.Write([]byte(`{"registered":1}`))
				}
			default:
				sync3StartedOnce.Do(func() { close(sync3Started) })
				select {
				case <-r.Context().Done():
				case <-testDone:
				}
			}
		case strings.Contains(r.URL.Path, "/routes/") && r.Method == http.MethodDelete:
			w.WriteHeader(http.StatusOK)
		case strings.HasSuffix(r.URL.Path, "/ws"):
			wsConnects.Add(1)
			conn, err := upgrader.Upgrade(w, r, nil)
			if err != nil {
				return
			}
			defer conn.Close()
			conn.SetPingHandler(func(appData string) error {
				if routeSyncBlocked.Load() {
					pingsWhileBlocked.Add(1)
				}
				return conn.WriteControl(websocket.PongMessage, []byte(appData), time.Now().Add(time.Second))
			})
			wsConnectedOnce.Do(func() { close(wsConnected) })
			for {
				if _, _, err := conn.ReadMessage(); err != nil {
					return
				}
			}
		}
	}))
	defer srv.Close()
	defer close(testDone)

	var routeVersion atomic.Int32
	beforeGoroutines := runtime.NumGoroutine()
	client, err := NewTunnelClient(TunnelConfig{
		RelayBaseURL:      srv.URL,
		HostID:            hostID,
		IngressSecret:     secret,
		InitialBackoff:    15 * time.Millisecond,
		MaxBackoff:        50 * time.Millisecond,
		PingInterval:      20 * time.Millisecond,
		ReadTimeout:       500 * time.Millisecond,
		RouteSyncInterval: 10 * time.Second,
		Logger:            slog.New(slog.NewTextHandler(io.Discard, nil)),
		Routes: func(context.Context) ([]TunnelRoute, error) {
			v := routeVersion.Add(1)
			return []TunnelRoute{{
				RouteID:       fmt.Sprintf("ecrt_slow_sync_%04d", v),
				Provider:      ProviderSlack,
				SigningSecret: "slack_slow_" + "0123456789abcdef",
			}}, nil
		},
		Ingest: func(context.Context, TunnelEnvelope) (InboundOutcome, error) {
			return InboundOutcome{Status: "routed"}, nil
		},
	})
	if err != nil {
		t.Fatalf("NewTunnelClient: %v", err)
	}

	ctx, cancel := context.WithCancel(context.Background())
	runDone := make(chan struct{})
	go func() {
		defer close(runDone)
		client.Run(ctx)
	}()

	select {
	case <-wsConnected:
	case <-time.After(3 * time.Second):
		cancel()
		t.Fatal("timed out waiting for WS tunnel connection")
	}

	// Trigger a slow route sync and verify keepalive pings keep firing on schedule
	// while the HTTP /routes call blocks.
	client.TriggerRouteSync()
	select {
	case <-sync2Started:
	case <-time.After(3 * time.Second):
		close(releaseSync2)
		cancel()
		t.Fatal("timed out waiting for slow route sync to start")
	}

	pingDeadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(pingDeadline) && pingsWhileBlocked.Load() < 4 {
		time.Sleep(10 * time.Millisecond)
	}
	if got := pingsWhileBlocked.Load(); got < 4 {
		close(releaseSync2)
		cancel()
		t.Fatalf("expected >= 4 keepalive pings while route sync blocked, got %d", got)
	}
	if connects := wsConnects.Load(); connects != 1 {
		close(releaseSync2)
		cancel()
		t.Fatalf("expected tunnel to stay connected during slow route sync, wsConnects=%d", connects)
	}

	close(releaseSync2)
	select {
	case <-sync2Finished:
	case <-time.After(2 * time.Second):
		cancel()
		t.Fatal("slow route sync did not finish after release")
	}

	// Trigger another blocked route sync and cancel while it is in flight to verify
	// prompt session cancellation and clean goroutine join without leaks.
	client.TriggerRouteSync()
	select {
	case <-sync3Started:
	case <-time.After(3 * time.Second):
		cancel()
		t.Fatal("timed out waiting for second blocked route sync to start")
	}

	cancel()
	select {
	case <-runDone:
	case <-time.After(2 * time.Second):
		t.Fatal("TunnelClient.Run did not exit promptly while route sync was blocked")
	}

	srv.CloseClientConnections()
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if runtime.NumGoroutine() <= beforeGoroutines+3 {
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatalf("goroutine count did not settle after slow route sync test: before=%d after=%d", beforeGoroutines, runtime.NumGoroutine())
}

func TestTunnelClientShouldProcessEnvelopeGuards(t *testing.T) {
	t.Parallel()
	secret := bytes.Repeat([]byte{0x55}, 32)
	client, err := NewTunnelClient(TunnelConfig{
		RelayBaseURL:  "https://relay.example.com",
		HostID:        "thost_guard_01",
		IngressSecret: secret,
		Logger:        slog.New(slog.NewTextHandler(io.Discard, nil)),
		Ingest:        func(context.Context, TunnelEnvelope) (InboundOutcome, error) { return InboundOutcome{}, nil },
	})
	if err != nil {
		t.Fatalf("NewTunnelClient: %v", err)
	}

	valid := TunnelEnvelope{
		EnvelopeID: "env_1",
		HostID:     "thost_guard_01",
		Payload:    []byte(`{"ok":true}`),
		ExpiresAt:  time.Now().Add(time.Minute),
	}
	if !client.shouldProcessEnvelope(valid) {
		t.Fatal("expected valid envelope to be accepted")
	}

	cases := []struct {
		name string
		env  TunnelEnvelope
	}{
		{"empty envelope id", TunnelEnvelope{HostID: "thost_guard_01", Payload: []byte(`{}`)}},
		{"mismatched host id", TunnelEnvelope{EnvelopeID: "env_2", HostID: "thost_other_99", Payload: []byte(`{}`)}},
		{"expired envelope", TunnelEnvelope{EnvelopeID: "env_3", HostID: "thost_guard_01", Payload: []byte(`{}`), ExpiresAt: time.Now().Add(-time.Second)}},
		{"oversized payload", TunnelEnvelope{EnvelopeID: "env_4", HostID: "thost_guard_01", Payload: bytes.Repeat([]byte("A"), MaxInboundBodyBytes+1)}},
	}
	for _, tc := range cases {
		if client.shouldProcessEnvelope(tc.env) {
			t.Errorf("%s: expected shouldProcessEnvelope=false", tc.name)
		}
	}
}
