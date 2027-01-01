package herdr

import (
	"bufio"
	"bytes"
	"context"
	"errors"
	"io"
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

func TestWSConnPartialWriteTimeoutPoisonsConnAgainstCorruptNextFrame(t *testing.T) {
	t.Parallel()
	c1, c2 := net.Pipe()
	defer c1.Close()
	defer c2.Close()

	ws := &wsConn{raw: c1, br: bufio.NewReader(c1), writeTimeout: 40 * time.Millisecond}

	hdrRead := make(chan struct{})
	drainNow := make(chan struct{})
	extraCh := make(chan []byte, 1)
	go func() {
		// Read ONLY the 6-byte header of the 10-byte payload frame so the first
		// WriteFrame partially writes onto the pipe and then times out mid-frame.
		var hdr [6]byte
		_, _ = io.ReadFull(c2, hdr[:])
		close(hdrRead)
		<-drainNow
		_ = c2.SetReadDeadline(time.Now().Add(200 * time.Millisecond))
		rest, _ := io.ReadAll(c2)
		extraCh <- rest
	}()

	err := ws.WriteText([]byte("0123456789"))
	<-hdrRead
	var netErr net.Error
	if !errors.As(err, &netErr) || !netErr.Timeout() {
		t.Fatalf("expected timeout net.Error on partial write, got %v", err)
	}

	// Unblock peer drain and attempt a second WriteFrame: connection MUST be
	// poisoned/closed so "NEXT" is rejected and never corrupts frame 1 payload.
	close(drainNow)
	if err2 := ws.WriteText([]byte("NEXT")); !errors.Is(err2, net.ErrClosed) {
		t.Fatalf("expected second WriteText after partial write timeout to fail with net.ErrClosed, got %v", err2)
	}
	extra := <-extraCh
	if len(extra) != 0 {
		t.Fatalf("partial-write poisoned wsConn leaked %d corrupt wire bytes: %x", len(extra), extra)
	}
}

type shortWriteConn struct {
	net.Conn
	writes atomic.Int32
	closed atomic.Bool
}

func (c *shortWriteConn) Write(p []byte) (int, error) {
	c.writes.Add(1)
	if len(p) > 1 {
		return len(p) / 2, nil
	}
	return 0, nil
}

func (c *shortWriteConn) Close() error {
	c.closed.Store(true)
	return c.Conn.Close()
}

func TestWSConnShortWritePoisonsConn(t *testing.T) {
	t.Parallel()
	c1, c2 := net.Pipe()
	defer c1.Close()
	defer c2.Close()

	sc := &shortWriteConn{Conn: c1}
	ws := &wsConn{raw: sc, br: bufio.NewReader(sc), writeTimeout: time.Second}

	if err := ws.WriteText([]byte("0123456789")); !errors.Is(err, io.ErrShortWrite) {
		t.Fatalf("expected io.ErrShortWrite on short write, got %v", err)
	}
	if !sc.closed.Load() {
		t.Fatal("expected underlying conn to be closed after short write")
	}
	if err2 := ws.WriteText([]byte("NEXT")); !errors.Is(err2, net.ErrClosed) {
		t.Fatalf("expected net.ErrClosed on subsequent WriteText after short write, got %v", err2)
	}
	if writes := sc.writes.Load(); writes != 1 {
		t.Fatalf("expected exactly 1 raw.Write call before poison, got %d", writes)
	}
}

type deadlineTrackingConn struct {
	net.Conn
	mu             sync.Mutex
	writeDeadlines []time.Time
}

func (c *deadlineTrackingConn) SetWriteDeadline(t time.Time) error {
	c.mu.Lock()
	c.writeDeadlines = append(c.writeDeadlines, t)
	c.mu.Unlock()
	return c.Conn.SetWriteDeadline(t)
}

func (c *deadlineTrackingConn) lastWriteDeadline() (time.Time, int) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if len(c.writeDeadlines) == 0 {
		return time.Time{}, 0
	}
	return c.writeDeadlines[len(c.writeDeadlines)-1], len(c.writeDeadlines)
}

func TestWSConnWriteFrameClearsWriteDeadlineAfterSuccess(t *testing.T) {
	t.Parallel()
	c1, c2 := net.Pipe()
	defer c1.Close()
	defer c2.Close()

	tracked := &deadlineTrackingConn{Conn: c1}
	ws := &wsConn{raw: tracked, br: bufio.NewReader(tracked), writeTimeout: 30 * time.Millisecond}
	reader := &wsConn{raw: c2, br: bufio.NewReader(c2)}

	keyUpdateRead := make(chan error, 1)
	go func() {
		op, got, err := reader.ReadMessage()
		if err != nil {
			keyUpdateRead <- err
			return
		}
		if op != wsOpText || string(got) != "hello" {
			keyUpdateRead <- errors.New("unexpected first frame")
			return
		}
		buf := make([]byte, len("keyupdate"))
		_, err = io.ReadFull(c2, buf)
		keyUpdateRead <- err
	}()

	if err := ws.WriteText([]byte("hello")); err != nil {
		t.Fatalf("WriteText: %v", err)
	}

	last, count := tracked.lastWriteDeadline()
	if count < 2 || !last.IsZero() {
		t.Fatalf("expected WriteFrame to clear write deadline to zero time on success, got count=%d last=%v", count, last)
	}

	// Idle well past the 30ms writeTimeout, then issue a raw write on the conn
	// (modeling a TLS 1.3 KeyUpdate control write during an idle read).
	time.Sleep(80 * time.Millisecond)
	if _, err := tracked.Write([]byte("keyupdate")); err != nil {
		t.Fatalf("raw write after idle past writeTimeout failed (stale deadline armed): %v", err)
	}
	if err := <-keyUpdateRead; err != nil {
		t.Fatalf("peer read failed: %v", err)
	}
}
