// Inspired by yetone/alma (MIT License, Copyright (c) 2025-2026 yetone), baseline b2511c5411ecae7a0f8262b4f86868805a6c8c7c.

package mobilegateway

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"net/url"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	"github.com/flynn/noise"
	"github.com/simplexai-labs/linger/secguard-go/airgap"
	"github.com/simplexai-labs/linger/secguard-go/networkactivity"
)

const testPeer = "192.168.1.20:8080"

type tunnelFixture struct {
	g                         *Gateway
	dials, lookups, connected atomic.Int32
	echoed                    sync.WaitGroup
}

func tunnelTestGateway(t *testing.T) *tunnelFixture {
	t.Helper()
	phones := &fakePhones{known: map[string]Phone{}, invites: map[string]bool{}}
	g := newTestGateway(t, http.NotFoundHandler(), phones)
	g.activityLedger = &networkactivity.Ledger{}
	f := &tunnelFixture{g: g}
	m := g.tunnels
	m.owner = func(_ context.Context, p Phone) string {
		if p.ID == "phone_1" && string(p.SessionDigest) == "digest-1" {
			return "owner"
		}
		return ""
	}
	m.cfg.Enabled = true
	m.interfaces = func() ([]net.Addr, error) {
		return []net.Addr{&net.IPNet{IP: net.ParseIP("192.168.1.50"), Mask: net.CIDRMask(24, 32)}}, nil
	}
	m.lookup = func(ctx context.Context, network, host string) ([]netip.Addr, error) {
		f.lookups.Add(1)
		if _, ok := ctx.Deadline(); !ok || network != "ip4" || host != "nas.local" {
			return nil, errors.New("unexpected lookup")
		}
		return []netip.Addr{netip.MustParseAddr("192.168.1.20")}, nil
	}
	m.dial = func(_ context.Context, addr string, control tunnelControl) (net.Conn, error) {
		f.dials.Add(1)
		if err := control("tcp4", addr, nil); err != nil {
			return nil, err
		}
		f.connected.Add(1)
		client, server := net.Pipe()
		f.echoed.Add(1)
		go func() {
			defer f.echoed.Done()
			defer server.Close()
			_, _ = io.Copy(server, server)
		}()
		return client, nil
	}
	return f
}

func (f *tunnelFixture) phone(t *testing.T, id string, origin bool) (*testPhone, <-chan struct{}) {
	t.Helper()
	key := phoneKey(t)
	db := f.g.phones.(*fakePhones)
	db.mu.Lock()
	db.known[string(key.Public)] = Phone{ID: id, SessionDigest: []byte("digest-1")}
	db.mu.Unlock()
	server, client := newPipe()
	ctx, cancel := context.WithCancel(context.WithValue(t.Context(), tunnelOriginKey{}, origin))
	done := make(chan struct{})
	go func() { defer close(done); f.g.serve(ctx, server, "lan") }()
	p := dialPhone(t, client, f.g.PublicKey(), key, helloPayload{Type: "resume"})
	if p.hello.Type != "welcome" {
		t.Fatal(p.hello.Type)
	}
	t.Cleanup(func() {
		cancel()
		select {
		case <-done:
		case <-time.After(2 * time.Second):
			t.Error("gateway did not drain")
		}
	})
	return p, done
}

func openTunnel(p *testPhone, id uint32, destination string) {
	header, _ := json.Marshal(socketHead{Path: tunnelPath + "?to=" + url.QueryEscape(destination)})
	p.write(frameSocket, id, header)
}

func expectTunnelReset(t *testing.T, p *testPhone, code string, status, closeCode int) {
	t.Helper()
	frame := p.next()
	var got tunnelReset
	if frame.kind != frameReset || json.Unmarshal(frame.payload, &got) != nil || got.Code != code || got.CloseCode != closeCode || got.Status != status {
		t.Fatalf("reset = %d %s, expected %s/%d/%d", frame.kind, frame.payload, code, status, closeCode)
	}
}

func expectTunnelOpen(t *testing.T, p *testPhone, id uint32) {
	t.Helper()
	frame := p.next()
	var reply struct {
		Status int
		State  string
	}
	if frame.kind != frameResponse || frame.stream != id || json.Unmarshal(frame.payload, &reply) != nil || reply.Status != 101 || reply.State != "open" {
		t.Fatalf("open = %d %s", frame.kind, frame.payload)
	}
}

func (f *tunnelFixture) noDial(t *testing.T) {
	t.Helper()
	if f.dials.Load() != 0 || f.connected.Load() != 0 || f.lookups.Load() != 0 {
		t.Fatalf("dials=%d connects=%d lookups=%d", f.dials.Load(), f.connected.Load(), f.lookups.Load())
	}
}

func TestIntranetTunnelT1Origin(t *testing.T) {
	f := tunnelTestGateway(t)
	r := httptest.NewRequest(http.MethodGet, tunnelPath+"?to="+testPeer, nil)
	r.Header.Set("Connection", "Upgrade")
	r.Header.Set("Upgrade", "websocket")
	r.Header.Set("Origin", "https://evil.com")
	w := httptest.NewRecorder()
	f.g.rejectDirectTunnel(w, r)
	if w.Code != http.StatusForbidden || !strings.Contains(w.Body.String(), "ORIGIN_FORBIDDEN") {
		t.Fatal(w.Code)
	}
	p, _ := f.phone(t, "phone_1", true)
	openTunnel(p, 1, testPeer)
	expectTunnelReset(t, p, "INVALID_TUNNEL_REQUEST", 403, 4503)
	other, _ := f.phone(t, "phone_1", false)
	other.write(frameSocket, 1, []byte(`{"path":"/v1/intranet-tunnel?to=192.168.1.20:8080","headers":{"Origin":["https://evil.com"]}}`))
	expectTunnelReset(t, other, "INVALID_TUNNEL_REQUEST", 403, 4503)
	f.noDial(t)
}

func TestIntranetTunnelT2Owner(t *testing.T) {
	f := tunnelTestGateway(t)
	w := httptest.NewRecorder()
	f.g.rejectDirectTunnel(w, httptest.NewRequest(http.MethodGet, tunnelPath, nil))
	if w.Code != 403 {
		t.Fatal(w.Code)
	}
	// A non-Noise client cannot open a stream with a fabricated phone ID.
	a, b := newPipe()
	done := make(chan struct{})
	go func() { defer close(done); f.g.serve(t.Context(), a, "lan") }()
	if err := b.Write(t.Context(), []byte("not a Noise handshake")); err != nil {
		t.Fatal(err)
	}
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("invalid handshake accepted")
	}
	for _, enabled := range []bool{false, true} {
		t.Run(fmt.Sprintf("enabled=%v", enabled), func(t *testing.T) {
			f := tunnelTestGateway(t)
			m := f.g.tunnels
			m.cfg.Enabled = enabled
			for _, id := range []string{"collaborator", "guest", "agent", "revoked"} {
				p, _ := f.phone(t, id, false)
				openTunnel(p, 1, testPeer)
				expectTunnelReset(t, p, "OWNER_REQUIRED", 403, 4503)
			}
			m.mu.Lock()
			defer m.mu.Unlock()
			if len(m.devices) != 0 {
				t.Fatal("unauthorized device allocated a budget")
			}
			f.noDial(t)
		})
	}
	f.noDial(t)
}

func TestIntranetTunnelT3PrivateAndSelf(t *testing.T) {
	f := tunnelTestGateway(t)
	p, _ := f.phone(t, "phone_1", false)
	deny := []string{"127.0.0.1:8080", "[::1]:5432", "0.0.0.0:80", "0.4.5.6:443", "169.254.169.254:80", "1.1.1.1:443", "198.18.0.1:80", "100.64.0.1:80", "192.168.1.50:8080", "224.1.2.3:80", "255.255.255.255:443", "[::]:80", "[fe80::1]:80", "[fd00::1]:80", "[::ffff:192.168.1.20]:80", "[2001:db8::1]:80"}
	for i, addr := range deny {
		peer := netip.MustParseAddrPort(addr)
		if err := f.g.tunnelControl(t.Context(), peer)("tcp4", addr, nil); !errors.Is(err, errTunnelDenied) {
			t.Fatalf("control accepted %s", addr)
		}
		openTunnel(p, uint32(2*i+1), addr)
		frame := p.next()
		var reason tunnelReset
		if frame.kind != frameReset || json.Unmarshal(frame.payload, &reason) != nil || reason.Status != 403 || reason.CloseCode != 4503 {
			t.Fatalf("accepted %s: %s", addr, frame.payload)
		}
		if _, err := f.g.tunnels.validate(TunnelConfig{Enabled: true, Allowlist: []string{addr}}); err == nil {
			t.Fatal(addr)
		}
	}
	f.noDial(t)
	for _, bad := range []string{"", "a", ":80", "nas.local:0", "x:-1", "x:+1", "x:65536", "192.168.1.20:080", "foo :80", "na\ts:80", "foo?x:80", "foo#x:80", "a@b:80", "a/b:80", "a\\b:80", "[nas]:80", "127.1:80", "0x7f000001:80", "metadata.google.internal:80", "x..local:80", "*.local:80", "localhost:443"} {
		if _, err := f.g.tunnels.validate(TunnelConfig{Allowlist: []string{bad}}); err == nil {
			t.Errorf("accepted %q", bad)
		}
	}
}

func TestIntranetTunnelT4Rebinding(t *testing.T) {
	f := tunnelTestGateway(t)
	f.g.tunnels.dial = func(_ context.Context, addr string, control tunnelControl) (net.Conn, error) {
		f.dials.Add(1)
		if addr != testPeer {
			return nil, errors.New("unresolved dial")
		}
		if err := control("tcp4", "127.0.0.1:8080", nil); err != nil {
			return nil, err
		}
		f.connected.Add(1)
		return nil, errors.New("unexpected connect")
	}
	p, _ := f.phone(t, "phone_1", false)
	openTunnel(p, 1, "nas.local:8080")
	expectTunnelReset(t, p, tunnelDenied, 403, 4503)
	if f.lookups.Load() != 1 || f.dials.Load() != 1 || f.connected.Load() != 0 {
		t.Fatal("rebound or repeated lookup")
	}
}

func TestIntranetTunnelT5Ports(t *testing.T) {
	f := tunnelTestGateway(t)
	m := f.g.tunnels
	high := []int{22, 23, 135, 139, 445, 3306, 3389, 5432, 6379, 2375, 2376, 27017}
	for _, port := range high {
		addr := fmt.Sprintf("192.168.1.20:%d", port)
		if _, err := m.validate(TunnelConfig{Enabled: true, Allowlist: []string{addr}}); err == nil {
			t.Fatalf("configured %s", addr)
		}
		m.cfg.Allowlist = append(m.cfg.Allowlist, addr)
		if err := f.g.tunnelControl(t.Context(), netip.MustParseAddrPort(addr))("tcp4", addr, nil); err == nil {
			t.Fatal(addr)
		}
	}
	p, _ := f.phone(t, "phone_1", false)
	for i, addr := range m.cfg.Allowlist {
		openTunnel(p, uint32(2*i+1), addr)
		expectTunnelReset(t, p, tunnelDenied, 403, 4503)
	}
	openTunnel(p, 31, "192.168.1.20:7000")
	expectTunnelReset(t, p, tunnelDenied, 403, 4503)
	f.noDial(t)
	for _, port := range []uint16{80, 443, 3000, 5173, 8000, 9999} {
		if !(tunnelTarget{"10.1.2.3", port}).permitted(m.cfg) {
			t.Fatal(port)
		}
	}
}

func TestIntranetTunnelT6DefaultAndPhoneWrite(t *testing.T) {
	f := tunnelTestGateway(t)
	f.g.tunnels.cfg = TunnelConfig{}
	p, _ := f.phone(t, "phone_1", false)
	openTunnel(p, 1, testPeer)
	expectTunnelReset(t, p, "TUNNEL_DISABLED", 403, 4503)
	raw, _ := json.Marshal(requestHead{Path: TunnelControlPath, Method: "PUT"})
	p.write(frameRequest, 3, raw)
	p.write(frameData, 3, []byte(`{"enabled":true,"allowlist":[]}`))
	p.write(frameEnd, 3, nil)
	response, body := p.response(3)
	if response.Status != 403 || !strings.Contains(body, "RELAY_PRIVATE_FROM_PHONE") || f.g.IntranetTunnel().Enabled {
		t.Fatalf("%d %s", response.Status, body)
	}
	f.noDial(t)
}

func tunnelEcho(t *testing.T, p *testPhone, payload string) {
	t.Helper()
	p.write(frameData, 1, []byte(payload))
	for {
		frame := p.next()
		if frame.kind == frameWindow {
			continue
		}
		if frame.kind != frameData || string(frame.payload) != payload {
			t.Fatalf("echo kind=%d bytes=%d", frame.kind, len(frame.payload))
		}
		return
	}
}

func TestIntranetTunnelT7NoiseEchoRevocation(t *testing.T) {
	baseline := runtime.NumGoroutine()
	f := tunnelTestGateway(t)
	f.g.tunnels.cfg.Allowlist = []string{"nas.local:7000"}
	p, done := f.phone(t, "phone_1", false)
	openTunnel(p, 1, "NAS.local:7000")
	expectTunnelOpen(t, p, 1)
	const payload = "Cookie: tunnel-secret-canary"
	tunnelEcho(t, p, payload)
	started := time.Now()
	f.g.Disconnect("phone_1")
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("session still alive")
	}
	f.echoed.Wait()
	for range p.frames {
	}
	if elapsed := time.Since(started); elapsed > time.Second {
		t.Fatalf("revocation took %s", elapsed)
	} else {
		t.Logf("revocation=%s goroutines before=%d after=%d", elapsed, baseline, runtime.NumGoroutine())
	}
	events := f.g.activityLedger.Snapshot("owner")
	if len(events) != 2 || events[0].State != "active" || events[1].State != "cancelled" || events[0].ID != events[1].ID || events[1].Sent != int64(len(payload)) || events[1].Received != int64(len(payload)) {
		t.Fatalf("events %+v", events)
	}
	for _, event := range events {
		info := event.Tunnel
		if info == nil || info.DeviceID != "phone_1" || info.Host != "nas.local" || info.IP.String() != "192.168.1.20" || info.Port != 7000 || event.At == 0 || info.DurationMS < 0 || strings.Contains(fmt.Sprintf("%+v %+v", event, info), "canary") {
			t.Fatalf("bad metadata: %+v", info)
		}
	}
	if len(f.g.Connected()) != 0 || len(f.g.tunnels.devices["phone_1"].streams) != 0 {
		t.Fatal("session leaked")
	}
}

func TestIntranetTunnelT7Airgap(t *testing.T) {
	before := airgap.BlockedCount()
	f := tunnelTestGateway(t)
	f.g.SetAirGapped(true)
	p, _ := f.phone(t, "phone_1", false)
	openTunnel(p, 1, "nas.local:8080")
	expectTunnelReset(t, p, tunnelAirgap, 403, 4503)
	f.noDial(t)
	events := f.g.activityLedger.Snapshot("owner")
	if len(events) != 1 || events[0].Reason != networkactivity.ReasonBlockedByAirgap || events[0].Boundary != "blocked" || events[0].Sent != 0 || airgap.BlockedCount() != before+1 {
		t.Fatal(events)
	}
}

func TestIntranetTunnelT7DeviceLimit(t *testing.T) {
	f := tunnelTestGateway(t)
	p, done := f.phone(t, "phone_1", false)
	for i := uint32(1); i <= 31; i += 2 {
		openTunnel(p, i, testPeer)
		expectTunnelOpen(t, p, i)
	}
	another, drained := f.phone(t, "phone_1", false)
	openTunnel(another, 1, testPeer)
	expectTunnelReset(t, another, "STREAM_LIMIT", 429, 4429)
	if f.connected.Load() != 16 {
		t.Fatal(f.connected.Load())
	}
	f.g.Disconnect("phone_1")
	for _, ch := range []<-chan struct{}{done, drained} {
		select {
		case <-ch:
		case <-time.After(time.Second):
			t.Fatal("streams leaked")
		}
	}
	f.echoed.Wait()
}

func TestIntranetTunnelT7Timeouts(t *testing.T) {
	for _, lifetime := range []bool{false, true} {
		synctest.Test(t, func(t *testing.T) {
			f := tunnelTestGateway(t)
			f.g.tunnels.idle = 2 * time.Second
			f.g.tunnels.lifetime = 5 * time.Second
			p, _ := f.phone(t, "phone_1", false)
			openTunnel(p, 1, testPeer)
			expectTunnelOpen(t, p, 1)
			if lifetime {
				for range 4 {
					time.Sleep(time.Second)
					tunnelEcho(t, p, "traffic")
				}
			}
			frame := p.next()
			if frame.kind != frameEnd {
				t.Fatalf("timeout: %d", frame.kind)
			}
			f.echoed.Wait()
		})
	}
}

func TestIntranetTunnelT7DeviceCancellation(t *testing.T) {
	for _, reason := range []string{"airgap", "disable", "reset"} {
		t.Run(reason, func(t *testing.T) {
			f := tunnelTestGateway(t)
			f.g.tunnels.path = filepath.Join(t.TempDir(), "policy.json")
			p, _ := f.phone(t, "phone_1", false)
			openTunnel(p, 1, testPeer)
			expectTunnelOpen(t, p, 1)
			switch reason {
			case "airgap":
				const relayLinksOff = true
				if !f.g.ApplyRelayRestrictions(true, relayLinksOff) {
					t.Fatal("direct-only deployment attempted relay reconciliation")
				}
			case "disable":
				if err := f.g.SetIntranetTunnel(TunnelConfig{}); err != nil {
					t.Fatal(err)
				}
			case "reset":
				p.write(frameReset, 1, nil)
			}
			joined := make(chan struct{})
			go func() { defer close(joined); f.echoed.Wait() }()
			select {
			case <-joined:
			case <-time.After(time.Second):
				t.Fatal("upstream was left open")
			}
			if reason != "reset" {
				if frame := p.next(); frame.kind != frameEnd {
					t.Fatalf("missing end: %d", frame.kind)
				}
				events := f.g.activityLedger.Snapshot("owner")
				if len(events) != 2 || events[1].State != "cancelled" || events[0].ID != events[1].ID {
					t.Fatalf("wrong terminal update for %s: %+v", reason, events)
				}
			}
		})
	}
}

func TestIntranetTunnelT7DisconnectDuringLookup(t *testing.T) {
	f := tunnelTestGateway(t)
	entered := make(chan struct{})
	f.g.tunnels.lookup = func(ctx context.Context, _, _ string) ([]netip.Addr, error) {
		close(entered)
		<-ctx.Done()
		return nil, ctx.Err()
	}
	p, done := f.phone(t, "phone_1", false)
	openTunnel(p, 1, "nas.local:8080")
	select {
	case <-entered:
	case <-time.After(time.Second):
		t.Fatal("did not start lookup")
	}
	f.g.Disconnect("phone_1")
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("pending DNS was not cancelled")
	}
	f.noDial(t)
}

func TestIntranetTunnelControlRechecksInterfaces(t *testing.T) {
	f := tunnelTestGateway(t)
	for _, addr := range []string{"192.168.1.255:80", "192.168.1.50:8080"} {
		peer := netip.MustParseAddrPort(addr)
		if err := f.g.tunnelControl(t.Context(), peer)("tcp4", addr, nil); !errors.Is(err, errTunnelDenied) {
			t.Fatal(addr)
		}
	}
	peer := netip.MustParseAddrPort(testPeer)
	control := f.g.tunnelControl(t.Context(), peer)
	if err := control("tcp4", testPeer, nil); err != nil {
		t.Fatal(err)
	}
	f.g.tunnels.interfaces = func() ([]net.Addr, error) { return []net.Addr{&net.IPAddr{IP: net.ParseIP("192.168.1.20")}}, nil }
	if err := control("tcp4", testPeer, nil); !errors.Is(err, errTunnelDenied) {
		t.Fatal("address was assigned during lookup")
	}
	f.g.tunnels.interfaces = func() ([]net.Addr, error) { return nil, errors.New("interfaces unavailable") }
	if err := control("tcp4", testPeer, nil); !errors.Is(err, errTunnelDenied) {
		t.Fatal("unverified interfaces")
	}
}

func TestIntranetTunnelT7RateLimit(t *testing.T) {
	f := tunnelTestGateway(t)
	f.g.tunnels.dial = func(context.Context, string, tunnelControl) (net.Conn, error) {
		f.dials.Add(1)
		return nil, errors.New("offline")
	}
	p, _ := f.phone(t, "phone_1", false)
	for id := uint32(1); id <= 63; id += 2 {
		openTunnel(p, id, testPeer)
		expectTunnelReset(t, p, tunnelDialFailed, 502, 4502)
	}
	openTunnel(p, 65, testPeer)
	expectTunnelReset(t, p, "RATE_LIMITED", 429, 4429)
	if f.dials.Load() != 32 {
		t.Fatal(f.dials.Load())
	}
}

func TestIntranetTunnelNormalEnd(t *testing.T) {
	f := tunnelTestGateway(t)
	p, _ := f.phone(t, "phone_1", false)
	openTunnel(p, 1, testPeer)
	expectTunnelOpen(t, p, 1)
	tunnelEcho(t, p, "hello")
	p.write(frameEnd, 1, nil)
	if frame := p.next(); frame.kind != frameEnd {
		t.Fatalf("end: %d", frame.kind)
	}
	events := f.g.activityLedger.Snapshot("owner")
	if len(events) != 2 || events[0].ID == "" || events[0].ID != events[1].ID || events[0].State != "active" || events[1].State != "complete" || events[1].Sent != 5 || events[1].Received != 5 {
		t.Fatalf("unexpected updates: %+v", events)
	}
}

func TestIntranetTunnelFailedOpen(t *testing.T) {
	f := tunnelTestGateway(t)
	s, cancel := propNewTestSession(t.Context(), 1, false, nil)
	defer cancel(nil)
	s.gateway = f.g
	s.phone = Phone{ID: "phone_1", SessionDigest: []byte("digest-1")}
	s.phoneKey = make([]byte, 32)
	s.recv, s.send = new(noise.CipherState), new(noise.CipherState)
	st := newStream(s, 1)
	defer st.finish()
	queued := 0
	s.outbound.beforeStreamLock = func() {
		queued++
		cancel(errStreamReset)
	}
	path := tunnelPath + "?to=" + testPeer
	head, _ := json.Marshal(socketHead{Path: path})
	s.dispatchTunnel(st, head, path)
	f.echoed.Wait()
	if queued != 1 || f.connected.Load() != 1 || len(f.g.activityLedger.Snapshot("owner")) != 0 {
		t.Fatal("failed 101 must not publish a stream lifecycle")
	}
	f.g.tunnels.release("unknown", st)
}

func TestIntranetTunnelMappedMask(t *testing.T) {
	m := tunnelTestGateway(t).g.tunnels
	m.interfaces = func() ([]net.Addr, error) {
		return []net.Addr{&net.IPNet{IP: net.ParseIP("192.168.1.50"), Mask: net.CIDRMask(120, 128)}}, nil
	}
	for ip, allowed := range map[string]bool{"192.168.1.50": false, "192.168.1.255": false, "192.168.1.21": true, "192.168.2.255": true} {
		if m.privatePeer(netip.MustParseAddr(ip)) != allowed {
			t.Errorf("wrong classification for %s", ip)
		}
	}
}
