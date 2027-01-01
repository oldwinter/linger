package herdr

import (
	"bufio"
	"bytes"
	"context"
	"errors"
	"net"
	"net/http"
	"sync"
	"sync/atomic"
	"testing"
	"time"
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

type writeHookConn struct {
	net.Conn
	writes  atomic.Int32
	onWrite func()
}

func (c *writeHookConn) Write(p []byte) (int, error) {
	c.writes.Add(1)
	if c.onWrite != nil {
		c.onWrite()
	}
	return c.Conn.Write(p)
}

func TestWSConnWriteFrameSingleWriteFramingAndTimeout(t *testing.T) {
	t.Parallel()

	// Verify single-write framing across small (<126), medium (126..65535), and large (>65535) payloads.
	t.Run("single_write_framing_sizes", func(t *testing.T) {
		c1, c2 := net.Pipe()
		defer c1.Close()
		defer c2.Close()

		hook := &writeHookConn{Conn: c1}
		writer := &wsConn{raw: hook, br: bufio.NewReader(hook), writeTimeout: 2 * time.Second}
		reader := &wsConn{raw: c2, br: bufio.NewReader(c2)}

		sizes := []int{0, 5, 300, 70000}
		for _, sz := range sizes {
			want := bytes.Repeat([]byte("A"), sz)
			hook.writes.Store(0)
			errCh := make(chan error, 1)
			go func() {
				errCh <- writer.WriteBinary(want)
			}()
			op, got, err := reader.ReadMessage()
			if err != nil {
				t.Fatalf("size=%d ReadMessage: %v", sz, err)
			}
			if writeErr := <-errCh; writeErr != nil {
				t.Fatalf("size=%d WriteBinary: %v", sz, writeErr)
			}
			if op != wsOpBinary || !bytes.Equal(got, want) {
				t.Fatalf("size=%d frame mismatch: op=%d len=%d", sz, op, len(got))
			}
			if writes := hook.writes.Load(); writes != 1 {
				t.Fatalf("size=%d expected single combined raw.Write call, got %d", sz, writes)
			}
		}
	})

	// Verify WriteFrame fails with timeout on a blackholed socket instead of hanging forever.
	t.Run("write_timeout_on_stalled_peer", func(t *testing.T) {
		c1, c2 := net.Pipe()
		defer c1.Close()
		defer c2.Close()

		writer := &wsConn{raw: c1, br: bufio.NewReader(c1), writeTimeout: 40 * time.Millisecond}
		start := time.Now()
		err := writer.WriteText([]byte("stalled-payload"))
		var netErr net.Error
		if !errors.As(err, &netErr) || !netErr.Timeout() {
			t.Fatalf("expected timeout net.Error on stalled peer, got %v", err)
		}
		if elapsed := time.Since(start); elapsed > 2*time.Second {
			t.Fatalf("WriteText took too long to time out: %v", elapsed)
		}
	})
}

func TestWSConnCloseUnblocksStalledWriteFrameWithoutDeadlock(t *testing.T) {
	t.Parallel()
	c1, c2 := net.Pipe()
	defer c2.Close()

	entered := make(chan struct{}, 1)
	hook := &writeHookConn{
		Conn: c1,
		onWrite: func() {
			select {
			case entered <- struct{}{}:
			default:
			}
		},
	}
	ws := &wsConn{raw: hook, br: bufio.NewReader(hook), writeTimeout: 10 * time.Second}

	writeDone := make(chan error, 1)
	go func() {
		writeDone <- ws.WriteText([]byte("blocked-on-blackholed-peer"))
	}()

	select {
	case <-entered:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for WriteFrame to enter raw.Write")
	}

	closeStart := time.Now()
	if err := ws.Close(); err != nil && !errors.Is(err, net.ErrClosed) {
		t.Fatalf("Close returned unexpected error: %v", err)
	}
	if elapsed := time.Since(closeStart); elapsed > 2*time.Second {
		t.Fatalf("Close blocked too long while WriteFrame held writeMu: %v", elapsed)
	}

	select {
	case err := <-writeDone:
		if err == nil {
			t.Fatal("expected stalled WriteFrame to fail after Close")
		}
	case <-time.After(2 * time.Second):
		t.Fatal("stalled WriteFrame did not unblock promptly after Close")
	}

	if err := ws.WriteText([]byte("after-close")); !errors.Is(err, net.ErrClosed) {
		t.Fatalf("WriteText after Close err=%v, want net.ErrClosed", err)
	}
	if err := ws.Close(); err != nil {
		t.Fatalf("second Close err=%v, want nil", err)
	}
}

func TestWSConnConcurrentWriteAndCloseRace(t *testing.T) {
	t.Parallel()
	for range 30 {
		c1, c2 := net.Pipe()
		ws := &wsConn{raw: c1, br: bufio.NewReader(c1), writeTimeout: 200 * time.Millisecond}

		var wg sync.WaitGroup
		wg.Add(3)
		go func() {
			defer wg.Done()
			buf := make([]byte, 256)
			for {
				if _, err := c2.Read(buf); err != nil {
					return
				}
			}
		}()
		go func() {
			defer wg.Done()
			for range 16 {
				if err := ws.WriteText([]byte("concurrent-frame")); err != nil {
					return
				}
			}
		}()
		go func() {
			defer wg.Done()
			_ = ws.Close()
		}()
		wg.Wait()
		_ = c2.Close()
	}
}
