package mobilegateway

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/flynn/noise"
	"github.com/gorilla/websocket"
)

func TestDispatchSocketVoiceBridgeFailClosed(t *testing.T) {
	newBridgeServer := func(t *testing.T) (*httptest.Server, *atomic.Int32) {
		t.Helper()
		var dials atomic.Int32
		up := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			dials.Add(1)
			if r.Header.Get("Authorization") != "Bearer voice-secret-token" {
				http.Error(w, "unauthorized", http.StatusUnauthorized)
				return
			}
			conn, err := up.Upgrade(w, r, nil)
			if err != nil {
				return
			}
			defer conn.Close()
			for {
				kind, msg, err := conn.ReadMessage()
				if err != nil {
					return
				}
				if err := conn.WriteMessage(kind, append([]byte("echo:"), msg...)); err != nil {
					return
				}
			}
		}))
		t.Cleanup(srv.Close)
		return srv, &dials
	}

	makeGateway := func(t *testing.T, bridgeURL string, phones Phones, validator SessionValidator) *Gateway {
		t.Helper()
		secret := make([]byte, 32)
		if _, err := rand.Read(secret); err != nil {
			t.Fatal(err)
		}
		key, err := NewStaticKey(secret)
		if err != nil {
			t.Fatal(err)
		}
		return New(Config{
			Key:              key,
			ComputerName:     "Test Mac",
			VoiceBridgeURL:   bridgeURL,
			VoiceBridgeToken: "voice-secret-token",
			ValidateSession:  validator,
		}, http.NotFoundHandler(), phones, slog.New(slog.NewTextHandler(io.Discard, nil)))
	}

	for _, tc := range []struct {
		name       string
		err        error
		wantCode   string
		wantStatus int
	}{
		{"expired_session_rejected_zero_dials", ErrSessionExpired, "SESSION_EXPIRED", http.StatusUnauthorized},
		{"revoked_phone_rejected_zero_dials", ErrPhoneRevoked, "PHONE_REMOVED", http.StatusForbidden},
		{"db_error_fails_closed_zero_dials", errors.New("database unavailable"), "UNAUTHENTICATED", http.StatusUnauthorized},
	} {
		t.Run(tc.name, func(t *testing.T) {
			srv, dials := newBridgeServer(t)
			phones := &fakePhones{known: map[string]Phone{}, invites: map[string]bool{"inv": true}}
			g := makeGateway(t, "ws"+strings.TrimPrefix(srv.URL, "http"), phones, func(context.Context, Phone) (SessionStatus, error) {
				return SessionStatus{}, tc.err
			})
			phone, _ := startSession(t, g, helloPayload{Type: "pair", Invite: "inv"}, phoneKey(t))
			head, _ := json.Marshal(socketHead{Path: voiceBridgePath})
			phone.write(frameSocket, 1, head)

			f := phone.next()
			if f.stream != 1 || f.kind != frameReset {
				t.Fatalf("got frame kind=%d payload=%s, want frameReset", f.kind, f.payload)
			}
			var got socketResetPayload
			if err := json.Unmarshal(f.payload, &got); err != nil {
				t.Fatalf("decode reset: %v", err)
			}
			if got.Code != tc.wantCode || got.Status != tc.wantStatus {
				t.Fatalf("reset = %+v, want code=%s status=%d", got, tc.wantCode, tc.wantStatus)
			}
			if dials.Load() != 0 {
				t.Fatalf("upstream voice bridge dialed %d times on rejected session, want 0", dials.Load())
			}
		})
	}

	t.Run("valid_personal_phone_succeeds", func(t *testing.T) {
		srv, dials := newBridgeServer(t)
		phones := &fakePhones{known: map[string]Phone{}, invites: map[string]bool{"inv": true}}
		g := makeGateway(t, "ws"+strings.TrimPrefix(srv.URL, "http"), phones, func(context.Context, Phone) (SessionStatus, error) {
			return SessionStatus{
				AccountID: "acct_personal",
				SessionID: "sess_personal",
				ExpiresAt: time.Now().UTC().Add(90 * 24 * time.Hour),
			}, nil
		})
		phone, _ := startSession(t, g, helloPayload{Type: "pair", Invite: "inv"}, phoneKey(t))
		head, _ := json.Marshal(socketHead{Path: voiceBridgePath})
		phone.write(frameSocket, 1, head)
		if f := phone.next(); f.stream != 1 || f.kind != frameResponse {
			t.Fatalf("expected 101 frameResponse, got %+v", f)
		}
		phone.write(frameText, 1, []byte("ping"))
		for {
			f := phone.next()
			if f.kind == frameWindow && f.stream == 1 {
				continue
			}
			if f.stream != 1 || f.kind != frameText || string(f.payload) != "echo:ping" {
				t.Fatalf("unexpected voice bridge frame: %+v %q", f, f.payload)
			}
			break
		}
		if dials.Load() != 1 {
			t.Fatalf("upstream voice bridge dials = %d, want 1", dials.Load())
		}
	})

	t.Run("fallback_phones_resume_revoked_zero_dials", func(t *testing.T) {
		srv, dials := newBridgeServer(t)
		phones := &fakePhones{known: map[string]Phone{}, invites: map[string]bool{"inv": true}}
		g := makeGateway(t, "ws"+strings.TrimPrefix(srv.URL, "http"), phones, nil)
		key := phoneKey(t)
		phone, _ := startSession(t, g, helloPayload{Type: "pair", Invite: "inv"}, key)

		// Synchronize until g.serve has completed its post-track Resume check
		// and entered s.run() before deleting the phone from the store.
		phone.write(frameControl, controlStream, []byte(`{"type":"ping"}`))
		var pong controlMessage
		if pf := phone.next(); pf.stream != controlStream || pf.kind != frameControl || json.Unmarshal(pf.payload, &pong) != nil || pong.Type != "pong" {
			t.Fatalf("expected pong before removing phone, got %+v", pf)
		}

		// Remove phone from store after handshake without closing session.
		phones.mu.Lock()
		delete(phones.known, string(key.Public))
		phones.mu.Unlock()

		head, _ := json.Marshal(socketHead{Path: voiceBridgePath})
		phone.write(frameSocket, 1, head)
		f := phone.next()
		if f.stream != 1 || f.kind != frameReset {
			t.Fatalf("expected frameReset for removed phone, got %+v", f)
		}
		var got socketResetPayload
		if err := json.Unmarshal(f.payload, &got); err != nil {
			t.Fatalf("decode reset: %v", err)
		}
		if got.Code != "PHONE_REMOVED" || got.Status != http.StatusForbidden {
			t.Fatalf("reset = %+v, want PHONE_REMOVED/403", got)
		}
		if dials.Load() != 0 {
			t.Fatalf("upstream voice bridge dialed %d times on removed phone, want 0", dials.Load())
		}
	})
}

func TestLiveSessionClampTimerExpiryAndTunnelSevering(t *testing.T) {
	t.Run("revalidate_expired_severs_noise_tunnel_and_voice_immediately", func(t *testing.T) {
		f := tunnelTestGateway(t)
		bridgeEntered := make(chan struct{})
		bridgeClosed := make(chan struct{})
		up := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
		bridgeSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			conn, err := up.Upgrade(w, r, nil)
			if err != nil {
				return
			}
			close(bridgeEntered)
			defer func() {
				_ = conn.Close()
				close(bridgeClosed)
			}()
			for {
				if _, _, err := conn.ReadMessage(); err != nil {
					return
				}
			}
		}))
		t.Cleanup(bridgeSrv.Close)

		var expired atomic.Bool
		f.g.voiceBridgeURL = "ws" + strings.TrimPrefix(bridgeSrv.URL, "http")
		f.g.voiceBridgeToken = "voice-token"
		f.g.sessionValidator = func(context.Context, Phone) (SessionStatus, error) {
			if expired.Load() {
				return SessionStatus{}, ErrSessionExpired
			}
			return SessionStatus{
				AccountID: "acct_1",
				SessionID: "sess_1",
				ExpiresAt: time.Now().UTC().Add(720 * time.Hour),
			}, nil
		}

		p, done := f.phone(t, "phone_1", false)
		// Open an active intranet TCP tunnel AND an active voice-bridge socket.
		openTunnel(p, 1, testPeer)
		expectTunnelOpen(t, p, 1)
		tunnelEcho(t, p, "before-clamp")

		vHead, _ := json.Marshal(socketHead{Path: voiceBridgePath})
		p.write(frameSocket, 3, vHead)
		if rf := p.next(); rf.stream != 3 || rf.kind != frameResponse {
			t.Fatalf("expected 101 voice bridge open, got %+v", rf)
		}
		select {
		case <-bridgeEntered:
		case <-time.After(2 * time.Second):
			t.Fatal("voice bridge never connected")
		}

		// Policy tightens and expires the session immediately.
		expired.Store(true)
		f.g.RevalidateSessionToken(t.Context(), []byte("digest-1"))

		if f.g.Connected()["phone_1"] {
			t.Fatal("phone_1 still reported connected immediately after expired revalidation")
		}
		select {
		case <-done:
		case <-time.After(2 * time.Second):
			t.Fatal("live Noise session did not close on expired revalidation")
		}
		select {
		case <-bridgeClosed:
		case <-time.After(2 * time.Second):
			t.Fatal("active voice-bridge websocket did not close on expired revalidation")
		}
		echoDone := make(chan struct{})
		go func() {
			defer close(echoDone)
			f.echoed.Wait()
		}()
		select {
		case <-echoDone:
		case <-time.After(2 * time.Second):
			t.Fatal("active intranet TCP tunnel did not sever on expired revalidation")
		}
	})

	t.Run("revalidate_tightened_still_valid_pulls_timer_in_and_expires_promptly", func(t *testing.T) {
		f := tunnelTestGateway(t)
		var mu sync.Mutex
		currentExpiry := time.Now().UTC().Add(720 * time.Hour)
		f.g.sessionValidator = func(context.Context, Phone) (SessionStatus, error) {
			mu.Lock()
			exp := currentExpiry
			mu.Unlock()
			if !exp.After(time.Now().UTC()) {
				return SessionStatus{}, ErrSessionExpired
			}
			return SessionStatus{
				AccountID: "acct_1",
				SessionID: "sess_1",
				ExpiresAt: exp,
			}, nil
		}

		p, done := f.phone(t, "phone_1", false)
		openTunnel(p, 1, testPeer)
		expectTunnelOpen(t, p, 1)
		tunnelEcho(t, p, "pre-tighten")

		// Tighten still-valid session to 250ms from now.
		mu.Lock()
		currentExpiry = time.Now().UTC().Add(250 * time.Millisecond)
		mu.Unlock()
		f.g.RevalidateSessionToken(t.Context(), []byte("digest-1"))

		// Must stay connected and bridge traffic while still within clamped TTL.
		if !f.g.Connected()["phone_1"] {
			t.Fatal("still-valid clamped phone was disconnected early")
		}
		tunnelEcho(t, p, "during-tighten")

		// Must disconnect and sever active tunnel promptly once clamped deadline passes.
		select {
		case <-done:
		case <-time.After(3 * time.Second):
			t.Fatal("live Noise session did not expire at pulled-in clamped deadline")
		}
		echoDone := make(chan struct{})
		go func() {
			defer close(echoDone)
			f.echoed.Wait()
		}()
		select {
		case <-echoDone:
		case <-time.After(2 * time.Second):
			t.Fatal("active intranet TCP tunnel survived pulled-in session expiry")
		}
		if f.g.Connected()["phone_1"] {
			t.Fatal("phone_1 still connected after pulled-in expiry")
		}
	})

	t.Run("revalidate_account_sessions_keeps_fresh_sibling_alive", func(t *testing.T) {
		f := tunnelTestGateway(t)
		db := f.g.phones.(*fakePhones)

		expiredKey := phoneKey(t)
		freshKey := phoneKey(t)
		db.mu.Lock()
		db.known[string(expiredKey.Public)] = Phone{
			ID:               "phone_expired",
			SessionDigest:    []byte("digest-expired"),
			AccountID:        "acct_shared",
			SessionID:        "sess_expired",
			SessionExpiresAt: time.Now().UTC().Add(720 * time.Hour),
		}
		db.known[string(freshKey.Public)] = Phone{
			ID:               "phone_fresh",
			SessionDigest:    []byte("digest-fresh"),
			AccountID:        "acct_shared",
			SessionID:        "sess_fresh",
			SessionExpiresAt: time.Now().UTC().Add(720 * time.Hour),
		}
		db.mu.Unlock()

		var expireFirst atomic.Bool
		f.g.sessionValidator = func(_ context.Context, p Phone) (SessionStatus, error) {
			if p.ID == "phone_expired" && expireFirst.Load() {
				return SessionStatus{}, ErrSessionExpired
			}
			return SessionStatus{
				AccountID: "acct_shared",
				SessionID: p.SessionID,
				ExpiresAt: time.Now().UTC().Add(time.Hour),
			}, nil
		}

		dialCustom := func(key noise.DHKey) (*testPhone, <-chan struct{}) {
			server, client := newPipe()
			ctx, cancel := context.WithCancel(t.Context())
			done := make(chan struct{})
			go func() { defer close(done); f.g.serve(ctx, server, "lan") }()
			tp := dialPhone(t, client, f.g.PublicKey(), key, helloPayload{Type: "resume"})
			if tp.hello.Type != "welcome" {
				t.Fatalf("resume hello = %+v, want welcome", tp.hello)
			}
			// Wait for g.serve to track the session and enter s.run() before
			// revalidating account sessions.
			tp.write(frameControl, controlStream, []byte(`{"type":"ping"}`))
			var pong controlMessage
			if pf := tp.next(); pf.stream != controlStream || pf.kind != frameControl || json.Unmarshal(pf.payload, &pong) != nil || pong.Type != "pong" {
				t.Fatalf("expected pong after resume, got %+v", pf)
			}
			t.Cleanup(func() {
				cancel()
				<-done
			})
			return tp, done
		}

		_, expiredDone := dialCustom(expiredKey)
		_, freshDone := dialCustom(freshKey)

		expireFirst.Store(true)
		f.g.RevalidateAccountSessions(t.Context(), "acct_shared")

		select {
		case <-expiredDone:
		case <-time.After(2 * time.Second):
			t.Fatal("expired sibling session did not disconnect")
		}
		select {
		case <-freshDone:
			t.Fatal("fresh sibling session was unexpectedly disconnected")
		case <-time.After(150 * time.Millisecond):
		}
		connected := f.g.Connected()
		if connected["phone_expired"] || !connected["phone_fresh"] {
			t.Fatalf("Connected() = %v, want only phone_fresh", connected)
		}
	})

	t.Run("revalidate_phone_revoked_and_noise_disconnect_sever_active_tunnels", func(t *testing.T) {
		for _, mode := range []string{"phone_revoked", "noise_disconnect"} {
			t.Run(mode, func(t *testing.T) {
				f := tunnelTestGateway(t)
				var revoked atomic.Bool
				f.g.sessionValidator = func(context.Context, Phone) (SessionStatus, error) {
					if revoked.Load() {
						return SessionStatus{}, ErrPhoneRevoked
					}
					return SessionStatus{
						AccountID: "acct_1",
						SessionID: "sess_1",
						ExpiresAt: time.Now().UTC().Add(720 * time.Hour),
					}, nil
				}
				p, done := f.phone(t, "phone_1", false)
				openTunnel(p, 1, testPeer)
				expectTunnelOpen(t, p, 1)
				tunnelEcho(t, p, "before-sever")

				switch mode {
				case "phone_revoked":
					revoked.Store(true)
					f.g.RevalidateAccountSessions(t.Context(), "acct_1")
				case "noise_disconnect":
					p.wire.Close(closeNormal, "client_gone")
				}

				select {
				case <-done:
				case <-time.After(2 * time.Second):
					t.Fatalf("%s: session did not close", mode)
				}
				echoDone := make(chan struct{})
				go func() {
					defer close(echoDone)
					f.echoed.Wait()
				}()
				select {
				case <-echoDone:
				case <-time.After(2 * time.Second):
					t.Fatalf("%s: active intranet TCP tunnel survived disconnect", mode)
				}
				if f.g.Connected()["phone_1"] {
					t.Fatalf("%s: phone_1 still reported connected", mode)
				}
			})
		}
	})
}
