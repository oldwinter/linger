package main

import (
	"context"
	"net"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"
)

type blockingWriteConn struct {
	mu            sync.Mutex
	writeEntered  chan struct{}
	writeReleased chan struct{}
	deadlineHit   bool
	closed        bool
}

func newBlockingWriteConn() *blockingWriteConn {
	return &blockingWriteConn{
		writeEntered:  make(chan struct{}, 1),
		writeReleased: make(chan struct{}),
	}
}

func (c *blockingWriteConn) Read([]byte) (int, error) {
	<-c.writeReleased
	return 0, net.ErrClosed
}

func (c *blockingWriteConn) Write([]byte) (int, error) {
	select {
	case c.writeEntered <- struct{}{}:
	default:
	}
	<-c.writeReleased
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.deadlineHit {
		return 0, os.ErrDeadlineExceeded
	}
	return 0, net.ErrClosed
}

func (c *blockingWriteConn) Close() error {
	c.mu.Lock()
	alreadyClosed := c.closed
	c.closed = true
	c.mu.Unlock()
	if !alreadyClosed {
		select {
		case <-c.writeReleased:
		default:
			close(c.writeReleased)
		}
	}
	return nil
}

func (c *blockingWriteConn) SetWriteDeadline(t time.Time) error {
	if !t.IsZero() && !t.After(time.Now()) {
		c.mu.Lock()
		c.deadlineHit = true
		c.mu.Unlock()
		select {
		case <-c.writeReleased:
		default:
			close(c.writeReleased)
		}
	}
	return nil
}

func (c *blockingWriteConn) isClosed() bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.closed
}

func (c *blockingWriteConn) LocalAddr() net.Addr             { return stubAddr("local") }
func (c *blockingWriteConn) RemoteAddr() net.Addr            { return stubAddr("remote") }
func (c *blockingWriteConn) SetDeadline(time.Time) error     { return nil }
func (c *blockingWriteConn) SetReadDeadline(time.Time) error { return nil }

// TestDesktopBridgeQuiesceBoundedUnderBackpressuredClient verifies that a
// stalled client write in runStatusAndOrphanLoop is unblocked immediately by
// Quiesce without waiting for WriteTimeout and without prematurely closing conn.
func TestDesktopBridgeQuiesceBoundedUnderBackpressuredClient(t *testing.T) {
	conn := newBlockingWriteConn()
	bridge := newDesktopBridge(desktopBridgeOptions{
		SocketPath:     filepath.Join(t.TempDir(), "unused.sock"),
		StatusInterval: 5 * time.Millisecond,
		WriteTimeout:   5 * time.Second,
	})
	statusCtx, statusCancel := context.WithCancel(t.Context())
	transportCtx, transportCancel := context.WithCancel(t.Context())
	client := &desktopBridgeClient{
		id:           1,
		conn:         conn,
		writeTimeout: 5 * time.Second,
	}
	bridge.mu.Lock()
	bridge.started = true
	bridge.statusCtx = statusCtx
	bridge.statusCancel = statusCancel
	bridge.transportCtx = transportCtx
	bridge.transportCancel = transportCancel
	bridge.active = client
	bridge.wg.Add(1)
	bridge.statusWG.Add(1)
	bridge.mu.Unlock()

	go bridge.runStatusAndOrphanLoop(statusCtx, &fakeStatusSource{state: "connected"})

	select {
	case <-conn.writeEntered:
	case <-time.After(2 * time.Second):
		t.Fatal("status loop did not enter blocked Write")
	}

	start := time.Now()
	bridge.Quiesce()
	if elapsed := time.Since(start); elapsed > time.Second {
		t.Fatalf("Quiesce blocked for %v under backpressured client, want <1s", elapsed)
	}
	if conn.isClosed() {
		t.Fatal("Quiesce closed active client connection prematurely")
	}

	if err := bridge.Close(); err != nil {
		t.Fatalf("Close after Quiesce: %v", err)
	}
	if !conn.isClosed() {
		t.Fatal("Close did not close active client connection")
	}
}

// TestDesktopBridgeUnstartedAndDoubleCloseSafety ensures startup early-return
// paths where desktopBridge was constructed but never started never panic and
// never remove unrelated files.
func TestDesktopBridgeUnstartedAndDoubleCloseSafety(t *testing.T) {
	dir := t.TempDir()
	unrelatedSocket := filepath.Join(dir, "desktop-bridge.sock")
	unrelatedToken := filepath.Join(dir, desktopBridgeTokenName)
	if err := os.WriteFile(unrelatedSocket, []byte("keep"), 0o600); err != nil {
		t.Fatalf("write sentinel socket file: %v", err)
	}
	if err := os.WriteFile(unrelatedToken, []byte("keep"), 0o600); err != nil {
		t.Fatalf("write sentinel token file: %v", err)
	}

	bridge := newDesktopBridge(desktopBridgeOptions{
		SocketPath: unrelatedSocket,
		TokenPath:  unrelatedToken,
	})
	bridge.Quiesce()
	if err := bridge.Close(); err != nil {
		t.Fatalf("first Close on unstarted bridge: %v", err)
	}
	if err := bridge.Close(); err != nil {
		t.Fatalf("second Close on unstarted bridge: %v", err)
	}
	if _, err := os.Lstat(unrelatedSocket); err != nil {
		t.Fatalf("unstarted bridge Close deleted unrelated file %s: %v", unrelatedSocket, err)
	}
	if _, err := os.Lstat(unrelatedToken); err != nil {
		t.Fatalf("unstarted bridge Close deleted unrelated token %s: %v", unrelatedToken, err)
	}
}
