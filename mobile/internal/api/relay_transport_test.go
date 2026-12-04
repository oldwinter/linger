package api

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
	"time"

	"github.com/flynn/noise"
	"github.com/gorilla/websocket"

	"github.com/oldwinter/linger/mobile/internal/relaytransport"
)

func startInlineNoiseServer(t *testing.T, hostKey relaytransport.KeyPair, handler http.Handler) *httptest.Server {
	t.Helper()
	upgrader := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
	mux := http.NewServeMux()
	mux.HandleFunc("/v1/connect/"+relaytransport.HostIDOf(hostKey.Public), func(w http.ResponseWriter, r *http.Request) {
		conn, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		wire := relaytransport.NewWSWire(conn)
		defer wire.Close(relaytransport.CloseNormal, "")

		hs, err := noise.NewHandshakeState(noise.Config{
			CipherSuite:   relaytransport.CipherSuite,
			Pattern:       noise.HandshakeXK,
			Initiator:     false,
			Prologue:      relaytransport.Prologue(hostKey.Public),
			StaticKeypair: noise.DHKey{Private: hostKey.Private, Public: hostKey.Public},
		})
		if err != nil {
			return
		}
		first, err := wire.Read(r.Context())
		if err != nil {
			return
		}
		if _, _, _, err := hs.ReadMessage(nil, first); err != nil {
			return
		}
		second, _, _, err := hs.WriteMessage(nil, nil)
		if err != nil || wire.Write(r.Context(), second) != nil {
			return
		}
		third, err := wire.Read(r.Context())
		if err != nil {
			return
		}
		_, recvCipher, sendCipher, err := hs.ReadMessage(nil, third)
		if err != nil {
			return
		}
		welcomeBytes, _ := json.Marshal(relaytransport.WelcomePayload{
			Type:    "welcome",
			PhoneID: "phone_api_1",
			Name:    "API Test Host",
			LAN:     []string{},
			Relays:  []relaytransport.RelayEndpoint{},
		})
		welcomeCT, err := sendCipher.Encrypt(nil, nil, welcomeBytes)
		if err != nil || wire.Write(r.Context(), welcomeCT) != nil {
			return
		}

		var sendMu sync.Mutex
		emit := func(kind relaytransport.FrameType, stream uint32, payload []byte) {
			raw, err := relaytransport.EncodeFrame(kind, stream, payload)
			if err != nil {
				return
			}
			sendMu.Lock()
			defer sendMu.Unlock()
			ct, err := sendCipher.Encrypt(nil, nil, raw)
			if err == nil {
				_ = wire.Write(r.Context(), ct)
			}
		}

		reqHeads := map[uint32]relaytransport.RequestHead{}
		reqBodies := map[uint32][]byte{}
		for {
			ct, err := wire.Read(r.Context())
			if err != nil {
				return
			}
			plain, err := recvCipher.Decrypt(nil, nil, ct)
			if err != nil {
				return
			}
			f, err := relaytransport.DecodeFrame(plain)
			if err != nil {
				return
			}
			switch f.Kind {
			case relaytransport.FrameRequest:
				var head relaytransport.RequestHead
				_ = json.Unmarshal(f.Payload, &head)
				reqHeads[f.Stream] = head
			case relaytransport.FrameData:
				reqBodies[f.Stream] = append(reqBodies[f.Stream], f.Payload...)
			case relaytransport.FrameEnd:
				head := reqHeads[f.Stream]
				body := reqBodies[f.Stream]
				delete(reqHeads, f.Stream)
				delete(reqBodies, f.Stream)
				rec := httptest.NewRecorder()
				req := httptest.NewRequest(head.Method, "http://mobile.invalid"+head.Path, io.NopCloser(bytes.NewReader(body)))
				for k, vals := range head.Headers {
					for _, v := range vals {
						req.Header.Add(k, v)
					}
				}
				handler.ServeHTTP(rec, req)
				respRaw, _ := json.Marshal(relaytransport.ResponseHead{Status: rec.Code, Headers: rec.Header()})
				emit(relaytransport.FrameResponse, f.Stream, respRaw)
				if rec.Body.Len() > 0 {
					emit(relaytransport.FrameData, f.Stream, rec.Body.Bytes())
				}
				emit(relaytransport.FrameEnd, f.Stream, nil)
			}
		}
	})
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)
	return srv
}

func TestClientThreeTierFailoverToNoiseRelayAndPushEndpoints(t *testing.T) {
	hostKey, err := relaytransport.GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	phoneKey, err := relaytransport.GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}

	var putGrantCalled bool
	var putPrefsCalled bool
	mux := http.NewServeMux()
	mux.HandleFunc("GET /v0/tenants/t_1/inbox/needs-you", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"generated_at":"2026-12-04T00:00:00Z","counts":{"needs_you":2,"waiting":1,"snoozed":0},"decisions":[],"waiting_work_items":[],"herdr_terminals":[]}`))
	})
	mux.HandleFunc("PUT /v0/me/phone/push-grant", func(w http.ResponseWriter, _ *http.Request) {
		putGrantCalled = true
		w.WriteHeader(http.StatusNoContent)
	})
	mux.HandleFunc("PUT /v0/me/phone/push-preferences", func(w http.ResponseWriter, _ *http.Request) {
		putPrefsCalled = true
		w.WriteHeader(http.StatusNoContent)
	})
	relaySrv := startInlineNoiseServer(t, hostKey, mux)

	// LAN and Tailscale are unreachable loopback ports; Tier 3 Relay must take over.
	client, err := NewClient(ClientConfig{
		BaseURL:         "http://127.0.0.1:1",
		FallbackURL:     "http://127.0.0.1:2",
		RelayURL:        relaySrv.URL,
		HostPublicKey:   relaytransport.EncodeKey(hostKey.Public),
		PhonePrivateKey: phoneKey.Private,
		Mode:            AuthModeCompanion,
		Token:           "comp_" + "unused_over_noise",
		AllowPlainHTTP:  true,
		Timeout:         2 * time.Second,
	})
	if err != nil {
		t.Fatalf("NewClient: %v", err)
	}
	defer func() { _ = client.Close() }()

	res, err := client.ProbeAndSelectEndpoint(context.Background(), 200*time.Millisecond)
	if err != nil {
		t.Fatalf("ProbeAndSelectEndpoint 3-tier failover: %v", err)
	}
	if res.Target.Via != "relay" || client.ActiveVia() != "relay" || !client.IsRelayEncrypted() {
		t.Fatalf("expected relay failover, got target=%+v activeVia=%q encrypted=%v", res.Target, client.ActiveVia(), client.IsRelayEncrypted())
	}

	inbox, err := client.GetNeedsYouInbox(context.Background(), "t_1", false, 50)
	if err != nil || inbox.Counts.NeedsYou != 2 {
		t.Fatalf("GetNeedsYouInbox over relay: inbox=%+v err=%v", inbox, err)
	}
	if err := client.PutPhonePushGrant(context.Background(), "sealed_"+"grant_123", DefaultPushServiceURL); err != nil {
		t.Fatalf("PutPhonePushGrant over relay: %v", err)
	}
	if err := client.PutPhonePushPreferences(context.Background(), PushPreferences{Replies: true, Decisions: true}); err != nil {
		t.Fatalf("PutPhonePushPreferences over relay: %v", err)
	}
	if !putGrantCalled || !putPrefsCalled {
		t.Fatalf("expected push endpoints invoked: grant=%v prefs=%v", putGrantCalled, putPrefsCalled)
	}
}

func TestRequestPushGrantRoundTrip(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.URL.Path != "/v1/push/grants" {
			http.NotFound(w, r)
			return
		}
		var req map[string]string
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			http.Error(w, "bad json", http.StatusBadRequest)
			return
		}
		if req["host_id"] == "" || req["expo_token"] == "" || req["language"] != "zh-CN" {
			http.Error(w, "missing fields", http.StatusBadRequest)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"grant":"sealed_grant_ok","expires_at":"2026-12-31T00:00:00Z"}`))
	}))
	defer srv.Close()

	token := "ExpoPush" + "Token[synthetic_12345678]"
	got, err := RequestPushGrant(context.Background(), srv.Client(), srv.URL, token, "0123456789abcdef0123456789abcdef", "zh-CN")
	if err != nil {
		t.Fatalf("RequestPushGrant: %v", err)
	}
	if got.Grant != "sealed_grant_ok" {
		t.Fatalf("grant = %q, want sealed_grant_ok", got.Grant)
	}
}
