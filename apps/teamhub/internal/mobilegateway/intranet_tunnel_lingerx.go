// Inspired by yetone/alma (MIT License, Copyright (c) 2025-2026 yetone), baseline b2511c5411ecae7a0f8262b4f86868805a6c8c7c.

package mobilegateway

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/simplexai-labs/linger/secguard-go/airgap"
	"github.com/simplexai-labs/linger/secguard-go/networkactivity"
)

// TunnelControlPath is a local Desktop control operation, never a mobile API.
const TunnelControlPath = "/v0/local/intranet-tunnel"

type tunnelOriginKey struct{}

type tunnelReset struct {
	Code      string `json:"code"`
	Status    int    `json:"status"`
	CloseCode int    `json:"close_code"`
}

func isTunnelPath(path string) bool {
	name, _, _ := strings.Cut(path, "?")
	return name == tunnelPath
}

func (g *Gateway) rejectDirectTunnel(w http.ResponseWriter, r *http.Request) {
	code := "NOISE_REQUIRED"
	if len(r.Header.Values("Origin")) != 0 {
		code = "ORIGIN_FORBIDDEN"
	}
	g.activityLedger.RecordTunnel("", networkactivity.TunnelActivity{}, "blocked", code, 0, 0)
	http.Error(w, code, http.StatusForbidden)
}

func (s *session) rejectTunnelRequest(w *responseWriter, path string) {
	code := "NOISE_SOCKET_REQUIRED"
	if path == TunnelControlPath {
		code = "RELAY_PRIVATE_FROM_PHONE"
	}
	s.gateway.activityLedger.RecordTunnel("", networkactivity.TunnelActivity{DeviceID: s.currentPhone().ID}, "blocked", code, 0, 0)
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusForbidden)
	_ = json.NewEncoder(w).Encode(map[string]any{"error": map[string]string{"code": code, "message": "This operation is private to the host.", "request_id": ""}})
	w.end()
}

// Only a path is accepted. Origin, headers, credentials and caller-supplied
// identity fields cannot influence either authentication or the TCP stream.
func tunnelRequest(raw []byte, path string) (tunnelTarget, bool) {
	var fields map[string]json.RawMessage
	if len(raw) > 1024 || json.Unmarshal(raw, &fields) != nil || len(fields) != 1 || fields["path"] == nil {
		return tunnelTarget{}, false
	}
	_, query, ok := strings.Cut(path, "?")
	values, err := url.ParseQuery(query)
	if !ok || err != nil || len(values) != 1 || len(values["to"]) != 1 {
		return tunnelTarget{}, false
	}
	return parseTunnelTarget(values.Get("to"))
}

// A frameSocket opens one TCP stream. Await a 101/open frameResponse before
// exchanging binary frameData. A frameReset includes a stable code, HTTP
// status and close_code. A frameEnd closes both directions.
func (s *session) dispatchTunnel(st *stream, raw []byte, path string) {
	g := s.gateway
	m := g.tunnels
	phone := s.currentPhone()
	t, valid := tunnelRequest(raw, path)
	info := networkactivity.TunnelActivity{DeviceID: phone.ID, Host: t.host, Port: t.port}
	var owner string
	reject := func(code string) {
		if code == tunnelAirgap {
			airgap.RecordBlocked(g.activityLedger, networkactivity.Scope{Owner: owner, Tunnel: &info}, networkactivity.SourceRelay, "intranet_tunnel", t.host)
		} else {
			g.activityLedger.RecordTunnel(owner, info, "blocked", code, 0, 0)
		}
		reset := tunnelReset{Code: code, Status: http.StatusForbidden, CloseCode: 4503}
		switch code {
		case tunnelDialFailed:
			reset.Status = http.StatusBadGateway
			reset.CloseCode = 4502
		case "STREAM_LIMIT", "RATE_LIMITED":
			reset.Status = http.StatusTooManyRequests
			reset.CloseCode = 4429
		}
		s.emitResetAsync(st.id, reset)
	}
	if st.ctx.Value(tunnelOriginKey{}) == true || !valid {
		reject("INVALID_TUNNEL_REQUEST")
		return
	}
	if s.recv == nil || s.send == nil || len(s.phoneKey) != 32 || phone.ID == "" || phone.Pending ||
		len(phone.SessionDigest) == 0 || m == nil || m.owner == nil {
		reject("OWNER_REQUIRED")
		return
	}
	// Never expose policy state or allocate a device budget before authorization.
	check, finish := context.WithTimeout(st.ctx, 5*time.Second)
	owner = m.owner(check, phone)
	var sessionErr error
	var sessionStatus SessionStatus
	if owner != "" && check.Err() == nil && g.sessionValidator != nil {
		sessionStatus, sessionErr = g.sessionValidator(check, phone)
	}
	expired := check.Err() != nil
	finish()
	if owner == "" || sessionErr != nil || expired || !bytes.Equal(phone.SessionDigest, s.currentPhone().SessionDigest) {
		reject("OWNER_REQUIRED")
		return
	}
	if !sessionStatus.ExpiresAt.IsZero() && s.updateSessionMetadata(sessionStatus.AccountID, sessionStatus.SessionID, sessionStatus.ExpiresAt) {
		reject("OWNER_REQUIRED")
		return
	}
	lifetime := m.lifetime
	if rem := s.sessionRemaining(); rem > 0 && rem < lifetime {
		lifetime = rem
	}
	ctx, cancel := context.WithTimeout(st.ctx, lifetime)
	defer cancel()
	if code := m.admit(phone.ID, st, cancel); code != "" {
		reject(code)
		return
	}
	defer m.release(phone.ID, st)
	if !t.permitted(g.IntranetTunnel()) || !m.validTarget(t) {
		reject(tunnelDenied)
		return
	}
	conn, ip, reason := g.connectTunnel(ctx, t)
	info.IP = ip
	if reason != "" {
		reject(reason)
		return
	}
	if ctx.Err() != nil || g.IsAirGapped() {
		_ = conn.Close()
		if ctx.Err() != nil {
			reject("CANCELLED")
		} else {
			reject(tunnelAirgap)
		}
		return
	}
	if s.emitStreamJSON(ctx, st.id, frameResponse, struct {
		responseHead
		State string `json:"state"`
	}{responseHead{Status: http.StatusSwitchingProtocols, Headers: map[string][]string{}}, "open"}, streamBulk) != nil {
		_ = conn.Close()
		return
	}
	started := time.Now()
	info = g.activityLedger.RecordTunnel(owner, info, "active", "", 0, 0)
	sent, received := s.bridgeTunnel(ctx, st, conn)
	info.DurationMS = time.Since(started).Milliseconds()
	state := "complete"
	if ctx.Err() != nil {
		state = "cancelled"
	}
	g.activityLedger.RecordTunnel(owner, info, state, "", sent, received)
	if st.ctx.Err() == nil {
		end, done := context.WithTimeout(st.ctx, time.Second)
		defer done()
		if s.emitStream(end, st.id, frameEnd, nil, streamBulk) != nil {
			st.abort(context.Canceled)
		}
	}
}

// The existing wire caps each encrypted message at 70,000 bytes (below
// 4 MiB), disables compression and bounds the inbound window to 256 KiB.
func (s *session) bridgeTunnel(parent context.Context, st *stream, conn net.Conn) (int64, int64) {
	ctx, cancel := context.WithCancel(parent)
	defer cancel()
	idle := s.gateway.tunnels.idle
	timer := time.AfterFunc(idle, cancel)
	defer timer.Stop()
	var wg sync.WaitGroup
	var sent, received int64
	wg.Add(1)
	go func() {
		defer wg.Done()
		<-ctx.Done()
		st.stopInput(context.Canceled)
		_ = conn.Close()
	}()
	wg.Add(1)
	go func() {
		defer wg.Done()
		defer cancel()
		for {
			item, err := st.nextWithContext(ctx)
			if err != nil || item.kind != frameData || ctx.Err() != nil {
				return
			}
			for len(item.data) > 0 {
				part := item.data[:min(len(item.data), 32<<10)]
				n, err := conn.Write(part)
				sent += int64(n)
				if err != nil || n == 0 {
					return
				}
				item.data = item.data[n:]
				timer.Reset(idle)
			}
		}
	}()
	received = s.readTunnel(ctx, st, conn, timer, idle)
	cancel()
	wg.Wait()
	return sent, received
}

func (s *session) readTunnel(ctx context.Context, st *stream, conn io.Reader, timer *time.Timer, idle time.Duration) int64 {
	buf := make([]byte, 32<<10)
	var total int64
	for ctx.Err() == nil {
		n, err := conn.Read(buf)
		for data := buf[:n]; len(data) > 0; {
			size, windowErr := st.reserveSendWindow(ctx, len(data))
			if windowErr != nil || size <= 0 || s.emitStream(ctx, st.id, frameData, data[:size], streamBulk) != nil {
				return total
			}
			total += int64(size)
			data = data[size:]
			timer.Reset(idle)
		}
		if err != nil {
			break
		}
	}
	return total
}
