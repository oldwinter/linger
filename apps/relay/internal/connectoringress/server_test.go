package connectoringress

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

type fakeClock struct {
	mu  sync.Mutex
	now time.Time
}

func (c *fakeClock) Now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.now
}

func (c *fakeClock) Advance(d time.Duration) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.now = c.now.Add(d)
}

func newTestServer(t *testing.T, opts Options) (*Service, *httptest.Server, []byte) {
	t.Helper()
	key := []byte("test_connector_ingress_key_32byt")
	if opts.HostAuthKey == nil {
		opts.HostAuthKey = key
	}
	svc, err := New(opts)
	if err != nil {
		t.Fatalf("New failed: %v", err)
	}
	mux := http.NewServeMux()
	svc.Register(mux)
	ts := httptest.NewServer(mux)
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		_ = svc.Shutdown(ctx)
		ts.Close()
	})
	return svc, ts, opts.HostAuthKey
}

func registerRouteHTTP(t *testing.T, baseURL, hostID, token string, routes []RouteRegistration) *http.Response {
	t.Helper()
	body, _ := json.Marshal(map[string]any{"routes": routes})
	req, err := http.NewRequest(http.MethodPost, baseURL+"/v1/connectors/hosts/"+hostID+"/routes", bytes.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Content-Type", "application/json")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	return resp
}

func TestSlackChallengeAndVerifiedIngressPollAck(t *testing.T) {
	t.Parallel()
	clock := &fakeClock{now: time.Unix(1_750_000_000, 0).UTC()}
	svc, ts, key := newTestServer(t, Options{
		Now:           clock.Now,
		DeliveryLease: 500 * time.Millisecond,
	})

	hostID := "host_local_01"
	routeID := "ecrt_slack_00000001"
	slackSecret := "slack_sec_" + "0123456789abcdef"
	token := DeriveHostToken(key, hostID)

	resp := registerRouteHTTP(t, ts.URL, hostID, token, []RouteRegistration{{
		RouteID:       routeID,
		Provider:      ProviderSlack,
		SigningSecret: slackSecret,
	}})
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 registering route, got %d", resp.StatusCode)
	}

	// 1. Unverified Slack URL challenge MUST be rejected (401).
	challengeBody := []byte(`{"type":"url_verification","challenge":"challenge_abc_123"}`)
	badReq, _ := http.NewRequest(http.MethodPost, ts.URL+"/v1/connectors/ingress/slack/"+routeID, bytes.NewReader(challengeBody))
	badReq.Header.Set("X-Slack-Request-Timestamp", "1750000000")
	badReq.Header.Set("X-Slack-Signature", "v0=deadbeef")
	badResp, err := http.DefaultClient.Do(badReq)
	if err != nil {
		t.Fatal(err)
	}
	_ = badResp.Body.Close()
	if badResp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 for unverified challenge, got %d", badResp.StatusCode)
	}

	// 2. Signed Slack URL verification challenge returns 200 {"challenge": ...} without enqueueing.
	chReq, _ := http.NewRequest(http.MethodPost, ts.URL+"/v1/connectors/ingress/slack/"+routeID, bytes.NewReader(challengeBody))
	chReq.Header = signSlack(slackSecret, clock.Now().Unix(), challengeBody)
	chResp, err := http.DefaultClient.Do(chReq)
	if err != nil {
		t.Fatal(err)
	}
	var chOut map[string]string
	_ = json.NewDecoder(chResp.Body).Decode(&chOut)
	_ = chResp.Body.Close()
	if chResp.StatusCode != http.StatusOK || chOut["challenge"] != "challenge_abc_123" {
		t.Fatalf("unexpected challenge response: status=%d body=%+v", chResp.StatusCode, chOut)
	}
	if stats := svc.QueueStats(hostID); stats.Count != 0 {
		t.Fatalf("url_verification should not enqueue envelope, got count=%d", stats.Count)
	}

	// 3. Verified Slack app_mention callback is buffered offline.
	eventBody := []byte(`{"type":"event_callback","event_id":"Ev999","team_id":"T123","event":{"type":"app_mention","user":"U456","channel":"C789","ts":"1750000000.000100","text":"<@UBOT> check status"}}`)
	evReq, _ := http.NewRequest(http.MethodPost, ts.URL+"/v1/connectors/ingress/slack/"+routeID, bytes.NewReader(eventBody))
	evReq.Header = signSlack(slackSecret, clock.Now().Unix(), eventBody)
	evResp, err := http.DefaultClient.Do(evReq)
	if err != nil {
		t.Fatal(err)
	}
	_ = evResp.Body.Close()
	if evResp.StatusCode != http.StatusAccepted {
		t.Fatalf("expected 202 accepted, got %d", evResp.StatusCode)
	}

	// Duplicate event_id is deduplicated cleanly.
	dupReq, _ := http.NewRequest(http.MethodPost, ts.URL+"/v1/connectors/ingress/slack/"+routeID, bytes.NewReader(eventBody))
	dupReq.Header = signSlack(slackSecret, clock.Now().Unix(), eventBody)
	dupResp, err := http.DefaultClient.Do(dupReq)
	if err != nil {
		t.Fatal(err)
	}
	var dupOut map[string]any
	_ = json.NewDecoder(dupResp.Body).Decode(&dupOut)
	_ = dupResp.Body.Close()
	if dupResp.StatusCode != http.StatusAccepted || dupOut["duplicate"] != true {
		t.Fatalf("expected duplicate=true, got %+v", dupOut)
	}
	if stats := svc.QueueStats(hostID); stats.Count != 1 {
		t.Fatalf("expected 1 queued envelope after dedupe, got %d", stats.Count)
	}

	// 4. Poll leases envelope; second immediate poll returns empty until lease expires.
	poll := func() []Envelope {
		req, _ := http.NewRequest(http.MethodGet, ts.URL+"/v1/connectors/hosts/"+hostID+"/poll?wait_ms=0&limit=10", nil)
		req.Header.Set("Authorization", "Bearer "+token)
		r, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer r.Body.Close()
		if r.StatusCode != http.StatusOK {
			t.Fatalf("expected 200 from poll, got %d", r.StatusCode)
		}
		var out struct {
			Envelopes []Envelope `json:"envelopes"`
		}
		if err := json.NewDecoder(r.Body).Decode(&out); err != nil {
			t.Fatal(err)
		}
		return out.Envelopes
	}

	got := poll()
	if len(got) != 1 || got[0].Provider != ProviderSlack || got[0].EventType != "app_mention" {
		t.Fatalf("unexpected polled envelopes: %+v", got)
	}
	if again := poll(); len(again) != 0 {
		t.Fatalf("expected 0 leased envelopes before lease expiry, got %d", len(again))
	}

	// Advance past lease without ACK -> redelivered.
	clock.Advance(600 * time.Millisecond)
	redelivered := poll()
	if len(redelivered) != 1 || redelivered[0].EnvelopeID != got[0].EnvelopeID {
		t.Fatalf("expected redelivery of unacked envelope, got %+v", redelivered)
	}

	// 5. ACK removes envelope permanently.
	ackBody, _ := json.Marshal(map[string]any{"envelope_ids": []string{got[0].EnvelopeID}})
	ackReq, _ := http.NewRequest(http.MethodPost, ts.URL+"/v1/connectors/hosts/"+hostID+"/ack", bytes.NewReader(ackBody))
	ackReq.Header.Set("Authorization", "Bearer "+token)
	ackResp, err := http.DefaultClient.Do(ackReq)
	if err != nil {
		t.Fatal(err)
	}
	_ = ackResp.Body.Close()
	if ackResp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 from ack, got %d", ackResp.StatusCode)
	}
	if stats := svc.QueueStats(hostID); stats.Count != 0 {
		t.Fatalf("expected empty queue after ack, got %d", stats.Count)
	}
}

func TestOfflineQueue24HourRetentionAndBodyCaps(t *testing.T) {
	t.Parallel()
	clock := &fakeClock{now: time.Unix(1_750_000_000, 0).UTC()}
	svc, ts, key := newTestServer(t, Options{
		Now:              clock.Now,
		MaxQueuedPerHost: 2,
	})

	hostID := "host_offline_01"
	routeID := "ecrt_github_00000001"
	ghSecret := "gh_secret_" + "0123456789abcdef"
	token := DeriveHostToken(key, hostID)

	resp := registerRouteHTTP(t, ts.URL, hostID, token, []RouteRegistration{{
		RouteID:       routeID,
		Provider:      ProviderGitHub,
		SigningSecret: ghSecret,
	}})
	_ = resp.Body.Close()

	// Oversized payload (> 1 MiB) rejected with 413 before signature validation.
	oversized := bytes.Repeat([]byte("a"), MaxIngressBodyBytes+16)
	bigReq, _ := http.NewRequest(http.MethodPost, ts.URL+"/v1/connectors/ingress/github/"+routeID, bytes.NewReader(oversized))
	bigReq.Header = signGitHub(ghSecret, oversized)
	bigResp, err := http.DefaultClient.Do(bigReq)
	if err != nil {
		t.Fatal(err)
	}
	_ = bigResp.Body.Close()
	if bigResp.StatusCode != http.StatusRequestEntityTooLarge {
		t.Fatalf("expected 413 for oversized payload, got %d", bigResp.StatusCode)
	}

	sendGH := func(deliveryID string) int {
		payload := []byte(fmt.Sprintf(`{"action":"created","comment":{"id":%q,"body":"@bot help"}}`, deliveryID))
		req, _ := http.NewRequest(http.MethodPost, ts.URL+"/v1/connectors/ingress/github/"+routeID, bytes.NewReader(payload))
		req.Header = signGitHub(ghSecret, payload)
		req.Header.Set("X-GitHub-Event", "issue_comment")
		req.Header.Set("X-GitHub-Delivery", deliveryID)
		r, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		_ = r.Body.Close()
		return r.StatusCode
	}

	if code := sendGH("del-1"); code != http.StatusAccepted {
		t.Fatalf("expected 202 for del-1, got %d", code)
	}
	if code := sendGH("del-2"); code != http.StatusAccepted {
		t.Fatalf("expected 202 for del-2, got %d", code)
	}
	// Third hits bounded queue cap (MaxQueuedPerHost=2).
	if code := sendGH("del-3"); code != http.StatusServiceUnavailable {
		t.Fatalf("expected 503 when queue is full, got %d", code)
	}

	// After 24h+1m, expired offline envelopes are evicted and new ones succeed.
	clock.Advance(24*time.Hour + time.Minute)
	if stats := svc.QueueStats(hostID); stats.Count != 0 {
		t.Fatalf("expected expired envelopes to be purged after 24h, got %d", stats.Count)
	}
	if code := sendGH("del-4"); code != http.StatusAccepted {
		t.Fatalf("expected 202 after 24h eviction, got %d", code)
	}
}

func TestOutboundWebSocketDeliveryAndHostIsolation(t *testing.T) {
	t.Parallel()
	clock := &fakeClock{now: time.Unix(1_750_000_000, 0).UTC()}
	svc, ts, key := newTestServer(t, Options{
		Now:           clock.Now,
		DeliveryLease: 5 * time.Second,
	})

	hostA := "host_ws_alpha"
	hostB := "host_ws_beta"
	tokA := DeriveHostToken(key, hostA)
	tokB := DeriveHostToken(key, hostB)
	routeID := "ecrt_linear_00000001"
	linSecret := "linear_sec_" + "0123456789abcdef"

	// Connect outbound WebSocket for hostA.
	wsURL := "ws" + strings.TrimPrefix(ts.URL, "http") + "/v1/connectors/hosts/" + hostA + "/ws"
	conn, _, err := websocket.DefaultDialer.Dial(wsURL, http.Header{
		"Authorization": []string{"Bearer " + tokA},
	})
	if err != nil {
		t.Fatalf("WS dial failed: %v", err)
	}
	defer conn.Close()

	// Register route over WS tunnel.
	if err := conn.WriteJSON(map[string]any{
		"type": "register_routes",
		"routes": []RouteRegistration{{
			RouteID:       routeID,
			Provider:      ProviderLinear,
			SigningSecret: linSecret,
		}},
	}); err != nil {
		t.Fatal(err)
	}
	var regReply map[string]any
	if err := conn.ReadJSON(&regReply); err != nil {
		t.Fatal(err)
	}
	if regReply["type"] != "routes_registered" {
		t.Fatalf("unexpected WS registration reply: %+v", regReply)
	}

	// Host B cannot steal host A's route.
	conflictResp := registerRouteHTTP(t, ts.URL, hostB, tokB, []RouteRegistration{{
		RouteID:       routeID,
		Provider:      ProviderLinear,
		SigningSecret: linSecret,
	}})
	_ = conflictResp.Body.Close()
	if conflictResp.StatusCode != http.StatusConflict {
		t.Fatalf("expected 409 conflict when another host tries to claim route, got %d", conflictResp.StatusCode)
	}

	// Send signed Linear webhook -> delivered live over outbound WS!
	linBody := []byte(`{"type":"Comment","action":"create","webhookTimestamp":1750000000000,"data":{"issueId":"ENG-42","body":"@bot triage"}}`)
	req, _ := http.NewRequest(http.MethodPost, ts.URL+"/v1/connectors/ingress/linear/"+routeID, bytes.NewReader(linBody))
	req.Header = signLinear(linSecret, linBody)
	req.Header.Set("Linear-Delivery", "lin-del-01")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusAccepted {
		t.Fatalf("expected 202 accepted, got %d", resp.StatusCode)
	}

	_ = conn.SetReadDeadline(time.Now().Add(3 * time.Second))
	var frame struct {
		Type     string   `json:"type"`
		Envelope Envelope `json:"envelope"`
	}
	if err := conn.ReadJSON(&frame); err != nil {
		t.Fatalf("failed reading pushed WS envelope: %v", err)
	}
	if frame.Type != "envelope" || frame.Envelope.Provider != ProviderLinear || frame.Envelope.DeliveryID != "lin-del-01" {
		t.Fatalf("unexpected WS envelope frame: %+v", frame)
	}

	// Send ACK over WS and confirm queue empties.
	if err := conn.WriteJSON(map[string]any{
		"type":         "ack",
		"envelope_ids": []string{frame.Envelope.EnvelopeID},
	}); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if svc.QueueStats(hostA).Count == 0 {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatalf("expected hostA queue to drain after WS ack, remaining=%d", svc.QueueStats(hostA).Count)
}

func TestSignedPayloadDeduplicationBlocksUnsignedDeliveryHeaderSpoofing(t *testing.T) {
	t.Parallel()
	clock := &fakeClock{now: time.Unix(1_750_000_000, 0).UTC()}
	svc, ts, key := newTestServer(t, Options{
		Now:              clock.Now,
		MaxQueuedPerHost: 2,
		IngressPerMinute: 1000,
	})

	hostID := "host_dedupe_01"
	ghRoute := "ecrt_github_dedupe01"
	linRoute := "ecrt_linear_dedupe01"
	ghSecret := "gh_dedupe_sec_0123456789"
	linSecret := "lin_dedupe_sec_0123456789"
	token := DeriveHostToken(key, hostID)

	resp := registerRouteHTTP(t, ts.URL, hostID, token, []RouteRegistration{
		{RouteID: ghRoute, Provider: ProviderGitHub, SigningSecret: ghSecret},
		{RouteID: linRoute, Provider: ProviderLinear, SigningSecret: linSecret},
	})
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 registering routes, got %d", resp.StatusCode)
	}

	// Replaying the same signed GitHub payload with forged/omitted X-GitHub-Delivery
	// must hit the same dedupe key and never exhaust the offline queue.
	ghPayload := []byte(`{"action":"created","comment":{"id":9001,"body":"@bot triage"}}`)
	for i, deliveryID := range []string{"gh-del-1", "gh-del-forged-2", "gh-del-forged-3", "", "gh-del-forged-5"} {
		req, _ := http.NewRequest(http.MethodPost, ts.URL+"/v1/connectors/ingress/github/"+ghRoute, bytes.NewReader(ghPayload))
		req.Header = signGitHub(ghSecret, ghPayload)
		req.Header.Set("X-GitHub-Event", "issue_comment")
		if deliveryID != "" {
			req.Header.Set("X-GitHub-Delivery", deliveryID)
		}
		r, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("github request %d: %v", i, err)
		}
		var out map[string]any
		_ = json.NewDecoder(r.Body).Decode(&out)
		_ = r.Body.Close()
		if r.StatusCode != http.StatusAccepted {
			t.Fatalf("github request %d status=%d, want 202 (body=%+v)", i, r.StatusCode, out)
		}
		wantDup := i > 0
		if out["duplicate"] != wantDup {
			t.Fatalf("github request %d duplicate=%v, want %v", i, out["duplicate"], wantDup)
		}
	}
	if stats := svc.QueueStats(hostID); stats.Count != 1 {
		t.Fatalf("expected 1 queued envelope after GitHub header-spoofed replays, got %d", stats.Count)
	}

	// Replaying the same signed Linear payload with forged/omitted Linear-Delivery
	// must also hit the same dedupe key and never exhaust the offline queue.
	linPayload := []byte(fmt.Sprintf(`{"type":"Comment","action":"create","webhookTimestamp":%d,"data":{"id":"c-1"}}`, clock.Now().UnixMilli()))
	for i, deliveryID := range []string{"lin-del-1", "lin-del-forged-2", "", "lin-del-forged-4"} {
		req, _ := http.NewRequest(http.MethodPost, ts.URL+"/v1/connectors/ingress/linear/"+linRoute, bytes.NewReader(linPayload))
		req.Header = signLinear(linSecret, linPayload)
		if deliveryID != "" {
			req.Header.Set("Linear-Delivery", deliveryID)
		}
		r, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("linear request %d: %v", i, err)
		}
		var out map[string]any
		_ = json.NewDecoder(r.Body).Decode(&out)
		_ = r.Body.Close()
		if r.StatusCode != http.StatusAccepted {
			t.Fatalf("linear request %d status=%d, want 202 (body=%+v)", i, r.StatusCode, out)
		}
		wantDup := i > 0
		if out["duplicate"] != wantDup {
			t.Fatalf("linear request %d duplicate=%v, want %v", i, out["duplicate"], wantDup)
		}
	}
	if stats := svc.QueueStats(hostID); stats.Count != 2 {
		t.Fatalf("expected 2 queued envelopes (1 GH + 1 Linear), got %d", stats.Count)
	}

	// Malformed Linear webhookTimestamp fails closed with 401 at HTTP ingress.
	badLinear := []byte(`{"type":"Comment","action":"create","webhookTimestamp":null}`)
	badReq, _ := http.NewRequest(http.MethodPost, ts.URL+"/v1/connectors/ingress/linear/"+linRoute, bytes.NewReader(badLinear))
	badReq.Header = signLinear(linSecret, badLinear)
	badResp, err := http.DefaultClient.Do(badReq)
	if err != nil {
		t.Fatal(err)
	}
	_ = badResp.Body.Close()
	if badResp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 for null Linear webhookTimestamp, got %d", badResp.StatusCode)
	}
}
