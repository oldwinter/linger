package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net"
	"os"
	"strings"
	"sync"
	"testing"
	"time"
)

type capturedBridgeLogRecord struct {
	Level slog.Level
	Msg   string
	Attrs map[string]any
}

type bridgeLogCaptureHandler struct {
	mu      sync.Mutex
	records []capturedBridgeLogRecord
}

func (h *bridgeLogCaptureHandler) Enabled(context.Context, slog.Level) bool { return true }

func (h *bridgeLogCaptureHandler) Handle(_ context.Context, r slog.Record) error {
	attrs := make(map[string]any, r.NumAttrs())
	r.Attrs(func(a slog.Attr) bool {
		attrs[a.Key] = a.Value.Any()
		return true
	})
	h.mu.Lock()
	h.records = append(h.records, capturedBridgeLogRecord{
		Level: r.Level,
		Msg:   r.Message,
		Attrs: attrs,
	})
	h.mu.Unlock()
	return nil
}

func (h *bridgeLogCaptureHandler) WithAttrs([]slog.Attr) slog.Handler { return h }
func (h *bridgeLogCaptureHandler) WithGroup(string) slog.Handler      { return h }

func (h *bridgeLogCaptureHandler) snapshot() []capturedBridgeLogRecord {
	h.mu.Lock()
	defer h.mu.Unlock()
	out := make([]capturedBridgeLogRecord, len(h.records))
	copy(out, h.records)
	return out
}

func (h *bridgeLogCaptureHandler) find(msg string) []capturedBridgeLogRecord {
	all := h.snapshot()
	var matched []capturedBridgeLogRecord
	for _, rec := range all {
		if rec.Msg == msg {
			matched = append(matched, rec)
		}
	}
	return matched
}

func captureBridgeLogs(t *testing.T) *bridgeLogCaptureHandler {
	t.Helper()
	handler := &bridgeLogCaptureHandler{}
	prev := slog.Default()
	slog.SetDefault(slog.New(handler))
	t.Cleanup(func() { slog.SetDefault(prev) })
	return handler
}

type scriptedWriteResult struct {
	n   int
	err error
}

type scriptedWriteConn struct {
	mu      sync.Mutex
	buf     bytes.Buffer
	scripts []scriptedWriteResult
	closed  bool
}

func (c *scriptedWriteConn) Read([]byte) (int, error) { return 0, net.ErrClosed }

func (c *scriptedWriteConn) Write(p []byte) (int, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.closed {
		return 0, net.ErrClosed
	}
	if len(c.scripts) > 0 {
		step := c.scripts[0]
		c.scripts = c.scripts[1:]
		n := step.n
		if n > len(p) {
			n = len(p)
		}
		if n > 0 {
			_, _ = c.buf.Write(p[:n])
		}
		return n, step.err
	}
	return c.buf.Write(p)
}

func (c *scriptedWriteConn) Close() error {
	c.mu.Lock()
	c.closed = true
	c.mu.Unlock()
	return nil
}

func (c *scriptedWriteConn) isClosed() bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.closed
}

func (c *scriptedWriteConn) bytes() []byte {
	c.mu.Lock()
	defer c.mu.Unlock()
	return append([]byte(nil), c.buf.Bytes()...)
}

func (c *scriptedWriteConn) LocalAddr() net.Addr              { return stubAddr("local") }
func (c *scriptedWriteConn) RemoteAddr() net.Addr             { return stubAddr("remote") }
func (c *scriptedWriteConn) SetDeadline(time.Time) error      { return nil }
func (c *scriptedWriteConn) SetReadDeadline(time.Time) error  { return nil }
func (c *scriptedWriteConn) SetWriteDeadline(time.Time) error { return nil }

type stubAddr string

func (a stubAddr) Network() string { return "stub" }
func (a stubAddr) String() string  { return string(a) }

func TestDesktopBridgeClientPartialWritePreservesNDJSONFraming(t *testing.T) {
	now := time.Date(2026, 12, 15, 6, 0, 0, 0, time.UTC)
	conn := &scriptedWriteConn{
		scripts: []scriptedWriteResult{
			// First status frame partially written (37 bytes), then write deadline exceeded.
			{n: 37, err: os.ErrDeadlineExceeded},
			// Second tick: socket still completely full (0 bytes of pending tail written).
			{n: 0, err: os.ErrDeadlineExceeded},
			// Third tick: 25 more bytes of pending tail drain, then deadline exceeded again.
			{n: 25, err: os.ErrDeadlineExceeded},
			// Fourth tick onward: socket drained; remaining tail and latest status write cleanly.
		},
	}
	client := &desktopBridgeClient{
		id:                       1,
		conn:                     conn,
		peer:                     desktopPeerIdentity{PID: 4242},
		writeTimeout:             50 * time.Millisecond,
		backpressureWriteTimeout: 20 * time.Millisecond,
		backpressureLogInterval:  time.Minute,
		now:                      func() time.Time { return now },
	}

	s1 := desktopStatus{Type: "status", GatewayState: "connected", ActiveOperations: 1}
	s2 := desktopStatus{Type: "status", GatewayState: "connected", ActiveOperations: 2}
	s3 := desktopStatus{Type: "status", GatewayState: "connected", ActiveOperations: 3}
	s4 := desktopStatus{Type: "status", GatewayState: "connected", ActiveOperations: 4}

	if _, _, err := client.sendStatus(s1); !isDesktopBridgeWriteTimeout(err) {
		t.Fatalf("sendStatus(s1) err = %v, want write timeout", err)
	}
	ev1 := client.recordWriteTimeout(false)
	if !ev1.shouldLog || ev1.timeoutCount != 1 || ev1.pendingBytes == 0 {
		t.Fatalf("ev1 = %+v, want shouldLog=true timeoutCount=1 pendingBytes>0", ev1)
	}

	now = now.Add(10 * time.Second)
	if _, _, err := client.sendStatus(s2); !isDesktopBridgeWriteTimeout(err) {
		t.Fatalf("sendStatus(s2) err = %v, want write timeout", err)
	}
	ev2 := client.recordWriteTimeout(false)
	if ev2.shouldLog || ev2.timeoutCount != 2 {
		t.Fatalf("ev2 = %+v, want rate-limited shouldLog=false timeoutCount=2", ev2)
	}

	now = now.Add(60 * time.Second)
	if _, _, err := client.sendStatus(s3); !isDesktopBridgeWriteTimeout(err) {
		t.Fatalf("sendStatus(s3) err = %v, want write timeout", err)
	}
	ev3 := client.recordWriteTimeout(false)
	if !ev3.shouldLog || ev3.timeoutCount != 3 || ev3.suppressedCount != 1 || ev3.backpressuredFor != 70*time.Second {
		t.Fatalf("ev3 = %+v, want shouldLog=true timeoutCount=3 suppressedCount=1 backpressuredFor=70s", ev3)
	}

	// Fourth tick succeeds: flushes remaining s1 tail and immediately writes latest s4.
	now = now.Add(5 * time.Second)
	recoveredFor, recoveredTimeouts, err := client.sendStatus(s4)
	if err != nil {
		t.Fatalf("sendStatus(s4) unexpected err: %v", err)
	}
	if recoveredFor != 75*time.Second || recoveredTimeouts != 3 {
		t.Fatalf("recovery = (%v, %d), want (75s, 3)", recoveredFor, recoveredTimeouts)
	}

	rawLines := strings.Split(strings.TrimSpace(string(conn.bytes())), "\n")
	if len(rawLines) != 2 {
		t.Fatalf("wire lines = %d (%q), want exactly 2 intact NDJSON lines (s1 completed + latest s4)", len(rawLines), string(conn.bytes()))
	}
	var got1, got2 desktopStatus
	if err := json.Unmarshal([]byte(rawLines[0]), &got1); err != nil {
		t.Fatalf("line 1 invalid JSON %q: %v", rawLines[0], err)
	}
	if err := json.Unmarshal([]byte(rawLines[1]), &got2); err != nil {
		t.Fatalf("line 2 invalid JSON %q: %v", rawLines[1], err)
	}
	if got1.ActiveOperations != 1 || got2.ActiveOperations != 4 {
		t.Fatalf("decoded statuses = (%+v, %+v), want active_operations=(1, 4)", got1, got2)
	}
}

func TestDesktopBridgeWriteJSONTimeoutKeepsClientAndBrokenPipeDisconnects(t *testing.T) {
	logs := captureBridgeLogs(t)

	conn := &scriptedWriteConn{
		scripts: []scriptedWriteResult{
			{n: 0, err: os.ErrDeadlineExceeded},
			{n: 0, err: errors.New("broken pipe")},
		},
	}
	bridge := newDesktopBridge(desktopBridgeOptions{
		SocketPath: "/tmp/unused.sock",
	})
	client := &desktopBridgeClient{
		id:   7,
		conn: conn,
		peer: desktopPeerIdentity{PID: 8888},
	}
	bridge.mu.Lock()
	bridge.active = client
	bridge.mu.Unlock()

	// Write timeout logs structured warning with timeout=true, disconnect=false and keeps client active.
	if err := bridge.writeClientJSON(client, "permission.request", map[string]string{"type": "permission.request"}); !isDesktopBridgeWriteTimeout(err) {
		t.Fatalf("first writeClientJSON err = %v, want timeout", err)
	}
	if conn.isClosed() {
		t.Fatal("conn was closed on write timeout")
	}
	bridge.mu.Lock()
	stillActive := bridge.active == client
	bridge.mu.Unlock()
	if !stillActive {
		t.Fatal("client was dropped on write timeout")
	}

	// Non-timeout write error logs structured warning with timeout=false, disconnect=true and drops client.
	if err := bridge.writeClientJSON(client, "permission.request", map[string]string{"type": "permission.request"}); err == nil || isDesktopBridgeWriteTimeout(err) {
		t.Fatalf("second writeClientJSON err = %v, want non-timeout error", err)
	}
	if !conn.isClosed() {
		t.Fatal("conn was not closed on broken pipe error")
	}
	bridge.mu.Lock()
	afterDrop := bridge.active
	bridge.mu.Unlock()
	if afterDrop != nil {
		t.Fatal("client was not dropped on broken pipe error")
	}

	warnRecs := logs.find("desktop_bridge.write_failed")
	if len(warnRecs) != 2 {
		t.Fatalf("write_failed logs = %d (%+v), want 2", len(warnRecs), warnRecs)
	}
	if warnRecs[0].Attrs["timeout"] != true || warnRecs[0].Attrs["disconnect"] != false || warnRecs[0].Attrs["op"] != "permission.request" {
		t.Fatalf("first write_failed attrs = %+v", warnRecs[0].Attrs)
	}
	if warnRecs[1].Attrs["timeout"] != false || warnRecs[1].Attrs["disconnect"] != true || warnRecs[1].Attrs["op"] != "permission.request" {
		t.Fatalf("second write_failed attrs = %+v", warnRecs[1].Attrs)
	}
}

func TestDesktopBridgeReleasesOnlyTheAttachedClientsAcceptedLease(t *testing.T) {
	t.Parallel()

	active := &desktopBridgeClient{id: 2}
	old := &desktopBridgeClient{id: 1}
	var calls, released []string
	b := &desktopBridge{
		active: active,
		onForegroundLease: func(line desktopLine) bool {
			calls = append(calls, line.HolderID)
			return line.HolderID != "rejected"
		},
		onForegroundLeaseRelease: func(holder string) { released = append(released, holder) },
	}
	send := func(client *desktopBridgeClient, action, holder string) {
		t.Helper()
		b.receive(client, desktopLine{Type: "desktop.foreground_lease", Action: action, HolderID: holder})
	}
	send(active, "acquire", "first")
	send(active, "release", "first")
	send(active, "acquire", "second")
	send(active, "renew", "rejected")
	send(old, "release_all", "")
	if b.dropClient(old) || len(released) != 0 || len(calls) != 4 {
		t.Fatalf("old client affected the new connection: calls=%v, released=%v", calls, released)
	}
	if !b.dropClient(active) || b.dropClient(active) || len(released) != 1 || released[0] != "second" {
		t.Fatalf("disconnect should release only the accepted holder once, got %v", released)
	}
}

func TestDesktopBridgeQuiesceReleasesForegroundLeaseBeforeTransportClose(t *testing.T) {
	conn, peer := net.Pipe()
	defer conn.Close()
	defer peer.Close()
	client := &desktopBridgeClient{conn: conn}
	var released []string
	b := &desktopBridge{
		started:                  true,
		active:                   client,
		onForegroundLease:        func(desktopLine) bool { return true },
		onForegroundLeaseRelease: func(holder string) { released = append(released, holder) },
	}
	b.receive(client, desktopLine{Type: "desktop.foreground_lease", Action: "acquire", HolderID: "first"})
	b.Quiesce()
	if b.active != client || len(released) != 1 || released[0] != "first" {
		t.Fatalf("quiesce must release the holder while keeping the connection, released=%v", released)
	}
	b.receive(client, desktopLine{Type: "desktop.foreground_lease", Action: "renew", HolderID: "late"})
	b.Quiesce()
	b.dropClient(client)
	if len(released) != 1 {
		t.Fatalf("late commands or disconnect released an extra lease: %v", released)
	}
}
