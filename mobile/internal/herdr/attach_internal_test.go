package herdr

import (
	"bufio"
	"context"
	"net"
	"testing"
)

func TestAttachClientSetModeDoesNotMutateObserveOnWriteError(t *testing.T) {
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
