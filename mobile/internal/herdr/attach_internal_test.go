package herdr

import (
	"bufio"
	"context"
	"errors"
	"net"
	"net/http"
	"testing"
)

func TestDialWebSocketSkipsRelayMobileInvalid(t *testing.T) {
	t.Parallel()
	ws, err := dialWebSocket(context.Background(), "wss://mobile.invalid/companion/v1/herdr-core/attach?address=a", nil)
	if ws != nil {
		_ = ws.Close()
		t.Fatal("expected nil wsConn for mobile.invalid")
	}
	var upErr *wsUpgradeError
	if !errors.As(err, &upErr) || upErr.StatusCode != http.StatusNotImplemented {
		t.Fatalf("expected HTTP 501 wsUpgradeError for mobile.invalid, got %v", err)
	}
}

func TestAttachClientSetModeDoesNotMutateObserveOnWriteError(t *testing.T) {
	t.Parallel()
	c1, c2 := net.Pipe()
	_ = c1.Close()
	_ = c2.Close()

	att := &AttachClient{
		opts: AttachOptions{Cols: 80, Rows: 24, Observe: true},
		mode: AttachModeWebSocket,
		ws:   &wsConn{raw: c1, br: bufio.NewReader(c1)},
	}

	err := att.SetMode(context.Background(), false)
	if err == nil {
		t.Fatal("expected SetMode to fail on closed WebSocket connection")
	}
	if !att.Observe() {
		t.Fatal("SetMode mutated Observe() to false despite writeControl failure")
	}
	if att.pendingObserve != nil {
		t.Fatal("expected pendingObserve to be cleared after writeControl failure")
	}
}

func TestNegotiatedPaintPreservesPhonePreference(t *testing.T) {
	t.Parallel()
	a := &AttachClient{opts: AttachOptions{Cols: 52, Rows: 20}}
	a.handleTextFrame([]byte(`{"type":"attached","size_control":true,"cols":130,"rows":48}`))
	a.handleTextFrame([]byte(`{"type":"size_control","leads":false,"cols":120,"rows":32}`))
	if !a.sizeControl || a.opts.Cols != 52 || a.opts.Rows != 20 || a.paintRows != 32 {
		t.Fatal("remote grid replaced the phone preference")
	}
	a.handleTextFrame([]byte(`{"type":"attached","cols":80,"rows":24}`))
	if a.sizeControl || a.opts.Cols != 80 || a.opts.Rows != 24 {
		t.Fatal("legacy grid not restored")
	}
}
